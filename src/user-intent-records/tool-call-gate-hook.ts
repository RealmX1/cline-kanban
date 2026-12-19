// agent 工具调用 hook 里的拦截入口。每次工具调用都会跑到这里，所以先做不读文件的判断：
// 不是工具调用前的事件、不是 Claude 或 Codex、没有卡号、命令不是要拦的那几种，都立刻返回。
// 这个文件会被打进轻量 hook 入口，只引用轻的东西：不引用看板的状态读写模块。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { isPlainRecord, resolveUserIntentRecordsRootDirectory } from "./records-storage";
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
 * 这张卡的建卡时间，用来排除「卡号被新卡重用」。建卡时间建卡后不变，所以直接读落盘的看板文件就够，
 * 不需要与会话文件对齐的一致读。读不到返回 null（调用方按出错处理：放行并记下来）。
 */
export async function readTaskCreatedAtFromPersistedBoard(
	workspaceId: string,
	taskId: string,
	resolveBoardFilePath: (workspaceId: string) => string = getPersistedBoardFilePathForGate,
): Promise<number | null> {
	// 别的设备上的项目带「实例~项目」形式的 ID，不能拼进本机路径。
	if (!workspaceId || /[~/\\]|^\.+$/u.test(workspaceId)) return null;
	const board: unknown = JSON.parse(await readFile(resolveBoardFilePath(workspaceId), "utf8"));
	if (!isPlainRecord(board) || !Array.isArray(board.columns)) return null;
	for (const column of board.columns) {
		if (!isPlainRecord(column) || !Array.isArray(column.cards)) continue;
		for (const card of column.cards)
			if (isPlainRecord(card) && card.id === taskId)
				return typeof card.createdAt === "number" ? card.createdAt : null;
	}
	return null;
}

function readHookEventName(payload: Record<string, unknown>, optionHookEventName: string | undefined): string {
	const fromPayload = [payload.hook_event_name, payload.hookEventName, payload.hookName].find(
		(value): value is string => typeof value === "string",
	);
	return (optionHookEventName ?? fromPayload ?? "").trim().toLowerCase();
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
 * 这里出的任何错都放行：hook 出错不能让 agent 的每条命令都跑不了。已登记依据的卡的出错会留在裁决记录里。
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

/** 公开交回在主线锁里做这次检查，不能让别的卡等：两秒内没查完就放行，并留下一条裁决记录。 */
const PUBLICATION_CHECK_TIME_LIMIT_MS = 2_000;

/**
 * 公开交回命令自己做的同一道检查。hook 只看得见 agent 直接敲的命令；
 * 经脚本或技能执行入口发起的交回不过 hook，要靠这里。
 * 返回拒绝的话（与 hook 给的是同一段），或 null 放行；任何出错都放行。
 */
export async function resolvePublicationRefusalForTask(input: {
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
				resolveTaskCreatedAt: () =>
					readTaskCreatedAtFromPersistedBoard(input.workspaceId, input.taskId, input.resolveBoardFilePath),
				now: input.now ?? (() => new Date()),
			},
			PUBLICATION_CHECK_TIME_LIMIT_MS,
		);
		return verdict.outcome === "blocked" ? verdict.message : null;
	} catch {
		return null;
	}
}
