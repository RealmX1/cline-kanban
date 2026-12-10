import { z } from "zod";
import {
	normalizePeerKanbanInstanceTlsCertificateSha256Fingerprint,
	type PairedPeerKanbanInstanceSummary,
	type PeerKanbanInstanceEndpointSelectionMode,
	type PeerKanbanInstanceIngressEndpointEntry,
	type PeerKanbanInstanceIngressEndpointKind,
	peerKanbanInstanceEndpointSelectionModeSchema,
	peerKanbanInstanceIngressEndpointEntrySchema,
	peerKanbanInstanceTlsCertificateSha256FingerprintSchema,
	persistentKanbanInstanceIdSchema,
} from "../core/peer-kanban-instance-access-contract";
import { createPeerKanbanInstanceAccessJsonDocumentStore } from "./peer-kanban-instance-access-json-document-store";
import { selectEffectivePeerIngressEndpoint } from "./peer-kanban-instance-active-endpoint-registry";
import { isLoopbackHostname } from "./peer-kanban-instance-ingress-tls-transport";

// 来访实例侧：本机已配对、可以拨出去访问的所属实例。文档含令牌明文，权限 0600，
// 令牌只在本模块内向出站请求暴露，任何对外视图（CLI、tRPC、日志）都只给 summary。

const persistedPairedPeerRecordSchema = z.object({
	persistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	displayName: z.string(),
	ingressBaseUrl: z.string(),
	ingressEndpoints: z.array(peerKanbanInstanceIngressEndpointEntrySchema).min(1).optional(),
	activeIngressEndpointId: z.string().min(1).optional(),
	endpointSelectionMode: peerKanbanInstanceEndpointSelectionModeSchema.optional(),
	tlsCertificateSha256Fingerprint: peerKanbanInstanceTlsCertificateSha256FingerprintSchema.nullable().optional(),
	grantId: z.string(),
	accessToken: z.string().min(32),
	addedAtEpochMs: z.number(),
});
type PersistedPairedPeerRecord = z.infer<typeof persistedPairedPeerRecordSchema>;

export interface PairedPeerKanbanInstanceRecordWithAccessToken {
	persistentKanbanInstanceId: string;
	displayName: string;
	ingressBaseUrl: string;
	ingressEndpoints?: PeerKanbanInstanceIngressEndpointEntry[];
	activeIngressEndpointId?: string;
	endpointSelectionMode?: PeerKanbanInstanceEndpointSelectionMode;
	tlsCertificateSha256Fingerprint?: string | null;
	grantId: string;
	accessToken: string;
	addedAtEpochMs: number;
}

export interface NormalizedPairedPeerKanbanInstanceRecordWithAccessToken
	extends PairedPeerKanbanInstanceRecordWithAccessToken {
	ingressEndpoints: PeerKanbanInstanceIngressEndpointEntry[];
	activeIngressEndpointId: string;
	endpointSelectionMode: PeerKanbanInstanceEndpointSelectionMode;
	tlsCertificateSha256Fingerprint: string | null;
}

const pairedPeerDocumentSchema = z.object({
	schemaVersion: z.literal(1),
	peers: z.array(persistedPairedPeerRecordSchema),
});

const pairedPeerStore = createPeerKanbanInstanceAccessJsonDocumentStore({
	fileName: "paired-peer-kanban-instances.json",
	schema: pairedPeerDocumentSchema,
	createDefault: () => ({ schemaVersion: 1 as const, peers: [] }),
	fileMode: 0o600,
});

// 入口地址只接受 http(s)，去掉末尾斜杠；不带路径、查询或凭据，避免把令牌之外的秘密塞进 URL。
export function normalizePeerKanbanInstanceIngressBaseUrl(rawUrl: string): string {
	let url: URL;
	try {
		url = new URL(rawUrl.trim());
	} catch {
		throw new Error(`对端入口地址不是合法 URL：${rawUrl}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("对端入口地址只支持 http 或 https。");
	if (url.username || url.password) throw new Error("对端入口地址不能内嵌用户名或密码。");
	if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
		throw new Error("对端入口地址只写到主机和端口，不带路径或查询。");
	}
	return `${url.protocol}//${url.host}`;
}

export function inferPeerKanbanInstanceIngressEndpointKind(baseUrl: string): PeerKanbanInstanceIngressEndpointKind {
	try {
		const host = new URL(baseUrl).hostname
			.trim()
			.toLowerCase()
			.replace(/^\[|\]$/gu, "");
		if (isLoopbackHostname(host)) return "local_tunnel";
		const tailnetMatch = /^100\.(\d{1,3})\./u.exec(host);
		if (tailnetMatch !== null && Number(tailnetMatch[1]) >= 64 && Number(tailnetMatch[1]) <= 127) {
			return "tailnet_direct";
		}
		return "direct_network";
	} catch {
		return "custom";
	}
}

export function defaultLabelForPeerKanbanInstanceIngressEndpointKind(
	kind: PeerKanbanInstanceIngressEndpointKind,
): string {
	if (kind === "local_tunnel") return "本地转发隧道";
	if (kind === "tailnet_direct") return "Tailscale 直连";
	if (kind === "direct_network") return "网络直连";
	return "默认入口";
}

export function normalizePeerKanbanInstanceIngressEndpointId(rawId: string): string {
	const normalized = rawId
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 40);
	if (!normalized) throw new Error("端点 ID 不能为空，且只能包含字母、数字、连字符或下划线。");
	return normalized;
}

export function normalizePeerKanbanInstanceIngressEndpoints(
	rawEndpoints: readonly PeerKanbanInstanceIngressEndpointEntry[],
): PeerKanbanInstanceIngressEndpointEntry[] {
	if (rawEndpoints.length === 0) {
		throw new Error("每个已配对实例至少需要保留 1 个入口端点。");
	}
	const seenIds = new Set<string>();
	const seenUrls = new Set<string>();
	const normalized: PeerKanbanInstanceIngressEndpointEntry[] = [];
	for (const entry of rawEndpoints) {
		const id = normalizePeerKanbanInstanceIngressEndpointId(entry.id);
		if (seenIds.has(id)) {
			throw new Error(`端点 ID 重复：${id}`);
		}
		seenIds.add(id);
		const baseUrl = normalizePeerKanbanInstanceIngressBaseUrl(entry.baseUrl);
		if (seenUrls.has(baseUrl)) {
			throw new Error(`端点地址重复：${baseUrl}`);
		}
		seenUrls.add(baseUrl);
		const kind = entry.kind ?? inferPeerKanbanInstanceIngressEndpointKind(baseUrl);
		const label = entry.label.trim().slice(0, 60) || defaultLabelForPeerKanbanInstanceIngressEndpointKind(kind);
		normalized.push({ id, label, baseUrl, kind });
	}
	return normalized;
}

export function normalizePairedPeerRecord(
	record: PersistedPairedPeerRecord | PairedPeerKanbanInstanceRecordWithAccessToken,
): NormalizedPairedPeerKanbanInstanceRecordWithAccessToken {
	const fallbackBaseUrl = normalizePeerKanbanInstanceIngressBaseUrl(record.ingressBaseUrl);
	const rawEndpoints =
		record.ingressEndpoints && record.ingressEndpoints.length > 0
			? record.ingressEndpoints
			: [
					{
						id: "default",
						label: defaultLabelForPeerKanbanInstanceIngressEndpointKind(
							inferPeerKanbanInstanceIngressEndpointKind(fallbackBaseUrl),
						),
						baseUrl: fallbackBaseUrl,
						kind: inferPeerKanbanInstanceIngressEndpointKind(fallbackBaseUrl),
					},
				];
	const ingressEndpoints = normalizePeerKanbanInstanceIngressEndpoints(rawEndpoints);
	const [firstEndpoint] = ingressEndpoints;
	if (!firstEndpoint) {
		throw new Error("每个已配对实例至少需要保留 1 个入口端点。");
	}
	const requestedActiveId = record.activeIngressEndpointId;
	const activeEndpoint =
		(requestedActiveId ? ingressEndpoints.find((entry) => entry.id === requestedActiveId) : undefined) ??
		ingressEndpoints.find((entry) => entry.baseUrl === fallbackBaseUrl) ??
		firstEndpoint;
	const tlsCertificateSha256Fingerprint = record.tlsCertificateSha256Fingerprint
		? normalizePeerKanbanInstanceTlsCertificateSha256Fingerprint(record.tlsCertificateSha256Fingerprint)
		: null;
	return {
		persistentKanbanInstanceId: record.persistentKanbanInstanceId,
		displayName: record.displayName,
		ingressBaseUrl: activeEndpoint.baseUrl,
		ingressEndpoints,
		activeIngressEndpointId: activeEndpoint.id,
		endpointSelectionMode: record.endpointSelectionMode ?? "auto_failover",
		tlsCertificateSha256Fingerprint,
		grantId: record.grantId,
		accessToken: record.accessToken,
		addedAtEpochMs: record.addedAtEpochMs,
	};
}

export function summarizePairedPeerRecord(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
): PairedPeerKanbanInstanceSummary {
	const { accessToken: _accessToken, ...summary } = record;
	return summary;
}

export function resolveEffectiveEndpointOfPairedPeerRecord(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
): PeerKanbanInstanceIngressEndpointEntry {
	const normalized = normalizePairedPeerRecord(record);
	return selectEffectivePeerIngressEndpoint({
		persistentKanbanInstanceId: normalized.persistentKanbanInstanceId,
		endpointSelectionMode: normalized.endpointSelectionMode,
		activeIngressEndpointId: normalized.activeIngressEndpointId,
		ingressEndpoints: normalized.ingressEndpoints,
	});
}

export function buildOutboundEndpointFromPairedPeerRecord(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
	explicitEndpoint?: PeerKanbanInstanceIngressEndpointEntry,
): {
	ingressBaseUrl: string;
	endpointId: string;
	endpointLabel: string;
	accessToken: string;
	persistentKanbanInstanceId: string;
	tlsCertificateSha256Fingerprint: string | null;
} {
	const normalized = normalizePairedPeerRecord(record);
	const chosen = explicitEndpoint ?? resolveEffectiveEndpointOfPairedPeerRecord(normalized);
	return {
		ingressBaseUrl: chosen.baseUrl,
		endpointId: chosen.id,
		endpointLabel: chosen.label,
		accessToken: normalized.accessToken,
		persistentKanbanInstanceId: normalized.persistentKanbanInstanceId,
		tlsCertificateSha256Fingerprint: normalized.tlsCertificateSha256Fingerprint,
	};
}

export async function listPairedPeerKanbanInstances(): Promise<PairedPeerKanbanInstanceSummary[]> {
	return (await pairedPeerStore.read()).peers.map((record) =>
		summarizePairedPeerRecord(normalizePairedPeerRecord(record)),
	);
}

export async function listPairedPeerKanbanInstanceRecordsWithAccessToken(): Promise<
	NormalizedPairedPeerKanbanInstanceRecordWithAccessToken[]
> {
	return (await pairedPeerStore.read()).peers.map(normalizePairedPeerRecord);
}

export async function findPairedPeerKanbanInstanceRecordWithAccessToken(
	persistentKanbanInstanceId: string,
): Promise<NormalizedPairedPeerKanbanInstanceRecordWithAccessToken | null> {
	const found = (await pairedPeerStore.read()).peers.find(
		(record) => record.persistentKanbanInstanceId === persistentKanbanInstanceId,
	);
	return found ? normalizePairedPeerRecord(found) : null;
}

// 同一所属实例重新配对（新 grant、新地址）时整条替换。
export async function upsertPairedPeerKanbanInstance(
	record: PersistedPairedPeerRecord,
): Promise<PairedPeerKanbanInstanceSummary> {
	const normalized = normalizePairedPeerRecord(persistedPairedPeerRecordSchema.parse(record));
	return await pairedPeerStore.mutate((current) => ({
		document: {
			schemaVersion: 1 as const,
			peers: [
				...current.peers.filter(
					(existing) => existing.persistentKanbanInstanceId !== normalized.persistentKanbanInstanceId,
				),
				normalized,
			],
		},
		result: summarizePairedPeerRecord(normalized),
	}));
}

export async function mutatePairedPeerKanbanInstanceRecord(
	persistentKanbanInstanceId: string,
	mutateRecord: (
		current: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken,
	) => PersistedPairedPeerRecord | PairedPeerKanbanInstanceRecordWithAccessToken,
): Promise<NormalizedPairedPeerKanbanInstanceRecordWithAccessToken> {
	return await pairedPeerStore.mutate((current) => {
		const index = current.peers.findIndex((item) => item.persistentKanbanInstanceId === persistentKanbanInstanceId);
		if (index < 0 || !current.peers[index]) {
			throw new Error(`没有 ID 为「${persistentKanbanInstanceId}」的已配对实例。`);
		}
		const existing = normalizePairedPeerRecord(current.peers[index]);
		const updated = normalizePairedPeerRecord(persistedPairedPeerRecordSchema.parse(mutateRecord(existing)));
		const nextPeers = [...current.peers];
		nextPeers[index] = updated;
		return {
			document: { schemaVersion: 1 as const, peers: nextPeers },
			result: updated,
		};
	});
}

export function normalizePairedPeerKanbanInstanceDisplayName(displayName: string): string {
	const normalized = displayName
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, 80);
	if (!normalized) throw new Error("已配对实例的显示名不能为空。");
	return normalized;
}

export async function setPairedPeerKanbanInstanceDisplayName(
	persistentKanbanInstanceId: string,
	displayName: string,
): Promise<PairedPeerKanbanInstanceSummary> {
	const normalizedDisplayName = normalizePairedPeerKanbanInstanceDisplayName(displayName);
	const updated = await mutatePairedPeerKanbanInstanceRecord(persistentKanbanInstanceId, (current) => ({
		...current,
		displayName: normalizedDisplayName,
	}));
	return summarizePairedPeerRecord(updated);
}

export async function removePairedPeerKanbanInstance(persistentKanbanInstanceId: string): Promise<boolean> {
	return await pairedPeerStore.mutate((current) => {
		const remaining = current.peers.filter(
			(record) => record.persistentKanbanInstanceId !== persistentKanbanInstanceId,
		);
		if (remaining.length === current.peers.length) return { document: null, result: false };
		return { document: { schemaVersion: 1 as const, peers: remaining }, result: true };
	});
}

// 按显示名或实例 ID 找对端：CLI 的 `--instance` 两种写法都接受；显示名重名时要求改用 ID。
export async function resolvePairedPeerKanbanInstanceByNameOrId(
	nameOrId: string,
): Promise<NormalizedPairedPeerKanbanInstanceRecordWithAccessToken> {
	const wanted = nameOrId.trim();
	const peers = (await pairedPeerStore.read()).peers.map(normalizePairedPeerRecord);
	const byId = peers.find((record) => record.persistentKanbanInstanceId === wanted);
	if (byId) return byId;
	const byName = peers.filter((record) => record.displayName.toLowerCase() === wanted.toLowerCase());
	if (byName.length === 1 && byName[0]) return byName[0];
	if (byName.length > 1) {
		throw new Error(`有 ${byName.length} 个已配对实例都叫「${wanted}」，请改用实例 ID。`);
	}
	throw new Error(`没有名为或 ID 为「${wanted}」的已配对实例；用 kanban instance peer list 查看。`);
}
