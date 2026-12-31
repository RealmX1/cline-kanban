import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
	CROSS_PROJECT_TASK_SWITCHER_DEFAULT_REMAINING_SECTION_ACTIVITY_HORIZON_MS,
	type CrossProjectTaskSwitcherEntryInProject,
	formatTaskIncarnationKeyInUnifiedBoard,
	isCrossProjectTaskSwitcherEntryPreparingAgentStartup,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { ListPlus } from "lucide-react";
import { useMemo, useRef } from "react";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { Button } from "@/components/ui/button";
import type { OpenTaskInProject } from "@/hooks/use-cross-project-task-open-in-project";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { projectEntriesFromBoard } from "@/hooks/use-viewing-system-entry-source";
import type { RuntimeProjectSummary, RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardData } from "@/types";
import { formatCompactElapsedSince } from "@/utils/format-compact-elapsed";
import { isProjectReadableForTaskDiscovery } from "@/utils/peer-task-claim-card-presentation";

// 手机、服务端和其他设备各自计时，容忍小幅时钟偏差，避免刚创建的任务被隐藏。
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const RECENT_WINDOW_MS = CROSS_PROJECT_TASK_SWITCHER_DEFAULT_REMAINING_SECTION_ACTIVITY_HORIZON_MS;

interface RecentlyCreatedTaskMenuProps {
	entriesInProjects: readonly CrossProjectTaskSwitcherEntryInProject[];
	projects: readonly RuntimeProjectSummary[];
	movedOutSourceKeys: ReadonlySet<string>;
	currentBoard?: {
		workspaceId: string;
		board: BoardData;
		sessions: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	};
	onOpenTaskInProject: OpenTaskInProject;
}

// 只在菜单展开时从筛选前的条目取最近一周的新卡。置顶、消息和访问都不能让旧卡重新入列。
function RecentlyCreatedTaskItems({
	entriesInProjects,
	projects,
	movedOutSourceKeys,
	currentBoard,
	onOpenTaskInProject,
}: RecentlyCreatedTaskMenuProps) {
	const nowMs = Date.now();
	const cutoff = nowMs - RECENT_WINDOW_MS;
	const readable = useMemo(
		() => new Map(projects.filter(isProjectReadableForTaskDiscovery).map((project) => [project.id, project])),
		[projects],
	);
	// 本机独立建卡和自动命名可能只更新当前看板。远端整板已由统一任务视图合并。
	const project = currentBoard && readable.get(currentBoard.workspaceId);
	const board = currentBoard?.board;
	const sessions = currentBoard?.sessions;
	// 会话推流比看板变更频繁，先按看板快照排除历史卡，再投影启动状态。
	const recentBoard = useMemo(() => {
		if (!board || !project || project.owningPeerKanbanInstance) return null;
		const start = Date.now() - RECENT_WINDOW_MS;
		return {
			...board,
			columns: board.columns.map((column) => ({
				...column,
				cards: column.cards.filter((card) => card.createdAt >= start),
			})),
		};
	}, [board, project]);
	const entries = useMemo(() => {
		if (!project || !recentBoard || !sessions) return entriesInProjects;
		const others = entriesInProjects.filter(({ workspaceId }) => workspaceId !== project.id);
		for (const entry of projectEntriesFromBoard(recentBoard, sessions, project)) {
			others.push({ workspaceId: project.id, projectName: project.name, entry });
		}
		return others;
	}, [recentBoard, entriesInProjects, project, sessions]);
	const recent = entries
		.filter(
			({ workspaceId, entry }) =>
				entry.createdAt >= cutoff &&
				entry.createdAt <= nowMs + CLOCK_SKEW_TOLERANCE_MS &&
				readable.has(workspaceId) &&
				!movedOutSourceKeys.has(formatTaskIncarnationKeyInUnifiedBoard(workspaceId, entry.taskId, entry.createdAt)),
		)
		.sort(
			(a, b) =>
				b.entry.createdAt - a.entry.createdAt ||
				a.workspaceId.localeCompare(b.workspaceId) ||
				a.entry.taskId.localeCompare(b.entry.taskId),
		)
		.slice(0, 10);
	if (!recent.length) return <p className="px-2 py-3 text-xs text-text-secondary">近 7 天没有新建任务</p>;
	return recent.map(({ workspaceId, projectName, entry }) => {
		const device = readable.get(workspaceId)?.owningPeerKanbanInstance?.displayName;
		const { taskId, title, createdAt } = entry;
		const starting = isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId);
		return (
			<DropdownMenu.Item
				key={formatTaskIncarnationKeyInUnifiedBoard(workspaceId, taskId, createdAt)}
				onSelect={() =>
					onOpenTaskInProject(workspaceId, taskId, createdAt, starting ? "agent_startup_detail" : undefined)
				}
				className="flex min-h-11 cursor-pointer flex-col justify-center rounded px-2 py-2 outline-none data-highlighted:bg-surface-3"
			>
				<span className="w-full truncate text-sm">{title.trim() || taskId}</span>
				<span className="flex w-full min-w-0 gap-2 text-xs text-text-secondary">
					<span className="truncate">{projectName}</span>
					{device && <span className="max-w-1/3 truncate">{device}</span>}
					<span className="shrink-0 font-mono">{taskId}</span>
					<span className="ml-auto shrink-0 tabular-nums">{formatCompactElapsedSince(createdAt, nowMs)}</span>
				</span>
			</DropdownMenu.Item>
		);
	});
}

export function RecentlyCreatedTaskMenu(props: RecentlyCreatedTaskMenuProps) {
	const isMobile = useIsMobile();
	const selected = useRef(false);
	return (
		<DropdownMenu.Root modal={false}>
			<DropdownMenu.Trigger asChild>
				<Button
					variant="ghost"
					size="sm"
					className={isMobile ? MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME : "min-h-7 min-w-7"}
					aria-label="最近新建任务"
					title="最近新建任务"
					data-verification-anchor="recently-created-tasks"
					icon={<ListPlus size={15} />}
				/>
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					align="start"
					sideOffset={4}
					collisionPadding={8}
					onCloseAutoFocus={(event) => {
						// 目标已接管焦点时不抢回。未能打开、尚在切换或 Esc 关闭时仍回到按钮。
						if (selected.current && document.activeElement !== document.body) event.preventDefault();
						selected.current = false;
					}}
					aria-label="最近新建任务"
					className="z-50 max-h-[min(70dvh,520px)] w-[min(380px,calc(100vw-16px))] overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-1 text-text-primary"
				>
					<DropdownMenu.Label className="px-2 py-2 text-xs font-medium">最近新建 · 近 7 天</DropdownMenu.Label>
					<RecentlyCreatedTaskItems
						{...props}
						onOpenTaskInProject={(...args) => {
							selected.current = true;
							props.onOpenTaskInProject(...args);
						}}
					/>
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}
