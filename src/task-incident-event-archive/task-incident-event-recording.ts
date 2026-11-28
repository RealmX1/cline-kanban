// 任务告警与失败事件的统一写入口：补齐记录方身份、限长、脱敏，fire-and-forget 交给档案 worker。
//
// 契约：**永不向调用方抛错、永不返回需要等待的 Promise**。档案写入失败绝不能影响被记录的业务路径；
// 失败计数，第一次（以及之后每 100 次）在 stderr 留一行，由运行时 stderr 镜像落盘。
//
// 脱敏按**字符串叶子**逐个做，不对整段 JSON 跑正则：命令行脱敏规则的值部分会吞掉引号与括号，整段替换既会
// 漏掉 `"X_TOKEN=..."` 这种紧跟引号的值，又会把 JSON 弄坏。限长按 UTF-8 字节计。
//
// eventId 是确定性的：summary 边沿带 `deduplicationKey`（任务、会话、代际、种类、值指纹），同一代同一值
// 不论被观察几次、被几个进程观察，都只入库一次；显式事件按内容 + 时刻哈希，重放同一事件也只入库一次。

import { createHash } from "node:crypto";

import type { RuntimeTaskIncidentEventKind, RuntimeTaskIncidentEventSeverity } from "../core/api-contract";
import { getKanbanRuntimePort } from "../core/runtime-endpoint";
import { redactSecretShapedSubstringsInCommandLineText } from "../diagnostics/process-command-line-text-truncation-and-secret-redaction";
import { getThisRuntimeProcessInstanceId } from "../state/runtime-process-instance-heartbeat-registry";
import {
	getTaskIncidentEventArchive,
	type TaskIncidentEventArchive,
	type TaskIncidentEventToAppend,
} from "./task-incident-event-archive";

export const TASK_INCIDENT_EVENT_MESSAGE_MAX_BYTES = 4 * 1024;
export const TASK_INCIDENT_EVENT_DETAILS_MAX_JSON_BYTES = 32 * 1024;
const TASK_INCIDENT_EVENT_DETAILS_MAX_DEPTH = 8;

export interface TaskIncidentEventDraft {
	occurredAt: number;
	workspaceId: string;
	taskId: string;
	conversationSessionId: string | null;
	runtimeSessionIncarnationId: string | null;
	agentId: string | null;
	source: "summary_edge" | "explicit";
	kind: RuntimeTaskIncidentEventKind;
	severity: RuntimeTaskIncidentEventSeverity;
	code: string | null;
	message: string;
	details?: Record<string, unknown>;
	/**
	 * summary 边沿的去重身份（不含观察时刻）：同一键只入库一次。缺省时按内容 + 发生时刻生成 eventId。
	 */
	deduplicationKey?: string;
}

// 按 UTF-8 字节截断，不切断多字节字符。
export function truncateTextToUtf8ByteLength(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return text;
	return bytes
		.subarray(0, maxBytes)
		.toString("utf8")
		.replace(/\uFFFD+$/u, "");
}

function limitTaskIncidentEventMessage(message: string): string {
	// 先脱敏再截断：截断点落在密钥中间时，先截断会让它的可见半截逃过整段匹配的正则。
	const redacted = redactSecretShapedSubstringsInCommandLineText(message);
	const byteLength = Buffer.byteLength(redacted, "utf8");
	if (byteLength <= TASK_INCIDENT_EVENT_MESSAGE_MAX_BYTES) return redacted;
	return `${truncateTextToUtf8ByteLength(redacted, TASK_INCIDENT_EVENT_MESSAGE_MAX_BYTES)}…[truncated, ${byteLength} bytes total]`;
}

function redactStringLeaves(value: unknown, depth: number): unknown {
	if (typeof value === "string") return redactSecretShapedSubstringsInCommandLineText(value);
	if (value === null || typeof value !== "object") return value;
	if (depth >= TASK_INCIDENT_EVENT_DETAILS_MAX_DEPTH) return "[depth limit]";
	if (Array.isArray(value)) return value.map((item) => redactStringLeaves(item, depth + 1));
	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) result[key] = redactStringLeaves(item, depth + 1);
	return result;
}

function limitTaskIncidentEventDetails(details: Record<string, unknown> | undefined): Record<string, unknown> {
	if (!details) return {};
	let serialized: string;
	try {
		serialized = JSON.stringify(redactStringLeaves(details, 0)) ?? "{}";
	} catch (error) {
		return { detailsSerializationError: error instanceof Error ? error.message : String(error) };
	}
	const byteLength = Buffer.byteLength(serialized, "utf8");
	if (byteLength <= TASK_INCIDENT_EVENT_DETAILS_MAX_JSON_BYTES) {
		return JSON.parse(serialized) as Record<string, unknown>;
	}
	// 预览来自已逐叶脱敏的序列化结果，截断不会让密钥重新露出来。
	return {
		detailsTruncated: true,
		detailsOriginalJsonBytes: byteLength,
		detailsJsonPreview: truncateTextToUtf8ByteLength(serialized, TASK_INCIDENT_EVENT_DETAILS_MAX_JSON_BYTES),
	};
}

function deriveTaskIncidentEventId(draft: TaskIncidentEventDraft, message: string): string {
	const identity =
		draft.deduplicationKey !== undefined
			? [
					"summary_edge_v1",
					draft.workspaceId,
					draft.taskId,
					draft.conversationSessionId ?? "",
					draft.deduplicationKey,
				]
			: [
					"occurrence_v1",
					draft.source,
					draft.workspaceId,
					draft.taskId,
					draft.conversationSessionId ?? "",
					draft.runtimeSessionIncarnationId ?? "",
					draft.kind,
					draft.code ?? "",
					String(draft.occurredAt),
					message,
				];
	return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
}

export function buildTaskIncidentEventToAppend(
	draft: TaskIncidentEventDraft,
	recordedAt: number = Date.now(),
): TaskIncidentEventToAppend {
	const message = limitTaskIncidentEventMessage(draft.message);
	return {
		eventId: deriveTaskIncidentEventId(draft, message),
		occurredAt: draft.occurredAt,
		recordedAt,
		workspaceId: draft.workspaceId,
		taskId: draft.taskId,
		conversationSessionId: draft.conversationSessionId,
		runtimeSessionIncarnationId: draft.runtimeSessionIncarnationId,
		agentId: draft.agentId,
		source: draft.source,
		kind: draft.kind,
		severity: draft.severity,
		code: draft.code,
		message,
		details: limitTaskIncidentEventDetails(draft.details),
		recorderRuntimeProcessInstanceId: getThisRuntimeProcessInstanceId(),
		recorderRuntimePort: getKanbanRuntimePort(),
	};
}

let taskIncidentEventRecordingFailureCount = 0;

export function getTaskIncidentEventRecordingFailureCountForThisProcess(): number {
	return taskIncidentEventRecordingFailureCount;
}

function reportTaskIncidentEventRecordingFailure(error: unknown, eventCount: number): void {
	taskIncidentEventRecordingFailureCount += 1;
	if (taskIncidentEventRecordingFailureCount !== 1 && taskIncidentEventRecordingFailureCount % 100 !== 0) return;
	try {
		process.stderr.write(
			`[warn] [task-incident-event-archive] append_failed eventCount=${eventCount} failureCountThisProcess=${taskIncidentEventRecordingFailureCount} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}\n`,
		);
	} catch {
		// 连 stderr 都写不了时只能放弃。
	}
}

// 返回的 Promise 只供测试等待落盘；调用方不必（也不应）await 它。
export function recordTaskIncidentEvents(
	drafts: readonly TaskIncidentEventDraft[],
	archive: TaskIncidentEventArchive = getTaskIncidentEventArchive(),
): Promise<void> {
	if (drafts.length === 0) return Promise.resolve();
	// 逐条构造：某一条构造失败只丢它自己，不连坐同批的其他事件。
	const events: TaskIncidentEventToAppend[] = [];
	for (const draft of drafts) {
		try {
			events.push(buildTaskIncidentEventToAppend(draft));
		} catch (error) {
			reportTaskIncidentEventRecordingFailure(error, 1);
		}
	}
	if (events.length === 0) return Promise.resolve();
	return archive.append(events).then(
		() => undefined,
		(error: unknown) => reportTaskIncidentEventRecordingFailure(error, events.length),
	);
}
