import { AlertTriangle } from "lucide-react";

import { cn } from "@/components/ui/cn";
import type { RuntimeProjectSummary } from "@/runtime/types";

// 项目不可用、而它的设备标识没有说出来的情形：本机项目目录失效，或远端设备在线、项目本身读不到（目录失效、所属
// 实例读它时报错）。远端设备离线或拒绝访问时，设备标识已经写明「离线」「访问被拒」，不再叠一个（9256f 审核）。
export function isProjectUnavailabilityNotShownByItsDeviceChip(
	project: Pick<RuntimeProjectSummary, "availability" | "owningPeerKanbanInstance">,
): boolean {
	if (project.availability.status !== "unavailable") return false;
	return (project.owningPeerKanbanInstance?.reachabilityStatus ?? "reachable") === "reachable";
}

// 同一仓库合成一项时，紧跟在某台设备的标识后面，标出这台设备上的项目不可用。
export function SameRepositoryProjectMemberUnavailableMark({
	project,
	className,
}: {
	project: Pick<RuntimeProjectSummary, "availability" | "owningPeerKanbanInstance">;
	className?: string;
}): React.ReactElement | null {
	if (!isProjectUnavailabilityNotShownByItsDeviceChip(project)) return null;
	return (
		<span
			role="status"
			aria-label="这台设备上的项目不可用"
			title="这台设备上的项目当前不可用（例如目录已不存在或读取出错），打开它可查看原因"
			data-testid="same-repository-project-member-unavailable-mark"
			className={cn(
				"inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium",
				"bg-status-orange/20 text-status-orange",
				className,
			)}
		>
			<AlertTriangle size={10} aria-hidden />
			不可用
		</span>
	);
}
