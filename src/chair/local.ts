import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { PendingItem as MonitoringItem } from "../dispatched-work-monitoring/pending-item";
import {
	createMonitoringSubscriptionId,
	doesSubscriptionAuthorizeTarget,
	roleSubscriptionSchema,
} from "../dispatched-work-monitoring/subscriptions";
import { deliverLocalRoleReport } from "../state/managed-task-prompt-delivery-coordinator";
import { BROWSER_UTTERANCE_SCHEMA_VERSION, collectBrowserRecord } from "../user-intent-records/browser-records";
import {
	answerDecisionReferenceStanding,
	type DecisionChangeRecord,
	decisionChangeRecordSchema,
	formatDecisionReference,
	loadDecisionLedger,
	parseDecisionReference,
	projectDecisionLedger,
	proposeDecision,
	reviseDecision,
	withdrawDecision,
} from "../user-intent-records/decision-ledger";
import type { UserIntentHostAccess } from "../user-intent-records/host-access";
import { loadPendingItems } from "../user-intent-records/pending-items";
import {
	type RecordsStorage,
	readJsonFileIfPresent,
	readRecordLines,
	recordsPaths,
	writeJsonFileAtomic,
} from "../user-intent-records/records-storage";
import { buildMissingNotifications } from "../user-intent-records/revision-notifications";
import { patrolDecisionRevisions } from "../user-intent-records/revision-patrol";
import {
	findPendingDecisionChanges,
	hasTaskIdDeclaredAnyDependency,
	isSameDependentTask,
	loadTaskDecisionDependencies,
	readAnsweredChanges,
} from "../user-intent-records/task-decision-dependencies";
import {
	evaluateToolCallGateWithinTimeLimit,
	type GatedCommandKind,
	readGateMode,
} from "../user-intent-records/tool-call-gate";
import {
	isUtteranceWithheldFromOutput,
	loadUtteranceIndex,
	sha256Hex,
	type UtteranceRecord,
} from "../user-intent-records/utterance-index";
import type { LocalPort, Reading } from "./protocol";
import { localTrialSources, type TrialTask, trialDependency } from "./trial-start";

export const LOCAL_DELEGATION_SCHEMA_VERSION = 3;
const key = z.string().min(1);
const uuid = z.string().uuid();
const at = z.number().int().nonnegative();
const target = z.object({ workspaceId: key, taskId: key, taskCreatedAt: at }).strict();
type Target = z.infer<typeof target>;
const question = z
	.object({
		owner: key,
		occurrenceId: key,
		questionId: key,
		revision: key,
		state: z.enum(["pending", "held", "answered", "unreachable", "transferred", "implemented", "withdrawn"]),
		evidence: key.optional(),
	})
	.strict();
const receipt = z.object({ id: uuid, kind: z.enum(["received", "progress", "completed"]), source: key, at });
const input = z.object({
	id: uuid,
	digest: key,
	expected: key.nullable(),
	received: at,
	identified: at.optional(),
	verified: at.optional(),
	recorded: at.optional(),
	checked: at.optional(),
	notified: at.optional(),
	awaitingInitialFor: uuid.optional(),
	selectionId: uuid.optional(),
	resolvedBy: uuid.optional(),
	result: z.enum(["resolved", "pending", "clarify", "unrelated", "issued", "revised", "withdrawn"]),
	reference: key.optional(),
});
const work = z.object({
	id: uuid,
	revision: at,
	task: target,
	decision: key,
	subscription: roleSubscriptionSchema.nullable(),
	reports: z.array(receipt),
	questions: z.array(question),
	notification: key.optional(),
	checked: at.optional(),
});
const artifact = z
	.object({
		sha: z.string().regex(/^[a-f0-9]{40}$/u),
		manifest: z.string().regex(/^[a-f0-9]{64}$/u),
		verification: key,
		delegations: z.array(uuid).min(1),
	})
	.strict();
const frozen = z.object({ delegation: uuid, revision: at, refs: z.array(key) });
const candidate = z.object({
	versions: z.array(frozen),
	id: uuid,
	artifact,
	binding: key,
	executions: z.array(uuid),
	reboundFrom: uuid.optional(),
});
const journal = z.object({
	v: z.union([z.literal(1), z.literal(2), z.literal(LOCAL_DELEGATION_SCHEMA_VERSION)]),
	instanceId: key,
	inputs: z.array(input),
	work: z.array(work),
	candidates: z.array(candidate),
});
type Journal = z.infer<typeof journal>;
type Work = z.infer<typeof work>;
type Input = Journal["inputs"][number];
const changeQuestion = "把这张卡的要求改成下面这句吗？";
const keepOption = "保持原要求";

function browserSource(sources: readonly UtteranceRecord[], instance: string, id: string) {
	const messageId = `${sha256Hex(JSON.stringify([instance, id]))}/1`;
	return sources.find((u) => u.agent === "browser" && u.device === instance && u.messageId === messageId);
}

/** 亲选只证明这个选项。原输入可以含粘贴，不能把原输入升级为整条键入。 */
function matchesSelection(entry: DecisionChangeRecord, original: UtteranceRecord, answer?: UtteranceRecord) {
	const question = answer?.question;
	return (
		entry.recordType === "decision_version" &&
		entry.strength === "chosen_by_user" &&
		answer?.kind === "option_answer" &&
		question?.text === changeQuestion &&
		question.options.length === 2 &&
		question.options[0] === entry.content &&
		question.options[1] === keepOption &&
		question.selected.length === 1 &&
		question.selected[0] === entry.content &&
		answer.text === entry.content &&
		[original, answer].every((u) =>
			entry.quotes.some(
				(q) =>
					q.source === "utterance_index" && q.utteranceId === u.utteranceId && q.quoteText === u.text && !q.hidden,
			),
		)
	);
}

function unchanged(text: string) {
	return /^(?:(?:之前|先前)?(?:所有|全部)?(?:待核实的)?(?:原|原来|当前|这张卡的)?要求)?(?:都|全部)?不变[。！!]?$/u.test(
		text.trim(),
	);
}
function settlePrior(s: Journal, reply: Journal["inputs"][number], all: boolean, replyTo?: string) {
	const ref = parseDecisionReference(reply.expected ?? "");
	if (!ref) return false;
	const pending = s.inputs.filter(
		(i) =>
			i !== reply &&
			i.received <= reply.received &&
			i.expected &&
			["pending", "clarify"].includes(i.result) &&
			parseDecisionReference(i.expected)?.decisionId === ref.decisionId,
	);
	if (!pending.length) return true;
	// 明确回复只处理所指的那一条。旧引用已处理时，即使同一决定下只剩一条，也不能猜是它。
	const selected = !all && replyTo ? pending.filter((i) => i.id === replyTo) : pending;
	if (!all && selected.length !== 1) return false;
	for (const i of selected) {
		i.result = "resolved";
		i.resolvedBy = reply.id;
	}
	return true;
}

export type { Reading } from "./protocol";

function need<T>(value: T | null | undefined, why: string): T {
	if (value == null) throw new Error(why);
	return value;
}
function byId(state: Journal, id: string) {
	return need(
		state.work.find((w) => w.id === id),
		"没有这项委托",
	);
}
function clear(q: z.infer<typeof question>) {
	return (q.state === "implemented" || q.state === "withdrawn") && !!q.evidence;
}

/** 仅由隔离运行时组合根装配。身份、任务代次和源是否可读必须由所属端提供，页面不能指定。 */
export interface LocalAuthority {
	instanceId: string;
	host: UserIntentHostAccess;
	grantId: string;
	listener: string;
	readMonitoring?: () => Promise<MonitoringItem[] | null>;
	readBack?: (delegation: string, request: string, source: string) => Promise<string | null>;
	withGrant: <T>(action: () => Promise<T>) => Promise<T>;
	ownerAvailable: () => Promise<boolean>;
	initialReceived?: () => Promise<boolean>;
	revisionAttempted?: (notificationId: string) => Promise<boolean>;
	verifyTask: (id: string, task: Target) => Promise<boolean>;
	verifyReporter: (task: Target, source: string, kind: z.infer<typeof receipt>["kind"]) => Promise<number | null>;
	reject: (text: string) => boolean;
}
export class LocalControl implements LocalPort {
	private readonly path: string;
	private checkingInitial?: Promise<void>;
	private recheckInitial = false;
	constructor(
		private readonly storage: RecordsStorage,
		private readonly authority: LocalAuthority,
		private readonly budgetMs = 2000,
		private readonly trialRoot?: string,
	) {
		this.path = join(trialRoot ?? storage.rootDirectory, "local-delegations.json");
	}
	async read() {
		const data = await readJsonFileIfPresent(this.path);
		const s = journal.parse(
			data ?? {
				v: LOCAL_DELEGATION_SCHEMA_VERSION,
				instanceId: this.authority.instanceId,
				inputs: [],
				work: [],
				candidates: [],
			},
		);
		if (s.instanceId !== this.authority.instanceId) throw new Error("委托所属实例不符");
		// 旧记录不证明仍欠一次首发。只恢复新版随改口一同保存的等待。
		if (s.v === 1) for (const i of s.inputs) delete i.awaitingInitialFor;
		return s;
	}
	private edit<T>(fn: (state: Journal) => Promise<T>, browser = false) {
		return this.storage.withFileLock(this.path, async () => {
			const save = async () => {
				const state = await this.read();
				state.v = LOCAL_DELEGATION_SCHEMA_VERSION;
				const result = await fn(state);
				await writeJsonFileAtomic(this.path, journal.parse(state));
				return result;
			};
			return browser ? save() : this.authority.withGrant(save);
		});
	}
	async subject(reference: string) {
		const ref = need(parseDecisionReference(reference), "引用不符");
		const index = await loadUtteranceIndex(this.storage);
		const ledger = await loadDecisionLedger(this.storage, index.utterances);
		const decision = ledger.decisions.find((d) => d.decisionId === ref.decisionId);
		if (
			!decision ||
			decision.withdrawal ||
			decision.currentVersion !== ref.version ||
			index.unreadableLineCount ||
			ledger.skippedChangeRecordCount
		)
			throw new Error("决定已变");
		return decision.versions[ref.version - 1].content;
	}
	/** 这里的版本取当前决定。执行卡尚未答复时，依赖版本可能仍是前版。 */
	async activeReference(delegationId: string) {
		const w = byId(await this.read(), delegationId);
		const decision = need(parseDecisionReference(w.decision), "委托决定不可读");
		const index = await loadUtteranceIndex(this.storage);
		const ledger = await loadDecisionLedger(this.storage, index.utterances);
		const current = ledger.decisions.find((d) => d.decisionId === decision.decisionId);
		if (!current || index.unreadableLineCount || ledger.skippedChangeRecordCount) throw new Error("原决定不可用");
		if (current.withdrawal) throw new Error("原决定已撤回");
		return formatDecisionReference({ decisionId: decision.decisionId, version: current.currentVersion });
	}
	async resolveInput(priorId: string, by: string) {
		await this.edit(async (s) => {
			const prior = need(
				s.inputs.find((i) => i.id === priorId),
				"未找到待澄清输入",
			);
			const reply = need(
				s.inputs.find((i) => i.id === by),
				"未找到后续输入",
			);
			if (
				prior.id === by ||
				!prior.expected ||
				!reply.expected ||
				reply.received < prior.received ||
				parseDecisionReference(prior.expected)?.decisionId !== parseDecisionReference(reply.expected)?.decisionId ||
				!["revised", "withdrawn"].includes(reply.result) ||
				!["pending", "clarify"].includes(prior.result)
			)
				throw new Error("未确认对同一决定的澄清");
			prior.result = "resolved";
			prior.resolvedBy = by;
		});
	}
	async reconcileInputs(persisted: Set<string>) {
		await this.edit(async (s) => {
			s.inputs = s.inputs.filter((i) => i.result !== "pending" || persisted.has(i.id));
			if (this.trialRoot) {
				// 只核对本人的收录意图，不把断管前未判定的输入重放成指令或改口。
				for (const item of s.inputs) if (item.result === "pending" && item.expected) item.result = "clarify";
				for (const item of s.inputs)
					if (item.result === "clarify" && item.selectionId && persisted.has(item.id))
						await this.recoverSelection(s, item, item.selectionId);
				for (const w of s.work)
					if (w.notification && !s.inputs.some((i) => i.awaitingInitialFor === w.id))
						w.notification = "改口通知待查原回执";
			}
		}, true);
	}
	/** 只补记决定已经落盘、委托回执尚未写完的操作。重签本身不能产生一次修订。 */
	private async recoverSelection(state: Journal, item: Input, selectionId: string) {
		const expected = parseDecisionReference(item.expected ?? "");
		if (!expected) return;
		const index = await loadUtteranceIndex(this.storage);
		const original = browserSource(index.utterances, state.instanceId, item.id);
		const answer = browserSource(index.utterances, state.instanceId, selectionId);
		if (index.unreadableLineCount || original?.kind !== "typed" || sha256Hex(original.text) !== item.digest) return;
		const changes = await readRecordLines(recordsPaths.decisionChanges(this.storage.rootDirectory));
		const ledger = projectDecisionLedger(changes.records, localTrialSources(index.utterances, state.instanceId));
		if (changes.unreadableLineCount || ledger.skippedChangeRecordCount) return;
		const target = state.work.find((w) => parseDecisionReference(w.decision)?.decisionId === expected.decisionId);
		if (!target) return;
		for (const raw of changes.records) {
			const entry = decisionChangeRecordSchema.parse(raw);
			if (
				entry.recordType !== "decision_version" ||
				entry.command?.operationId !== item.id ||
				entry.command.sourceId !== original.utteranceId ||
				entry.command.expected !== item.expected ||
				entry.decisionId !== expected.decisionId ||
				entry.version !== expected.version + 1 ||
				!matchesSelection(entry, original, answer)
			)
				continue;
			item.reference = formatDecisionReference(entry);
			item.result = "revised";
			item.recorded = Date.now();
			const standing = answerDecisionReferenceStanding(ledger, item.reference);
			if (standing.answer === "仍是当前版本" && standing.status === "有效") this.awaitInitial(state, item, target);
			return;
		}
	}
	async noteRevisionRetry(id: string) {
		await this.edit(async (s) => {
			byId(s, id).notification = "已重新提交通知，等待读取";
		});
	}
	/** 重启后仅接受本人明确键入的维持要求答复。不得把普通闲聊或同意重签当作澄清。 */
	async keepRequirement(by: string, text: string, replyTo?: string) {
		if (!unchanged(text)) return null;
		return this.edit(async (s) => {
			const item = need(
				s.inputs.find((i) => i.id === by),
				"找不到本人输入",
			);
			if (!this.trialRoot || !item.expected || item.result !== "pending") throw new Error("没有可核实的本人答复");
			const device = this.authority.instanceId;
			const index = await loadUtteranceIndex(this.storage);
			const messageId = `${sha256Hex(JSON.stringify([device, by]))}/1`;
			const answer = index.utterances.find(
				(u) => u.agent === "browser" && u.device === device && u.messageId === messageId,
			);
			if (
				!answer ||
				index.unreadableLineCount ||
				answer.spans.length ||
				answer.kind !== "typed" ||
				sha256Hex(text) !== item.digest ||
				answer.text !== text
			)
				throw new Error("未确认本人维持原要求");
			const ledger = await loadDecisionLedger(this.storage, index.utterances);
			const standing = answerDecisionReferenceStanding(ledger, item.expected);
			if (ledger.skippedChangeRecordCount || standing.answer !== "仍是当前版本" || standing.status !== "有效")
				throw new Error("要求已变，需另行核对");
			item.result = "unrelated";
			return settlePrior(s, item, /所有|都|全部/u.test(answer.text), replyTo);
		});
	}
	async reserve(id: string, text: string, expected: string | null, received: number) {
		await this.edit(async (s) => {
			const prior = s.inputs.find((i) => i.id === id);
			const digest = sha256Hex(text);
			if (prior) {
				if (prior.digest !== digest) throw new Error("同一输入正文已变");
				return;
			}
			if (expected && !parseDecisionReference(expected)) throw new Error("决定引用不完整");
			s.inputs.push({ id, digest, received, expected, result: "pending" });
		}, true);
	}
	/** 仅供所属端在核实原消息的错讨论标记及本次签发后调用。再次判读期间恢复待核实保护。 */
	async reconsider(id: string, text: string, delegation: string) {
		return this.edit(async (state) => {
			const item = need(
				state.inputs.find((i) => i.id === id),
				"找不到原输入",
			);
			const work = byId(state, delegation);
			if (
				!this.trialRoot ||
				item.result !== "unrelated" ||
				!item.expected ||
				item.digest !== sha256Hex(text) ||
				parseDecisionReference(work.decision)?.decisionId !== parseDecisionReference(item.expected)?.decisionId ||
				!(await this.authority.verifyTask(delegation, work.task))
			)
				throw new Error("不能重新处理这条输入");
			await this.subject(item.expected);
			item.result = "pending";
			return item.expected;
		});
	}
	private awaitInitial(state: Journal, item: Input, target: Work) {
		if (!this.authority.initialReceived) return;
		// 只记录本次新登记且没有派送过的改口。新版本取代旧等待，永不借重签重发。
		for (const previous of state.inputs)
			if (previous.awaitingInitialFor === target.id) delete previous.awaitingInitialFor;
		item.awaitingInitialFor = target.id;
		target.notification = "已登记变更，正在核实首条要求和通知状态";
	}
	/** 与答复操作同序。保持依赖锁直到决定 API 在自己的锁内核验版本并提交。 */
	private withTrialTask(state: Journal, expected: string, action: (target: Work) => Promise<void>) {
		const ref = need(parseDecisionReference(expected), "缺少决定版本");
		return this.storage.withFileLock(recordsPaths.taskDecisionDependencies(this.storage.rootDirectory), async () => {
			const records = await loadTaskDecisionDependencies(this.storage);
			const target = state.work.find((w) => parseDecisionReference(w.decision)?.decisionId === ref.decisionId);
			if (
				!target ||
				!trialDependency(
					{ instanceId: this.authority.instanceId, records },
					{ ...target.task, instanceId: state.instanceId },
					ref,
					false,
				) ||
				!(await this.authority.verifyTask(target.id, target.task))
			)
				throw new Error("决定并非本次委托独有，暂停核对");
			await action(target);
		});
	}
	/** 原消息、展示内容由对话服务按选择号取回，本人会话由运行时提供。 */
	async confirmChange(
		id: string,
		text: string,
		expected: string,
		proposal: string,
		selectionId: string,
		browserSessionId: string,
		accept: boolean,
	): Promise<void> {
		await this.edit(async (state) => {
			const item = need(
				state.inputs.find((i) => i.id === id),
				"找不到原输入",
			);
			if (
				!this.trialRoot ||
				item.result !== "clarify" ||
				item.expected !== expected ||
				item.digest !== sha256Hex(text) ||
				this.authority.reject(text) ||
				!proposal ||
				proposal.trim() !== proposal ||
				proposal === keepOption ||
				this.authority.reject(proposal) ||
				!uuid.safeParse(selectionId).success ||
				!browserSessionId.trim() ||
				(item.selectionId && item.selectionId !== selectionId) ||
				state.inputs.some((i) => i.id === selectionId || (i !== item && i.selectionId === selectionId))
			)
				throw new Error("请核对当前试用和原消息");
			const instanceId = state.instanceId;
			await this.withTrialTask(state, expected, async (target) => {
				const index = await loadUtteranceIndex(this.storage);
				const original = browserSource(index.utterances, instanceId, id);
				if (
					index.unreadableLineCount ||
					original?.kind !== "typed" ||
					original.question ||
					original.text !== text ||
					isUtteranceWithheldFromOutput(original)
				)
					throw new Error("本人输入证据缺失");
				const ledger = await loadDecisionLedger(this.storage, localTrialSources(index.utterances, instanceId));
				const standing = answerDecisionReferenceStanding(ledger, expected);
				if (ledger.skippedChangeRecordCount || standing.answer !== "仍是当前版本" || standing.status !== "有效")
					throw new Error("决定已变");
				const prior = browserSource(index.utterances, instanceId, selectionId);
				const choice = accept ? "confirmChange" : "keepChange";
				await collectBrowserRecord(
					this.storage,
					{
						v: BROWSER_UTTERANCE_SCHEMA_VERSION,
						instanceId,
						recordId: selectionId,
						browserSessionId,
						recordedAt: prior?.utteredAt ? Date.parse(prior.utteredAt) : Date.now(),
						channel: "conversation",
						kind: "answer",
						entries: [
							{
								text: "",
								composed: false,
								question: {
									itemId: id,
									occurrenceId: selectionId,
									revision: expected,
									questionId: selectionId,
									decisionQuestionId: selectionId,
									text: changeQuestion,
									options: [proposal, keepOption],
									selected: [accept ? proposal : keepOption],
									optionIds: ["confirmChange", "keepChange"],
									selectedOptionIds: [choice],
								},
							},
						],
					},
					{
						actor: "verified_browser",
						sessionId: browserSessionId,
						rejectText: (value) => this.authority.reject(value),
					},
				);
				const after = await loadUtteranceIndex(this.storage);
				const sources = localTrialSources(after.utterances, instanceId);
				const answer = browserSource(sources, instanceId, selectionId);
				if (
					after.unreadableLineCount ||
					browserSource(sources, instanceId, id)?.utteranceId !== original.utteranceId ||
					answer?.kind !== "option_answer" ||
					answer.text !== (accept ? proposal : keepOption) ||
					isUtteranceWithheldFromOutput(answer) ||
					!(await this.authority.verifyTask(target.id, target.task))
				)
					throw new Error("未核实本人选择");
				item.selectionId = selectionId;
				item.verified = Date.now();
				if (!accept) {
					const current = await loadDecisionLedger(this.storage, sources);
					const status = answerDecisionReferenceStanding(current, expected);
					if (current.skippedChangeRecordCount || status.answer !== "仍是当前版本" || status.status !== "有效")
						throw new Error("决定已变");
					item.result = "resolved";
					item.resolvedBy = selectionId;
					return;
				}
				// 先留选择号，随后决定写入与委托回执之间断电时，可核对这次亲选的完整证据。
				await writeJsonFileAtomic(this.path, journal.parse(state));
				const { decisionId } = need(parseDecisionReference(expected), "缺少决定版本");
				item.reference = formatDecisionReference(
					await reviseDecision(this.storage, sources, {
						decisionId,
						change: { operationId: id, sourceId: original.utteranceId, expected },
						content: proposal,
						strength: "chosen_by_user",
						quotes: [original, answer].map((u) => ({
							source: "utterance_index" as const,
							utteranceId: u.utteranceId,
							quoteText: u.text,
						})),
						recordedBy: null,
						reason: "user_changed_decision",
					}),
				);
				item.result = "revised";
				item.recorded = Date.now();
				this.awaitInitial(state, item, target);
			});
		});
		if (accept) {
			if (this.authority.initialReceived) await this.onInitialReceipt(true);
			else await this.patrol(id);
		}
	}
	async apply(id: string, text: string, reading: Reading, device: string, replyTo?: string) {
		if (this.trialRoot && this.authority.instanceId !== device) throw new Error("本人输入所属实例不符");
		const identified = Date.now();
		let fresh = false;
		const ref = await this.edit(async (state) => {
			const item = need(
				state.inputs.find((i) => i.id === id),
				"输入未受理",
			);
			if (item.digest !== sha256Hex(text) || this.authority.reject(text)) throw new Error("输入不符");
			if (item.result !== "pending" && item.result !== "clarify") return item.reference;
			fresh = true;
			item.identified = identified;
			if (reading.kind === "unrelated" || reading.kind === "clarify") {
				item.result = reading.kind;
				return;
			}
			if (!("quote" in reading)) throw new Error("缺少原话");
			const index = await loadUtteranceIndex(this.storage);
			const messageId = `${sha256Hex(JSON.stringify([device, id]))}/1`;
			const u = need(
				index.utterances.find((u) => u.agent === "browser" && u.device === device && u.messageId === messageId),
				"本人输入证据缺失",
			);
			if (index.unreadableLineCount || u.text !== text || !reading.quote.trim() || !u.text.includes(reading.quote))
				throw new Error("无法核对整条键入及引文");
			if (
				(this.trialRoot && (u.kind !== "typed" || u.spans.length || reading.quote !== text)) ||
				(u.spans.length && reading.kind !== "revise")
			) {
				item.result = "clarify";
				return;
			}
			item.verified = Date.now();
			const origin = { operationId: id, sourceId: u.utteranceId };
			const proposal = {
				content: reading.quote,
				strength:
					!u.spans.length && reading.quote === text
						? ("stated_on_its_own" as const)
						: ("passing_mention" as const),
				quotes: [{ source: "utterance_index" as const, utteranceId: u.utteranceId, quoteText: reading.quote }],
				recordedBy: null,
			};
			if (reading.kind === "issue") {
				if (item.expected) throw new Error("已有决定需核对版本");
				item.reference = formatDecisionReference(
					await proposeDecision(this.storage, index.utterances, { ...proposal, origin }),
				);
				item.result = "issued";
			} else {
				const expected = need(item.expected, "无法定位决定");
				const { decisionId } = need(parseDecisionReference(expected), "缺少决定版本");
				const change = { ...origin, expected };
				const revise = async () => {
					if (reading.kind === "withdraw") {
						await withdrawDecision(this.storage, index.utterances, {
							decisionId,
							change,
							utteranceId: u.utteranceId,
							quoteText: reading.quote,
							recordedBy: null,
						});
						item.reference = expected;
						item.result = "withdrawn";
					} else {
						item.reference = formatDecisionReference(
							await reviseDecision(this.storage, index.utterances, {
								...proposal,
								decisionId,
								change,
								reason: "user_changed_decision",
							}),
						);
						item.result = "revised";
					}
				};
				if (this.trialRoot) {
					await this.withTrialTask(state, expected, async (target) => {
						await revise();
						this.awaitInitial(state, item, target);
					});
					settlePrior(state, item, false, replyTo);
				} else await revise();
			}
			item.recorded = Date.now();
			return item.reference;
		});
		if (ref && !(this.trialRoot && reading.kind === "issue")) {
			if (!this.authority.initialReceived) await this.patrol(id);
			else if (fresh) await this.onInitialReceipt(true);
		}
		return ref;
	}
	async onInitialReceipt(newChange = false) {
		if (!this.trialRoot || !this.authority.initialReceived) return;
		if (this.checkingInitial) {
			// 观察可以共用一次读取。若此时又登记了改口，在本轮退出前重读最新的等待。
			if (newChange) this.recheckInitial = true;
			return this.checkingInitial;
		}
		this.checkingInitial = this.drainInitial();
		return this.checkingInitial;
	}
	private async drainInitial() {
		// 通知失败不改变已落盘的决定。保留等待，下一次观察先查原号，再判断有没有第一次发送的资格。
		do {
			this.recheckInitial = false;
			await this.checkInitial().catch(() => undefined);
		} while (this.recheckInitial);
		this.checkingInitial = undefined;
	}
	private async checkInitial() {
		const state = await this.read();
		const waiting = [...state.inputs].reverse().find((i) => i.awaitingInitialFor);
		if (
			!waiting?.awaitingInitialFor ||
			!waiting.reference ||
			!waiting.expected ||
			!(await this.authority.initialReceived?.()) ||
			!this.authority.revisionAttempted
		)
			return;
		const work = byId(state, waiting.awaitingInitialFor);
		const ref = parseDecisionReference(waiting.reference);
		const withdrawn = waiting.result === "withdrawn";
		if (
			!ref ||
			(!withdrawn && waiting.result !== "revised") ||
			parseDecisionReference(work.decision)?.decisionId !== ref.decisionId ||
			!(await this.authority.verifyTask(work.id, work.task))
		)
			return;
		const index = await loadUtteranceIndex(this.storage);
		const sources = localTrialSources(index.utterances, this.authority.instanceId);
		const original = browserSource(sources, state.instanceId, waiting.id);
		const answer = waiting.selectionId ? browserSource(sources, state.instanceId, waiting.selectionId) : undefined;
		if (
			!original ||
			(!waiting.selectionId && original.spans.length) ||
			original.kind !== "typed" ||
			sha256Hex(original.text) !== waiting.digest
		)
			return;
		const changes = await readRecordLines(recordsPaths.decisionChanges(this.storage.rootDirectory));
		const ledger = projectDecisionLedger(changes.records, sources);
		const decision = ledger.decisions.find((d) => d.decisionId === ref.decisionId);
		if (index.unreadableLineCount || changes.unreadableLineCount || ledger.skippedChangeRecordCount || !decision)
			return;
		const registered = changes.records.some((raw) => {
			const entry = decisionChangeRecordSchema.parse(raw);
			return (
				entry.recordType !== "decision_confirmation" &&
				!!entry.command &&
				entry.decisionId === ref.decisionId &&
				entry.command.operationId === waiting.id &&
				entry.command.expected === waiting.expected &&
				entry.command.sourceId === original.utteranceId &&
				(!waiting.selectionId || matchesSelection(entry, original, answer)) &&
				(entry.recordType === "decision_withdrawal" ? withdrawn : !withdrawn && entry.version === ref.version)
			);
		});
		if (!registered) return;
		const deps = await loadTaskDecisionDependencies(this.storage);
		const task = { ...work.task, instanceId: state.instanceId };
		trialDependency({ instanceId: this.authority.instanceId, records: deps }, task, ref, false);
		const pending = findPendingDecisionChanges(ledger, deps.dependencies).filter(
			(change) => isSameDependentTask(change.task, work.task) && change.task.workspaceId === work.task.workspaceId,
		);
		const notification = buildMissingNotifications(pending, [], this.storage.now())[0];
		const retire = async (notice?: string) =>
			this.edit(async (s) => {
				const item = s.inputs.find((i) => i.id === waiting.id && i.awaitingInitialFor === work.id);
				if (!item) return;
				delete item.awaitingInitialFor;
				if (notice) byId(s, work.id).notification = notice;
			});
		if (
			!notification ||
			decision.currentVersion !== ref.version ||
			!!decision.withdrawal !== withdrawn ||
			notification.changedTo !== (withdrawn ? "withdrawn" : waiting.reference)
		)
			return retire();
		if (waiting.notified || (await this.authority.revisionAttempted(notification.notificationId)))
			return retire("改口通知待查原回执");
		const result = await this.patrol(waiting.id, { task, notificationId: notification.notificationId });
		if (
			result.changes.some(
				(change) =>
					change.notification?.notificationId === notification.notificationId &&
					(change.notification.sendAttempts > 0 || change.notification.state === "read_in_recipient_session"),
			)
		)
			await retire();
	}
	async patrol(id?: string, first?: { task: TrialTask; notificationId: string }) {
		if (first && (!first.task.instanceId?.trim() || first.task.instanceId !== this.authority.instanceId))
			throw new Error("通知目标的所属实例不符");
		const targets = first ? [first.task] : (await this.read()).work.map((w) => w.task);
		const host = this.authority.host;
		const restricted: UserIntentHostAccess = first
			? {
					...host,
					sendProgramMessage: async (message) => {
						if (
							message.workspace.workspaceId !== first.task.workspaceId ||
							message.taskId !== first.task.taskId ||
							message.idempotencyKey !== `user-intent-${first.notificationId}-1`
						)
							throw new Error("变更通知已过期，已停止本次投递");
						const sent = await host.sendProgramMessage(message);
						// 尚未写投递意图就失去授权也会返回 unknown。不能让通用巡查据此记一次发送。
						// 如果意图已经落盘，下一次会按同一通知号从所属端查到，仍然禁止重发。
						if (sent.outcome === "unknown") throw new Error("改口通知还需核对原投递记录");
						return sent;
					},
				}
			: host;
		const report = await this.authority.withGrant(() =>
			patrolDecisionRevisions({
				storage: this.storage,
				host: restricted,
				sendNotifications: true,
				targets,
			}),
		);
		await this.edit(async (s) => {
			const item = s.inputs.find((i) => i.id === id);
			if (first && !item?.awaitingInitialFor) return;
			if (item && !report.problems.length) item.checked ??= Date.now();
			for (const w of s.work) {
				if (first && (w.task.workspaceId !== first.task.workspaceId || !isSameDependentTask(w.task, first.task)))
					continue;
				const matching = report.changes.filter(
					(c) => isSameDependentTask(c.change.task, w.task) && c.change.task.workspaceId === w.task.workspaceId,
				);
				const change =
					matching.find((c) => c.change.decisionId === parseDecisionReference(item?.expected ?? "")?.decisionId) ??
					matching[0];
				if (!report.problems.length) w.checked = Date.now();
				w.notification = change?.notification
					? {
							sent_awaiting_readback: "改口已受理，等待读取",
							not_sent_recipient_absent: "执行卡不在线",
							read_in_recipient_session: "执行卡已读",
							not_delivered: "未送达",
							unknown: "送达未知",
						}[change.notification.state]
					: change
						? "未确认"
						: undefined;
				if (matching.length > 1) w.notification = `${matching.length} 条改口待逐项核对`;
				if (
					item &&
					change?.notification &&
					change.notification.sendAttempts > 0 &&
					["sent_awaiting_readback", "read_in_recipient_session"].includes(change.notification.state) &&
					item.expected &&
					parseDecisionReference(item.expected)?.decisionId === change.change.decisionId
				)
					item.notified ??= Date.now();
			}
		});
		return report;
	}
	async bind(id: string, task: Target, reference: string) {
		await this.edit(async (s) => {
			if (!(await this.authority.verifyTask(id, task))) throw new Error("所属端未确认委托");
			const found = s.work.find((w) => w.id === id);
			if (found) {
				if (
					!isSameDependentTask(found.task, task) ||
					found.decision !== reference ||
					found.task.workspaceId !== task.workspaceId
				)
					throw new Error("委托绑定已变");
				return;
			}
			s.work.push({ id, task, decision: reference, revision: 1, subscription: null, reports: [], questions: [] });
		});
	}
	async subscribe(id: string, enable: boolean) {
		await this.edit(async (s) => {
			const w = byId(s, id);
			if (!enable) {
				w.subscription = null;
				return;
			}
			if (!(await this.authority.verifyTask(id, w.task))) throw new Error("委托不再有效");
			if (this.currentSubscription(w)) return;
			w.subscription = roleSubscriptionSchema.parse({
				recipient: {
					role: "chief_of_staff",
					instanceId: s.instanceId,
					grantId: this.authority.grantId,
					listener: this.authority.listener,
				},
				id: createMonitoringSubscriptionId(),
				scope: { kind: "task", ...w.task },
				subscribedAt: Date.now(),
			});
		});
	}
	private currentSubscription(w: Work) {
		const r = w.subscription?.recipient;
		return (
			r &&
			r.instanceId === this.authority.instanceId &&
			r.listener === this.authority.listener &&
			r.grantId === this.authority.grantId
		);
	}
	async report(id: string, raw: z.infer<typeof receipt>) {
		const body = receipt.strict().parse(raw);
		return this.edit(async (s) => {
			const w = byId(s, id);
			if (!(await this.authority.verifyTask(id, w.task)) || this.authority.reject(body.source))
				throw new Error("来源失效");
			const observed = await this.authority.verifyReporter(w.task, body.source, body.kind);
			if (observed === null || !Number.isSafeInteger(observed)) throw new Error("来源失效");
			return deliverLocalRoleReport({
				root: this.trialRoot ?? this.storage.rootDirectory,
				target: { kind: "role", instanceId: s.instanceId, role: "chief_of_staff" },
				sender: w.task,
				delegationId: id,
				requestId: body.id,
				source: body.source,
				kind: body.kind,
				accept: async (repeat) => {
					const prior = w.reports.find((r) => r.id === body.id);
					if (prior && (prior.kind !== body.kind || prior.source !== body.source))
						throw new Error("回报内容不一致");
					if (repeat && prior) return;
					const now = Date.now();
					if (
						!this.currentSubscription(w) ||
						!w.subscription ||
						observed > now ||
						!doesSubscriptionAuthorizeTarget(w.subscription, { ...w.task, detectedAt: now })
					)
						throw new Error("未获回报订阅");
					if (!prior) {
						w.reports.push({ ...body, at: now });
						await writeJsonFileAtomic(this.path, journal.parse(s));
					}
				},
				readBack: async () =>
					this.currentSubscription(w)
						? ((await this.authority.readBack?.(id, body.id, body.source)) ?? null)
						: null,
			});
		});
	}
	// 按本次发生去重，读取快照不重发历史通知。
	async alerts() {
		const s = await this.read();
		const subscribed = s.work.filter((w) => this.currentSubscription(w));
		if (!subscribed.length) return [];
		const items = await this.authority.readMonitoring?.();
		if (!items) return null;
		const alerts = new Map<string, { id: string; occurrence: string; delegation: string }>();
		for (const w of subscribed) {
			if (!(await this.authority.verifyTask(w.id, w.task))) continue;
			for (const item of items) {
				const t = item.subject;
				if (
					item.status === "closed" ||
					item.closure ||
					t.instanceId !== s.instanceId ||
					t.workspaceId !== w.task.workspaceId ||
					t.taskId !== w.task.taskId ||
					t.taskCreatedAt !== w.task.taskCreatedAt
				)
					continue;
				alerts.set(JSON.stringify([item.id, item.lastOccurrenceKey]), {
					id: item.id,
					occurrence: item.lastOccurrenceKey,
					delegation: w.id,
				});
			}
		}
		return [...alerts.values()];
	}
	async question(id: string, raw: z.infer<typeof question>, expected?: string) {
		const next = question.parse(raw);
		await this.edit(async (s) => {
			const w = byId(s, id);
			const i = w.questions.findIndex(
				(q) => q.owner === next.owner && q.occurrenceId === next.occurrenceId && q.questionId === next.questionId,
			);
			const prior = w.questions[i];
			if (
				prior?.revision !== expected ||
				((next.state === "implemented" || next.state === "withdrawn") &&
					(!next.evidence || !prior || prior.revision !== next.revision))
			)
				throw new Error("问题或落实证据已变");
			if (prior) w.questions[i] = next;
			else w.questions.push(next);
			w.revision++;
		});
	}
	private async binding(s: Journal, artifactValue: z.infer<typeof artifact>, kind: GatedCommandKind) {
		const root = this.storage.rootDirectory;
		if (!(await this.authority.ownerAvailable())) throw new Error("决定所属端不可达");
		if ((await readGateMode(root)) !== "block") throw new Error("依据拦截已降档");
		const stored = await loadTaskDecisionDependencies(this.storage);
		const answers = await readAnsweredChanges(this.storage);
		const index = await loadUtteranceIndex(this.storage);
		const ledger = await loadDecisionLedger(this.storage, index.utterances);
		if (stored.skippedRecordCount || ledger.skippedChangeRecordCount || index.unreadableLineCount)
			throw new Error("依据记录不完整");
		const all = [];
		for (const id of artifactValue.delegations) {
			const w = byId(s, id);
			const t = w.task;
			if (!(await this.authority.verifyTask(id, t))) throw new Error("卡片代次不符或未启动");
			if (!(await hasTaskIdDeclaredAnyDependency(root, t.taskId))) throw new Error("依据标记缺失");
			const refs = stored.dependencies.filter(
				(d) => isSameDependentTask(t, d.task) && d.task.workspaceId === t.workspaceId,
			);
			const primary = need(parseDecisionReference(w.decision), "引用不完整").decisionId;
			const withdrawn = answers
				.filter(
					(a) =>
						isSameDependentTask(t, a.task) &&
						a.task.workspaceId === t.workspaceId &&
						a.toVersion === null &&
						ledger.decisions.some((d) => d.decisionId === a.decisionId && d.withdrawal),
				)
				.map((a) => a.decisionId)
				.sort();
			if (!refs.some((r) => r.decisionId === primary) && !withdrawn.includes(primary))
				throw new Error("依据缺失，不能继续交付");
			if (
				s.inputs.some(
					(i) =>
						["pending", "clarify"].includes(i.result) &&
						i.expected &&
						refs.some((r) => r.decisionId === parseDecisionReference(i.expected ?? "")?.decisionId),
				)
			)
				throw new Error("关联输入待核实");
			if (this.budgetMs <= 0) throw new Error("裁决超时，暂停交付");
			const verdict = await evaluateToolCallGateWithinTimeLimit(
				{
					rootDirectory: root,
					taskId: t.taskId,
					commandKind: kind,
					resolveTask: async () => ({ createdAt: t.taskCreatedAt }),
					now: this.storage.now,
				},
				this.budgetMs,
			);
			if (verdict.outcome !== "allowed" || verdict.commandKind !== kind)
				throw new Error(verdict.message ?? "裁决超时或未知，暂停交付");
			const current = refs.map(formatDecisionReference).sort();
			for (const ref of current)
				if (answerDecisionReferenceStanding(ledger, ref).answer !== "仍是当前版本") throw new Error("依据已改变");
			if (kind === "deploy" && w.questions.some((q) => !clear(q))) throw new Error("必答事项尚未落实");
			all.push([id, t, w.revision, current, withdrawn]);
		}
		return sha256Hex(JSON.stringify([s.instanceId, all, artifactValue]));
	}
	private locked<T>(action: (s: Journal) => Promise<T>) {
		const root = this.storage.rootDirectory;
		return this.edit((s) =>
			this.storage.withFileLock(recordsPaths.taskDecisionDependencies(root), () =>
				this.storage.withFileLock(recordsPaths.decisionChanges(root), () => action(s)),
			),
		);
	}
	private async versions(s: Journal, delegations: string[]) {
		const deps = await loadTaskDecisionDependencies(this.storage);
		return delegations.map((delegation) => {
			const w = byId(s, delegation);
			return {
				delegation,
				revision: w.revision,
				refs: deps.dependencies
					.filter((d) => d.task.workspaceId === w.task.workspaceId && isSameDependentTask(w.task, d.task))
					.map(formatDecisionReference)
					.sort(),
			};
		});
	}
	async prepare(raw: z.infer<typeof artifact>) {
		const value = artifact.parse(raw);
		return this.locked(async (s) => {
			const binding = await this.binding(s, value, "commit");
			if (
				s.candidates.some(
					(c) =>
						c.artifact.delegations.some((id) => value.delegations.includes(id)) &&
						c.binding !== binding &&
						(c.artifact.sha === value.sha || c.artifact.manifest === value.manifest),
				)
			)
				throw new Error("需重新核验产物");
			const id = randomUUID();
			s.candidates.push({
				id,
				artifact: value,
				binding,
				versions: await this.versions(s, value.delegations),
				executions: [],
			});
			return id;
		});
	}
	/** 仅允许逐卡明确指向同一候选的“不受影响”答复。旧执行号和旧候选仍然不可用。 */
	async rebind(id: string, verification: string) {
		return this.locked(async (s) => {
			const prior = need(
				s.candidates.find((c) => c.id === id),
				"候选不存在",
			);
			if (!verification.trim() || verification === prior.artifact.verification) throw new Error("需要新的核验材料");
			const answers = await readAnsweredChanges(this.storage);
			const dependencies = await loadTaskDecisionDependencies(this.storage);
			for (const delegation of prior.artifact.delegations) {
				const w = byId(s, delegation);
				const refs = dependencies.dependencies.filter(
					(r) => isSameDependentTask(w.task, r.task) && w.task.workspaceId === r.task.workspaceId,
				);
				if (
					refs.length !== 1 ||
					!prior.versions.some(
						(v) => v.delegation === delegation && v.revision === w.revision && v.refs.length === 1,
					) ||
					!answers.some(
						(a) =>
							isSameDependentTask(a.task, w.task) &&
							a.task.workspaceId === w.task.workspaceId &&
							a.decisionId === refs[0].decisionId &&
							a.toVersion === refs[0].version &&
							prior.versions.some(
								(v) =>
									v.delegation === delegation &&
									v.refs[0] === formatDecisionReference({ decisionId: a.decisionId, version: a.fromVersion }),
							) &&
							a.answer === "not_affected" &&
							a.explanation.includes(id),
					)
				)
					throw new Error("缺少指向原候选的适用说明");
			}
			const value = { ...prior.artifact, verification };
			const binding = await this.binding(s, value, "commit");
			const next = randomUUID();
			s.candidates.push({
				id: next,
				artifact: value,
				binding,
				versions: await this.versions(s, value.delegations),
				reboundFrom: id,
				executions: [],
			});
			return next;
		});
	}
	/** 只接隔离替身。执行号在写出之前占用，断电不能重放外部动作。 */
	async execute(id: string, kind: GatedCommandKind, execution: string, write: (sha: string) => void) {
		uuid.parse(execution);
		return this.locked(async (s) => {
			const c = need(
				s.candidates.find((c) => c.id === id),
				"候选不存在",
			);
			if (s.candidates.some((v) => v.executions.includes(execution))) throw new Error("执行号已使用");
			if (c.binding !== (await this.binding(s, c.artifact, kind))) throw new Error("候选已过期");
			c.executions.push(execution);
			await writeJsonFileAtomic(this.path, journal.parse(s));
			if (c.binding !== (await this.binding(s, c.artifact, kind))) throw new Error("交付前条件改变");
			write(c.artifact.sha);
		});
	}
	async status() {
		const state = await this.read();
		const open = (await loadPendingItems(this.storage)).filter((i) => !i.closure);
		const alerts = await this.alerts().catch(() => null);
		const lines = state.work.map((w) => {
			const last = [...state.inputs]
				.reverse()
				.find(
					(i) =>
						i.expected &&
						parseDecisionReference(i.expected)?.decisionId === parseDecisionReference(w.decision)?.decisionId &&
						i.reference,
				);
			const pending = state.inputs.some(
				(i) =>
					i.expected &&
					parseDecisionReference(i.expected)?.decisionId === parseDecisionReference(w.decision)?.decisionId &&
					["pending", "clarify"].includes(i.result),
			);
			return [
				this.describe(w),
				!this.currentSubscription(w)
					? "未订阅回报"
					: alerts === null
						? "监控待核实"
						: alerts.some((a) => a.delegation === w.id)
							? `${alerts.filter((a) => a.delegation === w.id).length} 件监控事项`
							: "",
				last?.reference ?? w.decision,
				pending ? "待核实" : w.notification ? "交付暂停" : "",
				last?.result === "withdrawn" ? "已撤回" : "",
			]
				.filter(Boolean)
				.join(" · ");
		});
		return { state, open, lines, alerts };
	}
	private describe(w: Work) {
		const report = w.reports.at(-1);
		const progress = report
			? { received: "已接收", progress: "已有进展", completed: "已回报" }[report.kind]
			: "等待接收";
		const blocking = w.questions.filter((q) => !clear(q)).length;
		return [w.task.taskId, progress, report?.source, w.notification, blocking ? `${blocking} 项待落实` : ""]
			.filter(Boolean)
			.join(" · ");
	}
}
