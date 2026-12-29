import { ChevronDown, ChevronUp, ImagePlus, Paperclip } from "lucide-react";
import type { ChangeEvent, ClipboardEvent, DragEvent, KeyboardEvent, ReactElement, Ref } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AntigravityInlineSlashSkillHintBanner } from "@/components/antigravity-inline-slash-skill-hint-banner";
import {
	applyAgentConversationComposerCompletion,
	buildMentionInsertText,
	detectActiveAgentConversationComposerToken,
} from "@/components/detail-panels/agent-conversation-chat-composer-completion";
import { type InlineCompletionItem, InlineCompletionPicker } from "@/components/inline-completion-picker";
import { PromptMarkdownField, type PromptSelection } from "@/components/prompt-markdown-field";
import {
	ACCEPTED_TASK_IMAGE_INPUT_ACCEPT,
	collectImageFilesFromDataTransfer,
	extractImagesFromDataTransfer,
	fileToTaskImage,
} from "@/components/task-image-input-utils";
import { TaskImageStrip } from "@/components/task-image-strip";
import { TaskPromptPseudoHtmlBlockInsertControl } from "@/components/task-prompt-pseudo-html-block-insert-control";
import { buildTaskPromptWithPseudoHtmlBlockInserted } from "@/components/task-prompt-pseudo-html-block-insertion";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { usePersistentAgentPromptImageAttachments } from "@/hooks/use-persistent-agent-prompt-image-attachments";
import { useTaskPromptAttachmentUploads } from "@/hooks/use-task-prompt-attachment-uploads";
import type { FileExchangeUploadTarget } from "@/runtime/file-exchange-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeAgentId } from "@/runtime/types";
import type { TaskImage } from "@/types";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { useDebouncedEffect } from "@/utils/react-use";
import { doesProjectBelongToAnotherKanbanInstance } from "@/utils/resolve-project-filesystem-access-route-for-browser";

const FILE_MENTION_LIMIT = 8;
const MENTION_QUERY_DEBOUNCE_MS = 120;
const TEXTAREA_MAX_HEIGHT = 200;

interface TaskPromptComposerProps {
	markdown?: boolean;
	id?: string;
	value: string;
	onValueChange: (value: string) => void;
	/** 输入框失焦。`TaskEditorDialog` 用它把本地草稿上抛给拥有 board 状态的父层。 */
	onValueBlur?: () => void;
	images?: TaskImage[];
	onImagesChange?: (images: TaskImage[]) => void;
	onSubmit?: () => void;
	onSubmitAndStart?: () => void;
	onEscape?: () => void;
	placeholder?: string;
	disabled?: boolean;
	enabled?: boolean;
	autoFocus?: boolean;
	workspaceId?: string | null;
	showAttachImageButton?: boolean;
	allowFileAttachments?: boolean;
	remoteFileExchangeUploadTarget?: FileExchangeUploadTarget | null;
	remoteFileExchangeUnavailableReason?: string | null;
	onAttachmentPreparationPendingChange?: (pending: boolean) => void;
	showPseudoHtmlBlockInsertButton?: boolean;
	"aria-label"?: string;
	textareaRef?: Ref<HTMLTextAreaElement>;
	textareaClassName?: string;
	minimumTextareaHeight?: number;
	manageTextareaHeight?: boolean;
	showExpandedEditingControl?: boolean;
	onImagePreparationPendingChange?: (pending: boolean) => void;
	/** 当前草稿面向的 Agent；仅在 `"antigravity"` 时显示非行首 `/skill` 提示与一键前置。 */
	targetAgentId?: RuntimeAgentId | null;
}

export function TaskPromptComposer({
	markdown = false,
	id,
	value: storedPromptValue,
	onValueChange: onStoredPromptValueChange,
	onValueBlur,
	images: providedImages = [],
	onImagesChange: onProvidedImagesChange,
	onSubmit,
	onSubmitAndStart,
	onEscape,
	placeholder,
	disabled,
	enabled = true,
	autoFocus = false,
	workspaceId = null,
	showAttachImageButton: requestedShowAttachImageButton = true,
	allowFileAttachments: requestedAllowFileAttachments = false,
	remoteFileExchangeUploadTarget = null,
	remoteFileExchangeUnavailableReason = null,
	onAttachmentPreparationPendingChange,
	showPseudoHtmlBlockInsertButton = true,
	"aria-label": ariaLabel,
	textareaRef: providedTextareaRef,
	textareaClassName,
	minimumTextareaHeight = 80,
	manageTextareaHeight = true,
	showExpandedEditingControl = true,
	onImagePreparationPendingChange,
	targetAgentId = null,
}: TaskPromptComposerProps): ReactElement {
	// 其他设备上的项目：文件附件优先经受管跨实例流式通道上传到对端只读 Inbox（返回对端可读路径）；
	// 对端未开启文件传输开关/离线/权限不足时才拒绝并显示明确原因。
	// 卡片自带的内联图片（调用方接了 onImagesChange）随卡片一起由所属实例保存，不受影响。
	const projectIsOnAnotherKanbanInstance = doesProjectBelongToAnotherKanbanInstance(workspaceId);
	const persistentImagesWouldStayOnThisMachine = projectIsOnAnotherKanbanInstance && !onProvidedImagesChange;
	const remoteFileAttachmentsReady = Boolean(
		projectIsOnAnotherKanbanInstance && workspaceId && remoteFileExchangeUploadTarget,
	);
	const allowFileAttachments =
		requestedAllowFileAttachments && (!projectIsOnAnotherKanbanInstance || remoteFileAttachmentsReady);
	const showAttachImageButton = requestedShowAttachImageButton && !persistentImagesWouldStayOnThisMachine;
	const attachmentsRefusedForProjectOnAnotherInstance =
		(requestedAllowFileAttachments && projectIsOnAnotherKanbanInstance && !remoteFileAttachmentsReady) ||
		(requestedShowAttachImageButton && persistentImagesWouldStayOnThisMachine);
	const persistentAttachments = usePersistentAgentPromptImageAttachments({
		value: storedPromptValue,
		onValueChange: onStoredPromptValueChange,
		enabled: !onProvidedImagesChange && showAttachImageButton,
	});
	const value = persistentAttachments.visibleText;
	const onValueChange = persistentAttachments.onVisibleTextChange;
	const images = onProvidedImagesChange ? providedImages : persistentAttachments.images;
	const latestImagesRef = useRef(images);
	latestImagesRef.current = images;
	const onImagesChange =
		onProvidedImagesChange ??
		(persistentImagesWouldStayOnThisMachine ? undefined : persistentAttachments.onImagesChange);
	const appendImages = useCallback(
		(newImages: TaskImage[]) => {
			if (!newImages.length) return;
			latestImagesRef.current = [...latestImagesRef.current, ...newImages];
			onImagesChange?.(latestImagesRef.current);
		},
		[onImagesChange],
	);
	const attachmentUploads = useTaskPromptAttachmentUploads({
		value: storedPromptValue,
		onValueChange: onStoredPromptValueChange,
		onImagesPrepared: appendImages,
		onPreparationPendingChange: onAttachmentPreparationPendingChange,
		enabled: allowFileAttachments && enabled,
		remoteFileExchangeUpload:
			remoteFileAttachmentsReady && workspaceId && remoteFileExchangeUploadTarget
				? { ...remoteFileExchangeUploadTarget, workspaceId }
				: null,
	});
	const isPreparingAttachments = attachmentUploads.isPreparingAttachments || persistentAttachments.isPreparingImages;
	const [isExpanded, setIsExpanded] = useState(false);
	const [hasOverflow, setHasOverflow] = useState(false);
	const [expandedMaximumHeight, setExpandedMaximumHeight] = useState(400);
	useEffect(() => {
		onImagePreparationPendingChange?.(persistentAttachments.isPreparingImages);
	}, [onImagePreparationPendingChange, persistentAttachments.isPreparingImages]);
	useEffect(() => {
		if (!storedPromptValue && !images.length) setIsExpanded(false);
	}, [storedPromptValue, images.length]);
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const markdownSelection = useRef<PromptSelection>(null);
	const [editorMode, setEditorMode] = useState<"source" | "live" | "preview">("source");
	const previewing = editorMode === "preview";
	const bindTextarea = useCallback(
		(element: HTMLTextAreaElement | null) => {
			textareaRef.current = element;
			if (typeof providedTextareaRef === "function") providedTextareaRef(element);
			else if (providedTextareaRef)
				(providedTextareaRef as { current: HTMLTextAreaElement | null }).current = element;
		},
		[providedTextareaRef],
	);
	const focusInput = useCallback((from?: number, to = from) => {
		if (markdownSelection.current) return markdownSelection.current.focus(from, to);
		textareaRef.current?.focus();
		if (from !== undefined) textareaRef.current?.setSelectionRange(from, to ?? from);
	}, []);
	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const mentionSearchRequestIdRef = useRef(0);
	const [cursorIndex, setCursorIndex] = useState(0);
	// `cursorIndex` 就是 selectionStart（mention 补全链路只需要它）；插入伪 HTML 块要包住整个选区，
	// 所以另记一份 selectionEnd，而不是去改 mention 那条链路对 cursorIndex 的既有用法。
	const [selectionEndIndex, setSelectionEndIndex] = useState(0);
	const [mentionItems, setMentionItems] = useState<InlineCompletionItem[]>([]);
	const [mentionInsertTextMap, setMentionInsertTextMap] = useState(new Map<string, string>());
	const [isMentionSearchLoading, setIsMentionSearchLoading] = useState(false);
	const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);
	const [isSuggestionPickerOpen, setIsSuggestionPickerOpen] = useState(false);
	const [isDragOver, setIsDragOver] = useState(false);

	const syncSelectionIndexesFromTextarea = useCallback((textarea: HTMLTextAreaElement) => {
		setCursorIndex(textarea.selectionStart ?? textarea.value.length);
		setSelectionEndIndex(textarea.selectionEnd ?? textarea.value.length);
	}, []);

	const autoResizeTextarea = useCallback(() => {
		const textarea = textareaRef.current;
		if (!textarea || !manageTextareaHeight || editorMode !== "source") {
			return;
		}
		textarea.style.height = "auto";
		setHasOverflow(textarea.scrollHeight > TEXTAREA_MAX_HEIGHT);
		textarea.style.height = `${Math.min(textarea.scrollHeight, isExpanded ? expandedMaximumHeight : TEXTAREA_MAX_HEIGHT)}px`;
	}, [expandedMaximumHeight, isExpanded, manageTextareaHeight, editorMode]);

	useEffect(() => {
		autoResizeTextarea();
	}, [autoResizeTextarea, value]);

	const activeToken = useMemo(() => {
		const token = detectActiveAgentConversationComposerToken(value, cursorIndex);
		if (token && token.kind !== "mention") {
			return null;
		}
		return token;
	}, [cursorIndex, value]);

	useEffect(() => {
		if (!enabled || !activeToken) {
			mentionSearchRequestIdRef.current += 1;
			setMentionItems([]);
			setMentionInsertTextMap(new Map());
			setIsMentionSearchLoading(false);
		}
	}, [activeToken, enabled, workspaceId]);

	useDebouncedEffect(
		() => {
			if (!enabled || !activeToken || !workspaceId) {
				return;
			}
			const requestId = ++mentionSearchRequestIdRef.current;
			setIsMentionSearchLoading(true);
			void (async () => {
				try {
					const trpcClient = getRuntimeTrpcClient(workspaceId);
					const payload = await trpcClient.workspace.searchFiles.query({
						query: activeToken.query,
						limit: FILE_MENTION_LIMIT,
					});
					if (requestId !== mentionSearchRequestIdRef.current) {
						return;
					}
					const files = Array.isArray(payload.files) ? payload.files : [];
					const insertMap = new Map<string, string>();
					const items: InlineCompletionItem[] = files.map((file) => {
						const insertText = buildMentionInsertText(file.path);
						insertMap.set(file.path, insertText);
						return { id: file.path, label: file.path };
					});
					setMentionItems(items);
					setMentionInsertTextMap(insertMap);
				} catch {
					if (requestId === mentionSearchRequestIdRef.current) {
						setMentionItems([]);
						setMentionInsertTextMap(new Map());
					}
				} finally {
					if (requestId === mentionSearchRequestIdRef.current) {
						setIsMentionSearchLoading(false);
					}
				}
			})();
		},
		MENTION_QUERY_DEBOUNCE_MS,
		[activeToken, enabled, workspaceId],
	);

	const suggestions = useMemo(() => {
		return enabled && activeToken ? mentionItems : [];
	}, [activeToken, enabled, mentionItems]);

	useEffect(() => {
		setSelectedSuggestionIndex(0);
		setIsSuggestionPickerOpen(true);
	}, [activeToken?.kind, activeToken?.query, activeToken?.start]);

	useEffect(() => {
		if (!autoFocus || disabled || !enabled) {
			return;
		}
		window.requestAnimationFrame(() => {
			// 提交结束会重新启用正文，延迟聚焦时用户可能已经在另一个窗口填写。
			if (!textareaRef.current || textareaRef.current.closest('[data-floating-form-active="false"]')) return;
			const cursor = textareaRef.current.value.length;
			focusInput(cursor);
			setCursorIndex(cursor);
			setSelectionEndIndex(cursor);
		});
	}, [autoFocus, disabled, enabled, focusInput]);

	const applySuggestion = useCallback(
		(item: InlineCompletionItem) => {
			if (!activeToken) {
				return;
			}
			const insertText = mentionInsertTextMap.get(item.id) ?? `@${item.id}`;
			const next = applyAgentConversationComposerCompletion(value, activeToken, insertText);
			onValueChange(next.value);
			window.requestAnimationFrame(() => {
				if (!textareaRef.current) {
					return;
				}
				focusInput(next.cursor);
				setCursorIndex(next.cursor);
				setSelectionEndIndex(next.cursor);
			});
		},
		[activeToken, mentionInsertTextMap, onValueChange, value, focusInput],
	);

	const handleTextareaKeyDown = useCallback(
		(event: KeyboardEvent<HTMLElement>) => {
			// 输入法组字期间，按键属于输入法本身（上屏字符原文、翻候选页、取消组字），处理器必须整体让开。
			if (isKeyboardEventEmittedDuringImeComposition(event)) {
				return;
			}
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				const submit = event.shiftKey ? onSubmitAndStart : onSubmit;
				// 无匹配回调时交给宿主表单，也不能把组合键当成补全候选的 Enter。
				if (event.altKey) return;
				if (!submit && !isPreparingAttachments) return;
				event.preventDefault();
				event.stopPropagation();
				if (disabled || !enabled || event.repeat || isPreparingAttachments) return;
				submit?.();
				return;
			}

			const canShowSuggestions = isSuggestionPickerOpen && suggestions.length > 0;
			if (canShowSuggestions && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
				event.preventDefault();
				const direction = event.key === "ArrowDown" ? 1 : -1;
				setSelectedSuggestionIndex((index) => {
					const nextIndex = index + direction;
					if (nextIndex < 0) {
						return suggestions.length - 1;
					}
					if (nextIndex >= suggestions.length) {
						return 0;
					}
					return nextIndex;
				});
				return;
			}

			if (canShowSuggestions && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))) {
				event.preventDefault();
				const selectedItem = suggestions[selectedSuggestionIndex] ?? suggestions[0];
				if (selectedItem) {
					applySuggestion(selectedItem);
				}
				return;
			}

			if (event.key === "Escape" && canShowSuggestions) {
				event.preventDefault();
				setIsSuggestionPickerOpen(false);
				return;
			}

			if (event.key === "Escape") {
				event.preventDefault();
				onEscape?.();
			}
		},
		[
			applySuggestion,
			disabled,
			enabled,
			isSuggestionPickerOpen,
			onEscape,
			onSubmit,
			onSubmitAndStart,
			selectedSuggestionIndex,
			suggestions,
			isPreparingAttachments,
		],
	);

	const handlePaste = useCallback(
		(event: ClipboardEvent<HTMLElement>) => {
			if (!onImagesChange || !event.clipboardData) {
				return;
			}
			const imageFiles = collectImageFilesFromDataTransfer(event.clipboardData);
			if (imageFiles.length === 0) {
				return;
			}
			event.preventDefault();
			if (allowFileAttachments) {
				if (!disabled && enabled) attachmentUploads.addAttachments(imageFiles);
				return;
			}
			void (async () => {
				const newImages = await extractImagesFromDataTransfer(event.clipboardData);
				appendImages(newImages);
			})();
		},
		[allowFileAttachments, appendImages, attachmentUploads.addAttachments, disabled, enabled, onImagesChange],
	);

	const handleDrop = useCallback(
		(event: DragEvent<HTMLDivElement>) => {
			setIsDragOver(false);
			if (!onImagesChange || !event.dataTransfer) {
				return;
			}
			if (allowFileAttachments) {
				const files = Array.from(event.dataTransfer.files);
				if (!files.length) return;
				event.preventDefault();
				if (!disabled && enabled) attachmentUploads.addAttachments(files);
				return;
			}
			const imageFiles = collectImageFilesFromDataTransfer(event.dataTransfer);
			if (imageFiles.length === 0) {
				return;
			}
			event.preventDefault();
			void (async () => {
				const newImages = await extractImagesFromDataTransfer(event.dataTransfer);
				appendImages(newImages);
			})();
		},
		[allowFileAttachments, appendImages, attachmentUploads.addAttachments, disabled, enabled, onImagesChange],
	);

	const handleDragOver = useCallback(
		(event: DragEvent<HTMLDivElement>) => {
			if (!onImagesChange) {
				return;
			}
			const hasFiles = event.dataTransfer.types.includes("Files");
			if (!hasFiles) {
				return;
			}
			event.preventDefault();
			setIsDragOver(true);
		},
		[onImagesChange],
	);

	const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
		// Only clear drag state when leaving the drop zone container,
		// not when moving between child elements within it.
		if (event.currentTarget.contains(event.relatedTarget as Node)) {
			return;
		}
		setIsDragOver(false);
	}, []);

	const handleRemoveImage = useCallback(
		(imageId: string) => {
			latestImagesRef.current = latestImagesRef.current.filter((image) => image.id !== imageId);
			onImagesChange?.(latestImagesRef.current);
		},
		[onImagesChange],
	);

	const handleAttachClick = useCallback(() => {
		fileInputRef.current?.click();
	}, []);

	// 插完块要把光标还给 textarea，但下拉关闭时 Radix 会把焦点收回触发按钮。两件事各自需要一个不同的
	// 时机，所以用两个独立的一次性标记，谁先跑都不会互相踩：
	//   - 焦点：必须在 Radix 的 onCloseAutoFocus 里**同步**抢回来。晚一帧（rAF）的话，紧跟着的头几个
	//     按键会打到触发按钮上直接丢掉；
	//   - 选区：必须等新文本提交进 DOM 之后再设。在旧的、更短的值上调 setSelectionRange 会被截断，
	//     所以挂在 `value` 变化的 effect 上。
	const shouldStealFocusBackFromPseudoHtmlBlockPopoverRef = useRef(false);
	const pendingSelectionRestoreAfterPseudoHtmlBlockInsertRef = useRef<{ start: number; end: number } | null>(null);

	useEffect(() => {
		const pendingSelectionRestore = pendingSelectionRestoreAfterPseudoHtmlBlockInsertRef.current;
		if (!pendingSelectionRestore) {
			return;
		}
		pendingSelectionRestoreAfterPseudoHtmlBlockInsertRef.current = null;
		const textarea = textareaRef.current;
		if (!textarea) {
			return;
		}
		focusInput(pendingSelectionRestore.start, pendingSelectionRestore.end);
	}, [value, focusInput]);

	const handleInsertPseudoHtmlBlock = useCallback(
		(blockName: string) => {
			// 点按钮那一刻 textarea 已经失焦，现读 DOM 选区只会拿到 0/0；必须用 state 里记下的那份。
			const inserted = buildTaskPromptWithPseudoHtmlBlockInserted({
				promptValue: value,
				selectionStart: cursorIndex,
				selectionEnd: selectionEndIndex,
				blockName,
			});
			onValueChange(inserted.nextPromptValue);
			setCursorIndex(inserted.nextSelectionStart);
			setSelectionEndIndex(inserted.nextSelectionEnd);
			pendingSelectionRestoreAfterPseudoHtmlBlockInsertRef.current = {
				start: inserted.nextSelectionStart,
				end: inserted.nextSelectionEnd,
			};
			shouldStealFocusBackFromPseudoHtmlBlockPopoverRef.current = true;
		},
		[cursorIndex, onValueChange, selectionEndIndex, value],
	);

	const handlePseudoHtmlBlockPopoverCloseAutoFocus = useCallback(
		(event: Event) => {
			if (!shouldStealFocusBackFromPseudoHtmlBlockPopoverRef.current) {
				// 用户按 Esc / 点外面关掉的，什么都没插入：让 Radix 照常把焦点还给触发按钮。
				return;
			}
			shouldStealFocusBackFromPseudoHtmlBlockPopoverRef.current = false;
			event.preventDefault();
			focusInput();
		},
		[focusInput],
	);

	const handleFileInputChange = useCallback(
		(event: ChangeEvent<HTMLInputElement>) => {
			if (!onImagesChange || !event.currentTarget.files) {
				return;
			}
			const fileInput = event.currentTarget;
			const files = Array.from(fileInput.files ?? []);
			if (allowFileAttachments) {
				if (!disabled && enabled) attachmentUploads.addAttachments(files);
				fileInput.value = "";
				return;
			}
			void (async () => {
				const newImages: TaskImage[] = [];
				for (const file of files) {
					const image = await fileToTaskImage(file);
					if (image) {
						newImages.push(image);
					}
				}
				appendImages(newImages);
				fileInput.value = "";
			})();
		},
		[allowFileAttachments, appendImages, attachmentUploads.addAttachments, disabled, enabled, onImagesChange],
	);

	const showSuggestions = Boolean(enabled && !previewing && isSuggestionPickerOpen && activeToken);
	const inputProps = {
		id,
		"aria-label": ariaLabel,
		value,
		onKeyDown: handleTextareaKeyDown,
		onBlur: onValueBlur,
		onPaste: handlePaste,
		placeholder: placeholder ?? "Describe the task",
		disabled,
		className: cn(
			"w-full rounded-md border bg-surface-3 p-3 text-base text-text-primary placeholder:text-text-primary/70 focus:border-border-focus focus:outline-none md:text-[13px]",
			isDragOver ? "border-accent border-dashed" : "border-border-bright",
			textareaClassName,
		),
		style: {
			minHeight: minimumTextareaHeight,
			maxHeight: manageTextareaHeight ? (isExpanded ? expandedMaximumHeight : TEXTAREA_MAX_HEIGHT) : undefined,
			resize: "none",
			overflowY: "auto",
		} as const,
	};
	// 图片按钮的前提是调用方接了 onImagesChange（没接就无处安放选中的图）；插入块只受自己那个开关约束。
	const isAttachImageButtonVisible = Boolean(onImagesChange) && showAttachImageButton;
	const isComposerToolbarVisible = isAttachImageButtonVisible || showPseudoHtmlBlockInsertButton;

	return (
		<div
			data-agent-prompt-composer=""
			data-image-preparation-pending={persistentAttachments.isPreparingImages || undefined}
			data-attachment-preparation-pending={isPreparingAttachments || undefined}
		>
			<div className="relative" onDropCapture={handleDrop} onDragOver={handleDragOver} onDragLeave={handleDragLeave}>
				<InlineCompletionPicker
					open={showSuggestions}
					items={suggestions}
					selectedIndex={selectedSuggestionIndex}
					onSelectItem={applySuggestion}
					onHoverItem={setSelectedSuggestionIndex}
					isLoading={isMentionSearchLoading}
					loadingMessage="Loading files..."
					emptyMessage="No matching files."
				>
					<div className="min-w-0">
						{markdown ? (
							<PromptMarkdownField
								{...inputProps}
								textareaRef={bindTextarea}
								selectionRef={markdownSelection}
								onValueChange={onValueChange}
								onSelectionChange={(start, end) => {
									setCursorIndex(start);
									setSelectionEndIndex(end);
								}}
								onModeChange={setEditorMode}
							/>
						) : (
							<textarea
								{...inputProps}
								ref={bindTextarea}
								onChange={(event) => {
									onValueChange(event.target.value);
									syncSelectionIndexesFromTextarea(event.target);
								}}
								onClick={(event) => syncSelectionIndexesFromTextarea(event.currentTarget)}
								onKeyUp={(event) => syncSelectionIndexesFromTextarea(event.currentTarget)}
								onSelect={(event) => syncSelectionIndexesFromTextarea(event.currentTarget)}
							/>
						)}
					</div>
				</InlineCompletionPicker>
				{isDragOver ? (
					<div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-md bg-accent/5">
						<div className="flex items-center gap-1.5 text-[12px] text-accent font-medium">
							<ImagePlus size={14} />
							<span>{allowFileAttachments ? "拖放文件以添加附件" : "Drop image here"}</span>
						</div>
					</div>
				) : null}
			</div>

			{images.length > 0 ? (
				<TaskImageStrip images={images} onRemoveImage={handleRemoveImage} className="mt-1.5" />
			) : null}

			{isAttachImageButtonVisible ? (
				<input
					ref={fileInputRef}
					type="file"
					accept={allowFileAttachments ? undefined : ACCEPTED_TASK_IMAGE_INPUT_ACCEPT}
					multiple
					className="hidden"
					onChange={handleFileInputChange}
				/>
			) : null}

			{isComposerToolbarVisible ? (
				<div className={cn("flex items-center gap-1", images.length > 0 ? "mt-1" : "mt-1.5")}>
					{showPseudoHtmlBlockInsertButton ? (
						<TaskPromptPseudoHtmlBlockInsertControl
							onInsertPseudoHtmlBlock={handleInsertPseudoHtmlBlock}
							onPopoverCloseAutoFocus={handlePseudoHtmlBlockPopoverCloseAutoFocus}
							disabled={disabled || !enabled || previewing}
						/>
					) : null}
					{isAttachImageButtonVisible ? (
						<Button
							variant="ghost"
							size="sm"
							icon={<Paperclip size={14} />}
							onClick={handleAttachClick}
							disabled={disabled || !enabled}
						>
							{allowFileAttachments ? "添加附件" : "Attach image"}
						</Button>
					) : null}
					{showExpandedEditingControl && (hasOverflow || isExpanded || editorMode !== "source") ? (
						<Button
							variant="ghost"
							size="sm"
							icon={isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
							aria-expanded={isExpanded}
							onClick={() => {
								const panelHeight =
									textareaRef.current?.closest("section, [role=dialog]")?.clientHeight ?? window.innerHeight;
								setExpandedMaximumHeight(Math.max(TEXTAREA_MAX_HEIGHT, panelHeight / 2));
								setIsExpanded((expanded) => !expanded);
							}}
						>
							{isExpanded ? "收起编辑区" : "扩展编辑区"}
						</Button>
					) : null}
				</div>
			) : null}
			<AntigravityInlineSlashSkillHintBanner
				targetAgentId={targetAgentId}
				text={value}
				onApplyText={onValueChange}
				disabled={disabled || !enabled}
			/>

			{isPreparingAttachments ? (
				<p role="status" className="mt-1 text-xs text-text-secondary">
					{allowFileAttachments ? "附件正在保存，完成后再提交。" : "图片正在保存，完成后再提交。"}
				</p>
			) : null}
			{attachmentsRefusedForProjectOnAnotherInstance ? (
				<p className="mt-1 text-xs text-text-tertiary">
					{remoteFileExchangeUnavailableReason
						? remoteFileExchangeUnavailableReason
						: onProvidedImagesChange
							? "这个项目在另一台设备上：可以附图片，但暂不支持文件附件（文件会存在本机，所属设备上的 agent 读不到）。"
							: "这个项目在另一台设备上，暂不支持附件：文件和图片会存在本机，所属设备上的 agent 读不到。"}
				</p>
			) : null}
			{(attachmentUploads.errorMessage ?? persistentAttachments.errorMessage) ? (
				<p role="alert" className="mt-1 text-xs text-status-red">
					{attachmentUploads.errorMessage ?? persistentAttachments.errorMessage}
				</p>
			) : null}
		</div>
	);
}
