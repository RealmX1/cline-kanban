import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeClaudeProjectDirectoryName } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../../../src/core/peer-kanban-instance-access-contract";
import type { PeerKanbanInstanceRequestOrigin } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
	revokeIssuedPeerKanbanInstanceAccessGrant,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	flushPeerKanbanInstanceIngressAccessLog,
	readRecentPeerKanbanInstanceIngressAccessLogEntries,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import {
	buildPeerTaskReleaseBinaryMaterialStreamUrl,
	createDirectHttpBinaryStreamBlobTransport,
	PeerMaterialBlobBinaryStreamUnsupportedError,
	PeerMaterialBlobTransientTransferError,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-material-blob-transport";
import {
	computePortableFileSetArchiveContentFingerprint,
	extractPortableFileSetArchive,
	isNativeZstdCompressionSupported,
	readPortableFileSetArchiveHeader,
	writePortableFileSetArchive,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import {
	ensurePeerTaskReleaseMaterialDirectory,
	resolvePeerTaskReleaseMaterialBlobFileInfo,
	writePeerTaskReleaseMaterialBuffer,
} from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-material-store";
import {
	createPeerTaskReleaseService,
	type PeerTaskReleaseService,
} from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-service";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	createPeerKanbanInstanceIngressServerManager,
	type PeerKanbanInstanceIngressServerManager,
} from "../../../src/server/peer-kanban-instance-ingress-server";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceContext, loadWorkspaceState, mutateWorkspaceState } from "../../../src/state/workspace-state";
import type { RuntimeTrpcContext } from "../../../src/trpc/app-router";
import { ensureTaskWorktreeIfDoesntExist } from "../../../src/workspace/task-worktree";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

// 文件内核锁的目录按操作系统账号定位（不跟 HOME）：测试里定向到隔离 HOME，不在真实账号的锁目录留下数据库（F14）。
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const cleanupDirs: string[] = [];
const managers: PeerKanbanInstanceIngressServerManager[] = [];
const releaseServices: PeerTaskReleaseService[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
	for (const service of releaseServices.splice(0)) await service.close();
	vi.unstubAllEnvs();
	for (const dir of cleanupDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function createTmpDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	cleanupDirs.push(dir);
	return dir;
}

async function findFreePort(): Promise<number> {
	const server: Server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

describe("portable-file-set-archive v2 单遍压缩归档", () => {
	it("v2 单遍流式压缩 JSONL 显著缩小体积，并自动跳过已压缩扩展名与空文件", async () => {
		const root = await createTmpDir("kanban-archive-v2-");
		const srcDir = join(root, "src");
		await mkdir(srcDir, { recursive: true });
		const bigJsonlPath = join(srcDir, "transcript.jsonl");
		const pngPath = join(srcDir, "image.png");
		const emptyPath = join(srcDir, "empty.txt");
		const jsonlLine = `${JSON.stringify({ type: "assistant", text: "重复对话内容用于测试单遍快速压缩效率 ".repeat(20) })}\n`;
		const jsonlBytes = Buffer.from(jsonlLine.repeat(200), "utf8");
		const pngBytes = randomBytes(4096);
		await writeFile(bigJsonlPath, jsonlBytes);
		await writeFile(pngPath, pngBytes);
		await writeFile(emptyPath, Buffer.alloc(0));

		const files = [
			{ sourcePath: bigJsonlPath, relativePath: "transcript.jsonl" },
			{ sourcePath: pngPath, relativePath: "image.png" },
			{ sourcePath: emptyPath, relativePath: "empty.txt" },
		];
		const v1Path = join(root, "v1.bin");
		const v2GzipPath = join(root, "v2-gzip.bin");
		const v1 = await writePortableFileSetArchive({
			outputPath: v1Path,
			metadata: { test: true },
			files,
			archiveFormatVersion: 1,
		});
		const v2Gzip = await writePortableFileSetArchive({
			outputPath: v2GzipPath,
			metadata: { test: true },
			files,
			archiveFormatVersion: 2,
			compressionEncoding: "gzip",
		});
		expect(v2Gzip.byteLength).toBeLessThan(v1.byteLength / 5);

		const inspected = await readPortableFileSetArchiveHeader(v2GzipPath);
		expect(inspected.formatVersion).toBe(2);
		expect(inspected.entries.find((e) => e.relativePath === "transcript.jsonl")?.encoding).toBe("gzip");
		expect(inspected.entries.find((e) => e.relativePath === "image.png")?.encoding).toBe("identity");
		expect(inspected.entries.find((e) => e.relativePath === "empty.txt")?.encoding).toBe("identity");

		const outDir = join(root, "out-gzip");
		const extracted = await extractPortableFileSetArchive({
			archivePath: v2GzipPath,
			targetRootDirectoryPath: outDir,
		});
		expect(extracted.writtenRelativePaths.sort()).toEqual(["empty.txt", "image.png", "transcript.jsonl"]);
		expect(await readFile(join(outDir, "transcript.jsonl"))).toEqual(jsonlBytes);
		expect(await readFile(join(outDir, "image.png"))).toEqual(pngBytes);
		expect((await readFile(join(outDir, "empty.txt"))).length).toBe(0);

		if (isNativeZstdCompressionSupported()) {
			const v2ZstdPath = join(root, "v2-zstd.bin");
			const v2Zstd = await writePortableFileSetArchive({
				outputPath: v2ZstdPath,
				metadata: { test: "zstd" },
				files,
				archiveFormatVersion: 2,
				compressionEncoding: "zstd",
			});
			expect(v2Zstd.byteLength).toBeLessThan(v1.byteLength / 5);
			const zstdOutDir = join(root, "out-zstd");
			await extractPortableFileSetArchive({ archivePath: v2ZstdPath, targetRootDirectoryPath: zstdOutDir });
			expect(await readFile(join(zstdOutDir, "transcript.jsonl"))).toEqual(jsonlBytes);
		}
	});

	it("v2 尾部索引被篡改时拒绝读取", async () => {
		const root = await createTmpDir("kanban-archive-v2-tamper-");
		const filePath = join(root, "doc.md");
		await writeFile(filePath, "hello ".repeat(200));
		const archivePath = join(root, "v2.bin");
		await writePortableFileSetArchive({
			outputPath: archivePath,
			metadata: { ok: 1 },
			files: [{ sourcePath: filePath, relativePath: "doc.md" }],
			archiveFormatVersion: 2,
			compressionEncoding: "gzip",
		});
		const bytes = await readFile(archivePath);
		// 翻转尾部 JSON 索引中的一个字节
		bytes[bytes.length - 80] = (bytes[bytes.length - 80] ?? 0) ^ 0xff;
		await writeFile(archivePath, bytes);
		await expect(readPortableFileSetArchiveHeader(archivePath)).rejects.toThrow(/哈希校验失败/);
	});

	it("extractPortableFileSetArchive 独立于 footer 声明值强制执行明文解压体积硬上限（F12）且 v1/v2 明文指纹一致（F9e）", async () => {
		const root = await createTmpDir("kanban-archive-bomb-guard-");
		const srcPath = join(root, "big-repeat.txt");
		await writeFile(srcPath, "A".repeat(64 * 1024));
		const v1Path = join(root, "v1.bin");
		const v2Path = join(root, "v2.bin");
		await writePortableFileSetArchive({
			outputPath: v1Path,
			metadata: { tag: "same" },
			files: [{ sourcePath: srcPath, relativePath: "big-repeat.txt" }],
			archiveFormatVersion: 1,
		});
		await writePortableFileSetArchive({
			outputPath: v2Path,
			metadata: { tag: "same" },
			files: [{ sourcePath: srcPath, relativePath: "big-repeat.txt" }],
			archiveFormatVersion: 2,
			compressionEncoding: "gzip",
		});
		// 无论 v1 还是 v2 压缩格式，明文内容指纹完全一致
		expect(await computePortableFileSetArchiveContentFingerprint(v1Path)).toBe(
			await computePortableFileSetArchiveContentFingerprint(v2Path),
		);
		// 解压硬上限小于明文体积时必须拒绝，防止高压缩比解压炸弹打爆磁盘
		await expect(
			extractPortableFileSetArchive({
				archivePath: v2Path,
				targetRootDirectoryPath: join(root, "out-limited"),
				maximumTotalExtractedBytes: 1024,
			}),
		).rejects.toThrow(/解压硬上限/);
	});
});

describe("自然键去重与对端二进制 HTTP Range 流端点", { timeout: 60_000 }, () => {
	it("主/侧会话共用同一 Claude 原生 UUID 时只导出 1 份归档，并经二进制 HTTP Range 流无二次压缩传输", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const claudeConfigDir = join(fixture.isolatedHomeDirectoryPath, ".claude");
		vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);

		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "stream-project",
			initialBranchName: "main",
		});
		await writeFile(join(repo.repositoryPath, "a.txt"), "hello\n");
		repo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-12-08T00:00:00Z" });
		await loadWorkspaceState(repo.repositoryPath);
		const ctx = await loadWorkspaceContext(repo.repositoryPath);
		const scope = { workspaceId: ctx.workspaceId, workspacePath: repo.repositoryPath };

		const taskId = "dedup1";
		const sideSessionId = "task-conversation-session-side-1";
		const sharedClaudeUuid = randomUUID();
		const createdAt = 1_000;
		const ensured = await ensureTaskWorktreeIfDoesntExist({ cwd: repo.repositoryPath, taskId, baseRef: "main" });
		if (!ensured.ok) throw new Error(ensured.error);
		const projectDir = join(
			claudeConfigDir,
			"projects",
			encodeClaudeProjectDirectoryName(await realpath(ensured.path)),
		);
		await mkdir(projectDir, { recursive: true });
		const transcriptPath = join(projectDir, `${sharedClaudeUuid}.jsonl`);
		// 生成 ~120 KiB 重复转录以便验证压缩 + Range 续传
		const transcriptPayload =
			`${JSON.stringify({ type: "assistant", content: "shared claude payload ".repeat(30) })}\n`.repeat(180);
		await writeFile(transcriptPath, transcriptPayload);

		const baseSummary = (sessionTaskId: string, role: "main" | "task_collaborator"): RuntimeTaskSessionSummary =>
			({
				taskId: sessionTaskId,
				state: "awaiting_review",
				mode: null,
				agentId: "claude",
				workspacePath: ensured.path,
				pid: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: 3,
				reviewReason: "exit",
				exitCode: 0,
				lastHookAt: 4,
				latestHookActivity: null,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: sharedClaudeUuid,
					transcriptPath,
					observedAt: 5,
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: taskId,
					taskConversationSessionRole: role,
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			}) as RuntimeTaskSessionSummary;

		await mutateWorkspaceState(
			repo.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) =>
						column.id === "in_progress"
							? {
									...column,
									cards: [
										{
											id: taskId,
											title: "共享原生 UUID 测试",
											prompt: "正文",
											startInPlanMode: false,
											baseRef: "main",
											createdAt,
											updatedAt: createdAt,
										},
										...column.cards,
									],
								}
							: column,
					),
				},
				sessions: {
					...state.sessions,
					[taskId]: baseSummary(taskId, "main"),
					[sideSessionId]: baseSummary(sideSessionId, "task_collaborator"),
				},
				value: undefined,
			}),
		);

		const release = createPeerTaskReleaseService({
			listTaskSessionSummariesLiveInRuntimeProcessMemory: () => [],
			stopTaskConversationSession: async () => ({ error: null }),
			resolveWorkspacePathById: async () => repo.repositoryPath,
			broadcastRuntimeWorkspaceStateUpdated: () => undefined,
			warn: () => undefined,
			freezePollIntervalMs: 10,
		});
		releaseServices.push(release);

		// 签发 operate 与 read 两个 grant，用于验证真实 HTTP 二进制流鉴权与跨 grant 隔离
		const port = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({
			releasesTasksToPeerInstances: true,
			ingressListener: { host: "127.0.0.1", port },
		});
		const operateIssued = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Peer-Operate",
			permissionLevel: "operate",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: operateIssued.grant.grantId,
			accessorPersistentKanbanInstanceId: "peerinstop01",
			accessorDisplayName: "Peer-Operate",
		});
		const readIssued = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Peer-Read",
			permissionLevel: "read",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: readIssued.grant.grantId,
			accessorPersistentKanbanInstanceId: "peerinstrd01",
			accessorDisplayName: "Peer-Read",
		});
		const otherOperateIssued = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Peer-Other",
			permissionLevel: "operate",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: otherOperateIssued.grant.grantId,
			accessorPersistentKanbanInstanceId: "peerinstot01",
			accessorDisplayName: "Peer-Other",
		});

		const claimId = randomUUID();
		const operateOrigin: PeerKanbanInstanceRequestOrigin = {
			originPersistentKanbanInstanceId: "peerinstop01",
			originKanbanInstanceDisplayName: "Peer-Operate",
			peerKanbanInstanceAccessGrantId: operateIssued.grant.grantId,
			actorAsResolvedByOriginKanbanInstance: null,
		};
		await release.request(scope, operateOrigin, {
			items: [
				{
					claimId,
					sourceTask: { workspaceId: scope.workspaceId, taskId, taskIncarnationCreatedAtEpochMs: createdAt },
					busyStrategy: "interrupt",
					acceptedPortableArchiveEncodings: ["zstd", "gzip", "identity"],
					sharedNativeConversationArchiveSupported: true,
				},
			],
			prerequisiteHaveCommits: [],
		});
		let frozenManifest = null;
		for (let i = 0; i < 200; i += 1) {
			const status = (await release.getStatus(scope, operateOrigin, [claimId])).releases[0];
			if (status?.found && status.phase === "frozen" && status.manifest) {
				frozenManifest = status.manifest;
				break;
			}
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(frozenManifest).not.toBeNull();
		// 核心断言：两条会话共用同一 Claude UUID → 只导出 1 个 native_conversation_archive blob！
		const nativeBlobs = frozenManifest?.blobs.filter((b) => b.kind === "native_conversation_archive") ?? [];
		expect(nativeBlobs).toHaveLength(1);
		expect(nativeBlobs[0]?.label).toBe(taskId);
		expect(nativeBlobs[0]?.sharedLabels?.sort()).toEqual([taskId, sideSessionId].sort());
		// 压缩后体积远小于原始 120 KiB 转录
		expect((nativeBlobs[0]?.byteLength ?? 0) < transcriptPayload.length / 5).toBe(true);

		const targetBlob = nativeBlobs[0] as NonNullable<(typeof nativeBlobs)[number]>;

		// 启动真实对端入口 HTTP 服务
		const manager = createPeerKanbanInstanceIngressServerManager({
			createTrpcContextForPeerKanbanInstanceAccessor: async (_req, principal) =>
				({
					workspaceScope: scope,
					peerTaskReleaseApi: release,
					peerKanbanInstanceAccessorPrincipal: principal,
					kanbanRequestOriginActorEvidence: {
						peerKanbanInstanceRequestOrigin: {
							originPersistentKanbanInstanceId: principal.accessorPersistentKanbanInstanceId ?? "unknown",
							originKanbanInstanceDisplayName: principal.accessorDisplayName,
							peerKanbanInstanceAccessGrantId: principal.grantId,
							actorAsResolvedByOriginKanbanInstance: null,
						},
					},
				}) as unknown as RuntimeTrpcContext,
			warn: () => undefined,
		});
		managers.push(manager);
		await manager.reconcileWithPersistedSettings();

		const baseUrl = `http://127.0.0.1:${port}`;
		const streamUrl = buildPeerTaskReleaseBinaryMaterialStreamUrl(baseUrl, claimId, targetBlob.sha256);
		const protocolHeaders = {
			[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
				PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
			),
			"x-kanban-workspace-id": scope.workspaceId,
		};

		// 1) 无 token → 401
		const noAuthRes = await fetch(streamUrl, { headers: protocolHeaders });
		expect(noAuthRes.status).toBe(401);

		// 2) 带 Origin → 403
		const originRes = await fetch(streamUrl, {
			headers: {
				...protocolHeaders,
				authorization: `Bearer ${operateIssued.accessToken}`,
				origin: "https://evil.example",
			},
		});
		expect(originRes.status).toBe(403);

		// 3) read 档位 → 403
		const readOnlyRes = await fetch(streamUrl, {
			headers: { ...protocolHeaders, authorization: `Bearer ${readIssued.accessToken}` },
		});
		expect(readOnlyRes.status).toBe(403);

		// 4) 其他 grant 越权读取 → 404
		const crossGrantRes = await fetch(streamUrl, {
			headers: { ...protocolHeaders, authorization: `Bearer ${otherOperateIssued.accessToken}` },
		});
		expect(crossGrantRes.status).toBe(404);

		// 5) 合法 operate grant 全量读取 → 200，无二次压缩（即便客户端声明 Accept-Encoding: gzip, br）
		const fullRes = await fetch(streamUrl, {
			headers: {
				...protocolHeaders,
				authorization: `Bearer ${operateIssued.accessToken}`,
				"accept-encoding": "gzip, br",
			},
		});
		expect(fullRes.status).toBe(200);
		expect(fullRes.headers.get("content-encoding")).toBe("identity");
		const fullBytes = Buffer.from(await fullRes.arrayBuffer());
		expect(fullBytes.length).toBe(targetBlob.byteLength);
		expect(createHash("sha256").update(fullBytes).digest("hex")).toBe(targetBlob.sha256);

		// 6) Range 断点续传通过 DirectHttpBinaryStreamBlobTransport 完整还原
		const splitOffset = Math.floor(targetBlob.byteLength / 2);
		const transport = createDirectHttpBinaryStreamBlobTransport({
			endpoint: { ingressBaseUrl: baseUrl, accessToken: operateIssued.accessToken },
			workspaceId: scope.workspaceId,
			idleTimeoutMs: 10_000,
		});
		const resumedChunks: Buffer[] = [fullBytes.subarray(0, splitOffset)];
		await transport.downloadBlobRangeToWriter(
			{
				claimId,
				blobSha256: targetBlob.sha256,
				expectedByteLength: targetBlob.byteLength,
				resumeFromByteOffset: splitOffset,
			},
			async (chunk) => {
				resumedChunks.push(chunk);
			},
		);
		const combined = Buffer.concat(resumedChunks);
		expect(combined.equals(fullBytes)).toBe(true);

		// 7) 越界 Range → 416
		const badRangeRes = await fetch(streamUrl, {
			headers: {
				...protocolHeaders,
				authorization: `Bearer ${operateIssued.accessToken}`,
				range: `bytes=${targetBlob.byteLength + 10}-`,
			},
		});
		expect(badRangeRes.status).toBe(416);

		// 8) 旧端返回 404 "Not found" 时抛出 PeerMaterialBlobBinaryStreamUnsupportedError 供上层回退
		const fallbackTransport = createDirectHttpBinaryStreamBlobTransport({
			endpoint: { ingressBaseUrl: baseUrl, accessToken: operateIssued.accessToken },
			workspaceId: scope.workspaceId,
			idleTimeoutMs: 10_000,
			fetchImplementation: async () =>
				new Response(JSON.stringify({ error: "Not found" }), {
					status: 404,
					headers: { "content-type": "application/json" },
				}),
		});
		await expect(
			fallbackTransport.downloadBlobRangeToWriter(
				{
					claimId,
					blobSha256: targetBlob.sha256,
					expectedByteLength: targetBlob.byteLength,
					resumeFromByteOffset: 0,
				},
				async () => undefined,
			),
		).rejects.toThrow(PeerMaterialBlobBinaryStreamUnsupportedError);

		// 9) F2：畸形请求目标返回 400 且不触发未捕获异常打崩入口服务
		const rawResponse = await new Promise<string>((resolveRaw, rejectRaw) => {
			const socket = connect({ host: "127.0.0.1", port }, () => {
				socket.write("GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
			});
			const chunks: Buffer[] = [];
			socket.on("data", (chunk) => chunks.push(chunk));
			socket.on("end", () => resolveRaw(Buffer.concat(chunks).toString("utf8")));
			socket.on("error", rejectRaw);
		});
		expect(rawResponse).toMatch(/^HTTP\/1\.1 400 /u);

		// 10) F11：二进制流访问写入来访审计日志，且撤权后立即拒绝继续访问
		await flushPeerKanbanInstanceIngressAccessLog();
		const auditEntries = await readRecentPeerKanbanInstanceIngressAccessLogEntries({ limit: 20 });
		expect(
			auditEntries.some(
				(entry) =>
					entry.procedurePath === "taskPeerRelease.streamMaterialBlob" &&
					entry.grantId === operateIssued.grant.grantId &&
					entry.outcome === "succeeded" &&
					entry.claimIds?.includes(claimId),
			),
		).toBe(true);

		await revokeIssuedPeerKanbanInstanceAccessGrant(operateIssued.grant.grantId);
		await manager.disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
		const afterRevokeRes = await fetch(streamUrl, {
			headers: { ...protocolHeaders, authorization: `Bearer ${operateIssued.accessToken}` },
		});
		expect(afterRevokeRes.status).toBe(401);
	});

	it("FR7：在异步解析材料期间撤销授权，开流前即拦截拒绝且不发送材料字节", async () => {
		const root = await createTmpDir("ingress-fr7-");
		vi.stubEnv("HOME", root);
		vi.stubEnv("USERPROFILE", root);
		const port = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: { host: "127.0.0.1", port },
			releasesTasksToPeerInstances: true,
		});
		const claimId = randomUUID();
		await ensurePeerTaskReleaseMaterialDirectory(claimId);
		const targetBlob = await writePeerTaskReleaseMaterialBuffer(claimId, Buffer.from("secret-stream-payload"));
		const issued = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "RevokedMidResolve",
			permissionLevel: "operate",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: issued.grant.grantId,
			accessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
			accessorDisplayName: "RevokedMidResolve",
		});
		let releaseResolve!: () => void;
		let enteredResolve!: () => void;
		const resolveEntered = new Promise<void>((r) => {
			enteredResolve = r;
		});
		const resolveGate = new Promise<void>((r) => {
			releaseResolve = r;
		});
		const manager = createPeerKanbanInstanceIngressServerManager({
			createTrpcContextForPeerKanbanInstanceAccessor: async () =>
				({
					workspaceScope: { workspaceId: "ws-fr7", workspacePath: root },
					kanbanRequestOriginActorEvidence: {
						peerKanbanInstanceRequestOrigin: {
							peerKanbanInstanceAccessGrantId: issued.grant.grantId,
							originPersistentKanbanInstanceId: "bbbbbbbbbbbb",
							originKanbanInstanceDisplayName: "RevokedMidResolve",
							actorAsResolvedByOriginKanbanInstance: null,
						},
					},
					peerTaskReleaseApi: {
						resolveMaterialBlobForStream: async () => {
							enteredResolve();
							await resolveGate;
							const info = await resolvePeerTaskReleaseMaterialBlobFileInfo({
								claimId,
								sha256: targetBlob.sha256,
							});
							if (!info) throw new Error("blob missing");
							return info;
						},
					},
				}) as never,
			warn: () => undefined,
		});
		managers.push(manager);
		await manager.reconcileWithPersistedSettings();
		const url = buildPeerTaskReleaseBinaryMaterialStreamUrl(`http://127.0.0.1:${port}`, claimId, targetBlob.sha256);
		const responsePromise = fetch(url, {
			headers: {
				authorization: `Bearer ${issued.accessToken}`,
				[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
					PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				),
				"x-kanban-workspace-id": "ws-fr7",
			},
		});
		await resolveEntered;
		await revokeIssuedPeerKanbanInstanceAccessGrant(issued.grant.grantId);
		await manager.disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
		releaseResolve();
		const res = await responsePromise;
		expect([401, 403]).toContain(res.status);
		expect(await res.text()).not.toContain("secret-stream-payload");
	});

	it("F3：大文件持续传输总耗时超过 idleTimeoutMs 不会被掐断，真正空闲超时或 503 抛出可重试瞬态错", async () => {
		const chunkPayload = Buffer.from("0123456789abcdef");
		const totalChunks = 5;
		const received: Buffer[] = [];
		// 5 个分块每块间隔 40ms（总计 ~200ms > idleTimeoutMs=120ms），持续有数据时必须成功完成
		const steadyTransport = createDirectHttpBinaryStreamBlobTransport({
			endpoint: { ingressBaseUrl: "http://127.0.0.1:9999", accessToken: "tok" },
			workspaceId: "ws-1",
			idleTimeoutMs: 120,
			fetchImplementation: async (_url, init) => {
				const stream = new ReadableStream<Uint8Array>({
					async start(controller) {
						for (let i = 0; i < totalChunks; i += 1) {
							await new Promise((r) => setTimeout(r, 40));
							if (init?.signal?.aborted) {
								controller.error(init.signal.reason ?? new Error("aborted"));
								return;
							}
							controller.enqueue(chunkPayload);
						}
						controller.close();
					},
				});
				return new Response(stream, { status: 200 });
			},
		});
		await steadyTransport.downloadBlobRangeToWriter(
			{
				claimId: randomUUID(),
				blobSha256: "a".repeat(64),
				expectedByteLength: chunkPayload.length * totalChunks,
				resumeFromByteOffset: 0,
			},
			async (chunk) => {
				received.push(chunk);
			},
		);
		expect(Buffer.concat(received).length).toBe(chunkPayload.length * totalChunks);

		// 真正空闲超过 idleTimeoutMs → 抛出 PeerMaterialBlobTransientTransferError（不计确定性失败上限）
		const stalledTransport = createDirectHttpBinaryStreamBlobTransport({
			endpoint: { ingressBaseUrl: "http://127.0.0.1:9999", accessToken: "tok" },
			workspaceId: "ws-1",
			idleTimeoutMs: 60,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start() {
							// 永不推数据，触发空闲超时
						},
					}),
					{ status: 200 },
				),
		});
		await expect(
			stalledTransport.downloadBlobRangeToWriter(
				{
					claimId: randomUUID(),
					blobSha256: "b".repeat(64),
					expectedByteLength: 64,
					resumeFromByteOffset: 0,
				},
				async () => undefined,
			),
		).rejects.toThrow(PeerMaterialBlobTransientTransferError);

		// HTTP 503 → 同样归为 PeerMaterialBlobTransientTransferError
		const unavailableTransport = createDirectHttpBinaryStreamBlobTransport({
			endpoint: { ingressBaseUrl: "http://127.0.0.1:9999", accessToken: "tok" },
			workspaceId: "ws-1",
			idleTimeoutMs: 1_000,
			fetchImplementation: async () =>
				new Response(JSON.stringify({ error: "迁出服务未启动。" }), {
					status: 503,
					headers: { "content-type": "application/json" },
				}),
		});
		await expect(
			unavailableTransport.downloadBlobRangeToWriter(
				{
					claimId: randomUUID(),
					blobSha256: "c".repeat(64),
					expectedByteLength: 64,
					resumeFromByteOffset: 0,
				},
				async () => undefined,
			),
		).rejects.toThrow(PeerMaterialBlobTransientTransferError);

		// FR6：503 响应头到达后错误正文停滞，也必须按 idleTimeoutMs 及时退出，不能挂死认领下载
		const stalledErrorBodyTransport = createDirectHttpBinaryStreamBlobTransport({
			endpoint: { ingressBaseUrl: "http://127.0.0.1:9999", accessToken: "tok" },
			workspaceId: "ws-1",
			idleTimeoutMs: 40,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start() {
							// 永不发送错误正文
						},
					}),
					{ status: 503, headers: { "content-type": "application/json" } },
				),
		});
		const startMs = Date.now();
		await expect(
			stalledErrorBodyTransport.downloadBlobRangeToWriter(
				{
					claimId: randomUUID(),
					blobSha256: "d".repeat(64),
					expectedByteLength: 64,
					resumeFromByteOffset: 0,
				},
				async () => undefined,
			),
		).rejects.toThrow(PeerMaterialBlobTransientTransferError);
		expect(Date.now() - startMs).toBeLessThan(1_000);
	});

	it("FR10：归档写入端与解压端共享同一未压缩总字节硬上限，超限时在打包阶段即失败拒绝", async () => {
		const root = await createTmpDir("archive-fr10-");
		const srcFile = join(root, "big.jsonl");
		await writeFile(srcFile, Buffer.alloc(4096, 0x61));
		await expect(
			writePortableFileSetArchive({
				outputPath: join(root, "over-uncompressed-limit.archive"),
				metadata: { schemaVersion: 1 },
				files: [{ sourcePath: srcFile, relativePath: "big.jsonl" }],
				archiveFormatVersion: 2,
				compressionEncoding: "gzip",
				maximumTotalUncompressedBytes: 2048,
			}),
		).rejects.toThrow(/未压缩总大小超出上限/u);
	});
});
