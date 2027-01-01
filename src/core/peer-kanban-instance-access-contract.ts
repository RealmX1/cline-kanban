import { z } from "zod";
import { getRuntimeLaunchSupportedAgentCatalog } from "./agent-catalog";
import { PERSISTENT_KANBAN_INSTANCE_ID_PATTERN } from "./peer-kanban-instance-qualified-workspace-id";
import { type RuntimeAgentId, runtimeAgentIdSchema } from "./runtime-agent-id-schema";

const PEER_ADVERTISED_LAUNCH_SUPPORTED_AGENT_ID_SET = new Set<RuntimeAgentId>(
	getRuntimeLaunchSupportedAgentCatalog().map((entry) => entry.id),
);

// 跨实例协议 v1 的向前兼容 Agent ID 解析：只接受当前可启动目录内的 Agent ID（排除已退役的 cline、
// 未开放启动的 gemini / opencode，以及较新所属实例新增的未知 Agent ID）。来访方不能因此整包拒绝握手或
// 丢弃状态流帧——非可启动/未知默认 Agent 降级为 null，非可启动/未知已安装项过滤忽略。
export const peerAdvertisedDefaultAgentIdWireSchema = z
	.string()
	.nullable()
	.transform((value): RuntimeAgentId | null => {
		if (value === null) return null;
		const parsed = runtimeAgentIdSchema.safeParse(value);
		return parsed.success && PEER_ADVERTISED_LAUNCH_SUPPORTED_AGENT_ID_SET.has(parsed.data) ? parsed.data : null;
	})
	.optional();

export const peerAdvertisedInstalledAgentIdsWireSchema = z
	.array(z.string())
	.transform((values): RuntimeAgentId[] => {
		const seen = new Set<RuntimeAgentId>();
		const filtered: RuntimeAgentId[] = [];
		for (const value of values) {
			const parsed = runtimeAgentIdSchema.safeParse(value);
			if (
				!parsed.success ||
				!PEER_ADVERTISED_LAUNCH_SUPPORTED_AGENT_ID_SET.has(parsed.data) ||
				seen.has(parsed.data)
			) {
				continue;
			}
			seen.add(parsed.data);
			filtered.push(parsed.data);
		}
		return filtered;
	})
	.optional();

// 跨实例访问（peer instance access）的契约。术语：
// - 所属实例（owning instance）：任务与会话所在、保存权威状态并执行写操作的实例。
// - 来访实例（accessor instance）：持有所属实例签发的 grant、经对端入口访问它的实例。
// - grant 是单向的：A 能访问 B 不代表 B 能访问 A；撤销只影响这一个方向。

// 握手双方协议号不同即视为不兼容（只显示目录、不转发操作）。可转发 procedure 的契约发生不兼容变化时递增。
// v1 的内容以首次部署为准：首次部署之前的改动（例如最高档改名为 act_as_user）直接改 v1，不递增。
export const PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION = 1;
// 来访实例发往对端入口的每个请求都带自己的协议号；所属实例对协议号不一致的请求只放行握手与项目目录。
export const PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME =
	"x-kanban-peer-instance-access-protocol-version";

export const persistentKanbanInstanceIdSchema = z.string().regex(PERSISTENT_KANBAN_INSTANCE_ID_PATTERN);

// 端到端 TLS 证书 DER SHA-256 指纹：64 位小写十六进制。
export const PEER_KANBAN_INSTANCE_TLS_CERT_SHA256_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;
export const peerKanbanInstanceTlsCertificateSha256FingerprintSchema = z
	.string()
	.regex(PEER_KANBAN_INSTANCE_TLS_CERT_SHA256_FINGERPRINT_PATTERN);

// 允许用户输入带冒号或大小写的指纹（如 openssl 输出格式），归一化为 64 位小写 hex。
export function normalizePeerKanbanInstanceTlsCertificateSha256Fingerprint(rawFingerprint: string): string {
	const normalized = rawFingerprint
		.trim()
		.replace(/^sha256:/iu, "")
		.replace(/[:\s-]+/gu, "")
		.toLowerCase();
	if (!PEER_KANBAN_INSTANCE_TLS_CERT_SHA256_FINGERPRINT_PATTERN.test(normalized)) {
		throw new Error("TLS 证书 SHA-256 指纹格式无效：需要 64 位十六进制字符（可含冒号分隔）。");
	}
	return normalized;
}

export const PEER_KANBAN_INSTANCE_REACHABILITY_FAILURE_REASON_CODES = [
	"local_tunnel_port_not_listening",
	"tunnel_upstream_unreachable",
	"tls_certificate_mismatch",
	"tls_handshake_failed",
	"remote_port_refused",
	"connection_timeout",
	"network_or_dns_unreachable",
	"access_token_rejected",
	"protocol_version_mismatch",
	"peer_ingress_rejected",
	"unknown_unreachable",
] as const;
export const peerKanbanInstanceReachabilityFailureReasonCodeSchema = z.enum(
	PEER_KANBAN_INSTANCE_REACHABILITY_FAILURE_REASON_CODES,
);
export type PeerKanbanInstanceReachabilityFailureReasonCode = z.infer<
	typeof peerKanbanInstanceReachabilityFailureReasonCodeSchema
>;

export const PEER_KANBAN_INSTANCE_TRANSPORT_SECURITY_MODES = [
	"plaintext_http",
	"tls_pinned_cert",
	"tls_system_ca",
] as const;
export const peerKanbanInstanceTransportSecurityModeSchema = z.enum(PEER_KANBAN_INSTANCE_TRANSPORT_SECURITY_MODES);
export type PeerKanbanInstanceTransportSecurityMode = z.infer<typeof peerKanbanInstanceTransportSecurityModeSchema>;

export const PEER_KANBAN_INSTANCE_STATE_TRANSPORTS = ["state_stream_ws", "http_polling", "disconnected"] as const;
export const peerKanbanInstanceStateTransportSchema = z.enum(PEER_KANBAN_INSTANCE_STATE_TRANSPORTS);
export type PeerKanbanInstanceStateTransport = z.infer<typeof peerKanbanInstanceStateTransportSchema>;

export const PEER_KANBAN_INSTANCE_INGRESS_ENDPOINT_KINDS = [
	"local_tunnel",
	"tailnet_direct",
	"direct_network",
	"custom",
] as const;
export const peerKanbanInstanceIngressEndpointKindSchema = z.enum(PEER_KANBAN_INSTANCE_INGRESS_ENDPOINT_KINDS);
export type PeerKanbanInstanceIngressEndpointKind = z.infer<typeof peerKanbanInstanceIngressEndpointKindSchema>;

export const peerKanbanInstanceIngressEndpointEntrySchema = z.object({
	id: z.string().min(1).max(40),
	label: z.string().min(1).max(60),
	baseUrl: z.string().min(1),
	kind: peerKanbanInstanceIngressEndpointKindSchema.default("custom"),
});
export type PeerKanbanInstanceIngressEndpointEntry = z.infer<typeof peerKanbanInstanceIngressEndpointEntrySchema>;

export const PEER_KANBAN_INSTANCE_ENDPOINT_SELECTION_MODES = ["manual", "auto_failover"] as const;
export const peerKanbanInstanceEndpointSelectionModeSchema = z.enum(PEER_KANBAN_INSTANCE_ENDPOINT_SELECTION_MODES);
export type PeerKanbanInstanceEndpointSelectionMode = z.infer<typeof peerKanbanInstanceEndpointSelectionModeSchema>;

// 三档权限，逐级包含。档位只管「能做什么」；「标记来源」与档位无关，所属实例对每一次来访写操作都记下来源
//（来访记录，见 peer-kanban-instance-ingress-access-log.ts）。operate 与 act_as_user 的分界是「所属机器的 agent
// 能不能看到操作来自别的设备」：
// - operate 经看板自己的渠道下指令，agent 能看到来源（消息正文前的来源行、Queue 来源）；
// - act_as_user 在 agent 自己的交互里替所属用户出手（直接键入任务终端、答复 agent 的提问与工具权限请求），
//   agent 看不到来源，视同用户本人；批准一次工具调用或向 TUI 键入都等于在所属机器上执行命令。
export const PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS = ["read", "operate", "act_as_user"] as const;
export const peerKanbanInstanceAccessPermissionLevelSchema = z.enum(PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS);
export type PeerKanbanInstanceAccessPermissionLevel = z.infer<typeof peerKanbanInstanceAccessPermissionLevelSchema>;

// 给人看的一句话含义：CLI 帮助与 grant 列表都用它，文档的权限表与此一致。
export const PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVEL_SUMMARIES: Readonly<
	Record<PeerKanbanInstanceAccessPermissionLevel, string>
> = {
	read: "只读：查卡、读历史、看看板与 diff",
	operate: "操作：经看板下指令（发消息、建卡、编辑、状态操作），所属实例标出来自哪台设备",
	act_as_user:
		"视同本人：另加直接操作任务终端、答复 agent 的提问与工具权限请求；agent 看不到这些操作的来源，视同用户本人（所属实例仍记下是哪台设备做的）",
};

export function doesPeerKanbanInstanceAccessPermissionLevelSatisfy(
	granted: PeerKanbanInstanceAccessPermissionLevel,
	required: PeerKanbanInstanceAccessPermissionLevel,
): boolean {
	return (
		PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS.indexOf(granted) >=
		PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS.indexOf(required)
	);
}

export const persistentKanbanInstanceIdentitySchema = z.object({
	persistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	displayName: z.string().min(1).max(80),
	createdAtEpochMs: z.number(),
});
export type PersistentKanbanInstanceIdentity = z.infer<typeof persistentKanbanInstanceIdentitySchema>;

export const peerKanbanInstanceIngressTlsSettingsSchema = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("none") }),
	z.object({ mode: z.literal("self_signed") }),
	z.object({
		mode: z.literal("custom_files"),
		certFilePath: z.string().min(1),
		keyFilePath: z.string().min(1),
	}),
]);
export type PeerKanbanInstanceIngressTlsSettings = z.infer<typeof peerKanbanInstanceIngressTlsSettingsSchema>;

export const peerKanbanInstanceIngressListenerSettingsSchema = z.object({
	host: z.string().min(1),
	port: z.number().int().min(1).max(65535),
	// 缺省按 none（明文 HTTP）处理，向后兼容旧设置文件；经中转 VPS 传输时应启用 self_signed 或 custom_files。
	tls: peerKanbanInstanceIngressTlsSettingsSchema.optional(),
});
export type PeerKanbanInstanceIngressListenerSettings = z.infer<typeof peerKanbanInstanceIngressListenerSettingsSchema>;

export function isPeerKanbanInstanceIngressListenerTlsEnabled(
	listener: PeerKanbanInstanceIngressListenerSettings | null | undefined,
): boolean {
	return listener?.tls !== undefined && listener.tls.mode !== "none";
}

export const peerKanbanInstanceFileExchangeCapabilitiesSchema = z.object({
	version: z.literal(1),
	acceptsPeerFileTransfers: z.boolean(),
	maxTransferBytes: z.number().int().positive(),
});
export type PeerKanbanInstanceFileExchangeCapabilities = z.infer<
	typeof peerKanbanInstanceFileExchangeCapabilitiesSchema
>;

export const peerKanbanInstanceAccessLocalSettingsSchema = z.object({
	// 「能否接收新任务」与访问权限是两个独立维度：关着时即使来访方有 operate 也拒绝建卡。
	acceptsNewTasksFromPeerInstances: z.boolean(),
	// 「是否允许别的实例把这里的任务认领走」，同样与权限档位独立：关着时即使来访方有 operate 也拒绝新的认领请求
	//（已受理的迁出照常完成或由所属用户取消）。旧设置文件没有这个字段，按关处理。
	releasesTasksToPeerInstances: z.boolean().default(false),
	// 「是否允许已配对对端向本实例推送文件（Task Inbox / Workspace Inbox）」：与权限档位独立，默认关闭。
	acceptsPeerFileTransfers: z.boolean().default(false),
	// 与接收新任务、访问授权独立。缺省（含旧配置）拒绝。
	acceptsDelegations: z.boolean().optional(),
	// null = 不开对端入口。经本机管理接口修改时立即生效；runtime 没在跑时直接改文件，下次启动生效。
	ingressListener: peerKanbanInstanceIngressListenerSettingsSchema.nullable(),
});
export type PeerKanbanInstanceAccessLocalSettings = z.infer<typeof peerKanbanInstanceAccessLocalSettingsSchema>;

// 所属实例侧的 grant 视图：永不包含令牌或其哈希。
export const issuedPeerKanbanInstanceAccessGrantSummarySchema = z.object({
	grantId: z.string(),
	accessorDisplayNameDeclaredAtIssue: z.string(),
	// 首次握手时绑定；绑定后同一令牌换一个实例身份来访会被拒绝。
	boundAccessorPersistentKanbanInstanceId: persistentKanbanInstanceIdSchema.nullable(),
	boundAccessorDisplayName: z.string().nullable(),
	permissionLevel: peerKanbanInstanceAccessPermissionLevelSchema,
	issuedAtEpochMs: z.number(),
	revokedAtEpochMs: z.number().nullable(),
});
export type IssuedPeerKanbanInstanceAccessGrantSummary = z.infer<
	typeof issuedPeerKanbanInstanceAccessGrantSummarySchema
>;

// 配对码：所属实例签发 grant 时一次性输出，经既有管理渠道（SSH 等）带到来访实例。含令牌明文，只显示一次。
export const peerKanbanInstancePairingCodePayloadSchema = z.object({
	pairingCodeVersion: z.literal(1),
	owningPersistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	owningDisplayName: z.string(),
	grantId: z.string(),
	accessToken: z.string().min(32),
	// 所属实例启用了端到端 TLS 入口时携带证书 DER SHA-256 指纹，供来访实例固定（pin）防中转窃听/MITM。
	tlsCertificateSha256Fingerprint: peerKanbanInstanceTlsCertificateSha256FingerprintSchema.optional(),
});
export type PeerKanbanInstancePairingCodePayload = z.infer<typeof peerKanbanInstancePairingCodePayloadSchema>;

export function encodePeerKanbanInstancePairingCode(payload: PeerKanbanInstancePairingCodePayload): string {
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodePeerKanbanInstancePairingCode(pairingCode: string): PeerKanbanInstancePairingCodePayload {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(pairingCode.trim(), "base64url").toString("utf8"));
	} catch {
		throw new Error("配对码无法解析：请完整复制所属实例输出的配对码。");
	}
	const result = peerKanbanInstancePairingCodePayloadSchema.safeParse(parsed);
	if (!result.success) throw new Error("配对码内容不完整或版本不受支持。");
	return result.data;
}

// 来访实例侧的对端视图：永不包含令牌。
export const pairedPeerKanbanInstanceSummarySchema = z.object({
	persistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	displayName: z.string(),
	// 兼容旧字段：始终等于当前激活端点的 baseUrl。
	ingressBaseUrl: z.string(),
	// 单对端有序候选端点列表（按优先级排列）；旧数据缺省时读侧归一化为单条目列表。
	ingressEndpoints: z.array(peerKanbanInstanceIngressEndpointEntrySchema).min(1).optional(),
	// 当前持久首选/生效端点 ID（manual 模式下固定使用，auto_failover 模式下作为粘性初始端点）。
	activeIngressEndpointId: z.string().min(1).optional(),
	endpointSelectionMode: peerKanbanInstanceEndpointSelectionModeSchema.optional(),
	// 固定的端到端 TLS 证书 SHA-256 指纹；null 表示未 pin（走明文 HTTP 或系统 CA）。
	tlsCertificateSha256Fingerprint: peerKanbanInstanceTlsCertificateSha256FingerprintSchema.nullable().optional(),
	grantId: z.string(),
	addedAtEpochMs: z.number(),
});
export type PairedPeerKanbanInstanceSummary = z.infer<typeof pairedPeerKanbanInstanceSummarySchema>;

// 握手：来访实例向所属实例的对端入口报上自己的持久身份，所属实例回报自己的身份、授予的档位和当前设置。
// 来访方自报的显示名只作为 grant 列表里的参考信息，不进消息来源行；仍然压成单行，避免存进一段带换行的文本。
const selfReportedSingleLineDisplayNameSchema = z
	.string()
	.transform((value) =>
		value
			.replace(/\p{Cc}+/gu, " ")
			.replace(/\s+/gu, " ")
			.trim()
			.slice(0, 80),
	)
	.pipe(z.string().min(1));

export const peerKanbanInstanceIngressHandshakeRequestSchema = z.object({
	accessorPersistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	accessorDisplayName: selfReportedSingleLineDisplayNameSchema,
	accessorPeerProtocolVersion: z.number().int(),
	accessorKanbanRuntimeCodeVersion: z.string(),
});
export type PeerKanbanInstanceIngressHandshakeRequest = z.infer<typeof peerKanbanInstanceIngressHandshakeRequestSchema>;

/** 只供本人浏览器打开看板。拒绝 URL 解析器折叠路径、移除凭据后才得到的 origin。 */
export function isCockpitBrowserOrigin(raw: string): boolean {
	if (!URL.canParse(raw)) return false;
	const url = new URL(raw);
	if (url.protocol !== "https:" || (raw !== url.origin && raw !== `${url.origin}/`)) return false;
	const host = url.hostname.replace(/\.$/u, "");
	return (
		host !== "localhost" &&
		!host.endsWith(".localhost") &&
		!host.startsWith("127.") &&
		host !== "0.0.0.0" &&
		host !== "[::]" &&
		host !== "[::ffff:0:0]" &&
		host !== "[::1]" &&
		!/^\[::(?:ffff:)?7f[0-9a-f]{2}:/u.test(host)
	);
}

export const peerKanbanInstanceIngressHandshakeResponseSchema = z.object({
	owningPersistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	owningDisplayName: z.string(),
	owningPeerProtocolVersion: z.number().int(),
	owningKanbanRuntimeCodeVersion: z.string(),
	supportsTaskVisualizationRead: z.boolean().optional(),
	supportsTaskWorkspaceFiles: z.boolean().optional(),
	supportsTaskInterruptionDetails: z.boolean().optional(),
	supportsTaskEvidenceSearch: z.boolean().optional(),
	supportsTaskSubtitle: z.boolean().optional(),
	supportsGitRepositoryInfo: z.boolean().optional(),
	supportsTaskEvidenceFilter: z.boolean().optional(),
	supportsTaskDeployment: z.boolean().optional(),
	grantId: z.string(),
	grantedPermissionLevel: peerKanbanInstanceAccessPermissionLevelSchema,
	acceptsNewTasksFromPeerInstances: z.boolean(),
	supportsTaskTopics: z.boolean().optional(),
	supportsDeviceActivity: z.boolean().optional(),
	supportsCockpit: z.boolean().optional(),
	supportsProjectCreation: z.boolean().optional(),
	// 仅已配对的本人驾驶舱清单及对话请求。旧端忽略此字段，非法链接不妨碍其余能力协商。
	cockpitHost: z
		.object({
			configured: z.boolean(),
			supportsConversation: z.boolean().optional().catch(undefined),
			browserOrigin: z.string().refine(isCockpitBrowserOrigin).optional().catch(undefined),
		})
		.optional()
		.catch(undefined),
	supportsDeviceAccountUsage: z.boolean().optional(),
	// 不认识跨实例认领的所属实例不会报这个字段，也不会受理认领。
	releasesTasksToPeerInstances: z.boolean().default(false),
	// 不认识跨实例文件传输的所属实例不会报这两个字段，来访端预检据此区分「未升级」与「开关关闭」。
	acceptsPeerFileTransfers: z.boolean().default(false),
	fileExchangeCapabilities: peerKanbanInstanceFileExchangeCapabilitiesSchema.optional(),
	delegationCapabilities: z.object({ version: z.number().int(), acceptsDelegations: z.boolean() }).optional(),
	// 所属实例当前全局默认 Agent 与已检测安装的可启动 Agent 列表（可选且对未知 Agent ID 向前兼容）。
	defaultAgentId: peerAdvertisedDefaultAgentIdWireSchema,
	installedAgentIds: peerAdvertisedInstalledAgentIdsWireSchema,
});
export type PeerKanbanInstanceIngressHandshakeResponse = z.infer<
	typeof peerKanbanInstanceIngressHandshakeResponseSchema
>;

// 对端入口鉴权通过后挂进 tRPC 上下文的来访方身份。
// - grantId 与显示名都由所属实例掌握（显示名是签发时管理员起的），来访方无法影响；
// - 实例 ID 是来访方首次握手时自报并绑定到这个 grant 的，只用于展示与留档，不能当作不可伪造的身份；
//   需要「同一来访方」语义的地方（幂等键命名空间等）一律用 grantId。
export interface PeerKanbanInstanceAccessorPrincipal {
	grantId: string;
	permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
	// 握手完成前为 null：此时只允许握手本身。
	accessorPersistentKanbanInstanceId: string | null;
	accessorDisplayName: string;
}

// ── 本机管理接口（只在本机主端口可用）的请求与响应 ─────────────────────────────────

export const peerKanbanInstanceIngressListenerFailureSchema = z.object({
	message: z.string(),
	occurredAtEpochMs: z.number(),
	nextRetryAtEpochMs: z.number().nullable(),
});
export type PeerKanbanInstanceIngressListenerFailure = z.infer<typeof peerKanbanInstanceIngressListenerFailureSchema>;

export const peerKanbanInstanceActiveIncomingConnectionCountsSchema = z.object({
	stateStreamCount: z.number().int().nonnegative(),
	terminalCount: z.number().int().nonnegative(),
	materialStreamCount: z.number().int().nonnegative(),
});
export type PeerKanbanInstanceActiveIncomingConnectionCounts = z.infer<
	typeof peerKanbanInstanceActiveIncomingConnectionCountsSchema
>;

export const peerKanbanInstanceActiveIncomingConnectionsOverviewSchema =
	peerKanbanInstanceActiveIncomingConnectionCountsSchema.extend({
		byGrantId: z.record(z.string(), peerKanbanInstanceActiveIncomingConnectionCountsSchema),
	});
export type PeerKanbanInstanceActiveIncomingConnectionsOverview = z.infer<
	typeof peerKanbanInstanceActiveIncomingConnectionsOverviewSchema
>;

export const localKanbanInstancePeerAccessOverviewSchema = z.object({
	identity: persistentKanbanInstanceIdentitySchema,
	settings: peerKanbanInstanceAccessLocalSettingsSchema,
	peerProtocolVersion: z.number().int(),
	kanbanRuntimeCodeVersion: z.string(),
	// 当前这个 runtime 进程实际在监听的对端入口；监听失败（端口被占、地址未就绪）时与 settings.ingressListener 不同。
	activeIngressListenerInThisRuntimeProcess: peerKanbanInstanceIngressListenerSettingsSchema.nullable(),
	// 当前正在监听的对端入口使用的 TLS 证书 DER SHA-256 指纹；未启用 TLS 或入口未监听时为 null。
	activeIngressTlsCertificateSha256Fingerprint: peerKanbanInstanceTlsCertificateSha256FingerprintSchema
		.nullable()
		.optional(),
	// 已配置 TLS 模式对应的证书指纹（即便入口暂未监听，也可供管理员核对或签发配对码前确认）。
	configuredIngressTlsCertificateSha256Fingerprint: peerKanbanInstanceTlsCertificateSha256FingerprintSchema
		.nullable()
		.optional(),
	// 最近一次对端入口监听失败诊断（如端口冲突 EADDRINUSE、证书读取失败等）；监听成功或关闭入口时为 null。
	ingressListenerLastFailure: peerKanbanInstanceIngressListenerFailureSchema.nullable().optional(),
	// 本机对端入口当前活跃的来访连接统计（状态流、任务终端与二进制材料流，与撤权/降档即时中断范围一致）。
	activeIncomingConnections: peerKanbanInstanceActiveIncomingConnectionsOverviewSchema.optional(),
	// 本 runtime 主控制面监听地址与跨实例存储目录只读提示（辅助排查同机多实例或隔离 HOME）。
	runtimeMainHost: z.string().optional(),
	runtimeMainPort: z.number().int().min(1).max(65535).optional(),
	storageDirectoryPath: z.string().optional(),
	isUsingDefaultHomeStorageRoot: z.boolean().optional(),
	// 需要管理员留意的事项（例如入口绑在了没有网络层加密的地址上）。没有则为空数组。
	warnings: z.array(z.string()),
});

// 对端入口未开启 TLS 时是明文 HTTP：令牌与任务内容不加密，传输安全依赖网络层。
// - 已开启端到端 TLS：传输内容与令牌已加密，无需再报明文告警；
// - loopback：只有本机进程能连（典型用法是经本地隧道转发访问），无需提示；
// - 100.64.0.0/10：Tailscale 分配的 tailnet 地址，链路由 WireGuard 加密，无需提示；
// - 其余（0.0.0.0、局域网地址、公网地址）：同网段的任何设备都能看到令牌，必须提示。
export function describePeerKanbanInstanceIngressListenerExposureWarnings(
	listener: PeerKanbanInstanceIngressListenerSettings | null,
): string[] {
	if (!listener) return [];
	if (isPeerKanbanInstanceIngressListenerTlsEnabled(listener)) return [];
	const host = listener.host.trim().toLowerCase();
	const isLoopback = host === "localhost" || host === "::1" || host === "[::1]" || /^127\./u.test(host);
	const tailnetMatch = /^100\.(\d{1,3})\./u.exec(host);
	const isTailnetAddress = tailnetMatch !== null && Number(tailnetMatch[1]) >= 64 && Number(tailnetMatch[1]) <= 127;
	if (isLoopback || isTailnetAddress) return [];
	return [
		`对端入口绑定在 ${listener.host}，它是明文 HTTP：访问令牌和任务内容在这个网络上不加密。请只绑定到 tailnet 这类已加密网络的地址，或启用端到端 TLS（--ingress-tls self-signed），或绑定 127.0.0.1 并经加密隧道访问。`,
	];
}
export type LocalKanbanInstancePeerAccessOverviewResponse = z.infer<typeof localKanbanInstancePeerAccessOverviewSchema>;

export const peerKanbanInstanceAccessLocalSettingsUpdateRequestSchema = z.object({
	acceptsNewTasksFromPeerInstances: z.boolean().optional(),
	releasesTasksToPeerInstances: z.boolean().optional(),
	acceptsPeerFileTransfers: z.boolean().optional(),
	acceptsDelegations: z.boolean().optional(),
	ingressListener: peerKanbanInstanceIngressListenerSettingsSchema.nullable().optional(),
	// 原子仅更新既有入口的 TLS 模式（保留文件锁内最新的 host/port），避免并发改端口与改 TLS 相互覆盖。
	ingressListenerTls: peerKanbanInstanceIngressTlsSettingsSchema.optional(),
});

export const peerKanbanInstanceAccessGrantIssueRequestSchema = z.object({
	accessorDisplayName: z.string().min(1).max(80),
	permissionLevel: peerKanbanInstanceAccessPermissionLevelSchema,
});
export const peerKanbanInstanceAccessGrantIssueResponseSchema = z.object({
	grant: issuedPeerKanbanInstanceAccessGrantSummarySchema,
	// 含令牌明文，只在签发这一刻返回。
	pairingCode: z.string(),
});

export const peerKanbanInstancePairingRequestSchema = z.object({
	ingressBaseUrl: z.string().min(1),
	pairingCode: z.string().min(1),
	endpointId: z.string().min(1).max(40).optional(),
	endpointLabel: z.string().min(1).max(60).optional(),
	endpointKind: peerKanbanInstanceIngressEndpointKindSchema.optional(),
	// 允许覆盖或显式指定证书指纹；若配对码已内置指纹且传入值不同则会拒绝防误配。
	tlsCertificateSha256Fingerprint: z.string().min(1).nullable().optional(),
});
export const peerKanbanInstancePairingResponseSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	handshake: peerKanbanInstanceIngressHandshakeResponseSchema,
});

export const pairedPeerKanbanInstanceCheckResultSchema = z.discriminatedUnion("reachable", [
	z.object({
		reachable: z.literal(true),
		handshake: peerKanbanInstanceIngressHandshakeResponseSchema,
		compatibility: z.enum(["compatible", "protocol_version_mismatch"]),
		kanbanRuntimeCodeVersionMatchesLocal: z.boolean(),
		activeEndpointId: z.string().nullable().optional(),
		activeBaseUrl: z.string().optional(),
		roundTripLatencyMs: z.number().nonnegative().optional(),
		transportSecurityMode: peerKanbanInstanceTransportSecurityModeSchema.optional(),
	}),
	z.object({
		reachable: z.literal(false),
		failureKind: z.enum(["unreachable", "access_denied", "peer_reported_error"]),
		failureReasonCode: peerKanbanInstanceReachabilityFailureReasonCodeSchema.optional(),
		testedEndpointId: z.string().nullable().optional(),
		testedBaseUrl: z.string().optional(),
		message: z.string(),
	}),
]);
export const pairedPeerKanbanInstanceCheckResponseSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	check: pairedPeerKanbanInstanceCheckResultSchema,
});

export const pairedPeerKanbanInstanceEndpointProbeResultSchema = z.object({
	endpoint: peerKanbanInstanceIngressEndpointEntrySchema,
	isActive: z.boolean(),
	check: pairedPeerKanbanInstanceCheckResultSchema,
});
export type PairedPeerKanbanInstanceEndpointProbeResult = z.infer<
	typeof pairedPeerKanbanInstanceEndpointProbeResultSchema
>;

export const probePairedPeerKanbanInstanceEndpointsResponseSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	probes: z.array(pairedPeerKanbanInstanceEndpointProbeResultSchema),
});

export const updatePairedPeerKanbanInstanceEndpointsRequestSchema = z.object({
	instance: z.string().min(1),
	// 整体替换有序候选列表（传参时必须非空，按数组顺序决定优先级）。
	ingressEndpoints: z.array(peerKanbanInstanceIngressEndpointEntrySchema).min(1).optional(),
	// 切换当前活跃端点 ID（必须在更新后的候选列表中存在）。
	activeIngressEndpointId: z.string().min(1).optional(),
	endpointSelectionMode: peerKanbanInstanceEndpointSelectionModeSchema.optional(),
	// 显式更新/轮换或清除固定指纹（undefined 表示保持不变）。
	tlsCertificateSha256Fingerprint: z.string().min(1).nullable().optional(),
	// 仅在显式允许时才允许将已 pin 指纹的对端改为明文 http:// 端点。
	allowInsecureHttpDowngrade: z.boolean().optional(),
	// 默认先对生效端点做一次握手校验，确认目标仍是同一持久实例；离线改配置可传 true 跳过。
	skipHandshakeVerification: z.boolean().optional(),
});
export type UpdatePairedPeerKanbanInstanceEndpointsRequest = z.infer<
	typeof updatePairedPeerKanbanInstanceEndpointsRequestSchema
>;

export const updatePairedPeerKanbanInstanceEndpointsResponseSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	handshake: peerKanbanInstanceIngressHandshakeResponseSchema.nullable(),
});

// 面向 83e8f Web UI 与 CLI 的合并视图：静态配对配置 + 本机运行态实时连接信息。
export const pairedPeerKanbanInstanceLiveStatusSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	reachabilityStatus: z.enum(["reachable", "unreachable", "access_denied", "peer_reported_error", "unknown"]),
	reachabilityFailureReasonCode: peerKanbanInstanceReachabilityFailureReasonCodeSchema.nullable(),
	reachabilityMessage: z.string().nullable(),
	lastSuccessfulReadAtEpochMs: z.number().nullable(),
	activeIngressEndpointId: z.string().nullable(),
	activeIngressEndpointLabel: z.string().nullable(),
	activeIngressEndpointBaseUrl: z.string(),
	transportSecurityMode: peerKanbanInstanceTransportSecurityModeSchema,
	activeStateTransport: peerKanbanInstanceStateTransportSchema,
	grantedPermissionLevel: peerKanbanInstanceAccessPermissionLevelSchema.nullable(),
	acceptsNewTasksFromPeerInstances: z.boolean().nullable(),
	releasesTasksToPeerInstances: z.boolean().nullable(),
	acceptsPeerFileTransfers: z.boolean().nullable().optional(),
	peerProtocolVersionCompatible: z.boolean().nullable(),
	lastObservedRoundTripLatencyMs: z.number().nonnegative().nullable(),
	// 最近一次握手观测到的所属实例自报显示名（仅内存运行态，供本地自定义显示名与远端自报名不一致时作只读提示）。
	lastObservedOwningDisplayName: z.string().nullable().optional(),
});
export type PairedPeerKanbanInstanceLiveStatus = z.infer<typeof pairedPeerKanbanInstanceLiveStatusSchema>;

export const listPairedPeerKanbanInstancesWithLiveStatusResponseSchema = z.object({
	peers: z.array(pairedPeerKanbanInstanceLiveStatusSchema),
});
