import { channel } from "node:diagnostics_channel";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { RawData } from "ws";
import { appendDiagnosticEventToRotatingJsonlJournal } from "./rotating-jsonl-diagnostic-event-journal";

export type Layer = "transport" | "socket" | "application";
export type NetworkRow = {
	layer: Layer;
	source: string;
	feature: string;
	route: string;
	peer: string;
	task: string;
	received: number;
	sent: number;
	count: number;
	failed: number;
	maxBytes: number;
	compressedBytes: number;
	originalBytes: number;
};
export type NetworkWindow = {
	uiConnected?: boolean;
	start: number;
	end: number;
	samples: number;
	sampler: "unsupported" | "missing" | "partial" | "active";
	samplingMs: number;
	dropped: number;
	rows: NetworkRow[];
};
export type Traffic = Pick<NetworkRow, "layer" | "feature"> & Partial<Omit<NetworkRow, "layer" | "feature">>;
export const networkChannel = "network-usage-window";
export function createNetworkMeter(start = Date.now()) {
	const rows = new Map<string, NetworkRow>();
	let dropped = 0;
	function add(event: Traffic) {
		const {
			layer,
			feature,
			source = "runtime",
			route = "unknown",
			peer = "",
			task = "",
			received = 0,
			sent = 0,
			count = 1,
			failed = 0,
			compressedBytes = 0,
			originalBytes = 0,
		} = event;
		if (
			![received, sent, count, failed, compressedBytes, originalBytes].every(
				(n) => Number.isSafeInteger(n) && n >= 0,
			)
		) {
			dropped++;
			return;
		}
		let key = JSON.stringify([layer, feature, source, route, peer, task]);
		let row = rows.get(key);
		const overflow = !row && rows.size >= 256;
		if (overflow) {
			dropped++;
			key = layer + ":" + (layer === "transport" ? route : "");
			row = rows.get(key);
		}
		if (!row) {
			row = {
				layer,
				feature,
				source,
				route,
				peer,
				task,
				received: 0,
				sent: 0,
				count: 0,
				failed: 0,
				maxBytes: 0,
				compressedBytes: 0,
				originalBytes: 0,
			};
			if (overflow)
				Object.assign(row, {
					source: "other",
					route: layer === "transport" ? route : "unknown",
					feature: "overflow",
					peer: "",
					task: "",
				});
			rows.set(key, row);
		}
		row.received += received;
		row.sent += sent;
		row.count += count;
		row.failed += failed;
		row.compressedBytes += compressedBytes;
		row.originalBytes += originalBytes;
		row.maxBytes = Math.max(row.maxBytes, received + sent);
	}
	function take(end: number, samples: number, samplingMs: number, supported: boolean): NetworkWindow {
		const sampler = !supported
			? "unsupported"
			: !samples
				? "missing"
				: samples * 5000 < (end - start) * 0.8
					? "partial"
					: "active";
		const result: NetworkWindow = { start, end, sampler, samples, samplingMs, dropped, rows: [...rows.values()] };
		rows.clear();
		start = end;
		dropped = 0;
		return result;
	}
	return { add, take };
}

type Meter = ReturnType<typeof createNetworkMeter>;
let active: Meter | undefined;
const sockets = new Map<Socket, () => void>();
const featureBySocket = new WeakMap<Socket, string>();
const socketPeers = new WeakMap<Socket, string>();
const localPorts = new Set<number>();
const uiStreams = new Set<Socket>();
let uiSeen = false;
function acceptSocket(socket: Socket, source: string, feature = "http") {
	if (!active || sockets.has(socket)) return;
	const meter = active;
	meter.add({ layer: "socket", source, feature });
	let rx = source === "outbound" ? socket.bytesRead : 0,
		tx = source === "outbound" ? socket.bytesWritten : 0;
	const settle = () => {
		const received = socket.bytesRead - rx,
			sent = socket.bytesWritten - tx;
		rx = socket.bytesRead;
		tx = socket.bytesWritten;
		if (received || sent)
			meter.add({
				layer: "socket",
				source,
				peer: socketPeers.get(socket),
				feature: featureBySocket.get(socket) ?? feature,
				received,
				sent,
				count: 0,
			});
	};
	sockets.set(socket, settle);
	socket.once("close", () => {
		uiStreams.delete(socket);
		if (sockets.delete(socket)) settle();
	});
}

// 仅观察 Node HTTP 客户端已经关联的 socket，不改变连接池、读流或请求头。
function observeHttpClient(event: unknown) {
	try {
		const data = event as { socket?: Socket; request?: { socket?: Socket; path?: string } };
		const socket = data.socket ?? data.request?.socket;
		if (!(socket instanceof Socket) || socket.destroyed) return;
		const path = data.request?.path?.split("?", 1)[0] ?? "";
		const ai = /\/(chat\/completions|messages|responses|embeddings)$/.test(path) && !path.startsWith("/api/trpc/");
		if (ai) recordNetworkEvent({ layer: "application", feature: "model.http" });
		const observe = () => {
			if (socket.destroyed) return;
			if (
				socket.remotePort &&
				localPorts.has(socket.remotePort) &&
				["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? "")
			)
				return;
			const feature = ai
				? "model.http"
				: path.includes("/terminal/")
					? "terminal"
					: path.includes("state-stream")
						? "state"
						: "http";
			sockets.get(socket)?.();
			featureBySocket.set(socket, feature);
			acceptSocket(socket, "outbound", feature);
		};
		if (socket.connecting) socket.once("connect", observe);
		else observe();
	} catch {
		/* 其他 HTTP 客户端可能不提供 Node Socket。 */
	}
}
const clients = ["http.client.request.start", "undici:client:sendHeaders"].map((name) => channel(name));
export function startNetworkMeter(readHealth: () => { samples: number; samplingMs: number }) {
	const meter = createNetworkMeter();
	active = meter;
	for (const client of clients) client.subscribe(observeHttpClient);
	const flush = () => {
		try {
			for (const settle of sockets.values()) settle();
			const { samples, samplingMs } = readHealth();
			const window = meter.take(Date.now(), samples, samplingMs, process.platform === "darwin");
			if (window.end === window.start && window.rows.length) window.end++;
			window.uiConnected = uiSeen || uiStreams.size > 0;
			uiSeen = false;
			if (window.end > window.start)
				appendDiagnosticEventToRotatingJsonlJournal(networkChannel, { schemaVersion: 1, ...window });
		} catch {
			/* 诊断失败不得影响推流。 */
		}
	};
	const interval = setInterval(flush, 60000);
	interval.unref();
	return {
		add: meter.add,
		stop() {
			clearInterval(interval);
			for (const client of clients) client.unsubscribe(observeHttpClient);
			if (active === meter) {
				flush();
				active = undefined;
				sockets.clear();
				uiStreams.clear();
				uiSeen = false;
			}
		},
	};
}

// Socket 视图是独立交叉检查。升级时先结 HTTP 账，再切换到 WS，不能逐请求减共享连接计数。
export function observeNetworkServer(server: Server, tls: boolean, peer: boolean, procedures: object) {
	const source = peer ? "peer-ingress" : "ui";

	server.once("listening", () => {
		const addr = server.address();
		if (addr && typeof addr !== "string") {
			localPorts.add(addr.port);
			server.once("close", () => localPorts.delete(addr.port));
		}
	});
	server.on(tls ? "secureConnection" : "connection", (socket: Socket) => acceptSocket(socket, source));
	server.prependListener("request", (req, res) => trackRequest(req, res, source, procedures));
}
export function markNetworkUpgrade(
	client: Socket,
	feature: "terminal" | "state",
	source: "ui" | "peer-ingress",
	peer = "",
) {
	if (!active || !sockets.has(client)) return;
	sockets.get(client)?.();
	featureBySocket.set(client, feature);
	socketPeers.set(client, peer);
	if (source === "ui") {
		uiSeen = true;
		uiStreams.add(client);
	}
	active.add({ layer: "socket", feature, source, peer });
}
export function httpFeature(url: string, procedures: object) {
	const path = url.split("?", 1)[0] ?? "";
	const name = path.split("/api/trpc/")[1];
	if (!name)
		return /\/(files?|materials?|attachments?|download|task-file-download|(?:peer-)?file-exchange)(\/|$)/.test(path)
			? "file"
			: "http";
	if (/subscriptionQuota|claudeAccountUsageMonitor/i.test(name)) return "http";
	if (name.includes(",")) return "trpc.batch";
	return Object.hasOwn(procedures, name) ? "trpc." + name : "http";
}
function trackRequest(req: IncomingMessage, res: ServerResponse, source: string, procedures: object) {
	const meter = active;
	if (!meter) return;
	const feature = httpFeature(req.url ?? "", procedures);
	const counter = { original: 0, encoded: 0 };
	bodyCounters.set(res, counter);
	observeBody(res, counter, "encoded");
	res.once("close", () => {
		const sent = counter.encoded;
		const paired =
			res.writableFinished &&
			/^(br|gzip|deflate)$/.test(String(res.getHeader("content-encoding"))) &&
			counter.original !== sent &&
			counter.original > 0 &&
			sent > 0 &&
			req.method !== "HEAD";
		const size = Number(req.headers["content-length"]);
		const received = req.complete && Number.isSafeInteger(size) && size >= 0 ? size : 0;
		meter.add({
			layer: "application",
			feature,
			source,
			received,
			sent: req.method === "HEAD" || res.statusCode === 304 || res.statusCode === 204 ? 0 : sent,
			compressedBytes: paired ? sent : 0,
			originalBytes: paired ? counter.original : 0,
			failed: Number(!res.writableFinished || res.statusCode >= 400),
		});
	});
}

export function recordNetworkMessage(feature: string, data: number | string | RawData, incoming = false, peer = "") {
	if (!active) return;
	const bytes =
		typeof data === "number"
			? data
			: typeof data === "string"
				? Buffer.byteLength(data)
				: Array.isArray(data)
					? data.reduce((n, v) => n + v.byteLength, 0)
					: data.byteLength;
	active.add({ layer: "application", feature, peer, ...(incoming ? { received: bytes } : { sent: bytes }) });
}

export function stateMessageFeature(payload: string) {
	return (
		"state." +
		(/^\{"type":"(snapshot|projects_updated|workspace_state_updated|state_snapshot_v2|state_version_v2|state_delta_v2|workspace_metadata_updated|system_load_and_runtime_status_updated|task_sessions_updated|task_resource_usage_snapshots_updated)"/.exec(
			payload.slice(0, 96),
		)?.[1] ?? "other")
	);
}
export function recordNetworkEvent(event: Traffic) {
	active?.add(event);
}

type BodyCounter = { original: number; encoded: number };
const bodyCounters = new WeakMap<ServerResponse, BodyCounter>();
export function observeOriginalHttpBody(res: ServerResponse) {
	const counter = bodyCounters.get(res);
	if (counter) observeBody(res, counter, "original");
}
function observeBody(res: ServerResponse, counter: BodyCounter, key: keyof BodyCounter) {
	// 分别在 compression 内外观察正文，不读取请求流、不更改背压。
	const write = res.write,
		end = res.end;
	const measure = (chunk: unknown, encoding: unknown) => {
		if (typeof chunk === "string")
			counter[key] += Buffer.byteLength(
				chunk,
				typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8",
			);
		else if (chunk instanceof Uint8Array) counter[key] += chunk.byteLength;
	};
	res.write = function (this: ServerResponse, ...args: Parameters<typeof write>) {
		measure(args[0], args[1]);
		return Reflect.apply(write, this, args);
	} as typeof write;
	res.end = function (this: ServerResponse, ...args: Parameters<typeof end>) {
		measure(args[0], args[1]);
		return Reflect.apply(end, this, args);
	} as typeof end;
}
