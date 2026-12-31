import {
	type TaskEditorCreationSubmissionStatus,
	taskEditorCreationSubmissionRequestSchema,
} from "@runtime-task-editor-creation-submission-contract";
import { z } from "zod";
import {
	readTaskEditorCreationSubmissionStatus,
	submitTaskEditorCreation,
} from "@/runtime/task-editor-creation-submission-query";

// 单张卡可能经归属分析改投其他项目。剩余批量继续使用原项目和用户选择，null 表示按目标目录自动探测。
// 沿用已发版的存储键，旧草稿未记录 Agent 时固定为 Codex。
export const codexBatchSettingsSchema = z.object({
	agentId: z.enum(["claude", "antigravity"]).optional(),
	workspaceId: z.string(),
	baseRef: z.string(),
	nativeChatPreference: z.boolean().nullable(),
});

const pendingSubmissionSchema = z.object({
	workspaceId: z.string(),
	request: taskEditorCreationSubmissionRequestSchema,
	editorInputSnapshot: z.string(),
	editorDraftWasExplicitlyDiscarded: z.boolean().optional(),
	openTaskAfterPersistence: z.boolean(),
	keepEditorOpenAfterPersistence: z.boolean().default(false),
	batchPromptsAfterCurrentCard: z.array(z.string()).nullable().default(null),
	codexBatchSettings: codexBatchSettingsSchema.optional(),
	keepEditorOpenAfterBatchCompletion: z.boolean().default(false),
});
export type PendingTaskEditorCreationSubmission = z.infer<typeof pendingSubmissionSchema>;

export interface ConfirmTaskEditorCreationCardPersistenceOptions {
	onStatusUpdate?: (status: TaskEditorCreationSubmissionStatus) => void;
	onCardPersisted?: (status: TaskEditorCreationSubmissionStatus) => void;
	waitForRelationsCompletion?: boolean;
}

const POST_PERSISTENCE_RELATIONS_STALLED_PHASES = new Set<TaskEditorCreationSubmissionStatus["phase"]>([
	"identity_conflict",
	"stopped",
	"waiting_for_dependency",
	"waiting_for_authorization",
	"waiting_for_evidence",
]);

export function taskEditorPendingCreationStorageKey(sourceWorkspaceId: string, sessionId = "") {
	const ownerId = sessionStorage.getItem("reference-relation-modeling-browser-tab-identity") ?? "default";
	return `task-editor-pending-creation-submission:${sourceWorkspaceId}:${ownerId}${sessionId ? `:${sessionId}` : ""}`;
}
export function readPendingTaskEditorCreationSubmission(key: string) {
	const text = localStorage.getItem(key);
	return text ? pendingSubmissionSchema.parse(JSON.parse(text)) : null;
}
export function savePendingTaskEditorCreationSubmission(key: string, pending: PendingTaskEditorCreationSubmission) {
	localStorage.setItem(key, JSON.stringify(pending));
}
export function clearConfirmedPendingTaskEditorCreationSubmission(key: string, submissionId: string) {
	if (readPendingTaskEditorCreationSubmission(key)?.request.submissionId === submissionId)
		localStorage.removeItem(key);
}
export async function confirmTaskEditorCreationCardPersistence(
	pending: PendingTaskEditorCreationSubmission,
	options?: ConfirmTaskEditorCreationCardPersistenceOptions,
): Promise<TaskEditorCreationSubmissionStatus> {
	const defaultFailureMessage = "尚未确认任务保存，原输入与提交身份已保留。";
	let lastFailure = defaultFailureMessage;
	let cardPersistedReported = false;
	const persistedCardStatusRef: { current: TaskEditorCreationSubmissionStatus | null } = { current: null };
	const reportStatus = (status: TaskEditorCreationSubmissionStatus) => {
		options?.onStatusUpdate?.(status);
		if (status.cardPersisted) {
			persistedCardStatusRef.current = status;
			if (!cardPersistedReported) {
				cardPersistedReported = true;
				options?.onCardPersisted?.(status);
			}
		}
	};
	// 先查原请求；请求未受理时才重投冻结输入，同一 ID 在服务端幂等处理。卡片一旦落盘则绝不再重投创建。
	for (let requestAttempt = 0; requestAttempt < 3; requestAttempt++) {
		try {
			let status = await readTaskEditorCreationSubmissionStatus(pending.workspaceId, pending.request.submissionId);
			if (!status && !cardPersistedReported) {
				status = await submitTaskEditorCreation(pending.workspaceId, pending.request);
			}
			for (let poll = 0; poll < 40; poll++) {
				if (status) {
					reportStatus(status);
					if (status.cardPersisted) {
						if (!options?.waitForRelationsCompletion || status.relationsCompleted) {
							return status;
						}
						if (POST_PERSISTENCE_RELATIONS_STALLED_PHASES.has(status.phase)) {
							return status;
						}
					} else {
						if (status.phase === "identity_conflict" || status.phase === "stopped") {
							throw new Error(status.lastError ?? "提交已停止。");
						}
						if (status.phase === "waiting_for_dependency") {
							throw new Error(status.lastError ?? lastFailure);
						}
					}
				}
				await new Promise((resolve) => setTimeout(resolve, 250));
				status = await readTaskEditorCreationSubmissionStatus(pending.workspaceId, pending.request.submissionId);
			}
		} catch (error) {
			lastFailure = error instanceof Error ? error.message : String(error);
		}
	}
	const persistedCardStatus = persistedCardStatusRef.current;
	if (persistedCardStatus !== null) {
		return {
			...persistedCardStatus,
			lastError:
				persistedCardStatus.lastError ??
				(lastFailure !== defaultFailureMessage ? lastFailure : "等待关联关系落盘超时，后台将继续处理。"),
		};
	}
	throw new Error(`尚未确认保存，已保留原请求供核验：${lastFailure}`);
}
