import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME } from "../../src/cross-device-sync/config";
import { DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR } from "../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { RUNTIME_PROCESS_LOG_ROOT_DIR_ENV_VAR } from "../../src/diagnostics/runtime-process-stderr-mirror";
import { DISPATCHED_WORK_MONITORING_DISABLED_ENV } from "../../src/dispatched-work-monitoring/monitoring-service";
import { DISPATCHED_WORK_MONITORING_STORAGE_ROOT_ENV } from "../../src/dispatched-work-monitoring/monitoring-store";
import { INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT_ENVIRONMENT_VARIABLE_NAME } from "../../src/inter-work-unit-relation-ledger/inter-work-unit-relation-ledger-database-worker-client";
import {
	closeDefaultNotificationLifecycleArchive,
	getNotificationLifecycleArchive,
} from "../../src/notifications/notification-lifecycle-archive";
import { UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR } from "../../src/state/unreadable-persisted-json-file-preservation";
import {
	closeDefaultTaskIncidentEventArchive,
	getTaskIncidentEventArchive,
	TASK_INCIDENT_EVENT_ARCHIVE_ROOT_ENV_VAR,
} from "../../src/task-incident-event-archive/task-incident-event-archive";
import {
	DEFAULT_ARCHIVE_CLOSERS_REGISTRY_SYMBOL,
	VITEST_ISOLATION_ENV_VAR_NAMES,
} from "../vitest-setup-diagnostic-event-journal-isolation";

describe("vitest-setup-diagnostic-event-journal-isolation", () => {
	const createdTempDirs: string[] = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		await closeDefaultTaskIncidentEventArchive();
		await closeDefaultNotificationLifecycleArchive();
		while (createdTempDirs.length > 0) {
			const dir = createdTempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("setupFile 零 src/** 静态导入、零动态 import，且全部隔离环境变量名与源码导出严格一致", () => {
		const setupSource = readFileSync(
			resolve(process.cwd(), "test/vitest-setup-diagnostic-event-journal-isolation.ts"),
			"utf8",
		);
		expect(setupSource).not.toMatch(/from\s+["']\.\.\/src\//u);
		expect(setupSource).not.toMatch(/\bimport\s*\(/u);

		expect(VITEST_ISOLATION_ENV_VAR_NAMES.diagnosticEventJournalRootDir).toBe(
			DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR,
		);
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.notificationArchiveTestRoot).toBe("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT");
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.crossDeviceAutoRefreshDisabled).toBe(
			CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME,
		);
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.interWorkUnitRelationLedgerStorageRoot).toBe(
			INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT_ENVIRONMENT_VARIABLE_NAME,
		);
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.taskIncidentEventArchiveRoot).toBe(
			TASK_INCIDENT_EVENT_ARCHIVE_ROOT_ENV_VAR,
		);
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.runtimeProcessLogRootDir).toBe(RUNTIME_PROCESS_LOG_ROOT_DIR_ENV_VAR);
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.dispatchedWorkMonitoringStorageRoot).toBe(
			DISPATCHED_WORK_MONITORING_STORAGE_ROOT_ENV,
		);
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.dispatchedWorkMonitoringDisabled).toBe(
			DISPATCHED_WORK_MONITORING_DISABLED_ENV,
		);
		expect(VITEST_ISOLATION_ENV_VAR_NAMES.unreadablePersistedStatePreservationRoot).toBe(
			UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR,
		);
	});

	it("默认档案在同步创建瞬间即注册 closer（即使异步写未落盘或经 vi.stubEnv 覆写目录）", async () => {
		const holder = globalThis as Record<symbol, Set<() => Promise<void>> | undefined>;
		holder[DEFAULT_ARCHIVE_CLOSERS_REGISTRY_SYMBOL]?.clear();

		// 1. 覆写目录后仅同步获取实例、并发起未 await 的写入：closer 必须已同步登记且可无错关停
		const stubbedIncidentRoot = mkdtempSync(join(tmpdir(), "kanban-incident-stub-"));
		const stubbedNotificationRoot = mkdtempSync(join(tmpdir(), "kanban-notif-stub-"));
		createdTempDirs.push(stubbedIncidentRoot, stubbedNotificationRoot);
		vi.stubEnv(TASK_INCIDENT_EVENT_ARCHIVE_ROOT_ENV_VAR, stubbedIncidentRoot);
		vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", stubbedNotificationRoot);

		const incidentArchive = getTaskIncidentEventArchive();
		const notificationArchive = getNotificationLifecycleArchive();
		const closers = holder[DEFAULT_ARCHIVE_CLOSERS_REGISTRY_SYMBOL];
		expect(closers).toBeDefined();
		expect(closers?.has(closeDefaultTaskIncidentEventArchive)).toBe(true);
		expect(closers?.has(closeDefaultNotificationLifecycleArchive)).toBe(true);

		// 触发异步 worker 启动后立即关闭，验证不会在数据库未落盘前漏关
		const pendingAppend = incidentArchive.list({ limit: 1 }).catch(() => null);
		const pendingNotif = notificationArchive.pendingCandidates(0).catch(() => null);
		for (const closer of [...(closers ?? [])]) {
			await closer();
		}
		await Promise.allSettled([pendingAppend, pendingNotif]);
	});
});
