import { randomUUID } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { peerTaskReleaseMaterialManifestSchema } from "../../../src/core/peer-task-claim-protocol-contract";
import {
	exportPeerTaskClaudeFileHistoryArchive,
	importPeerTaskClaudeFileHistoryArchive,
	PEER_TASK_CLAUDE_FILE_HISTORY_MATERIAL_LABEL,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-claude-file-history-transfer";
import { MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL } from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-main-session-fallback-handover-material";
import {
	carryImportedTurnCheckpointsForTargetSession,
	excludeImportedTurnCheckpointsConflictingWithLocalRefs,
	exportPeerTaskTurnCheckpointBundle,
	fetchPeerTaskTurnCheckpointBundleIntoClaimStaging,
	PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
	peerTaskClaimTurnCheckpointStagingRefPrefix,
	publishPeerTaskTurnCheckpointsFromClaimStaging,
	selectTurnCheckpointRefsWithinTransferLimit,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-turn-checkpoint-transfer";
import { readPortableFileSetArchiveHeader } from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import {
	PEER_TASK_SIDE_STORE_NAMES,
	SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
} from "../../../src/peer-kanban-instance-access/peer-task-side-stores/peer-task-side-store-transfer";
import {
	captureGitWorkingStateForTransfer,
	createGitBundleForWorkingStateTransfer,
	fetchVerifiedGitBundleIntoRefNamespace,
} from "../../../src/workspace/git-working-state-transfer";
import {
	buildTaskTurnCheckpointRefName,
	captureTaskTurnCheckpoint,
	listTaskTurnCheckpointRefs,
} from "../../../src/workspace/turn-checkpoints";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { createTempDir } from "../../utilities/temp-dir";

afterEach(() => {
	vi.unstubAllEnvs();
});

// 来源 A：任务工作树里逐轮改动并捕获 checkpoint（主会话 card-a 三轮、侧会话 side-1 一轮、另一张卡一轮），
// 主 bundle 照常交给接收方 B；checkpoint 另打一个 bundle。
async function sourceWithCheckpointsAndReceiver() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const source = fixture.createNonBareRepository({ repositoryDirectoryName: "history-source" });
	await writeFile(join(source.repositoryPath, "a.txt"), "base\n");
	source.commitAllRepositoryFilesAtDate({ message: "base", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
	const { worktreePath } = source.createLinkedWorktree({
		worktreeDirectoryName: "task-wt",
		branchName: "task-branch",
	});
	const capture = (taskId: string, turn: number) => captureTaskTurnCheckpoint({ cwd: worktreePath, taskId, turn });
	await writeFile(join(worktreePath, "a.txt"), "turn 1\n");
	const turn1 = await capture("card-a", 1);
	await writeFile(join(worktreePath, "a.txt"), "turn 2\n");
	const turn2 = await capture("card-a", 2);
	source.commitAllRepositoryFilesAtDate({
		message: "第二轮提交",
		authorAndCommitterIsoDate: "2026-01-02T00:00:00Z",
		workingDirectoryPath: worktreePath,
	});
	await writeFile(join(worktreePath, "b.txt"), "turn 3\n");
	const turn3 = await capture("card-a", 3);
	const side1 = await capture("side-1", 1);
	await capture("other-card", 1);
	const working = await captureGitWorkingStateForTransfer({
		worktreePath,
		refNamespace: ["task-peer-releases", "claim-1", "card-a"],
		commitTimestampEpochSeconds: 1_700_000_000,
	});
	const bundleDirectory = join(fixture.fixtureRootDirectoryPath, "bundles");
	await mkdir(bundleDirectory, { recursive: true });
	const mainBundlePath = join(bundleDirectory, "main.bundle");
	await createGitBundleForWorkingStateTransfer({
		repoPath: source.repositoryPath,
		refNames: [working.refNames.head, working.refNames.index, working.refNames.worktree],
		prerequisiteHaveCommits: [],
		bundlePath: mainBundlePath,
	});
	const receiver = fixture.createNonBareRepository({ repositoryDirectoryName: "history-receiver" });
	await fetchVerifiedGitBundleIntoRefNamespace({
		repoPath: receiver.repositoryPath,
		bundlePath: mainBundlePath,
		sourceRefNames: working.refNames,
		targetRefNamespace: ["task-peer-claims", "claim-1", "card-b"],
	});
	return { fixture, source, receiver, bundleDirectory, working, turns: { turn1, turn2, turn3, side1 } };
}

describe("turn checkpoint 随认领迁移", { timeout: 60_000 }, () => {
	it("A 只打这张卡会话的 checkpoint；B 校验后先抓进暂存，再只给原生续接的会话按本机会话 ID 发布，上一轮的 diff 读得出来", async () => {
		const { receiver, source, bundleDirectory, working, turns } = await sourceWithCheckpointsAndReceiver();
		const bundlePath = join(bundleDirectory, "checkpoints.bundle");
		const exported = await exportPeerTaskTurnCheckpointBundle({
			repoPath: source.repositoryPath,
			taskConversationSessionIds: ["card-a", "side-1"],
			headCommit: working.headCommit,
			bundlePath,
		});
		expect(exported?.refCount).toBe(4);
		// H 是排除边界：B 抓完主 bundle 才满足前置提交。
		expect((await readFile(bundlePath)).toString("latin1")).toContain(`-${working.headCommit}`);

		const claimId = randomUUID();
		const imported = await fetchPeerTaskTurnCheckpointBundleIntoClaimStaging({
			repoPath: receiver.repositoryPath,
			bundlePath,
			claimId,
			sourceTaskConversationSessionIds: new Set(["card-a", "side-1"]),
		});
		expect(
			Object.fromEntries([...imported].map(([session, byTurn]) => [session, Object.fromEntries(byTurn)])),
		).toEqual({
			"card-a": { 1: turns.turn1.commit, 2: turns.turn2.commit, 3: turns.turn3.commit },
			"side-1": { 1: turns.side1.commit },
		});
		const published = await publishPeerTaskTurnCheckpointsFromClaimStaging({
			repoPath: receiver.repositoryPath,
			claimId,
			importedCommitsBySourceSessionId: imported,
			targetSessionIdBySourceSessionId: { "card-a": "card-b", "side-1": "side-1" },
			// side-1 在本机是全新对话：不发布它的 checkpoint。
			nativelyContinuedTargetSessionIds: new Set(["card-b"]),
		});
		expect(published).toEqual({ publishedRefCount: 3, alreadyPresentRefCount: 0, conflictingRefCount: 0 });
		expect(await listTaskTurnCheckpointRefs({ cwd: receiver.repositoryPath, taskId: "card-b" })).toEqual([
			{ turn: 1, ref: buildTaskTurnCheckpointRefName("card-b", 1), commit: turns.turn1.commit },
			{ turn: 2, ref: buildTaskTurnCheckpointRefName("card-b", 2), commit: turns.turn2.commit },
			{ turn: 3, ref: buildTaskTurnCheckpointRefName("card-b", 3), commit: turns.turn3.commit },
		]);
		expect(await listTaskTurnCheckpointRefs({ cwd: receiver.repositoryPath, taskId: "side-1" })).toEqual([]);
		// 「上一轮的改动」：按 previous → latest 两个提交做 diff。
		expect(
			receiver.runGit(["diff", "--name-only", turns.turn2.commit, turns.turn3.commit]).stdout.trim().split("\n"),
		).toEqual(["b.txt"]);
		expect(
			receiver.runGit(["for-each-ref", "--format=%(refname)", peerTaskClaimTurnCheckpointStagingRefPrefix(claimId)])
				.stdout,
		).toBe("");

		// 重放：同样的结果，不重复建。
		const replayed = await publishPeerTaskTurnCheckpointsFromClaimStaging({
			repoPath: receiver.repositoryPath,
			claimId,
			importedCommitsBySourceSessionId: await fetchPeerTaskTurnCheckpointBundleIntoClaimStaging({
				repoPath: receiver.repositoryPath,
				bundlePath,
				claimId,
				sourceTaskConversationSessionIds: new Set(["card-a", "side-1"]),
			}),
			targetSessionIdBySourceSessionId: { "card-a": "card-b", "side-1": "side-1" },
			nativelyContinuedTargetSessionIds: new Set(["card-b"]),
		});
		expect(replayed).toEqual({ publishedRefCount: 0, alreadyPresentRefCount: 3, conflictingRefCount: 0 });
	});

	it("本机同名 ref 已指向别的提交时不覆盖；bundle 里有不属于这张卡会话的 ref 时整份拒绝", async () => {
		const { receiver, source, bundleDirectory, working, turns } = await sourceWithCheckpointsAndReceiver();
		const bundlePath = join(bundleDirectory, "checkpoints.bundle");
		await exportPeerTaskTurnCheckpointBundle({
			repoPath: source.repositoryPath,
			taskConversationSessionIds: ["card-a", "side-1"],
			headCommit: working.headCommit,
			bundlePath,
		});
		const claimId = randomUUID();
		await expect(
			fetchPeerTaskTurnCheckpointBundleIntoClaimStaging({
				repoPath: receiver.repositoryPath,
				bundlePath,
				claimId,
				sourceTaskConversationSessionIds: new Set(["card-a"]),
			}),
		).rejects.toThrow(/不接受的 ref/u);
		expect(
			receiver.runGit(["for-each-ref", "--format=%(refname)", peerTaskClaimTurnCheckpointStagingRefPrefix(claimId)])
				.stdout,
		).toBe("");

		const imported = await fetchPeerTaskTurnCheckpointBundleIntoClaimStaging({
			repoPath: receiver.repositoryPath,
			bundlePath,
			claimId,
			sourceTaskConversationSessionIds: new Set(["card-a", "side-1"]),
		});
		receiver.runGit(["update-ref", buildTaskTurnCheckpointRefName("card-b", 2), working.headCommit]);
		const published = await publishPeerTaskTurnCheckpointsFromClaimStaging({
			repoPath: receiver.repositoryPath,
			claimId,
			importedCommitsBySourceSessionId: imported,
			targetSessionIdBySourceSessionId: { "card-a": "card-b" },
			nativelyContinuedTargetSessionIds: new Set(["card-b"]),
		});
		expect(published).toEqual({ publishedRefCount: 2, alreadyPresentRefCount: 0, conflictingRefCount: 1 });
		expect(
			(await listTaskTurnCheckpointRefs({ cwd: receiver.repositoryPath, taskId: "card-b" })).map((entry) => [
				entry.turn,
				entry.commit,
			]),
		).toEqual([
			[1, turns.turn1.commit],
			[2, working.headCommit],
			[3, turns.turn3.commit],
		]);
		// 有冲突时保留暂存 ref：摘要可能指向的迁来提交不会因没有 ref 而被回收。
		expect(
			receiver.runGit([
				"for-each-ref",
				"--format=%(objectname)",
				peerTaskClaimTurnCheckpointStagingRefPrefix(claimId),
			]).stdout,
		).toContain(turns.turn2.commit);
	});

	it("写摘要之前排除与本机同名 ref 冲突的轮次：摘要不接上它们、也不发布，其余照常", async () => {
		const { receiver, source, bundleDirectory, working, turns } = await sourceWithCheckpointsAndReceiver();
		const bundlePath = join(bundleDirectory, "checkpoints.bundle");
		await exportPeerTaskTurnCheckpointBundle({
			repoPath: source.repositoryPath,
			taskConversationSessionIds: ["card-a", "side-1"],
			headCommit: working.headCommit,
			bundlePath,
		});
		const claimId = randomUUID();
		const fetched = await fetchPeerTaskTurnCheckpointBundleIntoClaimStaging({
			repoPath: receiver.repositoryPath,
			bundlePath,
			claimId,
			// 白名单比来源打包的会话多（例如本机解析不了的摘要）不要紧。
			sourceTaskConversationSessionIds: new Set(["card-a", "side-1", "unparsed-side"]),
		});
		receiver.runGit(["update-ref", buildTaskTurnCheckpointRefName("card-b", 3), working.headCommit]);
		receiver.runGit(["update-ref", buildTaskTurnCheckpointRefName("card-b", 1), turns.turn1.commit]);
		const filtered = await excludeImportedTurnCheckpointsConflictingWithLocalRefs({
			repoPath: receiver.repositoryPath,
			importedCommitsBySourceSessionId: fetched,
			expectedTargetSessionIdOf: (sourceSessionId) => (sourceSessionId === "card-a" ? "card-b" : sourceSessionId),
		});
		expect(filtered.excludedTurnCount).toBe(1);
		expect(Object.fromEntries(filtered.importedCommitsBySourceSessionId.get("card-a") ?? [])).toEqual({
			1: turns.turn1.commit,
			2: turns.turn2.commit,
		});
		expect(Object.fromEntries(filtered.importedCommitsBySourceSessionId.get("side-1") ?? [])).toEqual({
			1: turns.side1.commit,
		});
		// 第 3 轮冲突、被排除：摘要的 latest 是第 3 轮时整对都不接（不会出现摘要与 ref 指向不同提交）。
		expect(
			carryImportedTurnCheckpointsForTargetSession({
				source: { latestTurnCheckpoint: { ...turns.turn3 }, previousTurnCheckpoint: { ...turns.turn2 } },
				importedCommitsByTurn: filtered.importedCommitsBySourceSessionId.get("card-a"),
				targetSessionId: "card-b",
			}),
		).toBeNull();
		const published = await publishPeerTaskTurnCheckpointsFromClaimStaging({
			repoPath: receiver.repositoryPath,
			claimId,
			importedCommitsBySourceSessionId: filtered.importedCommitsBySourceSessionId,
			targetSessionIdBySourceSessionId: { "card-a": "card-b" },
			nativelyContinuedTargetSessionIds: new Set(["card-b"]),
		});
		expect(published).toEqual({ publishedRefCount: 1, alreadyPresentRefCount: 1, conflictingRefCount: 0 });
	});

	it("超出 ref 上限时每个会话都留最新的那些，轮次多的会话挤不掉别的会话", () => {
		const refsOf = (session: string, turns: number[]) => turns.map((turn) => ({ ref: `${session}/${turn}`, turn }));
		expect(
			selectTurnCheckpointRefsWithinTransferLimit(
				[refsOf("busy", [1, 2, 3, 4, 5, 6]), refsOf("main", [1, 2]), refsOf("empty", [])],
				5,
			),
		).toEqual(["busy/6", "main/2", "busy/5", "main/1", "busy/4"]);
		expect(selectTurnCheckpointRefsWithinTransferLimit([refsOf("a", [2, 1])], 10)).toEqual(["a/2", "a/1"]);
		expect(selectTurnCheckpointRefsWithinTransferLimit([], 10)).toEqual([]);
	});

	it("这张卡的会话没有任何 checkpoint 时不产生材料", async () => {
		const { source, bundleDirectory, working } = await sourceWithCheckpointsAndReceiver();
		expect(
			await exportPeerTaskTurnCheckpointBundle({
				repoPath: source.repositoryPath,
				taskConversationSessionIds: ["never-ran"],
				headCommit: working.headCommit,
				bundlePath: join(bundleDirectory, "none.bundle"),
			}),
		).toBeNull();
	});
});

describe("Claude 的文件备份（file-history）随认领迁移", () => {
	const sessionA = "11111111-1111-4111-8111-111111111111";
	const sessionC = "33333333-3333-4333-8333-333333333333";
	const sessionLinked = "44444444-4444-4444-8444-444444444444";

	// 转录里的 file-history-snapshot 条目：工作树内的文件记相对路径，工作树外的记绝对路径。
	const snapshotLine = (trackedFileBackups: Record<string, { backupFileName: string | null; version: number }>) =>
		`${JSON.stringify({
			type: "file-history-snapshot",
			messageId: "m",
			snapshot: { messageId: "m", trackedFileBackups, timestamp: "2026-11-29T00:00:00.000Z" },
			isSnapshotUpdate: false,
		})}\n`;

	it("A 只导出真实目录里、转录以工作树内相对路径引用的备份；B 只给本机已导入原生对话的会话落位，内容不同的同名备份不覆盖、重放幂等", async () => {
		const temp = createTempDir("kanban-claude-file-history-");
		try {
			const configA = join(temp.path, "config-a");
			const configB = join(temp.path, "config-b");
			await mkdir(join(configA, "file-history", sessionA), { recursive: true });
			await writeFile(join(configA, "file-history", sessionA, "0123abcd@v1"), "A 的第一版\n");
			await writeFile(join(configA, "file-history", sessionA, "0123abcd@v2"), "A 的第二版\n");
			// 工作树外的文件（例如 ~/.claude/plans 下的计划）的备份：不随认领带走。
			await writeFile(join(configA, "file-history", sessionA, "9999eeee@v1"), "工作树外的原文\n");
			await mkdir(join(configA, "file-history", sessionC), { recursive: true });
			await writeFile(join(configA, "file-history", sessionC, "ffff@v1"), "另一个会话\n");
			await mkdir(join(temp.path, "elsewhere"), { recursive: true });
			await writeFile(join(temp.path, "elsewhere", "secret@v1"), "配置目录之外\n");
			await symlink(join(temp.path, "elsewhere"), join(configA, "file-history", sessionLinked));
			const transcriptA = join(temp.path, "transcript-a.jsonl");
			await writeFile(
				transcriptA,
				[
					`${JSON.stringify({ type: "user", message: { content: "file-history-snapshot 只是正文里的字样" } })}\n`,
					snapshotLine({ "src/a.ts": { backupFileName: "0123abcd@v1", version: 1 } }),
					"不是 JSON 的 file-history-snapshot 行\n",
					snapshotLine({
						"src/a.ts": { backupFileName: "0123abcd@v2", version: 2 },
						"src/new-file.ts": { backupFileName: null, version: 1 },
						"/Users/someone/.claude/plans/plan.md": { backupFileName: "9999eeee@v1", version: 1 },
					}),
				].join(""),
			);
			const transcriptC = join(temp.path, "transcript-c.jsonl");
			await writeFile(transcriptC, snapshotLine({ "README.md": { backupFileName: "ffff@v1", version: 1 } }));
			const transcriptLinked = join(temp.path, "transcript-linked.jsonl");
			await writeFile(transcriptLinked, snapshotLine({ "x.ts": { backupFileName: "secret@v1", version: 1 } }));

			vi.stubEnv("CLAUDE_CONFIG_DIR", configA);
			const archivePath = join(temp.path, "file-history.archive");
			const exported = await exportPeerTaskClaudeFileHistoryArchive({
				sessions: [
					{ nativeSessionId: sessionA, transcriptFilePaths: [transcriptA, join(temp.path, "missing.jsonl")] },
					{ nativeSessionId: sessionC, transcriptFilePaths: [transcriptC] },
					{ nativeSessionId: sessionLinked, transcriptFilePaths: [transcriptLinked] },
					{ nativeSessionId: "not-a-uuid", transcriptFilePaths: [transcriptC] },
				],
				outputPath: archivePath,
				maximumBytes: 1024 * 1024,
			});
			expect(exported).toMatchObject({ nativeSessionIds: [sessionA, sessionC], fileCount: 3 });
			const { header } = await readPortableFileSetArchiveHeader(archivePath);
			expect(header.files.map((file) => file.relativePath).sort()).toEqual([
				`${sessionA}/0123abcd@v1`,
				`${sessionA}/0123abcd@v2`,
				`${sessionC}/ffff@v1`,
			]);
			// 没有转录可读时一份都不带。
			expect(
				await exportPeerTaskClaudeFileHistoryArchive({
					sessions: [{ nativeSessionId: sessionA, transcriptFilePaths: [] }],
					outputPath: join(temp.path, "no-transcript.archive"),
					maximumBytes: 1024 * 1024,
				}),
			).toBeNull();
			await expect(
				exportPeerTaskClaudeFileHistoryArchive({
					sessions: [{ nativeSessionId: sessionA, transcriptFilePaths: [transcriptA] }],
					outputPath: join(temp.path, "too-big.archive"),
					maximumBytes: 8,
				}),
			).rejects.toThrow(/上限/u);

			vi.stubEnv("CLAUDE_CONFIG_DIR", configB);
			await mkdir(join(configB, "file-history", sessionA), { recursive: true });
			await writeFile(join(configB, "file-history", sessionA, "0123abcd@v1"), "B 本机已有的另一份\n");
			const imported = await importPeerTaskClaudeFileHistoryArchive({
				archivePath,
				allowedNativeSessionIds: new Set([sessionA]),
			});
			expect(imported).toEqual({ writtenFileCount: 1, alreadyPresentFileCount: 0, skippedDifferentFileCount: 1 });
			expect(await readFile(join(configB, "file-history", sessionA, "0123abcd@v2"), "utf8")).toBe("A 的第二版\n");
			expect(await readFile(join(configB, "file-history", sessionA, "0123abcd@v1"), "utf8")).toBe(
				"B 本机已有的另一份\n",
			);
			await expect(readFile(join(configB, "file-history", sessionC, "ffff@v1"))).rejects.toThrow();
			expect(
				await importPeerTaskClaudeFileHistoryArchive({ archivePath, allowedNativeSessionIds: new Set([sessionA]) }),
			).toEqual({ writtenFileCount: 0, alreadyPresentFileCount: 1, skippedDifferentFileCount: 1 });
		} finally {
			temp.cleanup();
		}
	});

	it("没有任何备份时不产生材料", async () => {
		const temp = createTempDir("kanban-claude-file-history-empty-");
		try {
			vi.stubEnv("CLAUDE_CONFIG_DIR", join(temp.path, "config"));
			expect(
				await exportPeerTaskClaudeFileHistoryArchive({
					sessions: [{ nativeSessionId: sessionA, transcriptFilePaths: [] }],
					outputPath: join(temp.path, "none.archive"),
					maximumBytes: 1024,
				}),
			).toBeNull();
		} finally {
			temp.cleanup();
		}
	});
});

describe("旧版认领方不受新材料影响", () => {
	it("新材料沿用已有的 side_store_snapshot 种类，标签不与旧版认得的任何标签重名，清单照旧解析", () => {
		const labels = [PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL, PEER_TASK_CLAUDE_FILE_HISTORY_MATERIAL_LABEL];
		const knownToOldClaimingInstances = new Set<string>([
			...PEER_TASK_SIDE_STORE_NAMES,
			SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
			MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
		]);
		for (const label of labels) expect(knownToOldClaimingInstances.has(label)).toBe(false);
		const manifest = peerTaskReleaseMaterialManifestSchema.parse({
			schemaVersion: 1,
			claimId: randomUUID(),
			sourceTask: { workspaceId: "ws-a", taskId: "card-a", taskIncarnationCreatedAtEpochMs: 1 },
			frozenAtEpochMs: 2,
			boardColumnId: "in_progress",
			git: null,
			blobs: labels.map((label) => ({ sha256: "a".repeat(64), byteLength: 1, kind: "side_store_snapshot", label })),
			notices: [],
		});
		expect(manifest.blobs.map((blob) => blob.label)).toEqual(labels);
	});
});
