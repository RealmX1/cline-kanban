import { parseGitHubRepositorySlugFromRemoteUrl } from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import { publicGitEnv } from "./public-first";

const internalPath =
	/(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.plan|internal|private|task-archives|task-scratch|cross-task-handoff-artifacts|credentials(?:\..*)?|[^/]+\.(?:pem|p12|key|pfx))(?=\/|$)/i;
const homePath = /(?:\/Users\/|\/home\/|[a-z]:[\\/]Users[\\/])[^/\\\s]+/i;
const sensitiveContent = [
	/-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|AKIA|xox[baprs]-)[a-z\d_-]{12,}/i,
	/\b(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)["']?\s*(?:[:=]\s*["'][^\s"'$]{4,}|=\s*[a-z\d+/_-]{8,}|:\s*(?=[a-z\d+/_-]*[\d+/-])[a-z\d+/_-]{8,})|\bBearer\s+[\w./+-]{8,}/i,
	/https?:\/\/[^/\s]+@/i,
	/\b(?!git@github\.com\b|noreply@anthropic\.com\b)[\w.+-]+@(?!users\.noreply\.github\.com\b|[\w.-]*\.invalid\b|example\.(?:com|org|net)\b)[\w.-]+\.[a-z]{2,}\b/i,
];

async function inspectGit(repoPath: string, args: string[]) {
	const result = await runGit(repoPath, args, { env: publicGitEnv(), trimStdout: false });
	if (!result.ok || result.stdout.includes("\uFFFD")) throw new Error("无法完整读取公开候选，已停止发布。");
	return result.stdout;
}

// 只承认固定公开基线中同路径、同模式的普通文件。侧父或本机跟踪引用不能作为公开证明。
async function publicBlob(repoPath: string, base: string, path: string, mode: string) {
	if (mode !== "100644" && mode !== "100755") return null;
	const entry = await inspectGit(repoPath, ["ls-tree", "--full-tree", "-z", base, "--", `:(literal)${path}`]);
	const oid = entry.split("\t", 1)[0]?.split(" ")[2];
	return oid && entry === `${mode} blob ${oid}\t${path}\0` ? oid : null;
}

// 旧测试的本机路径夹具仅允许逐行原样保留。添加、编辑或重复一条命中行都须拦截。
function retainsFixturePaths(original: string, text: string) {
	const lines = new Map<string, number>();
	for (const line of original.split("\n")) {
		if (homePath.test(line)) lines.set(line, (lines.get(line) ?? 0) + 1);
	}
	for (const line of text.split("\n")) {
		if (!homePath.test(line)) continue;
		const available = lines.get(line);
		if (!available) return false;
		lines.set(line, available - 1);
	}
	return true;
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
	const sensitive = (text: string, sourceCode = false) => {
		// 源码调用的函数名不是令牌值，函数实参与字符串仍须完整检查。
		const content = sourceCode
			? text.replace(/^([ \t]*(?:const|let|var)[ \t]+)token([ \t]*=[ \t]*[a-z_$][\w$]*[ \t]*\()/gim, "$1$2")
			: text;
		return (
			(!sourceCode &&
				/\b(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)\s*:\s*[a-z\d+/_-]{8,}/i.test(
					text,
				)) ||
			sensitiveContent.some((rule) => rule.test(content))
		);
	};
	const uncheckableOrPrivate = (text: string) =>
		text.includes("\0") || secrets.some((secret) => text.toLowerCase().includes(secret));
	const inspect = (text: string, commit: string, field: string) => {
		if (uncheckableOrPrivate(text) || sensitive(text) || homePath.test(text))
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
			const mode = row[1] ?? "";
			const key = `${mode} ${oid}\t${path}`;
			if (row[4] === "D" || seen.has(key)) continue;
			const text = await inspectGit(repoPath, ["cat-file", "blob", oid]);
			const error = `提交 ${commit} 的文件内容含敏感信息或不可检查内容，已停止发布。`;
			if (uncheckableOrPrivate(text)) throw new Error(error);
			const flagged = sensitive(text, /\.[cm]?[jt]sx?$/i.test(path));
			if (flagged || homePath.test(text)) {
				const original = await publicBlob(repoPath, base, path, mode);
				if (!original) throw new Error(error);
				if (original !== oid) {
					if (flagged || !/\.test\.[cm]?[jt]sx?$/i.test(path)) throw new Error(error);
					const before = await inspectGit(repoPath, ["cat-file", "blob", original]);
					if (uncheckableOrPrivate(before) || !retainsFixturePaths(before, text)) throw new Error(error);
				}
			}
			seen.add(key);
		}
	}
	return commits;
}
