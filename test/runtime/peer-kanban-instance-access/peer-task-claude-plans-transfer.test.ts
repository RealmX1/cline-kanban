import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	exportPeerTaskPlansArchive,
	importPeerTaskPlansArchive,
	migrateTaskCanonicalPlanStoreBetweenWorkspaces,
	readTaskCanonicalPlanStoreIndex,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-claude-plans-transfer";
import { createTaskFileDownloadService } from "../../../src/task-file-downloads/task-file-download-service";
import { resolveCrossInstancePlanSourcePathCandidates } from "../../../src/task-file-downloads/task-main-session-plan";

// 文件内核锁的目录按操作系统账号定位（不跟 HOME）：测试里定向到隔离 HOME，不在真实账号的锁目录留下数据库（F14）。
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const { loadState, resolveCwd } = vi.hoisted(() => ({ loadState: vi.fn(), resolveCwd: vi.fn() }));
vi.mock("../../../src/state/workspace-state", () => ({
	loadPersistedWorkspaceStateById: loadState,
	getTaskWorktreesHomePath: () => "/task-worktrees",
}));
vi.mock("../../../src/workspace/task-worktree", () => ({
	resolveTaskCwd: resolveCwd,
	getTaskWorkspacePathInfo: async () => ({ path: await resolveCwd() }),
}));

const cleanupPaths: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
	for (const path of cleanupPaths.splice(0)) {
		await rm(path, { recursive: true, force: true });
	}
});

async function createTempFixtureDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	cleanupPaths.push(dir);
	return dir;
}

describe("peer-task-claude-plans-transfer 与跨机 Plan 下载", () => {
	it("只导出本会话引用的 ~/.claude/plans 与工作树 .plan 文件，拒绝软链和未引用计划", async () => {
		const root = await createTempFixtureDir("kanban-claude-plans-export-");
		const claudePlansDir = join(root, "source-claude", "plans");
		const worktreeDir = join(root, "source-worktree");
		await mkdir(claudePlansDir, { recursive: true });
		await mkdir(join(worktreeDir, ".plan"), { recursive: true });

		const referencedClaudePlan = join(claudePlansDir, "bubbly-waffle.md");
		const unreferencedClaudePlan = join(claudePlansDir, "other-task-secret.md");
		const symlinkPlan = join(claudePlansDir, "link-escape.md");
		const outsideSecret = join(root, "outside-secret.md");
		const worktreePlan = join(worktreeDir, ".plan", "design.md");

		await writeFile(referencedClaudePlan, "# Claude Plan From WSB\n");
		await writeFile(unreferencedClaudePlan, "# Unrelated Plan\n");
		await writeFile(outsideSecret, "# Outside Secret\n");
		await symlink(outsideSecret, symlinkPlan);
		await writeFile(worktreePlan, "# Worktree Design Plan\n");

		const transcriptPath = join(root, "session.jsonl");
		await writeFile(
			transcriptPath,
			[
				JSON.stringify({
					type: "assistant",
					message: {
						content: [
							{
								type: "tool_use",
								name: "ExitPlanMode",
								input: { file_path: referencedClaudePlan, plan: "# Claude Plan From WSB" },
							},
							{
								type: "tool_use",
								name: "Read",
								input: { file_path: symlinkPlan },
							},
						],
					},
				}),
				JSON.stringify({
					type: "assistant",
					message: {
						content: `详细方案见 \`${worktreePlan}\``,
					},
				}),
			].join("\n"),
		);

		const archivePath = join(root, "plans.archive");
		const exported = await exportPeerTaskPlansArchive({
			transcriptFilePaths: [transcriptPath],
			worktreePath: worktreeDir,
			outputPath: archivePath,
			scratchDirectoryPath: join(root, "scratch"),
			maximumBytes: 16 * 1024 * 1024,
			archiveFormatVersion: 2,
			claudePlansRootDirectoryPath: claudePlansDir,
		});
		expect(exported).not.toBeNull();
		expect(exported?.fileCount).toBe(2);

		// 导入到目标机（模拟目标机 ~/.claude/plans 已有同名异容文件，确认保留目标原件同时双写进 Canonical Plan Store）
		const targetHome = join(root, "target-home");
		const targetClaudePlansDir = join(targetHome, ".claude", "plans");
		await mkdir(targetClaudePlansDir, { recursive: true });
		vi.stubEnv("HOME", targetHome);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(targetHome, ".claude"));
		await writeFile(join(targetClaudePlansDir, "bubbly-waffle.md"), "# Existing Different Target Plan\n");

		const imported = await importPeerTaskPlansArchive({
			archivePath,
			targetWorkspaceId: "workspace-target",
			targetTaskId: "7546f",
			targetTaskIncarnationCreatedAtEpochMs: 12345,
			now: 99999,
			claudePlansRootDirectoryPath: targetClaudePlansDir,
		});
		expect(imported.canonicalStoredCount).toBe(2);
		expect(imported.claudePlansWrittenCount).toBe(0);
		expect(imported.claudePlansSkippedDifferentCount).toBe(1);
		// 目标 ~/.claude/plans 同名异容文件未被覆盖
		expect(await readFile(join(targetClaudePlansDir, "bubbly-waffle.md"), "utf8")).toBe(
			"# Existing Different Target Plan\n",
		);
		// 未引用的计划和符号链接均未落位
		const canonicalEntries = await readTaskCanonicalPlanStoreIndex({
			workspaceId: "workspace-target",
			taskId: "7546f",
			taskIncarnationCreatedAtEpochMs: 12345,
		});
		expect(canonicalEntries.map((entry) => entry.fileName).sort()).toEqual(["bubbly-waffle.md", "design.md"]);
		const canonicalClaude = canonicalEntries.find((entry) => entry.fileName === "bubbly-waffle.md");
		expect(canonicalClaude).toBeDefined();
		expect(await readFile(canonicalClaude?.canonicalAbsolutePath as string, "utf8")).toBe("# Claude Plan From WSB\n");
	});

	it("跨机换路径与换任务号后，getMainSessionPlan 通过路径重映射和 Canonical Plan Store 返回可下载计划", async () => {
		const root = await createTempFixtureDir("kanban-cross-instance-plan-download-");
		const targetHome = join(root, "target-home");
		const targetClaudeDir = join(targetHome, ".claude");
		const targetWorktree = join(root, "m2-worktrees", "7546f", "cline-kanban");
		await mkdir(join(targetClaudeDir, "plans"), { recursive: true });
		await mkdir(join(targetWorktree, ".plan"), { recursive: true });
		vi.stubEnv("HOME", targetHome);
		vi.stubEnv("CLAUDE_CONFIG_DIR", targetClaudeDir);

		// 1) 跨机工作树路径重映射：c1785 -> 7546f
		const remappedWorktreePlan = join(targetWorktree, ".plan", "migrated-spec.md");
		await writeFile(remappedWorktreePlan, "# Migrated Spec\n");
		const candidates = resolveCrossInstancePlanSourcePathCandidates({
			sourceReference: "/Users/wsb/.cline/worktrees/c1785/cline-kanban/.plan/migrated-spec.md",
			localWorkspacePath: targetWorktree,
			recordedOtherInstanceWorkspacePaths: ["/Users/wsb/.cline/worktrees/c1785/cline-kanban"],
			localClaudePlansDirectoryPath: join(targetClaudeDir, "plans"),
		});
		expect(candidates).toContain(remappedWorktreePlan);

		// 2) 通过 task-file-download-service 验证跨机工作树路径直接可下载
		const scope = { workspaceId: "ws-m2", workspacePath: targetWorktree };
		const card: RuntimeBoardCard = {
			id: "7546f",
			title: "跨机迁移任务",
			prompt: "需求",
			baseRef: "main",
			startInPlanMode: false,
			worktreeMode: "branch",
			createdAt: 555,
			updatedAt: 555,
		};
		const summary: RuntimeTaskSessionSummary = {
			taskId: "7546f",
			workspacePath: targetWorktree,
			agentId: "claude",
			state: "awaiting_review",
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
			pid: null,
			startedAt: 1,
			updatedAt: 2,
			lastOutputAt: 2,
			reviewReason: null,
			exitCode: 0,
			lastHookAt: null,
			latestHookActivity: null,
			agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances: [
				"/Users/wsb/.cline/worktrees/c1785/cline-kanban",
			],
		};
		loadState.mockResolvedValue({
			board: { columns: [{ cards: [card] }] },
			sessions: { "7546f": summary },
		});
		resolveCwd.mockResolvedValue(targetWorktree);
		const readHistory = vi.fn().mockResolvedValue({
			availability: "available",
			messages: [
				{
					id: "m1",
					role: "assistant",
					content: "计划见 `/Users/wsb/.cline/worktrees/c1785/cline-kanban/.plan/migrated-spec.md`",
					createdAt: 1,
				},
			],
			nextCursor: null,
			notice: null,
		});
		const service = createTaskFileDownloadService(readHistory);
		const plan = await service.getMainSessionPlan(scope, {
			taskId: "7546f",
			expectedTaskIncarnationCreatedAtEpochMs: 555,
		});
		expect(plan.availability).toBe("available");
		expect(plan.candidates).toHaveLength(1);
		expect(plan.candidates[0]?.sourceKind).toBe("file");
		const opened = await service.openDownload(scope, {
			taskId: "7546f",
			expectedTaskIncarnationCreatedAtEpochMs: 555,
			source: "main_session_plan",
			candidateId: plan.candidates[0]?.candidateId,
		});
		if (!("handle" in opened)) throw new Error("预期返回重映射后的本地文件句柄");
		try {
			expect((await opened.handle.readFile()).toString("utf8")).toBe("# Migrated Spec\n");
		} finally {
			await opened.handle.close();
		}

		// 3) 会话回落成全新会话（转录为空）时，仍可从 Canonical Plan Store 读取随迁计划
		const archivePath = join(root, "inline-plans.archive");
		await exportPeerTaskPlansArchive({
			transcriptFilePaths: [],
			worktreePath: targetWorktree,
			fallbackInlinePlanMarkdown: "# Canonical Fallback Plan",
			outputPath: archivePath,
			scratchDirectoryPath: join(root, "inline-scratch"),
			maximumBytes: 1024 * 1024,
			archiveFormatVersion: 2,
		});
		await importPeerTaskPlansArchive({
			archivePath,
			targetWorkspaceId: "ws-m2",
			targetTaskId: "7546f",
			targetTaskIncarnationCreatedAtEpochMs: 555,
			now: 777,
		});
		readHistory.mockResolvedValue({
			availability: "none",
			messages: [],
			nextCursor: null,
			notice: null,
		});
		const fallbackPlan = await service.getMainSessionPlan(scope, {
			taskId: "7546f",
			expectedTaskIncarnationCreatedAtEpochMs: 555,
		});
		expect(fallbackPlan.availability).toBe("available");
		expect(fallbackPlan.candidates[0]?.fileName).toBe("main-session-plan.md");
		const fallbackDownload = await service.openDownload(scope, {
			taskId: "7546f",
			expectedTaskIncarnationCreatedAtEpochMs: 555,
			source: "main_session_plan",
			candidateId: fallbackPlan.candidates[0]?.candidateId,
		});
		if (!("handle" in fallbackDownload)) throw new Error("预期返回 Canonical Plan Store 文件句柄");
		try {
			expect((await fallbackDownload.handle.readFile()).toString("utf8")).toContain("# Canonical Fallback Plan");
		} finally {
			await fallbackDownload.handle.close();
		}
	});

	it("F8/F9/F15：~/.claude/plans 同名冲突优先返回本任务规范副本、内容寻址无索引失真、支持子目录与 A→B→C 多跳迁移及项目合并", async () => {
		const root = await createTempFixtureDir("kanban-plans-rvf-regressions-");
		const homeA = join(root, "home-a");
		const claudePlansA = join(homeA, "custom-claude-cfg", "plans");
		const worktreeA = join(root, "wt-a");
		await mkdir(join(claudePlansA, "sub1"), { recursive: true });
		await mkdir(join(claudePlansA, "sub2"), { recursive: true });
		await mkdir(join(worktreeA, ".plan", "docs"), { recursive: true });

		// F9b：子目录下同名异容的两个 Claude Plan 文件不碰撞；F9d：.plan/docs 历史文档不屏蔽内联计划正文
		const planSub1 = join(claudePlansA, "sub1", "shared.md");
		const planSub2 = join(claudePlansA, "sub2", "shared.md");
		const conflictPlanA = join(claudePlansA, "colliding-plan.md");
		const repoDoc = join(worktreeA, ".plan", "docs", "architecture-note.md");
		await writeFile(planSub1, "# Sub1 Plan\n");
		await writeFile(planSub2, "# Sub2 Plan\n");
		await writeFile(conflictPlanA, "# Task A Authentic Plan\n");
		await writeFile(repoDoc, "# Historical Doc\n");

		const transcriptA = join(root, "a.jsonl");
		await writeFile(
			transcriptA,
			[
				JSON.stringify({
					type: "assistant",
					message: { content: [{ type: "tool_use", name: "Read", input: { file_path: planSub1 } }] },
				}),
				JSON.stringify({
					type: "assistant",
					message: { content: [{ type: "tool_use", name: "Read", input: { file_path: planSub2 } }] },
				}),
				JSON.stringify({
					type: "assistant",
					message: { content: [{ type: "tool_use", name: "Write", input: { file_path: conflictPlanA } }] },
				}),
				JSON.stringify({
					type: "assistant",
					message: { content: [{ type: "tool_use", name: "Read", input: { file_path: repoDoc } }] },
				}),
			].join("\n"),
		);

		const archiveAB = join(root, "plans-ab.archive");
		const exportedAB = await exportPeerTaskPlansArchive({
			transcriptFilePaths: [transcriptA],
			worktreePath: worktreeA,
			fallbackInlinePlanMarkdown: "# Authentic Inline Proposed Plan",
			outputPath: archiveAB,
			scratchDirectoryPath: join(root, "scratch-ab"),
			maximumBytes: 16 * 1024 * 1024,
			archiveFormatVersion: 2,
			claudePlansRootDirectoryPath: claudePlansA,
		});
		// 3 个自定义 CLAUDE_CONFIG_DIR 计划 + 1 个内联计划（.plan/docs 被过滤，内联计划未被屏蔽）
		expect(exportedAB?.fileCount).toBe(4);

		// 导入到 B：预置同名异容的 colliding-plan.md
		const homeB = join(root, "home-b");
		const claudePlansB = join(homeB, ".claude", "plans");
		const worktreeB = join(root, "wt-b");
		await mkdir(claudePlansB, { recursive: true });
		await mkdir(worktreeB, { recursive: true });
		vi.stubEnv("HOME", homeB);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(homeB, ".claude"));
		await writeFile(join(claudePlansB, "colliding-plan.md"), "# Unrelated Task On Machine B\n");

		const importedB = await importPeerTaskPlansArchive({
			archivePath: archiveAB,
			targetWorkspaceId: "ws-b",
			targetTaskId: "task-b",
			targetTaskIncarnationCreatedAtEpochMs: 1000,
			now: 2000,
			claudePlansRootDirectoryPath: claudePlansB,
		});
		expect(importedB.claudePlansWrittenCount).toBe(2); // sub1/shared.md 与 sub2/shared.md 均无碰撞落位
		expect(importedB.claudePlansSkippedDifferentCount).toBe(1); // colliding-plan.md 保留 B 本机文件
		expect(await readFile(join(claudePlansB, "sub1", "shared.md"), "utf8")).toBe("# Sub1 Plan\n");
		expect(await readFile(join(claudePlansB, "sub2", "shared.md"), "utf8")).toBe("# Sub2 Plan\n");
		expect(await readFile(join(claudePlansB, "colliding-plan.md"), "utf8")).toBe("# Unrelated Task On Machine B\n");

		// F9a：再导入一份同名异容的 colliding-plan.md 到同一任务，验证 Canonical Plan Store 内容寻址不互相覆盖且 sha256 与实存一致
		const altPlanPath = join(claudePlansA, "colliding-plan.md");
		await writeFile(altPlanPath, "# Task A Revised Plan v2\n");
		const archiveABv2 = join(root, "plans-ab-v2.archive");
		await exportPeerTaskPlansArchive({
			transcriptFilePaths: [transcriptA],
			worktreePath: worktreeA,
			outputPath: archiveABv2,
			scratchDirectoryPath: join(root, "scratch-ab-v2"),
			maximumBytes: 16 * 1024 * 1024,
			archiveFormatVersion: 2,
			claudePlansRootDirectoryPath: claudePlansA,
		});
		await importPeerTaskPlansArchive({
			archivePath: archiveABv2,
			targetWorkspaceId: "ws-b",
			targetTaskId: "task-b",
			targetTaskIncarnationCreatedAtEpochMs: 1000,
			now: 2001,
			claudePlansRootDirectoryPath: claudePlansB,
		});
		const canonicalOnB = await readTaskCanonicalPlanStoreIndex({
			workspaceId: "ws-b",
			taskId: "task-b",
			taskIncarnationCreatedAtEpochMs: 1000,
		});
		for (const entry of canonicalOnB) {
			const actualBytes = await readFile(entry.canonicalAbsolutePath);
			expect(createHash("sha256").update(actualBytes).digest("hex")).toBe(entry.sha256);
		}
		expect(canonicalOnB.filter((e) => e.fileName === "colliding-plan.md")).toHaveLength(2);

		// F8：在 B 上通过 getMainSessionPlan 下载（转录仅给路径、无内联 markdown），必须拿到本任务规范副本而非 B 本机无关文件
		const scopeB = { workspaceId: "ws-b", workspacePath: worktreeB };
		const cardB: RuntimeBoardCard = {
			id: "task-b",
			title: "冲突测试",
			prompt: "p",
			baseRef: "main",
			startInPlanMode: false,
			worktreeMode: "branch",
			createdAt: 1000,
			updatedAt: 1000,
		};
		const summaryB: RuntimeTaskSessionSummary = {
			taskId: "task-b",
			workspacePath: worktreeB,
			agentId: "claude",
			state: "awaiting_review",
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
			pid: null,
			startedAt: 1,
			updatedAt: 2,
			lastOutputAt: 2,
			reviewReason: null,
			exitCode: 0,
			lastHookAt: null,
			latestHookActivity: null,
		};
		loadState.mockResolvedValue({ board: { columns: [{ cards: [cardB] }] }, sessions: { "task-b": summaryB } });
		resolveCwd.mockResolvedValue(worktreeB);
		const service = createTaskFileDownloadService(
			vi.fn().mockResolvedValue({
				availability: "available",
				messages: [
					{
						id: "m-path-only",
						role: "assistant",
						content: `计划见 \`${conflictPlanA}\``,
						createdAt: 1,
					},
				],
				nextCursor: null,
				notice: null,
			}),
		);
		const resolvedPlan = await service.getMainSessionPlan(scopeB, {
			taskId: "task-b",
			expectedTaskIncarnationCreatedAtEpochMs: 1000,
		});
		expect(resolvedPlan.availability).toBe("available");
		const openedPlan = await service.openDownload(scopeB, {
			taskId: "task-b",
			expectedTaskIncarnationCreatedAtEpochMs: 1000,
			source: "main_session_plan",
			candidateId: resolvedPlan.candidates[0]?.candidateId,
		});
		if (!("handle" in openedPlan)) throw new Error("预期返回 Canonical Plan Store 文件句柄");
		try {
			const content = (await openedPlan.handle.readFile()).toString("utf8");
			expect(content).toContain("# Task A");
			expect(content).not.toContain("Unrelated Task On Machine B");
		} finally {
			await openedPlan.handle.close();
		}

		// F9c：B→C 二次跨机迁移（A 机原始路径在 B 上不存在），必须携带 B 的 Canonical Plan Store 副本而非 B 的无关同名文件
		await rm(homeA, { recursive: true, force: true });
		const archiveBC = join(root, "plans-bc.archive");
		const exportedBC = await exportPeerTaskPlansArchive({
			transcriptFilePaths: [transcriptA],
			worktreePath: worktreeB,
			outputPath: archiveBC,
			scratchDirectoryPath: join(root, "scratch-bc"),
			maximumBytes: 16 * 1024 * 1024,
			archiveFormatVersion: 2,
			claudePlansRootDirectoryPath: claudePlansB,
			sourceWorkspaceId: "ws-b",
			sourceTaskId: "task-b",
			sourceTaskIncarnationCreatedAtEpochMs: 1000,
			recordedOtherInstanceWorkspacePaths: [worktreeA],
		});
		expect(exportedBC).not.toBeNull();
		const homeC = join(root, "home-c");
		const claudePlansC = join(homeC, ".claude", "plans");
		await mkdir(claudePlansC, { recursive: true });
		vi.stubEnv("HOME", homeC);
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(homeC, ".claude"));
		await importPeerTaskPlansArchive({
			archivePath: archiveBC,
			targetWorkspaceId: "ws-c",
			targetTaskId: "task-c",
			targetTaskIncarnationCreatedAtEpochMs: 3000,
			now: 4000,
			claudePlansRootDirectoryPath: claudePlansC,
		});
		const canonicalOnC = await readTaskCanonicalPlanStoreIndex({
			workspaceId: "ws-c",
			taskId: "task-c",
			taskIncarnationCreatedAtEpochMs: 3000,
		});
		const cPlanContents = await Promise.all(
			canonicalOnC.map((entry) => readFile(entry.canonicalAbsolutePath, "utf8")),
		);
		expect(cPlanContents.some((text) => text.includes("# Task A Authentic Plan"))).toBe(true);
		expect(cPlanContents.some((text) => text.includes("# Authentic Inline Proposed Plan"))).toBe(true);
		expect(cPlanContents.some((text) => text.includes("Unrelated Task On Machine B"))).toBe(false);

		// F15：重复项目合并迁移 Canonical Plan Store 到目标 workspaceId（幂等）
		const migratedCount = await migrateTaskCanonicalPlanStoreBetweenWorkspaces({
			sourceWorkspaceId: "ws-c",
			targetWorkspaceId: "ws-c-consolidated",
			tasks: [{ taskId: "task-c", createdAt: 3000 }],
		});
		expect(migratedCount).toBe(canonicalOnC.length);
		const consolidatedEntries = await readTaskCanonicalPlanStoreIndex({
			workspaceId: "ws-c-consolidated",
			taskId: "task-c",
			taskIncarnationCreatedAtEpochMs: 3000,
		});
		expect(consolidatedEntries).toHaveLength(canonicalOnC.length);
	});

	it("FR2 + FR9：同路径撞名且含子目录（first/shared.md 与 second/shared.md）的多跳 A→B→C 不泄露 B 无关文件且保留子目录落位", async () => {
		const root = await createTempFixtureDir("claude-plans-fr2-fr9-");
		const sharedPlansRoot = join(root, "shared-claude-plans");
		await mkdir(join(sharedPlansRoot, "first"), { recursive: true });
		await mkdir(join(sharedPlansRoot, "second"), { recursive: true });
		const firstPlanPath = join(sharedPlansRoot, "first", "shared.md");
		const secondPlanPath = join(sharedPlansRoot, "second", "shared.md");
		await writeFile(firstPlanPath, "# First Authentic Plan From A\n");
		await writeFile(secondPlanPath, "# Second Authentic Plan From A\n");

		const transcriptPath = join(root, "session.jsonl");
		await writeFile(
			transcriptPath,
			[
				JSON.stringify({
					type: "assistant",
					message: { content: `参考计划 \`${firstPlanPath}\` 与 \`${secondPlanPath}\`` },
				}),
			].join("\n"),
		);

		const homeA = join(root, "home-a");
		const worktreeA = join(root, "wt-a");
		await mkdir(homeA, { recursive: true });
		await mkdir(worktreeA, { recursive: true });
		vi.stubEnv("HOME", homeA);
		const archiveAB = join(root, "ab.archive");
		await exportPeerTaskPlansArchive({
			transcriptFilePaths: [transcriptPath],
			worktreePath: worktreeA,
			outputPath: archiveAB,
			scratchDirectoryPath: join(root, "scratch-ab"),
			maximumBytes: 8 * 1024 * 1024,
			archiveFormatVersion: 2,
			claudePlansRootDirectoryPath: sharedPlansRoot,
		});

		// B 机与 A 机共享同一 Claude Plans 根路径，且两个撞名路径都已被 B 上无关任务改写
		const homeB = join(root, "home-b");
		const worktreeB = join(root, "wt-b");
		await mkdir(homeB, { recursive: true });
		await mkdir(worktreeB, { recursive: true });
		vi.stubEnv("HOME", homeB);
		await writeFile(firstPlanPath, "# Unrelated Task On B (First)\n");
		await writeFile(secondPlanPath, "# Unrelated Task On B (Second)\n");
		const importB = await importPeerTaskPlansArchive({
			archivePath: archiveAB,
			targetWorkspaceId: "ws-b",
			targetTaskId: "task-b",
			targetTaskIncarnationCreatedAtEpochMs: 100,
			now: 200,
			claudePlansRootDirectoryPath: sharedPlansRoot,
		});
		expect(importB.claudePlansSkippedDifferentCount).toBe(2);

		// B→C 二次导出（同路径字面仍存在且属于 B 的无关任务）：必须走任务专属 Canonical Plan Store 并保留子目录
		const archiveBC = join(root, "bc.archive");
		const exportedBC = await exportPeerTaskPlansArchive({
			transcriptFilePaths: [transcriptPath],
			worktreePath: worktreeB,
			outputPath: archiveBC,
			scratchDirectoryPath: join(root, "scratch-bc"),
			maximumBytes: 8 * 1024 * 1024,
			archiveFormatVersion: 2,
			claudePlansRootDirectoryPath: sharedPlansRoot,
			sourceWorkspaceId: "ws-b",
			sourceTaskId: "task-b",
			sourceTaskIncarnationCreatedAtEpochMs: 100,
		});
		expect(exportedBC).not.toBeNull();

		const homeC = join(root, "home-c");
		const claudePlansC = join(homeC, ".claude", "plans");
		await mkdir(claudePlansC, { recursive: true });
		vi.stubEnv("HOME", homeC);
		await importPeerTaskPlansArchive({
			archivePath: archiveBC,
			targetWorkspaceId: "ws-c",
			targetTaskId: "task-c",
			targetTaskIncarnationCreatedAtEpochMs: 300,
			now: 400,
			claudePlansRootDirectoryPath: claudePlansC,
		});
		expect(await readFile(join(claudePlansC, "first", "shared.md"), "utf8")).toBe("# First Authentic Plan From A\n");
		expect(await readFile(join(claudePlansC, "second", "shared.md"), "utf8")).toBe(
			"# Second Authentic Plan From A\n",
		);
	});
});
