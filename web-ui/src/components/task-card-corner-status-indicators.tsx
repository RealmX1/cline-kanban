import { Pin, UserRoundPen } from "lucide-react";
import { useContext } from "react";
import { SESSION_ACTIVITY_COLOR } from "@/components/board-card-session-activity";
import { cn } from "@/components/ui/cn";
import { useSessionActivityDotBreathingOpacityOnSharedFineClock } from "@/hooks/use-session-activity-dot-breathing-opacity-on-shared-fine-clock";
import { useTaskCreatedByHuman } from "@/hooks/use-task-created-by-human";
import { CARD_CORNERS, TaskCardCornerLayoutContext } from "@/resize/task-card-corner-layout";

const position = {
	topLeft: "top-0 left-0",
	topRight: "top-0 right-0",
	bottomLeft: "bottom-0 left-0",
	bottomRight: "bottom-0 right-0",
};

/** 贴卡片内缘，避免被没有留白的滚动容器裁切。上下角标各自最多占半张卡高，不侵入相邻卡片或拦截点击。 */
export function TaskCardCornerStatusIndicators({
	workspaceId,
	taskId,
	createdAt,
	isPinned,
	pinReason,
	isAgentRunning,
	isAgentQuiet = false,
	hasUnreadHandoffNotification,
}: {
	workspaceId: string | null;
	taskId: string;
	createdAt: number;
	isPinned: boolean;
	pinReason?: string | null;
	isAgentRunning: boolean;
	isAgentQuiet?: boolean;
	hasUnreadHandoffNotification: boolean;
}) {
	const { layout } = useContext(TaskCardCornerLayoutContext);
	const visible = Object.values(layout);
	const manual = useTaskCreatedByHuman(visible.includes("manual") ? workspaceId : null, taskId, createdAt);
	const runningDotOpacity = useSessionActivityDotBreathingOpacityOnSharedFineClock(
		visible.includes("running") && isAgentRunning && !isAgentQuiet,
	);
	return CARD_CORNERS.map((corner) => {
		const marker = layout[corner];
		const className = cn("pointer-events-none absolute z-20 max-h-1/2 rounded-full", position[corner]);
		switch (marker) {
			case "pinned":
				return isPinned ? (
					<span
						key={corner}
						data-task-card-corner={corner}
						data-task-card-corner-status-indicator="pinned"
						className={cn(className, "size-3.5 bg-surface-1 text-status-gold")}
						role="img"
						aria-label={pinReason ? `已置顶 · ${pinReason}` : "已置顶"}
					>
						<Pin className="size-full fill-current" />
					</span>
				) : null;
			case "manual":
				return manual ? (
					<span
						key={corner}
						data-task-card-corner={corner}
						data-task-card-corner-status-indicator="manual"
						className={cn(className, "size-3.5 bg-surface-1 text-text-primary")}
						role="img"
						aria-label="手动创建"
					>
						<UserRoundPen className="size-full" />
					</span>
				) : null;
			case "running":
				return isAgentRunning ? (
					<span
						key={corner}
						data-task-card-corner={corner}
						data-task-card-corner-status-indicator={isAgentQuiet ? "running_quiet" : "running"}
						className={cn(className, "size-1.5")}
						style={{
							backgroundColor: isAgentQuiet ? "var(--color-status-orange)" : SESSION_ACTIVITY_COLOR.thinking,
							opacity: isAgentQuiet ? 0.85 : runningDotOpacity,
						}}
						role="img"
						aria-label={isAgentQuiet ? "Agent 静默超过 15 分钟" : "Agent 正在工作"}
					/>
				) : null;
			case "unread_handoff":
				return hasUnreadHandoffNotification ? (
					<span
						key={corner}
						data-task-card-corner={corner}
						data-task-card-corner-status-indicator="unread_handoff"
						className={cn(className, "size-1.5 bg-accent")}
						role="img"
						aria-label="有未读交接消息"
					/>
				) : null;
			default:
				return null;
		}
	});
}
