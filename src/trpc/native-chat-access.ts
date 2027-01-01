import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import { getRequest } from "../cockpit/records";
import { isLocalNativeChatSession } from "../core/agent-catalog";
import { isNativeChatTransport } from "../core/agent-session-transport-selection";
import type {
	CockpitAction,
	RuntimeBoardData,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateSaveRequest,
	WorkspaceTaskEditDraftMutation,
} from "../core/api-contract";
import { initialSessionTransportAfterEdit } from "../core/task-board-mutations";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId } from "../core/user-shell-terminal-session-task-id";
import {
	readAgentRaisedPendingUserDecisions,
	resolveAgentRaisedPendingUserDecisionThroughDuplicateSupersession,
} from "../state/agent-raised-pending-user-decision-store";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";

const isDedicatedTransport = (value: unknown) =>
	value === "codex_app_server_subprocess" || value === "claude_agent_sdk_subprocess";
export function isLocalChatProtectedCard(card: {
	initialSessionTransport?: unknown;
	resumeSessionTransport?: unknown;
	sessionTransportSwitch?: unknown;
}) {
	return !!(card.initialSessionTransport || card.resumeSessionTransport || card.sessionTransportSwitch);
}
type Target = { sessionIds: string[] } | { decisionId: string } | { columnId: string };
export type NativeChatTargetLookup = (workspaceId: string, target: Target) => Promise<boolean>;

export function isLocalChatRequest({
	socket,
	headers,
}: {
	socket: Pick<IncomingMessage["socket"], "remoteAddress">;
	headers: IncomingMessage["headers"];
}): boolean {
	if (
		!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? "") ||
		!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(headers.host ?? "") ||
		Object.keys(headers).some(
			(name) =>
				name === "forwarded" ||
				name.startsWith("x-forwarded-") ||
				name === "x-real-ip" ||
				name.startsWith("tailscale-"),
		)
	)
		return false;
	// 本机调试代理也可能重写 Host。额外信任的远程浏览器来源仍不能驱动本机订阅。
	for (const source of [headers.origin, headers.referer]) {
		if (!source) continue;
		try {
			const url = new URL(source);
			if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
				return false;
		} catch {
			return false;
		}
	}
	return true;
}

// 实时审批和历史待答是不同的记录。后者有些接口只收 decisionId，按服务端的归属取目标。
export async function targetsNativeChat(
	workspaceId: string,
	target: Target,
	live: (id: string) => RuntimeTaskSessionSummary | null | undefined,
): Promise<boolean> {
	const ids = new Set("sessionIds" in target ? target.sessionIds : []);
	if ("decisionId" in target) {
		const records = await readAgentRaisedPendingUserDecisions(workspaceId, { requireCompleteRead: true });
		const original = records.find((record) => record.decisionId === target.decisionId);
		const resolved = resolveAgentRaisedPendingUserDecisionThroughDuplicateSupersession(records, target.decisionId);
		for (const record of [original, resolved]) {
			if (!record) continue;
			if (isDedicatedTransport(record.sessionTransport)) return true;
			ids.add(record.binding?.conversationSessionId ?? record.taskId);
		}
	}
	const { board, sessions } = await loadPersistedWorkspaceStateById(workspaceId);
	for (const column of board.columns) {
		for (const card of column.cards) {
			if ("columnId" in target && target.columnId === column.id) ids.add(card.id);
			if (!ids.has(card.id)) continue;
			if (isLocalChatProtectedCard(card)) return true;
			ids.add(resolveMainTaskConversationSessionId(card));
		}
	}
	return [...ids].some(
		(id) => isLocalNativeChatSession(live(id) ?? undefined) || isLocalNativeChatSession(sessions[id]),
	);
}

export function denyNativeChatWrite(): never {
	throw new TRPCError({ code: "FORBIDDEN", message: "请在运行设备的本机浏览器中操作原生对话。" });
}

// 清单会移除已处理的事项。归属无法从清单恢复时，仅允许相同提交读取已落定的回执。
export function cockpitRetryReceiptTarget(action: CockpitAction) {
	const stored = getRequest(action.requestId);
	if (
		!stored?.committed ||
		stored.evidence.receipt.itemId !== action.itemId ||
		!isDeepStrictEqual(stored.evidence.action, JSON.parse(JSON.stringify(action)))
	)
		throw new TRPCError({ code: "CONFLICT", message: "事项已变化或操作不可用，请重新核对。" });
	return { itemId: action.itemId, requestId: action.requestId };
}

// 整板保存可以与建卡并行。只在持有工作区锁后核对卡片代次，禁止用快照启用通道或伪造冷恢复身份。
export function protectNativeChatSnapshot(
	persisted: Pick<RuntimeWorkspaceStateSaveRequest, "board" | "sessions">,
	incoming: RuntimeWorkspaceStateSaveRequest,
	live: readonly RuntimeTaskSessionSummary[],
	localBrowser: boolean,
) {
	const cards = (board: RuntimeBoardData) =>
		board.columns.flatMap(({ cards, id }) => cards.map((card) => ({ card, column: id })));
	const existing = new Map(cards(persisted.board).map((entry) => [entry.card.id, entry]));
	const nativeCards = new Map([...existing].filter(([, { card }]) => isLocalChatProtectedCard(card)));
	const remaining = new Set(nativeCards.keys());
	const stale = new Set<string>();
	for (const { card, column } of cards(incoming.board)) {
		const before = nativeCards.get(card.id);
		// 运行时才有权提交切换。窗口缓存的旧快照不能撤销预约、改变续接通道或伪造接管。
		if (before && card.createdAt === before.card.createdAt && localBrowser) {
			card.resumeSessionTransport = before.card.resumeSessionTransport;
			card.sessionTransportSwitch = before.card.sessionTransportSwitch;
		}
		if (!before && !isLocalChatProtectedCard(card)) continue;
		if (!before) {
			// 本机已将未启动的卡改回终端。远端仍夹带旧通道时只回填本机新版本，不重新启用对话。
			const saved = existing.get(card.id)?.card;
			if (!localBrowser && saved && saved.createdAt === card.createdAt && card.updatedAt < saved.updatedAt) {
				if (stale.has(card.id)) denyNativeChatWrite();
				stale.add(card.id);
				continue;
			}
			// 本机批量新建可能先于单卡持久化到达。不能借这个入口将旧卡切换为原生对话。
			if (
				!localBrowser ||
				existing.has(card.id) ||
				persisted.sessions[card.id] ||
				column !== "backlog" ||
				!isNativeChatTransport(card.agentId, card.initialSessionTransport) ||
				card.resumeSessionTransport ||
				card.sessionTransportSwitch ||
				card.taskAgentSessionInitialization ||
				card.parentSessionId
			)
				denyNativeChatWrite();
			nativeCards.set(card.id, { card, column });
			continue;
		}
		if (!remaining.delete(card.id) || card.createdAt !== before.card.createdAt) denyNativeChatWrite();
		if (!localBrowser && card.updatedAt < before.card.updatedAt) {
			stale.add(card.id);
			continue;
		}
		const expected = initialSessionTransportAfterEdit(
			before.card,
			before.column,
			card.agentId,
			card.taskAgentSessionInitialization,
			card.parentSessionId,
		);
		if (card.initialSessionTransport !== expected) denyNativeChatWrite();
		if (!localBrowser && (column !== before.column || !isDeepStrictEqual(card, before.card))) denyNativeChatWrite();
	}
	if (!localBrowser && remaining.size) denyNativeChatWrite();
	// 远端保存普通任务时，整板可能带上本机已推进的旧版对话卡。在锁内整张恢复服务端原件及其列位置。
	if (stale.size) {
		const columns = new Map(incoming.board.columns.map((column) => [column.id, column]));
		if (columns.size !== incoming.board.columns.length) denyNativeChatWrite();
		for (const column of columns.values()) column.cards = column.cards.filter((card) => !stale.has(card.id));
		for (const column of persisted.board.columns) {
			for (const [index, card] of column.cards.entries()) {
				if (!stale.has(card.id)) continue;
				const target = columns.get(column.id);
				if (!target) denyNativeChatWrite();
				target.cards.splice(index, 0, card);
			}
		}
	}

	const current = new Map(live.map((summary) => [summary.taskId, summary]));
	for (const [key, proposed] of Object.entries(incoming.sessions)) {
		if (
			nativeCards.has(key) ||
			nativeCards.has(proposed.taskId) ||
			isLocalNativeChatSession(proposed) ||
			isLocalNativeChatSession(persisted.sessions[key])
		) {
			const actual = current.get(key) ?? persisted.sessions[key];
			if (!actual) delete incoming.sessions[key];
			else incoming.sessions[key] = actual;
		}
	}
	// 首启失败没有 startedAt，通用的已启动会话保全不会回填。只保护本次保存后仍在的同代对话。
	for (const column of incoming.board.columns) {
		for (const card of column.cards) {
			if (!isLocalChatProtectedCard(card) || !existing.has(card.id)) continue;
			const observed = current.get(card.id);
			const actual = isLocalNativeChatSession(observed) ? observed : persisted.sessions[card.id];
			if (actual?.taskId === card.id && isLocalNativeChatSession(actual)) incoming.sessions[card.id] = actual;
		}
	}
}

// 只按 procedure 实际使用的目标字段判断。workspaceTaskId 可能只是宿主卡，额外的伪造字段不会改变目标。
const byTaskId = new Set([
	"workspace.ensureWorktree",
	"workspace.deleteWorktree",
	"workspace.discardGitChanges",
	"runtime.startTaskSession",
	"runtime.stopTaskSession",
	"runtime.switchAgentSessionTransport",
	"runtime.transitionTaskToReview",
	"runtime.actOnAutomaticFailureContinuation",
	"runtime.parkTaskAwaitingDispatchedBackgroundWork",
	"runtime.unparkTaskAwaitingDispatchedBackgroundWork",
	"runtime.refreshTaskTerminal",
	"runtime.sendTaskSessionInput",
	"runtime.cancelTaskChatDelivery",
	"runtime.releaseDeferredRestorationHarnessNotificationsIntoTaskSession",
	"runtime.setNativeChatMode",
	"runtime.resolveTaskAgentUserDecision",
	"runtime.abortTaskChatTurn",
	"runtime.cancelTaskChatTurn",
	"runtime.requestTaskMainSessionHandover",
	"runtime.interruptTaskMainSessionHandover",
	"runtime.cancelTaskMainSessionHandover",
	"runtime.retryTaskMainSessionHandover",
	"runtime.recoverTaskMainSessionHandoverWithNewCodexSession",
	"runtime.recoverTaskMainSessionHandoverWithNewAgentSession",
	"runtime.requestAutomaticTaskNameBackfill",
	"runtime.mutateTaskDeliveryObjectives",
	"taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress",
	"taskCardAction.resumeTaskCardMainAgentSessionWithoutResendingPrompt",
	"taskCardAction.restoreTaskCardFromDoneIntoReviewResumingAgentSession",
	"taskCardAction.moveTaskCardIntoReviewByHandingTurnToUser",
	"taskCardAction.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects",
	"taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree",
	"taskCardAction.transferNeverStartedBacklogTaskToProject",
	"taskCardAction.updateTaskCardFieldValues",
	"taskCardAction.applyTaskStickerEntryMutation",
	"taskCardAction.appendTaskComment",
	"taskCardAction.setTaskCardShelvingStateWithoutSessionSideEffects",
	"taskCardAction.setTaskPinboardPinStateOfTaskCard",
	"taskCardAction.setTaskInitiativeMembershipOfTaskCard",
	"taskCardAction.assessBacklogTaskStartReadiness",
	"taskCardAction.cancelTaskClosureOperation",
	"taskCardAction.correctTaskClosureOutcome",
	"taskCommandExecution.start",
	"taskCommandExecution.adoptExistingSupervisor",
	"taskCommandExecution.cancel",
	"taskCommandExecution.registerRecoveryEvidenceObservation",
]);
const byDecision = new Set([
	"runtime.answerAgentRaisedPendingUserDecision",
	"runtime.dismissAgentRaisedPendingUserDecision",
	"runtime.reconcileAgentRaisedPendingUserDecisionAnswerDelivery",
	"runtime.confirmAgentRaisedPendingUserDecisionAnswerHandled",
	"runtime.saveAgentRaisedPendingUserDecisionAnswerDraft",
]);
const localCliActions = new Set([
	"runtime.stopTaskSession",
	"runtime.sendTaskChatMessage",
	"runtime.reportTaskConversationSession",
	"runtime.enqueueAgentIdleGatedProgrammaticTaskChatMessage",
	"runtime.parkTaskAwaitingDispatchedBackgroundWork",
	"runtime.unparkTaskAwaitingDispatchedBackgroundWork",
	"taskCommandExecution.start",
	"taskCommandExecution.adoptExistingSupervisor",
	"taskCommandExecution.cancel",
	"taskCommandExecution.registerRecoveryEvidenceObservation",
	"runtime.mutateTaskDeliveryObjectives",
	"taskCardAction.appendTaskComment",
	"taskCardAction.resumeTaskCardMainAgentSessionWithoutResendingPrompt",
]);

function stringId(value: unknown) {
	return typeof value === "string" ? value.trim() : "";
}
function sessionIds(value: unknown): Target {
	return { sessionIds: (Array.isArray(value) ? value : [value]).map(stringId).filter(Boolean) };
}

function writeTarget(path: string, data: Record<string, unknown>): Target | undefined {
	if (byTaskId.has(path)) return sessionIds(data.taskId);
	if (byDecision.has(path) && typeof data.decisionId === "string") return { decisionId: data.decisionId.trim() };
	switch (path) {
		case "runtime.continueConnectionRetrySessions":
		case "runtime.dismissConnectionRetrySessions":
			return sessionIds(data.taskIds);
		case "runtime.exitCodexTaskConversationSessionPlanMode":
		case "runtime.renameTaskConversationSession":
		case "runtime.resumeTaskConversationSession":
			return sessionIds(data.taskConversationSessionId);
		case "runtime.startShellSession":
			return sessionIds([
				data.taskId,
				data.workspaceTaskId,
				parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId(stringId(data.taskId)),
			]);
		case "exploratory.requestExplorationThreadGraphMaintenance":
			return sessionIds(data.explorationId);
		case "runtime.sendTaskChatMessage":
		case "runtime.deliverPeerInstanceOriginatedTaskMessage":
		case "runtime.reportTaskConversationSession":
			return sessionIds(stringId(data.targetTaskConversationSessionId) || data.taskId);
		case "runtime.enqueueAgentIdleGatedProgrammaticTaskChatMessage":
			return sessionIds(stringId(data.attemptId) || data.taskId);
		case "runtime.mutateTaskPromptDeliveryQueue":
			return sessionIds((data.mutation as { taskId?: string })?.taskId);
		case "runtime.mutateWorkspaceTaskEditDrafts": {
			const mutation = data.mutation as WorkspaceTaskEditDraftMutation | undefined;
			if (mutation?.kind === "save_task_edit_draft") return sessionIds(mutation.draft?.taskId);
			if (mutation?.kind === "merge_task_edit_drafts_migrated_from_browser_local_storage")
				return sessionIds(Array.isArray(mutation.drafts) ? mutation.drafts.map((draft) => draft?.taskId) : []);
			return sessionIds(mutation?.taskId);
		}
		case "taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup": {
			const selection = data.permanentlyDeletedTaskCardSelection as Record<string, unknown>;
			return selection?.permanentlyDeletedTaskCardSelectionKind === "every_task_card_in_board_column"
				? { columnId: stringId(selection.selectedBoardColumnId) }
				: sessionIds(selection?.selectedTaskIds);
		}
	}
}

export async function checkNativeChatWrite(
	path: string,
	raw: unknown,
	workspaceId: string,
	lookup: NativeChatTargetLookup | undefined,
	localCli: boolean,
	resolveActorTaskId?: () => Promise<string | null>,
) {
	if (!raw || typeof raw !== "object") return;
	const data = raw as Record<string, unknown>;
	const card = data.newTaskCard as { initialSessionTransport?: unknown } | undefined;
	const batch = data.newBacklogTaskCardsCreatedFromWebUi;
	if (
		card?.initialSessionTransport ||
		data.initialSessionTransport ||
		data.resumeSessionTransport ||
		data.sessionTransportSwitch ||
		isDedicatedTransport(data.requestedAgentSessionTransport) ||
		isDedicatedTransport(data.targetSessionTransport) ||
		(data.agentId === "antigravity" && data.requestedAgentSessionTransport === "acp_stdio_subprocess") ||
		(Array.isArray(batch) &&
			batch.some(
				(item) => item?.initialSessionTransport || item?.resumeSessionTransport || item?.sessionTransportSwitch,
			))
	)
		denyNativeChatWrite();
	if (localCli && localCliActions.has(path)) return;
	// 当前任务命令从已解析的行动者取卡片，不能信任调用方附加的 taskId。
	if (
		path === "taskCardAction.renameCurrentTask" ||
		path === "runtime.setCurrentWorkPhaseGoal" ||
		path === "runtime.recordCurrentTaskProgress" ||
		path === "cockpit.ask"
	) {
		if (localCli || !lookup) return;
		const taskId = await resolveActorTaskId?.();
		if (taskId && (await lookup(workspaceId, sessionIds(taskId)))) denyNativeChatWrite();
		return;
	}
	const target = writeTarget(path, data);
	if (target && (await lookup?.(workspaceId, target))) denyNativeChatWrite();
}
