// 每条规则的成绩单：来自哪次事故、报过几次、几次属实、几次误报、平均晚发现多久；外加监控自己每拍的开销。
// 纯数据与纯函数；落盘在 monitoring-store.ts。
//
// 「属实 / 误报」只在有人或巡查给出判断时才计数。条目因为情况不再成立而自动关闭的，记为「未判定」，
// 不冒充属实。

import { z } from "zod";
import type { PendingItemJudgedEvent } from "./judge-pending-item";
import type { PendingItemClosureBasis } from "./pending-item";
import type { ReconcileEvent } from "./reconcile-findings";

export const SCORECARD_FORMAT_VERSION = 1;

/** 保留最近多少拍的耗时用来算中位数与最慢值（一天）。 */
const RECENT_TICK_DURATION_SAMPLE_LIMIT = 1440;

export const ruleScoreSchema = z.object({
	originIncidentCode: z.string(),
	/** 报过几次：首次发现加上每次再次发生。 */
	reportedCount: z.number().int().nonnegative().default(0),
	/** 有人（或巡查）判过确有其事。 */
	confirmedRealCount: z.number().int().nonnegative().default(0),
	falseAlarmCount: z.number().int().nonnegative().default(0),
	/** 情况自己消失、没人判断过真假。 */
	clearedWithoutVerdictCount: z.number().int().nonnegative().default(0),
	/** 超出回看窗口而关闭、没人处理也没人判断过。 */
	agedOutWithoutVerdictCount: z.number().int().nonnegative().default(0),
	detectionDelayTotalMs: z.number().nonnegative().default(0),
	detectionDelaySampleCount: z.number().int().nonnegative().default(0),
	/** 规则求值抛异常的拍数。 */
	evaluationFailureCount: z.number().int().nonnegative().default(0),
	/** 只计数、不出条目的规则：它如果出条目会报多少。出条目的规则为 null。 */
	countOnly: z
		.object({
			/** 最近一拍命中多少张卡。 */
			currentlyMatchingCount: z.number().int().nonnegative(),
			/** 其中由别的任务派出来的有多少张。 */
			currentlyMatchingCreatedByTaskCount: z.number().int().nonnegative(),
			/** 累计命中过多少次不同的发生。 */
			distinctOccurrenceCount: z.number().int().nonnegative(),
			/** 用来不重复计数的最近若干次发生的键；只供内部去重。 */
			recentOccurrenceKeys: z.array(z.string()),
		})
		.nullable()
		.default(null),
});
export type RuleScore = z.infer<typeof ruleScoreSchema>;

export const monitoringScorecardSchema = z.object({
	formatVersion: z.literal(SCORECARD_FORMAT_VERSION),
	/** 从什么时候开始累计。 */
	since: z.number(),
	rules: z.record(z.string(), ruleScoreSchema),
	ticks: z.object({
		completedCount: z.number().int().nonnegative().default(0),
		/** 上一拍还没跑完，这一拍直接跳过。 */
		skippedBecausePreviousStillRunningCount: z.number().int().nonnegative().default(0),
		/** 超过每拍时限而放弃。 */
		timedOutCount: z.number().int().nonnegative().default(0),
		failedCount: z.number().int().nonnegative().default(0),
		/** 这一拍有范围没读到（部分求值）的拍数。 */
		partialObservationCount: z.number().int().nonnegative().default(0),
		recentDurationsMs: z.array(z.number().nonnegative()).default([]),
	}),
});
export type MonitoringScorecard = z.infer<typeof monitoringScorecardSchema>;

export function createEmptyScorecard(since: number): MonitoringScorecard {
	return {
		formatVersion: SCORECARD_FORMAT_VERSION,
		since,
		rules: {},
		ticks: {
			completedCount: 0,
			skippedBecausePreviousStillRunningCount: 0,
			timedOutCount: 0,
			failedCount: 0,
			partialObservationCount: 0,
			recentDurationsMs: [],
		},
	};
}

function ensureRuleScore(scorecard: MonitoringScorecard, ruleId: string, originIncidentCode: string): RuleScore {
	const existing = scorecard.rules[ruleId];
	if (existing) {
		existing.originIncidentCode = originIncidentCode;
		return existing;
	}
	const created: RuleScore = {
		originIncidentCode,
		reportedCount: 0,
		confirmedRealCount: 0,
		falseAlarmCount: 0,
		clearedWithoutVerdictCount: 0,
		agedOutWithoutVerdictCount: 0,
		detectionDelayTotalMs: 0,
		detectionDelaySampleCount: 0,
		evaluationFailureCount: 0,
		countOnly: null,
	};
	scorecard.rules[ruleId] = created;
	return created;
}

/** 就地更新成绩单。 */
export function recordRuleEvaluations(
	scorecard: MonitoringScorecard,
	rules: readonly { ruleId: string; originIncidentCode: string; succeeded: boolean }[],
): void {
	for (const rule of rules) {
		const score = ensureRuleScore(scorecard, rule.ruleId, rule.originIncidentCode);
		if (!rule.succeeded) {
			score.evaluationFailureCount += 1;
		}
	}
}

const COUNT_ONLY_RECENT_OCCURRENCE_KEY_LIMIT = 2000;

/** 就地更新成绩单：一条只计数的规则这一拍命中了哪些。 */
export function recordCountOnlyMatches(
	scorecard: MonitoringScorecard,
	rule: { ruleId: string; originIncidentCode: string },
	matches: readonly { occurrenceIdentity: string; createdByTask: boolean }[],
): void {
	const score = ensureRuleScore(scorecard, rule.ruleId, rule.originIncidentCode);
	const previous = score.countOnly;
	const seen = new Set(previous?.recentOccurrenceKeys ?? []);
	let distinctOccurrenceCount = previous?.distinctOccurrenceCount ?? 0;
	for (const match of matches) {
		// 还在命中的排到最后：超出上限时让位的是最久没再出现的，一直在命中的不会被挤掉后又算成新的一次。
		if (!seen.delete(match.occurrenceIdentity)) {
			distinctOccurrenceCount += 1;
		}
		seen.add(match.occurrenceIdentity);
	}
	const recentOccurrenceKeys = [...seen];
	score.countOnly = {
		currentlyMatchingCount: matches.length,
		currentlyMatchingCreatedByTaskCount: matches.filter((match) => match.createdByTask).length,
		distinctOccurrenceCount,
		recentOccurrenceKeys: recentOccurrenceKeys.slice(
			Math.max(0, recentOccurrenceKeys.length - COUNT_ONLY_RECENT_OCCURRENCE_KEY_LIMIT),
		),
	};
}

function adjustUnjudgedClosureCount(score: RuleScore, basis: PendingItemClosureBasis | null, delta: 1 | -1): void {
	if (basis === "condition_cleared") {
		score.clearedWithoutVerdictCount = Math.max(0, score.clearedWithoutVerdictCount + delta);
	} else if (basis === "aged_out") {
		score.agedOutWithoutVerdictCount = Math.max(0, score.agedOutWithoutVerdictCount + delta);
	}
}

/** 就地更新成绩单。 */
export function recordReconcileEvents(
	scorecard: MonitoringScorecard,
	events: readonly ReconcileEvent[],
	originIncidentCodeByRuleId: ReadonlyMap<string, string>,
): void {
	for (const event of events) {
		const score = ensureRuleScore(
			scorecard,
			event.ruleId,
			originIncidentCodeByRuleId.get(event.ruleId) ?? scorecard.rules[event.ruleId]?.originIncidentCode ?? "unknown",
		);
		if (event.type === "reported") {
			score.reportedCount += 1;
			// 监控启用之前就已经存在的情况不计入「晚发现多久」：那段时间没有监控，算不到它头上。
			if (event.at - event.detectionDelayMs >= scorecard.since) {
				score.detectionDelayTotalMs += event.detectionDelayMs;
				score.detectionDelaySampleCount += 1;
			}
			continue;
		}
		if (event.type === "reopened") {
			// 同一次发生关掉之后又出现：上次关闭记的「未判定」作废，等它真正结束时再记。
			adjustUnjudgedClosureCount(score, event.undoneUnjudgedClosureBasis, -1);
			continue;
		}
		// 属实与误报只由判定记账（recordVerdict）；这里只记「关闭时还没人判过」。
		if (!event.alreadyJudged) {
			adjustUnjudgedClosureCount(score, event.basis, 1);
		}
	}
}

/** 就地更新成绩单：记一次判定（含改判与自动关闭之后的补判）。 */
export function recordVerdict(
	scorecard: MonitoringScorecard,
	event: PendingItemJudgedEvent,
	originIncidentCode: string,
): void {
	const score = ensureRuleScore(scorecard, event.ruleId, originIncidentCode);
	if (event.previousVerdict === "real") {
		score.confirmedRealCount = Math.max(0, score.confirmedRealCount - 1);
	} else if (event.previousVerdict === "false_alarm") {
		score.falseAlarmCount = Math.max(0, score.falseAlarmCount - 1);
	}
	adjustUnjudgedClosureCount(score, event.previouslyCountedUnjudgedClosureBasis, -1);
	if (event.verdict === "real") {
		score.confirmedRealCount += 1;
	} else {
		score.falseAlarmCount += 1;
	}
}

export type TickOutcome =
	| "completed"
	| "skipped_previous_still_running"
	| "timed_out"
	| "failed"
	/** 同一份数据上另有一个运行时在跑监控：本进程待命，不读也不写。不计入成绩单。 */
	| "standing_by_other_runtime_active";

/** 就地更新成绩单。 */
export function recordTickOutcome(
	scorecard: MonitoringScorecard,
	outcome: TickOutcome,
	details: { durationMs: number | null; partialObservation: boolean },
): void {
	const ticks = scorecard.ticks;
	if (outcome === "standing_by_other_runtime_active") {
		return;
	}
	if (outcome === "completed") {
		ticks.completedCount += 1;
	} else if (outcome === "skipped_previous_still_running") {
		ticks.skippedBecausePreviousStillRunningCount += 1;
	} else if (outcome === "timed_out") {
		ticks.timedOutCount += 1;
	} else {
		ticks.failedCount += 1;
	}
	if (details.partialObservation) {
		ticks.partialObservationCount += 1;
	}
	if (details.durationMs !== null) {
		ticks.recentDurationsMs.push(Math.round(details.durationMs));
		if (ticks.recentDurationsMs.length > RECENT_TICK_DURATION_SAMPLE_LIMIT) {
			ticks.recentDurationsMs.splice(0, ticks.recentDurationsMs.length - RECENT_TICK_DURATION_SAMPLE_LIMIT);
		}
	}
}

export interface TickDurationSummary {
	sampleCount: number;
	medianMs: number | null;
	slowestMs: number | null;
}

export function summarizeTickDurations(scorecard: MonitoringScorecard): TickDurationSummary {
	const samples = [...scorecard.ticks.recentDurationsMs].sort((left, right) => left - right);
	if (samples.length === 0) {
		return { sampleCount: 0, medianMs: null, slowestMs: null };
	}
	const middle = Math.floor(samples.length / 2);
	const median =
		samples.length % 2 === 1 ? (samples[middle] ?? 0) : ((samples[middle - 1] ?? 0) + (samples[middle] ?? 0)) / 2;
	return { sampleCount: samples.length, medianMs: median, slowestMs: samples[samples.length - 1] ?? null };
}

export function averageDetectionDelayMs(score: RuleScore): number | null {
	return score.detectionDelaySampleCount === 0 ? null : score.detectionDelayTotalMs / score.detectionDelaySampleCount;
}
