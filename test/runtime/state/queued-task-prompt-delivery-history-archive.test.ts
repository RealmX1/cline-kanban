// Queue 投递记录长期留存：条目离开热文件时进只追加历史而不是被删除；归档写不进去时热文件不改。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const isolatedRuntimeHome = vi.hoisted(() => ({ path: "" }));
vi.mock("../../../src/state/workspace-state", () => ({
	getRuntimeHomePath: () => isolatedRuntimeHome.path,
	getWorkspaceDirectoryPath: (workspaceId: string) => join(isolatedRuntimeHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(isolatedRuntimeHome.path, "workspaces"),
}));

const {
	mutateWorkspaceQueuedTaskPromptDeliveries,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
	SETTLED_QUEUED_TASK_PROMPT_DELIVERY_RETENTION_MS,
	settleQueuedTaskPromptDelivery,
} = await import("../../../src/state/queued-task-prompt-delivery-store");
const { getQueuedTaskPromptDeliveryHistoryArchivePath, readQueuedTaskPromptDeliveryHistoryPage } = await import(
	"../../../src/state/queued-task-prompt-delivery-history-archive"
);

const WORKSPACE_ID = "workspace-history";
const TASK_ID = "task/with:odd chars";
const NOW = 1_795_000_000_000;

async function enqueueAndSettle(queueEntryId: string, settledAt: number) {
	await mutateWorkspaceQueuedTaskPromptDeliveries(
		WORKSPACE_ID,
		{
			kind: "enqueue_prompt_for_delivery_after_current_turn",
			taskId: TASK_ID,
			queueEntryId,
			text: `正文 ${queueEntryId}`,
		},
		settledAt - 1_000,
	);
	await settleQueuedTaskPromptDelivery({
		workspaceId: WORKSPACE_ID,
		taskId: TASK_ID,
		queueEntryIds: [queueEntryId],
		settlement: { outcome: "delivered", failureNote: null },
		nowEpochMs: settledAt,
	});
}

beforeEach(async () => {
	isolatedRuntimeHome.path = await mkdtemp(join(tmpdir(), "queued-delivery-history-"));
});
afterEach(async () => {
	await rm(isolatedRuntimeHome.path, { recursive: true, force: true });
});

describe("Queue 投递记录长期留存", () => {
	it("超过 24 小时的终态条目移入历史，被 Dismiss 的也保留，按落定时间新到旧分页读取", async () => {
		await enqueueAndSettle("old", NOW);
		await enqueueAndSettle("recent", NOW + 1_000);
		await mutateWorkspaceQueuedTaskPromptDeliveries(
			WORKSPACE_ID,
			{ kind: "dismiss_settled_queued_prompt_delivery", taskId: TASK_ID, queueEntryId: "recent" },
			NOW + 2_000,
		);
		// 任意一次写入都会顺手裁掉保留期满的终态条目。
		await mutateWorkspaceQueuedTaskPromptDeliveries(
			WORKSPACE_ID,
			{
				kind: "enqueue_prompt_for_delivery_after_current_turn",
				taskId: TASK_ID,
				queueEntryId: "later",
				text: "之后",
			},
			NOW + SETTLED_QUEUED_TASK_PROMPT_DELIVERY_RETENTION_MS + 1,
		);
		const hot = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID] ?? [];
		expect(hot.map((entry) => entry.queueEntryId)).toEqual(["later"]);

		const firstPage = await readQueuedTaskPromptDeliveryHistoryPage({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
			limit: 1,
		});
		expect(firstPage.records.map((record) => [record.entry.queueEntryId, record.archiveReason])).toEqual([
			["recent", "dismissed"],
		]);
		expect(firstPage.nextCursor).not.toBeNull();
		const secondPage = await readQueuedTaskPromptDeliveryHistoryPage({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
			limit: 1,
			cursor: firstPage.nextCursor,
		});
		expect(secondPage.records.map((record) => [record.entry.queueEntryId, record.archiveReason])).toEqual([
			["old", "retention_window_elapsed"],
		]);
		expect(secondPage.records[0]?.entry.text).toBe("正文 old");
		expect(secondPage.nextCursor).toBeNull();
	});

	it("同一条目重复归档（两步写入之间崩溃）时读取只保留最后一条，坏行跳过", async () => {
		await enqueueAndSettle("dup", NOW);
		await mutateWorkspaceQueuedTaskPromptDeliveries(
			WORKSPACE_ID,
			{ kind: "dismiss_settled_queued_prompt_delivery", taskId: TASK_ID, queueEntryId: "dup" },
			NOW + 1,
		);
		const archivePath = getQueuedTaskPromptDeliveryHistoryArchivePath(WORKSPACE_ID, TASK_ID);
		const archived = await readFile(archivePath, "utf8");
		await writeFile(archivePath, `${archived}{坏行\n${archived}`);
		const page = await readQueuedTaskPromptDeliveryHistoryPage({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
			limit: 10,
		});
		expect(page.records.map((record) => record.entry.queueEntryId)).toEqual(["dup"]);
	});

	it("上次追加在半行处中断时，新记录另起一行，不随坏行一起丢失", async () => {
		await enqueueAndSettle("first", NOW);
		await mutateWorkspaceQueuedTaskPromptDeliveries(
			WORKSPACE_ID,
			{ kind: "dismiss_settled_queued_prompt_delivery", taskId: TASK_ID, queueEntryId: "first" },
			NOW + 1,
		);
		const archivePath = getQueuedTaskPromptDeliveryHistoryArchivePath(WORKSPACE_ID, TASK_ID);
		await writeFile(archivePath, `${await readFile(archivePath, "utf8")}{"schemaVersion":1,"archivedAt":`);
		await enqueueAndSettle("second", NOW + 2);
		await mutateWorkspaceQueuedTaskPromptDeliveries(
			WORKSPACE_ID,
			{ kind: "dismiss_settled_queued_prompt_delivery", taskId: TASK_ID, queueEntryId: "second" },
			NOW + 3,
		);
		const page = await readQueuedTaskPromptDeliveryHistoryPage({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
			limit: 10,
		});
		expect(page.records.map((record) => record.entry.queueEntryId).sort()).toEqual(["first", "second"]);
	});

	it("过期后直接 Dismiss 的排队条目以 expired 终态归档，原因是用户移除", async () => {
		await mutateWorkspaceQueuedTaskPromptDeliveries(
			WORKSPACE_ID,
			{
				kind: "enqueue_prompt_for_delivery_after_current_turn",
				taskId: TASK_ID,
				queueEntryId: "stale",
				text: "过期",
			},
			NOW,
		);
		const afterExpiry = NOW + SETTLED_QUEUED_TASK_PROMPT_DELIVERY_RETENTION_MS + 1;
		await mutateWorkspaceQueuedTaskPromptDeliveries(
			WORKSPACE_ID,
			{ kind: "dismiss_settled_queued_prompt_delivery", taskId: TASK_ID, queueEntryId: "stale" },
			afterExpiry,
		);
		const page = await readQueuedTaskPromptDeliveryHistoryPage({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
			limit: 10,
		});
		expect(page.records.map((record) => [record.entry.deliveryState, record.archiveReason])).toEqual([
			["expired", "dismissed"],
		]);
	});

	it("归档写不进去时整次写入失败，热文件保持原样、条目不丢", async () => {
		await enqueueAndSettle("kept", NOW);
		const archiveDirectory = join(
			isolatedRuntimeHome.path,
			"workspaces",
			WORKSPACE_ID,
			"queued-task-prompt-delivery-history",
		);
		await rm(archiveDirectory, { recursive: true, force: true });
		await mkdir(join(isolatedRuntimeHome.path, "workspaces", WORKSPACE_ID), { recursive: true });
		await writeFile(archiveDirectory, "不是目录");
		await expect(
			mutateWorkspaceQueuedTaskPromptDeliveries(
				WORKSPACE_ID,
				{ kind: "dismiss_settled_queued_prompt_delivery", taskId: TASK_ID, queueEntryId: "kept" },
				NOW + 1,
			),
		).rejects.toThrow();
		const hot = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID] ?? [];
		expect(hot.map((entry) => entry.queueEntryId)).toEqual(["kept"]);
	});
});
