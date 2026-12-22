import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { getDispatchedWorkMonitoringDirectory } from "../dispatched-work-monitoring/monitoring-store";
import { pendingItemSchema } from "../dispatched-work-monitoring/pending-item";
import type { DependentTask } from "../user-intent-records/task-decision-dependencies";
import { type Observation, readLargeEvidenceLine } from "./trial-evidence-native";

/** 同一事项可能已关闭甚至离开当前投影。按监控自己的追加档案读取，禁止重放历史通知。 */
export async function readAlertHistory(
	target: DependentTask & { instanceId: string; activatedAt: number },
	offsets: Record<string, number>,
	observe: (event: Observation) => void,
) {
	const root = join(getDispatchedWorkMonitoringDirectory(), "pending-item-events");
	const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const first = new Date(target.activatedAt).toISOString().slice(0, 7);
	const months = names.filter((name) => /^\d{4}-\d{2}\.jsonl$/u.test(name) && name >= first).sort();
	if (Object.keys(offsets).some((name) => !months.includes(name))) throw new Error("监控档案缺页");
	for (const month of months) {
		const file = await open(join(root, month), "r");
		try {
			const size = (await file.stat()).size;
			const offset = offsets[month] ?? 0;
			if (size < offset) throw new Error("监控档案截断");
			if (size === offset) continue;
			const block = Buffer.alloc(Math.min(4 * 1024 * 1024, size - offset));
			const { bytesRead } = await file.read(block, 0, block.length, offset);
			function record(line: string, large = false) {
				const event = JSON.parse(line);
				if (!Number.isSafeInteger(event.at) || !event.item) throw new Error("监控档案缺少来源");
				const item = large
					? pendingItemSchema.pick({ id: true, subject: true, lastOccurrenceKey: true }).parse(event.item)
					: pendingItemSchema.parse(event.item);
				const subject = item.subject;
				if (
					event.at >= target.activatedAt &&
					subject.instanceId === target.instanceId &&
					subject.workspaceId === target.workspaceId &&
					subject.taskId === target.taskId &&
					subject.taskCreatedAt === target.taskCreatedAt &&
					["reported", "reopened", "closed"].includes(event.type)
				) {
					if (event.itemId !== item.id || event.at > Date.now()) throw new Error("监控事项不符");
					observe({
						kind: "progress",
						label: event.type === "closed" ? "closed" : "alert",
						key: JSON.stringify([item.id, item.lastOccurrenceKey, event.type, event.at]),
						at: event.at,
					});
				}
			}
			let from = 0;
			while (from < bytesRead) {
				const to = block.indexOf(10, from);
				if (to < 0 || to >= bytesRead) break;
				record(block.subarray(from, to).toString("utf8"));
				from = to + 1;
				offsets[month] = offset + from;
			}
			if (!from && offset + bytesRead < size) {
				const large = await readLargeEvidenceLine(
					file,
					offset,
					size,
					/^(type|at|itemId|item\.(id|lastOccurrenceKey|subject(\..+)?))$/u,
				);
				record(large.line, true);
				offsets[month] = large.end;
				if (large.end < size) return false;
				continue;
			}
			if (from + offset < size) return false;
		} finally {
			await file.close();
		}
	}
	return true;
}
