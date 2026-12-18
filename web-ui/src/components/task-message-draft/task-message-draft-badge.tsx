import { PenLine } from "lucide-react";
import type { ReactElement } from "react";
import { cn } from "@/components/ui/cn";
import { useTaskMessageDraftIndicator } from "@/hooks/use-task-message-draft";

const INDICATOR_PRESENTATION = {
	unsent_text: { label: "草稿", title: "有写了还没发的消息，打开任务可以接着写", className: "text-accent" },
	awaiting_delivery: { label: "发送中", title: "有消息已点发送，还没确认送达", className: "text-text-secondary" },
	needs_attention: {
		label: "消息未确认",
		title: "有消息不确定是否送达，打开任务处理",
		className: "text-status-orange",
	},
} as const;

/** 卡片上的未发草稿标记。自己订阅草稿，所以当前项目与其他项目的卡片、精简行与完整卡片都是同一份。 */
export function TaskMessageDraftBadge({
	workspaceId,
	taskId,
	taskCreatedAtEpochMs,
}: {
	workspaceId: string | null | undefined;
	taskId: string;
	taskCreatedAtEpochMs: number;
}): ReactElement | null {
	const indicator = useTaskMessageDraftIndicator(workspaceId, taskId, taskCreatedAtEpochMs);
	if (indicator === "none") return null;
	const { label, title, className } = INDICATOR_PRESENTATION[indicator];
	return (
		<span
			className={cn("inline-flex shrink-0 items-center gap-0.5", className)}
			data-task-message-draft-indicator={indicator}
			title={title}
		>
			<PenLine size={10} />
			{label}
		</span>
	);
}
