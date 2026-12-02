import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SameRepositoryMemberBoardSnapshot } from "@/hooks/use-same-repository-member-boards-read-from-runtime";
import type { SelectedBoardOrSingleProjectScope } from "@/hooks/use-selected-board-or-single-project-scope";
import { useViewingSystemEntriesProjectedFromBoardsHeldInBrowser } from "@/hooks/use-viewing-system-entry-source";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeProjectSummary } from "@/runtime/types";
import type { BoardCard, BoardData } from "@/types";

interface MemberToRead {
	workspaceId: string;
	isOnAnotherKanbanInstance: boolean;
	isReadable: boolean;
	changeHint: string;
}

const memberBoardReads = vi.hoisted(() => ({
	lastInput: null as { siblingMembers: readonly MemberToRead[]; enabled: boolean } | null,
	snapshotsByWorkspaceId: new Map<string, SameRepositoryMemberBoardSnapshot>(),
}));
vi.mock("@/hooks/use-same-repository-member-boards-read-from-runtime", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("@/hooks/use-same-repository-member-boards-read-from-runtime")>();
	return {
		...original,
		useSameRepositoryMemberBoardsReadFromRuntime: (input: {
			siblingMembers: readonly MemberToRead[];
			enabled: boolean;
		}) => {
			memberBoardReads.lastInput = input;
			return { snapshotsByWorkspaceId: memberBoardReads.snapshotsByWorkspaceId, readStatusByWorkspaceId: new Map() };
		},
	};
});

const ORIGIN = "git@github.com:org/shared.git";

function card(id: string, overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id,
		title: `Title ${id}`,
		prompt: id,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 2,
		...overrides,
	};
}

function board(reviewCards: BoardCard[]): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: reviewCards },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

function catalogEntry(taskId: string, lastOpenedByUserAt: number | null): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: `Catalog ${taskId}`,
		agentId: "claude",
		createdAt: 1,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: null,
		liveness: "none",
		columnId: "review",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: 1,
		lastOpenedByUserAt,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
	};
}

function project(
	id: string,
	overrides: Partial<RuntimeProjectSummary> = {},
	entries: RuntimeCrossProjectTaskSwitcherEntry[] = [],
): RuntimeProjectSummary {
	return {
		id,
		path: `/repos/${id}`,
		name: id,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: entries,
		gitRemoteOriginUrl: ORIGIN,
		...overrides,
	};
}

function peer(persistentKanbanInstanceId: string, reachabilityStatus: "reachable" | "access_denied" = "reachable") {
	return {
		persistentKanbanInstanceId,
		displayName: persistentKanbanInstanceId,
		reachabilityStatus,
		lastSuccessfulReadAtEpochMs: 1,
	};
}

describe("统一任务视图的数据源层：浏览器持有整板的远端项目", () => {
	let root: Root;
	let result: ReturnType<typeof useViewingSystemEntriesProjectedFromBoardsHeldInBrowser>;
	let selectedScope: SelectedBoardOrSingleProjectScope;
	let projects: RuntimeProjectSummary[];
	let currentProjectId: string;
	let currentProjectBoard: BoardData;
	let isCurrentProjectBoardHydrated: boolean;

	function Harness(): null {
		result = useViewingSystemEntriesProjectedFromBoardsHeldInBrowser({
			isEnabled: true,
			selectedScope,
			projects,
			currentProjectId,
			currentProjectBoard,
			currentProjectSessions: {},
			isCurrentProjectBoardHydrated,
		});
		return null;
	}
	const render = () => act(() => root.render(<Harness />));

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		memberBoardReads.lastInput = null;
		memberBoardReads.snapshotsByWorkspaceId = new Map();
		selectedScope = "single_project_scope";
		currentProjectId = "local";
		currentProjectBoard = board([card("local-task")]);
		isCurrentProjectBoardHydrated = true;
		projects = [
			project("local"),
			project("peer-a~shared", { owningPeerKanbanInstance: peer("peer-a") }, [catalogEntry("m1", 777)]),
			project("peer-b~shared", { owningPeerKanbanInstance: peer("peer-b", "access_denied") }),
			project("peer-a~other", {
				owningPeerKanbanInstance: peer("peer-a"),
				gitRemoteOriginUrl: "git@github.com:org/other.git",
			}),
		];
		root = createRoot(document.createElement("div"));
	});

	afterEach(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	});

	it("单项目范围读同源组里其他设备上的成员（撤权的不读），读到的整板投影成条目，沿用目录里「我最后打开」", () => {
		memberBoardReads.snapshotsByWorkspaceId = new Map([
			[
				"peer-a~shared",
				{ workspaceId: "peer-a~shared", board: board([card("m1"), card("m2")]), sessions: {}, workspacePath: null },
			],
		]);
		render();
		expect(memberBoardReads.lastInput?.enabled).toBe(true);
		expect(memberBoardReads.lastInput?.siblingMembers.map((member) => member.workspaceId)).toEqual(["peer-a~shared"]);
		const memberEntries = result.entriesOverridingProjectSummaryByWorkspaceId.get("peer-a~shared");
		expect(memberEntries?.map((entry) => [entry.taskId, entry.columnId, entry.lastOpenedByUserAt])).toEqual([
			["m1", "review", 777],
			["m2", "review", null],
		]);
		// 本机当前项目的条目来自广播，这里不覆盖。
		expect(result.entriesOverridingProjectSummaryByWorkspaceId.has("local")).toBe(false);
	});

	it("所有项目范围不另读成员整板（其他远端项目用目录条目）", () => {
		selectedScope = "board_scope_all_projects";
		render();
		expect(memberBoardReads.lastInput?.siblingMembers).toEqual([]);
		expect(memberBoardReads.lastInput?.enabled).toBe(false);
		expect(result.entriesOverridingProjectSummaryByWorkspaceId.size).toBe(0);
	});

	it("远端当前项目在整板水合后由浏览器投影覆盖目录条目；水合前不覆盖", () => {
		selectedScope = "board_scope_all_projects";
		currentProjectId = "peer-a~shared";
		currentProjectBoard = board([card("fresh")]);
		isCurrentProjectBoardHydrated = false;
		render();
		expect(result.entriesOverridingProjectSummaryByWorkspaceId.has("peer-a~shared")).toBe(false);
		isCurrentProjectBoardHydrated = true;
		render();
		expect(
			result.entriesOverridingProjectSummaryByWorkspaceId.get("peer-a~shared")?.map((entry) => entry.taskId),
		).toEqual(["fresh"]);
	});
});
