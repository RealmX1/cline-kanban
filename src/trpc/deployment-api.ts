// Post-Deploy Verification 的 tRPC handler 层（plan「tRPC / API 契约」+ 1d 移列分工）。
// 纯委托：读写 verification state 交给 src/deployment/post-deploy-verification-state.ts，
// 看板当前列 / agent 回复预览由 runtime-server 经 DI 注入。
// 硬约束（plan 1d）：confirmVerificationComplete **只更新 verification state，绝不移列** —— Web 侧移列由
// completePostDeployVerificationMoveToDone 负责、CLI 走 taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree；
// 本层不触碰 board.json。
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
	RuntimeConfirmVerificationCompleteRequest,
	RuntimeConfirmVerificationCompleteResponse,
	RuntimeGetPostDeployVerificationStateRequest,
	RuntimeGetPostDeployVerificationStateResponse,
	RuntimeListDeferredNaturalUsageObservationRecordsResponse,
	RuntimeListWorkspacesHavingPostDeployVerificationDeploymentGroupsResponse,
	RuntimePostDeployVerificationState,
	RuntimeRequestVerificationCompleteRequest,
	RuntimeRequestVerificationCompleteResponse,
	RuntimeResolveTaskPostDeployVerificationEntryNavigationTargetsRequest,
	RuntimeResolveTaskPostDeployVerificationEntryNavigationTargetsResponse,
	RuntimeRunPostDeployVerificationItemRequest,
	RuntimeRunPostDeployVerificationItemResponse,
	RuntimeUpdateVerificationChecklistRequest,
	RuntimeUpdateVerificationChecklistResponse,
} from "../core/api-contract";
import { parsePostDeployVerificationState } from "../core/api-validation";
import { isLocalInterWorkUnitRelationWorkUnitReference } from "../core/inter-work-unit-relation-ledger-event-contract";
import type { GetRelationNeighborhoodSummaryResponse } from "../core/work-unit-relation-read-api-contract";
import {
	backfillDeferredNaturalUsageObservationRecordsMissingForClosedPostDeployVerificationTasks,
	isChecklistOfPostDeployVerificationTaskFullyChecked,
} from "../deployment/post-deploy-verification-closure-application";
import { listPostDeployVerificationDeferredNaturalUsageObservationRecords } from "../deployment/post-deploy-verification-deferred-natural-usage-observation-records";
import { isPostDeployVerificationTaskClosed } from "../deployment/post-deploy-verification-deployment-group-task-assembly";
import { resolveTaskPostDeployVerificationEntryNavigationTargetsFromSnapshot } from "../deployment/post-deploy-verification-entry-navigation-targets";
import type {
	ComputeTaskDeploymentAttributionsForDeploymentGroup,
	ConsumePendingConfirmationFailureReason,
	ReconcileGroupBoardTask,
} from "../deployment/post-deploy-verification-state";
import {
	applyVerificationRunResult,
	computeRequiredAcknowledgementsForColumn,
	consumePendingConfirmationAndMarkVerified,
	findPostDeployVerificationTaskFollowingCarriedForwardChain,
	getActiveGroup,
	getLegacyGuidedVerificationStatePath,
	getPostDeployVerificationStatePath,
	markTaskVerified,
	reconcileGroup,
	reconcileKanbanCliCompletionsAuthorizedButLeftInFlightAcrossWorkspaceDeploymentGroups,
	setPendingConfirmation,
	setVerificationRunState,
	updateTaskChecklist,
	validateVerificationExecutionAttemptForDispatch,
} from "../deployment/post-deploy-verification-state";
import {
	postDeployVerificationDeploymentGroupContentVersion,
	summarizePostDeployVerificationWorkspace,
} from "../deployment/post-deploy-verification-workspace-overview";
import { summarizeWorkspacesHavingPostDeployVerificationDeploymentGroupsFromStateSnapshot } from "../deployment/post-deploy-verification-workspaces-having-deployment-groups-summarization";
import { computeTaskDeploymentAttributionsAgainstDeployment } from "../deployment/task-deployment-attribution-from-commit-integration-provenance";
import { waitWithinVerificationExecutionAbsoluteRpcDeadline } from "../deployment/verification-execution-absolute-rpc-deadline";
import { verificationExecutionDefinitionFingerprint } from "../deployment/verification-execution-definition-fingerprint";
import { reconcileVerificationExecutionAttempts } from "../deployment/verification-execution-recovery";
import {
	buildVerificationExecutionRecoveryRunSnapshot,
	runVerificationScript,
	toRunSnapshot,
} from "../deployment/verification-script-runner";
import { logDeploymentDiagnosticWarning } from "../diagnostics/deployment-diagnostics-logger";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "./app-router";

// pendingConfirmation token 有效期（plan Grilling #8：一次性 + 短期过期）。
const PENDING_CONFIRMATION_TTL_MS = 15 * 60 * 1000;
// 确认框展示的 agent 回复统一截断上限（plan Grilling #5）。
const AGENT_RESPONSE_PREVIEW_MAX_CHARS = 2000;

export interface CreateDeploymentApiDependencies {
	// 当前看板上该 workspace 的任务（taskId + 列）；供 reconcile、完成前列判定、confirm 的「已在 trash」校验。
	loadBoardTasksForWorkspace: (scope: RuntimeTrpcWorkspaceScope) => Promise<ReconcileGroupBoardTask[]>;
	// 任务最近一条 agent 回复预览（Cline=最后 assistant / 终端 agent=latestHookActivity.finalMessage），无则 null。
	loadTaskAgentResponsePreview: (scope: RuntimeTrpcWorkspaceScope, taskId: string) => Promise<string | null>;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isEnoentError(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
	);
}

// 只读快照：直接读盘 + schema 校验。ENOENT（尚无 state）与损坏都降级为空组 —— 损坏文件的隔离 + 重建由
// state 模块的写路径（mutate 骨架 / getActiveGroup）负责，查询侧不重复实现隔离逻辑。
async function readPostDeployVerificationStateSnapshot(
	throwOnReadFailure = false,
): Promise<RuntimePostDeployVerificationState> {
	try {
		let raw: string;
		try {
			raw = await readFile(getPostDeployVerificationStatePath(), "utf8");
		} catch (error) {
			if (!isEnoentError(error)) throw error;
			raw = await readFile(getLegacyGuidedVerificationStatePath(), "utf8");
		}
		return parsePostDeployVerificationState(JSON.parse(raw));
	} catch (error) {
		if (!isEnoentError(error)) {
			if (throwOnReadFailure) throw error;
			logDeploymentDiagnosticWarning(
				`[deployment-api] 读取 post-deploy-verification-state 失败，降级为空组：${errorMessage(error)}`,
			);
		}
		return { deploymentGroups: [] };
	}
}

// 对账补算部署归属：用该 workspace 的仓库（部署的 source checkout 与 workspace 仓库共享对象库）起 git。
function buildTaskDeploymentAttributionComputerForWorkspace(
	scope: RuntimeTrpcWorkspaceScope,
	nowIso: string,
): ComputeTaskDeploymentAttributionsForDeploymentGroup {
	return async ({ targetDeploymentGroup, retainedEarlierDeploymentGroupsInAscendingOrder, taskIds }) =>
		await computeTaskDeploymentAttributionsAgainstDeployment({
			workspaceId: scope.workspaceId,
			repositoryPath: scope.workspacePath,
			targetDeployment: targetDeploymentGroup,
			retainedEarlierDeploymentsInAscendingOrder: retainedEarlierDeploymentGroupsInAscendingOrder,
			taskIds,
			nowIso,
		});
}

function truncateAgentResponsePreview(text: string): string {
	return text.length > AGENT_RESPONSE_PREVIEW_MAX_CHARS ? `${text.slice(0, AGENT_RESPONSE_PREVIEW_MAX_CHARS)}…` : text;
}

function taskNotFoundMessage(deploymentId: string, taskId: string): string {
	return `任务未找到：deploymentId=${deploymentId} taskId=${taskId}`;
}

function describeConsumeFailure(reason: ConsumePendingConfirmationFailureReason | undefined): string {
	switch (reason) {
		case "task_not_found":
			return "任务未找到";
		case "no_pending_confirmation":
			return "无待确认 token（可能已过期被回收或已确认）";
		case "token_mismatch":
			return "确认 token 不匹配";
		case "expired":
			return "确认 token 已过期，请重新发起完成核对";
		default:
			return "确认失败";
	}
}

export function createDeploymentApi(deps: CreateDeploymentApiDependencies): RuntimeTrpcContext["deploymentApi"] {
	const api: RuntimeTrpcContext["deploymentApi"] = {
		getPostDeployVerificationWorkspaceOverview: async (scope) => {
			const state = await api.getPostDeployVerificationState(scope, {});
			return summarizePostDeployVerificationWorkspace(state.deploymentGroups, state.activeDeploymentId);
		},
		getPostDeployVerificationDeploymentGroup: async (scope, input) => {
			const snapshot = await readPostDeployVerificationStateSnapshot(true);
			const deploymentGroup = snapshot.deploymentGroups.find(
				(group) => group.workspaceId === scope.workspaceId && group.deploymentId === input.deploymentId,
			);
			if (!deploymentGroup) return { status: "not_found", deploymentId: input.deploymentId };
			const contentVersion = postDeployVerificationDeploymentGroupContentVersion(deploymentGroup);
			if (contentVersion === input.knownContentVersion)
				return { status: "unchanged", deploymentId: input.deploymentId, contentVersion };
			return { status: "changed", deploymentId: input.deploymentId, contentVersion, deploymentGroup };
		},
		resolveTaskPostDeployVerificationEntryNavigationTargets: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeResolveTaskPostDeployVerificationEntryNavigationTargetsRequest,
			readRelationNeighborhood: RuntimeTrpcContext["workUnitRelationReadApi"]["getRelationNeighborhoodSummary"],
		): Promise<RuntimeResolveTaskPostDeployVerificationEntryNavigationTargetsResponse> => {
			const snapshot = await readPostDeployVerificationStateSnapshot(true);
			let neighborhood: GetRelationNeighborhoodSummaryResponse | null = null;
			let originEntriesReadError: string | null = null;
			try {
				neighborhood = await readRelationNeighborhood({
					workUnit: {
						workUnitSelectorKind: "kanban_board_card_by_bare_task_id",
						bareTaskId: input.taskId,
						workspaceId: scope.workspaceId,
					},
				});
			} catch (error) {
				originEntriesReadError = `续接来源暂时无法读取：${errorMessage(error)}`;
			}
			return {
				targets: resolveTaskPostDeployVerificationEntryNavigationTargetsFromSnapshot({
					workspaceId: scope.workspaceId,
					taskId: input.taskId,
					deploymentGroups: snapshot.deploymentGroups,
					// 主体由本机选择器解析，总是本机工作单元；类型上收窄掉另一实例的端点。
					subjectWorkUnit:
						neighborhood && isLocalInterWorkUnitRelationWorkUnitReference(neighborhood.subjectWorkUnit.workUnit)
							? neighborhood.subjectWorkUnit.workUnit
							: null,
					assertedRelations: neighborhood?.assertedRelations ?? [],
				}),
				originEntriesReadError,
			};
		},
		getPostDeployVerificationState: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeGetPostDeployVerificationStateRequest,
		): Promise<RuntimeGetPostDeployVerificationStateResponse> => {
			const nowIso = new Date().toISOString();
			await reconcileVerificationExecutionAttempts(scope.workspaceId, {
				readCurrentTaskIncarnationCreatedAtEpochMs: async (workspaceId, taskId) => {
					if (workspaceId !== scope.workspaceId) return null;
					const task = (await deps.loadBoardTasksForWorkspace(scope)).find((entry) => entry.taskId === taskId);
					if (task && task.taskIncarnationCreatedAtEpochMs === undefined)
						throw new Error("当前任务实例 createdAt 暂不可读");
					return task?.taskIncarnationCreatedAtEpochMs ?? null;
				},
			});
			// active 组选取顺带触发 state 模块的损坏隔离 + 过期 token GC（读时经 mutate 骨架）。
			const activeGroup = await getActiveGroup(scope.workspaceId, nowIso);
			const boardTasks = await deps.loadBoardTasksForWorkspace(scope);
			if (activeGroup) {
				// 每次轮询对当前组做双向 reconcile：新进 validation 任务动态加入 + 悬挂任务标 droppedReason（plan 数据流）。
				await reconcileGroup({
					deploymentId: activeGroup.deploymentId,
					workspaceId: scope.workspaceId,
					currentBoardTasks: boardTasks,
					nowIso,
					computeTaskDeploymentAttributionsForDeploymentGroup: buildTaskDeploymentAttributionComputerForWorkspace(
						scope,
						nowIso,
					),
				});
			}
			// CLI 已授权、已移入 Done、却没来得及写 verifiedAt 的在途完成记录：跨该 workspace 全部组（含已被新部署折叠的组）补写，
			// 不论有无活跃组——所属组被折叠后 reconcileGroup 不再触达它（RVF-002）。
			await reconcileKanbanCliCompletionsAuthorizedButLeftInFlightAcrossWorkspaceDeploymentGroups({
				workspaceId: scope.workspaceId,
				currentBoardTasks: boardTasks,
				nowIso,
			});
			// getActiveGroup 已确保盘上为合法 JSON，可安全直读全量并按当前 workspaceId 过滤。
			const snapshot = await readPostDeployVerificationStateSnapshot();
			const workspaceGroups = snapshot.deploymentGroups.filter((group) => group.workspaceId === scope.workspaceId);
			// 带原因结案时锁外写待观察记录失败的，按结案快照补写（结案已引用记录 id，结案路径不会再重试）。不抛错。
			await backfillDeferredNaturalUsageObservationRecordsMissingForClosedPostDeployVerificationTasks(
				workspaceGroups,
				nowIso,
			);
			const activeDeploymentId = activeGroup?.deploymentId ?? null;
			const deploymentGroups = input.activeOnly
				? workspaceGroups.filter((group) => group.deploymentId === activeDeploymentId)
				: workspaceGroups;
			return { deploymentGroups, activeDeploymentId };
		},

		// ponytail: 不做逐 mutation 的 workspace 归属校验 —— deploymentId 是 uuid，客户端只能从 workspace 过滤后的
		// getPostDeployVerificationState 得知自己组的 id，本地单用户 dogfood 下跨 workspace 越权无实际意义。
		updateVerificationChecklist: async (
			_scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeUpdateVerificationChecklistRequest,
		): Promise<RuntimeUpdateVerificationChecklistResponse> => {
			// PostDeployVerificationTaskMutationResult 与响应契约同形，直接返回（router output schema 兜底校验）。
			return await updateTaskChecklist(input, new Date().toISOString());
		},

		// 运行一个自动脚本型验证项（plan Stage 3）：置 running（并发护栏）→ spawn 脚本 await 完成 → 写结果。
		// 选择「await 到完成」而非 WS 推送：本地 dogfood ≤timeout 可接受，断线由面板 30s 轮询兜底对账。
		runPostDeployVerificationItem: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeRunPostDeployVerificationItemRequest,
		): Promise<RuntimeRunPostDeployVerificationItemResponse> => {
			const requestReceivedAtEpochMs = Date.now();
			// workspace 归属校验（与 requestVerificationComplete/confirmVerificationComplete 同形）：run 会 spawn 执行
			// agent 编写的脚本，风险远高于勾选 checkbox，跨 workspace 的 deploymentId 一律在置 running 前拒绝、不触发脚本。
			// 尚未读到定义时，最多用清理预算完成只读查找；迟到查找不携带任何派发动作。
			const snapshot =
				await waitWithinVerificationExecutionAbsoluteRpcDeadline<RuntimePostDeployVerificationState | null>({
					deadlineAtEpochMs: requestReceivedAtEpochMs,
					operation: readPostDeployVerificationStateSnapshot(),
					recoverySnapshot: () => null,
				});
			if (!snapshot) return { ok: false, task: null, error: "验证定义读取尚未完成，未受理或派发脚本，可稍后重试" };
			const group = snapshot.deploymentGroups.find((entry) => entry.deploymentId === input.deploymentId);
			if (!group || group.workspaceId !== scope.workspaceId) {
				return { ok: false, task: null, error: `部署组未找到：deploymentId=${input.deploymentId}` };
			}
			const requestedItem = group.tasks
				.find((task) => task.taskId === input.taskId)
				?.checklist.find((item) => item.id === input.itemId);
			if (!requestedItem?.script) return { ok: false, task: null, error: "验证项缺少脚本" };
			const requestDeadlineAtEpochMs = requestReceivedAtEpochMs + requestedItem.script.timeoutMs;
			let requestRecoveryResponse: RuntimeRunPostDeployVerificationItemResponse = {
				ok: false,
				task: null,
				error: "脚本受理尚未完成；超过截止后不再派发，已有执行由恢复器补证",
			};
			return waitWithinVerificationExecutionAbsoluteRpcDeadline<RuntimeRunPostDeployVerificationItemResponse>({
				deadlineAtEpochMs: requestDeadlineAtEpochMs,
				recoverySnapshot: () => requestRecoveryResponse,
				operation: (async () => {
					const readCurrentTaskIncarnation = async () =>
						(await deps.loadBoardTasksForWorkspace(scope)).find((entry) => entry.taskId === input.taskId)
							?.taskIncarnationCreatedAtEpochMs;
					const taskIncarnationCreatedAtEpochMs = await readCurrentTaskIncarnation();
					if (taskIncarnationCreatedAtEpochMs === undefined)
						return { ok: false, task: null, error: "当前任务实例 createdAt 暂不可核验，未派发脚本" };
					const startedAtIso = new Date().toISOString();
					// 置 running 并取回目标项的 script（并发护栏在此判定：已 running 则拒绝）。
					const started = await setVerificationRunState(
						{
							deploymentId: input.deploymentId,
							taskId: input.taskId,
							itemId: input.itemId,
							startedAtIso,
							workspaceId: scope.workspaceId,
							taskIncarnationCreatedAtEpochMs,
							executionDeadlineAtEpochMs: requestDeadlineAtEpochMs,
							expectedVerificationDefinitionFingerprint:
								verificationExecutionDefinitionFingerprint(requestedItem),
						},
						startedAtIso,
					);
					if (!started.ok || started.task === null) {
						return { ok: false, task: started.task, error: started.error ?? "无法开始运行验证脚本" };
					}
					const item = started.task.checklist.find((entry) => entry.id === input.itemId);
					if (!item || item.script === null) {
						return { ok: false, task: started.task, error: `验证项缺少脚本：${input.itemId}` };
					}
					const attemptId = item.run?.verificationExecutionAttemptId;
					if (!attemptId) return { ok: false, task: started.task, error: "缺少持久执行 attempt，不能派发脚本" };

					const attempt = started.executionAttempt;
					if (!attempt) return { ok: false, task: started.task, error: "持久执行 attempt 受理材料不可用" };
					const script = item.script;
					const recoveryTask = structuredClone(started.task);
					const recoveryItem = recoveryTask.checklist.find((entry) => entry.id === input.itemId);
					if (recoveryItem) recoveryItem.run = buildVerificationExecutionRecoveryRunSnapshot(attempt);
					requestRecoveryResponse = { ok: true, task: recoveryTask };
					return waitWithinVerificationExecutionAbsoluteRpcDeadline<RuntimeRunPostDeployVerificationItemResponse>({
						deadlineAtEpochMs: attempt.deadlineAtEpochMs,
						recoverySnapshot: () => ({ ok: true, task: recoveryTask }),
						operation: (async () => {
							const outcome = await runVerificationScript({
								verificationId: item.id.startsWith("authored:") ? item.id.slice("authored:".length) : item.id,
								script,
								startedAtIso,
								finishedAtIsoProvider: () => new Date().toISOString(),
								executionAttempt: attempt,
								validateBeforeDispatch: async () =>
									validateVerificationExecutionAttemptForDispatch(
										attemptId,
										async () => (await readCurrentTaskIncarnation()) ?? null,
									),
							});
							const applied = await applyVerificationRunResult(
								{
									deploymentId: input.deploymentId,
									taskId: input.taskId,
									itemId: input.itemId,
									run: toRunSnapshot(outcome),
									readCurrentTaskIncarnationCreatedAtEpochMs: async () =>
										(await readCurrentTaskIncarnation()) ?? null,
								},
								new Date().toISOString(),
							);
							return { ok: applied.ok, task: applied.task, error: applied.error };
						})(),
					});
				})(),
			});
		},

		requestVerificationComplete: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeRequestVerificationCompleteRequest,
		): Promise<RuntimeRequestVerificationCompleteResponse> => {
			const nowIso = new Date().toISOString();
			const boardTasks = await deps.loadBoardTasksForWorkspace(scope);
			const currentColumn = boardTasks.find((task) => task.taskId === input.taskId)?.columnId ?? null;
			if (currentColumn === null) {
				return { needsConfirmation: false, error: `任务未在看板上：taskId=${input.taskId}（可能已删除）` };
			}

			const snapshot = await readPostDeployVerificationStateSnapshot();
			const group = snapshot.deploymentGroups.find((entry) => entry.deploymentId === input.deploymentId);
			if (!group || group.workspaceId !== scope.workspaceId) {
				return { needsConfirmation: false, error: `部署组未找到：deploymentId=${input.deploymentId}` };
			}
			// 面板手里的 deploymentId 可能是新部署建组之前的旧组：按延续链读任务的最新副本（token 也会写到那里，RVF-002）。
			const task = findPostDeployVerificationTaskFollowingCarriedForwardChain(
				snapshot,
				input.deploymentId,
				input.taskId,
			)?.task;
			if (!task) {
				return { needsConfirmation: false, error: taskNotFoundMessage(input.deploymentId, input.taskId) };
			}
			if (task.droppedReason !== null) {
				return { needsConfirmation: false, error: `任务已从本次部署核对中移除（${task.droppedReason}）` };
			}
			if (isPostDeployVerificationTaskClosed(task)) {
				return { needsConfirmation: false, error: "任务已结案，无需再次完成核对" };
			}
			// 2026-10-11 起不再要求全勾：未勾项的原因随移入 Done 的请求提交，由 taskCardAction 的门禁裁决（全部入口同一判据）。

			// 按「当前列」重算需确认项（非 columnIdAtMatch 快照）：match 后移列时以此刻实际所在列为准（plan 1d）。
			const requiredAcknowledgements = computeRequiredAcknowledgementsForColumn(currentColumn);
			if (requiredAcknowledgements === null) {
				return { needsConfirmation: false, error: `任务当前列 "${currentColumn}" 不支持完成核对` };
			}

			// 统一「移列先于标记」不变量（issue A）：所有合法来源列（validation/review/in_progress）都发放一次性 token 且
			// **绝不在此落 verifiedAt**；controller 移列成功后才经 confirm 消费 token 并标记完成，移列失败则不标记。
			// validation 仅是 requiredAcknowledgements 为空 → needsConfirmation=false（不弹确认框），但同样走 token+confirm 标记路径，
			// 因此 confirm 恒需有效 token，不给 review/in_progress 留 tokenless 绕过 ack 的后门。
			const needsConfirmation = requiredAcknowledgements.length > 0;
			const token = randomUUID();
			const expiresAtIso = new Date(Date.parse(nowIso) + PENDING_CONFIRMATION_TTL_MS).toISOString();
			const persisted = await setPendingConfirmation(
				input.deploymentId,
				input.taskId,
				{ token, expiresAtIso, requiredAcknowledgements, columnIdAtIssuance: currentColumn },
				nowIso,
			);
			if (!persisted.ok) {
				return { needsConfirmation: false, error: persisted.error ?? "发放确认 token 失败" };
			}
			// 仅确认框需要 agent 回复预览；validation 无弹窗则不取预览。
			const preview = needsConfirmation ? await deps.loadTaskAgentResponsePreview(scope, input.taskId) : null;
			return {
				needsConfirmation,
				confirmationToken: token,
				requiredAcknowledgements,
				...(preview !== null ? { agentResponsePreview: truncateAgentResponsePreview(preview) } : {}),
			};
		},

		confirmVerificationComplete: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeConfirmVerificationCompleteRequest,
		): Promise<RuntimeConfirmVerificationCompleteResponse> => {
			const nowIso = new Date().toISOString();
			const boardTasks = await deps.loadBoardTasksForWorkspace(scope);
			const currentColumn = boardTasks.find((task) => task.taskId === input.taskId)?.columnId ?? null;

			const snapshot = await readPostDeployVerificationStateSnapshot();
			const group = snapshot.deploymentGroups.find((entry) => entry.deploymentId === input.deploymentId);
			if (!group || group.workspaceId !== scope.workspaceId) {
				return { ok: false, task: null, error: `部署组未找到：deploymentId=${input.deploymentId}` };
			}
			// 发 token 之后可能建了新组：按延续链读任务的最新副本——门禁结案、搬过去的 token 都在那份上（RVF-002）。
			const task = findPostDeployVerificationTaskFollowingCarriedForwardChain(
				snapshot,
				input.deploymentId,
				input.taskId,
			)?.task;
			if (!task) {
				return { ok: false, task: null, error: taskNotFoundMessage(input.deploymentId, input.taskId) };
			}
			// Web 时序为「先移列后 confirm」：确认时任务应已在 Done（trash）列（plan 1d / Grilling #8）。
			if (currentColumn !== "trash") {
				return {
					ok: false,
					task,
					error: `确认要求任务已移入 Done（trash），当前列：${currentColumn ?? "未在看板"}`,
				};
			}
			// 幂等恢复（issue B）：任务已在 trash 且此前已结案 —— confirm 成功但响应丢失 / 用户重复提交 → 直接返回成功，
			// 不再要求 token（避免「移列成功、标记成功但客户端未收到响应」时 requestVerificationComplete 对 trash 列拒发新 token 造成死角）。
			// 2026-10-11 起移入 Done 时 taskCardAction 门禁已在服务端结案（通过或带原因），之后的 confirm 都走这里。
			if (isPostDeployVerificationTaskClosed(task)) {
				return { ok: true, task };
			}
			if (!isChecklistOfPostDeployVerificationTaskFullyChecked(task)) {
				return { ok: false, task, error: "checklist 未全部勾选（带原因结案请随移入 Done 的请求提交原因）" };
			}
			const pending = task.pendingConfirmation;
			if (!pending) {
				return { ok: false, task, error: "无待确认 token（可能已过期被回收或已确认）" };
			}
			// acks 必须覆盖发放时记录的 requiredAcknowledgements（UI 顺序对话框逐项收集）。
			const missingAcks = pending.requiredAcknowledgements.filter((ack) => !input.acks.includes(ack));
			if (missingAcks.length > 0) {
				return {
					ok: false,
					task,
					error: `缺少确认项：${missingAcks.join(", ")}`,
					requiredAcknowledgements: pending.requiredAcknowledgements,
				};
			}
			// 原子「消费 token + 标记完成」（issue B）：token 校验/过期判定与置 verifiedAt/boardMovedToDoneAt 在单次写盘内完成，
			// 消除「token 已消费但随后 markTaskVerified 失败」的不可恢复中间态。仅更新 verification state，绝不移列。
			const marked = await consumePendingConfirmationAndMarkVerified(
				input.deploymentId,
				input.taskId,
				input.token,
				nowIso,
				{
					postDeployVerificationCompletionPath: "web_ui_post_deploy_verification_panel_atomic_confirmation",
					confirmationTokenHandshakeSkippedByKanbanCliBreakGlassForceFlag: false,
					confirmedAcknowledgements: [...pending.requiredAcknowledgements],
				},
			);
			if (!marked.ok) {
				return { ok: false, task: marked.task, error: describeConsumeFailure(marked.failureReason) };
			}
			return { ok: true, task: marked.task };
		},
		// CLI 已在自己进程里核对（token / force / validation 直通）并经 runtime procedure 移入 Done；这里只写 verifiedAt，
		// 让「PDV 通过」由 runtime 记账。归属校验与 confirmVerificationComplete 同形：跨 workspace 的 deploymentId 一律拒绝。
		markPostDeployVerificationTaskVerifiedAfterKanbanCliMovedItToDone: async (scope, input) => {
			const snapshot = await readPostDeployVerificationStateSnapshot();
			const group = snapshot.deploymentGroups.find((entry) => entry.deploymentId === input.deploymentId);
			if (!group || group.workspaceId !== scope.workspaceId) {
				return { ok: false, task: null, error: `部署组未找到：deploymentId=${input.deploymentId}` };
			}
			const marked = await markTaskVerified(
				input.deploymentId,
				input.taskId,
				new Date().toISOString(),
				{
					postDeployVerificationCompletionPath: "kanban_cli_post_deploy_verification_completion_verb",
					confirmationTokenHandshakeSkippedByKanbanCliBreakGlassForceFlag:
						input.confirmationTokenHandshakeSkippedByKanbanCliBreakGlassForceFlag ??
						input.forcedCompletionWithoutAllVerificationsPassed ??
						false,
					confirmedAcknowledgements: [...input.confirmedAcknowledgements],
				},
				input.uncheckedChecklistItemClosureReasons ?? [],
			);
			return { ok: marked.ok, task: marked.task, ...(marked.error ? { error: marked.error } : {}) };
		},

		listDeferredNaturalUsageObservationRecords: async (
			scope: RuntimeTrpcWorkspaceScope,
		): Promise<RuntimeListDeferredNaturalUsageObservationRecordsResponse> => ({
			deferredNaturalUsageObservationRecords: await listPostDeployVerificationDeferredNaturalUsageObservationRecords(
				{ workspaceId: scope.workspaceId },
				new Date().toISOString(),
			),
		}),

		// All projects 视图挑 PDV 面板绑定哪个 workspace 用：纯读快照，不 reconcile、不加锁（写路径是原子写，
		// 读到的总是某一版完整文件）；对账仍由面板绑定后那个 workspace 的 getPostDeployVerificationState 轮询负责。
		listWorkspacesHavingPostDeployVerificationDeploymentGroups:
			async (): Promise<RuntimeListWorkspacesHavingPostDeployVerificationDeploymentGroupsResponse> => ({
				workspacesHavingPostDeployVerificationDeploymentGroups:
					summarizeWorkspacesHavingPostDeployVerificationDeploymentGroupsFromStateSnapshot(
						await readPostDeployVerificationStateSnapshot(),
					),
			}),
	};
	return api;
}
