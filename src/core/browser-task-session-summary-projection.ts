import type { RuntimeTaskSessionSummary, RuntimeWorkspaceStateResponse } from "./api-contract";

export function projectTaskSessionSummaryForBrowser(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	const { codexNativeSessionControlEndpoint: _controlEndpoint, ...browserSummary } =
		projectTaskSessionSummaryForLocalBrowserAction(summary);
	return browserSummary;
}

// 本地操作结果还供 Codex 退出 Plan Mode 使用控制端点。普通操作只返回摘要，启动提示词经编辑器按需读取。
export function projectTaskSessionSummaryForLocalBrowserAction(
	summary: RuntimeTaskSessionSummary,
): RuntimeTaskSessionSummary {
	const {
		agentSessionForkReplayLaunchArguments: _launchArguments,
		sessionSystemPromptSnapshot: _systemPrompt,
		agentNativePlanSnapshot: _nativePlanSnapshot,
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
		sessionSystemPromptSnapshot: persisted.sessionSystemPromptSnapshot,
		codexNativeSessionControlEndpoint: persisted.codexNativeSessionControlEndpoint,
		// 旧页面不认识这个字段，整板保存会把它丢掉；同一回合内以运行时记下的为准，否则回收保护和消息暂扣随之失效。
		...(persisted.agentTurnFailureReportedByHarness &&
		persisted.agentTurnFailureReportedByHarness.turnSequence === (incoming.agentResponseGenerationTurnSequence ?? 0)
			? { agentTurnFailureReportedByHarness: persisted.agentTurnFailureReportedByHarness }
			: {}),
	};
}

const TASK_SESSION_LAUNCH_DETAILS_FIELD_NAMES = new Set([
	"agentSessionForkReplayLaunchArguments",
	"sessionSystemPromptSnapshot",
	"agentNativePlanSnapshot",
]);
const RUNTIME_ONLY_TASK_SESSION_SUMMARY_FIELD_NAMES = new Set([
	...TASK_SESSION_LAUNCH_DETAILS_FIELD_NAMES,
	"codexNativeSessionControlEndpoint",
]);

// 对端入口的出口兜底：任何 procedure 的返回值里只要嵌着会话摘要，都不能把仅限本机 runtime 的字段带给来访实例。
// 按键名深度剔除，不依赖每个 procedure 各自记得投影（新增返回会话摘要的 procedure 时不会漏）。
export function stripRuntimeOnlyTaskSessionSummaryFieldsDeeply<T>(value: T): T {
	return stripTaskSessionSummaryFieldsDeeply(value, RUNTIME_ONLY_TASK_SESSION_SUMMARY_FIELD_NAMES);
}

export function projectTaskSessionLaunchDetailsForLocalBrowserAction<T>(value: T): T {
	return stripTaskSessionSummaryFieldsDeeply(value, TASK_SESSION_LAUNCH_DETAILS_FIELD_NAMES);
}

function stripTaskSessionSummaryFieldsDeeply<T>(value: T, fieldNames: ReadonlySet<string>): T {
	if (Array.isArray(value)) return value.map((entry) => stripTaskSessionSummaryFieldsDeeply(entry, fieldNames)) as T;
	if (value === null || typeof value !== "object") return value;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !fieldNames.has(key))
			.map(([key, entry]) => [key, stripTaskSessionSummaryFieldsDeeply(entry, fieldNames)]),
	) as T;
}
