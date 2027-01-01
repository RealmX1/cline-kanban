import { z } from "zod";
import { isNativeChatTransport } from "./agent-session-transport-selection";
import {
	type RuntimeAgentTerminalGeometryForTaskSessionSpawn,
	type RuntimeBoardCard,
	runtimeAgentTerminalGeometryForTaskSessionSpawnSchema,
	runtimeBoardCardSchema,
} from "./api-contract";
import { doesTaskCardAllowEmptyPrompt } from "./task-board-mutations";
import {
	type WebUiUserDecisionClientCharacteristics,
	webUiUserDecisionClientCharacteristicsSchema,
} from "./work-unit-relation-assertion-write-api-contract";
import {
	type ReferenceRelationModelingDraft,
	referenceRelationModelingDraftSchema,
	referenceRelationModelingRevocationSchema,
} from "./work-unit-relation-modeling-api-contract";

// 仅接收新卡可编辑字段；关闭、历史会话和运行时观测不能从创建表单注入。
export interface TaskEditorCreationSubmissionRequest {
	submissionId: string;
	newTaskCard: RuntimeBoardCard;
	referenceRelationDrafts: ReferenceRelationModelingDraft[];
	relationRevocations: z.infer<typeof referenceRelationModelingRevocationSchema>[];
	startAgentAfterCreation: boolean;
	suggestNameAfterCreation?: boolean;
	agentTerminalGeometryForTaskSessionSpawn?: RuntimeAgentTerminalGeometryForTaskSessionSpawn;
	webUiUserDecisionClientCharacteristics: WebUiUserDecisionClientCharacteristics;
}
export const taskEditorCreationSubmissionRequestSchema: z.ZodType<TaskEditorCreationSubmissionRequest> = z.object({
	submissionId: z.string().uuid(),
	newTaskCard: runtimeBoardCardSchema.in
		.pick({
			id: true,
			title: true,
			taskSubtitle: true,
			taskDescription: true,
			backlogTaskStartReadinessConditionsText: true,
			prompt: true,
			startInPlanMode: true,
			taskAgentPermissionMode: true,
			autoReviewEnabled: true,
			autoReviewMode: true,
			images: true,
			agentId: true,
			initialSessionTransport: true,
			ompAgentSessionTransport: true,
			taskConversationMode: true,
			terminalAgentModelOverrideSettings: true,
			codexReasoningEffortOverride: true,
			taskAgentSessionInitialization: true,
			baseRef: true,
			worktreeMode: true,
			createdAt: true,
			updatedAt: true,
		})
		.extend({ id: z.string().regex(/^[a-z0-9]{5}$/), prompt: z.string().trim(), baseRef: z.string().min(1) })
		.superRefine((card, ctx) => {
			if (
				card.initialSessionTransport &&
				(!isNativeChatTransport(card.agentId, card.initialSessionTransport) || card.taskAgentSessionInitialization)
			) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["initialSessionTransport"],
					message: "对话仅支持已适配的全新主会话。",
				});
			}
			if (!card.prompt && !doesTaskCardAllowEmptyPrompt(card)) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["prompt"],
					message: "Task prompt is required.",
				});
			}
		})
		.transform((card) => runtimeBoardCardSchema.parse(card)),
	referenceRelationDrafts: z.array(referenceRelationModelingDraftSchema).max(50),
	relationRevocations: z.array(referenceRelationModelingRevocationSchema).max(50),
	startAgentAfterCreation: z.boolean(),
	suggestNameAfterCreation: z.boolean().optional(),
	agentTerminalGeometryForTaskSessionSpawn: runtimeAgentTerminalGeometryForTaskSessionSpawnSchema.optional(),
	webUiUserDecisionClientCharacteristics: webUiUserDecisionClientCharacteristicsSchema,
});

export {
	type TaskEditorCreationSubmissionStatus,
	taskEditorCreationSubmissionStatusSchema,
} from "./api-contract";
export const taskEditorCreationSubmissionLookupSchema = z.object({ submissionId: z.string().uuid() });
export const taskEditorCreationSubmissionsForTaskRequestSchema = z.object({
	taskId: z.string().min(1),
	taskIncarnationCreatedAtEpochMs: z.number(),
});
export const taskEditorCreationSubmissionRetryRequestSchema = taskEditorCreationSubmissionLookupSchema.extend({
	webUiUserDecisionClientCharacteristics: webUiUserDecisionClientCharacteristicsSchema,
});
