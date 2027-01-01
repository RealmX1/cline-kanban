import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as RadixSwitch from "@radix-ui/react-switch";
import {
	getRuntimeAgentCatalogEntry,
	isRuntimeAgentLaunchSupported,
	RUNTIME_LAUNCH_SUPPORTED_AGENT_IDS,
} from "@runtime-agent-catalog";
import {
	getNativeChatTransport,
	isNativeChatTransport,
	shouldDefaultToNativeChat,
} from "@runtime-agent-session-transport-selection";
import type { KanbanBoardCardWorkUnitQualifiedReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { isTaskCardMainSessionNeverSuccessfullyLaunched } from "@runtime-session-activity";
import { doesTaskCardAllowEmptyPrompt, incompatibleTaskStartupSettings } from "@runtime-task-state";
import type { WebUiUserDecisionClientCharacteristics } from "@runtime-work-unit-relation-assertion-write-api-contract";
import type { ReferenceRelationModelingDraft } from "@runtime-work-unit-relation-modeling-api-contract";
import { ArrowBigUp, ArrowLeft, ChevronDown, Command, CornerDownLeft, List, Option, Plus, X } from "lucide-react";
import type { Dispatch, ReactElement, SetStateAction } from "react";
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { BacklogStartupAgentPicker } from "@/components/backlog-startup-agent-picker";
import type { BranchSelectOption } from "@/components/branch-select-dropdown";
import { BranchSelectDropdown } from "@/components/branch-select-dropdown";
import {
	CreationWorkbenchContextControl,
	CreationWorkbenchStartupSettings,
} from "@/components/creation-workbench-startup-settings";
import { ReferenceRelationModelingEditor } from "@/components/detail-panels/reference-relation-modeling-editor";
import { DiscardTaskCreateConfirmDialog } from "@/components/discard-task-create-confirm-dialog";
import {
	type FloatingFormSubmissionStageSeed,
	useFloatingFormSubmissionProgress,
} from "@/components/floating-form-submission-progress";
import { NonModalFloatingFormWindow } from "@/components/non-modal-floating-form-window";
import {
	type NonModalFloatingFormOwnershipSnapshot,
	useNonModalFloatingFormWindowSession,
} from "@/components/non-modal-floating-form-window-host-provider";
import { taskEditorProjectAssignmentAutomaticAnalysisSwitchAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import type { TaskTerminalAgentModelOverrideSettingsChangeOptions } from "@/components/task-agent-model-picker";
import type { TaskAgentSessionInitializationIncompleteReason } from "@/components/task-agent-session-initialization-control";
import { TaskConversationModeControl } from "@/components/task-conversation-mode-control";
import type { TaskCreationDraftSeed } from "@/components/task-creation-draft-seed";
import { useTaskCreationTargetLiveAvailability } from "@/components/task-creation-target-live-availability";
import {
	type TaskCreationTargetProjectField,
	TaskCreationTargetProjectFieldControl,
} from "@/components/task-creation-target-project-field";
import {
	type TaskEditDraftComparableValues,
	TaskEditDraftRecoveryNotice,
} from "@/components/task-edit-draft-recovery-notice";
import {
	TaskEditorHiddenSettingsManager,
	TaskEditorSettingGroup,
	TaskEditorSettingPresentationProvider,
} from "@/components/task-editor-setting-groups";
import { TaskNameInputWithAiSuggestions } from "@/components/task-name-input-with-ai-suggestions";
import { TaskProjectAssignmentDecisionDialog } from "@/components/task-project-assignment-preflight-host";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { TaskWorktreeModeControl } from "@/components/task-worktree-mode-control";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter } from "@/components/ui/dialog";
import type { TaskEditDraft } from "@/hooks/task-edit-drafts";
import { startupFieldsBeforeEdit } from "@/hooks/task-edit-drafts";
import {
	FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS,
	useFormPrimaryActionSubmitKeyboardShortcut,
} from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import {
	type TaskBranchLoad,
	useGitRepositoryInfoOfOtherProjectForTaskEditorDialog,
} from "@/hooks/use-git-repository-info-of-other-project-for-task-editor-dialog";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useReferenceRelationModelingEditor } from "@/hooks/use-reference-relation-modeling-editor";
import { buildTaskBranchOptions, resolveDefaultTaskBranchRef } from "@/hooks/use-task-branch-options";
import { useTaskEditorClipboardTaskReference } from "@/hooks/use-task-editor-clipboard-task-reference";
import { invalidateDirectlyRelatedTaskPreviewCacheForTask } from "@/runtime/directly-related-task-preview-query";
import { createBacklogTaskCardOnOwningPeerKanbanInstance } from "@/runtime/peer-kanban-instance-backlog-task-creation-query";
import { ensureOneRuntimeAllocatedTaskIdReadyForTaskEditorSubmission } from "@/runtime/runtime-allocated-task-id-prefetch-pool-for-new-web-ui-task-cards";
import { fetchCodexChatAvailability, fetchNativeChatAvailability } from "@/runtime/runtime-config-query";
import { readTaskEditorCreationSubmissionStatus } from "@/runtime/task-editor-creation-submission-query";
import type {
	RuntimeAgentDefinition,
	RuntimeAgentId,
	RuntimeAgentSessionTransport,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskConversationMode,
	RuntimeTaskTerminalAgentModelOverrideSettings,
	RuntimeTaskWorktreeMode,
	TaskEditorCreationSubmissionStatus,
} from "@/runtime/types";
import {
	useTaskCreateDialogPrimaryStartActionPreference,
	useTaskProjectAssignmentAutomaticAnalysisEnabledPreference,
} from "@/runtime/use-user-interface-preferences-shared-across-browser-origins";
import { readEffectiveUserInterfacePreferenceValue } from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";
import {
	collectWebUiUserDecisionClientCharacteristicsFromTriggeringUserGestureEvent,
	type TriggeringExplicitUserGestureEvent,
} from "@/runtime/work-unit-relation-assertion-write-query";
import { startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime } from "@/state/task-card-action-commands-for-any-workspace";
import {
	clearConfirmedPendingTaskEditorCreationSubmission,
	codexBatchSettingsSchema,
	confirmTaskEditorCreationCardPersistence,
	type PendingTaskEditorCreationSubmission,
	readPendingTaskEditorCreationSubmission,
	savePendingTaskEditorCreationSubmission,
	taskEditorPendingCreationStorageKey,
} from "@/state/task-editor-creation-submission-browser-recovery";
import {
	forgetPeerKanbanInstanceCreationIdempotencyKey,
	reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey,
} from "@/state/task-editor-peer-kanban-instance-creation-idempotency-key";
import { taskMessageDraftSession } from "@/state/task-message-draft-session";
import {
	rememberTaskProjectAssignmentAnalysisAccepted,
	runTaskProjectAssignmentPreflight,
	type TaskProjectAssignmentDecisionRequest,
} from "@/state/task-project-assignment-preflight";
import { subscribeToTaskVisualizationBrowserEvents } from "@/stores/task-visualization-browser-bridge";
import { resolveAgentTerminalGeometryForTaskSessionSpawn } from "@/terminal/agent-terminal-geometry-for-task-session-spawn";
import type {
	BoardCard,
	NewTaskFieldsForOwningPeerKanbanInstanceCreation,
	TaskEditorSubmitOptions,
	TaskImage,
} from "@/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";
import { isMacPlatform, pasteShortcutLabel } from "@/utils/platform";
import { useDebouncedEffect } from "@/utils/react-use";
import { isBrowserOnTheSameMachineAsAgentRuntimeHostOfProject } from "@/utils/resolve-project-filesystem-access-route-for-browser";
import {
	overlayLiveTaskCreationTargetAvailability,
	resolveSelectedTaskCreationTargetUnavailableReason,
} from "@/utils/task-creation-target-selectable-projects";

type NativeChatAgentId = "codex" | "claude" | "antigravity";
function probeNativeChat(workspaceId: string, agentId: NativeChatAgentId) {
	const probe =
		agentId === "codex" ? fetchCodexChatAvailability(workspaceId) : fetchNativeChatAvailability(workspaceId, agentId);
	return probe.catch(() => "无法核实本机对话能力，请检查连接或选择终端。");
}

function resolveSelectedTargetProjectDisplayName(
	projectField: TaskCreationTargetProjectField | undefined,
	targetWorkspaceId: string | null,
	fallbackWorkspaceId: string | null,
): string | null {
	if (projectField?.taskCreationTargetProjectFieldPresentation === "target_project_selectable_in_board_scope") {
		const matched = projectField.selectableProjects.find((project) => project.workspaceId === targetWorkspaceId);
		if (matched?.projectName) {
			return matched.projectName;
		}
	} else if (projectField?.taskCreationTargetProjectFieldPresentation === "target_project_shown_read_only") {
		if (!targetWorkspaceId || !projectField.workspaceId || projectField.workspaceId === targetWorkspaceId) {
			return projectField.projectName;
		}
	}
	return targetWorkspaceId ?? fallbackWorkspaceId ?? null;
}

type TaskCreateStartAction = "start" | "start_and_open";

const DEFAULT_PRIMARY_START_ACTION: TaskCreateStartAction = "start";

/**
 * 关闭 New task 对话框前，用来判断「本次会话内是否改动过表单」的快照。
 * 基线在对话框打开那一刻捕获，关闭时与当前值逐字段比较，只认本次打开后的改动
 * 仅在 create 模式下用于二次确认；edit 模式关闭是存草稿而非丢弃，不走此守卫。
 */
export interface TaskCreateFormSnapshot {
	codexReasoningEffortOverride?: string;
	prompt: string;
	taskSubtitle?: string;
	taskDescription?: string;
	backlogTaskStartReadinessConditionsText?: string;
	/** 名字输入框。留空是常态（= 用描述推导），但用户敲进去的名字同样是「改动过表单」。 */
	taskName: string;
	/** 多任务模式下所有非空行 trim 后拼接；单任务模式为空串 */
	multiPromptContent: string;
	imageCount: number;
	startInPlanMode: boolean;
	taskAgentPermissionMode: RuntimeTaskAgentPermissionMode;
	usesNativeChat?: boolean;
	taskConversationMode: RuntimeTaskConversationMode;
	branchRef: string;
	worktreeMode: RuntimeTaskWorktreeMode;
	agentId: RuntimeAgentId | undefined;
	terminalAgentModelOverrideSettings: RuntimeTaskTerminalAgentModelOverrideSettings | undefined;
	taskAgentSessionInitialization?: RuntimeTaskAgentSessionInitialization;
	projectWorkspaceId?: string | null;
}

function isSameTerminalAgentModelOverrideSettings(
	left: RuntimeTaskTerminalAgentModelOverrideSettings | undefined,
	right: RuntimeTaskTerminalAgentModelOverrideSettings | undefined,
): boolean {
	return (left?.agentId ?? null) === (right?.agentId ?? null) && (left?.modelId ?? null) === (right?.modelId ?? null);
}

export function hasTaskCreateFormEdits(current: TaskCreateFormSnapshot, baseline: TaskCreateFormSnapshot): boolean {
	return (
		current.prompt.trim() !== baseline.prompt.trim() ||
		(current.taskSubtitle ?? "").trim() !== (baseline.taskSubtitle ?? "").trim() ||
		(current.taskDescription ?? "").trim() !== (baseline.taskDescription ?? "").trim() ||
		(current.backlogTaskStartReadinessConditionsText ?? "").trim() !==
			(baseline.backlogTaskStartReadinessConditionsText ?? "").trim() ||
		current.taskName.trim() !== baseline.taskName.trim() ||
		current.multiPromptContent !== baseline.multiPromptContent ||
		current.imageCount !== baseline.imageCount ||
		current.startInPlanMode !== baseline.startInPlanMode ||
		current.taskAgentPermissionMode !== baseline.taskAgentPermissionMode ||
		current.codexReasoningEffortOverride !== baseline.codexReasoningEffortOverride ||
		current.usesNativeChat !== baseline.usesNativeChat ||
		current.taskConversationMode !== baseline.taskConversationMode ||
		current.branchRef !== baseline.branchRef ||
		current.worktreeMode !== baseline.worktreeMode ||
		current.projectWorkspaceId !== baseline.projectWorkspaceId ||
		JSON.stringify(current.taskAgentSessionInitialization) !==
			JSON.stringify(baseline.taskAgentSessionInitialization) ||
		current.agentId !== baseline.agentId ||
		!isSameTerminalAgentModelOverrideSettings(
			current.terminalAgentModelOverrideSettings,
			baseline.terminalAgentModelOverrideSettings,
		)
	);
}

function ButtonShortcut({
	includeShift = false,
	modifier = "mod",
}: {
	includeShift?: boolean;
	modifier?: "mod" | "alt";
}): ReactElement {
	return (
		<span className="inline-flex items-center gap-0.5 ml-1.5" aria-hidden>
			{modifier === "alt" ? (
				isMacPlatform ? (
					<Option size={12} />
				) : (
					<span className="text-[10px] font-medium leading-none">Alt</span>
				)
			) : (
				<Command size={12} />
			)}
			{includeShift ? <ArrowBigUp size={12} /> : null}
			<CornerDownLeft size={12} />
		</span>
	);
}

/**
 * 本地草稿在停止输入这么久之后主动上抛一次。
 *
 * 这不是第二层去抖，而是崩溃兜底：正常的上抛时机是失焦 / 关闭 / 提交，但用户可能一口气
 * 敲很久都不失焦，期间浏览器崩溃就会丢掉全部内容。按「停顿」而非「固定周期」触发的好处是
 * ——匀速连续输入时它永远不会在中途触发（击键间隔远小于该窗口），因此不会给 `App` 贡献
 * 任何一次额外重渲；只有用户停下来思考时才落一次盘。
 */
const PROMPT_DRAFT_IDLE_PROPAGATION_DELAY_MS = 1_500;

function parseListItems(text: string): string[] {
	const lines = text.split("\n");
	const nonEmptyLines = lines.filter((line) => line.trim().length > 0);

	if (nonEmptyLines.length < 2) {
		return [];
	}

	const numberedRegex = /^\s*\d+[.)]\s+(.+)$/;
	const numberedItems = nonEmptyLines.map((line) => numberedRegex.exec(line));
	if (numberedItems.every((match) => match !== null)) {
		return numberedItems.map((match) => match[1]!.trim());
	}

	const bulletRegex = /^\s*[-*+•]\s+(.+)$/;
	const bulletItems = nonEmptyLines.map((line) => bulletRegex.exec(line));
	if (bulletItems.every((match) => match !== null)) {
		return bulletItems.map((match) => match[1]!.trim());
	}

	return [];
}

export function TaskEditorDialogForm({
	editingTaskSnapshot,
	suspendedTaskEditorTitle,
	onResumeSuspendedTaskEditor,
	open,
	onOpenChange,
	prompt,
	onPromptChange,
	taskSubtitle = "",
	taskDescription = "",
	backlogTaskStartReadinessConditionsText = "",
	onBacklogTaskStartReadinessConditionsTextChange,
	onTaskSubtitleChange,
	onTaskDescriptionChange,
	images,
	onImagesChange,
	onCreate,
	onCreateAndStart,
	onCreateMultiple: _onCreateMultiple,
	onCreateAndStartMultiple,
	onCreateStartAndOpen,
	startInPlanMode,
	onStartInPlanModeChange,
	taskAgentPermissionModeExplicitlySelected,
	taskAgentPermissionMode,
	onTaskAgentPermissionModeChange,
	codexReasoningEffortOverride,
	onCodexReasoningEffortOverrideChange,
	usesNativeChat: nativeChatPreference,
	taskConversationMode,
	onUsesNativeChatChange,
	onTaskConversationModeChange,
	startInPlanModeDisabled = false,
	workspaceId,
	branchRef,
	branchOptions,
	branchLoad,
	onBranchRefChange,
	taskCreateBaseRefRememberedForCurrentProject = null,
	repositoryDefaultBranchRef = null,
	rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists = null,
	resolvedDefaultTaskCreateBaseRef = null,
	worktreeMode,
	onWorktreeModeChange,
	agentId,
	onAgentIdChange,
	terminalAgentModelOverrideSettings,
	onTerminalAgentModelOverrideSettingsChange,
	agents,
	defaultAgentId,
	taskEditorMode = "create",
	creatingTaskName,
	onCreatingTaskNameChange,
	editorSessionWorkspaceId = workspaceId,
	editingTaskName = "",
	onEditingTaskNameChange,
	taskAgentSessionInitialization,
	onTaskAgentSessionInitializationChange,
	editingTaskId = null,
	editTaskFormSeededFromSavedDraftAt = null,
	onRevertEditTaskFormToSavedTaskContent,
	onAdoptPromotedTaskEditDraft,
	taskCreationTargetProjectField,
	onOpenCreatedTaskWithRelations,
	onTaskCreationCardPersisted,
	taskCreationDraftSeed,
	taskCreationSession,
}: {
	taskCreationSession?: NonModalFloatingFormOwnershipSnapshot["taskCreationSession"];
	editingTaskSnapshot?: BoardCard | null;
	openingRequestIdentity?: symbol;
	ompAgentSessionTransportForNewTasks?: RuntimeAgentSessionTransport;
	suspendedTaskEditorTitle?: string | null;
	onResumeSuspendedTaskEditor?: () => void;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	prompt: string;
	onPromptChange: (value: string) => void;
	taskSubtitle?: string;
	taskDescription?: string;
	backlogTaskStartReadinessConditionsText?: string;
	onBacklogTaskStartReadinessConditionsTextChange?: (text: string) => void;
	onTaskSubtitleChange?: (value: string) => void;
	onTaskDescriptionChange?: (value: string) => void;
	images: TaskImage[];
	onImagesChange: Dispatch<SetStateAction<TaskImage[]>>;
	onTaskCreationCardPersisted?: (workspaceId: string, card: BoardCard, suggestTitle: boolean) => void;
	onOpenCreatedTaskWithRelations?: (
		workspaceId: string,
		taskId: string,
		taskIncarnationCreatedAtEpochMs: number,
	) => void;
	onCreate: (options?: TaskEditorSubmitOptions) => string | null;
	onCreateAndStart?: (options?: TaskEditorSubmitOptions) => string | null;
	onCreateMultiple: (prompts: string[], options?: { keepDialogOpen?: boolean }) => string[];
	onCreateAndStartMultiple?: (prompts: string[], options?: { keepDialogOpen?: boolean }) => string[];
	onCreateStartAndOpen?: (options?: TaskEditorSubmitOptions) => string | null;
	startInPlanMode: boolean;
	onStartInPlanModeChange: (value: boolean) => void;
	taskAgentPermissionMode: RuntimeTaskAgentPermissionMode;
	taskAgentPermissionModeExplicitlySelected?: boolean;
	onTaskAgentPermissionModeChange: (value: RuntimeTaskAgentPermissionMode) => void;
	codexReasoningEffortOverride?: string;
	onCodexReasoningEffortOverrideChange?: (value: string | undefined) => void;
	usesNativeChat?: boolean;
	taskConversationMode: RuntimeTaskConversationMode;
	onUsesNativeChatChange?: (value: boolean | undefined) => void;
	onTaskConversationModeChange: (value: RuntimeTaskConversationMode) => void;
	startInPlanModeDisabled?: boolean;
	workspaceId: string | null;
	branchRef: string;
	branchOptions: BranchSelectOption[];
	branchLoad?: TaskBranchLoad | null;
	onBranchRefChange: (value: string) => void;
	/** 本项目上次成功建卡用的 ref（跨 origin 偏好里记的）。仅用于说明文案，不参与解析。 */
	taskCreateBaseRefRememberedForCurrentProject?: string | null;
	/** 仓库默认分支。用于「不记的话本该是它」这句提示与那个复位按钮。 */
	repositoryDefaultBranchRef?: string | null;
	/** 记忆值指向的分支已消失、因而被丢弃时的那个名字。 */
	rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists?: string | null;
	/**
	 * 建卡模式下自动解析出来的那个 base ref（`defaultCreateTaskBranchRef`）。
	 *
	 * 用来判定「下拉框现在显示的还是不是自动解析的结果」——用户手动改过之后，那两条解释来源的提示
	 * 就都不再成立。
	 */
	resolvedDefaultTaskCreateBaseRef?: string | null;
	worktreeMode: RuntimeTaskWorktreeMode;
	onWorktreeModeChange: (value: RuntimeTaskWorktreeMode) => void;
	agentId?: RuntimeAgentId | undefined;
	onAgentIdChange?: (value: RuntimeAgentId | undefined) => void;
	terminalAgentModelOverrideSettings?: RuntimeTaskTerminalAgentModelOverrideSettings | undefined;
	onTerminalAgentModelOverrideSettingsChange?: (
		value: RuntimeTaskTerminalAgentModelOverrideSettings | undefined,
		options?: TaskTerminalAgentModelOverrideSettingsChangeOptions,
	) => void;
	/** Agent definitions from runtimeConfig.agents — carries `installed` so the picker can grey out not-installed agents */
	agents?: RuntimeAgentDefinition[];
	/** Default agent ID from runtimeConfig.selectedAgentId, used to show "Default (AgentName)" in picker */
	defaultAgentId?: RuntimeAgentId | null;
	taskEditorMode?: "create" | "edit";
	creatingTaskName?: string;
	onCreatingTaskNameChange?: (value: string) => void;
	/** 本次打开时固定的草稿归属，不随目标选择或迁移后的物理位置变化。 */
	editorSessionWorkspaceId?: string | null;
	editingTaskName?: string;
	onEditingTaskNameChange?: (value: string) => void;
	taskAgentSessionInitialization?: RuntimeTaskAgentSessionInitialization;
	onTaskAgentSessionInitializationChange?: (value: RuntimeTaskAgentSessionInitialization | undefined) => void;
	/** edit 模式下正在编辑的任务 id。草稿通知栏按它取这张卡片的落败副本。 */
	editingTaskId?: string | null;
	/** 值 = 铺表单用的那份草稿的 savedAt；null = 表单就是任务本体，通知栏那一条不出现。 */
	editTaskFormSeededFromSavedDraftAt?: number | null;
	onRevertEditTaskFormToSavedTaskContent?: () => void;
	onAdoptPromotedTaskEditDraft?: (promotedDraft: TaskEditDraft) => void;
	/** 由当前项目或目标任务提供归属；全项目创建可选，其他情况只读。 */
	taskCreationTargetProjectField?: TaskCreationTargetProjectField;
	taskCreationDraftSeed?: TaskCreationDraftSeed | null;
}): ReactElement {
	// 逐字输入下沉到这里，不再每次按键都经 `onPromptChange` 打到 `App` 根节点。
	// 那条老路径会把 1566 行的 `App` 连同整棵卡片树一起重渲，是「在任务创建界面打字很卡」的主因。
	const [promptDraft, setPromptDraft] = useState(prompt);
	// 父层值发生了非本组件引起的变化（打开编辑另一张卡、create-more 重置、切回单任务模式等）
	// 时采纳它。渲染期直接 setState 是 React 官方的「随 prop 变化调整 state」写法，
	// 比 effect 少一次多余提交；父层回声（值与本地一致）会被 React 自动 bail out。
	const lastPromptFromParentRef = useRef(prompt);
	if (prompt !== lastPromptFromParentRef.current) {
		lastPromptFromParentRef.current = prompt;
		setPromptDraft(prompt);
	}
	// 组件在对话框关闭后仍保持挂载（`App` 无条件渲染 `<TaskEditorDialog open={...}/>`），
	// 所以本地草稿必须在关闭那一刻显式拉回父层当前值。create 路径下父层 `newTaskPrompt`
	// 本就是空串，提交 / Discard 关闭都不产生 prop 变化，上面那段「随 prop 变化调整 state」
	// 因此不会被触发；若不在这里对齐，已提交的文本会作为幽灵草稿留在本地 state 里，
	// 下次打开 New task 时原样重现（再点一次 Create 就是重复任务）。
	const previousDialogOpenStateRef = useRef(open);
	if (previousDialogOpenStateRef.current !== open) {
		previousDialogOpenStateRef.current = open;
		if (!open) {
			lastPromptFromParentRef.current = prompt;
			setPromptDraft(prompt);
		}
	}
	const propagatePromptDraft = useCallback(
		(nextPrompt: string) => {
			if (nextPrompt === lastPromptFromParentRef.current) {
				return;
			}
			lastPromptFromParentRef.current = nextPrompt;
			onPromptChange(nextPrompt);
		},
		[onPromptChange],
	);
	// 见 PROMPT_DRAFT_IDLE_PROPAGATION_DELAY_MS：停止输入后的崩溃兜底上抛。
	// `open` 守卫是必需的：底层 `react-use` 的 useTimeoutFn 只在卸载时清定时器，且每次渲染
	// 都会把最新闭包写进 callback ref。对话框关闭并不会取消已挂起的这一拍，于是「最后一次
	// 击键后 1.5 秒内提交」（点 Create / Cmd+Enter，textarea 不失焦）会让它在关闭之后才 fire，
	// 把已提交或已丢弃的文本重新写回父层。关闭后本地草稿已由上面的开关同步拉平，这里不再上抛。
	useDebouncedEffect(
		() => {
			if (!open || submissionInFlightRef.current) {
				return;
			}
			propagatePromptDraft(promptDraft);
		},
		PROMPT_DRAFT_IDLE_PROPAGATION_DELAY_MS,
		[open, promptDraft, propagatePromptDraft],
	);

	// 宿主保存创建名称，挂起后可与正文、设置一起恢复；独立调用方仍可使用本地状态。
	const [localNewTaskName, setLocalNewTaskName] = useState("");
	const newTaskName = creatingTaskName ?? localNewTaskName;
	const setNewTaskName = onCreatingTaskNameChange ?? setLocalNewTaskName;
	const taskName = taskEditorMode === "edit" ? editingTaskName : newTaskName;
	const setTaskName = taskEditorMode === "edit" ? (onEditingTaskNameChange ?? setNewTaskName) : setNewTaskName;
	const [mode, setMode] = useState<"single" | "multi">("single");
	const [createMore, setCreateMore] = useState(false);
	const [composerResetKey, setComposerResetKey] = useState(0);
	const [isPreparingAttachments, setIsPreparingAttachments] = useState(false);
	const attachmentPreparationPendingRef = useRef(false);
	const handleAttachmentPreparationPendingChange = useCallback((pending: boolean) => {
		attachmentPreparationPendingRef.current = pending;
		setIsPreparingAttachments(pending);
	}, []);
	const [taskPrompts, setTaskPrompts] = useState<string[]>([]);
	const inputRefs = useRef<(HTMLInputElement | null)[]>([]);
	const nextFocusIndexRef = useRef<number | null>(null);
	const _startInPlanModeId = useId();
	const createMoreId = useId();
	const automaticProjectAssignmentAnalysisId = useId();
	const [automaticProjectAssignmentAnalysisEnabled, setAutomaticProjectAssignmentAnalysisEnabled] =
		useTaskProjectAssignmentAutomaticAnalysisEnabledPreference();
	const [primaryStartAction, setPrimaryStartAction] = useTaskCreateDialogPrimaryStartActionPreference();
	const [isDiscardConfirmOpen, setIsDiscardConfirmOpen] = useState(false);

	// 只在「当前显示的正是被记住的那条 ref、且它确实偏离了仓库默认分支」时提示。两个条件都必要：
	// 用户当次手动改过下拉框就不该再说是记住的；记忆值恰好等于默认分支时提示只是噪声。
	const isShowingRememberedTaskCreateBaseRefHint =
		taskEditorMode === "create" &&
		!!taskCreateBaseRefRememberedForCurrentProject &&
		branchRef === taskCreateBaseRefRememberedForCurrentProject &&
		!!repositoryDefaultBranchRef &&
		branchRef !== repositoryDefaultBranchRef;

	// 「记忆的分支没了、已回落」这条同样只在建卡模式、且下拉框现在显示的确实就是那个回落结果时才成立。
	// 少了任一条件，它就会把编辑模式下卡片自己的 baseRef、或用户手动挑的分支，说成是自动回落的产物。
	const isShowingDiscardedRememberedTaskCreateBaseRefHint =
		taskEditorMode === "create" &&
		!!rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists &&
		!!resolvedDefaultTaskCreateBaseRef &&
		branchRef === resolvedDefaultTaskCreateBaseRef;

	// `useDeferredValue` 在这里是划算的，与「不要把它放在 hook / App 根节点」并不矛盾：
	// 双 commit 的代价完全取决于被重渲的子树大小。放根节点要把 51 个 hook 调用点付两遍；
	// 放这里，deferred 那一遍只重渲对话框内「检测到 N 项」这一小块提示。
	const deferredPromptDraft = useDeferredValue(promptDraft);
	const detectedItems = useMemo(() => parseListItems(deferredPromptDraft), [deferredPromptDraft]);
	const hasPromptDraftContent = useMemo(() => promptDraft.trim().length > 0, [promptDraft]);
	const validTaskCount = useMemo(() => taskPrompts.filter((p) => p.trim()).length, [taskPrompts]);
	const effectivePrimaryStartAction =
		onCreateStartAndOpen || primaryStartAction === "start" ? primaryStartAction : DEFAULT_PRIMARY_START_ACTION;
	const secondaryStartAction = effectivePrimaryStartAction === "start" ? "start_and_open" : "start";

	const [sessionInitializationIncompleteReason, setSessionInitializationIncompleteReason] =
		useState<TaskAgentSessionInitializationIncompleteReason>(null);
	const [sessionInitializationControlResetKey, setSessionInitializationControlResetKey] = useState(0);

	// Reset state when dialog closes
	useEffect(() => {
		if (!open) {
			setLocalNewTaskName("");
			setMode("single");
			setCreateMore(false);
			setComposerResetKey(0);
			setTaskPrompts([]);
			setIsDiscardConfirmOpen(false);
			setSessionInitializationIncompleteReason(null);
			setSessionInitializationControlResetKey((current) => current + 1);
			inputRefs.current = [];
			nextFocusIndexRef.current = null;
		}
	}, [open]);

	// Handle pending focus after render
	useEffect(() => {
		if (nextFocusIndexRef.current !== null) {
			const idx = nextFocusIndexRef.current;
			nextFocusIndexRef.current = null;
			requestAnimationFrame(() => {
				inputRefs.current[idx]?.focus();
			});
		}
	});

	const handleSplitIntoTasks = useCallback(() => {
		onTaskAgentSessionInitializationChange?.(undefined);
		setSessionInitializationIncompleteReason(null);
		setSessionInitializationControlResetKey((current) => current + 1);
		setTaskPrompts(detectedItems);
		setMode("multi");
		nextFocusIndexRef.current = 0;
	}, [detectedItems, onTaskAgentSessionInitializationChange]);

	const handleBackToSingle = useCallback(() => {
		const joined = taskPrompts
			.filter((p) => p.trim())
			.map((p, i) => `${i + 1}. ${p}`)
			.join("\n");
		setPromptDraft(joined);
		propagatePromptDraft(joined);
		setMode("single");
		setTaskPrompts([]);
	}, [taskPrompts, propagatePromptDraft]);

	const handleUpdateTaskPrompt = useCallback((index: number, value: string) => {
		setTaskPrompts((prev) => {
			const next = [...prev];
			next[index] = value;
			return next;
		});
	}, []);

	const handleRemoveTask = useCallback((index: number) => {
		setTaskPrompts((prev) => {
			if (prev.length <= 1) {
				return prev;
			}
			nextFocusIndexRef.current = Math.min(index, prev.length - 2);
			return prev.filter((_, i) => i !== index);
		});
	}, []);

	const handleAddTask = useCallback((afterIndex?: number) => {
		setTaskPrompts((prev) => {
			const insertIndex = afterIndex !== undefined ? afterIndex + 1 : prev.length;
			nextFocusIndexRef.current = insertIndex;
			const next = [...prev];
			next.splice(insertIndex, 0, "");
			return next;
		});
	}, []);

	const getValidPrompts = useCallback(() => {
		return taskPrompts.filter((p) => p.trim());
	}, [taskPrompts]);

	const resetForCreateMore = useCallback(() => {
		setPromptDraft("");
		propagatePromptDraft("");
		// 下一张卡是新的一张，上一张的名字与候选都不该跟过去。名字在这里清；候选轮次是
		// TaskNameInputWithAiSuggestions 的本地 state，靠下面 setComposerResetKey 换 key 重挂来清
		//（对话框整个关掉时不需要这一步：Radix 关闭即卸载内容，那些 state 自然没了）。
		setNewTaskName("");
		onTaskSubtitleChange?.("");
		onTaskDescriptionChange?.("");
		onBacklogTaskStartReadinessConditionsTextChange?.("");
		onImagesChange([]);
		onCodexReasoningEffortOverrideChange?.(undefined);
		onTaskAgentSessionInitializationChange?.(undefined);
		setSessionInitializationIncompleteReason(null);
		setSessionInitializationControlResetKey((current) => current + 1);
		setMode("single");
		setTaskPrompts([]);
		inputRefs.current = [];
		nextFocusIndexRef.current = null;
		setComposerResetKey((current) => current + 1);
	}, [
		onImagesChange,
		onTaskSubtitleChange,
		onTaskDescriptionChange,
		onBacklogTaskStartReadinessConditionsTextChange,
		propagatePromptDraft,
		onCodexReasoningEffortOverrideChange,
		onTaskAgentSessionInitializationChange,
	]);

	const [temporarilyRevealedSettingKeys, setTemporarilyRevealedSettingKeys] = useState<ReadonlySet<string>>(new Set());
	const editorSurfaceRef = useRef<HTMLDivElement>(null);
	const revealAndFocusRelations = useCallback(() => {
		setTemporarilyRevealedSettingKeys(new Set(["relations"]));
		requestAnimationFrame(() => {
			const section = editorSurfaceRef.current?.querySelector<HTMLElement>('[data-task-editor-setting="relations"]');
			section?.scrollIntoView({ block: "nearest" });
			section?.querySelector<HTMLElement>("button, input")?.focus({ preventScroll: true });
		});
	}, []);
	const clipboardTaskReference = useTaskEditorClipboardTaskReference({
		open,
		workspaceId,
		taskId: taskEditorMode === "edit" ? editingTaskId : null,
		onRecognized: revealAndFocusRelations,
	});

	const [localSelectedTargetWorkspaceId, setLocalSelectedTargetWorkspaceId] = useState<string | null>(workspaceId);
	const selectableTargetProjectField =
		taskCreationTargetProjectField?.taskCreationTargetProjectFieldPresentation ===
		"target_project_selectable_in_board_scope"
			? taskCreationTargetProjectField
			: null;
	useEffect(() => {
		if (!selectableTargetProjectField) setLocalSelectedTargetWorkspaceId(workspaceId);
	}, [workspaceId, editingTaskId, open, selectableTargetProjectField]);
	const targetWorkspaceId =
		selectableTargetProjectField?.selectedTargetWorkspaceId ?? localSelectedTargetWorkspaceId ?? workspaceId;
	// 目标是另一台已配对设备上的项目：任务关系与项目归属分析都只在本机有意义（关系记在所属设备的账本里），这里不提供。
	const targetIsProjectOfAnotherKanbanInstance =
		targetWorkspaceId !== null && looksLikePeerKanbanInstanceQualifiedWorkspaceId(targetWorkspaceId);
	const [codexReasoningEffortValidationError, setCodexReasoningEffortValidationError] = useState<string | null>(null);

	const setSelectedTargetWorkspaceId = (nextWorkspaceId: string) => {
		if (selectableTargetProjectField) selectableTargetProjectField.onSelectTargetWorkspaceId(nextWorkspaceId);
		else setLocalSelectedTargetWorkspaceId(nextWorkspaceId);
	};
	const { gitRepositoryInfoOfOtherProject: selectedTargetGit, branchLoad: selectedTargetBranchLoad } =
		useGitRepositoryInfoOfOtherProjectForTaskEditorDialog(
			targetWorkspaceId !== workspaceId ? targetWorkspaceId : null,
		);
	const activeBranchLoad = selectedTargetBranchLoad ?? branchLoad;
	const [defaultBranchTarget, setDefaultBranchTarget] = useState<string | null>(null);
	const canChoosePeerDefault =
		taskEditorMode === "create" &&
		targetIsProjectOfAnotherKanbanInstance &&
		(activeBranchLoad?.status === "failed" || (activeBranchLoad?.defaultUnknown === true && !branchRef));
	const usePeerDefaultBaseRef = canChoosePeerDefault && defaultBranchTarget === targetWorkspaceId;
	const cannotSubmitBranch = activeBranchLoad?.status === "denied" || (!branchRef && !usePeerDefaultBaseRef);
	useEffect(() => {
		if (!canChoosePeerDefault || defaultBranchTarget !== targetWorkspaceId) setDefaultBranchTarget(null);
	}, [targetWorkspaceId, canChoosePeerDefault, defaultBranchTarget]);
	const effectiveBranchOptions = useMemo(
		() => (targetWorkspaceId !== workspaceId ? buildTaskBranchOptions(selectedTargetGit) : branchOptions),
		[targetWorkspaceId, workspaceId, selectedTargetGit, branchOptions],
	);
	const liveTaskCreationTargetAvailability = useTaskCreationTargetLiveAvailability();
	const peerSubtitleUnsupported =
		targetIsProjectOfAnotherKanbanInstance &&
		targetWorkspaceId &&
		liveTaskCreationTargetAvailability?.get(targetWorkspaceId)?.supportsTaskSubtitle === false;
	const projectFieldWithSelection: TaskCreationTargetProjectField | undefined =
		taskCreationTargetProjectField?.taskCreationTargetProjectFieldPresentation ===
		"target_project_selectable_in_board_scope"
			? {
					...taskCreationTargetProjectField,
					selectedTargetWorkspaceId: targetWorkspaceId,
					onSelectTargetWorkspaceId: setSelectedTargetWorkspaceId,
				}
			: taskCreationTargetProjectField;
	// 建卡时选项的「能不能受理」按此刻的项目目录叠加（浮窗打开时捕获的选项会过时）；编辑已有卡不按目标可用性拦。
	const effectiveProjectField =
		taskEditorMode === "create"
			? overlayLiveTaskCreationTargetAvailability(projectFieldWithSelection, liveTaskCreationTargetAvailability)
			: projectFieldWithSelection;
	const selectedTargetProjectDisplayName = resolveSelectedTargetProjectDisplayName(
		effectiveProjectField,
		targetWorkspaceId,
		editorSessionWorkspaceId,
	);
	// 所选建卡目标在另一台设备上时，用所属设备在握手/状态流里通告的默认 Agent 与已安装列表，
	// 绝不把本机默认 Agent 折叠成「对端默认」，也不拿本机安装状态误灰远端选项。
	const owningPeerInstanceAgentSettings =
		targetIsProjectOfAnotherKanbanInstance && targetWorkspaceId
			? (liveTaskCreationTargetAvailability?.get(targetWorkspaceId)?.owningPeerKanbanInstanceAgentSettings ?? null)
			: null;
	const rawPeerDefaultAgentId = owningPeerInstanceAgentSettings?.defaultAgentId ?? null;
	const normalizedPeerDefaultAgentId =
		rawPeerDefaultAgentId && isRuntimeAgentLaunchSupported(rawPeerDefaultAgentId) ? rawPeerDefaultAgentId : null;
	const effectiveDefaultAgentIdForStartupSettings = targetIsProjectOfAnotherKanbanInstance
		? normalizedPeerDefaultAgentId
		: defaultAgentId;
	const allowsEmptyPrompt = useMemo(
		() =>
			!(taskEditorMode === "create" && targetIsProjectOfAnotherKanbanInstance) &&
			doesTaskCardAllowEmptyPrompt({
				agentId: agentId ?? effectiveDefaultAgentIdForStartupSettings,
				taskAgentSessionInitialization:
					taskEditorMode === "create" && targetIsProjectOfAnotherKanbanInstance
						? undefined
						: taskAgentSessionInitialization,
			}),
		[
			agentId,
			effectiveDefaultAgentIdForStartupSettings,
			targetIsProjectOfAnotherKanbanInstance,
			taskAgentSessionInitialization,
			taskEditorMode,
		],
	);
	const effectiveAgentsForStartupSettings = targetIsProjectOfAnotherKanbanInstance ? undefined : agents;
	const owningPeerInstanceFileTransferAccess =
		targetIsProjectOfAnotherKanbanInstance && targetWorkspaceId
			? (liveTaskCreationTargetAvailability?.get(targetWorkspaceId)?.owningPeerKanbanInstanceFileTransferAccess ??
				null)
			: null;
	// 严格保持任务级隔离：仅编辑已有远端任务时直传该任务专属 task_inbox，绝不把未建卡草稿的附件提前落入项目共享 Workspace Inbox。
	const remoteFileExchangeUploadTargetForComposer =
		targetIsProjectOfAnotherKanbanInstance &&
		owningPeerInstanceFileTransferAccess?.canUpload &&
		editingTaskId &&
		editingTaskSnapshot?.id === editingTaskId
			? ({
					targetKind: "task_inbox",
					taskId: editingTaskId,
					expectedTargetTaskIncarnationCreatedAtEpochMs: editingTaskSnapshot.createdAt,
				} as const)
			: null;
	const remoteFileExchangeUnavailableReasonForComposer =
		targetIsProjectOfAnotherKanbanInstance && !remoteFileExchangeUploadTargetForComposer
			? (owningPeerInstanceFileTransferAccess?.unavailableReason ??
				(!editingTaskId
					? "跨实例新建任务尚未生成任务 ID；创建任务后可在任务编辑或工作台「文件交换」面板向该任务专属只读 Inbox 直传附件。"
					: "暂时无法确认目标任务，请重新打开任务后再上传附件。"))
			: null;
	const peerInstanceDefaultAgentOwnerDisplayName = targetIsProjectOfAnotherKanbanInstance
		? (owningPeerInstanceAgentSettings?.owningDisplayName ?? "所属设备")
		: null;
	const peerInstanceInstalledAgentIds = targetIsProjectOfAnotherKanbanInstance
		? (owningPeerInstanceAgentSettings?.installedAgentIds ?? null)
		: null;
	// 所选建卡目标在另一台设备上、而那台设备此刻不能受理（读不到、只读、关着「接收新任务」）：只拦这个目标，
	// 原因显示在目标字段下与提交按钮旁，改选别的项目即解除。编辑已有卡不走这条判断。
	const editingBacklog = taskEditorMode === "edit";
	const isMobile = useIsMobile();
	const selectedAgentId = agentId ?? effectiveDefaultAgentIdForStartupSettings;
	const chatAgentId =
		selectedAgentId === "codex" || selectedAgentId === "claude" || selectedAgentId === "antigravity"
			? selectedAgentId
			: null;
	const chatAgentLabel =
		chatAgentId === "codex"
			? "Codex"
			: chatAgentId
				? (getRuntimeAgentCatalogEntry(chatAgentId)?.label ?? chatAgentId)
				: "Agent";
	const creatingNativeTask = !editingBacklog && !targetIsProjectOfAnotherKanbanInstance && chatAgentId !== null;
	const probeWorkspace =
		open &&
		creatingNativeTask &&
		!isMobile &&
		onUsesNativeChatChange &&
		!taskAgentSessionInitialization &&
		isBrowserOnTheSameMachineAsAgentRuntimeHostOfProject(targetWorkspaceId)
			? targetWorkspaceId
			: null;
	const [nativeAvailability, setNativeAvailability] = useState<{
		workspaceId: string;
		agentId: NativeChatAgentId;
		reason: string | null;
	} | null>(null);
	useEffect(() => {
		if (!probeWorkspace || !chatAgentId) {
			setNativeAvailability(null);
			return;
		}
		if (nativeAvailability?.workspaceId === probeWorkspace && nativeAvailability.agentId === chatAgentId) return;
		let stale = false;
		void probeNativeChat(probeWorkspace, chatAgentId).then((reason) => {
			if (!stale) setNativeAvailability({ workspaceId: probeWorkspace, agentId: chatAgentId, reason });
		});
		return () => {
			stale = true;
		};
	}, [probeWorkspace, chatAgentId, nativeAvailability?.workspaceId, nativeAvailability?.agentId]);
	const checkingNativeChat = Boolean(
		probeWorkspace &&
			(nativeAvailability?.workspaceId !== probeWorkspace || nativeAvailability?.agentId !== chatAgentId),
	);
	const autoSelectChat = !!chatAgentId && shouldDefaultToNativeChat(chatAgentId);
	const waitingForDefault = checkingNativeChat && autoSelectChat && nativeChatPreference === undefined;
	const nativeChatUnavailableReason = !isBrowserOnTheSameMachineAsAgentRuntimeHostOfProject(targetWorkspaceId)
		? `对话仅限运行 ${chatAgentLabel} 的本机桌面，请在本机打开看板或选择终端。`
		: isMobile
			? "当前窗口过窄，对话只能查看。请加宽窗口或选择终端。"
			: taskAgentSessionInitialization
				? "从已有会话起步仅支持终端。"
				: checkingNativeChat
					? `正在检查本机 ${chatAgentLabel}…`
					: (nativeAvailability?.reason ?? null);
	// 只有未选择过的窗口才跟随能力探测。手选终端可以立即提交，迟到的结果不能覆盖它。
	const usesNativeChat =
		creatingNativeTask &&
		(nativeChatPreference ?? Boolean(autoSelectChat && probeWorkspace && !nativeChatUnavailableReason));
	const codexBatchSettings =
		mode === "multi" && creatingNativeTask && targetWorkspaceId
			? {
					...(chatAgentId === "codex" ? {} : { agentId: chatAgentId }),
					workspaceId: targetWorkspaceId,
					baseRef: branchRef,
					nativeChatPreference: nativeChatPreference ?? null,
				}
			: undefined;
	const editingNativeChat = editingBacklog && !!editingTaskSnapshot?.initialSessionTransport;
	const keepsNativeChat =
		editingNativeChat &&
		isNativeChatTransport(agentId, editingTaskSnapshot?.initialSessionTransport) &&
		!taskAgentSessionInitialization;
	const selectAgent = (next: RuntimeAgentId | undefined) => {
		// 不能把为另一家 CLI 手选的订阅通道带给新 Agent。草稿恢复在恢复代码中一起回填。
		if (
			!editingBacklog &&
			nativeChatPreference !== undefined &&
			(next ?? effectiveDefaultAgentIdForStartupSettings) !== selectedAgentId
		)
			onUsesNativeChatChange?.(undefined);
		onAgentIdChange?.(next);
	};
	const nativeChatBlocked = waitingForDefault || Boolean(usesNativeChat && nativeChatUnavailableReason);
	const editingUnavailable =
		editingBacklog &&
		((editingTaskSnapshot &&
			(editingTaskSnapshot.taskShelvingState?.isShelved ||
				isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(editingTaskSnapshot) ||
				!isTaskCardMainSessionNeverSuccessfullyLaunched(editingTaskSnapshot, null))) ||
			(liveTaskCreationTargetAvailability !== null &&
				[editorSessionWorkspaceId, targetWorkspaceId].some(
					(id) => id && !liveTaskCreationTargetAvailability.get(id)?.canOperateTasks,
				)));
	const startupConflict =
		editingBacklog &&
		incompatibleTaskStartupSettings(agentId ?? effectiveDefaultAgentIdForStartupSettings, {
			terminalAgentModelOverrideSettings,
			codexReasoningEffortOverride,
			taskAgentSessionInitialization,
		}).hasConflict;
	const canStartFromEditor = Boolean(onCreateAndStart) && !editingUnavailable;
	const selectedTaskCreationTargetUnavailableReason =
		taskEditorMode === "create" ? resolveSelectedTaskCreationTargetUnavailableReason(effectiveProjectField) : null;
	// 所选目标不能受理时把「所属项目」临时展开，原因与一键改到本机的按钮不会因为用户收起或隐藏了这一项而看不见。
	useEffect(() => {
		if (!selectedTaskCreationTargetUnavailableReason) return;
		setTemporarilyRevealedSettingKeys((previous) =>
			previous.has("project") ? previous : new Set([...previous, "project"]),
		);
	}, [selectedTaskCreationTargetUnavailableReason]);
	useEffect(() => {
		if (!selectedTargetGit || effectiveBranchOptions.some((option) => option.value === branchRef)) return;
		const next = selectedTargetBranchLoad?.defaultUnknown
			? ""
			: resolveDefaultTaskBranchRef(selectedTargetGit, effectiveBranchOptions);
		if (next !== branchRef) onBranchRefChange(next);
	}, [
		selectedTargetGit,
		selectedTargetBranchLoad?.defaultUnknown,
		effectiveBranchOptions,
		branchRef,
		onBranchRefChange,
	]);

	const creationSessionId = taskCreationSession?.id;
	const submissionInFlightRef = useRef(false);
	const batchSubmissionInFlightRef = useRef(false);
	const editorDialogGenerationRef = useRef(Symbol("task-editor-generation"));
	const submissionOperationTokenRef = useRef<symbol | null>(null);
	const [isTaskEditorPersisting, setIsTaskEditorPersisting] = useState(false);

	// 关系建模只在本机项目生效：若窗口从远端项目打开后用户改选了本机项目，必须切到本机 targetWorkspaceId；
	// 若当前目标本身是远端项目，同样传入远端 targetWorkspaceId 让 hook 直接就绪并跳过全部本机草稿/预览查询。
	const relationModelingWorkspaceId = targetIsProjectOfAnotherKanbanInstance
		? targetWorkspaceId
		: editorSessionWorkspaceId !== null && looksLikePeerKanbanInstanceQualifiedWorkspaceId(editorSessionWorkspaceId)
			? targetWorkspaceId
			: editorSessionWorkspaceId;
	const [processedSeedInitializationId, setProcessedSeedInitializationId] = useState<string | null>(null);
	const isPendingSeedForLocalSessionUnprocessed =
		taskEditorMode === "create" &&
		!!taskCreationDraftSeed &&
		taskCreationDraftSeed.workspaceId === editorSessionWorkspaceId &&
		relationModelingWorkspaceId === editorSessionWorkspaceId &&
		!targetIsProjectOfAnotherKanbanInstance &&
		processedSeedInitializationId !== taskCreationDraftSeed.initializationId;
	const relationModeling = useReferenceRelationModelingEditor({
		workspaceId: relationModelingWorkspaceId,
		creationSessionId,
		taskId: taskEditorMode === "edit" ? editingTaskId : null,
		draftTaskTitle: taskName || "待创建任务",
		draftTaskPrompt: promptDraft,
		active: open && (mode === "single" || isPendingSeedForLocalSessionUnprocessed),
	});
	const [hasUnstagedRelationForm, setHasUnstagedRelationForm] = useState(false);
	const activeSessionInitializationIncompleteReason: TaskAgentSessionInitializationIncompleteReason =
		mode === "single" ? sessionInitializationIncompleteReason : null;
	const isSessionInitializationBlocked = activeSessionInitializationIncompleteReason !== null;
	const revealAndFocusSessionInitialization = useCallback(() => {
		setTemporarilyRevealedSettingKeys((previous) =>
			previous.has("session_initialization") ? previous : new Set([...previous, "session_initialization"]),
		);
		requestAnimationFrame(() => {
			const section = editorSurfaceRef.current?.querySelector<HTMLElement>(
				'[data-task-editor-setting="session_initialization"]',
			);
			section?.scrollIntoView({ block: "nearest" });
			const focusTarget =
				section?.querySelector<HTMLElement>('button[role="radio"]') ??
				section?.querySelector<HTMLElement>("input") ??
				section?.querySelector<HTMLElement>("button");
			focusTarget?.focus({ preventScroll: true });
		});
	}, []);
	const latestSubmissionInputRef = useRef("");
	const submissionInput = {
		open,
		editorIdentity: editingTaskId,
		editingUnavailable,
		startupConflict,
		taskEditorMode,
		workspaceId: targetWorkspaceId,
		prompt: promptDraft,
		taskSubtitle,
		taskDescription,
		backlogTaskStartReadinessConditionsText,
		title: taskName,
		branchRef,
		...(usePeerDefaultBaseRef ? { usePeerDefaultBaseRef } : {}),
		images,
		startInPlanMode,
		taskAgentPermissionMode,
		codexReasoningEffortOverride,
		usesNativeChat: codexBatchSettings ? nativeChatPreference : usesNativeChat,
		taskConversationMode,
		worktreeMode,
		agentId,
		terminalAgentModelOverrideSettings,
		taskAgentSessionInitialization,
		...(activeSessionInitializationIncompleteReason !== null
			? { sessionInitializationIncompleteReason: activeSessionInitializationIncompleteReason }
			: {}),
		mode,
		taskPrompts,
		referenceRelationDrafts: relationModeling.draft.referenceRelationDrafts,
		relationRevocations: relationModeling.draft.relationRevocations,
		invalidReferenceRelationDetailsFormsByDraftId:
			relationModeling.draft.invalidReferenceRelationDetailsFormsByDraftId,
		hasUnstagedRelationForm,
	};
	latestSubmissionInputRef.current = JSON.stringify(submissionInput);

	const [pendingCreationDraftHydratedForWorkspaceId, setPendingCreationDraftHydratedForWorkspaceId] = useState<
		string | null
	>(null);
	const [seedAwaitingDiscardConfirmation, setSeedAwaitingDiscardConfirmation] = useState<TaskCreationDraftSeed | null>(
		null,
	);
	useEffect(() => {
		if (!open) setSeedAwaitingDiscardConfirmation(null);
	}, [open]);
	const isTaskCreationWaitingForRelationDraftHydration =
		taskEditorMode === "create" &&
		!targetIsProjectOfAnotherKanbanInstance &&
		((mode === "single" &&
			(!relationModeling.ready ||
				(Boolean(editorSessionWorkspaceId) &&
					pendingCreationDraftHydratedForWorkspaceId !== editorSessionWorkspaceId))) ||
			isPendingSeedForLocalSessionUnprocessed);
	const [isRelationAwareCreationInFlight, setIsRelationAwareCreationInFlight] = useState(false);
	const [taskEditorOperationStatusText, setTaskEditorOperationStatusText] = useState<string | null>(null);
	const submissionProgress = useFloatingFormSubmissionProgress();
	const windowSession = useNonModalFloatingFormWindowSession();
	const [assignmentDecision, setAssignmentDecision] = useState<TaskProjectAssignmentDecisionRequest | null>(null);
	// 迟到的建议留在来源窗口，用户重新激活该窗后再展示选择。
	const creationPreflight =
		taskCreationSession && windowSession
			? {
					creationSessionId: JSON.stringify([taskCreationSession.workspaceId, creationSessionId]),
					requestDecision: (request: Omit<TaskProjectAssignmentDecisionRequest, "resolve">) =>
						new Promise<"keep" | "adopt" | "cancel">((resolve) => {
							const currentStageLabel = "等待确认项目归属…";
							setTaskEditorOperationStatusText(currentStageLabel);
							submissionProgress.update({ currentStageLabel, detailSummary: request.title });
							setAssignmentDecision({
								...request,
								resolve: (choice) => {
									setAssignmentDecision(null);
									resolve(choice);
								},
							});
						}),
				}
			: {};

	const clearSubmissionProgress = submissionProgress.clear;
	useEffect(() => {
		editorDialogGenerationRef.current = Symbol("task-editor-generation");

		submissionOperationTokenRef.current = null;
		submissionInFlightRef.current = false;
		setIsRelationAwareCreationInFlight(false);
		setIsTaskEditorPersisting(false);
		setTaskEditorOperationStatusText(null);
		clearSubmissionProgress();
	}, [open, editorSessionWorkspaceId, editingTaskId, clearSubmissionProgress]);
	const [relationAwareCreationError, setRelationAwareCreationError] = useState<string | null>(null);
	const lastCreationGestureRef = useRef<{ event: TriggeringExplicitUserGestureEvent; observedAt: number } | null>(
		null,
	);
	const relationRecoveryAppliedRef = useRef<string | null>(null);
	useEffect(() => {
		if (
			relationModeling.ready &&
			relationModeling.draft.creationPrompt &&
			!relationModeling.draft.createdTaskId &&
			!promptDraft.trim() &&
			relationRecoveryAppliedRef.current !== editorSessionWorkspaceId
		) {
			relationRecoveryAppliedRef.current = editorSessionWorkspaceId;
			setPromptDraft(relationModeling.draft.creationPrompt);
			setTaskName(relationModeling.draft.creationTitle);
		}
	}, [
		relationModeling.ready,
		relationModeling.draft.creationPrompt,
		relationModeling.draft.creationTitle,
		editorSessionWorkspaceId,
	]);
	const invalidateRelatedPreviewCachesForSavedRelations = useCallback(
		(
			subjectCard: KanbanBoardCardWorkUnitQualifiedReference | null,
			drafts: readonly ReferenceRelationModelingDraft[],
			revokedRelationIds: readonly string[] = [],
		) => {
			if (subjectCard) invalidateDirectlyRelatedTaskPreviewCacheForTask(subjectCard);
			for (const draft of drafts) {
				if (draft.counterpartWorkUnit.workUnitType === "kanban_board_card")
					invalidateDirectlyRelatedTaskPreviewCacheForTask(draft.counterpartWorkUnit);
			}
			const affectedExistingRelationIds = new Set(revokedRelationIds);
			for (const draft of drafts) {
				if (draft.replacesRelationId) affectedExistingRelationIds.add(draft.replacesRelationId);
			}
			if (affectedExistingRelationIds.size > 0 && relationModeling.preview) {
				const workUnitByKey = new Map(
					relationModeling.preview.workUnits.map((entry) => [entry.workUnitKey, entry.workUnit]),
				);
				for (const edge of relationModeling.preview.relations) {
					if (!affectedExistingRelationIds.has(edge.relationId)) continue;
					for (const key of [edge.subjectKey, edge.anchorKey]) {
						const workUnit = workUnitByKey.get(key);
						if (workUnit?.workUnitType === "kanban_board_card")
							invalidateDirectlyRelatedTaskPreviewCacheForTask(workUnit);
					}
				}
			}
		},
		[relationModeling.preview],
	);
	const updateRelationDraft = relationModeling.updateDraft;
	const initializeTaskCreationDraftFromSeed = useCallback(
		(seed: TaskCreationDraftSeed, options?: { overwriteTextEvenWhenEmpty?: boolean }) => {
			const shouldOverwriteText =
				options?.overwriteTextEvenWhenEmpty === true || Boolean(seed.title.trim() || seed.prompt.trim());
			const nextPrompt = shouldOverwriteText ? seed.prompt : promptDraft;
			const nextTitle = shouldOverwriteText ? seed.title : taskName;
			updateRelationDraft({
				referenceRelationDrafts: seed.referenceRelationDrafts,
				relationRevocations: [],
				createdTaskId: null,
				createdTaskCardSnapshot: null,
				creationPrompt: nextPrompt,
				creationTitle: nextTitle,
			});
			relationRecoveryAppliedRef.current = seed.workspaceId;
			if (shouldOverwriteText) {
				setPromptDraft(seed.prompt);
				propagatePromptDraft(seed.prompt);
				setNewTaskName(seed.title);
			}
			setProcessedSeedInitializationId(seed.initializationId);
			setRelationAwareCreationError(null);
		},
		[updateRelationDraft, propagatePromptDraft, promptDraft, taskName],
	);
	useEffect(() => {
		const seed = taskCreationDraftSeed;
		if (
			!open ||
			taskEditorMode !== "create" ||
			targetIsProjectOfAnotherKanbanInstance ||
			!seed ||
			seed.workspaceId !== editorSessionWorkspaceId ||
			relationModelingWorkspaceId !== editorSessionWorkspaceId ||
			!relationModeling.ready ||
			pendingCreationDraftHydratedForWorkspaceId !== editorSessionWorkspaceId ||
			processedSeedInitializationId === seed.initializationId
		)
			return;
		const pendingStorageKey = taskEditorPendingCreationStorageKey(editorSessionWorkspaceId, creationSessionId);
		const pendingSubmission = readPendingTaskEditorCreationSubmission(pendingStorageKey);
		const hasPendingOrBatchRecovery =
			Boolean(
				(pendingSubmission && !pendingSubmission.editorDraftWasExplicitlyDiscarded) ||
					localStorage.getItem(`${pendingStorageKey}:remaining-batch-prompts`),
			) ||
			mode === "multi" ||
			taskPrompts.length > 0;
		const hasRecoveredRelationDraft = Boolean(
			relationModeling.hasChanges || relationModeling.draft.createdTaskId || relationModeling.draft.creationPrompt,
		);
		const seedPrefillsText = Boolean(seed.title.trim() || seed.prompt.trim());
		const hasUserTypedTextBeforeHydration = Boolean(promptDraft.trim() || taskName.trim() || taskSubtitle.trim());
		// 恢复的历史草稿、待确认请求/批量队列，以及会被非空模板覆盖的输入，均不能静默合并；沿用现有放弃确认。
		if (
			hasRecoveredRelationDraft ||
			hasPendingOrBatchRecovery ||
			(seedPrefillsText && hasUserTypedTextBeforeHydration)
		) {
			setSeedAwaitingDiscardConfirmation(seed);
			setIsDiscardConfirmOpen(true);
			return;
		}
		initializeTaskCreationDraftFromSeed(seed, { overwriteTextEvenWhenEmpty: false });
	}, [
		open,
		taskEditorMode,
		targetIsProjectOfAnotherKanbanInstance,
		taskCreationDraftSeed,
		creationSessionId,
		editorSessionWorkspaceId,
		relationModelingWorkspaceId,
		relationModeling.ready,
		pendingCreationDraftHydratedForWorkspaceId,
		relationModeling.hasChanges,
		relationModeling.draft.createdTaskId,
		relationModeling.draft.creationPrompt,
		mode,
		taskPrompts.length,
		promptDraft,
		taskName,
		taskSubtitle,
		processedSeedInitializationId,
		initializeTaskCreationDraftFromSeed,
	]);

	// 宿主在其他窗口开关时也会重新生成关闭回调，不能因此取消当前请求的恢复。
	const onOpenChangeRef = useRef(onOpenChange);
	onOpenChangeRef.current = onOpenChange;
	const pendingSubmissionIdsAttemptedInCurrentRecoveryRoundRef = useRef(new Set<string>());
	const pendingSubmissionConnectionWasUnavailableRef = useRef(false);
	// 建卡后立即启动：本机项目与另一台设备上的项目走同一个卡片动作（后者由本机 runtime 转发给所属实例执行）。
	// 知道刚建好的卡的创建时间时一并交给所属实例核对，同号卡被删除重建后不会启动到新卡上。
	// 返回卡片的创建时间，供随后打开任务详情。
	const startCreatedTaskAgentSession = async (
		workspaceIdOfCreatedTask: string,
		taskId: string,
		expectedTaskIncarnationCreatedAtEpochMs?: number,
	): Promise<number> => {
		setTaskEditorOperationStatusText("正在启动任务…");
		const started = await startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime({
			workspaceId: workspaceIdOfCreatedTask,
			taskId,
			...(expectedTaskIncarnationCreatedAtEpochMs === undefined ? {} : { expectedTaskIncarnationCreatedAtEpochMs }),
			skipTaskProjectAssignmentPreflight: true,
			agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
		});
		if (started.taskCardActionCommandExecutionOutcome === "command_failed")
			throw new Error(started.commandFailureMessage);
		if (started.taskCardActionCommandExecutionOutcome !== "command_completed_by_runtime")
			throw new Error("任务仍有其他操作在执行，请稍后重试启动。");
		if (started.response.ensuredTaskWorktreeWarningMessage)
			showAppToast({ intent: "warning", message: started.response.ensuredTaskWorktreeWarningMessage });
		if (started.response.agentSessionStartOutcome === "backlog_task_start_readiness_review_pending")
			throw new Error(
				`任务已保存，启动前复核尚未通过，卡片留在 Backlog：${started.response.agentSessionStartFailureMessage ?? "等待复核结果。"}`,
			);
		if (
			started.response.agentSessionStartOutcome === "task_worktree_ensure_failed" ||
			started.response.agentSessionStartOutcome === "agent_session_start_failed" ||
			started.response.agentSessionStartOutcome === "agent_session_has_prior_conversation_so_fresh_start_was_refused"
		)
			throw new Error(started.response.agentSessionStartFailureMessage ?? "任务已保存，但 Agent 启动失败。");
		return started.response.taskCardSnapshotAfterAction.taskCard.createdAt;
	};

	// 在另一台已配对设备的项目里建卡：交给所属实例受理，任务号与有效设置由它决定。不做本机的项目归属分析与关系写入
	//（关系记在所属实例的账本里）；所属实例收不下的设置明确拒绝，不悄悄丢掉。
	const submitNewTaskToOwningPeerKanbanInstance = async (input: {
		action: "create" | "start" | "start_and_open";
		submittingPrompt: string;
		submittingTitle: string;
		promptOverride: string | undefined;
		keepOpenOverride: boolean | undefined;
		inputSnapshot: string;
		operationToken: symbol;
		isBatchItem: boolean;
		onCardCreatedOnOwningPeer?: () => void;
	}): Promise<"completed" | "card_created_but_failed" | "aborted"> => {
		const qualifiedWorkspaceId = targetWorkspaceId;
		if (!qualifiedWorkspaceId) return "aborted";
		if (!input.promptOverride && relationModeling.hasChanges) {
			throw new Error("在其他设备的项目里建卡时暂不能同时记录任务关系：请先移除关系草稿，建卡后在所属设备上补记。");
		}
		let fields: NewTaskFieldsForOwningPeerKanbanInstanceCreation | null = null;
		const prepared = onCreate({
			keepDialogOpen: true,
			preserveFormUntilCreationConfirmed: true,
			promptOverride: input.submittingPrompt,
			taskNameOverride: input.submittingTitle,
			taskSubtitleOverride: input.isBatchItem ? "" : taskSubtitle,
			taskDescriptionOverride: taskDescription,
			backlogTaskStartReadinessConditionsTextOverride: backlogTaskStartReadinessConditionsText,
			targetWorkspaceIdOverride: qualifiedWorkspaceId,
			baseRefOverride: branchRef,
			usePeerDefaultBaseRef,
			peerOwningInstanceDefaultAgentId: normalizedPeerDefaultAgentId,
			onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation: (preparedFields) => {
				fields = preparedFields;
			},
		});
		const collected = fields as NewTaskFieldsForOwningPeerKanbanInstanceCreation | null;
		if (!prepared || !collected) return "aborted";
		if (peerSubtitleUnsupported && collected.taskSubtitle?.trim())
			throw new Error("所属设备未声明支持副标题，请清空副标题或升级对端。");
		if (collected.fieldsNotTransferableToOwningInstance.length > 0) {
			throw new Error(
				`这些设置所属设备收不下，请先清除再提交：${collected.fieldsNotTransferableToOwningInstance.join("、")}。`,
			);
		}
		setTaskEditorOperationStatusText("正在交给所属设备建卡…");
		if (!input.isBatchItem) {
			submissionProgress.advanceStage("peer_create", {
				currentStageLabel: "正在交给所属设备建卡…",
				diagnostics: { targetWorkspaceId: qualifiedWorkspaceId },
			});
		}
		setIsTaskEditorPersisting(true);
		const requested = {
			title: collected.title,
			taskSubtitle: collected.taskSubtitle?.trim() || undefined,
			taskDescription: collected.taskDescription,
			backlogTaskStartReadinessConditionsText: collected.backlogTaskStartReadinessConditionsText,
			prompt: collected.prompt,
			...(collected.baseRef ? { baseRef: collected.baseRef } : {}),
			startInPlanMode: collected.startInPlanMode,
			taskAgentPermissionMode: collected.taskAgentPermissionMode,
			agentId: collected.agentId,
			modelId: collected.modelId,
			worktreeMode: collected.worktreeMode,
		};
		// 指纹按真正发给所属实例的内容算（与所属实例按键核对的内容一致）：批量里前面的卡建好、列表缩短，
		// 或刷新后从剩余列表恢复，都不会让同一张待确认的卡换键。
		const creationKey = reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(
			qualifiedWorkspaceId,
			requested,
			taskCreationSession ? JSON.stringify([taskCreationSession.workspaceId, creationSessionId]) : undefined,
		);
		const { idempotencyKey } = creationKey;
		const response = await createBacklogTaskCardOnOwningPeerKanbanInstance(qualifiedWorkspaceId, {
			...creationKey,
			requested,
			// 10d58：用户在建卡框里提交。本机转发层在页面 nonce 校验通过后据此转述为用户手势；所属实例不采信它。
			boardMutationInitiatorOfNewBacklogTaskCard: "web_ui_user_gesture",
		});
		forgetPeerKanbanInstanceCreationIdempotencyKey(qualifiedWorkspaceId, idempotencyKey);
		if (!response.ok || !response.taskId) {
			throw new Error(
				response.owningInstanceDoesNotAcceptNewTasks
					? "所属设备当前不接收其他设备的新任务。请在那台设备上运行 kanban instance settings --accepts-new-tasks true 后重试。"
					: (response.error ?? "所属设备没有建卡，也没有说明原因。"),
			);
		}
		const createdTaskId = response.taskId;
		// 对端卡片已落盘并清除了本条幂等键：批量创建必须立刻推进持久化剩余列表，
		// 否则在随后的启动 RPC 在途期间刷新恢复会以新幂等键重复创建同一张卡。
		input.onCardCreatedOnOwningPeer?.();
		// 所属实例受理时给出的提醒（例如那台设备上没有所选的 agent、已有相似任务）原样告诉用户。
		for (const warning of response.warnings ?? []) {
			const message =
				typeof warning === "object" &&
				warning !== null &&
				typeof (warning as { message?: unknown }).message === "string"
					? (warning as { message: string }).message
					: null;
			if (message) showAppToast({ intent: "warning", message: `所属设备提醒（任务 ${createdTaskId}）：${message}` });
		}
		// 卡已经建好，编辑器这一步的职责到此完成：之后启动失败或结果未确认，只提示去看板上处理这张卡，
		// 不让表单停在可再次提交的状态（再提交就是另一张卡）。编辑器中途被关掉也照常启动——用户点的是「创建并启动」。
		let createdAt = response.taskIncarnationCreatedAtEpochMs ?? response.createdBacklogTaskCard?.createdAt ?? null;
		if (createdAt !== null)
			taskMessageDraftSession.recordTaskCreated(
				{
					workspaceId: qualifiedWorkspaceId,
					taskId: createdTaskId,
					taskCreatedAtEpochMs: createdAt,
					conversationSessionId: createdTaskId,
				},
				response.createdBacklogTaskCard?.title ?? requested.title ?? "",
			);
		let started = false;
		let peerStartFailureMessage: string | null = null;
		if (input.action !== "create") {
			if (!input.isBatchItem) {
				submissionProgress.advanceStage("starting_agent", {
					currentStageLabel: "正在所属设备启动任务…",
					diagnostics: { createdTaskId, targetWorkspaceId: qualifiedWorkspaceId },
				});
			}
			try {
				createdAt = await startCreatedTaskAgentSession(qualifiedWorkspaceId, createdTaskId, createdAt ?? undefined);
				started = true;
			} catch (startFailure) {
				peerStartFailureMessage = `任务 ${createdTaskId} 已在所属设备上建好，但没有启动：${startFailure instanceof Error ? startFailure.message : String(startFailure)} 可以在看板上直接启动这张卡，不要再提交一次。`;
				showAppToast({
					intent: "danger",
					message: peerStartFailureMessage,
				});
			}
		}
		if (submissionOperationTokenRef.current !== input.operationToken) return "completed";
		if (latestSubmissionInputRef.current !== input.inputSnapshot) {
			const message = "任务已在所属设备上建好，后来填写的内容已保留；再次提交将创建另一张任务。";
			setRelationAwareCreationError(message);
			submissionProgress.fail(message, {
				currentStageLabel: "任务已建好（输入有变更）",
				diagnostics: { createdTaskId, targetWorkspaceId: qualifiedWorkspaceId },
			});
			return "card_created_but_failed";
		}
		const keepOpen = input.keepOpenOverride ?? createMore;
		if (!input.isBatchItem) {
			submissionProgress.complete({
				currentStageLabel: peerStartFailureMessage ? "任务已建好（启动失败，已在看板提示）" : "任务已创建",
			});
			submissionProgress.clear();
		}
		if (!input.promptOverride) resetForCreateMore();
		if (!keepOpen) onOpenChange(false);
		if (input.action === "start_and_open" && started && createdAt !== null)
			onOpenCreatedTaskWithRelations?.(qualifiedWorkspaceId, createdTaskId, createdAt);
		return "completed";
	};

	const submitSingleTask = async (
		action: "create" | "start" | "start_and_open",
		promptOverride?: string,
		keepOpenOverride?: boolean,
		batchPromptsAfterCurrentCard?: string[],
		acceptedBatchGestureCharacteristics?: WebUiUserDecisionClientCharacteristics,
		batchProgress?: { index: number; total: number },
		onBatchItemCardPersisted?: () => void,
	) => {
		if (
			startupConflict ||
			nativeChatBlocked ||
			editingUnavailable ||
			(editingBacklog && action !== "create" && !canStartFromEditor) ||
			attachmentPreparationPendingRef.current ||
			submissionInFlightRef.current ||
			(batchSubmissionInFlightRef.current && !promptOverride) ||
			isTaskCreationWaitingForRelationDraftHydration ||
			!targetWorkspaceId ||
			cannotSubmitBranch ||
			selectedTaskCreationTargetUnavailableReason
		)
			return false;
		if (
			hasUnstagedRelationForm ||
			Object.keys(relationModeling.readLatestDraft().invalidReferenceRelationDetailsFormsByDraftId ?? {}).length
		) {
			setRelationAwareCreationError("请先将当前关系加入草稿，或取消关系编辑，再提交任务。");
			revealAndFocusRelations();
			return false;
		}
		if (
			taskEditorMode === "edit" &&
			peerSubtitleUnsupported &&
			taskSubtitle.trim() &&
			taskSubtitle.trim() !== (editingTaskSnapshot?.taskSubtitle ?? "")
		) {
			setRelationAwareCreationError("所属设备未声明支持副标题，请清空副标题或升级对端。");
			return false;
		}
		const submittingPrompt = promptOverride ?? promptDraft;
		const submittingTitle = promptOverride ? "" : taskName;
		if (!submittingPrompt.trim() && !allowsEmptyPrompt) return false;
		const inputSnapshot = latestSubmissionInputRef.current;
		let acceptedAssignmentInputSnapshot = inputSnapshot;
		let acceptedRelationSavedInputSnapshot: string | null = null;
		const isSubmittedInputStillCurrent = () => {
			const currentRelationDraft = relationModeling.readLatestDraft();
			if (
				acceptedRelationSavedInputSnapshot &&
				(currentRelationDraft.referenceRelationDrafts.length ||
					currentRelationDraft.relationRevocations.length ||
					Object.keys(currentRelationDraft.invalidReferenceRelationDetailsFormsByDraftId ?? {}).length)
			)
				return false;
			return (
				latestSubmissionInputRef.current === inputSnapshot ||
				latestSubmissionInputRef.current === acceptedAssignmentInputSnapshot ||
				latestSubmissionInputRef.current === acceptedRelationSavedInputSnapshot
			);
		};
		const relationSnapshot = JSON.stringify({
			drafts: relationModeling.readLatestDraft().referenceRelationDrafts,
			revocations: relationModeling.readLatestDraft().relationRevocations,
		});
		const gesture = lastCreationGestureRef.current;
		// 在用户动作发生时读取来源证据，分析耗时不能伪造新的用户手势。
		const characteristics =
			acceptedBatchGestureCharacteristics ??
			(gesture && performance.now() - gesture.observedAt <= 1000
				? collectWebUiUserDecisionClientCharacteristicsFromTriggeringUserGestureEvent(gesture.event)
				: null);
		if ((taskEditorMode === "create" || relationModeling.hasChanges) && !characteristics) {
			setRelationAwareCreationError("请点击提交按钮或使用快捷键保存关系。");
			return false;
		}
		const operationToken = Symbol("task-editor-submission");

		// 每项操作开始时读取最新偏好；批量后续项也跟随新选择，已发起的分析继续完成。
		const automaticProjectAssignmentAnalysisEnabledForThisSubmission =
			readEffectiveUserInterfacePreferenceValue("taskProjectAssignmentAutomaticAnalysisEnabled") === true;
		submissionOperationTokenRef.current = operationToken;
		submissionInFlightRef.current = true;
		setIsRelationAwareCreationInFlight(true);
		setRelationAwareCreationError(null);
		const isCreationInProjectOfAnotherKanbanInstance =
			taskEditorMode === "create" && looksLikePeerKanbanInstanceQualifiedWorkspaceId(targetWorkspaceId);
		const pendingStorageKey = taskEditorPendingCreationStorageKey(
			editorSessionWorkspaceId ?? targetWorkspaceId,
			creationSessionId,
		);
		const priorPending =
			!isCreationInProjectOfAnotherKanbanInstance && taskEditorMode === "create"
				? readPendingTaskEditorCreationSubmission(pendingStorageKey)
				: null;
		const initialStatusLabel = isCreationInProjectOfAnotherKanbanInstance
			? "正在交给所属设备建卡…"
			: !priorPending && automaticProjectAssignmentAnalysisEnabledForThisSubmission
				? "正在分析项目归属…"
				: taskEditorMode === "edit"
					? "正在保存任务更改…"
					: "正在保存任务…";
		setTaskEditorOperationStatusText(initialStatusLabel);
		const hasRelationWorkForSingleSubmission = !promptOverride && relationModeling.hasChanges;
		let submissionOutcome: "pending" | "completed" | "failed" = "pending";
		if (batchProgress) {
			submissionProgress.update({
				currentStageLabel: `正在创建第 ${batchProgress.index + 1}/${batchProgress.total} 个任务…`,
				progressPercent: Math.min(
					95,
					Math.max(8, Math.round(((batchProgress.index + 0.3) / batchProgress.total) * 100)),
				),
				mergeDiagnostics: {
					batchIndex: batchProgress.index + 1,
					batchTotal: batchProgress.total,
					targetWorkspaceId,
				},
			});
		} else {
			const stages: FloatingFormSubmissionStageSeed[] = isCreationInProjectOfAnotherKanbanInstance
				? [
						{ id: "peer_create", label: "交给所属设备建卡" },
						...(action !== "create" ? [{ id: "starting_agent", label: "在所属设备启动任务" }] : []),
					]
				: taskEditorMode === "create"
					? [
							...(!priorPending && automaticProjectAssignmentAnalysisEnabledForThisSubmission
								? [{ id: "project_assignment", label: "分析项目归属" }]
								: []),
							{ id: "saving_card", label: "保存任务卡" },
							...(hasRelationWorkForSingleSubmission ? [{ id: "saving_relations", label: "保存任务关系" }] : []),
						]
					: [
							...(automaticProjectAssignmentAnalysisEnabledForThisSubmission
								? [{ id: "project_assignment", label: "分析项目归属" }]
								: []),
							{ id: "saving_card", label: "保存任务更改" },
							...(relationModeling.hasChanges ? [{ id: "saving_relations", label: "保存任务关系" }] : []),
							...(action !== "create" ? [{ id: "starting_agent", label: "启动任务会话" }] : []),
						];
			submissionProgress.begin({
				currentStageLabel: initialStatusLabel,
				activeStageId: stages[0]?.id,
				stages,
				autoCollapseOnStart: !(keepOpenOverride ?? createMore),
				detailSummary: selectedTargetProjectDisplayName ? `目标项目：${selectedTargetProjectDisplayName}` : null,
				diagnostics: {
					mode: taskEditorMode,
					action,
					targetWorkspaceId,
					baseRef: branchRef,
				},
			});
		}
		try {
			if (isCreationInProjectOfAnotherKanbanInstance) {
				const peerOutcome = await submitNewTaskToOwningPeerKanbanInstance({
					action,
					submittingPrompt,
					submittingTitle,
					promptOverride,
					keepOpenOverride,
					inputSnapshot,
					operationToken,
					isBatchItem: Boolean(batchProgress),
					onCardCreatedOnOwningPeer: onBatchItemCardPersisted,
				});
				if (peerOutcome === "completed") {
					submissionOutcome = "completed";
					return "completed" as const;
				}
				if (peerOutcome === "card_created_but_failed") {
					submissionOutcome = "failed";
					return "card_created_but_failed" as const;
				}
				return "failed" as const;
			}
			const assignment = priorPending
				? { workspaceId: priorPending.workspaceId, baseRef: priorPending.request.newTaskCard.baseRef }
				: automaticProjectAssignmentAnalysisEnabledForThisSubmission
					? await runTaskProjectAssignmentPreflight({
							...creationPreflight,
							workspaceId: targetWorkspaceId,
							title: submittingTitle,
							prompt: submittingPrompt,
							baseRef: branchRef,
							isStillCurrent: () =>
								latestSubmissionInputRef.current === inputSnapshot &&
								JSON.stringify({
									drafts: relationModeling.readLatestDraft().referenceRelationDrafts,
									revocations: relationModeling.readLatestDraft().relationRevocations,
								}) === relationSnapshot,
						})
					: { workspaceId: targetWorkspaceId, baseRef: branchRef };
			if (!assignment) return false;
			// 浮窗沿用开窗时的默认 Agent。归属分析可以换项目，CLI 探测必须按最终目录重做。
			let assignedNativeChat = usesNativeChat;
			if (taskEditorMode === "create" && !priorPending) {
				if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(assignment.workspaceId)) {
					setRelationAwareCreationError("分析建议的项目在其他设备上，请在所属项目中选择目标后再提交。");
					return false;
				}
				await ensureOneRuntimeAllocatedTaskIdReadyForTaskEditorSubmission(assignment.workspaceId);
				if (latestSubmissionInputRef.current !== inputSnapshot) return false;
				if (
					probeWorkspace &&
					chatAgentId &&
					assignment.workspaceId !== targetWorkspaceId &&
					(nativeChatPreference ?? autoSelectChat)
				) {
					setTaskEditorOperationStatusText(`正在检查目标项目的 ${chatAgentLabel}…`);
					const reason = await probeNativeChat(assignment.workspaceId, chatAgentId);
					if (latestSubmissionInputRef.current !== inputSnapshot) return false;
					if (!codexBatchSettings)
						setNativeAvailability({ workspaceId: assignment.workspaceId, agentId: chatAgentId, reason });
					if (reason && nativeChatPreference) {
						if (codexBatchSettings) {
							setRelationAwareCreationError(`目标项目无法使用已选的对话方式。${reason}`);
							return false;
						}
						setSelectedTargetWorkspaceId(assignment.workspaceId);
						onBranchRefChange(assignment.baseRef);
						return false;
					}
					assignedNativeChat = !reason;
				}
			}
			setTaskEditorOperationStatusText("正在保存任务…");
			if (batchProgress) {
				submissionProgress.update({
					currentStageLabel: `正在保存第 ${batchProgress.index + 1}/${batchProgress.total} 个任务…`,
				});
			} else {
				submissionProgress.advanceStage("saving_card", {
					currentStageLabel: taskEditorMode === "edit" ? "正在保存任务更改…" : "正在保存任务卡…",
					diagnostics: { workspaceId: assignment.workspaceId, baseRef: assignment.baseRef },
				});
			}
			if (attachmentPreparationPendingRef.current || latestSubmissionInputRef.current !== inputSnapshot)
				return false;
			if (!codexBatchSettings)
				acceptedAssignmentInputSnapshot = JSON.stringify({
					...(JSON.parse(inputSnapshot) as Record<string, unknown>),
					workspaceId: assignment.workspaceId,
					branchRef: assignment.baseRef,
					usesNativeChat: assignedNativeChat,
				});
			setIsTaskEditorPersisting(true);
			if (taskEditorMode === "create") {
				let pending: PendingTaskEditorCreationSubmission | null = priorPending;
				if (!pending) {
					if (!codexBatchSettings) {
						setSelectedTargetWorkspaceId(assignment.workspaceId);
						onBranchRefChange(assignment.baseRef);
					}
					let allocatedCard: BoardCard | null = null;
					const taskId = onCreate({
						keepDialogOpen: true,
						preserveFormUntilCreationConfirmed: true,
						delegateNewTaskCardPersistenceToRuntimeCreationSubmission: true,
						usesNativeChat: assignedNativeChat,
						promptOverride: submittingPrompt,
						taskNameOverride: submittingTitle,
						taskSubtitleOverride: batchProgress ? "" : taskSubtitle,
						taskDescriptionOverride: taskDescription,
						backlogTaskStartReadinessConditionsTextOverride: backlogTaskStartReadinessConditionsText,
						targetWorkspaceIdOverride: assignment.workspaceId,
						baseRefOverride: assignment.baseRef,
						onNewTaskCardPreparedForRuntimeCreationSubmission: (card) => {
							allocatedCard = card;
						},
					});
					if (!taskId || !allocatedCard || !characteristics) return false;
					const draft = relationModeling.readLatestDraft();
					pending = {
						workspaceId: assignment.workspaceId,
						editorInputSnapshot: batchPromptsAfterCurrentCard
							? JSON.stringify({
									...(JSON.parse(acceptedAssignmentInputSnapshot) as Record<string, unknown>),
									taskPrompts: [submittingPrompt, ...batchPromptsAfterCurrentCard],
								})
							: acceptedAssignmentInputSnapshot,
						openTaskAfterPersistence: action === "start_and_open",
						keepEditorOpenAfterPersistence: keepOpenOverride ?? createMore,
						batchPromptsAfterCurrentCard: batchPromptsAfterCurrentCard ?? null,
						codexBatchSettings,
						keepEditorOpenAfterBatchCompletion: createMore,
						request: {
							submissionId: createRandomUuidV4WithInsecureContextFallback(),
							newTaskCard: allocatedCard,
							suggestNameAfterCreation: !submittingTitle.trim(),
							referenceRelationDrafts: promptOverride ? [] : draft.referenceRelationDrafts,
							relationRevocations: promptOverride ? [] : draft.relationRevocations,
							startAgentAfterCreation: action !== "create",
							agentTerminalGeometryForTaskSessionSpawn: resolveAgentTerminalGeometryForTaskSessionSpawn(taskId),
							webUiUserDecisionClientCharacteristics: characteristics,
						},
					};
					savePendingTaskEditorCreationSubmission(pendingStorageKey, pending);
				}
				const activePending = pending;
				pendingSubmissionIdsAttemptedInCurrentRecoveryRoundRef.current.add(activePending.request.submissionId);
				let cardPersistedHandled = false;
				const handleCardPersistedOnce = () => {
					if (cardPersistedHandled) return;
					cardPersistedHandled = true;
					clearConfirmedPendingTaskEditorCreationSubmission(pendingStorageKey, activePending.request.submissionId);
					onTaskCreationCardPersisted?.(
						activePending.workspaceId,
						activePending.request.newTaskCard,
						activePending.request.suggestNameAfterCreation === true,
					);
				};
				const confirmedTaskCreationSubmissionStatus = await confirmTaskEditorCreationCardPersistence(
					activePending,
					{
						waitForRelationsCompletion: true,
						onCardPersisted: handleCardPersistedOnce,
						onStatusUpdate: (status) => {
							if (batchProgress || submissionOperationTokenRef.current !== operationToken) return;
							if (status.phase === "saving_relations") {
								setTaskEditorOperationStatusText("正在保存任务关系…");
								submissionProgress.advanceStage("saving_relations", {
									currentStageLabel: "正在保存任务关系…",
									addStageLabelIfMissing: "保存任务关系",
									detail: status.lastError ?? status.recoveryCondition,
									diagnostics: {
										submissionId: status.submissionId,
										taskId: status.taskId,
										phase: status.phase,
										cardPersisted: status.cardPersisted,
										relationsCompleted: status.relationsCompleted,
									},
								});
							} else if (status.phase === "saving_card") {
								submissionProgress.update({
									currentStageLabel: "正在保存任务卡…",
									mergeDiagnostics: {
										submissionId: status.submissionId,
										taskId: status.taskId,
										phase: status.phase,
									},
								});
							} else {
								submissionProgress.update({
									detailSummary: status.lastError ?? status.recoveryCondition ?? undefined,
									mergeDiagnostics: {
										submissionId: status.submissionId,
										taskId: status.taskId,
										phase: status.phase,
										cardPersisted: status.cardPersisted,
										relationsCompleted: status.relationsCompleted,
										lastError: status.lastError,
										recoveryCondition: status.recoveryCondition,
									},
								});
							}
						},
					},
				);
				handleCardPersistedOnce();
				if (
					confirmedTaskCreationSubmissionStatus.relationsCompleted &&
					activePending.request.referenceRelationDrafts.length > 0
				) {
					invalidateRelatedPreviewCachesForSavedRelations(
						{
							workUnitType: "kanban_board_card",
							workspaceId: activePending.workspaceId,
							taskId: activePending.request.newTaskCard.id,
							taskIncarnationCreatedAtEpochMs: activePending.request.newTaskCard.createdAt,
						},
						activePending.request.referenceRelationDrafts,
					);
				}
				if (automaticProjectAssignmentAnalysisEnabledForThisSubmission && !priorPending)
					rememberTaskProjectAssignmentAnalysisAccepted(
						activePending.workspaceId,
						activePending.request.newTaskCard.id,
						submittingTitle,
						submittingPrompt,
					);
				if (submissionOperationTokenRef.current !== operationToken) {
					submissionOutcome = "completed";
					return true;
				}
				const submittedInputStillCurrent =
					isSubmittedInputStillCurrent() &&
					!(
						priorPending &&
						(priorPending.editorDraftWasExplicitlyDiscarded || priorPending.editorInputSnapshot !== inputSnapshot)
					);
				if (!confirmedTaskCreationSubmissionStatus.relationsCompleted) {
					const reason =
						confirmedTaskCreationSubmissionStatus.lastError ??
						confirmedTaskCreationSubmissionStatus.recoveryCondition ??
						"关联关系尚未完成保存。";
					const message = `任务卡 ${activePending.request.newTaskCard.id} 已保存，但关联关系尚未完成：${reason} 请勿重复提交；可在任务详情中查看或由后台继续恢复。`;
					submissionOutcome = "failed";
					setRelationAwareCreationError(message);
					notifyError(message);
					submissionProgress.fail(message, {
						stageId: "saving_relations",
						currentStageLabel: "关联关系尚未完成",
						diagnostics: {
							submissionId: activePending.request.submissionId,
							taskId: activePending.request.newTaskCard.id,
							phase: confirmedTaskCreationSubmissionStatus.phase,
							cardPersisted: true,
							relationsCompleted: false,
							lastError: confirmedTaskCreationSubmissionStatus.lastError,
							recoveryCondition: confirmedTaskCreationSubmissionStatus.recoveryCondition,
						},
					});
					// 卡片已落盘：若用户未再修改输入则清空原草稿，杜绝再次点击提交产生第二张卡。
					if (!promptOverride && submittedInputStillCurrent) {
						relationModeling.discard();
						resetForCreateMore();
					}
					return false;
				}
				if (!submittedInputStillCurrent) {
					const message = "原创建请求已确认保存，后来填写的内容已保留；再次提交将创建独立新任务。";
					submissionOutcome = "failed";
					setRelationAwareCreationError(message);
					submissionProgress.fail(message, {
						currentStageLabel: "任务已保存（输入有变更）",
						diagnostics: {
							submissionId: activePending.request.submissionId,
							taskId: activePending.request.newTaskCard.id,
						},
					});
					return false;
				}
				submissionOutcome = "completed";
				if (!batchProgress) {
					submissionProgress.complete({ currentStageLabel: "任务已创建" });
					submissionProgress.clear();
				}
				if (!promptOverride) relationModeling.discard();
				const keepOpen = activePending.keepEditorOpenAfterPersistence;
				if (!promptOverride) resetForCreateMore();
				if (!keepOpen) onOpenChange(false);
				if (
					activePending.openTaskAfterPersistence &&
					confirmedTaskCreationSubmissionStatus.phase !== "identity_conflict"
				)
					onOpenCreatedTaskWithRelations?.(
						activePending.workspaceId,
						activePending.request.newTaskCard.id,
						activePending.request.newTaskCard.createdAt,
					);
				return true;
			}
			if (!isSubmittedInputStillCurrent()) throw new Error("编辑内容或权限已变化，请重新核对后保存。");
			setSelectedTargetWorkspaceId(assignment.workspaceId);
			onBranchRefChange(assignment.baseRef);
			let persistence: Promise<boolean> | null = null;
			const taskId = onCreate({
				keepDialogOpen: true,
				preserveFormUntilCreationConfirmed: true,
				promptOverride: submittingPrompt,
				editDefaultAgentId: effectiveDefaultAgentIdForStartupSettings ?? null,
				taskNameOverride: submittingTitle,
				taskSubtitleOverride: taskSubtitle,
				taskDescriptionOverride: taskDescription,
				backlogTaskStartReadinessConditionsTextOverride: backlogTaskStartReadinessConditionsText,
				targetWorkspaceIdOverride: assignment.workspaceId,
				baseRefOverride: assignment.baseRef,
				onTaskPersistenceRequested: (requested) => {
					persistence = requested;
				},
			});
			if (!taskId) return false;
			if (persistence && !(await persistence)) throw new Error("任务更改尚未保存，草稿已保留。");
			if (!isSubmittedInputStillCurrent())
				throw new Error("提交期间输入又有更改，新的草稿已保留，请核对后再次保存。");
			if (relationModeling.hasChanges && characteristics) {
				setTaskEditorOperationStatusText("正在保存任务关系…");
				submissionProgress.advanceStage("saving_relations", {
					currentStageLabel: "正在保存任务关系…",
					diagnostics: { taskId, workspaceId: assignment.workspaceId },
				});
				const latestRelationDraftBeforeSave = relationModeling.readLatestDraft();
				const submittedRelationDrafts = latestRelationDraftBeforeSave.referenceRelationDrafts;
				const submittedRevocationIds = latestRelationDraftBeforeSave.relationRevocations.map(
					(entry) => entry.relationId,
				);
				await relationModeling.applyToTask(taskId, characteristics, assignment.workspaceId);
				invalidateRelatedPreviewCachesForSavedRelations(
					editingTaskSnapshot
						? {
								workUnitType: "kanban_board_card",
								workspaceId: assignment.workspaceId,
								taskId,
								taskIncarnationCreatedAtEpochMs: editingTaskSnapshot.createdAt,
							}
						: null,
					submittedRelationDrafts,
					submittedRevocationIds,
				);
				// 保存只消费本次关系草稿；随后出现的真实输入仍按原快照保护。
				acceptedRelationSavedInputSnapshot = JSON.stringify({
					...(JSON.parse(acceptedAssignmentInputSnapshot) as Record<string, unknown>),
					referenceRelationDrafts: [],
					relationRevocations: [],
					invalidReferenceRelationDetailsFormsByDraftId: undefined,
				});
			}
			if (!isSubmittedInputStillCurrent())
				throw new Error("保存关系期间输入又有更改，新的草稿已保留，尚未启动任务。");
			if (automaticProjectAssignmentAnalysisEnabledForThisSubmission)
				rememberTaskProjectAssignmentAnalysisAccepted(
					assignment.workspaceId,
					taskId,
					submittingTitle,
					submittingPrompt,
				);
			if (action !== "create") {
				submissionProgress.advanceStage("starting_agent", {
					currentStageLabel: "正在启动任务会话…",
					diagnostics: { taskId, workspaceId: assignment.workspaceId },
				});
				const createdAt = await startCreatedTaskAgentSession(
					assignment.workspaceId,
					taskId,
					editingTaskSnapshot?.createdAt,
				);
				if (action === "start_and_open")
					onOpenCreatedTaskWithRelations?.(assignment.workspaceId, taskId, createdAt);
			}
			submissionOutcome = "completed";
			submissionProgress.complete({ currentStageLabel: "任务更改已保存" });
			submissionProgress.clear();
			relationModeling.discard();
			if (!isSubmittedInputStillCurrent()) return true;
			if (!keepOpenOverride) onOpenChange(false);
			else if (!promptOverride) resetForCreateMore();
			return true;
		} catch (failure) {
			const message = failure instanceof Error ? failure.message : String(failure);
			if (submissionOperationTokenRef.current === operationToken) {
				submissionOutcome = "failed";
				setRelationAwareCreationError(message);
				notifyError(message);
				submissionProgress.fail(message, {
					diagnostics: {
						mode: taskEditorMode,
						action,
						targetWorkspaceId,
						...(batchProgress ? { batchIndex: batchProgress.index + 1, batchTotal: batchProgress.total } : {}),
					},
				});
			}
			return false;
		} finally {
			if (submissionOperationTokenRef.current === operationToken) {
				submissionInFlightRef.current = false;
				submissionOperationTokenRef.current = null;
				setIsRelationAwareCreationInFlight(false);
				setIsTaskEditorPersisting(false);
				setTaskEditorOperationStatusText(null);
				if (submissionOutcome === "pending") {
					submissionProgress.clear();
				}
			}
		}
	};
	useEffect(() => {
		if (!open || taskEditorMode !== "create" || !editorSessionWorkspaceId) {
			setPendingCreationDraftHydratedForWorkspaceId(null);
			return;
		}
		// 远端开窗后改选本机，关系草稿随本机目标读取，待确认提交仍按开窗来源和窗口 ID 恢复。
		if (
			!relationModeling.ready ||
			targetIsProjectOfAnotherKanbanInstance ||
			pendingCreationDraftHydratedForWorkspaceId === editorSessionWorkspaceId
		)
			return;
		const key = taskEditorPendingCreationStorageKey(editorSessionWorkspaceId, creationSessionId);
		const pending = readPendingTaskEditorCreationSubmission(key);
		if (
			pending &&
			!pending.editorDraftWasExplicitlyDiscarded &&
			!promptDraft.trim() &&
			!taskName?.trim() &&
			!taskSubtitle.trim() &&
			!images.length &&
			!taskPrompts.length &&
			!hasUnstagedRelationForm
		) {
			const card = pending.request.newTaskCard;
			const batch = pending.codexBatchSettings;
			const restoreNativeChat = batch ? (batch.nativeChatPreference ?? undefined) : !!card.initialSessionTransport;
			const restoredAgentId = batch ? (batch.agentId ?? "codex") : card.agentId;
			if (restoredAgentId) onAgentIdChange?.(restoredAgentId);
			if (getNativeChatTransport(restoredAgentId ?? selectedAgentId ?? null))
				onUsesNativeChatChange?.(restoreNativeChat);
			setPromptDraft(card.prompt);
			propagatePromptDraft(card.prompt);
			setTaskName(card.title);
			onTaskSubtitleChange?.(card.taskSubtitle ?? "");
			onBacklogTaskStartReadinessConditionsTextChange?.(card.backlogTaskStartReadinessConditionsText ?? "");
			onImagesChange(card.images ?? []);
			setSelectedTargetWorkspaceId(batch?.workspaceId ?? pending.workspaceId);
			onBranchRefChange(batch?.baseRef ?? card.baseRef);
			const batchPrompts = pending.batchPromptsAfterCurrentCard
				? [card.prompt, ...pending.batchPromptsAfterCurrentCard]
				: [];
			setMode(pending.batchPromptsAfterCurrentCard ? "multi" : "single");
			setTaskPrompts(batchPrompts);
			pending.editorInputSnapshot = JSON.stringify({
				// 直接沿用表单键序，避免 JSON 往返丢弃原本为空的 Agent 字段，造成冻结请求误判为已修改。
				...submissionInput,
				...(restoredAgentId ? { agentId: restoredAgentId } : {}),
				usesNativeChat: restoreNativeChat,
				workspaceId: batch?.workspaceId ?? pending.workspaceId,
				branchRef: batch?.baseRef ?? card.baseRef,
				prompt: card.prompt,
				taskSubtitle: card.taskSubtitle ?? "",
				backlogTaskStartReadinessConditionsText: card.backlogTaskStartReadinessConditionsText ?? "",
				title: card.title,
				images: card.images ?? [],
				mode: pending.batchPromptsAfterCurrentCard ? "multi" : "single",
				taskPrompts: batchPrompts,
				referenceRelationDrafts: pending.request.referenceRelationDrafts,
				relationRevocations: pending.request.relationRevocations,
				invalidReferenceRelationDetailsFormsByDraftId: undefined,
				hasUnstagedRelationForm: false,
			});
			savePendingTaskEditorCreationSubmission(key, pending);
		}
		const savedBatch = localStorage.getItem(`${key}:remaining-batch-prompts`);
		if (!pending && savedBatch && !promptDraft.trim() && !taskPrompts.length) {
			const saved: unknown = JSON.parse(savedBatch);
			const remaining: unknown = saved && typeof saved === "object" && "prompts" in saved ? saved.prompts : saved;
			if (Array.isArray(remaining) && remaining.every((entry) => typeof entry === "string") && remaining.length) {
				setMode("multi");
				setTaskPrompts(remaining);
				const batch =
					saved && typeof saved === "object" && "codexBatchSettings" in saved
						? codexBatchSettingsSchema.safeParse(saved.codexBatchSettings).data
						: undefined;
				if (batch) {
					setSelectedTargetWorkspaceId(batch.workspaceId);
					onBranchRefChange(batch.baseRef);
				}
				const restoredAgentId = batch
					? (batch.agentId ?? "codex")
					: saved && typeof saved === "object" && "agentId" in saved
						? RUNTIME_LAUNCH_SUPPORTED_AGENT_IDS.find((id) => id === saved.agentId)
						: undefined;
				if (restoredAgentId) onAgentIdChange?.(restoredAgentId);
				if (batch) onUsesNativeChatChange?.(batch.nativeChatPreference ?? undefined);
				else if (saved && typeof saved === "object" && "initialSessionTransport" in saved) {
					onUsesNativeChatChange?.(
						saved.initialSessionTransport === getNativeChatTransport(restoredAgentId ?? selectedAgentId ?? null),
					);
				} else if (shouldDefaultToNativeChat(restoredAgentId ?? selectedAgentId)) onUsesNativeChatChange?.(false);
				if (
					saved &&
					typeof saved === "object" &&
					"backlogTaskStartReadinessConditionsText" in saved &&
					typeof saved.backlogTaskStartReadinessConditionsText === "string"
				)
					onBacklogTaskStartReadinessConditionsTextChange?.(saved.backlogTaskStartReadinessConditionsText);
			}
		}
		setPendingCreationDraftHydratedForWorkspaceId(editorSessionWorkspaceId);
	}, [
		open,
		taskEditorMode,
		editorSessionWorkspaceId,
		creationSessionId,
		targetIsProjectOfAnotherKanbanInstance,
		relationModeling.ready,
		pendingCreationDraftHydratedForWorkspaceId,
	]);

	useEffect(() => {
		if (
			!open ||
			taskEditorMode !== "create" ||
			!editorSessionWorkspaceId ||
			pendingCreationDraftHydratedForWorkspaceId !== editorSessionWorkspaceId
		)
			return;
		let cancelled = false;
		let reading = false;
		const generation = editorDialogGenerationRef.current;
		const key = taskEditorPendingCreationStorageKey(editorSessionWorkspaceId, creationSessionId);

		const reconcile = async () => {
			if (reading || submissionInFlightRef.current) return;
			reading = true;
			let lockedSubmissionForReconcile = false;
			let reconcileProgressStarted = false;
			const acquireReconcileSubmissionLock = (stageLabel: string, stageId: "saving_card" | "saving_relations") => {
				if (!lockedSubmissionForReconcile) {
					lockedSubmissionForReconcile = true;
					submissionInFlightRef.current = true;
					setIsRelationAwareCreationInFlight(true);
					setIsTaskEditorPersisting(true);
				}
				setTaskEditorOperationStatusText(stageLabel);
				if (!reconcileProgressStarted) {
					reconcileProgressStarted = true;
					submissionProgress.begin({
						currentStageLabel: stageLabel,
						stages: [
							{ id: "saving_card", label: "核验任务卡保存" },
							{ id: "saving_relations", label: "等待关联关系落盘" },
						],
						activeStageId: stageId,
						autoCollapseOnStart: false,
					});
				} else {
					submissionProgress.advanceStage(stageId, { currentStageLabel: stageLabel });
				}
			};
			try {
				const pending = readPendingTaskEditorCreationSubmission(key);
				if (!pending) {
					return;
				}
				const inputAtRead = latestSubmissionInputRef.current;
				let status: TaskEditorCreationSubmissionStatus | null;
				try {
					status = await readTaskEditorCreationSubmissionStatus(pending.workspaceId, pending.request.submissionId);
				} catch (error) {
					pendingSubmissionConnectionWasUnavailableRef.current = true;
					throw error;
				}
				if (cancelled || editorDialogGenerationRef.current !== generation || submissionInFlightRef.current) return;
				if (pendingSubmissionConnectionWasUnavailableRef.current) {
					pendingSubmissionConnectionWasUnavailableRef.current = false;
					pendingSubmissionIdsAttemptedInCurrentRecoveryRoundRef.current.delete(pending.request.submissionId);
				}
				let cardPersistedHandled = false;
				const handleReconciledCardPersistedOnce = () => {
					if (cardPersistedHandled) return;
					cardPersistedHandled = true;
					clearConfirmedPendingTaskEditorCreationSubmission(key, pending.request.submissionId);
					onTaskCreationCardPersisted?.(pending.workspaceId, pending.request.newTaskCard, false);
				};
				if (
					!status &&
					!pendingSubmissionIdsAttemptedInCurrentRecoveryRoundRef.current.has(pending.request.submissionId)
				) {
					pendingSubmissionIdsAttemptedInCurrentRecoveryRoundRef.current.add(pending.request.submissionId);
					acquireReconcileSubmissionLock("正在核验原创建请求…", "saving_card");
					status = await confirmTaskEditorCreationCardPersistence(pending, {
						waitForRelationsCompletion: true,
						onCardPersisted: handleReconciledCardPersistedOnce,
						onStatusUpdate: (nextStatus) => {
							if (cancelled || editorDialogGenerationRef.current !== generation) return;
							if (nextStatus.phase === "saving_relations") {
								setTaskEditorOperationStatusText("正在保存任务关系…");
								submissionProgress.advanceStage("saving_relations", {
									currentStageLabel: "正在保存任务关系…",
									detail: nextStatus.lastError ?? nextStatus.recoveryCondition,
								});
							}
						},
					});
				} else if (
					status?.cardPersisted &&
					!status.relationsCompleted &&
					(status.phase === "saving_relations" || status.phase === "saving_card")
				) {
					// 卡片已落盘但关系仍在写入（含刚写完卡、phase 尚未翻到 saving_relations 的瞬态窗口）：
					// 先锁住编辑器防重复建卡，再清本地 pending 键并等关系完成。
					acquireReconcileSubmissionLock("正在等待任务关系落盘…", "saving_relations");
					handleReconciledCardPersistedOnce();
					status = await confirmTaskEditorCreationCardPersistence(pending, {
						waitForRelationsCompletion: true,
						onStatusUpdate: (nextStatus) => {
							if (cancelled || editorDialogGenerationRef.current !== generation) return;
							if (nextStatus.phase === "saving_relations") {
								submissionProgress.advanceStage("saving_relations", {
									currentStageLabel: "正在保存任务关系…",
									detail: nextStatus.lastError ?? nextStatus.recoveryCondition,
								});
							}
						},
					});
				}
				if (
					cancelled ||
					(submissionInFlightRef.current && !lockedSubmissionForReconcile) ||
					editorDialogGenerationRef.current !== generation ||
					!status?.cardPersisted
				)
					return;
				handleReconciledCardPersistedOnce();
				if (status.relationsCompleted && pending.request.referenceRelationDrafts.length > 0) {
					invalidateRelatedPreviewCachesForSavedRelations(
						{
							workUnitType: "kanban_board_card",
							workspaceId: pending.workspaceId,
							taskId: pending.request.newTaskCard.id,
							taskIncarnationCreatedAtEpochMs: pending.request.newTaskCard.createdAt,
						},
						pending.request.referenceRelationDrafts,
					);
				}
				if (pending.editorDraftWasExplicitlyDiscarded) return;
				if (!status.relationsCompleted) {
					const reason = status.lastError ?? status.recoveryCondition ?? "关联关系尚未完成保存。";
					const message = `原创建请求的任务卡 ${pending.request.newTaskCard.id} 已保存，但关联关系尚未完成：${reason} 请勿重复提交；可在任务详情中查看或由后台继续恢复。`;
					setRelationAwareCreationError(message);
					if (reconcileProgressStarted) {
						submissionProgress.fail(message, {
							stageId: "saving_relations",
							currentStageLabel: "关联关系尚未完成",
							diagnostics: {
								submissionId: pending.request.submissionId,
								taskId: pending.request.newTaskCard.id,
								phase: status.phase,
							},
						});
					}
					if (
						latestSubmissionInputRef.current === inputAtRead &&
						pending.editorInputSnapshot === inputAtRead &&
						!pending.batchPromptsAfterCurrentCard
					) {
						relationModeling.discard();
						resetForCreateMore();
					}
					return;
				}
				if (reconcileProgressStarted) {
					submissionProgress.clear();
				}
				if (latestSubmissionInputRef.current !== inputAtRead || pending.editorInputSnapshot !== inputAtRead) {
					setRelationAwareCreationError("原创建请求已确认保存，后来填写的内容已保留；再次提交将创建独立新任务。");
					return;
				}
				if (pending.batchPromptsAfterCurrentCard) {
					const remaining = pending.batchPromptsAfterCurrentCard;
					localStorage.setItem(
						`${key}:remaining-batch-prompts`,
						JSON.stringify({
							prompts: remaining,
							agentId: pending.request.newTaskCard.agentId ?? effectiveDefaultAgentIdForStartupSettings,
							codexBatchSettings: pending.codexBatchSettings,
							initialSessionTransport: pending.codexBatchSettings
								? undefined
								: pending.request.newTaskCard.initialSessionTransport,
							backlogTaskStartReadinessConditionsText:
								pending.request.newTaskCard.backlogTaskStartReadinessConditionsText ?? "",
						}),
					);
					setTaskPrompts(remaining);
					if (remaining.length) return;
					localStorage.removeItem(`${key}:remaining-batch-prompts`);
					resetForCreateMore();
					if (!pending.keepEditorOpenAfterBatchCompletion) onOpenChangeRef.current(false);
					return;
				} else {
					relationModeling.discard();
					resetForCreateMore();
				}
				if (!pending.keepEditorOpenAfterPersistence) onOpenChangeRef.current(false);
				if (pending.openTaskAfterPersistence && status.phase !== "identity_conflict")
					onOpenCreatedTaskWithRelations?.(
						pending.workspaceId,
						pending.request.newTaskCard.id,
						pending.request.newTaskCard.createdAt,
					);
			} catch (error) {
				if (!cancelled) {
					const message = `正在核验原创建请求，输入已保留：${error instanceof Error ? error.message : String(error)}`;
					setRelationAwareCreationError(message);
					if (reconcileProgressStarted) {
						submissionProgress.fail(message);
					}
				}
			} finally {
				if (lockedSubmissionForReconcile && editorDialogGenerationRef.current === generation) {
					submissionInFlightRef.current = false;
					setIsRelationAwareCreationInFlight(false);
					setIsTaskEditorPersisting(false);
					setTaskEditorOperationStatusText(null);
					submissionProgress.clearIfRunning();
				}
				reading = false;
			}
		};
		void reconcile();
		const interval = setInterval(() => void reconcile(), 5_000);
		const resumeAfterDependencyRecovery = () => {
			pendingSubmissionIdsAttemptedInCurrentRecoveryRoundRef.current.clear();
			void reconcile();
		};
		const resumeWhenVisible = () => {
			if (document.visibilityState === "visible") resumeAfterDependencyRecovery();
		};
		const unsubscribe = subscribeToTaskVisualizationBrowserEvents((event) => {
			if (event.type === "stream_reconnected" && event.workspaceId === editorSessionWorkspaceId)
				resumeAfterDependencyRecovery();
		});
		window.addEventListener("online", resumeAfterDependencyRecovery);
		document.addEventListener("visibilitychange", resumeWhenVisible);
		return () => {
			cancelled = true;
			clearInterval(interval);
			unsubscribe();
			window.removeEventListener("online", resumeAfterDependencyRecovery);
			document.removeEventListener("visibilitychange", resumeWhenVisible);
		};
	}, [
		open,
		taskEditorMode,
		editorSessionWorkspaceId,
		pendingCreationDraftHydratedForWorkspaceId,
		onTaskCreationCardPersisted,
		creationSessionId,
		onOpenCreatedTaskWithRelations,
		resetForCreateMore,
	]);
	const handleCreateSingle = () => {
		void submitSingleTask("create");
	};
	const handleCreateAndStartSingle = () => {
		void submitSingleTask("start");
	};
	const handleCreateStartAndOpenSingle = () => {
		void submitSingleTask("start_and_open");
	};

	const handleRunSingleStartAction = useCallback(
		(action: TaskCreateStartAction) => {
			setPrimaryStartAction(action);
			if (action === "start_and_open") {
				handleCreateStartAndOpenSingle();
				return;
			}
			handleCreateAndStartSingle();
		},
		[handleCreateAndStartSingle, handleCreateStartAndOpenSingle, setPrimaryStartAction],
	);

	const submitMultipleTasks = async (action: "create" | "start") => {
		if (
			selectedTaskCreationTargetUnavailableReason ||
			nativeChatBlocked ||
			attachmentPreparationPendingRef.current ||
			batchSubmissionInFlightRef.current ||
			submissionInFlightRef.current
		)
			return;
		const gesture = lastCreationGestureRef.current;
		if (!gesture || performance.now() - gesture.observedAt > 1000) return;
		const batchGestureCharacteristics = collectWebUiUserDecisionClientCharacteristicsFromTriggeringUserGestureEvent(
			gesture.event,
		);
		batchSubmissionInFlightRef.current = true;
		try {
			const prompts = getValidPrompts();
			const generation = editorDialogGenerationRef.current;
			const batchStorageKey = `${taskEditorPendingCreationStorageKey(editorSessionWorkspaceId ?? targetWorkspaceId ?? "unavailable", creationSessionId)}:remaining-batch-prompts`;
			const saveRemainingBatch = (remaining: string[]) =>
				localStorage.setItem(
					batchStorageKey,
					JSON.stringify({
						prompts: remaining,
						agentId: agentId ?? effectiveDefaultAgentIdForStartupSettings,
						codexBatchSettings,
						backlogTaskStartReadinessConditionsText,
					}),
				);
			saveRemainingBatch(prompts);
			if (prompts.length > 0) {
				submissionProgress.begin({
					currentStageLabel: `正在创建第 1/${prompts.length} 个任务…`,
					progressPercent: 8,
					autoCollapseOnStart: !createMore,
					detailSummary: selectedTargetProjectDisplayName
						? `目标项目：${selectedTargetProjectDisplayName} · 共 ${prompts.length} 个任务`
						: `共 ${prompts.length} 个任务`,
					diagnostics: {
						mode: "multi",
						action,
						total: prompts.length,
						targetWorkspaceId,
					},
				});
			}
			for (let index = 0; index < prompts.length; index++) {
				const remainingAfterCurrent = prompts.slice(index + 1);
				let batchItemAlreadyPersisted = false;
				const result = await submitSingleTask(
					action,
					prompts[index],
					true,
					remainingAfterCurrent,
					batchGestureCharacteristics,
					{ index, total: prompts.length },
					() => {
						batchItemAlreadyPersisted = true;
						if (remainingAfterCurrent.length > 0) {
							saveRemainingBatch(remainingAfterCurrent);
						} else {
							localStorage.removeItem(batchStorageKey);
						}
					},
				);
				if (editorDialogGenerationRef.current !== generation) return;
				if (
					result === "card_created_but_failed" ||
					(batchItemAlreadyPersisted && result !== true && result !== "completed")
				) {
					if (remainingAfterCurrent.length > 0) {
						saveRemainingBatch(remainingAfterCurrent);
						setTaskPrompts(remainingAfterCurrent);
					} else {
						localStorage.removeItem(batchStorageKey);
						setTaskPrompts([""]);
					}
					submissionProgress.clearIfRunning();
					return;
				}
				if (result !== true && result !== "completed") {
					submissionProgress.clearIfRunning();
					setTaskPrompts(prompts.slice(index));
					return;
				}
				saveRemainingBatch(remainingAfterCurrent);
			}
			localStorage.removeItem(batchStorageKey);
			submissionProgress.complete({ currentStageLabel: `已完成 ${prompts.length} 个任务创建` });
			submissionProgress.clear();
			if (createMore) resetForCreateMore();
			else onOpenChange(false);
		} finally {
			submissionProgress.clearIfRunning();
			batchSubmissionInFlightRef.current = false;
		}
	};
	const handleCreateAll = () => {
		void submitMultipleTasks("create");
	};
	const handleCreateAndStartAll = () => {
		void submitMultipleTasks("start");
	};

	const handleAnalyzeProject = async () => {
		if (!targetWorkspaceId || !promptDraft.trim() || submissionInFlightRef.current) return;
		const snapshot = latestSubmissionInputRef.current;
		const operationToken = Symbol("manual-task-project-analysis");
		submissionOperationTokenRef.current = operationToken;
		submissionInFlightRef.current = true;
		setIsRelationAwareCreationInFlight(true);
		setTaskEditorOperationStatusText("正在分析项目归属…");
		try {
			const result = await runTaskProjectAssignmentPreflight({
				...creationPreflight,
				workspaceId: targetWorkspaceId,
				title: taskName,
				prompt: promptDraft,
				baseRef: branchRef,
				isStillCurrent: () => latestSubmissionInputRef.current === snapshot,
			});
			if (result) {
				setSelectedTargetWorkspaceId(result.workspaceId);
				onBranchRefChange(result.baseRef);
			}
		} catch (failure) {
			notifyError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			if (submissionOperationTokenRef.current === operationToken) {
				submissionInFlightRef.current = false;
				submissionOperationTokenRef.current = null;
				setIsRelationAwareCreationInFlight(false);
				setTaskEditorOperationStatusText(null);
			}
		}
	};

	const handleInputKeyDown = useCallback(
		(index: number, event: React.KeyboardEvent<HTMLInputElement>) => {
			// 输入法组字期间，按键属于输入法本身（上屏字符原文、翻候选页、取消组字），处理器必须整体让开。
			if (isKeyboardEventEmittedDuringImeComposition(event)) {
				return;
			}
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				// 提交组合键交给浮窗宿主，避免先命中「新增下一项」。
				return;
			}
			if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				handleAddTask(index);
				return;
			}
			if (event.key === "Backspace" && taskPrompts[index] === "" && taskPrompts.length > 1) {
				event.preventDefault();
				handleRemoveTask(index);
			}
		},
		[handleAddTask, handleRemoveTask, taskPrompts],
	);

	const setInputRef = useCallback((index: number, el: HTMLInputElement | null) => {
		inputRefs.current[index] = el;
	}, []);

	const showBranchStatus =
		taskEditorMode === "create" &&
		!selectedTaskCreationTargetUnavailableReason &&
		(!branchRef ||
			activeBranchLoad?.status === "failed" ||
			activeBranchLoad?.status === "denied" ||
			activeBranchLoad?.status === "loading");
	const needsBranchSelection = !branchRef && effectiveBranchOptions.length > 0;
	const branchTarget = selectedTargetProjectDisplayName ?? "目标项目";
	const primaryActionDisabled =
		startupConflict ||
		nativeChatBlocked ||
		Boolean(editingUnavailable) ||
		Boolean(selectedTaskCreationTargetUnavailableReason) ||
		isPreparingAttachments ||
		cannotSubmitBranch ||
		(mode === "multi" ? validTaskCount === 0 : !hasPromptDraftContent && !allowsEmptyPrompt) ||
		Boolean(codexReasoningEffortValidationError) ||
		isSessionInitializationBlocked ||
		isTaskCreationWaitingForRelationDraftHydration ||
		isRelationAwareCreationInFlight;
	const handlePrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: () => (mode === "multi" ? handleCreateAll() : handleCreateSingle()),
		disabled: primaryActionDisabled,
	});
	const handleEditorKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
		handlePrimaryActionKeyDown(event);
		if (isKeyboardEventEmittedDuringImeComposition(event)) {
			event.stopPropagation();
			return;
		}
		if (event.defaultPrevented || event.key !== "Enter") return;
		if (!event.currentTarget.contains(event.target as Node)) return;
		if (event.altKey && event.shiftKey && onCreateStartAndOpen && mode === "single") {
			event.preventDefault();
			event.stopPropagation();
			if (event.repeat || primaryActionDisabled) return;
			handleRunSingleStartAction("start_and_open");
		} else if (!event.altKey && event.shiftKey && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			event.stopPropagation();
			if (event.repeat || primaryActionDisabled) return;
			if (mode === "multi") handleCreateAndStartAll();
			else handleRunSingleStartAction("start");
		}
	};

	// 创建与编辑在显式关闭时共用未保存更改守卫。
	// 每次渲染刷新「当前表单」快照，供关闭时与打开时的基线比较。
	const currentFormSnapshot: TaskCreateFormSnapshot = {
		prompt: promptDraft,
		taskSubtitle,
		taskDescription,
		backlogTaskStartReadinessConditionsText,
		taskName,
		multiPromptContent: taskPrompts
			.map((value) => value.trim())
			.filter(Boolean)
			.join("\n"),
		imageCount: images.length,
		startInPlanMode,
		taskAgentPermissionMode,
		codexReasoningEffortOverride,
		usesNativeChat: nativeChatPreference,
		taskConversationMode,
		branchRef,
		worktreeMode,
		agentId,
		terminalAgentModelOverrideSettings,
		taskAgentSessionInitialization,
		projectWorkspaceId: targetWorkspaceId,
	};
	const latestFormSnapshotRef = useRef(currentFormSnapshot);
	latestFormSnapshotRef.current = currentFormSnapshot;
	const baselineFormSnapshotRef = useRef<TaskCreateFormSnapshot | null>(null);

	// 打开那一刻捕获基线；关闭时清空。基线来自当次打开后 settle 的默认值。
	useEffect(() => {
		baselineFormSnapshotRef.current = open ? latestFormSnapshotRef.current : null;
	}, [open]);

	const handleCloseRequest = useCallback(() => {
		if (isRelationAwareCreationInFlight) return;
		const baseline = baselineFormSnapshotRef.current;
		const hasEdits = baseline ? hasTaskCreateFormEdits(latestFormSnapshotRef.current, baseline) : false;
		if (
			hasEdits ||
			isSessionInitializationBlocked ||
			relationModeling.hasChanges ||
			relationModeling.draft.createdTaskId ||
			hasUnstagedRelationForm
		) {
			setIsDiscardConfirmOpen(true);
			return;
		}
		onOpenChange(false);
	}, [
		onOpenChange,
		isSessionInitializationBlocked,
		relationModeling.hasChanges,
		relationModeling.draft.createdTaskId,
		hasUnstagedRelationForm,
		isRelationAwareCreationInFlight,
	]);

	// X 关闭按钮走 Radix Close → onOpenChange(false)；Esc / 点击外部各自 preventDefault
	// 后也汇到这里。create 模式统一经 handleCloseRequest 守卫；edit 模式直通 base 语义。
	const handleDialogOpenChange = useCallback(
		(nextOpen: boolean) => {
			if (nextOpen) {
				onOpenChange(true);
				return;
			}
			if (open) {
				handleCloseRequest();
				return;
			}
			onOpenChange(false);
		},
		[handleCloseRequest, open, onOpenChange],
	);

	const handleConfirmDiscard = useCallback(() => {
		setIsDiscardConfirmOpen(false);
		if (taskEditorMode === "create" && editorSessionWorkspaceId) {
			const key = taskEditorPendingCreationStorageKey(editorSessionWorkspaceId, creationSessionId);
			localStorage.removeItem(`${key}:remaining-batch-prompts`);
			const pending = readPendingTaskEditorCreationSubmission(key);
			if (pending)
				savePendingTaskEditorCreationSubmission(key, {
					...pending,
					editorDraftWasExplicitlyDiscarded: true,
					batchPromptsAfterCurrentCard: null,
				});
			setTaskPrompts([]);
			setMode("single");
		}
		relationModeling.discard();
		if (
			seedAwaitingDiscardConfirmation &&
			seedAwaitingDiscardConfirmation.workspaceId === editorSessionWorkspaceId &&
			seedAwaitingDiscardConfirmation.initializationId === taskCreationDraftSeed?.initializationId
		) {
			onImagesChange([]);
			onTaskSubtitleChange?.("");
			onTaskDescriptionChange?.("");
			onBacklogTaskStartReadinessConditionsTextChange?.("");
			setSelectedTargetWorkspaceId(seedAwaitingDiscardConfirmation.workspaceId);
			initializeTaskCreationDraftFromSeed(seedAwaitingDiscardConfirmation, { overwriteTextEvenWhenEmpty: true });
			setSeedAwaitingDiscardConfirmation(null);
			return;
		}
		onOpenChange(false);
	}, [
		onOpenChange,
		onImagesChange,
		onTaskSubtitleChange,
		onTaskDescriptionChange,
		onBacklogTaskStartReadinessConditionsTextChange,
		setSelectedTargetWorkspaceId,
		relationModeling.discard,
		taskEditorMode,
		editorSessionWorkspaceId,
		creationSessionId,
		seedAwaitingDiscardConfirmation,
		taskCreationDraftSeed,
		initializeTaskCreationDraftFromSeed,
	]);

	const handleCancelDiscard = useCallback(() => {
		if (seedAwaitingDiscardConfirmation) {
			setProcessedSeedInitializationId(seedAwaitingDiscardConfirmation.initializationId);
			setSeedAwaitingDiscardConfirmation(null);
		}
		setIsDiscardConfirmOpen(false);
	}, [seedAwaitingDiscardConfirmation]);

	const dialogTitle =
		taskEditorMode === "edit"
			? "编辑 Backlog 任务"
			: mode === "multi"
				? `New tasks${validTaskCount > 0 ? ` (${validTaskCount})` : ""}`
				: "创建任务";

	const taskCountLabel = validTaskCount === 1 ? "task" : "tasks";
	const primaryStartLabel =
		taskEditorMode === "edit"
			? effectivePrimaryStartAction === "start"
				? "保存并启动"
				: "保存、启动并打开"
			: effectivePrimaryStartAction === "start"
				? "创建并启动"
				: "创建、启动并打开";
	const primaryStartShortcutModifier = effectivePrimaryStartAction === "start" ? "mod" : "alt";
	const secondaryStartLabel =
		taskEditorMode === "edit"
			? secondaryStartAction === "start"
				? "保存并启动"
				: "保存、启动并打开"
			: secondaryStartAction === "start"
				? "创建并启动"
				: "创建、启动并打开";
	const secondaryStartShortcutModifier = secondaryStartAction === "start" ? "mod" : "alt";

	const commonTaskEditorSettings = [
		{
			key: "base_ref",
			label: "基础分支",
			summary: usePeerDefaultBaseRef ? "由所属设备选择" : branchRef,
			content: (
				<>
					<div>
						<span className="text-[11px] text-text-secondary block mb-1">
							{worktreeMode === "branch" ? "Create worktree from" : "Task base ref"}
						</span>
						<BranchSelectDropdown
							options={effectiveBranchOptions}
							selectedValue={branchRef}
							onSelect={onBranchRefChange}
							fill
							size="sm"
							emptyText="No branches detected"
						/>
						{/* 记住上次的选择会让默认值悄悄偏离仓库默认分支——那正是这条提示存在的理由：
							    被记住这件事必须看得见，而且要能一键退出。两条提示都只在**建卡**模式、且下拉框
							    当前显示的正是那个自动解析出来的值时才成立；编辑既有卡片显示的是那张卡自己的
							    baseRef、用户手动改过之后显示的是他自己的选择，那两种情况下把它说成
							    「记住的 / 回落的结果」都是在撒谎。 */}
						{isShowingDiscardedRememberedTaskCreateBaseRefHint ? (
							<p className="text-[11px] text-text-tertiary mt-1">
								Last used{" "}
								<code className="text-text-secondary">
									{rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists}
								</code>{" "}
								for this project, but that branch no longer exists — fell back to{" "}
								<code className="text-text-secondary">{branchRef}</code>.
							</p>
						) : isShowingRememberedTaskCreateBaseRefHint ? (
							<p className="text-[11px] text-text-tertiary mt-1">
								Remembered from the last task you created in this project.{" "}
								<button
									type="button"
									className="underline underline-offset-2 hover:text-text-secondary"
									onClick={() => onBranchRefChange(repositoryDefaultBranchRef ?? "")}
								>
									Use {repositoryDefaultBranchRef} instead
								</button>
							</p>
						) : null}
					</div>
				</>
			),
		},
	];
	const moreTaskEditorSettings = [
		{
			key: "session_initialization",
			label: "会话上下文",
			summary:
				activeSessionInitializationIncompleteReason === "invalid_session_id"
					? "Session ID 不完整"
					: activeSessionInitializationIncompleteReason === "pending_reuse_mode"
						? "待选择复用方式"
						: taskAgentSessionInitialization
							? taskAgentSessionInitialization.sourceSessionReuseMode === "fork_existing_session"
								? "Fork 既有会话"
								: "Resume 既有会话"
							: "全新会话",
			content: (
				<>
					{!editingUnavailable &&
					mode === "single" &&
					onTaskAgentSessionInitializationChange &&
					onAgentIdChange ? (
						<CreationWorkbenchContextControl
							key={sessionInitializationControlResetKey}
							nativeSessionInitialization={{
								agentId,
								defaultAgentId: effectiveDefaultAgentIdForStartupSettings,
								workspaceId: targetWorkspaceId,
								value: taskAgentSessionInitialization,
								onChange: onTaskAgentSessionInitializationChange,
								preserveIncompatibleBinding: editingBacklog,
								onAgentIdChange: selectAgent,
								onIncompleteSessionInitializationReasonChange: setSessionInitializationIncompleteReason,
							}}
						/>
					) : null}
				</>
			),
		},
		{
			key: "worktree_mode",
			label: "任务工作区",
			summary: worktreeMode === "branch" ? "独立工作树" : "当前工作区",
			content: (
				<>
					<div>
						<span className="text-[11px] text-text-secondary block mb-1">Task workspace</span>
						<TaskWorktreeModeControl
							value={worktreeMode}
							onChange={onWorktreeModeChange}
							idPrefix={
								taskCreationSession ? `task-create-worktree-mode-${createMoreId}` : "task-create-worktree-mode"
							}
						/>
					</div>
				</>
			),
		},
		{
			key: "conversation_mode",
			label: "会话模式",
			summary: [
				taskConversationMode === "exploratory" ? "探索" : "执行",
				usesNativeChat || keepsNativeChat
					? "对话"
					: probeWorkspace
						? waitingForDefault
							? "检查中"
							: "终端"
						: null,
			]
				.filter(Boolean)
				.join(" · "),
			content: (
				<>
					<div>
						{/* 会话模式声明（蓝图 §A.1）：探索会话的结构与结论本身是资产——默认展开
							    session map 面板、agent 经指令文件维护 map。快照语义：只影响下一次启动，
							    活会话不热切换。与「Start in plan mode」/权限档位都是正交轴。 */}
						{creatingNativeTask && onUsesNativeChatChange ? (
							<fieldset className="mb-3 space-y-1.5">
								<legend className="text-xs text-text-secondary">{chatAgentLabel} 交互方式</legend>
								<div className="flex gap-4 text-xs">
									{([false, true] as const).map((chat) => (
										<label key={String(chat)} className="inline-flex items-center gap-1.5 cursor-pointer">
											<input
												type="radio"
												name={`${chatAgentId}-transport-${createMoreId}`}
												checked={!waitingForDefault && usesNativeChat === chat}
												disabled={chat && Boolean(nativeChatUnavailableReason)}
												onChange={() => onUsesNativeChatChange(chat)}
											/>
											{chat ? "对话" : "终端"}
										</label>
									))}
								</div>
								<p className="text-[11px] text-text-tertiary">
									{nativeChatUnavailableReason ??
										(autoSelectChat ? "默认使用对话。" : "当前默认使用终端，可手选对话。") +
											"启动对话时核验本机订阅登录。需要跨设备操作时请选择终端。"}
								</p>
							</fieldset>
						) : null}
						{editingNativeChat ? (
							<p className="mb-3 text-xs text-text-secondary">
								{keepsNativeChat
									? "本任务已选用对话。"
									: "保存将清除原有对话选择，改用所选 Agent 的默认交互方式。"}
							</p>
						) : null}
						<span className="text-[11px] text-text-secondary block mb-1">Session mode</span>
						<TaskConversationModeControl
							value={taskConversationMode}
							onChange={onTaskConversationModeChange}
							idPrefix={
								taskCreationSession
									? `task-editor-conversation-mode-${createMoreId}`
									: "task-editor-conversation-mode"
							}
						/>
						{taskConversationMode === "exploratory" ? (
							<p className="text-[11px] text-text-tertiary mt-1">
								For research and exploration — the agent keeps a session map of milestones and findings. Applies
								to the next session start.
							</p>
						) : null}
					</div>
				</>
			),
		},
		{
			key: "project_assignment_analysis",
			label: "项目归属分析",
			content: (
				<>
					<div className="mb-3">
						<label
							htmlFor={automaticProjectAssignmentAnalysisId}
							className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-text-primary"
						>
							<RadixSwitch.Root
								id={automaticProjectAssignmentAnalysisId}
								data-verification-anchor={taskEditorProjectAssignmentAutomaticAnalysisSwitchAnchorKey()}
								aria-label="自动分析项目归属"
								aria-describedby={`${automaticProjectAssignmentAnalysisId}-description`}
								checked={automaticProjectAssignmentAnalysisEnabled}
								onCheckedChange={setAutomaticProjectAssignmentAnalysisEnabled}
								className="relative h-5 w-9 shrink-0 cursor-pointer rounded-full bg-surface-4 data-[state=checked]:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 translate-x-0.5 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-[18px] motion-reduce:transition-none" />
							</RadixSwitch.Root>
							<span>自动分析项目归属</span>
						</label>
						<p id={`${automaticProjectAssignmentAnalysisId}-description`} className="text-xs text-text-secondary">
							开启后，创建、保存和启动前自动分析。所有项目共用。
						</p>
					</div>
					<Button
						size="sm"
						disabled={
							!promptDraft.trim() || isRelationAwareCreationInFlight || targetIsProjectOfAnotherKanbanInstance
						}
						onClick={() => void handleAnalyzeProject()}
					>
						分析项目归属
					</Button>
					{targetIsProjectOfAnotherKanbanInstance ? (
						<p className="mt-2 text-xs text-text-secondary">目标是另一台设备上的项目：不做项目归属分析。</p>
					) : null}
					{selectedTargetGit && targetWorkspaceId !== workspaceId ? (
						<p className="mt-2 text-xs text-text-secondary">已按目标项目校验基础分支：{branchRef}</p>
					) : null}
				</>
			),
		},
	];

	const effectiveTemporarilyRevealedSettingKeys = useMemo(() => {
		const revealed = new Set(temporarilyRevealedSettingKeys);
		if (isSessionInitializationBlocked) revealed.add("session_initialization");
		if (showBranchStatus && needsBranchSelection) revealed.add("base_ref");
		return revealed;
	}, [isSessionInitializationBlocked, temporarilyRevealedSettingKeys, showBranchStatus, needsBranchSelection]);

	return (
		<>
			{assignmentDecision && windowSession?.isActive ? (
				<TaskProjectAssignmentDecisionDialog focusContainer request={assignmentDecision} />
			) : null}
			<NonModalFloatingFormWindow
				verificationAnchor="task-editor-floating-window"
				collapseControlLabel="任务编辑器"
				ownershipLabel={
					taskEditorMode === "edit"
						? [selectedTargetProjectDisplayName, editingTaskId].filter(Boolean).join(" / ") || undefined
						: [selectedTargetProjectDisplayName, (taskName.trim() || promptDraft.trim()).slice(0, 28)]
								.filter(Boolean)
								.join(" / ") || undefined
				}
				submissionProgress={submissionProgress.progress}
				open={open}
				onOpenChange={handleDialogOpenChange}
				title={dialogTitle}
				onClickCapture={(event) => {
					lastCreationGestureRef.current = { event: event.nativeEvent, observedAt: performance.now() };
				}}
				onKeyDownCapture={(event) => {
					lastCreationGestureRef.current = { event: event.nativeEvent, observedAt: performance.now() };
				}}
				onKeyDown={handleEditorKeyDown}
				onFocusCapture={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node | null))
						clipboardTaskReference.checkClipboard();
				}}
				onPasteCapture={(event) => {
					void clipboardTaskReference.processPastedText(event.clipboardData.getData("text/plain"));
				}}
			>
				<div ref={editorSurfaceRef} className="contents">
					<TaskEditorSettingPresentationProvider
						temporarilyRevealedKeys={effectiveTemporarilyRevealedSettingKeys}
						onUserPresentationChange={(key) =>
							setTemporarilyRevealedSettingKeys((previous) => {
								const next = new Set(previous);
								next.delete(key);
								return next;
							})
						}
					>
						<DialogBody>
							<fieldset disabled={isTaskEditorPersisting} className="min-w-0">
								{suspendedTaskEditorTitle && onResumeSuspendedTaskEditor ? (
									<Button size="sm" onClick={onResumeSuspendedTaskEditor} className="mb-3 max-w-full truncate">
										返回草稿：{suspendedTaskEditorTitle}
									</Button>
								) : null}
								<div className="min-w-0 space-y-5">
									<TaskEditorSettingGroup
										title="所属项目"
										defaultPresentation="expanded"
										settings={[
											{
												key: "project",
												label: "所属项目",
												summary: selectedTargetProjectDisplayName ?? "未选择",
												content: effectiveProjectField ? (
													<TaskCreationTargetProjectFieldControl
														taskCreationTargetProjectField={effectiveProjectField}
													/>
												) : (
													<p className="break-words text-sm text-text-primary">
														{targetWorkspaceId ?? "请选择项目"}
													</p>
												),
											},
										]}
									/>
									{editingBacklog && !editingUnavailable && onAgentIdChange && (
										<BacklogStartupAgentPicker
											agentId={agentId}
											defaultAgentId={effectiveDefaultAgentIdForStartupSettings}
											agents={effectiveAgentsForStartupSettings}
											peerInstanceDefaultAgentOwnerDisplayName={peerInstanceDefaultAgentOwnerDisplayName}
											peerInstanceInstalledAgentIds={peerInstanceInstalledAgentIds}
											onAgentIdChange={onAgentIdChange}
											terminalAgentModelOverrideSettings={terminalAgentModelOverrideSettings}
											onTerminalAgentModelOverrideSettingsChange={onTerminalAgentModelOverrideSettingsChange}
											codexReasoningEffortOverride={codexReasoningEffortOverride}
											onCodexReasoningEffortOverrideChange={onCodexReasoningEffortOverrideChange}
											taskAgentSessionInitialization={taskAgentSessionInitialization}
											onTaskAgentSessionInitializationChange={onTaskAgentSessionInitializationChange}
										/>
									)}
									<div className="min-w-0 space-y-3">
										{/* 草稿通知栏。只在 edit 模式出现：create 模式没有「任务已保存的内容」可以改回去，
					    也不存在按 taskId 归属的落败副本。它不阻塞保存——只是把一直存在却看不见的事实说出来。 */}
										{taskEditorMode === "edit" && editingTaskId !== null ? (
											<TaskEditDraftRecoveryNotice
												workspaceId={workspaceId}
												taskId={editingTaskId}
												seededFromSavedDraftAt={editTaskFormSeededFromSavedDraftAt}
												currentFormValues={
													{
														// 用 dialog 内部的 promptDraft 而不是父层 prompt：逐字输入下沉在这里，
														// 父层那份要等失焦/提交才追平，拿它做对照会把「已经改过了」说成没差别。
														taskTitleOverride: taskName,
														taskSubtitle,
														taskDescription,
														backlogTaskStartReadinessConditionsText,
														prompt: promptDraft,
														images,
														startInPlanMode,
														taskAgentPermissionMode,
														taskAgentPermissionModeExplicitlySelected,
														startupFieldsBeforeEdit: editingTaskSnapshot
															? startupFieldsBeforeEdit(editingTaskSnapshot, {
																	agentId,
																	taskAgentSessionInitialization,
																	terminalAgentModelOverrideSettings,
																	codexReasoningEffortOverride,
																})
															: undefined,
														codexReasoningEffortOverride,
														branchRef,
														worktreeMode,
														agentId,
														terminalAgentModelOverrideSettings,
														taskAgentSessionInitialization,
													} satisfies TaskEditDraftComparableValues
												}
												onRevertToSavedTaskContent={() => {
													setSessionInitializationIncompleteReason(null);
													setSessionInitializationControlResetKey((current) => current + 1);
													onRevertEditTaskFormToSavedTaskContent?.();
												}}
												onSupersededCopyPromotedToCurrentDraft={(promotedDraft) => {
													setSessionInitializationIncompleteReason(null);
													setSessionInitializationControlResetKey((current) => current + 1);
													onAdoptPromotedTaskEditDraft?.(promotedDraft);
												}}
											/>
										) : null}
										<label className="mb-4 block space-y-1 text-xs text-text-secondary">
											<span>适合开启的条件（可选）</span>
											<textarea
												aria-label="适合开启的条件"
												value={backlogTaskStartReadinessConditionsText}
												onChange={(event) =>
													onBacklogTaskStartReadinessConditionsTextChange?.(event.target.value)
												}
												maxLength={4000}
												rows={2}
												disabled={isTaskEditorPersisting}
												placeholder="例如：相关依赖合入且当前方案仍适用时开启"
												className="w-full resize-y rounded-md border border-border bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
											/>
											<span className="block">开启时会结合最新状态复核；条件声明不增加执行权限。</span>
										</label>
										{mode === "single" ? (
											<div>
												<TaskNameInputWithAiSuggestions
													key={`task-name-input-${editingTaskId ?? composerResetKey}`}
													taskName={taskName}
													onTaskNameChange={setTaskName}
													taskDescription={taskDescription || promptDraft}
													preserveNameUntilSuggestionIsPicked={taskEditorMode === "edit"}
												/>

												<label className="mb-3 block space-y-1 text-xs text-text-secondary">
													<span>副标题（可选）</span>
													{peerSubtitleUnsupported ? (
														<span className="block text-xs text-text-tertiary">
															所属设备未声明支持副标题，留空可继续。
														</span>
													) : null}
													<input
														aria-label="任务副标题"
														value={taskSubtitle}
														maxLength={120}
														placeholder="发现、方案或结果，尚未确定时留空"
														disabled={
															isTaskEditorPersisting || Boolean(peerSubtitleUnsupported && !taskSubtitle)
														}
														onChange={(event) => onTaskSubtitleChange?.(event.target.value)}
														className="w-full rounded-md border border-border bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
													/>
												</label>
												<label className="block space-y-1 text-xs text-text-secondary">
													<span>任务简介</span>
													<textarea
														aria-label="任务简介"
														value={taskDescription}
														maxLength={4000}
														rows={3}
														placeholder="简述问题或需求、当前范围与方案…"
														onChange={(event) => onTaskDescriptionChange?.(event.target.value)}
														className="w-full resize-y rounded-md border border-border bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
													/>
												</label>

												<TaskPromptComposer
													markdown
													key={`task-prompt-composer-${editorSessionWorkspaceId}-${editingTaskId}-${composerResetKey}`}
													value={promptDraft}
													onValueChange={setPromptDraft}
													onValueBlur={() => {
														if (!submissionInFlightRef.current) {
															propagatePromptDraft(promptDraft);
														}
													}}
													images={images}
													onImagesChange={onImagesChange}
													allowFileAttachments
													remoteFileExchangeUploadTarget={remoteFileExchangeUploadTargetForComposer}
													remoteFileExchangeUnavailableReason={
														remoteFileExchangeUnavailableReasonForComposer
													}
													onAttachmentPreparationPendingChange={handleAttachmentPreparationPendingChange}
													enabled={open}
													disabled={isTaskEditorPersisting}
													placeholder="描述要完成的任务…"
													aria-label="任务正文"
													minimumTextareaHeight={180}
													autoFocus={!editingBacklog}
													workspaceId={targetWorkspaceId}
													targetAgentId={agentId ?? effectiveDefaultAgentIdForStartupSettings ?? null}
													showAttachImageButton
													showPseudoHtmlBlockInsertButton
												/>
												<div className="flex items-center justify-between mt-1.5">
													<p className="text-[11px] text-text-tertiary">
														使用{" "}
														<code className="rounded bg-surface-3 px-1 py-px font-mono text-[11px]">
															@file
														</code>{" "}
														引用项目文件。可拖放附件，或按{" "}
														<code className="rounded bg-surface-3 px-1 py-px font-mono text-[11px]">
															{pasteShortcutLabel}
														</code>{" "}
														粘贴图片。
														{remoteFileExchangeUploadTargetForComposer
															? "内联图片最大 20MB，其他附件单文件最大 256MB。"
															: "单文件最大 20MB。"}
													</p>
													{taskEditorMode === "create" && detectedItems.length >= 2 ? (
														<button
															type="button"
															onClick={handleSplitIntoTasks}
															disabled={
																isPreparingAttachments ||
																isTaskCreationWaitingForRelationDraftHydration ||
																relationModeling.hasChanges ||
																Boolean(relationModeling.draft.createdTaskId) ||
																hasUnstagedRelationForm ||
																isRelationAwareCreationInFlight
															}
															title={
																relationModeling.hasChanges ||
																relationModeling.draft.createdTaskId ||
																hasUnstagedRelationForm
																	? "请先完成或放弃关系草稿，再拆分为多个任务。"
																	: undefined
															}
															className="inline-flex items-center gap-1.5 text-[12px] text-status-blue hover:text-[#86BEFF] cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-default"
														>
															<List size={12} />
															Split into {detectedItems.length} tasks
														</button>
													) : null}
												</div>
											</div>
										) : (
											<div>
												<div className="flex flex-col gap-1.5">
													{taskPrompts.map((taskPrompt, index) => (
														<div key={index} className="flex items-center gap-1.5">
															<span className="text-[12px] text-text-tertiary text-right shrink-0 tabular-nums">
																{index + 1}.
															</span>
															<input
																ref={(el) => setInputRef(index, el)}
																type="text"
																value={taskPrompt}
																onChange={(e) => handleUpdateTaskPrompt(index, e.target.value)}
																onKeyDown={(e) => handleInputKeyDown(index, e)}
																placeholder="Describe the task..."
																className="flex-1 min-w-0 rounded-md border border-border bg-surface-2 px-2.5 py-1.5 text-[13px] text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
															/>
															<Button
																variant="ghost"
																size="sm"
																icon={<X size={14} />}
																onClick={() => handleRemoveTask(index)}
																aria-label={`Remove task ${index + 1}`}
															/>
														</div>
													))}
												</div>
												<div className="flex items-center justify-between mt-3">
													<button
														type="button"
														onClick={() => handleAddTask()}
														className="inline-flex items-center gap-1.5 text-[12px] text-text-secondary hover:text-text-primary cursor-pointer"
													>
														<Plus size={12} />
														Add task
													</button>
													<button
														type="button"
														onClick={handleBackToSingle}
														className="inline-flex items-center gap-1.5 text-[12px] text-text-secondary hover:text-text-primary cursor-pointer"
													>
														<ArrowLeft size={12} />
														Back to single prompt
													</button>
												</div>
											</div>
										)}
									</div>
									{
										<CreationWorkbenchStartupSettings
											active={open}
											workspaceId={targetWorkspaceId}
											agentId={agentId}
											onAgentIdChange={selectAgent}
											allowAgentSelection={Boolean(onAgentIdChange) && !editingUnavailable}
											agentSelectionShownSeparately={editingBacklog}
											terminalAgentModelOverrideSettings={terminalAgentModelOverrideSettings}
											onTerminalAgentModelOverrideSettingsChange={onTerminalAgentModelOverrideSettingsChange}
											agents={effectiveAgentsForStartupSettings}
											defaultAgentId={effectiveDefaultAgentIdForStartupSettings}
											peerInstanceDefaultAgentOwnerDisplayName={peerInstanceDefaultAgentOwnerDisplayName}
											peerInstanceInstalledAgentIds={peerInstanceInstalledAgentIds}
											startInPlanMode={startInPlanMode}
											onStartInPlanModeChange={onStartInPlanModeChange}
											startInPlanModeDisabled={startInPlanModeDisabled}
											taskAgentPermissionMode={taskAgentPermissionMode}
											onTaskAgentPermissionModeChange={onTaskAgentPermissionModeChange}
											codexReasoningEffortOverride={codexReasoningEffortOverride}
											onCodexReasoningEffortOverrideChange={onCodexReasoningEffortOverrideChange}
											onCodexReasoningEffortValidationErrorChange={setCodexReasoningEffortValidationError}
											additionalSettings={commonTaskEditorSettings}
										/>
									}
								</div>
								{codexReasoningEffortValidationError && (
									<p role="alert" className="mt-2 text-xs text-status-red">
										{codexReasoningEffortValidationError}
									</p>
								)}
								{mode === "single" && workspaceId && targetIsProjectOfAnotherKanbanInstance ? (
									<p className="mt-5 text-xs text-text-secondary">
										任务关系记在所属设备的账本里：在另一台设备的项目里建卡或编辑时这里不记录，请在那台设备上补记。
									</p>
								) : mode === "single" && workspaceId ? (
									<TaskEditorSettingGroup
										className="mt-5"
										title="任务关系"
										defaultPresentation="expanded"
										settings={[
											{
												key: "relations",
												label: "关系建模",
												content: (
													<ReferenceRelationModelingEditor
														key={relationModelingWorkspaceId ?? workspaceId}
														controller={relationModeling}
														presentation="task_editor"
														clipboardSelectionRequest={clipboardTaskReference.selectionRequest}
														workspaceId={relationModelingWorkspaceId ?? workspaceId}
														targetWorkspaceId={targetWorkspaceId}
														taskId={taskEditorMode === "edit" ? editingTaskId : null}
														rootTitle={taskName || "待创建任务"}
														onUnstagedFormChange={setHasUnstagedRelationForm}
														creationInFlight={isRelationAwareCreationInFlight}
													/>
												),
											},
										]}
									/>
								) : null}
								<TaskEditorSettingGroup className="mt-5" title="更多设置" settings={moreTaskEditorSettings} />
								<TaskEditorHiddenSettingsManager
									settings={[
										{ key: "project", label: "所属项目" },
										{ key: "project_assignment_analysis", label: "项目归属分析" },
										{ key: "worktree_mode", label: "任务工作区" },
										{ key: "base_ref", label: "基础分支" },
										...(editingBacklog ? [] : [{ key: "agent", label: "Agent" }]),
										{ key: "model", label: "模型与参数" },
										{ key: "session_initialization", label: "会话上下文" },
										{ key: "plan_mode", label: "Plan Mode" },
										{ key: "conversation_mode", label: "会话模式" },
										{ key: "permissions", label: "Agent 权限" },
										{ key: "relations", label: "关系建模" },
									]}
								/>
							</fieldset>
						</DialogBody>

						{relationAwareCreationError ? (
							<p role="alert" className="px-4 py-2 text-xs text-status-orange">
								{relationAwareCreationError}
							</p>
						) : null}
						{taskEditorOperationStatusText ? (
							<p role="status" className="px-4 py-2 text-xs text-text-secondary">
								{taskEditorOperationStatusText}
							</p>
						) : null}
						{editingUnavailable ? (
							<p role="alert" className="px-4 py-2 text-xs text-status-orange">
								当前任务无法编辑或启动，请检查任务状态、设备连接和操作权限。草稿已保留。
							</p>
						) : editingBacklog && !hasPromptDraftContent && !allowsEmptyPrompt ? (
							<p role="alert" className="px-4 py-2 text-xs text-status-orange">
								没有可复用的会话，请填写任务正文后再保存。
							</p>
						) : null}
						{nativeChatBlocked && nativeChatUnavailableReason ? (
							<div
								role={checkingNativeChat ? "status" : "alert"}
								className="flex flex-wrap items-center gap-2 px-4 py-2 text-xs text-text-secondary"
							>
								<span>{nativeChatUnavailableReason}</span>
								{onUsesNativeChatChange && (
									<button
										type="button"
										className="underline underline-offset-2 hover:text-text-primary"
										disabled={isTaskEditorPersisting}
										onClick={() => onUsesNativeChatChange(false)}
									>
										改用终端
									</button>
								)}
							</div>
						) : null}
						{selectedTaskCreationTargetUnavailableReason ? (
							<p
								data-testid="task-creation-target-unavailable-footer-reason"
								className="px-4 py-2 text-xs text-status-orange"
							>
								不能提交：{selectedTaskCreationTargetUnavailableReason}改选「所属项目」即可。
							</p>
						) : null}
						{showBranchStatus ? (
							activeBranchLoad?.status === "loading" ? (
								<p role="status" className="px-4 py-2 text-xs text-text-secondary">
									正在获取{branchTarget}的基础分支…{branchRef && `当前保留 ${branchRef}，尚未核实。`}
								</p>
							) : (
								<div
									role="alert"
									className="flex flex-wrap items-center gap-2 break-words px-4 py-2 text-xs text-status-orange"
								>
									{activeBranchLoad?.status === "failed" || activeBranchLoad?.status === "denied"
										? `读取${branchTarget}的基础分支失败。${activeBranchLoad.failureReason ?? ""}${activeBranchLoad.status === "failed" && branchRef && !usePeerDefaultBaseRef ? `已保留 ${branchRef}，请确认分支仍可用。` : ""}`
										: activeBranchLoad?.defaultUnknown
											? "所属设备未报告默认分支，请选择基础分支或交由该设备决定。"
											: needsBranchSelection
												? "请选择基础分支。"
												: `${branchTarget}没有可用的基础分支。`}
									{canChoosePeerDefault && (
										<label className="flex cursor-pointer items-center gap-1">
											<input
												type="checkbox"
												checked={usePeerDefaultBaseRef}
												disabled={isRelationAwareCreationInFlight}
												onChange={(event) =>
													setDefaultBranchTarget(event.target.checked ? targetWorkspaceId : null)
												}
											/>
											按所属设备的建卡设置选择分支
										</label>
									)}
									{activeBranchLoad && !needsBranchSelection && (
										<button
											type="button"
											className="cursor-pointer underline underline-offset-2"
											disabled={isRelationAwareCreationInFlight}
											onClick={activeBranchLoad.retry}
										>
											重试
										</button>
									)}
								</div>
							)
						) : null}
						{isTaskCreationWaitingForRelationDraftHydration &&
						branchRef &&
						!selectedTaskCreationTargetUnavailableReason ? (
							<p role="status" className="px-4 py-2 text-xs text-text-secondary">
								正在恢复任务关系草稿…
							</p>
						) : null}
						{isSessionInitializationBlocked ? (
							<div
								role="alert"
								data-testid="task-session-initialization-reuse-mode-pending-footer-reason"
								className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs text-status-orange"
							>
								<span>
									{activeSessionInitializationIncompleteReason === "invalid_session_id"
										? "「会话上下文」中的 Session ID 不是完整 UUID，请补全或清空后再提交。"
										: "请先在「会话上下文」中为已填 Session ID 选择 Resume 或 Fork，或清空 Session ID。"}
								</span>
								<button
									type="button"
									onClick={revealAndFocusSessionInitialization}
									className="shrink-0 underline underline-offset-2 hover:text-text-primary"
								>
									定位到会话上下文
								</button>
							</div>
						) : null}
						<DialogFooter className="flex-wrap gap-y-2 [&>label]:max-sm:basis-full">
							{taskEditorMode === "create" ? (
								<label
									htmlFor={createMoreId}
									className="mr-auto flex items-center gap-2 text-[12px] text-text-primary cursor-pointer select-none"
								>
									<RadixSwitch.Root
										id={createMoreId}
										checked={createMore}
										onCheckedChange={setCreateMore}
										className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer"
									>
										<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
									</RadixSwitch.Root>
									<span>连续创建</span>
								</label>
							) : (
								<span className="mr-auto" />
							)}
							{mode === "single" ? (
								<>
									<Button
										size="sm"
										onClick={handleCreateSingle}
										{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
										disabled={primaryActionDisabled}
									>
										<span className="inline-flex items-center">
											{taskEditorMode === "edit" ? "保存更改" : "创建任务"}
											<ButtonShortcut />
										</span>
									</Button>
									{canStartFromEditor ? (
										<DropdownMenu.Root>
											<div className="inline-flex items-center">
												<Button
													variant="primary"
													size="sm"
													onClick={() => handleRunSingleStartAction(primaryStartAction)}
													disabled={primaryActionDisabled}
													className={onCreateStartAndOpen ? "rounded-r-none" : undefined}
												>
													<span className="inline-flex items-center">
														{primaryStartLabel}
														<ButtonShortcut includeShift modifier={primaryStartShortcutModifier} />
													</span>
												</Button>
												{onCreateStartAndOpen ? (
													<DropdownMenu.Trigger asChild>
														<Button
															variant="primary"
															size="sm"
															disabled={primaryActionDisabled}
															className="rounded-l-none border-l border-white/20 px-1"
															aria-label="More start options"
														>
															<ChevronDown size={12} />
														</Button>
													</DropdownMenu.Trigger>
												) : null}
											</div>
											<DropdownMenu.Portal>
												<DropdownMenu.Content
													side="bottom"
													align="end"
													sideOffset={4}
													className="z-50 rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg"
													onCloseAutoFocus={(event) => event.preventDefault()}
												>
													<DropdownMenu.Item
														className="flex items-center justify-between gap-2 rounded-sm px-2 py-1 text-[12px] text-text-primary cursor-pointer outline-none data-[highlighted]:bg-surface-3 whitespace-nowrap"
														onSelect={() => handleRunSingleStartAction(secondaryStartAction)}
													>
														{secondaryStartLabel}
														<span
															className="inline-flex items-center gap-0.5 text-text-tertiary"
															aria-hidden
														>
															{secondaryStartShortcutModifier === "alt" ? (
																isMacPlatform ? (
																	<Option size={10} />
																) : (
																	<span className="text-[10px] font-medium leading-none">Alt</span>
																)
															) : (
																<Command size={10} />
															)}
															<ArrowBigUp size={10} />
															<CornerDownLeft size={10} />
														</span>
													</DropdownMenu.Item>
												</DropdownMenu.Content>
											</DropdownMenu.Portal>
										</DropdownMenu.Root>
									) : null}
								</>
							) : (
								<>
									<Button
										{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
										size="sm"
										onClick={handleCreateAll}
										disabled={primaryActionDisabled}
									>
										<span className="inline-flex items-center">
											Create {validTaskCount} {taskCountLabel}
											<ButtonShortcut />
										</span>
									</Button>
									{onCreateAndStartMultiple ? (
										<Button
											variant="primary"
											size="sm"
											onClick={handleCreateAndStartAll}
											disabled={primaryActionDisabled}
										>
											<span className="inline-flex items-center">
												Start {validTaskCount} {taskCountLabel}
												<ButtonShortcut includeShift />
											</span>
										</Button>
									) : null}
								</>
							)}
						</DialogFooter>
					</TaskEditorSettingPresentationProvider>
				</div>
			</NonModalFloatingFormWindow>
			<DiscardTaskCreateConfirmDialog
				open={isDiscardConfirmOpen}
				alreadyCreatedTaskId={relationModeling.draft.createdTaskId}
				onCancel={handleCancelDiscard}
				onConfirm={handleConfirmDiscard}
			/>
		</>
	);
}

export { TaskEditorDialog } from "@/components/task-editor-hosted-session";
