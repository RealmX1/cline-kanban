import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "../../core/agent-conversation-activity-observation";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeLastAgentConversationUserHandoffObservation,
	RuntimeLastEffectiveAgentConversationActivityObservation,
	RuntimeTaskSessionSummary,
} from "../../core/api-contract";
import { projectSessionSummaryForPeerV1 } from "../../core/peer-kanban-instance-ingress-request-and-response-safeguards";
import type {
	PeerTaskReleaseGitMaterial,
	PeerTaskReleaseNotice,
	PeerTaskReleaseTransferMode,
} from "../../core/peer-task-claim-protocol-contract";
import {
	TASK_CAPSULE_ARCHIVE_FORMAT_TAG,
	TASK_CAPSULE_BLOBS_DIRECTORY_NAME,
	TASK_CAPSULE_ENVELOPE_FILENAME,
	TASK_CAPSULE_MANIFEST_FILENAME,
	TASK_CAPSULE_SCHEMA_VERSION,
	type TaskCapsuleBlobDescriptor,
	type TaskCapsuleCarrierFormat,
	type TaskCapsuleConsistencyMode,
	type TaskCapsuleKind,
	type TaskCapsulePortableClosureSummary,
	type TaskCapsuleSessionPortabilitySummary,
	type TaskCapsuleV1Envelope,
	type TaskCapsuleV1Manifest,
	taskCapsuleV1EnvelopeSchema,
	taskCapsuleV1ManifestSchema,
} from "../../core/task-capsule-contract";
import type { TaskClosureRecord } from "../../core/task-closure-contract";
import type { TaskCreationOrigin } from "../../core/task-creation-origin-contract";
import { resolveMainTaskConversationSessionId } from "../../core/task-main-conversation-session-binding";
import type { GetRelationNeighborhoodSummaryResponse } from "../../core/work-unit-relation-read-api-contract";
import { publicMainRef } from "../../cross-device-sync/public-first";
import { loadPersistedWorkspaceStateById } from "../../state/workspace-state";
import { readTaskClosureHistory } from "../../task-closure/task-closure-operation-store";
import { filterLocalExistingGitCommitOids, runGit } from "../../workspace/git-utils";
import {
	captureGitWorkingStateForTransfer,
	createGitBundleForWorkingStateTransfer,
	deleteGitRefsUnderKanbanPrefixBestEffort,
	inspectGitWorkingStateTransferReadiness,
} from "../../workspace/git-working-state-transfer";
import { getTaskWorkspacePathInfo } from "../../workspace/task-worktree";
import {
	getDefaultHarnessPortabilityAdapterRegistry,
	type HarnessPortabilityAdapterRegistry,
} from "../harness-portability/harness-portability-registry";
import {
	evaluateMigrationCoverageExclusion,
	MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION,
} from "../migration-coverage-exclusion-policy";
import { listPeerTaskClaimRecords } from "../peer-task-claim/peer-task-claim-record-store";
import {
	exportPeerTaskPlansArchive,
	MAXIMUM_TASK_PLANS_ARCHIVE_BYTES,
	PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL,
	readTaskCanonicalPlanStoreIndex,
} from "../peer-task-native-conversation/peer-task-claude-plans-transfer";
import {
	type CollectTaskMainSessionHandoverMaterialForPeerTaskFallback,
	collectPeerTaskMainSessionFallbackHandoverMaterial,
	MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
} from "../peer-task-native-conversation/peer-task-main-session-fallback-handover-material";
import {
	exportPeerTaskNativeConversationArchive,
	forecastPeerTaskSessionContinuationWithAdapter,
	listSourceConversationTranscriptFilePathsViaAdapter,
} from "../peer-task-native-conversation/peer-task-native-conversation-transfer";
import {
	exportPeerTaskTurnCheckpointBundle,
	PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
} from "../peer-task-native-conversation/peer-task-turn-checkpoint-transfer";
import {
	computePortableFileSetArchiveContentFingerprint,
	copyFilePreferringClone,
	DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES,
	readPortableFileSetArchiveHeader,
	selectPortableArchiveCompressionEncoding,
	writePortableFileSetArchive,
} from "../peer-task-native-conversation/portable-file-set-archive";
import { computePeerTaskReleaseManifestSha256 } from "../peer-task-release/peer-task-release-journal";
import { stripCredentialsFromRemoteUrl } from "../peer-task-release/peer-task-release-service";
import {
	exportPeerTaskScratchDirArchive,
	PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
} from "../peer-task-side-stores/peer-task-scratch-dir-transfer";
import {
	exportPeerTaskSideStoreArchive,
	type PeerTaskSideStoreTransfer,
	SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
} from "../peer-task-side-stores/peer-task-side-store-transfer";
import { createPeerTaskSideStoreTransfers } from "../peer-task-side-stores/peer-task-side-store-transfers";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../persistent-kanban-instance-identity-store";
import {
	computeTaskCapsuleSessionsStateFingerprint,
	EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256,
	TASK_CAPSULE_SESSIONS_STATE_FINGERPRINT_LABEL,
} from "./task-capsule-reconciliation-fingerprints";

// 2 GiB 明文体积硬上限异常：严禁被任何可选步骤的 try...catch 吞掉，必须立即中止导出并清理暂存目录。
class TaskCapsuleHardLimitExceededError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskCapsuleHardLimitExceededError";
	}
}

function splitNulTerminated(stdout: string): string[] {
	return stdout.split("\0").filter((entry) => entry.length > 0);
}

/**
 * 捕获 H/I/W 快照后直接对树对象做二次排除复检，闭合预检与 capture 之间的在线 TOCTOU 窗口，
 * 同时拦下任务分支相对 baseRef 新增提交的凭据/私钥文件（不误伤项目基线如仓库自带 .npmrc）。
 */
async function assertCapturedGitTreesComplyWithExclusionPolicy(input: {
	repoPath: string;
	baseRef: string;
	headCommit: string;
	indexTree: string;
	worktreeTree: string;
}): Promise<void> {
	const violations: string[] = [];
	const seen = new Set<string>();
	const recordViolation = (
		candidatePath: string,
		excludeRebuildableDependencies: boolean,
		credentialsOnly = false,
	) => {
		if (seen.has(candidatePath)) return;
		const decision = evaluateMigrationCoverageExclusion(candidatePath, { excludeRebuildableDependencies });
		if (decision.excluded && (!credentialsOnly || decision.category === "credentials_and_secrets")) {
			seen.add(candidatePath);
			violations.push(`${candidatePath} (${decision.matchedRule})`);
		}
	};

	const inspectDiffAgainstHead = async (targetTree: string) => {
		const diff = await runGit(input.repoPath, [
			"diff-tree",
			"-r",
			"-z",
			"--name-status",
			"--no-renames",
			input.headCommit,
			targetTree,
		]);
		if (!diff.ok) return;
		const tokens = splitNulTerminated(diff.stdout);
		for (let i = 0; i + 1 < tokens.length; i += 2) {
			const status = tokens[i] ?? "";
			const filePath = tokens[i + 1] ?? "";
			if (!filePath || status.startsWith("D")) continue;
			recordViolation(filePath, status.startsWith("A"), false);
		}
	};
	await inspectDiffAgainstHead(input.indexTree);
	await inspectDiffAgainstHead(input.worktreeTree);

	if (input.baseRef) {
		const publicRef = await publicMainRef(input.repoPath, input.baseRef);
		const baseCommitRes = await runGit(input.repoPath, [
			"rev-parse",
			"--verify",
			"--quiet",
			"--end-of-options",
			`${publicRef ?? input.baseRef}^{commit}`,
		]);
		if (publicRef && (!baseCommitRes.ok || !baseCommitRes.stdout))
			throw new Error("缺少已核验的 origin/main，无法检查胶囊历史，已停止导出。");
		if (baseCommitRes.ok && baseCommitRes.stdout && baseCommitRes.stdout !== input.headCommit) {
			// 扫描 baseRef..HEAD 可达历史中的全部提交（含合并提交与后续又被删除的历史提交），
			// 防止任务分支先提交 .env 再删除它后仍经 git bundle 历史泄露出去，同时不误伤 baseRef 之前仓库基线已有文件。
			const branchHistoryAdded = await runGit(input.repoPath, [
				"log",
				"--root",
				"-m",
				"--format=",
				"-z",
				"--name-only",
				"--diff-filter=A",
				"--no-renames",
				"--end-of-options",
				`${baseCommitRes.stdout}..${input.headCommit}`,
			]);
			if (publicRef && !branchHistoryAdded.ok) throw new Error("胶囊历史扫描失败，已停止导出。");
			if (branchHistoryAdded.ok) {
				for (const rawPath of splitNulTerminated(branchHistoryAdded.stdout)) {
					const filePath = rawPath.replace(/^\n+/u, "");
					if (!filePath) continue;
					recordViolation(filePath, false, true);
				}
			}
		}
	}

	if (violations.length > 0) {
		throw new Error(`胶囊 Git 快照包含命中凭据或排除策略的文件（${violations.slice(0, 10).join(", ")}），拒绝导出。`);
	}
}

export const TASK_CREATION_ORIGIN_SNAPSHOT_LABEL = "task_creation_origin_snapshot" as const;
export const TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL = "task_closure_history" as const;

export interface ExportTaskCapsuleV1Input {
	workspaceId: string;
	workspacePath: string;
	taskId: string;
	outputPath: string;
	carrierFormat?: TaskCapsuleCarrierFormat;
	consistencyMode?: TaskCapsuleConsistencyMode;
	prerequisiteHaveCommits?: readonly string[];
	allowDoneArchive?: boolean;
	maximumTotalUncompressedBytes?: number;
	scratchDirSoftLimitBytes?: number;
	harnessPortabilityRegistry?: HarnessPortabilityAdapterRegistry;
	sideStoreTransfers?: PeerTaskSideStoreTransfer[];
	collectTaskMainSessionHandoverMaterial?: CollectTaskMainSessionHandoverMaterialForPeerTaskFallback;
	readSourceTaskRelationNeighborhood?: (input: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
	}) => Promise<GetRelationNeighborhoodSummaryResponse>;
	readSourceTaskCreationOrigin?: (input: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
	}) => Promise<TaskCreationOrigin | null>;
	now?: () => number;
}

export interface ExportTaskCapsuleV1Result {
	outputPath: string;
	carrierFormat: TaskCapsuleCarrierFormat;
	manifestSha256: string;
	manifest: TaskCapsuleV1Manifest;
	totalUncompressedBytes: number;
}

function findCardWithColumn(
	board: { columns: Array<{ id: RuntimeBoardColumnId; cards: RuntimeBoardCard[] }> },
	taskId: string,
): { card: RuntimeBoardCard; columnId: RuntimeBoardColumnId } | null {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) return { card, columnId: column.id };
	}
	return null;
}

function collectTaskConversationSessionIds(
	card: RuntimeBoardCard,
	summaries: RuntimeTaskSessionSummary[],
): Set<string> {
	const ids = new Set([card.id, resolveMainTaskConversationSessionId(card)]);
	for (const summary of summaries) {
		if (summary.taskConversationSessionMetadata?.workspaceTaskId === card.id) {
			ids.add(summary.taskId);
		}
	}
	return ids;
}

export function sanitizeTaskClosureRecordForPortableArchive(record: TaskClosureRecord): TaskClosureRecord {
	return {
		...record,
		archiveManifest: {
			...record.archiveManifest,
			// 严禁把源机本机绝对路径或本机持久 ref 暴露到跨设备胶囊中。
			archiveDirectory: "",
			persistentHeadReference: null,
			availability:
				record.archiveManifest.availability === "no_task_worktree"
					? "no_task_worktree"
					: "historical_artifacts_unavailable",
		},
	};
}

export function buildPortableClosureSummaryFromRecord(
	record: TaskClosureRecord | undefined,
): TaskCapsulePortableClosureSummary | null {
	if (!record) return null;
	return {
		closureRequestId: record.closureRequestId,
		outcome: record.details.outcome,
		reason: record.details.reason ?? null,
		authorizationSource: record.details.authorizationSource ?? null,
		recordedAtEpochMs: Math.max(0, Math.trunc(record.recordedAtEpochMs)),
		headCommit: record.archiveManifest.headCommit ?? null,
		preservedFileCount: record.archiveManifest.preservedFileCount,
		evidence: [...record.details.evidence],
		acceptedDeliverables: record.details.acceptedDeliverables.map((item) => ({
			description: item.description,
			evidence: [...item.evidence],
		})),
	};
}

function aggregateTrustedSessionTimestamps(summaries: readonly RuntimeTaskSessionSummary[]): {
	lastEffectiveAgentConversationActivityObservation: RuntimeLastEffectiveAgentConversationActivityObservation | null;
	lastAgentConversationUserHandoffObservation: RuntimeLastAgentConversationUserHandoffObservation | null;
} {
	let bestActivity: RuntimeLastEffectiveAgentConversationActivityObservation | null = null;
	let bestHandoff: RuntimeLastAgentConversationUserHandoffObservation | null = null;
	for (const summary of summaries) {
		const activity = resolveLastEffectiveAgentConversationActivityObservation(summary);
		if (activity && (!bestActivity || activity.observedAtMs > bestActivity.observedAtMs)) {
			bestActivity = activity;
		}
		const handoff = resolveLastAgentConversationUserHandoffObservation(summary);
		if (handoff && (!bestHandoff || handoff.observedAtMs > bestHandoff.observedAtMs)) {
			bestHandoff = handoff;
		}
	}
	return {
		lastEffectiveAgentConversationActivityObservation: bestActivity,
		lastAgentConversationUserHandoffObservation: bestHandoff,
	};
}

async function resolveOriginalTaskCreatedAtEpochMs(input: {
	workspaceId: string;
	card: RuntimeBoardCard;
}): Promise<number> {
	const transfer = input.card.taskPeerInstanceOwnershipTransfer;
	if (
		transfer?.role === "claimed_from_peer_instance" ||
		transfer?.role === "copied_from_peer_instance_without_release_evidence"
	) {
		try {
			const claimRecords = await listPeerTaskClaimRecords();
			const matched = claimRecords.find((record) => record.claimId === transfer.claimId);
			if (matched?.capsuleTimestampsSnapshot?.originalTaskCreatedAtEpochMs !== undefined) {
				if (matched.capsuleTimestampsSnapshot.originalTaskCreatedAtEpochMs !== null) {
					return matched.capsuleTimestampsSnapshot.originalTaskCreatedAtEpochMs;
				}
			}
			if (matched?.sourceTask.taskIncarnationCreatedAtEpochMs !== undefined) {
				return Math.min(input.card.createdAt, matched.sourceTask.taskIncarnationCreatedAtEpochMs);
			}
		} catch {
			// 读不到上游认领记录时回退来源卡或本卡创建时间。
		}
		return Math.min(input.card.createdAt, transfer.sourceTask.taskIncarnationCreatedAtEpochMs);
	}
	return input.card.createdAt;
}

async function hashFileSha256AndSize(filePath: string): Promise<{ sha256: string; byteLength: number }> {
	const hash = createHash("sha256");
	let byteLength = 0;
	for await (const chunk of createReadStream(filePath)) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		byteLength += bytes.length;
		hash.update(bytes);
	}
	return { sha256: hash.digest("hex"), byteLength };
}

function sha256OfBuffer(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

async function isTaskWorktreeDefinitelyAbsent(worktreePath: string): Promise<boolean> {
	try {
		await lstat(worktreePath);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

export async function exportTaskCapsuleV1(input: ExportTaskCapsuleV1Input): Promise<ExportTaskCapsuleV1Result> {
	const now = input.now ?? Date.now;
	const capturedAtEpochMs = now();
	const capsuleId = randomUUID();
	const carrierFormat: TaskCapsuleCarrierFormat = input.carrierFormat ?? "directory";
	const consistencyMode: TaskCapsuleConsistencyMode = input.consistencyMode ?? "online_consistent_snapshot";
	const maximumTotalUncompressedBytes =
		input.maximumTotalUncompressedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES;
	const harnessRegistry = input.harnessPortabilityRegistry ?? getDefaultHarnessPortabilityAdapterRegistry();
	const sideStoreTransfers =
		input.sideStoreTransfers ?? createPeerTaskSideStoreTransfers({ importExploratoryFindings: null });
	const compressionEncoding = selectPortableArchiveCompressionEncoding();

	const persisted = await loadPersistedWorkspaceStateById(input.workspaceId);
	const found = findCardWithColumn(persisted.board, input.taskId);
	if (!found) {
		throw new Error(`项目 ${input.workspaceId} 中找不到任务 ${input.taskId}。`);
	}
	const existingTransfer = found.card.taskPeerInstanceOwnershipTransfer;
	if (existingTransfer?.role === "releasing_to_peer_instance") {
		throw new Error(
			existingTransfer.phase === "released"
				? `任务已迁到「${existingTransfer.claimingPeerInstance.displayName}」，本机仅留只读墓碑，不能再导出为独立胶囊。`
				: `任务正在迁往「${existingTransfer.claimingPeerInstance.displayName}」，迁出未结束前不能导出胶囊。`,
		);
	}
	if (
		existingTransfer?.role === "claimed_from_peer_instance" &&
		existingTransfer.phase === "awaiting_source_release"
	) {
		throw new Error("任务还在等待来源实例确认迁出，激活之前不能导出胶囊。");
	}
	const isDoneTask = found.columnId === "trash";
	if (isDoneTask && input.allowDoneArchive === false) {
		throw new Error("任务已结案（Done），当前参数不允许导出 Done 只读归档。");
	}
	if (!isDoneTask && found.card.worktreeMode === "inplace") {
		throw new Error("原地工作树（inplace）任务不支持跨设备胶囊导出。");
	}

	const allSummaries = Object.values(persisted.sessions);
	const sessionIds = collectTaskConversationSessionIds(found.card, allSummaries);
	const sessionSummaries = allSummaries.filter((summary) => sessionIds.has(summary.taskId));
	const mainSessionId = resolveMainTaskConversationSessionId(found.card);
	const pathInfo = await getTaskWorkspacePathInfo({
		cwd: input.workspacePath,
		taskId: found.card.id,
		baseRef: found.card.baseRef,
		worktreeMode: found.card.worktreeMode,
	});
	const worktreeDefinitelyAbsent = await isTaskWorktreeDefinitelyAbsent(pathInfo.path);

	let capsuleKind: TaskCapsuleKind;
	let transferMode: PeerTaskReleaseTransferMode;
	if (isDoneTask) {
		capsuleKind = "done_read_only_archive";
		transferMode = "done_read_only_archive";
	} else if (pathInfo.exists) {
		capsuleKind = "active_task_snapshot";
		transferMode = "git_worktree";
	} else if (worktreeDefinitelyAbsent) {
		capsuleKind = "active_task_snapshot";
		transferMode = "card_only";
	} else {
		throw new Error(`无法确认任务工作树状态：${pathInfo.path}`);
	}

	const instanceIdentity = await readOrCreatePersistentKanbanInstanceIdentity();
	const [originResult, objectFormatResult] = await Promise.all([
		runGit(input.workspacePath, ["config", "--get", "remote.origin.url"]),
		runGit(input.workspacePath, ["rev-parse", "--show-object-format"]),
	]);
	const originUrlWithoutCredentials =
		originResult.ok && originResult.stdout ? stripCredentialsFromRemoteUrl(originResult.stdout) : null;
	const gitObjectFormat = objectFormatResult.ok && objectFormatResult.stdout === "sha256" ? "sha256" : "sha1";

	const resolvedOutputPath = resolve(input.outputPath);
	const stagingRoot = `${resolvedOutputPath}.capsule-staging-${capsuleId}`;
	const stagingBlobsDir = join(stagingRoot, TASK_CAPSULE_BLOBS_DIRECTORY_NAME);
	const stagingWorkDir = join(stagingRoot, "_work");
	await mkdir(stagingBlobsDir, { recursive: true, mode: 0o700 });
	await mkdir(stagingWorkDir, { recursive: true, mode: 0o700 });

	const capsuleGitRefNamespace = ["task-capsules", capsuleId, found.card.id] as const;
	const capsuleGitRefPrefix = `refs/kanban/${capsuleGitRefNamespace.join("/")}/`;

	let totalUncompressedBytes = 0;
	const blobs: TaskCapsuleBlobDescriptor[] = [];
	const notices: PeerTaskReleaseNotice[] = [];
	const sideStoreContentFingerprints: Record<string, string> = {};

	const assertRemainingBudget = (additionalUncompressedBytes: number, description: string): void => {
		if (totalUncompressedBytes + additionalUncompressedBytes > maximumTotalUncompressedBytes) {
			throw new TaskCapsuleHardLimitExceededError(
				`${description} 超出胶囊明文体积硬上限（${Math.ceil((totalUncompressedBytes + additionalUncompressedBytes) / (1024 * 1024))} MiB > ${Math.floor(maximumTotalUncompressedBytes / (1024 * 1024))} MiB）。`,
			);
		}
	};

	const recordBufferBlob = async (descriptor: {
		buffer: Buffer;
		kind: TaskCapsuleBlobDescriptor["kind"];
		label?: string;
	}): Promise<TaskCapsuleBlobDescriptor> => {
		assertRemainingBudget(descriptor.buffer.length, descriptor.label ?? descriptor.kind);
		const sha256 = sha256OfBuffer(descriptor.buffer);
		const targetBlobPath = join(stagingBlobsDir, sha256);
		const existingStat = await stat(targetBlobPath).catch(() => null);
		if (!existingStat) {
			await writeFile(targetBlobPath, descriptor.buffer, { mode: 0o600 });
		}
		totalUncompressedBytes += descriptor.buffer.length;
		const entry: TaskCapsuleBlobDescriptor = {
			sha256,
			byteLength: descriptor.buffer.length,
			uncompressedByteLength: descriptor.buffer.length,
			compressionEncoding: "identity",
			contentFingerprintSha256: sha256,
			kind: descriptor.kind,
			...(descriptor.label ? { label: descriptor.label } : {}),
		};
		blobs.push(entry);
		return entry;
	};

	const adoptFileBlob = async (descriptor: {
		sourceFilePath: string;
		kind: TaskCapsuleBlobDescriptor["kind"];
		label?: string;
		sharedLabels?: string[];
		uncompressedByteLength: number;
		compressionEncoding?: TaskCapsuleBlobDescriptor["compressionEncoding"];
		contentFingerprintSha256?: string;
	}): Promise<TaskCapsuleBlobDescriptor> => {
		assertRemainingBudget(descriptor.uncompressedByteLength, descriptor.label ?? descriptor.kind);
		const { sha256, byteLength } = await hashFileSha256AndSize(descriptor.sourceFilePath);
		const targetBlobPath = join(stagingBlobsDir, sha256);
		const existingStat = await stat(targetBlobPath).catch(() => null);
		if (!existingStat) {
			await copyFilePreferringClone(descriptor.sourceFilePath, targetBlobPath);
		}
		totalUncompressedBytes += descriptor.uncompressedByteLength;
		const entry: TaskCapsuleBlobDescriptor = {
			sha256,
			byteLength,
			uncompressedByteLength: descriptor.uncompressedByteLength,
			...(descriptor.compressionEncoding ? { compressionEncoding: descriptor.compressionEncoding } : {}),
			...(descriptor.contentFingerprintSha256
				? { contentFingerprintSha256: descriptor.contentFingerprintSha256 }
				: {}),
			kind: descriptor.kind,
			...(descriptor.label ? { label: descriptor.label } : {}),
			...(descriptor.sharedLabels && descriptor.sharedLabels.length > 1
				? { sharedLabels: descriptor.sharedLabels }
				: {}),
		};
		blobs.push(entry);
		return entry;
	};

	try {
		// 1. 脏工作树树对象快照（git_worktree 模式）：复用 Wave 1 排除策略与临时 ref 命名空间，完后立即删 ref。
		let gitMaterial: PeerTaskReleaseGitMaterial | null = null;
		if (transferMode === "git_worktree") {
			const recognizedHaves =
				input.prerequisiteHaveCommits && input.prerequisiteHaveCommits.length > 0
					? await filterLocalExistingGitCommitOids(input.workspacePath, [...input.prerequisiteHaveCommits])
					: [];
			const readiness = await inspectGitWorkingStateTransferReadiness({
				worktreePath: pathInfo.path,
				prerequisiteHaveCommits: recognizedHaves,
				maximumTransferBytes: maximumTotalUncompressedBytes,
			});
			if (readiness.blockers.length > 0) {
				throw new Error(
					`任务工作树包含不可迁移项：${readiness.blockers.map((blocker) => `${blocker.code}: ${blocker.detail}`).join("；")}`,
				);
			}
			for (const notice of readiness.notices) {
				notices.push({ code: notice.code, message: notice.detail });
			}
			const captured = await captureGitWorkingStateForTransfer({
				worktreePath: pathInfo.path,
				refNamespace: [...capsuleGitRefNamespace],
				commitTimestampEpochSeconds: Math.floor(capturedAtEpochMs / 1_000),
			});
			// 闭合预检与 capture 之间的在线 TOCTOU 窗口，并拦截任务分支新增提交的凭据/私钥。
			await assertCapturedGitTreesComplyWithExclusionPolicy({
				repoPath: input.workspacePath,
				baseRef: found.card.baseRef,
				headCommit: captured.headCommit,
				indexTree: captured.indexTree,
				worktreeTree: captured.worktreeTree,
			});
			const bundlePath = join(stagingWorkDir, "task-working-state.bundle");
			const bundle = await createGitBundleForWorkingStateTransfer({
				repoPath: input.workspacePath,
				refNames: [captured.refNames.head, captured.refNames.index, captured.refNames.worktree],
				prerequisiteHaveCommits: recognizedHaves,
				bundlePath,
			});
			const bundleSizeBytes = (await stat(bundlePath)).size;
			const bundleBlob = await adoptFileBlob({
				sourceFilePath: bundlePath,
				kind: "git_bundle",
				uncompressedByteLength: bundleSizeBytes,
				compressionEncoding: "identity",
			});
			gitMaterial = {
				objectFormat: gitObjectFormat,
				headCommit: captured.headCommit,
				indexTree: captured.indexTree,
				worktreeTree: captured.worktreeTree,
				indexCommit: captured.indexCommit,
				worktreeCommit: captured.worktreeCommit,
				headBranchName: captured.headBranchName,
				baseRef: found.card.baseRef,
				sourceRefNames: captured.refNames,
				bundleBlobSha256: bundleBlob.sha256,
				bundlePrerequisiteCommits: bundle.prerequisiteCommits,
			};
		}

		// 2. 卡片快照与会话摘要快照（Done 卡结案摘要脱敏本机绝对路径）。
		const sanitizedCard: RuntimeBoardCard = found.card.taskClosureSummary
			? {
					...found.card,
					taskClosureSummary: sanitizeTaskClosureRecordForPortableArchive(found.card.taskClosureSummary),
				}
			: found.card;
		const portableClosureSummary = isDoneTask
			? buildPortableClosureSummaryFromRecord(found.card.taskClosureSummary)
			: null;

		await recordBufferBlob({
			buffer: Buffer.from(JSON.stringify({ boardColumnId: found.columnId, card: sanitizedCard }), "utf8"),
			kind: "task_card_snapshot",
		});
		await recordBufferBlob({
			buffer: Buffer.from(JSON.stringify(sessionSummaries.map(projectSessionSummaryForPeerV1)), "utf8"),
			kind: "task_session_summaries",
		});

		// 在导出原生对话归档之前先捕获会话与转录状态基线指纹：
		// 避免先写归档、导出末段再读活转录导致「导出间隔内追加的对话被写进基线、却不在胶囊归档里，重连时误把源卡围栏放行」。
		const preExportSessionsStateFingerprint = await computeTaskCapsuleSessionsStateFingerprint({
			sessionSummaries,
			worktreePath: pathInfo.exists ? pathInfo.path : null,
			harnessPortabilityRegistry: harnessRegistry,
		});

		// 3. 原生会话归档（按 SPI L0–L4 能力导出，自然键去重，支持 online_consistent_snapshot）。
		const sessionPortabilitySummaries: TaskCapsuleSessionPortabilitySummary[] = [];
		const exportedNativeGroups: Array<{
			primary: RuntimeTaskSessionSummary;
			members: RuntimeTaskSessionSummary[];
		}> = [];
		const groupIndexByNaturalKey = new Map<string, number>();

		for (const summary of sessionSummaries) {
			const role = summary.taskId === mainSessionId ? "main" : "side";
			const forecast = forecastPeerTaskSessionContinuationWithAdapter(summary, {
				role,
				registry: harnessRegistry,
			});
			const adapter = harnessRegistry.getAdapter(summary.agentId);
			const identity = summary.agentNativeConversationSessionIdentity;
			const isReadOnlyTierAdapter =
				adapter?.capabilities.supportsReadOnlyTranscriptImport === true &&
				(isDoneTask || adapter.capabilities.tier === "L2");
			const eligibleForExport =
				Boolean(summary.agentId && identity && adapter?.exportNativeConversation) &&
				(forecast.expectedContinuation === "native_resume" || isReadOnlyTierAdapter);

			if (eligibleForExport && summary.agentId && identity) {
				const naturalKey = `${summary.agentId}\u0000${identity.nativeSessionId}`;
				const existingIdx = groupIndexByNaturalKey.get(naturalKey);
				if (existingIdx === undefined) {
					groupIndexByNaturalKey.set(naturalKey, exportedNativeGroups.length);
					exportedNativeGroups.push({ primary: summary, members: [summary] });
				} else {
					const group = exportedNativeGroups[existingIdx];
					if (group) {
						group.members.push(summary);
						if (summary.taskId === mainSessionId) group.primary = summary;
					}
				}
			} else {
				sessionPortabilitySummaries.push({
					taskConversationSessionId: summary.taskId,
					role,
					agentId: summary.agentId,
					nativeSessionId: identity?.nativeSessionId ?? null,
					portabilityTier: forecast.portabilityTier,
					expectedContinuation: forecast.expectedContinuation,
					nativeArchiveBlobSha256: null,
					readOnlyHistoryOnly: false,
					degradationSummary: forecast.degradationSummary,
				});
			}
		}

		const exportedNativeSessionsForAux: Array<{
			taskConversationSessionId: string;
			agentId: NonNullable<RuntimeTaskSessionSummary["agentId"]>;
			nativeSessionId: string;
			transcriptPath: string | null;
		}> = [];

		for (const group of exportedNativeGroups) {
			const summary = group.primary;
			const memberIds = group.members.map((member) => member.taskId);
			const archivePath = join(stagingWorkDir, `native-${summary.taskId}-${randomUUID()}.archive`);
			const scratchPath = join(stagingWorkDir, `native-work-${summary.taskId}-${randomUUID()}`);
			try {
				const primaryAdapter = harnessRegistry.getAdapter(summary.agentId);
				const remainingBytes = Math.max(0, maximumTotalUncompressedBytes - totalUncompressedBytes);
				const exported = await exportPeerTaskNativeConversationArchive({
					summary,
					worktreePath: pathInfo.exists ? pathInfo.path : null,
					outputPath: archivePath,
					scratchDirectoryPath: scratchPath,
					...(memberIds.length > 1 ? { sharedTaskConversationSessionIds: memberIds } : {}),
					archiveFormatVersion: 2,
					compressionEncoding,
					consistencyMode,
					allowReadOnlyHistoryExport: isDoneTask || primaryAdapter?.capabilities.tier === "L2",
					maximumTotalUncompressedBytes: remainingBytes,
					registry: harnessRegistry,
				});
				const contentFingerprintSha256 = await computePortableFileSetArchiveContentFingerprint(archivePath);
				// 获取未压缩明文总字节数，用于整个胶囊 2 GiB 硬上限核算。
				const { header } = await readPortableFileSetArchiveHeader(archivePath);
				const archiveUncompressedBytes = header.files.reduce((sum, entry) => sum + entry.byteLength, 0);
				const blob = await adoptFileBlob({
					sourceFilePath: archivePath,
					kind: "native_conversation_archive",
					label: summary.taskId,
					...(memberIds.length > 1 ? { sharedLabels: memberIds } : {}),
					uncompressedByteLength: archiveUncompressedBytes,
					compressionEncoding,
					contentFingerprintSha256,
				});
				for (const member of group.members) {
					const role = member.taskId === mainSessionId ? "main" : "side";
					const forecast = forecastPeerTaskSessionContinuationWithAdapter(member, {
						role,
						registry: harnessRegistry,
					});
					sessionPortabilitySummaries.push({
						taskConversationSessionId: member.taskId,
						role,
						agentId: member.agentId,
						nativeSessionId: member.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
						portabilityTier: forecast.portabilityTier,
						expectedContinuation: isDoneTask ? "fresh_session" : forecast.expectedContinuation,
						nativeArchiveBlobSha256: blob.sha256,
						readOnlyHistoryOnly: isDoneTask || exported.readOnlyHistoryOnly === true,
						degradationSummary: forecast.degradationSummary,
					});
					if (member.agentId && member.agentNativeConversationSessionIdentity) {
						exportedNativeSessionsForAux.push({
							taskConversationSessionId: member.taskId,
							agentId: member.agentId,
							nativeSessionId: member.agentNativeConversationSessionIdentity.nativeSessionId,
							transcriptPath: member.agentNativeConversationSessionIdentity.transcriptPath,
						});
					}
				}
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				if (error instanceof Error && /超出.*上限|exceeds.*limit/iu.test(error.message)) {
					throw new TaskCapsuleHardLimitExceededError(error.message);
				}
				for (const member of group.members) {
					const role = member.taskId === mainSessionId ? "main" : "side";
					const forecast = forecastPeerTaskSessionContinuationWithAdapter(member, {
						role,
						registry: harnessRegistry,
					});
					const message = `原生对话没能导出：${error instanceof Error ? error.message : String(error)}`;
					notices.push({
						code: "native_conversation_not_transferred",
						message,
						taskConversationSessionId: member.taskId,
					});
					sessionPortabilitySummaries.push({
						taskConversationSessionId: member.taskId,
						role,
						agentId: member.agentId,
						nativeSessionId: member.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
						portabilityTier: forecast.portabilityTier,
						expectedContinuation: "fresh_session",
						nativeArchiveBlobSha256: null,
						readOnlyHistoryOnly: false,
						degradationSummary: message,
					});
				}
			} finally {
				await rm(archivePath, { force: true }).catch(() => undefined);
				await rm(scratchPath, { recursive: true, force: true }).catch(() => undefined);
			}
		}

		// 4. L4 适配器专属附属资产（如 Claude file-history）。
		const seenAuxKeys = new Set<string>();
		for (const session of exportedNativeSessionsForAux) {
			const adapter = harnessRegistry.getAdapter(session.agentId);
			for (const spec of adapter?.auxiliaryArtifactSpecs ?? []) {
				const key = `${session.agentId}:${spec.sideStoreLabel}`;
				if (seenAuxKeys.has(key)) continue;
				seenAuxKeys.add(key);
				const auxPath = join(stagingWorkDir, `aux-${spec.sideStoreLabel}-${randomUUID()}.archive`);
				try {
					const remainingBytes = Math.max(0, maximumTotalUncompressedBytes - totalUncompressedBytes);
					const exportedAux = await spec.exportArchive({
						exportedNativeSessions: exportedNativeSessionsForAux,
						worktreePath: pathInfo.exists ? pathInfo.path : null,
						outputPath: auxPath,
						maximumBytes: remainingBytes,
						archiveFormatVersion: 2,
						compressionEncoding,
					});
					if (exportedAux) {
						const contentFingerprintSha256 = await computePortableFileSetArchiveContentFingerprint(auxPath);
						const { header } = await readPortableFileSetArchiveHeader(auxPath);
						const uncompressedBytes = header.files.reduce((sum, entry) => sum + entry.byteLength, 0);
						await adoptFileBlob({
							sourceFilePath: auxPath,
							kind: "side_store_snapshot",
							label: spec.sideStoreLabel,
							uncompressedByteLength: uncompressedBytes,
							compressionEncoding,
							contentFingerprintSha256,
						});
						if (exportedAux.notices?.length) notices.push(...exportedAux.notices);
					}
				} catch (error) {
					if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
					notices.push({
						code: spec.failureExportNoticeCode,
						message: `${spec.displayName}没能随胶囊带上：${error instanceof Error ? error.message : String(error)}`,
					});
				} finally {
					await rm(auxPath, { force: true }).catch(() => undefined);
				}
			}
		}

		// 5. Turn Checkpoints（仅 git_worktree 模式）。
		if (gitMaterial) {
			const bundlePath = join(stagingWorkDir, "turn-checkpoints.bundle");
			try {
				const exported = await exportPeerTaskTurnCheckpointBundle({
					repoPath: input.workspacePath,
					taskConversationSessionIds: [...sessionIds],
					headCommit: gitMaterial.headCommit,
					bundlePath,
				});
				if (exported) {
					await adoptFileBlob({
						sourceFilePath: bundlePath,
						kind: "side_store_snapshot",
						label: PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
						uncompressedByteLength: exported.byteLength,
						compressionEncoding: "identity",
					});
				}
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				notices.push({
					code: "turn_checkpoints_not_transferred",
					message: `会话的轮次检查点没能随胶囊带上：${error instanceof Error ? error.message : String(error)}`,
				});
			} finally {
				await rm(bundlePath, { force: true }).catch(() => undefined);
			}
		}

		// 6. 5 大 Side Stores。
		for (const transfer of sideStoreTransfers) {
			const archivePath = join(stagingWorkDir, `side-store-${transfer.storeName}.archive`);
			const workDir = join(stagingWorkDir, `side-store-${transfer.storeName}-work`);
			try {
				const exported = await exportPeerTaskSideStoreArchive({
					transfer,
					context: {
						sourceWorkspaceId: input.workspaceId,
						sourceRepositoryPath: input.workspacePath,
						sourceTaskId: found.card.id,
						sourceTaskIncarnationCreatedAtEpochMs: found.card.createdAt,
						sourceTaskConversationSessionIds: [...sessionIds],
						scratchDirectoryPath: workDir,
					},
					outputPath: archivePath,
					archiveFormatVersion: 2,
					compressionEncoding,
				});
				if (exported) {
					const contentFingerprintSha256 = await computePortableFileSetArchiveContentFingerprint(archivePath);
					const { header } = await readPortableFileSetArchiveHeader(archivePath);
					const uncompressedBytes = header.files.reduce((sum, entry) => sum + entry.byteLength, 0);
					await adoptFileBlob({
						sourceFilePath: archivePath,
						kind: "side_store_snapshot",
						label: transfer.storeName,
						uncompressedByteLength: uncompressedBytes,
						compressionEncoding,
						contentFingerprintSha256,
					});
					sideStoreContentFingerprints[transfer.storeName] = contentFingerprintSha256;
				} else {
					sideStoreContentFingerprints[transfer.storeName] = EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256;
				}
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				notices.push({
					code: "side_store_not_transferred",
					sideStoreName: transfer.storeName,
					message: `${transfer.storeDisplayName}没能随胶囊导出：${error instanceof Error ? error.message : String(error)}`,
				});
			} finally {
				await rm(archivePath, { force: true }).catch(() => undefined);
				await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
			}
		}

		// 7. 主会话降级交接材料（计划正文 + 最后一条回复）。
		let capturedFallbackPlanMarkdown: string | null = null;
		if (input.collectTaskMainSessionHandoverMaterial) {
			const mainSummary = sessionSummaries.find((summary) => summary.taskId === mainSessionId) ?? null;
			if (mainSummary) {
				try {
					const handoverMaterial = await collectPeerTaskMainSessionFallbackHandoverMaterial({
						workspaceId: input.workspaceId,
						card: found.card,
						mainSessionSummary: mainSummary,
						workspacePath: pathInfo.path,
						collectMaterial: input.collectTaskMainSessionHandoverMaterial,
					});
					if (handoverMaterial) {
						capturedFallbackPlanMarkdown = handoverMaterial.planText;
						await recordBufferBlob({
							buffer: Buffer.from(JSON.stringify(handoverMaterial), "utf8"),
							kind: "side_store_snapshot",
							label: MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
						});
					}
				} catch (error) {
					if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
					notices.push({
						code: "main_session_fallback_handover_material_not_captured",
						message: `主会话的计划正文与最后一条回复没能随胶囊带上：${error instanceof Error ? error.message : String(error)}`,
					});
				}
			}
		}

		// 8. Canonical Plan Store + ~/.claude/plans（复用 Wave 1 单一格式，绝不造第二套 Plan 格式）。
		const existingCanonicalPlans = await readTaskCanonicalPlanStoreIndex({
			workspaceId: input.workspaceId,
			taskId: found.card.id,
			taskIncarnationCreatedAtEpochMs: found.card.createdAt,
		});
		const hasAnyNativeSessionIdentity = sessionSummaries.some((summary) =>
			Boolean(summary.agentNativeConversationSessionIdentity),
		);
		if (
			pathInfo.exists ||
			capturedFallbackPlanMarkdown ||
			existingCanonicalPlans.length > 0 ||
			hasAnyNativeSessionIdentity
		) {
			const planArchivePath = join(stagingWorkDir, "task-plans.archive");
			const planWorkDir = join(stagingWorkDir, "task-plans-work");
			try {
				const planTranscriptFilePaths = new Set<string>();
				const recordedOtherPaths = new Set<string>();
				for (const summary of sessionSummaries) {
					for (const otherPath of summary.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances ??
						[]) {
						if (otherPath) recordedOtherPaths.add(otherPath);
					}
					const identity = summary.agentNativeConversationSessionIdentity;
					if (!identity) continue;
					for (const filePath of await listSourceConversationTranscriptFilePathsViaAdapter({
						agentId: summary.agentId,
						nativeSessionId: identity.nativeSessionId,
						transcriptPath: identity.transcriptPath,
						worktreePath: pathInfo.exists ? pathInfo.path : null,
						registry: harnessRegistry,
					})) {
						planTranscriptFilePaths.add(filePath);
					}
				}
				const exportedPlans = await exportPeerTaskPlansArchive({
					transcriptFilePaths: [...planTranscriptFilePaths],
					worktreePath: pathInfo.path,
					fallbackInlinePlanMarkdown: capturedFallbackPlanMarkdown,
					outputPath: planArchivePath,
					scratchDirectoryPath: planWorkDir,
					maximumBytes: Math.min(
						MAXIMUM_TASK_PLANS_ARCHIVE_BYTES,
						Math.max(0, maximumTotalUncompressedBytes - totalUncompressedBytes),
					),
					archiveFormatVersion: 2,
					compressionEncoding,
					sourceWorkspaceId: input.workspaceId,
					sourceTaskId: found.card.id,
					sourceTaskIncarnationCreatedAtEpochMs: found.card.createdAt,
					recordedOtherInstanceWorkspacePaths: [...recordedOtherPaths],
				});
				if (exportedPlans) {
					const contentFingerprintSha256 = await computePortableFileSetArchiveContentFingerprint(planArchivePath);
					const { header } = await readPortableFileSetArchiveHeader(planArchivePath);
					const uncompressedBytes = header.files.reduce((sum, entry) => sum + entry.byteLength, 0);
					await adoptFileBlob({
						sourceFilePath: planArchivePath,
						kind: "side_store_snapshot",
						label: PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL,
						uncompressedByteLength: uncompressedBytes,
						compressionEncoding,
						contentFingerprintSha256,
					});
					// 重连合龙在源机端仅基于磁盘上的 Canonical Plan / ~/.claude/plans / 工作树 .plan 复算指纹
					// （不依赖可能随重启消失的内存内联回退正文；内联计划若发生变化会由 task_sessions_state 指纹捕获）。
					// 因此当导出携带了内联回退正文时，合龙基线按 fallbackInlinePlanMarkdown=null 同口径计算，避免未改动的源卡误判分叉。
					if (capturedFallbackPlanMarkdown && capturedFallbackPlanMarkdown.trim().length > 0) {
						const baselinePlanArchivePath = join(stagingWorkDir, "task-plans-baseline.archive");
						const baselinePlanWorkDir = join(stagingWorkDir, "task-plans-baseline-work");
						try {
							const baselinePlans = await exportPeerTaskPlansArchive({
								transcriptFilePaths: [...planTranscriptFilePaths],
								worktreePath: pathInfo.path,
								fallbackInlinePlanMarkdown: null,
								outputPath: baselinePlanArchivePath,
								scratchDirectoryPath: baselinePlanWorkDir,
								maximumBytes: MAXIMUM_TASK_PLANS_ARCHIVE_BYTES,
								archiveFormatVersion: 2,
								compressionEncoding: "identity",
								sourceWorkspaceId: input.workspaceId,
								sourceTaskId: found.card.id,
								sourceTaskIncarnationCreatedAtEpochMs: found.card.createdAt,
								recordedOtherInstanceWorkspacePaths: [...recordedOtherPaths],
							});
							sideStoreContentFingerprints[PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL] = baselinePlans
								? await computePortableFileSetArchiveContentFingerprint(baselinePlanArchivePath)
								: EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256;
						} finally {
							await rm(baselinePlanArchivePath, { force: true }).catch(() => undefined);
							await rm(baselinePlanWorkDir, { recursive: true, force: true }).catch(() => undefined);
						}
					} else {
						sideStoreContentFingerprints[PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL] = contentFingerprintSha256;
					}
				} else {
					sideStoreContentFingerprints[PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL] =
						EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256;
				}
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				notices.push({
					code: "task_plans_not_transferred",
					message: `任务的 Plan 文件没能随胶囊带上：${error instanceof Error ? error.message : String(error)}`,
				});
			} finally {
				await rm(planArchivePath, { force: true }).catch(() => undefined);
				await rm(planWorkDir, { recursive: true, force: true }).catch(() => undefined);
			}
		} else {
			sideStoreContentFingerprints[PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL] =
				EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256;
		}

		// 9. 受管暂存区 KANBAN_TASK_SCRATCH_DIR（64 MiB 软上限 + .env/凭据硬排除）。
		{
			const scratchArchivePath = join(stagingWorkDir, "task-scratch.archive");
			try {
				const exportedScratch = await exportPeerTaskScratchDirArchive({
					workspaceId: input.workspaceId,
					taskId: found.card.id,
					outputPath: scratchArchivePath,
					softLimitBytes: input.scratchDirSoftLimitBytes,
					archiveFormatVersion: 2,
					compressionEncoding,
					maximumTotalUncompressedBytes: Math.max(0, maximumTotalUncompressedBytes - totalUncompressedBytes),
				});
				notices.push(...exportedScratch.notices);
				sideStoreContentFingerprints[PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL] =
					exportedScratch.contentFingerprintSha256;
				if (exportedScratch.exported) {
					await adoptFileBlob({
						sourceFilePath: scratchArchivePath,
						kind: "side_store_snapshot",
						label: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
						uncompressedByteLength: exportedScratch.uncompressedByteLength,
						compressionEncoding,
						contentFingerprintSha256: exportedScratch.contentFingerprintSha256,
					});
				}
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				if (error instanceof Error && /超出.*上限|exceeds.*limit/iu.test(error.message)) {
					throw new TaskCapsuleHardLimitExceededError(error.message);
				}
				notices.push({
					code: "task_scratch_dir_not_transferred",
					sideStoreName: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
					message: `受管暂存区没能随胶囊带上：${error instanceof Error ? error.message : String(error)}`,
				});
			} finally {
				await rm(scratchArchivePath, { force: true }).catch(() => undefined);
			}
		}

		// 10. 可选关系邻域快照、创始来源快照、Done 结案历史。
		if (input.readSourceTaskRelationNeighborhood) {
			try {
				const neighborhood = await input.readSourceTaskRelationNeighborhood({
					workspaceId: input.workspaceId,
					taskId: found.card.id,
					taskIncarnationCreatedAtEpochMs: found.card.createdAt,
				});
				const snapshotPayload = {
					subjectWorkUnit: neighborhood.subjectWorkUnit,
					recordedRelations: neighborhood.recordedRelations,
					assertedRelations: neighborhood.assertedRelations,
					neighborWorkUnits: neighborhood.neighborWorkUnits,
					renderedNeighborhoodSummaryText: neighborhood.renderedNeighborhoodSummaryText,
					capturedAtEpochMs,
				};
				await recordBufferBlob({
					buffer: Buffer.from(JSON.stringify(snapshotPayload), "utf8"),
					kind: "side_store_snapshot",
					label: SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
				});
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				// 关系邻域为可选上下文，读取失败不阻塞导出。
			}
		}
		if (input.readSourceTaskCreationOrigin) {
			try {
				const creationOrigin = await input.readSourceTaskCreationOrigin({
					workspaceId: input.workspaceId,
					taskId: found.card.id,
					taskIncarnationCreatedAtEpochMs: found.card.createdAt,
				});
				if (creationOrigin) {
					await recordBufferBlob({
						buffer: Buffer.from(JSON.stringify(creationOrigin), "utf8"),
						kind: "side_store_snapshot",
						label: TASK_CREATION_ORIGIN_SNAPSHOT_LABEL,
					});
				}
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				// 创始来源为可选上下文，读取失败不阻塞导出。
			}
		}
		if (isDoneTask) {
			try {
				const history = await readTaskClosureHistory({
					workspaceId: input.workspaceId,
					taskId: found.card.id,
					taskIncarnationCreatedAtEpochMs: found.card.createdAt,
				});
				if (history.records.length > 0) {
					const sanitizedRecords = history.records.map(sanitizeTaskClosureRecordForPortableArchive);
					await recordBufferBlob({
						buffer: Buffer.from(JSON.stringify({ records: sanitizedRecords }), "utf8"),
						kind: "side_store_snapshot",
						label: TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL,
					});
				}
			} catch (error) {
				if (error instanceof TaskCapsuleHardLimitExceededError) throw error;
				// 结案历史为可选补充，读取失败不阻塞导出。
			}
		}

		// 固定使用导出原生归档前捕获的基线指纹；若导出期间活转录发生并发追加，frozen_quiesced 直接中止，
		// online_consistent_snapshot 保留 pre-export 基线确保源机重连时宁可判分叉也绝不把缺少新消息的源卡误围栏为 released。
		sideStoreContentFingerprints[TASK_CAPSULE_SESSIONS_STATE_FINGERPRINT_LABEL] = preExportSessionsStateFingerprint;
		if (consistencyMode === "frozen_quiesced") {
			const postExportSessionsStateFingerprint = await computeTaskCapsuleSessionsStateFingerprint({
				sessionSummaries,
				worktreePath: pathInfo.exists ? pathInfo.path : null,
				harnessPortabilityRegistry: harnessRegistry,
			});
			if (postExportSessionsStateFingerprint !== preExportSessionsStateFingerprint) {
				throw new Error("严格冻结导出期间任务会话摘要或原生对话转录发生了变化，已中止导出。");
			}
		}

		const aggregatedTimestamps = aggregateTrustedSessionTimestamps(sessionSummaries);
		const originalTaskCreatedAtEpochMs = await resolveOriginalTaskCreatedAtEpochMs({
			workspaceId: input.workspaceId,
			card: found.card,
		});

		const manifest: TaskCapsuleV1Manifest = taskCapsuleV1ManifestSchema.parse({
			schemaVersion: TASK_CAPSULE_SCHEMA_VERSION,
			capsuleId,
			capsuleKind,
			consistencyMode,
			capturedAtEpochMs,
			exclusionPolicySchemaVersion: MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION,
			sourceInstance: {
				persistentKanbanInstanceId: instanceIdentity.persistentKanbanInstanceId,
				displayName: instanceIdentity.displayName,
			},
			sourceProject: {
				workspaceId: input.workspaceId,
				repositoryDirectoryName: basename(input.workspacePath),
				originUrlWithoutCredentials,
			},
			sourceTask: {
				workspaceId: input.workspaceId,
				taskId: found.card.id,
				taskIncarnationCreatedAtEpochMs: found.card.createdAt,
			},
			sourceTaskTitle: found.card.title ?? null,
			boardColumnId: found.columnId,
			transferMode,
			timestamps: {
				originalTaskCreatedAtEpochMs,
				sourceCardCreatedAtEpochMs: found.card.createdAt,
				sourceCardUpdatedAtEpochMs: found.card.updatedAt,
				taskDescriptionLastUpdatedAtEpochMs: found.card.taskDescriptionLastUpdatedAt ?? null,
				lastEffectiveAgentConversationActivityObservation:
					aggregatedTimestamps.lastEffectiveAgentConversationActivityObservation,
				lastAgentConversationUserHandoffObservation:
					aggregatedTimestamps.lastAgentConversationUserHandoffObservation,
			},
			portableClosureSummary,
			git: gitMaterial,
			sessionPortabilitySummaries,
			reconciliationBaseline: {
				sourceCardUpdatedAtEpochMs: found.card.updatedAt,
				sourceBoardColumnId: found.columnId,
				sideStoreContentFingerprints,
			},
			blobs,
			notices,
		});

		const manifestSha256 = computePeerTaskReleaseManifestSha256(manifest);
		const manifestJsonText = JSON.stringify(manifest, null, 2);
		const envelope: TaskCapsuleV1Envelope = taskCapsuleV1EnvelopeSchema.parse({
			schemaVersion: TASK_CAPSULE_SCHEMA_VERSION,
			capsuleFormat: TASK_CAPSULE_ARCHIVE_FORMAT_TAG,
			capsuleId,
			manifestSha256,
			capturedAtEpochMs,
		});

		const stagingManifestPath = join(stagingRoot, TASK_CAPSULE_MANIFEST_FILENAME);
		const stagingEnvelopePath = join(stagingRoot, TASK_CAPSULE_ENVELOPE_FILENAME);
		await writeFile(stagingManifestPath, manifestJsonText, { mode: 0o600 });
		await writeFile(stagingEnvelopePath, JSON.stringify(envelope, null, 2), { mode: 0o600 });
		await rm(stagingWorkDir, { recursive: true, force: true });

		if (carrierFormat === "directory") {
			const existingOutputStat = await lstat(resolvedOutputPath).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (existingOutputStat) {
				if (!existingOutputStat.isDirectory() || existingOutputStat.isSymbolicLink()) {
					throw new Error(`输出目录路径已存在且不是普通目录：${resolvedOutputPath}`);
				}
				const existingEntries = await readdir(resolvedOutputPath);
				if (existingEntries.length > 0) {
					throw new Error(`输出目录非空，拒绝覆盖：${resolvedOutputPath}`);
				}
				await rm(resolvedOutputPath, { recursive: true, force: true });
			}
			await mkdir(dirname(resolvedOutputPath), { recursive: true, mode: 0o700 });
			await rename(stagingRoot, resolvedOutputPath);
		} else {
			// 单文件载体：外层固定 identity，避免对内层已压缩 v2 blob 与 git bundle 做无收益二次压缩。
			const uniqueBlobSha256s = [...new Set(blobs.map((blob) => blob.sha256))].sort();
			await writePortableFileSetArchive({
				outputPath: resolvedOutputPath,
				metadata: envelope,
				files: [
					{ sourcePath: stagingManifestPath, relativePath: TASK_CAPSULE_MANIFEST_FILENAME },
					{ sourcePath: stagingEnvelopePath, relativePath: TASK_CAPSULE_ENVELOPE_FILENAME },
					...uniqueBlobSha256s.map((sha256) => ({
						sourcePath: join(stagingBlobsDir, sha256),
						relativePath: `${TASK_CAPSULE_BLOBS_DIRECTORY_NAME}/${sha256}`,
					})),
				],
				archiveFormatVersion: 2,
				compressionEncoding: "identity",
				maximumTotalUncompressedBytes,
			});
			await rm(stagingRoot, { recursive: true, force: true });
		}

		return {
			outputPath: resolvedOutputPath,
			carrierFormat,
			manifestSha256,
			manifest,
			totalUncompressedBytes,
		};
	} catch (error) {
		await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	} finally {
		if (transferMode === "git_worktree") {
			await deleteGitRefsUnderKanbanPrefixBestEffort(input.workspacePath, capsuleGitRefPrefix);
		}
	}
}
