// 收集运行时进程内的诊断留存计数，供本机只读 procedure 交给 `kanban diagnostics retention`。
// 这些计数只活在运行时内存里：写失败、下限被突破、档案写入失败、吞错调用点、stderr 镜像停用原因与限速丢行数。
// 运行时离线时 CLI 读不到它们，报告会如实注明。

import type { RuntimeDiagnosticRetentionProcessCounters } from "../core/api-contract";
import { getKanbanRuntimePort } from "../core/runtime-endpoint";
import { getThisRuntimeProcessInstanceId } from "../state/runtime-process-instance-heartbeat-registry";
import { getTaskIncidentEventRecordingFailureCountForThisProcess } from "../task-incident-event-archive/task-incident-event-recording";
import { getRetainedFileSegmentRetentionFloorBreachCountsForThisProcess } from "./retained-append-only-file-segments";
import {
	getDiagnosticEventJournalWriteFailureCountsForThisProcess,
	getDiagnosticEventJournalWriterProcessStartedAtIso,
} from "./rotating-jsonl-diagnostic-event-journal";
import { getInstalledRuntimeProcessStderrMirror } from "./runtime-process-stderr-mirror";
import { getSuppressedFailureCountsForThisProcess } from "./suppressed-failure-reporter";

export function collectDiagnosticRetentionProcessCounters(): RuntimeDiagnosticRetentionProcessCounters {
	const mirror = getInstalledRuntimeProcessStderrMirror();
	return {
		processId: process.pid,
		processStartedAtIso: getDiagnosticEventJournalWriterProcessStartedAtIso(),
		runtimeProcessInstanceId: getThisRuntimeProcessInstanceId(),
		runtimePort: getKanbanRuntimePort(),
		diagnosticEventJournalWriteFailureCountByChannel: Object.fromEntries(
			getDiagnosticEventJournalWriteFailureCountsForThisProcess(),
		),
		retentionFloorBreachCountByLabel: Object.fromEntries(
			getRetainedFileSegmentRetentionFloorBreachCountsForThisProcess(),
		),
		taskIncidentEventRecordingFailureCount: getTaskIncidentEventRecordingFailureCountForThisProcess(),
		suppressedFailureCountBySite: Object.fromEntries(getSuppressedFailureCountsForThisProcess()),
		stderrMirror: mirror
			? {
					currentSegmentFilePath: mirror.getCurrentSegmentFilePath(),
					disabledReason: mirror.getDisabledReason(),
					droppedLineCount: mirror.getDroppedLineCount(),
				}
			: null,
	};
}
