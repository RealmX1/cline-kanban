import { type TaskDeploymentRequest, type TaskDeploymentResult, taskDeploymentResult } from "../core/api-contract";
import { resolveCliHardTimeoutMs, resolveCliTrpcTimeoutMs } from "../core/cli-process-guards";

type Ref = TaskDeploymentRequest["tasks"][number];
export interface DeploymentOptions {
	targetInstance?: string;
	detail?: boolean;
	offline?: boolean;
	list?: boolean;
}
export type DeploymentLookup = (
	tasks: Ref[],
	options: DeploymentOptions,
) => Promise<(task: Ref) => TaskDeploymentResult["deployment"]>;
const key = ({ workspaceId, taskId, createdAt }: Ref) => JSON.stringify([workspaceId, taskId, createdAt]);

// 明确限制补查预算。失败只影响部署字段，保留原命令的退出和完整性语义。
export function createDeploymentLookup(
	query: (input: TaskDeploymentRequest, signal: AbortSignal) => Promise<TaskDeploymentResult[]>,
): DeploymentLookup {
	return async (tasks, { targetInstance, detail, offline, list }) => {
		const unique = [
			...new Map(
				tasks.map((t) => [key(t), { workspaceId: t.workspaceId, taskId: t.taskId, createdAt: t.createdAt }]),
			).values(),
		].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
		const results = new Map<string, TaskDeploymentResult["deployment"]>();
		const budget = Math.floor(
			Math.min(
				detail || list ? resolveCliTrpcTimeoutMs() : 2000,
				resolveCliHardTimeoutMs() - process.uptime() * 1000 - 1000,
			),
		);
		const signal = AbortSignal.timeout(Math.max(budget, 1));
		for (let i = 0; !offline && budget > 0 && !signal.aborted && i < unique.length; i += 100) {
			const batch = unique.slice(i, i + 100);
			try {
				const rows = taskDeploymentResult
					.array()
					.parse(await query({ tasks: batch, targetInstance, detail }, signal));
				for (const row of rows) if (batch.some((t) => key(t) === key(row))) results.set(key(row), row.deployment);
			} catch {
				/* 旧运行时或网络不可用 */
			}
		}
		const unavailableReason = offline
			? "device_unreachable"
			: budget <= 0 || signal.aborted
				? "deployment_query_timeout"
				: "deployment_query_unavailable";
		return (task) =>
			results.get(key(task)) ?? {
				targetInstance: targetInstance ?? "本机",
				targetInstanceId: null,
				status: "unknown",
				matchedCommits: null,
				knownCommits: null,
				unavailableReason,
			};
	};
}
