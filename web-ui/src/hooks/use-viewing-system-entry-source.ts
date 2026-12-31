import { collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries } from "@runtime-cross-project-task-switcher-entry-projection";
import { useMemo } from "react";
import {
	deriveSameRepositoryMemberBoardChangeHintFromProjectSummary,
	type SameRepositoryMemberBoardReadStatus,
	useSameRepositoryMemberBoardsReadFromRuntime,
} from "@/hooks/use-same-repository-member-boards-read-from-runtime";
import type { SelectedBoardOrSingleProjectScope } from "@/hooks/use-selected-board-or-single-project-scope";
import { resolveViewingSystemScopeProjectGroups } from "@/hooks/use-viewing-system-model";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { BoardData } from "@/types";

// 成员能不能读、能不能操作：项目可用才读；所属设备在线、档位不是只读、协议一致才可操作。对端撤销了本机的访问
// （access_denied）时连已读到的快照也不再显示——运行时同样在撤权时清掉缓存、不再展示那台设备的内容。
export function describeSameRepositoryMemberProjectAccess(project: RuntimeProjectSummary): {
	isReadable: boolean;
	isReadOnly: boolean;
	isAccessRevoked: boolean;
} {
	const owner = project.owningPeerKanbanInstance;
	const isAccessRevoked = owner?.reachabilityStatus === "access_denied";
	const isReadable = project.availability.status === "available" && !isAccessRevoked;
	const isReadOnly =
		!isReadable ||
		(owner !== undefined &&
			(owner.reachabilityStatus !== "reachable" ||
				owner.grantedPermissionLevel === "read" ||
				owner.peerProtocolVersionCompatible === false));
	return { isReadable, isReadOnly, isAccessRevoked };
}

export function projectEntriesFromBoard(
	board: BoardData,
	sessions: Readonly<Record<string, RuntimeTaskSessionSummary>>,
	projectSummary: RuntimeProjectSummary | undefined,
): RuntimeCrossProjectTaskSwitcherEntry[] {
	return collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries({
		board,
		sessionSummariesByTaskId: sessions,
		// 整板里没有的运行时事实（最后打开、正在启动、等待所属后台工作）从目录里的同名条目承接。
		directoryEntriesOfSameProject: projectSummary?.crossProjectTaskSwitcherEntries ?? [],
		nowMs: Date.now(),
	});
}

/**
 * 统一任务视图的数据源层（docs/viewing-system-scope-grouping-and-activity-window.md）：按 workspace 给出比项目目录更新鲜的条目。
 *
 * - 本机项目：广播条目本身就是新鲜的，这里不管（模型直接读 projects）。
 * - 远端当前项目：浏览器的状态流持有它的整板（runtime 2.5 秒轮询转发），在浏览器侧投影成条目，取代目录里 10 秒一刷的旧条目。
 * - 单项目范围（当前项目所在的同源组）里其他设备上的成员：经 workspace.getState 另读整板（只读、单飞、种子、撤权即丢，
 *   见 use-same-repository-member-boards-read-from-runtime）后投影。这些卡的动作与其他项目的卡一样不叠乐观 overlay，
 *   行等下一次读取才换分区。
 * - 其他远端项目（所有项目范围）：仍读目录条目，在线时约 10 秒刷新；离线或撤权时没有条目。
 */
export function useViewingSystemEntriesProjectedFromBoardsHeldInBrowser({
	isEnabled,
	selectedScope,
	projects,
	currentProjectId,
	currentProjectBoard,
	currentProjectSessions,
	isCurrentProjectBoardHydrated,
}: {
	isEnabled: boolean;
	selectedScope: SelectedBoardOrSingleProjectScope;
	projects: readonly RuntimeProjectSummary[];
	currentProjectId: string | null;
	currentProjectBoard: BoardData;
	currentProjectSessions: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	isCurrentProjectBoardHydrated: boolean;
}): {
	entriesOverridingProjectSummaryByWorkspaceId: ReadonlyMap<string, readonly RuntimeCrossProjectTaskSwitcherEntry[]>;
	memberBoardReadStatusByWorkspaceId: ReadonlyMap<string, SameRepositoryMemberBoardReadStatus>;
} {
	const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
	// 同源组里其他设备上的成员（只在单项目范围）。撤权的成员不进读取集合：读取 hook 会丢掉它已有的快照。
	const remoteScopeMembersToRead = useMemo(() => {
		if (selectedScope !== "single_project_scope") return [];
		return resolveViewingSystemScopeProjectGroups(projects, selectedScope, currentProjectId)
			.flatMap((group) => group.members)
			.filter(
				(member) =>
					member.id !== currentProjectId &&
					member.owningPeerKanbanInstance !== undefined &&
					!describeSameRepositoryMemberProjectAccess(member).isAccessRevoked,
			)
			.map((member) => ({
				workspaceId: member.id,
				isOnAnotherKanbanInstance: true,
				isReadable: describeSameRepositoryMemberProjectAccess(member).isReadable,
				changeHint: deriveSameRepositoryMemberBoardChangeHintFromProjectSummary(member),
			}));
	}, [currentProjectId, projects, selectedScope]);
	const { snapshotsByWorkspaceId, readStatusByWorkspaceId } = useSameRepositoryMemberBoardsReadFromRuntime({
		siblingMembers: remoteScopeMembersToRead,
		seedSnapshots: [],
		enabled: isEnabled && remoteScopeMembersToRead.length > 0,
	});
	const currentProjectSummary = currentProjectId ? projectById.get(currentProjectId) : undefined;
	const isCurrentProjectRemote = currentProjectSummary?.owningPeerKanbanInstance !== undefined;
	const currentRemoteProjectEntries = useMemo(
		() =>
			isEnabled && isCurrentProjectRemote && isCurrentProjectBoardHydrated && currentProjectSummary
				? projectEntriesFromBoard(currentProjectBoard, currentProjectSessions, currentProjectSummary)
				: null,
		[
			currentProjectBoard,
			currentProjectSessions,
			currentProjectSummary,
			isCurrentProjectBoardHydrated,
			isCurrentProjectRemote,
			isEnabled,
		],
	);
	const remoteScopeMemberEntriesByWorkspaceId = useMemo(() => {
		const entriesByWorkspaceId = new Map<string, readonly RuntimeCrossProjectTaskSwitcherEntry[]>();
		for (const { workspaceId } of remoteScopeMembersToRead) {
			const snapshot = snapshotsByWorkspaceId.get(workspaceId);
			if (!snapshot) continue;
			entriesByWorkspaceId.set(
				workspaceId,
				projectEntriesFromBoard(snapshot.board, snapshot.sessions, projectById.get(workspaceId)),
			);
		}
		return entriesByWorkspaceId;
	}, [projectById, remoteScopeMembersToRead, snapshotsByWorkspaceId]);
	const entriesOverridingProjectSummaryByWorkspaceId = useMemo(() => {
		if (!currentRemoteProjectEntries || !currentProjectId) return remoteScopeMemberEntriesByWorkspaceId;
		return new Map(remoteScopeMemberEntriesByWorkspaceId).set(currentProjectId, currentRemoteProjectEntries);
	}, [currentProjectId, currentRemoteProjectEntries, remoteScopeMemberEntriesByWorkspaceId]);
	return { entriesOverridingProjectSummaryByWorkspaceId, memberBoardReadStatusByWorkspaceId: readStatusByWorkspaceId };
}
