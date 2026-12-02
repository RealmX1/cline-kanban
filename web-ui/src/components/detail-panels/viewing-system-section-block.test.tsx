import type { CrossProjectTaskSwitcherEntryInProject } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { findViewingSystemSection } from "@runtime-viewing-system-task-section-grouping";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ViewingSystemSectionBlock } from "@/components/detail-panels/viewing-system-section-block";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createViewingSystemModelForTests } from "@/hooks/viewing-system-model-test-fixtures";
import type { RuntimeCrossProjectTaskSwitcherEntry } from "@/runtime/types";

const NOW_MS = Date.UTC(2026, 11, 1, 8, 0, 0);

function reviewEntry(taskId: string): CrossProjectTaskSwitcherEntryInProject {
	return {
		workspaceId: "ws",
		projectName: "ws",
		entry: {
			taskId,
			title: taskId,
			agentId: "claude",
			createdAt: NOW_MS - 60_000,
			lastOutputAt: null,
			lastSubstantiveOutputAt: null,
			agentResponseGenerationStopped: null,
			lastConversationProgressObservation: null,
			turnOwner: null,
			liveness: "none",
			columnId: "review",
			userTurnKind: null,
			isParkedAwaitingDispatchedBackgroundWork: false,
			taskDescriptionLastUpdatedAt: NOW_MS - 1_000,
			lastOpenedByUserAt: null,
			pinnedToTaskPinboardAt: null,
			taskPinboardPinReason: null,
		} satisfies RuntimeCrossProjectTaskSwitcherEntry,
	};
}

describe("ViewingSystemSectionBlock 的渲染行数上报（git 元数据轮询只查已渲染的行）", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("行内分区上报渲染行数；顶轨上的孪生组头不上报，免得覆盖行内分区已加载的行数", () => {
		const model = createViewingSystemModelForTests({
			groupingMode: "task_stage_grouping",
			nowMs: NOW_MS,
			entriesInProjects: [reviewEntry("r1"), reviewEntry("r2"), reviewEntry("r3")],
			expandedSectionIds: ["review"],
		});
		const section = findViewingSystemSection(model.sections, "review");
		if (!section) throw new Error("缺 Review 分区");
		const onRenderedRowCountChange = vi.fn();
		const renderBlock = (rendersGroupHeaderRailEntry: boolean) =>
			act(() =>
				root.render(
					<TooltipProvider>
						<ViewingSystemSectionBlock
							section={section}
							presentation="stacked_section_in_focus_view_left_column_panel"
							model={model}
							renderRowInHostingScrollContainer={({ entry }) => <div key={entry.taskId}>{entry.taskId}</div>}
							rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
							onRenderedRowCountChange={onRenderedRowCountChange}
						/>
					</TooltipProvider>,
				),
			);
		renderBlock(true);
		expect(onRenderedRowCountChange).not.toHaveBeenCalled();
		renderBlock(false);
		expect(onRenderedRowCountChange).toHaveBeenLastCalledWith("review", 3);
		// 卸载（换分组、分区隐藏）时撤回，下次挂载不按残留的行数轮询。
		act(() => root.render(<TooltipProvider>{null}</TooltipProvider>));
		expect(onRenderedRowCountChange).toHaveBeenLastCalledWith("review", null);
	});
});
