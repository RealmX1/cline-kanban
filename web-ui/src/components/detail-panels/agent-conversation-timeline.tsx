import {
	type ActivityGroupTimelineNode,
	type AgentConversationTimelineVisibility,
	type BuildAgentConversationTimelineNodesResult,
	buildAgentConversationTimelineNodes,
	type SecondaryTimelineItem,
} from "@runtime-agent-conversation-timeline-grouping";
import { ChevronDown, ChevronRight, Layers, XCircle } from "lucide-react";
import { type ReactElement, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ResolveConversationAnchor } from "@/components/conversation-anchor/conversation-anchor-chip";
import {
	isAgentChatReasoningMessageStillStreaming,
	isAgentChatToolMessageStillRunning,
} from "@/components/detail-panels/agent-chat-message-activity-state";
import {
	ActivityGroupNarrativeBlock,
	AgentConversationChatMessageItem,
	type DeferredBodyInteractionProps,
	formatCompactByteLength,
	ReasoningMessageBlock,
	SecondarySystemMessageBlock,
	ToolStepBlock,
} from "@/components/detail-panels/agent-conversation-chat-message-item";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { RuntimeTaskChatMessage, RuntimeTaskConversationHistoryBodyLocator } from "@/runtime/types";
import { useAnswerPlayback } from "@/voice/playback";

export interface AgentConversationTimelineProps extends DeferredBodyInteractionProps {
	messages: readonly RuntimeTaskChatMessage[];
	voiceSession?: string;
	autoReadBlocked?: boolean;
	answerStreaming?: boolean;
	manualSpeechOnly?: boolean;
	visibility?: AgentConversationTimelineVisibility;
	searchQuery?: string;
	keepSubstantiveMidTurnInLevel0?: boolean;
	precomputedTimeline?: BuildAgentConversationTimelineNodesResult;
	expandedGroupKeys?: ReadonlySet<string>;
	onExpandedGroupKeysChange?: (next: ReadonlySet<string>) => void;
	expandedItemIds?: ReadonlySet<string>;
	onExpandedItemIdsChange?: (next: ReadonlySet<string>) => void;
	reasoningLabel?: string;
	taskId?: string | null;
	userDecisionDisabledReason?: string;
	onResolveUserDecision?: (
		taskId: string,
		decisionId: string,
		optionId: string | null,
		answers?: Record<string, string[]>,
	) => Promise<{ ok: boolean; message?: string }>;
	resolveConversationAnchor?: ResolveConversationAnchor | null;
	onConversationAnchorClick?: (anchorId: string) => void;
	turnNumberByMessageId?: ReadonlyMap<string, number>;
	renderPrimaryMessageOverlay?: (message: RuntimeTaskChatMessage, turnNumber: number | undefined) => ReactNode;
	spotlightMessageId?: string | null;
	className?: string;
}

function collectGroupDeferredLocators(group: ActivityGroupTimelineNode): RuntimeTaskConversationHistoryBodyLocator[] {
	const locators: RuntimeTaskConversationHistoryBodyLocator[] = [];
	for (const item of group.items) {
		if (item.kind === "paired_tool") {
			for (const msg of [item.combinedMessage, item.callMessage, item.resultMessage]) {
				if (msg?.meta?.deferredBody) {
					locators.push(msg.meta.deferredBody.locator);
				}
			}
		} else if (item.message.meta?.deferredBody) {
			locators.push(item.message.meta.deferredBody.locator);
		}
	}
	return locators;
}

function doesGroupHaveActiveStreamingActivity(group: ActivityGroupTimelineNode): boolean {
	return group.items.some((item) => {
		if (item.kind === "secondary_message") {
			return isAgentChatReasoningMessageStillStreaming(item.message);
		}
		return [item.combinedMessage, item.callMessage, item.resultMessage].some(
			(msg) => msg !== null && isAgentChatToolMessageStillRunning(msg),
		);
	});
}

function getGroupTurnNumber(
	group: ActivityGroupTimelineNode,
	turnNumberByMessageId: ReadonlyMap<string, number> | undefined,
): number | undefined {
	if (!turnNumberByMessageId) return undefined;
	for (const id of group.memberMessageIds) {
		const turnNumber = turnNumberByMessageId.get(id);
		if (turnNumber !== undefined) return turnNumber;
	}
	return undefined;
}

export function AgentConversationTimeline({
	voiceSession,
	autoReadBlocked = false,
	answerStreaming = false,
	manualSpeechOnly = false,
	messages,
	visibility = "all_records",
	searchQuery = "",
	keepSubstantiveMidTurnInLevel0 = true,
	precomputedTimeline,
	expandedGroupKeys: controlledExpandedGroupKeys,
	onExpandedGroupKeysChange,
	expandedItemIds: controlledExpandedItemIds,
	onExpandedItemIdsChange,
	reasoningLabel = "Reasoning",
	taskId,
	userDecisionDisabledReason,
	onResolveUserDecision,
	resolveConversationAnchor,
	onConversationAnchorClick,
	turnNumberByMessageId,
	renderPrimaryMessageOverlay,
	onLoadDeferredBodies,
	loadingBodyMessageIds,
	bodyErrorByMessageId,
	isOfflineCacheMode = false,
	spotlightMessageId = null,
	className,
}: AgentConversationTimelineProps): ReactElement {
	const [uncontrolledExpandedGroupKeys, setUncontrolledExpandedGroupKeys] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [uncontrolledExpandedItemIds, setUncontrolledExpandedItemIds] = useState<ReadonlySet<string>>(() => new Set());
	const [manuallyCollapsedStreamingGroups, setManuallyCollapsedStreamingGroups] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [manuallyCollapsedSearchGroups, setManuallyCollapsedSearchGroups] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [manuallyCollapsedStreamingItems, setManuallyCollapsedStreamingItems] = useState<ReadonlySet<string>>(
		() => new Set(),
	);

	const expandedGroupKeys = controlledExpandedGroupKeys ?? uncontrolledExpandedGroupKeys;
	const expandedItemIds = controlledExpandedItemIds ?? uncontrolledExpandedItemIds;

	const updateExpandedGroupKeys = useCallback(
		(updater: (current: ReadonlySet<string>) => ReadonlySet<string>) => {
			if (onExpandedGroupKeysChange) {
				onExpandedGroupKeysChange(updater(expandedGroupKeys));
			} else {
				setUncontrolledExpandedGroupKeys(updater);
			}
		},
		[expandedGroupKeys, onExpandedGroupKeysChange],
	);

	const updateExpandedItemIds = useCallback(
		(updater: (current: ReadonlySet<string>) => ReadonlySet<string>) => {
			if (onExpandedItemIdsChange) {
				onExpandedItemIdsChange(updater(expandedItemIds));
			} else {
				setUncontrolledExpandedItemIds(updater);
			}
		},
		[expandedItemIds, onExpandedItemIdsChange],
	);

	const computedTimeline = useMemo(
		() =>
			precomputedTimeline
				? null
				: buildAgentConversationTimelineNodes({
						messages,
						visibility,
						searchQuery,
						keepSubstantiveMidTurnInLevel0,
					}),
		[keepSubstantiveMidTurnInLevel0, messages, precomputedTimeline, searchQuery, visibility],
	);
	const timeline = precomputedTimeline ?? computedTimeline!;
	const playback = useAnswerPlayback(
		voiceSession ?? taskId,
		messages,
		autoReadBlocked,
		answerStreaming,
		isOfflineCacheMode || manualSpeechOnly,
		!!searchQuery.trim(),
	);

	const normalizedSearch = searchQuery.trim();
	const previousNormalizedSearchRef = useRef(normalizedSearch);
	useEffect(() => {
		if (previousNormalizedSearchRef.current !== normalizedSearch) {
			previousNormalizedSearchRef.current = normalizedSearch;
			setManuallyCollapsedSearchGroups(new Set());
		}
	}, [normalizedSearch]);

	// Preserve expansion when older pages prepend secondary items into an already-expanded group
	const prevExpandedKeysRef = useRef(expandedGroupKeys);
	prevExpandedKeysRef.current = expandedGroupKeys;
	useEffect(() => {
		const currentExpanded = prevExpandedKeysRef.current;
		if (currentExpanded.size === 0) return;
		let migrated: Set<string> | null = null;
		for (const node of timeline.nodes) {
			if (node.kind !== "activity_group" || currentExpanded.has(node.key)) continue;
			const matchedOldKey = node.memberMessageIds
				.map((id) => `activity_group:${id}`)
				.find((candidate) => currentExpanded.has(candidate));
			if (matchedOldKey) {
				if (!migrated) migrated = new Set(currentExpanded);
				migrated.delete(matchedOldKey);
				migrated.add(node.key);
			}
		}
		if (migrated) {
			const nextSet = migrated;
			updateExpandedGroupKeys(() => nextSet);
		}
	}, [timeline.nodes, updateExpandedGroupKeys]);

	const toggleGroup = useCallback(
		(
			group: ActivityGroupTimelineNode,
			isCurrentlyExpanded: boolean,
			hasStreamingActivity: boolean,
			hasSearchMatch: boolean,
		) => {
			if (hasStreamingActivity) {
				setManuallyCollapsedStreamingGroups((prev) => {
					const next = new Set(prev);
					if (isCurrentlyExpanded) {
						next.add(group.key);
					} else {
						next.delete(group.key);
					}
					return next;
				});
			}
			if (hasSearchMatch) {
				setManuallyCollapsedSearchGroups((prev) => {
					const next = new Set(prev);
					if (isCurrentlyExpanded) {
						next.add(group.key);
					} else {
						next.delete(group.key);
					}
					return next;
				});
			}
			updateExpandedGroupKeys((current) => {
				const next = new Set(current);
				if (isCurrentlyExpanded) {
					next.delete(group.key);
				} else {
					next.add(group.key);
				}
				return next;
			});
		},
		[updateExpandedGroupKeys],
	);

	const toggleItem = useCallback(
		(itemId: string, isStreamingReasoning = false, isCurrentlyExpanded = false) => {
			if (isStreamingReasoning) {
				setManuallyCollapsedStreamingItems((prev) => {
					const next = new Set(prev);
					if (isCurrentlyExpanded) {
						next.add(itemId);
					} else {
						next.delete(itemId);
					}
					return next;
				});
				if (isCurrentlyExpanded) {
					updateExpandedItemIds((current) => {
						if (!current.has(itemId)) return current;
						const next = new Set(current);
						next.delete(itemId);
						return next;
					});
				}
				return;
			}
			updateExpandedItemIds((current) => {
				const next = new Set(current);
				if (next.has(itemId)) {
					next.delete(itemId);
				} else {
					next.add(itemId);
				}
				return next;
			});
		},
		[updateExpandedItemIds],
	);

	const toggleAllItemsInGroup = useCallback(
		(group: ActivityGroupTimelineNode) => {
			const allIds = group.items.map((item) => item.id);
			const allExpanded = allIds.every((id) => expandedItemIds.has(id));
			updateExpandedItemIds((current) => {
				const next = new Set(current);
				if (allExpanded) {
					for (const id of allIds) next.delete(id);
				} else {
					for (const id of allIds) next.add(id);
				}
				return next;
			});
			if (!allExpanded && onLoadDeferredBodies && !isOfflineCacheMode) {
				const deferredLocators = collectGroupDeferredLocators(group);
				if (deferredLocators.length > 0) {
					onLoadDeferredBodies(deferredLocators);
				}
			}
		},
		[expandedItemIds, isOfflineCacheMode, onLoadDeferredBodies, updateExpandedItemIds],
	);

	const renderSecondaryItem = (item: SecondaryTimelineItem): ReactElement => {
		const isStreamingReasoning =
			item.kind === "secondary_message" && isAgentChatReasoningMessageStillStreaming(item.message);
		const secondaryMessageId =
			item.kind === "secondary_message"
				? item.message.id
				: (item.combinedMessage?.id ?? item.callMessage?.id ?? item.resultMessage?.id ?? item.id);
		const isSpotlightedSecondary = Boolean(
			spotlightMessageId &&
				(item.kind === "secondary_message"
					? item.message.id === spotlightMessageId
					: item.combinedMessage?.id === spotlightMessageId ||
						item.callMessage?.id === spotlightMessageId ||
						item.resultMessage?.id === spotlightMessageId),
		);
		const isItemExpanded =
			isSpotlightedSecondary ||
			expandedItemIds.has(item.id) ||
			(isStreamingReasoning && !manuallyCollapsedStreamingItems.has(item.id));

		let element: ReactElement;
		if (item.kind === "paired_tool") {
			element = (
				<ToolStepBlock
					item={item}
					expanded={isItemExpanded}
					onToggleExpanded={() => toggleItem(item.id)}
					onLoadDeferredBodies={onLoadDeferredBodies}
					loadingBodyMessageIds={loadingBodyMessageIds}
					bodyErrorByMessageId={bodyErrorByMessageId}
					isOfflineCacheMode={isOfflineCacheMode}
				/>
			);
		} else if (item.message.role === "assistant") {
			element = (
				<ActivityGroupNarrativeBlock
					message={item.message}
					matchesSearch={item.matchesSearch}
					onLoadDeferredBodies={onLoadDeferredBodies}
					loadingBodyMessageIds={loadingBodyMessageIds}
					bodyErrorByMessageId={bodyErrorByMessageId}
					isOfflineCacheMode={isOfflineCacheMode}
				/>
			);
		} else if (item.message.role === "reasoning") {
			element = (
				<ReasoningMessageBlock
					message={item.message}
					label={reasoningLabel}
					expanded={isItemExpanded}
					onToggleExpanded={() => toggleItem(item.id, isStreamingReasoning, isItemExpanded)}
					matchesSearch={item.matchesSearch}
					onLoadDeferredBodies={onLoadDeferredBodies}
					loadingBodyMessageIds={loadingBodyMessageIds}
					bodyErrorByMessageId={bodyErrorByMessageId}
					isOfflineCacheMode={isOfflineCacheMode}
				/>
			);
		} else {
			element = (
				<SecondarySystemMessageBlock
					message={item.message}
					expanded={isItemExpanded}
					onToggleExpanded={() => toggleItem(item.id)}
					matchesSearch={item.matchesSearch}
					onLoadDeferredBodies={onLoadDeferredBodies}
					loadingBodyMessageIds={loadingBodyMessageIds}
					bodyErrorByMessageId={bodyErrorByMessageId}
					isOfflineCacheMode={isOfflineCacheMode}
				/>
			);
		}

		return (
			<div
				key={item.id}
				data-history-message-id={secondaryMessageId}
				data-spotlight-message={isSpotlightedSecondary ? "true" : undefined}
				className={cn(isSpotlightedSecondary && "rounded-md bg-accent/5 ring-2 ring-accent/70")}
			>
				{element}
			</div>
		);
	};

	return (
		<div className={cn("space-y-3", className)} data-agent-conversation-timeline="">
			{timeline.nodes.map((node) => {
				if (node.kind === "primary_message") {
					const turnNumber = turnNumberByMessageId?.get(node.message.id);
					const isSpotlighted = Boolean(spotlightMessageId && node.message.id === spotlightMessageId);
					return (
						<div
							key={node.key}
							data-history-message-role={node.message.role}
							data-history-message-id={node.message.id}
							data-turn-anchor={turnNumber !== undefined ? `T${turnNumber}` : undefined}
							data-search-match={node.matchesSearch ? "true" : undefined}
							data-spotlight-message={isSpotlighted ? "true" : undefined}
							className={cn(
								"group relative min-w-0",
								isSpotlighted
									? "rounded-md bg-accent/5 ring-2 ring-accent/70"
									: node.matchesSearch && "rounded-md ring-1 ring-accent/40",
							)}
						>
							<AgentConversationChatMessageItem
								message={node.message}
								taskId={taskId}
								userDecisionDisabledReason={userDecisionDisabledReason}
								onResolveUserDecision={onResolveUserDecision}
								resolveConversationAnchor={resolveConversationAnchor}
								onConversationAnchorClick={onConversationAnchorClick}
								onLoadDeferredBodies={onLoadDeferredBodies}
								loadingBodyMessageIds={loadingBodyMessageIds}
								bodyErrorByMessageId={bodyErrorByMessageId}
								isOfflineCacheMode={isOfflineCacheMode}
							/>
							{playback(node.message)}
							{renderPrimaryMessageOverlay?.(node.message, turnNumber) ?? null}
						</div>
					);
				}

				const hasActiveStreamingActivity = doesGroupHaveActiveStreamingActivity(node);
				const hasSearchMatch = Boolean(normalizedSearch) && node.counts.searchMatchCount > 0;
				const hasSpotlightMatch = Boolean(spotlightMessageId && node.memberMessageIds.includes(spotlightMessageId));
				const autoOpenForStreaming = hasActiveStreamingActivity && !manuallyCollapsedStreamingGroups.has(node.key);
				const autoOpenForSearch = hasSearchMatch && !manuallyCollapsedSearchGroups.has(node.key);
				const isGroupExpanded =
					expandedGroupKeys.has(node.key) || autoOpenForStreaming || autoOpenForSearch || hasSpotlightMatch;
				const allGroupItemsExpanded =
					node.items.length > 0 && node.items.every((item) => expandedItemIds.has(item.id));
				const groupTurnNumber = getGroupTurnNumber(node, turnNumberByMessageId);

				return (
					<div
						key={node.key}
						data-activity-group-key={node.key}
						data-activity-group-step-count={node.counts.totalStepCount}
						data-turn-anchor={groupTurnNumber !== undefined ? `T${groupTurnNumber}` : undefined}
						className="min-w-0 rounded-md border border-border/80 bg-surface-1/60"
					>
						<div className="flex items-center gap-1 pr-1.5">
							<button
								type="button"
								aria-expanded={isGroupExpanded}
								onClick={() => toggleGroup(node, isGroupExpanded, hasActiveStreamingActivity, hasSearchMatch)}
								className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-text-secondary hover:bg-surface-2/60 hover:text-text-primary max-md:min-h-11"
							>
								{node.counts.runningCount > 0 || hasActiveStreamingActivity ? (
									<Spinner size={13} className="shrink-0" />
								) : (
									<Layers size={13} className="shrink-0 text-text-tertiary" />
								)}
								<span className="min-w-0 truncate font-medium">{node.summaryText}</span>
								{node.counts.errorCount > 0 ? (
									<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-status-red/10 px-1.5 py-0.5 text-[11px] font-medium text-status-red">
										<XCircle size={11} />
										{node.counts.errorCount} 失败
									</span>
								) : null}
								{node.counts.searchMatchCount > 0 ? (
									<span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent">
										命中 {node.counts.searchMatchCount}
									</span>
								) : null}
								{node.counts.deferredCount > 0 ? (
									<span className="ml-auto shrink-0 text-[11px] text-text-tertiary">
										按需 {formatCompactByteLength(node.counts.estimatedDeferredBytes)}
									</span>
								) : null}
								<span
									className={cn("shrink-0 text-text-tertiary", node.counts.deferredCount === 0 && "ml-auto")}
								>
									{isGroupExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
								</span>
							</button>
							{isGroupExpanded && node.items.length > 1 ? (
								<button
									type="button"
									onClick={() => toggleAllItemsInGroup(node)}
									className="shrink-0 rounded px-2 py-1 text-[11px] text-text-tertiary hover:bg-surface-2 hover:text-text-primary max-md:min-h-11"
								>
									{allGroupItemsExpanded ? "收起本组" : "展开本组"}
								</button>
							) : null}
						</div>
						{isGroupExpanded ? (
							<div className="border-t border-border/60 px-2 py-1.5">
								<div className="space-y-0.5 border-l-2 border-border/70 pl-2">
									{node.items.map((item) => renderSecondaryItem(item))}
								</div>
							</div>
						) : null}
					</div>
				);
			})}
		</div>
	);
}
