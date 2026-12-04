import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lockedFileSystem } from "../../../src/fs/locked-file-system";

// 账本落在 ~/.cline/kanban/workspaces/<id> 之下，路径由 workspace-state 解析。测试把这两个解析点重定向到
// 临时目录，而不是去动 homedir()——后者会让本套件在开发者真实的暂存账本上跑。
const testRuntimeHome = { path: "" };
vi.mock("../../../src/state/workspace-state", () => ({
	getWorkspaceDirectoryPath: (workspaceId: string) => join(testRuntimeHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(testRuntimeHome.path, "workspaces"),
}));

const {
	consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration,
	countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral,
	deferHarnessGeneratedPromptDuringAgentSessionRestoration,
	listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration,
	restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration,
} = await import("../../../src/state/restoration-deferred-harness-generated-prompt-store");

const WORKSPACE_ID = "workspace-alpha";
const TASK_ID = "task-1";
// 与 store 内的 MAX_DEFERRED_PROMPTS_PER_TASK 对齐。刻意在测试里重述一遍：这个数值正是回滚出错的边界，
// store 改动它时本用例必须跟着重新审视。
const MAX_DEFERRED_PROMPTS_PER_TASK = 20;

async function deferNotification(input: { taskId?: string; promptText: string; receivedAt: number }): Promise<void> {
	await deferHarnessGeneratedPromptDuringAgentSessionRestoration({
		workspaceId: WORKSPACE_ID,
		taskId: input.taskId ?? TASK_ID,
		sourceHarness: "claude",
		promptText: input.promptText,
		receivedAt: input.receivedAt,
	});
}

describe("restoration-deferred-harness-generated-prompt-store — consume 后的原子回滚", () => {
	beforeEach(async () => {
		testRuntimeHome.path = await mkdtemp(join(tmpdir(), "kanban-restoration-deferred-store-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(testRuntimeHome.path, { recursive: true, force: true });
	});

	it("把整批 consume 掉的记录原样写回：正文、顺序与 receivedAt 都与 consume 前一致", async () => {
		for (const [index, receivedAt] of [1_000, 2_000, 3_000].entries()) {
			await deferNotification({ promptText: `通知 ${index + 1}`, receivedAt });
		}
		const beforeConsume = await listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});
		const consumed = await consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});

		await restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			restoredRecords: consumed,
		});

		expect(
			await listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
				workspaceId: WORKSPACE_ID,
				taskId: TASK_ID,
			}),
		).toEqual(beforeConsume);
	});

	// 这是缺陷的核心形态：consume 与回滚之间有一条新通知到达。逐条复用 defer 时，写回第 20 条旧记录会把
	// 这条新通知从队尾挤掉（slice(-(MAX-1)) 按追加顺序裁剪），于是「暂存」变成了「丢失」。
	it("回滚不得挤掉 consume 之后新到达的通知：满载时掉的是时间上最旧的那条", async () => {
		for (let index = 0; index < MAX_DEFERRED_PROMPTS_PER_TASK; index += 1) {
			await deferNotification({ promptText: `旧通知 ${index + 1}`, receivedAt: 1_000 + index });
		}
		const consumed = await consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});
		await deferNotification({ promptText: "回滚前刚到的新通知", receivedAt: 9_000 });

		await restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			restoredRecords: consumed,
		});

		const afterRestore = await listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});
		expect(afterRestore).toHaveLength(MAX_DEFERRED_PROMPTS_PER_TASK);
		expect(afterRestore.map((record) => record.promptText)).toEqual([
			// 掉的是 receivedAt 最小的「旧通知 1」，新通知按到达时间排在最后。
			...Array.from({ length: MAX_DEFERRED_PROMPTS_PER_TASK - 1 }, (_unused, index) => `旧通知 ${index + 2}`),
			"回滚前刚到的新通知",
		]);
		expect(afterRestore.map((record) => record.receivedAt)).toEqual([
			...Array.from({ length: MAX_DEFERRED_PROMPTS_PER_TASK - 1 }, (_unused, index) => 1_001 + index),
			9_000,
		]);
	});

	it("不碰其他任务的记录", async () => {
		await deferNotification({ taskId: "task-other", promptText: "别的任务的通知", receivedAt: 500 });
		await deferNotification({ promptText: "本任务的通知", receivedAt: 1_000 });
		const consumed = await consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});

		await restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			restoredRecords: consumed,
		});

		expect(
			(
				await listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
					workspaceId: WORKSPACE_ID,
					taskId: "task-other",
				})
			).map((record) => [record.promptText, record.receivedAt]),
		).toEqual([["别的任务的通知", 500]]);
	});

	// 写队列是 per-workspace 串行的：回滚占 N 次操作，就等于给并发到达的新通知开了 N 个插队窗口。
	// 整批只写一次，这个窗口才不存在。
	it("整批回滚只占一次写队列操作", async () => {
		for (const [index, receivedAt] of [1_000, 2_000, 3_000].entries()) {
			await deferNotification({ promptText: `通知 ${index + 1}`, receivedAt });
		}
		const consumed = await consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});
		const writeJsonFileAtomicSpy = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic");

		await restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			restoredRecords: consumed,
		});

		expect(writeJsonFileAtomicSpy).toHaveBeenCalledTimes(1);
	});
});

describe("restoration-deferred-harness-generated-prompt-store — 超出暂存上限的通知转存而不丢", () => {
	beforeEach(async () => {
		testRuntimeHome.path = await mkdtemp(join(tmpdir(), "kanban-restoration-deferred-overflow-"));
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(testRuntimeHome.path, { recursive: true, force: true });
	});

	async function readOverflowRecords(): Promise<Array<Record<string, unknown>>> {
		// 转存不放进 workspace 目录（重复项目合并会拒绝不认识的文件），而是与 workspaces 根同级的独立目录。
		const raw = await readFile(
			join(
				testRuntimeHome.path,
				"restoration-deferred-harness-generated-prompt-overflow",
				WORKSPACE_ID,
				"overflow.jsonl",
			),
			"utf8",
		).catch(() => "");
		return raw
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	it("写到第 21 条时最旧的一条转存进 overflow 文件，正文一字不丢，并报告本轮转存条数", async () => {
		for (let index = 0; index < MAX_DEFERRED_PROMPTS_PER_TASK + 1; index += 1) {
			await deferNotification({ promptText: `通知 ${index}`, receivedAt: 1_000 + index });
		}
		const retained = await listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});
		expect(retained).toHaveLength(MAX_DEFERRED_PROMPTS_PER_TASK);
		expect(retained[0]?.promptText).toBe("通知 1");
		const overflowRecords = await readOverflowRecords();
		expect(overflowRecords).toEqual([
			expect.objectContaining({
				taskId: TASK_ID,
				promptText: "通知 0",
				receivedAt: 1_000,
				overflowReason: "per_task_cap",
			}),
		]);
		// 留存与转存加起来，恰好是到达过的全部通知。
		expect(
			new Set([...retained.map((record) => record.promptText), ...overflowRecords.map((r) => r.promptText)]).size,
		).toBe(MAX_DEFERRED_PROMPTS_PER_TASK + 1);
		expect(process.stderr.write).toHaveBeenCalledWith(
			expect.stringContaining("[restoration-deferred-harness-prompt] overflow"),
		);
		await expect(readdir(join(testRuntimeHome.path, "workspaces", WORKSPACE_ID))).resolves.toEqual([
			"restoration-deferred-harness-generated-prompts.json",
		]);
	});

	it("连续超额时计数不少报：同一轮写 45 条，热文件留 20 条，转存与计数都是 25；放行失败写回不开新一轮", async () => {
		for (let index = 0; index < 45; index += 1) {
			await deferNotification({ promptText: `通知 ${index}`, receivedAt: 1_000 + index });
		}
		expect(await readOverflowRecords()).toHaveLength(25);
		await expect(
			countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral({
				workspaceId: WORKSPACE_ID,
				taskId: TASK_ID,
			}),
		).resolves.toBe(25);
		const consumed = await consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});
		await restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			restoredRecords: consumed,
		});
		await expect(
			countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral({
				workspaceId: WORKSPACE_ID,
				taskId: TASK_ID,
			}),
		).resolves.toBe(25);
	});

	it("转存条数只统计本轮暂存：放行之后重新暂存，上一轮的转存不再计入", async () => {
		const now = vi.spyOn(Date, "now");
		now.mockReturnValue(10_000);
		for (let index = 0; index < MAX_DEFERRED_PROMPTS_PER_TASK + 2; index += 1) {
			await deferNotification({ promptText: `第一轮 ${index}`, receivedAt: 1_000 + index });
		}
		await expect(
			countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral({
				workspaceId: WORKSPACE_ID,
				taskId: TASK_ID,
			}),
		).resolves.toBe(2);
		await consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration({
			workspaceId: WORKSPACE_ID,
			taskId: TASK_ID,
		});
		await expect(
			countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral({
				workspaceId: WORKSPACE_ID,
				taskId: TASK_ID,
			}),
		).resolves.toBe(0);
		now.mockReturnValue(20_000);
		await deferNotification({ promptText: "第二轮 0", receivedAt: 15_000 });
		await expect(
			countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral({
				workspaceId: WORKSPACE_ID,
				taskId: TASK_ID,
			}),
		).resolves.toBe(0);
	});
});
