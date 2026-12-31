import {
	getRuntimeAgentCatalogEntry,
	isLocalNativeChatSession,
	isRuntimeAgentLaunchSupported,
} from "@runtime-agent-catalog";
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
import { PromptMarkdownField } from "@/components/prompt-markdown-field";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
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
	interruptTaskMainSessionHandover,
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
import { taskMessageDraftSession } from "@/state/task-message-draft-session";
import type { BoardCard } from "@/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

import { followHandover, HandoverRejected } from "./follow-handover";

const handoverStatusLabels = {
	waiting_for_sessions_to_stop: "交接已受理，正在核对接任条件。",
	report_delivery_pending: "新主会话正在接任并读取交接材料。",
	awaiting_user_message: "新主会话已接任，汇报后等待你的下一条消息。",
	failed: "交接暂未完成。",
	cancelled: "已取消交接。",
	completed: "主会话交接已完成。",
};

function unconfirmedBlockers(status: TaskMainSessionHandoverStatusResponse) {
	return status.blockingConversationSessions?.filter(
		(block) =>
			!status.record?.blockingSessionInterruptionRequests?.some(
				(item) => item.taskConversationSessionId === block.taskConversationSessionId,
			),
	);
}
function InterruptWaitingHandover({
	workspaceId,
	taskId,
	createdAt,
	handoverId,
}: {
	workspaceId: string;
	taskId: string;
	createdAt: number;
	handoverId: string;
}) {
	const [snapshot, setSnapshot] = useState<TaskMainSessionHandoverStatusResponse | null>(null);
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState("");
	const lock = useRef(false);
	async function check() {
		if (lock.current) return;
		lock.current = true;
		setPending(true);
		setMessage("");
		try {
			const status = await getTaskMainSessionHandoverStatus(workspaceId, taskId);
			const blockers = unconfirmedBlockers(status);
			if (status.record?.handoverId !== handoverId || status.record.status !== "waiting_for_sessions_to_stop")
				setMessage("交接进度已更新，请查看最新状态。");
			else if (!status.canInterruptBlockingSessions || !blockers?.every((entry) => entry.interruptionFingerprint))
				setMessage("当前实例未提供强制交接，请核对版本及视同本人权限。");
			else if (!blockers.length) setMessage("当前没有需要确认中断的会话。");
			else setSnapshot({ ...status, blockingConversationSessions: blockers });
		} catch (error) {
			setMessage(String(error));
		} finally {
			lock.current = false;
			setPending(false);
		}
	}
	async function interrupt() {
		if (!snapshot || lock.current) return;
		lock.current = true;
		setPending(true);
		setSnapshot(null);
		try {
			const response = await interruptTaskMainSessionHandover(workspaceId, {
				taskId,
				expectedTaskIncarnationCreatedAtEpochMs: createdAt,
				expectedHandoverId: handoverId,
				confirmedInterruptionFingerprints:
					snapshot.blockingConversationSessions?.flatMap((entry) =>
						entry.interruptionFingerprint ? [entry.interruptionFingerprint] : [],
					) ?? [],
			});
			setMessage(
				response.record?.busySessionHandoverStrategy === "interrupt_blocking_sessions"
					? "已确认中断，正在核对停止结果。"
					: "交接进度已更新，请查看最新状态。",
			);
		} catch (error) {
			setMessage(String(error));
		} finally {
			lock.current = false;
			setPending(false);
		}
	}
	return (
		<>
			<Button disabled={pending} size="sm" variant="ghost" onClick={() => void check()}>
				查看阻塞并强制交接
			</Button>
			{message && <p role="status">{message}</p>}
			<Dialog
				open={snapshot !== null}
				onOpenChange={(value) => {
					if (!value) setSnapshot(null);
				}}
			>
				<DialogHeader title="中断阻塞会话并继续本次交接？" />
				<DialogBody>
					<DialogDescription>
						将终止下列会话正在执行的工作。历史与文件保留，未完成的操作可能中断。
					</DialogDescription>
					{snapshot?.blockingConversationSessions?.map((entry) => (
						<p key={entry.taskConversationSessionId}>
							{entry.taskConversationSessionId === snapshot.record?.sourceTaskConversationSessionId
								? "原主会话"
								: "接任会话"}
							（{entry.taskConversationSessionId}）{entry.description}
						</p>
					))}
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" onClick={() => setSnapshot(null)}>
						继续等待
					</Button>
					<Button variant="danger" disabled={pending} onClick={() => void interrupt()}>
						确认中断并交接
					</Button>
				</DialogFooter>
			</Dialog>
		</>
	);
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
		"fresh_context_with_handover_material" | "fresh_context_with_initial_prompt" | "fork_complete_native_conversation"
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
	const [canFinishInitialPromptWait, setCanFinishInitialPromptWait] = useState(false);
	const [canInterruptInitialPrompt, setCanInterruptInitialPrompt] = useState(false);
	const [initialPromptPlan, setInitialPromptPlan] = useState(false);
	const [includeCodexPlanPrefix, setIncludeCodexPlanPrefix] = useState(true);
	const [startNewTargetInPlanMode, setStartNewTargetInPlanMode] = useState(true);
	const [notes, setNotes] = useState("");
	const notesInputId = useId();
	const [isPreparingNoteImages, setIsPreparingNoteImages] = useState(false);
	const [planPaths, setPlanPaths] = useState("");
	const [busy, setBusy] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const [rejected, setRejected] = useState(false);
	const [observed, setObserved] = useState<TaskMainSessionHandoverStatusResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [showWaitChoice, setShowWaitChoice] = useState(false);
	const submissionProgress = useFloatingFormSubmissionProgress();
	const clearSubmissionProgress = submissionProgress.clear;
	const requestId = useRef(createRandomUuidV4WithInsecureContextFallback());
	const boundTaskIncarnationCreatedAtEpochMs = useRef(taskCard.createdAt);
	const requestEpoch = useRef(0);
	const submittedEpoch = useRef<number | null>(null);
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
		setSubmitted(false);
		setObserved(null);
		clearSubmissionProgress();
		setRecoveryAvailability(undefined);
		setRecoveryConfirmationOpen(false);
		recoveryRequestId.current = null;
	}, [workspaceId, taskCard.id, record?.handoverId, record?.reportDeliveryAttempt, clearSubmissionProgress]);
	const recordByInitialPrompt =
		record?.destination.kind === "new_agent_session" &&
		record.destination.contextInheritanceMode === "fresh_context_with_initial_prompt";
	useEffect(() => {
		setRecoveryAvailability(undefined);
		if (recordByInitialPrompt && record.status === "awaiting_user_message") void taskMessageDraftSession.refresh();
		setCanInterruptInitialPrompt(false);
		setCanFinishInitialPromptWait(false);
		if (
			record?.status !== "failed" &&
			!(recordByInitialPrompt && ["waiting_for_sessions_to_stop", "awaiting_user_message"].includes(record.status))
		) {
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
				) {
					setRecoveryAvailability(result.recoveryAvailability);
					setCanInterruptInitialPrompt(result.canInterruptBlockingSessions === true);
					setCanFinishInitialPromptWait(result.canFinishInitialPromptWait === true);
				}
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
		recordByInitialPrompt,
	]);
	const mainAgentId =
		mainSessionSummary.agentId ?? taskCard.mostRecentlyLaunchedAgentSessionAgentId ?? taskCard.agentId;
	// 曾绑定本机订阅的主会话即使已切回 PTY，仍受原生会话的交接限制。
	const nativeChat =
		(mainSessionSummary.taskId === taskCard.id &&
			!!(taskCard.initialSessionTransport || taskCard.resumeSessionTransport || taskCard.sessionTransportSwitch)) ||
		isLocalNativeChatSession(mainSessionSummary);
	const isSupportedHandoverSource =
		!nativeChat && mainAgentId != null && mainAgentId !== "cline" && isRuntimeAgentLaunchSupported(mainAgentId);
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
	const byInitialPrompt = !isExistingTarget && contextInheritanceMode === "fresh_context_with_initial_prompt";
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
	const hasEmptyCustomPromptError =
		!byInitialPrompt && !isCleanSwitchWithoutPrompt && customPromptEdited && !customPromptText.trim();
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
	const canManageDraftWait =
		recordByInitialPrompt && record.status === "awaiting_user_message" && canFinishInitialPromptWait;
	const inProgress =
		record &&
		(["waiting_for_sessions_to_stop", "report_delivery_pending", "awaiting_user_message"].includes(record.status) ||
			(record.status === "failed" &&
				record.automaticRecovery?.classification === "waiting_for_machine_evidence" &&
				(recordByInitialPrompt || record.automaticRecovery.nextAttemptAt !== null)));
	const selectedBlockingSessions = preview
		? (
				preview.blockingConversationSessions ??
				preview.busyTaskConversationSessionIds.map((id) => ({
					taskConversationSessionId: id,
					description: "状态待核验：等待确认会话是否可接任。",
					interruptionFingerprint: undefined,
				}))
			).filter(
				(entry) =>
					entry.taskConversationSessionId === preview.mainTaskConversationSessionId ||
					entry.taskConversationSessionId === target,
			)
		: [];
	const targetIsBusy = selectedBlockingSessions.length > 0;
	const canForce =
		preview?.canInterruptBlockingSessions === true &&
		selectedBlockingSessions.every((entry) => entry.interruptionFingerprint);
	const confirmed = selectedBlockingSessions.flatMap((entry) =>
		entry.interruptionFingerprint ? [entry.interruptionFingerprint] : [],
	);
	async function openPreview() {
		handoverPollAbortControllerRef.current?.abort();
		handoverPollAbortControllerRef.current = null;
		activeSubmittedHandoverIdRef.current = null;
		boundTaskIncarnationCreatedAtEpochMs.current = taskCard.createdAt;
		const epoch = ++requestEpoch.current;
		setOpen(true);
		setBusy(true);
		setSubmitted(false);
		setObserved(null);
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
			if (requestEpoch.current === epoch) {
				setPreview(result);
				setInitialPromptPlan(result.initialPromptPreview?.startInPlanMode ?? false);
			}
		} catch (cause) {
			if (requestEpoch.current === epoch) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (requestEpoch.current === epoch) setBusy(false);
		}
	}
	async function submit(
		busySessionHandoverStrategy: "wait_until_ready" | "interrupt_blocking_sessions" = "wait_until_ready",
	) {
		if (
			!preview ||
			busy ||
			submitted ||
			submittedEpoch.current === requestEpoch.current ||
			(busySessionHandoverStrategy === "interrupt_blocking_sessions" && !canForce)
		)
			return;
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
		submittedEpoch.current = epoch;
		setRejected(false);
		setSubmitted(true);
		const submission = requestTaskMainSessionHandover(workspaceId, {
			taskId: taskCard.id,
			expectedTaskIncarnationCreatedAtEpochMs: boundTaskIncarnationCreatedAtEpochMs.current,
			expectedMainTaskConversationSessionId: preview.mainTaskConversationSessionId,
			requestId: requestId.current,
			busySessionHandoverStrategy,
			...(busySessionHandoverStrategy === "interrupt_blocking_sessions" && confirmed.length
				? { confirmedInterruptionFingerprints: confirmed }
				: {}),
			destination:
				target === "new_codex_session"
					? preview.targetAgentCapabilities
						? {
								kind: "new_agent_session",
								agentId: targetAgentId,
								...(contextInheritanceMode !== "fresh_context_with_handover_material"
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
			...(byInitialPrompt
				? {
						expectedInitialPromptVersion: preview.initialPromptPreview?.version,
						startNewTargetInPlanMode: initialPromptPlan,
						userContextNotes: "",
						additionalPlanReferencePaths: [],
					}
				: isCleanSwitchWithoutPrompt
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
		await monitor(submission);
	}
	async function monitor(submission?: Promise<TaskMainSessionHandoverStatusResponse>) {
		const epoch = requestEpoch.current;
		const id = requestId.current;
		activeSubmittedHandoverIdRef.current = id;
		setBusy(true);
		setError(null);
		handoverPollAbortControllerRef.current?.abort();
		const controller = new AbortController();
		handoverPollAbortControllerRef.current = controller;
		submissionProgress.begin({
			currentStageLabel: submission ? "正在提交主会话交接请求…" : "正在核对交接进度…",
			stages: [
				{ id: "submit", label: "提交交接请求" },
				{ id: "prepare", label: "准备交接" },
				{
					id: "deliver",
					label: byInitialPrompt ? "准备原题草稿" : isCleanSwitchWithoutPrompt ? "切换主会话" : "接任并确认汇报",
				},
			],
			activeStageId: "submit",
			detailSummary: taskCard.title,
			diagnostics: { workspaceId, taskId: taskCard.id, handoverId: id },
		});
		try {
			const done = await followHandover({
				submission,
				workspaceId,
				taskId: taskCard.id,
				handoverId: id,
				signal: controller.signal,
				onUnconfirmed: () => submissionProgress.update({ currentStageLabel: "正在向所属实例核对交接请求…" }),
				onProgress: (status) => {
					const latest = status.record;
					if (!latest) return;
					setObserved(status);
					const blockers = status.blockingConversationSessions;
					const recovery = latest.automaticRecovery;
					const confirming = recovery?.classification === "waiting_for_machine_evidence";
					const preparing =
						latest.status === "waiting_for_sessions_to_stop" ||
						(confirming && recovery.stage !== "confirming_report_acceptance");
					const original =
						latest.destination?.kind === "new_agent_session" &&
						latest.destination.contextInheritanceMode === "fresh_context_with_initial_prompt";
					let label = original ? "正在启动新主会话并准备草稿…" : "新主会话正在接任并读取交接材料…";
					if (confirming) {
						label =
							recovery.stage === "confirming_report_acceptance"
								? "正在确认交接汇报是否已接受…"
								: recovery.stage === "stopping_blocking_sessions"
									? "正在确认阻塞会话是否已停止…"
									: "正在核对接任条件…";
						if (recovery.nextAttemptAt === null) label = "等待新的核验信息，可在 Sessions 查看详情";
					} else if (preparing) {
						label = !blockers
							? "交接已受理，所属实例未提供阻塞详情。"
							: blockers.length
								? !unconfirmedBlockers(status)?.length
									? "正在中断阻塞会话，确认退出后自动交接…"
									: "等待会话空闲，展开可查看阻塞并强制交接"
								: isCleanSwitchWithoutPrompt
									? "正在切换主会话…"
									: original
										? "正在准备原题交接…"
										: "正在准备交接材料…";
					}
					submissionProgress.advanceStage(preparing ? "prepare" : "deliver", {
						currentStageLabel: label,
						detail: confirming ? recovery.reason : blockers?.map((entry) => entry.description).join(" ") || null,
						diagnostics: { status: latest.status, targetSessionId: latest.targetTaskConversationSessionId },
					});
				},
			});
			if (!done || controller.signal.aborted || requestEpoch.current !== epoch) return;
			submissionProgress.complete({
				currentStageLabel: done.status === "completed" ? "主会话交接已完成" : "新主会话已接任",
			});
			clearSubmissionProgress();
			setOpen(false);
		} catch (cause) {
			if (!controller.signal.aborted && requestEpoch.current === epoch) {
				const message = cause instanceof Error ? cause.message : String(cause);
				setRejected(cause instanceof HandoverRejected);
				setError(message);
				setObserved(null);
				submissionProgress.fail(message, {
					currentStageLabel: cause instanceof HandoverRejected ? "交接请求未受理" : "交接进度需要核对",
					diagnostics: { workspaceId, taskId: taskCard.id, handoverId: id },
				});
			}
		} finally {
			// 写入回执可能先于延时查询返回，释放本次等待残留的计时器和只读请求。
			controller.abort();
			if (handoverPollAbortControllerRef.current === controller) {
				handoverPollAbortControllerRef.current = null;
				setBusy(false);
			}
		}
	}
	async function actOnRecord(action: "cancel" | "retry" | "finish") {
		const epoch = requestEpoch.current;
		setBusy(true);
		setError(null);
		try {
			if (action === "finish") {
				if (!canManageDraftWait) return;
				await cancelTaskMainSessionHandover(workspaceId, taskCard.id, {
					finishInitialPromptWait: true,
					expectedHandoverId: record.handoverId,
				});
			} else if (action === "cancel") await cancelTaskMainSessionHandover(workspaceId, taskCard.id);
			else if (recordByInitialPrompt)
				await retryTaskMainSessionHandover(workspaceId, taskCard.id, record.handoverId);
			else await retryTaskMainSessionHandover(workspaceId, taskCard.id);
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
	function closeForm() {
		handoverPollAbortControllerRef.current?.abort();
		handoverPollAbortControllerRef.current = null;
		activeSubmittedHandoverIdRef.current = null;
		clearSubmissionProgress();
		setBusy(false);
		setOpen(false);
	}
	const primaryActionDisabled =
		submitted ||
		busy ||
		!preview ||
		(!byInitialPrompt && !isCleanSwitchWithoutPrompt && isPreparingNoteImages) ||
		(byInitialPrompt &&
			(!preview.initialPromptPreview || !!selectedTargetCapabilities?.initialPromptUnavailableReason)) ||
		hasEmptyCustomPromptError ||
		(target !== "new_codex_session" && !selectedExistingPeer?.available) ||
		(target === "new_codex_session" && selectedTargetCapabilities?.installationStatus === "not_installed");
	const handlePrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: () => submit(),
		disabled: primaryActionDisabled,
	});
	const floatingFormHost = useNonModalFloatingFormWindowHost();
	useHostedNonModalFloatingFormActionLifecycle({ open: open, begin: openPreview, hostedFormClose });
	if (nativeChat && !record)
		return <p className="text-xs text-text-secondary">原生对话暂不支持交接主会话。可用全新上下文创建协作会话。</p>;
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
						record.blockingSessionInterruptionRequests?.some((item) => item.confirmedStoppedAtMs === null)
							? "已请求中断阻塞会话，正在核对接任条件。"
							: recordByInitialPrompt && record.status === "report_delivery_pending"
								? "正在启动新主会话并准备草稿。"
								: recordByInitialPrompt && record.status === "awaiting_user_message"
									? "新主已接任，自动操作暂停中。未发送时可编辑新主草稿后手动发送。若已发送，请先核对会话，避免重复发送。"
									: handoverStatusLabels[record.status]}
					</p>
					{canManageDraftWait && (
						<>
							<p>
								确认新主已收到消息后，可解除暂停，恢复排队和自动操作。空白会话无法恢复时，可重新交接，原草稿仍留在该会话。
							</p>
							<Button size="sm" variant="ghost" disabled={busy} onClick={() => void actOnRecord("finish")}>
								已确认收到，解除暂停
							</Button>
						</>
					)}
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
					{record.status === "waiting_for_sessions_to_stop" &&
						(!recordByInitialPrompt || canInterruptInitialPrompt) &&
						!hostedFormClose && (
							<InterruptWaitingHandover
								key={record.handoverId}
								workspaceId={workspaceId}
								taskId={taskCard.id}
								createdAt={taskCard.createdAt}
								handoverId={record.handoverId}
							/>
						)}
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
								icon={<AgentBrandIcon agentId={recordTargetAgentId} size={13} />}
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
					{((record.status === "failed" && !recoveryAvailability) ||
						(recordByInitialPrompt &&
							record.status === "awaiting_user_message" &&
							!canManageDraftWait &&
							error)) && (
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={() => {
								setError(null);
								setRecoveryStatusRequestSequence((value) => value + 1);
							}}
						>
							重新检查恢复状态
						</Button>
					)}
				</div>
			)}
			{(!inProgress || canManageDraftWait) && isSupportedHandoverSource && (
				<Button size="sm" variant="ghost" icon={<ArrowRightLeft size={14} />} onClick={openFormWindow}>
					{canManageDraftWait ? "重新交接主会话" : "交接主会话"}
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
						if (busy && !submitted) return;
						closeForm();
						return;
					}
					setOpen(true);
				}}
				contentClassName="max-w-2xl"
			>
				<DialogHeader title={!submitted && showWaitChoice ? "选择交接方式" : "交接主会话"} />
				<DialogBody className="space-y-4 overflow-y-auto">
					{busy && !preview && <p role="status">正在读取交接材料…</p>}
					{!busy && !preview && error && <Button onClick={() => void openPreview()}>重试读取交接材料</Button>}
					{error && (
						<p role="alert" className="break-words text-status-red">
							{error}
						</p>
					)}
					{submitted && (
						<div className="space-y-2 text-sm">
							<p>
								{rejected
									? "请求已被拒绝。请关闭此窗口后重新打开交接表单。"
									: error
										? "此表单不会再次提交。要发起新交接，请先关闭此窗口。"
										: "本表单已提交。关闭窗口不会取消后台交接。"}
							</p>
							{error && !byInitialPrompt && (
								<>
									{notes && (
										<textarea
											readOnly
											aria-label="补充交接说明"
											className="min-h-24 w-full rounded-md border border-border bg-surface-2 p-2 text-sm"
											value={notes}
										/>
									)}
									{planPaths && <pre className="whitespace-pre-wrap">{planPaths}</pre>}
									{customPromptEdited && <pre className="whitespace-pre-wrap">{customPromptText}</pre>}
								</>
							)}
							{observed?.blockingConversationSessions?.map((entry) => (
								<p key={entry.taskConversationSessionId}>
									{entry.taskConversationSessionId === observed.record?.sourceTaskConversationSessionId
										? "原主会话"
										: "所选接任会话"}
									（{entry.taskConversationSessionId}）{entry.description}
								</p>
							))}
							{observed?.record?.status === "waiting_for_sessions_to_stop" &&
							unconfirmedBlockers(observed)?.length ? (
								<InterruptWaitingHandover
									workspaceId={workspaceId}
									taskId={taskCard.id}
									createdAt={taskCard.createdAt}
									handoverId={observed.record.handoverId}
								/>
							) : null}
							{observed?.record?.automaticRecovery?.reason && <p>{observed.record.automaticRecovery.reason}</p>}
						</div>
					)}
					{preview &&
						!submitted &&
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
								{canForce ? (
									<p>强制交接会中断上述阻塞会话，确认退出后再切主。历史与文件保留，未完成的操作可能中断。</p>
								) : (
									<p>此设备未获得强制交接能力，请核对所属实例版本及视同本人权限。</p>
								)}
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
										<span className="inline-flex items-center gap-1.5">
											<span>目标 Agent</span>
											<AgentBrandIcon agentId={targetAgentId} size={13} />
										</span>
										<select
											aria-label="目标 Agent"
											className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-text-primary"
											value={targetAgentId}
											onChange={(event) => {
												setTargetAgentId(event.target.value as TaskMainSessionHandoverAgentId);
												if (!byInitialPrompt)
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
												{preview.initialPromptPreview && preview.targetAgentCapabilities && (
													<option
														value="fresh_context_with_initial_prompt"
														disabled={!!selectedTargetCapabilities?.initialPromptUnavailableReason}
													>
														全新上下文＋预填原题（Initial Prompt）
													</option>
												)}
												<option
													value="fork_complete_native_conversation"
													disabled={!forkAvailability?.available}
												>
													完整复刻原对话
												</option>
											</select>
											<p className="text-text-secondary">
												{byInitialPrompt
													? "新主会话将从空白开始。卡片原题和附件引用会填入消息草稿，请核对后手动发送。关闭网页不会自动发送，原主历史仍可查看。"
													: contextInheritanceMode === "fork_complete_native_conversation"
														? "继承完整的已持久化对话，包括偏题内容；原会话仍可继续使用。"
														: "新会话读取需求、计划与现状，便于重新聚焦；原会话保留为辅线。"}
											</p>
											{selectedTargetCapabilities?.initialPromptUnavailableReason && (
												<p>{selectedTargetCapabilities.initialPromptUnavailableReason}</p>
											)}
											{!byInitialPrompt && forkAvailability?.unavailableReason && (
												<p>{forkAvailability.unavailableReason}</p>
											)}
										</label>
									)}
								{byInitialPrompt && preview.initialPromptPreview ? (
									<div className="space-y-3 break-words text-sm">
										<p className="font-medium text-text-primary">Initial Prompt</p>
										<pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-2 p-3 text-xs">
											{preview.material.taskPrompt}
										</pre>
										<p>附件 · {preview.initialPromptPreview.imageNames.join("、") || "无"}</p>
										<label className="flex items-center gap-2">
											<input
												type="checkbox"
												checked={initialPromptPlan}
												onChange={(event) => setInitialPromptPlan(event.target.checked)}
											/>
											本次以 Plan Mode 开始
											{targetAgentId === "codex" && initialPromptPlan
												? "（草稿会以 /plan 开头，发送时生效）"
												: null}
										</label>
										<p>
											{selectedTargetCapabilities?.label ?? targetAgentId} 权限 ·{" "}
											{targetAgentId === "droid" && initialPromptPlan
												? "Spec 规划模式（本次覆盖权限档位）"
												: selectedTargetCapabilities?.initialPromptPermissionMode ===
														"bypass_all_permission_prompts"
													? "跳过权限询问"
													: selectedTargetCapabilities?.initialPromptPermissionMode ===
															"auto_approve_file_edits_only"
														? "仅自动批准文件编辑"
														: "逐次询问"}
										</p>
										<p>沿用工作区 · {preview.material.workspacePath}</p>
										<p>HEAD · {preview.material.workspaceHeadCommit || "未知"}</p>
										<pre className="max-h-32 overflow-auto whitespace-pre-wrap text-xs">
											{preview.material.workspaceGitStatus === null
												? "工作区改动未知"
												: preview.material.workspaceGitStatus || "无未提交改动"}
										</pre>
										<p className="rounded-md border border-border bg-surface-2 p-3">
											保留现有文件和提交。不会附带旧对话、报告和结论，即使工作区干净，也可能重复执行已完成的操作，包括外部请求或发布。历史指令不授予新的提交、发布或部署权限。
										</p>
									</div>
								) : isCleanSwitchWithoutPrompt ? (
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
										<div className="block space-y-1 text-sm">
											<label htmlFor={notesInputId}>补充交接说明（可选）</label>
											<TaskPromptComposer
												markdown
												id={notesInputId}
												aria-label="补充交接说明"
												workspaceId={workspaceId}
												value={notes}
												onImagePreparationPendingChange={setIsPreparingNoteImages}
												onValueChange={setNotes}
											/>
										</div>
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
													<div className="block space-y-1">
														<span>交接提示词正文</span>
														<PromptMarkdownField
															aria-label="交接提示词正文"
															className="min-h-32 w-full rounded-md border border-border bg-surface-2 p-2 font-mono text-xs text-text-primary"
															value={displayedPromptBody}
															onValueChange={(value) => {
																setCustomPromptEdited(true);
																setCustomPromptText(value);
															}}
														/>
													</div>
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
					{submitted ? (
						<>
							<Button variant="ghost" onClick={closeForm}>
								关闭
							</Button>
							{error && !rejected && (
								<Button disabled={busy} onClick={() => void monitor()}>
									重新查询进度
								</Button>
							)}
						</>
					) : (
						<>
							<Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
								{showWaitChoice ? "暂不交接" : "取消"}
							</Button>
							<Button
								{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
								disabled={primaryActionDisabled}
								autoFocus={showWaitChoice}
								onClick={() => void submit()}
							>
								{byInitialPrompt
									? showWaitChoice
										? "等待空闲后交接并预填原题"
										: targetIsBusy
											? "选择等待或中断"
											: "交接并预填原题"
									: showWaitChoice
										? "等待两者都停下后自动交接"
										: "确认交接"}
							</Button>
							{showWaitChoice && canForce && (
								<Button
									variant="danger"
									disabled={primaryActionDisabled}
									onClick={() => void submit("interrupt_blocking_sessions")}
								>
									{byInitialPrompt ? "中断后交接并预填原题" : "中断并强制交接"}
								</Button>
							)}
						</>
					)}
				</DialogFooter>
			</NonModalFormDialog>
		</div>
	);
}
