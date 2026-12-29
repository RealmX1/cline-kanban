import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "./peer-kanban-instance-qualified-workspace-id";

// 聚合方在转发时对 JSON 里的项目 ID 做双向改写：
// - 发往所属实例的请求：限定 ID → 裸 ID。遇到属于别的实例或本机的 ID 直接失败——把它原样发过去，
//   所属实例会把它当成自己同名的项目，这正是「写到同名项目」事故的入口。
// - 所属实例的响应：裸 ID → 限定 ID。所属实例返回的每个项目 ID 都是它自己命名空间里的，进到聚合方的命名空间必须带限定，
//   否则浏览器会把它与本机同名项目混为一谈（有调用点直接用响应里的 workspaceId 构造下一个请求）。
//
// 按键名识别，不按路径：契约里承载项目 ID 的键名是有限集合，下面逐个列出而不用后缀匹配
// （后缀匹配会误伤 alibabaWorkspaceId 这类与看板项目无关的字段）。新增承载项目 ID 的键名时在这里登记。

const KEY_NAMES_CARRYING_ONE_WORKSPACE_ID = new Set([
	"workspaceId",
	"projectId",
	"currentProjectId",
	"newCurrentProjectId",
	"currentWorkspaceId",
	"targetWorkspaceId",
	"sourceWorkspaceId",
	"subjectWorkspaceId",
	"contextWorkspaceId",
	"suggestedWorkspaceId",
	"registeredWorkspaceId",
	"owningWorkspaceId",
	"createdTaskWorkspaceId",
]);

const KEY_NAMES_CARRYING_WORKSPACE_ID_ARRAY = new Set([
	"projectIds",
	"selectedRecentProjectWorkspaceIds",
	"sameRepositoryWorkspaceIds",
]);

// 值是「以项目 ID 为键的映射」。
const KEY_NAMES_CARRYING_RECORD_KEYED_BY_WORKSPACE_ID = new Set(["mostRecentlyUsedTaskCreateBaseRefByProjectId"]);

// 不透明子树：里面是别处产生的自由 JSON 或属于别的命名空间的 ID，改写器不进入。
// - 工具调用的原始入参与结果、协议元数据、各类证据与历史原文：内容是 agent 或外部工具的数据，
//   里面恰好叫 `projectId` / `workspaceId` 的字段与看板项目无关，改了就破坏原文。
// - `actorAsResolvedByOriginKanbanInstance`：来访实例转述的发起方，其中的项目 ID 属于**来访实例**的命名空间，
//   给它加上所属实例的限定会把来源任务标到错误的机器上。
// - `workUnitInOwningKanbanInstanceNamespace`（10d58）：「另一实例上的工作单元」的内层引用，项目 ID 属于它写明的
//   所属实例，不是这次应答的所属实例。
// - 跨实例认领卡片字段 `taskPeerInstanceOwnershipTransfer` 里的 `claimedTaskOnPeerInstance`（迁移后在认领方的卡，
//   含 `claimedTaskTerminalState.claimedTaskOnPeerInstance` 同步终态引用）与 `sourceTask`（迁来之前在来源实例的卡）：
//   项目 ID 属于字段里写明的对端实例。同一字段里的 `claimInitiator` 属于应答实例自己的命名空间，照常改写，
//   所以不能整棵跳过 `taskPeerInstanceOwnershipTransfer`。
// 这是一张排除表而不是允许表：漏登记一个不透明子树的后果是其中的同名字段被多改写（原文保真问题），
// 不会让所属实例的裸项目 ID 混进本机命名空间。
const KEY_NAMES_OF_OPAQUE_SUBTREES_NOT_REWRITTEN = new Set([
	"structuredToolCall",
	"rawInput",
	"rawOutput",
	"protocolMetadata",
	"evidence",
	"actorAsResolvedByOriginKanbanInstance",
	// 文件清单的来源项目由来源实例标识，可能与本次返回清单的实例不同。
	"sourceAttribution",
	"workUnitInOwningKanbanInstanceNamespace",
	"claimedTaskOnPeerInstance",
	"sourceTask",
	"launchSettingsSnapshot",
	"supplementalLandCompletionEvidence",
	"supplementalLandCompletionVerification",
	"historicalCloseoutRecord",
	"historicalRunSummary",
	"nativeReceipt",
	"eventPayload",
]);

export class PeerKanbanInstanceWorkspaceIdRewriteRejectedError extends Error {}

type RewriteWorkspaceId = (workspaceId: string, keyName: string) => string;

function rewriteValue(value: unknown, rewriteWorkspaceId: RewriteWorkspaceId): unknown {
	if (Array.isArray(value)) return value.map((entry) => rewriteValue(entry, rewriteWorkspaceId));
	if (value === null || typeof value !== "object") return value;
	const rewritten: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (KEY_NAMES_OF_OPAQUE_SUBTREES_NOT_REWRITTEN.has(key)) {
			rewritten[key] = entry;
		} else if (KEY_NAMES_CARRYING_ONE_WORKSPACE_ID.has(key) && typeof entry === "string") {
			rewritten[key] = rewriteWorkspaceId(entry, key);
		} else if (KEY_NAMES_CARRYING_WORKSPACE_ID_ARRAY.has(key) && Array.isArray(entry)) {
			rewritten[key] = entry.map((element) =>
				typeof element === "string" ? rewriteWorkspaceId(element, key) : rewriteValue(element, rewriteWorkspaceId),
			);
		} else if (
			KEY_NAMES_CARRYING_RECORD_KEYED_BY_WORKSPACE_ID.has(key) &&
			entry !== null &&
			typeof entry === "object" &&
			!Array.isArray(entry)
		) {
			rewritten[key] = Object.fromEntries(
				Object.entries(entry).map(([workspaceId, mapped]) => [
					rewriteWorkspaceId(workspaceId, key),
					rewriteValue(mapped, rewriteWorkspaceId),
				]),
			);
		} else {
			rewritten[key] = rewriteValue(entry, rewriteWorkspaceId);
		}
	}
	return rewritten;
}

// 请求方向：把属于 owningPersistentKanbanInstanceId 的限定 ID 换成裸 ID；其余任何项目 ID 都拒绝。
export function rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance<T>(
	value: T,
	owningPersistentKanbanInstanceId: string,
): T {
	return rewriteValue(value, (workspaceId, keyName) => {
		// 空字符串表示「没有填」，不是一个项目 ID。
		if (workspaceId === "") return workspaceId;
		const parts = parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
		if (!parts) {
			throw new PeerKanbanInstanceWorkspaceIdRewriteRejectedError(
				looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)
					? `请求里的 ${keyName} 不是合法的限定项目 ID。`
					: `请求里的 ${keyName} 指向本机项目，不能随发往其他实例的请求一起发送。`,
			);
		}
		if (parts.persistentKanbanInstanceId !== owningPersistentKanbanInstanceId) {
			throw new PeerKanbanInstanceWorkspaceIdRewriteRejectedError(
				`请求里的 ${keyName} 属于另一个实例，不能发往这个实例。`,
			);
		}
		return parts.workspaceId;
	}) as T;
}

// 响应方向：所属实例返回的裸 ID 一律加上它的限定。已带限定的值说明对端行为异常，原样保留不二次包装。
export function qualifyBareWorkspaceIdsFromOwningKanbanInstance<T>(
	value: T,
	owningPersistentKanbanInstanceId: string,
): T {
	return rewriteValue(value, (workspaceId) =>
		!workspaceId || looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)
			? workspaceId
			: buildPeerKanbanInstanceQualifiedWorkspaceId({
					persistentKanbanInstanceId: owningPersistentKanbanInstanceId,
					workspaceId,
				}),
	) as T;
}
