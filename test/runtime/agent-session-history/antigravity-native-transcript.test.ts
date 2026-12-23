import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	alignEpochMsFloorToAntigravitySecondPrecision,
	buildAntigravityNativeTranscriptPath,
	isCanonicalAntigravityNativeTranscriptPath,
	readAntigravityNativePromptCacheReference,
	resolveVerifiedAntigravityNativeTranscriptPath,
	unwrapAntigravityUserInputContent,
} from "../../../src/agent-session-history/antigravity-native-transcript";
import { readCompleteJsonLinesBackwards } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import {
	readNativeAgentConversationActivity,
	shouldResetAntigravityRewindBaseline,
} from "../../../src/agent-session-history/native-agent-conversation-activity-reader";
import { parseNativeAgentConversationTranscriptActivity } from "../../../src/agent-session-history/native-agent-conversation-transcript-activity";
import {
	probePersistedAgentTranscriptLastConversationProgress,
	resetPersistedAgentTranscriptProbeStateForTests,
} from "../../../src/agent-session-history/persisted-agent-transcript-last-conversation-progress-probe";
import { extractSubmittedUserPromptFromTranscriptRecord } from "../../../src/agent-session-history/submitted-user-prompt-transcript-record-parser";
import { loadTaskConversationHistoryPage } from "../../../src/agent-session-history/task-conversation-history-page";
import { resolveVerifiedAdditionalNativeConversationTranscriptPath } from "../../../src/agent-session-history/verified-additional-native-conversation-transcript-location";
import { type RuntimeBoardCard, runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";

const CONVERSATION_ID = "9dd42f62-e773-492c-ae1b-a1d364ee3157";
const originalHome = process.env.HOME;
const tempDirs: string[] = [];

function createIsolatedHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "kanban-agy-transcript-"));
	tempDirs.push(dir);
	process.env.HOME = dir;
	return dir;
}

function writeAntigravityTranscript(homeDirectory: string, conversationId: string, records: unknown[]): string {
	const transcriptPath = buildAntigravityNativeTranscriptPath(homeDirectory, conversationId);
	if (!transcriptPath) throw new Error("expected valid canonical path");
	mkdirSync(dirname(transcriptPath), { recursive: true });
	writeFileSync(transcriptPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
	return transcriptPath;
}

function makeSummary(overrides: Partial<Parameters<typeof runtimeTaskSessionSummarySchema.parse>[0]> = {}) {
	return runtimeTaskSessionSummarySchema.parse({
		taskId: "task-agy",
		agentId: "antigravity",
		workspacePath: "/tmp/workspace",
		runtimeSessionIncarnationId: "inc-agy-1",
		pid: 4242,
		startedAt: Date.parse("2026-12-04T08:00:00.000Z"),
		updatedAt: Date.parse("2026-12-04T08:05:00.000Z"),
		lastOutputAt: Date.parse("2026-12-04T08:05:00.000Z"),
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "antigravity",
			nativeSessionId: CONVERSATION_ID,
			transcriptPath: null,
			observedAt: Date.parse("2026-12-04T08:00:05.000Z"),
		},
		...overrides,
	});
}

function makeCard(): RuntimeBoardCard {
	return {
		id: "task-agy",
		title: "Antigravity task",
		prompt: "initial prompt",
		baseRef: "main",
		startInPlanMode: false,
		createdAt: Date.parse("2026-12-04T07:59:00.000Z"),
		updatedAt: Date.parse("2026-12-04T08:05:00.000Z"),
	};
}

afterEach(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	resetPersistedAgentTranscriptProbeStateForTests();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Antigravity 原生转录基础设施与按文档阅读", () => {
	it("准确解包 <USER_REQUEST>（含 Compaction 前导摘要、正文内标签与超长截断缺失闭合标签）", () => {
		expect(
			unwrapAntigravityUserInputContent(
				"<USER_REQUEST>\n实现文档阅读\n支持分页\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-04\n</ADDITIONAL_METADATA>",
			),
		).toBe("实现文档阅读\n支持分页");

		expect(
			unwrapAntigravityUserInputContent(
				"<CONTEXT_SUMMARY>\n总结里提到 <USER_REQUEST> 关键字\n</CONTEXT_SUMMARY><USER_REQUEST>\n继续实施\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>",
			),
		).toBe("继续实施");

		expect(
			unwrapAntigravityUserInputContent(
				"<USER_REQUEST>\n正文里讨论 </USER_REQUEST> 闭合标签\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>changed</USER_SETTINGS_CHANGE>",
			),
		).toBe("正文里讨论 </USER_REQUEST> 闭合标签");

		expect(unwrapAntigravityUserInputContent("<USER_REQUEST>\n超长内容被截断没有闭合标签")).toBe(
			"超长内容被截断没有闭合标签",
		);

		expect(unwrapAntigravityUserInputContent("普通未包装正文")).toBe("普通未包装正文");

		// F14：正文包含字面 </CONTEXT_SUMMARY> 或 <ADDITIONAL_METADATA> 时不可错切
		expect(
			unwrapAntigravityUserInputContent(
				"<CONTEXT_SUMMARY>\n旧摘要\n</CONTEXT_SUMMARY><USER_REQUEST>\n正文里讨论 </CONTEXT_SUMMARY> 标签\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>",
			),
		).toBe("正文里讨论 </CONTEXT_SUMMARY> 标签");

		expect(
			unwrapAntigravityUserInputContent(
				"<USER_REQUEST>\n分析 <ADDITIONAL_METADATA>x</ADDITIONAL_METADATA> 与 </USER_REQUEST> 示例\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nreal meta\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\ncfg\n</USER_SETTINGS_CHANGE>",
			),
		).toBe("分析 <ADDITIONAL_METADATA>x</ADDITIONAL_METADATA> 与 </USER_REQUEST> 示例");

		expect(unwrapAntigravityUserInputContent("纯文本里出现 </CONTEXT_SUMMARY> 也不该被截断")).toBe(
			"纯文本里出现 </CONTEXT_SUMMARY> 也不该被截断",
		);

		// FR-5：</USER_REQUEST> 后带尾随换行且无附注块时，仍须完整剥离闭合标签而非误判截断
		expect(unwrapAntigravityUserInputContent("<USER_REQUEST>\nhello\n</USER_REQUEST>\n")).toBe("hello");
		expect(unwrapAntigravityUserInputContent("<USER_REQUEST>\nhello\n</USER_REQUEST>\r\n  \n")).toBe("hello");
	});

	it("严格校对 Antigravity 转录规范目录结构，且显式非法路径不静默回退到默认 HOME", async () => {
		const home = createIsolatedHome();
		const canonicalPath = writeAntigravityTranscript(home, CONVERSATION_ID, [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T08:00:10.000Z",
				content: "<USER_REQUEST>\nhello\n</USER_REQUEST>",
			},
		]);
		expect(isCanonicalAntigravityNativeTranscriptPath(canonicalPath, CONVERSATION_ID)).toBe(true);
		expect(isCanonicalAntigravityNativeTranscriptPath(canonicalPath, "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa")).toBe(
			false,
		);
		expect(isCanonicalAntigravityNativeTranscriptPath("/tmp/not-brain/transcript_full.jsonl", CONVERSATION_ID)).toBe(
			false,
		);

		// 存量 transcriptPath: null 自动解析到规范路径
		const resolvedFromNull = await resolveVerifiedAntigravityNativeTranscriptPath({
			conversationId: CONVERSATION_ID,
			recordedTranscriptPath: null,
		});
		expect(resolvedFromNull).toBe(realpathSync(canonicalPath));

		// 显式非法伪造路径必须拒绝，即使默认 HOME 里存在真实文件
		const evilPath = join(home, "evil.jsonl");
		writeFileSync(evilPath, '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT"}\n', "utf8");
		const rejectedEvil = await resolveVerifiedAntigravityNativeTranscriptPath({
			conversationId: CONVERSATION_ID,
			recordedTranscriptPath: evilPath,
		});
		expect(rejectedEvil).toBeNull();
	});

	it("解析全部 5 种 Antigravity 原生记录并过滤 SYSTEM_MESSAGE，正确输出活动、缓存参考与持久化推进时间", async () => {
		const home = createIsolatedHome();
		const userRecord = {
			step_index: 0,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			status: "DONE",
			created_at: "2026-12-04T08:01:00.000Z",
			content: "<USER_REQUEST>\n排查交接问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>",
		};
		const systemMsgRecord = {
			step_index: 1,
			source: "SYSTEM",
			type: "SYSTEM_MESSAGE",
			status: "DONE",
			created_at: "2026-12-04T08:01:05.000Z",
			content: "Subagent notification",
		};
		const plannerToolOnlyRecord = {
			step_index: 2,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: "2026-12-04T08:01:10.000Z",
			tool_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts" } }],
		};
		const genericToolOutputRecord = {
			step_index: 3,
			source: "MODEL",
			type: "GENERIC",
			status: "DONE",
			created_at: "2026-12-04T08:01:15.000Z",
			content: "file content",
		};
		const plannerReplyRecord = {
			step_index: 4,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: "2026-12-04T08:02:00.000Z",
			thinking: "分析完成",
			content: "已定位问题根因。",
		};
		const checkpointRecord = {
			step_index: 5,
			source: "SYSTEM",
			type: "CHECKPOINT",
			status: "DONE",
			created_at: "2026-12-04T08:03:00.000Z",
			content: "compacted summary",
		};

		const extractedUser = extractSubmittedUserPromptFromTranscriptRecord("antigravity", userRecord);
		expect(extractedUser).toEqual({
			text: "排查交接问题",
			submittedAtEpochMs: Date.parse("2026-12-04T08:01:00.000Z"),
			messageId: null,
		});
		expect(extractSubmittedUserPromptFromTranscriptRecord("antigravity", systemMsgRecord)).toBeNull();
		expect(extractSubmittedUserPromptFromTranscriptRecord("antigravity", checkpointRecord)).toBeNull();

		const identity = {
			sourceAgentId: "antigravity" as const,
			nativeSessionId: CONVERSATION_ID,
			transcriptPath: null,
			observedAt: Date.parse("2026-12-04T08:00:05.000Z"),
		};
		const userActivity = parseNativeAgentConversationTranscriptActivity({
			identity,
			record: userRecord,
			serializedRecord: JSON.stringify(userRecord),
		});
		expect(userActivity?.activityKind).toBe("accepted_user_input");
		expect(userActivity?.submittedPromptText).toBe("排查交接问题");
		expect(userActivity?.nativeAgentResponsePromptCacheReferenceObservation).toBeUndefined();

		expect(
			parseNativeAgentConversationTranscriptActivity({
				identity,
				record: systemMsgRecord,
				serializedRecord: JSON.stringify(systemMsgRecord),
			}),
		).toBeNull();

		const toolCallActivity = parseNativeAgentConversationTranscriptActivity({
			identity,
			record: plannerToolOnlyRecord,
			serializedRecord: JSON.stringify(plannerToolOnlyRecord),
		});
		expect(toolCallActivity?.activityKind).toBe("tool_activity");
		expect(readAntigravityNativePromptCacheReference(plannerToolOnlyRecord, CONVERSATION_ID)?.observedAtMs).toBe(
			Date.parse("2026-12-04T08:01:10.000Z"),
		);

		const genericActivity = parseNativeAgentConversationTranscriptActivity({
			identity,
			record: genericToolOutputRecord,
			serializedRecord: JSON.stringify(genericToolOutputRecord),
		});
		expect(genericActivity?.activityKind).toBe("tool_activity");
		expect(genericActivity?.nativeAgentResponsePromptCacheReferenceObservation).toBeUndefined();

		const replyActivity = parseNativeAgentConversationTranscriptActivity({
			identity,
			record: plannerReplyRecord,
			serializedRecord: JSON.stringify(plannerReplyRecord),
		});
		expect(replyActivity?.activityKind).toBe("agent_output");
		expect(readAntigravityNativePromptCacheReference(plannerReplyRecord, CONVERSATION_ID)?.observedAtMs).toBe(
			Date.parse("2026-12-04T08:02:00.000Z"),
		);

		const compactionActivity = parseNativeAgentConversationTranscriptActivity({
			identity,
			record: checkpointRecord,
			serializedRecord: JSON.stringify(checkpointRecord),
		});
		expect(compactionActivity?.activityKind).toBe("context_compaction");

		// 存量 transcriptPath: null 也能通过持久化推进时间探针拿到最后一条 agent_output 时间
		writeAntigravityTranscript(home, CONVERSATION_ID, [
			userRecord,
			systemMsgRecord,
			plannerToolOnlyRecord,
			genericToolOutputRecord,
			plannerReplyRecord,
			checkpointRecord,
		]);
		const probed = await probePersistedAgentTranscriptLastConversationProgress({
			agentId: "antigravity",
			workspacePath: "/tmp/workspace",
			agentNativeConversationSessionIdentity: identity,
		});
		expect(probed).toEqual({
			observedAtMs: Date.parse("2026-12-04T08:02:00.000Z"),
			evidenceKind: "persisted_agent_transcript",
		});
	});

	it("重建基线仍能通知已闭合的提问对账，识别压缩边界", async () => {
		const home = createIsolatedHome();
		const created_at = "2026-12-04T08:01:00Z";
		writeAntigravityTranscript(home, CONVERSATION_ID, [
			{
				step_index: 1,
				model: "gemini-4-neon-high",
				type: "PLANNER_RESPONSE",
				source: "MODEL",
				status: "DONE",
				created_at,
				tool_calls: [{ name: "ask_question" }],
			},
			{ step_index: 2, type: "GENERIC", source: "MODEL", status: "DONE", created_at },
			{ step_index: 3, type: "CHECKPOINT", source: "SYSTEM", status: "DONE", created_at },
		]);
		const result = await readNativeAgentConversationActivity({
			workspaceId: "ws",
			summary: makeSummary(),
			observedAtMs: Date.parse(created_at) + 25000,
			cursor: null,
		});
		expect(result?.antigravityTranscriptTailStepObservation).toMatchObject({
			observedAskQuestionLifecycleActivity: true,
			pendingAskQuestion: null,
		});
		expect(result?.antigravityEndsInCheckpoint).toBe(true);
		const path = buildAntigravityNativeTranscriptPath(home, CONVERSATION_ID);
		if (!path) throw Error("missing transcript");
		appendFileSync(
			path,
			`${JSON.stringify({ step_index: 4, type: "CHECKPOINT", source: "SYSTEM", status: "DONE", created_at })}\n`,
		);
		const appended = await readNativeAgentConversationActivity({
			workspaceId: "ws",
			summary: makeSummary(),
			observedAtMs: Date.parse(created_at) + 30000,
			cursor: result?.cursor ?? null,
		});
		expect(appended?.antigravityEndsInCheckpoint).toBe(true);
		expect(result?.events).toEqual([]);
	});
	it("有回退证据时只保留同一回复的读数，旧回退不撤销更晚的手动压缩", () => {
		const ref = (stepIndex: number) => ({
			observedAtMs: 100,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate" as const,
			antigravityNativeResponse: { nativeSessionId: CONVERSATION_ID, stepIndex, modelId: "gemini-4-neon-high" },
		});
		const compacted = {
			observedAtMs: 150,
			evidenceKind:
				"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request" as const,
		};
		expect(shouldResetAntigravityRewindBaseline(undefined, ref(4), true, 90)).toBe(true);
		expect(shouldResetAntigravityRewindBaseline(ref(2), ref(4), true, 90)).toBe(true);
		expect(shouldResetAntigravityRewindBaseline(ref(4), ref(4), true, 90)).toBe(false);
		expect(shouldResetAntigravityRewindBaseline(compacted, undefined, false, 90)).toBe(false);
		expect(shouldResetAntigravityRewindBaseline(compacted, undefined, false, 200)).toBe(true);
	});
	it.each([0, 310000])("回退后的基线按新分支选择缓存与进度，填充长度 %i", async (size) => {
		const home = createIsolatedHome();
		const created_at = "2026-12-04T08:01:00Z";
		const response = (step_index: number, model: string) => ({
			step_index,
			model,
			type: "PLANNER_RESPONSE",
			source: "MODEL",
			status: "DONE",
			created_at,
		});
		writeAntigravityTranscript(home, CONVERSATION_ID, [
			response(12, "gemini-4-neon-high"),
			{ type: "GENERIC", source: "MODEL", step_index: 13, created_at, content: "a".repeat(size) },
			{ type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 4, created_at, content: "新分支" },
			response(5, "gemini-4-carbon"),
		]);
		const result = await readNativeAgentConversationActivity({
			workspaceId: "ws",
			summary: makeSummary(),
			observedAtMs: Date.parse(created_at) + 25000,
			cursor: null,
		});
		expect(result?.antigravityBaselineContainsRewind).toBe(true);
		expect(result?.antigravityBaselineRewindAtMs).toBe(Date.parse(created_at));
		expect(result?.antigravityTranscriptTailStepObservation?.highestStepIndex).toBe(5);
		expect(result?.antigravityTranscriptTailStepObservation?.observedStepIndexRewind).toBeUndefined();
		expect(result?.antigravityPromptCacheReferenceObservation?.antigravityNativeResponse?.modelId).toBe(
			"gemini-4-carbon",
		);
	});
	it("缓存补读只采用长转录的连续尾窗，超长追加行之后还能读到新模型", async () => {
		const home = createIsolatedHome();
		const created_at = "2026-12-04T08:01:00Z";
		const response = (step_index: number, model: string) => ({
			step_index,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at,
			model,
		});
		const output = (step_index: number, size: number) => ({
			step_index,
			source: "MODEL",
			type: "GENERIC",
			status: "DONE",
			created_at,
			content: "x".repeat(size * 1024),
		});
		const path = writeAntigravityTranscript(home, CONVERSATION_ID, [
			response(0, "gemini-4-neon-high"),
			output(1, 90),
			response(2, "gemini-4-argon-high"),
			output(3, 210),
		]);
		const input = { workspaceId: "ws-1", summary: makeSummary(), observedAtMs: Date.parse(created_at) + 25_000 };
		const baseline = await readNativeAgentConversationActivity({ ...input, cursor: null });
		expect(baseline?.antigravityPromptCacheReferenceObservation?.antigravityNativeResponse?.modelId).toBe(
			"gemini-4-argon-high",
		);
		expect(baseline?.cursor).not.toBeNull();
		const largeResponse = { ...response(4, "gemini-4-neon-xhigh"), content: "x".repeat(300 * 1024) };
		appendFileSync(path, `${JSON.stringify(largeResponse)}\n`);
		const incremental = await readNativeAgentConversationActivity({ ...input, cursor: baseline?.cursor ?? null });
		expect(incremental?.antigravityPromptCacheReferenceObservation?.antigravityNativeResponse).toMatchObject({
			stepIndex: 4,
			modelId: "gemini-4-neon-xhigh",
		});
		appendFileSync(
			path,
			`${JSON.stringify({ ...response(5, "gemini-4-argon-high"), content: "x".repeat(13 * 1024 * 1024) })}\n`,
		);
		const veryLargeResponse = await readNativeAgentConversationActivity({
			...input,
			cursor: incremental?.cursor ?? null,
		});
		expect(veryLargeResponse?.antigravityPromptCacheReferenceObservation?.antigravityNativeResponse?.modelId).toBe(
			"gemini-4-argon-high",
		);
		appendFileSync(
			path,
			`${JSON.stringify(response(7, "gemini-4-argon-high"))}\n${JSON.stringify(response(6, "gemini-4-neon-high"))}\n`,
		);
		appendFileSync(
			path,
			`${JSON.stringify(output(8, 10 * 1024))}\n${JSON.stringify(response(6, "gemini-4-neon-high"))}\n`,
		);
		const restarted = await readNativeAgentConversationActivity({ ...input, cursor: null });
		expect(restarted?.antigravityPromptCacheReferenceObservation?.antigravityNativeResponse).toMatchObject({
			stepIndex: 7,
			modelId: "gemini-4-argon-high",
		});
	});

	it("反向读取辨认预算边缘的完整行、跨块行和未完成尾行", async () => {
		const directory = createIsolatedHome();
		const path = join(directory, "bounded.jsonl");
		const prefix = '{"step_index":1,"content":"old"}';
		const longLine = JSON.stringify({ step_index: 3, content: "长".repeat(256 * 1024) });
		const tail = `\n{"step_index":2}\n${longLine}\n{"step_index":4}\n{"step_index":5`;
		const contents = Buffer.from(prefix + tail);
		writeFileSync(path, contents);
		for (const maximumBytesToRead of [Buffer.byteLength(tail) + 4, Buffer.byteLength(tail) - 1]) {
			const steps: number[] = [];
			for await (const line of readCompleteJsonLinesBackwards(path, contents.length, { maximumBytesToRead })) {
				const json =
					typeof line === "string"
						? line
						: contents.toString("utf8", line.startByteOffset, line.endByteOffsetExclusive);
				steps.push(JSON.parse(json).step_index);
			}
			expect(steps).toEqual([4, 3, 2]);
		}
	});

	it("在半行中建立基线，写完后仍能读取最新模型", async () => {
		const home = createIsolatedHome();
		const created_at = "2026-12-04T08:02:00Z";
		const record = { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at };
		const path = writeAntigravityTranscript(home, CONVERSATION_ID, [{ ...record, model: "gemini-4-neon-high" }]);
		const next = `${JSON.stringify({ ...record, step_index: 1, model: "gemini-4-argon-high" })}\n`;
		appendFileSync(path, next.slice(0, 40));
		const input = { workspaceId: "ws-1", summary: makeSummary(), observedAtMs: Date.parse(created_at) + 25_000 };
		const baseline = await readNativeAgentConversationActivity({ ...input, cursor: null });
		expect(baseline?.antigravityPromptCacheReferenceObservation?.antigravityNativeResponse?.modelId).toBe(
			"gemini-4-neon-high",
		);
		appendFileSync(path, next.slice(40));
		const incremental = await readNativeAgentConversationActivity({ ...input, cursor: baseline?.cursor ?? null });
		expect(incremental?.antigravityPromptCacheReferenceObservation?.antigravityNativeResponse?.modelId).toBe(
			"gemini-4-argon-high",
		);
	});

	it("支持按文档阅读稳定快照分页、存量 null 路径补全、追加不失效、篡改前缀与伪造路径拒绝", async () => {
		const home = createIsolatedHome();
		const records = Array.from({ length: 60 }, (_, index) => [
			{
				step_index: index * 2,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: new Date(Date.parse("2026-12-04T08:00:00.000Z") + index * 2000).toISOString(),
				content: `<USER_REQUEST>\n第 ${index + 1} 轮提问\n</USER_REQUEST>`,
			},
			{
				step_index: index * 2 + 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: new Date(Date.parse("2026-12-04T08:00:01.000Z") + index * 2000).toISOString(),
				thinking: `第 ${index + 1} 轮思考`,
				content: `第 ${index + 1} 轮回复`,
				tool_calls: index === 59 ? [{ name: "read_file", args: { Path: "/a.ts" } }] : undefined,
			},
		]).flat();
		records.push(
			{
				step_index: 120,
				source: "MODEL",
				type: "GENERIC",
				status: "DONE",
				created_at: "2026-12-04T08:05:00.000Z",
				content: "tool ok",
			},
			{
				step_index: 121,
				source: "SYSTEM",
				type: "CHECKPOINT",
				status: "DONE",
				created_at: "2026-12-04T08:05:05.000Z",
				content: "阶段压缩摘要",
			},
		);
		const transcriptPath = writeAntigravityTranscript(home, CONVERSATION_ID, records);
		// 存量 summary 的 transcriptPath 为 null 且 workspacePath 为 null 也能解析
		const summaryWithoutPath = makeSummary({ workspacePath: null });
		expect(await resolveVerifiedAdditionalNativeConversationTranscriptPath(summaryWithoutPath)).toBe(
			realpathSync(transcriptPath),
		);

		const card = makeCard();
		const firstPage = await loadTaskConversationHistoryPage({
			card,
			sessions: { [summaryWithoutPath.taskId]: summaryWithoutPath },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: summaryWithoutPath.taskId,
				transcriptReadConsistency: "stable_snapshot",
			},
		});
		expect(firstPage.availability).toBe("available");
		expect(firstPage.nextCursor).not.toBeNull();
		expect(firstPage.messages.some((message) => message.role === "reasoning")).toBe(true);
		expect(
			firstPage.messages.some((message) => message.role === "tool" && message.meta?.toolName === "read_file"),
		).toBe(true);
		expect(
			firstPage.messages.some((message) => message.role === "system" && message.content === "阶段压缩摘要"),
		).toBe(true);

		// 追加一条新记录后，用旧 stable_snapshot 游标继续翻旧页依然有效
		appendFileSync(
			transcriptPath,
			`${JSON.stringify({
				step_index: 122,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T08:06:00.000Z",
				content: "<USER_REQUEST>\n追加的新输入\n</USER_REQUEST>",
			})}\n`,
			"utf8",
		);
		const secondPage = await loadTaskConversationHistoryPage({
			card,
			sessions: { [summaryWithoutPath.taskId]: summaryWithoutPath },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: summaryWithoutPath.taskId,
				transcriptReadConsistency: "stable_snapshot",
				cursor: firstPage.nextCursor,
			},
		});
		expect(secondPage.availability).toBe("available");
		expect(secondPage.messages.some((message) => message.role === "user" && message.content === "第 1 轮提问")).toBe(
			true,
		);

		// 篡改文件前缀后必须以 snapshot_invalid 拒绝
		writeFileSync(
			transcriptPath,
			`${JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T08:00:00.000Z",
				content: "<USER_REQUEST>\n被改写的前缀\n</USER_REQUEST>",
			})}\n`,
			"utf8",
		);
		const tamperedPage = await loadTaskConversationHistoryPage({
			card,
			sessions: { [summaryWithoutPath.taskId]: summaryWithoutPath },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: summaryWithoutPath.taskId,
				transcriptReadConsistency: "stable_snapshot",
				cursor: firstPage.nextCursor,
			},
		});
		expect(tamperedPage.availability).toBe("unavailable");
		expect(tamperedPage.unavailabilityReason).toBe("snapshot_invalid");

		// 伪造非 canonical transcriptPath 必须以 identity_mismatch 拒绝
		const evilFile = join(home, "forged.jsonl");
		writeFileSync(evilFile, '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"x"}\n', "utf8");
		const forgedSummary = makeSummary({
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: CONVERSATION_ID,
				transcriptPath: evilFile,
				observedAt: Date.parse("2026-12-04T08:00:05.000Z"),
			},
		});
		const forgedPage = await loadTaskConversationHistoryPage({
			card,
			sessions: { [forgedSummary.taskId]: forgedSummary },
			request: {
				workspaceTaskId: card.id,
				taskConversationSessionId: forgedSummary.taskId,
				transcriptReadConsistency: "stable_snapshot",
			},
		});
		expect(forgedPage.availability).toBe("unavailable");
		expect(forgedPage.unavailabilityReason).toBe("identity_mismatch");

		// F15：规范路径但首条记录格式损坏（非 Antigravity JSONL 结构）必须归类为 identity_mismatch
		const corruptedId = "22222222-3333-4444-8555-666666666666";
		const corruptedPath = buildAntigravityNativeTranscriptPath(home, corruptedId);
		if (!corruptedPath) throw new Error("expected canonical path");
		mkdirSync(dirname(corruptedPath), { recursive: true });
		writeFileSync(corruptedPath, '{"not_antigravity":true}\n', "utf8");
		const corruptedSummary = makeSummary({
			taskId: "task-agy-corrupted",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: corruptedId,
				transcriptPath: corruptedPath,
				observedAt: Date.parse("2026-12-04T08:00:05.000Z"),
			},
		});
		const corruptedPage = await loadTaskConversationHistoryPage({
			card: { ...card, id: "task-agy-corrupted" },
			sessions: { [corruptedSummary.taskId]: corruptedSummary },
			request: {
				workspaceTaskId: "task-agy-corrupted",
				taskConversationSessionId: corruptedSummary.taskId,
				transcriptReadConsistency: "stable_snapshot",
			},
		});
		expect(corruptedPage.availability).toBe("unavailable");
		expect(corruptedPage.unavailabilityReason).toBe("identity_mismatch");
	});

	it("活动读取器以 created_at 正确建立基线并捕获实时增量用户输入与模型响应", async () => {
		const home = createIsolatedHome();
		const startedAt = Date.parse("2026-12-04T08:00:00.000Z");
		const transcriptPath = writeAntigravityTranscript(home, CONVERSATION_ID, [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T08:00:10.000Z",
				content: "<USER_REQUEST>\n首发交接报告\n</USER_REQUEST>",
			},
		]);
		const summary = makeSummary({ startedAt });

		// 首次读取：基线应识别本代启动后的 step 0 USER_INPUT
		const baseline = await readNativeAgentConversationActivity({
			workspaceId: "ws-1",
			summary,
			cursor: null,
			observedAtMs: Date.parse("2026-12-04T08:00:12.000Z"),
		});
		expect(baseline).not.toBeNull();
		expect(baseline?.events).toEqual([]);
		expect(baseline?.acceptedUserInputsBaselineCoversWholeIncarnation).toBe(true);
		expect(baseline?.acceptedUserInputsAlreadyPresentWhenBaselineWasEstablished).toHaveLength(1);
		expect(baseline?.acceptedUserInputsAlreadyPresentWhenBaselineWasEstablished?.[0]?.submittedPromptText).toBe(
			"首发交接报告",
		);

		// 追加 SYSTEM_MESSAGE + 真实人类跟进消息 + 模型回复
		appendFileSync(
			transcriptPath,
			`${[
				{
					step_index: 1,
					source: "SYSTEM",
					type: "SYSTEM_MESSAGE",
					status: "DONE",
					created_at: "2026-12-04T08:00:15.000Z",
					content: "ignored system message",
				},
				{
					step_index: 2,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: "2026-12-04T08:00:20.000Z",
					content: "<USER_REQUEST>\n请开始实现\n</USER_REQUEST>",
				},
				{
					step_index: 3,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: "2026-12-04T08:00:25.000Z",
					content: "好的，开始实现。",
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
			"utf8",
		);
		const incremental = await readNativeAgentConversationActivity({
			workspaceId: "ws-1",
			summary,
			cursor: baseline?.cursor ?? null,
			observedAtMs: Date.parse("2026-12-04T08:00:26.000Z"),
		});
		expect(incremental?.events.map((event) => event.activityKind)).toEqual(["accepted_user_input", "agent_output"]);
		expect(incremental?.events[0]?.submittedPromptText).toBe("请开始实现");
		expect(incremental?.antigravityPromptCacheReferenceObservation).toEqual({
			observedAtMs: Date.parse("2026-12-04T08:00:25.000Z"),
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
			antigravityNativeResponse: { nativeSessionId: CONVERSATION_ID, stepIndex: 3, modelId: null },
		});
	});

	it("F01：整秒精度 created_at 与毫秒级 startedAt/baselineAtMs 落在同一秒时不漏检基线与增量输入", async () => {
		expect(alignEpochMsFloorToAntigravitySecondPrecision(Date.parse("2026-12-04T08:00:10.987Z"))).toBe(
			Date.parse("2026-12-04T08:00:10.000Z"),
		);

		const home = createIsolatedHome();
		// startedAt 带毫秒 .750Z，而真实 agy 写入的 created_at 为整秒 .000Z（同秒内早 750ms）
		const startedAt = Date.parse("2026-12-04T08:00:10.750Z");
		const transcriptPath = writeAntigravityTranscript(home, CONVERSATION_ID, [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T08:00:10Z",
				content: "<USER_REQUEST>\n同秒首发输入\n</USER_REQUEST>",
			},
		]);
		const summary = makeSummary({ startedAt });

		const baseline = await readNativeAgentConversationActivity({
			workspaceId: "ws-1",
			summary,
			cursor: null,
			observedAtMs: Date.parse("2026-12-04T08:00:20.650Z"),
		});
		expect(baseline?.acceptedUserInputsAlreadyPresentWhenBaselineWasEstablished).toHaveLength(1);
		expect(baseline?.acceptedUserInputsAlreadyPresentWhenBaselineWasEstablished?.[0]?.submittedPromptText).toBe(
			"同秒首发输入",
		);

		// 追加的新消息 created_at 为整秒 08:00:20Z，与 baselineAtMs (08:00:20.650Z) 落在同一秒
		appendFileSync(
			transcriptPath,
			`${JSON.stringify({
				step_index: 1,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T08:00:20Z",
				content: "<USER_REQUEST>\n与基线同秒的新输入\n</USER_REQUEST>",
			})}\n`,
			"utf8",
		);
		const incremental = await readNativeAgentConversationActivity({
			workspaceId: "ws-1",
			summary,
			cursor: baseline?.cursor ?? null,
			observedAtMs: Date.parse("2026-12-04T08:00:20.900Z"),
		});
		expect(incremental?.events).toHaveLength(1);
		expect(incremental?.events[0]?.activityKind).toBe("accepted_user_input");
		expect(incremental?.events[0]?.submittedPromptText).toBe("与基线同秒的新输入");
	});
});
