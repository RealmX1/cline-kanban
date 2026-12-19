import type { TRPCClient } from "@trpc/client";
import type {
	PeerTaskClaimRecord,
	PeerTaskClaimSyncTerminalStatesToSourcesResponse,
	PeerTaskClaimTerminalStateSync,
} from "../../core/peer-task-claim-local-contract";
import type { RuntimeAppRouter } from "../../trpc/app-router";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
} from "../paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceConfigurationGeneration } from "../peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	isTransientPeerIngressRejection,
	type PeerKanbanInstanceIngressEndpoint,
} from "../peer-kanban-instance-ingress-outbound-client";
import { mutatePeerTaskClaimRecord, readPeerTaskClaimRecord } from "./peer-task-claim-record-store";

type SyncResult = PeerTaskClaimSyncTerminalStatesToSourcesResponse["results"][number];
type Delivery = Pick<SyncResult, "message" | "outcome"> & {
	state: PeerTaskClaimTerminalStateSync["state"];
};

interface Dependencies {
	now: () => number;
	warn: (message: string) => void;
	createPeerClient?: (
		endpoint: PeerKanbanInstanceIngressEndpoint,
		options: { workspaceId: string; requestTimeoutMs: number },
	) => TRPCClient<RuntimeAppRouter>;

	retryMinuteMs?: number;
}

// 已完成的认领不再续租。只对本次终态退避，按未抖动的间隔翻倍，实等时间不超过 30 分钟。
export function terminalSyncRetryDelayMs(attempt: number, minuteMs = 60_000): number {
	return Math.ceil(Math.min(2 ** attempt, 30) * minuteMs * (1 - Math.random() * 0.1));
}

function classifyDeliveryFailure(error: unknown, ingressBaseUrl: string): Delivery {
	const failure = classifyPeerKanbanInstanceIngressRequestFailure(error, { ingressBaseUrl });
	const data = (error as { data?: { code?: unknown } } | null)?.data;
	if (data?.code === "FORBIDDEN" || data?.code === "UNAUTHORIZED") {
		return {
			state: "stopped",
			outcome: "rejected",
			message: error instanceof Error ? error.message : "来源拒绝访问。",
		};
	}
	const transientServerError =
		failure.reasonCode === "peer_ingress_rejected" && isTransientPeerIngressRejection(error);
	if (failure.kind === "unreachable" || transientServerError) {
		return {
			state: "pending",
			outcome: "deferred_unreachable",
			message: `来源暂不可用，将自动补同步：${failure.message}`,
		};
	}
	return { state: "stopped", outcome: "rejected", message: failure.message };
}

export function createPeerTaskClaimTerminalStateSync(deps: Dependencies) {
	let closed = false;
	const inFlight = new Map<string, Promise<SyncResult>>();
	const retries = new Map<
		string,
		{
			key: string;
			timer: NodeJS.Timeout;
			attempt: number;
			sync: PeerTaskClaimTerminalStateSync;
		}
	>();

	const deliver = async (
		record: PeerTaskClaimRecord,
		sync: PeerTaskClaimTerminalStateSync,
		targetCreatedAt: number,
	): Promise<Delivery> => {
		const peerId = record.sourcePeerInstance.persistentKanbanInstanceId;
		// 必须先取代次再异步读配对数据，不能给读到的旧令牌盖上新配置的代次。
		const generation = getPeerKanbanInstanceConfigurationGeneration(peerId);
		const stillCurrent = () => !closed && generation === getPeerKanbanInstanceConfigurationGeneration(peerId);
		const changed: Delivery = {
			state: "pending",
			outcome: "deferred_unreachable",
			message: "来源配置已变化，稍后重试。",
		};
		// 每轮重新解析当前生效端点，不在终态重试中驱动目录刷新或切换路由。
		const paired = await findPairedPeerKanbanInstanceRecordWithAccessToken(peerId);
		if (!stillCurrent()) return changed;
		if (!paired) {
			return { state: "pending", outcome: "deferred_unreachable", message: "来源未配对，待重新配对后补同步。" };
		}
		const endpoint = buildOutboundEndpointFromPairedPeerRecord(paired);
		try {
			const client = (deps.createPeerClient ?? createPeerKanbanInstanceIngressTrpcClient)(
				{ ...endpoint, shouldObserveAccessTokenRejection: stillCurrent, preserveHttpRejectionStatus: true },
				{ workspaceId: record.sourceTask.workspaceId, requestTimeoutMs: 20_000 },
			);
			const preview = await client.taskPeerRelease.preview.query({
				taskIds: [record.sourceTask.taskId],
				prerequisiteHaveCommits: [],
			});
			if (!stillCurrent()) return changed;
			if (preview.terminalStateSyncSupported !== true) {
				return {
					state: "unsupported_by_source",
					outcome: "unsupported_by_source",
					message: "来源实例版本尚未支持墓碑终态同步。",
				};
			}
			const response = await client.taskPeerRelease.syncClaimedTaskTerminalState.mutate({
				claimId: record.claimId,
				sourceTask: record.sourceTask,
				claimedTaskOnPeerInstance: {
					workspaceId: record.target.workspaceId,
					taskId: record.reservedTargetTaskId,
					taskIncarnationCreatedAtEpochMs: targetCreatedAt,
				},
				terminalKind: sync.terminalKind,
				observedAtEpochMs: sync.observedAtEpochMs,
				...(sync.closureOutcome !== null ? { closureOutcome: sync.closureOutcome } : {}),
				...(sync.closureReason !== null ? { closureReason: sync.closureReason } : {}),
				...(sync.closedAtEpochMs !== null ? { closedAtEpochMs: sync.closedAtEpochMs } : {}),
			});
			if (!stillCurrent()) return changed;
			if (response.outcome === "synced" || response.outcome === "already_synced") {
				return {
					state: "synced",
					outcome: response.outcome,
					message: response.movedSourceTombstoneToDone
						? "已同步终态并将来源旧卡墓碑移入 Done。"
						: "终态已同步至来源实例。",
				};
			}
			return {
				state: "stopped",
				outcome: response.outcome,
				message: response.message ?? `来源返回 ${response.outcome}。`,
			};
		} catch (error) {
			return stillCurrent() ? classifyDeliveryFailure(error, endpoint.ingressBaseUrl) : changed;
		}
	};

	// 首发、重启、可达事件、手动追补和计时器按同一版本单飞。删除升级不用等在途 Done。
	function send(record: PeerTaskClaimRecord, manual = false): Promise<SyncResult> {
		const { claimId, terminalStateSync: sync } = record;
		const result = (outcome: SyncResult["outcome"], message: string): SyncResult => ({
			claimId,
			targetTaskId: record.reservedTargetTaskId,
			sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
			outcome,
			message,
		});
		if (closed || !sync) return Promise.resolve(result("rejected", "没有可发送的终态。"));
		const key = `${claimId}:${sync.terminalKind}:${sync.observedAtEpochMs}`;
		const running = inFlight.get(key);
		if (running) return running;
		const waiting = retries.get(claimId);
		const previous = waiting?.key === key ? waiting : undefined;
		const supersedes = (other: PeerTaskClaimTerminalStateSync) =>
			sync.terminalKind === other.terminalKind
				? sync.observedAtEpochMs > other.observedAtEpochMs
				: sync.terminalKind === "permanently_deleted";
		if (waiting && (previous || supersedes(waiting.sync))) {
			clearTimeout(waiting.timer);
			retries.delete(claimId);
		}

		const schedule = () => {
			if (closed) return;
			const other = retries.get(claimId);
			if (other) {
				if (!supersedes(other.sync)) return;
				clearTimeout(other.timer);
			}
			const attempt = previous ? previous.attempt + 1 : 0;
			const timer = setTimeout(
				() => {
					void send(record);
				},
				terminalSyncRetryDelayMs(attempt, deps.retryMinuteMs),
			);
			timer.unref?.();
			retries.set(claimId, { key, timer, attempt, sync });
		};
		const matches = (latest: PeerTaskClaimRecord | null) =>
			latest?.phase === "active" &&
			latest.targetTaskIncarnationCreatedAtEpochMs === record.targetTaskIncarnationCreatedAtEpochMs &&
			latest.terminalStateSync?.terminalKind === sync.terminalKind &&
			latest.terminalStateSync.observedAtEpochMs === sync.observedAtEpochMs;

		const run = async () => {
			const current = await readPeerTaskClaimRecord(claimId);
			if (
				closed ||
				!current?.terminalStateSync ||
				!matches(current) ||
				current.targetTaskIncarnationCreatedAtEpochMs === null
			)
				return result("rejected", "认领或终态已经变化。");
			const pending = current.terminalStateSync;
			if (pending.state === "synced") return result("already_synced", "终态已同步至来源实例。");
			if (!manual && pending.state !== "pending") return result("rejected", "该终态已停止自动同步。");
			const delivery = await deliver(current, pending, current.targetTaskIncarnationCreatedAtEpochMs);
			const retry = await mutatePeerTaskClaimRecord(claimId, (latest) => {
				if (
					closed ||
					!latest?.terminalStateSync ||
					!matches(latest) ||
					latest.terminalStateSync.state !== pending.state
				)
					return { next: null, result: false };
				const timestamp = deps.now();
				return {
					next: {
						...latest,
						updatedAtEpochMs: timestamp,
						terminalStateSync: {
							...latest.terminalStateSync,
							state: delivery.state,
							message: delivery.message,
							lastAttemptAtEpochMs: timestamp,
							syncedAtEpochMs: delivery.state === "synced" ? timestamp : null,
						},
					},
					result: delivery.state === "pending",
				};
			});
			if (retry) schedule();
			return result(delivery.outcome, delivery.message);
		};
		const request = run()
			.catch((error: unknown) => {
				deps.warn(`[peer-task-claim] 终态读写失败 claim=${claimId} ${String(error)}`);
				// 手动追补已停止的版本也可能刚刚转回 pending，计时器本身就是上次持久化成功的证据。
				if (previous || sync.state === "pending") schedule();
				return result("deferred_unreachable", "本机暂时无法读写终态记录。");
			})
			.finally(() => inFlight.delete(key));
		inFlight.set(key, request);
		return request;
	}

	return {
		send,
		close() {
			closed = true;
			for (const { timer } of retries.values()) clearTimeout(timer);
			retries.clear();
		},
	};
}
