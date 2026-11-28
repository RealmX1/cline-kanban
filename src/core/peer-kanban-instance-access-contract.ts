import { z } from "zod";
import { PERSISTENT_KANBAN_INSTANCE_ID_PATTERN } from "./peer-kanban-instance-qualified-workspace-id";

// 跨实例访问（peer instance access）的契约。术语：
// - 所属实例（owning instance）：任务与会话所在、保存权威状态并执行写操作的实例。
// - 来访实例（accessor instance）：持有所属实例签发的 grant、经对端入口访问它的实例。
// - grant 是单向的：A 能访问 B 不代表 B 能访问 A；撤销只影响这一个方向。

// 握手双方协议号不同即视为不兼容（只显示目录、不转发操作）。可转发 procedure 的契约发生不兼容变化时递增。
export const PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION = 1;

export const persistentKanbanInstanceIdSchema = z.string().regex(PERSISTENT_KANBAN_INSTANCE_ID_PATTERN);

// 三档权限，逐级包含。operate_and_terminal 等同 shell 级信任：能向 agent 的 TUI 直接键入。
export const PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS = ["read", "operate", "operate_and_terminal"] as const;
export const peerKanbanInstanceAccessPermissionLevelSchema = z.enum(PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS);
export type PeerKanbanInstanceAccessPermissionLevel = z.infer<typeof peerKanbanInstanceAccessPermissionLevelSchema>;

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
export const peerKanbanInstanceIngressHandshakeRequestSchema = z.object({
	accessorPersistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	accessorDisplayName: z.string().min(1).max(80),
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
});
export type PeerKanbanInstanceIngressHandshakeResponse = z.infer<
	typeof peerKanbanInstanceIngressHandshakeResponseSchema
>;

// 对端入口鉴权通过后挂进 tRPC 上下文的来访方身份。来源实例取自 grant 的绑定，不取请求里的自述。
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
});
export type LocalKanbanInstancePeerAccessOverviewResponse = z.infer<typeof localKanbanInstancePeerAccessOverviewSchema>;

export const peerKanbanInstanceAccessLocalSettingsUpdateRequestSchema = z.object({
	acceptsNewTasksFromPeerInstances: z.boolean().optional(),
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
