import * as filesystem from "node:fs/promises";
import { mkdir, readdir, readFile, readlink, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { classifyLocalRedeploymentStageFailure } from "../../../src/deployment/local-redeployment-failure-recovery-evidence";
import {
	assertNoBoundMissingGitParentWorktreeWriter,
	preserveWorktreeWithMissingGitParent,
	readBoundMissingGitParentWorktreeVerificationCheck,
	readMissingWorktreeGitParent,
	verifyPreservedMissingGitParentWorktreeCopy,
} from "../../../src/deployment/local-redeployment-missing-git-parent-worktree";
import {
	clearLocalRedeploymentFilesystemEvidenceRequests,
	observeLocalRedeploymentFilesystemEvidence,
	readLocalRedeploymentMachineEvidenceRequests,
	recordLocalRedeploymentFilesystemEvidenceRequest,
	reuseLocalRedeploymentCheck,
} from "../../../src/deployment/local-redeployment-persistent-checks";
import {
	type LocalRedeploymentRequest,
	localRedeploymentSha256,
} from "../../../src/deployment/local-redeployment-preparation";
import {
	backupLocalRedeploymentRuntimeState,
	preserveLocalRedeploymentMigrationWriteSet,
	preserveLocalRedeploymentWorktree,
} from "../../../src/deployment/local-redeployment-state-preservation";
import type { LocalRedeploymentStorageAdmissionReceipt } from "../../../src/deployment/local-redeployment-storage-compatibility";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";
import { isFilesystemKernelAtomicWriteTemporaryFilePath, lockedFileSystem } from "../../../src/fs/locked-file-system";
import {
	createWorkspaceStateSnapshotCommit,
	projectWorkspaceStateSnapshotCommitWithinLock,
	WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME,
	writeWorkspaceStateSnapshotCommitDurably,
} from "../../../src/state/workspace-state-snapshot-storage";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须通过 guarded runner 提供独占测试目录。");
	return { ...actual, lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(guardedTestDirectory) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof filesystem>();
	return {
		...actual,
		cp: vi.fn(actual.cp),
		rename: vi.fn(actual.rename),
		open: vi.fn(actual.open),
		readdir: vi.fn(actual.readdir),
	};
});

describe("重部署局部补证与真实 WIP 保全", () => {
	async function createRuntimeStateBackupFixture(executionDirectoryNesting: "direct_child" | "nested_child") {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(fixture.cleanup);
		const runtimeHomeDirectoryPath = join(fixture.fixtureRootDirectoryPath, "isolated-runtime-home");
		const directory = join(
			runtimeHomeDirectoryPath,
			...(executionDirectoryNesting === "nested_child" ? ["persistent-executions"] : []),
			"redeployment-execution",
		);
		const distributionDirectoryPath = join(fixture.fixtureRootDirectoryPath, "previous-runtime-distribution");
		await mkdir(directory, { recursive: true });
		await mkdir(distributionDirectoryPath);
		await writeFile(join(distributionDirectoryPath, "cli.js"), "原运行版本");
		const request: LocalRedeploymentRequest = {
			schemaVersion: 1,
			executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
			workspaceId: "isolated-workspace",
			taskId: "isolated-task",
			originatingTaskWorktreePath: fixture.fixtureRootDirectoryPath,
			sourceCheckoutPath: fixture.fixtureRootDirectoryPath,
			candidateSourceCommit: "a".repeat(40),
			deploymentNodeBinaryPath: process.execPath,
			distributionDirectoryPath,
			runtimeIdentity: { runtimeHomeDirectoryPath, runtimeHost: "127.0.0.1", runtimePort: 39884 },
			serviceLaunch: { command: [process.execPath, join(distributionDirectoryPath, "cli.js")] },
			authorization: { sourceReference: "test:runtime-state-backup", userRequestQuote: "保全隔离实例" },
		};
		return { request, directory, runtimeHomeDirectoryPath };
	}
	it.each(["engineering-workspace-replication", "native-agent-fork-prompt-cache-measurements"])(
		"旧保全让历史归档 %s 原地保留，不扫描或复制归档正文",
		async (archiveDirectoryName) => {
			const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
			const archive = join(runtimeHomeDirectoryPath, archiveDirectoryName);
			await mkdir(archive);
			await writeFile(join(archive, "history.json"), "历史交接原件");
			await writeFile(join(runtimeHomeDirectoryPath, "config.json"), "保全必要配置");
			const inventory = vi.mocked(filesystem.readdir);
			inventory.mockClear();
			await backupLocalRedeploymentRuntimeState(request, directory);
			expect(inventory.mock.calls.some(([scannedPath]) => scannedPath === archive)).toBe(false);
			expect(await readdir(join(directory, "preserved-runtime-state"))).not.toContain(archiveDirectoryName);
			expect(await readFile(join(archive, "history.json"), "utf8")).toBe("历史交接原件");
			expect(await readFile(join(directory, "preserved-runtime-state", "config.json"), "utf8")).toBe("保全必要配置");
			const receipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
			expect(receipt.preservedInPlaceOrTransientEndpoints).toContain(archive);
		},
	);
	it("只保全批准的迁移写集合，复用时验证原件和退场证据", async () => {
		const { request, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const directory = join(request.sourceCheckoutPath, "scoped-migration");
		await mkdir(directory);
		await writeFile(join(runtimeHomeDirectoryPath, "settings.json"), '{"version":1}');
		await writeFile(join(runtimeHomeDirectoryPath, "unaffected.json"), "原地保留");
		const database = new Database(join(runtimeHomeDirectoryPath, "state.sqlite"));
		onTestFinished(() => {
			database.close();
		});
		database.pragma("journal_mode = WAL");
		database.exec("CREATE TABLE migration_fixture(value TEXT); INSERT INTO migration_fixture VALUES ('WAL 原件')");
		const requestSha256 = "a".repeat(64);
		const release = {
			releaseId: "candidate",
			sourceCommit: request.candidateSourceCommit,
			releaseDirectoryPath: request.sourceCheckoutPath,
			distributionDirectoryPath: request.distributionDirectoryPath,
			distributionSha256: "b".repeat(64),
		};
		const admission: Extract<LocalRedeploymentStorageAdmissionReceipt, { kind: "migration" }> = {
			kind: "migration",
			schemaVersion: 1,
			executionId: request.executionId,
			requestSha256,
			compatibilityEvidenceSha256: "c".repeat(64),
			writerInventorySha256: "d".repeat(64),
			target: request.runtimeIdentity,
			previousRelease: { ...release, releaseId: "previous" },
			candidateRelease: release,
			runtimeGeneration: { bootIdentity: "boot", processId: process.pid, processGenerationIdentity: "generation" },
			migrations: [
				{
					id: "fixture",
					family: "sqlite_runtime_state",
					writeSet: [
						{ kind: "file", relativePath: "settings.json" },
						{ kind: "sqlite", relativePath: "state.sqlite" },
						{ kind: "file", relativePath: "new-projection.json" },
					],
					recovery: { kind: "forward_recovery", procedureId: "fixture-recovery" },
				},
			],
		};
		const input = { request, requestSha256, directory, admission, verifyRetiredWriters: async () => "e".repeat(64) };
		const result = await preserveLocalRedeploymentMigrationWriteSet(input);
		expect(result.resources.map((resource) => resource.state)).toEqual(["preserved", "preserved", "verified_absent"]);
		const [configArtifact, sqliteArtifact] = result.resources.flatMap((resource) => resource.artifacts);
		if (!configArtifact || !sqliteArtifact) throw new Error("隔离迁移保全产物缺失");
		expect(await readFile(configArtifact.path, "utf8")).toBe('{"version":1}');
		const preserved = new Database(sqliteArtifact.path, { readonly: true, fileMustExist: true });
		try {
			expect(preserved.prepare("SELECT value FROM migration_fixture").pluck().get()).toBe("WAL 原件");
		} finally {
			preserved.close();
		}
		await expect(preserveLocalRedeploymentMigrationWriteSet(input)).resolves.toEqual(result);
		await expect(
			preserveLocalRedeploymentMigrationWriteSet({ ...input, verifyRetiredWriters: async () => "f".repeat(64) }),
		).rejects.toThrow("退休写入者证据不一致");
		await writeFile(configArtifact.path, "损坏");
		await expect(preserveLocalRedeploymentMigrationWriteSet(input)).rejects.toThrow("迁移原件摘要或归属变化");
	});
	it("保全 Codex 会话和未知缓存，原地保留退役配置写入器目录", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const retiredWriterDirectoryName = "codex-configuration-writer-bindings-and-sync";
		const retiredWriterConfigurationPath = join(
			runtimeHomeDirectoryPath,
			retiredWriterDirectoryName,
			"writers",
			"77777777-7777-4777-8777-777777777777",
			"configuration-home",
			"config.toml",
		);
		await mkdir(dirname(retiredWriterConfigurationPath), { recursive: true });
		await writeFile(retiredWriterConfigurationPath, 'model="fixture"');
		const conversationStorage = "codex-conversation-storage-home";
		const catalogFile = join(conversationStorage, "cache", "remote_plugin_catalog", "abcd.json");
		const unknownCacheFile = join(conversationStorage, "cache", "remote_plugin_catalog", "unknown-facts.json");
		const transcriptFile = join(conversationStorage, "sessions", "rollout.jsonl");
		await mkdir(dirname(join(runtimeHomeDirectoryPath, catalogFile)), { recursive: true });
		await mkdir(dirname(join(runtimeHomeDirectoryPath, transcriptFile)), { recursive: true });
		await writeFile(join(runtimeHomeDirectoryPath, catalogFile), "{}");
		await writeFile(join(runtimeHomeDirectoryPath, unknownCacheFile), '{"preserve":true}');
		await writeFile(join(runtimeHomeDirectoryPath, transcriptFile), '{"type":"session_meta"}\n');
		await backupLocalRedeploymentRuntimeState(request, directory);
		const preserved = join(directory, "preserved-runtime-state");
		expect(await readdir(preserved)).toEqual([conversationStorage]);
		expect(await readFile(retiredWriterConfigurationPath, "utf8")).toBe('model="fixture"');
		expect(await readFile(join(preserved, transcriptFile), "utf8")).toBe('{"type":"session_meta"}\n');
		expect(await readFile(join(preserved, unknownCacheFile), "utf8")).toBe('{"preserve":true}');
		await expect(readFile(join(preserved, catalogFile))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(runtimeHomeDirectoryPath, catalogFile), "utf8")).toBe("{}");
		const receipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
		expect(receipt.preservedInPlaceOrTransientEndpoints).toContain(
			join(runtimeHomeDirectoryPath, retiredWriterDirectoryName),
		);
	});
	it.each(["unchanged", "source_changed", "preserved_copy_corrupted"] as const)(
		"另一执行导入原生备份检查点后仍重验源和副本：%s",
		async (change) => {
			const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("nested_child");
			const source = join(runtimeHomeDirectoryPath, "config.json");
			await writeFile(source, "原配置");
			await backupLocalRedeploymentRuntimeState(request, directory);
			const previous = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
			const preserved = previous.currentEntryBackups.find(
				(entry: { source: string }) => entry.source === source,
			).destination;
			const nextDirectory = join(runtimeHomeDirectoryPath, "persistent-executions", "next-redeployment-execution");
			await mkdir(nextDirectory);
			if (change === "source_changed") await writeFile(source, "新配置");
			if (change === "preserved_copy_corrupted") await writeFile(preserved, "损坏副本");
			await backupLocalRedeploymentRuntimeState(
				{ ...request, executionId: "132609d8-7508-4bdc-b202-1d7bd7da8a14", candidateSourceCommit: "b".repeat(40) },
				nextDirectory,
				[directory],
			);
			const receipt = JSON.parse(await readFile(join(nextDirectory, "runtime-state-backup-receipt.json"), "utf8"));
			const accepted = receipt.currentEntryBackups.find((entry: { source: string }) => entry.source === source);
			expect(await readFile(accepted.destination, "utf8")).toBe(change === "source_changed" ? "新配置" : "原配置");
			expect(receipt.measurements.copiedFileCount).toBe(change === "unchanged" ? 0 : 1);
			expect(receipt.measurements.reusedCheckpointCount).toBe(change === "unchanged" ? 1 : 0);
			if (change === "preserved_copy_corrupted") {
				expect(receipt.measurements.repairedCorruptFileCount).toBe(1);
			}
			expect(accepted.destination === preserved).toBe(change === "unchanged");
			if (change === "unchanged") {
				await backupLocalRedeploymentRuntimeState(request, nextDirectory, [directory]);
				const repeatedReceipt = JSON.parse(
					await readFile(join(nextDirectory, "runtime-state-backup-receipt.json"), "utf8"),
				);
				expect(repeatedReceipt.measurements.copiedFileCount).toBe(0);
				expect(repeatedReceipt.measurements.reusedCheckpointCount).toBe(1);

				const thirdDirectory = join(dirname(directory), "third-redeployment-execution");
				await mkdir(thirdDirectory);
				await backupLocalRedeploymentRuntimeState(request, thirdDirectory, [nextDirectory, directory]);
				const thirdReceipt = JSON.parse(
					await readFile(join(thirdDirectory, "runtime-state-backup-receipt.json"), "utf8"),
				);
				expect(thirdReceipt.measurements.reusedCheckpointCount).toBe(1);
				expect(thirdReceipt.currentEntryBackups).toContainEqual(
					expect.objectContaining({ source, destination: preserved }),
				);
				await backupLocalRedeploymentRuntimeState(request, thirdDirectory, [nextDirectory]);
				const unverifiedOwnerReceipt = JSON.parse(
					await readFile(join(thirdDirectory, "runtime-state-backup-receipt.json"), "utf8"),
				);
				expect(unverifiedOwnerReceipt.measurements.reusedCheckpointCount).toBe(0);
				expect(unverifiedOwnerReceipt.currentEntryBackups).toContainEqual(
					expect.objectContaining({
						source,
						destination: join(thirdDirectory, "preserved-runtime-state", "config.json"),
					}),
				);
			}
		},
	);
	it.each(["direct_child", "nested_child"] as const)(
		"执行目录为 runtime home 的 %s 时排除自身及其祖先，不递归复制备份输出",
		async (nesting) => {
			const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture(nesting);
			await writeFile(join(runtimeHomeDirectoryPath, "config.json"), "原配置");
			await backupLocalRedeploymentRuntimeState(request, directory);
			expect(await readdir(join(directory, "preserved-runtime-state"))).toEqual(["config.json"]);
			expect(await readFile(join(directory, "preserved-runtime-state", "config.json"), "utf8")).toBe("原配置");
			const receipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
			expect(receipt.preservedInPlaceOrTransientEndpoints).toContain(
				join(
					runtimeHomeDirectoryPath,
					nesting === "direct_child" ? "redeployment-execution" : "persistent-executions",
				),
			);
		},
	);
	it("保全工作区状态时原地保留活跃所属命令产物，进度变化不使备份自阻塞", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const workspaceDirectory = join(runtimeHomeDirectoryPath, "workspaces", request.workspaceId);
		const supervisorArtifactDirectory = join(workspaceDirectory, "task-command-executions", request.executionId);
		await mkdir(supervisorArtifactDirectory, { recursive: true });
		const supervisorProgressFilePath = join(supervisorArtifactDirectory, "supervisor-progress.json");
		await writeFile(supervisorProgressFilePath, '{"observation":1}');
		const workspaceBoardFilePath = join(workspaceDirectory, "board.json");
		await writeFile(workspaceBoardFilePath, '{"retained":true}');
		await writeFile(join(workspaceDirectory, "task-command-executions.json"), '[{"retained":true}]');
		const ordinaryConfigurationDirectory = join(runtimeHomeDirectoryPath, "settings", "task-command-executions");
		await mkdir(ordinaryConfigurationDirectory, { recursive: true });
		await writeFile(join(ordinaryConfigurationDirectory, "config.json"), "普通同名目录仍须备份");
		const originalOpen = vi.mocked(filesystem.open).getMockImplementation();
		if (!originalOpen) throw new Error("缺少真实文件打开函数");
		onTestFinished(() => {
			vi.mocked(filesystem.open).mockImplementation(originalOpen);
		});
		let supervisorProgressed = false;
		vi.mocked(filesystem.open).mockImplementation(async (path, ...openArguments) => {
			// 在真实复制期间模拟并发监督进度，避免依赖墙钟与调度速度。
			if (!supervisorProgressed && String(path) === workspaceBoardFilePath) {
				supervisorProgressed = true;
				await writeFile(supervisorProgressFilePath, '{"observation":2}');
			}
			return originalOpen(path, ...openArguments);
		});
		await backupLocalRedeploymentRuntimeState(request, directory);
		const preservedWorkspaceDirectory = join(directory, "preserved-runtime-state", "workspaces", request.workspaceId);
		expect(await readdir(preservedWorkspaceDirectory)).toEqual(["board.json", "task-command-executions.json"]);
		expect(await readFile(join(preservedWorkspaceDirectory, "board.json"), "utf8")).toBe('{"retained":true}');
		expect(await readFile(join(preservedWorkspaceDirectory, "task-command-executions.json"), "utf8")).toBe(
			'[{"retained":true}]',
		);
		expect(
			await readFile(
				join(directory, "preserved-runtime-state", "settings", "task-command-executions", "config.json"),
				"utf8",
			),
		).toBe("普通同名目录仍须备份");
		expect(await readFile(supervisorProgressFilePath, "utf8")).toBe('{"observation":2}');
		const receipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
		expect(receipt.preservedInPlaceOrTransientEndpoints).toContain(
			join(workspaceDirectory, "task-command-executions"),
		);
	});
	it.each(["enumeration", "read", "copy", "pending", "damaged", "wrong_workspace", "ordinary_file"] as const)(
		"工作区事务日志保全只承认已登记的原生一致状态：%s",
		async (scenario) => {
			const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
			const workspaces = join(runtimeHomeDirectoryPath, "workspaces");
			const workspace = join(workspaces, request.workspaceId);
			await mkdir(workspace, { recursive: true });
			await writeFile(
				join(workspaces, "index.json"),
				JSON.stringify({
					version: 1,
					entries: {
						[request.workspaceId]: { workspaceId: request.workspaceId, repoPath: request.sourceCheckoutPath },
					},
					repoPathToId: { [request.sourceCheckoutPath]: request.workspaceId },
				}),
			);
			const snapshot = createWorkspaceStateSnapshotCommit({
				workspaceId: scenario === "wrong_workspace" ? "another-workspace" : request.workspaceId,
				boardJsonText: '{ "columns": [] }\n',
				sessionsJsonText: "{}\n",
				meta: { revision: 1, updatedAt: 2 },
			});
			const journal = join(workspace, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME);
			await writeWorkspaceStateSnapshotCommitDurably(workspace, snapshot);
			const journalBytes = await readFile(journal);
			const ordinaryFile = join(workspace, "a-note.json");
			const disappearingFile = join(workspace, "z-note.json");
			await writeFile(ordinaryFile, "{}");
			await writeFile(disappearingFile, "{}");
			if (scenario === "damaged") await writeFile(journal, "{");
			const realCopy = vi.mocked(filesystem.cp).getMockImplementation();
			const realOpen = vi.mocked(filesystem.open).getMockImplementation();
			const realReaddir = vi.mocked(filesystem.readdir).getMockImplementation();
			if (!realCopy || !realOpen || !realReaddir) throw new Error("缺少原文件系统入口");
			onTestFinished(() => {
				vi.mocked(filesystem.cp).mockImplementation(realCopy);
				vi.mocked(filesystem.open).mockImplementation(realOpen);
				vi.mocked(filesystem.readdir).mockImplementation(realReaddir);
			});
			let retired = false;
			async function projectOnce() {
				if (retired) return;
				retired = true;
				await projectWorkspaceStateSnapshotCommitWithinLock(workspace, snapshot);
			}
			vi.mocked(filesystem.readdir).mockImplementation((async (path, ...args) => {
				const entries = await Reflect.apply(realReaddir, null, [path, ...args]);
				if (scenario === "enumeration" && path === workspace) await projectOnce();
				return entries;
			}) as typeof readdir);
			vi.mocked(filesystem.open).mockImplementation(async (path, ...args) => {
				if (scenario === "read" && path === journal) await projectOnce();
				if (scenario === "copy" && path === ordinaryFile) await projectOnce();
				if (scenario === "ordinary_file" && path === ordinaryFile)
					await unlink(disappearingFile).catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "ENOENT") throw error;
					});
				return realOpen(path, ...args);
			});
			if (["damaged", "wrong_workspace", "ordinary_file"].includes(scenario)) {
				await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toThrow();
				return;
			}
			await backupLocalRedeploymentRuntimeState(request, directory);
			const receipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
			const destination = receipt.currentEntryBackups.find(
				(entry: { source: string }) => entry.source === workspace,
			).destination;
			if (scenario === "pending") {
				expect(await readFile(join(destination, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME))).toEqual(journalBytes);
			} else {
				expect(retired).toBe(true);
				expect(await readFile(join(destination, "board.json"), "utf8")).toBe(snapshot.boardJsonText);
				expect(await readFile(join(destination, "sessions.json"), "utf8")).toBe(snapshot.sessionsJsonText);
				expect(JSON.parse(await readFile(join(destination, "meta.json"), "utf8"))).toEqual(snapshot.meta);
			}
		},
	);
	it("新登记目录缺失时保全索引，已保全的工作区消失时等待其快照恢复", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const workspaceRoot = join(runtimeHomeDirectoryPath, "workspaces");
		const missingWorkspace = join(workspaceRoot, request.workspaceId);
		await mkdir(workspaceRoot);
		await writeFile(
			join(workspaceRoot, "index.json"),
			JSON.stringify({
				version: 1,
				entries: {
					[request.workspaceId]: { workspaceId: request.workspaceId, repoPath: request.sourceCheckoutPath },
				},
				repoPathToId: { [request.sourceCheckoutPath]: request.workspaceId },
			}),
		);
		await writeFile(join(runtimeHomeDirectoryPath, "independent.json"), "{}");
		await backupLocalRedeploymentRuntimeState(request, directory);
		let receipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
		expect(receipt.currentEntryBackups.map((entry: { source: string }) => entry.source)).toContain(
			join(workspaceRoot, "index.json"),
		);
		await expect(filesystem.lstat(missingWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
		await mkdir(missingWorkspace);
		const sessionsPath = join(missingWorkspace, "sessions.json");
		const metaPath = join(missingWorkspace, "meta.json");
		await writeFile(sessionsPath, "{}\n");
		await writeFile(metaPath, '{"revision":1,"updatedAt":2}\n');
		await backupLocalRedeploymentRuntimeState(request, directory);
		await unlink(sessionsPath);
		await unlink(metaPath);
		await filesystem.rmdir(missingWorkspace);
		const receiptPath = join(directory, "runtime-state-backup-receipt.json");
		await unlink(receiptPath);
		for (const attempt of [1, 2]) {
			await expect(backupLocalRedeploymentRuntimeState(request, directory), `尝试 ${attempt}`).rejects.toMatchObject(
				{
					code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
					path: missingWorkspace,
				},
			);
			await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
			const progress = JSON.parse(await readFile(join(directory, "runtime-state-backup-progress.json"), "utf8"));
			expect(progress.pendingEntries).toMatchObject([
				{ entryName: `workspaces/${request.workspaceId}`, resource: missingWorkspace },
			]);
		}
		await mkdir(missingWorkspace);
		await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toThrow("工作区缺少状态");
		await writeFile(sessionsPath, "{}\n");
		await writeFile(
			metaPath,
			JSON.stringify({
				revision: 2,
				updatedAt: 3,
				workspaceStateSnapshotCommitId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
			}),
		);
		await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toThrow("提交投影的 board 缺失");
		await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
		await writeFile(metaPath, '{"revision":3,"updatedAt":4}\n');
		await backupLocalRedeploymentRuntimeState(request, directory);
		receipt = JSON.parse(await readFile(receiptPath, "utf8"));
		expect(receipt.measurements.reusedCheckpointCount).toBe(2);
		const destination = receipt.currentEntryBackups.find(
			(entry: { source: string }) => entry.source === missingWorkspace,
		).destination;
		expect(await readdir(destination)).toEqual(["meta.json", "sessions.json"]);
		expect(await readFile(join(destination, "sessions.json"), "utf8")).toBe("{}\n");
		expect(await readFile(join(destination, "meta.json"), "utf8")).toBe('{"revision":3,"updatedAt":4}\n');

		const indexPath = join(workspaceRoot, "index.json");
		await unlink(receiptPath);
		for (const inventoryPath of [indexPath, workspaceRoot]) {
			const unavailableInventoryPath = join(dirname(runtimeHomeDirectoryPath), "unavailable-workspace-inventory");
			await filesystem.rename(inventoryPath, unavailableInventoryPath);
			await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toMatchObject({
				code: "WORKSPACE_INDEX_UNAVAILABLE",
				path: indexPath,
			});
			await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
			await filesystem.rename(unavailableInventoryPath, inventoryPath);
		}
		await backupLocalRedeploymentRuntimeState(request, directory);
		expect(JSON.parse(await readFile(receiptPath, "utf8")).measurements.reusedCheckpointCount).toBe(3);
	});
	it("备份中断后保留没有成功检查点的工作区失败原件", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const workspaceRoot = join(runtimeHomeDirectoryPath, "workspaces");
		const workspace = join(workspaceRoot, request.workspaceId);
		const journal = join(workspace, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME);
		await mkdir(workspace, { recursive: true });
		await writeFile(
			join(workspaceRoot, "index.json"),
			JSON.stringify({
				version: 1,
				entries: {
					[request.workspaceId]: { workspaceId: request.workspaceId, repoPath: request.sourceCheckoutPath },
				},
				repoPathToId: { [request.sourceCheckoutPath]: request.workspaceId },
			}),
		);
		await writeFile(journal, "{");
		await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toMatchObject({
			code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
			path: journal,
		});
		const progressPath = join(directory, "runtime-state-backup-progress.json");
		const progress = JSON.parse(await readFile(progressPath, "utf8"));
		await writeFile(
			progressPath,
			JSON.stringify({ ...progress, activeEntryName: join("workspaces", request.workspaceId) }),
		);
		await unlink(journal);
		await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toMatchObject({
			code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
			path: journal,
		});
		await expect(readFile(join(directory, "runtime-state-backup-receipt.json"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it.each(["current", "predecessor"] as const)("损坏的%s检查点只使其对应条目重新捕获", async (owner) => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("nested_child");
		const nextDirectory = owner === "current" ? directory : join(dirname(directory), "next-redeployment-execution");
		await mkdir(nextDirectory, { recursive: true });
		for (const name of ["settings.json", "independent.json"])
			await writeFile(join(runtimeHomeDirectoryPath, name), "{}");
		await backupLocalRedeploymentRuntimeState(request, directory);
		const checkpoint = join(
			directory,
			"runtime-backup-checkpoints",
			`${localRedeploymentSha256("settings.json")}.json`,
		);
		await writeFile(checkpoint, "{");
		await backupLocalRedeploymentRuntimeState(
			request,
			nextDirectory,
			owner === "predecessor" ? [directory] : undefined,
		);
		const rejectedRoot = join(nextDirectory, "runtime-backup-rejected-checkpoints");
		const rejected = JSON.parse(await readFile(join(rejectedRoot, (await readdir(rejectedRoot))[0]), "utf8"));
		expect(rejected).toEqual({
			checkpointPath: checkpoint,
			originalBytesBase64: Buffer.from("{").toString("base64"),
		});
		const receipt = JSON.parse(await readFile(join(nextDirectory, "runtime-state-backup-receipt.json"), "utf8"));
		expect(receipt.measurements.reusedCheckpointCount).toBe(1);
		const recovered = receipt.currentEntryBackups.find((entry: { source: string }) =>
			entry.source.endsWith("/settings.json"),
		);
		expect(await readFile(recovered.destination, "utf8")).toBe("{}");
		if (owner === "predecessor") expect(await readFile(checkpoint, "utf8")).toBe("{");
	});
	it("临时文件识别与真实内核原子写的命名一致", async () => {
		const { runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const destination = join(runtimeHomeDirectoryPath, "native-state.json");
		const originalRename = vi.mocked(filesystem.rename).getMockImplementation();
		if (!originalRename) throw new Error("缺少真实原子发布函数");
		onTestFinished(() => {
			vi.mocked(filesystem.rename).mockImplementation(originalRename);
		});
		const observedTemporaryPaths: string[] = [];
		vi.mocked(filesystem.rename).mockImplementation(async (source, target) => {
			if (String(target) === destination) observedTemporaryPaths.push(String(source));
			await originalRename(source, target);
		});
		await lockedFileSystem.writeJsonFileAtomic(destination, { committed: true }, { lock: null });
		expect(observedTemporaryPaths).toHaveLength(1);
		expect(isFilesystemKernelAtomicWriteTemporaryFilePath(observedTemporaryPaths[0])).toBe(true);
		expect(isFilesystemKernelAtomicWriteTemporaryFilePath(destination)).toBe(false);
	});
	it.each(["workspace", "pty_host", "runtime_root"] as const)(
		"%s 的内核原子写临时文件在复制前消失时仍保全正式文件",
		async (scope) => {
			const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
			const nativeStateDirectory =
				scope === "workspace"
					? join(runtimeHomeDirectoryPath, "workspaces", request.workspaceId)
					: scope === "pty_host"
						? join(runtimeHomeDirectoryPath, "agent-session-pty-host")
						: runtimeHomeDirectoryPath;
			await mkdir(nativeStateDirectory, { recursive: true });
			const committedFile = join(nativeStateDirectory, "a-state.json");
			const unpublishedTemporaryFile = join(
				nativeStateDirectory,
				"z-state.json.tmp.15993.1794745938802.b477d266-e8cc-4bf9-9f83-78d88042ee94",
			);
			await writeFile(committedFile, '{"committed":true}');
			await writeFile(unpublishedTemporaryFile, '{"pending":true}');
			const originalOpen = vi.mocked(filesystem.open).getMockImplementation();
			if (!originalOpen) throw new Error("缺少真实文件打开函数");
			onTestFinished(() => {
				vi.mocked(filesystem.open).mockImplementation(originalOpen);
			});
			let unlinkedTemporaryFile = false;
			vi.mocked(filesystem.open).mockImplementation(async (path, ...arguments_) => {
				if (!unlinkedTemporaryFile && String(path) === committedFile) {
					unlinkedTemporaryFile = true;
					await unlink(unpublishedTemporaryFile);
				}
				return originalOpen(path, ...arguments_);
			});
			await backupLocalRedeploymentRuntimeState(request, directory);
			const relativeCommittedFile = committedFile.slice(runtimeHomeDirectoryPath.length + 1);
			expect(await readFile(join(directory, "preserved-runtime-state", relativeCommittedFile), "utf8")).toBe(
				'{"committed":true}',
			);
			const receipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
			expect(receipt.preservedInPlaceOrTransientEndpoints).toContain(unpublishedTemporaryFile);
		},
	);
	it("临时文件识别保留普通 tmp 文件及用户资料中的同形文件", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const sourcePaths = [
			"workspaces/isolated-workspace/user-notes.tmp.txt",
			"workspaces/isolated-workspace/state.json.tmp.15993.1794745938802.not-a-uuid",
			"retained-user-artifacts/state.json.tmp.15993.1794745938802.b477d266-e8cc-4bf9-9f83-78d88042ee94",
		];
		for (const path of sourcePaths) {
			await mkdir(join(runtimeHomeDirectoryPath, path, ".."), { recursive: true });
			await writeFile(join(runtimeHomeDirectoryPath, path), "必须保全的用户资料");
		}
		await backupLocalRedeploymentRuntimeState(request, directory);
		for (const path of sourcePaths)
			expect(await readFile(join(directory, "preserved-runtime-state", path), "utf8")).toBe("必须保全的用户资料");
	});
	it("等待期间配置与 WAL 数据库变化时另存当前版本，保留首版并复用未变项目", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		await mkdir(join(runtimeHomeDirectoryPath, "settings"));
		await writeFile(join(runtimeHomeDirectoryPath, "settings", "config.json"), '{"version":1}');
		await writeFile(join(runtimeHomeDirectoryPath, "unchanged.json"), "不变配置");
		const database = new Database(join(runtimeHomeDirectoryPath, "state.sqlite"));
		onTestFinished(() => {
			database.close();
		});
		database.pragma("journal_mode = WAL");
		database.pragma("wal_autocheckpoint = 0");
		database.exec("CREATE TABLE runtime_state(version INTEGER); INSERT INTO runtime_state VALUES(1)");
		const readCheckpoint = async (
			name: string,
		): Promise<{ destination: string; sourceFingerprint: string; preservedFingerprint: string }> =>
			JSON.parse(
				await readFile(
					join(directory, "runtime-backup-checkpoints", `${localRedeploymentSha256(name)}.json`),
					"utf8",
				),
			);
		const readPreservedDatabaseVersion = (path: string): unknown => {
			const preserved = new Database(path, { readonly: true, fileMustExist: true });
			try {
				expect(preserved.pragma("quick_check", { simple: true })).toBe("ok");
				return preserved.prepare("SELECT version FROM runtime_state").pluck().get();
			} finally {
				preserved.close();
			}
		};
		await backupLocalRedeploymentRuntimeState(request, directory);
		const firstSettings = await readCheckpoint("settings");
		const firstDatabase = await readCheckpoint("state.sqlite");
		expect(firstDatabase.preservedFingerprint).toMatch(/^[a-f0-9]{64}$/u);
		expect(firstDatabase.sourceFingerprint).not.toBe(firstDatabase.preservedFingerprint);
		const unchangedCheckpoint = await readCheckpoint("unchanged.json");
		await writeFile(join(runtimeHomeDirectoryPath, "settings", "config.json"), '{"version":2}');
		database.exec("UPDATE runtime_state SET version = 2");
		await backupLocalRedeploymentRuntimeState(request, directory);
		const currentSettings = await readCheckpoint("settings");
		const currentDatabase = await readCheckpoint("state.sqlite");
		expect(currentSettings.destination).not.toBe(firstSettings.destination);
		expect(currentDatabase.destination).not.toBe(firstDatabase.destination);
		expect(await readFile(join(firstSettings.destination, "config.json"), "utf8")).toBe('{"version":1}');
		expect(await readFile(join(currentSettings.destination, "config.json"), "utf8")).toBe('{"version":2}');
		expect(readPreservedDatabaseVersion(firstDatabase.destination)).toBe(1);
		expect(readPreservedDatabaseVersion(currentDatabase.destination)).toBe(2);
		expect(await readCheckpoint("unchanged.json")).toEqual(unchangedCheckpoint);
		await backupLocalRedeploymentRuntimeState(request, directory);
		expect(await readCheckpoint("settings")).toEqual(currentSettings);
		expect(await readCheckpoint("state.sqlite")).toEqual(currentDatabase);
	});
	it("已核验文件与在线数据库在随后继续更新时保留一致副本，不要求整个活动目录静止", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const activeDirectory = join(runtimeHomeDirectoryPath, "active-native-session-state");
		await mkdir(activeDirectory);
		const cachePath = join(activeDirectory, "models_cache.json");
		const copiedLastPath = join(activeDirectory, "remaining-file.json");
		await writeFile(cachePath, '{"fetched_at":1,"models":[]}');
		await writeFile(copiedLastPath, "另一个需要保全的文件");
		const database = new Database(join(activeDirectory, "conversation.sqlite"));
		onTestFinished(() => {
			database.close();
		});
		database.pragma("journal_mode = WAL");
		database.exec("CREATE TABLE messages(value TEXT); INSERT INTO messages VALUES('已保全消息')");
		const originalOpen = vi.mocked(filesystem.open).getMockImplementation();
		if (!originalOpen) throw new Error("缺少真实文件打开函数");
		onTestFinished(() => {
			vi.mocked(filesystem.open).mockImplementation(originalOpen);
		});
		let concurrentlyMutated = false;
		vi.mocked(filesystem.open).mockImplementation(async (path, ...arguments_) => {
			if (!concurrentlyMutated && String(path) === copiedLastPath) {
				concurrentlyMutated = true;
				await writeFile(cachePath, '{"fetched_at":2,"models":[]}');
				database.exec("INSERT INTO messages VALUES('备份后新消息')");
			}
			return originalOpen(path, ...arguments_);
		});
		await backupLocalRedeploymentRuntimeState(request, directory);
		const checkpoint = JSON.parse(
			await readFile(
				join(
					directory,
					"runtime-backup-checkpoints",
					`${localRedeploymentSha256("active-native-session-state")}.json`,
				),
				"utf8",
			),
		);
		expect(checkpoint.sourceFingerprint).toBeNull();
		expect(checkpoint.concurrentSourceChangesObserved).toBe(true);
		expect(checkpoint.sourceFingerprintBeforeCapture).not.toBe(checkpoint.sourceFingerprintAfterCapture);
		expect(await readFile(join(checkpoint.destination, "models_cache.json"), "utf8")).toBe(
			'{"fetched_at":1,"models":[]}',
		);
		const preservedDatabase = new Database(join(checkpoint.destination, "conversation.sqlite"), { readonly: true });
		try {
			expect(preservedDatabase.pragma("quick_check", { simple: true })).toBe("ok");
			expect(preservedDatabase.prepare("SELECT value FROM messages").pluck().all()).toEqual(["已保全消息"]);
		} finally {
			preservedDatabase.close();
		}
		expect(database.prepare("SELECT count(*) FROM messages").pluck().get()).toBe(2);
	});
	it("普通文件在复制期间被改写仍拒绝不一致副本，不生成通过回执", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const source = join(runtimeHomeDirectoryPath, "config.json");
		await writeFile(source, '{"version":1}');
		const originalOpen = vi.mocked(filesystem.open).getMockImplementation();
		if (!originalOpen) throw new Error("缺少真实文件打开函数");
		onTestFinished(() => {
			vi.mocked(filesystem.open).mockImplementation(originalOpen);
		});
		let mutatedDuringCopy = false;
		vi.mocked(filesystem.open).mockImplementation(async (path, ...arguments_) => {
			const handle = await originalOpen(path, ...arguments_);
			if (!mutatedDuringCopy && String(path) === source) {
				const originalRead = handle.read.bind(handle);
				handle.read = (async (...readArguments: Parameters<typeof handle.read>) => {
					const readResult = await originalRead(...readArguments);
					if (!mutatedDuringCopy && readResult.bytesRead === 0) {
						mutatedDuringCopy = true;
						await writeFile(source, '{"version":2}');
					}
					return readResult;
				}) as typeof handle.read;
			}
			return handle;
		});
		await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toMatchObject({
			code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
			path: source,
		});
		await expect(readFile(join(directory, "runtime-state-backup-receipt.json"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it("先保全独立项，失败项恢复后只补缺失副本", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		const temporarilyUnreadablePath = join(runtimeHomeDirectoryPath, "a-temporarily-unreadable.json");
		const independentConfigurationPath = join(runtimeHomeDirectoryPath, "z-independent-configuration.json");
		await writeFile(temporarilyUnreadablePath, "待恢复的状态");
		await writeFile(independentConfigurationPath, "可立即保全的状态");
		const originalOpen = vi.mocked(filesystem.open).getMockImplementation();
		if (!originalOpen) throw new Error("缺少真实文件打开实现");
		onTestFinished(() => {
			vi.mocked(filesystem.open).mockImplementation(originalOpen);
		});
		vi.mocked(filesystem.open).mockImplementation(async (path, ...arguments_) => {
			if (String(path) === temporarilyUnreadablePath)
				throw Object.assign(new Error("暂时不能复制"), { code: "EACCES", path: String(path) });
			return originalOpen(path, ...arguments_);
		});
		await expect(backupLocalRedeploymentRuntimeState(request, directory)).rejects.toThrow("暂时不能复制");
		const preservedConfiguration = join(directory, "preserved-runtime-state", "z-independent-configuration.json");
		expect(await readFile(preservedConfiguration, "utf8")).toBe("可立即保全的状态");
		await expect(readFile(join(directory, "runtime-state-backup-receipt.json"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		vi.mocked(filesystem.open).mockClear();
		vi.mocked(filesystem.open).mockImplementation(originalOpen);
		await backupLocalRedeploymentRuntimeState(request, directory);
		const retryReceipt = JSON.parse(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8"));
		expect(retryReceipt.measurements.reusedCheckpointCount).toBe(1);
		expect(retryReceipt.measurements.copiedFileCount).toBe(1);
		expect(
			vi.mocked(filesystem.open).mock.calls.some(([openedPath, flags]) => {
				return String(openedPath).endsWith("a-temporarily-unreadable.json") && flags === "wx";
			}),
		).toBe(true);
		expect(
			vi.mocked(filesystem.open).mock.calls.some(([openedPath, flags]) => {
				return String(openedPath).endsWith("z-independent-configuration.json") && flags === "wx";
			}),
		).toBe(false);
		expect(await readFile(join(directory, "runtime-state-backup-receipt.json"), "utf8")).toContain(
			"z-independent-configuration.json",
		);
	});
	it("恢复旧版名称检查点时保留旧原件，副本内容损坏后重新保全当前状态", async () => {
		const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
		await writeFile(join(runtimeHomeDirectoryPath, "config.json"), "当前配置");
		const historicalDestination = join(directory, "preserved-runtime-state", "config.json");
		await mkdir(join(directory, "preserved-runtime-state"));
		await writeFile(historicalDestination, "历史配置");
		const checkpointPath = join(
			directory,
			"runtime-backup-checkpoints",
			`${localRedeploymentSha256("config.json")}.json`,
		);
		await mkdir(join(directory, "runtime-backup-checkpoints"));
		await writeFile(checkpointPath, JSON.stringify({ destination: historicalDestination }));
		await backupLocalRedeploymentRuntimeState(request, directory);
		const firstCurrent = JSON.parse(await readFile(checkpointPath, "utf8"));
		expect(await readFile(historicalDestination, "utf8")).toBe("历史配置");
		expect(await readFile(firstCurrent.destination, "utf8")).toBe("当前配置");
		await writeFile(firstCurrent.destination, "副本损坏");
		await backupLocalRedeploymentRuntimeState(request, directory);
		const recoveredCurrent = JSON.parse(await readFile(checkpointPath, "utf8"));
		expect(recoveredCurrent.destination).not.toBe(firstCurrent.destination);
		expect(await readFile(recoveredCurrent.destination, "utf8")).toBe("当前配置");
		expect(await readFile(firstCurrent.destination, "utf8")).toBe("副本损坏");
	});
	it.each(["runtime_home_state_backup", "previous_runtime_distribution_backup"] as const)(
		"%s 保留相对及悬空链接的原始目标文本，源文件移除后副本仍可独立读取",
		async (backupKind) => {
			const { request, directory, runtimeHomeDirectoryPath } = await createRuntimeStateBackupFixture("direct_child");
			const sourceDirectoryContainingRelativeSymbolicLinks =
				backupKind === "runtime_home_state_backup" ? runtimeHomeDirectoryPath : request.distributionDirectoryPath;
			const preservedDirectoryContainingRelativeSymbolicLinks = join(
				directory,
				backupKind === "runtime_home_state_backup" ? "preserved-runtime-state" : "preserved-previous-distribution",
			);
			const targetFilename = backupKind === "runtime_home_state_backup" ? "config.json" : "cli.js";
			const sourceTargetFile = join(sourceDirectoryContainingRelativeSymbolicLinks, targetFilename);
			if (backupKind === "runtime_home_state_backup") await writeFile(sourceTargetFile, "原始运行配置");
			const expectedContents = await readFile(sourceTargetFile, "utf8");
			await symlink(targetFilename, join(sourceDirectoryContainingRelativeSymbolicLinks, "relative-existing-link"));
			await symlink(
				"missing-content",
				join(sourceDirectoryContainingRelativeSymbolicLinks, "relative-missing-link"),
			);
			await backupLocalRedeploymentRuntimeState(request, directory);
			expect(await readlink(join(preservedDirectoryContainingRelativeSymbolicLinks, "relative-existing-link"))).toBe(
				targetFilename,
			);
			expect(await readlink(join(preservedDirectoryContainingRelativeSymbolicLinks, "relative-missing-link"))).toBe(
				"missing-content",
			);
			await unlink(sourceTargetFile);
			expect(
				await readFile(join(preservedDirectoryContainingRelativeSymbolicLinks, "relative-existing-link"), "utf8"),
			).toBe(expectedContents);
		},
	);
	it("只补失败项目，跨执行器重启复用成功原件；只使已变化项目失效", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(fixture.cleanup);
		const directory = join(fixture.fixtureRootDirectoryPath, "persistent-checks");
		const invocations: string[] = [];
		let failing = true;
		const check = (project: string, revision: string) =>
			reuseLocalRedeploymentCheck({
				directory,
				checkKey: project,
				inputFingerprint: revision,
				read: async () => {
					invocations.push(project);
					if (project === "second" && failing) throw new Error("API 暂时超时");
					return { value: { project }, evidenceSource: "consistent_workspace_snapshot" };
				},
				validate: (value): value is { project: string } =>
					!!value && typeof value === "object" && "project" in value && value.project === project,
			});
		await check("first", "revision-1");
		await expect(check("second", "revision-1")).rejects.toThrow("API 暂时超时");
		expect(
			(await readLocalRedeploymentMachineEvidenceRequests(directory)).map((request) => request.checkKey),
		).toEqual(["second"]);
		failing = false;
		await check("first", "revision-1");
		await check("second", "revision-1");
		await check("first", "revision-2");
		await check("second", "revision-1");
		expect(invocations).toEqual(["first", "second", "second", "first"]);
		expect(await readLocalRedeploymentMachineEvidenceRequests(directory)).toEqual([]);
	});
	it("保全 binary、staged、unstaged、untracked 与符号链接，不修改原工作树", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(fixture.cleanup);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "dirty-source" });
		await writeFile(join(repository.repositoryPath, "binary-file.bin"), Buffer.from([0, 1, 2]));
		await writeFile(join(repository.repositoryPath, "staged-file.txt"), "初始\n");
		repository.commitAllRepositoryFilesAtDate({
			message: "保全基线",
			authorAndCommitterIsoDate: "2026-11-13T00:00:00Z",
		});
		await writeFile(join(repository.repositoryPath, "staged-file.txt"), "已暂存\n");
		repository.runGit(["add", "staged-file.txt"]);
		await writeFile(join(repository.repositoryPath, "staged-file.txt"), "工作区另有内容\n");
		await writeFile(join(repository.repositoryPath, "binary-file.bin"), Buffer.from([0, 9, 255]));
		await writeFile(join(repository.repositoryPath, "untracked file.txt"), "尚未提交\n");
		await symlink("untracked file.txt", join(repository.repositoryPath, "untracked-link"));
		const before = repository.runGit(["status", "--porcelain=v1"]).stdout;
		const snapshot = await preserveLocalRedeploymentWorktree(
			repository.repositoryPath,
			join(fixture.fixtureRootDirectoryPath, "preserved-worktrees"),
			true,
		);
		expect(snapshot.files["untracked-link"]).toEqual({ symlinkTarget: "untracked file.txt" });
		expect(
			await readFile(join(snapshot.preservedDirectory ?? "", "preserved-working-files", "binary-file.bin")),
		).toEqual(Buffer.from([0, 9, 255]));
		const patch = JSON.parse(
			await readFile(join(snapshot.preservedDirectory ?? "", "index-vs-head.patch.base64.json"), "utf8"),
		);
		expect(Buffer.from(patch.content, "base64").toString()).toContain("已暂存");
		expect(repository.runGit(["status", "--porcelain=v1"]).stdout).toBe(before);
		await mkdir(join(fixture.fixtureRootDirectoryPath, "kept-evidence"));
	});
	it("工作树非首次保全遇到并发改写不毒化目标目录，恢复原内容后重试成功且拒绝损坏的半成品目录", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(fixture.cleanup);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "worktree-concurrent-retry" });
		await writeFile(join(repository.repositoryPath, "tracked.txt"), "base\n");
		repository.commitAllRepositoryFilesAtDate({
			message: "基线",
			authorAndCommitterIsoDate: "2026-12-07T00:00:00Z",
		});
		const untrackedPath = join(repository.repositoryPath, "draft.txt");
		await writeFile(untrackedPath, "state-A\n");
		const outDir = join(fixture.fixtureRootDirectoryPath, "preserved-worktrees");
		const first = await preserveLocalRedeploymentWorktree(repository.repositoryPath, outDir, true);
		expect(first.preservedDirectory).toBeTruthy();

		// 改为 state-B；由于 git status/diff 与文件清单和 state-A 完全一致，命中缓存预检后走非首次分支。
		// 在第二次读取（复制阶段）期间改为 state-C，应报 SOURCE_CONTENT_CHANGED_DURING_CAPTURE 且绝不污染 state-B 目标目录。
		await writeFile(untrackedPath, "state-B\n");
		const originalOpen = vi.mocked(filesystem.open).getMockImplementation();
		if (!originalOpen) throw new Error("缺少真实 open");
		onTestFinished(() => {
			vi.mocked(filesystem.open).mockImplementation(originalOpen);
		});
		let openCountForDraft = 0;
		vi.mocked(filesystem.open).mockImplementation(async (path, ...args) => {
			if (String(path) === untrackedPath) {
				openCountForDraft++;
				if (openCountForDraft === 2) {
					await writeFile(untrackedPath, "state-C\n");
				}
			}
			return originalOpen(path, ...args);
		});
		await expect(preserveLocalRedeploymentWorktree(repository.repositoryPath, outDir, true)).rejects.toMatchObject({
			code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
			path: untrackedPath,
		});
		vi.mocked(filesystem.open).mockImplementation(originalOpen);

		// 恢复为 state-B 后重试应顺利保全，证明上次并发失败未毒化目标目录
		await writeFile(untrackedPath, "state-B\n");
		const retried = await preserveLocalRedeploymentWorktree(repository.repositoryPath, outDir, true);
		expect(retried.preservedDirectory).toBeTruthy();
		expect(
			await readFile(join(retried.preservedDirectory ?? "", "preserved-working-files", "draft.txt"), "utf8"),
		).toBe("state-B\n");

		// 删除回执并篡改半成品目标目录中的原件：单遍 staging 遇到已有目录时必须核验并拒绝覆盖/虚报通过
		await unlink(join(retried.preservedDirectory ?? "", "worktree-content-snapshot.json"));
		await writeFile(join(retried.preservedDirectory ?? "", "preserved-working-files", "draft.txt"), "corrupted\n");
		await expect(preserveLocalRedeploymentWorktree(repository.repositoryPath, outDir, true)).rejects.toThrow(
			"未完成的保全原件摘要不一致，禁止覆盖",
		);
	});

	async function createWorktreeWithMissingGitParent() {
		const fixture = createIsolatedGitTestWorkspaceFixture();

		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "original-parent" });
		await writeFile(join(repository.repositoryPath, "tracked.txt"), "源文件");
		repository.commitAllRepositoryFilesAtDate({
			message: "保全基线",
			authorAndCommitterIsoDate: "2026-11-13T00:00:00Z",
		});
		const worktree = repository.createLinkedWorktree({
			worktreeDirectoryName: "bound-worktree",
			branchName: "bound-worktree",
		});
		const { worktreePath } = worktree;
		await writeFile(join(worktreePath, "tracked.txt"), "修改的工作文件");
		await writeFile(join(worktreePath, "untracked.bin"), Buffer.from([0, 17, 233]));
		await symlink("untracked.bin", join(worktreePath, "local-link"));
		const originalGitPointer = await readFile(join(worktreePath, ".git"));
		expect(await readMissingWorktreeGitParent(worktreePath, repository.repositoryPath)).toBeNull();
		const displacedParent = join(fixture.fixtureRootDirectoryPath, "unavailable-parent-copy");
		onTestFinished(async () => {
			if (await filesystem.lstat(displacedParent).catch(() => null))
				await filesystem.rename(displacedParent, repository.repositoryPath);
			fixture.cleanup();
		});
		await filesystem.rename(repository.repositoryPath, displacedParent);
		return {
			worktreePath,
			repoPath: repository.repositoryPath,
			originalGitPointer,
			target: join(fixture.fixtureRootDirectoryPath, "preservation-evidence"),
		};
	}

	it("父仓消失时按普通文件保全真实 linked worktree，并以同一指纹复核原内容", async () => {
		const { worktreePath, repoPath, originalGitPointer, target } = await createWorktreeWithMissingGitParent();
		const allow = async () => undefined;
		const before = await preserveWorktreeWithMissingGitParent(worktreePath, repoPath, target, true, () => {}, allow);
		const after = await preserveWorktreeWithMissingGitParent(worktreePath, repoPath, target, false, () => {}, allow);
		expect(before.sourceFingerprint).toEqual(after.sourceFingerprint);
		expect(before.missingGitParent).toEqual(after.missingGitParent);
		const copy = before.preservedDirectory ?? "";
		expect(await readFile(join(copy, ".git"))).toEqual(originalGitPointer);
		expect(await readFile(join(worktreePath, ".git"))).toEqual(originalGitPointer);
		expect(await readFile(join(copy, "untracked.bin"))).toEqual(Buffer.from([0, 17, 233]));
		expect(await readlink(join(copy, "local-link"))).toBe("untracked.bin");
		await verifyPreservedMissingGitParentWorktreeCopy(target, before, () => {});
		await writeFile(join(copy, "tracked.txt"), "副本损坏");
		await expect(verifyPreservedMissingGitParentWorktreeCopy(target, before, () => {})).rejects.toThrow(
			"备份身份或内容",
		);
	});

	it("失联工作树拒绝无法无损保全的链接目标，也拒绝被非法字节替换的同名副本", async () => {
		const { worktreePath, repoPath, target } = await createWorktreeWithMissingGitParent();
		const capture = () =>
			preserveWorktreeWithMissingGitParent(
				worktreePath,
				repoPath,
				target,
				true,
				() => {},
				async () => {},
			);
		const raw = Buffer.from([0x61, 0x80]);
		const link = join(worktreePath, "raw-link");
		await symlink(raw.toString("utf8"), link);
		const snapshot = await capture();
		if (!snapshot.preservedDirectory) throw new Error("未生成工作树副本");
		const copyLink = join(snapshot.preservedDirectory, "raw-link");
		await unlink(copyLink);
		await symlink(raw, copyLink);
		await expect(verifyPreservedMissingGitParentWorktreeCopy(target, snapshot, () => {})).rejects.toThrow(
			"符号链接目标",
		);
		await unlink(link);
		await symlink(raw, link);
		await expect(capture()).rejects.toThrow("符号链接目标");
	});

	it("失联工作树在扫描或复制时子项消失，等待整棵源树稳定，不要求同名临时文件重现", async () => {
		const { worktreePath, repoPath, target } = await createWorktreeWithMissingGitParent();
		const capture = () =>
			preserveWorktreeWithMissingGitParent(
				worktreePath,
				repoPath,
				target,
				true,
				() => {},
				async () => {},
			);
		const temporary = join(worktreePath, ".editor-backup");
		const realOpen = vi.mocked(filesystem.open).getMockImplementation();
		if (!realOpen) throw new Error("缺少真实文件打开函数");
		onTestFinished(() => {
			vi.mocked(filesystem.open).mockImplementation(realOpen);
		});
		await mkdir(target);
		const expectContention = async () => {
			const error = await capture().then(
				() => null,
				(cause: unknown) => cause,
			);
			expect(error).toMatchObject({ cause: { code: "ENOENT", path: temporary } });
			const failure = await classifyLocalRedeploymentStageFailure(target, error, "state_preservation");
			expect(failure.classification).toBe("verification_evidence_pending");
			expect(readBoundMissingGitParentWorktreeVerificationCheck(failure.logicalResource)).toEqual([
				"bound_missing_git_parent_worktree_source_stability",
				worktreePath,
				repoPath,
			]);
		};
		await writeFile(temporary, "扫描期间消失");
		vi.mocked(filesystem.open).mockImplementation(async (path, ...args) => {
			if (path === temporary) await unlink(temporary);
			return realOpen(path, ...args);
		});
		await expectContention();
		vi.mocked(filesystem.open).mockImplementation(realOpen);
		await writeFile(temporary, "复制期间消失");
		vi.mocked(filesystem.cp).mockImplementationOnce(async () => {
			await unlink(temporary);
			await filesystem.copyFile(temporary, join(target, "copy"));
		});
		await expectContention();
		const stable = await capture();
		await verifyPreservedMissingGitParentWorktreeCopy(target, stable, () => {});

		for (const path of [worktreePath, join(worktreePath, ".git"), join(target, "missing")]) {
			const missing = Object.assign(new Error("缺失路径"), { code: "ENOENT", path });
			vi.mocked(filesystem.cp).mockRejectedValueOnce(missing);
			await expect(capture()).rejects.toBe(missing);
		}
		const missingDestination = Object.assign(new Error("目标父目录消失"), {
			code: "ENOENT",
			path: join(worktreePath, "tracked.txt"),
			dest: join(target, "missing", "copy"),
		});
		vi.mocked(filesystem.cp).mockRejectedValueOnce(missingDestination);
		await expect(capture()).rejects.toBe(missingDestination);
	});

	it("缺失父仓的绑定工作树有活动写入证据或源实体变化时保全失败", async () => {
		const { worktreePath, repoPath, target } = await createWorktreeWithMissingGitParent();
		const runtimeIdentity = { runtimeHomeDirectoryPath: target, runtimePort: 39884 };
		const binding = { repoPath, workspaceId: "bound-workspace", recordedProcessIds: [] };
		const diagnostics = {
			runtimeIdentity,
			runtimeProcessId: process.pid,
			runtimeProcessStatus: "running",
			runtimeProcessStartTimeText: "隔离诊断进程代际",
			configurationReadError: null,
			generations: [],
			runtimePtySessions: [],
			nonPtyAgentSessionsPreventingContinuity: [],
			pendingHostedSessionSpawnOwnership: [],
		};
		for (const evidence of [
			{ runtimePtySessions: [{ workspaceId: binding.workspaceId }] },
			{
				generations: [
					{
						readiness: "ready",
						hostStatus: { hostedSessions: [{ workspaceId: binding.workspaceId, exited: false }] },
					},
				],
			},
			{ generations: [{ readiness: "unknown", hostStatus: null }] },
		]) {
			const error = await assertNoBoundMissingGitParentWorktreeWriter(
				worktreePath,
				binding,
				runtimeIdentity,
				async () => ({ ...diagnostics, ...evidence }),
			).then(
				() => null,
				(error: Error & { verificationCheckKey?: string }) => error,
			);
			expect(error?.message).toContain("仍有会话");
			expect(readBoundMissingGitParentWorktreeVerificationCheck(error?.verificationCheckKey ?? "")).toEqual([
				"bound_missing_git_parent_worktree_writer",
				worktreePath,
				repoPath,
			]);
		}
		await expect(
			assertNoBoundMissingGitParentWorktreeWriter(worktreePath, binding, runtimeIdentity, async () => {
				throw new Error("隔离运行时未监听");
			}),
		).rejects.toMatchObject({ verificationCheckKey: expect.any(String) });
		const realCopy = vi.mocked(filesystem.cp).getMockImplementation();
		if (!realCopy) throw new Error("缺少真实文件复制函数");
		onTestFinished(() => {
			vi.mocked(filesystem.cp).mockImplementation(realCopy);
		});
		vi.mocked(filesystem.cp).mockImplementationOnce(async (...arguments_) => {
			await realCopy(...arguments_);
			const path = join(worktreePath, "tracked.txt");
			await unlink(path);
			await writeFile(path, "修改的工作文件");
		});
		await expect(
			preserveWorktreeWithMissingGitParent(
				worktreePath,
				repoPath,
				target,
				true,
				() => {},
				async () => {},
			),
		).rejects.toMatchObject({
			message: expect.stringContaining("在保全期间变化"),
			verificationCheckKey: JSON.stringify([
				"bound_missing_git_parent_worktree_source_stability",
				worktreePath,
				repoPath,
			]),
		});
		vi.mocked(filesystem.cp).mockImplementationOnce(async (...arguments_) => {
			await writeFile(join(worktreePath, "tracked.txt"), "复制前一次并发改写");
			await realCopy(...arguments_);
		});
		await expect(
			preserveWorktreeWithMissingGitParent(
				worktreePath,
				repoPath,
				target,
				true,
				() => {},
				async () => {},
			),
		).rejects.toMatchObject({
			verificationCheckKey: JSON.stringify([
				"bound_missing_git_parent_worktree_source_stability",
				worktreePath,
				repoPath,
			]),
		});
		const retry = await preserveWorktreeWithMissingGitParent(
			worktreePath,
			repoPath,
			target,
			false,
			() => {},
			async () => {},
		);
		expect(retry.sourceFingerprint.files).toBeGreaterThan(1);
	});

	it("文件缺证记录可跨重启观察；仅修改 mtime 不重置语义预算", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(fixture.cleanup);
		const directory = join(fixture.fixtureRootDirectoryPath, "machine-recovery");
		const path = join(fixture.fixtureRootDirectoryPath, "expected-state.json");
		await recordLocalRedeploymentFilesystemEvidenceRequest(
			directory,
			Object.assign(new Error("缺件"), { path, code: "ENOENT" }),
			"state_preservation",
		);
		expect(await observeLocalRedeploymentFilesystemEvidence(path)).toEqual({ kind: "unavailable", code: "ENOENT" });
		await writeFile(path, "真实状态");
		const recovered = await observeLocalRedeploymentFilesystemEvidence(path);
		await utimes(path, new Date(), new Date(Date.now() + 60_000));
		expect(await observeLocalRedeploymentFilesystemEvidence(path)).toEqual(recovered);
		expect((await readLocalRedeploymentMachineEvidenceRequests(directory))[0].stage).toBe("state_preservation");
		await clearLocalRedeploymentFilesystemEvidenceRequests(directory, "state_preservation");
		expect(await readLocalRedeploymentMachineEvidenceRequests(directory)).toEqual([]);
	});
});
