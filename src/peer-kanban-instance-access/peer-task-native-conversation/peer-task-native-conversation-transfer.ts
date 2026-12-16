// 跨实例认领与 Task Capsule v1 共用的会话材料编排层：
// 原生对话的预检预测、导出、导入与会话摘要改写全部委托给 HarnessPortabilityAdapter SPI（L0–L4），
// 保持既有 Claude / Codex 线格式、归档 metadata 与导出函数签名 100% 向后兼容。
//
// 设计要点：
// - B 侧的会话摘要写成「运行时重启后」的形态：没有活进程、facet 为完整 idle 三元组、原生身份指向本机路径；
//   同时保留经校验的可信历史活动/交棒时间戳，冷导入时强制写入 restorationContinuationGuardState。
// - 不能原生续接的会话（L1 回落、L2 只读降级、导出或导入失败）：主会话保留交接要点，侧会话仅保留元数据与进展；
//   真实分叉（HarnessNativeConversationDivergedError）不静默降级，进入显式分叉围栏。

import { createHash } from "node:crypto";
import { z } from "zod";
import { resolveRuntimeAgentSessionTransportFromSummary } from "../../core/agent-catalog";
import {
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "../../core/agent-conversation-activity-observation";
import {
	type RuntimeAgentId,
	type RuntimeAgentNativeConversationSessionIdentity,
	type RuntimeTaskAgentPermissionMode,
	type RuntimeTaskConversationSessionMetadata,
	type RuntimeTaskSessionSummary,
	runtimeAgentIdSchema,
	runtimeTaskSessionSummarySchema,
} from "../../core/api-contract";
import type { HarnessSessionContinuationForecast } from "../../core/harness-portability-contract";
import type { PeerTaskClaimMainSessionContinuation } from "../../core/peer-task-claim-contract";
import type {
	PeerTaskClaimNativeConversationDivergence,
	PeerTaskFreshMainSessionHandover,
} from "../../core/peer-task-claim-local-contract";
import type { PeerTaskPortableArchiveCompressionEncoding } from "../../core/peer-task-claim-protocol-contract";
import type { TaskCapsuleConsistencyMode } from "../../core/task-capsule-contract";
import {
	claudeNativeConversationArchiveMetadataSchema,
	listClaudeSourceConversationTranscriptFilePathsForAdapter,
} from "../harness-portability/claude-harness-portability-adapter";
import { codexNativeConversationArchiveMetadataSchema } from "../harness-portability/codex-harness-portability-adapter";
import type { HarnessNativeConversationImportMode } from "../harness-portability/harness-portability-adapter";
import {
	getDefaultHarnessPortabilityAdapterRegistry,
	type HarnessPortabilityAdapterRegistry,
} from "../harness-portability/harness-portability-registry";
import { createConsistentCollapsedSqliteSnapshot } from "../task-capsule/sqlite-consistent-snapshot";
import type { PeerTaskMainSessionFallbackHandoverMaterial } from "./peer-task-main-session-fallback-handover-material";
import {
	carryImportedTurnCheckpointsForTargetSession,
	type PeerTaskImportedTurnCheckpointCommits,
} from "./peer-task-turn-checkpoint-transfer";
import { readPortableFileSetArchiveHeader } from "./portable-file-set-archive";

// 通用 SPI 扩展 metadata（供 Wave 2b Antigravity / Kimi 等非 Claude/Codex 新适配器使用，
// 同时确保 `metadata.agentId === "claude" | "codex"` 仍能精确窄化到 v1 专属 schema）。
export const peerTaskGenericAdapterNativeConversationArchiveMetadataSchema = z
	.object({
		schemaVersion: z.literal(1),
		formatKind: z.literal("adapter_generic"),
		agentId: runtimeAgentIdSchema.exclude(["claude", "codex"]),
		taskConversationSessionId: z.string().min(1),
		sharedTaskConversationSessionIds: z.array(z.string().min(1)).min(2).max(200).optional(),
		nativeSessionId: z.string().min(1),
		readOnlyHistoryOnly: z.boolean().optional(),
		adapterPayload: z.unknown().optional(),
	})
	.strip();
export type PeerTaskGenericAdapterNativeConversationArchiveMetadata = z.infer<
	typeof peerTaskGenericAdapterNativeConversationArchiveMetadataSchema
>;

export const peerTaskNativeConversationArchiveMetadataSchema = z.union([
	claudeNativeConversationArchiveMetadataSchema,
	codexNativeConversationArchiveMetadataSchema,
	peerTaskGenericAdapterNativeConversationArchiveMetadataSchema,
]);
export type PeerTaskNativeConversationArchiveMetadata = z.infer<typeof peerTaskNativeConversationArchiveMetadataSchema>;

export type PeerTaskSessionContinuationForecast =
	| { expectedContinuation: "native_resume"; reason: string }
	| { expectedContinuation: "fresh_session"; reason: string };

export function forecastPeerTaskSessionContinuationWithAdapter(
	summary: RuntimeTaskSessionSummary,
	options?: {
		role?: "main" | "side";
		registry?: HarnessPortabilityAdapterRegistry;
	},
): HarnessSessionContinuationForecast {
	const role = options?.role ?? "main";
	const registry = options?.registry ?? getDefaultHarnessPortabilityAdapterRegistry();
	const adapter = registry.getAdapter(summary.agentId);
	if (!adapter) {
		return {
			taskConversationSessionId: summary.taskId,
			role,
			agentId: summary.agentId,
			portabilityTier: "L1",
			expectedContinuation: "fresh_session",
			readOnlyHistoryPreserved: false,
			reason: "这个会话还没有可续接的原生对话。",
			degradationSummary: null,
		};
	}
	return adapter.forecastSessionContinuation(summary, role);
}

// 预检逐会话报出续接方式（保留旧返回签名供所有既有调用点与测试兼容）。
export function forecastPeerTaskSessionContinuation(
	summary: RuntimeTaskSessionSummary,
	registry?: HarnessPortabilityAdapterRegistry,
): PeerTaskSessionContinuationForecast {
	const forecast = forecastPeerTaskSessionContinuationWithAdapter(summary, { registry });
	return {
		expectedContinuation: forecast.expectedContinuation === "native_resume" ? "native_resume" : "fresh_session",
		reason: forecast.reason,
	};
}

// 兼容既有导出函数名：底层委托 Claude L4 适配器实现。
export async function listClaudeSourceConversationTranscriptFilePaths(input: {
	nativeSessionId: string;
	transcriptPath: string | null;
	worktreePath: string | null;
}): Promise<string[]> {
	return await listClaudeSourceConversationTranscriptFilePathsForAdapter(input);
}

// 通用转录枚举入口：委托对应 agent 的 SPI 适配器（消灭外部 if (agentId === "claude") 硬编码）。
export async function listSourceConversationTranscriptFilePathsViaAdapter(input: {
	agentId: RuntimeAgentId | string | null | undefined;
	nativeSessionId: string;
	transcriptPath: string | null;
	worktreePath: string | null;
	registry?: HarnessPortabilityAdapterRegistry;
}): Promise<string[]> {
	const registry = input.registry ?? getDefaultHarnessPortabilityAdapterRegistry();
	const adapter = registry.getAdapter(input.agentId);
	if (!adapter) {
		return input.transcriptPath ? [input.transcriptPath] : [];
	}
	return await adapter.listSourceTranscriptFilePaths({
		nativeSessionId: input.nativeSessionId,
		transcriptPath: input.transcriptPath,
		worktreePath: input.worktreePath,
	});
}

// A 侧 / Task Capsule 导出：委托对应 SPI 适配器将单会话精准导出为可移植归档。
export async function exportPeerTaskNativeConversationArchive(input: {
	summary: RuntimeTaskSessionSummary;
	worktreePath: string | null;
	outputPath: string;
	scratchDirectoryPath: string;
	sharedTaskConversationSessionIds?: readonly string[];
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
	consistencyMode?: TaskCapsuleConsistencyMode;
	allowReadOnlyHistoryExport?: boolean;
	maximumTotalUncompressedBytes?: number;
	registry?: HarnessPortabilityAdapterRegistry;
}): Promise<{
	metadata: PeerTaskNativeConversationArchiveMetadata;
	byteLength: number;
	readOnlyHistoryOnly?: boolean;
}> {
	const registry = input.registry ?? getDefaultHarnessPortabilityAdapterRegistry();
	const adapter = registry.getAdapter(input.summary.agentId);
	const forecast = forecastPeerTaskSessionContinuationWithAdapter(input.summary, { registry });
	const identity = input.summary.agentNativeConversationSessionIdentity;
	const canExportReadOnly =
		input.allowReadOnlyHistoryExport === true &&
		Boolean(adapter?.capabilities.supportsReadOnlyTranscriptImport && adapter?.exportNativeConversation);
	if (!adapter || !identity || !adapter.exportNativeConversation) {
		throw new Error(forecast.reason);
	}
	if (forecast.expectedContinuation !== "native_resume" && !canExportReadOnly) {
		throw new Error(forecast.reason);
	}
	if (identity.sourceAgentId !== input.summary.agentId || !adapter.validateNativeSessionId(identity.nativeSessionId)) {
		throw new Error("原生会话 ID 格式无法识别或与代理身份不匹配。");
	}
	const exported = await adapter.exportNativeConversation({
		summary: input.summary,
		worktreePath: input.worktreePath,
		outputPath: input.outputPath,
		scratchDirectoryPath: input.scratchDirectoryPath,
		consistencyMode: input.consistencyMode ?? "frozen_quiesced",
		sharedTaskConversationSessionIds: input.sharedTaskConversationSessionIds,
		archiveFormatVersion: input.archiveFormatVersion,
		compressionEncoding: input.compressionEncoding,
		...(input.maximumTotalUncompressedBytes !== undefined
			? { maximumTotalUncompressedBytes: input.maximumTotalUncompressedBytes }
			: {}),
		createConsistentSqliteSnapshot: createConsistentCollapsedSqliteSnapshot,
	});
	const metadata = peerTaskNativeConversationArchiveMetadataSchema.parse(exported.metadata);
	return {
		metadata,
		byteLength: exported.byteLength,
		...(exported.readOnlyHistoryOnly ? { readOnlyHistoryOnly: true } : {}),
	};
}

export interface ImportedPeerTaskNativeConversation {
	taskConversationSessionId: string;
	agentId: RuntimeAgentId;
	identity: RuntimeAgentNativeConversationSessionIdentity;
	codexConversationStorageHomeDirectoryPath?: string;
	readOnlyHistoryOnly?: boolean;
}

// B 侧：把文件集材料经 SPI 适配器落到本机原生存储。
export async function importPeerTaskNativeConversationArchive(input: {
	archivePath: string;
	targetWorktreePath: string | null;
	scratchDirectoryPath: string;
	now: number;
	expectedTaskConversationSessionId: string;
	expectedNativeSessionId: string;
	importOwnerKey: string;
	mode?: HarnessNativeConversationImportMode;
	registry?: HarnessPortabilityAdapterRegistry;
}): Promise<ImportedPeerTaskNativeConversation> {
	const { header } = await readPortableFileSetArchiveHeader(input.archivePath);
	const metadata = peerTaskNativeConversationArchiveMetadataSchema.parse(header.metadata);
	const sessionIdMatches =
		metadata.taskConversationSessionId === input.expectedTaskConversationSessionId ||
		(metadata.sharedTaskConversationSessionIds?.includes(input.expectedTaskConversationSessionId) ?? false);
	if (!sessionIdMatches || metadata.nativeSessionId !== input.expectedNativeSessionId) {
		throw new Error("会话材料的身份与清单或来源摘要不一致。");
	}
	const registry = input.registry ?? getDefaultHarnessPortabilityAdapterRegistry();
	const adapter = registry.getAdapter(metadata.agentId);
	if (!adapter || !adapter.importNativeConversation) {
		throw new Error(`本机未注册支持导入 ${metadata.agentId} 原生会话的便携适配器。`);
	}
	if (!adapter.validateNativeSessionId(metadata.nativeSessionId)) {
		throw new Error(`${metadata.agentId} 原生会话 ID 格式不合法。`);
	}
	const effectiveMode: HarnessNativeConversationImportMode =
		input.mode ??
		("readOnlyHistoryOnly" in metadata && metadata.readOnlyHistoryOnly === true
			? "read_only_history_only"
			: "native_resume");
	return await adapter.importNativeConversation({
		archivePath: input.archivePath,
		targetWorktreePath: input.targetWorktreePath,
		scratchDirectoryPath: input.scratchDirectoryPath,
		now: input.now,
		expectedTaskConversationSessionId: input.expectedTaskConversationSessionId,
		expectedNativeSessionId: input.expectedNativeSessionId,
		importOwnerKey: input.importOwnerKey,
		mode: effectiveMode,
		archiveMetadata: metadata,
		archiveRelativePaths: header.files.map((file) => file.relativePath),
	});
}

export interface PeerTaskImportedSessionSummariesResult {
	sessions: Record<string, RuntimeTaskSessionSummary>;
	notices: Array<{ code: string; message: string; taskConversationSessionId?: string }>;
	mainSessionContinuation: PeerTaskClaimMainSessionContinuation;
	mainTaskConversationSessionIdBinding: string | null;
	freshMainSessionHandover: PeerTaskFreshMainSessionHandover | null;
	targetSessionIdBySourceSessionId: Record<string, string>;
	nativelyContinuedTargetSessionIds: string[];
	nativeConversationDivergences: PeerTaskClaimNativeConversationDivergence[];
}

function describeSession(summary: RuntimeTaskSessionSummary): string {
	const name = summary.taskConversationSessionMetadata?.conversationSessionName;
	return name ? `侧会话「${name}」` : `侧会话 ${summary.taskId}`;
}

export function derivePeerTaskClaimRemappedSideSessionId(claimId: string, sourceSessionId: string): string {
	const hex = createHash("sha256").update(`${claimId}:${sourceSessionId}`).digest("hex");
	return `task-conversation-session-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const PROGRESS_OUTCOME_LABEL = {
	in_progress: "进行中",
	completed: "已完成",
	abandoned: "已放弃",
	outcome_unknown: "结果未知",
} as const;

function buildFreshMainSessionHandover(
	source: RuntimeTaskSessionSummary,
	fallbackMaterial: PeerTaskMainSessionFallbackHandoverMaterial | null,
): PeerTaskFreshMainSessionHandover {
	const goal = source.agentCurrentWorkPhaseGoal ?? source.agentNativeCurrentWorkPhaseGoal ?? null;
	const material = fallbackMaterial?.sourceTaskConversationSessionId === source.taskId ? fallbackMaterial : null;
	return {
		phaseGoalText: goal?.goalText ?? null,
		recentProgressTexts: [...(source.agentWorkProgressEntries ?? [])]
			.sort((left, right) => left.updatedAt - right.updatedAt)
			.slice(-5)
			.map((entry) => `${entry.progressText}（${PROGRESS_OUTCOME_LABEL[entry.outcome]}）`),
		untransferredItemTexts: [],
		planText: material?.planText ?? null,
		lastAgentMessageText: material?.lastAgentMessageText ?? null,
	};
}

function divergenceNoticeCodeFor(divergence: PeerTaskClaimNativeConversationDivergence): string {
	return divergence.agentId === "codex" ? "codex_native_conversation_diverged" : "native_conversation_diverged";
}

export function resolvePeerTaskFormerMainTargetSessionId(input: {
	claimId: string;
	sourceSummaries: readonly RuntimeTaskSessionSummary[];
	sourceCardId: string;
	targetCardId: string;
	sourceMainTaskConversationSessionId: string;
	importedNativeConversations: readonly ImportedPeerTaskNativeConversation[];
	preserveReadOnlySummariesForDoneArchive?: boolean;
}): {
	mainIsSideSession: boolean;
	mainImportedNatively: boolean;
	mainWillWriteSummary: boolean;
	formerMainWillImport: boolean;
	formerMainNeedsRemappedSideSessionId: boolean;
	formerMainTargetSessionId: string;
} {
	const importedBySessionId = new Map(
		input.importedNativeConversations.map((conversation) => [conversation.taskConversationSessionId, conversation]),
	);
	const sourceMainId = input.sourceMainTaskConversationSessionId;
	const mainIsSideSession = sourceMainId !== input.sourceCardId;
	const mainImportedEntry = importedBySessionId.get(sourceMainId);
	const mainImportedNatively = Boolean(mainImportedEntry && mainImportedEntry.readOnlyHistoryOnly !== true);
	const mainImportedForReadOnlyArchive = Boolean(
		input.preserveReadOnlySummariesForDoneArchive &&
			(mainImportedEntry || input.sourceSummaries.some((summary) => summary.taskId === sourceMainId)),
	);
	const mainWillWriteSummary = mainImportedNatively || mainImportedForReadOnlyArchive;
	const formerMainSourceSummary = mainIsSideSession
		? input.sourceSummaries.find((summary) => summary.taskId === input.sourceCardId)
		: undefined;
	const formerMainImportedEntry = mainIsSideSession ? importedBySessionId.get(input.sourceCardId) : undefined;
	const formerMainWillImport = Boolean(
		formerMainSourceSummary && (input.preserveReadOnlySummariesForDoneArchive || Boolean(formerMainImportedEntry)),
	);
	// 当前主会话已切到侧会话且未能原生导入时，本机新主会话将占用 targetCardId；若交接前的原主会话自身已导入
	// （L3 原生续接或 L2 只读历史），给它分配不冲突的重映射侧会话 ID 保留进 Session History，而不是静默丢弃。
	const formerMainNeedsRemappedSideSessionId = mainIsSideSession && !mainWillWriteSummary && formerMainWillImport;
	const formerMainTargetSessionId = formerMainNeedsRemappedSideSessionId
		? derivePeerTaskClaimRemappedSideSessionId(input.claimId, `${input.sourceCardId}:former-main`)
		: input.targetCardId;
	return {
		mainIsSideSession,
		mainImportedNatively,
		mainWillWriteSummary,
		formerMainWillImport,
		formerMainNeedsRemappedSideSessionId,
		formerMainTargetSessionId,
	};
}

// 来源会话摘要 → 本机会话摘要。纯函数：映射会话 ID、改写路径、清掉进程期字段，facet 写完整的 idle 三元组，
// 保留可信历史推进/交棒时间，冷导入时可选强制写入 restorationContinuationGuardState。
export function buildPeerTaskImportedSessionSummaries(input: {
	claimId: string;
	sourceSummaries: readonly RuntimeTaskSessionSummary[];
	sourceCardId: string;
	targetCardId: string;
	sourceMainTaskConversationSessionId: string;
	targetWorktreePath: string;
	importedNativeConversations: readonly ImportedPeerTaskNativeConversation[];
	nativeConversationFailureReasonBySessionId: ReadonlyMap<string, string>;
	nativeConversationDivergencesBySessionId?: ReadonlyMap<string, PeerTaskClaimNativeConversationDivergence>;
	isSessionIdOccupiedByAnotherTask: (sessionId: string) => boolean;
	tightenTaskAgentPermissionMode: (mode: RuntimeTaskAgentPermissionMode) => RuntimeTaskAgentPermissionMode;
	mainSessionFallbackHandoverMaterial?: PeerTaskMainSessionFallbackHandoverMaterial | null;
	importedTurnCheckpointCommitsBySourceSessionId?: PeerTaskImportedTurnCheckpointCommits;
	// 冷导入（importOfflineCapsule）强制开启：写入 restored_agent_conversation_waiting_for_explicit_user_input，
	// 防止任何队列/自动恢复在用户显式交互前擅自拉起 Agent。
	armRestorationContinuationGuardOnImportedSummaries?: boolean;
	// Done 只读归档场景：允许无工作树、无原生续接会话仍保留只读摘要（供 Done 只读工作台浏览历史/进展）。
	preserveReadOnlySummariesForDoneArchive?: boolean;
	registry?: HarnessPortabilityAdapterRegistry;
	now: number;
}): PeerTaskImportedSessionSummariesResult {
	const importedBySessionId = new Map(
		input.importedNativeConversations.map((conversation) => [conversation.taskConversationSessionId, conversation]),
	);
	const importedTranscriptPathByNativeId = new Map(
		input.importedNativeConversations.map((conversation) => [
			conversation.identity.nativeSessionId,
			conversation.identity.transcriptPath,
		]),
	);
	const sourceMainId = input.sourceMainTaskConversationSessionId;
	const { mainIsSideSession, mainWillWriteSummary, formerMainWillImport, formerMainTargetSessionId } =
		resolvePeerTaskFormerMainTargetSessionId(input);

	const targetIdBySourceId = new Map<string, string>([[input.sourceCardId, formerMainTargetSessionId]]);
	for (const source of input.sourceSummaries) {
		if (source.taskId !== input.sourceCardId) {
			targetIdBySourceId.set(
				source.taskId,
				input.isSessionIdOccupiedByAnotherTask(source.taskId)
					? derivePeerTaskClaimRemappedSideSessionId(input.claimId, source.taskId)
					: source.taskId,
			);
		}
	}
	const mapSessionId = (sessionId: string) =>
		sessionId === sourceMainId && !mainWillWriteSummary
			? input.targetCardId
			: (targetIdBySourceId.get(sessionId) ?? sessionId);
	const targetMainId = mainWillWriteSummary && mainIsSideSession ? mapSessionId(sourceMainId) : input.targetCardId;
	const willImport = (source: RuntimeTaskSessionSummary) => {
		if (source.taskId === sourceMainId) return mainWillWriteSummary;
		if (mainIsSideSession && source.taskId === input.sourceCardId) return formerMainWillImport;
		return true;
	};
	const importedSourceIds = new Set(input.sourceSummaries.filter(willImport).map((source) => source.taskId));
	const reportRoutableSourceIds = new Set(
		input.sourceSummaries
			.filter(
				(source) =>
					importedSourceIds.has(source.taskId) &&
					importedBySessionId.get(source.taskId)?.readOnlyHistoryOnly !== true,
			)
			.map((source) => source.taskId),
	);
	const sessions: Record<string, RuntimeTaskSessionSummary> = {};
	const notices: PeerTaskImportedSessionSummariesResult["notices"] = [];
	let mainSessionContinuation: PeerTaskImportedSessionSummariesResult["mainSessionContinuation"] = "no_session";
	let freshMainSessionHandover: PeerTaskFreshMainSessionHandover | null = null;

	for (const source of input.sourceSummaries) {
		const isMain = source.taskId === sourceMainId;
		const imported = importedBySessionId.get(source.taskId);
		const importedNatively = Boolean(imported && imported.readOnlyHistoryOnly !== true);
		const hadNativeConversation = Boolean(source.agentId && source.agentNativeConversationSessionIdentity);
		const failureReason =
			input.nativeConversationFailureReasonBySessionId.get(source.taskId) ??
			forecastPeerTaskSessionContinuation(source, input.registry).reason;
		const divergence = input.nativeConversationDivergencesBySessionId?.get(source.taskId);

		if (isMain && !mainWillWriteSummary) {
			if (divergence) {
				mainSessionContinuation = "no_session";
				notices.push({
					code: divergenceNoticeCodeFor(divergence),
					message: `主会话原生对话与本机同 UUID 副本存在真实分叉，已保留现场并等待人工或 Agent 处置（未静默降级为全新空白会话）：${divergence.summaryMessage}`,
					taskConversationSessionId: source.taskId,
				});
			} else if (imported?.readOnlyHistoryOnly) {
				// L2 只读降级：主会话本身以全新会话附带交接材料启动，同时另存一条只读 `former_main` 会话摘要绑定该转录，
				// 让 Sessions 面板与文档阅读器无需额外改动即可直接浏览 L2（如 Kimi）的完整历史。
				mainSessionContinuation = "fresh_session";
				freshMainSessionHandover = buildFreshMainSessionHandover(
					source,
					input.mainSessionFallbackHandoverMaterial ?? null,
				);
				const readOnlyArchiveSessionId = derivePeerTaskClaimRemappedSideSessionId(
					input.claimId,
					`${source.taskId}:l2-readonly-history`,
				);
				const trustedActivityObservation = resolveLastEffectiveAgentConversationActivityObservation(source);
				const trustedUserHandoffObservation = resolveLastAgentConversationUserHandoffObservation(source);
				const readOnlyCandidate: z.input<typeof runtimeTaskSessionSummarySchema> = {
					taskId: readOnlyArchiveSessionId,
					mode: source.mode ?? null,
					agentId: source.agentId,
					workspacePath: input.targetWorktreePath,
					pid: null,
					startedAt: null,
					updatedAt: input.now,
					lastOutputAt: null,
					reviewReason: null,
					exitCode: null,
					lastHookAt: null,
					latestHookActivity: null,
					turnOwner: null,
					liveness: "none",
					userTurnKind: null,
					restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input",
					...(trustedActivityObservation
						? { lastEffectiveAgentConversationActivityObservation: trustedActivityObservation }
						: {}),
					...(trustedUserHandoffObservation
						? { lastAgentConversationUserHandoffObservation: trustedUserHandoffObservation }
						: {}),
					agentNativeConversationSessionIdentity: imported.identity,
					taskConversationSessionMetadata: {
						workspaceTaskId: input.targetCardId,
						taskConversationSessionRole: "task_collaborator",
						taskConversationSessionRoleAtCreation: "main",
						taskConversationSessionHasHeldMainResponsibility: true,
						taskConversationSessionContextSource: "main",
						parentTaskConversationSessionId: null,
						mainSessionOriginTurnNumber: null,
						mainSessionOriginUserMessagePreview: null,
						latestUserMessagePreview: source.taskConversationSessionMetadata?.latestUserMessagePreview ?? null,
					},
				};
				const parsedReadOnly = runtimeTaskSessionSummarySchema.safeParse(readOnlyCandidate);
				if (parsedReadOnly.success) {
					sessions[readOnlyArchiveSessionId] = parsedReadOnly.data;
				}
				notices.push({
					code: "main_session_read_only_history_preserved",
					message: `主会话（${source.agentId ?? "unknown"}）为 L2 只读历史迁移：只读转录已保留在 ${imported.identity.transcriptPath ?? "本机只读目录"}（并挂载为只读历史会话 ${readOnlyArchiveSessionId} 供阅读器查阅），下次启动将以全新会话附带交接材料继续。`,
					taskConversationSessionId: source.taskId,
				});
			} else if (source.agentId) {
				mainSessionContinuation = "fresh_session";
				freshMainSessionHandover = buildFreshMainSessionHandover(
					source,
					input.mainSessionFallbackHandoverMaterial ?? null,
				);
				notices.push({
					code: "main_session_starts_fresh",
					message: `主会话的原生对话没有迁过来，下次启动是全新会话（阶段目标、最近进展、计划正文与最后一条回复随启动说明交给新会话）：${failureReason}`,
					taskConversationSessionId: source.taskId,
				});
			}
			continue;
		}
		if (!willImport(source)) {
			if (hadNativeConversation) {
				notices.push({
					code: divergence ? divergenceNoticeCodeFor(divergence) : "former_main_session_not_transferred",
					message: divergence
						? `交接之前的主会话原生对话与本机同 UUID 副本存在真实分叉，已保留现场：${divergence.summaryMessage}`
						: `交接之前的主会话没有迁过来：${failureReason}`,
					taskConversationSessionId: source.taskId,
				});
			}
			continue;
		}
		if (!imported && hadNativeConversation && !input.preserveReadOnlySummariesForDoneArchive) {
			notices.push({
				code: divergence ? divergenceNoticeCodeFor(divergence) : "side_session_metadata_only",
				message: divergence
					? `${describeSession(source)}的原生对话与本机同 UUID 副本存在真实分叉，已保留现场并等待处置：${divergence.summaryMessage}`
					: `${describeSession(source)}的原生对话没有迁过来，只保留了元数据与进展，不能恢复：${failureReason}`,
				taskConversationSessionId: source.taskId,
			});
		} else if (imported?.readOnlyHistoryOnly && !isMain && !input.preserveReadOnlySummariesForDoneArchive) {
			notices.push({
				code: "side_session_read_only_history_preserved",
				message: `${describeSession(source)}为 L2 只读历史迁移：只读转录已保留在 ${imported.identity.transcriptPath ?? "本机只读目录"} 供阅读器查阅，不支持原生续接。`,
				taskConversationSessionId: source.taskId,
			});
		}

		const isFormerMain = mainIsSideSession && source.taskId === input.sourceCardId;
		const targetSessionId = isMain ? targetMainId : mapSessionId(source.taskId);
		const mapReference = (sessionId: string | undefined) => (sessionId ? mapSessionId(sessionId) : undefined);
		const metadata = source.taskConversationSessionMetadata;
		const reportTarget = metadata?.defaultReportTargetTaskConversationSessionId;
		// L2 只读历史绝不保留独立启动设置（防被切主候选或侧会话恢复误当成可原生续接会话）；
		// 原生可续接的原主会话若历史摘要缺少独立启动设置，则按其自身通道与最保守权限档补齐最小启动设置，避免阻塞切主回切。
		const resolvedLaunchSettings: RuntimeTaskConversationSessionMetadata["taskConversationSessionLaunchSettings"] =
			imported?.readOnlyHistoryOnly
				? undefined
				: metadata?.taskConversationSessionLaunchSettings
					? {
							...metadata.taskConversationSessionLaunchSettings,
							taskAgentPermissionMode: input.tightenTaskAgentPermissionMode(
								metadata.taskConversationSessionLaunchSettings.taskAgentPermissionMode,
							),
						}
					: isFormerMain && importedNatively
						? {
								taskAgentPermissionMode: input.tightenTaskAgentPermissionMode("ask_for_every_tool_use"),
								sessionTransport: resolveRuntimeAgentSessionTransportFromSummary(source),
							}
						: undefined;
		const mappedMetadata: RuntimeTaskConversationSessionMetadata | undefined = metadata
			? {
					...metadata,
					workspaceTaskId: input.targetCardId,
					...(isMain && mainIsSideSession
						? {
								taskConversationSessionRole: "main" as const,
								taskConversationSessionHasHeldMainResponsibility: true,
							}
						: isFormerMain || (!isMain && metadata.taskConversationSessionRole === "main")
							? {
									taskConversationSessionRole:
										metadata.taskConversationSessionRole === "main"
											? ("task_collaborator" as const)
											: metadata.taskConversationSessionRole,
									taskConversationSessionRoleAtCreation:
										metadata.taskConversationSessionRoleAtCreation ?? (isFormerMain ? "main" : undefined),
									taskConversationSessionHasHeldMainResponsibility: true,
								}
							: {}),
					sideSessionOriginMainSessionId: mapReference(metadata.sideSessionOriginMainSessionId),
					sideSessionOriginMainTranscriptPath: metadata.sideSessionOriginMainNativeSessionId
						? (importedTranscriptPathByNativeId.get(metadata.sideSessionOriginMainNativeSessionId) ?? undefined)
						: undefined,
					creatorTaskConversationSessionId: mapReference(metadata.creatorTaskConversationSessionId),
					creatorNativeConversationSessionIdentity: metadata.creatorNativeConversationSessionIdentity
						? {
								...metadata.creatorNativeConversationSessionIdentity,
								transcriptPath:
									importedTranscriptPathByNativeId.get(
										metadata.creatorNativeConversationSessionIdentity.nativeSessionId,
									) ?? null,
							}
						: undefined,
					contextSourceTaskConversationSessionId: mapReference(metadata.contextSourceTaskConversationSessionId),
					contextSourceNativeSessionIdentity: metadata.contextSourceNativeSessionIdentity
						? {
								...metadata.contextSourceNativeSessionIdentity,
								transcriptPath:
									importedTranscriptPathByNativeId.get(
										metadata.contextSourceNativeSessionIdentity.nativeSessionId,
									) ?? null,
							}
						: undefined,
					defaultReportTargetTaskConversationSessionId:
						reportTarget === undefined
							? undefined
							: reportRoutableSourceIds.has(reportTarget)
								? mapSessionId(reportTarget)
								: targetMainId,
					parentTaskConversationSessionId: metadata.parentTaskConversationSessionId
						? mapSessionId(metadata.parentTaskConversationSessionId)
						: null,
					taskAutomationSuspendedForMainSessionHandover: undefined,
					taskConversationSessionLaunchSettings: resolvedLaunchSettings,
				}
			: isFormerMain
				? {
						workspaceTaskId: input.targetCardId,
						taskConversationSessionRole: "task_collaborator",
						taskConversationSessionRoleAtCreation: "main",
						taskConversationSessionHasHeldMainResponsibility: true,
						taskConversationSessionContextSource: "main",
						parentTaskConversationSessionId: null,
						mainSessionOriginTurnNumber: null,
						mainSessionOriginUserMessagePreview: null,
						latestUserMessagePreview: null,
						...(resolvedLaunchSettings ? { taskConversationSessionLaunchSettings: resolvedLaunchSettings } : {}),
					}
				: undefined;
		const reownedToTargetSession = <T extends { owningKanbanTaskConversationSessionId: string }>(value: T): T =>
			value.owningKanbanTaskConversationSessionId === source.taskId
				? { ...value, owningKanbanTaskConversationSessionId: targetSessionId }
				: value;
		const carriedTurnCheckpoints = importedNatively
			? carryImportedTurnCheckpointsForTargetSession({
					source,
					importedCommitsByTurn: input.importedTurnCheckpointCommitsBySourceSessionId?.get(source.taskId),
					targetSessionId,
				})
			: null;
		const recordedWorkingDirectories = imported
			? [
					...new Set([
						...(source.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances ??
							[]),
						...(source.workspacePath ? [source.workspacePath] : []),
					]),
				]
					.filter((path) => path !== input.targetWorktreePath)
					.slice(-16)
			: [];

		// 保留来源摘要中经校验的可信历史活动与交棒观测（绝不保留启发式输出或进程期空闲回收起点）。
		const trustedActivityObservation = resolveLastEffectiveAgentConversationActivityObservation(source);
		const trustedUserHandoffObservation = resolveLastAgentConversationUserHandoffObservation(source);
		// 原生续接导入或保留了只读历史（Done 归档 / 活跃任务 L2 只读侧会话）均保留 agentId，避免出现 agentId=null 却带非空原生身份。
		const shouldRetainAgentId =
			importedNatively ||
			Boolean(imported?.readOnlyHistoryOnly) ||
			(input.preserveReadOnlySummariesForDoneArchive === true && Boolean(imported));
		const shouldArmRestorationGuard =
			Boolean(input.armRestorationContinuationGuardOnImportedSummaries) || Boolean(imported?.readOnlyHistoryOnly);

		const candidate: z.input<typeof runtimeTaskSessionSummarySchema> = {
			taskId: targetSessionId,
			mode: source.mode ?? null,
			agentId: shouldRetainAgentId ? source.agentId : null,
			workspacePath: input.targetWorktreePath,
			pid: null,
			startedAt: null,
			updatedAt: input.now,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: null,
			liveness: "none",
			userTurnKind: null,
			...(shouldArmRestorationGuard
				? {
						restorationContinuationGuardState:
							"restored_agent_conversation_waiting_for_explicit_user_input" as const,
					}
				: {}),
			...(trustedActivityObservation
				? { lastEffectiveAgentConversationActivityObservation: trustedActivityObservation }
				: {}),
			...(trustedUserHandoffObservation
				? { lastAgentConversationUserHandoffObservation: trustedUserHandoffObservation }
				: {}),
			...(source.sessionTransport ? { sessionTransport: source.sessionTransport } : {}),
			...(source.taskConversationMode ? { taskConversationMode: source.taskConversationMode } : {}),
			...(source.agentCurrentWorkPhaseGoal
				? { agentCurrentWorkPhaseGoal: reownedToTargetSession(source.agentCurrentWorkPhaseGoal) }
				: {}),
			...(source.agentWorkProgressEntries
				? { agentWorkProgressEntries: source.agentWorkProgressEntries.map(reownedToTargetSession) }
				: {}),
			...(source.agentNativeCurrentWorkPhaseGoal
				? { agentNativeCurrentWorkPhaseGoal: reownedToTargetSession(source.agentNativeCurrentWorkPhaseGoal) }
				: {}),
			...(source.agentCurrentWorkPhaseGoalInvalidatedAt !== undefined
				? { agentCurrentWorkPhaseGoalInvalidatedAt: source.agentCurrentWorkPhaseGoalInvalidatedAt }
				: {}),
			...(mappedMetadata ? { taskConversationSessionMetadata: mappedMetadata } : {}),
			...(imported ? { agentNativeConversationSessionIdentity: imported.identity } : {}),
			...(carriedTurnCheckpoints ?? {}),
			...(imported?.codexConversationStorageHomeDirectoryPath
				? { codexConversationStorageHomeDirectoryPath: imported.codexConversationStorageHomeDirectoryPath }
				: {}),
			...(recordedWorkingDirectories.length
				? {
						agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances:
							recordedWorkingDirectories,
					}
				: {}),
			...(source.schemaVersion !== undefined ? { schemaVersion: source.schemaVersion } : {}),
		};
		const parsed = runtimeTaskSessionSummarySchema.safeParse(candidate);
		if (!parsed.success) {
			notices.push({
				code: isMain ? "main_session_summary_not_transferred" : "side_session_not_transferred",
				message: `${isMain ? "主会话" : describeSession(source)}的摘要格式无法导入，没有迁过来。`,
				taskConversationSessionId: source.taskId,
			});
			if (isMain) mainSessionContinuation = "fresh_session";
			continue;
		}
		sessions[targetSessionId] = parsed.data;
		if (isMain) {
			mainSessionContinuation = importedNatively ? "native_resume" : "no_session";
		}
	}

	if (freshMainSessionHandover) {
		freshMainSessionHandover.untransferredItemTexts = notices
			.filter((notice) => notice.code !== "main_session_starts_fresh")
			.map((notice) => notice.message.slice(0, 400))
			.slice(0, 5);
	}
	return {
		sessions,
		notices,
		mainSessionContinuation,
		mainTaskConversationSessionIdBinding:
			mainWillWriteSummary && mainIsSideSession && sessions[targetMainId] ? targetMainId : null,
		freshMainSessionHandover,
		// 交接过的主会话没能导入时，本机的主会话是卡 ID 上的全新会话：属于来源主会话的附属内容（含 findings）跟着它走，
		// 即使来源主会话摘要本身缺失或解析失败也补齐映射键，避免 findings 导入时找不到目标会话被静默丢弃。
		targetSessionIdBySourceSessionId: {
			...Object.fromEntries(
				[...targetIdBySourceId].map(([sourceId, targetId]) => [
					sourceId,
					sourceId === sourceMainId && !mainWillWriteSummary ? input.targetCardId : targetId,
				]),
			),
			...(!mainWillWriteSummary ? { [sourceMainId]: input.targetCardId } : {}),
		},
		// 摘要没写成的会话（格式无法导入）或仅 L2 只读历史的会话在本机不算原生续接：迁来的 checkpoint 不能发布给它。
		nativelyContinuedTargetSessionIds: [...importedBySessionId.entries()]
			.filter(([sourceId, entry]) => importedSourceIds.has(sourceId) && entry.readOnlyHistoryOnly !== true)
			.map(([sourceId]) => mapSessionId(sourceId))
			.filter((targetSessionId) => sessions[targetSessionId] !== undefined),
		nativeConversationDivergences: [...(input.nativeConversationDivergencesBySessionId?.values() ?? [])],
	};
}
