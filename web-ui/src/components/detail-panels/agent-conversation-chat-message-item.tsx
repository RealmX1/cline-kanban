import * as Collapsible from "@radix-ui/react-collapsible";
import {
	type AgentConversationNormalizedToolKind,
	classifyAgentConversationToolKind,
	type PairedToolTimelineItem,
} from "@runtime-agent-conversation-timeline-grouping";
import {
	AlertCircle,
	Ban,
	Bot,
	Brain,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	FilePenLine,
	FileText,
	HelpCircle,
	ListChecks,
	MessageSquareQuote,
	RotateCcw,
	Search,
	Terminal,
	Wrench,
	XCircle,
} from "lucide-react";
import React, { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import {
	ConversationAnchorChip,
	type ResolveConversationAnchor,
} from "@/components/conversation-anchor/conversation-anchor-chip";
import { extractConversationAnchorMarkers } from "@/components/conversation-anchor/conversation-anchor-markers";
import {
	isAgentChatReasoningMessageStillStreaming,
	isAgentChatToolMessageStillRunning,
} from "@/components/detail-panels/agent-chat-message-activity-state";
import {
	formatToolInputForDisplay,
	getToolDisplay,
	parseToolMessageContent,
	parseToolOutput,
} from "@/components/detail-panels/agent-conversation-chat-message-utils";
import { AgentConversationMarkdownContent } from "@/components/detail-panels/agent-conversation-markdown-content";
import { TaskAgentUserDecisionBlock } from "@/components/detail-panels/task-agent-user-decision-block";
import { authorLabels, describeDelivery, describeInputOrigin, inputAuthor } from "@/components/message-origin";
import { TaskImageStrip } from "@/components/task-image-strip";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { AgentConversationChatMessage } from "@/hooks/use-agent-conversation-chat-session";
import type {
	RuntimeTaskChatMessagePlanLifecycle,
	RuntimeTaskChatMessageStructuredDecisionDisplay,
	RuntimeTaskChatMessageToolRejection,
	RuntimeTaskChatStructuredToolCall,
	RuntimeTaskConversationHistoryBodyLocator,
} from "@/runtime/types";
import { stripAnsi } from "@/utils/strip-ansi";

export function formatCompactByteLength(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderToolKindIcon(toolKind: AgentConversationNormalizedToolKind): ReactElement {
	const iconProps = { size: 13, className: "shrink-0 text-text-tertiary" };
	switch (toolKind) {
		case "read":
			return <FileText {...iconProps} />;
		case "edit":
			return <FilePenLine {...iconProps} />;
		case "execute":
			return <Terminal {...iconProps} />;
		case "search":
			return <Search {...iconProps} />;
		default:
			return <Wrench {...iconProps} />;
	}
}

interface ParsedStructuredDiffBlock {
	path: string;
	oldText: string | null;
	newText: string | null;
}

interface ParsedStructuredContentBlocks {
	diffs: ParsedStructuredDiffBlock[];
	texts: string[];
	extraJson: unknown[];
}

function extractStructuredContentBlocks(content: readonly unknown[] | null | undefined): ParsedStructuredContentBlocks {
	const diffs: ParsedStructuredDiffBlock[] = [];
	const texts: string[] = [];
	const extraJson: unknown[] = [];

	if (!Array.isArray(content)) {
		return { diffs, texts, extraJson };
	}

	for (const entry of content) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			if (typeof entry === "string" && entry.trim()) {
				texts.push(entry);
			} else if (entry != null) {
				extraJson.push(entry);
			}
			continue;
		}
		const record = entry as Record<string, unknown>;
		if (record.type === "diff") {
			diffs.push({
				path: typeof record.path === "string" ? record.path : "diff",
				oldText: typeof record.oldText === "string" ? record.oldText : null,
				newText: typeof record.newText === "string" ? record.newText : null,
			});
			continue;
		}
		if (record.type === "content" && typeof record.content === "object" && record.content !== null) {
			const nested = record.content as Record<string, unknown>;
			if (nested.type === "text" && typeof nested.text === "string" && nested.text.trim()) {
				texts.push(nested.text);
				continue;
			}
		}
		if (record.type === "text" && typeof record.text === "string" && record.text.trim()) {
			texts.push(record.text);
			continue;
		}
		if (record.type === "terminal") {
			// Terminal output is already rendered via structuredToolCall.terminalOutputText
			continue;
		}
		extraJson.push(entry);
	}

	return { diffs, texts, extraJson };
}

function formatRawInputBlock(toolName: string, rawInput: unknown): string | null {
	if (rawInput === undefined || rawInput === null) return null;
	if (typeof rawInput === "string") {
		const trimmed = rawInput.trim();
		if (!trimmed) return null;
		const formattedRunCommands = formatToolInputForDisplay(toolName, trimmed);
		if (formattedRunCommands) return formattedRunCommands;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			return JSON.stringify(parsed, null, 2);
		} catch {
			return trimmed;
		}
	}
	const stringified = JSON.stringify(rawInput, null, 2);
	const formattedRunCommands = formatToolInputForDisplay(toolName, stringified);
	return formattedRunCommands ?? stringified;
}

function formatRawOutputBlock(rawOutput: unknown): string | null {
	if (rawOutput === undefined || rawOutput === null) return null;
	if (typeof rawOutput === "string") {
		const stripped = stripAnsi(rawOutput).trim();
		return stripped.length > 0 ? stripped : null;
	}
	const stringified = JSON.stringify(rawOutput, null, 2);
	return stringified.length > 0 ? stringified : null;
}

function StructuredDiffPreview({ diff }: { diff: ParsedStructuredDiffBlock }): ReactElement {
	const oldLines = diff.oldText ? diff.oldText.split("\n") : [];
	const newLines = diff.newText ? diff.newText.split("\n") : [];
	return (
		<div className="overflow-hidden rounded border border-border bg-surface-0">
			<div className="border-b border-border bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-secondary">
				{diff.path}
			</div>
			<pre className="max-h-64 overflow-auto px-2 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">
				{oldLines.map((line, index) => (
					<div key={`old-${index}`} className="bg-status-red/10 text-status-red">
						{`- ${line}`}
					</div>
				))}
				{newLines.map((line, index) => (
					<div key={`new-${index}`} className="bg-status-green/10 text-status-green">
						{`+ ${line}`}
					</div>
				))}
			</pre>
		</div>
	);
}

function DeferredBodyStatusNotice({
	isLoading,
	error,
	isOfflineCacheMode,
	byteLength,
	onRetry,
}: {
	isLoading: boolean;
	error: string | null;
	isOfflineCacheMode?: boolean;
	byteLength: number;
	onRetry?: () => void;
}): ReactElement | null {
	if (isLoading) {
		return (
			<div className="flex items-center gap-1.5 rounded bg-surface-1 px-2 py-1.5 text-xs text-text-secondary">
				<Spinner size={12} />
				<span>正在按需加载完整内容（{formatCompactByteLength(byteLength)}）…</span>
			</div>
		);
	}
	if (error) {
		return (
			<div className="flex flex-wrap items-center gap-2 rounded border border-status-red/30 bg-status-red/5 px-2 py-1.5 text-xs text-status-red">
				<span>{error}</span>
				{!isOfflineCacheMode && onRetry ? (
					<button
						type="button"
						onClick={onRetry}
						className="inline-flex items-center gap-1 rounded border border-border bg-surface-1 px-2 py-0.5 text-xs text-text-primary hover:bg-surface-2 max-md:min-h-11"
					>
						<RotateCcw size={12} />
						重试
					</button>
				) : null}
			</div>
		);
	}
	if (isOfflineCacheMode) {
		return (
			<div className="rounded bg-surface-1 px-2 py-1.5 text-xs text-text-secondary">
				离线缓存模式：此条完整内容（{formatCompactByteLength(byteLength)}
				）尚未下载到本地，所属实例在线时可按需加载或完整下载。
			</div>
		);
	}
	return null;
}

export interface DeferredBodyInteractionProps {
	onLoadDeferredBodies?: (locators: readonly RuntimeTaskConversationHistoryBodyLocator[]) => void;
	loadingBodyMessageIds?: ReadonlySet<string>;
	bodyErrorByMessageId?: ReadonlyMap<string, string>;
	isOfflineCacheMode?: boolean;
}

export interface ToolStepBlockProps extends DeferredBodyInteractionProps {
	item: PairedToolTimelineItem;
	expanded?: boolean;
	onToggleExpanded?: () => void;
}

export function ToolStepBlock({
	item,
	expanded: controlledExpanded,
	onToggleExpanded,
	onLoadDeferredBodies,
	loadingBodyMessageIds,
	bodyErrorByMessageId,
	isOfflineCacheMode,
}: ToolStepBlockProps): ReactElement {
	const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
	const expanded = controlledExpanded ?? uncontrolledExpanded;

	const memberMessages = useMemo(
		() =>
			[item.combinedMessage, item.callMessage, item.resultMessage].filter(
				(msg): msg is AgentConversationChatMessage => msg !== null,
			),
		[item.callMessage, item.combinedMessage, item.resultMessage],
	);

	const deferredLocators = useMemo(
		() =>
			memberMessages
				.map((msg) => msg.meta?.deferredBody?.locator)
				.filter((loc): loc is RuntimeTaskConversationHistoryBodyLocator => Boolean(loc)),
		[memberMessages],
	);

	const isLoadingBody = memberMessages.some((msg) => loadingBodyMessageIds?.has(msg.id));
	const bodyError =
		memberMessages.map((msg) => bodyErrorByMessageId?.get(msg.id)).find((err): err is string => Boolean(err)) ?? null;

	const handleToggle = () => {
		const willExpand = !expanded;
		if (onToggleExpanded) {
			onToggleExpanded();
		} else {
			setUncontrolledExpanded(willExpand);
		}
		if (willExpand && deferredLocators.length > 0 && onLoadDeferredBodies && !isOfflineCacheMode) {
			onLoadDeferredBodies(deferredLocators);
		}
	};

	// Trigger load automatically if expanded programmatically (e.g. "Expand all in group")
	const lastAutoTriggeredLocatorsRef = useRef<string>("");
	useEffect(() => {
		if (!expanded || deferredLocators.length === 0 || !onLoadDeferredBodies || isOfflineCacheMode) return;
		const key = deferredLocators.map((loc) => loc.messageId).join(",");
		if (key === lastAutoTriggeredLocatorsRef.current) return;
		lastAutoTriggeredLocatorsRef.current = key;
		onLoadDeferredBodies(deferredLocators);
	}, [deferredLocators, expanded, isOfflineCacheMode, onLoadDeferredBodies]);

	// Extract display details across ACP structured, legacy Tool:/Input:/Output:, and paired native call/result
	const displayData = useMemo(() => {
		const combined = item.combinedMessage;
		const structured: RuntimeTaskChatStructuredToolCall | undefined =
			combined?.meta?.structuredToolCall ??
			item.callMessage?.meta?.structuredToolCall ??
			item.resultMessage?.meta?.structuredToolCall;

		if (structured) {
			const toolName = item.toolName || "工具";
			const rawInputStr =
				structured.rawInput === undefined
					? null
					: typeof structured.rawInput === "string"
						? structured.rawInput
						: JSON.stringify(structured.rawInput, null, 2);
			const toolDisplay = getToolDisplay(toolName, rawInputStr);
			const formattedInput = formatRawInputBlock(toolName, structured.rawInput);
			const contentBlocks = extractStructuredContentBlocks(structured.content);
			const terminalOutput = structured.terminalOutputText ? stripAnsi(structured.terminalOutputText) : null;
			const rawOutputText =
				!terminalOutput && contentBlocks.diffs.length === 0 && contentBlocks.texts.length === 0
					? formatRawOutputBlock(structured.rawOutput)
					: null;
			const extraJsonText =
				contentBlocks.extraJson.length > 0 ? JSON.stringify(contentBlocks.extraJson, null, 2) : null;
			const combinedOutputText = [rawOutputText, extraJsonText].filter(Boolean).join("\n\n") || null;
			const hasDetailedVisualOutput = Boolean(
				terminalOutput || contentBlocks.diffs.length > 0 || contentBlocks.texts.length > 0,
			);
			const errorText = item.hasError
				? !hasDetailedVisualOutput && combinedOutputText
					? combinedOutputText
					: "工具执行失败"
				: null;
			const visibleOutputText = item.hasError && !hasDetailedVisualOutput ? null : combinedOutputText;
			const summary =
				toolDisplay.inputSummary ??
				combined?.meta?.contentSummary ??
				(structured.locations?.[0]?.path ? structured.locations[0].path : null);
			return {
				toolDisplayName: toolDisplay.toolName,
				inputSummary: summary,
				formattedInput,
				inputLabel: item.toolKind === "execute" ? "Command" : "Input",
				locations: structured.locations ?? [],
				diffs: contentBlocks.diffs,
				contentTexts: contentBlocks.texts,
				terminalOutput,
				outputText: visibleOutputText,
				parsedToolOutput: visibleOutputText && rawOutputText ? parseToolOutput(visibleOutputText) : null,
				errorText,
				hasStructured: true,
			};
		}

		if (combined && !item.callMessage && !item.resultMessage) {
			const isFormattedToolBlock =
				combined.content.startsWith("Tool:") ||
				combined.content.includes("\nInput:\n") ||
				combined.content.includes("\nOutput:\n") ||
				combined.content.includes("\nError:\n");
			if (isFormattedToolBlock) {
				const parsed = parseToolMessageContent(combined.content);
				const effectiveName = parsed.toolName !== "unknown" ? parsed.toolName : item.toolName;
				const toolDisplay = getToolDisplay(effectiveName, parsed.input);
				const fullInput = formatRawInputBlock(effectiveName, parsed.input);
				return {
					toolDisplayName: toolDisplay.toolName,
					inputSummary: toolDisplay.inputSummary ?? combined.meta?.contentSummary ?? null,
					formattedInput: fullInput,
					inputLabel: item.toolKind === "execute" ? "Command" : "Input",
					locations: [] as Array<{ path: string; line?: number | null }>,
					diffs: [] as ParsedStructuredDiffBlock[],
					contentTexts: [] as string[],
					terminalOutput: null as string | null,
					outputText: parsed.output,
					parsedToolOutput: parsed.output ? parseToolOutput(parsed.output) : null,
					errorText: parsed.error,
					hasStructured: false,
				};
			}
			const toolDisplay = getToolDisplay(item.toolName, combined.content || null);
			const contentText = combined.content.trim() ? stripAnsi(combined.content) : null;
			return {
				toolDisplayName: toolDisplay.toolName,
				inputSummary: combined.meta?.contentSummary ?? toolDisplay.inputSummary ?? null,
				formattedInput: null as string | null,
				inputLabel: "Input",
				locations: [] as Array<{ path: string; line?: number | null }>,
				diffs: [] as ParsedStructuredDiffBlock[],
				contentTexts: [] as string[],
				terminalOutput: null as string | null,
				outputText: item.hasError ? null : contentText,
				parsedToolOutput: !item.hasError && contentText ? parseToolOutput(contentText) : null,
				errorText: item.hasError ? (contentText ?? "工具执行失败") : null,
				hasStructured: false,
			};
		}

		// Paired native callMessage + resultMessage
		const callContent = item.callMessage?.content ?? "";
		const resultContent = item.resultMessage?.content ?? "";
		const toolDisplay = getToolDisplay(item.toolName, callContent || null);
		const summary =
			item.callMessage?.meta?.contentSummary ??
			toolDisplay.inputSummary ??
			item.resultMessage?.meta?.contentSummary ??
			null;
		const formattedInput = callContent.trim() ? formatRawInputBlock(item.toolName, callContent) : null;
		const strippedResult = resultContent.trim() ? stripAnsi(resultContent) : null;
		return {
			toolDisplayName: toolDisplay.toolName,
			inputSummary: summary,
			formattedInput,
			inputLabel: item.toolKind === "execute" ? "Command" : "Input",
			locations: [] as Array<{ path: string; line?: number | null }>,
			diffs: [] as ParsedStructuredDiffBlock[],
			contentTexts: [] as string[],
			terminalOutput: null as string | null,
			outputText: item.hasError ? null : strippedResult,
			parsedToolOutput: !item.hasError && strippedResult ? parseToolOutput(strippedResult) : null,
			errorText: item.hasError ? (strippedResult ?? "工具执行失败") : null,
			hasStructured: false,
		};
	}, [item]);

	const hasExpandableContent = Boolean(
		item.hasDeferredBody ||
			displayData.formattedInput ||
			displayData.locations.length > 0 ||
			displayData.diffs.length > 0 ||
			displayData.contentTexts.length > 0 ||
			displayData.terminalOutput ||
			displayData.outputText ||
			displayData.errorText,
	);

	const isRunning = item.isRunning || memberMessages.some((msg) => isAgentChatToolMessageStillRunning(msg));

	return (
		<div
			className="w-full"
			data-history-message-role="tool"
			data-history-message-id={item.id}
			data-tool-kind={item.toolKind}
			data-search-match={item.matchesSearch ? "true" : undefined}
		>
			<button
				type="button"
				aria-expanded={hasExpandableContent ? expanded : undefined}
				onClick={hasExpandableContent ? handleToggle : undefined}
				className={cn(
					"group flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-sm max-md:min-h-11",
					hasExpandableContent && "cursor-pointer hover:bg-surface-2/60",
					item.matchesSearch && "bg-accent/10",
				)}
			>
				{isRunning ? (
					<Spinner size={14} className="shrink-0" />
				) : item.hasError ? (
					<XCircle size={14} className="shrink-0 text-status-red" />
				) : (
					renderToolKindIcon(item.toolKind)
				)}
				<span
					className={cn(
						"shrink-0 font-semibold group-hover:text-text-primary",
						expanded ? "text-text-primary" : "text-text-secondary",
					)}
				>
					{displayData.toolDisplayName}
				</span>
				{displayData.inputSummary ? (
					<span
						className={cn(
							"min-w-0 truncate text-xs group-hover:text-text-secondary",
							expanded ? "text-text-secondary" : "text-text-tertiary",
						)}
					>
						{displayData.inputSummary}
					</span>
				) : null}
				{item.hasDeferredBody ? (
					<span className="ml-auto shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-tertiary">
						{formatCompactByteLength(item.deferredByteLength)}
					</span>
				) : null}
				{hasExpandableContent ? (
					<span
						className={cn(
							"shrink-0 group-hover:text-text-secondary",
							!item.hasDeferredBody && "ml-auto",
							expanded ? "text-text-secondary" : "text-text-tertiary",
						)}
					>
						{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
					</span>
				) : null}
			</button>

			{expanded ? (
				<div className="mt-1 space-y-2 pr-1.5 pl-6 pb-1.5">
					{item.hasDeferredBody ? (
						<DeferredBodyStatusNotice
							isLoading={isLoadingBody}
							error={bodyError}
							isOfflineCacheMode={isOfflineCacheMode}
							byteLength={item.deferredByteLength}
							onRetry={() => {
								if (deferredLocators.length > 0 && onLoadDeferredBodies) {
									onLoadDeferredBodies(deferredLocators);
								}
							}}
						/>
					) : null}

					{displayData.locations.length > 0 ? (
						<div className="flex flex-wrap gap-1.5">
							{displayData.locations.map((loc, index) => (
								<span
									key={`${loc.path}-${loc.line ?? index}`}
									className="rounded border border-border bg-surface-1 px-1.5 py-0.5 font-mono text-[11px] text-text-secondary"
								>
									{loc.line != null ? `${loc.path}:${loc.line}` : loc.path}
								</span>
							))}
						</div>
					) : null}

					{displayData.formattedInput ? (
						<div>
							<div className="mb-0.5 text-xs text-text-tertiary">{displayData.inputLabel}</div>
							<pre className="max-h-60 overflow-auto rounded bg-surface-0 px-2 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
								{displayData.formattedInput}
							</pre>
						</div>
					) : null}

					{displayData.diffs.map((diff, index) => (
						<StructuredDiffPreview key={`${diff.path}-${index}`} diff={diff} />
					))}

					{displayData.terminalOutput ? (
						<div>
							<div className="mb-0.5 text-xs text-text-tertiary">Terminal</div>
							<pre className="max-h-72 overflow-auto rounded bg-surface-0 px-2 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
								{displayData.terminalOutput}
							</pre>
						</div>
					) : null}

					{displayData.contentTexts.map((text, index) => (
						<div key={`text-${index}`}>
							<div className="mb-0.5 text-xs text-text-tertiary">Output</div>
							<pre className="max-h-60 overflow-auto rounded bg-surface-0 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
								{stripAnsi(text)}
							</pre>
						</div>
					))}

					{displayData.parsedToolOutput ? (
						displayData.parsedToolOutput.results.map((result, i) => (
							<div key={i}>
								{displayData.parsedToolOutput && displayData.parsedToolOutput.results.length > 1 ? (
									<div className="mb-0.5 truncate text-xs text-text-tertiary">{result.query}</div>
								) : null}
								{result.error ? (
									<pre className="max-h-60 overflow-auto rounded bg-status-red/5 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-status-red">
										{result.error}
									</pre>
								) : null}
								{result.content ? (
									<pre className="max-h-60 overflow-auto rounded bg-surface-0 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
										{result.content}
									</pre>
								) : null}
							</div>
						))
					) : displayData.outputText ? (
						<div>
							<div className="mb-0.5 text-xs text-text-tertiary">Output</div>
							<pre className="max-h-60 overflow-auto rounded bg-surface-0 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
								{displayData.outputText}
							</pre>
						</div>
					) : null}

					{displayData.errorText ? (
						<div>
							<div className="mb-0.5 text-xs text-status-red">Error</div>
							<pre className="max-h-60 overflow-auto rounded bg-status-red/5 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-status-red">
								{displayData.errorText}
							</pre>
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function ToolMessageBlock({
	message,
	onLoadDeferredBodies,
	loadingBodyMessageIds,
	bodyErrorByMessageId,
	isOfflineCacheMode,
}: {
	message: AgentConversationChatMessage;
} & DeferredBodyInteractionProps): ReactElement {
	const item = useMemo<PairedToolTimelineItem>(() => {
		const toolName = message.meta?.toolName ?? "tool";
		const toolKind = classifyAgentConversationToolKind(toolName, message.meta?.toolKind);
		const deferred = message.meta?.deferredBody;
		const status = message.meta?.toolCallStatus?.toLowerCase();
		const hasError =
			status === "failed" ||
			status === "error" ||
			message.content.includes("\nError:\n") ||
			message.content.startsWith("Error:");
		return {
			kind: "paired_tool",
			id: message.id,
			toolName,
			toolKind,
			toolCallId: message.meta?.toolCallId ?? null,
			callMessage: null,
			resultMessage: null,
			combinedMessage: message,
			hasError,
			isRunning: isAgentChatToolMessageStillRunning(message),
			deferredByteLength: deferred?.byteLength ?? 0,
			hasDeferredBody: Boolean(deferred),
			matchesSearch: false,
		};
	}, [message]);

	return (
		<ToolStepBlock
			item={item}
			onLoadDeferredBodies={onLoadDeferredBodies}
			loadingBodyMessageIds={loadingBodyMessageIds}
			bodyErrorByMessageId={bodyErrorByMessageId}
			isOfflineCacheMode={isOfflineCacheMode}
		/>
	);
}

export interface ReasoningMessageBlockProps extends DeferredBodyInteractionProps {
	message: AgentConversationChatMessage;
	expanded?: boolean;
	onToggleExpanded?: () => void;
	label?: string;
	matchesSearch?: boolean;
}

export function ReasoningMessageBlock({
	message,
	expanded: controlledExpanded,
	onToggleExpanded,
	label = "Reasoning",
	matchesSearch = false,
	onLoadDeferredBodies,
	loadingBodyMessageIds,
	bodyErrorByMessageId,
	isOfflineCacheMode,
}: ReasoningMessageBlockProps): ReactElement {
	const isStreaming = isAgentChatReasoningMessageStillStreaming(message);
	const [uncontrolledExpanded, setUncontrolledExpanded] = useState(isStreaming);
	const wasStreamingRef = useRef(isStreaming);
	const expanded = controlledExpanded ?? uncontrolledExpanded;
	const deferred = message.meta?.deferredBody;

	useEffect(() => {
		if (wasStreamingRef.current && !isStreaming && controlledExpanded === undefined) {
			setUncontrolledExpanded(false);
		}
		wasStreamingRef.current = isStreaming;
	}, [controlledExpanded, isStreaming]);

	const isLoadingBody = Boolean(loadingBodyMessageIds?.has(message.id));
	const bodyError = bodyErrorByMessageId?.get(message.id) ?? null;

	const handleOpenChange = (nextOpen: boolean) => {
		if (onToggleExpanded) {
			onToggleExpanded();
		} else {
			setUncontrolledExpanded(nextOpen);
		}
		if (nextOpen && deferred && onLoadDeferredBodies && !isOfflineCacheMode) {
			onLoadDeferredBodies([deferred.locator]);
		}
	};

	const lastTriggeredRef = useRef<string>("");
	useEffect(() => {
		if (!expanded || !deferred || !onLoadDeferredBodies || isOfflineCacheMode) return;
		if (lastTriggeredRef.current === deferred.locator.messageId) return;
		lastTriggeredRef.current = deferred.locator.messageId;
		onLoadDeferredBodies([deferred.locator]);
	}, [deferred, expanded, isOfflineCacheMode, onLoadDeferredBodies]);

	return (
		<Collapsible.Root
			open={expanded}
			onOpenChange={handleOpenChange}
			className="w-full"
			data-history-message-role="reasoning"
			data-history-message-id={message.id}
			data-search-match={matchesSearch ? "true" : undefined}
		>
			<Collapsible.Trigger asChild>
				<button
					type="button"
					aria-expanded={expanded}
					className={cn(
						"group flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-sm hover:bg-surface-2/60 max-md:min-h-11",
						matchesSearch && "bg-accent/10",
					)}
				>
					<Brain size={14} className="shrink-0 text-text-tertiary" />
					<span
						className={cn(
							"shrink-0 font-semibold group-hover:text-text-secondary",
							expanded ? "text-text-secondary" : "text-text-tertiary",
						)}
					>
						{label}
					</span>
					{!expanded && message.meta?.contentSummary ? (
						<span className="min-w-0 truncate text-xs text-text-tertiary">{message.meta.contentSummary}</span>
					) : null}
					{deferred ? (
						<span className="ml-auto shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-tertiary">
							{formatCompactByteLength(deferred.byteLength)}
						</span>
					) : null}
					<span
						className={cn(
							"shrink-0 group-hover:text-text-tertiary",
							!deferred && "ml-auto",
							expanded ? "text-text-tertiary" : "text-text-tertiary/60",
						)}
					>
						{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
					</span>
				</button>
			</Collapsible.Trigger>
			<Collapsible.Content className="overflow-hidden data-[state=closed]:animate-[kb-collapsible-up_200ms_ease-out] data-[state=open]:animate-[kb-collapsible-down_200ms_ease-out]">
				<div className="mt-1 w-full space-y-1.5 pl-6 pr-1.5 pb-1">
					{deferred ? (
						<DeferredBodyStatusNotice
							isLoading={isLoadingBody}
							error={bodyError}
							isOfflineCacheMode={isOfflineCacheMode}
							byteLength={deferred.byteLength}
							onRetry={() => onLoadDeferredBodies?.([deferred.locator])}
						/>
					) : null}
					{message.content ? (
						<div className="text-sm italic whitespace-pre-wrap break-words text-text-tertiary">
							{message.content}
						</div>
					) : null}
				</div>
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

export interface SecondarySystemMessageBlockProps extends DeferredBodyInteractionProps {
	message: AgentConversationChatMessage;
	expanded?: boolean;
	onToggleExpanded?: () => void;
	matchesSearch?: boolean;
}

export function SecondarySystemMessageBlock({
	message,
	expanded: controlledExpanded,
	onToggleExpanded,
	matchesSearch = false,
	onLoadDeferredBodies,
	loadingBodyMessageIds,
	bodyErrorByMessageId,
	isOfflineCacheMode,
}: SecondarySystemMessageBlockProps): ReactElement {
	const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
	const expanded = controlledExpanded ?? uncontrolledExpanded;
	const deferred = message.meta?.deferredBody;
	const label = message.role === "status" ? "状态" : "系统记录";
	const isLoadingBody = Boolean(loadingBodyMessageIds?.has(message.id));
	const bodyError = bodyErrorByMessageId?.get(message.id) ?? null;

	const handleToggle = () => {
		const willExpand = !expanded;
		if (onToggleExpanded) {
			onToggleExpanded();
		} else {
			setUncontrolledExpanded(willExpand);
		}
		if (willExpand && deferred && onLoadDeferredBodies && !isOfflineCacheMode) {
			onLoadDeferredBodies([deferred.locator]);
		}
	};

	const lastTriggeredRef = useRef<string>("");
	useEffect(() => {
		if (!expanded || !deferred || !onLoadDeferredBodies || isOfflineCacheMode) return;
		if (lastTriggeredRef.current === deferred.locator.messageId) return;
		lastTriggeredRef.current = deferred.locator.messageId;
		onLoadDeferredBodies([deferred.locator]);
	}, [deferred, expanded, isOfflineCacheMode, onLoadDeferredBodies]);

	return (
		<div
			className="w-full"
			data-history-message-role={message.role}
			data-history-message-id={message.id}
			data-search-match={matchesSearch ? "true" : undefined}
		>
			<button
				type="button"
				aria-expanded={expanded}
				onClick={handleToggle}
				className={cn(
					"group flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-sm hover:bg-surface-2/60 max-md:min-h-11",
					matchesSearch && "bg-accent/10",
				)}
			>
				<span className="shrink-0 text-xs font-medium text-text-secondary">{label}</span>
				{!expanded && (message.meta?.contentSummary || message.content) ? (
					<span className="min-w-0 truncate text-xs text-text-tertiary">
						{message.meta?.contentSummary ?? message.content.split("\n")[0]}
					</span>
				) : null}
				{deferred ? (
					<span className="ml-auto shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-tertiary">
						{formatCompactByteLength(deferred.byteLength)}
					</span>
				) : null}
				<span className={cn("shrink-0 text-text-tertiary", !deferred && "ml-auto")}>
					{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
				</span>
			</button>
			{expanded ? (
				<div className="mt-1 space-y-1.5 pl-6 pr-1.5 pb-1">
					{deferred ? (
						<DeferredBodyStatusNotice
							isLoading={isLoadingBody}
							error={bodyError}
							isOfflineCacheMode={isOfflineCacheMode}
							byteLength={deferred.byteLength}
							onRetry={() => onLoadDeferredBodies?.([deferred.locator])}
						/>
					) : null}
					{message.content ? (
						<div className="rounded border border-border bg-surface-1 px-2.5 py-1.5 text-xs whitespace-pre-wrap break-words text-text-secondary">
							{message.content}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function formatDecisionResolutionLabel(state: RuntimeTaskChatMessageStructuredDecisionDisplay["resolutionState"]): {
	text: string;
	toneClass: string;
} {
	switch (state) {
		case "answered":
			return { text: "已回答", toneClass: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" };
		case "user_rejected_without_answering":
			return { text: "已拒绝", toneClass: "bg-status-red/15 text-status-red border-status-red/30" };
		case "abandoned_without_recorded_tool_result":
			return { text: "未记录回执", toneClass: "bg-surface-3 text-text-tertiary border-border" };
		default:
			return { text: "待确认", toneClass: "bg-amber-500/15 text-amber-300 border-amber-500/30" };
	}
}

function StructuredDecisionDisplayBlock({
	decision,
}: {
	decision: RuntimeTaskChatMessageStructuredDecisionDisplay;
}): ReactElement {
	const resolution = formatDecisionResolutionLabel(decision.resolutionState);
	return (
		<div
			data-structured-decision-card=""
			data-decision-tool={decision.decisionToolName}
			className="rounded-md border border-accent/35 bg-surface-2/85 px-3 py-2.5 text-sm text-text-primary"
		>
			<div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
				<HelpCircle size={14} className="shrink-0 text-accent" />
				<span className="font-semibold text-text-primary">结构化问答</span>
				<span className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-text-secondary">
					{decision.decisionToolName}
				</span>
				<span className={cn("ml-auto rounded border px-1.5 py-0.5 text-[11px] font-medium", resolution.toneClass)}>
					{resolution.text}
				</span>
			</div>
			<div className="space-y-2.5">
				{decision.questions.map((question, qIndex) => {
					const selectedSet = new Set(question.selectedOptionLabels.map((label) => label.trim()));
					const optionLabelSet = new Set(question.options.map((option) => option.label.trim()));
					const unmatchedSelectedLabels = question.selectedOptionLabels.filter(
						(label) => label.trim().length > 0 && !optionLabelSet.has(label.trim()),
					);
					return (
						<div
							key={`${question.id}-${qIndex}`}
							className="rounded border border-border/80 bg-surface-1/80 px-2.5 py-2 space-y-1.5"
						>
							<div className="flex flex-wrap items-center gap-1.5">
								{question.header ? (
									<span className="rounded bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent">
										{question.header}
									</span>
								) : null}
								<span className="font-medium text-text-primary">{question.questionText}</span>
							</div>
							{question.options.length > 0 ? (
								<ul className="space-y-1 pt-0.5">
									{question.options.map((option, optIdx) => {
										const isSelected = selectedSet.has(option.label.trim());
										return (
											<li
												key={`${option.label}-${optIdx}`}
												data-decision-option-selected={isSelected ? "true" : "false"}
												className={cn(
													"flex items-start gap-1.5 rounded border px-2 py-1 text-xs",
													isSelected
														? "border-emerald-500/45 bg-emerald-500/12 text-text-primary"
														: "border-border/60 bg-surface-2/40 text-text-secondary",
												)}
											>
												{isSelected ? (
													<CheckCircle2 size={13} className="mt-0.5 shrink-0 text-emerald-400" />
												) : (
													<span className="mt-1 inline-block h-2 w-2 shrink-0 rounded-full border border-text-tertiary/60" />
												)}
												<div className="min-w-0 flex-1">
													<div className={cn("break-words", isSelected && "font-medium text-emerald-200")}>
														{option.label}
													</div>
													{option.description ? (
														<div className="text-[11px] text-text-tertiary break-words">
															{option.description}
														</div>
													) : null}
												</div>
											</li>
										);
									})}
								</ul>
							) : null}
							{question.selectedOptionLabels.length > 0 && question.options.length === 0 ? (
								<div className="flex flex-wrap items-center gap-1.5 text-xs">
									<span className="text-text-tertiary">已选：</span>
									{question.selectedOptionLabels.map((label, sIdx) => (
										<span
											key={`${label}-${sIdx}`}
											data-decision-option-selected="true"
											className="inline-flex items-center gap-1 rounded border border-emerald-500/45 bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-200"
										>
											<CheckCircle2 size={12} className="shrink-0 text-emerald-400" />
											{label}
										</span>
									))}
								</div>
							) : null}
							{question.options.length > 0 && unmatchedSelectedLabels.length > 0 ? (
								<div data-decision-custom-answer="true" className="flex flex-wrap items-center gap-1.5 text-xs">
									<span className="text-text-tertiary">自定义回答：</span>
									{unmatchedSelectedLabels.map((label, sIdx) => (
										<span
											key={`${label}-${sIdx}`}
											data-decision-option-selected="true"
											className="inline-flex items-center gap-1 rounded border border-emerald-500/45 bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-200"
										>
											<CheckCircle2 size={12} className="shrink-0 text-emerald-400" />
											{label}
										</span>
									))}
								</div>
							) : null}
							{question.freeTextNote ? (
								<div
									data-decision-free-text-note=""
									className="rounded border border-amber-500/40 bg-amber-500/12 px-2.5 py-1.5 text-xs text-amber-100"
								>
									<div className="mb-0.5 flex items-center gap-1 font-semibold text-amber-300">
										<MessageSquareQuote size={12} className="shrink-0" />
										<span>用户自由备注</span>
									</div>
									<div className="whitespace-pre-wrap break-words">{question.freeTextNote}</div>
								</div>
							) : null}
							{!question.freeTextNote && question.selectedOptionLabels.length === 0 && question.rawAnswerText ? (
								<div className="rounded border border-border bg-surface-2 px-2 py-1 text-xs text-text-secondary whitespace-pre-wrap break-words">
									回答：{question.rawAnswerText}
								</div>
							) : null}
						</div>
					);
				})}
			</div>
			{decision.followupPromptExcerpt ? (
				<div className="mt-2 rounded border border-border/80 bg-surface-1 px-2.5 py-1.5 text-xs text-text-secondary">
					<span className="font-medium text-text-primary">后续补充：</span>
					<span className="whitespace-pre-wrap break-words">{decision.followupPromptExcerpt}</span>
				</div>
			) : null}
		</div>
	);
}

function formatPlanLifecycleBadge(stage: RuntimeTaskChatMessagePlanLifecycle["stage"]): {
	text: string;
	toneClass: string;
} {
	switch (stage) {
		case "approved":
			return { text: "计划已批准", toneClass: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" };
		case "rejected":
			return { text: "计划已拒绝", toneClass: "bg-status-red/15 text-status-red border-status-red/30" };
		case "rejected_followup":
			return { text: "拒绝并追改", toneClass: "bg-amber-500/15 text-amber-300 border-amber-500/30" };
		case "proposed_without_recorded_verdict":
			return { text: "待确认计划", toneClass: "bg-surface-3 text-text-secondary border-border" };
		default:
			return { text: "提议计划", toneClass: "bg-accent/15 text-accent border-accent/30" };
	}
}

function isTrivialRawJsonToolPayload(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
	try {
		const parsed = JSON.parse(trimmed);
		return typeof parsed === "object" && parsed !== null;
	} catch {
		return false;
	}
}

function PlanLifecycleBlock({
	plan,
	fallbackContent,
}: {
	plan: RuntimeTaskChatMessagePlanLifecycle;
	fallbackContent: string;
}): ReactElement {
	const badge = formatPlanLifecycleBadge(plan.stage);
	const trimmedFallback = fallbackContent.trim();
	const allowFallbackBody =
		plan.stage !== "rejected_followup" &&
		!plan.followupInstructionText &&
		trimmedFallback.length > 0 &&
		!isTrivialRawJsonToolPayload(trimmedFallback);
	const bodyText = plan.planText?.trim() || (allowFallbackBody ? trimmedFallback : "");
	return (
		<div
			data-plan-lifecycle-card=""
			data-plan-lifecycle-stage={plan.stage}
			className="rounded-md border border-border bg-surface-1 px-3 py-2.5 text-sm text-text-primary space-y-2"
		>
			<div className="flex flex-wrap items-center gap-1.5 text-xs">
				<ListChecks size={14} className="shrink-0 text-accent" />
				<span className="font-semibold text-text-primary">执行计划</span>
				{plan.planFilePath ? (
					<span className="truncate font-mono text-[11px] text-text-tertiary">{plan.planFilePath}</span>
				) : null}
				<span className={cn("ml-auto rounded border px-1.5 py-0.5 text-[11px] font-medium", badge.toneClass)}>
					{badge.text}
				</span>
			</div>
			{plan.followupInstructionText ? (
				<div className="rounded border border-amber-500/40 bg-amber-500/12 px-2.5 py-1.5 text-xs text-amber-100">
					<div className="mb-0.5 font-semibold text-amber-300">用户追改要求</div>
					<div className="whitespace-pre-wrap break-words">{plan.followupInstructionText}</div>
				</div>
			) : null}
			{plan.approvalEvidence ? (
				<div className="text-xs text-text-secondary whitespace-pre-wrap break-words">{plan.approvalEvidence}</div>
			) : null}
			{bodyText ? <AgentConversationMarkdownContent content={bodyText} /> : null}
		</div>
	);
}

function ToolRejectionBlock({ rejection }: { rejection: RuntimeTaskChatMessageToolRejection }): ReactElement {
	return (
		<div
			data-tool-rejection-card=""
			className="rounded-md border border-status-red/35 bg-status-red/10 px-3 py-2 text-sm text-text-primary space-y-1"
		>
			<div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-status-red">
				<Ban size={13} className="shrink-0" />
				<span>工具调用已拒绝</span>
				{rejection.toolName ? (
					<span className="rounded bg-status-red/15 px-1.5 py-0.5 font-mono text-[11px]">
						{rejection.toolName}
					</span>
				) : null}
			</div>
			{rejection.toolInputSummary ? (
				<div className="text-xs font-mono text-text-secondary break-all">{rejection.toolInputSummary}</div>
			) : null}
			{rejection.reasonText ? (
				<div className="whitespace-pre-wrap break-words text-xs text-text-primary">{rejection.reasonText}</div>
			) : null}
		</div>
	);
}

const LEVEL1_NARRATIVE_CLIENT_SAFETY_VALVE_BYTES = 4096;
const LEVEL1_NARRATIVE_CLIENT_PREVIEW_BYTES = 2048;

function measureUtf8ByteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

function sliceUtf8PreviewByBytes(text: string, maxBytes: number): string {
	const encoder = new TextEncoder();
	if (encoder.encode(text).length <= maxBytes) return text;
	let bytes = 0;
	let out = "";
	for (const ch of text) {
		const chBytes = encoder.encode(ch).length;
		if (bytes + chBytes > maxBytes) break;
		bytes += chBytes;
		out += ch;
	}
	return `${out}…`;
}

/**
 * ActivityGroup Level 1 内联叙事块：直接完整渲染过渡句与被折叠的实质性分析段落；
 * 超过 4 KiB 安全阀时（服务端溢出至 Level 2，或客户端切换折叠的 >4 KiB 实质性分析），
 * 展示前 2 KiB 预览并提供展开完整正文按钮。
 */
export function ActivityGroupNarrativeBlock({
	message,
	matchesSearch = false,
	onLoadDeferredBodies,
	loadingBodyMessageIds,
	bodyErrorByMessageId,
	isOfflineCacheMode = false,
}: {
	message: AgentConversationChatMessage;
	matchesSearch?: boolean;
} & DeferredBodyInteractionProps): ReactElement {
	const deferredBody = message.meta?.deferredBody;
	const isLoadingBody = Boolean(loadingBodyMessageIds?.has(message.id));
	const bodyError = bodyErrorByMessageId?.get(message.id);
	const isFoldedSubstantive = message.meta?.assistantTier === "mid_turn_substantive_analysis";
	const normalizedContent = message.content.replace(/^\n+/, "");
	const [expandedClientOverflow, setExpandedClientOverflow] = useState(false);
	const normalizedByteLength = useMemo(() => measureUtf8ByteLength(normalizedContent), [normalizedContent]);
	const clientOverflowTriggered =
		!deferredBody && normalizedByteLength > LEVEL1_NARRATIVE_CLIENT_SAFETY_VALVE_BYTES && !expandedClientOverflow;
	const displayedContent = useMemo(
		() =>
			clientOverflowTriggered
				? sliceUtf8PreviewByBytes(normalizedContent, LEVEL1_NARRATIVE_CLIENT_PREVIEW_BYTES)
				: normalizedContent,
		[clientOverflowTriggered, normalizedContent],
	);

	return (
		<div
			data-activity-group-narrative=""
			data-assistant-tier={message.meta?.assistantTier ?? "mid_turn_narration"}
			className={cn(
				"rounded border border-border/70 bg-surface-2/50 px-2.5 py-2 text-xs text-text-primary",
				matchesSearch && "ring-1 ring-accent/40",
			)}
		>
			<div className="mb-1 flex items-center gap-1.5 text-[11px] text-text-tertiary">
				<span className="rounded bg-surface-3 px-1.5 py-0.5 font-medium text-text-secondary">
					{isFoldedSubstantive ? "折叠分析" : "过程过渡"}
				</span>
				{deferredBody ? (
					<span className="ml-auto text-[11px] text-text-tertiary">
						已截断预览（完整 {formatCompactByteLength(deferredBody.byteLength)}）
					</span>
				) : clientOverflowTriggered ? (
					<span className="ml-auto text-[11px] text-text-tertiary">
						已截断预览（完整 {formatCompactByteLength(normalizedByteLength)}）
					</span>
				) : null}
			</div>
			{displayedContent ? (
				<div className="text-xs text-text-primary">
					<AgentConversationMarkdownContent content={displayedContent} />
				</div>
			) : null}
			{clientOverflowTriggered ? (
				<div className="mt-1.5 flex items-center gap-2">
					<button
						type="button"
						onClick={() => setExpandedClientOverflow(true)}
						className="cursor-pointer rounded border border-border bg-surface-1 px-2 py-0.5 text-[11px] text-accent hover:bg-surface-2"
					>
						展开完整正文（{formatCompactByteLength(normalizedByteLength)}）
					</button>
				</div>
			) : null}
			{deferredBody ? (
				<div className="mt-1.5 flex items-center gap-2">
					{isLoadingBody ? (
						<span className="inline-flex items-center gap-1 text-[11px] text-text-tertiary">
							<Spinner size={11} />
							正在加载完整正文…
						</span>
					) : isOfflineCacheMode ? (
						<span className="text-[11px] text-text-tertiary">离线缓存未包含超长溢出的完整正文</span>
					) : (
						<button
							type="button"
							onClick={() => {
								setExpandedClientOverflow(true);
								onLoadDeferredBodies?.([deferredBody.locator]);
							}}
							className="cursor-pointer rounded border border-border bg-surface-1 px-2 py-0.5 text-[11px] text-accent hover:bg-surface-2"
						>
							展开完整正文（{formatCompactByteLength(deferredBody.byteLength)}）
						</button>
					)}
					{bodyError ? <span className="text-[11px] text-status-red">{bodyError}</span> : null}
				</div>
			) : null}
		</div>
	);
}

/**
 * `React.memo` 的命中依据：`use-agent-conversation-chat-session.ts` 的 `upsertMessage` 只替换被更新
 * 的那一条消息、其余元素引用原样保留，所以 agent 流式输出时这里只会重渲最后一条。
 * 没有这层 memo，每个 chunk 都要把整条会话（含全部代码块高亮）重跑一遍。
 */
export const AgentConversationChatMessageItem = React.memo(function AgentConversationChatMessageItem({
	message,
	taskId,
	userDecisionDisabledReason,
	onResolveUserDecision,
	resolveConversationAnchor,
	onConversationAnchorClick,
	onLoadDeferredBodies,
	loadingBodyMessageIds,
	bodyErrorByMessageId,
	isOfflineCacheMode,
}: {
	message: AgentConversationChatMessage;
	taskId?: string | null;
	userDecisionDisabledReason?: string;
	onResolveUserDecision?: (
		taskId: string,
		decisionId: string,
		optionId: string | null,
		answers?: Record<string, string[]>,
	) => Promise<{ ok: boolean; message?: string }>;
	// Session Map 聊天内锚（蓝图 §C.2）：按 id 查服务端 map 集合的解析器与点击回调。
	// 缺省（无集合上下文）时 marker 段不渲染 chip——整条 marker 按不可见处理。
	resolveConversationAnchor?: ResolveConversationAnchor | null;
	onConversationAnchorClick?: (anchorId: string) => void;
} & DeferredBodyInteractionProps): ReactElement {
	// 「等你拍板」的消息优先于 role 分派：它虽然以 status 消息承载，但要渲染成可操作卡片。
	const userDecision = message.meta?.userDecision;
	if (userDecision && taskId && onResolveUserDecision) {
		return (
			<TaskAgentUserDecisionBlock
				key={JSON.stringify([taskId, message.projection?.generation, userDecision.decisionId])}
				taskId={taskId}
				decision={userDecision}
				promptMarkdown={message.content}
				disabledReason={userDecisionDisabledReason}
				onResolveDecision={onResolveUserDecision}
			/>
		);
	}
	if (userDecision) {
		return (
			<div className="rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-text-primary">
				<div className="mb-1 text-xs font-medium text-text-secondary">
					用户决策 · {userDecision.resolvedOutcome ? `已处理（${userDecision.resolvedOutcome}）` : "待处理"}
				</div>
				{message.content ? <AgentConversationMarkdownContent content={message.content} /> : null}
			</div>
		);
	}
	const structuredDecisionDisplay = message.meta?.structuredDecisionDisplay;
	if (structuredDecisionDisplay) {
		return <StructuredDecisionDisplayBlock decision={structuredDecisionDisplay} />;
	}
	const planLifecycle = message.meta?.planLifecycle;
	if (planLifecycle) {
		return <PlanLifecycleBlock plan={planLifecycle} fallbackContent={message.content} />;
	}
	const toolRejection = message.meta?.toolRejection;
	if (toolRejection) {
		return <ToolRejectionBlock rejection={toolRejection} />;
	}
	if (message.role === "tool") {
		return (
			<ToolMessageBlock
				message={message}
				onLoadDeferredBodies={onLoadDeferredBodies}
				loadingBodyMessageIds={loadingBodyMessageIds}
				bodyErrorByMessageId={bodyErrorByMessageId}
				isOfflineCacheMode={isOfflineCacheMode}
			/>
		);
	}
	if (message.role === "reasoning") {
		return (
			<ReasoningMessageBlock
				message={message}
				onLoadDeferredBodies={onLoadDeferredBodies}
				loadingBodyMessageIds={loadingBodyMessageIds}
				bodyErrorByMessageId={bodyErrorByMessageId}
				isOfflineCacheMode={isOfflineCacheMode}
			/>
		);
	}
	if (message.role === "user") {
		const hasText = message.content.trim().length > 0;
		const hasImages = Boolean(message.images && message.images.length > 0);
		const source = message.meta?.source?.trim();
		const origin = message.meta?.provenance;
		const delivery = origin && describeDelivery(origin);
		const location = [origin?.source?.instanceId, origin?.source?.workspaceId, origin?.source?.sessionId]
			.filter(Boolean)
			.join(" / ");
		const author = inputAuthor(message);
		const isProgrammaticInjection = author === "programmatic";
		return (
			<div
				className={cn(
					"ml-auto max-w-[85%] rounded-md px-3 py-2 text-sm text-text-primary",
					author !== "human" && (origin || isProgrammaticInjection || author === "agent")
						? "border border-border bg-surface-2/80"
						: "border border-accent/20 bg-accent/10",
				)}
			>
				{source ||
				origin ||
				isProgrammaticInjection ||
				author === "agent" ||
				(isOfflineCacheMode && author === "unknown") ? (
					<div className="mb-1 flex items-center justify-end gap-1.5 text-xs font-medium text-text-tertiary">
						{origin ? (
							<details className="min-w-0 break-words" data-message-author={author}>
								<summary className="cursor-pointer">{describeInputOrigin(message)}</summary>
								<div className="mt-1 space-y-1 text-xs font-normal">
									<div>发起方 · {authorLabels[origin.initiator]}</div>
									{delivery && <div>{delivery}</div>}
									{origin.retryOf && <div className="break-all font-mono">重试自 · {origin.retryOf}</div>}
									{location && <div>{location}</div>}
									{origin.segments?.map((part) => (
										<div key={part.start}>
											{part.start}–{part.end} · {authorLabels[part.author]}
										</div>
									))}
									{origin.deliveryIds?.map((id) => (
										<div key={id} className="break-all font-mono">
											投递 ID · {id}
										</div>
									))}
								</div>
							</details>
						) : isProgrammaticInjection ? (
							<span
								data-programmatic-injection-badge=""
								className="inline-flex items-center gap-1 rounded bg-surface-3 px-1.5 py-0.5 text-[11px] font-normal text-text-secondary"
							>
								<Bot size={11} className="shrink-0" />
								程序化自提示
							</span>
						) : author !== "human" ? (
							<span>{authorLabels[author]}</span>
						) : null}
						{source ? <span>{source}</span> : null}
					</div>
				) : null}
				{hasText ? <div className="whitespace-pre-wrap break-words">{message.content}</div> : null}
				{hasImages ? (
					<TaskImageStrip images={message.images ?? []} className={hasText ? "mt-2" : undefined} />
				) : null}
			</div>
		);
	}
	if (message.role === "assistant") {
		const normalizedAssistantContent = message.content.replace(/^\n+/, "");
		// Session Map 锚 marker（蓝图 §C.1/§C.2）：摘除 HTML 注释 marker 后分段渲染——
		// text 段照常 markdown，marker 段原位渲 chip（id 在 map 集合不可解析则不渲）。
		// 无 marker 时与接入前完全同构的单块渲染（绝大多数消息走这条快路径）。
		const anchorExtraction = extractConversationAnchorMarkers(normalizedAssistantContent);
		const hasAnchorMarkerSegment = anchorExtraction.segments.some((segment) => segment.kind === "marker");
		if (!hasAnchorMarkerSegment) {
			return (
				<div className="min-w-0 w-full px-1.5 text-sm text-text-primary">
					<AgentConversationMarkdownContent content={normalizedAssistantContent} />
				</div>
			);
		}
		return (
			<div className="min-w-0 w-full px-1.5 text-sm text-text-primary">
				{anchorExtraction.segments.map((segment, index) =>
					segment.kind === "text" ? (
						<AgentConversationMarkdownContent key={index} content={segment.text} />
					) : resolveConversationAnchor ? (
						<ConversationAnchorChip
							key={index}
							anchorId={segment.anchorId}
							resolve={resolveConversationAnchor}
							onClick={onConversationAnchorClick}
						/>
					) : null,
				)}
			</div>
		);
	}
	if (message.role === "status" && message.meta?.messageKind === "plan") {
		return (
			<div className="rounded-md border border-border bg-surface-1 px-3 py-2 text-sm text-text-primary">
				<div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-text-secondary">
					<ListChecks size={14} className="text-accent" />
					<span>Plan</span>
				</div>
				<AgentConversationMarkdownContent content={message.content} />
			</div>
		);
	}
	if (message.role === "status" && message.meta?.messageKind === "error") {
		return (
			<div className="rounded-md border border-status-red/30 bg-status-red/10 px-3 py-2 text-sm text-status-red">
				<div className="mb-1 flex items-center gap-1.5 text-xs font-medium">
					<AlertCircle size={14} />
					<span>错误</span>
				</div>
				<div className="whitespace-pre-wrap break-words">{message.content}</div>
			</div>
		);
	}
	const label = message.role === "status" ? "Status" : "System";
	return (
		<div className="max-w-[85%] rounded-md border border-border bg-surface-3/70 px-3 py-2 text-sm whitespace-pre-wrap break-all text-text-secondary">
			<div className="mb-1 text-xs uppercase tracking-wide text-text-tertiary">{label}</div>
			{message.content}
		</div>
	);
});
