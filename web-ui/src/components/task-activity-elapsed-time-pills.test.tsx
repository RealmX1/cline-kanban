import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskActivityElapsedTimePills } from "@/components/task-activity-elapsed-time-pills";
import { selectPreferredTaskConversationSessionActivityObservations } from "@/components/task-conversation-session-activity-description";
import { TaskPromptSubmissionAcceptanceNotice } from "@/components/task-prompt-submission-acceptance-notice";
import { TooltipProvider } from "@/components/ui/tooltip";

const NOW_MS = Date.now();
const DAY_MS = 24 * 60 * 60_000;
const CREATED_AT_MS = NOW_MS - 3 * DAY_MS;

let container: HTMLDivElement;
let root: Root;
let previousActEnvironment: boolean | undefined;

function renderElapsedTimePills(
	taskOverrides: Partial<ComponentProps<typeof TaskActivityElapsedTimePills>["task"]> = {},
	nowMs = NOW_MS,
	revealTooltip = true,
) {
	act(() =>
		root.render(
			<>
				<TaskPromptSubmissionAcceptanceNotice
					acceptance={taskOverrides.agentConversationPromptSubmissionAcceptance}
				/>
				<TaskActivityElapsedTimePills
					task={{
						createdAt: CREATED_AT_MS,
						agentResponseGenerationStopped: null,
						lastConversationProgressObservation: null,
						...taskOverrides,
					}}
					nowMs={nowMs}
					revealTooltip={revealTooltip}
				/>
			</>,
		),
	);
	return container.querySelector<HTMLElement>("[data-task-created-at-pill]");
}

beforeEach(() => {
	previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
		.IS_REACT_ACT_ENVIRONMENT;
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	const baseRoot = createRoot(container);
	root = {
		render: (children: ReactNode) => baseRoot.render(<TooltipProvider>{children}</TooltipProvider>),
		unmount: () => baseRoot.unmount(),
	};
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
		previousActEnvironment;
});

describe("跨项目精简行的创建时间", () => {
	it("未悬停卡片时，键盘聚焦仍能打开各会话活动详情", async () => {
		renderElapsedTimePills({}, NOW_MS, false);
		const activityDetails = container.querySelector<HTMLElement>(
			"[data-task-conversation-session-activity-details]",
		)!;
		await act(async () => activityDetails.focus());
		expect(document.activeElement).toBe(activityDetails);
		expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("尚无可信活动时间");
	});

	it("未确认接受显示持久的来源、时间、原因，接受后消失", () => {
		const acceptance = {
			status: "unconfirmed" as const,
			attemptedAtMs: NOW_MS - 60_000,
			runtimeSessionIncarnationId: "process",
			submissionSource: "programmatic_submission" as const,
			verification: {
				checkedAtMs: NOW_MS,
				nextCheckAtMs: null,
				consecutiveUnchangedCheckCount: 4,
				reason: "no_matching_native_message" as const,
			},
		};
		renderElapsedTimePills({ agentConversationPromptSubmissionAcceptance: acceptance });
		const status = container.querySelector('[role="status"]');
		expect(status?.textContent).toContain("输入确认待补证");
		expect(status?.className).toContain("text-text-secondary");
		expect(status?.getAttribute("title")).toContain("最近一次提交候选");
		expect(status?.getAttribute("title")).toContain("程序化提交");
		expect(status?.getAttribute("title")).toContain("尚无可关联的原生接受记录");
		renderElapsedTimePills({ agentConversationPromptSubmissionAcceptance: { ...acceptance, status: "accepted" } });
		expect(container.querySelector('[role="status"]')).toBeNull();
	});

	it("后台等待保持 Agent 回合，历史 fallback 交棒隐藏，活动时长继续走而不归零", () => {
		const task = {
			turnOwner: "agent" as const,
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: NOW_MS - 10 * 60_000,
				activityKind: "tool_activity" as const,
				evidenceKind: "persisted_agent_transcript" as const,
			},
			lastAgentConversationUserHandoffObservation: {
				observedAtMs: NOW_MS - 5 * 60_000,
				signalConfidence: "prompt_ready_fallback" as const,
				turnSequence: 7,
			},
		};
		renderElapsedTimePills(task);
		expect(container.querySelector("[data-agent-response-generation-stopped-pill]")).toBeNull();
		const progress = container.querySelector<HTMLElement>("[data-last-conversation-progress-pill]");
		expect(progress?.textContent).toBe("10.0m");
		expect(progress?.title).not.toContain("交回用户");
		renderElapsedTimePills(task, NOW_MS + 10 * 60_000);
		expect(container.querySelector("[data-last-conversation-progress-pill]")?.textContent).toBe("20.0m");
	});
	it("活动未知时仍显示创建时长，并提供准确创建时间", () => {
		const creationTimePill = renderElapsedTimePills();
		expect(creationTimePill?.textContent).toBe("3.0d");
		expect(creationTimePill?.title).toBe(`创建于 · ${new Date(CREATED_AT_MS).toLocaleString()}`);
		expect(creationTimePill?.querySelector(".lucide-clock")).not.toBeNull();
		expect(container.querySelector("[data-task-conversation-session-activity-details]")?.textContent).toBe(
			"活动未知",
		);
	});

	it("创建时长随时钟更新，独立于活动时间、交棒和提交待确认状态", () => {
		expect(renderElapsedTimePills()?.textContent).toBe("3.0d");
		const creationTimePill = renderElapsedTimePills(
			{
				turnOwner: "agent",
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: NOW_MS + DAY_MS - 60_000,
					evidenceKind: "persisted_agent_transcript",
					activityKind: "tool_activity",
				},
				agentConversationPromptSubmissionAcceptance: {
					status: "pending",
					attemptedAtMs: NOW_MS + DAY_MS,
					runtimeSessionIncarnationId: "creation-time-test-runtime-session-incarnation",
				},
			},
			NOW_MS + DAY_MS,
		);
		expect(creationTimePill?.textContent).toBe("4.0d");
		expect(creationTimePill?.title).toBe(`创建于 · ${new Date(CREATED_AT_MS).toLocaleString()}`);
		expect(container.querySelector("[data-last-conversation-progress-pill]")?.textContent).toBe("1.0m");
		expect(container.querySelector("[role=status]")?.textContent).toBe("提交待确认");
	});

	it("不再默认显示交棒药丸；综合 peer / By the way / former_main 推进时间，并在 Tooltip 中保留独立推进与交棒详情", () => {
		const mainActivityMs = NOW_MS - 4 * 60 * 60_000;
		const mainHandoffMs = NOW_MS - 3 * 60 * 60_000;
		const peerActivityMs = NOW_MS - 2 * 60_000;
		const peerHandoffMs = NOW_MS - 60_000;
		const creationTimePill = renderElapsedTimePills({
			turnOwner: "user",
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: mainActivityMs,
				evidenceKind: "persisted_agent_transcript",
				activityKind: "agent_output",
			},
			lastAgentConversationUserHandoffObservation: {
				observedAtMs: mainHandoffMs,
				signalConfidence: "harness_turn_complete",
				turnSequence: 2,
			},
			taskConversationSessionActivityObservations: [
				{
					sessionId: "main-1",
					role: "main",
					agentId: "codex",
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: mainActivityMs,
						evidenceKind: "persisted_agent_transcript",
						activityKind: "agent_output",
					},
					lastAgentConversationUserHandoffObservation: {
						observedAtMs: mainHandoffMs,
						signalConfidence: "harness_turn_complete",
						turnSequence: 2,
					},
				},
				{
					sessionId: "peer-1",
					role: "task_collaborator",
					agentId: "claude",
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: peerActivityMs,
						evidenceKind: "agent_lifecycle_hook_event",
						activityKind: "agent_turn_boundary",
					},
					lastAgentConversationUserHandoffObservation: {
						observedAtMs: peerHandoffMs,
						signalConfidence: "harness_turn_complete",
						turnSequence: 1,
					},
				},
			],
		});
		expect(creationTimePill?.textContent).toBe("3.0d");
		expect(container.querySelector("[data-agent-response-generation-stopped-pill]")).toBeNull();
		const progress = container.querySelector<HTMLElement>("[data-last-conversation-progress-pill]");
		expect(progress?.textContent).toBe("2.0m");
		expect(progress?.getAttribute("data-aggregated-progress-source-role")).toBe("task_collaborator");
		expect(progress?.title).toContain("综合推进 · 2.0m");
		expect(progress?.title).toContain("来自协作会话（peer）");
		expect(progress?.title).toContain("主对话 · codex · main-1");
		expect(progress?.title).toContain("交回用户 · 3.0h");
		expect(progress?.title).toContain("协作会话（peer） · claude · peer-1");
		expect(progress?.title).toContain("交回用户 · 1.0m");
	});

	it("交接期间按 sessionId 与显式 null 严格隔离交棒回退，且 Tooltip 过滤非可信 TUI 猜测", () => {
		const handoffMs = NOW_MS - 3 * 60_000;
		// 场景 1：旧目录仍把 session-a 标为 main（缺交棒字段 undefined），摘要已切到 session-b：不把 B 的交棒错挂给 A。
		renderElapsedTimePills({
			turnOwner: "user",
			fallbackMainHandoffSessionId: "session-b",
			lastAgentConversationUserHandoffObservation: {
				observedAtMs: handoffMs,
				signalConfidence: "harness_turn_complete",
				turnSequence: 2,
			},
			taskConversationSessionActivityObservations: [
				{
					sessionId: "session-a",
					role: "main",
					agentId: "codex",
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: NOW_MS - 5 * 60_000,
						evidenceKind: "persisted_agent_transcript",
						activityKind: "agent_output",
					},
				},
			],
		});
		expect(container.querySelector<HTMLElement>("[data-last-conversation-progress-pill]")?.title).not.toContain(
			"交回用户",
		);

		// 场景 2：新 runtime 显式返回 lastAgentConversationUserHandoffObservation: null（例如 Stop 误判已被清除）：
		// 即使摘要仍滞留旧交棒，Tooltip 绝不复活它；同时非可信 TUI 猜测在药丸与 Tooltip 中均被过滤。
		renderElapsedTimePills({
			turnOwner: "user",
			fallbackMainHandoffSessionId: "session-a",
			lastAgentConversationUserHandoffObservation: {
				observedAtMs: handoffMs,
				signalConfidence: "harness_turn_complete",
				turnSequence: 2,
			},
			taskConversationSessionActivityObservations: [
				{
					sessionId: "session-a",
					role: "main",
					agentId: "codex",
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: NOW_MS - 60_000,
						evidenceKind: "terminal_output_heuristic_classification",
						activityKind: "agent_output",
					},
					lastAgentConversationUserHandoffObservation: null,
				},
			],
		});
		const details = container.querySelector<HTMLElement>("[data-task-conversation-session-activity-details]");
		expect(details?.textContent).toBe("活动未知");
		expect(details?.title).toContain("尚无可信活动时间");
		expect(details?.title).not.toContain("terminal_output_heuristic_classification");
		expect(details?.title).not.toContain("交回用户");
	});

	it("selectPreferredTaskConversationSessionActivityObservations 优先最新快照，且不被缓存旧快照回退更新广播", () => {
		const olderMain = [
			{
				sessionId: "main",
				role: "main" as const,
				agentId: "codex" as const,
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: NOW_MS - 30 * 60_000,
					evidenceKind: "persisted_agent_transcript" as const,
					activityKind: "agent_output" as const,
				},
				lastAgentConversationUserHandoffObservation: null,
			},
		];
		const newerWithBtw = [
			...olderMain,
			{
				sessionId: "btw-1",
				role: "by_the_way" as const,
				agentId: "claude" as const,
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: NOW_MS - 2 * 60_000,
					evidenceKind: "persisted_agent_transcript" as const,
					activityKind: "agent_output" as const,
				},
				lastAgentConversationUserHandoffObservation: null,
			},
		];
		// 快照更新于旧目录条目 → 取快照。
		expect(selectPreferredTaskConversationSessionActivityObservations(newerWithBtw, olderMain)).toEqual(newerWithBtw);
		// 广播条目更新于缓存旧快照 → 暂取广播条目直到重读返回。
		expect(selectPreferredTaskConversationSessionActivityObservations(olderMain, newerWithBtw)).toEqual(newerWithBtw);
		// 同刻时：已刷新快照优先快照，缓存旧快照（preferSnapshotOnTie: false）让位给广播条目。
		const sameTimeClearedHandoff = [
			{
				...olderMain[0]!,
				lastAgentConversationUserHandoffObservation: null,
			},
		];
		const sameTimeStaleHandoff = [
			{
				...olderMain[0]!,
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: NOW_MS - 10 * 60_000,
					signalConfidence: "harness_turn_complete" as const,
					turnSequence: 1,
				},
			},
		];
		expect(
			selectPreferredTaskConversationSessionActivityObservations(sameTimeStaleHandoff, sameTimeClearedHandoff, {
				preferSnapshotOnTie: false,
			}),
		).toEqual(sameTimeClearedHandoff);
		expect(
			selectPreferredTaskConversationSessionActivityObservations(sameTimeClearedHandoff, sameTimeStaleHandoff, {
				preferSnapshotOnTie: true,
			}),
		).toEqual(sameTimeClearedHandoff);
	});

	it("带完整会话列表时，主会话运行中仍保留历史交棒于 Tooltip（与 Sessions 面板同口径）", () => {
		const handoffMs = NOW_MS - 5 * 60_000;
		renderElapsedTimePills({
			turnOwner: "agent",
			taskConversationSessionActivityObservations: [
				{
					sessionId: "main-1",
					role: "main",
					agentId: "codex",
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: NOW_MS - 2 * 60_000,
						evidenceKind: "persisted_agent_transcript",
						activityKind: "tool_activity",
					},
					lastAgentConversationUserHandoffObservation: {
						observedAtMs: handoffMs,
						signalConfidence: "harness_turn_complete",
						turnSequence: 2,
					},
				},
			],
		});
		const progress = container.querySelector<HTMLElement>("[data-last-conversation-progress-pill]");
		expect(progress?.textContent).toBe("2.0m");
		expect(progress?.title).toContain("交回用户 · 5.0m");
	});
});
