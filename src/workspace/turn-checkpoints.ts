import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RuntimeTaskTurnCheckpoint } from "../core/api-contract";
import { createGitProcessEnv } from "../core/git-process-env";
import { getGitStdout, type RunGitOptions } from "./git-utils";

const CHECKPOINT_AUTHOR_NAME = "kanban-checkpoint";
const CHECKPOINT_AUTHOR_EMAIL = "kanban-checkpoint@local";

// 每任务 turn checkpoint ref 上限（姊妹蓝图 §1.4）：任务存续期全量保留 turn ref，超限时从最老
// turn 滚动删除；被滚掉的更早 turn 锚点由投影层 turnCheckpointAlignmentConfidence=unaligned 如实
// 降级覆盖，不在这里做标记。任务删除 / trash 清空时由 deleteAllTaskTurnCheckpointRefs 按前缀批删。
export const MAX_TASK_TURN_CHECKPOINT_REFS = 200;

function runGit(cwd: string, args: string[], options: RunGitOptions = {}) {
	return getGitStdout(args, cwd, options);
}

async function tryRunGit(cwd: string, args: string[], options: RunGitOptions = {}): Promise<string | null> {
	try {
		return await getGitStdout(args, cwd, options);
	} catch {
		return null;
	}
}

// ref 里的 taskId 是会话 ID（主会话的旧 ID 等于卡 ID；侧会话、交接后的主会话是各自的会话 ID）。
export const TASK_TURN_CHECKPOINT_REF_ROOT = "refs/kanban/checkpoints/";

function encodeRefSegment(value: string): string {
	return Buffer.from(value, "utf8").toString("base64url");
}

function buildCheckpointRef(taskId: string, turn: number): string {
	return `${TASK_TURN_CHECKPOINT_REF_ROOT}${encodeRefSegment(taskId)}/turn/${turn}`;
}

export function buildTaskTurnCheckpointRefName(taskId: string, turn: number): string {
	return buildCheckpointRef(taskId, turn);
}

// 某个会话全部 checkpoint ref 的共同前缀（以 / 结尾）。
export function buildTaskTurnCheckpointRefPrefix(taskId: string): string {
	return `${TASK_TURN_CHECKPOINT_REF_ROOT}${encodeRefSegment(taskId)}/turn/`;
}

// 解析 `refs/kanban/checkpoints/<base64url(会话 ID)>/turn/<n>`；不是这个形状、编码不规范或轮次不是正整数时返回 null。
// 跨实例认领时 ref 名来自对端，按不可信输入处理：要求编码段能原样往返，免得两种写法指到同一个会话。
export function parseTaskTurnCheckpointRefName(refName: string): { taskId: string; turn: number } | null {
	const match = /^refs\/kanban\/checkpoints\/([A-Za-z0-9_-]+)\/turn\/([1-9][0-9]{0,8})$/u.exec(refName);
	if (!match?.[1] || !match[2]) return null;
	const taskId = Buffer.from(match[1], "base64url").toString("utf8");
	if (!taskId || encodeRefSegment(taskId) !== match[1]) return null;
	return { taskId, turn: Number.parseInt(match[2], 10) };
}

async function createWorkingTreeCheckpointCommit(repoRoot: string, turn: number, taskId: string): Promise<string> {
	const tempDir = await mkdtemp(join(tmpdir(), "kanban-checkpoint-"));
	const tempIndexPath = join(tempDir, "index");

	const gitEnv: NodeJS.ProcessEnv = {
		...createGitProcessEnv(),
		GIT_INDEX_FILE: tempIndexPath,
		GIT_AUTHOR_NAME: CHECKPOINT_AUTHOR_NAME,
		GIT_AUTHOR_EMAIL: CHECKPOINT_AUTHOR_EMAIL,
		GIT_COMMITTER_NAME: CHECKPOINT_AUTHOR_NAME,
		GIT_COMMITTER_EMAIL: CHECKPOINT_AUTHOR_EMAIL,
	};

	try {
		const headCommit = await tryRunGit(repoRoot, ["rev-parse", "--verify", "HEAD"], {
			env: gitEnv,
		});
		if (headCommit) {
			await runGit(repoRoot, ["read-tree", headCommit], { env: gitEnv });
		} else {
			await runGit(repoRoot, ["read-tree", "--empty"], { env: gitEnv });
		}

		await runGit(repoRoot, ["add", "-A", "--", "."], { env: gitEnv });
		const treeOid = await runGit(repoRoot, ["write-tree"], { env: gitEnv });

		const commitMessage = `kanban checkpoint task:${taskId} turn:${turn}`;
		const commitArgs = ["commit-tree", treeOid, "-m", commitMessage];
		if (headCommit) {
			commitArgs.push("-p", headCommit);
		}

		return await runGit(repoRoot, commitArgs, {
			env: gitEnv,
		});
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

export async function captureTaskTurnCheckpoint(input: {
	cwd: string;
	taskId: string;
	turn: number;
	// 每任务 ref 上限，默认 MAX_TASK_TURN_CHECKPOINT_REFS；测试注入小值，避免真造 200+ ref。
	maxTaskTurnCheckpointRefs?: number;
}): Promise<RuntimeTaskTurnCheckpoint> {
	const repoRoot = await runGit(input.cwd, ["rev-parse", "--show-toplevel"]);
	// 轮次号在会话的整个存续期单调递增，已有的 ref 永不覆盖：调用方按摘要上的 latestTurnCheckpoint 算下一轮，而每次启动
	// 进程都会清空它，按它算会从 1 重来、逐个盖掉同一会话之前（含随跨实例认领迁来）的轮次。续接的对话里轮次序号本来
	// 就接着之前的，所以接着现存最大轮次编号也让 checkpoint 与对话轮次对得上。
	const existingRefs = await listTaskTurnCheckpointRefsAtRepoRoot(repoRoot, input.taskId);
	const turn = Math.max(input.turn, (existingRefs.at(-1)?.turn ?? 0) + 1);
	const commit = await createWorkingTreeCheckpointCommit(repoRoot, turn, input.taskId);
	const ref = buildCheckpointRef(input.taskId, turn);
	await runGit(repoRoot, ["update-ref", ref, commit]);
	await pruneTaskTurnCheckpointRefsToCap(
		repoRoot,
		input.taskId,
		input.maxTaskTurnCheckpointRefs ?? MAX_TASK_TURN_CHECKPOINT_REFS,
	);
	return {
		turn,
		ref,
		commit,
		createdAt: Date.now(),
	};
}

// 上限修剪：落定新 ref 后枚举该任务全部 turn ref，超限就从最老 turn 滚动删到不超上限。
// best-effort——修剪失败不拖累已落定的 checkpoint（ref 只是多留几个，任务删除时仍会批删）。
async function pruneTaskTurnCheckpointRefsToCap(repoRoot: string, taskId: string, maxRefs: number): Promise<void> {
	try {
		const entries = await listTaskTurnCheckpointRefsAtRepoRoot(repoRoot, taskId);
		// entries 按 turn 升序；slice 上界必须钳到非负，负数会让 slice 从尾部反向截取。
		for (const entry of entries.slice(0, Math.max(0, entries.length - maxRefs))) {
			await tryRunGit(repoRoot, ["update-ref", "-d", entry.ref]);
		}
	} catch {
		// 上限修剪只是 housekeeping，绝不反过来炸掉捕获。
	}
}

export interface TaskTurnCheckpointRefEntry {
	turn: number;
	ref: string;
	commit: string;
}

// 枚举该任务现存的全部 turn checkpoint ref（git for-each-ref；refs/kanban/* 是 worktree 间共享的
// ref 命名空间，从 workspace 主仓枚举即可看到任务 worktree 里捕获的 checkpoint）。
// 保留策略（姊妹蓝图 §1.4）：任务存续期全量保留，仅受 MAX_TASK_TURN_CHECKPOINT_REFS 上限滚动修剪；
// 更早 turn 被滚掉 / 从未捕获时锚点解析不到——投影层以 turnCheckpointAlignmentConfidence 如实降级；
// 任务删除 / trash 清空时由 deleteAllTaskTurnCheckpointRefs 按前缀批删。
export async function listTaskTurnCheckpointRefs(input: {
	cwd: string;
	taskId: string;
}): Promise<TaskTurnCheckpointRefEntry[]> {
	const repoRoot = await runGit(input.cwd, ["rev-parse", "--show-toplevel"]);
	return await listTaskTurnCheckpointRefsAtRepoRoot(repoRoot, input.taskId);
}

// 按前缀批删该任务的全部 turn checkpoint ref。只挂「任务资产被永久抹除」的路径（CLI task delete、
// 浏览器整板保存的差集清理）；仅移入回收站（可恢复）不调它。cwd 不在 git 仓内时会抛——调用方
// 都是「删除已成之后的收尾」，自行 catch（失败只是残留几个无人认领的 ref）。
export async function deleteAllTaskTurnCheckpointRefs(input: { cwd: string; taskId: string }): Promise<void> {
	const repoRoot = await runGit(input.cwd, ["rev-parse", "--show-toplevel"]);
	const entries = await listTaskTurnCheckpointRefsAtRepoRoot(repoRoot, input.taskId);
	for (const entry of entries) {
		await tryRunGit(repoRoot, ["update-ref", "-d", entry.ref]);
	}
}

async function listTaskTurnCheckpointRefsAtRepoRoot(
	repoRoot: string,
	taskId: string,
): Promise<TaskTurnCheckpointRefEntry[]> {
	const prefix = `refs/kanban/checkpoints/${encodeRefSegment(taskId)}/turn/`;
	const output = await tryRunGit(repoRoot, ["for-each-ref", "--format=%(refname)%00%(objectname)", prefix]);
	if (!output) {
		return [];
	}
	const entries: TaskTurnCheckpointRefEntry[] = [];
	for (const line of output.split("\n")) {
		if (!line) {
			continue;
		}
		const [ref, commit] = line.split("\0");
		if (!ref || !commit || !ref.startsWith(prefix)) {
			continue;
		}
		const turnText = ref.slice(prefix.length);
		const turn = Number.parseInt(turnText, 10);
		// 严格解析：拒绝非纯数字后缀（防意外匹配到未来嵌套路径）。
		if (!Number.isSafeInteger(turn) || turn <= 0 || String(turn) !== turnText) {
			continue;
		}
		entries.push({ turn, ref, commit });
	}
	entries.sort((left, right) => left.turn - right.turn);
	return entries;
}
