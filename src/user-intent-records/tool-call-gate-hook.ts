// agent 工具调用 hook 里的拦截入口。每次工具调用都会跑到这里，所以先做不读文件的判断：
// 不是工具调用前的事件、不是 Claude 或 Codex、没有卡号、命令不是要拦的那几种，都立刻返回。
// 这个文件会被打进轻量 hook 入口，只引用轻的东西：不引用看板的状态读写模块。
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { isPlainRecord, readJsonFileIfPresent, resolveUserIntentRecordsRootDirectory } from "./records-storage";
import {
	evaluateToolCallGate,
	evaluateToolCallGateWithinTimeLimit,
	matchGatedCommand,
	readCommandFromToolInput,
} from "./tool-call-gate";

/** 只对这两种 agent 生效：它们的 hook 能在工具执行前拒绝一次调用（Claude Code 2.1.353、Codex CLI 0.174.0 上实测过）。 */
const AGENTS_WHOSE_HOOK_CAN_DENY: readonly string[] = ["claude", "codex"];

/**
 * 看板把每个项目的看板存成的那个文件。路径与 src/state/workspace-state.ts 的写法一致（有单测对着它核对）；
 * 在这里另写一遍是因为那个模块太重，不能进 hook 入口。
 */
export function getPersistedBoardFilePathForGate(workspaceId: string): string {
	return join(getRuntimeHomePath(), "workspaces", workspaceId, "board.json");
}

/**
 * 看板的快照日志文件名，与 board.json 在同一目录。与 src/state/workspace-state-snapshot-storage.ts 里的一致
 * （有单测对着它核对）；在这里另写一遍的原因同上：那个模块连着带锁的文件系统和 SQLite，不能进 hook 入口。
 */
export const WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME_FOR_GATE = "workspace-state-snapshot-commit.json";

/** 含已结束卡。只在没有提交来历时用 backlog 排除尚未开工的卡。 */
function findTaskInBoard(board: unknown, taskId: string) {
	if (!isPlainRecord(board) || !Array.isArray(board.columns)) return undefined;
	for (const column of board.columns) {
		if (!isPlainRecord(column) || !Array.isArray(column.cards)) continue;
		for (const card of column.cards)
			if (isPlainRecord(card) && card.id === taskId)
				return {
					createdAt: typeof card.createdAt === "number" ? card.createdAt : null,
					backlog: column.id === "backlog",
					inplace: card.worktreeMode === "inplace",
				};
	}
	return undefined;
}

/**
 * 这张卡的建卡时间，用来排除「卡号被新卡重用」。读不到返回 null 或抛错；这一步只在确认卡登记过依据之后才走到，
 * 调用方一律按「查不出来」拦住。
 *
 * board.json 是「已提交快照」的投影：看板先把新状态整份写进快照日志，再重放到 board.json，最后删掉日志
 * （见 docs/filesystem-kernel-write-locks-and-workspace-state-snapshot-commits.md）。所以日志在的时候以日志里的
 * 看板正文为准——卡刚建好、投影还没完成时 board.json 里没有它；卡号刚被新卡重用时 board.json 里还是旧卡。
 * 日志不在，说明此前提交的状态都已经重放完，读 board.json 就够。建卡时间建卡后不变，不需要与会话文件对齐的一致读。
 * 这里只读、不替看板补做重放。
 */
export async function readGateTask(
	workspaceId: string,
	taskId: string,
	resolveBoardFilePath: (workspaceId: string) => string = getPersistedBoardFilePathForGate,
) {
	// 别的设备上的项目带「实例~项目」形式的 ID，不能拼进本机路径。
	if (!workspaceId || /[~/\\]|^\.+$/u.test(workspaceId)) return null;
	const boardFilePath = resolveBoardFilePath(workspaceId);
	const snapshotCommitFilePath = join(dirname(boardFilePath), WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME_FOR_GATE);
	const commit = await readJsonFileIfPresent(snapshotCommitFilePath);
	if (commit !== null) {
		if (!isPlainRecord(commit) || commit.workspaceId !== workspaceId || typeof commit.boardJsonText !== "string")
			throw new Error("看板的快照日志读不懂，无法确认这张卡的建卡时间");
		return findTaskInBoard(JSON.parse(commit.boardJsonText) as unknown, taskId) ?? null;
	}
	const board: unknown = JSON.parse(await readFile(boardFilePath, "utf8"));
	return findTaskInBoard(board, taskId) ?? null;
}

export async function readTaskCreatedAtFromPersistedBoard(
	workspaceId: string,
	taskId: string,
	resolveBoardFilePath?: (workspaceId: string) => string,
) {
	return (await readGateTask(workspaceId, taskId, resolveBoardFilePath))?.createdAt ?? null;
}
function readHookEventName(payload: Record<string, unknown>, optionHookEventName: string | undefined): string {
	const fromPayload = [payload.hook_event_name, payload.hookEventName, payload.hookName].find(
		(value): value is string => typeof value === "string",
	);
	return (optionHookEventName ?? fromPayload ?? "").trim().toLowerCase();
}

export interface PublicationCandidate {
	path: string;
	base: string | null;
	candidate: string;
}

// 只取该工作树直接创建且在实际交付范围内的非空提交，排除吸收的主干、摘取、变基和切换。
async function includesCorrection(target: PublicationCandidate, since: number, now: number) {
	try {
		const git = async (...args: string[]) =>
			(
				await promisify(execFile)("git", args, {
					cwd: target.path,
					timeout: 1200,
					env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_NO_REPLACE_OBJECTS: "1" },
				})
			).stdout;
		const range = target.base ? `${target.base}..${target.candidate}` : target.candidate;
		const [history, commits] = await Promise.all([
			git("reflog", "show", "--date=unix", "--format=%H%x00%gD%x00%gs", "HEAD"),
			git(
				"log",
				"--no-merges",
				`--since-as-filter=@${Math.floor(since / 1000)}`,
				"--format=%H %at %ct %T %P",
				range,
			),
		]);
		const own = new Set<string>();
		for (const line of history.split("\n")) {
			const [sha, selector, action] = line.split("\0");
			const time = Number(/^HEAD@\{(\d+)\}$/u.exec(selector)?.[1]) * 1000;
			if (time > since && time <= now && /^(?:revert|commit(?: \(amend\))?):/u.test(action)) own.add(sha);
		}
		for (const line of commits.split("\n")) {
			const [sha, at, ct, tree, parent] = line.split(" ");
			if (!own.has(sha) || !parent || ![at, ct].every((t) => Number(t) * 1000 > since && Number(t) * 1000 <= now))
				continue;
			if ((await git("rev-parse", `${parent}^{tree}`)).trim() !== tree) return true;
		}
	} catch {
		return false;
	}
	return false;
}

export async function pushIncludesCorrection(
	command: string | readonly string[],
	cwd: unknown,
	taskId: string,
	since: number,
	now: number,
) {
	const text = typeof command === "string" ? command : command.join(" ");
	const ref = /^git +push +[a-zA-Z0-9_][\w.-]* +(HEAD|[0-9a-f]{40})(?::[\w./-]+)?$/u.exec(text.trim())?.[1];
	if (!ref || typeof cwd !== "string" || !/^[\w-]+$/u.test(taskId)) return false;
	const root = await realpath(join(dirname(getRuntimeHomePath()), "worktrees", taskId)).catch(() => null);
	const path = await realpath(cwd).catch(() => null);
	if (!path || dirname(path) !== root) return false;
	return includesCorrection({ path, base: null, candidate: ref }, since, now);
}

export interface ToolCallGateHookInput {
	stdinPayload: string;
	optionHookEventName: string | undefined;
	/** hook 命令行上的 `--source`。 */
	agent: string | undefined;
	environment: NodeJS.ProcessEnv;
	now?: () => Date;
	/** 测试里替换看板文件的位置。 */
	resolveBoardFilePath?: (workspaceId: string) => string;
}

/**
 * 要拒绝这次工具调用时，返回写到 hook 标准输出的 JSON；放行时返回 null。
 * hook 自己出的错（读不懂输入之类）都放行：hook 出错不能让 agent 的每条命令都跑不了。
 * 已确认登记过依据的卡查不出依据有没有变时不在此列：那由 evaluateToolCallGate 裁决为拦住，照常拒绝。
 */
export async function resolveToolCallGateHookDenialJson(input: ToolCallGateHookInput): Promise<string | null> {
	try {
		if (!input.agent || !AGENTS_WHOSE_HOOK_CAN_DENY.includes(input.agent)) return null;
		const taskId = input.environment.KANBAN_TASK_ID?.trim();
		if (!taskId) return null;
		const payload: unknown = JSON.parse(input.stdinPayload.trim() || "{}");
		if (!isPlainRecord(payload) || readHookEventName(payload, input.optionHookEventName) !== "pretooluse")
			return null;
		const command = readCommandFromToolInput(payload.tool_input ?? payload.toolInput);
		const commandKind = command ? matchGatedCommand(command) : null;
		if (!commandKind) return null;
		const workspaceId = input.environment.KANBAN_HOOK_WORKSPACE_ID?.trim() ?? "";
		const verdict = await evaluateToolCallGate({
			hasCorrection:
				commandKind === "push" && command
					? (since) =>
							pushIncludesCorrection(command, payload.cwd, taskId, since, input.now?.().getTime() ?? Date.now())
					: undefined,
			rootDirectory: resolveUserIntentRecordsRootDirectory(input.environment),
			taskId,
			commandKind,
			resolveTaskCreatedAt: () =>
				readTaskCreatedAtFromPersistedBoard(workspaceId, taskId, input.resolveBoardFilePath),
			now: input.now ?? (() => new Date()),
		});
		if (verdict.outcome !== "blocked" || !verdict.message) return null;
		return JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: verdict.message,
			},
		});
	} catch {
		return null;
	}
}

/** 远端交回在主线锁里做这次检查，不能让别的卡等：两秒内没查完就拦截，并留下一条裁决记录。 */
const PUBLICATION_CHECK_TIME_LIMIT_MS = 2_000;

/**
 * 远端交回命令自己做的同一道检查。hook 只看得见 agent 直接敲的命令；
 * 经脚本或技能执行入口发起的交回不过 hook，要靠这里。
 * 返回拒绝的话（与 hook 给的是同一段），或 null 放行。超时拒绝；登记过依据但查不出依据有没有变的照常拒绝。
 */
export async function resolvePublicationRefusalForTask(input: {
	target?: PublicationCandidate;
	workspaceId: string;
	taskId: string;
	environment: NodeJS.ProcessEnv;
	now?: () => Date;
	resolveBoardFilePath?: (workspaceId: string) => string;
}): Promise<string | null> {
	try {
		const verdict = await evaluateToolCallGateWithinTimeLimit(
			{
				rootDirectory: resolveUserIntentRecordsRootDirectory(input.environment),
				taskId: input.taskId,
				commandKind: "publish",
				hasCorrection: (since) =>
					input.target
						? includesCorrection(input.target, since, input.now?.().getTime() ?? Date.now())
						: Promise.resolve(false),
				resolveTaskCreatedAt: () =>
					readTaskCreatedAtFromPersistedBoard(input.workspaceId, input.taskId, input.resolveBoardFilePath),
				now: input.now ?? (() => new Date()),
			},
			PUBLICATION_CHECK_TIME_LIMIT_MS,
		);
		return verdict.outcome === "blocked" ? verdict.message : null;
	} catch {
		return `卡 ${input.taskId} 交回前无法核对依据，请重试。`;
	}
}
