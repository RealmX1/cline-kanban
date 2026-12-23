import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTaskFileCommands } from "../../../src/commands/task-file";
import {
	KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV,
	KANBAN_TASK_INBOX_DIR_ENV,
	KANBAN_TASK_OUTBOX_DIR_ENV,
} from "../../../src/file-exchange/file-exchange-contract";
import { FileExchangePolicyError } from "../../../src/file-exchange/file-exchange-policy";
import { FileExchangeService } from "../../../src/file-exchange/file-exchange-service";
import {
	migrateTaskFileExchangeDirectoriesBetweenWorkspaces,
	removeTaskFileExchangeDirectories,
	removeWorkspaceFileExchangeDirectories,
	resolveFileExchangeStagingRootDirectoryPath,
	resolveWorkspaceInboxSettingsFilePath,
} from "../../../src/file-exchange/file-exchange-storage-paths";
import { writePortableFileSetArchive } from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import {
	buildKanbanTaskAgentSessionWorkUnitIdentityEnvironment,
	KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START,
} from "../../../src/terminal/kanban-task-agent-session-work-unit-identity-environment";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("file-exchange Slice 1: 双隔离信箱、Workspace Inbox 公开仓保护与生命周期", () => {
	let tempRootDir: string;
	let isolatedHomeDir: string;
	let originalHome: string | undefined;
	let originalClineKanbanHome: string | undefined;

	beforeEach(async () => {
		tempRootDir = await mkdtemp(join(tmpdir(), "kanban-file-exchange-test-"));
		isolatedHomeDir = join(tempRootDir, "home");
		await mkdir(isolatedHomeDir, { recursive: true, mode: 0o700 });
		originalHome = process.env.HOME;
		originalClineKanbanHome = process.env.CLINE_KANBAN_HOME;
		process.env.HOME = isolatedHomeDir;
		delete process.env.CLINE_KANBAN_HOME;
	});

	afterEach(async () => {
		if (originalHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = originalHome;
		}
		if (originalClineKanbanHome === undefined) {
			delete process.env.CLINE_KANBAN_HOME;
		} else {
			process.env.CLINE_KANBAN_HOME = originalClineKanbanHome;
		}
		await rm(tempRootDir, { recursive: true, force: true });
	});

	function createTestService(options: {
		workspaces: Record<string, string>;
		tasks?: Record<string, { workspaceId: string; taskId: string; columnId: string; createdAtEpochMs: number }>;
		visibility?: "private" | "public" | "unknown";
		shadowRootPath?: string | null;
		limits?: ConstructorParameters<typeof FileExchangeService>[0]["limits"];
		now?: () => number;
	}) {
		return new FileExchangeService({
			resolveWorkspaceById: async (workspaceId) =>
				options.workspaces[workspaceId] ? { workspaceId, workspacePath: options.workspaces[workspaceId] } : null,
			resolveTaskSnapshot: async ({ workspaceId, taskId }) => options.tasks?.[`${workspaceId}:${taskId}`] ?? null,
			resolveLocalInstanceIdentity: async () => ({
				instanceId: "testinst1234",
				displayName: "Test Mac",
			}),
			workspaceInboxPolicyDeps: {
				visibilityProbe:
					options.visibility !== undefined
						? {
								inspectGitHubRepositoryVisibility: async () => ({
									visibility: options.visibility as "private" | "public" | "unknown",
									reason: `测试桩：${options.visibility}`,
								}),
							}
						: undefined,
				shadowRootResolver: options.shadowRootPath !== undefined ? () => options.shadowRootPath ?? null : undefined,
			},
			limits: options.limits,
			now: options.now,
		});
	}

	it("同实例 publish + pull 与 sendLocal 完整闭环：只读 0o400 去 +x、幂等去重、Done 只读拦截与代次核对", async () => {
		const workspaceA = join(tempRootDir, "ws-a");
		const workspaceB = join(tempRootDir, "ws-b");
		await mkdir(workspaceA, { recursive: true });
		await mkdir(workspaceB, { recursive: true });

		const scriptPath = join(workspaceA, "collect.sh");
		await writeFile(scriptPath, "#!/bin/sh\necho hello\n", { mode: 0o755 });
		const templateEnvPath = join(workspaceA, ".env.example");
		await writeFile(templateEnvPath, "API_URL=https://example.com\n");

		const service = createTestService({
			workspaces: { "proj-a": workspaceA, "proj-b": workspaceB },
			tasks: {
				"proj-a:t1": { workspaceId: "proj-a", taskId: "t1", columnId: "in_progress", createdAtEpochMs: 1000 },
				"proj-b:t2": { workspaceId: "proj-b", taskId: "t2", columnId: "review", createdAtEpochMs: 2000 },
				"proj-b:t-done": { workspaceId: "proj-b", taskId: "t-done", columnId: "trash", createdAtEpochMs: 3000 },
			},
		});

		// 1. 发布 Outbox 并跨项目拉取到 t2 Inbox
		const published = await service.publishFromTaskPaths({
			workspaceId: "proj-a",
			taskId: "t1",
			sourcePaths: [scriptPath, templateEnvPath],
			label: "phase0-script",
			note: "跨项目脚本交接",
		});
		expect(published.manifest.fileCount).toBe(2);
		expect(published.manifest.files.map((f) => f.relativePath)).toEqual([".env.example", "collect.sh"]);

		const pulled = await service.pullFromLocalOutbox({
			sourceWorkspaceId: "proj-a",
			sourceTaskId: "t1",
			packageId: published.manifest.packageId,
			targetKind: "task_inbox",
			targetWorkspaceId: "proj-b",
			targetTaskId: "t2",
			expectedTargetTaskIncarnationCreatedAtEpochMs: 2000,
			idempotencyKey: "pull-key-1",
		});
		expect(pulled.deduplicated).toBe(false);
		expect(pulled.manifest.sourceAttribution.workspaceId).toBe("proj-a");
		expect(pulled.manifest.sourceAttribution.taskId).toBe("t1");

		const landedScriptPath = join(pulled.manifest.landedDirectoryPath, "collect.sh");
		expect(await readFile(landedScriptPath, "utf8")).toBe("#!/bin/sh\necho hello\n");
		const landedMode = (await stat(landedScriptPath)).mode & 0o777;
		expect(landedMode).toBe(0o400);
		expect(landedMode & 0o111).toBe(0);

		// 2. 同幂等键重试直接命中去重
		const pulledRetry = await service.pullFromLocalOutbox({
			sourceWorkspaceId: "proj-a",
			sourceTaskId: "t1",
			packageId: published.manifest.packageId,
			targetKind: "task_inbox",
			targetWorkspaceId: "proj-b",
			targetTaskId: "t2",
			idempotencyKey: "pull-key-1",
		});
		expect(pulledRetry.deduplicated).toBe(true);
		expect(pulledRetry.manifest.transferId).toBe(pulled.manifest.transferId);

		// 3. Done（trash）列拒绝入站写；错误代次拒绝
		await expect(
			service.sendLocal({
				sourceWorkspaceId: "proj-a",
				sourceTaskId: "t1",
				sourcePaths: [scriptPath],
				targetKind: "task_inbox",
				targetWorkspaceId: "proj-b",
				targetTaskId: "t-done",
			}),
		).rejects.toThrow(/只读列/);

		await expect(
			service.sendLocal({
				sourceWorkspaceId: "proj-a",
				sourceTaskId: "t1",
				sourcePaths: [scriptPath],
				targetKind: "task_inbox",
				targetWorkspaceId: "proj-b",
				targetTaskId: "t2",
				expectedTargetTaskIncarnationCreatedAtEpochMs: 9999,
			}),
		).rejects.toThrow(/代次不匹配/);

		// 4. list 与 inspect
		const listedB = await service.list({ workspaceId: "proj-b", taskId: "t2", scope: "task" });
		expect(listedB.taskInbox).toHaveLength(1);
		const inspected = await service.inspect({
			workspaceId: "proj-b",
			taskId: "t2",
			entryId: pulled.manifest.transferId,
		});
		expect(inspected.kind).toBe("inbox_transfer");
	});

	it("Outbox 单文件下载只解包指定条目，暂存名额在清理或取消解包后归还", async () => {
		const service = createTestService({
			workspaces: { proj: tempRootDir },
			tasks: { "proj:t1": { workspaceId: "proj", taskId: "t1", columnId: "review", createdAtEpochMs: 1 } },
			limits: { instanceTotalQuotaBytes: 4096, maxExtractedBytes: 4096 },
		});
		const first = join(tempRootDir, "first.txt");
		const second = join(tempRootDir, "second.txt");
		await writeFile(first, "first");
		await writeFile(second, "second");
		const { manifest } = await service.publishFromTaskPaths({
			workspaceId: "proj",
			taskId: "t1",
			sourcePaths: [first, second],
		});
		const request = {
			scope: "task_outbox" as const,
			workspaceId: "proj",
			taskId: "t1",
			entryId: manifest.packageId,
			relativePath: "second.txt",
		};
		const file = await service.resolveEntryFileForDownload(request);
		try {
			expect(await readFile(file.filePath, "utf8")).toBe("second");
			expect(await readdir(dirname(file.filePath))).toEqual(["second.txt"]);
			await expect(service.resolveEntryFileForDownload(request)).rejects.toMatchObject({
				code: "OUTBOX_DOWNLOAD_BUSY",
			});
			await expect(service.resolveEntryFileForDownload({ ...request, metadataOnly: true })).resolves.toMatchObject({
				filePath: "",
				byteLength: 6,
			});
		} finally {
			await file.cleanup();
		}
		// 在解包流订阅取消事件后立即撤权，无需靠计时或大文件制造窗口。
		const controller = new AbortController();
		const listen = controller.signal.addEventListener.bind(controller.signal);
		const subscription = vi
			.spyOn(controller.signal, "addEventListener")
			.mockImplementationOnce((type, listener, options) => {
				listen(type, listener, options);
				queueMicrotask(() => controller.abort());
			});
		try {
			await expect(
				service.resolveEntryFileForDownload({ ...request, signal: controller.signal }),
			).rejects.toMatchObject({
				name: "AbortError",
			});
		} finally {
			subscription.mockRestore();
		}
		expect(await readdir(resolveFileExchangeStagingRootDirectoryPath())).toEqual([]);
		const retry = await service.resolveEntryFileForDownload(request);
		await retry.cleanup();
		const pkg = await service.resolveOutboxPackageForStream({
			workspaceId: "proj",
			taskId: "t1",
			packageId: manifest.packageId,
		});
		const packageDirectory = dirname(pkg.payloadPath);
		await rename(packageDirectory, `${packageDirectory}.original`);
		await symlink(`${packageDirectory}.original`, packageDirectory);
		await expect(service.resolveEntryFileForDownload(request)).rejects.toThrow(/符号链接/u);
	});

	it("任务 Inbox 下载拒绝批次内文件互指及受管目录中的符号链接", async () => {
		const service = createTestService({
			workspaces: { proj: tempRootDir },
			tasks: { "proj:t1": { workspaceId: "proj", taskId: "t1", columnId: "review", createdAtEpochMs: 1 } },
		});
		const source = join(tempRootDir, "note.txt");
		await writeFile(source, "note");
		const { manifest } = await service.sendLocal({
			sourceWorkspaceId: "proj",
			sourcePaths: [source],
			targetKind: "task_inbox",
			targetTaskId: "t1",
		});
		const request = {
			scope: "task_inbox" as const,
			workspaceId: "proj",
			taskId: "t1",
			entryId: manifest.transferId,
			relativePath: "note.txt",
		};
		const path = join(manifest.landedDirectoryPath, "note.txt");
		expect((await service.resolveEntryFileForDownload(request)).filePath).toBe(await realpath(path));
		await rename(path, `${path}.original`);
		await symlink(`${path}.original`, path);
		await expect(service.resolveEntryFileForDownload(request)).rejects.toThrow(/符号链接/);
		await rm(path);
		await rename(`${path}.original`, path);
		const batch = dirname(manifest.landedDirectoryPath);
		await rename(batch, `${batch}.original`);
		await symlink(`${batch}.original`, batch);
		await expect(service.resolveEntryFileForDownload(request)).rejects.toThrow(/符号链接/);
	});

	it("双端安全门禁：硬拒 .env/私钥/Quota-Blind/软链，目录自动跳过 node_modules 且接收端独立拦截篡改归档", async () => {
		const wsDir = join(tempRootDir, "ws-sec");
		const srcBundle = join(wsDir, "bundle");
		await mkdir(join(srcBundle, "node_modules", "pkg"), { recursive: true });
		await mkdir(join(srcBundle, "sub"), { recursive: true });
		await writeFile(join(srcBundle, "sub", "report.md"), "# ok\n");
		await writeFile(join(srcBundle, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

		const service = createTestService({
			workspaces: { sec: wsDir },
			tasks: {
				"sec:t1": { workspaceId: "sec", taskId: "t1", columnId: "in_progress", createdAtEpochMs: 1000 },
				"sec:t2": { workspaceId: "sec", taskId: "t2", columnId: "in_progress", createdAtEpochMs: 2000 },
			},
		});

		// 目录扫描自动跳过 node_modules 并透明回报
		const okSend = await service.sendLocal({
			sourceWorkspaceId: "sec",
			sourceTaskId: "t1",
			sourcePaths: [srcBundle],
			targetKind: "task_inbox",
			targetTaskId: "t2",
		});
		expect(okSend.manifest.files.map((f) => f.relativePath)).toEqual(["bundle/sub/report.md"]);
		expect(okSend.manifest.skippedEntries.some((s) => s.relativePath.includes("node_modules"))).toBe(true);

		// 凭据 .env / .pem / Quota-Blind / symlink 硬拒
		const secretEnv = join(wsDir, ".env");
		const secretPem = join(wsDir, "prod.pem");
		const quotaDir = join(isolatedHomeDir, ".cline", "kanban-quota-control-plane");
		const quotaFile = join(quotaDir, "state.json");
		const linkPath = join(wsDir, "escape-link.txt");
		await writeFile(secretEnv, "SECRET=1\n");
		await writeFile(secretPem, "PRIVATE KEY\n");
		await mkdir(quotaDir, { recursive: true });
		await writeFile(quotaFile, "{}\n");
		await symlink(join(srcBundle, "sub", "report.md"), linkPath);

		for (const forbidden of [secretEnv, secretPem, quotaFile, linkPath]) {
			await expect(
				service.sendLocal({
					sourceWorkspaceId: "sec",
					sourceTaskId: "t1",
					sourcePaths: [forbidden],
					targetKind: "task_inbox",
					targetTaskId: "t2",
				}),
			).rejects.toThrow(FileExchangePolicyError);
		}

		// 接收端二次硬检：手造包含 .env 的归档直接调 ingestArchiveToTarget，仍硬拒
		const tamperedArchivePath = join(tempRootDir, "tampered.kpa");
		await writePortableFileSetArchive({
			outputPath: tamperedArchivePath,
			metadata: { kind: "tampered" },
			files: [{ sourcePath: secretEnv, relativePath: "nested/.env" }],
			archiveFormatVersion: 2,
		});
		await expect(
			service.ingestArchiveToTarget({
				archivePath: tamperedArchivePath,
				targetKind: "task_inbox",
				targetWorkspaceId: "sec",
				targetTaskId: "t2",
				sourceAttribution: {
					originKind: "peer_instance",
					instanceId: "peer12345678",
					instanceDisplayName: "Peer",
					workspaceId: "sec",
					taskId: "t1",
					actorKind: null,
					declaredSummary: null,
				},
			}),
		).rejects.toThrow(FileExchangePolicyError);
	});

	it("Workspace Inbox 公开仓护栏、私有仓 .git/info/exclude 零污染与 Shadow Workspace 扩展口", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const publicRepo = fixture.createNonBareRepository({
			repositoryDirectoryName: "open-repo",
			initialBranchName: "main",
		});
		await writeFile(join(publicRepo.repositoryPath, "README.md"), "# open\n");
		publicRepo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-12-16T00:00:00Z" });
		const openBare = fixture.createBareRepository({ repositoryDirectoryName: "open-origin.git" });
		publicRepo.runGit(["remote", "add", "origin", openBare.repositoryPath]);
		publicRepo.runGit(["config", "--add", "remote.origin.pushurl", "https://github.com/example/open-repo.git"]);

		const payloadFile = join(tempRootDir, "dataset.json");
		await writeFile(payloadFile, '{"ok":true}\n');

		// 1. 公开仓禁止启用 repo_subdir，且手工改坏配置仍 fail-closed 降级到 runtime_home_only
		const publicService = createTestService({
			workspaces: { open: publicRepo.repositoryPath },
			visibility: "public",
		});
		await expect(
			publicService.setWorkspaceInboxSettings({ workspaceId: "open", mode: "repo_subdir" }),
		).rejects.toThrow(/安全门禁拒绝/);

		const settingsFile = resolveWorkspaceInboxSettingsFilePath("open");
		await mkdir(join(settingsFile, ".."), { recursive: true });
		await writeFile(
			settingsFile,
			JSON.stringify({ schemaVersion: 1, mode: "repo_subdir", repoRelativeDir: ".kanban-inbox" }),
		);
		const effective = await publicService.getWorkspaceInboxSettings("open");
		expect(effective.openRepoGuardApplied).toBe(true);
		expect(effective.effectiveMode).toBe("runtime_home_only");

		const openDelivery = await publicService.sendLocal({
			sourceWorkspaceId: "open",
			sourcePaths: [payloadFile],
			targetKind: "workspace_inbox",
		});
		expect(openDelivery.manifest.storageMode).toBe("workspace_inbox_runtime_home");
		expect(openDelivery.manifest.landedDirectoryPath.startsWith(publicRepo.repositoryPath)).toBe(false);

		// 2. 公开仓绑定 private shadow workspace 解析器时，路由到 shadow/inbox 且公开仓保持干净
		const shadowDir = join(tempRootDir, "open-repo-shadow");
		await mkdir(shadowDir, { recursive: true });
		const shadowRealDir = await realpath(shadowDir);
		const shadowService = createTestService({
			workspaces: { open: publicRepo.repositoryPath },
			visibility: "public",
			shadowRootPath: shadowDir,
		});
		const shadowDelivery = await shadowService.sendLocal({
			sourceWorkspaceId: "open",
			sourcePaths: [payloadFile],
			targetKind: "workspace_inbox",
		});
		expect(shadowDelivery.manifest.storageMode).toBe("workspace_inbox_shadow_dir");
		expect(shadowDelivery.manifest.landedDirectoryPath.startsWith(shadowRealDir)).toBe(true);
		expect(await readFile(join(shadowDelivery.manifest.landedDirectoryPath, "dataset.json"), "utf8")).toBe(
			'{"ok":true}\n',
		);

		// 3. 私有仓启用 repo_subdir：落入 .kanban-inbox/<transferId>/，独立标记块保留既有 exclude，git status 零污染
		const privateRepo = fixture.createNonBareRepository({
			repositoryDirectoryName: "private-repo",
			initialBranchName: "main",
		});
		await writeFile(join(privateRepo.repositoryPath, "README.md"), "# private\n");
		privateRepo.commitAllRepositoryFilesAtDate({
			message: "init",
			authorAndCommitterIsoDate: "2026-12-16T00:00:00Z",
		});
		const privBare = fixture.createBareRepository({ repositoryDirectoryName: "private-origin.git" });
		privateRepo.runGit(["remote", "add", "origin", privBare.repositoryPath]);
		privateRepo.runGit(["config", "--add", "remote.origin.pushurl", "git@github.com:example/private-repo.git"]);

		const excludePath = join(privateRepo.repositoryPath, ".git", "info", "exclude");
		await mkdir(join(excludePath, ".."), { recursive: true });
		await writeFile(
			excludePath,
			"# BEGIN kanban-managed-ignored-paths\n/existing-ignored\n# END kanban-managed-ignored-paths\n",
		);

		const privateService = createTestService({
			workspaces: { priv: privateRepo.repositoryPath },
			visibility: "private",
		});
		const updatedPriv = await privateService.setWorkspaceInboxSettings({
			workspaceId: "priv",
			mode: "repo_subdir",
			repoRelativeDir: ".kanban-inbox",
		});
		expect(updatedPriv.effectiveMode).toBe("repo_subdir");

		const privDelivery = await privateService.sendLocal({
			sourceWorkspaceId: "priv",
			sourcePaths: [payloadFile],
			targetKind: "workspace_inbox",
			note: "私有项目测试样本",
		});
		const privateRepoRealPath = await realpath(privateRepo.repositoryPath);
		expect(privDelivery.manifest.storageMode).toBe("workspace_inbox_repo_subdir");
		expect(privDelivery.manifest.landedDirectoryPath.startsWith(join(privateRepoRealPath, ".kanban-inbox"))).toBe(
			true,
		);
		expect(
			await readFile(join(privDelivery.manifest.landedDirectoryPath, ".kanban-transfer-manifest.json"), "utf8"),
		).toContain("私有项目测试样本");

		const excludeAfter = await readFile(excludePath, "utf8");
		expect(excludeAfter).toContain("# BEGIN kanban-managed-ignored-paths");
		expect(excludeAfter).toContain("/existing-ignored");
		expect(excludeAfter).toContain("# BEGIN kanban-managed-workspace-inbox");
		expect(excludeAfter).toContain("/.kanban-inbox/");

		const statusAfter = privateRepo.runGit(["status", "--porcelain"]).stdout.trim();
		expect(statusAfter).toBe("");
		const request = {
			scope: "workspace_inbox" as const,
			workspaceId: "priv",
			entryId: privDelivery.manifest.transferId,
			relativePath: "dataset.json",
		};
		const landed = privDelivery.manifest.landedDirectoryPath;
		expect((await privateService.resolveEntryFileForDownload(request)).filePath).toBe(join(landed, "dataset.json"));
		await rename(landed, `${landed}.original`);
		await symlink(`${landed}.original`, landed);
		await expect(privateService.resolveEntryFileForDownload(request)).rejects.toThrow(/符号链接/);
	});

	it("生命周期（合并迁移、删卡/删项目清理、TTL 与配额 GC）与环境变量注入/擦除", async () => {
		const wsOld = join(tempRootDir, "ws-old");
		const wsNew = join(tempRootDir, "ws-new");
		await mkdir(wsOld, { recursive: true });
		await mkdir(wsNew, { recursive: true });

		const sampleA = join(wsOld, "a.txt");
		const sampleB = join(wsOld, "b.txt");
		await writeFile(sampleA, "A".repeat(400));
		await writeFile(sampleB, "B".repeat(400));

		let currentTime = 1_000_000;
		const service = createTestService({
			workspaces: { old: wsOld, new: wsNew },
			tasks: {
				"old:t1": { workspaceId: "old", taskId: "t1", columnId: "in_progress", createdAtEpochMs: 100 },
				"old:t2": { workspaceId: "old", taskId: "t2", columnId: "in_progress", createdAtEpochMs: 200 },
			},
			limits: {
				transferTtlMs: 10_000,
				instanceTotalQuotaBytes: 600,
			},
			now: () => currentTime,
		});

		const first = await service.sendLocal({
			sourceWorkspaceId: "old",
			sourceTaskId: "t1",
			sourcePaths: [sampleA],
			targetKind: "task_inbox",
			targetTaskId: "t2",
		});
		currentTime += 1000;
		const pinnedItem = await service.sendLocal({
			sourceWorkspaceId: "old",
			sourceTaskId: "t1",
			sourcePaths: [sampleB],
			targetKind: "task_inbox",
			targetTaskId: "t2",
			pinned: true,
		});

		// 超过实例总配额（800 > 600）时 GC 仅回收最旧未置顶项，保留 pinned 项
		const gcReport1 = await service.runGarbageCollection(currentTime + 100);
		expect(gcReport1.removedQuotaEvictedCount).toBe(1);
		const afterGc1 = await service.list({ workspaceId: "old", taskId: "t2", scope: "task" });
		expect(afterGc1.taskInbox.map((item) => item.transferId)).toEqual([pinnedItem.manifest.transferId]);
		expect(first.manifest.transferId).not.toBe(pinnedItem.manifest.transferId);

		// 重复项目合并迁移：幂等复制到 new
		await migrateTaskFileExchangeDirectoriesBetweenWorkspaces({
			sourceWorkspaceId: "old",
			targetWorkspaceId: "new",
			tasks: [{ taskId: "t2" }],
		});
		const afterMigrate = await service.list({ workspaceId: "new", taskId: "t2", scope: "task" });
		expect(afterMigrate.taskInbox).toHaveLength(1);

		// 永久删卡 & 永久删项目可无阻清理 0o400 只读文件
		await removeTaskFileExchangeDirectories({ workspaceId: "new", taskId: "t2" });
		expect((await service.list({ workspaceId: "new", taskId: "t2", scope: "task" })).taskInbox).toHaveLength(0);
		await removeWorkspaceFileExchangeDirectories("old");
		expect((await service.list({ workspaceId: "old", taskId: "t2", scope: "task" })).taskInbox).toHaveLength(0);

		// 环境变量注入与启动擦除清单对齐
		const env = buildKanbanTaskAgentSessionWorkUnitIdentityEnvironment({
			workspaceTaskId: "t2",
			kanbanTaskConversationSessionId: "t2",
			workspaceId: "new",
			workspaceRepositoryPath: wsNew,
		});
		expect(env[KANBAN_TASK_INBOX_DIR_ENV]).toContain("file-exchange");
		expect(env[KANBAN_TASK_OUTBOX_DIR_ENV]).toContain("file-exchange");
		expect(env[KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV]).toBe(env[KANBAN_TASK_OUTBOX_DIR_ENV]);
		expect(KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START).toContain(
			KANBAN_TASK_INBOX_DIR_ENV,
		);
		expect(KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START).toContain(
			KANBAN_TASK_OUTBOX_DIR_ENV,
		);
		expect(KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START).toContain(
			KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV,
		);
	});

	it("CLI kanban task file 子命令参数校验与 tRPC 路由调用正确", async ({ onTestFinished }) => {
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		vi.stubEnv("KANBAN_TASK_ID", "t-bound");
		vi.stubEnv("CLINE_KANBAN_TASK_ID", "t-legacy");

		const publishMutate = vi.fn().mockResolvedValue({ ok: true, manifest: { packageId: "pkg-1" } });
		const sendLocalMutate = vi
			.fn()
			.mockResolvedValue({ ok: true, deduplicated: false, manifest: { transferId: "tx-1" } });
		const listQuery = vi.fn().mockResolvedValue({ ok: true, taskInbox: [], taskOutbox: [], workspaceInbox: [] });
		const results: Record<string, unknown>[] = [];
		const errors: Error[] = [];

		const task = new Command("task");
		registerTaskFileCommands(task, {
			resolveWorkspace: async (p) => (p ? `ws:${p}` : "ws:default"),
			createClient: () =>
				({
					fileExchange: {
						publish: { mutate: publishMutate },
						sendLocal: { mutate: sendLocalMutate },
						list: { query: listQuery },
					},
				}) as never,
			run: async (handler) => {
				try {
					results.push(await handler());
				} catch (error) {
					errors.push(error instanceof Error ? error : new Error(String(error)));
				}
			},
		});

		await task.parseAsync(["node", "task", "file", "publish", "--task-id", "t1", "--label", "l1", "foo.txt"]);
		expect(publishMutate).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "t1",
				label: "l1",
			}),
		);

		await task.parseAsync(["node", "task", "file", "send", "--to-workspace-inbox", "--note", "hi", "foo.txt"]);
		expect(sendLocalMutate).toHaveBeenCalledWith(
			expect.objectContaining({
				sourceTaskId: "t-bound",
				targetKind: "workspace_inbox",
				note: "hi",
			}),
		);

		await task.parseAsync(["node", "task", "file", "send", "--to-task", "t2", "--to-workspace-inbox", "foo.txt"]);
		expect(errors.at(-1)?.message).toContain("不能同时使用");

		await task.parseAsync(["node", "task", "file", "list", "--scope", "workspace"]);
		expect(listQuery).toHaveBeenLastCalledWith({ scope: "workspace", taskId: "t-bound" });

		vi.stubEnv("KANBAN_TASK_ID", "  ");
		await task.parseAsync(["node", "task", "file", "list", "--scope", "workspace"]);
		expect(listQuery).toHaveBeenLastCalledWith({ scope: "workspace", taskId: "t-legacy" });

		vi.stubEnv("KANBAN_TASK_ID", undefined);
		vi.stubEnv("CLINE_KANBAN_TASK_ID", undefined);
		await task.parseAsync(["node", "task", "file", "list", "--scope", "workspace"]);
		expect(listQuery).toHaveBeenLastCalledWith({ scope: "workspace", taskId: undefined });

		await task.parseAsync(["node", "task", "file", "publish", "foo.txt"]);
		expect(errors.at(-1)?.message).toContain("必须提供 --task-id");
		expect(publishMutate).toHaveBeenCalledTimes(1);
		expect(results.length).toBe(5);
	});
});
