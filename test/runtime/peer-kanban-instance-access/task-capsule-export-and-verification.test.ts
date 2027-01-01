import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeClaudeProjectDirectoryName } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	TASK_CAPSULE_BLOBS_DIRECTORY_NAME,
	TASK_CAPSULE_MANIFEST_FILENAME,
} from "../../../src/core/task-capsule-contract";
import {
	PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL,
	readTaskCanonicalPlanStoreIndex,
	taskCanonicalPlanStoreDirectoryPath,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-claude-plans-transfer";
import { writePortableFileSetArchive } from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import { computePeerTaskReleaseManifestSha256 } from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-journal";
import { PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL } from "../../../src/peer-kanban-instance-access/peer-task-side-stores/peer-task-scratch-dir-transfer";
import { createConsistentCollapsedSqliteSnapshot } from "../../../src/peer-kanban-instance-access/task-capsule/sqlite-consistent-snapshot";
import { exportTaskCapsuleV1 } from "../../../src/peer-kanban-instance-access/task-capsule/task-capsule-export-service";
import { verifyTaskCapsuleSource } from "../../../src/peer-kanban-instance-access/task-capsule/task-capsule-verification";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceContext, loadWorkspaceState, mutateWorkspaceState } from "../../../src/state/workspace-state";
import { runGit } from "../../../src/workspace/git-utils";
import { ensureTaskScratchDirectory } from "../../../src/workspace/task-scratch-directory";
import { ensureTaskWorktreeIfDoesntExist } from "../../../src/workspace/task-worktree";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const cleanupPaths: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const path of cleanupPaths.splice(0).reverse()) {
		await rm(path, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe("SQLite WAL 一致性快照与 Task Capsule v1 导出/校验", () => {
	it("createConsistentCollapsedSqliteSnapshot 安全在线备份活跃 WAL 数据库并折叠为单文件且零写入源库", async () => {
		const dir = await mkdtemp(join(tmpdir(), "kanban-sqlite-wal-snapshot-"));
		cleanupPaths.push(dir);
		const sourceDbPath = join(dir, "live.sqlite");
		const stagingDbPath = join(dir, "staging", "collapsed.sqlite");

		const liveDb = new Database(sourceDbPath);
		liveDb.pragma("journal_mode = WAL");
		// 关闭自动 checkpoint，刻意把最新提交留在 -wal 文件中。
		liveDb.pragma("wal_autocheckpoint = 0");
		liveDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
		liveDb.prepare("INSERT INTO items (id, body) VALUES (?, ?)").run(1, "committed-in-wal-frame-1");
		liveDb.prepare("INSERT INTO items (id, body) VALUES (?, ?)").run(2, "committed-in-wal-frame-2");
		expect(existsSync(`${sourceDbPath}-wal`)).toBe(true);

		try {
			const snapshot = await createConsistentCollapsedSqliteSnapshot({
				sourceDbPath,
				stagingDbPath,
				allowedSourceRootDirectoryPath: dir,
			});
			expect(snapshot.quickCheckPassed).toBe(true);
			expect(existsSync(stagingDbPath)).toBe(true);
			expect(existsSync(`${stagingDbPath}-wal`)).toBe(false);
			expect(existsSync(`${stagingDbPath}-shm`)).toBe(false);

			const verifyDb = new Database(stagingDbPath, { readonly: true, fileMustExist: true });
			try {
				const rows = verifyDb.prepare("SELECT id, body FROM items ORDER BY id").all() as Array<{
					id: number;
					body: string;
				}>;
				expect(rows).toEqual([
					{ id: 1, body: "committed-in-wal-frame-1" },
					{ id: 2, body: "committed-in-wal-frame-2" },
				]);
				const journalMode = verifyDb.pragma("journal_mode", { simple: true });
				expect(String(journalMode).toLowerCase()).toBe("delete");
			} finally {
				verifyDb.close();
			}
		} finally {
			liveDb.close();
		}
	});

	it("导出目录与单文件 v2 胶囊等价，完整保留脏工作树、Canonical Plan 子目录与受管暂存区，且反篡改/超限严格拒绝", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "capsule-project",
			initialBranchName: "main",
		});
		await writeFile(join(repo.repositoryPath, "README.md"), "# Capsule repo\n", "utf8");
		repo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv(
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
			join(fixture.fixtureRootDirectoryPath, "ledger"),
		);
		const claudeConfigDir = join(fixture.fixtureRootDirectoryPath, "claude-cfg");
		vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);

		const context = await loadWorkspaceContext(repo.repositoryPath);
		const taskId = "cap01";
		const cardCreatedAt = 1_796_000_000_000;
		const card: RuntimeBoardCard = {
			id: taskId,
			title: "Capsule 导出验证任务",
			prompt: "验证 Task Capsule v1",
			startInPlanMode: false,
			baseRef: "main",
			worktreeMode: "branch",
			agentId: "claude",
			createdAt: cardCreatedAt,
			updatedAt: cardCreatedAt + 5_000,
		};
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: repo.repositoryPath,
			taskId,
			baseRef: "main",
			worktreeMode: "branch",
		});
		if (!ensured.ok) throw new Error(ensured.error);
		const worktreePath = ensured.path;

		// 制造脏工作树：staged + unstaged + untracked + 保留 Cargo.lock
		await writeFile(join(worktreePath, "staged.ts"), "export const staged = 1;\n", "utf8");
		await writeFile(join(worktreePath, "Cargo.lock"), "version = 3\n", "utf8");
		expect((await runGit(worktreePath, ["add", "staged.ts", "Cargo.lock"])).ok).toBe(true);
		await writeFile(join(worktreePath, "unstaged.txt"), "hello unstaged\n", "utf8");

		// 写入 Claude 原生转录与引用子目录计划文件
		const nativeSessionId = randomUUID();
		const claudePlanSubdir = join(claudeConfigDir, "plans", "nested-team");
		await mkdir(claudePlanSubdir, { recursive: true });
		const claudePlanPath = join(claudePlanSubdir, "wave2a-plan.md");
		await writeFile(claudePlanPath, "# Wave 2a 详细计划\n保留子目录路径。\n", "utf8");
		const claudeProjectDir = join(
			claudeConfigDir,
			"projects",
			encodeClaudeProjectDirectoryName(await realpath(worktreePath)),
		);
		await mkdir(claudeProjectDir, { recursive: true });
		const transcriptPath = join(claudeProjectDir, `${nativeSessionId}.jsonl`);
		await writeFile(
			transcriptPath,
			`${JSON.stringify({ type: "assistant", sessionId: nativeSessionId, message: { role: "assistant", content: `请审阅计划 \`${claudePlanPath}\`` } })}\n`,
			"utf8",
		);

		// 写入 KANBAN_TASK_SCRATCH_DIR（含正常产物与应排除的 .env）
		const scratchDir = await ensureTaskScratchDirectory({ workspaceId: context.workspaceId, taskId });
		await writeFile(join(scratchDir, "notes.md"), "scratch notes", "utf8");
		await writeFile(join(scratchDir, ".env"), "SECRET_KEY=must-not-export", "utf8");

		const summary: RuntimeTaskSessionSummary = {
			taskId,
			state: "awaiting_review",
			mode: null,
			agentId: "claude",
			workspacePath: worktreePath,
			pid: null,
			startedAt: null,
			updatedAt: cardCreatedAt + 6_000,
			interruptionEvidence: {
				kind: "routing_failed",
				observedAtMs: cardCreatedAt + 5_000,
				runtimeSessionIncarnationId: null,
				turnSequence: 2,
			},
			lastOutputAt: null,
			reviewReason: "exit",
			exitCode: 0,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: cardCreatedAt + 4_000,
				evidenceKind: "persisted_agent_transcript",
				activityKind: "agent_output",
				eventId: "ev-1",
				nativeSessionId,
			},
			lastAgentConversationUserHandoffObservation: {
				observedAtMs: cardCreatedAt + 4_500,
				signalConfidence: "structured_user_turn",
				turnSequence: 2,
			},
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId,
				transcriptPath,
				observedAt: cardCreatedAt + 4_500,
			},
		};

		await mutateWorkspaceState(
			repo.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_capsule_card", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "review" ? { ...col, cards: [card, ...col.cards] } : col,
					),
				},
				sessions: { ...state.sessions, [taskId]: summary },
				value: undefined,
			}),
		);

		// 1. 导出目录载体胶囊
		const dirOutput = join(fixture.fixtureRootDirectoryPath, "capsule-dir");
		const dirExport = await exportTaskCapsuleV1({
			workspaceId: context.workspaceId,
			workspacePath: repo.repositoryPath,
			taskId,
			outputPath: dirOutput,
			carrierFormat: "directory",
		});
		expect(dirExport.manifest.boardColumnId).toBe("review");
		const sessionsBlob = dirExport.manifest.blobs.find((blob) => blob.kind === "task_session_summaries");
		if (!sessionsBlob) throw new Error("胶囊缺少会话材料");
		const serialized = await readFile(
			join(dirOutput, TASK_CAPSULE_BLOBS_DIRECTORY_NAME, sessionsBlob.sha256),
			"utf8",
		);
		expect(JSON.parse(serialized)).toContainEqual(
			expect.objectContaining({
				taskId,
				interruptionEvidence: {
					...summary.interruptionEvidence,
					kind: "unknown",
					peerReportedKind: "routing_failed",
				},
			}),
		);
		expect(dirExport.manifest.transferMode).toBe("git_worktree");
		expect(dirExport.manifest.timestamps.originalTaskCreatedAtEpochMs).toBe(cardCreatedAt);
		expect(dirExport.manifest.timestamps.lastEffectiveAgentConversationActivityObservation?.observedAtMs).toBe(
			cardCreatedAt + 4_000,
		);
		expect(dirExport.manifest.blobs.some((b) => b.label === PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL)).toBe(true);
		expect(dirExport.manifest.blobs.some((b) => b.label === PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL)).toBe(true);
		expect(dirExport.manifest.notices.some((n) => n.code === "task_scratch_dir_excluded_files")).toBe(true);

		// 确认临时 git ref 已彻底清理无泄漏
		const leftoverRefs = await runGit(repo.repositoryPath, [
			"for-each-ref",
			"--format=%(refname)",
			"refs/kanban/task-capsules/",
		]);
		expect(leftoverRefs.stdout.trim()).toBe("");

		// 2. 导出单文件 v2 胶囊（外层 identity）并验证两者均可完整校验
		const archiveOutput = join(fixture.fixtureRootDirectoryPath, "capsule.ktc");
		const archiveExport = await exportTaskCapsuleV1({
			workspaceId: context.workspaceId,
			workspacePath: repo.repositoryPath,
			taskId,
			outputPath: archiveOutput,
			carrierFormat: "archive",
		});

		const verifiedDir = await verifyTaskCapsuleSource({
			capsulePath: dirOutput,
			expectedManifestSha256: dirExport.manifestSha256,
			targetRepositoryPath: repo.repositoryPath,
		});
		const verifiedArchive = await verifyTaskCapsuleSource({
			capsulePath: archiveOutput,
			expectedManifestSha256: archiveExport.manifestSha256,
			targetRepositoryPath: repo.repositoryPath,
		});
		expect(verifiedDir.carrierFormat).toBe("directory");
		expect(verifiedArchive.carrierFormat).toBe("archive");
		expect(verifiedDir.manifest.blobs.length).toBe(verifiedArchive.manifest.blobs.length);

		// 3. 反篡改与超限测试
		// 3a) expectedManifestSha256 不匹配
		await expect(
			verifyTaskCapsuleSource({
				capsulePath: dirOutput,
				expectedManifestSha256: "0".repeat(64),
			}),
		).rejects.toThrow(/manifestSha256/);

		// 3b) 明文硬上限拒绝（写端 & 验端）
		await expect(
			exportTaskCapsuleV1({
				workspaceId: context.workspaceId,
				workspacePath: repo.repositoryPath,
				taskId,
				outputPath: join(fixture.fixtureRootDirectoryPath, "capsule-too-big"),
				maximumTotalUncompressedBytes: 128,
			}),
		).rejects.toThrow(/上限/);
		await expect(
			verifyTaskCapsuleSource({
				capsulePath: dirOutput,
				maximumTotalUncompressedBytes: 128,
			}),
		).rejects.toThrow(/上限|预算/);

		// 3c) 单字节篡改 blob 必须立即拒绝
		const targetBlob = dirExport.manifest.blobs.find((b) => b.kind === "task_card_snapshot");
		expect(targetBlob).toBeDefined();
		const blobFile = join(dirOutput, TASK_CAPSULE_BLOBS_DIRECTORY_NAME, targetBlob!.sha256);
		const originalBytes = await readFile(blobFile);
		const tampered = Buffer.from(originalBytes);
		tampered[0] = (tampered[0] ?? 0) ^ 0xff;
		await writeFile(blobFile, tampered);
		await expect(verifyTaskCapsuleSource({ capsulePath: dirOutput })).rejects.toThrow(/校验失败|sha256/);

		// 还原 blob 后删掉该 blob，校验缺失拒绝
		await rm(blobFile, { force: true });
		await expect(verifyTaskCapsuleSource({ capsulePath: dirOutput })).rejects.toThrow(/缺少必需文件/);

		// 确认原 manifest 文件存在且可读
		expect(existsSync(join(dirOutput, TASK_CAPSULE_MANIFEST_FILENAME))).toBe(true);
		expect(
			taskCanonicalPlanStoreDirectoryPath({
				workspaceId: context.workspaceId,
				taskId,
				taskIncarnationCreatedAtEpochMs: cardCreatedAt,
			}),
		).toContain("task-canonical-plans");
		expect(
			await readTaskCanonicalPlanStoreIndex({
				workspaceId: context.workspaceId,
				taskId,
				taskIncarnationCreatedAtEpochMs: cardCreatedAt,
			}),
		).toEqual([]);
	});

	it("RVF 回归：同 SHA 双条 manifest 不能绕过 scratch 凭据校验、任务分支已提交 .env 必拒、已迁出墓碑卡必拒、侧存储推超硬上限必中止", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "capsule-rvf-reg",
			initialBranchName: "main",
		});
		await writeFile(join(repo.repositoryPath, "README.md"), "# base\n", "utf8");
		repo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv(
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
			join(fixture.fixtureRootDirectoryPath, "ledger"),
		);

		const context = await loadWorkspaceContext(repo.repositoryPath);

		// 1. F08：任务分支相对 main 新增提交的 .env 即使工作树干净也必须被拒绝导出
		const ensuredEnv = await ensureTaskWorktreeIfDoesntExist({
			cwd: repo.repositoryPath,
			taskId: "env01",
			baseRef: "main",
			worktreeMode: "branch",
		});
		if (!ensuredEnv.ok) throw new Error(ensuredEnv.error);
		await writeFile(join(ensuredEnv.path, ".env"), "API_KEY=committed-secret\n", "utf8");
		expect((await runGit(ensuredEnv.path, ["add", ".env"])).ok).toBe(true);
		expect(
			(
				await runGit(ensuredEnv.path, [
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.com",
					"commit",
					"-m",
					"accidental env commit",
				])
			).ok,
		).toBe(true);
		await mutateWorkspaceState(
			repo.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_env01", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "review"
							? {
									...col,
									cards: [
										{
											id: "env01",
											title: "提交了 .env 的卡",
											prompt: "p",
											startInPlanMode: false,
											baseRef: "main",
											worktreeMode: "branch",
											createdAt: 1000,
											updatedAt: 1000,
										},
										...col.cards,
									],
								}
							: col,
					),
				},
				value: undefined,
			}),
		);
		await expect(
			exportTaskCapsuleV1({
				workspaceId: context.workspaceId,
				workspacePath: repo.repositoryPath,
				taskId: "env01",
				outputPath: join(fixture.fixtureRootDirectoryPath, "env01-cap"),
			}),
		).rejects.toThrow(/凭据|排除策略/);

		// 2. F09b：已迁出墓碑卡拒绝导出为独立胶囊
		await mutateWorkspaceState(
			repo.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_tomb01", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "review"
							? {
									...col,
									cards: [
										{
											id: "tomb01",
											title: "已迁出墓碑",
											prompt: "p",
											startInPlanMode: false,
											baseRef: "main",
											worktreeMode: "branch",
											createdAt: 2000,
											updatedAt: 2000,
											taskPeerInstanceOwnershipTransfer: {
												role: "releasing_to_peer_instance",
												claimId: randomUUID(),
												claimingPeerInstance: {
													persistentKanbanInstanceId: "bbbbbbbbbbbb",
													displayName: "M2",
													grantId: "g1",
												},
												phase: "released",
												busyStrategy: "wait_until_ready",
												requestedAtEpochMs: 1,
												lastChangedAtEpochMs: 2,
											},
										},
										...col.cards,
									],
								}
							: col,
					),
				},
				value: undefined,
			}),
		);
		await expect(
			exportTaskCapsuleV1({
				workspaceId: context.workspaceId,
				workspacePath: repo.repositoryPath,
				taskId: "tomb01",
				outputPath: join(fixture.fixtureRootDirectoryPath, "tomb01-cap"),
			}),
		).rejects.toThrow(/只读墓碑|不能再导出/);

		// 3. F13 & F07：先导出一张普通 card_only 卡，再测侧存储超硬上限中止 + 同 SHA 双条 manifest 绕过拒绝
		await mutateWorkspaceState(
			repo.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_lim01", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "backlog"
							? {
									...col,
									cards: [
										{
											id: "lim01",
											title: "硬上限测试卡",
											prompt: "p",
											startInPlanMode: false,
											baseRef: "main",
											worktreeMode: "branch",
											createdAt: 3000,
											updatedAt: 3000,
										},
										...col.cards,
									],
								}
							: col,
					),
				},
				value: undefined,
			}),
		);
		const scratchDir = await ensureTaskScratchDirectory({ workspaceId: context.workspaceId, taskId: "lim01" });
		await writeFile(join(scratchDir, "big.txt"), "x".repeat(4096), "utf8");
		// 卡片和会话摘要大约 < 1000 字节，步骤 10 关系邻域快照 4096 字节会推超 1500 字节硬上限 → 必须抛 TaskCapsuleHardLimitExceededError 中止，绝不吞进 catch
		await expect(
			exportTaskCapsuleV1({
				workspaceId: context.workspaceId,
				workspacePath: repo.repositoryPath,
				taskId: "lim01",
				outputPath: join(fixture.fixtureRootDirectoryPath, "lim01-cap"),
				maximumTotalUncompressedBytes: 1500,
				readSourceTaskCreationOrigin: async () =>
					({
						recordState: "recorded",
						originDisplayText: "R".repeat(4096),
					}) as unknown as Awaited<
						ReturnType<NonNullable<Parameters<typeof exportTaskCapsuleV1>[0]["readSourceTaskCreationOrigin"]>>
					>,
			}),
		).rejects.toThrow(/上限/);

		// F07：构造同 SHA 先普通 side_store_snapshot 后 task_scratch_dir 的恶意胶囊，验证 verifyTaskCapsuleSource 拒绝
		const legitDir = join(fixture.fixtureRootDirectoryPath, "lim01-ok");
		const legit = await exportTaskCapsuleV1({
			workspaceId: context.workspaceId,
			workspacePath: repo.repositoryPath,
			taskId: "lim01",
			outputPath: legitDir,
		});
		const secretSrc = join(fixture.fixtureRootDirectoryPath, "evil.env");
		await writeFile(secretSrc, "SECRET=bad\n", "utf8");
		const evilArchivePath = join(fixture.fixtureRootDirectoryPath, "evil.archive");
		const writtenEvil = await writePortableFileSetArchive({
			outputPath: evilArchivePath,
			metadata: {
				schemaVersion: 1,
				kind: "kanban_task_scratch_dir",
				sourceWorkspaceId: context.workspaceId,
				sourceTaskId: "lim01",
				softLimitBytes: 1024,
			},
			files: [{ relativePath: ".env", sourcePath: secretSrc }],
			archiveFormatVersion: 2,
			compressionEncoding: "identity",
		});
		const evilBytes = await readFile(evilArchivePath);
		const evilSha = createHash("sha256").update(evilBytes).digest("hex");
		await writeFile(join(legitDir, TASK_CAPSULE_BLOBS_DIRECTORY_NAME, evilSha), evilBytes);
		const forgedManifest = {
			...legit.manifest,
			blobs: [
				...legit.manifest.blobs.filter((b) => b.label !== PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL),
				{
					sha256: evilSha,
					byteLength: writtenEvil.byteLength,
					uncompressedByteLength: 11,
					kind: "side_store_snapshot" as const,
					label: "decoy_unknown_store",
				},
				{
					sha256: evilSha,
					byteLength: writtenEvil.byteLength,
					uncompressedByteLength: 11,
					kind: "side_store_snapshot" as const,
					label: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
				},
			],
		};
		await writeFile(join(legitDir, TASK_CAPSULE_MANIFEST_FILENAME), JSON.stringify(forgedManifest, null, 2), "utf8");
		const envelopePath = join(legitDir, "capsule-envelope.json");
		const newManifestSha = computePeerTaskReleaseManifestSha256(forgedManifest);
		const envelopeJson = JSON.parse(await readFile(envelopePath, "utf8")) as Record<string, unknown>;
		envelopeJson.manifestSha256 = newManifestSha;
		await writeFile(envelopePath, JSON.stringify(envelopeJson, null, 2), "utf8");

		await expect(verifyTaskCapsuleSource({ capsulePath: legitDir })).rejects.toThrow(/敏感|排除策略/);
	});

	it("RVF 复审 FR1/FR2：任务分支先提交 .env 后删除仍禁止导出；导出期间活转录追加不写进合龙基线（strict_frozen 直接中止）", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "capsule-fr12-repo",
			initialBranchName: "main",
		});
		await writeFile(join(repo.repositoryPath, "README.md"), "# fr12\n", "utf8");
		repo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const claudeConfigDir = join(fixture.fixtureRootDirectoryPath, "claude-fr2");
		vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);
		await loadWorkspaceState(repo.repositoryPath);
		const context = await loadWorkspaceContext(repo.repositoryPath);

		// FR1：任务分支在历史提交 C1 提交 .env，在 C2 删除 .env（HEAD 已不存在 .env，但 bundle 历史包含 C1）
		const delTaskId = "fr101";
		const delWorktree = await ensureTaskWorktreeIfDoesntExist({
			cwd: repo.repositoryPath,
			taskId: delTaskId,
			baseRef: "main",
			worktreeMode: "branch",
		});
		if (!delWorktree.ok) throw new Error(delWorktree.error);
		const delWtPath = delWorktree.path;
		await writeFile(join(delWtPath, ".env"), "DELETED_SECRET=should_never_leak\n", "utf8");
		expect((await runGit(delWtPath, ["add", "-f", ".env"])).ok).toBe(true);
		expect(
			(
				await runGit(delWtPath, [
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.com",
					"commit",
					"-m",
					"accidental secret commit",
				])
			).ok,
		).toBe(true);
		expect((await runGit(delWtPath, ["rm", ".env"])).ok).toBe(true);
		expect(
			(
				await runGit(delWtPath, [
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.com",
					"commit",
					"-m",
					"delete secret from HEAD",
				])
			).ok,
		).toBe(true);

		const liveTaskId = "fr201";
		const liveWorktree = await ensureTaskWorktreeIfDoesntExist({
			cwd: repo.repositoryPath,
			taskId: liveTaskId,
			baseRef: "main",
			worktreeMode: "branch",
		});
		if (!liveWorktree.ok) throw new Error(liveWorktree.error);
		const liveWtPath = liveWorktree.path;
		const claudeSessionId = randomUUID();
		const encodedDir = encodeClaudeProjectDirectoryName(await realpath(liveWtPath));
		const transcriptPath = join(claudeConfigDir, "projects", encodedDir, `${claudeSessionId}.jsonl`);
		await mkdir(join(claudeConfigDir, "projects", encodedDir), { recursive: true });
		await writeFile(
			transcriptPath,
			`${JSON.stringify({ type: "user", uuid: "u1", sessionId: claudeSessionId, message: { role: "user", content: "turn 1" } })}\n`,
			"utf8",
		);

		await mutateWorkspaceState(
			repo.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_fr12", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "review"
							? {
									...col,
									cards: [
										{
											id: delTaskId,
											title: "FR1 历史删密卡",
											prompt: "p",
											startInPlanMode: false,
											baseRef: "main",
											worktreeMode: "branch",
											createdAt: 4_000,
											updatedAt: 4_000,
										},
										{
											id: liveTaskId,
											title: "FR2 并发追加转录卡",
											prompt: "p",
											startInPlanMode: false,
											baseRef: "main",
											worktreeMode: "branch",
											createdAt: 5_000,
											updatedAt: 5_000,
										},
										...col.cards,
									],
								}
							: col,
					),
				},
				sessions: {
					...state.sessions,
					[liveTaskId]: {
						taskId: liveTaskId,
						state: "idle",
						mode: null,
						agentId: "claude",
						workspacePath: liveWtPath,
						pid: null,
						startedAt: 5_000,
						updatedAt: 5_000,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						lastHookAt: null,
						latestHookActivity: null,
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "claude",
							nativeSessionId: claudeSessionId,
							transcriptPath,
							observedAt: 5_000,
						},
					},
				},
				value: undefined,
			}),
		);

		// FR1：历史中曾经提交并随后删除的 .env 仍会被 bundle 历史带出，导出必须阻断
		await expect(
			exportTaskCapsuleV1({
				workspaceId: context.workspaceId,
				workspacePath: repo.repositoryPath,
				taskId: delTaskId,
				outputPath: join(fixture.fixtureRootDirectoryPath, "fr1-del-secret"),
			}),
		).rejects.toThrow(/\.env|凭据|排除策略/);

		// FR2：导出原生归档之后、生成 manifest 之前追加新转录行 →
		// 1) best_effort_online 必须保留 pre-export 基线指纹，与追加后的活转录指纹不相等（确保重连判分叉而非误围栏）；
		// 2) strict_frozen 检测到并发追加必须直接中止导出。
		const beforeState = await loadWorkspaceState(repo.repositoryPath);
		const beforeSession = beforeState.sessions[liveTaskId];
		expect(beforeSession).toBeDefined();
		const { computeTaskCapsuleSessionsStateFingerprint, TASK_CAPSULE_SESSIONS_STATE_FINGERPRINT_LABEL } =
			await import("../../../src/peer-kanban-instance-access/task-capsule/task-capsule-reconciliation-fingerprints");
		const { getDefaultHarnessPortabilityAdapterRegistry } = await import(
			"../../../src/peer-kanban-instance-access/harness-portability/harness-portability-registry"
		);
		const expectedPreExportFingerprint = await computeTaskCapsuleSessionsStateFingerprint({
			sessionSummaries: beforeSession ? [beforeSession] : [],
			worktreePath: liveWtPath,
			harnessPortabilityRegistry: getDefaultHarnessPortabilityAdapterRegistry(),
		});

		const exportedOnline = await exportTaskCapsuleV1({
			workspaceId: context.workspaceId,
			workspacePath: repo.repositoryPath,
			taskId: liveTaskId,
			consistencyMode: "online_consistent_snapshot",
			outputPath: join(fixture.fixtureRootDirectoryPath, "fr2-online-race"),
			readSourceTaskCreationOrigin: async () => {
				await writeFile(
					transcriptPath,
					`${await readFile(transcriptPath, "utf8")}${JSON.stringify({ type: "user", uuid: "u2", sessionId: claudeSessionId, message: { role: "user", content: "late turn appended mid-export" } })}\n`,
					"utf8",
				);
				return null;
			},
		});
		const afterRaceFingerprint = await computeTaskCapsuleSessionsStateFingerprint({
			sessionSummaries: beforeSession ? [beforeSession] : [],
			worktreePath: liveWtPath,
			harnessPortabilityRegistry: getDefaultHarnessPortabilityAdapterRegistry(),
		});
		expect(afterRaceFingerprint).not.toBe(expectedPreExportFingerprint);
		expect(
			exportedOnline.manifest.reconciliationBaseline.sideStoreContentFingerprints[
				TASK_CAPSULE_SESSIONS_STATE_FINGERPRINT_LABEL
			],
		).toBe(expectedPreExportFingerprint);

		await expect(
			exportTaskCapsuleV1({
				workspaceId: context.workspaceId,
				workspacePath: repo.repositoryPath,
				taskId: liveTaskId,
				consistencyMode: "frozen_quiesced",
				outputPath: join(fixture.fixtureRootDirectoryPath, "fr2-strict-race"),
				readSourceTaskCreationOrigin: async () => {
					await writeFile(
						transcriptPath,
						`${await readFile(transcriptPath, "utf8")}${JSON.stringify({ type: "user", uuid: "u3", sessionId: claudeSessionId, message: { role: "user", content: "late turn strict" } })}\n`,
						"utf8",
					);
					return null;
				},
			}),
		).rejects.toThrow(/严格冻结导出期间/);
	});
});
