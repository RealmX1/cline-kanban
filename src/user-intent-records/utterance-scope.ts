import { hostname } from "node:os";

/** 已核对原生转录和消息来源的会话类型。 */
export const AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES: readonly string[] = ["claude", "codex", "antigravity"];

export function deviceScopeForUtterances({
	localKanbanInstance,
	displayNameByPersistentKanbanInstanceId,
}: {
	localKanbanInstance: { persistentKanbanInstanceId: string; displayName: string } | null;
	displayNameByPersistentKanbanInstanceId: ReadonlyMap<string, string>;
}) {
	const otherDevices = [...displayNameByPersistentKanbanInstanceId].flatMap(([id, name]) =>
		id === localKanbanInstance?.persistentKanbanInstanceId ? [] : [name],
	);
	return { localDevice: localKanbanInstance?.displayName || hostname() || "this-device", otherDevices };
}
