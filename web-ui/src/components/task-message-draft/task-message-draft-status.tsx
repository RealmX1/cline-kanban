import type { TaskMessageDraftOutgoingMessage } from "@runtime-contract";
import { AlertTriangle, Clock, X } from "lucide-react";
import { type ReactElement, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { type TaskMessageDraftController, useTaskMessageDeliveryProgress } from "@/hooks/use-task-message-draft";
import type { TaskMessageCancelOutcome } from "@/runtime/task-message-delivery-transport";
import { isTaskMessageAwaitingUserDecision, joinReturnedTaskMessageText } from "@/state/task-message-draft-session";

function describeOutgoingPhase(message: TaskMessageDraftOutgoingMessage, hasProgressDetail: boolean): string {
	if (message.phase === "outcome_unknown") return "不确定是否送达";
	if (message.phase === "not_delivered") return "没有送达";
	if (message.strategy === "after_agent_turn" && message.phase === "accepted") {
		// 有进度详情时由它说明在等什么，这里不再另给一个可能不同的时机。
		return hasProgressDetail ? "已排队" : "已排队，本轮结束后发";
	}
	return message.phase === "accepted" ? "等待送达确认" : "正在发送";
}

const CANCEL_OUTCOME_WORDING: Partial<Record<CancelState, string>> = {
	already_delivered: "已经写进会话，来不及撤回",
	unconfirmed: "没能确认撤回，继续核对是否送达",
};
type CancelState = "idle" | "cancelling" | TaskMessageCancelOutcome;

function TaskMessageOutgoingRow({
	message,
	draft,
	sendBlockedReason,
	terminalInputBoxOccupiedNotice,
}: {
	message: TaskMessageDraftOutgoingMessage;
	draft: TaskMessageDraftController;
	sendBlockedReason: string | null;
	terminalInputBoxOccupiedNotice: string | null;
}): ReactElement {
	const progress = useTaskMessageDeliveryProgress(message.deliveryRequestId);
	const [cancelState, setCancelState] = useState<CancelState>("idle");
	const needsUserDecision = isTaskMessageAwaitingUserDecision(message);
	const isNotDelivered = message.phase === "not_delivered";
	const fitsBackIntoEditor = joinReturnedTaskMessageText(message.text, draft.text) !== null;
	const detail = needsUserDecision
		? message.note
		: (CANCEL_OUTCOME_WORDING[cancelState] ??
			(message.phase === "accepted" && message.strategy === "immediate" && terminalInputBoxOccupiedNotice
				? terminalInputBoxOccupiedNotice
				: progress));
	return (
		<li
			data-task-message-outgoing-phase={message.phase}
			className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-secondary"
		>
			{needsUserDecision ? (
				<AlertTriangle size={12} className="shrink-0 text-status-orange" />
			) : message.strategy === "after_agent_turn" && message.phase === "accepted" ? (
				// 排队可能等很久，不用常驻旋转的图标。
				<Clock size={12} className="shrink-0" />
			) : (
				<Spinner size={12} className="shrink-0" />
			)}
			<span className={cn("shrink-0", needsUserDecision && "text-status-orange")}>
				{describeOutgoingPhase(message, Boolean(progress))}
			</span>
			<span className="min-w-0 flex-1 basis-32 truncate text-text-primary" title={message.text}>
				{message.text}
			</span>
			{message.phase === "accepted" ? (
				<Button
					size="xs"
					variant="ghost"
					className="max-md:min-h-11 max-md:px-2"
					disabled={cancelState === "cancelling" || cancelState === "already_delivered"}
					onClick={() => {
						setCancelState("cancelling");
						void draft
							.cancelDelivery(message.deliveryRequestId)
							.then(setCancelState)
							.catch(() => setCancelState("unconfirmed"));
					}}
				>
					撤回
				</Button>
			) : null}
			{needsUserDecision ? (
				<>
					{isNotDelivered ? (
						<Button
							size="xs"
							className="max-md:min-h-11 max-md:px-2"
							disabled={!fitsBackIntoEditor}
							title={fitsBackIntoEditor ? undefined : "输入框里放不下，先发出或清掉现有内容"}
							onClick={() => draft.putBackIntoEditor(message.deliveryRequestId)}
						>
							放回输入框
						</Button>
					) : (
						<Button
							size="xs"
							className="max-md:min-h-11 max-md:px-2"
							onClick={() => draft.confirmDelivered(message.deliveryRequestId)}
						>
							会话里已有，清除
						</Button>
					)}
					<Button
						size="xs"
						variant="ghost"
						className="max-md:min-h-11 max-md:px-2"
						disabled={sendBlockedReason !== null}
						title={
							sendBlockedReason ??
							(isNotDelivered ? undefined : "会话里没有这条消息时再用；如果其实已经送达，agent 会收到两遍")
						}
						onClick={() => draft.resendAsNewDelivery(message.deliveryRequestId)}
					>
						{isNotDelivered ? "重新发" : "没收到，重新发"}
					</Button>
				</>
			) : null}
			{detail ? <span className="basis-full pl-5 text-[11px] leading-snug">{detail}</span> : null}
		</li>
	);
}

/** 草稿的发送进展、失败原因和跨设备冲突。没有要说的就不占位置。 */
export function TaskMessageDraftStatus({
	draft,
	sendBlockedReason = null,
	terminalInputBoxOccupiedNotice = null,
	showsSyncWarning = false,
	className,
}: {
	draft: TaskMessageDraftController;
	sendBlockedReason?: string | null;
	terminalInputBoxOccupiedNotice?: string | null;
	// 宿主自己没有地方显示保存状态时打开：没存进浏览器或没同步上，在这里说明。
	showsSyncWarning?: boolean;
	className?: string;
}): ReactElement | null {
	const { outgoingMessages, notice, conflictingText } = draft;
	const sync = showsSyncWarning ? describeTaskMessageDraftSync(draft) : null;
	const syncWarning = sync?.isWarning ? sync.text : null;
	if (outgoingMessages.length === 0 && notice === null && conflictingText === null && syncWarning === null)
		return null;
	return (
		<div className={cn("flex min-w-0 flex-col gap-1.5", className)} data-testid="task-message-draft-status">
			{outgoingMessages.length > 0 ? (
				<ul className="flex max-h-32 flex-col gap-1.5 overflow-y-auto" aria-label="还没确认送达的消息">
					{outgoingMessages.map((message) => (
						<TaskMessageOutgoingRow
							key={message.deliveryRequestId}
							message={message}
							draft={draft}
							sendBlockedReason={sendBlockedReason}
							terminalInputBoxOccupiedNotice={terminalInputBoxOccupiedNotice}
						/>
					))}
				</ul>
			) : null}
			{syncWarning ? (
				<p role="status" className="m-0 text-[11px] leading-snug text-status-orange">
					{syncWarning}
				</p>
			) : null}
			{notice ? (
				<div
					role="status"
					className={cn(
						"flex items-start gap-2 text-xs",
						notice.tone === "danger" ? "text-status-red" : "text-text-secondary",
					)}
				>
					<span className="min-w-0 flex-1">{notice.message}</span>
					<button
						type="button"
						aria-label="关闭提示"
						onClick={draft.dismissNotice}
						className="shrink-0 cursor-pointer rounded p-0.5 hover:bg-surface-3 max-md:p-3"
					>
						<X size={12} />
					</button>
				</div>
			) : null}
			{conflictingText !== null ? (
				<div role="alert" className="flex flex-col gap-1.5 text-xs text-text-primary">
					<span className="text-status-orange">这份草稿在另一处也改过，两份都还在。选一份再继续：</span>
					<p className="m-0 max-h-20 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-surface-2 px-2 py-1 text-text-secondary">
						{conflictingText}
					</p>
					<div className="flex flex-wrap gap-1.5">
						<Button size="sm" className="max-md:min-h-11" onClick={() => draft.resolveConflict("keep_both")}>
							两份接在一起
						</Button>
						<Button size="sm" className="max-md:min-h-11" onClick={() => draft.resolveConflict("keep_this")}>
							用输入框里的
						</Button>
						<Button size="sm" className="max-md:min-h-11" onClick={() => draft.resolveConflict("use_other")}>
							用上面这份
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}

export function describeTaskMessageDraftSync(draft: TaskMessageDraftController): {
	text: string;
	isWarning: boolean;
} | null {
	if (!draft.isStoredInBrowser)
		return draft.syncStatus === "synced"
			? null
			: { text: "浏览器存储已满，正文还没保存，请先不要关闭页面", isWarning: true };
	if (draft.syncStatus === "rejected")
		return { text: "运行时没收下这份草稿，目前只存在这个浏览器里", isWarning: true };
	if (draft.syncStatus === "offline") return { text: "连不上，已存在本机，恢复后自动同步", isWarning: true };
	// 冲突还没选时，上方已说明两份都在；这里再写「已保存」会让人以为输入框这份已经定稿。
	if (draft.text.length === 0 || draft.conflictingText !== null) return null;
	return { text: draft.syncStatus === "pending" ? "已存在本机，正在同步" : "已保存", isWarning: false };
}
