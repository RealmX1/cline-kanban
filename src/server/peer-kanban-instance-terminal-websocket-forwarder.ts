import type { IncomingMessage } from "node:http";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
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
	PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED,
} from "../core/peer-kanban-instance-terminal-websocket-close-codes";
import { findPairedPeerKanbanInstanceRecordWithAccessToken } from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { notePeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import { buildPeerKanbanInstanceIngressAuthorizationHeaderValue } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";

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

	const ingressUrl = new URL(peer.ingressBaseUrl);
	const upstreamPort = ingressUrl.port ? Number(ingressUrl.port) : ingressUrl.protocol === "https:" ? 443 : 80;
	const upstreamHostname = ingressUrl.hostname.replace(/^\[|\]$/gu, "");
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
		`Authorization: ${buildPeerKanbanInstanceIngressAuthorizationHeaderValue(peer.accessToken)}`,
		`${PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME}: ${PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION}`,
	];

	let decisionSettled = false;
	let piped = false;
	const upstream: Socket =
		ingressUrl.protocol === "https:"
			? connectTls({ host: upstreamHostname, port: upstreamPort, servername: upstreamHostname })
			: connectTcp({ host: upstreamHostname, port: upstreamPort });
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
		upstream.destroy();
		socket.destroy();
	};

	upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => {
		if (!decisionSettled) {
			failBeforePipingWithDeterministicClose(
				PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
				"连接所属实例超时，已保留当前画面，等待恢复后自动重连。",
			);
		}
	});
	upstream.once("error", () => {
		if (!decisionSettled) {
			failBeforePipingWithDeterministicClose(
				PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
				"所属实例暂不可达，已保留当前画面，等待恢复后自动重连。",
			);
		} else {
			closeBoth();
		}
	});
	socket.once("error", closeBoth);
	socket.once("close", () => upstream.destroy());
	upstream.once("close", () => {
		if (!decisionSettled) {
			failBeforePipingWithDeterministicClose(
				PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
				"所属实例关闭了终端握手连接，等待恢复后自动重连。",
			);
			return;
		}
		if (piped) socket.destroy();
	});

	upstream.once(ingressUrl.protocol === "https:" ? "secureConnect" : "connect", () => {
		if (decisionSettled || socket.destroyed) {
			upstream.destroy();
			return;
		}
		upstream.write(`${requestLines.join("\r\n")}\r\n\r\n`);
		if (head.length > 0) upstream.write(head);

		let bufferedStatusChunks: Buffer[] = [];
		let bufferedBytes = 0;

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
			upstream.off("data", onUpstreamHandshakeData);
			const statusLine = combined.subarray(0, lineEndIndex).toString("latin1");
			const statusMatch = /^HTTP\/1\.[01] (\d{3})\b/u.exec(statusLine);
			const httpStatus = statusMatch ? Number(statusMatch[1]) : 502;
			if (httpStatus === 101) {
				decisionSettled = true;
				piped = true;
				upstream.setTimeout(0);
				if (!socket.destroyed) {
					socket.write(combined);
					upstream.pipe(socket);
					socket.pipe(upstream);
				} else {
					upstream.destroy();
				}
				bufferedStatusChunks = [];
				return;
			}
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
