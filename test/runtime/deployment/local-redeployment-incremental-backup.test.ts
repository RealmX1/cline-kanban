import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createLocalDeploymentExecutionCommandLineProgram } from "../../../src/deployment/local-deployment-execution-command-line";
import { verifyLocalRedeploymentRuntimeStateBackup } from "../../../src/deployment/local-redeployment-backup-verification";
import {
	cloneVerifiedPreservedFile,
	computeDirectoryFingerprintFromFileManifest,
	copyAndHashOrdinaryFileSinglePass,
	DEFAULT_PRESERVED_VERIFICATION_TTL_MS,
	readTargetVerifiedBackupBaseline,
	TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME,
	writeTargetVerifiedBackupBaseline,
} from "../../../src/deployment/local-redeployment-incremental-backup";
import {
	type FrozenLocalRedeploymentRequest,
	type LocalRedeploymentRequest,
	localRedeploymentSha256,
	writeLocalRedeploymentJson,
} from "../../../src/deployment/local-redeployment-preparation";
import { readVerifiedPredecessorBackupDirectories } from "../../../src/deployment/local-redeployment-standard-execution";
import {
	backupLocalRedeploymentRuntimeState,
	preserveLocalRedeploymentWorktree,
} from "../../../src/deployment/local-redeployment-state-preservation";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	resolveTestPtyLifetimeRecordsDirectory,
	TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE,
} from "../../utilities/isolated-test-owned-pty-host-lifetime";

vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须通过 guarded runner 提供独占测试目录。");
	return { ...actual, lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(guardedTestDirectory) };
});

interface BackupReceiptJson {
	backupRoot: string;
	measurements: {
		hashedBytes: number;
		hashedSourceBytes: number;
		hashedPreservedBytes: number;
		copiedBytes: number;
		copiedFileCount: number;
		reusedCheckpointCount: number;
		reusedBytes: number;
		reusedFileCount: number;
		reusedFileBytes: number;
		clonedFileCount: number;
		clonedFileBytes: number;
		fallbackCopiedUnchangedFileCount: number;
		fallbackCopiedUnchangedBytes: number;
		metadataOnlyVerifiedFileCount: number;
		repairedCorruptFileCount: number;
		totalElapsedMs: number;
	};
	largestEntries: Array<{
		entryName: string;
		preservedBytes: number;
		preservedFileCount: number;
		reusedFromPredecessor: boolean;
	}>;
	referencedBackupOwnerDirectories: string[];
	currentEntryBackups: Array<{
		entryName: string;
		source: string;
		destination: string;
		preservedBytes: number;
		preservedFileCount: number;
	}>;
	preservedInPlaceOrTransientEndpoints: string[];
}

describe("本机部署备份源头隔离、文件级增量快照、跨部署基线与恢复演练", () => {
	async function createIncrementalFixture() {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(fixture.cleanup);
		const root = await realpath(fixture.fixtureRootDirectoryPath);
		const runtimeHomeDirectoryPath = join(root, "runtime-home");
		const executionsRoot = join(root, "executions");
		const distributionDirectoryPath = join(root, "distribution");
		await mkdir(runtimeHomeDirectoryPath, { recursive: true });
		await mkdir(executionsRoot, { recursive: true });
		await mkdir(distributionDirectoryPath, { recursive: true });
		await writeFile(join(distributionDirectoryPath, "cli.js"), "#!/usr/bin/env node\n");

		function buildRequest(
			executionId: string,
			overrides: Partial<LocalRedeploymentRequest> = {},
		): LocalRedeploymentRequest {
			return {
				schemaVersion: 1,
				executionId,
				workspaceId: "ws-1",
				taskId: `task-${executionId.slice(0, 8)}`,
				originatingTaskWorktreePath: root,
				sourceCheckoutPath: root,
				candidateSourceCommit: "a".repeat(40),
				deploymentNodeBinaryPath: process.execPath,
				distributionDirectoryPath,
				runtimeIdentity: {
					runtimeHomeDirectoryPath,
					runtimeHost: "127.0.0.1",
					runtimePort: 39885,
				},
				serviceLaunch: { command: [process.execPath, join(distributionDirectoryPath, "cli.js")] },
				authorization: { sourceReference: "test:incremental-backup", userRequestQuote: "隔离增量备份验证" },
				...overrides,
			};
		}

		async function createExecutionDir(name: string): Promise<string> {
			const dir = join(executionsRoot, name);
			await mkdir(dir, { recursive: true });
			return dir;
		}

		return {
			fixture,
			root,
			runtimeHomeDirectoryPath,
			executionsRoot,
			distributionDirectoryPath,
			buildRequest,
			createExecutionDir,
		};
	}

	async function readBackupReceipt(executionDirectory: string): Promise<BackupReceiptJson> {
		return JSON.parse(await readFile(join(executionDirectory, "runtime-state-backup-receipt.json"), "utf8"));
	}

	function createSeededSqliteDatabase(path: string, rowCount: number): Database.Database {
		const database = new Database(path);
		onTestFinished(() => {
			if (database.open) database.close();
		});
		database.pragma("journal_mode = WAL");
		database.exec("CREATE TABLE records(id INTEGER PRIMARY KEY, payload TEXT)");
		const insert = database.prepare("INSERT INTO records(payload) VALUES(?)");
		const chunk = "x".repeat(1024);
		const insertAll = database.transaction(() => {
			for (let i = 0; i < rowCount; i++) insert.run(`${i}:${chunk}`);
		});
		insertAll();
		return database;
	}

	it("支柱一：测试 PTY 寿命记录默认迁出生产 runtimeHome，新增原地保留项与 Codex 日志跳过生效且输出 largestEntries", async () => {
		const previousEnv = process.env[TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE];
		delete process.env[TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE];
		try {
			const defaultRecordsDir = resolveTestPtyLifetimeRecordsDirectory();
			expect(defaultRecordsDir).toBe(
				join(homedir(), ".cline", "kanban-test-ephemeral", "isolated-test-pty-lifetime-records"),
			);
			expect(defaultRecordsDir.startsWith(`${join(homedir(), ".cline", "kanban")}/`)).toBe(false);
		} finally {
			if (previousEnv !== undefined) {
				process.env[TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE] = previousEnv;
			}
		}

		const { runtimeHomeDirectoryPath, buildRequest, createExecutionDir } = await createIncrementalFixture();
		const preservedInPlaceDirectories = [
			"native-agent-fork-prompt-cache-measurements",
			"isolated-test-pty-lifetime-records",
			"task-closure-volume-write-locks",
			"task-lifecycle-operation-locks",
			"runtime-process-instance-heartbeats",
			"darwin-owned-process-native-probes",
			"diagnostic-event-journals",
			"runtime-process-logs",
			"task-session-start-diagnostics",
			"task-incident-event-archive",
		];
		for (const dirName of preservedInPlaceDirectories) {
			const fullDir = join(runtimeHomeDirectoryPath, dirName);
			await mkdir(fullDir, { recursive: true });
			await writeFile(join(fullDir, "ephemeral.log"), "无需备份的瞬态或观测数据".repeat(50));
		}

		const codexHome = join(runtimeHomeDirectoryPath, "codex-conversation-storage-home");
		await mkdir(join(codexHome, "sessions"), { recursive: true });
		await writeFile(join(codexHome, "sessions", "session-1.jsonl"), '{"type":"message"}\n');
		await writeFile(join(codexHome, "models_cache.json"), '{"models":[]}');
		createSeededSqliteDatabase(join(codexHome, "logs_2.sqlite"), 10);
		createSeededSqliteDatabase(join(codexHome, "state_5.sqlite"), 2);
		createSeededSqliteDatabase(join(codexHome, "thread_history_1.sqlite"), 4);

		await writeFile(join(runtimeHomeDirectoryPath, "large-asset.bin"), Buffer.alloc(300 * 1024, 0x41));
		await writeFile(join(runtimeHomeDirectoryPath, "config.json"), '{"ok":true}');

		const execDir = await createExecutionDir("exec-p1");
		await backupLocalRedeploymentRuntimeState(buildRequest("11111111-1111-4111-8111-111111111111"), execDir);
		const receipt = await readBackupReceipt(execDir);

		for (const dirName of preservedInPlaceDirectories) {
			const originalPath = join(runtimeHomeDirectoryPath, dirName);
			expect(receipt.preservedInPlaceOrTransientEndpoints).toContain(originalPath);
			await expect(lstat(join(execDir, "preserved-runtime-state", dirName))).rejects.toMatchObject({
				code: "ENOENT",
			});
			expect(await readFile(join(originalPath, "ephemeral.log"), "utf8")).toContain("无需备份");
		}

		const preservedCodexHome = join(execDir, "preserved-runtime-state", "codex-conversation-storage-home");
		await expect(lstat(join(preservedCodexHome, "logs_2.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(lstat(join(preservedCodexHome, "models_cache.json"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(preservedCodexHome, "sessions", "session-1.jsonl"), "utf8")).toBe(
			'{"type":"message"}\n',
		);
		for (const coreDb of ["state_5.sqlite", "thread_history_1.sqlite"]) {
			const db = new Database(join(preservedCodexHome, coreDb), { readonly: true, fileMustExist: true });
			try {
				expect(db.pragma("quick_check", { simple: true })).toBe("ok");
			} finally {
				db.close();
			}
		}

		expect(receipt.largestEntries.length).toBeGreaterThanOrEqual(3);
		expect(receipt.largestEntries[0]?.entryName).toBe("large-asset.bin");
		expect(receipt.largestEntries[0]?.preservedBytes).toBe(300 * 1024);
	});

	it("支柱二情形 1 & 3（冷备读放大 + 状态未变 0 拷贝/冷文件 0 重读 + racy 窗口 + 7 天 TTL 重验）", async () => {
		const { runtimeHomeDirectoryPath, buildRequest, createExecutionDir } = await createIncrementalFixture();
		const bigA = Buffer.alloc(512 * 1024, 0x61);
		const bigB = Buffer.alloc(256 * 1024, 0x62);
		await mkdir(join(runtimeHomeDirectoryPath, "artifacts"), { recursive: true });
		await writeFile(join(runtimeHomeDirectoryPath, "artifacts", "a.bin"), bigA);
		await writeFile(join(runtimeHomeDirectoryPath, "artifacts", "b.bin"), bigB);
		await writeFile(join(runtimeHomeDirectoryPath, "config.json"), '{"small":true}');
		const sqliteDb = createSeededSqliteDatabase(join(runtimeHomeDirectoryPath, "large-store.sqlite"), 150);
		sqliteDb.pragma("wal_checkpoint(TRUNCATE)");
		sqliteDb.close();

		const creationEpochMs = Date.now();
		const exec1 = await createExecutionDir("exec-cold");
		await backupLocalRedeploymentRuntimeState(buildRequest("22222222-2222-4222-8222-222222222222"), exec1, [], {
			nowEpochMs: () => creationEpochMs + 5_000,
		});
		const coldReceipt = await readBackupReceipt(exec1);
		expect(coldReceipt.measurements.copiedBytes).toBeGreaterThan(800 * 1024);
		// 情形 3：首次冷备读放大 <= 1.2x
		expect(coldReceipt.measurements.hashedBytes / coldReceipt.measurements.copiedBytes).toBeLessThanOrEqual(1.2);

		// 情形 1：状态未变且超过 racy 窗口，未变大文件 0 拷贝、0 字节重读
		const exec2 = await createExecutionDir("exec-unchanged");
		await backupLocalRedeploymentRuntimeState(buildRequest("33333333-3333-4333-8333-333333333333"), exec2, [exec1], {
			nowEpochMs: () => creationEpochMs + 10_000,
		});
		const unchangedReceipt = await readBackupReceipt(exec2);
		expect(unchangedReceipt.measurements.copiedBytes).toBe(0);
		expect(unchangedReceipt.measurements.copiedFileCount).toBe(0);
		expect(unchangedReceipt.measurements.reusedCheckpointCount).toBe(3);
		expect(unchangedReceipt.measurements.hashedBytes).toBeLessThan(1024);
		expect(unchangedReceipt.measurements.metadataOnlyVerifiedFileCount).toBeGreaterThanOrEqual(3);
		expect(unchangedReceipt.referencedBackupOwnerDirectories).toEqual([exec1]);

		// 超过 7 天复验 TTL：触发旧副本内容重验并刷新 verifiedAtEpochMs
		const exec3 = await createExecutionDir("exec-ttl-expired");
		await backupLocalRedeploymentRuntimeState(
			buildRequest("44444444-4444-4444-8444-444444444444"),
			exec3,
			[exec2, exec1],
			{ nowEpochMs: () => creationEpochMs + DEFAULT_PRESERVED_VERIFICATION_TTL_MS + 60_000 },
		);
		const ttlReceipt = await readBackupReceipt(exec3);
		expect(ttlReceipt.measurements.copiedBytes).toBe(0);
		expect(ttlReceipt.measurements.reusedCheckpointCount).toBe(3);
		expect(ttlReceipt.measurements.hashedPreservedBytes).toBeGreaterThan(800 * 1024);

		// 2 秒 racy 窗口内的捕获：下次必须重新哈希源端（不跳过），确认稳定后刷新 capturedAtEpochMs，第三轮免重读
		const execRacy1 = await createExecutionDir("exec-racy-1");
		const execRacy2 = await createExecutionDir("exec-racy-2");
		const execRacy3 = await createExecutionDir("exec-racy-3");
		await backupLocalRedeploymentRuntimeState(buildRequest("44444444-4444-4444-8444-444444444445"), execRacy1, [], {
			nowEpochMs: () => creationEpochMs + 200,
		});
		await backupLocalRedeploymentRuntimeState(
			buildRequest("44444444-4444-4444-8444-444444444446"),
			execRacy2,
			[execRacy1],
			{ nowEpochMs: () => creationEpochMs + 5_000 },
		);
		const racyReceipt = await readBackupReceipt(execRacy2);
		// 普通大文件（artifacts）与小配置（config.json）经源端重算摘要确认未变后 0 拷贝复用并刷新 capturedAtEpochMs；
		// 无 sourceSha256 的大 SQLite 在 racy 窗口内保守重采一次以保证一致性，随后在第三轮全部 0 拷贝免重读。
		expect(racyReceipt.measurements.reusedCheckpointCount).toBe(2);
		expect(racyReceipt.measurements.hashedSourceBytes).toBeGreaterThanOrEqual(bigA.length + bigB.length);
		await backupLocalRedeploymentRuntimeState(
			buildRequest("44444444-4444-4444-8444-444444444447"),
			execRacy3,
			[execRacy2, execRacy1],
			{ nowEpochMs: () => creationEpochMs + 10_000 },
		);
		const postRacyReceipt = await readBackupReceipt(execRacy3);
		expect(postRacyReceipt.measurements.copiedBytes).toBe(0);
		expect(postRacyReceipt.measurements.reusedCheckpointCount).toBe(3);
		expect(postRacyReceipt.measurements.hashedBytes).toBeLessThan(1024);
	});

	it("支柱二情形 2 & 3（目录内小改动仅拷 Δ + CoW 独立 inode + 单文件损坏自愈且不覆盖历史原件）", async () => {
		const { runtimeHomeDirectoryPath, buildRequest, createExecutionDir } = await createIncrementalFixture();
		const dir = join(runtimeHomeDirectoryPath, "workspace-assets");
		await mkdir(dir, { recursive: true });
		const bigOne = join(dir, "big-one.bin");
		const bigTwo = join(dir, "big-two.bin");
		const smallMeta = join(dir, "meta.json");
		await writeFile(bigOne, Buffer.alloc(512 * 1024, 0x31));
		await writeFile(bigTwo, Buffer.alloc(256 * 1024, 0x32));
		await writeFile(smallMeta, '{"version":1}');

		const baseTime = Date.now();
		const exec1 = await createExecutionDir("exec-delta-1");
		await backupLocalRedeploymentRuntimeState(buildRequest("55555555-5555-4555-8555-555555555551"), exec1, [], {
			nowEpochMs: () => baseTime + 5_000,
		});

		// 仅改动 13 字节小文件：2 个大文件通过 CoW 克隆，仅复制 Δ
		await writeFile(smallMeta, '{"version":2}');
		const exec2 = await createExecutionDir("exec-delta-2");
		await backupLocalRedeploymentRuntimeState(buildRequest("55555555-5555-4555-8555-555555555552"), exec2, [exec1], {
			nowEpochMs: () => baseTime + 10_000,
		});
		const deltaReceipt = await readBackupReceipt(exec2);
		expect(deltaReceipt.measurements.hashedBytes).toBeLessThan(1024);
		if (deltaReceipt.measurements.clonedFileCount > 0) {
			expect(deltaReceipt.measurements.copiedBytes).toBe(Buffer.byteLength('{"version":2}'));
			expect(deltaReceipt.measurements.copiedFileCount).toBe(1);
			expect(deltaReceipt.measurements.clonedFileCount).toBe(2);
			expect(deltaReceipt.measurements.clonedFileBytes).toBe(768 * 1024);
		} else {
			expect(deltaReceipt.measurements.fallbackCopiedUnchangedFileCount).toBe(2);
			expect(deltaReceipt.measurements.fallbackCopiedUnchangedBytes).toBe(768 * 1024);
			expect(deltaReceipt.measurements.copiedBytes).toBe(768 * 1024 + Buffer.byteLength('{"version":2}'));
		}

		// 验证 CoW 克隆拥有独立 inode，修改新副本不会污染旧历史副本
		const exec1BigOne = join(exec1, "preserved-runtime-state", "workspace-assets", "big-one.bin");
		const exec2BigOne = join(exec2, "preserved-runtime-state", "workspace-assets", "big-one.bin");
		const stat1 = await lstat(exec1BigOne, { bigint: true });
		const stat2 = await lstat(exec2BigOne, { bigint: true });
		expect(stat2.ino).not.toBe(stat1.ino);

		// 情形 3：人为破坏 exec2 中的单个副本文件 big-two.bin（保持原长度，改 1 字节）
		const exec2BigTwo = join(exec2, "preserved-runtime-state", "workspace-assets", "big-two.bin");
		const corruptedBytes = Buffer.alloc(256 * 1024, 0x32);
		corruptedBytes[0] = 0xff;
		await writeFile(exec2BigTwo, corruptedBytes);

		const exec3 = await createExecutionDir("exec-repair-3");
		await backupLocalRedeploymentRuntimeState(buildRequest("55555555-5555-4555-8555-555555555553"), exec3, [exec2], {
			nowEpochMs: () => baseTime + 20_000,
		});
		const repairReceipt = await readBackupReceipt(exec3);
		expect(repairReceipt.measurements.repairedCorruptFileCount).toBe(1);
		if (repairReceipt.measurements.clonedFileCount > 0) {
			expect(repairReceipt.measurements.clonedFileCount).toBe(1);
			expect(repairReceipt.measurements.clonedFileBytes).toBe(512 * 1024);
			expect(repairReceipt.measurements.copiedBytes).toBe(256 * 1024 + Buffer.byteLength('{"version":2}'));
		}
		// 历史损坏原件不被覆盖，新副本恢复完好
		expect((await readFile(exec2BigTwo))[0]).toBe(0xff);
		expect((await readFile(join(exec3, "preserved-runtime-state", "workspace-assets", "big-two.bin")))[0]).toBe(0x32);
	});

	it("支柱二情形 2：活动目录前次捕获发生并发变化（sourceFingerprint=null）时，下次仍按文件级清单 CoW 复用未变兄弟文件", async () => {
		const { runtimeHomeDirectoryPath, buildRequest, createExecutionDir } = await createIncrementalFixture();
		const liveDir = join(runtimeHomeDirectoryPath, "live-sessions");
		await mkdir(liveDir, { recursive: true });
		const coldSibling = join(liveDir, "a-cold-history.jsonl");
		const hotSibling = join(liveDir, "z-hot-turn.jsonl");
		await writeFile(coldSibling, Buffer.alloc(400 * 1024, 0x63));
		await writeFile(hotSibling, '{"turn":1}\n');

		const baseTime = Date.now();
		const exec1 = await createExecutionDir("exec-live-1");
		await backupLocalRedeploymentRuntimeState(buildRequest("66666666-6666-4666-8666-666666666661"), exec1, [], {
			nowEpochMs: () => baseTime + 5_000,
		});
		// 模拟上次捕获曾观察到并发变化（checkpoint.sourceFingerprint === null，但保留 fileManifest）
		const checkpointPath = join(
			exec1,
			"runtime-backup-checkpoints",
			`${localRedeploymentSha256("live-sessions")}.json`,
		);
		const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
		checkpoint.sourceFingerprint = null;
		checkpoint.concurrentSourceChangesObserved = true;
		await writeFile(checkpointPath, JSON.stringify(checkpoint, null, 2));

		await writeFile(hotSibling, '{"turn":2,"extra":"updated"}\n');
		const exec2 = await createExecutionDir("exec-live-2");
		await backupLocalRedeploymentRuntimeState(buildRequest("66666666-6666-4666-8666-666666666662"), exec2, [exec1], {
			nowEpochMs: () => baseTime + 10_000,
		});
		const nextReceipt = await readBackupReceipt(exec2);
		expect(nextReceipt.measurements.hashedBytes).toBeLessThan(1024);
		if (nextReceipt.measurements.clonedFileCount > 0) {
			expect(nextReceipt.measurements.clonedFileCount).toBe(1);
			expect(nextReceipt.measurements.clonedFileBytes).toBe(400 * 1024);
			expect(nextReceipt.measurements.copiedBytes).toBe(Buffer.byteLength('{"turn":2,"extra":"updated"}\n'));
		} else {
			expect(nextReceipt.measurements.fallbackCopiedUnchangedFileCount).toBe(1);
			expect(nextReceipt.measurements.fallbackCopiedUnchangedBytes).toBe(400 * 1024);
		}
	});

	it("支柱二：跨日常部署目标基线自动发现、传递链核验及跨目标/未终结/越界拒绝", async () => {
		const { root, runtimeHomeDirectoryPath, buildRequest, createExecutionDir } = await createIncrementalFixture();
		await writeFile(join(runtimeHomeDirectoryPath, "large.bin"), Buffer.alloc(200 * 1024, 0x77));

		async function writeVerifiedExecutionArtifacts(
			execDir: string,
			request: LocalRedeploymentRequest,
			options: { terminated: boolean },
		): Promise<FrozenLocalRedeploymentRequest> {
			const requestSha256 = localRedeploymentSha256(JSON.stringify(request));
			const executorPath = join(execDir, "frozen-local-redeployment-executor.mjs");
			const executorBytes = Buffer.from("// frozen executor fixture\n", "utf8");
			await writeFile(executorPath, executorBytes);
			const frozen: FrozenLocalRedeploymentRequest = {
				request,
				requestSha256,
				executorSha256: localRedeploymentSha256(executorBytes),
				npmCliEntrypointPath: process.execPath,
				serviceExecutableSha256: "e".repeat(64),
				owner: null,
			};
			await writeLocalRedeploymentJson(join(execDir, "frozen-redeployment-request.json"), frozen);
			const stageCommand = [process.execPath, executorPath, "redeployment-stage", "--stage", "state_preservation"];
			const commandOutputDirectory = join(execDir, "stage-command-originals", "state_preservation", "attempt-1");
			await mkdir(commandOutputDirectory, { recursive: true });
			await writeLocalRedeploymentJson(join(execDir, "local-deployment-execution.json"), {
				schemaVersion: 1,
				createdAtEpochMs: 1,
				finishedOutcome: null,
				retrospective: {
					status: "not_requested",
					analysisFingerprint: null,
					independentFindingsFilePath: null,
				},
				manifest: {
					schemaVersion: 2,
					executionId: request.executionId,
					redeploymentRequestSha256: requestSha256,
					workspaceId: request.workspaceId,
					taskId: request.taskId,
					originatingTaskWorktreePath: request.originatingTaskWorktreePath,
					sourceCheckoutPath: join(execDir, "candidate-source-checkout"),
					candidateSourceCommit: request.candidateSourceCommit,
					previousDeployedSourceCommit: null,
					candidateDistributionDirectoryPath: request.distributionDirectoryPath,
					candidateDistributionSha256: "c".repeat(64),
					distributionDirectoryPath: request.distributionDirectoryPath,
					deploymentNodeBinaryPath: request.deploymentNodeBinaryPath,
					runtimeIdentity: request.runtimeIdentity,
					runtimeStartingState: "verified_offline",
					runtimeStartingStateEvidenceFilePath: join(execDir, "runtime-starting-state.json"),
					runtimeBefore: null,
					authorization: request.authorization,
					stages: [
						{ stage: "candidate_preparation", command: ["step-1"] },
						{ stage: "state_preservation", command: stageCommand },
						{ stage: "build_publication", command: ["step-3"], effectVerificationCommand: ["verify-3"] },
						{ stage: "runtime_restart", command: ["step-4"], effectVerificationCommand: ["verify-4"] },
						{ stage: "runtime_validation", command: ["step-5"] },
						{ stage: "deployment_record", command: ["step-6"], effectVerificationCommand: ["verify-6"] },
						{ stage: "staging_cleanup", command: ["step-7"] },
						{ stage: "task_comment", command: ["step-8"] },
					],
				},
				observations: [
					{
						stage: "state_preservation",
						sequence: 1,
						kind: "command_execution_intent_persisted",
						observedAtEpochMs: 1,
						attemptNumber: 1,
						recoveryEvidenceSha256: "d".repeat(64),
						exitCode: null,
						commandOutputDirectory,
						detail: "启动",
					},
					...(options.terminated
						? [
								{
									stage: "state_preservation",
									sequence: 2,
									kind: "command_succeeded",
									observedAtEpochMs: 2,
									attemptNumber: 1,
									recoveryEvidenceSha256: "d".repeat(64),
									exitCode: 0,
									commandOutputDirectory,
									detail: "完成",
								},
							]
						: []),
				],
			});
			if (options.terminated) {
				await writeLocalRedeploymentJson(join(commandOutputDirectory, "command-result.json"), {
					command: stageCommand,
					cwd: join(execDir, "candidate-source-checkout"),
					processWasStarted: true,
					processId: 99999,
					exitCode: 0,
					startedAtEpochMs: 1,
					finishedAtEpochMs: 2,
					attemptIdentity: {
						executionId: request.executionId,
						stage: "state_preservation",
						attemptNumber: 1,
						commandOutputDirectory,
					},
				});
			}
			return frozen;
		}

		// 任务 A -> 任务 B -> 任务 C（无 previousDeploymentExecution，跨任务自动增量复用）
		const baseTime = Date.now();
		const execA = await createExecutionDir("task-a");
		const reqA = buildRequest("77777777-7777-4777-8777-777777777771", { taskId: "task-a" });
		await writeVerifiedExecutionArtifacts(execA, reqA, { terminated: true });
		await backupLocalRedeploymentRuntimeState(reqA, execA, [], { nowEpochMs: () => baseTime + 5_000 });
		await writeTargetVerifiedBackupBaseline({
			executionDirectory: execA,
			runtimeHomeDirectoryPath,
			runtimeHost: reqA.runtimeIdentity.runtimeHost,
			runtimePort: reqA.runtimeIdentity.runtimePort,
			executionId: reqA.executionId,
			referencedBackupOwnerDirectories: [],
		});

		const execB = await createExecutionDir("task-b");
		const reqB = buildRequest("77777777-7777-4777-8777-777777777772", { taskId: "task-b" });
		const frozenB = await writeVerifiedExecutionArtifacts(execB, reqB, { terminated: true });
		const predecessorsForB = await readVerifiedPredecessorBackupDirectories(execB, frozenB);
		expect(predecessorsForB).toEqual([execA]);
		await backupLocalRedeploymentRuntimeState(reqB, execB, predecessorsForB, {
			nowEpochMs: () => baseTime + 10_000,
		});
		const receiptB = await readBackupReceipt(execB);
		expect(receiptB.measurements.copiedBytes).toBe(0);
		expect(receiptB.measurements.reusedCheckpointCount).toBe(1);
		await writeTargetVerifiedBackupBaseline({
			executionDirectory: execB,
			runtimeHomeDirectoryPath,
			runtimeHost: reqB.runtimeIdentity.runtimeHost,
			runtimePort: reqB.runtimeIdentity.runtimePort,
			executionId: reqB.executionId,
			referencedBackupOwnerDirectories: receiptB.referencedBackupOwnerDirectories,
		});

		// 任务 C 应传递核验 [execB, execA]，继续 0 拷贝复用 execA 副本
		const execC = await createExecutionDir("task-c");
		const reqC = buildRequest("77777777-7777-4777-8777-777777777773", { taskId: "task-c" });
		const frozenC = await writeVerifiedExecutionArtifacts(execC, reqC, { terminated: true });
		const predecessorsForC = await readVerifiedPredecessorBackupDirectories(execC, frozenC);
		expect(predecessorsForC).toEqual([execB, execA]);
		await backupLocalRedeploymentRuntimeState(reqC, execC, predecessorsForC, {
			nowEpochMs: () => baseTime + 15_000,
		});
		expect((await readBackupReceipt(execC)).measurements.copiedBytes).toBe(0);

		// 位于 runtimeHome 内部时绝不读写目标基线
		const insideExecDir = join(runtimeHomeDirectoryPath, "nested-exec");
		await mkdir(insideExecDir, { recursive: true });
		expect(
			await writeTargetVerifiedBackupBaseline({
				executionDirectory: insideExecDir,
				runtimeHomeDirectoryPath,
				runtimeHost: "127.0.0.1",
				runtimePort: 39885,
				executionId: "77777777-7777-4777-8777-777777777770",
				referencedBackupOwnerDirectories: [],
			}),
		).toBeNull();
		expect(
			await readTargetVerifiedBackupBaseline(insideExecDir, {
				runtimeHomeDirectoryPath,
				runtimeHost: "127.0.0.1",
				runtimePort: 39885,
			}),
		).toBeNull();

		// 跨目标（不同 runtimePort）分桶独立且不覆盖生产端口基线
		const execOtherPort = await createExecutionDir("task-other-port");
		const reqOtherPort = buildRequest("77777777-7777-4777-8777-777777777774", {
			runtimeIdentity: { runtimeHomeDirectoryPath, runtimeHost: "127.0.0.1", runtimePort: 39999 },
		});
		const frozenOtherPort = await writeVerifiedExecutionArtifacts(execOtherPort, reqOtherPort, { terminated: true });
		expect(await readVerifiedPredecessorBackupDirectories(execOtherPort, frozenOtherPort)).toEqual([]);
		await backupLocalRedeploymentRuntimeState(reqOtherPort, execOtherPort, []);
		await writeTargetVerifiedBackupBaseline({
			executionDirectory: execOtherPort,
			runtimeHomeDirectoryPath,
			runtimeHost: "127.0.0.1",
			runtimePort: 39999,
			executionId: reqOtherPort.executionId,
			referencedBackupOwnerDirectories: [],
		});
		// 生产端口 39885 仍保留 [execB, execA]，未被 39999 覆盖
		const execProdCheck = await createExecutionDir("task-prod-still-intact");
		const reqProdCheck = buildRequest("77777777-7777-4777-8777-777777777777");
		const frozenProdCheck = await writeVerifiedExecutionArtifacts(execProdCheck, reqProdCheck, { terminated: true });
		expect(await readVerifiedPredecessorBackupDirectories(execProdCheck, frozenProdCheck)).toEqual([execB, execA]);

		// 最新记录未终结（无 command_succeeded/failed）时跳过该记录，自动回退到上一条已终结的健康基线 [execB, execA]
		const execUnfinished = await createExecutionDir("task-unfinished");
		const reqUnfinished = buildRequest("77777777-7777-4777-8777-777777777775");
		await writeVerifiedExecutionArtifacts(execUnfinished, reqUnfinished, { terminated: false });
		await backupLocalRedeploymentRuntimeState(reqUnfinished, execUnfinished, []);
		await writeTargetVerifiedBackupBaseline({
			executionDirectory: execUnfinished,
			runtimeHomeDirectoryPath,
			runtimeHost: reqUnfinished.runtimeIdentity.runtimeHost,
			runtimePort: reqUnfinished.runtimeIdentity.runtimePort,
			executionId: reqUnfinished.executionId,
			referencedBackupOwnerDirectories: [],
		});
		const execAfterUnfinished = await createExecutionDir("task-after-unfinished");
		const reqAfterUnfinished = buildRequest("77777777-7777-4777-8777-777777777776", {
			originatingTaskWorktreePath: root,
		});
		const frozenAfterUnfinished = await writeVerifiedExecutionArtifacts(execAfterUnfinished, reqAfterUnfinished, {
			terminated: true,
		});
		expect(await readVerifiedPredecessorBackupDirectories(execAfterUnfinished, frozenAfterUnfinished)).toEqual([
			execB,
			execA,
		]);
	});

	it("支柱二：verify-backup 只读核验、隔离目录恢复演练（真实加载已登记工作区）及损坏检出", async () => {
		const { root, runtimeHomeDirectoryPath, buildRequest, createExecutionDir } = await createIncrementalFixture();
		const workspacesDir = join(runtimeHomeDirectoryPath, "workspaces");
		const wsDir = join(workspacesDir, "ws-1");
		await mkdir(wsDir, { recursive: true });
		await writeFile(
			join(workspacesDir, "index.json"),
			JSON.stringify({
				version: 1,
				entries: { "ws-1": { workspaceId: "ws-1", repoPath: root } },
				repoPathToId: { [root]: "ws-1" },
			}),
		);
		await writeFile(join(wsDir, "board.json"), JSON.stringify({ columns: [], dependencies: [] }));
		await writeFile(join(wsDir, "sessions.json"), "{}");
		await writeFile(join(wsDir, "meta.json"), JSON.stringify({ revision: 1, updatedAt: 100 }));
		await writeFile(join(runtimeHomeDirectoryPath, "config.json"), '{"verified":true}');
		createSeededSqliteDatabase(join(runtimeHomeDirectoryPath, "ledger.sqlite"), 5);

		const execDir = await createExecutionDir("exec-verify");
		await backupLocalRedeploymentRuntimeState(buildRequest("88888888-8888-4888-8888-888888888888"), execDir);

		// 1) 正常通过 + 隔离目录恢复演练 + 核验不向 WAL SQLite 备份目录写入 -wal/-shm 边车
		const preservedRootFilesBeforeVerify = (await readdir(join(execDir, "preserved-runtime-state"))).sort();
		const drillDir = join(root, "isolated-restore-drill");
		const verified = await verifyLocalRedeploymentRuntimeStateBackup({
			executionDirectory: execDir,
			drillRestoreDirectory: drillDir,
		});
		expect(verified.ok).toBe(true);
		expect(verified.issues).toEqual([]);
		expect(verified.checkedSqliteDatabaseCount).toBe(1);
		expect(verified.drillRestore.performed).toBe(true);
		expect(verified.drillRestore.loadedWorkspaceIds).toEqual(["ws-1"]);
		expect((await readdir(join(execDir, "preserved-runtime-state"))).sort()).toEqual(preservedRootFilesBeforeVerify);

		// 2) CLI 子命令 verify-backup 正常输出 JSON
		const cliDrillDir = join(root, "cli-restore-drill");
		const stdoutChunks: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			stdoutChunks.push(String(chunk));
			return true;
		});
		try {
			const previousExitCode = process.exitCode;
			process.exitCode = undefined;
			await createLocalDeploymentExecutionCommandLineProgram().parseAsync([
				"node",
				"local-deployment-execution",
				"verify-backup",
				"--execution-directory",
				execDir,
				"--drill-restore-directory",
				cliDrillDir,
			]);
			expect(process.exitCode).toBeUndefined();
			process.exitCode = previousExitCode;
		} finally {
			writeSpy.mockRestore();
		}
		const cliOutput = JSON.parse(stdoutChunks.join(""));
		expect(cliOutput.ok).toBe(true);
		expect(cliOutput.drillRestore.loadedWorkspaceIds).toEqual(["ws-1"]);

		// 3) 拒绝与真实 runtimeHome 重叠的演练目录
		const overlapResult = await verifyLocalRedeploymentRuntimeStateBackup({
			executionDirectory: execDir,
			drillRestoreDirectory: runtimeHomeDirectoryPath,
		});
		expect(overlapResult.ok).toBe(false);
		expect(overlapResult.issues[0]?.reason).toContain("不得与真实运行目录或备份执行目录重叠");

		// 4) 1 字节破坏普通文件立即报错
		const preservedConfig = join(execDir, "preserved-runtime-state", "config.json");
		await writeFile(preservedConfig, '{"verified":false}');
		const corruptFileResult = await verifyLocalRedeploymentRuntimeStateBackup({ executionDirectory: execDir });
		expect(corruptFileResult.ok).toBe(false);
		expect(corruptFileResult.issues.some((issue) => issue.reason.includes("SHA-256"))).toBe(true);

		// 5) 破坏 SQLite 并更新检查点摘要（模拟仅损坏内部页结构）：PRAGMA quick_check 检出
		await writeFile(preservedConfig, '{"verified":true}');
		const preservedSqlite = join(execDir, "preserved-runtime-state", "ledger.sqlite");
		const corruptSqlitePayload = Buffer.from("not-a-valid-sqlite-database-file");
		await writeFile(preservedSqlite, corruptSqlitePayload);
		const sqliteCheckpointPath = join(
			execDir,
			"runtime-backup-checkpoints",
			`${localRedeploymentSha256("ledger.sqlite")}.json`,
		);
		const sqliteCheckpoint = JSON.parse(await readFile(sqliteCheckpointPath, "utf8"));
		sqliteCheckpoint.fileManifest[0].preservedSha256 = localRedeploymentSha256(corruptSqlitePayload);
		sqliteCheckpoint.preservedFingerprint = computeDirectoryFingerprintFromFileManifest(
			sqliteCheckpoint.fileManifest,
			sqliteCheckpoint.directoryModes,
		);
		await writeFile(sqliteCheckpointPath, JSON.stringify(sqliteCheckpoint));
		const receiptPath = join(execDir, "runtime-state-backup-receipt.json");
		const receiptObj = JSON.parse(await readFile(receiptPath, "utf8"));
		for (const item of receiptObj.currentEntryBackups) {
			if (item.entryName === "ledger.sqlite") item.preservedFingerprint = sqliteCheckpoint.preservedFingerprint;
		}
		await writeFile(receiptPath, JSON.stringify(receiptObj));
		const corruptSqliteResult = await verifyLocalRedeploymentRuntimeStateBackup({ executionDirectory: execDir });
		expect(corruptSqliteResult.ok).toBe(false);
		expect(corruptSqliteResult.issues.some((issue) => issue.reason.includes("SQLite"))).toBe(true);
	});

	it("支柱三：工作树保全跳过 gitignored 文件、采用单遍流式哈希并报告 >10MB 的未忽略未跟踪文件", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(fixture.cleanup);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "worktree-hygiene" });
		await writeFile(join(repository.repositoryPath, ".gitignore"), "ignored-huge.bin\n");
		await writeFile(join(repository.repositoryPath, "tracked.txt"), "baseline\n");
		repository.commitAllRepositoryFilesAtDate({
			message: "初始化工作树",
			authorAndCommitterIsoDate: "2026-12-07T00:00:00Z",
		});

		const elevenMiB = 11 * 1024 * 1024;
		await writeFile(join(repository.repositoryPath, "ignored-huge.bin"), Buffer.alloc(elevenMiB, 0x55));
		await writeFile(join(repository.repositoryPath, "unignored-huge.bin"), Buffer.alloc(elevenMiB, 0x66));
		await writeFile(join(repository.repositoryPath, "tracked.txt"), "modified\n");

		const outDir = join(fixture.fixtureRootDirectoryPath, "preserved-worktrees");
		const first = await preserveLocalRedeploymentWorktree(repository.repositoryPath, outDir, true);
		expect(first.files["ignored-huge.bin"]).toBeUndefined();
		expect(first.files["unignored-huge.bin"]).toBeDefined();
		expect(first.largeUntrackedFiles).toEqual([{ relativePath: "unignored-huge.bin", sizeBytes: elevenMiB }]);
		// 单遍流式拷贝+哈希：哈希读量接近 1x，而不是旧版的 2x
		expect(first.preservationMeasurements.worktreeHashedBytes).toBeLessThan(elevenMiB * 1.15);
		expect(first.preservationMeasurements.worktreeCopiedBytes).toBeGreaterThanOrEqual(elevenMiB);

		const second = await preserveLocalRedeploymentWorktree(repository.repositoryPath, outDir, true);
		expect(second.preservationMeasurements.reusedWorktreeCheckpoint).toBe(true);
		expect(second.preservationMeasurements.worktreeCopiedBytes).toBe(0);
		expect(second.largeUntrackedFiles).toEqual([{ relativePath: "unignored-huge.bin", sizeBytes: elevenMiB }]);

		// 已有历史快照后工作树内容再次修改：仍保持单遍流式读取（~1x，不退化回 2x）
		await writeFile(join(repository.repositoryPath, "tracked.txt"), "modified-again\n");
		const third = await preserveLocalRedeploymentWorktree(repository.repositoryPath, outDir, true);
		expect(third.preservationMeasurements.reusedWorktreeCheckpoint).toBe(false);
		expect(third.preservationMeasurements.worktreeHashedBytes).toBeLessThan(elevenMiB * 1.15);
	});

	it("RVF 回归：SQLite 并发写入不绑定旧副本、符号链接归属绕过被拒、缺失条目/权限/多余文件/空目录缺失全部检出", async () => {
		const { root, runtimeHomeDirectoryPath, executionsRoot, buildRequest, createExecutionDir } =
			await createIncrementalFixture();

		// 1) 小型 SQLite 在线备份期间若发生并发写入（模拟 backup 后写入），清单标记不可复用，下一轮必重备最新数据
		const dirWithDbAndEmpty = join(runtimeHomeDirectoryPath, "state-dir");
		await mkdir(join(dirWithDbAndEmpty, "empty-sub"), { recursive: true });
		const dbPath = join(dirWithDbAndEmpty, "tiny.sqlite");
		const db = new Database(dbPath);
		onTestFinished(() => {
			if (db.open) db.close();
		});
		db.pragma("journal_mode = WAL");
		db.exec("CREATE TABLE kv(k TEXT PRIMARY KEY, v INTEGER); INSERT INTO kv VALUES('seq', 1)");
		const backupSpy = vi.spyOn(Database.prototype, "backup").mockImplementationOnce(async function (
			this: Database.Database,
			destination,
			options,
		) {
			const original = Database.prototype.backup;
			backupSpy.mockRestore();
			const result = await original.call(this, destination, options);
			db.exec("UPDATE kv SET v = 2 WHERE k = 'seq'");
			return result;
		});
		const execSql1 = await createExecutionDir("exec-sql-1");
		const execSql2 = await createExecutionDir("exec-sql-2");
		await backupLocalRedeploymentRuntimeState(buildRequest("99999999-9999-4999-8999-999999999991"), execSql1);
		const sql1Checkpoint = JSON.parse(
			await readFile(
				join(execSql1, "runtime-backup-checkpoints", `${localRedeploymentSha256("state-dir")}.json`),
				"utf8",
			),
		);
		const sql1Entry = sql1Checkpoint.fileManifest.find(
			(item: { relativePath: string }) => item.relativePath === "tiny.sqlite",
		);
		expect(sql1Entry.concurrentlyMutatedDuringCapture).toBe(true);
		expect(sql1Entry.sourceSha256).toBeNull();
		// 第二轮绝不复用旧副本 v=1，必须捕获到最新 v=2
		await backupLocalRedeploymentRuntimeState(buildRequest("99999999-9999-4999-8999-999999999992"), execSql2, [
			execSql1,
		]);
		const preservedDb2 = new Database(join(execSql2, "preserved-runtime-state", "state-dir", "tiny.sqlite"), {
			readonly: true,
			fileMustExist: true,
		});
		try {
			expect(preservedDb2.prepare("SELECT v FROM kv WHERE k = 'seq'").pluck().get()).toBe(2);
		} finally {
			preservedDb2.close();
		}

		// 2) 删除旧副本中的空目录后，整目录复用必须拒绝并重建完整目录结构
		await rm(join(execSql2, "preserved-runtime-state", "state-dir", "empty-sub"), { recursive: true });
		const execEmptyRebuild = await createExecutionDir("exec-empty-rebuild");
		await backupLocalRedeploymentRuntimeState(
			buildRequest("99999999-9999-4999-8999-999999999993"),
			execEmptyRebuild,
			[execSql2],
		);
		expect(
			(await lstat(join(execEmptyRebuild, "preserved-runtime-state", "state-dir", "empty-sub"))).isDirectory(),
		).toBe(true);

		// 3) verify-backup 检出：权限篡改、清单外多余文件、以及回执遗漏条目
		const extraFilePath = join(execEmptyRebuild, "preserved-runtime-state", "state-dir", "unexpected-extra.txt");
		await writeFile(extraFilePath, "多余残留");
		const extraFileCheck = await verifyLocalRedeploymentRuntimeStateBackup({ executionDirectory: execEmptyRebuild });
		expect(extraFileCheck.ok).toBe(false);
		expect(extraFileCheck.issues.some((issue) => issue.reason.includes("多余残留文件"))).toBe(true);
		await rm(extraFilePath);

		const preservedDbPath = join(execEmptyRebuild, "preserved-runtime-state", "state-dir", "tiny.sqlite");
		const origMode = (await lstat(preservedDbPath)).mode & 0o7777;
		await chmod(preservedDbPath, origMode === 0o600 ? 0o644 : 0o600);
		const modeDriftCheck = await verifyLocalRedeploymentRuntimeStateBackup({ executionDirectory: execEmptyRebuild });
		expect(modeDriftCheck.ok).toBe(false);
		expect(modeDriftCheck.issues.some((issue) => issue.reason.includes("权限不一致"))).toBe(true);
		await chmod(preservedDbPath, origMode);

		const receiptPath = join(execEmptyRebuild, "runtime-state-backup-receipt.json");
		const origReceiptText = await readFile(receiptPath, "utf8");
		await writeFile(receiptPath, JSON.stringify({ ...JSON.parse(origReceiptText), currentEntryBackups: [] }));
		const omittedReceiptCheck = await verifyLocalRedeploymentRuntimeStateBackup({
			executionDirectory: execEmptyRebuild,
			drillRestoreDirectory: join(root, "drill-omitted"),
		});
		expect(omittedReceiptCheck.ok).toBe(false);
		expect(omittedReceiptCheck.issues.some((issue) => issue.reason.includes("遗漏"))).toBe(true);
		await writeFile(receiptPath, origReceiptText);

		// 4) 符号链接绕过防护：将 preserved-runtime-state 替换为指向 runtimeHome 的软链，复用与 verify-backup 均须拒绝
		const symlinkAttackExec = await createExecutionDir("exec-symlink-attack");
		await backupLocalRedeploymentRuntimeState(
			buildRequest("99999999-9999-4999-8999-999999999994"),
			symlinkAttackExec,
		);
		await rm(join(symlinkAttackExec, "preserved-runtime-state"), { recursive: true });
		await symlink(runtimeHomeDirectoryPath, join(symlinkAttackExec, "preserved-runtime-state"));
		const symlinkVerify = await verifyLocalRedeploymentRuntimeStateBackup({ executionDirectory: symlinkAttackExec });
		expect(symlinkVerify.ok).toBe(false);
		expect(symlinkVerify.issues.some((issue) => issue.reason.includes("符号链接重定向"))).toBe(true);
		const afterAttackExec = await createExecutionDir("exec-after-attack");
		await backupLocalRedeploymentRuntimeState(buildRequest("99999999-9999-4999-8999-999999999995"), afterAttackExec, [
			symlinkAttackExec,
		]);
		const afterAttackReceipt = await readBackupReceipt(afterAttackExec);
		expect(afterAttackReceipt.measurements.reusedCheckpointCount).toBe(0);

		// 5) 基线目录本身被替换为指向 runtimeHome 内部的软链时，绝不向 runtimeHome 写入索引
		const symlinkedBaselinesParent = join(executionsRoot, "symlink-baseline-sandbox");
		const symlinkedExec = join(symlinkedBaselinesParent, "exec-1");
		await mkdir(symlinkedExec, { recursive: true });
		const targetInsideHome = join(runtimeHomeDirectoryPath, "hijacked-baselines");
		await mkdir(targetInsideHome, { recursive: true });
		await symlink(targetInsideHome, join(symlinkedBaselinesParent, TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME));
		expect(
			await writeTargetVerifiedBackupBaseline({
				executionDirectory: symlinkedExec,
				runtimeHomeDirectoryPath,
				runtimeHost: "127.0.0.1",
				runtimePort: 39885,
				executionId: "99999999-9999-4999-8999-999999999996",
				referencedBackupOwnerDirectories: [],
			}),
		).toBeNull();
		expect(await readdir(targetInsideHome)).toEqual([]);
	});

	it("RVF 复审回归：未收口续跑拒过、慢拷贝 racy 复核、删源重跑封印、损坏基线目录回退冷备、非 APFS 克隆回落与无索引工作区演练", async () => {
		const { root, runtimeHomeDirectoryPath, executionsRoot, buildRequest, createExecutionDir } =
			await createIncrementalFixture();

		// FR1: 首次备份成功后，新增损坏 SQLite 在同一执行目录续跑失败 → progress 留存 pendingEntries，verify-backup 必须拒绝且不做恢复演练
		await writeFile(join(runtimeHomeDirectoryPath, "keep.json"), '{"keep":1}');
		await writeFile(join(runtimeHomeDirectoryPath, "ephemeral.json"), '{"temp":1}');
		const retryExec = await createExecutionDir("exec-retry-fr1-fr3");
		const retryReq = buildRequest("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
		await backupLocalRedeploymentRuntimeState(retryReq, retryExec);
		await writeFile(join(runtimeHomeDirectoryPath, "broken.sqlite"), "not-a-valid-sqlite");
		await expect(backupLocalRedeploymentRuntimeState(retryReq, retryExec)).rejects.toThrow();
		const failedRetryVerify = await verifyLocalRedeploymentRuntimeStateBackup({
			executionDirectory: retryExec,
			drillRestoreDirectory: join(root, "drill-should-not-run"),
		});
		expect(failedRetryVerify.ok).toBe(false);
		expect(failedRetryVerify.drillRestore.performed).toBe(false);
		expect(failedRetryVerify.issues.some((issue) => issue.reason.includes("待补条目"))).toBe(true);

		// FR3: 移除损坏源与已删除的旧源 ephemeral.json 后在同一执行目录干净续跑 → 历史残留写入退场封印，verify-backup 通过且恢复演练只恢复当前源
		await rm(join(runtimeHomeDirectoryPath, "broken.sqlite"));
		await rm(join(runtimeHomeDirectoryPath, "ephemeral.json"));
		await backupLocalRedeploymentRuntimeState(retryReq, retryExec);
		const cleanRetryReceipt = JSON.parse(
			await readFile(join(retryExec, "runtime-state-backup-receipt.json"), "utf8"),
		) as {
			retiredHistoricalEntryNames?: string[];
			retiredHistoricalCheckpointFilenames?: string[];
			completedEntryManifestSha256?: string;
		};
		expect(cleanRetryReceipt.retiredHistoricalEntryNames).toEqual(["ephemeral.json"]);
		expect(cleanRetryReceipt.retiredHistoricalCheckpointFilenames).toEqual([
			`${localRedeploymentSha256("ephemeral.json")}.json`,
		]);
		expect(cleanRetryReceipt.completedEntryManifestSha256).toMatch(/^[a-f0-9]{64}$/u);
		const cleanRetryDrill = join(root, "drill-after-delete");
		const cleanRetryVerify = await verifyLocalRedeploymentRuntimeStateBackup({
			executionDirectory: retryExec,
			drillRestoreDirectory: cleanRetryDrill,
		});
		expect(cleanRetryVerify.ok).toBe(true);
		expect(cleanRetryVerify.drillRestore.performed).toBe(true);
		expect(await readFile(join(cleanRetryDrill, "restored-runtime-home", "keep.json"), "utf8")).toBe('{"keep":1}');
		await expect(lstat(join(cleanRetryDrill, "restored-runtime-home", "ephemeral.json"))).rejects.toThrow();

		// 篡改回执清单（擅自把 keep.json 移入退场列表而不符 progress 封印）必须被拒
		const receiptPath = join(retryExec, "runtime-state-backup-receipt.json");
		const savedReceiptText = await readFile(receiptPath, "utf8");
		const tamperedReceipt = JSON.parse(savedReceiptText);
		tamperedReceipt.retiredHistoricalEntryNames = ["ephemeral.json", "keep.json"];
		await writeFile(receiptPath, JSON.stringify(tamperedReceipt));
		const tamperedVerify = await verifyLocalRedeploymentRuntimeStateBackup({ executionDirectory: retryExec });
		expect(tamperedVerify.ok).toBe(false);
		expect(tamperedVerify.issues.some((issue) => issue.reason.includes("completedEntryManifestSha256"))).toBe(true);
		await writeFile(receiptPath, savedReceiptText);

		// FR2: 慢拷贝开始时源文件位于 2s racy 窗口内，即使拷贝完成时时钟已推进超过 2s，仍必须按开始墙钟触发追加源端复核
		const racySource = join(root, "racy-slow-source.bin");
		const racyDest = join(root, "racy-slow-dest.bin");
		const racyPayload = Buffer.alloc(40 * 1024, 0x3a);
		await writeFile(racySource, racyPayload);
		const sourceMtimeMs = Math.floor(Number((await lstat(racySource, { bigint: true })).mtimeNs / 1_000_000n));
		let simulatedClockMs = sourceMtimeMs + 400;
		const slowCopyResult = await copyAndHashOrdinaryFileSinglePass({
			source: racySource,
			destination: racyDest,
			nowEpochMs: () => simulatedClockMs,
			onBytesCopied: () => {
				// 模拟慢拷贝结束后时间已远超 2s racy 窗口
				simulatedClockMs = sourceMtimeMs + 10_000;
			},
		});
		expect(slowCopyResult.racyRehashedBytes).toBe(racyPayload.length);

		// FR4: .target-verified-backup-baselines 被损坏成普通文件时，读取与写入均平滑返回 null，标准前序发现不抛 ENOTDIR
		const corruptBaselineParent = join(executionsRoot, "corrupt-baseline-parent");
		const corruptBaselineExec = join(corruptBaselineParent, "exec-cold");
		await mkdir(corruptBaselineExec, { recursive: true });
		await writeFile(join(corruptBaselineParent, TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME), "corrupted-file");
		const corruptScope = {
			runtimeHomeDirectoryPath,
			runtimeHost: "127.0.0.1",
			runtimePort: 39885,
		};
		expect(await readTargetVerifiedBackupBaseline(corruptBaselineExec, corruptScope)).toBeNull();
		expect(
			await writeTargetVerifiedBackupBaseline({
				executionDirectory: corruptBaselineExec,
				...corruptScope,
				executionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
				referencedBackupOwnerDirectories: [],
			}),
		).toBeNull();
		const coldReq = buildRequest("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2");
		const coldFrozen: FrozenLocalRedeploymentRequest = {
			request: coldReq,
			requestSha256: localRedeploymentSha256(JSON.stringify(coldReq)),
			executorSha256: "e".repeat(64),
			npmCliEntrypointPath: process.execPath,
			serviceExecutableSha256: "f".repeat(64),
			owner: null,
		};
		expect(await readVerifiedPredecessorBackupDirectories(corruptBaselineExec, coldFrozen)).toEqual([]);

		// FR5: 非 APFS 或跨卷场景下不误记 CoW，回落普通复制并保证内容完整与独立 inode
		const cloneSrc = join(root, "clone-large-source.bin");
		const cloneDstFallback = join(root, "clone-large-fallback.bin");
		const largeBuffer = Buffer.alloc(128 * 1024, 0x5c);
		await writeFile(cloneSrc, largeBuffer);
		const fallbackClone = await cloneVerifiedPreservedFile({
			predecessorFilePath: cloneSrc,
			destinationPath: cloneDstFallback,
			expectedMode: 0o600,
			checkDarwinApfsSameVolume: async () => false,
		});
		expect(fallbackClone.usedCopyOnWrite).toBe(false);
		expect(fallbackClone.preservedStat.size).toBe(largeBuffer.length);
		expect(fallbackClone.preservedStat.ino).not.toBe((await lstat(cloneSrc, { bigint: true })).ino.toString());
		expect((await readFile(cloneDstFallback)).equals(largeBuffer)).toBe(true);

		// FR6: 源端 workspaces/ 仅存在未登记散落目录且从未存在 index.json 时，备份与隔离恢复演练均须通过
		const indexlessFixture = await createIncrementalFixture();
		await writeFile(join(indexlessFixture.runtimeHomeDirectoryPath, "config.json"), '{"indexless":true}');
		await mkdir(join(indexlessFixture.runtimeHomeDirectoryPath, "workspaces", "unregistered-dir"), {
			recursive: true,
		});
		await writeFile(
			join(indexlessFixture.runtimeHomeDirectoryPath, "workspaces", "unregistered-dir", "notes.txt"),
			"loose-workspace-file",
		);
		const indexlessExec = await indexlessFixture.createExecutionDir("exec-indexless-workspaces");
		await backupLocalRedeploymentRuntimeState(
			indexlessFixture.buildRequest("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3"),
			indexlessExec,
		);
		const indexlessDrill = join(indexlessFixture.root, "drill-indexless");
		const indexlessVerify = await verifyLocalRedeploymentRuntimeStateBackup({
			executionDirectory: indexlessExec,
			drillRestoreDirectory: indexlessDrill,
		});
		expect(indexlessVerify.ok).toBe(true);
		expect(indexlessVerify.drillRestore.performed).toBe(true);
		expect(indexlessVerify.drillRestore.workspaceCount).toBe(0);
		expect(
			await readFile(
				join(indexlessDrill, "restored-runtime-home", "workspaces", "unregistered-dir", "notes.txt"),
				"utf8",
			),
		).toBe("loose-workspace-file");
	});
});
