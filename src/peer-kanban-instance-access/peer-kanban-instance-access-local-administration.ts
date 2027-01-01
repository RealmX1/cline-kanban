import { homedir, userInfo } from "node:os";
import { resolve } from "node:path";
import { readEffectiveGlobalSelectedAgentIdWithoutWritingConfig } from "../config/runtime-config";
import { getRuntimeLaunchSupportedAgentCatalog } from "../core/agent-catalog";
import {
	decodePeerKanbanInstancePairingCode,
	encodePeerKanbanInstancePairingCode,
	type IssuedPeerKanbanInstanceAccessGrantSummary,
	isPeerKanbanInstanceIngressListenerTlsEnabled,
	normalizePeerKanbanInstanceTlsCertificateSha256Fingerprint,
	type PairedPeerKanbanInstanceLiveStatus,
	type PairedPeerKanbanInstanceSummary,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	type PeerKanbanInstanceAccessLocalSettings,
	type PeerKanbanInstanceAccessorPrincipal,
	type PeerKanbanInstanceAccessPermissionLevel,
	type PeerKanbanInstanceEndpointSelectionMode,
	type PeerKanbanInstanceIngressEndpointEntry,
	type PeerKanbanInstanceIngressEndpointKind,
	type PeerKanbanInstanceIngressHandshakeRequest,
	type PeerKanbanInstanceIngressHandshakeResponse,
	type PeerKanbanInstanceReachabilityFailureReasonCode,
	type PeerKanbanInstanceTransportSecurityMode,
	type PersistentKanbanInstanceIdentity,
	peerKanbanInstanceIngressHandshakeResponseSchema,
	type UpdatePairedPeerKanbanInstanceEndpointsRequest,
} from "../core/peer-kanban-instance-access-contract";
import type { RuntimeAgentId } from "../core/runtime-agent-id-schema";
import { getKanbanRuntimeHost, getKanbanRuntimePort } from "../core/runtime-endpoint";
import { DEFAULT_FILE_EXCHANGE_LIMITS } from "../file-exchange/file-exchange-contract";
import { detectInstalledCommands } from "../terminal/agent-registry";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
} from "./issued-peer-kanban-instance-access-grant-store";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	defaultLabelForPeerKanbanInstanceIngressEndpointKind,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	inferPeerKanbanInstanceIngressEndpointKind,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	mutatePairedPeerKanbanInstanceRecord,
	normalizePeerKanbanInstanceIngressBaseUrl,
	normalizePeerKanbanInstanceIngressEndpointId,
	normalizePeerKanbanInstanceIngressEndpoints,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
	resolveEffectiveEndpointOfPairedPeerRecord,
	resolvePairedPeerKanbanInstanceByNameOrId,
	setPairedPeerKanbanInstanceDisplayName,
	summarizePairedPeerRecord,
	upsertPairedPeerKanbanInstance,
} from "./paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";
import {
	bumpPeerKanbanInstanceConfigurationGeneration,
	clearRuntimePeerKanbanInstanceTracking,
	disconnectLivePeerTerminalForwardingsForPeer,
	getLastObservedOwningDisplayNameForPeer,
	getPeerKanbanInstanceConfigurationGeneration,
	getRuntimeActiveIngressEndpointIdForPeer,
	getRuntimePeerKanbanInstanceLiveObservation,
	notifyPairedPeerConfigurationChanged,
	recordLastObservedOwningDisplayNameForPeer,
	setRuntimeActiveIngressEndpointIdForPeer,
	triggerForceRecheckPeerKanbanInstance,
} from "./peer-kanban-instance-active-endpoint-registry";
import {
	getActivePeerKanbanInstanceIngressTlsCertificateSha256Fingerprint,
	reconcilePeerKanbanInstanceIngressListenerWithPersistedSettings,
} from "./peer-kanban-instance-ingress-listener-status";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS,
	PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
	type PeerKanbanInstanceIngressEndpoint,
	type PeerKanbanInstanceIngressRequestFailureKind,
} from "./peer-kanban-instance-ingress-outbound-client";
import {
	loadConfiguredPeerIngressTlsMaterial,
	rotateSelfSignedPeerIngressTlsMaterial,
} from "./peer-kanban-instance-ingress-tls-certificate";
import { resolvePeerKanbanInstanceTransportSecurityMode } from "./peer-kanban-instance-ingress-tls-transport";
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
	activeIngressTlsCertificateSha256Fingerprint: string | null;
	configuredIngressTlsCertificateSha256Fingerprint: string | null;
	runtimeMainHost: string;
	runtimeMainPort: number;
	storageDirectoryPath: string;
	isUsingDefaultHomeStorageRoot: boolean;
	settingsReadErrorMessage?: string | null;
}

function isUsingDefaultOsHomeStorageRoot(): boolean {
	try {
		const osHome = userInfo().homedir;
		if (!osHome) return true;
		return resolve(homedir()) === resolve(osHome);
	} catch {
		return true;
	}
}

async function resolveConfiguredIngressTlsCertificateSha256FingerprintStrict(
	identity: PersistentKanbanInstanceIdentity,
	settings: PeerKanbanInstanceAccessLocalSettings,
): Promise<string | null> {
	if (!settings.ingressListener || !isPeerKanbanInstanceIngressListenerTlsEnabled(settings.ingressListener)) {
		return null;
	}
	const material = await loadConfiguredPeerIngressTlsMaterial(
		settings.ingressListener.tls,
		identity.persistentKanbanInstanceId,
	);
	if (!material) {
		throw new Error("对端入口已启用 TLS，但未能加载有效的证书材料。");
	}
	return material.sha256Fingerprint;
}

async function resolveConfiguredIngressTlsCertificateSha256FingerprintBestEffort(
	identity: PersistentKanbanInstanceIdentity,
	settings: PeerKanbanInstanceAccessLocalSettings,
): Promise<string | null> {
	try {
		return await resolveConfiguredIngressTlsCertificateSha256FingerprintStrict(identity, settings);
	} catch {
		return null;
	}
}

const EMPTY_LOCAL_PEER_ACCESS_SETTINGS: PeerKanbanInstanceAccessLocalSettings = {
	acceptsNewTasksFromPeerInstances: false,
	releasesTasksToPeerInstances: false,
	acceptsPeerFileTransfers: false,
	ingressListener: null,
};

export async function describeLocalKanbanInstanceForPeerAccess(options?: {
	tolerateCorruptSettingsForDiagnostics?: boolean;
}): Promise<LocalKanbanInstancePeerAccessOverview> {
	const identity = await readOrCreatePersistentKanbanInstanceIdentity();
	let settings: PeerKanbanInstanceAccessLocalSettings;
	let settingsReadErrorMessage: string | null = null;
	if (options?.tolerateCorruptSettingsForDiagnostics) {
		try {
			settings = await readPeerKanbanInstanceAccessLocalSettings();
		} catch (error) {
			settings = EMPTY_LOCAL_PEER_ACCESS_SETTINGS;
			settingsReadErrorMessage = error instanceof Error ? error.message : String(error);
		}
	} else {
		settings = await readPeerKanbanInstanceAccessLocalSettings();
	}
	const configuredIngressTlsCertificateSha256Fingerprint =
		await resolveConfiguredIngressTlsCertificateSha256FingerprintBestEffort(identity, settings);
	return {
		identity,
		settings,
		peerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
		kanbanRuntimeCodeVersion: KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS,
		activeIngressTlsCertificateSha256Fingerprint: getActivePeerKanbanInstanceIngressTlsCertificateSha256Fingerprint(),
		configuredIngressTlsCertificateSha256Fingerprint,
		runtimeMainHost: getKanbanRuntimeHost(),
		runtimeMainPort: getKanbanRuntimePort(),
		storageDirectoryPath: getPeerKanbanInstanceAccessStorageDirectoryPath(),
		isUsingDefaultHomeStorageRoot: isUsingDefaultOsHomeStorageRoot(),
		...(settingsReadErrorMessage ? { settingsReadErrorMessage } : {}),
	};
}

export async function rotateLocalSelfSignedPeerIngressTlsCertificate(): Promise<{
	sha256Fingerprint: string;
	overview: LocalKanbanInstancePeerAccessOverview;
}> {
	const identity = await readOrCreatePersistentKanbanInstanceIdentity();
	const rotated = await rotateSelfSignedPeerIngressTlsMaterial(identity.persistentKanbanInstanceId);
	await reconcilePeerKanbanInstanceIngressListenerWithPersistedSettings();
	return {
		sha256Fingerprint: rotated.sha256Fingerprint,
		overview: await describeLocalKanbanInstanceForPeerAccess(),
	};
}

export async function issuePeerKanbanInstanceAccessGrantWithPairingCode(input: {
	accessorDisplayName: string;
	permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
}): Promise<{ grant: IssuedPeerKanbanInstanceAccessGrantSummary; pairingCode: string }> {
	const [identity, settings] = await Promise.all([
		readOrCreatePersistentKanbanInstanceIdentity(),
		readPeerKanbanInstanceAccessLocalSettings(),
	]);
	// 已配置 TLS 时 fail-closed：证书文件缺失、过期或密钥不匹配必须拒绝签出，绝不静默签发无指纹配对码。
	const tlsFingerprint = await resolveConfiguredIngressTlsCertificateSha256FingerprintStrict(identity, settings);
	const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant(input);
	return {
		grant,
		pairingCode: encodePeerKanbanInstancePairingCode({
			pairingCodeVersion: 1,
			owningPersistentKanbanInstanceId: identity.persistentKanbanInstanceId,
			owningDisplayName: identity.displayName,
			grantId: grant.grantId,
			accessToken,
			...(tlsFingerprint ? { tlsCertificateSha256Fingerprint: tlsFingerprint } : {}),
		}),
	};
}

// ── 所属实例侧：应答握手 ────────────────────────────────────────────────────────

export class PeerKanbanInstanceHandshakeRejectedError extends Error {}

const LOCAL_ADVERTISED_AGENT_SETTINGS_CACHE_TTL_MS = 10_000;
let localAdvertisedAgentSettingsCacheGeneration = 0;
let cachedLocalAdvertisedAgentSettings: {
	cacheKey: string;
	capturedAtEpochMs: number;
	value: { defaultAgentId: RuntimeAgentId | null; installedAgentIds: RuntimeAgentId[] | undefined };
} | null = null;

export function invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache(): void {
	localAdvertisedAgentSettingsCacheGeneration += 1;
	cachedLocalAdvertisedAgentSettings = null;
}

// 读取本实例当前全局默认 Agent 与已安装的可启动 Agent 列表，供跨实例握手与状态流对外通告。
// 只读解析配置，绝不触发首次自动选择写盘；探测命令失败时返回 installedAgentIds: undefined，
// 避免把探测异常与「合法的 0 个已安装 Agent（[]）」混为一谈，且不缓存失败结果。使用带失效代次守护、
// 按环境隔离的短 TTL 缓存，避免多对端状态流广播热路径反复读盘和同步扫描 PATH，也防止在途旧读回写覆盖失效后的新配置。
export async function readLocalKanbanInstanceAdvertisedAgentSettings(options?: {
	detectInstalledCommands?: () => string[];
}): Promise<{
	defaultAgentId: RuntimeAgentId | null;
	installedAgentIds: RuntimeAgentId[] | undefined;
}> {
	const usesCustomCommandDetector = options?.detectInstalledCommands !== undefined;
	const cacheKey = `${process.env.HOME ?? ""}\0${process.env.USERPROFILE ?? ""}\0${process.env.PATH ?? ""}`;
	const now = Date.now();
	if (
		!usesCustomCommandDetector &&
		cachedLocalAdvertisedAgentSettings &&
		cachedLocalAdvertisedAgentSettings.cacheKey === cacheKey &&
		now - cachedLocalAdvertisedAgentSettings.capturedAtEpochMs < LOCAL_ADVERTISED_AGENT_SETTINGS_CACHE_TTL_MS
	) {
		return cachedLocalAdvertisedAgentSettings.value;
	}
	const generationAtStart = localAdvertisedAgentSettingsCacheGeneration;
	let detectedCommands: string[] | null = null;
	let installedAgentIds: RuntimeAgentId[] | undefined;
	let commandDetectSucceeded = false;
	try {
		detectedCommands = (options?.detectInstalledCommands ?? detectInstalledCommands)();
		const detectedCommandSet = new Set(detectedCommands);
		installedAgentIds = getRuntimeLaunchSupportedAgentCatalog()
			.filter((entry) => detectedCommandSet.has(entry.binary))
			.map((entry) => entry.id);
		commandDetectSucceeded = true;
	} catch {
		detectedCommands = null;
		installedAgentIds = undefined;
	}
	let defaultAgentId: RuntimeAgentId | null = null;
	let configReadSucceeded = false;
	try {
		defaultAgentId = await readEffectiveGlobalSelectedAgentIdWithoutWritingConfig(
			commandDetectSucceeded ? detectedCommands : null,
		);
		configReadSucceeded = true;
	} catch {
		defaultAgentId = null;
	}
	const value = { defaultAgentId, installedAgentIds };
	if (
		!usesCustomCommandDetector &&
		generationAtStart === localAdvertisedAgentSettingsCacheGeneration &&
		configReadSucceeded &&
		commandDetectSucceeded
	) {
		cachedLocalAdvertisedAgentSettings = { cacheKey, capturedAtEpochMs: Date.now(), value };
	}
	return value;
}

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
	const advertisedAgents = await readLocalKanbanInstanceAdvertisedAgentSettings();
	return {
		owningPersistentKanbanInstanceId: local.identity.persistentKanbanInstanceId,
		owningDisplayName: local.identity.displayName,
		owningPeerProtocolVersion: local.peerProtocolVersion,
		owningKanbanRuntimeCodeVersion: local.kanbanRuntimeCodeVersion,
		supportsTaskVisualizationRead: true,
		supportsTaskWorkspaceFiles: true,
		supportsTaskInterruptionDetails: true,
		supportsTaskEvidenceSearch: true,
		supportsTaskSubtitle: true,
		supportsGitRepositoryInfo: true,
		supportsTaskEvidenceFilter: true,
		supportsTaskDeployment: true,
		grantId: bound.grant.grantId,
		supportsTaskTopics: true,
		supportsDeviceActivity: true,
		supportsDeviceAccountUsage: true,
		supportsCockpit: true,
		supportsProjectCreation: true,
		grantedPermissionLevel: bound.grant.permissionLevel,
		acceptsNewTasksFromPeerInstances: local.settings.acceptsNewTasksFromPeerInstances,
		releasesTasksToPeerInstances: local.settings.releasesTasksToPeerInstances,
		acceptsPeerFileTransfers: local.settings.acceptsPeerFileTransfers,
		delegationCapabilities: { version: 1, acceptsDelegations: local.settings.acceptsDelegations === true },
		fileExchangeCapabilities: {
			version: 1,
			acceptsPeerFileTransfers: local.settings.acceptsPeerFileTransfers,
			maxTransferBytes: DEFAULT_FILE_EXCHANGE_LIMITS.maxTransferBytes,
		},
		defaultAgentId: advertisedAgents.defaultAgentId,
		...(advertisedAgents.installedAgentIds !== undefined
			? { installedAgentIds: advertisedAgents.installedAgentIds }
			: {}),
	};
}

// ── 来访实例侧：发起握手、配对、探测、多端点热切换 ───────────────────────────────────

export async function performPeerKanbanInstanceIngressHandshakeAsAccessor(
	endpoint: PeerKanbanInstanceIngressEndpoint,
	options: { requestTimeoutMs?: number; signal?: AbortSignal; cockpitBrowserSession?: string } = {},
): Promise<PeerKanbanInstanceIngressHandshakeResponse> {
	const local = await describeLocalKanbanInstanceForPeerAccess();
	const rawResponse = await createPeerKanbanInstanceIngressTrpcClient(endpoint, {
		requestTimeoutMs: options.requestTimeoutMs ?? PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
		cockpitBrowserSession: options.cockpitBrowserSession,
	}).peerInstanceAccess.handshakeWithOwningInstance.mutate(
		{
			accessorPersistentKanbanInstanceId: local.identity.persistentKanbanInstanceId,
			accessorDisplayName: local.identity.displayName,
			accessorPeerProtocolVersion: local.peerProtocolVersion,
			accessorKanbanRuntimeCodeVersion: local.kanbanRuntimeCodeVersion,
		},
		options.signal ? { signal: options.signal } : undefined,
	);
	// 入口边界统一按向前兼容 schema 归一化（未知 Agent ID 降级为 null / 过滤，不流入本机运行时摘要）。
	const response = peerKanbanInstanceIngressHandshakeResponseSchema.parse(rawResponse);
	// 即使对端意外附带地址，常规配对和诊断也不保留它。
	if (!options.cockpitBrowserSession) delete response.cockpitHost;
	return response;
}

export type PeerKanbanInstanceCompatibility = "compatible" | "protocol_version_mismatch";

export function resolvePeerKanbanInstanceCompatibility(
	handshake: Pick<PeerKanbanInstanceIngressHandshakeResponse, "owningPeerProtocolVersion">,
): PeerKanbanInstanceCompatibility {
	return handshake.owningPeerProtocolVersion === PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION
		? "compatible"
		: "protocol_version_mismatch";
}

function assertEndpointsRespectTlsPinning(
	endpoints: readonly PeerKanbanInstanceIngressEndpointEntry[],
	tlsCertificateSha256Fingerprint: string | null,
): void {
	if (!tlsCertificateSha256Fingerprint) return;
	const insecureEndpoint = endpoints.find((entry) => new URL(entry.baseUrl).protocol !== "https:");
	if (insecureEndpoint) {
		throw new Error(
			`该对端已固定端到端 TLS 证书指纹，端点「${insecureEndpoint.label}」（${insecureEndpoint.baseUrl}）必须使用 https:// 地址（或显式传入 --allow-insecure-http-downgrade 解除指纹固定）。`,
		);
	}
}

function resolveAndValidateTlsFingerprintForEndpointUpdate(input: {
	existingFingerprint: string | null;
	requestedFingerprint: string | null | undefined;
	nextEndpoints: readonly PeerKanbanInstanceIngressEndpointEntry[];
	allowInsecureHttpDowngrade: boolean;
}): string | null {
	let nextFingerprint =
		input.requestedFingerprint === undefined
			? input.existingFingerprint
			: input.requestedFingerprint === null
				? null
				: normalizePeerKanbanInstanceTlsCertificateSha256Fingerprint(input.requestedFingerprint);

	const hasPlaintextHttpEndpoint = input.nextEndpoints.some((entry) => new URL(entry.baseUrl).protocol !== "https:");
	const clearingExistingPin = input.existingFingerprint !== null && nextFingerprint === null;

	// 原有记录已固定指纹时，无论是直接传 null 清空指纹还是混入 http:// 明文端点，
	// 都必须显式传 allowInsecureHttpDowngrade: true，防止绕过降级授权或被并发旧编辑覆盖。
	if (clearingExistingPin && !input.allowInsecureHttpDowngrade) {
		throw new Error(
			"该对端已固定端到端 TLS 证书指纹；解除指纹固定必须显式提供 allowInsecureHttpDowngrade（--allow-insecure-http-downgrade）。",
		);
	}
	if (hasPlaintextHttpEndpoint && (input.existingFingerprint !== null || nextFingerprint !== null)) {
		if (!input.allowInsecureHttpDowngrade) {
			assertEndpointsRespectTlsPinning(input.nextEndpoints, nextFingerprint ?? input.existingFingerprint);
		}
		nextFingerprint = null;
	}
	return nextFingerprint;
}

export async function pairWithOwningKanbanInstanceUsingPairingCode(input: {
	ingressBaseUrl: string;
	pairingCode: string;
	endpointId?: string;
	endpointLabel?: string;
	endpointKind?: PeerKanbanInstanceIngressEndpointKind;
	tlsCertificateSha256Fingerprint?: string | null;
}): Promise<{ peer: PairedPeerKanbanInstanceSummary; handshake: PeerKanbanInstanceIngressHandshakeResponse }> {
	const ingressBaseUrl = normalizePeerKanbanInstanceIngressBaseUrl(input.ingressBaseUrl);
	const pairing = decodePeerKanbanInstancePairingCode(input.pairingCode);
	const local = await readOrCreatePersistentKanbanInstanceIdentity();
	// 共用数据根的 dev / dogfood 进程与常驻实例是同一身份，配对码拿回本机使用时在发请求前就拒绝。
	if (pairing.owningPersistentKanbanInstanceId === local.persistentKanbanInstanceId) {
		throw new Error("这个配对码是本实例自己签发的，不能和自己配对。");
	}
	const explicitFingerprint =
		typeof input.tlsCertificateSha256Fingerprint === "string"
			? normalizePeerKanbanInstanceTlsCertificateSha256Fingerprint(input.tlsCertificateSha256Fingerprint)
			: null;
	const pairingFingerprint = pairing.tlsCertificateSha256Fingerprint ?? null;
	if (explicitFingerprint && pairingFingerprint && explicitFingerprint !== pairingFingerprint) {
		throw new Error("显式传入的 TLS 证书指纹与配对码中携带的所属实例指纹不一致，已拒绝配对。");
	}
	const tlsCertificateSha256Fingerprint = pairingFingerprint ?? explicitFingerprint;
	const inferredKind = input.endpointKind ?? inferPeerKanbanInstanceIngressEndpointKind(ingressBaseUrl);
	const initialEndpoint: PeerKanbanInstanceIngressEndpointEntry = {
		id: input.endpointId?.trim() || "primary",
		label: input.endpointLabel?.trim() || defaultLabelForPeerKanbanInstanceIngressEndpointKind(inferredKind),
		baseUrl: ingressBaseUrl,
		kind: inferredKind,
	};
	const normalizedEndpoints = normalizePeerKanbanInstanceIngressEndpoints([initialEndpoint]);
	const [primaryEndpoint] = normalizedEndpoints;
	if (!primaryEndpoint) {
		throw new Error("无法归一化初始对端入口端点。");
	}
	assertEndpointsRespectTlsPinning(normalizedEndpoints, tlsCertificateSha256Fingerprint);

	const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor({
		ingressBaseUrl,
		accessToken: pairing.accessToken,
		tlsCertificateSha256Fingerprint,
		endpointId: primaryEndpoint.id,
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
		ingressEndpoints: normalizedEndpoints,
		activeIngressEndpointId: primaryEndpoint.id,
		endpointSelectionMode: "auto_failover",
		tlsCertificateSha256Fingerprint,
		grantId: handshake.grantId,
		accessToken: pairing.accessToken,
		addedAtEpochMs: Date.now(),
	});
	clearRuntimePeerKanbanInstanceTracking(peer.persistentKanbanInstanceId);
	disconnectLivePeerTerminalForwardingsForPeer(
		peer.persistentKanbanInstanceId,
		"对端已重新配对，正在按新配置重连终端。",
	);
	await notifyPairedPeerConfigurationChanged(peer.persistentKanbanInstanceId);
	return { peer, handshake };
}

export type PairedPeerKanbanInstanceCheckResult =
	| {
			reachable: true;
			handshake: PeerKanbanInstanceIngressHandshakeResponse;
			compatibility: PeerKanbanInstanceCompatibility;
			kanbanRuntimeCodeVersionMatchesLocal: boolean;
			activeEndpointId?: string | null;
			activeBaseUrl?: string;
			roundTripLatencyMs?: number;
			transportSecurityMode?: PeerKanbanInstanceTransportSecurityMode;
	  }
	| {
			reachable: false;
			failureKind: PeerKanbanInstanceIngressRequestFailureKind;
			failureReasonCode?: PeerKanbanInstanceReachabilityFailureReasonCode;
			testedEndpointId?: string | null;
			testedBaseUrl?: string;
			message: string;
	  };

export async function checkPairedPeerKanbanInstanceRecord(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
	options: {
		explicitEndpoint?: PeerKanbanInstanceIngressEndpointEntry;
		signal?: AbortSignal;
		requestTimeoutMs?: number;
		observeAccessTokenRejection?: boolean;
		shouldObserveAccessTokenRejection?: () => boolean;
	} = {},
): Promise<PairedPeerKanbanInstanceCheckResult> {
	const baseOutbound = buildOutboundEndpointFromPairedPeerRecord(record, options.explicitEndpoint);
	const outbound: PeerKanbanInstanceIngressEndpoint =
		options.observeAccessTokenRejection === false
			? { ...baseOutbound, shouldObserveAccessTokenRejection: () => false }
			: options.shouldObserveAccessTokenRejection
				? { ...baseOutbound, shouldObserveAccessTokenRejection: options.shouldObserveAccessTokenRejection }
				: baseOutbound;
	const startedAt = Date.now();
	try {
		const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(outbound, {
			...(options.signal ? { signal: options.signal } : {}),
			requestTimeoutMs: options.requestTimeoutMs,
		});
		const roundTripLatencyMs = Math.max(0, Date.now() - startedAt);
		if (handshake.owningPersistentKanbanInstanceId !== record.persistentKanbanInstanceId) {
			return {
				reachable: false,
				failureKind: "peer_reported_error",
				failureReasonCode: "peer_ingress_rejected",
				testedEndpointId: outbound.endpointId,
				testedBaseUrl: outbound.ingressBaseUrl,
				message: "入口地址现在应答的是另一个实例；请核对地址或重新配对。",
			};
		}
		recordLastObservedOwningDisplayNameForPeer(record.persistentKanbanInstanceId, handshake.owningDisplayName);
		return {
			reachable: true,
			handshake,
			compatibility: resolvePeerKanbanInstanceCompatibility(handshake),
			kanbanRuntimeCodeVersionMatchesLocal:
				handshake.owningKanbanRuntimeCodeVersion === KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS,
			activeEndpointId: outbound.endpointId,
			activeBaseUrl: outbound.ingressBaseUrl,
			roundTripLatencyMs,
			transportSecurityMode: resolvePeerKanbanInstanceTransportSecurityMode(
				outbound.ingressBaseUrl,
				outbound.tlsCertificateSha256Fingerprint,
			),
		};
	} catch (error) {
		const failure = classifyPeerKanbanInstanceIngressRequestFailure(error, {
			ingressBaseUrl: outbound.ingressBaseUrl,
		});
		return {
			reachable: false,
			failureKind: failure.kind,
			failureReasonCode: failure.reasonCode,
			testedEndpointId: outbound.endpointId,
			testedBaseUrl: outbound.ingressBaseUrl,
			message: failure.message,
		};
	}
}

export async function checkPairedPeerKanbanInstanceByNameOrId(nameOrId: string): Promise<{
	peer: PairedPeerKanbanInstanceSummary;
	check: PairedPeerKanbanInstanceCheckResult;
}> {
	const { persistentKanbanInstanceId: peerId } = await resolvePairedPeerKanbanInstanceByNameOrId(nameOrId);
	const generation = getPeerKanbanInstanceConfigurationGeneration(peerId);
	const record = await findPairedPeerKanbanInstanceRecordWithAccessToken(peerId);
	if (!record) throw new Error("配对已移除。");
	return {
		peer: summarizePairedPeerRecord(record),
		check: await checkPairedPeerKanbanInstanceRecord(record, {
			shouldObserveAccessTokenRejection: () => getPeerKanbanInstanceConfigurationGeneration(peerId) === generation,
		}),
	};
}

export async function recheckPairedPeerKanbanInstanceByNameOrId(nameOrId: string): Promise<{
	peer: PairedPeerKanbanInstanceSummary;
	check: PairedPeerKanbanInstanceCheckResult;
	recheckTriggeredInRuntime: boolean;
}> {
	const initialRecord = await resolvePairedPeerKanbanInstanceByNameOrId(nameOrId);
	const peerId = initialRecord.persistentKanbanInstanceId;
	const recheckTriggeredInRuntime = await triggerForceRecheckPeerKanbanInstance(peerId).catch(() => false);
	// 必须在异步读取记录前捕获配置代次：若读盘期间完成重新配对（代次递增），即便读回旧令牌也不得把旧令牌的 401 算到新配对上。
	const configGenBeforeRead = getPeerKanbanInstanceConfigurationGeneration(peerId);
	const latestRecord = await findPairedPeerKanbanInstanceRecordWithAccessToken(peerId);
	if (!latestRecord) {
		throw new Error(`已配对实例「${initialRecord.displayName}」已被移除。`);
	}
	const check = await checkPairedPeerKanbanInstanceRecord(latestRecord, {
		shouldObserveAccessTokenRejection: () =>
			getPeerKanbanInstanceConfigurationGeneration(peerId) === configGenBeforeRead,
	});
	return { peer: summarizePairedPeerRecord(latestRecord), check, recheckTriggeredInRuntime };
}

export async function renamePairedPeerKanbanInstance(
	instance: string,
	displayName: string,
): Promise<PairedPeerKanbanInstanceSummary> {
	const record = await resolvePairedPeerKanbanInstanceByNameOrId(instance);
	const updated = await setPairedPeerKanbanInstanceDisplayName(record.persistentKanbanInstanceId, displayName);
	bumpPeerKanbanInstanceConfigurationGeneration(updated.persistentKanbanInstanceId);
	await notifyPairedPeerConfigurationChanged(updated.persistentKanbanInstanceId);
	return updated;
}

export async function probePairedPeerKanbanInstanceEndpointsByNameOrId(nameOrId: string): Promise<{
	peer: PairedPeerKanbanInstanceSummary;
	probes: Array<{
		endpoint: PeerKanbanInstanceIngressEndpointEntry;
		isActive: boolean;
		check: PairedPeerKanbanInstanceCheckResult;
	}>;
}> {
	const record = await resolvePairedPeerKanbanInstanceByNameOrId(nameOrId);
	const effective = resolveEffectiveEndpointOfPairedPeerRecord(record);
	const probes = await Promise.all(
		record.ingressEndpoints.map(async (endpoint) => ({
			endpoint,
			isActive: endpoint.id === effective.id,
			// 并行探测多个候选地址时，单个旧备用地址误返 401 不得触发全对端撤权清理本机离线缓存。
			check: await checkPairedPeerKanbanInstanceRecord(record, {
				explicitEndpoint: endpoint,
				observeAccessTokenRejection: false,
			}),
		})),
	);
	return { peer: summarizePairedPeerRecord(record), probes };
}

// 免重配对更新已配对实例的候选端点、活跃端点、切换模式或固定 TLS 指纹；保留既有 grant 令牌与离线看板缓存。
export async function updatePairedPeerKanbanInstanceEndpoints(
	input: UpdatePairedPeerKanbanInstanceEndpointsRequest,
): Promise<{
	peer: PairedPeerKanbanInstanceSummary;
	handshake: PeerKanbanInstanceIngressHandshakeResponse | null;
}> {
	const existing = await resolvePairedPeerKanbanInstanceByNameOrId(input.instance);
	const previousRuntimeActiveId = getRuntimeActiveIngressEndpointIdForPeer(existing.persistentKanbanInstanceId);
	const previousEffectiveEndpoint = resolveEffectiveEndpointOfPairedPeerRecord(existing);
	const nextEndpoints = input.ingressEndpoints
		? normalizePeerKanbanInstanceIngressEndpoints(input.ingressEndpoints)
		: existing.ingressEndpoints;
	const normalizedRequestedActiveId =
		input.activeIngressEndpointId !== undefined
			? normalizePeerKanbanInstanceIngressEndpointId(input.activeIngressEndpointId)
			: undefined;
	const requestedActiveId = normalizedRequestedActiveId ?? existing.activeIngressEndpointId;
	const nextActiveEndpoint =
		nextEndpoints.find((entry) => entry.id === requestedActiveId) ??
		(normalizedRequestedActiveId !== undefined ? null : (nextEndpoints[0] ?? null));
	if (!nextActiveEndpoint) {
		throw new Error(`目标活跃端点 ID「${requestedActiveId}」不在候选端点列表中。`);
	}
	const nextSelectionMode: PeerKanbanInstanceEndpointSelectionMode =
		input.endpointSelectionMode ?? existing.endpointSelectionMode;
	const allowInsecureHttpDowngrade = input.allowInsecureHttpDowngrade === true;

	const nextTlsFingerprint = resolveAndValidateTlsFingerprintForEndpointUpdate({
		existingFingerprint: existing.tlsCertificateSha256Fingerprint,
		requestedFingerprint: input.tlsCertificateSha256Fingerprint,
		nextEndpoints,
		allowInsecureHttpDowngrade,
	});

	let verifiedHandshake: PeerKanbanInstanceIngressHandshakeResponse | null = null;
	if (!input.skipHandshakeVerification) {
		// 若本次新增或修改了候选端点 URL（例如 `endpoints add` 或 `set-url`），直接核验新增/变更的端点，
		// 既避免坏的备用地址静默落盘，也避免主端点离线时无法添加可用的应急备用端点；
		// 否则（如 `endpoints use` 切活跃端点或仅改 TLS 指纹）核验新的目标活跃端点。
		const existingUrls = new Set(existing.ingressEndpoints.map((entry) => entry.baseUrl));
		const newlyAddedOrChangedEndpoints = nextEndpoints.filter((entry) => !existingUrls.has(entry.baseUrl));
		const endpointsToVerify =
			newlyAddedOrChangedEndpoints.length > 0 ? newlyAddedOrChangedEndpoints : [nextActiveEndpoint];

		for (const candidate of endpointsToVerify) {
			// 注意：此处刻意不传 persistentKanbanInstanceId，防止管理员误填另一台实例的地址收到 401 时
			// 触发 notePeerKanbanInstanceAccessTokenRejected 误删本机为原所属实例保存的离线看板缓存。
			const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor({
				ingressBaseUrl: candidate.baseUrl,
				accessToken: existing.accessToken,
				tlsCertificateSha256Fingerprint: nextTlsFingerprint,
				endpointId: candidate.id,
			});
			if (handshake.owningPersistentKanbanInstanceId !== existing.persistentKanbanInstanceId) {
				throw new Error(
					`目标端点「${candidate.label}」（${candidate.baseUrl}）应答的实例是「${handshake.owningDisplayName}」，与已配对的「${existing.displayName}」不一致，已拒绝修改。`,
				);
			}
			recordLastObservedOwningDisplayNameForPeer(existing.persistentKanbanInstanceId, handshake.owningDisplayName);
			verifiedHandshake = handshake;
		}
	}

	const updated = await mutatePairedPeerKanbanInstanceRecord(existing.persistentKanbanInstanceId, (current) => {
		// 文件锁内二次核验降级策略：防止并发开启 TLS pin 的操作被先前启动的旧明文编辑静默覆写。
		const verifiedFingerprintUnderLock = resolveAndValidateTlsFingerprintForEndpointUpdate({
			existingFingerprint: current.tlsCertificateSha256Fingerprint,
			requestedFingerprint:
				input.tlsCertificateSha256Fingerprint === undefined
					? current.tlsCertificateSha256Fingerprint
					: input.tlsCertificateSha256Fingerprint,
			nextEndpoints,
			allowInsecureHttpDowngrade,
		});
		return {
			...current,
			// 保留用户在本机编辑的显示名，不再被远端握手自报名静默覆写；远端自报名仅作内存只读对照提示。
			displayName: current.displayName,
			ingressBaseUrl: nextActiveEndpoint.baseUrl,
			ingressEndpoints: nextEndpoints,
			activeIngressEndpointId: nextActiveEndpoint.id,
			endpointSelectionMode: nextSelectionMode,
			tlsCertificateSha256Fingerprint: verifiedFingerprintUnderLock,
		};
	});

	// 推进配置代次让迟到自动探测作废；仅当用户显式切换活跃端点/模式、改动 TLS 指纹，或当前运行态 failover 端点
	// 被删改时才清除运行态覆盖——单纯编辑未使用的第三候选端点时保留已恢复的运行态路由，不把流量切回故障主端点。
	bumpPeerKanbanInstanceConfigurationGeneration(updated.persistentKanbanInstanceId);
	const previousRuntimeEndpointStillIntact =
		previousRuntimeActiveId !== null &&
		updated.ingressEndpoints.some(
			(entry) => entry.id === previousRuntimeActiveId && entry.baseUrl === previousEffectiveEndpoint.baseUrl,
		);
	const shouldPreserveRuntimeActiveOverride =
		previousRuntimeEndpointStillIntact &&
		input.activeIngressEndpointId === undefined &&
		updated.endpointSelectionMode === "auto_failover" &&
		existing.tlsCertificateSha256Fingerprint === updated.tlsCertificateSha256Fingerprint;
	if (!shouldPreserveRuntimeActiveOverride) {
		setRuntimeActiveIngressEndpointIdForPeer(updated.persistentKanbanInstanceId, null);
	}

	const nextEffectiveEndpoint = resolveEffectiveEndpointOfPairedPeerRecord(updated);
	const effectiveEndpointOrTlsChanged =
		previousEffectiveEndpoint.baseUrl !== nextEffectiveEndpoint.baseUrl ||
		existing.tlsCertificateSha256Fingerprint !== updated.tlsCertificateSha256Fingerprint;
	if (effectiveEndpointOrTlsChanged) {
		disconnectLivePeerTerminalForwardingsForPeer(
			updated.persistentKanbanInstanceId,
			"对端入口端点或 TLS 配置已切换，正在按新配置重连终端。",
		);
	}
	await notifyPairedPeerConfigurationChanged(updated.persistentKanbanInstanceId);
	return { peer: summarizePairedPeerRecord(updated), handshake: verifiedHandshake };
}

export async function listPairedPeerKanbanInstancesWithLiveStatus(): Promise<PairedPeerKanbanInstanceLiveStatus[]> {
	const records = await listPairedPeerKanbanInstanceRecordsWithAccessToken();
	return records.map((record) => {
		const summary = summarizePairedPeerRecord(record);
		const live = getRuntimePeerKanbanInstanceLiveObservation(record.persistentKanbanInstanceId);
		const effectiveEndpoint = resolveEffectiveEndpointOfPairedPeerRecord(record);
		const liveMatchedEndpoint = live?.activeEndpointId
			? record.ingressEndpoints.find((entry) => entry.id === live.activeEndpointId)
			: undefined;
		const resolvedEndpoint = liveMatchedEndpoint ?? effectiveEndpoint;
		const resolvedBaseUrl = liveMatchedEndpoint
			? (live?.activeEndpointBaseUrl ?? liveMatchedEndpoint.baseUrl)
			: effectiveEndpoint.baseUrl;
		return {
			peer: summary,
			reachabilityStatus: live?.reachabilityStatus ?? "unknown",
			reachabilityFailureReasonCode: live?.reachabilityFailureReasonCode ?? null,
			reachabilityMessage: live?.reachabilityMessage ?? null,
			lastSuccessfulReadAtEpochMs: live?.lastSuccessfulReadAtEpochMs ?? null,
			activeIngressEndpointId: resolvedEndpoint.id,
			activeIngressEndpointLabel: resolvedEndpoint.label,
			activeIngressEndpointBaseUrl: resolvedBaseUrl,
			transportSecurityMode: resolvePeerKanbanInstanceTransportSecurityMode(
				resolvedBaseUrl,
				record.tlsCertificateSha256Fingerprint,
			),
			activeStateTransport: live?.activeStateTransport ?? "disconnected",
			grantedPermissionLevel: live?.grantedPermissionLevel ?? null,
			acceptsNewTasksFromPeerInstances: live?.acceptsNewTasksFromPeerInstances ?? null,
			releasesTasksToPeerInstances: live?.releasesTasksToPeerInstances ?? null,
			acceptsPeerFileTransfers: live?.acceptsPeerFileTransfers ?? null,
			peerProtocolVersionCompatible: live?.peerProtocolVersionCompatible ?? null,
			lastObservedRoundTripLatencyMs: live?.lastObservedRoundTripLatencyMs ?? null,
			lastObservedOwningDisplayName: getLastObservedOwningDisplayNameForPeer(record.persistentKanbanInstanceId),
		};
	});
}
