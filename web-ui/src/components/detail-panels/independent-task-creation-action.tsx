import { DEFAULT_TASK_AGENT_PERMISSION_MODE } from "@runtime-task-agent-permission-mode";
import { GitBranch, RefreshCw } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CreationWorkbenchStartupSettings } from "@/components/creation-workbench-startup-settings";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import { NonModalFloatingFormWindow } from "@/components/non-modal-floating-form-window";
import { useNonModalFloatingFormWindowHost } from "@/components/non-modal-floating-form-window-host-provider";
import {
	TaskEditorHiddenSettingsManager,
	TaskEditorSettingGroup,
	TaskEditorSettingPresentationProvider,
} from "@/components/task-editor-setting-groups";
import { TaskNameInputWithAiSuggestions } from "@/components/task-name-input-with-ai-suggestions";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { buildProjectTaskDeepLinkUrl } from "@/hooks/app-utils";
import {
	FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS,
	useFormPrimaryActionSubmitKeyboardShortcut,
} from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import { useHostedNonModalFloatingFormActionLifecycle } from "@/hooks/use-hosted-non-modal-floating-form-action-lifecycle";
import { useIndependentTaskCreation } from "@/hooks/use-independent-task-creation";
import {
	independentTaskCreationClient,
	loadIndependentTaskCreationProviders,
} from "@/runtime/independent-task-creation-query";
import type { NotificationProviderProfile } from "@/runtime/notification-intelligence-query";
import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import type {
	IndependentTaskCreationDraft,
	RuntimeAgentDefinition,
	RuntimeAgentId,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";

const EMPTY_REVEALED_SETTING_KEYS = new Set<string>();

const INDEPENDENT_TASK_SETTING_LABELS = [
	{ key: "independent_task_context", label: "任务上下文" },
	{ key: "independent_task_worktree", label: "工作树来源" },
	{ key: "independent_task_draft_generation", label: "AI 草稿整理" },
	{ key: "agent", label: "Agent" },
	{ key: "model", label: "模型与参数" },
	{ key: "plan_mode", label: "Plan Mode" },
	{ key: "permissions", label: "Agent 权限" },
];

const CONTEXT_INHERITANCE_SUMMARY_LABELS: Record<IndependentTaskCreationDraft["contextInheritance"], string> = {
	fork_source_conversation: "完整继承来源会话",
	fresh_conversation: "全新上下文",
};

const WORKTREE_SOURCE_SUMMARY_LABELS: Record<IndependentTaskCreationDraft["worktreeSource"], string> = {
	local_main_immediately: "立即从 local main 新建",
	local_main_after_source_task_landed: "先存 Backlog，来源合入后启动",
	copy_source_git_working_state_immediately: "复制来源 Git 工作状态",
};

export interface IndependentTaskCreationActionProps {
	hostedFormClose?: () => void;
	expectedTaskIncarnationCreatedAtEpochMs?: number;
	workspaceId: string;
	sourceTaskId: string;
	sourceSessionId: string;
	sourceAgentId?: RuntimeAgentId | null;
	sourceTaskTitle?: string;
	sourceSessionSummary?: RuntimeTaskSessionSummary;
	sourceTaskPermissionMode?: RuntimeTaskAgentPermissionMode;
	agents?: RuntimeAgentDefinition[];
	defaultAgentId?: RuntimeAgentId | null;
}

export function IndependentTaskCreationAction({
	hostedFormClose,
	expectedTaskIncarnationCreatedAtEpochMs,
	workspaceId,
	sourceTaskId,
	sourceSessionId,
	sourceAgentId,
	sourceTaskTitle,
	sourceSessionSummary,
	sourceTaskPermissionMode,
	agents,
	defaultAgentId,
}: IndependentTaskCreationActionProps) {
	const effectiveSourceAgentId = sourceAgentId ?? sourceSessionSummary?.agentId ?? null;
	const sourceIdentity = JSON.stringify([
		workspaceId,
		sourceTaskId,
		sourceSessionId,
		expectedTaskIncarnationCreatedAtEpochMs,
	]);
	const latestSourceIdentity = useRef(sourceIdentity);
	latestSourceIdentity.current = sourceIdentity;
	const isSourceMounted = useRef(true);
	useEffect(() => {
		isSourceMounted.current = true;
		return () => {
			isSourceMounted.current = false;
		};
	}, []);
	const creation = useIndependentTaskCreation(
		workspaceId,
		sourceTaskId,
		sourceSessionId,
		expectedTaskIncarnationCreatedAtEpochMs,
	);
	const promptInputIdPrefix = useId();
	const { draft, busy, creationStep } = creation;
	const submissionProgress = useFloatingFormSubmissionProgress();
	const clearSubmissionProgress = submissionProgress.clear;
	const advanceSubmissionStage = submissionProgress.advanceStage;
	const failSubmissionProgress = submissionProgress.fail;
	const creationProgressActiveRef = useRef(false);
	useEffect(() => {
		if (!creation.open) {
			creationProgressActiveRef.current = false;
			clearSubmissionProgress();
		}
	}, [creation.open, clearSubmissionProgress]);
	useEffect(() => {
		if (!creationStep) {
			return;
		}
		const stepLabel =
			creationStep === "saving_draft"
				? "正在保存独立任务草稿…"
				: creationStep === "generating_prompt"
					? "正在根据说明生成提示词…"
					: creationStep === "verifying_source"
						? "正在核验来源任务身份…"
						: "正在创建独立任务…";
		if (!creationProgressActiveRef.current) {
			creationProgressActiveRef.current = true;
			submissionProgress.begin({
				currentStageLabel: stepLabel,
				stages: [
					{ id: "saving_draft", label: "保存独立任务草稿" },
					{ id: "generating_prompt", label: "整理任务提示词" },
					{ id: "verifying_source", label: "核验来源任务身份" },
					{ id: "creating_task", label: "创建独立任务" },
				],
				activeStageId: creationStep,
				detailSummary: draft?.title ? `任务：${draft.title}` : null,
				diagnostics: { workspaceId, sourceTaskId, sourceSessionId, requestId: draft?.requestId },
			});
			return;
		}
		advanceSubmissionStage(creationStep, {
			currentStageLabel: stepLabel,
			diagnostics: { step: creationStep, requestId: draft?.requestId },
		});
	}, [
		creationStep,
		draft?.requestId,
		draft?.title,
		workspaceId,
		sourceTaskId,
		sourceSessionId,
		advanceSubmissionStage,
		submissionProgress.begin,
	]);
	useEffect(() => {
		if (!creationProgressActiveRef.current || creationStep !== null) {
			return;
		}
		creationProgressActiveRef.current = false;
		const errorMessage = creation.error || draft?.errorMessage;
		if (errorMessage) {
			failSubmissionProgress(errorMessage, {
				diagnostics: { workspaceId, sourceTaskId, sourceSessionId, requestId: draft?.requestId },
			});
			return;
		}
		// 创建成功后自动清除进度条并由浮窗自动展开，方便用户直接看到新任务链接。
		clearSubmissionProgress();
	}, [
		creationStep,
		creation.error,
		draft?.createdTaskId,
		draft?.errorMessage,
		draft?.requestId,
		workspaceId,
		sourceTaskId,
		sourceSessionId,
		clearSubmissionProgress,
		failSubmissionProgress,
	]);
	const [allowIncompleteContext, setAllowIncompleteContext] = useState(false);
	const [isPreparingDescriptionImages, setIsPreparingDescriptionImages] = useState(false);
	const [isPreparingInitialPromptImages, setIsPreparingInitialPromptImages] = useState(false);
	const [providers, setProviders] = useState<NotificationProviderProfile[]>([]);
	const [derivedTasks, setDerivedTasks] = useState<{ taskId: string; title: string }[]>([]);
	const [defaultStartInPlanMode, setDefaultStartInPlanMode] = useState(true);
	const [loadedAgents, setLoadedAgents] = useState<RuntimeAgentDefinition[] | undefined>(agents);
	const [loadedDefaultAgentId, setLoadedDefaultAgentId] = useState<RuntimeAgentId | null | undefined>(defaultAgentId);
	const [codexReasoningEffortValidationError, setCodexReasoningEffortValidationError] = useState<string | null>(null);
	useEffect(() => {
		setLoadedAgents(agents);
	}, [agents]);
	useEffect(() => {
		setLoadedDefaultAgentId(defaultAgentId);
	}, [defaultAgentId]);
	useEffect(() => {
		let active = true;
		void independentTaskCreationClient(workspaceId)
			.list.query({ sourceTaskId, sourceTaskConversationSessionId: sourceSessionId })
			.then((result) => {
				if (active) setDerivedTasks(result.tasks);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [workspaceId, sourceTaskId, sourceSessionId, draft?.createdTaskId]);
	useEffect(() => {
		if (!creation.open) return;
		let active = true;
		void loadIndependentTaskCreationProviders()
			.then((profiles) => {
				if (active) setProviders(profiles.filter((profile) => profile.providerProtocol === "openai_compatible"));
			})
			.catch(() => {});
		void fetchRuntimeConfig(workspaceId)
			.then((config) => {
				if (!active) return;
				if (typeof config.newTaskStartInPlanModeByDefault === "boolean") {
					setDefaultStartInPlanMode(config.newTaskStartInPlanModeByDefault);
				}
				if (!agents && config.agents) setLoadedAgents(config.agents);
				if (defaultAgentId === undefined && config.selectedAgentId) setLoadedDefaultAgentId(config.selectedAgentId);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [creation.open, workspaceId, agents, defaultAgentId]);

	const effectiveContextInheritance: IndependentTaskCreationDraft["contextInheritance"] = draft?.forkUnavailableReason
		? "fresh_conversation"
		: (draft?.contextInheritance ?? "fork_source_conversation");
	const sourceLaunchSettings =
		sourceSessionSummary?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings;
	const sourceDefaultAgentId = sourceSessionSummary?.agentId ?? loadedDefaultAgentId ?? null;
	const effectiveAgentId =
		effectiveContextInheritance === "fresh_conversation"
			? (draft?.agentId ?? sourceDefaultAgentId ?? undefined)
			: (sourceDefaultAgentId ?? undefined);
	const effectiveTerminalAgentModelOverrideSettings = useMemo(() => {
		const candidate =
			draft?.terminalAgentModelOverrideSettings === undefined
				? sourceLaunchSettings?.terminalAgentModelOverrideSettings
				: (draft.terminalAgentModelOverrideSettings ?? undefined);
		return candidate && effectiveAgentId && candidate.agentId === effectiveAgentId ? candidate : undefined;
	}, [
		draft?.terminalAgentModelOverrideSettings,
		sourceLaunchSettings?.terminalAgentModelOverrideSettings,
		effectiveAgentId,
	]);
	const defaultPermissionMode =
		sourceLaunchSettings?.taskAgentPermissionMode ?? sourceTaskPermissionMode ?? DEFAULT_TASK_AGENT_PERMISSION_MODE;
	const effectiveStartInPlanMode = draft?.startInPlanMode ?? defaultStartInPlanMode;
	const effectivePermissionMode = draft?.taskAgentPermissionMode ?? defaultPermissionMode;
	const effectiveCodexReasoningEffort =
		draft?.codexReasoningEffortOverride === undefined
			? sourceLaunchSettings?.codexReasoningEffortOverride
			: (draft.codexReasoningEffortOverride ?? undefined);

	const unavailable =
		draft?.status === "waiting_for_source_turn" || draft?.status === "created" || draft?.status === "creating";
	const primaryActionDisabled =
		isPreparingDescriptionImages ||
		isPreparingInitialPromptImages ||
		busy ||
		!draft ||
		draft.contextCapturedAt === null ||
		Boolean(unavailable) ||
		(effectiveContextInheritance === "fresh_conversation" && Boolean(codexReasoningEffortValidationError)) ||
		(effectiveContextInheritance === "fresh_conversation" && !draft.initialPrompt.trim()) ||
		(effectiveContextInheritance === "fork_source_conversation" && Boolean(draft.forkUnavailableReason));
	const handlePrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: () => creation.create(allowIncompleteContext),
		disabled: primaryActionDisabled,
	});
	const floatingFormHost = useNonModalFloatingFormWindowHost();
	useHostedNonModalFloatingFormActionLifecycle({ open: creation.open, begin: creation.begin, hostedFormClose });
	const ownershipLabel = [workspaceId, sourceTaskTitle || sourceTaskId].filter(Boolean).join(" / ");
	const openFormWindow = () => {
		if (!floatingFormHost || hostedFormClose) {
			void creation.begin();
			return;
		}
		floatingFormHost.openWindow({
			formKind: "independent-task-creation",
			instanceIdentity: JSON.stringify([
				workspaceId,
				sourceTaskId,
				sourceSessionId,
				expectedTaskIncarnationCreatedAtEpochMs,
			]),
			ownership: {
				workspaceId,
				taskId: sourceTaskId,
				taskIncarnationCreatedAtEpochMs: expectedTaskIncarnationCreatedAtEpochMs,
				conversationSessionId: sourceSessionId,
				displayLabel: ownershipLabel,
			},
			onClosed: () => {
				if (!isSourceMounted.current || latestSourceIdentity.current !== sourceIdentity) return;
				void independentTaskCreationClient(workspaceId)
					.list.query({ sourceTaskId, sourceTaskConversationSessionId: sourceSessionId })
					.then((result) => {
						if (isSourceMounted.current && latestSourceIdentity.current === sourceIdentity)
							setDerivedTasks(result.tasks);
					})
					.catch(() => {});
			},
			render: ({ close }) => (
				<IndependentTaskCreationAction
					workspaceId={workspaceId}
					sourceTaskId={sourceTaskId}
					sourceSessionId={sourceSessionId}
					sourceAgentId={sourceAgentId}
					sourceTaskTitle={sourceTaskTitle}
					sourceSessionSummary={sourceSessionSummary}
					sourceTaskPermissionMode={sourceTaskPermissionMode}
					agents={agents}
					defaultAgentId={defaultAgentId}
					expectedTaskIncarnationCreatedAtEpochMs={expectedTaskIncarnationCreatedAtEpochMs}
					hostedFormClose={close}
				/>
			),
		});
	};
	const canReCaptureSource =
		draft?.status === "ready" &&
		(draft.contextCapturedAt === null || Boolean(draft.forkUnavailableReason) || draft.contextWarnings.length > 0);
	const taskNameSuggestionContext = draft ? draft.userTaskDescription.trim() || draft.initialPrompt : "";
	const temporarilyRevealedKeys = useMemo(() => {
		if (!draft) return EMPTY_REVEALED_SETTING_KEYS;
		const keys = new Set<string>();
		if (draft.forkUnavailableReason) keys.add("independent_task_context");
		if (codexReasoningEffortValidationError) keys.add("model");
		return keys.size > 0 ? keys : EMPTY_REVEALED_SETTING_KEYS;
	}, [draft, codexReasoningEffortValidationError]);
	return (
		<div
			hidden={Boolean(hostedFormClose)}
			className="px-2 pb-2"
			data-verification-anchor={`independent-task-creation:${sourceTaskId}:${sourceSessionId}`}
		>
			<Button size="sm" variant="ghost" icon={<GitBranch size={13} />} onClick={openFormWindow}>
				分出独立任务
			</Button>
			{derivedTasks.map((task) => (
				<a
					key={task.taskId}
					className="block truncate py-1 text-xs text-accent underline"
					href={buildProjectTaskDeepLinkUrl(workspaceId, task.taskId)}
				>
					{task.title}
				</a>
			))}
			<NonModalFloatingFormWindow
				open={creation.open}
				onOpenChange={(value) => {
					if (!value && !busy) void creation.close();
				}}
				onKeyDown={handlePrimaryActionKeyDown}
				title="分出独立任务"
				ownershipLabel={ownershipLabel}
				collapseControlLabel="分出独立任务"
				submissionProgress={submissionProgress.progress}
				expandedWidth="min(760px,94vw)"
				verificationAnchor={`independent-task-creation-dialog:${sourceTaskId}:${sourceSessionId}`}
			>
				<TaskEditorSettingPresentationProvider temporarilyRevealedKeys={temporarilyRevealedKeys}>
					<DialogBody className="min-h-0 flex-1 space-y-4 overflow-y-auto text-sm text-text-secondary">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-xs text-text-secondary">来源会话继续保留。新任务使用独立的工作树和会话身份。</p>
							{canReCaptureSource && (
								<Button
									size="sm"
									variant="default"
									icon={<RefreshCw size={13} />}
									disabled={busy}
									onClick={() => void creation.recapture()}
								>
									重新固定当前来源
								</Button>
							)}
						</div>
						{!draft && busy && <p role="status">正在固定来源材料…</p>}
						{(creation.error || draft?.errorMessage) && (
							<p role="alert" className="whitespace-pre-wrap break-words text-status-red">
								{creation.error || draft?.errorMessage}
							</p>
						)}
						{draft?.status === "waiting_for_source_turn" && (
							<p role="status">来源正在回答。等待本轮结束后固定材料，不会中断它。</p>
						)}
						{draft?.createdTaskId ? (
							<div className="space-y-3">
								<p className="text-text-primary">独立任务卡已创建。</p>
								<a
									className="block text-accent underline"
									href={buildProjectTaskDeepLinkUrl(workspaceId, draft.createdTaskId)}
								>
									打开 {draft.title}
								</a>
								<Button variant="ghost" onClick={() => void creation.begin(true)}>
									再分出一个任务
								</Button>
							</div>
						) : (
							draft && (
								<fieldset disabled={Boolean(unavailable)} className="min-w-0 space-y-5 disabled:opacity-60">
									<div className="space-y-1.5">
										<label
											className="block text-xs font-medium text-text-secondary"
											htmlFor={`${promptInputIdPrefix}-description`}
										>
											本次分出说明（可选）
										</label>
										<TaskPromptComposer
											id={`${promptInputIdPrefix}-description`}
											aria-label="本次分出说明"
											workspaceId={workspaceId}
											value={draft.userTaskDescription}
											onValueChange={(value) => creation.edit({ userTaskDescription: value })}
											onImagePreparationPendingChange={setIsPreparingDescriptionImages}
											placeholder="这次分出要完成什么（将作为 AI 起名建议与新任务简介的上下文）；可留空"
										/>
									</div>
									<TaskNameInputWithAiSuggestions
										key={`independent-task-name:${draft.requestId}`}
										namingTarget="task"
										taskName={draft.title}
										onTaskNameChange={(title) =>
											creation.edit({
												title: title.slice(0, 80),
												titleWasEditedByUser: title.trim().length > 0,
											})
										}
										taskDescription={taskNameSuggestionContext}
										disabled={Boolean(unavailable)}
									/>
									<div className="space-y-1.5">
										<label
											className="block text-xs font-medium text-text-secondary"
											htmlFor={`${promptInputIdPrefix}-initial-prompt`}
										>
											{effectiveContextInheritance === "fork_source_conversation"
												? "Initial Prompt（可选；留空时直接打开继承后的会话）"
												: "Initial Prompt（全新上下文时必填，可自动生成或手动填写）"}
										</label>
										<TaskPromptComposer
											markdown
											disabled={Boolean(unavailable)}
											id={`${promptInputIdPrefix}-initial-prompt`}
											aria-label="Initial Prompt"
											workspaceId={workspaceId}
											targetAgentId={effectiveAgentId ?? null}
											minimumTextareaHeight={128}
											placeholder={
												effectiveContextInheritance === "fork_source_conversation"
													? "留空可直接以继承后的完整历史启动，或输入给新任务的补充指示…"
													: "输入给新任务的 Initial Prompt，或在下方展开 AI 草稿整理生成…"
											}
											value={draft.initialPrompt}
											onImagePreparationPendingChange={setIsPreparingInitialPromptImages}
											onValueChange={(value) =>
												creation.edit({
													initialPrompt: value,
													initialPromptWasEditedByUser: value.trim().length > 0,
												})
											}
										/>
									</div>
									{draft.contextWarnings.length > 0 && (
										<div className="space-y-2 rounded-md border border-border bg-surface-2/60 p-3 text-xs">
											<p className="font-medium text-text-primary">来源材料提示：</p>
											<ul className="list-disc space-y-0.5 pl-5">
												{draft.contextWarnings.map((warning) => (
													<li key={warning}>{warning}</li>
												))}
											</ul>
											<label className="flex items-center gap-2 text-text-primary">
												<input
													type="checkbox"
													checked={allowIncompleteContext}
													onChange={(event) => setAllowIncompleteContext(event.target.checked)}
												/>
												允许根据现有材料生成草稿
											</label>
										</div>
									)}
									<TaskEditorSettingGroup
										title="分出设置"
										defaultPresentation="expanded"
										settings={[
											{
												key: "independent_task_context",
												label: "任务上下文",
												summary: CONTEXT_INHERITANCE_SUMMARY_LABELS[effectiveContextInheritance],
												content: (
													<div className="space-y-1.5">
														<NativeSelect
															aria-label="任务上下文"
															value={effectiveContextInheritance}
															onChange={(event) => {
																const nextInheritance = event.target
																	.value as IndependentTaskCreationDraft["contextInheritance"];
																if (nextInheritance === "fork_source_conversation") {
																	const switchedAwayFromSourceAgent =
																		draft.agentId !== undefined &&
																		draft.agentId !== sourceDefaultAgentId;
																	creation.edit({
																		contextInheritance: nextInheritance,
																		agentId: undefined,
																		...(switchedAwayFromSourceAgent
																			? {
																					terminalAgentModelOverrideSettings: undefined,
																					codexReasoningEffortOverride: undefined,
																				}
																			: {}),
																	});
																	return;
																}
																creation.edit({ contextInheritance: nextInheritance });
															}}
														>
															<option
																value="fork_source_conversation"
																disabled={Boolean(draft.forkUnavailableReason)}
															>
																完整继承来源会话（默认）
															</option>
															<option value="fresh_conversation">
																全新上下文，只提供 Initial Prompt
															</option>
														</NativeSelect>
														{draft.forkUnavailableReason ? (
															<p className="text-xs text-status-yellow">
																完整继承不可用：{draft.forkUnavailableReason}{" "}
																请选全新上下文或重新固定当前来源。
															</p>
														) : (
															<p className="text-xs text-text-secondary">
																完整继承会带入历史对话与上下文；Task Name 与 Initial Prompt
																均可留空直接启动。
																{effectiveSourceAgentId === "antigravity" &&
																effectiveContextInheritance === "fork_source_conversation"
																	? " Google Antigravity 原生分叉首轮通常不复用父会话 Prompt Cache（第二轮起恢复正常缓存）。"
																	: ""}
															</p>
														)}
													</div>
												),
											},
											{
												key: "independent_task_worktree",
												label: "工作树来源",
												summary: WORKTREE_SOURCE_SUMMARY_LABELS[draft.worktreeSource],
												content: (
													<div className="space-y-1.5">
														<NativeSelect
															aria-label="工作树来源"
															value={draft.worktreeSource}
															onChange={(event) =>
																creation.edit({
																	worktreeSource: event.target
																		.value as IndependentTaskCreationDraft["worktreeSource"],
																})
															}
														>
															<option value="local_main_immediately">
																立即从 local main 新建（默认）
															</option>
															<option value="local_main_after_source_task_landed">
																先存 Backlog，来源完成并合入后手动启动
															</option>
															<option value="copy_source_git_working_state_immediately">
																立即复制来源 Git 工作状态（包含 dirty）
															</option>
														</NativeSelect>
														<p className="text-xs text-text-secondary">
															{draft.worktreeSource === "copy_source_git_working_state_immediately"
																? "创建时复制 HEAD、未合入提交、staged、unstaged 和非 ignored 的 untracked 文件，保留暂存区别。"
																: draft.worktreeSource === "local_main_after_source_task_landed"
																	? "现在只建卡；启动时从当时的 local main 建树。服务端会核验来源成果已合入。"
																	: "创建时使用 local main；来源任务尚未合入的工作不会自动包含。"}
														</p>
														<details className="text-xs">
															<summary className="cursor-pointer">
																查看固定时的 Git 状态（未合入提交：
																{draft.sourceCommitsNotInLocalMain ?? "未知"}）
															</summary>
															<pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap rounded border border-border bg-surface-2 p-2">
																{draft.sourceGitStatus || "工作树干净"}
															</pre>
														</details>
													</div>
												),
											},
										]}
									/>
									<CreationWorkbenchStartupSettings
										active={creation.open}
										workspaceId={workspaceId}
										agentId={effectiveAgentId}
										defaultAgentId={sourceDefaultAgentId}
										agents={loadedAgents}
										allowAgentSelection={effectiveContextInheritance === "fresh_conversation"}
										onAgentIdChange={(nextAgentId) =>
											creation.edit({
												agentId: nextAgentId,
												terminalAgentModelOverrideSettings: null,
												codexReasoningEffortOverride: null,
											})
										}
										terminalAgentModelOverrideSettings={effectiveTerminalAgentModelOverrideSettings}
										onTerminalAgentModelOverrideSettingsChange={(terminalAgentModelOverrideSettings) =>
											creation.edit({
												terminalAgentModelOverrideSettings: terminalAgentModelOverrideSettings ?? null,
											})
										}
										startInPlanMode={effectiveStartInPlanMode}
										onStartInPlanModeChange={(startInPlanMode) => creation.edit({ startInPlanMode })}
										taskAgentPermissionMode={effectivePermissionMode}
										onTaskAgentPermissionModeChange={(taskAgentPermissionMode) =>
											creation.edit({ taskAgentPermissionMode })
										}
										codexReasoningEffortOverride={effectiveCodexReasoningEffort}
										onCodexReasoningEffortOverrideChange={(codexReasoningEffortOverride) =>
											creation.edit({
												codexReasoningEffortOverride: codexReasoningEffortOverride ?? null,
											})
										}
										onCodexReasoningEffortValidationErrorChange={setCodexReasoningEffortValidationError}
									/>
									<TaskEditorSettingGroup
										title="AI 草稿整理"
										defaultPresentation="collapsed_in_group"
										settings={[
											{
												key: "independent_task_draft_generation",
												label: "AI 草稿整理",
												summary:
													draft.generationSource === "source_agent_fork"
														? "来源 Agent 分身"
														: "Kanban 模型 API",
												content: (
													<div className="space-y-3">
														<div className="flex flex-wrap items-end gap-2">
															<label
																htmlFor={`${promptInputIdPrefix}-model-provider`}
																className="min-w-0 flex-1 space-y-1 text-xs"
															>
																<span>建议生成模型</span>
																<NativeSelect
																	id={`${promptInputIdPrefix}-model-provider`}
																	aria-label="建议生成模型"
																	value={draft.modelProviderId ?? ""}
																	onChange={(event) =>
																		creation.edit({
																			modelProviderId: event.target.value || undefined,
																		})
																	}
																>
																	<option value="">继承独立任务草稿的用途配置</option>
																	{providers.map((provider) => (
																		<option
																			key={provider.modelProviderId}
																			value={provider.modelProviderId}
																		>
																			{provider.displayName}
																		</option>
																	))}
																</NativeSelect>
															</label>
															<Button
																variant="default"
																disabled={
																	isPreparingDescriptionImages ||
																	isPreparingInitialPromptImages ||
																	busy ||
																	draft.contextCapturedAt === null ||
																	(draft.contextWarnings.length > 0 && !allowIncompleteContext)
																}
																onClick={() => void creation.generate(allowIncompleteContext)}
															>
																{busy ? "正在处理…" : "更新草稿"}
															</Button>
														</div>
														<label
															htmlFor={`${promptInputIdPrefix}-generation-source`}
															className="block space-y-1 text-xs"
														>
															<span>建议生成方式</span>
															<NativeSelect
																id={`${promptInputIdPrefix}-generation-source`}
																aria-label="建议生成方式"
																value={draft.generationSource}
																onChange={(event) =>
																	creation.edit({
																		generationSource: event.target
																			.value as IndependentTaskCreationDraft["generationSource"],
																	})
																}
															>
																<option value="kanban_model_provider">Kanban 模型 API（默认）</option>
																<option
																	value="source_agent_fork"
																	disabled={Boolean(draft.sourceAgentGenerationUnavailableReason)}
																>
																	从固定来源另开 Agent 分身
																</option>
															</NativeSelect>
														</label>
														{draft.generationSource === "source_agent_fork" && (
															<p className="text-xs text-status-yellow">
																会额外调用来源
																Agent，完整历史可能产生较高费用。点击更新草稿或创建才执行，不修改来源对话。
															</p>
														)}
														{draft.sourceAgentGenerationUnavailableReason && (
															<p className="text-xs text-text-secondary">
																{draft.sourceAgentGenerationUnavailableReason}
															</p>
														)}
														<p className="text-xs text-text-secondary">
															输入会自动保存；更新草稿保留你手改的标题和 Initial
															Prompt。不会在每次按键时调用模型。
														</p>
													</div>
												),
											},
										]}
									/>
									<TaskEditorHiddenSettingsManager settings={INDEPENDENT_TASK_SETTING_LABELS} />
								</fieldset>
							)
						)}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" disabled={busy} onClick={() => void creation.close()}>
							关闭
						</Button>
						{!draft?.createdTaskId && (
							<Button
								{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
								disabled={primaryActionDisabled}
								onClick={() => void creation.create(allowIncompleteContext)}
							>
								{draft?.worktreeSource === "local_main_after_source_task_landed"
									? "创建 Backlog 任务"
									: "创建并启动"}
							</Button>
						)}
					</DialogFooter>
				</TaskEditorSettingPresentationProvider>
			</NonModalFloatingFormWindow>
		</div>
	);
}
