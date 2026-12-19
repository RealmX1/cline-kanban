import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createDispatchedWorkMonitoringLoop,
	MONITOR_COVERAGE_RULE_ID,
	MONITOR_SELF_RULE_ID,
	type MonitoringLoopDependencies,
} from "../../../src/dispatched-work-monitoring/monitoring-loop";
import type { MonitoringObservation } from "../../../src/dispatched-work-monitoring/observation";
import type { MonitoringRule } from "../../../src/dispatched-work-monitoring/rules";
import { createEmptyScorecard } from "../../../src/dispatched-work-monitoring/scorecard";
import {
	buildFinding,
	buildObservation,
	buildSession,
	buildTask,
	createInMemoryMonitoringStore,
	HOUR,
	type InMemoryMonitoringStore,
	MINUTE,
	NOW,
} from "./monitoring-test-fixtures";

interface Harness {
	store: InMemoryMonitoringStore;
	clock: { now: number };
	warnings: string[];
	loop: ReturnType<typeof createDispatchedWorkMonitoringLoop>;
}

/** 一条受控的规则：flags.active 为真时对 card1 报一条。 */
function createSwitchableRule(flags: { active: boolean; throws?: boolean }): MonitoringRule {
	return {
		id: "first_input_not_accepted",
		originIncidentCode: "demo-incident",
		summary: "演示规则",
		requiredScopes: ["tasks"],
		evaluate(observation) {
			if (flags.throws) {
				throw new Error("规则坏了");
			}
			return flags.active
				? [
						buildFinding({
							ruleId: "first_input_not_accepted",
							earliestSignAt: observation.observedAt - 12 * MINUTE,
						}),
					]
				: [];
		},
	};
}

function createHarness(
	overrides: Partial<MonitoringLoopDependencies> & { store?: InMemoryMonitoringStore; clock?: { now: number } } = {},
): Harness {
	const store = overrides.store ?? createInMemoryMonitoringStore();
	const clock = overrides.clock ?? { now: NOW };
	const warnings: string[] = [];
	let nextId = 0;
	const loop = createDispatchedWorkMonitoringLoop({
		observe: async () => buildObservation({ observedAt: clock.now }),
		store,
		runtimeProcessInstanceId: "runtime-a",
		now: () => clock.now,
		warn: (message) => warnings.push(message),
		createItemId: () => `item-${++nextId}`,
		rules: [],
		...overrides,
	});
	return { store, clock, warnings, loop };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("监控循环", () => {
	it("每拍写心跳；发现的事落盘成条目并记进成绩单与事件日志；消失后带依据关闭", async () => {
		const flags = { active: true };
		const seeded = createInMemoryMonitoringStore();
		// 监控一小时前就启用了：这件事发生在监控在岗期间，晚发现的时长算数。
		seeded.scorecard = createEmptyScorecard(NOW - HOUR);
		const { store, clock, loop } = createHarness({ store: seeded, rules: [createSwitchableRule(flags)] });
		expect(await loop.tickNow()).toBe("completed");
		expect(store.heartbeat).toMatchObject({
			runtimeProcessInstanceId: "runtime-a",
			lastTickAt: NOW,
			gracefullyStoppedAt: null,
			unreportedBlindSince: null,
		});
		expect(store.items).toHaveLength(1);
		expect(store.items[0]).toMatchObject({
			status: "open",
			source: { kind: "rule", ruleId: "first_input_not_accepted", originIncidentCode: "demo-incident" },
			subject: { instanceId: "instance-demo", taskId: "card1" },
			temporaryAction: { state: "none" },
		});
		expect(store.events.map((event) => event.type)).toEqual(["reported"]);

		flags.active = false;
		for (let index = 1; index <= 2; index += 1) {
			clock.now = NOW + index * MINUTE;
			await loop.tickNow();
		}
		expect(store.items[0]).toMatchObject({ status: "closed", closure: { basis: "condition_cleared" } });
		const scorecard = await loop.getScorecard();
		expect(scorecard.rules.first_input_not_accepted).toMatchObject({
			originIncidentCode: "demo-incident",
			reportedCount: 1,
			clearedWithoutVerdictCount: 1,
			detectionDelayTotalMs: 12 * MINUTE,
		});
		expect(scorecard.ticks.completedCount).toBe(3);
		expect(loop.getStatus()).toMatchObject({
			mode: "observe",
			lastTickOutcome: "completed",
			lastObservedTaskCount: 0,
		});
	});

	it("一条规则抛异常不影响别的规则，也不影响循环；它名下的条目不被当成问题消失", async () => {
		const flags = { active: true, throws: false };
		const healthy: MonitoringRule = {
			id: "publication_pending",
			originIncidentCode: "demo-incident-b",
			summary: "另一条演示规则",
			requiredScopes: [],
			evaluate: () => [buildFinding({ ruleId: "publication_pending", mergeKey: "other" })],
		};
		const { store, clock, warnings, loop } = createHarness({ rules: [createSwitchableRule(flags), healthy] });
		await loop.tickNow();
		flags.throws = true;
		for (let index = 1; index <= 4; index += 1) {
			clock.now = NOW + index * MINUTE;
			expect(await loop.tickNow()).toBe("completed");
		}
		expect(store.items.map((item) => item.status)).toEqual(["open", "open"]);
		expect((await loop.getScorecard()).rules.first_input_not_accepted?.evaluationFailureCount).toBe(4);
		expect(warnings.some((message) => message.includes("first_input_not_accepted"))).toBe(true);
	});

	it("观察本身抛异常：这一拍记为失败，循环继续，下一拍照常", async () => {
		let fail = true;
		const { clock, loop } = createHarness({
			observe: async () => {
				if (fail) {
					throw new Error("读不到");
				}
				return buildObservation({ observedAt: clock.now });
			},
		});
		expect(await loop.tickNow()).toBe("failed");
		fail = false;
		clock.now = NOW + MINUTE;
		expect(await loop.tickNow()).toBe("completed");
		expect((await loop.getScorecard()).ticks).toMatchObject({ failedCount: 1, completedCount: 1 });
	});

	it("上一拍还没跑完就到了下一拍：跳过并计数，不并发", async () => {
		let release: (observation: MonitoringObservation) => void = () => {};
		let observeCalls = 0;
		const { loop } = createHarness({
			observe: () => {
				observeCalls += 1;
				return new Promise<MonitoringObservation>((resolve) => {
					release = resolve;
				});
			},
		});
		const first = loop.tickNow();
		await vi.waitFor(() => expect(observeCalls).toBe(1));
		expect(await loop.tickNow()).toBe("skipped_previous_still_running");
		release(buildObservation());
		expect(await first).toBe("completed");
		expect(observeCalls).toBe(1);
		expect((await loop.getScorecard()).ticks.skippedBecausePreviousStillRunningCount).toBe(1);
	});

	it("观察超过时限还不返回：放弃这一拍并计数，仍然写心跳；它结束之前不开新的一拍", async () => {
		vi.useFakeTimers();
		let release: (observation: MonitoringObservation) => void = () => {};
		const { store, loop } = createHarness({
			observationBudgetMs: 50,
			observe: () =>
				new Promise<MonitoringObservation>((resolve) => {
					release = resolve;
				}),
		});
		const tick = loop.tickNow();
		await vi.advanceTimersByTimeAsync(50 + 10_000 + 1);
		expect(await tick).toBe("timed_out");
		expect(store.heartbeat?.lastTickAt).toBe(NOW);
		expect(await loop.tickNow()).toBe("skipped_previous_still_running");
		release(buildObservation());
		await vi.advanceTimersByTimeAsync(1);
		vi.useRealTimers();
		expect((await loop.getScorecard()).ticks.timedOutCount).toBe(1);
	});

	it("只计数的规则不出条目，只在成绩单上记它会报多少", async () => {
		const countOnly: MonitoringRule = {
			id: "stopped_without_status",
			reporting: "count_only",
			originIncidentCode: "demo-incident",
			summary: "只计数的演示规则",
			requiredScopes: ["tasks"],
			evaluate: () => [
				buildFinding({ ruleId: "stopped_without_status", mergeKey: "a", facts: { createdByTask: true } }),
				buildFinding({ ruleId: "stopped_without_status", mergeKey: "b", facts: { createdByTask: false } }),
			],
		};
		const { store, clock, loop } = createHarness({ rules: [countOnly] });
		await loop.tickNow();
		clock.now = NOW + MINUTE;
		await loop.tickNow();
		expect(store.items).toEqual([]);
		expect((await loop.getScorecard()).rules.stopped_without_status?.countOnly).toMatchObject({
			currentlyMatchingCount: 2,
			currentlyMatchingCreatedByTaskCount: 1,
			distinctOccurrenceCount: 2,
		});
	});
});

describe("监控自己被盯着", () => {
	const previousHeartbeat = (overrides: Record<string, unknown> = {}) => ({
		formatVersion: 1 as const,
		runtimeProcessInstanceId: "runtime-old",
		loopStartedAt: NOW - 5 * HOUR,
		lastTickAt: NOW - 2 * HOUR,
		tickIntervalMs: MINUTE,
		gracefullyStoppedAt: null,
		unreportedBlindSince: null,
		...overrides,
	});

	it("进程被强杀两小时后重新起来：报告没看到的时间段，原因写查不到", async () => {
		const store = createInMemoryMonitoringStore();
		store.heartbeat = previousHeartbeat();
		const { loop } = createHarness({ store });
		await loop.tickNow();
		const item = store.items.find(
			(candidate) => candidate.source.kind === "rule" && candidate.source.ruleId === MONITOR_SELF_RULE_ID,
		);
		expect(item).toMatchObject({
			confidence: "unsure",
			earliestSignAt: NOW - 2 * HOUR,
			facts: { variant: "blind_interval", cause: "unexplained", blindFromAt: NOW - 2 * HOUR, blindToAt: NOW },
			source: { originIncidentCode: "watcher-died-with-its-host-session" },
		});
	});

	it("能认出是部署造成的重启：标明原因；多次部署归并成同一个条目并累计次数", async () => {
		const store = createInMemoryMonitoringStore();
		store.heartbeat = previousHeartbeat({ lastTickAt: NOW - 6 * MINUTE });
		const first = createHarness({ store, readLastDeploymentAt: async () => NOW - 4 * MINUTE });
		await first.loop.tickNow();
		await first.loop.stop();
		expect(store.items[0]).toMatchObject({
			confidence: "likely",
			facts: { cause: "deployment_restart" },
			occurrenceCount: 1,
		});

		const laterClock = { now: NOW + 3 * HOUR };
		store.heartbeat = previousHeartbeat({
			runtimeProcessInstanceId: "runtime-a",
			lastTickAt: NOW + 3 * HOUR - 5 * MINUTE,
		});
		const second = createHarness({
			store,
			clock: laterClock,
			runtimeProcessInstanceId: "runtime-b",
			readLastDeploymentAt: async () => NOW + 3 * HOUR - 3 * MINUTE,
		});
		await second.loop.tickNow();
		expect(store.items).toHaveLength(1);
		expect(store.items[0]).toMatchObject({ facts: { cause: "deployment_restart" }, occurrenceCount: 2 });
	});

	it("正常停止后再启动：原因写成运行时被正常停止；短暂重启不报", async () => {
		const store = createInMemoryMonitoringStore();
		store.heartbeat = previousHeartbeat({ gracefullyStoppedAt: NOW - 2 * HOUR });
		await createHarness({ store }).loop.tickNow();
		expect(store.items[0]?.facts).toMatchObject({ cause: "runtime_stopped" });

		const quick = createInMemoryMonitoringStore();
		quick.heartbeat = previousHeartbeat({ lastTickAt: NOW - 90_000, gracefullyStoppedAt: NOW - 80_000 });
		await createHarness({ store: quick }).loop.tickNow();
		expect(quick.items).toEqual([]);
	});

	it("进程没退出但中间停顿了（机器休眠或运行时卡住）：恢复后的第一拍也报告没看到的时间段", async () => {
		const { store, clock, loop } = createHarness();
		await loop.tickNow();
		clock.now = NOW + 3 * HOUR;
		await loop.tickNow();
		expect(store.items[0]).toMatchObject({
			facts: { cause: "process_paused", blindFromAt: NOW, blindToAt: NOW + 3 * HOUR },
		});
	});

	it("循环在转、心跳照常，但一个项目连续十拍没读全：报一条覆盖缺口，写明是未知不是正常", async () => {
		const { store, clock, loop } = createHarness({
			observe: async () =>
				buildObservation({
					observedAt: clock.now,
					gaps: [{ scope: "tasks", workspaceId: "slow-workspace", reason: "这一拍超过时限，只读到一部分卡" }],
				}),
		});
		for (let index = 0; index < 9; index += 1) {
			clock.now = NOW + index * MINUTE;
			await loop.tickNow();
		}
		expect(store.items).toEqual([]);
		clock.now = NOW + 9 * MINUTE;
		await loop.tickNow();
		expect(store.items).toHaveLength(1);
		expect(store.items[0]).toMatchObject({
			subject: { workspaceId: "slow-workspace", taskId: null },
			earliestSignAt: NOW,
			facts: { variant: "coverage_gap", scopes: "tasks" },
		});
		expect((await loop.getScorecard()).ticks.partialObservationCount).toBe(10);
	});

	it("同一份数据上另一个运行时还在跑监控：本进程待命，不读不写；对方停了之后接手", async () => {
		const store = createInMemoryMonitoringStore();
		store.heartbeat = previousHeartbeat({ lastTickAt: NOW - 30_000 });
		let observeCalls = 0;
		let otherLiveness: "live" | "dead" = "live";
		const { clock, loop } = createHarness({
			store,
			readRuntimeProcessLiveness: async () => otherLiveness,
			observe: async () => {
				observeCalls += 1;
				return buildObservation({ observedAt: clock.now });
			},
		});
		expect(await loop.tickNow()).toBe("standing_by_other_runtime_active");
		expect(observeCalls).toBe(0);
		expect(store.heartbeat?.runtimeProcessInstanceId).toBe("runtime-old");
		await expect(
			loop.judgePendingItem("anything", { verdict: "real", judgedBy: "human", note: null }),
		).rejects.toThrow();

		otherLiveness = "dead";
		clock.now = NOW + MINUTE;
		expect(await loop.tickNow()).toBe("completed");
		expect(store.heartbeat?.runtimeProcessInstanceId).toBe("runtime-a");
		expect((await loop.getScorecard()).ticks.completedCount).toBe(1);
	});

	it("正常停止时把内存里的条目、成绩单和「已正常停止」的心跳写下去", async () => {
		const { store, clock, loop } = createHarness();
		await loop.tickNow();
		clock.now = NOW + 20_000;
		await loop.stop();
		expect(store.heartbeat).toMatchObject({ lastTickAt: NOW, gracefullyStoppedAt: NOW + 20_000 });
		expect(store.scorecard?.ticks.completedCount).toBe(1);
	});
});

describe("写盘：一个写者、先写盘后改内存、没看到的时间段不丢", () => {
	const previousHeartbeat = (overrides: Record<string, unknown> = {}) => ({
		formatVersion: 1 as const,
		runtimeProcessInstanceId: "runtime-old",
		loopStartedAt: NOW - 5 * HOUR,
		lastTickAt: NOW - 2 * HOUR,
		tickIntervalMs: MINUTE,
		gracefullyStoppedAt: null,
		unreportedBlindSince: null,
		...overrides,
	});
	const itemsOfRule = (store: InMemoryMonitoringStore, ruleId: string) =>
		store.items.filter((item) => item.source.kind === "rule" && item.source.ruleId === ruleId);

	it("重启后的第一拍观察失败：没看到的时间段照样写成条目", async () => {
		const store = createInMemoryMonitoringStore();
		store.heartbeat = previousHeartbeat();
		const { loop } = createHarness({
			store,
			observe: async () => {
				throw new Error("读不了");
			},
		});
		expect(await loop.tickNow()).toBe("failed");
		expect(itemsOfRule(store, MONITOR_SELF_RULE_ID)).toHaveLength(1);
		expect(store.items[0]?.facts).toMatchObject({ variant: "blind_interval", blindFromAt: NOW - 2 * HOUR });
		expect(store.heartbeat).toMatchObject({ runtimeProcessInstanceId: "runtime-a", unreportedBlindSince: null });
	});

	it("断档的条目没写成：心跳里留着记号，下一拍重报；这期间进程再死，接手的进程接着报", async () => {
		const store = createInMemoryMonitoringStore();
		store.heartbeat = previousHeartbeat();
		const first = createHarness({ store });
		store.failNextWrite = "items";
		expect(await first.loop.tickNow()).toBe("failed");
		expect(store.items).toEqual([]);
		expect(store.heartbeat).toMatchObject({
			runtimeProcessInstanceId: "runtime-a",
			unreportedBlindSince: NOW - 2 * HOUR,
		});

		// 第一个进程没来得及重报就没了；第二个进程看到的心跳很新，但记号还在。
		const second = createHarness({
			store,
			clock: { now: NOW + MINUTE },
			runtimeProcessInstanceId: "runtime-b",
			readRuntimeProcessLiveness: async () => "dead",
		});
		expect(await second.loop.tickNow()).toBe("completed");
		expect(itemsOfRule(store, MONITOR_SELF_RULE_ID)).toHaveLength(1);
		expect(store.items[0]?.facts).toMatchObject({ blindFromAt: NOW - 2 * HOUR, blindToAt: NOW + MINUTE });
		expect(store.heartbeat?.unreportedBlindSince).toBeNull();
	});

	it("正在写的进程发现心跳换了主人：让位，不再写，也不接受判定", async () => {
		const { store, clock, loop } = createHarness({ readRuntimeProcessLiveness: async () => "live" });
		await loop.tickNow();
		const writesBefore = { ...store.writeCounts };
		clock.now = NOW + MINUTE;
		store.heartbeat = previousHeartbeat({ runtimeProcessInstanceId: "runtime-b", lastTickAt: clock.now });
		expect(await loop.tickNow()).toBe("standing_by_other_runtime_active");
		expect(store.writeCounts).toEqual(writesBefore);
		expect(store.heartbeat?.runtimeProcessInstanceId).toBe("runtime-b");
		await expect(
			loop.judgePendingItem("anything", { verdict: "real", judgedBy: "human", note: null }),
		).rejects.toThrow();
		await loop.stop();
		expect(store.writeCounts).toEqual(writesBefore);
	});

	it("观察期间存储被另一个运行时接手：这一拍读完也不落盘", async () => {
		let release: (observation: MonitoringObservation) => void = () => {};
		const { store, clock, loop } = createHarness({
			rules: [createSwitchableRule({ active: true })],
			observe: () =>
				new Promise<MonitoringObservation>((resolve) => {
					release = resolve;
				}),
		});
		const tick = loop.tickNow();
		await vi.waitFor(() => expect(store.heartbeat?.runtimeProcessInstanceId).toBe("runtime-a"));
		store.heartbeat = previousHeartbeat({ runtimeProcessInstanceId: "runtime-b", lastTickAt: clock.now });
		release(buildObservation({ observedAt: clock.now, tasks: [buildTask()] }));
		expect(await tick).toBe("standing_by_other_runtime_active");
		expect(store.items).toEqual([]);
		expect(store.heartbeat?.runtimeProcessInstanceId).toBe("runtime-b");
	});

	it("这一拍写盘失败：内存不变，下一拍从同样的状态重做，不重复计数", async () => {
		const seeded = createInMemoryMonitoringStore();
		seeded.scorecard = createEmptyScorecard(NOW - HOUR);
		const { store, clock, loop } = createHarness({
			store: seeded,
			rules: [createSwitchableRule({ active: true })],
			observe: async () => buildObservation({ observedAt: clock.now, tasks: [buildTask()] }),
		});
		store.failNextWrite = "scorecard";
		expect(await loop.tickNow()).toBe("failed");
		expect(await loop.listPendingItems()).toEqual([]);
		expect(loop.getStatus()).toMatchObject({ lastTickOutcome: "failed", consecutiveIncompleteTickCount: 1 });

		clock.now = NOW + MINUTE;
		expect(await loop.tickNow()).toBe("completed");
		expect(await loop.listPendingItems()).toHaveLength(1);
		expect(store.items).toHaveLength(1);
		const scorecard = await loop.getScorecard();
		expect(scorecard.rules.first_input_not_accepted?.reportedCount).toBe(1);
		expect(scorecard.ticks).toMatchObject({ completedCount: 1, failedCount: 1 });
		expect(loop.getStatus().consecutiveIncompleteTickCount).toBe(0);
	});

	it("判定写盘失败：报错、条目没变，原样重试成功且只计一次", async () => {
		const { store, loop } = createHarness({
			rules: [createSwitchableRule({ active: true })],
			observe: async () => buildObservation({ tasks: [buildTask()] }),
		});
		await loop.tickNow();
		const id = store.items[0]?.id ?? "";
		store.failNextWrite = "items";
		const verdict = { verdict: "false_alarm" as const, judgedBy: "human" as const, note: null };
		await expect(loop.judgePendingItem(id, verdict)).rejects.toThrow("自造的写盘失败");
		expect((await loop.listPendingItems())[0]).toMatchObject({ status: "open", verdict: null });
		expect(await loop.judgePendingItem(id, verdict)).toMatchObject({ status: "closed" });
		expect(store.items[0]).toMatchObject({ status: "closed", verdict: { verdict: "false_alarm" } });
		expect(store.scorecard?.rules.first_input_not_accepted?.falseAlarmCount).toBe(1);
	});

	it("连续十拍没读完：报一条「所有项目都是未知」，不报成机器休眠；读完两拍后关闭", async () => {
		let healthy = false;
		const { store, clock, loop } = createHarness({
			observe: async () => {
				if (!healthy) {
					throw new Error("读不了");
				}
				return buildObservation({ observedAt: clock.now });
			},
		});
		for (let index = 0; index < 9; index += 1) {
			clock.now = NOW + index * MINUTE;
			await loop.tickNow();
		}
		expect(store.items).toEqual([]);
		clock.now = NOW + 9 * MINUTE;
		await loop.tickNow();
		expect(itemsOfRule(store, MONITOR_SELF_RULE_ID)).toEqual([]);
		expect(itemsOfRule(store, MONITOR_COVERAGE_RULE_ID)).toHaveLength(1);
		expect(store.items[0]).toMatchObject({
			status: "open",
			earliestSignAt: NOW,
			subject: { workspaceId: null },
			facts: { variant: "loop_not_completing", consecutiveIncompleteTicks: 10, lastOutcome: "failed" },
		});
		expect(loop.getStatus()).toMatchObject({ lastCompletedTickAt: null, consecutiveIncompleteTickCount: 10 });
		expect(store.scorecard?.ticks.failedCount).toBe(10);

		healthy = true;
		clock.now = NOW + 10 * MINUTE;
		await loop.tickNow();
		expect(store.items[0]?.status).toBe("open");
		clock.now = NOW + 11 * MINUTE;
		await loop.tickNow();
		expect(store.items[0]).toMatchObject({ status: "closed", closure: { basis: "condition_cleared" } });
		expect(loop.getStatus()).toMatchObject({ lastCompletedTickAt: NOW + 11 * MINUTE });
	});

	it("写盘连着失败十拍以上再恢复：这段时间补报一条，不会不留痕迹", async () => {
		const { store, clock, loop } = createHarness({
			rules: [createSwitchableRule({ active: true })],
			observe: async () => buildObservation({ observedAt: clock.now, tasks: [buildTask()] }),
		});
		store.itemsWriteBroken = true;
		for (let index = 0; index < 12; index += 1) {
			clock.now = NOW + index * MINUTE;
			expect(await loop.tickNow()).toBe("failed");
		}
		expect(store.items).toEqual([]);
		expect(loop.getStatus().consecutiveIncompleteTickCount).toBe(12);

		store.itemsWriteBroken = false;
		clock.now = NOW + 12 * MINUTE;
		expect(await loop.tickNow()).toBe("completed");
		expect(itemsOfRule(store, MONITOR_COVERAGE_RULE_ID)).toHaveLength(1);
		expect(itemsOfRule(store, MONITOR_COVERAGE_RULE_ID)[0]).toMatchObject({
			status: "open",
			earliestSignAt: NOW,
			facts: { variant: "loop_not_completing", consecutiveIncompleteTicks: 12 },
		});
		// 之后正常：不重复补报，两拍后关闭。
		clock.now = NOW + 13 * MINUTE;
		await loop.tickNow();
		clock.now = NOW + 14 * MINUTE;
		await loop.tickNow();
		expect(itemsOfRule(store, MONITOR_COVERAGE_RULE_ID)).toHaveLength(1);
		expect(itemsOfRule(store, MONITOR_COVERAGE_RULE_ID)[0]).toMatchObject({
			status: "closed",
			occurrenceCount: 1,
		});
	});

	it("一个项目的覆盖缺口：恢复读全两拍后关闭；中间有一拍没读完时不当成恢复", async () => {
		let mode: "gap" | "broken" | "clean" = "gap";
		const { store, clock, loop } = createHarness({
			observe: async () => {
				if (mode === "broken") {
					throw new Error("读不了");
				}
				return buildObservation({
					observedAt: clock.now,
					gaps: mode === "gap" ? [{ scope: "tasks", workspaceId: "slow-workspace", reason: "没读全" }] : [],
				});
			},
		});
		for (let index = 0; index < 10; index += 1) {
			clock.now = NOW + index * MINUTE;
			await loop.tickNow();
		}
		expect(store.items[0]).toMatchObject({ status: "open", facts: { variant: "coverage_gap" } });
		mode = "broken";
		for (let index = 10; index < 13; index += 1) {
			clock.now = NOW + index * MINUTE;
			await loop.tickNow();
		}
		expect(store.items[0]?.status).toBe("open");
		mode = "clean";
		for (let index = 13; index < 15; index += 1) {
			clock.now = NOW + index * MINUTE;
			await loop.tickNow();
		}
		expect(store.items[0]?.status).toBe("closed");
	});

	it("存储文件坏过：报一条，写明原件留存在哪", async () => {
		const { store, loop } = createHarness();
		store.unreadableFileNotices = [{ file: "pending-items.json", preservedAs: "pending-items.json.unreadable-1" }];
		await loop.tickNow();
		expect(itemsOfRule(store, MONITOR_SELF_RULE_ID)).toHaveLength(1);
		expect(store.items[0]).toMatchObject({
			confidence: "certain",
			facts: { variant: "unreadable_store_file", preservedAs: "pending-items.json.unreadable-1" },
		});
	});

	it("停止不等在途的观察；它回来之后不再写盘，「已正常停止」的记号不被盖掉", async () => {
		let release: (observation: MonitoringObservation) => void = () => {};
		let observeCalls = 0;
		const { store, clock, loop } = createHarness({
			rules: [createSwitchableRule({ active: true })],
			observe: () => {
				observeCalls += 1;
				if (observeCalls === 1) {
					return Promise.resolve(buildObservation({ observedAt: clock.now }));
				}
				return new Promise<MonitoringObservation>((resolve) => {
					release = resolve;
				});
			},
		});
		await loop.tickNow();
		clock.now = NOW + MINUTE;
		const inFlight = loop.tickNow();
		await vi.waitFor(() => expect(observeCalls).toBe(2));
		await loop.stop();
		expect(store.heartbeat).toMatchObject({ gracefullyStoppedAt: NOW + MINUTE });
		const writesAfterStop = { ...store.writeCounts };
		release(buildObservation({ observedAt: clock.now, tasks: [buildTask()] }));
		await inFlight;
		expect(store.writeCounts).toEqual(writesAfterStop);
		// 第一拍报的那条还在，停止之后回来的那一拍没有再碰它。
		expect(store.items).toHaveLength(1);
		expect(store.items[0]?.lastObservedAt).toBe(NOW);
	});
});

describe("给条目判真假", () => {
	it("判为误报：条目关闭、立即落盘、成绩单误报加一、事件日志留痕；观察进行中下的判定不被这一拍覆盖", async () => {
		const flags = { active: true };
		let release: (observation: MonitoringObservation) => void = () => {};
		let blockNextObservation = false;
		const clock = { now: NOW };
		const { store, loop } = createHarness({
			clock,
			rules: [createSwitchableRule(flags)],
			observe: () => {
				if (!blockNextObservation) {
					return Promise.resolve(buildObservation({ observedAt: clock.now }));
				}
				return new Promise<MonitoringObservation>((resolve) => {
					release = resolve;
				});
			},
		});
		await loop.tickNow();
		const itemId = store.items[0]?.id as string;

		blockNextObservation = true;
		clock.now = NOW + MINUTE;
		const tick = loop.tickNow();
		const judged = await loop.judgePendingItem(itemId, {
			verdict: "false_alarm",
			judgedBy: "task_agent",
			note: "正常讨论",
		});
		expect(judged).toMatchObject({ status: "closed", verdict: { verdict: "false_alarm", judgedBy: "task_agent" } });
		release(buildObservation({ observedAt: clock.now }));
		await tick;

		expect(store.items[0]).toMatchObject({ status: "closed", closure: { basis: "false_alarm" } });
		expect(store.events.map((event) => event.type)).toEqual(["reported", "judged"]);
		expect((await loop.getScorecard()).rules.first_input_not_accepted).toMatchObject({
			falseAlarmCount: 1,
			reportedCount: 1,
		});
		expect(
			await loop.judgePendingItem("no-such-item", { verdict: "real", judgedBy: "human", note: null }),
		).toBeNull();
	});
});

describe("正常的卡连续一天没有条目", () => {
	it("用真实规则跑一天（每分钟一拍）：一张正常干活、交棒、提问、等后台执行的卡不出任何条目", async () => {
		const clock = { now: NOW };
		const phases = [
			() =>
				buildSession({
					turnOwner: "agent",
					userTurnKind: null,
					lastEffectiveActivityAt: clock.now - MINUTE,
					lastHandoffAt: clock.now - 40 * MINUTE,
				}),
			() =>
				buildSession({
					lastHandoffAt: clock.now - 5 * MINUTE,
					summaryUpdatedAt: clock.now - 5 * MINUTE,
					lastEffectiveActivityAt: clock.now - 6 * MINUTE,
					progressEntries: [{ outcome: "completed", recordedAt: clock.now - 6 * MINUTE }],
				}),
			() => buildSession({ userTurnKind: "question", lastHandoffAt: clock.now - 50 * MINUTE }),
			() =>
				buildSession({
					turnOwner: "agent",
					userTurnKind: null,
					lastEffectiveActivityAt: clock.now - 45 * MINUTE,
					parkedOnExecutionIds: ["execution-running"],
				}),
		];
		const store = createInMemoryMonitoringStore();
		let tickIndex = 0;
		const loop = createDispatchedWorkMonitoringLoop({
			observe: async () => {
				const session = (
					phases[Math.floor(tickIndex / 60) % phases.length] as () => ReturnType<typeof buildSession>
				)();
				return buildObservation({
					observedAt: clock.now,
					tasks: [buildTask({ session: { ...session, startedAt: NOW - 3 * HOUR } })],
					executions: [
						{
							workspaceId: "demo-workspace",
							taskId: "card1",
							executionId: "execution-running",
							finished: false,
							finishedAt: null,
							resultDelivery: "not_attempted",
							parkOwned: true,
						},
					],
				});
			},
			store,
			runtimeProcessInstanceId: "runtime-a",
			now: () => clock.now,
		});
		for (tickIndex = 0; tickIndex < 24 * 60; tickIndex += 1) {
			clock.now = NOW + tickIndex * MINUTE;
			expect(await loop.tickNow()).toBe("completed");
		}
		await loop.stop();
		expect(store.items).toEqual([]);
		expect(store.events).toEqual([]);
		const scorecard = await loop.getScorecard();
		expect(scorecard.ticks).toMatchObject({ completedCount: 24 * 60, failedCount: 0, timedOutCount: 0 });
		expect(
			Object.values(scorecard.rules).every((score) => score.reportedCount === 0 && score.falseAlarmCount === 0),
		).toBe(true);
	});
});
