import { describeAutomaticAgentFailureContinuation } from "@runtime-session-activity";
// 看板卡片「会话活性预览」（状态点颜色 + 单行预览文案）的纯派生逻辑——从 board-card.tsx 抽出为
// 独立、零 React 依赖、可直接单测的模块（双轴会话状态重构 Stage 3 首步抽取，零行为变更）。
//
// 真相源：Stage 3 余区已把本派生的全部 legacy 一维 `summary.state` 读迁到双轴 facet
// （resolveSessionFacets + isAwaitingUserReviewTurn，叠加 connectionRetry / latestHookActivity）。
// Channel C（人轴文案）：等人审回合按 userTurnKind 细分状态点颜色 + 无内容占位 CTA——review=完成待审(绿)
// / needs_input=待你输入(金) / error=运行出错(红)。Stage 4 采集增强后另产出 question / plan_review
// （Cline SDK）/ permission（Claude）三类「阻塞等你」（均金 CTA），见 resolveAwaitingUserTurnPresentation。

import { formatAgentConversationToolCallLabel } from "@runtime-agent-conversation-tool-call-display";
import { isAwaitingUserReviewTurn, resolveSessionFacets } from "@runtime-session-activity";
import type { RuntimeTaskSessionSummary, RuntimeTaskSessionUserTurnKind } from "@/runtime/types";

export interface CardSessionActivity {
	dotColor: string;
	text: string;
}

export const SESSION_ACTIVITY_COLOR = {
	thinking: "var(--color-status-blue)",
	success: "var(--color-status-green)",
	waiting: "var(--color-status-gold)",
	error: "var(--color-status-red)",
	warning: "var(--color-status-orange)",
	muted: "var(--color-text-tertiary)",
	secondary: "var(--color-text-secondary)",
} as const;

function extractToolInputSummaryFromActivityText(activityText: string, toolName: string): string | null {
	const escapedToolName = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = activityText.match(
		new RegExp(`^(?:Using|Completed|Failed|Calling)\\s+${escapedToolName}(?::\\s*(.+))?$`),
	);
	if (!match) {
		return null;
	}
	const rawSummary = match[1]?.trim() ?? "";
	if (!rawSummary) {
		return null;
	}
	if (activityText.startsWith("Failed ")) {
		const [operationSummary] = rawSummary.split(": ");
		return operationSummary?.trim() || null;
	}
	return rawSummary;
}

function parseToolCallFromActivityText(
	activityText: string,
): { toolName: string; toolInputSummary: string | null } | null {
	const match = activityText.match(/^(?:Using|Completed|Failed|Calling)\s+([^:()]+?)(?::\s*(.+))?$/);
	if (!match?.[1]) {
		return null;
	}
	const toolName = match[1].trim();
	if (!toolName) {
		return null;
	}
	const rawSummary = match[2]?.trim() ?? "";
	if (!rawSummary) {
		return { toolName, toolInputSummary: null };
	}
	if (activityText.startsWith("Failed ")) {
		const [operationSummary] = rawSummary.split(": ");
		return {
			toolName,
			toolInputSummary: operationSummary?.trim() || null,
		};
	}
	return {
		toolName,
		toolInputSummary: rawSummary,
	};
}

function resolveToolCallLabel(
	activityText: string | undefined,
	toolName: string | null,
	toolInputSummary: string | null,
): string | null {
	if (toolName) {
		const parsedSummary = extractToolInputSummaryFromActivityText(activityText ?? "", toolName);
		if (!toolInputSummary && !parsedSummary) {
			return null;
		}
		return formatAgentConversationToolCallLabel(toolName, toolInputSummary ?? parsedSummary);
	}
	if (!activityText) {
		return null;
	}
	const parsed = parseToolCallFromActivityText(activityText);
	if (!parsed) {
		return null;
	}
	return formatAgentConversationToolCallLabel(parsed.toolName, parsed.toolInputSummary);
}

// Channel C（人轴文案）：把「等人审查回合」的 userTurnKind 映射为状态点颜色 + 无内容时的占位 CTA。
// review（完成/exit/hook/completion）=完成待审(绿)；needs_input（attention/兜底）=待你输入(金 CTA)；
// error（运行错，区别于 spawn failed liveness）=运行出错(红)。Stage 4 采集增强后新增三类「阻塞等你」
// （均金 CTA，区别于被动 review 绿）：question（ask_followup_question）=待你回答；plan_review
// （plan_mode_respond）=计划待批；permission（Claude PermissionRequest）=权限请求。interrupted 不经此
// （进程中断态非等人审回合；live/interrupted 在活动文案前单独处理）。占位文案沿用同族英文风格。
function resolveAwaitingUserTurnPresentation(userTurnKind: RuntimeTaskSessionUserTurnKind | null): {
	dotColor: string;
	placeholder: string;
} {
	switch (userTurnKind) {
		case "error":
			return { dotColor: SESSION_ACTIVITY_COLOR.error, placeholder: "Encountered an error" };
		case "needs_input":
			return { dotColor: SESSION_ACTIVITY_COLOR.waiting, placeholder: "Needs your input" };
		case "question":
			return { dotColor: SESSION_ACTIVITY_COLOR.waiting, placeholder: "Needs your answer" };
		case "plan_review":
			return { dotColor: SESSION_ACTIVITY_COLOR.waiting, placeholder: "Plan awaiting approval" };
		case "permission":
			return { dotColor: SESSION_ACTIVITY_COLOR.waiting, placeholder: "Permission requested" };
		default:
			return { dotColor: SESSION_ACTIVITY_COLOR.success, placeholder: "Waiting for review" };
	}
}

export function isCardCreditLimitError(summary: RuntimeTaskSessionSummary | undefined): boolean {
	if (!summary) {
		return false;
	}
	// 旧 `state ∈ {awaiting_review, failed, interrupted}` ⟺ turnOwner==="user"（这三态是 user 回合的全部 legacy 投影）。
	if (resolveSessionFacets(summary).turnOwner !== "user") {
		return false;
	}
	return summary.latestHookActivity?.notificationType === "credit_limit";
}

export function deriveCardSessionActivity(
	summary: RuntimeTaskSessionSummary | undefined,
	nowMs = Date.now(),
	showsInterruptionNotice = false,
): CardSessionActivity | null {
	if (!summary) {
		return null;
	}
	// Stage 3 余区：本派生从 legacy 一维 `summary.state` 读 → 双轴 facet 真相源（零可见行为变更）。
	// 各 state 读逐项等价：running⟺turnOwner==="agent"；awaiting_review⟺isAwaitingUserReviewTurn；
	// failed⟺turnOwner==="user" && liveness==="failed"（全表等价见 session-facets.test.ts）。
	const facets = resolveSessionFacets(summary);
	if (isCardCreditLimitError(summary)) {
		return { dotColor: SESSION_ACTIVITY_COLOR.warning, text: "Out of credits" };
	}
	// 连接重试是最显著的「卡住」状态：优先于普通活动文案展示。
	if (
		summary.automaticAgentFailureContinuation &&
		!["recovered", "executing"].includes(summary.automaticAgentFailureContinuation.phase)
	)
		return {
			dotColor: SESSION_ACTIVITY_COLOR.warning,
			text: describeAutomaticAgentFailureContinuation(summary.automaticAgentFailureContinuation, nowMs, 1),
		};
	if (summary.connectionRetry?.status === "retrying") {
		const attempts = summary.connectionRetry.retryCount;
		return {
			dotColor: SESSION_ACTIVITY_COLOR.warning,
			text: attempts > 0 ? `重连中…（已续跑 ${attempts} 次）` : "重连中…",
		};
	}
	// 「对话没有落进 agent 自己的会话存储」（目前只有 Cursor 产出）：卡片上必须当场看得见——旧版要等续跑连撞
	// 5 次熔断才露馅，而熔断文案又把人引向注定无效的刷新。排在 hook 活动文案之前：卡在信任对话框时，最近一条
	// hook 文案说的是别的事。
	const nativeConversationPersistenceObservation = summary.agentNativeConversationPersistenceObservation;
	if (
		nativeConversationPersistenceObservation?.persistenceStatus ===
		"conversation_never_established_in_agent_native_store"
	) {
		return { dotColor: SESSION_ACTIVITY_COLOR.warning, text: "对话从未建立，无法续跑" };
	}
	if (
		nativeConversationPersistenceObservation?.persistenceStatus === "first_prompt_not_persisted_within_startup_window"
	) {
		return {
			dotColor: SESSION_ACTIVITY_COLOR.warning,
			text:
				nativeConversationPersistenceObservation.suspectedBlockingCause ===
				"agent_workspace_trust_prompt_awaiting_answer"
					? "对话未建立：终端在等你信任工作区"
					: "对话未建立：首个 prompt 还没提交",
		};
	}
	// Kimi 中断本轮生成后 PTY 仍存活；当前人轴优先于上一轮留下的活动或完成文案。
	if (facets.turnOwner === "user" && facets.liveness === "live" && facets.userTurnKind === "interrupted") {
		return {
			dotColor: SESSION_ACTIVITY_COLOR.waiting,
			text: showsInterruptionNotice ? "可继续输入" : "已中断，可继续输入",
		};
	}
	// 有独立中断原因时，不再展示中断前遗留的工具活动；上面的诊断与可继续输入提示仍保留。
	if (showsInterruptionNotice && facets.userTurnKind === "interrupted") return null;
	const hookActivity = summary.latestHookActivity;
	const activityText = hookActivity?.activityText?.trim();
	const toolName = hookActivity?.toolName?.trim() ?? null;
	const toolInputSummary = hookActivity?.toolInputSummary?.trim() ?? null;
	const finalMessage = hookActivity?.finalMessage?.trim();
	const hookEventName = hookActivity?.hookEventName?.trim() ?? null;
	if (isAwaitingUserReviewTurn(facets) && finalMessage) {
		// 仍逐字显示 finalMessage，状态点颜色随人轴 userTurnKind（review 绿 / needs_input 金 / error 红）。
		return { dotColor: resolveAwaitingUserTurnPresentation(facets.userTurnKind).dotColor, text: finalMessage };
	}
	if (
		finalMessage &&
		!toolName &&
		(hookEventName === "assistant_delta" || hookEventName === "agent_end" || hookEventName === "turn_start")
	) {
		return {
			dotColor: facets.turnOwner === "agent" ? SESSION_ACTIVITY_COLOR.thinking : SESSION_ACTIVITY_COLOR.success,
			text: finalMessage,
		};
	}
	if (activityText) {
		let dotColor: string =
			facets.turnOwner === "user" && facets.liveness === "failed"
				? SESSION_ACTIVITY_COLOR.error
				: SESSION_ACTIVITY_COLOR.thinking;
		let text = activityText;
		const toolCallLabel = resolveToolCallLabel(activityText, toolName, toolInputSummary);
		if (toolCallLabel) {
			if (text.startsWith("Failed ")) {
				dotColor = SESSION_ACTIVITY_COLOR.error;
			}
			return {
				dotColor,
				text: toolCallLabel,
			};
		}
		if (text.startsWith("Final: ")) {
			dotColor = SESSION_ACTIVITY_COLOR.success;
			text = text.slice(7);
		} else if (text.startsWith("Agent: ")) {
			text = text.slice(7);
		} else if (text.startsWith("Waiting for approval")) {
			dotColor = SESSION_ACTIVITY_COLOR.waiting;
		} else if (text.startsWith("Waiting for review")) {
			dotColor = SESSION_ACTIVITY_COLOR.success;
		} else if (text.startsWith("Failed ")) {
			dotColor = SESSION_ACTIVITY_COLOR.error;
		} else if (text === "Agent active" || text === "Working on task" || text.startsWith("Resumed")) {
			return { dotColor: SESSION_ACTIVITY_COLOR.thinking, text: "Agent 回合进行中" };
		}
		return { dotColor, text };
	}
	if (facets.turnOwner === "user" && facets.liveness === "failed") {
		if (showsInterruptionNotice && !finalMessage) return null;
		const failedText = finalMessage ?? activityText ?? "Task failed to start";
		return { dotColor: SESSION_ACTIVITY_COLOR.error, text: failedText };
	}
	if (isAwaitingUserReviewTurn(facets)) {
		if (showsInterruptionNotice && facets.userTurnKind === "error") return null;
		// Channel C 终端占位：按 userTurnKind 给出 完成待审 / 待你输入 / 运行出错 的颜色 + CTA。
		const { dotColor, placeholder } = resolveAwaitingUserTurnPresentation(facets.userTurnKind);
		return { dotColor, text: placeholder };
	}
	if (facets.turnOwner === "agent") {
		return { dotColor: SESSION_ACTIVITY_COLOR.thinking, text: "Agent 回合进行中" };
	}
	return null;
}
