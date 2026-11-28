import { z } from "zod";
import { PERSISTENT_KANBAN_INSTANCE_ID_PATTERN } from "./peer-kanban-instance-qualified-workspace-id";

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

export const peerKanbanInstanceIngressListenerSettingsSchema = z.object({
	host: z.string().min(1),
	port: z.number().int().min(1).max(65535),
});
export type PeerKanbanInstanceIngressListenerSettings = z.infer<typeof peerKanbanInstanceIngressListenerSettingsSchema>;

export const peerKanbanInstanceAccessLocalSettingsSchema = z.object({
	// 「能否接收新任务」与访问权限是两个独立维度：关着时即使来访方有 operate 也拒绝建卡。
	acceptsNewTasksFromPeerInstances: z.boolean(),
	// 「是否允许别的实例把这里的任务认领走」，同样与权限档位独立：关着时即使来访方有 operate 也拒绝新的认领请求
	//（已受理的迁出照常完成或由所属用户取消）。旧设置文件没有这个字段，按关处理。
	releasesTasksToPeerInstances: z.boolean().default(false),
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
	ingressBaseUrl: z.string(),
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

export const peerKanbanInstanceIngressHandshakeResponseSchema = z.object({
	owningPersistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	owningDisplayName: z.string(),
	owningPeerProtocolVersion: z.number().int(),
	owningKanbanRuntimeCodeVersion: z.string(),
	grantId: z.string(),
	grantedPermissionLevel: peerKanbanInstanceAccessPermissionLevelSchema,
	acceptsNewTasksFromPeerInstances: z.boolean(),
	// 不认识跨实例认领的所属实例不会报这个字段，也不会受理认领。
	releasesTasksToPeerInstances: z.boolean().default(false),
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

export const localKanbanInstancePeerAccessOverviewSchema = z.object({
	identity: persistentKanbanInstanceIdentitySchema,
	settings: peerKanbanInstanceAccessLocalSettingsSchema,
	peerProtocolVersion: z.number().int(),
	kanbanRuntimeCodeVersion: z.string(),
	// 当前这个 runtime 进程实际在监听的对端入口；监听失败（端口被占、地址未就绪）时与 settings.ingressListener 不同。
	activeIngressListenerInThisRuntimeProcess: peerKanbanInstanceIngressListenerSettingsSchema.nullable(),
	// 需要管理员留意的事项（例如入口绑在了没有网络层加密的地址上）。没有则为空数组。
	warnings: z.array(z.string()),
});

// 对端入口是明文 HTTP：令牌与任务内容不加密，传输安全依赖网络层。
// - loopback：只有本机进程能连（典型用法是经 SSH 端口转发访问），无需提示；
// - 100.64.0.0/10：Tailscale 分配的 tailnet 地址，链路由 WireGuard 加密，无需提示；
// - 其余（0.0.0.0、局域网地址、公网地址）：同网段的任何设备都能看到令牌，必须提示。
export function describePeerKanbanInstanceIngressListenerExposureWarnings(
	listener: PeerKanbanInstanceIngressListenerSettings | null,
): string[] {
	if (!listener) return [];
	const host = listener.host.trim().toLowerCase();
	const isLoopback = host === "localhost" || host === "::1" || host === "[::1]" || /^127\./u.test(host);
	const tailnetMatch = /^100\.(\d{1,3})\./u.exec(host);
	const isTailnetAddress = tailnetMatch !== null && Number(tailnetMatch[1]) >= 64 && Number(tailnetMatch[1]) <= 127;
	if (isLoopback || isTailnetAddress) return [];
	return [
		`对端入口绑定在 ${listener.host}，它是明文 HTTP：访问令牌和任务内容在这个网络上不加密。请只绑定到 tailnet 这类已加密网络的地址，或绑定 127.0.0.1 并经 SSH 端口转发访问。`,
	];
}
export type LocalKanbanInstancePeerAccessOverviewResponse = z.infer<typeof localKanbanInstancePeerAccessOverviewSchema>;

export const peerKanbanInstanceAccessLocalSettingsUpdateRequestSchema = z.object({
	acceptsNewTasksFromPeerInstances: z.boolean().optional(),
	releasesTasksToPeerInstances: z.boolean().optional(),
	ingressListener: peerKanbanInstanceIngressListenerSettingsSchema.nullable().optional(),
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
	}),
	z.object({
		reachable: z.literal(false),
		failureKind: z.enum(["unreachable", "access_denied", "peer_reported_error"]),
		message: z.string(),
	}),
]);
export const pairedPeerKanbanInstanceCheckResponseSchema = z.object({
	peer: pairedPeerKanbanInstanceSummarySchema,
	check: pairedPeerKanbanInstanceCheckResultSchema,
});
