import { ChevronDown, ChevronRight, FileText, GitBranch } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { AgentWorkProgress } from "@/components/agent-work-progress";
import { AgentConversationMarkdownContent } from "@/components/detail-panels/agent-conversation-markdown-content";
import { AgentBrandIcon, resolveAgentDisplayName } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";

export interface TaskSessionContextOverviewMetadata {
	title?: string | null;
	taskSubtitle?: string | null;
	taskDescription?: string | null;
	initialPrompt?: string | null;
	sessionDisplayName?: string | null;
	isSideSession?: boolean;
	agentId?: string | null;
}

const DESCRIPTION_FALLBACK_VISUAL_UNITS_THRESHOLD = 100;

function estimateVisualCharacterUnits(text: string): number {
	let units = 0;
	for (const char of text) {
		units += char.charCodeAt(0) > 0x7f ? 2 : 1;
	}
	return units;
}

function extractPromptPreviewLines(prompt: string, maxLines = 3): { text: string; truncated: boolean } {
	const normalized = prompt.replace(/\r\n/g, "\n").trim();
	if (!normalized) {
		return { text: "", truncated: false };
	}
	const nonEmptyLines = normalized
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const previewLines = nonEmptyLines.slice(0, maxLines);
	const joined = previewLines.join("\n");
	const truncated = nonEmptyLines.length > maxLines || joined.length > 260;
	return {
		text: joined.length > 260 ? `${joined.slice(0, 260).trimEnd()}…` : joined,
		truncated,
	};
}

export function TaskSessionContextAnchorHeader({
	taskOverview,
	summary,
	collapsed,
	onToggleCollapsed,
	isCompact = false,
}: {
	taskOverview?: TaskSessionContextOverviewMetadata | null;
	summary?: RuntimeTaskSessionSummary | null;
	collapsed: boolean;
	onToggleCollapsed: () => void;
	isCompact?: boolean;
}) {
	const [isDescriptionExpanded, setIsDescriptionExpanded] = useState(false);
	const [descriptionDomOverflow, setDescriptionDomOverflow] = useState<"unknown" | "clamped" | "fits">("unknown");
	const [isInitialPromptExpanded, setIsInitialPromptExpanded] = useState(false);
	const descriptionParagraphRef = useRef<HTMLParagraphElement | null>(null);

	const title = taskOverview?.title?.trim() || "当前任务";
	const subtitle = taskOverview?.taskSubtitle?.trim();
	const taskDescription =
		taskOverview?.taskDescription?.trim() === subtitle ? "" : taskOverview?.taskDescription?.trim() || "";
	const initialPrompt = taskOverview?.initialPrompt?.trim() || "";
	const isSideSession = Boolean(taskOverview?.isSideSession);
	const sessionDisplayName = taskOverview?.sessionDisplayName?.trim() || null;

	const promptPreview = useMemo(() => extractPromptPreviewLines(initialPrompt, 3), [initialPrompt]);

	useLayoutEffect(() => {
		if (collapsed || !taskDescription || isDescriptionExpanded) {
			return;
		}
		const element = descriptionParagraphRef.current;
		if (!element) {
			return;
		}
		const measureOverflow = () => {
			if (element.clientHeight > 0) {
				setDescriptionDomOverflow(element.scrollHeight > element.clientHeight + 1 ? "clamped" : "fits");
			} else {
				setDescriptionDomOverflow("unknown");
			}
		};
		measureOverflow();
		if (typeof ResizeObserver === "undefined") {
			return;
		}
		const observer = new ResizeObserver(measureOverflow);
		observer.observe(element);
		return () => observer.disconnect();
	}, [collapsed, isDescriptionExpanded, taskDescription]);

	const showDescriptionExpandToggle =
		isDescriptionExpanded ||
		descriptionDomOverflow === "clamped" ||
		(descriptionDomOverflow === "unknown" &&
			(estimateVisualCharacterUnits(taskDescription) >= DESCRIPTION_FALLBACK_VISUAL_UNITS_THRESHOLD ||
				taskDescription.split("\n").length > 3));

	const hasAnyBodyContent = Boolean((subtitle && subtitle !== title) || taskDescription || initialPrompt || summary);
	if (!taskOverview && !summary) {
		return null;
	}

	return (
		<div
			data-task-session-context-anchor-header=""
			data-anchor-collapsed={collapsed ? "true" : "false"}
			className={cn(
				"flex max-h-[42%] shrink-0 flex-col border-b border-border bg-surface-1/85 text-text-primary",
				isCompact ? "px-2.5 py-1.5" : "px-3 py-2",
			)}
		>
			<div className="flex min-w-0 items-center gap-1.5">
				<button
					type="button"
					data-task-context-anchor-toggle=""
					aria-expanded={!collapsed}
					onClick={onToggleCollapsed}
					className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded text-left hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
					title={collapsed ? "展开任务锚点概况" : "收起任务锚点概况"}
				>
					<span className="shrink-0 text-text-tertiary">
						{collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
					</span>
					{taskOverview?.agentId ? (
						<AgentBrandIcon
							agentId={taskOverview.agentId}
							size={13}
							title={resolveAgentDisplayName(taskOverview.agentId)}
						/>
					) : null}
					<span className="min-w-0">
						<span className="block truncate text-xs font-semibold text-text-primary" title={title}>
							{title}
						</span>
						{collapsed && subtitle && subtitle !== title ? (
							<span className="block truncate text-xs text-text-secondary" title={subtitle}>
								{subtitle}
							</span>
						) : null}
					</span>
				</button>
				{isSideSession ? (
					<span
						data-task-context-side-session-badge=""
						className="inline-flex shrink-0 items-center gap-1 rounded border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent"
						title="任务锚点展示所属任务目标，下方时间线展示当前侧会话脉络"
					>
						<GitBranch size={10} aria-hidden />
						<span className="max-w-28 truncate">
							{sessionDisplayName ? `侧会话 · ${sessionDisplayName}` : "侧会话"}
						</span>
					</span>
				) : null}
			</div>

			{!collapsed && hasAnyBodyContent ? (
				<div
					data-task-context-anchor-body=""
					className={cn(
						"mt-1.5 min-h-0 flex-1 space-y-1.5 overflow-y-auto overscroll-contain pl-4 pr-1 text-xs",
						isCompact ? "max-h-24" : "max-h-48",
					)}
				>
					{subtitle && subtitle !== title ? (
						<p className="break-words text-xs text-text-secondary">{subtitle}</p>
					) : null}
					{taskDescription ? (
						<div data-task-context-description="" className="space-y-0.5">
							<p
								ref={descriptionParagraphRef}
								className={cn(
									"whitespace-pre-wrap break-words text-[11px] leading-relaxed text-text-secondary",
									!isDescriptionExpanded && "line-clamp-3",
								)}
							>
								{taskDescription}
							</p>
							{showDescriptionExpandToggle ? (
								<button
									type="button"
									data-task-context-description-toggle=""
									onClick={() => setIsDescriptionExpanded((current) => !current)}
									className="cursor-pointer text-[11px] font-medium text-accent hover:underline"
								>
									{isDescriptionExpanded ? "收起概况" : "展开全部概况"}
								</button>
							) : null}
						</div>
					) : null}

					{summary ? <AgentWorkProgress summary={summary} isProgressHistoryVisible /> : null}

					{initialPrompt ? (
						<div data-task-context-initial-prompt="" className="space-y-1">
							{!taskDescription && !isInitialPromptExpanded && promptPreview.text ? (
								<p
									data-task-context-initial-prompt-preview=""
									className="line-clamp-3 whitespace-pre-wrap break-words rounded border border-border/70 bg-surface-0/70 px-2 py-1 text-[11px] leading-relaxed text-text-secondary"
								>
									{promptPreview.text}
								</p>
							) : null}
							<div className="flex items-center gap-1.5">
								<button
									type="button"
									data-task-context-initial-prompt-toggle=""
									aria-expanded={isInitialPromptExpanded}
									onClick={() => setIsInitialPromptExpanded((current) => !current)}
									className="inline-flex cursor-pointer items-center gap-1 rounded border border-border/80 bg-surface-2/70 px-2 py-0.5 text-[11px] text-text-secondary hover:bg-surface-2 hover:text-text-primary"
								>
									<FileText size={11} aria-hidden />
									<span>
										{isInitialPromptExpanded
											? "收起原始 Prompt"
											: taskDescription
												? "查看原始 Prompt"
												: promptPreview.truncated
													? "展开完整原始 Prompt"
													: "以 Markdown 查看原始 Prompt"}
									</span>
								</button>
							</div>
							{isInitialPromptExpanded ? (
								<div
									data-task-context-initial-prompt-body=""
									className="max-h-56 overflow-y-auto rounded-md border border-border bg-surface-0 px-2.5 py-2 text-xs text-text-primary"
								>
									<AgentConversationMarkdownContent content={initialPrompt} />
								</div>
							) : null}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}
