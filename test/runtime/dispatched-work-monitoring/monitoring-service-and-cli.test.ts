import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
	queryMonitoringPendingItemForCli,
	queryMonitoringPendingItemsForCli,
	queryMonitoringStatusForCli,
} from "../../../src/commands/dispatched-work-monitoring";
import {
	createDispatchedWorkMonitoringService,
	DISPATCHED_WORK_MONITORING_DISABLED_ENV,
} from "../../../src/dispatched-work-monitoring/monitoring-service";
import {
	createDispatchedWorkMonitoringStore,
	getDispatchedWorkMonitoringDirectory,
} from "../../../src/dispatched-work-monitoring/monitoring-store";
import type { PendingItem } from "../../../src/dispatched-work-monitoring/pending-item";
import { reconcileFindingsIntoPendingItems } from "../../../src/dispatched-work-monitoring/reconcile-findings";
import { buildFinding, createInMemoryMonitoringStore, MINUTE, NOW } from "./monitoring-test-fixtures";

function buildItem(id: string): PendingItem {
	const { items } = reconcileFindingsIntoPendingItems({
		items: [],
		findings: [buildFinding()],
		evaluatedRules: [
			{
				ruleId: "demo_rule",
				originIncidentCode: "demo-incident",
				requiredScopes: [],
				succeeded: true,
				absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
			},
		],
		gaps: [],
		observedAt: NOW,
		instanceId: "instance-demo",
		absentTickCountByItemId: new Map(),
		createItemId: () => id,
	});
	return items[0] as PendingItem;
}

function createService() {
	return createDispatchedWorkMonitoringService({
		listLiveSessionSummaries: () => [],
		getWorkspacePathById: () => null,
		store: createInMemoryMonitoringStore(),
		now: () => NOW,
	});
}

describe("监控服务", () => {
	const previousDisabled = process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV];
	afterEach(() => {
		if (previousDisabled === undefined) {
			delete process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV];
		} else {
			process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV] = previousDisabled;
		}
	});

	it("判定的备注带额度或用量信息：拒收，不进条目也不进事件日志", async () => {
		const { api } = createService();
		await expect(
			api.judgePendingItem({ id: "item-1", verdict: "real", judgedBy: "human", note: "当时 Codex 周余 12%" }),
		).rejects.toThrow("额度");
		// 普通备注能过这一关（这里循环还没接手存储，被后面那一关挡住，报的是另一个原因）。
		await expect(
			api.judgePendingItem({ id: "item-1", verdict: "real", judgedBy: "human", note: "终端里确实停在信任确认上" }),
		).rejects.toThrow("还没接手存储");
	});

	it("被总开关关掉时 status 写明没启用；成绩单里监控自检两条规则的事故代号不写成未知", async () => {
		const service = createService();
		// 测试进程默认把监控关着（不让运行时测试顺带起循环）；这里先打开再关上。
		delete process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV];
		expect((await service.api.getStatus()).enabled).toBe(true);
		process.env[DISPATCHED_WORK_MONITORING_DISABLED_ENV] = "1";
		expect(await service.api.getStatus()).toMatchObject({
			enabled: false,
			lastTickAt: null,
			lastCompletedTickAt: null,
			consecutiveIncompleteTickCount: 0,
		});
		const scorecard = await service.api.getScorecard();
		const selfRules = scorecard.rules.filter((rule) => rule.ruleId.startsWith("monitor_"));
		expect(selfRules.map((rule) => rule.ruleId).sort()).toEqual(["monitor_coverage_gap", "monitor_self"]);
		for (const rule of selfRules) {
			expect(rule.originIncidentCode).toBe("watcher-died-with-its-host-session");
			expect(rule.agedOutWithoutVerdictCount).toBe(0);
		}
		expect(scorecard.rules.every((rule) => rule.originIncidentCode !== "unknown")).toBe(true);
	});
});

describe("运行时不在线时命令行直接读存储", () => {
	const runtimeOffline = async (): Promise<never> => {
		throw new Error("connect ECONNREFUSED");
	};
	afterEach(() => {
		rmSync(getDispatchedWorkMonitoringDirectory(), { recursive: true, force: true });
	});

	it("status、items list、items get 都能回落，并写明读的是存储文件", async () => {
		const store = createDispatchedWorkMonitoringStore();
		await store.writePendingItems([buildItem("item-1")]);
		await store.writeHeartbeat({
			formatVersion: 1,
			runtimeProcessInstanceId: "runtime-old",
			loopStartedAt: NOW - 60 * MINUTE,
			lastTickAt: NOW - 5 * MINUTE,
			tickIntervalMs: MINUTE,
			gracefullyStoppedAt: null,
			unreportedBlindSince: null,
		});

		expect(await queryMonitoringStatusForCli({ queryRuntime: runtimeOffline, now: () => NOW })).toMatchObject({
			querySource: "store_file_fallback",
			runtimeReachable: false,
			heartbeatAgeMs: 5 * MINUTE,
			unresolvedPendingItemCount: 1,
		});
		expect(await queryMonitoringPendingItemsForCli({}, { queryRuntime: runtimeOffline })).toMatchObject({
			querySource: "store_file_fallback",
			totalCount: 1,
		});
		expect(await queryMonitoringPendingItemForCli("item-1", { queryRuntime: runtimeOffline })).toMatchObject({
			querySource: "store_file_fallback",
			item: { id: "item-1" },
		});
		expect(await queryMonitoringPendingItemForCli("no-such-item", { queryRuntime: runtimeOffline })).toMatchObject({
			querySource: "store_file_fallback",
			item: null,
		});
	});
});
