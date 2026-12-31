import {
	type RuntimeTaskSessionSummary,
	type RuntimeWorkspaceStateResponse,
	runtimeTaskSessionSummarySchema,
} from "./api-contract";
import { resolveSessionFacets } from "./session-activity";
import { nativeChatLoginWarning, resolveTaskInterruption } from "./task-interruption";

// 旧版 ACP 把异常正文写进 warningMessage。历史快照也只能带分类进入浏览器和对端。
function projectAcpFailureWarning(summary: RuntimeTaskSessionSummary): string | undefined {
	if (
		(summary.sessionTransport === "acp_stdio_subprocess" ||
			summary.sessionTransport === "codex_app_server_subprocess" ||
			summary.sessionTransport === "claude_agent_sdk_subprocess") &&
		summary.warningMessage &&
		resolveSessionFacets(summary).liveness === "failed"
	) {
		// 只放行固定的重新登录提示，禁止把原生错误、配置或账号信息带到浏览器。
		if (summary.warningMessage === nativeChatLoginWarning(summary.agentId)) return summary.warningMessage;
		return `${summary.sessionTransport === "claude_agent_sdk_subprocess" ? "Claude Code 对话" : summary.sessionTransport === "codex_app_server_subprocess" ? "Codex 对话" : summary.agentId === "antigravity" ? "Antigravity 对话" : "ACP"} ${resolveTaskInterruption(summary)?.label ?? "失败"}`;
	}
	return undefined;
}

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
	const warning = projectAcpFailureWarning(summary);
	if (warning) browserSummary.warningMessage = warning;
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
	// 旧 ACP 在创建进程前就可能失败。此时没有代号和启动时间，只接受未变化的失败快照，
	// 且不能借此恢复控制端点、启动参数等其他仅运行时可见的字段。
	const samePrelaunchFailure =
		!persisted.runtimeSessionIncarnationId &&
		!incoming.runtimeSessionIncarnationId &&
		persisted.startedAt === null &&
		incoming.startedAt === null &&
		!persisted.interruptionEvidence &&
		!incoming.interruptionEvidence &&
		persisted.updatedAt === incoming.updatedAt &&
		persisted.agentId === incoming.agentId &&
		persisted.workspacePath === incoming.workspacePath;
	if (!sameGeneration && !samePrelaunchFailure) return incoming;
	const projectedWarning = projectAcpFailureWarning(persisted);
	const restoreWarning =
		projectedWarning &&
		incoming.warningMessage === projectedWarning &&
		incoming.taskId === persisted.taskId &&
		incoming.sessionTransport === persisted.sessionTransport &&
		(incoming.agentResponseGenerationTurnSequence ?? 0) === (persisted.agentResponseGenerationTurnSequence ?? 0) &&
		resolveSessionFacets(incoming).liveness === "failed";
	const restored = restoreWarning ? { ...incoming, warningMessage: persisted.warningMessage } : incoming;
	if (!sameGeneration) return restored;
	const interruption = persisted.interruptionEvidence;
	return {
		...restored,
		agentSessionForkReplayLaunchArguments: persisted.agentSessionForkReplayLaunchArguments,
		sessionSystemPromptSnapshot: persisted.sessionSystemPromptSnapshot,
		codexNativeSessionControlEndpoint: persisted.codexNativeSessionControlEndpoint,
		// 兼容未携带原因字段的旧页面，同一回合改为正常交棒或显式清空时不能把旧证据补回去。
		...(incoming.interruptionEvidence === undefined &&
		interruption &&
		interruption.runtimeSessionIncarnationId === (incoming.runtimeSessionIncarnationId ?? null) &&
		interruption.turnSequence === (incoming.agentResponseGenerationTurnSequence ?? 0) &&
		persisted.userTurnKind === incoming.userTurnKind &&
		persisted.liveness === incoming.liveness
			? { interruptionEvidence: interruption }
			: {}),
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
	const projected = Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !fieldNames.has(key))
			.map(([key, entry]) => [key, stripTaskSessionSummaryFieldsDeeply(entry, fieldNames)]),
	);
	if (
		(projected.sessionTransport === "acp_stdio_subprocess" ||
			projected.sessionTransport === "codex_app_server_subprocess" ||
			projected.sessionTransport === "claude_agent_sdk_subprocess") &&
		projected.warningMessage
	) {
		// 卡片动作嵌套活态与盘上两份摘要。只对带告警的 ACP 对象解码，缺少判定字段时不透传原文。
		const decoded = runtimeTaskSessionSummarySchema.safeParse(value);
		const warning = decoded.success ? projectAcpFailureWarning(decoded.data) : "ACP 会话告警";
		if (warning) projected.warningMessage = warning;
	}
	return projected as T;
}
