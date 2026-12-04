// 聚合方把「本机解析出的发起方」随写请求转述给所属实例的请求头。
// 所属实例只在对端入口上读它，并且只把它当作来访实例的自述原样留档（见 kanban_peer_instance_forwarded_actor）。
// 本机主端口上这个头没有任何作用。

export const KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME =
	"x-kanban-peer-instance-forwarded-request-origin-actor";

// 远小于 Node 默认的请求头总上限（16KB）：这个头只是众多请求头之一，贴着总上限会让所属实例直接回 431。
const MAXIMUM_ENCODED_FORWARDED_ACTOR_HEADER_LENGTH = 4 * 1024;

export function encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(actor: unknown): string | null {
	const encoded = Buffer.from(JSON.stringify(actor ?? null), "utf8").toString("base64url");
	// 超长时宁可不转述（所属实例记为「未转述」），也不让一个请求头撑爆对端的头部上限。
	return encoded.length > MAXIMUM_ENCODED_FORWARDED_ACTOR_HEADER_LENGTH ? null : encoded;
}

// 解不出来、不是对象、或没有 kanbanActorKind 字符串字段，一律当作未转述。
export function decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
	headerValue: string | string[] | undefined,
): Record<string, unknown> | null {
	const rawValue = (Array.isArray(headerValue) ? headerValue[0] : headerValue)?.trim();
	if (!rawValue || rawValue.length > MAXIMUM_ENCODED_FORWARDED_ACTOR_HEADER_LENGTH) return null;
	try {
		const parsed: unknown = JSON.parse(Buffer.from(rawValue, "base64url").toString("utf8"));
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return typeof (parsed as { kanbanActorKind?: unknown }).kanbanActorKind === "string"
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}
