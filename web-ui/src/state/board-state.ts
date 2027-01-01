import { isKanbanCursorAgentModelId } from "@runtime-agent-catalog";
import { createShortTaskId } from "@runtime-task-id";
import * as runtimeTaskState from "@runtime-task-state";
import { createInitialBoardData } from "@/data/board-data";
import type {
	RuntimeAgentId,
	RuntimeAgentSessionTransport,
	RuntimeBoardCard,
	RuntimeClineReasoningEffort,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskClineSettings,
	RuntimeTaskConversationMode,
	RuntimeTaskTerminalAgentModelOverrideSettings,
	RuntimeTaskWorktreeMode,
} from "@/runtime/types";
import type {
	BoardCard,
	BoardColumn,
	BoardColumnId,
	BoardData,
	CardSelection,
	TaskCommentEntry,
	TaskImage,
} from "@/types";
import {
	backlogTaskCreationRepositoryBaselineSchema,
	backlogTaskStartReadinessReviewSchema,
	independentTaskCreationProvenanceSchema,
	runtimeAgentIdSchema,
	runtimeAgentSessionTransportSchema,
	runtimeBoardCardSchema,
	runtimeExternalWorkflowRunBindingSchema,
	runtimeInitiativeSchema,
	runtimeTaskAgentPermissionModeSchema,
	runtimeTaskAgentSessionInitializationSchema,
	runtimeTaskConversationModeSchema,
	runtimeTaskDeliveryObjectivePhaseSchema,
	runtimeTaskPeerInstanceOwnershipTransferSchema,
	runtimeTaskStickerEntrySchema,
	taskClosureOperationProgressSchema,
	taskClosureRecordSchema,
	taskMainSessionHandoverRecordSchema,
	taskPinboardPinRevisitWithinMsSchema,
} from "../../../src/core/api-contract";

export interface TaskDraft {
	taskSubtitle?: string;
	taskDescription?: string;
	backlogTaskStartReadinessConditionsText?: string;
	codexReasoningEffortOverride?: string;
	title?: string;
	prompt: string;
	startInPlanMode?: boolean;
	taskAgentPermissionMode?: RuntimeTaskAgentPermissionMode;
	images?: TaskImage[];
	taskCommentEntries?: TaskCommentEntry[];
	agentId?: RuntimeAgentId;
	// 建卡那一刻的工作区默认 agent（runtimeProjectConfig 的 selectedAgentId）。上面的 agentId 是
	// override，用户没在建卡对话框里挑 agent 时它是空的——但这张卡照样会跑工作区默认 agent，
	// 而「要不要固化会话通道」正是看后者。漏传它就等于「工作区默认是 omp」建出来的卡不落固化值。
	workspaceDefaultAgentIdForNewTasks?: RuntimeAgentId;
	initialSessionTransport?: RuntimeBoardCard["initialSessionTransport"];
	// 建卡那一刻的全局「omp 新任务默认通道」。由调用方从 runtimeProjectConfig 取，
	// 域函数决定要不要固化到卡上（只对可切换 agent 落值）。
	ompAgentSessionTransportForNewTasks?: RuntimeAgentSessionTransport;
	clineSettings?: RuntimeTaskClineSettings;
	terminalAgentModelOverrideSettings?: RuntimeTaskTerminalAgentModelOverrideSettings;
	taskAgentSessionInitialization?: RuntimeTaskAgentSessionInitialization;
	// 会话模式声明（蓝图 §A.1）。create：缺省 = operational（undefined 不落字段）。
	// updateTask 三态（与域层 RuntimeUpdateTaskInput 对齐）：不提 = 保留卡上原值；null = 清除回缺省；
	// 具体值 = 覆盖。部分重建 draft 的调用点（改标题等）不提它即不碰。
	taskConversationMode?: RuntimeTaskConversationMode | null;
	baseRef: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
}

function withUpdatedColumns(board: BoardData, columns: BoardColumn[]): BoardData {
	return {
		...board,
		columns,
	};
}

function normalizeColumnId(id: string): BoardColumnId | null {
	if (id === "backlog" || id === "in_progress" || id === "review" || id === "validation" || id === "trash") {
		return id;
	}
	return null;
}

function createBrowserUuid(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	return Math.random().toString(36).slice(2, 12);
}

function normalizeTaskImages(rawImages: unknown): TaskImage[] | undefined {
	if (!Array.isArray(rawImages)) {
		return undefined;
	}
	const images: TaskImage[] = [];
	for (const rawImage of rawImages) {
		if (!rawImage || typeof rawImage !== "object") {
			continue;
		}
		const image = rawImage as { id?: unknown; data?: unknown; mimeType?: unknown; name?: unknown };
		if (typeof image.id !== "string" || typeof image.data !== "string" || typeof image.mimeType !== "string") {
			continue;
		}
		images.push({
			id: image.id,
			data: image.data,
			mimeType: image.mimeType,
			...(typeof image.name === "string" ? { name: image.name } : {}),
		});
	}
	return images.length > 0 ? images : undefined;
}

function normalizeTaskCommentEntries(rawEntries: unknown): TaskCommentEntry[] | undefined {
	if (!Array.isArray(rawEntries)) {
		return undefined;
	}
	const entries: TaskCommentEntry[] = [];
	for (const rawEntry of rawEntries) {
		if (!rawEntry || typeof rawEntry !== "object") {
			continue;
		}
		const entry = rawEntry as {
			taskCommentEntryId?: unknown;
			commentText?: unknown;
			createdAt?: unknown;
			updatedAt?: unknown;
		};
		if (
			typeof entry.taskCommentEntryId !== "string" ||
			typeof entry.commentText !== "string" ||
			typeof entry.createdAt !== "number" ||
			typeof entry.updatedAt !== "number"
		) {
			continue;
		}
		const taskCommentEntryId = entry.taskCommentEntryId.trim();
		const commentText = entry.commentText.trim();
		if (!taskCommentEntryId || !commentText) {
			continue;
		}
		entries.push({
			taskCommentEntryId,
			commentText,
			createdAt: entry.createdAt,
			updatedAt: entry.updatedAt,
		});
	}
	return entries.length > 0 ? entries : undefined;
}

function cloneTaskCommentEntries(entries?: TaskCommentEntry[] | null): TaskCommentEntry[] | undefined {
	return normalizeTaskCommentEntries(entries);
}

function normalizeTaskClineReasoningEffort(rawReasoningEffort: unknown): RuntimeClineReasoningEffort | undefined {
	if (
		rawReasoningEffort === "low" ||
		rawReasoningEffort === "medium" ||
		rawReasoningEffort === "high" ||
		rawReasoningEffort === "xhigh"
	) {
		return rawReasoningEffort;
	}
	return undefined;
}

function normalizeTaskClineSettings(input: {
	rawSettings?: unknown;
	legacyProviderId?: unknown;
	legacyModelId?: unknown;
	legacyReasoningEffort?: unknown;
}): RuntimeTaskClineSettings | undefined {
	if (input.rawSettings && typeof input.rawSettings === "object") {
		const settings = input.rawSettings as {
			providerId?: unknown;
			modelId?: unknown;
			reasoningEffort?: unknown;
		};
		const providerId = typeof settings.providerId === "string" ? settings.providerId.trim() : "";
		const modelId = typeof settings.modelId === "string" ? settings.modelId.trim() : "";
		const reasoningEffort = normalizeTaskClineReasoningEffort(settings.reasoningEffort);
		return {
			...(providerId ? { providerId } : {}),
			...(modelId ? { modelId } : {}),
			...(reasoningEffort ? { reasoningEffort } : {}),
		};
	}

	const legacyProviderId = typeof input.legacyProviderId === "string" ? input.legacyProviderId.trim() : "";
	const legacyModelId = typeof input.legacyModelId === "string" ? input.legacyModelId.trim() : "";
	const reasoningEffort = normalizeTaskClineReasoningEffort(input.legacyReasoningEffort);
	if (!legacyProviderId && !legacyModelId && input.legacyReasoningEffort !== "default" && !reasoningEffort) {
		return undefined;
	}
	return {
		...(legacyProviderId ? { providerId: legacyProviderId } : {}),
		...(legacyModelId ? { modelId: legacyModelId } : {}),
		...(reasoningEffort ? { reasoningEffort } : {}),
	};
}

function normalizeTaskTerminalAgentModelOverrideSettings(
	rawSettings: unknown,
): RuntimeTaskTerminalAgentModelOverrideSettings | undefined {
	if (!rawSettings || typeof rawSettings !== "object") {
		return undefined;
	}
	const settings = rawSettings as {
		agentId?: unknown;
		modelId?: unknown;
	};
	const agentId =
		settings.agentId === "claude" ||
		settings.agentId === "codex" ||
		settings.agentId === "cursor" ||
		settings.agentId === "kimi" ||
		settings.agentId === "omp"
			? settings.agentId
			: null;
	const modelId = typeof settings.modelId === "string" ? settings.modelId.trim() : "";
	if (!agentId || !modelId) {
		return undefined;
	}
	if (agentId === "cursor" && !isKanbanCursorAgentModelId(modelId)) {
		return undefined;
	}
	return {
		agentId,
		modelId,
	};
}

// `now` 由 normalizeBoardData 统一取一次再传进来：缺时间戳的卡片共享同一个回落值，Backlog 的稳定排序
// 才会保持它们的原次序，而不是按「逐张归一化时 Date.now() 恰好跨过的毫秒」随机翻转。
// normalizeCard 白名单铁律的编译期守卫。水合出来的 board 会被原样整板 saveState 回盘，而服务端是整块覆盖
// board.json——白名单漏掉的字段会在下一次保存时被抹平。卡片动作改走服务端之后，服务端写进卡片的新字段只会越来越多，
// 靠注释提醒已经兜不住：服务端 board 卡片 schema 每加一个字段，这里不登记就 typecheck 失败（satisfies 既查漏也查多）。
// 登记后还要在下面真正带过它，并补进 board-state 测试里的「全字段往返」夹具。
export const BOARD_CARD_FIELDS_CARRIED_THROUGH_NORMALIZATION_ON_HYDRATION = {
	id: true,
	mainTaskConversationSessionId: true,
	taskMainSessionHandover: true,
	independentTaskCreationProvenance: true,
	title: true,
	taskNameVersion: true,
	taskSubtitle: true,
	taskDescription: true,
	taskDeliveryObjectivePhases: true,
	backlogTaskStartReadinessConditionsText: true,
	backlogTaskCreationRepositoryBaseline: true,
	backlogTaskStartReadinessReview: true,
	backlogTaskStartReadinessExecutionRevision: true,
	externalWorkflowRunBinding: true,
	prompt: true,
	startInPlanMode: true,
	taskAgentPermissionMode: true,
	codexReasoningEffortOverride: true,
	codexReasoningEffortFollowsNativeConfiguration: true,
	codexConfigurationPermissionSelectionSource: true,
	images: true,
	taskCommentEntries: true,
	taskStickerEntries: true,
	taskStickerDeletedEntryIds: true,
	pinnedToTaskPinboardAt: true,
	taskPinboardPinRevisitWithinMs: true,
	taskInitiativeId: true,
	taskShelvingState: true,
	taskPeerInstanceOwnershipTransfer: true,
	taskClosureSummary: true,
	taskClosureOperationProgress: true,
	taskPinboardPinReason: true,
	agentId: true,
	initialSessionTransport: true,
	resumeSessionTransport: true,
	sessionTransportSwitch: true,
	ompAgentSessionTransport: true,
	taskConversationMode: true,
	mostRecentlyLaunchedAgentSessionAgentId: true,
	clineSettings: true,
	terminalAgentModelOverrideSettings: true,
	taskAgentSessionInitialization: true,
	baseRef: true,
	parentSessionId: true,
	worktreeMode: true,
	prepFilePath: true,
	createdAt: true,
	updatedAt: true,
	taskDescriptionLastUpdatedAt: true,
} as const satisfies Record<Exclude<keyof RuntimeBoardCard, "autoReviewEnabled" | "autoReviewMode">, true>;
function normalizeCard(rawCard: unknown, now: number): BoardCard | null {
	if (!rawCard || typeof rawCard !== "object") {
		return null;
	}

	// 字段表由上面的守卫约束：键与服务端卡片 schema 一一对应，外加三个只读不写的旧字段（clineProviderId 等）。
	const card = rawCard as {
		[fieldName in keyof typeof BOARD_CARD_FIELDS_CARRIED_THROUGH_NORMALIZATION_ON_HYDRATION]?: unknown;
	} & {
		clineProviderId?: unknown;
		clineModelId?: unknown;
		clineReasoningEffort?: unknown;
	};
	const prompt = typeof card.prompt === "string" ? card.prompt.trim() : "";
	const baseRef = typeof card.baseRef === "string" ? card.baseRef.trim() : "";
	if (!baseRef) {
		return null;
	}
	const parentSessionId = typeof card.parentSessionId === "string" ? card.parentSessionId.trim() : "";
	const parsedTaskAgentSessionInitialization = runtimeTaskAgentSessionInitializationSchema.safeParse(
		card.taskAgentSessionInitialization,
	);
	const parsedLegacyTaskAgentSessionInitialization = parentSessionId
		? runtimeTaskAgentSessionInitializationSchema.safeParse({
				sourceAgentId: "codex",
				sourceSessionId: parentSessionId,
				sourceSessionReuseMode: "fork_existing_session",
			})
		: null;
	const taskAgentSessionInitialization = parsedTaskAgentSessionInitialization.success
		? parsedTaskAgentSessionInitialization.data
		: parsedLegacyTaskAgentSessionInitialization?.success
			? parsedLegacyTaskAgentSessionInitialization.data
			: undefined;
	const parsedIndependentTaskCreationProvenance = independentTaskCreationProvenanceSchema.safeParse(
		card.independentTaskCreationProvenance,
	);
	const independentTaskCreationProvenance = parsedIndependentTaskCreationProvenance.success
		? parsedIndependentTaskCreationProvenance.data
		: undefined;
	const parsedAgentId = runtimeAgentIdSchema.safeParse(card.agentId);
	const normalizedCardAgentId = parsedAgentId.success ? parsedAgentId.data : undefined;
	const initialSessionTransport = runtimeBoardCardSchema.in.shape.initialSessionTransport.safeParse(
		card.initialSessionTransport,
	).data;
	const resumeSessionTransport = runtimeBoardCardSchema.in.shape.resumeSessionTransport.safeParse(
		card.resumeSessionTransport,
	).data;
	const sessionTransportSwitch = runtimeBoardCardSchema.in.shape.sessionTransportSwitch.safeParse(
		card.sessionTransportSwitch,
	).data;
	if (
		!prompt &&
		!runtimeTaskState.doesTaskCardAllowEmptyPrompt({
			agentId: normalizedCardAgentId,
			taskAgentSessionInitialization,
			parentSessionId,
			independentTaskCreationProvenance,
		})
	) {
		return null;
	}
	const taskDescription = typeof card.taskDescription === "string" ? card.taskDescription.trim() : "";
	const title = (typeof card.title === "string" ? card.title.trim() : "") || prompt || taskDescription;
	if (!title) {
		return null;
	}
	const clineSettings = normalizeTaskClineSettings({
		rawSettings: card.clineSettings,
		legacyProviderId: card.clineProviderId,
		legacyModelId: card.clineModelId,
		legacyReasoningEffort: card.clineReasoningEffort,
	});
	const terminalAgentModelOverrideSettings = normalizeTaskTerminalAgentModelOverrideSettings(
		card.terminalAgentModelOverrideSettings,
	);

	const prepFilePath = typeof card.prepFilePath === "string" ? card.prepFilePath.trim() : "";
	const worktreeMode =
		card.worktreeMode === "branch" || card.worktreeMode === "inplace" ? card.worktreeMode : undefined;
	// 老卡片没有这个字段：这里留 undefined，由服务端在启动任务时按当时的全局 autonomous 开关推导，
	// 前端不猜（前端拿不到那个开关的历史值）。
	const parsedTaskAgentPermissionMode = runtimeTaskAgentPermissionModeSchema.safeParse(card.taskAgentPermissionMode);
	const taskAgentPermissionMode = parsedTaskAgentPermissionMode.success
		? parsedTaskAgentPermissionMode.data
		: undefined;
	// normalizeCard 是白名单式拷贝，而水合出来的这份 board 会被原样回写持久化：漏掉这个字段
	// 不只是详情视图预判不出下次启动的通道，还会在下一次保存时把服务端卡片上已固化的值抹平。
	// 老卡片没有该字段 ⇒ 留 undefined，由启动处回落到当时的全局默认（见解析优先级注释）。
	const parsedOmpAgentSessionTransport = runtimeAgentSessionTransportSchema.safeParse(card.ompAgentSessionTransport);
	const ompAgentSessionTransport = parsedOmpAgentSessionTransport.success
		? parsedOmpAgentSessionTransport.data
		: undefined;

	// 纯 runtime 观测值：服务端在会话启动成功时写进卡片，前端既不生成也不编辑，只负责原样带过归一化。
	// 这里不保留就等于剥掉——归一化后的 board 会被 useWorkspacePersistence 原样 saveState 回盘，
	// 而服务端 saveWorkspaceState 是整块覆盖 board.json（不按字段与盘上旧卡片合并），
	// 于是硬中断恢复的主 durable 真相源被抹掉，只剩 reclamation 记录 / 项目默认档这两个更弱的源。
	const parsedMostRecentlyLaunchedAgentSessionAgentId = runtimeAgentIdSchema.safeParse(
		card.mostRecentlyLaunchedAgentSessionAgentId,
	);
	const mostRecentlyLaunchedAgentSessionAgentId = parsedMostRecentlyLaunchedAgentSessionAgentId.success
		? parsedMostRecentlyLaunchedAgentSessionAgentId.data
		: undefined;

	// Task Pinboard 置顶态：同样受上面那条白名单铁律约束——不在这里带过就等于「下一次保存把盘上的置顶抹平」。
	// 用「字段存在即已置顶」的时间戳表达，所以非有限数一律当成未置顶（而不是当成置顶但时间未知）。
	const pinnedToTaskPinboardAt =
		typeof card.pinnedToTaskPinboardAt === "number" && Number.isFinite(card.pinnedToTaskPinboardAt)
			? card.pinnedToTaskPinboardAt
			: undefined;
	// 原因留空 ⇒ 不写字段，避免盘上出现一堆空串。
	const taskPinboardPinReason =
		typeof card.taskPinboardPinReason === "string" && card.taskPinboardPinReason.trim()
			? card.taskPinboardPinReason
			: undefined;
	const parsedTaskPinboardPinRevisitWithinMs = taskPinboardPinRevisitWithinMsSchema.safeParse(
		card.taskPinboardPinRevisitWithinMs,
	);
	const taskPinboardPinRevisitWithinMs = parsedTaskPinboardPinRevisitWithinMs.success
		? parsedTaskPinboardPinRevisitWithinMs.data
		: undefined;
	const parsedTaskInitiativeId = runtimeInitiativeSchema.shape.initiativeId.safeParse(card.taskInitiativeId);
	const taskInitiativeId = parsedTaskInitiativeId.success ? parsedTaskInitiativeId.data : undefined;
	// 会话模式声明（蓝图 §A.1）：与 ompAgentSessionTransport 同款白名单保留——漏掉它会在下一次
	// saveState 时把盘上已声明的模式抹回 operational 缺省。老卡片没有该字段 ⇒ undefined = operational。
	const parsedTaskConversationMode = runtimeTaskConversationModeSchema.safeParse(card.taskConversationMode);
	const taskConversationMode = parsedTaskConversationMode.success ? parsedTaskConversationMode.data : undefined;
	const updatedAt = typeof card.updatedAt === "number" ? card.updatedAt : now;
	// Description 最后更新时间：白名单铁律同上。缺失（老卡片）时物化回落值（= updatedAt，见
	// resolveTaskDescriptionLastUpdatedAt），下一次保存后固定；**绝不回落到 now**——那会让每次水合都把
	// 老卡刷成「刚更新」、打乱 Backlog 顺序。
	const taskDescriptionLastUpdatedAt = runtimeTaskState.resolveTaskDescriptionLastUpdatedAt({
		taskDescriptionLastUpdatedAt:
			typeof card.taskDescriptionLastUpdatedAt === "number" && Number.isFinite(card.taskDescriptionLastUpdatedAt)
				? card.taskDescriptionLastUpdatedAt
				: undefined,
		updatedAt,
	});

	return {
		id: typeof card.id === "string" && card.id ? card.id : createShortTaskId(createBrowserUuid),
		...(typeof card.mainTaskConversationSessionId === "string" && card.mainTaskConversationSessionId
			? { mainTaskConversationSessionId: card.mainTaskConversationSessionId }
			: {}),
		...(taskMainSessionHandoverRecordSchema.safeParse(card.taskMainSessionHandover).success
			? { taskMainSessionHandover: taskMainSessionHandoverRecordSchema.parse(card.taskMainSessionHandover) }
			: {}),
		title,
		...(runtimeExternalWorkflowRunBindingSchema.safeParse(card.externalWorkflowRunBinding).success
			? {
					externalWorkflowRunBinding: runtimeExternalWorkflowRunBindingSchema.parse(
						card.externalWorkflowRunBinding,
					),
				}
			: {}),
		...(typeof card.taskSubtitle === "string" ? { taskSubtitle: card.taskSubtitle } : {}),
		...(typeof card.taskDescription === "string" ? { taskDescription: card.taskDescription } : {}),
		...(Array.isArray(card.taskDeliveryObjectivePhases)
			? (() => {
					const parsedPhases = runtimeTaskDeliveryObjectivePhaseSchema
						.array()
						.safeParse(card.taskDeliveryObjectivePhases);
					return parsedPhases.success ? { taskDeliveryObjectivePhases: parsedPhases.data } : {};
				})()
			: {}),
		backlogTaskStartReadinessConditionsText:
			typeof card.backlogTaskStartReadinessConditionsText === "string"
				? card.backlogTaskStartReadinessConditionsText
				: undefined,
		backlogTaskCreationRepositoryBaseline: backlogTaskCreationRepositoryBaselineSchema.safeParse(
			card.backlogTaskCreationRepositoryBaseline,
		).data,
		backlogTaskStartReadinessReview: backlogTaskStartReadinessReviewSchema.safeParse(
			card.backlogTaskStartReadinessReview,
		).data,
		backlogTaskStartReadinessExecutionRevision:
			runtimeBoardCardSchema.in.shape.backlogTaskStartReadinessExecutionRevision.safeParse(
				card.backlogTaskStartReadinessExecutionRevision,
			).data,
		...(typeof card.taskNameVersion === "number" &&
		Number.isInteger(card.taskNameVersion) &&
		card.taskNameVersion >= 0
			? { taskNameVersion: card.taskNameVersion }
			: {}),
		prompt,
		...(independentTaskCreationProvenance ? { independentTaskCreationProvenance } : {}),
		startInPlanMode: typeof card.startInPlanMode === "boolean" ? card.startInPlanMode : false,
		...(taskAgentPermissionMode !== undefined ? { taskAgentPermissionMode } : {}),
		...(typeof card.codexReasoningEffortOverride === "string" && card.codexReasoningEffortOverride.trim()
			? { codexReasoningEffortOverride: card.codexReasoningEffortOverride.trim() }
			: {}),
		...(card.codexReasoningEffortFollowsNativeConfiguration === true
			? { codexReasoningEffortFollowsNativeConfiguration: true }
			: {}),
		...(card.codexConfigurationPermissionSelectionSource === "profile" ||
		card.codexConfigurationPermissionSelectionSource === "task_local"
			? { codexConfigurationPermissionSelectionSource: card.codexConfigurationPermissionSelectionSource }
			: {}),
		images: normalizeTaskImages(card.images),
		taskCommentEntries: normalizeTaskCommentEntries(card.taskCommentEntries),
		taskClosureSummary: taskClosureRecordSchema.safeParse(card.taskClosureSummary).data,
		taskClosureOperationProgress: taskClosureOperationProgressSchema.safeParse(card.taskClosureOperationProgress)
			.data,
		taskStickerEntries: Array.isArray(card.taskStickerEntries)
			? card.taskStickerEntries.flatMap((entry) => {
					const parsed = runtimeTaskStickerEntrySchema.safeParse(entry);
					return parsed.success ? [parsed.data] : [];
				})
			: undefined,
		taskStickerDeletedEntryIds: Array.isArray(card.taskStickerDeletedEntryIds)
			? card.taskStickerDeletedEntryIds.filter((id): id is string => typeof id === "string" && id.length > 0)
			: undefined,
		...(pinnedToTaskPinboardAt !== undefined ? { pinnedToTaskPinboardAt } : {}),
		...(typeof card.taskShelvingState === "object" &&
		card.taskShelvingState !== null &&
		"isShelved" in card.taskShelvingState &&
		typeof card.taskShelvingState.isShelved === "boolean" &&
		"lastChangedAt" in card.taskShelvingState &&
		typeof card.taskShelvingState.lastChangedAt === "number" &&
		Number.isFinite(card.taskShelvingState.lastChangedAt)
			? {
					taskShelvingState: {
						isShelved: card.taskShelvingState.isShelved,
						lastChangedAt: card.taskShelvingState.lastChangedAt,
					},
				}
			: {}),
		...(runtimeTaskPeerInstanceOwnershipTransferSchema.safeParse(card.taskPeerInstanceOwnershipTransfer).success
			? {
					taskPeerInstanceOwnershipTransfer: runtimeTaskPeerInstanceOwnershipTransferSchema.parse(
						card.taskPeerInstanceOwnershipTransfer,
					),
				}
			: {}),
		...(taskPinboardPinReason !== undefined ? { taskPinboardPinReason } : {}),
		...(taskPinboardPinRevisitWithinMs !== undefined ? { taskPinboardPinRevisitWithinMs } : {}),
		...(taskInitiativeId !== undefined ? { taskInitiativeId } : {}),
		baseRef,
		...(typeof card.agentId === "string" && card.agentId ? { agentId: card.agentId as RuntimeAgentId } : {}),
		...(initialSessionTransport !== undefined ? { initialSessionTransport } : {}),
		...(resumeSessionTransport !== undefined ? { resumeSessionTransport } : {}),
		...(sessionTransportSwitch !== undefined ? { sessionTransportSwitch } : {}),
		...(ompAgentSessionTransport !== undefined ? { ompAgentSessionTransport } : {}),
		...(taskConversationMode !== undefined ? { taskConversationMode } : {}),
		...(mostRecentlyLaunchedAgentSessionAgentId !== undefined ? { mostRecentlyLaunchedAgentSessionAgentId } : {}),
		...(clineSettings !== undefined ? { clineSettings } : {}),
		...(terminalAgentModelOverrideSettings !== undefined ? { terminalAgentModelOverrideSettings } : {}),
		...(taskAgentSessionInitialization !== undefined ? { taskAgentSessionInitialization } : {}),
		...(parentSessionId ? { parentSessionId } : {}),
		...(worktreeMode ? { worktreeMode } : {}),
		...(prepFilePath ? { prepFilePath } : {}),
		createdAt: typeof card.createdAt === "number" ? card.createdAt : now,
		updatedAt,
		taskDescriptionLastUpdatedAt,
	};
}

export function normalizeBoardData(rawBoard: unknown): BoardData | null {
	if (!rawBoard || typeof rawBoard !== "object") {
		return null;
	}

	const candidateColumns = (rawBoard as { columns?: unknown }).columns;
	if (!Array.isArray(candidateColumns)) {
		return null;
	}

	const initial = createInitialBoardData();
	const now = Date.now();
	const normalizedColumns = initial.columns.map((column) => ({ ...column, cards: [] as BoardCard[] }));
	const columnById = new Map(normalizedColumns.map((column) => [column.id, column]));

	for (const rawColumn of candidateColumns) {
		if (!rawColumn || typeof rawColumn !== "object") {
			continue;
		}
		const column = rawColumn as { id?: unknown; cards?: unknown };
		if (typeof column.id !== "string") {
			continue;
		}
		const normalizedId = normalizeColumnId(column.id);
		if (!normalizedId) {
			continue;
		}
		const normalizedColumn = columnById.get(normalizedId);
		if (!normalizedColumn || !Array.isArray(column.cards)) {
			continue;
		}
		for (const rawCard of column.cards) {
			const card = normalizeCard(rawCard, now);
			if (card) {
				normalizedColumn.cards.push(card);
			}
		}
	}

	// 老看板（本字段出现前的手动顺序）在首次水合时即按 Description 最后更新时间排好。
	// 旧盘里已退役的 `dependencies` 键（任务连线 / 完成后自动启动）在这里不再读取，水合结果里随之消失。
	return runtimeTaskState.sortBacklogColumnCardsByTaskDescriptionLastUpdatedAtDescending({
		columns: normalizedColumns,
	});
}

export function addTaskToColumn(
	board: BoardData,
	columnId: BoardColumnId,
	draft: TaskDraft,
	runtimeAllocatedTaskId: string,
): BoardData {
	const prompt = draft.prompt.trim();
	if (!prompt && !runtimeTaskState.doesTaskCardAllowEmptyPrompt(draft)) {
		return board;
	}
	return addTaskToColumnWithResult(board, columnId, draft, runtimeAllocatedTaskId).board;
}

// dd2db Y-EVENT-12：新卡 id 只能由 runtime 分配（见 runtime-allocated-task-id-prefetch-pool-for-new-web-ui-task-cards）。
// 本地随机 id 会在保存时被 runtime 的全局 task id 登记簿拒绝或绕开登记簿，所以这里不再提供本地生成的退路。
function refuseLocallyGeneratedTaskIdForNewTaskCard(): string {
	throw new Error("New task card ids must be allocated by the Kanban runtime; refusing to generate one locally.");
}

export function addTaskToColumnWithResult(
	board: BoardData,
	columnId: BoardColumnId,
	draft: TaskDraft,
	runtimeAllocatedTaskId: string,
): { board: BoardData; task: BoardCard } {
	const prompt = draft.prompt.trim();
	if (!prompt && !runtimeTaskState.doesTaskCardAllowEmptyPrompt(draft)) {
		throw new Error("Task prompt is required.");
	}
	const trimmedRuntimeAllocatedTaskId = runtimeAllocatedTaskId.trim();
	if (!trimmedRuntimeAllocatedTaskId) {
		throw new Error("A runtime-allocated task id is required to create a task card.");
	}
	const result = runtimeTaskState.addTaskToColumn(
		board,
		columnId,
		{
			taskId: trimmedRuntimeAllocatedTaskId,
			title: draft.title,
			taskSubtitle: draft.taskSubtitle?.trim() || undefined,
			taskDescription: draft.taskDescription,
			backlogTaskStartReadinessConditionsText: draft.backlogTaskStartReadinessConditionsText,
			prompt,
			startInPlanMode: draft.startInPlanMode,
			taskAgentPermissionMode: draft.taskAgentPermissionMode,
			codexReasoningEffortOverride: draft.codexReasoningEffortOverride,
			images: draft.images,
			taskCommentEntries: draft.taskCommentEntries,
			agentId: draft.agentId,
			workspaceDefaultAgentIdForNewTasks: draft.workspaceDefaultAgentIdForNewTasks,
			initialSessionTransport: draft.initialSessionTransport,
			ompAgentSessionTransportForNewTasks: draft.ompAgentSessionTransportForNewTasks,
			terminalAgentModelOverrideSettings: draft.terminalAgentModelOverrideSettings,
			taskAgentSessionInitialization: draft.taskAgentSessionInitialization,
			taskConversationMode: draft.taskConversationMode ?? undefined,
			baseRef: draft.baseRef,
			worktreeMode: draft.worktreeMode,
		},
		refuseLocallyGeneratedTaskIdForNewTaskCard,
	);
	return {
		board: result.board,
		task: result.task,
	};
}

export function moveTaskToColumn(
	board: BoardData,
	taskId: string,
	targetColumnId: BoardColumnId,
	options?: { insertAtTop?: boolean },
): { board: BoardData; moved: boolean } {
	const moved = runtimeTaskState.moveTaskToColumn(board, taskId, targetColumnId);
	if (!moved.moved || !options?.insertAtTop) {
		return {
			board: moved.moved ? moved.board : board,
			moved: moved.moved,
		};
	}
	const targetColumnIndex = moved.board.columns.findIndex((column) => column.id === targetColumnId);
	const targetColumn = moved.board.columns[targetColumnIndex];
	if (!targetColumn) {
		return {
			board: moved.board,
			moved: moved.moved,
		};
	}
	const movedTaskIndex = targetColumn.cards.findIndex((card) => card.id === taskId);
	if (movedTaskIndex <= 0) {
		return {
			board: moved.board,
			moved: moved.moved,
		};
	}
	const targetCards = Array.from(targetColumn.cards);
	const [movedTask] = targetCards.splice(movedTaskIndex, 1);
	if (!movedTask) {
		return {
			board: moved.board,
			moved: moved.moved,
		};
	}
	targetCards.unshift(movedTask);
	const columns = Array.from(moved.board.columns);
	columns[targetColumnIndex] = {
		...targetColumn,
		cards: targetCards,
	};
	return {
		board: withUpdatedColumns(moved.board, columns),
		moved: moved.moved,
	};
}

export function updateTask(board: BoardData, taskId: string, draft: TaskDraft): { board: BoardData; updated: boolean } {
	const prompt = draft.prompt.trim();
	const title = typeof draft.title === "string" ? draft.title.trim() : "";
	const baseRef = draft.baseRef.trim();
	if (!baseRef) {
		return { board, updated: false };
	}
	const shouldUpdateTaskAgentSessionInitialization = Object.hasOwn(draft, "taskAgentSessionInitialization");
	const shouldUpdateWorktreeMode = Object.hasOwn(draft, "worktreeMode");
	// updateTask 是全量覆盖语义，而不少调用点（例如改标题）只重建了部分 draft。
	// 用 Object.hasOwn 区分「显式改成 undefined」与「压根没提」，否则那些调用点会把权限档清零。
	const shouldUpdateTaskAgentPermissionMode = Object.hasOwn(draft, "taskAgentPermissionMode");
	// 会话模式同款三态（TaskDraft 注释）：不提 = 保留；null = 清除回缺省；具体值 = 覆盖。
	const shouldUpdateTaskConversationMode = Object.hasOwn(draft, "taskConversationMode");

	let updated = false;
	const columns = board.columns.map((column) => {
		let columnUpdated = false;
		const cards = column.cards.map((card) => {
			if (card.id !== taskId) {
				return card;
			}
			const nextTaskAgentSessionInitialization = shouldUpdateTaskAgentSessionInitialization
				? draft.taskAgentSessionInitialization
				: card.taskAgentSessionInitialization;
			const nextParentSessionId = shouldUpdateTaskAgentSessionInitialization ? undefined : card.parentSessionId;
			const nextAgentId = Object.hasOwn(draft, "agentId") ? draft.agentId : card.agentId;
			if (
				!prompt &&
				!runtimeTaskState.doesTaskCardAllowEmptyPrompt({
					agentId: nextAgentId,
					taskAgentSessionInitialization: nextTaskAgentSessionInitialization,
					parentSessionId: nextParentSessionId,
					independentTaskCreationProvenance: card.independentTaskCreationProvenance,
				})
			) {
				return card;
			}
			columnUpdated = true;
			updated = true;
			const nextImages =
				draft.images === undefined
					? card.images
					: draft.images.length > 0
						? draft.images.map((image) => ({ ...image }))
						: undefined;
			// 与运行时 updateTask 同一判据：只有 Description 内容（prompt + 附图）真正变了才推进；
			// 没变时物化回落值，老卡片的值从此固定。
			const taskDescriptionLastUpdatedAt = runtimeTaskState.hasTaskDescriptionContentChanged({
				previousPrompt: card.prompt,
				previousImages: card.images,
				nextPrompt: prompt,
				nextImages,
			})
				? Date.now()
				: runtimeTaskState.resolveTaskDescriptionLastUpdatedAt(card);
			return {
				...card,
				title: title || card.title,
				taskSubtitle: draft.taskSubtitle === undefined ? card.taskSubtitle : draft.taskSubtitle.trim() || undefined,
				taskDescription:
					draft.taskDescription === undefined ? card.taskDescription : draft.taskDescription.trim() || undefined,
				backlogTaskStartReadinessConditionsText:
					draft.backlogTaskStartReadinessConditionsText === undefined
						? card.backlogTaskStartReadinessConditionsText
						: draft.backlogTaskStartReadinessConditionsText.trim() || undefined,
				prompt,
				startInPlanMode: Boolean(draft.startInPlanMode),
				taskAgentPermissionMode: shouldUpdateTaskAgentPermissionMode
					? draft.taskAgentPermissionMode
					: card.taskAgentPermissionMode,
				codexReasoningEffortOverride: Object.hasOwn(draft, "codexReasoningEffortOverride")
					? draft.codexReasoningEffortOverride
					: card.codexReasoningEffortOverride,
				images: nextImages,
				taskCommentEntries:
					draft.taskCommentEntries === undefined
						? cloneTaskCommentEntries(card.taskCommentEntries)
						: cloneTaskCommentEntries(draft.taskCommentEntries),
				agentId: nextAgentId,
				initialSessionTransport: runtimeTaskState.initialSessionTransportAfterEdit(
					card,
					column.id,
					nextAgentId,
					nextTaskAgentSessionInitialization,
					nextParentSessionId,
				),
				clineSettings: draft.clineSettings,
				terminalAgentModelOverrideSettings: draft.terminalAgentModelOverrideSettings,
				taskAgentSessionInitialization: shouldUpdateTaskAgentSessionInitialization
					? draft.taskAgentSessionInitialization
					: card.taskAgentSessionInitialization,
				taskConversationMode: shouldUpdateTaskConversationMode
					? (draft.taskConversationMode ?? undefined)
					: card.taskConversationMode,
				parentSessionId: shouldUpdateTaskAgentSessionInitialization ? undefined : card.parentSessionId,
				baseRef,
				worktreeMode: shouldUpdateWorktreeMode ? draft.worktreeMode : card.worktreeMode,
				updatedAt: Date.now(),
				taskDescriptionLastUpdatedAt,
			};
		});
		return columnUpdated ? { ...column, cards } : column;
	});

	if (!updated) {
		return { board, updated: false };
	}
	return {
		board: runtimeTaskState.sortBacklogColumnCardsByTaskDescriptionLastUpdatedAtDescending(
			withUpdatedColumns(board, columns),
		),
		updated: true,
	};
}

export function updateTaskTitle(
	board: BoardData,
	taskId: string,
	title: string | undefined,
	taskSubtitle?: string,
): { board: BoardData; updated: boolean } {
	const selection = findCardSelection(board, taskId);
	if (!selection) {
		return { board, updated: false };
	}
	return updateTask(board, taskId, {
		title: title ?? selection.card.title,
		taskSubtitle,
		prompt: selection.card.prompt,
		startInPlanMode: selection.card.startInPlanMode,
		images: selection.card.images,
		agentId: selection.card.agentId,
		clineSettings: selection.card.clineSettings,
		terminalAgentModelOverrideSettings: selection.card.terminalAgentModelOverrideSettings,
		codexReasoningEffortOverride: selection.card.codexReasoningEffortOverride,
		baseRef: selection.card.baseRef,
	});
}

export function removeTask(board: BoardData, taskId: string): { board: BoardData; removed: boolean } {
	let removed = false;
	const columns = board.columns.map((column) => {
		const nextCards = column.cards.filter((card) => card.id !== taskId);
		if (nextCards.length !== column.cards.length) {
			removed = true;
			return { ...column, cards: nextCards };
		}
		return column;
	});
	if (!removed) {
		return { board, removed: false };
	}
	return {
		board: withUpdatedColumns(board, columns),
		removed: true,
	};
}

export function findCardSelection(board: BoardData, taskId: string): CardSelection | null {
	for (const column of board.columns) {
		const card = column.cards.find((task) => task.id === taskId);
		if (card) {
			return {
				card,
				column,
				allColumns: board.columns,
			};
		}
	}
	return null;
}

export function getTaskColumnId(board: BoardData, taskId: string): BoardColumnId | null {
	return runtimeTaskState.getTaskColumnId(board, taskId);
}
