import { parseGitHubRepositorySlugFromRemoteUrl } from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import { publicGitEnv } from "./public-first";

const internalPath =
	/(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.plan|internal|private|task-archives|task-scratch|cross-task-handoff-artifacts|credentials(?:\..*)?|[^/]+\.(?:pem|p12|key|pfx))(?=\/|$)/i;
const sensitiveContent = [
	/-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|AKIA|xox[baprs]-)[a-z\d_-]{12,}/i,
	/\b(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)["']?\s*(?:[:=]\s*["'][^\s"'$]{4,}|=\s*[a-z\d+/_-]{8,}|:\s*(?=[a-z\d+/_-]*[\d+/-])[a-z\d+/_-]{8,})|\bBearer\s+[\w./+-]{8,}/i,
	/(?:\/Users\/|\/home\/|[a-z]:[\\/]Users[\\/])[^/\\\s]+|https?:\/\/[^/\s]+@/i,
	/\b(?!git@github\.com\b|noreply@anthropic\.com\b)[\w.+-]+@(?!users\.noreply\.github\.com\b|[\w.-]*\.invalid\b|example\.(?:com|org|net)\b)[\w.-]+\.[a-z]{2,}\b/i,
];

async function inspectGit(repoPath: string, args: string[]) {
	const result = await runGit(repoPath, args, { env: publicGitEnv(), trimStdout: false });
	if (!result.ok || result.stdout.includes("\uFFFD")) throw new Error("无法完整读取公开候选，已停止发布。");
	return result.stdout;
}

/** 审查全部新增提交，包括侧父、中间提交、合并时引入的改动、仅改名和删除路径。禁止输出匹配正文。 */
export async function inspectPublication(repoPath: string, base: string, candidate: string) {
	const secrets: string[] = [];
	const privateRemote = (await readCrossDeviceSyncConfig(repoPath)).coordinationRemote;
	if (privateRemote) {
		for (const flags of [[], ["--push"]]) {
			const urls = await inspectGit(repoPath, ["remote", "get-url", ...flags, "--all", "--", privateRemote]);
			for (const url of urls.trim().split("\n")) {
				if (!url) throw new Error("无法识别私有仓地址。");
				secrets.push(url.toLowerCase(), (parseGitHubRepositorySlugFromRemoteUrl(url) ?? url).toLowerCase());
			}
		}
	}
	const inspect = (text: string, commit: string, field: string, sourceCode = false) => {
		if (
			text.includes("\0") ||
			(!sourceCode &&
				/\b(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)\s*:\s*[a-z\d+/_-]{8,}/i.test(
					text,
				)) ||
			sensitiveContent.some((rule) => rule.test(text)) ||
			secrets.some((secret) => text.toLowerCase().includes(secret))
		)
			throw new Error(`提交 ${commit} 的${field}含敏感信息或不可检查内容，已停止发布。`);
	};
	if ((await inspectGit(repoPath, ["rev-parse", "--is-shallow-repository"])).trim() !== "false")
		throw new Error("无法在浅克隆中核对完整历史。");
	const commits = (await inspectGit(repoPath, ["rev-list", `${base}..${candidate}`])).trim().split("\n");
	const unpublished = new Set(commits);
	const seen = new Set<string>();
	for (const commit of commits) {
		const raw = await inspectGit(repoPath, ["cat-file", "commit", commit]);
		inspect(raw, commit, "提交说明或身份");
		const headers = raw.split("\n\n", 1)[0] ?? "";
		for (const field of ["author", "committer"]) {
			const line = headers.split("\n").find((row) => row.startsWith(`${field} `));
			if (
				!line ||
				!/<[^<>\s@]+@(?:users\.noreply\.github\.com|example\.(?:com|org|net)|[\w.-]+\.invalid)> \d+ [+-]\d{4}$/i.test(
					line,
				)
			)
				throw new Error(`提交 ${commit} 的作者或提交者身份未经公开确认。`);
		}
		// 手动合并可能把公开主线放在第二父。以公开父比较，未公开的父会被逐一审查。
		const parents = Array.from(headers.matchAll(/^parent ([0-9a-f]+)$/gm), (match) => match[1]);
		const comparisonParent = parents.find((parent) => parent && !unpublished.has(parent)) ?? parents[0];
		const entries = (
			await inspectGit(repoPath, [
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
			])
		).split("\0");
		if (entries.pop() !== "" || entries.length % 2) throw new Error("无法核对变更路径。");
		for (let i = 0; i < entries.length; i += 2) {
			const row = entries[i]?.split(" ");
			const path = entries[i + 1];
			const oid = row?.[3];
			if (!path || !oid || row?.length !== 5 || internalPath.test(path) || /[\r\n]/.test(path))
				throw new Error(`提交 ${commit} 含内部或无法检查的路径。`);
			inspect(path, commit, "路径");
			if (row[4] === "D" || seen.has(oid)) continue;
			inspect(
				await inspectGit(repoPath, ["cat-file", "blob", oid]),
				commit,
				"文件内容",
				/\.[cm]?[jt]sx?$/i.test(path),
			);
			seen.add(oid);
		}
	}
	return commits;
}
