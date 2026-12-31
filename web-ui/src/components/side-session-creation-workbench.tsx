import { getRuntimeLaunchSupportedAgentCatalog } from "@runtime-agent-catalog";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { resolveTaskConversationSessionMainContextForkSelection } from "@runtime-session-activity";
import { useEffect, useId, useRef, useState } from "react";
import {
	CreationWorkbenchContextControl,
	CreationWorkbenchStartupSettings,
} from "@/components/creation-workbench-startup-settings";
import { ExternalSessionForm } from "@/components/external-sessions";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { NonModalFloatingFormWindow } from "@/components/non-modal-floating-form-window";
import {
	TaskEditorHiddenSettingsManager,
	TaskEditorSettingGroup,
	TaskEditorSettingPresentationProvider,
} from "@/components/task-editor-setting-groups";
import { TaskNameInputWithAiSuggestions } from "@/components/task-name-input-with-ai-suggestions";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { useFormPrimaryActionSubmitKeyboardShortcut } from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import {
	getDefaultClaudeExecutionDevice,
	lookupTaskConversationSessionCreation,
	previewTaskConversationSessionCreation,
	submitOrRecoverTaskConversationSessionCreation,
} from "@/runtime/task-conversation-session-creation-query";

import type { RuntimeCreationResolvedSettings, RuntimeTaskConversationSessionCreateRequest } from "@/runtime/types";
import {
	useHaveUserInterfacePreferencesLoadedFromServer,
	useSideSessionStartInPlanModePreference,
} from "@/runtime/use-user-interface-preferences-shared-across-browser-origins";
import {
	haveUserInterfacePreferencesLoadedFromServer,
	readEffectiveUserInterfacePreferenceValue,
} from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";
import {
	closeSideSessionCreationWorkbench,
	createSideSessionCreationDraft,
	persistSideSessionCreationDraft,
	readActiveSideSessionCreationDraft,
	type SideSessionCreationWorkbenchDraft,
	type SideSessionCreationWorkbenchTarget,
	updatePersistedSideSessionCreationDraftRequest,
	useSideSessionCreationWorkbenchTarget,
} from "@/state/side-session-creation-workbench-store";
import { resolveAgentTerminalGeometryForTaskSessionSpawn } from "@/terminal/agent-terminal-geometry-for-task-session-spawn";

const BY_THE_WAY_CREATION_AGENT_IDS = ["claude", "codex"] as const;
const SIDE_SESSION_CREATION_PENDING_STATUSES = new Set(["reserved", "launch_requested", "awaiting_startup_evidence"]);
const SIDE_SESSION_CREATION_POLL_INTERVAL_MS = 400;
const SIDE_SESSION_CREATION_MAX_POLLS = 45;
const SIDE_SESSION_LAUNCH_STAGE = "启动 Agent 会话并核验证据";
const SIDE_SESSION_LIST_SYNC_TIMEOUT_MS = 5000;
type SideSessionCreationRole = "task_collaborator" | "by_the_way";

function describePendingSideSessionCreationStatus(status: string): string {
	switch (status) {
		case "reserved":
			return "正在排队启动会话…";
		case "launch_requested":
			return "正在启动会话进程…";
		case "awaiting_startup_evidence":
			return "正在核验会话启动证据…";
		default:
			return "正在启动会话…";
	}
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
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
type SideSessionDraftImages = NonNullable<RuntimeTaskConversationSessionCreateRequest["images"]>;

function mergeSideSessionDraftImages(
	current: RuntimeTaskConversationSessionCreateRequest["images"],
	incoming: RuntimeTaskConversationSessionCreateRequest["images"],
): SideSessionDraftImages {
	const merged = [...(current ?? [])];
	const seen = new Set(merged.map((image) => image.id));
	for (const image of incoming ?? []) {
		if (seen.has(image.id)) continue;
		merged.push(image);
		seen.add(image.id);
	}
	return merged;
}

interface LiveSideSessionDraftImageTarget {
	matches(draftId: string, sessionRole: SideSessionCreationRole): boolean;
	currentImages(): RuntimeTaskConversationSessionCreateRequest["images"];
	applyImages(images: SideSessionDraftImages): void;
}

// 后到的图片只交给仍显示同一草稿的窗口，不能覆盖其他任务或角色的正文。
const liveSideSessionDraftImageTargets = new Set<LiveSideSessionDraftImageTarget>();

function isByTheWayCreationAgent(agentId: string): boolean {
	return (BY_THE_WAY_CREATION_AGENT_IDS as readonly string[]).includes(agentId);
}

function sideSessionPlanPreferenceField(role: "task_collaborator" | "by_the_way") {
	return role === "task_collaborator" ? "newPeerSessionStartInPlanMode" : "newByTheWaySessionStartInPlanMode";
}

const startupSettingLabels = [
	{ key: "agent", label: "Agent" },
	{ key: "model", label: "模型与参数" },
	{ key: "plan_mode", label: "Plan Mode" },
	{ key: "permissions", label: "Agent 权限" },
	{ key: "session_initialization", label: "会话上下文" },
];

export function SideSessionCreationWorkbench() {
	const target = useSideSessionCreationWorkbenchTarget();
	return target ? (
		<HostedSideSessionCreationWorkbench
			key={JSON.stringify([target.workspaceId, target.task.id, target.task.createdAt])}
			target={target}
			onClose={closeSideSessionCreationWorkbench}
		/>
	) : null;
}

function SideSessionCreationWorkbenchForm({
	target: boundTarget,
	onClose,
}: {
	target: SideSessionCreationWorkbenchTarget;
	onClose: () => void;
}) {
	const liveTarget = useSideSessionCreationWorkbenchTarget();
	const liveTargetRef = useRef(liveTarget);
	liveTargetRef.current = liveTarget;
	const liveSessionWaitersRef = useRef<Set<() => void>>(new Set());
	useEffect(() => {
		for (const notify of liveSessionWaitersRef.current) {
			notify();
		}
	}, [liveTarget]);
	const latestBoundTarget = useRef(boundTarget);
	if (
		liveTarget?.workspaceId === boundTarget.workspaceId &&
		liveTarget.task.id === boundTarget.task.id &&
		liveTarget.task.createdAt === boundTarget.task.createdAt
	)
		latestBoundTarget.current = {
			...boundTarget,
			projectName: liveTarget.projectName ?? boundTarget.projectName,
			agentId: liveTarget.agentId,
			mainSessionSummary: liveTarget.mainSessionSummary,
			taskSessions: liveTarget.taskSessions,
		};
	const target = latestBoundTarget.current;
	const sessionFieldIdPrefix = useId();
	const [role, setRole] = useState<"task_collaborator" | "by_the_way">("task_collaborator");
	const [planPreference, setPlanPreference] = useSideSessionStartInPlanModePreference(role);
	const preferencesLoaded = useHaveUserInterfacePreferencesLoadedFromServer();
	const draftsAwaitingPlanPreferenceHydration = useRef(new Set<string>());
	const planEditedDraftIds = useRef(new Set<string>());
	const rememberNewDraftUntilPlanPreferenceHydrates = (draft: SideSessionCreationWorkbenchDraft) => {
		if (!haveUserInterfacePreferencesLoadedFromServer())
			draftsAwaitingPlanPreferenceHydration.current.add(draft.draftId);
		return draft;
	};
	const [initialDraftRecovery] = useState(() => {
		try {
			const saved = readActiveSideSessionCreationDraft(target, "task_collaborator");
			return {
				draft:
					saved ??
					rememberNewDraftUntilPlanPreferenceHydrates(
						createSideSessionCreationDraft(target, "task_collaborator", planPreference),
					),
				error: null,
			};
		} catch (cause) {
			return {
				draft: rememberNewDraftUntilPlanPreferenceHydrates(
					createSideSessionCreationDraft(target, "task_collaborator", planPreference),
				),
				error: String(cause),
			};
		}
	});
	const [draft, setDraft] = useState<SideSessionCreationWorkbenchDraft>(initialDraftRecovery.draft);
	const [error, setError] = useState<string | null>(initialDraftRecovery.error);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [isPreparingImages, setIsPreparingImages] = useState(false);
	const [preview, setPreview] = useState<RuntimeCreationResolvedSettings | null>(null);
	const submissionProgress = useFloatingFormSubmissionProgress();
	const submissionInFlight = useRef(false);
	const activeSubmissionAbortControllerRef = useRef<AbortController | null>(null);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			activeSubmissionAbortControllerRef.current?.abort();
			activeSubmissionAbortControllerRef.current = null;
		};
	}, []);
	const previewGeneration = useRef(0);
	const latestDraft = useRef(draft);
	latestDraft.current = draft;
	const request = draft.request;
	const defaultAgentId = role === "by_the_way" && !isByTheWayCreationAgent(target.agentId) ? "codex" : target.agentId;
	const agentId = draft.agentIdExplicitlySelected === false ? defaultAgentId : (request.agentId ?? defaultAgentId);
	const effectiveTerminalAgentModelOverrideSettings =
		request.terminalAgentModelOverrideSettings?.agentId === agentId
			? request.terminalAgentModelOverrideSettings
			: undefined;
	const effectiveRequestedAgentSessionTransport =
		agentId === "omp" ? request.requestedAgentSessionTransport : undefined;
	const forkSelection = resolveTaskConversationSessionMainContextForkSelection({
		workspaceTaskId: target.task.id,
		launchAgentId: agentId,
		sessionRole: role,
		mainSessionSummary: target.mainSessionSummary,
		mainSessionWorkingDirectoryPath: target.mainSessionSummary.workspacePath,
		existingTaskConversationSessionSummaries: Object.values(target.taskSessions),
	});
	const mainSourceAgentId =
		target.mainSessionSummary.agentNativeConversationSessionIdentity?.sourceAgentId ??
		target.mainSessionSummary.agentId;
	const extractedContextUnavailableReason =
		!mainSourceAgentId || !["claude", "codex", "antigravity", "kimi", "omp"].includes(mainSourceAgentId)
			? "当前主会话 Agent 暂不支持提取关键上下文。"
			: !target.mainSessionSummary.agentNativeConversationSessionIdentity?.transcriptPath
				? "主会话尚未落盘可读转录，暂不可提取关键上下文。"
				: null;
	const canExtractFromMain = extractedContextUnavailableReason === null;
	// 保留复刻被拒的具体原因。可提取时，去掉旧提示中只建议全新上下文的结尾。
	const forkRejectionReason = canExtractFromMain
		? (forkSelection.forkRejectionReason?.replace(/，请(?:使用全新上下文|从全新上下文开始)。$/, "。") ?? null)
		: forkSelection.forkRejectionReason;
	const effectiveContextSource: "fresh" | "current_main" | "extracted_from_main" =
		request.contextSource === "fresh"
			? "fresh"
			: request.contextSource === "extracted_from_main"
				? canExtractFromMain
					? "extracted_from_main"
					: "fresh"
				: forkSelection.forkRejectionReason
					? canExtractFromMain
						? "extracted_from_main"
						: "fresh"
					: "current_main";
	const effectiveContextSourceTaskConversationSessionId =
		effectiveContextSource === "current_main" || effectiveContextSource === "extracted_from_main"
			? target.mainSessionSummary.taskId
			: undefined;
	const agents = target.agents?.filter((agent) => role !== "by_the_way" || isByTheWayCreationAgent(agent.id));
	const installed = agents?.find((agent) => agent.id === agentId)?.installed !== false;
	const canUseAgent =
		getRuntimeLaunchSupportedAgentCatalog().some((agent) => agent.id === agentId) &&
		installed &&
		(role !== "by_the_way" || isByTheWayCreationAgent(agentId));
	const persist = (next: SideSessionCreationWorkbenchDraft) => {
		latestDraft.current = next;
		setDraft(next);
		persistSideSessionCreationDraft(target, next, next.request.sessionRole);
	};
	const persistDraftRef = useRef(persist);
	persistDraftRef.current = persist;
	useEffect(() => {
		const imageTarget: LiveSideSessionDraftImageTarget = {
			matches(draftId, sessionRole) {
				const current = latestDraft.current;
				return current.draftId === draftId && current.request.sessionRole === sessionRole;
			},
			currentImages() {
				return latestDraft.current.request.images;
			},
			applyImages(images) {
				const current = latestDraft.current;
				if (current.pendingSubmission) return;
				persistDraftRef.current({ ...current, request: { ...current.request, images } });
			},
		};
		liveSideSessionDraftImageTargets.add(imageTarget);
		return () => {
			liveSideSessionDraftImageTargets.delete(imageTarget);
		};
	}, []);
	const update = (patch: Partial<RuntimeTaskConversationSessionCreateRequest>) => {
		if (isSubmitting || latestDraft.current.pendingSubmission) return;
		try {
			previewGeneration.current += 1;
			persist({ ...latestDraft.current, request: { ...latestDraft.current.request, ...patch } });
			setError(null);
			setPreview(null);
		} catch (cause) {
			setError(String(cause));
		}
	};
	const waitForSessionToAppearInLiveTarget = (
		sessionId: string,
		signal: AbortSignal,
	): Promise<"arrived" | "left_task" | "aborted" | "timed_out"> => {
		const isStillViewingSameTask = () => {
			const current = liveTargetRef.current;
			return (
				current !== null &&
				!current.hostTaskSessionsPanelDeparted &&
				current.workspaceId === boundTarget.workspaceId &&
				current.task.id === boundTarget.task.id &&
				current.task.createdAt === boundTarget.task.createdAt
			);
		};
		if (signal.aborted) {
			return Promise.resolve("aborted");
		}
		if (!isStillViewingSameTask()) {
			return Promise.resolve("left_task");
		}
		if (liveTargetRef.current?.taskSessions[sessionId]) {
			return Promise.resolve("arrived");
		}
		return new Promise<"arrived" | "left_task" | "aborted" | "timed_out">((resolve) => {
			let settled = false;
			const finish = (outcome: "arrived" | "left_task" | "aborted" | "timed_out") => {
				if (settled) return;
				settled = true;
				liveSessionWaitersRef.current.delete(check);
				signal.removeEventListener("abort", onAbort);
				window.clearTimeout(timer);
				resolve(outcome);
			};
			const onAbort = () => finish("aborted");
			const check = () => {
				if (signal.aborted) {
					finish("aborted");
					return;
				}
				if (!isStillViewingSameTask()) {
					finish("left_task");
					return;
				}
				if (liveTargetRef.current?.taskSessions[sessionId]) {
					finish("arrived");
				}
			};
			const timer = window.setTimeout(() => finish("timed_out"), SIDE_SESSION_LIST_SYNC_TIMEOUT_MS);
			signal.addEventListener("abort", onAbort, { once: true });
			liveSessionWaitersRef.current.add(check);
			check();
		});
	};
	const submit = async (frozenDraft = draft) => {
		if (
			submissionInFlight.current ||
			isPreparingImages ||
			!canUseAgent ||
			remote ||
			(appliesDefault && claudeRemote === undefined)
		)
			return;
		submissionInFlight.current = true;
		const abortController = new AbortController();
		activeSubmissionAbortControllerRef.current = abortController;
		setIsSubmitting(true);
		setError(null);
		const sessionRoleLabel = frozenDraft.request.sessionRole === "by_the_way" ? "By the way" : "Peer";
		const contextSource = frozenDraft.pendingSubmission?.contextSource ?? effectiveContextSource;
		const sourceId = frozenDraft.pendingSubmission?.contextSourceTaskConversationSessionId;
		const source =
			sourceId && sourceId !== target.mainSessionSummary.taskId
				? target.taskSessions[sourceId]
				: target.mainSessionSummary;
		submissionProgress.begin({
			currentStageLabel: "正在登记会话创建请求…",
			stages: [
				{ id: "register", label: "核验并登记会话创建请求" },
				{ id: "launch", label: SIDE_SESSION_LAUNCH_STAGE },
				{ id: "sync_session", label: "同步会话列表并切换" },
			],
			activeStageId: "register",
			detailSummary: `${sessionRoleLabel} · ${target.task.title} (${target.task.id})`,
			diagnostics: {
				workspaceId: target.workspaceId,
				taskId: target.task.id,
				sessionRole: frozenDraft.request.sessionRole,
				agentId: frozenDraft.pendingSubmission?.agentId ?? agentId,
				contextSource,
				sourceAgentId:
					contextSource === "fresh"
						? undefined
						: (source?.agentNativeConversationSessionIdentity?.sourceAgentId ?? source?.agentId),
			},
		});
		let waitingForLaunch = false;
		try {
			const geometry = resolveAgentTerminalGeometryForTaskSessionSpawn(target.task.id);
			const frozen = frozenDraft.pendingSubmission ?? {
				...frozenDraft.request,
				agentId,
				terminalAgentModelOverrideSettings: effectiveTerminalAgentModelOverrideSettings,
				requestedAgentSessionTransport: effectiveRequestedAgentSessionTransport,
				contextSource: effectiveContextSource,
				contextSourceTaskConversationSessionId: effectiveContextSourceTaskConversationSessionId,
				cols: geometry.cols,
				rows: geometry.rows,
			};
			// 请求发出前写盘；响应丢失和重启先核验原请求，不能换目标、设置或首条消息。
			if (!frozenDraft.pendingSubmission) {
				const pending = { ...frozenDraft, pendingSubmission: frozen };
				persistSideSessionCreationDraft(target, pending, frozen.sessionRole);
				latestDraft.current = pending;
				setDraft(pending);
			}
			let result = await submitOrRecoverTaskConversationSessionCreation(target.workspaceId, frozen);
			if (abortController.signal.aborted || !mounted.current) return;
			let creation = result.creation;
			if (!result.ok && !creation) persist({ ...frozenDraft, pendingSubmission: undefined });
			for (let poll = 0; creation; poll += 1) {
				waitingForLaunch = SIDE_SESSION_CREATION_PENDING_STATUSES.has(creation.status);
				submissionProgress.advanceStage("launch", {
					currentStageLabel: waitingForLaunch
						? describePendingSideSessionCreationStatus(creation.status)
						: SIDE_SESSION_LAUNCH_STAGE,
					detail: creation.notice,
					diagnostics: {
						requestId: creation.requestId,
						sessionId: creation.taskConversationSessionId,
						status: creation.status,
						notice: creation.notice,
						pollAttempt: poll,
					},
				});
				if (!waitingForLaunch) break;
				if (poll >= SIDE_SESSION_CREATION_MAX_POLLS) throw new Error("等待会话启动结果超时，请稍后核验原提交。");
				const waited = await abortableDelay(SIDE_SESSION_CREATION_POLL_INTERVAL_MS, abortController.signal);
				if (!waited || !mounted.current) return;
				const latest = await lookupTaskConversationSessionCreation(target.workspaceId, frozen);
				if (abortController.signal.aborted || !mounted.current) return;
				if (!latest?.creation) throw new Error(latest?.error ?? "暂未查到创建记录，请稍后核验原提交。");
				result = latest;
				creation = latest.creation;
			}
			// 确定失败或明确未启动的禁止结果要换新草稿，否则同一幂等请求会占住入口。
			// 尚未启动或启动结果未知则保留原提交，不能当成成功关掉窗口。
			if (creation?.status === "failed" || creation?.status === "execution_prohibited") {
				const replacement = createSideSessionCreationDraft(target, frozen.sessionRole, frozen.startInPlanMode);
				persist({
					...replacement,
					agentIdExplicitlySelected: frozenDraft.agentIdExplicitlySelected,
					request: { ...frozenDraft.request, idempotencyKey: replacement.draftId },
				});
			}
			if (!creation || creation.status !== "started")
				throw new Error(result.error ?? creation?.notice ?? "创建未完成，原输入和提交身份已保留。");
			persistSideSessionCreationDraft(target, null, frozen.sessionRole, frozenDraft.draftId);
			submissionProgress.advanceStage("sync_session", {
				currentStageLabel: "正在同步会话列表并切换…",
				diagnostics: {
					requestId: creation.requestId,
					sessionId: creation.taskConversationSessionId,
					status: creation.status,
				},
			});
			const syncOutcome = await waitForSessionToAppearInLiveTarget(
				creation.taskConversationSessionId,
				abortController.signal,
			);
			if (syncOutcome === "aborted" || abortController.signal.aborted || !mounted.current) return;
			if (syncOutcome === "timed_out") {
				const replacement = createSideSessionCreationDraft(target, frozen.sessionRole, frozen.startInPlanMode);
				latestDraft.current = replacement;
				setDraft(replacement);
				const timeoutMessage = `会话 ${creation.taskConversationSessionId} 已启动，但尚未同步到当前会话列表，请勿重复提交；可关闭窗口并刷新 Sessions 面板查看。`;
				setError(timeoutMessage);
				submissionProgress.fail(timeoutMessage, {
					stageId: "sync_session",
					progressPercent: null,
					currentStageLabel: "会话已启动（等待列表同步超时）",
					diagnostics: {
						requestId: creation.requestId,
						sessionId: creation.taskConversationSessionId,
						status: creation.status,
					},
				});
				return;
			}
			submissionProgress.complete({ currentStageLabel: "会话已创建并就绪" });
			submissionProgress.clear();
			if (syncOutcome === "arrived") {
				target.onCreated?.(creation.taskConversationSessionId);
			}
			onClose();
		} catch (cause) {
			if (mounted.current && !abortController.signal.aborted) {
				const message = cause instanceof Error ? cause.message : String(cause);
				setError(message);
				if (waitingForLaunch) {
					submissionProgress.advanceStage("launch", {
						currentStageLabel: SIDE_SESSION_LAUNCH_STAGE,
						detail: message,
						diagnostics: { notice: null },
					});
				}
				submissionProgress.fail(message, {
					progressPercent: null,
					currentStageLabel: latestDraft.current.pendingSubmission ? "会话创建结果待核验" : "会话创建失败",
				});
			}
		} finally {
			if (activeSubmissionAbortControllerRef.current === abortController) {
				activeSubmissionAbortControllerRef.current = null;
			}
			submissionInFlight.current = false;
			if (mounted.current) setIsSubmitting(false);
		}
	};
	useEffect(() => {
		if (draft.pendingSubmission) void submit(draft);
	}, []);
	useEffect(() => {
		if (!preferencesLoaded) return;
		const pendingDraftIds = [...draftsAwaitingPlanPreferenceHydration.current];
		for (const draftId of pendingDraftIds) {
			draftsAwaitingPlanPreferenceHydration.current.delete(draftId);
			if (planEditedDraftIds.current.has(draftId)) continue;
			const current = latestDraft.current;
			if (current.draftId === draftId) {
				if (current.pendingSubmission) continue;
				const preferred =
					readEffectiveUserInterfacePreferenceValue(sideSessionPlanPreferenceField(current.request.sessionRole)) ??
					false;
				if (current.request.startInPlanMode !== preferred)
					persist({ ...current, request: { ...current.request, startInPlanMode: preferred } });
				continue;
			}
			for (const pendingRole of ["task_collaborator", "by_the_way"] as const) {
				const saved = readActiveSideSessionCreationDraft(target, pendingRole);
				if (!saved || saved.draftId !== draftId || saved.pendingSubmission) continue;
				const preferred =
					readEffectiveUserInterfacePreferenceValue(sideSessionPlanPreferenceField(pendingRole)) ?? false;
				if (saved.request.startInPlanMode === preferred) break;
				persistSideSessionCreationDraft(
					target,
					{ ...saved, request: { ...saved.request, startInPlanMode: preferred } },
					pendingRole,
				);
				break;
			}
		}
	}, [planPreference, preferencesLoaded, role, target]);
	const localOwner = !looksLikePeerKanbanInstanceQualifiedWorkspaceId(target.workspaceId);
	const [explicitDevice, setExplicitDevice] = useState<boolean | undefined>();
	const [claudeRemote, setClaudeRemote] = useState<boolean | undefined>();
	const appliesDefault =
		localOwner && agentId === "claude" && !draft.pendingSubmission && explicitDevice === undefined;
	const remote = explicitDevice ?? (appliesDefault && claudeRemote === true);
	useEffect(() => {
		if (!appliesDefault) return;
		let active = true;
		const resolveDevice = async () => {
			try {
				const device = await getDefaultClaudeExecutionDevice(target.workspaceId, target.task.id);
				if (active) setClaudeRemote(Boolean(device));
			} catch {
				if (active) setError("无法查询默认 Claude 设备，请显式选择执行设备。");
			}
		};
		void resolveDevice();
		return () => {
			active = false;
		};
	}, [appliesDefault, target.workspaceId, target.task.id]);
	const handleKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: () => submit(),
		disabled: isSubmitting || isPreparingImages || !canUseAgent,
	});
	const selectRole = (nextRole: typeof role) => {
		if (isSubmitting) return;
		try {
			previewGeneration.current += 1;
			persistSideSessionCreationDraft(target, draft, role);
			setRole(nextRole);
			// 新类型的偏好由该类型的 hook 读取；草稿已存在时始终保留它自己的值。
			const nextPlanPreference =
				readEffectiveUserInterfacePreferenceValue(sideSessionPlanPreferenceField(nextRole)) ?? false;
			const savedNextDraft = readActiveSideSessionCreationDraft(target, nextRole);
			const nextDraft =
				savedNextDraft ??
				rememberNewDraftUntilPlanPreferenceHydrates(
					createSideSessionCreationDraft(target, nextRole, nextPlanPreference),
				);
			setDraft(nextDraft);
			submissionProgress.clear();
			setError(null);
			setPreview(null);
		} catch (cause) {
			setError(String(cause));
		}
	};
	return (
		<NonModalFloatingFormWindow
			open
			collapseControlLabel="会话创建"
			ownershipLabel={`${target.projectName ?? target.workspaceId} / ${target.task.title} · ${target.task.id}`}
			submissionProgress={submissionProgress.progress}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			onClickCapture={undefined}
			onKeyDownCapture={undefined}
			title={role === "task_collaborator" ? "新建 Peer 会话" : "新建 By the way 会话"}
			onKeyDown={remote ? undefined : handleKeyDown}
		>
			<TaskEditorSettingPresentationProvider temporarilyRevealedKeys={new Set()}>
				<DialogBody>
					<p className="mb-3 break-words text-xs text-text-secondary">
						宿主：{target.task.title} · {target.task.id}
						<br />
						工作目录：{target.mainSessionSummary.workspacePath}
					</p>
					<label
						htmlFor={`${sessionFieldIdPrefix}-creation-workbench-session-role`}
						className="mb-1 block text-xs text-text-secondary"
					>
						创建类型
					</label>
					<NativeSelect
						id={`${sessionFieldIdPrefix}-creation-workbench-session-role`}
						value={role}
						disabled={isSubmitting}
						onChange={(event) => selectRole(event.currentTarget.value as typeof role)}
					>
						<option value="task_collaborator">Peer 协作会话</option>
						<option value="by_the_way">By the way</option>
					</NativeSelect>
					{localOwner && (
						<label className="my-2 block text-xs">
							<input
								type="checkbox"
								disabled={isSubmitting || Boolean(draft.pendingSubmission)}
								checked={remote}
								onChange={(event) => setExplicitDevice(event.currentTarget.checked)}
							/>{" "}
							在其他设备上使用 Claude
						</label>
					)}
					{appliesDefault && claudeRemote === undefined && (
						<Button size="sm" onClick={() => setExplicitDevice(false)}>
							明确使用本机
						</Button>
					)}
					{remote && (
						<ExternalSessionForm
							key={role}
							workspaceId={target.workspaceId}
							taskId={target.task.id}
							incarnation={target.task.createdAt}
							sessionRole={role}
							initial={request}
							onDraft={update}
							onCreated={() => {
								persistSideSessionCreationDraft(target, null, role, draft.draftId);
								onClose();
							}}
						/>
					)}
					<fieldset
						hidden={remote}
						disabled={remote || isSubmitting || Boolean(draft.pendingSubmission)}
						className="mt-4 min-w-0 space-y-5"
					>
						{/* 名称与正文各自挂在带前缀的 draftId 上，切换角色时分别卸载。 */}
						<TaskNameInputWithAiSuggestions
							key={`side-session-name:${draft.draftId}`}
							namingTarget="conversation_session"
							taskName={request.conversationSessionName ?? ""}
							onTaskNameChange={(conversationSessionName) => update({ conversationSessionName })}
							taskDescription={request.initialMessage}
						/>
						<div className="space-y-1">
							<TaskPromptComposer
								markdown
								disabled={isSubmitting || Boolean(draft.pendingSubmission)}
								key={`side-session-prompt:${draft.draftId}`}
								id={`${sessionFieldIdPrefix}-creation-workbench-side-session-prompt`}
								workspaceId={target.workspaceId}
								targetAgentId={agentId}
								minimumTextareaHeight={112}
								placeholder="首条消息可留空，创建后再输入…"
								value={request.initialMessage}
								onValueChange={(initialMessage) => update({ initialMessage })}
								images={request.images ?? []}
								onImagesChange={(value) => {
									// 发起读取的表单卸载后，内存里的 latestDraft 仍是关闭前正文。只能把后到的图片并入当前草稿。
									const ownerDraftId = draft.draftId;
									const ownerRole = role;
									const thisInstanceStillShowsDraft =
										mounted.current &&
										latestDraft.current.draftId === ownerDraftId &&
										latestDraft.current.request.sessionRole === ownerRole;
									if (thisInstanceStillShowsDraft) {
										update({ images: value });
										return;
									}
									const liveTarget = [...liveSideSessionDraftImageTargets].find((candidate) =>
										candidate.matches(ownerDraftId, ownerRole),
									);
									const liveShowsDraft = liveTarget?.matches(ownerDraftId, ownerRole) ?? false;
									const baseImages = liveShowsDraft
										? liveTarget?.currentImages()
										: readActiveSideSessionCreationDraft(target, ownerRole)?.request.images;
									const images = mergeSideSessionDraftImages(baseImages, value);
									updatePersistedSideSessionCreationDraftRequest(target, ownerRole, ownerDraftId, { images });
									if (liveShowsDraft) liveTarget?.applyImages(images);
								}}
								onImagePreparationPendingChange={setIsPreparingImages}
							/>
							{effectiveContextSource === "extracted_from_main" && (
								<p className="text-xs text-text-secondary">
									主会话上下文将单独保存为只读文件，供 Agent 读取。首条消息不会附加上下文正文。
									{!request.initialMessage.trim() &&
										!request.images?.length &&
										"留空时，部分 Agent 也可能主动读取。"}
								</p>
							)}
						</div>
						<CreationWorkbenchStartupSettings
							active
							workspaceId={target.workspaceId}
							agentId={agentId}
							defaultAgentId={defaultAgentId}
							agents={agents}
							selectableAgentIds={role === "by_the_way" ? BY_THE_WAY_CREATION_AGENT_IDS : undefined}
							onAgentIdChange={(nextAgentId) => {
								if (isSubmitting || latestDraft.current.pendingSubmission) return;
								try {
									previewGeneration.current += 1;
									persist({
										...latestDraft.current,
										agentIdExplicitlySelected: nextAgentId !== undefined,
										request: {
											...latestDraft.current.request,
											agentId: nextAgentId ?? defaultAgentId,
											terminalAgentModelOverrideSettings: undefined,
											requestedAgentSessionTransport: undefined,
										},
									});
									setError(null);
									setPreview(null);
								} catch (cause) {
									setError(String(cause));
								}
							}}
							terminalAgentModelOverrideSettings={effectiveTerminalAgentModelOverrideSettings}
							onTerminalAgentModelOverrideSettingsChange={(terminalAgentModelOverrideSettings) =>
								update({ terminalAgentModelOverrideSettings })
							}
							startInPlanMode={request.startInPlanMode}
							onStartInPlanModeChange={(startInPlanMode) => {
								planEditedDraftIds.current.add(latestDraft.current.draftId);
								draftsAwaitingPlanPreferenceHydration.current.delete(latestDraft.current.draftId);
								update({ startInPlanMode });
								setPlanPreference(startInPlanMode);
							}}
							taskAgentPermissionMode={request.taskAgentPermissionMode ?? "bypass_all_permission_prompts"}
							onTaskAgentPermissionModeChange={(taskAgentPermissionMode) => update({ taskAgentPermissionMode })}
							roleReadOnly={role === "by_the_way"}
						/>
						<TaskEditorSettingGroup
							title="更多设置"
							settings={[
								{
									key: "session_initialization",
									label: "会话上下文",
									summary:
										effectiveContextSource === "fresh"
											? "全新上下文"
											: effectiveContextSource === "extracted_from_main"
												? "提取主会话关键上下文"
												: "复刻当前主会话",
									content: (
										<CreationWorkbenchContextControl
											sideSessionContext={{
												value: effectiveContextSource,
												onChange: (value) =>
													update({
														contextSource: value,
														contextSourceTaskConversationSessionId:
															value === "current_main" || value === "extracted_from_main"
																? target.mainSessionSummary.taskId
																: undefined,
													}),
												forkRejectionReason,
												extractedContextUnavailableReason,
											}}
										/>
									),
								},
							]}
						/>
						{agentId === "omp" && (
							<label
								htmlFor={`${sessionFieldIdPrefix}-side-session-creation-transport`}
								className="block space-y-1 text-xs text-text-secondary"
							>
								<span className="inline-flex items-center gap-1.5">
									<AgentBrandIcon agentId="omp" size={12} />
									<span>会话通道</span>
								</span>
								<NativeSelect
									id={`${sessionFieldIdPrefix}-side-session-creation-transport`}
									value={request.requestedAgentSessionTransport ?? ""}
									onChange={(event) =>
										update({
											requestedAgentSessionTransport: event.currentTarget.value
												? (event.currentTarget.value as "pty_terminal" | "acp_stdio_subprocess")
												: undefined,
										})
									}
								>
									<option value="">Agent 当前默认通道</option>
									<option value="pty_terminal">TUI</option>
									<option value="acp_stdio_subprocess">ACP</option>
								</NativeSelect>
							</label>
						)}
						<TaskEditorHiddenSettingsManager settings={startupSettingLabels} />
					</fieldset>
					<p className="mt-3 text-xs text-text-secondary">
						{role === "by_the_way" ? "持续只读。" : "共用宿主工作目录，主会话负责卡片生命周期。"}
					</p>
					{role === "by_the_way" && !isByTheWayCreationAgent(agentId) && (
						<p className="mt-2 text-xs text-text-secondary">By the way 只支持 Claude 与 Codex。</p>
					)}
					{preview && (
						<p role="status" className="mt-2 break-words text-xs text-text-secondary">
							Plan：{preview.startInPlanMode.value ? "开启" : "关闭"} · 模型：
							{preview.modelId.value ?? "Agent 默认配置"} · 权限：
							{preview.roleReadOnlyConstraint.value
								? "持续只读"
								: preview.requestedTaskAgentPermissionMode.value}
						</p>
					)}
					{error && (
						<p role="alert" className="mt-2 text-xs text-status-red">
							{error}
						</p>
					)}
				</DialogBody>
				{!remote && (
					<DialogFooter>
						<Button
							size="sm"
							disabled={isSubmitting}
							onClick={() => {
								const generation = ++previewGeneration.current;
								void previewTaskConversationSessionCreation(target.workspaceId, {
									...request,
									agentId,
									terminalAgentModelOverrideSettings: effectiveTerminalAgentModelOverrideSettings,
									requestedAgentSessionTransport: effectiveRequestedAgentSessionTransport,
									contextSource: effectiveContextSource,
									contextSourceTaskConversationSessionId: effectiveContextSourceTaskConversationSessionId,
								})
									.then((result) => {
										if (mounted.current && previewGeneration.current === generation) {
											setPreview(result.resolvedSettings);
											setError(result.error ?? null);
										}
									})
									.catch((cause) => {
										if (mounted.current && previewGeneration.current === generation) setError(String(cause));
									});
							}}
						>
							预览启动设置
						</Button>
						<Button
							size="sm"
							variant="primary"
							disabled={
								isSubmitting ||
								isPreparingImages ||
								!canUseAgent ||
								(appliesDefault && claudeRemote === undefined)
							}
							onClick={() => void submit()}
						>
							{isSubmitting ? "正在创建…" : draft.pendingSubmission ? "核验原提交" : "创建会话"}
						</Button>
					</DialogFooter>
				)}
			</TaskEditorSettingPresentationProvider>
		</NonModalFloatingFormWindow>
	);
}

const HostedSideSessionCreationWorkbench = hostNonModalFloatingForm(SideSessionCreationWorkbenchForm, {
	formKind: "task-session-creation",
	openingRequestIdentity: (props) => props.target.openingRequestIdentity,
	isOpen: () => true,
	instanceIdentity: (props) =>
		JSON.stringify([props.target.workspaceId, props.target.task.id, props.target.task.createdAt]),
	ownership: (props) => ({
		workspaceId: props.target.workspaceId,
		taskId: props.target.task.id,
		taskIncarnationCreatedAtEpochMs: props.target.task.createdAt,
		conversationSessionId: props.target.mainSessionSummary.taskId,
	}),
	withClose: (props, close) => ({ ...props, onClose: close }),
	onClosed: (props) => props.onClose(),
});
