// `kanban cross-device-sync …`：跨设备 git 同步的查看、立即拉取与按仓库配置（见 src/cross-device-sync/）。
// 配置分诊仅通过已注册项目的 runtime procedure 操作看板。

import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Command } from "commander";
import {
	CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION,
	DEFAULT_DEPLOY_READY_PLATFORM,
	parseAutoDeployInterval,
	parseDeployReadyPlatforms,
	parseRequiredValidationEnvironments,
	readCrossDeviceSyncConfig,
} from "../cross-device-sync/config";
import { refreshConfiguration } from "../cross-device-sync/configuration-delivery";
import {
	configValues,
	isCoordinationPilot,
	policyKey,
	readConfigurationPolicy,
	verifyExpectedRepository,
} from "../cross-device-sync/configuration-policy";
import { configurationRequirements, inspectRequirements } from "../cross-device-sync/configuration-requirements";
import {
	configurationTarget,
	handleConfigurationGap,
	readConfigurationStatus,
} from "../cross-device-sync/configuration-status";
import {
	coordinationEndpoint,
	fetchAllCoordinationRefs,
	isCommitInPublicBase,
	listTrackedRedClaims,
	readTrackedDeployReady,
} from "../cross-device-sync/coordination";
import { readDeployFollowState } from "../cross-device-sync/deploy-follow-state";
import {
	classifyDeployImpact,
	DEPLOY_IMPACT_CATEGORIES,
	deployImpactCategorySchema,
	peerCompatibilitySchema,
	planDeployBatch,
	writeDeployImpactDeclaration,
} from "../cross-device-sync/deploy-impact";
import { resolveRepositoryGitIdentity } from "../cross-device-sync/git-refs";
import {
	DEPLOY_IMPACT_NOTES_REF,
	GREEN_ATTESTATION_NOTES_REF,
	syncNotesWithCoordinationRemote,
} from "../cross-device-sync/notes";
import {
	digest,
	enablePublicFirst,
	publicDestination,
	publicGitEnv,
	publicMainRef,
} from "../cross-device-sync/public-first";
import {
	inspectLocalPublicationCandidate,
	inspectStagedPublication,
	PublicationCheckError,
} from "../cross-device-sync/publication-check";
import { inspectLocalBaseAgainstPublicRemote, refreshLocalBaseFromPublicRemote } from "../cross-device-sync/refresh";
import { syncTask } from "../cross-device-sync/task-sync";
import { readLocalInstanceIdentity } from "../cross-device-sync/train-integration";
import { readCurrentDeployedSourceCommitOfWorkspace } from "../deployment/task-commit-coverage-in-current-deployment";
import { FAILURE_CAPABILITIES } from "../mainline-test-train/handback-assessment";
import { assessHandback, prepareHandbackRecheck } from "../mainline-test-train/handback-validation";
import {
	assessTaskValidation,
	prepareTaskValidationRecheck,
	prepareUnreferencedPublicationCheck,
	TASK_VALIDATION_CAPABILITY,
	WORK_VALIDATION_CAPABILITY,
	workValidationEnabled,
} from "../mainline-test-train/task-validation-reuse";
import { listWorkspaceIndexEntries, loadWorkspaceContext } from "../state/workspace-state";
import { KANBAN_HOOK_WORKSPACE_ID_ENV } from "../terminal/hook-runtime-context";
import {
	type PublicationCandidate,
	resolvePublicationRefusalForTask,
} from "../user-intent-records/tool-call-gate-hook";
import {
	assertGitBackupTargetVisibilityAllowed,
	inspectGitBackupRemoteVisibility,
} from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { createRuntimeTrpcClient, resolveRuntimeWorkspace } from "./task";

async function runCrossDeviceSyncCommand(run: () => Promise<unknown>): Promise<void> {
	try {
		const result = await run();
		process.stdout.write(`${JSON.stringify({ ok: true, ...(result as object) }, null, 2)}\n`);
	} catch (error) {
		const payload: Record<string, unknown> = {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
		if (error instanceof PublicationCheckError) {
			payload.code = error.code;
			payload.diagnostics = error.diagnostics;
		}
		process.stdout.write(`${JSON.stringify(payload)}\n`);
		process.exitCode = 1;
	}
}

async function resolveTargetRepositoryPaths(options: { repo?: string; allProjects?: boolean }): Promise<string[]> {
	if (options.allProjects) {
		return (await listWorkspaceIndexEntries()).map((entry) => entry.repoPath);
	}
	return [resolve(options.repo ?? process.cwd())];
}

function collectRemote(value: string, previous: string[] = []): string[] {
	return [...previous, value];
}

function parseBooleanOption(raw: string | undefined, optionName: string): boolean | undefined {
	if (raw === undefined) return undefined;
	if (raw === "true") return true;
	if (raw === "false") return false;
	throw new Error(`${optionName} 只接受 true 或 false。`);
}

async function resolveSyncWorktree(repo?: string) {
	const cwd = resolve(repo ?? process.cwd());
	const root = await runGit(cwd, ["rev-parse", "--show-toplevel"], { env: publicGitEnv() });
	if (!root.ok || !root.stdout) throw new Error("无法定位任务工作树。");
	const path = await realpath(root.stdout);
	const identity = await resolveRepositoryGitIdentity(path);
	if (!identity || identity.isMainWorktree) throw new Error("sync-task 只允许在独立任务工作树中运行。");
	return path;
}

export function registerCrossDeviceSyncCommand(program: Command): void {
	const command = program
		.command("cross-device-sync")
		.description(
			"跨设备 Git 同步。Remote-first 以 origin/main 为主线，各设备只做快进拉取。协调数据存于私有伴生仓。配置见目标仓库的 kanban.crossDeviceSync.*。",
		);

	command
		.command("remote-first")
		.alias("public-first")
		.description(
			"核对 Remote-first 的唯一目标 origin/main。公开仓和私有仓均可使用。仅在旧写入者已停用并获准切换后启用，沿用本仓 publicFirst 键。",
		)
		.option("--repo <path>")
		.option("--enable-v1 <fingerprint>", "已核对的目标指纹")
		.option("--legacy-writers-stopped", "确认已停用旧技能并排空旧客户端和在途交回")
		.action(async (options: { repo?: string; enableV1?: string; legacyWritersStopped?: boolean }) =>
			runCrossDeviceSyncCommand(async () => {
				const path = resolve(options.repo ?? process.cwd());
				const current = await publicMainRef(path);
				const { fingerprint } = await publicDestination(path, current ?? undefined);
				if (options.enableV1 !== undefined) {
					if (!options.legacyWritersStopped) throw new Error("须先确认所有设备已停止旧写入。");
					await enablePublicFirst(path, options.enableV1);
				}
				return {
					fingerprint,
					protocol: "v1",
					publicRef: options.enableV1 === undefined ? current : await publicMainRef(path),
				};
			}),
		);
	command
		.command("handback-validation")
		.description("只读核对当前任务的验证范围或独立失败处置。不会执行验证或发布。")
		.option("--capabilities", "列出支持的范围复核能力")
		.option("--repo <path>")
		.option("--context <operationId/sha256>")
		.option("--failure-context <operationId/sha256>")
		.option("--locked", "本地落地锁内只复核已登记的决定")
		.action(
			async (options: {
				capabilities?: boolean;
				repo?: string;
				context?: string;
				failureContext?: string;
				locked?: boolean;
			}) =>
				runCrossDeviceSyncCommand(async () => {
					if (
						[options.capabilities, options.context, options.failureContext].filter((v) => v !== undefined)
							.length !== 1
					)
						throw new Error("请单独指定 --capabilities、--context 或 --failure-context");
					if (options.locked && !options.failureContext) throw new Error("--locked 仅适用于本地失败处置复核");
					if (options.capabilities)
						return {
							localFailureRecheck: true,
							capabilities: [
								TASK_VALIDATION_CAPABILITY,
								...(workValidationEnabled() ? [WORK_VALIDATION_CAPABILITY] : []),
								...FAILURE_CAPABILITIES,
							],
						};
					const path = await resolveSyncWorktree(options.repo);
					const { workspaceId, repoPath } = await resolveRuntimeWorkspace(undefined, path);
					const bound = await verifyBoundPublicationTaskEnvironment({ path, workspaceId, repoPath });
					if (!bound) throw new Error("验证资格复核必须绑定任务会话");
					if (options.failureContext)
						return assessHandback(path, bound.taskId, options.failureContext, options.locked);
					if (!options.context) throw new Error("复核上下文不能为空");
					const taskValidation = await assessTaskValidation(path, bound.taskId, options.context);
					return { taskValidation, assessmentSha256: digest(JSON.stringify(taskValidation)) };
				}),
		);

	command
		.command("sync-task <mode>")
		.description("任务工作树中吸收（absorb）、准备交回（prepare）或发布经验证和授权的提交（publish）。")
		.option("--repo <path>")
		.option("--validated <sha>", "已完成验证的完整候选 SHA")
		.option("--expected-approval-mode <mode>", "仅在项目配置仍与 prepare 一致时发布")
		.option("--approve-publication <signature>", "对 prepare 返回的 approval 作出的 SHA-256 发布签名（Base64）")
		.option("--candidate <sha>", "cancel 归档指定待发布候选，保留原始对象")
		.option("--task-validation <operationId/contextSha256/assessmentSha256>", "publish 追加验证资格复核")
		.option("--handback-assessment <operationId/contextSha256/assessmentSha256>", "publish 追加正式失败处置复核")
		.action(
			async (
				mode: string,
				options: {
					repo?: string;
					validated?: string;
					approvePublication?: string;
					expectedApprovalMode?: string;
					candidate?: string;
					taskValidation?: string;
					handbackAssessment?: string;
				},
			) =>
				runCrossDeviceSyncCommand(async () => {
					if (
						options.taskValidation !== undefined &&
						options.handbackAssessment !== undefined &&
						(!options.taskValidation ||
							!options.handbackAssessment ||
							options.taskValidation.split("/")[0] !== options.handbackAssessment.split("/")[0])
					)
						throw new Error("任务资格和失败处置必须属于同一次交回操作");
					if (
						(options.taskValidation !== undefined || options.handbackAssessment !== undefined) &&
						(mode !== "publish" ||
							!process.env.KANBAN_TASK_ID ||
							!(options.taskValidation || options.handbackAssessment))
					)
						throw new Error("任务验证复核只用于绑定会话的 publish");
					const path = await resolveSyncWorktree(options.repo);
					if (mode === "cancel" && options.candidate)
						return syncTask(path, { mode, candidate: options.candidate });
					if (mode === "absorb" || mode === "prepare") {
						// 拿主线锁之前先认出是哪张卡：认卡要问运行时、批量解析路径，没有时限，不能放进锁里。
						// 认不出时不查：prepare 原来不要求绑定任务，这里不因此多一个失败原因；但在输出里说一声。
						const preparing =
							mode === "prepare"
								? await resolvePublicationTask(path).catch((error: unknown) => ({
										unidentified: error instanceof Error ? error.message : String(error),
									}))
								: null;
						const preparingTask = preparing && "taskId" in preparing ? preparing : null;
						const prepared = await syncTask(
							path,
							{ mode },
							undefined,
							// 锁里只跑这一道带时限的只读检查。
							preparingTask
								? (target) => refusePublicationWhileDependedDecisionChanged(preparingTask, target)
								: undefined,
						);
						const result =
							prepared.outcome !== "integrated" && prepared.outcome !== "absorbed"
								? prepared
								: await refreshPublicationNotice(path, prepared);
						return preparing && "unidentified" in preparing
							? {
									...result,
									dependedDecisionCheck: `没认出是哪张卡，没有做依据检查（${preparing.unidentified}）`,
								}
							: result;
					}
					if (mode !== "publish" || !options.validated)
						throw new Error("仅允许 absorb、prepare、指定候选的 cancel 或带验证和授权的 publish。");
					const task = await checkPublicationTask(path);
					const validated = options.validated;
					const unreferenced = async () => {
						try {
							return await prepareUnreferencedPublicationCheck(path, task.taskId, validated);
						} catch (error) {
							return () => {
								throw error;
							};
						}
					};
					const result = await syncTask(
						path,
						{
							mode,
							validated: options.validated,
							approvePublication: options.approvePublication,
							expectedApprovalMode: options.expectedApprovalMode,
							// 远端已包含目标时只对账，不要求复活原资格。任何实际发布仍须通过复核。
							handbackRecheck: options.handbackAssessment
								? await prepareHandbackRecheck(
										path,
										task.taskId,
										options.handbackAssessment,
										options.taskValidation,
									).catch((error: unknown) => (error instanceof Error ? error : new Error("无法核验交回决定")))
								: undefined,
							recheckTaskValidation: options.taskValidation
								? await prepareTaskValidationRecheck(
										path,
										task.taskId,
										options.taskValidation,
										options.handbackAssessment,
									).catch((error: unknown) => () => {
										throw error;
									})
								: options.handbackAssessment
									? undefined
									: await unreferenced(),
						},
						async (scope) => {
							const { taskId, workspaceId } = task;
							const client = createRuntimeTrpcClient(workspaceId, {
								requestTimeoutMs: 65_000,
								retryWhileKanbanRuntimeRestarts: false,
							});
							const key = await client.workspace.requestPublicMainConfirmation.mutate({ ...scope, taskId });
							const until = Date.now() + 24 * 60 * 60_000;
							while (Date.now() < until) {
								const answer = await client.workspace.waitForPublicMainConfirmation.mutate({ key });
								if (answer !== null) {
									const received = await client.workspace.waitForPublicMainConfirmation.mutate({
										key,
										received: answer,
									});
									return received === true && answer;
								}
							}
							return false;
						},
						(target) => refusePublicationWhileDependedDecisionChanged(task, target),
					);
					return result.outcome === "integrated" ? refreshPublicationNotice(path, result, task) : result;
				}),
		);

	command
		.command("check-publication")
		.description(
			"离线只读预检：使用本机缓存的远端基线核对暂存区和/或未推送提交链（不联网、不加锁、不输出敏感正文）。",
		)
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--staged", "仅核对作者邮箱与暂存区改动（适合 pre-commit）。", false)
		.option("--include-staged", "在扫描未推送提交链的同时核对暂存区。", false)
		.action(async (options: { repo?: string; staged?: boolean; includeStaged?: boolean }) =>
			runCrossDeviceSyncCommand(async () => {
				const repoPath = resolve(options.repo ?? process.cwd());
				if (options.staged) {
					return inspectStagedPublication(repoPath);
				}
				return inspectLocalPublicationCandidate(repoPath, { includeStaged: Boolean(options.includeStaged) });
			}),
		);

	command
		.command("configuration-status")
		.description("查看本机配置要求与最近核验记录。--probe 只读联网检查，不写入或派卡。")
		.option("--repo <path>")
		.option("--all-projects")
		.option("--probe")
		.action(async (options: { repo?: string; allProjects?: boolean; probe?: boolean }) =>
			runCrossDeviceSyncCommand(async () => {
				const projects = [];
				const roots = new Map<string, string>();
				for (const repo of await resolveTargetRepositoryPaths(options)) {
					const identity = await resolveRepositoryGitIdentity(repo).catch(() => null);
					const key = identity?.commonDirectory ?? repo;
					if (!roots.has(key) || identity?.isMainWorktree) roots.set(key, repo);
				}
				for (const repo of roots.values()) {
					try {
						const target = await configurationTarget(repo);

						const status = await readConfigurationStatus(target);
						projects.push({
							repo,
							instanceId: target.instanceId,
							project: target.project,
							status,
							probe: options.probe ? await inspectRequirements(repo, true) : undefined,
						});
					} catch {
						projects.push({
							repo,
							status: null,
							reason: "本机身份或核验记录不可读",
							probe: options.probe ? await inspectRequirements(repo, true) : undefined,
						});
					}
				}
				return { requirements: configurationRequirements, projects };
			}),
		);
	command
		.command("configuration-recheck")
		.description("在已登记主仓在线复查并更新配置状态，不改配置或派卡。")
		.requiredOption("--repo <path>")
		.action(async (options: { repo: string }) =>
			runCrossDeviceSyncCommand(async () => {
				const repo = resolve(options.repo);
				const workspace = await loadWorkspaceContext(repo, { autoCreateIfMissing: false });
				if (
					(await realpath(repo)) !== (await realpath(workspace.repoPath)) ||
					!(await configurationTarget(repo)).isMainWorktree
				)
					throw new Error("请在已登记主仓复查");
				const target = await configurationTarget(repo);
				const groupIds = [workspace.workspaceId];
				for (const entry of await listWorkspaceIndexEntries()) {
					const identity = await resolveRepositoryGitIdentity(entry.repoPath).catch(() => null);
					if (identity?.commonDirectory === target.commonDirectory) groupIds.push(entry.workspaceId);
				}
				return { status: await refreshConfiguration(repo, workspace.workspaceId, groupIds, true) };
			}),
		);
	const gapCommand = (name: string) =>
		command
			.command(name)
			.requiredOption("--repo <path>", "已注册主仓")
			.requiredOption("--requirement <name>", "coordination 或 autoDeploy")
			.requiredOption("--key <key>", "最新未结缺口的完整键");
	type GapOptions = { repo: string; requirement: string; key: string };
	async function gapTarget(options: GapOptions) {
		const id = options.requirement;
		if (id !== "autoDeploy" && id !== "coordination") throw new Error("未知配置要求");
		const repo = resolve(options.repo);
		const workspace = await loadWorkspaceContext(repo, { autoCreateIfMissing: false });
		const target = await configurationTarget(repo);
		if (!target.isMainWorktree || (await realpath(workspace.repoPath)) !== (await realpath(repo)))
			throw new Error("请使用已登记主仓");
		return [target, workspace.workspaceId, id, options.key] as const;
	}
	gapCommand("configuration-triage")
		.description("经授权在目标机分诊，可能关联旧卡或新建 Backlog，不启动 Agent。")
		.action(async (options: GapOptions) =>
			runCrossDeviceSyncCommand(async () => {
				const args = await gapTarget(options);
				return {
					gap: await handleConfigurationGap(...args, {
						triage: async (item) => {
							const result = await createRuntimeTrpcClient(args[1]).support.triageIncomingWorkItem.mutate(item);
							const taskId = result.linked_task_id ?? result.created_task_id;
							if (!taskId) throw new Error("缺少接收卡回执，按原键对账");
							return taskId;
						},
					}),
				};
			}),
		);
	gapCommand("configuration-accept")
		.description("承接人记录明确接手的回执，不授予操作权限或标记验收。")
		.requiredOption("--owner <owner>", "负责人或目标卡完整引用")
		.requiredOption("--evidence <reference>", "接手回执引用，不含授权内容")
		.requiredOption("--next-check <condition>", "复查条件")
		.action(async (options: GapOptions & { owner: string; evidence: string; nextCheck: string }) =>
			runCrossDeviceSyncCommand(async () => ({
				gap: await handleConfigurationGap(...(await gapTarget(options)), {
					owner: options.owner,
					evidence: options.evidence,
					nextCheck: options.nextCheck,
				}),
			})),
		);

	command
		.command("status")
		.description("只读查看本机 base 与上次 fetch 到的主线远端的关系及同步配置（不联网）。")
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--all-projects", "查看本机全部已登记项目。", false)
		.option("--base-ref <name>", "要查看的本地分支，默认取仓库当前检出的分支。")
		.action(async (options: { repo?: string; allProjects?: boolean; baseRef?: string }) =>
			runCrossDeviceSyncCommand(async () => {
				const repositories = [];
				for (const repoPath of await resolveTargetRepositoryPaths(options)) {
					try {
						repositories.push({
							config: await readCrossDeviceSyncConfig(repoPath),
							...(await inspectLocalBaseAgainstPublicRemote({ repoPath, baseRef: options.baseRef })),
						});
					} catch (error) {
						repositories.push({ repoPath, error: error instanceof Error ? error.message : String(error) });
					}
				}
				return { repositories };
			}),
		);

	command
		.command("refresh")
		.description(
			"快进本机 base，保留路径不重叠的改动。遇到路径冲突（含未跟踪或忽略文件）、锁占用、进行中的 Git 操作、待对账写入、分叉或索引状态不明时跳过。",
		)
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--all-projects", "对本机全部已登记项目执行（按仓库配置的 autoRefresh 过滤）。", false)
		.option("--base-ref <name>", "要追的本地分支，默认取仓库当前检出的分支。")
		.action(async (options: { repo?: string; allProjects?: boolean; baseRef?: string }) =>
			runCrossDeviceSyncCommand(async () => {
				const results = [];
				for (const repoPath of await resolveTargetRepositoryPaths(options)) {
					try {
						if (options.allProjects && !(await readCrossDeviceSyncConfig(repoPath)).autoRefresh) continue;
						results.push(
							await refreshLocalBaseFromPublicRemote({
								repoPath,
								baseRef: options.baseRef,
								ownerLabel: "cli-refresh",
							}),
						);
					} catch (error) {
						if (!options.allProjects) throw error;
						results.push({ repoPath, error: error instanceof Error ? error.message : String(error) });
					}
				}
				return { results };
			}),
		);

	command
		.command("setup")
		.description(
			"按仓库写入跨设备同步配置（git config，仅本机生效）。设置协调远端前硬核验其为私有仓库或本机路径（fail-closed）。",
		)
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option(
			"--main-remote <name>",
			"主线远端名，写入 publicRemote（默认 origin，Remote-first v1 仅支持 origin）。",
			collectRemote,
		)
		.option("--public-remote <name>", "--main-remote 的兼容别名。", collectRemote)
		.option("--coordination-remote <name>", "私有伴生仓的远端名（须已 git remote add）。")
		.option("--auto-refresh <true|false>", "是否允许 runtime 自动 ff-only 拉取。")
		.option("--publish-base-on-landing <true|false>", "旧技能落地时是否先条件推送主线远端。Remote-first 须关闭。")
		.option("--auto-deploy <true|false>", "deploy-ready 前进后是否由 runtime 派发「跟进部署」agent 任务。")
		.option(
			"--auto-deploy-authorization-quote <quote>",
			"开启自动部署时登记的用户授权原话（随跟进任务交给 local deploy 请求）。",
		)
		.option(
			"--deploy-ready-platforms <list>",
			`deploy-ready 必需的平台，逗号分隔，默认 ${DEFAULT_DEPLOY_READY_PLATFORM}。`,
		)
		.option("--auto-deploy-interval-minutes <minutes>", "本机普通自动部署最短间隔，默认 1440 分钟。")
		.option("--preferred-validation-device <device>", "通过实机验收的首选验证设备 ID，空字符串取消优先。")
		.option(
			"--required-validation-environments <list>",
			"额外要求的验证环境，逗号分隔的 平台:根环境摘要:Web环境摘要。",
		)
		.action(
			async (options: {
				repo?: string;
				mainRemote?: string[];
				publicRemote?: string[];
				coordinationRemote?: string;
				autoRefresh?: string;
				publishBaseOnLanding?: string;
				autoDeploy?: string;
				autoDeployAuthorizationQuote?: string;
				deployReadyPlatforms?: string;
				autoDeployIntervalMinutes?: string;
				preferredValidationDevice?: string;
				requiredValidationEnvironments?: string;
			}) =>
				runCrossDeviceSyncCommand(async () => {
					const repoPath = resolve(options.repo ?? process.cwd());
					const remotes = new Set([...(options.mainRemote ?? []), ...(options.publicRemote ?? [])]);
					if (remotes.size > 1)
						throw new Error("主线远端参数有冲突，请只指定一个远端名（--main-remote 或 --public-remote）。");
					const mainRemote = options.mainRemote?.[0] ?? options.publicRemote?.[0];
					const autoRefresh = parseBooleanOption(options.autoRefresh, "--auto-refresh");
					const publishBaseOnLanding = parseBooleanOption(
						options.publishBaseOnLanding,
						"--publish-base-on-landing",
					);
					// 目标配置异常时仍须允许单独关闭自动刷新、自动部署和旧技能发布。
					const current = mainRemote !== undefined || publishBaseOnLanding ? await publicMainRef(repoPath) : null;
					if (
						(publishBaseOnLanding || (mainRemote !== undefined && mainRemote !== "origin")) &&
						(current || (await configValues(repoPath, policyKey, true)).length > 0)
					)
						throw new Error("请先核对 Remote-first 和本机项目登记。不能更换 origin 或开启旧技能发布。");
					const updates: Array<[string, string]> = [];
					for (const [flag, remoteName] of [
						[options.mainRemote ? "--main-remote" : "--public-remote", mainRemote],
						["--coordination-remote", options.coordinationRemote],
					] as const) {
						if (remoteName === undefined) continue;
						if (!(await runGit(repoPath, ["remote", "get-url", "--", remoteName])).ok) {
							throw new Error(`${flag} 指定的远端 ${remoteName} 不存在，先 git remote add。`);
						}
					}
					let coordinationRemoteVisibility = null;
					if (options.coordinationRemote !== undefined) {
						const policy = await readConfigurationPolicy(repoPath);
						if (policy?.coordination || (!policy && (await isCoordinationPilot(repoPath)))) {
							const endpoint = await coordinationEndpoint(repoPath, options.coordinationRemote);
							await verifyExpectedRepository(repoPath, endpoint.remote, endpoint.fetchUrl);
						}
						const inspection = await inspectGitBackupRemoteVisibility({
							repoPath,
							remote: options.coordinationRemote,
						});
						assertGitBackupTargetVisibilityAllowed(inspection);
						coordinationRemoteVisibility = { visibility: inspection.visibility, reason: inspection.reason };
						updates.push(["coordinationRemote", options.coordinationRemote]);
					}
					if (mainRemote !== undefined) updates.push(["publicRemote", mainRemote]);
					if (autoRefresh !== undefined) updates.push(["autoRefresh", String(autoRefresh)]);
					const autoDeploy = parseBooleanOption(options.autoDeploy, "--auto-deploy");
					if (options.autoDeployAuthorizationQuote !== undefined) {
						if (!options.autoDeployAuthorizationQuote.trim()) throw new Error("授权原话不能为空。");
						updates.push(["autoDeployAuthorizationQuote", options.autoDeployAuthorizationQuote.trim()]);
					}
					if (autoDeploy === true) {
						const existingQuote = (await readCrossDeviceSyncConfig(repoPath)).autoDeployAuthorizationQuote;
						if (!options.autoDeployAuthorizationQuote?.trim() && !existingQuote) {
							throw new Error(
								"开启 --auto-deploy 时必须同时用 --auto-deploy-authorization-quote 登记用户授权原话。",
							);
						}
					}
					if (autoDeploy !== undefined) updates.push(["autoDeploy", String(autoDeploy)]);
					if (options.autoDeployIntervalMinutes !== undefined) {
						if (parseAutoDeployInterval(options.autoDeployIntervalMinutes) === null)
							throw new Error("自动部署间隔应为正整数分钟。");
						updates.push(["autoDeployIntervalMinutes", options.autoDeployIntervalMinutes]);
					}
					if (options.preferredValidationDevice !== undefined) {
						updates.push(["preferredValidationDevice", options.preferredValidationDevice.trim()]);
					}
					if (options.requiredValidationEnvironments !== undefined) {
						if (parseRequiredValidationEnvironments(options.requiredValidationEnvironments) === null)
							throw new Error("环境格式应为 平台:根环境摘要:Web环境摘要。");
						updates.push(["requiredValidationEnvironments", options.requiredValidationEnvironments.trim()]);
					}
					if (options.deployReadyPlatforms !== undefined) {
						if (parseDeployReadyPlatforms(options.deployReadyPlatforms) === null) {
							throw new Error(
								"--deploy-ready-platforms 须为逗号分隔的平台键（如 darwin-arm64-node26,linux-x64-node26）。",
							);
						}
						updates.push(["deployReadyPlatforms", options.deployReadyPlatforms.trim()]);
					}
					if (publishBaseOnLanding !== undefined) {
						updates.push(["publishBaseOnLanding", String(publishBaseOnLanding)]);
					}
					for (const [key, value] of updates) {
						const written = await runGit(repoPath, [
							"config",
							"--local",
							`${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.${key}`,
							value,
						]);
						if (!written.ok) throw new Error(written.error ?? `写入 ${key} 失败`);
					}
					// 关闭自动部署时一并撤销登记的授权原话：再次开启必须重新登记。
					if (autoDeploy === false) {
						await runGit(repoPath, [
							"config",
							"--local",
							"--unset-all",
							`${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.autoDeployAuthorizationQuote`,
						]);
					}
					// 部署影响声明挂在提交上：吸收 base 时的 rebase/amend 需要把 notes 带到新提交上。
					if (options.coordinationRemote !== undefined) {
						await ensureDeployImpactNotesFollowRewrites(repoPath);
					}
					return {
						repoPath,
						updatedKeys: updates.map(([key]) => key),
						coordinationRemoteVisibility,
						config: await readCrossDeviceSyncConfig(repoPath),
					};
				}),
		);

	command
		.command("classify")
		.description("程序化分类一段提交区间的部署影响（收尾声明前的预填）。")
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.requiredOption("--from <rev>", "区间起点（不含）。")
		.requiredOption("--to <rev>", "区间终点（含）。")
		.action(async (options: { repo?: string; from: string; to: string }) =>
			runCrossDeviceSyncCommand(async () => {
				const repoPath = resolve(options.repo ?? process.cwd());
				return {
					classification: await classifyDeployImpact({
						repoPath,
						fromOid: await resolveCommitOid(repoPath, options.from),
						toOid: await resolveCommitOid(repoPath, options.to),
					}),
				};
			}),
		);

	command
		.command("declare-impact")
		.description(
			"任务收尾时声明部署影响：写入 git notes（refs/notes/kanban/deploy-impact）并推送到私有协调远端。类别可重复给出；other 必须附文字说明。",
		)
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.requiredOption("--commits <revs...>", "要标注的提交：提交 SHA，或 <base>..<tip> 区间（展开为区间内全部提交）。")
		.requiredOption("--category <category...>", `类别：${DEPLOY_IMPACT_CATEGORIES.join(" | ")}。`)
		.option("--other-description <text>", "other 类别的具体影响说明。")
		.option("--reason <text>", "判断依据（可选）。")
		.option("--peer-compatibility <json>", "协议兼容性复核证据，含 kind、testPath 和 guardPath。只对落地提交生效。")
		.option("--task-id <id>", "做出声明的任务 ID（可选）。")
		.option("--workspace-id <id>", "该任务所属的工作区 ID；在该任务自己的会话里运行时自动取得。")
		.action(
			async (options: {
				repo?: string;
				commits: string[];
				category: string[];
				otherDescription?: string;
				peerCompatibility?: string;
				reason?: string;
				taskId?: string;
				workspaceId?: string;
			}) =>
				runCrossDeviceSyncCommand(async () => {
					const repoPath = resolve(options.repo ?? process.cwd());
					const categories = options.category.map((category) => deployImpactCategorySchema.parse(category));
					const commitOids: string[] = [];
					for (const rev of options.commits) {
						if (rev.includes("..")) {
							const listed = await runGit(repoPath, ["rev-list", "--end-of-options", rev]);
							if (!listed.ok) throw new Error(listed.error ?? `无法展开区间 ${rev}`);
							commitOids.push(...listed.stdout.split("\n").filter(Boolean));
						} else {
							commitOids.push(await resolveCommitOid(repoPath, rev));
						}
					}
					if (commitOids.length === 0) throw new Error("没有可标注的提交。");
					const identity = await readLocalInstanceIdentity();
					const declaration = await writeDeployImpactDeclaration({
						repoPath,
						commitOids: [...new Set(commitOids)],
						categories,
						otherDescription: options.otherDescription,
						peerCompatibility: options.peerCompatibility
							? peerCompatibilitySchema.parse(JSON.parse(options.peerCompatibility))
							: undefined,
						reason: options.reason,
						declaredByInstanceId: identity?.instanceId ?? null,
						declaredByTaskId: options.taskId ?? null,
						declaredByWorkspaceId: resolveDeclaringWorkspaceId(options),
					});
					const sync = (await readCrossDeviceSyncConfig(repoPath)).coordinationRemote
						? await syncNotesWithCoordinationRemote({ repoPath, notesRef: DEPLOY_IMPACT_NOTES_REF, push: true })
						: { outcome: "not_configured", detail: null };
					return { declaration, annotatedCommitCount: new Set(commitOids).size, sync };
				}),
		);

	command
		.command("deploy-plan")
		.description(
			"计划把本机运行实例从当前部署推进到 deploy-ready：逐个落地给出有效类别、声明与分类器分歧、可直接部署到的提交。",
		)
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--base-ref <name>", "base 分支，默认取仓库当前检出的分支。")
		.option("--from <rev>", "起点，默认取该项目当前部署的源提交。")
		.option("--to <rev>", "终点，默认取私有协调仓上的 deploy-ready（会先联网取回）。")
		.action(async (options: { repo?: string; baseRef?: string; from?: string; to?: string }) =>
			runCrossDeviceSyncCommand(async () => {
				const repoPath = resolve(options.repo ?? process.cwd());
				const baseRef = options.baseRef ?? (await inspectLocalBaseAgainstPublicRemote({ repoPath })).baseRef;
				if (!baseRef) throw new Error("无法确定 base 分支，请用 --base-ref 指定。");
				let fromOid = options.from ? await resolveCommitOid(repoPath, options.from) : null;
				if (!fromOid) fromOid = await readDeployedOidOfRepository(repoPath);
				if (!fromOid) throw new Error("读不到该项目当前部署的源提交，请用 --from 指定。");
				let toOid = options.to ? await resolveCommitOid(repoPath, options.to) : null;
				if (!toOid) {
					await fetchAllCoordinationRefs(repoPath);
					toOid = await readTrackedDeployReady(repoPath, baseRef);
				}
				if (!toOid) throw new Error("私有协调仓上还没有 deploy-ready，请用 --to 指定。");
				// 协调仓不能作为代码来源：终点必须已进入主线远端 base，否则不给可直接部署的目标。
				const toInPublicBase = await isCommitInPublicBase(repoPath, baseRef, toOid);
				const config = await readCrossDeviceSyncConfig(repoPath);
				// 其他设备的部署影响声明与判绿证明可能还没取回：同步失败时不给可直接部署的目标（fail-closed）。
				const notesSync: Record<string, string> = {};
				if (config.coordinationRemote) {
					for (const notesRef of [DEPLOY_IMPACT_NOTES_REF, GREEN_ATTESTATION_NOTES_REF]) {
						notesSync[notesRef] = (
							await syncNotesWithCoordinationRemote({ repoPath, notesRef, push: false })
						).outcome;
					}
				}
				const notesSynced = Object.values(notesSync).every((outcome) => outcome !== "unknown");
				const plan = await planDeployBatch({
					repoPath,
					fromOid,
					toOid,
					requiredPlatformKeys: config.deployReadyPlatforms,
				});
				if (!notesSynced || !toInPublicBase) {
					plan.requiresAgentReview = true;
					plan.autoDeployableTargetOid = null;
				}
				return { baseRef, notesSync, notesSynced, toInPublicBase, plan };
			}),
		);

	command
		.command("coordination-status")
		.description("查看私有协调仓上的绿水位、deploy-ready 与红灯认领（默认先联网取回）。")
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--base-ref <name>", "base 分支，默认取仓库当前检出的分支。")
		.option("--offline", "不联网，只读本机副本。", false)
		.action(async (options: { repo?: string; baseRef?: string; offline?: boolean }) =>
			runCrossDeviceSyncCommand(async () => {
				const repoPath = resolve(options.repo ?? process.cwd());
				const baseRef = options.baseRef ?? (await inspectLocalBaseAgainstPublicRemote({ repoPath })).baseRef;
				if (!baseRef) throw new Error("无法确定 base 分支，请用 --base-ref 指定。");
				if (!options.offline) await fetchAllCoordinationRefs(repoPath);
				const greens = await runGit(repoPath, [
					"for-each-ref",
					"--format=%(refname:lstrip=-1) %(objectname)",
					`refs/kanban-coordination-remote/${baseRef}/green/`,
				]);
				return {
					baseRef,
					greenByPlatformKey: Object.fromEntries(
						(greens.ok ? greens.stdout.split("\n").filter(Boolean) : []).map((line) => line.split(" ")),
					),
					deployReady: await readTrackedDeployReady(repoPath, baseRef),
					deployedOid: await readDeployedOidOfRepository(repoPath),
					deployFollow: await readDeployFollowState(repoPath),
					redClaims: await listTrackedRedClaims(repoPath, baseRef),
				};
			}),
		);
}

/** 任务 ID 只在工作区内唯一：未显式给出时，仅当声明的就是当前会话所属任务才采用会话的工作区。 */
export function resolveDeclaringWorkspaceId(
	options: { taskId?: string; workspaceId?: string },
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	const explicit = options.workspaceId?.trim();
	if (explicit) return explicit;
	// KANBAN_TASK_ID 是卡片 ID；KANBAN_HOOK_TASK_ID 是会话 ID，侧会话与交接后的主会话里两者不同。
	const isOwnTask = Boolean(options.taskId) && options.taskId === env.KANBAN_TASK_ID?.trim();
	return (isOwnTask && env[KANBAN_HOOK_WORKSPACE_ID_ENV]?.trim()) || null;
}

async function resolveCommitOid(repoPath: string, rev: string): Promise<string> {
	const resolved = await runGit(repoPath, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]);
	if (!resolved.ok || !resolved.stdout) throw new Error(`无法解析提交 ${rev}`);
	return resolved.stdout;
}

/** 该仓库（按解析符号链接后的 git common dir 匹配全部登记目录）当前部署的源提交。 */
async function readDeployedOidOfRepository(repoPath: string): Promise<string | null> {
	const target = (await resolveRepositoryGitIdentity(repoPath))?.commonDirectory;
	if (!target) return null;
	for (const entry of await listWorkspaceIndexEntries()) {
		const identity = await resolveRepositoryGitIdentity(entry.repoPath).catch(() => null);
		if (identity?.commonDirectory !== target) continue;
		const deployed = await readCurrentDeployedSourceCommitOfWorkspace(entry.workspaceId).catch(() => null);
		if (deployed) return deployed;
	}
	return null;
}

/** 让 rebase/amend 把部署影响声明 notes 带到改写后的提交上（git 默认只改写 refs/notes/commits）。 */
async function ensureDeployImpactNotesFollowRewrites(repoPath: string): Promise<void> {
	const existing = await runGit(repoPath, ["config", "--local", "--get-all", "notes.rewriteRef"]);
	const refs = existing.ok ? existing.stdout.split("\n").map((line) => line.trim()) : [];
	if (refs.includes(DEPLOY_IMPACT_NOTES_REF)) return;
	await runGit(repoPath, ["config", "--local", "--add", "notes.rewriteRef", DEPLOY_IMPACT_NOTES_REF]);
}

// 通告已在本机留存。刷新不参与交回判定，实时服务离线时下次项目刷新仍能读取。
async function refreshPublicationNotice<T extends { noticeRecorded?: boolean }>(
	path: string,
	result: T,
	task?: { taskId: string; workspaceId: string },
) {
	if (result.noticeRecorded === undefined) return result;
	if (!result.noticeRecorded) return { ...result, notificationStatus: "unconfirmed" };
	const live = await checkPublicationTask(path, true, task).catch(() => null);
	return { ...result, notificationStatus: live ? "recorded" : "refresh_pending" };
}

/** 这张卡依据的决定变了、还没答复时，阻止推送它的提交（见 docs/user-utterances-and-decision-ledger.md）。 */
function refusePublicationWhileDependedDecisionChanged(
	task: { taskId: string; workspaceId: string },
	target: PublicationCandidate,
) {
	return resolvePublicationRefusalForTask({ ...task, target, environment: process.env });
}

async function checkPublicationTask(path: string, refresh = false, task?: { taskId: string; workspaceId: string }) {
	const binding = task ?? (await resolvePublicationTask(path));
	const gitDirectory = await runGit(path, ["rev-parse", "--absolute-git-dir"], { env: publicGitEnv() });
	if (!gitDirectory.ok || !gitDirectory.stdout) throw new Error("无法核对任务工作树。");
	const client = createRuntimeTrpcClient(binding.workspaceId, {
		requestTimeoutMs: 3_000,
		retryWhileKanbanRuntimeRestarts: false,
	});
	if (
		!(await client.workspace.checkPublicMainTask.mutate({
			taskId: binding.taskId,
			gitDirectoryHash: digest(gitDirectory.stdout),
			refresh,
		}))
	)
		throw new Error("无法核实交回任务。");
	return binding;
}

export async function verifyBoundPublicationTaskEnvironment(input: {
	path: string;
	repoPath: string;
	workspaceId: string;
	env?: NodeJS.ProcessEnv;
}): Promise<{ taskId: string; workspaceId: string } | null> {
	const env = input.env ?? process.env;
	const taskId = env.KANBAN_TASK_ID?.trim();
	const boundWorkspaceId = env[KANBAN_HOOK_WORKSPACE_ID_ENV]?.trim();
	const boundProjectPath = env.KANBAN_PROJECT_PATH?.trim();
	if (!taskId && !boundWorkspaceId && !boundProjectPath) return null;
	const canonicalRepoPath = await realpath(input.repoPath).catch(() => null);
	const workspaceIdMatches = !boundWorkspaceId || boundWorkspaceId === input.workspaceId;
	let projectPathMatches = true;
	if (boundProjectPath) {
		if (!isAbsolute(boundProjectPath)) {
			projectPathMatches = false;
		} else {
			const canonicalBoundProject = await realpath(boundProjectPath).catch(() => null);
			projectPathMatches = Boolean(
				canonicalBoundProject && canonicalRepoPath && canonicalBoundProject === canonicalRepoPath,
			);
		}
	}
	const expectedWorktreePath = taskId
		? await realpath(getTaskWorktreePath(input.repoPath, taskId)).catch(() => null)
		: null;
	if (
		!taskId ||
		!(boundWorkspaceId || boundProjectPath) ||
		!workspaceIdMatches ||
		!projectPathMatches ||
		!expectedWorktreePath ||
		expectedWorktreePath !== (await realpath(input.path))
	) {
		throw new Error("远端交回必须绑定当前任务的独立工作树。");
	}
	return { taskId, workspaceId: input.workspaceId };
}

async function resolvePublicationTask(path: string) {
	const { workspaceId, repoPath } = await resolveRuntimeWorkspace(undefined, path);
	const bound = await verifyBoundPublicationTaskEnvironment({ path, repoPath, workspaceId });
	if (bound) return bound;
	// 人工终端没有 Agent 环境。按已登记卡片的规范路径匹配，不能只用目录名推断身份。
	const state = await createRuntimeTrpcClient(workspaceId, {
		requestTimeoutMs: 3_000,
		retryWhileKanbanRuntimeRestarts: false,
	}).workspace.getState.query();
	const root = await realpath(path);
	const candidates = state.board.columns
		.filter((column) => column.id !== "trash")
		.flatMap((column) => column.cards)
		.filter(
			(card) =>
				card.worktreeMode !== "inplace" &&
				(!card.baseRef || card.baseRef === "main" || card.baseRef === "refs/heads/main"),
		);
	let match: string | undefined;
	for (let i = 0; i < candidates.length; i += 32) {
		const batch = candidates.slice(i, i + 32);
		const paths = await Promise.all(
			batch.map((card) =>
				realpath(getTaskWorktreePath(repoPath, card.id)).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				}),
			),
		);
		for (const [index, card] of batch.entries()) {
			if (paths[index] !== root) continue;
			if (match) throw new Error("有多张任务卡指向同一工作树。");
			match = card.id;
		}
	}
	if (!match) throw new Error("无法唯一定位当前工作树所属的看板任务。");
	return { taskId: match, workspaceId };
}
