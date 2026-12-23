import type { CrossProjectTaskSwitcherEntryInProject } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { Lock } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { formatBacklogStartupAgent } from "@/components/task-agent-selection-summary-label";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import type { RuntimeAgentId } from "@/runtime/types";
import { parseRemoteProjectId } from "@/utils/peer-task-claim-card-presentation";

/**
 * 缩略行与快照未到时的兜底共用 Agent 图标和单行标题；完整卡片沿用同一字号与间距，最多展开三行。
 * 摘要排在此行之前，标题增高只向下延伸。
 */
export function CrossProjectTaskSwitcherRowAgentAndTitle({
	entryInProject: { entry, workspaceId },
	trailingStatus,
}: {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	trailingStatus?: ReactNode;
}): ReactElement {
	const { title, backlogTaskAgentId } = entry;
	const defaultAgentId = useRowDefaultAgentId(workspaceId);
	const backlog = entry.columnId === "backlog";
	const effectiveAgentId = backlog ? (backlogTaskAgentId ?? defaultAgentId) : entry.agentId;
	const isPinnedBacklogAgent = backlog && backlogTaskAgentId != null;
	const isDefaultBacklogAgent = backlog && backlogTaskAgentId == null;
	const backlogAgentLabel = backlog ? formatBacklogStartupAgent(backlogTaskAgentId ?? null, defaultAgentId) : null;
	return (
		<span className="flex min-w-0 items-start gap-1.5">
			<AgentBrandIcon
				agentId={effectiveAgentId}
				size={13}
				muted={isDefaultBacklogAgent}
				className={backlogAgentLabel ? "pointer-events-auto mt-[3px]" : "mt-[3px]"}
				tooltip={backlogAgentLabel ?? undefined}
				aria-label={backlogAgentLabel ?? undefined}
				badge={
					isPinnedBacklogAgent ? (
						<Lock
							size={8}
							className="absolute -bottom-0.5 -right-1 rounded-full bg-surface-1 text-text-primary"
							aria-hidden="true"
						/>
					) : undefined
				}
			/>
			<span
				data-cross-project-task-switcher-row-title=""
				className="min-w-0 flex-1 truncate text-[13px] font-medium leading-snug text-text-primary"
			>
				{title}
			</span>
			{trailingStatus}
		</span>
	);
}

export function useRowDefaultAgentId(workspaceId: string, localDefault?: RuntimeAgentId | null) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const owner = host?.projects.find((project) => project.id === workspaceId)?.owningPeerKanbanInstance;
	if (owner || parseRemoteProjectId(workspaceId)) return owner?.defaultAgentId ?? null;
	return localDefault === undefined ? (host?.defaultAgentId ?? null) : localDefault;
}
