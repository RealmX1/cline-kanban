import type { ReactElement, ReactNode } from "react";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import type { RuntimeCrossProjectTaskSwitcherEntry } from "@/runtime/types";

/**
 * 缩略行与快照未到时的兜底共用 Agent 图标和主副标题；完整卡片沿用同一字号与间距，最多展开三行。
 * 摘要排在此行之前，标题增高只向下延伸。
 */
export function CrossProjectTaskSwitcherRowAgentAndTitle({
	entry,
	trailingStatus,
}: {
	entry: RuntimeCrossProjectTaskSwitcherEntry;
	trailingStatus?: ReactNode;
}): ReactElement {
	// 摘要可能只记录了上次失败的 Agent。首启前等展开拿到原卡再显示图标。
	const showAgentIcon = !(entry.columnId === "backlog" && !entry.backlogTaskHasLaunchHistory);
	return (
		<span className="flex min-w-0 items-start gap-1.5">
			{showAgentIcon && <AgentBrandIcon agentId={entry.agentId} size={13} className="mt-[3px]" />}
			<span className="min-w-0 flex-1">
				<span
					data-cross-project-task-switcher-row-title=""
					className="block truncate text-[13px] font-medium leading-snug text-text-primary"
				>
					{entry.title}
				</span>
				{entry.taskSubtitle && entry.taskSubtitle !== entry.title ? (
					<span className="block truncate text-xs text-text-secondary" title={entry.taskSubtitle}>
						{entry.taskSubtitle}
					</span>
				) : null}
			</span>
			{trailingStatus}
		</span>
	);
}
