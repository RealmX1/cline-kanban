import type { IncomingMessage } from "node:http";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-access-contract";
import type { PeerKanbanInstanceQualifiedWorkspaceIdParts } from "../core/peer-kanban-instance-qualified-workspace-id";
import { findPairedPeerKanbanInstanceRecordWithAccessToken } from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { notePeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import { buildPeerKanbanInstanceIngressAuthorizationHeaderValue } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";

// 聚合方的终端转发：浏览器打开远端项目里的任务终端时，本机把这条 WebSocket 升级原样接到所属实例的对端入口。
//
// 做法是在升级握手这一层换头再接管道：向所属实例重发升级请求（带访问令牌、裸项目 ID，不带浏览器的 Origin 与 Cookie），
// 之后两条 TCP 连接互相对接。握手应答、帧、ping/pong、压缩协商、背压都在浏览器与所属实例之间端到端进行，
// 本机不解析终端内容。能不能进终端由所属实例按 grant 的档位（act_as_user，视同本人）判定。

const UPSTREAM_CONNECT_TIMEOUT_MS = 8_000;

function writeHttpErrorAndDestroy(socket: Socket, statusLine: string): void {
	if (!socket.destroyed) socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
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
	const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(target.persistentKanbanInstanceId);
	const webSocketKey = readSingleHeader(request, "sec-websocket-key");
	const webSocketVersion = readSingleHeader(request, "sec-websocket-version");
	if (!peer) return writeHttpErrorAndDestroy(socket, "404 Not Found");
	if (!webSocketKey || !webSocketVersion) return writeHttpErrorAndDestroy(socket, "400 Bad Request");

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

	let piped = false;
	const upstream: Socket =
		ingressUrl.protocol === "https:"
			? connectTls({ host: upstreamHostname, port: upstreamPort, servername: upstreamHostname })
			: connectTcp({ host: upstreamHostname, port: upstreamPort });
	upstream.setNoDelay(true);
	upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => {
		if (!piped) upstream.destroy(new Error("connect timeout"));
	});
	const closeBoth = () => {
		upstream.destroy();
		socket.destroy();
	};
	upstream.once("error", () => {
		// 握手还没接上就失败：给浏览器一个明确的网关错误；已经接上之后的错误只需两边一起断。
		if (!piped) writeHttpErrorAndDestroy(socket, "502 Bad Gateway");
		else closeBoth();
	});
	socket.once("error", closeBoth);
	socket.once("close", () => upstream.destroy());
	upstream.once("close", () => socket.destroy());
	upstream.once(ingressUrl.protocol === "https:" ? "secureConnect" : "connect", () => {
		piped = true;
		upstream.setTimeout(0);
		upstream.write(`${requestLines.join("\r\n")}\r\n\r\n`);
		if (head.length > 0) upstream.write(head);
		// 所属实例拒绝了已存令牌：与其他路径一样报告「观察到撤权」，由 runtime 统一删掉从它那里读来的缓存。
		upstream.once("data", (firstChunk: Buffer) => {
			if (/^HTTP\/1\.[01] 401 /u.test(firstChunk.subarray(0, 16).toString("latin1"))) {
				notePeerKanbanInstanceAccessTokenRejected(target.persistentKanbanInstanceId);
			}
		});
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
}
