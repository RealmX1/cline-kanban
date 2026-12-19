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
	task: dependentTaskSchema,
	decisionId: z.string().min(1),
	version: z.number().int().positive(),
	declaredAt: z.string(),
});

export const DECISION_CHANGE_ANSWERS = ["not_affected", "adapted"] as const;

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

const dependencyRecordSchema = z.discriminatedUnion("recordType", [
	dependencyDeclaredRecordSchema,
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

export function projectTaskDecisionDependencies(records: readonly Record<string, unknown>[]): {
	dependencies: TaskDecisionDependency[];
	skippedRecordCount: number;
} {
	const dependencies: TaskDecisionDependency[] = [];
	let skippedRecordCount = 0;
	for (const raw of records) {
		const parsed = dependencyRecordSchema.safeParse(raw);
		if (!parsed.success) {
			skippedRecordCount += 1;
			continue;
		}
		const record = parsed.data;
		const index = dependencies.findIndex(
			(dependency) =>
				dependency.decisionId === record.decisionId && isSameDependentTask(dependency.task, record.task),
		);
		if (record.recordType === "dependency_declared") {
			const next = { task: record.task, decisionId: record.decisionId, version: record.version };
			if (index === -1) dependencies.push(next);
			else dependencies[index] = next;
			continue;
		}
		const existing = dependencies[index];
		if (!existing || existing.version !== record.fromVersion) {
			skippedRecordCount += 1;
			continue;
		}
		if (record.toVersion === null) dependencies.splice(index, 1);
		else dependencies[index] = { ...existing, version: record.toVersion };
	}
	return { dependencies, skippedRecordCount };
}

export async function loadTaskDecisionDependencies(
	storage: RecordsStorage,
): Promise<{ dependencies: TaskDecisionDependency[]; skippedRecordCount: number }> {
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

/** 给卡登记依据。引用必须写全、必须是这条决定的当前版本；已撤回的不能当依据。 */
export async function declareTaskDecisionDependencies(
	storage: RecordsStorage,
	ledger: DecisionLedger,
	task: DependentTask,
	referenceTexts: readonly string[],
): Promise<string[]> {
	const records: TaskDecisionDependencyRecord[] = [];
	for (const referenceText of referenceTexts) {
		const standing = answerDecisionReferenceStanding(ledger, referenceText);
		const reference = parseDecisionReference(referenceText);
		if (!reference || standing.answer !== "仍是当前版本")
			throw new UserIntentRecordsError(
				"dependency_reference_not_current",
				`不能登记为依据：${referenceText}（${standing.answer}${"detail" in standing ? `，${standing.detail}` : ""}）`,
			);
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
	await appendRecordLines(recordsPaths.taskDecisionDependencies(storage.rootDirectory), records);
	return records.map((record) =>
		record.recordType === "dependency_declared" ? formatDecisionReference(record) : record.decisionId,
	);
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
	return await storage.withFileLock(dependenciesPath, async () => {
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
				? input.answering.kind === "version" && input.answering.reference.trim() === pending.change.currentReference
				: input.answering.kind === "withdrawn";
		if (!answeredCurrentState)
			throw new UserIntentRecordsError(
				"answer_is_about_an_outdated_state",
				`${input.decisionId} 现在是「${currentState}」，这次答复答的不是它。请读过现状再答。`,
			);
		const from = parseDecisionReference(pending.dependedReference);
		const to = pending.change.kind === "superseded" ? parseDecisionReference(pending.change.currentReference) : null;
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
	});
}

/** 问答三：谁在依赖它。列出登记了依赖这条决定的卡和各自依赖的版本；是否在途由调用方对着看板现查。 */
export function answerWhoDependsOnDecision(
	dependencies: readonly TaskDecisionDependency[],
	decisionId: string,
): TaskDecisionDependency[] {
	return dependencies.filter((dependency) => dependency.decisionId === decisionId.trim());
}
