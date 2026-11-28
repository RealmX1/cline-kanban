import { createTRPCProxyClient, httpLink, type TRPCClient } from "@trpc/client";
import packageJson from "../../package.json" with { type: "json" };
import type { RuntimeAppRouter } from "../trpc/app-router";

// 来访实例拨向所属实例对端入口的出站客户端。只在 runtime 进程内使用：令牌不交给 CLI 子进程，也不进任何对外视图。
// 不带 Origin 头（入口拒绝任何带 Origin 的请求，浏览器因此无法直接冒用）；不带本机的页面 nonce 与 CLI 声明头。

export const KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS =
	typeof packageJson.version === "string" ? packageJson.version : "0.0.0";

export const PEER_KANBAN_INSTANCE_INGRESS_DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
// 握手与目录读取用更短的超时：对端离线时不能拖住本机看板。
export const PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS = 4_000;

export interface PeerKanbanInstanceIngressEndpoint {
	ingressBaseUrl: string;
	accessToken: string;
}

export function buildPeerKanbanInstanceIngressAuthorizationHeaderValue(accessToken: string): string {
	return `Bearer ${accessToken}`;
}

export function createPeerKanbanInstanceIngressTrpcClient(
	endpoint: PeerKanbanInstanceIngressEndpoint,
	options: { workspaceId?: string | null; requestTimeoutMs?: number } = {},
): TRPCClient<RuntimeAppRouter> {
	const requestTimeoutMs = options.requestTimeoutMs ?? PEER_KANBAN_INSTANCE_INGRESS_DEFAULT_REQUEST_TIMEOUT_MS;
	return createTRPCProxyClient<RuntimeAppRouter>({
		links: [
			httpLink({
				url: `${endpoint.ingressBaseUrl}/api/trpc`,
				headers: () => ({
					authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(endpoint.accessToken),
					...(options.workspaceId ? { "x-kanban-workspace-id": options.workspaceId } : {}),
				}),
				fetch: async (url, init) => {
					const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
					const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
					const response = await fetch(url, { ...init, signal });
					// 入口在进 tRPC 之前就拒绝无效令牌，响应不是 tRPC 形状；在这里转成可辨认的错误，
					// 否则客户端只会报「响应无法解析」，被误判成对端不可达。
					if (response.status === 401) {
						await response.body?.cancel();
						throw new PeerKanbanInstanceIngressAccessTokenRejectedError();
					}
					return response;
				},
			}),
		],
	});
}

// 把出站失败归成三类，供目录缓存与 CLI 报告区分「对端不在」与「对端拒绝」。
export type PeerKanbanInstanceIngressRequestFailureKind = "unreachable" | "access_denied" | "peer_reported_error";

export class PeerKanbanInstanceIngressAccessTokenRejectedError extends Error {
	constructor() {
		super("所属实例拒绝了访问令牌：grant 可能已被撤销，需要在所属实例重新签发并重新配对。");
	}
}

function findAccessTokenRejectionInCauseChain(
	error: unknown,
): PeerKanbanInstanceIngressAccessTokenRejectedError | null {
	let current: unknown = error;
	for (let depth = 0; depth < 6 && current !== null && typeof current === "object"; depth += 1) {
		if (current instanceof PeerKanbanInstanceIngressAccessTokenRejectedError) return current;
		current = (current as { cause?: unknown }).cause;
	}
	return null;
}

export function classifyPeerKanbanInstanceIngressRequestFailure(error: unknown): {
	kind: PeerKanbanInstanceIngressRequestFailureKind;
	message: string;
} {
	const accessTokenRejection = findAccessTokenRejectionInCauseChain(error);
	if (accessTokenRejection) return { kind: "access_denied", message: accessTokenRejection.message };
	const message = error instanceof Error ? error.message : String(error);
	const httpStatus =
		typeof error === "object" && error !== null && "data" in error
			? (error as { data?: { httpStatus?: unknown } | null }).data?.httpStatus
			: undefined;
	if (httpStatus === 401 || httpStatus === 403) return { kind: "access_denied", message };
	if (typeof httpStatus === "number") return { kind: "peer_reported_error", message };
	return { kind: "unreachable", message };
}
