import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CrossProjectRecentlyActiveTaskSwitcherHostContextProvider } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskRelatedTasksPreviewButton } from "@/components/task-related-tasks-preview-button";

const readPage = vi.hoisted(() => vi.fn());
const openTask = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/directly-related-task-preview-query", () => ({
	fetchDirectlyRelatedTaskPreviewPage: readPage,
	buildQualifiedTaskPreviewIdentityKey: (task: unknown) => JSON.stringify(task),
}));
vi.mock("@/components/related-task-preview-full-task-card", () => ({
	RelatedTaskPreviewFullTaskCard: () => <div data-full-card-preview="">完整卡片</div>,
}));

const PEER_INSTANCE_ID = "bbbbbbbbbbbb";
const QUALIFIED_PEER_PROJECT_ID = `${PEER_INSTANCE_ID}~cline-kanban`;
const subjectTask = {
	workUnitType: "kanban_board_card" as const,
	workspaceId: "project-a",
	taskId: "subject",
	taskIncarnationCreatedAtEpochMs: 1,
};
const otherKanbanInstanceWorkUnit = {
	workUnit: {
		workUnitType: "kanban_work_unit_on_other_kanban_instance" as const,
		owningPersistentKanbanInstanceId: PEER_INSTANCE_ID,
		workUnitInOwningKanbanInstanceNamespace: {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "cline-kanban",
			taskId: "cc1b8",
			taskIncarnationCreatedAtEpochMs: 4_000,
		},
	},
	owningKanbanInstanceDisplayName: "ws-b",
	relations: [
		{
			relationId: "created-on-peer",
			relationKind: "provenance_created_by",
			relationClass: "recorded" as const,
			directionFromPreviewSubject: "incoming" as const,
			mutedInPresentation: false,
			assertionActorKind: null,
			assertionDecisionSources: [],
			anchorIdentityDeclaredByOtherKanbanInstanceUnverified: true,
		},
	],
};
// 本机任务的关联行：认领导入的来源关系。
const localEntryImportedAtClaim = {
	task: {
		workUnitType: "kanban_board_card" as const,
		workspaceId: "project-a",
		taskId: "s0001",
		taskIncarnationCreatedAtEpochMs: 3,
	},
	title: "来源任务",
	workspaceRepositoryPath: "/repo-a",
	lastKnownBoardColumnId: "review",
	permanentlyRemovedFromBoardAt: null,
	identityKnownToLedger: true,
	mutedOnly: false,
	relations: [
		{
			relationId: "imported-created-by",
			relationKind: "provenance_created_by",
			relationClass: "recorded" as const,
			directionFromPreviewSubject: "outgoing" as const,
			mutedInPresentation: false,
			assertionActorKind: null,
			assertionDecisionSources: [],
			importedFromSourceKanbanInstanceAtClaim: true,
		},
	],
};

let root: Root;
let container: HTMLDivElement;
const render = (input: { peerProjectListed: boolean }) =>
	act(() =>
		root.render(
			<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
				value={{
					projects: input.peerProjectListed
						? [
								{
									id: QUALIFIED_PEER_PROJECT_ID,
									name: "cline-kanban @ ws-b",
									path: "/repo-on-ws-b",
									availability: { status: "available" },
									taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
									inProgressTaskDetails: [],
									crossProjectTaskSwitcherEntries: [],
								},
							]
						: [],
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
				<TaskRelatedTasksPreviewButton
					workspaceId="project-a"
					taskId="subject"
					taskIncarnationCreatedAtEpochMs={1}
				/>
			</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>,
		),
	);
const click = async (selector: string) => {
	await act(async () => {
		document.querySelector<HTMLElement>(selector)?.click();
	});
};

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	readPage.mockReset().mockResolvedValue({
		subjectTask,
		entries: [],
		otherKanbanInstanceWorkUnits: [otherKanbanInstanceWorkUnit],
		totalTaskCount: 0,
		mutedOnlyTaskCount: 0,
		standaloneSessionCount: 0,
		neighborhoodRevision: "revision",
		nextCursor: null,
	});
	openTask.mockReset();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe("关联预览里的另一台设备上的关联（10d58）", () => {
	it("计入「关联 N」，列出「ws-b 上的任务 cc1b8」，统一看板里有那个项目时按限定项目 ID 打开", async () => {
		render({ peerProjectListed: true });
		await click("[data-related-tasks-preview-trigger]");
		expect(document.querySelector("[data-related-tasks-preview-trigger]")?.getAttribute("aria-label")).toBe(
			"查看关联任务，1 个",
		);
		expect(document.body.textContent).toContain("ws-b 上的任务 cc1b8");
		expect(document.body.textContent).not.toContain("尚无直接关联任务");
		expect(document.querySelectorAll("[data-related-other-kanban-instance-work-unit]")).toHaveLength(1);
		await click('[aria-label="打开 ws-b 上的任务 cc1b8"]');
		expect(openTask).toHaveBeenCalledWith(QUALIFIED_PEER_PROJECT_ID, "cc1b8", 4_000);
	});

	it("关联行带跨设备标注：另一台设备上的关联「对方设备自述，未核实」，本机任务的关联「认领导入」", async () => {
		readPage.mockResolvedValue({
			subjectTask,
			entries: [localEntryImportedAtClaim],
			otherKanbanInstanceWorkUnits: [otherKanbanInstanceWorkUnit],
			totalTaskCount: 1,
			mutedOnlyTaskCount: 0,
			standaloneSessionCount: 0,
			neighborhoodRevision: "revision",
			nextCursor: null,
		});
		render({ peerProjectListed: true });
		await click("[data-related-tasks-preview-trigger]");
		const otherRowText = document.querySelector("[data-related-other-kanban-instance-work-unit]")?.textContent ?? "";
		expect(otherRowText).toContain("对方设备自述，未核实");
		expect(otherRowText).not.toContain("认领导入");
		const localRowText = document.querySelector('[data-related-task-open="s0001"]')?.closest("li")?.textContent ?? "";
		expect(localRowText).toContain("认领导入");
		expect(localRowText).not.toContain("对方设备自述");
		expect(document.querySelector("[data-related-tasks-preview-trigger]")?.getAttribute("aria-label")).toBe(
			"查看关联任务，2 个",
		);
	});

	it("那台设备的项目不在统一看板里时只显示来源，不给打开", async () => {
		render({ peerProjectListed: false });
		await click("[data-related-tasks-preview-trigger]");
		expect(document.body.textContent).toContain("ws-b 上的任务 cc1b8");
		expect(document.querySelector('[aria-label="打开 ws-b 上的任务 cc1b8"]')).toBeNull();
		expect(document.body.textContent).toContain("只显示来源");
	});
});
