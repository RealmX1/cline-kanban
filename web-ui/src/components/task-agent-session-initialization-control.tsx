import * as Popover from "@radix-ui/react-popover";
import { GitFork, History, LoaderCircle, RefreshCw, Search } from "lucide-react";
import { type KeyboardEvent, type ReactElement, useCallback, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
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

function isSessionInitializableAgentId(
	agentId: RuntimeAgentId | null | undefined,
): agentId is RuntimeTaskAgentSessionInitialization["sourceAgentId"] {
	return agentId === "claude" || agentId === "codex" || agentId === "cursor" || agentId === "antigravity";
}

export function TaskAgentSessionInitializationControl({
	agentId,
	defaultAgentId,
	workspaceId,
	value,
	onChange,
	onAgentIdChange,
	initialSessionSearchScope = "current_repository",
	initialSessionSearchQuery = "",
}: {
	agentId: RuntimeAgentId | undefined;
	defaultAgentId: RuntimeAgentId | null | undefined;
	workspaceId: string | null;
	value: RuntimeTaskAgentSessionInitialization | undefined;
	onChange: (value: RuntimeTaskAgentSessionInitialization | undefined) => void;
	onAgentIdChange: (value: RuntimeAgentId | undefined) => void;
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
	const [selectedReuseMode, setSelectedReuseMode] = useState<RuntimeTaskAgentSessionInitializationReuseMode>(
		value?.sourceSessionReuseMode ?? "resume_existing_session",
	);
	const previousValueRef = useRef<RuntimeTaskAgentSessionInitialization | undefined>(value);
	const previousEffectiveAgentIdRef = useRef<RuntimeAgentId | null | undefined>(effectiveAgentId);
	const clearingViaInputRef = useRef(false);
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
		setSessionIdInputValue(value?.sourceSessionId ?? "");
	}, [value?.sourceSessionId]);

	useEffect(() => {
		const previousValue = previousValueRef.current;
		previousValueRef.current = value;
		if (value?.sourceSessionReuseMode) {
			clearingViaInputRef.current = false;
			setSelectedReuseMode(value.sourceSessionReuseMode);
			return;
		}
		if (previousValue !== undefined && value === undefined) {
			if (clearingViaInputRef.current) {
				clearingViaInputRef.current = false;
				return;
			}
			setSelectedReuseMode("resume_existing_session");
		}
	}, [value]);

	useEffect(() => {
		const previousAgentId = previousEffectiveAgentIdRef.current;
		previousEffectiveAgentIdRef.current = effectiveAgentId;
		if (previousAgentId !== effectiveAgentId) {
			clearingViaInputRef.current = false;
			setSelectedReuseMode(
				value && value.sourceAgentId === effectiveAgentId
					? value.sourceSessionReuseMode
					: "resume_existing_session",
			);
		}
		// 仅在有效 Agent 已知且与已有会话初始化不匹配时清理；旧远端未通告默认 Agent（effectiveAgentId 为空）时不误清已保存配置。
		if (value && effectiveAgentId && value.sourceAgentId !== effectiveAgentId) {
			onChange(undefined);
			setSessionIdInputValue("");
			setShowValidationError(false);
		}
	}, [effectiveAgentId, onChange, value]);

	useEffect(() => {
		if (!supportsFork && selectedReuseMode !== "resume_existing_session") {
			setSelectedReuseMode("resume_existing_session");
		}
	}, [selectedReuseMode, supportsFork]);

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
							setShowValidationError(false);
						}}
					>
						清除
					</button>
				</div>
			</div>
		);
	}

	const effectiveReuseMode: RuntimeTaskAgentSessionInitializationReuseMode = supportsFork
		? (value?.sourceSessionReuseMode ?? selectedReuseMode)
		: "resume_existing_session";

	const commitSessionId = (
		sourceSessionId: string,
		sourceSessionWorkingDirectoryPath?: string,
		codexConversationStorageHomeDirectoryPath?: string,
	): void => {
		onAgentIdChange(initializableAgentId);
		onChange({
			sourceAgentId: initializableAgentId,
			sourceSessionId,
			sourceSessionReuseMode: effectiveReuseMode,
			...(sourceSessionWorkingDirectoryPath ? { sourceSessionWorkingDirectoryPath } : {}),
			...(codexConversationStorageHomeDirectoryPath ? { codexConversationStorageHomeDirectoryPath } : {}),
		});
		setShowValidationError(false);
	};

	const updateSessionId = (nextRawValue: string): void => {
		setSessionIdInputValue(nextRawValue);
		const sourceSessionId = nextRawValue.trim();
		if (!sourceSessionId) {
			if (value !== undefined) {
				clearingViaInputRef.current = true;
			}
			onChange(undefined);
			setShowValidationError(false);
			return;
		}
		clearingViaInputRef.current = false;
		if (!SESSION_UUID_PATTERN.test(sourceSessionId)) {
			return;
		}
		commitSessionId(sourceSessionId);
	};

	const updateReuseMode = (sourceSessionReuseMode: RuntimeTaskAgentSessionInitializationReuseMode): void => {
		if (sourceSessionReuseMode === "fork_existing_session" && !supportsFork) {
			return;
		}
		setSelectedReuseMode(sourceSessionReuseMode);
		if (!value) {
			return;
		}
		onChange({ ...value, sourceSessionReuseMode });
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
			return;
		}
		const nextMode: RuntimeTaskAgentSessionInitializationReuseMode =
			effectiveReuseMode === "resume_existing_session" ? "fork_existing_session" : "resume_existing_session";
		updateReuseMode(nextMode);
		const targetRef = nextMode === "resume_existing_session" ? resumeRadioRef : forkRadioRef;
		targetRef.current?.focus();
	};

	const reuseModeHelpText =
		initializableAgentId === "cursor"
			? "Cursor resumes the original chat; Kanban copies its local chat store into the task workspace and leaves the source chat untouched. Native forking is unavailable for Cursor."
			: initializableAgentId === "antigravity"
				? effectiveReuseMode === "fork_existing_session"
					? "Google Antigravity creates an independent branch via ACP session/fork, leaving the source conversation untouched. Turn 1 typically does not reuse the parent session's prompt cache (normal caching resumes from turn 2)."
					: 'Google Antigravity resumes the selected conversation directly via --conversation, appending to the original session. Choose "Fork into a new session" above to branch without modifying the source conversation.'
				: initializableAgentId === "claude"
					? effectiveReuseMode === "fork_existing_session"
						? "Claude forks the selected session into a new independent session; Kanban links its transcript into the task workspace without modifying the source session."
						: 'Claude resumes the selected session directly; Kanban links its transcript into the task workspace. Choose "Fork into a new session" above to keep the source session independent.'
					: effectiveReuseMode === "fork_existing_session"
						? "Codex forks the selected session into a new independent session, leaving the source session untouched."
						: 'Codex resumes the original session directly. Choose "Fork into a new session" above to branch while keeping the source session independent.';

	const hasInvalidSessionId =
		sessionIdInputValue.trim().length > 0 && !SESSION_UUID_PATTERN.test(sessionIdInputValue.trim());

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
													key={`${session.sourceAgentId}:${session.sourceSessionId}`}
													onClick={() => {
														setSessionIdInputValue(session.sourceSessionId);
														commitSessionId(
															session.sourceSessionId,
															session.sessionWorkingDirectoryPath ?? undefined,
															session.codexConversationStorageHomeDirectoryPath,
														);
														setIsSessionBrowserOpen(false);
													}}
													className="block w-full border-b border-border px-3 py-2 text-left last:border-b-0 hover:bg-surface-3 focus:bg-surface-3 focus:outline-none"
												>
													<div className="flex items-center justify-between gap-3">
														<span className="truncate text-[12px] font-medium text-text-primary">
															{session.sessionTitle}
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
				<div>
					<span id={reuseBehaviorLabelId} className="mb-1 block text-[11px] text-text-secondary">
						Reuse behavior
					</span>
					<div
						role="radiogroup"
						aria-labelledby={reuseBehaviorLabelId}
						className="grid grid-cols-2 gap-2 max-sm:grid-cols-1"
					>
						<button
							ref={resumeRadioRef}
							type="button"
							role="radio"
							aria-checked={effectiveReuseMode === "resume_existing_session"}
							tabIndex={effectiveReuseMode === "resume_existing_session" ? 0 : -1}
							onClick={() => updateReuseMode("resume_existing_session")}
							onKeyDown={handleReuseModeKeyDown}
							className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus ${
								effectiveReuseMode === "resume_existing_session"
									? "border-accent bg-accent/10 text-text-primary"
									: "border-border bg-surface-1 text-text-secondary hover:border-border-bright hover:text-text-primary"
							}`}
						>
							<span
								aria-hidden="true"
								className={`mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border ${
									effectiveReuseMode === "resume_existing_session" ? "border-accent" : "border-border-bright"
								}`}
							>
								{effectiveReuseMode === "resume_existing_session" ? (
									<span className="size-1.5 rounded-full bg-accent" />
								) : null}
							</span>
							<span className="min-w-0 flex-1">
								<span className="flex flex-wrap items-center gap-1.5 text-[12px] font-medium leading-4">
									<span>Resume existing session</span>
									<span className="rounded bg-surface-3 px-1 py-0.5 text-[10px] font-normal text-text-secondary">
										Default
									</span>
								</span>
								<span className="mt-0.5 block text-[11px] leading-4 text-text-secondary">
									{initializableAgentId === "cursor"
										? "Copies local chat store into workspace"
										: "Continues the original session directly"}
								</span>
							</span>
						</button>
						<button
							ref={forkRadioRef}
							type="button"
							role="radio"
							aria-checked={effectiveReuseMode === "fork_existing_session"}
							tabIndex={supportsFork && effectiveReuseMode === "fork_existing_session" ? 0 : -1}
							disabled={!supportsFork}
							onClick={() => updateReuseMode("fork_existing_session")}
							onKeyDown={handleReuseModeKeyDown}
							className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus ${
								!supportsFork
									? "cursor-not-allowed border-border bg-surface-1/60 text-text-tertiary opacity-65"
									: effectiveReuseMode === "fork_existing_session"
										? "border-accent bg-accent/10 text-text-primary"
										: "border-border bg-surface-1 text-text-secondary hover:border-border-bright hover:text-text-primary"
							}`}
						>
							<span
								aria-hidden="true"
								className={`mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border ${
									effectiveReuseMode === "fork_existing_session" ? "border-accent" : "border-border-bright"
								}`}
							>
								{effectiveReuseMode === "fork_existing_session" ? (
									<span className="size-1.5 rounded-full bg-accent" />
								) : null}
							</span>
							<span className="min-w-0 flex-1">
								<span className="flex flex-wrap items-center gap-1 text-[12px] font-medium leading-4">
									<GitFork size={12} className="shrink-0" />
									<span>Fork into a new session</span>
								</span>
								<span className="mt-0.5 block text-[11px] leading-4 text-text-secondary">
									{!supportsFork ? "Unavailable for Cursor" : "Branches into an independent session"}
								</span>
							</span>
						</button>
					</div>
				</div>
			</div>
			<p className="mt-2 flex items-start gap-1.5 text-[11px] leading-4 text-text-secondary">
				<GitFork size={13} className="mt-0.5 shrink-0" />
				<span>{reuseModeHelpText}</span>
			</p>
		</div>
	);
}
