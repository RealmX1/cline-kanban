import { isRuntimeAgentLaunchSupported } from "@runtime-agent-catalog";
import { getNativeChatTransport } from "@runtime-agent-session-transport-selection";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { DEFAULT_TASK_AGENT_PERMISSION_MODE } from "@runtime-task-agent-permission-mode";
import { doesTaskCardAllowEmptyPrompt } from "@runtime-task-state";
import { deriveTaskTitleFromPrompt, resolveTaskTitle } from "@runtime-task-title";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { useTaskCreationTargetLiveAvailability } from "@/components/task-creation-target-live-availability";
import {
	areTaskEditDraftFormValuesEqual,
	clearTaskEditDraft,
	isTaskEditDraftEqualToTask,
	readSavedTaskEditDraft,
	restoreStartupSettings,
	saveTaskEditDraft,
	startupFieldsBeforeEdit,
	type TaskEditDraft,
	type TaskEditDraftFormValues,
} from "@/hooks/task-edit-drafts";
import {
	buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor,
	type TaskEditorSubmittedTaskCardFieldValues,
} from "@/hooks/task-editor-changed-task-card-field-value-patch";
import {
	type TaskBranchLoad,
	useGitRepositoryInfoOfOtherProjectForTaskEditorDialog,
} from "@/hooks/use-git-repository-info-of-other-project-for-task-editor-dialog";
import { buildTaskBranchOptions, resolveDefaultTaskBranchRef } from "@/hooks/use-task-branch-options";
import {
	ensureRuntimeAllocatedTaskIdPrefetchPoolFilled,
	takeRuntimeAllocatedTaskIdsForNewWebUiTaskCards,
} from "@/runtime/runtime-allocated-task-id-prefetch-pool-for-new-web-ui-task-cards";
import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import { transferNeverStartedBacklogTaskToProjectInWorkspace } from "@/runtime/task-card-action-query";
import {
	hasWorkspaceTaskEditDraftServerSnapshotSupersededBrowserLocalStorageMirror,
	subscribeToTaskEditDraftStore,
} from "@/runtime/task-edit-draft-store";
import { getTaskNamingAvailability, requestAutomaticTaskNameBackfill } from "@/runtime/task-name-suggestion-query";
import type {
	RuntimeAgentId,
	RuntimeAgentSessionTransport,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskConversationMode,
	RuntimeTaskTerminalAgentModelOverrideSettings,
	RuntimeTaskWorktreeMode,
} from "@/runtime/types";
import {
	readEffectiveUserInterfacePreferenceValue,
	saveUserInterfacePreferencesSharedAcrossBrowserOrigins,
} from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";
import { addTaskToColumnWithResult, findCardSelection, updateTask, updateTaskTitle } from "@/state/board-state";
import {
	beginPersistingNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart,
	waitForAlreadyRequestedNewTaskCardRuntimePersistenceWithoutRetrying,
	waitForNewTaskCardPersistedByRuntimeBeforeAgentSessionStart,
} from "@/state/new-backlog-task-cards-awaiting-runtime-persistence-before-agent-session-start";
import {
	startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime,
	updateTaskCardFieldValuesThroughRuntime,
} from "@/state/task-card-action-commands-for-any-workspace";
import { taskMessageDraftSession } from "@/state/task-message-draft-session";
import { recordWebUiBoardMutationInitiatorForTaskCardsChangedBetweenBoards } from "@/state/web-ui-board-mutation-initiator-records-pending-until-successful-save-state";
import { toTelemetrySelectedAgentId, trackTaskCreated } from "@/telemetry/events";
import { resolveAgentTerminalGeometryForTaskSessionSpawn } from "@/terminal/agent-terminal-geometry-for-task-session-spawn";
import type { BoardCard, BoardColumnId, BoardData, TaskEditorSubmitOptions, TaskImage } from "@/types";
import { TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE } from "@/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";
import { useDebouncedEffect } from "@/utils/react-use";

// dd2db Y-EVENT-12：建卡只用 runtime 预分配的 id。池里不够时如实提示并阻止这次建卡（调用方返回 null / []，
// 建卡框与已填内容保持原样），绝不回退到本地随机 id——那会在保存时被 runtime 的全局 task id 登记簿拒绝。
function takeRuntimeAllocatedTaskIdsForNewTaskCardsOrExplainWhyTaskCreationIsBlocked(
	currentProjectId: string | null,
	requestedTaskCardCount: number,
): string[] | null {
	if (!currentProjectId) {
		showAppToast(
			{ intent: "warning", icon: "warning-sign", message: "Open a project before creating tasks.", timeout: 5000 },
			"task-creation-blocked-without-project",
		);
		return null;
	}
	const taken = takeRuntimeAllocatedTaskIdsForNewWebUiTaskCards(currentProjectId, requestedTaskCardCount);
	if (taken.status === "taken") {
		return taken.runtimeAllocatedTaskIds;
	}
	if (taken.status === "runtime_cannot_allocate_task_ids_because_relation_ledger_is_unavailable") {
		showAppToast(
			{
				intent: "danger",
				icon: "warning-sign",
				message:
					"The Kanban runtime cannot allocate task IDs right now (its relation ledger is unavailable), so new tasks cannot be saved.",
				timeout: 7000,
			},
			"task-creation-blocked-runtime-cannot-allocate-task-ids",
		);
		return null;
	}
	showAppToast(
		{
			intent: "warning",
			icon: "warning-sign",
			message:
				requestedTaskCardCount > 1
					? `Reserving ${requestedTaskCardCount} task IDs from the Kanban runtime — try creating again in a moment.`
					: "Reserving a task ID from the Kanban runtime — try creating again in a moment.",
			timeout: 5000,
		},
		"task-creation-blocked-awaiting-runtime-allocated-task-ids",
	);
	return null;
}

// 命令式读取（不在 React 渲染里），所以直接问外部 store 拿生效值：服务端优先、回落本地镜像。

export function readMostRecentlyUsedTaskCreateBaseRefForProject(projectId: string): string | null {
	return (
		readEffectiveUserInterfacePreferenceValue("mostRecentlyUsedTaskCreateBaseRefByProjectId")?.[projectId] ?? null
	);
}

/**
 * 记住「这个项目上次建卡用的是哪条 base ref」。
 *
 * 只在**建卡成功**后调用，不在下拉框 change 时调用：点开对话框翻了翻分支又放弃，不该改掉项目默认值。
 *
 * projectId 为空（首屏还没解析出当前项目）时**什么都不写**。退而求其次塞进一个 "global" 桶会让下一个
 * 打开的项目读到别人仓库的分支名——那比不记更糟，而且失效分支的回落会把这类污染掩盖掉。
 */
function writeMostRecentlyUsedTaskCreateBaseRefForProject(projectId: string | null, baseRef: string): void {
	const trimmedBaseRef = baseRef.trim();
	if (!projectId || !trimmedBaseRef) {
		return;
	}
	const currentBaseRefsByProjectId =
		readEffectiveUserInterfacePreferenceValue("mostRecentlyUsedTaskCreateBaseRefByProjectId") ?? {};
	if (currentBaseRefsByProjectId[projectId] === trimmedBaseRef) {
		return;
	}
	saveUserInterfacePreferencesSharedAcrossBrowserOrigins({
		mostRecentlyUsedTaskCreateBaseRefByProjectId: {
			...currentBaseRefsByProjectId,
			[projectId]: trimmedBaseRef,
		},
	});
}

interface TaskCreateTerminalAgentModelOverrideSettingsChangeOptions {
	rememberSelectionForFutureCreateTasks?: boolean;
}

type SetTaskCreateTerminalAgentModelOverrideSettings = (
	value:
		| RuntimeTaskTerminalAgentModelOverrideSettings
		| undefined
		| ((
				current: RuntimeTaskTerminalAgentModelOverrideSettings | undefined,
		  ) => RuntimeTaskTerminalAgentModelOverrideSettings | undefined),
	options?: TaskCreateTerminalAgentModelOverrideSettingsChangeOptions,
) => void;

interface UseTaskEditorInput {
	isTaskEditorOpeningRequestOnlyController?: boolean;
	board: BoardData;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	createTaskBranchOptions: Array<{ value: string; label: string }>;
	editTaskBranchOptions: Array<{ value: string; label: string }>;
	defaultTaskBranchRef: string;
	defaultCreateTaskBranchRef: string;
	currentProjectId: string | null;
	selectedAgentId: RuntimeAgentId | null;
	newTaskStartInPlanModeByDefault: boolean;
	isNewTaskStartInPlanModeDefaultLoaded: boolean;
	// 全局「omp 新任务默认通道」。建卡时随草稿一起下沉，由域层固化到卡上（只对可切换 agent 落值）。
	// 详情页的通道开关改的是**已存在的会话**，与本值无关。
	ompAgentSessionTransportForNewTasks: RuntimeAgentSessionTransport;
	newTaskAgentPermissionModeByDefault: RuntimeTaskAgentPermissionMode;
	queueTaskStartAfterEdit?: (taskId: string, expectedTaskIncarnationCreatedAtEpochMs?: number) => void;
	// Board Scope 往其他项目建卡后（不切项目）：由宿主提示「建到了哪个项目」。
	onTaskCardsCreatedInOtherProject?: (workspaceId: string, createdTaskCardCount: number) => void;
	// 「建卡、启动并打开」的目标在其他项目时，启动成功后跨项目打开它。
	openTaskInOtherProjectAfterStart?: (
		workspaceId: string,
		taskId: string,
		taskIncarnationCreatedAtEpochMs: number,
	) => void;
}

/** 这次把编辑表单铺成现在这样的那份「种子」：用的是哪份草稿（null = 任务本体），铺进去的是哪些值。 */
interface EditTaskFormSeed {
	savedDraftSavedAt: number | null;
	formValues: TaskEditDraftFormValues;
}

/**
 * 编辑草稿写盘的去抖窗口。草稿是崩溃恢复用的兜底副本，不需要与击键同频落盘；
 * 真正的提交路径不经过它（见 {@link TaskEditorSubmitOptions.promptOverride}）。
 */
const TASK_EDIT_DRAFT_PERSIST_DEBOUNCE_MS = 400;

async function showUnconfiguredTaskNamingNotice() {
	try {
		if ((await getTaskNamingAvailability()) === "unconfigured")
			showAppToast(
				{ intent: "warning", message: "自动起名尚未配置，已使用提示词开头作为任务名。" },
				"task-naming-provider-unconfigured",
			);
	} catch {
		// 暂时无法读取配置时保持建卡成功回执。
	}
}

async function backfillSuggestedTaskTitleWithRuntimeCompareAndSet(
	workspaceId: string,
	taskId: string,
	_prompt: string,
	_priorTitle: string,
	createdCard?: BoardCard,
): Promise<void> {
	if (!createdCard) return;
	try {
		const outcome = await waitForAlreadyRequestedNewTaskCardRuntimePersistenceWithoutRetrying({
			workspaceId,
			taskId,
		});
		if (outcome.ok) {
			void showUnconfiguredTaskNamingNotice();
			await requestAutomaticTaskNameBackfill(workspaceId, createdCard);
		}
	} catch {
		/* 保留推导名称，运行时持久创建记录继续接续。 */
	}
}

export interface UseTaskEditorResult {
	editingTaskSnapshot: BoardCard | null;
	taskEditorOpeningRequestIdentity: symbol;
	handleTaskEditorCreationCardPersisted: (workspaceId: string, card: BoardCard, suggestTitle: boolean) => void;
	isInlineTaskCreateOpen: boolean;
	taskEditorSessionWorkspaceId: string | null;
	taskEditorDefaultAgentId: RuntimeAgentId | null;
	newTaskName: string;
	newTaskSubtitle: string;
	newTaskDescription: string;
	newBacklogTaskStartReadinessConditionsText: string;
	setNewTaskSubtitle: Dispatch<SetStateAction<string>>;
	setNewTaskDescription: Dispatch<SetStateAction<string>>;
	setNewBacklogTaskStartReadinessConditionsText: Dispatch<SetStateAction<string>>;
	setNewTaskName: Dispatch<SetStateAction<string>>;
	newTaskPrompt: string;
	setNewTaskPrompt: Dispatch<SetStateAction<string>>;
	newTaskImages: TaskImage[];
	setNewTaskImages: Dispatch<SetStateAction<TaskImage[]>>;
	newTaskStartInPlanMode: boolean;
	setNewTaskStartInPlanMode: Dispatch<SetStateAction<boolean>>;
	newTaskCodexReasoningEffortOverride: string | undefined;
	setNewTaskCodexReasoningEffortOverride: Dispatch<SetStateAction<string | undefined>>;
	newTaskAgentPermissionMode: RuntimeTaskAgentPermissionMode;
	setNewTaskAgentPermissionMode: Dispatch<SetStateAction<RuntimeTaskAgentPermissionMode>>;
	newTaskUsesNativeChat: boolean | undefined;
	setNewTaskUsesNativeChat: Dispatch<SetStateAction<boolean | undefined>>;
	newTaskConversationMode: RuntimeTaskConversationMode;
	setNewTaskConversationMode: Dispatch<SetStateAction<RuntimeTaskConversationMode>>;
	isNewTaskStartInPlanModeDisabled: boolean;
	newTaskBranchRef: string;
	setNewTaskBranchRef: Dispatch<SetStateAction<string>>;
	newTaskWorktreeMode: RuntimeTaskWorktreeMode;
	setNewTaskWorktreeMode: Dispatch<SetStateAction<RuntimeTaskWorktreeMode>>;
	newTaskAgentId: RuntimeAgentId | undefined;
	setNewTaskAgentId: Dispatch<SetStateAction<RuntimeAgentId | undefined>>;
	newTaskTerminalAgentModelOverrideSettings: RuntimeTaskTerminalAgentModelOverrideSettings | undefined;
	setNewTaskTerminalAgentModelOverrideSettings: SetTaskCreateTerminalAgentModelOverrideSettings;
	newTaskAgentSessionInitialization: RuntimeTaskAgentSessionInitialization | undefined;
	setNewTaskAgentSessionInitialization: Dispatch<SetStateAction<RuntimeTaskAgentSessionInitialization | undefined>>;
	editingTaskId: string | null;
	editTaskName: string;
	editTaskSubtitle: string;
	editTaskDescription: string;
	editBacklogTaskStartReadinessConditionsText: string;
	setEditTaskSubtitle: Dispatch<SetStateAction<string>>;
	setEditTaskDescription: Dispatch<SetStateAction<string>>;
	setEditBacklogTaskStartReadinessConditionsText: Dispatch<SetStateAction<string>>;
	setEditTaskName: Dispatch<SetStateAction<string>>;
	editTaskPrompt: string;
	setEditTaskPrompt: Dispatch<SetStateAction<string>>;
	editTaskImages: TaskImage[];
	setEditTaskImages: Dispatch<SetStateAction<TaskImage[]>>;
	editTaskStartInPlanMode: boolean;
	setEditTaskStartInPlanMode: Dispatch<SetStateAction<boolean>>;
	editTaskCodexReasoningEffortOverride: string | undefined;
	setEditTaskCodexReasoningEffortOverride: Dispatch<SetStateAction<string | undefined>>;
	editTaskAgentPermissionMode: RuntimeTaskAgentPermissionMode;
	editTaskAgentPermissionModeExplicitlySelected: boolean;
	setEditTaskAgentPermissionMode: Dispatch<SetStateAction<RuntimeTaskAgentPermissionMode>>;
	editTaskConversationMode: RuntimeTaskConversationMode;
	setEditTaskConversationMode: Dispatch<SetStateAction<RuntimeTaskConversationMode>>;
	isEditTaskStartInPlanModeDisabled: boolean;
	editTaskBranchRef: string;
	setEditTaskBranchRef: Dispatch<SetStateAction<string>>;
	editTaskWorktreeMode: RuntimeTaskWorktreeMode;
	setEditTaskWorktreeMode: Dispatch<SetStateAction<RuntimeTaskWorktreeMode>>;
	editTaskAgentId: RuntimeAgentId | undefined;
	setEditTaskAgentId: Dispatch<SetStateAction<RuntimeAgentId | undefined>>;
	editTaskTerminalAgentModelOverrideSettings: RuntimeTaskTerminalAgentModelOverrideSettings | undefined;
	setEditTaskTerminalAgentModelOverrideSettings: Dispatch<
		SetStateAction<RuntimeTaskTerminalAgentModelOverrideSettings | undefined>
	>;
	editTaskAgentSessionInitialization: RuntimeTaskAgentSessionInitialization | undefined;
	setEditTaskAgentSessionInitialization: Dispatch<SetStateAction<RuntimeTaskAgentSessionInitialization | undefined>>;
	suspendedTaskEditorTitle: string | null;
	handleResumeSuspendedTaskEditor: () => void;
	handleOpenCreateTask: () => void;
	handleCancelCreateTask: () => void;
	// 值 = 铺表单用的那份草稿的 savedAt；null = 表单就是任务本体。
	editTaskFormSeededFromSavedDraftAt: number | null;
	handleRevertEditTaskFormToSavedTaskContent: () => void;
	handleAdoptPromotedTaskEditDraft: (promotedDraft: TaskEditDraft) => void;
	handleOpenEditTask: (task: BoardCard) => void;
	// All projects 面板里点其他项目的 backlog 行：原地编辑那个项目的卡（卡片快照由调用方从服务端读来）。
	handleOpenEditTaskCardInOtherProject: (workspaceId: string, task: BoardCard) => void;
	// 正在编辑的卡的物理项目；迁移确认后更新，编辑会话的草稿来源仍固定。
	editTaskWorkspaceId: string | null;
	editTaskTargetWorkspaceId: string | null;
	handleSelectEditTaskTargetProject: (workspaceId: string) => void;
	// 编辑对话框按用户选择的目标项目校验分支，独立于卡片当前物理归属。
	editTaskBranchOptionsForEditTarget: Array<{ value: string; label: string }>;
	// —— Board Scope 建卡（Task Creation Target Project）——
	// 建卡框作用的项目：Board Scope 里钉住的目标，否则当前项目。
	taskCreationTargetWorkspaceId: string | null;
	// 非 null = 目标是其他项目（卡不进本页 board；Create & Start 走下面三个 *InOtherProject 入口）。
	taskCreationTargetOtherProjectWorkspaceId: string | null;
	handleOpenCreateTaskInBoardScope: (defaultTargetWorkspaceId: string) => void;
	handleSelectTaskCreationTargetProject: (targetWorkspaceId: string) => void;
	createTaskBranchOptionsForCreationTarget: Array<{ value: string; label: string }>;
	creationTargetBranchLoad: TaskBranchLoad | null;
	resolvedDefaultCreateTaskBranchRefForCreationTarget: string;
	rememberedTaskCreateBaseRefForCreationTargetOtherProject: string | null;
	repositoryDefaultBranchRefOfCreationTargetOtherProject: string | null;
	handleCreateAndStartTaskInOtherProject: (options?: TaskEditorSubmitOptions) => string | null;
	handleCreateAndStartTasksInOtherProject: (prompts: string[], options?: TaskEditorSubmitOptions) => string[];
	handleCreateStartAndOpenTaskInOtherProject: (options?: TaskEditorSubmitOptions) => string | null;
	handleCancelEditTask: () => void;
	handleSaveEditedTask: (options?: TaskEditorSubmitOptions) => string | null;
	handleSaveAndStartEditedTask: (options?: TaskEditorSubmitOptions) => void;
	handleSaveTaskTitle: (taskId: string, title: string | undefined, taskSubtitle?: string) => void;
	handleCreateTask: (options?: TaskEditorSubmitOptions) => string | null;
	handleCreateTasks: (prompts: string[], options?: TaskEditorSubmitOptions) => string[];
	resetTaskEditorState: () => void;
}

export function useTaskEditor({
	isTaskEditorOpeningRequestOnlyController = false,
	board,
	setBoard,
	createTaskBranchOptions,
	editTaskBranchOptions,
	defaultTaskBranchRef,
	defaultCreateTaskBranchRef,
	currentProjectId,
	selectedAgentId,
	newTaskStartInPlanModeByDefault,
	isNewTaskStartInPlanModeDefaultLoaded,
	ompAgentSessionTransportForNewTasks,
	newTaskAgentPermissionModeByDefault,
	queueTaskStartAfterEdit,
	onTaskCardsCreatedInOtherProject,
	openTaskInOtherProjectAfterStart,
}: UseTaskEditorInput): UseTaskEditorResult {
	const [isInlineTaskCreateOpen, setIsInlineTaskCreateOpen] = useState(false);
	const [taskEditorSessionWorkspaceId, setTaskEditorSessionWorkspaceId] = useState<string | null>(null);
	const taskEditorSessionIdentityRef = useRef(Symbol("task-editor-session"));
	// 关闭也会使旧会话失效；只有显式打开才发布新请求，避免收尾渲染把关闭误判为重开。
	const [taskEditorOpeningRequestIdentity, setTaskEditorOpeningRequestIdentity] = useState(
		taskEditorSessionIdentityRef.current,
	);
	const [taskEditorDefaultAgentIdAtSessionOpen, setTaskEditorDefaultAgentIdAtSessionOpen] = useState(selectedAgentId);
	const captureTaskEditorSessionDefaultAgentId = useCallback(
		(workspaceId: string | null) => {
			const sessionIdentity = taskEditorSessionIdentityRef.current;
			setTaskEditorDefaultAgentIdAtSessionOpen(selectedAgentId);
			if (
				!workspaceId ||
				workspaceId === currentProjectId ||
				looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)
			)
				return;
			void fetchRuntimeConfig(workspaceId).then(
				(config) => {
					if (taskEditorSessionIdentityRef.current === sessionIdentity)
						setTaskEditorDefaultAgentIdAtSessionOpen(config.selectedAgentId);
				},
				() => {
					// 来源配置暂不可读时保留打开时已显示的默认，不改取后来的背景默认。
				},
			);
		},
		[currentProjectId, selectedAgentId],
	);
	const [newTaskCodexReasoningEffortOverride, setNewTaskCodexReasoningEffortOverride] = useState<string | undefined>();
	const [editTaskCodexReasoningEffortOverride, setEditTaskCodexReasoningEffortOverride] = useState<
		string | undefined
	>();
	const [newTaskName, setNewTaskName] = useState("");
	const [newTaskSubtitle, setNewTaskSubtitle] = useState("");
	const [newTaskDescription, setNewTaskDescription] = useState("");
	const [newBacklogTaskStartReadinessConditionsText, setNewBacklogTaskStartReadinessConditionsText] = useState("");
	const [newTaskPrompt, setNewTaskPrompt] = useState("");
	const [newTaskImages, setNewTaskImages] = useState<TaskImage[]>([]);
	const [newTaskStartInPlanMode, setNewTaskStartInPlanMode] = useState(newTaskStartInPlanModeByDefault);
	const [newTaskAgentPermissionMode, setNewTaskAgentPermissionMode] = useState<RuntimeTaskAgentPermissionMode>(
		newTaskAgentPermissionModeByDefault,
	);
	const [nativeChatSelected, setNewTaskUsesNativeChat] = useState<boolean>();
	const [newTaskConversationMode, setNewTaskConversationMode] = useState<RuntimeTaskConversationMode>("operational");
	const isNewTaskStartInPlanModeDisabled = false;
	const [newTaskBranchRef, setNewTaskBranchRef] = useState("");
	const [newTaskWorktreeMode, setNewTaskWorktreeMode] = useState<RuntimeTaskWorktreeMode>("branch");
	const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
	// 这次打开编辑对话框时，表单是不是被草稿铺过（值 = 那份草稿的 savedAt）。通知栏的文案与
	//「改回已保存内容」按钮都挂在它上面；null = 表单就是任务本体，通知栏那一条不出现。
	const [editTaskFormSeededFromSavedDraftAt, setEditTaskFormSeededFromSavedDraftAt] = useState<number | null>(null);
	const [editTaskName, setEditTaskName] = useState("");
	const [editTaskSubtitle, setEditTaskSubtitle] = useState("");
	const [editTaskDescription, setEditTaskDescription] = useState("");
	const [editBacklogTaskStartReadinessConditionsText, setEditBacklogTaskStartReadinessConditionsText] = useState("");
	const [editTaskPrompt, setEditTaskPrompt] = useState("");
	const [editTaskImages, setEditTaskImages] = useState<TaskImage[]>([]);
	const [editTaskStartInPlanMode, setEditTaskStartInPlanMode] = useState(false);
	const [editTaskAgentPermissionMode, setEditTaskAgentPermissionMode] = useState<RuntimeTaskAgentPermissionMode>(
		DEFAULT_TASK_AGENT_PERMISSION_MODE,
	);
	const [editTaskConversationMode, setEditTaskConversationMode] = useState<RuntimeTaskConversationMode>("operational");
	const isEditTaskStartInPlanModeDisabled = false;
	const [editTaskBranchRef, setEditTaskBranchRef] = useState("");
	const [editTaskWorktreeMode, setEditTaskWorktreeMode] = useState<RuntimeTaskWorktreeMode>("branch");

	const [newTaskAgentId, setNewTaskAgentId] = useState<RuntimeAgentId | undefined>(undefined);
	const [newTaskTerminalAgentModelOverrideSettings, setNewTaskTerminalAgentModelOverrideSettings] = useState<
		RuntimeTaskTerminalAgentModelOverrideSettings | undefined
	>(undefined);
	const [newTaskAgentSessionInitialization, setNewTaskAgentSessionInitialization] = useState<
		RuntimeTaskAgentSessionInitialization | undefined
	>(undefined);
	const [editTaskAgentId, setEditTaskAgentId] = useState<RuntimeAgentId | undefined>(undefined);
	const [editTaskTerminalAgentModelOverrideSettings, setEditTaskTerminalAgentModelOverrideSettings] = useState<
		RuntimeTaskTerminalAgentModelOverrideSettings | undefined
	>(undefined);
	const [editTaskAgentSessionInitialization, setEditTaskAgentSessionInitialization] = useState<
		RuntimeTaskAgentSessionInitialization | undefined
	>(undefined);

	const taskEditorDefaultAgentId =
		isInlineTaskCreateOpen || editingTaskId ? taskEditorDefaultAgentIdAtSessionOpen : selectedAgentId;
	const taskCreationDefaultAgentId = isInlineTaskCreateOpen ? taskEditorDefaultAgentIdAtSessionOpen : selectedAgentId;
	const liveTaskCreationTargetAvailability = useTaskCreationTargetLiveAvailability();

	const resolvedDefaultCreateTaskBranchRef = defaultCreateTaskBranchRef;

	// 正在编辑的卡属于哪个项目。null = 当前项目（卡在本页 board 里，保存带 overlay）；非 null = 其他项目（All projects
	// 面板里点 backlog 行原地编辑）：卡片快照在打开时从服务端读来，草稿按那个项目记，保存走同一个 taskCardAction 命令、
	// 不带 overlay（那个项目的 board 不在浏览器里）。ref 与 state 同步写：打开时紧接着就要按它查卡、铺表单。
	const [editingTaskCardInOtherProject, setEditingTaskCardInOtherProjectState] = useState<{
		workspaceId: string;
		taskCard: BoardCard;
	} | null>(null);
	const editingTaskCardInOtherProjectRef = useRef(editingTaskCardInOtherProject);
	const setEditingTaskCardInOtherProject = useCallback(
		(nextEditingTaskCardInOtherProject: { workspaceId: string; taskCard: BoardCard } | null) => {
			editingTaskCardInOtherProjectRef.current = nextEditingTaskCardInOtherProject;
			setEditingTaskCardInOtherProjectState(nextEditingTaskCardInOtherProject);
		},
		[],
	);
	const editTaskWorkspaceId = editingTaskCardInOtherProject?.workspaceId ?? currentProjectId;
	// 编辑来源固定到本次会话；选择目标只改变分支校验，保存成功后才改变卡的物理归属。
	const [selectedEditTaskTargetWorkspaceId, setSelectedEditTaskTargetWorkspaceId] = useState<string | null>(null);
	const editTaskTargetWorkspaceId = selectedEditTaskTargetWorkspaceId ?? editTaskWorkspaceId;
	const handleSelectEditTaskTargetProject = useCallback((workspaceId: string) => {
		setSelectedEditTaskTargetWorkspaceId(workspaceId);
	}, []);
	// 编辑其他项目的卡：分支列表与默认 base ref 按那个项目取（按项目读取 Git 信息）。
	const { gitRepositoryInfoOfOtherProject: gitRepositoryInfoOfOtherProjectBeingEdited } =
		useGitRepositoryInfoOfOtherProjectForTaskEditorDialog(
			editTaskTargetWorkspaceId !== currentProjectId ? editTaskTargetWorkspaceId : null,
		);
	const editTaskBranchOptionsForEditTarget = useMemo(() => {
		if (editTaskTargetWorkspaceId === currentProjectId) {
			return editTaskBranchOptions;
		}
		const otherProjectTaskBranchOptions = buildTaskBranchOptions(gitRepositoryInfoOfOtherProjectBeingEdited);
		// 分支列表还没读到（或读失败）时至少保留卡上现有的 base ref，免得下方的校验 effect 把它重置掉。
		const baseRefOnTaskCard =
			editTaskTargetWorkspaceId === editTaskWorkspaceId ? editingTaskCardInOtherProject?.taskCard.baseRef : null;
		return gitRepositoryInfoOfOtherProjectBeingEdited ||
			!baseRefOnTaskCard ||
			otherProjectTaskBranchOptions.some((option) => option.value === baseRefOnTaskCard)
			? otherProjectTaskBranchOptions
			: [{ value: baseRefOnTaskCard, label: baseRefOnTaskCard }, ...otherProjectTaskBranchOptions];
	}, [
		currentProjectId,
		editTaskBranchOptions,
		editTaskTargetWorkspaceId,
		editTaskWorkspaceId,
		editingTaskCardInOtherProject,
		gitRepositoryInfoOfOtherProjectBeingEdited,
	]);
	// 建卡路径的默认 base ref 恒按当前项目（Board Scope 往别的项目建卡另有 resolvedDefaultCreateTaskBranchRefForCreationTarget）。
	const resolvedDefaultTaskBranchRef = defaultTaskBranchRef;
	const resolvedDefaultEditTaskBranchRefForEditTarget =
		editTaskTargetWorkspaceId === currentProjectId
			? defaultTaskBranchRef
			: (gitRepositoryInfoOfOtherProjectBeingEdited?.defaultBranch ??
				(editTaskTargetWorkspaceId === editTaskWorkspaceId
					? editingTaskCardInOtherProject?.taskCard.baseRef
					: "") ??
				"");

	// Board Scope 建卡的目标项目（Task Creation Target Project，docs/context-board-scope-all-projects-and-single-project-scope.md）。null = 当前项目：
	// 单项目范围的唯一形态，建卡路径与改动前一致（乐观插入本页 board）。Board Scope 打开建卡框时由调用方显式给出目标并钉住，
	// 之后焦点 / 当前项目变化都不改它；目标是其他项目时卡不进本页 board，用那个项目的预分配 id 与同一个 persist 端点直接
	// 落到那个项目。分支选项、默认 base ref、记住的终端模型都跟着目标项目走。
	const [taskCreationTargetWorkspaceIdPinnedInBoardScope, setTaskCreationTargetWorkspaceIdPinnedInBoardScope] =
		useState<string | null>(null);
	const taskCreationTargetWorkspaceId = taskCreationTargetWorkspaceIdPinnedInBoardScope ?? currentProjectId;
	const taskCreationTargetOtherProjectWorkspaceId =
		taskCreationTargetWorkspaceIdPinnedInBoardScope !== null &&
		taskCreationTargetWorkspaceIdPinnedInBoardScope !== currentProjectId
			? taskCreationTargetWorkspaceIdPinnedInBoardScope
			: null;

	const updateNewTaskTerminalAgentModelOverrideSettings = useCallback(
		(
			nextSettings: SetStateAction<RuntimeTaskTerminalAgentModelOverrideSettings | undefined>,
			_options?: TaskCreateTerminalAgentModelOverrideSettingsChangeOptions,
		) => setNewTaskTerminalAgentModelOverrideSettings(nextSettings),
		[],
	);

	const {
		gitRepositoryInfoOfOtherProject: gitRepositoryInfoOfTaskCreationTargetOtherProject,
		branchLoad: creationTargetBranchLoad,
	} = useGitRepositoryInfoOfOtherProjectForTaskEditorDialog(
		isTaskEditorOpeningRequestOnlyController ? null : taskCreationTargetOtherProjectWorkspaceId,
	);
	const createTaskBranchOptionsForCreationTarget = useMemo(
		() =>
			taskCreationTargetOtherProjectWorkspaceId
				? buildTaskBranchOptions(gitRepositoryInfoOfTaskCreationTargetOtherProject)
				: createTaskBranchOptions,
		[
			createTaskBranchOptions,
			gitRepositoryInfoOfTaskCreationTargetOtherProject,
			taskCreationTargetOtherProjectWorkspaceId,
		],
	);
	const rememberedTaskCreateBaseRefForCreationTargetOtherProject = taskCreationTargetOtherProjectWorkspaceId
		? readMostRecentlyUsedTaskCreateBaseRefForProject(taskCreationTargetOtherProjectWorkspaceId)
		: null;
	const resolvedDefaultCreateTaskBranchRefForCreationTarget = taskCreationTargetOtherProjectWorkspaceId
		? creationTargetBranchLoad?.defaultUnknown
			? (createTaskBranchOptionsForCreationTarget.find(
					(option) => option.value === rememberedTaskCreateBaseRefForCreationTargetOtherProject,
				)?.value ?? "")
			: resolveDefaultTaskBranchRef(
					gitRepositoryInfoOfTaskCreationTargetOtherProject,
					createTaskBranchOptionsForCreationTarget,
					rememberedTaskCreateBaseRefForCreationTargetOtherProject,
				)
		: resolvedDefaultCreateTaskBranchRef;

	// 进入（或切换到）一个项目就先把建卡 id 池备上，让第一次建卡不必等 runtime 分配。
	useEffect(() => {
		if (currentProjectId) {
			ensureRuntimeAllocatedTaskIdPrefetchPoolFilled(currentProjectId);
		}
	}, [currentProjectId]);

	useEffect(() => {
		if (isInlineTaskCreateOpen) {
			return;
		}
		setNewTaskStartInPlanMode(newTaskStartInPlanModeByDefault);
		setNewTaskAgentPermissionMode(newTaskAgentPermissionModeByDefault);
		setNewTaskCodexReasoningEffortOverride(undefined);
	}, [isInlineTaskCreateOpen, newTaskAgentPermissionModeByDefault, newTaskStartInPlanModeByDefault]);

	useEffect(() => {
		if (createTaskBranchOptionsForCreationTarget.length === 0) return;
		const isCurrentValid = createTaskBranchOptionsForCreationTarget.some(
			(option) => option.value === newTaskBranchRef,
		);
		if (isCurrentValid) {
			return;
		}
		setNewTaskBranchRef(resolvedDefaultCreateTaskBranchRefForCreationTarget);
	}, [
		createTaskBranchOptionsForCreationTarget,
		newTaskBranchRef,
		resolvedDefaultCreateTaskBranchRefForCreationTarget,
	]);

	useEffect(() => {
		if (!isInlineTaskCreateOpen) {
			return;
		}
		if (!newTaskBranchRef) {
			setNewTaskBranchRef(resolvedDefaultCreateTaskBranchRefForCreationTarget);
		}
	}, [isInlineTaskCreateOpen, newTaskBranchRef, resolvedDefaultCreateTaskBranchRefForCreationTarget]);

	const isCreationTargetPeerInstance =
		taskCreationTargetWorkspaceId !== null &&
		looksLikePeerKanbanInstanceQualifiedWorkspaceId(taskCreationTargetWorkspaceId);
	const hasPeerDefaultAgentAvailabilityContext = liveTaskCreationTargetAvailability !== null;
	const rawPeerDefaultAgentIdForCreationTarget = isCreationTargetPeerInstance
		? (liveTaskCreationTargetAvailability?.get(taskCreationTargetWorkspaceId)?.owningPeerKanbanInstanceAgentSettings
				?.defaultAgentId ?? null)
		: null;
	const resolvedPeerDefaultAgentIdForCreationTarget =
		rawPeerDefaultAgentIdForCreationTarget && isRuntimeAgentLaunchSupported(rawPeerDefaultAgentIdForCreationTarget)
			? rawPeerDefaultAgentIdForCreationTarget
			: null;
	const resolvedDefaultAgentIdForCreationTarget = isCreationTargetPeerInstance
		? resolvedPeerDefaultAgentIdForCreationTarget
		: taskCreationDefaultAgentId;

	const selectedAgentIdForCreation = newTaskAgentId ?? resolvedDefaultAgentIdForCreationTarget ?? undefined;
	const selectedChatTransport = getNativeChatTransport(selectedAgentIdForCreation ?? null) ?? undefined;
	const mayUseNativeChat =
		!isCreationTargetPeerInstance && !!selectedChatTransport && !newTaskAgentSessionInitialization;
	const newTaskUsesNativeChat = mayUseNativeChat ? nativeChatSelected : undefined;
	const restoredTaskCreationDraftModelSettingsAwaitingFirstEffectRef = useRef(false);
	const previousTaskCreationTargetWorkspaceIdRef = useRef(taskCreationTargetWorkspaceId);
	useEffect(() => {
		const previousTargetWorkspaceId = previousTaskCreationTargetWorkspaceIdRef.current;
		previousTaskCreationTargetWorkspaceIdRef.current = taskCreationTargetWorkspaceId;
		if (!isInlineTaskCreateOpen) return;
		if (restoredTaskCreationDraftModelSettingsAwaitingFirstEffectRef.current) {
			restoredTaskCreationDraftModelSettingsAwaitingFirstEffectRef.current = false;
			return;
		}
		// 未挂载 TaskCreationTargetLiveAvailabilityProvider（如非宿主降级路径或独立单测）时无从得知对端默认 Agent：
		// 同一远端目标上保留已有「跟随对端默认 + 模型覆盖」状态，避免静默清空；切到新的远端目标时仍清掉上一个目标的模型覆盖。
		if (isCreationTargetPeerInstance && newTaskAgentId === undefined && !hasPeerDefaultAgentAvailabilityContext) {
			if (previousTargetWorkspaceId !== taskCreationTargetWorkspaceId) {
				setNewTaskTerminalAgentModelOverrideSettings(undefined);
			}
			return;
		}
		const effectiveAgentId = newTaskAgentId ?? resolvedDefaultAgentIdForCreationTarget;
		setNewTaskTerminalAgentModelOverrideSettings((currentSettings) =>
			currentSettings?.agentId === effectiveAgentId ? currentSettings : undefined,
		);
	}, [
		hasPeerDefaultAgentAvailabilityContext,
		isCreationTargetPeerInstance,
		isInlineTaskCreateOpen,
		taskCreationTargetWorkspaceId,
		newTaskAgentId,
		resolvedDefaultAgentIdForCreationTarget,
	]);

	useEffect(() => {
		if (!isNewTaskStartInPlanModeDisabled || !newTaskStartInPlanMode) {
			return;
		}
		setNewTaskStartInPlanMode(false);
	}, [isNewTaskStartInPlanModeDisabled, newTaskStartInPlanMode, setNewTaskStartInPlanMode]);

	useEffect(() => {
		if (!isEditTaskStartInPlanModeDisabled || !editTaskStartInPlanMode) {
			return;
		}
		setEditTaskStartInPlanMode(false);
	}, [editTaskStartInPlanMode, isEditTaskStartInPlanModeDisabled]);

	useEffect(() => {
		if (!editingTaskId) {
			return;
		}
		if (editTaskBranchOptionsForEditTarget.length === 0) return;
		if (
			editTaskTargetWorkspaceId === editTaskWorkspaceId &&
			editingTaskCardInOtherProject?.taskCard.baseRef === editTaskBranchRef
		)
			return;
		const isCurrentValid = editTaskBranchOptionsForEditTarget.some((option) => option.value === editTaskBranchRef);
		if (isCurrentValid) {
			return;
		}
		setEditTaskBranchRef(resolvedDefaultEditTaskBranchRefForEditTarget);
	}, [
		editTaskBranchOptionsForEditTarget,
		editTaskBranchRef,
		editTaskTargetWorkspaceId,
		editTaskWorkspaceId,
		editingTaskCardInOtherProject,
		editingTaskId,
		resolvedDefaultEditTaskBranchRefForEditTarget,
	]);

	// 表单此刻的值，与「这次是用什么铺上去的」。两者都得能在渲染循环之外被读到：重铺的判据挂在草稿
	// store 的订阅回调上，而那是 React 之外的调用；进依赖数组则会让订阅随每一次击键重挂一遍。
	const [editTaskAgentPermissionModeExplicitlySelected, setEditTaskAgentPermissionModeExplicitlySelected] =
		useState(false);
	const editTaskFormValues: TaskEditDraftFormValues = {
		taskTitleOverride: editTaskName,
		taskSubtitle: editTaskSubtitle,
		taskDescription: editTaskDescription,
		backlogTaskStartReadinessConditionsText: editBacklogTaskStartReadinessConditionsText,
		prompt: editTaskPrompt,
		images: editTaskImages,
		startInPlanMode: editTaskStartInPlanMode,
		taskConversationMode: editTaskConversationMode,
		taskAgentPermissionMode: editTaskAgentPermissionMode,
		taskAgentPermissionModeExplicitlySelected: editTaskAgentPermissionModeExplicitlySelected,
		codexReasoningEffortOverride: editTaskCodexReasoningEffortOverride,
		branchRef: editTaskBranchRef,
		worktreeMode: editTaskWorktreeMode,
		agentId: editTaskAgentId,
		terminalAgentModelOverrideSettings: editTaskTerminalAgentModelOverrideSettings,
		taskAgentSessionInitialization: editTaskAgentSessionInitialization,
	};
	const editTaskFormValuesRef = useRef(editTaskFormValues);
	editTaskFormValuesRef.current = editTaskFormValues;
	const editTaskFormSeedRef = useRef<EditTaskFormSeed | null>(null);
	// 铺表单那一刻的卡片本体：保存时只发与它不同的字段（见 task-editor-changed-task-card-field-value-patch.ts）。
	const editTaskCardTheFormWasSeededFromRef = useRef<BoardCard | null>(null);

	const setEditTaskAgentPermissionModeFromUser = useCallback(
		(value: SetStateAction<RuntimeTaskAgentPermissionMode>) => {
			setEditTaskAgentPermissionModeExplicitlySelected(true);
			setEditTaskAgentPermissionMode(value);
		},
		[],
	);

	// `board` 只在这里被当作只读查表用（拿到被编辑卡片以做「草稿是否等于任务本体」的比较）。
	// 放进 deps 会让本 effect 随每一次看板刷新（含 150ms 一拍的 session 广播）重跑一遍，
	// 而它做的是 localStorage 写盘。改走 ref：读到的永远是最新 board，但不参与依赖触发。
	const currentProjectIdRef = useRef(currentProjectId);
	currentProjectIdRef.current = currentProjectId;
	const boardRef = useRef(board);
	boardRef.current = board;

	// 保存、迁移与后续关系/启动共用一次编辑会话。广播可能先于响应，保留快照直到调用方确认整个提交成功。
	const preservedTaskEditorSubmissionRef = useRef<{
		sessionIdentity: symbol;
		workspaceId: string;
		taskCard: BoardCard;
	} | null>(null);

	// 被编辑的卡与它所在的列：当前项目查本页 board；其他项目用打开时读来的快照（只有 backlog 卡能打开编辑器）。
	const findEditingTaskCardWithBoardColumn = useCallback(
		(taskId: string): { card: BoardCard; columnId: BoardColumnId } | null => {
			const taskCardInOtherProject = editingTaskCardInOtherProjectRef.current;
			if (taskCardInOtherProject && taskCardInOtherProject.workspaceId !== currentProjectIdRef.current) {
				return taskCardInOtherProject.taskCard.id === taskId
					? { card: taskCardInOtherProject.taskCard, columnId: "backlog" }
					: null;
			}
			const selection = findCardSelection(boardRef.current, taskId);
			if (selection) return { card: selection.card, columnId: selection.column.id };
			const preservedSubmission = preservedTaskEditorSubmissionRef.current;
			return preservedSubmission?.sessionIdentity === taskEditorSessionIdentityRef.current &&
				preservedSubmission.workspaceId === currentProjectIdRef.current &&
				preservedSubmission.taskCard.id === taskId
				? { card: preservedSubmission.taskCard, columnId: "backlog" }
				: null;
		},
		[],
	);

	// 被编辑的卡离开 backlog（或已不存在）就关编辑器、清它的草稿。必须按编辑目标判定：其他项目的卡不在本页 board 里，
	// 拿本页 board 查会让编辑框一打开就被关掉，还会按当前项目清掉同号卡的草稿。所以查卡走 findEditingTaskCardWithBoardColumn
	//（其他项目用打开时的快照、列视为 backlog），清草稿按 editTaskWorkspaceId。它读的是 boardRef，`board` 留在依赖里
	// 只为让看板刷新时重新判定。本 effect 必须写在 findEditingTaskCardWithBoardColumn 声明之后：依赖数组在渲染时求值，
	// 写在前面会撞 const 暂时性死区。
	useEffect(() => {
		if (isTaskEditorOpeningRequestOnlyController || !editingTaskId) {
			return;
		}
		const preservedSubmission = preservedTaskEditorSubmissionRef.current;
		if (
			preservedSubmission?.sessionIdentity === taskEditorSessionIdentityRef.current &&
			preservedSubmission.taskCard.id === editingTaskId
		)
			return;
		const selection = findEditingTaskCardWithBoardColumn(editingTaskId);
		if (!selection || selection.columnId !== "backlog") {
			setEditingTaskId(null);
			setEditingTaskCardInOtherProject(null);

			setEditTaskPrompt("");
			setEditTaskStartInPlanMode(false);
			setEditTaskAgentPermissionMode(DEFAULT_TASK_AGENT_PERMISSION_MODE);
			setEditTaskCodexReasoningEffortOverride(undefined);
			setEditTaskConversationMode("operational");
			setEditTaskImages([]);
			setEditTaskBranchRef("");
			setEditTaskWorktreeMode("branch");
			setEditTaskAgentId(undefined);
			setEditTaskAgentSessionInitialization(undefined);
			clearTaskEditDraft(editTaskWorkspaceId, editingTaskId);
		}
	}, [
		isTaskEditorOpeningRequestOnlyController,
		board,
		editTaskWorkspaceId,
		editingTaskId,
		findEditingTaskCardWithBoardColumn,
		setEditingTaskCardInOtherProject,
	]);

	// 去抖写盘：草稿只是崩溃恢复用的兜底副本，不需要与每一次击键同频落盘。
	// 注意这是整条链路上**唯一**一处去抖——`TaskEditorDialog` 的上抛是事件驱动
	// （失焦 / 关闭 / 提交 / 长时间停顿），不是第二层去抖，因此不存在「两级去抖串联导致
	// 同步 flush 读到过期 state」的问题；提交路径另有 `promptOverride` 显式交接。
	useDebouncedEffect(
		() => {
			if (isTaskEditorOpeningRequestOnlyController || !editingTaskId) {
				return;
			}
			const selection = findEditingTaskCardWithBoardColumn(editingTaskId);
			if (!selection || selection.columnId !== "backlog") {
				return;
			}
			const draft = {
				taskId: editingTaskId,
				taskTitleOverride: editTaskName,
				taskSubtitle: editTaskSubtitle,
				taskDescription: editTaskDescription,
				backlogTaskStartReadinessConditionsText: editBacklogTaskStartReadinessConditionsText,
				prompt: editTaskPrompt,
				// 图片可能是几 MB 的 dataURL，深拷贝要等到确定「真的要写盘」之后再做。
				images: editTaskImages,
				startInPlanMode: editTaskStartInPlanMode,
				taskAgentPermissionMode: editTaskAgentPermissionMode,
				taskAgentPermissionModeExplicitlySelected: editTaskAgentPermissionModeExplicitlySelected,
				codexReasoningEffortOverride: editTaskCodexReasoningEffortOverride,
				taskConversationMode: editTaskConversationMode,
				branchRef: editTaskBranchRef || resolvedDefaultEditTaskBranchRefForEditTarget,
				worktreeMode: editTaskWorktreeMode,
				agentId: editTaskAgentId,
				terminalAgentModelOverrideSettings: editTaskTerminalAgentModelOverrideSettings,
				taskAgentSessionInitialization: editTaskAgentSessionInitialization,
			};
			if (!preservedTaskEditorSubmissionRef.current && isTaskEditDraftEqualToTask(draft, selection.card)) {
				clearTaskEditDraft(editTaskWorkspaceId, editingTaskId);
				return;
			}
			saveTaskEditDraft(
				editTaskWorkspaceId,
				{
					...draft,
					images: draft.images.map((image) => ({ ...image })),
					savedAt: Date.now(),
				},
				editTaskCardTheFormWasSeededFromRef.current,
			);
		},
		TASK_EDIT_DRAFT_PERSIST_DEBOUNCE_MS,
		[
			isTaskEditorOpeningRequestOnlyController,
			editTaskWorkspaceId,
			findEditingTaskCardWithBoardColumn,
			editTaskAgentId,
			editTaskCodexReasoningEffortOverride,
			editTaskAgentPermissionMode,
			editTaskAgentPermissionModeExplicitlySelected,
			editTaskConversationMode,
			editTaskBranchRef,
			editTaskTerminalAgentModelOverrideSettings,
			editTaskAgentSessionInitialization,
			editTaskImages,
			editTaskName,
			editTaskSubtitle,
			editTaskDescription,
			editBacklogTaskStartReadinessConditionsText,
			editTaskPrompt,
			editTaskStartInPlanMode,
			editTaskWorktreeMode,
			editingTaskId,
			resolvedDefaultEditTaskBranchRefForEditTarget,
		],
	);

	const [suspendedTaskEditorSeed, setSuspendedTaskEditorSeed] = useState<
		| { kind: "edit"; workspaceId: string; taskCard: BoardCard }
		| {
				kind: "create";
				workspaceId: string | null;
				sessionWorkspaceId: string | null;
				defaultAgentId: RuntimeAgentId | null;
				nativeChatPreference?: boolean;
				formValues: TaskEditDraftFormValues;
		  }
		| null
	>(null);

	const suspendCurrentTaskEditDraft = useCallback(
		(preserveCreationDraft = true) => {
			if (isTaskEditorOpeningRequestOnlyController) return;
			if (!editingTaskId && preserveCreationDraft && isInlineTaskCreateOpen)
				setSuspendedTaskEditorSeed({
					kind: "create",
					workspaceId: taskCreationTargetWorkspaceId,
					sessionWorkspaceId: taskEditorSessionWorkspaceId,
					defaultAgentId: taskEditorDefaultAgentIdAtSessionOpen,
					nativeChatPreference: newTaskUsesNativeChat,
					formValues: {
						taskTitleOverride: newTaskName,
						taskSubtitle: newTaskSubtitle,
						taskDescription: newTaskDescription,
						backlogTaskStartReadinessConditionsText: newBacklogTaskStartReadinessConditionsText,
						prompt: newTaskPrompt,
						images: newTaskImages.map((image) => ({ ...image })),
						startInPlanMode: newTaskStartInPlanMode,
						taskAgentPermissionMode: newTaskAgentPermissionMode,
						codexReasoningEffortOverride: newTaskCodexReasoningEffortOverride,
						taskConversationMode: newTaskConversationMode,
						branchRef: newTaskBranchRef,
						worktreeMode: newTaskWorktreeMode,
						agentId: newTaskUsesNativeChat ? selectedAgentIdForCreation : newTaskAgentId,
						initialSessionTransport: newTaskUsesNativeChat ? selectedChatTransport : undefined,
						terminalAgentModelOverrideSettings: newTaskTerminalAgentModelOverrideSettings,
						taskAgentSessionInitialization: newTaskAgentSessionInitialization,
					},
				});
			if (!editingTaskId || !editTaskWorkspaceId) return;
			const snapshot = editTaskCardTheFormWasSeededFromRef.current;
			if (snapshot)
				setSuspendedTaskEditorSeed({
					kind: "edit",
					workspaceId: editTaskWorkspaceId,
					taskCard: { ...snapshot, title: editTaskName || snapshot.title },
				});
			saveTaskEditDraft(
				editTaskWorkspaceId,
				{
					...editTaskFormValuesRef.current,
					taskId: editingTaskId,
					savedAt: Date.now(),
				},
				editTaskCardTheFormWasSeededFromRef.current,
			);
		},
		[
			isTaskEditorOpeningRequestOnlyController,
			editingTaskId,
			editTaskWorkspaceId,
			editTaskName,
			editTaskSubtitle,
			editTaskDescription,
			editBacklogTaskStartReadinessConditionsText,
			isInlineTaskCreateOpen,
			taskCreationTargetWorkspaceId,
			taskEditorSessionWorkspaceId,
			taskEditorDefaultAgentIdAtSessionOpen,
			newTaskName,
			newTaskSubtitle,
			newTaskDescription,
			newBacklogTaskStartReadinessConditionsText,
			newTaskPrompt,
			newTaskImages,
			newTaskStartInPlanMode,
			newTaskCodexReasoningEffortOverride,
			newTaskAgentPermissionMode,
			newTaskUsesNativeChat,
			newTaskConversationMode,
			newTaskBranchRef,
			newTaskWorktreeMode,
			newTaskAgentId,
			selectedAgentIdForCreation,
			selectedChatTransport,
			newTaskTerminalAgentModelOverrideSettings,
			newTaskAgentSessionInitialization,
		],
	);

	const handleOpenCreateTask = useCallback(() => {
		suspendCurrentTaskEditDraft(false);
		if (!isNewTaskStartInPlanModeDefaultLoaded) {
			return;
		}
		if (currentProjectId) {
			// 之前的分配若因 runtime 暂时不在而失败，打开建卡框时再补一次，填完内容时 id 通常已就绪。
			ensureRuntimeAllocatedTaskIdPrefetchPoolFilled(currentProjectId);
		}
		taskEditorSessionIdentityRef.current = Symbol("create-task-editor-session");
		setTaskEditorOpeningRequestIdentity(taskEditorSessionIdentityRef.current);
		captureTaskEditorSessionDefaultAgentId(currentProjectId);
		preservedTaskEditorSubmissionRef.current = null;
		setTaskEditorSessionWorkspaceId(currentProjectId);
		setEditingTaskId(null);
		setEditTaskPrompt("");
		setEditTaskImages([]);

		if (newTaskPrompt.trim() || newTaskImages.length) {
			setIsInlineTaskCreateOpen(true);
			return;
		}
		setNewTaskAgentId(undefined);
		setNewTaskTerminalAgentModelOverrideSettings(undefined);
		setNewTaskAgentSessionInitialization(undefined);
		setNewTaskStartInPlanMode(newTaskStartInPlanModeByDefault);
		setNewTaskAgentPermissionMode(newTaskAgentPermissionModeByDefault);
		setNewTaskCodexReasoningEffortOverride(undefined);
		setNewTaskBranchRef(resolvedDefaultCreateTaskBranchRef);
		setTaskCreationTargetWorkspaceIdPinnedInBoardScope(currentProjectId);
		setIsInlineTaskCreateOpen(true);
	}, [
		captureTaskEditorSessionDefaultAgentId,
		suspendCurrentTaskEditDraft,
		newTaskPrompt,
		newTaskImages.length,
		currentProjectId,
		isNewTaskStartInPlanModeDefaultLoaded,
		newTaskAgentPermissionModeByDefault,
		newTaskStartInPlanModeByDefault,
		resolvedDefaultCreateTaskBranchRef,
		selectedAgentId,
	]);

	// 钉住建卡目标，并把只对某个项目成立的字段换成目标项目的：base ref（目标项目上次所用，没有就等分支列表到了由
	// 上方校验 effect 补默认）、记住的终端模型、「从已有会话起步」（会话列表按项目）。
	const pinTaskCreationTargetProject = useCallback(
		(targetWorkspaceId: string) => {
			setTaskCreationTargetWorkspaceIdPinnedInBoardScope(targetWorkspaceId);
			ensureRuntimeAllocatedTaskIdPrefetchPoolFilled(targetWorkspaceId);
			setNewTaskBranchRef(
				targetWorkspaceId === currentProjectId
					? resolvedDefaultCreateTaskBranchRef
					: (readMostRecentlyUsedTaskCreateBaseRefForProject(targetWorkspaceId) ?? ""),
			);
		},
		[currentProjectId, resolvedDefaultCreateTaskBranchRef, selectedAgentId],
	);

	// Board Scope 的建卡入口（热键 c、跨项目面板与 All projects 首页的 Create task）：对话框带目标项目字段，
	// 默认目标由调用方按入口上下文给出。
	const handleOpenCreateTaskInBoardScope = useCallback(
		(defaultTargetWorkspaceId: string) => {
			if (!isNewTaskStartInPlanModeDefaultLoaded) {
				return;
			}
			handleOpenCreateTask();
			setTaskEditorSessionWorkspaceId(defaultTargetWorkspaceId);
			captureTaskEditorSessionDefaultAgentId(defaultTargetWorkspaceId);
			pinTaskCreationTargetProject(defaultTargetWorkspaceId);
		},
		[
			captureTaskEditorSessionDefaultAgentId,
			handleOpenCreateTask,
			isNewTaskStartInPlanModeDefaultLoaded,
			pinTaskCreationTargetProject,
		],
	);

	const handleCancelCreateTask = useCallback(() => {
		taskEditorSessionIdentityRef.current = Symbol("closed-task-editor-session");
		preservedTaskEditorSubmissionRef.current = null;
		setNewTaskName("");
		setNewTaskSubtitle("");
		setNewTaskDescription("");
		setNewBacklogTaskStartReadinessConditionsText("");
		setTaskCreationTargetWorkspaceIdPinnedInBoardScope(null);
		setIsInlineTaskCreateOpen(false);

		setNewTaskPrompt("");
		setNewTaskImages([]);
		setNewTaskStartInPlanMode(newTaskStartInPlanModeByDefault);
		setNewTaskAgentPermissionMode(newTaskAgentPermissionModeByDefault);
		setNewTaskCodexReasoningEffortOverride(undefined);
		setNewTaskUsesNativeChat(undefined);
		setNewTaskConversationMode("operational");
		setNewTaskBranchRef(resolvedDefaultCreateTaskBranchRef);
		setNewTaskWorktreeMode("branch");
		setNewTaskAgentId(undefined);
		setNewTaskTerminalAgentModelOverrideSettings(undefined);
		setNewTaskAgentSessionInitialization(undefined);
	}, [newTaskAgentPermissionModeByDefault, newTaskStartInPlanModeByDefault, resolvedDefaultCreateTaskBranchRef]);

	// 把编辑表单铺成「任务本体 + 可选的草稿覆盖」。打开对话框与通知栏的「改回任务已保存的内容」共用
	// 这一段：两处各写一份的话，将来给任务多加一个字段就只会在其中一处被想起，而漏掉的那处会让用户点完
	// 「改回已保存内容」之后某个字段仍旧停在草稿里的值——一个没人会去核对的静默错位。
	const resolveEditTaskFormValuesFromTask = useCallback(
		(task: BoardCard, savedDraft: TaskEditDraft | null): TaskEditDraftFormValues => ({
			taskTitleOverride: savedDraft?.taskTitleOverride ?? task.title,
			taskSubtitle: savedDraft ? (savedDraft.taskSubtitle ?? task.taskSubtitle) : task.taskSubtitle,
			taskDescription: savedDraft ? (savedDraft.taskDescription ?? task.taskDescription) : task.taskDescription,
			backlogTaskStartReadinessConditionsText: savedDraft
				? (savedDraft.backlogTaskStartReadinessConditionsText ?? task.backlogTaskStartReadinessConditionsText)
				: task.backlogTaskStartReadinessConditionsText,
			prompt: savedDraft?.prompt ?? task.prompt.trim(),
			images: savedDraft
				? savedDraft.images.map((image) => ({ ...image }))
				: task.images
					? task.images.map((image) => ({ ...image }))
					: [],
			startInPlanMode: savedDraft?.startInPlanMode ?? task.startInPlanMode,
			...restoreStartupSettings(task, savedDraft, newTaskAgentPermissionModeByDefault),
			taskConversationMode: savedDraft?.taskConversationMode ?? task.taskConversationMode ?? "operational",
			branchRef: savedDraft?.branchRef ?? (task.baseRef || resolvedDefaultEditTaskBranchRefForEditTarget),
			worktreeMode: savedDraft?.worktreeMode ?? task.worktreeMode ?? "branch",
		}),
		[newTaskAgentPermissionModeByDefault, resolvedDefaultEditTaskBranchRefForEditTarget],
	);

	const applyEditTaskFormValuesFromTask = useCallback(
		(task: BoardCard, savedDraft: TaskEditDraft | null) => {
			const formValues = resolveEditTaskFormValuesFromTask(task, savedDraft);
			// 记下这一铺用的是什么：迟到的服务端快照只有在表单仍与它逐字相等（＝用户还没动过）时才可以重铺。
			editTaskFormSeedRef.current = { savedDraftSavedAt: savedDraft?.savedAt ?? null, formValues };
			editTaskCardTheFormWasSeededFromRef.current = task;
			setEditTaskAgentPermissionModeExplicitlySelected(
				formValues.taskAgentPermissionModeExplicitlySelected === true,
			);
			setEditTaskName(formValues.taskTitleOverride ?? task.title);
			setEditTaskSubtitle(formValues.taskSubtitle ?? "");
			setEditTaskDescription(formValues.taskDescription ?? "");
			setEditBacklogTaskStartReadinessConditionsText(formValues.backlogTaskStartReadinessConditionsText ?? "");
			setEditTaskPrompt(formValues.prompt);
			setEditTaskImages(formValues.images);
			setEditTaskStartInPlanMode(formValues.startInPlanMode);
			setEditTaskCodexReasoningEffortOverride(formValues.codexReasoningEffortOverride);
			setEditTaskAgentPermissionMode(formValues.taskAgentPermissionMode ?? newTaskAgentPermissionModeByDefault);
			setEditTaskConversationMode(formValues.taskConversationMode ?? "operational");
			setEditTaskBranchRef(formValues.branchRef);
			setEditTaskWorktreeMode(formValues.worktreeMode ?? "branch");
			setEditTaskAgentId(formValues.agentId);
			setEditTaskTerminalAgentModelOverrideSettings(formValues.terminalAgentModelOverrideSettings);
			setEditTaskAgentSessionInitialization(formValues.taskAgentSessionInitialization);
		},
		[newTaskAgentPermissionModeByDefault, resolveEditTaskFormValuesFromTask],
	);

	/**
	 * 打开编辑对话框时表单是**同步**铺的（见 handleOpenEditTask：慢一帧就会先闪一个空表单）。那一刻服务端
	 * 草稿快照往往还没到，铺上去的是本地镜像里那份——它可能已经在服务端合并里落败、或者服务端上根本另有
	 * 一份更新的。快照到达后必须重铺一次：不重铺的话，上面那条去抖自动保存会把落败内容当成用户此刻的意图
	 * 写回「当前草稿」，而 `save_task_edit_draft` 是直接覆盖、**不**产生落败副本——胜出那份就此静默消失，
	 * 正是「草稿绝不静默丢」要防的事。表单铺的是任务本体、服务端其实有草稿时更糟：去抖那一拍会判定
	 * 「表单等于任务本体」并发出 clear，把服务端那份直接删掉。
	 *
	 * 两条闸门：只在用户还没动过表单时重铺（他敲下的字永远优先），且每次打开最多重铺一次——无上限地
	 * 跟随服务端快照会与自己的去抖保存互相触发，转成一个每 400ms 保存一次的死循环。
	 */
	const isEditTaskFormAwaitingServerDraftSnapshotRebaseRef = useRef(false);

	useEffect(() => {
		if (!editTaskWorkspaceId || !editingTaskId) {
			return;
		}
		const rebaseEditTaskFormOnServerDraftSnapshot = (): void => {
			if (!isEditTaskFormAwaitingServerDraftSnapshotRebaseRef.current) {
				return;
			}
			if (!hasWorkspaceTaskEditDraftServerSnapshotSupersededBrowserLocalStorageMirror(editTaskWorkspaceId)) {
				return;
			}
			isEditTaskFormAwaitingServerDraftSnapshotRebaseRef.current = false;
			const seed = editTaskFormSeedRef.current;
			const selection = findEditingTaskCardWithBoardColumn(editingTaskId);
			if (!seed || !selection) {
				return;
			}
			const authoritativeDraft = readSavedTaskEditDraft(editTaskWorkspaceId, editingTaskId);
			if ((authoritativeDraft?.savedAt ?? null) === seed.savedDraftSavedAt) {
				return;
			}
			if (!areTaskEditDraftFormValuesEqual(editTaskFormValuesRef.current, seed.formValues)) {
				return;
			}
			setEditTaskFormSeededFromSavedDraftAt(authoritativeDraft?.savedAt ?? null);
			applyEditTaskFormValuesFromTask(selection.card, authoritativeDraft);
		};
		// 快照可能在这条 effect 挂上之前就到了，所以先自查一次，再挂订阅等后到的那一份。
		rebaseEditTaskFormOnServerDraftSnapshot();
		return subscribeToTaskEditDraftStore(rebaseEditTaskFormOnServerDraftSnapshot);
	}, [applyEditTaskFormValuesFromTask, editTaskWorkspaceId, editingTaskId, findEditingTaskCardWithBoardColumn]);

	// 当前项目与其他项目共用的那一段：按卡所在项目读草稿、铺表单。
	const openEditTaskFormForTaskCardInWorkspace = useCallback(
		(workspaceId: string | null, task: BoardCard) => {
			taskEditorSessionIdentityRef.current = Symbol("edit-task-editor-session");
			setTaskEditorOpeningRequestIdentity(taskEditorSessionIdentityRef.current);
			if (isTaskEditorOpeningRequestOnlyController)
				setTaskEditorDefaultAgentIdAtSessionOpen(workspaceId === currentProjectId ? selectedAgentId : null);
			else captureTaskEditorSessionDefaultAgentId(workspaceId);
			preservedTaskEditorSubmissionRef.current = null;
			setTaskEditorSessionWorkspaceId(workspaceId);
			setSelectedEditTaskTargetWorkspaceId(workspaceId);
			setIsInlineTaskCreateOpen(false);

			setNewTaskName("");
			setNewTaskSubtitle("");
			setNewTaskDescription("");
			setNewBacklogTaskStartReadinessConditionsText("");
			setNewTaskPrompt("");
			setNewTaskImages([]);
			const savedDraft = readSavedTaskEditDraft(workspaceId, task.id);
			// 这一读顺带把服务端快照的后台载入踢了起来；此刻它还没到的话，表单铺的就只是本地镜像，
			// 得等快照落定后重铺（见上面的 rebaseEditTaskFormOnServerDraftSnapshot）。
			isEditTaskFormAwaitingServerDraftSnapshotRebaseRef.current =
				workspaceId !== null &&
				!hasWorkspaceTaskEditDraftServerSnapshotSupersededBrowserLocalStorageMirror(workspaceId);
			setEditingTaskId(task.id);
			// 「这次打开用的是草稿」**必须**说出来。在此之前它完全静默：用户看到的是草稿，却以为看到的是
			// 任务本体，界面上没有任何提示、也没有改回去的退路。记下的是草稿自己的 savedAt 而不是一个
			// 布尔——「保存于 <相对时间>」是这条提示的全部信息量，没有它用户无从判断该不该采信眼前这份。
			setEditTaskFormSeededFromSavedDraftAt(savedDraft?.savedAt ?? null);
			applyEditTaskFormValuesFromTask(task, savedDraft);
		},
		[
			applyEditTaskFormValuesFromTask,
			captureTaskEditorSessionDefaultAgentId,
			isTaskEditorOpeningRequestOnlyController,
			currentProjectId,
			selectedAgentId,
		],
	);

	const handleOpenEditTask = useCallback(
		(task: BoardCard) => {
			suspendCurrentTaskEditDraft();
			setEditingTaskCardInOtherProject(currentProjectId ? { workspaceId: currentProjectId, taskCard: task } : null);
			openEditTaskFormForTaskCardInWorkspace(currentProjectId, task);
		},
		[
			suspendCurrentTaskEditDraft,
			currentProjectId,
			openEditTaskFormForTaskCardInWorkspace,
			setEditingTaskCardInOtherProject,
		],
	);

	// All projects 面板里点其他项目的 backlog 行：不切项目、不动 Focus View 的焦点任务，原地打开编辑对话框。
	// 卡片快照由调用方从服务端读来（taskCardAction.readTaskCardWithBoardColumn）。
	const handleOpenEditTaskCardInOtherProject = useCallback(
		(workspaceId: string, task: BoardCard) => {
			suspendCurrentTaskEditDraft();
			if (workspaceId === currentProjectId) {
				setEditingTaskCardInOtherProject({ workspaceId, taskCard: task });
				openEditTaskFormForTaskCardInWorkspace(currentProjectId, task);
				return;
			}
			setEditingTaskCardInOtherProject({ workspaceId, taskCard: task });
			openEditTaskFormForTaskCardInWorkspace(workspaceId, task);
		},
		[
			suspendCurrentTaskEditDraft,
			currentProjectId,
			openEditTaskFormForTaskCardInWorkspace,
			setEditingTaskCardInOtherProject,
		],
	);

	/**
	 * 通知栏的「改回任务已保存的内容」：丢掉这份草稿，把表单重置成任务本体。
	 *
	 * 这是草稿静默套用的**退路**。没有它，用户发现表单里是草稿之后只能一个字段一个字段地手动改回去——
	 * 而他恰恰无从知道任务本体原本长什么样。
	 */
	const handleRevertEditTaskFormToSavedTaskContent = useCallback(() => {
		if (!editingTaskId) {
			return;
		}
		const selection = findEditingTaskCardWithBoardColumn(editingTaskId);
		if (!selection) {
			return;
		}
		clearTaskEditDraft(editTaskWorkspaceId, editingTaskId);
		// 用户已经明确表态要任务本体。此后再让迟到的快照把某份草稿重铺回来，等于当场推翻他刚点的这一下。
		isEditTaskFormAwaitingServerDraftSnapshotRebaseRef.current = false;
		setEditTaskFormSeededFromSavedDraftAt(null);
		applyEditTaskFormValuesFromTask(selection.card, null);
	}, [applyEditTaskFormValuesFromTask, editTaskWorkspaceId, editingTaskId, findEditingTaskCardWithBoardColumn]);

	/**
	 * 通知栏的「用这份替换当前」落定之后，把表单重铺成被提升上来的那份草稿。
	 *
	 * 复用 applyEditTaskFormValuesFromTask（任务本体打底 + 草稿覆盖），与打开对话框走的是同一段：
	 * 草稿里那几个可选字段为 undefined 时该回落到任务本体的哪个值，只在那一处定义。
	 */
	const handleAdoptPromotedTaskEditDraft = useCallback(
		(promotedDraft: TaskEditDraft) => {
			const selection = editingTaskId ? findEditingTaskCardWithBoardColumn(editingTaskId) : null;
			if (!selection) {
				return;
			}
			// 同「改回已保存内容」：用户刚显式挑了这一份，迟到的快照不得再把它换掉。
			isEditTaskFormAwaitingServerDraftSnapshotRebaseRef.current = false;
			setEditTaskFormSeededFromSavedDraftAt(promotedDraft.savedAt);
			applyEditTaskFormValuesFromTask(selection.card, promotedDraft);
		},
		[applyEditTaskFormValuesFromTask, editingTaskId, findEditingTaskCardWithBoardColumn],
	);

	const handleCancelEditTask = useCallback(() => {
		taskEditorSessionIdentityRef.current = Symbol("closed-task-editor-session");
		preservedTaskEditorSubmissionRef.current = null;
		if (!isTaskEditorOpeningRequestOnlyController && editingTaskId) {
			clearTaskEditDraft(editTaskWorkspaceId, editingTaskId);
		}
		setEditingTaskId(null);
		setEditingTaskCardInOtherProject(null);
		setEditTaskFormSeededFromSavedDraftAt(null);

		setEditTaskPrompt("");
		setEditTaskStartInPlanMode(false);
		setEditTaskAgentPermissionMode(DEFAULT_TASK_AGENT_PERMISSION_MODE);
		setEditTaskCodexReasoningEffortOverride(undefined);
		setEditTaskConversationMode("operational");
		setEditTaskImages([]);
		setEditTaskBranchRef("");
		setEditTaskWorktreeMode("branch");
		setEditTaskAgentId(undefined);
		setEditTaskTerminalAgentModelOverrideSettings(undefined);
		setEditTaskAgentSessionInitialization(undefined);
	}, [isTaskEditorOpeningRequestOnlyController, editTaskWorkspaceId, editingTaskId, setEditingTaskCardInOtherProject]);

	// 编辑器保存走 taskCardAction（与行内改名、CLI `task update` 同一个服务端实现），只发改过的字段。对话框立即
	// 关闭、overlay 让卡片立刻显示新值；命令没成功时把这次提交的内容存回草稿并提示，重新打开编辑器就能找回
	//（草稿绝不静默丢）。返回的 promise 在服务端写下（或无需写）时为 true，供 Save & Start 等它再启动。
	const saveEditedTaskThroughRuntime = useCallback(
		(
			options?: TaskEditorSubmitOptions,
		): {
			savedTaskId: string;
			expectedTaskIncarnationCreatedAtEpochMs: number | undefined;
			// 非 null = 卡在其他项目（Save & Start 直接对那个项目发启动命令，不走当前项目的启动队列）。
			savedTaskCardOtherProjectWorkspaceId: string | null;
			editedTaskCardFieldsSavedByRuntime: Promise<boolean>;
		} | null => {
			if (!editingTaskId || !editTaskWorkspaceId) {
				return null;
			}
			const savedTaskId = editingTaskId;
			const taskCardTheFormWasSeededFrom =
				editTaskCardTheFormWasSeededFromRef.current?.id === savedTaskId
					? editTaskCardTheFormWasSeededFromRef.current
					: findEditingTaskCardWithBoardColumn(savedTaskId)?.card;
			const prompt = (options?.promptOverride ?? editTaskPrompt).trim();
			const allowsEmptyPrompt = doesTaskCardAllowEmptyPrompt({
				agentId:
					editTaskAgentId ??
					(options?.editDefaultAgentId !== undefined ? options.editDefaultAgentId : taskEditorDefaultAgentId),
				taskAgentSessionInitialization: editTaskAgentSessionInitialization,
			});
			if (!prompt && !allowsEmptyPrompt) {
				return null;
			}
			if (!(options?.baseRefOverride || editTaskBranchRef || resolvedDefaultEditTaskBranchRefForEditTarget)) {
				return null;
			}

			const workspaceId = editTaskWorkspaceId;
			const targetWorkspaceId = options?.targetWorkspaceIdOverride ?? editTaskTargetWorkspaceId ?? workspaceId;
			const submittedSessionIdentity = taskEditorSessionIdentityRef.current;
			const isSubmittedEditorSessionStillOpen = () =>
				taskEditorSessionIdentityRef.current === submittedSessionIdentity;
			let physicalWorkspaceIdAfterSave = workspaceId;
			// 其他项目的 board 不在浏览器里：不叠 overlay，结果随广播回来。
			const isEditedTaskCardInOtherProject =
				editingTaskCardInOtherProjectRef.current !== null &&
				editingTaskCardInOtherProjectRef.current.workspaceId !== currentProjectId;
			const submitted: TaskEditorSubmittedTaskCardFieldValues = {
				taskTitleOverride: options?.taskNameOverride ?? editTaskName,
				taskSubtitle: options?.taskSubtitleOverride ?? editTaskSubtitle,
				taskDescription: options?.taskDescriptionOverride ?? editTaskDescription,
				backlogTaskStartReadinessConditionsText:
					options?.backlogTaskStartReadinessConditionsTextOverride ?? editBacklogTaskStartReadinessConditionsText,
				prompt,
				images: editTaskImages,
				startInPlanMode: editTaskStartInPlanMode,
				taskAgentPermissionMode: editTaskAgentPermissionMode,
				taskAgentPermissionModeExplicitlySelected: editTaskAgentPermissionModeExplicitlySelected,
				codexReasoningEffortOverride: editTaskCodexReasoningEffortOverride,
				taskConversationMode: editTaskConversationMode,
				baseRef: options?.baseRefOverride || editTaskBranchRef || resolvedDefaultEditTaskBranchRefForEditTarget,
				worktreeMode: editTaskWorktreeMode,
				agentId: editTaskAgentId,
				terminalAgentModelOverrideSettings: editTaskTerminalAgentModelOverrideSettings,
				taskAgentSessionInitialization: editTaskAgentSessionInitialization,
			};
			if (options?.preserveFormUntilCreationConfirmed && taskCardTheFormWasSeededFrom) {
				setSelectedEditTaskTargetWorkspaceId(targetWorkspaceId);
				setEditTaskBranchRef(submitted.baseRef);
				preservedTaskEditorSubmissionRef.current = {
					sessionIdentity: submittedSessionIdentity,
					workspaceId,
					taskCard: taskCardTheFormWasSeededFrom,
				};
				// 保存过程已经接管本次输入，迟到的旧来源草稿不能再重铺它。
				isEditTaskFormAwaitingServerDraftSnapshotRebaseRef.current = false;
			}
			clearTaskEditDraft(workspaceId, savedTaskId);

			const keepSubmittedEditsAsTaskEditDraft = (): void => {
				saveTaskEditDraft(
					physicalWorkspaceIdAfterSave,
					{
						taskId: savedTaskId,
						taskTitleOverride: submitted.taskTitleOverride,
						taskSubtitle: submitted.taskSubtitle,
						taskDescription: submitted.taskDescription,
						backlogTaskStartReadinessConditionsText: submitted.backlogTaskStartReadinessConditionsText,
						prompt: submitted.prompt,
						images: submitted.images.map((image) => ({ ...image })),
						startInPlanMode: submitted.startInPlanMode,
						taskAgentPermissionMode: submitted.taskAgentPermissionMode,
						taskAgentPermissionModeExplicitlySelected: submitted.taskAgentPermissionModeExplicitlySelected,
						codexReasoningEffortOverride: submitted.codexReasoningEffortOverride,
						taskConversationMode: submitted.taskConversationMode,
						branchRef: submitted.baseRef,
						worktreeMode: submitted.worktreeMode,
						agentId: submitted.agentId,
						terminalAgentModelOverrideSettings: submitted.terminalAgentModelOverrideSettings,
						taskAgentSessionInitialization: submitted.taskAgentSessionInitialization,
						savedAt: Date.now(),
					},
					taskCardTheFormWasSeededFrom,
				);
			};
			const bindPreservedEditorToPersistedTask = (taskCard: BoardCard): void => {
				if (!options?.preserveFormUntilCreationConfirmed || !isSubmittedEditorSessionStillOpen()) return;
				const previousWorkspaceId = preservedTaskEditorSubmissionRef.current?.workspaceId ?? workspaceId;
				preservedTaskEditorSubmissionRef.current = {
					sessionIdentity: submittedSessionIdentity,
					workspaceId: physicalWorkspaceIdAfterSave,
					taskCard,
				};
				editTaskCardTheFormWasSeededFromRef.current = taskCard;
				setEditingTaskCardInOtherProject({ workspaceId: physicalWorkspaceIdAfterSave, taskCard });
				if (previousWorkspaceId !== physicalWorkspaceIdAfterSave)
					clearTaskEditDraft(previousWorkspaceId, savedTaskId);
				// 关系或启动失败后仍从已保存位置重试；不能因字段已等于卡片而丢掉恢复副本。
				keepSubmittedEditsAsTaskEditDraft();
			};
			let taskCardSnapshotAfterFieldSave = taskCardTheFormWasSeededFrom;
			const taskCardFieldValuePatch = taskCardTheFormWasSeededFrom
				? buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(
						taskCardTheFormWasSeededFrom,
						submitted,
					)
				: null;
			let editedTaskCardFieldsSavedByRuntime: Promise<boolean>;
			if (!taskCardFieldValuePatch) {
				// 卡片已不在看板上（编辑期间被删）：没有可保存的对象。
				editedTaskCardFieldsSavedByRuntime = Promise.resolve(false);
			} else if (Object.keys(taskCardFieldValuePatch).length === 0) {
				editedTaskCardFieldsSavedByRuntime = Promise.resolve(true);
			} else {
				editedTaskCardFieldsSavedByRuntime = updateTaskCardFieldValuesThroughRuntime({
					workspaceId,
					expectedTaskIncarnationCreatedAtEpochMs: taskCardTheFormWasSeededFrom?.createdAt,
					taskId: savedTaskId,
					taskCardFieldValuePatch,
					expectedStartupFields:
						taskCardTheFormWasSeededFrom &&
						(taskCardFieldValuePatch.taskAgentSessionInitialization === null ||
							taskCardFieldValuePatch.terminalAgentModelOverrideSettings === null ||
							taskCardFieldValuePatch.codexReasoningEffortOverride === null)
							? startupFieldsBeforeEdit(taskCardTheFormWasSeededFrom, submitted)
							: undefined,
					...(isEditedTaskCardInOtherProject
						? {}
						: {
								currentProjectBoardForOptimisticOverlay: boardRef.current,
								optimisticBoardTransformation: (currentBoard: BoardData) =>
									updateTask(currentBoard, savedTaskId, {
										...submitted,
										title:
											taskCardFieldValuePatch.title === undefined
												? (findCardSelection(currentBoard, savedTaskId)?.card.title ?? "")
												: (taskCardFieldValuePatch.title ??
													(resolveTaskTitle(
														undefined,
														submitted.prompt || submitted.taskDescription?.trim() || "",
													) ||
														findCardSelection(currentBoard, savedTaskId)?.card.title ||
														"独立任务")),
									}),
							}),
				}).then((result) => {
					if (result.taskCardActionCommandExecutionOutcome === "command_completed_by_runtime") {
						physicalWorkspaceIdAfterSave = result.response.taskCardSnapshotAfterAction.workspaceId ?? workspaceId;
						taskCardSnapshotAfterFieldSave = result.response.taskCardSnapshotAfterAction.taskCard;
						bindPreservedEditorToPersistedTask(taskCardSnapshotAfterFieldSave);
						const backfillBasisText = submitted.prompt || submitted.taskDescription?.trim() || "";
						if (taskCardFieldValuePatch.title === null && backfillBasisText) {
							void backfillSuggestedTaskTitleWithRuntimeCompareAndSet(
								workspaceId,
								savedTaskId,
								backfillBasisText,
								resolveTaskTitle(undefined, backfillBasisText) || taskCardSnapshotAfterFieldSave.title,
								taskCardSnapshotAfterFieldSave,
							);
						}
						return true;
					}
					keepSubmittedEditsAsTaskEditDraft();
					notifyError(
						result.taskCardActionCommandExecutionOutcome === "command_failed"
							? `Could not save the task edits: ${result.commandFailureMessage}. Your edits were kept as a draft; reopen the task to retry.`
							: "Another action on this task is still running, so the edits were not saved. Your edits were kept as a draft; reopen the task to retry.",
					);
					return false;
				});
			}
			if (targetWorkspaceId !== workspaceId && taskCardTheFormWasSeededFrom) {
				const sourceSaved = editedTaskCardFieldsSavedByRuntime;
				editedTaskCardFieldsSavedByRuntime = sourceSaved.then(async (saved) => {
					if (!saved) return false;
					try {
						if (physicalWorkspaceIdAfterSave !== targetWorkspaceId) {
							await transferNeverStartedBacklogTaskToProjectInWorkspace(physicalWorkspaceIdAfterSave, {
								operationId: createRandomUuidV4WithInsecureContextFallback(),
								taskId: savedTaskId,
								taskIncarnationCreatedAtEpochMs: taskCardTheFormWasSeededFrom.createdAt,
								targetWorkspaceId,
								targetBaseRef: submitted.baseRef,
							});
							physicalWorkspaceIdAfterSave = targetWorkspaceId;
						}
						bindPreservedEditorToPersistedTask({
							...(taskCardSnapshotAfterFieldSave ?? taskCardTheFormWasSeededFrom),
							baseRef: submitted.baseRef,
						});
						return true;
					} catch (failure) {
						keepSubmittedEditsAsTaskEditDraft();
						notifyError(`项目迁移未完成：${failure instanceof Error ? failure.message : String(failure)}`);
						return false;
					}
				});
			}
			if (options?.preserveFormUntilCreationConfirmed) keepSubmittedEditsAsTaskEditDraft();
			options?.onTaskPersistenceRequested?.(editedTaskCardFieldsSavedByRuntime);
			if (!options?.preserveFormUntilCreationConfirmed) {
				setEditingTaskId(null);
				setEditingTaskCardInOtherProject(null);

				setEditTaskPrompt("");
				setEditTaskStartInPlanMode(false);
				setEditTaskAgentPermissionMode(DEFAULT_TASK_AGENT_PERMISSION_MODE);
				setEditTaskCodexReasoningEffortOverride(undefined);
				setEditTaskConversationMode("operational");
				setEditTaskImages([]);
				setEditTaskBranchRef("");
				setEditTaskWorktreeMode("branch");
				setEditTaskAgentId(undefined);
				setEditTaskTerminalAgentModelOverrideSettings(undefined);
				setEditTaskAgentSessionInitialization(undefined);
			}
			return {
				savedTaskId,
				expectedTaskIncarnationCreatedAtEpochMs: taskCardTheFormWasSeededFrom?.createdAt,
				savedTaskCardOtherProjectWorkspaceId: targetWorkspaceId !== currentProjectId ? targetWorkspaceId : null,
				editedTaskCardFieldsSavedByRuntime,
			};
		},
		[
			taskEditorDefaultAgentId,
			editTaskAgentId,
			editTaskCodexReasoningEffortOverride,
			editTaskAgentPermissionMode,
			editTaskAgentPermissionModeExplicitlySelected,
			editTaskConversationMode,
			editTaskBranchRef,
			editTaskTerminalAgentModelOverrideSettings,
			editTaskAgentSessionInitialization,
			editTaskName,
			editTaskSubtitle,
			editTaskDescription,
			editBacklogTaskStartReadinessConditionsText,
			editTaskPrompt,
			editTaskImages,
			editTaskStartInPlanMode,
			editTaskWorktreeMode,
			editingTaskId,
			editTaskWorkspaceId,
			editTaskTargetWorkspaceId,
			currentProjectId,
			findEditingTaskCardWithBoardColumn,
			resolvedDefaultEditTaskBranchRefForEditTarget,
			setEditingTaskCardInOtherProject,
		],
	);

	const handleSaveEditedTask = useCallback(
		(options?: TaskEditorSubmitOptions): string | null => saveEditedTaskThroughRuntime(options)?.savedTaskId ?? null,
		[saveEditedTaskThroughRuntime],
	);

	// Save & Start 等保存命令结算后才启动：服务端启动读的是它自己板上的卡，抢先启动会拿旧 prompt 起会话。
	// 保存没成功就不启动（内容已存回草稿并提示）。当前项目交给 App 的启动队列（要等卡出现在本页 board 里、
	// 走带动画的启动）；其他项目直接对那个项目发启动命令。
	const handleSaveAndStartEditedTask = useCallback(
		(options?: TaskEditorSubmitOptions) => {
			const saved = saveEditedTaskThroughRuntime(options);
			if (!saved) {
				return;
			}
			void saved.editedTaskCardFieldsSavedByRuntime.then((savedByRuntime) => {
				if (!savedByRuntime) {
					return;
				}
				if (saved.savedTaskCardOtherProjectWorkspaceId === null) {
					queueTaskStartAfterEdit?.(saved.savedTaskId, saved.expectedTaskIncarnationCreatedAtEpochMs);
					return;
				}
				void startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime({
					workspaceId: saved.savedTaskCardOtherProjectWorkspaceId,
					taskId: saved.savedTaskId,
					expectedTaskIncarnationCreatedAtEpochMs: saved.expectedTaskIncarnationCreatedAtEpochMs,
					agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(
						saved.savedTaskId,
					),
				}).then((result) => {
					if (result.taskCardActionCommandExecutionOutcome === "command_failed") {
						notifyError(`Could not start the task: ${result.commandFailureMessage}`);
					}
				});
			});
		},
		[queueTaskStartAfterEdit, saveEditedTaskThroughRuntime],
	);

	// 行内改名走 taskCardAction（主看板与 Focus View 两条宿主链共用）。空标题发 null：服务端由 prompt 派生，与 CLI
	// `task update --title ""` 同语义；overlay 先用浏览器同一个纯函数的推导值，命令回来后换成服务端实际写下的值。
	const handleSaveTaskTitle = useCallback(
		(taskId: string, title: string | undefined, taskSubtitle?: string) => {
			if (!currentProjectId) {
				return;
			}
			void updateTaskCardFieldValuesThroughRuntime({
				workspaceId: currentProjectId,
				taskId,
				taskCardFieldValuePatch: {
					...(title !== undefined ? { title: title.trim() || null } : {}),
					...(taskSubtitle !== undefined ? { taskSubtitle: taskSubtitle.trim() || null } : {}),
				},
				currentProjectBoardForOptimisticOverlay: boardRef.current,
				optimisticBoardTransformation: (currentBoard) => updateTaskTitle(currentBoard, taskId, title, taskSubtitle),
			}).then((result) => {
				if (result.taskCardActionCommandExecutionOutcome === "command_failed") {
					notifyError(`Could not rename the task: ${result.commandFailureMessage}`);
				}
			});
		},
		[currentProjectId],
	);

	/**
	 * 建卡时名字框留空 → 先按正则推导的标题落卡，再异步向起名端点要一个更好的名字回填。
	 *
	 * 三条刻意的选择：
	 *   - fire-and-forget：起名要往外发一次网络请求，让建卡等它回来会把「点一下就出卡」变成「转两秒」；
	 *   - 配置缺失只在建卡确认后显示轻提示，其余失败保留推导标题；
	 *   - 服务端同时比对标题与描述：用户手改过、或 agent 已经改过名的卡不该被顶掉。
	 * 命名调用与回填由运行时持久记录负责，关闭页面不会取消已受理的命名。
	 */
	const backfillSuggestedTaskTitleForCreatedTask = useCallback(
		(taskId: string, prompt: string, priorTitle: string, card: BoardCard) => {
			if (currentProjectId)
				void backfillSuggestedTaskTitleWithRuntimeCompareAndSet(currentProjectId, taskId, prompt, priorTitle, card);
		},
		[currentProjectId],
	);
	const backfillSuggestedTaskTitleForTaskCardCreatedInOtherProject = useCallback(
		(workspaceId: string, taskId: string, prompt: string, priorTitle: string, card: BoardCard) => {
			void backfillSuggestedTaskTitleWithRuntimeCompareAndSet(workspaceId, taskId, prompt, priorTitle, card);
		},
		[],
	);

	// Board Scope 往其他项目建卡：卡片用与本页同一个纯函数（addTaskToColumnWithResult）在空 backlog 上算出，id 取那个项目的
	// 预分配池，经同一个 persist 端点落到那个项目（服务端 board 锁内插卡）。本页 board 不动，结果随 projects 广播出现在
	// All projects 面板里。建好的卡登记下来，Create & Start 要等它落盘确认再启动。
	const taskCardsCreatedInOtherProjectByWorkspaceAndTaskIdRef = useRef(new Map<string, BoardCard>());
	const createBacklogTaskCardsInOtherProject = useCallback(
		(
			workspaceId: string,
			newTaskCards: ReadonlyArray<{
				prompt: string;
				title?: string;
				taskSubtitle?: string;
				taskDescription?: string;
				backlogTaskStartReadinessConditionsText?: string;
			}>,
			baseRef: string,
			useNativeChat: boolean,
		): BoardCard[] | null => {
			const runtimeAllocatedTaskIds = takeRuntimeAllocatedTaskIdsForNewTaskCardsOrExplainWhyTaskCreationIsBlocked(
				workspaceId,
				newTaskCards.length,
			);
			if (!runtimeAllocatedTaskIds) {
				return null;
			}
			let boardHoldingOnlyNewTaskCards: BoardData = { columns: [{ id: "backlog", title: "Backlog", cards: [] }] };
			for (const [newTaskCardIndex, newTaskCard] of newTaskCards.entries()) {
				const runtimeAllocatedTaskId = runtimeAllocatedTaskIds[newTaskCardIndex];
				if (!runtimeAllocatedTaskId) {
					break;
				}
				boardHoldingOnlyNewTaskCards = addTaskToColumnWithResult(
					boardHoldingOnlyNewTaskCards,
					"backlog",
					{
						...(newTaskCard.title !== undefined ? { title: newTaskCard.title } : {}),
						prompt: newTaskCard.prompt,
						taskSubtitle: newTaskCard.taskSubtitle,
						taskDescription: newTaskCard.taskDescription,
						backlogTaskStartReadinessConditionsText:
							newTaskCard.backlogTaskStartReadinessConditionsText ?? newBacklogTaskStartReadinessConditionsText,
						startInPlanMode: newTaskStartInPlanMode,
						taskAgentPermissionMode: newTaskAgentPermissionMode,
						codexReasoningEffortOverride: newTaskCodexReasoningEffortOverride,
						taskConversationMode: newTaskConversationMode,
						images: newTaskImages,
						agentId: useNativeChat ? selectedAgentIdForCreation : newTaskAgentId,
						initialSessionTransport: useNativeChat ? selectedChatTransport : undefined,
						workspaceDefaultAgentIdForNewTasks: taskCreationDefaultAgentId ?? undefined,
						ompAgentSessionTransportForNewTasks,
						terminalAgentModelOverrideSettings: newTaskTerminalAgentModelOverrideSettings,
						// 「从已有会话起步」只对单卡有意义（同本页的 handleCreateTasks）。
						...(newTaskCards.length === 1
							? { taskAgentSessionInitialization: newTaskAgentSessionInitialization }
							: {}),
						baseRef,
						worktreeMode: newTaskWorktreeMode,
					},
					runtimeAllocatedTaskId,
				).board;
			}
			// 顺序取 backlog 列自上而下（同本页批量建卡）。
			const createdTaskCards = boardHoldingOnlyNewTaskCards.columns[0]?.cards ?? [];
			beginPersistingNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart({
				workspaceId,
				newBacklogTaskCardsCreatedFromWebUi: createdTaskCards,
				boardMutationInitiatorOfNewBacklogTaskCards: "web_ui_user_gesture",
			});
			for (const createdTaskCard of createdTaskCards) {
				taskCardsCreatedInOtherProjectByWorkspaceAndTaskIdRef.current.set(
					`${workspaceId}\u0000${createdTaskCard.id}`,
					createdTaskCard,
				);
			}
			writeMostRecentlyUsedTaskCreateBaseRefForProject(workspaceId, baseRef);
			onTaskCardsCreatedInOtherProject?.(workspaceId, createdTaskCards.length);
			return createdTaskCards;
		},
		[
			newTaskAgentId,
			selectedAgentIdForCreation,
			selectedChatTransport,
			newTaskCodexReasoningEffortOverride,
			newTaskAgentPermissionMode,
			newTaskAgentSessionInitialization,
			newTaskConversationMode,
			newTaskImages,
			newBacklogTaskStartReadinessConditionsText,
			newTaskStartInPlanMode,
			newTaskTerminalAgentModelOverrideSettings,
			newTaskWorktreeMode,
			ompAgentSessionTransportForNewTasks,
			onTaskCardsCreatedInOtherProject,
			taskCreationDefaultAgentId,
		],
	);

	// 其他项目的新卡：等 runtime 确认落盘后直接对那个项目发启动命令（当前项目的启动队列只认本页 board 里的卡）。
	const startTaskCardsCreatedInOtherProjectAfterRuntimePersistence = useCallback(
		(workspaceId: string, taskIds: readonly string[], options?: { openTaskAfterStart?: boolean }) => {
			for (const taskId of taskIds) {
				const createdTaskCard = taskCardsCreatedInOtherProjectByWorkspaceAndTaskIdRef.current.get(
					`${workspaceId}\u0000${taskId}`,
				);
				if (!createdTaskCard) {
					continue;
				}
				void waitForNewTaskCardPersistedByRuntimeBeforeAgentSessionStart({
					workspaceId,
					taskCard: createdTaskCard,
				}).then(async (persisted) => {
					if (!persisted.ok) {
						notifyError(`Could not save the new task card, so its agent was not started: ${persisted.message}`);
						return;
					}
					const result = await startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime({
						workspaceId,
						taskId,
						agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
					});
					if (result.taskCardActionCommandExecutionOutcome === "command_failed") {
						notifyError(`Could not start the task: ${result.commandFailureMessage}`);
						return;
					}
					if (options?.openTaskAfterStart) {
						openTaskInOtherProjectAfterStart?.(workspaceId, taskId, createdTaskCard.createdAt);
					}
				});
			}
		},
		[openTaskInOtherProjectAfterStart],
	);

	// 往其他项目建卡后的表单复位：与本页建卡同一套规则（见 handleCreateTask 末尾的注释），记住的终端模型按目标项目取；
	// Create more（keepDialogOpen）保留用户选的目标项目。
	const resetNewTaskFormAfterTaskCardsCreatedInOtherProject = useCallback(
		(_workspaceId: string, options: TaskEditorSubmitOptions | undefined, baseRef: string) => {
			if (options?.preserveFormUntilCreationConfirmed) return;
			setNewTaskName("");
			setNewTaskSubtitle("");
			setNewTaskDescription("");
			setNewBacklogTaskStartReadinessConditionsText("");
			setNewTaskPrompt("");
			setNewTaskImages([]);
			setNewTaskCodexReasoningEffortOverride(undefined);
			setNewTaskStartInPlanMode(options?.keepDialogOpen ? newTaskStartInPlanMode : newTaskStartInPlanModeByDefault);
			setNewTaskAgentPermissionMode(
				options?.keepDialogOpen ? newTaskAgentPermissionMode : newTaskAgentPermissionModeByDefault,
			);
			if (!options?.keepDialogOpen) setNewTaskUsesNativeChat(undefined);
			setNewTaskConversationMode(options?.keepDialogOpen ? newTaskConversationMode : "operational");
			setNewTaskBranchRef(baseRef);
			setNewTaskWorktreeMode(options?.keepDialogOpen ? newTaskWorktreeMode : "branch");
			setNewTaskAgentId(undefined);
			setNewTaskTerminalAgentModelOverrideSettings(undefined);
			setNewTaskAgentSessionInitialization(undefined);
			if (!options?.keepDialogOpen) {
				setTaskCreationTargetWorkspaceIdPinnedInBoardScope(null);
				setIsInlineTaskCreateOpen(false);
			}
		},
		[
			newTaskCodexReasoningEffortOverride,
			newTaskAgentPermissionMode,
			newTaskAgentPermissionModeByDefault,
			newTaskUsesNativeChat,
			newTaskConversationMode,
			newTaskStartInPlanMode,
			newTaskStartInPlanModeByDefault,
			newTaskWorktreeMode,
			taskCreationDefaultAgentId,
		],
	);

	const handleCreateTask = useCallback(
		(options?: TaskEditorSubmitOptions): string | null => {
			if (!isNewTaskStartInPlanModeDefaultLoaded && !isInlineTaskCreateOpen) {
				return null;
			}
			const explicitTargetOtherWorkspaceId = options?.targetWorkspaceIdOverride
				? options.targetWorkspaceIdOverride !== currentProjectId
					? options.targetWorkspaceIdOverride
					: null
				: taskCreationTargetOtherProjectWorkspaceId;
			const prompt = (options?.promptOverride ?? newTaskPrompt).trim();
			const allowsEmptyPrompt =
				!options?.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation &&
				doesTaskCardAllowEmptyPrompt({
					taskAgentSessionInitialization: newTaskAgentSessionInitialization,
				});
			if (!prompt && !allowsEmptyPrompt) {
				return null;
			}
			const baseRef =
				options?.baseRefOverride ||
				newTaskBranchRef ||
				(taskCreationTargetOtherProjectWorkspaceId
					? resolvedDefaultCreateTaskBranchRefForCreationTarget
					: resolvedDefaultTaskBranchRef);
			const usePeerDefault =
				options?.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation && options.usePeerDefaultBaseRef;
			if (!baseRef && !usePeerDefault) {
				return null;
			}
			// 留空与省略同义：两者都走「先推导、再异步回填 AI 名字」。
			const explicitTaskName = (options?.taskNameOverride ?? newTaskName).trim();
			const fallbackDescription = (options?.taskDescriptionOverride ?? newTaskDescription).trim();
			const title = explicitTaskName || deriveTaskTitleFromPrompt(prompt || fallbackDescription) || "独立任务";
			if (options?.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation) {
				// agent 选「所属设备默认」时，会跑哪个 agent 由所属设备按它自己的默认决定，本机默认不算数：
				// - 若所属设备已明确回报其默认 agent，且模型覆盖恰好属于该 agent，则显式钉住该 agentId 随模型覆盖一起发送，
				//   防止期间对端默认切换导致模型错配；
				// - 若所属设备默认未知或模型覆盖不属于目标 agent，则不带模型覆盖，并明确告诉用户。
				const effectiveTargetWorkspaceId = options.targetWorkspaceIdOverride ?? taskCreationTargetWorkspaceId;
				const rawAdvertisedPeerDefaultAgentId =
					options.peerOwningInstanceDefaultAgentId !== undefined
						? options.peerOwningInstanceDefaultAgentId
						: effectiveTargetWorkspaceId
							? (liveTaskCreationTargetAvailability?.get(effectiveTargetWorkspaceId)
									?.owningPeerKanbanInstanceAgentSettings?.defaultAgentId ?? null)
							: null;
				const advertisedPeerDefaultAgentId =
					rawAdvertisedPeerDefaultAgentId && isRuntimeAgentLaunchSupported(rawAdvertisedPeerDefaultAgentId)
						? rawAdvertisedPeerDefaultAgentId
						: null;
				const modelOverrideChosen = newTaskTerminalAgentModelOverrideSettings?.modelId !== undefined;
				const canBindModelOverrideToAdvertisedPeerDefault =
					newTaskAgentId === undefined &&
					modelOverrideChosen &&
					advertisedPeerDefaultAgentId !== null &&
					newTaskTerminalAgentModelOverrideSettings?.agentId === advertisedPeerDefaultAgentId;
				const submittedAgentId = canBindModelOverrideToAdvertisedPeerDefault
					? advertisedPeerDefaultAgentId
					: newTaskAgentId;
				const modelId =
					submittedAgentId !== undefined && newTaskTerminalAgentModelOverrideSettings?.agentId === submittedAgentId
						? newTaskTerminalAgentModelOverrideSettings?.modelId
						: undefined;
				options.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation({
					title,
					taskSubtitle: options?.taskSubtitleOverride ?? newTaskSubtitle,
					taskDescription: options?.taskDescriptionOverride ?? newTaskDescription,
					backlogTaskStartReadinessConditionsText:
						options?.backlogTaskStartReadinessConditionsTextOverride ??
						newBacklogTaskStartReadinessConditionsText,
					prompt,
					...(usePeerDefault ? {} : { baseRef }),
					startInPlanMode: newTaskStartInPlanMode,
					taskAgentPermissionMode: newTaskAgentPermissionMode,
					agentId: submittedAgentId,
					modelId,
					worktreeMode: newTaskWorktreeMode,
					fieldsNotTransferableToOwningInstance: [
						newTaskImages.length > 0 ? "图片" : null,
						newTaskAgentSessionInitialization ? "复用本机的 agent 会话" : null,
						newTaskCodexReasoningEffortOverride !== undefined ? "Codex 推理强度" : null,
						newTaskConversationMode !== "operational" ? "对话模式" : null,
						modelOverrideChosen && submittedAgentId === undefined
							? "模型覆盖（agent 跟随默认时；请显式选择 agent，或改回默认模型）"
							: null,
					].filter((label): label is string => label !== null),
				});
				return TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE;
			}
			const useNativeChat =
				mayUseNativeChat &&
				!(
					explicitTargetOtherWorkspaceId &&
					looksLikePeerKanbanInstanceQualifiedWorkspaceId(explicitTargetOtherWorkspaceId)
				) &&
				(options?.usesNativeChat ?? newTaskUsesNativeChat ?? false);
			if (options?.delegateNewTaskCardPersistenceToRuntimeCreationSubmission) {
				const workspaceId = options.targetWorkspaceIdOverride ?? taskCreationTargetWorkspaceId;
				const taskId = takeRuntimeAllocatedTaskIdsForNewTaskCardsOrExplainWhyTaskCreationIsBlocked(
					workspaceId,
					1,
				)?.[0];
				if (!taskId) return null;
				const created = addTaskToColumnWithResult(
					{ columns: [{ id: "backlog", title: "Backlog", cards: [] }] },
					"backlog",
					{
						title,
						taskSubtitle: options?.taskSubtitleOverride ?? newTaskSubtitle,
						taskDescription: options?.taskDescriptionOverride ?? newTaskDescription,
						backlogTaskStartReadinessConditionsText:
							options?.backlogTaskStartReadinessConditionsTextOverride ??
							newBacklogTaskStartReadinessConditionsText,
						prompt,
						baseRef,
						startInPlanMode: newTaskStartInPlanMode,
						taskAgentPermissionMode: newTaskAgentPermissionMode,
						taskConversationMode: newTaskConversationMode,
						images: newTaskImages,
						agentId: useNativeChat ? selectedAgentIdForCreation : newTaskAgentId,
						initialSessionTransport: useNativeChat ? selectedChatTransport : undefined,
						workspaceDefaultAgentIdForNewTasks: taskCreationDefaultAgentId ?? undefined,
						ompAgentSessionTransportForNewTasks,
						terminalAgentModelOverrideSettings: newTaskTerminalAgentModelOverrideSettings,
						codexReasoningEffortOverride: newTaskCodexReasoningEffortOverride,
						taskAgentSessionInitialization: newTaskAgentSessionInitialization,
						worktreeMode: newTaskWorktreeMode,
					},
					taskId,
				);
				options.onNewTaskCardPreparedForRuntimeCreationSubmission?.(created.task);
				return taskId;
			}
			if (explicitTargetOtherWorkspaceId) {
				const createdTaskCard = createBacklogTaskCardsInOtherProject(
					explicitTargetOtherWorkspaceId,
					[
						{
							prompt,
							title,
							taskSubtitle: options?.taskSubtitleOverride ?? newTaskSubtitle,
							taskDescription: options?.taskDescriptionOverride ?? newTaskDescription,
							backlogTaskStartReadinessConditionsText:
								options?.backlogTaskStartReadinessConditionsTextOverride ??
								newBacklogTaskStartReadinessConditionsText,
						},
					],
					baseRef,
					useNativeChat,
				)?.[0];
				if (!createdTaskCard) {
					return null;
				}
				options?.onNewTaskCardPreparedForRuntimeCreationSubmission?.(createdTaskCard);
				if (!explicitTaskName) {
					backfillSuggestedTaskTitleForTaskCardCreatedInOtherProject(
						explicitTargetOtherWorkspaceId,
						createdTaskCard.id,
						prompt,
						createdTaskCard.title,
						createdTaskCard,
					);
				}
				trackTaskCreated({
					selected_agent_id: toTelemetrySelectedAgentId(newTaskAgentId ?? taskCreationDefaultAgentId),
					start_in_plan_mode: newTaskStartInPlanMode,
					prompt_character_count: prompt.length,
				});
				resetNewTaskFormAfterTaskCardsCreatedInOtherProject(explicitTargetOtherWorkspaceId, options, baseRef);
				return createdTaskCard.id;
			}
			const runtimeAllocatedTaskIds = takeRuntimeAllocatedTaskIdsForNewTaskCardsOrExplainWhyTaskCreationIsBlocked(
				currentProjectId,
				1,
			);
			const runtimeAllocatedTaskId = runtimeAllocatedTaskIds?.[0];
			if (!runtimeAllocatedTaskId) {
				return null;
			}
			const created = addTaskToColumnWithResult(
				board,
				"backlog",
				{
					title,
					taskSubtitle: options?.taskSubtitleOverride ?? newTaskSubtitle,
					taskDescription: options?.taskDescriptionOverride ?? newTaskDescription,
					backlogTaskStartReadinessConditionsText:
						options?.backlogTaskStartReadinessConditionsTextOverride ??
						newBacklogTaskStartReadinessConditionsText,
					prompt,
					startInPlanMode: newTaskStartInPlanMode,
					taskAgentPermissionMode: newTaskAgentPermissionMode,
					codexReasoningEffortOverride: newTaskCodexReasoningEffortOverride,
					taskConversationMode: newTaskConversationMode,
					images: newTaskImages,
					agentId: useNativeChat ? selectedAgentIdForCreation : newTaskAgentId,
					initialSessionTransport: useNativeChat ? selectedChatTransport : undefined,
					// 用户没在建卡对话框里挑 agent 时 newTaskAgentId 是空的，这张卡会跑工作区默认 agent。
					// 会话通道要不要固化看的正是「实际会跑哪个 agent」，所以工作区默认也得一起下沉到域层。
					workspaceDefaultAgentIdForNewTasks: taskCreationDefaultAgentId ?? undefined,
					ompAgentSessionTransportForNewTasks,
					terminalAgentModelOverrideSettings: newTaskTerminalAgentModelOverrideSettings,
					taskAgentSessionInitialization: newTaskAgentSessionInitialization,
					baseRef,
					worktreeMode: newTaskWorktreeMode,
				},
				runtimeAllocatedTaskId,
			);
			options?.onNewTaskCardPreparedForRuntimeCreationSubmission?.(created.task);
			recordWebUiBoardMutationInitiatorForTaskCardsChangedBetweenBoards({
				boardBeforeMutation: board,
				boardAfterMutation: created.board,
				boardMutationInitiator: "web_ui_user_gesture",
			});
			setBoard(created.board);
			// cf427：乐观插入之外立刻让 runtime 落盘，启动 agent 前等它确认（见该登记模块顶部注释）。
			if (currentProjectId) {
				beginPersistingNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart({
					workspaceId: currentProjectId,
					newBacklogTaskCardsCreatedFromWebUi: [created.task],
					boardMutationInitiatorOfNewBacklogTaskCards: "web_ui_user_gesture",
				});
			}
			if (!explicitTaskName) {
				backfillSuggestedTaskTitleForCreatedTask(created.task.id, prompt, created.task.title, created.task);
			}
			writeMostRecentlyUsedTaskCreateBaseRefForProject(currentProjectId, baseRef);
			trackTaskCreated({
				selected_agent_id: toTelemetrySelectedAgentId(newTaskAgentId ?? taskCreationDefaultAgentId),
				start_in_plan_mode: newTaskStartInPlanMode,
				prompt_character_count: prompt.length,
			});
			if (options?.preserveFormUntilCreationConfirmed) return created.task.id;
			setNewTaskName("");
			setNewTaskSubtitle("");
			setNewTaskDescription("");
			setNewBacklogTaskStartReadinessConditionsText("");
			setNewTaskPrompt("");
			setNewTaskImages([]);
			setNewTaskCodexReasoningEffortOverride(undefined);
			setNewTaskStartInPlanMode(options?.keepDialogOpen ? newTaskStartInPlanMode : newTaskStartInPlanModeByDefault);
			setNewTaskAgentPermissionMode(
				options?.keepDialogOpen ? newTaskAgentPermissionMode : newTaskAgentPermissionModeByDefault,
			);
			// 会话模式没有全局默认档（恒 operational 缺省），keepDialogOpen 时保留当前选择，
			// 与 worktreeMode 的「连续建同类卡」语义一致。
			if (!options?.keepDialogOpen) setNewTaskUsesNativeChat(undefined);
			setNewTaskConversationMode(options?.keepDialogOpen ? newTaskConversationMode : "operational");
			// 刚用掉的那条 ref 就是这个项目新的默认值（上面已写进记忆），所以两条路径都设回 baseRef。
			// 不能沿用「关掉对话框就复位成 resolvedDefaultCreateTaskBranchRef」：那是闭包里捕获的旧值，
			// 偏好 store 的乐观发布不保证在同一帧内把它重算出来，于是刚记住的选择会闪回旧默认。
			setNewTaskBranchRef(baseRef);
			setNewTaskWorktreeMode(options?.keepDialogOpen ? newTaskWorktreeMode : "branch");
			setNewTaskAgentId(undefined);
			setNewTaskTerminalAgentModelOverrideSettings(undefined);
			setNewTaskAgentSessionInitialization(undefined);
			if (!options?.keepDialogOpen) {
				setTaskCreationTargetWorkspaceIdPinnedInBoardScope(null);
				setIsInlineTaskCreateOpen(false);
			}
			return created.task.id;
		},
		[
			taskCreationTargetWorkspaceId,
			backfillSuggestedTaskTitleForCreatedTask,
			backfillSuggestedTaskTitleForTaskCardCreatedInOtherProject,
			createBacklogTaskCardsInOtherProject,
			resetNewTaskFormAfterTaskCardsCreatedInOtherProject,
			resolvedDefaultCreateTaskBranchRefForCreationTarget,
			taskCreationTargetOtherProjectWorkspaceId,
			board,
			isNewTaskStartInPlanModeDefaultLoaded,
			isInlineTaskCreateOpen,
			liveTaskCreationTargetAvailability,
			newTaskAgentId,
			selectedAgentIdForCreation,
			selectedChatTransport,
			newTaskBranchRef,
			newTaskTerminalAgentModelOverrideSettings,
			newTaskAgentSessionInitialization,
			newTaskImages,
			// 全局默认只在建卡那一刻固化，所以必须进依赖：漏掉它时闭包会一直捕获旧通道，
			// 用户在设置页切换后新建的卡仍被写成切换前的值。
			ompAgentSessionTransportForNewTasks,
			newTaskName,
			newTaskSubtitle,
			newTaskDescription,
			newBacklogTaskStartReadinessConditionsText,
			newTaskPrompt,
			newTaskCodexReasoningEffortOverride,
			newTaskAgentPermissionMode,
			newTaskAgentPermissionModeByDefault,
			mayUseNativeChat,
			newTaskUsesNativeChat,
			newTaskConversationMode,
			newTaskStartInPlanMode,
			newTaskStartInPlanModeByDefault,
			resolvedDefaultTaskBranchRef,
			newTaskWorktreeMode,
			taskCreationDefaultAgentId,
			currentProjectId,
			setBoard,
			setNewTaskAgentId,
		],
	);

	const handleTaskEditorCreationCardPersisted = useCallback(
		(workspaceId: string, card: BoardCard, suggestTitle: boolean) => {
			writeMostRecentlyUsedTaskCreateBaseRefForProject(workspaceId, card.baseRef);
			taskMessageDraftSession.recordTaskCreated(
				{
					workspaceId,
					taskId: card.id,
					taskCreatedAtEpochMs: card.createdAt,
					conversationSessionId: card.id,
				},
				card.title,
			);
			if (workspaceId !== currentProjectId) onTaskCardsCreatedInOtherProject?.(workspaceId, 1);
			if (suggestTitle) {
				void showUnconfiguredTaskNamingNotice();
				void requestAutomaticTaskNameBackfill(workspaceId, card).catch(() => {
					/* 落盘已确认，原名称继续有效。 */
				});
			}
			trackTaskCreated({
				selected_agent_id: toTelemetrySelectedAgentId(card.agentId ?? taskCreationDefaultAgentId),
				start_in_plan_mode: card.startInPlanMode,
				prompt_character_count: card.prompt.length,
			});
		},
		[currentProjectId, onTaskCardsCreatedInOtherProject, taskCreationDefaultAgentId],
	);
	const handleCreateTasks = useCallback(
		(prompts: string[], options?: TaskEditorSubmitOptions): string[] => {
			if (!isNewTaskStartInPlanModeDefaultLoaded && !isInlineTaskCreateOpen) {
				return [];
			}
			const validPrompts = prompts.map((p) => p.trim()).filter(Boolean);
			if (validPrompts.length === 0) {
				return [];
			}
			const baseRef =
				newTaskBranchRef ||
				(taskCreationTargetOtherProjectWorkspaceId
					? resolvedDefaultCreateTaskBranchRefForCreationTarget
					: resolvedDefaultTaskBranchRef);
			if (!baseRef) {
				return [];
			}
			const useNativeChat = mayUseNativeChat && (options?.usesNativeChat ?? newTaskUsesNativeChat ?? false);
			if (taskCreationTargetOtherProjectWorkspaceId) {
				const createdTaskCards = createBacklogTaskCardsInOtherProject(
					taskCreationTargetOtherProjectWorkspaceId,
					validPrompts.map((prompt) => ({ prompt })),
					baseRef,
					useNativeChat,
				);
				if (!createdTaskCards) {
					return [];
				}
				for (const prompt of validPrompts) {
					trackTaskCreated({
						selected_agent_id: toTelemetrySelectedAgentId(newTaskAgentId ?? taskCreationDefaultAgentId),
						start_in_plan_mode: newTaskStartInPlanMode,
						prompt_character_count: prompt.length,
					});
				}
				resetNewTaskFormAfterTaskCardsCreatedInOtherProject(
					taskCreationTargetOtherProjectWorkspaceId,
					options,
					baseRef,
				);
				return createdTaskCards.map((createdTaskCard) => createdTaskCard.id);
			}
			const runtimeAllocatedTaskIds = takeRuntimeAllocatedTaskIdsForNewTaskCardsOrExplainWhyTaskCreationIsBlocked(
				currentProjectId,
				validPrompts.length,
			);
			if (!runtimeAllocatedTaskIds) {
				return [];
			}
			const createdTaskIds: string[] = [];
			let updatedBoard = board;
			for (const [promptIndex, prompt] of validPrompts.entries()) {
				const runtimeAllocatedTaskId = runtimeAllocatedTaskIds[promptIndex];
				if (!runtimeAllocatedTaskId) {
					break;
				}
				const created = addTaskToColumnWithResult(
					updatedBoard,
					"backlog",
					{
						prompt,
						backlogTaskStartReadinessConditionsText: newBacklogTaskStartReadinessConditionsText,
						startInPlanMode: newTaskStartInPlanMode,
						taskAgentPermissionMode: newTaskAgentPermissionMode,
						codexReasoningEffortOverride: newTaskCodexReasoningEffortOverride,
						taskConversationMode: newTaskConversationMode,
						images: newTaskImages,
						agentId: useNativeChat ? selectedAgentIdForCreation : newTaskAgentId,
						initialSessionTransport: useNativeChat ? selectedChatTransport : undefined,
						// 同 handleCreateTask：agentId 留空的卡片跑的是工作区默认 agent，固化判据要看它。
						workspaceDefaultAgentIdForNewTasks: taskCreationDefaultAgentId ?? undefined,
						ompAgentSessionTransportForNewTasks,
						terminalAgentModelOverrideSettings: newTaskTerminalAgentModelOverrideSettings,
						baseRef,
						worktreeMode: newTaskWorktreeMode,
					},
					runtimeAllocatedTaskId,
				);
				updatedBoard = created.board;
				createdTaskIds.push(created.task.id);
			}
			recordWebUiBoardMutationInitiatorForTaskCardsChangedBetweenBoards({
				boardBeforeMutation: board,
				boardAfterMutation: updatedBoard,
				boardMutationInitiator: "web_ui_user_gesture",
			});
			setBoard(updatedBoard);
			// 同 handleCreateTask：一次请求落盘整批新卡，顺序取本地 backlog 列自上而下的顺序。
			if (currentProjectId && createdTaskIds.length > 0) {
				const createdTaskIdSet = new Set(createdTaskIds);
				beginPersistingNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart({
					workspaceId: currentProjectId,
					newBacklogTaskCardsCreatedFromWebUi:
						updatedBoard.columns
							.find((column) => column.id === "backlog")
							?.cards.filter((card) => createdTaskIdSet.has(card.id)) ?? [],
					boardMutationInitiatorOfNewBacklogTaskCards: "web_ui_user_gesture",
				});
			}
			writeMostRecentlyUsedTaskCreateBaseRefForProject(currentProjectId, baseRef);
			for (const prompt of validPrompts) {
				trackTaskCreated({
					selected_agent_id: toTelemetrySelectedAgentId(newTaskAgentId ?? taskCreationDefaultAgentId),
					start_in_plan_mode: newTaskStartInPlanMode,
					prompt_character_count: prompt.length,
				});
			}
			setNewTaskName("");
			setNewTaskSubtitle("");
			setNewTaskDescription("");
			setNewBacklogTaskStartReadinessConditionsText("");
			setNewTaskPrompt("");
			setNewTaskImages([]);
			setNewTaskCodexReasoningEffortOverride(undefined);
			setNewTaskStartInPlanMode(options?.keepDialogOpen ? newTaskStartInPlanMode : newTaskStartInPlanModeByDefault);
			setNewTaskAgentPermissionMode(
				options?.keepDialogOpen ? newTaskAgentPermissionMode : newTaskAgentPermissionModeByDefault,
			);
			// 会话模式没有全局默认档（恒 operational 缺省），keepDialogOpen 时保留当前选择，
			// 与 worktreeMode 的「连续建同类卡」语义一致。
			if (!options?.keepDialogOpen) setNewTaskUsesNativeChat(undefined);
			setNewTaskConversationMode(options?.keepDialogOpen ? newTaskConversationMode : "operational");
			// 刚用掉的那条 ref 就是这个项目新的默认值（上面已写进记忆），所以两条路径都设回 baseRef。
			// 不能沿用「关掉对话框就复位成 resolvedDefaultCreateTaskBranchRef」：那是闭包里捕获的旧值，
			// 偏好 store 的乐观发布不保证在同一帧内把它重算出来，于是刚记住的选择会闪回旧默认。
			setNewTaskBranchRef(baseRef);
			setNewTaskWorktreeMode(options?.keepDialogOpen ? newTaskWorktreeMode : "branch");
			setNewTaskAgentId(undefined);
			setNewTaskTerminalAgentModelOverrideSettings(undefined);
			setNewTaskAgentSessionInitialization(undefined);
			if (!options?.keepDialogOpen) {
				setTaskCreationTargetWorkspaceIdPinnedInBoardScope(null);
				setIsInlineTaskCreateOpen(false);
			}
			return createdTaskIds;
		},
		[
			createBacklogTaskCardsInOtherProject,
			resetNewTaskFormAfterTaskCardsCreatedInOtherProject,
			resolvedDefaultCreateTaskBranchRefForCreationTarget,
			taskCreationTargetOtherProjectWorkspaceId,
			board,
			isNewTaskStartInPlanModeDefaultLoaded,
			isInlineTaskCreateOpen,
			newTaskAgentId,
			selectedAgentIdForCreation,
			selectedChatTransport,
			newTaskBranchRef,
			newTaskTerminalAgentModelOverrideSettings,
			newTaskImages,
			// 同 handleCreateTask：全局默认只在建卡那一刻固化，漏进依赖会让批量建卡整批写成旧通道。
			ompAgentSessionTransportForNewTasks,
			newTaskCodexReasoningEffortOverride,
			newTaskAgentPermissionMode,
			newTaskAgentPermissionModeByDefault,
			mayUseNativeChat,
			newTaskUsesNativeChat,
			newTaskConversationMode,
			newBacklogTaskStartReadinessConditionsText,
			newTaskStartInPlanMode,
			newTaskStartInPlanModeByDefault,
			resolvedDefaultTaskBranchRef,
			newTaskWorktreeMode,
			taskCreationDefaultAgentId,
			currentProjectId,
			setBoard,
			setNewTaskAgentId,
		],
	);

	// Board Scope 往其他项目「建卡并启动 / 建卡、启动并打开」：建卡同上，随后等落盘确认、直接对那个项目发启动命令。
	// 目标在建卡前取（建卡会复位表单与钉住的目标）。当前项目的这三条入口仍走 App 的启动队列（use-task-start-actions）。
	const handleCreateAndStartTaskInOtherProject = useCallback(
		(options?: TaskEditorSubmitOptions): string | null => {
			const targetWorkspaceId = taskCreationTargetOtherProjectWorkspaceId;
			const createdTaskId = handleCreateTask(options);
			if (targetWorkspaceId && createdTaskId) {
				startTaskCardsCreatedInOtherProjectAfterRuntimePersistence(targetWorkspaceId, [createdTaskId]);
			}
			return createdTaskId;
		},
		[
			handleCreateTask,
			startTaskCardsCreatedInOtherProjectAfterRuntimePersistence,
			taskCreationTargetOtherProjectWorkspaceId,
		],
	);
	const handleCreateAndStartTasksInOtherProject = useCallback(
		(prompts: string[], options?: TaskEditorSubmitOptions): string[] => {
			const targetWorkspaceId = taskCreationTargetOtherProjectWorkspaceId;
			const createdTaskIds = handleCreateTasks(prompts, options);
			if (targetWorkspaceId && createdTaskIds.length > 0) {
				startTaskCardsCreatedInOtherProjectAfterRuntimePersistence(targetWorkspaceId, createdTaskIds);
			}
			return createdTaskIds;
		},
		[
			handleCreateTasks,
			startTaskCardsCreatedInOtherProjectAfterRuntimePersistence,
			taskCreationTargetOtherProjectWorkspaceId,
		],
	);
	const handleCreateStartAndOpenTaskInOtherProject = useCallback(
		(options?: TaskEditorSubmitOptions): string | null => {
			const targetWorkspaceId = taskCreationTargetOtherProjectWorkspaceId;
			const createdTaskId = handleCreateTask(options);
			if (targetWorkspaceId && createdTaskId) {
				startTaskCardsCreatedInOtherProjectAfterRuntimePersistence(targetWorkspaceId, [createdTaskId], {
					openTaskAfterStart: true,
				});
			}
			return createdTaskId;
		},
		[
			handleCreateTask,
			startTaskCardsCreatedInOtherProjectAfterRuntimePersistence,
			taskCreationTargetOtherProjectWorkspaceId,
		],
	);

	const resetTaskEditorState = useCallback(() => {
		taskEditorSessionIdentityRef.current = Symbol("reset-task-editor-session");
		preservedTaskEditorSubmissionRef.current = null;
		setNewTaskName("");
		setNewTaskSubtitle("");
		setNewTaskDescription("");
		setNewBacklogTaskStartReadinessConditionsText("");
		setIsInlineTaskCreateOpen(false);
		setTaskCreationTargetWorkspaceIdPinnedInBoardScope(null);
		setEditingTaskId(null);
		setEditingTaskCardInOtherProject(null);
		setEditTaskFormSeededFromSavedDraftAt(null);

		setNewTaskPrompt("");
		setNewTaskStartInPlanMode(newTaskStartInPlanModeByDefault);
		setNewTaskAgentPermissionMode(newTaskAgentPermissionModeByDefault);
		setNewTaskCodexReasoningEffortOverride(undefined);
		setNewTaskUsesNativeChat(undefined);
		setNewTaskConversationMode("operational");

		setEditTaskPrompt("");
		setEditTaskStartInPlanMode(false);
		setEditTaskAgentPermissionMode(DEFAULT_TASK_AGENT_PERMISSION_MODE);
		setEditTaskCodexReasoningEffortOverride(undefined);
		setEditTaskConversationMode("operational");
		setEditTaskImages([]);
		setEditTaskBranchRef("");
		setEditTaskAgentId(undefined);
		setEditTaskTerminalAgentModelOverrideSettings(undefined);
		setNewTaskImages([]);
		setNewTaskWorktreeMode("branch");
		setNewTaskAgentId(undefined);
		setNewTaskTerminalAgentModelOverrideSettings(undefined);
		setNewTaskAgentSessionInitialization(undefined);
	}, [newTaskAgentPermissionModeByDefault, newTaskStartInPlanModeByDefault, setEditingTaskCardInOtherProject]);

	const handleResumeSuspendedTaskEditor = useCallback(() => {
		const seed = suspendedTaskEditorSeed;
		if (!seed) return;
		if (seed.kind === "edit") {
			handleOpenEditTaskCardInOtherProject(seed.workspaceId, seed.taskCard);
			return;
		}
		suspendCurrentTaskEditDraft(false);
		taskEditorSessionIdentityRef.current = Symbol("resumed-create-task-editor-session");
		setTaskEditorOpeningRequestIdentity(taskEditorSessionIdentityRef.current);
		preservedTaskEditorSubmissionRef.current = null;
		setEditingTaskId(null);
		setEditingTaskCardInOtherProject(null);
		setTaskEditorSessionWorkspaceId(seed.sessionWorkspaceId);
		setTaskEditorDefaultAgentIdAtSessionOpen(seed.defaultAgentId);
		setTaskCreationTargetWorkspaceIdPinnedInBoardScope(seed.workspaceId);
		const values = seed.formValues;
		setNewTaskName(values.taskTitleOverride ?? "");
		setNewTaskSubtitle(values.taskSubtitle ?? "");
		setNewTaskDescription(values.taskDescription ?? "");
		setNewBacklogTaskStartReadinessConditionsText(values.backlogTaskStartReadinessConditionsText ?? "");
		setNewTaskPrompt(values.prompt);
		setNewTaskImages(values.images.map((image) => ({ ...image })));
		setNewTaskStartInPlanMode(values.startInPlanMode);
		setNewTaskAgentPermissionMode(values.taskAgentPermissionMode ?? newTaskAgentPermissionModeByDefault);
		setNewTaskCodexReasoningEffortOverride(values.codexReasoningEffortOverride);
		setNewTaskUsesNativeChat(seed.nativeChatPreference);
		setNewTaskConversationMode(values.taskConversationMode ?? "operational");
		setNewTaskBranchRef(values.branchRef);
		setNewTaskWorktreeMode(values.worktreeMode ?? "branch");
		setNewTaskAgentId(values.agentId);
		restoredTaskCreationDraftModelSettingsAwaitingFirstEffectRef.current = true;
		setNewTaskTerminalAgentModelOverrideSettings(values.terminalAgentModelOverrideSettings);
		setNewTaskAgentSessionInitialization(values.taskAgentSessionInitialization);
		setIsInlineTaskCreateOpen(true);
	}, [
		suspendedTaskEditorSeed,
		suspendCurrentTaskEditDraft,
		handleOpenEditTaskCardInOtherProject,
		setEditingTaskCardInOtherProject,
		newTaskAgentPermissionModeByDefault,
	]);

	return {
		editingTaskSnapshot: editTaskCardTheFormWasSeededFromRef.current,
		taskEditorOpeningRequestIdentity,
		suspendedTaskEditorTitle: suspendedTaskEditorSeed
			? suspendedTaskEditorSeed.kind === "create"
				? "新建任务草稿"
				: suspendedTaskEditorSeed.taskCard.title
			: null,
		handleResumeSuspendedTaskEditor,
		handleTaskEditorCreationCardPersisted,
		isInlineTaskCreateOpen,
		taskEditorSessionWorkspaceId,
		taskEditorDefaultAgentId,
		newTaskName,
		newTaskSubtitle,
		newTaskDescription,
		newBacklogTaskStartReadinessConditionsText,
		setNewTaskName,
		setNewTaskSubtitle,
		setNewTaskDescription,
		setNewBacklogTaskStartReadinessConditionsText,
		newTaskPrompt,
		setNewTaskPrompt,
		newTaskImages,
		setNewTaskImages,
		newTaskStartInPlanMode,
		setNewTaskStartInPlanMode,
		newTaskCodexReasoningEffortOverride,
		newTaskAgentPermissionMode,
		setNewTaskAgentPermissionMode,
		setNewTaskCodexReasoningEffortOverride,
		newTaskUsesNativeChat,
		newTaskConversationMode,
		setNewTaskUsesNativeChat,
		setNewTaskConversationMode,
		isNewTaskStartInPlanModeDisabled,
		newTaskBranchRef,
		setNewTaskBranchRef,
		newTaskWorktreeMode,
		setNewTaskWorktreeMode,
		newTaskAgentId,
		setNewTaskAgentId,
		newTaskTerminalAgentModelOverrideSettings,
		setNewTaskTerminalAgentModelOverrideSettings: updateNewTaskTerminalAgentModelOverrideSettings,
		newTaskAgentSessionInitialization,
		setNewTaskAgentSessionInitialization,
		editingTaskId,
		editTaskName,
		editTaskSubtitle,
		editTaskDescription,
		editBacklogTaskStartReadinessConditionsText,
		setEditTaskName,
		setEditTaskSubtitle,
		setEditTaskDescription,
		setEditBacklogTaskStartReadinessConditionsText,
		editTaskPrompt,
		setEditTaskPrompt,
		editTaskImages,
		setEditTaskImages,
		editTaskStartInPlanMode,
		setEditTaskStartInPlanMode,
		editTaskCodexReasoningEffortOverride,
		editTaskAgentPermissionMode,
		editTaskAgentPermissionModeExplicitlySelected,
		setEditTaskAgentPermissionMode: setEditTaskAgentPermissionModeFromUser,
		setEditTaskCodexReasoningEffortOverride,
		editTaskConversationMode,
		setEditTaskConversationMode,
		isEditTaskStartInPlanModeDisabled,
		editTaskBranchRef,
		setEditTaskBranchRef,
		editTaskWorktreeMode,
		setEditTaskWorktreeMode,
		editTaskAgentId,
		setEditTaskAgentId,
		editTaskTerminalAgentModelOverrideSettings,
		setEditTaskTerminalAgentModelOverrideSettings,
		editTaskAgentSessionInitialization,
		setEditTaskAgentSessionInitialization,
		handleOpenCreateTask,
		handleCancelCreateTask,
		editTaskFormSeededFromSavedDraftAt,
		handleRevertEditTaskFormToSavedTaskContent,
		handleAdoptPromotedTaskEditDraft,
		handleOpenEditTask,
		handleOpenEditTaskCardInOtherProject,
		editTaskWorkspaceId,
		editTaskTargetWorkspaceId,
		handleSelectEditTaskTargetProject,
		editTaskBranchOptionsForEditTarget,
		taskCreationTargetWorkspaceId,
		taskCreationTargetOtherProjectWorkspaceId,
		handleOpenCreateTaskInBoardScope,
		handleSelectTaskCreationTargetProject: pinTaskCreationTargetProject,
		creationTargetBranchLoad,
		createTaskBranchOptionsForCreationTarget,
		resolvedDefaultCreateTaskBranchRefForCreationTarget,
		rememberedTaskCreateBaseRefForCreationTargetOtherProject,
		repositoryDefaultBranchRefOfCreationTargetOtherProject:
			gitRepositoryInfoOfTaskCreationTargetOtherProject?.defaultBranch ?? null,
		handleCreateAndStartTaskInOtherProject,
		handleCreateAndStartTasksInOtherProject,
		handleCreateStartAndOpenTaskInOtherProject,
		handleCancelEditTask,
		handleSaveEditedTask,
		handleSaveAndStartEditedTask,
		handleSaveTaskTitle,
		handleCreateTask,
		handleCreateTasks,
		resetTaskEditorState,
	};
}
