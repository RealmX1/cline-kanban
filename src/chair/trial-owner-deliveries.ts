import { TRPCError } from "@trpc/server";
import {
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	isTaskMessageInjectionRecordPossiblyDelivered,
	readTaskMessageInjectionLedger,
	resolveTaskMessageNativeAcceptance,
	type TaskMessageInjectionRecord,
} from "../core/task-message-injection-ledger";
import { readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus } from "../state/queued-task-prompt-delivery-store";
import { getWorkspaceDirectoryPath } from "../state/workspace-state";
import {
	type AgentIdleGatedProgrammaticTaskChatMessageQueueDependencies,
	cancelProgrammaticTaskChatMessageStillAwaitingAgentIdle,
} from "../trpc/agent-idle-gated-programmatic-task-chat-message-enqueue";
import type { DependentTask } from "../user-intent-records/task-decision-dependencies";
import { sha256Hex } from "../user-intent-records/utterance-index";
import { openDatabase } from "./grant";

type Journal = ReturnType<typeof openDatabase>;
type DeliveryRow = { id: string; digest: string; summary: string; grant_id: string; rejected: number };
export type TrialDelivery = {
	deliveryId: string;
	revisionDigest?: string;
	summary?: string;
	status: "unknown" | "cancelled" | "queued" | "delivered";
};

export function deliveryStatus(
	row: Pick<DeliveryRow, "digest">,
	record: TaskMessageInjectionRecord | null | undefined,
): TrialDelivery["status"] {
	if (!record || record.source !== "chief_of_staff" || record.prompt_sha256 !== row.digest) return "unknown";
	if (resolveTaskMessageNativeAcceptance(record)) return "delivered";
	if (record.terminal_delivery_status === "delivery_failed") {
		if (
			record.submission_may_have_started ||
			isTaskMessageInjectionRecordPossiblyDelivered(record) ||
			(record.codex_native_prompt_delivery_operation &&
				record.codex_native_prompt_delivery_operation.sendPhase !== "registered")
		)
			return "unknown";
		return "cancelled";
	}
	if (
		record.terminal_delivery_status === "accepted_pending_submit_confirmation" &&
		(record.agent_idle_gate_passed_at || record.agent_idle_gated_queue_entry_id)
	)
		return "queued";
	return "unknown";
}

/** 保留按卡代次和原投递号的内容摘要。解管不删除回执，迟到的原生证据仍能消除未知。 */
export class TrialDeliveries {
	constructor(
		private readonly task: DependentTask,
		private readonly journal: string,
		private readonly assertPrompt: (text: string) => void,
		private readonly queue: Pick<
			AgentIdleGatedProgrammaticTaskChatMessageQueueDependencies,
			"notifyQueueMutated"
		> = {},
	) {}
	reserve(db: Journal, id: string, grant: string, text: string, label?: string) {
		this.assertPrompt(text);
		const summary = (label ?? text).replace(/\s+/gu, " ").slice(0, 80);
		this.assertPrompt(summary);
		db.prepare("INSERT INTO trial_outgoing(id,task,created,grant_id,digest,summary) VALUES(?,?,?,?,?,?)").run(
			id,
			this.task.taskId,
			this.task.taskCreatedAt,
			grant,
			sha256Hex(text),
			summary,
		);
	}
	private rows() {
		const db = openDatabase(this.journal);
		try {
			return db
				.prepare(
					"SELECT t.id,grant_id,digest,summary,r.id IS NOT NULL AS rejected FROM trial_outgoing t LEFT JOIN trial_enqueue_rejections r ON t.id=r.id WHERE task=? AND created=? ORDER BY t.rowid",
				)
				.all(this.task.taskId, this.task.taskCreatedAt) as DeliveryRow[];
		} finally {
			db.close();
		}
	}
	// 仅显式拒绝且统一账本和队列均可读、均无此请求才证明从未发出。丢响应不经过此分支。
	async rejected(id: string) {
		const ledger = await readTaskMessageInjectionLedger(
			getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(this.task.workspaceId)),
		);
		if (findTaskMessageInjectionRecord(ledger, this.task.taskId, id)) return;
		const queue = await readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus(this.task.workspaceId);
		if (
			queue.filePresentButUnreadable ||
			Object.values(queue.snapshot.entriesByTaskId)
				.flat()
				.some((e) => e.programmaticInjectionLedgerReceiptLink?.injectionLedgerIdempotencyKey === id)
		)
			return;
		const db = openDatabase(this.journal);
		try {
			db.prepare("INSERT OR IGNORE INTO trial_enqueue_rejections(id) VALUES(?)").run(id);
		} finally {
			db.close();
		}
	}
	private async project(rows: DeliveryRow[]): Promise<TrialDelivery[]> {
		if (!rows.length) return [];
		const ledger = await readTaskMessageInjectionLedger(
			getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(this.task.workspaceId)),
		).catch(() => []);
		return rows.map((row) => {
			const record = findTaskMessageInjectionRecord(ledger, this.task.taskId, row.id);
			const result: TrialDelivery = {
				deliveryId: row.id,
				status: !record && row.rejected ? "cancelled" : deliveryStatus(row, record),
			};
			// 终端通道没有 Codex API 接受回执。仅供受管转录按原操作与完整正文补证，不凭终态解冻。
			if (
				row.id.startsWith("user-intent-") &&
				record?.source === "chief_of_staff" &&
				record.prompt_sha256 === row.digest &&
				record.terminal_delivery_status === "delivered_and_submit_confirmed" &&
				result.status === "unknown"
			)
				result.revisionDigest = row.digest;
			try {
				this.assertPrompt(row.summary);
				result.summary = row.summary;
			} catch {
				/* 不向下游传递受限内容。 */
			}
			return result;
		});
	}
	async read(current?: (grant: string) => boolean) {
		const rows = this.rows();
		const items = await this.project(rows);
		if (current)
			items.forEach((item, i) => {
				if (item.status === "queued" && !current(rows[i].grant_id)) item.status = "unknown";
			});
		return items;
	}
	async assertNew(text: string) {
		const digest = sha256Hex(text);
		const rows = this.rows().filter((r) => r.digest === digest);
		if (!rows.length) return;
		const statuses = await this.project(rows);
		if (
			statuses.some((x) => x.status === "unknown" || x.status === "queued") ||
			this.rows().some((r) => r.digest === digest && !rows.some((old) => old.id === r.id))
		)
			throw new TRPCError({ code: "CONFLICT", message: "同一条消息的结果还未核清，请先查看原回执。" });
	}
	async cancelQueued(grant?: string) {
		for (const item of await this.project(this.rows().filter((r) => !grant || grant === r.grant_id))) {
			if (item.status === "queued" || item.status === "unknown") {
				await cancelProgrammaticTaskChatMessageStillAwaitingAgentIdle(
					this.queue,
					this.task.workspaceId,
					this.task.taskId,
					item.deliveryId,
				).catch(() => null);
			}
		}
	}
}
