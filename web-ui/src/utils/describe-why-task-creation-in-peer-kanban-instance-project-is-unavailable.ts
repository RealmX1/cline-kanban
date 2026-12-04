import type { RuntimeProjectSummary } from "@/runtime/types";

// 能不能从本页在另一台已配对设备的项目里建卡。依据是本机最近一次读到的所属实例状态（握手报的档位与「接收新任务」开关）；
// 未知（null）时放行，交给所属实例在受理时判定——它的拒绝会原样显示。本机项目一律返回 null。
export function describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(
	project: Pick<RuntimeProjectSummary, "availability" | "owningPeerKanbanInstance"> | null | undefined,
): string | null {
	const owner = project?.owningPeerKanbanInstance;
	if (!project || !owner) return null;
	const availability = project.availability;
	if (
		owner.reachabilityStatus !== "reachable" ||
		(availability.status === "unavailable" && availability.reason.startsWith("owning_peer_kanban_instance_"))
	) {
		return `「${owner.displayName}」当前读不到，暂时不能在它的项目里建卡。`;
	}
	// 所属实例读得到，但项目本身不可用（目录缺失、不是 git 工作区等）：如实说明，不说成读不到。
	if (availability.status !== "available") {
		return `这个项目在「${owner.displayName}」上此刻不可用（目录缺失或无法访问），暂时不能在里面建卡。`;
	}
	if (owner.peerProtocolVersionCompatible === false) {
		return `「${owner.displayName}」与本机的跨实例协议版本不一致，只能查看它的项目目录；请把两台设备升级到相同版本后再建卡。`;
	}
	if (owner.grantedPermissionLevel === "read") {
		return `「${owner.displayName}」给本机的是只读权限（read），不能在它的项目里建卡；需要在那台设备上把授权调到 operate 或以上。`;
	}
	if (owner.acceptsNewTasksFromPeerInstances === false) {
		return `「${owner.displayName}」当前不接收其他设备的新任务；需要在那台设备上运行 kanban instance settings --accepts-new-tasks true。`;
	}
	return null;
}

// 两个项目是否在同一个实例上（都在本机，或都属于同一台已配对设备）。把任务挪到另一个实例的项目永远不经对端通道。
export function areProjectsOnTheSameKanbanInstance(
	left: Pick<RuntimeProjectSummary, "owningPeerKanbanInstance"> | null | undefined,
	right: Pick<RuntimeProjectSummary, "owningPeerKanbanInstance"> | null | undefined,
): boolean {
	return (
		(left?.owningPeerKanbanInstance?.persistentKanbanInstanceId ?? null) ===
		(right?.owningPeerKanbanInstance?.persistentKanbanInstanceId ?? null)
	);
}
