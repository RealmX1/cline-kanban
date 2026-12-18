import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { runGit } from "../workspace/git-utils";
import { resolveRepositoryGitIdentity } from "./git-refs";
import { digest, PUBLIC_REF_PREFIX, publicGitEnv, publicMainRef } from "./public-first";

// 只保留本仓已核验的主线接收记录。与交棒档案、任务摘要和待确认请求完全分离。
const filename = "kanban-public-main-notices.json";
const notices = z.object({
	ref: z.string(),
	items: z
		.array(
			z.object({
				candidate: z.string().regex(/^[a-f0-9]{40}$/),
				triggeredAt: z.number().int().nonnegative(),
			}),
		)
		.max(3),
});

async function readNotices(directory: string) {
	const file = await open(join(directory, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error("主线通告路径必须是普通文件。");
		if (stat.size > 4096) return null;
		try {
			return notices.parse(JSON.parse(await file.readFile("utf8")));
		} catch (error) {
			if (error instanceof SyntaxError || error instanceof z.ZodError) return null;
			throw error;
		}
	} finally {
		await file.close();
	}
}

export async function recentPublicMainNotices(repo: string) {
	try {
		let directory = join(repo, ".git");
		// 普通主仓没有通告时只查本地文件，不启动 Git。也接受登记的子目录和 linked worktree。
		if (!(await lstat(directory).catch(() => null))?.isDirectory()) {
			const identity = await resolveRepositoryGitIdentity(repo);
			if (!identity) return [];
			directory = identity.commonDirectory;
		}
		const saved = await readNotices(directory);
		if (!saved || saved.ref !== (await publicMainRef(repo))) return [];
		// 不用项目列表中缓存的原始 URL；Git 的实际读取地址可能展开 insteadOf。
		const origin = await runGit(repo, ["remote", "get-url", "--all", "origin"], { env: publicGitEnv() });
		return origin.ok && saved.ref === `${PUBLIC_REF_PREFIX}${digest(origin.stdout)}/origin/main` ? saved.items : [];
	} catch {
		return [];
	}
}

// 调用方持有同一 common-dir 的 main 锁。仅保存 SHA 和时间，记录失败不回滚已核验的远端写入。
export async function recordPublicMainNotice(repo: string, ref: string, candidate: string) {
	try {
		const identity = await resolveRepositoryGitIdentity(repo);
		if (!identity) return false;
		const directory = identity.commonDirectory;
		const saved = await readNotices(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		const previous = saved?.ref === ref ? saved.items : [];
		if (previous.some((entry) => entry.candidate === candidate)) return true;
		const items = [{ candidate, triggeredAt: Date.now() }, ...previous].slice(0, 3);
		await lockedFileSystem.writeJsonFileAtomic(
			join(directory, filename),
			{ ref, items },
			{
				lock: null,
				durable: true,
				fileMode: 0o600,
			},
		);
		return true;
	} catch {
		return false;
	}
}
