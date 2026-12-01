import { describe, expect, it } from "vitest";

import {
	buildProjectSwitcherRows,
	filterProjectSwitcherRowsByQuery,
	normalizeProjectSwitcherTableSortOrder,
	resolveInitialActiveProjectSwitcherRowIndex,
} from "@/components/top-bar-project-switcher/project-switcher-row-ordering";
import type { RuntimeProjectSummary } from "@/runtime/types";

function createProject(id: string, name: string, path: string): RuntimeProjectSummary {
	return {
		id,
		name,
		path,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
	};
}

const PROJECT_ALPHA = createProject("project-alpha", "alpha", "/repos/alpha");
const PROJECT_BRAVO = createProject("project-bravo", "bravo", "/repos/bravo");
const PROJECT_CHARLIE = createProject("project-charlie", "charlie", "/work/charlie");

describe("normalizeProjectSwitcherTableSortOrder", () => {
	it("accepts the known sort orders and rejects everything else", () => {
		expect(normalizeProjectSwitcherTableSortOrder("name_asc")).toBe("name_asc");
		expect(normalizeProjectSwitcherTableSortOrder("last_visited_desc")).toBe("last_visited_desc");
		expect(normalizeProjectSwitcherTableSortOrder("recency")).toBeNull();
		expect(normalizeProjectSwitcherTableSortOrder("")).toBeNull();
	});
});

describe("buildProjectSwitcherRows", () => {
	it("orders by recency and pushes never-visited projects to the end alphabetically", () => {
		const rows = buildProjectSwitcherRows({
			projects: [PROJECT_ALPHA, PROJECT_BRAVO, PROJECT_CHARLIE],
			lastVisitedEpochMsByProjectId: { "project-bravo": 2_000, "project-charlie": 5_000 },
			numericSlotGroupNumberByProjectId: new Map(),
			sortOrder: "last_visited_desc",
		});
		expect(rows.map((row) => row.project.id)).toEqual(["project-charlie", "project-bravo", "project-alpha"]);
		expect(rows[2]?.lastVisitedEpochMs).toBeNull();
	});

	it("orders alphabetically when asked, regardless of recency", () => {
		const rows = buildProjectSwitcherRows({
			projects: [PROJECT_CHARLIE, PROJECT_ALPHA, PROJECT_BRAVO],
			lastVisitedEpochMsByProjectId: { "project-charlie": 5_000 },
			numericSlotGroupNumberByProjectId: new Map(),
			sortOrder: "name_asc",
		});
		expect(rows.map((row) => row.project.id)).toEqual(["project-alpha", "project-bravo", "project-charlie"]);
	});

	it("carries the numeric slot group binding onto the row", () => {
		const rows = buildProjectSwitcherRows({
			projects: [PROJECT_ALPHA],
			lastVisitedEpochMsByProjectId: {},
			numericSlotGroupNumberByProjectId: new Map([["project-alpha", 4 as const]]),
			sortOrder: "name_asc",
		});
		expect(rows[0]?.numericSlotGroupNumber).toBe(4);
	});

	it("skips ghost history entries whose project no longer exists", () => {
		const rows = buildProjectSwitcherRows({
			projects: [PROJECT_ALPHA],
			lastVisitedEpochMsByProjectId: { "project-deleted": 9_000, "project-alpha": 1_000 },
			numericSlotGroupNumberByProjectId: new Map(),
			sortOrder: "last_visited_desc",
		});
		expect(rows.map((row) => row.project.id)).toEqual(["project-alpha"]);
	});
});

describe("filterProjectSwitcherRowsByQuery", () => {
	const rows = buildProjectSwitcherRows({
		projects: [PROJECT_ALPHA, PROJECT_BRAVO, PROJECT_CHARLIE],
		lastVisitedEpochMsByProjectId: {},
		numericSlotGroupNumberByProjectId: new Map(),
		sortOrder: "name_asc",
	});

	it("returns every row for a blank query", () => {
		expect(filterProjectSwitcherRowsByQuery(rows, "   ")).toHaveLength(3);
	});

	it("fuzzy matches the project name and reports highlight positions", () => {
		const filtered = filterProjectSwitcherRowsByQuery(rows, "brv");
		expect(filtered.map((row) => row.project.id)).toEqual(["project-bravo"]);
		expect(filtered[0]?.projectNameMatchPositions?.size).toBe(3);
	});

	it("falls back to a path substring match when the name does not match", () => {
		const filtered = filterProjectSwitcherRowsByQuery(rows, "/work/");
		expect(filtered.map((row) => row.project.id)).toEqual(["project-charlie"]);
		expect(filtered[0]?.projectNameMatchPositions).toBeNull();
	});

	it("returns nothing when neither the name nor the path matches", () => {
		expect(filterProjectSwitcherRowsByQuery(rows, "zzzz")).toHaveLength(0);
	});
});

describe("resolveInitialActiveProjectSwitcherRowIndex", () => {
	const rows = buildProjectSwitcherRows({
		projects: [PROJECT_ALPHA, PROJECT_BRAVO],
		lastVisitedEpochMsByProjectId: {},
		numericSlotGroupNumberByProjectId: new Map(),
		sortOrder: "name_asc",
	});

	it("highlights the first row that is not the current project (alt-tab semantics)", () => {
		expect(resolveInitialActiveProjectSwitcherRowIndex(rows, "project-alpha")).toBe(1);
		expect(resolveInitialActiveProjectSwitcherRowIndex(rows, "project-bravo")).toBe(0);
	});

	it("falls back to the first row when there is nothing else to switch to", () => {
		const singleRow = rows.slice(0, 1);
		expect(resolveInitialActiveProjectSwitcherRowIndex(singleRow, "project-alpha")).toBe(0);
	});
});

describe("同一仓库在多台设备上的项目", () => {
	const local = {
		...createProject("cline-kanban", "cline-kanban", "/repos/cline-kanban"),
		gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
	};
	const remote: RuntimeProjectSummary = {
		...createProject("m2m2m2m2m2m2~cline-kanban", "cline-kanban", "/repos/cline-kanban"),
		gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: "m2m2m2m2m2m2",
			displayName: "M2",
			reachabilityStatus: "reachable",
			lastSuccessfulReadAtEpochMs: 1,
		},
	};
	const sameNameOtherRepository: RuntimeProjectSummary = {
		...createProject("m2m2m2m2m2m2~other", "cline-kanban", "/elsewhere/cline-kanban"),
		gitRemoteOriginUrl: "https://github.com/someone-else/cline-kanban",
		owningPeerKanbanInstance: remote.owningPeerKanbanInstance,
	};

	it("合成一行：打开当前所在的那个，否则本机；最近访问取组内最近；同名异源仍单独成行", () => {
		const rows = buildProjectSwitcherRows({
			projects: [remote, local, sameNameOtherRepository],
			lastVisitedEpochMsByProjectId: { "cline-kanban": 1_000, "m2m2m2m2m2m2~cline-kanban": 3_000 },
			numericSlotGroupNumberByProjectId: new Map(),
			sortOrder: "name_asc",
		});
		expect(
			rows.map((row) => [row.project.id, row.sameRepositoryProjectGroupMembers?.map((member) => member.id) ?? null]),
		).toEqual([
			["m2m2m2m2m2m2~other", null],
			["cline-kanban", ["cline-kanban", "m2m2m2m2m2m2~cline-kanban"]],
		]);
		expect(rows[1]?.lastVisitedEpochMs).toBe(3_000);
		const rowsWhileOnRemote = buildProjectSwitcherRows({
			projects: [remote, local],
			lastVisitedEpochMsByProjectId: {},
			numericSlotGroupNumberByProjectId: new Map(),
			sortOrder: "name_asc",
			currentProjectId: remote.id,
		});
		expect(rowsWhileOnRemote.map((row) => row.project.id)).toEqual([remote.id]);
		expect(resolveInitialActiveProjectSwitcherRowIndex(rowsWhileOnRemote, remote.id)).toBe(0);
	});

	it("搜索覆盖合成行里其他设备上的目录名、路径与设备名；数字槽位只取打开的那个项目自己的", () => {
		const remoteWithOtherDirectory: RuntimeProjectSummary = {
			...remote,
			name: "kanban-on-m2",
			path: "/Users/m2/kanban-on-m2",
		};
		const rows = buildProjectSwitcherRows({
			projects: [local, remoteWithOtherDirectory, PROJECT_ALPHA],
			lastVisitedEpochMsByProjectId: {},
			numericSlotGroupNumberByProjectId: new Map([[remote.id, 2]]),
			sortOrder: "name_asc",
		});
		const groupRow = rows.find((row) => row.project.id === local.id);
		// 槽位 2 绑在远端项目上；这一行打开、指派与清除的都是本机项目，不能显示成它的槽位。
		expect(groupRow?.numericSlotGroupNumber).toBeNull();
		const rowsWhileOnRemote = buildProjectSwitcherRows({
			projects: [local, remoteWithOtherDirectory],
			lastVisitedEpochMsByProjectId: {},
			numericSlotGroupNumberByProjectId: new Map([[remote.id, 2]]),
			sortOrder: "name_asc",
			currentProjectId: remote.id,
		});
		expect(rowsWhileOnRemote[0]?.numericSlotGroupNumber).toBe(2);
		for (const query of ["kanban-on-m2", "/Users/m2", "M2"]) {
			expect(filterProjectSwitcherRowsByQuery(rows, query).map((row) => row.project.id)).toContain(local.id);
		}
		expect(filterProjectSwitcherRowsByQuery(rows, "kanban-on-m2").map((row) => row.project.id)).not.toContain(
			PROJECT_ALPHA.id,
		);
	});

	it("设备标识上的「本机」与本机显示名也能搜到合成行；单独成行的本机项目不按「本机」命中", () => {
		const rows = buildProjectSwitcherRows({
			projects: [local, remote, PROJECT_ALPHA],
			lastVisitedEpochMsByProjectId: {},
			numericSlotGroupNumberByProjectId: new Map(),
			sortOrder: "name_asc",
		});
		expect(filterProjectSwitcherRowsByQuery(rows, "本机").map((row) => row.project.id)).toEqual([local.id]);
		expect(filterProjectSwitcherRowsByQuery(rows, "ws-b", "ws-b").map((row) => row.project.id)).toEqual([local.id]);
		// 没读到本机显示名时只写「本机」，也就不按显示名命中。
		expect(filterProjectSwitcherRowsByQuery(rows, "ws-b")).toHaveLength(0);
	});
});
