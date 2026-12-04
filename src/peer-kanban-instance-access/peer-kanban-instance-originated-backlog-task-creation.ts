import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { resolveTaskCreateEffectiveSettings } from "../commands/task-create-effective-settings-resolution";
import { loadRuntimeConfig } from "../config/runtime-config";
import type {
	RuntimeBoardCard,
	RuntimeKanbanCliTaskBoardMutationRequest,
	RuntimeKanbanCliTaskBoardMutationResponse,
} from "../core/api-contract";
import type {
	PeerKanbanInstanceOriginatedBacklogTaskCreationRequest,
	PeerKanbanInstanceOriginatedBacklogTaskCreationResponse,
	PeerKanbanInstanceOriginatedBacklogTaskCreationStatusResponse,
} from "../core/peer-kanban-instance-originated-backlog-task-creation-contract";
import { createUniqueTaskId } from "../core/task-id";
import type {
	KanbanRequestOriginActorEvidence,
	PeerKanbanInstanceRequestOrigin,
} from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceBoardById, loadWorkspaceContext } from "../state/workspace-state";
import {
	createPeerKanbanInstanceAccessJsonDocumentStore,
	type PeerKanbanInstanceAccessJsonDocumentStore,
} from "./peer-kanban-instance-access-json-document-store";
import { readPeerKanbanInstanceAccessLocalSettings } from "./persistent-kanban-instance-identity-store";

// 所属实例侧：受理来访实例的建卡请求。
//
// 「只建一次」靠每个项目一份受理记录（journal）保证，整个受理过程在这份记录的文件锁内完成：
// - 同键同内容的请求（回执丢失后的重试、并发的两次请求）只会看到先到者留下的记录，返回同一张卡；
// - 同键不同内容是冲突；
// - 建卡前先落一条 pending 记录，里面写着这次要用的任务 ID（从全局任务身份登记簿取，全机不复用）。
//   受理在「卡已落盘、记录还没改成 created」之间中断时，重试按这个 ID 在看板上找卡：找到就是那一次建的。
//   不按内容找：内容相同的卡可以是另一次请求建的，内容也可能在建成后被人编辑过。
//
// 「接收新任务」开关在查过受理记录之后才判断：已经建过卡的请求在开关关闭后重放，仍然拿得到原来那张卡。

interface PeerKanbanInstanceWorkspaceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface PeerKanbanInstanceOriginatedBacklogTaskCreationDependencies {
	applyKanbanCliTaskBoardMutation: (
		scope: PeerKanbanInstanceWorkspaceScope,
		request: RuntimeKanbanCliTaskBoardMutationRequest,
		evidence: KanbanRequestOriginActorEvidence,
		serverInternalOptions?: { taskIdAlreadyAllocatedFromGlobalTaskIdentityRegistry?: string },
	) => Promise<RuntimeKanbanCliTaskBoardMutationResponse>;
	// 测试注入；缺省走全局任务身份登记簿（runtime 进程内），没有登记簿的进程按本看板现有 ID 生成。
	allocateTaskIdForNewBacklogTaskCard?: (workspaceId: string) => Promise<string | null>;
}

const creationRecordSchema = z.object({
	owningInstanceLedgerIdempotencyKey: z.string(),
	requestFingerprint: z.string(),
	status: z.enum(["pending", "created"]),
	acceptedAtEpochMs: z.number(),
	// pending：这次受理预留、建卡时要用的任务 ID。created：实际建出的卡。
	taskId: z.string().nullable(),
	taskIncarnationCreatedAtEpochMs: z.number().nullable(),
});
type CreationRecord = z.infer<typeof creationRecordSchema>;
const creationJournalSchema = z.object({
	schemaVersion: z.literal(1),
	creations: z.array(creationRecordSchema),
});
type CreationJournal = z.infer<typeof creationJournalSchema>;

// 受理记录只为「重试时认得出原请求」服务：保留最近的若干条即可，更早的已完成记录可以丢弃。
// 未完成的（pending）不参与裁剪——丢了它，对应的重试就会再建一张卡。
const MAXIMUM_RETAINED_COMPLETED_CREATION_RECORDS = 2_000;

const journalStoresByWorkspaceId = new Map<string, PeerKanbanInstanceAccessJsonDocumentStore<CreationJournal>>();
function journalStoreFor(workspaceId: string): PeerKanbanInstanceAccessJsonDocumentStore<CreationJournal> {
	let store = journalStoresByWorkspaceId.get(workspaceId);
	if (!store) {
		store = createPeerKanbanInstanceAccessJsonDocumentStore({
			fileName: `peer-originated-backlog-task-creations/${workspaceId}.json`,
			schema: creationJournalSchema,
			createDefault: () => ({ schemaVersion: 1 as const, creations: [] }),
			fileMode: 0o600,
		});
		journalStoresByWorkspaceId.set(workspaceId, store);
	}
	return store;
}

function fingerprintOf(requested: PeerKanbanInstanceOriginatedBacklogTaskCreationRequest["requested"]): string {
	const stable = Object.fromEntries(
		Object.entries(requested)
			.filter(([, value]) => value !== undefined)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
	);
	return createHash("sha256").update(JSON.stringify(stable), "utf8").digest("hex");
}

async function listCardsOnBoard(workspaceId: string): Promise<RuntimeBoardCard[]> {
	return (await loadWorkspaceBoardById(workspaceId)).columns.flatMap((column) => column.cards);
}

function buildOwningInstanceLedgerIdempotencyKey(
	origin: PeerKanbanInstanceRequestOrigin,
	idempotencyKey: string,
): string {
	// 命名空间用 grantId（本实例签发、来访方无法自选），不用来访方握手时自报的实例 ID。
	return `peer:${origin.peerKanbanInstanceAccessGrantId}:${idempotencyKey.trim()}`;
}

function withReplacedRecord(current: CreationJournal, record: CreationRecord): CreationJournal {
	const others = current.creations.filter(
		(existing) => existing.owningInstanceLedgerIdempotencyKey !== record.owningInstanceLedgerIdempotencyKey,
	);
	const completed = others.filter((existing) => existing.status === "created");
	const overflow = completed.length - MAXIMUM_RETAINED_COMPLETED_CREATION_RECORDS;
	const dropped =
		overflow > 0
			? new Set(
					[...completed]
						.sort((left, right) => left.acceptedAtEpochMs - right.acceptedAtEpochMs)
						.slice(0, overflow)
						.map((existing) => existing.owningInstanceLedgerIdempotencyKey),
				)
			: null;
	return {
		schemaVersion: 1,
		creations: [
			...(dropped ? others.filter((existing) => !dropped.has(existing.owningInstanceLedgerIdempotencyKey)) : others),
			record,
		],
	};
}

// 只读：来访方按原幂等键查这次建卡的结果。read 档即可调用，所以建卡之后被降档或建卡请求本身失败时仍能对账。
export async function readPeerKanbanInstanceOriginatedBacklogTaskCreationStatus(
	scope: PeerKanbanInstanceWorkspaceScope,
	origin: PeerKanbanInstanceRequestOrigin,
	request: { idempotencyKey: string },
): Promise<PeerKanbanInstanceOriginatedBacklogTaskCreationStatusResponse> {
	const key = buildOwningInstanceLedgerIdempotencyKey(origin, request.idempotencyKey);
	const record = (await journalStoreFor(scope.workspaceId).read()).creations.find(
		(candidate) => candidate.owningInstanceLedgerIdempotencyKey === key,
	);
	if (!record || record.taskId === null) return { found: false };
	const card = (await listCardsOnBoard(scope.workspaceId)).find((candidate) => candidate.id === record.taskId) ?? null;
	// pending 记录只有在看板上确实有那张卡时才算「已建」。
	if (record.status === "pending" && !card) return { found: false };
	return {
		found: true,
		taskId: record.taskId,
		taskIncarnationCreatedAtEpochMs: record.taskIncarnationCreatedAtEpochMs ?? card?.createdAt ?? null,
		createdBacklogTaskCard: card,
	};
}

export async function createBacklogTaskCardForPeerKanbanInstance(
	deps: PeerKanbanInstanceOriginatedBacklogTaskCreationDependencies,
	scope: PeerKanbanInstanceWorkspaceScope,
	origin: PeerKanbanInstanceRequestOrigin,
	evidence: KanbanRequestOriginActorEvidence,
	request: PeerKanbanInstanceOriginatedBacklogTaskCreationRequest,
): Promise<PeerKanbanInstanceOriginatedBacklogTaskCreationResponse> {
	const requested = request.requested;
	if (requested.prompt.trim().length === 0) return { ok: false, error: "task prompt cannot be empty." };

	const owningInstanceLedgerIdempotencyKey = buildOwningInstanceLedgerIdempotencyKey(origin, request.idempotencyKey);
	const requestFingerprint = fingerprintOf(requested);
	const journal = journalStoreFor(scope.workspaceId);
	const alreadyCreated = (card: RuntimeBoardCard | null, taskId: string, createdAt: number | null) => ({
		ok: true as const,
		createdByEarlierRequestWithSameIdempotencyKey: true,
		createdBacklogTaskCard: card,
		taskId,
		...(createdAt === null ? {} : { taskIncarnationCreatedAtEpochMs: createdAt }),
	});

	// 整个受理过程在 journal 的文件锁内：并发的同键请求在这里排队，后到者看到的是先到者的结果。
	return await journal.mutate<PeerKanbanInstanceOriginatedBacklogTaskCreationResponse>(async (current) => {
		const existing = current.creations.find(
			(record) => record.owningInstanceLedgerIdempotencyKey === owningInstanceLedgerIdempotencyKey,
		);
		if (existing && existing.requestFingerprint !== requestFingerprint) {
			return {
				document: null,
				result: {
					ok: false,
					idempotencyConflict: true,
					error: "这个幂等键已经用于另一份内容不同的建卡请求；新的建卡请换一个键。",
				},
			};
		}
		if (existing?.status === "created" && existing.taskId !== null) {
			const card =
				(await listCardsOnBoard(scope.workspaceId)).find(
					(candidate) =>
						candidate.id === existing.taskId && candidate.createdAt === existing.taskIncarnationCreatedAtEpochMs,
				) ?? null;
			return {
				document: null,
				result: alreadyCreated(card, existing.taskId, existing.taskIncarnationCreatedAtEpochMs),
			};
		}
		if (existing?.status === "pending" && existing.taskId !== null) {
			// 上一次受理在建卡前后中断。预留的任务 ID 全机不复用：看板上有这个 ID 的卡，就是那一次建出来的。
			const reservedTaskId = existing.taskId;
			const createdByInterruptedAttempt = (await listCardsOnBoard(scope.workspaceId)).find(
				(candidate) => candidate.id === reservedTaskId,
			);
			if (createdByInterruptedAttempt) {
				return {
					document: withReplacedRecord(current, {
						...existing,
						status: "created",
						taskIncarnationCreatedAtEpochMs: createdByInterruptedAttempt.createdAt,
					}),
					result: alreadyCreated(
						createdByInterruptedAttempt,
						createdByInterruptedAttempt.id,
						createdByInterruptedAttempt.createdAt,
					),
				};
			}
		}

		// 走到这里才是一次真正的新建。「能否接收新任务」与访问权限是两个独立维度：
		// 关着时已有任务照常可读可操作，已受理过的建卡请求也照常对账，只是不收新卡。
		if (!(await readPeerKanbanInstanceAccessLocalSettings()).acceptsNewTasksFromPeerInstances) {
			return {
				document: null,
				result: {
					ok: false,
					owningInstanceDoesNotAcceptNewTasks: true,
					error: "这个实例当前不接收其他实例的新任务；已有任务不受影响。需要时在这个实例上开启接收新任务。",
				},
			};
		}

		const workspaceContext = await loadWorkspaceContext(scope.workspacePath, { autoCreateIfMissing: false });
		const [runtimeConfig, boardBeforeCreate] = await Promise.all([
			loadRuntimeConfig(scope.workspacePath),
			loadWorkspaceBoardById(scope.workspaceId),
		]);
		// 解析有效设置时的失败（例如所选 agent 不支持单次模型覆盖）是确定的拒绝，什么也没建：明确答复，
		// 而不是抛成内部错误——来访方会把内部错误当成「结果未确认」，多查一次、多发一次。
		const effectiveSettings = await resolveTaskCreateEffectiveSettings({
			workspaceRepoPath: scope.workspacePath,
			workspaceId: scope.workspaceId,
			isProjectRegisteredInKanban: true,
			wasProjectPathExplicitlyRequested: true,
			repositoryGitInfo: workspaceContext.git,
			existingBoardColumns: boardBeforeCreate.columns,
			runtimeConfig,
			requested: {
				modelId: requested.modelId,
				title: requested.title,
				prompt: requested.prompt,
				baseRef: requested.baseRef,
				startInPlanMode: requested.startInPlanMode,
				taskAgentPermissionMode: requested.taskAgentPermissionMode,
				autoReviewEnabled: requested.autoReviewEnabled,
				autoReviewMode: requested.autoReviewMode,
				agentId: requested.agentId,
				worktreeMode: requested.worktreeMode,
			},
		}).catch((error: unknown) => ({
			resolutionFailureMessage: error instanceof Error ? error.message : String(error),
		}));
		if ("resolutionFailureMessage" in effectiveSettings) {
			return {
				document: null,
				result: { ok: false, error: `所属实例没有建卡：${effectiveSettings.resolutionFailureMessage}` },
			};
		}
		const resolvedBaseRef = effectiveSettings.resolvedSettings.baseRef.value;
		if (!resolvedBaseRef) {
			return {
				document: null,
				result: { ok: false, error: "Could not determine task base branch for this workspace." },
			};
		}

		// 先取好任务 ID、落 pending，再建卡。pending 在锁内单独写盘，不能等建卡成功后一起写——
		// 中断后的重试要靠盘上的这个 ID 认出已经建好的卡。
		const reservedTaskId =
			(await (
				deps.allocateTaskIdForNewBacklogTaskCard ??
				((workspaceId) =>
					allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable({
						requestingWorkspaceId: workspaceId,
					}))
			)(scope.workspaceId)) ??
			createUniqueTaskId(
				new Set(boardBeforeCreate.columns.flatMap((column) => column.cards.map((card) => card.id))),
				() => randomUUID(),
			);
		const pendingRecord: CreationRecord = {
			owningInstanceLedgerIdempotencyKey,
			requestFingerprint,
			status: "pending",
			acceptedAtEpochMs: existing?.acceptedAtEpochMs ?? Date.now(),
			taskId: reservedTaskId,
			taskIncarnationCreatedAtEpochMs: null,
		};
		await journal.writeWhileHoldingMutationLock(withReplacedRecord(current, pendingRecord));

		const effectiveAgentId = effectiveSettings.resolvedSettings.effectiveAgentId.value;
		const modelId = effectiveSettings.resolvedSettings.modelId.value;
		const created = (
			await deps.applyKanbanCliTaskBoardMutation(
				scope,
				{
					kanbanCliTaskBoardMutationKind: "create_backlog_task_card",
					backlogTaskCardFieldValuesResolvedByKanbanCli: {
						resolvedStartupSettings: effectiveSettings.resolvedSettings,
						title: requested.title,
						taskDescription: requested.taskDescription,
						backlogTaskStartReadinessConditionsText: requested.backlogTaskStartReadinessConditionsText,
						prompt: requested.prompt,
						startInPlanMode: effectiveSettings.resolvedSettings.startInPlanMode.value,
						ompAgentSessionTransportForNewTasks: runtimeConfig.ompAgentSessionTransportForNewTasks,
						workspaceDefaultAgentIdForNewTasks: runtimeConfig.selectedAgentId,
						taskAgentPermissionMode: effectiveSettings.resolvedSettings.requestedTaskAgentPermissionMode.value,
						terminalAgentModelOverrideSettings:
							modelId &&
							(effectiveAgentId === "claude" ||
								effectiveAgentId === "codex" ||
								effectiveAgentId === "cursor" ||
								effectiveAgentId === "kimi" ||
								effectiveAgentId === "omp")
								? { agentId: effectiveAgentId, modelId }
								: undefined,
						autoReviewEnabled: requested.autoReviewEnabled,
						autoReviewMode: requested.autoReviewMode,
						agentId: requested.agentId,
						baseRef: resolvedBaseRef,
						worktreeMode: requested.worktreeMode,
					},
				},
				evidence,
				{ taskIdAlreadyAllocatedFromGlobalTaskIdentityRegistry: reservedTaskId },
			)
		).createdBacklogTaskCard;

		return {
			document: withReplacedRecord(current, {
				...pendingRecord,
				status: "created",
				taskId: created.id,
				taskIncarnationCreatedAtEpochMs: created.createdAt,
			}),
			result: {
				ok: true,
				createdByEarlierRequestWithSameIdempotencyKey: false,
				createdBacklogTaskCard: created,
				taskId: created.id,
				taskIncarnationCreatedAtEpochMs: created.createdAt,
				resolvedSettings: effectiveSettings.resolvedSettings,
				resolvedSettingsFingerprint: effectiveSettings.resolvedSettingsFingerprint,
				warnings: effectiveSettings.warnings,
				needsAttention: effectiveSettings.needsAttention,
			},
		};
	});
}
