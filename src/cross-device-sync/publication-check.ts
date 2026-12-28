import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { parseGitHubRepositorySlugFromRemoteUrl } from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import { publicGitEnv, publicMainRef } from "./public-first";

export type PublicationCheckRuleId =
	| "shallow_repository"
	| "unreadable_candidate"
	| "private_remote_reference"
	| "uncheckable_binary"
	| "internal_path"
	| "invalid_path"
	| "author_or_committer_identity"
	| "private_key_or_token_prefix"
	| "credential_assignment_or_bearer"
	| "url_with_userinfo"
	| "non_allowlisted_email"
	| "home_path";

export type PublicationCheckField =
	| "repository"
	| "commit_metadata"
	| "path"
	| "blob"
	| "staged_path"
	| "staged_blob"
	| "author_config";

export interface PublicationCheckDiagnostic {
	commit?: string;
	field: PublicationCheckField;
	path?: string;
	line?: number;
	ruleId: PublicationCheckRuleId;
	preexistingOnBase?: boolean;
}

/** 严禁在 message 或 diagnostics 中包含敏感匹配正文、凭据、私人地址或原始代码片段。 */
export class PublicationCheckError extends Error {
	readonly code = "PUBLICATION_CHECK_BLOCKED" as const;
	readonly diagnostics: readonly PublicationCheckDiagnostic[];

	constructor(message: string, diagnostics: readonly PublicationCheckDiagnostic[]) {
		super(message);
		this.name = "PublicationCheckError";
		this.diagnostics = diagnostics;
	}
}

const MAX_DIAGNOSTICS = 20;
// 现有源码命中所在的完整语句，最远伸出连续非空行 8 行，取 10 留出余量。
const REUSE_CONTEXT_LINES = 10;

const internalPath =
	/(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.plan|internal|private|task-archives|task-scratch|cross-task-handoff-artifacts|credentials(?:\..*)?|[^/]+\.(?:pem|p12|key|pfx))(?=\/|$)/i;
const homePath = /(?:\/Users\/|\/home\/|[a-z]:[\\/]Users[\\/])[^/\\\s]+/i;
// Tier A（高危确定性秘密）：修改文件后绝不做基线逐行豁免。
const privateKeyOrTokenPrefix =
	/-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|AKIA|xox[baprs]-)[a-z\d_-]{12,}/i;
// Tier B（启发式规则）：命中处附近内容与固定远端基线同路径、同模式文件完全一致且次数不增时才可复用，本机路径只比对命中行。跨行匹配绝不复用。
// 拆分为独立正则分别扫描，避免组合正则（|）的 matchAll 消费重叠掩盖紧邻的跨行凭据。
const credentialAssignment =
	/\b(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)["']?\s*(?:[:=]\s*["'][^\s"'$]{4,}|=\s*[a-z\d+/_-]{8,}|:\s*(?=[a-z\d+/_-]*[\d+/-])[a-z\d+/_-]{8,})/i;
const bearerToken = /\bBearer\s+[\w./+-]{8,}/i;
const nonCodeCredentialAssignment =
	/\b(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)\s*:\s*[a-z\d+/_-]{8,}/i;
const urlWithUserinfo = /https?:\/\/[^/\s]+@/i;
const nonAllowlistedEmail =
	/\b(?!git@github\.com\b|noreply@anthropic\.com\b)[\w.+-]+@(?!users\.noreply\.github\.com\b|[\w.-]*\.invalid\b|example\.(?:com|org|net)\b)[\w.-]+\.[a-z]{2,}\b/i;
// 函数名不是凭据值。仅当调用在本行以分号结束、实参全是标识符或成员访问时忽略，带任何字面量都照常检查。
const sourceCodeFunctionCallAssignment =
	/^([ \t]*(?:const|let|var)[ \t]+)(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)([ \t]*=[ \t]*[a-z_$][\w$]*[ \t]*\((?![^)\r\n]*\b\d)[\w$., \t]*\)[ \t]*;)/gim;
const publicCommitIdentityHeader =
	/<[^<>\s@]+@(?:users\.noreply\.github\.com|example\.(?:com|org|net)|[\w.-]+\.invalid)> \d+ [+-]\d{4}$/i;

function inspectGitEnv(): NodeJS.ProcessEnv {
	return { ...publicGitEnv(), GIT_NO_LAZY_FETCH: "1" };
}

function canonicalizePath(targetPath: string): string {
	try {
		return realpathSync(targetPath);
	} catch {
		try {
			return resolve(realpathSync(dirname(targetPath)), targetPath.slice(dirname(targetPath).length + 1));
		} catch {
			return resolve(targetPath);
		}
	}
}

async function stagedGitEnv(repoPath: string): Promise<NodeJS.ProcessEnv> {
	const env = inspectGitEnv();
	const rawIndex = process.env.GIT_INDEX_FILE;
	if (!rawIndex) return env;
	const resolvedIndex = canonicalizePath(resolve(process.cwd(), rawIndex));
	const gitDirResult = await runGit(repoPath, ["rev-parse", "--absolute-git-dir"], { env });
	if (!gitDirResult.ok || !gitDirResult.stdout.trim()) return env;
	const targetGitDir = canonicalizePath(gitDirResult.stdout.trim());
	// 仅在 GIT_INDEX_FILE 归属目标仓库的 git-dir 时透传，防止跨仓钩子串读或子目录相对路径空索引 fail-open。
	const belongsToTarget = resolvedIndex === targetGitDir || resolvedIndex.startsWith(`${targetGitDir}${sep}`);
	if (!belongsToTarget) return env;
	if (!existsSync(resolvedIndex)) {
		throw new PublicationCheckError("无法读取暂存区索引文件，已停止提交。", [
			{ field: "staged_path", ruleId: "unreadable_candidate" },
		]);
	}
	env.GIT_INDEX_FILE = resolvedIndex;
	return env;
}

async function stagedIdentityEnv(repoPath: string): Promise<NodeJS.ProcessEnv> {
	const env = await stagedGitEnv(repoPath);
	if (process.env.GIT_AUTHOR_NAME !== undefined) env.GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_NAME;
	if (process.env.GIT_AUTHOR_EMAIL !== undefined) env.GIT_AUTHOR_EMAIL = process.env.GIT_AUTHOR_EMAIL;
	if (process.env.GIT_AUTHOR_DATE !== undefined) env.GIT_AUTHOR_DATE = process.env.GIT_AUTHOR_DATE;
	if (process.env.GIT_COMMITTER_NAME !== undefined) env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_NAME;
	if (process.env.GIT_COMMITTER_EMAIL !== undefined) env.GIT_COMMITTER_EMAIL = process.env.GIT_COMMITTER_EMAIL;
	if (process.env.GIT_COMMITTER_DATE !== undefined) env.GIT_COMMITTER_DATE = process.env.GIT_COMMITTER_DATE;
	if (process.env.EMAIL !== undefined) env.EMAIL = process.env.EMAIL;
	return env;
}

async function readRefOidOffline(repoPath: string, ref: string): Promise<string | null> {
	const result = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref], {
		env: inspectGitEnv(),
	});
	if (!result.ok) return null;
	const oid = result.stdout.trim();
	return /^[0-9a-f]{40}$/i.test(oid) ? oid : null;
}

function lineNumberAtIndex(text: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index && i < text.length; i++) {
		if (text.charCodeAt(i) === 10) line++;
	}
	return line;
}

function findUncheckableOrPrivateRule(
	text: string,
	secrets: readonly string[],
): { ruleId: "uncheckable_binary" | "private_remote_reference"; line?: number; matchedSecret?: string } | null {
	if (text.includes("\0")) return { ruleId: "uncheckable_binary" };
	const lower = text.toLowerCase();
	for (const secret of secrets) {
		const index = lower.indexOf(secret);
		if (index >= 0) {
			return { ruleId: "private_remote_reference", line: lineNumberAtIndex(text, index), matchedSecret: secret };
		}
	}
	return null;
}

function findPrivateKeyOrTokenPrefixHits(
	text: string,
): Array<{ line: number; ruleId: "private_key_or_token_prefix"; matchedText: string }> {
	const regex = new RegExp(privateKeyOrTokenPrefix.source, "gi");
	const hits: Array<{ line: number; ruleId: "private_key_or_token_prefix"; matchedText: string }> = [];
	let match = regex.exec(text);
	while (match !== null) {
		hits.push({
			line: lineNumberAtIndex(text, match.index),
			ruleId: "private_key_or_token_prefix",
			matchedText: match[0],
		});
		regex.lastIndex = match.index + 1;
		match = regex.exec(text);
	}
	return hits;
}

function findLineHeuristicRule(
	rawLine: string,
	processedLine: string,
	sourceCode: boolean,
): PublicationCheckRuleId | null {
	if (!sourceCode && nonCodeCredentialAssignment.test(rawLine)) return "credential_assignment_or_bearer";
	if (credentialAssignment.test(processedLine) || bearerToken.test(processedLine))
		return "credential_assignment_or_bearer";
	if (urlWithUserinfo.test(processedLine)) return "url_with_userinfo";
	if (nonAllowlistedEmail.test(processedLine)) return "non_allowlisted_email";
	if (homePath.test(rawLine)) return "home_path";
	return null;
}

interface HeuristicHit {
	line: number;
	ruleId: PublicationCheckRuleId;
	/** 命中行全文或跨行命中片段，只用于和基线计数比对，不得写入诊断。 */
	matchedText: string;
	/** 与基线一致才可复用的依据。跨行命中为 null，绝不复用。 */
	reuseKey: string | null;
}

/**
 * 凭据的真实值可能写在命中行之外，所以不判断它在哪里结束，只核对附近内容有没有变。
 * 附近指命中行前后至少各 REUSE_CONTEXT_LINES 行。命中所在的连续非空行再长也整段算入。
 */
function createNearbyContentFingerprint(lines: readonly string[]): (index: number) => string {
	const isBlank = lines.map((line) => line.trim() === "");
	const blockStart = lines.map((_, index) => index);
	const blockEnd = lines.map((_, index) => index);
	for (let index = 1; index < lines.length; index++) {
		if (!isBlank[index] && !isBlank[index - 1]) blockStart[index] = blockStart[index - 1] ?? index;
	}
	for (let index = lines.length - 2; index >= 0; index--) {
		if (!isBlank[index] && !isBlank[index + 1]) blockEnd[index] = blockEnd[index + 1] ?? index;
	}
	// 同一段里的多处命中通常共用同一范围，按范围缓存，避免超长段落反复求值。
	const digests = new Map<string, string>();
	return (index) => {
		const start = Math.max(0, Math.min(blockStart[index] ?? index, index - REUSE_CONTEXT_LINES));
		const end = Math.min(lines.length - 1, Math.max(blockEnd[index] ?? index, index + REUSE_CONTEXT_LINES));
		const range = `${start}:${end}`;
		const digest =
			digests.get(range) ??
			createHash("sha256")
				.update(lines.slice(start, end + 1).join("\n"))
				.digest("hex");
		digests.set(range, digest);
		return `${index - start}:${digest}`;
	};
}

export function scanHeuristicMatches(text: string, sourceCode: boolean): HeuristicHit[] {
	const content = sourceCode ? text.replace(sourceCodeFunctionCallAssignment, "$1$2") : text;
	const hits: HeuristicHit[] = [];
	const seenMultiLineKeys = new Set<string>();
	const multiLineRegexes = [
		{ regex: new RegExp(credentialAssignment.source, "gi"), target: content },
		{ regex: new RegExp(bearerToken.source, "gi"), target: content },
	];
	if (!sourceCode)
		multiLineRegexes.push({ regex: new RegExp(nonCodeCredentialAssignment.source, "gi"), target: text });
	for (const { regex, target } of multiLineRegexes) {
		// 使用 lastIndex = match.index + 1 重叠推进，杜绝同规则内部前序单行匹配吞噬紧邻跨行凭据。
		let line = 1;
		let newline = target.indexOf("\n");
		let match = regex.exec(target);
		while (match !== null) {
			while (newline >= 0 && newline < match.index) {
				line++;
				newline = target.indexOf("\n", newline + 1);
			}
			const key = `${line}:${match[0]}`;
			if (match[0].includes("\n") && !seenMultiLineKeys.has(key)) {
				seenMultiLineKeys.add(key);
				hits.push({
					line,
					ruleId: "credential_assignment_or_bearer",
					matchedText: match[0],
					reuseKey: null,
				});
			}
			regex.lastIndex = match.index + 1;
			match = regex.exec(target);
		}
	}
	const rawLines = text.split("\n");
	const contentLines = content.split("\n");
	const nearbyContentAt = createNearbyContentFingerprint(rawLines);
	for (let index = 0; index < rawLines.length; index++) {
		const rawLine = rawLines[index] ?? "";
		const ruleId = findLineHeuristicRule(rawLine, contentLines[index] ?? rawLine, sourceCode);
		if (!ruleId) continue;
		// 本机路径的值通常都在行内，且大量存在于既有测试与文档，只要求命中行原样保留。
		const reuseKey = ruleId === "home_path" ? `line:${rawLine}` : nearbyContentAt(index);
		hits.push({ line: index + 1, ruleId, matchedText: rawLine, reuseKey });
	}
	return hits;
}

function findFirstMetadataOrPathRule(text: string, secrets: readonly string[]): PublicationCheckRuleId | null {
	const uncheckable = findUncheckableOrPrivateRule(text, secrets);
	if (uncheckable) return uncheckable.ruleId;
	if (privateKeyOrTokenPrefix.test(text)) return "private_key_or_token_prefix";
	if (nonCodeCredentialAssignment.test(text) || credentialAssignment.test(text) || bearerToken.test(text))
		return "credential_assignment_or_bearer";
	if (urlWithUserinfo.test(text)) return "url_with_userinfo";
	if (nonAllowlistedEmail.test(text)) return "non_allowlisted_email";
	if (homePath.test(text)) return "home_path";
	return null;
}

function formatSafeDiagnosticSuffix(diagnostics: readonly PublicationCheckDiagnostic[]): string {
	const first = diagnostics[0];
	if (!first) return "。";
	const location = first.path ? `${first.path}${first.line ? `:${first.line}` : ""}，` : "";
	let suffix = `（${location}规则 ${first.ruleId}）。`;
	if (first.field !== "blob" && first.field !== "staged_blob") return suffix;
	if (diagnostics.some((item) => item.ruleId === "private_key_or_token_prefix" && item.preexistingOnBase)) {
		suffix += "文件有改动，基线已有的私钥或令牌前缀也须清除。";
	}
	if (
		diagnostics.some(
			(item) => item.ruleId === "private_key_or_token_prefix" || item.ruleId === "credential_assignment_or_bearer",
		)
	) {
		suffix += "若为模拟凭据，请在测试运行时生成无效占位值，勿使用真实凭据。";
	}
	return suffix;
}

async function inspectGit(repoPath: string, args: string[], env: NodeJS.ProcessEnv = inspectGitEnv()) {
	const result = await runGit(repoPath, args, { env, trimStdout: false });
	if (!result.ok || result.stdout.includes("\uFFFD")) {
		throw new PublicationCheckError("无法完整读取待推送候选，已停止发布。", [
			{ field: "repository", ruleId: "unreadable_candidate" },
		]);
	}
	return result.stdout;
}

async function readBlobTextOrThrow(options: {
	repoPath: string;
	oid: string;
	env: NodeJS.ProcessEnv;
	commit?: string;
	field: "blob" | "staged_blob";
	path: string;
	preexistingOnBase?: boolean;
}): Promise<string> {
	const { repoPath, oid, env, commit, field, path, preexistingOnBase } = options;
	const result = await runGit(repoPath, ["cat-file", "blob", oid], { env, trimStdout: false });
	if (!result.ok || result.stdout.includes("\uFFFD")) {
		const prefix = commit ? `提交 ${commit} 的文件内容` : "暂存区文件内容";
		const action = commit ? "已停止发布" : "已停止提交";
		const diagnostics: PublicationCheckDiagnostic[] = [
			{ commit, field, path, ruleId: "unreadable_candidate", preexistingOnBase },
		];
		throw new PublicationCheckError(
			`${prefix}无法完整读取或含不可检查内容，${action}${formatSafeDiagnosticSuffix(diagnostics)}`,
			diagnostics,
		);
	}
	return result.stdout;
}

// 只承认固定远端基线中同路径、同模式的普通文件。侧父或本机跟踪引用不能作为远端接收证明。
async function publicBlob(repoPath: string, base: string, path: string, mode: string) {
	if (mode !== "100644" && mode !== "100755") return null;
	const entry = await inspectGit(repoPath, ["ls-tree", "--full-tree", "-z", base, "--", `:(literal)${path}`]);
	const oid = entry.split("\t", 1)[0]?.split(" ")[2];
	return oid && entry === `${mode} blob ${oid}\t${path}\0` ? oid : null;
}

async function publicPathExists(repoPath: string, base: string, path: string): Promise<boolean> {
	const entry = await inspectGit(repoPath, ["ls-tree", "--full-tree", "-z", base, "--", `:(literal)${path}`]);
	if (!entry) return false;
	const tabIndex = entry.indexOf("\t");
	return tabIndex > 0 && entry.slice(tabIndex + 1) === `${path}\0`;
}

async function collectPrivateRemoteSecrets(repoPath: string): Promise<string[]> {
	const secrets: string[] = [];
	const privateRemote = (await readCrossDeviceSyncConfig(repoPath)).coordinationRemote;
	if (!privateRemote) return secrets;
	for (const flags of [[], ["--push"]]) {
		const urls = await inspectGit(repoPath, ["remote", "get-url", ...flags, "--all", "--", privateRemote]);
		for (const url of urls.trim().split("\n")) {
			if (!url) throw new Error("无法识别私有仓地址。");
			secrets.push(url.toLowerCase(), (parseGitHubRepositorySlugFromRemoteUrl(url) ?? url).toLowerCase());
		}
	}
	return secrets;
}

function countOccurrences(values: ReadonlyArray<string | null>): Map<string | null, number> {
	const counts = new Map<string | null, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return counts;
}

function consumeOccurrence(counts: Map<string | null, number>, value: string | null): boolean {
	const available = counts.get(value) ?? 0;
	if (available > 0) counts.set(value, available - 1);
	return available > 0;
}

/**
 * 剔除可复用的存量命中，其余全部返回。
 * preexistingOnBase 只说明命中行或片段已在基线出现过，附近内容可能已经改动。
 */
export function findUnexemptedHeuristicHits(
	beforeHits: readonly HeuristicHit[],
	afterHits: readonly HeuristicHit[],
): Array<{ line: number; ruleId: PublicationCheckRuleId; preexistingOnBase: boolean }> {
	const publicReuseKeys = countOccurrences(beforeHits.map((hit) => hit.reuseKey));
	const publicTexts = countOccurrences(beforeHits.map((hit) => hit.matchedText));
	const unexempted = afterHits.filter((hit) => {
		if (hit.reuseKey === null || !consumeOccurrence(publicReuseKeys, hit.reuseKey)) return true;
		consumeOccurrence(publicTexts, hit.matchedText);
		return false;
	});
	// 先列新增再列存量，截断时不会让文件开头的大量存量命中掩盖新增内容。
	return unexempted
		.map(({ line, ruleId, matchedText }) => ({
			line,
			ruleId,
			preexistingOnBase: consumeOccurrence(publicTexts, matchedText),
		}))
		.sort((left, right) => Number(left.preexistingOnBase) - Number(right.preexistingOnBase));
}

async function readTrustedBaselineBlobText(
	repoPath: string,
	oid: string,
	secrets: readonly string[],
): Promise<string | null> {
	const result = await runGit(repoPath, ["cat-file", "blob", oid], { env: inspectGitEnv(), trimStdout: false });
	if (!result.ok || result.stdout.includes("\uFFFD")) return null;
	if (findUncheckableOrPrivateRule(result.stdout, secrets)) return null;
	return result.stdout;
}

async function inspectBlobEntry(options: {
	repoPath: string;
	base: string | null;
	path: string;
	mode: string;
	oid: string;
	secrets: readonly string[];
	env: NodeJS.ProcessEnv;
	commit?: string;
	field: "blob" | "staged_blob";
}): Promise<void> {
	const { repoPath, base, path, mode, oid, secrets, env, commit, field } = options;
	const text = await readBlobTextOrThrow({ repoPath, oid, env, commit, field, path });
	const prefix = commit ? `提交 ${commit} 的文件内容` : "暂存区文件内容";
	const action = commit ? "已停止发布" : "已停止提交";

	const uncheckable = findUncheckableOrPrivateRule(text, secrets);
	if (uncheckable) {
		let preexistingOnBase = false;
		if (base) {
			const original = await publicBlob(repoPath, base, path, mode);
			if (original) {
				const beforeResult = await runGit(repoPath, ["cat-file", "blob", original], {
					env: inspectGitEnv(),
					trimStdout: false,
				});
				if (beforeResult.ok) {
					preexistingOnBase =
						uncheckable.ruleId === "uncheckable_binary"
							? beforeResult.stdout.includes("\0")
							: Boolean(
									uncheckable.matchedSecret &&
										beforeResult.stdout.toLowerCase().includes(uncheckable.matchedSecret),
								);
				}
			}
		}
		const diagnostics: PublicationCheckDiagnostic[] = [
			{ commit, field, path, line: uncheckable.line, ruleId: uncheckable.ruleId, preexistingOnBase },
		];
		throw new PublicationCheckError(
			`${prefix}含敏感信息或不可检查内容，${action}${formatSafeDiagnosticSuffix(diagnostics)}`,
			diagnostics,
		);
	}

	const sourceCode = /\.[cm]?[jt]sx?$/i.test(path);
	const hardHits = findPrivateKeyOrTokenPrefixHits(text);
	const heuristicHits = scanHeuristicMatches(text, sourceCode);
	if (hardHits.length === 0 && heuristicHits.length === 0) return;

	const original = base ? await publicBlob(repoPath, base, path, mode) : null;
	if (original === oid) return;

	// 基线旧文件若不可读或含二进制/私有远端引用，仅视为不可用作豁免（beforeText = null），绝不掩盖新文件的真实违规规则与行号。
	const beforeText = original !== null ? await readTrustedBaselineBlobText(repoPath, original, secrets) : null;

	// 高危命中不参与豁免。保留其诊断优先级，同时列出同文件的其他问题，避免修完后才发现下一处。
	const diagnostics: PublicationCheckDiagnostic[] = hardHits
		.map((hit) => ({
			commit,
			field,
			path,
			line: hit.line,
			ruleId: hit.ruleId,
			preexistingOnBase: beforeText?.includes(hit.matchedText) ?? false,
		}))
		.sort((left, right) => Number(left.preexistingOnBase) - Number(right.preexistingOnBase))
		.slice(0, MAX_DIAGNOSTICS);
	if (heuristicHits.length && diagnostics.length < MAX_DIAGNOSTICS) {
		const remaining = findUnexemptedHeuristicHits(
			beforeText === null ? [] : scanHeuristicMatches(beforeText, sourceCode),
			heuristicHits,
		);
		for (const hit of remaining.slice(0, MAX_DIAGNOSTICS - diagnostics.length)) {
			diagnostics.push({ commit, field, path, ...hit });
		}
	}
	if (diagnostics.length > 0) {
		throw new PublicationCheckError(
			`${prefix}含敏感信息或不可检查内容，${action}${formatSafeDiagnosticSuffix(diagnostics)}`,
			diagnostics,
		);
	}
}

async function inspectDiffPath(options: {
	repoPath: string;
	base: string | null;
	path: string | undefined;
	oid: string | undefined;
	rowLength: number;
	isDeleted: boolean;
	secrets: readonly string[];
	commit?: string;
	field: "path" | "staged_path";
}): Promise<void> {
	const { repoPath, base, path, oid, rowLength, isDeleted, secrets, commit, field } = options;
	const prefix = commit ? `提交 ${commit} ` : "暂存区";
	const action = commit ? "已停止发布" : "已停止提交";
	if (!path || !oid || rowLength !== 5 || /[\r\n]/.test(path)) {
		throw new PublicationCheckError(`${prefix}含内部或无法检查的路径。`, [{ commit, field, ruleId: "invalid_path" }]);
	}
	const isInternalPath = internalPath.test(path);
	const pathRule = findFirstMetadataOrPathRule(path, secrets);
	if (!isInternalPath && !pathRule) return;
	// 删除不会引入新内容。未推送提交里新增后再删的路径，会在新增它的那笔提交上拦下。
	if (isDeleted) return;
	const existedOnBase = base !== null && (await publicPathExists(repoPath, base, path));
	if (isInternalPath) {
		// 仅在路径文本自身未命中敏感规则时回传路径定位，避免泄露含凭据/私人地址的路径名。
		const safePath = pathRule ? undefined : path;
		const diagnostics: PublicationCheckDiagnostic[] = [
			{ commit, field, path: safePath, ruleId: "internal_path", preexistingOnBase: existedOnBase },
		];
		throw new PublicationCheckError(
			`${prefix}含内部或无法检查的路径${formatSafeDiagnosticSuffix(diagnostics)}`,
			diagnostics,
		);
	}
	if (!pathRule) return;
	throw new PublicationCheckError(
		`${commit ? `提交 ${commit} 的路径` : "暂存区路径"}含敏感信息或不可检查内容，${action}。`,
		[{ commit, field, ruleId: pathRule, preexistingOnBase: existedOnBase }],
	);
}

/** 审查全部新增提交，包括侧父、中间提交、合并时引入的改动、仅改名和删除路径。禁止输出匹配正文。 */
export async function inspectPublication(repoPath: string, base: string, candidate: string) {
	const env = inspectGitEnv();
	const secrets = await collectPrivateRemoteSecrets(repoPath);
	if ((await inspectGit(repoPath, ["rev-parse", "--is-shallow-repository"], env)).trim() !== "false") {
		throw new PublicationCheckError("无法在浅克隆中核对完整历史。", [
			{ field: "repository", ruleId: "shallow_repository" },
		]);
	}
	const commits = (await inspectGit(repoPath, ["rev-list", `${base}..${candidate}`], env))
		.trim()
		.split("\n")
		.filter(Boolean);
	const scanOrder = (
		await inspectGit(repoPath, ["rev-list", "--topo-order", "--reverse", `${base}..${candidate}`], env)
	)
		.trim()
		.split("\n")
		.filter(Boolean);
	const unpublished = new Set(commits);
	const seen = new Set<string>();
	// 按拓扑从旧到新扫描：保证所有祖先提交先于合并/后代提交被核验，优先归因到最早引入违规的真实提交。
	for (const commit of scanOrder) {
		const raw = await inspectGit(repoPath, ["cat-file", "commit", commit], env);
		const commitRule = findFirstMetadataOrPathRule(raw, secrets);
		if (commitRule) {
			const diagnostics: PublicationCheckDiagnostic[] = [
				{ commit, field: "commit_metadata", ruleId: commitRule, preexistingOnBase: false },
			];
			throw new PublicationCheckError(
				`提交 ${commit} 的提交说明或身份含敏感信息或不可检查内容，已停止发布${formatSafeDiagnosticSuffix(diagnostics)}`,
				diagnostics,
			);
		}
		const headers = raw.split("\n\n", 1)[0] ?? "";
		for (const field of ["author", "committer"]) {
			const line = headers.split("\n").find((row) => row.startsWith(`${field} `));
			if (!line || !publicCommitIdentityHeader.test(line)) {
				throw new PublicationCheckError(`提交 ${commit} 的作者或提交者身份不符合推送要求。`, [
					{ commit, field: "commit_metadata", ruleId: "author_or_committer_identity", preexistingOnBase: false },
				]);
			}
		}
		// 手动合并可能把远端主线放在第二父。以远端主线的父提交为比较基准，未推送的父提交会被逐一审查。
		const parents = Array.from(headers.matchAll(/^parent ([0-9a-f]+)$/gm), (match) => match[1]);
		const comparisonParent = parents.find((parent) => parent && !unpublished.has(parent)) ?? parents[0];
		const entries = (
			await inspectGit(
				repoPath,
				[
					"diff-tree",
					"--root",
					"--no-ext-diff",
					"-r",
					"--no-commit-id",
					"--raw",
					"--no-abbrev",
					"--no-renames",
					"-z",
					...(comparisonParent ? [comparisonParent] : []),
					commit,
				],
				env,
			)
		).split("\0");
		if (entries.pop() !== "" || entries.length % 2) {
			throw new PublicationCheckError("无法核对变更路径。", [
				{ commit, field: "path", ruleId: "unreadable_candidate" },
			]);
		}
		for (let i = 0; i < entries.length; i += 2) {
			const row = entries[i]?.split(" ");
			const path = entries[i + 1];
			const oid = row?.[3];
			const isDeleted = row?.[4] === "D";
			await inspectDiffPath({
				repoPath,
				base,
				path,
				oid,
				rowLength: row?.length ?? 0,
				isDeleted,
				secrets,
				commit,
				field: "path",
			});
			const mode = row?.[1] ?? "";
			const key = `${mode} ${oid}\t${path}`;
			if (isDeleted || seen.has(key) || !path || !oid) continue;
			await inspectBlobEntry({
				repoPath,
				base,
				path,
				mode,
				oid,
				secrets,
				env,
				commit,
				field: "blob",
			});
			seen.add(key);
		}
	}
	return commits;
}

/** 提交前只读预检：按 Git 实际生效身份核对作者/提交者及暂存区（保留 GIT_INDEX_FILE）路径与内容，不触网、不改引用。 */
export async function inspectStagedPublication(
	repoPath: string,
	options?: { base?: string | null },
): Promise<{ enabled: boolean; checkedFiles: number; base: string | null }> {
	const ref = await publicMainRef(repoPath);
	if (!ref) return { enabled: false, checkedFiles: 0, base: null };
	const base = options?.base !== undefined ? options.base : await readRefOidOffline(repoPath, ref);
	const secrets = await collectPrivateRemoteSecrets(repoPath);

	const identityEnv = await stagedIdentityEnv(repoPath);
	for (const identVar of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] as const) {
		const identResult = await runGit(repoPath, ["var", identVar], { env: identityEnv });
		const ident = identResult.ok ? identResult.stdout.trim() : "";
		if (!ident || !publicCommitIdentityHeader.test(ident)) {
			throw new PublicationCheckError("当前提交的作者或提交者身份不符合推送要求，已停止提交。", [
				{ field: "author_config", ruleId: "author_or_committer_identity", preexistingOnBase: false },
			]);
		}
		const authorMetaRule = findFirstMetadataOrPathRule(ident, secrets);
		if (authorMetaRule) {
			throw new PublicationCheckError("当前提交的作者或提交者身份含敏感信息或不可检查内容，已停止提交。", [
				{ field: "author_config", ruleId: authorMetaRule, preexistingOnBase: false },
			]);
		}
	}

	const indexEnv = await stagedGitEnv(repoPath);
	const rawDiff = await inspectGit(
		repoPath,
		// 用户的 diff 展示配置不得缩小检查范围：始终列出全仓路径，包括子模块。
		[
			"diff",
			"--cached",
			"--no-ext-diff",
			"--no-relative",
			"--ignore-submodules=none",
			"--raw",
			"--no-abbrev",
			"--no-renames",
			"-z",
		],
		indexEnv,
	);
	if (!rawDiff) return { enabled: true, checkedFiles: 0, base };
	const entries = rawDiff.split("\0");
	if (entries.pop() !== "" || entries.length % 2) {
		throw new PublicationCheckError("无法核对暂存区变更路径。", [
			{ field: "staged_path", ruleId: "unreadable_candidate" },
		]);
	}
	let checkedFiles = 0;
	for (let i = 0; i < entries.length; i += 2) {
		const row = entries[i]?.split(" ");
		const path = entries[i + 1];
		const oid = row?.[3];
		const isDeleted = row?.[4] === "D";
		await inspectDiffPath({
			repoPath,
			base,
			path,
			oid,
			rowLength: row?.length ?? 0,
			isDeleted,
			secrets,
			field: "staged_path",
		});
		const mode = row?.[1] ?? "";
		if (isDeleted || !path || !oid) continue;
		await inspectBlobEntry({
			repoPath,
			base,
			path,
			mode,
			oid,
			secrets,
			env: indexEnv,
			field: "staged_blob",
		});
		checkedFiles++;
	}
	return { enabled: true, checkedFiles, base };
}

/** 离线只读自检：使用本机缓存的固定远端基线扫描未推送提交链（可选同时校验暂存区）；缺缓存基线时 fail-closed。 */
export async function inspectLocalPublicationCandidate(
	repoPath: string,
	options?: { includeStaged?: boolean },
): Promise<{
	enabled: boolean;
	base: string | null;
	checkedCommits: number;
	checkedStagedFiles: number;
}> {
	const ref = await publicMainRef(repoPath);
	if (!ref) return { enabled: false, base: null, checkedCommits: 0, checkedStagedFiles: 0 };
	const base = await readRefOidOffline(repoPath, ref);
	if (!base) {
		throw new PublicationCheckError(
			"本地尚无固定远端基线缓存，无法离线核对未推送提交链，请先联网刷新或执行 prepare。",
			[{ field: "repository", ruleId: "unreadable_candidate" }],
		);
	}
	const checkedStagedFiles = options?.includeStaged
		? (await inspectStagedPublication(repoPath, { base })).checkedFiles
		: 0;
	const commits = await inspectPublication(repoPath, base, "HEAD");
	return { enabled: true, base, checkedCommits: commits.length, checkedStagedFiles };
}
