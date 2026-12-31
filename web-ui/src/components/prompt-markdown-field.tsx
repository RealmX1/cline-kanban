import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { CodeXml, Eye, TextCursorInput } from "lucide-react";
import {
	type ClipboardEvent,
	type CSSProperties,
	type KeyboardEvent,
	type Ref,
	useCallback,
	useDeferredValue,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { AgentConversationMarkdownContent } from "@/components/detail-panels/agent-conversation-markdown-content";
import { HighlightedPrompt, livePromptDecorations, promptHighlighter } from "@/components/prompt-markdown-syntax";
import { cn } from "@/components/ui/cn";

const modes = [
	["source", "源码高亮", CodeXml],
	["live", "即时渲染", TextCursorInput],
	["preview", "预览", Eye],
] as const;
type Mode = (typeof modes)[number][0];

export interface PromptSelection {
	focus: (from?: number, to?: number) => void;
}

interface Props {
	id?: string;
	"aria-label"?: string;
	value: string;
	onValueChange: (text: string) => void;
	onSelectionChange?: (start: number, end: number) => void;
	onBlur?: () => void;
	onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
	onPaste?: (event: ClipboardEvent<HTMLElement>) => void;
	className: string;
	style?: CSSProperties;
	placeholder?: string;
	maxLength?: number;
	disabled?: boolean;
	textareaRef?: Ref<HTMLTextAreaElement>;
	selectionRef?: Ref<PromptSelection>;
	onModeChange?: (mode: Mode) => void;
}

function LiveEditor({
	active,
	field,
	viewRef,
	initialSelection,
}: {
	field: Props;
	active: boolean;
	viewRef: React.MutableRefObject<EditorView | null>;
	initialSelection: { anchor: number; head: number };
}) {
	const host = useRef<HTMLDivElement>(null);
	const current = useRef(field);
	current.current = field;
	const initial = useRef(initialSelection);
	const editable = useRef(new Compartment());
	useLayoutEffect(() => {
		const parent = host.current;
		if (!parent) return;
		const props = current.current;
		const view = new EditorView({
			parent,
			doc: props.value,
			selection: {
				anchor: Math.min(initial.current.anchor, props.value.length),
				head: Math.min(initial.current.head, props.value.length),
			},
			extensions: [
				markdown({ base: markdownLanguage, addKeymap: false, pasteURLAsLink: false }),
				EditorState.lineSeparator.of("\n"),
				EditorView.lineWrapping,
				EditorView.theme(
					{
						"&": { minHeight: "100%" },
						".cm-scroller": { fontFamily: "inherit", lineHeight: "inherit", overflow: "visible" },
						".cm-content": { caretColor: "var(--color-text-primary)", padding: "0" },
						".cm-line": { padding: "0" },
						"&.cm-focused": { outline: "none" },
					},
					{ dark: true },
				),
				history(),
				editable.current.of([]),
				// Mod-Enter 由宿主表单处理，避免编辑器先插入空行。
				keymap.of([...defaultKeymap.filter((binding) => binding.key !== "Mod-Enter"), ...historyKeymap]),
				placeholder(props.placeholder ?? ""),
				syntaxHighlighting(promptHighlighter),
				EditorView.decorations.of(livePromptDecorations),
				EditorView.contentAttributes.of({
					"aria-label": props["aria-label"] ?? props.placeholder ?? "Markdown",
					"aria-multiline": "true",
					spellcheck: "false",
				}),
				EditorState.changeFilter.of(
					(tr) =>
						!current.current.maxLength ||
						tr.annotation(Transaction.remote) === true ||
						tr.isUserEvent("undo") ||
						tr.isUserEvent("redo") ||
						tr.newDoc.length <= current.current.maxLength ||
						tr.newDoc.length < tr.startState.doc.length,
				),
				EditorView.updateListener.of((update) => {
					if (update.docChanged && !update.transactions.some((tr) => tr.annotation(Transaction.remote)))
						current.current.onValueChange(update.state.doc.toString());
					if (update.selectionSet || update.docChanged) {
						const { from, to } = update.state.selection.main;
						current.current.onSelectionChange?.(from, to);
					}
				}),
			],
		});
		viewRef.current = view;
		return () => {
			viewRef.current = null;
			view.destroy();
		};
	}, [viewRef]);

	useLayoutEffect(() => {
		const view = viewRef.current;
		if (!active || !view) return;
		const text = view.state.doc.toString();
		if (text === field.value) return;
		// 附件、补全和模板导入会从外部修改原文。
		const { anchor, head } = view.state.selection.main;
		view.dispatch({
			changes: { from: 0, to: text.length, insert: field.value },
			selection: { anchor: Math.min(anchor, field.value.length), head: Math.min(head, field.value.length) },
			annotations: [Transaction.remote.of(true), isolateHistory.of("full")],
		});
	}, [active, field.value, viewRef]);

	useLayoutEffect(() => {
		viewRef.current?.dispatch({
			effects: editable.current.reconfigure([
				EditorView.editable.of(!field.disabled),
				EditorState.readOnly.of(Boolean(field.disabled)),
			]),
		});
	}, [field.disabled, viewRef]);

	return (
		<div
			ref={host}
			data-prompt-live=""
			style={field.style}
			className={cn(field.className, "grid overflow-auto focus-within:border-border-focus")}
			onMouseDown={(event) => {
				if (event.target !== event.currentTarget || field.disabled) return;
				event.preventDefault();
				const view = viewRef.current;
				view?.focus();
				if (view) view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
			}}
			onKeyDownCapture={field.onKeyDown}
			onPasteCapture={field.onPaste}
			onDropCapture={(event) => {
				if (event.dataTransfer.types.includes("Files")) event.preventDefault();
			}}
			onBlur={field.onBlur}
		/>
	);
}

export function PromptMarkdownField(field: Props) {
	const { value, onValueChange, onSelectionChange, textareaRef, selectionRef, disabled } = field;
	const [mode, setMode] = useState<Mode>("source");
	const source = useRef<HTMLTextAreaElement | null>(null);
	const paint = useRef<HTMLDivElement>(null);
	const view = useRef<EditorView | null>(null);
	const selection = useRef({ anchor: 0, head: 0 });
	const focusOnChange = useRef(false);
	useLayoutEffect(() => {
		if (mode !== "live" || !field.id) return;
		const labels = Array.from(source.current?.labels ?? []);
		const focusEditor = () => view.current?.focus();
		for (const label of labels) label.addEventListener("click", focusEditor);
		return () => {
			for (const label of labels) label.removeEventListener("click", focusEditor);
		};
	}, [mode, field.id]);
	const [hasLiveView, setHasLiveView] = useState(false);
	const [composing, setComposing] = useState(false);
	const deferredValue = useDeferredValue(value);
	// 短输入同步高亮。大段编辑让原生输入先响应，避免把过期文本绘在新选区上。
	const highlightedValue = value.length > 8192 ? deferredValue : value;
	const showHighlight = mode === "source" && !composing && highlightedValue === value && value.length > 0;
	const focus = useCallback(
		(from?: number, to = from) => {
			const editor = mode === "live" ? view.current : null;
			if (editor) {
				editor.focus();
				if (from !== undefined)
					editor.dispatch({
						selection: {
							anchor: Math.min(from, editor.state.doc.length),
							head: Math.min(to ?? from, editor.state.doc.length),
						},
						scrollIntoView: true,
					});
			} else {
				source.current?.focus();
				if (from !== undefined) source.current?.setSelectionRange(from, to ?? from);
			}
		},
		[mode],
	);
	useImperativeHandle(selectionRef, () => ({ focus }), [focus]);

	const syncPaint = useCallback(() => {
		const textarea = source.current;
		const layer = paint.current;
		if (!textarea || !layer) return;
		layer.style.width = `${textarea.clientWidth}px`;
		layer.style.height = `${textarea.clientHeight}px`;
		layer.style.left = `${textarea.clientLeft}px`;
		layer.style.top = `${textarea.clientTop}px`;
		layer.scrollTop = textarea.scrollTop;
		layer.scrollLeft = textarea.scrollLeft;
	}, []);
	useLayoutEffect(() => {
		const textarea = source.current;
		if (!textarea || mode !== "source") return;
		syncPaint();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(syncPaint);
		observer.observe(textarea);
		return () => observer.disconnect();
	}, [mode, syncPaint]);
	useLayoutEffect(() => {
		if (showHighlight && source.current?.value === highlightedValue) syncPaint();
	}, [showHighlight, highlightedValue, syncPaint]);
	useLayoutEffect(() => {
		if (!focusOnChange.current || mode === "preview") return;
		focusOnChange.current = false;
		focus(selection.current.anchor, selection.current.head);
	}, [mode, focus]);

	function syncSelection({ currentTarget }: { currentTarget: HTMLTextAreaElement }) {
		onSelectionChange?.(currentTarget.selectionStart, currentTarget.selectionEnd);
	}
	function selectMode(next: Mode) {
		if (mode === next) return;
		const input = source.current;
		if (mode === "source" && input) selection.current = { anchor: input.selectionStart, head: input.selectionEnd };
		if (mode === "live" && view.current) {
			const { from, to } = view.current.state.selection.main;
			selection.current = { anchor: from, head: to };
		}
		focusOnChange.current = true;
		if (next === "live") setHasLiveView(true);
		field.onModeChange?.(next);
		setMode(next);
	}

	return (
		<div data-markdown-prompt={mode} className={cn("relative min-w-0 space-y-1.5", disabled && "opacity-60")}>
			<div
				role="group"
				aria-label="Markdown 视图"
				className="flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-md bg-surface-0 p-0.5"
			>
				{modes.map(([key, label, Icon]) => (
					<button
						type="button"
						key={key}
						aria-pressed={mode === key}
						disabled={disabled}
						onClick={() => selectMode(key)}
						className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-text-secondary hover:text-text-primary focus-visible:outline-accent aria-pressed:bg-surface-3 aria-pressed:text-text-primary"
					>
						<Icon aria-hidden size={13} />
						{label}
					</button>
				))}
			</div>
			<div
				className={
					mode === "source"
						? "relative grid min-w-0"
						: "absolute invisible inset-x-0 top-0 h-0 overflow-hidden pointer-events-none"
				}
			>
				<textarea
					id={field.id}
					aria-label={field["aria-label"]}
					className={cn(
						field.className,
						showHighlight && "!text-transparent caret-text-primary selection:bg-accent/35",
					)}
					style={field.style}
					ref={(node) => {
						source.current = node;
						if (typeof textareaRef === "function") textareaRef(node);
						else if (textareaRef)
							(textareaRef as React.MutableRefObject<HTMLTextAreaElement | null>).current = node;
					}}
					placeholder={field.placeholder}
					maxLength={field.maxLength}
					disabled={disabled}
					spellCheck={false}
					value={value}
					onChange={(event) => {
						const input = event.currentTarget;
						onValueChange(input.value);
						onSelectionChange?.(input.selectionStart, input.selectionEnd);
					}}
					onClick={syncSelection}
					onKeyUp={syncSelection}
					onSelect={syncSelection}
					onCompositionStart={() => setComposing(true)}
					onCompositionEnd={() => setComposing(false)}
					onScroll={syncPaint}
					onKeyDown={field.onKeyDown}
					onPaste={field.onPaste}
					onBlur={field.onBlur}
				/>
				{mode === "source" && (
					<div
						ref={paint}
						data-prompt-highlight=""
						hidden={!showHighlight}
						aria-hidden="true"
						className={cn(
							field.className,
							"pointer-events-none absolute select-none overflow-hidden whitespace-pre-wrap !border-0 !bg-transparent text-text-primary [overflow-wrap:break-word]",
						)}
					>
						<HighlightedPrompt text={highlightedValue} />
					</div>
				)}
			</div>
			{hasLiveView && (
				<div hidden={mode !== "live"}>
					<LiveEditor field={field} active={mode === "live"} viewRef={view} initialSelection={selection.current} />
				</div>
			)}
			{mode === "preview" && (
				<div className={cn(field.className, "overflow-auto break-words")} style={field.style}>
					{value ? (
						<AgentConversationMarkdownContent content={value} promptPreview />
					) : (
						<span className="text-text-tertiary">暂无内容</span>
					)}
				</div>
			)}
		</div>
	);
}
