import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { z } from "zod";

export const SHARED_VALIDATION_RECEIPT_KIND = "cline-kanban-shared-validation-receipt" as const;
export const SHARED_VALIDATION_RECEIPT_SCHEMA_VERSION = 1 as const;
export const SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR = "KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GIT_OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SAFE_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;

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

// 覆盖所有能影响 web:test 执行、分流与断言的根仓与前端配置及包装脚本
export const WEB_UI_SHARED_CONFIG_TRIGGER_FILES = [
	"package.json",
	"package-lock.json",
	"tsconfig.base.json",
	"biome.json",
	"scripts/run-resource-gated-command.ts",
	"test/utilities/host-test-resource-concurrency-gate.ts",
	"test/output-mode/test-output-mode.ts",
	"test/output-mode/vitest-compact-reporter.ts",
	"web-ui/package.json",
	"web-ui/package-lock.json",
	"web-ui/tsconfig.json",
	"web-ui/vite.config.ts",
	"web-ui/vitest.config.ts",
	"web-ui/vitest.setup.ts",
	"web-ui/scripts/run-web-test.mjs",
] as const;

export const DESKTOP_SHARED_CONFIG_TRIGGER_FILES = [
	"package.json",
	"package-lock.json",
	"tsconfig.base.json",
	"biome.json",
	"packages/desktop/package.json",
	"packages/desktop/package-lock.json",
	"packages/desktop/tsconfig.json",
] as const;

function sha256Hex(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function serializeCanonicalJson(value: unknown): string {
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

function normalizeRepoRelativePath(rawPath: string): string {
	return rawPath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function createCleanGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const sourceEnv = env ?? process.env;
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(sourceEnv)) {
		if (!key.toUpperCase().startsWith("GIT_")) {
			clean[key] = value;
		}
	}
	clean.GIT_OPTIONAL_LOCKS = "0";
	clean.GIT_CONFIG_NOSYSTEM = "1";
	clean.GIT_TERMINAL_PROMPT = "0";
	return clean;
}

function runReadOnlyGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
	return execFileSync(
		"git",
		["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args],
		{
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
			env: createCleanGitEnv(env),
		},
	);
}

function tryRunReadOnlyGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string | null {
	try {
		return runReadOnlyGit(repositoryPath, args, env).trim();
	} catch {
		return null;
	}
}

export function resolveDependencyScopeForSuite(suiteScope: ValidationSuiteScope): ValidationDependencyScope {
	if (suiteScope === "web:test" || suiteScope === "web:typecheck") {
		return "web";
	}
	if (suiteScope === "desktop:test" || suiteScope === "desktop:typecheck") {
		return "desktop";
	}
	return "root";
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
	if (envOverride) {
		return resolve(envOverride);
	}
	const home = env.HOME?.trim() || homedir();
	return join(resolve(home), ".cline", "kanban-test-ephemeral", "shared-validation-receipts");
}

export function resolveGitCommonDirectory(repositoryPath: string, env?: NodeJS.ProcessEnv): string {
	const raw = runReadOnlyGit(repositoryPath, ["rev-parse", "--git-common-dir"], env).trim();
	const resolvedPath = isAbsolute(raw) ? raw : resolve(repositoryPath, raw);
	return existsSync(resolvedPath) ? realpathSync(resolvedPath) : resolve(resolvedPath);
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
	const majorMatch = /^v?(\d+)/u.exec(nodeVersion);
	const nodeMajor = majorMatch?.[1] ?? nodeVersion;
	const platformKey = `${osPlatform}-${cpuArch}-node${nodeMajor}`;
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

	// 仅绑定该套件作用域实际消费的依赖元数据（例如 local-redeployment 不安装 packages/desktop/node_modules，
	// 因此 root 与 web 套件的桶键不绑定 desktop 已安装依赖，防止真实部署复用恒失效）。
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
	const environmentKeySha256 = sha256Hex(serializeCanonicalJson(scopedIdentityPayload));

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
		environmentKeySha256,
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
		const header = entry.slice(0, tabIndex);
		const relativePath = entry.slice(tabIndex + 1);
		const [mode, type, objectId] = header.split(" ");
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
		if (isSymlink) {
			manifest.update("L");
		} else {
			manifest.update("F").update(stat.mode & 0o111 ? "X" : "-");
		}
		manifest.update(encodeUint64Be(contents.length)).update(contents);
		const observedBlobId = createHash(objectId.length === 40 ? "sha1" : "sha256")
			.update(`blob ${contents.length}\0`)
			.update(contents)
			.digest("hex");
		if (observedBlobId !== objectId || (!isSymlink && Boolean(stat.mode & 0o111) !== (mode === "100755"))) {
			throw new Error(`候选文件内容或权限漂移：${relativePath}`);
		}
	}

	return {
		commitSha,
		treeOid,
		contentManifestSha256: manifest.digest("hex"),
	};
}

const JS_REGEX_PREFIX_KEYWORDS = new Set([
	"return",
	"case",
	"throw",
	"typeof",
	"void",
	"delete",
	"in",
	"of",
	"instanceof",
	"new",
	"yield",
	"await",
	"else",
	"do",
]);
const JS_CONTROL_REGEX_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const JS_CONTROL_BLOCK_PAREN_KEYWORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);
const JS_DIRECT_BLOCK_KEYWORDS = new Set(["else", "try", "finally", "do", "catch", "static"]);
const JS_EXPRESSION_PREFIX_PUNCTUATORS = new Set([
	"(",
	"[",
	",",
	"=",
	"!",
	"?",
	":",
	"&",
	"|",
	"^",
	"~",
	"+",
	"-",
	"*",
	"/",
	"%",
	"<",
	">",
	"=>",
	";",
	"{",
	"${",
	"...",
]);

interface JsRegexDivisionContextTracker {
	canStartRegex(sourceText: string, slashIndex: number): boolean;
	onIdentifier(word: string): void;
	onLiteral(): void;
	onPunctuator(punct: string): void;
	onOpenParen(): void;
	onCloseParen(): void;
	onOpenBrace(): void;
	onCloseBrace(): void;
	onCloseBracket(): void;
	onTemplateInterpolationOpen(): void;
	onTemplateInterpolationClose(): void;
}

/**
 * 单遍前向扫描的 ECMAScript 正则/除法上下文跟踪器：
 * 精确区分对象字面量闭合 `}`（如 `{ valueOf: () => 12 } / ...` → 除法）与语句块闭合 `}`（如 `if (x) {} /[}}]/u` → 正则），
 * 以及控制语句头部闭合 `)`（`if (x) /re/` → 正则）与表达式闭合 `)`（`(a + b) / 2` → 除法）、后缀 `++`/`--` 与 JSX `</Tag>`。
 */
function createJsRegexDivisionContextTracker(): JsRegexDivisionContextTracker {
	let lastTokenKind: "start" | "punct" | "ident" | "literal" | "close_paren" | "close_brace" | "close_bracket" =
		"start";
	let lastTokenText = "";
	let lastIdentPrecededByDot = false;
	let lastAsyncWasStatementStart = false;
	let lastClosedParenAllowsRegex = false;
	let lastClosedParenStartsBlock = false;
	let lastClosedBraceAllowsRegex = false;
	let lastColonStartsBlock = false;
	let pendingDeclBlock = false;
	let pendingColonStartsBlock = false;
	const parenStack: Array<{ allowsRegexAfterClose: boolean; startsBlockAfterClose: boolean }> = [];
	const braceStack: Array<{ isStatementBlock: boolean }> = [];
	const templateSavedFrames: Array<{
		parenLen: number;
		braceLen: number;
		pendingDeclBlock: boolean;
		pendingColonStartsBlock: boolean;
		lastAsyncWasStatementStart: boolean;
	}> = [];

	const isCurrentPositionStatementStart = (): boolean =>
		lastTokenKind === "start" ||
		(lastTokenKind === "punct" &&
			(lastTokenText === ";" ||
				(lastTokenText === "{" && (braceStack[braceStack.length - 1]?.isStatementBlock ?? true)))) ||
		(lastTokenKind === "close_brace" && lastClosedBraceAllowsRegex) ||
		(lastTokenKind === "close_paren" && lastClosedParenAllowsRegex) ||
		(lastTokenKind === "ident" &&
			!lastIdentPrecededByDot &&
			(lastTokenText === "export" ||
				lastTokenText === "default" ||
				(lastTokenText === "async" && lastAsyncWasStatementStart) ||
				lastTokenText === "else" ||
				lastTokenText === "do"));

	return {
		canStartRegex(sourceText: string, slashIndex: number): boolean {
			// 仅当 `</` 严格匹配 JSX 闭合标签（如 `</>`、`</span>`、`</Foo.Bar>`）时才按 JSX 处理；
			// 避免把 JS 比较表达式 `x</[}]/u.test(x)` 误判为 JSX 闭合标签
			if (
				slashIndex > 0 &&
				sourceText[slashIndex - 1] === "<" &&
				/^\/(?:>|[A-Za-z_$][A-Za-z0-9_$.:-]*>)/u.test(sourceText.slice(slashIndex))
			) {
				return false;
			}
			if (lastTokenKind === "start") return true;
			if (lastTokenKind === "punct") return JS_EXPRESSION_PREFIX_PUNCTUATORS.has(lastTokenText);
			if (lastTokenKind === "ident") {
				return !lastIdentPrecededByDot && JS_REGEX_PREFIX_KEYWORDS.has(lastTokenText);
			}
			if (lastTokenKind === "close_paren") return lastClosedParenAllowsRegex;
			if (lastTokenKind === "close_brace") return lastClosedBraceAllowsRegex;
			return false;
		},
		onIdentifier(word: string): void {
			const precededByDot = lastTokenKind === "punct" && (lastTokenText === "." || lastTokenText === "?.");
			if (!precededByDot) {
				if (word === "async") {
					lastAsyncWasStatementStart = isCurrentPositionStatementStart();
				} else if (word === "function" || word === "class") {
					pendingDeclBlock = isCurrentPositionStatementStart();
					lastAsyncWasStatementStart = false;
				} else {
					lastAsyncWasStatementStart = false;
					if (word === "case") {
						pendingColonStartsBlock = true;
					} else if (
						word === "default" &&
						!(lastTokenKind === "ident" && !lastIdentPrecededByDot && lastTokenText === "export")
					) {
						pendingColonStartsBlock = true;
					}
				}
			} else {
				lastAsyncWasStatementStart = false;
			}
			lastIdentPrecededByDot = precededByDot;
			lastTokenKind = "ident";
			lastTokenText = word;
		},
		onLiteral(): void {
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			pendingDeclBlock = false;
			lastTokenKind = "literal";
			lastTokenText = "";
		},
		onPunctuator(punct: string): void {
			if (punct === ":") {
				lastColonStartsBlock = pendingColonStartsBlock;
				pendingColonStartsBlock = false;
			} else if (punct === ";" || punct === "?") {
				pendingColonStartsBlock = false;
				lastColonStartsBlock = false;
				pendingDeclBlock = false;
			} else if (punct === "=" || punct === "=>") {
				pendingDeclBlock = false;
			}
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "punct";
			lastTokenText = punct;
		},
		onOpenParen(): void {
			const isControlRegex =
				lastTokenKind === "ident" && !lastIdentPrecededByDot && JS_CONTROL_REGEX_PAREN_KEYWORDS.has(lastTokenText);
			const isControlBlock =
				(lastTokenKind === "ident" &&
					!lastIdentPrecededByDot &&
					JS_CONTROL_BLOCK_PAREN_KEYWORDS.has(lastTokenText)) ||
				pendingDeclBlock;
			pendingDeclBlock = false;
			lastAsyncWasStatementStart = false;
			parenStack.push({ allowsRegexAfterClose: isControlRegex, startsBlockAfterClose: isControlBlock });
			lastIdentPrecededByDot = false;
			lastTokenKind = "punct";
			lastTokenText = "(";
		},
		onCloseParen(): void {
			const top = parenStack.pop();
			lastClosedParenAllowsRegex = top?.allowsRegexAfterClose ?? false;
			lastClosedParenStartsBlock = top?.startsBlockAfterClose ?? false;
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "close_paren";
			lastTokenText = ")";
		},
		onOpenBrace(): void {
			let isStatementBlock = false;
			if (pendingDeclBlock) {
				isStatementBlock = true;
				pendingDeclBlock = false;
			} else if (lastTokenKind === "start") {
				isStatementBlock = true;
			} else if (lastTokenKind === "punct") {
				if (lastTokenText === ";" || lastTokenText === "=>") {
					isStatementBlock = true;
				} else if (lastTokenText === ":") {
					isStatementBlock = lastColonStartsBlock;
				} else if (lastTokenText === "{") {
					isStatementBlock = braceStack[braceStack.length - 1]?.isStatementBlock ?? true;
				} else {
					isStatementBlock = false;
				}
			} else if (lastTokenKind === "close_brace") {
				isStatementBlock = lastClosedBraceAllowsRegex;
			} else if (lastTokenKind === "close_paren") {
				isStatementBlock = lastClosedParenStartsBlock;
			} else if (lastTokenKind === "ident") {
				isStatementBlock = !lastIdentPrecededByDot && JS_DIRECT_BLOCK_KEYWORDS.has(lastTokenText);
			}
			pendingColonStartsBlock = false;
			lastColonStartsBlock = false;
			lastAsyncWasStatementStart = false;
			braceStack.push({ isStatementBlock });
			lastIdentPrecededByDot = false;
			lastTokenKind = "punct";
			lastTokenText = "{";
		},
		onCloseBrace(): void {
			const top = braceStack.pop();
			lastClosedBraceAllowsRegex = top?.isStatementBlock ?? false;
			pendingDeclBlock = false;
			pendingColonStartsBlock = false;
			lastColonStartsBlock = false;
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "close_brace";
			lastTokenText = "}";
		},
		onCloseBracket(): void {
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "close_bracket";
			lastTokenText = "]";
		},
		onTemplateInterpolationOpen(): void {
			templateSavedFrames.push({
				parenLen: parenStack.length,
				braceLen: braceStack.length,
				pendingDeclBlock,
				pendingColonStartsBlock,
				lastAsyncWasStatementStart,
			});
			pendingDeclBlock = false;
			pendingColonStartsBlock = false;
			lastColonStartsBlock = false;
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "punct";
			lastTokenText = "${";
		},
		onTemplateInterpolationClose(): void {
			const saved = templateSavedFrames.pop();
			if (saved) {
				parenStack.length = Math.min(parenStack.length, saved.parenLen);
				braceStack.length = Math.min(braceStack.length, saved.braceLen);
				pendingDeclBlock = saved.pendingDeclBlock;
				pendingColonStartsBlock = saved.pendingColonStartsBlock;
				lastAsyncWasStatementStart = saved.lastAsyncWasStatementStart;
			}
		},
	};
}

function scanRegexLiteralEndIndex(sourceText: string, slashIndex: number): number {
	const length = sourceText.length;
	let cur = slashIndex + 1;
	let inCharClass = false;
	while (cur < length) {
		const c = sourceText[cur];
		if (c === "\n" || c === "\r") return -1;
		if (c === "\\" && cur + 1 < length) {
			cur += 2;
			continue;
		}
		if (c === "[") {
			inCharClass = true;
			cur += 1;
			continue;
		}
		if (c === "]" && inCharClass) {
			inCharClass = false;
			cur += 1;
			continue;
		}
		if (c === "/" && !inCharClass) {
			cur += 1;
			while (cur < length && /[a-z]/iu.test(sourceText[cur] ?? "")) cur += 1;
			return cur;
		}
		cur += 1;
	}
	return -1;
}

/**
 * 零外部依赖的词法级注释剥离器（正确保留单引号/双引号/反引号字符串内部如 `"@/*"` 的字符），
 * 避免向 `dist/cli.js` 引入 8.7 MB 的 `typescript` devDependency，并与 `.mjs` 部署检查端保持完全一致。
 */
function stripJsAndJsonCommentsPreservingStrings(sourceText: string): string {
	let output = "";
	let index = 0;
	const length = sourceText.length;
	const templateExprBraceDepthStack: number[] = [];
	const tracker = createJsRegexDivisionContextTracker();

	const copyTemplateTextUntilInterpolationOrClose = (): void => {
		while (index < length) {
			const cur = sourceText[index];
			if (cur === "\\" && index + 1 < length) {
				output += cur + (sourceText[index + 1] ?? "");
				index += 2;
				continue;
			}
			if (cur === "$" && sourceText[index + 1] === "{") {
				output += "${";
				templateExprBraceDepthStack.push(0);
				tracker.onTemplateInterpolationOpen();
				index += 2;
				return;
			}
			output += cur;
			index += 1;
			if (cur === "`") {
				tracker.onLiteral();
				return;
			}
		}
	};

	while (index < length) {
		const ch = sourceText[index];
		const next = sourceText[index + 1];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			output += ch;
			index += 1;
			while (index < length) {
				const cur = sourceText[index];
				output += cur;
				index += 1;
				if (cur === "\\" && index < length) {
					output += sourceText[index];
					index += 1;
					continue;
				}
				if (cur === quote) break;
			}
			tracker.onLiteral();
			continue;
		}
		if (ch === "`") {
			output += "`";
			index += 1;
			copyTemplateTextUntilInterpolationOrClose();
			continue;
		}
		if (ch === "/" && next === "/") {
			index += 2;
			while (index < length && sourceText[index] !== "\n") {
				index += 1;
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			// 块注释至少替换为空格，防止 `await/* gap */import(x)` 粘连成 `awaitimport(x)`
			output += " ";
			index += 2;
			while (index < length && !(sourceText[index] === "*" && sourceText[index + 1] === "/")) {
				if (sourceText[index] === "\n") output += "\n";
				index += 1;
			}
			index += 2;
			continue;
		}
		if (ch === "/" && tracker.canStartRegex(sourceText, index)) {
			const regexEnd = scanRegexLiteralEndIndex(sourceText, index);
			if (regexEnd > index) {
				output += sourceText.slice(index, regexEnd);
				index = regexEnd;
				tracker.onLiteral();
				continue;
			}
		}
		if (/\s/u.test(ch ?? "")) {
			output += ch;
			index += 1;
			continue;
		}
		if (isIdentifierChar(ch)) {
			const wordStart = index;
			while (index < length && isIdentifierChar(sourceText[index])) index += 1;
			const word = sourceText.slice(wordStart, index);
			output += word;
			tracker.onIdentifier(word);
			continue;
		}
		if (ch === "{") {
			if (templateExprBraceDepthStack.length > 0) {
				const topIdx = templateExprBraceDepthStack.length - 1;
				templateExprBraceDepthStack[topIdx] = (templateExprBraceDepthStack[topIdx] ?? 0) + 1;
			}
			tracker.onOpenBrace();
			output += "{";
			index += 1;
			continue;
		}
		if (ch === "}") {
			if (templateExprBraceDepthStack.length > 0) {
				const topIdx = templateExprBraceDepthStack.length - 1;
				const currentDepth = templateExprBraceDepthStack[topIdx] ?? 0;
				if (currentDepth === 0) {
					templateExprBraceDepthStack.pop();
					tracker.onTemplateInterpolationClose();
					output += "}";
					index += 1;
					copyTemplateTextUntilInterpolationOrClose();
					continue;
				}
				templateExprBraceDepthStack[topIdx] = currentDepth - 1;
			}
			tracker.onCloseBrace();
			output += "}";
			index += 1;
			continue;
		}
		if (ch === "(") {
			tracker.onOpenParen();
			output += "(";
			index += 1;
			continue;
		}
		if (ch === ")") {
			tracker.onCloseParen();
			output += ")";
			index += 1;
			continue;
		}
		if (ch === "]") {
			tracker.onCloseBracket();
			output += "]";
			index += 1;
			continue;
		}
		if (ch === "." && next === "." && sourceText[index + 2] === ".") {
			tracker.onPunctuator("...");
			output += "...";
			index += 3;
			continue;
		}
		if (
			(ch === "=" && next === ">") ||
			(ch === "+" && next === "+") ||
			(ch === "-" && next === "-") ||
			(ch === "?" && next === ".")
		) {
			const two = `${ch}${next}`;
			tracker.onPunctuator(two);
			output += two;
			index += 2;
			continue;
		}
		tracker.onPunctuator(ch ?? "");
		output += ch;
		index += 1;
	}
	return output;
}

function parseJsoncSafely(jsoncText: string): unknown {
	const stripped = stripJsAndJsonCommentsPreservingStrings(jsoncText).replace(/,\s*([}\]])/gu, "$1");
	return JSON.parse(stripped);
}

function isNamedBindingsAllTypeOnly(bindingsBody: string): boolean {
	const parts = bindingsBody
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	return parts.length > 0 && parts.every((item) => /^type\s+/u.test(item));
}

export class UnresolvableSubtreeDependencyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnresolvableSubtreeDependencyError";
	}
}

export interface RuntimeRelativeImportAnalysis {
	specifiers: string[];
	hasUnresolvableDynamicImport: boolean;
}

function isIdentifierChar(ch: string | undefined): boolean {
	return ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);
}

/**
 * 词法扫描动态 import(...) / require(...) / vi.(mock|doMock|importActual|importMock)(...)：
 * - 跳过字符串与注释内部，避免把字面量文本误当调用；
 * - 忽略 `typeof import(...)` 与属性访问 `.import(...)` / `.require(...)`；
 * - 支持静态字符串与无插值模板字面量 `` `...` ``，遇到变量或含 `${...}` 插值的动态导入则标记 hasUnresolvableDynamicImport=true 触发 fail-closed。
 */
function scanDynamicImportCallsZeroDep(strippedSource: string): {
	specifiers: string[];
	hasUnresolvableDynamicImport: boolean;
} {
	const specifiers = new Set<string>();
	let hasUnresolvableDynamicImport = false;
	const length = strippedSource.length;
	let index = 0;

	const skipWhitespace = (pos: number): number => {
		let cur = pos;
		while (cur < length && /\s/u.test(strippedSource[cur] ?? "")) cur += 1;
		return cur;
	};

	const readPreviousWord = (pos: number): { word: string; precededByDot: boolean } => {
		let cur = pos - 1;
		while (cur >= 0 && /\s/u.test(strippedSource[cur] ?? "")) cur -= 1;
		if (cur >= 0 && strippedSource[cur] === ".") {
			return { word: "", precededByDot: true };
		}
		const end = cur + 1;
		while (cur >= 0 && isIdentifierChar(strippedSource[cur])) cur -= 1;
		return { word: strippedSource.slice(cur + 1, end), precededByDot: false };
	};

	const templateExpressionBraceDepthStack: number[] = [];
	const tracker = createJsRegexDivisionContextTracker();

	const advanceTemplateTextUntilInterpolationOrClose = (): void => {
		while (index < length) {
			const cur = strippedSource[index];
			if (cur === "\\" && index + 1 < length) {
				index += 2;
				continue;
			}
			if (cur === "$" && strippedSource[index + 1] === "{") {
				templateExpressionBraceDepthStack.push(0);
				tracker.onTemplateInterpolationOpen();
				index += 2;
				return;
			}
			index += 1;
			if (cur === "`") {
				tracker.onLiteral();
				return;
			}
		}
	};

	while (index < length) {
		const ch = strippedSource[index];
		const next = strippedSource[index + 1];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			index += 1;
			while (index < length) {
				const cur = strippedSource[index];
				index += 1;
				if (cur === "\\" && index < length) {
					index += 1;
					continue;
				}
				if (cur === quote) break;
			}
			tracker.onLiteral();
			continue;
		}
		if (ch === "`") {
			index += 1;
			advanceTemplateTextUntilInterpolationOrClose();
			continue;
		}
		if (ch === "/" && tracker.canStartRegex(strippedSource, index)) {
			const regexEnd = scanRegexLiteralEndIndex(strippedSource, index);
			if (regexEnd > index) {
				index = regexEnd;
				tracker.onLiteral();
				continue;
			}
		}
		if (/\s/u.test(ch ?? "")) {
			index += 1;
			continue;
		}
		if (ch === "{") {
			if (templateExpressionBraceDepthStack.length > 0) {
				const topIdx = templateExpressionBraceDepthStack.length - 1;
				templateExpressionBraceDepthStack[topIdx] = (templateExpressionBraceDepthStack[topIdx] ?? 0) + 1;
			}
			tracker.onOpenBrace();
			index += 1;
			continue;
		}
		if (ch === "}") {
			if (templateExpressionBraceDepthStack.length > 0) {
				const topIdx = templateExpressionBraceDepthStack.length - 1;
				const currentDepth = templateExpressionBraceDepthStack[topIdx] ?? 0;
				if (currentDepth === 0) {
					templateExpressionBraceDepthStack.pop();
					tracker.onTemplateInterpolationClose();
					index += 1;
					advanceTemplateTextUntilInterpolationOrClose();
					continue;
				}
				templateExpressionBraceDepthStack[topIdx] = currentDepth - 1;
			}
			tracker.onCloseBrace();
			index += 1;
			continue;
		}
		if (ch === "(") {
			tracker.onOpenParen();
			index += 1;
			continue;
		}
		if (ch === ")") {
			tracker.onCloseParen();
			index += 1;
			continue;
		}
		if (ch === "]") {
			tracker.onCloseBracket();
			index += 1;
			continue;
		}
		if (ch === "." && next === "." && strippedSource[index + 2] === ".") {
			tracker.onPunctuator("...");
			index += 3;
			continue;
		}
		if (
			(ch === "=" && next === ">") ||
			(ch === "+" && next === "+") ||
			(ch === "-" && next === "-") ||
			(ch === "?" && next === ".")
		) {
			tracker.onPunctuator(`${ch}${next}`);
			index += 2;
			continue;
		}
		if (!isIdentifierChar(ch)) {
			tracker.onPunctuator(ch ?? "");
			index += 1;
			continue;
		}
		const wordStart = index;
		while (index < length && isIdentifierChar(strippedSource[index])) index += 1;
		const word = strippedSource.slice(wordStart, index);
		tracker.onIdentifier(word);

		let isTargetCall = false;
		let callOpenParenIndex = -1;
		let matchedViMethodName: string | null = null;
		if (word === "import" || word === "require") {
			const prev = readPreviousWord(wordStart);
			if (!prev.precededByDot && prev.word !== "typeof" && prev.word !== "function") {
				const afterWs = skipWhitespace(index);
				if (strippedSource[afterWs] === "(") {
					isTargetCall = true;
					callOpenParenIndex = afterWs;
				}
			}
		} else if (word === "vi") {
			const prev = readPreviousWord(wordStart);
			if (!prev.precededByDot) {
				const dotPos = skipWhitespace(index);
				if (strippedSource[dotPos] === ".") {
					const methodStart = skipWhitespace(dotPos + 1);
					let methodEnd = methodStart;
					while (methodEnd < length && isIdentifierChar(strippedSource[methodEnd])) methodEnd += 1;
					const methodName = strippedSource.slice(methodStart, methodEnd);
					if (
						methodName === "mock" ||
						methodName === "doMock" ||
						methodName === "importActual" ||
						methodName === "importMock"
					) {
						let afterMethod = skipWhitespace(methodEnd);
						// 跳过可选泛型参数（如 vi.importActual<typeof import("sonner")>("sonner")）
						if (strippedSource[afterMethod] === "<") {
							let depth = 0;
							while (afterMethod < length) {
								const c = strippedSource[afterMethod];
								if (c === '"' || c === "'" || c === "`") {
									const q = c;
									afterMethod += 1;
									while (afterMethod < length) {
										const sc = strippedSource[afterMethod];
										afterMethod += 1;
										if (sc === "\\" && afterMethod < length) {
											afterMethod += 1;
											continue;
										}
										if (sc === q) break;
									}
									continue;
								}
								if (c === "<") depth += 1;
								else if (c === ">") {
									depth -= 1;
									if (depth === 0) {
										afterMethod += 1;
										break;
									}
								}
								afterMethod += 1;
							}
							afterMethod = skipWhitespace(afterMethod);
						}
						if (strippedSource[afterMethod] === "(") {
							isTargetCall = true;
							callOpenParenIndex = afterMethod;
							matchedViMethodName = methodName;
							index = afterMethod;
						}
					}
				}
			}
		}

		if (!isTargetCall || callOpenParenIndex === -1) continue;
		if (matchedViMethodName) {
			tracker.onPunctuator(".");
			tracker.onIdentifier(matchedViMethodName);
		}
		tracker.onOpenParen();

		const argStart = skipWhitespace(callOpenParenIndex + 1);
		const argQuote = strippedSource[argStart];
		if (argQuote === '"' || argQuote === "'" || argQuote === "`") {
			let cur = argStart + 1;
			let rawLiteral = "";
			let hasInterpolationOrComplexEscape = false;
			let closed = false;
			while (cur < length) {
				const c = strippedSource[cur];
				if (c === "\\" && cur + 1 < length) {
					const nextEsc = strippedSource[cur + 1] ?? "";
					// 含 \xHH / \uHHHH / 八进制等转义路径按 fail-closed 视为不可静态解析，防止绕过相对路径检测
					if (nextEsc === "x" || nextEsc === "u" || /[0-7]/u.test(nextEsc)) {
						hasInterpolationOrComplexEscape = true;
					}
					rawLiteral += nextEsc;
					cur += 2;
					continue;
				}
				if (argQuote === "`" && c === "$" && strippedSource[cur + 1] === "{") {
					hasInterpolationOrComplexEscape = true;
				}
				if (c === argQuote) {
					closed = true;
					cur += 1;
					break;
				}
				rawLiteral += c;
				cur += 1;
			}
			const afterLiteral = skipWhitespace(cur);
			const isPureFirstArg =
				closed && (strippedSource[afterLiteral] === ")" || strippedSource[afterLiteral] === ",");
			if (isPureFirstArg && !hasInterpolationOrComplexEscape) {
				if (rawLiteral.startsWith(".")) {
					specifiers.add(rawLiteral);
				}
			} else {
				hasUnresolvableDynamicImport = true;
			}
			tracker.onLiteral();
			index = cur;
		} else {
			hasUnresolvableDynamicImport = true;
			index = callOpenParenIndex + 1;
		}
	}

	return { specifiers: [...specifiers].sort(), hasUnresolvableDynamicImport };
}

/**
 * 零 `typescript` 依赖的运行时本地相对导入分析器：
 * 剥离注释后按语句边界解析静态 `import`/`export`（跳过 `import type` / `export type` / 全类型具名导入）、
 * 副作用导入 `import "./..."`、动态 `import(...)`（含无插值模板字面量）、`require(...)` 与 `vi.mock/doMock/importActual/importMock`，
 * 并在发现无法静态解析的动态导入时返回 hasUnresolvableDynamicImport=true 触发 fail-closed。
 */
export function analyzeRuntimeRelativeImportsZeroDep(sourceText: string): RuntimeRelativeImportAnalysis {
	const stripped = stripJsAndJsonCommentsPreservingStrings(sourceText);
	const specifiers = new Set<string>();

	// 1. 副作用导入：import "./side-effect"
	for (const match of stripped.matchAll(/(?:^|[;\n])\s*import\s+["'](\.[^"'\n]+)["']/gu)) {
		if (match[1]) specifiers.add(match[1]);
	}

	// 2. 带 from 子句的 import / export（禁止跨分号与引号，防止无分号非相对导入跨行吞并）
	for (const match of stripped.matchAll(
		/(?:^|[;\n])\s*(import|export)\s+([^;'"`]+?)\s+from\s+["'](\.[^"'\n]+)["']/gu,
	)) {
		const clause = (match[2] ?? "").trim();
		const target = match[3];
		if (!target) continue;
		if (/^type(?:\s+\{|\s+\*|\s+[A-Za-z_$])/u.test(clause)) continue;
		const namedOnlyMatch = /^\{\s*([\s\S]*?)\s*\}$/u.exec(clause);
		if (namedOnlyMatch && isNamedBindingsAllTypeOnly(namedOnlyMatch[1] ?? "")) continue;
		specifiers.add(target);
	}

	// 3. 动态 import() / require() / vi.mock / vi.doMock / vi.importActual / vi.importMock（支持静态模板字面量并捕获未知动态导入）
	const dynamicScan = scanDynamicImportCallsZeroDep(stripped);
	for (const spec of dynamicScan.specifiers) {
		specifiers.add(spec);
	}

	return {
		specifiers: [...specifiers].sort(),
		hasUnresolvableDynamicImport: dynamicScan.hasUnresolvableDynamicImport,
	};
}

export function extractRuntimeRelativeImportSpecifiersZeroDep(sourceText: string): string[] {
	return analyzeRuntimeRelativeImportsZeroDep(sourceText).specifiers;
}

function resolveLocalCrossProjectImportTarget(
	fromRepoRelativeFilePath: string,
	specifier: string,
	repositoryRootPath: string,
): string | null {
	if (!specifier.startsWith(".")) return null;
	const baseDirectory = dirname(join(repositoryRootPath, fromRepoRelativeFilePath));
	const strippedJsExtension = specifier.replace(/\.[cm]?js$/u, "");
	const candidatePaths = [
		resolve(baseDirectory, specifier),
		resolve(baseDirectory, `${strippedJsExtension}.ts`),
		resolve(baseDirectory, `${strippedJsExtension}.tsx`),
		resolve(baseDirectory, `${strippedJsExtension}.mts`),
		resolve(baseDirectory, `${strippedJsExtension}.js`),
		resolve(baseDirectory, `${strippedJsExtension}.mjs`),
		resolve(baseDirectory, strippedJsExtension, "index.ts"),
		resolve(baseDirectory, strippedJsExtension, "index.tsx"),
		resolve(baseDirectory, strippedJsExtension, "index.js"),
	];
	for (const candidatePath of candidatePaths) {
		if (!existsSync(candidatePath)) continue;
		try {
			if (!statSync(candidatePath).isFile()) continue;
		} catch {
			continue;
		}
		const rel = normalizeRepoRelativePath(relative(repositoryRootPath, candidatePath));
		if (!rel.startsWith("..")) {
			return rel;
		}
	}
	return null;
}

function collectRuntimeAliasTargetsFromWebUiConfig(
	repositoryRootPath: string,
	subprojectDir: string,
	subprojectPrefix: string,
): string[] {
	const entries = new Set<string>();
	const vitestConfigPath = join(repositoryRootPath, subprojectDir, "vitest.config.ts");
	if (existsSync(vitestConfigPath)) {
		// 优先读取 web-ui/vitest.config.ts 中声明的真实运行时 alias（排除 tsconfig 中仅供类型检查的 @runtime-trpc -> app-router.ts），
		// 从而使纯后端改动（不涉及前端运行时共享契约）能真正 0 秒复用 web:test。
		const strippedConfig = stripJsAndJsonCommentsPreservingStrings(readFileSync(vitestConfigPath, "utf8"));
		for (const match of strippedConfig.matchAll(/resolve\s*\(\s*__dirname\s*,\s*["'](\.\.[^"']+)["']\s*,?\s*\)/gu)) {
			const rawTarget = match[1];
			if (!rawTarget) continue;
			const resolvedRel = normalizeRepoRelativePath(normalize(join(subprojectDir, rawTarget)).split(sep).join("/"));
			if (!resolvedRel.startsWith("..") && !resolvedRel.startsWith(subprojectPrefix)) {
				const absTarget = join(repositoryRootPath, resolvedRel);
				if (existsSync(absTarget) && statSync(absTarget).isFile()) {
					entries.add(resolvedRel);
				}
			}
		}
		return [...entries].sort();
	}

	// 兼容没有 vitest.config.ts 的最小项目或测试夹具：回退读取 tsconfig.json 的 paths
	const tsconfigPath = join(repositoryRootPath, subprojectDir, "tsconfig.json");
	if (existsSync(tsconfigPath)) {
		try {
			const parsed = parseJsoncSafely(readFileSync(tsconfigPath, "utf8")) as {
				compilerOptions?: { paths?: Record<string, string[]> };
			};
			const pathsRecord = parsed?.compilerOptions?.paths ?? {};
			for (const targets of Object.values(pathsRecord)) {
				if (!Array.isArray(targets)) continue;
				for (const target of targets) {
					if (typeof target !== "string" || !target.startsWith("../")) continue;
					const resolvedRel = normalizeRepoRelativePath(
						normalize(join(subprojectDir, target)).split(sep).join("/"),
					);
					if (!resolvedRel.startsWith("..") && !resolvedRel.startsWith(subprojectPrefix)) {
						const absTarget = join(repositoryRootPath, resolvedRel);
						if (existsSync(absTarget) && statSync(absTarget).isFile()) {
							entries.add(resolvedRel);
						}
					}
				}
			}
		} catch {
			// 解析失败时继续扫描源码相对导入
		}
	}
	return [...entries].sort();
}

export function collectExternalSharedDependenciesForSubproject(
	repositoryRootPath: string,
	subprojectDir: string,
	extraConfigFiles: readonly string[],
): string[] {
	const subprojectPrefix = `${normalizeRepoRelativePath(subprojectDir)}/`;
	const directExternalEntries = new Set<string>(
		collectRuntimeAliasTargetsFromWebUiConfig(repositoryRootPath, subprojectDir, subprojectPrefix),
	);

	// 将共享配置与门禁包装脚本作为遍历起点，确保其传递依赖（如 test/runtime-integration-serial-files.ts）一并纳入子树指纹
	for (const configFile of extraConfigFiles) {
		const normalized = normalizeRepoRelativePath(configFile);
		const absConfig = join(repositoryRootPath, normalized);
		if (existsSync(absConfig) && statSync(absConfig).isFile()) {
			directExternalEntries.add(normalized);
		}
	}

	const subprojectRoot = join(repositoryRootPath, subprojectDir);
	const walkSubprojectFiles = (dirPath: string): void => {
		if (!existsSync(dirPath)) return;
		for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
			const fullPath = join(dirPath, entry.name);
			if (entry.isDirectory()) {
				walkSubprojectFiles(fullPath);
			} else if (entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name)) {
				const relFromRepo = normalizeRepoRelativePath(relative(repositoryRootPath, fullPath));
				const analysis = analyzeRuntimeRelativeImportsZeroDep(readFileSync(fullPath, "utf8"));
				if (analysis.hasUnresolvableDynamicImport) {
					throw new UnresolvableSubtreeDependencyError(
						`检测到无法静态解析的动态导入（${relFromRepo}），按 fail-closed 停用 ${subprojectDir} 子树复用`,
					);
				}
				for (const specifier of analysis.specifiers) {
					if (!specifier.startsWith("..")) continue;
					const resolvedTarget = resolveLocalCrossProjectImportTarget(relFromRepo, specifier, repositoryRootPath);
					if (resolvedTarget && !resolvedTarget.startsWith(subprojectPrefix)) {
						directExternalEntries.add(resolvedTarget);
					}
				}
			}
		}
	};
	walkSubprojectFiles(subprojectRoot);

	// 沿运行时相对导入做完整传递闭包（不含 import type，避免穿透纯后端服务图）
	const transitiveExternalFiles = new Set<string>();
	const stack = [...directExternalEntries];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current || transitiveExternalFiles.has(current)) continue;
		transitiveExternalFiles.add(current);
		if (!/\.[cm]?[jt]sx?$/u.test(current)) continue;
		const absPath = join(repositoryRootPath, current);
		if (!existsSync(absPath)) continue;
		if (!statSync(absPath).isFile()) continue;
		const analysis = analyzeRuntimeRelativeImportsZeroDep(readFileSync(absPath, "utf8"));
		if (analysis.hasUnresolvableDynamicImport) {
			throw new UnresolvableSubtreeDependencyError(
				`检测到外部共享依赖包含无法静态解析的动态导入（${current}），按 fail-closed 停用 ${subprojectDir} 子树复用`,
			);
		}
		for (const specifier of analysis.specifiers) {
			const target = resolveLocalCrossProjectImportTarget(current, specifier, repositoryRootPath);
			if (target && !target.startsWith(subprojectPrefix) && !transitiveExternalFiles.has(target)) {
				stack.push(target);
			}
		}
	}

	return [...transitiveExternalFiles].sort();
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
		const emptySharedDigest = sha256Hex("[]");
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
				sharedDependencyFilesDigestSha256: emptySharedDigest,
				targetFingerprintSha256,
			}),
		};
	}

	const subprojectDir = subtreeScope === "web-ui-subtree" ? "web-ui" : "packages/desktop";
	const extraConfigFiles =
		subtreeScope === "web-ui-subtree" ? WEB_UI_SHARED_CONFIG_TRIGGER_FILES : DESKTOP_SHARED_CONFIG_TRIGGER_FILES;
	const subtreeTreeOid = tryRunReadOnlyGit(
		repositoryPath,
		["rev-parse", "--verify", `${snapshot.commitSha}:${subprojectDir}`],
		env,
	);
	if (!subtreeTreeOid || !GIT_OBJECT_ID_PATTERN.test(subtreeTreeOid)) {
		throw new Error(`无法解析子树 ${subprojectDir} 的 Git tree OID`);
	}

	const externalDeps = collectExternalSharedDependenciesForSubproject(repositoryPath, subprojectDir, extraConfigFiles);
	const depEntries: Array<{ path: string; sha256: string; executable: boolean }> = [];
	for (const depPath of externalDeps) {
		const fullPath = join(repositoryPath, depPath);
		const stat = lstatSync(fullPath);
		const contents = stat.isSymbolicLink() ? Buffer.from(readlinkSync(fullPath)) : readFileSync(fullPath);
		depEntries.push({
			path: depPath,
			sha256: sha256Hex(contents),
			executable: !stat.isSymbolicLink() && Boolean(stat.mode & 0o111),
		});
	}
	const sharedDependencyFilesDigestSha256 = sha256Hex(serializeCanonicalJson(depEntries));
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
			sharedDependencyFilesCount: depEntries.length,
			sharedDependencyFilesDigestSha256,
			targetFingerprintSha256,
		}),
	};
}

export function createNormalizedValidationCommandIdentityKey(argv: readonly string[]): string {
	const cleaned = argv.map((segment) => segment.trim()).filter(Boolean);
	return serializeCanonicalJson(cleaned);
}

/**
 * 强校验 argv 确实对应声明的 suiteScope（防单文件测试或错误命令冒充全量套件收据）。
 */
export function doesArgvMatchValidationSuiteScope(argv: readonly string[], suiteScope: ValidationSuiteScope): boolean {
	if (argv.length < 3) return false;
	const normalized = [...argv];
	// 剥离前导 npm 或 node <npm-cli>
	let argOffset = -1;
	if (basename(normalized[0] ?? "") === "npm") {
		argOffset = 1;
	} else if (
		basename(normalized[0] ?? "") === "node" &&
		/npm(?:-cli)?(?:\.[cm]?js)?$/u.test(basename(normalized[1] ?? ""))
	) {
		argOffset = 2;
	}
	if (argOffset === -1) return false;
	const rest = normalized.slice(argOffset);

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

function getReceiptBucketDirectory(
	storeRootDirectory: string,
	environmentKeySha256: string,
	suiteScope: ValidationSuiteScope,
	targetFingerprintSha256: string,
): string {
	const safeSuite = suiteScope.replaceAll(":", "_");
	if (!SAFE_SEGMENT_PATTERN.test(safeSuite)) {
		throw new Error(`非法验证套件作用域：${suiteScope}`);
	}
	return join(storeRootDirectory, environmentKeySha256, safeSuite, targetFingerprintSha256);
}

async function writeFileAtomically(filePath: string, content: string | Buffer): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	const handle = await open(tempPath, "wx", 0o600);
	try {
		await handle.writeFile(content);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(tempPath, filePath);
	await chmod(filePath, 0o600);
}

async function computeRegularFileSha256(filePath: string): Promise<string> {
	const stat = await lstat(filePath);
	if (!stat.isFile()) {
		throw new Error(`收据证明文件不是普通文件：${filePath}`);
	}
	return sha256Hex(await readFile(filePath));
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
	const dependencyScope = resolveDependencyScopeForSuite(options.suiteScope);
	const environment = computeValidationRuntimeEnvironment(options.repositoryPath, {
		...options.environmentOverrides,
		dependencyScope,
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
	const receiptId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
	const bucketDir = getReceiptBucketDirectory(
		storeRoot,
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

	const stdoutSha256 = await computeRegularFileSha256(stdoutPath);
	const stderrSha256 = await computeRegularFileSha256(stderrPath);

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
		stdoutSha256,
		stderrPath,
		stderrSha256,
		startedAtIso: options.startedAtIso,
		concludedAtIso: options.concludedAtIso,
		producerKind: options.producerKind,
		producerRunId: options.producerRunId ?? null,
	});

	const receiptPath = join(bucketDir, `${receiptId}.json`);
	const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
	await writeFileAtomically(receiptPath, serialized);
	return {
		receipt,
		receiptPath,
		receiptSha256: sha256Hex(serialized),
	};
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
			if (!isPathInsideRoot(resolvedRoot, resolvedReceiptPath)) {
				return null;
			}
		}
		const stat = await lstat(resolvedReceiptPath);
		if (!stat.isFile()) return null;
		const rawBytes = await readFile(resolvedReceiptPath);
		const parsed = sharedValidationReceiptSchema.safeParse(JSON.parse(rawBytes.toString("utf8")));
		if (!parsed.success) return null;
		const receipt = parsed.data;

		if (receipt.gitCommonDirectory !== options.expectedGitCommonDirectory) return null;
		if (options.expectedSuiteScope && receipt.suiteScope !== options.expectedSuiteScope) return null;
		if (receipt.subtreeScope === "web-ui-subtree" && receipt.suiteScope !== "web:test") return null;
		if (!doesArgvMatchValidationSuiteScope(receipt.argv, receipt.suiteScope)) return null;
		if (receipt.commandIdentityKey !== createNormalizedValidationCommandIdentityKey(receipt.argv)) return null;
		if (receipt.environment.environmentKeySha256 !== options.expectedEnvironment.environmentKeySha256) return null;
		if (receipt.subtreeScope !== options.expectedSubtreeFingerprint.subtreeScope) return null;
		if (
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
		const actualStdoutSha256 = await computeRegularFileSha256(resolvedStdoutPath);
		const actualStderrSha256 = await computeRegularFileSha256(resolvedStderrPath);
		if (actualStdoutSha256 !== receipt.stdoutSha256 || actualStderrSha256 !== receipt.stderrSha256) {
			return null;
		}
		if (receipt.status === "passed" && receipt.exitCode !== 0) {
			return null;
		}

		return {
			receipt,
			receiptPath: resolvedReceiptPath,
			receiptSha256: sha256Hex(rawBytes),
		};
	} catch {
		return null;
	}
}

function receiptTimestampMs(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : 0;
}

export type LatestConclusiveSharedValidationReceipt =
	| {
			status: "passed";
			match: VerifiedSharedValidationReceiptMatch;
			receiptPath: string;
	  }
	| {
			status: "failed";
			receipt: SharedValidationReceipt;
			receiptPath: string;
	  };

/**
 * 查验并返回当前目标（整树或子树）与环境下的最新结论性收据（含 passed 与 failed）。
 * 严格 fail-closed：即使较新的失败记录缺少日志，仍返回其 failed 结论，阻断旧 passed 或前序部署报告覆盖。
 */
export async function lookupLatestConclusiveSharedValidationReceipt(options: {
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
}): Promise<LatestConclusiveSharedValidationReceipt | null> {
	if (options.subtreeScope === "web-ui-subtree" && options.suiteScope !== "web:test") {
		return null;
	}
	const storeRoot = resolveSharedValidationReceiptStoreRoot({
		storeRootDirectory: options.storeRootDirectory,
		env: options.env,
	});
	if (!existsSync(storeRoot)) return null;

	const gitCommonDirectory =
		options.precomputedGitCommonDirectory ?? resolveGitCommonDirectory(options.repositoryPath, options.env);
	const dependencyScope = resolveDependencyScopeForSuite(options.suiteScope);
	const environment =
		options.precomputedEnvironment ??
		computeValidationRuntimeEnvironment(options.repositoryPath, {
			...options.environmentOverrides,
			dependencyScope,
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
		if (error instanceof UnresolvableSubtreeDependencyError) {
			return null;
		}
		throw error;
	}

	const bucketDir = getReceiptBucketDirectory(
		storeRoot,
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
		let rawJson: unknown = null;
		try {
			rawJson = JSON.parse(await readFile(fullPath, "utf8"));
		} catch {
			// 同桶内不可解析的 .json 视作损坏记录参与排序（fail-closed：绝不绕过它回退旧 passed）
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
			// 任一字段损坏（包括 stdoutSha256、startedAtIso 或 concludedAtIso 非法）的本桶收据统一置顶为 MAX_SAFE_INTEGER，
			// 绝不采信损坏收据残留的局部时间戳去排在旧 passed 之后，确保 fail-closed 阻断回退旧 passed！
			const loose = rawJson && typeof rawJson === "object" ? (rawJson as Record<string, unknown>) : null;
			const looseGitCommonDir = typeof loose?.gitCommonDirectory === "string" ? loose.gitCommonDirectory : null;
			if (looseGitCommonDir && looseGitCommonDir !== gitCommonDirectory) {
				continue;
			}
			observedRecords.push({
				receipt: null,
				receiptPath: resolvedFullPath,
				receiptId: typeof loose?.receiptId === "string" ? loose.receiptId : entry.name,
				concludedAtMs: Number.MAX_SAFE_INTEGER,
				startedAtMs: Number.MAX_SAFE_INTEGER,
				status: "corrupted",
				verifiedMatch: null,
			});
			continue;
		}

		const rawParsed = parsed.data;
		if (
			rawParsed.gitCommonDirectory !== gitCommonDirectory ||
			rawParsed.suiteScope !== options.suiteScope ||
			rawParsed.subtreeScope !== options.subtreeScope ||
			!doesArgvMatchValidationSuiteScope(rawParsed.argv, rawParsed.suiteScope) ||
			rawParsed.environment.environmentKeySha256 !== environment.environmentKeySha256 ||
			rawParsed.subtreeFingerprint.targetFingerprintSha256 !== fingerprint.targetFingerprintSha256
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
			receipt: rawParsed,
			receiptPath: resolvedFullPath,
			receiptId: rawParsed.receiptId,
			concludedAtMs: receiptTimestampMs(rawParsed.concludedAtIso),
			startedAtMs: receiptTimestampMs(rawParsed.startedAtIso),
			status: rawParsed.status === "passed" && rawParsed.exitCode === 0 ? "passed" : "failed",
			verifiedMatch,
		});
	}
	if (observedRecords.length === 0) return null;

	const statusTiePriority = (status: "passed" | "failed" | "corrupted"): number =>
		status === "failed" ? 0 : status === "corrupted" ? 1 : 2;
	observedRecords.sort((left, right) => {
		const timeDiff = right.concludedAtMs - left.concludedAtMs;
		if (timeDiff !== 0) return timeDiff;
		const prioDiff = statusTiePriority(left.status) - statusTiePriority(right.status);
		if (prioDiff !== 0) return prioDiff;
		const startDiff = right.startedAtMs - left.startedAtMs;
		if (startDiff !== 0) return startDiff;
		return right.receiptId.localeCompare(left.receiptId);
	});

	const latest = observedRecords[0];
	if (!latest) return null;
	if (latest.status === "failed" && latest.receipt) {
		return {
			status: "failed",
			receipt: latest.receipt,
			receiptPath: latest.receiptPath,
		};
	}
	if (latest.status === "passed" && latest.verifiedMatch) {
		return {
			status: "passed",
			match: latest.verifiedMatch,
			receiptPath: latest.verifiedMatch.receiptPath,
		};
	}
	// 若最新收据损坏或日志不可校验，严禁回退复用更早的 passed；
	// 但若同桶仍存在较早的 failed 收据，必须回传该 failed 收据以防止部署沿用前序旧通过报告。
	const latestFailure = observedRecords.find((record) => record.status === "failed" && record.receipt !== null);
	if (latestFailure?.receipt) {
		return {
			status: "failed",
			receipt: latestFailure.receipt,
			receiptPath: latestFailure.receiptPath,
		};
	}
	return null;
}

/**
 * 查验并返回当前目标（整树或子树）与环境下的最新有效通过收据。
 * 严格 fail-closed：即使较新的失败记录缺少日志或损坏，也绝不回退复用更早的 passed 收据。
 */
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
 * 扫描当前候选在共享收据池中的最新结论性收据路径列表（含 passed 与 failed，供 local-redeployment 自动挂载）。
 * 先按当前环境桶快速判定是否有任何可查目录（无目录或空目录时 0ms 直接返回，不触发整树哈希）；
 * 命中时仅计算一次整树快照与一次 web-ui 子树指纹，且把最新 failed 收据一并回传以阻断前序旧报告误复用。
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

	const rootEnv = computeValidationRuntimeEnvironment(options.repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: "root",
	});
	const webEnv = computeValidationRuntimeEnvironment(options.repositoryPath, {
		...options.environmentOverrides,
		dependencyScope: "web",
	});

	const candidateSuiteEntries: Array<{
		subtreeScope: ValidationSubtreeScope;
		suiteScope: ValidationSuiteScope;
		environment: ValidationRuntimeEnvironment;
		suiteDir: string;
	}> = [
		{
			subtreeScope: "full-tree",
			suiteScope: "typecheck",
			environment: rootEnv,
			suiteDir: join(storeRoot, rootEnv.environmentKeySha256, "typecheck"),
		},
		{
			subtreeScope: "full-tree",
			suiteScope: "web:typecheck",
			environment: webEnv,
			suiteDir: join(storeRoot, webEnv.environmentKeySha256, "web_typecheck"),
		},
		{
			subtreeScope: "full-tree",
			suiteScope: "lint",
			environment: rootEnv,
			suiteDir: join(storeRoot, rootEnv.environmentKeySha256, "lint"),
		},
		{
			subtreeScope: "full-tree",
			suiteScope: "root-tests",
			environment: rootEnv,
			suiteDir: join(storeRoot, rootEnv.environmentKeySha256, "root-tests"),
		},
		{
			subtreeScope: "full-tree",
			suiteScope: "check:full",
			environment: rootEnv,
			suiteDir: join(storeRoot, rootEnv.environmentKeySha256, "check_full"),
		},
		{
			subtreeScope: "full-tree",
			suiteScope: "web:test",
			environment: webEnv,
			suiteDir: join(storeRoot, webEnv.environmentKeySha256, "web_test"),
		},
		{
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			environment: webEnv,
			suiteDir: join(storeRoot, webEnv.environmentKeySha256, "web_test"),
		},
	];

	const suiteDirHasJsonReceipt = async (suiteDir: string): Promise<boolean> => {
		if (!existsSync(suiteDir)) return false;
		const targetDirs = await readdir(suiteDir, { withFileTypes: true }).catch(() => []);
		for (const targetEntry of targetDirs) {
			if (!targetEntry.isDirectory()) continue;
			const bucketEntries = await readdir(join(suiteDir, targetEntry.name), { withFileTypes: true }).catch(() => []);
			if (bucketEntries.some((item) => item.isFile() && item.name.endsWith(".json"))) {
				return true;
			}
		}
		return false;
	};

	// 仅保留当前环境下真实包含至少一条 .json 收据的套件桶目录；空目录或仅含空目标桶时 0ms 直接返回，不触发整树哈希
	const activeLookups: typeof candidateSuiteEntries = [];
	const dirHasEntriesCache = new Map<string, boolean>();
	for (const entry of candidateSuiteEntries) {
		let hasEntries = dirHasEntriesCache.get(entry.suiteDir);
		if (hasEntries === undefined) {
			hasEntries = await suiteDirHasJsonReceipt(entry.suiteDir);
			dirHasEntriesCache.set(entry.suiteDir, hasEntries);
		}
		if (hasEntries) {
			activeLookups.push(entry);
		}
	}
	if (activeLookups.length === 0) return [];

	const gitCommonDirectory = resolveGitCommonDirectory(options.repositoryPath, options.env);
	const cleanSnapshot = captureCleanCandidateTreeSnapshot(
		options.repositoryPath,
		options.commitRef ?? "HEAD",
		options.env,
	);
	const needsFullTree = activeLookups.some((item) => item.subtreeScope === "full-tree");
	const needsWebSubtree = activeLookups.some((item) => item.subtreeScope === "web-ui-subtree");
	const fullTreeFingerprint = needsFullTree
		? computeValidationSubtreeFingerprint(
				options.repositoryPath,
				"full-tree",
				options.commitRef ?? "HEAD",
				options.env,
				cleanSnapshot,
			).fingerprint
		: null;
	let webUiSubtreeFingerprint: ValidationSubtreeFingerprint | null = null;
	if (needsWebSubtree) {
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
		if (conclusive) {
			discovered.add(conclusive.receiptPath);
		}
	}
	return [...discovered].sort();
}
