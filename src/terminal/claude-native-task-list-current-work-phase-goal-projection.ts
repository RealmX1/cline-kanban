import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { projectUniqueNativeInProgressWorkPhaseGoal } from "../core/agent-current-work-phase-goal";
import { MAX_AGENT_NATIVE_PLAN_ENTRIES, type RuntimeAgentNativePlanEntry } from "../core/api-contract";

const nativeTaskSchema = z.object({
	id: z.union([z.string(), z.number()]).optional(),
	subject: z.string(),
	activeForm: z.string().optional(),
	status: z.enum(["pending", "in_progress", "completed", "deleted"]),
});

export interface ClaudeNativeTaskListProjection {
	goalText: string | null;
	updatedAt: number;
	entries: RuntimeAgentNativePlanEntry[];
}

// 仅精确匹配当前原生会话的默认清单；共享清单不猜归属。只在 Task 工具的完成事件读取，不轮询。
export async function readClaudeNativeTaskListProjection(input: {
	nativeConversationSessionId: string;
	reportedTaskListId: string | null;
	userPromptDeliveredAt?: number;
	claudeTasksDirectory?: string;
}): Promise<ClaudeNativeTaskListProjection | null> {
	if (
		input.reportedTaskListId !== input.nativeConversationSessionId ||
		!/^[A-Za-z0-9_-]{1,200}$/u.test(input.nativeConversationSessionId)
	)
		return null;
	try {
		const directory = join(
			input.claudeTasksDirectory ?? join(homedir(), ".claude", "tasks"),
			input.nativeConversationSessionId,
		);
		const names = (await readdir(directory))
			.filter((name) => /^\d+\.json$/u.test(name))
			.sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
		if (names.length > 1000) return null;
		const tasks = await Promise.all(
			names.map(async (name) => {
				const path = join(directory, name);
				const information = await stat(path);
				if (information.size > 128_000) throw new Error("原生 Task 记录过大");
				return {
					fileName: name,
					...nativeTaskSchema.parse(JSON.parse(await readFile(path, "utf8"))),
					updatedAt: information.mtimeMs,
				};
			}),
		);
		const visibleTasks = tasks.filter((task) => task.status !== "deleted");
		const latestUpdatedAt = visibleTasks.reduce((max, task) => Math.max(max, task.updatedAt), 0);
		if (latestUpdatedAt <= (input.userPromptDeliveredAt ?? -1)) return null;
		const goalText = projectUniqueNativeInProgressWorkPhaseGoal(visibleTasks);
		const entries: RuntimeAgentNativePlanEntry[] = visibleTasks
			.slice(0, MAX_AGENT_NATIVE_PLAN_ENTRIES)
			.map((task): RuntimeAgentNativePlanEntry => {
				const content =
					(task.status === "in_progress" ? task.activeForm?.trim() : undefined) || task.subject.trim();
				const status: RuntimeAgentNativePlanEntry["status"] = task.status === "deleted" ? "cancelled" : task.status;
				return {
					id: task.id !== undefined ? String(task.id).slice(0, 120) : task.fileName.replace(/\.json$/u, ""),
					content: content.replace(/\s+/gu, " ").slice(0, 200),
					status,
				};
			})
			.filter((entry) => entry.content.length > 0);
		return {
			goalText,
			updatedAt: latestUpdatedAt,
			entries,
		};
	} catch {
		return null;
	}
}

export async function readClaudeNativeTaskListCurrentWorkPhaseGoal(input: {
	nativeConversationSessionId: string;
	reportedTaskListId: string | null;
	userPromptDeliveredAt?: number;
	claudeTasksDirectory?: string;
}): Promise<{ goalText: string; updatedAt: number } | null> {
	const projection = await readClaudeNativeTaskListProjection(input);
	return projection?.goalText ? { goalText: projection.goalText, updatedAt: projection.updatedAt } : null;
}
