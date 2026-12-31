import { randomUUID } from "node:crypto";
import { CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION, readCrossDeviceSyncConfig } from "./config";
import { checkDeploymentAuthorization } from "./configuration-requirements";
import { isCommitInPublicBase, readTrackedDeployReady } from "./coordination";
import { readFollowHistory, reconcileFollowHistory } from "./deploy-follow-history";
import { updateDeployFollowState } from "./deploy-follow-state";
import { type DeployImpactCategory, planDeployBatch } from "./deploy-impact";
import { classifyCommitRelation } from "./git-refs";
import { digest } from "./public-first";
import { trainDeploymentBlocker } from "./train-lease";

export interface DeployPlanSummary {
	stepCount: number;
	effectiveCategories: DeployImpactCategory[];
	requiresAgentReview: boolean;
	autoDeployableTargetOid: string | null;
	splitBoundaryGreen: boolean | null;
	discrepancyStepCount: number;
}

export type DeployFollowState =
	| "no_deploy_ready"
	| "no_current_deployment"
	| "up_to_date"
	| "deploy_ready_not_descendant"
	| "deploy_ready_not_in_public_base"
	| "update_available";

export interface DeployFollowEvaluation {
	baseRef: string;
	deployReadyOid: string | null;
	deployedOid: string | null;
	state: DeployFollowState;
	plan: DeployPlanSummary | null;
	planError: string | null;
	/** 已确认的缺证落地。空数组表示没有该阻塞，未观测到时不据此消警。 */
	missingPeerEvidence?: string[];
	dispatch:
		| { outcome: "disabled"; reason: string }
		| { outcome: "already_dispatched" }
		| { outcome: "dispatched"; taskId: string; started: boolean }
		| { outcome: "failed"; detail: string }
		| null;
}

export interface DeployFollowTaskRequest {
	repoPath: string;
	baseRef: string;
	deployReadyOid: string;
	deployedOid: string;
	plan: DeployPlanSummary;
	authorizationQuote: string;
	requestId?: string;
	onCreated?: (taskId: string) => Promise<void>;
}

export type DeployFollowTaskDispatcher = (
	request: DeployFollowTaskRequest,
) => Promise<
	{ ok: true; taskId: string; started: boolean } | { ok: false; detail: string; definitelyNotCreated?: boolean }
>;

function shellQuote(value: string): string {
	return `'${value.replace(/'/gu, "'\\''")}'`;
}

export function buildDeployFollowTaskPrompt(request: DeployFollowTaskRequest): string {
	const { plan } = request;
	const repo = shellQuote(request.repoPath);
	return [
		"## 目标",
		`把本机运行实例从当前部署 ${request.deployedOid} 跟进到私有协调仓的 deploy-ready ${request.deployReadyOid}（base：${request.baseRef}），先分析、再部署、部署后持续监控。`,
		"",
		"## 执行",
		`1. 核对基线：确认本机当前部署仍是 ${request.deployedOid}（\`kanban deployment analyze\` 或部署记录）。已变化时停下，按新的当前部署重新评估，不沿用本任务的区间与回滚点。`,
		`2. 读部署计划（区间固定，不随 deploy-ready 再前进而漂移）：\`kanban cross-device-sync deploy-plan --repo ${repo} --base-ref ${request.baseRef} --from ${request.deployedOid} --to ${request.deployReadyOid}\`。逐个落地核对有效类别、声明与分类器的分歧、other 说明。`,
		"3. 仅部署原目标，禁止改用分界点或新目标。dependencies 检查依赖，session-continuity 核对会话，state-migration 保存快照。peer-protocol 的可选能力按兼容证据和握手探测降级，ws-b 等长期离线设备无需在线确认。破坏性变更缺少旧端隔离证明时暂停。",
		"4. 按 cline-kanban-local-deploy skill 使用 full_before_publication。authorization.sourceReference 固定为 kanban.crossDeviceSync.autoDeployAuthorizationQuote。",
		`   - 授权原话（用户经 \`kanban cross-device-sync setup --auto-deploy true\` 登记，来源是该仓库 git config 的 ${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.autoDeployAuthorizationQuote）：「${request.authorizationQuote}」。`,
		"   - 该授权只覆盖本次跟进区间内的本地部署与必要的回滚；任务级 Stop 与其他禁止限制仍然优先。",
		"   - 核准授权原话、前驱和目标后，已有授权内且对其他工作影响小的阻塞由你自行解决。先查原执行与已有证据，可自行补齐隔离候选依赖、复核兼容性、等待在途检查、按执行预算恢复原请求，解决后继续部署。不要重复索取同一授权。",
		"   - 仅在需要其他任务协调、扩大授权、中断会话或显著影响其他工作时，带具体阻塞和已尝试措施联系相应任务负责人或用户。禁止越过 Stop、质量失败及证据门禁。",
		"5. 监控与回滚：",
		"   - 用 `kanban deployment analyze` 跟踪本次执行，确认新版本可达、活会话在部署后仍被接回；",
		"   - 出现不可接受的退化时，优先用 local deploy 的版本化回退恢复上一份已发布的构建产物（见 src/deployment/local-redeployment-versioned-rollback.ts 与部署合同），不要重新构建旧提交；",
		"   - 本次区间含 state-migration 时，不得直接切回旧版本：先恢复部署前的状态快照，或停下询问用户；",
		"   - 回滚后汇报原因与当前实际版本。",
		"6. 收尾：",
		"   - 分类器与声明有分歧时，先复用相同分类和兼容证据，仅有新事实时用 `kanban cross-device-sync declare-impact` 追加更正；",
		"   - 汇报部署区间、实际类别处理与监控结论。",
		"   - 部署成功后，按命令参考的收卡条件逐张结案本机同一项目中目标已上线的旧自动部署卡，写明上线和结案依据。",
		"   - 未能部署时，写明阻塞原因、后续自动部署会暂停，以及需要用户回答的具体问题。",
		"",
		"## 计划摘要（派发时）",
		`- 落地数：${plan.stepCount}；有效类别：${plan.effectiveCategories.join(", ") || "none"}`,
		`- 需要复核：${plan.requiresAgentReview ? "是" : "否"}；可直接部署到：${plan.autoDeployableTargetOid ?? "（无）"}；分界点已判绿：${plan.splitBoundaryGreen === null ? "不适用" : plan.splitBoundaryGreen ? "是" : "否"}`,
		`- 声明与分类器有分歧的落地数：${plan.discrepancyStepCount}`,
		...(request.requestId ? [`自动跟进请求 ${request.requestId}`] : []),
	].join("\n");
}

export async function evaluateDeployFollow(input: {
	repoPath: string;
	baseRef: string;
	readDeployedOid: () => Promise<string | null>;
	dispatchFollowTask?: DeployFollowTaskDispatcher;
	workspaces?: readonly { workspaceId: string; repoPath: string }[];
	/** 部署影响声明与判绿证明 notes 本轮是否已与协调远端同步成功；未同步时只评估不派发（fail-closed）。 */
	notesSynced: boolean;
}): Promise<DeployFollowEvaluation> {
	const config = await readCrossDeviceSyncConfig(input.repoPath, { requireReadable: true });
	const evaluation: DeployFollowEvaluation = {
		baseRef: input.baseRef,
		deployReadyOid: await readTrackedDeployReady(input.repoPath, input.baseRef),
		deployedOid: await input.readDeployedOid().catch(() => null),
		state: "no_deploy_ready",
		plan: null,
		planError: null,
		dispatch: null,
	};
	const missing = new Map<string, string>();
	if (!config.autoDeploy) evaluation.missingPeerEvidence = [];
	if (!input.dispatchFollowTask || !config.autoDeploy) return await evaluate();

	return updateDeployFollowState(input.repoPath, async (state, save) => {
		const now = Date.now();
		const history = input.workspaces ? await readFollowHistory(input.workspaces) : [];
		const blocked = reconcileFollowHistory(state, history, evaluation.deployedOid, now, !!input.workspaces?.length);
		state.cooldownUntil =
			state.lastStartedAt && config.autoDeployIntervalMinutes
				? state.lastStartedAt + config.autoDeployIntervalMinutes * 60000
				: null;
		const result = await evaluate();
		if (result.plan && !result.dispatch && !missing.size) result.missingPeerEvidence = [];

		state.pendingOid =
			result.state === "update_available" &&
			(state.lastRequest?.target !== result.deployReadyOid || state.lastRequest?.outcome === "create_failed")
				? result.deployReadyOid
				: null;
		state.blockedReason =
			result.dispatch?.outcome === "disabled"
				? result.dispatch.reason
				: result.dispatch?.outcome === "failed"
					? result.dispatch.detail
					: result.planError;
		if (
			result.state !== "update_available" ||
			result.dispatch ||
			!result.deployReadyOid ||
			!result.deployedOid ||
			!result.plan
		)
			return result;
		const disable = (reason: string) => {
			state.blockedReason = reason;
			result.dispatch = { outcome: "disabled", reason };
			return result;
		};
		if (
			state.lastRequest?.target === result.deployReadyOid &&
			(state.lastRequest.taskId || state.lastRequest.outcome === "missing" || state.lastRequest.outcome === "legacy")
		) {
			result.dispatch = { outcome: "already_dispatched" };
			state.blockedReason = blocked;
			return result;
		}
		if (blocked) return disable(blocked);
		if (!config.autoDeployIntervalMinutes) return disable("自动部署间隔无效");
		if (state.cooldownUntil && state.cooldownUntil > now) return disable("自动部署冷却中");
		const blocker = await trainDeploymentBlocker(input.repoPath, input.baseRef, result.deployReadyOid);
		if (blocker) return disable(blocker);
		if (
			(await input.readDeployedOid()) !== result.deployedOid ||
			(await readTrackedDeployReady(input.repoPath, input.baseRef)) !== result.deployReadyOid
		)
			return disable("部署前驱或候选已变化");
		const dispatch = input.dispatchFollowTask;
		const quote = config.autoDeployAuthorizationQuote;
		if (
			!dispatch ||
			!quote ||
			(await readCrossDeviceSyncConfig(input.repoPath)).autoDeployAuthorizationQuote !== quote ||
			(await checkDeploymentAuthorization(input.repoPath, true)).status !== "verified"
		)
			return disable("派发授权已变化");
		if (missing.size) {
			result.missingPeerEvidence = [...missing.keys()];
			return disable([...missing.values()].join("；"));
		}
		const requestId = randomUUID();
		state.lastRequest = {
			requestId,
			taskId: null,
			workspaceId: input.workspaces?.find((workspace) => workspace.repoPath === input.repoPath)?.workspaceId ?? null,
			target: result.deployReadyOid,
			predecessor: result.deployedOid,
			requestedAt: now,
			startedAt: null,
			outcome: "creating",
			authorizationDigest: digest(quote),
		};
		state.pendingOid = null;
		const request = state.lastRequest;
		await save();
		const dispatched = await dispatch({
			requestId,
			repoPath: input.repoPath,
			baseRef: input.baseRef,
			deployReadyOid: result.deployReadyOid,
			deployedOid: result.deployedOid,
			plan: result.plan,
			authorizationQuote: quote,
			onCreated: async (taskId) => {
				request.taskId = taskId;
				request.outcome = "created";
				await save();
				if (input.workspaces) {
					const observed = (await readFollowHistory(input.workspaces)).find(
						(card) => card.requestId === requestId,
					);
					if (
						!observed ||
						observed.taskId !== taskId ||
						observed.workspaceId !== request.workspaceId ||
						observed.paused ||
						observed.closed ||
						observed.startedAt
					)
						throw new Error("跟进任务已暂停、归属变化或无法确认启动资格");
				}
				if (
					(await checkDeploymentAuthorization(input.repoPath, true)).status !== "verified" ||
					(await readCrossDeviceSyncConfig(input.repoPath)).autoDeployAuthorizationQuote !== quote
				)
					throw new Error("启动前自动部署授权已变化");
			},
		}).catch((error: unknown) => ({
			ok: false as const,
			definitelyNotCreated: false,
			detail: error instanceof Error ? error.message : String(error),
		}));
		if (!dispatched.ok) {
			request.outcome = request.taskId
				? "start_failed"
				: dispatched.definitelyNotCreated
					? "create_failed"
					: "create_uncertain";
			if (request.outcome === "create_failed") state.pendingOid = request.target;
			state.blockedReason = dispatched.detail;
			result.dispatch = { outcome: "failed", detail: dispatched.detail };
			return result;
		}
		request.taskId = dispatched.taskId;
		request.outcome = dispatched.started ? "started" : "start_failed";
		if (dispatched.started) {
			state.lastStartedAt = request.startedAt = Date.now();
			state.cooldownUntil = request.startedAt + config.autoDeployIntervalMinutes * 60000;
		} else state.blockedReason = "跟进卡已创建但未确认启动";
		result.dispatch = { outcome: "dispatched", taskId: dispatched.taskId, started: dispatched.started };
		return result;
	});
	async function evaluate(): Promise<DeployFollowEvaluation> {
		if (!evaluation.deployReadyOid) return evaluation;
		if (!evaluation.deployedOid) {
			evaluation.state = "no_current_deployment";
			return evaluation;
		}
		const relation = await classifyCommitRelation(input.repoPath, evaluation.deployReadyOid, evaluation.deployedOid);
		if (relation === "equal" || relation === "behind") {
			evaluation.state = "up_to_date";
			evaluation.missingPeerEvidence = [];
			return evaluation;
		}
		if (relation === "diverged") {
			evaluation.state = "deploy_ready_not_descendant";
			return evaluation;
		}
		if (!(await isCommitInPublicBase(input.repoPath, input.baseRef, evaluation.deployReadyOid))) {
			evaluation.state = "deploy_ready_not_in_public_base";
			return evaluation;
		}
		evaluation.state = "update_available";
		try {
			const plan = await planDeployBatch({
				repoPath: input.repoPath,
				fromOid: evaluation.deployedOid,
				toOid: evaluation.deployReadyOid,
				requiredPlatformKeys: config.deployReadyPlatforms,
			});
			for (const step of plan.steps) {
				if (step.peerCompatibilityBlocker) missing.set(step.commitOid, step.peerCompatibilityBlocker);
			}
			evaluation.plan = {
				stepCount: plan.steps.length,
				effectiveCategories: plan.effectiveCategories,
				requiresAgentReview: plan.requiresAgentReview,
				autoDeployableTargetOid: plan.autoDeployableTargetOid,
				splitBoundaryGreen: plan.splitBoundaryGreen,
				discrepancyStepCount: plan.steps.filter(
					(step) => step.classifierOnlyCategories.length > 0 || step.declarationOnlyCategories.length > 0,
				).length,
			};
		} catch (error) {
			evaluation.planError = error instanceof Error ? error.message : String(error);
			return evaluation;
		}
		if (!input.notesSynced) {
			evaluation.dispatch = { outcome: "disabled", reason: "部署影响声明 notes 本轮未能同步，不派发" };
			return evaluation;
		}
		if (!config.autoDeploy) {
			evaluation.dispatch = { outcome: "disabled", reason: "未开启 kanban.crossDeviceSync.autoDeploy" };
			return evaluation;
		}
		if (!config.autoDeployAuthorizationQuote) {
			evaluation.dispatch = { outcome: "disabled", reason: "开启了 autoDeploy 但没有登记用户授权原话" };
			return evaluation;
		}
		if ((await checkDeploymentAuthorization(input.repoPath, true).catch(() => null))?.status !== "verified") {
			evaluation.dispatch = { outcome: "disabled", reason: "无法确认本机授权登记" };
			return evaluation;
		}
		if (!input.dispatchFollowTask) {
			evaluation.dispatch = { outcome: "disabled", reason: "本进程没有跟进任务派发器" };
			return evaluation;
		}
		return evaluation;
	}
}
