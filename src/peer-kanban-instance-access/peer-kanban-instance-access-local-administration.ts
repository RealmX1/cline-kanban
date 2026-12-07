import {
	decodePeerKanbanInstancePairingCode,
	encodePeerKanbanInstancePairingCode,
	type IssuedPeerKanbanInstanceAccessGrantSummary,
	type PairedPeerKanbanInstanceSummary,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	type PeerKanbanInstanceAccessLocalSettings,
	type PeerKanbanInstanceAccessorPrincipal,
	type PeerKanbanInstanceAccessPermissionLevel,
	type PeerKanbanInstanceIngressHandshakeRequest,
	type PeerKanbanInstanceIngressHandshakeResponse,
	type PersistentKanbanInstanceIdentity,
} from "../core/peer-kanban-instance-access-contract";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
} from "./issued-peer-kanban-instance-access-grant-store";
import {
	normalizePeerKanbanInstanceIngressBaseUrl,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
	resolvePairedPeerKanbanInstanceByNameOrId,
	upsertPairedPeerKanbanInstance,
} from "./paired-peer-kanban-instance-store";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS,
	PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
	type PeerKanbanInstanceIngressEndpoint,
	type PeerKanbanInstanceIngressRequestFailureKind,
} from "./peer-kanban-instance-ingress-outbound-client";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	readPeerKanbanInstanceAccessLocalSettings,
} from "./persistent-kanban-instance-identity-store";

// 跨实例访问的本机管理动作与握手两端。实例级管理只经本机 runtime 的主端口（CLI `kanban instance …`），
// 对端入口上这些动作一律不可用——来访实例不能替所属实例签发、改档或撤销 grant。

export interface LocalKanbanInstancePeerAccessOverview {
	identity: PersistentKanbanInstanceIdentity;
	settings: PeerKanbanInstanceAccessLocalSettings;
	peerProtocolVersion: number;
	kanbanRuntimeCodeVersion: string;
}

export async function describeLocalKanbanInstanceForPeerAccess(): Promise<LocalKanbanInstancePeerAccessOverview> {
	return {
		identity: await readOrCreatePersistentKanbanInstanceIdentity(),
		settings: await readPeerKanbanInstanceAccessLocalSettings(),
		peerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
		kanbanRuntimeCodeVersion: KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS,
	};
}

export async function issuePeerKanbanInstanceAccessGrantWithPairingCode(input: {
	accessorDisplayName: string;
	permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
}): Promise<{ grant: IssuedPeerKanbanInstanceAccessGrantSummary; pairingCode: string }> {
	const identity = await readOrCreatePersistentKanbanInstanceIdentity();
	const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant(input);
	return {
		grant,
		pairingCode: encodePeerKanbanInstancePairingCode({
			pairingCodeVersion: 1,
			owningPersistentKanbanInstanceId: identity.persistentKanbanInstanceId,
			owningDisplayName: identity.displayName,
			grantId: grant.grantId,
			accessToken,
		}),
	};
}

// ── 所属实例侧：应答握手 ────────────────────────────────────────────────────────

export class PeerKanbanInstanceHandshakeRejectedError extends Error {}

export async function answerPeerKanbanInstanceIngressHandshakeAsOwningInstance(
	principal: PeerKanbanInstanceAccessorPrincipal,
	request: PeerKanbanInstanceIngressHandshakeRequest,
): Promise<PeerKanbanInstanceIngressHandshakeResponse> {
	const local = await describeLocalKanbanInstanceForPeerAccess();
	if (request.accessorPersistentKanbanInstanceId === local.identity.persistentKanbanInstanceId) {
		throw new PeerKanbanInstanceHandshakeRejectedError("来访实例与所属实例是同一个实例，不能和自己配对。");
	}
	const bound = await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
		grantId: principal.grantId,
		accessorPersistentKanbanInstanceId: request.accessorPersistentKanbanInstanceId,
		accessorDisplayName: request.accessorDisplayName,
	});
	if (bound.outcome === "bound_to_different_accessor_instance") {
		throw new PeerKanbanInstanceHandshakeRejectedError(
			"这个 grant 已绑定到另一个来访实例；请在所属实例为本实例重新签发。",
		);
	}
	if (bound.outcome === "grant_missing_or_revoked") {
		throw new PeerKanbanInstanceHandshakeRejectedError("这个 grant 已被撤销。");
	}
	return {
		owningPersistentKanbanInstanceId: local.identity.persistentKanbanInstanceId,
		owningDisplayName: local.identity.displayName,
		owningPeerProtocolVersion: local.peerProtocolVersion,
		owningKanbanRuntimeCodeVersion: local.kanbanRuntimeCodeVersion,
		grantId: bound.grant.grantId,
		grantedPermissionLevel: bound.grant.permissionLevel,
		acceptsNewTasksFromPeerInstances: local.settings.acceptsNewTasksFromPeerInstances,
		releasesTasksToPeerInstances: local.settings.releasesTasksToPeerInstances,
	};
}

// ── 来访实例侧：发起握手、配对、探测 ─────────────────────────────────────────────

export async function performPeerKanbanInstanceIngressHandshakeAsAccessor(
	endpoint: PeerKanbanInstanceIngressEndpoint,
	options: { requestTimeoutMs?: number } = {},
): Promise<PeerKanbanInstanceIngressHandshakeResponse> {
	const local = await describeLocalKanbanInstanceForPeerAccess();
	return await createPeerKanbanInstanceIngressTrpcClient(endpoint, {
		requestTimeoutMs: options.requestTimeoutMs ?? PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
	}).peerInstanceAccess.handshakeWithOwningInstance.mutate({
		accessorPersistentKanbanInstanceId: local.identity.persistentKanbanInstanceId,
		accessorDisplayName: local.identity.displayName,
		accessorPeerProtocolVersion: local.peerProtocolVersion,
		accessorKanbanRuntimeCodeVersion: local.kanbanRuntimeCodeVersion,
	});
}

export type PeerKanbanInstanceCompatibility = "compatible" | "protocol_version_mismatch";

export function resolvePeerKanbanInstanceCompatibility(
	handshake: Pick<PeerKanbanInstanceIngressHandshakeResponse, "owningPeerProtocolVersion">,
): PeerKanbanInstanceCompatibility {
	return handshake.owningPeerProtocolVersion === PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION
		? "compatible"
		: "protocol_version_mismatch";
}

export async function pairWithOwningKanbanInstanceUsingPairingCode(input: {
	ingressBaseUrl: string;
	pairingCode: string;
}): Promise<{ peer: PairedPeerKanbanInstanceSummary; handshake: PeerKanbanInstanceIngressHandshakeResponse }> {
	const ingressBaseUrl = normalizePeerKanbanInstanceIngressBaseUrl(input.ingressBaseUrl);
	const pairing = decodePeerKanbanInstancePairingCode(input.pairingCode);
	const local = await readOrCreatePersistentKanbanInstanceIdentity();
	// 共用数据根的 dev / dogfood 进程与常驻实例是同一身份，配对码拿回本机使用时在发请求前就拒绝。
	if (pairing.owningPersistentKanbanInstanceId === local.persistentKanbanInstanceId) {
		throw new Error("这个配对码是本实例自己签发的，不能和自己配对。");
	}
	const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor({
		ingressBaseUrl,
		accessToken: pairing.accessToken,
	});
	// 地址指错（连到了别的实例的入口）时令牌本就无效；这里再核一遍身份，防止入口被转发到非预期实例。
	if (handshake.owningPersistentKanbanInstanceId !== pairing.owningPersistentKanbanInstanceId) {
		throw new Error(
			`入口地址应答的实例（${handshake.owningDisplayName}）不是签发这个配对码的实例（${pairing.owningDisplayName}）。`,
		);
	}
	const peer = await upsertPairedPeerKanbanInstance({
		persistentKanbanInstanceId: handshake.owningPersistentKanbanInstanceId,
		displayName: handshake.owningDisplayName,
		ingressBaseUrl,
		grantId: handshake.grantId,
		accessToken: pairing.accessToken,
		addedAtEpochMs: Date.now(),
	});
	return { peer, handshake };
}

export type PairedPeerKanbanInstanceCheckResult =
	| {
			reachable: true;
			handshake: PeerKanbanInstanceIngressHandshakeResponse;
			compatibility: PeerKanbanInstanceCompatibility;
			kanbanRuntimeCodeVersionMatchesLocal: boolean;
	  }
	| { reachable: false; failureKind: PeerKanbanInstanceIngressRequestFailureKind; message: string };

export async function checkPairedPeerKanbanInstanceRecord(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
): Promise<PairedPeerKanbanInstanceCheckResult> {
	try {
		const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(record);
		if (handshake.owningPersistentKanbanInstanceId !== record.persistentKanbanInstanceId) {
			return {
				reachable: false,
				failureKind: "peer_reported_error",
				message: "入口地址现在应答的是另一个实例；请核对地址或重新配对。",
			};
		}
		return {
			reachable: true,
			handshake,
			compatibility: resolvePeerKanbanInstanceCompatibility(handshake),
			kanbanRuntimeCodeVersionMatchesLocal:
				handshake.owningKanbanRuntimeCodeVersion === KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS,
		};
	} catch (error) {
		const failure = classifyPeerKanbanInstanceIngressRequestFailure(error);
		return { reachable: false, failureKind: failure.kind, message: failure.message };
	}
}

export async function checkPairedPeerKanbanInstanceByNameOrId(nameOrId: string): Promise<{
	peer: PairedPeerKanbanInstanceSummary;
	check: PairedPeerKanbanInstanceCheckResult;
}> {
	const record = await resolvePairedPeerKanbanInstanceByNameOrId(nameOrId);
	const { accessToken: _accessToken, ...peer } = record;
	return { peer, check: await checkPairedPeerKanbanInstanceRecord(record) };
}
