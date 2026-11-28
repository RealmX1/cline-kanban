import type { RuntimeTaskSessionSummary, RuntimeWorkspaceStateResponse } from "./api-contract";

export function projectTaskSessionSummaryForBrowser(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	const {
		agentSessionForkReplayLaunchArguments: _launchArguments,
		codexNativeSessionControlEndpoint: _controlEndpoint,
		...browserSummary
	} = summary;
	return browserSummary;
}

export function projectWorkspaceStateForBrowser(state: RuntimeWorkspaceStateResponse): RuntimeWorkspaceStateResponse {
	return {
		...state,
		sessions: Object.fromEntries(
			Object.entries(state.sessions).map(([key, summary]) => [key, projectTaskSessionSummaryForBrowser(summary)]),
		),
	};
}

export function preserveRuntimeOnlySessionFieldsFromSameGeneration(
	persisted: RuntimeTaskSessionSummary,
	incoming: RuntimeTaskSessionSummary,
): RuntimeTaskSessionSummary {
	const sameGeneration = persisted.runtimeSessionIncarnationId
		? persisted.runtimeSessionIncarnationId === incoming.runtimeSessionIncarnationId
		: !incoming.runtimeSessionIncarnationId &&
			persisted.taskId === incoming.taskId &&
			persisted.workspacePath === incoming.workspacePath &&
			persisted.startedAt !== null &&
			persisted.startedAt === incoming.startedAt &&
			persisted.agentId === incoming.agentId;
	if (!sameGeneration) return incoming;
	return {
		...incoming,
		agentSessionForkReplayLaunchArguments: persisted.agentSessionForkReplayLaunchArguments,
		codexNativeSessionControlEndpoint: persisted.codexNativeSessionControlEndpoint,
	};
}

const RUNTIME_ONLY_TASK_SESSION_SUMMARY_FIELD_NAMES = new Set([
	"agentSessionForkReplayLaunchArguments",
	"codexNativeSessionControlEndpoint",
]);

// 对端入口的出口兜底：任何 procedure 的返回值里只要嵌着会话摘要，都不能把仅限本机 runtime 的字段带给来访实例。
// 按键名深度剔除，不依赖每个 procedure 各自记得投影（新增返回会话摘要的 procedure 时不会漏）。
export function stripRuntimeOnlyTaskSessionSummaryFieldsDeeply<T>(value: T): T {
	if (Array.isArray(value)) return value.map((entry) => stripRuntimeOnlyTaskSessionSummaryFieldsDeeply(entry)) as T;
	if (value === null || typeof value !== "object") return value;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !RUNTIME_ONLY_TASK_SESSION_SUMMARY_FIELD_NAMES.has(key))
			.map(([key, entry]) => [key, stripRuntimeOnlyTaskSessionSummaryFieldsDeeply(entry)]),
	) as T;
}
