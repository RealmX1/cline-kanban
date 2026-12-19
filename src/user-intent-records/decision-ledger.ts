// 决定的变更记录与台账。真源是只追加的变更记录（发号、内容、新版本、确认、撤回都在里面）；
// 台账是重放它的结果，删掉可以重建，编号和版本不变。约定见 docs/user-utterances-and-decision-ledger.md。
import { randomInt } from "node:crypto";
import { z } from "zod";
import {
	appendRecordLines,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
	writeJsonFileAtomic,
} from "./records-storage";
import {
	findUtteranceByReference,
	formatUtteranceSourceQuote,
	HIDDEN_QUOTE_PLACEHOLDER,
	isUtteranceWithheldFromOutput,
	type QuoteGrade,
	type QuoteVerificationFailure,
	type UtteranceRecord,
	verifyQuoteAgainstUtterance,
} from "./utterance-index";

export const DECISION_STATUSES = ["未核对", "有效", "已被取代", "已撤回"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

/**
 * 这句话的分量，由提议的人填，程序不判断。
 * 只有用户单独说过或亲自选过的才可能成为有效的决定；其余三种只是线索，可以记、可以被依赖，但永远不会变成有效。
 */
export const DECISION_STRENGTHS = [
	"stated_on_its_own",
	"chosen_by_user",
	"batch_approval",
	"passing_mention",
	"agent_summary",
] as const;
export type DecisionStrength = (typeof DECISION_STRENGTHS)[number];

export const DECISION_STRENGTH_LABELS: Record<DecisionStrength, string> = {
	stated_on_its_own: "单独说过",
	chosen_by_user: "亲自选过",
	batch_approval: "整批放行",
	passing_mention: "顺带提及",
	agent_summary: "agent 归纳",
};

const CLUE_STRENGTHS: ReadonlySet<DecisionStrength> = new Set(["batch_approval", "passing_mention", "agent_summary"]);

// 编号不带语义：去掉了容易看混的 0/1/i/l/o。
const DECISION_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const DECISION_ID_PATTERN = /^D-[0-9a-z]{4}$/u;
const DECISION_REFERENCE_PATTERN = /^(D-[0-9a-z]{4})@([1-9][0-9]*)$/u;

export class UserIntentRecordsError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "UserIntentRecordsError";
		this.code = code;
	}
}

export interface DecisionReference {
	decisionId: string;
	version: number;
}

/** 记录依据必须写全 `D-7k2m@2`；只写编号只能用于展示。 */
export function parseDecisionReference(text: string): DecisionReference | null {
	const match = DECISION_REFERENCE_PATTERN.exec(text.trim());
	return match?.[1] && match[2] ? { decisionId: match[1], version: Number(match[2]) } : null;
}

export function formatDecisionReference(reference: DecisionReference): string {
	return `${reference.decisionId}@${reference.version}`;
}

export function isDecisionId(text: string): boolean {
	return DECISION_ID_PATTERN.test(text.trim());
}

/**
 * 引文不显示：照常逐字核验，但文字不向任何卡输出，只显示「引文未显示」。
 * 用于登记规则本身（例如「额度信息不给干活的 agent」）而原话里带着不该外传的状况时。
 */
const hiddenQuoteFlagSchema = z.literal(true).optional();

const indexedQuoteSchema = z.object({
	source: z.literal("utterance_index"),
	utteranceId: z.string().min(1),
	quoteText: z.string().min(1),
	hidden: hiddenQuoteFlagSchema,
});
/** 出处不在本机原话索引里的引文（例如从别的设备的导出整理来的）。永远算不上已核验。 */
const externalQuoteSchema = z.object({
	source: z.literal("external_unverified"),
	sourceLabel: z.string().min(1),
	quoteText: z.string().min(1),
	unverifiedReason: z.string().min(1),
	hidden: hiddenQuoteFlagSchema,
});
const quoteSchema = z.discriminatedUnion("source", [indexedQuoteSchema, externalQuoteSchema]);
export type DecisionQuote = z.infer<typeof quoteSchema>;

const recordedBySchema = z
	.object({
		workspaceId: z.string().nullable(),
		taskId: z.string().nullable(),
		conversationSessionId: z.string().nullable(),
	})
	.nullable();
export type DecisionChangeRecordedBy = z.infer<typeof recordedBySchema>;

export const DECISION_VERSION_REASONS = ["first_issue", "user_changed_decision", "user_corrected_meaning"] as const;

const decisionVersionRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("decision_version"),
	decisionId: z.string().regex(DECISION_ID_PATTERN),
	version: z.number().int().positive(),
	content: z.string().min(1),
	strength: z.enum(DECISION_STRENGTHS),
	quotes: z.array(quoteSchema).min(1),
	reason: z.enum(DECISION_VERSION_REASONS),
	recordedBy: recordedBySchema,
	recordedAt: z.string(),
});

/**
 * 用户确认。`repliedTo` 记下这句确认回答的是哪条消息；写入时程序已核对那条消息里逐字出现这个引用。
 * 没有这一条，用户对另一道题回的「可」也能拿来确认任何决定。
 */
const decisionConfirmationRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("decision_confirmation"),
	decisionId: z.string().regex(DECISION_ID_PATTERN),
	version: z.number().int().positive(),
	quote: indexedQuoteSchema,
	repliedTo: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("structured_question") }),
		z.object({ kind: z.literal("assistant_message"), messageId: z.string().min(1) }),
	]),
	recordedBy: recordedBySchema,
	recordedAt: z.string(),
});
const decisionWithdrawalRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("decision_withdrawal"),
	decisionId: z.string().regex(DECISION_ID_PATTERN),
	quote: quoteSchema,
	recordedBy: recordedBySchema,
	recordedAt: z.string(),
});
export const decisionChangeRecordSchema = z.discriminatedUnion("recordType", [
	decisionVersionRecordSchema,
	decisionConfirmationRecordSchema,
	decisionWithdrawalRecordSchema,
]);
export type DecisionChangeRecord = z.infer<typeof decisionChangeRecordSchema>;
export type DecisionVersionRecord = z.infer<typeof decisionVersionRecordSchema>;

export interface VerifiedQuoteView {
	/** 引文的文字；不显示的引文这里是空串。 */
	quoteText: string;
	/** 这段引文不显示：登记时要求隐藏，或它出自一条谈额度状况的原话。 */
	hidden: boolean;
	verified: boolean;
	/** 写成约定的出处格式；核不上的写明原因。 */
	sourceQuote: string;
	unverifiedReason: QuoteVerificationFailure | "external_source_not_in_index" | null;
	/** 以下三项只在核验通过时有意义。 */
	grade: QuoteGrade | null;
	isWholeUtterance: boolean;
	selectedOptions: string[] | null;
}

export interface ConfirmationView {
	quote: VerifiedQuoteView;
	utteranceId: string;
	/** 同一句话还确认了几条别的决定。大于零时这条确认不算数：程序分不出逐条接受和整批放行。 */
	sharedWithOtherDecisionCount: number;
}

export interface DecisionVersionView {
	reference: string;
	version: number;
	content: string;
	strength: DecisionStrength;
	status: DecisionStatus;
	/** 这一版为什么是现在这个状态，一句话。 */
	statusBasis: string;
	supersedesVersion: number | null;
	reason: (typeof DECISION_VERSION_REASONS)[number];
	quotes: VerifiedQuoteView[];
	confirmations: ConfirmationView[];
	recordedAt: string;
}

export interface DecisionView {
	decisionId: string;
	currentVersion: number;
	withdrawal: { quote: VerifiedQuoteView; recordedAt: string } | null;
	versions: DecisionVersionView[];
}

export interface DecisionLedger {
	formatVersion: 1;
	decisions: DecisionView[];
	/** 变更记录里读不懂或前后对不上的行数。不为零时要让人看得见。 */
	skippedChangeRecordCount: number;
}

function viewQuote(quote: DecisionQuote, utterances: readonly UtteranceRecord[]): VerifiedQuoteView {
	if (quote.source === "external_unverified") {
		const hidden = quote.hidden === true;
		const shown = hidden ? HIDDEN_QUOTE_PLACEHOLDER : quote.quoteText;
		return {
			quoteText: hidden ? "" : quote.quoteText,
			hidden,
			verified: false,
			sourceQuote: `${quote.sourceLabel} 「${shown}」（${quote.unverifiedReason}）`,
			unverifiedReason: "external_source_not_in_index",
			grade: null,
			isWholeUtterance: false,
			selectedOptions: null,
		};
	}
	const utterance = findUtteranceByReference(utterances, quote.utteranceId);
	const verification = verifyQuoteAgainstUtterance(utterance, quote.quoteText);
	// 谈额度状况的原话不输出：出自它的引文不管登记时怎么写，文字都不带出来。
	const hidden = quote.hidden === true || (utterance !== null && isUtteranceWithheldFromOutput(utterance));
	const shown = hidden ? HIDDEN_QUOTE_PLACEHOLDER : quote.quoteText;
	if (verification.verified)
		return {
			quoteText: hidden ? "" : quote.quoteText,
			hidden,
			verified: true,
			sourceQuote: formatUtteranceSourceQuote(verification.utterance, shown),
			unverifiedReason: null,
			grade: verification.grade,
			isWholeUtterance: verification.isWholeUtterance,
			selectedOptions:
				hidden || verification.utterance.kind !== "option_answer"
					? null
					: (verification.utterance.question?.selected ?? []),
		};
	return {
		quoteText: hidden ? "" : quote.quoteText,
		hidden,
		verified: false,
		sourceQuote: `${quote.utteranceId} 「${shown}」`,
		unverifiedReason: verification.failure,
		grade: null,
		isWholeUtterance: false,
		selectedOptions: null,
	};
}

/**
 * 重放变更记录得到台账。引文在这里对着原话索引重新核验，所以一条原话后来被判定不是用户亲手输入、
 * 从索引撤销之后，靠它才「有效」的决定会回到「未核对」。
 */
export function projectDecisionLedger(
	changeRecords: readonly Record<string, unknown>[],
	utterances: readonly UtteranceRecord[],
): DecisionLedger {
	const versionsByDecision = new Map<string, DecisionVersionRecord[]>();
	const confirmationsByReference = new Map<string, { utteranceId: string; quote: VerifiedQuoteView }[]>();
	const decisionIdsByConfirmingUtterance = new Map<string, Set<string>>();
	const withdrawalByDecision = new Map<string, DecisionView["withdrawal"]>();
	let skippedChangeRecordCount = 0;
	for (const raw of changeRecords) {
		const parsed = decisionChangeRecordSchema.safeParse(raw);
		if (!parsed.success) {
			skippedChangeRecordCount += 1;
			continue;
		}
		const record = parsed.data;
		const versions = versionsByDecision.get(record.decisionId) ?? [];
		if (record.recordType === "decision_version") {
			// 版本只增不减、不跳号；对不上的记录不采信。
			if (record.version !== versions.length + 1 || withdrawalByDecision.has(record.decisionId)) {
				skippedChangeRecordCount += 1;
				continue;
			}
			versions.push(record);
			versionsByDecision.set(record.decisionId, versions);
		} else if (record.recordType === "decision_confirmation") {
			if (record.version > versions.length) {
				skippedChangeRecordCount += 1;
				continue;
			}
			const key = formatDecisionReference(record);
			confirmationsByReference.set(key, [
				...(confirmationsByReference.get(key) ?? []),
				{ utteranceId: record.quote.utteranceId, quote: viewQuote(record.quote, utterances) },
			]);
			const confirmed = decisionIdsByConfirmingUtterance.get(record.quote.utteranceId) ?? new Set<string>();
			confirmed.add(record.decisionId);
			decisionIdsByConfirmingUtterance.set(record.quote.utteranceId, confirmed);
		} else {
			if (versions.length === 0 || withdrawalByDecision.has(record.decisionId)) {
				skippedChangeRecordCount += 1;
				continue;
			}
			withdrawalByDecision.set(record.decisionId, {
				quote: viewQuote(record.quote, utterances),
				recordedAt: record.recordedAt,
			});
		}
	}
	const decisions: DecisionView[] = [];
	for (const [decisionId, versions] of versionsByDecision) {
		const withdrawal = withdrawalByDecision.get(decisionId) ?? null;
		const currentVersion = versions.length;
		decisions.push({
			decisionId,
			currentVersion,
			withdrawal,
			versions: versions.map((record) => {
				const reference = formatDecisionReference(record);
				const quotes = record.quotes.map((quote) => viewQuote(quote, utterances));
				const confirmations = (confirmationsByReference.get(reference) ?? []).map((confirmation) => ({
					...confirmation,
					sharedWithOtherDecisionCount:
						(decisionIdsByConfirmingUtterance.get(confirmation.utteranceId)?.size ?? 1) - 1,
				}));
				const { status, statusBasis } = resolveVersionStatus({
					content: record.content,
					strength: record.strength,
					quotes,
					confirmations,
					isCurrent: record.version === currentVersion,
					currentVersion,
					withdrawn: withdrawal !== null,
				});
				return {
					reference,
					version: record.version,
					content: record.content,
					strength: record.strength,
					status,
					statusBasis,
					supersedesVersion: record.version > 1 ? record.version - 1 : null,
					reason: record.reason,
					quotes,
					confirmations,
					recordedAt: record.recordedAt,
				};
			}),
		});
	}
	return { formatVersion: 1, decisions, skippedChangeRecordCount };
}

/**
 * 引文核验通过只表示「用户确实说过这句话」，不等于这条决定有效：截半句就能改变意思，
 * 整批放行和顺口一提逐字摘下来也是真的。变成有效只有三条路，见下面三个判断。
 */
function resolveVersionStatus(input: {
	content: string;
	strength: DecisionStrength;
	quotes: readonly VerifiedQuoteView[];
	confirmations: readonly ConfirmationView[];
	isCurrent: boolean;
	currentVersion: number;
	withdrawn: boolean;
}): { status: DecisionStatus; statusBasis: string } {
	if (input.withdrawn) return { status: "已撤回", statusBasis: "用户撤回了这条决定" };
	if (!input.isCurrent) return { status: "已被取代", statusBasis: `已被 @${input.currentVersion} 取代` };
	if (CLUE_STRENGTHS.has(input.strength))
		return {
			status: "未核对",
			statusBasis: `线索（${DECISION_STRENGTH_LABELS[input.strength]}），不是用户单独定下的，不会变成有效`,
		};
	const verifiedQuotes = input.quotes.filter((quote) => quote.verified);
	if (verifiedQuotes.length === 0) return { status: "未核对", statusBasis: "引文没有一条核验通过" };
	const content = input.content.trim();
	if (
		verifiedQuotes.some(
			(quote) =>
				quote.selectedOptions === null &&
				quote.grade === "typed" &&
				quote.isWholeUtterance &&
				quote.quoteText.trim() === content,
		)
	)
		return { status: "有效", statusBasis: "内容就是用户键入的整条原话" };
	if (verifiedQuotes.some((quote) => quote.selectedOptions?.some((option) => option.trim() === content)))
		return { status: "有效", statusBasis: "内容就是用户亲自选的选项" };
	const verifiedConfirmations = input.confirmations.filter((confirmation) => confirmation.quote.verified);
	if (verifiedConfirmations.some((confirmation) => confirmation.sharedWithOtherDecisionCount === 0))
		return { status: "有效", statusBasis: "有一条用户确认，回答的正是这个引用" };
	if (verifiedConfirmations.length > 0)
		return { status: "未核对", statusBasis: "引文已核对；用户的确认与别的决定共用一句话，不算逐条确认" };
	return { status: "未核对", statusBasis: "引文已核对；内容是截取、粘贴或改写的，还没有用户确认" };
}

export async function loadDecisionLedger(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
): Promise<DecisionLedger> {
	const read = await readRecordLines(recordsPaths.decisionChanges(storage.rootDirectory));
	const ledger = projectDecisionLedger(read.records, utterances);
	return { ...ledger, skippedChangeRecordCount: ledger.skippedChangeRecordCount + read.unreadableLineCount };
}

/** 把台账写成一份可读的文件。它只是重放结果，任何时候删掉都可以用这个函数重建。 */
export async function rebuildDecisionLedgerFile(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
): Promise<DecisionLedger> {
	const ledger = await loadDecisionLedger(storage, utterances);
	await writeJsonFileAtomic(recordsPaths.decisionLedger(storage.rootDirectory), ledger);
	return ledger;
}

function generateDecisionId(usedIds: ReadonlySet<string>): string {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		let suffix = "";
		for (let index = 0; index < 4; index += 1)
			suffix += DECISION_ID_ALPHABET[randomInt(DECISION_ID_ALPHABET.length)] ?? "";
		const candidate = `D-${suffix}`;
		if (!usedIds.has(candidate)) return candidate;
	}
	throw new UserIntentRecordsError("decision_id_space_exhausted", "四位决定编号发不出新的了。");
}

function requireVerifiedQuotes(quotes: readonly DecisionQuote[], utterances: readonly UtteranceRecord[]): void {
	for (const quote of quotes) {
		if (quote.source !== "utterance_index") continue;
		const view = viewQuote(quote, utterances);
		if (!view.verified)
			throw new UserIntentRecordsError(
				"quote_not_verified",
				`引文核验不通过（${view.unverifiedReason}）：${quote.utteranceId} 「${view.hidden ? HIDDEN_QUOTE_PLACEHOLDER : quote.quoteText}」`,
			);
	}
}

/** 在变更记录的写锁里「读现状、定编号或版本、追加」，多个进程同时提议也不会发出重复的编号或版本。 */
async function appendDecisionChange<T>(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
	build: (ledger: DecisionLedger, usedIds: ReadonlySet<string>) => { record: DecisionChangeRecord; result: T },
): Promise<T> {
	const changesPath = recordsPaths.decisionChanges(storage.rootDirectory);
	const result = await storage.withFileLock(changesPath, async () => {
		const read = await readRecordLines(changesPath);
		const usedIds = new Set<string>();
		for (const record of read.records) if (typeof record.decisionId === "string") usedIds.add(record.decisionId);
		const built = build(projectDecisionLedger(read.records, utterances), usedIds);
		await appendRecordLines(changesPath, [built.record]);
		return built.result;
	});
	await rebuildDecisionLedgerFile(storage, utterances);
	return result;
}

function requireDecision(ledger: DecisionLedger, decisionId: string): DecisionView {
	const decision = ledger.decisions.find((candidate) => candidate.decisionId === decisionId);
	if (!decision) throw new UserIntentRecordsError("no_such_decision", `没有这条决定：${decisionId}`);
	if (decision.withdrawal) throw new UserIntentRecordsError("decision_withdrawn", `${decisionId} 已撤回，不能再改。`);
	return decision;
}

/**
 * 写进只追加记录的自由文本要先过宿主的检查（凭据、额度信息）；返回拒绝的原因，没问题返回 null。
 * 命中就整条拒绝，不替提议的人改写。
 */
export type FreeTextRejectionCheck = (text: string) => string | null;

export interface ProposeDecisionInput {
	content: string;
	strength: DecisionStrength;
	quotes: readonly DecisionQuote[];
	recordedBy: DecisionChangeRecordedBy;
	rejectFreeText?: FreeTextRejectionCheck;
	/** 只有导入历史整理稿时才允许出处不在索引里的引文。 */
	allowExternalQuotes?: boolean;
}

function requireProposalShape(input: ProposeDecisionInput): void {
	if (!input.content.trim()) throw new UserIntentRecordsError("content_is_empty", "决定的内容不能为空。");
	if (input.quotes.length === 0)
		throw new UserIntentRecordsError("quote_required", "决定必须带至少一条用户原话的引文。");
	if (!input.allowExternalQuotes && input.quotes.some((quote) => quote.source !== "utterance_index"))
		throw new UserIntentRecordsError("external_quote_not_allowed", "引文的出处必须在原话索引里。");
	// 内容会显示给卡片，必须过检查。引文也会显示，除非登记时要求隐藏：隐藏的引文只用来核验，不过这道检查。
	const shownTexts = [input.content, ...input.quotes.filter((quote) => !quote.hidden).map((quote) => quote.quoteText)];
	for (const text of shownTexts) {
		const rejection = input.rejectFreeText?.(text) ?? null;
		if (rejection) throw new UserIntentRecordsError("content_rejected", rejection);
	}
}

/** 发一个新编号。agent 可以提议；指向索引的引文必须是原话的精确片段，否则整条拒绝。 */
export async function proposeDecision(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
	input: ProposeDecisionInput,
): Promise<DecisionReference> {
	requireProposalShape(input);
	requireVerifiedQuotes(input.quotes, utterances);
	return await appendDecisionChange(storage, utterances, (_ledger, usedIds) => {
		const decisionId = generateDecisionId(usedIds);
		return {
			record: {
				v: 1,
				recordType: "decision_version",
				decisionId,
				version: 1,
				content: input.content.trim(),
				strength: input.strength,
				quotes: [...input.quotes],
				reason: "first_issue",
				recordedBy: input.recordedBy,
				recordedAt: storage.now().toISOString(),
			},
			result: { decisionId, version: 1 },
		};
	});
}

/** 用户改了这条决定，或纠正了对它的理解：出新版本。必须带用户这次说的话。拿不准算不算改了意思时出新版本。 */
export async function reviseDecision(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
	input: ProposeDecisionInput & { decisionId: string; reason: "user_changed_decision" | "user_corrected_meaning" },
): Promise<DecisionReference> {
	requireProposalShape(input);
	requireVerifiedQuotes(input.quotes, utterances);
	return await appendDecisionChange(storage, utterances, (ledger) => {
		const decision = requireDecision(ledger, input.decisionId);
		const version = decision.currentVersion + 1;
		return {
			record: {
				v: 1,
				recordType: "decision_version",
				decisionId: decision.decisionId,
				version,
				content: input.content.trim(),
				strength: input.strength,
				quotes: [...input.quotes],
				reason: input.reason,
				recordedBy: input.recordedBy,
				recordedAt: storage.now().toISOString(),
			},
			result: { decisionId: decision.decisionId, version },
		};
	});
}

/**
 * 给当前版本补上用户确认的出处。
 * - 用户是在选项题里选的：题面或选项里要逐字出现这个引用。
 * - 用户是打字回的：调用方要给出这句话回答的那条 agent 消息（同一会话里紧挨着它之前的那一轮），
 *   那条消息里要逐字出现这个引用。
 */
export async function confirmDecisionVersion(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
	input: {
		reference: DecisionReference;
		utteranceId: string;
		quoteText: string;
		repliedToAssistantMessage: { messageId: string; text: string } | null;
		recordedBy: DecisionChangeRecordedBy;
	},
): Promise<void> {
	const quote = { source: "utterance_index" as const, utteranceId: input.utteranceId, quoteText: input.quoteText };
	requireVerifiedQuotes([quote], utterances);
	const referenceText = formatDecisionReference(input.reference);
	const utterance = findUtteranceByReference(utterances, input.utteranceId);
	let repliedTo: { kind: "structured_question" } | { kind: "assistant_message"; messageId: string };
	if (utterance?.kind === "option_answer") {
		const question = utterance.question;
		const shown = [question?.text ?? "", question?.header ?? "", ...(question?.options ?? [])].join("\n");
		if (!shown.includes(referenceText))
			throw new UserIntentRecordsError(
				"confirmation_not_about_this_reference",
				`这道选项题的题面和选项里没有出现 ${referenceText}，不能当作对它的确认。`,
			);
		repliedTo = { kind: "structured_question" };
	} else {
		if (!input.repliedToAssistantMessage?.text.includes(referenceText))
			throw new UserIntentRecordsError(
				"confirmation_not_about_this_reference",
				`用户这句话回答的那条消息里没有出现 ${referenceText}，不能当作对它的确认。`,
			);
		repliedTo = { kind: "assistant_message", messageId: input.repliedToAssistantMessage.messageId };
	}
	await appendDecisionChange(storage, utterances, (ledger) => {
		const decision = requireDecision(ledger, input.reference.decisionId);
		if (input.reference.version !== decision.currentVersion)
			throw new UserIntentRecordsError(
				"not_current_version",
				`只能确认当前版本 ${decision.decisionId}@${decision.currentVersion}。`,
			);
		return {
			record: {
				v: 1,
				recordType: "decision_confirmation",
				decisionId: decision.decisionId,
				version: input.reference.version,
				quote,
				repliedTo,
				recordedBy: input.recordedBy,
				recordedAt: storage.now().toISOString(),
			},
			result: undefined,
		};
	});
}

/** 用户撤回一条决定。必须带用户撤回时说的话。 */
export async function withdrawDecision(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
	input: { decisionId: string; utteranceId: string; quoteText: string; recordedBy: DecisionChangeRecordedBy },
): Promise<void> {
	const quote = { source: "utterance_index" as const, utteranceId: input.utteranceId, quoteText: input.quoteText };
	requireVerifiedQuotes([quote], utterances);
	await appendDecisionChange(storage, utterances, (ledger) => {
		const decision = requireDecision(ledger, input.decisionId);
		return {
			record: {
				v: 1,
				recordType: "decision_withdrawal",
				decisionId: decision.decisionId,
				quote,
				recordedBy: input.recordedBy,
				recordedAt: storage.now().toISOString(),
			},
			result: undefined,
		};
	});
}

export type DecisionReferenceStanding =
	| { answer: "仍是当前版本"; reference: string; status: DecisionStatus }
	| { answer: "已被取代"; reference: string; currentReference: string }
	| { answer: "已撤回"; reference: string }
	| { answer: "没有这条"; reference: string; detail: string };

/** 问答一：这个引用还作数吗。纯查表，不调用模型。 */
export function answerDecisionReferenceStanding(
	ledger: DecisionLedger,
	referenceText: string,
): DecisionReferenceStanding {
	const reference = parseDecisionReference(referenceText);
	if (!reference) return { answer: "没有这条", reference: referenceText, detail: "引用要写全，形如 D-7k2m@2。" };
	const decision = ledger.decisions.find((candidate) => candidate.decisionId === reference.decisionId);
	const formatted = formatDecisionReference(reference);
	if (!decision) return { answer: "没有这条", reference: formatted, detail: `没有编号 ${reference.decisionId}。` };
	if (reference.version > decision.currentVersion)
		return {
			answer: "没有这条",
			reference: formatted,
			detail: `${reference.decisionId} 目前只到 @${decision.currentVersion}。`,
		};
	if (decision.withdrawal) return { answer: "已撤回", reference: formatted };
	if (reference.version < decision.currentVersion)
		return {
			answer: "已被取代",
			reference: formatted,
			currentReference: `${decision.decisionId}@${decision.currentVersion}`,
		};
	const current = decision.versions[decision.currentVersion - 1];
	return { answer: "仍是当前版本", reference: formatted, status: current?.status ?? "未核对" };
}

/** 问答二：给我这条决定。给编号，答当前版本的内容、状态、原话引文和出处；没有就返回 null。 */
export function answerCurrentDecision(
	ledger: DecisionLedger,
	decisionId: string,
): { decision: DecisionView; current: DecisionVersionView } | null {
	const decision = ledger.decisions.find((candidate) => candidate.decisionId === decisionId.trim());
	const current = decision?.versions[decision.currentVersion - 1];
	return decision && current ? { decision, current } : null;
}
