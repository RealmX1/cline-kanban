import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	peerInstanceDisplayReferenceSchema,
	peerInstanceTaskIncarnationReferenceSchema,
	peerTaskClaimIdSchema,
	peerTaskReleaseBusyStrategySchema,
	taskReleasingToPeerInstanceClaimedTaskTerminalStateSchema,
} from "../../core/peer-task-claim-contract";
import {
	type PeerTaskReleaseStatus,
	peerTaskPortableArchiveCompressionEncodingSchema,
	peerTaskReleaseAbortReasonSchema,
	peerTaskReleaseMaterialManifestSchema,
	peerTaskReleaseRecordPhaseSchema,
	peerTaskReleaseTransferModeSchema,
} from "../../core/peer-task-claim-protocol-contract";
import {
	createPeerKanbanInstanceAccessJsonDocumentStore,
	getPeerKanbanInstanceAccessStorageDirectoryPath,
	type PeerKanbanInstanceAccessJsonDocumentStore,
} from "../peer-kanban-instance-access-json-document-store";

// 所属实例侧的迁出记录：每个项目一份，键是 `peer:<grantId>:<claimId>`（grantId 由本实例签发，来访方无法自选）。
//
// 阶段：requested → frozen → released；或者 requested|frozen → aborted。released 与 aborted 都是终态。
// - 同一张卡（workspace、任务、代次）跨所有 grant 只允许一条未结束（requested / frozen）的记录；
// - released 的记录在认领方 acknowledge 之前永不裁剪（I4）：认领方靠它确认执行归属已经转过去；
// - 其余终态记录只为「重试时认得出原请求」服务，保留最近的若干条即可。

export const peerTaskReleaseRecordSchema = z.object({
	releaseKey: z.string(),
	claimId: peerTaskClaimIdSchema,
	grantId: z.string().min(1),
	claimingPeerInstance: peerInstanceDisplayReferenceSchema,
	requestFingerprint: z.string(),
	sourceTask: peerInstanceTaskIncarnationReferenceSchema,
	busyStrategy: peerTaskReleaseBusyStrategySchema,
	// 旧记录没有：都是带工作树的迁移。
	transferMode: peerTaskReleaseTransferModeSchema.default("git_worktree"),
	// 同一批认领（旧记录没有）：冻结时整批共用一个 bundle。
	batchId: z.string().nullable().default(null),
	// 认领方声明接受的 v2 压缩编码（旧记录为空数组，退回 v1 未压缩格式）。
	acceptedPortableArchiveEncodings: z.array(peerTaskPortableArchiveCompressionEncodingSchema).default([]),
	// 认领方声明支持同原生 UUID 共享单份归档（旧记录为 false）。
	sharedNativeConversationArchiveSupported: z.boolean().default(false),
	prerequisiteHaveCommits: z.array(z.string()).default([]),
	phase: peerTaskReleaseRecordPhaseSchema,
	abortReason: peerTaskReleaseAbortReasonSchema.nullable(),
	abortMessage: z.string().nullable(),
	waitingFor: z.string().nullable(),
	requestedAtEpochMs: z.number().int().nonnegative(),
	frozenAtEpochMs: z.number().int().nonnegative().nullable(),
	releasedAtEpochMs: z.number().int().nonnegative().nullable(),
	acknowledgedAtEpochMs: z.number().int().nonnegative().nullable(),
	updatedAtEpochMs: z.number().int().nonnegative(),
	manifest: peerTaskReleaseMaterialManifestSchema.nullable(),
	manifestSha256: z.string().nullable(),
	// 冻结时分配给 task_plans_and_claude_plans 的字节预算：提交复核须沿用同一预算，避免近上限时选入文件集合漂移。
	frozenTaskPlansMaximumBytes: z.number().int().nonnegative().nullable().default(null),
	claimedTaskOnPeerInstance: peerInstanceTaskIncarnationReferenceSchema.nullable(),
	// M9：「由另一实例接续」已写进本机关系账本的时间；没写上的由启动恢复再写（幂等键去重）。旧记录没有。
	continuationLedgerEventRecordedAtEpochMs: z.number().int().nonnegative().nullable().default(null),
	// 认领方（B）上的卡进入 Done 或永久删除后同步回来的终态信息（D3 推荐方案）。旧记录没有。
	claimedTaskTerminalState: taskReleasingToPeerInstanceClaimedTaskTerminalStateSchema.nullable().default(null),
});
export type PeerTaskReleaseRecord = z.infer<typeof peerTaskReleaseRecordSchema>;

const journalSchema = z.object({ schemaVersion: z.literal(1), releases: z.array(peerTaskReleaseRecordSchema) });
export type PeerTaskReleaseJournal = z.infer<typeof journalSchema>;

const JOURNAL_DIRECTORY_NAME = "peer-task-releases";
const MAXIMUM_RETAINED_SETTLED_RELEASE_RECORDS = 2_000;

const journalStoresByWorkspaceId = new Map<string, PeerKanbanInstanceAccessJsonDocumentStore<PeerTaskReleaseJournal>>();

export function peerTaskReleaseJournalStoreFor(
	workspaceId: string,
): PeerKanbanInstanceAccessJsonDocumentStore<PeerTaskReleaseJournal> {
	let store = journalStoresByWorkspaceId.get(workspaceId);
	if (!store) {
		store = createPeerKanbanInstanceAccessJsonDocumentStore({
			fileName: `${JOURNAL_DIRECTORY_NAME}/${workspaceId}.json`,
			schema: journalSchema,
			createDefault: () => ({ schemaVersion: 1 as const, releases: [] }),
			fileMode: 0o600,
		});
		journalStoresByWorkspaceId.set(workspaceId, store);
	}
	return store;
}

// 启动恢复用：列出有迁出记录的项目。workspaceId 来自文件名，只用来定位本机自己的记录文件。
export async function listWorkspaceIdsWithPeerTaskReleaseJournals(): Promise<string[]> {
	try {
		const names = await readdir(join(getPeerKanbanInstanceAccessStorageDirectoryPath(), JOURNAL_DIRECTORY_NAME));
		return names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function buildPeerTaskReleaseKey(grantId: string, claimId: string): string {
	return `peer:${grantId}:${claimId}`;
}

export function fingerprintPeerTaskReleaseRequest(input: { sourceTask: PeerTaskReleaseRecord["sourceTask"] }): string {
	// busyStrategy 不进指纹：同一认领允许把「等待」升级为「打断」。
	return createHash("sha256")
		.update(
			JSON.stringify([
				input.sourceTask.workspaceId,
				input.sourceTask.taskId,
				input.sourceTask.taskIncarnationCreatedAtEpochMs,
			]),
		)
		.digest("hex");
}

export function isPeerTaskReleaseRecordOpen(record: PeerTaskReleaseRecord): boolean {
	return record.phase === "requested" || record.phase === "frozen";
}

export function withReplacedPeerTaskReleaseRecord(
	current: PeerTaskReleaseJournal,
	record: PeerTaskReleaseRecord,
): PeerTaskReleaseJournal {
	const others = current.releases.filter((existing) => existing.releaseKey !== record.releaseKey);
	// 已迁出的记录还要等「由另一实例接续」记进账本才能裁剪：启动恢复靠这条记录补记。
	const prunable = others.filter(
		(existing) =>
			existing.phase === "aborted" ||
			(existing.phase === "released" &&
				existing.acknowledgedAtEpochMs !== null &&
				(existing.continuationLedgerEventRecordedAtEpochMs !== null || !existing.claimedTaskOnPeerInstance)),
	);
	const overflow = prunable.length - MAXIMUM_RETAINED_SETTLED_RELEASE_RECORDS;
	const dropped =
		overflow > 0
			? new Set(
					[...prunable]
						.sort((left, right) => left.updatedAtEpochMs - right.updatedAtEpochMs)
						.slice(0, overflow)
						.map((existing) => existing.releaseKey),
				)
			: null;
	return {
		schemaVersion: 1,
		releases: [...(dropped ? others.filter((existing) => !dropped.has(existing.releaseKey)) : others), record],
	};
}

export function projectPeerTaskReleaseStatus(record: PeerTaskReleaseRecord): PeerTaskReleaseStatus {
	return {
		found: true,
		claimId: record.claimId,
		sourceTask: record.sourceTask,
		phase: record.phase,
		busyStrategy: record.busyStrategy,
		abortReason: record.abortReason,
		abortMessage: record.abortMessage,
		requestedAtEpochMs: record.requestedAtEpochMs,
		frozenAtEpochMs: record.frozenAtEpochMs,
		releasedAtEpochMs: record.releasedAtEpochMs,
		acknowledgedAtEpochMs: record.acknowledgedAtEpochMs,
		waitingFor: record.waitingFor,
		manifest: record.manifest,
		manifestSha256: record.manifestSha256,
	};
}

// 清单摘要：键排序后的 JSON。两侧用同一个函数算，B 的回读证据带着它回来。
export function computePeerTaskReleaseManifestSha256(manifest: unknown): string {
	const canonicalize = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonicalize);
		if (value && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value as Record<string, unknown>)
					.filter(([, child]) => child !== undefined)
					.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
					.map(([key, child]) => [key, canonicalize(child)]),
			);
		return value;
	};
	return createHash("sha256")
		.update(JSON.stringify(canonicalize(manifest)), "utf8")
		.digest("hex");
}
