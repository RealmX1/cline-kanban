import type { ViewingSystemSection, ViewingSystemSectionEntry } from "@runtime-viewing-system-task-section-grouping";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useViewingSystemSameSectionNeighborFocusNavigationAfterValidationMove } from "@/hooks/use-viewing-system-same-section-neighbor-focus-navigation-after-validation-move";

type NavigationInputs = Parameters<typeof useViewingSystemSameSectionNeighborFocusNavigationAfterValidationMove>[0];

function sectionsWith(
	sourceSectionEntries: readonly ViewingSystemSectionEntry[],
	otherSections: readonly ViewingSystemSection[] = [],
): ViewingSystemSection[] {
	return [{ id: "prompt_cache_warm", membership: "main_exclusive", entries: sourceSectionEntries }, ...otherSections];
}

function warmEntry(
	workspaceId: string,
	taskId: string,
	columnId: "review" | "backlog" = "review",
): ViewingSystemSectionEntry {
	return {
		workspaceId,
		projectName: workspaceId,
		entry: {
			taskId,
			title: taskId,
			agentId: "codex",
			createdAt: 1,
			columnId,
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			lastOutputAt: null,
			lastSubstantiveOutputAt: null,
			agentResponseGenerationStopped: null,
			lastConversationProgressObservation: null,
			taskDescriptionLastUpdatedAt: 1,
			lastOpenedByUserAt: null,
			pinnedToTaskPinboardAt: null,
			taskPinboardPinReason: null,
			isParkedAwaitingDispatchedBackgroundWork: false,
		},
	};
}

describe("移入 Validation 后焦点接到同分区邻项", () => {
	let root: Root;
	let container: HTMLDivElement;
	let inputs: NavigationInputs;
	let capture: ReturnType<typeof useViewingSystemSameSectionNeighborFocusNavigationAfterValidationMove>;
	const onOpenTaskInProject = vi.fn();
	function Harness() {
		capture = useViewingSystemSameSectionNeighborFocusNavigationAfterValidationMove(inputs);
		return null;
	}
	function render(changes: Partial<NavigationInputs> = {}) {
		inputs = { ...inputs, ...changes };
		act(() => root.render(<Harness />));
	}
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		onOpenTaskInProject.mockReset();
		container = document.createElement("div");
		root = createRoot(container);
		inputs = {
			currentProjectId: "project-a",
			selectedTaskId: "current",
			isCrossProjectTaskOpenPending: false,
			onOpenTaskInProject,
			sections: sectionsWith([
				warmEntry("project-a", "previous"),
				warmEntry("project-a", "current"),
				warmEntry("project-b", "next"),
			]),
		};
		render();
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	});

	it("选择操作前显示的跨项目下一项，允许广播先把原任务移出分组", () => {
		const complete = capture("current");
		expect(onOpenTaskInProject).not.toHaveBeenCalled();
		render({ sections: sectionsWith([warmEntry("project-b", "next"), warmEntry("project-a", "previous")]) });
		complete?.();
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-b", "next");
	});

	it("末尾选同组上一项", () => {
		render({ sections: sectionsWith([warmEntry("project-a", "previous"), warmEntry("project-a", "current")]) });
		capture("current")?.();
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-a", "previous");
	});

	it("同分区仅剩当前项时返回已处理的空操作，焦点不跳进其他分区", () => {
		render({
			sections: sectionsWith(
				[warmEntry("project-a", "current")],
				[{ id: "remaining", membership: "main_exclusive", entries: [warmEntry("project-a", "elsewhere")] }],
			),
		});
		const complete = capture("current");
		expect(complete).toBeTypeOf("function");
		complete?.();
		expect(onOpenTaskInProject).not.toHaveBeenCalled();
	});

	it("跨项目同号任务按 workspaceId 与 taskId 共同定位", () => {
		render({
			sections: sectionsWith([
				warmEntry("project-b", "current"),
				warmEntry("project-a", "current"),
				warmEntry("project-c", "current"),
			]),
		});
		capture("current")?.();
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-c", "current");
	});

	it.each([
		{ selectedTaskId: "another" },
		{ currentProjectId: "project-c" },
		{ isCrossProjectTaskOpenPending: true },
		{ sections: [] },
	])("不适用的上下文不接管：%j", (changes) => {
		render(changes);
		expect(capture("current")).toBeNull();
	});

	it("操作非聚焦任务不接管导航", () => {
		expect(capture("previous")).toBeNull();
	});

	it.each([{ selectedTaskId: "another" }, { currentProjectId: "project-b" }, { isCrossProjectTaskOpenPending: true }])(
		"请求期间焦点上下文改变时不抢焦点：%j",
		(changes) => {
			const complete = capture("current");
			render(changes);
			complete?.();
			expect(onOpenTaskInProject).not.toHaveBeenCalled();
		},
	);

	it("用户切走后又返回原任务，旧请求仍不再自动导航", () => {
		const complete = capture("current");
		render({ selectedTaskId: "another" });
		render({ selectedTaskId: "current" });
		complete?.();
		expect(onOpenTaskInProject).not.toHaveBeenCalled();
	});

	it("原邻项被删、同号新卡进了同一分区时不跳过去", () => {
		const complete = capture("current");
		const recreated = warmEntry("project-b", "next");
		recreated.entry.createdAt = 2;
		render({ sections: sectionsWith([warmEntry("project-a", "current"), recreated]) });
		complete?.();
		expect(onOpenTaskInProject).not.toHaveBeenCalled();
	});

	it("候选离开原分区后保持当前焦点", () => {
		const complete = capture("current");
		render({ sections: sectionsWith([warmEntry("project-a", "previous"), warmEntry("project-a", "current")]) });
		complete?.();
		expect(onOpenTaskInProject).not.toHaveBeenCalled();
	});

	it("Stage 分组里同样接到同一阶段的邻项", () => {
		render({
			sections: [
				{ id: "in_progress", membership: "main_exclusive", entries: [warmEntry("project-a", "other")] },
				{
					id: "review",
					membership: "main_exclusive",
					entries: [warmEntry("project-a", "current"), warmEntry("project-b", "next")],
				},
			],
		});
		capture("current")?.();
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-b", "next");
	});

	it("跳过普通 Backlog 行（它打开的是编辑器）", () => {
		render({
			sections: sectionsWith([
				warmEntry("project-a", "current"),
				warmEntry("project-a", "backlog-row", "backlog"),
				warmEntry("project-b", "next"),
			]),
		});
		capture("current")?.();
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-b", "next");
	});

	it("正在启动的 Backlog 邻项与行点击一样打开启动详情（带代次），不开编辑器", () => {
		// 回归（RVF 第二轮）：接续目标包含正在启动的卡，打开时却漏传启动详情意图，打开入口按普通 Backlog 卡开了编辑器。
		const starting = warmEntry("project-b", "starting", "backlog");
		// 会话还没起来：没有回合归属与进程。
		starting.entry.turnOwner = null;
		starting.entry.liveness = "none";
		starting.entry.userTurnKind = null;
		starting.entry.taskEditorCreationAgentStartupProgress = {
			workspaceId: "project-b",
			taskId: "starting",
			taskIncarnationCreatedAtEpochMs: 1,
			cardPersisted: true,
			startRequested: true,
			startCompleted: false,
			phase: "waiting_for_dependency",
		} as ViewingSystemSectionEntry["entry"]["taskEditorCreationAgentStartupProgress"];
		render({ sections: sectionsWith([warmEntry("project-a", "current"), starting]) });
		capture("current")?.();
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-b", "starting", 1, "agent_startup_detail");
	});

	it("Pinned 副本不作为来源分区", () => {
		render({
			sections: [
				{
					id: "pinned",
					membership: "copy_of_main_rows",
					entries: [warmEntry("project-a", "current"), warmEntry("project-a", "pinned-neighbor")],
				},
				...sectionsWith([warmEntry("project-a", "current"), warmEntry("project-b", "next")]),
			],
		});
		capture("current")?.();
		expect(onOpenTaskInProject).toHaveBeenCalledWith("project-b", "next");
	});
});
