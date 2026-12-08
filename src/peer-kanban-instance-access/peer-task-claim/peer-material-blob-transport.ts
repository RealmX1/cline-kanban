// 跨实例任务认领材料 blob 的可插拔传输接口（PeerMaterialBlobTransport）。
//
// 架构边界：
// - 本模块内置两种无需云基础设施的传输实现：
//   1. DirectHttpBinaryStreamBlobTransport（优先）：直连对端入口的
//      `GET /api/peer-task-release/material/:claimId/:blobSha256`，零 Base64、零二次压缩、原生 HTTP Range 续传；
//   2. LegacyTrpcBase64BlobTransport（向后兼容回退）：对旧版所属实例走既有 `taskPeerRelease.readMaterialBlob` 分块。
// - 未来的外部实时增量备份云对象存储（S3/R2/OSS）或中美跨境网络中继，只需实现同一 `PeerMaterialBlobTransport`
//   接口即可接管大块材料搬运，且可直接复用外部增量备份已上传的 `sha256` 对象，无需修改认领状态机。

import type { TRPCClient } from "@trpc/client";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../../core/peer-kanban-instance-access-contract";
import {
	MAXIMUM_PEER_TASK_RELEASE_MATERIAL_BLOB_CHUNK_BYTES,
	PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX,
} from "../../core/peer-task-claim-protocol-contract";
import type { RuntimeAppRouter } from "../../trpc/app-router";
import { notePeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access-token-rejection-observation";
import {
	buildPeerKanbanInstanceIngressAuthorizationHeaderValue,
	PeerKanbanInstanceIngressAccessTokenRejectedError,
	type PeerKanbanInstanceIngressEndpoint,
	PeerKanbanInstanceIngressRejectedRequestError,
	PeerKanbanInstanceProtocolVersionMismatchError,
} from "../peer-kanban-instance-ingress-outbound-client";
import {
	createPeerKanbanInstanceIngressFetch,
	PeerKanbanInstanceInsecureDowngradeRejectedError,
	PeerKanbanInstanceTlsCertificateMismatchError,
} from "../peer-kanban-instance-ingress-tls-transport";

export type PeerMaterialBlobTransportKind =
	| "direct_http_binary_stream"
	| "legacy_trpc_base64_chunks"
	| "external_object_store";

export interface PeerMaterialBlobDownloadTarget {
	claimId: string;
	blobSha256: string;
	expectedByteLength: number;
	resumeFromByteOffset: number;
	signal?: AbortSignal;
}

export interface PeerMaterialBlobTransport {
	readonly transportKind: PeerMaterialBlobTransportKind;
	downloadBlobRangeToWriter(
		target: PeerMaterialBlobDownloadTarget,
		onChunk: (chunk: Buffer) => Promise<void>,
	): Promise<void>;
}

export class PeerMaterialBlobBinaryStreamUnsupportedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PeerMaterialBlobBinaryStreamUnsupportedError";
	}
}

/**
 * 可重试的传输层瞬态故障（建连/响应头超时、空闲超时、网络闪断、对端重启导致的流提前结束或 502/503/504）。
 * 认领服务据此走退避重试并保留 `.partial` 进度，不计入确定性物化失败上限。
 */
export class PeerMaterialBlobTransientTransferError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "PeerMaterialBlobTransientTransferError";
	}
}

export function buildPeerTaskReleaseBinaryMaterialStreamUrl(
	ingressBaseUrl: string,
	claimId: string,
	blobSha256: string,
): string {
	const normalizedBase = ingressBaseUrl.replace(/\/+$/u, "");
	return `${normalizedBase}${PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX}${encodeURIComponent(claimId)}/${encodeURIComponent(blobSha256)}`;
}

const MAXIMUM_ERROR_JSON_BODY_BYTES = 64 * 1024;

async function readErrorMessageFromJsonBody(
	response: Response,
	idleTimeoutMs: number,
	signal?: AbortSignal,
	onIdleTimeout?: () => void,
): Promise<string | null> {
	if (!response.body) return null;
	const reader = response.body.getReader();
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	try {
		for (;;) {
			const { done, value } = await readNextChunkWithIdleTimeout(reader, idleTimeoutMs, signal, onIdleTimeout);
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > MAXIMUM_ERROR_JSON_BODY_BYTES) {
				await reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(Buffer.from(value));
		}
		const rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
		const body = JSON.parse(rawText) as { error?: unknown } | null;
		return typeof body?.error === "string" ? body.error : null;
	} catch (error) {
		if (signal?.aborted) throw error;
		return null;
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

function parseContentRangeStartOffset(headerValue: string | null): number | null {
	if (!headerValue) return null;
	const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(headerValue.trim());
	if (!match) return null;
	const start = Number.parseInt(match[1] ?? "", 10);
	return Number.isSafeInteger(start) && start >= 0 ? start : null;
}

async function readNextChunkWithIdleTimeout<T>(
	reader: ReadableStreamDefaultReader<T>,
	idleTimeoutMs: number,
	signal?: AbortSignal,
	onIdleTimeout?: () => void,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<T>["read"]>>> {
	if (signal?.aborted) {
		throw signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
	}
	let timeoutHandle: NodeJS.Timeout | null = null;
	let abortHandler: (() => void) | null = null;
	try {
		return await Promise.race([
			reader.read().catch((readError) => {
				if (signal?.aborted) {
					throw signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
				}
				throw new PeerMaterialBlobTransientTransferError(
					`材料二进制流读取中断：${readError instanceof Error ? readError.message : String(readError)}`,
					{ cause: readError },
				);
			}),
			new Promise<never>((_resolve, reject) => {
				timeoutHandle = setTimeout(() => {
					const timeoutError = new PeerMaterialBlobTransientTransferError(
						`材料二进制流超过 ${idleTimeoutMs}ms 未收到新数据。`,
					);
					onIdleTimeout?.();
					void reader.cancel(timeoutError).catch(() => undefined);
					reject(timeoutError);
				}, idleTimeoutMs);
				timeoutHandle.unref?.();
				if (signal) {
					abortHandler = () => {
						const reason = signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
						void reader.cancel(reason).catch(() => undefined);
						reject(reason);
					};
					signal.addEventListener("abort", abortHandler, { once: true });
				}
			}),
		]);
	} finally {
		if (timeoutHandle) clearTimeout(timeoutHandle);
		if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
	}
}

/**
 * 内置直连二进制 HTTP Range 流传输：无 Base64 膨胀、禁用 HTTP 二次压缩、按空闲超时保护大文件传输。
 */
export function createDirectHttpBinaryStreamBlobTransport(input: {
	endpoint: PeerKanbanInstanceIngressEndpoint;
	workspaceId: string;
	idleTimeoutMs: number;
	fetchImplementation?: typeof fetch;
}): PeerMaterialBlobTransport {
	const fetchImpl = createPeerKanbanInstanceIngressFetch({
		tlsCertificateSha256Fingerprint: input.endpoint.tlsCertificateSha256Fingerprint ?? null,
		baseFetch: input.fetchImplementation,
		streamResponseBody: true,
	});
	return {
		transportKind: "direct_http_binary_stream",
		async downloadBlobRangeToWriter(target, onChunk) {
			if (target.resumeFromByteOffset >= target.expectedByteLength) {
				return;
			}
			const url = buildPeerTaskReleaseBinaryMaterialStreamUrl(
				input.endpoint.ingressBaseUrl,
				target.claimId,
				target.blobSha256,
			);
			const headers: Record<string, string> = {
				authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(input.endpoint.accessToken),
				[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
					PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				),
				"x-kanban-workspace-id": input.workspaceId,
				"accept-encoding": "identity",
			};
			if (target.resumeFromByteOffset > 0) {
				headers.range = `bytes=${target.resumeFromByteOffset}-`;
			}
			// 注意：绝不能直接把 `AbortSignal.timeout(idleTimeoutMs)` 传给 `fetch()`——Node/undici 会让该信号
			// 覆盖整个响应体读取周期，导致持续高速传输的大文件在固定总时长后被强行掐断。
			// 改为独立的响应头超时计时器：收到响应头后立即清除，正文阶段交由 `readNextChunkWithIdleTimeout` 按空闲超时保护。
			const requestAbortController = new AbortController();
			let headerTimeoutTriggered = false;
			let headerTimeoutHandle: NodeJS.Timeout | null = setTimeout(() => {
				headerTimeoutTriggered = true;
				const timeoutError = new PeerMaterialBlobTransientTransferError(
					`材料二进制流等待响应头超过 ${input.idleTimeoutMs}ms。`,
				);
				requestAbortController.abort(timeoutError);
			}, input.idleTimeoutMs);
			headerTimeoutHandle.unref?.();
			const clearHeaderTimeout = () => {
				if (headerTimeoutHandle) {
					clearTimeout(headerTimeoutHandle);
					headerTimeoutHandle = null;
				}
			};
			const onCallerAbort = () => {
				requestAbortController.abort(
					target.signal?.reason instanceof Error ? target.signal.reason : new Error("材料下载已取消。"),
				);
			};
			if (target.signal) {
				if (target.signal.aborted) {
					clearHeaderTimeout();
					throw target.signal.reason instanceof Error ? target.signal.reason : new Error("材料下载已取消。");
				}
				target.signal.addEventListener("abort", onCallerAbort, { once: true });
			}
			try {
				let response: Response;
				try {
					response = await fetchImpl(url, {
						method: "GET",
						headers,
						signal: requestAbortController.signal,
					});
				} catch (fetchError) {
					clearHeaderTimeout();
					if (target.signal?.aborted) {
						throw target.signal.reason instanceof Error ? target.signal.reason : new Error("材料下载已取消。");
					}
					if (headerTimeoutTriggered) {
						throw new PeerMaterialBlobTransientTransferError(
							`材料二进制流等待响应头超过 ${input.idleTimeoutMs}ms。`,
							{ cause: fetchError },
						);
					}
					if (
						fetchError instanceof PeerMaterialBlobTransientTransferError ||
						fetchError instanceof PeerKanbanInstanceTlsCertificateMismatchError ||
						fetchError instanceof PeerKanbanInstanceInsecureDowngradeRejectedError
					) {
						throw fetchError;
					}
					throw new PeerMaterialBlobTransientTransferError(
						`连接所属实例二进制材料流失败：${fetchError instanceof Error ? fetchError.message : String(fetchError)}`,
						{ cause: fetchError },
					);
				}
				clearHeaderTimeout();
				if (response.status === 401) {
					await response.body?.cancel();
					if (
						input.endpoint.persistentKanbanInstanceId &&
						(!input.endpoint.shouldObserveAccessTokenRejection ||
							input.endpoint.shouldObserveAccessTokenRejection())
					) {
						notePeerKanbanInstanceAccessTokenRejected(input.endpoint.persistentKanbanInstanceId);
					}
					throw new PeerKanbanInstanceIngressAccessTokenRejectedError();
				}
				if (response.status === 426) {
					await response.body?.cancel();
					throw new PeerKanbanInstanceProtocolVersionMismatchError();
				}
				const readBoundedErrorMessage = async () =>
					await readErrorMessageFromJsonBody(response, input.idleTimeoutMs, target.signal, () => {
						requestAbortController.abort(
							new PeerMaterialBlobTransientTransferError(
								`材料二进制流错误响应正文超过 ${input.idleTimeoutMs}ms 未收到新数据。`,
							),
						);
					});
				if (response.status === 404) {
					const message = await readBoundedErrorMessage();
					if (message === "Not found") {
						throw new PeerMaterialBlobBinaryStreamUnsupportedError("对端入口未开放二进制材料流路由。");
					}
					throw new PeerKanbanInstanceIngressRejectedRequestError(404, message ?? "材料不存在或已清理。");
				}
				if (response.status === 502 || response.status === 503 || response.status === 504) {
					const message = (await readBoundedErrorMessage()) ?? `HTTP ${response.status}`;
					throw new PeerMaterialBlobTransientTransferError(
						`对端二进制材料流暂时不可用（HTTP ${response.status}）：${message}`,
					);
				}
				if (!response.ok) {
					const message = (await readBoundedErrorMessage()) ?? `HTTP ${response.status}`;
					throw new PeerKanbanInstanceIngressRejectedRequestError(response.status, message);
				}
				if (target.resumeFromByteOffset > 0) {
					if (response.status !== 206) {
						await response.body?.cancel();
						throw new Error(`对端未按断点续传返回 206 Partial Content（实际 HTTP ${response.status}）。`);
					}
					const rangeStart = parseContentRangeStartOffset(response.headers.get("content-range"));
					if (rangeStart !== target.resumeFromByteOffset) {
						await response.body?.cancel();
						throw new Error(
							`对端返回的 Content-Range 起点不匹配（预期 ${target.resumeFromByteOffset}，实际 ${String(rangeStart)}）。`,
						);
					}
				}
				if (!response.body) {
					if (target.expectedByteLength > target.resumeFromByteOffset) {
						throw new PeerMaterialBlobTransientTransferError("对端二进制材料流响应缺少正文。");
					}
					return;
				}
				const reader = response.body.getReader();
				let receivedBytes = 0;
				try {
					for (;;) {
						const { done, value } = await readNextChunkWithIdleTimeout(
							reader,
							input.idleTimeoutMs,
							target.signal,
							() => requestAbortController.abort(),
						);
						if (done) break;
						if (!value || value.byteLength === 0) continue;
						const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
						receivedBytes += chunk.length;
						if (target.resumeFromByteOffset + receivedBytes > target.expectedByteLength) {
							throw new Error("对端二进制材料流返回的字节数超出清单声明长度。");
						}
						await onChunk(chunk);
					}
				} finally {
					reader.releaseLock();
				}
				if (target.resumeFromByteOffset + receivedBytes !== target.expectedByteLength) {
					throw new PeerMaterialBlobTransientTransferError(
						`二进制材料流提前结束（已收 ${target.resumeFromByteOffset + receivedBytes} / ${target.expectedByteLength} 字节）。`,
					);
				}
			} finally {
				clearHeaderTimeout();
				if (target.signal) {
					target.signal.removeEventListener("abort", onCallerAbort);
				}
			}
		},
	};
}

/**
 * 兼容旧版所属实例的 tRPC Base64 分块传输实现。
 */
export function createLegacyTrpcBase64BlobTransport(input: {
	client: TRPCClient<RuntimeAppRouter>;
	chunkBytes?: number;
}): PeerMaterialBlobTransport {
	const chunkBytes = input.chunkBytes ?? MAXIMUM_PEER_TASK_RELEASE_MATERIAL_BLOB_CHUNK_BYTES;
	return {
		transportKind: "legacy_trpc_base64_chunks",
		async downloadBlobRangeToWriter(target, onChunk) {
			let offset = target.resumeFromByteOffset;
			while (offset < target.expectedByteLength) {
				if (target.signal?.aborted) {
					throw target.signal.reason instanceof Error ? target.signal.reason : new Error("材料下载已取消。");
				}
				const chunk = await input.client.taskPeerRelease.readMaterialBlob.query({
					claimId: target.claimId,
					blobSha256: target.blobSha256,
					offset,
					length: chunkBytes,
				});
				const data = Buffer.from(chunk.dataBase64, "base64");
				if (data.length === 0) {
					throw new Error("来源返回了空的材料分块。");
				}
				await onChunk(data);
				offset += data.length;
			}
		},
	};
}
