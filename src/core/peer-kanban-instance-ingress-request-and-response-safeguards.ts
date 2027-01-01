import {
	type RuntimeTaskSessionSummary,
	runtimeTaskInterruptionEvidenceSchema,
	runtimeTaskInterruptionSchema,
} from "./api-contract";
import { stripRuntimeOnlyTaskSessionSummaryFieldsDeeply } from "./browser-task-session-summary-projection";

// 对端入口上不随 procedure 而变的两道安全处理，都在路由器的共同基座里对来访请求统一执行：
// 进来的请求不能指向任务 agent 会话之外的会话；出去的响应不能带仅限本机的字段和 URL 里的凭据。

// 以 `__` 开头的会话 ID 是 Kanban 合成的非任务会话：用户自己的 shell 终端（`__home_terminal__`、
// `__detail_terminal__:<卡片>`）和侧边栏 agent（`__home_agent__:…`）。它们不属于任何任务，
// 任何档位的来访实例都不能读、写、停止或接入它们。
export function isSessionTaskIdOutsideTaskAgentSessions(sessionTaskId: string): boolean {
	return sessionTaskId.startsWith("__");
}

const KEY_NAMES_CARRYING_SESSION_OR_TASK_IDS = new Set([
	"taskId",
	"taskIds",
	"selectedTaskIds",
	"workspaceTaskId",
	"attemptId",
	"sessionId",
	"taskConversationSessionId",
	"targetTaskConversationSessionId",
	"sourceTaskConversationSessionId",
	"creatorTaskConversationSessionId",
]);

// 深度扫描请求输入：任何承载任务或会话 ID 的键只要出现非任务会话的 ID 就算命中。
// 按键名而不是按 procedure 判断，新开放的 procedure 不需要各自记得加这道检查。
export function doesRequestInputReferenceSessionOutsideTaskAgentSessions(input: unknown): boolean {
	if (Array.isArray(input)) return input.some(doesRequestInputReferenceSessionOutsideTaskAgentSessions);
	if (input === null || typeof input !== "object") return false;
	for (const [key, value] of Object.entries(input)) {
		if (KEY_NAMES_CARRYING_SESSION_OR_TASK_IDS.has(key)) {
			const candidates = Array.isArray(value) ? value : [value];
			if (
				candidates.some(
					(candidate) => typeof candidate === "string" && isSessionTaskIdOutsideTaskAgentSessions(candidate),
				)
			)
				return true;
		}
		if (doesRequestInputReferenceSessionOutsideTaskAgentSessions(value)) return true;
	}
	return false;
}

// `https://user:token@host/…` → `https://host/…`。解析不了的（scp 形式的 `git@host:path` 等）原样返回：
// 那种形式的 `git@` 是登录名，不含口令。
export function redactCredentialsInGitRemoteUrl(remoteUrl: string): string {
	if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(remoteUrl)) return remoteUrl;
	try {
		const url = new URL(remoteUrl);
		if (!url.username && !url.password) return remoteUrl;
		url.username = "";
		url.password = "";
		return url.toString();
	} catch {
		return remoteUrl;
	}
}

// 只对所属实例本机有意义的跨实例授权标识：本实例签发的 grant ID（例如转发行动者里留档的那个）不发给任何来访实例。
const LOCAL_ONLY_PEER_ACCESS_FIELD_NAMES = new Set(["peerKanbanInstanceAccessGrantId"]);

const peerRoutingFailure = { kind: "unknown", peerReportedKind: "routing_failed" } as const;

// 终端控制帧与迁移材料不走通常的对端响应出口。迁移需要保留完整摘要，仅调整中断枚举。
export function projectSessionSummaryForPeerV1(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	const evidence = summary.interruptionEvidence;
	return evidence?.kind === "routing_failed"
		? { ...summary, interruptionEvidence: { ...evidence, ...peerRoutingFailure } }
		: summary;
}

function sanitizePeerField(key: string, entry: unknown): unknown {
	if (key === "gitRemoteOriginUrl" && typeof entry === "string") return redactCredentialsInGitRemoteUrl(entry);
	const value = sanitizePeerFieldsDeeply(entry);
	// v1 未协商新增中断分类，旧端遇到未知枚举会丢弃整帧。仅在发给对端时降级，保留标签和回合归属。
	if (
		(key === "interruptionEvidence" || key === "interruption") &&
		value !== null &&
		typeof value === "object" &&
		"kind" in value &&
		value.kind === "routing_failed"
	) {
		const schema =
			key === "interruptionEvidence" ? runtimeTaskInterruptionEvidenceSchema : runtimeTaskInterruptionSchema;
		if (schema.safeParse(value).success) return { ...value, ...peerRoutingFailure };
	}
	return value;
}

function sanitizePeerFieldsDeeply<T>(value: T): T {
	if (Array.isArray(value)) return value.map((entry) => sanitizePeerFieldsDeeply(entry)) as T;
	if (value === null || typeof value !== "object") return value;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !LOCAL_ONLY_PEER_ACCESS_FIELD_NAMES.has(key))
			.map(([key, entry]) => [key, sanitizePeerField(key, entry)]),
	) as T;
}

// 给来访实例的任何响应都过这一遍：剔除仅限本机 runtime 的会话字段与本机签发的 grant ID，抹掉 git 远端 URL 里内嵌的凭据
// （它会被来访方写进离线快照，撤权后仍留在对方磁盘上）。
export function sanitizeResponseDataForPeerKanbanInstance<T>(data: T): T {
	return sanitizePeerFieldsDeeply(stripRuntimeOnlyTaskSessionSummaryFieldsDeeply(data));
}
