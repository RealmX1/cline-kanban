// 派出去的活依据哪几条决定（带版本），以及决定变了之后这张卡的答复。只追加。
// 卡的依据登记在这里，不改看板的卡片结构。
import { z } from "zod";
import {
	answerDecisionReferenceStanding,
	type DecisionLedger,
	formatDecisionReference,
	parseDecisionReference,
	UserIntentRecordsError,
} from "./decision-ledger";
import {
	appendRecordLines,
	fileExists,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
	writeEmptyMarkerFile,
} from "./records-storage";
import {
	findUtteranceByReference,
	formatUtteranceSourceQuote,
	HIDDEN_QUOTE_PLACEHOLDER,
	isUtteranceWithheldFromOutput,
	type UtteranceRecord,
	verifyQuoteAgainstUtterance,
} from "./utterance-index";

/**
 * 卡号可能重用，所以认卡用「卡号＋建卡时间」。项目 ID 只作参考：
 * Backlog 卡可以带着卡号和建卡时间换项目，换了之后仍是同一张卡。
 */
const dependentTaskSchema = z.object({
	workspaceId: z.string().min(1),
	taskId: z.string().min(1),
	taskCreatedAt: z.number(),
});
export type DependentTask = z.infer<typeof dependentTaskSchema>;

const dependencyDeclaredRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("dependency_declared"),
	// 只有所属端在启动串行器内确认从未启动才可重签，保留前版与操作号，不伪造执行者答复。
	prelaunch: z
		.object({ fromVersion: z.number().int().positive(), operationId: z.string().uuid() })
		.strict()
		.optional(),
	task: dependentTaskSchema,
	decisionId: z.string().min(1),
	version: z.number().int().positive(),
	declaredAt: z.string(),
});

export const DECISION_CHANGE_ANSWERS = ["not_affected", "adapted"] as const;
export const DECISION_CHANGE_ANSWER_GUIDANCE =
	"已有代码不用改就答 not_affected。要改代码才答 adapted，先答复，再提交修正。答 adapted 后，没有新提交就不能推送、交回和部署，原地工作卡免查新提交证明。";

/** 决定变了之后，卡对「新版本影响不影响你，影响的话怎么改」这一个问题的答复。 */
const dependencyAnsweredRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("dependency_change_answered"),
	task: dependentTaskSchema,
	decisionId: z.string().min(1),
	fromVersion: z.number().int().positive(),
	/** 答复时看到的新版本；决定被撤回时为 null。 */
	toVersion: z.number().int().positive().nullable(),
	answer: z.enum(DECISION_CHANGE_ANSWERS),
	explanation: z.string().min(1),
	answeredAt: z.string(),
});

/**
 * 没有对应决定的要求：直接登记成一段用户原话的引文，不硬凑一条决定。
 * 它没有版本，不会变，所以不参与拦截；只是让人查得到这张卡是照哪句话做的。
 */
const utteranceQuoteDependencyDeclaredRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("utterance_quote_dependency_declared"),
	task: dependentTaskSchema,
	utteranceId: z.string().min(1),
	quoteText: z.string().min(1),
	/** 引文不显示（照常核验过）。 */
	hidden: z.literal(true).optional(),
	declaredAt: z.string(),
});

const dependencyRecordSchema = z.discriminatedUnion("recordType", [
	dependencyDeclaredRecordSchema,
	utteranceQuoteDependencyDeclaredRecordSchema,
	dependencyAnsweredRecordSchema,
]);
export type TaskDecisionDependencyRecord = z.infer<typeof dependencyRecordSchema>;

export interface TaskDecisionDependency {
	task: DependentTask;
	decisionId: string;
	/** 这张卡现在按哪个版本做。撤回且已答复的依赖不再出现在列表里。 */
	version: number;
}

export function isSameDependentTask(
	left: Pick<DependentTask, "taskId" | "taskCreatedAt">,
	right: Pick<DependentTask, "taskId" | "taskCreatedAt">,
): boolean {
	return left.taskId === right.taskId && left.taskCreatedAt === right.taskCreatedAt;
}

export interface TaskUtteranceQuoteDependency {
	task: DependentTask;
	utteranceId: string;
	quoteText: string;
	hidden: boolean;
}

export type AppliedDecisionAnswer = Omit<
	z.infer<typeof dependencyAnsweredRecordSchema>,
	"explanation" | "v" | "recordType"
>;
export interface TaskDecisionDependencyProjection {
	/** 按登记顺序保留已采信的答复，撤回和后续换版不消除交付义务。 */
	answers: AppliedDecisionAnswer[];
	dependencies: TaskDecisionDependency[];
	quoteDependencies: TaskUtteranceQuoteDependency[];
	skippedRecordCount: number;
	/**
	 * 最近一条记录没被采信的「卡号、建卡时间、决定」：这张卡对这条决定的依据现在说不准。
	 * 之后同一对又有被采信的记录时不再算。给拦截用：说不准的按拦住处理。
	 */
	unsettledTaskDecisionPairs: { taskId: string; taskCreatedAt: number; decisionId: string }[];
	/** 没被采信、又看不出是哪张卡哪条决定的记录数。 */
	unattributableRecordCount: number;
}

export function projectTaskDecisionDependencies(
	records: readonly Record<string, unknown>[],
): TaskDecisionDependencyProjection {
	const dependencies: TaskDecisionDependency[] = [];
	const quoteDependencies: TaskUtteranceQuoteDependency[] = [];
	let skippedRecordCount = 0;
	let unattributableRecordCount = 0;
	const unsettled = new Map<string, TaskDecisionDependencyProjection["unsettledTaskDecisionPairs"][number]>();
	const pairKey = (task: DependentTask, decisionId: string) =>
		JSON.stringify([task.taskId, task.taskCreatedAt, decisionId]);
	const prelaunch = new Map<string, string>();
	const appliedAnswers = new Set<string>();
	const answers: AppliedDecisionAnswer[] = [];
	const markUnsettled = (task: DependentTask, decisionId: string) => {
		unsettled.set(pairKey(task, decisionId), { taskId: task.taskId, taskCreatedAt: task.taskCreatedAt, decisionId });
	};
	for (const raw of records) {
		const parsed = dependencyRecordSchema.safeParse(raw);
		if (!parsed.success) {
			skippedRecordCount += 1;
			// 读得出是哪张卡哪条决定的，只让这一对说不准；读不出的单独计数。原话引文的记录不参与拦截，坏了不算。
			const task = dependentTaskSchema.safeParse(raw.task);
			if (raw.recordType === "utterance_quote_dependency_declared" && task.success) continue;
			if (task.success && typeof raw.decisionId === "string" && raw.decisionId)
				markUnsettled(task.data, raw.decisionId);
			else unattributableRecordCount += 1;
			continue;
		}
		const record = parsed.data;
		if (record.recordType === "utterance_quote_dependency_declared") {
			const known = quoteDependencies.find(
				(dependency) =>
					isSameDependentTask(dependency.task, record.task) &&
					dependency.utteranceId === record.utteranceId &&
					dependency.quoteText === record.quoteText,
			);
			// 隐藏只进不退：同一段引文后来补登记成隐藏的，从此不显示。
			if (known) known.hidden = known.hidden || record.hidden === true;
			else
				quoteDependencies.push({
					task: record.task,
					utteranceId: record.utteranceId,
					quoteText: record.quoteText,
					hidden: record.hidden === true,
				});
			continue;
		}
		const key = pairKey(record.task, record.decisionId);
		const index = dependencies.findIndex(
			(dependency) =>
				dependency.decisionId === record.decisionId && isSameDependentTask(dependency.task, record.task),
		);
		if (record.recordType === "dependency_declared") {
			if (record.prelaunch) {
				const repeated = prelaunch.get(record.prelaunch.operationId);
				const payload = JSON.stringify([key, record.prelaunch.fromVersion, record.version]);
				if (repeated === payload) continue;
				if (repeated) {
					skippedRecordCount++;
					markUnsettled(record.task, record.decisionId);
					continue;
				}
				const prior = dependencies[index];
				if (!prior || prior.version !== record.prelaunch.fromVersion || record.version <= prior.version) {
					skippedRecordCount++;
					markUnsettled(record.task, record.decisionId);
				} else {
					dependencies[index] = { ...prior, version: record.version };
					prelaunch.set(record.prelaunch.operationId, payload);
				}
				continue;
			}
			// 普通登记绝不能换版，启动后只有答复这一条路。
			// 否则被拦的卡（或补登记的编排方）重新登记一下新版本，就把「新决定影响不影响你」这个问题跳过去了。
			if (index === -1) {
				dependencies.push({ task: record.task, decisionId: record.decisionId, version: record.version });
				unsettled.delete(key);
			} else if (dependencies[index]?.version !== record.version) {
				skippedRecordCount += 1;
				markUnsettled(record.task, record.decisionId);
			}
			continue;
		}
		// 只有已采信过的同一次版本变化才是重复答复。孤立的撤回答复不能证明这张卡没有依据。
		const answerKey = JSON.stringify([key, record.fromVersion, record.toVersion]);
		if (appliedAnswers.has(answerKey)) continue;
		const existing = dependencies[index];
		if (
			!existing ||
			existing.version !== record.fromVersion ||
			(record.toVersion !== null && record.toVersion <= record.fromVersion)
		) {
			skippedRecordCount += 1;
			markUnsettled(record.task, record.decisionId);
			continue;
		}
		appliedAnswers.add(answerKey);
		const { task, decisionId, fromVersion, toVersion, answer, answeredAt } = record;
		answers.push({ task, decisionId, fromVersion, toVersion, answer, answeredAt });
		if (record.toVersion === null) dependencies.splice(index, 1);
		else dependencies[index] = { ...existing, version: record.toVersion };
		unsettled.delete(key);
	}
	return {
		answers,
		dependencies,
		quoteDependencies,
		skippedRecordCount,
		unsettledTaskDecisionPairs: [...unsettled.values()],
		unattributableRecordCount,
	};
}

/** 仅供已核对完整投影的交付检查取答复原件。 */
export async function readAnsweredChanges(storage: RecordsStorage) {
	const read = await readRecordLines(recordsPaths.taskDecisionDependencies(storage.rootDirectory));
	if (read.unreadableLineCount) throw new Error("依据记录不完整");
	return read.records.flatMap((r) =>
		r.recordType === "dependency_change_answered" ? [dependencyAnsweredRecordSchema.parse(r)] : [],
	);
}
export async function loadTaskDecisionDependencies(storage: RecordsStorage): Promise<{
	dependencies: TaskDecisionDependency[];
	quoteDependencies: TaskUtteranceQuoteDependency[];
	skippedRecordCount: number;
}> {
	const read = await readRecordLines(recordsPaths.taskDecisionDependencies(storage.rootDirectory));
	const projected = projectTaskDecisionDependencies(read.records);
	return { ...projected, skippedRecordCount: projected.skippedRecordCount + read.unreadableLineCount };
}

/**
 * 卡上有没有登记过依据。只看一个空文件在不在，给每次工具调用都要跑的拦截用：
 * 没登记过的卡不读任何记录就放行。
 */
export async function hasTaskIdDeclaredAnyDependency(rootDirectory: string, taskId: string): Promise<boolean> {
	return await fileExists(recordsPaths.gateTaskMarker(rootDirectory, taskId));
}

/**
 * 给卡登记依据。引用必须写全、必须是这条决定的当前版本；已撤回的不能当依据。
 * 这张卡已经依据这条决定的旧版本、还没答复时拒绝：要由卡自己答复，不能用重新登记代替。
 * 台账可以直接给，也可以给一个读取函数：读取函数在写锁里调用，拿到的是此刻的台账。
 */
export async function declareTaskDecisionDependencies(
	storage: RecordsStorage,
	ledgerOrLoader: DecisionLedger | (() => Promise<DecisionLedger>),
	task: DependentTask,
	referenceTexts: readonly string[],
): Promise<string[]> {
	// 没有要登记的就什么都不写：标记只在确有依据记录时才存在，拦截靠这一点认出「记录丢了」。
	if (referenceTexts.length === 0) return [];
	const dependenciesPath = recordsPaths.taskDecisionDependencies(storage.rootDirectory);
	return await storage.withFileLock(dependenciesPath, async () => {
		const ledger = typeof ledgerOrLoader === "function" ? await ledgerOrLoader() : ledgerOrLoader;
		const existing = projectTaskDecisionDependencies(
			(await readRecordLines(dependenciesPath)).records,
		).dependencies.filter((dependency) => isSameDependentTask(dependency.task, task));
		const records: TaskDecisionDependencyRecord[] = [];
		const declared: string[] = [];
		for (const referenceText of referenceTexts) {
			const standing = answerDecisionReferenceStanding(ledger, referenceText);
			const reference = parseDecisionReference(referenceText);
			if (!reference || standing.answer !== "仍是当前版本")
				throw new UserIntentRecordsError(
					"dependency_reference_not_current",
					`不能登记为依据：${referenceText}（${standing.answer}${"detail" in standing ? `，${standing.detail}` : ""}）`,
				);
			const already = existing.find((dependency) => dependency.decisionId === reference.decisionId);
			if (already && already.version !== reference.version)
				throw new UserIntentRecordsError(
					"dependency_change_not_answered",
					`卡 ${task.taskId} 依据的 ${formatDecisionReference(already)} 已经变了，还没有答复。要由这张卡自己答复（user-intent answer），答复后它的依据自动换到新版本；不能用重新登记代替答复。`,
				);
			declared.push(formatDecisionReference(reference));
			// 同一个版本再登记一次是空操作。
			if (already) continue;
			records.push({
				v: 1,
				recordType: "dependency_declared",
				task,
				decisionId: reference.decisionId,
				version: reference.version,
				declaredAt: storage.now().toISOString(),
			});
		}
		// 先放标记再写记录：拦截只在标记存在时才去读记录，反过来会有一小段时间漏查。
		await writeEmptyMarkerFile(recordsPaths.gateTaskMarker(storage.rootDirectory, task.taskId));
		if (records.length > 0) await appendRecordLines(dependenciesPath, records);
		return declared;
	});
}

/**
 * 没有对应决定的要求，登记成原话引文。引文必须是索引里那条原话的精确片段。
 * 返回给人看的出处；隐藏的（或出自谈额度状况的原话的）只显示占位。
 */
export async function declareTaskUtteranceQuoteDependencies(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
	task: DependentTask,
	quotes: readonly { utteranceId: string; quoteText: string; hidden?: boolean }[],
	rejectFreeText: (text: string) => string | null,
): Promise<string[]> {
	const prepared = prepareTaskUtteranceQuoteDependencies(storage, utterances, task, quotes, rejectFreeText);
	await prepared.write();
	return prepared.shown;
}

/**
 * 同上，但分成两步：先核验（不通过就抛错，什么都不写），拿到 `write` 之后再落盘。
 * 一次命令里同时登记决定和原话时用：两边都核验过了再写，不会一半写进去、一半失败。
 */
export function prepareTaskUtteranceQuoteDependencies(
	storage: RecordsStorage,
	utterances: readonly UtteranceRecord[],
	task: DependentTask,
	quotes: readonly { utteranceId: string; quoteText: string; hidden?: boolean }[],
	rejectFreeText: (text: string) => string | null,
): { shown: string[]; write: () => Promise<void> } {
	const records: TaskDecisionDependencyRecord[] = [];
	const shown: string[] = [];
	for (const quote of quotes) {
		const utterance = findUtteranceByReference(utterances, quote.utteranceId);
		const verification = verifyQuoteAgainstUtterance(utterance, quote.quoteText);
		const hidden = quote.hidden === true || (utterance !== null && isUtteranceWithheldFromOutput(utterance));
		if (!verification.verified)
			throw new UserIntentRecordsError(
				"quote_not_verified",
				`引文核验不通过（${verification.failure}）：${quote.utteranceId} 「${hidden ? HIDDEN_QUOTE_PLACEHOLDER : quote.quoteText}」`,
			);
		if (!hidden) {
			const rejection = rejectFreeText(quote.quoteText);
			if (rejection) throw new UserIntentRecordsError("content_rejected", rejection);
		}
		records.push({
			v: 1,
			recordType: "utterance_quote_dependency_declared",
			task,
			utteranceId: verification.utterance.utteranceId,
			quoteText: quote.quoteText,
			...(hidden ? { hidden: true as const } : {}),
			declaredAt: storage.now().toISOString(),
		});
		shown.push(
			formatUtteranceSourceQuote(verification.utterance, hidden ? HIDDEN_QUOTE_PLACEHOLDER : quote.quoteText),
		);
	}
	const dependenciesPath = recordsPaths.taskDecisionDependencies(storage.rootDirectory);
	return {
		shown,
		write: async () => {
			if (records.length === 0) return;
			await storage.withFileLock(dependenciesPath, async () => {
				await appendRecordLines(dependenciesPath, records);
			});
		},
	};
}

/** 给人看的原话引文依据：隐藏的、出自谈额度状况的原话的，只显示占位。 */
export function describeUtteranceQuoteDependency(
	dependency: TaskUtteranceQuoteDependency,
	utterances: readonly UtteranceRecord[],
): string {
	const utterance = findUtteranceByReference(utterances, dependency.utteranceId);
	const hidden = dependency.hidden || (utterance !== null && isUtteranceWithheldFromOutput(utterance));
	const shown = hidden ? HIDDEN_QUOTE_PLACEHOLDER : dependency.quoteText;
	return utterance ? formatUtteranceSourceQuote(utterance, shown) : `${dependency.utteranceId} 「${shown}」`;
}

export interface PendingDecisionChange {
	task: DependentTask;
	decisionId: string;
	dependedReference: string;
	change: { kind: "superseded"; currentReference: string; currentContent: string } | { kind: "withdrawn" };
}

/** 哪些依赖已经跟不上决定的现状。纯查表。 */
export function findPendingDecisionChanges(
	ledger: DecisionLedger,
	dependencies: readonly TaskDecisionDependency[],
): PendingDecisionChange[] {
	const pending: PendingDecisionChange[] = [];
	for (const dependency of dependencies) {
		const dependedReference = formatDecisionReference(dependency);
		const standing = answerDecisionReferenceStanding(ledger, dependedReference);
		if (standing.answer === "已撤回")
			pending.push({
				task: dependency.task,
				decisionId: dependency.decisionId,
				dependedReference,
				change: { kind: "withdrawn" },
			});
		else if (standing.answer === "已被取代") {
			const decision = ledger.decisions.find((candidate) => candidate.decisionId === dependency.decisionId);
			pending.push({
				task: dependency.task,
				decisionId: dependency.decisionId,
				dependedReference,
				change: {
					kind: "superseded",
					currentReference: standing.currentReference,
					currentContent: decision?.versions[decision.currentVersion - 1]?.content ?? "",
				},
			});
		}
	}
	return pending;
}

/** 卡答复时说明自己答的是哪个现状：某个新版本（写全引用），或「已撤回」。 */
export type AnsweredDecisionState = { kind: "version"; reference: string } | { kind: "withdrawn" };

/**
 * 卡答复那一个问题。答复必须写明答的是哪个现状，并且与台账此刻的现状一致：
 * 卡读了 @2 准备答复时又出了 @3，这次答复不算，要读过 @3 再答。
 * `loadLedger` 在写锁里调用，拿到的是此刻的台账。
 */
export async function answerDecisionChange(
	storage: RecordsStorage,
	loadLedger: () => Promise<DecisionLedger>,
	input: {
		task: DependentTask;
		decisionId: string;
		answering: AnsweredDecisionState;
		answer: (typeof DECISION_CHANGE_ANSWERS)[number];
		explanation: string;
	},
): Promise<{ nowDependsOn: string | null }> {
	if (!input.explanation.trim())
		throw new UserIntentRecordsError(
			"explanation_required",
			"要写一句说明：不受影响的话为什么，受影响的话改了什么。",
		);
	const dependenciesPath = recordsPaths.taskDecisionDependencies(storage.rootDirectory);
	return await storage.withFileLock(dependenciesPath, () =>
		storage.withFileLock(recordsPaths.decisionChanges(storage.rootDirectory), async () => {
			const ledger = await loadLedger();
			const { dependencies } = projectTaskDecisionDependencies((await readRecordLines(dependenciesPath)).records);
			const pending = findPendingDecisionChanges(
				ledger,
				dependencies.filter((dependency) => isSameDependentTask(dependency.task, input.task)),
			).find((candidate) => candidate.decisionId === input.decisionId);
			if (!pending)
				throw new UserIntentRecordsError(
					"no_pending_decision_change",
					`这张卡对 ${input.decisionId} 没有待答复的变更。`,
				);
			const currentState =
				pending.change.kind === "superseded" ? `新版本 ${pending.change.currentReference}` : "已撤回";
			const answeredCurrentState =
				pending.change.kind === "superseded"
					? input.answering.kind === "version" &&
						input.answering.reference.trim() === pending.change.currentReference
					: input.answering.kind === "withdrawn";
			if (!answeredCurrentState)
				throw new UserIntentRecordsError(
					"answer_is_about_an_outdated_state",
					`${input.decisionId} 现在是「${currentState}」，这次答复答的不是它。请读过现状再答。`,
				);
			const from = parseDecisionReference(pending.dependedReference);
			const to =
				pending.change.kind === "superseded" ? parseDecisionReference(pending.change.currentReference) : null;
			if (!from) throw new UserIntentRecordsError("malformed_dependency", "依赖记录里的引用读不懂。");
			const record: TaskDecisionDependencyRecord = {
				v: 1,
				recordType: "dependency_change_answered",
				task: pending.task,
				decisionId: input.decisionId,
				fromVersion: from.version,
				toVersion: to?.version ?? null,
				answer: input.answer,
				explanation: input.explanation.trim(),
				answeredAt: storage.now().toISOString(),
			};
			await appendRecordLines(dependenciesPath, [record]);
			return { nowDependsOn: to ? formatDecisionReference(to) : null };
		}),
	);
}

/** 问答三：谁在依赖它。列出登记了依赖这条决定的卡和各自依赖的版本；是否在途由调用方对着看板现查。 */
export function answerWhoDependsOnDecision(
	dependencies: readonly TaskDecisionDependency[],
	decisionId: string,
): TaskDecisionDependency[] {
	return dependencies.filter((dependency) => dependency.decisionId === decisionId.trim());
}
