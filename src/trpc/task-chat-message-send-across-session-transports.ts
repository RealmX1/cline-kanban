import { currentNativeChatSwitch } from "../agent-conversation/native-chat-switch-guard";
import { assertRuntimeAgentIsNotRetired, isLocalNativeChatSession } from "../core/agent-catalog";
import { HOME_AGENT_RETIRED_EXECUTION_ERROR, isHomeAgentSessionId } from "../core/home-agent-session";
import { isIncompatibleGitAction, LEGACY_GIT_ACTION_MESSAGE } from "../core/retired-auto-review";
import { isRetiredRvfAutomaticMessageSource } from "../core/retired-message-delivery-history";
import { RUNTIME_BOUND_KANBAN_CLI_SHELL_COMMAND_PREFIX } from "../core/runtime-bound-kanban-cli-executable";
import type { TaskChatDeliveryWriteValidator } from "../core/task-chat-delivery-write-validation";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { publicMainRef } from "../cross-device-sync/public-first";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
// ACP（stdio 子进程）与终端 PTY 的统一发送出口。
//
// 人类聊天与后台任务消息共用此出口：
// 排队投递 dispatcher 由「agent 这一轮结束」的边沿驱动，手上没有 TRPC 请求，而 `createRuntimeApi`
// 是**每请求**新建的（`src/server/runtime-server.ts` 的 `createTrpcContext`）。要让 dispatcher 与
// 人类聊天、后台任务消息 共用同一条投递语义，出口必须先从请求作用域里拿出来。

import type { AcpTaskSessionService } from "../acp-client-session/acp-task-session-service";
import {
	NativeIndependentUserTurnDeliveryError,
	NativeIndependentUserTurnMessageAlreadyAccepted,
	NativeIndependentUserTurnSubmissionRecoverySuspended,
} from "../codex-native-session-protocol/native-independent-user-turn-delivery-gate";
import type { RuntimeConfigState } from "../config/runtime-config";
import { isStructuredConversationSession } from "../core/agent-catalog";
import type {
	MessageProvenance,
	NativeInputAcceptance,
	RuntimeTaskChatMessage,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	TerminalDeliveryReceipt,
} from "../core/api-contract";
import { terminalDeliveryReceiptSchema } from "../core/api-contract";
import { parseTaskChatSendRequest } from "../core/api-validation";
import { deliveredMessageText, messageContextPrefix } from "../core/managed-task-prompt-delivery";
import {
	getTaskMessageInjectionLedgerPath,
	recordTaskMessageTerminalDeliveryOutcome,
} from "../core/task-message-injection-ledger";
import {
	beginManagedTaskPromptDelivery,
	buildManagedTaskPromptDeliveryOrigin,
	settleManagedTaskPromptDeliveryWithoutBlocking,
} from "../state/managed-task-prompt-delivery-coordinator";
import { getThisRuntimeProcessInstanceId } from "../state/runtime-process-instance-heartbeat-registry";
import { getWorkspaceDirectoryPath } from "../state/workspace-state";
import { recordTaskIncidentEvents } from "../task-incident-event-archive/task-incident-event-recording";
import { CLAUDE_INBOX_DELIVERY_ENABLED } from "../terminal/claude-inbox-delivery";
import type { TaskChatInputDeliveryOutcomeObserver, TerminalSessionManager } from "../terminal/session-manager";
import { stashTaskTerminalInputBoxIntoPromptLibrary } from "../terminal/stash-task-terminal-input-box-into-prompt-library";
import { runGit } from "../workspace/git-utils";
import type { RuntimeTrpcWorkspaceScope } from "./app-router";

export interface SendTaskChatMessageAcrossSessionTransportsDependencies {
	// 真实 runtime 启用；裸 transport 单测不读写用户的持久工作区。
	recordManagedTaskPromptDeliveries?: boolean;
	onStartupWireSha256?: (digest: string) => void;
	provenance?: MessageProvenance;
	contextPrefix?: string;
	displayText?: string;
	targetTaskCreatedAt?: number;
	managedTerminalDeliveryCancellationKey?: string;
	getScopedTerminalManager: (scope: RuntimeTrpcWorkspaceScope) => Promise<TerminalSessionManager>;
	getScopedAcpTaskSessionService: (scope: RuntimeTrpcWorkspaceScope) => Promise<AcpTaskSessionService>;
	loadScopedRuntimeConfig: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeConfigState>;
	broadcastTaskChatCleared?: (workspaceId: string, taskId: string) => void;
	// 进程内回执：PTY 分支同步只返回
	// accepted_pending_submit_confirmation，真实终态只经这个 observer 回来。排队投递 dispatcher 靠它
	// 把一条队列条目从 handed_to_transport 结算掉。它是函数级依赖，**不进**请求 schema——
	// 跨进程调用方（CLI）没有也不该有这个能力。
	onProgrammaticTerminalDeliverySettled?: TaskChatInputDeliveryOutcomeObserver;
	// 即时投递默认由出口回写账本；排队投递必须先在队列锁内核验当前尝试，再由存储层镜像有效终态。
	// 不能用锁外查询托管者代替此归属：查完后旧 transport 仍可能失去托管权。
	programmaticTerminalDeliveryReceiptPersistenceOwner?: "task_chat_transport" | "queued_task_prompt_delivery_store";
	// 任务级 CLI 回执仍按宿主卡寻址；实际投递可以是交接后的独立主会话。
	programmaticInjectionLedgerTaskId?: string;
	// 领域级投递授权在受理前与每次实际终端写入前重读，覆盖持久队列已交给 transport 的停止竞争。
	validateBeforeTerminalWrite?: TaskChatDeliveryWriteValidator;
	preserveExistingComposerDraft?: boolean;
	owningCommandExecutionId?: string;
	programmaticSubmissionAttemptId?: string;
	// 只接受队列托管者核验后的真人排队时间。浏览器和 CLI 均不能从请求正文传入。
	humanQueuedAt?: number;
}

function buildTerminalTaskChatDeliveryMessage(input: {
	taskId: string;
	text: string;
	source?: string;
	idempotencyKey?: string;
	promptSha256?: string;
}): RuntimeTaskChatMessage {
	const messageId = input.idempotencyKey
		? `terminal:${input.taskId}:${input.idempotencyKey}`
		: `terminal:${input.taskId}:${Date.now()}`;
	return {
		id: messageId,
		role: "user",
		content: input.text,
		createdAt: Date.now(),
		meta: {
			messageKind: "terminal-input",
			source: input.source ?? null,
			idempotencyKey: input.idempotencyKey ?? null,
			promptSha256: input.promptSha256 ?? null,
		},
	};
}

// 注入账本的终态结果写入失败：此前被 `.catch(() => {})` 吞掉，启动清扫随后会把仍 pending 的记录判成失败，
// 于是实际已送达的消息事后显示为「失败」，而真实结果一条记录都没留下。这里把真实结果写进任务告警档案，
// 并留一行 stderr 由运行时镜像落盘。
function reportTaskMessageInjectionOutcomePersistenceFailure(input: {
	workspaceId: string;
	taskId: string;
	conversationSessionId: string;
	idempotencyKey: string;
	outcomeStatus: string;
	error: unknown;
}): void {
	const errorMessage = input.error instanceof Error ? input.error.message : String(input.error);
	try {
		process.stderr.write(
			`[warn] [task-message-injection-ledger] outcome_persistence_failed workspaceId=${input.workspaceId} taskId=${input.taskId} idempotencyKey=${input.idempotencyKey} outcome=${input.outcomeStatus} error=${JSON.stringify(errorMessage)}\n`,
		);
	} catch {
		// 诊断输出失败不影响投递本身。
	}
	void recordTaskIncidentEvents([
		{
			occurredAt: Date.now(),
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			conversationSessionId: input.conversationSessionId,
			runtimeSessionIncarnationId: null,
			agentId: null,
			source: "explicit",
			kind: "task_message_injection_outcome_persistence_failed",
			severity: "warning",
			code: input.outcomeStatus,
			message: `程序化消息的真实投递结果为 ${input.outcomeStatus}，但写入注入账本失败；账本里这条记录之后可能被启动清扫误判为失败：${errorMessage}`,
			details: { idempotencyKey: input.idempotencyKey, outcomeStatus: input.outcomeStatus, errorMessage },
		},
	]);
}

export async function sendTaskChatMessageAcrossSessionTransports(
	deps: SendTaskChatMessageAcrossSessionTransportsDependencies,
	workspaceScope: RuntimeTrpcWorkspaceScope,
	input: RuntimeTaskChatSendRequest,
): Promise<RuntimeTaskChatSendResponse> {
	if (isHomeAgentSessionId(input.taskId) || isHomeAgentSessionId(input.targetTaskConversationSessionId))
		return {
			ok: false,
			summary: null,
			error: HOME_AGENT_RETIRED_EXECUTION_ERROR,
			terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
		};
	if (currentNativeChatSwitch(workspaceScope.workspaceId, input.targetTaskConversationSessionId ?? input.taskId))
		return { ok: false, summary: null, error: "界面切换中，请保留草稿，完成后再发送。" };
	const origin = input.deliveryOrigin;
	if (isIncompatibleGitAction(input))
		return {
			ok: false,
			summary: null,
			error: LEGACY_GIT_ACTION_MESSAGE,
			terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
		};
	if (origin?.messageType === "task_action" && (await publicMainRef(workspaceScope.workspacePath))) {
		// 统一看板会给标签添加设备及发起人前缀。仅接受已知的提交动作，旧模板正文一律不透传。
		const action = origin.sourceLabel?.split(" · ").at(-1);
		if (action !== "commit")
			return {
				ok: false,
				summary: null,
				error:
					action === "pr"
						? "Remote-first 项目禁止向 origin 推送任务分支，Open PR 已停用。"
						: "无法识别 Remote-first 任务操作，未投递。",
				terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
			};
		const { board } = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
		const card = board.columns
			.flatMap((column) => column.cards)
			.find((entry) => resolveMainTaskConversationSessionId(entry) === input.taskId);
		if (!card) return { ok: false, summary: null, error: "无法确认提交操作对应的主会话，未投递。" };
		let text =
			"在任务当前目录核对实际检出状态，仅在该目录提交已获批准的改动，保留其他修改。保持当前检出与任务原有基线，不切换分支、不吸收或交回 main、不推送、不调用同步技能、不自动结案。报告提交 SHA 与后续待办。";
		if (card.worktreeMode !== "inplace") {
			const branch = card.baseRef.trim().replace(/^refs\/heads\//, "");
			if (branch === "main") {
				text = `仅在当前任务工作树核对和提交已获批准的改动。禁止写本机 main、推送、调用旧同步技能或自动结案。提交后运行 ${RUNTIME_BOUND_KANBAN_CLI_SHELL_COMMAND_PREFIX} cross-device-sync sync-task prepare，报告固定候选和待发布范围，等待验证及明确发布授权。`;
			} else if (
				!branch.startsWith("refs/") &&
				/^[\w][\w./-]*$/.test(branch) &&
				(await runGit(workspaceScope.workspacePath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).ok
			) {
				// 显式的其他本地分支仍按原有内置流程落地，不使用客户端的自定义发布模板。
				const config = await deps.loadScopedRuntimeConfig(workspaceScope);
				text = config.commitPromptTemplateDefault.replaceAll("{{base_ref}}", branch);
			}
		}
		input = { ...input, text, images: [] };
	}
	if (isRetiredRvfAutomaticMessageSource(input.source))
		return {
			ok: false,
			summary: null,
			error: "旧 RVF 自动投递已退役，仅保留历史读取。",
			terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
		};
	if (!deps.recordManagedTaskPromptDeliveries || /^\/clear\s*$/i.test(input.text.trim()))
		return sendTaskChatMessageThroughSelectedTransport(deps, workspaceScope, input);
	try {
		parseTaskChatSendRequest(input);
		const acp = await deps.getScopedAcpTaskSessionService(workspaceScope);
		const terminal = await deps.getScopedTerminalManager(workspaceScope);
		const summary = acp.getSummary(input.taskId) ?? terminal.getSummary(input.taskId);
		assertRuntimeAgentIsNotRetired(summary?.agentId);
		if (!summary) {
			const persistedState = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
			const card = persistedState.board.columns
				.flatMap((column) => column.cards)
				.find((entry) => entry.id === input.taskId);
			assertRuntimeAgentIsNotRetired(persistedState.sessions[input.taskId]?.agentId ?? card?.agentId);
		}
		const registration = await beginManagedTaskPromptDelivery({
			workspaceId: workspaceScope.workspaceId,
			taskId: input.taskId,
			workspaceTaskId: summary?.taskConversationSessionMetadata?.workspaceTaskId,
			text: input.text,
			origin: buildManagedTaskPromptDeliveryOrigin(input),
			provenance: deps.provenance,
			targetTaskCreatedAt: deps.targetTaskCreatedAt,
			contextPrefix: deps.provenance && messageContextPrefix(input.text, deps.provenance, input.idempotencyKey),
			deliveryRequestId: input.deliveryRequestId,
			idempotencyKey: input.idempotencyKey,
			injectionLedgerTaskId: deps.programmaticInjectionLedgerTaskId,
			imageAttachments: input.images,
			summary,
			cancellationSupported:
				summary != null &&
				!isStructuredConversationSession(summary) &&
				summary.sessionTransport !== "in_process_cline_sdk",
		});
		const { handle, entry } = registration;
		if (!registration.newlyRegistered)
			return {
				ok: entry.deliveryState !== "settled_failed" && entry.deliveryState !== "cancelled",
				deliveryId: handle.deliveryId,
				summary: summary ?? null,
				message: buildTerminalTaskChatDeliveryMessage(input),
				terminalDelivery: terminalDeliveryReceiptSchema.parse(
					entry.managedDelivery?.terminalDeliveryReceipt ?? {
						status: "accepted_pending_submit_confirmation",
						reason: null,
					},
				),
			};
		const response = await sendTaskChatMessageThroughSelectedTransport(
			{
				...deps,
				managedTerminalDeliveryCancellationKey: input.idempotencyKey ?? handle.deliveryId,
				contextPrefix: entry.contextPrefix,
				displayText: entry.contextPrefix ? entry.text : undefined,
				onStartupWireSha256: handle.onStartupWireSha256,
				provenance: entry.provenance && {
					...entry.provenance,
					deliveryIds: [entry.queueEntryId],
					deliveryAttemptCount: entry.deliveryAttemptCount,
				},
				onProgrammaticTerminalDeliverySettled: (outcome) => {
					try {
						deps.onProgrammaticTerminalDeliverySettled?.(outcome);
					} finally {
						settleManagedTaskPromptDeliveryWithoutBlocking(handle, outcome);
					}
				},
			},
			workspaceScope,
			entry.contextPrefix ? { ...input, text: deliveredMessageText(entry) } : input,
		);
		if (response.terminalDelivery && response.terminalDelivery.status !== "accepted_pending_submit_confirmation")
			await handle.settle(response.terminalDelivery).catch(() => undefined);
		else if (!response.ok)
			await handle
				.settle({ status: "delivery_failed", reason: "no_active_terminal_session" }, response.error)
				.catch(() => undefined);
		return { ...response, deliveryId: handle.deliveryId };
	} catch (error) {
		return { ok: false, summary: null, error: error instanceof Error ? error.message : String(error) };
	}
}

async function sendTaskChatMessageThroughSelectedTransport(
	deps: SendTaskChatMessageAcrossSessionTransportsDependencies,
	workspaceScope: RuntimeTrpcWorkspaceScope,
	input: RuntimeTaskChatSendRequest,
): Promise<RuntimeTaskChatSendResponse> {
	try {
		const body = parseTaskChatSendRequest(input);
		const transportPersistsProgrammaticTerminalDeliveryReceipt =
			deps.programmaticTerminalDeliveryReceiptPersistenceOwner !== "queued_task_prompt_delivery_store";
		const acpTaskSessionService = await deps.getScopedAcpTaskSessionService(workspaceScope);
		// 同 getTaskChatMessages：按活会话盖的通道章分派，而不是「账本里有没有 entry」。
		const acpCurrentSummary = acpTaskSessionService.getSummary(body.taskId);
		if (isStructuredConversationSession(acpCurrentSummary)) {
			if (/^\/clear\s*$/i.test(body.text.trim())) {
				if (isLocalNativeChatSession(acpCurrentSummary))
					return { ok: false, summary: acpCurrentSummary, error: "原生对话不支持清除线程，请新建任务。" };
				const clearedSummary = await acpTaskSessionService.clearTaskSession(body.taskId);
				deps.broadcastTaskChatCleared?.(workspaceScope.workspaceId, body.taskId);
				return { ok: true, summary: clearedSummary, message: null };
			}
			await deps.validateBeforeTerminalWrite?.();
			const injectionIdempotencyKey = body.idempotencyKey ?? null;
			const injectionLedgerPath =
				injectionIdempotencyKey && transportPersistsProgrammaticTerminalDeliveryReceipt
					? getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceScope.workspaceId))
					: null;
			// 恢复并发送保留附件与草稿直至原生接受。普通即时投递仍按原策略异步结算。
			let settleRecovery: ((accepted: boolean) => void) | undefined;
			const recoveryAccepted = body.expectedRecovery
				? new Promise<boolean>((resolve) => {
						settleRecovery = resolve;
					})
				: undefined;
			const observesAcceptance =
				Boolean(recoveryAccepted) ||
				injectionIdempotencyKey != null ||
				deps.onProgrammaticTerminalDeliverySettled != null;
			await deps.validateBeforeTerminalWrite?.("before_first_transport_write");
			let notStartedReceipt: TerminalDeliveryReceipt | undefined;
			let acceptedInput: NativeInputAcceptance | undefined;
			let acpSummary: RuntimeTaskChatSendResponse["summary"];
			try {
				acpSummary = await acpTaskSessionService.sendTaskSessionInput(
					body.taskId,
					body.text,
					body.images,
					observesAcceptance
						? (accepted, nativeInputAcceptance) => {
								settleRecovery?.(accepted);
								if (accepted) acceptedInput = nativeInputAcceptance;
								const outcome = accepted
									? {
											status: "delivered_and_submit_confirmed" as const,
											reason: null,
											...(nativeInputAcceptance ? { nativeInputAcceptance } : {}),
										}
									: {
											status: "delivery_failed" as const,
											reason: "submit_confirmation_budget_exhausted" as const,
										};
								if (injectionLedgerPath && injectionIdempotencyKey) {
									void recordTaskMessageTerminalDeliveryOutcome({
										ledgerPath: injectionLedgerPath,
										taskId: deps.programmaticInjectionLedgerTaskId ?? body.taskId,
										idempotencyKey: injectionIdempotencyKey,
										status: outcome.status,
										...(outcome.reason ? { failureReason: outcome.reason } : {}),
										nowIso: new Date().toISOString(),
									}).catch((error: unknown) =>
										reportTaskMessageInjectionOutcomePersistenceFailure({
											workspaceId: workspaceScope.workspaceId,
											taskId: deps.programmaticInjectionLedgerTaskId ?? body.taskId,
											conversationSessionId: body.taskId,
											idempotencyKey: injectionIdempotencyKey,
											outcomeStatus: outcome.status,
											error,
										}),
									);
								}
								deps.onProgrammaticTerminalDeliverySettled?.(outcome);
							}
						: undefined,
					injectionIdempotencyKey ?? (body.expectedRecovery ? body.deliveryRequestId : undefined),
					(reason) => {
						const nativeSessionId = acpCurrentSummary?.agentNativeConversationSessionIdentity?.nativeSessionId;
						if (!injectionIdempotencyKey || !deps.programmaticSubmissionAttemptId || !nativeSessionId) return;
						notStartedReceipt = {
							status: "delivery_failed",
							reason: "no_active_terminal_session",
							nativePromptSubmissionNotStartedEvidence: {
								source: "acp_input_rejected_before_prompt_registration",
								clientUserMessageId: injectionIdempotencyKey,
								submissionAttemptId: deps.programmaticSubmissionAttemptId,
								nativeSessionId,
								reason,
							},
						};
					},
					deps.owningCommandExecutionId,
					...(isLocalNativeChatSession(acpCurrentSummary) || deps.provenance || deps.onStartupWireSha256
						? [
								{
									...(deps.provenance ? { provenance: deps.provenance } : {}),
									...(deps.displayText !== undefined ? { displayText: deps.displayText } : {}),
									...(deps.onStartupWireSha256 ? { onStartupWireSha256: deps.onStartupWireSha256 } : {}),
									humanQueuedAt: deps.humanQueuedAt,
									programmatic: body.source != null && deps.humanQueuedAt == null,
								},
							]
						: []),
				);
			} catch (error) {
				if (!notStartedReceipt) throw error;
				deps.onProgrammaticTerminalDeliverySettled?.(notStartedReceipt);
				return {
					ok: false,
					summary: acpCurrentSummary ?? null,
					error: error instanceof Error ? error.message : String(error),
					terminalDelivery: notStartedReceipt,
				};
			}
			if (acpSummary) {
				if (recoveryAccepted) {
					const accepted = await recoveryAccepted;
					const latest = acpTaskSessionService.getSummary(body.taskId);
					if (
						!accepted ||
						latest?.runtimeSessionIncarnationId !== acpSummary.runtimeSessionIncarnationId ||
						latest?.agentNativeConversationSessionIdentity?.nativeSessionId !==
							body.expectedRecovery?.nativeSessionId
					)
						return {
							ok: false,
							summary: latest ?? null,
							error: "未确认原生接收。已保留草稿和附件，请核对原会话后再操作。",
							terminalDelivery: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
						};
					acpSummary = latest ?? acpSummary;
				}
				return {
					ok: true,
					summary: acpSummary,
					message: acpTaskSessionService.listMessages(body.taskId).at(-1) ?? null,
					...(observesAcceptance
						? {
								terminalDelivery: {
									...(acceptedInput ? { nativeInputAcceptance: acceptedInput } : {}),
									status:
										recoveryAccepted ||
										acpSummary.agentConversationPromptSubmissionAcceptance?.status === "accepted"
											? ("delivered_and_submit_confirmed" as const)
											: ("accepted_pending_submit_confirmation" as const),
									reason: null,
								},
							}
						: {}),
				};
			}
			// 有会话账本但连接已经没了（会话被回收 / 子进程已退）：此刻确实没有活着的会话可投，
			// 如实落终态，别让调用方空等一个不会到来的确认。
			if (notStartedReceipt) deps.onProgrammaticTerminalDeliverySettled?.(notStartedReceipt);
			return {
				ok: false,
				summary: null,
				error: "The ACP agent session is not connected.",
				terminalDelivery: notStartedReceipt ?? {
					status: "delivery_failed" as const,
					reason: "no_active_terminal_session" as const,
				},
			};
		}
		const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
		if (deps.recordManagedTaskPromptDeliveries && !terminalManager.getSummary(body.taskId)) {
			const persistedState = await loadPersistedWorkspaceStateById(workspaceScope.workspaceId);
			const card = persistedState.board.columns
				.flatMap((column) => column.cards)
				.find((entry) => entry.id === body.taskId);
			assertRuntimeAgentIsNotRetired(persistedState.sessions[body.taskId]?.agentId ?? card?.agentId);
		}
		const terminalAgentId = terminalManager.getSummary(body.taskId)?.agentId;
		assertRuntimeAgentIsNotRetired(terminalAgentId);
		if (body.images && body.images.length > 0) {
			return { ok: false, summary: null, error: "图片消息需要已连接的 ACP 聊天会话。" };
		}
		// 后台任务消息 等程序化 chat 注入：经就绪门控投递（沉降 + 提示符就绪轮询 + deadline 兜底），
		// 避免 Stop 后 TUI 重绘态下「粘贴进输入框但 CR 被吞、不发送」的间歇竞态。详见 submitTaskChatInputWhenReady。
		// deferWhileUserTurn=（带 source 即后台自动注入）：后台注入遇会话处于非 agent 回合（agent 正等用户
		// 回答 AskUserQuestion / 计划评审 / 权限确认）时让位挂起、待 agent 回合恢复再投递，绝不把正等用户的
		// 会话经 UserPromptSubmit 翻回 agent 回合。用户发起的发送（人类聊天 / commit·openPR，无 source）不受影响。
		// 诚实回执登记：带 idempotencyKey 就意味着这条投递被记在账本里、有人在等它的真实结论。
		// runtime 在投递落定（或失败）后就地改写同一条记录——CLI 早已退出，这是唯一能把
		// 「pending → 终态」补上的地方。写账本失败不阻断会话：启动清扫会兜底判失败。
		const injectionIdempotencyKey = body.idempotencyKey ?? null;
		// 人工排队也有本次调度的 key，但没有程序注入账本。保留取消键和 Queue 的回执观察者。
		const injectionLedgerPath =
			injectionIdempotencyKey &&
			(transportPersistsProgrammaticTerminalDeliveryReceipt || deps.programmaticInjectionLedgerTaskId)
				? getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceScope.workspaceId))
				: null;
		const observesProgrammaticDeliveryOutcome =
			(transportPersistsProgrammaticTerminalDeliveryReceipt && injectionLedgerPath != null) ||
			deps.onProgrammaticTerminalDeliverySettled != null;
		// 争用策略在受理这一刻读一次（一条投递最多活 ~196s，全程用同一份策略）。
		// 抢占执行者就是 Ctrl+S 那条链路本身，只是 origin 标成「被程序化投递抢占」，
		// 于是面板里能一眼看出这条是机器替人存的、并可一键恢复。
		// 只有 stashed_into_prompt_library（入库**且**框已清）才算抢占成功：
		// 「入库了但框没清」框里内容一个字没少，照写就会把 paste 接在人类那半句后面。
		const contentionPolicyConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
		try {
			await deps.validateBeforeTerminalWrite?.();
		} catch (error) {
			if (error instanceof NativeIndependentUserTurnSubmissionRecoverySuspended)
				return {
					ok: true,
					summary: null,
					terminalDelivery: { status: "accepted_pending_submit_confirmation", reason: null },
				};
			if (error instanceof NativeIndependentUserTurnMessageAlreadyAccepted)
				return {
					ok: true,
					summary: terminalManager.getSummary(body.taskId),
					message: buildTerminalTaskChatDeliveryMessage({ ...body, text: deps.displayText ?? body.text }),
					terminalDelivery: { status: "delivered_and_submit_confirmed", reason: null },
				};
			const failureNote = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				summary: null,
				error: failureNote,
				terminalDelivery: {
					status: "delivery_failed",
					reason:
						error instanceof NativeIndependentUserTurnDeliveryError ? error.reason : "cancelled_before_delivery",
					failureNote,
				},
			};
		}
		// 人工排队也有 source。只有绑定注入账本的队列项是程序消息，不能单凭显示来源判断。
		const programmaticMessage = transportPersistsProgrammaticTerminalDeliveryReceipt
			? body.source != null
			: deps.programmaticInjectionLedgerTaskId != null;
		const terminalSummary = terminalManager.submitTaskChatInputWhenReady(body.taskId, body.text, {
			...(deps.displayText !== undefined ? { displayText: deps.displayText } : {}),
			deferWhileUserTurn: body.source != null && body.source !== "task_main_session_handover",
			...(CLAUDE_INBOX_DELIVERY_ENABLED &&
			terminalAgentId === "claude" &&
			body.source &&
			injectionLedgerPath &&
			!deps.owningCommandExecutionId &&
			![
				"task_main_session_handover",
				"user_decision_answer",
				"automatic_agent_failure_continuation",
				"owned_command_execution_result",
			].includes(body.source)
				? { allowClaudeInbox: true }
				: {}),
			...(body.source === "task_main_session_handover" ? { requiresCodexStartupPromptReady: true } : {}),
			validateBeforeTerminalWrite: deps.validateBeforeTerminalWrite,
			owningCommandExecutionId: deps.owningCommandExecutionId,
			idempotencyKey: injectionIdempotencyKey ?? deps.managedTerminalDeliveryCancellationKey,
			...(injectionLedgerPath && injectionIdempotencyKey
				? {
						codexNativeDeliveryLedgerBinding: {
							...(deps.contextPrefix ? { contextPrefix: deps.contextPrefix } : {}),
							requestOriginRuntimeProcessInstanceId: getThisRuntimeProcessInstanceId(),
							ledgerPath: injectionLedgerPath,
							ledgerTaskId: deps.programmaticInjectionLedgerTaskId ?? body.taskId,
							idempotencyKey: injectionIdempotencyKey,
						},
					}
				: {}),
			mayAutoStashAbsentHumanInputBox:
				// Claude 程序消息（含主会话交接）只等框空，离席也不能用 Ctrl+S 搬走草稿。
				!(terminalAgentId === "claude" && programmaticMessage) &&
				!deps.preserveExistingComposerDraft &&
				contentionPolicyConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			preemptivelyStashHumanInputBox: async (taskId) => {
				const stash = await stashTaskTerminalInputBoxIntoPromptLibrary(
					{
						getTerminalSessionManagerForWorkspace: async () =>
							await deps.getScopedTerminalManager(workspaceScope),
					},
					{
						workspaceId: workspaceScope.workspaceId,
						taskId,
						scope: "task",
						initiatedBy: "programmatic_delivery_contention_preemption",
					},
				);
				// 同 answerPendingUserDecision 那条抢占路径：outcome 原样回传，判「成没成」由 manager 做
				// （只有 stashed_into_prompt_library 算成功）。折成布尔会同时弄丢「瞬态失败值得再等一拍」
				// 与「确定性失败再等也是同一句话」的区分，以及日志里的真实判据。
				return stash.outcome;
			},
			// 即时投递并联回写账本与进程内回执；排队投递只通知 dispatcher，由它在队列锁内核验当前
			// 托管尝试后落定，再镜像账本。旧 transport 迟到回执不能抢先写入不可覆盖的账本终态。
			...(observesProgrammaticDeliveryOutcome
				? {
						onDeliveryOutcome: (outcome) => {
							if (
								transportPersistsProgrammaticTerminalDeliveryReceipt &&
								injectionLedgerPath &&
								injectionIdempotencyKey
							) {
								void recordTaskMessageTerminalDeliveryOutcome({
									ledgerPath: injectionLedgerPath,
									taskId: deps.programmaticInjectionLedgerTaskId ?? body.taskId,
									idempotencyKey: injectionIdempotencyKey,
									status: outcome.status,
									...(outcome.reason ? { failureReason: outcome.reason } : {}),
									...(outcome.failureNote ? { failureDetail: outcome.failureNote } : {}),
									...(outcome.codexNativePromptDeliveryEvidence
										? {
												codexNativePromptDeliveryEvidence: outcome.codexNativePromptDeliveryEvidence,
											}
										: {}),
									nowIso: new Date().toISOString(),
								}).catch((error: unknown) =>
									// 账本写失败不影响会话本身；仍 pending 的记录由 runtime 启动清扫兜底判失败——
									// 已送达的消息因此会显示成「失败」，这里必须留下真实结果，否则事后无从更正。
									reportTaskMessageInjectionOutcomePersistenceFailure({
										workspaceId: workspaceScope.workspaceId,
										taskId: deps.programmaticInjectionLedgerTaskId ?? body.taskId,
										conversationSessionId: body.taskId,
										idempotencyKey: injectionIdempotencyKey,
										outcomeStatus: outcome.status,
										error,
									}),
								);
							}
							deps.onProgrammaticTerminalDeliverySettled?.(outcome);
						},
					}
				: {}),
		});
		if (terminalSummary) {
			return {
				ok: true,
				summary: terminalSummary,
				terminalDelivery: {
					status: "accepted_pending_submit_confirmation" as const,
					reason: null,
				},
				message: buildTerminalTaskChatDeliveryMessage({
					taskId: body.taskId,
					text: deps.displayText ?? body.text,
					source: body.source,
					idempotencyKey: body.idempotencyKey,
					promptSha256: body.promptSha256,
				}),
			};
		}
		return {
			ok: false,
			summary: null,
			error: "Task chat session is not running.",
			terminalDelivery: {
				status: "delivery_failed" as const,
				reason: "no_active_terminal_session" as const,
			},
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			summary: null,
			error: message,
		};
	}
}
