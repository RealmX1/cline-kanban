import {
	reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime,
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests,
} from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import { updateCachedLocalKanbanInstanceIdentity } from "@/runtime/local-kanban-instance-identity-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	IssuedPeerAccessGrantSummary,
	IssuePeerAccessGrantResponse,
	LocalInstancePeerAccessOverview,
	LocalInstanceSettingsUpdatePayload,
	PairedPeerCheckResult,
	PairedPeerEndpointProbeResult,
	PairedPeerLiveStatus,
	PairedPeerRecheckResponse,
	PairedPeerSummary,
	PairWithOwningPeerInstancePayload,
	PairWithOwningPeerInstanceResponse,
	PeerIngressAccessLogEntry,
	PeerInstancePermissionLevel,
	RevokePeerAccessGrantResponse,
	RotateSelfSignedIngressTlsResponse,
	UpdatePairedPeerEndpointsPayload,
} from "@/utils/peer-kanban-instance-access-presentation";

// 本机跨实例控制面 tRPC 封装：
// 1. 一律经 getRuntimeTrpcClient(null)（本机主端口，无 workspace scope，绝不转发到其他实例）；
// 2. 所有高危写操作发送前先确保当前页面已拿到 runtime 签发的页面加载 Nonce，并显式传 requireVerifiedWebUiPageLoadNonce: true；
// 3. 读取或修改本机身份后同步刷新 local-kanban-instance-identity-query 缓存（B6），设备徽标即时更新无需整页刷新。

export async function ensureVerifiedWebUiPageLoadNonceReady(): Promise<void> {
	if (!readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests()) {
		await reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime();
	}
}

function syncLocalIdentityCacheFromOverview(overview: LocalInstancePeerAccessOverview): void {
	updateCachedLocalKanbanInstanceIdentity({
		persistentKanbanInstanceId: overview.identity.persistentKanbanInstanceId,
		displayName: overview.identity.displayName,
	});
}

export async function fetchLocalInstancePeerAccessOverview(): Promise<LocalInstancePeerAccessOverview> {
	const overview = await getRuntimeTrpcClient(null).peerInstanceAccess.getLocalInstanceOverview.query();
	syncLocalIdentityCacheFromOverview(overview);
	return overview;
}

export async function setLocalInstanceDisplayName(displayName: string): Promise<LocalInstancePeerAccessOverview> {
	const overview = await getRuntimeTrpcClient(null).peerInstanceAccess.setLocalInstanceDisplayName.mutate({
		displayName,
	});
	syncLocalIdentityCacheFromOverview(overview);
	return overview;
}

export async function updateLocalInstancePeerAccessSettings(
	patch: LocalInstanceSettingsUpdatePayload,
): Promise<LocalInstancePeerAccessOverview> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	const overview = await getRuntimeTrpcClient(null).peerInstanceAccess.updateLocalInstanceSettings.mutate({
		...patch,
		requireVerifiedWebUiPageLoadNonce: true,
	});
	syncLocalIdentityCacheFromOverview(overview);
	return overview;
}

export async function rotateLocalSelfSignedIngressTlsCertificate(): Promise<RotateSelfSignedIngressTlsResponse> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	const result = await getRuntimeTrpcClient(null).peerInstanceAccess.rotateSelfSignedIngressTlsCertificate.mutate({
		requireVerifiedWebUiPageLoadNonce: true,
	});
	syncLocalIdentityCacheFromOverview(result.overview);
	return result;
}

export async function fetchPairedPeersWithLiveStatus(): Promise<PairedPeerLiveStatus[]> {
	const { peers } = await getRuntimeTrpcClient(null).peerInstanceAccess.listPairedPeersWithLiveStatus.query();
	return peers;
}

export async function setPairedPeerDisplayName(instance: string, displayName: string): Promise<PairedPeerSummary> {
	const { peer } = await getRuntimeTrpcClient(null).peerInstanceAccess.setPairedPeerDisplayName.mutate({
		instance,
		displayName,
	});
	return peer;
}

export async function recheckPairedPeer(instance: string): Promise<PairedPeerRecheckResponse> {
	return await getRuntimeTrpcClient(null).peerInstanceAccess.recheckPairedPeer.mutate({ instance });
}

export async function checkPairedPeer(
	instance: string,
): Promise<{ peer: PairedPeerSummary; check: PairedPeerCheckResult }> {
	return await getRuntimeTrpcClient(null).peerInstanceAccess.checkPairedPeer.query({ instance });
}

export async function probePairedPeerEndpoints(
	instance: string,
): Promise<{ peer: PairedPeerSummary; probes: PairedPeerEndpointProbeResult[] }> {
	return await getRuntimeTrpcClient(null).peerInstanceAccess.probePairedPeerEndpoints.query({ instance });
}

export async function updatePairedPeerEndpoints(
	payload: UpdatePairedPeerEndpointsPayload,
): Promise<{ peer: PairedPeerSummary; handshake: PairWithOwningPeerInstanceResponse["handshake"] | null }> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	return await getRuntimeTrpcClient(null).peerInstanceAccess.updatePairedPeerEndpoints.mutate({
		...payload,
		requireVerifiedWebUiPageLoadNonce: true,
	});
}

export async function pairWithOwningPeerInstance(
	payload: PairWithOwningPeerInstancePayload,
): Promise<PairWithOwningPeerInstanceResponse> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	return await getRuntimeTrpcClient(null).peerInstanceAccess.pairWithOwningInstance.mutate({
		...payload,
		requireVerifiedWebUiPageLoadNonce: true,
	});
}

export async function removePairedPeer(instance: string): Promise<{ removed: boolean; peer: PairedPeerSummary }> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	return await getRuntimeTrpcClient(null).peerInstanceAccess.removePairedPeer.mutate({
		instance,
		requireVerifiedWebUiPageLoadNonce: true,
	});
}

export async function fetchIssuedPeerAccessGrantsWithMetadata(): Promise<{
	grants: IssuedPeerAccessGrantSummary[];
	latestAccessAtEpochMsByGrantId: Record<string, number>;
}> {
	const response = await getRuntimeTrpcClient(null).peerInstanceAccess.listGrants.query();
	return {
		grants: response.grants,
		latestAccessAtEpochMsByGrantId: response.latestAccessAtEpochMsByGrantId ?? {},
	};
}

export async function fetchIssuedPeerAccessGrants(): Promise<IssuedPeerAccessGrantSummary[]> {
	const { grants } = await fetchIssuedPeerAccessGrantsWithMetadata();
	return grants;
}

export async function issuePeerAccessGrant(input: {
	accessorDisplayName: string;
	permissionLevel: PeerInstancePermissionLevel;
}): Promise<IssuePeerAccessGrantResponse> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	return await getRuntimeTrpcClient(null).peerInstanceAccess.issueGrant.mutate({
		...input,
		requireVerifiedWebUiPageLoadNonce: true,
	});
}

export async function setIssuedPeerAccessGrantPermissionLevel(input: {
	grantId: string;
	permissionLevel: PeerInstancePermissionLevel;
}): Promise<IssuedPeerAccessGrantSummary> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	const { grant } = await getRuntimeTrpcClient(null).peerInstanceAccess.setGrantPermissionLevel.mutate({
		...input,
		requireVerifiedWebUiPageLoadNonce: true,
	});
	return grant;
}

export async function revokeIssuedPeerAccessGrant(grantId: string): Promise<RevokePeerAccessGrantResponse> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	return await getRuntimeTrpcClient(null).peerInstanceAccess.revokeGrant.mutate({
		grantId,
		requireVerifiedWebUiPageLoadNonce: true,
	});
}

export async function fetchPeerIngressAccessLog(options?: {
	limit?: number;
	grantId?: string;
}): Promise<PeerIngressAccessLogEntry[]> {
	const { entries } = await getRuntimeTrpcClient(null).peerInstanceAccess.listIngressAccessLog.query(
		options ? { limit: options.limit ?? 50, ...(options.grantId ? { grantId: options.grantId } : {}) } : undefined,
	);
	return entries;
}
