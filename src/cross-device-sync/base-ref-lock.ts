// 与 base-branch-sync skill 共用的 base ref 协作锁（同一套 atomic mkdir 协议，见 skill 的
// `manage-base-ref-scoped-sync-lock.sh`）。锁身份是「git common dir + refs/heads/<base>」。
//
// runtime 只做非阻塞尝试：拿不到就跳过这一轮，绝不等待、绝不偷锁。拿到后写入与 skill 相同的元数据文件，
// 使 skill 一侧看到的是普通的「被别人持有」，按既有 WAITING 处理。

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runGit } from "../workspace/git-utils";

const LOCK_ROOT_DIRECTORY_NAME = "base-branch-sync-base-ref-locks";
const LOCK_METADATA_FILE_NAMES = [
	"owner-token",
	"owner-pid",
	"owner-ppid",
	"acquired-at-utc",
	"repository-root",
	"base-ref",
] as const;
/** skill 独立备用路线的控制目录：接管标记或在途的正常写入登记存在时，runtime 不碰这个工作树。 */
const INDEPENDENT_BACKUP_ROUTE_CONTROL_DIRECTORY_NAME = "rvf-independent-backup-route";

export interface HeldBaseRefLock {
	lockDirectoryPath: string;
	ownerToken: string;
	release(): Promise<void>;
}

export type BaseRefLockAttempt =
	| { acquired: true; lock: HeldBaseRefLock }
	| { acquired: false; lockDirectoryPath: string; currentOwnerToken: string | null };

async function resolveAbsoluteGitPath(repoPath: string, args: string[]): Promise<string> {
	const result = await runGit(repoPath, ["rev-parse", ...args]);
	if (!result.ok || !result.stdout) {
		throw new Error(result.error ?? `git rev-parse ${args.join(" ")} 没有输出`);
	}
	return isAbsolute(result.stdout) ? result.stdout : resolve(repoPath, result.stdout);
}

export async function resolveBaseRefLockDirectoryPath(repoPath: string, baseRef: string): Promise<string> {
	const commonDirectory = await resolveAbsoluteGitPath(repoPath, ["--git-common-dir"]);
	return join(commonDirectory, LOCK_ROOT_DIRECTORY_NAME, "refs", "heads", `${baseRef}.lock`);
}

async function readOwnerToken(lockDirectoryPath: string): Promise<string | null> {
	try {
		const firstLine = (await readFile(join(lockDirectoryPath, "owner-token"), "utf8")).split("\n")[0]?.trim();
		return firstLine ? firstLine : null;
	} catch {
		return null;
	}
}

async function removeLockDirectory(lockDirectoryPath: string): Promise<void> {
	await Promise.all(LOCK_METADATA_FILE_NAMES.map((name) => rm(join(lockDirectoryPath, name), { force: true })));
	await rmdir(lockDirectoryPath);
}

/** 非阻塞尝试拿锁；`ownerLabel` 进入 owner token，便于人工辨认是 runtime 的哪项后台作业。 */
export async function tryAcquireBaseRefLock(input: {
	repoPath: string;
	baseRef: string;
	ownerLabel: string;
}): Promise<BaseRefLockAttempt> {
	const lockDirectoryPath = await resolveBaseRefLockDirectoryPath(input.repoPath, input.baseRef);
	await mkdir(dirname(lockDirectoryPath), { recursive: true });
	try {
		await mkdir(lockDirectoryPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			return { acquired: false, lockDirectoryPath, currentOwnerToken: await readOwnerToken(lockDirectoryPath) };
		}
		throw error;
	}
	const ownerToken = `kanban-runtime:${input.ownerLabel}:${process.pid}:${randomUUID()}`;
	try {
		const repositoryRoot = await resolveAbsoluteGitPath(input.repoPath, ["--show-toplevel"]);
		await writeFile(join(lockDirectoryPath, "owner-token"), `${ownerToken}\n`);
		await writeFile(join(lockDirectoryPath, "owner-pid"), `${process.pid}\n`);
		await writeFile(
			join(lockDirectoryPath, "acquired-at-utc"),
			`${new Date().toISOString().replace(/\.\d+Z$/u, "Z")}\n`,
		);
		await writeFile(join(lockDirectoryPath, "repository-root"), `${repositoryRoot}\n`);
		await writeFile(join(lockDirectoryPath, "base-ref"), `refs/heads/${input.baseRef}\n`);
	} catch (error) {
		await removeLockDirectory(lockDirectoryPath).catch(() => undefined);
		throw error;
	}
	let released = false;
	return {
		acquired: true,
		lock: {
			lockDirectoryPath,
			ownerToken,
			release: async () => {
				if (released) return;
				released = true;
				// 只释放自己持有的锁：owner token 不一致（被人工清理后别人重新拿到）时什么都不做。
				if ((await readOwnerToken(lockDirectoryPath)) !== ownerToken) return;
				await removeLockDirectory(lockDirectoryPath);
			},
		},
	};
}

/**
 * skill 的独立备用路线已接管，或有在途的正常写入登记时返回原因；runtime 据此跳过，不与之交错写入。
 * 读不到控制目录（从未用过备用路线）视为没有占用。
 */
export async function describeIndependentBackupRouteOccupancy(worktreePath: string): Promise<string | null> {
	const gitDirectory = await resolveAbsoluteGitPath(worktreePath, ["--absolute-git-dir"]);
	const controlDirectory = join(gitDirectory, INDEPENDENT_BACKUP_ROUTE_CONTROL_DIRECTORY_NAME);
	const activeOwnerExists = await stat(join(controlDirectory, "active-owner")).then(
		() => true,
		() => false,
	);
	if (activeOwnerExists) return "base-branch-sync 独立备用路线已接管该工作树";
	const reservations = await readdir(join(controlDirectory, "normal-mutations")).catch(() => [] as string[]);
	if (reservations.some((name) => name.endsWith(".json"))) {
		return "base-branch-sync 有在途或待对账的正常写入登记";
	}
	return null;
}
