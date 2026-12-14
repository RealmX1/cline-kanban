import { describe, expect, it } from "vitest";

import {
	deriveAwaitingUserTaskCount,
	deriveLiveAgentTaskCount,
} from "@/components/top-bar-project-switcher/project-switcher-session-activity-counts";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeInProgressTaskDetail,
	RuntimeProjectSummary,
} from "@/runtime/types";

function createSwitcherEntry(
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		agentId: "claude",
		createdAt: 1_000,
		lastOutputAt: 2_000,
		lastSubstantiveOutputAt: 2_000,
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		columnId: "in_progress",
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: 1_000,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		...overrides,
	};
}

function createInProgressTaskDetail(
	taskId: string,
	turnOwner: RuntimeInProgressTaskDetail["turnOwner"],
	liveness: RuntimeInProgressTaskDetail["liveness"],
): RuntimeInProgressTaskDetail {
	return {
		taskId,
		title: taskId,
		agentId: "claude",
		createdAt: 1_000,
		lastOutputAt: 2_000,
		lastSubstantiveOutputAt: 2_000,
		turnOwner,
		liveness,
	};
}

function createProject(overrides: Partial<RuntimeProjectSummary> = {}): RuntimeProjectSummary {
	return {
		id: "project-a",
		name: "alpha",
		path: "/repos/alpha",
		taskCounts: { backlog: 3, in_progress: 2, review: 4, validation: 1, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		...overrides,
	};
}

describe("deriveLiveAgentTaskCount", () => {
	it("counts only the tasks whose turn the agent currently holds", () => {
		const project = createProject({
			inProgressTaskDetails: [
				createInProgressTaskDetail("task-1", "agent", "live"),
				createInProgressTaskDetail("task-2", "agent", "starting"),
				createInProgressTaskDetail("task-3", "user", "live"),
				createInProgressTaskDetail("task-4", null, "exited"),
			],
		});
		expect(deriveLiveAgentTaskCount(project)).toBe(2);
	});

	it("reports zero for a project this runtime has never connected to", () => {
		expect(deriveLiveAgentTaskCount(createProject({ inProgressTaskDetails: [] }))).toBe(0);
	});

	it("优先按全列条目统一口径计数：纳入 Review/Validation 中仍在跑的任务，剔除打断/等待用户/搁置/已迁出", () => {
		const project = createProject({
			crossProjectTaskSwitcherEntries: [
				createSwitcherEntry("in-progress-live", { columnId: "in_progress", turnOwner: "agent", liveness: "live" }),
				createSwitcherEntry("validation-live", { columnId: "validation", turnOwner: "agent", liveness: "live" }),
				createSwitcherEntry("review-starting", { columnId: "review", turnOwner: "agent", liveness: "starting" }),
				createSwitcherEntry("parked-bg", {
					columnId: "in_progress",
					turnOwner: "agent",
					liveness: "live",
					isParkedAwaitingDispatchedBackgroundWork: true,
				}),
				createSwitcherEntry("retrying", { columnId: "in_progress", turnOwner: "agent", liveness: "retrying" }),
				createSwitcherEntry("interrupted", {
					columnId: "in_progress",
					turnOwner: "user",
					liveness: "interrupted",
					userTurnKind: "interrupted",
				}),
				createSwitcherEntry("error", {
					columnId: "in_progress",
					turnOwner: "user",
					liveness: "failed",
					userTurnKind: "error",
				}),
				createSwitcherEntry("shelved-live", {
					columnId: "in_progress",
					turnOwner: "agent",
					liveness: "live",
					taskShelvingState: { isShelved: true, lastChangedAt: 1_000 },
				}),
			],
		});
		expect(deriveLiveAgentTaskCount(project)).toBe(4);
	});
});

describe("deriveAwaitingUserTaskCount", () => {
	it("reads the overlay-applied review column count", () => {
		expect(deriveAwaitingUserTaskCount(createProject())).toBe(4);
	});
});
