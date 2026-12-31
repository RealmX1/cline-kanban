import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../../../src/core/peer-kanban-instance-access-contract";
import {
	PEER_FILE_EXCHANGE_INBOUND_PATH,
	PEER_FILE_EXCHANGE_META_HEADER,
	PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX,
} from "../../../src/file-exchange/file-exchange-contract";
import { FileExchangeService } from "../../../src/file-exchange/file-exchange-service";
import { resolveFileExchangeStagingRootDirectoryPath } from "../../../src/file-exchange/file-exchange-storage-paths";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
	revokeIssuedPeerKanbanInstanceAccessGrant,
	setIssuedPeerKanbanInstanceAccessGrantPermissionLevel,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	encodePeerFileExchangeMetadataHeader,
	openPeerFileExchangeEntryFileStream,
	type PeerFileExchangeOutboundEndpoint,
	PeerFileExchangeTransportError,
	preflightPeerFileExchangeCapability,
	pullOutboxPackageFromPeerInstanceToFile,
	pushStagedPayloadToPeerInstance,
} from "../../../src/peer-kanban-instance-access/peer-file-exchange-transport";
import {
	flushPeerKanbanInstanceIngressAccessLog,
	readRecentPeerKanbanInstanceIngressAccessLogEntries,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import { getActivePeerKanbanInstanceIngressTlsCertificateSha256Fingerprint } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-listener-status";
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

async function setupPeerFileExchangeHarness(options: { acceptsPeerFileTransfers: boolean; tlsSelfSigned?: boolean }) {
	const isolatedHome = await mkdtemp(join(tmpdir(), "kanban-peer-fx-home-"));
	cleanupDirs.push(isolatedHome);
	process.env.HOME = isolatedHome;

	const gitFixture = createIsolatedGitTestWorkspaceFixture();
	const repo = gitFixture.createNonBareRepository({
		repositoryDirectoryName: "peer-fx-repo",
		initialBranchName: "main",
	});
	await writeFile(join(repo.repositoryPath, "README.md"), "# Peer FX Repo\n");
	repo.commitAllRepositoryFilesAtDate({
		message: "init",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});

	const tasks = new Map<string, { columnId: string; createdAtEpochMs: number }>([
		["task-target", { columnId: "in_progress", createdAtEpochMs: 1_700_000_000_001 }],
		["task-done", { columnId: "trash", createdAtEpochMs: 1_700_000_000_002 }],
		["task-sender", { columnId: "in_progress", createdAtEpochMs: 1_700_000_000_003 }],
	]);

	const workspaceId = "ws-peer-fx";
	const fileExchangeService = new FileExchangeService({
		resolveWorkspaceById: async (id) =>
			id === workspaceId ? { workspaceId, workspacePath: repo.repositoryPath } : null,
		resolveTaskSnapshot: async ({ workspaceId: wsId, taskId }) => {
			if (wsId !== workspaceId) return null;
			const entry = tasks.get(taskId);
			return entry ? { workspaceId, taskId, ...entry } : null;
		},
		resolveLocalInstanceIdentity: async () => {
			const id = await readOrCreatePersistentKanbanInstanceIdentity();
			return { instanceId: id.persistentKanbanInstanceId, displayName: id.displayName };
		},
	});

	const port = await findFreePort();
	const owningIdentity = await readOrCreatePersistentKanbanInstanceIdentity();
	await updatePeerKanbanInstanceAccessLocalSettings({
		acceptsNewTasksFromPeerInstances: false,
		releasesTasksToPeerInstances: false,
		acceptsPeerFileTransfers: options.acceptsPeerFileTransfers,
		ingressListener: {
			host: "127.0.0.1",
			port,
			tls: options.tlsSelfSigned ? { mode: "self_signed" } : { mode: "none" },
		},
	});

	const ingressManager = createPeerKanbanInstanceIngressServerManager({
		createTrpcContextForPeerKanbanInstanceAccessor: async (request, principal) => {
			const requestedWorkspaceId = Array.isArray(request.headers["x-kanban-workspace-id"])
				? request.headers["x-kanban-workspace-id"][0]
				: request.headers["x-kanban-workspace-id"];
			const workspaceScope =
				requestedWorkspaceId === workspaceId ? { workspaceId, workspacePath: repo.repositoryPath } : null;
			return {
				workspaceScope,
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
				fileExchangeApi: fileExchangeService,
			} as unknown as RuntimeTrpcContext;
		},
		warn: () => undefined,
		timing: { liveConnectionGrantRecheckIntervalMs: 50 },
	});

	await ingressManager.reconcileWithPersistedSettings();
	cleanupServers.push(async () => {
		await ingressManager.close();
	});

	const tlsFingerprint = getActivePeerKanbanInstanceIngressTlsCertificateSha256Fingerprint();
	const scheme = options.tlsSelfSigned ? "https" : "http";
	const ingressBaseUrl = `${scheme}://127.0.0.1:${port}`;

	const issueBoundEndpoint = async (
		permissionLevel: "read" | "operate" | "act_as_user",
		accessorId: string,
		accessorDisplayName: string,
	): Promise<{ grantId: string; endpoint: PeerFileExchangeOutboundEndpoint }> => {
		const issued = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName,
			permissionLevel,
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: issued.grant.grantId,
			accessorPersistentKanbanInstanceId: accessorId,
			accessorDisplayName,
		});
		return {
			grantId: issued.grant.grantId,
			endpoint: {
				ingressBaseUrl,
				endpointId: "default",
				endpointLabel: "test",
				accessToken: issued.accessToken,
				persistentKanbanInstanceId: owningIdentity.persistentKanbanInstanceId,
				displayName: owningIdentity.displayName,
				grantId: issued.grant.grantId,
				tlsCertificateSha256Fingerprint: tlsFingerprint,
			},
		};
	};

	return {
		isolatedHome,
		repo,
		workspaceId,
		fileExchangeService,
		ingressManager,
		ingressBaseUrl,
		tlsFingerprint,
		issueBoundEndpoint,
	};
}

describe("Slice 2: 跨实例 HTTP/TLS 流式文件传输、单向 Grant 双向流转与撤权护栏", () => {
	it("Pinned TLS 流式 Push Task Inbox + Workspace Inbox（0o400/去+x/幂等/Done与代次拒绝/单文件下载）", async () => {
		const harness = await setupPeerFileExchangeHarness({
			acceptsPeerFileTransfers: true,
			tlsSelfSigned: true,
		});
		expect(harness.tlsFingerprint).toMatch(/^[0-9a-f]{64}$/u);

		const { grantId, endpoint } = await harness.issueBoundEndpoint("operate", "peerinst0001", "Peer Alpha");

		// 准备本地源文件目录（含普通脚本 + 可重建缓存目录，验证自动跳过与去 +x）。
		const srcDir = await mkdtemp(join(tmpdir(), "kanban-peer-fx-src-"));
		cleanupDirs.push(srcDir);
		await mkdir(join(srcDir, "node_modules/pkg"), { recursive: true });
		await writeFile(join(srcDir, "node_modules/pkg/index.js"), "ignored\n");
		await writeFile(join(srcDir, "run.sh"), "#!/bin/sh\necho hello\n", { mode: 0o755 });
		await writeFile(join(srcDir, "notes.txt"), "cross-instance payload\n");

		const packaged = await harness.fileExchangeService.packageLocalPathsToStagedPayload({
			sourceWorkspaceId: harness.workspaceId,
			sourcePaths: [srcDir],
		});
		try {
			expect(packaged.skippedEntries.some((entry) => entry.relativePath.includes("node_modules"))).toBe(true);

			// 1. Pinned TLS 流式推送到 Task Inbox（skipCapabilityPreflight 留给专门用例；这里先走完整流式推送）。
			const pushed1 = await pushStagedPayloadToPeerInstance({
				endpoint,
				targetWorkspaceId: harness.workspaceId,
				targetKind: "task_inbox",
				targetTaskId: "task-target",
				expectedTargetTaskIncarnationCreatedAtEpochMs: 1_700_000_000_001,
				idempotencyKey: "idem-peer-1",
				format: packaged.format,
				stagedPayloadPath: packaged.stagedPayloadPath,
				payloadSha256: packaged.payloadSha256,
				payloadBytes: packaged.payloadBytes,
				note: "跨实例测试交付",
				senderTaskId: "task-sender",
				senderWorkspaceId: harness.workspaceId,
				skipCapabilityPreflight: true,
			});
			expect(pushed1.deduplicated).toBe(false);
			expect(pushed1.manifest.sourceAttribution.originKind).toBe("peer_instance");
			expect(pushed1.manifest.sourceAttribution.instanceDisplayName).toBe("Peer Alpha");
			expect(pushed1.manifest.fileCount).toBe(2);

			// 校验落地文件 0o400 只读无执行位。
			const runEntry = pushed1.manifest.files.find((f) => f.relativePath.endsWith("run.sh"));
			expect(runEntry).toBeDefined();
			if (!runEntry) throw new Error("expected run.sh entry");
			const landedRunPath = join(pushed1.manifest.landedDirectoryPath, runEntry.relativePath);
			const runStat = await stat(landedRunPath);
			expect(runStat.mode & 0o777).toBe(0o400);

			// 2. 相同 idempotencyKey 重试幂等去重，且按 grantId 隔离查询对账状态。
			const pushed2 = await pushStagedPayloadToPeerInstance({
				endpoint,
				targetWorkspaceId: harness.workspaceId,
				targetKind: "task_inbox",
				targetTaskId: "task-target",
				idempotencyKey: "idem-peer-1",
				format: packaged.format,
				stagedPayloadPath: packaged.stagedPayloadPath,
				payloadSha256: packaged.payloadSha256,
				payloadBytes: packaged.payloadBytes,
				skipCapabilityPreflight: true,
			});
			expect(pushed2.deduplicated).toBe(true);
			expect(pushed2.manifest.transferId).toBe(pushed1.manifest.transferId);

			const differentPath = join(srcDir, "notes.txt");
			const differentPayload = await readFile(differentPath);
			await expect(
				pushStagedPayloadToPeerInstance({
					endpoint,
					targetWorkspaceId: harness.workspaceId,
					targetKind: "task_inbox",
					targetTaskId: "task-target",
					idempotencyKey: "idem-peer-1",
					format: "single_file",
					singleFileRelativePath: "notes.txt",
					stagedPayloadPath: differentPath,
					payloadSha256: createHash("sha256").update(differentPayload).digest("hex"),
					payloadBytes: differentPayload.length,
					skipCapabilityPreflight: true,
				}),
			).rejects.toMatchObject({ httpStatus: 409 });

			const statusOwn = await harness.fileExchangeService.getInboundTransferStatus({
				workspaceId: harness.workspaceId,
				idempotencyKey: "idem-peer-1",
				peerGrantIdFilter: grantId,
			});
			expect(statusOwn.found).toBe(true);
			const statusOtherGrant = await harness.fileExchangeService.getInboundTransferStatus({
				workspaceId: harness.workspaceId,
				idempotencyKey: "idem-peer-1",
				peerGrantIdFilter: "another-grant-id",
			});
			expect(statusOtherGrant.found).toBe(false);

			// 3. Done 卡与代次不匹配拒绝入站（409）。
			await expect(
				pushStagedPayloadToPeerInstance({
					endpoint,
					targetWorkspaceId: harness.workspaceId,
					targetKind: "task_inbox",
					targetTaskId: "task-done",
					idempotencyKey: "idem-done-1",
					format: packaged.format,
					stagedPayloadPath: packaged.stagedPayloadPath,
					payloadSha256: packaged.payloadSha256,
					payloadBytes: packaged.payloadBytes,
					skipCapabilityPreflight: true,
				}),
			).rejects.toMatchObject({ httpStatus: 409 });

			await expect(
				pushStagedPayloadToPeerInstance({
					endpoint,
					targetWorkspaceId: harness.workspaceId,
					targetKind: "task_inbox",
					targetTaskId: "task-target",
					expectedTargetTaskIncarnationCreatedAtEpochMs: 9_999_999_999_999,
					idempotencyKey: "idem-incarnation-1",
					format: packaged.format,
					stagedPayloadPath: packaged.stagedPayloadPath,
					payloadSha256: packaged.payloadSha256,
					payloadBytes: packaged.payloadBytes,
					skipCapabilityPreflight: true,
				}),
			).rejects.toMatchObject({ httpStatus: 409 });

			// 4. 推送到 Workspace Inbox（私有/无远端本地仓允许启用 repo_subdir，且不污染 git status）。
			await harness.fileExchangeService.setWorkspaceInboxSettings({
				workspaceId: harness.workspaceId,
				mode: "repo_subdir",
			});
			const wsPush = await pushStagedPayloadToPeerInstance({
				endpoint,
				targetWorkspaceId: harness.workspaceId,
				targetKind: "workspace_inbox",
				idempotencyKey: "idem-ws-1",
				format: packaged.format,
				stagedPayloadPath: packaged.stagedPayloadPath,
				payloadSha256: packaged.payloadSha256,
				payloadBytes: packaged.payloadBytes,
				skipCapabilityPreflight: true,
			});
			expect(wsPush.manifest.storageMode).toBe("workspace_inbox_repo_subdir");
			expect(wsPush.manifest.landedDirectoryPath.includes(".kanban-inbox")).toBe(true);

			// 5. 权限隔离验证（F1）：
			// - 另一个只读 grant 不得下载非自己写入的未发布 Inbox 文件（403）；
			// - 原始写入该批次的 grant 可以下载自己推入的 Inbox 文件（200）。
			const { endpoint: otherReadEndpoint } = await harness.issueBoundEndpoint(
				"read",
				"peerreader01",
				"Peer Reader",
			);
			const forbiddenInboxDownload = await openPeerFileExchangeEntryFileStream({
				endpoint: otherReadEndpoint,
				workspaceIdOnOwningInstance: harness.workspaceId,
				scope: "task_inbox",
				taskId: "task-target",
				entryId: pushed1.manifest.transferId,
				relativePath: runEntry.relativePath,
			});
			expect(forbiddenInboxDownload.status).toBe(403);
			forbiddenInboxDownload.bodyStream.resume();

			const ownInboxDownload = await openPeerFileExchangeEntryFileStream({
				endpoint,
				workspaceIdOnOwningInstance: harness.workspaceId,
				scope: "task_inbox",
				taskId: "task-target",
				entryId: pushed1.manifest.transferId,
				relativePath: runEntry.relativePath,
			});
			expect(ownInboxDownload.status).toBe(200);
			const chunks: Buffer[] = [];
			for await (const chunk of ownInboxDownload.bodyStream) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			expect(Buffer.concat(chunks).toString("utf8")).toBe("#!/bin/sh\necho hello\n");

			// 6. 并发相同幂等键推送只落 1 个批次（F8）。
			const [c1, c2] = await Promise.all([
				pushStagedPayloadToPeerInstance({
					endpoint,
					targetWorkspaceId: harness.workspaceId,
					targetKind: "task_inbox",
					targetTaskId: "task-target",
					idempotencyKey: "idem-concurrent-1",
					format: packaged.format,
					stagedPayloadPath: packaged.stagedPayloadPath,
					payloadSha256: packaged.payloadSha256,
					payloadBytes: packaged.payloadBytes,
					skipCapabilityPreflight: true,
				}),
				pushStagedPayloadToPeerInstance({
					endpoint,
					targetWorkspaceId: harness.workspaceId,
					targetKind: "task_inbox",
					targetTaskId: "task-target",
					idempotencyKey: "idem-concurrent-1",
					format: packaged.format,
					stagedPayloadPath: packaged.stagedPayloadPath,
					payloadSha256: packaged.payloadSha256,
					payloadBytes: packaged.payloadBytes,
					skipCapabilityPreflight: true,
				}),
			]);
			expect(c1.manifest.transferId).toBe(c2.manifest.transferId);
			expect([c1.deduplicated, c2.deduplicated].sort()).toEqual([false, true]);
		} finally {
			await packaged.cleanup();
		}
	});

	it("单向 read Grant 反向流转：禁止 Push（403），允许 Publish→Pull 与 HTTP Range 206 续传", async () => {
		const harness = await setupPeerFileExchangeHarness({
			acceptsPeerFileTransfers: true,
			tlsSelfSigned: false,
		});
		const { endpoint: readEndpoint } = await harness.issueBoundEndpoint("read", "peerread0001", "ReadOnly Peer");

		// 1. 所属端任务发布大一点的 Outbox 包。
		const srcFile = join(harness.isolatedHome, "artifact.bin");
		const payloadBytes = Buffer.alloc(128 * 1024);
		for (let i = 0; i < payloadBytes.length; i += 1) {
			payloadBytes[i] = (i * 31) & 0xff;
		}
		await writeFile(srcFile, payloadBytes);
		const published = await harness.fileExchangeService.publishFromTaskPaths({
			workspaceId: harness.workspaceId,
			taskId: "task-sender",
			sourcePaths: [srcFile],
			label: "phase2-bin",
		});

		// 2. read 档尝试 Push 必须被拒（403）。
		await expect(
			pushStagedPayloadToPeerInstance({
				endpoint: readEndpoint,
				targetWorkspaceId: harness.workspaceId,
				targetKind: "task_inbox",
				targetTaskId: "task-target",
				idempotencyKey: "idem-read-denied",
				format: "kpa_archive",
				stagedPayloadPath: published.archivePath,
				payloadSha256: published.manifest.archiveSha256,
				payloadBytes: published.manifest.archiveByteLength,
				skipCapabilityPreflight: true,
			}),
		).rejects.toMatchObject({ code: "PEER_PERMISSION_DENIED", httpStatus: 403 });

		// 3. read 档预写入半截本地文件，验证自动发送 Range: bytes=<offset>- 获得 206 续传并完整通过 SHA-256 校验。
		const fullArchiveBytes = await readFile(published.archivePath);
		const partialLen = Math.floor(fullArchiveBytes.length / 2);
		const pullDest = join(harness.isolatedHome, "pulled-resume.kpa");
		await writeFile(pullDest, fullArchiveBytes.subarray(0, partialLen));

		const pulled = await pullOutboxPackageFromPeerInstanceToFile({
			endpoint: readEndpoint,
			sourceWorkspaceId: harness.workspaceId,
			sourceTaskId: "task-sender",
			packageId: published.manifest.packageId,
			destinationStagingFilePath: pullDest,
			maxTransferBytes: harness.fileExchangeService.getMaxTransferBytes(),
			skipCapabilityPreflight: true,
		});
		expect(pulled.resumedByteRanges).toBe(1);
		expect(pulled.payloadSha256).toBe(published.manifest.archiveSha256);
		expect(pulled.totalBytes).toBe(fullArchiveBytes.length);

		// 验证非 Range 完整 Pull 与 entry-file 单文件从 Outbox 解出下载。
		const outboxFileStream = await openPeerFileExchangeEntryFileStream({
			endpoint: readEndpoint,
			workspaceIdOnOwningInstance: harness.workspaceId,
			scope: "task_outbox",
			taskId: "task-sender",
			entryId: published.manifest.packageId,
			relativePath: "artifact.bin",
		});
		expect(outboxFileStream.status).toBe(200);
		const downloadedChunks: Buffer[] = [];
		for await (const chunk of outboxFileStream.bodyStream) {
			downloadedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		// 4. 真实传输中途断流续传（F3）：第 1 次响应写一半后硬毁 socket，客户端按实际落盘字节数自动 Range 206 续传并 SHA-256 通过。
		const fullBody = Buffer.from(
			"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".repeat(200),
			"utf8",
		);
		const fullBodySha = createHash("sha256").update(fullBody).digest("hex");
		let dropServerHits = 0;
		const dropServer: HttpServer = createHttpServer((req, res) => {
			req.resume();
			dropServerHits += 1;
			const rangeHeader = req.headers.range;
			if (dropServerHits === 1 && !rangeHeader) {
				res.writeHead(200, {
					"Content-Type": "application/vnd.kanban.file-exchange-archive",
					"Content-Length": String(fullBody.length),
					"Accept-Ranges": "bytes",
					"x-kanban-file-exchange-format": "kpa_archive",
					"x-kanban-file-exchange-sha256": fullBodySha,
				});
				res.write(fullBody.subarray(0, 1234));
				// 中途硬毁连接模拟真实断网。
				setTimeout(() => res.socket?.destroy(), 20);
				return;
			}
			const match = typeof rangeHeader === "string" ? /^bytes=(\d+)-$/u.exec(rangeHeader) : null;
			const start = match ? Number.parseInt(match[1] ?? "0", 10) : 0;
			const slice = fullBody.subarray(start);
			res.writeHead(start > 0 ? 206 : 200, {
				"Content-Type": "application/vnd.kanban.file-exchange-archive",
				"Content-Length": String(slice.length),
				"Accept-Ranges": "bytes",
				...(start > 0 ? { "Content-Range": `bytes ${start}-${fullBody.length - 1}/${fullBody.length}` } : {}),
				"x-kanban-file-exchange-format": "kpa_archive",
				"x-kanban-file-exchange-sha256": fullBodySha,
			});
			res.end(slice);
		});
		await new Promise<void>((resolveListen) => dropServer.listen(0, "127.0.0.1", resolveListen));
		const dropAddress = dropServer.address();
		if (!dropAddress || typeof dropAddress === "string") throw new Error("无法取得 dropServer 端口");
		cleanupServers.push(
			() =>
				new Promise<void>((resolveClose) => {
					dropServer.close(() => resolveClose());
					dropServer.closeAllConnections();
				}),
		);
		const dropDest = join(harness.isolatedHome, "drop-resume.kpa");
		const dropPulled = await pullOutboxPackageFromPeerInstanceToFile({
			endpoint: {
				ingressBaseUrl: `http://127.0.0.1:${dropAddress.port}`,
				endpointId: "drop",
				endpointLabel: "drop",
				accessToken: "t".repeat(40),
				persistentKanbanInstanceId: "droppeer0001",
				displayName: "Drop Peer",
				grantId: "drop-grant",
				tlsCertificateSha256Fingerprint: null,
			},
			sourceWorkspaceId: harness.workspaceId,
			sourceTaskId: "task-sender",
			packageId: "pkg-drop",
			destinationStagingFilePath: dropDest,
			maxTransferBytes: 10 * 1024 * 1024,
			skipCapabilityPreflight: true,
		});
		expect(dropServerHits).toBe(2);
		expect(dropPulled.resumedByteRanges).toBe(1);
		expect(dropPulled.payloadSha256).toBe(fullBodySha);
		expect((await readFile(dropDest)).equals(fullBody)).toBe(true);
	});

	it("开关关闭（403）、接收端双端凭据硬拦截（422）、旧对端优雅提示", async () => {
		// 1. acceptsPeerFileTransfers = false 时拒绝入站 Push（403）。
		const disabledHarness = await setupPeerFileExchangeHarness({
			acceptsPeerFileTransfers: false,
			tlsSelfSigned: false,
		});
		const { endpoint: disabledEp } = await disabledHarness.issueBoundEndpoint("operate", "peerop000001", "Op Peer");
		const smallBuf = Buffer.from("hello\n", "utf8");
		const smallPath = join(disabledHarness.isolatedHome, "hello.txt");
		await writeFile(smallPath, smallBuf);
		const smallSha = createHash("sha256").update(smallBuf).digest("hex");

		await expect(
			pushStagedPayloadToPeerInstance({
				endpoint: disabledEp,
				targetWorkspaceId: disabledHarness.workspaceId,
				targetKind: "task_inbox",
				targetTaskId: "task-target",
				idempotencyKey: "idem-switch-off",
				format: "single_file",
				singleFileRelativePath: "hello.txt",
				stagedPayloadPath: smallPath,
				payloadSha256: smallSha,
				payloadBytes: smallBuf.length,
				skipCapabilityPreflight: true,
			}),
		).rejects.toMatchObject({ httpStatus: 403 });

		// 开启开关继续测试接收端凭据硬拒。
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsPeerFileTransfers: true });

		// 2. 绕过发送端，直接发单文件 .env 到对端入口：接收端必须硬拦截（422）。
		const envBuf = Buffer.from("SECRET_API_KEY=123456\n", "utf8");
		const envPath = join(disabledHarness.isolatedHome, "raw-env.txt");
		await writeFile(envPath, envBuf);
		const envSha = createHash("sha256").update(envBuf).digest("hex");

		await expect(
			pushStagedPayloadToPeerInstance({
				endpoint: disabledEp,
				targetWorkspaceId: disabledHarness.workspaceId,
				targetKind: "task_inbox",
				targetTaskId: "task-target",
				idempotencyKey: "idem-raw-env",
				format: "single_file",
				singleFileRelativePath: ".env",
				stagedPayloadPath: envPath,
				payloadSha256: envSha,
				payloadBytes: envBuf.length,
				skipCapabilityPreflight: true,
			}),
		).rejects.toMatchObject({ httpStatus: 422 });

		// 3. 模拟旧版对端（握手响应无 fileExchangeCapabilities）：预检必须给出清晰升级提示（PEER_UPGRADE_REQUIRED）。
		const legacyServer: HttpServer = createHttpServer((req, res) => {
			req.resume();
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					result: {
						data: {
							owningPersistentKanbanInstanceId: "legacyinst01",
							owningDisplayName: "Legacy Peer",
							owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
							owningKanbanRuntimeCodeVersion: "0.1.60",
							grantId: "legacy-grant",
							grantedPermissionLevel: "operate",
							acceptsNewTasksFromPeerInstances: true,
							releasesTasksToPeerInstances: false,
						},
					},
				}),
			);
		});
		await new Promise<void>((resolveListen) => legacyServer.listen(0, "127.0.0.1", resolveListen));
		const legacyAddress = legacyServer.address();
		if (!legacyAddress || typeof legacyAddress === "string") throw new Error("无法取得 legacyServer 端口");
		const legacyPort = legacyAddress.port;
		cleanupServers.push(
			() =>
				new Promise<void>((resolveClose) => {
					legacyServer.close(() => resolveClose());
					legacyServer.closeAllConnections();
				}),
		);

		await expect(
			preflightPeerFileExchangeCapability(
				{
					ingressBaseUrl: `http://127.0.0.1:${legacyPort}`,
					endpointId: "legacy",
					endpointLabel: "legacy",
					accessToken: "a".repeat(40),
					persistentKanbanInstanceId: "legacyinst01",
					displayName: "Legacy Peer",
					grantId: "legacy-grant",
					tlsCertificateSha256Fingerprint: null,
				},
				{ requireInboundPush: true, payloadBytes: 128 },
			),
		).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof PeerFileExchangeTransportError &&
				err.code === "PEER_UPGRADE_REQUIRED" &&
				err.message.includes("升级"),
		);

		// 验证未携带合法路径的 Outbox 流请求被拒（400）。
		const badOutboxRes = await executePeerKanbanInstanceStreamingRequest({
			url: `${disabledEp.ingressBaseUrl}${PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX}only-one-segment`,
			method: "GET",
			headers: {
				authorization: `Bearer ${disabledEp.accessToken}`,
				"x-kanban-workspace-id": disabledHarness.workspaceId,
				[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
					PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				),
			},
		});
		expect(badOutboxRes.status).toBe(400);
		badOutboxRes.bodyStream.resume();
		await flushPeerKanbanInstanceIngressAccessLog();
		expect(
			await readRecentPeerKanbanInstanceIngressAccessLogEntries({ limit: 10, grantId: disabledEp.grantId }),
		).toContainEqual(
			expect.objectContaining({ procedurePath: "fileExchange.peerOutboxPull", failureCode: "INVALID_OUTBOX_PATH" }),
		);
	});

	it.each(["撤权", "降至只读", "关闭接收", "关闭入口"])("%s 时中断正在接收的文件并清理暂存", async (change) => {
		const { ingressManager, issueBoundEndpoint, workspaceId } = await setupPeerFileExchangeHarness({
			acceptsPeerFileTransfers: true,
		});
		const { grantId, endpoint } = await issueBoundEndpoint("operate", "peerrevoke01", "Revoke Peer");
		const totalSize = 64 * 1024;
		const slowStream = new Readable({ read() {} });
		slowStream.push(Buffer.alloc(4096, 0x61));
		const metaHeader = encodePeerFileExchangeMetadataHeader({
			version: 1,
			targetKind: "task_inbox",
			targetTaskId: "task-target",
			idempotencyKey: "idem-revoked-midstream",
			format: "single_file",
			singleFileRelativePath: "slow.bin",
			payloadSha256: "0".repeat(64),
			payloadBytes: totalSize,
			senderActorKind: "cli",
		});

		const pending = executePeerKanbanInstanceStreamingRequest({
			url: `${endpoint.ingressBaseUrl}${PEER_FILE_EXCHANGE_INBOUND_PATH}`,
			method: "POST",
			headers: {
				authorization: `Bearer ${endpoint.accessToken}`,
				"x-kanban-workspace-id": workspaceId,
				[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
					PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				),
				[PEER_FILE_EXCHANGE_META_HEADER]: metaHeader,
				"content-length": String(totalSize),
			},
			body: slowStream,
		}).then(
			(res) => {
				res.bodyStream.resume();
				return res.status;
			},
			() => "disconnected",
		);
		const stagingDir = resolveFileExchangeStagingRootDirectoryPath();
		const incoming = async () => (await readdir(stagingDir)).filter((name) => name.includes("peer-inbound"));
		try {
			// 等待真实入流和暂存，避免固定延时在繁忙主机上只测到建连前的拒绝。
			await expect.poll(incoming, { timeout: 5000 }).toHaveLength(1);
			expect(ingressManager.getActiveIncomingConnections().byGrantId[grantId]?.materialStreamCount).toBe(1);
			if (change === "撤权" || change === "降至只读") {
				if (change === "撤权") await revokeIssuedPeerKanbanInstanceAccessGrant(grantId);
				else await setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(grantId, "read");
				await ingressManager.disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
			} else {
				await updatePeerKanbanInstanceAccessLocalSettings(
					change === "关闭接收" ? { acceptsPeerFileTransfers: false } : { ingressListener: null },
				);
				await ingressManager.reconcileWithPersistedSettings();
			}
			expect([403, "disconnected"]).toContain(await pending);
			expect(ingressManager.getActiveIncomingConnections().materialStreamCount).toBe(0);
			await expect.poll(incoming, { timeout: 5000 }).toHaveLength(0);
		} finally {
			slowStream.destroy();
		}
	});
});
