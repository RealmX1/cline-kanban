import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	extractIntentEvidenceEntries,
	filterIntentEvidenceEntries,
} from "@/components/detail-panels/task-conversation-intent-evidence-view";
import {
	filterMessagesForCondensedLens,
	TaskSessionContextOverviewPanel,
} from "@/components/detail-panels/task-session-context-overview-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetTaskConversationHistoryClientCacheForTests } from "@/runtime/task-conversation-history-client-cache";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryPageResponse,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import {
	resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests,
	startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins,
	USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
} from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";

const { fetchPage, fetchBodies, readCached, saveConfig } = vi.hoisted(() => ({
	fetchPage: vi.fn(),
	fetchBodies: vi.fn(),
	readCached: vi.fn(),
	saveConfig: vi.fn(),
}));

vi.mock("@/runtime/task-conversation-history-query", () => ({
	fetchTaskConversationHistoryPage: fetchPage,
	fetchTaskConversationHistoryMessageBodies: fetchBodies,
	readCachedTaskConversationHistory: readCached,
}));

vi.mock("@/runtime/runtime-config-query", () => ({
	fetchRuntimeConfig: async () => ({
		userInterfacePreferencesSharedAcrossBrowserOrigins:
			USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
	}),
	saveRuntimeConfig: saveConfig,
}));

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function createStructuredMessages(): RuntimeTaskChatMessage[] {
	return [
		{
			id: "msg-user-goal",
			role: "user",
			content: "实现终端内联三态对开对照面板，支持左右与上下分栏。",
			createdAt: 1797200000000,
			meta: {
				messageAuthorship: "human_typed",
				provenance: { author: "human", initiator: "human", method: "native", evidence: "native" },
				intentEvidenceSignals: [
					{
						signalId: "sig-user-goal",
						channel: "typed_user_prompt",
						channelConfidence: "high",
						isAgentAuthoredChannel: false,
						isPureAcknowledgement: false,
						textPreview: "实现终端内联三态对开对照面板，支持左右与上下分栏。",
					},
				],
			},
		},
		{
			id: "msg-programmatic-noise",
			role: "user",
			content: "<system-reminder>内部程序化注入上下文</system-reminder>",
			createdAt: 1797200001000,
			meta: {
				messageAuthorship: "programmatic_injection",
				noiseFlags: [
					{
						detector: "system_reminder_wrapper",
						recommendedForRemovalByDefault: true,
					},
				],
				intentEvidenceSignals: [
					{
						signalId: "sig-programmatic",
						channel: "programmatic_prompt_injection_declared_by_delivery_layer",
						channelConfidence: "low",
						isAgentAuthoredChannel: false,
						isPureAcknowledgement: false,
						textPreview: "内部程序化注入上下文",
					},
				],
			},
		},
		{
			id: "msg-decision-qa",
			role: "tool",
			content: "选择持久化方案",
			createdAt: 1797200002000,
			meta: {
				toolName: "ask_question",
				messageAuthorship: "human_decision_note",
				structuredDecisionDisplay: {
					decisionToolName: "ask_question",
					resolutionState: "answered",
					pairingRole: "complete",
					questions: [
						{
							id: "q1",
							questionText: "偏好如何持久化？",
							options: [{ label: "布局持久化 + 开关会话内记忆" }],
							multiSelect: false,
							selectedOptionLabels: ["布局持久化 + 开关会话内记忆"],
							freeTextNote: "还要支持两个窗格各自只显示自己",
						},
					],
				},
				intentEvidenceSignals: [
					{
						signalId: "sig-agent-q",
						channel: "agent_posed_decision_question_with_options",
						channelConfidence: "medium",
						isAgentAuthoredChannel: true,
						isPureAcknowledgement: false,
						textPreview: "偏好如何持久化？",
					},
					{
						signalId: "sig-human-option",
						channel: "structured_question_selected_option",
						channelConfidence: "high",
						isAgentAuthoredChannel: false,
						isPureAcknowledgement: false,
						textPreview: "布局持久化 + 开关会话内记忆",
					},
					{
						signalId: "sig-human-note",
						channel: "structured_question_free_text_note",
						channelConfidence: "high",
						isAgentAuthoredChannel: false,
						isPureAcknowledgement: false,
						textPreview: "还要支持两个窗格各自只显示自己",
					},
				],
			},
		},
		{
			id: "msg-pure-ack",
			role: "user",
			content: "好的",
			createdAt: 1797200003000,
			meta: {
				messageAuthorship: "human_typed",
				provenance: { author: "human", initiator: "human", method: "native", evidence: "native" },
				intentEvidenceSignals: [
					{
						signalId: "sig-ack",
						channel: "typed_user_prompt",
						channelConfidence: "high",
						isAgentAuthoredChannel: false,
						isPureAcknowledgement: true,
						textPreview: "好的",
					},
				],
			},
		},
		{
			id: "msg-assistant-final",
			role: "assistant",
			content: "已完成终端三态对开面板的核心架构方案与验收清单。",
			createdAt: 1797200004000,
			meta: {
				assistantTier: "turn_final_response",
			},
		},
	];
}

function createSummary(overrides?: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
	return {
		taskId: "c80f4",
		state: "running",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		agentId: "antigravity",
		workspacePath: "/tmp/repo",
		pid: 1234,
		startedAt: 1797200000000,
		updatedAt: 1797200005000,
		lastOutputAt: 1797200005000,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		agentWorkProgressEntries: [
			{
				progressEntryId: "p1",
				progressText: "正在实现终端三态对开面板与 11 通道意图视图",
				outcome: "in_progress",
				recordedAt: 1797200004000,
				updatedAt: 1797200004000,
				owningKanbanTaskConversationSessionId: "c80f4",
				owningNativeConversationSessionId: null,
				owningRuntimeSessionIncarnationId: "inc-1",
				progressMutationFingerprint: "fp-1",
			},
		],
		runtimeSessionIncarnationId: "inc-1",
		...overrides,
	};
}

describe("TaskSessionContextOverviewPanel", () => {
	let root: Root;
	let container: HTMLDivElement;
	let previousActEnvironment: boolean | undefined;

	beforeEach(async () => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		resetTaskConversationHistoryClientCacheForTests();
		resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
		fetchPage.mockReset();
		fetchBodies.mockReset();
		readCached.mockReset();
		saveConfig.mockReset();
		readCached.mockResolvedValue(null);
		const page: RuntimeTaskConversationHistoryPageResponse = {
			availability: "available",
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-1",
			detailLevel: "skeleton",
			deltaMode: "full_page",
			messages: createStructuredMessages(),
		};
		fetchPage.mockResolvedValue(page);
		saveConfig.mockResolvedValue({});
		await startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
		if (previousActEnvironment === undefined) {
			delete actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		} else {
			actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
		}
	});

	it("does not trigger history or L2 cache reads when enabled=false, and shares one fetch across all 3 lenses", async () => {
		const scrollRef = createRef<HTMLElement>() as { current: HTMLElement | null };
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						enabled={false}
						isVisible={false}
						scrollContainerRef={scrollRef}
					/>
				</TooltipProvider>,
			);
		});
		expect(fetchPage).not.toHaveBeenCalled();
		expect(readCached).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						taskOverview={{
							title: "终端内联三态对开面板",
							taskDescription: "在终端面板内提供可调三态对开对照与任务意图锚点。",
							initialPrompt: "# 原始需求\n帮助用户在 context switch 后快速回顾任务。",
							isSideSession: true,
							sessionDisplayName: "方案复核",
						}}
						summary={createSummary()}
						enabled
						isVisible
						viewMode="split"
						onViewModeChange={vi.fn()}
						scrollContainerRef={scrollRef}
					/>
				</TooltipProvider>,
			);
		});

		expect(fetchPage).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("终端内联三态对开面板");
		expect(container.textContent).toContain("侧会话 · 方案复核");
		expect(container.textContent).toContain("正在实现终端三态对开面板与 11 通道意图视图");
		// 默认隐藏程序化注入与纯确认，同时展示可点击过滤提示
		expect(container.querySelector("[data-condensed-toggle-noise]")?.getAttribute("aria-label")).toBe(
			"已过滤 1 条注入噪声",
		);
		expect(container.querySelector("[data-condensed-toggle-pure-ack]")?.getAttribute("aria-label")).toBe(
			"隐藏 1 条纯确认",
		);
		expect(container.querySelector("[data-context-condensed-scroll-container]")?.textContent).not.toContain(
			"内部程序化注入上下文",
		);

		// 切至「用户意图」再切至「全量文档」再切回「会话缩略」：严格零重复网络拉取
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="intent_evidence"]')?.click();
		});
		expect(container.querySelector("[data-task-conversation-intent-evidence-view]")).not.toBeNull();
		expect(container.textContent).toContain("还要支持两个窗格各自只显示自己");

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="full_document"]')?.click();
		});
		expect(container.querySelector("[data-task-conversation-transcript-document-reader]")).not.toBeNull();
		expect(fetchPage).toHaveBeenCalledTimes(1);

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="condensed"]')?.click();
		});
		expect(fetchPage).toHaveBeenCalledTimes(1);
	});

	it("auto-previews Initial Prompt when taskDescription is empty and expands full Markdown on click", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						taskOverview={{
							title: "无独立概况任务",
							taskDescription: null,
							initialPrompt: "第一行需求\n第二行需求\n第三行需求\n第四行被截断预览",
						}}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});

		const preview = container.querySelector("[data-task-context-initial-prompt-preview]");
		expect(preview?.textContent).toContain("第一行需求");
		expect(preview?.textContent).not.toContain("第四行被截断预览");

		act(() => {
			container.querySelector<HTMLButtonElement>("[data-task-context-initial-prompt-toggle]")?.click();
		});
		expect(container.querySelector("[data-task-context-initial-prompt-body]")?.textContent).toContain(
			"第四行被截断预览",
		);
	});

	it("filters 11-channel intent signals and locates a signal back into condensed timeline with spotlight", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="intent_evidence"]')?.click();
		});

		// 默认包含人类输入与 Agent 拟定，且隐藏纯确认
		expect(container.querySelectorAll("[data-intent-evidence-item]").length).toBe(5);
		expect(container.querySelector('[data-intent-authorship="human"]')).not.toBeNull();
		expect(container.querySelector('[data-intent-authorship="agent"]')).not.toBeNull();

		// 筛选仅高置信人类指令：过滤掉 agent-authored 与 low-confidence programmatic
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-intent-filter="human_high"]')?.click();
		});
		expect(container.querySelectorAll("[data-intent-evidence-item]").length).toBe(3);

		// 点击定位按钮跳转回缩略流并高亮目标消息
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-intent-locate-message-id="msg-decision-qa"]')?.click();
		});
		expect(
			container
				.querySelector("[data-task-session-context-overview-panel]")
				?.getAttribute("data-active-context-lens"),
		).toBe("condensed");
		expect(
			container.querySelector('[data-history-message-id="msg-decision-qa"][data-spotlight-message="true"]'),
		).not.toBeNull();
	});

	it("gracefully degrades intent evidence view when legacy messages lack meta.intentEvidenceSignals", () => {
		const legacyMessages: RuntimeTaskChatMessage[] = [
			{ id: "m1", role: "user", content: "修复移动端滚动问题", createdAt: 10 },
			{ id: "m2", role: "user", content: "ok", createdAt: 20 },
			{
				id: "m3",
				role: "tool",
				content: "rejected",
				createdAt: 30,
				meta: {
					toolRejection: {
						toolName: "run_command",
						reasonText: "不要运行 rm -rf",
					},
				},
			},
		];
		const extracted = extractIntentEvidenceEntries(legacyMessages);
		expect(extracted.isFallbackDerived).toBe(true);
		expect(extracted.hasAnyStructuredSignals).toBe(false);
		expect(extracted.entries.map((entry) => entry.channel)).toEqual([
			"typed_user_prompt",
			"typed_user_prompt",
			"tool_use_rejection",
		]);
		const filtered = filterIntentEvidenceEntries(extracted.entries, "all", true);
		expect(filtered.hiddenAcknowledgementCount).toBe(1);
		expect(filtered.visibleEntries.map((entry) => entry.messageId)).toEqual(["m1", "m3"]);
		expect(
			filterIntentEvidenceEntries(extracted.entries, "human_high", false).visibleEntries.map(
				(entry) => entry.messageId,
			),
		).toEqual(["m3"]);
	});

	it("带来源的来信、混合内容和未确认的旧消息不能因用户角色进入真人高置信视图", () => {
		const messages: RuntimeTaskChatMessage[] = (["agent", "mixed", "unknown", "human"] as const).map((author, i) => ({
			id: author,
			role: "user",
			content: "请继续工作",
			createdAt: i + 1,
			meta: {
				messageAuthorship: "human_typed",
				provenance: { author, initiator: "human", method: "after_agent_turn", evidence: "verified_browser" },
				intentEvidenceSignals: [
					{
						signalId: author,
						channel: "typed_user_prompt",
						channelConfidence: "high",
						isAgentAuthoredChannel: false,
						isPureAcknowledgement: false,
					},
				],
			},
		}));
		const { entries } = extractIntentEvidenceEntries(messages);
		expect(entries.map((item) => item.author)).toEqual(["agent", "mixed", "unknown", "human"]);
		expect(
			filterIntentEvidenceEntries(entries, "human_high", false).visibleEntries.map((item) => item.messageId),
		).toEqual(["human"]);
	});

	it("只有与已核实的真人区间对应的独立信号进入高置信视图", () => {
		const prefix = "程序前言\n";
		const prompt = "请核实这项变动。\r\n另外请复查数字。";
		const preview = prompt.replaceAll("\r\n", "\n");
		const content = prefix + prompt;
		const msg: RuntimeTaskChatMessage = {
			id: "mixed",
			role: "user",
			content,
			createdAt: 42,
			meta: {
				provenance: {
					author: "mixed",
					initiator: "programmatic",
					method: "session_startup",
					evidence: "task_creation",
					segments: [
						{ author: "programmatic", start: 0, end: prefix.length },
						{ author: "human", start: prefix.length, end: content.length },
					],
				},
				intentEvidenceSignals: [content, preview, prefix].map((textPreview, i) => ({
					signalId: String(i),
					channel: "typed_user_prompt",
					channelConfidence: "high",
					textPreview,
					isAgentAuthoredChannel: false,
					isPureAcknowledgement: false,
				})),
			},
		};
		const { entries } = extractIntentEvidenceEntries([msg]);
		expect(
			filterIntentEvidenceEntries(entries, "human_high", false).visibleEntries.map((item) => item.textPreview),
		).toEqual([preview]);
	});

	it("shows non-disruptive freshness sync pill after 2s when user is scrolled up reading history", async () => {
		vi.useFakeTimers();
		const initialSummary = createSummary({ lastOutputAt: 1000 });
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={initialSummary}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => {
			await Promise.resolve();
		});
		expect(fetchPage).toHaveBeenCalledTimes(1);

		const scrollContainer = container.querySelector<HTMLDivElement>("[data-context-condensed-scroll-container]");
		expect(scrollContainer).not.toBeNull();
		Object.defineProperty(scrollContainer, "scrollHeight", { value: 1200, configurable: true });
		Object.defineProperty(scrollContainer, "clientHeight", { value: 400, configurable: true });
		Object.defineProperty(scrollContainer, "scrollTop", { value: 100, writable: true, configurable: true });

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={createSummary({ lastOutputAt: 5000 })}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});

		await act(async () => {
			vi.advanceTimersByTime(2100);
		});
		// 未自动覆盖用户滚动位置，而是显示同步胶囊
		expect(fetchPage).toHaveBeenCalledTimes(1);
		const syncPill = container.querySelector<HTMLButtonElement>("[data-context-fresh-output-pill]");
		expect(syncPill).not.toBeNull();

		await act(async () => {
			syncPill?.click();
		});
		expect(fetchPage).toHaveBeenCalledTimes(2);
	});

	it("filters programmatic noise and pure acknowledgements while keeping structured decisions in condensed lens", () => {
		const result = filterMessagesForCondensedLens(createStructuredMessages(), {
			hideProgrammaticNoise: true,
			hidePureAcknowledgements: true,
		});
		expect(result.hiddenProgrammaticNoiseCount).toBe(1);
		expect(result.hiddenPureAcknowledgementCount).toBe(1);
		expect(result.messages.map((m) => m.id)).toEqual(["msg-user-goal", "msg-decision-qa", "msg-assistant-final"]);
	});

	it("excludes noise-flagged machine handoffs from human_high and distinguishes rejected/endorsed agent plan bodies", () => {
		const messages: RuntimeTaskChatMessage[] = [
			{
				id: "handoff-noise",
				role: "user",
				content: "RVF_HANDOFF_FILE: /tmp/handoff.md",
				createdAt: 100,
				meta: {
					messageAuthorship: "human_typed",
					noiseFlags: [{ detector: "rvf_handoff_banner", recommendedForRemovalByDefault: true }],
					intentEvidenceSignals: [
						{
							signalId: "sig-handoff",
							channel: "typed_user_prompt",
							channelConfidence: "high",
							isAgentAuthoredChannel: false,
							isPureAcknowledgement: false,
							noiseFlags: [{ detector: "rvf_handoff_banner", recommendedForRemovalByDefault: true }],
							textPreview: "RVF_HANDOFF_FILE: /tmp/handoff.md",
						},
					],
				},
			},
			{
				id: "legacy-rejected-plan",
				role: "tool",
				content: "rejected",
				createdAt: 200,
				meta: {
					planLifecycle: {
						stage: "rejected",
						planText: "Agent 拟定的旧方案正文",
						followupInstructionText: null,
					},
				},
			},
			{
				id: "approved-plan-receipt",
				role: "tool",
				content: "User has approved your plan.",
				createdAt: 300,
				meta: {
					planLifecycle: {
						stage: "approved",
						planText: "Agent 撰写的获批计划正文",
						approvalEvidence: "User has approved your plan.",
					},
					intentEvidenceSignals: [
						{
							signalId: "sig-approved-plan",
							channel: "plan_acceptance_sidelong_endorsement",
							channelConfidence: "medium",
							isAgentAuthoredChannel: false,
							isPureAcknowledgement: false,
							textPreview: "Agent 撰写的获批计划正文",
						},
					],
				},
			},
			{
				id: "real-human",
				role: "user",
				content: "只改前端面板，不改后端接口。",
				createdAt: 400,
				meta: {
					messageAuthorship: "human_typed",
					intentEvidenceSignals: [
						{
							signalId: "sig-real-human",
							channel: "typed_user_prompt",
							channelConfidence: "high",
							isAgentAuthoredChannel: false,
							isPureAcknowledgement: false,
							textPreview: "只改前端面板，不改后端接口。",
						},
					],
				},
			},
		];

		const extracted = extractIntentEvidenceEntries(messages);
		// 混合批次中旧格式 rejected plan 仍被逐条降级提取，且正确归为 Agent 拟定的被驳回计划正文（绝非人类输入）
		const rejectedEntry = extracted.entries.find((entry) => entry.messageId === "legacy-rejected-plan");
		expect(rejectedEntry?.channel).toBe("plan_rejection_repudiated_plan_body");
		expect(rejectedEntry?.isAgentAuthoredChannel).toBe(true);
		expect(extracted.isFallbackDerived).toBe(true);
		expect(extracted.hasAnyStructuredSignals).toBe(true);

		// human_high 必须过滤掉机器交接噪声、被驳回计划正文和采纳背书，只保留真实高置信人类指令
		const highHuman = filterIntentEvidenceEntries(extracted.entries, "human_high", true);
		expect(highHuman.visibleEntries.map((entry) => entry.messageId)).toEqual(["real-human"]);
	});

	it("preserves legacy user instructions in mixed batches and locates coalesced cross-page Q&A cards", async () => {
		const mixedAndCoalescedPage: RuntimeTaskConversationHistoryPageResponse = {
			availability: "available",
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-mixed",
			detailLevel: "skeleton",
			deltaMode: "full_page",
			messages: [
				{
					id: "legacy-user-1",
					role: "user",
					content: "旧缓存里的一条历史需求",
					createdAt: 1000,
				},
				{
					id: "qa-call-1",
					role: "tool",
					content: "提问",
					createdAt: 2000,
					meta: {
						toolName: "AskUserQuestion",
						toolCallId: "tc-qa-1",
						structuredDecisionDisplay: {
							decisionToolName: "AskUserQuestion",
							toolCallId: "tc-qa-1",
							resolutionState: "pending_or_no_answer_recorded",
							pairingRole: "call_only",
							questions: [
								{
									id: "q1",
									questionText: "是否启用双窗格独显？",
									options: [{ label: "启用" }],
									multiSelect: false,
									selectedOptionLabels: [],
								},
							],
						},
						intentEvidenceSignals: [
							{
								signalId: "sig-qa-call",
								channel: "agent_posed_decision_question_with_options",
								channelConfidence: "medium",
								isAgentAuthoredChannel: true,
								isPureAcknowledgement: false,
								textPreview: "是否启用双窗格独显？",
							},
						],
					},
				},
				{
					id: "qa-answer-1",
					role: "tool",
					content: "回答",
					createdAt: 3000,
					meta: {
						toolName: "AskUserQuestion",
						toolCallId: "tc-qa-1",
						structuredDecisionDisplay: {
							decisionToolName: "AskUserQuestion",
							toolCallId: "tc-qa-1",
							resolutionState: "answered",
							pairingRole: "answer_only",
							questions: [
								{
									id: "q1",
									questionText: "是否启用双窗格独显？",
									options: [],
									multiSelect: false,
									selectedOptionLabels: ["启用"],
									freeTextNote: "两个窗格都要能切独显",
								},
							],
						},
						intentEvidenceSignals: [
							{
								signalId: "sig-qa-note",
								channel: "structured_question_free_text_note",
								channelConfidence: "high",
								isAgentAuthoredChannel: false,
								isPureAcknowledgement: false,
								textPreview: "两个窗格都要能切独显",
							},
						],
					},
				},
			],
		};
		fetchPage.mockResolvedValueOnce(mixedAndCoalescedPage);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="intent_evidence"]')?.click();
		});
		// 旧缓存里的历史需求没有因为批次中含结构化信号而被丢弃
		expect(container.textContent).toContain("旧缓存里的一条历史需求");
		expect(container.textContent).toContain("两个窗格都要能切独显");
		// 跨页合并后回答备注的定位 ID 已统一到合并卡片 qa-call-1
		const locateBtn = container.querySelector<HTMLButtonElement>('[data-intent-locate-message-id="qa-call-1"]');
		expect(locateBtn).not.toBeNull();
		act(() => {
			locateBtn?.click();
		});
		expect(
			container.querySelector('[data-history-message-id="qa-call-1"][data-spotlight-message="true"]'),
		).not.toBeNull();
	});

	it("keeps live freshness sync alive across lens switches, catches up after in-flight fetches, and preserves condensed scroll when refreshing in full_document", async () => {
		vi.useFakeTimers();
		let resolveInFlightRefresh: ((value: RuntimeTaskConversationHistoryPageResponse) => void) | null = null;
		const basePage: RuntimeTaskConversationHistoryPageResponse = {
			availability: "available",
			nextCursor: null,
			notice: null,
			snapshotHeadCursor: "head-1",
			detailLevel: "skeleton",
			deltaMode: "full_page",
			messages: createStructuredMessages(),
		};
		fetchPage.mockReset();
		fetchPage
			.mockResolvedValueOnce(basePage)
			.mockImplementationOnce(
				() =>
					new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
						resolveInFlightRefresh = resolve;
					}),
			)
			.mockResolvedValue(basePage);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={createSummary({ lastOutputAt: 1000 })}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => {
			await Promise.resolve();
		});
		expect(fetchPage).toHaveBeenCalledTimes(1);

		// 把缩略流滚动停在上方 120px，然后切到全量文档底部
		const condensedScroll = container.querySelector<HTMLDivElement>("[data-context-condensed-scroll-container]");
		expect(condensedScroll).not.toBeNull();
		Object.defineProperty(condensedScroll, "scrollHeight", { value: 1200, configurable: true });
		Object.defineProperty(condensedScroll, "clientHeight", { value: 400, configurable: true });
		condensedScroll!.scrollTop = 120;
		act(() => {
			condensedScroll!.dispatchEvent(new Event("scroll"));
		});

		// 触发新输出后在 2s 窗口内切换到 full_document：计时器不得被取消
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={createSummary({ lastOutputAt: 2000 })}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="full_document"]')?.click();
		});

		await act(async () => {
			vi.advanceTimersByTime(2100);
		});
		// 切视角后防抖刷新正常发出（第 2 次 fetch，正处于在途态）
		expect(fetchPage).toHaveBeenCalledTimes(2);

		// 在第 2 次刷新尚未返回期间，又有最后一次输出与交棒到达
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={createSummary({ lastOutputAt: 4000, turnOwner: "user", userTurnKind: "review" })}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(2100);
		});
		// 在途期间不会并发重复发第 3 次，但会登记补跑；一旦第 2 次返回，立即补发第 3 次同步
		expect(fetchPage).toHaveBeenCalledTimes(2);
		await act(async () => {
			resolveInFlightRefresh?.(basePage);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(fetchPage).toHaveBeenCalledTimes(3);

		// 切回缩略流：原 120px 阅读位置必须保持不变，不能被全量文档的自动刷新强制滚到底部
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="condensed"]')?.click();
		});
		expect(condensedScroll!.scrollTop).toBe(120);
	});

	it("bounds expanded anchor body with scroll container and exposes expand toggle for medium-length Chinese descriptions", async () => {
		const mediumChineseDescription =
			"在终端模式下提供内联三态对开对照面板，支持左右与上下分栏切换、任务锚点概况折叠以及三视角共享缓存阅读，避免窄栏下三行截断却缺少展开按钮。";
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						taskOverview={{
							title: "窄栏概况测试",
							taskDescription: mediumChineseDescription,
						}}
						enabled
						isVisible
						isCompact
					/>
				</TooltipProvider>,
			);
		});
		const anchorBody = container.querySelector("[data-task-context-anchor-body]");
		expect(anchorBody?.className).toContain("overflow-y-auto");
		expect(anchorBody?.className).toContain("max-h-24");
		expect(container.querySelector("[data-task-session-context-anchor-header]")?.className).toContain("max-h-[42%]");
		expect(container.querySelector("[data-task-context-description-toggle]")).not.toBeNull();
	});

	it("supplements legacy Q&A answers/rejections after coalescing and preserves chronological timestamps for cross-page plan approvals", () => {
		const t1000 = new Date(2026, 11, 15, 10, 0, 0).getTime();
		const t1015 = new Date(2026, 11, 15, 10, 15, 0).getTime();
		const t1030 = new Date(2026, 11, 15, 10, 30, 0).getTime();
		const messages: RuntimeTaskChatMessage[] = [
			{
				id: "qa-call-mixed",
				role: "tool",
				content: "提问",
				createdAt: t1000,
				meta: {
					toolName: "AskUserQuestion",
					toolCallId: "tc-mixed",
					structuredDecisionDisplay: {
						decisionToolName: "AskUserQuestion",
						toolCallId: "tc-mixed",
						resolutionState: "pending_or_no_answer_recorded",
						pairingRole: "call_only",
						questions: [
							{
								id: "q1",
								questionText: "是否覆盖配置？",
								options: [{ label: "覆盖" }, { label: "保留" }],
								multiSelect: false,
								selectedOptionLabels: [],
							},
						],
					},
					intentEvidenceSignals: [
						{
							signalId: "sig-mixed-call",
							channel: "agent_posed_decision_question_with_options",
							channelConfidence: "medium",
							isAgentAuthoredChannel: true,
							isPureAcknowledgement: false,
							textPreview: "是否覆盖配置？",
						},
					],
				},
			},
			{
				id: "qa-reject-legacy",
				role: "tool",
				content: "拒绝",
				createdAt: t1015,
				meta: {
					toolName: "AskUserQuestion",
					toolCallId: "tc-mixed",
					structuredDecisionDisplay: {
						decisionToolName: "AskUserQuestion",
						toolCallId: "tc-mixed",
						resolutionState: "user_rejected_without_answering",
						pairingRole: "answer_only",
						followupPromptExcerpt: "先不要改配置，直接改界面",
						questions: [
							{
								id: "q1",
								questionText: "是否覆盖配置？",
								options: [],
								multiSelect: false,
								selectedOptionLabels: [],
							},
						],
					},
				},
			},
			{
				id: "plan-propose",
				role: "tool",
				content: "计划提议",
				createdAt: t1000,
				meta: {
					toolName: "ExitPlanMode",
					toolCallId: "tc-plan",
					planLifecycle: {
						stage: "proposed",
						toolCallId: "tc-plan",
						planText: "实施计划正文",
					},
					intentEvidenceSignals: [
						{
							signalId: "sig-plan-propose",
							channel: "agent_proposed_plan_body_without_recorded_user_verdict",
							channelConfidence: "low",
							isAgentAuthoredChannel: true,
							isPureAcknowledgement: false,
							textPreview: "实施计划正文",
						},
					],
				},
			},
			{
				id: "mid-user-instruction",
				role: "user",
				content: "补充：还要兼容触控手势",
				createdAt: t1015,
				meta: {
					intentEvidenceSignals: [
						{
							signalId: "sig-mid-user",
							channel: "typed_user_prompt",
							channelConfidence: "high",
							isAgentAuthoredChannel: false,
							isPureAcknowledgement: false,
							textPreview: "补充：还要兼容触控手势",
						},
					],
				},
			},
			{
				id: "plan-approve",
				role: "tool",
				content: "User has approved your plan.",
				createdAt: t1030,
				meta: {
					toolName: "ExitPlanMode",
					toolCallId: "tc-plan",
					planLifecycle: {
						stage: "approved",
						toolCallId: "tc-plan",
						approvalEvidence: "User has approved your plan.",
					},
					intentEvidenceSignals: [
						{
							signalId: "sig-plan-approve",
							channel: "plan_acceptance_sidelong_endorsement",
							channelConfidence: "medium",
							isAgentAuthoredChannel: false,
							isPureAcknowledgement: false,
							textPreview: "实施计划正文",
						},
					],
				},
			},
		];

		const extracted = extractIntentEvidenceEntries(messages);
		const rejectedEntry = extracted.entries.find((e) => e.channel === "tool_use_rejection");
		expect(rejectedEntry).toBeDefined();
		expect(rejectedEntry?.textPreview).toContain("先不要改配置，直接改界面");
		expect(rejectedEntry?.messageId).toBe("qa-call-mixed");
		expect(rejectedEntry?.createdAt).toBe(t1015);

		const midIdx = extracted.entries.findIndex((e) => e.signalId === "sig-mid-user");
		const approveIdx = extracted.entries.findIndex((e) => e.channel === "plan_acceptance_sidelong_endorsement");
		expect(midIdx).toBeGreaterThan(-1);
		expect(approveIdx).toBeGreaterThan(midIdx);
		expect(extracted.entries[approveIdx]?.createdAt).toBe(t1030);
		expect(extracted.entries[approveIdx]?.messageId).toBe("plan-propose");
	});

	it("preserves newer sync pill across older refresh completion, cancels scroll-to-latest on manual scroll-up, and honors explicit sync during pagination", async () => {
		vi.useFakeTimers();
		let resolveRefresh1: ((value: RuntimeTaskConversationHistoryPageResponse) => void) | null = null;
		let resolveLoadOlder: ((value: RuntimeTaskConversationHistoryPageResponse) => void) | null = null;
		const pageWithOlder: RuntimeTaskConversationHistoryPageResponse = {
			availability: "available",
			nextCursor: "older-cursor",
			notice: null,
			snapshotHeadCursor: "head-1",
			detailLevel: "skeleton",
			deltaMode: "full_page",
			messages: createStructuredMessages(),
		};
		fetchPage.mockReset();
		fetchPage
			.mockResolvedValueOnce(pageWithOlder)
			.mockImplementationOnce(
				() =>
					new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
						resolveRefresh1 = resolve;
					}),
			)
			.mockImplementationOnce(
				() =>
					new Promise<RuntimeTaskConversationHistoryPageResponse>((resolve) => {
						resolveLoadOlder = resolve;
					}),
			)
			.mockResolvedValue(pageWithOlder);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={createSummary({ lastOutputAt: 1000 })}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => {
			await Promise.resolve();
		});

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-context-lens-tab="intent_evidence"]')?.click();
		});
		const intentScroll = container.querySelector<HTMLDivElement>("[data-context-intent-scroll-container]")!;
		Object.defineProperty(intentScroll, "scrollHeight", { value: 1200, configurable: true });
		Object.defineProperty(intentScroll, "clientHeight", { value: 400, configurable: true });
		intentScroll.scrollTop = 800;

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={createSummary({ lastOutputAt: 2000 })}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(2100);
		});
		expect(fetchPage).toHaveBeenCalledTimes(2);

		intentScroll.scrollTop = 100;
		act(() => {
			intentScroll.dispatchEvent(new Event("scroll"));
		});
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskSessionContextOverviewPanel
						workspaceId="ws-1"
						workspaceTaskId="c80f4"
						taskConversationSessionId="c80f4"
						summary={createSummary({ lastOutputAt: 5000 })}
						enabled
						isVisible
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(2100);
		});
		expect(container.querySelector("[data-context-fresh-output-pill]")).not.toBeNull();

		await act(async () => {
			resolveRefresh1?.(pageWithOlder);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(intentScroll.scrollTop).toBe(100);
		expect(container.querySelector("[data-context-fresh-output-pill]")).not.toBeNull();

		const loadOlderBtn = [...container.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("加载更早记录"),
		);
		expect(loadOlderBtn).toBeDefined();
		act(() => {
			loadOlderBtn?.click();
		});
		expect(fetchPage).toHaveBeenCalledTimes(3);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-context-fresh-output-pill]")?.click();
		});
		await act(async () => {
			resolveLoadOlder?.(pageWithOlder);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(fetchPage).toHaveBeenCalledTimes(4);
	});
});
