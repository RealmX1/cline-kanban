// 外部 Git 备份私有仓防泄露硬门禁与命名空间隔离（根治 9866d 将 WIP 推到公开仓库的隐患）。
//
// 核心安全不变式：
// 1. 推送任何任务/WIP 备份引用之前，必须显式校验目标仓库可见性（fail-closed）：
//    - 仅 `private` 与 `local_filesystem` 默认放行；
//    - `public` 或无法确认（`unknown`）一律硬拒绝，除非调用方同时提供非空的
//      `allowPublicExposureAuthorization: { userQuote, sourceReference }`。
// 2. 严格隔离命名空间：
//    - 上游远端镜像只写入 `refs/mirrors/origin/*`；
//    - 任务与 WIP 备份只写入 `refs/backups/<namespace>/*`；
//    - 禁止把备份引用混写进 `refs/heads/*` 或 `refs/mirrors/*`。

import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { publicMainRef } from "../cross-device-sync/public-first";
import { runGit } from "./git-utils";

const execFileAsync = promisify(execFile);

export type GitBackupRemoteVisibility = "private" | "public" | "local_filesystem" | "unknown";

export interface GitBackupPublicExposureAuthorization {
	userQuote: string;
	sourceReference: string;
}

export interface GitBackupPushTargetVisibilityInspection {
	resolvedRemoteUrl: string;
	githubRepositorySlug: string | null;
	visibility: GitBackupRemoteVisibility;
	reason: string;
}

export interface GitBackupRemoteVisibilityInspection {
	remoteTarget: string;
	resolvedRemoteUrl: string;
	resolvedPushUrls: string[];
	pushTargets: GitBackupPushTargetVisibilityInspection[];
	githubRepositorySlug: string | null;
	visibility: GitBackupRemoteVisibility;
	reason: string;
}

export interface GitBackupVisibilityProbe {
	inspectGitHubRepositoryVisibility: (
		slug: string,
	) => Promise<{ visibility: "private" | "public" | "unknown"; reason: string }>;
}

const DEFAULT_GH_TIMEOUT_MS = 10_000;
const SAFE_NAMESPACE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,120}$/u;

export function parseGitHubRepositorySlugFromRemoteUrl(remoteUrl: string): string | null {
	const trimmed = remoteUrl.trim();
	// SSH: git@github.com:owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
	const sshColon = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(trimmed);
	if (sshColon?.[1] && sshColon[2]) {
		return `${sshColon[1]}/${sshColon[2]}`;
	}
	const urlMatch =
		/^(?:https?|ssh):\/\/(?:[^@/\s]+@)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(
			trimmed,
		);
	if (urlMatch?.[1] && urlMatch[2]) {
		return `${urlMatch[1]}/${urlMatch[2]}`;
	}
	return null;
}

export function isLocalFilesystemGitRemoteUrl(remoteUrl: string, _repoPath: string): boolean {
	const trimmed = remoteUrl.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith("file://")) return true;
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed)) return false;
	// SCP 风格 SSH 地址（user@host:path）不是本地路径。
	if (/^[^/\\]+@[^/\\]+:/u.test(trimmed)) return false;
	if (isAbsolute(trimmed)) return true;
	// 仅显式相对路径（./ 或 ../）视为本机路径；裸名称不按当前工作目录同名文件放行，避免拼错远端名绕过 fail-closed。
	return (
		trimmed === "." ||
		trimmed === ".." ||
		trimmed.startsWith("./") ||
		trimmed.startsWith("../") ||
		trimmed.startsWith(".\\") ||
		trimmed.startsWith("..\\")
	);
}

async function resolveGitPushInsteadOfUrl(repoPath: string, rawUrl: string): Promise<string> {
	const configResult = await runGit(repoPath, ["config", "--null", "--get-regexp", "^url\\..*\\.(push)?insteadof$"], {
		trimStdout: false,
	});
	if (!configResult.ok || !configResult.stdout) {
		return rawUrl;
	}
	let bestPushPrefix = "";
	let bestPushReplacement = "";
	let bestAnyPrefix = "";
	let bestAnyReplacement = "";
	for (const record of configResult.stdout.split("\0")) {
		if (!record) continue;
		const newlineIndex = record.indexOf("\n");
		if (newlineIndex < 0) continue;
		const key = record.slice(0, newlineIndex);
		const prefix = record.slice(newlineIndex + 1);
		if (!prefix || !rawUrl.startsWith(prefix)) continue;
		const match = /^url\.(.+)\.(pushinsteadof|insteadof)$/u.exec(key);
		if (!match?.[1] || !match[2]) continue;
		const replacement = match[1];
		if (match[2] === "pushinsteadof") {
			if (prefix.length > bestPushPrefix.length) {
				bestPushPrefix = prefix;
				bestPushReplacement = replacement;
			}
		} else if (prefix.length > bestAnyPrefix.length) {
			bestAnyPrefix = prefix;
			bestAnyReplacement = replacement;
		}
	}
	if (bestPushPrefix) {
		return `${bestPushReplacement}${rawUrl.slice(bestPushPrefix.length)}`;
	}
	if (bestAnyPrefix) {
		return `${bestAnyReplacement}${rawUrl.slice(bestAnyPrefix.length)}`;
	}
	return rawUrl;
}

async function inspectSinglePushTargetUrlVisibility(
	resolvedRemoteUrl: string,
	repoPath: string,
	probe?: GitBackupVisibilityProbe,
): Promise<GitBackupPushTargetVisibilityInspection> {
	if (isLocalFilesystemGitRemoteUrl(resolvedRemoteUrl, repoPath)) {
		return {
			resolvedRemoteUrl,
			githubRepositorySlug: null,
			visibility: "local_filesystem",
			reason: "目标为本机文件系统路径，不涉及公网暴露。",
		};
	}
	const slug = parseGitHubRepositorySlugFromRemoteUrl(resolvedRemoteUrl);
	if (slug) {
		const effectiveProbe = probe ?? createDefaultGitHubVisibilityProbe();
		const probed = await effectiveProbe.inspectGitHubRepositoryVisibility(slug);
		return {
			resolvedRemoteUrl,
			githubRepositorySlug: slug,
			visibility: probed.visibility,
			reason: probed.reason,
		};
	}
	return {
		resolvedRemoteUrl,
		githubRepositorySlug: null,
		visibility: "unknown",
		reason: "非 GitHub 远端地址，无法自动核验仓库是否为私有。",
	};
}

/**
 * 调 gh 读 JSON 时的环境：宿主 shell 常带 `CLICOLOR_FORCE=1`/`FORCE_COLOR`，gh 会在管道输出里保留 ANSI 颜色，
 * 导致 JSON 解析失败、可见性被误判为未知。这里强制关闭颜色与伪终端。
 */
export function createGitHubCliJsonOutputEnvironment(baseEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = { ...baseEnvironment, CLICOLOR_FORCE: "0", NO_COLOR: "1" };
	delete environment.FORCE_COLOR;
	delete environment.GH_FORCE_TTY;
	return environment;
}

export function createDefaultGitHubVisibilityProbe(): GitBackupVisibilityProbe {
	return {
		async inspectGitHubRepositoryVisibility(slug: string) {
			try {
				const { stdout } = await execFileAsync("gh", ["repo", "view", slug, "--json", "isPrivate,visibility"], {
					encoding: "utf8",
					timeout: DEFAULT_GH_TIMEOUT_MS,
					env: createGitHubCliJsonOutputEnvironment(process.env),
				});
				const parsed = JSON.parse(stdout) as { isPrivate?: unknown; visibility?: unknown };
				if (parsed.isPrivate === true || String(parsed.visibility ?? "").toUpperCase() === "PRIVATE") {
					return { visibility: "private", reason: `gh repo view 确认 ${slug} 为私有仓库。` };
				}
				if (parsed.isPrivate === false || String(parsed.visibility ?? "").toUpperCase() === "PUBLIC") {
					return { visibility: "public", reason: `gh repo view 确认 ${slug} 为公开仓库。` };
				}
				return {
					visibility: "unknown",
					reason: `gh repo view 返回了无法判定的可见性字段（${String(parsed.visibility ?? "unknown")}）。`,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					visibility: "unknown",
					reason: `无法通过 gh repo view 确认 ${slug} 的可见性：${message}`,
				};
			}
		},
	};
}

export async function inspectGitBackupRemoteVisibility(input: {
	repoPath: string;
	remote: string;
	probe?: GitBackupVisibilityProbe;
}): Promise<GitBackupRemoteVisibilityInspection> {
	const remoteTarget = input.remote.trim();
	if (!remoteTarget || remoteTarget.startsWith("-")) {
		throw new Error("目标备份远端名或地址不合法。");
	}
	// 必须校验全部实际推送目标（含 remote.<name>.pushurl、多 pushurl 与 url.<base>.pushInsteadOf），
	// 不能只看 fetch URL，否则 fetch 为私有仓而 pushurl 为公开仓时会绕过 fail-closed 门禁。
	const remotePushUrlsResult = await runGit(input.repoPath, [
		"remote",
		"get-url",
		"--push",
		"--all",
		"--",
		remoteTarget,
	]);
	const rawPushUrls =
		remotePushUrlsResult.ok && remotePushUrlsResult.stdout.trim()
			? remotePushUrlsResult.stdout
					.split(/\r?\n/u)
					.map((line) => line.trim())
					.filter((line) => line.length > 0)
			: [await resolveGitPushInsteadOfUrl(input.repoPath, remoteTarget)];
	const resolvedPushUrls = [...new Set(rawPushUrls)];
	const pushTargets: GitBackupPushTargetVisibilityInspection[] = [];
	for (const pushUrl of resolvedPushUrls) {
		pushTargets.push(await inspectSinglePushTargetUrlVisibility(pushUrl, input.repoPath, input.probe));
	}
	const publicTarget = pushTargets.find((target) => target.visibility === "public");
	if (publicTarget) {
		return {
			remoteTarget,
			resolvedRemoteUrl: publicTarget.resolvedRemoteUrl,
			resolvedPushUrls,
			pushTargets,
			githubRepositorySlug: publicTarget.githubRepositorySlug,
			visibility: "public",
			reason: publicTarget.reason,
		};
	}
	const unknownTarget = pushTargets.find((target) => target.visibility === "unknown");
	if (unknownTarget) {
		return {
			remoteTarget,
			resolvedRemoteUrl: unknownTarget.resolvedRemoteUrl,
			resolvedPushUrls,
			pushTargets,
			githubRepositorySlug: unknownTarget.githubRepositorySlug,
			visibility: "unknown",
			reason: unknownTarget.reason,
		};
	}
	const privateTarget = pushTargets.find((target) => target.visibility === "private");
	if (privateTarget) {
		return {
			remoteTarget,
			resolvedRemoteUrl: privateTarget.resolvedRemoteUrl,
			resolvedPushUrls,
			pushTargets,
			githubRepositorySlug: privateTarget.githubRepositorySlug,
			visibility: "private",
			reason:
				pushTargets.length === 1
					? privateTarget.reason
					: `已确认全部 ${pushTargets.length} 个推送目标均为私有仓库或本机路径（含 ${privateTarget.githubRepositorySlug ?? privateTarget.resolvedRemoteUrl}）。`,
		};
	}
	const firstLocal = pushTargets[0] as GitBackupPushTargetVisibilityInspection;
	return {
		remoteTarget,
		resolvedRemoteUrl: firstLocal.resolvedRemoteUrl,
		resolvedPushUrls,
		pushTargets,
		githubRepositorySlug: null,
		visibility: "local_filesystem",
		reason: firstLocal.reason,
	};
}

export class GitBackupPublicExposureRefusedError extends Error {
	constructor(
		message: string,
		readonly inspection: GitBackupRemoteVisibilityInspection,
	) {
		super(message);
		this.name = "GitBackupPublicExposureRefusedError";
	}
}

export function assertGitBackupTargetVisibilityAllowed(
	inspection: GitBackupRemoteVisibilityInspection,
	allowPublicExposureAuthorization?: GitBackupPublicExposureAuthorization | null,
): void {
	if (inspection.visibility === "private" || inspection.visibility === "local_filesystem") {
		return;
	}
	const hasValidAuthorization = Boolean(
		allowPublicExposureAuthorization &&
			allowPublicExposureAuthorization.userQuote.trim().length > 0 &&
			allowPublicExposureAuthorization.sourceReference.trim().length > 0,
	);
	if (hasValidAuthorization) {
		return;
	}
	if (inspection.visibility === "public") {
		throw new GitBackupPublicExposureRefusedError(
			`拒绝推送任务/WIP 备份到公开仓库（${inspection.githubRepositorySlug ?? inspection.resolvedRemoteUrl}）：${inspection.reason} 如确需向公开仓库推送，必须显式提供用户公开暴露授权原话与来源引用。`,
			inspection,
		);
	}
	throw new GitBackupPublicExposureRefusedError(
		`拒绝推送任务/WIP 备份到可见性未确认的仓库（${inspection.resolvedRemoteUrl}）：${inspection.reason} 默认采用 fail-closed 门禁，仅私有仓库或本机路径允许直接推送。`,
		inspection,
	);
}

export function normalizeGitBackupNamespace(rawNamespace: string): string {
	const trimmed = rawNamespace.trim().replace(/^\/+|\/+$/gu, "");
	if (
		!trimmed ||
		!SAFE_NAMESPACE_PATTERN.test(trimmed) ||
		trimmed
			.split("/")
			.some(
				(segment) =>
					segment === "" ||
					segment === "." ||
					segment === ".." ||
					segment.startsWith(".") ||
					segment.endsWith(".") ||
					segment.endsWith(".lock") ||
					segment.includes(".."),
			)
	) {
		throw new Error(`备份命名空间不合法：${JSON.stringify(rawNamespace)}`);
	}
	return trimmed;
}

export interface IsolatedGitBackupRefspecOptions {
	backupNamespace: string;
	includeOriginMirror?: boolean;
	includeLocalHeads?: boolean;
	includeKanbanRefs?: boolean;
}

export function buildIsolatedGitBackupRefspecs(options: IsolatedGitBackupRefspecOptions): string[] {
	const namespace = normalizeGitBackupNamespace(options.backupNamespace);
	const refspecs: string[] = [];
	if (options.includeOriginMirror) {
		refspecs.push("+refs/remotes/origin/*:refs/mirrors/origin/*");
	}
	if (options.includeLocalHeads) {
		refspecs.push(`+refs/heads/*:refs/backups/${namespace}/heads/*`);
	}
	if (options.includeKanbanRefs) {
		refspecs.push(`+refs/kanban/*:refs/backups/${namespace}/kanban/*`);
	}
	if (refspecs.length === 0) {
		throw new Error(
			"未选择任何待镜像或备份的 ref 集合（请至少启用 origin mirror、local heads 或 kanban refs 之一）。",
		);
	}
	for (const refspec of refspecs) {
		const destination = refspec.split(":")[1] ?? "";
		if (!destination.startsWith("refs/mirrors/origin/") && !destination.startsWith("refs/backups/")) {
			throw new Error(`目标 ref 违反命名空间隔离边界：${refspec}`);
		}
	}
	return refspecs;
}

export interface RunPrivateGitBackupMirrorResult {
	inspection: GitBackupRemoteVisibilityInspection;
	refspecs: string[];
	dryRun: boolean;
	pushed: boolean;
	gitOutput: string | null;
}

export async function runPrivateGitBackupMirror(input: {
	repoPath: string;
	remote: string;
	backupNamespace: string;
	includeOriginMirror?: boolean;
	includeLocalHeads?: boolean;
	includeKanbanRefs?: boolean;
	dryRun?: boolean;
	allowPublicExposureAuthorization?: GitBackupPublicExposureAuthorization | null;
	probe?: GitBackupVisibilityProbe;
}): Promise<RunPrivateGitBackupMirrorResult> {
	const refspecs = buildIsolatedGitBackupRefspecs({
		backupNamespace: input.backupNamespace,
		includeOriginMirror: input.includeOriginMirror,
		includeLocalHeads: input.includeLocalHeads,
		includeKanbanRefs: input.includeKanbanRefs,
	});
	const inspection = await inspectGitBackupRemoteVisibility({
		repoPath: input.repoPath,
		remote: input.remote,
		probe: input.probe,
	});
	assertGitBackupTargetVisibilityAllowed(
		inspection,
		(await publicMainRef(input.repoPath)) ? null : input.allowPublicExposureAuthorization,
	);
	if (input.dryRun) {
		return {
			inspection,
			refspecs,
			dryRun: true,
			pushed: false,
			gitOutput: null,
		};
	}
	// 先检查对应前缀是否存在可推的引用，避免空匹配导致无意义失败。
	const pushableRefspecs: string[] = [];
	for (const refspec of refspecs) {
		const sourcePattern = (refspec.split(":")[0] ?? "").replace(/^\+/u, "");
		const sourcePrefix = sourcePattern.endsWith("/*") ? sourcePattern.slice(0, -1) : sourcePattern;
		const listed = await runGit(input.repoPath, ["for-each-ref", "--count=1", "--format=%(refname)", sourcePrefix]);
		if (listed.ok && listed.stdout.trim() !== "") {
			pushableRefspecs.push(refspec);
		}
	}
	if (pushableRefspecs.length === 0) {
		return {
			inspection,
			refspecs: [],
			dryRun: false,
			pushed: false,
			gitOutput: "所选命名空间下没有需要推送的引用。",
		};
	}
	const pushed = await runGit(input.repoPath, [
		"push",
		"--no-follow-tags",
		"--recurse-submodules=no",
		"--no-verify",
		"--",
		inspection.remoteTarget,
		...pushableRefspecs,
	]);
	if (!pushed.ok) {
		throw new Error(`推送备份镜像失败：${pushed.error ?? pushed.output}`);
	}
	return {
		inspection,
		refspecs: pushableRefspecs,
		dryRun: false,
		pushed: true,
		gitOutput: pushed.output || null,
	};
}
