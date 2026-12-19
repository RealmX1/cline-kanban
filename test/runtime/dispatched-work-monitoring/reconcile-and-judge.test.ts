import { describe, expect, it } from "vitest";
import { judgePendingItem } from "../../../src/dispatched-work-monitoring/judge-pending-item";
import type { PendingItem } from "../../../src/dispatched-work-monitoring/pending-item";
import {
	type EvaluatedRule,
	type ReconcileEvent,
	reconcileFindingsIntoPendingItems,
} from "../../../src/dispatched-work-monitoring/reconcile-findings";
import {
	averageDetectionDelayMs,
	createEmptyScorecard,
	recordCountOnlyMatches,
	recordReconcileEvents,
	recordVerdict,
} from "../../../src/dispatched-work-monitoring/scorecard";
import { buildFinding, MINUTE, NOW } from "./monitoring-test-fixtures";

const RULE: EvaluatedRule = {
	ruleId: "demo_rule",
	originIncidentCode: "demo-incident",
	requiredScopes: ["tasks"],
	succeeded: true,
	absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
};

interface TickState {
	items: PendingItem[];
	absent: Map<string, number>;
	events: ReconcileEvent[];
}

function createTicker() {
	let nextId = 0;
	const state: TickState = { items: [], absent: new Map(), events: [] };
	const tick = (
		at: number,
		findings: ReturnType<typeof buildFinding>[],
		options: {
			rule?: EvaluatedRule;
			gaps?: { scope: "tasks" | "expected_models"; workspaceId: string; reason: string }[];
		} = {},
	) => {
		const result = reconcileFindingsIntoPendingItems({
			items: state.items,
			findings,
			evaluatedRules: [options.rule ?? RULE],
			gaps: options.gaps ?? [],
			observedAt: at,
			instanceId: "instance-demo",
			absentTickCountByItemId: state.absent,
			createItemId: () => `item-${++nextId}`,
		});
		state.items = result.items;
		state.absent = result.absentTickCountByItemId;
		state.events.push(...result.events);
		return result;
	};
	return { state, tick };
}

describe("把发现并进条目", () => {
	it("同一件事持续存在只有一个条目、只报一次；连续两拍不再出现才带着依据关闭", () => {
		const { state, tick } = createTicker();
		const first = tick(NOW, [buildFinding()]);
		expect(first.materiallyChanged).toBe(true);
		const second = tick(NOW + MINUTE, [buildFinding()]);
		expect(second.materiallyChanged).toBe(false);
		expect(state.items).toHaveLength(1);
		expect(state.items[0]).toMatchObject({ status: "open", occurrenceCount: 1, lastObservedAt: NOW + MINUTE });
		expect(state.events.filter((event) => event.type === "reported")).toHaveLength(1);

		tick(NOW + 2 * MINUTE, []);
		expect(state.items[0]?.status).toBe("open");
		tick(NOW + 3 * MINUTE, []);
		expect(state.items[0]).toMatchObject({
			status: "closed",
			closure: { basis: "condition_cleared", judgedBy: "rule_engine", closedAt: NOW + 3 * MINUTE },
		});
	});

	it("又发生一次时更新原条目并累计次数，不新开条目，判定清空重判", () => {
		const { state, tick } = createTicker();
		tick(NOW, [buildFinding()]);
		const judged = judgePendingItem(state.items[0] as PendingItem, {
			verdict: "real",
			judgedBy: "human",
			note: null,
			at: NOW + MINUTE,
		});
		state.items = [judged.item];
		tick(NOW + 2 * MINUTE, [buildFinding({ occurrenceKey: "occurrence-2", earliestSignAt: NOW + MINUTE })]);
		expect(state.items).toHaveLength(1);
		expect(state.items[0]).toMatchObject({
			occurrenceCount: 2,
			lastOccurrenceKey: "occurrence-2",
			detectedAt: NOW + 2 * MINUTE,
			earliestSignAt: NOW + MINUTE,
			verdict: null,
		});
		expect(state.events.filter((event) => event.type === "reported").map((event) => event.recurrence)).toEqual([
			false,
			true,
		]);
	});

	it("规则这一拍没跑成，或它依赖的范围没读到：条目标成未知，不当作问题消失", () => {
		const { state, tick } = createTicker();
		tick(NOW, [buildFinding()]);
		for (let index = 1; index <= 5; index += 1) {
			tick(NOW + index * MINUTE, [], { rule: { ...RULE, succeeded: false } });
		}
		expect(state.items[0]?.status).toBe("open");
		for (let index = 6; index <= 10; index += 1) {
			tick(NOW + index * MINUTE, [], {
				gaps: [{ scope: "tasks", workspaceId: "demo-workspace", reason: "读超时" }],
			});
		}
		expect(state.items[0]?.status).toBe("unknown");
		// 别的项目没读到不影响这张卡。
		tick(NOW + 11 * MINUTE, [buildFinding()], {
			gaps: [{ scope: "tasks", workspaceId: "other-workspace", reason: "读超时" }],
		});
		expect(state.items[0]?.status).toBe("open");
	});

	it("判为误报的同一次发生不再重开；真的又发生一次才重开", () => {
		const { state, tick } = createTicker();
		tick(NOW, [buildFinding()]);
		const judged = judgePendingItem(state.items[0] as PendingItem, {
			verdict: "false_alarm",
			judgedBy: "task_agent",
			note: "这张卡在和人来回讨论，属于正常",
			at: NOW + MINUTE,
		});
		expect(judged.item).toMatchObject({
			status: "closed",
			closure: { basis: "false_alarm", judgedBy: "task_agent" },
		});
		state.items = [judged.item];
		tick(NOW + 2 * MINUTE, [buildFinding()]);
		expect(state.items[0]?.status).toBe("closed");
		tick(NOW + 3 * MINUTE, [buildFinding({ occurrenceKey: "occurrence-2" })]);
		expect(state.items[0]).toMatchObject({ status: "open", occurrenceCount: 2, closure: null, verdict: null });
	});

	it("只报一次的告知：关闭之后同一个归并键不再出条目", () => {
		const { state, tick } = createTicker();
		const once = buildFinding({ reportOnlyOncePerMergeKey: true });
		tick(NOW, [once]);
		tick(NOW + MINUTE, []);
		tick(NOW + 2 * MINUTE, []);
		expect(state.items[0]?.status).toBe("closed");
		tick(NOW + 3 * MINUTE, [{ ...once, occurrenceKey: "occurrence-2" }]);
		expect(state.items).toHaveLength(1);
		expect(state.items[0]?.status).toBe("closed");
	});

	it("一次性事件按静默时长关闭，而不是按拍数", () => {
		const { state, tick } = createTicker();
		const rule: EvaluatedRule = { ...RULE, absenceClosePolicy: { kind: "after_quiet_ms", ms: 60 * MINUTE } };
		tick(NOW, [buildFinding()], { rule });
		for (let index = 1; index <= 30; index += 1) {
			tick(NOW + index * MINUTE, [], { rule });
		}
		expect(state.items[0]?.status).toBe("open");
		tick(NOW + 61 * MINUTE, [], { rule });
		expect(state.items[0]?.status).toBe("closed");
	});
});

describe("评审指出的反例：关闭与重开", () => {
	it("同一次发生被自动关闭后又出现：重开原条目，不算新的一次；成绩单上撤掉上次记的「未判定」", () => {
		const { state, tick } = createTicker();
		const scorecard = createEmptyScorecard(NOW - 60 * MINUTE);
		const codes = new Map([["demo_rule", "demo-incident"]]);
		// 报出 → 两拍没看到而关闭 → 同一次发生又出现，如此反复三轮。
		for (let round = 0; round < 3; round += 1) {
			const at = NOW + round * 10 * MINUTE;
			tick(at, [buildFinding()]);
			tick(at + MINUTE, []);
			tick(at + 2 * MINUTE, []);
		}
		expect(state.items).toHaveLength(1);
		expect(state.items[0]).toMatchObject({ status: "closed", occurrenceCount: 1 });
		expect(state.events.filter((event) => event.type === "reopened")).toHaveLength(2);
		recordReconcileEvents(scorecard, state.events, codes);
		expect(scorecard.rules.demo_rule).toMatchObject({ reportedCount: 1, clearedWithoutVerdictCount: 1 });
	});

	it("再次发生：条目上的最早迹象跟着这一次走，和成绩单算延迟用的是同一个时刻", () => {
		const { state, tick } = createTicker();
		tick(NOW, [buildFinding({ earliestSignAt: NOW - 240 * MINUTE, occurrenceSignAt: NOW - 240 * MINUTE })]);
		tick(NOW + 10 * MINUTE, [
			buildFinding({
				occurrenceKey: "occurrence-2",
				earliestSignAt: NOW - 240 * MINUTE,
				occurrenceSignAt: NOW + 9 * MINUTE,
			}),
		]);
		expect(state.items[0]).toMatchObject({
			occurrenceCount: 2,
			detectedAt: NOW + 10 * MINUTE,
			earliestSignAt: NOW + 9 * MINUTE,
		});
		expect(state.events.filter((event) => event.type === "reported").at(-1)).toMatchObject({
			recurrence: true,
			detectionDelayMs: MINUTE,
		});
	});

	it("发生的标识退回到更早的一次（最新那条解决了，剩下更早的）：不算又发生一次，判定也不清空", () => {
		const { state, tick } = createTicker();
		// 先看到 A（四小时前）和 B（刚才）两条没解决，以 B 为这一次。
		tick(NOW, [
			buildFinding({ occurrenceKey: "B", earliestSignAt: NOW - 240 * MINUTE, occurrenceSignAt: NOW - MINUTE }),
		]);
		// B 解决了，只剩 A：标识变回 A，但 A 不比条目记着的更晚。
		tick(NOW + MINUTE, [
			buildFinding({
				occurrenceKey: "A",
				earliestSignAt: NOW - 240 * MINUTE,
				occurrenceSignAt: NOW - 240 * MINUTE,
			}),
		]);
		expect(state.items[0]).toMatchObject({ occurrenceCount: 1, detectedAt: NOW, lastOccurrenceKey: "B" });
		expect(state.events.filter((event) => event.type === "reported")).toHaveLength(1);
		// 之后真的又来一条 C：算新的一次。
		tick(NOW + 5 * MINUTE, [
			buildFinding({
				occurrenceKey: "C",
				earliestSignAt: NOW - 240 * MINUTE,
				occurrenceSignAt: NOW + 4 * MINUTE,
			}),
		]);
		expect(state.items[0]).toMatchObject({ occurrenceCount: 2, lastOccurrenceKey: "C" });
	});

	it("约定登记在另一个项目里没读到：依赖它的条目按未知处理，不因为缺口不在自己项目就被关掉", () => {
		const { state, tick } = createTicker();
		const rule: EvaluatedRule = { ...RULE, requiredScopes: ["tasks", "expected_models"] };
		tick(NOW, [buildFinding()], { rule });
		const gaps = [{ scope: "expected_models" as const, workspaceId: "creator-workspace", reason: "读不到" }];
		tick(NOW + MINUTE, [], { rule, gaps });
		tick(NOW + 2 * MINUTE, [], { rule, gaps });
		tick(NOW + 3 * MINUTE, [], { rule, gaps });
		expect(state.items[0]).toMatchObject({ status: "unknown", closure: null });
		// 别的范围的缺口仍然只管自己的项目。
		const other = createTicker();
		other.tick(NOW, [buildFinding()]);
		const tasksGapElsewhere = [{ scope: "tasks" as const, workspaceId: "creator-workspace", reason: "读不到" }];
		other.tick(NOW + MINUTE, [], { gaps: tasksGapElsewhere });
		other.tick(NOW + 2 * MINUTE, [], { gaps: tasksGapElsewhere });
		expect(other.state.items[0]?.status).toBe("closed");
	});

	it("依据的记录超出回看窗口而关闭：依据写「过期」，不写「情况消失」，成绩单上单独计数", () => {
		const { state, tick } = createTicker();
		const scorecard = createEmptyScorecard(NOW - 60 * MINUTE);
		tick(NOW, [buildFinding({ agesOutAt: NOW + 90_000 })]);
		tick(NOW + MINUTE, []);
		tick(NOW + 2 * MINUTE, []);
		expect(state.items[0]).toMatchObject({
			status: "closed",
			closure: { basis: "aged_out", judgedBy: "rule_engine" },
		});
		recordReconcileEvents(scorecard, state.events, new Map([["demo_rule", "demo-incident"]]));
		expect(scorecard.rules.demo_rule).toMatchObject({
			clearedWithoutVerdictCount: 0,
			agedOutWithoutVerdictCount: 1,
		});

		// 还没到过期时刻就不再出现的，仍然是「情况消失」。
		const other = createTicker();
		other.tick(NOW, [buildFinding({ agesOutAt: NOW + 60 * MINUTE })]);
		other.tick(NOW + MINUTE, []);
		other.tick(NOW + 2 * MINUTE, []);
		expect(other.state.items[0]?.closure?.basis).toBe("condition_cleared");
	});

	it("同一个归并键下的发现换了对象：条目的对象跟着换，不会证据指向一张卡、对象写着另一张", () => {
		const { state, tick } = createTicker();
		tick(NOW, [buildFinding({ taskId: "card2", conversationSessionId: "card2" })]);
		tick(NOW + MINUTE, [buildFinding({ taskId: "card1", conversationSessionId: "card1" })]);
		expect(state.items).toHaveLength(1);
		expect(state.items[0]?.subject).toMatchObject({ taskId: "card1", conversationSessionId: "card1" });
	});

	it("再次发生时「晚发现多久」从这一次的迹象算起，不从最早那次算", () => {
		const { state, tick } = createTicker();
		tick(NOW, [buildFinding({ earliestSignAt: NOW - 5 * 60 * MINUTE })]);
		tick(NOW + 60 * MINUTE, [
			buildFinding({
				occurrenceKey: "occurrence-2",
				earliestSignAt: NOW - 5 * 60 * MINUTE,
				occurrenceSignAt: NOW + 50 * MINUTE,
			}),
		]);
		const recurrence = state.events.find((event) => event.type === "reported" && event.recurrence);
		expect(recurrence).toMatchObject({ detectionDelayMs: 10 * MINUTE });
	});

	it("误报改判为属实：条目重开，情况还在的话接着盯", () => {
		const { state, tick } = createTicker();
		tick(NOW, [buildFinding()]);
		const falseAlarm = judgePendingItem(state.items[0] as PendingItem, {
			verdict: "false_alarm",
			judgedBy: "human",
			note: null,
			at: NOW + MINUTE,
		});
		const real = judgePendingItem(falseAlarm.item, {
			verdict: "real",
			judgedBy: "human",
			note: null,
			at: NOW + 2 * MINUTE,
		});
		expect(real.item).toMatchObject({ status: "open", closure: null, verdict: { verdict: "real" } });
		state.items = [real.item];
		tick(NOW + 3 * MINUTE, [buildFinding()]);
		expect(state.items[0]).toMatchObject({ status: "open", occurrenceCount: 1 });
	});
});

describe("成绩单", () => {
	it("情况自己消失记为未判定；属实与误报只来自判定，补判和改判都不重复计数", () => {
		const { state, tick } = createTicker();
		const scorecard = createEmptyScorecard(NOW - 60 * MINUTE);
		const codes = new Map([["demo_rule", "demo-incident"]]);
		tick(NOW, [buildFinding({ earliestSignAt: NOW - 12 * MINUTE })]);
		tick(NOW + MINUTE, []);
		tick(NOW + 2 * MINUTE, []);
		recordReconcileEvents(scorecard, state.events, codes);
		expect(scorecard.rules.demo_rule).toMatchObject({
			originIncidentCode: "demo-incident",
			reportedCount: 1,
			confirmedRealCount: 0,
			falseAlarmCount: 0,
			clearedWithoutVerdictCount: 1,
		});
		expect(averageDetectionDelayMs(scorecard.rules.demo_rule as never)).toBe(12 * MINUTE);

		// 自动关闭之后补判为属实：从「未判定」挪到「属实」。
		const real = judgePendingItem(state.items[0] as PendingItem, {
			verdict: "real",
			judgedBy: "human",
			note: null,
			at: NOW + 3 * MINUTE,
		});
		expect(real.event).toMatchObject({
			previousVerdict: null,
			previouslyCountedUnjudgedClosureBasis: "condition_cleared",
		});
		recordVerdict(scorecard, real.event as never, "demo-incident");
		expect(scorecard.rules.demo_rule).toMatchObject({
			confirmedRealCount: 1,
			falseAlarmCount: 0,
			clearedWithoutVerdictCount: 0,
		});

		// 改判为误报：属实减一、误报加一。
		const falseAlarm = judgePendingItem(real.item, {
			verdict: "false_alarm",
			judgedBy: "human",
			note: "看错了",
			at: NOW + 4 * MINUTE,
		});
		recordVerdict(scorecard, falseAlarm.event as never, "demo-incident");
		expect(scorecard.rules.demo_rule).toMatchObject({
			confirmedRealCount: 0,
			falseAlarmCount: 1,
			clearedWithoutVerdictCount: 0,
		});

		// 同样的判定再来一次不产生事件。
		expect(
			judgePendingItem(falseAlarm.item, { verdict: "false_alarm", judgedBy: "human", note: "看错了", at: NOW })
				.event,
		).toBeNull();
	});

	it("判过属实的条目后来情况消失，不再记成未判定", () => {
		const { state, tick } = createTicker();
		const scorecard = createEmptyScorecard(NOW - 60 * MINUTE);
		tick(NOW, [buildFinding()]);
		const real = judgePendingItem(state.items[0] as PendingItem, {
			verdict: "real",
			judgedBy: "patrol",
			note: null,
			at: NOW,
		});
		state.items = [real.item];
		recordVerdict(scorecard, real.event as never, "demo-incident");
		tick(NOW + MINUTE, []);
		tick(NOW + 2 * MINUTE, []);
		recordReconcileEvents(scorecard, state.events, new Map());
		expect(state.items[0]).toMatchObject({ status: "closed", verdict: { verdict: "real" } });
		expect(scorecard.rules.demo_rule).toMatchObject({ confirmedRealCount: 1, clearedWithoutVerdictCount: 0 });
	});

	it("监控启用之前就存在的情况不计入「晚发现多久」", () => {
		const { state, tick } = createTicker();
		const scorecard = createEmptyScorecard(NOW);
		tick(NOW + MINUTE, [buildFinding({ earliestSignAt: NOW - 20 * 60 * MINUTE })]);
		recordReconcileEvents(scorecard, state.events, new Map());
		expect(scorecard.rules.demo_rule).toMatchObject({ reportedCount: 1, detectionDelaySampleCount: 0 });
		expect(averageDetectionDelayMs(scorecard.rules.demo_rule as never)).toBeNull();
	});

	it("只计数的规则：一直在命中的发生不会被后来的两千个别的发生挤掉、再被算成新的一次", () => {
		const scorecard = createEmptyScorecard(NOW);
		const rule = { ruleId: "quiet_rule", originIncidentCode: "demo-incident" };
		const longLived = { occurrenceIdentity: "long-lived|1", createdByTask: false };
		recordCountOnlyMatches(scorecard, rule, [longLived]);
		for (let batch = 0; batch < 5; batch += 1) {
			recordCountOnlyMatches(scorecard, rule, [
				longLived,
				...Array.from({ length: 500 }, (_, index) => ({
					occurrenceIdentity: `other-${batch}-${index}|1`,
					createdByTask: false,
				})),
			]);
		}
		recordCountOnlyMatches(scorecard, rule, [longLived]);
		expect(scorecard.rules.quiet_rule?.countOnly?.distinctOccurrenceCount).toBe(2501);
	});

	it("只计数的规则：记当前命中数与累计的不同发生数，同一次发生跨拍不重复计", () => {
		const scorecard = createEmptyScorecard(NOW);
		const rule = { ruleId: "quiet_rule", originIncidentCode: "demo-incident" };
		recordCountOnlyMatches(scorecard, rule, [
			{ occurrenceIdentity: "a|1", createdByTask: true },
			{ occurrenceIdentity: "b|1", createdByTask: false },
		]);
		recordCountOnlyMatches(scorecard, rule, [
			{ occurrenceIdentity: "a|1", createdByTask: true },
			{ occurrenceIdentity: "c|1", createdByTask: false },
		]);
		recordCountOnlyMatches(scorecard, rule, []);
		expect(scorecard.rules.quiet_rule?.countOnly).toMatchObject({
			currentlyMatchingCount: 0,
			currentlyMatchingCreatedByTaskCount: 0,
			distinctOccurrenceCount: 3,
		});
		expect(scorecard.rules.quiet_rule?.reportedCount).toBe(0);
	});
});
