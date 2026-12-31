import { RUNTIME_AGENT_CATALOG } from "@runtime-agent-catalog";
import {
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "@runtime-agent-conversation-activity-observation";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { resolveSessionFacets } from "@runtime-session-activity";
import {
	AlertCircle,
	CheckCircle2,
	Circle,
	Crown,
	FileText,
	History,
	LoaderCircle,
	MessageCircleQuestion,
	MessagesSquare,
	Plus,
	RefreshCw,
	ShieldAlert,
	ShieldCheck,
	ShieldQuestion,
	Users,
} from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getAgentVisual } from "@/components/agent-visual";
import { ConversationSessionNameEditor } from "@/components/conversation-session-name-editor";
import { ExternalSessionsPanel } from "@/components/external-sessions";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { TruncatedIdentifierChipWithCopyOnClick } from "@/components/shared/truncated-identifier-chip-with-copy-on-click";
import { describeSingleTaskConversationSessionTimeMetadata } from "@/components/task-conversation-session-activity-description";
import { TaskOriginalPromptDialog } from "@/components/task-original-prompt-dialog";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { buildProjectTaskDeepLinkUrl } from "@/hooks/app-utils";
import { usePageActive } from "@/hooks/use-page-activity";
import { useSharedCoarseClockTimestampMs } from "@/hooks/use-shared-coarse-clock";
import type { RuntimeAgentDefinition, RuntimeAgentId, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	clearActiveTaskConversationSessionsPanelIdentityIfMatching,
	openSideSessionCreationWorkbench,
	refreshSideSessionCreationWorkbenchContext,
	setActiveTaskConversationSessionsPanelIdentity,
} from "@/state/side-session-creation-workbench-store";
import { LocalStorageKey, readLocalStorageItem, writeLocalStorageItem } from "@/storage/local-storage-store";
import type { BoardCard } from "@/types";
import { formatCompactElapsedSince } from "@/utils/format-compact-elapsed";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "./cross-project-recently-active-task-switcher-host-context";
import { IndependentTaskCreationAction } from "./independent-task-creation-action";
import { TaskMainSessionHandoverAction } from "./task-main-session-handover-action";

type TaskOriginalPromptCard = Pick<BoardCard, "title" | "prompt" | "images" | "createdAt">;

type NewTaskConversationSessionContextSource = "started_from_scratch" | "forked_from_main_current_turn";

function formatConversationSessionAgentLabel(agentId: string | null | undefined): string | null {
	if (!agentId) {
		return null;
	}
	return agentId === "cline"
		? "Cline（已退役）"
		: (RUNTIME_AGENT_CATALOG.find((agent) => agent.id === agentId)?.label ?? agentId);
}

function describeExtractedContext(metadata: NonNullable<RuntimeTaskSessionSummary["taskConversationSessionMetadata"]>) {
	// 旧记录可能同时保存主会话和创建者，只使用与提取方式相符的来源。
	const fromMain = metadata.taskConversationSessionContextSource === "extracted_from_main_session";
	const fallbackId = (
		fromMain ? metadata.sideSessionOriginMainSessionId : metadata.creatorTaskConversationSessionId
	)?.trim();
	const fallbackAgent = fromMain
		? metadata.sideSessionOriginMainAgentId
		: metadata.creatorNativeConversationSessionIdentity?.sourceAgentId;
	const source =
		metadata.contextSourceTaskConversationSessionId?.trim() ||
		fallbackId ||
		metadata.parentTaskConversationSessionId?.trim();
	const agent = formatConversationSessionAgentLabel(
		metadata.contextSourceNativeSessionIdentity?.sourceAgentId?.trim() ||
			(!fallbackId || source === fallbackId ? fallbackAgent?.trim() : null),
	);
	const frozenAt = metadata.extractedContextAsOf == null ? null : new Date(metadata.extractedContextAsOf);
	return [
		"提取关键上下文",
		`来源 ${agent ? `${agent} ` : ""}${source || "上游会话"}`,
		frozenAt && Number.isFinite(frozenAt.getTime()) ? `冻结于 ${frozenAt.toLocaleString()}` : null,
		"供 Agent 从独立只读文件读取",
	]
		.filter(Boolean)
		.join(" · ");
}

function resolveSideConversationSessionRolePresentation(
	metadata: NonNullable<RuntimeTaskSessionSummary["taskConversationSessionMetadata"]>,
): { label: string; icon: ReactNode } {
	if (
		metadata.taskConversationSessionHasHeldMainResponsibility ||
		metadata.taskConversationSessionRoleAtCreation === "main"
	) {
		return {
			label: "前主会话",
			icon: <History size={13} className="shrink-0 text-text-secondary" />,
		};
	}
	if (metadata.taskConversationSessionRole === "task_collaborator") {
		return {
			label: "协作会话",
			icon: <Users size={13} className="shrink-0 text-status-blue" />,
		};
	}
	return {
		label: "By the way",
		icon: <MessageCircleQuestion size={13} className="shrink-0 text-status-purple" />,
	};
}

interface CreateTaskConversationSessionRequest {
	agentId: RuntimeAgentId;
	sessionRole: "by_the_way" | "task_collaborator";
	initialUserQuestion: string;
	contextSource: NewTaskConversationSessionContextSource;
	expectedTaskIncarnationCreatedAtEpochMs?: number;
	contextSourceTaskConversationSessionId?: string;
}

// 每一行露出两个标识符：
//   · **会话 id**（旧主会话可以等于卡片 id，交接后仍保留各自 ID）——用户拿它对照日志、URL 与运行时诊断；
//   · **agent 原生会话 id**——harness 自己的 session id（`~/.claude/projects/**/<id>.jsonl` 就是它），
//     标签用记录里的 sourceAgentId 渲染，**不硬编码 agent 名**：这条 sidecar 由 hook stdin 落下，
//     跑的是哪个 harness 由它自己说了算。
// sidecar 缺席时（Cline / ACP 会话，或还没触发过 hook 的老数据）整块不渲染，不摆占位符——
// 一个空壳只会让人以为「这条会话的 id 是空的」。
function TaskConversationSessionIdentifierChips({
	summary,
	taskConversationSessionId,
}: {
	summary: RuntimeTaskSessionSummary;
	taskConversationSessionId: string;
}): React.ReactElement {
	const agentNativeConversationSessionIdentity = summary.agentNativeConversationSessionIdentity;
	return (
		// pr-9 给行右下角那个绝对定位的按钮让位（主会话行的「查看完整 prompt」）。
		<div className="flex flex-wrap items-center gap-1 px-2 pb-2 pr-9">
			<TruncatedIdentifierChipWithCopyOnClick
				identifierLabel="Session"
				identifierValue={taskConversationSessionId}
			/>
			{agentNativeConversationSessionIdentity ? (
				<TruncatedIdentifierChipWithCopyOnClick
					leadingIcon={<AgentBrandIcon agentId={agentNativeConversationSessionIdentity.sourceAgentId} size={11} />}
					identifierLabel={agentNativeConversationSessionIdentity.sourceAgentId}
					identifierValue={agentNativeConversationSessionIdentity.nativeSessionId}
				/>
			) : null}
			{summary.codexEffectivePermissionMode && (
				<span
					className={cn(
						"inline-flex items-center gap-0.5 text-[10px]",
						summary.codexEffectivePermissionMode === "bypass_all_permission_prompts"
							? "text-status-orange"
							: "text-text-secondary",
					)}
				>
					{summary.codexEffectivePermissionMode === "bypass_all_permission_prompts" ? (
						<ShieldAlert size={10} className="shrink-0" aria-hidden="true" />
					) : (
						<ShieldCheck size={10} className="shrink-0" aria-hidden="true" />
					)}
					<span>
						当前权限：
						{summary.codexEffectivePermissionMode === "bypass_all_permission_prompts"
							? "全部允许"
							: "受审批或沙箱限制"}
					</span>
				</span>
			)}
			{summary.codexConfigurationWriterBinding && summary.codexEffectivePermissionMode === null && (
				<span className="inline-flex items-center gap-0.5 text-[10px] text-text-secondary">
					<ShieldQuestion size={10} className="shrink-0" aria-hidden="true" />
					<span>当前权限：待原生核验</span>
				</span>
			)}
			{summary.codexConfigurationProfileRetainedInputRecovery && (
				<span role="status" className="text-[10px] text-status-gold">
					{summary.codexConfigurationProfileRetainedInputRecovery.reason}
				</span>
			)}
		</div>
	);
}

function isSideConversationSessionForTask(summary: RuntimeTaskSessionSummary, workspaceTaskId: string): boolean {
	const metadata = summary.taskConversationSessionMetadata;
	return metadata?.workspaceTaskId === workspaceTaskId && metadata.taskConversationSessionRole !== "main";
}

function getMainSessionTurnNumber(summary: RuntimeTaskSessionSummary): number {
	return summary.latestTurnCheckpoint?.turn ?? (summary.startedAt === null ? 0 : 1);
}

function TaskConversationSessionActivityTimeBadge({
	summary,
	nowMs,
}: {
	summary: RuntimeTaskSessionSummary;
	nowMs: number;
}): React.ReactElement | null {
	const activity = resolveLastEffectiveAgentConversationActivityObservation(summary);
	const handoff = resolveLastAgentConversationUserHandoffObservation(summary);
	if (!activity && !handoff) return null;
	const description = describeSingleTaskConversationSessionTimeMetadata(summary, nowMs);
	return (
		<Tooltip content={<span className="whitespace-pre-line">{description}</span>}>
			<span
				data-task-conversation-session-activity-time-pill=""
				title={description}
				className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[10px] leading-none text-text-tertiary"
			>
				<MessagesSquare size={10} className="shrink-0" />
				{activity
					? formatCompactElapsedSince(activity.observedAtMs, nowMs)
					: `交回 ${formatCompactElapsedSince(handoff!.observedAtMs, nowMs)}`}
			</span>
		</Tooltip>
	);
}

function getSessionStatusLabel(summary: RuntimeTaskSessionSummary): string {
	const facets = resolveSessionFacets(summary);
	if (facets.turnOwner === "agent") {
		return facets.liveness === "retrying" ? "Retrying" : "Answering";
	}
	if (facets.turnOwner === "user") {
		if (facets.liveness === "failed") return "Failed";
		return facets.userTurnKind === "error" ? "Error" : "Ready";
	}
	return "Idle";
}

function SessionStatusBadge({ summary }: { summary: RuntimeTaskSessionSummary }): React.ReactElement {
	const label = getSessionStatusLabel(summary);
	const icon =
		label === "Answering" ? (
			<LoaderCircle
				size={10}
				className="shrink-0 animate-spin text-status-blue motion-reduce:animate-none"
				aria-hidden="true"
			/>
		) : label === "Retrying" ? (
			<RefreshCw
				size={10}
				className="shrink-0 animate-spin text-status-orange motion-reduce:animate-none"
				aria-hidden="true"
			/>
		) : label === "Failed" || label === "Error" ? (
			<AlertCircle size={10} className="shrink-0 text-status-red" aria-hidden="true" />
		) : label === "Ready" ? (
			<CheckCircle2 size={10} className="shrink-0 text-status-green" aria-hidden="true" />
		) : (
			<Circle size={9} className="shrink-0 text-text-tertiary" aria-hidden="true" />
		);
	return (
		<span className="inline-flex items-center gap-1">
			{icon}
			<span>{label}</span>
		</span>
	);
}

function readTaskConversationSessionReadReceipts(): Record<string, number> {
	const storedValue = readLocalStorageItem(LocalStorageKey.TaskConversationSessionReadReceipts);
	if (!storedValue) {
		return {};
	}
	try {
		const parsedValue: unknown = JSON.parse(storedValue);
		if (!parsedValue || typeof parsedValue !== "object" || Array.isArray(parsedValue)) {
			return {};
		}
		return Object.fromEntries(
			Object.entries(parsedValue).filter(
				(entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
			),
		);
	} catch {
		return {};
	}
}

export function TaskConversationSessionsPanel({
	isTaskAgentExecutionDisabled = false,
	headerNavigationContent,
	headerEndActions,
	workspaceId,
	taskCard,
	workspaceTaskId,
	mainSessionSummary,
	mainSessionUserMessagePreview,
	mainSessionOriginalPromptCard,
	effectiveAgentId,
	agents,
	taskSessions,
	selectedTaskConversationSessionId,
	onSelectTaskConversationSession,
	onCreateTaskConversationSession: _onCreateTaskConversationSession,
}: {
	headerNavigationContent?: ReactNode;
	headerEndActions?: ReactNode;
	isTaskAgentExecutionDisabled?: boolean;
	workspaceId?: string | null;
	taskCard?: BoardCard;
	workspaceTaskId: string;
	mainSessionSummary: RuntimeTaskSessionSummary;
	mainSessionUserMessagePreview: string;
	// 任务的初始 prompt 全文。移动端 Focus View 不渲染左侧任务列表，卡片上的
	// 「View original prompt」入口因此整个消失 —— 这里的 Main session 行本就在展示这段 prompt
	// 的两行预览，把「看全文」挂在它旁边是移动端唯一自然的落点。
	mainSessionOriginalPromptCard: TaskOriginalPromptCard;
	effectiveAgentId: RuntimeAgentId;
	agents?: RuntimeAgentDefinition[];
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	selectedTaskConversationSessionId: string;
	onSelectTaskConversationSession: (taskConversationSessionId: string) => void;
	onCreateTaskConversationSession: (
		request: CreateTaskConversationSessionRequest,
	) => Promise<{ ok: boolean; message?: string }>;
}): React.ReactElement {
	const elapsedNowMs = useSharedCoarseClockTimestampMs();
	const switcherHost = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const currentProjectDisplayName = useMemo(
		() => (workspaceId ? switcherHost?.projects.find((project) => project.id === workspaceId)?.name : undefined),
		[switcherHost?.projects, workspaceId],
	);
	const [isOriginalPromptDialogOpen, setIsOriginalPromptDialogOpen] = useState(false);
	const panelMounted = useRef(true);
	const displayedTaskIdentity = JSON.stringify([
		workspaceId,
		workspaceTaskId,
		taskCard?.createdAt ?? mainSessionOriginalPromptCard.createdAt,
	]);
	const displayedTaskIdentityRef = useRef(displayedTaskIdentity);
	displayedTaskIdentityRef.current = displayedTaskIdentity;
	useEffect(() => {
		if (!workspaceId || !taskCard) return;
		setActiveTaskConversationSessionsPanelIdentity(displayedTaskIdentity);
		return () => {
			clearActiveTaskConversationSessionsPanelIdentityIfMatching(displayedTaskIdentity);
		};
	}, [workspaceId, taskCard, displayedTaskIdentity]);
	useEffect(() => {
		if (workspaceId && taskCard)
			refreshSideSessionCreationWorkbenchContext({
				workspaceId,
				...(currentProjectDisplayName ? { projectName: currentProjectDisplayName } : {}),
				task: taskCard,
				mainSessionSummary,
				taskSessions,
				agentId: effectiveAgentId,
			});
	}, [workspaceId, currentProjectDisplayName, taskCard, mainSessionSummary, taskSessions, effectiveAgentId]);
	useEffect(
		() => () => {
			panelMounted.current = false;
		},
		[],
	);

	const [readUserHandoffObservedAtMsBySessionId, setReadUserHandoffObservedAtMsBySessionId] = useState<
		Record<string, number>
	>(readTaskConversationSessionReadReceipts);
	const markSessionUserHandoffAsRead = useCallback((summary: RuntimeTaskSessionSummary) => {
		const handoffObservedAtMs = resolveLastAgentConversationUserHandoffObservation(summary)?.observedAtMs;
		if (handoffObservedAtMs == null) return;
		setReadUserHandoffObservedAtMsBySessionId((currentReadReceipts) => {
			// 旧版存的是摘要更新时间，可能晚于交棒；保留较大值，避免升级后已读回答重新亮点。
			if ((currentReadReceipts[summary.taskId] ?? 0) >= handoffObservedAtMs) return currentReadReceipts;
			const nextReadReceipts = { ...currentReadReceipts, [summary.taskId]: handoffObservedAtMs };
			writeLocalStorageItem(LocalStorageKey.TaskConversationSessionReadReceipts, JSON.stringify(nextReadReceipts));
			return nextReadReceipts;
		});
	}, []);
	const pageActive = usePageActive();
	const mainSessionTurnNumber = getMainSessionTurnNumber(mainSessionSummary);
	const sideConversationSessions = useMemo(
		() =>
			Object.values(taskSessions)
				.filter((summary) => isSideConversationSessionForTask(summary, workspaceTaskId))
				.sort((left, right) => right.updatedAt - left.updatedAt),
		[taskSessions, workspaceTaskId],
	);

	useEffect(() => {
		if (!pageActive) return;
		const selectedSummary = taskSessions[selectedTaskConversationSessionId];
		if (!selectedSummary) {
			return;
		}
		markSessionUserHandoffAsRead(selectedSummary);
	}, [pageActive, selectedTaskConversationSessionId, taskSessions, markSessionUserHandoffAsRead]);

	useEffect(() => {
		const synchronizeReadReceiptsAcrossTabs = (event: StorageEvent) => {
			if (event.key === LocalStorageKey.TaskConversationSessionReadReceipts) {
				setReadUserHandoffObservedAtMsBySessionId(readTaskConversationSessionReadReceipts());
			}
		};
		window.addEventListener("storage", synchronizeReadReceiptsAcrossTabs);
		return () => window.removeEventListener("storage", synchronizeReadReceiptsAcrossTabs);
	}, []);

	const selectSession = (summary: RuntimeTaskSessionSummary) => {
		markSessionUserHandoffAsRead(summary);
		onSelectTaskConversationSession(summary.taskId);
	};

	return (
		<div className="flex h-full min-h-0 flex-col bg-surface-1">
			<div className="flex h-8 min-w-0 shrink-0 items-center gap-1 border-b border-border px-2">
				{headerNavigationContent ?? <span className="text-xs font-medium">Sessions</span>}
				<Button
					variant="ghost"
					size="sm"
					icon={<Plus size={14} />}
					className="ml-auto h-6"
					onClick={() => {
						if (!workspaceId || !taskCard) return;
						openSideSessionCreationWorkbench({
							workspaceId,
							...(currentProjectDisplayName ? { projectName: currentProjectDisplayName } : {}),
							task: taskCard,
							mainSessionSummary,
							agentId: effectiveAgentId,
							agents,
							taskSessions,
							onCreated: (sessionId) => {
								if (panelMounted.current && displayedTaskIdentityRef.current === displayedTaskIdentity)
									onSelectTaskConversationSession(sessionId);
							},
						});
					}}
					disabled={isTaskAgentExecutionDisabled}
				>
					新建会话
				</Button>
				{headerEndActions}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto p-1.5">
				{workspaceId && taskCard && !looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId) && (
					<ExternalSessionsPanel
						readOnly={isTaskAgentExecutionDisabled}
						key={displayedTaskIdentity}
						workspaceId={workspaceId}
						taskId={taskCard.id}
						incarnation={taskCard.createdAt}
					/>
				)}
				{workspaceId && taskCard?.independentTaskCreationProvenance && (
					<a
						className="mb-2 block break-words px-2 text-xs text-accent underline"
						href={`${buildProjectTaskDeepLinkUrl(taskCard.independentTaskCreationProvenance.sourceWorkspaceId, taskCard.independentTaskCreationProvenance.sourceTaskId)}&conversationSession=${encodeURIComponent(taskCard.independentTaskCreationProvenance.sourceTaskConversationSessionId)}`}
					>
						来自任务 {taskCard.independentTaskCreationProvenance.sourceTaskId} 的会话{" "}
						{taskCard.independentTaskCreationProvenance.sourceTaskConversationSessionId}
						{taskCard.independentTaskCreationProvenance.inheritedGitWorkingStateIncludedUncommittedChanges
							? "（含来源未提交修改）"
							: ""}
					</a>
				)}
				{workspaceId && taskCard && !isTaskAgentExecutionDisabled && (
					<TaskMainSessionHandoverAction
						workspaceId={workspaceId}
						taskCard={taskCard}
						mainSessionSummary={mainSessionSummary}
					/>
				)}
				{/* 「查看完整 prompt」是行内 button，不能嵌在选择会话的 button 里（嵌套 button 是无效 HTML），
					    故两者作为兄弟元素放进同一个 relative 容器，前者绝对定位到右下角。 */}
				{/* 底色挂在容器上而不是 button 上：id 条是 button 的兄弟节点（见下），底色留在 button 上
					    会让同一张卡片视觉上裂成两半。 */}
				{(() => {
					// 历史主会话缺少 agentId 时不回退到项目默认 effectiveAgentId，避免把当前默认配置伪装成历史会话身份。
					const mainSessionAgentId = mainSessionSummary.agentId;
					const mainAgentVisual = getAgentVisual(mainSessionAgentId);
					const MainAgentIcon = mainAgentVisual.Icon;
					const mainAgentLabel = formatConversationSessionAgentLabel(mainSessionAgentId);
					return (
						<div
							className={cn(
								"relative mb-1 rounded-md hover:bg-surface-3",
								selectedTaskConversationSessionId === mainSessionSummary.taskId && "bg-surface-3",
							)}
						>
							<button
								type="button"
								className="w-full rounded-md px-2 pb-1 pt-2 text-left"
								data-task-conversation-session-id={mainSessionSummary.taskId}
								aria-current={
									selectedTaskConversationSessionId === mainSessionSummary.taskId ? "true" : undefined
								}
								onClick={() => selectSession(mainSessionSummary)}
							>
								<div className="flex flex-wrap items-center gap-2">
									<span className="inline-flex items-center gap-1 text-xs font-medium text-text-primary">
										<Crown size={12} className="shrink-0 text-status-gold" aria-hidden="true" />
										<span>
											{mainSessionSummary.taskConversationSessionMetadata?.conversationSessionName ||
												"Main session"}
										</span>
									</span>
									{mainAgentLabel ? (
										<span className="inline-flex items-center gap-1 text-[11px] text-text-tertiary">
											<MainAgentIcon size={11} className={cn("shrink-0", mainAgentVisual.className)} />
											<span>{mainAgentLabel}</span>
										</span>
									) : null}
									<span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[11px] text-text-tertiary">
										<TaskConversationSessionActivityTimeBadge
											summary={mainSessionSummary}
											nowMs={elapsedNowMs}
										/>
										<SessionStatusBadge summary={mainSessionSummary} />
									</span>
								</div>
								<p className="mt-1 line-clamp-2 pr-9 text-xs text-text-secondary">
									{mainSessionUserMessagePreview}
								</p>
							</button>
							<TaskConversationSessionIdentifierChips
								summary={mainSessionSummary}
								taskConversationSessionId={mainSessionSummary.taskId}
							/>
							<Button
								variant="ghost"
								size="sm"
								icon={<FileText size={14} />}
								onClick={(event) => {
									event.currentTarget.focus({ preventScroll: true });
									setIsOriginalPromptDialogOpen(true);
								}}
								aria-label="View the original prompt for this task"
								className={cn("absolute bottom-1 right-1", MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME)}
							/>
						</div>
					);
				})()}
				<TaskOriginalPromptDialog
					open={isOriginalPromptDialogOpen}
					card={mainSessionOriginalPromptCard}
					onClose={() => setIsOriginalPromptDialogOpen(false)}
				/>
				{sideConversationSessions.map((summary) => {
					const metadata = summary.taskConversationSessionMetadata;
					if (!metadata) {
						return null;
					}
					const turnsAgo = Math.max(0, mainSessionTurnNumber - (metadata.mainSessionOriginTurnNumber ?? 0));
					// PTY 重绘、恢复和元数据更新都会推进 updatedAt，只有真实交棒才能产生新的未读回答。
					const handoffObservation = resolveLastAgentConversationUserHandoffObservation(summary);
					const hasUnreadCompletion =
						resolveSessionFacets(summary).turnOwner === "user" &&
						handoffObservation !== null &&
						(readUserHandoffObservedAtMsBySessionId[summary.taskId] ?? 0) < handoffObservation.observedAtMs &&
						selectedTaskConversationSessionId !== summary.taskId;
					const rolePresentation = resolveSideConversationSessionRolePresentation(metadata);
					const sideAgentVisual = getAgentVisual(summary.agentId);
					const SideAgentIcon = sideAgentVisual.Icon;
					const sideAgentLabel = formatConversationSessionAgentLabel(summary.agentId) ?? "未知 Agent";
					return (
						// id 复制芯片是 button，不能嵌进这个整行可点的 button 里（嵌套 button 是无效 HTML），
						// 故与它并列放进同一个容器；底色同样挂在容器上，保持一张卡片的观感。
						<div
							key={summary.taskId}
							className={cn(
								"mb-1 rounded-md hover:bg-surface-3",
								selectedTaskConversationSessionId === summary.taskId && "bg-surface-3",
							)}
						>
							<button
								type="button"
								className="w-full rounded-md px-2 pb-1 pt-2 text-left"
								data-task-conversation-session-id={summary.taskId}
								aria-current={selectedTaskConversationSessionId === summary.taskId ? "true" : undefined}
								onClick={() => selectSession(summary)}
							>
								<div className="flex flex-wrap items-center gap-2">
									{metadata.conversationSessionName && (
										<span className="text-xs font-medium text-text-primary">
											{metadata.conversationSessionName}
										</span>
									)}
									{rolePresentation.icon}
									<span className="text-xs font-medium text-text-primary">{rolePresentation.label}</span>
									<span className="inline-flex items-center gap-1 text-[11px] text-text-tertiary">
										<SideAgentIcon size={11} className={cn("shrink-0", sideAgentVisual.className)} />
										<span>{sideAgentLabel}</span>
									</span>
									{hasUnreadCompletion ? (
										<span role="img" className="h-2 w-2 rounded-full bg-accent" aria-label="Unread answer" />
									) : null}
									<span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[11px] text-text-tertiary">
										<TaskConversationSessionActivityTimeBadge summary={summary} nowMs={elapsedNowMs} />
										<SessionStatusBadge summary={summary} />
									</span>
								</div>
								<p className="mt-1 line-clamp-2 text-xs text-text-secondary">
									{metadata.latestUserMessagePreview?.trim() ||
										(summary.agentConversationPromptSubmissionAcceptance?.status === "accepted" ||
										(summary.agentResponseGenerationTurnSequence ?? 0) > 0
											? "已发送消息"
											: "尚未发送消息")}
								</p>
								<p className="mt-1 text-[11px] wrap-anywhere text-text-tertiary">
									{metadata.taskConversationSessionContextSource === "extracted_from_main_session" ||
									metadata.taskConversationSessionContextSource === "extracted_from_creator_session"
										? describeExtractedContext(metadata)
										: metadata.contextSourceTaskConversationSessionId
											? `继承自会话 ${metadata.contextSourceTaskConversationSessionId}`
											: metadata.taskConversationSessionContextSource === "forked_from_main_current_turn"
												? `Forked from main · ${turnsAgo} turns ago`
												: metadata.creatorTaskConversationSessionId
													? `全新上下文 · 创建者 ${metadata.creatorTaskConversationSessionId}`
													: `Started from scratch · ${turnsAgo} turns ago`}
								</p>
							</button>
							{workspaceId && taskCard && !isTaskAgentExecutionDisabled && (
								<ConversationSessionNameEditor
									workspaceId={workspaceId}
									taskCard={taskCard}
									summary={summary}
								/>
							)}
							<TaskConversationSessionIdentifierChips
								summary={summary}
								taskConversationSessionId={summary.taskId}
							/>
							{workspaceId &&
								!isTaskAgentExecutionDisabled &&
								!metadata.taskConversationSessionHasHeldMainResponsibility &&
								metadata.taskConversationSessionRoleAtCreation !== "main" && (
									<IndependentTaskCreationAction
										workspaceId={workspaceId}
										sourceTaskId={workspaceTaskId}
										sourceTaskTitle={taskCard?.title ?? mainSessionOriginalPromptCard.title}
										sourceSessionSummary={summary}
										sourceTaskPermissionMode={taskCard?.taskAgentPermissionMode}
										agents={agents}
										defaultAgentId={effectiveAgentId}
										expectedTaskIncarnationCreatedAtEpochMs={
											taskCard?.createdAt ?? mainSessionOriginalPromptCard.createdAt
										}
										sourceSessionId={summary.taskId}
										sourceAgentId={summary.agentId}
									/>
								)}
						</div>
					);
				})}
				{sideConversationSessions.length === 0 ? (
					<div className="flex flex-col items-center gap-2 px-4 py-6 text-center text-xs text-text-tertiary">
						<MessageCircleQuestion size={24} />
						<span>
							{isTaskAgentExecutionDisabled
								? "此任务没有其他会话。"
								: "创建协作会话处理工作，或用 By the way 询问侧问。"}
						</span>
					</div>
				) : null}
			</div>
		</div>
	);
}
