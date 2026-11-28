import { isTaskCardMovedOutToPeerInstance } from "@runtime-contract";
import { resolveMainTaskConversationSessionSummary } from "@runtime-session-activity";
import { ChevronDown, ChevronRight, Clock } from "lucide-react";
import { useEffect, useState } from "react";

import { deriveCardSessionActivity } from "@/components/board-card-session-activity";
import { Spinner } from "@/components/ui/spinner";
import { fetchLastReadPeerKanbanInstanceWorkspaceBoard } from "@/runtime/peer-kanban-instance-last-read-board-query";
import type { RuntimeBoardCard, RuntimeBoardColumnId, RuntimeWorkspaceStateResponse } from "@/runtime/types";

// 所属实例离线时，只读展示本机上次读到的看板。刻意不复用可交互的看板组件：这里的每一项都是旧数据，
// 不能出现任何会发往所属实例的操作入口。会话状态停在读取那一刻。

const COLUMN_LABELS: Record<RuntimeBoardColumnId, string> = {
	backlog: "Backlog",
	in_progress: "In Progress",
	review: "Review",
	validation: "Validation",
	trash: "已结案",
};

type LastReadBoard = Awaited<ReturnType<typeof fetchLastReadPeerKanbanInstanceWorkspaceBoard>>;
type LoadState =
	| { status: "loading" }
	| { status: "loaded"; lastReadBoard: LastReadBoard }
	| { status: "failed"; message: string };

function describeCardTitle(card: RuntimeBoardCard): string {
	const title = card.title?.trim();
	if (title) return title;
	const firstPromptLine = card.prompt
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	return firstPromptLine ?? card.id;
}

function LastReadBoardCard({
	card,
	sessions,
}: {
	card: RuntimeBoardCard;
	sessions: RuntimeWorkspaceStateResponse["sessions"];
}): React.ReactElement {
	const [isExpanded, setIsExpanded] = useState(false);
	// 主会话交接之后，当前主会话不一定是以卡片 ID 为键的那一条：与在线看板一样按主会话绑定解析。
	const activity = deriveCardSessionActivity(resolveMainTaskConversationSessionSummary(card, sessions) ?? undefined);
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
					<span className="block truncate text-sm text-text-primary">{describeCardTitle(card)}</span>
					<span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-text-tertiary">
						<span className="font-mono">{card.id}</span>
						{card.taskShelvingState?.isShelved ? <span>已搁置</span> : null}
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
			{isExpanded ? (
				<div className="flex flex-col gap-2 border-t border-border px-3 py-2 text-xs text-text-secondary">
					{card.taskDescription ? <p className="whitespace-pre-wrap">{card.taskDescription}</p> : null}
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
}: {
	workspaceState: RuntimeWorkspaceStateResponse;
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
									<LastReadBoardCard key={card.id} card={card} sessions={workspaceState.sessions} />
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
}: {
	qualifiedWorkspaceId: string;
}): React.ReactElement {
	const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
	useEffect(() => {
		let isCancelled = false;
		setLoadState({ status: "loading" });
		fetchLastReadPeerKanbanInstanceWorkspaceBoard(qualifiedWorkspaceId)
			.then((lastReadBoard) => {
				if (!isCancelled) setLoadState({ status: "loaded", lastReadBoard });
			})
			.catch((error: unknown) => {
				if (!isCancelled)
					setLoadState({ status: "failed", message: error instanceof Error ? error.message : String(error) });
			});
		return () => {
			isCancelled = true;
		};
	}, [qualifiedWorkspaceId]);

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
	if (!loadState.lastReadBoard) {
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
			<LastReadBoardColumns workspaceState={workspaceState} />
		</div>
	);
}
