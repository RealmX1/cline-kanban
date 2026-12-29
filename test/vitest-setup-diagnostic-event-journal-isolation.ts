import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// 零 src/** 静态导入：本 setupFile 会对全仓 800+ 测试文件逐一执行，静态导入运行时模块（zod / api-contract /
// archive client）会让每个文件白耗 ~460ms–3s 的 setup 开销。所有常量值与 src/** 导出值由单测
// `test/runtime/vitest-setup-isolation-env-constants.test.ts` 强制恒等断言保护；两个默认 SQLite 档案库在
// 同步实例化时主动向 globalThis[DEFAULT_ARCHIVE_CLOSERS_SYMBOL] 登记关闭回调，确保零静态导入且零异步竞态。
export const VITEST_ISOLATION_ENV_VAR_NAMES = {
	diagnosticEventJournalRootDir: "KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR",
	notificationArchiveTestRoot: "KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT",
	interWorkUnitRelationLedgerStorageRoot: "KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
	taskIncidentEventArchiveRoot: "KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT",
	runtimeProcessLogRootDir: "KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR",
	unreadablePersistedStatePreservationRoot: "KANBAN_UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT",
	crossDeviceAutoRefreshDisabled: "KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED",
	dispatchedWorkMonitoringStorageRoot: "KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT",
	dispatchedWorkMonitoringDisabled: "KANBAN_DISPATCHED_WORK_MONITORING_DISABLED",
} as const;

export const DEFAULT_ARCHIVE_CLOSERS_REGISTRY_SYMBOL = Symbol.for("cline-kanban.default-archive-closers");

// 每个文件的 worker 与它启动的源码 CLI、打包 CLI 及其子进程必须争用同一把锁。
// 预加载脚本与锁同寿命，不依赖 HOME 或可能被 fixture 清除的 KANBAN_* 变量。
const lockKey = "cline-kanban.test-kernel-write-lock-directory";
const lockRoot = realpathSync(mkdtempSync(join(tmpdir(), "kanban-test-kernel-locks-")));
const lockPreload = join(lockRoot, "preload.cjs");
writeFileSync(lockPreload, `globalThis[Symbol.for(${JSON.stringify(lockKey)})] = __dirname;\n`, { flag: "wx" });
(globalThis as Record<symbol, string>)[Symbol.for(lockKey)] = lockRoot;
const originalNodeOptions = process.env.NODE_OPTIONS;
process.env.NODE_OPTIONS = `${originalNodeOptions ?? ""} --require ${JSON.stringify(lockPreload)}`.trim();

// 测试进程绝不能往用户真实的 ~/.cline 运行目录写诊断事件。诊断 journal 正是排障时要读的数据，
// 混进测试产生的伪记录（cwd=/repo 之类的假仓库路径）会直接误导事后分析。
// 固定路径而非 mkdtemp：journal 自带轮转与保留上限，复用同一目录不会无限增长，也不会在
// /tmp 下堆出成百上千个空目录。
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.diagnosticEventJournalRootDir] = join(
	tmpdir(),
	"kanban-test-diagnostic-event-journals",
);

// 永久档案不轮转，每个测试文件独占目录，完成后关闭 worker 再清理。
const notificationArchiveTestRoot = mkdtempSync(join(tmpdir(), "kanban-notification-archive-test-process-"));
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.notificationArchiveTestRoot] = notificationArchiveTestRoot;
// 关系账本只追加，被测试写进真实 HOME 后不可逆（dd2db §R3 Y-EVENT-3）。每个测试文件独占存储根。
const interWorkUnitRelationLedgerTestStorageRoot = mkdtempSync(
	join(tmpdir(), "kanban-inter-work-unit-relation-ledger-test-process-"),
);
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.interWorkUnitRelationLedgerStorageRoot] =
	interWorkUnitRelationLedgerTestStorageRoot;
// 任务告警档案与运行时 stderr 镜像同理：每个测试文件独占目录，完成后关闭 worker 再清理。
const taskIncidentEventArchiveTestRoot = mkdtempSync(
	join(tmpdir(), "kanban-task-incident-event-archive-test-process-"),
);
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.taskIncidentEventArchiveRoot] = taskIncidentEventArchiveTestRoot;
const runtimeProcessLogTestRoot = mkdtempSync(join(tmpdir(), "kanban-runtime-process-log-test-process-"));
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.runtimeProcessLogRootDir] = runtimeProcessLogTestRoot;
// 不可读持久文件的另存副本：测试里的损坏文件不能另存进真实 HOME 的运行时数据根。
const unreadablePersistedStatePreservationTestRoot = mkdtempSync(
	join(tmpdir(), "kanban-unreadable-persisted-state-preservation-test-process-"),
);
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.unreadablePersistedStatePreservationRoot] =
	unreadablePersistedStatePreservationTestRoot;
// 跨设备自动拉取会对测试仓库的 origin 做 fetch 并快进本地 base，改变用例预期的 base 提交；测试默认关闭，
// 需要它的用例显式删除这个变量。
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.crossDeviceAutoRefreshDisabled] = "1";
// 派出工作的监控：测试里起的运行时默认不跑监控循环（它会读看板、写自己的条目与心跳）；
// 存储根也单独隔离，直接测试存储或循环的用例不会碰到真实 HOME 下的监控数据。
const dispatchedWorkMonitoringTestStorageRoot = mkdtempSync(
	join(tmpdir(), "kanban-dispatched-work-monitoring-test-process-"),
);
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.dispatchedWorkMonitoringStorageRoot] =
	dispatchedWorkMonitoringTestStorageRoot;
process.env[VITEST_ISOLATION_ENV_VAR_NAMES.dispatchedWorkMonitoringDisabled] = "1";

afterAll(async () => {
	const holder = globalThis as Record<symbol, Set<() => Promise<void>> | undefined>;
	const closers = holder[DEFAULT_ARCHIVE_CLOSERS_REGISTRY_SYMBOL];
	if (closers && closers.size > 0) {
		const pendingClosers = [...closers];
		closers.clear();
		for (const closeArchive of pendingClosers) {
			await closeArchive();
		}
	}
	rmSync(taskIncidentEventArchiveTestRoot, { recursive: true, force: true });
	rmSync(runtimeProcessLogTestRoot, { recursive: true, force: true });
	rmSync(unreadablePersistedStatePreservationTestRoot, { recursive: true, force: true });
	rmSync(notificationArchiveTestRoot, { recursive: true, force: true });
	rmSync(interWorkUnitRelationLedgerTestStorageRoot, { recursive: true, force: true });
	rmSync(dispatchedWorkMonitoringTestStorageRoot, { recursive: true, force: true });
	if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
	else process.env.NODE_OPTIONS = originalNodeOptions;
	rmSync(lockRoot, { recursive: true, force: true });
});
