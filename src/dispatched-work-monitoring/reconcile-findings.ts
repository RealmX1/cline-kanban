// 把一拍的发现并进条目：同一件事（归并键相同）更新原条目；又发生一次就累计次数；
// 不再成立的条目带着依据关闭。纯函数，不读写任何文件。
//
// 「没再看到」不等于「问题消失」：规则这一拍没跑成，或它依赖的范围这一拍没读到，相关条目标成未知，不关闭。

import type { ObservationGap, ObservationScope } from "./observation";
import { PENDING_ITEM_FORMAT_VERSION, type PendingItem, type PendingItemClosureBasis } from "./pending-item";
import type { RuleFinding } from "./rules";

/** 一条规则这一拍的求值情况。 */
export interface EvaluatedRule {
	ruleId: string;
	originIncidentCode: string;
	requiredScopes: readonly ObservationScope[];
	/** 独立于任务快照的外部观察，只能对本轮确认过的项目消警。 */
	coversMergeKey?: (mergeKey: string) => boolean;
	/** 求值抛了异常为 false：它名下的条目这一拍不动。 */
	succeeded: boolean;
	/**
	 * 条目不再出现时怎样关闭：
	 * - consecutive_ticks：连续若干拍没再出现就关（状态类规则，避免抖动）；
	 * - after_quiet_ms：距最后一次出现满这么久才关（一次性事件，例如监控自己的盲区）。
	 */
	absenceClosePolicy: { kind: "consecutive_ticks"; ticks: number } | { kind: "after_quiet_ms"; ms: number };
}

export type ReconcileEvent =
	| {
			type: "reported";
			itemId: string;
			ruleId: string;
			mergeKey: string;
			at: number;
			/** 发现时刻减最早迹象时刻。 */
			detectionDelayMs: number;
			/** 这件事以前报过，这是又一次发生。 */
			recurrence: boolean;
	  }
	| {
			type: "closed";
			itemId: string;
			ruleId: string;
			mergeKey: string;
			at: number;
			basis: PendingItemClosureBasis;
			/** 关闭前已经有人判过真假：成绩单上不再记成「未判定」。 */
			alreadyJudged: boolean;
	  }
	| {
			/** 同一次发生被自动关闭之后又出现了：不是新的一次，只是上次关早了。 */
			type: "reopened";
			itemId: string;
			ruleId: string;
			mergeKey: string;
			at: number;
			/** 上次自动关闭在成绩单上记过的「未判定」是哪一种；已有人判过为 null。 */
			undoneUnjudgedClosureBasis: Extract<PendingItemClosureBasis, "condition_cleared" | "aged_out"> | null;
	  };

export interface ReconcileInput {
	items: readonly PendingItem[];
	findings: readonly RuleFinding[];
	evaluatedRules: readonly EvaluatedRule[];
	gaps: readonly ObservationGap[];
	observedAt: number;
	instanceId: string | null;
	/** 每个条目连续几拍没再出现；由调用方在两拍之间保留。 */
	absentTickCountByItemId: ReadonlyMap<string, number>;
	createItemId: () => string;
}

export interface ReconcileResult {
	items: PendingItem[];
	events: ReconcileEvent[];
	absentTickCountByItemId: Map<string, number>;
	/** 除「最后一次看到的时刻」之外有任何变化：决定要不要立即落盘。 */
	materiallyChanged: boolean;
}

function ruleIdOf(item: PendingItem): string | null {
	return item.source.kind === "rule" ? item.source.ruleId : "patrol";
}

function withoutLastObservedAt(item: PendingItem): string {
	const { lastObservedAt: _lastObservedAt, ...rest } = item;
	return JSON.stringify(rest);
}

function findingFields(
	finding: RuleFinding,
): Pick<
	PendingItem,
	| "headline"
	| "category"
	| "confidence"
	| "evidence"
	| "suggestedNextStep"
	| "suggestsNewTask"
	| "waitingOn"
	| "decision"
	| "facts"
	| "agesOutAt"
> {
	return {
		agesOutAt: finding.agesOutAt ?? null,
		headline: finding.headline,
		category: finding.category,
		confidence: finding.confidence,
		evidence: finding.evidence,
		suggestedNextStep: finding.suggestedNextStep,
		suggestsNewTask: finding.suggestsNewTask,
		waitingOn: finding.waitingOn,
		decision: finding.decision,
		facts: finding.facts,
	};
}

export function reconcileFindingsIntoPendingItems(input: ReconcileInput): ReconcileResult {
	const now = input.observedAt;
	const events: ReconcileEvent[] = [];
	const items = input.items.map((item) => ({ ...item }));
	const before = new Map(items.map((item) => [item.id, withoutLastObservedAt(item)]));
	const evaluatedRuleById = new Map(input.evaluatedRules.map((rule) => [rule.ruleId, rule]));

	// 同一个归并键只认最新的那个条目（旧条目被清出投影之后可能再建新条目）。
	const itemIndexByMergeKey = new Map<string, number>();
	items.forEach((item, index) => {
		const existingIndex = itemIndexByMergeKey.get(item.mergeKey);
		const existing = existingIndex === undefined ? undefined : items[existingIndex];
		if (!existing || item.firstDetectedAt >= existing.firstDetectedAt) {
			itemIndexByMergeKey.set(item.mergeKey, index);
		}
	});

	const seenItemIds = new Set<string>();
	for (const finding of input.findings) {
		const rule = evaluatedRuleById.get(finding.ruleId);
		if (!rule) {
			continue;
		}
		const detectionDelayMs = Math.max(0, now - finding.earliestSignAt);
		/** 再次发生时，晚发现多久从这一次的迹象算起，不从整件事最早的迹象算起。 */
		const recurrenceDetectionDelayMs = Math.max(0, now - (finding.occurrenceSignAt ?? finding.earliestSignAt));
		// 条目指向谁，跟着最新的发现走：主会话换了、同一件事落到了另一张卡上时，对象和证据不能各指一处。
		const subject: PendingItem["subject"] = {
			instanceId: input.instanceId,
			workspaceId: finding.workspaceId,
			taskId: finding.taskId,
			taskCreatedAt: finding.taskCreatedAt,
			conversationSessionId: finding.conversationSessionId,
		};
		const existingIndex = itemIndexByMergeKey.get(finding.mergeKey);
		const existing = existingIndex === undefined ? undefined : items[existingIndex];
		if (existingIndex === undefined || !existing) {
			const created: PendingItem = {
				formatVersion: PENDING_ITEM_FORMAT_VERSION,
				id: input.createItemId(),
				...findingFields(finding),
				subject,
				source:
					finding.ruleId === "patrol" && typeof finding.facts.patrolRunId === "string"
						? { kind: "patrol", patrolRunId: finding.facts.patrolRunId }
						: { kind: "rule", ruleId: finding.ruleId, originIncidentCode: rule.originIncidentCode },
				reopenedGeneration: "initial",
				firstDetectedAt: now,
				detectedAt: now,
				earliestSignAt: finding.earliestSignAt,
				lastObservedAt: now,
				temporaryAction: { state: "none" },
				status: "open",
				mergeKey: finding.mergeKey,
				occurrenceCount: 1,
				lastOccurrenceKey: finding.occurrenceKey,
				closure: null,
				verdict: null,
			};
			items.push(created);
			itemIndexByMergeKey.set(finding.mergeKey, items.length - 1);
			seenItemIds.add(created.id);
			events.push({
				type: "reported",
				itemId: created.id,
				ruleId: finding.ruleId,
				mergeKey: finding.mergeKey,
				at: now,
				detectionDelayMs,
				recurrence: false,
			});
			continue;
		}

		// 发生的标识变了才算又发生一次。但规则给了这一次的迹象时刻、而它不比条目记着的更晚时，是标识「退回」
		// 到了更早的一次（例如最新那条失败解决了，剩下的是更早的）：那不是新的发生。
		const isNewOccurrence =
			finding.occurrenceKey !== existing.lastOccurrenceKey &&
			!(finding.occurrenceSignAt !== undefined && finding.occurrenceSignAt <= existing.earliestSignAt);
		if (existing.status === "closed") {
			if (finding.reportOnlyOncePerMergeKey) {
				continue;
			}
			// 同一次发生已经被人判过（处理了，或判为误报）：不因为它还在就重开。
			const closedByRuleEngine =
				existing.closure?.basis === "condition_cleared" || existing.closure?.basis === "aged_out";
			if (!isNewOccurrence && !closedByRuleEngine) {
				continue;
			}
			if (!isNewOccurrence) {
				events.push({
					type: "reopened",
					itemId: existing.id,
					ruleId: finding.ruleId,
					mergeKey: finding.mergeKey,
					at: now,
					undoneUnjudgedClosureBasis:
						existing.verdict === null &&
						(existing.closure?.basis === "condition_cleared" || existing.closure?.basis === "aged_out")
							? existing.closure.basis
							: null,
				});
			}
			items[existingIndex] = {
				...existing,
				...findingFields(finding),
				source:
					existing.source.kind === "patrol" && typeof finding.facts.patrolRunId === "string"
						? { kind: "patrol", patrolRunId: finding.facts.patrolRunId }
						: existing.source,
				subject,
				status: "open",
				reopenedGeneration: input.createItemId(),
				closure: null,
				temporaryAction: isNewOccurrence ? { state: "none" } : existing.temporaryAction,
				lastObservedAt: now,
				...(isNewOccurrence
					? {
							occurrenceCount: existing.occurrenceCount + 1,
							lastOccurrenceKey: finding.occurrenceKey,
							detectedAt: now,
							// 条目上的「最早迹象」跟着这一次发生走，和成绩单算延迟用的是同一个时刻。
							earliestSignAt: finding.occurrenceSignAt ?? finding.earliestSignAt,
							verdict: null,
						}
					: {}),
			};
			seenItemIds.add(existing.id);
			if (isNewOccurrence) {
				events.push({
					type: "reported",
					itemId: existing.id,
					ruleId: finding.ruleId,
					mergeKey: finding.mergeKey,
					at: now,
					detectionDelayMs: recurrenceDetectionDelayMs,
					recurrence: true,
				});
			}
			continue;
		}

		items[existingIndex] = {
			...existing,
			...findingFields(finding),
			source:
				existing.source.kind === "patrol" && typeof finding.facts.patrolRunId === "string"
					? { kind: "patrol", patrolRunId: finding.facts.patrolRunId }
					: existing.source,
			subject,
			status: existing.status === "unknown" ? "open" : existing.status,
			lastObservedAt: now,
			...(isNewOccurrence
				? {
						occurrenceCount: existing.occurrenceCount + 1,
						lastOccurrenceKey: finding.occurrenceKey,
						detectedAt: now,
						earliestSignAt: finding.occurrenceSignAt ?? finding.earliestSignAt,
						verdict: null,
					}
				: {}),
		};
		seenItemIds.add(existing.id);
		if (isNewOccurrence) {
			events.push({
				type: "reported",
				itemId: existing.id,
				ruleId: finding.ruleId,
				mergeKey: finding.mergeKey,
				at: now,
				detectionDelayMs: recurrenceDetectionDelayMs,
				recurrence: true,
			});
		}
	}

	const absentTickCountByItemId = new Map<string, number>();
	items.forEach((item, index) => {
		if (item.status === "closed" || seenItemIds.has(item.id)) {
			return;
		}
		const ruleId = ruleIdOf(item);
		const rule = ruleId === null ? undefined : evaluatedRuleById.get(ruleId);
		if (!rule) {
			// 不是这一拍求值的规则报的（巡查报的，或规则已不存在）：这里不动它。
			return;
		}
		if (!rule.succeeded) {
			absentTickCountByItemId.set(item.id, input.absentTickCountByItemId.get(item.id) ?? 0);
			return;
		}
		const subjectWorkspaceId = item.subject.workspaceId;
		// 约定登记放在创建方所在的项目里，创建方可以在另一个项目：这类缺口不按条目所在的项目匹配，
		// 任何一个项目的登记没读到，依赖它的条目都按未知处理。
		const unreadable =
			rule.coversMergeKey?.(item.mergeKey) === false ||
			input.gaps.some(
				(gap) =>
					rule.requiredScopes.includes(gap.scope) &&
					(subjectWorkspaceId === null ||
						gap.workspaceId === subjectWorkspaceId ||
						gap.scope === "expected_models" ||
						(gap.workspaceId === "outbound" && item.facts.variant === "outbound")),
			);
		if (unreadable) {
			if (item.status === "open") {
				items[index] = { ...item, status: "unknown" };
			}
			absentTickCountByItemId.set(item.id, input.absentTickCountByItemId.get(item.id) ?? 0);
			return;
		}
		const absentTicks = (input.absentTickCountByItemId.get(item.id) ?? 0) + 1;
		const shouldClose =
			rule.absenceClosePolicy.kind === "consecutive_ticks"
				? absentTicks >= rule.absenceClosePolicy.ticks
				: now - item.lastObservedAt >= rule.absenceClosePolicy.ms;
		if (!shouldClose) {
			absentTickCountByItemId.set(item.id, absentTicks);
			if (item.status === "unknown") {
				items[index] = { ...item, status: "open" };
			}
			return;
		}
		// 依据的记录已经超出回看窗口：没法再确认，不等于情况消失。
		const basis: PendingItemClosureBasis =
			item.agesOutAt !== null && now >= item.agesOutAt ? "aged_out" : "condition_cleared";
		items[index] = {
			...item,
			status: "closed",
			closure: { closedAt: now, basis, judgedBy: "rule_engine", note: null },
		};
		events.push({
			type: "closed",
			itemId: item.id,
			ruleId: rule.ruleId,
			mergeKey: item.mergeKey,
			at: now,
			basis,
			alreadyJudged: item.verdict !== null,
		});
	});

	let materiallyChanged = items.length !== input.items.length;
	if (!materiallyChanged) {
		for (const item of items) {
			if (before.get(item.id) !== withoutLastObservedAt(item)) {
				materiallyChanged = true;
				break;
			}
		}
	}
	return { items, events, absentTickCountByItemId, materiallyChanged };
}
