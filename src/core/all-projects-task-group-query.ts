import type { RuntimeAllProjectsTaskGroupQuerySnapshot, RuntimeBoardColumnId } from "./api-contract";
import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
} from "./cross-project-recently-active-task-switcher-section-assignment";
import { resolveTaskClosureOutcomeForBoardColumn, type TaskClosureOutcome } from "./task-closure-contract";
import {
	findViewingSystemSection,
	groupViewingSystemEntries,
	type ViewingSystemSectionId,
} from "./viewing-system-task-section-grouping";

export const ALL_PROJECTS_TASK_QUERY_GROUPS = [
	"pinned",
	"running",
	"waiting_automatic_recovery",
	"waiting_owned_background_work",
	"interrupted",
	"cache_warm_awaiting_user",
	"recent",
	"shelved",
] as const;
export type AllProjectsTaskQueryGroup = (typeof ALL_PROJECTS_TASK_QUERY_GROUPS)[number];

// CLI 的分组名沿用面板早期的叫法；分区本身来自统一视图的 Action 分组（同一个纯函数）。
const VIEWING_SYSTEM_ACTION_SECTION_ID_BY_ALL_PROJECTS_TASK_QUERY_GROUP: Record<
	AllProjectsTaskQueryGroup,
	ViewingSystemSectionId
> = {
	pinned: "pinned",
	running: "running",
	waiting_automatic_recovery: "waiting_automatic_recovery",
	waiting_owned_background_work: "waiting_owned_background_work",
	interrupted: "interrupted",
	cache_warm_awaiting_user: "prompt_cache_warm",
	recent: "remaining",
	shelved: "shelved",
};

export interface AllProjectsTaskGroupQueryFilters {
	closureOutcome?: TaskClosureOutcome;
	group?: AllProjectsTaskQueryGroup;
	query?: string;
	column?: RuntimeBoardColumnId;
}

export function buildAllProjectsTaskGroupQueryResult(
	snapshot: RuntimeAllProjectsTaskGroupQuerySnapshot,
	filters: AllProjectsTaskGroupQueryFilters,
) {
	const projectPathsByWorkspaceId = new Map(
		snapshot.projects.map((project) => [project.workspaceId, project.projectPath]),
	);
	const sections = groupViewingSystemEntries({
		groupingMode: "action_grouping",
		entriesInProjects: snapshot.projects.flatMap((project) =>
			project.crossProjectTaskSwitcherEntries.map((entry) => ({
				workspaceId: project.workspaceId,
				projectName: project.projectName,
				entry,
			})),
		),
		nowMs: snapshot.observedAtMs,
		activityHorizonMs: snapshot.recentDays * 24 * 60 * 60_000,
		timeOrderedSectionOrderingMode: "most_recently_touched_by_conversation_progress_or_user_open_or_description_edit",
	});
	const entriesOfGroup = (group: AllProjectsTaskQueryGroup): readonly CrossProjectTaskSwitcherEntryInProject[] =>
		findViewingSystemSection(sections, VIEWING_SYSTEM_ACTION_SECTION_ID_BY_ALL_PROJECTS_TASK_QUERY_GROUP[group])
			?.entries ?? [];
	const normalizedQuery = filters.query?.trim().toLowerCase() ?? "";
	const matchingTaskKeys = new Set<string>();
	const groups = ALL_PROJECTS_TASK_QUERY_GROUPS.filter((group) => !filters.group || filters.group === group).map(
		(group) => ({
			group,
			tasks: entriesOfGroup(group)
				.filter(
					({ entry }) =>
						(!filters.column || entry.columnId === filters.column) &&
						(!filters.closureOutcome ||
							(entry.columnId === "trash" &&
								resolveTaskClosureOutcomeForBoardColumn(entry.columnId, entry.taskClosureSummary) ===
									filters.closureOutcome)) &&
						(!normalizedQuery ||
							entry.taskId.toLowerCase().includes(normalizedQuery) ||
							entry.title.toLowerCase().includes(normalizedQuery) ||
							entry.taskSubtitle?.toLowerCase().includes(normalizedQuery)),
				)
				.map(({ workspaceId, projectName, entry }) => {
					matchingTaskKeys.add(buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId));
					return { workspaceId, projectName, projectPath: projectPathsByWorkspaceId.get(workspaceId), ...entry };
				}),
		}),
	);
	const complete = snapshot.projects.every((project) => project.taskEntriesReadStatus === "complete");
	return {
		ok: complete,
		scope: "all_projects" as const,
		observedAtMs: snapshot.observedAtMs,
		recentDays: snapshot.recentDays,
		filters: { group: filters.group ?? null, query: filters.query?.trim() ?? null, column: filters.column ?? null },
		coverage: {
			status: complete ? ("complete" as const) : ("incomplete" as const),
			projects: snapshot.projects.map(({ crossProjectTaskSwitcherEntries: _entries, ...coverage }) => coverage),
		},
		groups,
		count: matchingTaskKeys.size,
	};
}

export type AllProjectsTaskGroupQueryResult = ReturnType<typeof buildAllProjectsTaskGroupQueryResult>;
