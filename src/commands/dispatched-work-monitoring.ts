// `kanban monitoring`：查看「派出工作的监控」发现的事、每条规则的成绩单，以及监控自己是否在跑。
//
// 查询优先问运行时；运行时不在线时直接读监控的存储文件并标明来源——监控和运行时同在一个进程里，
// 运行时不响应时，正是最需要看到心跳停在哪一刻的时候。
// 唯一的写动作是 `items judge`（给一条发现判真假），它只经运行时接口，运行时不在线就失败，不直接改文件。

import { resolve } from "node:path";
import { TRPCClientError } from "@trpc/client";
import type { Command } from "commander";
import {
	type AddMonitoringSupervisionSubscriptionRequest,
	filterPendingItemsForListing,
	type GetMonitoringPendingItemResponse,
	type ListMonitoringPendingItemsRequest,
	type ListMonitoringPendingItemsResponse,
	type ListMonitoringSupervisionSubscriptionsRequest,
	type ListMonitoringSupervisionSubscriptionsResponse,
	type MonitoringScorecardResponse,
	type MonitoringStatusResponse,
	type RemoveMonitoringSupervisionSubscriptionRequest,
} from "../dispatched-work-monitoring/monitoring-api-contract";
import {
	createDispatchedWorkMonitoringStore,
	type MonitoringHeartbeat,
} from "../dispatched-work-monitoring/monitoring-store";
import type { PendingItem } from "../dispatched-work-monitoring/pending-item";
import {
	filterMonitoringSubscriptions,
	readMonitoringSubscriptions,
} from "../dispatched-work-monitoring/subscriptions";
import { createRuntimeTrpcClient, printJson } from "./task";

const RUNTIME_QUERY_TIMEOUT_MS = 10_000;

type QuerySource = "runtime" | "store_file_fallback";

function shouldFallBackToStoreFile(error: unknown): boolean {
	// 权限拒绝与输入错误不走离线回落，避免把真正的门禁错误伪装成运行时不在线。
	return !(
		error instanceof TRPCClientError && ["UNAUTHORIZED", "FORBIDDEN", "BAD_REQUEST"].includes(error.data?.code)
	);
}

function createClient() {
	return createRuntimeTrpcClient(null, {
		requestTimeoutMs: RUNTIME_QUERY_TIMEOUT_MS,
		retryWhileKanbanRuntimeRestarts: false,
	});
}

/** 列表默认只给判断所需的字段；完整条目用 --verbose 或 items get。 */
function compactPendingItem(item: PendingItem) {
	return {
		id: item.id,
		headline: item.headline,
		category: item.category,
		confidence: item.confidence,
		status: item.status,
		subject: item.subject.workspaceId ? { workspaceId: item.subject.workspaceId, taskId: item.subject.taskId } : null,
		source: item.source.kind === "rule" ? item.source.ruleId : `patrol:${item.source.patrolRunId}`,
		detectedAt: new Date(item.detectedAt).toISOString(),
		earliestSignAt: new Date(item.earliestSignAt).toISOString(),
		detectionDelayMinutes: Math.round((item.detectedAt - item.earliestSignAt) / 60_000),
		occurrenceCount: item.occurrenceCount,
		waitingOn: item.waitingOn,
		temporaryAction: item.temporaryAction.state === "none" ? "未处置" : item.temporaryAction.description,
		verdict: item.verdict?.verdict ?? null,
		suggestedNextStep: item.suggestedNextStep,
	};
}

export async function queryMonitoringStatusForCli(dependencies: {
	queryRuntime: () => Promise<MonitoringStatusResponse>;
	now?: () => number;
}): Promise<
	| ({ ok: true; querySource: "runtime" } & MonitoringStatusResponse)
	| {
			ok: true;
			querySource: "store_file_fallback";
			runtimeReachable: false;
			heartbeat: MonitoringHeartbeat | null;
			/** 心跳距现在多久；没有心跳文件为 null。 */
			heartbeatAgeMs: number | null;
			unresolvedPendingItemCount: number;
			storageDirectory: string;
	  }
> {
	try {
		return { ok: true, querySource: "runtime", ...(await dependencies.queryRuntime()) };
	} catch (error) {
		if (!shouldFallBackToStoreFile(error)) {
			throw error;
		}
		const store = createDispatchedWorkMonitoringStore();
		const [heartbeat, items] = await Promise.all([
			store.readHeartbeat(),
			store.readPendingItems({ asNonWriter: true }),
		]);
		return {
			ok: true,
			querySource: "store_file_fallback",
			runtimeReachable: false,
			heartbeat,
			heartbeatAgeMs: heartbeat ? (dependencies.now ?? Date.now)() - heartbeat.lastTickAt : null,
			unresolvedPendingItemCount: items.filter((item) => item.status !== "closed").length,
			storageDirectory: store.directory,
		};
	}
}

export async function queryMonitoringPendingItemsForCli(
	request: ListMonitoringPendingItemsRequest,
	dependencies: {
		queryRuntime: (input: ListMonitoringPendingItemsRequest) => Promise<ListMonitoringPendingItemsResponse>;
	},
): Promise<ListMonitoringPendingItemsResponse & { querySource: QuerySource }> {
	try {
		return { ...(await dependencies.queryRuntime(request)), querySource: "runtime" };
	} catch (error) {
		if (!shouldFallBackToStoreFile(error)) {
			throw error;
		}
		const items = await createDispatchedWorkMonitoringStore().readPendingItems({ asNonWriter: true });
		return { ...filterPendingItemsForListing(items, request), querySource: "store_file_fallback" };
	}
}

export async function queryMonitoringPendingItemForCli(
	id: string,
	dependencies: { queryRuntime: (input: { id: string }) => Promise<GetMonitoringPendingItemResponse> },
): Promise<GetMonitoringPendingItemResponse & { querySource: QuerySource }> {
	try {
		return { ...(await dependencies.queryRuntime({ id })), querySource: "runtime" };
	} catch (error) {
		if (!shouldFallBackToStoreFile(error)) {
			throw error;
		}
		const items = await createDispatchedWorkMonitoringStore().readPendingItems({ asNonWriter: true });
		return { item: items.find((item) => item.id === id) ?? null, querySource: "store_file_fallback" };
	}
}

export async function queryMonitoringSubscriptionsForCli(
	request: ListMonitoringSupervisionSubscriptionsRequest,
	dependencies: {
		queryRuntime: (
			input: ListMonitoringSupervisionSubscriptionsRequest,
		) => Promise<ListMonitoringSupervisionSubscriptionsResponse>;
	},
): Promise<ListMonitoringSupervisionSubscriptionsResponse & { querySource: QuerySource }> {
	try {
		return { ...(await dependencies.queryRuntime(request)), querySource: "runtime" };
	} catch (error) {
		if (!shouldFallBackToStoreFile(error)) {
			throw error;
		}
		if (request.recipientProjectPath || request.targetProjectPath) {
			throw new Error("运行时不在线时无法按路径解析项目，请改用 --recipient-project / --project 指定 workspaceId。");
		}
		const doc = await readMonitoringSubscriptions(createDispatchedWorkMonitoringStore().directory);
		return {
			subscriptions: filterMonitoringSubscriptions(doc.subscriptions, {
				recipientWorkspaceId: request.recipientWorkspaceId,
				recipientTaskId: request.recipientTaskId,
				recipientConversationSessionId: request.recipientConversationSessionId,
				targetWorkspaceId: request.targetWorkspaceId,
				targetTaskId: request.targetTaskId,
				scopeKind: request.scopeKind,
			}),
			querySource: "store_file_fallback",
		};
	}
}

export function resolveMonitoringRecipientFromCliOptions(options: {
	recipientProject?: string;
	recipientProjectPath?: string;
	recipientTaskId?: string;
	recipientSessionId?: string;
}): { workspaceId?: string; projectPath?: string; taskId: string; conversationSessionId: string } {
	const hasAnyExplicit = Boolean(
		options.recipientProject || options.recipientProjectPath || options.recipientTaskId || options.recipientSessionId,
	);
	if (!hasAnyExplicit) {
		const taskId = process.env.KANBAN_TASK_ID?.trim();
		const projectPath = process.env.KANBAN_PROJECT_PATH?.trim();
		const conversationSessionId = process.env.KANBAN_TASK_CONVERSATION_SESSION_ID?.trim();
		if (!taskId || !projectPath || !conversationSessionId) {
			throw new Error(
				"缺少接收摘要的监督会话身份：请在任务会话内调用，或显式提供 --recipient-task-id、--recipient-session-id 与 --recipient-project / --recipient-project-path（不会从 cwd 推测）。",
			);
		}
		return { projectPath: resolve(projectPath), taskId, conversationSessionId };
	}
	const taskId = options.recipientTaskId?.trim();
	const conversationSessionId = options.recipientSessionId?.trim();
	const workspaceId = options.recipientProject?.trim();
	const projectPath = options.recipientProjectPath?.trim() ? resolve(options.recipientProjectPath.trim()) : undefined;
	if (!taskId || !conversationSessionId || (!workspaceId && !projectPath)) {
		throw new Error(
			"显式指定监督收件会话时，必须同时提供 --recipient-task-id、--recipient-session-id 以及 --recipient-project 或 --recipient-project-path。",
		);
	}
	return {
		...(workspaceId ? { workspaceId } : {}),
		...(projectPath ? { projectPath } : {}),
		taskId,
		conversationSessionId,
	};
}

export function resolveMonitoringSubscriptionScopeFromCliOptions(options: {
	taskId?: string;
	project?: string;
	projectPath?: string;
	createdByTask?: string;
	createdByCurrentTask?: boolean;
	creatorProject?: string;
	creatorProjectPath?: string;
	creatorSessionId?: string;
	targetProject?: string;
	targetProjectPath?: string;
}): AddMonitoringSupervisionSubscriptionRequest["scope"] {
	const modes = [
		Boolean(options.taskId),
		Boolean(options.createdByTask),
		Boolean(options.createdByCurrentTask),
	].filter(Boolean).length;
	if (modes !== 1) {
		throw new Error("必须且只能指定一种监督范围：--task-id、--created-by-task 或 --created-by-current-task。");
	}
	const resolvePathOption = (value?: string) => (value?.trim() ? resolve(value.trim()) : undefined);
	if (options.taskId) {
		if (
			options.creatorProject ||
			options.creatorProjectPath ||
			options.creatorSessionId ||
			options.targetProject ||
			options.targetProjectPath
		) {
			throw new Error(
				"使用 --task-id 监督单张任务卡时，不能同时传 --creator-project* / --creator-session-id / --target-project*；请用 --project 或 --project-path 指定任务所属项目。",
			);
		}
		const projectPath = resolvePathOption(options.projectPath);
		return {
			kind: "task",
			...(options.project ? { workspaceId: options.project.trim() } : {}),
			...(projectPath ? { projectPath } : {}),
			taskId: options.taskId.trim(),
		};
	}
	if (options.project || options.projectPath) {
		throw new Error(
			"使用 --created-by-task 或 --created-by-current-task 时，请用 --target-project / --target-project-path 限定目标项目，不要传 --project / --project-path。",
		);
	}
	const targetProjectPath = resolvePathOption(options.targetProjectPath);
	if (options.createdByCurrentTask) {
		if (options.creatorProject || options.creatorProjectPath) {
			throw new Error("使用 --created-by-current-task 时不能同时传 --creator-project 或 --creator-project-path。");
		}
		const creatorTaskId = process.env.KANBAN_TASK_ID?.trim();
		const creatorProjectPath = process.env.KANBAN_PROJECT_PATH?.trim();
		if (!creatorTaskId || !creatorProjectPath) {
			throw new Error(
				"--created-by-current-task 只能在绑定了 KANBAN_TASK_ID 与 KANBAN_PROJECT_PATH 的任务会话中使用。",
			);
		}
		return {
			kind: "created_by_task",
			creatorProjectPath: resolve(creatorProjectPath),
			creatorTaskId,
			...(options.creatorSessionId ? { creatorConversationSessionId: options.creatorSessionId.trim() } : {}),
			...(options.targetProject ? { targetWorkspaceId: options.targetProject.trim() } : {}),
			...(targetProjectPath ? { targetProjectPath } : {}),
		};
	}
	const creatorProjectPath = resolvePathOption(options.creatorProjectPath);
	return {
		kind: "created_by_task",
		...(options.creatorProject ? { creatorWorkspaceId: options.creatorProject.trim() } : {}),
		...(creatorProjectPath ? { creatorProjectPath } : {}),
		creatorTaskId: (options.createdByTask ?? "").trim(),
		...(options.creatorSessionId ? { creatorConversationSessionId: options.creatorSessionId.trim() } : {}),
		...(options.targetProject ? { targetWorkspaceId: options.targetProject.trim() } : {}),
		...(targetProjectPath ? { targetProjectPath } : {}),
	};
}

export function buildRemoveMonitoringSubscriptionRequestFromCliOptions(options: {
	id?: string;
	recipientProject?: string;
	recipientProjectPath?: string;
	recipientTaskId?: string;
	recipientSessionId?: string;
	allForRecipient?: boolean;
	taskId?: string;
	project?: string;
	projectPath?: string;
	createdByCurrentTask?: boolean;
	createdByTask?: string;
	creatorProject?: string;
	creatorProjectPath?: string;
	creatorSessionId?: string;
	targetProject?: string;
	targetProjectPath?: string;
}): RemoveMonitoringSupervisionSubscriptionRequest {
	const hasAnyScopeFilterFlags = Boolean(
		options.taskId ||
			options.createdByCurrentTask ||
			options.createdByTask ||
			options.project ||
			options.projectPath ||
			options.creatorProject ||
			options.creatorProjectPath ||
			options.creatorSessionId ||
			options.targetProject ||
			options.targetProjectPath,
	);
	const hasRecipientFlags = Boolean(
		options.recipientProject || options.recipientProjectPath || options.recipientTaskId || options.recipientSessionId,
	);
	if (options.id) {
		if (options.allForRecipient || hasAnyScopeFilterFlags || hasRecipientFlags) {
			throw new Error("--id 与按收件会话/范围取消的参数互斥，请只传其中一种方式。");
		}
		return { id: options.id.trim() };
	}
	const recipient = resolveMonitoringRecipientFromCliOptions(options);
	if (options.allForRecipient) {
		if (hasAnyScopeFilterFlags) {
			throw new Error("--all-for-recipient 不能与任务、项目或创建会话筛选参数同时使用。");
		}
		return { recipient, allForRecipient: true };
	}
	const scope = resolveMonitoringSubscriptionScopeFromCliOptions(options);
	return { recipient, scope };
}

async function runMonitoringCommand(operation: () => Promise<unknown>): Promise<void> {
	try {
		printJson(await operation());
	} catch (error) {
		printJson({ ok: false, error: error instanceof Error ? error.message : String(error) });
		process.exitCode = 1;
	}
}

export function registerDispatchedWorkMonitoringCommand(program: Command): void {
	const monitoring = program
		.command("monitoring")
		.description("查看「派出工作的监控」：发现的事、每条规则的成绩单、监控自己是否在跑。");

	monitoring
		.command("status")
		.description("监控循环的心跳、最近一拍的结果与没读到的范围；运行时不在线时直接读心跳文件。")
		.action(async () => {
			await runMonitoringCommand(() =>
				queryMonitoringStatusForCli({
					queryRuntime: () => createClient().dispatchedWorkMonitoring.getStatus.query(),
				}),
			);
		});

	const items = monitoring.command("items").description("监控发现的待处理的事。");
	items
		.command("list")
		.description("列出发现的事，最近发现的在前；默认只列还没关闭的。")
		.option("--status <status>", "unresolved（默认）| closed | all。", "unresolved")
		.option("--rule <ruleId>", "只看某条规则报的。")
		.option("--project <workspaceId>", "只看某个项目的卡。")
		.option("--task-id <id>", "只看某张卡。")
		.option("--limit <count>", "最多返回多少条（1–500）。", "50")
		.option("--verbose", "输出完整条目（默认只给判断所需的字段）。")
		.action(
			async (options: {
				status: string;
				rule?: string;
				project?: string;
				taskId?: string;
				limit: string;
				verbose?: boolean;
			}) => {
				await runMonitoringCommand(async () => {
					if (options.status !== "unresolved" && options.status !== "closed" && options.status !== "all") {
						throw new Error("--status 只能是 unresolved、closed 或 all。");
					}
					const response = await queryMonitoringPendingItemsForCli(
						{
							status: options.status,
							limit: Number(options.limit),
							...(options.rule ? { ruleId: options.rule } : {}),
							...(options.project ? { workspaceId: options.project } : {}),
							...(options.taskId ? { taskId: options.taskId } : {}),
						},
						{ queryRuntime: (input) => createClient().dispatchedWorkMonitoring.listPendingItems.query(input) },
					);
					return {
						ok: true,
						querySource: response.querySource,
						totalCount: response.totalCount,
						items: options.verbose ? response.items : response.items.map(compactPendingItem),
					};
				});
			},
		);
	items
		.command("get")
		.description("按编号看一条发现的完整内容（证据、事实、关闭依据）。")
		.requiredOption("--id <id>", "条目编号。")
		.action(async (options: { id: string }) => {
			await runMonitoringCommand(async () => {
				const response = await queryMonitoringPendingItemForCli(options.id, {
					queryRuntime: (input) => createClient().dispatchedWorkMonitoring.getPendingItem.query(input),
				});
				if (!response.item) {
					throw new Error(`没有编号为 ${options.id} 的条目。`);
				}
				return { ok: true, querySource: response.querySource, item: response.item };
			});
		});

	items
		.command("judge")
		.description("给一条发现判「确有其事」或「误报」，计入对应规则的成绩单；可以改判，也可以在条目自动关闭后补判。")
		.requiredOption("--id <id>", "条目编号。")
		.requiredOption("--verdict <verdict>", "real（确有其事）| false-alarm（误报，条目就此关闭）。")
		.option("--note <text>", "一句话说明依据（不超过 500 字，不写额度或用量）。")
		.option("--judged-by <who>", "human | task-agent。默认：在任务会话里调用记为 task-agent，否则记为 human。")
		.action(async (options: { id: string; verdict: string; note?: string; judgedBy?: string }) => {
			await runMonitoringCommand(async () => {
				if (options.verdict !== "real" && options.verdict !== "false-alarm") {
					throw new Error("--verdict 只能是 real 或 false-alarm。");
				}
				if (options.judgedBy !== undefined && options.judgedBy !== "human" && options.judgedBy !== "task-agent") {
					throw new Error("--judged-by 只能是 human 或 task-agent。");
				}
				const judgedBy =
					options.judgedBy === "human"
						? "human"
						: options.judgedBy === "task-agent" || process.env.KANBAN_TASK_ID?.trim()
							? "task_agent"
							: "human";
				const response = await createClient().dispatchedWorkMonitoring.judgePendingItem.mutate({
					id: options.id,
					verdict: options.verdict === "real" ? "real" : "false_alarm",
					judgedBy,
					note: options.note?.trim() || null,
				});
				if (!response.item) {
					throw new Error(`没有编号为 ${options.id} 的条目。`);
				}
				return { ok: true, item: response.item };
			});
		});

	monitoring
		.command("scorecard")
		.description("每条规则的成绩单（来自哪次事故、报过几次、属实与误报、平均晚发现多久）与每拍耗时。")
		.action(async () => {
			await runMonitoringCommand(async () => {
				const scorecard: MonitoringScorecardResponse =
					await createClient().dispatchedWorkMonitoring.getScorecard.query();
				return { ok: true, ...scorecard, since: new Date(scorecard.since).toISOString() };
			});
		});

	const subscriptions = monitoring
		.command("subscriptions")
		.description("显式登记、查询与取消工作监控的监督通知订阅；建卡默认不订阅。");

	subscriptions
		.command("list")
		.description("列出当前有效的监督订阅；运行时不在线时可直接读订阅文件。")
		.option("--recipient-project <workspaceId>", "按收件监督会话所属项目（workspaceId）筛选。")
		.option("--recipient-project-path <path>", "按收件监督会话所属已登记主仓路径筛选。")
		.option("--recipient-task-id <id>", "按收件监督会话所属任务 ID 筛选。")
		.option("--recipient-session-id <sessionId>", "按收件监督会话 ID 筛选。")
		.option("--project <workspaceId>", "按被监督范围的项目（workspaceId）筛选。")
		.option("--project-path <path>", "按被监督范围的已登记主仓路径筛选。")
		.option("--task-id <id>", "按被监督任务 ID（或创建方任务 ID）筛选。")
		.option("--scope-kind <kind>", "按范围类型筛选：task | created_by_task。")
		.action(
			async (options: {
				recipientProject?: string;
				recipientProjectPath?: string;
				recipientTaskId?: string;
				recipientSessionId?: string;
				project?: string;
				projectPath?: string;
				taskId?: string;
				scopeKind?: string;
			}) => {
				await runMonitoringCommand(async () => {
					if (
						options.scopeKind !== undefined &&
						options.scopeKind !== "task" &&
						options.scopeKind !== "created_by_task"
					) {
						throw new Error("--scope-kind 只能是 task 或 created_by_task。");
					}
					const response = await queryMonitoringSubscriptionsForCli(
						{
							...(options.recipientProject ? { recipientWorkspaceId: options.recipientProject.trim() } : {}),
							...(options.recipientProjectPath
								? { recipientProjectPath: resolve(options.recipientProjectPath.trim()) }
								: {}),
							...(options.recipientTaskId ? { recipientTaskId: options.recipientTaskId.trim() } : {}),
							...(options.recipientSessionId
								? { recipientConversationSessionId: options.recipientSessionId.trim() }
								: {}),
							...(options.project ? { targetWorkspaceId: options.project.trim() } : {}),
							...(options.projectPath ? { targetProjectPath: resolve(options.projectPath.trim()) } : {}),
							...(options.taskId ? { targetTaskId: options.taskId.trim() } : {}),
							...(options.scopeKind ? { scopeKind: options.scopeKind } : {}),
						},
						{
							queryRuntime: (input) =>
								createClient().dispatchedWorkMonitoring.listSupervisionSubscriptions.query(input),
						},
					);
					return { ok: true, ...response };
				});
			},
		);

	subscriptions
		.command("add")
		.description("显式登记一条监督订阅：说明监督哪些任务、把监控摘要发给哪个会话。")
		.option("--recipient-project <workspaceId>", "接收摘要会话所属项目（workspaceId）；默认当前任务会话。")
		.option("--recipient-project-path <path>", "接收摘要会话所属主仓路径；默认当前任务会话。")
		.option("--recipient-task-id <id>", "接收摘要会话所属任务 ID；默认当前任务会话。")
		.option("--recipient-session-id <sessionId>", "接收摘要的具体会话 ID（主会话或侧会话）；默认当前任务会话。")
		.option("--task-id <id>", "监督指定的单张任务卡（与 --created-by-* 互斥）。")
		.option("--project <workspaceId>", "配合 --task-id 使用：被监督任务所属项目（默认同收件项目）。")
		.option("--project-path <path>", "配合 --task-id 使用：被监督任务所属主仓路径。")
		.option("--created-by-current-task", "监督当前任务（KANBAN_TASK_ID）创建的本机任务（与 --task-id 互斥）。")
		.option("--created-by-task <id>", "监督指定创建方任务创建的本机任务（与 --task-id 互斥）。")
		.option("--creator-project <workspaceId>", "配合 --created-by-task 使用：创建方任务所属项目（默认同收件项目）。")
		.option("--creator-project-path <path>", "配合 --created-by-task 使用：创建方任务所属主仓路径。")
		.option("--creator-session-id <sessionId>", "配合 --created-by-* 使用：只匹配该创建会话建出的任务。")
		.option("--target-project <workspaceId>", "配合 --created-by-* 使用：只匹配落在指定项目的任务。")
		.option("--target-project-path <path>", "配合 --created-by-* 使用：只匹配落在指定主仓路径的任务。")
		.option("--note <text>", "可选说明（不超过 200 字，不写额度或用量）。")
		.action(
			async (options: {
				recipientProject?: string;
				recipientProjectPath?: string;
				recipientTaskId?: string;
				recipientSessionId?: string;
				taskId?: string;
				project?: string;
				projectPath?: string;
				createdByCurrentTask?: boolean;
				createdByTask?: string;
				creatorProject?: string;
				creatorProjectPath?: string;
				creatorSessionId?: string;
				targetProject?: string;
				targetProjectPath?: string;
				note?: string;
			}) => {
				await runMonitoringCommand(async () => {
					const recipient = resolveMonitoringRecipientFromCliOptions(options);
					const scope = resolveMonitoringSubscriptionScopeFromCliOptions(options);
					const response = await createClient().dispatchedWorkMonitoring.addSupervisionSubscription.mutate({
						recipient,
						scope,
						note: options.note?.trim() || null,
					});
					return { ok: true, ...response };
				});
			},
		);

	subscriptions
		.command("remove")
		.description("取消一条或一组监督订阅，并立即拦截尚未发出的监控摘要。")
		.option("--id <subscriptionId>", "按订阅 ID 精确取消（与范围参数互斥）。")
		.option("--recipient-project <workspaceId>", "按收件会话取消时所属项目（workspaceId）；默认当前任务会话。")
		.option("--recipient-project-path <path>", "按收件会话取消时所属主仓路径；默认当前任务会话。")
		.option("--recipient-task-id <id>", "按收件会话取消时所属任务 ID；默认当前任务会话。")
		.option("--recipient-session-id <sessionId>", "按收件会话取消时的会话 ID；默认当前任务会话。")
		.option("--all-for-recipient", "取消该收件会话名下的全部监督订阅。")
		.option("--task-id <id>", "取消该收件会话对指定任务卡的监督订阅。")
		.option("--project <workspaceId>", "配合 --task-id 使用：被监督任务所属项目。")
		.option("--project-path <path>", "配合 --task-id 使用：被监督任务所属主仓路径。")
		.option("--created-by-current-task", "取消该收件会话对当前任务创建卡的监督订阅。")
		.option("--created-by-task <id>", "取消该收件会话对指定创建方任务创建卡的监督订阅。")
		.option("--creator-project <workspaceId>", "配合 --created-by-task 使用：创建方任务所属项目。")
		.option("--creator-project-path <path>", "配合 --created-by-task 使用：创建方任务所属主仓路径。")
		.option("--creator-session-id <sessionId>", "配合 --created-by-* 使用：按创建会话 ID 筛选。")
		.option("--target-project <workspaceId>", "配合 --created-by-* 使用：按目标项目 workspaceId 筛选。")
		.option("--target-project-path <path>", "配合 --created-by-* 使用：按目标项目路径筛选。")
		.action(
			async (options: {
				id?: string;
				recipientProject?: string;
				recipientProjectPath?: string;
				recipientTaskId?: string;
				recipientSessionId?: string;
				allForRecipient?: boolean;
				taskId?: string;
				project?: string;
				projectPath?: string;
				createdByCurrentTask?: boolean;
				createdByTask?: string;
				creatorProject?: string;
				creatorProjectPath?: string;
				creatorSessionId?: string;
				targetProject?: string;
				targetProjectPath?: string;
			}) => {
				await runMonitoringCommand(async () => {
					const payload = buildRemoveMonitoringSubscriptionRequestFromCliOptions(options);
					const response =
						await createClient().dispatchedWorkMonitoring.removeSupervisionSubscription.mutate(payload);
					return { ok: true, ...response };
				});
			},
		);
}
