import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { DEFAULT_TASK_AGENT_PERMISSION_MODE } from "@runtime-task-agent-permission-mode";
import { type ComponentProps, useEffect, useMemo, useRef, useState } from "react";
import { notifyError } from "@/components/app-toaster";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { useNonModalFloatingFormWindowHost } from "@/components/non-modal-floating-form-window-host-provider";
import { TaskEditorDialogForm } from "@/components/task-editor-dialog";
import { useGitRepositoryInfoOfOtherProjectForTaskEditorDialog } from "@/hooks/use-git-repository-info-of-other-project-for-task-editor-dialog";
import { browserDraftOwnerId } from "@/hooks/use-reference-relation-modeling-editor";
import { buildTaskBranchOptions, resolveDefaultTaskBranchRef } from "@/hooks/use-task-branch-options";
import { useTaskEditor } from "@/hooks/use-task-editor";
import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse } from "@/runtime/types";
import {
	clearConfirmedPendingTaskEditorCreationSubmission,
	confirmTaskEditorCreationCardPersistence,
	readPendingTaskEditorCreationSubmission,
	taskEditorPendingCreationStorageKey,
} from "@/state/task-editor-creation-submission-browser-recovery";
import { releasePeerCreationKeys } from "@/state/task-editor-peer-kanban-instance-creation-idempotency-key";
import type { BoardData } from "@/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

type TaskEditorDialogProps = ComponentProps<typeof TaskEditorDialogForm>;

/** 每个窗口拥有原有编辑 controller；背景 App 的选中任务与 setBoard 不进入该实例。 */
function TaskEditorHostedSession(props: TaskEditorDialogProps) {
	const editing = props.taskEditorMode === "edit";
	const session = props.taskCreationSession;
	useEffect(
		() => () => {
			if (session) releasePeerCreationKeys(JSON.stringify([session.workspaceId, session.id]));
		},
		[session],
	);
	const sourceWorkspaceId = props.editorSessionWorkspaceId ?? props.workspaceId;
	// 浮窗只捕获开窗时的 props，后台项目的配置及随后到达的外层查询都不属于这个窗口。
	const [sourceConfig, setSourceConfig] = useState<RuntimeConfigResponse | null>(null);
	useEffect(() => {
		if (!editing || !sourceWorkspaceId || looksLikePeerKanbanInstanceQualifiedWorkspaceId(sourceWorkspaceId)) return;
		let generation = 0;
		const refresh = () => {
			const requested = ++generation;
			void fetchRuntimeConfig(sourceWorkspaceId).then(
				(config) => {
					if (generation === requested) setSourceConfig(config);
				},
				() => {
					/* 暂不可读时保留本项目最后一次可用配置。 */
				},
			);
		};
		refresh();
		window.addEventListener("kanban-default-agent-changed", refresh);
		window.addEventListener("focus", refresh);
		return () => {
			generation++;
			window.removeEventListener("kanban-default-agent-changed", refresh);
			window.removeEventListener("focus", refresh);
		};
	}, [editing, sourceWorkspaceId]);
	// 从其他项目入口打开独立建卡浮窗时，外层首次渲染可能尚未拉取来源项目的分支信息；
	// 由于浮窗宿主会冻结开窗瞬间的 props，这里在缺少初始分支选项时按来源本机项目补查一次，避免分支为空永久禁提交。
	const needsFallbackBranchLoad =
		!editing &&
		Boolean(sourceWorkspaceId) &&
		!looksLikePeerKanbanInstanceQualifiedWorkspaceId(sourceWorkspaceId ?? "") &&
		props.branchOptions.length === 0;
	const { gitRepositoryInfoOfOtherProject: fetchedSourceWorkspaceGit } =
		useGitRepositoryInfoOfOtherProjectForTaskEditorDialog(needsFallbackBranchLoad ? sourceWorkspaceId : null);
	const resolvedInitialBranchOptions = useMemo(
		() => (props.branchOptions.length > 0 ? props.branchOptions : buildTaskBranchOptions(fetchedSourceWorkspaceGit)),
		[props.branchOptions, fetchedSourceWorkspaceGit],
	);
	const resolvedInitialDefaultBranchRef = useMemo(
		() =>
			props.branchOptions.length > 0
				? props.branchRef
				: fetchedSourceWorkspaceGit
					? resolveDefaultTaskBranchRef(
							fetchedSourceWorkspaceGit,
							resolvedInitialBranchOptions,
							props.branchRef || null,
						)
					: props.branchRef,
		[props.branchOptions.length, props.branchRef, fetchedSourceWorkspaceGit, resolvedInitialBranchOptions],
	);
	const [board, setBoard] = useState<BoardData>(() => ({
		columns: [
			{ id: "backlog", title: "Backlog", cards: props.editingTaskSnapshot ? [props.editingTaskSnapshot] : [] },
		],
	}));
	const controller = useTaskEditor({
		board,
		setBoard,
		currentProjectId: sourceWorkspaceId,
		createTaskBranchOptions: resolvedInitialBranchOptions,
		editTaskBranchOptions: props.branchOptions,
		defaultTaskBranchRef: resolvedInitialDefaultBranchRef,
		defaultCreateTaskBranchRef: resolvedInitialDefaultBranchRef,
		selectedAgentId: props.defaultAgentId ?? null,
		newTaskStartInPlanModeByDefault: props.startInPlanMode,
		isNewTaskStartInPlanModeDefaultLoaded: true,
		ompAgentSessionTransportForNewTasks: props.ompAgentSessionTransportForNewTasks ?? "pty_terminal",
		// 编辑态的 props 已包含旧草稿恢复出的档位，不能再次把它当作权限默认值。
		newTaskAgentPermissionModeByDefault: editing ? DEFAULT_TASK_AGENT_PERMISSION_MODE : props.taskAgentPermissionMode,
		openTaskInOtherProjectAfterStart: props.onOpenCreatedTaskWithRelations,
	});
	const initialized = useRef(false);
	const [ready, setReady] = useState(false);
	useEffect(() => {
		if (initialized.current) return;
		initialized.current = true;
		if (editing && props.editingTaskSnapshot && sourceWorkspaceId)
			controller.handleOpenEditTaskCardInOtherProject(sourceWorkspaceId, props.editingTaskSnapshot);
		else controller.handleOpenCreateTask();
		if (props.workspaceId)
			(editing ? controller.handleSelectEditTaskTargetProject : controller.handleSelectTaskCreationTargetProject)(
				props.workspaceId,
			);
		(editing ? controller.setEditTaskPrompt : controller.setNewTaskPrompt)?.(props.prompt);
		(editing ? controller.setEditTaskImages : controller.setNewTaskImages)?.(props.images);
		(editing ? controller.setEditTaskStartInPlanMode : controller.setNewTaskStartInPlanMode)?.(props.startInPlanMode);
		if (!editing) controller.setNewTaskAgentPermissionMode(props.taskAgentPermissionMode);
		(editing
			? controller.setEditTaskCodexReasoningEffortOverride
			: controller.setNewTaskCodexReasoningEffortOverride)?.(props.codexReasoningEffortOverride);
		(editing ? controller.setEditTaskConversationMode : controller.setNewTaskConversationMode)?.(
			props.taskConversationMode,
		);
		(editing ? controller.setEditTaskBranchRef : controller.setNewTaskBranchRef)?.(props.branchRef);
		(editing ? controller.setEditTaskWorktreeMode : controller.setNewTaskWorktreeMode)?.(props.worktreeMode);
		(editing ? controller.setEditTaskAgentId : controller.setNewTaskAgentId)?.(props.agentId);
		(editing
			? controller.setEditTaskTerminalAgentModelOverrideSettings
			: controller.setNewTaskTerminalAgentModelOverrideSettings)?.(props.terminalAgentModelOverrideSettings);
		(editing ? controller.setEditTaskAgentSessionInitialization : controller.setNewTaskAgentSessionInitialization)?.(
			props.taskAgentSessionInitialization,
		);
		if (props.backlogTaskStartReadinessConditionsText !== undefined)
			(editing
				? controller.setEditBacklogTaskStartReadinessConditionsText
				: controller.setNewBacklogTaskStartReadinessConditionsText)?.(
				props.backlogTaskStartReadinessConditionsText,
			);
		controller.setNewTaskName(props.creatingTaskName ?? "");
		controller.setEditTaskName(props.editingTaskName ?? "");
		setReady(true);
	}, [controller, editing, props, sourceWorkspaceId]);
	if (!ready) return null;
	const projectField = props.taskCreationTargetProjectField;
	const targetWorkspaceId = editing ? controller.editTaskTargetWorkspaceId : controller.taskCreationTargetWorkspaceId;
	return (
		<TaskEditorDialogForm
			{...props}
			defaultAgentId={sourceConfig ? sourceConfig.selectedAgentId : props.defaultAgentId}
			agents={sourceConfig?.agents ?? props.agents}
			codexReasoningEffortOverride={
				editing ? controller.editTaskCodexReasoningEffortOverride : controller.newTaskCodexReasoningEffortOverride
			}
			onCodexReasoningEffortOverrideChange={
				editing
					? controller.setEditTaskCodexReasoningEffortOverride
					: controller.setNewTaskCodexReasoningEffortOverride
			}
			open
			onOpenChange={(open) => {
				if (!open) {
					if (editing) controller.handleCancelEditTask();
					else controller.handleCancelCreateTask();
					props.onOpenChange(false);
				}
			}}
			suspendedTaskEditorTitle={null}
			workspaceId={targetWorkspaceId}
			creatingTaskName={controller.newTaskName}
			onCreatingTaskNameChange={controller.setNewTaskName}
			editingTaskName={controller.editTaskName}
			onEditingTaskNameChange={controller.setEditTaskName}
			branchOptions={
				editing
					? controller.editTaskBranchOptionsForEditTarget
					: controller.createTaskBranchOptionsForCreationTarget
			}
			taskCreateBaseRefRememberedForCurrentProject={
				editing
					? props.taskCreateBaseRefRememberedForCurrentProject
					: controller.taskCreationTargetOtherProjectWorkspaceId
						? controller.rememberedTaskCreateBaseRefForCreationTargetOtherProject
						: props.taskCreateBaseRefRememberedForCurrentProject
			}
			repositoryDefaultBranchRef={
				editing
					? props.repositoryDefaultBranchRef
					: controller.taskCreationTargetOtherProjectWorkspaceId
						? controller.repositoryDefaultBranchRefOfCreationTargetOtherProject
						: (props.repositoryDefaultBranchRef ?? fetchedSourceWorkspaceGit?.defaultBranch ?? null)
			}
			resolvedDefaultTaskCreateBaseRef={
				editing
					? props.resolvedDefaultTaskCreateBaseRef
					: controller.taskCreationTargetOtherProjectWorkspaceId
						? controller.resolvedDefaultCreateTaskBranchRefForCreationTarget
						: resolvedInitialDefaultBranchRef || props.resolvedDefaultTaskCreateBaseRef
			}
			taskCreationTargetProjectField={
				projectField?.taskCreationTargetProjectFieldPresentation === "target_project_selectable_in_board_scope"
					? {
							...projectField,
							selectedTargetWorkspaceId: targetWorkspaceId,
							onSelectTargetWorkspaceId: editing
								? controller.handleSelectEditTaskTargetProject
								: controller.handleSelectTaskCreationTargetProject,
						}
					: projectField
			}
			onCreate={editing ? controller.handleSaveEditedTask : controller.handleCreateTask}
			taskAgentPermissionModeExplicitlySelected={controller.editTaskAgentPermissionModeExplicitlySelected}
			onCreateMultiple={controller.handleCreateTasks}
			onRevertEditTaskFormToSavedTaskContent={controller.handleRevertEditTaskFormToSavedTaskContent}
			onAdoptPromotedTaskEditDraft={controller.handleAdoptPromotedTaskEditDraft}
			prompt={editing ? controller.editTaskPrompt : controller.newTaskPrompt}
			onPromptChange={editing ? controller.setEditTaskPrompt : controller.setNewTaskPrompt}
			taskDescription={editing ? controller.editTaskDescription : controller.newTaskDescription}
			backlogTaskStartReadinessConditionsText={
				editing
					? controller.editBacklogTaskStartReadinessConditionsText
					: controller.newBacklogTaskStartReadinessConditionsText
			}
			onBacklogTaskStartReadinessConditionsTextChange={
				editing
					? controller.setEditBacklogTaskStartReadinessConditionsText
					: controller.setNewBacklogTaskStartReadinessConditionsText
			}
			onTaskDescriptionChange={editing ? controller.setEditTaskDescription : controller.setNewTaskDescription}
			images={editing ? controller.editTaskImages : controller.newTaskImages}
			onImagesChange={editing ? controller.setEditTaskImages : controller.setNewTaskImages}
			startInPlanMode={editing ? controller.editTaskStartInPlanMode : controller.newTaskStartInPlanMode}
			onStartInPlanModeChange={
				editing ? controller.setEditTaskStartInPlanMode : controller.setNewTaskStartInPlanMode
			}
			taskAgentPermissionMode={
				editing ? controller.editTaskAgentPermissionMode : controller.newTaskAgentPermissionMode
			}
			onTaskAgentPermissionModeChange={
				editing ? controller.setEditTaskAgentPermissionMode : controller.setNewTaskAgentPermissionMode
			}
			taskConversationMode={editing ? controller.editTaskConversationMode : controller.newTaskConversationMode}
			onTaskConversationModeChange={
				editing ? controller.setEditTaskConversationMode : controller.setNewTaskConversationMode
			}
			branchRef={editing ? controller.editTaskBranchRef : controller.newTaskBranchRef}
			onBranchRefChange={editing ? controller.setEditTaskBranchRef : controller.setNewTaskBranchRef}
			worktreeMode={editing ? controller.editTaskWorktreeMode : controller.newTaskWorktreeMode}
			onWorktreeModeChange={editing ? controller.setEditTaskWorktreeMode : controller.setNewTaskWorktreeMode}
			agentId={editing ? controller.editTaskAgentId : controller.newTaskAgentId}
			onAgentIdChange={editing ? controller.setEditTaskAgentId : controller.setNewTaskAgentId}
			terminalAgentModelOverrideSettings={
				editing
					? controller.editTaskTerminalAgentModelOverrideSettings
					: controller.newTaskTerminalAgentModelOverrideSettings
			}
			onTerminalAgentModelOverrideSettingsChange={
				editing
					? controller.setEditTaskTerminalAgentModelOverrideSettings
					: controller.setNewTaskTerminalAgentModelOverrideSettings
			}
			taskAgentSessionInitialization={
				editing ? controller.editTaskAgentSessionInitialization : controller.newTaskAgentSessionInitialization
			}
			onTaskAgentSessionInitializationChange={
				editing ? controller.setEditTaskAgentSessionInitialization : controller.setNewTaskAgentSessionInitialization
			}
		/>
	);
}

export const TASK_EDITOR_FLOATING_FORM_KIND = "task-editor";
const TASK_CREATION_FLOATING_FORM_INSTANCE_IDENTITY = "task-creation";

// 只在重开时枚举本页签、本项目有恢复资料的窗口。空 ID 兼容原来的单窗键。
function recoverCreationSessionIds(workspaceId: string) {
	const owner = browserDraftOwnerId();
	const prefixes = [
		taskEditorPendingCreationStorageKey(workspaceId),
		`reference-relation-modeling:${workspaceId}:task-being-created:${owner}`,
	];
	const ids = new Set<string>();
	for (const key of Object.keys(localStorage)) {
		for (const prefix of prefixes) {
			if (!key.startsWith(prefix)) continue;
			const suffix = key.slice(prefix.length).replace(/:remaining-batch-prompts$/, "");
			if (!suffix) ids.add("");
			else if (/^:[a-f0-9-]{36}$/i.test(suffix)) ids.add(suffix.slice(1));
		}
	}
	return [...ids];
}

// 明确放弃的草稿仍要核验已送出的请求，但不再让任何窗口接管它。
const checkingDiscarded = new Set<string>();
function recoverableSession(workspaceId: string, id: string, peerTarget: boolean) {
	const key = taskEditorPendingCreationStorageKey(workspaceId, id);
	try {
		const pending = readPendingTaskEditorCreationSubmission(key);
		if (pending?.editorDraftWasExplicitlyDiscarded) {
			if (!checkingDiscarded.has(key)) {
				checkingDiscarded.add(key);
				void confirmTaskEditorCreationCardPersistence(pending)
					.then(() => {
						clearConfirmedPendingTaskEditorCreationSubmission(key, pending.request.submissionId);
					})
					.catch(() => {
						/* 保留原记录，下次打开时继续核验。 */
					})
					.finally(() => checkingDiscarded.delete(key));
			}
			return false;
		}
		// 对端目标不水合本机请求，也不能把原本机表单当作空白对端窗。
		if (peerTarget) return !pending && !!localStorage.getItem(`${key}:remaining-batch-prompts`);
		return true;
	} catch {
		notifyError("无法读取未确认的创建记录，已保留原数据。请核对已有任务后再提交。");
		return false;
	}
}

const HostedTaskEditorEntry = hostNonModalFloatingForm(TaskEditorHostedSession, {
	formKind: TASK_EDITOR_FLOATING_FORM_KIND,
	resolveOpeningProps: (props, host) => {
		if (props.taskEditorMode === "edit") return [props];
		const sessions = host.getTaskCreationSessions?.() ?? [];
		const reusable = [...sessions].reverse().find((session) => !session.isSubmitting());
		if (reusable) return [{ ...props, taskCreationSession: reusable }];
		const source = props.editorSessionWorkspaceId ?? props.workspaceId;
		const peerTarget = !!props.workspaceId && looksLikePeerKanbanInstanceQualifiedWorkspaceId(props.workspaceId);
		const stored = source ? recoverCreationSessionIds(source) : [];
		const ids = stored.filter(
			(id) =>
				source &&
				!sessions.some((session) => session.id === id && session.workspaceId === source) &&
				recoverableSession(source, id, peerTarget),
		);
		// 预填与已发送的请求不共用表单，避免旧请求确认后连同新种子一起关闭。
		if (!ids.length || props.taskCreationDraftSeed)
			ids.push(sessions.length || stored.length ? createRandomUuidV4WithInsecureContextFallback() : "");
		return ids.map((id, index) => {
			const pending = !!source && !!localStorage.getItem(taskEditorPendingCreationStorageKey(source, id));
			return {
				...props,
				taskCreationSession: { id, workspaceId: source, isSubmitting: () => pending },
				taskCreationDraftSeed: index === ids.length - 1 ? props.taskCreationDraftSeed : null,
			};
		});
	},
	openingRequestIdentity: (props) => props.openingRequestIdentity,
	isOpen: (props) => props.open,
	instanceIdentity: (props) =>
		props.taskEditorMode === "edit"
			? JSON.stringify([
					props.editorSessionWorkspaceId ?? props.workspaceId,
					props.editingTaskId,
					props.editingTaskSnapshot?.createdAt,
				])
			: JSON.stringify([
					TASK_CREATION_FLOATING_FORM_INSTANCE_IDENTITY,
					props.taskCreationSession?.workspaceId,
					props.taskCreationSession?.id,
				]),
	ownership: (props) => ({
		taskCreationSession: props.taskCreationSession,
		workspaceId: props.editorSessionWorkspaceId ?? props.workspaceId,
		taskId: props.editingTaskId,
		taskIncarnationCreatedAtEpochMs: props.editingTaskSnapshot?.createdAt,
		taskTitleSnapshot: props.editingTaskSnapshot?.title,
	}),
	withClose: (props, close) => ({
		...props,
		onOpenChange: (open) => {
			if (!open) close();
		},
	}),
	onClosed: (props) => props.onOpenChange(false),
});

export function TaskEditorDialog(props: TaskEditorDialogProps) {
	const host = useNonModalFloatingFormWindowHost();
	return host ? <HostedTaskEditorEntry {...props} /> : <TaskEditorDialogForm {...props} />;
}
