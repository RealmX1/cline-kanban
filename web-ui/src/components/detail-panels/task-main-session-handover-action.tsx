import { getRuntimeAgentCatalogEntry, isRuntimeAgentLaunchSupported } from "@runtime-agent-catalog";
import {
	buildDefaultTaskMainSessionHandoverReportPromptBody,
	DEFAULT_TASK_MAIN_SESSION_HANDOVER_MATERIAL_SELECTION,
	HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER,
	isTaskMainSessionHandoverMaterialSelectionDefault,
} from "@runtime-contract";
import { ArrowRightLeft } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import { useNonModalFloatingFormWindowHost } from "@/components/non-modal-floating-form-window-host-provider";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog } from "@/components/ui/non-modal-form-dialog";
import {
	FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS,
	useFormPrimaryActionSubmitKeyboardShortcut,
} from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import { useHostedNonModalFloatingFormActionLifecycle } from "@/hooks/use-hosted-non-modal-floating-form-action-lifecycle";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import {
	cancelTaskMainSessionHandover,
	getTaskMainSessionHandoverStatus,
	prepareTaskMainSessionHandover,
	recoverTaskMainSessionHandoverWithNewAgentSession,
	recoverTaskMainSessionHandoverWithNewCodexSession,
	requestTaskMainSessionHandover,
	retryTaskMainSessionHandover,
} from "@/runtime/task-main-session-handover-query";
import type {
	NormalizedTaskMainSessionHandoverMaterialSelection,
	RuntimeTaskSessionSummary,
	TaskMainSessionHandoverAgentId,
	TaskMainSessionHandoverPrepareResponse,
	TaskMainSessionHandoverPromptMode,
	TaskMainSessionHandoverStatusResponse,
} from "@/runtime/types";
import type { BoardCard } from "@/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

const handoverStatusLabels = {
	waiting_for_sessions_to_stop: "正在等待相关会话停下，随后自动交接。",
	report_delivery_pending: "新主会话正在接任并读取交接材料。",
	awaiting_user_message: "新主会话已接任，汇报后等待你的下一条消息。",
	failed: "交接暂未完成。",
	cancelled: "已取消交接。",
	completed: "主会话交接已完成。",
};

const HANDOVER_STATUS_POLL_INTERVAL_MS = 1000;

function abortableHandoverDelay(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) {
		return Promise.resolve(false);
	}
	return new Promise<boolean>((resolve) => {
		const onAbort = () => {
			window.clearTimeout(timer);
			resolve(false);
		};
		const timer = window.setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export function TaskMainSessionHandoverAction({
	hostedFormClose,
	workspaceId,
	taskCard,
	mainSessionSummary,
}: {
	hostedFormClose?: () => void;
	workspaceId: string;
	taskCard: BoardCard;
	mainSessionSummary: RuntimeTaskSessionSummary;
}) {
	const [open, setOpen] = useState(false);
	const [preview, setPreview] = useState<TaskMainSessionHandoverPrepareResponse | null>(null);
	const [target, setTarget] = useState("new_codex_session");
	const [targetAgentId, setTargetAgentId] = useState<TaskMainSessionHandoverAgentId>("codex");
	const [contextInheritanceMode, setContextInheritanceMode] = useState<
		"fresh_context_with_handover_material" | "fork_complete_native_conversation"
	>("fresh_context_with_handover_material");
	const [existingTargetPromptMode, setExistingTargetPromptMode] =
		useState<TaskMainSessionHandoverPromptMode>("clean_switch_without_prompt");
	const [materialSelection, setMaterialSelection] = useState<NormalizedTaskMainSessionHandoverMaterialSelection>(
		() => ({
			...DEFAULT_TASK_MAIN_SESSION_HANDOVER_MATERIAL_SELECTION,
			excludedPlanReferencePaths: [],
		}),
	);
	const [customPromptEdited, setCustomPromptEdited] = useState(false);
	const [customPromptText, setCustomPromptText] = useState("");
	const [includeCodexPlanPrefix, setIncludeCodexPlanPrefix] = useState(true);
	const [startNewTargetInPlanMode, setStartNewTargetInPlanMode] = useState(true);
	const [notes, setNotes] = useState("");
	const notesInputId = useId();
	const [isPreparingNoteImages, setIsPreparingNoteImages] = useState(false);
	const [planPaths, setPlanPaths] = useState("");
	const [busy, setBusy] = useState(false);
	const [handoverAccepted, setHandoverAccepted] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [showWaitChoice, setShowWaitChoice] = useState(false);
	const submissionProgress = useFloatingFormSubmissionProgress();
	const clearSubmissionProgress = submissionProgress.clear;
	const requestId = useRef(createRandomUuidV4WithInsecureContextFallback());
	const boundTaskIncarnationCreatedAtEpochMs = useRef(taskCard.createdAt);
	const requestEpoch = useRef(0);
	const submitRequestInFlightEpoch = useRef<number | null>(null);
	const activeSubmittedHandoverIdRef = useRef<string | null>(null);
	const handoverPollAbortControllerRef = useRef<AbortController | null>(null);
	const record = taskCard.taskMainSessionHandover;
	const [recoveryAvailability, setRecoveryAvailability] =
		useState<TaskMainSessionHandoverStatusResponse["recoveryAvailability"]>();
	const [recoveryConfirmationOpen, setRecoveryConfirmationOpen] = useState(false);
	const recoveryRequestId = useRef<string | null>(null);
	const recoveryRequestInFlightEpoch = useRef<number | null>(null);
	const [recoveryStatusRequestSequence, setRecoveryStatusRequestSequence] = useState(0);
	useEffect(() => {
		return () => {
			handoverPollAbortControllerRef.current?.abort();
			handoverPollAbortControllerRef.current = null;
		};
	}, []);
	useEffect(() => {
		if (
			activeSubmittedHandoverIdRef.current !== null &&
			record?.handoverId === activeSubmittedHandoverIdRef.current
		) {
			return;
		}
		// 新交接或新投递轮次不复用旧恢复凭据，也不接收旧轮次的异步结果。
		handoverPollAbortControllerRef.current?.abort();
		handoverPollAbortControllerRef.current = null;
		activeSubmittedHandoverIdRef.current = null;
		requestEpoch.current += 1;
		setOpen(false);
		setPreview(null);
		setError(null);
		setBusy(false);
		setHandoverAccepted(false);
		clearSubmissionProgress();
		setRecoveryAvailability(undefined);
		setRecoveryConfirmationOpen(false);
		recoveryRequestId.current = null;
	}, [workspaceId, taskCard.id, record?.handoverId, record?.reportDeliveryAttempt, clearSubmissionProgress]);
	useEffect(() => {
		setRecoveryAvailability(undefined);
		if (record?.status !== "failed") {
			setRecoveryConfirmationOpen(false);
			return;
		}
		let cancelled = false;
		const epoch = requestEpoch.current;
		void getTaskMainSessionHandoverStatus(workspaceId, taskCard.id)
			.then((result) => {
				if (cancelled || requestEpoch.current !== epoch) return;
				if (
					result.record?.handoverId === record.handoverId &&
					result.record.reportDeliveryAttempt === record.reportDeliveryAttempt
				)
					setRecoveryAvailability(result.recoveryAvailability);
			})
			.catch((cause: unknown) => {
				if (!cancelled && requestEpoch.current === epoch)
					setError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => {
			cancelled = true;
		};
	}, [
		workspaceId,
		taskCard.id,
		record?.handoverId,
		record?.status,
		record?.updatedAt,
		record?.reportDeliveryAttempt,
		mainSessionSummary.turnOwner,
		mainSessionSummary.liveness,
		recoveryStatusRequestSequence,
	]);
	const mainAgentId =
		mainSessionSummary.agentId ?? taskCard.mostRecentlyLaunchedAgentSessionAgentId ?? taskCard.agentId;
	const isSupportedHandoverSource =
		mainAgentId != null && mainAgentId !== "cline" && isRuntimeAgentLaunchSupported(mainAgentId);
	const selectedTargetCapabilities = preview?.targetAgentCapabilities?.find(
		(entry) => entry.agentId === targetAgentId,
	);
	const forkAvailability =
		selectedTargetCapabilities?.completeNativeConversationForkAvailability ??
		preview?.completeNativeConversationForkAvailability;
	const existingPeerCandidates =
		preview?.existingPeerCandidates ??
		preview?.codexPeerTaskConversationSessionIds.map((id) => ({
			taskConversationSessionId: id,
			agentId: "codex" as const,
			displayName: id,
			available: true,
			unavailableReason: null,
		})) ??
		[];
	const selectedExistingPeer = existingPeerCandidates.find((entry) => entry.taskConversationSessionId === target);
	const isExistingTarget = target !== "new_codex_session";
	const isCleanSwitchWithoutPrompt = isExistingTarget && existingTargetPromptMode === "clean_switch_without_prompt";
	const effectiveTargetAgentId: TaskMainSessionHandoverAgentId = isExistingTarget
		? (selectedExistingPeer?.agentId ?? "codex")
		: targetAgentId;
	const isCodexTarget = effectiveTargetAgentId === "codex";
	const showNewNonCodexPlanModeOption = !isExistingTarget && !isCodexTarget;
	const hasDiscoveredPlans = (preview?.material.planReferences.length ?? 0) > 0;
	const remainingDiscoveredPlans = preview
		? preview.material.planReferences.filter(
				(plan) => !materialSelection.excludedPlanReferencePaths.includes(plan.absolutePath),
			)
		: [];
	const hasTypedAdditionalPlanPaths = planPaths
		.split("\n")
		.map((line) => line.trim())
		.some(Boolean);
	const hasEmbeddedPlans = (preview?.material.embeddedPlanReferences?.length ?? 0) > 0;
	const allDiscoveredPlansExcludedWithoutManualPaths =
		materialSelection.includePlanReferences &&
		hasDiscoveredPlans &&
		remainingDiscoveredPlans.length === 0 &&
		!hasTypedAdditionalPlanPaths;
	const previewMaterialSelectionForPrompt: NormalizedTaskMainSessionHandoverMaterialSelection =
		allDiscoveredPlansExcludedWithoutManualPaths || (!materialSelection.includePlanReferences && !hasEmbeddedPlans)
			? {
					...materialSelection,
					includePlanReferences: allDiscoveredPlansExcludedWithoutManualPaths
						? false
						: materialSelection.includePlanReferences,
					includeEmbeddedPlanReferences: hasEmbeddedPlans
						? materialSelection.includeEmbeddedPlanReferences
						: false,
				}
			: materialSelection;
	const defaultPromptBody = buildDefaultTaskMainSessionHandoverReportPromptBody(previewMaterialSelectionForPrompt);
	const displayedPromptBody = customPromptEdited ? customPromptText : defaultPromptBody;
	const hasEmptyCustomPromptError = !isCleanSwitchWithoutPrompt && customPromptEdited && !customPromptText.trim();
	const isMaterialCustomized = !isTaskMainSessionHandoverMaterialSelectionDefault(materialSelection);
	const isPlanOptionCustomized =
		(isCodexTarget && !includeCodexPlanPrefix) || (showNewNonCodexPlanModeOption && !startNewTargetInPlanMode);
	const hasAnyAdvancedCustomization = isMaterialCustomized || customPromptEdited || isPlanOptionCustomized;
	const recordTargetAgentId =
		record?.destination.kind === "new_agent_session" || record?.destination.kind === "existing_agent_session"
			? record.destination.agentId
			: "codex";
	const recordTargetAgentLabel =
		recordTargetAgentId === "codex"
			? "Codex"
			: (getRuntimeAgentCatalogEntry(recordTargetAgentId)?.label ?? recordTargetAgentId);
	const inProgress =
		record &&
		["waiting_for_sessions_to_stop", "report_delivery_pending", "awaiting_user_message"].includes(record.status);
	const selectedBlockingSessions = preview
		? (
				preview.blockingConversationSessions ??
				preview.busyTaskConversationSessionIds.map((id) => ({
					taskConversationSessionId: id,
					description: "状态待核验：等待确认会话是否可接任。",
				}))
			).filter(
				(entry) =>
					entry.taskConversationSessionId === preview.mainTaskConversationSessionId ||
					entry.taskConversationSessionId === target,
			)
		: [];
	const targetIsBusy = selectedBlockingSessions.length > 0;
	async function openPreview() {
		handoverPollAbortControllerRef.current?.abort();
		handoverPollAbortControllerRef.current = null;
		activeSubmittedHandoverIdRef.current = null;
		boundTaskIncarnationCreatedAtEpochMs.current = taskCard.createdAt;
		const epoch = ++requestEpoch.current;
		setOpen(true);
		setBusy(true);
		setHandoverAccepted(false);
		clearSubmissionProgress();
		setError(null);
		setPreview(null);
		setTarget("new_codex_session");
		setTargetAgentId("codex");
		setContextInheritanceMode("fresh_context_with_handover_material");
		setExistingTargetPromptMode("clean_switch_without_prompt");
		setMaterialSelection({
			...DEFAULT_TASK_MAIN_SESSION_HANDOVER_MATERIAL_SELECTION,
			excludedPlanReferencePaths: [],
		});
		setCustomPromptEdited(false);
		setCustomPromptText("");
		setIncludeCodexPlanPrefix(true);
		setStartNewTargetInPlanMode(true);
		setShowWaitChoice(false);
		setNotes("");
		setPlanPaths("");
		requestId.current = createRandomUuidV4WithInsecureContextFallback();
		try {
			if (hostedFormClose) {
				const found = await readTaskCardWithBoardColumnInWorkspace(workspaceId, taskCard.id, taskCard.createdAt);
				if (
					found.taskCardLookupOutcome !== "task_card_found_on_workspace_board" ||
					found.taskCardSnapshot.taskCard.createdAt !== taskCard.createdAt
				)
					throw new Error("原任务身份已变化，填写内容已保留，未准备交接。");
			}
			const result = await prepareTaskMainSessionHandover(workspaceId, taskCard.id);
			if (requestEpoch.current === epoch) setPreview(result);
		} catch (cause) {
			if (requestEpoch.current === epoch) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (requestEpoch.current === epoch) setBusy(false);
		}
	}
	async function submit(
		busySessionHandoverStrategy: "wait_until_ready" | "interrupt_blocking_sessions" = "wait_until_ready",
	) {
		if (!preview || busy || submitRequestInFlightEpoch.current === requestEpoch.current) return;
		if (target !== "new_codex_session" && !selectedExistingPeer?.available) {
			setError(selectedExistingPeer?.unavailableReason ?? "所选会话已不可用，请重新打开交接预览。");
			return;
		}
		if (hasEmptyCustomPromptError) {
			setError("交接提示词正文不能为空。");
			return;
		}
		const epoch = requestEpoch.current;
		if (targetIsBusy && !showWaitChoice) {
			setShowWaitChoice(true);
			return;
		}
		if (taskCard.createdAt !== boundTaskIncarnationCreatedAtEpochMs.current) {
			setError("原任务身份已变化，填写内容已保留，未提交交接。");
			return;
		}
		setBusy(true);
		setHandoverAccepted(false);
		submitRequestInFlightEpoch.current = epoch;
		// 后端直接把 requestId 存为 handoverId；在发请求前先登记，避免 WebSocket 先于 HTTP 响应推送新记录时误触发重置。
		activeSubmittedHandoverIdRef.current = requestId.current;
		setError(null);
		handoverPollAbortControllerRef.current?.abort();
		const pollAbortController = new AbortController();
		handoverPollAbortControllerRef.current = pollAbortController;
		submissionProgress.begin({
			currentStageLabel: "正在提交主会话交接请求…",
			stages: [
				{ id: "submit_request", label: "提交交接请求" },
				{ id: "waiting_for_sessions_to_stop", label: "等待阻塞会话停下" },
				{
					id: "report_delivery_pending",
					label: isCleanSwitchWithoutPrompt ? "切换主会话" : "切换主会话并投递交接材料",
				},
			],
			activeStageId: "submit_request",
			detailSummary: `任务：${taskCard.title} (${taskCard.id})`,
			diagnostics: {
				workspaceId,
				taskId: taskCard.id,
				target,
				targetAgentId: effectiveTargetAgentId,
				busySessionHandoverStrategy,
			},
		});
		const syncHandoverRecordStage = (latestRecord: NonNullable<TaskMainSessionHandoverStatusResponse["record"]>) => {
			if (latestRecord.status === "waiting_for_sessions_to_stop") {
				submissionProgress.advanceStage("waiting_for_sessions_to_stop", {
					currentStageLabel:
						latestRecord.busySessionHandoverStrategy === "interrupt_blocking_sessions"
							? "正在中断阻塞会话，确认退出后自动交接…"
							: "正在等待相关会话停下，随后自动交接…",
					detail: latestRecord.errorMessage,
					diagnostics: {
						handoverId: latestRecord.handoverId,
						status: latestRecord.status,
						busySessionHandoverStrategy: latestRecord.busySessionHandoverStrategy,
					},
				});
				return;
			}
			if (latestRecord.status === "report_delivery_pending") {
				submissionProgress.advanceStage("report_delivery_pending", {
					currentStageLabel: isCleanSwitchWithoutPrompt ? "正在切换主会话…" : "新主会话正在接任并读取交接材料…",
					detail: latestRecord.errorMessage,
					diagnostics: {
						handoverId: latestRecord.handoverId,
						status: latestRecord.status,
						targetSessionId: latestRecord.targetTaskConversationSessionId,
					},
				});
			}
		};
		try {
			const response = await requestTaskMainSessionHandover(workspaceId, {
				taskId: taskCard.id,
				expectedTaskIncarnationCreatedAtEpochMs: boundTaskIncarnationCreatedAtEpochMs.current,
				expectedMainTaskConversationSessionId: preview.mainTaskConversationSessionId,
				requestId: requestId.current,
				busySessionHandoverStrategy,
				destination:
					target === "new_codex_session"
						? preview.targetAgentCapabilities
							? {
									kind: "new_agent_session",
									agentId: targetAgentId,
									...(contextInheritanceMode === "fork_complete_native_conversation"
										? { contextInheritanceMode }
										: {}),
								}
							: contextInheritanceMode === "fork_complete_native_conversation"
								? { kind: "new_codex_session", contextInheritanceMode }
								: { kind: "new_codex_session" }
						: preview.existingPeerCandidates && selectedExistingPeer
							? {
									kind: "existing_agent_session",
									agentId: selectedExistingPeer.agentId,
									taskConversationSessionId: target,
								}
							: { kind: "existing_codex_session", taskConversationSessionId: target },
				...(isCleanSwitchWithoutPrompt
					? {
							handoverPromptMode: "clean_switch_without_prompt" as const,
							userContextNotes: "",
							additionalPlanReferencePaths: [],
						}
					: {
							...(isExistingTarget ? { handoverPromptMode: "send_handover_report" as const } : {}),
							...(isMaterialCustomized ? { materialSelection } : {}),
							...(customPromptEdited ? { customReportPromptBody: customPromptText } : {}),
							...(isCodexTarget && !includeCodexPlanPrefix ? { includeCodexPlanPrefix: false } : {}),
							...(showNewNonCodexPlanModeOption && !startNewTargetInPlanMode
								? { startNewTargetInPlanMode: false }
								: {}),
							userContextNotes: notes,
							additionalPlanReferencePaths: materialSelection.includePlanReferences
								? planPaths
										.split("\n")
										.map((line) => line.trim())
										.filter(Boolean)
								: [],
						}),
			});
			if (requestEpoch.current !== epoch || pollAbortController.signal.aborted) return;
			const initialRecord = response?.record ?? null;
			if (
				!initialRecord ||
				initialRecord.status === "completed" ||
				initialRecord.status === "awaiting_user_message"
			) {
				submissionProgress.complete({ currentStageLabel: "主会话交接已完成" });
				clearSubmissionProgress();
				setOpen(false);
				return;
			}
			if (initialRecord.status === "failed" || initialRecord.status === "cancelled") {
				requestId.current = createRandomUuidV4WithInsecureContextFallback();
				const suffix =
					initialRecord.status === "failed" && initialRecord.reportDeliveryAttempt > 0
						? "（若主会话已切换，请在 Sessions 面板重试或重新打开交接预览。）"
						: "";
				throw new Error(`${initialRecord.errorMessage ?? handoverStatusLabels[initialRecord.status]}${suffix}`);
			}
			activeSubmittedHandoverIdRef.current = initialRecord.handoverId;
			setHandoverAccepted(true);
			syncHandoverRecordStage(initialRecord);
			let consecutivePollErrors = 0;
			while (!pollAbortController.signal.aborted && requestEpoch.current === epoch) {
				const waited = await abortableHandoverDelay(HANDOVER_STATUS_POLL_INTERVAL_MS, pollAbortController.signal);
				if (!waited || requestEpoch.current !== epoch) return;
				let statusResponse: TaskMainSessionHandoverStatusResponse;
				try {
					statusResponse = await getTaskMainSessionHandoverStatus(workspaceId, taskCard.id);
					consecutivePollErrors = 0;
				} catch (pollError) {
					consecutivePollErrors += 1;
					if (consecutivePollErrors >= 3) {
						throw pollError;
					}
					continue;
				}
				if (pollAbortController.signal.aborted || requestEpoch.current !== epoch) return;
				const latestRecord = statusResponse?.record ?? null;
				if (!latestRecord || latestRecord.handoverId !== initialRecord.handoverId) {
					requestId.current = createRandomUuidV4WithInsecureContextFallback();
					throw new Error("当前交接记录已被其他操作替换或移除，请在 Sessions 面板核对最新状态。");
				}
				if (latestRecord.status === "completed" || latestRecord.status === "awaiting_user_message") {
					submissionProgress.complete({
						currentStageLabel:
							latestRecord.status === "awaiting_user_message" ? "新主会话已接任" : "主会话交接已完成",
					});
					clearSubmissionProgress();
					setOpen(false);
					return;
				}
				if (latestRecord.status === "failed" || latestRecord.status === "cancelled") {
					requestId.current = createRandomUuidV4WithInsecureContextFallback();
					const suffix =
						latestRecord.status === "failed" && latestRecord.reportDeliveryAttempt > 0
							? "（若主会话已切换，请在 Sessions 面板重试或重新打开交接预览。）"
							: "";
					throw new Error(`${latestRecord.errorMessage ?? handoverStatusLabels[latestRecord.status]}${suffix}`);
				}
				syncHandoverRecordStage(latestRecord);
			}
		} catch (cause) {
			if (requestEpoch.current === epoch && !pollAbortController.signal.aborted) {
				const message = cause instanceof Error ? cause.message : String(cause);
				setError(message);
				submissionProgress.fail(message, {
					diagnostics: {
						workspaceId,
						taskId: taskCard.id,
						handoverId: activeSubmittedHandoverIdRef.current,
					},
				});
			}
		} finally {
			if (handoverPollAbortControllerRef.current === pollAbortController) {
				handoverPollAbortControllerRef.current = null;
			}
			activeSubmittedHandoverIdRef.current = null;
			if (submitRequestInFlightEpoch.current === epoch) submitRequestInFlightEpoch.current = null;
			if (requestEpoch.current === epoch) {
				setBusy(false);
				setHandoverAccepted(false);
			}
		}
	}
	async function actOnRecord(action: "cancel" | "retry") {
		const epoch = requestEpoch.current;
		setBusy(true);
		setError(null);
		try {
			await (action === "cancel" ? cancelTaskMainSessionHandover : retryTaskMainSessionHandover)(
				workspaceId,
				taskCard.id,
			);
		} catch (cause) {
			if (requestEpoch.current === epoch) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (requestEpoch.current === epoch) setBusy(false);
		}
	}
	async function confirmRecovery() {
		const epoch = requestEpoch.current;
		if (!record || !recoveryRequestId.current || recoveryRequestInFlightEpoch.current === epoch) return;
		recoveryRequestInFlightEpoch.current = epoch;
		setBusy(true);
		setError(null);
		try {
			const recover =
				recoveryAvailability?.canRecreateAgentSession !== undefined
					? recoverTaskMainSessionHandoverWithNewAgentSession
					: recoverTaskMainSessionHandoverWithNewCodexSession;
			const result = await recover(workspaceId, {
				taskId: taskCard.id,
				expectedHandoverId: record.handoverId,
				expectedReportDeliveryAttempt: record.reportDeliveryAttempt,
				requestId: recoveryRequestId.current,
				acknowledgePossibleDuplicateReport: true,
			});
			if (requestEpoch.current === epoch) {
				setRecoveryAvailability(result.recoveryAvailability);
				setRecoveryConfirmationOpen(false);
			}
		} catch (cause) {
			if (requestEpoch.current === epoch) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (recoveryRequestInFlightEpoch.current === epoch) recoveryRequestInFlightEpoch.current = null;
			if (requestEpoch.current === epoch) setBusy(false);
		}
	}
	const primaryActionDisabled =
		busy ||
		!preview ||
		(!isCleanSwitchWithoutPrompt && isPreparingNoteImages) ||
		hasEmptyCustomPromptError ||
		(target !== "new_codex_session" && !selectedExistingPeer?.available) ||
		(target === "new_codex_session" && selectedTargetCapabilities?.installationStatus === "not_installed");
	const handlePrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: () => submit(),
		disabled: primaryActionDisabled,
	});
	const floatingFormHost = useNonModalFloatingFormWindowHost();
	useHostedNonModalFloatingFormActionLifecycle({ open: open, begin: openPreview, hostedFormClose });
	if (!isSupportedHandoverSource && !record) return null;
	const openFormWindow = () => {
		if (!floatingFormHost || hostedFormClose) {
			void openPreview();
			return;
		}
		floatingFormHost.openWindow({
			formKind: "main-session-handover",
			instanceIdentity: JSON.stringify([workspaceId, taskCard.id, taskCard.createdAt, mainSessionSummary.taskId]),
			ownership: {
				workspaceId,
				taskId: taskCard.id,
				taskIncarnationCreatedAtEpochMs: taskCard.createdAt,
				conversationSessionId: mainSessionSummary.taskId,
			},
			render: ({ close }) => (
				<TaskMainSessionHandoverAction
					workspaceId={workspaceId}
					taskCard={taskCard}
					mainSessionSummary={mainSessionSummary}
					hostedFormClose={close}
				/>
			),
		});
	};
	return (
		<div
			hidden={Boolean(hostedFormClose)}
			data-verification-anchor={`task-main-session-handover:${taskCard.id}`}
			className="border-b border-border px-2 py-2 text-xs text-text-secondary"
		>
			{record && record.status !== "completed" && (
				<div role="status" className="mb-2 space-y-1">
					<p>
						{record.status === "waiting_for_sessions_to_stop" &&
						record.busySessionHandoverStrategy === "interrupt_blocking_sessions"
							? "正在中断阻塞会话，确认退出后自动交接。"
							: handoverStatusLabels[record.status]}
					</p>
					{record.automaticRecovery?.classification === "waiting_for_machine_evidence" && (
						<p>
							系统正在补查机器证据（本轮 {record.automaticRecovery.attemptCount}/3 次）。
							{record.automaticRecovery.nextAttemptAt === null
								? "本轮预算已用完，证据变化后自动恢复。"
								: "至少间隔 15 秒后自动重验。"}
						</p>
					)}
					{record.automaticRecovery?.classification === "execution_prohibited" && (
						<p>自动执行已停止：{record.automaticRecovery.reason}</p>
					)}
					{record.errorMessage &&
						record.errorMessage !==
							(record.automaticRecovery?.classification === "execution_prohibited"
								? record.automaticRecovery.reason
								: null) && <p className="break-words text-status-red">{record.errorMessage}</p>}
					{(record.status === "waiting_for_sessions_to_stop" ||
						(record.status === "failed" &&
							mainSessionSummary.taskId === record.sourceTaskConversationSessionId)) && (
						<Button size="sm" variant="ghost" disabled={busy} onClick={() => void actOnRecord("cancel")}>
							取消等待
						</Button>
					)}
					{record.status === "failed" && recoveryAvailability?.canRetryUndeliveredReport && (
						<Button size="sm" variant="ghost" disabled={busy} onClick={() => void actOnRecord("retry")}>
							重试交接
						</Button>
					)}
					{record.status === "failed" &&
						(recoveryAvailability?.canRecreateAgentSession ?? recoveryAvailability?.canRecreateCodexSession) && (
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() => {
									recoveryRequestId.current ??= createRandomUuidV4WithInsecureContextFallback();
									setError(null);
									setRecoveryConfirmationOpen(true);
								}}
							>
								新建 {recordTargetAgentLabel} 并重新交接
							</Button>
						)}
					{record.status === "failed" && recoveryAvailability?.terminalDeliveryFailureReason && (
						<p>
							{recoveryAvailability.canRetryUndeliveredReport
								? "汇报尚未提交，可以重试。"
								: "无法确认汇报是否已提交，系统不会自动重发。"}
						</p>
					)}
					{record.status === "failed" && recoveryAvailability?.blockReason && (
						<p>{recoveryAvailability.blockReason}</p>
					)}
					{record.status === "failed" && !recoveryAvailability && (
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={() => setRecoveryStatusRequestSequence((value) => value + 1)}
						>
							重新检查恢复状态
						</Button>
					)}
				</div>
			)}
			{!inProgress && isSupportedHandoverSource && (
				<Button size="sm" variant="ghost" icon={<ArrowRightLeft size={14} />} onClick={openFormWindow}>
					交接主会话
				</Button>
			)}
			{error && !open && !recoveryConfirmationOpen && (
				<p role="alert" className="mt-1 break-words text-status-red">
					{error}
				</p>
			)}
			<Dialog
				open={recoveryConfirmationOpen}
				onOpenChange={(value) => {
					if (!busy) setRecoveryConfirmationOpen(value);
				}}
			>
				<DialogHeader title={`新建 ${recordTargetAgentLabel} 接任会话`} />
				<DialogBody className="space-y-3 text-sm">
					<DialogDescription>旧汇报的提交结果无法确认，重新交接可能重复汇报。</DialogDescription>
					<p>
						原会话、旧接任会话、交接材料和失败记录都会保留。新会话使用全新上下文读取原交接材料，汇报后等待你的消息。
					</p>
					{error && (
						<p role="alert" className="break-words text-status-red">
							{error}
						</p>
					)}
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" disabled={busy} onClick={() => setRecoveryConfirmationOpen(false)}>
						取消恢复
					</Button>
					<Button disabled={busy} onClick={() => void confirmRecovery()}>
						确认新建并重新交接
					</Button>
				</DialogFooter>
			</Dialog>
			<NonModalFormDialog
				onKeyDown={handlePrimaryActionKeyDown}
				open={open}
				collapseControlLabel="交接主会话"
				submissionProgress={submissionProgress.progress}
				onOpenChange={(value) => {
					if (!value) {
						if (busy && !handoverAccepted) return;
						handoverPollAbortControllerRef.current?.abort();
						handoverPollAbortControllerRef.current = null;
						activeSubmittedHandoverIdRef.current = null;
						clearSubmissionProgress();
						setOpen(false);
						return;
					}
					setOpen(true);
				}}
				contentClassName="max-w-2xl"
			>
				<DialogHeader title={showWaitChoice ? "选择交接方式" : "交接主会话"} />
				<DialogBody className="space-y-4 overflow-y-auto">
					{busy && !preview && <p role="status">正在读取交接材料…</p>}
					{!busy && !preview && error && <Button onClick={() => void openPreview()}>重试读取交接材料</Button>}
					{error && (
						<p role="alert" className="break-words text-status-red">
							{error}
						</p>
					)}
					{preview &&
						(showWaitChoice ? (
							<div className="space-y-3 text-sm">
								<ul className="space-y-2">
									{selectedBlockingSessions.map((entry) => (
										<li key={entry.taskConversationSessionId} className="break-words">
											<strong>
												{entry.taskConversationSessionId === preview.mainTaskConversationSessionId
													? "原主会话"
													: "所选接任会话"}
												（{entry.taskConversationSessionId}）
											</strong>
											<p>{entry.description}</p>
										</li>
									))}
								</ul>
								<p>选择等待后，双方可接任时自动交接；关闭浏览器后仍会继续。</p>
								<p>强制交接会中断上述阻塞会话，确认退出后再切主。历史与文件保留。</p>
								{target === "new_codex_session" &&
									contextInheritanceMode === "fork_complete_native_conversation" && (
										<p>完整复刻仍需可验证的完成边界。中断后若无法满足，需要改选全新上下文＋交接材料。</p>
									)}
							</div>
						) : (
							<>
								<label className="block space-y-1 text-sm">
									<span>接收会话</span>
									<select
										aria-label="接收会话"
										className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-text-primary"
										value={target}
										onChange={(event) => {
											const nextTarget = event.target.value;
											if (nextTarget !== "new_codex_session") {
												setExistingTargetPromptMode("clean_switch_without_prompt");
											}
											setTarget(nextTarget);
										}}
									>
										<option value="new_codex_session">新建会话（默认）</option>
										{existingPeerCandidates.map((entry) => (
											<option
												key={entry.taskConversationSessionId}
												value={entry.taskConversationSessionId}
												disabled={!entry.available}
											>
												已有 {getRuntimeAgentCatalogEntry(entry.agentId)?.label ?? entry.agentId}：
												{entry.displayName}
												{entry.unavailableReason ? `（${entry.unavailableReason}）` : ""}
											</option>
										))}
									</select>
								</label>
								{isExistingTarget && (
									<>
										<p className="text-sm">保留所选会话的历史、模型、权限与通道；原主会话保留为辅线。</p>
										<label className="block space-y-1 text-sm">
											<span>交接方式</span>
											<select
												aria-label="交接方式"
												className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-text-primary"
												value={existingTargetPromptMode}
												onChange={(event) =>
													setExistingTargetPromptMode(
														event.target.value as TaskMainSessionHandoverPromptMode,
													)
												}
											>
												<option value="clean_switch_without_prompt">
													仅切换主会话（不发送任何提示词）
												</option>
												<option value="send_handover_report">发送交接材料与提示词</option>
											</select>
										</label>
									</>
								)}
								{target === "new_codex_session" && preview.targetAgentCapabilities && (
									<label className="block space-y-1 text-sm">
										<span>目标 Agent</span>
										<select
											aria-label="目标 Agent"
											className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-text-primary"
											value={targetAgentId}
											onChange={(event) => {
												setTargetAgentId(event.target.value as TaskMainSessionHandoverAgentId);
												setContextInheritanceMode("fresh_context_with_handover_material");
											}}
										>
											{preview.targetAgentCapabilities.map((entry) => (
												<option
													key={entry.agentId}
													value={entry.agentId}
													disabled={entry.installationStatus === "not_installed"}
												>
													{entry.label}
													{entry.installationStatus === "not_installed" ? "（未安装）" : ""}
												</option>
											))}
										</select>
									</label>
								)}
								{target === "new_codex_session" &&
									(preview.targetAgentCapabilities || mainAgentId === "codex") && (
										<label className="block space-y-1 text-sm">
											<span>上下文方式</span>
											<select
												aria-label="上下文方式"
												value={contextInheritanceMode}
												className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-text-primary"
												onChange={(event) =>
													setContextInheritanceMode(event.target.value as typeof contextInheritanceMode)
												}
											>
												<option value="fresh_context_with_handover_material">
													全新上下文＋交接材料（默认）
												</option>
												<option
													value="fork_complete_native_conversation"
													disabled={!forkAvailability?.available}
												>
													完整复刻原对话
												</option>
											</select>
											<p className="text-text-secondary">
												{contextInheritanceMode === "fork_complete_native_conversation"
													? "继承完整的已持久化对话，包括偏题内容；原会话仍可继续使用。"
													: "新会话读取需求、计划与现状，便于重新聚焦；原会话保留为辅线。"}
											</p>
											{forkAvailability?.unavailableReason && <p>{forkAvailability.unavailableReason}</p>}
										</label>
									)}
								{isCleanSwitchWithoutPrompt ? (
									<p className="rounded-md border border-border bg-surface-2 p-3 text-sm text-text-primary">
										直接将主会话切换回所选会话，不生成交接材料，不发送任何额外提示词，也不主动重启已退出进程；原主会话保留为辅线。
									</p>
								) : (
									<>
										<div className="space-y-2 text-sm">
											<p className="font-medium text-text-primary">交接材料</p>
											<p
												className={
													materialSelection.includeCurrentWorkPhaseGoal
														? "break-words"
														: "break-words text-text-tertiary line-through"
												}
											>
												阶段目标：{preview.material.currentWorkPhaseGoal ?? "尚未记录"}
												{!materialSelection.includeCurrentWorkPhaseGoal ? "（已排除）" : ""}
											</p>
											{preview.material.planReferences.map((plan) => {
												const excluded =
													!materialSelection.includePlanReferences ||
													materialSelection.excludedPlanReferencePaths.includes(plan.absolutePath);
												return (
													<p
														key={plan.absolutePath}
														className={
															excluded ? "break-all text-text-tertiary line-through" : "break-all"
														}
													>
														计划：{plan.absolutePath}（
														{plan.approvalStatus === "approved" ? "有批准证据" : "批准状态待确认"}）
														{excluded ? "（已排除）" : ""}
													</p>
												);
											})}
											{preview.material.transcriptReferences.map((path) => (
												<p
													key={path}
													className={
														materialSelection.includeTranscriptReferences
															? "break-all"
															: "break-all text-text-tertiary line-through"
													}
												>
													transcript：{path}
													{!materialSelection.includeTranscriptReferences ? "（已排除）" : ""}
												</p>
											))}
											<details>
												<summary
													className={
														materialSelection.includeLastAgentMessage
															? "cursor-pointer"
															: "cursor-pointer text-text-tertiary line-through"
													}
												>
													查看最后一条 agent 消息
													{!materialSelection.includeLastAgentMessage ? "（已排除）" : ""}
												</summary>
												<p className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
													{preview.material.lastAgentMessage?.text ?? "缺失"}
												</p>
											</details>
											{preview.material.missingMaterialDescriptions.length > 0 && (
												<div
													className={
														materialSelection.includeMissingMaterialDescriptions
															? "space-y-1"
															: "space-y-1 text-text-tertiary line-through"
													}
												>
													<p>
														以下材料尚未确认，仍可交接：
														{!materialSelection.includeMissingMaterialDescriptions ? "（已排除）" : ""}
													</p>
													<ul className="list-disc space-y-1 pl-5">
														{preview.material.missingMaterialDescriptions.map((description) => (
															<li key={description}>{description}</li>
														))}
													</ul>
												</div>
											)}
										</div>
										<label className="block space-y-1 text-sm">
											<span>补充计划路径（可选，每行一个）</span>
											<textarea
												aria-label="补充计划路径"
												disabled={!materialSelection.includePlanReferences}
												className="min-h-16 w-full rounded-md border border-border bg-surface-2 p-2 text-text-primary disabled:opacity-50"
												value={planPaths}
												onChange={(event) => setPlanPaths(event.target.value)}
											/>
											{!materialSelection.includePlanReferences && (
												<p className="text-xs text-text-secondary">
													已取消包含计划引用，此处补充路径不会写入交接材料。
												</p>
											)}
										</label>
										<label className="block space-y-1 text-sm" htmlFor={notesInputId}>
											<span>补充交接说明（可选）</span>
											<TaskPromptComposer
												id={notesInputId}
												aria-label="补充交接说明"
												workspaceId={workspaceId}
												value={notes}
												onImagePreparationPendingChange={setIsPreparingNoteImages}
												onValueChange={setNotes}
											/>
										</label>
										<details className="rounded-md border border-border bg-surface-2/50 p-3 text-sm">
											<summary className="cursor-pointer font-medium text-text-primary">
												自定义交接内容与提示词（可选）
												{hasAnyAdvancedCustomization && (
													<span className="ml-2 rounded bg-surface-3 px-1.5 py-0.5 text-xs text-text-secondary">
														已自定义
													</span>
												)}
											</summary>
											<div className="mt-3 space-y-4">
												<div className="space-y-2">
													<p className="font-medium text-text-primary">交接材料包含项</p>
													<div className="space-y-1.5">
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeTaskPrompt}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeTaskPrompt: event.target.checked,
																	}))
																}
															/>
															<span>原任务需求与用户约束</span>
														</label>
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeCurrentWorkPhaseGoal}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeCurrentWorkPhaseGoal: event.target.checked,
																	}))
																}
															/>
															<span>当前阶段目标</span>
														</label>
														<div className="space-y-1">
															<label className="flex items-center gap-2">
																<input
																	type="checkbox"
																	checked={materialSelection.includePlanReferences}
																	onChange={(event) =>
																		setMaterialSelection((current) => ({
																			...current,
																			includePlanReferences: event.target.checked,
																		}))
																	}
																/>
																<span>计划引用</span>
															</label>
															{materialSelection.includePlanReferences &&
																preview.material.planReferences.length > 0 && (
																	<div className="space-y-1 pl-5 text-xs">
																		{preview.material.planReferences.map((plan) => {
																			const included =
																				!materialSelection.excludedPlanReferencePaths.includes(
																					plan.absolutePath,
																				);
																			return (
																				<label
																					key={plan.absolutePath}
																					className="flex items-start gap-2"
																				>
																					<input
																						type="checkbox"
																						checked={included}
																						onChange={(event) =>
																							setMaterialSelection((current) => ({
																								...current,
																								excludedPlanReferencePaths: event.target.checked
																									? current.excludedPlanReferencePaths.filter(
																											(entry) => entry !== plan.absolutePath,
																										)
																									: [
																											...current.excludedPlanReferencePaths,
																											plan.absolutePath,
																										],
																							}))
																						}
																					/>
																					<span className="break-all">
																						{plan.absolutePath}（
																						{plan.approvalStatus === "approved"
																							? "有批准证据"
																							: "批准状态待确认"}
																						）
																					</span>
																				</label>
																			);
																		})}
																	</div>
																)}
														</div>
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeEmbeddedPlanReferences}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeEmbeddedPlanReferences: event.target.checked,
																	}))
																}
															/>
															<span>内嵌计划正文</span>
														</label>
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeTranscriptReferences}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeTranscriptReferences: event.target.checked,
																	}))
																}
															/>
															<span>原会话 Transcript 引用</span>
														</label>
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeLastAgentMessage}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeLastAgentMessage: event.target.checked,
																	}))
																}
															/>
															<span>最后一条 Agent 消息</span>
														</label>
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeWorkspaceGitState}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeWorkspaceGitState: event.target.checked,
																	}))
																}
															/>
															<span>工作区 Git 状态</span>
														</label>
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeUserIntentContext}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeUserIntentContext: event.target.checked,
																	}))
																}
															/>
															<span>意图材料来源</span>
														</label>
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={materialSelection.includeMissingMaterialDescriptions}
																onChange={(event) =>
																	setMaterialSelection((current) => ({
																		...current,
																		includeMissingMaterialDescriptions: event.target.checked,
																	}))
																}
															/>
															<span>材料缺失与证据限制提示</span>
														</label>
													</div>
												</div>
												<div className="space-y-2">
													<div className="flex items-center justify-between gap-2">
														<p className="font-medium text-text-primary">交接提示词</p>
														{customPromptEdited && (
															<Button
																type="button"
																size="sm"
																variant="ghost"
																onClick={() => {
																	setCustomPromptEdited(false);
																	setCustomPromptText("");
																}}
															>
																恢复默认提示词
															</Button>
														)}
													</div>
													{isCodexTarget && (
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={includeCodexPlanPrefix}
																onChange={(event) => setIncludeCodexPlanPrefix(event.target.checked)}
															/>
															<span>交接提示词附带 /plan 前缀</span>
														</label>
													)}
													{showNewNonCodexPlanModeOption && (
														<label className="flex items-center gap-2">
															<input
																type="checkbox"
																checked={startNewTargetInPlanMode}
																onChange={(event) => setStartNewTargetInPlanMode(event.target.checked)}
															/>
															<span>以 Plan Mode 启动新主会话</span>
														</label>
													)}
													<label className="block space-y-1">
														<span>交接提示词正文</span>
														<textarea
															aria-label="交接提示词正文"
															className="min-h-32 w-full rounded-md border border-border bg-surface-2 p-2 font-mono text-xs text-text-primary"
															value={displayedPromptBody}
															onChange={(event) => {
																setCustomPromptEdited(true);
																setCustomPromptText(event.target.value);
															}}
														/>
													</label>
													<p className="text-xs text-text-secondary">
														系统会自动在首行附带协议追踪标记；{HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER}{" "}
														会在交接时替换为 HANDOVER.md 实际路径。自定义提示词后，HANDOVER.md
														末尾将不再附加固定的「接任要求」。
													</p>
												</div>
											</div>
										</details>
										{hasEmptyCustomPromptError && (
											<p role="alert" className="text-xs text-status-red">
												交接提示词正文不能为空。
											</p>
										)}
										<p className="text-sm">
											{customPromptEdited
												? "新主会话接任后将按你编辑的交接提示词启动。"
												: "新主会话会先汇报计划总览、已经实现和有待进行，然后等待你的消息。"}
										</p>
									</>
								)}
							</>
						))}
				</DialogBody>
				<DialogFooter className="flex-wrap max-md:flex-col">
					<Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
						{showWaitChoice ? "暂不交接" : "取消"}
					</Button>
					<Button
						{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
						disabled={primaryActionDisabled}
						autoFocus={showWaitChoice}
						onClick={() => void submit()}
					>
						{showWaitChoice ? "等待两者都停下后自动交接" : "确认交接"}
					</Button>
					{showWaitChoice && (
						<Button
							variant="danger"
							disabled={primaryActionDisabled}
							onClick={() => void submit("interrupt_blocking_sessions")}
						>
							中断并强制交接
						</Button>
					)}
				</DialogFooter>
			</NonModalFormDialog>
		</div>
	);
}
