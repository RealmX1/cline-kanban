import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MAX_AGENT_NATIVE_PLAN_ENTRIES, type RuntimeAgentNativePlanEntry } from "../core/api-contract";

const nativeTaskSchema = z.object({
	id: z.union([z.string(), z.number()]).optional(),
	subject: z.string(),
	activeForm: z.string().optional(),
	status: z.enum(["pending", "in_progress", "completed", "deleted"]),
});

// 仅在 Claude Task 工具完成事件按需读取当前原生会话默认清单完整条目（≤50 条，不轮询）。
export async function readClaudeNativeTaskListFullSnapshot(input: {
	nativeConversationSessionId: string;
	reportedTaskListId: string | null;
	userPromptDeliveredAt?: number;
	claudeTasksDirectory?: string;
}): Promise<{ entries: RuntimeAgentNativePlanEntry[]; updatedAt: number } | null> {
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
		// 把已删除任务文件的 mtime 也计入最新修改时间：删除最后一条任务后仍能返回空列表覆写清空旧快照。
		const latestUpdatedAt = tasks.reduce((max, task) => Math.max(max, task.updatedAt), 0);
		if (latestUpdatedAt <= (input.userPromptDeliveredAt ?? -1)) return null;
		const visibleTasks = tasks.filter((task) => task.status !== "deleted");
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
		return { entries, updatedAt: latestUpdatedAt };
	} catch {
		return null;
	}
}
