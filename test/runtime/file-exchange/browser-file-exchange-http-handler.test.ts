import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import {
	createServer as createHttpServer,
	type Server as HttpServer,
	request as httpRequest,
	type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "../../../src/core/peer-kanban-instance-qualified-workspace-id";
import {
	BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH,
	BROWSER_FILE_EXCHANGE_UPLOAD_PATH,
	handleBrowserFileExchangeDownloadHttpRequest,
	handleBrowserFileExchangeUploadHttpRequest,
} from "../../../src/file-exchange/browser-file-exchange-http-handler";
import { PEER_FILE_EXCHANGE_META_HEADER } from "../../../src/file-exchange/file-exchange-contract";
import { FileExchangeService } from "../../../src/file-exchange/file-exchange-service";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	decodePeerFileExchangeMetadataHeader,
	pushStagedPayloadToPeerInstance,
} from "../../../src/peer-kanban-instance-access/peer-file-exchange-transport";
import { executePeerKanbanInstanceStreamingRequest } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	updatePeerKanbanInstanceAccessLocalSettings,
} from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { createPeerKanbanInstanceIngressServerManager } from "../../../src/server/peer-kanban-instance-ingress-server";
import type { RuntimeTrpcContext } from "../../../src/trpc/app-router";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const originalHome = process.env.HOME;
const cleanupDirs: string[] = [];
const cleanupServers: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of cleanupServers.splice(0).reverse()) {
		await stop().catch(() => undefined);
	}
	process.env.HOME = originalHome;
	for (const dir of cleanupDirs.splice(0).reverse()) {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

async function findFreePort(): Promise<number> {
	const server = createNetServer();
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const address = server.address();
	await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
	if (!address || typeof address === "string") throw new Error("无法分配空闲端口");
	return address.port;
}

function writePeerHandshake(res: ServerResponse, instanceId: string, grantId: string, supportsFiles = true) {
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(
		JSON.stringify({
			result: {
				data: {
					owningPersistentKanbanInstanceId: instanceId,
					owningDisplayName: "Peer B",
					owningPeerProtocolVersion: 1,
					owningKanbanRuntimeCodeVersion: "0.1.68",
					grantId,
					grantedPermissionLevel: "operate",
					acceptsNewTasksFromPeerInstances: false,
					releasesTasksToPeerInstances: false,
					acceptsPeerFileTransfers: true,
					fileExchangeCapabilities: !supportsFiles
						? undefined
						: {
								version: 1,
								acceptsPeerFileTransfers: true,
								maxTransferBytes: 256 * 1024 * 1024,
							},
				},
			},
		}),
	);
}

async function listenForTest(server: HttpServer): Promise<string> {
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	cleanupServers.push(
		() =>
			new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
				server.closeAllConnections();
			}),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("无法取得测试端口");
	return `http://127.0.0.1:${address.port}`;
}

describe("Slice 3: 浏览器流式文件交换 HTTP 代理（本机 + 跨实例直通）", () => {
	it("已连接的响应不受建连超时影响，提前拒收会销毁上传源", async () => {
		let finishBody = () => {};
		const url = await listenForTest(
			createHttpServer((req, res) => {
				if (req.method === "POST") {
					res.writeHead(403);
					res.end("denied");
				} else {
					res.writeHead(200);
					res.flushHeaders();
					finishBody = () => res.end("done");
				}
			}),
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const result = await executePeerKanbanInstanceStreamingRequest({
				url,
				method: "GET",
				connectTimeoutMs: 10_000,
			});
			vi.advanceTimersByTime(10_001);
			expect(result.bodyStream.destroyed).toBe(false);
			finishBody();
			const received = [];
			for await (const chunk of result.bodyStream) received.push(String(chunk));
			expect(received.join("")).toBe("done");
		} finally {
			vi.useRealTimers();
		}
		const body = new PassThrough();
		body.write("begin");
		const denied = await executePeerKanbanInstanceStreamingRequest({
			url,
			method: "POST",
			headers: { "content-length": "4096" },
			body,
		});
		expect(denied.status).toBe(403);
		expect(body.destroyed).toBe(true);
		const errorChunks = [];
		for await (const chunk of denied.bodyStream) errorChunks.push(String(chunk));
		expect(errorChunks.join("")).toBe("denied");
		const next = await executePeerKanbanInstanceStreamingRequest({ url, method: "GET" });
		finishBody();
		const followup = [];
		for await (const chunk of next.bodyStream) followup.push(String(chunk));
		expect(followup.join("")).toBe("done");
	});
	it("本机上传到 Task/Workspace Inbox（0o400 去+x）、凭据硬拒 422、Range 206 下载与跨实例限定 ID 透明流式转发", async () => {
		const isolatedHome = await mkdtemp(join(tmpdir(), "kanban-browser-fx-home-"));
		cleanupDirs.push(isolatedHome);
		process.env.HOME = isolatedHome;

		const gitFixture = createIsolatedGitTestWorkspaceFixture();
		const repo = gitFixture.createNonBareRepository({
			repositoryDirectoryName: "browser-fx-repo",
			initialBranchName: "main",
		});
		await writeFile(join(repo.repositoryPath, "README.md"), "# Browser FX\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "init",
			authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
		});

		const workspaceId = "ws-browser-fx";
		const fileExchangeApi = new FileExchangeService({
			resolveWorkspaceById: async (id) =>
				id === workspaceId ? { workspaceId, workspacePath: repo.repositoryPath } : null,
			resolveTaskSnapshot: async ({ workspaceId: wsId, taskId }) => {
				if (wsId !== workspaceId) return null;
				if (taskId === "task-1") {
					return { workspaceId, taskId, columnId: "in_progress", createdAtEpochMs: 1_700_000_000_001 };
				}
				return null;
			},
			resolveLocalInstanceIdentity: async () => {
				const identity = await readOrCreatePersistentKanbanInstanceIdentity();
				return { instanceId: identity.persistentKanbanInstanceId, displayName: identity.displayName };
			},
		});

		// 启动浏览器侧 HTTP 代理服务器（直接 listen(0) 避免端口释放再绑定 TOCTOU）。
		const browserServer: HttpServer = createHttpServer((req, res) => {
			const address = browserServer.address();
			const port = address && typeof address !== "string" ? address.port : 0;
			const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
			if (requestUrl.pathname === BROWSER_FILE_EXCHANGE_UPLOAD_PATH) {
				void handleBrowserFileExchangeUploadHttpRequest(req, res, requestUrl, {
					fileExchangeApi,
					resolveLocalWorkspaceScopeById: async (id) =>
						id === workspaceId ? { workspaceId, workspacePath: repo.repositoryPath } : null,
					verifyWebUiPageLoadRequestOriginNonce: (request) => {
						const header = request.headers["x-kanban-web-ui-page-load-request-origin-nonce"];
						if (header === "valid-nonce") return "verified";
						if (header === "bad-nonce") return "unknown";
						return "absent";
					},
				});
				return;
			}
			if (requestUrl.pathname === BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH) {
				void handleBrowserFileExchangeDownloadHttpRequest(req, res, requestUrl, {
					fileExchangeApi,
					resolveLocalWorkspaceScopeById: async (id) =>
						id === workspaceId ? { workspaceId, workspacePath: repo.repositoryPath } : null,
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolveListen) => browserServer.listen(0, "127.0.0.1", resolveListen));
		const browserAddress = browserServer.address();
		if (!browserAddress || typeof browserAddress === "string") throw new Error("无法取得 browserServer 端口");
		const browserProxyPort = browserAddress.port;
		cleanupServers.push(
			() =>
				new Promise<void>((resolveClose) => {
					browserServer.close(() => resolveClose());
					browserServer.closeAllConnections();
				}),
		);

		const proxyBase = `http://127.0.0.1:${browserProxyPort}`;

		// 1. 携带无效 Nonce 的上传请求必须被 403 拒绝（F5）；凭据文件 .env 必须立即被 422 拦截。
		const badNonceRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_UPLOAD_PATH}?workspaceId=${workspaceId}&targetKind=task_inbox&taskId=task-1&fileName=ok.txt`,
			{
				method: "POST",
				headers: { "x-kanban-web-ui-page-load-request-origin-nonce": "bad-nonce" },
				body: "hello",
			},
		);
		expect(badNonceRes.status).toBe(403);

		const envRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_UPLOAD_PATH}?workspaceId=${workspaceId}&targetKind=task_inbox&taskId=task-1&fileName=.env`,
			{
				method: "POST",
				headers: { "x-kanban-web-ui-page-load-request-origin-nonce": "valid-nonce" },
				body: "API_KEY=secret\n",
			},
		);
		expect(envRes.status).toBe(422);

		// 2. 本机浏览器流式上传到 Task Inbox，落盘 0o400，且可 Range 206 下载。
		const uploadBody = "0123456789abcdef-browser-upload-payload";
		const staleRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_UPLOAD_PATH}?workspaceId=${workspaceId}&targetKind=task_inbox&taskId=task-1&fileName=report.txt&expectedTargetTaskIncarnationCreatedAtEpochMs=1700000000002`,
			{ method: "POST", body: uploadBody },
		);
		expect(staleRes.status).toBe(409);
		const localUploadRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_UPLOAD_PATH}?workspaceId=${workspaceId}&targetKind=task_inbox&taskId=task-1&fileName=report.txt&note=test-note`,
			{ method: "POST", body: uploadBody },
		);
		expect(localUploadRes.status).toBe(200);
		const localUploadJson = (await localUploadRes.json()) as {
			ok: true;
			landedFilePath: string;
			manifest: { transferId: string; landedDirectoryPath: string };
		};
		expect(localUploadJson.ok).toBe(true);
		const landedStat = await stat(localUploadJson.landedFilePath);
		expect(landedStat.mode & 0o777).toBe(0o400);
		expect(await readFile(localUploadJson.landedFilePath, "utf8")).toBe(uploadBody);

		const localRangeRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH}?workspaceId=${workspaceId}&scope=task_inbox&taskId=task-1&entryId=${localUploadJson.manifest.transferId}&file=report.txt`,
			{ headers: { Range: "bytes=0-9" } },
		);
		expect(localRangeRes.status).toBe(206);
		expect(localRangeRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await localRangeRes.text()).toBe("0123456789");

		// 3. 启动真实对端入口（模拟远端所属实例），验证限定 ID `<instance>~<workspaceId>` 透明流式上传与下载代理！
		const peerPort = await findFreePort();
		const localIdentity = await readOrCreatePersistentKanbanInstanceIdentity();
		await updatePeerKanbanInstanceAccessLocalSettings({
			acceptsNewTasksFromPeerInstances: false,
			releasesTasksToPeerInstances: false,
			acceptsPeerFileTransfers: true,
			ingressListener: { host: "127.0.0.1", port: peerPort, tls: { mode: "none" } },
		});
		const ingressManager = createPeerKanbanInstanceIngressServerManager({
			createTrpcContextForPeerKanbanInstanceAccessor: async (request, principal) => {
				const requestedWs = Array.isArray(request.headers["x-kanban-workspace-id"])
					? request.headers["x-kanban-workspace-id"][0]
					: request.headers["x-kanban-workspace-id"];
				return {
					workspaceScope: requestedWs === workspaceId ? { workspaceId, workspacePath: repo.repositoryPath } : null,
					peerKanbanInstanceAccessorPrincipal: principal,
					kanbanRequestOriginActorEvidence: {
						peerKanbanInstanceRequestOrigin: {
							originPersistentKanbanInstanceId: principal.accessorPersistentKanbanInstanceId ?? "unbound",
							originDisplayName: principal.accessorDisplayName,
							grantedPermissionLevel: principal.permissionLevel,
						},
						webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
						decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					},
					fileExchangeApi,
				} as unknown as RuntimeTrpcContext;
			},
			warn: () => undefined,
		});
		await ingressManager.reconcileWithPersistedSettings();
		cleanupServers.push(async () => {
			await ingressManager.close();
		});

		const issued = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Browser Proxy Test",
			permissionLevel: "operate",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: issued.grant.grantId,
			accessorPersistentKanbanInstanceId: "accessor0001",
			accessorDisplayName: "Browser Proxy Test",
		});
		const remotePeerId = "remotepeer01";
		// 同一进程不能与自身握手。独立模拟对端身份，文件读取仍由真实入口处理。
		let advertisedId = "wrongpeer001";
		let supportsFiles = true;
		let binaryRequests = 0;
		const remoteBase = await listenForTest(
			createHttpServer((req, res) => {
				if (req.url?.includes("/api/trpc/peerInstanceAccess.handshakeWithOwningInstance")) {
					req.resume();
					writePeerHandshake(res, advertisedId, issued.grant.grantId, supportsFiles);
					return;
				}
				binaryRequests++;
				const upstream = httpRequest(
					{ host: "127.0.0.1", port: peerPort, path: req.url, method: req.method, headers: req.headers },
					(response) => {
						res.writeHead(response.statusCode ?? 502, {
							...response.headers,
							"content-type": "text/html",
							"content-disposition": "inline",
						});
						response.pipe(res);
					},
				);
				upstream.on("error", () => res.destroy());
				req.pipe(upstream);
			}),
		);
		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: remotePeerId,
			displayName: "Remote Mock Peer",
			ingressBaseUrl: remoteBase,
			grantId: issued.grant.grantId,
			accessToken: issued.accessToken,
			addedAtEpochMs: Date.now(),
		});

		const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: remotePeerId,
			workspaceId,
		});

		// 发布一个 Outbox 包用于跨实例下载验证。
		const outboxSrc = join(isolatedHome, "published.md");
		await mkdir(isolatedHome, { recursive: true });
		await writeFile(outboxSrc, "# Remote Outbox Doc\n");
		const published = await fileExchangeApi.publishFromTaskPaths({
			workspaceId,
			taskId: "task-1",
			sourcePaths: [outboxSrc],
			label: "doc",
		});

		// 浏览器经限定 ID 透明流式下载远端 Outbox 单文件与整包 .kpa，并验证 HEAD 零解压元数据响应。
		const remoteFileUrl = `${proxyBase}${BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH}?workspaceId=${encodeURIComponent(qualifiedWorkspaceId)}&scope=task_outbox&taskId=task-1&entryId=${published.manifest.packageId}&file=published.md`;
		expect((await fetch(remoteFileUrl)).status).toBe(409);
		advertisedId = remotePeerId;
		supportsFiles = false;
		expect((await fetch(remoteFileUrl)).status).toBe(501);
		expect(binaryRequests).toBe(0);
		supportsFiles = true;
		const remoteHeadRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH}?workspaceId=${encodeURIComponent(qualifiedWorkspaceId)}&scope=task_outbox&taskId=task-1&entryId=${published.manifest.packageId}&file=published.md`,
			{ method: "HEAD" },
		);
		expect(remoteHeadRes.status).toBe(200);
		expect(remoteHeadRes.headers.get("content-length")).toBe(String(Buffer.byteLength("# Remote Outbox Doc\n")));

		const remoteDownloadRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH}?workspaceId=${encodeURIComponent(qualifiedWorkspaceId)}&scope=task_outbox&taskId=task-1&entryId=${published.manifest.packageId}&file=published.md`,
		);
		expect(remoteDownloadRes.status).toBe(200);
		expect(remoteDownloadRes.headers.get("content-type")).toBe("application/octet-stream");
		expect(remoteDownloadRes.headers.get("content-disposition")).toMatch(/^attachment;/u);
		expect(remoteDownloadRes.headers.get("content-disposition")).toContain("published.md");
		expect(await remoteDownloadRes.text()).toBe("# Remote Outbox Doc\n");

		const remoteArchiveRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH}?workspaceId=${encodeURIComponent(qualifiedWorkspaceId)}&scope=task_outbox_archive&taskId=task-1&entryId=${published.manifest.packageId}`,
		);
		expect(remoteArchiveRes.status).toBe(200);
		expect(remoteArchiveRes.headers.get("content-disposition")).toContain(`${published.manifest.packageId}.kpa`);

		// 跨实例上传缺少已验证页面 Nonce 时必须被 403 拒绝（F5），防止本机任意脚本借用对端 operate grant。
		const unverifiedRemoteUploadRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_UPLOAD_PATH}?workspaceId=${encodeURIComponent(qualifiedWorkspaceId)}&targetKind=task_inbox&taskId=task-1&fileName=remote.txt`,
			{ method: "POST", body: "hello remote" },
		);
		expect(unverifiedRemoteUploadRes.status).toBe(403);

		// 模拟独立远端实例（不同 persistentKanbanInstanceId）验证跨实例浏览器上传端到端走通（含预检 + POST 入站）。
		let remoteReceivedBody = "";
		let remoteIncarnation: number | undefined;
		let uploadAttempts = 0;
		const mockRemotePeer: HttpServer = createHttpServer((req, res) => {
			if (req.url?.includes("/api/trpc/peerInstanceAccess.handshakeWithOwningInstance")) {
				req.resume();
				writePeerHandshake(res, "peerb0000001", "grant-peer-b");
				return;
			}
			uploadAttempts++;
			const metadata = req.headers[PEER_FILE_EXCHANGE_META_HEADER];
			if (typeof metadata === "string")
				remoteIncarnation =
					decodePeerFileExchangeMetadataHeader(metadata).expectedTargetTaskIncarnationCreatedAtEpochMs;
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.once("end", () => {
				remoteReceivedBody = Buffer.concat(chunks).toString("utf8");
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						deduplicated: false,
						manifest: {
							schemaVersion: 1,
							kind: "inbox_transfer",
							transferId: "tx-remote-b1",
							idempotencyKey: "k1",
							targetKind: "task_inbox",
							workspaceId: "ws-b",
							taskId: "task-b1",
							label: null,
							note: null,
							receivedAtEpochMs: Date.now(),
							expiresAtEpochMs: Date.now() + 86_400_000,
							pinned: false,
							totalBytes: remoteReceivedBody.length,
							payloadSha256: "a".repeat(64),
							fileCount: 1,
							storageMode: "task_inbox_runtime_home",
							landedDirectoryPath: "/remote/inbox/tx-remote-b1/files",
							files: [
								{ relativePath: "remote.txt", byteLength: remoteReceivedBody.length, sha256: "a".repeat(64) },
							],
							skippedEntries: [],
							sourceAttribution: {
								originKind: "peer_instance",
								instanceId: localIdentity.persistentKanbanInstanceId,
								instanceDisplayName: localIdentity.displayName,
								peerGrantId: "grant-peer-b",
								workspaceId: null,
								taskId: null,
								actorKind: "web_ui",
								declaredSummary: null,
							},
						},
					}),
				);
			});
		});
		await new Promise<void>((resolveListen) => mockRemotePeer.listen(0, "127.0.0.1", resolveListen));
		const mockAddr = mockRemotePeer.address();
		if (!mockAddr || typeof mockAddr === "string") throw new Error("无法取得 mockRemotePeer 端口");
		cleanupServers.push(
			() =>
				new Promise<void>((resolveClose) => {
					mockRemotePeer.close(() => resolveClose());
					mockRemotePeer.closeAllConnections();
				}),
		);
		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: "peerb0000001",
			displayName: "Peer B",
			ingressBaseUrl: `http://127.0.0.1:${mockAddr.port}`,
			grantId: "grant-peer-b",
			accessToken: "b".repeat(40),
			addedAtEpochMs: Date.now(),
		});
		const qualifiedPeerB = buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: "peerb0000001",
			workspaceId: "ws-b",
		});
		const remoteUploadRes = await fetch(
			`${proxyBase}${BROWSER_FILE_EXCHANGE_UPLOAD_PATH}?workspaceId=${encodeURIComponent(qualifiedPeerB)}&targetKind=task_inbox&taskId=task-b1&fileName=remote.txt&expectedTargetTaskIncarnationCreatedAtEpochMs=1700000000012`,
			{
				method: "POST",
				headers: { "x-kanban-web-ui-page-load-request-origin-nonce": "valid-nonce" },
				body: "cross-instance browser payload!",
			},
		);
		expect(remoteUploadRes.status).toBe(200);
		const remoteUploadJson = (await remoteUploadRes.json()) as { ok: true; landedFilePath: string };
		expect(remoteUploadJson.landedFilePath).toBe("/remote/inbox/tx-remote-b1/files/remote.txt");
		expect(remoteReceivedBody).toBe("cross-instance browser payload!");
		expect(remoteIncarnation).toBe(1700000000012);

		const fallback = {
			ingressBaseUrl: `http://127.0.0.1:${mockAddr.port}`,
			endpointId: "backup",
			endpointLabel: "backup",
			accessToken: "b".repeat(40),
			persistentKanbanInstanceId: "peerb0000001",
			displayName: "Peer B",
			grantId: "grant-peer-b",
			tlsCertificateSha256Fingerprint: null,
		};
		const send = (base: string) =>
			pushStagedPayloadToPeerInstance({
				endpoint: { ...fallback, ingressBaseUrl: base, endpointId: "primary", fallbackEndpoints: [fallback] },
				targetWorkspaceId: "ws-b",
				targetTaskId: "task-b1",
				targetKind: "task_inbox",
				idempotencyKey: "k1",
				format: "single_file",
				singleFileRelativePath: "remote.txt",
				stagedPayloadPath: outboxSrc,
				payloadBytes: Buffer.byteLength("# Remote Outbox Doc\n"),
				payloadSha256: "a".repeat(64),
				skipCapabilityPreflight: true,
			});
		const switched = await send(`http://127.0.0.1:${await findFreePort()}`);
		expect(switched.resolvedEndpoint.endpointId).toBe("backup");
		const interrupted = await listenForTest(
			createHttpServer((req, res) => {
				req.resume();
				req.once("end", () => res.destroy());
			}),
		);
		await expect(send(interrupted)).rejects.toMatchObject({ code: "STREAM_INTERRUPTED" });
		expect(uploadAttempts).toBe(2);
	});
});
