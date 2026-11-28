import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getTaskIncidentEventArchiveDatabaseFilePath,
	TaskIncidentEventArchive,
} from "../../../src/task-incident-event-archive/task-incident-event-archive";
import {
	buildTaskIncidentEventToAppend,
	recordTaskIncidentEvents,
	TASK_INCIDENT_EVENT_MESSAGE_MAX_BYTES,
	type TaskIncidentEventDraft,
} from "../../../src/task-incident-event-archive/task-incident-event-recording";

function draft(overrides: Partial<TaskIncidentEventDraft> = {}): TaskIncidentEventDraft {
	return {
		occurredAt: 1_000,
		workspaceId: "workspace-a",
		taskId: "task-a",
		conversationSessionId: "task-a",
		runtimeSessionIncarnationId: "incarnation-1",
		agentId: "claude",
		source: "summary_edge",
		kind: "session_warning_raised",
		severity: "warning",
		code: null,
		message: "续跑被拒绝",
		...overrides,
	};
}

describe("任务告警与失败档案", () => {
	let directory: string;
	let archive: TaskIncidentEventArchive;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "kanban-task-incident-archive-test-"));
		archive = new TaskIncidentEventArchive(directory);
	});

	afterEach(async () => {
		await archive.close();
		await rm(directory, { recursive: true, force: true });
	});

	it("按任务新到旧分页，跨任务、跨 workspace 互不串", async () => {
		for (let index = 0; index < 5; index += 1) {
			await recordTaskIncidentEvents([draft({ occurredAt: index, message: `告警 ${index}` })], archive);
		}
		await recordTaskIncidentEvents([draft({ taskId: "task-b", message: "别的任务" })], archive);
		await recordTaskIncidentEvents([draft({ workspaceId: "workspace-b", message: "别的项目同名任务" })], archive);

		const firstPage = await archive.list({ workspaceId: "workspace-a", taskId: "task-a", limit: 2 });
		expect(firstPage.totalCount).toBe(5);
		expect(firstPage.entries.map((entry) => entry.message)).toEqual(["告警 4", "告警 3"]);
		expect(firstPage.nextBeforeSequence).not.toBeNull();
		const secondPage = await archive.list({
			workspaceId: "workspace-a",
			taskId: "task-a",
			limit: 2,
			beforeSequence: firstPage.nextBeforeSequence ?? undefined,
		});
		expect(secondPage.entries.map((entry) => entry.message)).toEqual(["告警 2", "告警 1"]);
		const lastPage = await archive.list({
			workspaceId: "workspace-a",
			taskId: "task-a",
			limit: 2,
			beforeSequence: secondPage.nextBeforeSequence ?? undefined,
		});
		expect(lastPage.entries.map((entry) => entry.message)).toEqual(["告警 0"]);
		expect(lastPage.nextBeforeSequence).toBeNull();
	});

	it("同一 eventId 重放只入库一次（worker 重试安全）", async () => {
		const event = buildTaskIncidentEventToAppend(draft());
		await expect(archive.append([event])).resolves.toBe(1);
		await expect(archive.append([event])).resolves.toBe(0);
		await expect(archive.list({ taskId: "task-a" })).resolves.toMatchObject({ totalCount: 1 });
	});

	it("写入时补齐记录方身份，消息限长并脱敏，超长 details 以预览代替", () => {
		const event = buildTaskIncidentEventToAppend(
			draft({
				message: `Authorization: Bearer secret-token ${"x".repeat(TASK_INCIDENT_EVENT_MESSAGE_MAX_BYTES)}`,
				details: { blob: "y".repeat(40_000) },
			}),
		);
		expect(event.message).not.toContain("secret-token");
		expect(event.message).toContain("[truncated");
		expect(event.details).toMatchObject({ detailsTruncated: true });
		expect(typeof event.recorderRuntimeProcessInstanceId).toBe("string");
	});

	it("重复项目合并时整体改挂到目标 workspace，重放幂等", async () => {
		await recordTaskIncidentEvents([draft({ workspaceId: "source" })], archive);
		await expect(archive.migrateWorkspace("source", "target")).resolves.toBe(1);
		await expect(archive.migrateWorkspace("source", "target")).resolves.toBe(0);
		await expect(archive.list({ workspaceId: "target", taskId: "task-a" })).resolves.toMatchObject({ totalCount: 1 });
	});

	it("默认不设总量上限；在 retention-policy.json 设了上限后，重开档案时从最旧的删起", async () => {
		for (let index = 0; index < 10; index += 1) {
			await recordTaskIncidentEvents([draft({ occurredAt: index, message: "z".repeat(100) })], archive);
		}
		const statsBefore = await archive.stats(0);
		expect(statsBefore?.maxTotalContentBytes).toBeNull();
		expect(statsBefore?.eventCount).toBe(10);
		await archive.close();

		await writeFile(join(directory, "retention-policy.json"), JSON.stringify({ maxTotalContentBytes: 500 }));
		archive = new TaskIncidentEventArchive(directory);
		const statsAfter = await archive.stats(0);
		expect(statsAfter?.maxTotalContentBytes).toBe(500);
		expect(statsAfter?.contentBytes).toBeLessThanOrEqual(500);
		const remaining = await archive.list({ taskId: "task-a", limit: 50 });
		// 删掉的是最旧的：剩下的 occurredAt 都比被删的大。
		expect(Math.min(...remaining.entries.map((entry) => entry.occurredAt))).toBeGreaterThan(0);
	});

	it("生产写入口的 eventId 是确定性的：同一事件写两次只入库一次；summary 边沿按去重键、与观察时刻无关", async () => {
		await recordTaskIncidentEvents([draft()], archive);
		await recordTaskIncidentEvents([draft()], archive);
		await expect(archive.list({ taskId: "task-a" })).resolves.toMatchObject({ totalCount: 1 });
		const first = buildTaskIncidentEventToAppend(draft({ occurredAt: 1, deduplicationKey: "gen\u0000kind\u0000v" }));
		const second = buildTaskIncidentEventToAppend(draft({ occurredAt: 2, deduplicationKey: "gen\u0000kind\u0000v" }));
		expect(first.eventId).toBe(second.eventId);
		expect(buildTaskIncidentEventToAppend(draft({ occurredAt: 3 })).eventId).not.toBe(
			buildTaskIncidentEventToAppend(draft({ occurredAt: 4 })).eventId,
		);
	});

	it("details 逐个字符串叶子脱敏：紧跟引号的赋值也遮住，值里带凭据形态文本不会把 JSON 弄坏", () => {
		const event = buildTaskIncidentEventToAppend(
			draft({
				details: {
					failureReason: "git push failed with GITHUB_TOKEN=abc123",
					bare: "API_TOKEN=fixture",
					nested: { list: ["--password hunter2", 7] },
				},
			}),
		);
		expect(JSON.stringify(event.details)).not.toMatch(/abc123|fixture|hunter2/u);
		expect(event.details).toMatchObject({ nested: { list: [expect.any(String), 7] } });
	});

	it("同批里某一条构造失败只丢它自己，其余照常入库", async () => {
		const broken = draft({ message: "坏的" });
		Object.defineProperty(broken, "message", {
			get() {
				throw new Error("构造失败");
			},
		});
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await recordTaskIncidentEvents([broken, draft({ message: "好的" })], archive);
		} finally {
			stderr.mockRestore();
		}
		const page = await archive.list({ taskId: "task-a" });
		expect(page.entries.map((entry) => entry.message)).toEqual(["好的"]);
	});

	it("消息与内容体积按 UTF-8 字节计：中文消息截到 4 KiB 字节以内，统计口径与实际字节一致", async () => {
		const event = buildTaskIncidentEventToAppend(draft({ message: "中".repeat(4_000) }));
		expect(Buffer.byteLength(event.message, "utf8")).toBeLessThan(TASK_INCIDENT_EVENT_MESSAGE_MAX_BYTES + 100);
		await recordTaskIncidentEvents([draft({ message: "中".repeat(100) })], archive);
		const stats = await archive.stats(0);
		expect(stats?.contentBytes).toBe(300 + Buffer.byteLength("{}", "utf8"));
	});

	it("按多个 workspace 一起查：合并进来的来源项目历史一并列出", async () => {
		await recordTaskIncidentEvents([draft({ workspaceId: "source", message: "来源项目里的" })], archive);
		await recordTaskIncidentEvents([draft({ workspaceId: "target", message: "目标项目里的" })], archive);
		const page = await archive.list({ workspaceIds: ["target", "source"], taskId: "task-a" });
		expect(page.entries.map((entry) => entry.message).sort()).toEqual(["来源项目里的", "目标项目里的"]);
	});

	it("只读打开：库不存在时返回空且不新建；设了上限也不删；写命令被拒绝", async () => {
		const missingDirectory = join(directory, "missing");
		const readOnlyMissing = new TaskIncidentEventArchive(missingDirectory, { readOnly: true });
		await expect(readOnlyMissing.list({ taskId: "task-a" })).resolves.toMatchObject({ totalCount: 0 });
		await expect(readOnlyMissing.stats(0)).resolves.toBeNull();
		expect(existsSync(getTaskIncidentEventArchiveDatabaseFilePath(missingDirectory))).toBe(false);
		await readOnlyMissing.close();

		for (let index = 0; index < 5; index += 1) {
			await recordTaskIncidentEvents([draft({ occurredAt: index, message: "z".repeat(100) })], archive);
		}
		await archive.close();
		await writeFile(join(directory, "retention-policy.json"), JSON.stringify({ maxTotalContentBytes: 100 }));
		const readOnly = new TaskIncidentEventArchive(directory, { readOnly: true });
		try {
			await expect(readOnly.list({ taskId: "task-a" })).resolves.toMatchObject({ totalCount: 5 });
			await expect(readOnly.append([buildTaskIncidentEventToAppend(draft({ occurredAt: 99 }))])).rejects.toThrow(
				/read-only/u,
			);
		} finally {
			await readOnly.close();
		}
		archive = new TaskIncidentEventArchive(directory);
	});
});
