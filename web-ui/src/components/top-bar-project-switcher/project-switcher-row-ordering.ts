import { Fzf } from "fzf";

import { describeOwningKanbanInstanceDevice } from "@/components/kanban-instance-device-label";
import type { ProjectNumericSlotGroupNumber } from "@/hooks/use-project-numeric-slot-group-assignments";
import type { RecentlyUsedProjectSwitchHistory } from "@/hooks/use-recently-used-project-switch-history";
import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	groupProjectsBySameRepositoryAcrossKanbanInstances,
	resolveOwningKanbanInstanceDeviceOfProject,
} from "@/utils/same-repository-projects-across-kanban-instances";

export const PROJECT_SWITCHER_TABLE_SORT_ORDERS = ["last_visited_desc", "name_asc"] as const;

export type ProjectSwitcherTableSortOrder = (typeof PROJECT_SWITCHER_TABLE_SORT_ORDERS)[number];

export const DEFAULT_PROJECT_SWITCHER_TABLE_SORT_ORDER: ProjectSwitcherTableSortOrder = "last_visited_desc";

export function normalizeProjectSwitcherTableSortOrder(rawValue: string): ProjectSwitcherTableSortOrder | null {
	return (PROJECT_SWITCHER_TABLE_SORT_ORDERS as readonly string[]).includes(rawValue)
		? (rawValue as ProjectSwitcherTableSortOrder)
		: null;
}

export interface ProjectSwitcherRow {
	// 点这一行打开的项目。同一仓库在多台设备上合成一行时，是当前所在的那个（不在组内时优先本机）。
	project: RuntimeProjectSummary;
	// 合成一行时组内全部设备上的项目（本机在前）；普通的单个项目为 null。
	sameRepositoryProjectGroupMembers: readonly RuntimeProjectSummary[] | null;
	/** null = 本设备从未访问过（例如刚从另一台机器同步过来的项目列表）。 */
	lastVisitedEpochMs: number | null;
	numericSlotGroupNumber: ProjectNumericSlotGroupNumber | null;
	/** 过滤命中时的项目名高亮位置；未过滤或仅命中路径时为 null。 */
	projectNameMatchPositions: ReadonlySet<number> | null;
}

export interface BuildProjectSwitcherRowsInput {
	projects: readonly RuntimeProjectSummary[];
	lastVisitedEpochMsByProjectId: RecentlyUsedProjectSwitchHistory;
	numericSlotGroupNumberByProjectId: ReadonlyMap<string, ProjectNumericSlotGroupNumber>;
	sortOrder: ProjectSwitcherTableSortOrder;
	// 同一仓库在多台设备上的项目合成一行时，以它为这一行打开的项目。
	currentProjectId?: string | null;
}

function compareByProjectNameAscending(a: RuntimeProjectSummary, b: RuntimeProjectSummary): number {
	const nameComparison = a.name.localeCompare(b.name);
	if (nameComparison !== 0) {
		return nameComparison;
	}
	// 同名项目（不同目录下的同名 repo）按路径定序，保证渲染顺序确定。
	return a.path.localeCompare(b.path);
}

/**
 * 把项目列表转成有序的表格行。
 *
 * recency 排序下：访问过的项目按最近使用在前；**从未访问过的项目排在最后并按名字字母序**——
 * 把它们混进 recency 段会让「没有时间戳」表现得像「很久以前访问过」，那是假信息。
 */
export function buildProjectSwitcherRows({
	projects,
	lastVisitedEpochMsByProjectId,
	numericSlotGroupNumberByProjectId,
	sortOrder,
	currentProjectId = null,
}: BuildProjectSwitcherRowsInput): ProjectSwitcherRow[] {
	const rows: ProjectSwitcherRow[] = groupProjectsBySameRepositoryAcrossKanbanInstances(projects, {
		preferredPrimaryProjectId: currentProjectId,
	}).map((group) => {
		// 合成一行的最近访问取组内最近的一次。数字槽位只取这一行打开的那个项目自己的：单元格的指派与清除都作用在它
		// 身上，回落显示其他设备上的槽位会让按数字键打开另一台、从这行清除也清掉另一台的绑定（9256f 审核）。
		const visitedEpochMs = group.members
			.map((member) => lastVisitedEpochMsByProjectId[member.id])
			.filter((value): value is number => typeof value === "number");
		return {
			project: group.primaryMember,
			sameRepositoryProjectGroupMembers: group.spansMultipleKanbanInstances ? group.members : null,
			lastVisitedEpochMs: visitedEpochMs.length > 0 ? Math.max(...visitedEpochMs) : null,
			numericSlotGroupNumber: numericSlotGroupNumberByProjectId.get(group.primaryMember.id) ?? null,
			projectNameMatchPositions: null,
		};
	});

	if (sortOrder === "name_asc") {
		return rows.sort((a, b) => compareByProjectNameAscending(a.project, b.project));
	}

	return rows.sort((a, b) => {
		if (a.lastVisitedEpochMs === null && b.lastVisitedEpochMs === null) {
			return compareByProjectNameAscending(a.project, b.project);
		}
		if (a.lastVisitedEpochMs === null) {
			return 1;
		}
		if (b.lastVisitedEpochMs === null) {
			return -1;
		}
		const timestampDifference = b.lastVisitedEpochMs - a.lastVisitedEpochMs;
		if (timestampDifference !== 0) {
			return timestampDifference;
		}
		return compareByProjectNameAscending(a.project, b.project);
	});
}

// 一行里显示了设备标识的项目各自的设备文案（与标识上写的一致）：合成行的每个成员，以及单独成行的远端项目。
// 单独成行的本机项目不显示标识，也不按「本机」命中，免得搜「本机」列出全部本机项目。
function describeDisplayedDeviceOfRowMember(
	row: ProjectSwitcherRow,
	member: RuntimeProjectSummary,
	localKanbanInstanceDisplayName: string | null,
): string {
	if (!row.sameRepositoryProjectGroupMembers && !member.owningPeerKanbanInstance) return "";
	return describeOwningKanbanInstanceDevice(
		resolveOwningKanbanInstanceDeviceOfProject(member),
		localKanbanInstanceDisplayName,
	);
}

/**
 * 模糊过滤。项目名走 fzf（与 search-select-dropdown 同一套，带高亮位置），
 * 路径只做大小写不敏感子串兜底——同名 repo 分布在不同目录时，路径是唯一的区分手段。
 *
 * 名字命中按 fzf 评分排序在前，仅路径命中的行保持传入顺序追加在后。
 *
 * 设备标识上的文案也算（「本机」「本机 · ws-b」、远端设备名），`localKanbanInstanceDisplayName` 与标识读同一份。
 */
export function filterProjectSwitcherRowsByQuery(
	rows: readonly ProjectSwitcherRow[],
	query: string,
	localKanbanInstanceDisplayName: string | null = null,
): ProjectSwitcherRow[] {
	const trimmedQuery = query.trim();
	if (!trimmedQuery) {
		return rows.slice();
	}

	const finder = new Fzf(rows.slice(), {
		selector: (row: ProjectSwitcherRow) => row.project.name,
	});
	const nameMatches = finder.find(trimmedQuery);
	const matchedProjectIds = new Set(nameMatches.map((match) => match.item.project.id));

	const nameMatchedRows: ProjectSwitcherRow[] = nameMatches.map((match) => ({
		...match.item,
		projectNameMatchPositions: match.positions,
	}));

	// 名字没命中的行再按路径找；合成一行的同源项目，组内每台设备上的名字、路径与设备名都算（各设备上的目录名可能不同）。
	const lowercasedQuery = trimmedQuery.toLowerCase();
	const otherMatchedRows = rows.filter(
		(row) =>
			!matchedProjectIds.has(row.project.id) &&
			(row.sameRepositoryProjectGroupMembers ?? [row.project]).some((member) =>
				[
					member.path,
					member === row.project ? "" : member.name,
					describeDisplayedDeviceOfRowMember(row, member, localKanbanInstanceDisplayName),
				]
					.join("\n")
					.toLowerCase()
					.includes(lowercasedQuery),
			),
	);

	return [...nameMatchedRows, ...otherMatchedRows];
}

/**
 * 打开切换器时的默认高亮行 = 第一个**非当前项目**的行，让「打开 + Enter」等于跳回上一个项目
 * （alt-tab 语义）。全都是当前项目（只有一个项目）时回落到 0。
 */
export function resolveInitialActiveProjectSwitcherRowIndex(
	rows: readonly ProjectSwitcherRow[],
	currentProjectId: string | null,
): number {
	const firstOtherProjectIndex = rows.findIndex((row) => row.project.id !== currentProjectId);
	return firstOtherProjectIndex >= 0 ? firstOtherProjectIndex : 0;
}
