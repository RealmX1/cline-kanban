// agent 会话恢复期间，Claude 可能把后台任务通知伪装成 UserPromptSubmit 自动塞回会话。恢复守卫会
// 先阻止这条 prompt 被 agent 消费，再把正文暂存在 workspace 账本里；下一条真人/结构化回答到来时，
// hook 将它作为 additionalContext 合并进去。这样恢复本身不会触发生成，通知也不会静默丢失。
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

import { lockedFileSystem } from "../fs/locked-file-system";
import {
	describeUnreadablePersistedJsonFailure,
	preserveUnreadablePersistedJsonFileBeforeFailOpenFallback,
} from "./unreadable-persisted-json-file-preservation";
import { getWorkspaceDirectoryPath, getWorkspacesRootPath } from "./workspace-state";

const RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPTS_FILENAME = "restoration-deferred-harness-generated-prompts.json";
// 超出暂存上限、未能随放行送达的通知正文转存于此（只追加）。上限是为了限制一次放行合并进 prompt 的体量，
// 不是为了丢数据：此前超额的部分直接被 slice 掉，丢的恰恰是还没送达的通知正文，而且不留任何痕迹。
//
// 转存文件与计数放在运行时数据根下的独立目录（`restoration-deferred-harness-generated-prompt-overflow/<workspaceId>/`），
// **不放进 workspace 目录**：重复项目合并遇到 workspace 目录里不认识的文件就拒绝合并。
const RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPT_OVERFLOW_ROOT_DIRECTORY =
	"restoration-deferred-harness-generated-prompt-overflow";
const RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPT_OVERFLOW_FILENAME = "overflow.jsonl";
// 每个任务「本轮暂存」转存走的条数。放行横幅只读这个小文件，不去读只增不减的转存正文。
const RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPT_OVERFLOW_COUNTS_FILENAME = "overflow-counts.json";
const MAX_DEFERRED_PROMPTS_PER_TASK = 20;
const MAX_DEFERRED_PROMPTS_PER_WORKSPACE = 200;

export type RestorationDeferredHarnessGeneratedPromptOverflowReason = "per_task_cap" | "per_workspace_cap";

const restorationDeferredHarnessGeneratedPromptSchema = z.object({
	taskId: z.string(),
	sourceHarness: z.string(),
	promptText: z.string(),
	receivedAt: z.number(),
});
export type RestorationDeferredHarnessGeneratedPrompt = z.infer<typeof restorationDeferredHarnessGeneratedPromptSchema>;

const restorationDeferredHarnessGeneratedPromptFileSchema = z.array(restorationDeferredHarnessGeneratedPromptSchema);

function getRestorationDeferredHarnessGeneratedPromptPath(workspaceId: string): string {
	const workspaceDirectory = resolve(getWorkspaceDirectoryPath(workspaceId));
	const workspacesRoot = resolve(getWorkspacesRootPath());
	if (dirname(workspaceDirectory) !== workspacesRoot) {
		throw new Error(
			`Refusing restoration deferred harness prompt access outside workspaces root for workspaceId: ${workspaceId}`,
		);
	}
	return join(workspaceDirectory, RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPTS_FILENAME);
}

export function getRestorationDeferredHarnessGeneratedPromptOverflowDirectoryPath(workspaceId: string): string {
	// 先过一遍 workspace ID 的路径校验（拒绝跳出 workspaces 根的 ID）。
	getRestorationDeferredHarnessGeneratedPromptPath(workspaceId);
	// 与 workspaces 根同级（即运行时数据根），随 workspace 路径一起被隔离。
	return join(
		dirname(resolve(getWorkspacesRootPath())),
		RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPT_OVERFLOW_ROOT_DIRECTORY,
		workspaceId,
	);
}

function getRestorationDeferredHarnessGeneratedPromptOverflowPath(workspaceId: string): string {
	return join(
		getRestorationDeferredHarnessGeneratedPromptOverflowDirectoryPath(workspaceId),
		RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPT_OVERFLOW_FILENAME,
	);
}

function getRestorationDeferredHarnessGeneratedPromptOverflowCountsPath(workspaceId: string): string {
	return join(
		getRestorationDeferredHarnessGeneratedPromptOverflowDirectoryPath(workspaceId),
		RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPT_OVERFLOW_COUNTS_FILENAME,
	);
}

const restorationDeferredHarnessGeneratedPromptOverflowCountsSchema = z.object({
	schemaVersion: z.literal(1),
	countByTaskId: z.record(z.string(), z.number().int().nonnegative()),
});
type RestorationDeferredHarnessGeneratedPromptOverflowCounts = z.infer<
	typeof restorationDeferredHarnessGeneratedPromptOverflowCountsSchema
>;

// 计数只是展示用：读不了就当 0（正文仍在转存文件里，不受影响）。
async function readOverflowCounts(
	workspaceId: string,
): Promise<RestorationDeferredHarnessGeneratedPromptOverflowCounts> {
	try {
		const parsed = restorationDeferredHarnessGeneratedPromptOverflowCountsSchema.safeParse(
			JSON.parse(
				await readFile(getRestorationDeferredHarnessGeneratedPromptOverflowCountsPath(workspaceId), "utf8"),
			),
		);
		if (parsed.success) return parsed.data;
	} catch {
		// 不存在或损坏：从 0 开始。
	}
	return { schemaVersion: 1, countByTaskId: {} };
}

async function writeOverflowCounts(
	workspaceId: string,
	counts: RestorationDeferredHarnessGeneratedPromptOverflowCounts,
): Promise<void> {
	await mkdir(getRestorationDeferredHarnessGeneratedPromptOverflowDirectoryPath(workspaceId), {
		recursive: true,
		mode: 0o700,
	});
	await lockedFileSystem.writeJsonFileAtomic(
		getRestorationDeferredHarnessGeneratedPromptOverflowCountsPath(workspaceId),
		counts,
		{
			lock: null,
		},
	);
}

// 在 workspace 写队列内调用：一个任务没有暂存记录时又来了一条，就是新一轮暂存的开始，计数归零。
async function resetOverflowCountAtDeferralRoundStart(workspaceId: string, taskId: string): Promise<void> {
	const counts = await readOverflowCounts(workspaceId);
	if (!(taskId in counts.countByTaskId)) return;
	delete counts.countByTaskId[taskId];
	await writeOverflowCounts(workspaceId, counts);
}

// 在 workspace 写队列内调用：先转存、后改写暂存文件，两步之间崩溃最多让某条通知既在暂存里也在转存里，绝不会两边都没有。
async function archiveOverflowedDeferredPrompts(
	workspaceId: string,
	overflowedRecords: readonly RestorationDeferredHarnessGeneratedPrompt[],
	overflowReason: RestorationDeferredHarnessGeneratedPromptOverflowReason,
): Promise<void> {
	if (overflowedRecords.length === 0) return;
	const overflowedAt = Date.now();
	const lines = overflowedRecords
		.map((record) => `${JSON.stringify({ ...record, overflowedAt, overflowReason })}\n`)
		.join("");
	await mkdir(getRestorationDeferredHarnessGeneratedPromptOverflowDirectoryPath(workspaceId), {
		recursive: true,
		mode: 0o700,
	});
	await appendFile(getRestorationDeferredHarnessGeneratedPromptOverflowPath(workspaceId), lines, {
		encoding: "utf8",
		mode: 0o600,
	});
	const counts = await readOverflowCounts(workspaceId);
	for (const record of overflowedRecords) {
		counts.countByTaskId[record.taskId] = (counts.countByTaskId[record.taskId] ?? 0) + 1;
	}
	await writeOverflowCounts(workspaceId, counts);
	const taskIds = [...new Set(overflowedRecords.map((record) => record.taskId))].join(",");
	try {
		process.stderr.write(
			`[warn] [restoration-deferred-harness-prompt] overflow workspaceId=${workspaceId} taskIds=${taskIds} count=${overflowedRecords.length} reason=${overflowReason} archivedTo=${RESTORATION_DEFERRED_HARNESS_GENERATED_PROMPT_OVERFLOW_FILENAME}\n`,
		);
	} catch {
		// 诊断输出失败不影响转存本身。
	}
}

async function readRawDeferredPrompts(workspaceId: string): Promise<RestorationDeferredHarnessGeneratedPrompt[]> {
	let raw: string;
	try {
		raw = await readFile(getRestorationDeferredHarnessGeneratedPromptPath(workspaceId), "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
			return [];
		}
		throw error;
	}
	try {
		const parsed = restorationDeferredHarnessGeneratedPromptFileSchema.safeParse(JSON.parse(raw) as unknown);
		if (!parsed.success) throw parsed.error;
		return parsed.data;
	} catch (error) {
		// 暂存的是还没投递的通知正文：下一次写入会覆盖原文件，先另存原文，人工仍可抢救。
		await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath: getRestorationDeferredHarnessGeneratedPromptPath(workspaceId),
			storeLabel: "restoration-deferred-harness-generated-prompts",
			reason: describeUnreadablePersistedJsonFailure(error),
		});
		return [];
	}
}

async function writeDeferredPrompts(
	workspaceId: string,
	records: RestorationDeferredHarnessGeneratedPrompt[],
): Promise<void> {
	await lockedFileSystem.writeJsonFileAtomic(getRestorationDeferredHarnessGeneratedPromptPath(workspaceId), records, {
		lock: null,
	});
}

const writeQueueByWorkspaceId = new Map<string, Promise<unknown>>();

function enqueueWrite<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
	const previous = writeQueueByWorkspaceId.get(workspaceId) ?? Promise.resolve();
	const next = previous.then(operation, operation);
	writeQueueByWorkspaceId.set(
		workspaceId,
		next.catch(() => undefined),
	);
	return next;
}

export async function deferHarnessGeneratedPromptDuringAgentSessionRestoration(input: {
	workspaceId: string;
	taskId: string;
	sourceHarness: string;
	promptText: string;
	receivedAt: number;
}): Promise<void> {
	await enqueueWrite(input.workspaceId, async () => {
		const records = await readRawDeferredPrompts(input.workspaceId);
		const taskRecords = records.filter((record) => record.taskId === input.taskId);
		if (taskRecords.length === 0) await resetOverflowCountAtDeferralRoundStart(input.workspaceId, input.taskId);
		const retainedTaskRecordCount = MAX_DEFERRED_PROMPTS_PER_TASK - 1;
		const overflowedTaskRecords = taskRecords.slice(0, Math.max(0, taskRecords.length - retainedTaskRecordCount));
		const retainedTaskRecords = taskRecords.slice(overflowedTaskRecords.length);
		const otherTaskRecords = records.filter((record) => record.taskId !== input.taskId);
		const combinedRecords = [
			...otherTaskRecords,
			...retainedTaskRecords,
			{
				taskId: input.taskId,
				sourceHarness: input.sourceHarness,
				promptText: input.promptText,
				receivedAt: input.receivedAt,
			},
		];
		const overflowedWorkspaceRecords = combinedRecords.slice(
			0,
			Math.max(0, combinedRecords.length - MAX_DEFERRED_PROMPTS_PER_WORKSPACE),
		);
		await archiveOverflowedDeferredPrompts(input.workspaceId, overflowedTaskRecords, "per_task_cap");
		await archiveOverflowedDeferredPrompts(input.workspaceId, overflowedWorkspaceRecords, "per_workspace_cap");
		await writeDeferredPrompts(input.workspaceId, combinedRecords.slice(overflowedWorkspaceRecords.length));
	});
}

// 只读列出，不消费：供 UI 判断「这个任务有没有攒下待放行的通知」并渲染一键放行入口。走同一条写队列
// 是为了不和正在进行的 defer / consume 读到半截状态。
export async function listHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration(input: {
	workspaceId: string;
	taskId: string;
}): Promise<RestorationDeferredHarnessGeneratedPrompt[]> {
	return await enqueueWrite(input.workspaceId, async () => {
		const records = await readRawDeferredPrompts(input.workspaceId);
		return records.filter((record) => record.taskId === input.taskId);
	});
}

// 只读：本轮暂存期间因超额转存、放行时不会带上的通知条数。没有暂存记录时为 0。
// 「本轮」从这个任务没有暂存记录时到来的第一条通知算起；放行失败写回（回滚）不开新一轮。
export async function countHarnessGeneratedPromptsOverflowedDuringCurrentRestorationDeferral(input: {
	workspaceId: string;
	taskId: string;
}): Promise<number> {
	return await enqueueWrite(input.workspaceId, async () => {
		const hasDeferredRecords = (await readRawDeferredPrompts(input.workspaceId)).some(
			(record) => record.taskId === input.taskId,
		);
		if (!hasDeferredRecords) return 0;
		return (await readOverflowCounts(input.workspaceId)).countByTaskId[input.taskId] ?? 0;
	});
}

// 取出与清除位于同一个 workspace 写队列操作里，避免两条并发 UserPromptSubmit 重复携带同一通知。
export async function consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration(input: {
	workspaceId: string;
	taskId: string;
}): Promise<RestorationDeferredHarnessGeneratedPrompt[]> {
	return await enqueueWrite(input.workspaceId, async () => {
		const records = await readRawDeferredPrompts(input.workspaceId);
		const consumed = records.filter((record) => record.taskId === input.taskId);
		if (consumed.length === 0) {
			return [];
		}
		await writeDeferredPrompts(
			input.workspaceId,
			records.filter((record) => record.taskId !== input.taskId),
		);
		return consumed;
	});
}

// 超额裁剪一律「记录时间最旧的先掉」，而不是 slice(-N) 那种按数组尾部截断。两者对 defer 等价
// （新记录必然排在最后），但对回滚不等价：回滚写回的是一批**旧**记录，按追加顺序裁剪会把
// consume 之后刚到达的新通知挤掉。返回值保持入参的相对顺序。
function retainNewestDeferredPromptsByReceivedAt(
	records: readonly RestorationDeferredHarnessGeneratedPrompt[],
	maxRetainedRecordCount: number,
): { retained: RestorationDeferredHarnessGeneratedPrompt[]; overflowed: RestorationDeferredHarnessGeneratedPrompt[] } {
	if (records.length <= maxRetainedRecordCount) {
		return { retained: [...records], overflowed: [] };
	}
	const droppedRecords = new Set(
		[...records]
			.sort((left, right) => left.receivedAt - right.receivedAt)
			.slice(0, records.length - maxRetainedRecordCount),
	);
	return {
		retained: records.filter((record) => !droppedRecords.has(record)),
		overflowed: records.filter((record) => droppedRecords.has(record)),
	};
}

// 回滚专用入口：把一次 consume 取走的整批记录原样写回。与 defer 刻意分开，因为语义本就不同——
// defer 说的是「又新到了一条」，回滚说的是「刚才那一批当作没取过」。逐条复用 defer 会有三个错：
//   1. 占 N 次 workspace 写队列操作，中间可能插进并发到达的新通知，顺序被打乱；
//   2. 每条都按 slice(-(MAX-1)) 裁剪，写回满 20 条旧记录会把 consume 之后新到的那条挤掉；
//   3. 工作区满载时按数组尾部截断，挤掉的是位置上靠前的记录而不是时间上最旧的记录。
// 这里整批只占一次队列操作，按 receivedAt 归位与裁剪，因此顺序、receivedAt 与新到达的通知都保得住。
export async function restoreConsumedHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration(input: {
	workspaceId: string;
	restoredRecords: readonly RestorationDeferredHarnessGeneratedPrompt[];
}): Promise<void> {
	if (input.restoredRecords.length === 0) {
		return;
	}
	await enqueueWrite(input.workspaceId, async () => {
		const currentRecords = await readRawDeferredPrompts(input.workspaceId);
		const restoredTaskIds = new Set(input.restoredRecords.map((record) => record.taskId));
		const untouchedTaskRecords = currentRecords.filter((record) => !restoredTaskIds.has(record.taskId));
		const perTaskOverflowedRecords: RestorationDeferredHarnessGeneratedPrompt[] = [];
		const restoredTaskRecords = [...restoredTaskIds].flatMap((taskId) => {
			const { retained, overflowed } = retainNewestDeferredPromptsByReceivedAt(
				// Array.prototype.sort 是稳定排序：receivedAt 相同时保持「写回的旧记录在前、
				// consume 之后新到的在后」，与真实到达顺序一致。
				[
					...input.restoredRecords.filter((record) => record.taskId === taskId),
					...currentRecords.filter((record) => record.taskId === taskId),
				].sort((left, right) => left.receivedAt - right.receivedAt),
				MAX_DEFERRED_PROMPTS_PER_TASK,
			);
			perTaskOverflowedRecords.push(...overflowed);
			return retained;
		});
		const workspaceRetention = retainNewestDeferredPromptsByReceivedAt(
			[...untouchedTaskRecords, ...restoredTaskRecords],
			MAX_DEFERRED_PROMPTS_PER_WORKSPACE,
		);
		await archiveOverflowedDeferredPrompts(input.workspaceId, perTaskOverflowedRecords, "per_task_cap");
		await archiveOverflowedDeferredPrompts(input.workspaceId, workspaceRetention.overflowed, "per_workspace_cap");
		await writeDeferredPrompts(input.workspaceId, workspaceRetention.retained);
	});
}
