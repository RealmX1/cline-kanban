import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskMessageDraftContent, TaskMessageDraftKey } from "../../../src/core/api-contract";
import { LockedFileSystem } from "../../../src/fs/locked-file-system";
import {
	EMPTY_TASK_MESSAGE_DRAFT_RETENTION_MS,
	TaskMessageDraftStore,
} from "../../../src/state/task-message-draft-store";

const key: TaskMessageDraftKey = {
	// 其他设备上的项目带实例限定，只作数据，不能影响落盘位置。
	workspaceId: "peer-instance~../../escape",
	taskId: "a1b2c",
	taskCreatedAtEpochMs: 1_000,
	conversationSessionId: "a1b2c",
};
const content = (text: string): TaskMessageDraftContent => ({
	taskTitle: "示例任务",
	text,
	outgoingMessages: [],
	lastDispatch: null,
});

let directory: string;
let filePath: string;
let store: TaskMessageDraftStore;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "kanban-task-message-drafts-"));
	filePath = join(directory, "task-message-drafts.json");
	store = new TaskMessageDraftStore(filePath, await LockedFileSystem.forIsolatedTestDirectory(directory));
});
afterEach(async () => {
	vi.useRealTimers();
	await rm(directory, { recursive: true, force: true });
});

async function create(draftKey: TaskMessageDraftKey, text: string, saveId: string): Promise<number> {
	const response = await store.save({ key: draftKey, content: content(text), expectedVersion: 0, saveId });
	if (response.status !== "saved") throw new Error("expected a new document");
	expect(response.document).toMatchObject({ text, lastSaveId: saveId });
	return response.document.version;
}

it("重新打开后草稿仍在，版本不符时拒绝写入并交回当前版本", async () => {
	const version = await create(key, "第一版", "s1");
	const reopened = new TaskMessageDraftStore(filePath, await LockedFileSystem.forIsolatedTestDirectory(directory));
	expect(await reopened.save({ key, content: content("另一台设备"), expectedVersion: 0, saveId: "s2" })).toMatchObject(
		{ status: "conflict", currentDocument: { version, text: "第一版", lastSaveId: "s1" } },
	);
	expect((await reopened.list()).documents).toMatchObject([{ text: "第一版" }]);
});

it("同一短 ID 重建的卡、同一张卡的不同会话各有各的草稿", async () => {
	await store.save({ key, content: content("旧卡"), expectedVersion: 0, saveId: "s1" });
	await store.save({
		key: { ...key, taskCreatedAtEpochMs: 2_000 },
		content: content("重建的卡"),
		expectedVersion: 0,
		saveId: "s2",
	});
	await store.save({
		key: { ...key, conversationSessionId: "side" },
		content: content("协作会话"),
		expectedVersion: 0,
		saveId: "s3",
	});
	expect((await store.list()).documents?.map(({ text }) => text)).toEqual(["旧卡", "重建的卡", "协作会话"]);
});

it("没有变化时列表不重复传正文", async () => {
	const version = await create(key, "正文", "s1");
	const { revision } = await store.list();
	expect(await store.list(revision)).toEqual({ revision, documents: null });
	await store.save({ key, content: content("改过"), expectedVersion: version, saveId: "s2" });
	expect((await store.list(revision)).documents).toMatchObject([{ text: "改过" }]);
});

it("只清理过期的空草稿，有字的草稿和读不懂的条目都保留", async () => {
	vi.useFakeTimers({ now: 10_000, toFake: ["Date"] });
	await store.save({ key, content: content(""), expectedVersion: 0, saveId: "s1" });
	const keptKey = { ...key, taskId: "kept" };
	await store.save({ key: keptKey, content: content("还没发"), expectedVersion: 0, saveId: "s2" });
	const stored = JSON.parse(await readFile(filePath, "utf8"));
	stored.documents.push({ fromNewerVersion: true });
	await writeFile(filePath, JSON.stringify(stored));

	vi.setSystemTime(10_000 + EMPTY_TASK_MESSAGE_DRAFT_RETENTION_MS);
	await store.save({ key: { ...key, taskId: "new" }, content: content("新"), expectedVersion: 0, saveId: "s3" });
	expect((await store.list()).documents?.map(({ text }) => text)).toEqual(["还没发", "新"]);
	expect(JSON.parse(await readFile(filePath, "utf8")).documents).toContainEqual({ fromNewerVersion: true });
});

it("空草稿过期清理后重建，久未上线的设备拿旧版本号写入会被拒绝", async () => {
	vi.useFakeTimers({ now: 10_000, toFake: ["Date"] });
	const oldVersion = await create(key, "", "s1");
	vi.setSystemTime(10_000 + EMPTY_TASK_MESSAGE_DRAFT_RETENTION_MS);
	await create({ ...key, taskId: "other" }, "触发清理", "s2");
	expect(await store.save({ key, content: content("旧设备"), expectedVersion: oldVersion, saveId: "s3" })).toEqual({
		status: "conflict",
		currentDocument: null,
	});
	await create(key, "新草稿", "s4");
	for (const staleVersion of [oldVersion, oldVersion + 1])
		expect(
			await store.save({ key, content: content("旧设备"), expectedVersion: staleVersion, saveId: "s5" }),
		).toMatchObject({ status: "conflict", currentDocument: { text: "新草稿" } });
});
