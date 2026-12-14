// 跨 harness 空闲自动压缩的独立小账本：每个 workspace 一个
// agent-session-idle-compaction-state.json（与 board.json / agent-session-reclamation-deadlines.json 同级）。
// 绝不写入 sessions.json，避免高频/后台维护边沿竞争 1.6 MB 会话快照锁。
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { runtimeAgentIdSchema } from "../core/api-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { assertWorkspaceBackgroundStateWritesAreAllowed } from "./duplicate-project-consolidation-status";
import {
	describeUnreadablePersistedJsonFailure,
	preserveUnreadablePersistedJsonFileBeforeFailOpenFallback,
} from "./unreadable-persisted-json-file-preservation";
import { getWorkspaceDirectoryPath, getWorkspacesRootPath } from "./workspace-state";

const AGENT_SESSION_IDLE_COMPACTION_STATE_FILENAME = "agent-session-idle-compaction-state.json";
const MAX_RECORDS_PER_WORKSPACE = 200;
export const AGENT_SESSION_IDLE_COMPACTION_STORE_SCHEMA_VERSION = 1;

export const agentSessionIdleCompactionStatusSchema = z.enum([
	"pending",
	"in_flight",
	"completed",
	"skipped",
	"failed",
	"dry_run_would_compact",
]);
export type AgentSessionIdleCompactionStatus = z.infer<typeof agentSessionIdleCompactionStatusSchema>;

const persistedAgentSessionIdleCompactionRecordSchema = z.object({
	// 幂等键：`${taskId}:${runtimeSessionIncarnationId}:${turnSequence}`
	recordId: z.string(),
	taskId: z.string(),
	agentId: runtimeAgentIdSchema,
	status: agentSessionIdleCompactionStatusSchema,
	contextTokensBefore: z.number().int().nonnegative().nullable(),
	contextTokensAfter: z.number().int().nonnegative().nullable(),
	reason: z.string().nullable(),
	detail: z.string().nullable(),
	targetAtEpochMs: z.number().nullable(),
	cacheExpiryAtEpochMs: z.number().nullable(),
	createdAt: z.number(),
	updatedAt: z.number(),
	schemaVersion: z.number().int().nonnegative(),
});
export type PersistedAgentSessionIdleCompactionRecord = z.infer<typeof persistedAgentSessionIdleCompactionRecordSchema>;

const persistedAgentSessionIdleCompactionFileSchema = z.array(persistedAgentSessionIdleCompactionRecordSchema);

export interface UpsertAgentSessionIdleCompactionRecordInput {
	recordId: string;
	taskId: string;
	agentId: z.infer<typeof runtimeAgentIdSchema>;
	status: AgentSessionIdleCompactionStatus;
	contextTokensBefore: number | null;
	contextTokensAfter: number | null;
	reason: string | null;
	detail: string | null;
	targetAtEpochMs: number | null;
	cacheExpiryAtEpochMs: number | null;
	nowEpochMs: number;
}

function getAgentSessionIdleCompactionStatePath(workspaceId: string): string {
	const workspaceDirectory = resolve(getWorkspaceDirectoryPath(workspaceId));
	const workspacesRoot = resolve(getWorkspacesRootPath());
	if (dirname(workspaceDirectory) !== workspacesRoot) {
		throw new Error(
			`Refusing agent session idle compaction state access outside workspaces root for workspaceId: ${workspaceId}`,
		);
	}
	return join(workspaceDirectory, AGENT_SESSION_IDLE_COMPACTION_STATE_FILENAME);
}

async function readRawRecords(workspaceId: string): Promise<PersistedAgentSessionIdleCompactionRecord[]> {
	const filePath = getAgentSessionIdleCompactionStatePath(workspaceId);
	let raw: string;
	try {
		raw = await readFile(filePath, "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
			return [];
		}
		throw error;
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		return persistedAgentSessionIdleCompactionFileSchema.parse(parsed);
	} catch (error) {
		await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath,
			storeLabel: "agent-session-idle-compaction-state",
			reason: describeUnreadablePersistedJsonFailure(error),
		});
		return [];
	}
}

async function writeRawRecords(
	workspaceId: string,
	records: PersistedAgentSessionIdleCompactionRecord[],
): Promise<void> {
	const filePath = getAgentSessionIdleCompactionStatePath(workspaceId);
	const capped =
		records.length <= MAX_RECORDS_PER_WORKSPACE
			? records
			: [...records]
					.sort((left, right) => left.updatedAt - right.updatedAt || left.recordId.localeCompare(right.recordId))
					.slice(-MAX_RECORDS_PER_WORKSPACE);
	await lockedFileSystem.writeJsonFileAtomic(filePath, capped);
}

const writeQueueByWorkspaceId = new Map<string, Promise<unknown>>();

function enqueueWrite<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
	const previous = writeQueueByWorkspaceId.get(workspaceId) ?? Promise.resolve();
	const guarded = async () => {
		await assertWorkspaceBackgroundStateWritesAreAllowed(workspaceId);
		return operation();
	};
	const next = previous.then(guarded, guarded);
	writeQueueByWorkspaceId.set(
		workspaceId,
		next.catch(() => undefined),
	);
	return next;
}

export async function readAgentSessionIdleCompactionRecords(
	workspaceId: string,
): Promise<PersistedAgentSessionIdleCompactionRecord[]> {
	return await readRawRecords(workspaceId);
}

export async function findAgentSessionIdleCompactionRecordById(
	workspaceId: string,
	recordId: string,
): Promise<PersistedAgentSessionIdleCompactionRecord | null> {
	const records = await readRawRecords(workspaceId);
	return records.find((record) => record.recordId === recordId) ?? null;
}

export async function upsertAgentSessionIdleCompactionRecord(
	workspaceId: string,
	input: UpsertAgentSessionIdleCompactionRecordInput,
): Promise<PersistedAgentSessionIdleCompactionRecord> {
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawRecords(workspaceId);
		const existingIndex = records.findIndex((record) => record.recordId === input.recordId);
		const existing = existingIndex >= 0 ? records[existingIndex] : null;
		const nextRecord: PersistedAgentSessionIdleCompactionRecord = {
			recordId: input.recordId,
			taskId: input.taskId,
			agentId: input.agentId,
			status: input.status,
			contextTokensBefore: input.contextTokensBefore,
			contextTokensAfter: input.contextTokensAfter,
			reason: input.reason,
			detail: input.detail,
			targetAtEpochMs: input.targetAtEpochMs,
			cacheExpiryAtEpochMs: input.cacheExpiryAtEpochMs,
			createdAt: existing?.createdAt ?? input.nowEpochMs,
			updatedAt: input.nowEpochMs,
			schemaVersion: AGENT_SESSION_IDLE_COMPACTION_STORE_SCHEMA_VERSION,
		};
		const nextRecords =
			existingIndex >= 0
				? [...records.slice(0, existingIndex), nextRecord, ...records.slice(existingIndex + 1)]
				: [...records, nextRecord];
		await writeRawRecords(workspaceId, nextRecords);
		return nextRecord;
	});
}

// 进程重启恢复：将上次崩溃遗留的 in_flight 记录收口为 failed，避免永久阻塞且允许下次新回合再触发。
export async function settleStaleInFlightIdleCompactionRecords(
	workspaceId: string,
	nowEpochMs: number,
): Promise<number> {
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawRecords(workspaceId);
		let settledCount = 0;
		const nextRecords = records.map((record) => {
			if (record.status !== "in_flight") return record;
			settledCount += 1;
			return {
				...record,
				status: "failed" as const,
				reason: "interrupted_by_runtime_restart",
				detail: "Previous runtime exited while idle context compaction was in flight.",
				updatedAt: nowEpochMs,
			};
		});
		if (settledCount > 0) {
			await writeRawRecords(workspaceId, nextRecords);
		}
		return settledCount;
	});
}
