import { mkdir, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
	revokeIssuedPeerKanbanInstanceAccessGrant,
	setIssuedPeerKanbanInstanceAccessGrantPermissionLevel,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	createPeerKanbanInstanceIngressServerManager,
	PEER_KANBAN_INSTANCE_INGRESS_HEADERS_TIMEOUT_MS,
	PEER_KANBAN_INSTANCE_INGRESS_KEEP_ALIVE_TIMEOUT_MS,
	type PeerKanbanInstanceIngressServerManager,
} from "../../../src/server/peer-kanban-instance-ingress-server";
import {
	type LoadSensitiveDeadlineAnnotatingTestContext,
	waitForConditionWithinLoadSensitiveTwoTierDeadline,
} from "../../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { createTempDir } from "../../utilities/temp-dir";

// 对端入口监听的生命周期：这些行为只在真实的 TCP 连接上才看得出来，所以用真实端口，但不起整个 runtime。

const managers: PeerKanbanInstanceIngressServerManager[] = [];
const blockers: Server[] = [];
const clientSockets: Socket[] = [];

afterEach(async () => {
	for (const socket of clientSockets.splice(0)) socket.destroy();
	for (const manager of managers.splice(0)) await manager.close();
	await Promise.all(blockers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
	vi.unstubAllEnvs();
});

function useIsolatedRuntimeHome() {
	const home = createTempDir("kanban-peer-ingress-lifecycle-");
	vi.stubEnv("HOME", home.path);
	vi.stubEnv("USERPROFILE", home.path);
}

async function findFreePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

function createManager(warnings: string[] = []) {
	const acceptedTerminalUpgrades: Array<{ socket: Socket; clientIdPrefix: string; url: string }> = [];
	const acceptedStateStreamUpgrades: Array<{ socket: Socket; grantId: string; permissionLevel: string }> = [];
	const manager = createPeerKanbanInstanceIngressServerManager({
		// 测试里不需要真的终端：握住连接、回一个最小的 101，足以观察连接此后是否被入口断开。
		acceptAuthenticatedTerminalWebSocketUpgrade: (request, socket, _head, options) => {
			socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			acceptedTerminalUpgrades.push({ socket, clientIdPrefix: options.clientIdPrefix, url: request.url ?? "" });
		},
		acceptAuthenticatedPeerStateStreamWebSocketUpgrade: (_request, socket, _head, context) => {
			socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			acceptedStateStreamUpgrades.push({
				socket,
				grantId: context.principal.grantId,
				permissionLevel: context.principal.permissionLevel,
			});
		},
		createTrpcContextForPeerKanbanInstanceAccessor: async () => {
			throw new Error("本测试不走 tRPC");
		},
		warn: (message) => warnings.push(message),
		timing: { liveConnectionGrantRecheckIntervalMs: 50, listenRetryInitialDelayMs: 80 },
	});
	managers.push(manager);
	return { manager, acceptedTerminalUpgrades, acceptedStateStreamUpgrades };
}

async function requestPeerStateStreamUpgrade(
	port: number,
	accessToken: string,
	extraHeaders: string[] = ["x-kanban-peer-instance-access-protocol-version: 1"],
): Promise<{ statusLine: string; socket: Socket }> {
	const socket = connect({ host: "127.0.0.1", port });
	clientSockets.push(socket);
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	socket.write(
		[
			"GET /api/peer-state/ws HTTP/1.1",
			`Host: 127.0.0.1:${port}`,
			"Upgrade: websocket",
			"Connection: Upgrade",
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
			"Sec-WebSocket-Version: 13",
			`Authorization: Bearer ${accessToken}`,
			...extraHeaders,
			"",
			"",
		].join("\r\n"),
	);
	const statusLine = await new Promise<string>((resolve) => {
		let received = "";
		socket.on("data", (chunk) => {
			received += String(chunk);
			if (received.includes("\r\n")) resolve(received.split("\r\n")[0] ?? "");
		});
		socket.once("close", () => resolve(received.split("\r\n")[0] ?? "(closed without response)"));
	});
	return { statusLine, socket };
}

// 发一条原始的终端升级请求，返回应答首行与这条连接本身。
async function requestTerminalUpgrade(
	port: number,
	accessToken: string,
	taskId: string,
	extraHeaders: string[] = ["x-kanban-peer-instance-access-protocol-version: 1"],
): Promise<{ statusLine: string; socket: Socket }> {
	const socket = connect({ host: "127.0.0.1", port });
	clientSockets.push(socket);
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	socket.write(
		[
			`GET /api/terminal/io?taskId=${encodeURIComponent(taskId)}&workspaceId=project&clientId=c1 HTTP/1.1`,
			`Host: 127.0.0.1:${port}`,
			"Upgrade: websocket",
			"Connection: Upgrade",
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
			"Sec-WebSocket-Version: 13",
			`Authorization: Bearer ${accessToken}`,
			...extraHeaders,
			"",
			"",
		].join("\r\n"),
	);
	const statusLine = await new Promise<string>((resolve) => {
		let received = "";
		socket.on("data", (chunk) => {
			received += String(chunk);
			if (received.includes("\r\n")) resolve(received.split("\r\n")[0] ?? "");
		});
		socket.once("close", () => resolve(received.split("\r\n")[0] ?? "(closed without response)"));
	});
	return { statusLine, socket };
}

async function bindGrantToAccessor(grantId: string) {
	await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
		grantId,
		accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
		accessorDisplayName: "来访实例",
	});
}

const socketCloses = (socket: Socket, description: string, testContext: LoadSensitiveDeadlineAnnotatingTestContext) =>
	waitForConditionWithinLoadSensitiveTwoTierDeadline(
		testContext,
		{
			waitedForDescription: description,
			softDeadlineMsExpectedOnUncontendedHost: 1_500,
			hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
		},
		() => socket.destroyed,
	);

describe("对端入口监听的生命周期", () => {
	it("设置文件内容不合法时入口保持关闭并告警，不抛错", async () => {
		useIsolatedRuntimeHome();
		const directory = getPeerKanbanInstanceAccessStorageDirectoryPath();
		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, "peer-kanban-instance-access-local-settings.json"),
			JSON.stringify({
				schemaVersion: 1,
				settings: { acceptsNewTasksFromPeerInstances: false, ingressListener: { host: "127.0.0.1", port: 0 } },
			}),
		);
		const warnings: string[] = [];
		const { manager } = createManager(warnings);
		await expect(manager.reconcileWithPersistedSettings()).resolves.toBeNull();
		expect(warnings.join("\n")).toContain("入口保持关闭");
	});

	it("启动时端口被占：先告警，端口释放后自动重试成功", async (testContext) => {
		useIsolatedRuntimeHome();
		const port = await findFreePort();
		const blocker = createServer();
		blockers.push(blocker);
		await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve));
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port } });
		const warnings: string[] = [];
		const { manager } = createManager(warnings);
		await expect(manager.reconcileWithPersistedSettings()).resolves.toBeNull();
		expect(warnings.join("\n")).toContain("后重试");
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
		blockers.length = 0;
		const { accessToken } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "read",
		});
		let lastStatusLine = "";
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			testContext,
			{
				waitedForDescription: "入口在端口释放后重新监听",
				softDeadlineMsExpectedOnUncontendedHost: 2_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 15_000,
			},
			async () => {
				try {
					lastStatusLine = (await requestTerminalUpgrade(port, accessToken, "abc12")).statusLine;
					return lastStatusLine.startsWith("HTTP/1.1");
				} catch {
					return false;
				}
			},
		);
		// read 档到不了终端，但能得到应答就说明入口已经起来了。
		expect(lastStatusLine).toContain("403");
	});

	it("终端升级：档位不足、用户 shell 终端、协议号不一致都被拒；合格的请求被接受并带来访实例前缀", async () => {
		useIsolatedRuntimeHome();
		const port = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port } });
		const { manager, acceptedTerminalUpgrades } = createManager();
		await manager.reconcileWithPersistedSettings();
		const operateOnly = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "operate",
		});
		await bindGrantToAccessor(operateOnly.grant.grantId);
		const withTerminal = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "act_as_user",
		});
		await bindGrantToAccessor(withTerminal.grant.grantId);

		expect((await requestTerminalUpgrade(port, operateOnly.accessToken, "abc12")).statusLine).toContain("403");
		for (const userShellTerminalId of [
			"__home_terminal__",
			"__detail_terminal__:abc12",
			"__home_agent__:project:claude",
		]) {
			expect(
				(await requestTerminalUpgrade(port, withTerminal.accessToken, userShellTerminalId)).statusLine,
				userShellTerminalId,
			).toContain("403");
		}
		expect((await requestTerminalUpgrade(port, withTerminal.accessToken, "abc12", [])).statusLine).toContain("426");
		expect(
			(
				await requestTerminalUpgrade(port, withTerminal.accessToken, "abc12", [
					"x-kanban-peer-instance-access-protocol-version: 2",
				])
			).statusLine,
		).toContain("426");
		expect((await requestTerminalUpgrade(port, `${withTerminal.accessToken}x`, "abc12")).statusLine).toContain("401");
		expect(acceptedTerminalUpgrades).toHaveLength(0);

		expect((await requestTerminalUpgrade(port, withTerminal.accessToken, "abc12")).statusLine).toContain("101");
		expect(acceptedTerminalUpgrades.map((accepted) => accepted.clientIdPrefix)).toEqual(["peer-aaaaaaaaaaaa-"]);
	});

	it("撤销 grant 后，已经建立的终端连接被断开：立即清扫与定时复核各自都能做到", async (testContext) => {
		useIsolatedRuntimeHome();
		const port = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port } });
		const { manager } = createManager();
		await manager.reconcileWithPersistedSettings();
		const revokedLater = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "act_as_user",
		});
		await bindGrantToAccessor(revokedLater.grant.grantId);
		const downgradedLater = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Mac mini",
			permissionLevel: "act_as_user",
		});
		await bindGrantToAccessor(downgradedLater.grant.grantId);
		const untouched = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "ws-a",
			permissionLevel: "act_as_user",
		});
		await bindGrantToAccessor(untouched.grant.grantId);

		const first = await requestTerminalUpgrade(port, revokedLater.accessToken, "abc12");
		const second = await requestTerminalUpgrade(port, downgradedLater.accessToken, "abc12");
		const third = await requestTerminalUpgrade(port, untouched.accessToken, "abc12");
		expect([first.statusLine, second.statusLine, third.statusLine].every((line) => line.includes("101"))).toBe(true);

		// 立即清扫：改权接口在改完后会调用它。
		await revokeIssuedPeerKanbanInstanceAccessGrant(revokedLater.grant.grantId);
		await manager.disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
		await socketCloses(first.socket, "被撤销 grant 的终端连接断开", testContext);

		// 定时复核：不调用清扫，只改授权文件（等同 runtime 之外的直接改写），连接同样会断。
		await setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(downgradedLater.grant.grantId, "operate");
		await socketCloses(second.socket, "被降档 grant 的终端连接断开", testContext);

		expect(third.socket.destroyed).toBe(false);
	});

	it("有终端连接开着时改入口地址：不被卡住，旧连接被断开，新地址可用", async (testContext) => {
		useIsolatedRuntimeHome();
		const firstPort = await findFreePort();
		const secondPort = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port: firstPort } });
		const { manager } = createManager();
		await manager.reconcileWithPersistedSettings();
		const grant = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "act_as_user",
		});
		await bindGrantToAccessor(grant.grant.grantId);
		const open = await requestTerminalUpgrade(firstPort, grant.accessToken, "abc12");
		expect(open.statusLine).toContain("101");

		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port: secondPort } });
		const startedAt = Date.now();
		await expect(manager.reconcileWithPersistedSettings()).resolves.toEqual({ host: "127.0.0.1", port: secondPort });
		expect(Date.now() - startedAt).toBeLessThan(3_000);
		// 服务端已销毁它那一端；客户端这一端稍后才观察到关闭。
		await socketCloses(open.socket, "换监听后旧终端连接断开", testContext);
		expect((await requestTerminalUpgrade(secondPort, grant.accessToken, "abc12")).statusLine).toContain("101");
	});

	it("对端状态流 /api/peer-state/ws：未配对 grant 被拒 403，已绑定 read 档可接入，撤权/改档立即断开，开关改动触发通知", async (testContext) => {
		useIsolatedRuntimeHome();
		const port = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port } });
		let settingsChangedNotifications = 0;
		const acceptedStateStreamUpgrades: string[] = [];
		const manager = createPeerKanbanInstanceIngressServerManager({
			acceptAuthenticatedPeerStateStreamWebSocketUpgrade: (_request, socket, _head, context) => {
				acceptedStateStreamUpgrades.push(context.principal.grantId);
				socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			},
			onPeerAccessSettingsChanged: () => {
				settingsChangedNotifications += 1;
			},
			createTrpcContextForPeerKanbanInstanceAccessor: async () => {
				throw new Error("unexpected tRPC call");
			},
			warn: () => undefined,
			timing: { liveConnectionGrantRecheckIntervalMs: 50, listenRetryInitialDelayMs: 50 },
		});
		managers.push(manager);
		await manager.reconcileWithPersistedSettings();

		const readGrant = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "read",
		});
		const revokedGrant = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2-revoked",
			permissionLevel: "read",
		});

		// 尚未完成握手配对的 grant 不允许接入状态流（与 tRPC / 终端一致返回 403）。
		expect((await requestPeerStateStreamUpgrade(port, readGrant.accessToken)).statusLine).toContain("403");
		expect(acceptedStateStreamUpgrades).toHaveLength(0);

		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: readGrant.grant.grantId,
			accessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
			accessorDisplayName: "M2",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: revokedGrant.grant.grantId,
			accessorPersistentKanbanInstanceId: "cccccccccccc",
			accessorDisplayName: "M2-revoked",
		});

		expect(
			(
				await requestPeerStateStreamUpgrade(port, readGrant.accessToken, [
					"Origin: http://evil.example",
					"x-kanban-peer-instance-access-protocol-version: 1",
				])
			).statusLine,
		).toContain("403");
		expect((await requestPeerStateStreamUpgrade(port, `${readGrant.accessToken}x`)).statusLine).toContain("401");
		expect(
			(
				await requestPeerStateStreamUpgrade(port, readGrant.accessToken, [
					"x-kanban-peer-instance-access-protocol-version: 2",
				])
			).statusLine,
		).toContain("426");
		expect(acceptedStateStreamUpgrades).toHaveLength(0);

		const upgradedRead = await requestPeerStateStreamUpgrade(port, readGrant.accessToken);
		const upgradedRevoked = await requestPeerStateStreamUpgrade(port, revokedGrant.accessToken);
		expect(upgradedRead.statusLine).toContain("101");
		expect(upgradedRevoked.statusLine).toContain("101");

		// 修改接收新任务开关，即使监听地址未变也会通知状态流广播更新。
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true });
		await manager.reconcileWithPersistedSettings();
		expect(settingsChangedNotifications).toBeGreaterThanOrEqual(1);

		// 撤权立即断开。
		await revokeIssuedPeerKanbanInstanceAccessGrant(revokedGrant.grant.grantId);
		await manager.disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
		await socketCloses(upgradedRevoked.socket, "撤权后对端状态流断开", testContext);

		// 权限升档也会主动断开，促使来访方重连并立即获得最新权限档位。
		await setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(readGrant.grant.grantId, "act_as_user");
		await socketCloses(upgradedRead.socket, "改档后对端状态流断开重连", testContext);
	});

	it("入口 HTTP/HTTPS 监听配置长 Keep-Alive（≥60s 且小于 headersTimeout）以避免跨洋链路反复冷握手", async () => {
		expect(PEER_KANBAN_INSTANCE_INGRESS_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
		expect(PEER_KANBAN_INSTANCE_INGRESS_KEEP_ALIVE_TIMEOUT_MS).toBeLessThan(
			PEER_KANBAN_INSTANCE_INGRESS_HEADERS_TIMEOUT_MS,
		);

		useIsolatedRuntimeHome();
		const port = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port } });
		const { manager } = createManager();
		await manager.reconcileWithPersistedSettings();

		const socket = connect(port, "127.0.0.1");
		clientSockets.push(socket);
		const rawResponseHeaders = await new Promise<string>((resolve, reject) => {
			socket.once("error", reject);
			socket.once("connect", () => {
				socket.write(
					`GET /api/trpc/projects.list HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`,
				);
			});
			let buffer = "";
			const onData = (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				const endIndex = buffer.indexOf("\r\n\r\n");
				if (endIndex >= 0) {
					socket.off("data", onData);
					resolve(buffer.slice(0, endIndex));
				}
			};
			socket.on("data", onData);
		});
		const keepAliveMatch = /^keep-alive:\s*timeout=(\d+)/im.exec(rawResponseHeaders);
		expect(keepAliveMatch).not.toBeNull();
		expect(Number(keepAliveMatch?.[1])).toBe(Math.floor(PEER_KANBAN_INSTANCE_INGRESS_KEEP_ALIVE_TIMEOUT_MS / 1000));
	});
});
