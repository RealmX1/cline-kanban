import { createHash, randomUUID } from "node:crypto";
import {
	createReadStream,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
} from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME } from "../core/quota-blind-environment-scrubbing";
import { CORE_COMMIT_VALIDATION_SUITES } from "./core-commit-validation-suite-catalog";
import { runReadOnlyGit, tryRunReadOnlyGit, writeFileAtomically } from "./validation-cache-io";

export const SHARED_VALIDATION_RECEIPT_KIND = "cline-kanban-shared-validation-receipt" as const;
export const SHARED_VALIDATION_RECEIPT_SCHEMA_VERSION = 1 as const;
export const SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR = "KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR";
export const SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR = "KANBAN_SHARED_VALIDATION_RECEIPTS";

/**
 * 已知不会改变 root-tests 测试执行集合的 `KANBAN_*` / `CLINE_KANBAN_*` 会话身份、运行时连接、输出格式与测试基础设施环境变量白名单。
 * 任何不在本白名单中的非空 `KANBAN_*` / `CLINE_KANBAN_*` 变量（如测量、soak、packaged、real-browser、native binary、script path 等 opt-in 开关）
 * 都会按 fail-closed 触发 `root-tests` 共享收据停用，避免漏检现有或未来新增的测试门控开关。
 */
export const BENIGN_ROOT_TEST_KANBAN_ENV_VAR_NAMES = new Set([
	// Kanban 任务/会话身份与运行时连接变量（由 Kanban 运行时与本地部署启动器注入到任务终端）
	"CLINE_KANBAN_ATTEMPT_ID",
	"CLINE_KANBAN_PROJECT_PATH",
	"CLINE_KANBAN_TASK_ID",
	"KANBAN_AGENT_NAME",
	"KANBAN_AGENT_SESSION_PTY_HOST_HOSTED_SESSION_KEY",
	"KANBAN_AGENT_SESSION_PTY_HOST_SOCKET_PATH",
	"KANBAN_ATTEMPT_ID",
	"KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID",
	"KANBAN_HOOK_TASK_ID",
	"KANBAN_HOOK_WORKSPACE_ID",
	"KANBAN_PREVIOUS_RELEASE_WEB_ROOT",
	"KANBAN_PROJECT_PATH",
	"KANBAN_PTY",
	"KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH",
	"KANBAN_RUNTIME_HOST",
	"KANBAN_RUNTIME_HTTPS",
	"KANBAN_RUNTIME_PORT",
	"KANBAN_RUNTIME_RELEASE_LAUNCHER_PATH",
	"KANBAN_RUNTIME_TLS_CA",
	"KANBAN_TASK_CONVERSATION_SESSION_ID",
	"KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY",
	"KANBAN_TASK_ID",
	"KANBAN_TASK_INBOX_DIR",
	"KANBAN_TASK_OUTBOX_DIR",
	"KANBAN_TASK_SCRATCH_DIR",
	"KANBAN_VISUALIZATION_PUBLISH_COMMAND_JSON",
	"KANBAN_WORKSPACE_ID",
	// 测试基础设施、并发闸门、隔离目录、增量 tsc、输出模式与共享收据控制变量
	"CLINE_KANBAN_TEST_PTY_LIFETIME_LEASE_PATH",
	"CLINE_KANBAN_TEST_PTY_LIFETIME_RECORDS_DIRECTORY",
	"KANBAN_ALLOW_FULL_TEST_SUITE",
	"KANBAN_CHECK_TASK_MAX_INTEGRATION_FILES",
	"KANBAN_CHECK_TASK_MAX_PRECOMMIT_FILES",
	"KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR",
	"KANBAN_DISPATCHED_WORK_MONITORING_DISABLED",
	"KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT",
	"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
	"KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID",
	"KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT",
	// 执行监督器的进程归属令牌：只用于识别后代进程；清除它会让监督器无法确认部署启动的列车已经退出
	"KANBAN_OWNED_COMMAND_EXECUTION_NONCE",
	KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME,
	"KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR",
	"KANBAN_RVF_REVIEWER_SESSION",
	"KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR",
	"KANBAN_SHARED_VALIDATION_RECEIPTS",
	"KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT",
	"KANBAN_TEST_CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT",
	"KANBAN_TEST_CANARY_EXPECTED_ENVIRONMENT_KEY",
	"KANBAN_TEST_CANARY_OUTCOME_FILE",
	"KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE",
	"KANBAN_TEST_HEAVY_SLOT_LIMIT",
	"KANBAN_TEST_LIGHT_SLOT_LIMIT",
	"KANBAN_TEST_LOW_PRIORITY",
	"KANBAN_TEST_MEDIUM_SLOT_LIMIT",
	"KANBAN_TEST_OUTPUT",
	"KANBAN_TEST_RESOURCE_GATE",
	"KANBAN_TEST_RESOURCE_GATE_DIR",
	"KANBAN_TEST_RESOURCE_POOL",
	"KANBAN_TEST_RESOURCE_PRIORITY",
	"KANBAN_TEST_TYPECHECK_SLOT_LIMIT",
	"KANBAN_TSC_INCREMENTAL",
	"KANBAN_TSC_INCREMENTAL_CACHE_DIR",
	"KANBAN_UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT",
]);

const NON_KANBAN_OPT_IN_ROOT_TEST_ENV_VAR_NAMES = new Set(["RUN_REAL_CODEX_TESTS", "RUN_PACKAGED_TESTS"]);

export function isSharedValidationReceiptsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]?.trim().toLowerCase();
	if (raw === "off" || raw === "0" || raw === "false") {
		return false;
	}
	return true;
}

/**
 * 任务进程可能继承启动服务时的部署环境。根测试不应指向真实服务、发布目录或旧执行的撤销文件。
 * 只净化测试子进程的副本，收据门禁检查同一个环境。未知开关、真实 opt-in、监督器归属和 RVF 保留。
 */
export function rootTestExecutionEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = { ...source };
	for (const key of [
		"KANBAN_3484_SERVICE_CLI_ENTRYPOINT",
		"KANBAN_3484_SERVICE_NODE_EXECUTABLE",
		"KANBAN_3484_SERVICE_REPOSITORY_DIRECTORY",
		"KANBAN_3484_SERVICE_RUNTIME_PORT",
		"KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY",
		"KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY",
		"KANBAN_COMMAND_EXECUTION_ID",
		"KANBAN_COMMAND_EXECUTION_REVOCATION_FILE",
		"KANBAN_LOCAL_DEPLOYMENT_STAGE",
		"KANBAN_LOCAL_DEPLOYMENT_STAGE_ATTEMPT_NUMBER",
	]) {
		delete env[key];
	}
	return env;
}

/**
 * 识别当前进程环境中是否存在会改变 root-tests 执行集合的 opt-in 测试门控开关。
 * 采用 fail-closed 白名单策略：凡不在已知无害白名单内的非空 `KANBAN_*` / `CLINE_KANBAN_*` 变量均视为可能改变测试集合的门控覆盖，
 * 立即停用 root-tests 的共享收据读写，防止“未跑实测却复用通过收据”或把特化结果混写进默认收据桶。
 */
export function findActiveOptInRootTestEnvironmentVariables(env: NodeJS.ProcessEnv = process.env): string[] {
	const matched: string[] = [];
	for (const [key, rawValue] of Object.entries(env)) {
		if (!rawValue || !rawValue.trim()) continue;
		if (NON_KANBAN_OPT_IN_ROOT_TEST_ENV_VAR_NAMES.has(key)) {
			matched.push(key);
			continue;
		}
		if (!key.startsWith("KANBAN_") && !key.startsWith("CLINE_KANBAN_")) continue;
		if (!BENIGN_ROOT_TEST_KANBAN_ENV_VAR_NAMES.has(key)) {
			matched.push(key);
		}
	}
	return matched.sort();
}

export function hasPackagedDistributionArtifact(repositoryPath: string): boolean {
	return existsSync(join(repositoryPath, "dist", "cli.js"));
}

/** dist 可能软链到部署目录。路径和内容标识跨轮结果，文件身份只用于识别实跑窗口内的换入或往返改写。 */
export function capturePackagedCliSnapshot(worktreePath: string) {
	try {
		const entry = join(worktreePath, "dist", "cli.js");
		const path = realpathSync(entry);
		const identity = () => {
			const stat = lstatSync(path, { bigint: true });
			return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}` : null;
		};
		const generation = identity();
		if (!generation) return null;
		const sha256 = createHash("sha256").update(path).update("\0").update(readFileSync(path)).digest("hex");
		return generation === identity() && path === realpathSync(entry) ? { sha256, generation } : null;
	} catch {
		return null;
	}
}

const ROOT_TEST_SAFETY_GATED_SUITE_SCOPES = new Set<ValidationSuiteScope>([
	"root-tests",
	"precommit-safe",
	"runtime-integration",
	"check:full",
]);

/**
 * 统一的共享收据环境安全门禁（供普通命令、主线测试列车、增量全量检查共享，确保 fail-closed 语义一致）：
 * 对含根测试执行的套件，只要存在非白名单 opt-in 环境变量或已存在 `dist/cli.js` 打包产物，一律停用收据复用与签发。
 */
export function evaluateSharedValidationReceiptSafetyGate(options: {
	suiteScope: ValidationSuiteScope;
	repositoryPath: string;
	env?: NodeJS.ProcessEnv;
}): { allowed: boolean; reason: string | null } {
	const env = options.env ?? process.env;
	if (ROOT_TEST_SAFETY_GATED_SUITE_SCOPES.has(options.suiteScope)) {
		const optInVars = findActiveOptInRootTestEnvironmentVariables(env);
		if (optInVars.length > 0) {
			return { allowed: false, reason: `opt_in_env:${optInVars.join(",")}` };
		}
		if (hasPackagedDistributionArtifact(options.repositoryPath)) {
			return { allowed: false, reason: "packaged_dist_present" };
		}
	}
	return { allowed: true, reason: null };
}

export function hasCleanTreeWorkingDirectoryForReceipts(repositoryPath: string, env?: NodeJS.ProcessEnv): boolean {
	const porcelain = tryRunReadOnlyGit(repositoryPath, ["status", "--porcelain=v1", "--untracked-files=all"], env);
	return porcelain !== null && porcelain.trim().length === 0;
}

export function hasExistingReceiptBucketForRepository(options: {
	storeRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	repositoryPath: string;
	suiteScope: ValidationSuiteScope;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
}): boolean {
	const storeRoot = resolveSharedValidationReceiptStoreRoot({
		storeRootDirectory: options.storeRootDirectory,
		env: options.env,
	});
	if (!existsSync(storeRoot)) return false;
	try {
		const gitCommonDirectory = resolveGitCommonDirectory(options.repositoryPath, options.env);
		const environment = computeValidationRuntimeEnvironment(options.repositoryPath, {
			...options.environmentOverrides,
			dependencyScope: resolveDependencyScopeForSuite(options.suiteScope),
		});
		const safeSuite = options.suiteScope.replaceAll(":", "_");
		const suiteDir = join(
			storeRoot,
			computeRepositoryBucketHash(gitCommonDirectory),
			environment.environmentKeySha256,
			safeSuite,
		);
		return existsSync(suiteDir);
	} catch {
		return false;
	}
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GIT_OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SAFE_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
const EXTERNAL_IMPORT_SPECIFIER_PATTERN =
	/(?:from|import|require|resolve\s*\([^)]*,)\s*[(\s]*["'](\.\.(?:\/[^"'\s]+)+)["']/gu;

export const validationSubtreeScopeSchema = z.enum(["full-tree", "web-ui-subtree", "packages-desktop-subtree"]);
export type ValidationSubtreeScope = z.infer<typeof validationSubtreeScopeSchema>;

export const validationSuiteScopeSchema = z.enum([
	"typecheck",
	"web:typecheck",
	"lint",
	"precommit-safe",
	"runtime-integration-parallel",
	"runtime-integration-serial",
	"runtime-integration",
	"root-tests",
	"web:test",
	"desktop:typecheck",
	"desktop:test",
	"check:full",
]);
export type ValidationSuiteScope = z.infer<typeof validationSuiteScopeSchema>;

export const validationDependencyScopeSchema = z.enum(["root", "web", "desktop"]);
export type ValidationDependencyScope = z.infer<typeof validationDependencyScopeSchema>;

export const validationRuntimeEnvironmentSchema = z.strictObject({
	osPlatform: z.string().min(1),
	cpuArch: z.string().min(1),
	nodeVersion: z.string().min(1),
	nodeModulesAbi: z.string().min(1),
	platformKey: z.string().min(1),
	dependencyScope: validationDependencyScopeSchema,
	rootLockfileSha256: z.string().regex(SHA256_PATTERN).nullable(),
	webLockfileSha256: z.string().regex(SHA256_PATTERN).nullable(),
	desktopLockfileSha256: z.string().regex(SHA256_PATTERN).nullable(),
	installedRootDependencyMetadataSha256: z.string().regex(SHA256_PATTERN).nullable(),
	installedWebDependencyMetadataSha256: z.string().regex(SHA256_PATTERN).nullable(),
	installedDesktopDependencyMetadataSha256: z.string().regex(SHA256_PATTERN).nullable(),
	environmentKeySha256: z.string().regex(SHA256_PATTERN),
});
export type ValidationRuntimeEnvironment = z.infer<typeof validationRuntimeEnvironmentSchema>;

export const validationSubtreeFingerprintSchema = z.strictObject({
	subtreeScope: validationSubtreeScopeSchema,
	treeOid: z.string().regex(GIT_OBJECT_ID_PATTERN),
	contentManifestSha256: z.string().regex(SHA256_PATTERN),
	subtreeTreeOid: z.string().regex(GIT_OBJECT_ID_PATTERN).nullable(),
	sharedDependencyFilesCount: z.number().int().nonnegative(),
	sharedDependencyFilesDigestSha256: z.string().regex(SHA256_PATTERN),
	targetFingerprintSha256: z.string().regex(SHA256_PATTERN),
});
export type ValidationSubtreeFingerprint = z.infer<typeof validationSubtreeFingerprintSchema>;

export const sharedValidationReceiptSchema = z.strictObject({
	kind: z.literal(SHARED_VALIDATION_RECEIPT_KIND),
	schemaVersion: z.literal(SHARED_VALIDATION_RECEIPT_SCHEMA_VERSION),
	receiptId: z.string().min(1),
	gitCommonDirectory: z.string().min(1),
	commitSha: z.string().regex(GIT_OBJECT_ID_PATTERN),
	treeOid: z.string().regex(GIT_OBJECT_ID_PATTERN),
	contentManifestSha256: z.string().regex(SHA256_PATTERN),
	subtreeScope: validationSubtreeScopeSchema,
	subtreeFingerprint: validationSubtreeFingerprintSchema,
	suiteScope: validationSuiteScopeSchema,
	argv: z.array(z.string().min(1)).min(1),
	commandIdentityKey: z.string().min(1),
	environment: validationRuntimeEnvironmentSchema,
	status: z.enum(["passed", "failed"]),
	exitCode: z.number().int(),
	stdoutPath: z.string().min(1),
	stdoutSha256: z.string().regex(SHA256_PATTERN),
	stderrPath: z.string().min(1),
	stderrSha256: z.string().regex(SHA256_PATTERN),
	startedAtIso: z
		.string()
		.min(1)
		.refine((value) => Number.isFinite(Date.parse(value)), "startedAtIso 必须为有效时间戳"),
	concludedAtIso: z
		.string()
		.min(1)
		.refine((value) => Number.isFinite(Date.parse(value)), "concludedAtIso 必须为有效时间戳"),
	producerKind: z.enum(["mainline-test-train", "incremental-ledger", "manual-check"]),
	producerRunId: z.string().min(1).nullable(),
});
export type SharedValidationReceipt = z.infer<typeof sharedValidationReceiptSchema>;

export interface VerifiedSharedValidationReceiptMatch {
	receipt: SharedValidationReceipt;
	receiptPath: string;
	receiptSha256: string;
}

export interface CleanCandidateTreeSnapshot {
	commitSha: string;
	treeOid: string;
	contentManifestSha256: string;
}

export class UnresolvableSubtreeDependencyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnresolvableSubtreeDependencyError";
	}
}

// web-ui 子树外部共享依赖的保守覆盖清单（与 local-deploy preparer 保持逐项一致）：
// 1) 整个目录按 Git tree OID 绑定；2) 显式跨包源文件与根配置按内容+可执行位绑定；
// 3) 若 web-ui 出现清单之外的 ../ 跨目录引用，按 fail-closed 抛 UnresolvableSubtreeDependencyError 回退整树。
export const WEB_UI_SHARED_TREE_DIRS = ["src/core", "test/output-mode"] as const;

export const WEB_UI_SHARED_SOURCE_FILES = [
	"src/agent-conversation/agent-conversation-timeline-grouping.ts",
	"src/agent-conversation/agent-conversation-tool-call-display.ts",
	"src/conversation-tree/conversation-turn-projection.ts",
	"src/config/shortcut-utils.ts",
	"src/workspace/task-worktree-path.ts",
	"src/codex-conversation-storage/codex-native-configuration-override-toml-value.ts",
] as const;

export const WEB_UI_SHARED_CONFIG_TRIGGER_FILES = [
	"scripts/worktree-write-paths.mjs",
	"scripts/worktree-write-paths.d.mts",
	"package.json",
	"package-lock.json",
	"tsconfig.base.json",
	"biome.json",
	"scripts/run-resource-gated-command.ts",
	"test/utilities/host-test-resource-concurrency-gate.ts",
	"test/runtime-integration-serial-files.ts",
] as const;

export const DESKTOP_SHARED_CONFIG_TRIGGER_FILES = [
	"package.json",
	"package-lock.json",
	"tsconfig.base.json",
	"biome.json",
] as const;

function sha256Hex(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

export function serializeCanonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(serializeCanonicalJson).join(",")}]`;
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, entryValue]) => entryValue !== undefined)
			.sort(([left], [right]) => left.localeCompare(right));
		return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${serializeCanonicalJson(entryValue)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

export function resolveDependencyScopeForSuite(suiteScope: ValidationSuiteScope): ValidationDependencyScope {
	if (suiteScope === "desktop:test" || suiteScope === "desktop:typecheck") return "desktop";
	if (suiteScope === "lint") return "root";
	// 根 tsconfig.json 与根 Vitest 会直接加载 test/**/*.ts（含 ../../web-ui/node_modules/playwright 导入），
	// 因此 typecheck / root-tests / precommit-safe / runtime-integration / check:full 与 web 套件一样实际消费 root + web 依赖。
	return "web";
}

export function resolveSharedValidationReceiptStoreRoot(options?: {
	storeRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): string {
	if (options?.storeRootDirectory?.trim()) {
		return resolve(options.storeRootDirectory.trim());
	}
	const env = options?.env ?? process.env;
	const envOverride = env[SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR]?.trim();
	if (envOverride) return resolve(envOverride);
	const home = env.HOME?.trim() || homedir();
	return join(resolve(home), ".cline", "kanban-test-ephemeral", "shared-validation-receipts");
}

export function resolveGitCommonDirectory(repositoryPath: string, env?: NodeJS.ProcessEnv): string {
	const raw = runReadOnlyGit(repositoryPath, ["rev-parse", "--git-common-dir"], env).trim();
	const resolvedPath = isAbsolute(raw) ? raw : resolve(repositoryPath, raw);
	return existsSync(resolvedPath) ? realpathSync(resolvedPath) : resolve(resolvedPath);
}

function computeRepositoryBucketHash(gitCommonDirectory: string): string {
	return sha256Hex(gitCommonDirectory).slice(0, 16);
}

function computeFileSha256OrNull(filePath: string): string | null {
	if (!existsSync(filePath)) return null;
	try {
		const resolved = realpathSync(filePath);
		if (!statSync(resolved).isFile()) return null;
		return sha256Hex(readFileSync(resolved));
	} catch {
		return null;
	}
}

export function validationPlatformKey(
	osPlatform: string = process.platform,
	cpuArch: string = process.arch,
	nodeVersion: string = process.version,
) {
	const nodeMajor = /^v?(\d+)/u.exec(nodeVersion)?.[1] ?? nodeVersion;
	return `${osPlatform}-${cpuArch}-node${nodeMajor}`;
}

export function computeValidationRuntimeEnvironment(
	repositoryPath: string,
	overrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
		dependencyScope?: ValidationDependencyScope;
	},
): ValidationRuntimeEnvironment {
	const osPlatform = overrides?.osPlatform ?? process.platform;
	const cpuArch = overrides?.cpuArch ?? process.arch;
	const nodeVersion = overrides?.nodeVersion ?? process.version;
	const nodeModulesAbi = overrides?.nodeModulesAbi ?? process.versions.modules;
	const dependencyScope = overrides?.dependencyScope ?? "root";
	const platformKey = validationPlatformKey(osPlatform, cpuArch, nodeVersion);

	const rootLockfileSha256 = computeFileSha256OrNull(join(repositoryPath, "package-lock.json"));
	const webLockfileSha256 = computeFileSha256OrNull(join(repositoryPath, "web-ui", "package-lock.json"));
	const desktopLockfileSha256 = computeFileSha256OrNull(
		join(repositoryPath, "packages", "desktop", "package-lock.json"),
	);
	const installedRootDependencyMetadataSha256 = computeFileSha256OrNull(
		join(repositoryPath, "node_modules", ".package-lock.json"),
	);
	const installedWebDependencyMetadataSha256 = computeFileSha256OrNull(
		join(repositoryPath, "web-ui", "node_modules", ".package-lock.json"),
	);
	const installedDesktopDependencyMetadataSha256 = computeFileSha256OrNull(
		join(repositoryPath, "packages", "desktop", "node_modules", ".package-lock.json"),
	);

	// 仅绑定该套件作用域实际消费的依赖元数据（例如 local-redeployment 不安装 desktop 依赖）
	const scopedIdentityPayload: Record<string, unknown> = {
		osPlatform,
		cpuArch,
		nodeVersion,
		nodeModulesAbi,
		dependencyScope,
		rootLockfileSha256,
		installedRootDependencyMetadataSha256,
	};
	if (dependencyScope === "web") {
		scopedIdentityPayload.webLockfileSha256 = webLockfileSha256;
		scopedIdentityPayload.installedWebDependencyMetadataSha256 = installedWebDependencyMetadataSha256;
	} else if (dependencyScope === "desktop") {
		scopedIdentityPayload.desktopLockfileSha256 = desktopLockfileSha256;
		scopedIdentityPayload.installedDesktopDependencyMetadataSha256 = installedDesktopDependencyMetadataSha256;
	}

	return validationRuntimeEnvironmentSchema.parse({
		osPlatform,
		cpuArch,
		nodeVersion,
		nodeModulesAbi,
		platformKey,
		dependencyScope,
		rootLockfileSha256,
		webLockfileSha256,
		desktopLockfileSha256,
		installedRootDependencyMetadataSha256,
		installedWebDependencyMetadataSha256,
		installedDesktopDependencyMetadataSha256,
		environmentKeySha256: sha256Hex(serializeCanonicalJson(scopedIdentityPayload)),
	});
}

function encodeUint64Be(length: number): Buffer {
	const buffer = Buffer.alloc(8);
	buffer.writeBigUInt64BE(BigInt(length));
	return buffer;
}

/**
 * 与 `.codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs`
 * 中 `captureVerifiedCandidateSourceSnapshot` 保持字节级一致的干净树内容清单摘要。
 */
export function captureCleanCandidateTreeSnapshot(
	repositoryPath: string,
	commitRef = "HEAD",
	env?: NodeJS.ProcessEnv,
): CleanCandidateTreeSnapshot {
	const porcelain = runReadOnlyGit(repositoryPath, ["status", "--porcelain=v1", "--untracked-files=all"], env).trim();
	if (porcelain.length > 0) {
		throw new Error("工作目录包含未提交变更（WIP），无法签发干净候选树验证收据");
	}
	const commitSha = runReadOnlyGit(repositoryPath, ["rev-parse", "--verify", `${commitRef}^{commit}`], env).trim();
	const treeOid = runReadOnlyGit(repositoryPath, ["rev-parse", "--verify", `${commitSha}^{tree}`], env).trim();
	const headTreeOid = runReadOnlyGit(repositoryPath, ["rev-parse", "--verify", "HEAD^{tree}"], env).trim();
	if (headTreeOid !== treeOid) {
		throw new Error(`工作目录 HEAD 树（${headTreeOid}）与目标提交树（${treeOid}）不一致`);
	}

	const entries = runReadOnlyGit(repositoryPath, ["ls-tree", "-r", "-z", "--full-tree", commitSha], env)
		.split("\0")
		.filter(Boolean)
		.sort((left, right) =>
			Buffer.compare(
				Buffer.from(left.slice(left.indexOf("\t") + 1)),
				Buffer.from(right.slice(right.indexOf("\t") + 1)),
			),
		);

	const manifest = createHash("sha256");
	for (const entry of entries) {
		const tabIndex = entry.indexOf("\t");
		const [mode, type, objectId] = entry.slice(0, tabIndex).split(" ");
		const relativePath = entry.slice(tabIndex + 1);
		if (type !== "blob" || !mode || !objectId) {
			throw new Error(`候选树包含非 blob 条目（${relativePath}），无法建立内容清单摘要`);
		}
		const fullPath = join(repositoryPath, relativePath);
		const stat = lstatSync(fullPath);
		const isSymlink = mode === "120000";
		if ((isSymlink && !stat.isSymbolicLink()) || (!isSymlink && !stat.isFile())) {
			throw new Error(`候选文件类型不匹配：${relativePath}`);
		}
		const contents = isSymlink ? Buffer.from(readlinkSync(fullPath)) : readFileSync(fullPath);
		const encodedPath = Buffer.from(relativePath);
		manifest.update("P").update(encodeUint64Be(encodedPath.length)).update(encodedPath);
		manifest.update(isSymlink ? "L" : `F${stat.mode & 0o111 ? "X" : "-"}`);
		manifest.update(encodeUint64Be(contents.length)).update(contents);
		const observedBlobId = createHash(objectId.length === 40 ? "sha1" : "sha256")
			.update(`blob ${contents.length}\0`)
			.update(contents)
			.digest("hex");
		if (observedBlobId !== objectId || (!isSymlink && Boolean(stat.mode & 0o111) !== (mode === "100755"))) {
			throw new Error(`候选文件内容或权限漂移：${relativePath}`);
		}
	}

	return { commitSha, treeOid, contentManifestSha256: manifest.digest("hex") };
}

function collectSourceFilesForCrossProjectCheck(repositoryRoot: string, subprojectDir: string): string[] {
	const results: string[] = [];
	for (const configFile of ["vitest.config.ts", "vite.config.ts"]) {
		const abs = join(repositoryRoot, subprojectDir, configFile);
		if (existsSync(abs) && statSync(abs).isFile()) {
			results.push(abs);
		}
	}
	const walk = (dirPath: string): void => {
		if (!existsSync(dirPath)) return;
		for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
			const full = join(dirPath, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name)) {
				results.push(full);
			}
		}
	};
	walk(join(repositoryRoot, subprojectDir, "src"));
	return results;
}

function assertAllCrossProjectReferencesCovered(
	repositoryPath: string,
	subprojectDir: string,
	coveredTreeDirs: readonly string[],
	coveredFiles: ReadonlySet<string>,
): void {
	const repoRoot = realpathSync(repositoryPath);
	const subprojectPrefix = `${subprojectDir}/`;
	const coveredPrefixes = [subprojectPrefix, ...coveredTreeDirs.map((dir) => `${dir}/`)];
	const filesToScan = collectSourceFilesForCrossProjectCheck(repoRoot, subprojectDir);

	for (const filePath of filesToScan) {
		const content = readFileSync(filePath, "utf8");
		for (const match of content.matchAll(EXTERNAL_IMPORT_SPECIFIER_PATTERN)) {
			const specifier = match[1];
			if (!specifier) continue;
			const resolved = resolve(dirname(filePath), specifier);
			const rel = relative(repoRoot, resolved).replaceAll("\\", "/");
			if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
				throw new UnresolvableSubtreeDependencyError(
					`${subprojectDir} 引用了仓库外路径（${specifier}），按 fail-closed 停用子树复用`,
				);
			}
			const candidates = [rel, `${rel}.ts`, `${rel}.tsx`, rel.replace(/\.js$/u, ".ts")];
			const covered = candidates.some(
				(candidate) =>
					coveredPrefixes.some((prefix) => candidate.startsWith(prefix)) || coveredFiles.has(candidate),
			);
			if (!covered) {
				throw new UnresolvableSubtreeDependencyError(
					`${subprojectDir} 引入了覆盖清单外的跨包依赖（${rel}），按 fail-closed 停用子树复用`,
				);
			}
		}
	}
}

export function computeValidationSubtreeFingerprint(
	repositoryPath: string,
	subtreeScope: ValidationSubtreeScope,
	commitRef = "HEAD",
	env?: NodeJS.ProcessEnv,
	precomputedSnapshot?: CleanCandidateTreeSnapshot,
): {
	commitSha: string;
	fingerprint: ValidationSubtreeFingerprint;
} {
	const snapshot = precomputedSnapshot ?? captureCleanCandidateTreeSnapshot(repositoryPath, commitRef, env);

	if (subtreeScope === "full-tree") {
		const targetFingerprintSha256 = sha256Hex(
			serializeCanonicalJson({
				subtreeScope,
				treeOid: snapshot.treeOid,
				contentManifestSha256: snapshot.contentManifestSha256,
			}),
		);
		return {
			commitSha: snapshot.commitSha,
			fingerprint: validationSubtreeFingerprintSchema.parse({
				subtreeScope,
				treeOid: snapshot.treeOid,
				contentManifestSha256: snapshot.contentManifestSha256,
				subtreeTreeOid: snapshot.treeOid,
				sharedDependencyFilesCount: 0,
				sharedDependencyFilesDigestSha256: sha256Hex("[]"),
				targetFingerprintSha256,
			}),
		};
	}

	const isWebUi = subtreeScope === "web-ui-subtree";
	const subprojectDir = isWebUi ? "web-ui" : "packages/desktop";
	const coveredTreeDirs: readonly string[] = isWebUi ? WEB_UI_SHARED_TREE_DIRS : [];
	const explicitFiles: readonly string[] = isWebUi
		? [...WEB_UI_SHARED_SOURCE_FILES, ...WEB_UI_SHARED_CONFIG_TRIGGER_FILES]
		: DESKTOP_SHARED_CONFIG_TRIGGER_FILES;

	const subtreeTreeOid = tryRunReadOnlyGit(
		repositoryPath,
		["rev-parse", "--verify", `${snapshot.commitSha}:${subprojectDir}`],
		env,
	);
	if (!subtreeTreeOid || !GIT_OBJECT_ID_PATTERN.test(subtreeTreeOid)) {
		throw new Error(`无法解析子树 ${subprojectDir} 的 Git tree OID`);
	}

	assertAllCrossProjectReferencesCovered(repositoryPath, subprojectDir, coveredTreeDirs, new Set(explicitFiles));

	const treeEntries = [...coveredTreeDirs].sort().map((dir) => ({
		dir,
		treeOid: tryRunReadOnlyGit(repositoryPath, ["rev-parse", "--verify", `${snapshot.commitSha}:${dir}`], env),
	}));
	const fileEntries: Array<{ path: string; sha256: string; executable: boolean }> = [];
	for (const relPath of [...new Set(explicitFiles)].sort()) {
		const fullPath = join(repositoryPath, relPath);
		if (!existsSync(fullPath)) continue;
		const stat = lstatSync(fullPath);
		const contents = stat.isSymbolicLink() ? Buffer.from(readlinkSync(fullPath)) : readFileSync(fullPath);
		fileEntries.push({
			path: relPath,
			sha256: sha256Hex(contents),
			executable: !stat.isSymbolicLink() && Boolean(stat.mode & 0o111),
		});
	}

	const sharedDependencyFilesDigestSha256 = sha256Hex(
		serializeCanonicalJson({ dirs: treeEntries, files: fileEntries }),
	);
	const targetFingerprintSha256 = sha256Hex(
		serializeCanonicalJson({
			subtreeScope,
			subtreeTreeOid,
			sharedDependencyFilesDigestSha256,
		}),
	);

	return {
		commitSha: snapshot.commitSha,
		fingerprint: validationSubtreeFingerprintSchema.parse({
			subtreeScope,
			treeOid: snapshot.treeOid,
			contentManifestSha256: snapshot.contentManifestSha256,
			subtreeTreeOid,
			sharedDependencyFilesCount: treeEntries.filter((entry) => entry.treeOid !== null).length + fileEntries.length,
			sharedDependencyFilesDigestSha256,
			targetFingerprintSha256,
		}),
	};
}

export function createNormalizedValidationCommandIdentityKey(argv: readonly string[]): string {
	return serializeCanonicalJson(argv.map((segment) => segment.trim()).filter(Boolean));
}

/**
 * 强校验 argv 确实对应声明的 suiteScope（防单文件测试或错误命令冒充全量套件收据）。
 */
export function doesArgvMatchValidationSuiteScope(argv: readonly string[], suiteScope: ValidationSuiteScope): boolean {
	if (argv.length < 3) return false;
	const first = basename(argv[0] ?? "");
	const argOffset =
		first === "npm" ? 1 : first === "node" && /npm(?:-cli)?(?:\.[cm]?js)?$/u.test(basename(argv[1] ?? "")) ? 2 : -1;
	if (argOffset === -1) return false;
	const rest = argv.slice(argOffset);

	if (suiteScope === "desktop:typecheck" || suiteScope === "desktop:test") {
		if (rest.length !== 4 || rest[0] !== "--prefix" || rest[1] !== "packages/desktop" || rest[2] !== "run") {
			return false;
		}
		return suiteScope === "desktop:typecheck" ? rest[3] === "typecheck" : rest[3] === "test";
	}

	if (rest.length !== 2 || rest[0] !== "run") return false;
	const scriptName = rest[1];
	switch (suiteScope) {
		case "typecheck":
			return scriptName === "typecheck";
		case "web:typecheck":
			return scriptName === "web:typecheck";
		case "lint":
			return scriptName === "lint";
		case "precommit-safe":
			return scriptName === "test:precommit" || scriptName === "test:fast";
		case "runtime-integration-parallel":
			return scriptName === "test:integration:parallel";
		case "runtime-integration-serial":
			return scriptName === "test:integration:serial";
		case "runtime-integration":
			return scriptName === "test:integration";
		case "root-tests":
			return scriptName === "test" || scriptName === "test:full";
		case "web:test":
			return scriptName === "web:test" || scriptName === "web:test:full";
		case "check:full":
			return scriptName === "check" || scriptName === "check:full";
	}
}

export function getReceiptBucketDirectory(
	storeRootDirectory: string,
	gitCommonDirectory: string,
	environmentKeySha256: string,
	suiteScope: ValidationSuiteScope,
	targetFingerprintSha256: string,
): string {
	const safeSuite = suiteScope.replaceAll(":", "_");
	if (!SAFE_SEGMENT_PATTERN.test(safeSuite)) {
		throw new Error(`非法验证套件作用域：${suiteScope}`);
	}
	return join(
		storeRootDirectory,
		computeRepositoryBucketHash(gitCommonDirectory),
		environmentKeySha256,
		safeSuite,
		targetFingerprintSha256,
	);
}

async function computeRegularFileSha256(filePath: string): Promise<string> {
	const stat = await lstat(filePath);
	if (!stat.isFile()) {
		throw new Error(`收据证明文件不是普通文件：${filePath}`);
	}
	return await new Promise<string>((resolveHash, rejectHash) => {
		const hash = createHash("sha256");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.once("error", rejectHash);
		stream.once("end", () => resolveHash(hash.digest("hex")));
	});
}

function isPathInsideRoot(rootDirectory: string, candidatePath: string): boolean {
	const rel = relative(rootDirectory, candidatePath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export async function recordSharedValidationReceipt(options: {
	storeRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	repositoryPath: string;
	commitRef?: string;
	subtreeScope: ValidationSubtreeScope;
	suiteScope: ValidationSuiteScope;
	argv: readonly string[];
	status: "passed" | "failed";
	exitCode: number;
	stdoutContent?: string | Buffer;
	stderrContent?: string | Buffer;
	stdoutSourcePath?: string;
	stderrSourcePath?: string;
	startedAtIso: string;
	concludedAtIso: string;
	producerKind: "mainline-test-train" | "incremental-ledger" | "manual-check";
	producerRunId?: string | null;
	expectedEnvironmentKeySha256?: string;
	expectedCommitSha?: string;
	expectedTreeOid?: string;
	expectedContentManifestSha256?: string;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
}): Promise<VerifiedSharedValidationReceiptMatch> {
	if (!doesArgvMatchValidationSuiteScope(options.argv, options.suiteScope)) {
		throw new Error(
			`命令 argv（${options.argv.join(" ")}）与声明的套件作用域 ${options.suiteScope} 不一致，拒绝签发收据`,
		);
	}
	if (options.subtreeScope === "web-ui-subtree" && options.suiteScope !== "web:test") {
		throw new Error(`web-ui-subtree 收据仅允许用于 web:test（收到 ${options.suiteScope}）`);
	}

	const storeRoot = resolveSharedValidationReceiptStoreRoot({
		storeRootDirectory: options.storeRootDirectory,
		env: options.env,
	});
	const gitCommonDirectory = resolveGitCommonDirectory(options.repositoryPath, options.env);
	const environment = computeValidationRuntimeEnvironment(options.repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: resolveDependencyScopeForSuite(options.suiteScope),
	});
	if (
		options.expectedEnvironmentKeySha256 &&
		environment.environmentKeySha256 !== options.expectedEnvironmentKeySha256
	) {
		throw new Error(
			`执行期间运行环境指纹漂移（expected=${options.expectedEnvironmentKeySha256.slice(0, 12)}, actual=${environment.environmentKeySha256.slice(0, 12)}），拒绝把旧依赖结果签发给新环境`,
		);
	}
	const { commitSha, fingerprint } = computeValidationSubtreeFingerprint(
		options.repositoryPath,
		options.subtreeScope,
		options.commitRef ?? "HEAD",
		options.env,
	);
	if (
		(options.expectedCommitSha && commitSha !== options.expectedCommitSha) ||
		(options.expectedTreeOid && fingerprint.treeOid !== options.expectedTreeOid) ||
		(options.expectedContentManifestSha256 &&
			fingerprint.contentManifestSha256 !== options.expectedContentManifestSha256)
	) {
		throw new Error("执行期间候选树或内容清单发生漂移，拒绝签发共享验证收据");
	}
	const receiptId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
	const bucketDir = getReceiptBucketDirectory(
		storeRoot,
		gitCommonDirectory,
		environment.environmentKeySha256,
		options.suiteScope,
		fingerprint.targetFingerprintSha256,
	);
	const logsDir = join(bucketDir, `${receiptId}.logs`);
	await mkdir(logsDir, { recursive: true });

	const stdoutPath = join(logsDir, "stdout.log");
	const stderrPath = join(logsDir, "stderr.log");
	if (options.stdoutSourcePath) {
		await copyFile(options.stdoutSourcePath, stdoutPath);
		await chmod(stdoutPath, 0o600);
	} else {
		await writeFileAtomically(stdoutPath, options.stdoutContent ?? "");
	}
	if (options.stderrSourcePath) {
		await copyFile(options.stderrSourcePath, stderrPath);
		await chmod(stderrPath, 0o600);
	} else {
		await writeFileAtomically(stderrPath, options.stderrContent ?? "");
	}

	const receipt = sharedValidationReceiptSchema.parse({
		kind: SHARED_VALIDATION_RECEIPT_KIND,
		schemaVersion: SHARED_VALIDATION_RECEIPT_SCHEMA_VERSION,
		receiptId,
		gitCommonDirectory,
		commitSha,
		treeOid: fingerprint.treeOid,
		contentManifestSha256: fingerprint.contentManifestSha256,
		subtreeScope: options.subtreeScope,
		subtreeFingerprint: fingerprint,
		suiteScope: options.suiteScope,
		argv: [...options.argv],
		commandIdentityKey: createNormalizedValidationCommandIdentityKey(options.argv),
		environment,
		status: options.status,
		exitCode: options.exitCode,
		stdoutPath,
		stdoutSha256: await computeRegularFileSha256(stdoutPath),
		stderrPath,
		stderrSha256: await computeRegularFileSha256(stderrPath),
		startedAtIso: options.startedAtIso,
		concludedAtIso: options.concludedAtIso,
		producerKind: options.producerKind,
		producerRunId: options.producerRunId ?? null,
	});

	const receiptPath = join(bucketDir, `${receiptId}.json`);
	const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
	await writeFileAtomically(receiptPath, serialized);
	return { receipt, receiptPath, receiptSha256: sha256Hex(serialized) };
}

export async function verifySharedValidationReceiptFile(options: {
	receiptPath: string;
	expectedGitCommonDirectory: string;
	expectedEnvironment: ValidationRuntimeEnvironment;
	expectedSubtreeFingerprint: ValidationSubtreeFingerprint;
	expectedSuiteScope?: ValidationSuiteScope;
	storeRootDirectory?: string;
}): Promise<VerifiedSharedValidationReceiptMatch | null> {
	try {
		const resolvedReceiptPath = await realpath(options.receiptPath);
		if (options.storeRootDirectory) {
			const resolvedRoot = await realpath(options.storeRootDirectory);
			if (!isPathInsideRoot(resolvedRoot, resolvedReceiptPath)) return null;
		}
		if (!(await lstat(resolvedReceiptPath)).isFile()) return null;
		const rawBytes = await readFile(resolvedReceiptPath);
		const parsed = sharedValidationReceiptSchema.safeParse(JSON.parse(rawBytes.toString("utf8")));
		if (!parsed.success) return null;
		const receipt = parsed.data;

		if (
			receipt.gitCommonDirectory !== options.expectedGitCommonDirectory ||
			(options.expectedSuiteScope && receipt.suiteScope !== options.expectedSuiteScope) ||
			(receipt.subtreeScope === "web-ui-subtree" && receipt.suiteScope !== "web:test") ||
			!doesArgvMatchValidationSuiteScope(receipt.argv, receipt.suiteScope) ||
			receipt.commandIdentityKey !== createNormalizedValidationCommandIdentityKey(receipt.argv) ||
			receipt.environment.environmentKeySha256 !== options.expectedEnvironment.environmentKeySha256 ||
			receipt.subtreeScope !== options.expectedSubtreeFingerprint.subtreeScope ||
			receipt.subtreeFingerprint.targetFingerprintSha256 !==
				options.expectedSubtreeFingerprint.targetFingerprintSha256
		) {
			return null;
		}
		if (
			receipt.subtreeScope === "full-tree" &&
			(receipt.treeOid !== options.expectedSubtreeFingerprint.treeOid ||
				receipt.contentManifestSha256 !== options.expectedSubtreeFingerprint.contentManifestSha256)
		) {
			return null;
		}

		const receiptDir = dirname(resolvedReceiptPath);
		const resolvedStdoutPath = await realpath(receipt.stdoutPath);
		const resolvedStderrPath = await realpath(receipt.stderrPath);
		if (!isPathInsideRoot(receiptDir, resolvedStdoutPath) || !isPathInsideRoot(receiptDir, resolvedStderrPath)) {
			return null;
		}
		if (
			(await computeRegularFileSha256(resolvedStdoutPath)) !== receipt.stdoutSha256 ||
			(await computeRegularFileSha256(resolvedStderrPath)) !== receipt.stderrSha256
		) {
			return null;
		}
		if (receipt.status === "passed" && receipt.exitCode !== 0) return null;

		return { receipt, receiptPath: resolvedReceiptPath, receiptSha256: sha256Hex(rawBytes) };
	} catch {
		return null;
	}
}

export type LatestConclusiveSharedValidationReceipt =
	| { status: "passed"; match: VerifiedSharedValidationReceiptMatch; receiptPath: string }
	| { status: "failed"; receipt: SharedValidationReceipt; receiptPath: string; hasCorruptedNewerRecord?: boolean }
	| { status: "corrupted"; receiptPath: string; concludedAtMs: number };

/**
 * 查验并返回当前目标（整树或子树）与环境下的最新结论性收据（含 passed 与 failed）。
 * 严格 fail-closed：同仓库同桶内的损坏记录或无日志失败均阻断回退复用更早的 passed。
 */
export async function lookupLatestConclusiveSharedValidationReceipt(options: {
	storeRootDirectory?: string;
	/** 指定复验来源时，只跳过其他来源的已核验绿灯。任何更新的失败或损坏仍优先阻断。 */
	acceptPassedReceipt?: (match: VerifiedSharedValidationReceiptMatch) => boolean;
	env?: NodeJS.ProcessEnv;
	repositoryPath: string;
	commitRef?: string;
	subtreeScope: ValidationSubtreeScope;
	suiteScope: ValidationSuiteScope;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
	precomputedGitCommonDirectory?: string;
	precomputedEnvironment?: ValidationRuntimeEnvironment;
	precomputedSnapshot?: CleanCandidateTreeSnapshot;
	precomputedFingerprint?: ValidationSubtreeFingerprint;
}): Promise<LatestConclusiveSharedValidationReceipt | null> {
	if (options.subtreeScope === "web-ui-subtree" && options.suiteScope !== "web:test") return null;
	const storeRoot = resolveSharedValidationReceiptStoreRoot({
		storeRootDirectory: options.storeRootDirectory,
		env: options.env,
	});
	if (!existsSync(storeRoot)) return null;

	const gitCommonDirectory =
		options.precomputedGitCommonDirectory ?? resolveGitCommonDirectory(options.repositoryPath, options.env);
	const environment =
		options.precomputedEnvironment ??
		computeValidationRuntimeEnvironment(options.repositoryPath, {
			...options.environmentOverrides,
			dependencyScope: resolveDependencyScopeForSuite(options.suiteScope),
		});
	let fingerprint: ValidationSubtreeFingerprint;
	try {
		fingerprint =
			options.precomputedFingerprint ??
			computeValidationSubtreeFingerprint(
				options.repositoryPath,
				options.subtreeScope,
				options.commitRef ?? "HEAD",
				options.env,
				options.precomputedSnapshot,
			).fingerprint;
	} catch (error) {
		if (error instanceof UnresolvableSubtreeDependencyError) return null;
		throw error;
	}

	const bucketDir = getReceiptBucketDirectory(
		storeRoot,
		gitCommonDirectory,
		environment.environmentKeySha256,
		options.suiteScope,
		fingerprint.targetFingerprintSha256,
	);
	if (!existsSync(bucketDir)) return null;

	const entries = await readdir(bucketDir, { withFileTypes: true });
	const observedRecords: Array<{
		receipt: SharedValidationReceipt | null;
		receiptPath: string;
		receiptId: string;
		concludedAtMs: number;
		startedAtMs: number;
		status: "passed" | "failed" | "corrupted";
		verifiedMatch: VerifiedSharedValidationReceiptMatch | null;
	}> = [];

	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const fullPath = join(bucketDir, entry.name);
		const resolvedFullPath = await realpath(fullPath).catch(() => fullPath);
		let rawJson: unknown;
		try {
			rawJson = JSON.parse(await readFile(fullPath, "utf8"));
		} catch {
			observedRecords.push({
				receipt: null,
				receiptPath: resolvedFullPath,
				receiptId: entry.name,
				concludedAtMs: Number.MAX_SAFE_INTEGER,
				startedAtMs: Number.MAX_SAFE_INTEGER,
				status: "corrupted",
				verifiedMatch: null,
			});
			continue;
		}

		const parsed = sharedValidationReceiptSchema.safeParse(rawJson);
		if (!parsed.success) {
			observedRecords.push({
				receipt: null,
				receiptPath: resolvedFullPath,
				receiptId: entry.name,
				concludedAtMs: Number.MAX_SAFE_INTEGER,
				startedAtMs: Number.MAX_SAFE_INTEGER,
				status: "corrupted",
				verifiedMatch: null,
			});
			continue;
		}

		const receipt = parsed.data;
		if (
			receipt.gitCommonDirectory !== gitCommonDirectory ||
			receipt.suiteScope !== options.suiteScope ||
			receipt.subtreeScope !== options.subtreeScope ||
			!doesArgvMatchValidationSuiteScope(receipt.argv, receipt.suiteScope) ||
			receipt.environment.environmentKeySha256 !== environment.environmentKeySha256 ||
			receipt.subtreeFingerprint.targetFingerprintSha256 !== fingerprint.targetFingerprintSha256
		) {
			continue;
		}
		const verifiedMatch = await verifySharedValidationReceiptFile({
			receiptPath: fullPath,
			expectedGitCommonDirectory: gitCommonDirectory,
			expectedEnvironment: environment,
			expectedSubtreeFingerprint: fingerprint,
			expectedSuiteScope: options.suiteScope,
			storeRootDirectory: storeRoot,
		});
		observedRecords.push({
			receipt,
			receiptPath: resolvedFullPath,
			receiptId: receipt.receiptId,
			concludedAtMs: Date.parse(receipt.concludedAtIso) || 0,
			startedAtMs: Date.parse(receipt.startedAtIso) || 0,
			status: receipt.status === "passed" && receipt.exitCode === 0 ? "passed" : "failed",
			verifiedMatch,
		});
	}
	if (observedRecords.length === 0) return null;

	const statusRank = (status: "passed" | "failed" | "corrupted"): number =>
		status === "failed" ? 0 : status === "corrupted" ? 1 : 2;
	observedRecords.sort(
		(left, right) =>
			right.concludedAtMs - left.concludedAtMs ||
			statusRank(left.status) - statusRank(right.status) ||
			right.startedAtMs - left.startedAtMs ||
			right.receiptId.localeCompare(left.receiptId),
	);

	const latest = observedRecords.find(
		(record) =>
			!options.acceptPassedReceipt ||
			record.status !== "passed" ||
			!record.verifiedMatch ||
			options.acceptPassedReceipt(record.verifiedMatch),
	);
	if (!latest) return null;
	if (latest.status === "failed" && latest.receipt) {
		return { status: "failed", receipt: latest.receipt, receiptPath: latest.receiptPath };
	}
	if (latest.status === "passed" && latest.verifiedMatch) {
		return { status: "passed", match: latest.verifiedMatch, receiptPath: latest.verifiedMatch.receiptPath };
	}
	const latestFailure = observedRecords.find((record) => record.status === "failed" && record.receipt !== null);
	if (latestFailure?.receipt) {
		return {
			status: "failed",
			receipt: latestFailure.receipt,
			receiptPath: latestFailure.receiptPath,
			hasCorruptedNewerRecord: true,
		};
	}
	return { status: "corrupted", receiptPath: latest.receiptPath, concludedAtMs: latest.concludedAtMs };
}

/**
 * 跨作用域统一查询可复用的最新 passed 共享收据（例如 `web:test` 同时核验 `web-ui-subtree` 与 `full-tree`）：
 * - 按 `Date.parse(concludedAtIso)` 毫秒值合并所有候选作用域结论；
 * - 任一候选作用域出现 `corrupted`、`hasCorruptedNewerRecord` 或非 `UnresolvableSubtreeDependencyError` 异常时立即 fail-closed 返回 `null`；
 * - 同时间戳冲突时 `failed` 严格优先于 `passed`。
 */
export async function lookupLatestPassedSharedValidationReceiptAcrossScopes(options: {
	storeRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	repositoryPath: string;
	commitRef?: string;
	subtreeScopes: readonly ValidationSubtreeScope[];
	suiteScope: ValidationSuiteScope;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
	precomputedGitCommonDirectory?: string;
	precomputedEnvironment?: ValidationRuntimeEnvironment;
	precomputedSnapshot?: CleanCandidateTreeSnapshot;
}): Promise<{ subtreeScope: ValidationSubtreeScope; match: VerifiedSharedValidationReceiptMatch } | null> {
	const safety = evaluateSharedValidationReceiptSafetyGate({
		suiteScope: options.suiteScope,
		repositoryPath: options.repositoryPath,
		env: options.env,
	});
	if (!safety.allowed) {
		return null;
	}
	const observed: Array<
		| {
				subtreeScope: ValidationSubtreeScope;
				status: "passed";
				concludedAtMs: number;
				match: VerifiedSharedValidationReceiptMatch;
		  }
		| {
				subtreeScope: ValidationSubtreeScope;
				status: "failed";
				concludedAtMs: number;
		  }
	> = [];
	for (const subtreeScope of options.subtreeScopes) {
		try {
			const conclusive = await lookupLatestConclusiveSharedValidationReceipt({
				storeRootDirectory: options.storeRootDirectory,
				env: options.env,
				repositoryPath: options.repositoryPath,
				commitRef: options.commitRef,
				subtreeScope,
				suiteScope: options.suiteScope,
				environmentOverrides: options.environmentOverrides,
				precomputedGitCommonDirectory: options.precomputedGitCommonDirectory,
				precomputedEnvironment: options.precomputedEnvironment,
				precomputedSnapshot: options.precomputedSnapshot,
			});
			if (!conclusive) continue;
			if (conclusive.status === "corrupted") {
				return null;
			}
			if (conclusive.status === "failed") {
				if (conclusive.hasCorruptedNewerRecord) {
					return null;
				}
				observed.push({
					subtreeScope,
					status: "failed",
					concludedAtMs: Date.parse(conclusive.receipt.concludedAtIso) || 0,
				});
				continue;
			}
			observed.push({
				subtreeScope,
				status: "passed",
				concludedAtMs: Date.parse(conclusive.match.receipt.concludedAtIso) || 0,
				match: conclusive.match,
			});
		} catch (error) {
			if (error instanceof UnresolvableSubtreeDependencyError) {
				continue;
			}
			return null;
		}
	}
	if (observed.length === 0) return null;
	observed.sort((left, right) => {
		const timeCmp = right.concludedAtMs - left.concludedAtMs;
		if (timeCmp !== 0) return timeCmp;
		if (left.status !== right.status) {
			return left.status === "failed" ? -1 : 1;
		}
		return left.subtreeScope.localeCompare(right.subtreeScope);
	});
	const winner = observed[0];
	if (winner?.status === "passed") {
		return { subtreeScope: winner.subtreeScope, match: winner.match };
	}
	return null;
}

export async function lookupLatestPassedSharedValidationReceipt(options: {
	storeRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	repositoryPath: string;
	commitRef?: string;
	subtreeScope: ValidationSubtreeScope;
	suiteScope: ValidationSuiteScope;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
	precomputedGitCommonDirectory?: string;
	precomputedEnvironment?: ValidationRuntimeEnvironment;
	precomputedSnapshot?: CleanCandidateTreeSnapshot;
	precomputedFingerprint?: ValidationSubtreeFingerprint;
}): Promise<VerifiedSharedValidationReceiptMatch | null> {
	const conclusive = await lookupLatestConclusiveSharedValidationReceipt(options);
	return conclusive?.status === "passed" ? conclusive.match : null;
}

/**
 * 扫描当前候选在共享收据池中的最新结论性收据路径列表（供 local-redeployment 自动挂载）。
 * 先检查本仓库环境桶目录是否含 .json 收据，空时 0ms 直接返回，不触发整树哈希。
 */
export async function discoverReusableSharedValidationReceiptPathsForCandidate(options: {
	storeRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	repositoryPath: string;
	commitRef?: string;
	environmentOverrides?: {
		osPlatform?: string;
		cpuArch?: string;
		nodeVersion?: string;
		nodeModulesAbi?: string;
	};
}): Promise<string[]> {
	const storeRoot = resolveSharedValidationReceiptStoreRoot({
		storeRootDirectory: options.storeRootDirectory,
		env: options.env,
	});
	if (!existsSync(storeRoot)) return [];

	const gitCommonDirectory = resolveGitCommonDirectory(options.repositoryPath, options.env);
	const repoStoreRoot = join(storeRoot, computeRepositoryBucketHash(gitCommonDirectory));
	if (!existsSync(repoStoreRoot)) return [];

	const rootEnv = computeValidationRuntimeEnvironment(options.repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: "root",
	});
	const webEnv = computeValidationRuntimeEnvironment(options.repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: "web",
	});

	const candidateSuites = [
		...CORE_COMMIT_VALIDATION_SUITES.map(({ suiteScope, subtreeScope }) => ({ suiteScope, subtreeScope })),
		// web:test 可由整树收据证明；check:full 是覆盖多项的合并收据
		{ suiteScope: "web:test" as const, subtreeScope: "full-tree" as const },
		{ suiteScope: "check:full" as const, subtreeScope: "full-tree" as const },
	].map((suite) => {
		const environment = resolveDependencyScopeForSuite(suite.suiteScope) === "root" ? rootEnv : webEnv;
		return {
			...suite,
			environment,
			suiteDir: join(repoStoreRoot, environment.environmentKeySha256, suite.suiteScope.replaceAll(":", "_")),
		};
	});

	const dirHasEntriesCache = new Map<string, boolean>();
	const activeLookups: typeof candidateSuites = [];
	for (const entry of candidateSuites) {
		let hasEntries = dirHasEntriesCache.get(entry.suiteDir);
		if (hasEntries === undefined) {
			hasEntries = false;
			if (existsSync(entry.suiteDir)) {
				const targetDirs = await readdir(entry.suiteDir, { withFileTypes: true }).catch(() => []);
				for (const target of targetDirs) {
					if (!target.isDirectory()) continue;
					const files = await readdir(join(entry.suiteDir, target.name), { withFileTypes: true }).catch(() => []);
					if (files.some((item) => item.isFile() && item.name.endsWith(".json"))) {
						hasEntries = true;
						break;
					}
				}
			}
			dirHasEntriesCache.set(entry.suiteDir, hasEntries);
		}
		if (hasEntries) activeLookups.push(entry);
	}
	if (activeLookups.length === 0) return [];

	const cleanSnapshot = captureCleanCandidateTreeSnapshot(
		options.repositoryPath,
		options.commitRef ?? "HEAD",
		options.env,
	);
	const fullTreeFingerprint = activeLookups.some((item) => item.subtreeScope === "full-tree")
		? computeValidationSubtreeFingerprint(
				options.repositoryPath,
				"full-tree",
				options.commitRef ?? "HEAD",
				options.env,
				cleanSnapshot,
			).fingerprint
		: null;
	let webUiSubtreeFingerprint: ValidationSubtreeFingerprint | null = null;
	if (activeLookups.some((item) => item.subtreeScope === "web-ui-subtree")) {
		try {
			webUiSubtreeFingerprint = computeValidationSubtreeFingerprint(
				options.repositoryPath,
				"web-ui-subtree",
				options.commitRef ?? "HEAD",
				options.env,
				cleanSnapshot,
			).fingerprint;
		} catch {
			webUiSubtreeFingerprint = null;
		}
	}

	const discovered = new Set<string>();
	for (const lookup of activeLookups) {
		const fingerprint = lookup.subtreeScope === "full-tree" ? fullTreeFingerprint : webUiSubtreeFingerprint;
		if (!fingerprint) continue;
		const conclusive = await lookupLatestConclusiveSharedValidationReceipt({
			...options,
			subtreeScope: lookup.subtreeScope,
			suiteScope: lookup.suiteScope,
			precomputedGitCommonDirectory: gitCommonDirectory,
			precomputedEnvironment: lookup.environment,
			precomputedSnapshot: cleanSnapshot,
			precomputedFingerprint: fingerprint,
		});
		// 损坏收据也要交给准备器：静默丢弃会让同项的旧绿灯（如前序部署报告）继续被复用
		if (conclusive) discovered.add(conclusive.receiptPath);
	}
	return [...discovered].sort();
}
