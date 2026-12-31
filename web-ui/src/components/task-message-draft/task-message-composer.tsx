import { ChevronDown, Clock, Maximize2, Minimize2, PenLine, SendHorizontal } from "lucide-react";
import { type KeyboardEvent, type ReactElement, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isTrialNotice, trialManaged, useTrialMessageGuard } from "@/chief-of-staff/trial";
import {
	describeTaskMessageDraftSync,
	TaskMessageDraftStatus,
} from "@/components/task-message-draft/task-message-draft-status";
import { TerminalDraftRow } from "@/components/task-message-draft/terminal-draft-row";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { type TaskMessageDraftTarget, useTaskMessageDraft } from "@/hooks/use-task-message-draft";
import { useLayoutResetEffect } from "@/resize/layout-customizations";
import { serializeTaskMessageDraftKey } from "@/state/task-message-draft-session";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { isMacPlatform } from "@/utils/platform";
import { VoiceInput } from "@/voice/input";
import { keyboardEdit } from "@/voice/source";

// 行内找回入口只在本页记住展开状态。终端浮层每次进入都重新展开。
const expandedDraftKeys = new Set<string>();

export interface TaskMessageComposerProps {
	target: TaskMessageDraftTarget;
	// 非空时仍可编辑草稿，只是不能发送。
	sendBlockedReason?: string | null;
	isAgentTurnRunning: boolean;
	terminalInputBoxOccupiedNotice?: string | null;
	// 已结案、退回 Backlog 等不能发送的任务：有没发完的内容才出现，供复制或等重新打开。
	isShownOnlyWithUnsentContent?: boolean;
}

/** 宿主按草稿键设置 React key，切卡时整个重建。默认展开不主动聚焦，保留终端原生输入。 */
export function TaskMessageComposer({
	target,
	sendBlockedReason = null,
	isAgentTurnRunning,
	terminalInputBoxOccupiedNotice = null,
	isShownOnlyWithUnsentContent = false,
	terminalOverlay,
}: TaskMessageComposerProps & {
	terminalOverlay?: {
		isExpanded: boolean;
		onExpandedChange: (expanded: boolean) => void;
		onVoiceBusyChange?: (busy: boolean) => void;
		voiceBusy?: boolean;
	};
}): ReactElement | null {
	const draft = useTaskMessageDraft(target);
	const trialGuard = useTrialMessageGuard(
		target,
		draft.outgoingMessages.find((m) => isTrialNotice(m.note))?.note ?? draft.notice?.message,
	);
	const serializedKey = serializeTaskMessageDraftKey(target);
	const isOverlay = terminalOverlay !== undefined;
	const [inlineBusy, setInlineBusy] = useState(false);
	const voiceBusy = terminalOverlay?.voiceBusy ?? inlineBusy;
	const [inlineExpanded, setInlineExpanded] = useState(() => expandedDraftKeys.has(serializedKey));
	const isExpanded = terminalOverlay?.isExpanded ?? inlineExpanded;
	const [isTall, setIsTall] = useState(false);
	useLayoutResetEffect(() => {
		if (isOverlay) setIsTall(false);
	});
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const setIsExpanded = (nextIsExpanded: boolean) => {
		if (!nextIsExpanded && voiceBusy) return;
		if (terminalOverlay) return terminalOverlay.onExpandedChange(nextIsExpanded);
		if (nextIsExpanded) expandedDraftKeys.add(serializedKey);
		else expandedDraftKeys.delete(serializedKey);
		setInlineExpanded(nextIsExpanded);
	};
	const hasUnsentContent =
		draft.text.trim().length > 0 || draft.outgoingMessages.length > 0 || draft.conflictingText !== null;
	if (isShownOnlyWithUnsentContent && !hasUnsentContent && !isExpanded) return trialGuard.notice;

	const sync = describeTaskMessageDraftSync(draft);
	const canSend =
		!trialGuard.blocked &&
		sendBlockedReason === null &&
		draft.conflictingText === null &&
		draft.text.trim().length > 0;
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
			sendBlockedReason={trialGuard.blocked ? trialManaged : sendBlockedReason}
			terminalInputBoxOccupiedNotice={terminalInputBoxOccupiedNotice}
			showsSyncWarning={isOverlay}
			className={isOverlay ? "min-h-11 max-h-36 overflow-y-auto p-1" : undefined}
		/>
	);

	if (!isExpanded) {
		const draftPreview = draft.text.trim();
		const needsAttention = sync?.isWarning || draft.conflictingText !== null || draft.notice !== null;
		return (
			<div
				className={
					isOverlay
						? "pointer-events-auto max-w-full self-end rounded-md bg-surface-1/40 opacity-60 hover:bg-surface-2 hover:opacity-100 focus-within:bg-surface-2 focus-within:opacity-100"
						: "flex shrink-0 flex-col gap-1.5 border-t border-border bg-surface-1 px-2 py-1"
				}
				data-testid="task-message-composer"
				data-expanded="false"
			>
				{trialGuard.notice}
				{!isOverlay && status}
				<button
					type="button"
					aria-expanded={false}
					aria-label={isOverlay ? "写长消息" : undefined}
					title={isOverlay ? draftPreview || "写长消息，断网也不会丢" : undefined}
					className={cn(
						"flex w-full min-w-0 cursor-pointer items-center justify-center gap-2 rounded-md px-1 text-left text-xs text-text-secondary hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent max-[769px]:h-11",
						isOverlay ? "h-7 min-w-7 max-[769px]:min-w-11" : "h-6",
					)}
					onClick={() => {
						// 在点击调用栈内聚焦，手机才会弹出软键盘。
						flushSync(() => setIsExpanded(true));
						const textarea = textareaRef.current;
						textarea?.focus();
						textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
					}}
				>
					<PenLine size={13} className="shrink-0" />
					{isOverlay ? (
						needsAttention || draft.outgoingMessages.length > 0 || draftPreview ? (
							<span className={needsAttention ? "text-status-orange" : "text-accent"}>
								{needsAttention ? "待处理" : draft.outgoingMessages.length > 0 ? "投递状态" : "草稿"}
							</span>
						) : null
					) : draftPreview ? (
						<>
							<span className="shrink-0 text-accent">草稿</span>
							<span className="min-w-0 flex-1 truncate text-text-primary">{draftPreview}</span>
						</>
					) : (
						<span className="min-w-0 flex-1 truncate">写长消息，断网也不会丢</span>
					)}
					{!isOverlay && sync?.isWarning ? <span className="shrink-0 text-status-orange">未同步</span> : null}
				</button>
			</div>
		);
	}

	const actionClassName = isOverlay ? "w-7 px-0! max-[769px]:h-11 max-[769px]:w-11" : "max-md:h-11";
	const iconSize = isOverlay ? 16 : 13;
	const voice = !isShownOnlyWithUnsentContent && (
		<VoiceInput
			floating={isOverlay}
			onBusyChange={terminalOverlay?.onVoiceBusyChange ?? setInlineBusy}
			value={draft.text}
			originalLength={draft.voiceInput?.original.length}
			workspaceId={target.workspaceId}
			taskId={target.taskId}
			purpose="task_message"
			target={serializedKey}
			textarea={textareaRef}
			onChange={draft.setText}
			disabled={trialGuard.blocked}
		/>
	);
	const editor = (
		<div className={isOverlay ? "relative h-full min-w-0 flex-1" : "contents"}>
			<textarea
				ref={textareaRef}
				aria-label="给这个会话写消息"
				value={draft.text}
				onChange={(event) => draft.setText(event.target.value, undefined, keyboardEdit(event.nativeEvent))}
				onKeyDown={handleKeyDown}
				placeholder={
					isOverlay ? "写长消息，断网也不会丢" : "写给 agent 的消息。写到一半切走、刷新或断网都会留在这张卡上。"
				}
				className={cn(
					"block w-full resize-none rounded-md border border-border-bright bg-surface-2 px-2.5 text-sm leading-5 text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none",
					// 手机上不足 16px 会让 iOS 在聚焦时放大页面。
					"max-md:text-base max-md:leading-6",
					isOverlay ? "py-1" : "py-2",
					isOverlay ? "h-full" : isTall ? "h-[min(55svh,30rem)]" : "h-32",
					isOverlay && sync && !sync.isWarning && "pr-12",
				)}
			/>
			{isOverlay && sync && !sync.isWarning ? (
				<span
					role="status"
					title={sync.text}
					className="pointer-events-none absolute right-3 bottom-1 text-[10px] text-text-secondary"
				>
					{draft.syncStatus === "pending" ? "同步中" : sync.text}
				</span>
			) : null}
		</div>
	);
	const actions = (
		<div
			className={
				isOverlay
					? "pointer-events-none absolute bottom-full right-0 z-20 flex max-w-full items-center gap-0.5 rounded-lg border border-border-bright bg-surface-1 p-0.5 opacity-0 shadow-md transition-opacity delay-100 group-hover/draft:delay-0 group-focus-within/draft:delay-0 group-focus-within/draft:pointer-events-auto group-focus-within/draft:opacity-100 group-hover/draft:pointer-events-auto group-hover/draft:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100 has-[[data-voice-active]]:pointer-events-auto has-[[data-voice-active]]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
					: "flex min-w-0 flex-wrap items-center gap-1.5"
			}
		>
			{isOverlay && voice}
			<Button
				size="sm"
				variant="ghost"
				icon={<ChevronDown size={isOverlay ? 16 : 14} />}
				disabled={voiceBusy}
				aria-label="收起输入栏"
				title="收起（Esc）"
				aria-expanded
				className={isOverlay ? actionClassName : "max-md:h-11 max-md:w-11"}
				onClick={() => setIsExpanded(false)}
			/>
			<Button
				size="sm"
				variant="ghost"
				icon={isTall ? <Minimize2 size={iconSize} /> : <Maximize2 size={iconSize} />}
				aria-label={isTall ? "缩小输入区" : "放大输入区"}
				title={isTall ? "缩小输入区" : "放大输入区"}
				className={isOverlay ? actionClassName : "max-md:h-11 max-md:w-11"}
				onClick={() => setIsTall(!isTall)}
			/>
			{!isOverlay && (
				<span
					role="status"
					className={cn(
						"min-w-0 flex-1 text-[11px] leading-snug",
						sync?.isWarning || sendBlockedReason ? "text-status-orange" : "text-text-secondary",
					)}
				>
					{sendBlockedReason ?? sync?.text}
				</span>
			)}
			{isAgentTurnRunning ? (
				<Button
					size="sm"
					icon={<Clock size={iconSize} />}
					disabled={!canSend}
					title="先排队，等 agent 这一轮停下再送达"
					aria-label="本轮结束后发"
					className={actionClassName}
					onClick={() => send("after_agent_turn")}
				>
					{!isOverlay && "本轮结束后发"}
				</Button>
			) : null}
			<Button
				size="sm"
				variant="primary"
				icon={<SendHorizontal size={iconSize} />}
				disabled={!canSend}
				title={`发送（${isMacPlatform ? "⌘" : "Ctrl"}+Enter）`}
				aria-label="发送"
				className={actionClassName}
				onClick={() => send("immediate")}
			>
				{!isOverlay && "发送"}
			</Button>
		</div>
	);
	return (
		<div
			className={
				isOverlay
					? "group/draft pointer-events-auto relative flex min-h-0 flex-col gap-1 rounded-lg border border-border-bright bg-surface-1 p-[3px] shadow-lg"
					: "flex shrink-0 flex-col gap-1.5 border-t border-border bg-surface-1 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1.5"
			}
			data-testid="task-message-composer"
			data-expanded="true"
		>
			{isOverlay ? (
				<>
					<div className="flex min-h-0 flex-col gap-1 overflow-y-auto">
						{trialGuard.notice}
						{status}
						<TerminalDraftRow isTall={isTall} onResize={() => setIsTall(false)}>
							{editor}
						</TerminalDraftRow>
					</div>
					{actions}
				</>
			) : (
				<>
					{trialGuard.notice}
					{status}
					{voice}
					{editor}
					{actions}
				</>
			)}
		</div>
	);
}
