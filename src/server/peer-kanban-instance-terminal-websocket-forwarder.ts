import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { WebSocketServer } from "ws";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-access-contract";
import type { PeerKanbanInstanceQualifiedWorkspaceIdParts } from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN,
	PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND,
	PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
	PEER_TERMINAL_WS_CLOSE_CODE_PROTOCOL_MISMATCH,
	PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH,
	PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED,
} from "../core/peer-kanban-instance-terminal-websocket-close-codes";
import { markNetworkUpgrade, recordNetworkMessage } from "../diagnostics/network-usage";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { notePeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import { registerPeerTerminalEndpointDisconnectListener } from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	buildPeerKanbanInstanceIngressAuthorizationHeaderValue,
	classifyPeerKanbanInstanceIngressRequestFailure,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import {
	connectPeerKanbanInstanceTerminalUpstreamSocket,
	isLoopbackIngressBaseUrl,
	PeerKanbanInstanceInsecureDowngradeRejectedError,
	PeerKanbanInstanceTlsCertificateMismatchError,
	verifyPeerTlsSocketCertificateSha256Fingerprint,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";

// 聚合方的终端转发：浏览器打开远端项目里的任务终端时，本机把这条 WebSocket 升级原样接到所属实例的对端入口。
//
// 做法是在升级握手这一层换头再接管道：向所属实例重发升级请求（带访问令牌、裸项目 ID，不带浏览器的 Origin 与 Cookie），
// 先读取上游首行状态码：
// - 101 Switching Protocols：原样转发首包并双向 pipe，帧/压缩/心跳端到端透传；
// - 401/403/404/426/5xx 或建连失败/超时：在本地完成 WebSocket 升级并以确定性关闭码（4401/4403/4404/4426/4502）
//   与清晰中文说明立即关闭，避免浏览器把所有握手失败折叠为不透明的 close(1006)。

const UPSTREAM_CONNECT_TIMEOUT_MS = 8_000;
const SOCKET_KEEPALIVE_INITIAL_DELAY_MS = 15_000;
const MAX_UPSTREAM_STATUS_LINE_BUFFER_BYTES = 8 * 1024;
const MAX_WS_CLOSE_REASON_UTF8_BYTES = 120;

const closeOnlyWebSocketServer = new WebSocketServer({ noServer: true });

// 跟踪本机已转发至各对端的活终端连接：当用户手动切换活跃端点、更新 TLS 配置或移除配对时，
// 主动关闭旧链路上的终端连接，确保后续键入与回显立即切到新端点而非滞留旧连接。
const activeTerminalForwardingsByPeerId = new Map<string, Set<(reason: string) => void>>();

registerPeerTerminalEndpointDisconnectListener((peerId, reason) => {
	const handlers = activeTerminalForwardingsByPeerId.get(peerId);
	if (!handlers) return;
	for (const disconnect of [...handlers]) {
		disconnect(reason);
	}
});

// 为已进入裸 TCP 双向 pipe 的服务端 WebSocket 构造规范 RFC 6455 Close 帧（服务端发客户端不掩码），
// 使前端收到 4502 而非 1006，保留画面并立即按新端点自动重连。
function buildServerWebSocketCloseFrame(closeCode: number, reason: string): Buffer {
	const safeReasonBytes = Buffer.from(truncateUtf8ToByteLimit(reason, MAX_WS_CLOSE_REASON_UTF8_BYTES), "utf8");
	const payload = Buffer.allocUnsafe(2 + safeReasonBytes.length);
	payload.writeUInt16BE(closeCode, 0);
	safeReasonBytes.copy(payload, 2);
	const header = Buffer.from([0x88, payload.length]);
	return Buffer.concat([header, payload]);
}

function writeHttpErrorAndDestroy(socket: Socket, statusLine: string): void {
	if (!socket.destroyed) socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function truncateUtf8ToByteLimit(text: string, maxBytes: number): string {
	let result = "";
	let bytes = 0;
	for (const char of text) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (bytes + charBytes > maxBytes) break;
		result += char;
		bytes += charBytes;
	}
	return result;
}

function completeLocalUpgradeAndCloseWithDeterministicCode(
	request: IncomingMessage,
	socket: Socket,
	head: Buffer,
	closeCode: number,
	reason: string,
): void {
	if (socket.destroyed) return;
	const safeReason = truncateUtf8ToByteLimit(reason, MAX_WS_CLOSE_REASON_UTF8_BYTES);
	try {
		closeOnlyWebSocketServer.handleUpgrade(request, socket, head, (ws) => {
			ws.on("error", () => undefined);
			try {
				ws.close(closeCode, safeReason);
			} catch {
				ws.terminate();
			}
		});
	} catch {
		socket.destroy();
	}
}

function mapUpstreamRejectionStatusToCloseCodeAndReason(httpStatus: number): { code: number; reason: string } {
	if (httpStatus === 401) {
		return {
			code: PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED,
			reason: "所属实例拒绝了访问令牌，授权可能已被撤销。",
		};
	}
	if (httpStatus === 403) {
		return {
			code: PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN,
			reason: "当前权限档位不支持交互式终端，需所属实例授予 act_as_user。",
		};
	}
	if (httpStatus === 404) {
		return {
			code: PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND,
			reason: "所属实例未找到该项目或终端通道不可用。",
		};
	}
	if (httpStatus === 426) {
		return {
			code: PEER_TERMINAL_WS_CLOSE_CODE_PROTOCOL_MISMATCH,
			reason: "所属实例与本实例的跨实例协议版本不一致。",
		};
	}
	return {
		code: PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
		reason: "所属实例暂不可达，已保留当前画面，等待恢复后自动重连。",
	};
}

function readSingleHeader(request: IncomingMessage, name: string): string | null {
	const value = request.headers[name];
	return typeof value === "string" && value.length > 0 && !/[\r\n]/u.test(value) ? value : null;
}

export async function forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance(input: {
	request: IncomingMessage;
	socket: Socket;
	head: Buffer;
	requestUrl: URL;
	target: PeerKanbanInstanceQualifiedWorkspaceIdParts;
}): Promise<void> {
	const { request, socket, head, requestUrl, target } = input;
	socket.setNoDelay(true);
	socket.setKeepAlive(true, SOCKET_KEEPALIVE_INITIAL_DELAY_MS);
	const webSocketKey = readSingleHeader(request, "sec-websocket-key");
	const webSocketVersion = readSingleHeader(request, "sec-websocket-version");
	if (!webSocketKey || !webSocketVersion) return writeHttpErrorAndDestroy(socket, "400 Bad Request");

	const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(target.persistentKanbanInstanceId);
	if (!peer) {
		completeLocalUpgradeAndCloseWithDeterministicCode(
			request,
			socket,
			head,
			PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND,
			"这个项目所属的实例尚未与本实例配对，或配对已被移除。",
		);
		return;
	}

	const effectiveEndpoint = buildOutboundEndpointFromPairedPeerRecord(peer);
	const ingressUrl = new URL(effectiveEndpoint.ingressBaseUrl);
	const upstreamSearch = new URLSearchParams(requestUrl.searchParams);
	upstreamSearch.set("workspaceId", target.workspaceId);
	const requestLines = [
		`GET ${requestUrl.pathname}?${upstreamSearch.toString()} HTTP/1.1`,
		`Host: ${ingressUrl.host}`,
		"Upgrade: websocket",
		"Connection: Upgrade",
		`Sec-WebSocket-Key: ${webSocketKey}`,
		`Sec-WebSocket-Version: ${webSocketVersion}`,
		...["sec-websocket-extensions", "sec-websocket-protocol"].flatMap((name) => {
			const value = readSingleHeader(request, name);
			return value ? [`${name}: ${value}`] : [];
		}),
		`Authorization: ${buildPeerKanbanInstanceIngressAuthorizationHeaderValue(effectiveEndpoint.accessToken)}`,
		`${PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME}: ${PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION}`,
	];

	let decisionSettled = false;
	let piped = false;
	let stopUpstreamFrameRelay: (() => { atCleanFrameBoundary: boolean }) | null = null;
	let upstreamConnection: ReturnType<typeof connectPeerKanbanInstanceTerminalUpstreamSocket>;
	try {
		upstreamConnection = connectPeerKanbanInstanceTerminalUpstreamSocket({
			ingressUrl,
			tlsCertificateSha256Fingerprint: effectiveEndpoint.tlsCertificateSha256Fingerprint,
		});
	} catch (error) {
		const isSecurityRejection =
			error instanceof PeerKanbanInstanceInsecureDowngradeRejectedError ||
			error instanceof PeerKanbanInstanceTlsCertificateMismatchError;
		completeLocalUpgradeAndCloseWithDeterministicCode(
			request,
			socket,
			head,
			isSecurityRejection ? PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH : PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
			error instanceof Error ? error.message : "连接所属实例失败。",
		);
		return;
	}
	const { socket: upstream, isTls, pinnedFingerprint } = upstreamConnection;
	upstream.setNoDelay(true);
	upstream.setKeepAlive(true, SOCKET_KEEPALIVE_INITIAL_DELAY_MS);

	const failBeforePipingWithDeterministicClose = (code: number, reason: string) => {
		if (decisionSettled) return;
		decisionSettled = true;
		upstream.setTimeout(0);
		upstream.removeAllListeners("data");
		upstream.destroy();
		completeLocalUpgradeAndCloseWithDeterministicCode(request, socket, head, code, reason);
	};

	const closeBoth = () => {
		decisionSettled = true;
		stopUpstreamFrameRelay?.();
		stopUpstreamFrameRelay = null;
		unregisterActiveTerminalForwarding();
		upstream.destroy();
		socket.destroy();
	};

	const disconnectOnEndpointChange = (reason: string) => {
		unregisterActiveTerminalForwarding();
		if (!decisionSettled) {
			failBeforePipingWithDeterministicClose(PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE, reason);
			return;
		}
		const relayState = stopUpstreamFrameRelay?.() ?? { atCleanFrameBoundary: true };
		stopUpstreamFrameRelay = null;
		upstream.unpipe(socket);
		socket.unpipe(upstream);
		upstream.destroy();
		if (!socket.destroyed) {
			if (!relayState.atCleanFrameBoundary) {
				socket.destroy();
				return;
			}
			try {
				socket.end(buildServerWebSocketCloseFrame(PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE, reason));
			} catch {
				socket.destroy();
			}
		}
	};
	const peerHandlers =
		activeTerminalForwardingsByPeerId.get(target.persistentKanbanInstanceId) ?? new Set<(reason: string) => void>();
	peerHandlers.add(disconnectOnEndpointChange);
	activeTerminalForwardingsByPeerId.set(target.persistentKanbanInstanceId, peerHandlers);
	const unregisterActiveTerminalForwarding = () => {
		peerHandlers.delete(disconnectOnEndpointChange);
		if (
			peerHandlers.size === 0 &&
			activeTerminalForwardingsByPeerId.get(target.persistentKanbanInstanceId) === peerHandlers
		) {
			activeTerminalForwardingsByPeerId.delete(target.persistentKanbanInstanceId);
		}
	};

	const isLoopback = isLoopbackIngressBaseUrl(effectiveEndpoint.ingressBaseUrl);
	upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => {
		if (!decisionSettled) {
			unregisterActiveTerminalForwarding();
			failBeforePipingWithDeterministicClose(
				PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
				isLoopback
					? "本机转发端口已监听，但经隧道连接远端所属实例超时，已保留画面等待恢复。"
					: "连接所属实例超时，已保留当前画面，等待恢复后自动重连。",
			);
		}
	});
	upstream.once("error", (error) => {
		if (!decisionSettled) {
			unregisterActiveTerminalForwarding();
			const classified = classifyPeerKanbanInstanceIngressRequestFailure(error, {
				ingressBaseUrl: effectiveEndpoint.ingressBaseUrl,
			});
			const closeCode =
				classified.reasonCode === "tls_certificate_mismatch"
					? PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH
					: PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE;
			const reason =
				classified.reasonCode === "local_tunnel_port_not_listening"
					? `本机转发端口（${ingressUrl.host}）未监听：本地隧道未启动，已保留画面。`
					: classified.reasonCode === "tunnel_upstream_unreachable"
						? `本机隧道已监听，但远端所属实例不可达，已保留画面等待恢复。`
						: classified.reasonCode === "tls_certificate_mismatch" ||
								classified.reasonCode === "tls_handshake_failed"
							? classified.message
							: "所属实例暂不可达，已保留当前画面，等待恢复后自动重连。";
			failBeforePipingWithDeterministicClose(closeCode, reason);
		} else {
			closeBoth();
		}
	});
	socket.once("error", closeBoth);
	socket.once("close", () => {
		unregisterActiveTerminalForwarding();
		upstream.destroy();
	});
	upstream.once("close", () => {
		unregisterActiveTerminalForwarding();
		if (!decisionSettled) {
			failBeforePipingWithDeterministicClose(
				PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
				isLoopback
					? `本机转发端口（${ingressUrl.host}）已监听，但远端所属实例经隧道提前关闭了连接，等待恢复后自动重连。`
					: "所属实例关闭了终端握手连接，等待恢复后自动重连。",
			);
			return;
		}
		if (piped) socket.destroy();
	});

	upstream.once(isTls ? "secureConnect" : "connect", () => {
		if (decisionSettled || socket.destroyed) {
			upstream.destroy();
			return;
		}
		// 端到端 TLS 指纹固定门禁：写入 Authorization 头之前必须先核验证书 SHA-256 指纹。
		if (isTls && pinnedFingerprint) {
			try {
				verifyPeerTlsSocketCertificateSha256Fingerprint(upstream as TLSSocket, pinnedFingerprint);
			} catch (error) {
				failBeforePipingWithDeterministicClose(
					PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH,
					error instanceof Error ? error.message : "所属实例 TLS 证书指纹不匹配，已阻断连接。",
				);
				return;
			}
		}
		upstream.write(`${requestLines.join("\r\n")}\r\n\r\n`);
		if (head.length > 0) upstream.write(head);

		const MAX_BUFFERED_WS_FRAME_BYTES = 4 * 1024 * 1024;
		let bufferedStatusChunks: Buffer[] = [];
		let bufferedBytes = 0;

		const startFrameBoundarySafeUpstreamRelay = (initialFrameBytes: Buffer) => {
			let stopped = false;
			let pending: Buffer = Buffer.alloc(0);
			let oversizedPassthroughRemaining = 0;
			let waitingForDrain = false;

			const writeChunkWithBackpressure = (chunk: Buffer) => {
				if (stopped || socket.destroyed || chunk.length === 0) return;
				const ok = socket.write(chunk);
				if (!ok && !waitingForDrain) {
					waitingForDrain = true;
					upstream.pause();
					socket.once("drain", () => {
						waitingForDrain = false;
						if (!stopped && !upstream.destroyed) upstream.resume();
					});
				}
			};

			// 按 RFC 6455 帧边界向浏览器整帧转发（≤4 MiB 帧必在帧边界写入）：
			// 端点热切换时哪怕上游只发了半个数据帧，未写出的半帧会被丢弃，4502 Close 帧总落在干净的帧边界上，
			// 保证前端稳定收到 4502 而不会因帧粘连落入异常重连路径。
			const drainCompleteFrames = () => {
				while (!stopped && !socket.destroyed && pending.length > 0) {
					if (oversizedPassthroughRemaining > 0) {
						const passLen = Math.min(pending.length, oversizedPassthroughRemaining);
						const slice = pending.subarray(0, passLen);
						pending = pending.subarray(passLen);
						oversizedPassthroughRemaining -= passLen;
						writeChunkWithBackpressure(slice);
						continue;
					}
					if (pending.length < 2) return;
					const secondByte = pending[1] ?? 0;
					const masked = (secondByte & 0x80) !== 0;
					const len7 = secondByte & 0x7f;
					let headerLength = 2;
					let payloadLength = len7;
					if (len7 === 126) {
						if (pending.length < 4) return;
						payloadLength = pending.readUInt16BE(2);
						headerLength = 4;
					} else if (len7 === 127) {
						if (pending.length < 10) return;
						const bigLen = pending.readBigUInt64BE(2);
						payloadLength = bigLen > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bigLen);
						headerLength = 10;
					}
					if (masked) headerLength += 4;
					const totalFrameLength = headerLength + payloadLength;
					if (totalFrameLength > MAX_BUFFERED_WS_FRAME_BYTES) {
						// 极端超大帧回落直通，切换时避免写损坏 Close 帧。
						const passLen = Math.min(pending.length, totalFrameLength);
						const slice = pending.subarray(0, passLen);
						pending = pending.subarray(passLen);
						oversizedPassthroughRemaining = totalFrameLength - passLen;
						writeChunkWithBackpressure(slice);
						continue;
					}
					if (pending.length < totalFrameLength) return;
					const frame = pending.subarray(0, totalFrameLength);
					pending = pending.subarray(totalFrameLength);
					writeChunkWithBackpressure(frame);
				}
			};

			const onUpstreamFrameData = (chunk: Buffer) => {
				recordNetworkMessage("peer.terminal.frames", chunk, true, target.persistentKanbanInstanceId);
				if (stopped || socket.destroyed) return;
				pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
				drainCompleteFrames();
			};

			stopUpstreamFrameRelay = () => {
				stopped = true;
				upstream.off("data", onUpstreamFrameData);
				pending = Buffer.alloc(0);
				return { atCleanFrameBoundary: oversizedPassthroughRemaining === 0 };
			};

			upstream.on("data", onUpstreamFrameData);
			if (initialFrameBytes.length > 0) {
				onUpstreamFrameData(initialFrameBytes);
			}
		};

		const onUpstreamHandshakeData = (chunk: Buffer) => {
			if (decisionSettled) return;
			bufferedStatusChunks.push(chunk);
			bufferedBytes += chunk.length;
			const combined =
				bufferedStatusChunks.length === 1 && bufferedStatusChunks[0]
					? bufferedStatusChunks[0]
					: Buffer.concat(bufferedStatusChunks);
			const lineEndIndex = combined.indexOf("\r\n");
			if (lineEndIndex < 0) {
				if (bufferedBytes > MAX_UPSTREAM_STATUS_LINE_BUFFER_BYTES) {
					upstream.off("data", onUpstreamHandshakeData);
					failBeforePipingWithDeterministicClose(
						PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
						"所属实例返回的终端握手应答异常，等待恢复后自动重连。",
					);
				}
				return;
			}
			const statusLine = combined.subarray(0, lineEndIndex).toString("latin1");
			const statusMatch = /^HTTP\/1\.[01] (\d{3})\b/u.exec(statusLine);
			const httpStatus = statusMatch ? Number(statusMatch[1]) : 502;
			if (httpStatus === 101) {
				const headerEndIndex = combined.indexOf("\r\n\r\n");
				if (headerEndIndex < 0) {
					if (bufferedBytes > MAX_UPSTREAM_STATUS_LINE_BUFFER_BYTES) {
						upstream.off("data", onUpstreamHandshakeData);
						failBeforePipingWithDeterministicClose(
							PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
							"所属实例返回的终端握手响应头过长，等待恢复后自动重连。",
						);
					}
					return;
				}
				upstream.off("data", onUpstreamHandshakeData);
				decisionSettled = true;
				piped = true;
				upstream.setTimeout(0);
				const headerBytes = combined.subarray(0, headerEndIndex + 4);
				const trailingFrameBytes = combined.subarray(headerEndIndex + 4);
				if (!socket.destroyed) {
					markNetworkUpgrade(socket, "terminal", "ui", target.persistentKanbanInstanceId);
					socket.write(headerBytes);
					startFrameBoundarySafeUpstreamRelay(trailingFrameBytes);
					socket.on("data", (chunk: Buffer) =>
						recordNetworkMessage("peer.terminal.frames", chunk, false, target.persistentKanbanInstanceId),
					);
					socket.pipe(upstream);
				} else {
					upstream.destroy();
				}
				bufferedStatusChunks = [];
				return;
			}
			upstream.off("data", onUpstreamHandshakeData);
			if (httpStatus === 401) {
				notePeerKanbanInstanceAccessTokenRejected(target.persistentKanbanInstanceId);
			}
			const mapped = mapUpstreamRejectionStatusToCloseCodeAndReason(httpStatus);
			failBeforePipingWithDeterministicClose(mapped.code, mapped.reason);
			bufferedStatusChunks = [];
		};
		upstream.on("data", onUpstreamHandshakeData);
	});
}
