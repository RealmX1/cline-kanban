import type { GetTaskCreationOriginResponse, TaskCreationOrigin } from "@runtime-task-creation-origin-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CrossProjectRecentlyActiveTaskSwitcherHostContextProvider } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskCreationOriginSection } from "@/components/detail-panels/task-creation-origin-section";
import type { TaskCreationOriginReadResult } from "@/runtime/task-creation-origin-query";

const fetchOrigin = vi.hoisted(() => vi.fn());
const openTask = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-creation-origin-query", () => ({ fetchTaskCreationOriginOfKanbanBoardCard: fetchOrigin }));

const LOCAL_INSTANCE_ID = "aaaaaaaaaaaa";
const PEER_INSTANCE_ID = "bbbbbbbbbbbb";
const SOURCE_CARD = {
	workUnitType: "kanban_board_card" as const,
	workspaceId: "project-a",
	taskId: "s0001",
	taskIncarnationCreatedAtEpochMs: 10,
};

const HUMAN_CREATOR: NonNullable<TaskCreationOrigin["creator"]> = {
	creatorCategory: "human_user",
	creatorKanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce",
	undeterminableReason: null,
	undeterminableReasonDetail: null,
	kanbanRuntimeSystemComponentName: null,
	webUiClientSideAutomationInitiator: null,
	declaredByOtherKanbanInstanceUnverified: false,
};

function buildOrigin(overrides: Partial<TaskCreationOrigin>): TaskCreationOrigin {
	return {
		recordState: "recorded",
		notRecordedReason: null,
		unavailableReason: null,
		subjectKanbanBoardCard: { ...SOURCE_CARD, taskId: "c0001", taskIncarnationCreatedAtEpochMs: 20 },
		createdAt: 20,
		creator: HUMAN_CREATOR,
		creationKanbanInstance: {
			persistentKanbanInstanceId: LOCAL_INSTANCE_ID,
			displayName: "ws-a",
			isOwningKanbanInstanceOfThisRecord: true,
			verification: "recorded_by_owning_kanban_instance_ledger",
		},
		derivationSource: null,
		derivationSourceConversationSession: null,
		creationOriginSource: "owning_kanban_instance_ledger",
		migrationHistory: [],
		creationLedgerEventId: "event-1",
		...overrides,
	};
}

function readResult(taskCreationOrigin: TaskCreationOrigin): TaskCreationOriginReadResult {
	const response: GetTaskCreationOriginResponse = {
		taskCreationOrigin,
		owningKanbanInstance: { persistentKanbanInstanceId: LOCAL_INSTANCE_ID, displayName: "ws-a" },
		readerPersistentKanbanInstanceId: LOCAL_INSTANCE_ID,
	};
	return { taskCreationOriginReadOutcome: "read", response };
}

let root: Root;
let container: HTMLDivElement;
async function render() {
	await act(async () => {
		root.render(
			<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
				value={{
					projects: [
						{
							id: "project-a",
							name: "本项目",
							path: "/repo-a",
							availability: { status: "available" },
							taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
							inProgressTaskDetails: [],
							crossProjectTaskSwitcherEntries: [],
						},
					],
					currentProjectId: "project-a",
					notificationLogByWorkspaceId: {},
					isBoardScopeAllProjectsSelected: false,
					focusedTaskInProject: null,
					onOpenTaskInProject: openTask,
					onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
					onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
					onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
				}}
			>
				<TaskCreationOriginSection projectId="project-a" taskId="c0001" taskIncarnationCreatedAtEpochMs={20} />
			</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>,
		);
	});
}
const sectionText = () => document.querySelector("[data-task-creation-origin-section]")?.textContent ?? "";

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	fetchOrigin.mockReset();
	openTask.mockReset();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe("创始来源（10d58）", () => {
	it("读取中显示进度，挂载时只读一次", async () => {
		fetchOrigin.mockReturnValue(new Promise(() => undefined));
		await render();
		expect(sectionText()).toContain("正在读取");
		expect(fetchOrigin).toHaveBeenCalledTimes(1);
		expect(fetchOrigin).toHaveBeenCalledWith({
			projectId: "project-a",
			taskId: "c0001",
			taskIncarnationCreatedAtEpochMs: 20,
		});
	});

	it("人工在本机建的卡：创建者人工、所在实例本机、runtime 判定不是派生的", async () => {
		fetchOrigin.mockResolvedValue(
			readResult(buildOrigin({ derivationSourceAbsence: "not_derived_from_a_work_unit" })),
		);
		await render();
		expect(sectionText()).toContain("创建者人工");
		expect(sectionText()).toContain("所在实例本机（所属设备账本记录）");
		expect(sectionText()).toContain("无（不是从其他工作单元派生的）");
		expect(sectionText()).not.toContain("未核实");
	});

	it("旧 runtime 不给派生判定：不断言「不是派生的」，只说未记录派生来源", async () => {
		fetchOrigin.mockResolvedValue(readResult(buildOrigin({})));
		await render();
		expect(sectionText()).toContain("未记录派生来源");
		expect(sectionText()).not.toContain("不是从其他工作单元派生的");
	});

	it("形状出乎意料的应答：显示暂不可读，不抛错", async () => {
		const malformed = { ...buildOrigin({}), migrationHistory: null } as unknown as TaskCreationOrigin;
		fetchOrigin.mockResolvedValue(readResult(malformed));
		await render();
		expect(sectionText()).toContain("暂不可读");
	});

	it("另一台设备的 agent 建的卡：自述未核实、经授权核实的设备、可打开的派生来源与未核实的会话", async () => {
		fetchOrigin.mockResolvedValue(
			readResult(
				buildOrigin({
					creator: {
						...HUMAN_CREATOR,
						creatorCategory: "agent",
						creatorKanbanActorKind: "kanban_board_card_work_unit",
						declaredByOtherKanbanInstanceUnverified: true,
					},
					creationKanbanInstance: {
						persistentKanbanInstanceId: PEER_INSTANCE_ID,
						displayName: "ws-b",
						isOwningKanbanInstanceOfThisRecord: false,
						verification: "verified_by_peer_kanban_instance_access_grant_binding",
					},
					derivationSource: {
						derivedFromWorkUnit: SOURCE_CARD,
						derivedFromWorkUnitDisplayLabel: 'task s0001 "来源任务" [project-a]',
						derivationKind: "created_by_acting_work_unit",
						provenanceRelationId: "recorded-relation-1",
						declaredByOtherKanbanInstanceUnverified: true,
					},
					derivationSourceConversationSession: {
						kanbanTaskConversationSessionId: "side-1",
						nativeConversationSessionIdentity: null,
						conversationSessionRole: "side",
						verification: "declared_by_other_kanban_instance_unverified",
					},
				}),
			),
		);
		await render();
		expect(sectionText()).toContain("创建者Agent");
		expect(sectionText()).toContain("所在实例ws-b（经授权核实）");
		expect(sectionText()).toContain("由它直接创建");
		expect(sectionText()).toContain("侧会话 side-1");
		expect(document.querySelectorAll("[data-task-creation-origin-section] [title]").length).toBeGreaterThan(0);
		expect(sectionText().match(/未核实/gu)?.length).toBe(3);
		await act(async () => {
			document.querySelector<HTMLElement>('[aria-label^="打开 task s0001"]')?.click();
		});
		expect(openTask).toHaveBeenCalledWith("project-a", "s0001", 10);
	});

	it("账本启用前的卡：未记录及原因", async () => {
		fetchOrigin.mockResolvedValue(
			readResult(
				buildOrigin({
					recordState: "not_recorded",
					notRecordedReason: "card_predates_relation_ledger_live_capture",
					creator: null,
					creationKanbanInstance: null,
					creationOriginSource: null,
				}),
			),
		);
		await render();
		expect(sectionText()).toContain("未记录：这张卡早于关系账本启用。");
	});

	it("账本不可用或读失败：暂不可读，不报错打断", async () => {
		fetchOrigin.mockResolvedValue(
			readResult(
				buildOrigin({
					recordState: "unavailable",
					unavailableReason: "relation_ledger_unavailable: closed",
					creator: null,
					creationKanbanInstance: null,
				}),
			),
		);
		await render();
		expect(sectionText()).toContain("暂不可读");
		fetchOrigin.mockResolvedValue({ taskCreationOriginReadOutcome: "read_failed", failureMessage: "offline" });
		act(() => root.unmount());
		root = createRoot(container);
		await render();
		expect(sectionText()).toContain("暂不可读");
	});
});
