// Frontend facade for task-scoped runtime actions.
// It owns how the board and detail view start, stop, resize, and route task
// sessions across native Cline and PTY-backed agents.
import { isNativeChatTransport } from "@runtime-agent-session-transport-selection";
import { resolveMainTaskConversationSessionId } from "@runtime-session-activity";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useRef } from "react";

import { notifyError } from "@/components/app-toaster";
import { selectNewestTaskSessionSummary } from "@/hooks/select-newest-task-session-summary";
import {
	type AgentConversationChatActionResult,
	type SendAgentConversationChatMessageOptions,
	useAgentConversationChatRuntimeActions,
} from "@/hooks/use-agent-conversation-chat-runtime-actions";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeAgentId,
	RuntimeTaskChatMessage,
	RuntimeTaskSessionSummary,
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeTaskWorktreeMode,
	RuntimeWorktreeDeleteResponse,
	RuntimeWorktreeEnsureResponse,
} from "@/runtime/types";
import { resolveAgentTerminalGeometryForTaskSessionSpawn } from "@/terminal/agent-terminal-geometry-for-task-session-spawn";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import type { SendTerminalInputOptions } from "@/terminal/terminal-input";
import type { BoardCard } from "@/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

interface UseTaskSessionsInput {
	currentProjectId: string | null;
	setSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
}

interface EnsureTaskWorkspaceResult {
	ok: boolean;
	message?: string;
	response?: Extract<RuntimeWorktreeEnsureResponse, { ok: true }>;
}

interface SendTaskSessionInputOptions extends SendTerminalInputOptions {
	requireTerminalPasteSuccess?: boolean;
}

interface SendTaskSessionInputResult {
	ok: boolean;
	message?: string;
}

interface StartTaskSessionResult {
	ok: boolean;
	message?: string;
	taskConversationSessionId?: string;
}

export interface CreateTaskConversationSessionInput {
	task: BoardCard;
	agentId: RuntimeAgentId;
	sessionRole?: "by_the_way" | "task_collaborator";
	initialUserQuestion: string;
	contextSource: "started_from_scratch" | "forked_from_main_current_turn";
	expectedTaskIncarnationCreatedAtEpochMs?: number;
	contextSourceTaskConversationSessionId?: string;
	mainSessionOriginTurnNumber: number;
	mainSessionOriginUserMessagePreview: string | null;
}

function logTaskSessionStartClientFailure(input: {
	workspaceId: string;
	taskId: string;
	elapsedMs: number;
	error: string;
}): void {
	console.error(
		[
			"[task-session-start-client]",
			`workspaceId=${input.workspaceId}`,
			`taskId=${input.taskId}`,
			`elapsedMs=${input.elapsedMs}`,
			`error=${JSON.stringify(input.error)}`,
		].join(" "),
	);
}

export interface UseTaskSessionsResult {
	actOnAutomaticFailureContinuation: (
		taskId: string,
		episodeId: string,
		action: "retry_now" | "cancel",
	) => Promise<boolean>;
	upsertSession: (summary: RuntimeTaskSessionSummary) => void;
	ensureTaskWorkspace: (task: BoardCard) => Promise<EnsureTaskWorkspaceResult>;
	// 只做全新开局。续跑既有对话（Done 重开、重启终端、陈旧会话自动续跑）各有服务端入口，由服务端判定续跑成因。
	startTaskSession: (task: BoardCard, intent?: "restart_native_chat") => Promise<StartTaskSessionResult>;
	createTaskConversationSession: (input: CreateTaskConversationSessionInput) => Promise<StartTaskSessionResult>;
	stopTaskSession: (taskId: string) => Promise<AgentConversationChatActionResult>;
	// 手动「移至 Review」：把一个停在 agent 回合的终端 agent 任务翻入「等人审查」回合（不杀进程）。
	// 即时更新会话摘要，实际列位置以服务端看板为准。
	transitionTaskToReview: (taskId: string) => Promise<boolean>;
	// 手动「立即续跑」：对一组正在连接重试的任务各注入一次续跑。返回实际触发的任务 id。
	continueConnectionRetrySessions: (taskIds: string[]) => Promise<string[]>;
	// 手动「移出列表 / 停止重试」：把一组任务从自动续跑重试列表里移出。返回实际移出的任务 id。
	dismissConnectionRetrySessions: (taskIds: string[]) => Promise<string[]>;
	sendTaskSessionInput: (
		taskId: string,
		text: string,
		options?: SendTaskSessionInputOptions,
	) => Promise<SendTaskSessionInputResult>;
	sendTaskChatMessage: (
		taskId: string,
		text: string,
		options?: SendAgentConversationChatMessageOptions,
	) => Promise<AgentConversationChatActionResult>;
	abortTaskChatTurn: (taskId: string) => Promise<AgentConversationChatActionResult>;
	cancelTaskChatTurn: (taskId: string) => Promise<AgentConversationChatActionResult>;
	resolveTaskAgentUserDecision: (
		taskId: string,
		decisionId: string,
		optionId: string | null,
		answers?: Record<string, string[]>,
	) => Promise<AgentConversationChatActionResult>;
	fetchTaskChatMessages: (taskId: string) => Promise<RuntimeTaskChatMessage[] | null>;
	cleanupTaskWorkspace: (
		taskId: string,
		worktreeMode?: RuntimeTaskWorktreeMode,
	) => Promise<RuntimeWorktreeDeleteResponse | null>;
	fetchTaskWorkspaceInfo: (task: BoardCard) => Promise<RuntimeTaskWorkspaceInfoResponse | null>;
}

export function useTaskSessions({ currentProjectId, setSessions }: UseTaskSessionsInput): UseTaskSessionsResult {
	/*
		This merge needs to stay monotonic.

		We chased a nasty terminal bug where Home and Detail panes would appear to
		clear themselves right after starting a task or shell command. The actual
		sequence was:

		1. A new live session started and the terminal correctly saw a new startedAt.
		2. usePersistentTerminalSession reset the xterm instance for the new session.
		3. A stale summary from an older interrupted session was replayed back into
		   React state from workspace hydration or the persistent terminal cache.
		4. That older summary overwrote the newer running one.
		5. The UI then bounced between old and new session identities, causing extra
		   cleanup, remount, and reset cycles that looked like the terminal output
		   had vanished.

		Because of that, every task/session summary write here must prefer the
		newest summary and ignore older ones. If this ever becomes a plain
		last-write-wins assignment again, the "terminal randomly clears out"
		regression is very likely to come back.
	*/
	const upsertSession = useCallback(
		(summary: RuntimeTaskSessionSummary) => {
			setSessions((current) => {
				const previousSummary = current[summary.taskId] ?? null;
				const newestSummary = selectNewestTaskSessionSummary(previousSummary, summary);
				if (newestSummary !== summary) {
					return current;
				}
				return {
					...current,
					[summary.taskId]: newestSummary,
				};
			});
		},
		[setSessions],
	);
	// 请求发出后切了项目：响应里的 summary 属于上一个项目，不能并进当前项目的 sessions——
	// 否则它会随下一次整板保存写进当前项目的 sessions.json（cf427 的跨项目串写）。
	const latestCurrentProjectIdRef = useRef(currentProjectId);
	latestCurrentProjectIdRef.current = currentProjectId;
	const upsertSessionUnlessProjectSwitchedSinceRequest = useCallback(
		(requestProjectId: string, summary: RuntimeTaskSessionSummary) => {
			if (latestCurrentProjectIdRef.current !== requestProjectId) {
				return;
			}
			upsertSession(summary);
		},
		[upsertSession],
	);
	const {
		sendTaskChatMessage,
		loadTaskChatMessages: fetchTaskChatMessages,
		abortTaskChatTurn,
		cancelTaskChatTurn,
		resolveTaskAgentUserDecision,
	} = useAgentConversationChatRuntimeActions({
		currentProjectId,
		onSessionSummary: upsertSession,
	});

	const ensureTaskWorkspace = useCallback(
		async (task: BoardCard): Promise<EnsureTaskWorkspaceResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.workspace.ensureWorktree.mutate({
					taskId: task.id,
					baseRef: task.baseRef,
					...(task.worktreeMode ? { worktreeMode: task.worktreeMode } : {}),
				});
				if (!payload.ok) {
					return {
						ok: false,
						message: payload.error ?? "Worktree setup failed.",
					};
				}
				return { ok: true, response: payload };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, message };
			}
		},
		[currentProjectId],
	);

	const startTaskSession = useCallback(
		async (task: BoardCard, intent?: "restart_native_chat"): Promise<StartTaskSessionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			const startRequestSentAt = Date.now();
			try {
				const restart = intent === "restart_native_chat";
				const transport = task.resumeSessionTransport ?? task.initialSessionTransport;
				const agentId = restart ? (task.mostRecentlyLaunchedAgentSessionAgentId ?? task.agentId) : task.agentId;
				if (
					restart &&
					(!isNativeChatTransport(agentId, transport) || resolveMainTaskConversationSessionId(task) !== task.id)
				) {
					return { ok: false, message: "当前任务不支持恢复原生主会话。" };
				}
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				// 估算口径（实测几何优先、否则按持久化面板宽度并以窗口宽度为上界）见该函数注释；经 taskCardAction
				// 起会话的路径共用同一份。
				const geometry = restart ? undefined : resolveAgentTerminalGeometryForTaskSessionSpawn(task.id);
				const payload = await trpcClient.runtime.startTaskSession.mutate({
					taskId: task.id,
					// 显式 Restart 才可解除 Stop，必须续接原线程，绝不重投初始提示词和图片。
					...(restart
						? {
								prompt: "",
								requestedAgentSessionTransport: transport,
								priorAgentConversationResumption: {
									resumptionCause: "user_requested_agent_session_restart" as const,
								},
							}
						: { prompt: task.prompt.trim(), images: task.images }),
					taskTitle: task.title,
					startInPlanMode: task.startInPlanMode,
					taskAgentPermissionMode: task.taskAgentPermissionMode,
					// 会话模式是「下次启动生效」的卡片声明（蓝图 §A.1）：本条就是一次启动，
					// 从卡片原值显式回填；漏传 = 服务端静默掉回 operational 缺省。
					taskConversationMode: task.taskConversationMode,
					baseRef: task.baseRef,
					...(geometry ? { cols: geometry.cols, rows: geometry.rows } : {}),
					agentId,
					codexReasoningEffortOverride: task.codexReasoningEffortOverride,
					terminalAgentModelOverrideSettings: task.terminalAgentModelOverrideSettings,
					...(task.parentSessionId ? { parentSessionId: task.parentSessionId } : {}),
					...(task.taskAgentSessionInitialization
						? { taskAgentSessionInitialization: task.taskAgentSessionInitialization }
						: {}),
					...(task.worktreeMode ? { worktreeMode: task.worktreeMode } : {}),
					...(task.prepFilePath ? { prepFilePath: task.prepFilePath } : {}),
				});
				if (!payload.ok || !payload.summary) {
					const message = payload.error ?? "Task session start failed.";
					logTaskSessionStartClientFailure({
						workspaceId: currentProjectId,
						taskId: task.id,
						elapsedMs: Date.now() - startRequestSentAt,
						error: message,
					});
					return {
						ok: false,
						message,
					};
				}
				upsertSessionUnlessProjectSwitchedSinceRequest(currentProjectId, payload.summary);
				return { ok: true };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logTaskSessionStartClientFailure({
					workspaceId: currentProjectId,
					taskId: task.id,
					elapsedMs: Date.now() - startRequestSentAt,
					error: message,
				});
				return { ok: false, message };
			}
		},
		[currentProjectId, upsertSessionUnlessProjectSwitchedSinceRequest],
	);

	const stopTaskSession = useCallback(
		async (taskId: string): Promise<AgentConversationChatActionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "请先选择项目。" };
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const result = await trpcClient.runtime.stopTaskSession.mutate({ taskId });
				if (result.summary) upsertSessionUnlessProjectSwitchedSinceRequest(currentProjectId, result.summary);
				return result.ok ? { ok: true } : { ok: false, message: result.error ?? "无法停止会话。" };
			} catch (error) {
				return { ok: false, message: error instanceof Error ? error.message : String(error) };
			}
		},
		[currentProjectId, upsertSessionUnlessProjectSwitchedSinceRequest],
	);

	const sideSessionCreationRequestsRef = useRef(new Map<string, { fingerprint: string; idempotencyKey: string }>());
	const createTaskConversationSession = useCallback(
		async (input: CreateTaskConversationSessionInput): Promise<StartTaskSessionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			const sessionRole = input.sessionRole ?? "by_the_way";
			const request = {
				taskId: input.task.id,
				sessionRole,
				agentId: input.agentId,
				contextSource:
					input.contextSource === "started_from_scratch" ? ("fresh" as const) : ("current_main" as const),
				initialMessage: input.initialUserQuestion.trim(),
				startInPlanMode: false,
				expectedTaskIncarnationCreatedAtEpochMs: input.task.createdAt,
				creationReason: "用户在 Sessions 中创建侧会话",
				...(input.expectedTaskIncarnationCreatedAtEpochMs !== undefined
					? { expectedTaskIncarnationCreatedAtEpochMs: input.expectedTaskIncarnationCreatedAtEpochMs }
					: {}),
				...(input.contextSourceTaskConversationSessionId
					? { contextSourceTaskConversationSessionId: input.contextSourceTaskConversationSessionId }
					: {}),
				creatorTaskConversationSessionId:
					input.contextSourceTaskConversationSessionId ?? resolveMainTaskConversationSessionId(input.task),
			};
			const fingerprint = JSON.stringify(request);
			const previous = sideSessionCreationRequestsRef.current.get(input.task.id);
			const idempotencyKey =
				previous?.fingerprint === fingerprint
					? previous.idempotencyKey
					: createRandomUuidV4WithInsecureContextFallback();
			sideSessionCreationRequestsRef.current.set(input.task.id, { fingerprint, idempotencyKey });
			try {
				const geometry = resolveAgentTerminalGeometryForTaskSessionSpawn(input.task.id);
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.createTaskConversationSession.mutate({
					...request,
					idempotencyKey,
					cols: geometry.cols,
					rows: geometry.rows,
				});
				if (!payload.ok || !payload.summary) {
					return { ok: false, message: payload.error ?? payload.creation?.notice ?? "无法创建会话。" };
				}
				upsertSessionUnlessProjectSwitchedSinceRequest(currentProjectId, payload.summary);
				sideSessionCreationRequestsRef.current.delete(input.task.id);
				return {
					ok: true,
					taskConversationSessionId: payload.creation?.taskConversationSessionId ?? payload.summary.taskId,
				};
			} catch (error) {
				return { ok: false, message: error instanceof Error ? error.message : String(error) };
			}
		},
		[currentProjectId, upsertSessionUnlessProjectSwitchedSinceRequest],
	);

	const transitionTaskToReview = useCallback(
		async (taskId: string): Promise<boolean> => {
			if (!currentProjectId) {
				return false;
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.transitionTaskToReview.mutate({ taskId });
				if (payload.ok && payload.summary) {
					// 即时显示新回合，移列由运行时负责。
					upsertSessionUnlessProjectSwitchedSinceRequest(currentProjectId, payload.summary);
				}
				return payload.ok;
			} catch {
				return false;
			}
		},
		[currentProjectId, upsertSessionUnlessProjectSwitchedSinceRequest],
	);

	const actOnAutomaticFailureContinuation = useCallback(
		async (taskId: string, episodeId: string, action: "retry_now" | "cancel") => {
			if (!currentProjectId) return false;
			try {
				return (
					await getRuntimeTrpcClient(currentProjectId).runtime.actOnAutomaticFailureContinuation.mutate({
						taskId,
						episodeId,
						action,
					})
				).ok;
			} catch {
				return false;
			}
		},
		[currentProjectId],
	);

	const continueConnectionRetrySessions = useCallback(
		async (taskIds: string[]): Promise<string[]> => {
			if (!currentProjectId || taskIds.length === 0) {
				return [];
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.continueConnectionRetrySessions.mutate({ taskIds });
				return payload.ok ? payload.triggeredTaskIds : [];
			} catch {
				// 续跑是尽力而为：失败不阻断 UI。
				return [];
			}
		},
		[currentProjectId],
	);

	const dismissConnectionRetrySessions = useCallback(
		async (taskIds: string[]): Promise<string[]> => {
			if (!currentProjectId || taskIds.length === 0) {
				return [];
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.dismissConnectionRetrySessions.mutate({ taskIds });
				return payload.ok ? payload.dismissedTaskIds : [];
			} catch {
				// 移出是尽力而为：失败不阻断 UI（后端广播才是 UI 的真相来源）。
				return [];
			}
		},
		[currentProjectId],
	);

	const sendTaskSessionInput = useCallback(
		async (
			taskId: string,
			text: string,
			options?: SendTaskSessionInputOptions,
		): Promise<SendTaskSessionInputResult> => {
			const appendNewline = options?.appendNewline ?? true;
			const controller = options?.preferTerminal === false ? null : getTerminalController(taskId);
			if (options?.mode === "paste") {
				if (!appendNewline && controller?.paste(text)) {
					return { ok: true };
				}
				// 仅填入时，正文换行不能回落为可能提交的原始 PTY 输入。程序化发送仍保留原有回退。
				if (options.requireTerminalPasteSuccess) {
					return { ok: false, message: "Could not paste into the task input. Open its terminal and try again." };
				}
			}
			if (controller) {
				const sent = controller.input(appendNewline ? `${text}\n` : text);
				if (sent) {
					return { ok: true };
				}
			}
			if (options?.requireTerminalInputSuccess) {
				return { ok: false, message: "终端已断开，未发送输入。" };
			}
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.sendTaskSessionInput.mutate({
					taskId,
					text,
					appendNewline,
				});
				if (!payload.ok) {
					const errorMessage = payload.error || "Task session input failed.";
					return { ok: false, message: errorMessage };
				}
				if (payload.summary) {
					upsertSessionUnlessProjectSwitchedSinceRequest(currentProjectId, payload.summary);
				}
				return { ok: true };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, message };
			}
		},
		[currentProjectId, upsertSessionUnlessProjectSwitchedSinceRequest],
	);

	const cleanupTaskWorkspace = useCallback(
		async (taskId: string, worktreeMode?: RuntimeTaskWorktreeMode): Promise<RuntimeWorktreeDeleteResponse | null> => {
			if (!currentProjectId) {
				return null;
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.workspace.deleteWorktree.mutate({
					taskId,
					...(worktreeMode ? { worktreeMode } : {}),
				});
				if (!payload.ok) {
					const message = payload.error ?? "Could not clean up task workspace.";
					console.error(`[cleanupTaskWorkspace] ${message}`);
					return null;
				}
				return payload;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[cleanupTaskWorkspace] ${message}`);
				return null;
			}
		},
		[currentProjectId],
	);

	const fetchTaskWorkspaceInfo = useCallback(
		async (task: BoardCard): Promise<RuntimeTaskWorkspaceInfoResponse | null> => {
			if (!currentProjectId) {
				return null;
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				return await trpcClient.workspace.getTaskContext.query({
					taskId: task.id,
					baseRef: task.baseRef,
					...(task.worktreeMode ? { worktreeMode: task.worktreeMode } : {}),
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notifyError(message);
				return null;
			}
		},
		[currentProjectId],
	);

	return {
		upsertSession,
		ensureTaskWorkspace,
		startTaskSession,
		createTaskConversationSession,
		stopTaskSession,
		transitionTaskToReview,
		actOnAutomaticFailureContinuation,
		continueConnectionRetrySessions,
		dismissConnectionRetrySessions,
		sendTaskSessionInput,
		sendTaskChatMessage,
		abortTaskChatTurn,
		cancelTaskChatTurn,
		resolveTaskAgentUserDecision,
		fetchTaskChatMessages,
		cleanupTaskWorkspace,
		fetchTaskWorkspaceInfo,
	};
}
