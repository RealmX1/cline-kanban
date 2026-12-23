// 待处理条目：巡检发现的、要让人看见的事。字段照「待处理条目」的约定；只追加，按归并键累计次数。
// 条目是程序可读的，给人看的文字由读取方生成。不带额度或用量数字。
import { randomInt } from "node:crypto";
import { z } from "zod";
import { appendRecordLines, type RecordsStorage, readRecordLines, recordsPaths } from "./records-storage";

export const PENDING_ITEM_CATEGORIES = ["告知", "要决定"] as const;
export const PENDING_ITEM_CONFIDENCES = ["确定", "多半", "拿不准"] as const;
export const PENDING_ITEM_STATES = ["未处理", "已临时处置", "已转成任务", "已关闭", "未知"] as const;
export const PENDING_ITEM_CLOSURE_BASES = ["问题消失了", "有人处理了", "判断为误报"] as const;

const subjectSchema = z.object({
	device: z.string(),
	workspaceId: z.string().nullable(),
	taskId: z.string().nullable(),
	sessionId: z.string().nullable(),
});

const observedRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("pending_item_observed"),
	itemId: z.string().regex(/^P-[0-9a-z]{4}$/u),
	/** 同一件事用同一个归并键；再次发生时累计次数，不新开条目。 */
	mergeKey: z.string().min(1),
	summary: z.string().min(1),
	category: z.enum(PENDING_ITEM_CATEGORIES),
	subject: subjectSchema,
	/** 哪条规则或哪次巡查发现的。 */
	source: z.string().min(1),
	/** 打开就是实物的位置：一条命令、一个文件、会话里的哪条消息。 */
	evidence: z.string().min(1),
	confidence: z.enum(PENDING_ITEM_CONFIDENCES),
	observedAt: z.string(),
	/** 最早迹象的时间；与发现时间的差就是晚发现了多久。查不到时为 null（读取方显示「未知」）。 */
	earliestSignAt: z.string().nullable(),
	mitigation: z.string().min(1),
	nextStep: z.string().min(1),
	state: z.enum(PENDING_ITEM_STATES),
	waitingOn: z.string().nullable(),
	/** 「要决定」的条目另带：那一个问题、推荐答案与理由、依据的引用。 */
	decisionRequest: z
		.object({ question: z.string(), recommendation: z.string(), basisReferences: z.array(z.string()) })
		.nullable(),
});
const closedRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("pending_item_closed"),
	itemId: z.string(),
	closedAt: z.string(),
	basis: z.enum(PENDING_ITEM_CLOSURE_BASES),
	note: z.string(),
});
export const pendingItemRecordSchema = z.discriminatedUnion("recordType", [observedRecordSchema, closedRecordSchema]);

export type PendingItemObservation = Omit<z.infer<typeof observedRecordSchema>, "v" | "recordType" | "itemId">;

export interface PendingItem extends PendingItemObservation {
	itemId: string;
	firstObservedAt: string;
	lastObservedAt: string;
	occurrenceCount: number;
	closure: { closedAt: string; basis: (typeof PENDING_ITEM_CLOSURE_BASES)[number]; note: string } | null;
}

export function projectPendingItems(records: readonly Record<string, unknown>[]): PendingItem[] {
	const byId = new Map<string, PendingItem>();
	for (const raw of records) {
		const parsed = pendingItemRecordSchema.safeParse(raw);
		if (!parsed.success) continue;
		const record = parsed.data;
		if (record.recordType === "pending_item_closed") {
			const item = byId.get(record.itemId);
			if (item && !item.closure)
				byId.set(record.itemId, {
					...item,
					state: "已关闭",
					closure: { closedAt: record.closedAt, basis: record.basis, note: record.note },
				});
			continue;
		}
		const { v: _v, recordType: _recordType, itemId, ...observation } = record;
		const existing = byId.get(itemId);
		byId.set(itemId, {
			...observation,
			itemId,
			firstObservedAt: existing?.firstObservedAt ?? record.observedAt,
			lastObservedAt: record.observedAt,
			occurrenceCount: (existing?.occurrenceCount ?? 0) + 1,
			// 最早迹象取历次观察里最早的那个。
			earliestSignAt:
				[existing?.earliestSignAt, record.earliestSignAt]
					.filter((value): value is string => Boolean(value))
					.sort()[0] ?? null,
			closure: null,
		});
	}
	return [...byId.values()];
}

export async function loadPendingItems(storage: RecordsStorage): Promise<PendingItem[]> {
	return projectPendingItems((await readRecordLines(recordsPaths.pendingItems(storage.rootDirectory))).records);
}

const ITEM_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

function generateItemId(usedIds: ReadonlySet<string>): string {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		let suffix = "";
		for (let index = 0; index < 4; index += 1) suffix += ITEM_ID_ALPHABET[randomInt(ITEM_ID_ALPHABET.length)] ?? "";
		if (!usedIds.has(`P-${suffix}`)) return `P-${suffix}`;
	}
	throw new Error("四位条目编号发不出新的了。");
}

/**
 * 一次巡检的结果：`observations` 是这次看到的全部问题；归并键相同且还没关闭的条目累计一次，
 * 没有的新开一条。`resolvableMergeKeyPrefixes` 范围内、这次没再看到的未关闭条目按「问题消失了」关闭。
 */
export async function reconcilePendingItems(
	storage: RecordsStorage,
	observations: readonly PendingItemObservation[],
	resolvableMergeKeyPrefixes: readonly string[],
): Promise<PendingItem[]> {
	const path = recordsPaths.pendingItems(storage.rootDirectory);
	return await storage.withFileLock(path, async () => {
		const existing = projectPendingItems((await readRecordLines(path)).records);
		const usedIds = new Set(existing.map((item) => item.itemId));
		const openByMergeKey = new Map(existing.filter((item) => !item.closure).map((item) => [item.mergeKey, item]));
		const records: z.infer<typeof pendingItemRecordSchema>[] = [];
		const seenMergeKeys = new Set<string>();
		for (const observation of observations) {
			if (seenMergeKeys.has(observation.mergeKey)) continue;
			seenMergeKeys.add(observation.mergeKey);
			const itemId = openByMergeKey.get(observation.mergeKey)?.itemId ?? generateItemId(usedIds);
			usedIds.add(itemId);
			records.push({ v: 1, recordType: "pending_item_observed", itemId, ...observation });
		}
		const now = storage.now().toISOString();
		for (const item of openByMergeKey.values()) {
			if (seenMergeKeys.has(item.mergeKey)) continue;
			if (!resolvableMergeKeyPrefixes.some((prefix) => item.mergeKey.startsWith(prefix))) continue;
			records.push({
				v: 1,
				recordType: "pending_item_closed",
				itemId: item.itemId,
				closedAt: now,
				basis: "问题消失了",
				note: "这次巡检没有再看到。",
			});
		}
		await appendRecordLines(path, records);
		return projectPendingItems((await readRecordLines(path)).records);
	});
}

export async function closePendingItem(
	storage: RecordsStorage,
	input: { itemId: string; basis: (typeof PENDING_ITEM_CLOSURE_BASES)[number]; note: string },
): Promise<void> {
	await appendRecordLines(recordsPaths.pendingItems(storage.rootDirectory), [
		{ v: 1, recordType: "pending_item_closed", closedAt: storage.now().toISOString(), ...input },
	]);
}
