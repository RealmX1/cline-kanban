import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecentlyCreatedTaskMenu } from "@/components/recently-created-task-menu";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeProjectSummary } from "@/runtime/types";
import type { BoardData } from "@/types";
import { collectPeerClaimEvidenceInProjectCatalog } from "@/utils/peer-task-claim-card-presentation";

const nowMs = Date.UTC(2026, 11, 31);
const week = 7 * 24 * 60 * 60_000;

function entry(
	taskId: string,
	age: number,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		createdAt: nowMs - age,
		agentId: "codex",
		columnId: "backlog",
		turnOwner: null,
		liveness: "none",
		userTurnKind: null,
		lastConversationProgressObservation: null,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: nowMs,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		...overrides,
	};
}

function project(
	id: string,
	entries: RuntimeCrossProjectTaskSwitcherEntry[],
	owner?: RuntimeProjectSummary["owningPeerKanbanInstance"],
): RuntimeProjectSummary {
	return {
		id,
		name: id,
		path: `/repos/${id}`,
		availability: { status: "available" },
		taskCounts: { backlog: entries.length, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: entries,
		owningPeerKanbanInstance: owner,
	};
}

describe("最近新建任务", () => {
	let root: Root;
	let container: HTMLDivElement;
	const open = vi.fn();
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.spyOn(Date, "now").mockReturnValue(nowMs);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		open.mockClear();
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	async function show(projects: RuntimeProjectSummary[], board?: BoardData) {
		const entriesInProjects = projects.flatMap(({ id, name, crossProjectTaskSwitcherEntries }) =>
			crossProjectTaskSwitcherEntries.map((entry) => ({ workspaceId: id, projectName: name, entry })),
		);
		const { sourceKeys } = collectPeerClaimEvidenceInProjectCatalog({
			currentProjectId: null,
			currentProjectBoard: { columns: [] },
			projects,
			localPersistentKanbanInstanceId: null,
		});
		await act(async () =>
			root.render(
				<RecentlyCreatedTaskMenu
					projects={projects}
					currentBoard={board ? { workspaceId: "p", board, sessions: {} } : undefined}
					entriesInProjects={entriesInProjects}
					movedOutSourceKeys={sourceKeys}
					onOpenTaskInProject={open}
				/>,
			),
		);
		await act(async () => {
			container
				.querySelector("button")
				?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
	}

	it("只取创建时间最新的十张，访问和标题更新不参与排序", async () => {
		const rows = await show([
			project("p", [
				entry("old", 100, { lastOpenedByUserAt: nowMs, title: "刚改名" }),
				...Array.from({ length: 10 }, (_, index) => entry(`card${index}`, 10 - index)),
			]),
		]);
		expect(rows).toHaveLength(10);
		expect(rows[0]?.textContent).toContain("card9");
		expect(rows[9]?.textContent).toContain("card0");
		expect(open).not.toHaveBeenCalled();
	});

	it("保留七天边界及远端设备名，排除更早、迁出及撤权设备的卡", async () => {
		const owner = {
			persistentKanbanInstanceId: "m2m2m2m2m2m2",
			displayName: "设备乙",
			reachabilityStatus: "reachable",
			lastSuccessfulReadAtEpochMs: nowMs,
		} as const;
		const rows = await show([
			{
				...project("gone", [entry("missing", 0)]),
				availability: { status: "unavailable", reason: "project_path_missing" },
			},
			project("p", [
				entry("expired", week + 1),
				entry("future", -60_001),
				entry("moved", 0, {
					taskPeerInstanceOwnershipTransfer: {
						role: "releasing_to_peer_instance",
						phase: "released",
						claimId: "22222222-2222-4222-8222-222222222222",
						claimingPeerInstance: {
							persistentKanbanInstanceId: owner.persistentKanbanInstanceId,
							displayName: "设备乙",
							grantId: "g",
						},
						busyStrategy: "wait_until_ready",
						requestedAtEpochMs: 1,
						lastChangedAtEpochMs: 1,
					},
				}),
			]),
			project("m2m2m2m2m2m2~p", [entry("edge", week, { columnId: "trash" })], owner),
			project("m3m3m3m3m3m3~p", [entry("hidden", 0)], {
				...owner,
				persistentKanbanInstanceId: "m3m3m3m3m3m3",
				reachabilityStatus: "access_denied",
			}),
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain("设备乙");
		act(() => rows[0]?.click());
		expect(open).toHaveBeenCalledWith("m2m2m2m2m2m2~p", "edge", nowMs - week, undefined);
	});

	it("本机整板覆盖滞后目录，保留略快的时钟和空白标题回退，按新代次打开", async () => {
		const card = {
			id: "same1",
			title: "已改名",
			prompt: "内容",
			createdAt: nowMs,
			updatedAt: nowMs,
			startInPlanMode: false,
			baseRef: "main",
		};
		const rows = await show([project("p", [entry("gone", 1), entry("same1", 1)])], {
			columns: [
				{
					id: "backlog",
					title: "Backlog",
					cards: [
						card,
						{ ...card, id: "clock", title: "  ", createdAt: nowMs + 5000 },
						{ ...card, id: "past", createdAt: nowMs - week - 1 },
					],
				},
			],
		});
		expect(rows).toHaveLength(2);
		expect(rows[0]?.firstElementChild?.textContent).toBe("clock");
		expect(rows[1]?.textContent).toContain("已改名");
		act(() => rows[1]?.click());
		expect(open).toHaveBeenCalledWith("p", "same1", nowMs, undefined);
	});

	it("已保存且正在启动的 Backlog 按创建代次打开启动详情", async () => {
		const rows = await show([
			project("p", [
				entry("start", 0, {
					taskEditorCreationAgentStartupProgress: {
						submissionId: "00000000-0000-4000-8000-000000000001",
						workspaceId: "p",
						taskId: "start",
						taskIncarnationCreatedAtEpochMs: nowMs,
						cardPersisted: true,
						relationsCompleted: true,
						startRequested: true,
						startCompleted: false,
						phase: "starting_agent",
						lastError: null,
						recoveryCondition: null,
						attemptsInCurrentRecoveryRound: 1,
						acceptedAtEpochMs: nowMs,
						updatedAtEpochMs: nowMs,
					},
				}),
			]),
		]);
		act(() => rows[0]?.click());
		expect(open).toHaveBeenCalledWith("p", "start", nowMs, "agent_startup_detail");
		// 此处打开回调未挂载目标窗口，键盘焦点应回到触发器。
		await vi.waitFor(() => expect(document.activeElement).toBe(container.querySelector("button")));
	});
});
