import { PenLine } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { type TaskMessageDraftTarget, useTaskMessageDraftIndex } from "@/hooks/use-task-message-draft";
import { buildTaskMessageDispatchPreview, isTaskMessageAwaitingUserDecision } from "@/state/task-message-draft-session";

/** 同一张卡的其他会话（协作会话、交接前的主会话）里还有没发的草稿时，给一条直达入口。 */
export function OtherSessionTaskMessageDraftNotice({
	target,
	onSelectConversationSession,
}: {
	target: TaskMessageDraftTarget;
	onSelectConversationSession: (conversationSessionId: string) => void;
}): ReactElement | null {
	const index = useTaskMessageDraftIndex();
	const other = index.find(
		({ key, text, outgoingMessages }) =>
			key.workspaceId === target.workspaceId &&
			key.taskId === target.taskId &&
			key.taskCreatedAtEpochMs === target.taskCreatedAtEpochMs &&
			key.conversationSessionId !== target.conversationSessionId &&
			(text.trim().length > 0 || outgoingMessages.some(isTaskMessageAwaitingUserDecision)),
	);
	if (!other) return null;
	const preview = buildTaskMessageDispatchPreview(other.text || (other.outgoingMessages[0]?.text ?? ""));
	return (
		<div className="flex shrink-0 items-center gap-2 border-t border-border bg-surface-1 px-3 py-1 text-xs text-text-secondary">
			<PenLine size={12} className="shrink-0 text-accent" />
			<span className="min-w-0 flex-1 truncate">这张卡的另一个会话里有没发的草稿：{preview}</span>
			<Button
				size="xs"
				className="max-md:min-h-11 max-md:px-2"
				onClick={() => onSelectConversationSession(other.key.conversationSessionId)}
			>
				切过去
			</Button>
		</div>
	);
}
