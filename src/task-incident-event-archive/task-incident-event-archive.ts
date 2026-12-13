// 任务告警与失败档案（L2）的主线程 client：把请求转给 SQLite worker。结构照抄通知档案 client。
//
// 不变式：**档案只用于观察与取证，任何运行时决策都不得读它。** summary 仍是唯一真相源；档案是事件流，
// 不是状态快照，不能用来恢复会话或判活。
//
// 留存：默认随任务长期保留、不设总量上限（任务永久删除后照样保留）；需要上限时在档案目录写
// `retention-policy.json`：`{ "maxTotalContentBytes": <字节数> }`，重启运行时或每写入 500 条时生效。

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { z } from "zod";

import {
	type RuntimeTaskIncidentEvent,
	type RuntimeTaskIncidentEventSeverity,
	runtimeTaskIncidentEventSchema,
} from "../core/api-contract";
import { getRuntimeHomePath } from "../state/runtime-home-path";

export const TASK_INCIDENT_EVENT_ARCHIVE_ROOT_ENV_VAR = "KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT";

export function getTaskIncidentEventArchiveDirectory(): string {
	const root = process.env[TASK_INCIDENT_EVENT_ARCHIVE_ROOT_ENV_VAR];
	// 测试与隔离实例：同一个根下按 runtime home 分目录，HOME 被改写的测试互不串档。
	return root
		? join(root, createHash("sha256").update(getRuntimeHomePath()).digest("hex").slice(0, 16))
		: join(getRuntimeHomePath(), "task-incident-event-archive");
}

export const TASK_INCIDENT_EVENT_ARCHIVE_DATABASE_FILE_NAME = "task-incident-events.sqlite";

export function getTaskIncidentEventArchiveDatabaseFilePath(directory: string): string {
	return join(directory, TASK_INCIDENT_EVENT_ARCHIVE_DATABASE_FILE_NAME);
}

export type TaskIncidentEventToAppend = Omit<RuntimeTaskIncidentEvent, "sequence">;

export interface TaskIncidentEventListRequest {
	workspaceId?: string;
	/** 优先于 workspaceId：本项目加上已合并进来的来源项目。 */
	workspaceIds?: string[];
	taskId?: string;
	severities?: RuntimeTaskIncidentEventSeverity[];
	occurredAtOrAfter?: number;
	beforeSequence?: number;
	limit?: number;
}

const taskIncidentEventListResponseSchema = z.object({
	entries: z.array(runtimeTaskIncidentEventSchema),
	totalCount: z.number().int().nonnegative(),
	nextBeforeSequence: z.number().int().positive().nullable(),
});
export type TaskIncidentEventListResponse = z.infer<typeof taskIncidentEventListResponseSchema>;

const taskIncidentEventArchiveStatsSchema = z.object({
	eventCount: z.number().int().nonnegative(),
	oldestOccurredAt: z.number().nullable(),
	newestOccurredAt: z.number().nullable(),
	contentBytes: z.number().nonnegative(),
	eventCountInRecentWindow: z.number().int().nonnegative(),
	databaseBytes: z.number().nonnegative(),
	maxTotalContentBytes: z.number().nullable(),
});
export type TaskIncidentEventArchiveStats = z.infer<typeof taskIncidentEventArchiveStatsSchema>;

const EMPTY_TASK_INCIDENT_EVENT_LIST_RESPONSE: TaskIncidentEventListResponse = {
	entries: [],
	totalCount: 0,
	nextBeforeSequence: null,
};

export class TaskIncidentEventArchive {
	private worker: Worker | null = null;
	private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	readonly readOnly: boolean;
	/**
	 * `readOnly`：只读打开（retention 报告、CLI 离线回落用）。库不存在时读接口直接返回空、绝不新建；
	 * 不执行上限清理；写接口拒绝。
	 */
	constructor(
		readonly directory: string,
		options: { readOnly?: boolean } = {},
	) {
		this.readOnly = options.readOnly === true;
	}

	private databaseFileIsMissingForReadOnlyAccess(): boolean {
		return this.readOnly && !existsSync(getTaskIncidentEventArchiveDatabaseFilePath(this.directory));
	}

	private async request(command: string, input: unknown): Promise<unknown> {
		if (!this.worker) {
			const worker = new Worker(new URL("./task-incident-event-archive-database-worker.mjs", import.meta.url), {
				workerData: { directory: this.directory, readOnly: this.readOnly },
			});
			this.worker = worker;
			worker.on("message", (message: { requestId: string; result?: unknown; error?: string }) => {
				const request = this.pending.get(message.requestId);
				this.pending.delete(message.requestId);
				if (message.error) request?.reject(new Error(message.error));
				else request?.resolve(message.result);
				if (this.pending.size === 0) worker.unref();
			});
			const fail = (error: Error) => {
				if (this.worker !== worker) return;
				for (const request of this.pending.values()) request.reject(error);
				this.pending.clear();
				this.worker = null;
			};
			worker.on("error", fail);
			worker.on("exit", () => fail(new Error("Task incident event archive worker exited")));
		}
		const requestId = randomUUID();
		this.worker.ref();
		return await new Promise((resolve, reject) => {
			this.pending.set(requestId, { resolve, reject });
			this.worker?.postMessage({ requestId, command, input });
		});
	}

	async append(events: readonly TaskIncidentEventToAppend[]): Promise<number> {
		if (events.length === 0) return 0;
		return z.number().parse(await this.request("append", { events }));
	}

	async list(input: TaskIncidentEventListRequest): Promise<TaskIncidentEventListResponse> {
		if (this.databaseFileIsMissingForReadOnlyAccess()) return EMPTY_TASK_INCIDENT_EVENT_LIST_RESPONSE;
		return taskIncidentEventListResponseSchema.parse(await this.request("list", input));
	}

	/** 只读模式下库不存在时返回 null。 */
	async stats(recentWindowStartedAt: number): Promise<TaskIncidentEventArchiveStats | null> {
		if (this.databaseFileIsMissingForReadOnlyAccess()) return null;
		return taskIncidentEventArchiveStatsSchema.parse(await this.request("stats", { recentWindowStartedAt }));
	}

	// 重复项目合并：把源 workspace 的历史整体改挂到目标 workspace。幂等（第二次执行影响 0 行）。
	async migrateWorkspace(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
		return z.number().parse(await this.request("migrateWorkspace", { fromWorkspaceId, toWorkspaceId }));
	}

	async close(): Promise<void> {
		if (!this.worker) return;
		const worker = this.worker;
		await this.request("close", {});
		if (this.worker === worker) this.worker = null;
		await worker.terminate();
	}
}

const DEFAULT_ARCHIVE_CLOSERS_SYMBOL = Symbol.for("cline-kanban.default-archive-closers");

function registerDefaultArchiveCloser(closer: () => Promise<void>): void {
	const holder = globalThis as Record<symbol, Set<() => Promise<void>> | undefined>;
	let closers = holder[DEFAULT_ARCHIVE_CLOSERS_SYMBOL];
	if (!closers) {
		closers = new Set();
		holder[DEFAULT_ARCHIVE_CLOSERS_SYMBOL] = closers;
	}
	closers.add(closer);
}

let defaultArchive: TaskIncidentEventArchive | undefined;
const pendingPreviousArchiveCloses = new Set<Promise<void>>();

export function getTaskIncidentEventArchive(): TaskIncidentEventArchive {
	const directory = getTaskIncidentEventArchiveDirectory();
	if (defaultArchive?.directory !== directory) {
		const previous = defaultArchive;
		defaultArchive = new TaskIncidentEventArchive(directory);
		registerDefaultArchiveCloser(closeDefaultTaskIncidentEventArchive);
		if (previous) {
			const closing = previous
				.close()
				.catch(() => {})
				.finally(() => {
					pendingPreviousArchiveCloses.delete(closing);
				});
			pendingPreviousArchiveCloses.add(closing);
		}
	}
	return defaultArchive;
}

export async function closeDefaultTaskIncidentEventArchive(): Promise<void> {
	const current = defaultArchive;
	defaultArchive = undefined;
	await Promise.all([current?.close(), ...pendingPreviousArchiveCloses]);
}
