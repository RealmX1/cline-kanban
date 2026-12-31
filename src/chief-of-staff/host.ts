import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setImmediate as yieldToBrowser } from "node:timers/promises";
import {
	type BoardPort,
	type CardFacts,
	type LocalPort,
	type Reading,
	safeForPreview,
	safeLookupReply,
	trialStorage,
} from "./board-port";
import { ConversationConnection } from "./connection";
import { type ConversationDriver, ConversationService, type Exchange, questionOnlyReason } from "./conversation";
import type { LookupTask } from "./lookup";
import { launchModel } from "./model-process";
import {
	asChange,
	asksOpinion,
	clarification,
	classify,
	lookupAfterFailure,
	needsContext,
	splitQuestion,
} from "./requirement";
import { openTopics, ownership, selectTopic } from "./topics";

type LocalControl = LocalPort & {
	activeReference(delegationId: string): Promise<string>;
	apply(id: string, text: string, reading: Reading, device: string, replyTo?: string): Promise<string | undefined>;
	keepRequirement(inputId: string, text: string, replyTo?: string): Promise<boolean | null>;
	noteRevisionRetry(delegationId: string): Promise<void>;
	reconsider(id: string, text: string, delegation: string): Promise<string>;
	confirmChange(
		inputId: string,
		text: string,
		expected: string,
		proposal: string,
		selectionId: string,
		browserSessionId: string,
		accept: boolean,
	): Promise<void>;
};
type Binding = { control: LocalControl; delegationId: string; discussionId: string; revision?: string };
export interface HostOptions {
	root: string;
	instanceId: string;
	intentRoot: string;
	readOnly: boolean;
	task?: LookupTask;
	facts?: CardFacts;
	configuredReference?: string;
	cockpit?: () => Promise<{ status: string; checkedAt?: string } | null>;
	accepting?: () => boolean;
	card?: () => Promise<{ title: string; prompt: string; fingerprint: string }>;
	questionsOnly?: (previewError: unknown) => Promise<boolean>;
	progress?: () => Promise<{ received?: boolean; candidate: string; reports: string[] } | undefined>;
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
	busy(): boolean;
	reconsider(inputId: string, revision: string): Promise<void>;
	confirmChange(
		inputId: string,
		revision: string,
		selectionId: string,
		session: string,
		accept: boolean,
	): Promise<void>;
	ensureMainThread(): Promise<void>;
	recover?(control: LocalControl, delegationId?: string, revision?: string): Promise<void>;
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
function workRequest(kind: ReturnType<typeof classify>["kind"]) {
	return kind === "issue" || kind === "clarify" || kind === "revise" || kind === "withdraw";
}

const remoteWorkReply = "这句话已记下，没有改动任何卡。派活和改口请到全局 Agent 所在的设备上说。";
const questionsOnlyReply =
	"现在只能问答，还不能派活。这句话没有派给任何卡。要动手的事，请到对应的卡里说。想查以前说过什么、做到哪了，可以直接问我。";

const relayText = /^\s*(?:请)?转告(?:执行卡)?\s*[：:]\s*(\S[\s\S]*)$/u;
const continueText = /(继续|接着做|重新派|重派|重新交给|重新安排|再派)/u;
const excludeContinue = /(不|别|勿|禁止|取消本次|不要|暂停|停止|能否|是否|[?？]|[“”「」])/u;
function forward(message: Exchange) {
	if (message.composed || message.program) return null;
	const captured = relayText.exec(message.text)?.[1]?.trim();
	return captured && safeForPreview(captured) ? captured : null;
}
// 独立的重派判断只能选择是否以当前决定继续。旧消息内容不作为执行指令。
function requestToContinue(m: Exchange) {
	return !m.composed && !m.program && continueText.test(m.text) && !excludeContinue.test(m.text);
}

// 只决定是否在回答中提示没有执行，不生成执行请求。模型直接返回 lookup 时不一定提供附问。
function workNotice(text: string, reading: ReturnType<typeof classify>, statement?: string) {
	if (workRequest(reading.kind) || reading.kind === "continue" || relayText.test(text)) return true;
	const first = (statement ?? text.split(/[，,。；;\n]/u, 1)[0] ?? "").trim();
	if (!first || /[?？]|之后|那次|不是|要不要|行不行|能不能|可不可以/u.test(first)) return false;
	if (
		/[，,。；;！!\n]\s*(?:要不要|能不能|可不可以|是不是|行不行|好不好|可以吗)(?:这样|这么|改|做|办|调整)*[呢吗吧？?。!！\s]*$/u.test(
			text,
		)
	)
		return false;
	if (/举例|打比方|比如说|引用|[他她]说|有人说|不是让|(?:不用|不必|不需要|不是要)改/u.test(text)) return false;
	const continuation = continueText.exec(first);
	if (continuation && /^(?:请)?$/u.test(first.slice(0, continuation.index)) && !excludeContinue.test(first))
		return true;
	if (reading.kind !== "lookup") return /^(?:所有要求)?不变[。！!]?$/u.test(first);
	if (!/^(?:请(?:你)?|帮我|麻烦你|现在)?(?:把|改为|改成|撤回|取消)/u.test(first)) return false;

	return classify(first, { kind: "unrelated" }, true).kind === "clarify";
}

/** 所属运行时持有正式记录及写端。子进程只持有模型私有目录和受限的推理管道。 */
export async function launchHost(options: HostOptions): Promise<TrialHost> {
	const { root, instanceId, intentRoot, readOnly } = options;
	if (options.task && options.task.instanceId !== instanceId) throw new Error("试用卡与宿主的所属实例不符");
	const store = await trialStorage(root, instanceId, intentRoot, readOnly, undefined, options.facts);
	let state = store.state;
	let closed = false;
	const model = readOnly ? null : await launchModel(join(root, "model"), options.onDisconnect, options.childEntry);
	const current = () => (closed || readOnly ? null : options.binding());
	const matches = (owner: Binding) => {
		const now = current();
		return (
			now?.control === owner.control &&
			now.revision === owner.revision &&
			now.delegationId === owner.delegationId &&
			now.discussionId === owner.discussionId
		);
	};
	// 本人输入的归属在受理时预留，等待分线和判别期间不能按旧要求交付。
	let reservation: { owner: Binding; expected: string | null; id: string } | undefined;
	let basisInput: { inputId: string; fingerprint?: string } | undefined;
	const mainAnchor = randomUUID();
	const selectedCard = async () => {
		try {
			return { card: await options.card?.(), questionsOnly: false };
		} catch (error) {
			return { card: undefined, questionsOnly: (await options.questionsOnly?.(error)) ?? false };
		}
	};
	const interpret = async (
		message: Exchange,
		discussion: string,
		subject: string | null,
		signal: AbortSignal,
		cancelled: string[] = [],
	) => {
		if (!model) throw new Error("暂时无法判读");
		const { card, questionsOnly } = await selectedCard();
		const owners = ownership(state.messages);
		const recent = state.messages
			.filter(
				(m) =>
					m.inputId !== message.inputId &&
					!m.program &&
					!m.lookup &&
					m.inputStatus === "completed" &&
					(owners.get(m.inputId) ?? "main") === discussion,
			)
			.slice(-4)
			.filter((m) => safeForPreview(m.text) && safeForPreview(m.reply ?? ""))
			.map((m) => ({ text: m.text.slice(0, 400), reply: m.reply?.slice(0, 200) }));
		const context = JSON.stringify({
			recent,
			card:
				card && safeForPreview(card.title) && safeForPreview(card.prompt)
					? { title: card.title, prompt: card.prompt.slice(0, 1200) }
					: undefined,
		});
		const response = await model.interpret(message.text, subject, signal, cancelled, context);
		signal.throwIfAborted();
		const reading = classify(message.text, response, subject !== null);
		const parts = splitQuestion(message.text, response);
		const question =
			parts && !(reading.kind === "unrelated" && asksOpinion(parts.question)) ? parts.question : undefined;
		const terms = (response.terms ?? []).filter((t) =>
			(question ?? message.text).toLowerCase().includes(t.toLowerCase()),
		);
		const candidate = "proposal" in response && response.proposal;
		const proposal =
			subject &&
			candidate &&
			candidate !== subject &&
			candidate !== "保持原要求" &&
			!/[?？\n]/u.test(candidate) &&
			response.kind !== "withdraw" &&
			candidate.length <= 500 &&
			!needsContext(candidate) &&
			safeLookupReply(candidate)
				? candidate
				: undefined;
		// 只依据分类后的结果。归入查证的整句保留上下文，不能按模型猜出的片段改写。
		// 附问只说明句子有两部分，不能据此认定前半句是工作指令。
		const restrictedWork = !!questionOnlyReason(message) && workNotice(message.text, reading, parts?.statement);
		const declineWork = questionsOnly && (workRequest(reading.kind) || restrictedWork);
		return {
			reading,
			card,
			declineWork,
			restrictedWork,
			question,
			terms,
			proposal,
			asksProgress: response.asksProgress,
		};
	};
	// 分线不依赖判意图。先按当前委托所在讨论（或主聊）判读。只有路由和要求均一致时才复用。
	type Meaning = Awaited<ReturnType<typeof interpret>>;
	let preview: { id: string; discussion: string; subject: string | null; value: Meaning | null } | undefined;
	const choose: ConversationDriver["choose"] = async (prompt, signal, message) => {
		preview = undefined;
		if (!model?.choose) return;
		const pending = reservation;
		const predicted = pending?.owner.discussionId ?? "main";
		const stop = new AbortController();
		const prepare = async () => {
			if (!message || forward(message) || requestToContinue(message) || /不变[。！!]?$/u.test(message.text.trim()))
				return;
			const subject = pending?.expected ? await pending.owner.control.subject(pending.expected) : null;
			const value = await interpret(message, predicted, subject, AbortSignal.any([signal, stop.signal])).catch(
				() => null,
			);
			return { id: message.inputId, discussion: predicted, subject, value };
		};
		const prepared = prepare().catch(() => undefined);
		try {
			const choice = await model.choose(prompt, signal);
			if (message) {
				const topic = selectTopic(state.messages.slice(0, -1), message, choice);
				if ((topic.current?.id ?? (topic.label ? message.inputId : "main")) !== predicted) stop.abort();
			}
			preview = await prepared;
			return choice;
		} finally {
			stop.abort();
			await prepared;
		}
	};
	async function readMeaning(...args: Parameters<typeof interpret>): Promise<Meaning> {
		const cached = preview;
		preview = undefined;
		const [message, discussion, subject, signal, cancelled] = args;
		const reusable =
			cached &&
			cached.id === message.inputId &&
			cached.discussion === discussion &&
			cached.subject === subject &&
			!cancelled?.length;
		if (reusable && cached.value) return cached.value;
		// 同一讨论和要求的预判失败已消耗第一次机会。只重试读取，不能重复任何委托操作。
		for (let attempt = reusable ? 1 : 0; ; attempt++) {
			signal.throwIfAborted();
			try {
				return await interpret(...args);
			} catch (error) {
				signal.throwIfAborted();
				if (closed) throw error;
				if (!attempt) continue;
				if (cancelled?.length || !lookupAfterFailure(message.text)) throw error;
				return {
					reading: { kind: "lookup", terms: [] },
					card: undefined,
					declineWork: false,
					restrictedWork: false,
					question: undefined,
					terms: [],
					proposal: undefined,
					asksProgress: undefined,
				};
			}
		}
	}
	const lookup = async (
		message: Exchange,
		terms: string[],
		signal: AbortSignal,
		discussion: string,
		expected?: string | null,
		asksProgress?: boolean,
	) => {
		try {
			const limit = AbortSignal.any([signal, AbortSignal.timeout(75000)]);
			const owners = ownership(state.messages);
			const previous = [...state.messages]
				.reverse()
				.find(
					(m) => !m.program && m.inputId !== message.inputId && (owners.get(m.inputId) ?? "main") === discussion,
				);
			const priorQuestion =
				previous?.lookup &&
				previous.inputStatus === "completed" &&
				!message.fresh &&
				/^(?:那|所以|这个|这件事|现在|如今|目前|后来|最后|已经)/u.test(message.text.trim()) &&
				previous.text.length <= 500 &&
				safeLookupReply(previous.text)
					? previous.text
					: undefined;
			return await store.lookupReport({
				instanceId,
				inputId: message.inputId,
				text: message.text,
				terms,
				queryInputIds: state.messages
					.filter((m) => m.lookup && !m.program && !m.pendingChange && !m.outsideTrial && !m.mixedQuestion)
					.map((m) => m.inputId),
				priorQuestion,
				asksProgress,
				pick: model ? (catalog, question) => model.pick(catalog, question, limit) : undefined,
				reference: expected ?? options.configuredReference,
				task: options.task,
				cockpit: await options.cockpit?.().catch(() => null),
				progress: await options.progress?.().catch(() => undefined),
			});
		} catch {
			return { answer: "所选来源的原话、决定或看板记录未能读全，暂时无法核实。" };
		}
	};
	const pendingChoice = (owner: Binding, expected: string, proposal?: string) =>
		proposal ? { revision: owner.revision ?? mainAnchor, expected, proposal, selectionId: randomUUID() } : undefined;
	const choiceResult = (accept: boolean) =>
		accept ? "已按你确认的内容更新要求。执行卡是否收到通知以回执为准。" : "这条消息没有改动原要求。";
	let deliveryNote = "";
	const remember = (message: string) => {
		deliveryNote = message;
		return message;
	};
	const choiceResults = async (control: LocalControl, delegationId: string, messages: Exchange[]) => {
		const inputs = (await control.read()).inputs;
		// 临时读不到版本不能把待确认项永久作废。写入侧始终重新核验。
		const reference = await control
			.activeReference(delegationId)
			.catch((error: unknown) => (error instanceof Error && error.message === "原决定已撤回" ? null : undefined));
		const results = new Map<string, string>();
		for (const message of messages) {
			const choice = message.pendingChange;
			if (!choice || choice.result) continue;
			const item = inputs.find((i) => i.id === message.inputId);
			if (item?.selectionId === choice.selectionId && (item.result === "resolved" || item.result === "revised"))
				results.set(message.inputId, choiceResult(item.result === "revised"));
			else if (
				!item ||
				item.result !== "clarify" ||
				item.expected !== choice.expected ||
				(reference !== undefined && reference !== choice.expected) ||
				inputs.some((i) => i.expected === choice.expected && i.result === "withdrawn")
			)
				results.set(
					message.inputId,
					reference === null
						? "原决定已撤回，原确认选项已失效。当前不能按这项要求继续派活。"
						: item?.result === "clarify"
							? "原确认选项已失效，这条改动仍待核实，跟进已暂停。请补充当前要求，若都不改可说「所有要求都不变」。"
							: "要求已变化，原确认选项已失效。",
				);
		}
		return results;
	};
	const board: BoardPort = {
		...store.board,
		readOnly,
		async choiceResults(messages) {
			const owner = current();
			if (owner) return choiceResults(owner.control, owner.delegationId, messages);
			// 仅修改展示，重签后按真实委托和版本恢复按钮。
			return new Map(
				messages
					.filter((m) => m.pendingChange && !m.pendingChange.result)
					.map((m) => [m.inputId, "试用未在跟进，当前不能确认改动。"]),
			);
		},
		async reserveInput(message) {
			if (options.accepting?.() === false) throw new Error("正在核对试用，请稍后再发");
			reservation = undefined;
			basisInput = undefined;
			if (questionOnlyReason(message)) return;
			const owner = current();
			if (!owner) return;
			const expected = await owner.control.activeReference(owner.delegationId).catch(() => null);
			if (!matches(owner)) throw new Error("试用状态已变");
			if (expected) await owner.control.reserve(message.inputId, message.text, expected, message.recordedAt);
			reservation = { owner, expected, id: message.inputId };
		},
		async onRoute(message, discussion, signal) {
			const pending = reservation;
			const request = forward(message);
			if (!model) return;
			// 能否执行只取决于统一判定，设备来源仅用于选择回复文案。
			const restricted = questionOnlyReason(message);
			const remote = restricted === "remote";
			if (!pending || pending.id !== message.inputId || !pending.expected) {
				if (request) {
					if (!pending && (await selectedCard()).questionsOnly) return questionsOnlyReply;
					if (remote) return remoteWorkReply;
					return remember("这条消息没有转告。请在试用开启后，回到原来的讨论再发。");
				}
				const determined = await readMeaning(message, discussion, null, signal).catch(() => null);
				signal.throwIfAborted();
				if (!determined) {
					if (closed) throw new Error("模型连接已断开");
					return "本次判读未完成，没有作为工作要求。请稍后再试。";
				}
				const { reading, card } = determined;
				const refusal =
					!pending && determined.declineWork
						? questionsOnlyReply
						: determined.restrictedWork
							? remote
								? remoteWorkReply
								: "语音消息只用于问答，未转告、派发或更改要求。"
							: null;
				if (refusal && !determined.question && reading.kind !== "lookup") return refusal;
				const owner = restricted && (reading.kind === "lookup" || refusal) ? current() : null;
				const queryReference = owner
					? await owner.control.activeReference(owner.delegationId).catch(() => null)
					: pending?.expected;
				if (owner && !matches(owner)) return "委托状态已变化，请重新查询。";
				if (refusal && determined.question && reading.kind !== "lookup") {
					const result = await lookup(
						{ ...message, text: determined.question },
						determined.terms,
						signal,
						discussion,
						queryReference,
						determined.asksProgress,
					);
					return {
						...result,
						answer: `${refusal}\n${result.answer}`,
						lookup: true,
						mixedQuestion: true,
					};
				}
				if (reading.kind === "lookup") {
					const result = await lookup(
						message,
						reading.terms.length ? reading.terms : determined.terms,
						signal,
						discussion,
						queryReference,
						determined.asksProgress,
					);
					return refusal
						? { ...result, answer: `${refusal}\n${result.answer}`, lookup: true, mixedQuestion: true }
						: { ...result, lookup: true };
				}
				if (pending) return "原决定已撤回或暂时无法核实。可以查询记录，不能按原决定继续派活。";
				if (!options.configuredReference && reading.kind === "clarify")
					return "这句还不能单独作为工作要求。请用一条消息说清要改什么和改成什么，把提问和举例分开发。";
				if (
					!options.configuredReference &&
					reading.kind === "issue" &&
					!questionOnlyReason(message) &&
					!message.composed &&
					(card || !options.card)
				)
					basisInput = { inputId: message.inputId, fingerprint: card?.fingerprint };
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
				const outsideTrial = { revision: owner.revision ?? mainAnchor };
				if (request) return remember("没有转告，也没有改动要求。请回到原来讨论这张卡的对话再发。");
				const subject = await control.subject(expected).catch(() => null);
				const determined = await readMeaning(message, discussion, subject, signal).catch(() => null);
				signal.throwIfAborted();
				if (determined?.question && determined.reading.kind !== "lookup") {
					return {
						outsideTrial,
						lookup: true,
						...(await lookup(
							{ ...message, text: determined.question },
							determined.terms,
							signal,
							discussion,
							expected,
							determined.asksProgress,
						)),
					};
				}
				if (determined?.reading.kind === "lookup")
					return {
						lookup: true,
						...(await lookup(
							message,
							determined.reading.terms.length ? determined.reading.terms : determined.terms,
							signal,
							discussion,
							expected,
							determined.asksProgress,
						)),
					};
				return { outsideTrial };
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
				const { reading, question, terms, proposal, asksProgress } = await readMeaning(
					message,
					discussion,
					subject,
					signal,
					retry ? cancelled : [],
				);
				if (!matches(owner) || signal.aborted) return retry ? remember("试用已暂停，没有发送。") : undefined;
				if (reading.kind === "lookup") {
					await apply("unrelated");
					return {
						...(await lookup(
							message,
							reading.terms.length ? reading.terms : terms,
							signal,
							discussion,
							expected,
							asksProgress,
						)),
						lookup: true,
					};
				}
				if (reading.kind === "continue") {
					if (!retry) {
						await apply("clarify");
						return clarification;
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
				const outcome = asChange(reading, message);
				const applied = await control.apply(message.inputId, message.text, outcome, instanceId, message.replyTo);
				// 先落改口，独立查询失败也不能抹去已写入的回执。
				if (outcome.kind !== "unrelated" || question) {
					const pendingChange =
						!applied && outcome.kind !== "unrelated" ? pendingChoice(owner, expected, proposal) : undefined;
					const receipt = applied
						? remember(
								outcome.kind === "withdraw"
									? "已撤回这项要求。执行卡是否收到通知以回执为准。"
									: "已按这句原话更新要求。执行卡是否收到通知以回执为准。",
							)
						: pendingChange
							? "改动等你确认。"
							: outcome.kind === "unrelated"
								? ""
								: clarification;
					if (!question) return pendingChange ? { answer: receipt, pendingChange } : receipt;
					const result = await lookup(
						{ ...message, text: question },
						terms,
						signal,
						discussion,
						applied ?? expected,
						asksProgress,
					);
					return {
						...result,
						answer: [receipt, result.answer].filter(Boolean).join("\n"),
						lookup: true,
						mixedQuestion: true,
						pendingChange,
					};
				}
			} catch {
				// 原话已收。坏行、共享决定、错任期或判读不明均保留待核实状态。
				signal.throwIfAborted();
				const applied = await control
					.read()
					.then((s) => s.inputs.find((i) => i.id === message.inputId))
					.catch(() => null);
				if (applied?.reference) return remember("要求变更已记录，通知结果待核对。请勿重复提交。");
				if (!applied || !matches(owner)) return remember("未能核实变更记录，请先查看当前要求，不要重复发送。");
				await apply("clarify").catch(() => undefined);
				if (retry) return remember("没有确认是否需要重新发送。请先核对当前要求。");
				return clarification;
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
					if (waiting.length) notes.push("改口有待核实。有确认选项时请点选。若都不改，可以说「所有要求都不变」。");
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
		model
			? { ...model, choose }
			: {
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
		if (closed || readOnly || service.busy) return null;
		const captured = state;
		if (reference && reference === options.configuredReference) {
			const text = await store.current(reference);
			return text && !needsContext(text) && !closed && !service.busy && captured === state
				? { discussionId: "main", inputId: mainAnchor, text, reference }
				: null;
		}
		const owners = ownership(captured.messages);
		const latest = [...captured.messages]
			.reverse()
			.find(
				(m) =>
					!m.program &&
					(!inputId || m.inputId === inputId) &&
					(!discussionId || (owners.get(m.inputId) ?? "main") === discussionId),
			);
		if (!latest || questionOnlyReason(latest) || latest.inputStatus !== "completed" || !latest.turnId) return null;
		if (
			!reference &&
			(basisInput?.inputId !== latest.inputId ||
				(options.card && basisInput.fingerprint !== (await options.card()).fingerprint))
		)
			return null;
		const discussion = owners.get(latest.inputId) ?? "main";
		if (discussion === "main" ? !captured.threadId : !openTopics(captured.messages).has(discussion)) return null;
		const text = reference ? await store.current(reference) : (await store.typed(latest)) ? latest.text : null;
		if (!text || closed || state !== captured) return null;
		return { discussionId: discussion, inputId: latest.inputId, text, reference: reference ?? null };
	}
	return {
		connection,
		close,
		busy: () => service.busy,
		ensureMainThread: () => service.ensureMainThread(),
		async confirmChange(inputId, revision, selectionId, session, accept) {
			const owner = current();
			if (!owner || !session.trim() || revision !== (owner.revision ?? mainAnchor))
				throw new Error("请核对当前试用");
			await service.confirmChange(inputId, revision, selectionId, async (message, choice) => {
				const { control } = owner;
				const stale = () => new Error("请核对当前试用和原消息");
				if (!safeLookupReply(choice.proposal) || !matches(owner)) throw stale();
				const item = (await control.read()).inputs.find((i) => i.id === inputId);
				if (item?.selectionId === selectionId && (item.result === "resolved" || item.result === "revised"))
					return choiceResult(item.result === "revised");
				if (
					!item ||
					item.result !== "clarify" ||
					item.expected !== choice.expected ||
					(await control.activeReference(owner.delegationId)) !== choice.expected ||
					!matches(owner)
				)
					throw stale();
				await control.confirmChange(
					inputId,
					message.text,
					choice.expected,
					choice.proposal,
					selectionId,
					session,
					accept,
				);
				return choiceResult(accept);
			});
		},
		async reconsider(inputId, revision) {
			const owner = current();
			if (!owner || revision !== (owner.revision ?? mainAnchor)) throw new Error("请核对当前试用");
			const { control } = owner;
			await service.reconsider(inputId, revision, async (message) => {
				if (forward(message)) return "这条是转告，没有改动要求。";
				const expected = await control.reconsider(inputId, message.text, owner.delegationId);
				let saving = false;
				try {
					const subject = await control.subject(expected);
					const { reading, proposal } = await interpret(
						message,
						owner.discussionId,
						subject,
						AbortSignal.timeout(60000),
					);
					if (!matches(owner)) throw new Error("试用已变化");
					if ((await control.activeReference(owner.delegationId).catch(() => null)) !== expected) {
						await control.apply(inputId, message.text, { kind: "unrelated" }, instanceId);
						return "要求已变化，旧消息没有改动新要求。";
					}
					const change = asChange(reading, message);
					if (change.kind === "unrelated" || reading.kind === "lookup") {
						await control.apply(inputId, message.text, { kind: "unrelated" }, instanceId);
						return "没识别到明确改动。若要改，请在原讨论里完整写下新的要求。";
					}
					if (change.kind === "revise" || change.kind === "withdraw") {
						saving = true;
						const result = await control.apply(inputId, message.text, change, instanceId);
						if (result)
							return change.kind === "withdraw"
								? "已按这句原话撤回要求。"
								: "已按这句原话更新要求，执行卡是否收到以回执为准。";
					}
					if (proposal) {
						await control.apply(inputId, message.text, { kind: "clarify" }, instanceId);
						return {
							result: "已重新核对，改动等你确认。",
							pendingChange: pendingChoice(owner, expected, proposal),
						};
					}
				} catch (error) {
					const applied = await control
						.read()
						.then((s) => s.inputs.find((i) => i.id === inputId))
						.catch(() => null);
					if (applied?.reference) return "要求变更已记录，请核对通知结果。";
					if (!matches(owner)) throw new Error("请核对当前试用");
					if (!saving) {
						// 判读中断不冒充本人已澄清，恢复原输入可重核的状态。
						await control.apply(inputId, message.text, { kind: "unrelated" }, instanceId);
						throw error;
					}
					if (!applied) throw error;
				}
				await control.apply(inputId, message.text, { kind: "clarify" }, instanceId);
				return clarification;
			});
		},
		basis,
		async recover(control, delegationId, revision) {
			if (closed || readOnly) return;
			await control.reconcileInputs(
				new Set(state.messages.filter((m) => !m.program && !questionOnlyReason(m)).map((m) => m.inputId)),
			);
			if (delegationId && revision && state.messages.some((m) => m.pendingChange && !m.pendingChange.result)) {
				const results = await choiceResults(control, delegationId, state.messages);
				await service.restoreChoices(revision, results);
			}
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
