import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
import { discoverHost } from "./hosts";
import { executeClaude } from "./remote-claude";
import { fromOwner, MAX_FRAME_BYTES, outcomeSchema, type RemoteRequest, type Tool } from "./remote-protocol";

const server = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, clientTracking: false });
const activeSessions = new Set<string>();

function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

function grantRoot(grantId: string) {
	return join(getPeerKanbanInstanceAccessStorageDirectoryPath(), "delegations", digest(grantId));
}

async function readCompleted(grantId: string, id: string, fingerprint?: string) {
	const path = join(grantRoot(grantId), "runs", digest(id), "result.json");
	const stored = await readFile(path, "utf8").catch(() => null);
	if (!stored) throw new Error("该委派正在执行或结果尚未确认，拒绝重复执行。");
	const previous = JSON.parse(stored);
	if (fingerprint !== undefined && previous.fingerprint !== fingerprint) throw new Error("委派 ID 已绑定其他请求。");
	return outcomeSchema.parse(previous.outcome);
}

// 同一 grant 才能续接该原生会话。执行 ID 先原子占位，异常中断后不得重放有副作用的请求。
async function execute(
	grantId: string,
	request: RemoteRequest,
	call: Tool,
	identity: (nativeId: string) => void,
	controller: AbortController,
) {
	const root = grantRoot(grantId);
	const runs = join(root, "runs");
	const sessions = join(root, "sessions");
	await mkdir(runs, { recursive: true, mode: 0o700 });
	await mkdir(sessions, { recursive: true, mode: 0o700 });
	const dir = join(runs, digest(request.id));
	const report = join(dir, "result.json");
	const fingerprint = digest(JSON.stringify(request));
	try {
		await mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		const cached = await readCompleted(grantId, request.id, fingerprint);
		identity(cached.nativeId);
		return cached;
	}
	const nativeId = request.nativeId ?? randomUUID();
	const cwd = join(sessions, nativeId);
	if (request.nativeId) {
		if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error("此授权下未找到指定的原生会话。");
	} else {
		await mkdir(cwd, { mode: 0o700 });
	}
	if (activeSessions.has(cwd)) throw new Error("该 Claude 会话正在执行。");
	activeSessions.add(cwd);
	try {
		controller.signal.throwIfAborted();
		identity(nativeId);
		const outcome = outcomeSchema.parse(await executeClaude(request, nativeId, cwd, call, controller));
		if (outcome.nativeId !== nativeId) throw new Error("Claude 返回了不同的会话身份。");
		const temp = join(dir, "pending.json");
		await writeFile(temp, JSON.stringify({ fingerprint, outcome }), { mode: 0o600 });
		await rename(temp, report);
		return outcome;
	} finally {
		activeSessions.delete(cwd);
	}
}

export function acceptDelegationUpgrade(
	request: IncomingMessage,
	socket: Socket,
	head: Buffer,
	grantId: string,
	audit: (operation: string, success: boolean) => void,
) {
	server.handleUpgrade(request, socket, head, (ws) => {
		const controller = new AbortController();
		const pending = new Map<string, { resolve: (content: string) => void; reject: (error: Error) => void }>();
		let started = false;
		let operation = "connect";
		let finished = false;
		function record(success: boolean) {
			if (finished) return;
			finished = true;
			audit(operation, success);
		}
		let alive = true;
		const heartbeat = setInterval(() => {
			if (!started || !alive) return ws.terminate();
			alive = false;
			ws.ping();
		}, 30_000);
		heartbeat.unref();
		ws.on("pong", () => {
			alive = true;
		});
		ws.on("error", () => ws.terminate());
		ws.once("close", () => {
			clearInterval(heartbeat);
			record(false);
			controller.abort();
			for (const item of pending.values()) item.reject(new Error("委派连接已断开"));
			pending.clear();
		});
		function send(value: unknown) {
			if (ws.readyState !== WebSocket.OPEN) return;
			const payload = JSON.stringify(value);
			if (Buffer.byteLength(payload) > MAX_FRAME_BYTES) throw new Error("委派结果超过单帧上限。");
			ws.send(payload);
		}
		const call: Tool = (id, op, args) =>
			new Promise((resolve, reject) => {
				if (ws.readyState !== WebSocket.OPEN || controller.signal.aborted) throw new Error("委派连接已断开");
				pending.set(id, { resolve, reject });
				send({ type: "call", id, op, args });
			});
		async function receive(payload: string) {
			const message = fromOwner.parse(JSON.parse(payload));
			if (message.type === "reply") {
				const waiter = pending.get(message.id);
				if (!waiter) throw new Error("未知工具请求。");
				pending.delete(message.id);
				if (message.failed) waiter.reject(new Error(message.content));
				else waiter.resolve(message.content);
				return;
			}
			if (started) throw new Error("一条连接只能发起一次委派。");
			started = true;
			operation = message.type;
			if (message.type === "discover") send({ type: "host", host: await discoverHost("claude") });
			else if (message.type === "recover")
				send({ type: "recovered", id: message.id, outcome: await readCompleted(grantId, message.id) });
			else {
				const outcome = await execute(
					grantId,
					message.request,
					call,
					(nativeId) => send({ type: "identity", nativeId }),
					controller,
				);
				send({ type: "result", outcome });
			}
			record(true);
			ws.close();
		}
		ws.on("message", (data) => {
			void receive(data.toString()).catch((error) => {
				controller.abort();
				send({ type: "failed", message: error instanceof Error ? error.message.slice(0, 2048) : "委派执行失败。" });
				ws.close();
			});
		});
	});
}
