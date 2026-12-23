import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { ViewingSystemCreationFilter } from "@/components/viewing-system-creation-filter";
import { ViewingSystemProjectDeviceFilter } from "@/components/viewing-system-project-device-filter";
import { ViewingSystemViewControls } from "@/components/viewing-system-view-controls";
import type { ViewingSystemModel, ViewingSystemProjectDeviceFilterOption } from "@/hooks/use-viewing-system-model";
import { createViewingSystemModelForTests } from "@/hooks/viewing-system-model-test-fixtures";
import type { RuntimeProjectSummary } from "@/runtime/types";

function project(id: string, overrides: Partial<RuntimeProjectSummary> = {}): RuntimeProjectSummary {
	return {
		id,
		path: `/repos/${id}`,
		name: id,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		...overrides,
	};
}

const PEER = {
	persistentKanbanInstanceId: "peer-m2",
	displayName: "M2",
	reachabilityStatus: "reachable",
	lastSuccessfulReadAtEpochMs: 1,
} as const;

function option(
	primary: RuntimeProjectSummary,
	members: RuntimeProjectSummary[] = [primary],
): ViewingSystemProjectDeviceFilterOption {
	return {
		groupKey: `group:${primary.id}`,
		primaryProject: primary,
		memberProjects: members,
		showsOwningDevices: members.some((member) => member.owningPeerKanbanInstance),
	};
}

describe("View 控件与项目 / 设备筛选", () => {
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
		document.body.innerHTML = "";
		vi.unstubAllGlobals();
	});

	function click(element: Element | null | undefined): void {
		if (!element) throw new Error("元素不存在");
		act(() => (element as HTMLElement).click());
	}

	function radio(groupLabel: string, text: string): HTMLButtonElement | undefined {
		return [
			...document.querySelectorAll<HTMLButtonElement>(
				`[role="radiogroup"][aria-label^="${groupLabel}"] [role="radio"]`,
			),
		].find((button) => button.textContent === text);
	}

	describe("View 控件", () => {
		it("触发按钮写明分组与时间窗；弹层里三组单选直接改模型", () => {
			const setGroupingMode = vi.fn();
			const setActivityWindow = vi.fn();
			const setTimeOrderedSectionOrderingMode = vi.fn();
			const model = createViewingSystemModelForTests({
				groupingMode: "task_stage_grouping",
				setGroupingMode,
				setActivityWindow,
				setTimeOrderedSectionOrderingMode,
			});
			act(() =>
				root.render(
					<TooltipProvider>
						<ViewingSystemViewControls model={model} />
					</TooltipProvider>,
				),
			);
			const trigger = container.querySelector<HTMLButtonElement>('[data-testid="viewing-system-view-controls"]');
			expect(trigger?.getAttribute("aria-label")).toBe("View: Stage grouping, 7 天");
			expect(trigger?.getAttribute("data-verification-anchor")).toBe("viewing-system-view-controls");
			expect(trigger?.textContent).toBe("Stage · 7d");
			click(trigger);
			expect(radio("分组", "Stage")?.getAttribute("aria-checked")).toBe("true");
			expect(radio("排序", "Conversation progress")?.getAttribute("aria-checked")).toBe("true");
			click(radio("分组", "Action"));
			click(radio("时间窗", "全部"));
			click(radio("排序", "Recently touched"));
			expect(setGroupingMode).toHaveBeenCalledWith("action_grouping");
			expect(setActivityWindow).toHaveBeenCalledWith("all_time");
			expect(setTimeOrderedSectionOrderingMode).toHaveBeenCalledWith(
				"most_recently_touched_by_conversation_progress_or_user_open_or_description_edit",
			);
		});

		it("来源默认全选，连续多选、仅此和恢复全部不关闭菜单，至少保留一项", () => {
			function Harness() {
				const [creationFilter, setCreationFilter] = useState<ViewingSystemModel["creationFilter"]>("all");
				return (
					<ViewingSystemCreationFilter
						model={createViewingSystemModelForTests({ creationFilter, setCreationFilter })}
					/>
				);
			}
			act(() => root.render(<Harness />));
			const trigger = container.querySelector('[data-testid="viewing-system-creation-filter"]');
			expect(trigger?.textContent).toContain("全部");
			click(trigger);
			const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
			expect(boxes).toHaveLength(8);
			expect(boxes.every((box) => box.checked)).toBe(true);
			click(boxes[2]);
			expect(trigger?.textContent).toContain("6/7");
			expect(boxes[0]?.checked).toBe(false);
			click(document.querySelector('[aria-label="仅显示手动创建"]'));
			expect(boxes[1]?.disabled).toBe(true);
			expect(trigger?.textContent).toContain("手动创建");
			click(boxes[3]);
			expect(trigger?.textContent).toContain("2/7");
			expect(boxes[1]?.disabled).toBe(false);
			click(boxes[0]);
			expect(boxes.every((box) => box.checked)).toBe(true);
		});

		it("仅手动在收起时可见，读取失败可以重试", () => {
			const retryCreationFilter = vi.fn();
			const model = createViewingSystemModelForTests({
				creationFilter: ["manual"],
				creationFilterFailed: true,
				retryCreationFilter,
			});
			act(() =>
				root.render(
					<TooltipProvider>
						<ViewingSystemCreationFilter model={model} />
					</TooltipProvider>,
				),
			);
			const trigger = container.querySelector('[data-testid="viewing-system-creation-filter"]');
			expect(trigger?.textContent).toContain("手动创建");
			click(trigger);
			expect(trigger?.textContent).toContain("⚠");
			click([...document.querySelectorAll("button")].find((button) => button.textContent?.includes("重试")));
			expect(retryCreationFilter).toHaveBeenCalledOnce();
		});

		it("扩展快照读取中显示状态，失败时给重试入口", () => {
			const retryExtendedActivityHorizonFetch = vi.fn();
			let model: ViewingSystemModel = createViewingSystemModelForTests({
				activityWindow: "last_30_days",
				extendedActivityHorizonLoadState: "loading",
				retryExtendedActivityHorizonFetch,
			});
			act(() =>
				root.render(
					<TooltipProvider>
						<ViewingSystemViewControls model={model} />
					</TooltipProvider>,
				),
			);
			click(container.querySelector('[data-testid="viewing-system-view-controls"]'));
			expect(document.querySelector('[role="status"]')?.textContent).toContain("正在读取更早的任务");
			model = { ...model, extendedActivityHorizonLoadState: "failed" };
			act(() =>
				root.render(
					<TooltipProvider>
						<ViewingSystemViewControls model={model} />
					</TooltipProvider>,
				),
			);
			const retry = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Retry"));
			click(retry);
			expect(retryExtendedActivityHorizonFetch).toHaveBeenCalledTimes(1);
		});
	});

	describe("项目 / 设备筛选", () => {
		it("范围内只有一个成员时不显示", () => {
			const model = createViewingSystemModelForTests({
				scopeWorkspaceIds: ["solo"],
				projectDeviceFilterOptions: [option(project("solo"))],
			});
			act(() => root.render(<ViewingSystemProjectDeviceFilter model={model} />));
			expect(container.querySelector('[data-testid="viewing-system-project-device-filter"]')).toBeNull();
		});

		it("单个同源组：直接列出各设备 chip，点一下排除；不允许隐藏最后一台可见设备", () => {
			const local = project("local");
			const remote = project("peer-m2~shared", { owningPeerKanbanInstance: PEER });
			const setExcludedWorkspaceIds = vi.fn();
			let model = createViewingSystemModelForTests({
				scopeWorkspaceIds: [local.id, remote.id],
				projectDeviceFilterOptions: [option(local, [local, remote])],
				setExcludedWorkspaceIds,
			});
			act(() => root.render(<ViewingSystemProjectDeviceFilter model={model} />));
			const filter = container.querySelector('[data-testid="viewing-system-project-device-filter"]');
			expect(filter?.getAttribute("data-verification-anchor")).toBe("viewing-system-project-device-filter");
			click(container.querySelector(`[data-viewing-system-project-device-filter-member="${remote.id}"] button`));
			expect(setExcludedWorkspaceIds).toHaveBeenLastCalledWith([remote.id]);

			setExcludedWorkspaceIds.mockClear();
			model = { ...model, effectiveExcludedWorkspaceIds: new Set([remote.id]), excludedWorkspaceIds: [remote.id] };
			act(() => root.render(<ViewingSystemProjectDeviceFilter model={model} />));
			const lastVisible = container.querySelector(
				`[data-viewing-system-project-device-filter-member="${local.id}"] button`,
			);
			expect(lastVisible?.getAttribute("aria-label")).toBe("至少保留一台设备上的任务");
			click(lastVisible);
			expect(setExcludedWorkspaceIds).not.toHaveBeenCalled();
			click([...container.querySelectorAll("button")].find((button) => button.textContent === "全部显示"));
			expect(setExcludedWorkspaceIds).toHaveBeenLastCalledWith([]);
		});

		it("多个组：弹层多选，部分排除的合成项半选，勾选合成项作用于组内全部成员", () => {
			const alpha = project("alpha");
			const alphaRemote = project("peer-m2~alpha", { owningPeerKanbanInstance: PEER });
			const beta = project("beta");
			const setExcludedWorkspaceIds = vi.fn();
			const model = createViewingSystemModelForTests({
				scopeWorkspaceIds: [alpha.id, alphaRemote.id, beta.id],
				projectDeviceFilterOptions: [option(alpha, [alpha, alphaRemote]), option(beta)],
				excludedWorkspaceIds: [alphaRemote.id],
				effectiveExcludedWorkspaceIds: new Set([alphaRemote.id]),
				setExcludedWorkspaceIds,
			});
			act(() => root.render(<ViewingSystemProjectDeviceFilter model={model} />));
			const trigger = container.querySelector('[aria-label="Filter tasks by project and device"]');
			// 只隐藏了 alpha 的一台设备：alpha 不算完全可见，另标部分隐藏。
			expect(trigger?.textContent).toBe("Projects: 1/2 · 1 partial");
			click(trigger);
			const alphaCheckbox = document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="alpha"]');
			expect(alphaCheckbox?.getAttribute("aria-checked")).toBe("mixed");
			expect(alphaCheckbox?.indeterminate).toBe(true);
			// 半选的合成项点一下补齐。
			click(alphaCheckbox);
			expect(setExcludedWorkspaceIds).toHaveBeenLastCalledWith([]);
			click(document.querySelector('input[type="checkbox"][aria-label="beta"]'));
			expect(setExcludedWorkspaceIds).toHaveBeenLastCalledWith([alphaRemote.id, beta.id]);
		});

		it("范围内改筛选不动范围外的排除（其他项目、暂不可用的设备）；「全部显示」只清范围内", () => {
			// 回归（RVF）：曾以范围内的生效集为底稿整份写回，切回 All projects 时别处隐藏的项目重新出现。
			const local = project("local");
			const remote = project("peer-m2~shared", { owningPeerKanbanInstance: PEER });
			const setExcludedWorkspaceIds = vi.fn();
			let model = createViewingSystemModelForTests({
				scopeWorkspaceIds: [local.id, remote.id],
				projectDeviceFilterOptions: [option(local, [local, remote])],
				excludedWorkspaceIds: ["other-project", "offline-device-project"],
				effectiveExcludedWorkspaceIds: new Set(),
				setExcludedWorkspaceIds,
			});
			act(() => root.render(<ViewingSystemProjectDeviceFilter model={model} />));
			click(container.querySelector(`[data-viewing-system-project-device-filter-member="${remote.id}"] button`));
			expect(setExcludedWorkspaceIds).toHaveBeenLastCalledWith([
				"other-project",
				"offline-device-project",
				remote.id,
			]);

			model = {
				...model,
				excludedWorkspaceIds: ["other-project", remote.id],
				effectiveExcludedWorkspaceIds: new Set([remote.id]),
			};
			act(() => root.render(<ViewingSystemProjectDeviceFilter model={model} />));
			click([...container.querySelectorAll("button")].find((button) => button.textContent === "全部显示"));
			expect(setExcludedWorkspaceIds).toHaveBeenLastCalledWith(["other-project"]);
		});

		it("读到的远端成员只有只读权限时设备 chip 旁标「只读」", () => {
			const local = project("local");
			const remote = project("peer-m2~shared", {
				owningPeerKanbanInstance: { ...PEER, grantedPermissionLevel: "read" },
			});
			const model = createViewingSystemModelForTests({
				scopeWorkspaceIds: [local.id, remote.id],
				projectDeviceFilterOptions: [option(local, [local, remote])],
				memberBoardReadStatusByWorkspaceId: new Map([[remote.id, "loaded"]]),
			});
			act(() => root.render(<ViewingSystemProjectDeviceFilter model={model} />));
			expect(
				container.querySelector(`[data-viewing-system-project-device-filter-member="${remote.id}"]`)?.textContent,
			).toContain("只读");
			expect(
				container.querySelector(`[data-viewing-system-project-device-filter-member="${local.id}"]`)?.textContent,
			).not.toContain("只读");
		});
	});
});
