import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isLocalNativeChatSession } from "../../core/agent-catalog";
import type { RuntimeBoardCard, RuntimeBoardColumnId, RuntimeTaskSessionSummary } from "../../core/api-contract";
import { projectSessionSummaryForPeerV1 } from "../../core/peer-kanban-instance-ingress-request-and-response-safeguards";
import type {
	PeerInstanceTaskIncarnationReference,
	RuntimeTaskPeerInstanceOwnershipTransfer,
	TaskReleasingToPeerInstanceClaimedTaskTerminalState,
} from "../../core/peer-task-claim-contract";
import {
	type PeerTaskClaimReadbackEvidence,
	type PeerTaskReleaseAbortReason,
	type PeerTaskReleaseBlocker,
	type PeerTaskReleaseCancelResponse,
	type PeerTaskReleaseCommitResponse,
	type PeerTaskReleaseGitMaterial,
	type PeerTaskReleaseMaterialBlob,
	type PeerTaskReleaseMaterialManifest,
	type PeerTaskReleaseNotice,
	type PeerTaskReleasePreviewRequest,
	type PeerTaskReleasePreviewResponse,
	type PeerTaskReleasePreviewTask,
	type PeerTaskReleaseReconcileOfflineCapsuleTakeoverRequest,
	type PeerTaskReleaseReconcileOfflineCapsuleTakeoverResponse,
	type PeerTaskReleaseRequestItem,
	type PeerTaskReleaseRequestOutcome,
	type PeerTaskReleaseStatus,
	type PeerTaskReleaseSyncClaimedTaskTerminalStateRequest,
	type PeerTaskReleaseSyncClaimedTaskTerminalStateResponse,
	type PeerTaskReleaseTransferMode,
	peerTaskReleaseMaterialManifestSchema,
} from "../../core/peer-task-claim-protocol-contract";
import { isAgentSessionCurrentlyGeneratingResponse, resolveSessionFacets } from "../../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../../core/task-main-conversation-session-binding";
import { buildTaskCardDetailUserShellTerminalSessionTaskId } from "../../core/user-shell-terminal-session-task-id";
import type { GetRelationNeighborhoodSummaryResponse } from "../../core/work-unit-relation-read-api-contract";
import type { PeerKanbanInstanceRequestOrigin } from "../../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { recordTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseWithoutBlocking } from "../../inter-work-unit-relation-ledger/task-continued-on-other-kanban-instance-after-peer-task-release-event-recording";
import { readAgentRaisedPendingUserDecisions } from "../../state/agent-raised-pending-user-decision-store";
import { writeTaskCardPeerInstanceOwnershipTransfer } from "../../state/task-peer-instance-ownership-transfer-card-writes";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadPersistedWorkspaceStateById, loadWorkspaceBoardById } from "../../state/workspace-state";
import {
	isTaskClosureOrReopeningInProgress,
	withTaskClosureLifecycleLocks,
} from "../../task-closure/task-closure-operation-store";
import { readTaskCommandExecutions } from "../../task-command-execution/task-command-execution-store";
import {
	hasSameProcessGeneration,
	readProcessIdentity,
} from "../../task-command-execution/task-command-execution-supervisor";
import { filterLocalExistingGitCommitOids, runGit } from "../../workspace/git-utils";
import {
	captureGitWorkingStateForTransfer,
	computeGitWorkingStateTrees,
	createGitBundleForWorkingStateTransfer,
	inspectGitWorkingStateTransferReadiness,
	verifyGitWorkingStateMatchesTrees,
} from "../../workspace/git-working-state-transfer";
import { getTaskWorkspacePathInfo } from "../../workspace/task-worktree";
import {
	getDefaultHarnessPortabilityAdapterRegistry,
	type HarnessPortabilityAdapterRegistry,
} from "../harness-portability/harness-portability-registry";
import { listIssuedPeerKanbanInstanceAccessGrants } from "../issued-peer-kanban-instance-access-grant-store";
import { isMaterialBlobKindIncompressible } from "../migration-coverage-exclusion-policy";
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
	peerTaskMainSessionFallbackHandoverMaterialSchema,
} from "../peer-task-native-conversation/peer-task-main-session-fallback-handover-material";
import {
	exportPeerTaskNativeConversationArchive,
	forecastPeerTaskSessionContinuation,
	listSourceConversationTranscriptFilePathsViaAdapter,
} from "../peer-task-native-conversation/peer-task-native-conversation-transfer";
import {
	exportPeerTaskTurnCheckpointBundle,
	PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
} from "../peer-task-native-conversation/peer-task-turn-checkpoint-transfer";
import {
	computePortableFileSetArchiveContentFingerprint,
	selectPortableArchiveCompressionEncoding,
} from "../peer-task-native-conversation/portable-file-set-archive";
import {
	computePeerTaskScratchDirContentFingerprint,
	exportPeerTaskScratchDirArchive,
	PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
} from "../peer-task-side-stores/peer-task-scratch-dir-transfer";
import {
	exportPeerTaskSideStoreArchive,
	type PeerTaskSideStoreTransfer,
	SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
} from "../peer-task-side-stores/peer-task-side-store-transfer";
import { createPeerTaskSideStoreTransfers } from "../peer-task-side-stores/peer-task-side-store-transfers";
import { readPeerKanbanInstanceAccessLocalSettings } from "../persistent-kanban-instance-identity-store";
import { sanitizeTaskClosureRecordForPortableArchive } from "../task-capsule/task-capsule-export-service";
import {
	computeTaskCapsuleSessionsStateFingerprint,
	EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256,
	TASK_CAPSULE_SESSIONS_STATE_FINGERPRINT_LABEL,
} from "../task-capsule/task-capsule-reconciliation-fingerprints";
import {
	buildPeerTaskReleaseKey,
	computePeerTaskReleaseManifestSha256,
	fingerprintPeerTaskReleaseRequest,
	isPeerTaskReleaseRecordOpen,
	listWorkspaceIdsWithPeerTaskReleaseJournals,
	type PeerTaskReleaseRecord,
	peerTaskReleaseJournalStoreFor,
	projectPeerTaskReleaseStatus,
	withReplacedPeerTaskReleaseRecord,
} from "./peer-task-release-journal";
import {
	adoptPeerTaskReleaseMaterialFile,
	clearPeerTaskReleaseBatchScratchDirectoryAtStartup,
	createPeerTaskReleaseBatchScratchFilePath,
	ensurePeerTaskReleaseMaterialDirectory,
	hashPeerTaskReleaseMaterialFile,
	linkPeerTaskReleaseMaterialFileIntoClaim,
	peerTaskReleaseFrozenWorktreeIndexPathFor,
	peerTaskReleaseMaterialScratchPathFor,
	readPeerTaskReleaseMaterialChunk,
	removePeerTaskReleaseBatchScratchFile,
	removePeerTaskReleaseMaterial,
	resolvePeerTaskReleaseMaterialBlobFileInfo,
	writePeerTaskReleaseMaterialBuffer,
} from "./peer-task-release-material-store";

const localChatBlocker = {
	code: "git_working_state_not_transferable",
	detailCode: "local_native_chat_binding",
	message: "Codex 原生对话的线程和登录绑定仅保存在本机，当前不能跨设备认领。",
} satisfies PeerTaskReleaseBlocker;

// 已冻结的原件不能改写，活动看板又已忽略旧开关。旧接收端可能已下载材料，恢复与最终确认都要核对原件。
async function frozenCardRejection(record: PeerTaskReleaseRecord): Promise<string | null> {
	if (record.phase !== "frozen") return null;
	const blob = record.manifest?.blobs.find((item) => item.kind === "task_card_snapshot");
	const unreadable = "无法核对冻结的卡片快照，无法继续迁出。请重新认领。";
	if (!blob) return unreadable;
	try {
		const info = await resolvePeerTaskReleaseMaterialBlobFileInfo({ claimId: record.claimId, sha256: blob.sha256 });
		if (!info || info.byteLength !== blob.byteLength) return unreadable;
		const bytes = await readFile(info.filePath);
		if (createHash("sha256").update(bytes).digest("hex") !== blob.sha256) return unreadable;
		const snapshot: {
			card: Pick<
				RuntimeBoardCard,
				"autoReviewEnabled" | "initialSessionTransport" | "resumeSessionTransport" | "sessionTransportSwitch"
			>;
		} = JSON.parse(bytes.toString("utf8"));
		if (
			snapshot.card.initialSessionTransport ||
			snapshot.card.resumeSessionTransport ||
			snapshot.card.sessionTransportSwitch
		)
			return localChatBlocker.message;
		return snapshot.card.autoReviewEnabled === true
			? "冻结的卡片仍开启了已退役的自动评审，无法继续迁出。请重新认领。"
			: null;
	} catch {
		// 无法核实旧开关时仍须通过既有中止流程解除来源围栏。
		return unreadable;
	}
}

// 所属实例 A 的迁出服务：受理来访实例 B 的认领请求，设围栏、停会话、冻结材料，核对 B 的回读证据后写 released。
// 调用只有 B→A 一个方向，A 只被动应答；B 的认领作业驱动全程。不变式见 docs/peer-kanban-instance-task-claim.md：
// - I1：从 requested 起 A 卡被围栏（卡片字段 + 同步登记），启动、输入、工作树改动一律拒绝；
// - I2：released 只在 B 的回读证据与冻结清单一致、并且 A 在锁内重算工作树确认冻结后没被改动时写入，之后不可取消；
// - 锁序：closure 锁 → 迁出记录锁 → 看板锁。启动路径也先取 closure 锁。
// commit 之前（requested / frozen）的记录有租约：B 每次调用都会续租，超时未来则自动中止并解除围栏，不需要人介入。

const KANBAN_RUNTIME_SYSTEM_COMPONENT_NAME = "peer_task_release_service";
const DEFAULT_LEASE_DURATION_MS = 10 * 60 * 1000;
const DEFAULT_FREEZE_POLL_INTERVAL_MS = 2_000;
const PROCESS_EXIT_WAIT_LIMIT_MS = 120_000;
const DEFAULT_MAXIMUM_TRANSFER_BYTES = 1024 * 1024 * 1024;

export interface PeerTaskReleaseWorkspaceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface PeerTaskReleaseServiceDependencies {
	listTaskSessionSummariesLiveInRuntimeProcessMemory: (workspaceId: string) => RuntimeTaskSessionSummary[];
	stopTaskConversationSession: (
		scope: PeerTaskReleaseWorkspaceScope,
		taskConversationSessionId: string,
	) => Promise<{ error?: string | null }>;
	resolveWorkspacePathById: (workspaceId: string) => Promise<string | null>;
	// 各会话的排队投递（只看投递状态）。由 runtime 注入，缺省视为没有排队。
	readQueuedTaskPromptDeliveryStatesBySessionId?: (
		workspaceId: string,
	) => Promise<Record<string, ReadonlyArray<{ deliveryState: string }>>>;
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => void | Promise<void>;
	warn: (message: string) => void;
	now?: () => number;
	leaseDurationMs?: number;
	freezePollIntervalMs?: number;
	maximumTransferBytes?: number;
	// 测试注入：缺省导出全部附属存储（prompts、可视化、findings、部署后验证定义、commit provenance）。
	sideStoreTransfers?: PeerTaskSideStoreTransfer[];
	// 冻结时读来源卡的一度关系邻域（只读快照随材料给认领方）；缺省不带。
	readSourceTaskRelationNeighborhood?: (input: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
	}) => Promise<GetRelationNeighborhoodSummaryResponse>;
	// 主会话交接的材料组装器（runtime 注入）：冻结时用它取主会话的计划正文与最后一条回复，主会话 fallback 成
	// 全新会话时交给新会话。缺省不带这份材料。
	collectTaskMainSessionHandoverMaterial?: CollectTaskMainSessionHandoverMaterialForPeerTaskFallback;
	// 测试注入：同一批的卡等兄弟采集完、共用一个 bundle 的最长等待（缺省 60 秒）。
	releaseBatchBarrierTimeoutMs?: number;
	// 测试注入：写「由另一实例接续」账本事件（缺省写进本 runtime 激活的 live 捕获）。
	recordTaskContinuationOnOtherKanbanInstance?: typeof recordTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseWithoutBlocking;
	// 可注入 Harness 便携性适配器注册表（默认含 Claude L4 / Codex L3 / Retired Cline L0 / L1 回落）。
	harnessPortabilityRegistry?: HarnessPortabilityAdapterRegistry;
}

export class PeerTaskReleaseRequestRejectedError extends Error {}

const MAXIMUM_SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_BYTES = 512 * 1024;
const DEFAULT_RELEASE_BATCH_BARRIER_TIMEOUT_MS = 60_000;
const RELEASE_BATCH_BARRIER_POLL_MS = 200;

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

// HTTP(S) 地址里的用户名可能是访问令牌，须与密码一并移除。
// SSH 等协议依赖用户名选择登录账号，删除它会退回本机默认账号，因此只移除密码。
export function stripCredentialsFromRemoteUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") parsed.username = "";
		parsed.password = "";
		return parsed.toString();
	} catch {
		// scp 形式（git@host:path）不含口令，原样返回。
		return url;
	}
}

function collectTaskConversationSessionIds(
	card: RuntimeBoardCard,
	summaries: RuntimeTaskSessionSummary[],
): Set<string> {
	const ids = new Set([card.id, resolveMainTaskConversationSessionId(card)]);
	for (const summary of summaries)
		if (summary.taskConversationSessionMetadata?.workspaceTaskId === card.id) ids.add(summary.taskId);
	return ids;
}

// 迁出材料不包含本机绑定。未启动的卡、已停机的会话和旧主会话都要保护。
function hasLocalChatBinding(card: RuntimeBoardCard, summaries: RuntimeTaskSessionSummary[]): boolean {
	if (card.initialSessionTransport || card.resumeSessionTransport || card.sessionTransportSwitch) return true;
	const ids = collectTaskConversationSessionIds(card, summaries);
	return summaries.some((summary) => ids.has(summary.taskId) && isLocalNativeChatSession(summary));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

export function createPeerTaskReleaseService(deps: PeerTaskReleaseServiceDependencies) {
	const now = deps.now ?? Date.now;
	const leaseDurationMs = deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
	const freezePollIntervalMs = deps.freezePollIntervalMs ?? DEFAULT_FREEZE_POLL_INTERVAL_MS;
	const harnessRegistry = deps.harnessPortabilityRegistry ?? getDefaultHarnessPortabilityAdapterRegistry();
	// 租约只在内存里：A 重启后所有未结束记录从重启时刻重新计时，只会延长、不会提前过期。
	const leaseByReleaseKey = new Map<
		string,
		{ workspaceId: string; deadlineEpochMs: number; checkedCardSha256?: string }
	>();
	const freezeJobsByReleaseKey = new Map<string, Promise<void>>();
	let leaseSweeper: NodeJS.Timeout | null = null;
	let closed = false;

	const intentFor = (kind: string) =>
		buildTaskMutationIntentForKanbanRuntimeSystemComponent(kind, KANBAN_RUNTIME_SYSTEM_COMPONENT_NAME);

	const touchLease = (workspaceId: string, record: PeerTaskReleaseRecord, checkedCardSha256?: string) => {
		if (isPeerTaskReleaseRecordOpen(record))
			leaseByReleaseKey.set(record.releaseKey, {
				workspaceId,
				deadlineEpochMs: now() + leaseDurationMs,
				checkedCardSha256: checkedCardSha256 ?? leaseByReleaseKey.get(record.releaseKey)?.checkedCardSha256,
			});
		else leaseByReleaseKey.delete(record.releaseKey);
	};

	const findRecord = async (workspaceId: string, releaseKey: string) =>
		(await peerTaskReleaseJournalStoreFor(workspaceId).read()).releases.find(
			(record) => record.releaseKey === releaseKey,
		) ?? null;

	const isClaimIdUsedByAnotherRelease = async (
		workspaceId: string,
		releasesOfThisWorkspace: readonly PeerTaskReleaseRecord[],
		claimId: string,
	): Promise<boolean> => {
		if (releasesOfThisWorkspace.some((record) => record.claimId === claimId)) return true;
		for (const otherWorkspaceId of await listWorkspaceIdsWithPeerTaskReleaseJournals()) {
			if (otherWorkspaceId === workspaceId) continue;
			const others = (await peerTaskReleaseJournalStoreFor(otherWorkspaceId).read()).releases;
			if (others.some((record) => record.claimId === claimId)) return true;
		}
		return false;
	};

	// 对账类调用（状态、提交、确认、取消）的记录定位：先按本 grant 的键找；找不到时，按同一来访实例（签发 grant 时绑定的
	// 持久实例 ID）与 claimId 找回。来访实例重新配对后拿到的是新 grant，旧 grant 名下已迁出、待确认的记录仍要能对上，
	// 否则对方只能把「找不到」当作结果未知，永远停在待接续。新的受理与材料读取不走这条找回。
	const resolveReleaseKeyForReconciliation = async (
		workspaceId: string,
		origin: PeerKanbanInstanceRequestOrigin,
		claimId: string,
	): Promise<string> => {
		const exactKey = buildPeerTaskReleaseKey(origin.peerKanbanInstanceAccessGrantId, claimId);
		const releases = (await peerTaskReleaseJournalStoreFor(workspaceId).read()).releases;
		if (releases.some((record) => record.releaseKey === exactKey)) return exactKey;
		return (
			releases.find(
				(record) =>
					record.claimId === claimId &&
					record.claimingPeerInstance.persistentKanbanInstanceId === origin.originPersistentKanbanInstanceId,
			)?.releaseKey ?? exactKey
		);
	};

	const broadcast = (scope: PeerTaskReleaseWorkspaceScope) => {
		void Promise.resolve(deps.broadcastRuntimeWorkspaceStateUpdated(scope.workspaceId, scope.workspacePath)).catch(
			() => undefined,
		);
	};

	const releasingTransferOf = (
		record: PeerTaskReleaseRecord,
		phase: "requested" | "frozen" | "released",
	): RuntimeTaskPeerInstanceOwnershipTransfer => ({
		role: "releasing_to_peer_instance",
		claimId: record.claimId,
		claimingPeerInstance: { ...record.claimingPeerInstance, grantId: record.grantId },
		phase,
		busyStrategy: record.busyStrategy,
		requestedAtEpochMs: record.requestedAtEpochMs,
		lastChangedAtEpochMs: now(),
		...(record.claimedTaskOnPeerInstance ? { claimedTaskOnPeerInstance: record.claimedTaskOnPeerInstance } : {}),
		...(phase === "released" && record.claimedTaskTerminalState
			? { claimedTaskTerminalState: record.claimedTaskTerminalState }
			: {}),
	});

	const writeCardTransfer = async (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
		next: RuntimeTaskPeerInstanceOwnershipTransfer | undefined,
		expectedClaimIdBeforeWrite: string | null,
		intentKind: string,
		options?: { moveReleasedTombstoneToTrash?: boolean },
	) => {
		await writeTaskCardPeerInstanceOwnershipTransfer({
			workspaceId: scope.workspaceId,
			workspacePath: scope.workspacePath,
			taskId: record.sourceTask.taskId,
			taskIncarnationCreatedAtEpochMs: record.sourceTask.taskIncarnationCreatedAtEpochMs,
			expectedClaimIdBeforeWrite,
			nextTransfer: next,
			...(options?.moveReleasedTombstoneToTrash ? { moveReleasedTombstoneToTrash: true } : {}),
			intent: intentFor(intentKind),
		});
		broadcast(scope);
	};

	const removeReleaseGitRefs = async (scope: PeerTaskReleaseWorkspaceScope, record: PeerTaskReleaseRecord) => {
		const prefix = `refs/kanban/task-peer-releases/${record.claimId}/`;
		const listed = await runGit(scope.workspacePath, ["for-each-ref", "--format=%(refname)", prefix]);
		for (const refName of listed.ok ? listed.stdout.split("\n").filter(Boolean) : [])
			await runGit(scope.workspacePath, ["update-ref", "-d", refName]);
	};

	const inspectTaskClosureOrReopeningState = async (
		scope: PeerTaskReleaseWorkspaceScope,
		card: RuntimeBoardCard,
	): Promise<{ inProgress: boolean; unreadableErrorMessage: string | null }> => {
		try {
			const inProgress = await isTaskClosureOrReopeningInProgress(
				{
					workspaceId: scope.workspaceId,
					taskId: card.id,
					taskIncarnationCreatedAtEpochMs: card.createdAt,
				},
				card.taskClosureOperationProgress,
			);
			return { inProgress, unreadableErrorMessage: null };
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			deps.warn(`检查任务 ${card.id} 结案/重开持久化状态失败，按保守拦截处理：${detail}`);
			return { inProgress: true, unreadableErrorMessage: detail };
		}
	};

	// ── 阻塞项 ────────────────────────────────────────────────────────────────────

	// 传输模式判定：Done 列走极轻只读归档；否则有工作树走完整迁移，无工作树无会话走只迁卡片。
	const resolveTransferMode = async (
		scope: PeerTaskReleaseWorkspaceScope,
		card: RuntimeBoardCard,
		columnId: RuntimeBoardColumnId,
		sessionSummaries: RuntimeTaskSessionSummary[],
	): Promise<PeerTaskReleaseTransferMode | null> => {
		if (columnId === "trash") return "done_read_only_archive";
		if (card.worktreeMode === "inplace") return null;
		if ((await resolveTaskWorktreePath(scope, card)).exists) return "git_worktree";
		if (!(await isTaskWorktreeDefinitelyAbsent(scope, card))) return null;
		const sessionIds = collectTaskConversationSessionIds(card, sessionSummaries);
		const hasSessions = sessionSummaries.some((summary) => sessionIds.has(summary.taskId));
		// 派生任务的首次启动条件（等来源任务合入）与预置的会话种子都绑在本机的记录上，只迁卡片会把它们丢掉：
		// 先在来源上启动它（有了工作树）再认领。
		if (card.independentTaskCreationProvenance || card.taskAgentSessionInitialization) return null;
		return hasSessions ? null : "card_only";
	};

	const collectCardLevelBlockers = async (
		scope: PeerTaskReleaseWorkspaceScope,
		found: { card: RuntimeBoardCard; columnId: RuntimeBoardColumnId } | null,
		expectedIncarnation: number | null,
		sessionSummaries: RuntimeTaskSessionSummary[],
		options: { cardOnlyTransferAllowed: boolean; doneReadOnlyArchiveTransferAllowed?: boolean },
	): Promise<PeerTaskReleaseBlocker[]> => {
		if (!found || (expectedIncarnation !== null && found.card.createdAt !== expectedIncarnation))
			return [{ code: "task_not_found_or_incarnation_changed", message: "任务不存在或已换代。" }];
		const { card, columnId } = found;
		if (hasLocalChatBinding(card, sessionSummaries)) return [localChatBlocker];
		const blockers: PeerTaskReleaseBlocker[] = [];
		const isDoneReadOnlyArchive = columnId === "trash" && options.doneReadOnlyArchiveTransferAllowed === true;
		if (columnId === "trash" && !isDoneReadOnlyArchive)
			blockers.push({ code: "task_closed_or_in_done", message: "任务已结案（Done），留在本机，不迁出。" });
		if (card.taskShelvingState?.isShelved)
			blockers.push({ code: "task_shelved", message: "任务已搁置；先取消搁置再认领。" });
		if (!isDoneReadOnlyArchive && card.worktreeMode === "inplace")
			blockers.push({
				code: "task_uses_inplace_worktree",
				message: "任务直接在项目目录里执行（inplace），没有独立工作树，无法迁出。",
			});
		if (
			!isDoneReadOnlyArchive &&
			card.worktreeMode !== "inplace" &&
			!(await resolveTaskWorktreePath(scope, card)).exists
		) {
			const transferMode = await resolveTransferMode(scope, card, columnId, sessionSummaries);
			// 没有工作树、也没有会话的卡可以只迁卡片——但只在认领方声明支持时（旧版认领方处理不了没有 Git 的清单）。
			if (transferMode !== "card_only")
				blockers.push({
					code: "task_worktree_missing",
					message:
						card.independentTaskCreationProvenance || card.taskAgentSessionInitialization
							? "任务还没有工作树，而它的首次启动条件或预置会话绑在本机，只迁卡片会丢掉；先在本机启动它再认领。"
							: "任务没有可确认的工作树（有会话记录、或工作树路径读不了），不能迁出。",
				});
			else if (!options.cardOnlyTransferAllowed)
				blockers.push({
					code: "task_worktree_missing",
					message: "任务还没有工作树（例如从未启动的 Backlog 卡）；认领方的版本不支持只迁卡片，升级后再认领。",
				});
		}
		if (card.externalWorkflowRunBinding)
			blockers.push({
				code: "task_has_external_workflow_binding",
				message: "任务绑定了外部工作流的 Run；它的业务阶段由所属插件判定，不能随卡迁走。",
			});
		const transfer = card.taskPeerInstanceOwnershipTransfer;
		if (transfer?.role === "releasing_to_peer_instance")
			blockers.push({
				code: "task_already_releasing_or_moved_out",
				message:
					transfer.phase === "released"
						? `任务已经迁到「${transfer.claimingPeerInstance.displayName}」。`
						: `任务正在迁到「${transfer.claimingPeerInstance.displayName}」。`,
			});
		if (transfer?.role === "claimed_from_peer_instance" && transfer.phase === "awaiting_source_release")
			blockers.push({
				code: "task_awaiting_release_from_its_own_source",
				message: "任务本身还在等它的来源实例确认迁出，激活之前不能再迁走。",
			});
		const closureState = await inspectTaskClosureOrReopeningState(scope, card);
		if (closureState.inProgress)
			blockers.push({
				code: "task_closure_in_progress",
				message: closureState.unreadableErrorMessage
					? "无法确认任务的结案或重开持久化状态，已保守阻止认领，请检查结案记录后再试。"
					: "任务正在结案或重开，完成后再认领。",
			});
		const handoverStatus = card.taskMainSessionHandover?.status;
		if (
			handoverStatus === "waiting_for_sessions_to_stop" ||
			handoverStatus === "report_delivery_pending" ||
			handoverStatus === "awaiting_user_message"
		)
			blockers.push({ code: "task_main_session_handover_in_progress", message: "主会话交接还没结束。" });
		const sessionIds = collectTaskConversationSessionIds(card, sessionSummaries);
		const queue = (await deps.readQueuedTaskPromptDeliveryStatesBySessionId?.(scope.workspaceId)) ?? {};
		for (const sessionId of sessionIds) {
			const unsettled = (queue[sessionId] ?? []).filter(
				(entry) =>
					entry.deliveryState === "queued" ||
					entry.deliveryState === "claimed_for_dispatch" ||
					entry.deliveryState === "handed_to_transport",
			);
			if (unsettled.length)
				blockers.push({
					code: "unsettled_queued_prompt_deliveries",
					message: `会话 ${sessionId} 还有 ${unsettled.length} 条排队中或投递中的消息；先让它们发完或取消。`,
					taskConversationSessionId: sessionId,
				});
		}
		const liveCommandExecutions = (await readTaskCommandExecutions(scope.workspaceId)).filter(
			(execution) =>
				execution.revokedAtEpochMs === null &&
				execution.launchState !== "exited" &&
				(execution.taskId === card.id || sessionIds.has(execution.originatingConversationSessionId)),
		);
		if (liveCommandExecutions.length)
			blockers.push({
				code: "live_task_command_executions",
				message: `任务还有 ${liveCommandExecutions.length} 个后台命令在执行；等它们结束或取消之后再认领。`,
			});
		const pendingDecisions = (await readAgentRaisedPendingUserDecisions(scope.workspaceId)).filter(
			(decision) => decision.status === "pending" && sessionIds.has(decision.taskId),
		);
		if (pendingDecisions.length)
			blockers.push({
				code: "pending_agent_raised_user_decisions",
				message: `agent 还有 ${pendingDecisions.length} 个待答问题；先答复或取消。`,
			});
		// 通过 HarnessPortabilityAdapter SPI 逐会话检查各代理特有的迁出阻塞项（例如 Claude /background、已退役 Cline）。
		for (const summary of sessionSummaries) {
			if (!sessionIds.has(summary.taskId)) continue;
			const adapter = harnessRegistry.getAdapter(summary.agentId);
			if (!adapter?.inspectReleaseBlockers) continue;
			const adapterBlockers = await adapter.inspectReleaseBlockers({
				summary,
				worktreePath: summary.workspacePath ?? null,
			});
			blockers.push(...adapterBlockers);
		}
		return blockers;
	};

	const resolveTaskWorktreePath = async (scope: PeerTaskReleaseWorkspaceScope, card: RuntimeBoardCard) =>
		await getTaskWorkspacePathInfo({
			cwd: scope.workspacePath,
			taskId: card.id,
			baseRef: card.baseRef,
			worktreeMode: card.worktreeMode,
		});

	// 只迁卡片要的是「确定没有工作树」：路径查询把任何访问错误都当作不存在，这里只认 ENOENT（权限或 I/O 错误时
	// 工作树可能就在那里、带着未提交改动），其余一律当作「不确定」。
	const isTaskWorktreeDefinitelyAbsent = async (
		scope: PeerTaskReleaseWorkspaceScope,
		card: RuntimeBoardCard,
	): Promise<boolean> => {
		const pathInfo = await resolveTaskWorktreePath(scope, card);
		if (pathInfo.exists) return false;
		return await lstat(pathInfo.path).then(
			() => false,
			(error: NodeJS.ErrnoException) => error.code === "ENOENT",
		);
	};

	// ── 预检（read 档）────────────────────────────────────────────────────────────
	// 不写记录、看板与 refs；估算体量时要算工作树的树对象，会像 `git add` 一样往对象库写松散对象（之后由 gc 回收）。
	// read 档的来访方可以反复调用，所以同一项目的预检串行执行，避免并发预检压垮所属实例。

	const previewChainByWorkspaceId = new Map<string, Promise<unknown>>();

	const preview = async (
		scope: PeerTaskReleaseWorkspaceScope,
		input: PeerTaskReleasePreviewRequest,
	): Promise<PeerTaskReleasePreviewResponse> => {
		const previous = previewChainByWorkspaceId.get(scope.workspaceId) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() => previewSerially(scope, input));
		previewChainByWorkspaceId.set(scope.workspaceId, run);
		try {
			return await run;
		} finally {
			if (previewChainByWorkspaceId.get(scope.workspaceId) === run)
				previewChainByWorkspaceId.delete(scope.workspaceId);
		}
	};

	const previewSerially = async (
		scope: PeerTaskReleaseWorkspaceScope,
		input: PeerTaskReleasePreviewRequest,
	): Promise<PeerTaskReleasePreviewResponse> => {
		const settings = await readPeerKanbanInstanceAccessLocalSettings();
		const persisted = await loadPersistedWorkspaceStateById(scope.workspaceId);
		const sessionSummaries = [
			...Object.values(persisted.sessions),
			...deps.listTaskSessionSummariesLiveInRuntimeProcessMemory(scope.workspaceId),
		];
		let recognizedHaves: string[] | null = null;
		const resolveRecognizedHaves = async (): Promise<string[]> => {
			if (recognizedHaves === null) {
				recognizedHaves = await filterLocalExistingGitCommitOids(
					scope.workspacePath,
					input.prerequisiteHaveCommits,
				);
			}
			return recognizedHaves;
		};
		const origin = await runGit(scope.workspacePath, ["remote", "get-url", "origin"]);
		const objectFormat = await runGit(scope.workspacePath, ["rev-parse", "--show-object-format"]);
		const tasks: PeerTaskReleasePreviewTask[] = [];
		for (const taskId of input.taskIds) {
			const found = findCardWithColumn(persisted.board, taskId);
			// 预检按「认领方支持只迁卡片与 Done 只读归档」报（新版认领方据 transferMode 决定请求里带什么；旧版认领方发起时由 request 再判）。
			const blockers = await collectCardLevelBlockers(scope, found, null, sessionSummaries, {
				cardOnlyTransferAllowed: true,
				doneReadOnlyArchiveTransferAllowed: true,
			});
			const transferMode = found
				? await resolveTransferMode(scope, found.card, found.columnId, sessionSummaries)
				: null;
			const notices: PeerTaskReleaseNotice[] = [];
			let estimatedTransferBytes: number | null = null;
			let largestSources: Array<{ path: string; bytes: number }> = [];
			let headBranchName: string | null = null;
			if (found && transferMode !== "done_read_only_archive" && found.card.worktreeMode !== "inplace") {
				const pathInfo = await resolveTaskWorktreePath(scope, found.card);
				if (pathInfo.exists) {
					const readiness = await inspectGitWorkingStateTransferReadiness({
						worktreePath: pathInfo.path,
						maximumTransferBytes: deps.maximumTransferBytes ?? DEFAULT_MAXIMUM_TRANSFER_BYTES,
						prerequisiteHaveCommits: await resolveRecognizedHaves(),
					});
					for (const blocker of readiness.blockers)
						blockers.push({
							code: "git_working_state_not_transferable",
							detailCode: blocker.code,
							message: blocker.detail,
							...(blocker.paths ? { paths: blocker.paths.slice(0, 20) } : {}),
						});
					notices.push(...readiness.notices.map((notice) => ({ code: notice.code, message: notice.detail })));
					estimatedTransferBytes = readiness.estimatedTransferBytes;
					largestSources = readiness.largestSources;
					const branch = await runGit(pathInfo.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
					headBranchName = branch.ok && branch.stdout ? branch.stdout : null;
				}
			}
			const sessionIds = found ? collectTaskConversationSessionIds(found.card, sessionSummaries) : new Set<string>();
			const sessions = [...sessionIds].flatMap((sessionId) => {
				const summary = sessionSummaries.find((candidate) => candidate.taskId === sessionId);
				if (!summary) return [];
				return [
					{
						taskConversationSessionId: sessionId,
						role:
							found && resolveMainTaskConversationSessionId(found.card) === sessionId
								? ("main" as const)
								: ("side" as const),
						agentId: summary.agentId ?? null,
						...forecastPeerTaskSessionContinuation(summary, harnessRegistry),
					},
				];
			});
			tasks.push({
				taskId,
				found: found !== null,
				taskIncarnationCreatedAtEpochMs: found?.card.createdAt ?? null,
				title: found?.card.title ?? null,
				boardColumnId: found?.columnId ?? null,
				blockers,
				notices,
				estimatedTransferBytes,
				largestSources,
				sessions,
				headBranchName,
				taskAgentPermissionMode: found?.card.taskAgentPermissionMode ?? null,
				...(transferMode ? { transferMode } : {}),
				...(found ? { baseRef: found.card.baseRef } : {}),
			});
		}
		return {
			releasesTasksToPeerInstances: settings.releasesTasksToPeerInstances,
			repository: {
				repositoryDirectoryName: basename(scope.workspacePath),
				originUrlWithoutCredentials:
					origin.ok && origin.stdout ? stripCredentialsFromRemoteUrl(origin.stdout) : null,
				objectFormat: objectFormat.ok && objectFormat.stdout === "sha256" ? "sha256" : "sha1",
				recognizedPrerequisiteHaveCommits: recognizedHaves ?? [],
			},
			tasks,
			cardOnlyTransferSupported: true,
			batchedReleaseSupported: true,
			binaryMaterialStreamSupported: true,
			compressedPortableArchiveSupported: true,
			claudePlansSideStoreSupported: true,
			doneReadOnlyArchiveTransferSupported: true,
			offlineCapsuleReconciliationSupported: true,
			terminalStateSyncSupported: true,
			sourceNativeAgentCliVersions: {
				codex: (await harnessRegistry.getAdapter("codex")?.readCliVersionForPreview?.()) ?? null,
			},
		};
	};

	// ── 中止（commit 之前的任何时刻）────────────────────────────────────────────────

	const abortOpenRelease = async (
		scope: PeerTaskReleaseWorkspaceScope,
		releaseKey: string,
		reason: PeerTaskReleaseAbortReason,
		message: string,
	): Promise<PeerTaskReleaseRecord | null> => {
		const record = await findRecord(scope.workspaceId, releaseKey);
		if (!record) return null;
		return await withTaskClosureLifecycleLocks(scope.workspaceId, [record.sourceTask.taskId], async () => {
			const aborted = await peerTaskReleaseJournalStoreFor(scope.workspaceId).mutate(async (current) => {
				const latest = current.releases.find((candidate) => candidate.releaseKey === releaseKey);
				if (!latest || !isPeerTaskReleaseRecordOpen(latest)) return { document: null, result: latest ?? null };
				const next: PeerTaskReleaseRecord = {
					...latest,
					phase: "aborted",
					abortReason: reason,
					abortMessage: message,
					waitingFor: null,
					updatedAtEpochMs: now(),
				};
				return { document: withReplacedPeerTaskReleaseRecord(current, next), result: next };
			});
			if (aborted?.phase === "aborted") {
				leaseByReleaseKey.delete(releaseKey);
				await clearCardFenceOfAbortedRelease(scope, aborted);
				await removeReleaseGitRefs(scope, aborted).catch(() => undefined);
				await removePeerTaskReleaseMaterial(aborted.claimId).catch(() => undefined);
			}
			return aborted;
		});
	};

	const clearCardFenceOfAbortedRelease = async (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
	) => {
		const board = await loadWorkspaceBoardById(scope.workspaceId);
		const found = findCardWithColumn(board, record.sourceTask.taskId);
		if (
			!found ||
			found.card.createdAt !== record.sourceTask.taskIncarnationCreatedAtEpochMs ||
			found.card.taskPeerInstanceOwnershipTransfer?.claimId !== record.claimId
		)
			return;
		await writeCardTransfer(scope, record, undefined, record.claimId, "peer_task_release_aborted");
	};

	// ── 冻结作业：停会话（拿到进程退出证据）→ 采集 Git 与卡片材料 → frozen ─────────────────────

	const updateWaitingFor = async (workspaceId: string, releaseKey: string, waitingFor: string | null) => {
		await peerTaskReleaseJournalStoreFor(workspaceId).mutate(async (current) => {
			const latest = current.releases.find((candidate) => candidate.releaseKey === releaseKey);
			if (!latest || latest.phase !== "requested" || latest.waitingFor === waitingFor)
				return { document: null, result: undefined };
			return {
				document: withReplacedPeerTaskReleaseRecord(current, { ...latest, waitingFor, updatedAtEpochMs: now() }),
				result: undefined,
			};
		});
	};

	const stopSessionsAndConfirmProcessExit = async (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
		card: RuntimeBoardCard,
	): Promise<{ ok: true } | { ok: false; message: string }> => {
		// 进程退出证据按进程本身判断：内存里的会话之外，持久化摘要里记下的 pid 也算（另一个共享数据根的 runtime、
		// 还没接回的托管会话），它们没退出就不冻结。
		const live = deps.listTaskSessionSummariesLiveInRuntimeProcessMemory(scope.workspaceId);
		const persisted = Object.values((await loadPersistedWorkspaceStateById(scope.workspaceId)).sessions);
		const summaries = [...live, ...persisted];
		const sessionIds = collectTaskConversationSessionIds(card, summaries);
		sessionIds.add(buildTaskCardDetailUserShellTerminalSessionTaskId(card.id));
		const pids = new Set<number>();
		for (const summary of summaries)
			if (sessionIds.has(summary.taskId) && summary.pid && summary.pid !== process.pid) pids.add(summary.pid);
		const identities = [];
		for (const pid of pids) {
			const identity = await readProcessIdentity(pid);
			if (identity) identities.push(identity);
		}
		for (const sessionId of sessionIds) {
			const stopped = await deps.stopTaskConversationSession(scope, sessionId);
			if (stopped.error) return { ok: false, message: `停止会话 ${sessionId} 失败：${stopped.error}` };
		}
		const deadline = now() + PROCESS_EXIT_WAIT_LIMIT_MS;
		while (now() < deadline) {
			const remaining = [];
			for (const identity of identities) {
				const current = await readProcessIdentity(identity.pid);
				if (current && hasSameProcessGeneration(current, identity)) remaining.push(identity.pid);
			}
			if (!remaining.length) return { ok: true };
			await updateWaitingFor(scope.workspaceId, record.releaseKey, `等进程 ${remaining.join("、")} 退出`);
			await sleep(freezePollIntervalMs);
		}
		return { ok: false, message: "会话进程在两分钟内没有退出，无法确认来源已停写。" };
	};

	const freezeRelease = async (scope: PeerTaskReleaseWorkspaceScope, releaseKey: string): Promise<void> => {
		while (!closed) {
			const record = await findRecord(scope.workspaceId, releaseKey);
			if (!record || record.phase !== "requested") return;
			const persisted = await loadPersistedWorkspaceStateById(scope.workspaceId);
			const found = findCardWithColumn(persisted.board, record.sourceTask.taskId);
			if (!found || found.card.createdAt !== record.sourceTask.taskIncarnationCreatedAtEpochMs) {
				await abortOpenRelease(scope, releaseKey, "freeze_failed", "任务已不在看板上或已换代。");
				return;
			}
			const live = deps.listTaskSessionSummariesLiveInRuntimeProcessMemory(scope.workspaceId);
			if (hasLocalChatBinding(found.card, [...Object.values(persisted.sessions), ...live])) {
				await abortOpenRelease(scope, releaseKey, "blocked_at_freeze", localChatBlocker.message);
				return;
			}
			if (record.busyStrategy === "wait_until_ready") {
				const sessionIds = collectTaskConversationSessionIds(found.card, live);
				const busy = live.filter(
					(summary) =>
						sessionIds.has(summary.taskId) &&
						isAgentSessionCurrentlyGeneratingResponse(resolveSessionFacets(summary), summary),
				);
				if (busy.length) {
					await updateWaitingFor(
						scope.workspaceId,
						releaseKey,
						`等会话 ${busy.map((summary) => summary.taskId).join("、")} 结束当前回合`,
					);
					await sleep(freezePollIntervalMs);
					continue;
				}
			}
			const stopped = await stopSessionsAndConfirmProcessExit(scope, record, found.card);
			if (!stopped.ok) {
				await abortOpenRelease(scope, releaseKey, "freeze_failed", stopped.message);
				return;
			}
			try {
				await withTaskClosureLifecycleLocks(scope.workspaceId, [record.sourceTask.taskId], async () => {
					const latest = await findRecord(scope.workspaceId, releaseKey);
					if (!latest || latest.phase !== "requested") return;
					const manifest = await buildMaterial(scope, latest);
					if ("blockers" in manifest) {
						await abortOpenRelease(
							scope,
							releaseKey,
							"blocked_at_freeze",
							manifest.blockers.map((blocker) => blocker.detail).join("；"),
						);
						return;
					}
					const manifestSha256 = computePeerTaskReleaseManifestSha256(manifest.manifest);
					const frozen = await peerTaskReleaseJournalStoreFor(scope.workspaceId).mutate(async (current) => {
						const again = current.releases.find((candidate) => candidate.releaseKey === releaseKey);
						if (!again || again.phase !== "requested") return { document: null, result: null };
						const next: PeerTaskReleaseRecord = {
							...again,
							phase: "frozen",
							frozenAtEpochMs: manifest.manifest.frozenAtEpochMs,
							waitingFor: null,
							manifest: manifest.manifest,
							manifestSha256,
							frozenTaskPlansMaximumBytes: manifest.frozenTaskPlansMaximumBytes,
							updatedAtEpochMs: now(),
						};
						return { document: withReplacedPeerTaskReleaseRecord(current, next), result: next };
					});
					if (frozen)
						await writeCardTransfer(
							scope,
							frozen,
							releasingTransferOf(frozen, "frozen"),
							frozen.claimId,
							"peer_task_release_frozen",
						);
				});
			} catch (error) {
				await abortOpenRelease(
					scope,
					releaseKey,
					"freeze_failed",
					`冻结材料失败：${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
	};

	const sideStoreTransfers = () =>
		deps.sideStoreTransfers ?? createPeerTaskSideStoreTransfers({ importExploratoryFindings: null });

	const sideStoreExportContextOf = (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
		sessionIds: ReadonlySet<string>,
		scratchDirectoryPath: string,
	) => ({
		sourceWorkspaceId: scope.workspaceId,
		sourceRepositoryPath: scope.workspacePath,
		sourceTaskId: record.sourceTask.taskId,
		sourceTaskIncarnationCreatedAtEpochMs: record.sourceTask.taskIncarnationCreatedAtEpochMs,
		sourceTaskConversationSessionIds: [...sessionIds],
		scratchDirectoryPath,
	});

	// commit 时的停写证据（附属存储与 Plan 文件部分）：重导出每个存储，按解析后的明文内容指纹比对
	//（与归档版本或压缩库版本无关，杜绝跨版本压缩字节漂移误报）。冻结时就没导出成功的存储不比；
	// 比对本身失败按「有变化」处理，宁可让认领重来，也不迁走可能过时的内容。
	const resolvePortableArchiveOptionsForRecord = (
		record: PeerTaskReleaseRecord,
		blobKind: PeerTaskReleaseMaterialBlob["kind"] = "side_store_snapshot",
	) => {
		const archiveFormatVersion: 1 | 2 = record.acceptedPortableArchiveEncodings.length > 0 ? 2 : 1;
		const compressionEncoding =
			archiveFormatVersion === 2
				? isMaterialBlobKindIncompressible(blobKind)
					? ("identity" as const)
					: selectPortableArchiveCompressionEncoding(record.acceptedPortableArchiveEncodings)
				: undefined;
		return { archiveFormatVersion, compressionEncoding };
	};

	const collectPlanTranscriptFilePathsForTask = async (
		sessionSummaries: readonly RuntimeTaskSessionSummary[],
		worktreePath: string | null,
	): Promise<string[]> => {
		const planTranscriptFilePaths = new Set<string>();
		for (const summary of sessionSummaries) {
			const identity = summary.agentNativeConversationSessionIdentity;
			if (!identity) continue;
			for (const filePath of await listSourceConversationTranscriptFilePathsViaAdapter({
				agentId: summary.agentId,
				nativeSessionId: identity.nativeSessionId,
				transcriptPath: identity.transcriptPath,
				worktreePath,
				registry: harnessRegistry,
			})) {
				planTranscriptFilePaths.add(filePath);
			}
		}
		return [...planTranscriptFilePaths];
	};

	const collectRecordedOtherInstanceWorkspacePathsForTask = (
		sessionSummaries: readonly RuntimeTaskSessionSummary[],
	): string[] => {
		const paths = new Set<string>();
		for (const summary of sessionSummaries) {
			for (const recorded of summary.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances ??
				[]) {
				if (recorded) paths.add(recorded);
			}
		}
		return [...paths];
	};

	const listSideStoresChangedSinceFreeze = async (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
		card: RuntimeBoardCard,
	): Promise<string[]> => {
		const manifest = record.manifest;
		if (!manifest) return [];
		const persisted = await loadPersistedWorkspaceStateById(scope.workspaceId);
		const allPersistedSummaries = Object.values(persisted.sessions);
		const sessionIds = collectTaskConversationSessionIds(card, allPersistedSummaries);
		const taskSessionSummaries = allPersistedSummaries.filter((summary) => sessionIds.has(summary.taskId));
		const { archiveFormatVersion, compressionEncoding } = resolvePortableArchiveOptionsForRecord(
			record,
			"side_store_snapshot",
		);
		const changed: string[] = [];
		for (const transfer of sideStoreTransfers()) {
			if (manifest.notices.some((notice) => notice.sideStoreName === transfer.storeName)) continue;
			const frozenBlob = manifest.blobs.find(
				(blob) => blob.kind === "side_store_snapshot" && blob.label === transfer.storeName,
			);
			const archivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "side-store-recheck");
			const scratchDirectoryPath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "side-store-recheck-work");
			try {
				await ensurePeerTaskReleaseMaterialDirectory(record.claimId);
				const exported = await exportPeerTaskSideStoreArchive({
					transfer,
					context: sideStoreExportContextOf(scope, record, sessionIds, scratchDirectoryPath),
					outputPath: archivePath,
					archiveFormatVersion,
					compressionEncoding,
				});
				if (!exported && !frozenBlob) continue;
				if (!exported || !frozenBlob) {
					changed.push(transfer.storeDisplayName);
					continue;
				}
				const frozenBlobInfo = await resolvePeerTaskReleaseMaterialBlobFileInfo({
					claimId: record.claimId,
					sha256: frozenBlob.sha256,
				});
				if (!frozenBlobInfo) {
					changed.push(transfer.storeDisplayName);
					continue;
				}
				const [frozenFingerprint, currentFingerprint] = await Promise.all([
					computePortableFileSetArchiveContentFingerprint(frozenBlobInfo.filePath),
					computePortableFileSetArchiveContentFingerprint(archivePath),
				]);
				if (currentFingerprint !== frozenFingerprint) changed.push(transfer.storeDisplayName);
			} catch {
				changed.push(transfer.storeDisplayName);
			} finally {
				await rm(archivePath, { force: true }).catch(() => undefined);
				await rm(scratchDirectoryPath, { recursive: true, force: true }).catch(() => undefined);
			}
		}

		// 同步复核随迁 Plan 材料（含外部 ~/.claude/plans/ 与本任务 Canonical Plan Store）：
		// 若冻结之后外部 Plan 文件被修改，阻止以过时快照提交迁出。
		if (!manifest.notices.some((notice) => notice.code === "task_plans_not_transferred")) {
			const frozenPlansBlob = manifest.blobs.find(
				(blob) => blob.kind === "side_store_snapshot" && blob.label === PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL,
			);
			const planArchivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "task-plans-recheck");
			const planScratchDir = peerTaskReleaseMaterialScratchPathFor(record.claimId, "task-plans-recheck-work");
			try {
				const pathInfo = await getTaskWorkspacePathInfo({
					cwd: scope.workspacePath,
					taskId: card.id,
					baseRef: card.baseRef,
					worktreeMode: card.worktreeMode,
				});
				let frozenFallbackPlanMarkdown: string | null = null;
				const frozenHandoverBlob = manifest.blobs.find(
					(blob) =>
						blob.kind === "side_store_snapshot" && blob.label === MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
				);
				if (frozenHandoverBlob) {
					const handoverInfo = await resolvePeerTaskReleaseMaterialBlobFileInfo({
						claimId: record.claimId,
						sha256: frozenHandoverBlob.sha256,
					});
					if (handoverInfo) {
						const parsedHandover = peerTaskMainSessionFallbackHandoverMaterialSchema.safeParse(
							JSON.parse(await readFile(handoverInfo.filePath, "utf8")),
						);
						if (parsedHandover.success) {
							frozenFallbackPlanMarkdown = parsedHandover.data.planText;
						}
					}
				}
				const existingCanonicalPlans = await readTaskCanonicalPlanStoreIndex({
					workspaceId: scope.workspaceId,
					taskId: card.id,
					taskIncarnationCreatedAtEpochMs: card.createdAt,
				});
				const hasAnyNativeSessionIdentity = taskSessionSummaries.some((summary) =>
					Boolean(summary.agentNativeConversationSessionIdentity),
				);
				if (
					pathInfo.exists ||
					frozenFallbackPlanMarkdown ||
					existingCanonicalPlans.length > 0 ||
					hasAnyNativeSessionIdentity
				) {
					await ensurePeerTaskReleaseMaterialDirectory(record.claimId);
					const planTranscriptFilePaths = await collectPlanTranscriptFilePathsForTask(
						taskSessionSummaries,
						pathInfo.path,
					);
					const exportedPlans = await exportPeerTaskPlansArchive({
						transcriptFilePaths: planTranscriptFilePaths,
						worktreePath: pathInfo.path,
						fallbackInlinePlanMarkdown: frozenFallbackPlanMarkdown,
						outputPath: planArchivePath,
						scratchDirectoryPath: planScratchDir,
						maximumBytes: record.frozenTaskPlansMaximumBytes ?? MAXIMUM_TASK_PLANS_ARCHIVE_BYTES,
						archiveFormatVersion,
						compressionEncoding,
						sourceWorkspaceId: scope.workspaceId,
						sourceTaskId: card.id,
						sourceTaskIncarnationCreatedAtEpochMs: card.createdAt,
						recordedOtherInstanceWorkspacePaths:
							collectRecordedOtherInstanceWorkspacePathsForTask(taskSessionSummaries),
					});
					if (!exportedPlans && !frozenPlansBlob) {
						// 两边均无 Plan 材料。
					} else if (!exportedPlans || !frozenPlansBlob) {
						changed.push("任务 Plan 文件");
					} else {
						const frozenBlobInfo = await resolvePeerTaskReleaseMaterialBlobFileInfo({
							claimId: record.claimId,
							sha256: frozenPlansBlob.sha256,
						});
						if (!frozenBlobInfo) {
							changed.push("任务 Plan 文件");
						} else {
							const [frozenFingerprint, currentFingerprint] = await Promise.all([
								computePortableFileSetArchiveContentFingerprint(frozenBlobInfo.filePath),
								computePortableFileSetArchiveContentFingerprint(planArchivePath),
							]);
							if (currentFingerprint !== frozenFingerprint) changed.push("任务 Plan 文件");
						}
					}
				} else if (frozenPlansBlob) {
					changed.push("任务 Plan 文件");
				}
			} catch {
				changed.push("任务 Plan 文件");
			} finally {
				await rm(planArchivePath, { force: true }).catch(() => undefined);
				await rm(planScratchDir, { recursive: true, force: true }).catch(() => undefined);
			}
		}
		// 同步复核受管暂存区（KANBAN_TASK_SCRATCH_DIR）：冻结后若有改动则中止提交。
		if (!manifest.notices.some((notice) => notice.code === "task_scratch_dir_not_transferred")) {
			const frozenScratchBlob = manifest.blobs.find(
				(blob) => blob.kind === "side_store_snapshot" && blob.label === PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
			);
			const scratchArchivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "task-scratch-recheck");
			try {
				await ensurePeerTaskReleaseMaterialDirectory(record.claimId);
				const exportedScratch = await exportPeerTaskScratchDirArchive({
					workspaceId: scope.workspaceId,
					taskId: card.id,
					outputPath: scratchArchivePath,
					archiveFormatVersion,
					compressionEncoding,
				});
				if (!exportedScratch.exported && !frozenScratchBlob) {
					// 两边均无受管暂存区内容。
				} else if (!exportedScratch.exported || !frozenScratchBlob) {
					changed.push("受管暂存区");
				} else {
					const frozenBlobInfo = await resolvePeerTaskReleaseMaterialBlobFileInfo({
						claimId: record.claimId,
						sha256: frozenScratchBlob.sha256,
					});
					if (!frozenBlobInfo) {
						changed.push("受管暂存区");
					} else {
						const [frozenFingerprint, currentFingerprint] = await Promise.all([
							computePortableFileSetArchiveContentFingerprint(frozenBlobInfo.filePath),
							computePortableFileSetArchiveContentFingerprint(scratchArchivePath),
						]);
						if (currentFingerprint !== frozenFingerprint) changed.push("受管暂存区");
					}
				}
			} catch {
				changed.push("受管暂存区");
			} finally {
				await rm(scratchArchivePath, { force: true }).catch(() => undefined);
			}
		}
		return changed;
	};

	// ── 按批共享 bundle ────────────────────────────────────────────────────────────────
	// 同一批（同一 grant、同一 batchId）的卡各自停会话、采集 H／I／W 之后，在这里等兄弟：仍在 requested 的兄弟全部采集完、
	// 或等满批屏障时限，就用已采集兄弟的全部 refs 打一个 bundle，收进每张卡的材料目录。屏障在内存里：A 重启后冻结作业
	// 重跑，采集按固定时间戳得到同样的提交，屏障随之重建。超时之后才采集完的卡单独打 bundle（返回 null）。
	type ReleaseBatchSharedBundle = { path: string; sha256: string; byteLength: number; prerequisiteCommits: string[] };
	type ReleaseBatchBarrier = {
		batchId: string;
		capturedRefNamesByReleaseKey: Map<string, { head: string; index: string; worktree: string }>;
		bundledReleaseKeys: Set<string> | null;
		bundle: Promise<ReleaseBatchSharedBundle> | null;
		membersStillToLink: number;
	};
	const releaseBatchBarriers = new Map<string, ReleaseBatchBarrier>();
	const releaseBatchBarrierTimeoutMs = deps.releaseBatchBarrierTimeoutMs ?? DEFAULT_RELEASE_BATCH_BARRIER_TIMEOUT_MS;

	const joinReleaseBatchSharedBundle = async (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
		refNames: { head: string; index: string; worktree: string },
	): Promise<ReleaseBatchSharedBundle | null> => {
		const batchId = record.batchId;
		if (!batchId) return null;
		const key = `${scope.workspaceId}\u0000${record.grantId}\u0000${batchId}`;
		let barrier = releaseBatchBarriers.get(key);
		if (!barrier) {
			barrier = {
				batchId,
				capturedRefNamesByReleaseKey: new Map(),
				bundledReleaseKeys: null,
				bundle: null,
				membersStillToLink: 0,
			};
			releaseBatchBarriers.set(key, barrier);
		}
		const current = barrier;
		if (current.bundledReleaseKeys && !current.bundledReleaseKeys.has(record.releaseKey)) return null;
		current.capturedRefNamesByReleaseKey.set(record.releaseKey, refNames);
		const deadline = Date.now() + releaseBatchBarrierTimeoutMs;
		while (!current.bundle && !closed) {
			const pending = (await peerTaskReleaseJournalStoreFor(scope.workspaceId).read()).releases.filter(
				(candidate) =>
					candidate.batchId === batchId &&
					candidate.grantId === record.grantId &&
					candidate.phase === "requested" &&
					candidate.transferMode === "git_worktree" &&
					!current.capturedRefNamesByReleaseKey.has(candidate.releaseKey),
			);
			if (!pending.length || Date.now() >= deadline) break;
			await new Promise((resolveWait) => setTimeout(resolveWait, RELEASE_BATCH_BARRIER_POLL_MS));
		}
		if (!current.bundle) {
			current.bundledReleaseKeys = new Set(current.capturedRefNamesByReleaseKey.keys());
			current.membersStillToLink = current.bundledReleaseKeys.size;
			const refs = [...current.capturedRefNamesByReleaseKey.values()].flatMap((names) => [
				names.head,
				names.index,
				names.worktree,
			]);
			current.bundle = (async () => {
				const path = await createPeerTaskReleaseBatchScratchFilePath(`shared-bundle-${batchId}`);
				const created = await createGitBundleForWorkingStateTransfer({
					repoPath: scope.workspacePath,
					refNames: refs,
					prerequisiteHaveCommits: record.prerequisiteHaveCommits,
					bundlePath: path,
				});
				return {
					path,
					sha256: await hashPeerTaskReleaseMaterialFile(path),
					byteLength: (await stat(path)).size,
					prerequisiteCommits: created.prerequisiteCommits,
				};
			})();
		}
		if (!current.bundledReleaseKeys?.has(record.releaseKey)) return null;
		let sharedPath: string | null = null;
		try {
			const bundle = await current.bundle;
			sharedPath = bundle.path;
			await linkPeerTaskReleaseMaterialFileIntoClaim(record.claimId, bundle.path, bundle.sha256);
			return bundle;
		} catch (error) {
			// 共享 bundle 打不成或收不进来：这张卡改为单独打包，不让整批跟着中止。
			deps.warn(`[peer-task-release] 共享 bundle 不可用，改为单独打包 claim=${record.claimId} ${String(error)}`);
			return null;
		} finally {
			current.membersStillToLink -= 1;
			if (current.membersStillToLink <= 0) {
				if (releaseBatchBarriers.get(key) === current) releaseBatchBarriers.delete(key);
				if (sharedPath) await removePeerTaskReleaseBatchScratchFile(sharedPath).catch(() => undefined);
				else
					await current.bundle
						?.then((bundle) => removePeerTaskReleaseBatchScratchFile(bundle.path))
						.catch(() => undefined);
			}
		}
	};

	const buildMaterial = async (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
	): Promise<
		| { manifest: PeerTaskReleaseMaterialManifest; frozenTaskPlansMaximumBytes: number | null }
		| { blockers: Array<{ code: string; detail: string }> }
	> => {
		const persisted = await loadPersistedWorkspaceStateById(scope.workspaceId);
		const found = findCardWithColumn(persisted.board, record.sourceTask.taskId);
		if (!found) return { blockers: [{ code: "task_not_found", detail: "任务已不在看板上。" }] };
		const closureStateAtFreeze = await inspectTaskClosureOrReopeningState(scope, found.card);
		if (closureStateAtFreeze.inProgress) {
			return {
				blockers: [
					{
						code: "task_closure_in_progress",
						detail: closureStateAtFreeze.unreadableErrorMessage
							? "无法确认任务的结案或重开持久化状态，已保守阻止冻结，请检查结案记录后再试。"
							: "任务正在结案或重开，不能冻结迁出；请完成后重新认领。",
					},
				],
			};
		}
		const pathInfo = await resolveTaskWorktreePath(scope, found.card);
		const frozenAtEpochMs = now();
		const blobs: PeerTaskReleaseMaterialBlob[] = [];
		const gitNotices: PeerTaskReleaseNotice[] = [];
		let git: PeerTaskReleaseGitMaterial | null = null;
		let bundleByteLength = 0;
		if (record.transferMode === "done_read_only_archive") {
			if (found.columnId !== "trash") {
				return {
					blockers: [
						{
							code: "task_reopened_after_done_archive_request",
							detail: "任务已从 Done 重新打开，不能继续以 Done 只读归档迁出；请重新认领。",
						},
					],
				};
			}
			await ensurePeerTaskReleaseMaterialDirectory(record.claimId);
		} else if (record.transferMode === "card_only") {
			// 只迁卡片：受理之后卡被启动、有了工作树（或工作树路径读不了），就不能再只迁卡片（工作树里可能已经有改动）。
			if (pathInfo.exists || !(await isTaskWorktreeDefinitelyAbsent(scope, found.card)))
				return {
					blockers: [
						{
							code: "task_worktree_appeared_after_card_only_request",
							detail: "任务在受理之后有了工作树，不能只迁卡片；请重新认领。",
						},
					],
				};
			await ensurePeerTaskReleaseMaterialDirectory(record.claimId);
		} else {
			if (!pathInfo.exists) return { blockers: [{ code: "task_worktree_missing", detail: "任务工作树不存在。" }] };
			const readiness = await inspectGitWorkingStateTransferReadiness({
				worktreePath: pathInfo.path,
				maximumTransferBytes: deps.maximumTransferBytes ?? DEFAULT_MAXIMUM_TRANSFER_BYTES,
				// 与预检、打包同口径：B 已有的提交不计入体量，否则大仓库会在冻结时被误判超限。
				prerequisiteHaveCommits: record.prerequisiteHaveCommits,
			});
			if (readiness.blockers.length) return { blockers: readiness.blockers };
			gitNotices.push(...readiness.notices.map((notice) => ({ code: notice.code, message: notice.detail })));
			await ensurePeerTaskReleaseMaterialDirectory(record.claimId);
			const capture = await captureGitWorkingStateForTransfer({
				worktreePath: pathInfo.path,
				refNamespace: ["task-peer-releases", record.claimId, record.sourceTask.taskId],
				commitTimestampEpochSeconds: Math.floor(record.requestedAtEpochMs / 1000),
				retainedFrozenWorktreeIndexPath: peerTaskReleaseFrozenWorktreeIndexPathFor(record.claimId),
			});
			// 同一批的卡共用一个 bundle（共享历史只传一次）；批屏障超时之后才采集完的卡、或不在批里的卡各自打一个。
			const shared = record.batchId ? await joinReleaseBatchSharedBundle(scope, record, capture.refNames) : null;
			let bundle: { sha256: string; byteLength: number; prerequisiteCommits: string[] };
			if (shared) {
				bundle = shared;
				// 体量上限按这张卡自己的增量算：共享 bundle 里有兄弟卡的提交。
				bundleByteLength = Math.min(shared.byteLength, readiness.estimatedTransferBytes ?? shared.byteLength);
			} else {
				const bundlePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "bundle");
				const created = await createGitBundleForWorkingStateTransfer({
					repoPath: scope.workspacePath,
					refNames: [capture.refNames.head, capture.refNames.index, capture.refNames.worktree],
					prerequisiteHaveCommits: record.prerequisiteHaveCommits,
					bundlePath,
				});
				const adopted = await adoptPeerTaskReleaseMaterialFile(record.claimId, bundlePath);
				bundle = { ...adopted, prerequisiteCommits: created.prerequisiteCommits };
				bundleByteLength = adopted.byteLength;
			}
			blobs.push({ sha256: bundle.sha256, byteLength: bundle.byteLength, kind: "git_bundle" });
			git = {
				objectFormat: capture.objectFormat,
				headCommit: capture.headCommit,
				indexTree: capture.indexTree,
				worktreeTree: capture.worktreeTree,
				indexCommit: capture.indexCommit,
				worktreeCommit: capture.worktreeCommit,
				headBranchName: capture.headBranchName,
				baseRef: found.card.baseRef,
				sourceRefNames: capture.refNames,
				bundleBlobSha256: bundle.sha256,
				bundlePrerequisiteCommits: bundle.prerequisiteCommits,
			};
		}
		const snapshotCard = found.card.taskClosureSummary
			? {
					...found.card,
					taskClosureSummary: sanitizeTaskClosureRecordForPortableArchive(found.card.taskClosureSummary),
				}
			: found.card;
		const cardSnapshot = await writePeerTaskReleaseMaterialBuffer(
			record.claimId,
			Buffer.from(JSON.stringify({ boardColumnId: found.columnId, card: snapshotCard }), "utf8"),
		);
		blobs.push({ ...cardSnapshot, kind: "task_card_snapshot" });
		const sessionIds = collectTaskConversationSessionIds(found.card, Object.values(persisted.sessions));
		const sessionSummaries = Object.values(persisted.sessions).filter((summary) => sessionIds.has(summary.taskId));
		const sessionsBlob = await writePeerTaskReleaseMaterialBuffer(
			record.claimId,
			Buffer.from(JSON.stringify(sessionSummaries.map(projectSessionSummaryForPeerV1)), "utf8"),
		);
		blobs.push({ ...sessionsBlob, kind: "task_session_summaries" });
		// 原生对话逐会话导出；某个会话导不出来只记提示（到 B 上该会话 fallback 成全新会话），不拦整张卡的迁出。
		// 当认领方声明支持 v2 归档与自然键去重时：同一卡片内多条看板会话指向同一 (agentId, nativeSessionId)
		// 只导出/存储/传输 1 份归档，避免如主/侧共用同一大转录时重复打包双份。
		const { archiveFormatVersion, compressionEncoding } = resolvePortableArchiveOptionsForRecord(record);
		const sessionNotices: PeerTaskReleaseNotice[] = [];
		// 原生会话材料与 Git 共用每任务的体量上限；超出的会话 fallback 成全新会话，不拦整张卡。
		const maximumTransferBytes = deps.maximumTransferBytes ?? DEFAULT_MAXIMUM_TRANSFER_BYTES;
		let remainingTransferBytes = maximumTransferBytes - bundleByteLength;
		const mainSessionId = resolveMainTaskConversationSessionId(found.card);
		const isDoneArchiveRelease = record.transferMode === "done_read_only_archive";
		const nativeResumableSummaries = sessionSummaries.filter((summary) => {
			if (forecastPeerTaskSessionContinuation(summary, harnessRegistry).expectedContinuation === "native_resume") {
				return true;
			}
			const adapter = harnessRegistry.getAdapter(summary.agentId);
			if (
				summary.agentNativeConversationSessionIdentity &&
				adapter?.capabilities.supportsReadOnlyTranscriptImport &&
				adapter.exportNativeConversation &&
				(isDoneArchiveRelease || adapter.capabilities.tier === "L2")
			) {
				return true;
			}
			return false;
		});
		const nativeExportGroups: Array<{ primary: RuntimeTaskSessionSummary; members: RuntimeTaskSessionSummary[] }> =
			[];
		if (record.sharedNativeConversationArchiveSupported) {
			const groupIndexByNaturalKey = new Map<string, number>();
			for (const summary of nativeResumableSummaries) {
				const identity = summary.agentNativeConversationSessionIdentity;
				const naturalKey =
					summary.agentId && identity ? `${summary.agentId}\u0000${identity.nativeSessionId}` : summary.taskId;
				const existingIndex = groupIndexByNaturalKey.get(naturalKey);
				if (existingIndex === undefined) {
					groupIndexByNaturalKey.set(naturalKey, nativeExportGroups.length);
					nativeExportGroups.push({ primary: summary, members: [summary] });
				} else {
					const group = nativeExportGroups[existingIndex] as {
						primary: RuntimeTaskSessionSummary;
						members: RuntimeTaskSessionSummary[];
					};
					group.members.push(summary);
					if (summary.taskId === mainSessionId) {
						group.primary = summary;
					}
				}
			}
		} else {
			for (const summary of nativeResumableSummaries) {
				nativeExportGroups.push({ primary: summary, members: [summary] });
			}
		}
		for (const group of nativeExportGroups) {
			const summary = group.primary;
			const memberSessionIds = group.members.map((member) => member.taskId);
			const archivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "native-conversation");
			const scratchDirectoryPath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "native-conversation-work");
			try {
				const primaryAdapter = harnessRegistry.getAdapter(summary.agentId);
				const exported = await exportPeerTaskNativeConversationArchive({
					summary,
					worktreePath: pathInfo.exists ? pathInfo.path : null,
					outputPath: archivePath,
					scratchDirectoryPath,
					...(memberSessionIds.length > 1 ? { sharedTaskConversationSessionIds: memberSessionIds } : {}),
					archiveFormatVersion,
					compressionEncoding,
					allowReadOnlyHistoryExport: isDoneArchiveRelease || primaryAdapter?.capabilities.tier === "L2",
					maximumTotalUncompressedBytes: Math.max(0, remainingTransferBytes),
					registry: harnessRegistry,
				});
				if (exported.byteLength > remainingTransferBytes)
					throw new Error(
						`原生对话材料 ${Math.ceil(exported.byteLength / 1024 / 1024)} MiB，加上已打包的内容超出每任务 ${Math.floor(maximumTransferBytes / 1024 / 1024)} MiB 的上限。`,
					);
				remainingTransferBytes -= exported.byteLength;
				const adopted = await adoptPeerTaskReleaseMaterialFile(record.claimId, archivePath);
				blobs.push({
					sha256: adopted.sha256,
					byteLength: adopted.byteLength,
					kind: "native_conversation_archive",
					label: summary.taskId,
					...(memberSessionIds.length > 1 ? { sharedLabels: memberSessionIds } : {}),
				});
			} catch (error) {
				await rm(archivePath, { force: true }).catch(() => undefined);
				for (const member of group.members) {
					sessionNotices.push({
						code: "native_conversation_not_transferred",
						message: `原生对话没能导出：${error instanceof Error ? error.message : String(error)}`,
						taskConversationSessionId: member.taskId,
					});
				}
			} finally {
				await rm(scratchDirectoryPath, { recursive: true, force: true }).catch(() => undefined);
			}
		}
		// 附属存储逐个导出，同样共用体量上限；导不出来只记提示（到 B 上这一项没有），不拦迁出。
		const sideStoreNotices: PeerTaskReleaseNotice[] = [];
		for (const transfer of sideStoreTransfers()) {
			const archivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "side-store");
			const scratchDirectoryPath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "side-store-work");
			try {
				const exported = await exportPeerTaskSideStoreArchive({
					transfer,
					context: sideStoreExportContextOf(scope, record, sessionIds, scratchDirectoryPath),
					outputPath: archivePath,
					archiveFormatVersion,
					compressionEncoding,
				});
				if (!exported) continue;
				if (exported.byteLength > remainingTransferBytes)
					throw new Error(
						`材料 ${Math.ceil(exported.byteLength / 1024 / 1024)} MiB，加上已打包的内容超出每任务 ${Math.floor(maximumTransferBytes / 1024 / 1024)} MiB 的上限。`,
					);
				remainingTransferBytes -= exported.byteLength;
				const adopted = await adoptPeerTaskReleaseMaterialFile(record.claimId, archivePath);
				blobs.push({
					sha256: adopted.sha256,
					byteLength: adopted.byteLength,
					kind: "side_store_snapshot",
					label: transfer.storeName,
				});
			} catch (error) {
				await rm(archivePath, { force: true }).catch(() => undefined);
				sideStoreNotices.push({
					code: "side_store_not_transferred",
					message: `${transfer.storeDisplayName}没能导出：${error instanceof Error ? error.message : String(error)}`,
					sideStoreName: transfer.storeName,
				});
			} finally {
				await rm(scratchDirectoryPath, { recursive: true, force: true }).catch(() => undefined);
			}
		}
		// 会话的辅助历史：通过 HarnessPortabilityAdapter SPI 收集各 L4 适配器专属附属资产（例如 Claude 文件备份），
		// 再打包 turn checkpoint（上一轮的改动、findings 的轮次锚）。都装在 side_store_snapshot 里、用各自标签：
		// 旧版认领方不认的标签直接忽略。排在原生对话与附属存储之后，共用体量上限。
		const exportedNativeSessions = sessionSummaries.flatMap((summary) =>
			summary.agentId &&
			summary.agentNativeConversationSessionIdentity &&
			blobs.some(
				(blob) =>
					blob.kind === "native_conversation_archive" &&
					(blob.label === summary.taskId || (blob.sharedLabels?.includes(summary.taskId) ?? false)),
			)
				? [
						{
							taskConversationSessionId: summary.taskId,
							agentId: summary.agentId,
							nativeSessionId: summary.agentNativeConversationSessionIdentity.nativeSessionId,
							transcriptPath: summary.agentNativeConversationSessionIdentity.transcriptPath,
						},
					]
				: [],
		);
		const seenAuxiliarySpecKeys = new Set<string>();
		for (const session of exportedNativeSessions) {
			const adapter = harnessRegistry.getAdapter(session.agentId);
			for (const spec of adapter?.auxiliaryArtifactSpecs ?? []) {
				const specKey = `${adapter?.agentId ?? session.agentId}:${spec.sideStoreLabel}`;
				if (seenAuxiliarySpecKeys.has(specKey)) continue;
				seenAuxiliarySpecKeys.add(specKey);
				const archivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, `aux-${spec.sideStoreLabel}`);
				try {
					const exportedAux = await spec.exportArchive({
						exportedNativeSessions,
						worktreePath: pathInfo.exists ? pathInfo.path : null,
						outputPath: archivePath,
						maximumBytes: Math.max(0, remainingTransferBytes),
						archiveFormatVersion,
						compressionEncoding,
					});
					if (exportedAux) {
						if (exportedAux.byteLength > remainingTransferBytes) {
							throw new Error(
								`${Math.ceil(exportedAux.byteLength / 1024 / 1024)} MiB，加上已打包的内容超出每任务 ${Math.floor(maximumTransferBytes / 1024 / 1024)} MiB 的上限。`,
							);
						}
						remainingTransferBytes -= exportedAux.byteLength;
						const adopted = await adoptPeerTaskReleaseMaterialFile(record.claimId, archivePath);
						blobs.push({
							...adopted,
							kind: "side_store_snapshot",
							label: spec.sideStoreLabel,
						});
						if (exportedAux.notices?.length) {
							sideStoreNotices.push(...exportedAux.notices);
						}
					}
				} catch (error) {
					await rm(archivePath, { force: true }).catch(() => undefined);
					sideStoreNotices.push({
						code: spec.failureExportNoticeCode,
						message: `${spec.displayName}没能随材料带上：${error instanceof Error ? error.message : String(error)}`,
					});
				}
			}
		}
		if (git) {
			const bundlePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "turn-checkpoints-bundle");
			try {
				const exported = await exportPeerTaskTurnCheckpointBundle({
					repoPath: scope.workspacePath,
					taskConversationSessionIds: [...sessionIds],
					headCommit: git.headCommit,
					bundlePath,
				});
				if (exported) {
					if (exported.byteLength > remainingTransferBytes)
						throw new Error(
							`${Math.ceil(exported.byteLength / 1024 / 1024)} MiB，加上已打包的内容超出每任务 ${Math.floor(maximumTransferBytes / 1024 / 1024)} MiB 的上限。`,
						);
					remainingTransferBytes -= exported.byteLength;
					const adopted = await adoptPeerTaskReleaseMaterialFile(record.claimId, bundlePath);
					blobs.push({
						...adopted,
						kind: "side_store_snapshot",
						label: PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
					});
				}
			} catch (error) {
				await rm(bundlePath, { force: true }).catch(() => undefined);
				sideStoreNotices.push({
					code: "turn_checkpoints_not_transferred",
					message: `各轮的工作区快照（turn checkpoint）没能随材料带上（本机看不到迁移之前那一轮的改动，findings 的轮次锚不带提交）：${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}
		// 关系邻域快照：读不到或太大只记提示。
		if (deps.readSourceTaskRelationNeighborhood)
			try {
				const neighborhood = await deps.readSourceTaskRelationNeighborhood(record.sourceTask);
				const snapshot = Buffer.from(
					JSON.stringify({
						capturedAtEpochMs: frozenAtEpochMs,
						subjectWorkUnit: neighborhood.subjectWorkUnit,
						recordedRelations: neighborhood.recordedRelations,
						assertedRelations: neighborhood.assertedRelations,
						neighborWorkUnits: neighborhood.neighborWorkUnits,
						renderedNeighborhoodSummaryText: neighborhood.renderedNeighborhoodSummaryText,
					}),
					"utf8",
				);
				if (snapshot.length > MAXIMUM_SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_BYTES)
					throw new Error(`快照 ${Math.ceil(snapshot.length / 1024)} KiB，超出上限。`);
				const written = await writePeerTaskReleaseMaterialBuffer(record.claimId, snapshot);
				blobs.push({ ...written, kind: "side_store_snapshot", label: SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL });
			} catch (error) {
				sideStoreNotices.push({
					code: "source_relation_neighborhood_not_captured",
					message: `来源卡的关系没能随材料带上：${error instanceof Error ? error.message : String(error)}`,
				});
			}
		// 主会话的计划正文与最后一条回复：认领方的主会话 fallback 成全新会话时交给新会话。取不到只记提示。
		const mainSessionSummary = sessionSummaries.find(
			(summary) => summary.taskId === resolveMainTaskConversationSessionId(found.card),
		);
		let capturedFallbackPlanMarkdown: string | null = null;
		if (mainSessionSummary?.agentId && deps.collectTaskMainSessionHandoverMaterial)
			try {
				const fallbackMaterial = await collectPeerTaskMainSessionFallbackHandoverMaterial({
					workspaceId: scope.workspaceId,
					card: found.card,
					mainSessionSummary,
					workspacePath: pathInfo.path,
					collectMaterial: deps.collectTaskMainSessionHandoverMaterial,
				});
				if (fallbackMaterial) {
					capturedFallbackPlanMarkdown = fallbackMaterial.planText;
					const written = await writePeerTaskReleaseMaterialBuffer(
						record.claimId,
						Buffer.from(JSON.stringify(fallbackMaterial), "utf8"),
					);
					blobs.push({
						...written,
						kind: "side_store_snapshot",
						label: MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
					});
				}
			} catch (error) {
				sideStoreNotices.push({
					code: "main_session_fallback_handover_material_not_captured",
					message: `主会话的计划正文与最后一条回复没能随材料带上（主会话原生续接时用不到）：${error instanceof Error ? error.message : String(error)}`,
				});
			}
		// Claude ~/.claude/plans/*.md 与规范计划副本（Canonical Plan Store，支持 A→B→C 多跳）：旧版认领方忽略此标签。
		const frozenTaskPlansMaximumBytes = Math.max(
			0,
			Math.min(MAXIMUM_TASK_PLANS_ARCHIVE_BYTES, remainingTransferBytes),
		);
		const existingCanonicalPlans = await readTaskCanonicalPlanStoreIndex({
			workspaceId: scope.workspaceId,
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
			const planArchivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "task-plans");
			const planScratchDir = peerTaskReleaseMaterialScratchPathFor(record.claimId, "task-plans-work");
			try {
				const planTranscriptFilePaths = await collectPlanTranscriptFilePathsForTask(
					sessionSummaries,
					pathInfo.path,
				);
				const exportedPlans = await exportPeerTaskPlansArchive({
					transcriptFilePaths: planTranscriptFilePaths,
					worktreePath: pathInfo.path,
					fallbackInlinePlanMarkdown: capturedFallbackPlanMarkdown,
					outputPath: planArchivePath,
					scratchDirectoryPath: planScratchDir,
					maximumBytes: frozenTaskPlansMaximumBytes,
					archiveFormatVersion,
					compressionEncoding,
					sourceWorkspaceId: scope.workspaceId,
					sourceTaskId: found.card.id,
					sourceTaskIncarnationCreatedAtEpochMs: found.card.createdAt,
					recordedOtherInstanceWorkspacePaths: collectRecordedOtherInstanceWorkspacePathsForTask(sessionSummaries),
				});
				if (exportedPlans) {
					if (exportedPlans.byteLength > remainingTransferBytes) {
						throw new Error(
							`${Math.ceil(exportedPlans.byteLength / 1024 / 1024)} MiB，加上已打包的内容超出每任务 ${Math.floor(maximumTransferBytes / 1024 / 1024)} MiB 的上限。`,
						);
					}
					remainingTransferBytes -= exportedPlans.byteLength;
					const adopted = await adoptPeerTaskReleaseMaterialFile(record.claimId, planArchivePath);
					blobs.push({
						...adopted,
						kind: "side_store_snapshot",
						label: PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL,
					});
				}
			} catch (error) {
				await rm(planArchivePath, { force: true }).catch(() => undefined);
				sideStoreNotices.push({
					code: "task_plans_not_transferred",
					message: `任务的 Plan 文件没能随材料带上：${error instanceof Error ? error.message : String(error)}`,
				});
			} finally {
				await rm(planScratchDir, { recursive: true, force: true }).catch(() => undefined);
			}
		}
		// 受管暂存区（KANBAN_TASK_SCRATCH_DIR，64 MiB 软上限 + 凭据硬排除）：旧版认领方忽略此标签。
		{
			const scratchArchivePath = peerTaskReleaseMaterialScratchPathFor(record.claimId, "task-scratch");
			try {
				const exportedScratch = await exportPeerTaskScratchDirArchive({
					workspaceId: scope.workspaceId,
					taskId: found.card.id,
					outputPath: scratchArchivePath,
					archiveFormatVersion,
					compressionEncoding,
					maximumTotalUncompressedBytes: Math.max(0, remainingTransferBytes),
				});
				sideStoreNotices.push(...exportedScratch.notices);
				if (exportedScratch.exported) {
					if (exportedScratch.archiveByteLength > remainingTransferBytes) {
						throw new Error(
							`${Math.ceil(exportedScratch.archiveByteLength / 1024 / 1024)} MiB，加上已打包的内容超出每任务 ${Math.floor(maximumTransferBytes / 1024 / 1024)} MiB 的上限。`,
						);
					}
					remainingTransferBytes -= exportedScratch.archiveByteLength;
					const adopted = await adoptPeerTaskReleaseMaterialFile(record.claimId, scratchArchivePath);
					blobs.push({
						...adopted,
						kind: "side_store_snapshot",
						label: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
					});
				}
			} catch (error) {
				await rm(scratchArchivePath, { force: true }).catch(() => undefined);
				sideStoreNotices.push({
					code: "task_scratch_dir_not_transferred",
					sideStoreName: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
					message: `受管暂存区没能随材料带上：${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}
		const manifest = peerTaskReleaseMaterialManifestSchema.parse({
			schemaVersion: 1,
			claimId: record.claimId,
			sourceTask: record.sourceTask,
			frozenAtEpochMs,
			boardColumnId: found.columnId,
			git,
			blobs,
			notices: [...gitNotices, ...sessionNotices, ...sideStoreNotices],
		});
		return { manifest, frozenTaskPlansMaximumBytes };
	};

	const startFreezeJob = (scope: PeerTaskReleaseWorkspaceScope, releaseKey: string) => {
		if (closed || freezeJobsByReleaseKey.has(releaseKey)) return;
		const job = freezeRelease(scope, releaseKey)
			.catch((error: unknown) =>
				deps.warn(
					`[peer-task-release] 冻结作业失败 key=${releaseKey} ${error instanceof Error ? error.message : String(error)}`,
				),
			)
			.finally(() => freezeJobsByReleaseKey.delete(releaseKey));
		freezeJobsByReleaseKey.set(releaseKey, job);
	};

	// ── 受理（operate 档 + 开关）──────────────────────────────────────────────────────

	const requestOne = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		item: PeerTaskReleaseRequestItem,
		prerequisiteHaveCommits: readonly string[],
		options: { deferFreezeStart?: string[] } = {},
	): Promise<PeerTaskReleaseRequestOutcome> => {
		const releaseKey = buildPeerTaskReleaseKey(origin.peerKanbanInstanceAccessGrantId, item.claimId);
		const rejected = (
			rejectionCode: Extract<PeerTaskReleaseRequestOutcome, { outcome: "rejected" }>["rejectionCode"],
			message: string,
			blockers: PeerTaskReleaseBlocker[] = [],
		): PeerTaskReleaseRequestOutcome => ({
			outcome: "rejected",
			claimId: item.claimId,
			rejectionCode,
			message,
			blockers,
		});
		if (item.sourceTask.workspaceId !== scope.workspaceId)
			return rejected("blocked", "认领请求里的项目与所在项目不一致。");
		const requestFingerprint = fingerprintPeerTaskReleaseRequest({ sourceTask: item.sourceTask });
		let startedFreeze = false;
		const outcome = await withTaskClosureLifecycleLocks(scope.workspaceId, [item.sourceTask.taskId], async () =>
			peerTaskReleaseJournalStoreFor(scope.workspaceId).mutate<PeerTaskReleaseRequestOutcome>(async (current) => {
				const existing = current.releases.find((record) => record.releaseKey === releaseKey);
				if (existing) {
					if (existing.requestFingerprint !== requestFingerprint)
						return {
							document: null,
							result: rejected(
								"claim_id_reused_with_different_request",
								"这个 claimId 已经用于另一张卡的认领；新的认领请换一个 claimId。",
							),
						};
					// 同一认领只允许一种变化：把「等待」升级为「打断」。
					if (
						existing.phase === "requested" &&
						existing.busyStrategy === "wait_until_ready" &&
						item.busyStrategy === "interrupt"
					) {
						const upgraded = { ...existing, busyStrategy: "interrupt" as const, updatedAtEpochMs: now() };
						touchLease(scope.workspaceId, upgraded);
						return {
							document: withReplacedPeerTaskReleaseRecord(current, upgraded),
							result: {
								outcome: "accepted",
								claimId: item.claimId,
								status: projectPeerTaskReleaseStatus(upgraded),
							},
						};
					}
					touchLease(scope.workspaceId, existing);
					return {
						document: null,
						result: {
							outcome: "accepted",
							claimId: item.claimId,
							status: projectPeerTaskReleaseStatus(existing),
						},
					};
				}
				// 开关只管新请求，并且在查过已有记录之后才判断：已受理的认领在开关关闭后重放仍拿得到原结果。
				if (!(await readPeerKanbanInstanceAccessLocalSettings()).releasesTasksToPeerInstances)
					return {
						document: null,
						result: rejected(
							"releasing_disabled_on_owning_instance",
							"这个实例当前不允许其他实例认领它的任务；需要时在这个实例上开启。",
						),
					};
				// claimId 在本实例上全局唯一：材料目录与 refs 按 claimId 定位，不同 grant 或不同项目复用同一个 claimId
				// 会让一方的清理删掉另一方的材料。
				if (await isClaimIdUsedByAnotherRelease(scope.workspaceId, current.releases, item.claimId))
					return {
						document: null,
						result: rejected(
							"claim_id_reused_with_different_request",
							"这个 claimId 已经用于另一次认领；新的认领请换一个 claimId。",
						),
					};
				const otherOpen = current.releases.find(
					(record) =>
						isPeerTaskReleaseRecordOpen(record) &&
						record.sourceTask.taskId === item.sourceTask.taskId &&
						record.sourceTask.taskIncarnationCreatedAtEpochMs === item.sourceTask.taskIncarnationCreatedAtEpochMs,
				);
				if (otherOpen)
					return {
						document: null,
						result: rejected(
							"task_already_releasing_under_another_claim",
							`任务已经在迁往「${otherOpen.claimingPeerInstance.displayName}」的途中。`,
						),
					};
				const persisted = await loadPersistedWorkspaceStateById(scope.workspaceId);
				const found = findCardWithColumn(persisted.board, item.sourceTask.taskId);
				const sessionSummariesNow = [
					...Object.values(persisted.sessions),
					...deps.listTaskSessionSummariesLiveInRuntimeProcessMemory(scope.workspaceId),
				];
				const blockers = await collectCardLevelBlockers(
					scope,
					found,
					item.sourceTask.taskIncarnationCreatedAtEpochMs,
					sessionSummariesNow,
					{
						cardOnlyTransferAllowed: item.transferMode === "card_only",
						doneReadOnlyArchiveTransferAllowed: item.transferMode === "done_read_only_archive",
					},
				);
				if (blockers.length) return { document: null, result: rejected("blocked", "任务当前不能迁出。", blockers) };
				// 认领方请求只迁卡片、卡却已经有了工作树（预检之后启动过）：按完整迁移做，认领方按清单里有没有 Git 处理。
				const transferMode: PeerTaskReleaseTransferMode =
					item.transferMode === "done_read_only_archive" && found?.columnId === "trash"
						? "done_read_only_archive"
						: item.transferMode === "card_only" && found
							? ((await resolveTransferMode(scope, found.card, found.columnId, sessionSummariesNow)) ??
								"git_worktree")
							: "git_worktree";
				const record: PeerTaskReleaseRecord = {
					releaseKey,
					claimId: item.claimId,
					grantId: origin.peerKanbanInstanceAccessGrantId,
					claimingPeerInstance: {
						persistentKanbanInstanceId: origin.originPersistentKanbanInstanceId,
						displayName: origin.originKanbanInstanceDisplayName,
					},
					requestFingerprint,
					sourceTask: item.sourceTask,
					busyStrategy: item.busyStrategy,
					transferMode,
					batchId: item.batchId ?? null,
					acceptedPortableArchiveEncodings: item.acceptedPortableArchiveEncodings
						? [...item.acceptedPortableArchiveEncodings]
						: [],
					sharedNativeConversationArchiveSupported: item.sharedNativeConversationArchiveSupported === true,
					prerequisiteHaveCommits: [...prerequisiteHaveCommits],
					phase: "requested",
					abortReason: null,
					abortMessage: null,
					waitingFor: null,
					requestedAtEpochMs: now(),
					frozenAtEpochMs: null,
					releasedAtEpochMs: null,
					acknowledgedAtEpochMs: null,
					updatedAtEpochMs: now(),
					manifest: null,
					manifestSha256: null,
					frozenTaskPlansMaximumBytes: null,
					claimedTaskOnPeerInstance: null,
					continuationLedgerEventRecordedAtEpochMs: null,
					claimedTaskTerminalState: null,
				};
				// 记录先落盘、再设围栏：两步之间中断时，启动恢复按记录补上围栏（B 的重试拿到的也是这条记录）。
				const withRecord = withReplacedPeerTaskReleaseRecord(current, record);
				await peerTaskReleaseJournalStoreFor(scope.workspaceId).writeWhileHoldingMutationLock(withRecord);
				try {
					// 曾经认领进来（active）或复制出来的卡还带着上一次的 claimId：按它比对后覆盖，A→B→A、B→C 才走得通。
					await writeCardTransfer(
						scope,
						record,
						releasingTransferOf(record, "requested"),
						found?.card.taskPeerInstanceOwnershipTransfer?.claimId ?? null,
						"peer_task_release_requested",
					);
				} catch (error) {
					const failed: PeerTaskReleaseRecord = {
						...record,
						phase: "aborted",
						abortReason: "freeze_failed",
						abortMessage: error instanceof Error ? error.message : String(error),
						updatedAtEpochMs: now(),
					};
					return {
						document: withReplacedPeerTaskReleaseRecord(current, failed),
						result: rejected("blocked", `设围栏失败：${failed.abortMessage}`),
					};
				}
				touchLease(scope.workspaceId, record);
				startedFreeze = true;
				return {
					document: null,
					result: { outcome: "accepted", claimId: item.claimId, status: projectPeerTaskReleaseStatus(record) },
				};
			}),
		);
		if (startedFreeze || outcome.outcome === "accepted") {
			if (options.deferFreezeStart) options.deferFreezeStart.push(releaseKey);
			else startFreezeJob(scope, releaseKey);
		}
		return outcome;
	};

	const request = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		input: { items: PeerTaskReleaseRequestItem[]; prerequisiteHaveCommits: readonly string[] },
	) => {
		// 全 card_only 批次不建 Git bundle，短路跳过本地 commit 探测，避免无谓起 git 进程。
		const batchNeedsGitTransfer = input.items.some((item) => (item.transferMode ?? "git_worktree") !== "card_only");
		const recognizedHaves = batchNeedsGitTransfer
			? await filterLocalExistingGitCommitOids(scope.workspacePath, input.prerequisiteHaveCommits)
			: [];
		const results: PeerTaskReleaseRequestOutcome[] = [];
		// 整批的条目都写进日志之后才开始冻结：批屏障按日志判定兄弟，冻结早于后面条目的受理时，屏障会提前闭合、
		// 共享 bundle 被拆散。
		const releaseKeysToFreeze: string[] = [];
		try {
			for (const item of input.items)
				results.push(
					await requestOne(scope, origin, item, recognizedHaves, { deferFreezeStart: releaseKeysToFreeze }),
				);
		} finally {
			for (const releaseKey of releaseKeysToFreeze) startFreezeJob(scope, releaseKey);
		}
		return { results };
	};

	// ── 状态、材料读取（read / operate 档；只看得到本 grant 名下的记录）─────────────────────────

	const getStatus = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		claimIds: string[],
	): Promise<{ releases: PeerTaskReleaseStatus[] }> => {
		const releases: PeerTaskReleaseStatus[] = [];
		for (const claimId of claimIds) {
			const record = await findRecord(
				scope.workspaceId,
				await resolveReleaseKeyForReconciliation(scope.workspaceId, origin, claimId),
			);
			if (!record) {
				releases.push({ found: false, claimId });
				continue;
			}
			touchLease(scope.workspaceId, record);
			releases.push(projectPeerTaskReleaseStatus(record));
		}
		return { releases };
	};

	const assertMaterialReadable = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		input: { claimId: string; blobSha256: string },
	) => {
		const record = await findRecord(
			scope.workspaceId,
			buildPeerTaskReleaseKey(origin.peerKanbanInstanceAccessGrantId, input.claimId),
		);
		if (!record?.manifest || (record.phase !== "frozen" && record.phase !== "released"))
			throw new PeerTaskReleaseRequestRejectedError("这次认领没有可读取的材料。");
		if (!record.manifest.blobs.some((blob) => blob.sha256 === input.blobSha256))
			throw new PeerTaskReleaseRequestRejectedError("材料清单里没有这个对象。");
		// 首次下载可能早于启动恢复。只在该租约内复用已核对的快照摘要，避免每个分块都重读整卡。
		const card = record.manifest.blobs.find((item) => item.kind === "task_card_snapshot");
		if (
			record.phase === "frozen" &&
			(!card || leaseByReleaseKey.get(record.releaseKey)?.checkedCardSha256 !== card.sha256)
		) {
			const rejection = await frozenCardRejection(record);
			if (rejection) throw new PeerTaskReleaseRequestRejectedError(rejection);
		}
		touchLease(scope.workspaceId, record, card?.sha256);
	};

	const readMaterialBlob = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		input: { claimId: string; blobSha256: string; offset: number; length: number },
	) => {
		await assertMaterialReadable(scope, origin, input);
		const chunk = await readPeerTaskReleaseMaterialChunk({
			claimId: input.claimId,
			sha256: input.blobSha256,
			offset: input.offset,
			length: input.length,
		});
		if (!chunk) throw new PeerTaskReleaseRequestRejectedError("材料已清理（认领方确认之后不再保留）。");
		return { dataBase64: chunk.data.toString("base64"), totalByteLength: chunk.totalByteLength };
	};

	const resolveMaterialBlobForStream = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		input: { claimId: string; blobSha256: string },
	): Promise<{ filePath: string; byteLength: number }> => {
		await assertMaterialReadable(scope, origin, input);
		const fileInfo = await resolvePeerTaskReleaseMaterialBlobFileInfo({
			claimId: input.claimId,
			sha256: input.blobSha256,
		});
		if (!fileInfo) throw new PeerTaskReleaseRequestRejectedError("材料已清理（认领方确认之后不再保留）。");
		return fileInfo;
	};

	// ── 提交：核对回读证据与来源停写证据，写 released（I2）───────────────────────────────

	const commit = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		input: {
			claimId: string;
			readbackEvidence: PeerTaskClaimReadbackEvidence;
			claimedTaskOnPeerInstance: PeerInstanceTaskIncarnationReference;
		},
	): Promise<PeerTaskReleaseCommitResponse> => {
		const releaseKey = await resolveReleaseKeyForReconciliation(scope.workspaceId, origin, input.claimId);
		const record = await findRecord(scope.workspaceId, releaseKey);
		if (!record)
			return { outcome: "rejected", message: "找不到这次认领。", status: { found: false, claimId: input.claimId } };
		const evidenceMatches = (candidate: PeerTaskReleaseRecord) => {
			const manifest = candidate.manifest;
			if (!manifest || candidate.manifestSha256 !== input.readbackEvidence.manifestSha256) return false;
			const verified = new Set(input.readbackEvidence.verifiedBlobSha256s);
			// 只迁卡片时清单没有 Git，证据的 Git 三项也必须是 null。
			return (
				(manifest.git?.headCommit ?? null) === input.readbackEvidence.headCommit &&
				(manifest.git?.indexTree ?? null) === input.readbackEvidence.indexTree &&
				(manifest.git?.worktreeTree ?? null) === input.readbackEvidence.worktreeTree &&
				manifest.blobs.every((blob) => verified.has(blob.sha256))
			);
		};
		let releasedRecordForContinuationEvent: PeerTaskReleaseRecord | null = null;
		const response = await withTaskClosureLifecycleLocks(scope.workspaceId, [record.sourceTask.taskId], async () => {
			const { commitResult, abortedRecordForCleanup } = await peerTaskReleaseJournalStoreFor(
				scope.workspaceId,
			).mutate<{
				commitResult: PeerTaskReleaseCommitResponse;
				abortedRecordForCleanup: PeerTaskReleaseRecord | null;
			}>(async (current) => {
				const latest = current.releases.find((candidate) => candidate.releaseKey === releaseKey);
				if (!latest)
					return {
						document: null,
						result: {
							commitResult: {
								outcome: "rejected",
								message: "找不到这次认领。",
								status: { found: false, claimId: input.claimId },
							},
							abortedRecordForCleanup: null,
						},
					};
				const abortLatestInLock = (message: string) => {
					const aborted: PeerTaskReleaseRecord = {
						...latest,
						phase: "aborted",
						abortReason: "source_changed_after_freeze",
						abortMessage: message,
						waitingFor: null,
						updatedAtEpochMs: now(),
					};
					return {
						document: withReplacedPeerTaskReleaseRecord(current, aborted),
						result: {
							commitResult: {
								outcome: "aborted" as const,
								message: aborted.abortMessage,
								status: projectPeerTaskReleaseStatus(aborted),
							},
							abortedRecordForCleanup: aborted,
						},
					};
				};
				if (latest.phase === "released") {
					// 重发的 commit：上次锁外补记「由另一实例接续」可能失败了，这里再补一次（已记过的直接跳过）。
					if (evidenceMatches(latest)) releasedRecordForContinuationEvent = latest;
					return {
						document: null,
						result: {
							commitResult: evidenceMatches(latest)
								? { outcome: "released", message: null, status: projectPeerTaskReleaseStatus(latest) }
								: {
										outcome: "rejected",
										message: "这次认领已经以另一份回读证据完成。",
										status: projectPeerTaskReleaseStatus(latest),
									},
							abortedRecordForCleanup: null,
						},
					};
				}
				if (latest.phase === "aborted")
					return {
						document: null,
						result: {
							commitResult: {
								outcome: "aborted",
								message: latest.abortMessage,
								status: projectPeerTaskReleaseStatus(latest),
							},
							abortedRecordForCleanup: null,
						},
					};
				if (latest.phase !== "frozen" || !latest.manifest)
					return {
						document: null,
						result: {
							commitResult: {
								outcome: "rejected",
								message: "来源还没冻结完材料。",
								status: projectPeerTaskReleaseStatus(latest),
							},
							abortedRecordForCleanup: null,
						},
					};
				if (!evidenceMatches(latest))
					return {
						document: null,
						result: {
							commitResult: {
								outcome: "rejected",
								message: "回读证据与冻结清单不一致；认领方需要重新下载并核对材料。",
								status: projectPeerTaskReleaseStatus(latest),
							},
							abortedRecordForCleanup: null,
						},
					};
				const rejection = await frozenCardRejection(latest);
				if (rejection) return abortLatestInLock(rejection);
				// 来源停写证据：在锁内重算本机工作树，必须仍与冻结时一致。
				const board = await loadWorkspaceBoardById(scope.workspaceId);
				const found = findCardWithColumn(board, latest.sourceTask.taskId);
				const pathInfo = found ? await resolveTaskWorktreePath(scope, found.card) : null;
				const frozenGit = latest.manifest.git;
				// 只迁卡片 / Done 只读归档的停写证据：
				// - done_read_only_archive：卡仍在看板上且仍处于 trash 列；
				// - card_only：卡还在、工作树仍不存在（冻结之后没人启动过它）。
				const verification = !frozenGit
					? latest.transferMode === "done_read_only_archive"
						? found && found.columnId === "trash"
							? { matches: true as const, mismatches: [] }
							: {
									matches: false as const,
									mismatches: [found ? "冻结之后 Done 卡已离开 Done 列" : "任务已不在看板上"],
								}
						: found && pathInfo?.exists === false && (await isTaskWorktreeDefinitelyAbsent(scope, found.card))
							? { matches: true as const, mismatches: [] }
							: { matches: false as const, mismatches: [found ? "冻结之后任务有了工作树" : "任务已不在看板上"] }
					: pathInfo?.exists === true
						? await verifyGitWorkingStateMatchesTrees({
								worktreePath: pathInfo.path,
								expected: {
									headCommit: frozenGit.headCommit,
									indexTree: frozenGit.indexTree,
									worktreeTree: frozenGit.worktreeTree,
								},
								// 冻结时留下的 index：只重新哈希 stat 变了的文件；没有或对不上时自动退回全量哈希。
								frozenWorktreeIndexPath: peerTaskReleaseFrozenWorktreeIndexPathFor(latest.claimId),
							})
						: { matches: false as const, mismatches: ["任务工作树不存在"] };
				if (found) {
					const closureStateAtCommit = await inspectTaskClosureOrReopeningState(scope, found.card);
					if (closureStateAtCommit.inProgress) {
						return abortLatestInLock(
							closureStateAtCommit.unreadableErrorMessage
								? "提交前无法确认来源任务的结案或重开持久化状态，已中止迁出，请检查结案记录后再试。"
								: "冻结之后来源任务存在进行中的结案或重开操作，请完成后重新认领。",
						);
					}
				}
				// 附属存储同样要停写：冻结之后在本机改过的（界面里改 prompt、确认 finding、注册验证、发布可视化），
				// 认领方拿到的就是旧版本。逐个重导出与冻结时的材料比对，变了就中止，让认领方重新认领拿到新版本。
				const changedSideStores =
					verification.matches && found ? await listSideStoresChangedSinceFreeze(scope, latest, found.card) : [];
				if (verification.matches && changedSideStores.length) {
					return abortLatestInLock(
						`冻结之后来源上改过这张卡的${changedSideStores.join("、")}，请重新认领以带上最新内容。`,
					);
				}
				if (!verification.matches) {
					return abortLatestInLock(`冻结之后来源工作树被改动：${verification.mismatches.join("；")}`);
				}
				const released: PeerTaskReleaseRecord = {
					...latest,
					phase: "released",
					releasedAtEpochMs: now(),
					claimedTaskOnPeerInstance: input.claimedTaskOnPeerInstance,
					updatedAtEpochMs: now(),
				};
				// 记录先写 released：之后即使写卡失败，启动恢复也会把卡补成已迁出，不会回到可执行。
				await peerTaskReleaseJournalStoreFor(scope.workspaceId).writeWhileHoldingMutationLock(
					withReplacedPeerTaskReleaseRecord(current, released),
				);
				leaseByReleaseKey.delete(releaseKey);
				await writeCardTransfer(
					scope,
					released,
					releasingTransferOf(released, "released"),
					released.claimId,
					"peer_task_release_released",
				).catch((error: unknown) =>
					deps.warn(
						`[peer-task-release] 已迁出但写卡失败，启动恢复会补上 key=${releaseKey} ${error instanceof Error ? error.message : String(error)}`,
					),
				);
				releasedRecordForContinuationEvent = released;
				return {
					document: null,
					result: {
						commitResult: { outcome: "released", message: null, status: projectPeerTaskReleaseStatus(released) },
						abortedRecordForCleanup: null,
					},
				};
			});
			if (abortedRecordForCleanup) {
				leaseByReleaseKey.delete(releaseKey);
				await clearCardFenceOfAbortedRelease(scope, abortedRecordForCleanup);
				await removeReleaseGitRefs(scope, abortedRecordForCleanup).catch(() => undefined);
				await removePeerTaskReleaseMaterial(abortedRecordForCleanup.claimId).catch(() => undefined);
			}
			return commitResult;
		});
		if (releasedRecordForContinuationEvent)
			recordContinuationOnOtherKanbanInstance(scope, releasedRecordForContinuationEvent);
		return response;
	};

	const acknowledge = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		claimId: string,
	) => {
		const releaseKey = await resolveReleaseKeyForReconciliation(scope.workspaceId, origin, claimId);
		const record = await peerTaskReleaseJournalStoreFor(scope.workspaceId).mutate<PeerTaskReleaseRecord | null>(
			async (current) => {
				const latest = current.releases.find((candidate) => candidate.releaseKey === releaseKey);
				if (!latest || latest.phase !== "released" || latest.acknowledgedAtEpochMs !== null)
					return { document: null, result: latest ?? null };
				const next = { ...latest, acknowledgedAtEpochMs: now(), updatedAtEpochMs: now() };
				return { document: withReplacedPeerTaskReleaseRecord(current, next), result: next };
			},
		);
		// 认领方确认之后材料副本（bundle、快照）不再需要；工作树、refs 与原生转录随墓碑卡保留。
		if (record?.acknowledgedAtEpochMs) await removePeerTaskReleaseMaterial(claimId).catch(() => undefined);
		// 「由另一实例接续」还没记上时（账本当时不可用）趁确认再补一次。
		if (record?.phase === "released") recordContinuationOnOtherKanbanInstance(scope, record);
		return { status: record ? projectPeerTaskReleaseStatus(record) : ({ found: false, claimId } as const) };
	};

	// ── 离线冷导入重连合龙（D1 推荐方案）──────────────────────────────────────────────────
	// B 在 A 断连期间经 Task Capsule v1 冷导入后，待 A 重新上线时调用此接口核验：
	// 若 A 自胶囊捕获以来卡片/列/会话/工作树/暂存区均未改动，A 原子写入 released 墓碑并围栏旧卡；
	// 否则不动 A 卡并返回 diverged，由 B 标出分叉。
	const reconcileOfflineCapsuleTakeover = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		input: PeerTaskReleaseReconcileOfflineCapsuleTakeoverRequest,
	): Promise<PeerTaskReleaseReconcileOfflineCapsuleTakeoverResponse> => {
		if (input.sourceTask.workspaceId !== scope.workspaceId) {
			return {
				outcome: "rejected",
				divergenceReason: null,
				message: "合龙请求里的项目与所在项目不一致。",
				status: null,
			};
		}
		const releaseKey = await resolveReleaseKeyForReconciliation(scope.workspaceId, origin, input.claimId);
		let releasedRecordForContinuationEvent: PeerTaskReleaseRecord | null = null;
		const response = await withTaskClosureLifecycleLocks(scope.workspaceId, [input.sourceTask.taskId], async () =>
			peerTaskReleaseJournalStoreFor(
				scope.workspaceId,
			).mutate<PeerTaskReleaseReconcileOfflineCapsuleTakeoverResponse>(async (current) => {
				const existing = current.releases.find((candidate) => candidate.releaseKey === releaseKey);
				if (existing) {
					if (
						existing.phase === "released" &&
						existing.sourceTask.taskId === input.sourceTask.taskId &&
						existing.sourceTask.taskIncarnationCreatedAtEpochMs ===
							input.sourceTask.taskIncarnationCreatedAtEpochMs
					) {
						// 重试自愈：若上次写卡围栏前发生崩溃，返回 released 前确保卡片确实带有 released 围栏。
						const currentBoard = await loadWorkspaceBoardById(scope.workspaceId);
						const existingCard = findCardWithColumn(currentBoard, existing.sourceTask.taskId);
						if (
							existingCard &&
							existingCard.card.createdAt === existing.sourceTask.taskIncarnationCreatedAtEpochMs &&
							!(
								existingCard.card.taskPeerInstanceOwnershipTransfer?.role === "releasing_to_peer_instance" &&
								existingCard.card.taskPeerInstanceOwnershipTransfer.claimId === existing.claimId &&
								existingCard.card.taskPeerInstanceOwnershipTransfer.phase === "released"
							)
						) {
							await writeCardTransfer(
								scope,
								existing,
								releasingTransferOf(existing, "released"),
								existingCard.card.taskPeerInstanceOwnershipTransfer?.claimId ?? null,
								"peer_task_release_reconciled_from_offline_capsule",
							);
						}
						releasedRecordForContinuationEvent = existing;
						return {
							document: null,
							result: {
								outcome: "released",
								divergenceReason: null,
								message: null,
								status: projectPeerTaskReleaseStatus(existing),
							},
						};
					}
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: `existing_release_in_phase_${existing.phase}`,
							message: `来源上该 claimId 已存在阶段为 ${existing.phase} 的迁出记录。`,
							status: projectPeerTaskReleaseStatus(existing),
						},
					};
				}
				if (!(await readPeerKanbanInstanceAccessLocalSettings()).releasesTasksToPeerInstances) {
					return {
						document: null,
						result: {
							outcome: "rejected",
							divergenceReason: null,
							message: "这个实例当前不允许其他实例认领或合龙它的任务。",
							status: null,
						},
					};
				}
				const persisted = await loadPersistedWorkspaceStateById(scope.workspaceId);
				const found = findCardWithColumn(persisted.board, input.sourceTask.taskId);
				if (!found || found.card.createdAt !== input.sourceTask.taskIncarnationCreatedAtEpochMs) {
					return {
						document: null,
						result: {
							outcome: "not_found",
							divergenceReason: null,
							message: "来源实例上找不到对应代次的任务卡片（可能已删除或已换代）。",
							status: null,
						},
					};
				}
				const existingTransfer = found.card.taskPeerInstanceOwnershipTransfer;
				if (existingTransfer?.role === "releasing_to_peer_instance" && existingTransfer.claimId !== input.claimId) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "task_already_releasing_or_moved_out",
							message: `来源任务已被「${existingTransfer.claimingPeerInstance.displayName}」认领或正在迁出。`,
							status: null,
						},
					};
				}
				if (
					existingTransfer?.role === "claimed_from_peer_instance" &&
					existingTransfer.phase === "awaiting_source_release"
				) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "task_awaiting_release_from_its_own_source",
							message: "来源任务自身仍在等待更上游实例确认迁出，不能自动合龙。",
							status: null,
						},
					};
				}
				const closureStateAtReconcile = await inspectTaskClosureOrReopeningState(scope, found.card);
				if (closureStateAtReconcile.inProgress) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "task_closure_in_progress",
							message: closureStateAtReconcile.unreadableErrorMessage
								? "无法确认来源任务的结案或重开持久化状态，已保守阻止自动合龙。"
								: "来源任务正在结案或重开，不能自动合龙。",
							status: null,
						},
					};
				}
				const handoverStatus = found.card.taskMainSessionHandover?.status;
				if (
					handoverStatus === "waiting_for_sessions_to_stop" ||
					handoverStatus === "report_delivery_pending" ||
					handoverStatus === "awaiting_user_message"
				) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "task_main_session_handover_in_progress",
							message: "来源任务正在执行主会话交接，不能自动合龙。",
							status: null,
						},
					};
				}
				// 单写者围栏 I1：任何活会话（含等待用户输入的 user 回合 PTY/ACP、交互式 Shell）、活进程、后台命令、
				// 排队投递、待答问题或适配器阻塞项（如 Claude /background）存在时，绝不能在未停机情况下标为 released。
				const liveSessionSummaries = deps.listTaskSessionSummariesLiveInRuntimeProcessMemory(scope.workspaceId);
				const persistedSessionSummaries = Object.values(persisted.sessions);
				const allSessionSummaries = [...persistedSessionSummaries, ...liveSessionSummaries];
				if (hasLocalChatBinding(found.card, allSessionSummaries)) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: localChatBlocker.detailCode,
							message: localChatBlocker.message,
							status: null,
						},
					};
				}
				const sessionIds = collectTaskConversationSessionIds(found.card, allSessionSummaries);
				const shellAndConversationSessionIds = new Set(sessionIds);
				shellAndConversationSessionIds.add(buildTaskCardDetailUserShellTerminalSessionTaskId(found.card.id));

				let hasLiveProcessOrSession = false;
				for (const summary of liveSessionSummaries) {
					if (!shellAndConversationSessionIds.has(summary.taskId)) continue;
					const facets = resolveSessionFacets(summary);
					if (
						facets.liveness === "live" ||
						facets.liveness === "starting" ||
						facets.liveness === "retrying" ||
						summary.pid !== null
					) {
						hasLiveProcessOrSession = true;
						break;
					}
				}
				if (!hasLiveProcessOrSession) {
					for (const summary of persistedSessionSummaries) {
						if (!shellAndConversationSessionIds.has(summary.taskId)) continue;
						const facets = resolveSessionFacets(summary);
						if (facets.liveness === "live" || facets.liveness === "starting" || facets.liveness === "retrying") {
							hasLiveProcessOrSession = true;
							break;
						}
						if (summary.pid && summary.pid !== process.pid) {
							const procIdentity = await readProcessIdentity(summary.pid);
							if (procIdentity) {
								hasLiveProcessOrSession = true;
								break;
							}
						}
					}
				}
				if (hasLiveProcessOrSession) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "source_session_active",
							message: "来源任务当前仍有存活的会话或交互终端进程，无法在不停写的前提下自动合龙。",
							status: null,
						},
					};
				}
				const liveCommandExecutions = (await readTaskCommandExecutions(scope.workspaceId)).filter(
					(execution) =>
						execution.revokedAtEpochMs === null &&
						execution.launchState !== "exited" &&
						(execution.taskId === found.card.id || sessionIds.has(execution.originatingConversationSessionId)),
				);
				if (liveCommandExecutions.length > 0) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "live_task_command_executions",
							message: `来源任务仍有 ${liveCommandExecutions.length} 个运行中的后台命令，无法自动合龙。`,
							status: null,
						},
					};
				}
				const queue = (await deps.readQueuedTaskPromptDeliveryStatesBySessionId?.(scope.workspaceId)) ?? {};
				for (const sessionId of sessionIds) {
					const unsettled = (queue[sessionId] ?? []).filter(
						(entry) =>
							entry.deliveryState === "queued" ||
							entry.deliveryState === "claimed_for_dispatch" ||
							entry.deliveryState === "handed_to_transport",
					);
					if (unsettled.length > 0) {
						return {
							document: null,
							result: {
								outcome: "diverged",
								divergenceReason: "unsettled_queued_prompt_deliveries",
								message: `来源会话 ${sessionId} 仍有未落地的排队消息，无法自动合龙。`,
								status: null,
							},
						};
					}
				}
				const pendingDecisions = (await readAgentRaisedPendingUserDecisions(scope.workspaceId)).filter(
					(decision) => decision.status === "pending" && sessionIds.has(decision.taskId),
				);
				if (pendingDecisions.length > 0) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "pending_agent_raised_user_decisions",
							message: "来源任务仍有待用户答复的问题，无法自动合龙。",
							status: null,
						},
					};
				}
				for (const summary of allSessionSummaries) {
					if (!sessionIds.has(summary.taskId)) continue;
					const adapter = harnessRegistry.getAdapter(summary.agentId);
					if (!adapter?.inspectReleaseBlockers) continue;
					const adapterBlockers = await adapter.inspectReleaseBlockers({
						summary,
						worktreePath: summary.workspacePath ?? null,
					});
					if (adapterBlockers.length > 0) {
						return {
							document: null,
							result: {
								outcome: "diverged",
								divergenceReason: adapterBlockers[0]?.code ?? "adapter_release_blocker",
								message: adapterBlockers[0]?.message ?? "来源会话存在未解除的迁出阻塞项，无法自动合龙。",
								status: null,
							},
						};
					}
				}
				if (found.columnId !== input.expectedSourceBoardColumnId) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "source_board_column_changed",
							message: `来源任务自胶囊捕获后已从 ${input.expectedSourceBoardColumnId} 移动至 ${found.columnId}，判定为分叉。`,
							status: null,
						},
					};
				}
				if (found.card.updatedAt !== input.expectedSourceCardUpdatedAtEpochMs) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "source_card_updated_since_capsule",
							message: "来源任务卡片自胶囊捕获后被修改过，判定为分叉。",
							status: null,
						},
					};
				}
				const pathInfo = await resolveTaskWorktreePath(scope, found.card);
				if (input.expectedSourceGitTrees) {
					if (!pathInfo.exists) {
						return {
							document: null,
							result: {
								outcome: "diverged",
								divergenceReason: "source_worktree_missing_since_capsule",
								message: "来源任务工作树自胶囊捕获后已不存在，判定为分叉。",
								status: null,
							},
						};
					}
					const currentTrees = await computeGitWorkingStateTrees(pathInfo.path).catch(() => null);
					if (
						!currentTrees ||
						currentTrees.headCommit !== input.expectedSourceGitTrees.headCommit ||
						currentTrees.indexTree !== input.expectedSourceGitTrees.indexTree ||
						currentTrees.worktreeTree !== input.expectedSourceGitTrees.worktreeTree
					) {
						return {
							document: null,
							result: {
								outcome: "diverged",
								divergenceReason: "source_worktree_changed_since_capsule",
								message: "来源任务工作树自胶囊捕获后发生了新的改动，判定为分叉。",
								status: null,
							},
						};
					}
				} else if (found.columnId !== "trash" && pathInfo.exists) {
					return {
						document: null,
						result: {
							outcome: "diverged",
							divergenceReason: "source_worktree_created_since_capsule",
							message: "来源任务自胶囊捕获后已新建工作树，判定为分叉。",
							status: null,
						},
					};
				}
				// 完整核验胶囊基线中的全部侧存储、Plans、受管暂存区与会话/转录状态指纹：任一变化即判分叉。
				const expectedFingerprints = input.expectedSourceSideStoreFingerprints ?? {};
				const expectedScratchFingerprint = expectedFingerprints[PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL];
				if (expectedScratchFingerprint) {
					const currentScratchFingerprint = await computePeerTaskScratchDirContentFingerprint({
						workspaceId: scope.workspaceId,
						taskId: found.card.id,
					}).catch(() => null);
					if (currentScratchFingerprint !== expectedScratchFingerprint) {
						return {
							document: null,
							result: {
								outcome: "diverged",
								divergenceReason: "source_scratch_dir_changed_since_capsule",
								message: "来源任务受管暂存区自胶囊捕获后发生了改动，判定为分叉。",
								status: null,
							},
						};
					}
				}
				const persistedTaskSummaries = persistedSessionSummaries.filter((summary) =>
					sessionIds.has(summary.taskId),
				);
				const expectedSessionsFingerprint = expectedFingerprints[TASK_CAPSULE_SESSIONS_STATE_FINGERPRINT_LABEL];
				if (expectedSessionsFingerprint) {
					const currentSessionsFingerprint = await computeTaskCapsuleSessionsStateFingerprint({
						sessionSummaries: persistedTaskSummaries,
						worktreePath: pathInfo.exists ? pathInfo.path : null,
						harnessPortabilityRegistry: harnessRegistry,
					}).catch(() => null);
					if (currentSessionsFingerprint !== expectedSessionsFingerprint) {
						return {
							document: null,
							result: {
								outcome: "diverged",
								divergenceReason: "source_sessions_changed_since_capsule",
								message: "来源任务会话摘要或原生对话转录自胶囊捕获后发生了新进展，判定为分叉。",
								status: null,
							},
						};
					}
				}
				const expectedPlansFingerprint = expectedFingerprints[PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL];
				const sideStoreTransfersToVerify = sideStoreTransfers().filter(
					(transfer) => expectedFingerprints[transfer.storeName] !== undefined,
				);
				if (expectedPlansFingerprint !== undefined || sideStoreTransfersToVerify.length > 0) {
					const tempFingerprintDir = await mkdtemp(join(tmpdir(), "kanban-reconcile-fp-"));
					try {
						if (expectedPlansFingerprint !== undefined) {
							const planArchivePath = join(tempFingerprintDir, "plans.archive");
							const planWorkDir = join(tempFingerprintDir, "plans-work");
							const planTranscriptFilePaths = await collectPlanTranscriptFilePathsForTask(
								persistedTaskSummaries,
								pathInfo.path,
							);
							const exportedPlans = await exportPeerTaskPlansArchive({
								transcriptFilePaths: planTranscriptFilePaths,
								worktreePath: pathInfo.path,
								fallbackInlinePlanMarkdown: null,
								outputPath: planArchivePath,
								scratchDirectoryPath: planWorkDir,
								maximumBytes: MAXIMUM_TASK_PLANS_ARCHIVE_BYTES,
								archiveFormatVersion: 2,
								compressionEncoding: "identity",
								sourceWorkspaceId: scope.workspaceId,
								sourceTaskId: found.card.id,
								sourceTaskIncarnationCreatedAtEpochMs: found.card.createdAt,
								recordedOtherInstanceWorkspacePaths:
									collectRecordedOtherInstanceWorkspacePathsForTask(persistedTaskSummaries),
							}).catch(() => null);
							const currentPlansFingerprint = exportedPlans
								? await computePortableFileSetArchiveContentFingerprint(planArchivePath).catch(() => null)
								: EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256;
							if (currentPlansFingerprint !== expectedPlansFingerprint) {
								return {
									document: null,
									result: {
										outcome: "diverged",
										divergenceReason: "source_plans_changed_since_capsule",
										message:
											"来源任务的计划文件（Canonical Plan / ~/.claude/plans）自胶囊捕获后发生了改动，判定为分叉。",
										status: null,
									},
								};
							}
						}
						for (const transfer of sideStoreTransfersToVerify) {
							const expectedStoreFingerprint = expectedFingerprints[transfer.storeName];
							const storeArchivePath = join(tempFingerprintDir, `${transfer.storeName}.archive`);
							const storeWorkDir = join(tempFingerprintDir, `${transfer.storeName}-work`);
							const exportedStore = await exportPeerTaskSideStoreArchive({
								transfer,
								context: {
									sourceWorkspaceId: scope.workspaceId,
									sourceRepositoryPath: scope.workspacePath,
									sourceTaskId: found.card.id,
									sourceTaskIncarnationCreatedAtEpochMs: found.card.createdAt,
									sourceTaskConversationSessionIds: [...sessionIds],
									scratchDirectoryPath: storeWorkDir,
								},
								outputPath: storeArchivePath,
								archiveFormatVersion: 2,
								compressionEncoding: "identity",
							}).catch(() => null);
							const currentStoreFingerprint = exportedStore
								? await computePortableFileSetArchiveContentFingerprint(storeArchivePath).catch(() => null)
								: EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256;
							if (currentStoreFingerprint !== expectedStoreFingerprint) {
								return {
									document: null,
									result: {
										outcome: "diverged",
										divergenceReason: `source_side_store_${transfer.storeName}_changed_since_capsule`,
										message: `来源任务的「${transfer.storeDisplayName}」自胶囊捕获后发生了改动，判定为分叉。`,
										status: null,
									},
								};
							}
						}
					} finally {
						await rm(tempFingerprintDir, { recursive: true, force: true }).catch(() => undefined);
					}
				}

				const timestamp = now();
				const released: PeerTaskReleaseRecord = {
					releaseKey: buildPeerTaskReleaseKey(origin.peerKanbanInstanceAccessGrantId, input.claimId),
					claimId: input.claimId,
					grantId: origin.peerKanbanInstanceAccessGrantId,
					claimingPeerInstance: {
						persistentKanbanInstanceId: origin.originPersistentKanbanInstanceId,
						displayName: origin.originKanbanInstanceDisplayName,
					},
					requestFingerprint: fingerprintPeerTaskReleaseRequest({ sourceTask: input.sourceTask }),
					sourceTask: input.sourceTask,
					busyStrategy: "wait_until_ready",
					transferMode:
						found.columnId === "trash"
							? "done_read_only_archive"
							: input.expectedSourceGitTrees
								? "git_worktree"
								: "card_only",
					batchId: null,
					acceptedPortableArchiveEncodings: [],
					sharedNativeConversationArchiveSupported: false,
					prerequisiteHaveCommits: [],
					phase: "released",
					abortReason: null,
					abortMessage: null,
					waitingFor: null,
					requestedAtEpochMs: timestamp,
					frozenAtEpochMs: timestamp,
					releasedAtEpochMs: timestamp,
					acknowledgedAtEpochMs: timestamp,
					updatedAtEpochMs: timestamp,
					manifest: null,
					manifestSha256: null,
					frozenTaskPlansMaximumBytes: null,
					claimedTaskOnPeerInstance: input.claimedTaskOnPeerInstance,
					continuationLedgerEventRecordedAtEpochMs: null,
					claimedTaskTerminalState: null,
				};
				// 先收紧来源卡片为 released 围栏，成功后再写迁出日志：防止写卡失败后日志提前进入 released 导致双写。
				await writeCardTransfer(
					scope,
					released,
					releasingTransferOf(released, "released"),
					existingTransfer?.claimId ?? null,
					"peer_task_release_reconciled_from_offline_capsule",
				);
				await peerTaskReleaseJournalStoreFor(scope.workspaceId).writeWhileHoldingMutationLock(
					withReplacedPeerTaskReleaseRecord(current, released),
				);
				releasedRecordForContinuationEvent = released;
				return {
					document: null,
					result: {
						outcome: "released",
						divergenceReason: null,
						message: null,
						status: projectPeerTaskReleaseStatus(released),
					},
				};
			}),
		);
		if (releasedRecordForContinuationEvent) {
			recordContinuationOnOtherKanbanInstance(scope, releasedRecordForContinuationEvent);
		}
		return response;
	};

	// ── B→A 墓碑终态同步（D3 推荐方案）──────────────────────────────────────────────────
	// 认领方 B 将已认领卡移入 Done 或永久删除后同步回 A：
	// 在锁内写入 claimedTaskTerminalState 并将 A 侧 released 墓碑卡的底层列移入 trash（消除 Review 幽灵卡），
	// 同时严守 I4 保留 A 上原工作树与 refs 直到所属用户显式永久删除该墓碑卡。
	const syncClaimedTaskTerminalState = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		input: PeerTaskReleaseSyncClaimedTaskTerminalStateRequest,
	): Promise<PeerTaskReleaseSyncClaimedTaskTerminalStateResponse> => {
		if (input.sourceTask.workspaceId !== scope.workspaceId) {
			return {
				outcome: "rejected",
				message: "终态同步请求里的项目与所在项目不一致。",
				movedSourceTombstoneToDone: false,
				claimedTaskTerminalState: null,
			};
		}
		const preferredReleaseKey = await resolveReleaseKeyForReconciliation(scope.workspaceId, origin, input.claimId);
		return await withTaskClosureLifecycleLocks(scope.workspaceId, [input.sourceTask.taskId], async () =>
			peerTaskReleaseJournalStoreFor(scope.workspaceId).mutate<PeerTaskReleaseSyncClaimedTaskTerminalStateResponse>(
				async (current) => {
					// 换 grant 仍可按同一持久实例与 claimId 找回，不能仅凭同号卡认领别的迁出记录。
					const latest = current.releases.find((candidate) => candidate.releaseKey === preferredReleaseKey);
					if (!latest) {
						return {
							document: null,
							result: {
								outcome: "not_found",
								message: "来源实例上找不到对应的已迁出记录。",
								movedSourceTombstoneToDone: false,
								claimedTaskTerminalState: null,
							},
						};
					}
					if (
						latest.claimingPeerInstance.persistentKanbanInstanceId !== origin.originPersistentKanbanInstanceId ||
						latest.sourceTask.taskId !== input.sourceTask.taskId ||
						latest.sourceTask.taskIncarnationCreatedAtEpochMs !== input.sourceTask.taskIncarnationCreatedAtEpochMs
					) {
						return {
							document: null,
							result: {
								outcome: "rejected",
								message: "终态同步携带的实例或来源卡身份与迁出记录不一致。",
								movedSourceTombstoneToDone: false,
								claimedTaskTerminalState: null,
							},
						};
					}
					if (latest.phase !== "released") {
						return {
							document: null,
							result: {
								outcome: "rejected",
								message: `来源迁出记录处于 ${latest.phase} 阶段，尚未 released，拒绝写入终态。`,
								movedSourceTombstoneToDone: false,
								claimedTaskTerminalState: null,
							},
						};
					}
					if (
						latest.claimedTaskOnPeerInstance &&
						(latest.claimedTaskOnPeerInstance.workspaceId !== input.claimedTaskOnPeerInstance.workspaceId ||
							latest.claimedTaskOnPeerInstance.taskId !== input.claimedTaskOnPeerInstance.taskId ||
							latest.claimedTaskOnPeerInstance.taskIncarnationCreatedAtEpochMs !==
								input.claimedTaskOnPeerInstance.taskIncarnationCreatedAtEpochMs)
					) {
						return {
							document: null,
							result: {
								outcome: "rejected",
								message: "终态同步携带的目标卡身份与已迁出记录不一致。",
								movedSourceTombstoneToDone: false,
								claimedTaskTerminalState: null,
							},
						};
					}
					const terminalState: TaskReleasingToPeerInstanceClaimedTaskTerminalState = {
						terminalKind: input.terminalKind,
						observedAtEpochMs: input.observedAtEpochMs,
						reportedByPeerInstanceId: origin.originPersistentKanbanInstanceId,
						claimedTaskOnPeerInstance: input.claimedTaskOnPeerInstance,
						...(input.closureOutcome !== undefined ? { closureOutcome: input.closureOutcome } : {}),
						...(input.closureReason !== undefined ? { closureReason: input.closureReason } : {}),
						...(input.closedAtEpochMs !== undefined ? { closedAtEpochMs: input.closedAtEpochMs } : {}),
					};
					const boardBefore = await loadWorkspaceBoardById(scope.workspaceId);
					const found = findCardWithColumn(boardBefore, latest.sourceTask.taskId);
					const cardExistsAndMatches =
						found !== null &&
						found.card.createdAt === latest.sourceTask.taskIncarnationCreatedAtEpochMs &&
						found.card.taskPeerInstanceOwnershipTransfer?.role === "releasing_to_peer_instance" &&
						found.card.taskPeerInstanceOwnershipTransfer.claimId === latest.claimId &&
						found.card.taskPeerInstanceOwnershipTransfer.phase === "released";
					const terminalKindRank = (kind: "done" | "permanently_deleted"): number =>
						kind === "permanently_deleted" ? 2 : 1;
					const existingTerminalState = latest.claimedTaskTerminalState;
					if (existingTerminalState) {
						const incomingRank = terminalKindRank(terminalState.terminalKind);
						const existingRank = terminalKindRank(existingTerminalState.terminalKind);
						// 单调终态保护：permanently_deleted 强于 done，且同级终态绝不用更早时间戳覆盖更新记录。
						if (
							incomingRank < existingRank ||
							(incomingRank === existingRank &&
								terminalState.observedAtEpochMs < existingTerminalState.observedAtEpochMs)
						) {
							return {
								document: null,
								result: {
									outcome: "already_synced",
									message: "来源已记录更高优先级或更新时间的远端终态，忽略迟到通知。",
									movedSourceTombstoneToDone: false,
									claimedTaskTerminalState: existingTerminalState,
								},
							};
						}
					}
					const alreadySameRecord =
						existingTerminalState?.terminalKind === terminalState.terminalKind &&
						existingTerminalState?.observedAtEpochMs === terminalState.observedAtEpochMs;
					const cardAlreadyInTrashWithTerminalState =
						!cardExistsAndMatches ||
						(found.columnId === "trash" &&
							found.card.taskPeerInstanceOwnershipTransfer?.role === "releasing_to_peer_instance" &&
							found.card.taskPeerInstanceOwnershipTransfer.claimedTaskTerminalState?.terminalKind ===
								terminalState.terminalKind &&
							found.card.taskPeerInstanceOwnershipTransfer.claimedTaskTerminalState.observedAtEpochMs ===
								terminalState.observedAtEpochMs);
					if (alreadySameRecord && cardAlreadyInTrashWithTerminalState) {
						return {
							document: null,
							result: {
								outcome: "already_synced",
								message: null,
								movedSourceTombstoneToDone: false,
								claimedTaskTerminalState: existingTerminalState,
							},
						};
					}
					const updatedRecord: PeerTaskReleaseRecord = {
						...latest,
						claimedTaskTerminalState: terminalState,
						updatedAtEpochMs: now(),
					};
					await peerTaskReleaseJournalStoreFor(scope.workspaceId).writeWhileHoldingMutationLock(
						withReplacedPeerTaskReleaseRecord(current, updatedRecord),
					);
					let movedSourceTombstoneToDone = false;
					if (cardExistsAndMatches) {
						movedSourceTombstoneToDone = found.columnId !== "trash";
						await writeCardTransfer(
							scope,
							updatedRecord,
							releasingTransferOf(updatedRecord, "released"),
							updatedRecord.claimId,
							"peer_task_release_terminal_state_synced",
							{ moveReleasedTombstoneToTrash: true },
						);
					}
					return {
						document: null,
						result: {
							outcome: "synced",
							message: null,
							movedSourceTombstoneToDone,
							claimedTaskTerminalState: terminalState,
						},
					};
				},
			),
		);
	};

	const cancelByReleaseKey = async (
		scope: PeerTaskReleaseWorkspaceScope,
		releaseKey: string,
		claimId: string,
		reason: PeerTaskReleaseAbortReason,
		message: string,
	): Promise<PeerTaskReleaseCancelResponse> => {
		const aborted = await abortOpenRelease(scope, releaseKey, reason, message);
		const latest = aborted ?? (await findRecord(scope.workspaceId, releaseKey));
		if (!latest) return { outcome: "not_found", status: { found: false, claimId } };
		return {
			outcome: latest.phase === "released" ? "already_released" : "aborted",
			status: projectPeerTaskReleaseStatus(latest),
		};
	};

	const cancelFromClaimingInstance = async (
		scope: PeerTaskReleaseWorkspaceScope,
		origin: PeerKanbanInstanceRequestOrigin,
		claimId: string,
	) =>
		await cancelByReleaseKey(
			scope,
			await resolveReleaseKeyForReconciliation(scope.workspaceId, origin, claimId),
			claimId,
			"cancelled_by_claiming_instance",
			"认领方取消了认领。",
		);

	// 所属用户在本机取消（commit 之前）。按 claimId 找记录：本机用户不受 grant 命名空间限制。
	const cancelAsOwningUser = async (scope: PeerTaskReleaseWorkspaceScope, claimId: string) => {
		const record = (await peerTaskReleaseJournalStoreFor(scope.workspaceId).read()).releases.find(
			(candidate) => candidate.claimId === claimId,
		);
		if (!record) return { outcome: "not_found" as const, status: { found: false as const, claimId } };
		return await cancelByReleaseKey(
			scope,
			record.releaseKey,
			claimId,
			"cancelled_by_owning_user",
			"所属用户取消了迁出。",
		);
	};

	// 撤销 grant：该 grant 名下 commit 之前的迁出自动中止（解除围栏）；返回已迁出但对方未确认的记录供撤销前警告。
	const abortOpenReleasesOfRevokedGrant = async (grantId: string) => {
		const unacknowledged: PeerTaskReleaseStatus[] = [];
		for (const workspaceId of await listWorkspaceIdsWithPeerTaskReleaseJournals()) {
			const workspacePath = await deps.resolveWorkspacePathById(workspaceId);
			if (!workspacePath) continue;
			for (const record of (await peerTaskReleaseJournalStoreFor(workspaceId).read()).releases) {
				if (record.grantId !== grantId) continue;
				if (isPeerTaskReleaseRecordOpen(record))
					await abortOpenRelease(
						{ workspaceId, workspacePath },
						record.releaseKey,
						"grant_revoked",
						"访问授权已撤销。",
					);
				else if (record.phase === "released" && record.acknowledgedAtEpochMs === null)
					unacknowledged.push(projectPeerTaskReleaseStatus(record));
			}
		}
		return { releasedButUnacknowledged: unacknowledged };
	};

	// ── 关系账本：由另一实例接续（M9）──────────────────────────────────────────────────

	// released 之后（后台、不阻塞）写进本机账本，写上后在记录上打标记；没打上的由启动恢复再写一次。
	const recordContinuationOnOtherKanbanInstance = (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
	) => {
		const claimedTask = record.claimedTaskOnPeerInstance;
		if (record.phase !== "released" || !claimedTask || record.continuationLedgerEventRecordedAtEpochMs !== null)
			return;
		(
			deps.recordTaskContinuationOnOtherKanbanInstance ??
			recordTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseWithoutBlocking
		)(
			{
				grantId: record.grantId,
				peerTaskClaimId: record.claimId,
				subjectKanbanBoardCard: {
					workUnitType: "kanban_board_card",
					workspaceId: scope.workspaceId,
					taskId: record.sourceTask.taskId,
					taskIncarnationCreatedAtEpochMs: record.sourceTask.taskIncarnationCreatedAtEpochMs,
				},
				continuingPersistentKanbanInstanceId: record.claimingPeerInstance.persistentKanbanInstanceId,
				continuingKanbanInstanceDisplayName: record.claimingPeerInstance.displayName,
				continuedAsTaskOnContinuingKanbanInstance: claimedTask,
				releasedAtEpochMs: record.releasedAtEpochMs ?? record.updatedAtEpochMs,
			},
			async () => {
				await peerTaskReleaseJournalStoreFor(scope.workspaceId).mutate(async (current) => {
					const latest = current.releases.find((candidate) => candidate.releaseKey === record.releaseKey);
					if (!latest || latest.continuationLedgerEventRecordedAtEpochMs !== null)
						return { document: null, result: undefined };
					return {
						document: withReplacedPeerTaskReleaseRecord(current, {
							...latest,
							continuationLedgerEventRecordedAtEpochMs: now(),
						}),
						result: undefined,
					};
				});
			},
		);
	};

	// ── 启动恢复与租约 ──────────────────────────────────────────────────────────────

	const reconcileCardWithRecord = async (
		scope: PeerTaskReleaseWorkspaceScope,
		record: PeerTaskReleaseRecord,
		locked = false,
	): Promise<void> => {
		const board = await loadWorkspaceBoardById(scope.workspaceId);
		const found = findCardWithColumn(board, record.sourceTask.taskId);
		if (!found || found.card.createdAt !== record.sourceTask.taskIncarnationCreatedAtEpochMs) return;
		const transfer = found.card.taskPeerInstanceOwnershipTransfer;
		if (record.phase === "aborted") {
			if (transfer?.claimId === record.claimId) await clearCardFenceOfAbortedRelease(scope, record);
			return;
		}
		const phase = record.phase;
		const needsTerminalStateOrTrashSync =
			phase === "released" &&
			record.claimedTaskTerminalState !== null &&
			(found.columnId !== "trash" ||
				transfer?.role !== "releasing_to_peer_instance" ||
				transfer.claimedTaskTerminalState?.terminalKind !== record.claimedTaskTerminalState.terminalKind ||
				transfer.claimedTaskTerminalState.observedAtEpochMs !== record.claimedTaskTerminalState.observedAtEpochMs);
		if (
			transfer?.role === "releasing_to_peer_instance" &&
			transfer.claimId === record.claimId &&
			transfer.phase === phase &&
			!needsTerminalStateOrTrashSync
		)
			return;
		// 卡上是另一次认领留下的、已可执行的状态（认领进来已激活、或复制出来）时照样补围栏：记录先落盘、再设围栏，
		// 两步之间中断的卡正是这样。只有卡上是另一次仍被围栏的迁移时才不动它。
		const transferIsExecutableLeftover =
			transfer?.role === "copied_from_peer_instance_without_release_evidence" ||
			(transfer?.role === "claimed_from_peer_instance" && transfer.phase === "active");
		if (transfer && transfer.claimId !== record.claimId && !transferIsExecutableLeftover) return;
		if (!locked) {
			// 只在确需修复时重读。启动扫描至取得锁之间可能已收到更高优先级的删除通知。
			await withTaskClosureLifecycleLocks(scope.workspaceId, [record.sourceTask.taskId], async () => {
				const journal = await peerTaskReleaseJournalStoreFor(scope.workspaceId).read();
				const latest = journal.releases.find((item) => item.releaseKey === record.releaseKey);
				if (latest) await reconcileCardWithRecord(scope, latest, true);
			});
			return;
		}
		await writeCardTransfer(
			scope,
			record,
			releasingTransferOf(record, phase),
			transfer?.claimId ?? null,
			"peer_task_release_recovered",
			needsTerminalStateOrTrashSync ? { moveReleasedTombstoneToTrash: true } : undefined,
		);
	};

	const recoverPending = async () => {
		// runtime 没在跑时经 CLI 撤销的 grant：它名下 commit 之前的迁出在这里补上中止。
		const liveGrantIds = new Set(
			(await listIssuedPeerKanbanInstanceAccessGrants())
				.filter((grant) => grant.revokedAtEpochMs === null)
				.map((grant) => grant.grantId),
		);
		for (const workspaceId of await listWorkspaceIdsWithPeerTaskReleaseJournals()) {
			const workspacePath = await deps.resolveWorkspacePathById(workspaceId);
			if (!workspacePath) {
				deps.warn(`[peer-task-release] 项目 ${workspaceId} 未登记，跳过迁出恢复。`);
				continue;
			}
			const scope = { workspaceId, workspacePath };
			for (const record of (await peerTaskReleaseJournalStoreFor(workspaceId).read()).releases) {
				try {
					if (isPeerTaskReleaseRecordOpen(record) && !liveGrantIds.has(record.grantId)) {
						await abortOpenRelease(scope, record.releaseKey, "grant_revoked", "访问授权已撤销。");
						continue;
					}
					const rejection = await frozenCardRejection(record);
					if (rejection) {
						await abortOpenRelease(scope, record.releaseKey, "source_changed_after_freeze", rejection);
						continue;
					}
					await reconcileCardWithRecord(scope, record);
					recordContinuationOnOtherKanbanInstance(scope, record);
					touchLease(workspaceId, record);
					if (record.phase === "requested") startFreezeJob(scope, record.releaseKey);
				} catch (error) {
					deps.warn(
						`[peer-task-release] 恢复迁出失败 key=${record.releaseKey} ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}
	};

	const sweepExpiredLeases = async () => {
		for (const [releaseKey, lease] of [...leaseByReleaseKey]) {
			if (lease.deadlineEpochMs > now()) continue;
			const workspacePath = await deps.resolveWorkspacePathById(lease.workspaceId);
			if (!workspacePath) continue;
			await abortOpenRelease(
				{ workspaceId: lease.workspaceId, workspacePath },
				releaseKey,
				"lease_expired",
				"认领方超过租约时间没有再来，迁出已自动取消。",
			).catch((error: unknown) =>
				deps.warn(`[peer-task-release] 租约过期中止失败 key=${releaseKey} ${String(error)}`),
			);
		}
	};

	const startRecovery = () => {
		void clearPeerTaskReleaseBatchScratchDirectoryAtStartup().catch(() => undefined);
		void recoverPending().catch((error: unknown) => deps.warn(`[peer-task-release] 启动恢复失败：${String(error)}`));
		leaseSweeper = setInterval(() => {
			void sweepExpiredLeases();
		}, 30_000);
		leaseSweeper.unref?.();
	};

	const close = async () => {
		closed = true;
		if (leaseSweeper) clearInterval(leaseSweeper);
		await Promise.allSettled([...freezeJobsByReleaseKey.values()]);
	};

	return {
		preview,
		request,
		getStatus,
		readMaterialBlob,
		resolveMaterialBlobForStream,
		commit,
		acknowledge,
		reconcileOfflineCapsuleTakeover,
		syncClaimedTaskTerminalState,
		cancelFromClaimingInstance,
		cancelAsOwningUser,
		abortOpenReleasesOfRevokedGrant,
		startRecovery,
		recoverPending,
		sweepExpiredLeases,
		close,
		// 测试与诊断用：本进程内的租约截止时间。
		readLeaseDeadline: (grantId: string, claimId: string) =>
			leaseByReleaseKey.get(buildPeerTaskReleaseKey(grantId, claimId))?.deadlineEpochMs ?? null,
		materialPathFor: (claimId: string, sha256: string) => join("peer-task-release-material", claimId, sha256),
	};
}

export type PeerTaskReleaseService = ReturnType<typeof createPeerTaskReleaseService>;
