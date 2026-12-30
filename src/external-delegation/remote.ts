import { WebSocket } from "ws";
import {
	doesPeerKanbanInstanceAccessPermissionLevelSatisfy,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-access-contract";
import { isPersistentKanbanInstanceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	resolvePairedPeerKanbanInstanceByNameOrId,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { checkPairedPeerKanbanInstanceRecord } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { buildPeerKanbanInstanceIngressAuthorizationHeaderValue } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { buildPeerKanbanInstanceStateStreamWebSocketOptions } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import type { Host, Outcome } from "./hosts";
import {
	DELEGATION_PATH,
	fromExecutor,
	MAX_FRAME_BYTES,
	type RemoteRequest,
	requestSchema,
	type Tool,
} from "./remote-protocol";

async function resolvePeer(name: string) {
	const peer = await resolvePairedPeerKanbanInstanceByNameOrId(name);
	if (isPersistentKanbanInstanceId(name) && peer.persistentKanbanInstanceId !== name)
		throw new Error("指定的原执行设备已解除配对。");
	return peer;
}

export async function resolveTarget(name: string): Promise<string> {
	return (await resolvePeer(name)).persistentKanbanInstanceId;
}

export async function discoverRemote(name: string): Promise<Host> {
	const result = await connect(name, AbortSignal.timeout(45_000));
	if (!("agent" in result)) throw new Error("委派目标未返回 Claude 能力。");
	return result;
}

// 对账没有 prompt、工具回调或启动能力，未知结果只允许人工核实。
export async function recoverRemote(name: string, id: string, signal: AbortSignal): Promise<Outcome> {
	const result = await connect(name, signal, undefined, requestSchema.shape.id.parse(id));
	if (!("report" in result)) throw new Error("原设备未返回指定的委派报告。");
	return result;
}

export async function runRemote(
	name: string,
	request: RemoteRequest,
	tool: Tool,
	signal: AbortSignal,
	onDisconnect?: () => void,
	onIdentity?: (nativeId: string) => void | Promise<void>,
): Promise<Outcome> {
	const result = await connect(name, signal, {
		request: requestSchema.parse(request),
		tool,
		onDisconnect,
		onIdentity,
	});
	if (!("report" in result)) throw new Error("委派目标未返回报告。");
	return result;
}

async function connect(
	name: string,
	signal: AbortSignal,
	run?: {
		request: RemoteRequest;
		tool: Tool;
		onDisconnect?: () => void;
		onIdentity?: (nativeId: string) => void | Promise<void>;
	},
	recoverId?: string,
): Promise<Host | Outcome> {
	signal.throwIfAborted();
	const peer = await resolvePeer(name);
	const endpoint = buildOutboundEndpointFromPairedPeerRecord(peer);
	const probe = await checkPairedPeerKanbanInstanceRecord(peer, { signal });
	if (!probe.reachable) throw new Error(probe.message);
	const { handshake } = probe;
	if (
		probe.compatibility !== "compatible" ||
		probe.activeEndpointId !== endpoint.endpointId ||
		handshake.grantId !== peer.grantId
	)
		throw new Error("委派通道版本、端点或配对身份不匹配。");
	if (handshake.delegationCapabilities?.version !== 1) throw new Error("目标尚未声明 v1 委派能力，请先升级目标实例。");
	if (
		!handshake.delegationCapabilities.acceptsDelegations ||
		!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(handshake.grantedPermissionLevel, "operate")
	)
		throw new Error("目标未开启接收委派，或配对授权未达 operate。");
	const url = new URL(DELEGATION_PATH, endpoint.ingressBaseUrl);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	signal.throwIfAborted();
	const socket = new WebSocket(url, {
		...buildPeerKanbanInstanceStateStreamWebSocketOptions({
			wsUrl: url.href,
			headers: {
				authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(endpoint.accessToken),
				[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
					PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				),
			},
			tlsCertificateSha256Fingerprint: endpoint.tlsCertificateSha256Fingerprint,
			handshakeTimeoutMs: 30_000,
		}),
		maxPayload: MAX_FRAME_BYTES,
		perMessageDeflate: false,
	});
	return new Promise<Host | Outcome>((resolve, reject) => {
		let settled = false;
		const heartbeat = setTimeout(() => socket.terminate(), 90_000);
		heartbeat.unref();
		socket.on("ping", () => heartbeat.refresh());
		let nativeId: string | undefined;
		let identity: Promise<void> | undefined;
		function finish(error: unknown, result?: Host | Outcome, disconnected = false) {
			if (settled) return;
			settled = true;
			clearTimeout(heartbeat);
			signal.removeEventListener("abort", abort);
			socket.terminate();
			if (result) resolve(result);
			else {
				reject(error);
				if (disconnected) run?.onDisconnect?.();
			}
		}
		function abort() {
			finish(signal.reason, undefined, true);
		}
		signal.addEventListener("abort", abort, { once: true });
		socket.on("error", (error) => finish(error, undefined, true));
		socket.once("close", () =>
			finish(new Error("委派连接中断，原机工具已冻结。请使用原目标和原生会话身份续接。"), undefined, true),
		);
		socket.once("open", () =>
			socket.send(
				JSON.stringify(
					run
						? { type: "run", request: run.request }
						: recoverId
							? { type: "recover", id: recoverId }
							: { type: "discover" },
				),
			),
		);
		async function receive(payload: string) {
			if (settled) return;
			const msg = fromExecutor.parse(JSON.parse(payload));
			if (msg.type === "failed") throw Object.assign(new Error(msg.message), { raw: msg.message });
			if (recoverId) {
				if (msg.type !== "recovered" || msg.id !== recoverId) throw new Error("对账结果与原请求不匹配。");
				return finish(null, msg.outcome);
			}
			if (msg.type === "host" && !run) return finish(null, msg.host);
			if (!run) throw new Error("发现请求禁止工具调用。");
			if (msg.type === "identity" && !nativeId && (!run.request.nativeId || msg.nativeId === run.request.nativeId)) {
				nativeId = msg.nativeId;
				identity = Promise.resolve(run.onIdentity?.(nativeId));
				return identity;
			}
			if (!nativeId) throw new Error("委派会话身份未确认。");
			await identity;
			if (msg.type === "result" && msg.outcome.nativeId === nativeId) return finish(null, msg.outcome);
			if (settled || socket.readyState !== WebSocket.OPEN) return;
			if (msg.type !== "call") throw new Error("委派返回消息或身份不匹配。");
			let content: string;
			let failed = false;
			try {
				if (!run.request.writable && (msg.op === "write" || msg.op === "command"))
					throw new Error("只读委派禁止修改或执行命令。");
				content = await run.tool(msg.id, msg.op, msg.args);
			} catch (error) {
				content = error instanceof Error ? error.message : "原机工具执行失败";
				failed = true;
			}
			if (!settled && socket.readyState === WebSocket.OPEN)
				socket.send(JSON.stringify({ type: "reply", id: msg.id, content, failed }));
		}
		socket.on("message", (data) => {
			void receive(data.toString()).catch(finish);
		});
	});
}
