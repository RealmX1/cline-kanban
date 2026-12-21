import {
	isCrossProjectTaskSwitcherEntryCountedAsLiveRunning,
	isCrossProjectTaskSwitcherEntryInterruptedMidWork,
	type CrossProjectTaskSwitcherEntryInProject as Row,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";

export function statusOf({ workspaceId, entry }: Row, now: number) {
	if (isCrossProjectTaskSwitcherEntryCountedAsLiveRunning(entry, now, workspaceId)) return "运行中";
	if (entry.columnId === "trash") return "已完成";
	if (isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry)) return "已中断";
	if (entry.turnOwner === "user" && entry.userTurnKind !== null) return "待处理";
	return "待推进";
}
export function topicColor(id: string) {
	if (id === "unassigned") return "#99a4b4";
	let seed = 0;
	for (const char of id) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
	return ["#86efb8", "#cca4ff", "#ffc865", "#75caff", "#f598ac", "#5edbd8", "#dce981", "#abafff", "#ffa781"][seed % 9];
}
