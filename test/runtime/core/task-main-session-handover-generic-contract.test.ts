import { describe, expect, it } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import {
	isTaskMainSessionHandoverModelOverrideSupported,
	listTaskMainSessionHandoverTargetCapabilities,
	validateTaskMainSessionHandoverModelOverride,
} from "../../../src/core/task-main-session-handover-agent-capabilities";
import {
	buildDefaultTaskMainSessionHandoverReportPromptBody,
	HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER,
	isTaskMainSessionHandoverCleanSwitchWithoutPrompt,
	isTaskMainSessionHandoverMaterialSelectionDefault,
	isTaskMainSessionHandoverNativeForkRequested,
	normalizeTaskMainSessionHandoverMaterialSelection,
	resolveTaskMainSessionHandoverTargetAgentId,
	taskMainSessionHandoverDestinationSchema,
	taskMainSessionHandoverMaterialSelectionSchema,
	taskMainSessionHandoverRecordSchema,
	taskMainSessionHandoverRequestSchema,
} from "../../../src/core/task-main-session-handover-contract";
import {
	applyTaskMainSessionHandoverMaterialSelection,
	renderTaskMainSessionHandoverReportPrompt,
} from "../../../src/server/task-main-session-handover-coordinator";

const maintainedAgentIds = ["claude", "codex", "cursor", "droid", "kiro", "kimi", "omp"] as const;

describe("跨 harness 主会话交接契约", () => {
	it.each(["claude", "codex", "cursor", "kimi", "omp"] as const)(
		"既有 %s peer 保留目标 Agent，忽略新建上下文选项",
		(agentId) => {
			const destination = taskMainSessionHandoverDestinationSchema.parse({
				kind: "existing_agent_session",
				agentId,
				taskConversationSessionId: "peer",
				contextInheritanceMode: "fork_complete_native_conversation",
			});
			expect(destination).toEqual({ kind: "existing_agent_session", agentId, taskConversationSessionId: "peer" });
			expect(resolveTaskMainSessionHandoverTargetAgentId(destination)).toBe(agentId);
			expect(isTaskMainSessionHandoverNativeForkRequested(destination)).toBe(false);
		},
	);

	it.each(["droid", "kiro", "shell", "cline"])("本轮不扩展既有 %s peer", (agentId) => {
		expect(
			taskMainSessionHandoverDestinationSchema.safeParse({
				kind: "existing_agent_session",
				agentId,
				taskConversationSessionId: "peer",
			}).success,
		).toBe(false);
	});
	it.each(maintainedAgentIds)("允许新建 %s 接任，并保留显式目标身份", (agentId) => {
		const destination = { kind: "new_agent_session", agentId };
		expect(taskMainSessionHandoverDestinationSchema.parse(destination)).toEqual(destination);
	});

	it.each(["cline", "opencode", "gemini", "unknown"])("不启用未维护或禁用的 %s", (agentId) => {
		expect(taskMainSessionHandoverDestinationSchema.safeParse({ kind: "new_agent_session", agentId }).success).toBe(
			false,
		);
	});

	it("非 Codex 报告不携带 Codex 专用斜杠命令", () => {
		const record = taskMainSessionHandoverRecordSchema.parse({
			handoverId: "handover-1",
			sourceTaskConversationSessionId: "source",
			targetTaskConversationSessionId: "target",
			destination: { kind: "new_agent_session", agentId: "claude" },
			status: "report_delivery_pending",
			createdAt: 1,
			updatedAt: 1,
			userContextNotes: "",
			additionalPlanReferencePaths: [],
			materialDirectoryPath: "/persistent/handover",
			errorMessage: null,
			reportDeliveryStartedAt: null,
		});
		const prompt = renderTaskMainSessionHandoverReportPrompt(record);
		expect(prompt).not.toMatch(/^\/plan /u);
		expect(prompt).toContain("KANBAN_MAIN_SESSION_HANDOVER_REPORT:handover-1:report:0");
		expect(prompt).toContain("汇报之后等待用户下一条消息");
	});

	it("旧 Codex 目标继续逐字兼容", () => {
		expect(taskMainSessionHandoverDestinationSchema.parse({ kind: "new_codex_session" })).toEqual({
			kind: "new_codex_session",
		});
		expect(
			taskMainSessionHandoverDestinationSchema.parse({
				kind: "existing_codex_session",
				taskConversationSessionId: "peer",
			}),
		).toEqual({ kind: "existing_codex_session", taskConversationSessionId: "peer" });
	});

	it("新交接模式与材料筛选 schema 保持默认向后兼容", () => {
		const minimalRequest = taskMainSessionHandoverRequestSchema.parse({
			taskId: "task-1",
			expectedMainTaskConversationSessionId: "task-1",
			requestId: "11111111-1111-4111-8111-111111111111",
			destination: { kind: "existing_agent_session", agentId: "codex", taskConversationSessionId: "peer-1" },
		});
		expect(minimalRequest.handoverPromptMode).toBeUndefined();
		expect(isTaskMainSessionHandoverCleanSwitchWithoutPrompt(minimalRequest)).toBe(false);

		const cleanRequest = taskMainSessionHandoverRequestSchema.parse({
			taskId: "task-1",
			expectedMainTaskConversationSessionId: "task-1",
			requestId: "22222222-2222-4222-8222-222222222222",
			destination: { kind: "existing_agent_session", agentId: "codex", taskConversationSessionId: "peer-1" },
			handoverPromptMode: "clean_switch_without_prompt",
		});
		expect(isTaskMainSessionHandoverCleanSwitchWithoutPrompt(cleanRequest)).toBe(true);

		const parsedSelection = taskMainSessionHandoverMaterialSelectionSchema.parse({});
		expect(isTaskMainSessionHandoverMaterialSelectionDefault(parsedSelection)).toBe(true);
		expect(
			normalizeTaskMainSessionHandoverMaterialSelection({
				excludedPlanReferencePaths: [" /a/plan.md ", "", "/a/plan.md"],
			}).excludedPlanReferencePaths,
		).toEqual(["/a/plan.md"]);
	});

	it("默认提示词全选时与旧版逐字一致，取消信息段后动态同步读取引导语", () => {
		const record = taskMainSessionHandoverRecordSchema.parse({
			handoverId: "handover-exact",
			sourceTaskConversationSessionId: "source",
			targetTaskConversationSessionId: "target",
			destination: { kind: "new_codex_session" },
			status: "report_delivery_pending",
			createdAt: 1,
			updatedAt: 1,
			userContextNotes: "",
			additionalPlanReferencePaths: [],
			materialDirectoryPath: "/persistent/handover",
			errorMessage: null,
			reportDeliveryStartedAt: null,
		});
		expect(renderTaskMainSessionHandoverReportPrompt(record)).toBe(
			`/plan KANBAN_MAIN_SESSION_HANDOVER_REPORT:handover-exact:report:0
你现在接任本任务的 Main Session。此前作为协作会话的职责限制已被本次明确交接取代。
先读取持久交接材料：/persistent/handover/HANDOVER.md。
读取其中的任务需求、用户约束、计划引用、前任最后一条消息；需要补充证据时按需读取 transcript 与当前工作区。
此次只做只读梳理，不编辑文件、不提交、不部署、不自动运行 RVF，也不自行继续实施。
用简体中文汇报三部分：计划总览、已经实现、有待进行。区分有证据的事实、未完成事项与未知项，不把前任声称完成当作已验证。
汇报之后等待用户下一条消息。交接不是重新授权旧计划的实施，也不表示用户批准了任何未确认的计划。`,
		);

		const withoutTranscriptOrLastMessage = buildDefaultTaskMainSessionHandoverReportPromptBody({
			includeTranscriptReferences: false,
			includeLastAgentMessage: false,
		});
		expect(withoutTranscriptOrLastMessage).toContain(
			"读取其中的任务需求、用户约束、计划引用；需要补充证据时按需读取当前工作区。",
		);
		expect(withoutTranscriptOrLastMessage).not.toContain("transcript");
		expect(withoutTranscriptOrLastMessage).not.toContain("前任最后一条消息");

		const minimalBody = buildDefaultTaskMainSessionHandoverReportPromptBody({
			includeTaskPrompt: false,
			includePlanReferences: false,
			includeEmbeddedPlanReferences: false,
			includeLastAgentMessage: false,
			includeTranscriptReferences: false,
			includeWorkspaceGitState: false,
		});
		expect(minimalBody).not.toContain("读取其中的");
		expect(minimalBody).not.toContain("需要补充证据时");
	});

	it("支持自定义提示词占位符替换与关闭 Codex /plan 前缀，同时保留协议标记首行", () => {
		const record = taskMainSessionHandoverRecordSchema.parse({
			handoverId: "handover-custom",
			sourceTaskConversationSessionId: "source",
			targetTaskConversationSessionId: "target",
			destination: { kind: "new_agent_session", agentId: "codex" },
			status: "report_delivery_pending",
			createdAt: 1,
			updatedAt: 1,
			userContextNotes: "",
			additionalPlanReferencePaths: [],
			materialDirectoryPath: "/persistent/$&/$$/custom",
			customReportPromptBody: `    请直接阅读 ${HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER}\r\n    并继续核对。\r\n\n  `,
			includeCodexPlanPrefix: false,
			errorMessage: null,
			reportDeliveryStartedAt: null,
			reportDeliveryAttempt: 2,
		});
		const rendered = renderTaskMainSessionHandoverReportPrompt(record);
		expect(rendered).toBe(
			"KANBAN_MAIN_SESSION_HANDOVER_REPORT:handover-custom:report:2\n    请直接阅读 /persistent/$&/$$/custom/HANDOVER.md\n    并继续核对。",
		);
		expect(rendered).toBe(rendered.trim());
	});

	it("材料裁剪按勾选项过滤计划、脱敏 transcript 来源路径、清理对应缺失提示，并按 workspacePath 解析相对排除路径", () => {
		const filtered = applyTaskMainSessionHandoverMaterialSelection(
			{
				taskTitle: "任务标题",
				taskPrompt: "原始需求",
				sourceTaskConversationSessionId: "task-1",
				sourceAgentId: "claude",
				sourceNativeConversationSessionId: "native-1",
				workspacePath: "/repo",
				currentWorkPhaseGoal: "阶段目标",
				planReferences: [
					{
						absolutePath: "/repo/.plan/keep.md",
						approvalStatus: "approved",
						evidenceDescription:
							"原 Claude ExitPlanMode 成功回执与计划正文逐字匹配：/home/transcript.jsonl#tool_use_id=tu-1",
					},
					{ absolutePath: "/repo/.plan/drop.md", approvalStatus: "unconfirmed", evidenceDescription: "draft" },
					{
						absolutePath: `${process.cwd()}/.plan/drop.md`,
						approvalStatus: "unconfirmed",
						evidenceDescription: "cwd-same-rel-path",
					},
				],
				embeddedPlanReferences: [
					{ text: "embedded plan", sourceReference: "msg-1", approvalStatus: "unconfirmed" },
				],
				transcriptReferences: ["/home/transcript.jsonl"],
				lastAgentMessage: { text: "最后消息", sourceReference: "/home/transcript.jsonl" },
				workspaceGitStatus: "M a.ts",
				workspaceHeadCommit: "abcdef",
				missingMaterialDescriptions: [
					"意图缺口",
					"无法读取任务工作目录的 git 状态，未以主仓库状态代替。",
					"无法确认任务工作目录的 HEAD。",
					"计划引用不可读取：/repo/.plan/drop.md",
					"预览只扫描 transcript 头尾，历史中段的计划引用可能未被发现；已保留完整 transcript 引用。",
					"其他缺口",
				],
				userContextNotes: "补充说明",
				userIntentContext: {
					providerName: "test",
					providerAvailability: "unavailable",
					asOf: 1,
					workUnitReference: { workspaceId: "ws", taskId: "task-1", taskIncarnationCreatedAtEpochMs: 1 },
					conversationSessionReferences: [],
					userIntentContextText: "意图正文",
					sourceReferences: ["ref-1"],
					missingContextParts: ["意图缺口"],
				},
			},
			{
				includeTaskPrompt: false,
				includeCurrentWorkPhaseGoal: false,
				includePlanReferences: true,
				excludedPlanReferencePaths: [".plan/drop.md"],
				includeEmbeddedPlanReferences: false,
				includeTranscriptReferences: false,
				includeLastAgentMessage: true,
				includeWorkspaceGitState: false,
				includeUserIntentContext: false,
				includeMissingMaterialDescriptions: true,
			},
		);
		expect(filtered.sourceNativeConversationSessionId).toBe("native-1");
		expect(filtered.workspacePath).toBe("/repo");
		expect(filtered.taskPrompt).toBe("");
		expect(filtered.currentWorkPhaseGoal).toBeNull();
		expect(filtered.planReferences.map((entry) => entry.absolutePath)).toEqual([
			"/repo/.plan/keep.md",
			`${process.cwd()}/.plan/drop.md`,
		]);
		expect(filtered.planReferences[0]?.evidenceDescription).not.toContain("/home/transcript.jsonl");
		expect(filtered.planReferences[0]?.evidenceDescription).toContain("#tool_use_id=tu-1");
		expect(filtered.embeddedPlanReferences).toEqual([]);
		expect(filtered.transcriptReferences).toEqual([]);
		expect(filtered.lastAgentMessage?.text).toBe("最后消息");
		expect(filtered.lastAgentMessage?.sourceReference).not.toContain("/home/transcript.jsonl");
		expect(filtered.workspaceGitStatus).toBeNull();
		expect(filtered.workspaceHeadCommit).toBeNull();
		expect(filtered.userIntentContext).toBeUndefined();
		expect(filtered.missingMaterialDescriptions).toEqual(["其他缺口"]);
	});

	it("可选 modelId 契约与目标能力校验矩阵（支持白名单、Cursor 模型规则与既有 peer 拒绝）", () => {
		const parsedWithModel = taskMainSessionHandoverRequestSchema.parse({
			taskId: "task-1",
			expectedMainTaskConversationSessionId: "task-1",
			requestId: "33333333-3333-4333-8333-333333333333",
			destination: { kind: "new_agent_session", agentId: "codex" },
			modelId: "  gpt-6.3-astra  ",
		});
		expect(parsedWithModel.modelId).toBe("gpt-6.3-astra");
		expect(
			taskMainSessionHandoverRequestSchema.safeParse({
				taskId: "task-1",
				expectedMainTaskConversationSessionId: "task-1",
				requestId: "33333333-3333-4333-8333-333333333333",
				destination: { kind: "new_agent_session", agentId: "codex" },
				modelId: "   ",
			}).success,
		).toBe(false);

		expect(
			validateTaskMainSessionHandoverModelOverride({ kind: "new_agent_session", agentId: "codex" }, undefined),
		).toEqual({ ok: true, override: undefined });
		expect(
			validateTaskMainSessionHandoverModelOverride({ kind: "new_agent_session", agentId: "codex" }, "gpt-6.3-astra"),
		).toEqual({ ok: true, override: { agentId: "codex", modelId: "gpt-6.3-astra" } });
		expect(
			validateTaskMainSessionHandoverModelOverride({ kind: "new_agent_session", agentId: "cursor" }, "composer-1.5"),
		).toEqual({ ok: true, override: { agentId: "cursor", modelId: "composer-1.5" } });
		expect(
			validateTaskMainSessionHandoverModelOverride({ kind: "new_agent_session", agentId: "cursor" }, "gpt-6.3-astra")
				.ok,
		).toBe(false);
		for (const unsupported of ["antigravity", "droid", "kiro"] as const) {
			expect(isTaskMainSessionHandoverModelOverrideSupported(unsupported)).toBe(false);
			expect(
				validateTaskMainSessionHandoverModelOverride(
					{ kind: "new_agent_session", agentId: unsupported },
					"any-model",
				).ok,
			).toBe(false);
		}
		expect(
			validateTaskMainSessionHandoverModelOverride(
				{ kind: "existing_agent_session", agentId: "codex", taskConversationSessionId: "peer-1" },
				"gpt-6.3-astra",
			).ok,
		).toBe(false);

		const source = runtimeTaskSessionSummarySchema.parse({
			taskId: "task-1",
			state: "awaiting_review",
			agentId: "claude",
			workspacePath: "/repo",
			pid: null,
			startedAt: null,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
		});
		const capabilities = listTaskMainSessionHandoverTargetCapabilities(source);
		expect(capabilities.find((entry) => entry.agentId === "codex")?.supportsModelOverride).toBe(true);
		expect(capabilities.find((entry) => entry.agentId === "antigravity")?.supportsModelOverride).toBe(false);
	});
});
