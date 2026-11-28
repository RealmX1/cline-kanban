import { createHash } from "node:crypto";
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
} from "../core/peer-kanban-instance-originated-backlog-task-creation-contract";
import type {
	KanbanRequestOriginActorEvidence,
	PeerKanbanInstanceRequestOrigin,
} from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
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
// - 建卡前先落一条 pending 记录。runtime 在「卡已落盘、记录还没改成 created」之间崩溃时，重试会在看板上
//   找到 pending 之后出现的、内容与请求一致的那张卡并认领它，而不是再建一张。

interface PeerKanbanInstanceWorkspaceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface PeerKanbanInstanceOriginatedBacklogTaskCreationDependencies {
	applyKanbanCliTaskBoardMutation: (
		scope: PeerKanbanInstanceWorkspaceScope,
		request: RuntimeKanbanCliTaskBoardMutationRequest,
		evidence: KanbanRequestOriginActorEvidence,
	) => Promise<RuntimeKanbanCliTaskBoardMutationResponse>;
}

const creationRecordSchema = z.object({
	owningInstanceLedgerIdempotencyKey: z.string(),
	requestFingerprint: z.string(),
	status: z.enum(["pending", "created"]),
	acceptedAtEpochMs: z.number(),
	taskId: z.string().nullable(),
	taskIncarnationCreatedAtEpochMs: z.number().nullable(),
});
type CreationRecord = z.infer<typeof creationRecordSchema>;
const creationJournalSchema = z.object({
	schemaVersion: z.literal(1),
	creations: z.array(creationRecordSchema),
});
type CreationJournal = z.infer<typeof creationJournalSchema>;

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

async function findCardOnBoard(
	workspaceId: string,
	predicate: (card: RuntimeBoardCard) => boolean,
): Promise<RuntimeBoardCard | null> {
	const board = await loadWorkspaceBoardById(workspaceId);
	return board.columns.flatMap((column) => column.cards).find(predicate) ?? null;
}

export async function createBacklogTaskCardForPeerKanbanInstance(
	deps: PeerKanbanInstanceOriginatedBacklogTaskCreationDependencies,
	scope: PeerKanbanInstanceWorkspaceScope,
	origin: PeerKanbanInstanceRequestOrigin,
	evidence: KanbanRequestOriginActorEvidence,
	request: PeerKanbanInstanceOriginatedBacklogTaskCreationRequest,
): Promise<PeerKanbanInstanceOriginatedBacklogTaskCreationResponse> {
	// 「能否接收新任务」与访问权限是两个独立维度：关着时已有任务照常可读可操作，只是不收新卡。
	if (!(await readPeerKanbanInstanceAccessLocalSettings()).acceptsNewTasksFromPeerInstances) {
		return {
			ok: false,
			owningInstanceDoesNotAcceptNewTasks: true,
			error: "这个实例当前不接收其他实例的新任务；已有任务不受影响。需要时在这个实例上开启接收新任务。",
		};
	}
	const requested = request.requested;
	if (requested.prompt.trim().length === 0) return { ok: false, error: "task prompt cannot be empty." };

	// 命名空间用 grantId（本实例签发、来访方无法自选），不用来访方握手时自报的实例 ID。
	const owningInstanceLedgerIdempotencyKey = `peer:${origin.peerKanbanInstanceAccessGrantId}:${request.idempotencyKey.trim()}`;
	const requestFingerprint = fingerprintOf(requested);
	const journal = journalStoreFor(scope.workspaceId);

	const replaceRecord = (current: CreationJournal, record: CreationRecord): CreationJournal => ({
		schemaVersion: 1,
		creations: [
			...current.creations.filter(
				(existing) => existing.owningInstanceLedgerIdempotencyKey !== owningInstanceLedgerIdempotencyKey,
			),
			record,
		],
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
			const card = await findCardOnBoard(
				scope.workspaceId,
				(candidate) =>
					candidate.id === existing.taskId && candidate.createdAt === existing.taskIncarnationCreatedAtEpochMs,
			);
			return {
				document: null,
				result: {
					ok: true,
					createdByEarlierRequestWithSameIdempotencyKey: true,
					createdBacklogTaskCard: card,
					taskId: existing.taskId,
					...(existing.taskIncarnationCreatedAtEpochMs === null
						? {}
						: { taskIncarnationCreatedAtEpochMs: existing.taskIncarnationCreatedAtEpochMs }),
				},
			};
		}
		if (existing?.status === "pending") {
			// 上一次受理在建卡前后中断。看板上若已有 pending 之后出现、内容一致的卡，就是那一次建出来的。
			const orphan = await findCardOnBoard(
				scope.workspaceId,
				(candidate) =>
					candidate.createdAt >= existing.acceptedAtEpochMs &&
					candidate.prompt === requested.prompt &&
					(requested.title === undefined || candidate.title === requested.title),
			);
			if (orphan) {
				return {
					document: replaceRecord(current, {
						...existing,
						status: "created",
						taskId: orphan.id,
						taskIncarnationCreatedAtEpochMs: orphan.createdAt,
					}),
					result: {
						ok: true,
						createdByEarlierRequestWithSameIdempotencyKey: true,
						createdBacklogTaskCard: orphan,
						taskId: orphan.id,
						taskIncarnationCreatedAtEpochMs: orphan.createdAt,
					},
				};
			}
		}

		const workspaceContext = await loadWorkspaceContext(scope.workspacePath, { autoCreateIfMissing: false });
		const [runtimeConfig, boardBeforeCreate] = await Promise.all([
			loadRuntimeConfig(scope.workspacePath),
			loadWorkspaceBoardById(scope.workspaceId),
		]);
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
		});
		const resolvedBaseRef = effectiveSettings.resolvedSettings.baseRef.value;
		if (!resolvedBaseRef) {
			return {
				document: null,
				result: { ok: false, error: "Could not determine task base branch for this workspace." },
			};
		}

		// 先落 pending，再建卡：见文件头关于崩溃后认领的说明。pending 记录在锁内单独写盘，不能等建卡成功后一起写。
		const acceptedAtEpochMs = existing?.acceptedAtEpochMs ?? Date.now();
		const pendingRecord: CreationRecord = {
			owningInstanceLedgerIdempotencyKey,
			requestFingerprint,
			status: "pending",
			acceptedAtEpochMs,
			taskId: null,
			taskIncarnationCreatedAtEpochMs: null,
		};
		await journal.writeWhileHoldingMutationLock(replaceRecord(current, pendingRecord));

		const effectiveAgentId = effectiveSettings.resolvedSettings.effectiveAgentId.value;
		const modelId = effectiveSettings.resolvedSettings.modelId.value;
		const created = (
			await deps.applyKanbanCliTaskBoardMutation(
				scope,
				{
					kanbanCliTaskBoardMutationKind: "create_backlog_task_card",
					backlogTaskCardFieldValuesResolvedByKanbanCli: {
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
			)
		).createdBacklogTaskCard;

		return {
			document: replaceRecord(current, {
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
