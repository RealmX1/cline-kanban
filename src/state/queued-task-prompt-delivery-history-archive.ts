// Queue 投递记录的长期留存：热文件（queued-task-prompt-deliveries.json）只放工作集——非终态条目与近期终态条目，
// dispatcher 与投影的读写成本因此不随历史增长；条目一旦离开热文件（保留期满、超出上限、被 Dismiss、随任务整条
// 丢弃），就在同一把队列锁内追加进按任务划分的只追加历史，而不是删除。
//
// 写入顺序是「先归档、再写热文件」：两步之间崩溃最多在归档里留下一条重复，读取时按 queueEntryId 去重
// （以最后一条为准）；反过来则可能丢记录。本模块不自动删除归档——全局留存策略见任务 9f9fb 的盘点。
//
// 归档条目照原样保存（含正文），与热文件同一隐私边界；不对来访实例开放（procedure 不进对端入口清单）。
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type QueuedTaskPromptDeliveryEntry, queuedTaskPromptDeliveryEntrySchema } from "../core/api-contract";
import { getWorkspaceDirectoryPath } from "./workspace-state";

const QUEUED_TASK_PROMPT_DELIVERY_HISTORY_DIRECTORY_NAME = "queued-task-prompt-delivery-history";
const QUEUED_TASK_PROMPT_DELIVERY_HISTORY_RECORD_SCHEMA_VERSION = 1;

export const queuedTaskPromptDeliveryHistoryArchiveReasonSchema = z.enum([
	"retention_window_elapsed",
	"capacity_overflow",
	"dismissed",
	"discarded_with_task",
]);
export type QueuedTaskPromptDeliveryHistoryArchiveReason = z.infer<
	typeof queuedTaskPromptDeliveryHistoryArchiveReasonSchema
>;

const queuedTaskPromptDeliveryHistoryRecordSchema = z.object({
	schemaVersion: z.literal(QUEUED_TASK_PROMPT_DELIVERY_HISTORY_RECORD_SCHEMA_VERSION),
	archivedAt: z.number(),
	archiveReason: queuedTaskPromptDeliveryHistoryArchiveReasonSchema,
	entry: queuedTaskPromptDeliveryEntrySchema,
});
export type QueuedTaskPromptDeliveryHistoryRecord = z.infer<typeof queuedTaskPromptDeliveryHistoryRecordSchema>;

// taskId 来自会话身份，可能含任意字符；编码后作为单个文件名，绝不拼成多级路径。
export function getQueuedTaskPromptDeliveryHistoryArchivePath(workspaceId: string, taskId: string): string {
	return join(
		getWorkspaceDirectoryPath(workspaceId),
		QUEUED_TASK_PROMPT_DELIVERY_HISTORY_DIRECTORY_NAME,
		`${encodeURIComponent(taskId)}.jsonl`,
	);
}

// 调用方持有队列文件锁。逐任务追加并落盘（datasync）；抛错时调用方不得写热文件，条目留在热文件里下次再归档。
export async function appendQueuedTaskPromptDeliveryHistoryRecords(
	workspaceId: string,
	records: readonly QueuedTaskPromptDeliveryHistoryRecord[],
): Promise<void> {
	if (records.length === 0) return;
	const recordsByTaskId = new Map<string, QueuedTaskPromptDeliveryHistoryRecord[]>();
	for (const record of records) {
		const forTask = recordsByTaskId.get(record.entry.taskId) ?? [];
		forTask.push(record);
		recordsByTaskId.set(record.entry.taskId, forTask);
	}
	await mkdir(join(getWorkspaceDirectoryPath(workspaceId), QUEUED_TASK_PROMPT_DELIVERY_HISTORY_DIRECTORY_NAME), {
		recursive: true,
	});
	for (const [taskId, forTask] of recordsByTaskId) {
		const handle = await open(getQueuedTaskPromptDeliveryHistoryArchivePath(workspaceId, taskId), "a+", 0o600);
		try {
			// 上次追加若在半行处中断（崩溃、磁盘满），先补一个换行，不让新记录粘在坏行尾部一起被跳过。
			const { size } = await handle.stat();
			let previousTailIsIncompleteLine = false;
			if (size > 0) {
				const lastByte = Buffer.alloc(1);
				await handle.read(lastByte, 0, 1, size - 1);
				previousTailIsIncompleteLine = lastByte[0] !== 0x0a;
			}
			await handle.writeFile(
				`${previousTailIsIncompleteLine ? "\n" : ""}${forTask.map((record) => `${JSON.stringify(record)}\n`).join("")}`,
				"utf8",
			);
			await handle.datasync();
		} finally {
			await handle.close();
		}
	}
}

// 判定一条离开热文件的条目为什么离开。纯函数，与热文件的裁剪规则同口径。
export function resolveQueuedTaskPromptDeliveryHistoryArchiveReason(input: {
	entry: QueuedTaskPromptDeliveryEntry;
	entryIsTerminal: boolean;
	writeDiscriminator: string;
	nowEpochMs: number;
	settledEntryRetentionMs: number;
}): QueuedTaskPromptDeliveryHistoryArchiveReason {
	if (!input.entryIsTerminal) return "discarded_with_task";
	if (input.nowEpochMs - (input.entry.settledAt ?? input.entry.enqueuedAt) >= input.settledEntryRetentionMs)
		return "retention_window_elapsed";
	if (input.writeDiscriminator === "dismiss_settled_queued_prompt_delivery") return "dismissed";
	return "capacity_overflow";
}

export interface QueuedTaskPromptDeliveryHistoryPage {
	records: QueuedTaskPromptDeliveryHistoryRecord[];
	// 下一页从这条之前继续（按落定时间新到旧）；null = 没有更早的记录。
	nextCursor: { beforeSettledAt: number; beforeQueueEntryId: string } | null;
}

function compareNewestFirst(left: QueuedTaskPromptDeliveryHistoryRecord, right: QueuedTaskPromptDeliveryHistoryRecord) {
	const leftAt = left.entry.settledAt ?? left.entry.enqueuedAt;
	const rightAt = right.entry.settledAt ?? right.entry.enqueuedAt;
	return rightAt - leftAt || (right.entry.queueEntryId < left.entry.queueEntryId ? -1 : 1);
}

// 按投递标识找一条归档记录，供登记时去重；同一标识以最后一次归档为准。
export async function findQueuedTaskPromptDeliveryHistoryRecord(
	workspaceId: string,
	taskId: string,
	queueEntryId: string,
): Promise<QueuedTaskPromptDeliveryHistoryRecord | null> {
	let raw: string;
	try {
		raw = await readFile(getQueuedTaskPromptDeliveryHistoryArchivePath(workspaceId, taskId), "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
	const serializedQueueEntryId = JSON.stringify(queueEntryId);
	// 先按文字筛行再解析：归档含全文，逐行解析整份历史太贵。
	for (const line of raw.split("\n").reverse()) {
		if (!line.includes(serializedQueueEntryId)) continue;
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(line);
		} catch {
			continue;
		}
		const parsed = queuedTaskPromptDeliveryHistoryRecordSchema.safeParse(parsedJson);
		if (parsed.success && parsed.data.entry.queueEntryId === queueEntryId) return parsed.data;
	}
	return null;
}

// 读一个任务的归档，新到旧分页。坏行跳过（不让一行损坏挡住整段历史）；同一 queueEntryId 以最后一次归档为准。
export async function readQueuedTaskPromptDeliveryHistoryPage(input: {
	workspaceId: string;
	taskId: string;
	limit: number;
	// 首发核验只需本代记录，避免反序列化整张卡的消息正文。
	targetRuntimeSessionIncarnationId?: string;
	cursor?: { beforeSettledAt: number; beforeQueueEntryId: string } | null;
}): Promise<QueuedTaskPromptDeliveryHistoryPage> {
	let raw: string;
	try {
		raw = await readFile(getQueuedTaskPromptDeliveryHistoryArchivePath(input.workspaceId, input.taskId), "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
			return { records: [], nextCursor: null };
		throw error;
	}
	const latestByQueueEntryId = new Map<string, QueuedTaskPromptDeliveryHistoryRecord>();
	const generation = input.targetRuntimeSessionIncarnationId;
	for (const line of raw.split("\n")) {
		if (!line.trim() || (generation && !line.includes(JSON.stringify(generation)))) continue;
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(line);
		} catch {
			continue;
		}
		const parsed = queuedTaskPromptDeliveryHistoryRecordSchema.safeParse(parsedJson);
		if (
			parsed.success &&
			(!generation || parsed.data.entry.managedDelivery?.targetRuntimeSessionIncarnationId === generation)
		)
			latestByQueueEntryId.set(parsed.data.entry.queueEntryId, parsed.data);
	}
	const cursor = input.cursor ?? null;
	const ordered = [...latestByQueueEntryId.values()].sort(compareNewestFirst).filter((record) => {
		if (!cursor) return true;
		const settledAt = record.entry.settledAt ?? record.entry.enqueuedAt;
		return (
			settledAt < cursor.beforeSettledAt ||
			(settledAt === cursor.beforeSettledAt && record.entry.queueEntryId < cursor.beforeQueueEntryId)
		);
	});
	const records = ordered.slice(0, input.limit);
	const last = records.at(-1);
	return {
		records,
		nextCursor:
			ordered.length > records.length && last
				? {
						beforeSettledAt: last.entry.settledAt ?? last.entry.enqueuedAt,
						beforeQueueEntryId: last.entry.queueEntryId,
					}
				: null,
	};
}
