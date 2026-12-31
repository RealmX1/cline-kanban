import { createTRPCProxyClient, httpLink, type TRPCClient } from "@trpc/client";
import packageJson from "../../package.json" with { type: "json" };
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
	type PeerKanbanInstanceReachabilityFailureReasonCode,
} from "../core/peer-kanban-instance-access-contract";
import {
	encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue,
	KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-forwarded-request-origin-actor";
import { PEER_COCKPIT_BROWSER_HEADER } from "../core/peer-kanban-instance-ingress-procedure-classification";
import type { RuntimeAppRouter } from "../trpc/app-router";
import { notePeerKanbanInstanceAccessTokenRejected } from "./peer-kanban-instance-access-token-rejection-observation";
import {
	createPeerKanbanInstanceIngressFetch,
	isLoopbackIngressBaseUrl,
	PeerKanbanInstanceInsecureDowngradeRejectedError,
	PeerKanbanInstanceTlsCertificateMismatchError,
} from "./peer-kanban-instance-ingress-tls-transport";

// 来访实例拨向所属实例对端入口的出站客户端。只在 runtime 进程内使用：令牌不交给 CLI 子进程，也不进任何对外视图。
// 不带 Origin 头（入口拒绝任何带 Origin 的请求，浏览器因此无法直接冒用）；不带本机的页面 nonce 与 CLI 声明头。

export const KANBAN_RUNTIME_CODE_VERSION_FOR_PEER_INSTANCE_ACCESS =
	typeof packageJson.version === "string" ? packageJson.version : "0.0.0";

export const PEER_KANBAN_INSTANCE_INGRESS_DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
// 握手与目录读取超时：兼顾多项目实例冷读与离线快速失败（默认 10 秒）。
export const PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS = 10_000;

export interface PeerKanbanInstanceIngressEndpoint {
	ingressBaseUrl: string;
	accessToken: string;
	// 已配对实例的已存令牌才带：令牌被拒时据此报告「观察到撤权」。配对时用新配对码握手不带它。
	persistentKanbanInstanceId?: string;
	// 可选的代次守卫：当请求在途期间对端端点配置已更新时返回 false，避免旧端点的迟到 401 误删新端点的离线看板缓存。
	shouldObserveAccessTokenRejection?: () => boolean;
	// 终态投递需要识别代理返回的拒绝，即使正文不是合法 tRPC 信封。
	preserveHttpRejectionStatus?: boolean;
	// 端到端 TLS 固定指纹（64 位小写 hex）；非空时强制走 https:// 并验证证书 DER SHA-256。
	tlsCertificateSha256Fingerprint?: string | null;
	// 仅用于诊断与多端点归因的可选标识。
	endpointId?: string | null;
}

export function buildPeerKanbanInstanceIngressAuthorizationHeaderValue(accessToken: string): string {
	return `Bearer ${accessToken}`;
}

export function createPeerKanbanInstanceIngressTrpcClient(
	endpoint: PeerKanbanInstanceIngressEndpoint,
	options: { workspaceId?: string | null; requestTimeoutMs?: number; cockpitBrowserSession?: string } = {},
): TRPCClient<RuntimeAppRouter> {
	const requestTimeoutMs = options.requestTimeoutMs ?? PEER_KANBAN_INSTANCE_INGRESS_DEFAULT_REQUEST_TIMEOUT_MS;
	const ingressFetch = createPeerKanbanInstanceIngressFetch({
		tlsCertificateSha256Fingerprint: endpoint.tlsCertificateSha256Fingerprint ?? null,
	});
	return createTRPCProxyClient<RuntimeAppRouter>({
		links: [
			httpLink({
				url: `${endpoint.ingressBaseUrl}/api/trpc`,
				headers: () => ({
					authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(endpoint.accessToken),
					[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
						PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
					),
					...(options.cockpitBrowserSession
						? {
								[PEER_COCKPIT_BROWSER_HEADER]: options.cockpitBrowserSession,
								[KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME]:
									encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue({
										kanbanActorKind:
											"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
									}) ?? "",
							}
						: {}),
					...(options.workspaceId ? { "x-kanban-workspace-id": options.workspaceId } : {}),
				}),
				fetch: async (url, init) => {
					const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
					const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
					const response = await ingressFetch(url, { ...init, signal });
					// 入口在进 tRPC 之前就拒绝无效令牌，响应不是 tRPC 形状；在这里转成可辨认的错误，
					// 否则客户端只会报「响应无法解析」，被误判成对端不可达。
					if (response.status === 401) {
						await response.body?.cancel();
						if (
							endpoint.persistentKanbanInstanceId &&
							(!endpoint.shouldObserveAccessTokenRejection || endpoint.shouldObserveAccessTokenRejection())
						) {
							notePeerKanbanInstanceAccessTokenRejected(endpoint.persistentKanbanInstanceId);
						}
						throw new PeerKanbanInstanceIngressAccessTokenRejectedError();
					}
					if (response.status === 426) {
						await response.body?.cancel();
						throw new PeerKanbanInstanceProtocolVersionMismatchError();
					}
					if (!response.ok) {
						const ingressRejectionMessage = await readIngressLevelRejectionMessage(response);
						if (ingressRejectionMessage !== null || endpoint.preserveHttpRejectionStatus) {
							throw new PeerKanbanInstanceIngressRejectedRequestError(
								response.status,
								ingressRejectionMessage ?? "入口拒绝请求。",
							);
						}
					}
					return response;
				},
			}),
		],
	});
}

// 把出站失败归成三类，供目录缓存与 CLI 报告区分「对端不在」与「对端拒绝」。
export type PeerKanbanInstanceIngressRequestFailureKind = "unreachable" | "access_denied" | "peer_reported_error";

export class PeerKanbanInstanceProtocolVersionMismatchError extends Error {
	constructor() {
		super("所属实例与本实例的跨实例协议版本不一致；请把两台设备升级到相同版本。");
	}
}

export class PeerKanbanInstanceIngressAccessTokenRejectedError extends Error {
	constructor() {
		super("所属实例拒绝了访问令牌：grant 可能已被撤销，需要在所属实例重新签发并重新配对。");
	}
}

// 入口在进 tRPC 之前自己拒绝的请求（带 Origin 的 403、未知路径的 404、入口兜底的 500）：正文是 `{ error: "<说明>" }`，
// 不是 tRPC 的错误信封。它们说明对端在、但拒绝或处理不了这次请求，不是不可达，也不是撤权。
export class PeerKanbanInstanceIngressRejectedRequestError extends Error {
	constructor(
		readonly httpStatus: number,
		ingressMessage: string,
	) {
		super(`所属实例的对端入口拒绝了这次请求（HTTP ${httpStatus}）：${ingressMessage}`);
	}
}

async function readIngressLevelRejectionMessage(response: Response): Promise<string | null> {
	try {
		const body = (await response.clone().json()) as { error?: unknown } | null;
		return typeof body?.error === "string" ? body.error : null;
	} catch {
		return null;
	}
}

export function isTransientPeerIngressRejection(error: unknown): boolean {
	const status =
		findErrorInCauseChain(error, PeerKanbanInstanceIngressRejectedRequestError)?.httpStatus ??
		(error as { data?: { httpStatus?: unknown } } | null)?.data?.httpStatus;
	return (
		typeof status === "number" &&
		(status === 408 || status === 429 || (status >= 500 && status < 600 && status !== 501))
	);
}

function findErrorInCauseChain<T extends Error>(error: unknown, errorClass: new (...args: never[]) => T): T | null {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
		if (current instanceof errorClass) return current;
		current = (current as { cause?: unknown }).cause;
	}
	return null;
}

function collectErrorCodesInCauseChain(error: unknown): Set<string> {
	const codes = new Set<string>();
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && code.length > 0) codes.add(code);
		// AggregateError（例如 Node 并发尝试 ::1 与 127.0.0.1 全部 ECONNREFUSED）里的子错误也要搜集。
		const subErrors = (current as { errors?: unknown }).errors;
		if (Array.isArray(subErrors)) {
			for (const sub of subErrors) {
				const subCode = typeof sub === "object" && sub !== null ? (sub as { code?: unknown }).code : undefined;
				if (typeof subCode === "string" && subCode.length > 0) codes.add(subCode);
			}
		}
		current = (current as { cause?: unknown }).cause;
	}
	return codes;
}

function findErrorNamedInCauseChain(error: unknown, names: readonly string[]): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
		const name = (current as { name?: unknown }).name;
		if (typeof name === "string" && names.includes(name)) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

const TLS_HANDSHAKE_ERROR_CODES = new Set([
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"ERR_TLS_HANDSHAKE_TIMEOUT",
	"ERR_SSL_WRONG_VERSION_NUMBER",
	"ERR_SSL_HTTP_REQUEST",
	"EPROTO",
]);

function isTlsHandshakeErrorCode(codes: ReadonlySet<string>): boolean {
	for (const code of codes) {
		if (TLS_HANDSHAKE_ERROR_CODES.has(code) || code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_")) {
			return true;
		}
	}
	return false;
}

function formatEndpointHostPortLabel(ingressBaseUrl: string | undefined): string {
	if (!ingressBaseUrl) return "";
	try {
		return new URL(ingressBaseUrl).host;
	} catch {
		return ingressBaseUrl;
	}
}

export function classifyPeerKanbanInstanceIngressRequestFailure(
	error: unknown,
	context: { ingressBaseUrl?: string } = {},
): {
	kind: PeerKanbanInstanceIngressRequestFailureKind;
	reasonCode: PeerKanbanInstanceReachabilityFailureReasonCode;
	message: string;
} {
	const accessTokenRejection = findErrorInCauseChain(error, PeerKanbanInstanceIngressAccessTokenRejectedError);
	if (accessTokenRejection) {
		return { kind: "access_denied", reasonCode: "access_token_rejected", message: accessTokenRejection.message };
	}
	const tlsMismatch = findErrorInCauseChain(error, PeerKanbanInstanceTlsCertificateMismatchError);
	if (tlsMismatch) {
		return { kind: "peer_reported_error", reasonCode: "tls_certificate_mismatch", message: tlsMismatch.message };
	}
	const insecureDowngrade = findErrorInCauseChain(error, PeerKanbanInstanceInsecureDowngradeRejectedError);
	if (insecureDowngrade) {
		return { kind: "peer_reported_error", reasonCode: "tls_handshake_failed", message: insecureDowngrade.message };
	}
	const protocolMismatch = findErrorInCauseChain(error, PeerKanbanInstanceProtocolVersionMismatchError);
	if (protocolMismatch) {
		return {
			kind: "peer_reported_error",
			reasonCode: "protocol_version_mismatch",
			message: protocolMismatch.message,
		};
	}
	const ingressRejection = findErrorInCauseChain(error, PeerKanbanInstanceIngressRejectedRequestError);
	if (ingressRejection) {
		return { kind: "peer_reported_error", reasonCode: "peer_ingress_rejected", message: ingressRejection.message };
	}
	const message = error instanceof Error ? error.message : String(error);
	const httpStatus =
		typeof error === "object" && error !== null && "data" in error
			? (error as { data?: { httpStatus?: unknown } | null }).data?.httpStatus
			: undefined;
	// 只有令牌被拒（401）才是撤权。tRPC 层的 403 是所属实例按档位拒绝了某个操作，授权本身还在：归为对端报错，
	// 不删缓存，也不显示「授权已被撤销」。
	if (httpStatus === 401) {
		return { kind: "access_denied", reasonCode: "access_token_rejected", message };
	}
	if (typeof httpStatus === "number") {
		return { kind: "peer_reported_error", reasonCode: "peer_ingress_rejected", message };
	}

	const codes = collectErrorCodesInCauseChain(error);
	const isLoopback = context.ingressBaseUrl ? isLoopbackIngressBaseUrl(context.ingressBaseUrl) : false;
	const hostPort = formatEndpointHostPortLabel(context.ingressBaseUrl);

	if (isTlsHandshakeErrorCode(codes)) {
		return {
			kind: "unreachable",
			reasonCode: "tls_handshake_failed",
			message: `与所属实例的 TLS 握手失败（请核对 http:// 与 https:// 协议及证书配置）。（${message}）`,
		};
	}

	if (codes.has("ECONNREFUSED")) {
		if (isLoopback) {
			return {
				kind: "unreachable",
				reasonCode: "local_tunnel_port_not_listening",
				message: `本机转发端口${hostPort ? `（${hostPort}）` : ""}未监听：本地中转隧道未启动或已退出，请启动隧道或切换到备用端点。（${message}）`,
			};
		}
		return {
			kind: "unreachable",
			reasonCode: "remote_port_refused",
			message: `远端主机可达，但对端入口端口${hostPort ? `（${hostPort}）` : ""}未监听（所属实例可能未运行或未开启对端入口）。（${message}）`,
		};
	}

	const timedOut =
		findErrorNamedInCauseChain(error, ["TimeoutError", "AbortError"]) ||
		codes.has("ETIMEDOUT") ||
		codes.has("UND_ERR_CONNECT_TIMEOUT");
	if (timedOut) {
		if (isLoopback) {
			return {
				kind: "unreachable",
				reasonCode: "tunnel_upstream_unreachable",
				message: `本机转发端口${hostPort ? `（${hostPort}）` : ""}已监听，但经隧道访问远端所属实例超时（请检查中转 VPS 与远端所属实例状态）。（${message}）`,
			};
		}
		return {
			kind: "unreachable",
			reasonCode: "connection_timeout",
			message: `所属实例在限定时间内没有应答（可能在休眠或网络不通）。（${message}）`,
		};
	}

	if (isLoopback && (codes.has("ECONNRESET") || codes.has("EPIPE") || codes.has("UND_ERR_SOCKET"))) {
		return {
			kind: "unreachable",
			reasonCode: "tunnel_upstream_unreachable",
			message: `本机转发端口${hostPort ? `（${hostPort}）` : ""}已监听，但远端所属实例经隧道不可达或立即断开（请检查中转与远端反向隧道）。（${message}）`,
		};
	}

	if (codes.has("ENOTFOUND") || codes.has("EAI_AGAIN") || codes.has("EHOSTUNREACH") || codes.has("ENETUNREACH")) {
		return {
			kind: "unreachable",
			reasonCode: "network_or_dns_unreachable",
			message: `网络不可达或无法解析所属实例地址${hostPort ? `（${hostPort}）` : ""}（请检查本机网络或 Tailscale 状态）。（${message}）`,
		};
	}

	return {
		kind: "unreachable",
		reasonCode: "unknown_unreachable",
		message: `连接不上所属实例（离线、休眠、地址或端口不对）。（${message}）`,
	};
}
