import type { CrossProjectTaskSwitcherEntryInProject } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import {
	groupViewingSystemEntries,
	type ViewingSystemGroupingMode,
	type ViewingSystemSectionId,
} from "@runtime-viewing-system-task-section-grouping";
import { describe, expect, it } from "vitest";

import type { RuntimeCrossProjectTaskSwitcherEntry } from "@/runtime/types";
import {
	collectViewingSystemEntriesNeedingWorktreeGitMetadata,
	collectViewingSystemFocusViewAdjacentTaskNavigationCandidates,
	collectVisibleViewingSystemSectionEntries,
	doesViewingSystemRowOpenBacklogTaskEditor,
	findViewingSystemFocusedTaskSourceSectionId,
	isViewingSystemSectionListingRows,
	isViewingSystemSectionRendered,
	openViewingSystemRowAsFocusedTask,
	type ViewingSystemSectionVisibility,
} from "@/state/viewing-system-visible-section-rows";

const NOW_MS = Date.UTC(2026, 11, 1, 8, 0, 0);

function entryInProject(
	workspaceId: string,
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): CrossProjectTaskSwitcherEntryInProject {
	return {
		workspaceId,
		projectName: workspaceId,
		entry: {
			taskId,
			title: taskId,
			agentId: "claude",
			createdAt: NOW_MS - 60 * 60_000,
			lastOutputAt: null,
			lastSubstantiveOutputAt: null,
			agentResponseGenerationStopped: null,
			lastConversationProgressObservation: null,
			turnOwner: null,
			liveness: "none",
			columnId: "review",
			userTurnKind: null,
			isParkedAwaitingDispatchedBackgroundWork: false,
			taskDescriptionLastUpdatedAt: NOW_MS - 60_000,
			lastOpenedByUserAt: null,
			pinnedToTaskPinboardAt: null,
			taskPinboardPinReason: null,
			...overrides,
		},
	};
}

function sectionsOf(groupingMode: ViewingSystemGroupingMode, entries: CrossProjectTaskSwitcherEntryInProject[]) {
	return groupViewingSystemEntries({
		groupingMode,
		entriesInProjects: entries,
		nowMs: NOW_MS,
		activityHorizonMs: null,
		timeOrderedSectionOrderingMode: "most_recent_conversation_progress_only",
	});
}

function visibility(
	expandedSectionIds: readonly ViewingSystemSectionId[],
	showsAllPinnedEntries = false,
): ViewingSystemSectionVisibility {
	return { isSectionExpanded: (sectionId) => expandedSectionIds.includes(sectionId), showsAllPinnedEntries };
}

const keyOf = ({ workspaceId, entry }: CrossProjectTaskSwitcherEntryInProject) => `${workspaceId}:${entry.taskId}`;

describe("统一任务视图的可见行判据", () => {
	it("空分区按呈现声明隐藏：Pinned / 已迁出空时不渲染，阶段分区空时仍渲染", () => {
		const sections = sectionsOf("task_stage_grouping", []);
		const rendered = sections.filter(isViewingSystemSectionRendered).map((section) => section.id);
		expect(rendered).toEqual(["backlog", "in_progress", "review", "validation", "trash", "shelved"]);
	});

	it("首页列：Pinned / Running 常显；可折叠的阶段分区按展开态", () => {
		const collapsed = visibility([]);
		const home = "section_column_on_board_scope_all_projects_home_page" as const;
		expect(isViewingSystemSectionListingRows("pinned", collapsed, home)).toBe(true);
		expect(isViewingSystemSectionListingRows("running", collapsed, home)).toBe(true);
		expect(isViewingSystemSectionListingRows("review", collapsed, home)).toBe(false);
		expect(isViewingSystemSectionListingRows("waiting_automatic_recovery", collapsed, home)).toBe(true);
		const stacked = "stacked_section_in_focus_view_left_column_panel" as const;
		expect(isViewingSystemSectionListingRows("running", collapsed, stacked)).toBe(false);
		expect(isViewingSystemSectionListingRows("running", visibility(["running"]), stacked)).toBe(true);
	});

	it("Focus View 的 Pinned 只露前 5 条；收起的分区仍保留焦点行", () => {
		const pinned = Array.from({ length: 7 }, (_, index) =>
			entryInProject("ws", `p${index}`, { pinnedToTaskPinboardAt: NOW_MS - index }),
		);
		const stacked = "stacked_section_in_focus_view_left_column_panel" as const;
		expect(
			collectVisibleViewingSystemSectionEntries("pinned", pinned, visibility(["pinned"]), stacked, null),
		).toHaveLength(5);
		expect(
			collectVisibleViewingSystemSectionEntries("pinned", pinned, visibility(["pinned"], true), stacked, null),
		).toHaveLength(7);
		const review = [entryInProject("ws", "a"), entryInProject("ws", "b")];
		expect(
			collectVisibleViewingSystemSectionEntries("review", review, visibility([]), stacked, {
				entryKey: "ws:b",
				sectionId: "review",
			}).map(keyOf),
		).toEqual(["ws:b"]);
	});

	it.each(["task_stage_grouping", "action_grouping"] as const)(
		"%s：焦点定位以主分区优先于 Pinned 副本；相邻导航候选按显示顺序、副本不重复、普通 Backlog 不参与",
		(groupingMode) => {
			const sections = sectionsOf(groupingMode, [
				entryInProject("ws-a", "pinned-review", { pinnedToTaskPinboardAt: NOW_MS - 1 }),
				entryInProject("ws-b", "pinned-review"),
				entryInProject("ws-a", "plain-backlog", { columnId: "backlog" }),
				// 正在启动的 Backlog 卡点开的是启动详情，也是导航目标（与行点击同一判据）。
				entryInProject("ws-a", "starting-backlog", {
					columnId: "backlog",
					taskEditorCreationAgentStartupProgress: {
						workspaceId: "ws-a",
						taskId: "starting-backlog",
						taskIncarnationCreatedAtEpochMs: NOW_MS - 60 * 60_000,
						cardPersisted: true,
						startRequested: true,
						startCompleted: false,
						phase: "starting_agent",
					} as RuntimeCrossProjectTaskSwitcherEntry["taskEditorCreationAgentStartupProgress"],
				}),
				entryInProject("ws-a", "shelved-backlog", {
					columnId: "backlog",
					taskShelvingState: { isShelved: true, lastChangedAt: NOW_MS - 1 },
				}),
			]);
			const mainSectionId = findViewingSystemFocusedTaskSourceSectionId(sections, "ws-a:pinned-review");
			expect(mainSectionId).not.toBe("pinned");
			const expandedEverything = visibility(sections.map((section) => section.id));
			const candidates = collectViewingSystemFocusViewAdjacentTaskNavigationCandidates({
				sections,
				visibility: expandedEverything,
				focusedTaskInProject: { workspaceId: "ws-a", taskId: "pinned-review" },
			}).map(keyOf);
			expect(candidates.filter((key) => key === "ws-a:pinned-review")).toHaveLength(1);
			expect(candidates).toContain("ws-b:pinned-review");
			expect(candidates).toContain("ws-a:shelved-backlog");
			expect(candidates).not.toContain("ws-a:plain-backlog");
			expect(candidates).toContain("ws-a:starting-backlog");
			// 搁置分区在最后。
			expect(candidates.at(-1)).toBe("ws-a:shelved-backlog");
		},
	);

	it("行打开什么：普通 Backlog 开编辑器；「已迁出」分区里的卡（含条目上还没写 released 的推断来源卡）打开只读详情", () => {
		// 回归（RVF 第二轮）：由接续卡推断进「已迁出」的来源卡，条目与整板上都还不是 released，曾按普通 Backlog 卡
		// 打开编辑器。
		const inferredSource = entryInProject("ws", "inferred-source", { columnId: "backlog" });
		expect(doesViewingSystemRowOpenBacklogTaskEditor(inferredSource)).toBe(true);
		expect(doesViewingSystemRowOpenBacklogTaskEditor(inferredSource, "backlog")).toBe(true);
		expect(doesViewingSystemRowOpenBacklogTaskEditor(inferredSource, "peer_moved_out")).toBe(false);
		const opened: unknown[][] = [];
		const open = (...args: unknown[]) => {
			opened.push(args);
		};
		openViewingSystemRowAsFocusedTask(open, inferredSource, "peer_moved_out");
		openViewingSystemRowAsFocusedTask(open, entryInProject("ws", "review"), "review");
		const starting = entryInProject("ws", "starting", {
			columnId: "backlog",
			taskEditorCreationAgentStartupProgress: {
				workspaceId: "ws",
				taskId: "starting",
				taskIncarnationCreatedAtEpochMs: NOW_MS - 60 * 60_000,
				cardPersisted: true,
				startRequested: true,
				startCompleted: false,
				phase: "starting_agent",
			} as RuntimeCrossProjectTaskSwitcherEntry["taskEditorCreationAgentStartupProgress"],
		});
		openViewingSystemRowAsFocusedTask(open, starting, "backlog");
		expect(opened).toEqual([
			["ws", "inferred-source", NOW_MS - 60 * 60_000, "read_only_task_detail"],
			["ws", "review"],
			["ws", "starting", NOW_MS - 60 * 60_000, "agent_startup_detail"],
		]);
	});

	it("需要 git 元数据的行：只取列出行的分区，按 (workspace, task) 去重，跳过已迁出", () => {
		const sections = sectionsOf("task_stage_grouping", [
			entryInProject("ws", "pinned", { pinnedToTaskPinboardAt: NOW_MS - 1 }),
			entryInProject("ws", "done", { columnId: "trash" }),
			entryInProject("ws", "validation", { columnId: "validation" }),
		]);
		const home = "section_column_on_board_scope_all_projects_home_page" as const;
		expect(
			collectViewingSystemEntriesNeedingWorktreeGitMetadata(sections, visibility(["review"]), home).map(keyOf),
		).toEqual(["ws:pinned"]);
		expect(
			collectViewingSystemEntriesNeedingWorktreeGitMetadata(sections, visibility(["review", "trash"]), home).map(
				keyOf,
			),
		).toEqual(["ws:pinned", "ws:done"]);
	});

	it("需要 git 元数据的行只取已渲染的行；「只看有改动」的候选即使分区收起也并入", () => {
		// 回归（RVF）：「全部」时间窗下展开大分区时，曾每 5 秒查询分区里全部几百张卡。
		const reviews = Array.from({ length: 6 }, (_, index) =>
			entryInProject("ws", `r${index}`, {
				lastConversationProgressObservation: {
					observedAtMs: NOW_MS - index,
					evidenceKind: "agent_lifecycle_hook_event",
				},
			}),
		);
		const sections = sectionsOf("task_stage_grouping", reviews);
		const home = "section_column_on_board_scope_all_projects_home_page" as const;
		expect(
			collectViewingSystemEntriesNeedingWorktreeGitMetadata(sections, visibility(["review"]), home, {
				renderedRowCountBySectionId: new Map([["review", 2]]),
			}).map(keyOf),
		).toEqual(["ws:r0", "ws:r1"]);
		const filterCandidate = entryInProject("ws", "recent-candidate", { columnId: "validation" });
		expect(
			collectViewingSystemEntriesNeedingWorktreeGitMetadata(sections, visibility([]), home, {
				additionalCandidateEntries: [filterCandidate],
			}).map(keyOf),
		).toEqual(["ws:recent-candidate"]);
	});
});
