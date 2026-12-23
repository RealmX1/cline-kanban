import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
	isCrossProjectTaskSwitcherEntryPreparingAgentStartup,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import type {
	ViewingSystemSection,
	ViewingSystemSectionEntry,
	ViewingSystemSectionId,
} from "@runtime-viewing-system-task-section-grouping";
import { VIEWING_SYSTEM_SECTION_PRESENTATION } from "@/data/viewing-system-section-presentation";

/**
 * 统一任务视图的「哪些行此刻可见」：渲染、键盘相邻导航、焦点定位、git 元数据轮询共用这一份判据
 * （滚出视口的行仍然属于列表）。只读分区字段与呈现声明，不按范围或分组分支。
 */

/**
 * 点这一行打开的是 Backlog 编辑器（而不是 Focus View 详情）：普通的 Backlog 卡。搁置的、已迁出的墓碑卡（只读）
 * 与正在启动的卡都打开详情。行点击、Alt+↑/↓ 相邻导航与移入 Validation 后的邻项接续共用这一判据：
 * 打开编辑器的行不是 Focus View 的导航目标。
 */
export function doesViewingSystemRowOpenBacklogTaskEditor(
	{ workspaceId, entry }: CrossProjectTaskSwitcherEntryInProject,
	sectionId?: ViewingSystemSectionId,
): boolean {
	return (
		entry.columnId === "backlog" &&
		!entry.backlogTaskHasLaunchHistory &&
		// 「已迁出」分区里的卡都是只读墓碑：包括由接续卡推断、条目上还没写 released 的来源卡。
		sectionId !== "peer_moved_out" &&
		!entry.taskShelvingState?.isShelved &&
		!isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry) &&
		!isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId)
	);
}

/**
 * 把统一任务视图里的一行作为 Focus View 的焦点打开（不是编辑器的行）：正在启动的卡打开启动详情（带代次），其余
 * 打开详情；从「已迁出」分区打开的标明只读详情，打开入口不再按整板上的 Backlog 卡开编辑器。行点击、Alt+↑/↓ 与
 * 移入 Validation 后的邻项接续共用它，三处打开同一种详情。
 */
export function openViewingSystemRowAsFocusedTask(
	onOpenTaskInProject: ViewingSystemRowTaskOpener,
	{ workspaceId, entry }: CrossProjectTaskSwitcherEntryInProject,
	sectionId: ViewingSystemSectionId | null,
): void {
	if (isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId))
		onOpenTaskInProject(workspaceId, entry.taskId, entry.createdAt, "agent_startup_detail");
	else if (sectionId === "peer_moved_out" || isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry))
		onOpenTaskInProject(workspaceId, entry.taskId, entry.createdAt, "read_only_task_detail");
	else onOpenTaskInProject(workspaceId, entry.taskId);
}

export type ViewingSystemRowTaskOpener = (
	workspaceId: string,
	taskId: string,
	expectedTaskIncarnationCreatedAtEpochMs?: number,
	taskOpenIntent?: "agent_startup_detail" | "read_only_task_detail",
) => void;

export type ViewingSystemSectionBlockPresentation =
	| "stacked_section_in_focus_view_left_column_panel"
	| "section_column_on_board_scope_all_projects_home_page";

export interface ViewingSystemSectionVisibility {
	collapsedTopicEntries?: ReadonlySet<string>;
	isSectionExpanded: (sectionId: ViewingSystemSectionId) => boolean;
	showsAllPinnedEntries: boolean;
}

export interface ViewingSystemFocusedTaskRowToKeepMounted {
	entryKey: string;
	sectionId: ViewingSystemSectionId;
}

/** 分区在这种呈现下是否渲染（空分区按声明隐藏）。 */
export function isViewingSystemSectionRendered(section: ViewingSystemSection): boolean {
	return section.entries.length > 0 || !VIEWING_SYSTEM_SECTION_PRESENTATION[section.id].hiddenWhenEmpty;
}

/** 这一分区在这种呈现下是否列出行（不可折叠、首页常显或已展开）。 */
export function isViewingSystemSectionListingRows(
	sectionId: ViewingSystemSectionId,
	visibility: ViewingSystemSectionVisibility,
	presentation: ViewingSystemSectionBlockPresentation,
): boolean {
	const sectionPresentation = VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId];
	if (!sectionPresentation.isCollapsible) return true;
	if (
		presentation === "section_column_on_board_scope_all_projects_home_page" &&
		sectionPresentation.alwaysListsRowsInHomePageColumn
	) {
		return true;
	}
	return visibility.isSectionExpanded(sectionId);
}

export function collectVisibleViewingSystemSectionEntries<T extends CrossProjectTaskSwitcherEntryInProject>(
	sectionId: ViewingSystemSectionId,
	entries: readonly T[],
	visibility: ViewingSystemSectionVisibility,
	presentation: ViewingSystemSectionBlockPresentation,
	focusedTaskRowToKeepMounted: ViewingSystemFocusedTaskRowToKeepMounted | null | undefined,
): T[] {
	const isListingRows = isViewingSystemSectionListingRows(sectionId, visibility, presentation);
	const previewRowLimit =
		presentation === "stacked_section_in_focus_view_left_column_panel" && !visibility.showsAllPinnedEntries
			? VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId].previewRowLimitInFocusView
			: undefined;
	return entries.filter(({ workspaceId, entry }, index) => {
		const isFocusedRow =
			presentation === "stacked_section_in_focus_view_left_column_panel" &&
			focusedTaskRowToKeepMounted?.sectionId === sectionId &&
			focusedTaskRowToKeepMounted.entryKey === buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId);
		if (isFocusedRow) return true;
		if (
			sectionId === "topics" &&
			visibility.collapsedTopicEntries?.has(buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId))
		)
			return false;
		if (!isListingRows) return false;
		return previewRowLimit === undefined || index < previewRowLimit;
	});
}

/** 焦点任务所在的分区：主分区优先于 Pinned 副本，导航和焦点卡几何共用同一定位源。 */
export function findViewingSystemFocusedTaskSourceSectionId(
	sections: readonly ViewingSystemSection[],
	focusedTaskEntryKey: string | null,
): ViewingSystemSectionId | null {
	if (!focusedTaskEntryKey) return null;
	const matches = ({ workspaceId, entry }: CrossProjectTaskSwitcherEntryInProject) =>
		buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId) === focusedTaskEntryKey;
	const mainSection = sections.find(
		(section) => section.membership === "main_exclusive" && section.entries.some(matches),
	);
	if (mainSection) return mainSection.id;
	return sections.find((section) => section.entries.some(matches))?.id ?? null;
}

export function findViewingSystemSectionEntry(
	sections: readonly ViewingSystemSection[],
	sectionId: ViewingSystemSectionId | null,
	entryKey: string | null,
): ViewingSystemSectionEntry | undefined {
	if (!sectionId || !entryKey) return undefined;
	return sections
		.find((section) => section.id === sectionId)
		?.entries.find(
			({ workspaceId, entry }) => buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId) === entryKey,
		);
}

/**
 * Focus View 里 Alt+↑/↓ 的相邻任务候选：按显示顺序排列的可见行。Pinned 副本在主行也可见时不重复；
 * 普通 Backlog 行打开的是编辑器而不是 Focus View，不作为候选。
 */
export function collectViewingSystemFocusViewAdjacentTaskNavigationCandidates({
	sections,
	visibility,
	focusedTaskInProject,
}: {
	sections: readonly ViewingSystemSection[];
	visibility: ViewingSystemSectionVisibility;
	focusedTaskInProject: { workspaceId: string; taskId: string };
}): CrossProjectTaskSwitcherEntryInProject[] {
	const focusedEntryKey = buildCrossProjectTaskSwitcherEntryKey(
		focusedTaskInProject.workspaceId,
		focusedTaskInProject.taskId,
	);
	const focusedSectionId = findViewingSystemFocusedTaskSourceSectionId(sections, focusedEntryKey);
	const focusedRow = focusedSectionId ? { entryKey: focusedEntryKey, sectionId: focusedSectionId } : null;
	const visibleEntriesOf = (section: ViewingSystemSection) =>
		isViewingSystemSectionRendered(section)
			? collectVisibleViewingSystemSectionEntries(
					section.id,
					section.entries,
					visibility,
					"stacked_section_in_focus_view_left_column_panel",
					focusedRow,
				)
			: [];
	const visibleRowsOf = (membership: ViewingSystemSection["membership"]) =>
		sections
			.filter((section) => section.membership === membership)
			.flatMap((section) => visibleEntriesOf(section).map((entryInProject) => ({ entryInProject, section })));
	const mainSectionRows = visibleRowsOf("main_exclusive");
	const mainSectionEntryKeys = new Set(
		mainSectionRows.map(({ entryInProject: { workspaceId, entry } }) =>
			buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId),
		),
	);
	const copyRows = visibleRowsOf("copy_of_main_rows").filter(
		({ entryInProject: { workspaceId, entry } }) =>
			!mainSectionEntryKeys.has(buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId)),
	);
	return [...copyRows, ...mainSectionRows]
		.filter(({ entryInProject, section }) => !doesViewingSystemRowOpenBacklogTaskEditor(entryInProject, section.id))
		.map(({ entryInProject }) => entryInProject);
}

// 分区块渐进渲染的首批行数（之后滚到底再分批追加）。git 元数据轮询在分区块报告实际渲染行数之前按它估计。
export const VIEWING_SYSTEM_SECTION_INITIAL_RENDERED_ROW_COUNT = 40;

/**
 * 需要 git 元数据的行：此刻列出行的分区里**已经渲染出来**的行（渐进渲染尚未追加的不轮询，「全部」时间窗下
 * 展开的大分区不会每 5 秒把几百张卡都查一遍），已迁出的只读墓碑卡除外；另加调用方指定的整组候选（Recent 的
 * 「只看有改动」筛选开着时，它的全部候选都要有元数据才能判定，分区收起也一样）。
 */
export function collectViewingSystemEntriesNeedingWorktreeGitMetadata(
	sections: readonly ViewingSystemSection[],
	visibility: ViewingSystemSectionVisibility,
	presentation: ViewingSystemSectionBlockPresentation,
	options: {
		renderedRowCountBySectionId?: ReadonlyMap<ViewingSystemSectionId, number>;
		additionalCandidateEntries?: readonly CrossProjectTaskSwitcherEntryInProject[];
	} = {},
): CrossProjectTaskSwitcherEntryInProject[] {
	const seenEntryKeys = new Set<string>();
	const entries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const add = (entryInProject: CrossProjectTaskSwitcherEntryInProject) => {
		const entryKey = buildCrossProjectTaskSwitcherEntryKey(entryInProject.workspaceId, entryInProject.entry.taskId);
		if (seenEntryKeys.has(entryKey)) return;
		seenEntryKeys.add(entryKey);
		entries.push(entryInProject);
	};
	for (const section of sections) {
		if (section.id === "peer_moved_out") continue;
		if (!isViewingSystemSectionListingRows(section.id, visibility, presentation)) continue;
		const renderedRowCount =
			options.renderedRowCountBySectionId?.get(section.id) ?? VIEWING_SYSTEM_SECTION_INITIAL_RENDERED_ROW_COUNT;
		collectVisibleViewingSystemSectionEntries(section.id, section.entries, visibility, presentation, null)
			.slice(0, renderedRowCount)
			.forEach(add);
	}
	for (const entryInProject of options.additionalCandidateEntries ?? []) {
		if (!isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entryInProject.entry)) add(entryInProject);
	}
	return entries;
}
