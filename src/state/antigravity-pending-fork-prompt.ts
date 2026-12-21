import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { getWorkspaceDirectoryPath, getWorkspacesRootPath } from "./workspace-state";

// 完整首发可能包含启动时注入的上下文，不随会话摘要广播。只留给复刻出的原生子会话。
const forkPromptSchema = z.object({
	conversationId: z.string().min(1),
	purpose: z.literal("fork"),
	promptText: z.string().min(1),
	startInPlanMode: z.boolean(),
});

export interface PendingAntigravityForkPrompt {
	prompt: z.infer<typeof forkPromptSchema>;
	filePath: string | null;
}

const savedHint = "首条消息尚未投递。手动续接原来的子会话时会尝试发送，请确认投递情况后再决定是否补发。";
const memoryOnlyHint = "首条消息尚未投递，保存失败。请在看板重启前手动续接原来的子会话，否则待发消息会丢失。";
const legacyHint =
	"首条消息尚未投递。手动续接原来的子会话时会尝试发送内存中的待发消息，请确认投递情况后再决定是否补发。";
export const ANTIGRAVITY_FORK_PROMPT_MISSING_HINT =
	"首条消息此前尚未投递，未能恢复待发原文。请核对原来的子会话，如未收到请手动补发。";

export function pendingForkPromptHint(pending: PendingAntigravityForkPrompt): string {
	return pending.filePath ? savedHint : memoryOnlyHint;
}

function taskDirectory(workspaceId: string, taskId: string): string | null {
	const workspace = resolve(getWorkspaceDirectoryPath(workspaceId));
	if (dirname(workspace) !== resolve(getWorkspacesRootPath())) return null;
	return join(workspace, "antigravity-pending-fork-prompts", createHash("sha256").update(taskId).digest("hex"));
}

// 工作区合并会拒绝未知目录。只移除空目录，仍有待发原文时保留并阻止误删。
function removeEmptyDirectory(path: string) {
	try {
		rmdirSync(path);
	} catch {
		// 仍有其他会话、目录已不存在或暂不可写。
	}
}

export async function discardAntigravityForkPromptsForDeletedTasks(workspaceId: string, taskIds: readonly string[]) {
	for (const taskId of taskIds) {
		// 永久删卡后尽力清理，不能把已完成的删除报成失败。
		const directory = taskDirectory(workspaceId, taskId);
		if (directory) {
			await rm(directory, { recursive: true, force: true }).catch(() => {});
			removeEmptyDirectory(dirname(directory));
		}
	}
}

// 盘上的摘要可能还停在自动重启前一代。按会话和子 ID 寻址，不依赖进程代次或告警文案。
function promptPath(workspaceId: string, summary: RuntimeTaskSessionSummary, conversationId: string): string | null {
	const owner = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
	const directory = taskDirectory(workspaceId, owner);
	if (!directory) return null;
	const key = createHash("sha256")
		.update(JSON.stringify([summary.taskId, conversationId]))
		.digest("hex");
	return join(directory, `${key}.json`);
}

export function retainAntigravityForkPrompt(
	workspaceId: string | undefined,
	summary: RuntimeTaskSessionSummary,
	prompt: PendingAntigravityForkPrompt["prompt"],
): PendingAntigravityForkPrompt {
	const filePath = workspaceId && promptPath(workspaceId, summary, prompt.conversationId);
	if (!filePath) return { prompt, filePath: null };
	const temporary = `${filePath}.${randomUUID()}.tmp`;
	// 退出回调与下一次启动之间不能留异步写入窗口。
	try {
		mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
		writeFileSync(temporary, JSON.stringify(prompt), { flag: "wx", mode: 0o600, flush: true });
		renameSync(temporary, filePath);
		return { prompt, filePath };
	} catch {
		try {
			rmSync(temporary, { force: true });
		} catch {
			// 保留内存中的首发，不能让清理失败打断 PTY 退出。
		}
		removeEmptyDirectory(dirname(filePath));
		removeEmptyDirectory(dirname(dirname(filePath)));
		return { prompt, filePath: null };
	}
}

export function restoreAntigravityForkPrompt(workspaceId: string | undefined, summary: RuntimeTaskSessionSummary) {
	if (summary.agentId !== "antigravity") return;
	const identity = summary.agentNativeConversationSessionIdentity;
	let pending: PendingAntigravityForkPrompt | undefined;
	const filePath =
		workspaceId && identity?.sourceAgentId === "antigravity"
			? promptPath(workspaceId, summary, identity.nativeSessionId)
			: null;
	if (filePath && existsSync(filePath)) {
		try {
			const prompt = forkPromptSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
			if (prompt.conversationId === identity?.nativeSessionId) pending = { prompt, filePath };
		} catch {
			// 损坏的单条记录不能阻止工作区加载。
		}
	}
	const warning = summary.warningMessage ?? "";
	const oldHint = [legacyHint, memoryOnlyHint, savedHint, ANTIGRAVITY_FORK_PROMPT_MISSING_HINT].find((hint) =>
		warning.endsWith(hint),
	);
	// 不能仅凭一份坏文件反复提示正常续接过的会话。
	if (!pending && !oldHint) return;
	const hint = pending ? savedHint : ANTIGRAVITY_FORK_PROMPT_MISSING_HINT;
	return { pending, hint, warningMessage: (oldHint ? warning.slice(0, -oldHint.length) : warning) + hint };
}

// 仅成功装载新一代时消费。准备失败或启动取消仍然可重试；两个运行时读到同一记录也只有一个能取走。
export function consumeAntigravityForkPrompt(pending: PendingAntigravityForkPrompt): boolean {
	if (!pending.filePath) return true;
	try {
		unlinkSync(pending.filePath);
		removeEmptyDirectory(dirname(pending.filePath));
		removeEmptyDirectory(dirname(dirname(pending.filePath)));
		return true;
	} catch {
		return false;
	}
}
