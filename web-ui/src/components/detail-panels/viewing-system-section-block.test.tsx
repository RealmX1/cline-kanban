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

	it("等待所属后台工作使用紫色沙漏图标，与等待自动恢复的橙色复位计时器图标区分", () => {
		const parkedEntry: CrossProjectTaskSwitcherEntryInProject = {
			...reviewEntry("parked-1"),
			entry: {
				...reviewEntry("parked-1").entry,
				columnId: "in_progress",
				turnOwner: "agent",
				liveness: "live",
				isParkedAwaitingDispatchedBackgroundWork: true,
				ownedBackgroundWorkWaitingStatus: "background_execution_running",
			},
		};
		const model = createViewingSystemModelForTests({
			groupingMode: "action_grouping",
			nowMs: NOW_MS,
			entriesInProjects: [parkedEntry],
			expandedSectionIds: ["waiting_owned_background_work"],
		});
		const section = findViewingSystemSection(model.sections, "waiting_owned_background_work");
		if (!section) throw new Error("缺 waiting_owned_background_work 分区");

		act(() =>
			root.render(
				<TooltipProvider>
					<ViewingSystemSectionBlock
						section={section}
						presentation="stacked_section_in_focus_view_left_column_panel"
						model={model}
						renderRowInHostingScrollContainer={({ entry }) => <div key={entry.taskId}>{entry.taskId}</div>}
						rendersGroupHeaderRailEntry={false}
					/>
				</TooltipProvider>,
			),
		);

		const hourglass = container.querySelector("svg.lucide-hourglass");
		expect(hourglass).not.toBeNull();
		expect(hourglass?.getAttribute("class")).toContain("text-status-purple");
		expect(container.querySelector("svg.lucide-timer-reset")).toBeNull();
		const sectionContainer = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-waiting-owned-background-work"]',
		);
		expect(sectionContainer?.style.getPropertyValue("--kb-task-group-color")).toBe("var(--color-status-purple)");

		const recoveryEntry: CrossProjectTaskSwitcherEntryInProject = {
			...reviewEntry("recovery-1"),
			entry: {
				...reviewEntry("recovery-1").entry,
				columnId: "in_progress",
				turnOwner: "agent",
				liveness: "retrying",
			},
		};
		const recoveryModel = createViewingSystemModelForTests({
			groupingMode: "action_grouping",
			nowMs: NOW_MS,
			entriesInProjects: [recoveryEntry],
			expandedSectionIds: ["waiting_automatic_recovery"],
		});
		const recoverySection = findViewingSystemSection(recoveryModel.sections, "waiting_automatic_recovery");
		if (!recoverySection) throw new Error("缺 waiting_automatic_recovery 分区");

		act(() =>
			root.render(
				<TooltipProvider>
					<ViewingSystemSectionBlock
						section={recoverySection}
						presentation="stacked_section_in_focus_view_left_column_panel"
						model={recoveryModel}
						renderRowInHostingScrollContainer={({ entry }) => <div key={entry.taskId}>{entry.taskId}</div>}
						rendersGroupHeaderRailEntry={false}
					/>
				</TooltipProvider>,
			),
		);

		const timerReset = container.querySelector("svg.lucide-timer-reset");
		expect(timerReset).not.toBeNull();
		expect(timerReset?.getAttribute("class")).toContain("text-status-orange");
		const recoveryContainer = container.querySelector<HTMLElement>(
			'[data-testid="cross-project-task-switcher-section-waiting-automatic-recovery"]',
		);
		expect(recoveryContainer?.style.getPropertyValue("--kb-task-group-color")).toBe("var(--color-status-orange)");
	});
});
