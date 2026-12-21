import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { BoardPort } from "./board-port";

const reference = z.object({
	itemId: z.string(),
	occurrenceId: z.string(),
	revision: z.string(),
	questionId: z.string().optional(),
});
const conflict = z.object({ conflictId: z.string(), revision: z.string(), partId: z.string().optional() });
const inputEvidence = z.enum(["typed", "composed", "unknown", "pasted", "template", "ime", "mixed"]);
// 仅记录本次撰写的累计来源，不采集逐键内容。旧客户端和无法追溯的草稿没有此记录。
const draftHistory = z.object({
	edits: z.number().int().positive(),
	pasted: z.boolean(),
	dropped: z.boolean(),
	programmatic: z.boolean(),
});
export type DraftHistory = z.infer<typeof draftHistory>;
const entry = z
	.object({
		inputId: z.string().uuid(),
		text: z.string(),
		composed: z.boolean(),
		inputEvidence: inputEvidence.optional(),
		draftHistory: draftHistory.optional(),
		recordedAt: z.number(),
		browserSessionId: z.string(),
		turnId: z.string().optional(),
		inputStatus: z.enum([
			"received",
			"running",
			"completed",
			"interrupted",
			"unknown",
			"not_recorded",
			"failed",
			"filtered",
			"timed_out",
			"interrupted_before_start",
		]),
		reply: z.string().optional(),
		itemRef: reference.optional(),
		conflictRef: conflict.optional(),
	})
	.refine((e) => !(e.itemRef && e.conflictRef));
export const CHIEF_CONVERSATION_SCHEMA_VERSION = 1;
export const conversationSchema = z.object({
	v: z.literal(CHIEF_CONVERSATION_SCHEMA_VERSION),
	cursor: z.number().int().nonnegative(),
	threadId: z.string().uuid().optional(),
	messages: z.array(entry),
});
export type Conversation = z.infer<typeof conversationSchema>;
export type Exchange = z.infer<typeof entry>;
export const submission = z
	.object({
		inputId: z.string().uuid(),
		text: z
			.string()
			.max(6000)
			.refine((t) => t.trim().length > 0),
		inputEvidence: inputEvidence.default("unknown"),
		draftHistory: draftHistory.strict().optional(),
	})
	.strict();
export interface Opening {
	longTerm: string;
	decisions: { reference: string; status: string; content: string; quote: string; source: string; date: string }[];
	shortTerm: string;
	asOf: string;
	gaps: string[];
}
export interface ConversationDriver {
	run: (request: {
		threadId?: string;
		opening: Opening;
		text: string;
		signal: AbortSignal;
		onStart: (threadId: string, turnId: string) => Promise<void>;
	}) => Promise<string | null>;
}
export class DriverError extends Error {
	constructor(
		public status: "failed" | "filtered" | "timed_out",
		message: string,
	) {
		super(message);
	}
}
export class ConversationError extends Error {}

/** 同时只接纳一个原生回合。断线只查询，进程重启不重投归属未知的输入。 */
export class ConversationService {
	private accepting?: { inputId: string; promise: Promise<void> };
	private responding?: Promise<void>;
	private closing = false;
	private persistenceError = false;
	private active?: AbortController;
	private listeners = new Set<() => void>();
	constructor(
		private readonly board: BoardPort,
		private readonly driver: ConversationDriver,
		private state: Conversation,
		private readonly persist: (state: Conversation) => Promise<void>,
	) {}
	async recover() {
		for (const m of this.state.messages) {
			if (m.inputStatus === "received" || m.inputStatus === "running" || m.inputStatus === "not_recorded") {
				try {
					await this.board.record(m);
				} catch {
					if (m.inputStatus !== "not_recorded") await this.update({ ...m, inputStatus: "not_recorded" });
					continue;
				}
				await this.update({ ...m, inputStatus: m.inputStatus === "not_recorded" ? "failed" : "unknown" });
			}
		}
	}
	private notify() {
		for (const notify of this.listeners) {
			try {
				notify();
			} catch {
				this.listeners.delete(notify);
			}
		}
	}
	private async update(message: Exchange, threadId = this.state.threadId) {
		const messages = this.state.messages.slice();
		const index = messages.findIndex((m) => m.inputId === message.inputId);
		if (index === -1) messages.push(message);
		else messages[index] = message;
		const next = { ...this.state, messages, threadId, cursor: this.state.cursor + 1 };
		await this.persist(next);
		this.state = next;
		this.notify();
	}
	async close() {
		this.closing = true;
		await this.accepting?.promise.catch(() => {});
		this.active?.abort();
		await this.responding;
	}
	subscribe(notify: () => void) {
		this.listeners.add(notify);
		return () => this.listeners.delete(notify);
	}
	get cursor() {
		return this.state.cursor;
	}
	async snapshot(inputId?: string) {
		if (inputId && this.accepting?.inputId === inputId) await this.accepting.promise;
		const { messages, cursor } = this.state;
		const opening = await this.board.opening(messages);
		if (this.persistenceError) opening.gaps.push("结果未能保存，请核对存储并重启体验服务");
		const found = inputId ? messages.find((m) => m.inputId === inputId) : undefined;
		return {
			messages: messages.map(({ browserSessionId: _session, ...rest }) => rest),
			cursor,
			opening,
			asOf: opening.asOf,
			gaps: opening.gaps,
			writable: !this.closing && !this.persistenceError && !this.accepting && !this.active,
			inputStatus: found?.inputStatus ?? "not_found",
			turnId: found?.turnId,
		};
	}
	async submit(input: z.infer<typeof submission>, browserSessionId: string) {
		if (this.closing || this.persistenceError) throw new ConversationError("服务暂停写入，请核对存储");
		if (this.accepting?.inputId === input.inputId) await this.accepting.promise;
		const existing = this.state.messages.find((m) => m.inputId === input.inputId);
		if (existing) {
			if (
				existing.text !== input.text ||
				(existing.inputEvidence ?? (existing.composed ? "unknown" : "typed")) !== input.inputEvidence ||
				!isDeepStrictEqual(existing.draftHistory, input.draftHistory)
			)
				throw new ConversationError("同一输入编号的内容不同");
			return;
		}
		if (this.active || this.accepting) throw new ConversationError("上一轮仍在进行，请稍后再发");
		// 本人会话由 HTTP 入口验证。听写和输入法与键入同级，旧来源标记只可降级。
		const history = input.draftHistory;
		const message: Exchange = {
			...input,
			composed:
				!history ||
				history.pasted ||
				history.dropped ||
				history.programmatic ||
				["pasted", "template", "mixed", "composed"].includes(input.inputEvidence),
			browserSessionId,
			recordedAt: Date.now(),
			inputStatus: "received",
		};
		const promise = this.update(message);
		this.accepting = { inputId: input.inputId, promise };
		try {
			await promise;
			const stop = new AbortController();
			this.active = stop;
			this.responding = this.respond(message, stop).finally(() => {
				this.active = undefined;
				this.notify();
			});
		} finally {
			this.accepting = undefined;
		}
	}
	private async respond(message: Exchange, stop: AbortController) {
		let next = message;
		let confirmedThread = this.state.threadId;
		let recorded = false;
		try {
			await this.board.record(message);
			recorded = true;
			if (stop.signal.aborted) {
				next = { ...message, inputStatus: "interrupted_before_start" };
			} else {
				const reply = await this.driver.run({
					threadId: this.state.threadId,
					text: message.text,
					opening: await this.board.opening(this.state.messages),
					signal: stop.signal,
					onStart: async (threadId, turnId) => {
						confirmedThread = threadId;
						next = { ...message, turnId, inputStatus: "running" };
						await this.update(next, threadId);
					},
				});
				next =
					reply === null
						? { ...next, inputStatus: next.turnId ? "interrupted" : "interrupted_before_start" }
						: { ...next, inputStatus: "completed", reply };
			}
		} catch (error) {
			next = {
				...next,
				inputStatus: !recorded ? "not_recorded" : error instanceof DriverError ? error.status : "unknown",
			};
		}
		try {
			await this.update(next, confirmedThread);
		} catch {
			this.persistenceError = true;
			this.state = {
				...this.state,
				cursor: this.state.cursor + 1,
				threadId: confirmedThread,
				messages: [...this.state.messages.slice(0, -1), { ...next, reply: undefined, inputStatus: "unknown" }],
			};
		}
	}
	stop(inputId: string, turnId?: string) {
		const last = this.state.messages.at(-1);
		if (
			!this.active ||
			last?.inputId !== inputId ||
			last.turnId !== turnId ||
			(last.inputStatus === "running" && !turnId) ||
			!["received", "running"].includes(last.inputStatus)
		)
			throw new ConversationError("这一轮已结束或当前回合已变化");
		this.active.abort();
		return this.responding?.then(() => this.snapshot(inputId));
	}
}
