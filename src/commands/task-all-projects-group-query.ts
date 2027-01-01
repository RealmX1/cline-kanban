import type { Command } from "commander";
import {
	ALL_PROJECTS_TASK_QUERY_GROUPS,
	type AllProjectsTaskQueryGroup,
	buildAllProjectsTaskGroupQueryResult,
} from "../core/all-projects-task-group-query";
import {
	type RuntimeAllProjectsTaskGroupQueryRequest,
	type RuntimeAllProjectsTaskGroupQuerySnapshot,
	type RuntimeBoardColumnId,
	type RuntimeTaskEstimatedCostBatchRequest,
	type RuntimeTaskEstimatedCostBatchResponse,
	runtimeAllProjectsTaskGroupQuerySnapshotSchema,
} from "../core/api-contract";
import { resolveCliTrpcTimeoutMs, safeErrorMessage, safeStringify } from "../core/cli-process-guards";
import { type TaskClosureOutcome, taskClosureOutcomeSchema } from "../core/task-closure-contract";
import {
	AllProjectsTaskGroupQueryRuntimeCompatibilityError,
	runAllProjectsTaskGroupMonitor,
} from "./all-projects-task-group-monitor";
import type { DeploymentLookup } from "./task-deployment";
import {
	addTaskEstimatedCostCliOptions,
	attachEstimatedCostToAllProjectsQueryResult,
	resolveTaskEstimatedCostCliRequest,
	type TaskEstimatedCostCliFlagOptions,
} from "./task-estimated-cost-cli-options";

interface TaskGroupQueryCommandOptions extends TaskEstimatedCostCliFlagOptions {
	allProjects?: boolean;
	closureOutcome?: TaskClosureOutcome;
	projectPath?: string;
	column?: RuntimeBoardColumnId;
	group?: AllProjectsTaskQueryGroup;
	query?: string;
	recentDays?: 7 | 30;
	intervalMs?: number;
	exitWhenEmpty?: boolean;
	includeMovedOut?: boolean;
	includeDeployment?: boolean;
	targetInstance?: string;
	summary?: boolean;
	verbose?: boolean;
}

interface TaskGroupQueryCommandDependencies {
	lookupDeployment?: DeploymentLookup;
	querySnapshot: (
		request: RuntimeAllProjectsTaskGroupQueryRequest,
		signal: AbortSignal,
	) => Promise<RuntimeAllProjectsTaskGroupQuerySnapshot>;
	queryEstimatedCostBatch?: (
		request: RuntimeTaskEstimatedCostBatchRequest,
		signal: AbortSignal,
	) => Promise<RuntimeTaskEstimatedCostBatchResponse>;
	listSingleProjectTasks: (input: {
		projectPath?: string;
		column?: RuntimeBoardColumnId;
		closureOutcome?: TaskClosureOutcome;
		includeMovedOut?: boolean;
		includeDeployment?: boolean;
		targetInstance?: string;
		summary?: boolean;
		verbose?: boolean;
		includeEstimatedCost?: boolean;
		estimatedCostWindowMinutes?: number;
	}) => Promise<Record<string, unknown>>;
	runTaskCommand: (handler: () => Promise<Record<string, unknown>>) => Promise<void>;
}

function parseQueryGroup(value: string): AllProjectsTaskQueryGroup {
	const group = ALL_PROJECTS_TASK_QUERY_GROUPS.find((candidate) => candidate === value);
	if (!group) throw new Error(`--group 必须为 ${ALL_PROJECTS_TASK_QUERY_GROUPS.join(" | ")}`);
	return group;
}

function parseQueryColumn(value: string): RuntimeBoardColumnId {
	const normalizedColumn = value === "done" ? "trash" : value;
	if (
		normalizedColumn === "backlog" ||
		normalizedColumn === "in_progress" ||
		normalizedColumn === "review" ||
		normalizedColumn === "validation" ||
		normalizedColumn === "trash"
	)
		return normalizedColumn;
	throw new Error("--column 必须为 backlog | in_progress | review | validation | done | trash");
}

function parseRecentDays(value: string): 7 | 30 {
	if (value === "7") return 7;
	if (value === "30") return 30;
	throw new Error("--recent-days 必须为 7 或 30");
}

function parseMonitorIntervalMs(value: string): number {
	const intervalMs = Number(value);
	if (!/^\d+$/u.test(value) || !Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 2_147_483_647)
		throw new Error("--interval-ms 必须为 1000 至 2147483647 的整数");
	return intervalMs;
}

function addTaskGroupQueryOptions(command: Command): Command {
	return addTaskEstimatedCostCliOptions(
		command
			.option("--closure-outcome <outcome>", "按结构化结案结果筛选。", (value: string) =>
				taskClosureOutcomeSchema.parse(value),
			)
			.option("--all-projects", "查询全部已注册项目，使用 All Projects 分组。")
			.option("--group <group>", `只查询 ${ALL_PROJECTS_TASK_QUERY_GROUPS.join(" | ")} 分组。`, parseQueryGroup)
			.option(
				"--query <text>",
				"按任务 ID、标题或副标题做不区分大小写的字面子串筛选。已启用热索引时，可用 task lookup --hot 按意图找卡。",
			)
			.option("--recent-days <days>", "Recent 时间窗：7 | 30；默认 7 天。", parseRecentDays)
			.option(
				"--column <column>",
				"筛选看板列：backlog | in_progress | review | validation | done | trash。",
				parseQueryColumn,
			),
	);
}

function validateQueryOptions(options: TaskGroupQueryCommandOptions, watch: boolean): void {
	if (options.allProjects && options.projectPath !== undefined)
		throw new Error("--all-projects 与 --project-path 互斥");
	if (options.allProjects && (options.summary || options.verbose))
		throw new Error("--summary / --verbose 仅用于单项目列表，与 --all-projects 互斥");
	if (options.summary && options.verbose) throw new Error("--summary 与 --verbose 互斥");
	if (
		!options.allProjects &&
		(watch || options.group !== undefined || options.query !== undefined || options.recentDays !== undefined)
	)
		throw new Error("全项目分组参数要求显式指定 --all-projects");
	if (options.query !== undefined && !options.query.trim()) throw new Error("--query 不能为空");
	if (options.exitWhenEmpty && !options.group)
		throw new Error("--exit-when-empty 要求指定 --group；空结果不代表任务全部 Done");
	resolveTaskEstimatedCostCliRequest(options);
}

function isMissingRuntimeProcedure(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("data" in error)) return false;
	return (
		typeof error.data === "object" && error.data !== null && "code" in error.data && error.data.code === "NOT_FOUND"
	);
}

async function readCompatibleSnapshot(
	dependencies: TaskGroupQueryCommandDependencies,
	recentDays: 7 | 30,
	signal: AbortSignal,
) {
	let snapshot: RuntimeAllProjectsTaskGroupQuerySnapshot;
	try {
		snapshot = await dependencies.querySnapshot({ recentDays }, signal);
	} catch (error) {
		if (isMissingRuntimeProcedure(error))
			throw new AllProjectsTaskGroupQueryRuntimeCompatibilityError(
				"运行实例不支持全项目任务组查询接口；需要包含此功能的 runtime 版本",
			);
		throw error;
	}
	const parsedSnapshot = runtimeAllProjectsTaskGroupQuerySnapshotSchema.safeParse(snapshot);
	if (!parsedSnapshot.success || parsedSnapshot.data.recentDays !== recentDays)
		throw new AllProjectsTaskGroupQueryRuntimeCompatibilityError(
			"运行实例返回的任务组快照缺少完整性信息或时间窗不匹配",
		);
	return parsedSnapshot.data;
}

async function writeMonitorJsonLine(event: unknown, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	let onAbort = () => {};
	try {
		await new Promise<void>((resolve, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			process.stdout.write(`${safeStringify(event)}\n`, (error) => {
				if (error) reject(error);
				else resolve();
			});
		});
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export function registerAllProjectsTaskGroupQueryCommands(
	task: Command,
	dependencies: TaskGroupQueryCommandDependencies,
): void {
	addTaskGroupQueryOptions(task.command("list").description("列出当前项目任务，或按 All Projects 分组查询全项目。"))
		.option("--project-path <path>", "项目主仓库路径；默认使用当前目录所属项目。")
		.option("--include-deployment", "附带当前部署覆盖。")
		.option("--target-instance <name|id>", "指定部署目标并附带覆盖，默认本机。")
		.option("--include-moved-out", "同时显示已迁出到其他设备的只读墓碑卡（默认隐藏）。")
		.option(
			"--summary",
			"单项目紧凑列表模式：省略每张任务的 prompt 与进展历史条目（与 --all-projects / --verbose 互斥）。",
		)
		.option("--verbose", "单项目完整输出：不裁剪 null 与冗余扩展结构（与 --all-projects / --summary 互斥）。")
		.action(async (options: TaskGroupQueryCommandOptions) =>
			dependencies.runTaskCommand(async () => {
				validateQueryOptions(options, false);
				const estimatedCostRequest = resolveTaskEstimatedCostCliRequest(options);
				if (!options.allProjects)
					return await dependencies.listSingleProjectTasks({
						projectPath: options.projectPath,
						column: options.column,
						closureOutcome: options.closureOutcome,
						includeDeployment: options.includeDeployment,
						targetInstance: options.targetInstance,
						...(options.includeMovedOut ? { includeMovedOut: true } : {}),
						...(options.summary ? { summary: true } : {}),
						...(options.verbose ? { verbose: true } : {}),
						...(estimatedCostRequest.includeEstimatedCost
							? {
									includeEstimatedCost: true,
									estimatedCostWindowMinutes: estimatedCostRequest.recentWindowMinutes,
								}
							: {}),
					});
				const signal = AbortSignal.timeout(resolveCliTrpcTimeoutMs());
				const snapshot = await readCompatibleSnapshot(dependencies, options.recentDays ?? 7, signal);
				const result = buildAllProjectsTaskGroupQueryResult(snapshot, options);
				if (!result.ok) process.exitCode = 1;
				const tasks = result.groups.flatMap((group) => group.tasks);
				const deploymentRead =
					(options.includeDeployment || options.targetInstance !== undefined) && dependencies.lookupDeployment
						? dependencies.lookupDeployment(tasks, { targetInstance: options.targetInstance, list: true })
						: null;
				const withCost = async () => {
					if (!estimatedCostRequest.includeEstimatedCost) return result;
					if (!dependencies.queryEstimatedCostBatch) {
						return attachEstimatedCostToAllProjectsQueryResult(
							result,
							null,
							"当前命令上下文未接入估算成本查询接口",
						);
					}
					try {
						const snapshotWorkspaceIds = [
							...new Set(snapshot.projects.map((project) => project.workspaceId).filter(Boolean)),
						].slice(0, 200);
						const batchResponse = await dependencies.queryEstimatedCostBatch(
							{
								workspaceIds: snapshotWorkspaceIds,
								recentWindowMinutes: estimatedCostRequest.recentWindowMinutes,
							},
							signal,
						);
						return attachEstimatedCostToAllProjectsQueryResult(result, batchResponse);
					} catch (error) {
						return attachEstimatedCostToAllProjectsQueryResult(result, null, safeErrorMessage(error));
					}
				};
				const [output, lookup] = await Promise.all([withCost(), deploymentRead]);
				if (lookup)
					for (const group of output.groups)
						for (const task of group.tasks) Object.assign(task, { deployment: lookup(task) });
				return output;
			}),
		);

	addTaskGroupQueryOptions(task.command("watch").description("持续观察全项目分组，以 NDJSON 输出；不启动或修改任务。"))
		.option("--interval-ms <milliseconds>", "正常查询间隔，最小 1000，默认 5000。", parseMonitorIntervalMs, 5_000)
		.option("--exit-when-empty", "所选分组筛选结果连续两次完整为空后退出；不代表任务完成。")
		.action(async (options: TaskGroupQueryCommandOptions) => {
			const controller = new AbortController();
			const onSigint = () => controller.abort("SIGINT");
			const onSigterm = () => controller.abort("SIGTERM");
			process.on("SIGINT", onSigint);
			process.on("SIGTERM", onSigterm);
			try {
				validateQueryOptions(options, true);
				const estimatedCostRequest = resolveTaskEstimatedCostCliRequest(options);
				process.exitCode = await runAllProjectsTaskGroupMonitor({
					querySnapshot: (signal) => readCompatibleSnapshot(dependencies, options.recentDays ?? 7, signal),
					...(estimatedCostRequest.includeEstimatedCost
						? {
								enrichResult: async (result, signal, snapshot) => {
									if (!dependencies.queryEstimatedCostBatch) {
										return attachEstimatedCostToAllProjectsQueryResult(
											result,
											null,
											"当前命令上下文未接入估算成本查询接口",
										) as typeof result & Record<string, unknown>;
									}
									try {
										const snapshotWorkspaceIds = [
											...new Set(snapshot.projects.map((project) => project.workspaceId).filter(Boolean)),
										].slice(0, 200);
										const batchResponse = await dependencies.queryEstimatedCostBatch(
											{
												workspaceIds: snapshotWorkspaceIds,
												recentWindowMinutes: estimatedCostRequest.recentWindowMinutes,
											},
											signal,
										);
										return attachEstimatedCostToAllProjectsQueryResult(
											result,
											batchResponse,
										) as typeof result & Record<string, unknown>;
									} catch (error) {
										return attachEstimatedCostToAllProjectsQueryResult(
											result,
											null,
											safeErrorMessage(error),
										) as typeof result & Record<string, unknown>;
									}
								},
							}
						: {}),
					filters: options,
					intervalMs: options.intervalMs ?? 5_000,
					exitWhenEmpty: options.exitWhenEmpty ?? false,
					requestTimeoutMs: resolveCliTrpcTimeoutMs(),
					signal: controller.signal,
					emit: writeMonitorJsonLine,
				});
			} catch (error) {
				process.exitCode = 1;
				if (!controller.signal.aborted) {
					try {
						await writeMonitorJsonLine(
							{
								eventType: "all_projects_task_group_query_unavailable",
								ok: false,
								error: safeErrorMessage(error),
							},
							controller.signal,
						);
					} catch (outputError) {
						if (!controller.signal.aborted) throw outputError;
					}
				}
			} finally {
				if (controller.signal.aborted) process.exitCode = controller.signal.reason === "SIGTERM" ? 143 : 130;
				process.removeListener("SIGINT", onSigint);
				process.removeListener("SIGTERM", onSigterm);
			}
		});
}
