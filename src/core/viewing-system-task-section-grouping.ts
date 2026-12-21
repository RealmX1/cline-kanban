import type { RuntimeAgentId, RuntimeTaskInitiativeSummary } from "./api-contract";
import type { CodingAgentPromptCacheRetentionMeasuredLowerBound } from "./coding-agent-prompt-cache-retention-measured-ttl-lower-bounds";
import {
	assignCrossProjectTaskSwitcherSections,
	CROSS_PROJECT_TASK_SWITCHER_DEFAULT_REMAINING_SECTION_ACTIVITY_HORIZON_MS,
	CROSS_PROJECT_TASK_SWITCHER_EXTENDED_REMAINING_SECTION_ACTIVITY_HORIZON_MS,
	type CrossProjectTaskSwitcherEntryInProject,
	type CrossProjectTaskSwitcherPromptCacheWarmthEstimate,
	type CrossProjectTaskSwitcherRecentTaskStageFilter,
	type CrossProjectTaskSwitcherRemainingSectionOrderingMode,
	compareCrossProjectTaskSwitcherPinnedEntriesByPinnedAtDescendingThenStableKey,
	compareCrossProjectTaskSwitcherShelvedEntriesByLastChangedAtDescendingThenStableKey,
	estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn,
	isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser,
	isTaskCardBoardColumnEligibleForPromptCacheWarmAwaitingUserSection,
	isTaskCardWithinCrossProjectTaskSwitcherActivityScope,
	partitionCrossProjectTaskSwitcherEntriesShownOnlyAsMovedOutToPeerInstance,
	sortEntriesByTimeOrderedSectionOrdering,
} from "./cross-project-recently-active-task-switcher-section-assignment";
import { resolveTaskPinboardPinRevisitState, type TaskPinboardPinRevisitState } from "./task-pinboard-pinning";

// 统一任务视图（Viewing System）：所有任务列表共用一条管线，两个维度互相正交（docs/viewing-system-scope-grouping-and-activity-window.md）。
//
//   跨项目条目（唯一数据源）→ 范围过滤 → 项目 / 设备排除 → 时间窗取景 → 分组纯函数 → 通用分区渲染器
//
// - 项目范围只做过滤（所有项目 / 当前项目所在的同源组），分组模式只做分区（Task Stage / Action / Topic），时间窗只作用于取景。
// - 各组合只用参数表示：这里和渲染器都不得出现「某种范围 × 某种分组」的专属分支。
// - 分组只产出分区成员与顺序；标题、图标、默认展开等呈现由 web-ui 按分区 ID 声明（同一张表，不按组合分支）。
//
// 纯函数，前后端共用（web-ui 经 @runtime-viewing-system-task-section-grouping 引用；CLI 的全项目分组查询复用 Action 分组）。

export type ViewingSystemGroupingMode = "task_stage_grouping" | "action_grouping" | "topic_grouping";
export const VIEWING_SYSTEM_GROUPING_MODES: readonly ViewingSystemGroupingMode[] = [
	"task_stage_grouping",
	"action_grouping",
	"topic_grouping",
];

export type ViewingSystemActivityWindow = "last_7_days" | "last_30_days" | "all_time";
export const VIEWING_SYSTEM_ACTIVITY_WINDOWS: readonly ViewingSystemActivityWindow[] = [
	"last_7_days",
	"last_30_days",
	"all_time",
];
export const VIEWING_SYSTEM_DEFAULT_ACTIVITY_WINDOW: ViewingSystemActivityWindow = "last_7_days";

// 7 天与广播取景同一窗口（广播本身就是 7 天取景），所以 7 天不需要额外快照；30 天与全部走按需查询。
export function resolveViewingSystemActivityWindowHorizonMs(
	activityWindow: ViewingSystemActivityWindow,
): number | null {
	switch (activityWindow) {
		case "last_7_days":
			return CROSS_PROJECT_TASK_SWITCHER_DEFAULT_REMAINING_SECTION_ACTIVITY_HORIZON_MS;
		case "last_30_days":
			return CROSS_PROJECT_TASK_SWITCHER_EXTENDED_REMAINING_SECTION_ACTIVITY_HORIZON_MS;
		case "all_time":
			return null;
	}
}

// 「按时间排」的分区（Stage 各阶段与 Action 的 Recent）共用的排序。默认按对话推进（latest progression time）。
export type ViewingSystemTimeOrderedSectionOrderingMode = CrossProjectTaskSwitcherRemainingSectionOrderingMode;
export const VIEWING_SYSTEM_DEFAULT_TIME_ORDERED_SECTION_ORDERING_MODE: ViewingSystemTimeOrderedSectionOrderingMode =
	"most_recent_conversation_progress_only";

export const VIEWING_SYSTEM_TASK_STAGE_SECTION_IDS = [
	"backlog",
	"in_progress",
	"review",
	"validation",
	"trash",
] as const;
export type ViewingSystemTaskStageSectionId = (typeof VIEWING_SYSTEM_TASK_STAGE_SECTION_IDS)[number];

export const VIEWING_SYSTEM_ACTION_MAIN_SECTION_IDS = [
	"running",
	"waiting_automatic_recovery",
	"waiting_owned_background_work",
	"interrupted",
	"prompt_cache_warm",
	"remaining",
] as const;
export type ViewingSystemActionMainSectionId = (typeof VIEWING_SYSTEM_ACTION_MAIN_SECTION_IDS)[number];

// 三种分组共用 pinned / shelved / peer_moved_out；Stage 分区直接用列 ID（trash 即 Done），
// 这样 `board-column:<id>` 验证锚点与语义色都能直接映射。
export type ViewingSystemSectionId =
	| "pinned"
	| "topics"
	| ViewingSystemActionMainSectionId
	| ViewingSystemTaskStageSectionId
	| "shelved"
	| "peer_moved_out";

export interface ViewingSystemSectionEntry extends CrossProjectTaskSwitcherEntryInProject {
	taskPinboardPinRevisitState?: TaskPinboardPinRevisitState | null;
	// 条目事实：主对话缓存估计仍热、阶段符合资格（In progress / Review）、且不处在搁置 / 已迁出 / 自动恢复等待 /
	// 所属后台工作等待时附带；行上的倒计时药丸只读它。
	promptCacheWarmthEstimate?: CrossProjectTaskSwitcherPromptCacheWarmthEstimate;
}

export interface ViewingSystemSectionEntryGroup {
	id: string;
	title: string;
	initiative: RuntimeTaskInitiativeSummary | null;
	entries: readonly ViewingSystemSectionEntry[];
	dueEntryCount: number;
}

export interface ViewingSystemSection {
	id: ViewingSystemSectionId;
	// main_exclusive：主分区，任一条目至多落在一个主分区；copy_of_main_rows：只有 Pinned，是主分区行的副本。
	membership: "main_exclusive" | "copy_of_main_rows";
	entries: readonly ViewingSystemSectionEntry[];
	entryGroups?: readonly ViewingSystemSectionEntryGroup[];
}

// 排除集只在真的还剩可见成员时生效：筛选不能把范围内的成员全部藏起来（新登记、新配对的成员默认可见，
// 过时的 ID 无害）。返回实际生效的排除集合。
export function resolveViewingSystemEffectiveExcludedWorkspaceIds(
	scopeWorkspaceIds: readonly string[],
	excludedWorkspaceIds: readonly string[],
): ReadonlySet<string> {
	const scopeWorkspaceIdSet = new Set(scopeWorkspaceIds);
	const effectiveExcludedWorkspaceIds = new Set(
		excludedWorkspaceIds.filter((workspaceId) => scopeWorkspaceIdSet.has(workspaceId)),
	);
	return effectiveExcludedWorkspaceIds.size >= scopeWorkspaceIdSet.size ? new Set() : effectiveExcludedWorkspaceIds;
}

// 取景：范围过滤 → 排除集 → 时间窗。activityHorizonStartAt 为 null 表示「全部」。
// 时间窗沿用广播取景的单一判据：置顶、搁置、agent 回合中、正在启动无条件进入；已迁出只按最近触达。
export function selectViewingSystemEntriesWithinScopeAndActivityWindow(input: {
	entriesInProjects: readonly CrossProjectTaskSwitcherEntryInProject[];
	scopeWorkspaceIds: readonly string[];
	excludedWorkspaceIds: readonly string[];
	activityHorizonStartAt: number | null;
}): CrossProjectTaskSwitcherEntryInProject[] {
	const scopeWorkspaceIdSet = new Set(input.scopeWorkspaceIds);
	const effectiveExcludedWorkspaceIds = resolveViewingSystemEffectiveExcludedWorkspaceIds(
		input.scopeWorkspaceIds,
		input.excludedWorkspaceIds,
	);
	return input.entriesInProjects.filter(
		({ workspaceId, entry }) =>
			scopeWorkspaceIdSet.has(workspaceId) &&
			!effectiveExcludedWorkspaceIds.has(workspaceId) &&
			(input.activityHorizonStartAt === null ||
				isTaskCardWithinCrossProjectTaskSwitcherActivityScope(entry, input.activityHorizonStartAt)),
	);
}

export interface GroupViewingSystemEntriesInput {
	groupingMode: ViewingSystemGroupingMode;
	topicForEntry?: (entry: CrossProjectTaskSwitcherEntryInProject) => { id: string; title: string } | undefined;
	// 已经过范围、排除集与时间窗取景（selectViewingSystemEntriesWithinScopeAndActivityWindow）。
	entriesInProjects: readonly CrossProjectTaskSwitcherEntryInProject[];
	nowMs: number;
	// 视图时间窗的毫秒数（null 为「全部」）。只有 Action 的 Recent 内部再按它截取：窗口外仍取景的任务
	// （置顶、搁置等）只留在各自分组。Stage 分组里每个取景条目都在某个阶段有一行主行。
	activityHorizonMs: number | null;
	timeOrderedSectionOrderingMode: ViewingSystemTimeOrderedSectionOrderingMode;
	// Action 分组 Recent 的阶段多选（Stage 分组的阶段本身就是分区，不使用）。
	selectedRecentTaskStageFilters?: readonly CrossProjectTaskSwitcherRecentTaskStageFilter[];
	localPersistentKanbanInstanceId?: string | null;
	displayNameByPeerKanbanInstanceId?: ReadonlyMap<string, string>;
	// 取景之前的全部条目：认出「已有接续卡的来源卡」要看到被筛选或时间窗排除的接续卡（缺省为 entriesInProjects）。
	peerClaimSuccessorEvidenceEntriesInProjects?: readonly CrossProjectTaskSwitcherEntryInProject[];
	// 测试注入用；缺省为实测表。
	promptCacheRetentionMeasuredLowerBoundByAgentId?: Readonly<
		Partial<Record<RuntimeAgentId, CodingAgentPromptCacheRetentionMeasuredLowerBound>>
	>;
}

function attachPromptCacheWarmthEstimateWhenEligible(
	entryInProject: ViewingSystemSectionEntry,
	sectionId: ViewingSystemSectionId,
	input: GroupViewingSystemEntriesInput,
): ViewingSystemSectionEntry {
	if (entryInProject.promptCacheWarmthEstimate) return entryInProject;
	if (
		!isTaskCardBoardColumnEligibleForPromptCacheWarmAwaitingUserSection(entryInProject.entry.columnId) ||
		isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser(entryInProject.entry) ||
		// 由接续卡推断出的已迁出来源卡（推断不出迁往何处时条目保持原样，只能按所在分区认）。
		sectionId === "peer_moved_out"
	) {
		return entryInProject;
	}
	const promptCacheWarmthEstimate = estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn(
		entryInProject.entry,
		input.nowMs,
		input.promptCacheRetentionMeasuredLowerBoundByAgentId,
	);
	return promptCacheWarmthEstimate ? { ...entryInProject, promptCacheWarmthEstimate } : entryInProject;
}

function groupEntriesByAction(input: GroupViewingSystemEntriesInput): ViewingSystemSection[] {
	const sections = assignCrossProjectTaskSwitcherSections({
		entriesInProjects: input.entriesInProjects,
		nowMs: input.nowMs,
		remainingSectionOrderingMode: input.timeOrderedSectionOrderingMode,
		remainingSectionActivityHorizonMs: input.activityHorizonMs,
		selectedRecentTaskStageFilters: input.selectedRecentTaskStageFilters,
		localPersistentKanbanInstanceId: input.localPersistentKanbanInstanceId,
		displayNameByPeerKanbanInstanceId: input.displayNameByPeerKanbanInstanceId,
		peerClaimSuccessorEvidenceEntriesInProjects: input.peerClaimSuccessorEvidenceEntriesInProjects,
		promptCacheRetentionMeasuredLowerBoundByAgentId: input.promptCacheRetentionMeasuredLowerBoundByAgentId,
	});
	return [
		{ id: "pinned", membership: "copy_of_main_rows", entries: sections.pinnedEntries },
		{ id: "running", membership: "main_exclusive", entries: sections.runningEntries },
		{
			id: "waiting_automatic_recovery",
			membership: "main_exclusive",
			entries: sections.automaticRecoveryWaitingEntries,
		},
		{
			id: "waiting_owned_background_work",
			membership: "main_exclusive",
			entries: sections.ownedBackgroundWorkWaitingEntries,
		},
		{ id: "interrupted", membership: "main_exclusive", entries: sections.interruptedEntries },
		{ id: "prompt_cache_warm", membership: "main_exclusive", entries: sections.promptCacheWarmAwaitingUserEntries },
		{ id: "remaining", membership: "main_exclusive", entries: sections.remainingSection.entries },
		{ id: "shelved", membership: "main_exclusive", entries: sections.shelvedEntries },
		{ id: "peer_moved_out", membership: "main_exclusive", entries: sections.movedOutToPeerInstanceEntries },
	];
}

function groupEntriesByTaskStage(input: GroupViewingSystemEntriesInput): ViewingSystemSection[] {
	const { movedOutToPeerInstanceEntries, otherEntries } =
		partitionCrossProjectTaskSwitcherEntriesShownOnlyAsMovedOutToPeerInstance(input.entriesInProjects, input);
	const pinnedEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const shelvedEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const entriesByStage = new Map<ViewingSystemTaskStageSectionId, CrossProjectTaskSwitcherEntryInProject[]>(
		VIEWING_SYSTEM_TASK_STAGE_SECTION_IDS.map((stageSectionId) => [stageSectionId, []]),
	);
	for (const entryInProject of otherEntries) {
		// 搁置独占且优先于原 Stage 与 Pinned（与单项目看板的展示分组同口径）。
		if (entryInProject.entry.taskShelvingState?.isShelved) {
			shelvedEntries.push(entryInProject);
			continue;
		}
		if (entryInProject.entry.pinnedToTaskPinboardAt !== null) {
			pinnedEntries.push(entryInProject);
		}
		entriesByStage.get(entryInProject.entry.columnId)?.push(entryInProject);
	}
	pinnedEntries.sort(compareCrossProjectTaskSwitcherPinnedEntriesByPinnedAtDescendingThenStableKey);
	shelvedEntries.sort(compareCrossProjectTaskSwitcherShelvedEntriesByLastChangedAtDescendingThenStableKey);
	const main: ViewingSystemSection[] =
		input.groupingMode === "topic_grouping"
			? [
					{
						id: "topics",
						membership: "main_exclusive",
						entries: sortEntriesByTimeOrderedSectionOrdering(
							[...entriesByStage.values()].flat(),
							input.timeOrderedSectionOrderingMode,
						),
					},
				]
			: VIEWING_SYSTEM_TASK_STAGE_SECTION_IDS.map(
					(id): ViewingSystemSection => ({
						id,
						membership: "main_exclusive",
						entries: sortEntriesByTimeOrderedSectionOrdering(
							entriesByStage.get(id) ?? [],
							input.timeOrderedSectionOrderingMode,
						),
					}),
				);
	return [
		{ id: "pinned", membership: "copy_of_main_rows", entries: pinnedEntries },
		...main,
		{ id: "shelved", membership: "main_exclusive", entries: shelvedEntries },
		{ id: "peer_moved_out", membership: "main_exclusive", entries: movedOutToPeerInstanceEntries },
	];
}

function comparePinnedEntriesByAttention(left: ViewingSystemSectionEntry, right: ViewingSystemSectionEntry): number {
	const leftDue = left.taskPinboardPinRevisitState?.isDue === true;
	const rightDue = right.taskPinboardPinRevisitState?.isDue === true;
	if (leftDue !== rightDue) return leftDue ? -1 : 1;
	if (leftDue && rightDue) {
		const leftDueAt = left.taskPinboardPinRevisitState?.revisitDueAt ?? Number.POSITIVE_INFINITY;
		const rightDueAt = right.taskPinboardPinRevisitState?.revisitDueAt ?? Number.POSITIVE_INFINITY;
		if (leftDueAt !== rightDueAt) return leftDueAt - rightDueAt;
	}
	return compareCrossProjectTaskSwitcherPinnedEntriesByPinnedAtDescendingThenStableKey(left, right);
}

function buildPinnedEntryGroups(entries: readonly ViewingSystemSectionEntry[]): ViewingSystemSectionEntryGroup[] {
	const groupsById = new Map<string, ViewingSystemSectionEntryGroup>();
	for (const entry of entries) {
		const initiative = entry.entry.taskInitiative ?? null;
		const id = initiative ? `initiative:${initiative.initiativeId}` : "no_initiative";
		const existing = groupsById.get(id);
		if (existing) {
			existing.entries = [...existing.entries, entry];
			existing.dueEntryCount += entry.taskPinboardPinRevisitState?.isDue ? 1 : 0;
			continue;
		}
		groupsById.set(id, {
			id,
			title: initiative
				? initiative.availability === "available"
					? `${initiative.title ?? "Untitled initiative"}${initiative.isArchived ? " · Archived" : ""}`
					: `Unavailable initiative · ${initiative.initiativeId.slice(0, 8)}`
				: "No initiative",
			initiative,
			entries: [entry],
			dueEntryCount: entry.taskPinboardPinRevisitState?.isDue ? 1 : 0,
		});
	}
	const groups = [...groupsById.values()];
	for (const group of groups) group.entries = [...group.entries].sort(comparePinnedEntriesByAttention);
	return groups.sort((left, right) => {
		const leftHasDue = left.dueEntryCount > 0;
		const rightHasDue = right.dueEntryCount > 0;
		if (leftHasDue !== rightHasDue) return leftHasDue ? -1 : 1;
		if (leftHasDue && rightHasDue) {
			const leftEarliestDueAt = Math.min(
				...left.entries.map((entry) => entry.taskPinboardPinRevisitState?.revisitDueAt ?? Number.POSITIVE_INFINITY),
			);
			const rightEarliestDueAt = Math.min(
				...right.entries.map(
					(entry) => entry.taskPinboardPinRevisitState?.revisitDueAt ?? Number.POSITIVE_INFINITY,
				),
			);
			if (leftEarliestDueAt !== rightEarliestDueAt) return leftEarliestDueAt - rightEarliestDueAt;
		}
		const leftLatestPinnedAt = Math.max(...left.entries.map((entry) => entry.entry.pinnedToTaskPinboardAt ?? 0));
		const rightLatestPinnedAt = Math.max(...right.entries.map((entry) => entry.entry.pinnedToTaskPinboardAt ?? 0));
		return rightLatestPinnedAt - leftLatestPinnedAt || left.id.localeCompare(right.id);
	});
}

// 分组：只做分区与区内排序，输出有序分区列表（含空分区；是否在空时隐藏由呈现声明决定）。
// 每个分区的条目都按同一条目事实附上缓存估计（见 ViewingSystemSectionEntry.promptCacheWarmthEstimate）。
function buildTopicGroups(
	entries: ViewingSystemSectionEntry[],
	input: GroupViewingSystemEntriesInput,
): ViewingSystemSectionEntryGroup[] {
	const groups = new Map<string, ViewingSystemSectionEntryGroup & { entries: ViewingSystemSectionEntry[] }>();
	const positions = new Map(
		sortEntriesByTimeOrderedSectionOrdering(entries, "most_recent_conversation_progress_only").map((row, i) => [
			row.entry,
			i,
		]),
	);
	for (const row of entries) {
		const { id, title } = input.topicForEntry?.(row) ?? { id: "unassigned", title: "未归组" };
		let group = groups.get(id);
		if (!group) {
			group = { id, title, entries: [], initiative: null, dueEntryCount: 0 };
			groups.set(id, group);
		}
		group.entries.push(row);
	}
	const rank = (group: ViewingSystemSectionEntryGroup) =>
		group.id === "unassigned"
			? Infinity
			: Math.min(...group.entries.map((row) => positions.get(row.entry) ?? Infinity));
	return [...groups.values()].sort((a, b) => rank(a) - rank(b));
}

export function groupViewingSystemEntries(input: GroupViewingSystemEntriesInput): ViewingSystemSection[] {
	const sections =
		input.groupingMode !== "action_grouping" ? groupEntriesByTaskStage(input) : groupEntriesByAction(input);
	return sections.map((section) => {
		const entriesWithAttention = section.entries.map((entryInProject) => ({
			...entryInProject,
			taskPinboardPinRevisitState: resolveTaskPinboardPinRevisitState(
				{
					pinnedToTaskPinboardAt: entryInProject.entry.pinnedToTaskPinboardAt ?? undefined,
					taskPinboardPinRevisitWithinMs: entryInProject.entry.taskPinboardPinRevisitWithinMs ?? undefined,
				},
				entryInProject.entry.lastOpenedByUserAt,
				input.nowMs,
			),
		}));
		if (section.id !== "pinned" && section.id !== "topics") {
			return {
				...section,
				entries: entriesWithAttention.map((entryInProject) =>
					attachPromptCacheWarmthEstimateWhenEligible(entryInProject, section.id, input),
				),
			};
		}
		const entryGroups =
			section.id === "topics"
				? buildTopicGroups(entriesWithAttention, input)
				: buildPinnedEntryGroups(entriesWithAttention);
		const entries = entryGroups.flatMap((group) => group.entries);
		return {
			...section,
			entries: entries.map((entryInProject) =>
				attachPromptCacheWarmthEstimateWhenEligible(entryInProject, section.id, input),
			),
			entryGroups: entryGroups.map((group) => ({
				...group,
				entries: group.entries.map((entryInProject) =>
					attachPromptCacheWarmthEstimateWhenEligible(entryInProject, section.id, input),
				),
			})),
		};
	});
}

export function findViewingSystemSection(
	sections: readonly ViewingSystemSection[],
	sectionId: ViewingSystemSectionId,
): ViewingSystemSection | undefined {
	return sections.find((section) => section.id === sectionId);
}
