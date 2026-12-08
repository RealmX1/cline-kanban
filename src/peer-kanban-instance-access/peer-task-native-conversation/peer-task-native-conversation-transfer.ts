// 跨实例认领的会话材料：原生对话（Claude、Codex）的导出与导入，以及会话摘要改写成本机形态。
//
// 设计要点（M2 探针，2026-11-28）：
// - 设备之间用户名、HOME 与工作树路径一般不同，所以按「路径不同」设计。Claude 的转录放进 B 工作树对应的编码目录、
//   Codex 的会话族导入 B 的受管 home 之后，两家都能在 B 的工作树里按原生 ID 续接，不改写转录。
// - B 侧的会话摘要写成「运行时重启后」的形态：没有活进程、facet 为 idle、原生身份指向本机路径。续接交给现有链路：
//   用户打开任务时前端自动续跑，adapter 按原生 ID 寻址（Claude `--resume <id>`、Codex `resume <id>`）。
// - 不能原生续接的会话（其他 agent、导出或导入失败）：主会话只保留进展与阶段目标，下次启动是全新会话；侧会话不导入。
//   原因逐条进提示，不静默降级。

import { createHash } from "node:crypto";
import { lstat, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { encodeClaudeProjectDirectoryName } from "../../agent-session-history/bounded-agent-transcript-reader";
import {
	codexCrossInstanceConversationFamilyDescriptorSchema,
	exportStoppedCodexConversationFamilyIntoStagingHome,
	importCodexConversationFamilyFromStagingHome,
	isCodexStagingHomeRelativePathPartOfConversationMaterial,
} from "../../codex-conversation-storage/codex-conversation-storage-cross-instance-transfer";
import {
	prepareManagedCodexConversationStorageHome,
	resolveRecordedCodexConversationHome,
	resolveUserCodexHomeDirectoryPath,
} from "../../codex-conversation-storage/codex-conversation-storage-home";
import {
	type RuntimeAgentNativeConversationSessionIdentity,
	type RuntimeTaskAgentPermissionMode,
	type RuntimeTaskConversationSessionMetadata,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../../core/api-contract";
import type { PeerTaskClaimMainSessionContinuation } from "../../core/peer-task-claim-contract";
import type {
	PeerTaskClaimNativeConversationDivergence,
	PeerTaskFreshMainSessionHandover,
} from "../../core/peer-task-claim-local-contract";
import type { PeerTaskPortableArchiveCompressionEncoding } from "../../core/peer-task-claim-protocol-contract";
import { isPathExcludedByMigrationCoveragePolicy } from "../migration-coverage-exclusion-policy";
import type { PeerTaskMainSessionFallbackHandoverMaterial } from "./peer-task-main-session-fallback-handover-material";
import {
	carryImportedTurnCheckpointsForTargetSession,
	type PeerTaskImportedTurnCheckpointCommits,
} from "./peer-task-turn-checkpoint-transfer";
import {
	extractPortableFileSetArchive,
	listRegularFilesUnderDirectory,
	readPortableFileSetArchiveHeader,
	writePortableFileSetArchive,
} from "./portable-file-set-archive";

const nativeSessionIdSchema = z.string().uuid();

export const peerTaskNativeConversationArchiveMetadataSchema = z.discriminatedUnion("agentId", [
	z
		.object({
			schemaVersion: z.literal(1),
			agentId: z.literal("claude"),
			taskConversationSessionId: z.string().min(1),
			// 当同一原生 UUID 被多个看板会话共用时记录全部关联会话 ID（旧端未声明支持时不写入，保持 strict 兼容）。
			sharedTaskConversationSessionIds: z.array(z.string().min(1)).min(2).max(200).optional(),
			nativeSessionId: nativeSessionIdSchema,
		})
		.strict(),
	z
		.object({
			schemaVersion: z.literal(1),
			agentId: z.literal("codex"),
			taskConversationSessionId: z.string().min(1),
			sharedTaskConversationSessionIds: z.array(z.string().min(1)).min(2).max(200).optional(),
			nativeSessionId: nativeSessionIdSchema,
			family: codexCrossInstanceConversationFamilyDescriptorSchema,
		})
		.strict(),
]);
export type PeerTaskNativeConversationArchiveMetadata = z.infer<typeof peerTaskNativeConversationArchiveMetadataSchema>;

const NATIVELY_TRANSFERABLE_AGENT_IDS = new Set(["claude", "codex"]);

export type PeerTaskSessionContinuationForecast =
	| { expectedContinuation: "native_resume"; reason: string }
	| { expectedContinuation: "fresh_session"; reason: string };

// 预检逐会话报出续接方式。只看摘要上已有的事实，不读转录：真正能不能迁，冻结时导出才知道，失败也会逐条说明。
export function forecastPeerTaskSessionContinuation(
	summary: RuntimeTaskSessionSummary,
): PeerTaskSessionContinuationForecast {
	const identity = summary.agentNativeConversationSessionIdentity;
	if (!summary.agentId || !identity)
		return { expectedContinuation: "fresh_session", reason: "这个会话还没有可续接的原生对话。" };
	if (!NATIVELY_TRANSFERABLE_AGENT_IDS.has(summary.agentId) || identity.sourceAgentId !== summary.agentId)
		return {
			expectedContinuation: "fresh_session",
			reason: `${summary.agentId} 的原生对话暂不支持跨实例迁移，到本机后以全新会话开始（进展与阶段目标保留）。`,
		};
	if (!nativeSessionIdSchema.safeParse(identity.nativeSessionId).success)
		return { expectedContinuation: "fresh_session", reason: "原生会话 ID 格式无法识别。" };
	return {
		expectedContinuation: "native_resume",
		reason: "迁移原生转录，到本机后按原生身份续接；工作目录不同不影响续接。",
	};
}

async function isRegularFile(path: string) {
	try {
		return (await lstat(path)).isFile();
	} catch {
		return false;
	}
}

// 与 Claude CLI 同口径：设置了 CLAUDE_CONFIG_DIR 时会话存放在它下面（Kanban 启动的 Claude 继承 runtime 的环境）。
function claudeProjectsDirectoryPath() {
	return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "projects");
}

// 同名附属目录（子 agent、工具结果）只认真实目录：它若是软链，跟进去会把会话目录之外的文件当成材料。
async function listClaudeCompanionFiles(projectDirectory: string, nativeSessionId: string) {
	const companionDirectory = join(projectDirectory, nativeSessionId);
	try {
		if (!(await lstat(companionDirectory)).isDirectory()) return [];
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return (await listRegularFilesUnderDirectory(companionDirectory))
		.filter(
			(relativePath) =>
				!isPathExcludedByMigrationCoveragePolicy(relativePath, { excludeRebuildableDependencies: false }),
		)
		.map((relativePath) => `${nativeSessionId}/${relativePath}`);
}

async function resolveClaudeSourceProjectDirectory(input: {
	nativeSessionId: string;
	transcriptPath: string | null;
	worktreePath: string;
}) {
	const fileName = `${input.nativeSessionId}.jsonl`;
	// hook 报来的转录路径优先；它不对（例如会话被 /background 搬走过）时退回按工作目录编码的位置。
	if (
		input.transcriptPath &&
		basename(input.transcriptPath) === fileName &&
		(await isRegularFile(input.transcriptPath))
	)
		return dirname(input.transcriptPath);
	const candidate = join(
		claudeProjectsDirectoryPath(),
		encodeClaudeProjectDirectoryName(await realpath(input.worktreePath)),
	);
	if (await isRegularFile(join(candidate, fileName))) return candidate;
	throw new Error("没找到这个 Claude 会话的原生转录。");
}

// 一个 Claude 会话的转录文件：主转录加同名目录里的子 agent 转录（与随认领导出的范围一致）。找不到时返回空数组。
export async function listClaudeSourceConversationTranscriptFilePaths(input: {
	nativeSessionId: string;
	transcriptPath: string | null;
	worktreePath: string;
}): Promise<string[]> {
	const projectDirectory = await resolveClaudeSourceProjectDirectory(input).catch(() => null);
	if (!projectDirectory) return [];
	const companions = await listClaudeCompanionFiles(projectDirectory, input.nativeSessionId).catch(() => []);
	return [
		join(projectDirectory, `${input.nativeSessionId}.jsonl`),
		...companions
			.filter((relativePath) => relativePath.endsWith(".jsonl"))
			.map((relativePath) => join(projectDirectory, ...relativePath.split("/"))),
	];
}

// A 侧：把一个会话的原生对话写成文件集材料。抛错由调用方记成「该会话 fallback 成全新会话」的提示，不拦认领。
export async function exportPeerTaskNativeConversationArchive(input: {
	summary: RuntimeTaskSessionSummary;
	worktreePath: string;
	outputPath: string;
	scratchDirectoryPath: string;
	sharedTaskConversationSessionIds?: readonly string[];
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
}): Promise<{ metadata: PeerTaskNativeConversationArchiveMetadata; byteLength: number }> {
	const forecast = forecastPeerTaskSessionContinuation(input.summary);
	const identity = input.summary.agentNativeConversationSessionIdentity;
	if (forecast.expectedContinuation !== "native_resume" || !identity) throw new Error(forecast.reason);
	const nativeSessionId = nativeSessionIdSchema.parse(identity.nativeSessionId);
	const uniqueSharedIds =
		input.sharedTaskConversationSessionIds && input.sharedTaskConversationSessionIds.length > 1
			? [...new Set([input.summary.taskId, ...input.sharedTaskConversationSessionIds])]
			: undefined;
	if (input.summary.agentId === "claude") {
		const projectDirectory = await resolveClaudeSourceProjectDirectory({
			nativeSessionId,
			transcriptPath: identity.transcriptPath,
			worktreePath: input.worktreePath,
		});
		// 子 agent 与工具结果在同名目录里，随主转录一起迁。
		const companionFiles = await listClaudeCompanionFiles(projectDirectory, nativeSessionId);
		const metadata = peerTaskNativeConversationArchiveMetadataSchema.parse({
			schemaVersion: 1,
			agentId: "claude",
			taskConversationSessionId: input.summary.taskId,
			...(uniqueSharedIds && uniqueSharedIds.length > 1
				? { sharedTaskConversationSessionIds: uniqueSharedIds }
				: {}),
			nativeSessionId,
		});
		const written = await writePortableFileSetArchive({
			outputPath: input.outputPath,
			metadata,
			files: [`${nativeSessionId}.jsonl`, ...companionFiles].map((relativePath) => ({
				relativePath,
				sourcePath: join(projectDirectory, ...relativePath.split("/")),
			})),
			archiveFormatVersion: input.archiveFormatVersion,
			compressionEncoding: input.compressionEncoding,
		});
		return { metadata, byteLength: written.byteLength };
	}
	const sourceHomeDirectoryPath = resolveRecordedCodexConversationHome({
		codexConversationStorageHomeDirectoryPath: input.summary.codexConversationStorageHomeDirectoryPath,
		transcriptPath: identity.transcriptPath,
		environment: process.env,
		workingDirectoryPath: input.worktreePath,
	});
	const stagingHomeDirectoryPath = join(input.scratchDirectoryPath, `codex-staging-${nativeSessionId}`);
	const exported = await exportStoppedCodexConversationFamilyIntoStagingHome({
		sourceHomeDirectoryPath,
		nativeSessionId,
		stagingHomeDirectoryPath,
		scratchDirectoryPath: join(input.scratchDirectoryPath, `codex-export-${nativeSessionId}`),
	});
	const metadata = peerTaskNativeConversationArchiveMetadataSchema.parse({
		schemaVersion: 1,
		agentId: "codex",
		taskConversationSessionId: input.summary.taskId,
		...(uniqueSharedIds && uniqueSharedIds.length > 1 ? { sharedTaskConversationSessionIds: uniqueSharedIds } : {}),
		nativeSessionId,
		family: exported.descriptor,
	});
	const files = (await listRegularFilesUnderDirectory(stagingHomeDirectoryPath)).filter(
		isCodexStagingHomeRelativePathPartOfConversationMaterial,
	);
	const written = await writePortableFileSetArchive({
		outputPath: input.outputPath,
		metadata,
		files: files.map((relativePath) => ({
			relativePath,
			sourcePath: join(stagingHomeDirectoryPath, ...relativePath.split("/")),
		})),
		archiveFormatVersion: input.archiveFormatVersion,
		compressionEncoding: input.compressionEncoding,
	});
	return { metadata, byteLength: written.byteLength };
}

export interface ImportedPeerTaskNativeConversation {
	taskConversationSessionId: string;
	agentId: "claude" | "codex";
	identity: RuntimeAgentNativeConversationSessionIdentity;
	codexConversationStorageHomeDirectoryPath?: string;
}

// B 侧：把文件集材料落到本机原生存储。目标已有内容不同的同 ID 对话时拒绝，调用方让该会话 fallback 成全新会话。
export async function importPeerTaskNativeConversationArchive(input: {
	archivePath: string;
	targetWorktreePath: string;
	scratchDirectoryPath: string;
	now: number;
	// 交叉核验：材料清单上的会话标签、来源摘要上的原生 ID 必须与归档内部描述一致。
	expectedTaskConversationSessionId: string;
	expectedNativeSessionId: string;
	// Codex 导入的归属标记（认领的 claimId）：中断后的重放能认出是自己写下的。
	importOwnerKey: string;
}): Promise<ImportedPeerTaskNativeConversation> {
	const { header } = await readPortableFileSetArchiveHeader(input.archivePath);
	const metadata = peerTaskNativeConversationArchiveMetadataSchema.parse(header.metadata);
	const sessionIdMatches =
		metadata.taskConversationSessionId === input.expectedTaskConversationSessionId ||
		(metadata.sharedTaskConversationSessionIds?.includes(input.expectedTaskConversationSessionId) ?? false);
	if (!sessionIdMatches || metadata.nativeSessionId !== input.expectedNativeSessionId)
		throw new Error("会话材料的身份与清单或来源摘要不一致。");
	if (metadata.agentId === "claude") {
		const projectDirectory = join(
			claudeProjectsDirectoryPath(),
			encodeClaudeProjectDirectoryName(await realpath(input.targetWorktreePath)),
		);
		const allowed = (relativePath: string) =>
			relativePath === `${metadata.nativeSessionId}.jsonl` ||
			relativePath.startsWith(`${metadata.nativeSessionId}/`);
		if (!header.files.every((file) => allowed(file.relativePath)))
			throw new Error("Claude 会话材料里有不属于这个会话的文件。");
		if (!header.files.some((file) => file.relativePath === `${metadata.nativeSessionId}.jsonl`))
			throw new Error("Claude 会话材料里缺少主转录。");
		await extractPortableFileSetArchive({
			archivePath: input.archivePath,
			targetRootDirectoryPath: projectDirectory,
		});
		return {
			taskConversationSessionId: input.expectedTaskConversationSessionId,
			agentId: "claude",
			identity: {
				sourceAgentId: "claude",
				nativeSessionId: metadata.nativeSessionId,
				transcriptPath: join(projectDirectory, `${metadata.nativeSessionId}.jsonl`),
				observedAt: input.now,
			},
		};
	}
	if (!header.files.every((file) => isCodexStagingHomeRelativePathPartOfConversationMaterial(file.relativePath)))
		throw new Error("Codex 会话材料里有不属于会话存储的文件。");
	if (metadata.family.rootNativeSessionId !== metadata.nativeSessionId)
		throw new Error("Codex 会话族描述的根会话与归档身份不一致。");
	const stagingHomeDirectoryPath = join(input.scratchDirectoryPath, `codex-staging-${metadata.nativeSessionId}`);
	// 每次都从空目录解包：上一轮导入会原地改写暂存库（rollout_path），留着它重放会被当成内容不同而拒绝。
	await rm(stagingHomeDirectoryPath, { recursive: true, force: true });
	await extractPortableFileSetArchive({
		archivePath: input.archivePath,
		targetRootDirectoryPath: stagingHomeDirectoryPath,
	});
	// 一律导入看板受管的 Codex 目录，不写用户原生的 ~/.codex（会话存储与原生配置分开）。
	const targetHomeDirectoryPath = await prepareManagedCodexConversationStorageHome(
		resolveUserCodexHomeDirectoryPath(process.env, input.targetWorktreePath),
	);
	const imported = await importCodexConversationFamilyFromStagingHome({
		stagingHomeDirectoryPath,
		descriptor: metadata.family,
		targetHomeDirectoryPath,
		scratchDirectoryPath: join(input.scratchDirectoryPath, `codex-import-${metadata.nativeSessionId}`),
		importOwnerKey: input.importOwnerKey,
	});
	return {
		taskConversationSessionId: input.expectedTaskConversationSessionId,
		agentId: "codex",
		identity: {
			sourceAgentId: "codex",
			nativeSessionId: metadata.nativeSessionId,
			transcriptPath: imported.rootTranscriptPath,
			observedAt: input.now,
		},
		codexConversationStorageHomeDirectoryPath: targetHomeDirectoryPath,
	};
}

export interface PeerTaskImportedSessionSummariesResult {
	sessions: Record<string, RuntimeTaskSessionSummary>;
	notices: Array<{ code: string; message: string; taskConversationSessionId?: string }>;
	mainSessionContinuation: PeerTaskClaimMainSessionContinuation;
	// 来源交接过主会话（主会话绑在侧会话上）、且那个会话原生续接时，本机卡要写的 mainTaskConversationSessionId。
	mainTaskConversationSessionIdBinding: string | null;
	freshMainSessionHandover: PeerTaskFreshMainSessionHandover | null;
	// 来源会话 ID → 本机会话 ID（主会话随卡换号、撞号的侧会话换确定 ID）。附属存储（prompts、findings……）按它改写。
	targetSessionIdBySourceSessionId: Record<string, string>;
	// 原生对话迁过来了的本机会话 ID。
	nativelyContinuedTargetSessionIds: string[];
	// 发生真实分叉、未静默降级为全新会话的结构化分叉记录。
	nativeConversationDivergences: PeerTaskClaimNativeConversationDivergence[];
}

function describeSession(summary: RuntimeTaskSessionSummary) {
	const name = summary.taskConversationSessionMetadata?.conversationSessionName;
	return name ? `侧会话「${name}」` : `侧会话 ${summary.taskId}`;
}

// 侧会话 ID 撞上本机另一张卡的会话（例如 A→B→A 时 A 的已迁出卡还保留着同一批侧会话）时换成确定的新 ID：
// 同一次认领的重放得到同一个 ID，不会越导越多。
export function derivePeerTaskClaimRemappedSideSessionId(claimId: string, sourceSessionId: string) {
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
	// 来源冻结时取的计划正文与最后一条回复：只认属于这个主会话的那份。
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

// 来源会话摘要 → 本机会话摘要。纯函数：映射会话 ID、改写路径、清掉进程期字段，facet 写完整的 idle 三元组。
// - 主会话：原生续接时导入；接不上时不导入摘要（否则重载会从卡片回填 agentId、被当成可续跑的旧会话），
//   改为给全新启动的会话一份交接要点。
// - 侧会话：原生续接时完整导入；接不上时只保留元数据与进展（agentId 置空，不能恢复），原因进提示。
// - 来源交接过主会话时，交接前的主会话（ID 即卡片 ID）只在当前主会话原生续接、它自己也原生续接时导入。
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
	// 来源冻结时取的主会话计划正文与最后一条回复（旧版来源不带）。
	mainSessionFallbackHandoverMaterial?: PeerTaskMainSessionFallbackHandoverMaterial | null;
	// 已抓进本机仓库的来源 turn checkpoint（旧版来源不带、抓取失败时为空）：原生续接的会话据此接上 latest／previous。
	importedTurnCheckpointCommitsBySourceSessionId?: PeerTaskImportedTurnCheckpointCommits;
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
	const mainIsSideSession = sourceMainId !== input.sourceCardId;
	const mainImported = importedBySessionId.has(sourceMainId);
	const targetIdBySourceId = new Map<string, string>([[input.sourceCardId, input.targetCardId]]);
	for (const source of input.sourceSummaries)
		if (source.taskId !== input.sourceCardId)
			targetIdBySourceId.set(
				source.taskId,
				input.isSessionIdOccupiedByAnotherTask(source.taskId)
					? derivePeerTaskClaimRemappedSideSessionId(input.claimId, source.taskId)
					: source.taskId,
			);
	const mapSessionId = (sessionId: string) => targetIdBySourceId.get(sessionId) ?? sessionId;
	const targetMainId = mainImported && mainIsSideSession ? mapSessionId(sourceMainId) : input.targetCardId;
	// 先定哪些来源会话会落到本机，悬空的回报目标据此改指主会话。
	const willImport = (source: RuntimeTaskSessionSummary) => {
		if (source.taskId === sourceMainId) return mainImported;
		if (mainIsSideSession && source.taskId === input.sourceCardId)
			return mainImported && importedBySessionId.has(source.taskId);
		return true;
	};
	const importedSourceIds = new Set(input.sourceSummaries.filter(willImport).map((source) => source.taskId));
	const sessions: Record<string, RuntimeTaskSessionSummary> = {};
	const notices: PeerTaskImportedSessionSummariesResult["notices"] = [];
	let mainSessionContinuation: PeerTaskImportedSessionSummariesResult["mainSessionContinuation"] = "no_session";
	let freshMainSessionHandover: PeerTaskFreshMainSessionHandover | null = null;
	for (const source of input.sourceSummaries) {
		const isMain = source.taskId === sourceMainId;
		const imported = importedBySessionId.get(source.taskId);
		const hadNativeConversation = Boolean(source.agentId && source.agentNativeConversationSessionIdentity);
		const failureReason =
			input.nativeConversationFailureReasonBySessionId.get(source.taskId) ??
			forecastPeerTaskSessionContinuation(source).reason;
		const divergence = input.nativeConversationDivergencesBySessionId?.get(source.taskId);
		if (isMain && !imported) {
			if (divergence) {
				// 保持 v1 mainSessionContinuation 三元枚举不变，通过结构化 nativeConversationDivergences 与卡片
				// mainSessionNativeConversationDivergence 表达待处置分叉，避免旧版运行时整板解析失败。
				mainSessionContinuation = "no_session";
				notices.push({
					code: "codex_native_conversation_diverged",
					message: `主会话原生对话与本机同 UUID 副本存在真实分叉，已保留现场并等待人工或 Agent 处置（未静默降级为全新空白会话）：${divergence.summaryMessage}`,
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
			if (hadNativeConversation)
				notices.push({
					code: divergence ? "codex_native_conversation_diverged" : "former_main_session_not_transferred",
					message: divergence
						? `交接之前的主会话原生对话与本机同 UUID 副本存在真实分叉，已保留现场：${divergence.summaryMessage}`
						: `交接之前的主会话没有迁过来：${failureReason}`,
					taskConversationSessionId: source.taskId,
				});
			continue;
		}
		if (!imported && hadNativeConversation)
			notices.push({
				code: divergence ? "codex_native_conversation_diverged" : "side_session_metadata_only",
				message: divergence
					? `${describeSession(source)}的原生对话与本机同 UUID 副本存在真实分叉，已保留现场并等待处置：${divergence.summaryMessage}`
					: `${describeSession(source)}的原生对话没有迁过来，只保留了元数据与进展，不能恢复：${failureReason}`,
				taskConversationSessionId: source.taskId,
			});
		const targetSessionId = isMain ? targetMainId : mapSessionId(source.taskId);
		const mapReference = (sessionId: string | undefined) => (sessionId ? mapSessionId(sessionId) : undefined);
		const metadata = source.taskConversationSessionMetadata;
		const reportTarget = metadata?.defaultReportTargetTaskConversationSessionId;
		const mappedMetadata: RuntimeTaskConversationSessionMetadata | undefined = metadata
			? {
					...metadata,
					workspaceTaskId: input.targetCardId,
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
					// 回报目标没迁过来时改指本机主会话，免得回报落空。
					defaultReportTargetTaskConversationSessionId:
						reportTarget === undefined
							? undefined
							: importedSourceIds.has(reportTarget) || reportTarget === input.sourceCardId
								? mapSessionId(reportTarget)
								: targetMainId,
					parentTaskConversationSessionId: metadata.parentTaskConversationSessionId
						? mapSessionId(metadata.parentTaskConversationSessionId)
						: null,
					taskAutomationSuspendedForMainSessionHandover: undefined,
					taskConversationSessionLaunchSettings: metadata.taskConversationSessionLaunchSettings
						? {
								...metadata.taskConversationSessionLaunchSettings,
								taskAgentPermissionMode: input.tightenTaskAgentPermissionMode(
									metadata.taskConversationSessionLaunchSettings.taskAgentPermissionMode,
								),
							}
						: undefined,
				}
			: undefined;
		// 进展与阶段目标记着所属会话 ID，展示时按它过滤：随会话一起改成本机 ID。
		const reownedToTargetSession = <T extends { owningKanbanTaskConversationSessionId: string }>(value: T): T =>
			value.owningKanbanTaskConversationSessionId === source.taskId
				? { ...value, owningKanbanTaskConversationSessionId: targetSessionId }
				: value;
		// 原生续接的会话：提交迁过来了才接上 checkpoint（ref 换成本机会话的），「上一轮的改动」与下一轮的轮次号接着来源。
		// 全新对话不接：本机对话里同号的轮次是不相干的内容。
		const carriedTurnCheckpoints = imported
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
		const candidate: z.input<typeof runtimeTaskSessionSummarySchema> = {
			taskId: targetSessionId,
			mode: source.mode ?? null,
			agentId: imported ? source.agentId : null,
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
		if (isMain) mainSessionContinuation = "native_resume";
	}
	if (freshMainSessionHandover)
		freshMainSessionHandover.untransferredItemTexts = notices
			.filter((notice) => notice.code !== "main_session_starts_fresh")
			.map((notice) => notice.message.slice(0, 400))
			.slice(0, 5);
	return {
		sessions,
		notices,
		mainSessionContinuation,
		mainTaskConversationSessionIdBinding: mainIsSideSession && sessions[targetMainId] ? targetMainId : null,
		freshMainSessionHandover,
		// 交接过的主会话没能导入时，本机的主会话是卡 ID 上的全新会话：属于来源主会话的附属内容跟着它走。
		targetSessionIdBySourceSessionId: Object.fromEntries(
			[...targetIdBySourceId].map(([sourceId, targetId]) => [
				sourceId,
				sourceId === sourceMainId && !mainImported ? input.targetCardId : targetId,
			]),
		),
		// 摘要没写成的会话（格式无法导入）在本机是全新会话，不算原生续接：迁来的 checkpoint 不能发布给它。
		nativelyContinuedTargetSessionIds: [...importedBySessionId.keys()]
			.filter((sourceId) => importedSourceIds.has(sourceId))
			.map((sourceId) => mapSessionId(sourceId))
			.filter((targetSessionId) => sessions[targetSessionId] !== undefined),
		nativeConversationDivergences: input.nativeConversationDivergencesBySessionId
			? [...input.nativeConversationDivergencesBySessionId.values()]
			: [],
	};
}
