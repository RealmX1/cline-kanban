import { KanbanInstanceDeviceChip } from "@/components/kanban-instance-device-label";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { resolveOwningKanbanInstanceDeviceOfProject } from "@/utils/same-repository-projects-across-kanban-instances";

// 跨实例统一看板：标出一个项目属于哪台已配对的设备。本机项目不渲染任何东西（与远端合成一项的本机项目由
// 合并行自己标「本机」）。所属实例读不到时改成橙色并写明离线，悬停给出上次成功读取的时间。
export function OwningPeerKanbanInstanceBadge({
	project,
	className,
}: {
	project: Pick<RuntimeProjectSummary, "owningPeerKanbanInstance">;
	className?: string;
}): React.ReactElement | null {
	if (!project.owningPeerKanbanInstance) return null;
	return (
		<KanbanInstanceDeviceChip
			device={resolveOwningKanbanInstanceDeviceOfProject(project)}
			localKanbanInstanceDisplayName={null}
			className={className}
		/>
	);
}
