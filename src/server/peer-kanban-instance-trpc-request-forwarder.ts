import type { IncomingMessage, ServerResponse } from "node:http";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { TRPC_ERROR_CODES_BY_KEY } from "@trpc/server/rpc";
import { KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE } from "../core/kanban-web-ui-page-load-request-origin-nonce";
import {
	encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue,
	KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-forwarded-request-origin-actor";
import { isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId } from "../core/peer-kanban-instance-ingress-procedure-classification";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	PeerKanbanInstanceWorkspaceIdRewriteRejectedError,
	qualifyBareWorkspaceIdsFromOwningKanbanInstance,
	rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance,
} from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import type { KanbanWebUiPageLoadRequestOriginNonceVerificationStatus } from "../inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
import {
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	buildPeerKanbanInstanceIngressAuthorizationHeaderValue,
	PEER_KANBAN_INSTANCE_INGRESS_DEFAULT_REQUEST_TIMEOUT_MS,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";

// 聚合方的 tRPC 转发：浏览器与 CLI 带着限定项目 ID（<实例>~<workspaceId>）发来的请求，由本机 runtime 代为
// 发往所属实例的对端入口，再把响应交还。所属实例保存权威状态并执行写操作，本机不解释业务内容。
//
// 转发前在本机完成的事：
// - 只转发分类表里作用域为 workspace 的 procedure；一个 batch 里只要有一个不可转发，整个请求拒绝
//   （客户端用 splitLink 把不可转发的 procedure 分到无 scope 的客户端，正常不会混进来）。
// - 页面 nonce 在本机校验；本机不认识的 nonce 按与本机请求相同的方式拒绝，让页面重取后重试。
//   nonce 与 CLI 声明头都不随请求发往所属实例（它们只在本机有意义）。
// - 请求里的项目 ID 限定 → 裸；属于别的实例或本机的 ID 直接拒绝。响应里的项目 ID 裸 → 限定。
// 只对读请求（GET）在连接失败时自动重试一次；写请求结果不明时不重发，由调用方按原幂等键向所属实例对账。

const MAXIMUM_FORWARDED_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const TRPC_PATH_PREFIX = "/api/trpc/";

type ForwardingRejectionCode = keyof typeof TRPC_ERROR_CODES_BY_KEY;

class ForwardingRejection extends Error {
	constructor(
		readonly code: ForwardingRejectionCode,
		message: string,
	) {
		super(message);
	}
}

function buildTrpcErrorEnvelope(code: ForwardingRejectionCode, message: string, path: string) {
	return {
		error: {
			message,
			code: TRPC_ERROR_CODES_BY_KEY[code],
			// 多个错误码共用同一个 JSON-RPC 数值码，HTTP 状态必须按错误码名取。
			data: { code, httpStatus: getHTTPStatusCodeFromError(new TRPCError({ code, message })), path },
		},
	};
}

function writeTrpcErrorResponse(
	response: ServerResponse,
	input: { procedurePaths: string[]; isBatch: boolean; code: ForwardingRejectionCode; message: string },
): void {
	const envelopes = input.procedurePaths.map((path) => buildTrpcErrorEnvelope(input.code, input.message, path));
	const first = envelopes[0] ?? buildTrpcErrorEnvelope(input.code, input.message, "");
	response.writeHead(first.error.data.httpStatus, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	response.end(JSON.stringify(input.isBatch ? envelopes : first));
}

async function readRequestBodyText(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
		size += buffer.length;
		if (size > MAXIMUM_FORWARDED_REQUEST_BODY_BYTES) {
			throw new ForwardingRejection("PAYLOAD_TOO_LARGE", "发往其他实例的请求体过大。");
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parseJsonOrReject(text: string, description: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new ForwardingRejection("BAD_REQUEST", `${description}不是合法 JSON。`);
	}
}

export interface PeerKanbanInstanceTrpcRequestForwardingDependencies {
	verifyWebUiPageLoadRequestOriginNonce: (
		request: IncomingMessage,
	) => KanbanWebUiPageLoadRequestOriginNonceVerificationStatus;
	// 写请求转发前，在本机把发起方（哪张卡的 agent / 哪个页面）解析出来转述给所属实例；它只在本机解析得出来。
	resolveLocalRequestOriginActor?: (request: IncomingMessage) => Promise<unknown>;
	// 测试注入：默认用全局 fetch。
	fetchFromOwningInstance?: typeof fetch;
	findPairedPeer?: (
		persistentKanbanInstanceId: string,
	) => Promise<PairedPeerKanbanInstanceRecordWithAccessToken | null>;
}

// 返回 true 表示请求已由转发器处理完（含拒绝）；false 表示这不是带限定项目 ID 的请求，交回本机 tRPC 处理。
export async function forwardTrpcHttpRequestToOwningPeerKanbanInstanceWhenWorkspaceIdIsQualified(
	dependencies: PeerKanbanInstanceTrpcRequestForwardingDependencies,
	input: {
		request: IncomingMessage;
		response: ServerResponse;
		requestUrl: URL;
		requestedWorkspaceId: string | null;
	},
): Promise<boolean> {
	const { request, response, requestUrl, requestedWorkspaceId } = input;
	if (!requestedWorkspaceId?.includes("~")) return false;

	const procedurePaths = decodeURIComponent(requestUrl.pathname.slice(TRPC_PATH_PREFIX.length))
		.split(",")
		.filter((path) => path.length > 0);
	const isBatch = requestUrl.searchParams.get("batch") === "1";
	const reject = (code: ForwardingRejectionCode, message: string): true => {
		writeTrpcErrorResponse(response, { procedurePaths, isBatch, code, message });
		return true;
	};

	try {
		const target = parsePeerKanbanInstanceQualifiedWorkspaceId(requestedWorkspaceId);
		if (!target) return reject("BAD_REQUEST", "项目 ID 的实例限定不合法。");
		const notForwardable = procedurePaths.filter(
			(path) => !isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(path),
		);
		if (procedurePaths.length === 0 || notForwardable.length > 0) {
			return reject(
				"FORBIDDEN",
				`这个操作不支持在其他实例的项目上执行${notForwardable.length > 0 ? `（${notForwardable.join("、")}）` : ""}，请在所属实例上操作。`,
			);
		}
		if (dependencies.verifyWebUiPageLoadRequestOriginNonce(request) === "unknown") {
			return reject(
				"PRECONDITION_FAILED",
				KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
			);
		}
		const peer = await (dependencies.findPairedPeer ?? findPairedPeerKanbanInstanceRecordWithAccessToken)(
			target.persistentKanbanInstanceId,
		);
		if (!peer) return reject("NOT_FOUND", "这个项目所属的实例尚未与本实例配对，或配对已被移除。");

		const method = (request.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "POST") return reject("METHOD_NOT_SUPPORTED", "只转发 GET 与 POST。");

		const upstreamUrl = new URL(`${peer.ingressBaseUrl}${TRPC_PATH_PREFIX}${procedurePaths.join(",")}`);
		if (isBatch) upstreamUrl.searchParams.set("batch", "1");
		const rawInput = requestUrl.searchParams.get("input");
		if (rawInput !== null) {
			upstreamUrl.searchParams.set(
				"input",
				JSON.stringify(
					rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(
						parseJsonOrReject(rawInput, "请求的 input 参数"),
						target.persistentKanbanInstanceId,
					),
				),
			);
		}
		let upstreamBody: string | undefined;
		let forwardedRequestOriginActorHeaderValue: string | null = null;
		if (method === "POST") {
			// 解析失败不挡请求：所属实例照样知道来自哪个实例，只是「实例上的谁」记为未转述。
			forwardedRequestOriginActorHeaderValue = encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
				await dependencies.resolveLocalRequestOriginActor?.(request).catch(() => null),
			);
			const bodyText = await readRequestBodyText(request);
			upstreamBody =
				bodyText.trim().length === 0
					? bodyText
					: JSON.stringify(
							rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(
								parseJsonOrReject(bodyText, "请求体"),
								target.persistentKanbanInstanceId,
							),
						);
		}

		const sendToOwningInstance = async () =>
			await (dependencies.fetchFromOwningInstance ?? fetch)(upstreamUrl, {
				method,
				headers: {
					authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(peer.accessToken),
					"x-kanban-workspace-id": target.workspaceId,
					// 响应要在本机改写后再交给本机的压缩层，上游不要压缩。
					"accept-encoding": "identity",
					...(upstreamBody === undefined ? {} : { "content-type": "application/json" }),
					...(forwardedRequestOriginActorHeaderValue === null
						? {}
						: {
								[KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME]:
									forwardedRequestOriginActorHeaderValue,
							}),
				},
				body: upstreamBody,
				signal: AbortSignal.timeout(PEER_KANBAN_INSTANCE_INGRESS_DEFAULT_REQUEST_TIMEOUT_MS),
			});

		let upstreamResponse: Response;
		try {
			upstreamResponse = await sendToOwningInstance();
		} catch (firstError) {
			if (method !== "GET") {
				return reject(
					"BAD_GATEWAY",
					`与所属实例「${peer.displayName}」的连接中断，这次写操作的结果未确认；请重新读取所属实例的状态后再决定是否重试。`,
				);
			}
			try {
				upstreamResponse = await sendToOwningInstance();
			} catch {
				void firstError;
				return reject("SERVICE_UNAVAILABLE", `所属实例「${peer.displayName}」当前不可达。`);
			}
		}

		if (upstreamResponse.status === 401) {
			await upstreamResponse.body?.cancel();
			return reject(
				"UNAUTHORIZED",
				`所属实例「${peer.displayName}」拒绝了本实例的访问令牌：授权可能已被撤销，需要在所属实例重新签发并重新配对。`,
			);
		}
		const upstreamText = await upstreamResponse.text();
		let upstreamJson: unknown;
		try {
			upstreamJson = JSON.parse(upstreamText);
		} catch {
			return reject("BAD_GATEWAY", `所属实例「${peer.displayName}」返回了无法解析的响应。`);
		}
		response.writeHead(upstreamResponse.status, {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		});
		response.end(
			JSON.stringify(
				qualifyBareWorkspaceIdsFromOwningKanbanInstance(upstreamJson, target.persistentKanbanInstanceId),
			),
		);
		return true;
	} catch (error) {
		if (error instanceof ForwardingRejection) return reject(error.code, error.message);
		if (error instanceof PeerKanbanInstanceWorkspaceIdRewriteRejectedError) {
			return reject("BAD_REQUEST", error.message);
		}
		throw error;
	}
}
