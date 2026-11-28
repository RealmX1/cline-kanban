import { MonitorSmartphone } from "lucide-react";

import { cn } from "@/components/ui/cn";
import type { RuntimeProjectSummary } from "@/runtime/types";

// 跨实例统一看板：标出一个项目属于哪台已配对的设备。本机项目不渲染任何东西。
// 所属实例读不到时改成橙色并写明离线，悬停给出上次成功读取的时间——列表里显示的是那一次读到的数据。
export function OwningPeerKanbanInstanceBadge({
	project,
	className,
}: {
	project: Pick<RuntimeProjectSummary, "owningPeerKanbanInstance">;
	className?: string;
}): React.ReactElement | null {
	const owningInstance = project.owningPeerKanbanInstance;
	if (!owningInstance) return null;
	const isReachable = owningInstance.reachabilityStatus === "reachable";
	const lastSuccessfulRead =
		owningInstance.lastSuccessfulReadAtEpochMs === null
			? "尚未成功读取过"
			: `上次成功读取：${new Date(owningInstance.lastSuccessfulReadAtEpochMs).toLocaleString()}`;
	const statusText = isReachable ? null : owningInstance.reachabilityStatus === "access_denied" ? "访问被拒" : "离线";
	return (
		<span
			role="status"
			aria-label={
				isReachable
					? `所属设备：${owningInstance.displayName}`
					: `所属设备：${owningInstance.displayName}（${statusText}）。${lastSuccessfulRead}`
			}
			title={
				isReachable
					? `这个项目在「${owningInstance.displayName}」上，任务与会话由它保存和执行`
					: `「${owningInstance.displayName}」${statusText}，显示的是旧数据。${lastSuccessfulRead}`
			}
			className={cn(
				"inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium",
				isReachable ? "bg-status-blue/20 text-status-blue" : "bg-status-orange/20 text-status-orange",
				className,
			)}
		>
			<MonitorSmartphone size={10} />
			<span className="max-w-[9rem] overflow-hidden text-ellipsis whitespace-nowrap">
				{owningInstance.displayName}
			</span>
			{statusText ? <span>· {statusText}</span> : null}
		</span>
	);
}
