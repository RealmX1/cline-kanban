import { Download, RotateCcw, X } from "lucide-react";
import { useCallback, useLayoutEffect, useRef } from "react";
import { formatCompactByteLength } from "@/components/detail-panels/agent-conversation-chat-message-item";
import { AgentConversationTimeline } from "@/components/detail-panels/agent-conversation-timeline";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useTaskConversationHistory } from "@/hooks/use-task-conversation-history";
import type { RuntimeTaskConversationHistoryBodyLocator } from "@/runtime/types";

export function ReadOnlyTaskConversationHistoryPanel({
	workspaceId,
	workspaceTaskId,
	taskConversationSessionId,
	taskIncarnationCreatedAtEpochMs,
	onRestoreTask,
}: {
	workspaceId: string | null;
	workspaceTaskId: string;
	taskConversationSessionId: string;
	taskIncarnationCreatedAtEpochMs?: number | null;
	onRestoreTask?: () => void;
}) {
	const history = useTaskConversationHistory({
		workspaceId,
		workspaceTaskId,
		taskConversationSessionId,
		taskIncarnationCreatedAtEpochMs,
		detailLevel: "skeleton",
		primaryMessageLimit: 20,
	});
	const handleLoadDeferredBodies = useCallback(
		(locators: readonly RuntimeTaskConversationHistoryBodyLocator[]) => {
			void history.loadMessageBodies(locators);
		},
		[history.loadMessageBodies],
	);
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);
	const olderPageScrollHeightRef = useRef<number | null>(null);
	const initiallyScrolledIdentityRef = useRef<string | null>(null);

	useLayoutEffect(() => {
		if (history.error || !history.page) olderPageScrollHeightRef.current = null;
	}, [history.error, history.page]);

	useLayoutEffect(() => {
		const container = scrollContainerRef.current;
		if (!container || !history.page) return;
		if (olderPageScrollHeightRef.current !== null && !history.isLoading && !history.isRefreshing) {
			container.scrollTop += container.scrollHeight - olderPageScrollHeightRef.current;
			olderPageScrollHeightRef.current = null;
		} else if (
			initiallyScrolledIdentityRef.current !== history.identity &&
			!history.isLoading &&
			!history.isRefreshing
		) {
			container.scrollTop = container.scrollHeight;
			initiallyScrolledIdentityRef.current = history.identity;
		}
	}, [history.identity, history.isLoading, history.isRefreshing, history.page]);

	const isOfflineCacheMode = history.cacheFallbackMode === "offline_cache";
	const isDownloadingOfflineCache =
		history.offlineDownloadState.status === "fetching_skeleton" ||
		history.offlineDownloadState.status === "fetching_bodies";
	const canDownloadOfflineCache =
		!isOfflineCacheMode &&
		!isDownloadingOfflineCache &&
		Boolean(history.page && history.page.availability !== "unavailable") &&
		!history.deferredSummary.isFullyCached;

	return (
		<section
			aria-label="会话历史"
			data-read-only-task-conversation-history=""
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0"
		>
			<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs text-text-secondary">
				<span className="font-medium text-text-primary">会话历史</span>
				<span>Done · 只读</span>
				{history.isRefreshing && !history.isLoading ? (
					<span className="inline-flex items-center gap-1">
						<Spinner size={11} />
						后台同步中…
					</span>
				) : history.deferredSummary.isFullyCached ? (
					<span>已完整离线缓存</span>
				) : null}
				<div className="ml-auto flex flex-wrap items-center gap-1.5">
					{canDownloadOfflineCache ? (
						<Button
							size="sm"
							variant="ghost"
							icon={<Download size={13} />}
							onClick={() => {
								void history.downloadFullOfflineCache();
							}}
						>
							{history.deferredSummary.estimatedRemainingBytes > 0
								? `下载离线缓存（约 ${formatCompactByteLength(history.deferredSummary.estimatedRemainingBytes)}）`
								: "下载离线缓存"}
						</Button>
					) : null}
					{isDownloadingOfflineCache ? (
						<span className="inline-flex items-center gap-1 rounded border border-border bg-surface-1 px-2 py-0.5">
							<Spinner size={11} />
							<span>
								{history.offlineDownloadState.status === "fetching_skeleton"
									? "补齐历史页…"
									: `${history.offlineDownloadState.completedBodies}/${history.offlineDownloadState.totalBodies}`}
							</span>
							<button
								type="button"
								aria-label="取消离线下载"
								onClick={history.cancelOfflineDownload}
								className="rounded p-0.5 hover:bg-surface-2"
							>
								<X size={12} />
							</button>
						</span>
					) : null}
					<Button
						size="sm"
						variant="ghost"
						icon={<RotateCcw size={13} />}
						disabled={history.isLoading || history.isRefreshing}
						onClick={() => {
							initiallyScrolledIdentityRef.current = null;
							void history.refresh();
						}}
					>
						刷新历史
					</Button>
					{onRestoreTask ? (
						<Button size="sm" variant="ghost" onClick={onRestoreTask}>
							恢复任务
						</Button>
					) : null}
				</div>
			</div>
			<div ref={scrollContainerRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
				<p className="text-xs text-text-secondary">任务已完成。恢复任务后可继续对话。</p>
				{history.page?.nextCursor && !isOfflineCacheMode ? (
					<Button
						size="sm"
						variant="ghost"
						disabled={history.isLoading || history.isRefreshing}
						onClick={() => {
							olderPageScrollHeightRef.current = scrollContainerRef.current?.scrollHeight ?? null;
							void history.loadOlder();
						}}
					>
						加载更早记录
					</Button>
				) : null}
				{history.isLoading ? (
					<p role="status" className="text-sm text-text-secondary">
						正在读取会话历史…
					</p>
				) : null}
				{history.error || history.page?.notice ? (
					<p role="status" className="whitespace-pre-wrap text-sm text-text-secondary">
						{history.error ?? history.page?.notice}
					</p>
				) : null}
				{history.page?.availability === "available" &&
				history.page.messages.length === 0 &&
				!history.page.nextCursor ? (
					<p className="text-sm text-text-secondary">这条会话尚无聊天记录。</p>
				) : null}
				{history.page && history.page.messages.length > 0 ? (
					<AgentConversationTimeline
						voiceSession={taskConversationSessionId}
						manualSpeechOnly
						messages={history.page.messages}
						reasoningLabel="可读推理"
						onLoadDeferredBodies={handleLoadDeferredBodies}
						loadingBodyMessageIds={history.loadingBodyMessageIds}
						bodyErrorByMessageId={history.bodyErrorByMessageId}
						isOfflineCacheMode={isOfflineCacheMode}
					/>
				) : null}
			</div>
		</section>
	);
}
