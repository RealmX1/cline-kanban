import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { Node } from "typescript";
import { z } from "zod";
import { globMatchesRelativePath } from "../../test/affected-integration-test-mapping";
import { resolveExplicitNonImportRootTestConsumers } from "../validation-cache/non-import-root-test-dependencies";
import { acquireSqliteKernelLock } from "../validation-cache/sqlite-kernel-lock";
import { tryRunGit, writeJsonAtomically } from "../validation-cache/validation-cache-io";
import {
	type MonitorAiTriageAndAttributionReport,
	monitorAiTriageAndAttributionReportSchema,
} from "./mainline-failure-triage-and-attribution";
import type { LaunchdRuntimeMetadata, MainlineTrainRunTelemetrySidecar } from "./mainline-test-train-telemetry-sidecar";
import {
	type DetailedStateReadResult,
	type MainlineTrainRunRecord,
	type PlatformGreenWatermark,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";
import { loadValidationTypeScript } from "./validation-typescript";

export const REVERIFY_BUDGET_SCHEMA_VERSION = 1 as const;
const REVERIFY_BUDGET_LOCK_RETRY_ATTEMPTS = 100;
const REVERIFY_BUDGET_LOCK_RETRY_DELAY_MS = 25;
const REVERIFY_RESERVATION_STALE_MS = 5 * 60_000;
const MAX_RETAINED_REVERIFY_ENTRIES = 32;
const MAX_PENDING_COMMIT_PREVIEW = 20;

const TEST_OR_ENV_INFRA_STRONG_FIX_GLOBS: readonly string[] = [
	"test/utilities/**",
	"test/git-repository-mutation-safety/**",
	"test/runtime-integration-serial-files.ts",
	"test/affected-integration-test-mapping.ts",
	"src/mainline-test-train/**",
	"src/validation-cache/**",
	"vitest.config.ts",
	"package.json",
	"package-lock.json",
	"web-ui/package.json",
	"web-ui/package-lock.json",
];

export const redRecoveryPolicySchema = z.object({
	enableZeroOfTwoSingleReverify: z.boolean().default(true),
	zeroOfTwoReverifyCooldownSeconds: z.number().int().nonnegative().default(600),
	zeroOfTwoMaxAttemptsPerSnapshot: z.number().int().nonnegative().default(1),
	enableTrainRecoveryHostPriority: z.boolean().default(true),
	// 显式独立的 c04e3 忙时例外开关，旧配置只读兼容，不再参与准入
	allowBusyRecoveryOverride: z.boolean().optional(),
	busyRecoveryMaxNormalizedLoad1m: z.number().optional(),
});
export type RedRecoveryPolicy = z.infer<typeof redRecoveryPolicySchema>;
export type RedRecoveryPolicyInput = z.input<typeof redRecoveryPolicySchema>;

export const DEFAULT_RED_RECOVERY_POLICY: Readonly<RedRecoveryPolicy> = {
	enableZeroOfTwoSingleReverify: true,
	zeroOfTwoReverifyCooldownSeconds: 600,
	zeroOfTwoMaxAttemptsPerSnapshot: 1,
	enableTrainRecoveryHostPriority: true,
};

export function resolveRedRecoveryPolicy(input?: RedRecoveryPolicyInput | RedRecoveryPolicy | null): RedRecoveryPolicy {
	if (!input || typeof input !== "object") {
		return { ...DEFAULT_RED_RECOVERY_POLICY };
	}
	const parsed = redRecoveryPolicySchema.safeParse(input);
	return parsed.success ? parsed.data : { ...DEFAULT_RED_RECOVERY_POLICY };
}

export const reverifyBudgetStatusSchema = z.enum([
	"eligible",
	"reserved",
	"started",
	"passed",
	"failed",
	"interrupted",
]);
export type ReverifyBudgetStatus = z.infer<typeof reverifyBudgetStatusSchema>;

export const reverifyBudgetEntrySchema = z.object({
	snapshotKey: z.string().min(1),
	targetTreeOid: z.string().min(1),
	rootEnvironmentKeySha256: z.string().min(1),
	webEnvironmentKeySha256: z.string().nullable(),
	originFailureEventId: z.string().min(1),
	status: reverifyBudgetStatusSchema,
	attemptsStarted: z.number().int().nonnegative(),
	maxAttempts: z.number().int().nonnegative(),
	reservationId: z.string().nullable(),
	holderPid: z.number().int().positive().nullable(),
	holderProcessStartedAt: z.string().nullable(),
	reservedAtIso: z.string().nullable(),
	activeRunId: z.string().nullable(),
	startedAtIso: z.string().nullable(),
	lastReverifyRunId: z.string().nullable(),
	concludedAtIso: z.string().nullable(),
	updatedAtIso: z.string().min(1),
});
export type ReverifyBudgetEntry = z.infer<typeof reverifyBudgetEntrySchema>;

export const reverifyBudgetStoreSchema = z.object({
	schemaVersion: z.literal(REVERIFY_BUDGET_SCHEMA_VERSION),
	gitCommonDirectory: z.string().min(1),
	baseRef: z.string().min(1),
	platformKey: z.string().min(1),
	entries: z.record(z.string(), reverifyBudgetEntrySchema),
	updatedAtIso: z.string().min(1),
});
export type ReverifyBudgetStore = z.infer<typeof reverifyBudgetStoreSchema>;

function normalizeRelPath(raw: string): string {
	return raw.replaceAll("\\", "/").replace(/^\.\//u, "").trim();
}

function safeBaseRefHash(baseRef: string): string {
	const safe = baseRef.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 32);
	const digest = createHash("sha256").update(baseRef, "utf8").digest("hex").slice(0, 12);
	return `${safe}-${digest}`;
}

export function resolveReverifyBudgetPaths(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): {
	filePath: string;
	lockDatabasePath: string;
} {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const baseRefHash = safeBaseRefHash(options.baseRef);
	const safePlatform = options.platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_");
	return {
		filePath: join(repoStateDir, `reverify-budget-${baseRefHash}-${safePlatform}.json`),
		lockDatabasePath: join(repoStateDir, `reverify-budget-${baseRefHash}-${safePlatform}.lock.sqlite`),
	};
}

/**
 * 以 (repo, baseRef, platform, targetTreeOid, rootEnvSha, webEnvSha) 生成稳定快照键：
 * - 空提交 / 同树 merge 具有相同 targetTreeOid，不会重置复验预算；
 * - 0/2 复验再次失败产生的新 runId 复用同一条 entry 与 originFailureEventId，绝不复活预算。
 */
export function computeReverifySnapshotKey(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	targetTreeOid: string;
	rootEnvironmentKeySha256: string;
	webEnvironmentKeySha256: string | null;
}): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				gitCommonDirectory: resolve(options.gitCommonDirectory),
				baseRef: options.baseRef,
				platformKey: options.platformKey,
				targetTreeOid: options.targetTreeOid,
				rootEnvironmentKeySha256: options.rootEnvironmentKeySha256,
				webEnvironmentKeySha256: options.webEnvironmentKeySha256 ?? null,
			}),
			"utf8",
		)
		.digest("hex");
}

function isProcessAliveBasic(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function readProcessStartedAtBasic(pid: number): string | null {
	try {
		const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
			encoding: "utf8",
			timeout: 3_000,
			env: { ...process.env, LC_ALL: "C" },
		});
		if (res.status !== 0) return null;
		return res.stdout.trim() || null;
	} catch {
		return null;
	}
}

function isHolderProcessStillLive(
	pid: number | null,
	expectedStartedAt: string | null,
	deps?: { isProcessAlive?: (p: number) => boolean; readProcessStartedAt?: (p: number) => string | null },
): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	const checkAlive = deps?.isProcessAlive ?? isProcessAliveBasic;
	if (!checkAlive(pid)) return false;
	if (expectedStartedAt) {
		const readStart = deps?.readProcessStartedAt ?? readProcessStartedAtBasic;
		const actualStart = readStart(pid);
		if (actualStart && actualStart !== expectedStartedAt) return false;
	}
	return true;
}

export async function readReverifyBudgetStoreDetailed(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<DetailedStateReadResult<ReverifyBudgetStore>> {
	const { filePath } = resolveReverifyBudgetPaths(options);
	if (!existsSync(filePath)) return { kind: "missing", filePath };
	try {
		const parsed = reverifyBudgetStoreSchema.safeParse(JSON.parse(await readFile(filePath, "utf8")));
		if (!parsed.success) {
			return {
				kind: "corrupted",
				filePath,
				errorMessage: `复验预算 sidecar schema 校验失败：${parsed.error.issues.map((i) => i.message).join("; ")}`,
			};
		}
		return { kind: "valid", filePath, value: parsed.data };
	} catch (error) {
		return {
			kind: "corrupted",
			filePath,
			errorMessage: `复验预算 sidecar 读取或解析失败：${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

async function withReverifyBudgetLock<T>(lockDatabasePath: string, fn: () => Promise<T>): Promise<T> {
	let acquired: { acquired: true; release: () => Promise<void> } | null = null;
	for (let attempt = 0; attempt < REVERIFY_BUDGET_LOCK_RETRY_ATTEMPTS; attempt++) {
		const res = await acquireSqliteKernelLock(lockDatabasePath);
		if (res.acquired) {
			acquired = res;
			break;
		}
		await new Promise<void>((r) => setTimeout(r, REVERIFY_BUDGET_LOCK_RETRY_DELAY_MS));
	}
	if (!acquired) {
		throw new Error(`无法获取复验预算 sidecar 互斥锁：${lockDatabasePath}`);
	}
	try {
		return await fn();
	} finally {
		await acquired.release().catch(() => {});
	}
}

function pruneOldEntries(entries: Record<string, ReverifyBudgetEntry>): Record<string, ReverifyBudgetEntry> {
	const pairs = Object.entries(entries);
	if (pairs.length <= MAX_RETAINED_REVERIFY_ENTRIES) return entries;
	pairs.sort(([, a], [, b]) => b.updatedAtIso.localeCompare(a.updatedAtIso));
	return Object.fromEntries(pairs.slice(0, MAX_RETAINED_REVERIFY_ENTRIES));
}

export async function reserveReverifyBudgetAttempt(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	targetTreeOid: string;
	rootEnvironmentKeySha256: string;
	webEnvironmentKeySha256: string | null;
	originFailureEventId: string;
	maxAttempts: number;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	nowMs?: number;
	deps?: {
		isProcessAlive?: (pid: number) => boolean;
		readProcessStartedAt?: (pid: number) => string | null;
	};
}): Promise<
	| { reserved: true; snapshotKey: string; reservationId: string; entry: ReverifyBudgetEntry }
	| { reserved: false; reason: string; entry: ReverifyBudgetEntry | null }
> {
	const { filePath, lockDatabasePath } = resolveReverifyBudgetPaths(options);
	const snapshotKey = computeReverifySnapshotKey(options);
	const nowMs = options.nowMs ?? Date.now();
	const nowIso = new Date(nowMs).toISOString();

	return withReverifyBudgetLock(lockDatabasePath, async () => {
		const existingRead = await readReverifyBudgetStoreDetailed(options);
		if (existingRead.kind === "corrupted") {
			return {
				reserved: false,
				reason: `reverify_budget_corrupted:${existingRead.errorMessage}`,
				entry: null,
			};
		}
		const store: ReverifyBudgetStore =
			existingRead.kind === "valid"
				? existingRead.value
				: {
						schemaVersion: REVERIFY_BUDGET_SCHEMA_VERSION,
						gitCommonDirectory: resolve(options.gitCommonDirectory),
						baseRef: options.baseRef,
						platformKey: options.platformKey,
						entries: {},
						updatedAtIso: nowIso,
					};

		const existing = store.entries[snapshotKey] ?? null;
		if (existing) {
			if (existing.status === "started") {
				// 已进入真实运行态绝不自动退还预算；若持有人进程已死则转为 interrupted 保守占预算
				if (!isHolderProcessStillLive(existing.holderPid, existing.holderProcessStartedAt, options.deps)) {
					const interruptedEntry: ReverifyBudgetEntry = {
						...existing,
						status: "interrupted",
						reservationId: null,
						updatedAtIso: nowIso,
					};
					store.entries[snapshotKey] = interruptedEntry;
					store.updatedAtIso = nowIso;
					await writeJsonAtomically(filePath, reverifyBudgetStoreSchema.parse(store));
					return {
						reserved: false,
						reason: "previous_reverify_interrupted_budget_consumed",
						entry: interruptedEntry,
					};
				}
				return { reserved: false, reason: "reverify_already_started_and_live", entry: existing };
			}
			if (existing.attemptsStarted >= options.maxAttempts) {
				return { reserved: false, reason: "reverify_budget_exhausted", entry: existing };
			}
			if (existing.status === "reserved") {
				// 只要预留持有人进程仍然存活，绝不因超时强行覆写活跃预留（防长时间排队或归因期并发覆写）
				if (isHolderProcessStillLive(existing.holderPid, existing.holderProcessStartedAt, options.deps)) {
					return { reserved: false, reason: "reverify_already_reserved_by_live_holder", entry: existing };
				}
				const reservedMs = existing.reservedAtIso ? Date.parse(existing.reservedAtIso) : Number.NaN;
				if (
					Number.isFinite(reservedMs) &&
					nowMs - reservedMs < REVERIFY_RESERVATION_STALE_MS &&
					existing.holderPid === null
				) {
					return { reserved: false, reason: "reverify_reservation_unclaimed_grace", entry: existing };
				}
			}
		}

		if (options.maxAttempts <= 0) {
			return { reserved: false, reason: "reverify_budget_disabled_zero_max_attempts", entry: existing };
		}

		const reservationId = `rev-${nowMs}-${randomUUID().slice(0, 8)}`;
		const nextEntry: ReverifyBudgetEntry = {
			snapshotKey,
			targetTreeOid: options.targetTreeOid,
			rootEnvironmentKeySha256: options.rootEnvironmentKeySha256,
			webEnvironmentKeySha256: options.webEnvironmentKeySha256,
			originFailureEventId: existing?.originFailureEventId ?? options.originFailureEventId,
			status: "reserved",
			attemptsStarted: existing?.attemptsStarted ?? 0,
			maxAttempts: options.maxAttempts,
			reservationId,
			holderPid: process.pid,
			holderProcessStartedAt: (options.deps?.readProcessStartedAt ?? readProcessStartedAtBasic)(process.pid),
			reservedAtIso: nowIso,
			activeRunId: null,
			startedAtIso: existing?.startedAtIso ?? null,
			lastReverifyRunId: existing?.lastReverifyRunId ?? null,
			concludedAtIso: existing?.concludedAtIso ?? null,
			updatedAtIso: nowIso,
		};
		store.entries = pruneOldEntries({ ...store.entries, [snapshotKey]: nextEntry });
		store.updatedAtIso = nowIso;
		await writeJsonAtomically(filePath, reverifyBudgetStoreSchema.parse(store));
		return { reserved: true, snapshotKey, reservationId, entry: nextEntry };
	});
}

export async function markReverifyBudgetStarted(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	snapshotKey: string;
	reservationId: string;
	runId: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	nowMs?: number;
}): Promise<boolean> {
	const { filePath, lockDatabasePath } = resolveReverifyBudgetPaths(options);
	const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
	return withReverifyBudgetLock(lockDatabasePath, async () => {
		const existingRead = await readReverifyBudgetStoreDetailed(options);
		if (existingRead.kind !== "valid") return false;
		const store = existingRead.value;
		const entry = store.entries[options.snapshotKey];
		if (!entry || entry.status !== "reserved" || entry.reservationId !== options.reservationId) {
			return false;
		}
		store.entries[options.snapshotKey] = {
			...entry,
			status: "started",
			attemptsStarted: entry.attemptsStarted + 1,
			activeRunId: options.runId,
			startedAtIso: nowIso,
			updatedAtIso: nowIso,
		};
		store.updatedAtIso = nowIso;
		await writeJsonAtomically(filePath, reverifyBudgetStoreSchema.parse(store));
		return true;
	});
}

export async function releaseReverifyBudgetReservation(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	snapshotKey: string;
	reservationId: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	nowMs?: number;
}): Promise<boolean> {
	const { filePath, lockDatabasePath } = resolveReverifyBudgetPaths(options);
	const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
	return withReverifyBudgetLock(lockDatabasePath, async () => {
		const existingRead = await readReverifyBudgetStoreDetailed(options);
		if (existingRead.kind !== "valid") return false;
		const store = existingRead.value;
		const entry = store.entries[options.snapshotKey];
		if (!entry || entry.status !== "reserved" || entry.reservationId !== options.reservationId) {
			return false;
		}
		store.entries[options.snapshotKey] = {
			...entry,
			status: "eligible",
			reservationId: null,
			holderPid: null,
			holderProcessStartedAt: null,
			reservedAtIso: null,
			updatedAtIso: nowIso,
		};
		store.updatedAtIso = nowIso;
		await writeJsonAtomically(filePath, reverifyBudgetStoreSchema.parse(store));
		return true;
	});
}

export async function concludeReverifyBudgetAttempt(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	snapshotKey: string;
	reservationId: string;
	outcome: "passed" | "failed" | "interrupted";
	runId: string | null;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	nowMs?: number;
}): Promise<boolean> {
	const { filePath, lockDatabasePath } = resolveReverifyBudgetPaths(options);
	const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
	return withReverifyBudgetLock(lockDatabasePath, async () => {
		const existingRead = await readReverifyBudgetStoreDetailed(options);
		if (existingRead.kind !== "valid") return false;
		const store = existingRead.value;
		const entry = store.entries[options.snapshotKey];
		if (!entry || entry.reservationId !== options.reservationId) {
			return false;
		}
		if (entry.status !== "started" && entry.status !== "reserved") {
			return false;
		}
		// 若尚未进入 started（如在拿 trainLock 前失败），释放预留不扣预算；已进入 started 才写终态
		if (entry.status === "reserved") {
			store.entries[options.snapshotKey] = {
				...entry,
				status: "eligible",
				reservationId: null,
				holderPid: null,
				holderProcessStartedAt: null,
				reservedAtIso: null,
				updatedAtIso: nowIso,
			};
		} else {
			store.entries[options.snapshotKey] = {
				...entry,
				status: options.outcome,
				reservationId: null,
				holderPid: null,
				holderProcessStartedAt: null,
				activeRunId: null,
				lastReverifyRunId: options.runId ?? entry.activeRunId ?? entry.lastReverifyRunId,
				concludedAtIso: nowIso,
				updatedAtIso: nowIso,
			};
		}
		store.updatedAtIso = nowIso;
		await writeJsonAtomically(filePath, reverifyBudgetStoreSchema.parse(store));
		return true;
	});
}

function isRegularFileSync(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function resolveTsImportTarget(
	fromRepoRelFile: string,
	specifier: string,
	repoRoot: string,
	webUiAliasMap?: ReadonlyMap<string, string>,
): string | null {
	let rawTarget: string | null = null;
	if (specifier.startsWith(".")) {
		rawTarget = resolve(dirname(join(repoRoot, fromRepoRelFile)), specifier);
	} else if (specifier.startsWith("@/")) {
		rawTarget = resolve(join(repoRoot, "web-ui", "src"), specifier.slice(2));
	} else if (webUiAliasMap) {
		const exact = webUiAliasMap.get(specifier);
		if (exact) {
			rawTarget = resolve(repoRoot, exact);
		}
	}
	if (!rawTarget) return null;
	const strippedJs = rawTarget.replace(/\.(?:[cm]?js)$/u, "");
	const candidates = [
		rawTarget,
		`${rawTarget}.ts`,
		`${rawTarget}.tsx`,
		`${rawTarget}.mts`,
		`${rawTarget}.cts`,
		`${strippedJs}.ts`,
		`${strippedJs}.tsx`,
		`${strippedJs}.mts`,
		`${strippedJs}.cts`,
		join(rawTarget, "index.ts"),
		join(rawTarget, "index.tsx"),
	];
	for (const candidate of candidates) {
		if (!isRegularFileSync(candidate)) continue;
		const rel = normalizeRelPath(relative(repoRoot, candidate));
		if (!rel.startsWith("..") && !rel.startsWith("/")) {
			return rel;
		}
	}
	return null;
}

function loadWebUiAliasMap(repoRoot: string): Map<string, string> {
	const map = new Map<string, string>();
	const vitestConfigPath = join(repoRoot, "web-ui", "vitest.config.ts");
	if (!isRegularFileSync(vitestConfigPath)) return map;
	try {
		const text = readFileSync(vitestConfigPath, "utf8");
		const regex = /["'](@[^"']+)["']\s*:\s*resolve\s*\(\s*__dirname\s*,\s*["'](\.\.[^"']+)["']\s*,?\s*\)/gu;
		for (const match of text.matchAll(regex)) {
			const alias = match[1];
			const relTarget = match[2];
			if (!alias || !relTarget) continue;
			const normalized = normalizeRelPath(relTarget.replace(/^\.\.\//u, ""));
			if (normalized && !normalized.startsWith("..")) {
				map.set(alias, normalized);
			}
		}
	} catch {
		// 忽略可选别名解析失败
	}
	return map;
}

function collectRuntimeLocalAndAliasImportSpecifiers(
	sourcePath: string,
	sourceText: string,
	ts: ReturnType<typeof loadValidationTypeScript>,
): string[] {
	const scriptKind = sourcePath.endsWith(".tsx")
		? ts.ScriptKind.TSX
		: sourcePath.endsWith(".jsx")
			? ts.ScriptKind.JSX
			: ts.ScriptKind.TS;
	const sf = ts.createSourceFile(sourcePath, sourceText, ts.ScriptTarget.Latest, false, scriptKind);
	const specifiers = new Set<string>();
	const addIfLocalOrAlias = (spec: string) => {
		if (spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("@runtime-")) {
			specifiers.add(spec);
		}
	};
	const visit = (node: Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			const clause = node.importClause;
			if (!clause) {
				addIfLocalOrAlias(node.moduleSpecifier.text);
			} else if (!clause.isTypeOnly) {
				const hasDefault = Boolean(clause.name);
				const bindings = clause.namedBindings;
				const hasRuntimeNamed =
					!bindings ||
					ts.isNamespaceImport(bindings) ||
					(ts.isNamedImports(bindings) && bindings.elements.some((el) => !el.isTypeOnly));
				if (hasDefault || hasRuntimeNamed) {
					addIfLocalOrAlias(node.moduleSpecifier.text);
				}
			}
		} else if (
			ts.isExportDeclaration(node) &&
			!node.isTypeOnly &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const clause = node.exportClause;
			const hasRuntimeExport =
				!clause ||
				ts.isNamespaceExport(clause) ||
				(ts.isNamedExports(clause) && clause.elements.some((el) => !el.isTypeOnly));
			if (hasRuntimeExport) {
				addIfLocalOrAlias(node.moduleSpecifier.text);
			}
		} else if (
			ts.isCallExpression(node) &&
			node.arguments.length >= 1 &&
			node.arguments[0] &&
			ts.isStringLiteral(node.arguments[0])
		) {
			if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
				addIfLocalOrAlias(node.arguments[0].text);
			} else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
				addIfLocalOrAlias(node.arguments[0].text);
			} else if (
				ts.isPropertyAccessExpression(node.expression) &&
				ts.isIdentifier(node.expression.expression) &&
				node.expression.expression.text === "vi" &&
				(node.expression.name.text === "mock" ||
					node.expression.name.text === "doMock" ||
					node.expression.name.text === "importActual")
			) {
				addIfLocalOrAlias(node.arguments[0].text);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return [...specifiers];
}

/**
 * 从失败测试文件出发沿 TS AST 采用广度优先（BFS）构建正向传递被测源码闭包（绝不使用宽松的“同大目录”启发式）：
 * - BFS 保证多失败文件场景下所有失败测试的直接被测源码均优先扫描，不会被单个高扇出测试饿死；
 * - 同步支持 require / vi.mock / vi.importActual 以及 web-ui 的 @/ 与 @runtime-* 别名。
 */
export function collectTestedSourceAstClosure(
	repositoryPath: string,
	failingTestFiles: readonly string[],
	maxVisitedFiles = 2000,
): Set<string> {
	const closure = new Set<string>();
	const queue: string[] = [];
	const webUiAliasMap = loadWebUiAliasMap(repositoryPath);
	const ts = loadValidationTypeScript(repositoryPath);
	for (const rawFile of failingTestFiles) {
		const normalized = normalizeRelPath(rawFile);
		if (!normalized || closure.has(normalized)) continue;
		closure.add(normalized);
		queue.push(normalized);
	}
	for (let cursor = 0; cursor < queue.length && closure.size < maxVisitedFiles; cursor++) {
		const current = queue[cursor];
		if (!current) continue;
		const absPath = join(repositoryPath, current);
		if (!isRegularFileSync(absPath)) continue;
		if (!/\.(?:[cm]?[jt]sx?)$/u.test(absPath)) continue;
		let sourceText: string;
		try {
			sourceText = readFileSync(absPath, "utf8");
		} catch {
			continue;
		}
		for (const spec of collectRuntimeLocalAndAliasImportSpecifiers(absPath, sourceText, ts)) {
			const target = resolveTsImportTarget(current, spec, repositoryPath, webUiAliasMap);
			if (target && !closure.has(target)) {
				closure.add(target);
				queue.push(target);
				if (closure.size >= maxVisitedFiles) break;
			}
		}
	}
	return closure;
}

export interface StrongFixSignalEvidence {
	matched: boolean;
	reasons: string[];
	matchedFiles: string[];
	matchedViaAstClosure: boolean;
	matchedViaInfraOrEnv: boolean;
	matchedViaExplicitHint: boolean;
	fixLandedAtEpochMs: number | null;
}

export function evaluateStrongFixSignalSinceFailedRun(options: {
	repositoryPath: string;
	failedRun: MainlineTrainRunRecord;
	targetCommitSha: string;
	currentRootEnvironmentKeySha256: string;
	latestRunTelemetry?: MainlineTrainRunTelemetrySidecar | null;
	currentLaunchdRuntime?: LaunchdRuntimeMetadata | null;
	env?: NodeJS.ProcessEnv;
	nowMs?: number;
}): StrongFixSignalEvidence {
	const { failedRun, targetCommitSha, repositoryPath, env } = options;
	const reasons: string[] = [];
	const matchedFiles = new Set<string>();
	let matchedViaAstClosure = false;
	let matchedViaInfraOrEnv = false;
	let matchedViaExplicitHint = false;
	let fixLandedAtEpochMs: number | null = null;

	// 1) 运行时环境指纹或 launchd plist 关键调度属性变化（即使同提交也构成高可信修复）
	if (options.currentRootEnvironmentKeySha256 !== failedRun.environmentKeySha256) {
		matchedViaInfraOrEnv = true;
		reasons.push("root_environment_fingerprint_changed");
		fixLandedAtEpochMs = options.nowMs ?? Date.now();
	}
	const prevLaunchd = options.latestRunTelemetry?.launchdRuntime;
	const currLaunchd = options.currentLaunchdRuntime;
	if (
		prevLaunchd &&
		currLaunchd &&
		prevLaunchd.plistSha256 &&
		currLaunchd.plistSha256 &&
		(prevLaunchd.processType !== currLaunchd.processType ||
			prevLaunchd.lowPriorityIo !== currLaunchd.lowPriorityIo ||
			prevLaunchd.plistSha256 !== currLaunchd.plistSha256)
	) {
		matchedViaInfraOrEnv = true;
		reasons.push("launchd_plist_runtime_changed");
		fixLandedAtEpochMs = fixLandedAtEpochMs ?? options.nowMs ?? Date.now();
	}

	if (failedRun.targetCommitSha !== targetCommitSha) {
		const diffRaw = tryRunGit(
			repositoryPath,
			["diff", "--name-only", failedRun.targetCommitSha, targetCommitSha],
			env,
		);
		const changedFiles = (diffRaw ?? "").split(/\r?\n/u).map(normalizeRelPath).filter(Boolean);

		if (changedFiles.length > 0) {
			const normalizedFailedTests = failedRun.failingTestFiles.map(normalizeRelPath).filter(Boolean);
			const failedTestSet = new Set(normalizedFailedTests);
			const hasNonTestStageFailure = failedRun.stages.some(
				(stage) => stage.status === "failed" && stage.stage !== "root-tests" && stage.stage !== "web:test",
			);
			const hasEmptyFailingFileList = normalizedFailedTests.length === 0;
			const astClosure = collectTestedSourceAstClosure(repositoryPath, normalizedFailedTests);
			for (const file of changedFiles) {
				if (astClosure.has(file)) {
					matchedViaAstClosure = true;
					matchedFiles.add(file);
				} else {
					// 同步对照共享非导入依赖表（如 AGENTS.md / docs/agent-guidance / .codex/skills / web-ui 浏览器集成子集）
					const nonImportMatch = resolveExplicitNonImportRootTestConsumers({
						changedFile: file,
						allLiveTestFiles: normalizedFailedTests,
						repositoryRootPath: repositoryPath,
					});
					if (nonImportMatch.matchedTestFiles.some((testFile) => failedTestSet.has(testFile))) {
						matchedViaAstClosure = true;
						matchedFiles.add(file);
					}
				}
				if (TEST_OR_ENV_INFRA_STRONG_FIX_GLOBS.some((glob) => globMatchesRelativePath(glob, file))) {
					matchedViaInfraOrEnv = true;
					matchedFiles.add(file);
				}
				// 非测试阶段（lint / typecheck / web:typecheck）失败或无单文件明细崩溃时，
				// 任一代码或配置修复提交（src/scripts/test/web-ui/tsconfig/biome/grit）均视为高可信修复以恢复优先入队资格
				if (
					(hasNonTestStageFailure || hasEmptyFailingFileList) &&
					(file.startsWith("src/") ||
						file.startsWith("scripts/") ||
						file.startsWith("test/") ||
						file.startsWith("web-ui/src/") ||
						file === "biome.json" ||
						file.startsWith("grit/") ||
						file.startsWith("tsconfig"))
				) {
					matchedViaAstClosure = true;
					matchedFiles.add(file);
				}
			}
			if (matchedViaAstClosure) {
				reasons.push(
					hasNonTestStageFailure || hasEmptyFailingFileList
						? "changed_files_may_fix_non_test_or_empty_file_failure"
						: "changed_files_hit_failing_test_ast_closure",
				);
			}
			if (matchedViaInfraOrEnv && matchedFiles.size > 0) reasons.push("changed_files_hit_test_or_env_infra");
		}

		// 3) 显式修复绑定 trailer：reverify-for-run: <failedRunId>
		const logRaw = tryRunGit(
			repositoryPath,
			["log", "--format=%H%x1f%ct%x1f%B%x1e", `${failedRun.targetCommitSha}..${targetCommitSha}`],
			env,
		);
		const escapedRunId = failedRun.runId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
		const hintRegex = new RegExp(`reverify-for-run\\s*:\\s*${escapedRunId}(?:\\b|$)`, "iu");
		if (logRaw) {
			for (const entry of logRaw.split("\x1e")) {
				const trimmed = entry.trim();
				if (!trimmed) continue;
				const [sha, ctStr, body] = trimmed.split("\x1f");
				if (body && hintRegex.test(body)) {
					matchedViaExplicitHint = true;
					reasons.push(`explicit_reverify_hint:${sha?.slice(0, 9) ?? "commit"}`);
					const ctSec = Number.parseInt(ctStr ?? "", 10);
					if (Number.isFinite(ctSec) && ctSec > 0) {
						const tsMs = ctSec * 1000;
						fixLandedAtEpochMs = fixLandedAtEpochMs === null ? tsMs : Math.min(fixLandedAtEpochMs, tsMs);
					}
				}
			}
		}

		// 若命中文件但尚未解析出修复落地时间，取最早命中提交的 committer timestamp
		if (matchedFiles.size > 0 && fixLandedAtEpochMs === null) {
			const earliestCtRaw = tryRunGit(
				repositoryPath,
				[
					"log",
					"--reverse",
					"--format=%ct",
					"-n",
					"1",
					`${failedRun.targetCommitSha}..${targetCommitSha}`,
					"--",
					...[...matchedFiles].slice(0, 30),
				],
				env,
			);
			const ctSec = Number.parseInt((earliestCtRaw ?? "").trim(), 10);
			if (Number.isFinite(ctSec) && ctSec > 0) {
				fixLandedAtEpochMs = ctSec * 1000;
			}
		}
	}

	const matched = matchedViaAstClosure || matchedViaInfraOrEnv || matchedViaExplicitHint;
	return {
		matched,
		reasons: [...new Set(reasons)],
		matchedFiles: [...matchedFiles].sort(),
		matchedViaAstClosure,
		matchedViaInfraOrEnv,
		matchedViaExplicitHint,
		fixLandedAtEpochMs,
	};
}

export interface PendingFirstParentCoverage {
	ancestryIntact: boolean;
	pendingCommitCount: number | null;
	pendingCommitShasPreview: string[];
}

/**
 * 权威派生待覆盖提交债务：直接读 Git 第一父提交链 `git rev-list --first-parent <lastGreen>..<target>`，
 * 绝不维护独立易漂移的 pending-train-coverage 状态文件。
 */
export function collectPendingFirstParentCoverage(options: {
	repositoryPath: string;
	lastGreenCommitSha: string | null;
	targetCommitSha: string | null;
	env?: NodeJS.ProcessEnv;
}): PendingFirstParentCoverage {
	if (!options.targetCommitSha) {
		return { ancestryIntact: false, pendingCommitCount: null, pendingCommitShasPreview: [] };
	}
	if (!options.lastGreenCommitSha) {
		return { ancestryIntact: true, pendingCommitCount: null, pendingCommitShasPreview: [] };
	}
	if (options.lastGreenCommitSha === options.targetCommitSha) {
		return { ancestryIntact: true, pendingCommitCount: 0, pendingCommitShasPreview: [] };
	}
	const isAncestor = tryRunGit(
		options.repositoryPath,
		["merge-base", "--is-ancestor", options.lastGreenCommitSha, options.targetCommitSha],
		options.env,
	);
	if (isAncestor === null) {
		return { ancestryIntact: false, pendingCommitCount: null, pendingCommitShasPreview: [] };
	}
	const revListRaw = tryRunGit(
		options.repositoryPath,
		["rev-list", "--first-parent", `${options.lastGreenCommitSha}..${options.targetCommitSha}`],
		options.env,
	);
	if (revListRaw === null) {
		return { ancestryIntact: false, pendingCommitCount: null, pendingCommitShasPreview: [] };
	}
	const shas = revListRaw
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean);
	return {
		ancestryIntact: true,
		pendingCommitCount: shas.length,
		pendingCommitShasPreview: shas.slice(0, MAX_PENDING_COMMIT_PREVIEW),
	};
}

export async function readTriageReportForRunStrict(
	runRecord: MainlineTrainRunRecord,
): Promise<MonitorAiTriageAndAttributionReport | null> {
	if (!runRecord.triageReportPath || !existsSync(runRecord.triageReportPath)) return null;
	try {
		const parsed = monitorAiTriageAndAttributionReportSchema.safeParse(
			JSON.parse(await readFile(runRecord.triageReportPath, "utf8")),
		);
		if (!parsed.success) return null;
		if (parsed.data.runId !== runRecord.runId || parsed.data.targetCommitSha !== runRecord.targetCommitSha) {
			return null;
		}
		return parsed.data;
	} catch {
		return null;
	}
}

export interface MainlineHealthAssessment {
	stateIntegrity: "ok" | "corrupted";
	corruptedReason: string | null;
	latestFailureFact: {
		kind:
			| "green"
			| "cold_start"
			| "failed_triage_pending"
			| "failed_triaged"
			| "failed_triage_incomplete"
			| "state_corrupted";
		failedRunId: string | null;
		targetCommitSha: string | null;
		targetTreeOid: string | null;
		failingTestFiles: string[];
	};
	deterministicRegressionScope: {
		kind: "none" | "unfixed_deterministic" | "suspected_fixed_awaiting_reverify" | "unknown_incomplete_triage";
		deterministic2Of2Files: string[];
		flaky1Of2Files: string[];
		nonReproducible0Of2Files: string[];
	};
	unattributedOrInfraPending: {
		kind: "none" | "verified_0_of_2_unattributed" | "non_test_or_infra_failure" | "triage_pending_or_incomplete";
		verified0Of2Unattributed: boolean;
		disqualifyingReasons: string[];
	};
	greenWatermarkAndPendingCoverage: {
		lastGreenCommitSha: string | null;
		ancestryIntact: boolean;
		pendingFirstParentCommitCount: number | null;
		pendingFirstParentCommitShasPreview: string[];
		hasPendingCoverageDebt: boolean;
		lastGreenAgeHours: number | null;
		redDurationHours: number | null;
		sinceFixLandedHours: number | null;
	};
	recoveryEligibility: {
		signalStrength: "none" | "strong_fix_landed" | "weak_verified_0_of_2_same_tree" | "bounded_clean_recheck";
		eligibleForPriorityReverify: boolean;
		bypassAlreadyFailedRecorded: boolean;
		bypassMinimalDelta: boolean;
		shouldUseTrainRecoveryPriority: boolean;
		cooldownRemainingSeconds: number;
		reason: string;
	};
}

function roundHours(durationMs: number | null): number | null {
	if (durationMs === null || !Number.isFinite(durationMs)) return null;
	return Math.round((Math.max(0, durationMs) / 3_600_000) * 100) / 100;
}

/** 同一提交跑红但从未归因；部署侧据此改为重跑列车补归因，而不是当作自己的失败。 */
export const AWAITS_FIRST_TRIAGE_REASON = "awaits_first_triage";

/**
 * 单一纯函数四维主线健康度派生器（规划器、发车器与 train:status 共用）：
 * 绝不依赖易漂移的顶层 failureCategory 盲判 0/2，也绝不读取独立 pending-train-coverage 文件。
 */
export function deriveMainlineHealthAssessment(options: {
	currentBaseCommitSha: string | null;
	currentBaseTreeOid: string | null;
	watermark: PlatformGreenWatermark | null;
	latestRun: MainlineTrainRunRecord | null;
	latestRunTelemetry?: MainlineTrainRunTelemetrySidecar | null;
	latestTriageReport?: MonitorAiTriageAndAttributionReport | null;
	stateIntegrityCorruptedReason?: string | null;
	pendingCoverage?: PendingFirstParentCoverage | null;
	fixSignalEvidence?: StrongFixSignalEvidence | null;
	reverifyBudgetEntry?: ReverifyBudgetEntry | null;
	reverifyBudgetCorrupted?: boolean;
	verifiedRemoteForFailedTarget?: boolean;
	redRecoveryPolicy?: RedRecoveryPolicyInput | RedRecoveryPolicy | null;
	nowMs?: number;
}): MainlineHealthAssessment {
	const nowMs = options.nowMs ?? Date.now();
	const policy = resolveRedRecoveryPolicy(options.redRecoveryPolicy);
	const watermark = options.watermark;
	const latestRun = options.latestRun;
	const pending = options.pendingCoverage ?? {
		ancestryIntact: true,
		pendingCommitCount:
			watermark && options.currentBaseCommitSha && watermark.lastGreenCommitSha === options.currentBaseCommitSha
				? 0
				: null,
		pendingCommitShasPreview: [],
	};

	const verifiedAtMs = watermark ? Date.parse(watermark.verifiedAtIso) : Number.NaN;
	const lastGreenAgeHours = Number.isFinite(verifiedAtMs) ? roundHours(nowMs - verifiedAtMs) : null;
	const hasPendingCoverageDebt =
		!pending.ancestryIntact || (pending.pendingCommitCount !== null && pending.pendingCommitCount > 0);

	if (options.stateIntegrityCorruptedReason) {
		return {
			stateIntegrity: "corrupted",
			corruptedReason: options.stateIntegrityCorruptedReason,
			latestFailureFact: {
				kind: "state_corrupted",
				failedRunId: null,
				targetCommitSha: null,
				targetTreeOid: null,
				failingTestFiles: [],
			},
			deterministicRegressionScope: {
				kind: "unknown_incomplete_triage",
				deterministic2Of2Files: [],
				flaky1Of2Files: [],
				nonReproducible0Of2Files: [],
			},
			unattributedOrInfraPending: {
				kind: "triage_pending_or_incomplete",
				verified0Of2Unattributed: false,
				disqualifyingReasons: ["state_corrupted"],
			},
			greenWatermarkAndPendingCoverage: {
				lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
				ancestryIntact: pending.ancestryIntact,
				pendingFirstParentCommitCount: pending.pendingCommitCount,
				pendingFirstParentCommitShasPreview: pending.pendingCommitShasPreview,
				hasPendingCoverageDebt: true,
				lastGreenAgeHours,
				redDurationHours: null,
				sinceFixLandedHours: null,
			},
			recoveryEligibility: {
				signalStrength: "none",
				eligibleForPriorityReverify: false,
				bypassAlreadyFailedRecorded: false,
				bypassMinimalDelta: true,
				shouldUseTrainRecoveryPriority: false,
				cooldownRemainingSeconds: 0,
				reason: "state_corrupted_fail_closed",
			},
		};
	}

	if (!latestRun || latestRun.status !== "failed") {
		const isColdStart = !watermark && !latestRun;
		return {
			stateIntegrity: "ok",
			corruptedReason: null,
			latestFailureFact: {
				kind: isColdStart ? "cold_start" : "green",
				failedRunId: null,
				targetCommitSha: null,
				targetTreeOid: null,
				failingTestFiles: [],
			},
			deterministicRegressionScope: {
				kind: "none",
				deterministic2Of2Files: [],
				flaky1Of2Files: [],
				nonReproducible0Of2Files: [],
			},
			unattributedOrInfraPending: {
				kind: "none",
				verified0Of2Unattributed: false,
				disqualifyingReasons: [],
			},
			greenWatermarkAndPendingCoverage: {
				lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
				ancestryIntact: pending.ancestryIntact,
				pendingFirstParentCommitCount: pending.pendingCommitCount,
				pendingFirstParentCommitShasPreview: pending.pendingCommitShasPreview,
				hasPendingCoverageDebt,
				lastGreenAgeHours,
				redDurationHours: null,
				sinceFixLandedHours: null,
			},
			recoveryEligibility: {
				signalStrength: "none",
				eligibleForPriorityReverify: false,
				bypassAlreadyFailedRecorded: false,
				// 绿灯常态下绝不用普通 pendingCommitCount>0 击穿 c04e3 的 docs_only / minimal_delta 批处理门槛（仅祖先断裂豁免）
				bypassMinimalDelta: !pending.ancestryIntact,
				shouldUseTrainRecoveryPriority: false,
				cooldownRemainingSeconds: 0,
				reason: isColdStart ? "cold_start" : "mainline_not_red",
			},
		};
	}

	// 最新运行为 failed：严格解析四维状态
	const failedConcludedMs = Date.parse(latestRun.concludedAtIso);
	const redDurationHours = Number.isFinite(failedConcludedMs) ? roundHours(nowMs - failedConcludedMs) : null;
	const fixEvidence = options.fixSignalEvidence ?? null;
	const sinceFixLandedHours =
		fixEvidence?.matched && fixEvidence.fixLandedAtEpochMs !== null
			? roundHours(nowMs - fixEvidence.fixLandedAtEpochMs)
			: null;

	const normalizedFailingFiles = [...new Set(latestRun.failingTestFiles.map(normalizeRelPath).filter(Boolean))].sort();
	const failedStages = latestRun.stages.filter((stage) => stage.status === "failed");
	const hasNonTestStageFailure = failedStages.some(
		(stage) => stage.stage !== "root-tests" && stage.stage !== "web:test",
	);
	const hasSignalOrInfraStageFailure = failedStages.some(
		(stage) =>
			stage.exitCode >= 126 ||
			((stage.stage === "root-tests" || stage.stage === "web:test") && stage.exitCode === 2) ||
			Boolean(stage.errorSummary && /canary|漂移|SIG|中止|无法核验/u.test(stage.errorSummary)),
	);

	const triageReport =
		options.latestTriageReport &&
		options.latestTriageReport.runId === latestRun.runId &&
		options.latestTriageReport.targetCommitSha === latestRun.targetCommitSha
			? options.latestTriageReport
			: null;
	// 若盘上已存在合法匹配的归因报告（例如人工 train:triage 补跑完成），不再让陈旧的 triageStatus=pending 永久压制报告
	const triagePending = options.latestRunTelemetry?.triageStatus === "pending" && triageReport === null;

	const disqualifyingReasons: string[] = [];
	if (triagePending) disqualifyingReasons.push("triage_pending");
	if (hasNonTestStageFailure) disqualifyingReasons.push("non_test_stage_failed");
	if (hasSignalOrInfraStageFailure) disqualifyingReasons.push("signal_or_infra_stage_failure");
	if (normalizedFailingFiles.length === 0) disqualifyingReasons.push("no_failing_test_files_recorded");

	const deterministic2Of2Files: string[] = [];
	const flaky1Of2Files: string[] = [];
	const nonReproducible0Of2Files: string[] = [];
	let isolationParityComplete = false;

	if (triageReport) {
		const triageByFile = new Map<string, (typeof triageReport.isolationTriages)[number]>();
		for (const item of triageReport.isolationTriages) {
			triageByFile.set(normalizeRelPath(item.testFile), item);
		}
		isolationParityComplete =
			normalizedFailingFiles.length > 0 && normalizedFailingFiles.every((file) => triageByFile.has(file));
		if (!isolationParityComplete && normalizedFailingFiles.length > 0) {
			disqualifyingReasons.push("isolation_triage_missing_failing_files");
		}
		for (const item of triageReport.isolationTriages) {
			const file = normalizeRelPath(item.testFile);
			if (item.hadInfraOrSignalFailure) {
				disqualifyingReasons.push(`isolation_infra_or_signal_failure:${file}`);
			}
			if (item.isolatedRunCount < 2) {
				disqualifyingReasons.push(`isolation_run_count_below_2:${file}`);
			}
			if (item.verdict === "deterministic_regression" || item.isolatedFailureCount >= 2) {
				deterministic2Of2Files.push(file);
			} else if (item.isolatedFailureCount > 0 || item.verdict === "intermittent_flake") {
				flaky1Of2Files.push(file);
			} else {
				nonReproducible0Of2Files.push(file);
			}
		}
		deterministic2Of2Files.sort();
		flaky1Of2Files.sort();
		nonReproducible0Of2Files.sort();
		if (deterministic2Of2Files.length > 0) {
			disqualifyingReasons.push(`deterministic_2_of_2_present:${deterministic2Of2Files.length}`);
		}
		if (flaky1Of2Files.length > 0) {
			disqualifyingReasons.push(`intermittent_1_of_2_present:${flaky1Of2Files.length}`);
		}
	} else if (!triagePending) {
		disqualifyingReasons.push("triage_report_missing_or_mismatched");
	}

	const verified0Of2Unattributed =
		disqualifyingReasons.length === 0 &&
		isolationParityComplete &&
		nonReproducible0Of2Files.length === normalizedFailingFiles.length;

	const latestFailureKind = triagePending
		? "failed_triage_pending"
		: triageReport && (isolationParityComplete || hasNonTestStageFailure)
			? "failed_triaged"
			: "failed_triage_incomplete";

	const deterministicKind =
		triagePending || !triageReport || (!isolationParityComplete && !hasNonTestStageFailure)
			? "unknown_incomplete_triage"
			: deterministic2Of2Files.length > 0 || hasNonTestStageFailure
				? fixEvidence?.matched
					? "suspected_fixed_awaiting_reverify"
					: "unfixed_deterministic"
				: "none";

	const unattributedKind = verified0Of2Unattributed
		? "verified_0_of_2_unattributed"
		: hasNonTestStageFailure || hasSignalOrInfraStageFailure
			? "non_test_or_infra_failure"
			: triagePending || !triageReport || !isolationParityComplete
				? "triage_pending_or_incomplete"
				: "none";

	// 恢复资格判定：强信号（高可信修复落地）优先于弱信号（同树 0/2 单次受限复验）
	const sameTreeAsFailedRun =
		Boolean(options.currentBaseTreeOid) && options.currentBaseTreeOid === latestRun.targetTreeOid;

	// 跑红后从未归因（`--no-triage`，或归因途中被终止）：允许同一提交重跑一次以补上归因，
	// 否则触发器会据此直接升级给用户，既不归因也不派修。重跑会复用已通过阶段的收据。
	const awaitsFirstTriage =
		sameTreeAsFailedRun && triageReport === null && options.latestRunTelemetry?.triageStatus === "skipped";

	if (fixEvidence?.matched) {
		return {
			stateIntegrity: "ok",
			corruptedReason: null,
			latestFailureFact: {
				kind: latestFailureKind,
				failedRunId: latestRun.runId,
				targetCommitSha: latestRun.targetCommitSha,
				targetTreeOid: latestRun.targetTreeOid,
				failingTestFiles: normalizedFailingFiles,
			},
			deterministicRegressionScope: {
				kind: deterministicKind,
				deterministic2Of2Files,
				flaky1Of2Files,
				nonReproducible0Of2Files,
			},
			unattributedOrInfraPending: {
				kind: unattributedKind,
				verified0Of2Unattributed,
				disqualifyingReasons: [...new Set(disqualifyingReasons)],
			},
			greenWatermarkAndPendingCoverage: {
				lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
				ancestryIntact: pending.ancestryIntact,
				pendingFirstParentCommitCount: pending.pendingCommitCount,
				pendingFirstParentCommitShasPreview: pending.pendingCommitShasPreview,
				hasPendingCoverageDebt,
				lastGreenAgeHours,
				redDurationHours,
				sinceFixLandedHours,
			},
			recoveryEligibility: {
				signalStrength: "strong_fix_landed",
				eligibleForPriorityReverify: true,
				bypassAlreadyFailedRecorded:
					awaitsFirstTriage || Boolean(fixEvidence.matchedViaInfraOrEnv && sameTreeAsFailedRun),
				bypassMinimalDelta: true,
				shouldUseTrainRecoveryPriority: policy.enableTrainRecoveryHostPriority,
				cooldownRemainingSeconds: 0,
				reason: awaitsFirstTriage
					? AWAITS_FIRST_TRIAGE_REASON
					: `strong_fix_landed:${fixEvidence.reasons.join(",")}`,
			},
		};
	}

	// 弱信号：同树 0/2 单次受限复验（冷却期 + 预算未耗尽 + 预算未损坏）
	const cooldownMs = policy.zeroOfTwoReverifyCooldownSeconds * 1_000;
	const elapsedSinceFailedMs = Number.isFinite(failedConcludedMs) ? Math.max(0, nowMs - failedConcludedMs) : 0;
	const cooldownRemainingSeconds =
		elapsedSinceFailedMs >= cooldownMs ? 0 : Math.ceil((cooldownMs - elapsedSinceFailedMs) / 1_000);
	const budgetEntry = options.reverifyBudgetEntry ?? null;
	const budgetExhausted =
		Boolean(options.reverifyBudgetCorrupted) ||
		policy.zeroOfTwoMaxAttemptsPerSnapshot <= 0 ||
		(budgetEntry !== null &&
			(budgetEntry.attemptsStarted >= policy.zeroOfTwoMaxAttemptsPerSnapshot ||
				budgetEntry.status === "started" ||
				budgetEntry.status === "interrupted"));

	if (policy.enableZeroOfTwoSingleReverify && verified0Of2Unattributed && sameTreeAsFailedRun) {
		if (budgetExhausted) {
			return {
				stateIntegrity: "ok",
				corruptedReason: null,
				latestFailureFact: {
					kind: latestFailureKind,
					failedRunId: latestRun.runId,
					targetCommitSha: latestRun.targetCommitSha,
					targetTreeOid: latestRun.targetTreeOid,
					failingTestFiles: normalizedFailingFiles,
				},
				deterministicRegressionScope: {
					kind: deterministicKind,
					deterministic2Of2Files,
					flaky1Of2Files,
					nonReproducible0Of2Files,
				},
				unattributedOrInfraPending: {
					kind: unattributedKind,
					verified0Of2Unattributed,
					disqualifyingReasons: [],
				},
				greenWatermarkAndPendingCoverage: {
					lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
					ancestryIntact: pending.ancestryIntact,
					pendingFirstParentCommitCount: pending.pendingCommitCount,
					pendingFirstParentCommitShasPreview: pending.pendingCommitShasPreview,
					hasPendingCoverageDebt,
					lastGreenAgeHours,
					redDurationHours,
					sinceFixLandedHours: null,
				},
				recoveryEligibility: {
					signalStrength: "none",
					eligibleForPriorityReverify: false,
					bypassAlreadyFailedRecorded: false,
					bypassMinimalDelta: false,
					shouldUseTrainRecoveryPriority: false,
					cooldownRemainingSeconds: 0,
					reason: options.reverifyBudgetCorrupted ? "zero_of_2_budget_corrupted" : "zero_of_2_budget_exhausted",
				},
			};
		}
		if (cooldownRemainingSeconds > 0) {
			return {
				stateIntegrity: "ok",
				corruptedReason: null,
				latestFailureFact: {
					kind: latestFailureKind,
					failedRunId: latestRun.runId,
					targetCommitSha: latestRun.targetCommitSha,
					targetTreeOid: latestRun.targetTreeOid,
					failingTestFiles: normalizedFailingFiles,
				},
				deterministicRegressionScope: {
					kind: deterministicKind,
					deterministic2Of2Files,
					flaky1Of2Files,
					nonReproducible0Of2Files,
				},
				unattributedOrInfraPending: {
					kind: unattributedKind,
					verified0Of2Unattributed,
					disqualifyingReasons: [],
				},
				greenWatermarkAndPendingCoverage: {
					lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
					ancestryIntact: pending.ancestryIntact,
					pendingFirstParentCommitCount: pending.pendingCommitCount,
					pendingFirstParentCommitShasPreview: pending.pendingCommitShasPreview,
					hasPendingCoverageDebt,
					lastGreenAgeHours,
					redDurationHours,
					sinceFixLandedHours: null,
				},
				recoveryEligibility: {
					signalStrength: "weak_verified_0_of_2_same_tree",
					eligibleForPriorityReverify: false,
					bypassAlreadyFailedRecorded: false,
					bypassMinimalDelta: false,
					shouldUseTrainRecoveryPriority: false,
					cooldownRemainingSeconds,
					reason: `zero_of_2_cooldown_active:${cooldownRemainingSeconds}s`,
				},
			};
		}
		return {
			stateIntegrity: "ok",
			corruptedReason: null,
			latestFailureFact: {
				kind: latestFailureKind,
				failedRunId: latestRun.runId,
				targetCommitSha: latestRun.targetCommitSha,
				targetTreeOid: latestRun.targetTreeOid,
				failingTestFiles: normalizedFailingFiles,
			},
			deterministicRegressionScope: {
				kind: deterministicKind,
				deterministic2Of2Files,
				flaky1Of2Files,
				nonReproducible0Of2Files,
			},
			unattributedOrInfraPending: {
				kind: unattributedKind,
				verified0Of2Unattributed,
				disqualifyingReasons: [],
			},
			greenWatermarkAndPendingCoverage: {
				lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
				ancestryIntact: pending.ancestryIntact,
				pendingFirstParentCommitCount: pending.pendingCommitCount,
				pendingFirstParentCommitShasPreview: pending.pendingCommitShasPreview,
				hasPendingCoverageDebt,
				lastGreenAgeHours,
				redDurationHours,
				sinceFixLandedHours: null,
			},
			recoveryEligibility: {
				signalStrength: "weak_verified_0_of_2_same_tree",
				eligibleForPriorityReverify: true,
				bypassAlreadyFailedRecorded: true,
				bypassMinimalDelta: true,
				shouldUseTrainRecoveryPriority: policy.enableTrainRecoveryHostPriority,
				cooldownRemainingSeconds: 0,
				reason: "verified_0_of_2_single_reverify_ready",
			},
		};
	}

	// 历史 canary 误红和本机红、异机绿的冲突只能触发干净复验，不改写失败事实和采纳资格。
	const legacyInterruption =
		normalizedFailingFiles.length === 0 &&
		failedStages.length > 0 &&
		failedStages.every(
			(stage) =>
				stage.stage === "root-tests" &&
				stage.receiptPath === null &&
				stage.errorSummary?.includes("canaryDrifted=true"),
		);
	const cleanRecheck = Boolean(
		(legacyInterruption || options.verifiedRemoteForFailedTarget) &&
			sameTreeAsFailedRun &&
			!awaitsFirstTriage &&
			latestFailureKind !== "failed_triage_pending" &&
			!budgetExhausted &&
			cooldownRemainingSeconds === 0,
	);
	// 新提交已前移但未命中强修复信号：若存在待覆盖债务仍豁免 minimal_delta，避免小步修复被吞噬
	const movedPastFailedRun =
		Boolean(options.currentBaseCommitSha) && options.currentBaseCommitSha !== latestRun.targetCommitSha;
	return {
		stateIntegrity: "ok",
		corruptedReason: null,
		latestFailureFact: {
			kind: latestFailureKind,
			failedRunId: latestRun.runId,
			targetCommitSha: latestRun.targetCommitSha,
			targetTreeOid: latestRun.targetTreeOid,
			failingTestFiles: normalizedFailingFiles,
		},
		deterministicRegressionScope: {
			kind: deterministicKind,
			deterministic2Of2Files,
			flaky1Of2Files,
			nonReproducible0Of2Files,
		},
		unattributedOrInfraPending: {
			kind: unattributedKind,
			verified0Of2Unattributed,
			disqualifyingReasons: [...new Set(disqualifyingReasons)],
		},
		greenWatermarkAndPendingCoverage: {
			lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
			ancestryIntact: pending.ancestryIntact,
			pendingFirstParentCommitCount: pending.pendingCommitCount,
			pendingFirstParentCommitShasPreview: pending.pendingCommitShasPreview,
			hasPendingCoverageDebt,
			lastGreenAgeHours,
			redDurationHours,
			sinceFixLandedHours: null,
		},
		recoveryEligibility: {
			signalStrength: cleanRecheck ? "bounded_clean_recheck" : "none",
			eligibleForPriorityReverify: cleanRecheck,
			bypassAlreadyFailedRecorded: cleanRecheck || awaitsFirstTriage,
			bypassMinimalDelta: cleanRecheck || awaitsFirstTriage || (movedPastFailedRun && hasPendingCoverageDebt),
			shouldUseTrainRecoveryPriority: cleanRecheck && policy.enableTrainRecoveryHostPriority,
			cooldownRemainingSeconds: 0,
			reason: cleanRecheck
				? "bounded_clean_recheck"
				: awaitsFirstTriage
					? AWAITS_FIRST_TRIAGE_REASON
					: movedPastFailedRun
						? "new_commits_without_strong_fix_signal"
						: "red_snapshot_awaiting_fix",
		},
	};
}
