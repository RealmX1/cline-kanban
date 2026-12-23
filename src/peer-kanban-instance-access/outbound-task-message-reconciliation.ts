import { z } from "zod";
import {
	codexNativePromptDeliveryEvidenceSchema,
	codexNativePromptDeliveryOperationSchema,
} from "../core/api-contract";
import {
	peerKanbanInstanceOriginatedTaskMessageDeliveryResponseSchema,
	peerKanbanInstanceOriginatedTaskMessageStatusResponseSchema,
} from "../core/peer-kanban-instance-originated-task-message-contract";
import {
	buildTaskMessageInjectionMessageId,
	isTaskMessageInjectionRecordPossiblyDelivered,
	TASK_MESSAGE_TERMINAL_DELIVERY_FAILURE_REASONS,
	TASK_MESSAGE_TERMINAL_DELIVERY_STATUSES,
} from "../core/task-message-injection-ledger";
import { isTerminalInputBoxContention, TERMINAL_INPUT_BOX_FAILURE_NOTES } from "../core/terminal-input-box-contention";
import {
	claimOutboundChecks,
	delivered,
	digest,
	markUnknown,
	matchesIdentifier,
	type OutboundMessage,
	sameIntent,
	sameKey,
	updateOutbox,
} from "./outbound-task-messages";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceConfigurationGeneration } from "./peer-kanban-instance-active-endpoint-registry";
import {
	createPeerKanbanInstanceIngressTrpcClient,
	PeerKanbanInstanceIngressAccessTokenRejectedError,
} from "./peer-kanban-instance-ingress-outbound-client";
import { buildOwningInstanceLedgerIdempotencyKeyForPeerOriginatedTaskMessage } from "./peer-kanban-instance-originated-task-message-delivery";

const receiptSchema = z.object({
	task_id: z.string(),
	idempotency_key: z.string(),
	attempt_id: z.string().optional(),
	message_id: z.string(),
	prompt_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
	created_at: z.string().transform(Date.parse).pipe(z.number().finite()),
	terminal_delivery_status_updated_at: z.string().transform(Date.parse).pipe(z.number().finite()),
	terminal_delivery_status: z.enum(TASK_MESSAGE_TERMINAL_DELIVERY_STATUSES),
	terminal_delivery_failure_reason: z.enum(TASK_MESSAGE_TERMINAL_DELIVERY_FAILURE_REASONS).optional(),
	terminal_delivery_failure_detail: z
		.enum(Object.values(TERMINAL_INPUT_BOX_FAILURE_NOTES))
		.optional()
		.catch(undefined),
	submission_may_have_started: z.boolean().optional(),
	claude_inbox_delivery: z.object({ nativeEventId: z.string().min(1).optional() }).optional(),
	codex_native_prompt_delivery_evidence: codexNativePromptDeliveryEvidenceSchema.optional(),
	codex_native_prompt_delivery_operation: codexNativePromptDeliveryOperationSchema.optional(),
});

function nativeAcceptance(r: z.infer<typeof receiptSchema>) {
	const op = r.codex_native_prompt_delivery_operation;
	const accepted = op?.sendPhase === "native_accepted" ? op : undefined;
	return r.claude_inbox_delivery?.nativeEventId
		? "claude_inbox"
		: accepted?.ownedToolOutput?.accepted
			? "codex_tool_output"
			: (r.codex_native_prompt_delivery_evidence ?? accepted?.historicalAcceptanceEvidence)?.nativeUserMessageId
				? "codex_turn_start"
				: undefined;
}
// 直答可以当场核验加来源行后的摘要。原键查询没有来源行，须先排除同键不同请求。
export function applyReceipt(
	row: OutboundMessage,
	data: unknown,
	text?: string,
	cardCreatedAt?: number | null,
	identity: Target = row,
) {
	if (delivered(row) || row.status === "failed") return;
	const result = (
		text === undefined
			? peerKanbanInstanceOriginatedTaskMessageStatusResponseSchema
			: peerKanbanInstanceOriginatedTaskMessageDeliveryResponseSchema
	).safeParse(data);
	if (!result.success || !row.grantId) return markUnknown(row, "invalid");
	const response = result.data;
	const key = buildOwningInstanceLedgerIdempotencyKeyForPeerOriginatedTaskMessage(
		row.grantId,
		identity.idempotencyKey,
	);
	if (response.owningInstanceLedgerIdempotencyKey !== key) return markUnknown(row, "ambiguous", true);
	if ("idempotencyConflict" in response && response.idempotencyConflict) {
		markUnknown(row, "conflict", true);
		row.status = "failed";
		return;
	}
	if (("found" in response && !response.found) || !response.record)
		return markUnknown(row, "missing", "ok" in response && !response.ok);
	const parsed = receiptSchema.safeParse(response.record);
	if (!parsed.success) return markUnknown(row, "invalid");
	const r = parsed.data;
	if (
		r.task_id !== identity.taskId ||
		r.idempotency_key !== key ||
		r.message_id !== buildTaskMessageInjectionMessageId(identity.taskId, key) ||
		(row.attemptId && !matchesIdentifier(row.attemptId, r.attempt_id ?? r.task_id)) ||
		(row.remoteSha256 && row.remoteSha256 !== r.prompt_sha256) ||
		(row.remoteCreatedAt !== undefined && row.remoteCreatedAt !== r.created_at)
	)
		return markUnknown(row, "ambiguous", true);
	if (text !== undefined && "deliveredMessageOriginLine" in response) {
		const line = response.deliveredMessageOriginLine;
		if (digest(line === null ? text : `${line}\n\n${text}`) !== r.prompt_sha256)
			return markUnknown(row, "ambiguous", true);
	}
	if (
		(row.expectedCreatedAt !== undefined &&
			typeof cardCreatedAt === "number" &&
			row.expectedCreatedAt !== cardCreatedAt) ||
		r.created_at < (cardCreatedAt ?? row.expectedCreatedAt ?? 0)
	)
		return markUnknown(row, "replaced", true);
	if (r.terminal_delivery_status_updated_at < r.created_at) return markUnknown(row, "invalid");
	if (row.remoteStatus === "delivery_failed" && r.terminal_delivery_status === "accepted_pending_submit_confirmation")
		return;
	const native = nativeAcceptance(r);
	if (!native && row.remoteUpdatedAt !== undefined && r.terminal_delivery_status_updated_at < row.remoteUpdatedAt)
		return;
	row.nativeAcceptance = native;
	row.remoteSha256 = r.prompt_sha256;
	row.remoteCreatedAt = r.created_at;
	row.remoteUpdatedAt = r.terminal_delivery_status_updated_at;
	row.remoteStatus = r.terminal_delivery_status;
	row.failure = r.terminal_delivery_failure_reason;
	row.failureDetail =
		row.remoteStatus === "delivery_failed" && isTerminalInputBoxContention(row.failure)
			? r.terminal_delivery_failure_detail
			: undefined;
	row.updatedAt = Date.now();
	// 补充读卡暂时失败，保留回执字段和上次本机判定，下一轮仍可核实。
	if (cardCreatedAt === null) {
		markUnknown(row, "unconfirmed");
		return;
	}
	row.reason = undefined;
	if (row.remoteStatus === "delivered_and_submit_confirmed") row.status = "delivered";
	else if (row.remoteStatus === "delivered_queued_behind_active_agent_turn") row.status = "queued";
	else if (native) row.status = "native_accepted";
	else if (row.remoteStatus === "accepted_pending_submit_confirmation") row.status = "accepted";
	else if (
		!row.failure ||
		r.submission_may_have_started ||
		isTaskMessageInjectionRecordPossiblyDelivered({ ...r, claude_inbox_delivery: undefined }) ||
		row.failure === "superseded_by_later_delivery" ||
		(row.failure === "session_ended_before_delivery" && r.submission_may_have_started !== false)
	) {
		row.status = "unknown";
		row.reason = "unconfirmed";
	} else row.status = "failed";
	if (delivered(row) || row.status === "failed") row.nextCheckAt = null;
}

type Target = Pick<OutboundMessage, "instanceId" | "workspaceId" | "taskId" | "idempotencyKey" | "grantId">;
export function mergeQuery(entries: OutboundMessage[], target: Target, data: unknown, createdAt?: number | null) {
	const matches = entries.filter((row) => sameKey(row, target));
	const found = peerKanbanInstanceOriginatedTaskMessageStatusResponseSchema.safeParse(data).data?.found;
	const first = matches[0];
	const ambiguous = found && first && matches.some((other) => !sameIntent(other, first));
	let changed = false;
	for (const row of matches) {
		if (
			delivered(row) ||
			row.status === "failed" ||
			row.requests === 0 ||
			row.reason === "unpaired" ||
			row.reason === "replaced" ||
			row.reason === "revoked" ||
			row.reason === "ambiguous"
		)
			continue;
		const before = JSON.stringify(row);
		if (ambiguous) markUnknown(row, "ambiguous", true);
		else applyReceipt(row, data, undefined, createdAt, target);
		changed ||= before !== JSON.stringify(row);
	}
	return changed;
}

// 后台只持有两种 query。前台按键查询已有答复时仅补代次证据，绝不走发送入口。
export async function reconcileOutboundMessage(
	target: Target,
	peer: PairedPeerKanbanInstanceRecordWithAccessToken | null,
	signal: AbortSignal,
	answer?: unknown,
	start = getPeerKanbanInstanceConfigurationGeneration(target.instanceId),
	priorId?: string,
) {
	const generation = () => getPeerKanbanInstanceConfigurationGeneration(target.instanceId);

	const stop = (reason: "unpaired" | "revoked") =>
		updateOutbox((entries) => {
			if (generation() !== start) return false;
			const matches = entries.filter(
				(row) => sameKey(row, target) && (row.nextCheckAt !== null || row.status === "accepted"),
			);
			for (const row of matches) markUnknown(row, reason, true);
			return matches.length > 0;
		});
	if (generation() !== start) return "stale";
	if (!peer) return stop("unpaired");
	if (peer.grantId !== target.grantId) return stop("revoked");
	try {
		const client = createPeerKanbanInstanceIngressTrpcClient(
			{
				...buildOutboundEndpointFromPairedPeerRecord(peer),
				shouldObserveAccessTokenRejection: () => generation() === start,
			},
			{ workspaceId: target.workspaceId, requestTimeoutMs: 10_000 },
		);
		const { taskId, idempotencyKey } = target;
		const data =
			answer ??
			(await client.runtime.getPeerInstanceOriginatedTaskMessageStatus.query(
				{ taskId, idempotencyKey },
				{ signal },
			));
		const current = peerKanbanInstanceOriginatedTaskMessageStatusResponseSchema.safeParse(data).data;
		const receipt = current?.found ? receiptSchema.safeParse(current.record).data : undefined;
		const createdAt =
			receipt &&
			(receipt.terminal_delivery_status !== "accepted_pending_submit_confirmation" || nativeAcceptance(receipt))
				? await readRemoteCardCreation(client, taskId, signal)
				: undefined;
		if (generation() !== start || (signal.aborted && !current?.found)) return "stale";
		let mismatch = !!priorId && !!receipt && typeof createdAt === "number" && receipt.created_at < createdAt;
		const result = await updateOutbox((entries) => {
			if (generation() !== start) return false;
			const changed = mergeQuery(entries, target, data, createdAt);
			const original = priorId ? entries.find((row) => row.id === priorId) : undefined;
			mismatch ||=
				!!original &&
				(!sameKey(original, target) ||
					original.reason === "ambiguous" ||
					original.reason === "replaced" ||
					original.reason === "revoked");
			return changed;
		});
		return generation() !== start ? "stale" : mismatch ? "mismatch" : result;
	} catch (error) {
		if (generation() !== start) return "stale";
		if (tokenRejected(error)) return stop("revoked");
		return "ok";
	}
}

function tokenRejected(error: unknown) {
	return (
		error instanceof PeerKanbanInstanceIngressAccessTokenRejectedError ||
		(error instanceof Error && error.cause instanceof PeerKanbanInstanceIngressAccessTokenRejectedError)
	);
}

async function readRemoteCardCreation(
	client: ReturnType<typeof createPeerKanbanInstanceIngressTrpcClient>,
	taskId: string,
	signal: AbortSignal,
) {
	try {
		const card = await client.taskCardAction.readTaskCardWithBoardColumn.query({ taskId }, { signal });
		if (card.taskCardLookupOutcome === "task_card_found_on_workspace_board")
			return card.taskCardSnapshot.taskCard.createdAt;
	} catch (error) {
		// 补充读卡失败不抹掉已取得的回执，撤权除外。
		if (tokenRejected(error)) throw error;
		return null;
	}
	return undefined;
}

export function startOutboundMessageChecks() {
	const controller = new AbortController();
	let running = false;
	const tick = async () => {
		if (running || controller.signal.aborted) return;
		running = true;
		try {
			const rows = await claimOutboundChecks(Date.now());
			await Promise.all(
				rows.map(async (row) => {
					const generation = getPeerKanbanInstanceConfigurationGeneration(row.instanceId);
					const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(row.instanceId);
					if (!controller.signal.aborted)
						await reconcileOutboundMessage(
							row,
							peer,
							AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
							undefined,
							generation,
						);
				}),
			);
		} finally {
			running = false;
		}
	};
	const run = () => void tick().catch(() => undefined);
	const timer = setInterval(run, 5000);
	timer.unref();
	run();
	return () => {
		clearInterval(timer);
		controller.abort();
	};
}
