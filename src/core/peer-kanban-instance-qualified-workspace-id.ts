// 跨实例统一看板的项目寻址：聚合方把「所属实例 + 所属实例上的 workspaceId」编码成一个限定 ID，
// 浏览器与 CLI 把它当成不透明的项目 ID 使用；所属实例永远只见到裸 workspaceId。
//
// - 本机 workspaceId 只由 `[a-z0-9-]` 组成（见 workspace-state.ts 的 toWorkspaceIdBase），不含 `~`，所以按第一个 `~` 拆分没有歧义。
// - 持久实例 ID 限定为 12 位 `[a-z0-9]`：不含 `.`（静态资源回退按扩展名判定）、不含路径分隔符。
// - 限定 ID 绝不能进入本机 workspace scope 解析或任何以 workspaceId 拼路径的代码。拦住它的是两道明确的检查：
//   本机 runtime 在解析 workspace scope 之前把所有带 `~` 的项目 ID 交给转发层（转发不了就拒绝），
//   以及项目索引里根本查不到这样的 ID。拼路径的函数本身（getWorkspaceDirectoryPath 等）不做校验，不能指望它们兜底。

export const PERSISTENT_KANBAN_INSTANCE_ID_LENGTH = 12;
export const PERSISTENT_KANBAN_INSTANCE_ID_PATTERN = /^[a-z0-9]{12}$/u;
export const PEER_KANBAN_INSTANCE_QUALIFIED_WORKSPACE_ID_SEPARATOR = "~";

// 浏览器正在看另一个实例上的项目时，对**不能转发**的 procedure 不带项目 scope 发给本机（本机设置、本机项目列表等
// 照常可用），但附上这个头说明「页面当前在看哪个远端项目」。需要项目 scope 的 procedure 据此给出明确的拒绝，
// 而不是一句「缺少项目 scope」。它只用于报错措辞，不参与任何授权或 scope 解析。
export const BROWSER_VIEWING_PEER_KANBAN_INSTANCE_PROJECT_REQUEST_HEADER_NAME =
	"x-kanban-browser-viewing-peer-kanban-instance-project";

export interface PeerKanbanInstanceQualifiedWorkspaceIdParts {
	persistentKanbanInstanceId: string;
	workspaceId: string;
}

export function isPersistentKanbanInstanceId(value: string): boolean {
	return PERSISTENT_KANBAN_INSTANCE_ID_PATTERN.test(value);
}

export function buildPeerKanbanInstanceQualifiedWorkspaceId(
	parts: PeerKanbanInstanceQualifiedWorkspaceIdParts,
): string {
	if (!isPersistentKanbanInstanceId(parts.persistentKanbanInstanceId)) {
		throw new Error(`持久实例 ID 形状不合法：${parts.persistentKanbanInstanceId}`);
	}
	if (!parts.workspaceId || parts.workspaceId.includes(PEER_KANBAN_INSTANCE_QUALIFIED_WORKSPACE_ID_SEPARATOR)) {
		throw new Error(`workspaceId 不能为空，也不能已经带实例限定：${parts.workspaceId}`);
	}
	return `${parts.persistentKanbanInstanceId}${PEER_KANBAN_INSTANCE_QUALIFIED_WORKSPACE_ID_SEPARATOR}${parts.workspaceId}`;
}

// 含 `~` 但形状不合法的 ID 返回 null；调用方必须先用 looksLike… 判定「是否声称带限定」，对不合法的限定 ID 失败关闭，
// 不能把它当成本机 ID 继续解析。
export function parsePeerKanbanInstanceQualifiedWorkspaceId(
	value: string,
): PeerKanbanInstanceQualifiedWorkspaceIdParts | null {
	const separatorIndex = value.indexOf(PEER_KANBAN_INSTANCE_QUALIFIED_WORKSPACE_ID_SEPARATOR);
	if (separatorIndex < 0) return null;
	const persistentKanbanInstanceId = value.slice(0, separatorIndex);
	const workspaceId = value.slice(separatorIndex + 1);
	if (!isPersistentKanbanInstanceId(persistentKanbanInstanceId)) return null;
	if (!workspaceId || workspaceId.includes(PEER_KANBAN_INSTANCE_QUALIFIED_WORKSPACE_ID_SEPARATOR)) return null;
	return { persistentKanbanInstanceId, workspaceId };
}

export function looksLikePeerKanbanInstanceQualifiedWorkspaceId(value: string): boolean {
	return value.includes(PEER_KANBAN_INSTANCE_QUALIFIED_WORKSPACE_ID_SEPARATOR);
}
