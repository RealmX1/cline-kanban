import {
	isTrustedEffectiveAgentConversationActivityObservation,
	resolveAggregatedTaskConversationActivityObservation,
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "@runtime-agent-conversation-activity-observation";
import type {
	RuntimeLastAgentConversationUserHandoffObservation,
	RuntimeLastEffectiveAgentConversationActivityObservation,
	RuntimeTaskConversationSessionActivityObservation,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { formatCompactElapsedSince } from "@/utils/format-compact-elapsed";

const SESSION_ROLE_LABEL: Record<RuntimeTaskConversationSessionActivityObservation["role"], string> = {
	main: "主对话",
	task_collaborator: "协作会话（peer）",
	by_the_way: "侧问会话（By the way）",
	former_main: "前主对话",
};
const ACTIVITY_KIND_LABEL = {
	accepted_user_input: "输入已被接受",
	agent_output: "Agent 新输出",
	tool_activity: "工具活动",
	context_compaction: "上下文压缩",
	agent_turn_boundary: "Agent 回合边界",
	model_request_dispatch: "模型请求参考",
} as const;

/**
 * 关联预览与跨项目展开卡同时持有「按卡快照」与「目录/广播条目」两路观测时的选优规则：
 * - `preferSnapshotOnTie` 默认为 `true`（按卡快照已针对当前条目最新拉取，避免 30 天扩展快照 / 10 秒远端目录盖掉新进展）；
 * - 当快照只是未完成重读的缓存旧副本（`preferSnapshotOnTie: false`）且两路最大推进时间相同时，让位给最新广播条目，
 *   避免缓存旧快照遮蔽同刻的侧会话交棒变更/撤销。
 */
export function selectPreferredTaskConversationSessionActivityObservations(
	snapshotObservations: readonly RuntimeTaskConversationSessionActivityObservation[] | undefined,
	entryObservations: readonly RuntimeTaskConversationSessionActivityObservation[] | undefined,
	options?: { preferSnapshotOnTie?: boolean },
): RuntimeTaskConversationSessionActivityObservation[] | undefined {
	const hasSnapshot = snapshotObservations !== undefined && snapshotObservations.length > 0;
	const hasEntry = entryObservations !== undefined && entryObservations.length > 0;
	if (!hasSnapshot) return hasEntry ? [...entryObservations] : undefined;
	if (!hasEntry) return [...snapshotObservations];
	const snapshotObservedAtMs =
		resolveAggregatedTaskConversationActivityObservation({
			taskConversationSessionActivityObservations: snapshotObservations,
		})?.observation.observedAtMs ?? Number.NEGATIVE_INFINITY;
	const entryObservedAtMs =
		resolveAggregatedTaskConversationActivityObservation({
			taskConversationSessionActivityObservations: entryObservations,
		})?.observation.observedAtMs ?? Number.NEGATIVE_INFINITY;
	if (entryObservedAtMs > snapshotObservedAtMs) return [...entryObservations];
	if (snapshotObservedAtMs > entryObservedAtMs) return [...snapshotObservations];
	return options?.preferSnapshotOnTie === false ? [...entryObservations] : [...snapshotObservations];
}

function formatActivityAndHandoffLines(
	activity: RuntimeLastEffectiveAgentConversationActivityObservation | null,
	handoff: RuntimeLastAgentConversationUserHandoffObservation | null | undefined,
	nowMs: number,
	fractionDigits: 0 | 1,
): string[] {
	const lines: string[] = [];
	if (activity) {
		lines.push(
			`推进 · ${formatCompactElapsedSince(activity.observedAtMs, nowMs, fractionDigits)} · ${new Date(activity.observedAtMs).toLocaleString()}`,
		);
		lines.push(`${ACTIVITY_KIND_LABEL[activity.activityKind]} · 证据：${activity.evidenceKind}`);
	} else {
		lines.push("尚无可信活动时间");
	}
	if (handoff) {
		lines.push(
			`交回用户 · ${formatCompactElapsedSince(handoff.observedAtMs, nowMs, fractionDigits)} · ${new Date(handoff.observedAtMs).toLocaleString()}`,
		);
	}
	return lines;
}

export interface DescribeTaskConversationSessionActivityObservationsOptions {
	fallbackMainHandoff?: RuntimeLastAgentConversationUserHandoffObservation | null;
	fallbackMainSessionId?: string | null;
}

/** 综合摘要 + 各会话独立列出（推进与交回用户时间）；未知时刻不以 updatedAt、进程启动或其他会话补值。 */
export function describeTaskConversationSessionActivityObservations(
	observations: readonly RuntimeTaskConversationSessionActivityObservation[],
	nowMs: number,
	options?: DescribeTaskConversationSessionActivityObservationsOptions,
): string {
	const aggregated = resolveAggregatedTaskConversationActivityObservation({
		taskConversationSessionActivityObservations: observations,
	});
	const sections: string[] = [];
	if (aggregated && (observations.length > 1 || aggregated.sourceRole !== "main")) {
		sections.push(
			`综合推进 · ${formatCompactElapsedSince(aggregated.observation.observedAtMs, nowMs, 1)} · ${new Date(aggregated.observation.observedAtMs).toLocaleString()} · 来自${SESSION_ROLE_LABEL[aggregated.sourceRole]}`,
		);
	}
	for (const {
		sessionId,
		role,
		agentId,
		lastEffectiveAgentConversationActivityObservation: rawActivity,
		lastAgentConversationUserHandoffObservation: sessionHandoff,
	} of observations) {
		const activity = isTrustedEffectiveAgentConversationActivityObservation(rawActivity) ? rawActivity : null;
		const canFallbackMainHandoff =
			sessionHandoff === undefined &&
			role === "main" &&
			(options?.fallbackMainSessionId == null || sessionId === options.fallbackMainSessionId);
		const handoff =
			sessionHandoff !== undefined
				? sessionHandoff
				: canFallbackMainHandoff
					? (options?.fallbackMainHandoff ?? null)
					: null;
		const identity = `${SESSION_ROLE_LABEL[role]} · ${agentId ?? "Agent 未知"} · ${sessionId}`;
		sections.push([identity, ...formatActivityAndHandoffLines(activity, handoff, nowMs, 1)].join("\n"));
	}
	return sections.join("\n\n");
}

/** 单条会话在 Sessions 面板及无会话列表回退时的独立时间详情（推进时间 + 独立交回用户时间）。 */
export function describeSingleTaskConversationSessionTimeMetadata(
	summary: Partial<
		Pick<
			RuntimeTaskSessionSummary,
			| "lastEffectiveAgentConversationActivityObservation"
			| "lastConversationProgressObservation"
			| "lastMainAgentConversationModelRequestDispatchObservation"
			| "lastSubstantiveOutputAt"
			| "lastAgentConversationUserHandoffObservation"
			| "agentResponseGenerationStopped"
		>
	>,
	nowMs: number,
	options?: { hideHandoff?: boolean; fractionDigits?: 0 | 1 },
): string {
	const activity = resolveLastEffectiveAgentConversationActivityObservation(summary);
	const handoff = options?.hideHandoff ? null : resolveLastAgentConversationUserHandoffObservation(summary);
	return formatActivityAndHandoffLines(activity, handoff, nowMs, options?.fractionDigits ?? 0).join("\n");
}
