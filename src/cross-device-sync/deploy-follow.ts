// 跟进 deploy-ready：比较私有协调仓上的 deploy-ready 与本机当前部署的提交，需要时创建并启动「跟进部署」agent 任务。
//
// 自动部署默认关闭。只有仓库 git config 里 `kanban.crossDeviceSync.autoDeploy=true`，且登记了用户授权原话
// （`autoDeployAuthorizationQuote`）时，才会派发跟进任务；同一个 deploy-ready 提交只派发一次（记在
// `kanban.crossDeviceSync.lastDeployFollowDispatchedFor`）。真正的部署、健康监控与回滚由该 agent 任务按
// cline-kanban-local-deploy skill 执行——这里只负责「发现有新的可部署版本，交给 agent 先分析再部署」。

import { runGit } from "../workspace/git-utils";
import { CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION, readCrossDeviceSyncConfig } from "./config";
import { readTrackedDeployReady } from "./coordination";
import { type DeployImpactCategory, planDeployBatch } from "./deploy-impact";
import { classifyCommitRelation } from "./git-refs";

const LAST_DISPATCHED_CONFIG_KEY = `${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.lastDeployFollowDispatchedFor`;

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
	| "update_available";

export interface DeployFollowEvaluation {
	baseRef: string;
	deployReadyOid: string | null;
	deployedOid: string | null;
	state: DeployFollowState;
	plan: DeployPlanSummary | null;
	planError: string | null;
	dispatch:
		| { outcome: "disabled"; reason: string }
		| { outcome: "already_dispatched" }
		| { outcome: "dispatched"; taskId: string }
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
}

export type DeployFollowTaskDispatcher = (
	request: DeployFollowTaskRequest,
) => Promise<{ ok: true; taskId: string } | { ok: false; detail: string }>;

export function buildDeployFollowTaskPrompt(request: DeployFollowTaskRequest): string {
	const { plan } = request;
	return [
		"## 目标",
		`把本机运行实例从当前部署 ${request.deployedOid} 跟进到私有协调仓的 deploy-ready ${request.deployReadyOid}（base：${request.baseRef}），先分析、再部署、部署后持续监控。`,
		"",
		"## 执行",
		`1. 读部署计划：\`kanban cross-device-sync deploy-plan --repo ${request.repoPath} --base-ref ${request.baseRef}\`。逐个落地核对有效类别、声明与分类器的分歧、other 说明。`,
		"2. 选目标：",
		"   - 计划不需要复核时，部署到 deploy-ready；",
		"   - 需要复核且分界点已判绿时，可先部署到分界点（autoDeployableTargetOid），阻塞部分单独处理；",
		"   - 阻塞类别的处理：dependencies 走带依赖安装的完整部署；session-continuity 等没有活会话的窗口，否则询问用户；state-migration 部署前先做状态快照，回滚点视为不可直接回退；peer-protocol 先确认其他设备的版本兼容；other 按说明逐项判断。无法安全处理时停下，向用户汇报并等待。",
		"3. 部署：按 cline-kanban-local-deploy skill 发起标准执行，候选取上一步选定的提交。",
		`   - 授权原话（用户经 \`kanban cross-device-sync setup --auto-deploy true\` 登记，来源是该仓库 git config 的 ${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.autoDeployAuthorizationQuote）：「${request.authorizationQuote}」。`,
		"   - 该授权只覆盖跟进 deploy-ready 的本地部署；任务级 Stop 与其他禁止限制仍然优先。",
		"4. 监控：",
		"   - 用 `kanban deployment analyze` 跟踪本次执行，确认新版本可达、活会话在部署后仍被接回；",
		`   - 出现不可接受的退化时，按同一 skill 重新部署上一个提交 ${request.deployedOid} 回滚，并汇报原因。`,
		"5. 收尾：",
		"   - 分类器与声明有分歧时，用 `kanban cross-device-sync declare-impact` 追加更正；",
		"   - 汇报部署区间、实际类别处理与监控结论。",
		"",
		"## 计划摘要（派发时）",
		`- 落地数：${plan.stepCount}；有效类别：${plan.effectiveCategories.join(", ") || "none"}`,
		`- 需要复核：${plan.requiresAgentReview ? "是" : "否"}；可直接部署到：${plan.autoDeployableTargetOid ?? "（无）"}；分界点已判绿：${plan.splitBoundaryGreen === null ? "不适用" : plan.splitBoundaryGreen ? "是" : "否"}`,
		`- 声明与分类器有分歧的落地数：${plan.discrepancyStepCount}`,
	].join("\n");
}

async function readLastDispatchedFor(repoPath: string): Promise<string | null> {
	const read = await runGit(repoPath, ["config", "--local", "--get", LAST_DISPATCHED_CONFIG_KEY]);
	return read.ok && read.stdout ? read.stdout : null;
}

/**
 * 评估是否需要跟进部署；配置开启且有新版本时调用 dispatcher 派发跟进任务。只读本机协调 ref 副本，不联网
 * （调用前应已由定时拉取同步过协调状态）。
 */
export async function evaluateDeployFollow(input: {
	repoPath: string;
	baseRef: string;
	readDeployedOid: () => Promise<string | null>;
	dispatchFollowTask?: DeployFollowTaskDispatcher;
}): Promise<DeployFollowEvaluation> {
	const config = await readCrossDeviceSyncConfig(input.repoPath);
	const evaluation: DeployFollowEvaluation = {
		baseRef: input.baseRef,
		deployReadyOid: await readTrackedDeployReady(input.repoPath, input.baseRef),
		deployedOid: await input.readDeployedOid().catch(() => null),
		state: "no_deploy_ready",
		plan: null,
		planError: null,
		dispatch: null,
	};
	if (!evaluation.deployReadyOid) return evaluation;
	if (!evaluation.deployedOid) {
		evaluation.state = "no_current_deployment";
		return evaluation;
	}
	const relation = await classifyCommitRelation(input.repoPath, evaluation.deployReadyOid, evaluation.deployedOid);
	if (relation === "equal" || relation === "behind") {
		evaluation.state = "up_to_date";
		return evaluation;
	}
	if (relation === "diverged") {
		evaluation.state = "deploy_ready_not_descendant";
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
	if (!config.autoDeploy) {
		evaluation.dispatch = { outcome: "disabled", reason: "未开启 kanban.crossDeviceSync.autoDeploy" };
		return evaluation;
	}
	if (!config.autoDeployAuthorizationQuote) {
		evaluation.dispatch = { outcome: "disabled", reason: "开启了 autoDeploy 但没有登记用户授权原话" };
		return evaluation;
	}
	if (!input.dispatchFollowTask) {
		evaluation.dispatch = { outcome: "disabled", reason: "本进程没有跟进任务派发器" };
		return evaluation;
	}
	if ((await readLastDispatchedFor(input.repoPath)) === evaluation.deployReadyOid) {
		evaluation.dispatch = { outcome: "already_dispatched" };
		return evaluation;
	}
	const dispatched = await input
		.dispatchFollowTask({
			repoPath: input.repoPath,
			baseRef: input.baseRef,
			deployReadyOid: evaluation.deployReadyOid,
			deployedOid: evaluation.deployedOid,
			plan: evaluation.plan,
			authorizationQuote: config.autoDeployAuthorizationQuote,
		})
		.catch((error: unknown) => ({
			ok: false as const,
			detail: error instanceof Error ? error.message : String(error),
		}));
	if (!dispatched.ok) {
		evaluation.dispatch = { outcome: "failed", detail: dispatched.detail };
		return evaluation;
	}
	await runGit(input.repoPath, ["config", "--local", LAST_DISPATCHED_CONFIG_KEY, evaluation.deployReadyOid]);
	evaluation.dispatch = { outcome: "dispatched", taskId: dispatched.taskId };
	return evaluation;
}
