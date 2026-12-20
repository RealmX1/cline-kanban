import { createHash, randomUUID } from "node:crypto";
import { link, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { KanbanActor } from "../core/inter-work-unit-relation-ledger-event-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	TASK_MESSAGE_TERMINAL_DELIVERY_FAILURE_REASONS,
	TASK_MESSAGE_TERMINAL_DELIVERY_STATUSES,
} from "../core/task-message-injection-ledger";
import { TERMINAL_INPUT_BOX_FAILURE_NOTES } from "../core/terminal-input-box-contention";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";

const HOUR = 3_600_000;
const RETENTION = 30 * 24 * HOUR;
const MAX_ROWS = 2000;
const OFFSETS = [
	45_000,
	120_000,
	360_000,
	900_000,
	HOUR,
	3 * HOUR,
	8 * HOUR,
	16 * HOUR,
	24 * HOUR + 300_000,
	24.5 * HOUR,
] as const;
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
// 读取时只校验稳定的存储格式。出口规则可能更新，仅在新写入外部标识时应用。
const identifier = z
	.string()
	.min(1)
	.max(512)
	.regex(/^[^\p{Cc}]+$/u);
const writableIdentifier = identifier.refine((value) => scanOutboundWorkingAgentPromptForQuotaLeakage(value).allowed);
export const outboundMessageIntent = z.object({
	instanceId: z.string(),
	workspaceId: z.string(),
	taskId: z.string(),
	idempotencyKey: z.string(),
	promptSha256: sha,
	byteLength: z.number().int().nonnegative(),
	attemptId: z.string().optional(),
	expectedCreatedAt: z.number().optional(),
	maxWaitForAgentIdleMs: z.number().optional(),
});
export type OutboundMessageIntent = z.infer<typeof outboundMessageIntent>;
const rowSchema = outboundMessageIntent.extend({
	id: z.string().uuid(),
	preparedAt: z.number(),
	updatedAt: z.number(),
	instanceId: identifier,
	workspaceId: identifier,
	taskId: identifier,
	idempotencyKey: identifier,
	attemptId: identifier.optional(),
	grantId: identifier.nullable(),
	actorHash: sha,
	sender: z.object({ workspaceId: identifier, taskId: identifier, createdAt: z.number() }).optional(),
	redacted: z.boolean(),
	requests: z.number().int(),
	checks: z.number().int(),
	nextCheckAt: z.number().nullable(),
	status: z.enum(["preparing", "accepted", "delivered", "queued", "native_accepted", "failed", "unknown"]),
	reason: z
		.enum([
			"unpaired",
			"unconfirmed",
			"conflict",
			"ambiguous",
			"replaced",
			"revoked",
			"expired",
			"rejected",
			"unsafe_identifier",
			"missing",
			"invalid",
		])
		.optional(),
	remoteStatus: z.enum(TASK_MESSAGE_TERMINAL_DELIVERY_STATUSES).optional(),
	failure: z.enum(TASK_MESSAGE_TERMINAL_DELIVERY_FAILURE_REASONS).optional(),
	// 只保留本机认识的固定说明。未知版本文案和任意远端文本均不落盘。
	failureDetail: z.enum(Object.values(TERMINAL_INPUT_BOX_FAILURE_NOTES)).optional().catch(undefined),
	nativeAcceptance: z.enum(["claude_inbox", "codex_turn_start", "codex_tool_output"]).optional(),
	remoteSha256: sha.optional(),
	remoteCreatedAt: z.number().optional(),
	remoteUpdatedAt: z.number().optional(),
});
export type OutboundMessage = z.infer<typeof rowSchema>;
const documentSchema = z.object({
	schemaVersion: z.literal(1),
	entries: z.array(rowSchema),
	recoveredAt: z.number().optional(),
	truncatedAt: z.number().optional(),
	missedAt: z.number().optional(),
});
type Document = z.infer<typeof documentSchema>;
const path = () => join(getPeerKanbanInstanceAccessStorageDirectoryPath(), "outbound-task-messages.json");
const empty = (): Document => ({ schemaVersion: 1, entries: [] });
let missed: { path: string; at: number } | undefined;
export const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export function safeIdentifier(value: string) {
	return writableIdentifier.safeParse(value).success ? value : `sha256:${digest(value)}`;
}

async function read(): Promise<Document & { partial?: boolean }> {
	try {
		const raw: unknown = JSON.parse(await readFile(path(), "utf8"));
		const parsed = documentSchema.safeParse(raw);
		if (parsed.success) return parsed.data;
		// 仍能辨认的旧行随新账保留。出现坏行时保留完整原件。
		const partial = z.object({ schemaVersion: z.literal(1), entries: z.array(z.unknown()) }).safeParse(raw);
		if (!partial.success) throw parsed.error;
		const entries = partial.data.entries.flatMap((item: unknown) => {
			const result = rowSchema.safeParse(item);
			return result.success ? [result.data] : [];
		});
		return { ...empty(), entries, partial: true };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
		throw error;
	}
}

// 同一 HOME 可有多个 runtime。锁内只读改本地文件，绝不跨网络等待。坏文件原样保全，纯读不修复。
type OutboxChange = (entries: OutboundMessage[]) => boolean;
export async function updateOutbox(change: OutboxChange, now = Date.now(), reportMiss = false) {
	try {
		return await lockedFileSystem.withLock({ type: "file", path: path(), retries: [25, 50, 100] }, async () => {
			const doc = await read().catch((error: unknown) => {
				if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
				return { ...empty(), partial: true };
			});

			const recovered = doc.partial;
			if (recovered) {
				// 先保全旧 inode，原子替换失败时原路径仍可判定为损坏。
				await link(path(), `${path()}.${randomUUID()}.corrupt`);
				doc.recoveredAt = now;
			}
			const before = doc.entries.length;
			doc.entries = doc.entries.filter((row) => row.preparedAt > now - RETENTION);
			const gap = missed?.path === path() ? missed : undefined;

			const changed = change(doc.entries);
			if (!changed && !recovered && !gap && before === doc.entries.length) return "ok";
			if (gap) doc.missedAt = gap.at;
			if (doc.entries.length > MAX_ROWS) {
				doc.entries.length = MAX_ROWS;
				doc.truncatedAt = now;
			}
			await lockedFileSystem.writeJsonFileAtomic(path(), documentSchema.parse(doc), {
				lock: null,
				durable: true,
				fileMode: 0o600,
			});
			if (gap && missed === gap) missed = undefined;
			return recovered ? "recovered" : "ok";
		});
	} catch {
		if (reportMiss) missed = { path: path(), at: now };
		return "unavailable";
	}
}

// 限制发包路径等待的时间，不中断已经开始的原子写入。即使先返回，回执写入也排在准备记录之后。
export function createOutboundRecorder() {
	let previous: Promise<string> = Promise.resolve("ok");
	return async (change: OutboxChange) => {
		previous = previous.then((result) =>
			result === "unavailable" ? result : updateOutbox(change, Date.now(), true),
		);
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<string>((resolve) => {
			timer = setTimeout(() => resolve("timeout"), 450);
		});
		try {
			return await Promise.race([previous, timeout]);
		} finally {
			clearTimeout(timer);
		}
	};
}

export function delivered(row: OutboundMessage) {
	return row.status === "delivered" || row.status === "queued" || row.status === "native_accepted";
}

export const outboundListOptions = z.object({
	unresolved: z.boolean().optional(),
	limit: z.number().int().min(1).max(MAX_ROWS).optional(),
});
export async function listOutboundTaskMessages(
	input: z.infer<typeof outboundListOptions> = {},
	internal?: { includeReadStatus: true },
) {
	const options = outboundListOptions.parse(input);
	const doc = await read().catch(() => null);
	const now = Date.now();
	const entries = (doc?.entries ?? []).filter(
		(row) => row.preparedAt > now - RETENTION && (!options.unresolved || !delivered(row)),
	);
	const recent = (at?: number) => (at !== undefined && at > now - RETENTION ? at : undefined);
	const missedAt = recent(missed?.path === path() ? missed.at : doc?.missedAt);
	const recoveredAt = recent(doc?.recoveredAt);
	const truncatedAt = recent(doc?.truncatedAt);
	return {
		coverage: !doc ? "unavailable" : doc.partial || missedAt || recoveredAt || truncatedAt ? "gap" : "ok",
		// 只供本机监控分辨「这一拍仍有坏行」与历史丢失，保持现有 CLI 和对外查询不变。
		...(internal?.includeReadStatus ? { partial: doc?.partial === true } : {}),
		missedAt,
		recoveredAt,
		truncatedAt,
		total: entries.length,
		items: entries.slice(0, options.limit ?? MAX_ROWS),
	};
}

export function createOutboundMessage(
	intent: OutboundMessageIntent,
	grant: string | null,
	actor: KanbanActor | null,
	id: string,
	now = Date.now(),
): OutboundMessage {
	const card = actor?.kanbanActorKind === "kanban_board_card_work_unit" ? actor.actingKanbanBoardCardWorkUnit : null;
	const redacted = [
		intent.instanceId,
		intent.workspaceId,
		intent.taskId,
		intent.idempotencyKey,
		grant,
		intent.attemptId,
	].some((v) => v != null && !writableIdentifier.safeParse(v).success);
	const canQuery = grant !== null && !redacted;
	return {
		...intent,
		id,
		preparedAt: now,
		updatedAt: now,
		grantId: grant ? safeIdentifier(grant) : null,
		instanceId: safeIdentifier(intent.instanceId),
		workspaceId: safeIdentifier(intent.workspaceId),
		taskId: safeIdentifier(intent.taskId),
		idempotencyKey: safeIdentifier(intent.idempotencyKey),
		attemptId: intent.attemptId ? safeIdentifier(intent.attemptId) : undefined,
		actorHash: digest(JSON.stringify(actor)),
		sender: card
			? {
					workspaceId: safeIdentifier(card.workspaceId),
					taskId: safeIdentifier(card.taskId),
					createdAt: card.taskIncarnationCreatedAtEpochMs,
				}
			: undefined,
		redacted,
		requests: grant ? 1 : 0,
		checks: 0,
		nextCheckAt: canQuery ? now + OFFSETS[0] : null,
		status: canQuery ? "preparing" : "unknown",
		reason: !grant ? "unpaired" : !canQuery ? "unsafe_identifier" : undefined,
	};
}

export function matchesIdentifier(stored: string, raw: string) {
	return stored === raw || (stored.startsWith("sha256:") && stored === `sha256:${digest(raw)}`);
}
export function sameKey(
	row: OutboundMessage,
	target: Pick<OutboundMessage, "instanceId" | "workspaceId" | "grantId" | "taskId" | "idempotencyKey">,
) {
	return (
		row.grantId === target.grantId &&
		matchesIdentifier(row.instanceId, target.instanceId) &&
		matchesIdentifier(row.workspaceId, target.workspaceId) &&
		matchesIdentifier(row.taskId, target.taskId) &&
		matchesIdentifier(row.idempotencyKey, target.idempotencyKey)
	);
}
export function sameIntent(a: OutboundMessage, b: OutboundMessage) {
	return a.promptSha256 === b.promptSha256 && a.attemptId === b.attemptId && a.actorHash === b.actorHash;
}

export function markUnknown(row: OutboundMessage, reason: OutboundMessage["reason"], stop = false) {
	if (delivered(row) || row.status === "failed" || (!stop && row.status === "accepted")) return;
	row.status = "unknown";
	row.reason = reason;
	row.updatedAt = Date.now();
	if (stop) row.nextCheckAt = null;
}

// 先持久扣次数，跨进程重读时已错过的时点不连发。末次占用期间崩溃也会在下一次扫描收口。
export async function claimOutboundChecks(now: number) {
	const due: OutboundMessage[] = [];
	const snapshot = await read().catch(() => null);
	if (
		!snapshot?.entries.some(
			(row) => row.preparedAt <= now - RETENTION || (row.nextCheckAt !== null && row.nextCheckAt <= now),
		)
	)
		return due;
	const result = await updateOutbox((entries) => {
		let changed = false;
		for (const row of entries) {
			if (row.nextCheckAt === null || row.nextCheckAt > now) continue;
			changed = true;
			if (row.checks >= OFFSETS.length || now >= row.preparedAt + 25 * HOUR) {
				markUnknown(row, "expired", true);
				continue;
			}
			if (row.status === "preparing") markUnknown(row, "unconfirmed");
			row.checks++;
			const next = OFFSETS.find((offset) => row.preparedAt + offset > now + 15_000);
			row.nextCheckAt = row.preparedAt + (next ?? 25 * HOUR);
			due.push(row);
			if (due.length === 2) break;
		}
		return changed;
	}, now);
	return result === "unavailable" ? [] : due;
}
