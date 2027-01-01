import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CrossProjectTaskSwitcherRowPromptCacheWarmthPill } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-prompt-cache-warmth-pill";
import {
	resolveTaskCardInterruptionNotice,
	type TaskInterruptionNoticeSource,
} from "@/components/detail-panels/task-interruption-notice";
import { TaskCardBody } from "@/components/task-card-body";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskConversationSessionActivityObservation, RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardCard as BoardCardModel, BoardColumnId } from "@/types";

// 卡片头部时长药丸的字段 → 渲染字符串端到端契约。这条链路此前**零测试**，而它正是这个 bug 反复
// 复发四次的地方：一颗药丸冒充了三个不同的量。现在拆成两颗，各读各的真相源，故这里逐条钉死
// 「哪个字段驱动哪颗药丸、无值时隐藏、低置信时降级」。
//
// 断言走 data-* 锚点而非文本包含：卡片头部同时渲染 Clock（自创建至今），三段读数混在一起做
// textContent 断言极易互相掩盖（"2.0h" 也是 "12.0h" 的子串）。

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => undefined,
	useTaskWorkspaceInfoValue: () => null,
}));

const NOW = Date.now();
const TWO_HOURS_MS = 2 * 60 * 60_000;
const THREE_DAYS_MS = 3 * 24 * 60 * 60_000;

function createCard(overrides: Partial<BoardCardModel> = {}) {
	return {
		id: "task-1",
		title: "Review API changes",
		prompt: "Review API changes",
		startInPlanMode: false,
		baseRef: "main",
		// 创建至今固定 1 分钟 ⇒ Clock 段恒为 "1.0m"，不会与下面两颗的读数撞车。
		createdAt: NOW - 60_000,
		updatedAt: NOW,
		...overrides,
	};
}

function createSummary(overrides?: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: "/tmp/worktree",
		pid: 7,
		startedAt: NOW - THREE_DAYS_MS,
		updatedAt: NOW,
		// 这两个「此刻在不在吐东西」的量刻意都设成「刚刚」：任何一颗药丸读了它们，
		// 下面的 "now" 断言就会立刻暴露出来。
		lastOutputAt: NOW,
		lastSubstantiveOutputAt: NOW,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: NOW,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

let container: HTMLDivElement;
let root: Root;
let previousActEnvironment: boolean | undefined;

function renderCard(
	sessionSummary?: RuntimeTaskSessionSummary,
	taskConversationSessionActivityObservations?: RuntimeTaskConversationSessionActivityObservation[],
): HTMLDivElement {
	act(() =>
		root.render(
			<TaskCardBody
				renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
				card={createCard()}
				columnId="review"
				sessionSummary={sessionSummary}
				taskConversationSessionActivityObservations={taskConversationSessionActivityObservations}
			/>,
		),
	);
	return container;
}

function stoppedPill(host: HTMLElement): HTMLElement | null {
	return host.querySelector<HTMLElement>("[data-agent-response-generation-stopped-pill]");
}

function progressPill(host: HTMLElement): HTMLElement | null {
	return host.querySelector<HTMLElement>("[data-last-conversation-progress-pill]");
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
	vi.restoreAllMocks();
	container.remove();
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
		previousActEnvironment;
});

describe("卡片创建时间药丸", () => {
	const createdAt = NOW - THREE_DAYS_MS;
	const creationTimeTooltip = `创建于 · ${new Date(createdAt).toLocaleString()}`;

	it("手机详情卡体不重复展示外层已有的任务创建时间", () => {
		act(() =>
			root.render(
				<TaskCardBody
					renderRole="focused_task_card_copy_in_mobile_detail_header"
					card={createCard()}
					columnId="backlog"
				/>,
			),
		);
		expect(container.textContent).not.toContain("任务创建于");
	});

	it("展开 Backlog 卡时忽略超出日期范围的创建时间", () => {
		act(() =>
			root.render(
				<TaskCardBody
					renderRole="expanded_card_copy_in_cross_project_task_switcher_row"
					card={createCard({ createdAt: 1e16 })}
					columnId="backlog"
				/>,
			),
		);
		expect(container.textContent).not.toContain("任务创建于");
	});

	function renderCreationTimeCard(columnId: BoardColumnId, sessionSummary?: RuntimeTaskSessionSummary) {
		act(() =>
			root.render(
				<TaskCardBody
					renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
					card={createCard({ createdAt, updatedAt: NOW, taskDescriptionLastUpdatedAt: NOW - TWO_HOURS_MS })}
					columnId={columnId}
					sessionSummary={sessionSummary}
				/>,
			),
		);
		return container.querySelector<HTMLElement>("[data-task-created-at-pill]");
	}

	it.each<BoardColumnId>(["backlog", "in_progress", "review", "validation", "trash"])(
		"%s 列无会话时仍显示原始创建时间，与任务及 Description 更新时间区分",
		(columnId) => {
			const creationTimePill = renderCreationTimeCard(columnId);
			expect(creationTimePill?.textContent).toBe("3.0d");
			expect(creationTimePill?.title).toBe(creationTimeTooltip);
			expect(creationTimePill?.querySelector(".lucide-clock")).not.toBeNull();
		},
	);

	it("切换任务状态和重启会话不会把创建时间刷新为会话时间", () => {
		const summaries = [
			undefined,
			createSummary({
				state: "running",
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
				startedAt: NOW,
			}),
			createSummary({ startedAt: NOW, lastConversationProgressObservation: null }),
		];
		for (const summary of summaries) {
			const creationTimePill = renderCreationTimeCard(
				summary?.turnOwner === "agent" ? "in_progress" : "review",
				summary,
			);
			expect(creationTimePill?.textContent).toBe("3.0d");
			expect(creationTimePill?.title).toBe(creationTimeTooltip);
		}
	});
});

describe("卡片头部时长药丸", () => {
	it("主活动未知而 peer / former_main 有可信活动时，药丸展示综合推进时间且 Tooltip 分列各会话独立来源", () => {
		const peerActivity = {
			observedAtMs: NOW - TWO_HOURS_MS,
			evidenceKind: "persisted_agent_transcript",
			activityKind: "tool_activity",
		} as const;
		const formerMainActivity = {
			observedAtMs: NOW - THREE_DAYS_MS,
			evidenceKind: "persisted_agent_transcript",
			activityKind: "agent_output",
		} as const;
		const host = renderCard(createSummary({ lastConversationProgressObservation: null }), [
			{
				sessionId: "main",
				role: "main",
				agentId: "claude",
				lastEffectiveAgentConversationActivityObservation: null,
			},
			{
				sessionId: "peer",
				role: "task_collaborator",
				agentId: "codex",
				lastEffectiveAgentConversationActivityObservation: peerActivity,
			},
			{
				sessionId: "side",
				role: "by_the_way",
				agentId: "claude",
				lastEffectiveAgentConversationActivityObservation: null,
			},
			{
				sessionId: "previous",
				role: "former_main",
				agentId: "claude",
				lastEffectiveAgentConversationActivityObservation: formerMainActivity,
			},
		]);
		const trigger = host.querySelector<HTMLElement>("[data-task-conversation-session-activity-details]");
		expect(trigger?.tabIndex).toBe(0);
		expect(trigger?.textContent).toContain("2.0h");
		expect(progressPill(host)?.getAttribute("data-aggregated-progress-source-role")).toBe("task_collaborator");
		expect(trigger?.title).toContain("综合推进 · 2.0h");
		expect(trigger?.title).toContain("来自协作会话（peer）");
		expect(trigger?.title).toContain("协作会话（peer）");
		expect(trigger?.title).toContain("侧问会话（By the way）");
		expect(trigger?.title).toContain("前主对话");
		expect(trigger?.title).toContain("工具活动 · 证据：persisted_agent_transcript");
	});

	it("提交尚未获得原生接受证明时明确显示待确认", () => {
		const host = renderCard(
			createSummary({
				agentConversationPromptSubmissionAcceptance: {
					status: "pending",
					attemptedAtMs: NOW,
					runtimeSessionIncarnationId: "current-process",
				},
			}),
		);
		expect(host.querySelector('[role="status"]')?.textContent).toContain("提交待确认");
	});
	it("主卡与 Focus View 共用的卡片正文使用中性补证提示，确认后消失", () => {
		const acceptance = {
			status: "unconfirmed" as const,
			attemptedAtMs: NOW - 60_000,
			runtimeSessionIncarnationId: "current-process",
		};
		const host = renderCard(createSummary({ agentConversationPromptSubmissionAcceptance: acceptance }));
		const status = host.querySelector('[role="status"]');
		expect(status?.textContent).toBe("输入确认待补证");
		expect(status?.className).toContain("text-text-secondary");
		expect(status?.getAttribute("title")).toContain("最近一次提交候选");
		renderCard(createSummary({ agentConversationPromptSubmissionAcceptance: { ...acceptance, status: "accepted" } }));
		expect(host.querySelector('[role="status"]')).toBeNull();
	});

	it("恢复后药丸读取统一活动、不默认渲染交棒药丸，并在 Tooltip 保留历史交棒，进程待命起点不能刷新它们", () => {
		const host = renderCard(
			createSummary({
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: NOW - TWO_HOURS_MS,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: NOW - THREE_DAYS_MS,
					evidenceKind: "persisted_agent_transcript",
					activityKind: "agent_output",
				},
				agentResponseGenerationStopped: {
					stoppedAt: NOW,
					signalConfidence: "harness_turn_complete",
					turnSequence: 2,
				},
				lastConversationProgressObservation: null,
			}),
		);
		expect(stoppedPill(host)).toBeNull();
		expect(progressPill(host)?.textContent).toBe("3.0d");
		expect(progressPill(host)?.title).toContain("交回用户 · 2.0h");
		expect(host.querySelector("[data-task-created-at-pill]")?.textContent).toBe("1.0m");
	});

	it("卡片默认不渲染交棒药丸，Progress 读推进观测并在详情中保留交棒时间", () => {
		const host = renderCard(
			createSummary({
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: NOW - TWO_HOURS_MS,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
				lastConversationProgressObservation: {
					observedAtMs: NOW - THREE_DAYS_MS,
					evidenceKind: "persisted_agent_transcript",
				},
			}),
		);

		expect(stoppedPill(host)).toBeNull();
		expect(progressPill(host)?.textContent).toContain("3.0d");
		expect(progressPill(host)?.title).toContain("交回用户 · 2.0h");
	});

	// 根因回归，也是整套改动要守的那一条：会话被重开时 lastSubstantiveOutputAt 会被重播刷成「刚刚」，
	// 但药丸与详情都不读它。上面的 createSummary 已经把它和 lastOutputAt 都设成 NOW——若哪天有人把
	// 药丸改回去读实质戳，这条断言会立刻红。
	it("实质戳被刷成「刚刚」也绝不影响推进药丸与交棒详情（它们不读那个量）", () => {
		const host = renderCard(
			createSummary({
				lastOutputAt: NOW,
				lastSubstantiveOutputAt: NOW,
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: NOW - TWO_HOURS_MS,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
				lastConversationProgressObservation: {
					observedAtMs: NOW - THREE_DAYS_MS,
					evidenceKind: "persisted_agent_transcript",
				},
			}),
		);

		expect(stoppedPill(host)).toBeNull();
		expect(progressPill(host)?.textContent).not.toContain("now");
		expect(progressPill(host)?.title).toContain("交回用户 · 2.0h");
	});

	it("TUI 刮取分类器不再构成可信活动，保留可访问的未知入口", () => {
		const host = renderCard(
			createSummary({
				lastConversationProgressObservation: {
					observedAtMs: NOW - TWO_HOURS_MS,
					evidenceKind: "terminal_output_heuristic_classification",
				},
			}),
		);

		expect(progressPill(host)).toBeNull();
		expect(host.querySelector("[data-task-conversation-session-activity-details]")?.textContent).toBe("—");
	});

	it.each([
		["persisted_agent_transcript"],
		["agent_lifecycle_hook_event"],
		["structured_agent_session_event"],
	] as const)("高置信来源 %s 不加 `~`", (evidenceKind) => {
		const host = renderCard(
			createSummary({
				lastConversationProgressObservation: { observedAtMs: NOW - TWO_HOURS_MS, evidenceKind },
			}),
		);

		expect(progressPill(host)?.textContent).toContain("2.0h");
		expect(progressPill(host)?.textContent).not.toContain("~");
	});

	// agent 回合 / park 期间「本轮停了多久」为 null：此刻由 computing 脉动 / parked 徽标表达状态，
	// 再显示一个时长只会让人误读成会话闲置。
	it("停止事件为 null ⇒ Stopped 药丸隐藏（agent 回合 / park 期间）", () => {
		const host = renderCard(
			createSummary({
				state: "running",
				reviewReason: null,
				lastAgentConversationUserHandoffObservation: null,
				lastConversationProgressObservation: {
					observedAtMs: NOW - TWO_HOURS_MS,
					evidenceKind: "persisted_agent_transcript",
				},
			}),
		);

		expect(stoppedPill(host)).toBeNull();
		expect(progressPill(host)).not.toBeNull();
	});
	it("Stop 误判被服务端纠偏后清除交棒详情，保留原来的推进时间", () => {
		const stopped = createSummary({
			agentId: "codex",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			lastAgentConversationUserHandoffObservation: {
				observedAtMs: NOW - 3 * 60_000,
				signalConfidence: "harness_turn_complete",
				turnSequence: 1,
			},
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: NOW - 2 * 60_000,
				activityKind: "tool_activity",
				evidenceKind: "persisted_agent_transcript",
			},
		});
		const beforeCorrection = renderCard(stopped);
		expect(stoppedPill(beforeCorrection)).toBeNull();
		expect(progressPill(beforeCorrection)?.title).toContain("交回用户 · 3.0m");
		const corrected = renderCard({
			...stopped,
			state: "running",
			turnOwner: "agent",
			userTurnKind: null,
			reviewReason: null,
			lastAgentConversationUserHandoffObservation: null,
		});
		expect(stoppedPill(corrected)).toBeNull();
		expect(progressPill(corrected)?.textContent).toContain("2.0m");
		expect(progressPill(corrected)?.title).not.toContain("交回用户");
	});

	it("推进观测为 null ⇒ Progress 药丸显示未知且绝不回退去读实质戳，详情仍保留交棒时间", () => {
		const host = renderCard(
			createSummary({
				lastSubstantiveOutputAt: NOW - TWO_HOURS_MS,
				lastAgentConversationUserHandoffObservation: {
					observedAtMs: NOW - TWO_HOURS_MS,
					signalConfidence: "harness_turn_complete",
					turnSequence: 1,
				},
				lastConversationProgressObservation: null,
			}),
		);

		expect(progressPill(host)).toBeNull();
		expect(stoppedPill(host)).toBeNull();
		const details = host.querySelector<HTMLElement>("[data-task-conversation-session-activity-details]");
		expect(details?.textContent).toBe("—");
		expect(details?.title).toContain("交回用户 · 2.0h");
	});

	it("两个字段都缺（旧盘数据 / 无会话）⇒ 两颗药丸都隐藏，卡片照常渲染", () => {
		const host = renderCard(undefined);

		expect(stoppedPill(host)).toBeNull();
		expect(progressPill(host)).toBeNull();
		expect(host.textContent).toContain("Review API changes");
	});
});

describe("Backlog 卡片的 Description 最后更新药丸", () => {
	function descriptionLastUpdatedPill(host: HTMLElement): HTMLElement | null {
		return host.querySelector<HTMLElement>("[data-backlog-task-description-last-updated-pill]");
	}

	function renderBacklogCard(
		cardOverrides: Partial<ReturnType<typeof createCard>> & {
			taskDescriptionLastUpdatedAt?: number;
		},
	): HTMLDivElement {
		act(() =>
			root.render(
				<TaskCardBody
					renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
					card={{ ...createCard(), ...cardOverrides }}
					columnId="backlog"
				/>,
			),
		);
		return container;
	}

	it("backlog 卡读 taskDescriptionLastUpdatedAt，而非创建时间或 updatedAt", () => {
		const host = renderBacklogCard({
			createdAt: NOW - THREE_DAYS_MS,
			updatedAt: NOW,
			taskDescriptionLastUpdatedAt: NOW - TWO_HOURS_MS,
		});
		expect(descriptionLastUpdatedPill(host)?.textContent).toContain("2.0h");
	});

	it("老卡片缺该字段 ⇒ 回落到 updatedAt", () => {
		const host = renderBacklogCard({ createdAt: NOW - THREE_DAYS_MS, updatedAt: NOW - TWO_HOURS_MS });
		expect(descriptionLastUpdatedPill(host)?.textContent).toContain("2.0h");
	});

	it("非 backlog 列不渲染该药丸", () => {
		const host = renderCard();
		expect(descriptionLastUpdatedPill(host)).toBeNull();
	});
});

function createRetryingSummary() {
	return createSummary({
		automaticAgentFailureContinuation: {
			agentId: "claude",
			nativeTranscriptPath: null,
			episodeId: "episode",
			workspaceId: "project",
			taskId: "task-1",
			taskIncarnationCreatedAtEpochMs: null,
			conversationSessionId: "task-1",
			runtimeSessionIncarnationId: null,
			nativeSessionId: null,
			ownerProcessId: null,
			executionWorkingDirectoryPath: null,
			faultTurnIdentity: "fault",
			faultNativeTurnId: null,
			reason: "connection",
			phase: "waiting_backoff",
			firstErrorAtMs: NOW,
			lastErrorAtMs: NOW,
			deadlineAtMs: null,
			lastCheckAtMs: null,
			nextCheckAtMs: NOW + 1_001,
			lastAttemptAtMs: null,
			attemptCount: 0,
			acceptedCount: 0,
			activeDeliveryId: null,
			activeDeliveryWasAccepted: false,
			activeDeliveryAttemptCounted: false,
			unchangedCheckCount: 0,
			blockingReason: null,
		},
	});
}

function renderExpandedCard(
	sessionSummary: RuntimeTaskSessionSummary,
	interruptionNotice: TaskInterruptionNoticeSource,
) {
	act(() =>
		root.render(
			<TaskCardBody
				renderRole="expanded_card_copy_in_cross_project_task_switcher_row"
				card={createCard()}
				columnId="in_progress"
				sessionSummary={sessionSummary}
				crossProjectTaskSwitcherRowElementsMergedIntoCardCopy={{
					projectName: "project",
					promptCacheWarmthPill: null,
					inListExpansionToggle: null,
					isPresentedAsHoveredFromFirstFrame: false,
					interruptionNotice,
				}}
			/>,
		),
	);
}

it("失联时关联预览和展开卡都忽略已无运行时承接的重试倒计时与活跃状态", () => {
	const summary: RuntimeTaskSessionSummary = {
		...createRetryingSummary(),
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		pid: null,
		terminalDeliveryContention: {
			pendingProgrammaticDeliveryCount: 1,
			inputBoxHasUncommittedText: true,
			waitingForHumanBecauseAutomaticPreemptionIsUnavailable: true,
		},
		contextUsage: { usedTokens: 500, windowTokens: null, observedAtMs: NOW, source: "last_input", recovery: "lossy" },
	};
	const notice = resolveTaskCardInterruptionNotice("project", createCard(), "in_progress", summary, true);
	if (!notice) throw new Error("未正确识别运行时失联");
	const assertLost = () => {
		expect(container.querySelector("[data-task-card-interrupted-notice]")?.textContent).toBe("运行时失联");
		expect(container.querySelector('[data-task-card-corner-status-indicator^="running"]')).toBeNull();
		expect(container.textContent).not.toContain("输入框");
		expect(container.querySelector("[data-automatic-agent-failure-continuation]")).toBeNull();
		expect(container.querySelector("[data-task-card-session-activity]")).toBeNull();
		expect(container.querySelector("[data-task-context-usage]")?.getAttribute("aria-label")).toContain("会话已停止");
	};
	renderExpandedCard(summary, notice);
	assertLost();
	act(() =>
		root.render(
			<TaskCardBody
				renderRole="task_card_copy_in_related_task_preview"
				card={createCard()}
				columnId="in_progress"
				sessionSummary={{ ...summary, automaticAgentFailureContinuation: null }}
				relatedPreviewHasNoLiveSummary
				taskCardWorkspaceIdForCrossProjectGitMetadataPolling="project"
			/>,
		),
	);
	assertLost();
	expect(summary.automaticAgentFailureContinuation?.phase).toBe("waiting_backoff");
});

it("展开卡标明 Claude 等待目录信任，同时保留活会话", () => {
	const summary = createSummary({
		agentId: "claude",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "needs_input",
		startupBlocker: "claude_workspace_trust",
	});
	const notice = resolveTaskCardInterruptionNotice("project", createCard(), "in_progress", summary);
	if (!notice) throw new Error("未显示目录信任提示");
	renderExpandedCard(summary, notice);
	expect(container.textContent).toContain("等待目录信任确认");
	expect(container.textContent).not.toContain("已中断");
	expect(container.textContent).not.toContain("Needs your input");
	const lost = resolveTaskCardInterruptionNotice("project", createCard(), "in_progress", summary, true);
	if (!lost) throw new Error("缺少目录信任退出提示");
	renderExpandedCard(summary, lost);
	expect(container.textContent).toContain("目录信任未完成");
	expect(container.querySelector("[data-task-card-session-activity]")).toBeNull();
	act(() =>
		root.render(
			<TaskCardBody
				renderRole="task_card_copy_in_related_task_preview"
				card={createCard()}
				columnId="in_progress"
				sessionSummary={summary}
				relatedPreviewHasNoLiveSummary
				taskCardWorkspaceIdForCrossProjectGitMetadataPolling="project"
			/>,
		),
	);
	expect(container.textContent).toContain("目录信任未完成");
	expect(container.textContent).not.toContain("等待目录信任确认");
	expect(container.querySelector("[data-task-card-session-activity]")).toBeNull();
});

it("旧端提供回合分类而无结构化原因时展开卡只显示一个错误标签", () => {
	const summary = createSummary({ turnOwner: "user", liveness: "failed", userTurnKind: "error" });
	const notice = resolveTaskCardInterruptionNotice("project", createCard(), "in_progress", summary);
	if (!notice) throw new Error("未正确识别失败");
	renderExpandedCard(summary, { ...notice, entry: { ...notice.entry, interruption: undefined } });
	expect(container.querySelector("[data-task-card-interrupted-notice]")?.textContent).toBe("出错");
	expect(container.querySelector("[data-task-card-session-activity]")).toBeNull();
});

it("待重试卡片活动随细时钟更新，剩余不足 0.1 秒时不显示零秒", () => {
	vi.useFakeTimers({ now: NOW });
	try {
		const host = renderCard(createRetryingSummary());
		const text = () => host.querySelector("[data-task-card-session-activity]")?.textContent;
		expect(text()).toContain("1.1 秒后重试");
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(text()).toContain("0.1 秒后重试");
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(text()).toContain("正在核验恢复条件");
	} finally {
		vi.useRealTimers();
	}
});

it.each([
	[59_999, "<1m"],
	[3_599_999, "59.9m"],
	[3_600_000, "1.0h"],
	[7_199_999, "1.9h"],
] as const)("缓存剩余 %i ms 向下截到一位，避免高估时长", (duration, text) => {
	act(() =>
		root.render(
			<CrossProjectTaskSwitcherRowPromptCacheWarmthPill
				nowMs={NOW}
				promptCacheWarmthEstimate={{
					promptCacheWarmthAnchorAt: NOW,
					promptCacheExpectedExpiryAt: NOW + duration,
					promptCacheWarmthAnchorSource: "main_agent_conversation_request_processing_cache_reference_estimate",
				}}
			/>,
		),
	);
	expect(container.textContent).toBe(text);
});
