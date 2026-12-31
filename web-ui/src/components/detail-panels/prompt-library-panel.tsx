import {
	AlertTriangle,
	Archive,
	BookmarkPlus,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronUp,
	Clock,
	CornerDownLeft,
	FileText,
	GitBranch,
	Globe,
	ListPlus,
	Pencil,
	Plus,
	Trash2,
	Undo2,
	Zap,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useFormPrimaryActionSubmitKeyboardShortcut } from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import { type PromptScope, type StoredPrompt, usePromptLibrary } from "@/hooks/use-prompt-library";
import type { RuntimeAgentId } from "@/runtime/types";

const COLLAPSED_PROMPT_TEXTAREA_VISIBLE_LINE_COUNT = 4;

// 「排队」与「填进输入框」是两种不同意图，并存而不是替换：前者是「agent 打完这一轮再发」，后者是「现在就
// 由我来发」。tooltip 要把「会自动发出、随时可取消」说清楚，否则用户不敢点。
const QUEUE_PROMPT_FOR_AFTER_CURRENT_TURN_TOOLTIP =
	"Queue for after the current turn — sent automatically when the agent finishes; cancel anytime in the Queue tab";

function QueuePromptForAfterCurrentTurnButton({
	prompt,
	onQueue,
	ariaLabel,
	disabled = false,
}: {
	prompt: StoredPrompt;
	onQueue: (prompt: StoredPrompt) => void;
	ariaLabel: string;
	disabled?: boolean;
}): React.ReactElement {
	return (
		<Tooltip content={QUEUE_PROMPT_FOR_AFTER_CURRENT_TURN_TOOLTIP}>
			<Button
				variant="ghost"
				size="xs"
				icon={<ListPlus size={14} />}
				aria-label={ariaLabel}
				disabled={disabled || prompt.text.trim().length === 0}
				onClick={() => onQueue(prompt)}
			/>
		</Tooltip>
	);
}

const PROMPT_SCOPE_META: Record<
	PromptScope,
	{ label: string; tooltip: string; nextScope: PromptScope; icon: React.ReactElement }
> = {
	task: {
		label: "Task",
		tooltip: "This task only",
		nextScope: "repo",
		icon: <FileText size={14} />,
	},
	repo: {
		label: "Repo",
		tooltip: "This repo",
		nextScope: "global",
		icon: <GitBranch size={14} />,
	},
	global: {
		label: "Global",
		tooltip: "Global · all tasks & repos",
		nextScope: "task",
		icon: <Globe size={14} />,
	},
};

function formatPromptMetadataTimestamp(timestamp: number): string {
	if (!Number.isFinite(timestamp)) {
		return "unknown";
	}
	return new Date(timestamp).toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

// 只给「不是用户在面板里手写的」来源打标。`manual` 是绝大多数条目的情形，给它也挂一个徽标等于给
// 整个列表加一列永远为真的噪音；而这两种来源恰恰是用户**没有主动创建**、事后需要认出来的那些
// ——尤其抢占那一种：它是在用户不在场时由运行时替他写进来的。
const PROMPT_ORIGIN_BADGE_META: Partial<
	Record<NonNullable<StoredPrompt["origin"]>, { label: string; tooltip: string; Icon: typeof Archive }>
> = {
	terminal_stash_by_user: {
		label: "Stashed",
		tooltip: "You pressed Ctrl+S in this task's terminal — the unsent input box text was saved here",
		Icon: Archive,
	},
	terminal_stash_preempted_by_programmatic_delivery: {
		label: "Auto-stashed",
		tooltip:
			"A programmatic delivery needed this terminal's input box while you were away. Your unsent text was saved here first, then the box was cleared — fill it back in with the ↵ button.",
		Icon: Zap,
	},
};

/**
 * 这段正文里有多少处折叠粘贴没能换回原文。
 *
 * 口径与 stash 当下那条 toast 完全一致：三项互斥（整框自洽性校验没过时一次都没配过），相加不重复计数；
 * 且**不**把输入侧账本的 `unrecoverablePasteCount` 加进来——两者会重叠，相加就是虚报。
 */
function countUnrecoveredFoldedPastesInPrompt(prompt: StoredPrompt): number {
	const fidelity = prompt.terminalInputBoxStashFidelity;
	if (!fidelity) {
		// 缺字段 ≠ 保真：手写条目与升级前存的条目本来就没有这个概念，不该凭空显示一个「0 处丢失」的保证。
		return 0;
	}
	return (
		fidelity.placeholdersLeftUnbackfilledBecausePayloadWasDropped +
		fidelity.placeholdersLeftUnbackfilledBecauseNoLedgerEntryMatched +
		fidelity.placeholdersLeftUnbackfilledBecausePlaceholderSelfConsistencyCheckFailed
	);
}

/**
 * 「这条不是你自己在面板里写的」徽标。
 *
 * 独立成组件而不是内联在 `PromptMetadataPill` 里：孤儿回收区的条目不复用 `PromptRow`（那里没有
 * scope 切换、没有可编辑正文），但**来源可辨识**这条呈现契约在那个入口同样成立——恰恰更成立，
 * 抢占来源的条目本就是用户不在场时被写进来的，落进回收区后更需要一眼认出来。
 */
function PromptOriginBadge({
	prompt,
	className,
}: {
	prompt: StoredPrompt;
	className?: string;
}): React.ReactElement | null {
	const originMeta = prompt.origin ? PROMPT_ORIGIN_BADGE_META[prompt.origin] : undefined;
	if (!originMeta) {
		return null;
	}
	const OriginIcon = originMeta.Icon;
	return (
		<Tooltip content={`${originMeta.label} — ${originMeta.tooltip}`}>
			<span
				role="img"
				aria-label={originMeta.label}
				className={cn(
					"pointer-events-auto inline-flex shrink-0 items-center gap-0.5 rounded-full px-1 py-0.5 font-medium text-text-primary",
					className,
				)}
			>
				<OriginIcon size={10} aria-hidden="true" />
			</span>
		</Tooltip>
	);
}

const PROMPT_SCOPE_PILL_ICON: Record<PromptScope, typeof FileText> = {
	task: FileText,
	repo: GitBranch,
	global: Globe,
};

function PromptMetadataPill({ prompt }: { prompt: StoredPrompt }): React.ReactElement {
	const scopeMeta = PROMPT_SCOPE_META[prompt.scope];
	const ScopePillIcon = PROMPT_SCOPE_PILL_ICON[prompt.scope];
	const createdText = formatPromptMetadataTimestamp(prompt.createdAt);
	const editedText = formatPromptMetadataTimestamp(prompt.textLastEditedAtEpochMs ?? prompt.updatedAt);
	return (
		<div className="pointer-events-none absolute -top-[7px] -left-2 z-10 flex max-w-[calc(100%+0.5rem)] items-center gap-1.5 overflow-hidden rounded-full border border-border-bright bg-surface-3 px-2 py-0.5 text-[10px] leading-4 text-text-secondary shadow-sm">
			<Tooltip content={`${scopeMeta.label} · ${scopeMeta.tooltip}`}>
				<span
					role="img"
					aria-label={scopeMeta.label}
					className="pointer-events-auto inline-flex shrink-0 items-center text-text-primary"
				>
					<ScopePillIcon size={10} aria-hidden="true" />
				</span>
			</Tooltip>
			<PromptOriginBadge prompt={prompt} className="bg-surface-1" />
			<Tooltip content={`Created ${createdText}`}>
				<span className="pointer-events-auto inline-flex min-w-0 items-center gap-0.5 truncate">
					<Clock size={9} className="shrink-0 opacity-75" aria-hidden="true" />
					<span className="truncate">{createdText}</span>
				</span>
			</Tooltip>
			<Tooltip content={`Edited ${editedText}`}>
				<span className="pointer-events-auto inline-flex min-w-0 items-center gap-0.5 truncate">
					<Pencil size={9} className="shrink-0 opacity-75" aria-hidden="true" />
					<span className="truncate">{editedText}</span>
				</span>
			</Tooltip>
			{prompt.draftUsage?.markedUsedAtEpochMs != null ? (
				<Tooltip
					content={
						prompt.draftUsage.matchEvidence
							? `已使用：已匹配任务 ${prompt.draftUsage.matchEvidence.taskId} 的用户提示（${prompt.draftUsage.matchEvidence.matchKind}）；会话 ${prompt.draftUsage.matchEvidence.nativeSessionId ?? "未提供"}`
							: "已手动标记为使用"
					}
				>
					<span
						role="img"
						aria-label="已使用"
						className="pointer-events-auto inline-flex shrink-0 items-center text-status-green"
					>
						<CheckCircle2 size={11} aria-hidden="true" />
					</span>
				</Tooltip>
			) : null}
		</div>
	);
}

/**
 * 「这段正文里有 N 处粘贴还原不了」的常驻警告。
 *
 * 必须常驻在条目上，而不是只在暂存那一刻弹一次 toast：抢占来源的条目写进来时用户根本不在场，那条
 * toast 没有任何人看见；即便他当时在场，第二天翻面板时警告也早就没了，于是会把一份缺了几段的正文
 * 当成完好的填进 agent。
 */
function PromptFidelityWarning({ prompt }: { prompt: StoredPrompt }): React.ReactElement | null {
	const unrecoveredFoldedPasteCount = countUnrecoveredFoldedPastesInPrompt(prompt);
	if (unrecoveredFoldedPasteCount === 0) {
		return null;
	}
	return (
		<div className="flex items-center gap-1 px-1.5 pb-1 text-[10px] leading-4 text-status-orange">
			<AlertTriangle size={11} className="shrink-0" />
			<span className="truncate">
				{unrecoveredFoldedPasteCount} pasted section{unrecoveredFoldedPasteCount === 1 ? "" : "s"} could not be
				restored — the placeholder text is kept as-is
			</span>
		</div>
	);
}

function getCollapsedTextareaHeight(textarea: HTMLTextAreaElement): number {
	const styles = getComputedStyle(textarea);
	const lineHeight = Number.parseFloat(styles.lineHeight);
	const paddingTop = Number.parseFloat(styles.paddingTop) || 0;
	const paddingBottom = Number.parseFloat(styles.paddingBottom) || 0;
	const fallbackLineHeight = 20;
	return (
		(Number.isFinite(lineHeight) ? lineHeight : fallbackLineHeight) * COLLAPSED_PROMPT_TEXTAREA_VISIBLE_LINE_COUNT +
		paddingTop +
		paddingBottom
	);
}

function useAutosizedPromptTextarea({
	ref,
	value,
	isFocusedWithin,
	isExpanded,
	onOverflowChange,
}: {
	ref: React.RefObject<HTMLTextAreaElement | null>;
	value: string;
	isFocusedWithin: boolean;
	isExpanded: boolean;
	onOverflowChange: (hasOverflow: boolean) => void;
}): void {
	useLayoutEffect(() => {
		const textarea = ref.current;
		if (!textarea) {
			return;
		}
		textarea.style.height = "auto";
		const fullHeight = textarea.scrollHeight;
		const collapsedHeight = getCollapsedTextareaHeight(textarea);
		const hasOverflow = fullHeight > collapsedHeight + 1;
		const shouldCollapse = hasOverflow && !isFocusedWithin && !isExpanded;
		textarea.style.height = `${shouldCollapse ? collapsedHeight : fullHeight}px`;
		textarea.style.overflowY = "hidden";
		onOverflowChange(hasOverflow);
	}, [ref, value, isFocusedWithin, isExpanded, onOverflowChange]);
}

function PromptRow({
	isTaskAgentExecutionDisabled,
	targetAgentId,
	prompt,
	onChangeText,
	onToggleScope,
	onFill,
	onQueue,
	onRemove,
	shouldAutoFocus,
	onAutoFocusHandled,
	onSetUsed,
	onConvertToCommand,
}: {
	isTaskAgentExecutionDisabled: boolean;
	targetAgentId?: RuntimeAgentId | null;
	prompt: StoredPrompt;
	onChangeText: (id: string, text: string) => void;
	onToggleScope: (id: string, scope: PromptScope) => void;
	onFill: (text: string) => void;
	onQueue?: (prompt: StoredPrompt) => void;
	onRemove: (id: string) => void;
	shouldAutoFocus: boolean;
	onAutoFocusHandled: () => void;
	onSetUsed: (id: string, isUsed: boolean) => void;
	onConvertToCommand: (id: string, scope: "repo" | "global") => void;
}): React.ReactElement {
	const [hasCollapsibleContent, setHasCollapsibleContent] = useState(false);
	const [isExpanded, setIsExpanded] = useState(false);
	const [isFocusedWithin, setIsFocusedWithin] = useState(false);
	const [isPointerHoveringPromptRow, setIsPointerHoveringPromptRow] = useState(false);
	const [isCommandScopeChoiceOpen, setIsCommandScopeChoiceOpen] = useState(false);
	const [isPreparingPromptImages, setIsPreparingPromptImages] = useState(false);
	const rowRef = useRef<HTMLDivElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	useAutosizedPromptTextarea({
		ref: textareaRef,
		value: prompt.text,
		isFocusedWithin,
		isExpanded,
		onOverflowChange: setHasCollapsibleContent,
	});

	useEffect(() => {
		if (!shouldAutoFocus) {
			return;
		}
		const textarea = textareaRef.current;
		if (!textarea) {
			return;
		}
		textarea.focus();
		textarea.setSelectionRange(textarea.value.length, textarea.value.length);
		onAutoFocusHandled();
	}, [shouldAutoFocus, onAutoFocusHandled]);

	const isGlobal = prompt.scope === "global";
	const canFill = prompt.text.trim().length > 0 && !isPreparingPromptImages;
	const scopeMeta = PROMPT_SCOPE_META[prompt.scope];
	const consumeAutosavedEditorSubmitShortcut = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: () => {},
		disabled: true,
	});
	const isReusableCommand = prompt.entryKind === "reusable_command";
	const isUsed = prompt.draftUsage?.markedUsedAtEpochMs != null;

	return (
		<div
			ref={rowRef}
			onKeyDown={consumeAutosavedEditorSubmitShortcut}
			data-prompt-library-entry-id={prompt.id}
			className="group relative mt-3 mb-4 rounded-md border border-border bg-surface-2 py-1 focus-within:border-border-focus"
			onPointerEnter={() => setIsPointerHoveringPromptRow(true)}
			onPointerLeave={() => setIsPointerHoveringPromptRow(false)}
			onFocus={() => setIsFocusedWithin(true)}
			onBlur={(event) => {
				const nextFocusedElement = event.relatedTarget instanceof Node ? event.relatedTarget : null;
				if (!rowRef.current?.contains(nextFocusedElement)) {
					setIsFocusedWithin(false);
				}
			}}
		>
			<PromptMetadataPill prompt={prompt} />
			<TaskPromptComposer
				markdown
				textareaRef={textareaRef}
				value={prompt.text}
				targetAgentId={targetAgentId}
				onImagePreparationPendingChange={setIsPreparingPromptImages}
				onValueChange={(value) => onChangeText(prompt.id, value)}
				placeholder="Prompt text…"
				manageTextareaHeight={false}
				showExpandedEditingControl={false}
				minimumTextareaHeight={24}
				textareaClassName="block border-0 overflow-x-hidden bg-transparent p-1.5 leading-5"
			/>
			<PromptFidelityWarning prompt={prompt} />
			{hasCollapsibleContent ? (
				<Tooltip content={isExpanded ? "Collapse prompt" : "Show full prompt"}>
					<Button
						variant="ghost"
						size="xs"
						icon={isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
						aria-label={isExpanded ? "Collapse prompt" : "Show full prompt"}
						className="absolute bottom-0 left-2 z-20 -mb-3 border border-border-bright bg-surface-2 shadow-sm"
						onClick={() => setIsExpanded((current) => !current)}
					/>
				</Tooltip>
			) : null}
			<div
				className={cn(
					"absolute right-2 bottom-0 z-20 -mb-3 flex items-center gap-0.5 rounded-md border border-border-bright bg-surface-2 shadow-sm transition-opacity",
					isPointerHoveringPromptRow || isFocusedWithin
						? "pointer-events-auto opacity-100"
						: "pointer-events-none opacity-0",
				)}
			>
				<Tooltip content={`${scopeMeta.tooltip} · click for next scope`}>
					<Button
						variant="ghost"
						size="xs"
						icon={scopeMeta.icon}
						aria-label="Change prompt scope"
						className={cn(isGlobal && "text-accent hover:text-accent")}
						onClick={() =>
							onToggleScope(
								prompt.id,
								isReusableCommand && prompt.scope === "global" ? "repo" : scopeMeta.nextScope,
							)
						}
					/>
				</Tooltip>
				<Tooltip content="Fill into input">
					<Button
						variant="ghost"
						size="xs"
						icon={<CornerDownLeft size={14} />}
						aria-label="Fill prompt into input"
						disabled={!canFill || isTaskAgentExecutionDisabled}
						// 避免来源条目因按钮先获得焦点而改变高度，让本次点击直接交接给 agent 输入框。
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => onFill(prompt.text)}
					/>
				</Tooltip>
				{onQueue ? (
					<QueuePromptForAfterCurrentTurnButton
						disabled={isPreparingPromptImages}
						prompt={prompt}
						onQueue={onQueue}
						ariaLabel="Queue prompt for after the current turn"
					/>
				) : null}
				{!isReusableCommand ? (
					<>
						<Tooltip content={isUsed ? "恢复未使用；之后只检查新的提交" : "标记已使用"}>
							<Button
								variant="ghost"
								size="xs"
								icon={isUsed ? <Undo2 size={14} /> : <Check size={14} />}
								aria-label={isUsed ? "恢复未使用" : "标记已使用"}
								onClick={() => onSetUsed(prompt.id, !isUsed)}
							/>
						</Tooltip>
						<Tooltip content="转为长期保留的 Command">
							<Button
								variant="ghost"
								size="xs"
								icon={<BookmarkPlus size={14} />}
								aria-label="转为 Command"
								aria-expanded={isCommandScopeChoiceOpen}
								disabled={!canFill}
								onClick={() => setIsCommandScopeChoiceOpen((current) => !current)}
							/>
						</Tooltip>
					</>
				) : null}
				<Tooltip content="Delete">
					<Button
						variant="ghost"
						size="xs"
						icon={<Trash2 size={14} />}
						aria-label="Delete prompt"
						className="hover:text-status-red"
						onClick={() => onRemove(prompt.id)}
					/>
				</Tooltip>
			</div>
			{isCommandScopeChoiceOpen && !isReusableCommand ? (
				<div
					role="group"
					aria-label="选择 Command 范围"
					className="flex flex-wrap items-center gap-1 border-t border-border px-1.5 py-1 text-xs"
				>
					<span className="text-text-secondary">保存到：</span>
					<Button
						variant="ghost"
						size="xs"
						onClick={() => {
							onConvertToCommand(prompt.id, "repo");
							setIsCommandScopeChoiceOpen(false);
						}}
					>
						当前 Project
					</Button>
					<Button
						variant="ghost"
						size="xs"
						onClick={() => {
							onConvertToCommand(prompt.id, "global");
							setIsCommandScopeChoiceOpen(false);
						}}
					>
						全局
					</Button>
					<Button variant="ghost" size="xs" onClick={() => setIsCommandScopeChoiceOpen(false)}>
						取消
					</Button>
				</div>
			) : null}
		</div>
	);
}

/**
 * 归属任务已经不在看板上的条目的回收入口。
 *
 * 为什么不在任务删除时直接把这些条目也删掉：prompt 是用户攒的**资产**，「删掉一个任务」不等于
 * 「销毁我为它写过的模板」。但只留在磁盘上而没有任何入口，等于用户永远拿不回来——所以它们必须
 * 在这里现身，并且只能由用户自己决定是认领还是删除。
 *
 * 默认折叠：这是个低频回收入口，不该在每次打开面板时都占掉正常条目的视线。
 */
function OrphanedPromptsSection({
	isTaskAgentExecutionDisabled,
	orphanedPrompts,
	isExpanded,
	onToggleExpanded,
	onClaim,
	onRemove,
	onFill,
	onQueue,
}: {
	isTaskAgentExecutionDisabled: boolean;
	orphanedPrompts: StoredPrompt[];
	isExpanded: boolean;
	onToggleExpanded: () => void;
	onClaim: (id: string) => void;
	onRemove: (id: string) => void;
	onFill: (text: string) => void;
	onQueue?: (prompt: StoredPrompt) => void;
}): React.ReactElement {
	return (
		<div className="mt-2 rounded-md border border-border bg-surface-2">
			<button
				type="button"
				onClick={onToggleExpanded}
				className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-text-secondary hover:text-text-primary"
			>
				{isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
				<span className="flex-1 truncate">
					{orphanedPrompts.length} prompt{orphanedPrompts.length === 1 ? "" : "s"} from deleted tasks
				</span>
			</button>
			{isExpanded ? (
				<div className="flex flex-col gap-2 px-2 pb-2">
					{orphanedPrompts.map((prompt) => (
						<div key={prompt.id} className="rounded border border-border-bright bg-surface-1 p-1.5">
							<PromptOriginBadge
								prompt={prompt}
								className="mb-1 inline-block bg-surface-3 text-[10px] leading-4"
							/>
							<p className="line-clamp-3 whitespace-pre-wrap break-words text-xs leading-5 text-text-primary">
								{prompt.text.trim() === "" ? "(empty prompt)" : prompt.text}
							</p>
							<PromptFidelityWarning prompt={prompt} />
							<div className="mt-1 flex items-center gap-1">
								<Tooltip content="Move this prompt to the task you are looking at">
									<Button variant="ghost" size="xs" onClick={() => onClaim(prompt.id)}>
										Claim
									</Button>
								</Tooltip>
								<Tooltip content="Fill into input">
									<Button
										variant="ghost"
										size="xs"
										icon={<CornerDownLeft size={14} />}
										aria-label="Fill orphaned prompt into input"
										disabled={isTaskAgentExecutionDisabled || prompt.text.trim().length === 0}
										onClick={() => onFill(prompt.text)}
									/>
								</Tooltip>
								{onQueue ? (
									<QueuePromptForAfterCurrentTurnButton
										prompt={prompt}
										onQueue={onQueue}
										ariaLabel="Queue orphaned prompt for after the current turn"
									/>
								) : null}
								<Tooltip content="Delete">
									<Button
										variant="ghost"
										size="xs"
										icon={<Trash2 size={14} />}
										aria-label="Delete orphaned prompt"
										className="hover:text-status-red"
										onClick={() => onRemove(prompt.id)}
									/>
								</Tooltip>
							</div>
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}

export function PromptLibraryPanel({
	isTaskAgentExecutionDisabled = false,
	targetAgentId = null,
	taskId,
	projectId,
	onFillInput,
	onQueuePromptForAfterCurrentTurn,
	headerContent,
	headerNavigationContent,
	headerEndActions,
	taskIdsOnBoard = null,
	entryKind = "draft_prompt",
}: {
	headerNavigationContent?: ReactNode;
	headerEndActions?: ReactNode;
	isTaskAgentExecutionDisabled?: boolean;
	targetAgentId?: RuntimeAgentId | null;
	taskId: string;
	projectId: string;
	onFillInput: (text: string) => void;
	/** 把这条 prompt 排进该任务的队列，等 agent 这一轮结束后自动发出。缺省时不显示排队按钮。 */
	onQueuePromptForAfterCurrentTurn?: (prompt: StoredPrompt) => void;
	headerContent?: ReactNode;
	/** 看板上此刻存在的任务 id。null = 还不知道（首屏未加载），此时一条都不标成孤儿。 */
	taskIdsOnBoard?: ReadonlySet<string> | null;
	entryKind?: "draft_prompt" | "reusable_command";
}): React.ReactElement {
	const {
		prompts: promptDrafts,
		reusableCommands,
		orphanedPrompts,
		addPrompt,
		updatePromptText,
		removePrompt,
		setPromptScope,
		claimOrphanedPrompt,
		setPromptUsageStatus,
		convertPromptToReusableCommand,
	} = usePromptLibrary(taskId, projectId, taskIdsOnBoard);
	const showsCommands = entryKind === "reusable_command";
	const prompts = showsCommands ? reusableCommands : promptDrafts;
	const [isOrphanedSectionExpanded, setIsOrphanedSectionExpanded] = useState(false);
	const [pendingFocusPromptId, setPendingFocusPromptId] = useState<string | null>(null);
	const handleAddPrompt = (): void => {
		setPendingFocusPromptId(addPrompt());
	};
	const handleFillPromptWithSurroundingNewlines = (text: string): void => {
		onFillInput(`\n${text}\n`);
	};

	return (
		<div className="flex h-full min-h-0 flex-col bg-surface-1">
			<div className="flex min-h-8 min-w-0 shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5 border-b border-border px-2 py-px">
				{headerNavigationContent}
				{headerContent ?? (
					<span className="text-xs font-medium uppercase tracking-wide text-text-secondary">
						{showsCommands ? "Commands" : "Prompts"}
					</span>
				)}
				{!showsCommands ? (
					<Button variant="ghost" size="xs" icon={<Plus size={14} />} onClick={handleAddPrompt}>
						Add
					</Button>
				) : null}
				{headerEndActions}
			</div>
			<div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-3 pt-1 pb-3">
				{prompts.length === 0 ? (
					<p className="px-1 py-2 text-xs leading-5 text-text-tertiary">
						{showsCommands
							? "在 Prompts 中将草稿转为 Command，即可长期保留并重复使用。"
							: "No saved prompts yet. Add one to fill it into the agent input with a click."}
					</p>
				) : (
					prompts.map((prompt, index) => (
						<Fragment key={prompt.id}>
							{!showsCommands &&
							prompt.draftUsage?.markedUsedAtEpochMs != null &&
							(index === 0 || prompts[index - 1]?.draftUsage?.markedUsedAtEpochMs == null) ? (
								<h3 className="mt-3 border-t border-border pt-3 text-xs font-medium text-text-secondary">
									已使用
								</h3>
							) : null}
							<PromptRow
								isTaskAgentExecutionDisabled={isTaskAgentExecutionDisabled}
								targetAgentId={targetAgentId}
								key={prompt.id}
								prompt={prompt}
								onChangeText={updatePromptText}
								onToggleScope={setPromptScope}
								onFill={handleFillPromptWithSurroundingNewlines}
								onQueue={onQueuePromptForAfterCurrentTurn}
								onRemove={removePrompt}
								shouldAutoFocus={pendingFocusPromptId === prompt.id}
								onAutoFocusHandled={() => setPendingFocusPromptId(null)}
								onSetUsed={setPromptUsageStatus}
								onConvertToCommand={convertPromptToReusableCommand}
							/>
						</Fragment>
					))
				)}
				{!showsCommands && orphanedPrompts.length > 0 ? (
					<OrphanedPromptsSection
						isTaskAgentExecutionDisabled={isTaskAgentExecutionDisabled}
						orphanedPrompts={orphanedPrompts}
						isExpanded={isOrphanedSectionExpanded}
						onToggleExpanded={() => setIsOrphanedSectionExpanded((current) => !current)}
						onClaim={claimOrphanedPrompt}
						onRemove={removePrompt}
						onFill={handleFillPromptWithSurroundingNewlines}
						onQueue={onQueuePromptForAfterCurrentTurn}
					/>
				) : null}
			</div>
		</div>
	);
}
