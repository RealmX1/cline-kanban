// 10d58：详情「任务信息与进展」浮层与手机卡头共用的「创始来源」一组。挂载即读一次（浮层打开 / 卡头展开时才挂载），
// 看板卡面不显示。读失败、未记录都只在这里说明，不影响浮层里的其他内容。

import { ArrowUpRight, Bot, Cog, HelpCircle, User } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { RelationStatusBadge } from "@/components/detail-panels/work-unit-relation-neighborhood-panel-neighbor-reference-and-badges";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Spinner } from "@/components/ui/spinner";
import {
	buildTaskCreationOriginPresentation,
	type TaskCreationOriginMigrationHistoryRow,
	type TaskCreationOriginOpenTarget,
} from "@/hooks/task-creation-origin-presentation-model";
import { useTaskCreationOrigin } from "@/hooks/use-task-creation-origin";

const UNVERIFIED_BADGE_TEXT = "未核实";

function TaskCreatorCategoryIcon({
	category,
}: {
	category: "human_user" | "agent" | "kanban_system_on_behalf" | "undeterminable";
}): ReactElement {
	if (category === "human_user") {
		return <User size={12} className="shrink-0 text-text-secondary" aria-hidden="true" />;
	}
	if (category === "agent") {
		return <Bot size={12} className="shrink-0 text-accent" aria-hidden="true" />;
	}
	if (category === "kanban_system_on_behalf") {
		return <Cog size={12} className="shrink-0 text-text-secondary" aria-hidden="true" />;
	}
	return <HelpCircle size={12} className="shrink-0 text-text-tertiary" aria-hidden="true" />;
}

function TaskCreationOriginRow({ label, children }: { label: string; children: ReactNode }): ReactElement {
	return (
		<div className="flex min-w-0 gap-2 py-0.5">
			<dt className="w-16 shrink-0 text-text-tertiary">{label}</dt>
			<dd className="m-0 min-w-0 flex-1 break-words text-text-primary">{children}</dd>
		</div>
	);
}

function UnverifiedBadge({ title }: { title: string }): ReactElement {
	return (
		<RelationStatusBadge className="ml-1 bg-status-orange/15 text-status-orange">
			<span title={title}>{UNVERIFIED_BADGE_TEXT}</span>
		</RelationStatusBadge>
	);
}

function MigrationHistoryRows({ rows }: { rows: TaskCreationOriginMigrationHistoryRow[] }): ReactElement | null {
	if (rows.length === 0) return null;
	return (
		<TaskCreationOriginRow label="迁移来历">
			<ul className="m-0 list-none space-y-0.5 p-0">
				{rows.map((row) => (
					<li key={row.migrationHistoryRowKey}>
						{row.migrationDescriptionText}
						<time className="ml-1 text-text-tertiary" dateTime={new Date(row.migratedAt).toISOString()}>
							{new Date(row.migratedAt).toLocaleString()}
						</time>
					</li>
				))}
			</ul>
		</TaskCreationOriginRow>
	);
}

export function TaskCreationOriginSection({
	projectId,
	taskId,
	taskIncarnationCreatedAtEpochMs,
}: {
	projectId: string | null;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
}): ReactElement {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const presentation = buildTaskCreationOriginPresentation(
		useTaskCreationOrigin({ projectId, taskId, taskIncarnationCreatedAtEpochMs }),
	);
	// 统一看板里列出了目标项目（本机项目或已配对设备的项目）且可用时才给「打开」。
	const resolveOpen = (target: TaskCreationOriginOpenTarget | null): (() => void) | null => {
		if (!target || !host?.onOpenTaskInProject) return null;
		const project = host.projects.find((candidate) => candidate.id === target.projectId);
		if (!project || project.availability?.status === "unavailable") return null;
		return () => host.onOpenTaskInProject(target.projectId, target.taskId, target.taskIncarnationCreatedAtEpochMs);
	};
	const openDerivedFrom =
		presentation.taskCreationOriginPresentationState === "recorded"
			? resolveOpen(presentation.derivedFrom?.openTarget ?? null)
			: null;
	return (
		<section aria-label="创始来源" data-task-creation-origin-section="" className="mt-2 border-t border-border pt-2">
			<h3 className="m-0 pb-1 text-[11px] font-medium text-text-tertiary">创始来源</h3>
			{presentation.taskCreationOriginPresentationState === "loading" ? (
				<p role="status" className="m-0 flex items-center gap-1 text-text-secondary">
					<Spinner size={11} />
					正在读取…
				</p>
			) : presentation.taskCreationOriginPresentationState === "unavailable" ? (
				<p
					role="status"
					className="m-0 text-text-secondary"
					title={presentation.unavailableReasonDetail ?? undefined}
				>
					暂不可读。
				</p>
			) : presentation.taskCreationOriginPresentationState === "not_recorded" ? (
				<>
					<p className="m-0 text-text-secondary">{presentation.notRecordedReasonText}</p>
					<dl className="m-0">
						<MigrationHistoryRows rows={presentation.migrationHistoryRows} />
					</dl>
				</>
			) : (
				<>
					{presentation.creationOriginSourceNote ? (
						<p className="m-0 pb-1 text-text-secondary">{presentation.creationOriginSourceNote}</p>
					) : null}
					<dl className="m-0">
						<TaskCreationOriginRow label="创建者">
							<span className="inline-flex flex-wrap items-center gap-1">
								<TaskCreatorCategoryIcon category={presentation.creatorCategory} />
								<span>{presentation.creatorText}</span>
							</span>
							{presentation.isCreatorDeclaredByOtherKanbanInstanceUnverified ? (
								<UnverifiedBadge title="另一台设备的自述，所属设备无法核验" />
							) : null}
						</TaskCreationOriginRow>
						<TaskCreationOriginRow label="所在实例">
							{presentation.creationKanbanInstanceText}
							{presentation.creationKanbanInstanceVerificationText ? (
								<span className="ml-1 text-text-tertiary">
									（{presentation.creationKanbanInstanceVerificationText}）
								</span>
							) : null}
						</TaskCreationOriginRow>
						{presentation.derivedFrom ? (
							<TaskCreationOriginRow label="派生自">
								{openDerivedFrom ? (
									<button
										type="button"
										className="inline-flex items-center gap-0.5 text-left text-text-primary underline-offset-2 hover:text-accent hover:underline"
										aria-label={`打开 ${presentation.derivedFrom.derivedFromLabel}`}
										onClick={openDerivedFrom}
									>
										<span className="break-words">{presentation.derivedFrom.derivedFromLabel}</span>
										<ArrowUpRight size={11} className="shrink-0" />
									</button>
								) : (
									<span>{presentation.derivedFrom.derivedFromLabel}</span>
								)}
								<span className="ml-1 text-text-tertiary">· {presentation.derivedFrom.derivationKindText}</span>
								{presentation.derivedFrom.isDeclaredByOtherKanbanInstanceUnverified ? (
									<UnverifiedBadge title="另一台设备的自述，所属设备无法核验" />
								) : null}
							</TaskCreationOriginRow>
						) : (
							<TaskCreationOriginRow label="派生自">
								<span className="text-text-secondary">{presentation.derivedFromAbsenceText}</span>
							</TaskCreationOriginRow>
						)}
						{presentation.sourceConversationSession ? (
							<TaskCreationOriginRow label="来源会话">
								<span className="inline-flex flex-wrap items-center gap-1">
									{presentation.sourceConversationSession.hostKanbanAgentId ? (
										<AgentBrandIcon
											agentId={presentation.sourceConversationSession.hostKanbanAgentId}
											size={12}
										/>
									) : null}
									<span>{presentation.sourceConversationSession.sourceConversationSessionText}</span>
								</span>
								{presentation.sourceConversationSession.isUnverified ? (
									<UnverifiedBadge title="会话 id 来自声明，读时没能在来源任务的会话记录里对上" />
								) : null}
							</TaskCreationOriginRow>
						) : null}
						<MigrationHistoryRows rows={presentation.migrationHistoryRows} />
					</dl>
				</>
			)}
		</section>
	);
}
