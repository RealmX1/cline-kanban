import { AlertTriangle, Network } from "lucide-react";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import type { PeerKanbanInstanceManagementPanelController } from "@/hooks/use-peer-kanban-instance-management-panel";

interface TopBarPeerKanbanInstanceStatusControlProps {
	controller: PeerKanbanInstanceManagementPanelController;
	isMobile: boolean;
}

// 收起态只用项目推流，详情由页面级管理窗按需读取。
export function TopBarPeerKanbanInstanceStatusControl({
	controller,
	isMobile,
}: TopBarPeerKanbanInstanceStatusControlProps): React.ReactElement {
	const { topBarStatusSummary } = controller;
	const indicatorDotClass =
		topBarStatusSummary.overallTone === "healthy"
			? "bg-status-green"
			: topBarStatusSummary.overallTone === "warning"
				? "bg-status-orange"
				: topBarStatusSummary.overallTone === "error"
					? "bg-status-red"
					: "bg-text-tertiary/60";

	const buttonLabel =
		topBarStatusSummary.totalPeerCount === 0
			? ""
			: `${topBarStatusSummary.reachablePeerCount}/${topBarStatusSummary.totalPeerCount}`;
	const statusTooltip =
		topBarStatusSummary.totalPeerCount === 0
			? "跨实例互联状态与管理"
			: topBarStatusSummary.overallTone === "error"
				? `跨实例互联异常（可达 ${topBarStatusSummary.reachablePeerCount}/${topBarStatusSummary.totalPeerCount}）`
				: `跨实例互联状态与管理（可达 ${topBarStatusSummary.reachablePeerCount}/${topBarStatusSummary.totalPeerCount}）`;

	return (
		<Button
			variant="ghost"
			aria-haspopup="dialog"
			aria-expanded={controller.isOpen}
			onClick={(event) => {
				event.currentTarget.focus({ preventScroll: true });
				controller.openManagementDialog({ tab: "overview" });
			}}
			size="sm"
			icon={
				<span className="relative inline-flex items-center">
					<Network size={16} aria-hidden="true" />
					{topBarStatusSummary.totalPeerCount > 0 ? (
						topBarStatusSummary.overallTone === "error" ? (
							<AlertTriangle size={10} className="absolute -right-1 -top-1 text-status-red" aria-hidden="true" />
						) : (
							<span
								className={cn(
									"absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-1 ring-surface-1",
									indicatorDotClass,
								)}
							/>
						)
					) : null}
				</span>
			}
			aria-label={statusTooltip}
			title={statusTooltip}
			data-testid="top-bar-peer-instance-status-trigger"
			data-verification-anchor="top-bar-peer-instance-status-control"
			className={cn(
				"ml-0.5 shrink-0 tabular-nums",
				isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME,
				topBarStatusSummary.overallTone === "warning" && "text-status-orange",
				topBarStatusSummary.overallTone === "error" && "text-status-red",
			)}
		>
			{!isMobile && buttonLabel ? <span className="whitespace-nowrap">{buttonLabel}</span> : null}
		</Button>
	);
}
