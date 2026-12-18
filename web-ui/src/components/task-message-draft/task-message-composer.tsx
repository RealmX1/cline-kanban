import { ChevronDown, Clock, Maximize2, Minimize2, PenLine, SendHorizontal } from "lucide-react";
import { type KeyboardEvent, type ReactElement, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
	describeTaskMessageDraftSync,
	TaskMessageDraftStatus,
} from "@/components/task-message-draft/task-message-draft-status";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { type TaskMessageDraftTarget, useTaskMessageDraft } from "@/hooks/use-task-message-draft";
import { serializeTaskMessageDraftKey } from "@/state/task-message-draft-session";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { isMacPlatform } from "@/utils/platform";

// 展开状态只在本页记住：切走再切回来还是展开的，新打开的卡默认收起。
const expandedDraftKeys = new Set<string>();

/**
 * 终端会话下方的长消息输入栏。默认只占一行；展开后高度固定、不随内容增长，免得每多一行就让终端重排一次。
 * 宿主按草稿键设置 React key，切卡时整个重建。
 */
export function TaskMessageComposer({
	target,
	sendBlockedReason = null,
	isAgentTurnRunning,
	terminalInputBoxOccupiedNotice = null,
	isShownOnlyWithUnsentContent = false,
}: {
	target: TaskMessageDraftTarget;
	// 非空时仍可编辑草稿，只是不能发送。
	sendBlockedReason?: string | null;
	isAgentTurnRunning: boolean;
	terminalInputBoxOccupiedNotice?: string | null;
	// 已结案、退回 Backlog 等不能发送的任务：有没发完的内容才出现，供复制或等重新打开。
	isShownOnlyWithUnsentContent?: boolean;
}): ReactElement | null {
	const draft = useTaskMessageDraft(target);
	const serializedKey = serializeTaskMessageDraftKey(target);
	const [isExpanded, setIsExpandedState] = useState(() => expandedDraftKeys.has(serializedKey));
	const [isTall, setIsTall] = useState(false);
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const setIsExpanded = (nextIsExpanded: boolean) => {
		if (nextIsExpanded) expandedDraftKeys.add(serializedKey);
		else expandedDraftKeys.delete(serializedKey);
		setIsExpandedState(nextIsExpanded);
	};
	const hasUnsentContent =
		draft.text.trim().length > 0 || draft.outgoingMessages.length > 0 || draft.conflictingText !== null;
	if (isShownOnlyWithUnsentContent && !hasUnsentContent && !isExpanded) return null;

	const sync = describeTaskMessageDraftSync(draft);
	const canSend = sendBlockedReason === null && draft.conflictingText === null && draft.text.trim().length > 0;
	const send = (strategy: "immediate" | "after_agent_turn") => {
		if (!canSend) return;
		draft.send(strategy);
		textareaRef.current?.focus();
	};
	const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isKeyboardEventEmittedDuringImeComposition(event)) return;
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
			event.preventDefault();
			send("immediate");
		} else if (event.key === "Escape") {
			event.preventDefault();
			setIsExpanded(false);
		}
	};

	const status = (
		<TaskMessageDraftStatus
			draft={draft}
			sendBlockedReason={sendBlockedReason}
			terminalInputBoxOccupiedNotice={terminalInputBoxOccupiedNotice}
		/>
	);

	if (!isExpanded) {
		const draftPreview = draft.text.trim();
		return (
			<div
				className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-surface-1 px-2 py-1"
				data-testid="task-message-composer"
				data-expanded="false"
			>
				{status}
				<button
					type="button"
					aria-expanded={false}
					className="flex h-6 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 text-left text-xs text-text-secondary hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent max-md:h-11"
					onClick={() => {
						// 在点击调用栈内聚焦，手机才会弹出软键盘。
						flushSync(() => setIsExpanded(true));
						const textarea = textareaRef.current;
						textarea?.focus();
						textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
					}}
				>
					<PenLine size={13} className="shrink-0" />
					{draftPreview ? (
						<>
							<span className="shrink-0 text-accent">草稿</span>
							<span className="min-w-0 flex-1 truncate text-text-primary">{draftPreview}</span>
						</>
					) : (
						<span className="min-w-0 flex-1 truncate">写长消息，断网也不会丢</span>
					)}
					{sync?.isWarning ? <span className="shrink-0 text-status-orange">未同步</span> : null}
				</button>
			</div>
		);
	}

	return (
		<div
			className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-surface-1 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1.5"
			data-testid="task-message-composer"
			data-expanded="true"
		>
			{status}
			<textarea
				ref={textareaRef}
				aria-label="给这个会话写消息"
				value={draft.text}
				onChange={(event) => draft.setText(event.target.value)}
				onKeyDown={handleKeyDown}
				placeholder="写给 agent 的消息。写到一半切走、刷新或断网都会留在这张卡上。"
				className={cn(
					"w-full resize-none rounded-md border border-border-bright bg-surface-2 px-2.5 py-2 text-sm leading-5 text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none",
					// 手机上不足 16px 会让 iOS 在聚焦时放大页面。
					"max-md:text-base max-md:leading-6",
					isTall ? "h-[min(55svh,30rem)]" : "h-32",
				)}
			/>
			<div className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Button
					size="sm"
					variant="ghost"
					icon={<ChevronDown size={14} />}
					aria-label="收起输入栏"
					title="收起（Esc）"
					aria-expanded
					className="max-md:h-11 max-md:w-11"
					onClick={() => setIsExpanded(false)}
				/>
				<Button
					size="sm"
					variant="ghost"
					icon={isTall ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
					aria-label={isTall ? "缩小输入区" : "放大输入区"}
					title={isTall ? "缩小输入区" : "放大输入区"}
					className="max-md:h-11 max-md:w-11"
					onClick={() => setIsTall(!isTall)}
				/>
				<span
					role="status"
					className={cn(
						"min-w-0 flex-1 text-[11px] leading-snug",
						sync?.isWarning || sendBlockedReason ? "text-status-orange" : "text-text-secondary",
					)}
				>
					{sendBlockedReason ?? sync?.text}
				</span>
				{isAgentTurnRunning ? (
					<Button
						size="sm"
						icon={<Clock size={13} />}
						disabled={!canSend}
						title="先排队，等 agent 这一轮停下再送达"
						className="max-md:h-11"
						onClick={() => send("after_agent_turn")}
					>
						本轮结束后发
					</Button>
				) : null}
				<Button
					size="sm"
					variant="primary"
					icon={<SendHorizontal size={13} />}
					disabled={!canSend}
					title={`发送（${isMacPlatform ? "⌘" : "Ctrl"}+Enter）`}
					className="max-md:h-11"
					onClick={() => send("immediate")}
				>
					发送
				</Button>
			</div>
		</div>
	);
}
