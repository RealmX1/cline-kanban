import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
	configure,
	executePrepared,
	prepare,
	type Request,
	resume,
	run,
} from "../../../src/external-delegation/engine";
import * as hosts from "../../../src/external-delegation/hosts";
import { discoverRemote, recoverRemote, resolveTarget, runRemote } from "../../../src/external-delegation/remote";
import * as claude from "../../../src/external-delegation/remote-claude";
import { DELEGATION_PATH } from "../../../src/external-delegation/remote-protocol";
import {
	issuePeerKanbanInstanceAccessGrant,
	revokeIssuedPeerKanbanInstanceAccessGrant,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import * as administration from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	updatePeerKanbanInstanceAccessLocalSettings,
} from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	createPeerKanbanInstanceIngressServerManager,
	type PeerKanbanInstanceIngressServerManager,
} from "../../../src/server/peer-kanban-instance-ingress-server";
import { createTempDir } from "../../utilities/temp-dir";

let manager: PeerKanbanInstanceIngressServerManager | undefined;

afterEach(async () => {
	await manager?.close();
	manager = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function pair() {
	const home = createTempDir("kanban-peer-delegation-").path;
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port } });
	manager = createPeerKanbanInstanceIngressServerManager({
		createTrpcContextForPeerKanbanInstanceAccessor: async () => {
			throw new Error("测试只开启专用 WS");
		},
		warn: () => {},
	});
	await manager.reconcileWithPersistedSettings();
	const { accessToken, grant } = await issuePeerKanbanInstanceAccessGrant({
		accessorDisplayName: "M2",
		permissionLevel: "operate",
	});
	const target = (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId;
	await upsertPairedPeerKanbanInstance({
		persistentKanbanInstanceId: target,
		displayName: "ws-a",
		grantId: grant.grantId,
		accessToken,
		addedAtEpochMs: Date.now(),
		ingressBaseUrl: `http://127.0.0.1:${port}`,
	});
	// 同进程中明确模拟另一实例的握手身份。grant 绑定、接收策略及 WebSocket 均走真实入口。
	vi.spyOn(administration, "checkPairedPeerKanbanInstanceRecord").mockImplementation(async (peer) => ({
		reachable: true,
		compatibility: "compatible",
		kanbanRuntimeCodeVersionMatchesLocal: true,
		activeEndpointId: peer.activeIngressEndpointId,
		handshake: await administration.answerPeerKanbanInstanceIngressHandshakeAsOwningInstance(
			{
				grantId: grant.grantId,
				permissionLevel: "operate",
				accessorDisplayName: "M2",
				accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			},
			{
				accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
				accessorDisplayName: "M2",
				accessorPeerProtocolVersion: 1,
				accessorKanbanRuntimeCodeVersion: "test",
			},
		),
	}));
	return { target, grantId: grant.grantId, port };
}

it("独立接收开关和只读门控，按 grant 续接会话并复用冻结报告", async () => {
	const { target } = await pair();
	expect(await resolveTarget("ws-a")).toBe(target);
	await expect(discoverRemote("ws-a")).rejects.toThrow("未开启");
	await updatePeerKanbanInstanceAccessLocalSettings({ acceptsDelegations: true });
	vi.spyOn(hosts, "discoverHost").mockResolvedValue({ agent: "claude", available: true, models: ["test"] });
	expect((await discoverRemote(target)).models).toEqual(["test"]);
	const execute = vi.spyOn(claude, "executeClaude").mockImplementation(async (request, nativeId, _cwd, tool) => {
		await expect(tool(randomUUID(), "write", { path: "file", content: "bad" })).rejects.toThrow("只读");
		const report = await tool(randomUUID(), "read", { path: "file" });
		return { report, nativeId, model: request.model, raw: "frozen" };
	});
	const tool = vi.fn(async () => "candidate");
	const signal = new AbortController().signal;
	const request = { id: "review", model: "test", prompt: "inspect", writable: false };
	const result = await runRemote(target, request, tool, signal);
	expect(result.report).toEqual("candidate");
	expect(await runRemote(target, request, tool, signal)).toEqual(result);
	expect(await recoverRemote(target, request.id, signal)).toEqual(result);
	await expect(recoverRemote(target, "unknown", signal)).rejects.toThrow("拒绝重复");
	expect(execute).toHaveBeenCalledTimes(1);
	expect(tool).toHaveBeenCalledTimes(1);
	await expect(runRemote(target, { ...request, prompt: "other" }, tool, signal)).rejects.toThrow("绑定");
	await expect(runRemote(target, { ...request, id: "forged", nativeId: randomUUID() }, tool, signal)).rejects.toThrow(
		"未找到",
	);
	expect(await runRemote(target, { ...request, id: "next", nativeId: result.nativeId }, tool, signal)).toEqual(result);
	expect(execute.mock.calls[0][2]).toBe(execute.mock.calls[1][2]);
});

it.each(["cancel", "revoke", "disable"])("执行时 %s 会中断双端，禁重放未知结果", async (action) => {
	const { target, grantId } = await pair();
	await updatePeerKanbanInstanceAccessLocalSettings({ acceptsDelegations: true });
	const abort = new AbortController();
	let start!: () => void;
	const started = new Promise<void>((resolve) => {
		start = resolve;
	});
	let stop!: () => void;
	const stopped = new Promise<void>((resolve) => {
		stop = resolve;
	});
	const execute = vi
		.spyOn(claude, "executeClaude")
		.mockImplementation(async (_request, _nativeId, _cwd, _tool, controller) => {
			controller.signal.addEventListener("abort", () => stop(), { once: true });
			start();
			await stopped;
			throw new Error("cancelled");
		});
	const disconnect = vi.fn();
	let identity!: (id: string) => void;
	const identified = new Promise<string>((resolve) => {
		identity = resolve;
	});
	const request = { id: "write", prompt: "go", writable: true };
	const tool = vi.fn(async () => "ok");
	const result = expect(runRemote(target, request, tool, abort.signal, disconnect, identity)).rejects.toThrow();
	await started;
	expect(await identified).toMatch(/^[0-9a-f-]{36}$/);
	if (action === "cancel") abort.abort();
	else {
		if (action === "revoke") await revokeIssuedPeerKanbanInstanceAccessGrant(grantId);
		else await updatePeerKanbanInstanceAccessLocalSettings({ acceptsDelegations: false });
		await manager?.disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
	}
	await result;
	await stopped;
	expect(disconnect).toHaveBeenCalledOnce();
	if (action === "cancel") {
		await expect(runRemote(target, request, tool, new AbortController().signal)).rejects.toThrow("拒绝重复");
		expect(execute).toHaveBeenCalledOnce();
	}
});

it("直接升级专用通道也必须验证令牌、配对、权限及接收开关", async () => {
	const { port } = await pair();
	const status = (token: string) =>
		new Promise<number>((resolve, reject) => {
			const socket = new WebSocket(`ws://127.0.0.1:${port}${DELEGATION_PATH}`, {
				headers: { authorization: `Bearer ${token}`, "x-kanban-peer-instance-access-protocol-version": "1" },
			});
			socket.on("error", reject);
			socket.once("open", () => {
				socket.terminate();
				reject(new Error("意外通过授权"));
			});
			socket.once("unexpected-response", (_request, response) => {
				response.resume();
				resolve(response.statusCode ?? 0);
			});
		});
	expect(await status("invalid")).toBe(401);
	const { accessToken, grant } = await issuePeerKanbanInstanceAccessGrant({
		accessorDisplayName: "other",
		permissionLevel: "read",
	});
	await updatePeerKanbanInstanceAccessLocalSettings({ acceptsDelegations: true });
	expect(await status(accessToken)).toBe(403);
	await administration.answerPeerKanbanInstanceIngressHandshakeAsOwningInstance(
		{
			grantId: grant.grantId,
			permissionLevel: "read",
			accessorDisplayName: "other",
			accessorPersistentKanbanInstanceId: null,
		},
		{
			accessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
			accessorDisplayName: "other",
			accessorPeerProtocolVersion: 1,
			accessorKanbanRuntimeCodeVersion: "test",
		},
	);
	expect(await status(accessToken)).toBe(403);
});

it("跨设备审查读冻结候选，Peer 修改原目录，撤权禁止再续接", async () => {
	const { target } = await pair();
	await updatePeerKanbanInstanceAccessLocalSettings({ acceptsDelegations: true });
	vi.spyOn(hosts, "discoverHost").mockResolvedValue({ agent: "claude", available: true, models: ["test"] });
	const cwd = join(await realpath(homedir()), "candidate");
	await mkdir(cwd);
	const path = join(cwd, "review.md");
	await writeFile(path, "first");
	const request: Request = { version: 1, agent: "claude", key: "review", cwd, prompt: "inspect", model: "test" };
	await configure("ws-a", "default");
	const record = await prepare(request);
	expect(record.executionInstance).toBe(target);
	await writeFile(path, "second");
	vi.spyOn(claude, "executeClaude").mockImplementation(async (req, nativeId, remoteDir, tool) => {
		expect(remoteDir).not.toBe(cwd);
		const report = await tool(randomUUID(), "read", { path: "review.md" });
		if (req.writable) await tool(randomUUID(), "write", { path: "review.md", content: "edited" });
		return { report, nativeId, model: "test", raw: report };
	});
	const review = await executePrepared(record.id);
	expect(review.report, review.error).toBe("first");
	const peer = { ...request, key: "peer", access: "peer" as const };
	const guard = vi.fn(async () => {});
	await expect(run(peer, guard)).rejects.toThrow("未授予");
	await configure(target, "trust");
	const started = await run(peer, guard);
	expect(started.report, started.error).toBe("second");
	expect(await readFile(path, "utf8")).toBe("edited");
	expect((await resume(started.id, "continue", guard)).report).toBe("edited");
	await configure(target, "revoke");
	expect(await resume(started.id, "continue", guard)).toMatchObject({
		status: "failed",
		error: expect.stringContaining("已撤销"),
	});
});
