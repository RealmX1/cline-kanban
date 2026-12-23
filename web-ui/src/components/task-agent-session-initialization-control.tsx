import * as Popover from "@radix-ui/react-popover";
import { AlertTriangle, Check, GitFork, History, LoaderCircle, Play, RefreshCw, Search } from "lucide-react";
import { type KeyboardEvent, type ReactElement, useCallback, useEffect, useId, useRef, useState } from "react";

import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeAgentId,
	RuntimeAvailableAgentSessionSearchScope,
	RuntimeAvailableAgentSessionSummary,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskAgentSessionInitializationReuseMode,
} from "@/runtime/types";

const SESSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type InitializableSessionAgentId = RuntimeTaskAgentSessionInitialization["sourceAgentId"];

export type TaskAgentSessionInitializationIncompleteReason = "pending_reuse_mode" | "invalid_session_id" | null;

interface PendingSessionInitializationCandidate {
	sourceAgentId: InitializableSessionAgentId;
	sourceSessionId: string;
	sourceSessionWorkingDirectoryPath?: string;
	codexConversationStorageHomeDirectoryPath?: string;
	sessionTitle?: string;
}

type ReuseModeDialogOrigin = "new_session_selection" | "manual_reopen";
type ReuseModeDialogCloseFocusIntent = "cleared_input" | "confirmed_resume" | "confirmed_fork" | "dismissed";

interface ReuseModeDialogState {
	open: boolean;
	origin: ReuseModeDialogOrigin;
}

const AGENT_DISPLAY_LABELS: Record<InitializableSessionAgentId, string> = {
	claude: "Claude",
	codex: "Codex",
	cursor: "Cursor",
	antigravity: "Antigravity",
};

function isSessionInitializableAgentId(
	agentId: RuntimeAgentId | null | undefined,
): agentId is InitializableSessionAgentId {
	return agentId === "claude" || agentId === "codex" || agentId === "cursor" || agentId === "antigravity";
}

function getHarnessResumeDetail(agentId: InitializableSessionAgentId): string {
	switch (agentId) {
		case "cursor":
			return "Cursor 在新的独立 worktree 启动时会复制本地 chat store 副本（保留同 UUID，源对话不动）；仅在同一工作区或复用旧版软链目录时会直接续写源对话。";
		case "antigravity":
			return "Google Antigravity 直接通过 --conversation 续接原对话并追加消息（保留原 ID，会继续写入源对话）。";
		case "claude":
			return "Claude 在跨 worktree 时硬链接原转录文件，并以 --resume 直接续接源会话（保留原 ID，会继续写入源会话）。";
		case "codex":
			return "Codex 通过原生 thread/resume 直接续接源会话（保留原 ID，会继续写入源会话并沿用新工作目录）。";
	}
}

function getHarnessForkDetail(agentId: InitializableSessionAgentId): string {
	switch (agentId) {
		case "cursor":
			return "Cursor 暂不支持原生 Fork（Kanban 尚未接入），请改选左侧 Resume。";
		case "antigravity":
			return "Google Antigravity 先经 ACP session/fork 创建独立新对话 ID，再以新会话启动，源对话保持不动（首轮通常不命中父会话 prompt cache，第二轮起恢复正常）。";
		case "claude":
			return "Claude 通过 --resume --fork-session 分叉出独立新 session 与新转录文件，源会话内容保持不动。";
		case "codex":
			return "Codex 通过原生 thread/fork 创建独立新线程 ID，源会话保持不动（持久化分叉首轮通常不命中父会话 prompt cache）。";
	}
}

function getInlineReuseModeHelpText(
	agentId: InitializableSessionAgentId,
	mode: RuntimeTaskAgentSessionInitializationReuseMode | null,
): string {
	if (mode === null) {
		return agentId === "cursor"
			? "已填入 Session ID，但尚未确认复用方式；请先确认 Resume（Cursor 暂不支持 Fork），确认后才会生效。"
			: "已填入 Session ID，但尚未确认复用方式；请先选择 Resume（纳入外部会话）或 Fork（复刻上下文开新会话），确认后才会生效。";
	}
	return mode === "fork_existing_session" ? getHarnessForkDetail(agentId) : getHarnessResumeDetail(agentId);
}

export function TaskAgentSessionInitializationControl({
	agentId,
	defaultAgentId,
	workspaceId,
	value,
	onChange,
	preserveIncompatibleBinding = false,
	onAgentIdChange,
	onHasPendingReuseModeSelectionChange,
	onIncompleteSessionInitializationReasonChange,
	initialSessionSearchScope = "current_repository",
	initialSessionSearchQuery = "",
}: {
	agentId: RuntimeAgentId | undefined;
	defaultAgentId: RuntimeAgentId | null | undefined;
	workspaceId: string | null;
	value: RuntimeTaskAgentSessionInitialization | undefined;
	onChange: (value: RuntimeTaskAgentSessionInitialization | undefined) => void;
	preserveIncompatibleBinding?: boolean;
	onAgentIdChange: (value: RuntimeAgentId | undefined) => void;
	// 用户已填入有效 Session ID 但关闭弹窗尚未选定 Resume/Fork 时通知宿主表单。
	onHasPendingReuseModeSelectionChange?: (hasPendingSelection: boolean) => void;
	// 通知宿主表单当前是否存在未完结的会话初始化输入（待选复用方式或半截无效 UUID），用于阻止误提交或静默清除绑定。
	onIncompleteSessionInitializationReasonChange?: (reason: TaskAgentSessionInitializationIncompleteReason) => void;
	// 会话浏览器打开时的预设范围 / 关键词。「从既有对话迁入」用它预填 all_local_sessions + 原 prompt 摘要：
	// 同 prompt 的孤儿对话多半在别的 worktree 里，限定在当前仓库就搜不到。
	initialSessionSearchScope?: RuntimeAvailableAgentSessionSearchScope;
	initialSessionSearchQuery?: string;
}): ReactElement | null {
	const effectiveAgentId = agentId ?? defaultAgentId;
	const initializableAgentId = isSessionInitializableAgentId(effectiveAgentId) ? effectiveAgentId : null;
	const supportsFork = initializableAgentId !== "cursor";
	const sessionIdInputId = useId();
	const reuseBehaviorLabelId = useId();
	const [sessionIdInputValue, setSessionIdInputValue] = useState(value?.sourceSessionId ?? "");
	const [pendingSessionCandidate, setPendingSessionCandidate] = useState<PendingSessionInitializationCandidate | null>(
		null,
	);
	const [reuseModeDialogState, setReuseModeDialogState] = useState<ReuseModeDialogState>({
		open: false,
		origin: "new_session_selection",
	});
	const previousValueRef = useRef<RuntimeTaskAgentSessionInitialization | undefined>(value);
	const previousEffectiveAgentIdRef = useRef<RuntimeAgentId | null | undefined>(effectiveAgentId);
	const pendingSessionCandidateRef = useRef<PendingSessionInitializationCandidate | null>(pendingSessionCandidate);
	pendingSessionCandidateRef.current = pendingSessionCandidate;
	const isInternalValueClearRef = useRef(false);
	const openingReuseModeDialogFromBrowserRef = useRef(false);
	const closeFocusIntentRef = useRef<ReuseModeDialogCloseFocusIntent>("dismissed");
	const onHasPendingReuseModeSelectionChangeRef = useRef(onHasPendingReuseModeSelectionChange);
	onHasPendingReuseModeSelectionChangeRef.current = onHasPendingReuseModeSelectionChange;
	const onIncompleteSessionInitializationReasonChangeRef = useRef(onIncompleteSessionInitializationReasonChange);
	onIncompleteSessionInitializationReasonChangeRef.current = onIncompleteSessionInitializationReasonChange;
	const sessionIdInputRef = useRef<HTMLInputElement | null>(null);
	const resumeRadioRef = useRef<HTMLButtonElement | null>(null);
	const forkRadioRef = useRef<HTMLButtonElement | null>(null);
	const [showValidationError, setShowValidationError] = useState(false);
	const [isSessionBrowserOpen, setIsSessionBrowserOpen] = useState(false);
	const [sessionSearchScope, setSessionSearchScope] =
		useState<RuntimeAvailableAgentSessionSearchScope>(initialSessionSearchScope);
	const [sessionSearchQuery, setSessionSearchQuery] = useState(initialSessionSearchQuery);
	const [availableSessions, setAvailableSessions] = useState<RuntimeAvailableAgentSessionSummary[]>([]);
	const [nextPageCursor, setNextPageCursor] = useState<number | null>(null);
	const [totalMatchingSessions, setTotalMatchingSessions] = useState(0);
	const [scanWarnings, setScanWarnings] = useState<string[]>([]);
	const [isLoadingSessions, setIsLoadingSessions] = useState(false);
	const [isLoadingMoreSessions, setIsLoadingMoreSessions] = useState(false);

	useEffect(() => {
		const previousValue = previousValueRef.current;
		previousValueRef.current = value;
		if (value !== undefined) {
			isInternalValueClearRef.current = false;
			setSessionIdInputValue(value.sourceSessionId);
			setPendingSessionCandidate(null);
			setShowValidationError(false);
			return;
		}
		if (previousValue !== undefined) {
			if (isInternalValueClearRef.current) {
				isInternalValueClearRef.current = false;
				return;
			}
			setSessionIdInputValue("");
			setPendingSessionCandidate(null);
			setReuseModeDialogState({ open: false, origin: "new_session_selection" });
			setShowValidationError(false);
		}
	}, [value]);

	useEffect(() => {
		const previousAgentId = previousEffectiveAgentIdRef.current;
		previousEffectiveAgentIdRef.current = effectiveAgentId;
		if (previousAgentId !== effectiveAgentId) {
			isInternalValueClearRef.current = false;
			const currentPendingCandidate = pendingSessionCandidateRef.current;
			if (currentPendingCandidate && currentPendingCandidate.sourceAgentId !== effectiveAgentId) {
				setPendingSessionCandidate(null);
				setSessionIdInputValue(value && value.sourceAgentId === effectiveAgentId ? value.sourceSessionId : "");
				setReuseModeDialogState({ open: false, origin: "new_session_selection" });
				setShowValidationError(false);
			}
		}
		// 仅在有效 Agent 已知且与已有会话初始化不匹配时清理；旧远端未通告默认 Agent（effectiveAgentId 为空）时不误清已保存配置。
		if (!preserveIncompatibleBinding && value && effectiveAgentId && value.sourceAgentId !== effectiveAgentId) {
			onChange(undefined);
			setSessionIdInputValue("");
			setPendingSessionCandidate(null);
			setReuseModeDialogState({ open: false, origin: "new_session_selection" });
			setShowValidationError(false);
		}
	}, [effectiveAgentId, onChange, value, preserveIncompatibleBinding]);

	const trimmedSessionIdInput = sessionIdInputValue.trim();
	const hasInvalidSessionId = trimmedSessionIdInput.length > 0 && !SESSION_UUID_PATTERN.test(trimmedSessionIdInput);
	const hasPendingReuseModeSelection =
		initializableAgentId !== null &&
		!hasInvalidSessionId &&
		pendingSessionCandidate !== null &&
		pendingSessionCandidate.sourceAgentId === initializableAgentId;
	const incompleteSessionInitializationReason: TaskAgentSessionInitializationIncompleteReason =
		initializableAgentId === null
			? null
			: hasInvalidSessionId
				? "invalid_session_id"
				: hasPendingReuseModeSelection
					? "pending_reuse_mode"
					: null;

	useEffect(() => {
		onHasPendingReuseModeSelectionChangeRef.current?.(hasPendingReuseModeSelection);
	}, [hasPendingReuseModeSelection]);

	useEffect(() => {
		onIncompleteSessionInitializationReasonChangeRef.current?.(incompleteSessionInitializationReason);
	}, [incompleteSessionInitializationReason]);

	useEffect(() => {
		return () => {
			onHasPendingReuseModeSelectionChangeRef.current?.(false);
			onIncompleteSessionInitializationReasonChangeRef.current?.(null);
		};
	}, []);

	const loadAvailableSessions = useCallback(
		async ({
			pageCursor = 0,
			append = false,
			forceRefresh = false,
		}: {
			pageCursor?: number;
			append?: boolean;
			forceRefresh?: boolean;
		} = {}) => {
			if (!workspaceId || !initializableAgentId) {
				return;
			}
			append ? setIsLoadingMoreSessions(true) : setIsLoadingSessions(true);
			try {
				const response = await getRuntimeTrpcClient(workspaceId).runtime.getAvailableAgentSessions.query({
					agentId: initializableAgentId,
					searchScope: sessionSearchScope,
					query: sessionSearchQuery,
					pageCursor,
					pageSize: 50,
					forceRefresh,
				});
				setAvailableSessions((current) => (append ? [...current, ...response.sessions] : response.sessions));
				setNextPageCursor(response.nextPageCursor);
				setTotalMatchingSessions(response.totalMatchingSessions);
				setScanWarnings(response.scanWarnings);
			} catch (error) {
				setAvailableSessions([]);
				setNextPageCursor(null);
				setTotalMatchingSessions(0);
				setScanWarnings([error instanceof Error ? error.message : String(error)]);
			} finally {
				setIsLoadingSessions(false);
				setIsLoadingMoreSessions(false);
			}
		},
		[initializableAgentId, sessionSearchQuery, sessionSearchScope, workspaceId],
	);

	useEffect(() => {
		if (!isSessionBrowserOpen) {
			return;
		}
		const timeoutId = window.setTimeout(() => {
			void loadAvailableSessions();
		}, 200);
		return () => window.clearTimeout(timeoutId);
	}, [isSessionBrowserOpen, loadAvailableSessions]);

	if (!initializableAgentId) {
		if (!value) {
			return null;
		}
		return (
			<div className="flex flex-col gap-1.5 rounded-md border border-border bg-surface-1 px-2.5 py-2">
				<div className="flex items-center justify-between gap-2">
					<span className="text-[11px] text-text-secondary">
						已保留会话初始化（{value.sourceAgentId} · {value.sourceSessionId}），当前默认 Agent 未知或不支持复用。
					</span>
					<button
						type="button"
						className="shrink-0 rounded border border-border-bright bg-surface-2 px-2 py-0.5 text-[11px] text-text-primary hover:bg-surface-3"
						onClick={() => {
							onChange(undefined);
							setSessionIdInputValue("");
							setPendingSessionCandidate(null);
							setReuseModeDialogState({ open: false, origin: "new_session_selection" });
							setShowValidationError(false);
						}}
					>
						清除
					</button>
				</div>
			</div>
		);
	}

	const activePendingCandidate =
		!hasInvalidSessionId && pendingSessionCandidate && pendingSessionCandidate.sourceAgentId === initializableAgentId
			? pendingSessionCandidate
			: null;
	const hasConfirmedInitialization = Boolean(
		!hasInvalidSessionId && value && value.sourceAgentId === initializableAgentId && !activePendingCandidate,
	);
	const confirmedReuseMode: RuntimeTaskAgentSessionInitializationReuseMode | null = hasConfirmedInitialization
		? supportsFork
			? (value?.sourceSessionReuseMode ?? "resume_existing_session")
			: "resume_existing_session"
		: null;
	const activeSessionSummaryForDialog = activePendingCandidate
		? {
				sourceSessionId: activePendingCandidate.sourceSessionId,
				sessionTitle: activePendingCandidate.sessionTitle,
			}
		: hasConfirmedInitialization && value
			? {
					sourceSessionId: value.sourceSessionId,
					sessionTitle: undefined,
				}
			: null;
	const shouldShowReuseBehaviorSection =
		!hasInvalidSessionId && (activePendingCandidate !== null || hasConfirmedInitialization);
	const reuseBehaviorVisualState: "confirmed" | "pending_selection" = activePendingCandidate
		? "pending_selection"
		: "confirmed";

	const clearSessionInitializationSelection = (): void => {
		if (reuseModeDialogState.open) {
			closeFocusIntentRef.current = "cleared_input";
		}
		if (value !== undefined) {
			isInternalValueClearRef.current = true;
			onChange(undefined);
		}
		setSessionIdInputValue("");
		setPendingSessionCandidate(null);
		setReuseModeDialogState({ open: false, origin: "new_session_selection" });
		setShowValidationError(false);
	};

	const commitSessionReuseMode = (sourceSessionReuseMode: RuntimeTaskAgentSessionInitializationReuseMode): void => {
		if (sourceSessionReuseMode === "fork_existing_session" && !supportsFork) {
			return;
		}
		if (reuseModeDialogState.open) {
			closeFocusIntentRef.current =
				sourceSessionReuseMode === "fork_existing_session" ? "confirmed_fork" : "confirmed_resume";
		}
		if (activePendingCandidate) {
			isInternalValueClearRef.current = false;
			onAgentIdChange(initializableAgentId);
			onChange({
				sourceAgentId: initializableAgentId,
				sourceSessionId: activePendingCandidate.sourceSessionId,
				sourceSessionReuseMode,
				...(activePendingCandidate.sourceSessionWorkingDirectoryPath
					? { sourceSessionWorkingDirectoryPath: activePendingCandidate.sourceSessionWorkingDirectoryPath }
					: {}),
				...(activePendingCandidate.codexConversationStorageHomeDirectoryPath
					? {
							codexConversationStorageHomeDirectoryPath:
								activePendingCandidate.codexConversationStorageHomeDirectoryPath,
						}
					: {}),
			});
			setPendingSessionCandidate(null);
			setReuseModeDialogState({ open: false, origin: "new_session_selection" });
			setShowValidationError(false);
			return;
		}
		if (value && value.sourceAgentId === initializableAgentId) {
			onChange({ ...value, sourceSessionReuseMode });
			setReuseModeDialogState({ open: false, origin: "manual_reopen" });
		}
	};

	const promptReuseModeForCandidate = (candidate: PendingSessionInitializationCandidate): void => {
		closeFocusIntentRef.current = "dismissed";
		if (value !== undefined) {
			isInternalValueClearRef.current = true;
			onChange(undefined);
		}
		setPendingSessionCandidate(candidate);
		setReuseModeDialogState({ open: true, origin: "new_session_selection" });
		setShowValidationError(false);
	};

	const updateSessionId = (nextRawValue: string): void => {
		setSessionIdInputValue(nextRawValue);
		const sourceSessionId = nextRawValue.trim();
		if (!sourceSessionId) {
			clearSessionInitializationSelection();
			return;
		}
		if (!SESSION_UUID_PATTERN.test(sourceSessionId)) {
			// 非空但无效的 UUID（例如编辑已有卡时误删 1 个字符）：不调用 onChange(undefined) 静默破坏原绑定，
			// 同时收起高亮框并实时上报 invalid_session_id 阻止提交；红色输入框校验提示保持在失焦时展示。
			setPendingSessionCandidate(null);
			setReuseModeDialogState({ open: false, origin: "new_session_selection" });
			return;
		}
		setShowValidationError(false);
		if (
			value &&
			value.sourceAgentId === initializableAgentId &&
			value.sourceSessionId.toLowerCase() === sourceSessionId.toLowerCase()
		) {
			return;
		}
		if (
			activePendingCandidate &&
			activePendingCandidate.sourceSessionId.toLowerCase() === sourceSessionId.toLowerCase()
		) {
			return;
		}
		promptReuseModeForCandidate({
			sourceAgentId: initializableAgentId,
			sourceSessionId,
		});
	};

	const handleSelectSessionFromBrowser = (session: RuntimeAvailableAgentSessionSummary): void => {
		openingReuseModeDialogFromBrowserRef.current = true;
		setIsSessionBrowserOpen(false);
		setSessionIdInputValue(session.sourceSessionId);
		setShowValidationError(false);
		const isSameConfirmedAgentAndUuid =
			value !== undefined &&
			value.sourceAgentId === initializableAgentId &&
			value.sourceSessionId.toLowerCase() === session.sourceSessionId.toLowerCase();
		// 浏览器条目缺目录时（例如部分全量索引记录）保留已有同会话来源目录，不把已知路径擦空；
		// 若提供了新的非空来源目录（例如 Cursor 另一工作树的较新副本），则覆盖为新路径。
		const nextWorkingDirectoryPath =
			session.sessionWorkingDirectoryPath ??
			(isSameConfirmedAgentAndUuid ? value.sourceSessionWorkingDirectoryPath : undefined);
		const nextCodexStorageHomeDirectoryPath =
			session.codexConversationStorageHomeDirectoryPath ??
			(isSameConfirmedAgentAndUuid ? value.codexConversationStorageHomeDirectoryPath : undefined);
		const isExactSameConfirmedSession =
			isSameConfirmedAgentAndUuid &&
			(value.sourceSessionWorkingDirectoryPath ?? undefined) === nextWorkingDirectoryPath &&
			(value.codexConversationStorageHomeDirectoryPath ?? undefined) === nextCodexStorageHomeDirectoryPath;
		if (isExactSameConfirmedSession) {
			closeFocusIntentRef.current = "dismissed";
			setPendingSessionCandidate(null);
			setReuseModeDialogState({ open: true, origin: "manual_reopen" });
			return;
		}
		// 即使 UUID 相同但来源目录不同（例如 Cursor 不同工作树中的较新副本），也按新候选提交并覆盖最新来源路径。
		promptReuseModeForCandidate({
			sourceAgentId: initializableAgentId,
			sourceSessionId: session.sourceSessionId,
			sourceSessionWorkingDirectoryPath: nextWorkingDirectoryPath,
			codexConversationStorageHomeDirectoryPath: nextCodexStorageHomeDirectoryPath,
			sessionTitle: session.sessionTitle,
		});
	};

	const handleReuseModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
		if (
			event.key !== "ArrowLeft" &&
			event.key !== "ArrowRight" &&
			event.key !== "ArrowUp" &&
			event.key !== "ArrowDown"
		) {
			return;
		}
		event.preventDefault();
		if (!supportsFork) {
			commitSessionReuseMode("resume_existing_session");
			resumeRadioRef.current?.focus();
			return;
		}
		let nextMode: RuntimeTaskAgentSessionInitializationReuseMode;
		if (confirmedReuseMode === null) {
			nextMode =
				event.key === "ArrowRight" || event.key === "ArrowDown"
					? "fork_existing_session"
					: "resume_existing_session";
		} else {
			nextMode =
				confirmedReuseMode === "resume_existing_session" ? "fork_existing_session" : "resume_existing_session";
		}
		commitSessionReuseMode(nextMode);
		const targetRef = nextMode === "resume_existing_session" ? resumeRadioRef : forkRadioRef;
		targetRef.current?.focus();
	};

	const reuseModeHelpText = getInlineReuseModeHelpText(initializableAgentId, confirmedReuseMode);
	const agentDisplayLabel = AGENT_DISPLAY_LABELS[initializableAgentId];

	return (
		<div className="rounded-md border border-border bg-surface-2/60 p-2.5">
			<div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-text-primary">
				<History size={14} className="text-text-secondary" />
				Initialize agent session
			</div>
			<div className="space-y-2.5">
				<div className="min-w-0">
					<label htmlFor={sessionIdInputId} className="mb-1 block text-[11px] text-text-secondary">
						Session ID <span className="text-text-tertiary">(optional)</span>
					</label>
					<div className="flex min-w-0">
						<input
							ref={sessionIdInputRef}
							id={sessionIdInputId}
							value={sessionIdInputValue}
							onChange={(event) => updateSessionId(event.currentTarget.value)}
							onBlur={() => setShowValidationError(hasInvalidSessionId)}
							placeholder="Leave blank to start a new session"
							spellCheck={false}
							aria-invalid={showValidationError && hasInvalidSessionId}
							className="h-8 min-w-0 flex-1 rounded-l-md border border-border-bright bg-surface-1 px-2.5 font-mono text-[12px] text-text-primary outline-none placeholder:text-text-secondary focus:z-10 focus:border-border-focus focus:ring-1 focus:ring-border-focus"
						/>
						<Popover.Root open={isSessionBrowserOpen} onOpenChange={setIsSessionBrowserOpen}>
							<Popover.Trigger asChild>
								<Button
									variant="default"
									size="sm"
									icon={<Search size={14} />}
									className="h-8 rounded-l-none border-l-0"
									aria-label="Browse available agent sessions"
								/>
							</Popover.Trigger>
							<Popover.Portal>
								<Popover.Content
									side="bottom"
									align="start"
									sideOffset={6}
									onCloseAutoFocus={(event) => {
										if (openingReuseModeDialogFromBrowserRef.current) {
											event.preventDefault();
											openingReuseModeDialogFromBrowserRef.current = false;
										}
									}}
									className="z-50 flex max-h-[min(520px,70vh)] w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden rounded-lg border border-border-bright bg-surface-1 shadow-xl"
								>
									<div className="flex items-center gap-2 border-b border-border p-2">
										<div className="relative min-w-0 flex-1">
											<Search
												size={14}
												className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary"
											/>
											<input
												value={sessionSearchQuery}
												onChange={(event) => setSessionSearchQuery(event.currentTarget.value)}
												placeholder="Search title, ID, path, branch, model or message"
												className="h-8 w-full rounded-md border border-border bg-surface-2 pl-8 pr-2 text-[12px] text-text-primary outline-none placeholder:text-text-secondary focus:border-border-focus"
											/>
										</div>
										<NativeSelect
											size="sm"
											value={sessionSearchScope}
											onChange={(event) =>
												setSessionSearchScope(
													event.currentTarget.value as RuntimeAvailableAgentSessionSearchScope,
												)
											}
										>
											<option value="current_repository">Repository</option>
											<option value="all_local_sessions">All sessions</option>
										</NativeSelect>
										<Button
											variant="ghost"
											size="sm"
											icon={<RefreshCw size={14} />}
											onClick={() => void loadAvailableSessions({ forceRefresh: true })}
											aria-label="Refresh available sessions"
										/>
									</div>
									<div className="min-h-28 overflow-y-auto overscroll-contain">
										{isLoadingSessions ? (
											<div className="flex h-28 items-center justify-center gap-2 text-[12px] text-text-secondary">
												<LoaderCircle size={15} className="animate-spin motion-reduce:animate-none" />
												Scanning local sessions
											</div>
										) : availableSessions.length === 0 ? (
											<div className="flex h-28 flex-col items-center justify-center px-4 text-center">
												<p className="text-[12px] text-text-primary">No matching sessions</p>
												<p className="mt-1 text-[11px] text-text-secondary">
													You can still paste a session UUID manually.
												</p>
											</div>
										) : (
											availableSessions.map((session) => (
												<button
													type="button"
													key={`${session.sourceAgentId}:${session.sourceSessionId}:${session.sessionWorkingDirectoryPath ?? ""}`}
													onClick={() => handleSelectSessionFromBrowser(session)}
													className="block w-full border-b border-border px-3 py-2 text-left last:border-b-0 hover:bg-surface-3 focus:bg-surface-3 focus:outline-none"
												>
													<div className="flex items-center justify-between gap-3">
														<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[12px] font-medium text-text-primary">
															<AgentBrandIcon agentId={session.sourceAgentId} size={12} />
															<span className="truncate">{session.sessionTitle}</span>
														</span>
														<span className="shrink-0 text-[10px] text-text-tertiary">
															{new Date(session.lastUpdatedAt).toLocaleString()}
														</span>
													</div>
													{session.previewConversationTurns.at(-1) ? (
														<p className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-text-secondary">
															{session.previewConversationTurns.at(-1)?.text}
														</p>
													) : null}
													<div className="mt-1 flex min-w-0 items-center gap-1.5 text-[10px] text-text-tertiary">
														<code className="shrink-0 font-mono">
															{session.sourceSessionId.slice(0, 8)}
														</code>
														{session.gitBranchName ? (
															<span className="truncate">{session.gitBranchName}</span>
														) : null}
														{session.modelId ? <span className="truncate">{session.modelId}</span> : null}
														{session.sessionWorkingDirectoryPath ? (
															<span className="truncate">{session.sessionWorkingDirectoryPath}</span>
														) : null}
													</div>
												</button>
											))
										)}
										{nextPageCursor !== null && !isLoadingSessions ? (
											<div className="flex justify-center p-2">
												<Button
													size="sm"
													variant="default"
													onClick={() =>
														void loadAvailableSessions({ pageCursor: nextPageCursor, append: true })
													}
													disabled={isLoadingMoreSessions}
												>
													{isLoadingMoreSessions ? "Loading sessions" : "Load more sessions"}
												</Button>
											</div>
										) : null}
									</div>
									<div className="flex items-center justify-between gap-3 border-t border-border px-3 py-1.5 text-[10px] text-text-tertiary">
										<span>{totalMatchingSessions} available</span>
										{scanWarnings.length > 0 ? <span>{scanWarnings.length} transcript warnings</span> : null}
									</div>
								</Popover.Content>
							</Popover.Portal>
						</Popover.Root>
					</div>
					{showValidationError && hasInvalidSessionId ? (
						<p className="mt-1 text-[11px] text-status-red">Enter a complete session UUID.</p>
					) : null}
				</div>

				{shouldShowReuseBehaviorSection ? (
					<div
						data-testid="task-session-reuse-behavior-box"
						data-reuse-behavior-state={reuseBehaviorVisualState}
						className={cn(
							"rounded-lg border-2 p-3 shadow-sm transition-colors",
							reuseBehaviorVisualState === "pending_selection"
								? "border-status-orange/80 bg-status-orange/10 ring-2 ring-status-orange/25"
								: "border-accent/80 bg-accent/10 ring-2 ring-accent/25",
						)}
					>
						<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-1.5">
								<span id={reuseBehaviorLabelId} className="text-[12px] font-semibold text-text-primary">
									Reuse behavior
								</span>
								{reuseBehaviorVisualState === "pending_selection" ? (
									<span className="inline-flex items-center gap-1 rounded-full border border-status-orange/50 bg-status-orange/15 px-2 py-0.5 text-[10px] font-medium text-status-orange">
										<AlertTriangle size={11} />
										请选择复用方式（未生效）
									</span>
								) : (
									<span className="inline-flex items-center gap-1 rounded-full border border-accent/50 bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
										<Check size={11} />
										{confirmedReuseMode === "fork_existing_session" ? "已选：Fork" : "已选：Resume"}
									</span>
								)}
							</div>
							<button
								type="button"
								onClick={() => {
									closeFocusIntentRef.current = "dismissed";
									setReuseModeDialogState({
										open: true,
										origin:
											reuseBehaviorVisualState === "pending_selection"
												? "new_session_selection"
												: "manual_reopen",
									});
								}}
								className="rounded border border-border-bright bg-surface-1 px-2 py-0.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
							>
								{reuseBehaviorVisualState === "pending_selection" ? "打开选择弹窗" : "查看对比说明"}
							</button>
						</div>
						<div
							role="radiogroup"
							aria-labelledby={reuseBehaviorLabelId}
							className="grid grid-cols-2 gap-2 max-sm:grid-cols-1"
						>
							<button
								ref={resumeRadioRef}
								type="button"
								role="radio"
								aria-checked={confirmedReuseMode === "resume_existing_session"}
								tabIndex={confirmedReuseMode === "fork_existing_session" ? -1 : 0}
								onClick={() => commitSessionReuseMode("resume_existing_session")}
								onKeyDown={handleReuseModeKeyDown}
								className={cn(
									"flex items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus",
									confirmedReuseMode === "resume_existing_session"
										? "border-accent bg-surface-1 text-text-primary shadow-xs ring-1 ring-accent/40"
										: "border-border-bright bg-surface-1/85 text-text-secondary hover:border-accent/60 hover:bg-surface-1 hover:text-text-primary",
								)}
							>
								<span
									aria-hidden="true"
									className={cn(
										"mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border",
										confirmedReuseMode === "resume_existing_session"
											? "border-accent"
											: "border-border-bright",
									)}
								>
									{confirmedReuseMode === "resume_existing_session" ? (
										<span className="size-1.5 rounded-full bg-accent" />
									) : null}
								</span>
								<span className="min-w-0 flex-1">
									<span className="flex flex-wrap items-center gap-1 text-[12px] font-medium leading-4 text-text-primary">
										<Play size={12} className="shrink-0" />
										<span>Resume existing session</span>
									</span>
									<span className="mt-0.5 block text-[11px] leading-4 text-text-secondary">
										{initializableAgentId === "cursor"
											? "纳入看板（新独立 worktree 复制副本，同目录/旧软链续写源对话）"
											: "把看板外部已有会话纳入看板，直接续写源会话"}
									</span>
								</span>
							</button>
							<button
								ref={forkRadioRef}
								type="button"
								role="radio"
								aria-checked={confirmedReuseMode === "fork_existing_session"}
								tabIndex={supportsFork && confirmedReuseMode === "fork_existing_session" ? 0 : -1}
								disabled={!supportsFork}
								onClick={() => commitSessionReuseMode("fork_existing_session")}
								onKeyDown={handleReuseModeKeyDown}
								className={cn(
									"flex items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus",
									!supportsFork
										? "cursor-not-allowed border-border bg-surface-1/50 text-text-tertiary opacity-65"
										: confirmedReuseMode === "fork_existing_session"
											? "border-accent bg-surface-1 text-text-primary shadow-xs ring-1 ring-accent/40"
											: "border-border-bright bg-surface-1/85 text-text-secondary hover:border-accent/60 hover:bg-surface-1 hover:text-text-primary",
								)}
							>
								<span
									aria-hidden="true"
									className={cn(
										"mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border",
										confirmedReuseMode === "fork_existing_session" ? "border-accent" : "border-border-bright",
									)}
								>
									{confirmedReuseMode === "fork_existing_session" ? (
										<span className="size-1.5 rounded-full bg-accent" />
									) : null}
								</span>
								<span className="min-w-0 flex-1">
									<span className="flex flex-wrap items-center gap-1 text-[12px] font-medium leading-4">
										<GitFork size={12} className="shrink-0" />
										<span>Fork into a new session</span>
									</span>
									<span className="mt-0.5 block text-[11px] leading-4 text-text-secondary">
										{!supportsFork ? "Cursor 暂不支持原生 Fork" : "复刻上下文开出独立新会话，源会话不动"}
									</span>
								</span>
							</button>
						</div>
						<p
							className={cn(
								"mt-2.5 flex items-start gap-1.5 text-[11px] leading-4",
								reuseBehaviorVisualState === "pending_selection" ? "text-status-orange" : "text-text-secondary",
							)}
						>
							{reuseBehaviorVisualState === "pending_selection" ? (
								<AlertTriangle size={13} className="mt-0.5 shrink-0" />
							) : (
								<GitFork size={13} className="mt-0.5 shrink-0" />
							)}
							<span>{reuseModeHelpText}</span>
						</p>
					</div>
				) : null}
			</div>

			<Dialog
				open={reuseModeDialogState.open && activeSessionSummaryForDialog !== null}
				onOpenChange={(nextOpen) => {
					if (!nextOpen) {
						setReuseModeDialogState((current) => ({ ...current, open: false }));
					}
				}}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					const intent = closeFocusIntentRef.current;
					closeFocusIntentRef.current = "dismissed";
					if (intent === "cleared_input") {
						sessionIdInputRef.current?.focus();
						return;
					}
					if (intent === "confirmed_fork" && supportsFork && forkRadioRef.current) {
						forkRadioRef.current.focus();
						return;
					}
					if (intent === "confirmed_resume" && resumeRadioRef.current) {
						resumeRadioRef.current.focus();
						return;
					}
					if (confirmedReuseMode === "fork_existing_session" && supportsFork && forkRadioRef.current) {
						forkRadioRef.current.focus();
						return;
					}
					if (resumeRadioRef.current) {
						resumeRadioRef.current.focus();
						return;
					}
					sessionIdInputRef.current?.focus();
				}}
				onKeyDown={(event) => event.stopPropagation()}
				size="reading"
				expandable
			>
				<DialogHeader title="选择会话复用方式（Reuse behavior）" icon={<GitFork size={15} />} />
				<DialogBody className="space-y-3">
					{activeSessionSummaryForDialog ? (
						<div className="rounded-md border border-border bg-surface-2 px-3 py-2 text-[12px]">
							<div className="flex flex-wrap items-center gap-2">
								<span className="inline-flex items-center gap-1 rounded bg-surface-3 px-1.5 py-0.5 text-[11px] font-medium text-text-primary">
									<AgentBrandIcon agentId={initializableAgentId} size={12} />
									<span>{agentDisplayLabel}</span>
								</span>
								<code className="break-all font-mono text-[11px] text-text-primary">
									{activeSessionSummaryForDialog.sourceSessionId}
								</code>
							</div>
							{activeSessionSummaryForDialog.sessionTitle ? (
								<p className="mt-1 truncate text-[11px] text-text-secondary">
									{activeSessionSummaryForDialog.sessionTitle}
								</p>
							) : null}
						</div>
					) : null}
					<DialogDescription className="text-[12px] leading-5 text-text-secondary">
						当前任务关联了一个既有会话，请明确选择复用方式（系统不会静默默认）：
					</DialogDescription>
					<div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
						<button
							type="button"
							data-testid="reuse-mode-dialog-choose-resume"
							onClick={() => commitSessionReuseMode("resume_existing_session")}
							className={cn(
								"flex flex-col justify-between gap-3 rounded-lg border-2 p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
								confirmedReuseMode === "resume_existing_session"
									? "border-accent bg-accent/10"
									: "border-border-bright bg-surface-2/60 hover:border-accent hover:bg-accent/5",
							)}
						>
							<div className="space-y-2">
								<div className="flex flex-wrap items-center justify-between gap-1.5">
									<span className="flex items-center gap-1.5 text-[13px] font-semibold text-text-primary">
										<Play size={14} className="text-accent" />
										Resume existing session
									</span>
									<span className="rounded-full bg-surface-3 px-2 py-0.5 text-[10px] font-medium text-text-secondary">
										纳入看板
									</span>
								</div>
								<p className="text-[12px] leading-5 text-text-primary">
									通常代表着把 <strong>Kanban 外部</strong>的某个既有 session 囊括到 Kanban
									看板体系中继续执行。
								</p>
								<p className="rounded border border-border bg-surface-1/80 px-2.5 py-2 text-[11px] leading-4 text-text-secondary">
									<strong className="text-text-primary">{agentDisplayLabel} 行为：</strong>
									{getHarnessResumeDetail(initializableAgentId)}
								</p>
							</div>
							<div className="flex items-center justify-between pt-1 text-[11px] font-medium text-accent">
								<span>
									{confirmedReuseMode === "resume_existing_session" ? "当前已选：Resume" : "选择 Resume"}
								</span>
								{confirmedReuseMode === "resume_existing_session" ? <Check size={14} /> : null}
							</div>
						</button>

						<button
							type="button"
							data-testid="reuse-mode-dialog-choose-fork"
							disabled={!supportsFork}
							onClick={() => commitSessionReuseMode("fork_existing_session")}
							className={cn(
								"flex flex-col justify-between gap-3 rounded-lg border-2 p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
								!supportsFork
									? "cursor-not-allowed border-border bg-surface-2/40 opacity-65"
									: confirmedReuseMode === "fork_existing_session"
										? "border-accent bg-accent/10"
										: "border-border-bright bg-surface-2/60 hover:border-accent hover:bg-accent/5",
							)}
						>
							<div className="space-y-2">
								<div className="flex flex-wrap items-center justify-between gap-1.5">
									<span className="flex items-center gap-1.5 text-[13px] font-semibold text-text-primary">
										<GitFork size={14} className={supportsFork ? "text-accent" : "text-text-tertiary"} />
										Fork into a new session
									</span>
									<span className="rounded-full bg-surface-3 px-2 py-0.5 text-[10px] font-medium text-text-secondary">
										{supportsFork ? "复刻开新会话" : "当前不支持"}
									</span>
								</div>
								<p className="text-[12px] leading-5 text-text-primary">
									代表着把一个已经在 <strong>Kanban 中或其他地方</strong>、希望续接上下文的 task/session
									复刻出独立新 session，源会话保持不动。
								</p>
								<p className="rounded border border-border bg-surface-1/80 px-2.5 py-2 text-[11px] leading-4 text-text-secondary">
									<strong className="text-text-primary">{agentDisplayLabel} 行为：</strong>
									{getHarnessForkDetail(initializableAgentId)}
								</p>
							</div>
							<div
								className={cn(
									"flex items-center justify-between pt-1 text-[11px] font-medium",
									supportsFork ? "text-accent" : "text-text-tertiary",
								)}
							>
								<span>
									{!supportsFork
										? "Cursor 暂不支持原生 Fork"
										: confirmedReuseMode === "fork_existing_session"
											? "当前已选：Fork"
											: "选择 Fork"}
								</span>
								{confirmedReuseMode === "fork_existing_session" ? <Check size={14} /> : null}
							</div>
						</button>
					</div>
				</DialogBody>
				<DialogFooter className="items-center justify-between">
					{reuseModeDialogState.origin === "new_session_selection" ? (
						<>
							<span className="mr-auto text-[11px] text-text-secondary">
								关闭弹窗后也可在「会话上下文」高亮选择框内完成选择。
							</span>
							<Button size="sm" variant="default" onClick={clearSessionInitializationSelection}>
								清除 Session ID
							</Button>
						</>
					) : (
						<>
							<span className="mr-auto text-[11px] text-text-secondary">点击上方卡片可立即切换复用方式。</span>
							<Button
								size="sm"
								variant="default"
								onClick={() => setReuseModeDialogState((current) => ({ ...current, open: false }))}
							>
								保持当前选择
							</Button>
						</>
					)}
				</DialogFooter>
			</Dialog>
		</div>
	);
}
