import { isTaskCardMovedOutToPeerInstance } from "@runtime-contract";
import { resolveMainTaskConversationSessionSummary } from "@runtime-session-activity";
import { ChevronDown, ChevronRight, Clock, FileText } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { deriveCardSessionActivity } from "@/components/board-card-session-activity";
import { TaskConversationTranscriptDocumentReaderPanel } from "@/components/detail-panels/task-conversation-transcript-document-reader-panel";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { fetchLastReadPeerKanbanInstanceWorkspaceBoard } from "@/runtime/peer-kanban-instance-last-read-board-query";
import { listCachedTaskConversationHistoryForWorkspace } from "@/runtime/task-conversation-history-query";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeCachedTaskConversationHistorySummary,
	RuntimeWorkspaceStateResponse,
} from "@/runtime/types";

// 所属实例离线时，只读展示本机上次读到的看板与本机缓存的会话文档。刻意不复用可交互的看板组件：
// 这里的每一项都是旧数据，不能出现任何会发往所属实例的操作入口。会话状态停在读取那一刻。

const COLUMN_LABELS: Record<RuntimeBoardColumnId, string> = {
	backlog: "Backlog",
	in_progress: "In Progress",
	review: "Review",
	validation: "Validation",
	trash: "已结案",
};

type LastReadBoard = Awaited<ReturnType<typeof fetchLastReadPeerKanbanInstanceWorkspaceBoard>>;
type LoadState =
	| {
			status: "loading";
	  }
	| {
			status: "loaded";
			lastReadBoard: LastReadBoard;
			cachedSessions: RuntimeCachedTaskConversationHistorySummary[];
			boardErrorMessage?: string | null;
	  }
	| {
			status: "failed";
			message: string;
	  };

interface SelectedOfflineDocumentTarget {
	workspaceTaskId: string;
	taskConversationSessionId: string;
	taskIncarnationCreatedAtEpochMs: number | null;
	title: string;
}

function describeCardTitle(card: RuntimeBoardCard): string {
	const title = card.title?.trim();
	if (title) return title;
	const firstPromptLine = card.prompt
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	return firstPromptLine ?? card.id;
}

function describeCacheCompletenessLabel(summary: RuntimeCachedTaskConversationHistorySummary): string {
	switch (summary.completeness) {
		case "full_downloaded":
			return "已完整离线缓存";
		case "partial_bodies":
			return "已缓存会话（部分正文）";
		default:
			return "已缓存会话（骨架）";
	}
}

function pickPreferredCachedSessionForCard(
	card: RuntimeBoardCard,
	sessions: RuntimeWorkspaceStateResponse["sessions"],
	cachedForTask: readonly RuntimeCachedTaskConversationHistorySummary[],
): RuntimeCachedTaskConversationHistorySummary | null {
	if (cachedForTask.length === 0) return null;
	const compatibleForIncarnation = cachedForTask.filter(
		(entry) =>
			entry.taskIncarnationCreatedAtEpochMs == null || entry.taskIncarnationCreatedAtEpochMs === card.createdAt,
	);
	if (compatibleForIncarnation.length === 0) return null;
	const mainSessionId = resolveMainTaskConversationSessionSummary(card, sessions)?.taskId ?? card.id;
	return (
		compatibleForIncarnation.find((entry) => entry.taskConversationSessionId === mainSessionId) ??
		compatibleForIncarnation.find((entry) => entry.taskConversationSessionId === card.id) ??
		compatibleForIncarnation[0] ??
		null
	);
}

function LastReadBoardCard({
	card,
	sessions,
	cachedSessionsForTask,
	onOpenOfflineDocument,
}: {
	card: RuntimeBoardCard;
	sessions: RuntimeWorkspaceStateResponse["sessions"];
	cachedSessionsForTask: readonly RuntimeCachedTaskConversationHistorySummary[];
	onOpenOfflineDocument: (target: SelectedOfflineDocumentTarget) => void;
}): React.ReactElement {
	const [isExpanded, setIsExpanded] = useState(false);
	// 主会话交接之后，当前主会话不一定是以卡片 ID 为键的那一条：与在线看板一样按主会话绑定解析。
	const activity = deriveCardSessionActivity(resolveMainTaskConversationSessionSummary(card, sessions) ?? undefined);
	const preferredCachedSession = pickPreferredCachedSessionForCard(card, sessions, cachedSessionsForTask);
	const title = describeCardTitle(card);

	return (
		<li className="rounded-md border border-border bg-surface-2">
			<button
				type="button"
				className="flex w-full items-start gap-2 px-3 py-2 text-left"
				aria-expanded={isExpanded}
				onClick={() => setIsExpanded((expanded) => !expanded)}
			>
				{isExpanded ? (
					<ChevronDown size={14} className="mt-0.5 shrink-0 text-text-tertiary" />
				) : (
					<ChevronRight size={14} className="mt-0.5 shrink-0 text-text-tertiary" />
				)}
				<span className="min-w-0 flex-1">
					<span className="block truncate text-sm text-text-primary">{title}</span>
					{card.taskSubtitle && card.taskSubtitle !== title ? (
						<span
							className={
								isExpanded
									? "block break-words text-xs text-text-secondary"
									: "block truncate text-xs text-text-secondary"
							}
							title={card.taskSubtitle}
						>
							{card.taskSubtitle}
						</span>
					) : null}
					<span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-tertiary">
						<span className="font-mono">{card.id}</span>
						{card.taskShelvingState?.isShelved ? <span>已搁置</span> : null}
						{preferredCachedSession ? (
							<span
								data-offline-cached-session-badge=""
								className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent"
							>
								{describeCacheCompletenessLabel(preferredCachedSession)}
							</span>
						) : null}
						{activity ? (
							<span className="flex min-w-0 items-center gap-1">
								<span
									className="inline-block size-1.5 shrink-0 rounded-full"
									style={{ backgroundColor: activity.dotColor }}
								/>
								<span className="truncate">{activity.text}</span>
							</span>
						) : null}
					</span>
				</span>
			</button>
			{preferredCachedSession ? (
				<div className="border-t border-border/60 px-3 py-1.5">
					<Button
						size="sm"
						variant="ghost"
						icon={<FileText size={13} />}
						onClick={() =>
							onOpenOfflineDocument({
								workspaceTaskId: card.id,
								taskConversationSessionId: preferredCachedSession.taskConversationSessionId,
								taskIncarnationCreatedAtEpochMs: card.createdAt,
								title,
							})
						}
						className="w-full justify-start text-xs max-md:min-h-11"
					>
						阅读离线会话文档
					</Button>
				</div>
			) : null}
			{isExpanded ? (
				<div className="flex flex-col gap-2 border-t border-border px-3 py-2 text-xs text-text-secondary">
					{card.taskDescription &&
					card.taskDescription.trim() !== card.taskSubtitle &&
					card.taskDescription.trim() !== title ? (
						<p className="whitespace-pre-wrap">{card.taskDescription}</p>
					) : null}
					<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-sans text-text-secondary">
						{card.prompt}
					</pre>
					<p className="text-text-tertiary">更新于 {new Date(card.updatedAt).toLocaleString()}</p>
				</div>
			) : null}
		</li>
	);
}

function LastReadBoardColumns({
	workspaceState,
	cachedSessionsByTaskId,
	onOpenOfflineDocument,
}: {
	workspaceState: RuntimeWorkspaceStateResponse;
	cachedSessionsByTaskId: ReadonlyMap<string, RuntimeCachedTaskConversationHistorySummary[]>;
	onOpenOfflineDocument: (target: SelectedOfflineDocumentTarget) => void;
}): React.ReactElement {
	const [isClosedColumnExpanded, setIsClosedColumnExpanded] = useState(false);
	// 已迁到另一台实例的墓碑卡在线时在默认折叠的「已迁出」组里，离线快照里同样不按原 Stage 显示，只计数。
	const movedOutCardCount = workspaceState.board.columns.reduce(
		(count, column) => count + column.cards.filter((card) => isTaskCardMovedOutToPeerInstance(card)).length,
		0,
	);
	return (
		<div className="flex min-h-0 flex-1 gap-3 overflow-x-auto">
			{workspaceState.board.columns.map((stageColumn) => {
				const column = {
					...stageColumn,
					cards: stageColumn.cards.filter((card) => !isTaskCardMovedOutToPeerInstance(card)),
				};
				const isClosedColumn = column.id === "trash";
				const showCards = !isClosedColumn || isClosedColumnExpanded;
				return (
					<section
						key={column.id}
						className="flex min-h-0 w-72 shrink-0 flex-col rounded-lg border border-border bg-surface-1"
					>
						<header className="flex items-center justify-between px-3 py-2 text-xs font-semibold text-text-secondary">
							<span>{COLUMN_LABELS[column.id]}</span>
							{isClosedColumn && column.cards.length > 0 ? (
								<button
									type="button"
									className="text-[11px] font-normal text-text-tertiary hover:text-text-secondary"
									onClick={() => setIsClosedColumnExpanded((expanded) => !expanded)}
								>
									{isClosedColumnExpanded ? "收起" : `展开 ${column.cards.length} 张`}
								</button>
							) : (
								<span className="font-normal text-text-tertiary">{column.cards.length}</span>
							)}
						</header>
						{showCards ? (
							<ul className="flex min-h-0 flex-col gap-2 overflow-y-auto px-2 pb-2">
								{column.cards.map((card) => (
									<LastReadBoardCard
										key={card.id}
										card={card}
										sessions={workspaceState.sessions}
										cachedSessionsForTask={cachedSessionsByTaskId.get(card.id) ?? []}
										onOpenOfflineDocument={onOpenOfflineDocument}
									/>
								))}
							</ul>
						) : null}
					</section>
				);
			})}
			{movedOutCardCount > 0 ? (
				<p className="shrink-0 self-start px-2 py-2 text-[11px] text-text-tertiary">
					另有 {movedOutCardCount} 张已迁到其他实例的卡未显示。
				</p>
			) : null}
		</div>
	);
}

export function PeerKanbanInstanceLastReadBoardView({
	qualifiedWorkspaceId,
	initialTaskId = null,
	onRecheck,
}: {
	qualifiedWorkspaceId: string;
	initialTaskId?: string | null;
	onRecheck?: () => void;
}): React.ReactElement {
	const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
	const [selectedOfflineDocument, setSelectedOfflineDocument] = useState<SelectedOfflineDocumentTarget | null>(null);
	const [didDismissInitialTask, setDidDismissInitialTask] = useState(false);

	useEffect(() => {
		let isCancelled = false;
		setLoadState({ status: "loading" });
		setSelectedOfflineDocument(null);
		setDidDismissInitialTask(false);
		const abortController = new AbortController();
		const readCachedSessionsSafely = (): Promise<RuntimeCachedTaskConversationHistorySummary[]> => {
			try {
				const listFn = listCachedTaskConversationHistoryForWorkspace;
				if (typeof listFn === "function") {
					return listFn(qualifiedWorkspaceId, abortController.signal).catch(() => []);
				}
			} catch {
				// Ignore partial test mocks
			}
			return Promise.resolve([]);
		};
		Promise.all([
			fetchLastReadPeerKanbanInstanceWorkspaceBoard(qualifiedWorkspaceId)
				.then((lastReadBoard) => ({ lastReadBoard, boardError: null as string | null }))
				.catch((error: unknown) => ({
					lastReadBoard: null as LastReadBoard,
					boardError: error instanceof Error ? error.message : String(error),
				})),
			readCachedSessionsSafely(),
		]).then(([{ lastReadBoard, boardError }, cachedSessions]) => {
			if (isCancelled) return;
			if (boardError && cachedSessions.length === 0) {
				setLoadState({ status: "failed", message: boardError });
				return;
			}
			setLoadState({ status: "loaded", lastReadBoard, cachedSessions, boardErrorMessage: boardError });
		});
		return () => {
			isCancelled = true;
			abortController.abort();
		};
	}, [qualifiedWorkspaceId]);

	const previousInitialTaskIdRef = useRef<string | null>(initialTaskId);
	useEffect(() => {
		if (previousInitialTaskIdRef.current !== initialTaskId) {
			previousInitialTaskIdRef.current = initialTaskId;
			setDidDismissInitialTask(false);
			setSelectedOfflineDocument(null);
		}
	}, [initialTaskId]);

	const cachedSessionsByTaskId = useMemo(() => {
		const grouped = new Map<string, RuntimeCachedTaskConversationHistorySummary[]>();
		if (loadState.status !== "loaded") return grouped;
		for (const entry of loadState.cachedSessions) {
			const bucket = grouped.get(entry.workspaceTaskId) ?? [];
			bucket.push(entry);
			grouped.set(entry.workspaceTaskId, bucket);
		}
		return grouped;
	}, [loadState]);

	// Auto-open offline document reader when URL ?task= points to a task with local conversation cache
	useEffect(() => {
		if (
			loadState.status !== "loaded" ||
			!initialTaskId ||
			selectedOfflineDocument !== null ||
			didDismissInitialTask
		) {
			return;
		}
		const cachedForTask = cachedSessionsByTaskId.get(initialTaskId);
		if (!cachedForTask || cachedForTask.length === 0) return;
		const lastReadBoard = loadState.lastReadBoard;
		const card = lastReadBoard?.workspaceState.board.columns
			.flatMap((column) => column.cards)
			.find((item) => item.id === initialTaskId);
		const preferred =
			card && lastReadBoard
				? pickPreferredCachedSessionForCard(card, lastReadBoard.workspaceState.sessions, cachedForTask)
				: (cachedForTask[0] ?? null);
		if (!preferred) return;
		setSelectedOfflineDocument({
			workspaceTaskId: initialTaskId,
			taskConversationSessionId: preferred.taskConversationSessionId,
			taskIncarnationCreatedAtEpochMs: card ? card.createdAt : preferred.taskIncarnationCreatedAtEpochMs,
			title: card ? describeCardTitle(card) : initialTaskId,
		});
	}, [cachedSessionsByTaskId, didDismissInitialTask, initialTaskId, loadState, selectedOfflineDocument]);

	if (loadState.status === "loading") {
		return (
			<div className="flex justify-center py-6">
				<Spinner size={20} />
			</div>
		);
	}
	if (loadState.status === "failed") {
		return <p className="text-sm text-text-secondary">读取本机缓存的旧看板失败：{loadState.message}</p>;
	}

	if (selectedOfflineDocument) {
		return (
			<div
				className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-surface-0"
				data-verification-anchor="peer-offline-cached-document-reader"
			>
				<TaskConversationTranscriptDocumentReaderPanel
					key={JSON.stringify([
						qualifiedWorkspaceId,
						selectedOfflineDocument.workspaceTaskId,
						selectedOfflineDocument.taskConversationSessionId,
					])}
					workspaceId={qualifiedWorkspaceId}
					workspaceTaskId={selectedOfflineDocument.workspaceTaskId}
					taskConversationSessionId={selectedOfflineDocument.taskConversationSessionId}
					taskIncarnationCreatedAtEpochMs={selectedOfflineDocument.taskIncarnationCreatedAtEpochMs}
					offlineOnly
					offlineBannerTitle={`离线只读文档 · ${selectedOfflineDocument.title}（${selectedOfflineDocument.workspaceTaskId}）`}
					onBackToOfflineBoard={() => {
						setDidDismissInitialTask(true);
						setSelectedOfflineDocument(null);
					}}
					onRetryOnlineConnection={onRecheck}
				/>
			</div>
		);
	}

	if (!loadState.lastReadBoard) {
		if (loadState.cachedSessions.length > 0) {
			return (
				<div className="flex min-h-0 flex-1 flex-col gap-3">
					<p className="text-sm text-text-secondary">
						{loadState.boardErrorMessage
							? `读取旧看板快照失败（${loadState.boardErrorMessage}），但本机仍保留以下离线会话文档：`
							: "本机暂未缓存该项目的看板快照，但保留了以下已阅读过的离线会话文档："}
					</p>
					<ul className="space-y-2">
						{loadState.cachedSessions.map((entry) => (
							<li
								key={`${entry.workspaceTaskId}:${entry.taskConversationSessionId}`}
								className="flex items-center justify-between gap-2 rounded-md border border-border bg-surface-1 px-3 py-2 text-xs"
							>
								<div className="min-w-0">
									<span className="font-mono font-medium text-text-primary">{entry.workspaceTaskId}</span>
									<span className="ml-2 text-text-tertiary">{describeCacheCompletenessLabel(entry)}</span>
								</div>
								<Button
									size="sm"
									variant="ghost"
									icon={<FileText size={13} />}
									onClick={() =>
										setSelectedOfflineDocument({
											workspaceTaskId: entry.workspaceTaskId,
											taskConversationSessionId: entry.taskConversationSessionId,
											taskIncarnationCreatedAtEpochMs: entry.taskIncarnationCreatedAtEpochMs,
											title: entry.workspaceTaskId,
										})
									}
								>
									阅读离线会话文档
								</Button>
							</li>
						))}
					</ul>
				</div>
			);
		}
		return (
			<p className="text-sm text-text-secondary">
				本机没有缓存过这个项目的看板（只有打开过、或经 CLI 读过的远端项目才有）。所属实例恢复后点重新检查。
			</p>
		);
	}
	const { capturedAtEpochMs, workspaceState } = loadState.lastReadBoard;
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3" data-verification-anchor="peer-offline-last-read-board">
			<p className="flex items-center gap-1.5 text-xs text-status-orange">
				<Clock size={14} className="shrink-0" />
				{`只读旧数据：本机在 ${new Date(capturedAtEpochMs).toLocaleString()} 读到的看板。会话状态停在那一刻，所属实例恢复前不能操作。`}
			</p>
			<LastReadBoardColumns
				workspaceState={workspaceState}
				cachedSessionsByTaskId={cachedSessionsByTaskId}
				onOpenOfflineDocument={setSelectedOfflineDocument}
			/>
		</div>
	);
}
