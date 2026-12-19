import { buildCrossProjectTaskSwitcherEntryKey } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import type { ViewingSystemSection } from "@runtime-viewing-system-task-section-grouping";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useBacklogTaskCardBatchStartSelectionState } from "@/hooks/use-backlog-task-card-batch-start-selection-state";
import type { RuntimeCrossProjectTaskSwitcherEntry, RuntimeProjectSummary } from "@/runtime/types";

const LOCAL = "cline-kanban";
const LOCAL_OTHER = "other-project";
const M2 = "m2m2m2m2m2m2~cline-kanban";

function project(
	id: string,
	overrides: Partial<RuntimeProjectSummary> & { name?: string } = {},
): RuntimeProjectSummary {
	return {
		id,
		name: overrides.name ?? id,
		path: `/${id}`,
		availability: { status: "available" },
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		...overrides,
	};
}

function peerProject(id: string, owner: Partial<NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>> = {}) {
	return project(id, {
		name: "cline-kanban",
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: "m2m2m2m2m2m2",
			displayName: "M2",
			reachabilityStatus: "reachable",
			lastSuccessfulReadAtEpochMs: 1,
			grantedPermissionLevel: "operate",
			...owner,
		} as NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>,
	});
}

function entry(
	taskId: string,
	overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {},
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		columnId: "backlog",
		createdAt: 1,
		...overrides,
	} as RuntimeCrossProjectTaskSwitcherEntry;
}

function backlogSection(
	entries: readonly (readonly [workspaceId: string, RuntimeCrossProjectTaskSwitcherEntry])[],
): ViewingSystemSection {
	return {
		id: "backlog",
		membership: "main_exclusive",
		entries: entries.map(([workspaceId, taskEntry]) => ({ workspaceId, projectName: workspaceId, entry: taskEntry })),
	};
}

const key = buildCrossProjectTaskSwitcherEntryKey;

type HookResult = ReturnType<typeof useBacklogTaskCardBatchStartSelectionState>;

describe("useBacklogTaskCardBatchStartSelectionState", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latest: HookResult | null = null;
	const startCurrentProjectBacklogTasks = vi.fn();
	const startOtherProjectBacklogTask = vi.fn();
	const defaultProjects = [project(LOCAL), project(LOCAL_OTHER), peerProject(M2)];

	function Harness(props: {
		isEnabled?: boolean;
		scopeKey?: string;
		sections: readonly ViewingSystemSection[];
		projects?: readonly RuntimeProjectSummary[];
		currentProjectId?: string | null;
	}) {
		latest = useBacklogTaskCardBatchStartSelectionState({
			isEnabled: props.isEnabled ?? true,
			selectionScopeKey: props.scopeKey ?? "all",
			sections: props.sections,
			projects: props.projects ?? defaultProjects,
			currentProjectId: props.currentProjectId === undefined ? LOCAL : props.currentProjectId,
			startCurrentProjectBacklogTasks,
			startOtherProjectBacklogTask,
		});
		return null;
	}

	async function render(props: Parameters<typeof Harness>[0]) {
		await act(async () => root.render(<Harness {...props} />));
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		startCurrentProjectBacklogTasks.mockReset();
		startOtherProjectBacklogTask.mockReset();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		latest = null;
	});

	it("未启用时不提供选择；不可启动的条目不能选", async () => {
		const sections = [backlogSection([[LOCAL, entry("a0001")]])];
		await render({ sections, isEnabled: false });
		expect(latest?.contextValue).toBeNull();

		await render({
			sections: [
				backlogSection([
					[LOCAL, entry("a0001")],
					// 搁置
					[LOCAL, entry("a0002", { taskShelvingState: { isShelved: true, lastChangedAt: 1 } })],
					// 已迁出
					[
						LOCAL,
						entry("a0003", {
							taskPeerInstanceOwnershipTransfer: {
								role: "releasing_to_peer_instance",
								phase: "released",
							} as RuntimeCrossProjectTaskSwitcherEntry["taskPeerInstanceOwnershipTransfer"],
						}),
					],
					// 迁移中
					[
						LOCAL,
						entry("a0004", {
							taskPeerInstanceOwnershipTransfer: {
								role: "releasing_to_peer_instance",
								phase: "requested",
							} as RuntimeCrossProjectTaskSwitcherEntry["taskPeerInstanceOwnershipTransfer"],
						}),
					],
					// 不在 Backlog
					[LOCAL, entry("a0005", { columnId: "in_progress" })],
					// 不在项目目录里的 workspace
					["unknown-project", entry("a0006")],
					[LOCAL, entry("a0007", { backlogTaskHasLaunchHistory: true })],
				]),
				// Pinned 副本里的同一张卡与主分区同键，不重复。
				{
					id: "pinned",
					membership: "copy_of_main_rows",
					entries: [{ workspaceId: LOCAL, projectName: LOCAL, entry: entry("a0001") }],
				},
			],
		});
		expect([...(latest?.contextValue?.selectableTaskCardKeys ?? [])]).toEqual([key(LOCAL, "a0001")]);
	});

	it.each([
		["只读档位", { grantedPermissionLevel: "read" }],
		["设备离线", { reachabilityStatus: "unreachable" }],
		["协议不一致", { peerProtocolVersionCompatible: false }],
		["撤权", { reachabilityStatus: "access_denied" }],
	] as const)("所属项目只读（%s）时它的卡不能选", async (_label, owner) => {
		await render({
			sections: [backlogSection([[M2, entry("c0003")]])],
			projects: [project(LOCAL), peerProject(M2, owner)],
		});
		expect(latest?.contextValue?.selectableTaskCardKeys.size).toBe(0);
	});

	it("同号任务跨项目各自成键；确认时当前项目的卡一次交给本项目启动，其他项目的卡逐张交给所属项目；按项目分组、本机在前", async () => {
		const sections = [
			backlogSection([
				[M2, entry("a0001", { createdAt: 7 })],
				[LOCAL, entry("a0001")],
				[LOCAL, entry("a0002")],
				[LOCAL_OTHER, entry("b0001", { createdAt: 3 })],
			]),
		];
		await render({ sections });
		expect(latest?.contextValue?.selectableTaskCardKeys).toEqual(
			new Set([key(M2, "a0001"), key(LOCAL, "a0001"), key(LOCAL, "a0002"), key(LOCAL_OTHER, "b0001")]),
		);
		act(() => {
			latest?.contextValue?.toggleTaskCardSelection(key(M2, "a0001"));
			latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0002"));
			latest?.contextValue?.toggleTaskCardSelection(key(LOCAL_OTHER, "b0001"));
			latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0001"));
		});
		// 再点一次即取消。
		act(() => latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0001")));
		expect(latest?.contextValue?.selectedTaskCardKeys).toEqual(
			new Set([key(M2, "a0001"), key(LOCAL, "a0002"), key(LOCAL_OTHER, "b0001")]),
		);
		// 按设备分组：本机在前（同一台设备上两个项目的卡归一组），其他设备在后；涉及其他设备时各组标设备，
		// 跨多个项目时每张卡写项目名。
		expect(
			latest?.contextValue?.selectedTaskCardGroups.map((group) => [
				group.deviceKey,
				group.device?.kind,
				group.taskCards.map((taskCard) => [taskCard.projectName, taskCard.id]),
			]),
		).toEqual([
			[
				"local",
				"local",
				[
					[LOCAL, "a0002"],
					[LOCAL_OTHER, "b0001"],
				],
			],
			["m2m2m2m2m2m2", "peer", [["cline-kanban", "a0001"]]],
		]);

		act(() => latest?.contextValue?.requestStartSelectedTaskCards());
		expect(latest?.pendingConfirmationGroups?.map((group) => group.deviceKey)).toEqual(["local", "m2m2m2m2m2m2"]);
		act(() => latest?.confirmStartSelectedTaskCards());
		expect(startCurrentProjectBacklogTasks).toHaveBeenCalledTimes(1);
		// 当前项目的卡带上选中时的代次，启动入口据此跳过整板里的同号新卡。
		expect(startCurrentProjectBacklogTasks).toHaveBeenCalledWith([
			{ taskId: "a0002", expectedTaskIncarnationCreatedAtEpochMs: 1 },
		]);
		expect(startOtherProjectBacklogTask.mock.calls).toEqual(
			expect.arrayContaining([
				[M2, "a0001", 7],
				[LOCAL_OTHER, "b0001", 3],
			]),
		);
		expect(startOtherProjectBacklogTask).toHaveBeenCalledTimes(2);
		expect(latest?.pendingConfirmationGroups).toBeNull();
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
	});

	it("只出现在 Pinned 分区的 Backlog 卡也能选（Action 分组的 Recent 默认不列 Backlog）", async () => {
		await render({
			sections: [
				{
					id: "pinned",
					membership: "copy_of_main_rows",
					entries: [
						{ workspaceId: LOCAL, projectName: LOCAL, entry: entry("a0009", { pinnedToTaskPinboardAt: 1 }) },
					],
				},
			],
		});
		expect(latest?.contextValue?.selectableTaskCardKeys.has(key(LOCAL, "a0009"))).toBe(true);
	});

	it("只选了本机一个项目的卡时不标设备也不写项目名", async () => {
		await render({ sections: [backlogSection([[LOCAL, entry("a0001")]])] });
		act(() => latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0001")));
		expect(
			latest?.contextValue?.selectedTaskCardGroups.map((group) => [
				group.device,
				group.taskCards.map((taskCard) => taskCard.projectName),
			]),
		).toEqual([[null, [null]]]);
	});

	it("已在启动的 Backlog 卡与「已迁出」分区里的卡不可选", async () => {
		await render({
			sections: [
				backlogSection([
					[LOCAL, entry("a0001")],
					[
						LOCAL,
						entry("a0003", {
							turnOwner: null,
							liveness: "none",
							taskEditorCreationAgentStartupProgress: {
								workspaceId: LOCAL,
								taskId: "a0003",
								taskIncarnationCreatedAtEpochMs: 1,
								cardPersisted: true,
								phase: "waiting_for_evidence",
								startRequested: true,
								startCompleted: false,
							},
						} as Partial<RuntimeCrossProjectTaskSwitcherEntry>),
					],
				]),
				{ ...backlogSection([[M2, entry("a0004")]]), id: "peer_moved_out" },
			],
		});
		expect(latest?.contextValue?.selectableTaskCardKeys).toEqual(new Set([key(LOCAL, "a0001")]));
	});

	it("没有当前项目时，所有卡都交给所属项目逐张启动", async () => {
		await render({ sections: [backlogSection([[LOCAL, entry("a0001")]])], currentProjectId: null });
		act(() => latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0001")));
		act(() => latest?.contextValue?.requestStartSelectedTaskCards());
		act(() => latest?.confirmStartSelectedTaskCards());
		expect(startCurrentProjectBacklogTasks).not.toHaveBeenCalled();
		expect(startOtherProjectBacklogTask).toHaveBeenCalledWith(LOCAL, "a0001", 1);
	});

	it("离开 Backlog 的卡自动退出选择；换范围清空选择", async () => {
		await render({
			sections: [
				backlogSection([
					[LOCAL, entry("a0001")],
					[LOCAL, entry("a0002")],
				]),
			],
		});
		act(() => {
			latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0001"));
			latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0002"));
		});
		await render({ sections: [backlogSection([[LOCAL, entry("a0002")]])] });
		expect([...(latest?.contextValue?.selectedTaskCardKeys ?? [])]).toEqual([key(LOCAL, "a0002")]);

		await render({ sections: [backlogSection([[LOCAL, entry("a0002")]])], scopeKey: "single" });
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
	});

	it("原卡被删、同号新卡进了 Backlog：新卡不继承选择，确认时也不发起", async () => {
		await render({ sections: [backlogSection([[LOCAL, entry("a0001", { createdAt: 1 })]])] });
		act(() => latest?.contextValue?.toggleTaskCardSelection(key(LOCAL, "a0001")));
		act(() => latest?.contextValue?.requestStartSelectedTaskCards());
		expect(latest?.pendingConfirmationGroups?.[0]?.taskCards.map((taskCard) => taskCard.id)).toEqual(["a0001"]);

		await render({ sections: [backlogSection([[LOCAL, entry("a0001", { createdAt: 2 })]])] });
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
		expect(latest?.pendingConfirmationGroups).toBeNull();
		act(() => latest?.confirmStartSelectedTaskCards());
		expect(startCurrentProjectBacklogTasks).not.toHaveBeenCalled();
		expect(startOtherProjectBacklogTask).not.toHaveBeenCalled();
	});

	it("卡暂时不可选（所属设备变只读、被筛掉）后选择即移除，回来时不会带着旧勾选复活", async () => {
		const sections = [backlogSection([[M2, entry("c0003")]])];
		await render({ sections });
		act(() => latest?.contextValue?.toggleTaskCardSelection(key(M2, "c0003")));
		expect(latest?.contextValue?.selectedTaskCardKeys.has(key(M2, "c0003"))).toBe(true);

		await render({ sections, projects: [project(LOCAL), peerProject(M2, { reachabilityStatus: "unreachable" })] });
		await render({ sections });
		expect(latest?.contextValue?.selectedTaskCardKeys.size).toBe(0);
	});
});
