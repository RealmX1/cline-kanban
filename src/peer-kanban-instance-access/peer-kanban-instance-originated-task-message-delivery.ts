import { createHash } from "node:crypto";
import type {
	RuntimeAgentIdleGatedProgrammaticTaskChatMessageEnqueueRequest,
	RuntimeAgentIdleGatedProgrammaticTaskChatMessageEnqueueResponse,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
} from "../core/api-contract";
import type {
	PeerKanbanInstanceOriginatedTaskMessageDeliveryRequest,
	PeerKanbanInstanceOriginatedTaskMessageDeliveryResponse,
	PeerKanbanInstanceOriginatedTaskMessageStatusResponse,
} from "../core/peer-kanban-instance-originated-task-message-contract";
import { joinTaskMessageDeliveryFailureDetail } from "../core/programmatic-message-session-wake-failure-description";
import { isRetiredRvfAutomaticMessageSource } from "../core/retired-rvf-automatic-message-history";
import { resolveTaskChatMessageTargetConversationSessionSummary } from "../core/task-main-conversation-session-binding";
import {
	createPendingTaskMessageInjectionRecord,
	doesTaskMessageInjectionRecordMatchRequestedConversationSession,
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	isTaskMessageTerminalDeliveryStatusSettled,
	readTaskMessageInjectionLedger,
	recordTaskMessageTerminalDeliveryOutcome,
	type TaskMessageInjectionRecord,
	type TaskMessageTerminalDeliveryFailureReason,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";
import type {
	KanbanRequestOriginActorEvidence,
	PeerKanbanInstanceRequestOrigin,
} from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { getWorkspaceDirectoryPath, loadPersistedWorkspaceStateById } from "../state/workspace-state";

// 所属实例侧：受理来访实例转来的程序化消息。
//
// 立即投递的两段式（锁内建 pending 记录 → 锁外投递 → 落定）与 `kanban task message`（src/commands/task.ts 的
// sendTaskMessageCommand）是同一套规则，那里由 CLI 进程执行，这里由 runtime 执行——来访方的 CLI 在另一台机器上，
// 读写不到这份账本。改动其中一处的幂等或落定规则时两处一起看。
//
// 幂等键：账本里用 `peer:<grantId>:<原始键>`。同一来访方重发同一个键只返回已有记录、不重复投递；
// 不同来访方（或本机）恰好用了同一个键互不干扰。

interface PeerKanbanInstanceWorkspaceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface PeerKanbanInstanceOriginatedTaskMessageDeliveryDependencies {
	sendTaskChatMessage: (
		scope: PeerKanbanInstanceWorkspaceScope,
		request: RuntimeTaskChatSendRequest,
		evidence: KanbanRequestOriginActorEvidence,
	) => Promise<RuntimeTaskChatSendResponse>;
	enqueueAgentIdleGatedProgrammaticTaskChatMessage: (
		scope: PeerKanbanInstanceWorkspaceScope,
		request: RuntimeAgentIdleGatedProgrammaticTaskChatMessageEnqueueRequest,
		evidence: KanbanRequestOriginActorEvidence,
	) => Promise<RuntimeAgentIdleGatedProgrammaticTaskChatMessageEnqueueResponse>;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

// 幂等键的命名空间用 grantId：它由本实例签发，来访方无法自选。来访方的实例 ID 是握手时自报的，
// 用它做命名空间会让一个来访方抢占另一个的键。重新配对（新 grant）后旧键不再去重，这是有意的取舍。
export function buildOwningInstanceLedgerIdempotencyKeyForPeerOriginatedTaskMessage(
	peerKanbanInstanceAccessGrantId: string,
	idempotencyKey: string,
): string {
	return `peer:${peerKanbanInstanceAccessGrantId}:${idempotencyKey}`;
}

// 来源实例转述的发起方，压成一句给人和 agent 读的描述。转述无法核验，这里只做展示，不参与任何授权判断。
function describeForwardedActor(actor: Record<string, unknown> | null): { label: string; isAgent: boolean } {
	const kind = typeof actor?.kanbanActorKind === "string" ? actor.kanbanActorKind : null;
	const card = actor?.actingKanbanBoardCardWorkUnit;
	if (
		kind === "kanban_board_card_work_unit" &&
		card !== null &&
		typeof card === "object" &&
		typeof (card as { workspaceId?: unknown }).workspaceId === "string" &&
		typeof (card as { taskId?: unknown }).taskId === "string"
	) {
		const { workspaceId, taskId } = card as { workspaceId: string; taskId: string };
		// 转述内容来自来访方，会被拼进给 agent 看的来源行：形状不像项目 ID / 任务 ID 的一律不显示，
		// 不给它夹带换行或伪造文字的机会。
		return /^[A-Za-z0-9_-]{1,80}$/u.test(workspaceId) && /^[A-Za-z0-9_-]{1,80}$/u.test(taskId)
			? { label: `${workspaceId}/${taskId}`, isAgent: true }
			: { label: "", isAgent: true };
	}
	if (
		kind === "kanban_unmanaged_standalone_agent_conversation_session_work_unit" ||
		kind === "kanban_home_sidebar_agent_session_not_a_work_unit"
	) {
		return { label: "", isAgent: true };
	}
	return { label: "", isAgent: false };
}

export function buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation(
	origin: PeerKanbanInstanceRequestOrigin,
): {
	originLine: string;
	queueSourceLabel: string;
} {
	const forwarded = describeForwardedActor(origin.actorAsResolvedByOriginKanbanInstance);
	const kind = origin.actorAsResolvedByOriginKanbanInstance?.kanbanActorKind;
	const isWebUi = typeof kind === "string" && kind.startsWith("kanban_web_ui_");
	const who = forwarded.isAgent
		? forwarded.label
			? ` · ${forwarded.label} 的 agent`
			: " 的 agent"
		: isWebUi
			? " 的看板用户"
			: "";
	return {
		originLine: `【跨实例消息｜来自 ${origin.originKanbanInstanceDisplayName}${who}】`,
		queueSourceLabel: `${origin.originKanbanInstanceDisplayName}${who}`,
	};
}

// 斜杠命令（`/compact`、`/clear` 等）必须原样到达 agent 的输入框才生效：前面多一行就成了普通文本，
// Kanban 自己对 `/clear` 的识别和 Codex 的路由也都按首字符判断。只认单行、以 `/命令名` 开头的短文本。
export function isSingleLineSlashCommandText(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.length <= 400 && !/[\r\n]/u.test(trimmed) && /^\/[A-Za-z][\w:-]*(\s|$)/u.test(trimmed);
}

// 其他实例送进本实例 agent 的自由文本一律在正文前标明来源，agent 才能分辨它不是本机用户的话。
// 空文本不加（没有内容可归因）；单行斜杠命令不加（见上），它的来源只记在投递来源标签与账本里。
export function prefixTextWithPeerKanbanInstanceOriginLine(
	text: string,
	origin: PeerKanbanInstanceRequestOrigin,
): string {
	if (text.trim().length === 0 || isSingleLineSlashCommandText(text)) return text;
	return `${buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation(origin).originLine}\n\n${text}`;
}

function toRecordJson(record: TaskMessageInjectionRecord | null): Record<string, unknown> | null {
	return record ? (JSON.parse(JSON.stringify(record)) as Record<string, unknown>) : null;
}

async function readRecord(
	ledgerPath: string,
	taskId: string,
	ledgerIdempotencyKey: string,
): Promise<TaskMessageInjectionRecord | null> {
	return (
		findTaskMessageInjectionRecord(await readTaskMessageInjectionLedger(ledgerPath), taskId, ledgerIdempotencyKey) ??
		null
	);
}

export async function readPeerKanbanInstanceOriginatedTaskMessageStatus(
	scope: PeerKanbanInstanceWorkspaceScope,
	origin: PeerKanbanInstanceRequestOrigin,
	request: { taskId: string; idempotencyKey: string },
): Promise<PeerKanbanInstanceOriginatedTaskMessageStatusResponse> {
	const owningInstanceLedgerIdempotencyKey = buildOwningInstanceLedgerIdempotencyKeyForPeerOriginatedTaskMessage(
		origin.peerKanbanInstanceAccessGrantId,
		request.idempotencyKey.trim(),
	);
	const record = await readRecord(
		getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(scope.workspaceId)),
		request.taskId.trim(),
		owningInstanceLedgerIdempotencyKey,
	);
	return { found: record !== null, owningInstanceLedgerIdempotencyKey, record: toRecordJson(record) };
}

export async function deliverPeerKanbanInstanceOriginatedTaskMessage(
	deps: PeerKanbanInstanceOriginatedTaskMessageDeliveryDependencies,
	scope: PeerKanbanInstanceWorkspaceScope,
	origin: PeerKanbanInstanceRequestOrigin,
	evidence: KanbanRequestOriginActorEvidence,
	request: PeerKanbanInstanceOriginatedTaskMessageDeliveryRequest,
): Promise<PeerKanbanInstanceOriginatedTaskMessageDeliveryResponse> {
	const taskId = request.taskId.trim();
	const source = request.source.trim();
	const idempotencyKey = request.idempotencyKey.trim();
	const owningInstanceLedgerIdempotencyKey = buildOwningInstanceLedgerIdempotencyKeyForPeerOriginatedTaskMessage(
		origin.peerKanbanInstanceAccessGrantId,
		idempotencyKey,
	);
	const { originLine, queueSourceLabel } = buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation(origin);
	const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(scope.workspaceId));
	const respond = (
		fields: Pick<PeerKanbanInstanceOriginatedTaskMessageDeliveryResponse, "ok"> &
			Partial<PeerKanbanInstanceOriginatedTaskMessageDeliveryResponse>,
		record: TaskMessageInjectionRecord | null = null,
	): PeerKanbanInstanceOriginatedTaskMessageDeliveryResponse => ({
		owningInstanceLedgerIdempotencyKey,
		// 单行斜杠命令原样送达，没有来源行。
		deliveredMessageOriginLine: isSingleLineSlashCommandText(request.text) ? null : originLine,
		record: toRecordJson(record),
		...fields,
	});

	if (!taskId || !source || !idempotencyKey) {
		return respond({ ok: false, error: "taskId, source and idempotencyKey are required." });
	}
	if (request.text.trim().length === 0) return respond({ ok: false, error: "task message prompt cannot be empty." });
	if (isRetiredRvfAutomaticMessageSource(source)) {
		return respond({ ok: false, error: "旧 RVF 自动投递已退役，仅保留历史读取。" });
	}
	// 主会话交接续跑是所属实例内部的系统续接来源，带着它会绕过交接期的自动动作暂停：不接受其他实例使用。
	if (source === "task_main_session_handover") {
		return respond({ ok: false, error: "这个消息来源只供所属实例内部使用。" });
	}
	if (sha256Hex(request.text) !== request.promptSha256) {
		return respond({ ok: false, error: "正文与摘要不一致，可能在传输中被改动；未投递。" });
	}

	// 实际投给会话的正文带来源行（单行斜杠命令除外，见 prefixTextWithPeerKanbanInstanceOriginLine）；
	// 账本的正文摘要与幂等比较都按这份实际正文算，这样投递协调器按「正文摘要」对账时与账本一致。
	const deliveredText = prefixTextWithPeerKanbanInstanceOriginLine(request.text, origin);
	const deliveredTextSha256 = sha256Hex(deliveredText);
	const requestedConversationSessionId = request.targetTaskConversationSessionId?.trim() || undefined;
	const isSameRequestAsRecorded = (existing: TaskMessageInjectionRecord) =>
		existing.prompt_sha256 === deliveredTextSha256 &&
		doesTaskMessageInjectionRecordMatchRequestedConversationSession(existing, requestedConversationSessionId) &&
		existing.required_native_independent_user_turn_session_id === undefined;
	const conflict = () =>
		respond({
			ok: false,
			idempotencyConflict: true,
			error: `Idempotency conflict for task "${taskId}" and key "${idempotencyKey}": prompt hash or target conversation session differs.`,
		});

	// 先按原请求身份查：已经受理过的请求一律返回当时的记录，不再看卡现在还在不在、代次还对不对。
	// 否则消息送达后卡被删除或重建，回执丢失的那次重试会得到「找不到任务」，调用方无从知道消息其实已经送到。
	const recordedByEarlierRequest = await readRecord(ledgerPath, taskId, owningInstanceLedgerIdempotencyKey);
	if (recordedByEarlierRequest) {
		return isSameRequestAsRecorded(recordedByEarlierRequest)
			? respond({ ok: true }, recordedByEarlierRequest)
			: conflict();
	}

	const { board, sessions } = await loadPersistedWorkspaceStateById(scope.workspaceId);
	const card = board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === taskId);
	if (!card) return respond({ ok: false, error: `Task "${taskId}" was not found on the owning instance.` });
	if (
		request.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
		card.createdAt !== request.expectedTaskIncarnationCreatedAtEpochMs
	) {
		return respond({ ok: false, error: "任务已被删除重建，引用的创建代次不再是当前这张卡；未投递。" });
	}

	if (request.agentIdleGate) {
		// 门控排队：记录本来就由 runtime 建，直接复用同机入口。
		const enqueueResponse = await deps.enqueueAgentIdleGatedProgrammaticTaskChatMessage(
			scope,
			{
				taskId,
				text: deliveredText,
				source,
				idempotencyKey: owningInstanceLedgerIdempotencyKey,
				promptSha256: deliveredTextSha256,
				...(requestedConversationSessionId ? { attemptId: requestedConversationSessionId } : {}),
				maxWaitForAgentIdleMs: request.agentIdleGate.maxWaitForAgentIdleMs,
			},
			evidence,
		);
		const record = await readRecord(ledgerPath, taskId, owningInstanceLedgerIdempotencyKey);
		return enqueueResponse.ok
			? respond({ ok: true }, record)
			: respond(
					{
						ok: false,
						error: enqueueResponse.error ?? "enqueueAgentIdleGatedProgrammaticTaskChatMessage failed.",
						...(enqueueResponse.idempotencyConflict ? { idempotencyConflict: true } : {}),
					},
					record,
				);
	}

	// 第一段（账本锁内）：幂等判定 + 落一条 pending。
	const preflight = await withTaskMessageInjectionLedgerLock<
		| { kind: "existing"; record: TaskMessageInjectionRecord }
		| { kind: "conflict" }
		| { kind: "target_session_mismatch" }
		| { kind: "created"; targetTaskConversationSessionId: string }
	>(ledgerPath, async (records) => {
		const existing = findTaskMessageInjectionRecord(records, taskId, owningInstanceLedgerIdempotencyKey);
		if (existing) {
			return {
				result: isSameRequestAsRecorded(existing) ? { kind: "existing", record: existing } : { kind: "conflict" },
			};
		}
		const target = resolveTaskChatMessageTargetConversationSessionSummary(
			card,
			sessions,
			requestedConversationSessionId,
		);
		if (!target) return { result: { kind: "target_session_mismatch" } };
		const pendingRecord = createPendingTaskMessageInjectionRecord({
			taskId,
			attemptId: target.taskId,
			source,
			idempotencyKey: owningInstanceLedgerIdempotencyKey,
			promptSha256: deliveredTextSha256,
			nowIso: new Date().toISOString(),
		});
		return {
			records: [...records, pendingRecord],
			result: { kind: "created", targetTaskConversationSessionId: target.taskId },
		};
	});
	if (preflight.kind === "conflict") return conflict();
	if (preflight.kind === "target_session_mismatch") {
		return respond({ ok: false, error: "目标会话不存在或不属于该任务。" });
	}
	// 同键重发：返回当前记录，不重新投递。回执丢失后的重试、并发的两次请求都落在这里。
	if (preflight.kind === "existing") return respond({ ok: true }, preflight.record);

	// 第二段（锁外）：真正投递。占着账本锁等 runtime 往返会堵死 runtime 自己的终态回写。
	const settleFailure = async (reason: TaskMessageTerminalDeliveryFailureReason, failureDetail?: string) => {
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId,
			idempotencyKey: owningInstanceLedgerIdempotencyKey,
			status: "delivery_failed",
			failureReason: reason,
			...(failureDetail ? { failureDetail } : {}),
			nowIso: new Date().toISOString(),
		});
	};
	let chatResponse: RuntimeTaskChatSendResponse;
	try {
		chatResponse = await deps.sendTaskChatMessage(
			scope,
			{
				taskId,
				targetTaskConversationSessionId: preflight.targetTaskConversationSessionId,
				text: deliveredText,
				mode: "act",
				source,
				idempotencyKey: owningInstanceLedgerIdempotencyKey,
				promptSha256: deliveredTextSha256,
				// Queue 里显示来源设备与发起方；显示标签与 source 的让位语义相互独立。
				deliveryOrigin: { messageType: "programmatic_injection", sourceLabel: queueSourceLabel },
			},
			evidence,
		);
	} catch (error) {
		await settleFailure("no_active_terminal_session", error instanceof Error ? error.message : String(error));
		return respond(
			{ ok: false, error: error instanceof Error ? error.message : String(error) },
			await readRecord(ledgerPath, taskId, owningInstanceLedgerIdempotencyKey),
		);
	}

	const summary = chatResponse.summary ?? null;
	if (!chatResponse.ok || !chatResponse.message?.id || !summary) {
		// 跨实例响应沿用既有字段（不改协议）；唤醒没成功的原因随账本的失败说明带回发起方。
		await settleFailure(
			chatResponse.terminalDelivery?.reason ?? "no_active_terminal_session",
			joinTaskMessageDeliveryFailureDetail(
				chatResponse.terminalDelivery?.failureNote ?? chatResponse.error,
				chatResponse.programmaticMessageSessionWake,
			),
		);
		return respond({ ok: true }, await readRecord(ledgerPath, taskId, owningInstanceLedgerIdempotencyKey));
	}

	const checkpoint = summary.latestTurnCheckpoint ?? null;
	const immediateStatus = chatResponse.terminalDelivery?.status ?? "accepted_pending_submit_confirmation";
	if (isTaskMessageTerminalDeliveryStatusSettled(immediateStatus)) {
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId,
			idempotencyKey: owningInstanceLedgerIdempotencyKey,
			status: immediateStatus,
			...(chatResponse.terminalDelivery?.reason ? { failureReason: chatResponse.terminalDelivery.reason } : {}),
			...(chatResponse.terminalDelivery?.failureNote
				? { failureDetail: chatResponse.terminalDelivery.failureNote }
				: {}),
			...(chatResponse.terminalDelivery?.codexNativePromptDeliveryEvidence
				? { codexNativePromptDeliveryEvidence: chatResponse.terminalDelivery.codexNativePromptDeliveryEvidence }
				: {}),
			...(checkpoint ? { turnId: String(checkpoint.turn), checkpointId: checkpoint.ref } : {}),
			nowIso: new Date().toISOString(),
		});
	} else if (checkpoint) {
		await withTaskMessageInjectionLedgerLock<null>(ledgerPath, async (records) => {
			const current = findTaskMessageInjectionRecord(records, taskId, owningInstanceLedgerIdempotencyKey);
			if (!current || isTaskMessageTerminalDeliveryStatusSettled(current.terminal_delivery_status)) {
				return { result: null };
			}
			return {
				records: records.map((record) =>
					record === current
						? { ...current, turn_id: String(checkpoint.turn), checkpoint_id: checkpoint.ref }
						: record,
				),
				result: null,
			};
		});
	}
	return respond({ ok: true }, await readRecord(ledgerPath, taskId, owningInstanceLedgerIdempotencyKey));
}
