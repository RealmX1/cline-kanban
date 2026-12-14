import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeKanbanCliTaskCardFieldUpdateRawInput,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskAgentSessionInitializationReuseMode,
	RuntimeTaskCardFieldUpdate,
	RuntimeTaskCardFieldValuePatch,
} from "./api-contract";
import {
	runtimeTaskAgentSessionInitializationReuseModeSchema,
	runtimeTaskAgentSessionInitializationSchema,
} from "./api-contract";
import type { RuntimeUpdateTaskInput } from "./task-board-mutations";

const AGENT_SESSION_INITIALIZATION_MODE_CLI_ALIASES = new Map<string, RuntimeTaskAgentSessionInitializationReuseMode>([
	["resume", "resume_existing_session"],
	["resume_existing_session", "resume_existing_session"],
	["fork", "fork_existing_session"],
	["fork_existing_session", "fork_existing_session"],
]);

export function parseAgentSessionInitializationIdCliOption(
	value: string | undefined,
	options: { allowInherit: boolean },
): string | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		const inheritHint = options.allowInherit ? ', or pass "inherit" to clear' : "";
		throw new Error(
			`--agent-session-initialization-id cannot be empty. Pass a valid session UUID together with --agent-session-initialization-mode${inheritHint}. Nothing was created or updated.`,
		);
	}
	if (options.allowInherit && trimmed === "inherit") {
		return null;
	}
	return trimmed;
}

export function parseAgentSessionInitializationModeCliOption(
	value: string | undefined,
): RuntimeTaskAgentSessionInitializationReuseMode | undefined {
	if (value === undefined) {
		return undefined;
	}
	const trimmed = value.trim();
	const aliased = AGENT_SESSION_INITIALIZATION_MODE_CLI_ALIASES.get(trimmed.toLowerCase());
	if (aliased) {
		return aliased;
	}
	const parsed = runtimeTaskAgentSessionInitializationReuseModeSchema.safeParse(trimmed);
	if (parsed.success) {
		return parsed.data;
	}
	throw new Error(
		`Invalid --agent-session-initialization-mode "${value}". Expected one of: resume_existing_session (resume), fork_existing_session (fork).`,
	);
}

export function formatMissingAgentSessionInitializationModeError(sourceAgentId?: RuntimeAgentId | null): string {
	const cursorNote = sourceAgentId === "cursor" ? " Cursor only supports resume_existing_session (resume)." : "";
	return `Using --agent-session-initialization-id requires explicitly passing --agent-session-initialization-mode (resume_existing_session|fork_existing_session, or CLI aliases resume|fork): use resume_existing_session to bring an external session into Kanban, or fork_existing_session to branch context into a new independent session.${cursorNote} Nothing was created or updated.`;
}

export function buildTaskAgentSessionInitialization(input: {
	agentId: RuntimeAgentId | null | undefined;
	sourceSessionId: string | null | undefined;
	sourceSessionReuseMode: RuntimeTaskAgentSessionInitializationReuseMode | undefined;
	existingTaskAgentId?: RuntimeAgentId;
	existing?: RuntimeTaskAgentSessionInitialization;
}): RuntimeTaskAgentSessionInitialization | null | undefined {
	if (input.sourceSessionId === undefined && input.sourceSessionReuseMode === undefined) {
		if (
			input.agentId !== undefined &&
			input.existing !== undefined &&
			input.agentId !== input.existing.sourceAgentId
		) {
			return null;
		}
		return undefined;
	}
	if (input.sourceSessionId === null) {
		return null;
	}
	if (
		input.sourceSessionId === undefined &&
		input.agentId !== undefined &&
		input.existing !== undefined &&
		input.agentId !== input.existing.sourceAgentId
	) {
		throw new Error(
			"Changing the session reuse mode while switching agents also requires --agent-session-initialization-id.",
		);
	}
	const explicitSourceSessionId = typeof input.sourceSessionId === "string" ? input.sourceSessionId.trim() : undefined;
	const sourceSessionId = explicitSourceSessionId ?? input.existing?.sourceSessionId;
	const sourceAgentId = input.agentId ?? input.existingTaskAgentId ?? input.existing?.sourceAgentId;
	if (
		!sourceSessionId ||
		(sourceAgentId !== "claude" &&
			sourceAgentId !== "codex" &&
			sourceAgentId !== "cursor" &&
			sourceAgentId !== "antigravity")
	) {
		throw new Error(
			"Agent session initialization requires --agent-id claude, codex, cursor, or antigravity and a session UUID.",
		);
	}
	if (explicitSourceSessionId !== undefined && input.sourceSessionReuseMode === undefined) {
		throw new Error(formatMissingAgentSessionInitializationModeError(sourceAgentId));
	}
	const resolvedReuseMode = input.sourceSessionReuseMode ?? input.existing?.sourceSessionReuseMode;
	if (!resolvedReuseMode) {
		throw new Error(formatMissingAgentSessionInitializationModeError(sourceAgentId));
	}
	const retainedExistingSession =
		input.existing !== undefined &&
		input.existing.sourceSessionId === sourceSessionId &&
		input.existing.sourceAgentId === sourceAgentId
			? input.existing
			: undefined;
	return runtimeTaskAgentSessionInitializationSchema.parse({
		sourceAgentId,
		sourceSessionId,
		sourceSessionReuseMode: resolvedReuseMode,
		sourceSessionWorkingDirectoryPath: retainedExistingSession?.sourceSessionWorkingDirectoryPath,
		codexConversationStorageHomeDirectoryPath: retainedExistingSession?.codexConversationStorageHomeDirectoryPath,
	});
}

// `kanban task update` 的原始输入与卡片**现值**合并成 updateTask 的完整输入。
// 必须在读到最新卡片的同一把 board 锁内调用：updateTask 里非三态的字段漏传会被复位，
// 所以未传的字段一律从现值回填。输入组合非法（如切 agent 却不给会话 id）时抛错，不产生任何写入。
export function buildRuntimeUpdateTaskInputFromKanbanCliTaskCardFieldUpdateRawInput(
	currentTaskCard: RuntimeBoardCard,
	rawInput: RuntimeKanbanCliTaskCardFieldUpdateRawInput,
): RuntimeUpdateTaskInput {
	const nextTaskAgentSessionInitialization = buildTaskAgentSessionInitialization({
		agentId: rawInput.agentId,
		sourceSessionId: rawInput.taskAgentSessionInitializationId,
		sourceSessionReuseMode: rawInput.taskAgentSessionInitializationMode,
		existingTaskAgentId: currentTaskCard.agentId,
		existing: currentTaskCard.taskAgentSessionInitialization,
	});
	return {
		title: rawInput.title ?? currentTaskCard.title,
		taskDescription: rawInput.taskDescription,
		backlogTaskStartReadinessConditionsText: rawInput.backlogTaskStartReadinessConditionsText,
		prompt: rawInput.prompt ?? currentTaskCard.prompt,
		baseRef: rawInput.baseRef ?? currentTaskCard.baseRef,
		startInPlanMode: rawInput.startInPlanMode ?? currentTaskCard.startInPlanMode,
		taskAgentPermissionMode: rawInput.taskAgentPermissionMode,
		codexReasoningEffortOverride: rawInput.codexReasoningEffortOverride,
		autoReviewEnabled: rawInput.autoReviewEnabled ?? currentTaskCard.autoReviewEnabled === true,
		autoReviewMode: rawInput.autoReviewMode ?? currentTaskCard.autoReviewMode ?? "commit",
		agentId: rawInput.agentId,
		taskAgentSessionInitialization: nextTaskAgentSessionInitialization,
		parentSessionId: rawInput.parentSessionId,
		worktreeMode: rawInput.worktreeMode,
		prepFilePath: rawInput.prepFilePath,
	};
}

// 三态 patch 与卡片**最新**现值合并成 updateTask 的完整输入（规则见 api-contract 的 runtimeTaskCardFieldValuePatchSchema）。
// updateTask 里 title / prompt / startInPlanMode / autoReview* / baseRef 不是三态字段（漏传即复位），所以这里一律从现值回填；
// 其余字段 updateTask 本身就按「undefined 保留、null 清除」处理，原样下传。
export function buildRuntimeUpdateTaskInputFromThreeStateTaskCardFieldValuePatch(
	currentTaskCard: RuntimeBoardCard,
	patch: RuntimeTaskCardFieldValuePatch,
): RuntimeUpdateTaskInput {
	const patchTouchesTaskAgentSessionInitialization = patch.taskAgentSessionInitialization !== undefined;
	return {
		externalWorkflowRunBinding: patch.externalWorkflowRunBinding,
		// null / 空白 = 不要显式标题，由 updateTask 按 prompt 派生。
		title: patch.title === undefined ? currentTaskCard.title : (patch.title ?? undefined),
		prompt: patch.prompt ?? currentTaskCard.prompt,
		taskDescription: patch.taskDescription,
		backlogTaskStartReadinessConditionsText: patch.backlogTaskStartReadinessConditionsText,
		startInPlanMode: patch.startInPlanMode ?? currentTaskCard.startInPlanMode,
		taskAgentPermissionMode: patch.taskAgentPermissionMode,
		codexReasoningEffortOverride: patch.codexReasoningEffortOverride,
		autoReviewEnabled: patch.autoReviewEnabled ?? currentTaskCard.autoReviewEnabled === true,
		autoReviewMode: patch.autoReviewMode ?? currentTaskCard.autoReviewMode ?? "commit",
		// updateTask 的 images 只有两态（undefined 保留 / 数组覆盖，空数组 = 清空），null 折成空数组。
		images: patch.images === undefined ? undefined : (patch.images ?? []),
		taskCommentEntries: patch.taskCommentEntries,
		agentId: patch.agentId,
		ompAgentSessionTransport: patch.ompAgentSessionTransport,
		taskConversationMode: patch.taskConversationMode,
		terminalAgentModelOverrideSettings: patch.terminalAgentModelOverrideSettings,
		taskAgentSessionInitialization: patch.taskAgentSessionInitialization,
		baseRef: patch.baseRef ?? currentTaskCard.baseRef,
		parentSessionId:
			patch.parentSessionId === undefined && patchTouchesTaskAgentSessionInitialization
				? null
				: patch.parentSessionId,
		worktreeMode: patch.worktreeMode,
		prepFilePath: patch.prepFilePath,
	};
}

// `taskCardAction.updateTaskCardFieldValues` 的单一入口：按输入种类分派。必须在读到最新卡片的同一把 board 锁内调用；
// 输入组合非法时抛普通 Error（调用方转成 BAD_REQUEST），不产生任何写入。
export function resolveRuntimeUpdateTaskInputFromTaskCardFieldUpdateAgainstLatestTaskCard(
	latestTaskCard: RuntimeBoardCard,
	taskCardFieldUpdate: RuntimeTaskCardFieldUpdate,
): RuntimeUpdateTaskInput {
	switch (taskCardFieldUpdate.taskCardFieldUpdateInputKind) {
		case "kanban_cli_task_update_command_raw_arguments":
			return buildRuntimeUpdateTaskInputFromKanbanCliTaskCardFieldUpdateRawInput(
				latestTaskCard,
				taskCardFieldUpdate.kanbanCliTaskCardFieldUpdateRawInput,
			);
		case "three_state_task_card_field_value_patch":
			return buildRuntimeUpdateTaskInputFromThreeStateTaskCardFieldValuePatch(
				latestTaskCard,
				taskCardFieldUpdate.taskCardFieldValuePatch,
			);
	}
}
