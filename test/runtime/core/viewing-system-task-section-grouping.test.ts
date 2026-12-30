import { describe, expect, it } from "vitest";
import type { RuntimeCrossProjectTaskSwitcherEntry } from "../../../src/core/api-contract";
import {
	assignCrossProjectTaskSwitcherSections,
	type CrossProjectTaskSwitcherEntryInProject,
	isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser,
} from "../../../src/core/cross-project-recently-active-task-switcher-section-assignment";
import {
	findViewingSystemSection,
	groupViewingSystemEntries,
	resolveViewingSystemActivityWindowHorizonMs,
	resolveViewingSystemEffectiveExcludedWorkspaceIds,
	selectViewingSystemEntriesWithinScopeAndActivityWindow,
	type ViewingSystemGroupingMode,
	type ViewingSystemSection,
	type ViewingSystemTimeOrderedSectionOrderingMode,
} from "../../../src/core/viewing-system-task-section-grouping";

// 统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）：范围只过滤、分组只分区、时间窗只取景。
// 不变量：Action 分组与原切换面板的区归属逐项一致；Stage 分组每个非置顶条目恰好一个主分区，Pinned 只是副本；
// Shelved 与已迁出在两种分组里同一口径。

const NOW_MS = 10_000_000_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function makeEntry(
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		agentId: "claude",
		createdAt: 0,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: null,
		liveness: "none",
		columnId: "review",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: 0,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		lastMainAgentConversationModelRequestDispatchObservation: null,
		agentProcessStartedAt: null,
		...overrides,
	};
}

function inProject(
	workspaceId: string,
	entry: RuntimeCrossProjectTaskSwitcherEntry,
): CrossProjectTaskSwitcherEntryInProject {
	return { workspaceId, projectName: workspaceId, entry };
}

function progressAt(observedAtMs: number): RuntimeCrossProjectTaskSwitcherEntry["lastConversationProgressObservation"] {
	return { observedAtMs, evidenceKind: "agent_lifecycle_hook_event" };
}

function group(
	groupingMode: ViewingSystemGroupingMode,
	entriesInProjects: CrossProjectTaskSwitcherEntryInProject[],
	options: {
		orderingMode?: ViewingSystemTimeOrderedSectionOrderingMode;
		activityHorizonMs?: number | null;
	} = {},
): ViewingSystemSection[] {
	return groupViewingSystemEntries({
		groupingMode,
		entriesInProjects,
		nowMs: NOW_MS,
		activityHorizonMs: options.activityHorizonMs === undefined ? 7 * DAY_MS : options.activityHorizonMs,
		timeOrderedSectionOrderingMode: options.orderingMode ?? "most_recent_conversation_progress_only",
	});
}

function keysOf(sections: readonly ViewingSystemSection[], sectionId: ViewingSystemSection["id"]): string[] {
	return (
		findViewingSystemSection(sections, sectionId)?.entries.map(
			({ workspaceId, entry }) => `${workspaceId}:${entry.taskId}`,
		) ?? []
	);
}

const AGENT_RUNNING = { turnOwner: "agent", liveness: "live", userTurnKind: null } as const;
const USER_REVIEW_LIVE = { turnOwner: "user", liveness: "live", userTurnKind: "review" } as const;

it("旧 Backlog 卡首次启动等待目录信任时仍在默认时间窗内，且不显示缓存倒计时", () => {
	const pending = makeEntry("first", {
		...USER_REVIEW_LIVE,
		userTurnKind: "needs_input",
		startupBlocker: "claude_workspace_trust",
	});
	const entries = selectViewingSystemEntriesWithinScopeAndActivityWindow({
		entriesInProjects: [inProject("old", pending), inProject("old", makeEntry("review", USER_REVIEW_LIVE))],
		scopeWorkspaceIds: ["old"],
		excludedWorkspaceIds: [],
		activityHorizonStartAt: NOW_MS - 7 * DAY_MS,
	});
	expect(keysOf(group("action_grouping", entries), "interrupted")).toEqual(["old:first"]);
	expect(isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser(pending)).toBe(true);
});

it("本机与对端首次目录信任只改变 Action 归组，普通待答与 Review 保持原位", () => {
	const pending = { ...USER_REVIEW_LIVE, userTurnKind: "needs_input", taskDescriptionLastUpdatedAt: NOW_MS } as const;
	const entries = [
		...["local", "peer~project"].map((workspace) =>
			inProject(workspace, makeEntry("blocked", { ...pending, startupBlocker: "claude_workspace_trust" })),
		),
		inProject("local", makeEntry("normal", pending)),
		inProject("local", makeEntry("review", { ...pending, userTurnKind: "review" })),
	];
	const sections = group("action_grouping", entries);
	expect(keysOf(sections, "interrupted")).toEqual(["local:blocked", "peer~project:blocked"]);
	expect(keysOf(sections, "remaining")).toEqual(["local:normal", "local:review"]);
	expect(keysOf(group("task_stage_grouping", entries), "review")).toHaveLength(4);
});

function mixedFixture(): CrossProjectTaskSwitcherEntryInProject[] {
	return [
		inProject("ws-a", makeEntry("running", { ...AGENT_RUNNING, columnId: "in_progress" })),
		inProject(
			"ws-a",
			makeEntry("warm", {
				...USER_REVIEW_LIVE,
				columnId: "review",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: NOW_MS - MINUTE_MS,
					evidenceKind: "post_tool_use_hook_event",
				},
				lastConversationProgressObservation: progressAt(NOW_MS - MINUTE_MS),
			}),
		),
		inProject(
			"ws-b",
			makeEntry("validation", {
				columnId: "validation",
				lastConversationProgressObservation: progressAt(NOW_MS - 10 * MINUTE_MS),
			}),
		),
		inProject("ws-b", makeEntry("backlog-new", { columnId: "backlog", taskDescriptionLastUpdatedAt: NOW_MS - 1 })),
		inProject(
			"ws-a",
			makeEntry("backlog-old", { columnId: "backlog", taskDescriptionLastUpdatedAt: NOW_MS - DAY_MS }),
		),
		inProject(
			"ws-a",
			makeEntry("pinned-done", {
				columnId: "trash",
				pinnedToTaskPinboardAt: NOW_MS - 2 * MINUTE_MS,
				lastConversationProgressObservation: progressAt(NOW_MS - 3 * DAY_MS),
			}),
		),
		inProject(
			"ws-b",
			makeEntry("shelved-pinned", {
				columnId: "in_progress",
				pinnedToTaskPinboardAt: NOW_MS - MINUTE_MS,
				taskShelvingState: { isShelved: true, lastChangedAt: NOW_MS - 5 * MINUTE_MS },
			}),
		),
		// 同号任务在另一个项目：身份是 (workspaceId, taskId)，不串组。
		inProject(
			"ws-b",
			makeEntry("running", {
				columnId: "review",
				lastConversationProgressObservation: progressAt(NOW_MS - 2 * MINUTE_MS),
			}),
		),
	];
}

describe("Action 分组与原切换面板逐项一致", () => {
	it("分区成员与顺序和 assignCrossProjectTaskSwitcherSections 相同，另带独立的已迁出分区", () => {
		const entries = mixedFixture();
		const sections = group("action_grouping", entries);
		const legacy = assignCrossProjectTaskSwitcherSections({
			entriesInProjects: entries,
			nowMs: NOW_MS,
			remainingSectionOrderingMode: "most_recent_conversation_progress_only",
			remainingSectionActivityHorizonMs: 7 * DAY_MS,
		});
		const legacyKeys = (items: readonly CrossProjectTaskSwitcherEntryInProject[]) =>
			items.map(({ workspaceId, entry }) => `${workspaceId}:${entry.taskId}`);
		expect(sections.map(({ id }) => id)).toEqual([
			"pinned",
			"running",
			"waiting_automatic_recovery",
			"waiting_owned_background_work",
			"interrupted",
			"prompt_cache_warm",
			"remaining",
			"shelved",
			"peer_moved_out",
		]);
		expect(keysOf(sections, "pinned")).toEqual(legacyKeys(legacy.pinnedEntries));
		expect(keysOf(sections, "running")).toEqual(legacyKeys(legacy.runningEntries));
		expect(keysOf(sections, "interrupted")).toEqual(legacyKeys(legacy.interruptedEntries));
		expect(keysOf(sections, "prompt_cache_warm")).toEqual(legacyKeys(legacy.promptCacheWarmAwaitingUserEntries));
		expect(keysOf(sections, "remaining")).toEqual(legacyKeys(legacy.remainingSection.entries));
		expect(keysOf(sections, "shelved")).toEqual(legacyKeys(legacy.shelvedEntries));
		expect(findViewingSystemSection(sections, "pinned")?.membership).toBe("copy_of_main_rows");
	});

	it("工作中途打断进入独立 interrupted 分区而不进缓存仍热，且不影响 Stage 分区的真实阶段归属", () => {
		const interruptedEntry = inProject(
			"ws-a",
			makeEntry("mid-interrupted", {
				columnId: "in_progress",
				turnOwner: "user",
				liveness: "interrupted",
				userTurnKind: "interrupted",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: NOW_MS - MINUTE_MS,
					evidenceKind: "post_tool_use_hook_event",
				},
			}),
		);
		const errorEntry = inProject(
			"ws-a",
			makeEntry("mid-error", {
				columnId: "in_progress",
				turnOwner: "user",
				liveness: "failed",
				userTurnKind: "error",
				lastMainAgentConversationModelRequestDispatchObservation: {
					observedAtMs: NOW_MS - MINUTE_MS,
					evidenceKind: "post_tool_use_hook_event",
				},
			}),
		);
		const actionSections = group("action_grouping", [interruptedEntry, errorEntry]);
		expect(keysOf(actionSections, "interrupted").sort()).toEqual(["ws-a:mid-error", "ws-a:mid-interrupted"]);
		expect(keysOf(actionSections, "prompt_cache_warm")).toEqual([]);
		expect(keysOf(actionSections, "running")).toEqual([]);

		const stageSections = group("task_stage_grouping", [interruptedEntry, errorEntry]);
		expect(keysOf(stageSections, "in_progress").sort()).toEqual(["ws-a:mid-error", "ws-a:mid-interrupted"]);
	});
});

describe("Stage 分组", () => {
	it("每个非置顶条目恰好落在一个主分区；Pinned 是副本；搁置独占且优先于置顶与原 Stage", () => {
		const sections = group("task_stage_grouping", mixedFixture());
		expect(sections.map(({ id }) => id)).toEqual([
			"pinned",
			"backlog",
			"in_progress",
			"review",
			"validation",
			"trash",
			"shelved",
			"peer_moved_out",
		]);
		expect(keysOf(sections, "pinned")).toEqual(["ws-a:pinned-done"]);
		expect(keysOf(sections, "in_progress")).toEqual(["ws-a:running"]);
		expect(keysOf(sections, "review")).toEqual(["ws-a:warm", "ws-b:running"]);
		expect(keysOf(sections, "validation")).toEqual(["ws-b:validation"]);
		expect(keysOf(sections, "trash")).toEqual(["ws-a:pinned-done"]);
		expect(keysOf(sections, "shelved")).toEqual(["ws-b:shelved-pinned"]);
		const mainKeys = sections
			.filter(({ membership }) => membership === "main_exclusive")
			.flatMap(({ id }) => keysOf(sections, id));
		expect(new Set(mainKeys).size).toBe(mainKeys.length);
		expect(mainKeys).toHaveLength(mixedFixture().length);
	});

	it("阶段内默认按对话推进倒序；无推进记录的排末尾并按 Description 更新时间倒序（Backlog 自然落在这条规则里）", () => {
		const sections = group("task_stage_grouping", mixedFixture());
		expect(keysOf(sections, "backlog")).toEqual(["ws-b:backlog-new", "ws-a:backlog-old"]);
		const touchedOrdering = group(
			"task_stage_grouping",
			[
				inProject(
					"ws-a",
					makeEntry("progressed", {
						columnId: "review",
						lastConversationProgressObservation: progressAt(NOW_MS - 2 * MINUTE_MS),
					}),
				),
				inProject("ws-a", makeEntry("opened", { columnId: "review", lastOpenedByUserAt: NOW_MS - MINUTE_MS })),
			],
			{ orderingMode: "most_recently_touched_by_conversation_progress_or_user_open_or_description_edit" },
		);
		expect(keysOf(touchedOrdering, "review")).toEqual(["ws-a:opened", "ws-a:progressed"]);
		const progressOrdering = group("task_stage_grouping", [
			inProject(
				"ws-a",
				makeEntry("progressed", {
					columnId: "review",
					lastConversationProgressObservation: progressAt(NOW_MS - 2 * MINUTE_MS),
				}),
			),
			inProject("ws-a", makeEntry("opened", { columnId: "review", lastOpenedByUserAt: NOW_MS - MINUTE_MS })),
		]);
		expect(keysOf(progressOrdering, "review")).toEqual(["ws-a:progressed", "ws-a:opened"]);
	});

	it("缓存仍热按条目事实附上估计：Stage 分组的 Review 行同样带倒计时", () => {
		const sections = group("task_stage_grouping", mixedFixture());
		const warmEntry = findViewingSystemSection(sections, "review")?.entries.find(
			({ entry }) => entry.taskId === "warm",
		);
		expect(warmEntry?.promptCacheWarmthEstimate?.promptCacheExpectedExpiryAt).toBeGreaterThan(NOW_MS);
		const actionWarmEntry = findViewingSystemSection(group("action_grouping", mixedFixture()), "prompt_cache_warm")
			?.entries[0];
		expect(actionWarmEntry?.promptCacheWarmthEstimate).toEqual(warmEntry?.promptCacheWarmthEstimate);
	});

	it("已迁出的墓碑卡在两种分组里都只进「已迁出」，不进 Pinned、Shelved 或原 Stage", () => {
		const movedOut = inProject(
			"ws-a",
			makeEntry("moved-out", {
				columnId: "review",
				pinnedToTaskPinboardAt: 1,
				taskShelvingState: { isShelved: true, lastChangedAt: 1 },
				taskPeerInstanceOwnershipTransfer: {
					role: "releasing_to_peer_instance",
					claimId: "22222222-2222-4222-8222-222222222222",
					claimingPeerInstance: { persistentKanbanInstanceId: "m2instance01", displayName: "M2", grantId: "g" },
					phase: "released",
					busyStrategy: "wait_until_ready",
					requestedAtEpochMs: NOW_MS - MINUTE_MS,
					lastChangedAtEpochMs: NOW_MS - MINUTE_MS,
				},
			}),
		);
		for (const groupingMode of ["task_stage_grouping", "action_grouping"] as const) {
			const sections = group(groupingMode, [movedOut]);
			expect(keysOf(sections, "peer_moved_out")).toEqual(["ws-a:moved-out"]);
			for (const section of sections) {
				if (section.id !== "peer_moved_out") expect(section.entries).toEqual([]);
			}
		}
	});
});

describe("取景之后再分组时，已迁出推断仍看取景前的全部条目", () => {
	// 回归（RVF）：接续卡被项目 / 设备筛选或时间窗排除后，来源卡曾以普通卡回到原阶段。
	const M2_CLINE_KANBAN = "1eii4h8coplm~cline-kanban";
	const SOURCE_CREATED_AT = 1795460386585;
	const successor = inProject(
		"cline-kanban",
		makeEntry("d7ca0", {
			createdAt: 1796128746499,
			taskDescriptionLastUpdatedAt: NOW_MS - MINUTE_MS,
			taskPeerInstanceOwnershipTransfer: {
				role: "claimed_from_peer_instance",
				claimId: "33333333-3333-4333-8333-333333333333",
				sourcePeerInstance: { persistentKanbanInstanceId: "1eii4h8coplm", displayName: "M2" },
				sourceTask: {
					workspaceId: "cline-kanban",
					taskId: "d7ca0",
					taskIncarnationCreatedAtEpochMs: SOURCE_CREATED_AT,
				},
				phase: "active",
				claimInitiator: { initiatorKind: "web_ui_user" },
				lastChangedAtEpochMs: NOW_MS - MINUTE_MS,
			},
		}),
	);
	const staleSource = inProject(
		M2_CLINE_KANBAN,
		makeEntry("d7ca0", { createdAt: SOURCE_CREATED_AT, taskDescriptionLastUpdatedAt: NOW_MS - MINUTE_MS }),
	);

	it.each(["task_stage_grouping", "action_grouping"] as const)(
		"%s：隐藏接续卡所在设备后来源卡仍只在「已迁出」",
		(groupingMode) => {
			const allEntries = [successor, staleSource];
			const selected = selectViewingSystemEntriesWithinScopeAndActivityWindow({
				entriesInProjects: allEntries,
				scopeWorkspaceIds: ["cline-kanban", M2_CLINE_KANBAN],
				excludedWorkspaceIds: ["cline-kanban"],
				activityHorizonStartAt: null,
			});
			expect(selected).toEqual([staleSource]);
			const sections = groupViewingSystemEntries({
				groupingMode,
				entriesInProjects: selected,
				peerClaimSuccessorEvidenceEntriesInProjects: allEntries,
				nowMs: NOW_MS,
				activityHorizonMs: null,
				timeOrderedSectionOrderingMode: "most_recent_conversation_progress_only",
				localPersistentKanbanInstanceId: "wsbinstance0",
			});
			expect(keysOf(sections, "peer_moved_out")).toEqual([`${M2_CLINE_KANBAN}:d7ca0`]);
			for (const section of sections) {
				if (section.id !== "peer_moved_out") expect(section.entries).toEqual([]);
			}
		},
	);
});

describe("缓存倒计时只附给「等人回复」的条目", () => {
	const warmFacts = {
		...USER_REVIEW_LIVE,
		columnId: "review",
		lastMainAgentConversationModelRequestDispatchObservation: {
			observedAtMs: NOW_MS - MINUTE_MS,
			evidenceKind: "post_tool_use_hook_event",
		},
	} as const;

	it.each(["task_stage_grouping", "action_grouping"] as const)(
		"%s：搁置、自动恢复等待与所属后台工作等待的条目不带倒计时，普通的照常带",
		(groupingMode) => {
			const sections = group(groupingMode, [
				inProject("ws-a", makeEntry("warm", warmFacts)),
				inProject(
					"ws-a",
					makeEntry("shelved", { ...warmFacts, taskShelvingState: { isShelved: true, lastChangedAt: NOW_MS } }),
				),
				inProject("ws-a", makeEntry("retrying", { ...warmFacts, liveness: "retrying" })),
				inProject(
					"ws-a",
					makeEntry("owned-background", {
						...warmFacts,
						ownedBackgroundWorkWaitingStatus: "waiting_for_result_continuation",
					}),
				),
			]);
			const estimateByTaskId = new Map(
				sections
					.flatMap((section) => section.entries)
					.map(({ entry, promptCacheWarmthEstimate }) => [entry.taskId, promptCacheWarmthEstimate]),
			);
			expect(estimateByTaskId.get("warm")).toBeDefined();
			expect(estimateByTaskId.get("shelved")).toBeUndefined();
			expect(estimateByTaskId.get("retrying")).toBeUndefined();
			expect(estimateByTaskId.get("owned-background")).toBeUndefined();
		},
	);
});

describe("取景：范围、排除集与时间窗", () => {
	const entries = [
		inProject("ws-a", makeEntry("recent", { lastOpenedByUserAt: NOW_MS - DAY_MS })),
		inProject("ws-a", makeEntry("old", { lastOpenedByUserAt: NOW_MS - 20 * DAY_MS })),
		inProject("ws-a", makeEntry("old-pinned", { pinnedToTaskPinboardAt: 1, lastOpenedByUserAt: 1 })),
		inProject("ws-b", makeEntry("other-project", { lastOpenedByUserAt: NOW_MS - DAY_MS })),
	];
	const select = (options: {
		scopeWorkspaceIds?: readonly string[];
		excludedWorkspaceIds?: readonly string[];
		activityHorizonStartAt?: number | null;
	}) =>
		selectViewingSystemEntriesWithinScopeAndActivityWindow({
			entriesInProjects: entries,
			scopeWorkspaceIds: options.scopeWorkspaceIds ?? ["ws-a", "ws-b"],
			excludedWorkspaceIds: options.excludedWorkspaceIds ?? [],
			activityHorizonStartAt:
				options.activityHorizonStartAt === undefined ? NOW_MS - 7 * DAY_MS : options.activityHorizonStartAt,
		}).map(({ workspaceId, entry }) => `${workspaceId}:${entry.taskId}`);

	it("范围只留成员项目；时间窗沿用广播取景判据（置顶无条件进入），「全部」不截取", () => {
		expect(select({ scopeWorkspaceIds: ["ws-a"] })).toEqual(["ws-a:recent", "ws-a:old-pinned"]);
		expect(select({ activityHorizonStartAt: null })).toHaveLength(4);
		expect(resolveViewingSystemActivityWindowHorizonMs("all_time")).toBeNull();
		expect(resolveViewingSystemActivityWindowHorizonMs("last_30_days")).toBe(30 * DAY_MS);
	});

	it("排除集只排除范围内成员；会把范围内成员全部排除时整体忽略", () => {
		expect(select({ excludedWorkspaceIds: ["ws-b"] })).toEqual(["ws-a:recent", "ws-a:old-pinned"]);
		expect(select({ scopeWorkspaceIds: ["ws-b"], excludedWorkspaceIds: ["ws-b"] })).toEqual(["ws-b:other-project"]);
		expect([...resolveViewingSystemEffectiveExcludedWorkspaceIds(["ws-a", "ws-b"], ["ws-b", "stale"])]).toEqual([
			"ws-b",
		]);
		expect([...resolveViewingSystemEffectiveExcludedWorkspaceIds(["ws-a"], ["ws-a"])]).toEqual([]);
	});
});

describe("Pinned 的 revisit 与 Initiative 分组", () => {
	const initiativeA = "11111111-1111-4111-8111-111111111111";
	const initiativeB = "22222222-2222-4222-8222-222222222222";
	const summary = (initiativeId: string, title: string) => ({
		initiativeId,
		availability: "available" as const,
		title,
		isArchived: false,
	});

	it("到期任务不消失并优先，Initiative 按最早到期排序，打开后重新计时", () => {
		const sections = group("action_grouping", [
			inProject(
				"ws-a",
				makeEntry("due-later", {
					pinnedToTaskPinboardAt: NOW_MS - 10 * DAY_MS,
					taskPinboardPinRevisitWithinMs: 259_200_000,
					lastOpenedByUserAt: NOW_MS - 5 * DAY_MS,
					taskInitiative: summary(initiativeA, "Alpha"),
				}),
			),
			inProject(
				"ws-a",
				makeEntry("due-earlier", {
					pinnedToTaskPinboardAt: NOW_MS - 10 * DAY_MS,
					taskPinboardPinRevisitWithinMs: 259_200_000,
					lastOpenedByUserAt: NOW_MS - 8 * DAY_MS,
					taskInitiative: summary(initiativeB, "Beta"),
				}),
			),
			inProject(
				"ws-b",
				makeEntry("fresh", {
					pinnedToTaskPinboardAt: NOW_MS - DAY_MS,
					taskPinboardPinRevisitWithinMs: 259_200_000,
					lastOpenedByUserAt: NOW_MS - 2 * DAY_MS,
					taskInitiative: summary(initiativeA, "Alpha"),
				}),
			),
		]);
		expect(keysOf(sections, "pinned")).toEqual(["ws-a:due-earlier", "ws-a:due-later", "ws-b:fresh"]);
		const groups = findViewingSystemSection(sections, "pinned")?.entryGroups;
		expect(groups?.map((group) => [group.title, group.dueEntryCount])).toEqual([
			["Beta", 1],
			["Alpha", 1],
		]);
		const fresh = groups?.[1]?.entries.find(({ entry }) => entry.taskId === "fresh");
		expect(fresh?.taskPinboardPinRevisitState).toMatchObject({
			lastAttentionAt: NOW_MS - DAY_MS,
			isDue: false,
		});
	});

	it("旧置顶保持永久关注；无归属与不可用 Initiative 不混为一组", () => {
		const sections = group("task_stage_grouping", [
			inProject("ws-a", makeEntry("legacy", { pinnedToTaskPinboardAt: 1 })),
			inProject(
				"ws-a",
				makeEntry("unknown", {
					pinnedToTaskPinboardAt: 2,
					taskInitiative: {
						initiativeId: initiativeA,
						availability: "unavailable",
						title: null,
						isArchived: null,
					},
				}),
			),
		]);
		const pinned = findViewingSystemSection(sections, "pinned");
		expect(pinned?.entries[0]?.taskPinboardPinRevisitState).toBeNull();
		expect(pinned?.entryGroups?.map((group) => group.id)).toEqual([`initiative:${initiativeA}`, "no_initiative"]);
		expect(pinned?.entryGroups?.[0]?.title).toContain("Unavailable initiative");
	});
});
describe("按工作话题分组", () => {
	it("跨阶段跨项目仅保留一个主行，Pinned 单独复制，未归组置底", () => {
		const input = [
			inProject("a", makeEntry("a", { pinnedToTaskPinboardAt: 1 })),
			inProject("b", makeEntry("b", { columnId: "trash", lastConversationProgressObservation: progressAt(20) })),
			inProject("b", makeEntry("c", { lastConversationProgressObservation: progressAt(30) })),
			inProject("b", makeEntry("d", { lastConversationProgressObservation: progressAt(40) })),
		];
		const sections = groupViewingSystemEntries({
			groupingMode: "topic_grouping",
			nowMs: NOW_MS,
			entriesInProjects: input,
			activityHorizonMs: null,
			timeOrderedSectionOrderingMode: "most_recent_conversation_progress_only",
			topicForEntry: ({ entry }) =>
				entry.taskId === "d" ? undefined : { id: entry.taskId === "c" ? "y" : "x", title: "工作线" },
		});
		expect(keysOf(sections, "topics")).toEqual(["b:c", "b:b", "a:a", "b:d"]);
		expect(keysOf(sections, "pinned")).toEqual(["a:a"]);
		expect(findViewingSystemSection(sections, "topics")?.entryGroups?.map((g) => g.id)).toEqual([
			"y",
			"x",
			"unassigned",
		]);
	});
});
