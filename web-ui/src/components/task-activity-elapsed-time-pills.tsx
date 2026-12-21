import {
	resolveAggregatedTaskConversationActivityObservation,
	resolveLastAgentConversationUserHandoffObservation,
} from "@runtime-agent-conversation-activity-observation";
import { Clock, MessagesSquare } from "lucide-react";
import { useMemo } from "react";
import {
	describeSingleTaskConversationSessionTimeMetadata,
	describeTaskConversationSessionActivityObservations,
} from "@/components/task-conversation-session-activity-description";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeInProgressTaskDetail } from "@/runtime/types";
import { formatCompactElapsedSince } from "@/utils/format-compact-elapsed";

/** 精简行与完整卡同源：创建时间（仅 card.createdAt）+ 跨会话综合推进时间；各会话独立推进与交棒时间在详情提示中分列。 */
export function TaskActivityElapsedTimePills({
	task,
	nowMs,
	revealTooltip = true,
}: {
	task: Pick<
		RuntimeInProgressTaskDetail,
		| "createdAt"
		| "agentResponseGenerationStopped"
		| "lastConversationProgressObservation"
		| "lastEffectiveAgentConversationActivityObservation"
		| "lastAgentConversationUserHandoffObservation"
		| "agentConversationPromptSubmissionAcceptance"
	> &
		Partial<
			Pick<
				RuntimeCrossProjectTaskSwitcherEntry,
				"turnOwner" | "isParkedAwaitingDispatchedBackgroundWork" | "taskConversationSessionActivityObservations"
			>
		> & {
			fallbackMainHandoffSessionId?: string | null;
		};
	nowMs: number;
	revealTooltip?: boolean;
}): React.ReactElement {
	const taskCreatedAtTooltipContent = useMemo(
		() => `创建于 · ${new Date(task.createdAt).toLocaleString()}`,
		[task.createdAt],
	);
	const aggregatedActivity = resolveAggregatedTaskConversationActivityObservation(task);
	const activity = aggregatedActivity?.observation ?? null;
	const hideFallbackSingleSessionHandoff =
		task.turnOwner === "agent" || task.isParkedAwaitingDispatchedBackgroundWork === true;
	const fallbackMainHandoff = hideFallbackSingleSessionHandoff
		? null
		: resolveLastAgentConversationUserHandoffObservation(task);
	const description =
		task.taskConversationSessionActivityObservations && task.taskConversationSessionActivityObservations.length > 0
			? describeTaskConversationSessionActivityObservations(
					task.taskConversationSessionActivityObservations,
					nowMs,
					{
						fallbackMainHandoff,
						fallbackMainSessionId: task.fallbackMainHandoffSessionId,
					},
				)
			: describeSingleTaskConversationSessionTimeMetadata(task, nowMs, {
					hideHandoff: hideFallbackSingleSessionHandoff,
					fractionDigits: 1,
				});
	return (
		<span className="inline-flex max-w-full flex-wrap items-center gap-1.5 text-[10px] leading-none text-text-secondary">
			<Tooltip content={revealTooltip ? taskCreatedAtTooltipContent : undefined}>
				<span
					data-task-created-at-pill=""
					title={taskCreatedAtTooltipContent}
					className="pointer-events-auto inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap"
				>
					<Clock size={10} className="shrink-0" />
					{formatCompactElapsedSince(task.createdAt, nowMs, 1)}
				</span>
			</Tooltip>
			<Tooltip content={<span className="whitespace-pre-line">{description}</span>}>
				<span
					role="group"
					tabIndex={0}
					aria-label="各会话独立活动时间"
					className="pointer-events-auto inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap"
					title={description}
					data-task-conversation-session-activity-details=""
					data-last-conversation-progress-pill={activity ? "" : undefined}
					data-aggregated-progress-source-role={aggregatedActivity?.sourceRole}
				>
					<MessagesSquare size={10} className="shrink-0" />
					{activity ? formatCompactElapsedSince(activity.observedAtMs, nowMs, 1) : "活动未知"}
				</span>
			</Tooltip>
		</span>
	);
}
