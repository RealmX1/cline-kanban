import { ZodError } from "zod";
import type { ClaudeAccountUsageMonitorService } from "../claude-account-usage-monitor/claude-account-usage-monitor-service";
import { claudeAccountFingerprint } from "../claude-account-usage-monitor/peer-activity";
import {
	type DeviceAccountUsage,
	type DeviceUsageOverview,
	deviceAccountUsageSchema,
	localDeviceUsageSchema,
	type PeerClaudeActivityRequest,
	type PeerClaudeActivityResult,
	peerClaudeActivityResultSchema,
} from "../core/device-account-usage-contract";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { checkPairedPeerKanbanInstanceRecord } from "./peer-kanban-instance-access-local-administration";
import { getPeerKanbanInstanceConfigurationGeneration } from "./peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
} from "./peer-kanban-instance-ingress-outbound-client";
import { getPeerKanbanInstanceLastReadWorkspaceBoardStore } from "./peer-kanban-instance-last-read-workspace-board-store";

function projectWindow(metric: DeviceAccountUsage["fiveHour"] | undefined) {
	if (!metric) return null;
	const reset = metric.resetsAtIso;
	return { ...metric, resetsAtIso: reset && reset.length <= 80 && Number.isFinite(Date.parse(reset)) ? reset : null };
}

export function readLocalDeviceUsage(
	monitor: Pick<ClaudeAccountUsageMonitorService, "getSnapshot" | "listHistory">,
	...providers: Array<() => DeviceAccountUsage>
): DeviceAccountUsage[] {
	const { status, latestReading, openAnomalyCount, latestOpenAnomaly } = monitor.getSnapshot();
	const reading = status === "disabled" || status === "auth_required" ? null : latestReading;
	const recent = monitor.listHistory({ sampleLimit: 1, anomalyLimit: 1, anomalyStatus: "all" }).anomalies[0];
	// 旧版纯 5 小时提醒仅供本机历史回看，不能遮住仍需处理的周额度提醒。
	const latest = recent?.status === "historical" ? latestOpenAnomaly : recent;
	const email = reading?.emailAddress?.trim().match(/^([^@\s])[^@\s]*@([^@\s]+)$/u);
	const accountFingerprint = claudeAccountFingerprint(reading?.accountUuid);
	return [
		{
			providerId: "claude",
			accountFingerprint,
			maskedEmail: email ? `${email[1]}***@${email[2]}`.slice(0, 254) : null,
			planTier: reading?.planTier?.slice(0, 80) ?? null,
			sampledAtEpochMs: reading?.fetchedAtEpochMs ?? null,
			fiveHour: projectWindow(reading?.fiveHour),
			sevenDay: projectWindow(reading?.sevenDay),
			monitor: {
				status,
				openAnomalyCount,
				latestAnomaly: latest
					? {
							detectedAtEpochMs: latest.detectedAtEpochMs,
							isCurrentAccount:
								accountFingerprint && latest.accountUuid
									? accountFingerprint === claudeAccountFingerprint(latest.accountUuid)
									: null,
							deltas: latest.dimensionDeltas.slice(0, 64).map((delta) => ({
								kind:
									delta.dimensionKey === "five_hour"
										? "five_hour"
										: delta.dimensionKey === "seven_day"
											? "seven_day"
											: delta.unit === "currency_minor"
												? "extra_spend"
												: "scoped_week",
								deltaValue: delta.deltaValue,
								currency: delta.currency?.slice(0, 12) ?? null,
								exponent: delta.exponent != null && delta.exponent <= 12 ? delta.exponent : null,
							})),
						}
					: null,
			},
		},
		...providers.flatMap((read) => {
			try {
				return [deviceAccountUsageSchema.parse(read())];
			} catch {
				// 单个供应商异常不能阻断其他设备行，也不记录可能携带凭据的原始错误。
				return [];
			}
		}),
	];
}

type Peer = DeviceUsageOverview["peers"][number];
type PeerClient = ReturnType<typeof createPeerKanbanInstanceIngressTrpcClient>["deviceUsagePeer"];
// 查询不经项目转发，也不使用合并过的配额预测。单个实例出错不阻断其他设备。
async function queryPeersWithAuthorizationGuard<T>(
	read: (client: PeerClient, valid: () => boolean) => Promise<T>,
	signal?: AbortSignal,
): Promise<Array<{ peer: Omit<Peer, "accounts">; data: T | null; isAuthorizationCurrent: () => boolean }>> {
	const records = await listPairedPeerKanbanInstanceRecordsWithAccessToken().catch(() => []);
	const store = getPeerKanbanInstanceLastReadWorkspaceBoardStore();
	return Promise.all(
		records.map(async (record) => {
			const instanceId = record.persistentKanbanInstanceId;
			const generation = store.currentPurgeGenerationOfPeer(instanceId);
			const configuration = getPeerKanbanInstanceConfigurationGeneration(instanceId);
			// 授权/配置代际核验与请求超时 signal 严格分离：慢对端触发总超时取消时，不能抹除快对端已返回的合法证据。
			const isAuthorizationCurrent = () =>
				generation === store.currentPurgeGenerationOfPeer(instanceId) &&
				configuration === getPeerKanbanInstanceConfigurationGeneration(instanceId);
			const valid = () => !signal?.aborted && isAuthorizationCurrent();
			const result = (status: Peer["status"], data: T | null = null) => ({
				peer: { instanceId, displayName: record.displayName, grantId: record.grantId, status },
				data,
				isAuthorizationCurrent,
			});
			try {
				if (!valid()) return result("access_denied");
				const handshake = await checkPairedPeerKanbanInstanceRecord(record, {
					requestTimeoutMs: 2_000,
					shouldObserveAccessTokenRejection: valid,
					...(signal ? { signal } : {}),
				});
				if (!valid()) return result("access_denied");
				if (!handshake.reachable) return result(handshake.failureKind);
				if (handshake.handshake.grantId !== record.grantId) return result("access_denied");
				if (handshake.compatibility !== "compatible" || !handshake.handshake.supportsDeviceAccountUsage)
					return result("unsupported");
				const client = createPeerKanbanInstanceIngressTrpcClient(
					{ ...buildOutboundEndpointFromPairedPeerRecord(record), shouldObserveAccessTokenRejection: valid },
					{ requestTimeoutMs: signal ? 9_000 : 5_000 },
				);
				const data = await read(client.deviceUsagePeer, valid);
				if (!valid()) return result("access_denied");
				return result("available", data);
			} catch (error) {
				return result(
					error instanceof ZodError
						? "peer_reported_error"
						: classifyPeerKanbanInstanceIngressRequestFailure(error).kind,
				);
			}
		}),
	);
}

function finalizeAuthorizedPeers<T>(
	entries: Array<{ peer: Omit<Peer, "accounts">; data: T | null; isAuthorizationCurrent: () => boolean }>,
): Array<{ peer: Omit<Peer, "accounts">; data: T | null }> {
	return entries.map(({ peer, data, isAuthorizationCurrent }) =>
		peer.status === "available" && !isAuthorizationCurrent()
			? { peer: { ...peer, status: "access_denied" as const }, data: null }
			: { peer, data },
	);
}

async function queryPeers<T>(
	read: (client: PeerClient, valid: () => boolean) => Promise<T>,
	signal?: AbortSignal,
): Promise<Array<{ peer: Omit<Peer, "accounts">; data: T | null }>> {
	return finalizeAuthorizedPeers(await queryPeersWithAuthorizationGuard(read, signal));
}

export async function getDeviceUsageOverview(
	readLocal: () => Promise<DeviceAccountUsage[]>,
	sampleOnDemand = true,
	reconcileLocalAfterPeers?: (initialLocal: DeviceAccountUsage[]) => Promise<DeviceAccountUsage[]>,
): Promise<DeviceUsageOverview> {
	const query = () =>
		queryPeersWithAuthorizationGuard(async (client) =>
			localDeviceUsageSchema.parse(await client.readLocal.query({ sampleOnDemand })),
		);
	if (!sampleOnDemand) {
		// 被动读取为轻量本地读，等对端网络完成后再采本机快照，并在最终返回前复核全部对端授权代际。
		const guardedPeers = await query();
		const local = await readLocal();
		const rows = finalizeAuthorizedPeers(guardedPeers);
		return {
			local,
			peers: rows.map(({ peer, data }) => ({ ...peer, accounts: data ?? [] })),
		};
	}
	const [initialLocal, guardedPeers] = await Promise.all([readLocal(), query()]);
	const local = reconcileLocalAfterPeers ? await reconcileLocalAfterPeers(initialLocal) : initialLocal;
	// 整批本机采样与复核均结束后再统一终检各对端授权代际，消除等待慢本机期间撤权的窗口。
	const rows = finalizeAuthorizedPeers(guardedPeers);
	return {
		local,
		peers: rows.map(({ peer, data }) => ({ ...peer, accounts: data ?? [] })),
	};
}

export async function checkPeerClaudeActivity(
	request: PeerClaudeActivityRequest,
	signal: AbortSignal = AbortSignal.timeout(15_000),
): Promise<PeerClaudeActivityResult> {
	const rows = await queryPeers(async (client, valid) => {
		// 单向授权不能把来访方的账号指纹披露给无关设备。先从所属端确认它也在监测该账号。
		const accounts = localDeviceUsageSchema.parse(await client.readLocal.query(undefined, { signal }));
		if (!valid()) return null;
		if (
			!accounts.some(
				(account) =>
					account.providerId === "claude" &&
					account.monitor &&
					!["auth_required", "disabled", "starting_probe"].includes(account.monitor.status) &&
					account.accountFingerprint === request.accountFingerprint,
			)
		)
			return accounts.some(
				(a) =>
					a.providerId === "claude" &&
					a.monitor?.status === "healthy" &&
					a.accountFingerprint &&
					a.accountFingerprint !== request.accountFingerprint &&
					a.sampledAtEpochMs != null &&
					Math.abs(a.sampledAtEpochMs - request.windowEnd) <= 2 * 60 * 60_000,
			)
				? []
				: null;
		const result = peerClaudeActivityResultSchema.parse(await client.checkClaudeActivity.mutate(request, { signal }));
		if (result.length !== request.windowStarts.length) return null;
		return result;
	}, signal);
	const relevant = rows.filter(({ data }) => data?.length !== 0);
	return request.windowStarts.map((_, i) =>
		rows.some(({ data }) => data?.[i] === "active")
			? "active"
			: relevant.every(({ data }) => data?.[i] === "idle")
				? "idle"
				: "unknown",
	);
}
