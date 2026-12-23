import { join } from "node:path";
import { setImmediate as yieldToBrowser } from "node:timers/promises";
import { type BoardPort, type LocalPort, type Reading, safeForPreview, trialStorage } from "./board-port";
import { ConversationConnection } from "./connection";
import { ConversationService, type Exchange } from "./conversation";
import { launchModel } from "./model-process";
import { openTopics, ownership } from "./topics";

type LocalControl = LocalPort & {
	activeReference(delegationId: string): Promise<string>;
	apply(id: string, text: string, reading: Reading, device: string, replyTo?: string): Promise<string | undefined>;
	keepRequirement(inputId: string, text: string, replyTo?: string): Promise<boolean | null>;
	noteRevisionRetry(delegationId: string): Promise<void>;
};
type Binding = { control: LocalControl; delegationId: string; discussionId: string };
export interface HostOptions {
	root: string;
	instanceId: string;
	intentRoot: string;
	readOnly: boolean;
	onDisconnect: () => void;
	binding: () => Binding | null;
	deliveryNotes: () => string[];
	cancelled?: () => string[];
	followUp: (inputId: string, text: string, reference: string, retry?: boolean) => Promise<undefined | "revision">;
	childEntry?: string;
}
export type TrialBasis = { discussionId: string; inputId: string; text: string; reference: string | null };
export interface TrialHost {
	connection: ConversationConnection;
	close(): Promise<void>;
	recover?(control: LocalControl): Promise<void>;
	basis(reference?: string, discussionId?: string, inputId?: string): Promise<TrialBasis | null>;
	issue(control: LocalControl, basis: TrialBasis): Promise<string>;
	report(discussionId: string, requestId: string, text: string): Promise<string | null>;
}
function deliveryFailure(error: unknown) {
	const hint = error instanceof Error ? error.message : "";
	switch (hint) {
		case "执行卡尚未核对最新要求":
			return "没有转告。执行卡还没核对你最新的要求。";
		case "同一条消息的结果还未核清，请先查看原回执。":
			return "先前的同一条消息结果未知，没有重复发送。";
		case "试用已暂停，没有派送。":
		case "试用已暂停":
			return "试用已暂停，没有发送。";
		case "工作要求有变，需核实后再继续":
		case "这条要求也用于别的工作，不能在单卡试用中更改":
		case "工作依据未读全":
			return "没有发送。请先核对这张卡现在要按哪条要求做。";
		default:
			return "没有确认执行卡收到这条消息。请先查看投递结果，不要重复发送。";
	}
}
function forward(message: Exchange) {
	if (message.composed || message.program) return null;
	const captured = /^\s*(?:请)?转告(?:执行卡)?\s*[：:]\s*(\S[\s\S]*)$/u.exec(message.text)?.[1]?.trim();
	return captured && safeForPreview(captured) ? captured : null;
}
// 独立的重派判断只能选择是否以当前决定继续。旧消息内容不作为执行指令。
function requestToContinue(m: Exchange) {
	return (
		!m.composed &&
		!m.program &&
		/(继续|接着做|重新派|重派|重新交给|重新安排|再派)/u.test(m.text) &&
		!/(不|别|勿|禁止|取消本次|不要|暂停|停止|能否|是否|[?？]|[“”「」])/u.test(m.text)
	);
}

/** 所属运行时持有正式记录及写端。子进程只持有模型私有目录和受限的推理管道。 */
export async function launchHost(options: HostOptions): Promise<TrialHost> {
	const { root, instanceId, intentRoot, readOnly } = options;
	const store = await trialStorage(root, instanceId, intentRoot, readOnly);
	let state = store.state;
	let closed = false;
	const model = readOnly ? null : await launchModel(join(root, "model"), options.onDisconnect, options.childEntry);
	const current = () => (closed || readOnly ? null : options.binding());
	const matches = (owner: Binding) => {
		const now = current();
		return (
			now?.control === owner.control &&
			now.delegationId === owner.delegationId &&
			now.discussionId === owner.discussionId
		);
	};
	// 本人输入的归属在受理时预留，等待分线和判别期间不能按旧要求交付。
	let reservation: { owner: Binding; expected: string; id: string } | undefined;
	let deliveryNote = "";
	const remember = (message: string) => {
		deliveryNote = message;
		return message;
	};
	const board: BoardPort = {
		...store.board,
		readOnly,
		async reserveInput(message) {
			reservation = undefined;
			const owner = current();
			if (!owner || message.fresh) return;
			const expected = await owner.control.activeReference(owner.delegationId);
			if (!matches(owner)) throw new Error("试用状态已变");
			await owner.control.reserve(message.inputId, message.text, expected, message.recordedAt);
			reservation = { owner, expected, id: message.inputId };
		},
		async onRoute(message, discussion, signal) {
			const pending = reservation;
			const request = forward(message);
			if (!pending || pending.id !== message.inputId || !model) {
				if (request) return remember("这条消息没有转告。请在试用开启后，回到原来的讨论再发。");
				return;
			}
			reservation = undefined;
			const { owner, expected } = pending;
			if (!matches(owner) || signal.aborted) return request ? remember("试用已暂停，没有发送。") : undefined;
			const { control } = owner;
			const apply = (kind: "unrelated" | "clarify") =>
				control.apply(message.inputId, message.text, { kind }, instanceId);
			if (discussion !== owner.discussionId) {
				await apply("unrelated");
				if (request) return remember("没有转告。请回到原来讨论这张卡的对话再发。");
				return;
			}
			const dispatch = async (text: string, retry: boolean) => {
				try {
					const journal = await control.read();
					if (journal.inputs.some((i) => i.expected && ["pending", "clarify"].includes(i.result)))
						return remember("没有发送。请先说清对这张卡的要求是否有变。");
					if (!(await store.current(expected))) return remember("没有发送。当前要求需要核对。");
					if (!matches(owner) || signal.aborted) return remember("试用已暂停，没有发送。");
					const result = await options.followUp(message.inputId, text, expected, retry);
					if (result === "revision") {
						await control.noteRevisionRetry(owner.delegationId).catch(() => undefined);
						return remember("最新的要求变更通知已重新排队，等执行卡确认收到。");
					}
					return remember("跟进消息已排队，等执行卡确认收到。");
				} catch (error) {
					return remember(deliveryFailure(error));
				}
			};
			if (request) {
				try {
					await apply("unrelated");
				} catch (error) {
					return remember(deliveryFailure(error));
				}
				return dispatch(request, false);
			}
			const cancelled = options.cancelled?.().filter(safeForPreview) ?? [];
			const retry = requestToContinue(message) && cancelled.length > 0;
			try {
				if (!message.composed && /不变[。！!]?$/u.test(message.text.trim()) && (await store.typed(message))) {
					const resolved = await control.keepRequirement(message.inputId, message.text, message.replyTo);
					if (resolved !== null)
						return resolved
							? message.replyTo && !/所有|都|全部/u.test(message.text)
								? "已确认，你回复的这项要求保持不变。"
								: "已确认，这张卡的要求保持不变。"
							: "还有要求未核实。请回复对应的消息，若均无变化，请明确写下「所有要求不变」。";
				}
				const subject = await control.subject(expected);
				const reading = await model.interpret(message.text, subject, signal, retry ? cancelled : []);
				if (!matches(owner) || signal.aborted) return retry ? remember("试用已暂停，没有发送。") : undefined;
				if (reading.kind === "continue") {
					if (!retry) {
						await apply("clarify");
						return;
					}
					await apply("unrelated");
					if (
						(await store.current(expected)) !== subject ||
						!matches(owner) ||
						signal.aborted ||
						!(options.cancelled?.() ?? []).some((item) => cancelled.includes(item))
					)
						return remember("这次没有重新发送。请先核对当前要求和原投递结果。");
					return dispatch(
						`请先核对这张卡已有的进展，按当前已确认的要求继续。不要重复已完成的工作。\n${subject}`,
						true,
					);
				}
				const outcome = reading.kind === "issue" ? { kind: "clarify" as const } : reading;
				await control.apply(message.inputId, message.text, outcome, instanceId, message.replyTo);
			} catch {
				// 原话已收。坏行、共享决定、错任期或判读不明均保留待核实状态。
				if (matches(owner)) await apply("clarify").catch(() => undefined);
				if (retry) return remember("没有确认是否需要重新发送。请先核对当前要求。");
			}
		},
		async opening(messages) {
			const opening = await store.board.opening(messages);
			const owner = current();
			const notes = options.deliveryNotes().filter(safeForPreview);
			if (deliveryNote) notes.push(`上一次跟进操作：${deliveryNote}`);
			if (owner) {
				try {
					const { state, open } = await owner.control.status();
					const waiting = state.inputs.filter((i) => i.result === "pending" || i.result === "clarify");
					if (waiting.length)
						notes.push("改口有待核实，尚不能确认已按新要求办理。请说清新的要求，或明确写下「所有要求都不变」。");
					if (open.length) notes.push(`${open.length} 件巡检事项待处理`);
					const reference = await owner.control.activeReference(owner.delegationId);
					const content = await store.current(reference);
					if (content) notes.unshift(`本次委托当前要求：${content}`);
					else notes.unshift("本次委托的当前要求待核实");
				} catch {
					notes.unshift("委托记录待核实");
				}
			}
			if (notes.length) opening.shortTerm = notes.join("\n");
			return opening;
		},
	};
	const service = new ConversationService(
		board,
		model ?? {
			async run() {
				throw new Error("禁写启动");
			},
		},
		state,
		async (next) => {
			await store.save(next);
			state = next;
		},
	);
	const connection = new ConversationConnection(service);
	async function close() {
		if (closed) return;
		closed = true;
		await Promise.all([connection.close(), model?.close()]);
	}
	try {
		if (!readOnly) await service.recover();
	} catch (error) {
		await close();
		throw error;
	}
	async function basis(reference?: string, discussionId?: string, inputId?: string): Promise<TrialBasis | null> {
		if (closed || readOnly) return null;
		const captured = state;
		const owners = ownership(captured.messages);
		const latest = [...captured.messages]
			.reverse()
			.find(
				(m) =>
					!m.program &&
					(!inputId || m.inputId === inputId) &&
					(!discussionId || (owners.get(m.inputId) ?? "main") === discussionId),
			);
		if (!latest || latest.inputStatus !== "completed" || !latest.turnId) return null;
		const discussion = owners.get(latest.inputId) ?? "main";
		if (discussion === "main" ? !captured.threadId : !openTopics(captured.messages).has(discussion)) return null;
		const text = reference ? await store.current(reference) : (await store.typed(latest)) ? latest.text : null;
		if (!text || closed || state !== captured) return null;
		return { discussionId: discussion, inputId: latest.inputId, text, reference: reference ?? null };
	}
	return {
		connection,
		close,
		basis,
		async recover(control) {
			if (closed || readOnly) return;
			await control.reconcileInputs(new Set(state.messages.filter((m) => !m.program).map((m) => m.inputId)));
		},
		async issue(control, preview) {
			const actual = await basis(preview.reference ?? undefined, preview.discussionId, preview.inputId);
			if (!actual || actual.text !== preview.text || actual.reference !== preview.reference)
				throw new Error("签发依据已改变");
			if (actual.reference) return actual.reference;
			const original = state.messages.find((m) => m.inputId === actual.inputId);
			if (!original) throw new Error("签发依据缺失");
			await control.reserve(actual.inputId, actual.text, null, original.recordedAt);
			const reference = await control.apply(
				actual.inputId,
				actual.text,
				{ kind: "issue", quote: actual.text },
				instanceId,
			);
			if (!reference || (await store.current(reference)) !== actual.text) throw new Error("签发依据未能读回");
			return reference;
		},
		async report(discussionId, requestId, text) {
			const owner = current();
			if (!model || !owner || discussionId !== owner.discussionId || !safeForPreview(text) || !text.trim())
				return null;
			await yieldToBrowser();
			return service.receiveReport(discussionId, requestId, text, () => matches(owner), model.read);
		},
	};
}
