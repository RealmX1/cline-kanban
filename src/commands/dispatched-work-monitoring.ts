// `kanban monitoring`：查看「派出工作的监控」发现的事、每条规则的成绩单，以及监控自己是否在跑。
//
// 查询优先问运行时；运行时不在线时直接读监控的存储文件并标明来源——监控和运行时同在一个进程里，
// 运行时不响应时，正是最需要看到心跳停在哪一刻的时候。
// 唯一的写动作是 `items judge`（给一条发现判真假），它只经运行时接口，运行时不在线就失败，不直接改文件。

import { TRPCClientError } from "@trpc/client";
import type { Command } from "commander";
import {
	filterPendingItemsForListing,
	type GetMonitoringPendingItemResponse,
	type ListMonitoringPendingItemsRequest,
	type ListMonitoringPendingItemsResponse,
	type MonitoringScorecardResponse,
	type MonitoringStatusResponse,
} from "../dispatched-work-monitoring/monitoring-api-contract";
import {
	createDispatchedWorkMonitoringStore,
	type MonitoringHeartbeat,
} from "../dispatched-work-monitoring/monitoring-store";
import type { PendingItem } from "../dispatched-work-monitoring/pending-item";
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
		subject: item.subject.taskId ? { workspaceId: item.subject.workspaceId, taskId: item.subject.taskId } : null,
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
}
