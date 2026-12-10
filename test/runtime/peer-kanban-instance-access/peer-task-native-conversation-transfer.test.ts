import { mkdir, readFile, realpath, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeClaudeProjectDirectoryName } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import { resolveAgentWorkProgressEntriesForDisplay } from "../../../src/core/agent-work-progress";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	peerTaskClaimMainSessionContinuationSchema,
	taskClaimedFromPeerInstanceStateSchema,
} from "../../../src/core/peer-task-claim-contract";
import { isTaskCardMainSessionNeverSuccessfullyLaunched } from "../../../src/core/session-activity";
import { resolveTaskPeerInstanceOwnershipTransferExecutionBlock } from "../../../src/core/task-peer-instance-ownership-transfer-execution-gate";
import {
	collectPeerTaskMainSessionFallbackHandoverMaterial,
	truncatePeerTaskFallbackHandoverText,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-main-session-fallback-handover-material";
import {
	buildPeerTaskImportedSessionSummaries,
	derivePeerTaskClaimRemappedSideSessionId,
	exportPeerTaskNativeConversationArchive,
	forecastPeerTaskSessionContinuation,
	importPeerTaskNativeConversationArchive,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-native-conversation-transfer";
import {
	extractPortableFileSetArchive,
	readPortableFileSetArchiveHeader,
	writePortableFileSetArchive,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import { renderPeerInstanceClaimedTaskAppendSystemPrompt } from "../../../src/prompts/peer-instance-claimed-task-append-system-prompt";
import { createTempDir } from "../../utilities/temp-dir";

let fixture: ReturnType<typeof createTempDir>;

beforeEach(() => {
	fixture = createTempDir("kanban-peer-native-conversation-");
});
afterEach(() => {
	vi.unstubAllEnvs();
	fixture.cleanup();
});

function summaryOf(overrides: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
	return {
		taskId: "task-a",
		state: "awaiting_review",
		mode: null,
		agentId: "claude",
		workspacePath: "/machine-a/worktrees/task-a",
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
		...overrides,
	} as RuntimeTaskSessionSummary;
}

describe("可移植文件集材料", () => {
	it("往返一致；同内容重放跳过，内容不同拒绝覆盖", async () => {
		const source = join(fixture.path, "source");
		await mkdir(join(source, "nested"), { recursive: true });
		await writeFile(join(source, "a.jsonl"), "line-1\n");
		await writeFile(join(source, "nested", "b.json"), "{}");
		await writeFile(join(source, "empty"), "");
		const archivePath = join(fixture.path, "archive.bin");
		await writePortableFileSetArchive({
			outputPath: archivePath,
			metadata: { purpose: "test" },
			files: ["a.jsonl", "nested/b.json", "empty"].map((relativePath) => ({
				relativePath,
				sourcePath: join(source, ...relativePath.split("/")),
			})),
		});
		const { header } = await readPortableFileSetArchiveHeader(archivePath);
		expect(header.metadata).toEqual({ purpose: "test" });
		const target = join(fixture.path, "target");
		const first = await extractPortableFileSetArchive({ archivePath, targetRootDirectoryPath: target });
		expect(first.writtenRelativePaths.sort()).toEqual(["a.jsonl", "empty", "nested/b.json"]);
		expect(await readFile(join(target, "nested", "b.json"), "utf8")).toBe("{}");
		const replay = await extractPortableFileSetArchive({ archivePath, targetRootDirectoryPath: target });
		expect(replay.writtenRelativePaths).toEqual([]);
		expect(replay.alreadyPresentRelativePaths).toHaveLength(3);
		await writeFile(join(target, "a.jsonl"), "本机已有的不同内容\n");
		await expect(extractPortableFileSetArchive({ archivePath, targetRootDirectoryPath: target })).rejects.toThrow(
			"拒绝覆盖",
		);
	});

	it("拒绝带 .. 的路径与被篡改的内容", async () => {
		const sourceFile = join(fixture.path, "x");
		await writeFile(sourceFile, "content");
		await expect(
			writePortableFileSetArchive({
				outputPath: join(fixture.path, "bad.bin"),
				metadata: null,
				files: [{ relativePath: "../escape", sourcePath: sourceFile }],
			}),
		).rejects.toThrow();
		const archivePath = join(fixture.path, "ok.bin");
		await writePortableFileSetArchive({
			outputPath: archivePath,
			metadata: null,
			files: [{ relativePath: "x", sourcePath: sourceFile }],
		});
		const bytes = await readFile(archivePath);
		bytes[bytes.length - 1] = bytes[bytes.length - 1] ^ 0xff;
		await writeFile(archivePath, bytes);
		await expect(
			extractPortableFileSetArchive({ archivePath, targetRootDirectoryPath: join(fixture.path, "t") }),
		).rejects.toThrow("哈希不符");
	});
});

describe("Claude 原生对话跨实例迁移", () => {
	it("A 的转录与同名目录落到 B 工作树对应的编码目录，身份指向 B 的路径", async () => {
		const nativeSessionId = "0f9deea4-1201-413a-8050-1f81cabb1428";
		const homeA = join(fixture.path, "home-a");
		const homeB = join(fixture.path, "home-b");
		const worktreeA = join(fixture.path, "machine-a", "worktrees", "task-a");
		const worktreeB = join(fixture.path, "machine-b", "other-user", "wt", "task-a");
		await mkdir(worktreeA, { recursive: true });
		await mkdir(worktreeB, { recursive: true });
		vi.stubEnv("HOME", homeA);
		const projectA = join(homeA, ".claude", "projects", encodeClaudeProjectDirectoryName(await realpath(worktreeA)));
		await mkdir(join(projectA, nativeSessionId, "subagents"), { recursive: true });
		await writeFile(join(projectA, `${nativeSessionId}.jsonl`), '{"type":"user"}\n');
		await writeFile(join(projectA, nativeSessionId, "subagents", "agent-1.jsonl"), '{"type":"assistant"}\n');
		const archivePath = join(fixture.path, "claude.bin");
		const summary = summaryOf({
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId,
				transcriptPath: join(projectA, `${nativeSessionId}.jsonl`),
				observedAt: 1,
			},
		});
		expect(forecastPeerTaskSessionContinuation(summary).expectedContinuation).toBe("native_resume");
		await exportPeerTaskNativeConversationArchive({
			summary,
			worktreePath: worktreeA,
			outputPath: archivePath,
			scratchDirectoryPath: join(fixture.path, "scratch-a"),
		});
		vi.stubEnv("HOME", homeB);
		const importInput = {
			archivePath,
			targetWorktreePath: worktreeB,
			scratchDirectoryPath: join(fixture.path, "scratch-b"),
			now: 99,
			expectedTaskConversationSessionId: "task-a",
			expectedNativeSessionId: nativeSessionId,
			importOwnerKey: "claim-1",
		};
		// 清单上的身份与归档内部不一致时拒绝，不落任何文件。
		await expect(
			importPeerTaskNativeConversationArchive({ ...importInput, expectedTaskConversationSessionId: "other" }),
		).rejects.toThrow("身份");
		const imported = await importPeerTaskNativeConversationArchive(importInput);
		const projectB = join(homeB, ".claude", "projects", encodeClaudeProjectDirectoryName(await realpath(worktreeB)));
		expect(imported.identity).toEqual({
			sourceAgentId: "claude",
			nativeSessionId,
			transcriptPath: join(projectB, `${nativeSessionId}.jsonl`),
			observedAt: 99,
		});
		expect(await readFile(join(projectB, nativeSessionId, "subagents", "agent-1.jsonl"), "utf8")).toBe(
			'{"type":"assistant"}\n',
		);
		expect((await stat(join(projectB, `${nativeSessionId}.jsonl`))).isFile()).toBe(true);
	});

	it("同名附属目录是软链时不跟进去，只迁主转录；设置了 CLAUDE_CONFIG_DIR 时落到它下面", async () => {
		const nativeSessionId = "1f9deea4-1201-413a-8050-1f81cabb1428";
		const configA = join(fixture.path, "claude-config-a");
		const worktreeA = join(fixture.path, "a", "task");
		const outside = join(fixture.path, "outside");
		await mkdir(worktreeA, { recursive: true });
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "secret.txt"), "目录外的文件");
		vi.stubEnv("CLAUDE_CONFIG_DIR", configA);
		const projectA = join(configA, "projects", encodeClaudeProjectDirectoryName(await realpath(worktreeA)));
		await mkdir(projectA, { recursive: true });
		await writeFile(join(projectA, `${nativeSessionId}.jsonl`), "{}\n");
		await symlink(outside, join(projectA, nativeSessionId));
		const archivePath = join(fixture.path, "claude-symlink.bin");
		await exportPeerTaskNativeConversationArchive({
			summary: summaryOf({
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId,
					transcriptPath: null,
					observedAt: 1,
				},
			}),
			worktreePath: worktreeA,
			outputPath: archivePath,
			scratchDirectoryPath: join(fixture.path, "scratch"),
		});
		const { header } = await readPortableFileSetArchiveHeader(archivePath);
		expect(header.files.map((file) => file.relativePath)).toEqual([`${nativeSessionId}.jsonl`]);
	});

	it("没有原生身份或 agent 不支持时预报 fallback", () => {
		expect(forecastPeerTaskSessionContinuation(summaryOf({})).expectedContinuation).toBe("fresh_session");
		expect(
			forecastPeerTaskSessionContinuation(
				summaryOf({
					agentId: "kimi",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "kimi",
						nativeSessionId: "session_x",
						transcriptPath: null,
						observedAt: 1,
					},
				}),
			).expectedContinuation,
		).toBe("fresh_session");
	});
});

describe("会话摘要改写成本机形态", () => {
	const nativeMain = "11111111-1111-4111-8111-111111111111";
	const nativeSide = "22222222-2222-4222-8222-222222222222";
	const sideSessionId = "task-conversation-session-33333333-3333-4333-8333-333333333333";
	const failedSideSessionId = "task-conversation-session-44444444-4444-4444-8444-444444444444";
	const progressEntry = (owning: string) => ({
		progressEntryId: "p1",
		progressText: "实现了导出",
		outcome: "completed" as const,
		recordedAt: 1,
		updatedAt: 2,
		owningKanbanTaskConversationSessionId: owning,
		owningNativeConversationSessionId: nativeMain,
		owningRuntimeSessionIncarnationId: null,
		progressMutationFingerprint: "f",
	});
	const goal = {
		goalText: "做完 M2",
		source: "agent_explicit_declaration" as const,
		updatedAt: 3,
		owningKanbanTaskConversationSessionId: "task-a",
		owningNativeConversationSessionId: nativeMain,
	};
	const sideMetadata = (overrides: Record<string, unknown> = {}) =>
		({
			workspaceTaskId: "task-a",
			taskConversationSessionRole: "task_collaborator",
			taskConversationSessionContextSource: "forked_from_conversation_session",
			creatorTaskConversationSessionId: "task-a",
			defaultReportTargetTaskConversationSessionId: "task-a",
			contextSourceTaskConversationSessionId: "task-a",
			contextSourceNativeSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: nativeMain,
				transcriptPath: "/machine-a/main.jsonl",
			},
			sideSessionOriginMainSessionId: "task-a",
			sideSessionOriginMainNativeSessionId: nativeMain,
			sideSessionOriginMainTranscriptPath: "/machine-a/main.jsonl",
			parentTaskConversationSessionId: "task-a",
			mainSessionOriginTurnNumber: 3,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
			taskConversationSessionLaunchSettings: {
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				sessionTransport: "pty_terminal",
			},
			...overrides,
		}) as RuntimeTaskSessionSummary["taskConversationSessionMetadata"];
	const main = summaryOf({
		taskId: "task-a",
		pid: 4242,
		workspacePath: "/machine-a/worktrees/task-a",
		agentWorkProgressEntries: [progressEntry("task-a")],
		agentCurrentWorkPhaseGoal: goal,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "claude",
			nativeSessionId: nativeMain,
			transcriptPath: "/machine-a/.claude/projects/x/main.jsonl",
			observedAt: 1,
		},
	});
	const side = summaryOf({
		taskId: sideSessionId,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "claude",
			nativeSessionId: nativeSide,
			transcriptPath: "/machine-a/side.jsonl",
			observedAt: 1,
		},
		taskConversationSessionMetadata: sideMetadata(),
	});
	const failedSide = summaryOf({
		taskId: failedSideSessionId,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "claude",
			nativeSessionId: "55555555-5555-4555-8555-555555555555",
			transcriptPath: null,
			observedAt: 1,
		},
		taskConversationSessionMetadata: sideMetadata({ conversationSessionName: "调研" }),
	});
	const importedMain = {
		taskConversationSessionId: "task-a",
		agentId: "claude" as const,
		identity: {
			sourceAgentId: "claude",
			nativeSessionId: nativeMain,
			transcriptPath: "/machine-b/.claude/projects/y/main.jsonl",
			observedAt: 9,
		},
	};
	const importedSide = {
		taskConversationSessionId: sideSessionId,
		agentId: "claude" as const,
		identity: {
			sourceAgentId: "claude",
			nativeSessionId: nativeSide,
			transcriptPath: "/machine-b/side.jsonl",
			observedAt: 9,
		},
	};
	const build = (overrides: Partial<Parameters<typeof buildPeerTaskImportedSessionSummaries>[0]> = {}) =>
		buildPeerTaskImportedSessionSummaries({
			claimId: "claim-1",
			sourceSummaries: [main, side, failedSide],
			sourceCardId: "task-a",
			targetCardId: "task-b",
			sourceMainTaskConversationSessionId: "task-a",
			targetWorktreePath: "/machine-b/wt/task-b",
			importedNativeConversations: [importedMain, importedSide],
			nativeConversationFailureReasonBySessionId: new Map([[failedSideSessionId, "原生对话没能导出：测试"]]),
			isSessionIdOccupiedByAnotherTask: () => false,
			tightenTaskAgentPermissionMode: () => "ask_for_every_tool_use",
			now: 100,
			...overrides,
		});

	it("主会话换成本机卡 ID、进展与目标改归本机会话；侧会话 ID 沿用，引用与路径按映射改写", () => {
		const result = build();
		expect(result.mainSessionContinuation).toBe("native_resume");
		expect(result.mainTaskConversationSessionIdBinding).toBeNull();
		const mainSummary = result.sessions["task-b"];
		expect(mainSummary).toMatchObject({
			taskId: "task-b",
			agentId: "claude",
			pid: null,
			workspacePath: "/machine-b/wt/task-b",
			state: "idle",
			agentNativeConversationSessionIdentity: { transcriptPath: "/machine-b/.claude/projects/y/main.jsonl" },
			agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances: [
				"/machine-a/worktrees/task-a",
			],
		});
		expect(resolveAgentWorkProgressEntriesForDisplay(mainSummary)).toHaveLength(1);
		expect(mainSummary?.agentCurrentWorkPhaseGoal?.owningKanbanTaskConversationSessionId).toBe("task-b");
		expect(result.sessions[sideSessionId]?.taskConversationSessionMetadata).toMatchObject({
			workspaceTaskId: "task-b",
			creatorTaskConversationSessionId: "task-b",
			defaultReportTargetTaskConversationSessionId: "task-b",
			parentTaskConversationSessionId: "task-b",
			sideSessionOriginMainTranscriptPath: "/machine-b/.claude/projects/y/main.jsonl",
			taskConversationSessionLaunchSettings: { taskAgentPermissionMode: "ask_for_every_tool_use" },
		});
		// 原生对话没迁过来的侧会话只保留元数据与进展，不能恢复。
		expect(result.sessions[failedSideSessionId]).toMatchObject({ agentId: null });
		expect(result.sessions[failedSideSessionId]?.agentNativeConversationSessionIdentity).toBeUndefined();
		expect(result.notices.map((notice) => notice.code)).toEqual(["side_session_metadata_only"]);
	});

	it("侧会话 ID 被本机别的卡占着时换成确定的新 ID，重放得到同一个 ID", () => {
		const occupied = (sessionId: string) => sessionId === sideSessionId;
		const first = build({ isSessionIdOccupiedByAnotherTask: occupied });
		const remapped = derivePeerTaskClaimRemappedSideSessionId("claim-1", sideSessionId);
		expect(first.sessions[sideSessionId]).toBeUndefined();
		expect(first.sessions[remapped]?.taskConversationSessionMetadata?.workspaceTaskId).toBe("task-b");
		expect(Object.keys(build({ isSessionIdOccupiedByAnotherTask: occupied }).sessions)).toEqual(
			Object.keys(first.sessions),
		);
	});

	it("主会话接不上原生对话时不导入它的摘要（避免重载后被当成可续跑），把目标、进展、计划与最后回复交给全新会话", () => {
		const result = build({
			importedNativeConversations: [importedSide],
			mainSessionFallbackHandoverMaterial: {
				sourceTaskConversationSessionId: "task-a",
				planText: "# 计划\n1. 导出",
				lastAgentMessageText: "导出做完了，下一步导入。",
			},
		});
		expect(result.mainSessionContinuation).toBe("fresh_session");
		expect(result.sessions["task-b"]).toBeUndefined();
		expect(result.freshMainSessionHandover).toEqual({
			phaseGoalText: "做完 M2",
			recentProgressTexts: ["实现了导出（已完成）"],
			untransferredItemTexts: [expect.stringContaining("调研")],
			planText: "# 计划\n1. 导出",
			lastAgentMessageText: "导出做完了，下一步导入。",
		});
		// 属于别的会话的材料（例如交接前的主会话）不用。
		const mismatched = build({
			importedNativeConversations: [importedSide],
			mainSessionFallbackHandoverMaterial: {
				sourceTaskConversationSessionId: sideSessionId,
				planText: "别的会话的计划",
				lastAgentMessageText: null,
			},
		});
		expect(mismatched.freshMainSessionHandover).toMatchObject({ planText: null, lastAgentMessageText: null });
		// 侧会话的回报目标原本是主会话：主会话没导入，仍改指本机主会话（卡片 ID）。
		expect(
			result.sessions[sideSessionId]?.taskConversationSessionMetadata?.defaultReportTargetTaskConversationSessionId,
		).toBe("task-b");
	});

	it("F6：主会话 Codex 发生真实分叉时标记为 diverged_requires_resolution 并保留结构化分叉摘要，绝不静默降级为 fresh_session", () => {
		const divergence = {
			taskConversationSessionId: "task-a",
			agentId: "codex",
			nativeSessionId: "11111111-1111-4111-8111-111111111111",
			isMainSession: true,
			summaryMessage: "本机已有分叉副本",
			divergences: [
				{
					nativeSessionId: "11111111-1111-4111-8111-111111111111",
					reason: "target_transcript_bytes_diverged",
					detail: "rollout 内容分叉",
				},
			],
		};
		const result = build({
			importedNativeConversations: [importedSide],
			nativeConversationDivergencesBySessionId: new Map([["task-a", divergence]]),
		});
		// FR4：保持 v1 mainSessionContinuation 三元枚举不变，通过结构化 nativeConversationDivergences 与卡片字段表达分叉
		expect(peerTaskClaimMainSessionContinuationSchema.safeParse(result.mainSessionContinuation).success).toBe(true);
		expect(result.freshMainSessionHandover).toBeNull();
		expect(result.nativeConversationDivergences).toEqual([divergence]);
		expect(result.notices.map((notice) => notice.code)).toContain("codex_native_conversation_diverged");
		expect(result.notices.map((notice) => notice.code)).not.toContain("main_session_starts_fresh");

		const divergedTransfer = taskClaimedFromPeerInstanceStateSchema.parse({
			role: "claimed_from_peer_instance",
			claimId: "22222222-2222-4222-8222-222222222222",
			sourcePeerInstance: { persistentKanbanInstanceId: "aaaaaaaaaaaa", displayName: "A" },
			sourceTask: { workspaceId: "ws-a", taskId: "task-a", taskIncarnationCreatedAtEpochMs: 1 },
			phase: "active",
			claimInitiator: { initiatorKind: "web_ui_user" },
			lastChangedAtEpochMs: 2,
			mainSessionNativeConversationDivergence: {
				agentId: divergence.agentId,
				nativeSessionId: divergence.nativeSessionId,
				summaryMessage: divergence.summaryMessage,
			},
		});
		// FR3：无论卡片是否有历史启动记录，存在未解决分叉时都不得判为「从未启动」，且统一执行围栏必须阻断启动/续接
		expect(
			isTaskCardMainSessionNeverSuccessfullyLaunched(
				{
					mostRecentlyLaunchedAgentSessionAgentId: undefined,
					taskPeerInstanceOwnershipTransfer: divergedTransfer,
				},
				undefined,
			),
		).toBe(false);
		expect(resolveTaskPeerInstanceOwnershipTransferExecutionBlock(divergedTransfer)?.reasonCode).toBe(
			"task_main_session_native_conversation_diverged",
		);
	});

	it("来源交接过主会话：当前主会话原生续接时绑定到它，否则不绑定、交接前的主会话也不迁", () => {
		const bound = build({ sourceMainTaskConversationSessionId: sideSessionId });
		expect(bound.mainTaskConversationSessionIdBinding).toBe(sideSessionId);
		expect(bound.sessions["task-b"]?.agentId).toBe("claude");
		const unbound = build({
			sourceMainTaskConversationSessionId: sideSessionId,
			importedNativeConversations: [importedMain],
		});
		expect(unbound.mainTaskConversationSessionIdBinding).toBeNull();
		expect(unbound.mainSessionContinuation).toBe("fresh_session");
		expect(unbound.sessions["task-b"]).toBeUndefined();
		expect(unbound.notices.map((notice) => notice.code)).toContain("former_main_session_not_transferred");
		// 本机的主会话是卡 ID 上的全新会话：属于来源主会话的附属内容（prompts、findings）跟着它走，
		// 不能指到没迁过来的那条侧会话上；它也不算原生续接。
		expect(unbound.targetSessionIdBySourceSessionId[sideSessionId]).toBe("task-b");
		expect(unbound.nativelyContinuedTargetSessionIds).not.toContain("task-b");
		expect(bound.targetSessionIdBySourceSessionId[sideSessionId]).toBe(sideSessionId);
		expect(bound.nativelyContinuedTargetSessionIds).toContain(sideSessionId);
	});

	it("原生对话导入了、摘要却无法导入的侧会话不算原生续接（迁来的 checkpoint 不发布给它）", () => {
		const brokenSide = { ...side, agentId: 42 as unknown as RuntimeTaskSessionSummary["agentId"] };
		const result = build({ sourceSummaries: [main, brokenSide, failedSide] });
		expect(result.sessions[sideSessionId]).toBeUndefined();
		expect(result.notices.map((notice) => notice.code)).toContain("side_session_not_transferred");
		expect(result.nativelyContinuedTargetSessionIds).toEqual(["task-b"]);
	});

	it("原生续接的会话接上迁过来的 turn checkpoint（ref 换成本机会话的）；提交没迁过来、或会话是全新对话时不接", () => {
		const checkpoint = (turn: number, commit: string) => ({
			turn,
			ref: `refs/kanban/checkpoints/${Buffer.from("task-a").toString("base64url")}/turn/${turn}`,
			commit,
			createdAt: turn,
		});
		const sourceWithCheckpoints = {
			...main,
			latestTurnCheckpoint: checkpoint(3, "c".repeat(40)),
			previousTurnCheckpoint: checkpoint(2, "b".repeat(40)),
		};
		const sideWithCheckpoints = { ...failedSide, latestTurnCheckpoint: checkpoint(1, "d".repeat(40)) };
		const result = build({
			sourceSummaries: [sourceWithCheckpoints, side, sideWithCheckpoints],
			importedTurnCheckpointCommitsBySourceSessionId: new Map([
				[
					"task-a",
					new Map([
						[2, "b".repeat(40)],
						[3, "c".repeat(40)],
					]),
				],
				[failedSideSessionId, new Map([[1, "d".repeat(40)]])],
			]),
		});
		const targetRef = (turn: number) =>
			`refs/kanban/checkpoints/${Buffer.from("task-b").toString("base64url")}/turn/${turn}`;
		// 下一轮的轮次号接着来源（latest.turn + 1），「上一轮的改动」按迁过来的两个提交算。
		expect(result.sessions["task-b"]?.latestTurnCheckpoint).toEqual({
			...checkpoint(3, "c".repeat(40)),
			ref: targetRef(3),
		});
		expect(result.sessions["task-b"]?.previousTurnCheckpoint).toEqual({
			...checkpoint(2, "b".repeat(40)),
			ref: targetRef(2),
		});
		// 原生对话没迁过来的侧会话（只留元数据）不接。
		expect(result.sessions[failedSideSessionId]?.latestTurnCheckpoint ?? null).toBeNull();

		const latestMissing = build({
			sourceSummaries: [sourceWithCheckpoints, side, failedSide],
			importedTurnCheckpointCommitsBySourceSessionId: new Map([["task-a", new Map([[2, "b".repeat(40)]])]]),
		});
		expect(latestMissing.sessions["task-b"]?.latestTurnCheckpoint ?? null).toBeNull();
		expect(latestMissing.sessions["task-b"]?.previousTurnCheckpoint ?? null).toBeNull();
		const previousMissing = build({
			sourceSummaries: [sourceWithCheckpoints, side, failedSide],
			importedTurnCheckpointCommitsBySourceSessionId: new Map([["task-a", new Map([[3, "c".repeat(40)]])]]),
		});
		expect(previousMissing.sessions["task-b"]?.latestTurnCheckpoint?.ref).toBe(targetRef(3));
		expect(previousMissing.sessions["task-b"]?.previousTurnCheckpoint ?? null).toBeNull();
	});
});

describe("认领来的任务启动时追加的说明", () => {
	it("续接迁来的对话时点明失效的来源路径；主会话全新启动时带上交接要点", () => {
		const resumed = renderPeerInstanceClaimedTaskAppendSystemPrompt({
			sourceInstanceDisplayName: "ws-b",
			workingDirectoryPath: "/b/wt",
			occasion: {
				kind: "resumes_conversation_imported_from_source",
				sourceRecordedWorkingDirectoryPaths: ["/a/wt"],
			},
			commandPrefix: "kanban",
		});
		expect(resumed.split("\n")).toHaveLength(2);
		expect(resumed).toContain("「ws-b」");
		expect(resumed).toContain("（/a/wt）已经失效");
		const fresh = renderPeerInstanceClaimedTaskAppendSystemPrompt({
			sourceInstanceDisplayName: "ws-b",
			workingDirectoryPath: "/b/wt",
			occasion: {
				kind: "starts_fresh_main_session_after_claim",
				handover: {
					phaseGoalText: "做完 M2",
					recentProgressTexts: ["实现了导出（已完成）"],
					untransferredItemTexts: [],
					planText: "# 计划\n1. 导出",
					lastAgentMessageText: "导出做完了。",
				},
			},
			commandPrefix: "kanban",
		});
		expect(fresh).toContain("kanban task get-current-task");
		expect(fresh).toContain("不要从头重做");
		expect(fresh).toContain("来源会话的阶段目标：做完 M2");
		expect(fresh).toContain("最近的进展：实现了导出（已完成）");
		expect(fresh).toContain("<source-session-plan>\n# 计划\n1. 导出\n</source-session-plan>");
		expect(fresh).toContain(
			"<source-session-last-agent-message>\n导出做完了。\n</source-session-last-agent-message>",
		);
		expect(fresh).toContain("可能已过时");
	});
});

describe("主会话 fallback 时交给新会话的计划正文与最后一条回复", () => {
	it("超长时保留开头与结尾，中间标明省略了多少，总长不超上限", () => {
		const text = `${"头".repeat(100)}${"中".repeat(1000)}${"尾".repeat(100)}`;
		const truncated = truncatePeerTaskFallbackHandoverText(text, 300);
		expect(truncated.length).toBeLessThanOrEqual(300);
		expect(truncated.startsWith("头".repeat(100))).toBe(true);
		expect(truncated.endsWith("尾".repeat(100))).toBe(true);
		expect(truncated).toMatch(/中间省略 \d+ 字/u);
		expect(truncatePeerTaskFallbackHandoverText("  短文本  ", 300)).toBe("短文本");
	});

	it("未确认的计划文件只认 Claude 计划目录或来源工作树里、不是任务需求引用的那几份，取最新的、不跟软链；超大文件保留头尾；与最后回复重复时不带", async () => {
		const { path: directory, cleanup } = createTempDir("fallback-handover-plan-selection-");
		try {
			const claudeConfig = join(directory, "claude-config");
			const worktree = join(directory, "worktree");
			const elsewhere = join(directory, "other-project", ".plan");
			await mkdir(join(claudeConfig, "plans"), { recursive: true });
			await mkdir(join(worktree, ".plan"), { recursive: true });
			await mkdir(elsewhere, { recursive: true });
			vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfig);
			const olderPlan = join(claudeConfig, "plans", "older.md");
			const newerPlan = join(worktree, ".plan", "newer.md");
			const referencedInPrompt = join(worktree, ".plan", "reference.md");
			const unrelated = join(elsewhere, "unrelated.md");
			const linked = join(claudeConfig, "plans", "linked.md");
			await writeFile(olderPlan, "较早的计划");
			await writeFile(newerPlan, "较新的计划");
			await writeFile(referencedInPrompt, "需求里引用的参考文档");
			await writeFile(unrelated, "别的项目的计划");
			await symlink(unrelated, linked);
			const old = new Date("2026-01-01T00:00:00Z");
			await utimes(olderPlan, old, old);
			const newest = new Date("2026-03-01T00:00:00Z");
			await utimes(referencedInPrompt, newest, newest);
			await utimes(unrelated, newest, newest);
			const material = (paths: string[], lastAgentMessage: string | null) => async () => ({
				taskTitle: "t",
				taskPrompt: "p",
				sourceTaskConversationSessionId: "task-a",
				sourceAgentId: "claude",
				sourceNativeConversationSessionId: null,
				workspacePath: worktree,
				currentWorkPhaseGoal: null,
				planReferences: paths.map((absolutePath) => ({
					absolutePath,
					approvalStatus: "unconfirmed" as const,
					evidenceDescription: "",
				})),
				transcriptReferences: [],
				lastAgentMessage: lastAgentMessage ? { text: lastAgentMessage, sourceReference: "r" } : null,
				workspaceGitStatus: null,
				workspaceHeadCommit: null,
				missingMaterialDescriptions: [],
				userContextNotes: "",
			});
			const card = {
				id: "task-a",
				title: "t",
				prompt: "参考 .plan/reference.md",
				startInPlanMode: false,
				baseRef: "main",
				createdAt: 1,
				updatedAt: 1,
			};
			const summary = { taskId: "task-a", agentId: "claude" } as RuntimeTaskSessionSummary;
			const collect = (paths: string[], lastAgentMessage: string | null = "回复") =>
				collectPeerTaskMainSessionFallbackHandoverMaterial({
					workspaceId: "ws",
					card,
					mainSessionSummary: summary,
					workspacePath: worktree,
					collectMaterial: material(paths, lastAgentMessage),
				});
			expect((await collect([olderPlan, newerPlan, referencedInPrompt, unrelated, linked]))?.planText).toBe(
				"较新的计划",
			);
			expect((await collect([unrelated, linked]))?.planText).toBeNull();
			// 最后一条回复已经带着计划时只交回复。
			expect(await collect([newerPlan], "结论：\n较新的计划\n就这样")).toMatchObject({
				planText: null,
				lastAgentMessageText: "结论：\n较新的计划\n就这样",
			});
			// 超大的计划文件读开头与结尾，结尾的进度不丢。
			const large = join(worktree, ".plan", "large.md");
			await writeFile(large, `开头${"中".repeat(200_000)}结尾的下一步`);
			const largePlan = (await collect([large]))?.planText ?? "";
			expect(largePlan.startsWith("开头")).toBe(true);
			expect(largePlan.endsWith("结尾的下一步")).toBe(true);
		} finally {
			cleanup();
		}
	});

	it("已批准的计划文件优先于内嵌计划；两样都取不到时不带材料", async () => {
		const { path: directory, cleanup } = createTempDir("fallback-handover-material-");
		try {
			const planPath = join(directory, "plan.md");
			await writeFile(planPath, "# 已批准的计划\n");
			const baseMaterial = {
				taskTitle: "t",
				taskPrompt: "p",
				sourceTaskConversationSessionId: "task-a",
				sourceAgentId: "claude",
				sourceNativeConversationSessionId: "n",
				workspacePath: directory,
				currentWorkPhaseGoal: null,
				transcriptReferences: [],
				workspaceGitStatus: null,
				workspaceHeadCommit: null,
				missingMaterialDescriptions: [],
				userContextNotes: "",
			};
			const card = {
				id: "task-a",
				title: "t",
				prompt: "p",
				startInPlanMode: false,
				baseRef: "main",
				createdAt: 1,
				updatedAt: 1,
			};
			const summary = { taskId: "task-a", agentId: "claude" } as RuntimeTaskSessionSummary;
			const collected = await collectPeerTaskMainSessionFallbackHandoverMaterial({
				workspaceId: "ws",
				card,
				mainSessionSummary: summary,
				workspacePath: directory,
				collectMaterial: async () => ({
					...baseMaterial,
					planReferences: [
						{ absolutePath: join(directory, "missing.md"), approvalStatus: "approved", evidenceDescription: "" },
						{ absolutePath: planPath, approvalStatus: "approved", evidenceDescription: "" },
					],
					embeddedPlanReferences: [{ text: "内嵌计划", sourceReference: "r", approvalStatus: "unconfirmed" }],
					lastAgentMessage: { text: "最后一条回复", sourceReference: "r" },
				}),
			});
			expect(collected).toEqual({
				sourceTaskConversationSessionId: "task-a",
				planText: "# 已批准的计划",
				lastAgentMessageText: "最后一条回复",
			});
			const embedded = await collectPeerTaskMainSessionFallbackHandoverMaterial({
				workspaceId: "ws",
				card,
				mainSessionSummary: summary,
				workspacePath: directory,
				collectMaterial: async () => ({
					...baseMaterial,
					planReferences: [],
					embeddedPlanReferences: [{ text: "内嵌计划", sourceReference: "r", approvalStatus: "unconfirmed" }],
					lastAgentMessage: null,
				}),
			});
			expect(embedded).toMatchObject({ planText: "内嵌计划", lastAgentMessageText: null });
			const nothing = await collectPeerTaskMainSessionFallbackHandoverMaterial({
				workspaceId: "ws",
				card,
				mainSessionSummary: summary,
				workspacePath: directory,
				collectMaterial: async () => ({ ...baseMaterial, planReferences: [], lastAgentMessage: null }),
			});
			expect(nothing).toBeNull();
		} finally {
			cleanup();
		}
	});
});
