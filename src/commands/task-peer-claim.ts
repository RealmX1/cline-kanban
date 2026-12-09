import { resolve } from "node:path";
import type { TRPCClient } from "@trpc/client";
import type { Command } from "commander";
import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import { isPeerTaskClaimRecordSettled, type PeerTaskClaimRecord } from "../core/peer-task-claim-local-contract";
import { resolveProjectInputPath } from "../projects/project-path";
import type { RuntimeAppRouter } from "../trpc/app-router";

// `kanban task claim*`：把另一台已配对实例上的任务认领到本机（连同工作树与执行权）。
// CLI 只连本机 runtime：长任务由 runtime 的认领作业承担，CLI 只负责发起与查询，输出一份结构化 JSON。
// 不需要幂等键：本机 runtime 按来源任务身份去重，原样重跑同一条命令拿到的就是那条进行中的认领。
// 注意来源用 --from-instance / --from-project：任务命令的全局 --instance 表示「把命令转给那台实例执行」，含义相反。

export interface TaskPeerClaimCommandDependencies {
	resolveWorkspace(projectPath: string | undefined): Promise<string>;
	createClient(workspaceId: string | null): TRPCClient<RuntimeAppRouter>;
	run(handler: () => Promise<Record<string, unknown>>): Promise<void>;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function resolvePairedPeerInstanceId(deps: TaskPeerClaimCommandDependencies, nameOrId: string): Promise<string> {
	const wanted = nameOrId.trim();
	const peers = (await deps.createClient(null).peerInstanceAccess.listPairedPeers.query()).peers;
	const byId = peers.find((peer) => peer.persistentKanbanInstanceId === wanted);
	if (byId) return byId.persistentKanbanInstanceId;
	const byName = peers.filter((peer) => peer.displayName.toLowerCase() === wanted.toLowerCase());
	if (byName.length === 1 && byName[0]) return byName[0].persistentKanbanInstanceId;
	if (byName.length > 1) throw new Error(`有 ${byName.length} 个已配对实例都叫「${wanted}」，请改用实例 ID。`);
	throw new Error(`没有名为或 ID 为「${wanted}」的已配对实例；用 kanban instance peer list 查看。`);
}

// --from-project 也接受统一看板上显示的限定形式 `<实例>~<workspaceId>`；限定里的实例必须就是 --from-instance 那台。
function resolveSourceWorkspaceId(fromProject: string, sourcePeerInstanceId: string): string {
	const value = fromProject.trim();
	if (!looksLikePeerKanbanInstanceQualifiedWorkspaceId(value)) return value;
	const parts = parsePeerKanbanInstanceQualifiedWorkspaceId(value);
	if (!parts) throw new Error(`--from-project「${value}」不是合法的限定项目 ID（<实例>~<workspaceId>）。`);
	if (parts.persistentKanbanInstanceId !== sourcePeerInstanceId)
		throw new Error(`--from-project 指向的实例 ${parts.persistentKanbanInstanceId} 与 --from-instance 不一致。`);
	return parts.workspaceId;
}

type PeerTaskClaimStartTargetFields =
	| { targetWorkspaceId: string }
	| {
			targetProjectRegistration: {
				kind: "register_local_repository";
				repositoryPath: string;
				previewFingerprint: string;
			};
			targetProjectRegistrationAuthorization: { userQuote: string; sourceReference: string };
	  };

const PROJECT_REGISTRATION_AUTHORIZATION_OPTIONS = [
	"--project-registration-user-quote",
	"--project-registration-source-reference",
] as const;

// 目标项目：已登记的直接用；本机找到（或 --target-project-path 指向）的未登记仓库，带齐登记授权才随认领登记，
// 否则给结构化提示（原因码 + 要补的参数），不隐式登记。CLI 不做克隆（只有界面可以随认领克隆）：给出克隆建议让人先克隆。
export async function resolveTargetProjectOfClaim(
	deps: TaskPeerClaimCommandDependencies,
	client: TRPCClient<RuntimeAppRouter>,
	input: {
		sourcePeerInstanceId: string;
		sourceWorkspaceId: string;
		taskIds: string[];
		targetProjectPath: string | undefined;
		projectRegistrationAuthorization: { userQuote: string; sourceReference: string } | null;
	},
): Promise<{ ok: true; target: PeerTaskClaimStartTargetFields } | { ok: false; failure: Record<string, unknown> }> {
	const registerOrExplain = (repositoryPath: string, previewFingerprint: string, extra: Record<string, unknown>) =>
		input.projectRegistrationAuthorization
			? ({
					ok: true,
					target: {
						targetProjectRegistration: { kind: "register_local_repository", repositoryPath, previewFingerprint },
						targetProjectRegistrationAuthorization: input.projectRegistrationAuthorization,
					},
				} as const)
			: ({
					ok: false,
					failure: {
						ok: false,
						code: "target_project_registration_requires_authorization",
						error: `目标仓库 ${repositoryPath} 还没在本机登记。认领时一并登记它需要用户授权：附上 ${PROJECT_REGISTRATION_AUTHORIZATION_OPTIONS.join(" 与 ")} 再运行同一条命令（不会隐式登记项目）。`,
						repositoryPath,
						requiredOptions: PROJECT_REGISTRATION_AUTHORIZATION_OPTIONS,
						...extra,
					},
				} as const);
	if (input.targetProjectPath) {
		try {
			return { ok: true, target: { targetWorkspaceId: await deps.resolveWorkspace(input.targetProjectPath) } };
		} catch (resolveError) {
			// 相对路径按这条命令的工作目录解析：原样发给 runtime 会按 runtime 自己的工作目录解析，预览、登记到别处。
			const registration = await client.projects.previewAdd
				.query({ path: resolveProjectInputPath(input.targetProjectPath, process.cwd()) })
				.catch(() => null);
			if (!registration) throw resolveError;
			if (registration.registeredWorkspaceId)
				return { ok: true, target: { targetWorkspaceId: registration.registeredWorkspaceId } };
			if (registration.sameRepositoryWorkspaceIds.length)
				return {
					ok: false,
					failure: {
						ok: false,
						code: "target_repository_registered_under_another_path",
						error: "这个仓库已经以另一个路径在本机登记过了（同一个 git 仓库）；请用那个已登记项目的路径。",
						registeredWorkspaceIds: registration.sameRepositoryWorkspaceIds,
					},
				};
			return registerOrExplain(registration.path, registration.previewFingerprint, {});
		}
	}
	const preview = await client.peerTaskClaim.preview.query({
		sourcePeerInstanceId: input.sourcePeerInstanceId,
		sourceWorkspaceId: input.sourceWorkspaceId,
		taskIds: input.taskIds,
		targetWorkspaceId: null,
	});
	if (preview.selectedTargetWorkspaceId)
		return { ok: true, target: { targetWorkspaceId: preview.selectedTargetWorkspaceId } };
	const discovered = {
		targetProjectCandidates: preview.targetProjectCandidates,
		unregisteredLocalRepositoryCandidates: preview.unregisteredLocalRepositoryCandidates,
		searchedRootDirectoryPaths: preview.localRepositoryDiscovery.searchedRootDirectoryPaths,
		localRepositoryDiscoveryTruncated: preview.localRepositoryDiscovery.truncated,
	};
	const selectedUnregistered = preview.unregisteredLocalRepositoryCandidates.find(
		(candidate) => candidate.repositoryPath === preview.selectedUnregisteredLocalRepositoryPath,
	);
	if (selectedUnregistered)
		return registerOrExplain(
			selectedUnregistered.repositoryPath,
			selectedUnregistered.previewFingerprint,
			discovered,
		);
	if (preview.targetProjectCandidates.length || preview.unregisteredLocalRepositoryCandidates.length)
		return {
			ok: false,
			failure: {
				ok: false,
				code: "target_project_ambiguous",
				error:
					preview.targetProjectCandidates.length + preview.unregisteredLocalRepositoryCandidates.length === 1
						? "本机只按目录名匹配到一个仓库，它的 origin 与来源不同或缺失，可能是无关仓库；确认无误后用 --target-project-path 指定。"
						: "本机有多个候选仓库，请用 --target-project-path 指定一个。",
				...discovered,
			},
		};
	return {
		ok: false,
		failure: {
			ok: false,
			code: "target_repository_not_found_locally",
			error: preview.cloneSuggestion
				? `本机没找到来源仓库（已登记项目与 ${discovered.searchedRootDirectoryPaths.join("、") || "常用项目目录"} 下都没有）。先克隆到本机（例如 git clone ${preview.cloneSuggestion.gitUrl}${preview.cloneSuggestion.defaultTargetPath ? ` ${preview.cloneSuggestion.defaultTargetPath}` : ""}），再用 --target-project-path 指定并附登记授权；也可以在界面的认领对话框里一并克隆。`
				: "本机没找到来源仓库，来源也没有 origin 可供克隆：先把仓库放到本机，再用 --target-project-path 指定并附登记授权。",
			cloneSuggestion: preview.cloneSuggestion,
			...discovered,
		},
	};
}

// 认领以失败结束（被拒、中止、丢弃）的也算失败：自动化只看 ok 也不会把它当成成功。
function isPeerTaskClaimRecordSettledUnsuccessfully(claim: Pick<PeerTaskClaimRecord, "phase">): boolean {
	return claim.phase === "failed" || claim.phase === "discarded";
}

export function registerTaskPeerClaimCommands(task: Command, deps: TaskPeerClaimCommandDependencies): void {
	task
		.command("claim")
		.description(
			"把另一台已配对实例上的任务认领到本机：来源停写并交出执行权，本机回读核对后接着做。来源须开启「允许认领」，并给本机 operate 档。",
		)
		.requiredOption("--from-instance <name|id>", "任务所在的已配对实例（显示名或持久实例 ID）。")
		.requiredOption(
			"--from-project <workspaceId>",
			"任务在来源实例上的项目 ID（也可以用统一看板上的 <实例>~<workspaceId>）。",
		)
		.option("--task-id <id>", "来源上的任务 ID；可重复给出以一次认领多张卡（编成一批，共享历史只传一次）。", collect)
		.option(
			"--all-claimable",
			"认领来源项目里全部可认领的卡（Backlog、In Progress、Review、Validation；Done、搁置与迁移中的不算），一次发起。",
		)
		.option(
			"--target-project-path <path>",
			"认领到本机哪个项目；省略时按来源仓库自动匹配（已登记项目，或 ~/Documents/GitHub 等常用目录下 1–3 层里找到的同一仓库）。指向未登记的仓库时须附登记授权。",
		)
		.option(
			"--project-registration-user-quote <text>",
			"目标仓库还没在本机登记时：用户授权登记它的原话（不得隐式登记项目）。",
		)
		.option("--project-registration-source-reference <text>", "登记授权原话的出处（会话、时间）。")
		.option(
			"--busy-strategy <strategy>",
			"来源上有会话正在跑时：wait_until_ready（等它回到等待输入，默认）或 interrupt（直接打断）。",
			"wait_until_ready",
		)
		.option("--keep-source-agent-permission-mode", "来源卡的权限档位比本机默认更宽时保留它；须附用户授权原话与来源。")
		.option("--authorization-user-quote <text>", "用户授权保留更宽权限档位的原话。")
		.option("--authorization-source-reference <text>", "授权原话的出处（会话、时间）。")
		.option("--wait-seconds <seconds>", "发起后最多等这么久，直到每条认领都结束（激活、中止或被拒）；默认不等。", "0")
		.action(
			async (options: {
				fromInstance: string;
				fromProject: string;
				taskId?: string[];
				allClaimable?: boolean;
				targetProjectPath?: string;
				projectRegistrationUserQuote?: string;
				projectRegistrationSourceReference?: string;
				busyStrategy: string;
				keepSourceAgentPermissionMode?: boolean;
				authorizationUserQuote?: string;
				authorizationSourceReference?: string;
				waitSeconds: string;
			}) =>
				await deps.run(async () => {
					if (options.busyStrategy !== "wait_until_ready" && options.busyStrategy !== "interrupt")
						throw new Error("--busy-strategy 只能是 wait_until_ready 或 interrupt。");
					const waitSeconds = Number.parseInt(options.waitSeconds, 10);
					if (!(waitSeconds >= 0 && waitSeconds <= 3600)) throw new Error("--wait-seconds 必须是 0-3600 的整数。");
					if (Boolean(options.allClaimable) === Boolean(options.taskId?.length))
						throw new Error("--task-id 与 --all-claimable 二选一（至少给一个，不能同时给）。");
					// 整项目时权限档位一律按本机默认档收紧：逐卡的授权不能笼统地给一整批。
					if (options.allClaimable && options.keepSourceAgentPermissionMode)
						throw new Error(
							"--all-claimable 不能与 --keep-source-agent-permission-mode 同用；需要保留更宽档位时逐张认领。",
						);
					const sourcePeerInstanceId = await resolvePairedPeerInstanceId(deps, options.fromInstance);
					const sourceWorkspaceId = resolveSourceWorkspaceId(options.fromProject, sourcePeerInstanceId);
					const client = deps.createClient(null);
					let taskIds = options.taskId ?? [];
					let claimableTaskListTruncated = false;
					if (options.allClaimable) {
						const listed = await client.peerTaskClaim.listClaimableSourceTasks.query({
							sourcePeerInstanceId,
							sourceWorkspaceId,
						});
						if (!listed.tasks.length) return { ok: false, error: "来源项目里没有可认领的卡。" };
						taskIds = listed.tasks.map((entry) => entry.taskId);
						claimableTaskListTruncated = listed.truncated;
					}
					const projectRegistrationAuthorization =
						options.projectRegistrationUserQuote?.trim() && options.projectRegistrationSourceReference?.trim()
							? {
									userQuote: options.projectRegistrationUserQuote,
									sourceReference: options.projectRegistrationSourceReference,
								}
							: null;
					if (
						Boolean(options.projectRegistrationUserQuote?.trim()) !==
						Boolean(options.projectRegistrationSourceReference?.trim())
					)
						throw new Error(
							"--project-registration-user-quote 与 --project-registration-source-reference 要一起给。",
						);
					const resolved = await resolveTargetProjectOfClaim(deps, client, {
						sourcePeerInstanceId,
						sourceWorkspaceId,
						taskIds,
						targetProjectPath: options.targetProjectPath,
						projectRegistrationAuthorization,
					});
					if (!resolved.ok) return resolved.failure;
					const started = await client.peerTaskClaim.start.mutate({
						sourcePeerInstanceId,
						sourceWorkspaceId,
						taskIds,
						...resolved.target,
						busyStrategy: options.busyStrategy,
						keepSourceAgentPermissionMode: options.keepSourceAgentPermissionMode === true,
						...(options.authorizationUserQuote && options.authorizationSourceReference
							? {
									agentPermissionModeAuthorization: {
										userQuote: options.authorizationUserQuote,
										sourceReference: options.authorizationSourceReference,
									},
								}
							: {}),
					});
					let claims = started.claims.map((claim) => claim.record);
					const deadline = Date.now() + waitSeconds * 1000;
					while (Date.now() < deadline && claims.some((claim) => !isPeerTaskClaimRecordSettled(claim))) {
						await sleep(2_000);
						claims = (
							await client.peerTaskClaim.getStatus.query({ claimIds: claims.map((claim) => claim.claimId) })
						).claims;
					}
					return {
						// 整项目超过一次能认领的上限时只发起了前一部分：不算全部完成（再跑一次接着认领剩下的）。
						ok:
							started.notStarted.length === 0 &&
							!claims.some(isPeerTaskClaimRecordSettledUnsuccessfully) &&
							!claimableTaskListTruncated,
						...(claimableTaskListTruncated
							? {
									warning:
										"来源项目里可认领的卡超过一次能认领的上限（200），这次只发起了前 200 张；完成后再运行一次同样的命令认领剩下的。",
								}
							: {}),
						targetWorkspaceId: started.target?.workspaceId ?? null,
						targetProjectPath: started.target?.workspacePath ?? null,
						// 这次随认领登记（显式授权）了目标项目时说明怎么来的；原本就已登记为 null。
						targetProjectRegistration: started.target?.registration ?? null,
						claims: claims.map((claim) => ({
							claimId: claim.claimId,
							sourceTaskId: claim.sourceTask.taskId,
							targetTaskId: claim.reservedTargetTaskId,
							phase: claim.phase,
							sourceObservedPhase: claim.sourceObservedPhase,
							sourceWaitingFor: claim.sourceWaitingFor,
							outcome: claim.outcome,
							lastError: claim.lastError,
							rejectionBlockers: claim.rejectionBlockers,
							notices: claim.notices,
						})),
						notStarted: started.notStarted,
						reusedExistingOpenClaims: started.claims
							.filter((claim) => claim.reusedExistingOpenClaim)
							.map((claim) => claim.claimId),
					};
				}),
		);

	task
		.command("claim-status")
		.description("查看本机发起的跨实例认领（不给 --claim-id 时列出全部）。")
		.option("--claim-id <id>", "认领 ID；可重复。", collect)
		.action(
			async (options: { claimId?: string[] }) =>
				await deps.run(async () => ({
					ok: true,
					claims: (
						await deps.createClient(null).peerTaskClaim.getStatus.query({ claimIds: options.claimId ?? [] })
					).claims,
				})),
		);

	task
		.command("claim-discard")
		.description(
			"在提交之前丢弃一条认领：请来源取消迁出并清理本机的卡与工作树。已向来源提交过、结果未确认的认领不能丢弃。",
		)
		.requiredOption("--claim-id <id>", "认领 ID。")
		.action(
			async (options: { claimId: string }) =>
				await deps.run(async () => {
					const response = await deps
						.createClient(null)
						.peerTaskClaim.discard.mutate({ claimId: options.claimId });
					return { ok: response.discarded, ...response };
				}),
		);

	task
		.command("claim-copy-as-independent")
		.description(
			"来源永久不可用、认领停在待接续时：把本机已物化的卡转成独立的可执行任务。没有来源的迁出证据，来源那张卡可能还在，须附用户授权。之后本机在后台与来源对账：来源重连且仍冻结、冻结之后没被改过时，这张卡自动转为正常认领（来源卡变为已迁出）；来源已中止迁出时标记为与来源分叉。",
		)
		.requiredOption("--claim-id <id>", "认领 ID。")
		.requiredOption("--authorization-user-quote <text>", "用户授权的原话。")
		.requiredOption("--authorization-source-reference <text>", "授权原话的出处（会话、时间）。")
		.action(
			async (options: { claimId: string; authorizationUserQuote: string; authorizationSourceReference: string }) =>
				await deps.run(async () => {
					const response = await deps.createClient(null).peerTaskClaim.copyAsIndependentTask.mutate({
						claimId: options.claimId,
						authorization: {
							userQuote: options.authorizationUserQuote,
							sourceReference: options.authorizationSourceReference,
						},
					});
					return { ok: response.copied, ...response };
				}),
		);

	task
		.command("claim-stop-reconciliation")
		.description(
			"停止「复制为独立新任务」之后与来源的对账：本机不再查来源，并请来源解除围栏（来源不可达时由它的租约到期解除）。来源其实已经确认迁出的，这张卡照样转为正常认领。",
		)
		.requiredOption("--claim-id <id>", "认领 ID。")
		.requiredOption("--authorization-user-quote <text>", "用户授权停止对账的原话（停止后两边的卡各自可执行）。")
		.requiredOption("--authorization-source-reference <text>", "授权原话的出处（会话、时间）。")
		.action(
			async (options: { claimId: string; authorizationUserQuote: string; authorizationSourceReference: string }) =>
				await deps.run(async () => {
					const response = await deps.createClient(null).peerTaskClaim.stopCopyReconciliation.mutate({
						claimId: options.claimId,
						authorization: {
							userQuote: options.authorizationUserQuote,
							sourceReference: options.authorizationSourceReference,
						},
					});
					return { ok: response.stopped || response.upgradedToClaim, ...response };
				}),
		);

	// 所属实例一侧：本机用户在提交之前取消一次迁出（解除围栏，卡回到可执行）。已迁出的不能取消。
	task
		.command("release-cancel")
		.description(
			"在本机（任务的所属实例）取消一次正在进行的迁出：解除围栏，任务留在本机继续做。对方提交之后（已迁出）不能取消。",
		)
		.requiredOption("--claim-id <id>", "认领 ID（迁出卡的横幅与对方的 claim-status 里都有）。")
		.option("--project-path <path>", "任务所在的本机项目；省略时按当前目录解析。")
		.action(
			async (options: { claimId: string; projectPath?: string }) =>
				await deps.run(async () => {
					const workspaceId = await deps.resolveWorkspace(options.projectPath);
					const response = await deps
						.createClient(workspaceId)
						.taskPeerRelease.cancelAsOwningUser.mutate({ claimId: options.claimId });
					return { ok: response.outcome === "aborted", ...response };
				}),
		);

	task
		.command("claim-import-capsule")
		.description(
			"面向源机突然彻底断连的高保真离线冷导入（策略 A）：校验并解包 Task Capsule v1，直接还原原 Stage、工作树、Plan、原生会话绑定与暂存区；强制写入续接保护且绝不自动启动 Agent，后台等待源机重连合龙。",
		)
		.requiredOption("--capsule-path <path>", "本地 Task Capsule v1 目录或单文件归档路径。")
		.option("--expected-manifest-sha256 <sha>", "可选的外层 manifestSha256 校验值。")
		.option("--claim-id <uuid>", "可选的幂等认领 ID。")
		.option("--target-project-path <path>", "目标本机项目路径；省略时按当前目录解析。")
		.option("--no-reconcile", "关闭后台源设备重连合龙监听（默认开启）。")
		.option("--keep-source-permission-mode", "保留来源卡更宽的权限档位（需同时附授权参数）。", false)
		.option("--authorization-user-quote <text>", "保留更宽权限档位的用户授权原话。")
		.option("--authorization-source-reference <text>", "保留更宽权限档位的授权来源引用。")
		.option("--project-registration-user-quote <text>", "随导入显式登记未登记本地仓库的用户授权原话。")
		.option("--project-registration-source-reference <text>", "随导入显式登记未登记本地仓库的授权来源引用。")
		.action(
			async (options: {
				capsulePath: string;
				expectedManifestSha256?: string;
				claimId?: string;
				targetProjectPath?: string;
				reconcile?: boolean;
				keepSourcePermissionMode?: boolean;
				authorizationUserQuote?: string;
				authorizationSourceReference?: string;
				projectRegistrationUserQuote?: string;
				projectRegistrationSourceReference?: string;
			}) =>
				await deps.run(async () => {
					const client = deps.createClient(null);
					const hasPermissionAuth =
						Boolean(options.authorizationUserQuote?.trim()) &&
						Boolean(options.authorizationSourceReference?.trim());
					if (options.keepSourcePermissionMode && !hasPermissionAuth) {
						throw new Error(
							"--keep-source-permission-mode 须同时提供 --authorization-user-quote 与 --authorization-source-reference。",
						);
					}
					const hasRegAuth =
						Boolean(options.projectRegistrationUserQuote?.trim()) &&
						Boolean(options.projectRegistrationSourceReference?.trim());
					let targetFields: PeerTaskClaimStartTargetFields;
					try {
						targetFields = { targetWorkspaceId: await deps.resolveWorkspace(options.targetProjectPath) };
					} catch (resolveError) {
						if (!options.targetProjectPath) throw resolveError;
						const registration = await client.projects.previewAdd
							.query({ path: resolveProjectInputPath(options.targetProjectPath, process.cwd()) })
							.catch(() => null);
						if (!registration) throw resolveError;
						if (registration.registeredWorkspaceId) {
							targetFields = { targetWorkspaceId: registration.registeredWorkspaceId };
						} else if (hasRegAuth) {
							targetFields = {
								targetProjectRegistration: {
									kind: "register_local_repository",
									repositoryPath: registration.path,
									previewFingerprint: registration.previewFingerprint,
								},
								targetProjectRegistrationAuthorization: {
									userQuote: options.projectRegistrationUserQuote as string,
									sourceReference: options.projectRegistrationSourceReference as string,
								},
							};
						} else {
							throw new Error(
								`目标仓库 ${registration.path} 尚未在本机登记；请先显式登记或同时提供 --project-registration-user-quote 与 --project-registration-source-reference。`,
							);
						}
					}
					const response = await client.peerTaskClaim.importOfflineCapsule.mutate({
						capsulePath: resolve(options.capsulePath),
						...(options.expectedManifestSha256 ? { expectedManifestSha256: options.expectedManifestSha256 } : {}),
						...(options.claimId ? { claimId: options.claimId } : {}),
						...targetFields,
						keepSourceAgentPermissionMode: options.keepSourcePermissionMode === true,
						...(hasPermissionAuth
							? {
									agentPermissionModeAuthorization: {
										userQuote: options.authorizationUserQuote as string,
										sourceReference: options.authorizationSourceReference as string,
									},
								}
							: {}),
						enableSourceReconciliation: options.reconcile !== false,
					});
					return { ok: true, ...response };
				}),
		);

	task
		.command("claim-sync-tombstones")
		.description(
			"将本机已移入 Done 或已永久删除的跨实例认领卡终态批量追补同步给来源实例，消除旧设备上的 Review 幽灵卡。",
		)
		.option("--claim-id <uuid>", "只同步指定的认领 ID（可重复传入）。", collect, [])
		.option("--from-instance <name-or-id>", "只同步发往指定来源实例的记录。")
		.action(
			async (options: { claimId: string[]; fromInstance?: string }) =>
				await deps.run(async () => {
					const sourcePeerInstanceId = options.fromInstance
						? await resolvePairedPeerInstanceId(deps, options.fromInstance)
						: undefined;
					const response = await deps.createClient(null).peerTaskClaim.syncTerminalStatesToSources.mutate({
						...(options.claimId.length > 0 ? { claimIds: options.claimId } : {}),
						...(sourcePeerInstanceId ? { sourcePeerInstanceId } : {}),
					});
					return { ok: true, ...response };
				}),
		);
}
