import { timingSafeEqual } from "node:crypto";
import {
	type RequestOptions as HttpRequestOptions,
	request as httpRequest,
	type IncomingHttpHeaders,
	type IncomingMessage,
} from "node:http";
import { Agent as HttpsAgent, type RequestOptions as HttpsRequestOptions, request as httpsRequest } from "node:https";
import { connect as connectTcp, isIP, type Socket } from "node:net";
import { type Duplex, Readable } from "node:stream";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { ClientOptions as WebSocketClientOptions } from "ws";
import type { PeerKanbanInstanceTransportSecurityMode } from "../core/peer-kanban-instance-access-contract";
import { recordNetworkEvent } from "../diagnostics/network-usage";
import { computeX509CertificateRawSha256Fingerprint } from "./peer-kanban-instance-ingress-tls-certificate";

// 来访实例出站端到端 TLS 传输与证书指纹固定（Cert Pinning）适配层：
// - 统一覆盖 tRPC 客户端、tRPC HTTP 转发器、对端状态流 WebSocket 与终端 WebSocket 管道；
// - Pinned Cert 模式下在 TLS `secureConnect` 完成且指纹比对通过前，绝不把 socket 交给 HTTP/WS 层写入
//   `Authorization: Bearer` 令牌；指纹不匹配立即销毁连接并抛 PeerKanbanInstanceTlsCertificateMismatchError；
// - 挂起的 TLS 握手受握手超时与请求级 AbortSignal 双重约束，避免本地隧道黑洞导致 socket 永久泄漏；
// - 自动遵守 RFC 6066：当目标主机为裸 IP（如 127.0.0.1 / 100.96.53.77）时不发送 IP 字面量作为 TLS SNI。

// 跨洋 / DERP 转发链路冷 TLS 1.3 握手实测可达 8.75s，给足余量避免抖动即反复断连。
const DEFAULT_TLS_HANDSHAKE_TIMEOUT_MS = 15_000;

export class PeerKanbanInstanceTlsCertificateMismatchError extends Error {
	constructor(
		readonly expectedSha256Fingerprint: string,
		readonly observedSha256Fingerprint: string | null,
	) {
		const expectedShort = expectedSha256Fingerprint.slice(0, 16);
		const observedShort = observedSha256Fingerprint ? observedSha256Fingerprint.slice(0, 16) : "无证书";
		super(
			`所属实例的 TLS 证书指纹与已配对记录不匹配（期望 ${expectedShort}…，实际 ${observedShort}…）；已阻断连接且未发送访问令牌，请核对证书是否轮换或排查中间人拦截。`,
		);
		this.name = "PeerKanbanInstanceTlsCertificateMismatchError";
	}
}

export class PeerKanbanInstanceInsecureDowngradeRejectedError extends Error {
	constructor() {
		super("该对端已固定端到端 TLS 证书指纹，拒绝通过明文 http:// 端点发送访问令牌。");
		this.name = "PeerKanbanInstanceInsecureDowngradeRejectedError";
	}
}

export function isLoopbackHostname(hostname: string): boolean {
	const normalized = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/gu, "");
	return normalized === "localhost" || normalized === "::1" || /^127\./u.test(normalized);
}

export function isLoopbackIngressBaseUrl(baseUrl: string): boolean {
	try {
		return isLoopbackHostname(new URL(baseUrl).hostname);
	} catch {
		return false;
	}
}

export function resolvePeerKanbanInstanceTransportSecurityMode(
	baseUrl: string,
	tlsCertificateSha256Fingerprint: string | null | undefined,
): PeerKanbanInstanceTransportSecurityMode {
	try {
		const protocol = new URL(baseUrl).protocol;
		if (protocol !== "https:" && protocol !== "wss:") return "plaintext_http";
	} catch {
		return "plaintext_http";
	}
	return tlsCertificateSha256Fingerprint ? "tls_pinned_cert" : "tls_system_ca";
}

export function verifyPeerTlsSocketCertificateSha256Fingerprint(
	socket: TLSSocket,
	expectedSha256Fingerprint: string,
): void {
	const peerCert = socket.getPeerCertificate(false);
	const raw = peerCert && "raw" in peerCert && Buffer.isBuffer(peerCert.raw) ? peerCert.raw : null;
	if (!raw || raw.length === 0) {
		throw new PeerKanbanInstanceTlsCertificateMismatchError(expectedSha256Fingerprint, null);
	}
	const observed = computeX509CertificateRawSha256Fingerprint(raw);
	const expectedBuf = Buffer.from(expectedSha256Fingerprint.toLowerCase(), "utf8");
	const observedBuf = Buffer.from(observed, "utf8");
	if (expectedBuf.length !== observedBuf.length || !timingSafeEqual(expectedBuf, observedBuf)) {
		throw new PeerKanbanInstanceTlsCertificateMismatchError(expectedSha256Fingerprint, observed);
	}
}

function buildTlsServernameOption(hostname: string): { servername?: string } {
	const bare = hostname.replace(/^\[|\]$/gu, "");
	return isIP(bare) === 0 && bare.length > 0 ? { servername: bare } : {};
}

interface PinnedCreateConnectionOptions extends NonNullable<Parameters<HttpsAgent["createConnection"]>[0]> {
	handshakeTimeoutMs?: number;
	abortSignal?: AbortSignal;
}

// 异步门禁 HTTPS Agent：只有完成 TLS 握手且对端证书 DER SHA-256 指纹与预期完全一致后，
// 才把 socket 交给 HTTP/WebSocket 层发送请求头；任一异常、握手超时或外部 AbortSignal 都会立即销毁底层连接。
class PinnedPeerIngressHttpsAgent extends HttpsAgent {
	constructor(
		private readonly expectedSha256Fingerprint: string,
		private readonly defaultHandshakeTimeoutMs = DEFAULT_TLS_HANDSHAKE_TIMEOUT_MS,
	) {
		super({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 16 });
	}

	override createConnection(
		options: PinnedCreateConnectionOptions,
		callback?: (err: Error | null, stream: Duplex) => void,
	): Duplex | null | undefined {
		const rawHost = String(options.host ?? options.hostname ?? "127.0.0.1");
		const host = rawHost.replace(/^\[|\]$/gu, "");
		const port = Number(options.port ?? 443);
		const abortSignal = options.abortSignal;
		const configuredTimeoutMs =
			typeof options.handshakeTimeoutMs === "number" && options.handshakeTimeoutMs > 0
				? options.handshakeTimeoutMs
				: typeof options.timeout === "number" && options.timeout > 0
					? options.timeout
					: this.defaultHandshakeTimeoutMs;

		const tlsSocket = connectTls({
			host,
			port,
			minVersion: "TLSv1.2",
			rejectUnauthorized: false,
			...buildTlsServernameOption(host),
		});

		let settled = false;
		let handshakeTimer: NodeJS.Timeout | null = null;
		const cleanupHandshakeGuards = () => {
			if (handshakeTimer) {
				clearTimeout(handshakeTimer);
				handshakeTimer = null;
			}
			abortSignal?.removeEventListener("abort", onAbortDuringHandshake);
			tlsSocket.removeListener("secureConnect", onSecureConnect);
			tlsSocket.removeListener("error", onErrorBeforeReady);
			tlsSocket.removeListener("close", onCloseBeforeReady);
		};
		const finishWithError = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanupHandshakeGuards();
			// 挂载兜底 error 监听并无参销毁底层连接，防止 destroy(error) 在无监听器的 socket 上触发未捕获异常；
			// 真正的错误通过 createConnection callback 交给上层 ClientRequest / WebSocket 处理。
			tlsSocket.on("error", () => undefined);
			if (!tlsSocket.destroyed) tlsSocket.destroy();
			callback?.(error, tlsSocket);
		};
		const onAbortDuringHandshake = () => {
			const reason =
				abortSignal?.reason instanceof Error
					? abortSignal.reason
					: Object.assign(new Error("TLS 握手已取消或超时。"), { name: "AbortError" });
			finishWithError(reason);
		};
		const onSecureConnect = () => {
			if (settled) return;
			if (abortSignal?.aborted) {
				onAbortDuringHandshake();
				return;
			}
			try {
				verifyPeerTlsSocketCertificateSha256Fingerprint(tlsSocket, this.expectedSha256Fingerprint);
			} catch (error) {
				finishWithError(error instanceof Error ? error : new Error(String(error)));
				return;
			}
			settled = true;
			cleanupHandshakeGuards();
			callback?.(null, tlsSocket);
		};
		const onErrorBeforeReady = (error: Error) => {
			finishWithError(error);
		};
		const onCloseBeforeReady = () => {
			// 本地隧道（frp/ssh）接受回环 TCP 后若上游不可达常直接发 TCP FIN 关闭，
			// 附带 ECONNRESET 便于分类器准确归因为 tunnel_upstream_unreachable 而非 unknown_unreachable。
			finishWithError(Object.assign(new Error("TLS 握手完成前连接已关闭。"), { code: "ECONNRESET" }));
		};

		if (abortSignal?.aborted) {
			onAbortDuringHandshake();
			return callback ? undefined : tlsSocket;
		}
		abortSignal?.addEventListener("abort", onAbortDuringHandshake, { once: true });
		if (Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0) {
			handshakeTimer = setTimeout(() => {
				handshakeTimer = null;
				finishWithError(
					Object.assign(new Error(`与 ${host}:${port} 的 TLS 握手超时（${configuredTimeoutMs}ms）。`), {
						name: "TimeoutError",
						code: "ETIMEDOUT",
					}),
				);
			}, configuredTimeoutMs);
			handshakeTimer.unref();
		}

		tlsSocket.once("secureConnect", onSecureConnect);
		tlsSocket.once("error", onErrorBeforeReady);
		tlsSocket.once("close", onCloseBeforeReady);

		// 有回调时走 Node 异步 createConnection 协议，避免未校验前被提前写入。
		return callback ? undefined : tlsSocket;
	}
}

const pinnedHttpsAgentCacheByFingerprint = new Map<string, PinnedPeerIngressHttpsAgent>();
const MAXIMUM_CACHED_PINNED_AGENTS = 64;

export function getPinnedPeerIngressHttpsAgent(
	expectedSha256Fingerprint: string,
	options: { handshakeTimeoutMs?: number } = {},
): HttpsAgent {
	const normalized = expectedSha256Fingerprint.toLowerCase();
	const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_TLS_HANDSHAKE_TIMEOUT_MS;
	const cacheKey = `${normalized}:${timeoutMs}`;
	const cached = pinnedHttpsAgentCacheByFingerprint.get(cacheKey);
	if (cached) return cached;
	const created = new PinnedPeerIngressHttpsAgent(normalized, timeoutMs);
	pinnedHttpsAgentCacheByFingerprint.set(cacheKey, created);
	if (pinnedHttpsAgentCacheByFingerprint.size > MAXIMUM_CACHED_PINNED_AGENTS) {
		const oldestKey = pinnedHttpsAgentCacheByFingerprint.keys().next().value;
		if (oldestKey) {
			pinnedHttpsAgentCacheByFingerprint.get(oldestKey)?.destroy();
			pinnedHttpsAgentCacheByFingerprint.delete(oldestKey);
		}
	}
	return created;
}

function toNodeRequestHeaders(headersInit: RequestInit["headers"]): Record<string, string> {
	const result: Record<string, string> = {};
	if (!headersInit) return result;
	const normalized = new Headers(headersInit);
	normalized.forEach((value, key) => {
		result[key] = value;
	});
	if (!("accept-encoding" in result)) {
		result["accept-encoding"] = "gzip, deflate, br";
	}
	return result;
}

function toResponseHeaders(rawHeaders: IncomingHttpHeaders, stripContentEncoding: boolean): Headers {
	const headers = new Headers();
	for (const [key, value] of Object.entries(rawHeaders)) {
		if (value === undefined) continue;
		const lowerKey = key.toLowerCase();
		if (stripContentEncoding && (lowerKey === "content-encoding" || lowerKey === "content-length")) continue;
		if (Array.isArray(value)) {
			for (const entry of value) headers.append(key, entry);
		} else {
			headers.set(key, value);
		}
	}
	return headers;
}

async function normalizeFetchRequestBody(body: RequestInit["body"]): Promise<Buffer | Readable | null> {
	if (body === undefined || body === null) return null;
	if (typeof body === "string") return Buffer.from(body, "utf8");
	if (Buffer.isBuffer(body)) return body;
	if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
	if (body instanceof Readable) return body;
	if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
		return Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
	}
	throw new Error("对端入口出站 TLS 请求暂不支持该请求体类型。");
}

async function extractPinnedFetchRequestParams(
	urlInput: string | URL | Request,
	init: RequestInit | undefined,
): Promise<{
	url: URL;
	method: string;
	headers: Record<string, string>;
	bodyPayload: Buffer | Readable | null;
	signal: AbortSignal | undefined;
}> {
	if (urlInput instanceof Request) {
		const url = new URL(urlInput.url);
		const method = (init?.method ?? urlInput.method ?? "GET").toUpperCase();
		const mergedHeaders = new Headers(urlInput.headers);
		if (init?.headers) {
			new Headers(init.headers).forEach((value, key) => {
				mergedHeaders.set(key, value);
			});
		}
		const signal = init?.signal ?? urlInput.signal ?? undefined;
		const bodyPayload =
			init?.body !== undefined
				? await normalizeFetchRequestBody(init.body)
				: urlInput.body !== null && method !== "GET" && method !== "HEAD"
					? Readable.fromWeb(urlInput.body as Parameters<typeof Readable.fromWeb>[0])
					: null;
		return { url, method, headers: toNodeRequestHeaders(mergedHeaders), bodyPayload, signal };
	}
	const url = urlInput instanceof URL ? urlInput : new URL(urlInput);
	const method = (init?.method ?? "GET").toUpperCase();
	const headers = toNodeRequestHeaders(init?.headers);
	const bodyPayload = await normalizeFetchRequestBody(init?.body);
	return { url, method, headers, bodyPayload, signal: init?.signal ?? undefined };
}

function executePinnedHttpsFetch(
	urlInput: string | URL | Request,
	init: RequestInit | undefined,
	expectedSha256Fingerprint: string,
	options: { streamResponseBody?: boolean } = {},
): Promise<Response> {
	return new Promise<Response>((resolve, reject) => {
		const initialSignal = init?.signal ?? (urlInput instanceof Request ? urlInput.signal : undefined);
		if (initialSignal?.aborted) {
			reject(
				initialSignal.reason instanceof Error ? initialSignal.reason : new DOMException("Aborted", "AbortError"),
			);
			return;
		}
		void extractPinnedFetchRequestParams(urlInput, init)
			.then(({ url, method, headers, bodyPayload, signal }) => {
				// 二次检查：防止异步提取请求体微任务期间已中止导致发出孤儿请求且不再收到 abort 事件。
				if (signal?.aborted) {
					if (bodyPayload instanceof Readable && !bodyPayload.destroyed) {
						bodyPayload.destroy();
					}
					reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
					return;
				}
				if (Buffer.isBuffer(bodyPayload) && !("content-length" in headers)) {
					headers["content-length"] = String(bodyPayload.length);
				}
				let settled = false;
				let activeResponseStream: Readable | null = null;
				const activeRequestStream: Readable | null = bodyPayload instanceof Readable ? bodyPayload : null;
				const settleResolve = (response: Response, keepAbortListenerForStream = false) => {
					if (settled) return;
					settled = true;
					if (!keepAbortListenerForStream) cleanupAbort();
					resolve(response);
				};
				const settleReject = (error: unknown) => {
					if (settled) return;
					settled = true;
					cleanupAbort();
					if (activeRequestStream && !activeRequestStream.destroyed) {
						activeRequestStream.destroy();
					}
					reject(error);
				};
				const requestOptions: HttpsRequestOptions & {
					abortSignal?: AbortSignal;
				} = {
					protocol: "https:",
					hostname: url.hostname.replace(/^\[|\]$/gu, ""),
					port: url.port ? Number(url.port) : 443,
					path: `${url.pathname}${url.search}`,
					method,
					headers,
					agent: getPinnedPeerIngressHttpsAgent(expectedSha256Fingerprint),
					abortSignal: signal,
				};
				const req = httpsRequest(requestOptions, (res) => {
					const encodingHeader = (res.headers["content-encoding"] ?? "").toString().trim().toLowerCase();
					const shouldDecompress =
						encodingHeader === "gzip" || encodingHeader === "br" || encodingHeader === "deflate";
					const decompressedStream: Readable =
						encodingHeader === "gzip"
							? res.pipe(createGunzip())
							: encodingHeader === "br"
								? res.pipe(createBrotliDecompress())
								: encodingHeader === "deflate"
									? res.pipe(createInflate())
									: res;
					const statusCode = res.statusCode ?? 502;
					if (options.streamResponseBody) {
						activeResponseStream = decompressedStream;
						// 必须绑定原始 IncomingMessage error 事件并桥接到解压流，防止压缩响应断流触发 Node 未捕获异常崩溃。
						if (decompressedStream !== res) {
							res.on("error", (resErr) => {
								if (!decompressedStream.destroyed) decompressedStream.destroy(resErr);
							});
						} else {
							res.on("error", () => undefined);
						}
						res.once("close", cleanupAbort);
						decompressedStream.once("close", cleanupAbort);
						decompressedStream.once("end", cleanupAbort);
						const webBody =
							statusCode === 204 || statusCode === 304
								? null
								: (Readable.toWeb(decompressedStream) as unknown as ReadableStream);
						settleResolve(
							new Response(webBody, {
								status: statusCode,
								statusText: res.statusMessage ?? "",
								headers: toResponseHeaders(res.headers, shouldDecompress),
							}),
							true,
						);
						return;
					}
					const chunks: Buffer[] = [];
					decompressedStream.on("data", (chunk: Buffer) => {
						chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
					});
					decompressedStream.once("error", settleReject);
					res.once("error", settleReject);
					decompressedStream.once("end", () => {
						const responseBody = statusCode === 204 || statusCode === 304 ? null : Buffer.concat(chunks);
						settleResolve(
							new Response(responseBody, {
								status: statusCode,
								statusText: res.statusMessage ?? "",
								headers: toResponseHeaders(res.headers, shouldDecompress),
							}),
						);
					});
				});

				const onAbort = () => {
					const reason =
						signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
					if (activeRequestStream && !activeRequestStream.destroyed) {
						activeRequestStream.destroy(reason);
					}
					if (activeResponseStream && !activeResponseStream.destroyed) {
						activeResponseStream.destroy(reason);
					}
					req.destroy(reason);
					settleReject(reason);
				};
				const cleanupAbort = () => {
					signal?.removeEventListener("abort", onAbort);
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				req.once("error", settleReject);
				if (bodyPayload instanceof Readable) {
					bodyPayload.once("error", (streamError) => {
						req.destroy(streamError);
						settleReject(streamError);
					});
					bodyPayload.pipe(req);
				} else {
					if (bodyPayload !== null) req.write(bodyPayload);
					req.end();
				}
			})
			.catch(reject);
	});
}

export interface PeerKanbanInstanceStreamingResponse {
	status: number;
	statusText: string;
	headers: Headers;
	bodyStream: Readable;
	abort: () => void;
}

// 仅限尚未建立连接的错误。此时 POST 没有发到对端，可以改用备用端点。
export class PeerIngressConnectionError extends Error {}

// 面向大文件交换与浏览器流式代理的专用零缓冲 HTTP/HTTPS 流式请求：
// - 支持 Readable 请求体直连 req（不把大文件读进内存），同时保留 TLS 证书指纹固定与明文降级硬拦截；
// - 返回原始 Node Readable 响应流，调用方可直接 pipe 到磁盘或浏览器响应。
export function executePeerKanbanInstanceStreamingRequest(input: {
	url: string | URL;
	method: "GET" | "HEAD" | "POST";
	headers?: Record<string, string>;
	body?: Buffer | Readable | null;
	tlsCertificateSha256Fingerprint?: string | null;
	signal?: AbortSignal;
	connectTimeoutMs?: number;
}): Promise<PeerKanbanInstanceStreamingResponse> {
	return new Promise<PeerKanbanInstanceStreamingResponse>((resolve, reject) => {
		const url = input.url instanceof URL ? input.url : new URL(input.url);
		const pinnedFingerprint = input.tlsCertificateSha256Fingerprint ?? null;
		if (pinnedFingerprint && url.protocol !== "https:") {
			if (input.body instanceof Readable && !input.body.destroyed) {
				input.body.destroy();
			}
			reject(new PeerKanbanInstanceInsecureDowngradeRejectedError());
			return;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			if (input.body instanceof Readable && !input.body.destroyed) {
				input.body.destroy();
			}
			reject(new Error(`不支持的对端传输协议：${url.protocol}`));
			return;
		}
		const signal = input.signal;
		if (signal?.aborted) {
			if (input.body instanceof Readable && !input.body.destroyed) {
				input.body.destroy();
			}
			reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
			return;
		}

		const headers: Record<string, string> = {};
		if (input.headers) {
			for (const [key, value] of Object.entries(input.headers)) {
				headers[key.toLowerCase()] = value;
			}
		}
		if (Buffer.isBuffer(input.body) && !("content-length" in headers)) {
			headers["content-length"] = String(input.body.length);
		}

		let settled = false;
		let activeResponseStream: Readable | null = null;
		const activeRequestStream: Readable | null = input.body instanceof Readable ? input.body : null;
		let connected = false;
		let connectTimer: NodeJS.Timeout | undefined;
		const onConnected = () => {
			connected = true;
			clearTimeout(connectTimer);
		};

		const cleanupAbort = () => {
			clearTimeout(connectTimer);
			signal?.removeEventListener("abort", onAbort);
		};
		const settleReject = (error: unknown) => {
			if (settled) return;
			settled = true;
			cleanupAbort();
			recordNetworkEvent({ layer: "application", feature: "peer.stream", failed: 1 });
			if (activeRequestStream && !activeRequestStream.destroyed) {
				activeRequestStream.destroy();
			}
			reject(error);
		};

		const hostname = url.hostname.replace(/^\[|\]$/gu, "");
		const path = `${url.pathname}${url.search}`;
		const handleResponse = (res: IncomingMessage) => {
			onConnected();
			// 对端可能在请求体传完前已拒收。停止读文件，保留响应流以读取错误详情。
			if (activeRequestStream && !activeRequestStream.readableEnded) {
				// 提前拒收后，连接上仍有未发完的 Content-Length，不能交给下一笔请求。
				req.shouldKeepAlive = false;
				const socket = req.socket;
				res.once("close", () => socket?.destroy());
				activeRequestStream.unpipe(req);
				activeRequestStream.destroy();
				if (!req.writableEnded) req.end();
			}
			const encodingHeader = (res.headers["content-encoding"] ?? "").toString().trim().toLowerCase();
			const shouldDecompress = encodingHeader === "gzip" || encodingHeader === "br" || encodingHeader === "deflate";
			const bodyStream: Readable =
				encodingHeader === "gzip"
					? res.pipe(createGunzip())
					: encodingHeader === "br"
						? res.pipe(createBrotliDecompress())
						: encodingHeader === "deflate"
							? res.pipe(createInflate())
							: res;
			activeResponseStream = bodyStream;
			// Node.js pipe 不会转发源流 error：必须立刻在原始 IncomingMessage 绑 error 监听，防止断流导致进程崩溃。
			if (bodyStream !== res) {
				res.on("error", (resErr) => {
					if (!bodyStream.destroyed) bodyStream.destroy(resErr);
				});
			}
			// 保护 resolve → 调用方挂监听的微任务空窗期：捕获极早错误并在调用方挂载首个 error 监听时重放，不吞错也不崩溃。
			let earlyStreamError: Error | null = null;
			const earlyBodyStreamErrorGuard = (err: Error) => {
				earlyStreamError = err;
			};
			const onNewBodyStreamListener = (eventName: string | symbol) => {
				if (eventName !== "error") return;
				bodyStream.off("newListener", onNewBodyStreamListener);
				bodyStream.off("error", earlyBodyStreamErrorGuard);
				if (earlyStreamError) {
					const replayed = earlyStreamError;
					earlyStreamError = null;
					queueMicrotask(() => bodyStream.emit("error", replayed));
				}
			};
			bodyStream.on("error", earlyBodyStreamErrorGuard);
			bodyStream.on("newListener", onNewBodyStreamListener);
			res.once("close", cleanupAbort);
			bodyStream.once("close", cleanupAbort);
			bodyStream.once("end", cleanupAbort);
			if (settled) {
				bodyStream.destroy();
				return;
			}
			settled = true;
			res.once("close", () => {
				const sent = Number(headers["content-length"]),
					received = Number(res.headers["content-length"]);
				recordNetworkEvent({
					layer: "application",
					feature: "peer.stream",
					failed: Number(!res.complete || (res.statusCode ?? 502) >= 400),
					sent: Number.isSafeInteger(sent) && sent >= 0 && req.writableFinished ? sent : 0,
					received:
						input.method !== "HEAD" && res.complete && Number.isSafeInteger(received) && received >= 0
							? received
							: 0,
				});
			});
			resolve({
				status: res.statusCode ?? 502,
				statusText: res.statusMessage ?? "",
				headers: toResponseHeaders(res.headers, shouldDecompress),
				bodyStream,
				abort: () => {
					cleanupAbort();
					if (activeRequestStream && !activeRequestStream.destroyed) activeRequestStream.destroy();
					if (!bodyStream.destroyed) bodyStream.destroy();
					if (!req.destroyed) req.destroy();
				},
			});
		};

		const req =
			url.protocol === "https:"
				? httpsRequest(
						{
							protocol: "https:",
							hostname,
							port: url.port ? Number(url.port) : 443,
							path,
							method: input.method,
							headers,
							...(pinnedFingerprint
								? { agent: getPinnedPeerIngressHttpsAgent(pinnedFingerprint), abortSignal: signal }
								: {}),
						} as HttpsRequestOptions & { abortSignal?: AbortSignal },
						handleResponse,
					)
				: httpRequest(
						{
							protocol: "http:",
							hostname,
							port: url.port ? Number(url.port) : 80,
							path,
							method: input.method,
							headers,
						} satisfies HttpRequestOptions,
						handleResponse,
					);

		const onAbort = () => {
			const reason = signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
			if (activeRequestStream && !activeRequestStream.destroyed) {
				activeRequestStream.destroy(reason);
			}
			if (activeResponseStream && !activeResponseStream.destroyed) {
				activeResponseStream.destroy(reason);
			}
			req.destroy(reason);
			settleReject(reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		if (input.connectTimeoutMs) {
			connectTimer = setTimeout(() => {
				req.destroy(new Error("对端文件传输连接超时。"));
			}, input.connectTimeoutMs);
			connectTimer.unref();
		}
		req.once("socket", (socket) => {
			if (socket.connecting) socket.once(url.protocol === "https:" ? "secureConnect" : "connect", onConnected);
			else onConnected();
		});
		req.once("error", (error) => {
			settleReject(connected ? error : new PeerIngressConnectionError(error.message, { cause: error }));
		});
		if (input.body instanceof Readable) {
			input.body.once("error", (streamError) => {
				req.destroy(streamError);
				settleReject(streamError);
			});
			input.body.pipe(req);
		} else {
			if (Buffer.isBuffer(input.body)) req.write(input.body);
			req.end();
		}
	});
}

// 为出站请求构造统一的 fetch 实现：
// - 已固定证书指纹时强制要求 https://，绝不允许静默降级为明文 http://；
// - https:// + pinned fingerprint 走 PinnedPeerIngressHttpsAgent；
// - 其他场景（明文 http:// 或系统 CA https://）沿用全局/注入的 baseFetch。
export function createPeerKanbanInstanceIngressFetch(input: {
	tlsCertificateSha256Fingerprint?: string | null;
	baseFetch?: typeof fetch;
	streamResponseBody?: boolean;
}): typeof fetch {
	const pinnedFingerprint = input.tlsCertificateSha256Fingerprint ?? null;
	const baseFetch = input.baseFetch ?? fetch;
	const streamResponseBody = input.streamResponseBody === true;
	return async (urlInput, init) => {
		const url = urlInput instanceof URL ? urlInput : new URL(typeof urlInput === "string" ? urlInput : urlInput.url);
		let failed = true;
		try {
			if (pinnedFingerprint) {
				if (url.protocol !== "https:") {
					throw new PeerKanbanInstanceInsecureDowngradeRejectedError();
				}
				const response = await executePinnedHttpsFetch(urlInput, init, pinnedFingerprint, { streamResponseBody });
				failed = !response.ok;
				return response;
			}
			const response = await baseFetch(urlInput, init);
			failed = !response.ok;
			return response;
		} finally {
			recordNetworkEvent({ layer: "application", feature: "peer.http", failed: Number(failed) });
		}
	};
}

export function buildPeerKanbanInstanceStateStreamWebSocketOptions(input: {
	wsUrl: string;
	headers: Record<string, string>;
	handshakeTimeoutMs: number;
	tlsCertificateSha256Fingerprint?: string | null;
}): WebSocketClientOptions {
	const parsed = new URL(input.wsUrl);
	const pinnedFingerprint = input.tlsCertificateSha256Fingerprint ?? null;
	if (pinnedFingerprint && parsed.protocol !== "wss:") {
		throw new PeerKanbanInstanceInsecureDowngradeRejectedError();
	}
	return {
		headers: input.headers,
		handshakeTimeout: input.handshakeTimeoutMs,
		perMessageDeflate: true,
		...(pinnedFingerprint
			? {
					agent: getPinnedPeerIngressHttpsAgent(pinnedFingerprint, {
						handshakeTimeoutMs: input.handshakeTimeoutMs,
					}),
				}
			: {}),
	};
}

export function connectPeerKanbanInstanceTerminalUpstreamSocket(input: {
	ingressUrl: URL;
	tlsCertificateSha256Fingerprint?: string | null;
}): { socket: Socket; isTls: boolean; pinnedFingerprint: string | null } {
	const pinnedFingerprint = input.tlsCertificateSha256Fingerprint ?? null;
	const isTls = input.ingressUrl.protocol === "https:";
	if (pinnedFingerprint && !isTls) {
		throw new PeerKanbanInstanceInsecureDowngradeRejectedError();
	}
	const upstreamPort = input.ingressUrl.port ? Number(input.ingressUrl.port) : isTls ? 443 : 80;
	const upstreamHostname = input.ingressUrl.hostname.replace(/^\[|\]$/gu, "");
	const socket: Socket = isTls
		? connectTls({
				host: upstreamHostname,
				port: upstreamPort,
				minVersion: "TLSv1.2",
				rejectUnauthorized: pinnedFingerprint === null,
				...buildTlsServernameOption(upstreamHostname),
			})
		: connectTcp({ host: upstreamHostname, port: upstreamPort });
	return { socket, isTls, pinnedFingerprint };
}
