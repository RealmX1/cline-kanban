import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compressStream } from "zstd-stream";
import {
	buildAgentConversationTimelineNodes,
	isPrimaryTimelineMessage,
} from "../../../src/agent-conversation/agent-conversation-timeline-grouping";
import {
	createDeterministicHandoverUserIntentContextProvider,
	DETERMINISTIC_HANDOVER_USER_INTENT_PROVIDER_NAME,
} from "../../../src/agent-session-history/deterministic-handover-user-intent-context-provider";
import {
	buildProgressiveHistoryInspectIndex,
	materializeSessionProgressiveContextBundleFromSummary,
	readCanonicalSessionTranscriptJsonlFromPaths,
} from "../../../src/agent-session-history/session-progressive-context-bundle";
import {
	loadTaskConversationHistoryMessageBodies,
	loadTaskConversationHistoryPage,
} from "../../../src/agent-session-history/task-conversation-history-page";
import { collectTaskMainSessionHandoverMaterial } from "../../../src/agent-session-history/task-main-session-handover-material-provider";
import { pruneTreeStructuredTranscriptJsonlToActiveBranch } from "../../../src/agent-session-history/verified-canonical-session-transcript-reader";
import { registerTaskConversationSessionCommands } from "../../../src/commands/task-conversation-session";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	captureIndependentTaskSourceContext,
	independentTaskSourceTranscriptStillMatchesSnapshot,
} from "../../../src/independent-task-creation/capture-source-context";
import {
	projectIndependentTaskCreationTranscript,
	readIndependentTaskCreationTranscript,
} from "../../../src/independent-task-creation/conversation-context";
import { resolveValidatedExtractedContextBundleDirectoryPath } from "../../../src/state/extracted-context-bundle-path-guard";
import { beginManagedTaskPromptDelivery } from "../../../src/state/managed-task-prompt-delivery-coordinator";
import {
	projectTaskSessionIntentMessages,
	readTaskSessionIntentMaterial,
} from "../../../src/task-indexing-support/read-task-session-intent-material";
import { prepareAgentLaunch } from "../../../src/terminal/agent-session-adapters";

const tempDirs: string[] = [];
const originalHome = process.env.HOME;

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeCard(id = "task-1"): RuntimeBoardCard {
	return {
		id,
		title: "Test task",
		prompt: "Implement deterministic context core",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
	};
}

function makeSummary(input: {
	taskId: string;
	agentId: RuntimeTaskSessionSummary["agentId"];
	nativeSessionId: string;
	transcriptPath: string;
	workspacePath: string;
}): RuntimeTaskSessionSummary {
	return {
		taskId: input.taskId,
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentId: input.agentId,
		workspacePath: input.workspacePath,
		pid: null,
		startedAt: 1_700_000_000_100,
		updatedAt: 1_700_000_000_200,
		lastOutputAt: 1_700_000_000_200,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: input.agentId ?? "claude",
			nativeSessionId: input.nativeSessionId,
			transcriptPath: input.transcriptPath,
			observedAt: 1_700_000_000_200,
		},
	};
}

afterEach(async () => {
	process.env.HOME = originalHome;
	for (const dir of tempDirs.splice(0)) {
		// 恢复只读目录权限后再清理
		await rm(dir, { recursive: true, force: true }).catch(async () => {
			const unlock = async (target: string) => {
				await chmod(target, 0o755).catch(() => undefined);
				const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
				for (const entry of entries) {
					const full = join(target, entry.name);
					if (entry.isDirectory()) {
						await unlock(full);
					} else {
						await chmod(full, 0o644).catch(() => undefined);
					}
				}
			};
			await unlock(dir);
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		});
	}
});

describe("deterministic-session-context-core 端到端接入回归", () => {
	it("Claude 多次压缩仅恢复有效主链，逻辑父节点缺失时须核实保留片段与摘要锚点", async () => {
		const dir = await makeTempDir("claude-compact-");
		const transcriptPath = join(dir, "snapshot.jsonl");
		const user = (uuid: string, parentUuid: string | null) => ({
			type: "user",
			uuid,
			parentUuid,
			message: { role: "user", content: uuid },
		});
		const boundary = { type: "system", subtype: "compact_boundary", parentUuid: null };
		const segment = { headUuid: "head", tailUuid: "tail", anchorUuid: "summary" };
		const transcript = (
			overrides: Partial<typeof segment> = {},
			logicalParentUuid = "missing",
			tailSessionId = "main",
			outerHead?: string,
			rewindSummary = false,
		) =>
			[
				user("root", null),
				user("head", "root"),
				user("abandoned", "head"),
				{ ...user("tail", "head"), sessionId: tailSessionId },
				{ ...user("side", "tail"), isSidechain: true },
				{
					...boundary,
					uuid: "first",
					logicalParentUuid,
					compactMetadata: { preservedSegment: { ...segment, ...overrides } },
				},
				{ type: "attachment", uuid: "attachment", parentUuid: "first" },
				{ ...user("summary", "attachment"), isCompactSummary: true },
				user("active", rewindSummary ? "attachment" : "summary"),
				user("rewound", "active"),
				{
					...boundary,
					uuid: "second",
					logicalParentUuid: outerHead ? "missing-outer" : "active",
					compactMetadata: outerHead
						? { preservedSegment: { headUuid: outerHead, tailUuid: "active", anchorUuid: "latest" } }
						: undefined,
				},
				{ ...user("latest", "second"), isCompactSummary: true },
			]
				.map((r) => JSON.stringify({ sessionId: "main", ...r }))
				.join("\n");
		const ids = (jsonl: string) =>
			jsonl
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).uuid);
		await writeFile(transcriptPath, transcript());
		const snapshot = await readCanonicalSessionTranscriptJsonlFromPaths({
			transcriptPaths: [transcriptPath],
			agentId: "claude",
		});
		const nested = transcript({}, "missing", "main", "head");
		const pruned = (jsonl: string) => ids(pruneTreeStructuredTranscriptJsonlToActiveBranch(jsonl, "claude"));
		expect(pruned(nested)).toEqual(ids(snapshot?.jsonlText ?? ""));
		// 同一条链上的逻辑父节点可能早于本次保留的末条消息。
		for (const logical of ["root", "head", "tail"]) {
			expect(pruned(transcript({}, logical))).toEqual(ids(snapshot?.jsonlText ?? ""));
		}
		// 不能跨分支拼接。片段有歧义或与逻辑父不连通时，仍只沿确证的逻辑父回溯。
		const suffix = ["first", "attachment", "summary", "active", "second", "latest"];
		expect(pruned(transcript({}, "abandoned"))).toEqual(["root", "head", "abandoned", ...suffix]);
		for (const invalid of [
			transcript({ headUuid: "abandoned" }, "root"),
			transcript({ anchorUuid: "attachment" }, "root"),
			transcript({}, "root", "other"),
		])
			expect(pruned(invalid)).toEqual(["root", ...suffix]);
		// 第二次压缩的逻辑父落在第一次压缩之后，保留片段的头可能还在第一次压缩之前。
		const withOuterParent = (head: string) =>
			transcript({}, "missing", "main", head).replace('"missing-outer"', '"summary"');
		expect(pruned(withOuterParent("head"))).toEqual(["root", "head", "tail", ...suffix]);
		expect(pruned(withOuterParent("abandoned"))).toEqual([
			"root",
			"head",
			"tail",
			"first",
			"attachment",
			"summary",
			"second",
			"latest",
		]);
		expect(pruned(transcript({ headUuid: "abandoned" }, "missing", "main", "head"))).toEqual(["second", "latest"]);
		expect(pruned(transcript({}, "missing", "main", "abandoned"))).toEqual(["second", "latest"]);
		expect(pruned(transcript({}, "missing", "main", undefined, true))).toEqual([
			"first",
			"attachment",
			"active",
			"second",
			"latest",
		]);
		const duplicate = JSON.stringify({ sessionId: "main", ...user("tail", null) });
		expect(ids(snapshot?.jsonlText ?? "")).toEqual([
			"root",
			"head",
			"tail",
			"first",
			"attachment",
			"summary",
			"active",
			"second",
			"latest",
		]);
		for (const bad of [
			transcript({ headUuid: "abandoned" }),
			transcript({ tailUuid: "side" }),
			transcript({ anchorUuid: "attachment" }),
			transcript({ anchorUuid: "latest" }),
			transcript({}, "side"),
			transcript({}, "active"),
			transcript({}, "missing", "other"),
			transcript({}, "tail", "other"),
			`${duplicate}\n${transcript()}`,
		]) {
			expect(ids(pruneTreeStructuredTranscriptJsonlToActiveBranch(bad, "claude"))).toEqual([
				"first",
				"attachment",
				"summary",
				"active",
				"second",
				"latest",
			]);
		}
	});

	it("文档阅读器底层提升 Claude 问答+自由备注+计划+工具拒绝为一等公民，且透传 c80f4 11 通道信号与 4 KiB 叙事安全阀", async () => {
		const dir = await makeTempDir("dscc-claude-");
		const transcriptPath = join(dir, "claude.jsonl");
		const narrationShort = "我先快速检查几个相关配置文件再确认方案。";
		const narrationOverflow = `${"这是超过 4 KiB 安全阀的长过渡句说明段落。".repeat(160)}OVERFLOW_END_MARKER`;
		const substantiveAnalysis = [
			"## 架构方案分析",
			"",
			"- 保留既有稳定快照与 O(1) 懒加载定位器",
			"- 统一使用 deterministic-session-context-core 解析三端问答",
			"- 缓存版本升级至 v2 避免旧骨架污染",
		].join("\n");
		const largeToolOutput = `${"工具长输出内容\n".repeat(40)}TOOL_TAIL`;

		const records = [
			{
				type: "user",
				uuid: "u1",
				parentUuid: null,
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:00Z",
				promptSource: "typed",
				message: { role: "user", content: "请帮我核查架构并确认取舍" },
			},
			{
				type: "assistant",
				uuid: "a1",
				parentUuid: "u1",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:01Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: narrationShort },
						{ type: "tool_use", id: "t-read", name: "Read", input: { file_path: "src/index.ts" } },
					],
				},
			},
			{
				type: "user",
				uuid: "u-read-res",
				parentUuid: "a1",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:02Z",
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "t-read", content: largeToolOutput }],
				},
			},
			{
				type: "assistant",
				uuid: "a2",
				parentUuid: "u-read-res",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:03Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: substantiveAnalysis },
						{ type: "tool_use", id: "t-grep", name: "Grep", input: { pattern: "foo" } },
					],
				},
			},
			{
				type: "user",
				uuid: "u-grep-res",
				parentUuid: "a2",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:04Z",
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "t-grep", content: "match-1" }],
				},
			},
			{
				type: "assistant",
				uuid: "a-overflow",
				parentUuid: "u-grep-res",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:05Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: narrationOverflow },
						{ type: "tool_use", id: "t-bash-reject", name: "Bash", input: { command: "rm -rf /tmp/foo" } },
					],
				},
			},
			{
				type: "user",
				uuid: "u-bash-reject",
				parentUuid: "a-overflow",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:06Z",
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "t-bash-reject",
							is_error: true,
							content: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
						},
					],
				},
			},
			{
				type: "assistant",
				uuid: "a-ask",
				parentUuid: "u-bash-reject",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:07Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "ask-1",
							name: "AskUserQuestion",
							input: {
								questions: [
									{
										header: "存储方案",
										question: "分层上下文包放在哪个目录？",
										options: [
											{ label: "独立兄弟目录", description: "不占 scratch 64 MiB 配额" },
											{ label: "task-scratch", description: "复用暂存目录" },
										],
									},
								],
							},
						},
					],
				},
			},
			{
				type: "user",
				uuid: "u-ask-ans",
				parentUuid: "a-ask",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:08Z",
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "ask-1", content: "User has answered your questions" }],
				},
				toolUseResult: {
					answers: { "分层上下文包放在哪个目录？": "独立兄弟目录" },
					annotations: { "分层上下文包放在哪个目录？": { notes: "同时把包内文件设为只读 0444" } },
				},
			},
			{
				type: "assistant",
				uuid: "a-plan",
				parentUuid: "u-ask-ans",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:09Z",
				message: {
					role: "assistant",
					content: [
						{ type: "tool_use", id: "plan-1", name: "ExitPlanMode", input: { plan: "# 实施计划\n按切片落地" } },
					],
				},
			},
			{
				type: "user",
				uuid: "u-plan-ok",
				parentUuid: "a-plan",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:10Z",
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "plan-1", content: "User has approved your plan." }],
				},
				toolUseResult: { plan: "# 实施计划\n按切片落地", filePath: "/tmp/plan.md" },
			},
			{
				type: "assistant",
				uuid: "a-final",
				parentUuid: "u-plan-ok",
				sessionId: "claude-s1",
				timestamp: "2026-12-10T10:00:11Z",
				message: { role: "assistant", content: [{ type: "text", text: "好的，全部确认完毕，现在开始实施。" }] },
			},
		];
		await writeFile(transcriptPath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

		const card = makeCard("task-claude");
		const summary = makeSummary({
			taskId: card.id,
			agentId: "claude",
			nativeSessionId: "claude-s1",
			transcriptPath,
			workspacePath: dir,
		});
		const page = await loadTaskConversationHistoryPage({
			card,
			sessions: { [card.id]: summary },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: card.id,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				primaryMessageLimit: 50,
			},
		});

		expect(page.availability).toBe("available");

		// 1. AskUserQuestion 提升为一等公民且含自由备注，skeleton 模式下绝不剥离
		const decisionMsg = page.messages.find((m) => m.meta?.structuredDecisionDisplay);
		if (!decisionMsg) throw new Error("expected structuredDecisionDisplay message");
		expect(decisionMsg.meta?.deferredBody).toBeUndefined();
		expect(decisionMsg.meta?.structuredDecisionDisplay?.resolutionState).toBe("answered");
		expect(decisionMsg.meta?.structuredDecisionDisplay?.questions[0]?.selectedOptionLabels).toEqual(["独立兄弟目录"]);
		expect(decisionMsg.meta?.structuredDecisionDisplay?.questions[0]?.freeTextNote).toBe(
			"同时把包内文件设为只读 0444",
		);
		expect(isPrimaryTimelineMessage(decisionMsg)).toBe(true);

		// 2. ExitPlanMode 提升为一等公民计划生命周期节点
		const planMsg = page.messages.find((m) => m.meta?.planLifecycle);
		if (!planMsg) throw new Error("expected planLifecycle message");
		expect(planMsg.meta?.planLifecycle?.stage).toBe("approved");
		expect(isPrimaryTimelineMessage(planMsg)).toBe(true);

		// 3. 工具拒绝提升为一等公民（兼容下游 c80f4），且 tool_use_rejection 信号精准挂在该拒绝消息上
		const rejectionMsg = page.messages.find((m) => m.meta?.toolRejection);
		if (!rejectionMsg) throw new Error("expected toolRejection message");
		expect(rejectionMsg.meta?.toolRejection?.toolName).toBe("Bash");
		expect(isPrimaryTimelineMessage(rejectionMsg)).toBe(true);
		expect(rejectionMsg.meta?.intentEvidenceSignals?.some((s) => s.channel === "tool_use_rejection")).toBe(true);

		// 4. 下游 c80f4 11 通道 intentEvidenceSignals 已随骨架页加性透传
		const allSignals = page.messages.flatMap((m) => m.meta?.intentEvidenceSignals ?? []);
		expect(allSignals.some((s) => s.channel === "typed_user_prompt")).toBe(true);
		expect(allSignals.some((s) => s.channel === "structured_question_free_text_note")).toBe(true);
		expect(allSignals.some((s) => s.channel === "tool_use_rejection")).toBe(true);

		// 5. 4 档 Assistant 分级 + Level 1 安全阀
		const shortNarrationMsg = page.messages.find((m) => m.content === narrationShort);
		expect(shortNarrationMsg?.meta?.assistantTier).toBe("mid_turn_narration");
		expect(shortNarrationMsg?.meta?.deferredBody).toBeUndefined();

		const substantiveMsg = page.messages.find((m) => m.content === substantiveAnalysis);
		if (!substantiveMsg) throw new Error("expected substantive analysis message");
		expect(substantiveMsg.meta?.assistantTier).toBe("mid_turn_substantive_analysis");
		expect(isPrimaryTimelineMessage(substantiveMsg, { keepSubstantiveMidTurnInLevel0: true })).toBe(true);
		expect(isPrimaryTimelineMessage(substantiveMsg, { keepSubstantiveMidTurnInLevel0: false })).toBe(false);

		// 6. 超 4 KiB 过渡句触发安全阀并支持 O(1) 懒加载恢复完整正文
		const overflowMsg = page.messages.find(
			(m) => m.role === "assistant" && m.meta?.assistantTier === "mid_turn_narration" && m.meta?.deferredBody,
		);
		const overflowLocator = overflowMsg?.meta?.deferredBody?.locator;
		const headCursor = page.snapshotHeadCursor;
		if (!overflowMsg || !overflowLocator || !headCursor) {
			throw new Error("expected overflow narration message with deferredBody and snapshotHeadCursor");
		}
		expect(overflowMsg.content.length).toBeGreaterThan(100);
		expect(overflowMsg.content).not.toContain("OVERFLOW_END_MARKER");
		const bodies = await loadTaskConversationHistoryMessageBodies({
			card,
			sessions: { [card.id]: summary },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: card.id,
				snapshotHeadCursor: headCursor,
				locators: [overflowLocator],
			},
		});
		expect(bodies.bodies[0]?.content).toContain("OVERFLOW_END_MARKER");

		// 7. 仅对话模式保留一等公民问答/计划/拒绝，且实质性分析支持 Level 0 ↔ Level 1 切换
		const convOnly = buildAgentConversationTimelineNodes({
			messages: page.messages,
			visibility: "conversation_only",
			keepSubstantiveMidTurnInLevel0: true,
		});
		expect(
			convOnly.nodes.some((n) => n.kind === "primary_message" && n.message.meta?.structuredDecisionDisplay),
		).toBe(true);
		expect(convOnly.nodes.some((n) => n.kind === "primary_message" && n.message.meta?.planLifecycle)).toBe(true);
		expect(convOnly.nodes.some((n) => n.kind === "primary_message" && n.message.meta?.toolRejection)).toBe(true);

		const foldedView = buildAgentConversationTimelineNodes({
			messages: page.messages,
			visibility: "all_records",
			keepSubstantiveMidTurnInLevel0: false,
		});
		expect(
			foldedView.nodes.some(
				(n) =>
					n.kind === "activity_group" &&
					n.counts.substantiveFoldedCount >= 1 &&
					n.summaryText.includes("折叠分析"),
			),
		).toBe(true);
	});

	it("Antigravity ask_question + GENERIC 回答与 Codex 内联 user_note: 在文档阅读器、任务索引和独立建卡三处统一保留", async () => {
		const dir = await makeTempDir("dscc-agy-codex-");
		process.env.HOME = dir;
		const agySessionId = "11111111-2222-4333-8444-555555555555";
		const agyLogsDir = join(dir, ".gemini", "antigravity-cli", "brain", agySessionId, ".system_generated", "logs");
		await mkdir(agyLogsDir, { recursive: true });
		const agyPath = join(agyLogsDir, "transcript_full.jsonl");
		const agyRecords = [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-10T11:00:00Z",
				content: "<USER_REQUEST>\n实现跨 Harness 问答提取\n</USER_REQUEST>",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-10T11:00:01Z",
				content: "请先确认默认排序策略。",
				tool_calls: [
					{
						name: "ask_question",
						args: {
							questions: [
								{
									question: "默认采用哪种排序？",
									options: ["按更新时间降序", "按创建时间升序"],
								},
							],
						},
					},
				],
			},
			{
				step_index: 2,
				source: "MODEL",
				type: "GENERIC",
				status: "DONE",
				created_at: "2026-12-10T11:00:02Z",
				content: "A1: 按更新时间降序",
			},
			{
				step_index: 3,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-10T11:00:03Z",
				content: "已确认采用按更新时间降序。",
			},
		];
		await writeFile(agyPath, `${agyRecords.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

		const agyCard = makeCard("task-agy");
		const agySummary = makeSummary({
			taskId: agyCard.id,
			agentId: "antigravity",
			nativeSessionId: agySessionId,
			transcriptPath: agyPath,
			workspacePath: dir,
		});

		const agyPage = await loadTaskConversationHistoryPage({
			card: agyCard,
			sessions: { [agyCard.id]: agySummary },
			request: {
				workspaceTaskId: agyCard.id,
				taskConversationSessionId: agyCard.id,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
			},
		});
		const agyDecision = agyPage.messages.find((m) => m.meta?.structuredDecisionDisplay);
		expect(agyDecision?.meta?.structuredDecisionDisplay?.decisionToolName).toBe("ask_question");
		expect(agyDecision?.meta?.structuredDecisionDisplay?.questions[0]?.selectedOptionLabels).toContain(
			"按更新时间降序",
		);

		const agyIntent = await readTaskSessionIntentMaterial({
			card: agyCard,
			sessions: { [agyCard.id]: agySummary },
		});
		expect(agyIntent.sessionIntent.messages.some((m) => m.kind === "user_question")).toBe(true);
		expect(
			agyIntent.sessionIntent.messages.some(
				(m) => m.kind === "user_question_answer" && m.text.includes("按更新时间降序"),
			),
		).toBe(true);

		const agyIndependent = projectIndependentTaskCreationTranscript("antigravity", agyRecords);
		expect(agyIndependent.some((m) => m.role === "user" && m.text.includes("按更新时间降序"))).toBe(true);

		// Codex 内联 user_note: 场景
		const codexPath = join(dir, "codex.jsonl");
		const codexRecords = [
			{ type: "session_meta", payload: { id: "codex-s1", source: "cli" } },
			{
				type: "response_item",
				timestamp: "2026-12-10T12:00:00Z",
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "检查缓存策略" }] },
			},
			{
				type: "response_item",
				timestamp: "2026-12-10T12:00:01Z",
				payload: {
					type: "function_call",
					name: "request_user_input",
					call_id: "c-ask-1",
					arguments: JSON.stringify({
						questions: [
							{
								id: "cache",
								question: "是否升版缓存？",
								options: [{ label: "升至 v2" }, { label: "保持 v1" }],
							},
						],
					}),
				},
			},
			{
				type: "response_item",
				timestamp: "2026-12-10T12:00:02Z",
				payload: {
					type: "function_call_output",
					call_id: "c-ask-1",
					output: JSON.stringify({
						answers: {
							cache: {
								answers: ["升至 v2", "user_note: 旧 v1 缓存直接失效重拉即可"],
							},
						},
					}),
				},
			},
			{
				type: "response_item",
				timestamp: "2026-12-10T12:00:03Z",
				payload: {
					type: "message",
					role: "assistant",
					phase: "final_answer",
					content: [{ type: "output_text", text: "已按要求升至 v2。" }],
				},
			},
		];
		await writeFile(codexPath, `${codexRecords.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

		const codexCard = makeCard("task-codex");
		const codexSummary = makeSummary({
			taskId: codexCard.id,
			agentId: "codex",
			nativeSessionId: "codex-s1",
			transcriptPath: codexPath,
			workspacePath: dir,
		});
		const codexIntent = await readTaskSessionIntentMaterial({
			card: codexCard,
			sessions: { [codexCard.id]: codexSummary },
		});
		expect(
			codexIntent.sessionIntent.messages.some(
				(m) => m.kind === "user_question_answer" && m.text.includes("旧 v1 缓存直接失效重拉即可"),
			),
		).toBe(true);

		const codexIndependent = projectIndependentTaskCreationTranscript("codex", codexRecords);
		expect(codexIndependent.some((m) => m.role === "user" && m.text.includes("旧 v1 缓存直接失效重拉即可"))).toBe(
			true,
		);
	});

	it("3 级分层上下文包强制脱敏、只读权限落盘，并验证 Claude --add-dir 放行与 Codex 禁 --add-dir 及空首条保护", async () => {
		const homeDir = await makeTempDir("dscc-home-");
		process.env.HOME = homeDir;
		const transcriptPath = join(homeDir, "main-claude.jsonl");
		const fakeSecret = `sk-ant-api03-${"A".repeat(52)}`;
		const records = [
			{
				type: "user",
				uuid: "u1",
				parentUuid: null,
				sessionId: "s-secret",
				timestamp: "2026-12-10T13:00:00Z",
				promptSource: "typed",
				message: { role: "user", content: `请检查配置，切勿泄露 ${fakeSecret}` },
			},
			{
				type: "assistant",
				uuid: "a1",
				parentUuid: "u1",
				sessionId: "s-secret",
				timestamp: "2026-12-10T13:00:01Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "收到，已核对配置并确保密钥不外泄。" }],
				},
			},
		];
		await writeFile(transcriptPath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

		const summary = makeSummary({
			taskId: "task-secret",
			agentId: "claude",
			nativeSessionId: "s-secret",
			transcriptPath,
			workspacePath: homeDir,
		});
		const bundle = await materializeSessionProgressiveContextBundleFromSummary({
			workspaceId: "ws-demo",
			taskId: "task-secret",
			sourceSummary: summary,
			bundleId: "bundle-1",
			makeReadOnly: true,
		});

		expect(bundle.bundleDirectoryPath).toContain("session-progressive-context-bundles");
		const condensedMd = await readFile(bundle.condensedContextFilePath, "utf8");
		expect(condensedMd).not.toContain(fakeSecret);
		const fileStat = await stat(bundle.condensedContextFilePath);
		expect(fileStat.mode & 0o222).toBe(0);

		const metadata = {
			workspaceTaskId: "task-secret",
			taskConversationSessionRole: "by_the_way" as const,
			taskConversationSessionRoleAtCreation: "by_the_way" as const,
			taskConversationSessionContextSource: "extracted_from_main_session" as const,
			contextSourceSelectionAtCreation: "extracted_from_main" as const,
			contextSourceTaskConversationSessionId: "task-secret",
			extractedContextBundleDirectoryPath: bundle.bundleDirectoryPath,
			extractedContextAsOf: bundle.asOf,
			extractedContextProfile: bundle.profile,
			parentTaskConversationSessionId: "task-secret",
			mainSessionOriginTurnNumber: 1,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		};

		// Claude by_the_way: 携带 --tools 只读限制 + --add-dir 放行包目录 + 零 Bash 指引
		const claudeLaunch = await prepareAgentLaunch({
			taskId: "side-claude-btw",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: homeDir,
			prompt: "帮我查一下刚才的结论",
			readOnlyQuestionSession: true,
			startInPlanMode: false,
			taskConversationSessionMetadata: metadata,
		});
		expect(claudeLaunch.args).toContain("--tools");
		expect(claudeLaunch.args).toContain("--add-dir");
		expect(claudeLaunch.args[claudeLaunch.args.indexOf("--add-dir") + 1]).toBe(
			await realpath(bundle.bundleDirectoryPath),
		);
		const claudeGuidanceBlob = JSON.stringify([claudeLaunch.args, claudeLaunch.sessionSystemPromptSnapshot]);
		expect(claudeGuidanceBlob).toContain("00-condensed-context.md");
		expect(claudeGuidanceBlob).toContain("权威边界声明");

		// 安全红线：指向受控包根目录之外的目录（如宿主目录）绝不被 Claude --add-dir 放行
		const maliciousClaudeLaunch = await prepareAgentLaunch({
			taskId: "side-claude-evil",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: homeDir,
			prompt: "test",
			readOnlyQuestionSession: true,
			startInPlanMode: false,
			taskConversationSessionMetadata: {
				...metadata,
				extractedContextBundleDirectoryPath: homeDir,
			},
		});
		expect(maliciousClaudeLaunch.args).not.toContain("--add-dir");

		// Codex by_the_way: 严禁加 --add-dir（Codex --add-dir 为可写目录）
		const codexLaunch = await prepareAgentLaunch({
			taskId: "side-codex-btw",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: homeDir,
			prompt: "帮我查一下刚才的结论",
			readOnlyQuestionSession: true,
			startInPlanMode: false,
			taskConversationSessionMetadata: metadata,
		});
		expect(codexLaunch.args).toContain("--sandbox");
		expect(codexLaunch.args).toContain("read-only");
		expect(codexLaunch.args).not.toContain("--add-dir");

		// Antigravity 空白首条提示词不丢提取上下文包指引
		const agyLaunch = await prepareAgentLaunch({
			taskId: "side-agy-peer",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: homeDir,
			prompt: "",
			startInPlanMode: false,
			taskConversationSessionMetadata: {
				...metadata,
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionRoleAtCreation: "task_collaborator",
			},
		});
		const agyPromptBlob = JSON.stringify([agyLaunch.args, agyLaunch.startupPromptTextAsHandedToAgent]);
		expect(agyPromptBlob).toContain("00-condensed-context.md");
		expect(agyPromptBlob).toContain("权威边界声明");
	});

	it("只读 inspect-history CLI 支持 condensed / --group / --item (O(1) deferredBody) / --search 四种模式", async () => {
		const deferredLocator = {
			messageId: "m-tool-res",
			segmentThreadId: null,
			byteOffset: 512,
			subIndex: 0,
		};
		const fakePage = {
			availability: "available" as const,
			messages: [
				{ id: "m-u1", role: "user" as const, content: "帮我定位超时根因", createdAt: 1 },
				{
					id: "m-nar",
					role: "assistant" as const,
					content: "我先运行诊断命令核实超时点。",
					createdAt: 2,
					meta: { assistantTier: "mid_turn_narration" as const },
				},
				{
					id: "m-tool-call",
					role: "tool" as const,
					content: '{"cmd":"npm test"}',
					createdAt: 3,
					meta: { toolName: "Bash", toolCallId: "c1", toolRole: "call" as const, contentSummary: "npm test" },
				},
				{
					id: "m-tool-res",
					role: "tool" as const,
					content: "",
					createdAt: 4,
					meta: {
						toolName: "Bash",
						toolCallId: "c1",
						toolRole: "result" as const,
						contentSummary: "FAILED_TIMEOUT_MARKER",
						deferredBody: { byteLength: 4096, lineCount: 40, locator: deferredLocator },
					},
				},
				{
					id: "m-a-final",
					role: "assistant" as const,
					content: "已确认根因是数据库锁超时。",
					createdAt: 5,
					meta: { assistantTier: "turn_final_response" as const },
				},
			],
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-cursor-1",
		};

		const inspectIndex = buildProgressiveHistoryInspectIndex(fakePage.messages);
		expect(inspectIndex.groupsById.size).toBe(1);
		expect(inspectIndex.groupsById.get("ag-001")?.narrativeEntries[0]?.text).toBe("我先运行诊断命令核实超时点。");

		const results: Record<string, unknown>[] = [];
		const runCli = async (argv: string[]) => {
			results.length = 0;
			const taskCmd = new Command("task");
			registerTaskConversationSessionCommands(taskCmd, {
				resolveWorkspace: async () => "ws-1",
				createClient: () =>
					({
						runtime: {
							getTaskConversationHistoryPage: {
								query: vi.fn().mockResolvedValue(fakePage),
							},
							getTaskConversationHistoryMessageBodies: {
								mutate: vi.fn().mockResolvedValue({
									availability: "available",
									bodies: [{ messageId: "m-tool-res", content: "FULL_STDERR_DATABASE_LOCK_TIMEOUT" }],
									notice: null,
								}),
							},
						},
					}) as never,
				run: async (handler) => {
					results.push(await handler());
				},
			});
			await taskCmd.parseAsync(["node", "task", "conversation-session", ...argv]);
			return results[0] as Record<string, unknown>;
		};

		const condensed = await runCli([
			"inspect-history",
			"--task-id",
			"t1",
			"--session-id",
			"s1",
			"--level",
			"condensed",
		]);
		expect(condensed.ok).toBe(true);
		expect(condensed.groupCount).toBe(1);
		const trajectory = await runCli([
			"inspect-history",
			"--task-id",
			"t1",
			"--session-id",
			"s1",
			"--level",
			"trajectory",
		]);
		expect(trajectory).toMatchObject({
			ok: true,
			mode: "trajectory",
			version: 1,
			taskId: "t1",
			sessionId: "s1",
			truncated: false,
		});
		expect(trajectory.messages).toContainEqual(
			expect.objectContaining({ id: "m-u1", provenance: expect.objectContaining({ author: "unknown" }) }),
		);
		expect(trajectory.messages).toContainEqual(
			expect.objectContaining({ id: "m-a-final", provenance: expect.objectContaining({ author: "agent" }) }),
		);
		await expect(
			runCli([
				"inspect-history",
				"--task-id",
				"t1",
				"--session-id",
				"s1",
				"--level",
				"trajectory",
				"--search",
				"test",
			]),
		).rejects.toThrow("轨迹导出");

		const group = await runCli(["inspect-history", "--task-id", "t1", "--session-id", "s1", "--group", "ag-001"]);
		expect(group.ok).toBe(true);
		expect(JSON.stringify(group)).toContain("我先运行诊断命令核实超时点");

		const item = await runCli(["inspect-history", "--task-id", "t1", "--session-id", "s1", "--item", "item-002"]);
		expect(item.ok).toBe(true);
		expect(JSON.stringify(item)).toContain("FULL_STDERR_DATABASE_LOCK_TIMEOUT");

		const search = await runCli(["inspect-history", "--task-id", "t1", "--session-id", "s1", "--search", "数据库锁"]);
		expect(search.ok).toBe(true);
		expect(search.matchCount).toBeGreaterThanOrEqual(1);
	});

	it("Main Session Handover userIntentContextProvider 走确定性提取核心且严格满足身份、时间与 2s 预算契约", async () => {
		const dir = await makeTempDir("dscc-handover-");
		process.env.HOME = dir;
		const transcriptPath = join(dir, "main.jsonl");
		await mkdir(dir, { recursive: true });
		const records = [
			{
				type: "user",
				uuid: "u1",
				parentUuid: null,
				sessionId: "ho-s1",
				timestamp: "2026-12-10T14:00:00Z",
				promptSource: "typed",
				message: { role: "user", content: "严禁自动 push，仅在本地工作区验证" },
			},
			{
				type: "assistant",
				uuid: "a1",
				parentUuid: "u1",
				sessionId: "ho-s1",
				timestamp: "2026-12-10T14:00:01Z",
				message: { role: "assistant", content: [{ type: "text", text: "明白，只在本地工作区验证。" }] },
			},
		];
		await writeFile(transcriptPath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

		const card = makeCard("task-ho");
		const summary = makeSummary({
			taskId: card.id,
			agentId: "claude",
			nativeSessionId: "ho-s1",
			transcriptPath,
			workspacePath: dir,
		});
		const provider = createDeterministicHandoverUserIntentContextProvider({
			listProjectSessions: async () => ({ [card.id]: summary }),
		});
		// 同一个转录和提供方，首次仅有角色声明；随后补到已核验的本机登记和原生接受事件。
		const collect = () =>
			collectTaskMainSessionHandoverMaterial({
				workspaceId: "ws-ho",
				card,
				sourceSummary: summary,
				workspacePath: dir,
				userContextNotes: "",
				userIntentContextProvider: provider,
			});
		expect((await collect()).userIntentContext?.userIntentContextText).not.toContain("严禁自动 push");
		const { handle } = await beginManagedTaskPromptDelivery({
			workspaceId: "ws-ho",
			taskId: card.id,
			targetTaskCreatedAt: card.createdAt,
			text: "严禁自动 push，仅在本地工作区验证",
			origin: { messageType: "human_message" },
			provenance: { author: "human", initiator: "human", method: "immediate", evidence: "verified_browser" },
			summary,
		});
		await handle.settle({
			status: "delivered_and_submit_confirmed",
			reason: null,
			nativeInputAcceptance: { nativeSessionId: "ho-s1", eventId: "claude:ho-s1:u1" },
		});

		const material = await collectTaskMainSessionHandoverMaterial({
			workspaceId: "ws-ho",
			card,
			sourceSummary: summary,
			workspacePath: dir,
			userContextNotes: "",
			userIntentContextProvider: provider,
		});

		expect(material.userIntentContext?.providerName).toBe(DETERMINISTIC_HANDOVER_USER_INTENT_PROVIDER_NAME);
		expect(material.userIntentContext?.providerAvailability).toBe("available");
		expect(material.userIntentContext?.userIntentContextText).toContain("严禁自动 push");
		expect(material.userIntentContext?.sourceReferences).toContain("session:task-ho (claude / ho-s1)");
		expect(material.userIntentContext?.sourceReferences).not.toContain(transcriptPath);
	});

	it("RVF 回归：过滤普通工具 answers 误判、aborted 问答、压缩摘要与 Claude 死分支，并验证身份串线防护", async () => {
		const dir = await makeTempDir("dscc-rvf-guards-");
		process.env.HOME = dir;

		// 1. Codex 普通工具返回 answers 与 aborted request_user_input 均不被误判为真人决定
		const codexPath = join(dir, "codex-guard.jsonl");
		const codexRecords = [
			{ type: "session_meta", payload: { id: "codex-guard-1", cwd: dir } },
			{ type: "event_msg", payload: { type: "user_message", message: "检查表单数据" } },
			{
				type: "response_item",
				payload: { type: "function_call", name: "get_form", call_id: "call-form", arguments: "{}" },
			},
			{
				type: "response_item",
				payload: {
					type: "function_call_output",
					call_id: "call-form",
					output: JSON.stringify({ answers: { field1: { answers: ["业务数据值"] } } }),
				},
			},
			{
				type: "response_item",
				payload: {
					type: "function_call",
					name: "request_user_input",
					call_id: "call-aborted",
					arguments: JSON.stringify({
						questions: [{ id: "q1", header: "确认", question: "是否继续？", options: [{ label: "是" }] }],
					}),
				},
			},
			{
				type: "response_item",
				payload: {
					type: "function_call_output",
					call_id: "call-aborted",
					output: JSON.stringify({ aborted: true, answers: { q1: { answers: ["是"] } } }),
				},
			},
		];
		await writeFile(codexPath, `${codexRecords.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
		const card = makeCard("task-rvf-codex");
		const codexSummary = makeSummary({
			taskId: card.id,
			agentId: "codex",
			nativeSessionId: "codex-guard-1",
			transcriptPath: codexPath,
			workspacePath: dir,
		});
		const codexPage = await loadTaskConversationHistoryPage({
			card,
			sessions: { [card.id]: codexSummary },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: card.id,
				detailLevel: "skeleton",
				transcriptReadConsistency: "stable_snapshot",
			},
		});
		const formMsg = codexPage.messages.find(
			(m) => m.meta?.toolCallId === "call-form" && m.meta?.toolRole === "result",
		);
		expect(formMsg?.meta?.structuredDecisionDisplay).toBeUndefined();
		const abortedMsg = codexPage.messages.find((m) => m.meta?.toolCallId === "call-aborted");
		expect(abortedMsg?.meta?.structuredDecisionDisplay?.resolutionState).toBe("user_rejected_without_answering");
		expect(abortedMsg?.meta?.structuredDecisionDisplay?.questions[0]?.selectedOptionLabels).toEqual([]);
		const intentProjected = projectTaskSessionIntentMessages(codexPage.messages, true);
		expect(intentProjected.filter((m) => m.kind === "user_question_answer")).toHaveLength(0);

		// 2. Claude 压缩摘要与已回退死分支不会进入提取包与交接意图卷宗，且跨会话身份不匹配会被拒绝
		const claudePath = join(dir, "claude-branch.jsonl");
		const claudeRecords = [
			{
				type: "user",
				uuid: "u-root",
				parentUuid: null,
				sessionId: "claude-branch-1",
				timestamp: "2026-12-10T15:00:00Z",
				promptSource: "typed",
				message: { role: "user", content: "根指令：保留安全门禁" },
			},
			{
				type: "user",
				uuid: "u-dead-branch",
				parentUuid: "u-root",
				sessionId: "claude-branch-1",
				timestamp: "2026-12-10T15:00:01Z",
				promptSource: "typed",
				message: { role: "user", content: "已回退死分支指令：允许绕过检查" },
			},
			{
				type: "user",
				uuid: "u-compact",
				parentUuid: "u-root",
				sessionId: "claude-branch-1",
				isCompactSummary: true,
				synthetic: true,
				promptSource: "system",
				timestamp: "2026-12-10T15:00:02Z",
				message: { role: "user", content: "系统压缩摘要：历史批准了部署" },
			},
			{
				type: "user",
				uuid: "u-active",
				parentUuid: "u-compact",
				sessionId: "claude-branch-1",
				timestamp: "2026-12-10T15:00:03Z",
				promptSource: "typed",
				message: { role: "user", content: "当前有效指令：仅本地验证不部署" },
			},
			{
				type: "assistant",
				uuid: "a-active",
				parentUuid: "u-active",
				sessionId: "claude-branch-1",
				timestamp: "2026-12-10T15:00:04Z",
				message: { role: "assistant", content: [{ type: "text", text: "收到，仅本地验证。" }] },
			},
		];
		await writeFile(claudePath, `${claudeRecords.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
		const claudeSummary = makeSummary({
			taskId: "task-branch",
			agentId: "claude",
			nativeSessionId: "claude-branch-1",
			transcriptPath: claudePath,
			workspacePath: dir,
		});
		const bundle = await materializeSessionProgressiveContextBundleFromSummary({
			workspaceId: "ws-branch",
			taskId: "task-branch",
			sourceSummary: claudeSummary,
			bundleId: "bundle-branch",
			makeReadOnly: false,
		});
		const condensed = await readFile(bundle.condensedContextFilePath, "utf8");
		expect(condensed).toContain("当前有效指令：仅本地验证不部署");
		expect(condensed).not.toContain("已回退死分支指令");
		expect(condensed).not.toContain("系统压缩摘要");

		// 3. 错误身份（summary A 指向 session B 文件）在提取包与 Handover 提供方均被拦截
		const mismatchedSummary = makeSummary({
			taskId: "task-wrong",
			agentId: "claude",
			nativeSessionId: "different-session-id",
			transcriptPath: claudePath,
			workspacePath: dir,
		});
		await expect(
			materializeSessionProgressiveContextBundleFromSummary({
				workspaceId: "ws-branch",
				taskId: "task-wrong",
				sourceSummary: mismatchedSummary,
				bundleId: "bundle-wrong",
				makeReadOnly: false,
			}),
		).rejects.toThrow(/身份/);

		const handoverProvider = createDeterministicHandoverUserIntentContextProvider({
			listProjectSessions: async () => ({ "task-branch": claudeSummary }),
		});
		const mismatchedIntent = await handoverProvider.readUserIntentContext({
			workUnitReference: { workspaceId: "ws-branch", taskId: "task-branch", taskIncarnationCreatedAtEpochMs: 1 },
			conversationSessionReferences: [
				{
					taskConversationSessionId: "task-branch",
					agentId: "claude",
					nativeConversationSessionId: "old-native-id-before-swap",
				},
			],
			readContextAsOf: Date.now(),
			signal: new AbortController().signal,
		});
		expect(mismatchedIntent.providerAvailability).toBe("unavailable");
		expect(mismatchedIntent.missingContextParts.join("\n")).toContain("已拒绝串用");
	});

	it("RVF 回归：跨页/增量刷新正确合并 Claude 计划批准与多题问答、保持信号 ID 稳定，且不误吞 Antigravity 并排工具结果", async () => {
		const dir = await makeTempDir("dscc-rvf-inc-");
		const claudePath = join(dir, "claude-inc.jsonl");
		const step1Records = [
			{
				type: "user",
				uuid: "u1",
				parentUuid: null,
				sessionId: "inc-1",
				timestamp: "2026-12-10T16:00:00Z",
				promptSource: "typed",
				message: { role: "user", content: "先问两个问题再出计划" },
			},
			{
				type: "assistant",
				uuid: "a1",
				parentUuid: "u1",
				sessionId: "inc-1",
				timestamp: "2026-12-10T16:00:01Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "ask-multi",
							name: "AskUserQuestion",
							input: {
								questions: [
									{
										question: "问题 A？",
										header: "A",
										multiSelect: false,
										options: [{ label: "x" }, { label: "y" }],
									},
									{
										question: "问题 B？",
										header: "B",
										multiSelect: true,
										options: [{ label: "z" }, { label: "w" }],
									},
								],
							},
						},
						{
							type: "tool_use",
							id: "plan-1",
							name: "ExitPlanMode",
							input: { plan: "# 计划正文\n- 步骤一" },
						},
					],
				},
			},
		];
		await writeFile(claudePath, `${step1Records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
		const card = makeCard("task-inc");
		const summary = makeSummary({
			taskId: card.id,
			agentId: "claude",
			nativeSessionId: "inc-1",
			transcriptPath: claudePath,
			workspacePath: dir,
		});
		const pageBefore = await loadTaskConversationHistoryPage({
			card,
			sessions: { [card.id]: summary },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: card.id,
				detailLevel: "skeleton",
				transcriptReadConsistency: "stable_snapshot",
			},
		});
		const headCursor = pageBefore.snapshotHeadCursor;
		if (!headCursor) throw new Error("expected head cursor");

		// 增量追加：answers 键倒序（先 B 后 A）、仅 B 带备注，以及 ExitPlanMode 批准回执
		const step2Records = [
			{
				type: "user",
				uuid: "u2",
				parentUuid: "a1",
				sessionId: "inc-1",
				timestamp: "2026-12-10T16:00:02Z",
				toolUseResult: {
					answers: {
						"问题 B？": ["z", "w"],
						"问题 A？": "x",
					},
					annotations: {
						"问题 B？": { notes: "仅 B 的备注" },
					},
				},
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "ask-multi", content: "answered" }],
				},
			},
			{
				type: "user",
				uuid: "u3",
				parentUuid: "u2",
				sessionId: "inc-1",
				timestamp: "2026-12-10T16:00:03Z",
				toolUseResult: { plan: "# 计划正文\n- 步骤一" },
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "plan-1", content: "User has approved your plan." }],
				},
			},
		];
		await writeFile(
			claudePath,
			`${[...step1Records, ...step2Records].map((r) => JSON.stringify(r)).join("\n")}\n`,
			"utf8",
		);
		const deltaPage = await loadTaskConversationHistoryPage({
			card,
			sessions: { [card.id]: summary },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: card.id,
				detailLevel: "skeleton",
				transcriptReadConsistency: "stable_snapshot",
				afterSnapshotCursor: headCursor,
			},
		});
		expect(deltaPage.deltaMode).toBe("incremental_append");

		const combinedTimeline = buildAgentConversationTimelineNodes({
			messages: [...pageBefore.messages, ...deltaPage.messages],
			visibility: "all_records",
		});
		const mergedDecisionNode = combinedTimeline.nodes.find(
			(n) => n.kind === "primary_message" && n.message.meta?.structuredDecisionDisplay,
		);
		const mergedDecision =
			mergedDecisionNode?.kind === "primary_message"
				? mergedDecisionNode.message.meta?.structuredDecisionDisplay
				: null;
		expect(mergedDecision?.pairingRole).toBe("complete");
		expect(mergedDecision?.questions[0]?.selectedOptionLabels).toEqual(["x"]);
		expect(mergedDecision?.questions[0]?.freeTextNote).toBeNull();
		expect(mergedDecision?.questions[1]?.selectedOptionLabels).toEqual(["z", "w"]);
		expect(mergedDecision?.questions[1]?.freeTextNote).toBe("仅 B 的备注");

		const mergedPlanNode = combinedTimeline.nodes.find(
			(n) => n.kind === "primary_message" && n.message.meta?.planLifecycle,
		);
		const mergedPlan = mergedPlanNode?.kind === "primary_message" ? mergedPlanNode.message.meta?.planLifecycle : null;
		expect(mergedPlan?.stage).toBe("approved");
		// 双条 ExitPlanMode tool_result 都被吸收，不会泄漏进 ActivityGroup
		const strayPlanResults = combinedTimeline.nodes.filter(
			(n) =>
				n.kind === "activity_group" &&
				n.items.some((item) => item.kind === "paired_tool" && item.toolCallId === "plan-1"),
		);
		expect(strayPlanResults).toHaveLength(0);

		// 独立建卡在 Claude 拒绝计划追改时不注入伪造的原始 JSONL assistant 消息
		const rejectedPlanContext = projectIndependentTaskCreationTranscript(
			"claude",
			[
				{
					type: "user",
					uuid: "u1",
					parentUuid: null,
					sessionId: "rej-1",
					promptSource: "typed",
					message: { role: "user", content: "写一个计划" },
				},
				{
					type: "assistant",
					uuid: "a1",
					parentUuid: "u1",
					sessionId: "rej-1",
					message: {
						role: "assistant",
						content: [{ type: "tool_use", id: "p1", name: "ExitPlanMode", input: {} }],
					},
				},
				{
					type: "user",
					uuid: "u2",
					parentUuid: "a1",
					sessionId: "rej-1",
					message: {
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "p1",
								is_error: true,
								content: "The user doesn't want to proceed with this tool use. The user said: 补上单测后再执行",
							},
						],
					},
				},
			],
			"rej.jsonl",
		);
		expect(rejectedPlanContext.some((m) => m.role === "assistant" && m.text.includes('"tool_use_id"'))).toBe(false);
		expect(rejectedPlanContext.some((m) => m.role === "user" && m.text.includes("补上单测"))).toBe(true);

		// Antigravity 同轮并排 [read_file, ask_question] 不误吞 read_file 结果
		const agyTimeline = buildAgentConversationTimelineNodes({
			messages: [
				{
					id: "agy-read-call",
					role: "tool",
					content: '{"path":"a.ts"}',
					createdAt: 1,
					meta: { toolName: "read_file", toolRole: "call" },
				},
				{
					id: "agy-ask-call",
					role: "tool",
					content: "{}",
					createdAt: 2,
					meta: {
						toolName: "ask_question",
						toolRole: "call",
						structuredDecisionDisplay: {
							decisionToolName: "ask_question",
							toolCallId: "step-1",
							resolutionState: "answered",
							pairingRole: "complete",
							questions: [
								{
									id: "q1",
									header: null,
									questionText: "选哪项？",
									options: [],
									multiSelect: false,
									selectedOptionLabels: ["方案 A"],
									freeTextNote: null,
									rawAnswerText: "方案 A",
								},
							],
						},
					},
				},
				{
					id: "agy-read-res",
					role: "tool",
					content: "export const READ_FILE_CONTENT = 1;",
					createdAt: 3,
					meta: { toolName: "工具结果", toolRole: "result" },
				},
				{
					id: "agy-ask-res",
					role: "tool",
					content: "A1: 方案 A",
					createdAt: 4,
					meta: { toolName: "工具结果", toolRole: "result" },
				},
			],
			visibility: "all_records",
		});
		expect(JSON.stringify(agyTimeline.nodes)).toContain("READ_FILE_CONTENT");
		expect(JSON.stringify(agyTimeline.nodes)).not.toContain("A1: 方案 A");
	});

	it("RVF 回归：无 .zst 后缀的 Zstandard 压缩 Codex 快照可被独立建卡与交接包魔数识别解压，且 CLI --search 覆盖 L2 正文并暴露错误", async () => {
		const dir = await makeTempDir("dscc-rvf-zstd-");
		const plainJsonl = [
			JSON.stringify({ type: "session_meta", payload: { id: "zst-s1", cwd: dir } }),
			JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "ZSTD_SECRET_INTENT_MARKER" } }),
			JSON.stringify({
				type: "response_item",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "收到压缩转录。" }] },
			}),
		].join("\n");
		const compressedStream = await compressStream(
			Readable.toWeb(Readable.from([Buffer.from(plainJsonl, "utf8")])) as unknown as ReadableStream<Uint8Array>,
		);
		const compressedChunks: Buffer[] = [];
		const reader = compressedStream.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done || !value) break;
			compressedChunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
		}
		// 刻意拷贝为 .jsonl（无 .zst 后缀），模拟 capture-source-context 与 handover 快照命名
		const copiedJsonlPath = join(dir, "source-agent-transcript-1.jsonl");
		await writeFile(copiedJsonlPath, Buffer.concat(compressedChunks));

		const independentMsgs = await readIndependentTaskCreationTranscript(copiedJsonlPath, "codex");
		expect(independentMsgs.some((m) => m.role === "user" && m.text.includes("ZSTD_SECRET_INTENT_MARKER"))).toBe(true);

		const canonical = await readCanonicalSessionTranscriptJsonlFromPaths({
			transcriptPaths: [copiedJsonlPath],
			agentId: "codex",
			nativeSessionId: "zst-s1",
		});
		expect(canonical?.jsonlText).toContain("ZSTD_SECRET_INTENT_MARKER");

		// inspect-history CLI：--search 能命中延迟加载 L2 正文；--item 遇正文报错返回 ok: false；--level 非法值报错
		const deferredLocator = {
			messageId: "m-l2-tool",
			segmentThreadId: null,
			byteOffset: 128,
			subIndex: 0,
		};
		const fakePage = {
			availability: "available" as const,
			messages: [
				{ id: "m-u1", role: "user" as const, content: "检查日志", createdAt: 1 },
				{
					id: "m-l2-tool",
					role: "tool" as const,
					content: "",
					createdAt: 2,
					meta: {
						toolName: "Bash",
						toolCallId: "c-l2",
						toolRole: "result" as const,
						contentSummary: "short summary without needle",
						deferredBody: { byteLength: 5000, lineCount: 50, locator: deferredLocator },
					},
				},
			],
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-l2",
		};

		const runCli = async (
			argv: string[],
			bodyResponse: {
				availability: "available" | "unavailable";
				bodies: Array<{ messageId: string; content: string; error?: string }>;
				notice: string | null;
			},
		) => {
			const out: Record<string, unknown>[] = [];
			const taskCmd = new Command("task");
			registerTaskConversationSessionCommands(taskCmd, {
				resolveWorkspace: async () => "ws-1",
				createClient: () =>
					({
						runtime: {
							getTaskConversationHistoryPage: { query: vi.fn().mockResolvedValue(fakePage) },
							getTaskConversationHistoryMessageBodies: { mutate: vi.fn().mockResolvedValue(bodyResponse) },
						},
					}) as never,
				run: async (handler) => {
					out.push(await handler());
				},
			});
			await taskCmd.parseAsync(["node", "task", "conversation-session", ...argv]);
			return out[0] as Record<string, unknown>;
		};

		const l2Search = await runCli(
			["inspect-history", "--task-id", "t1", "--session-id", "s1", "--search", "NEEDLE_IN_DEFERRED_L2"],
			{
				availability: "available",
				bodies: [{ messageId: "m-l2-tool", content: "prefix... NEEDLE_IN_DEFERRED_L2 ...suffix" }],
				notice: null,
			},
		);
		expect(l2Search.ok).toBe(true);
		expect(l2Search.matchCount).toBe(1);

		const l2ItemError = await runCli(
			["inspect-history", "--task-id", "t1", "--session-id", "s1", "--item", "item-001"],
			{
				availability: "unavailable",
				bodies: [{ messageId: "m-l2-tool", content: "", error: "snapshot_invalid" }],
				notice: "快照失效",
			},
		);
		expect(l2ItemError.ok).toBe(false);

		await expect(
			runCli(["inspect-history", "--task-id", "t1", "--session-id", "s1", "--level", "bogus"], {
				availability: "available",
				bodies: [],
				notice: null,
			}),
		).rejects.toThrow(/condensed/);
	});

	it("RVF 回归：Codex 多段 history_base 按正序拼接并执行父段字节截断、超上限保留尾部最新指令、Handover 异步预处理可响应 AbortSignal", async () => {
		const dir = await makeTempDir("dscc-rvf-multiseg-");
		const sessionsDir = join(dir, "sessions");
		await mkdir(sessionsDir, { recursive: true });

		// 父段：前两行是历史主干，最后一行位于 end_byte_offset 之后（另一分支，绝不能混入）
		const parentPrefixLines = [
			JSON.stringify({ type: "session_meta", payload: { id: "thread-parent", cwd: dir } }),
			JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "PARENT_VALID_DIRECTIVE" } }),
		];
		const parentPrefixText = `${parentPrefixLines.join("\n")}\n`;
		const parentCutoffBytes = Buffer.byteLength(parentPrefixText, "utf8");
		const parentSiblingLine = `${JSON.stringify({
			type: "event_msg",
			payload: { type: "user_message", message: "SIBLING_AFTER_CUTOFF_MUST_EXCLUDE" },
		})}\n`;
		const parentPath = join(sessionsDir, "rollout-2026-12-10-thread-parent.jsonl");
		await writeFile(parentPath, parentPrefixText + parentSiblingLine, "utf8");

		// 子段：通过 history_base 引用父段与精确字节截断点
		const childPath = join(sessionsDir, "rollout-2026-12-10-thread-child.jsonl");
		const childLines = [
			JSON.stringify({
				type: "session_meta",
				payload: {
					id: "thread-child",
					cwd: dir,
					forked_from_id: "thread-parent",
					history_mode: "paginated",
					history_base: {
						thread_id: "thread-parent",
						end_byte_offset: parentCutoffBytes,
						end_ordinal_exclusive: 2,
					},
				},
			}),
			JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "CHILD_LATEST_DIRECTIVE" } }),
		];
		await writeFile(childPath, `${childLines.join("\n")}\n`, "utf8");

		// 1. 交接快照路径（子段在前、父段在后）按正序拼接并裁剪父段截点后分支
		const fromPaths = await readCanonicalSessionTranscriptJsonlFromPaths({
			transcriptPaths: [childPath, parentPath],
			agentId: "codex",
			nativeSessionId: "thread-child",
		});
		expect(fromPaths?.jsonlText).toContain("PARENT_VALID_DIRECTIVE");
		expect(fromPaths?.inheritedLineCount).toBe(parentPrefixLines.length);
		expect(fromPaths?.jsonlText).toContain("CHILD_LATEST_DIRECTIVE");
		expect(fromPaths?.jsonlText).not.toContain("SIBLING_AFTER_CUTOFF_MUST_EXCLUDE");
		expect(fromPaths?.jsonlText.indexOf("PARENT_VALID_DIRECTIVE")).toBeLessThan(
			fromPaths?.jsonlText.indexOf("CHILD_LATEST_DIRECTIVE") ?? -1,
		);

		// 2. 超过 maxBytes 上限时保留尾部最新指令并标记 truncated: true
		const bigPath = join(dir, "big-tail.jsonl");
		const filler = "X".repeat(600);
		const bigLines: string[] = [
			JSON.stringify({ type: "session_meta", payload: { id: "big-tail", cwd: dir } }),
			JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "ANCIENT_EARLY_INSTRUCTION" } }),
		];
		for (let i = 0; i < 40; i += 1) {
			bigLines.push(
				JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: `${i}:${filler}` } }),
			);
		}
		bigLines.push(
			JSON.stringify({
				type: "event_msg",
				payload: { type: "user_message", message: "LATEST_STOP_COMMIT_DIRECTIVE" },
			}),
		);
		await writeFile(bigPath, `${bigLines.join("\n")}\n`, "utf8");
		const tailRes = await readCanonicalSessionTranscriptJsonlFromPaths({
			transcriptPaths: [bigPath],
			agentId: "codex",
			nativeSessionId: "big-tail",
			maxBytes: 4096,
		});
		expect(tailRes?.truncated).toBe(true);
		expect(tailRes?.omittedPrefixBytes).toBeGreaterThan(0);
		expect(tailRes?.jsonlText).toContain("LATEST_STOP_COMMIT_DIRECTIVE");
		expect(tailRes?.jsonlText).not.toContain("ANCIENT_EARLY_INSTRUCTION");

		// 3. Handover 异步分块预处理响应 AbortSignal 立即中断，不阻塞事件循环
		const hugeLines: string[] = [];
		for (let i = 0; i < 20_000; i += 1) {
			hugeLines.push(
				JSON.stringify({
					type: "user",
					uuid: `u-${i}`,
					parentUuid: i === 0 ? null : `u-${i - 1}`,
					sessionId: "abort-s1",
					promptSource: "typed",
					message: { role: "user", content: `消息 ${i}` },
				}),
			);
		}
		const hugePath = join(dir, "huge-abort.jsonl");
		await writeFile(hugePath, `${hugeLines.join("\n")}\n`, "utf8");
		const hugeSummary = makeSummary({
			taskId: "task-abort",
			agentId: "claude",
			nativeSessionId: "abort-s1",
			transcriptPath: hugePath,
			workspacePath: dir,
		});
		const provider = createDeterministicHandoverUserIntentContextProvider({
			listProjectSessions: async () => ({ "task-abort": hugeSummary }),
		});
		const controller = new AbortController();
		const startedAt = Date.now();
		const abortTimer = setTimeout(() => controller.abort(new Error("budget exceeded")), 5);
		try {
			await expect(
				provider.readUserIntentContext({
					workUnitReference: { workspaceId: "ws-abort", taskId: "task-abort", taskIncarnationCreatedAtEpochMs: 1 },
					conversationSessionReferences: [
						{
							taskConversationSessionId: "task-abort",
							agentId: "claude",
							nativeConversationSessionId: "abort-s1",
						},
					],
					readContextAsOf: Date.now(),
					signal: controller.signal,
				}),
			).rejects.toThrow();
		} finally {
			clearTimeout(abortTimer);
		}
		expect(Date.now() - startedAt).toBeLessThan(1500);
	});

	it("修复复审回归：叶级路径守卫、Read 文本不误判计划批准、Codex aborted 脱敏一致、>64KiB session_meta、大体积 Codex 问答与 .zst 快照一致性", async () => {
		const dir = await makeTempDir("dscc-fix-review-");
		process.env.HOME = dir;

		// 1. 路径守卫拒绝父级目录与跨任务目录，仅放行所属工作区/任务的叶级包目录
		const srcPath = join(dir, "leaf-src.jsonl");
		await writeFile(
			srcPath,
			`${JSON.stringify({
				type: "user",
				uuid: "u1",
				parentUuid: null,
				sessionId: "leaf-s1",
				promptSource: "typed",
				message: { role: "user", content: "叶级校验测试" },
			})}\n`,
			"utf8",
		);
		const leafSummary = makeSummary({
			taskId: "task-leaf",
			agentId: "claude",
			nativeSessionId: "leaf-s1",
			transcriptPath: srcPath,
			workspacePath: dir,
		});
		const leafBundle = await materializeSessionProgressiveContextBundleFromSummary({
			workspaceId: "ws-leaf",
			taskId: "task-leaf",
			sourceSummary: leafSummary,
			bundleId: "bundle-leaf",
			makeReadOnly: false,
		});
		const taskParentDir = join(leafBundle.bundleDirectoryPath, "..");
		const wsParentDir = join(leafBundle.bundleDirectoryPath, "..", "..");
		expect(
			await resolveValidatedExtractedContextBundleDirectoryPath(taskParentDir, {
				expectedWorkspaceId: "ws-leaf",
				expectedTaskId: "task-leaf",
			}),
		).toBeNull();
		expect(
			await resolveValidatedExtractedContextBundleDirectoryPath(wsParentDir, {
				expectedWorkspaceId: "ws-leaf",
			}),
		).toBeNull();
		expect(
			await resolveValidatedExtractedContextBundleDirectoryPath(leafBundle.bundleDirectoryPath, {
				expectedWorkspaceId: "ws-leaf",
				expectedTaskId: "other-task",
			}),
		).toBeNull();
		expect(
			await resolveValidatedExtractedContextBundleDirectoryPath(leafBundle.bundleDirectoryPath, {
				expectedWorkspaceId: "ws-leaf",
				expectedTaskId: "task-leaf",
			}),
		).toBe(await realpath(leafBundle.bundleDirectoryPath));

		// 2. Claude Read 工具返回 "Test fixture: user has not approved your plan." 绝不被误判为计划批准
		const readFalsePlanPath = join(dir, "claude-read-plan-text.jsonl");
		await writeFile(
			readFalsePlanPath,
			`${[
				{
					type: "user",
					uuid: "u1",
					parentUuid: null,
					sessionId: "read-plan-s1",
					promptSource: "typed",
					message: { role: "user", content: "读一下测试文件" },
				},
				{
					type: "assistant",
					uuid: "a1",
					parentUuid: "u1",
					sessionId: "read-plan-s1",
					message: {
						role: "assistant",
						content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "fixture.ts" } }],
					},
				},
				{
					type: "user",
					uuid: "u2",
					parentUuid: "a1",
					sessionId: "read-plan-s1",
					message: {
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "read-1",
								content: "Test fixture: user has not approved your plan.",
							},
						],
					},
				},
			]
				.map((r) => JSON.stringify(r))
				.join("\n")}\n`,
			"utf8",
		);
		const readPlanCard = makeCard("task-read-plan");
		const readPlanPage = await loadTaskConversationHistoryPage({
			card: readPlanCard,
			sessions: {
				[readPlanCard.id]: makeSummary({
					taskId: readPlanCard.id,
					agentId: "claude",
					nativeSessionId: "read-plan-s1",
					transcriptPath: readFalsePlanPath,
					workspacePath: dir,
				}),
			},
			request: {
				workspaceTaskId: readPlanCard.id,
				taskConversationSessionId: readPlanCard.id,
				detailLevel: "skeleton",
				transcriptReadConsistency: "stable_snapshot",
			},
		});
		expect(readPlanPage.messages.some((m) => m.meta?.planLifecycle)).toBe(false);

		// 3. Codex aborted: true 含 answers 在 3 级分层包与 Handover 意图卷宗中均不产出有效选择；长回答（>2048 字符）在 Handover 中完整保留
		const longAnswerLabel = `长选项决策_${"详述内容".repeat(600)}`;
		const codexMixedPath = join(dir, "codex-mixed.jsonl");
		await writeFile(
			codexMixedPath,
			`${[
				{ type: "session_meta", payload: { id: "codex-mixed-1", cwd: dir } },
				{ type: "event_msg", payload: { type: "user_message", message: "请确认两个问题" } },
				{
					type: "response_item",
					payload: {
						type: "function_call",
						name: "request_user_input",
						call_id: "c-aborted",
						arguments: JSON.stringify({
							questions: [
								{
									id: "q_abort",
									header: "取消项",
									question: "取消测试",
									options: [{ label: "SHOULD_NOT_APPEAR" }],
								},
							],
						}),
					},
				},
				{
					type: "response_item",
					payload: {
						type: "function_call_output",
						call_id: "c-aborted",
						output: JSON.stringify({ aborted: true, answers: { q_abort: { answers: ["SHOULD_NOT_APPEAR"] } } }),
					},
				},
				{
					type: "response_item",
					payload: {
						type: "function_call",
						name: "request_user_input",
						call_id: "c-long",
						arguments: JSON.stringify({
							questions: [
								{
									id: "q_long",
									header: "长回答",
									question: "长决策测试",
									options: [{ label: longAnswerLabel }],
								},
							],
						}),
					},
				},
				{
					type: "response_item",
					payload: {
						type: "function_call_output",
						call_id: "c-long",
						output: JSON.stringify({ answers: { q_long: { answers: [longAnswerLabel] } } }),
					},
				},
			]
				.map((r) => JSON.stringify(r))
				.join("\n")}\n`,
			"utf8",
		);
		const codexMixedSummary = makeSummary({
			taskId: "task-codex-mixed",
			agentId: "codex",
			nativeSessionId: "codex-mixed-1",
			transcriptPath: codexMixedPath,
			workspacePath: dir,
		});
		const codexBundle = await materializeSessionProgressiveContextBundleFromSummary({
			workspaceId: "ws-mixed",
			taskId: "task-codex-mixed",
			sourceSummary: codexMixedSummary,
			bundleId: "bundle-mixed",
			makeReadOnly: false,
		});
		const intentJson = JSON.parse(await readFile(codexBundle.intentEvidenceFilePath, "utf8")) as {
			signals: Array<{ channel: string; text: string }>;
		};
		const selectedSignals = intentJson.signals.filter((s) => s.channel === "structured_question_selected_option");
		expect(selectedSignals).toHaveLength(1);
		expect(selectedSignals[0]?.text).not.toContain("SHOULD_NOT_APPEAR");
		expect(selectedSignals[0]?.text).toContain("长选项决策_");

		const hoProvider = createDeterministicHandoverUserIntentContextProvider({
			listProjectSessions: async () => ({ "task-codex-mixed": codexMixedSummary }),
		});
		const hoIntent = await hoProvider.readUserIntentContext({
			workUnitReference: { workspaceId: "ws-mixed", taskId: "task-codex-mixed", taskIncarnationCreatedAtEpochMs: 1 },
			conversationSessionReferences: [
				{
					taskConversationSessionId: "task-codex-mixed",
					agentId: "codex",
					nativeConversationSessionId: "codex-mixed-1",
				},
			],
			readContextAsOf: Date.now(),
			signal: new AbortController().signal,
		});
		expect(hoIntent.providerAvailability).toBe("available");
		expect(hoIntent.userIntentContextText).not.toContain("SHOULD_NOT_APPEAR");
		expect(hoIntent.userIntentContextText).toContain("长选项决策_");

		// 4. Claude 混入不同 sessionId 记录时，共享读取器拒绝提取
		const mixedSessionPath = join(dir, "claude-mixed-session.jsonl");
		await writeFile(
			mixedSessionPath,
			`${[
				{
					type: "user",
					uuid: "u1",
					parentUuid: null,
					sessionId: "sess-A",
					promptSource: "typed",
					message: { role: "user", content: "A 指令" },
				},
				{
					type: "user",
					uuid: "u2",
					parentUuid: "u1",
					sessionId: "sess-B",
					promptSource: "typed",
					message: { role: "user", content: "B 串线指令" },
				},
			]
				.map((r) => JSON.stringify(r))
				.join("\n")}\n`,
			"utf8",
		);
		await expect(
			materializeSessionProgressiveContextBundleFromSummary({
				workspaceId: "ws-mix",
				taskId: "task-mix",
				sourceSummary: makeSummary({
					taskId: "task-mix",
					agentId: "claude",
					nativeSessionId: "sess-A",
					transcriptPath: mixedSessionPath,
					workspacePath: dir,
				}),
				bundleId: "bundle-mix",
				makeReadOnly: false,
			}),
		).rejects.toThrow(/身份/);

		// 5. Codex >64 KiB session_meta 首行仍能正确识别 history_base 并裁剪父段截点后兄弟分支
		const bigMetaParentPrefix = `${[
			JSON.stringify({ type: "session_meta", payload: { id: "bm-parent", cwd: dir } }),
			JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "BM_PARENT_KEEP" } }),
		].join("\n")}\n`;
		const bmCutoff = Buffer.byteLength(bigMetaParentPrefix, "utf8");
		const bmParentPath = join(dir, "rollout-bm-parent.jsonl");
		await writeFile(
			bmParentPath,
			`${bigMetaParentPrefix}${JSON.stringify({
				type: "event_msg",
				payload: { type: "user_message", message: "BM_SIBLING_DROP" },
			})}\n`,
			"utf8",
		);
		const bmChildPath = join(dir, "rollout-bm-child.jsonl");
		await writeFile(
			bmChildPath,
			`${[
				JSON.stringify({
					type: "session_meta",
					payload: {
						id: "bm-child",
						cwd: dir,
						base_instructions: "B".repeat(70 * 1024),
						history_mode: "paginated",
						history_base: { thread_id: "bm-parent", end_byte_offset: bmCutoff, end_ordinal_exclusive: 2 },
					},
				}),
				JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "BM_CHILD_KEEP" } }),
			].join("\n")}\n`,
			"utf8",
		);
		const bmRes = await readCanonicalSessionTranscriptJsonlFromPaths({
			transcriptPaths: [bmChildPath, bmParentPath],
			originalPaths: [bmChildPath, bmParentPath],
			agentId: "codex",
			nativeSessionId: "bm-child",
		});
		expect(bmRes?.jsonlText).toContain("BM_PARENT_KEEP");
		expect(bmRes?.jsonlText).toContain("BM_CHILD_KEEP");
		expect(bmRes?.jsonlText).not.toContain("BM_SIBLING_DROP");

		// 6. Claude ExitPlanMode 工具故障不误判为真人拒绝；Antigravity 短答案 "A" 不误吞含 A 的 read_file 输出
		const planErrorTimeline = buildAgentConversationTimelineNodes({
			messages: [
				{
					id: "p-call",
					role: "tool",
					content: "{}",
					createdAt: 1,
					meta: {
						toolName: "ExitPlanMode",
						toolCallId: "plan-err-1",
						toolRole: "call",
						planLifecycle: {
							stage: "proposed",
							toolCallId: "plan-err-1",
							planText: "# 计划",
							planFilePath: null,
							approvalEvidence: null,
							followupInstructionText: null,
						},
					},
				},
				{
					id: "p-err",
					role: "tool",
					content: "Error: Plan file not found",
					createdAt: 2,
					meta: { toolName: "工具结果", toolCallId: "plan-err-1", toolRole: "result", toolCallStatus: "failed" },
				},
			],
			visibility: "all_records",
		});
		const planNode = planErrorTimeline.nodes.find(
			(n) => n.kind === "primary_message" && n.message.meta?.planLifecycle,
		);
		expect(planNode?.kind === "primary_message" ? planNode.message.meta?.planLifecycle?.stage : null).toBe(
			"proposed",
		);
		expect(JSON.stringify(planErrorTimeline.nodes)).toContain("Error: Plan file not found");

		const agyShortAnswerTimeline = buildAgentConversationTimelineNodes({
			messages: [
				{
					id: "r1",
					role: "tool",
					content: '{"path":"f.ts"}',
					createdAt: 1,
					meta: { toolName: "read_file", toolRole: "call" },
				},
				{
					id: "q1",
					role: "tool",
					content: "{}",
					createdAt: 2,
					meta: {
						toolName: "ask_question",
						toolRole: "call",
						structuredDecisionDisplay: {
							decisionToolName: "ask_question",
							toolCallId: "step-2",
							resolutionState: "answered",
							pairingRole: "complete",
							questions: [
								{
									id: "q1",
									header: null,
									questionText: "选 A 或 B？",
									options: [],
									multiSelect: false,
									selectedOptionLabels: ["A"],
									freeTextNote: null,
									rawAnswerText: "A",
								},
							],
						},
					},
				},
				{
					id: "r1-res",
					role: "tool",
					content: "READ_FILE_CONTENT_WITH_A",
					createdAt: 3,
					meta: { toolName: "工具结果", toolRole: "result" },
				},
				{
					id: "q1-res",
					role: "tool",
					content: "A1: A",
					createdAt: 4,
					meta: { toolName: "工具结果", toolRole: "result" },
				},
			],
			visibility: "all_records",
		});
		expect(JSON.stringify(agyShortAnswerTimeline.nodes)).toContain("READ_FILE_CONTENT_WITH_A");
		expect(JSON.stringify(agyShortAnswerTimeline.nodes)).not.toContain("A1: A");

		// 7. 独立建卡压缩转录（仅存 .jsonl.zst，summary 记录 .jsonl）抓取后快照一致性校验返回 true
		const zstPlain = [
			JSON.stringify({ type: "session_meta", payload: { id: "cap-zst-1", cwd: dir } }),
			JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "压缩建卡一致性验证" } }),
		].join("\n");
		const zstStream = await compressStream(
			Readable.toWeb(Readable.from([Buffer.from(zstPlain, "utf8")])) as unknown as ReadableStream<Uint8Array>,
		);
		const zstBufs: Buffer[] = [];
		const zstReader = zstStream.getReader();
		while (true) {
			const { done, value } = await zstReader.read();
			if (done || !value) break;
			zstBufs.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
		}
		const logicalJsonlPath = join(dir, "cap-zst-1.jsonl");
		await writeFile(`${logicalJsonlPath}.zst`, Buffer.concat(zstBufs));
		const capSummary = makeSummary({
			taskId: "task-cap-zst",
			agentId: "codex",
			nativeSessionId: "cap-zst-1",
			transcriptPath: logicalJsonlPath,
			workspacePath: dir,
		});
		const artifactDir = join(dir, "cap-artifact");
		await captureIndependentTaskSourceContext({ source: capSummary, parent: null, artifactDirectory: artifactDir });
		expect(await independentTaskSourceTranscriptStillMatchesSnapshot(capSummary, artifactDir)).toBe(true);
	});
});
