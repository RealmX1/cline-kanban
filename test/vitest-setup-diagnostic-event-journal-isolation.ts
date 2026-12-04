import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR } from "../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { RUNTIME_PROCESS_LOG_ROOT_DIR_ENV_VAR } from "../src/diagnostics/runtime-process-stderr-mirror";
import { INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT_ENVIRONMENT_VARIABLE_NAME } from "../src/inter-work-unit-relation-ledger/inter-work-unit-relation-ledger-database-worker-client";
import { closeDefaultNotificationLifecycleArchive } from "../src/notifications/notification-lifecycle-archive";
import { UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR } from "../src/state/unreadable-persisted-json-file-preservation";
import {
	closeDefaultTaskIncidentEventArchive,
	TASK_INCIDENT_EVENT_ARCHIVE_ROOT_ENV_VAR,
} from "../src/task-incident-event-archive/task-incident-event-archive";

// 测试进程绝不能往用户真实的 ~/.cline 运行目录写诊断事件。诊断 journal 正是排障时要读的数据，
// 混进测试产生的伪记录（cwd=/repo 之类的假仓库路径）会直接误导事后分析。
// 固定路径而非 mkdtemp：journal 自带轮转与保留上限，复用同一目录不会无限增长，也不会在
// /tmp 下堆出成百上千个空目录。
process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR] = join(tmpdir(), "kanban-test-diagnostic-event-journals");

// 永久档案不轮转，每个测试文件独占目录，完成后关闭 worker 再清理。
const notificationArchiveTestRoot = mkdtempSync(join(tmpdir(), "kanban-notification-archive-test-process-"));
process.env.KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT = notificationArchiveTestRoot;
// 关系账本只追加，被测试写进真实 HOME 后不可逆（dd2db §R3 Y-EVENT-3）。每个测试文件独占存储根。
const interWorkUnitRelationLedgerTestStorageRoot = mkdtempSync(
	join(tmpdir(), "kanban-inter-work-unit-relation-ledger-test-process-"),
);
process.env[INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT_ENVIRONMENT_VARIABLE_NAME] =
	interWorkUnitRelationLedgerTestStorageRoot;
// 任务告警档案与运行时 stderr 镜像同理：每个测试文件独占目录，完成后关闭 worker 再清理。
const taskIncidentEventArchiveTestRoot = mkdtempSync(
	join(tmpdir(), "kanban-task-incident-event-archive-test-process-"),
);
process.env[TASK_INCIDENT_EVENT_ARCHIVE_ROOT_ENV_VAR] = taskIncidentEventArchiveTestRoot;
const runtimeProcessLogTestRoot = mkdtempSync(join(tmpdir(), "kanban-runtime-process-log-test-process-"));
process.env[RUNTIME_PROCESS_LOG_ROOT_DIR_ENV_VAR] = runtimeProcessLogTestRoot;
// 不可读持久文件的另存副本：测试里的损坏文件不能另存进真实 HOME 的运行时数据根。
const unreadablePersistedStatePreservationTestRoot = mkdtempSync(
	join(tmpdir(), "kanban-unreadable-persisted-state-preservation-test-process-"),
);
process.env[UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR] = unreadablePersistedStatePreservationTestRoot;
afterAll(async () => {
	await closeDefaultTaskIncidentEventArchive();
	rmSync(taskIncidentEventArchiveTestRoot, { recursive: true, force: true });
	rmSync(runtimeProcessLogTestRoot, { recursive: true, force: true });
	rmSync(unreadablePersistedStatePreservationTestRoot, { recursive: true, force: true });
	await closeDefaultNotificationLifecycleArchive();
	rmSync(notificationArchiveTestRoot, { recursive: true, force: true });
	rmSync(interWorkUnitRelationLedgerTestStorageRoot, { recursive: true, force: true });
});
