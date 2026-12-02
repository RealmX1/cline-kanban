import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	readInitialPerBrowserTabPersistedPreference,
	usePerBrowserTabPersistedPreference,
} from "@/hooks/use-per-browser-tab-persisted-preference";
import {
	deriveViewingSystemGroupingModeFromSelectedScope,
	parseViewingSystemExcludedWorkspaceIds,
	resolveInitialViewingSystemGroupingModeWhenThisBrowserTabHasNone,
	useViewingSystemActivityWindow,
	useViewingSystemExcludedWorkspaceIds,
	useViewingSystemGroupingMode,
	useViewingSystemTimeOrderedSectionOrderingMode,
} from "@/hooks/use-viewing-system-view-preferences";
import { LocalStorageKey } from "@/storage/local-storage-store";

const normalizeColor = (raw: string): "red" | "blue" | null => (raw === "red" || raw === "blue" ? raw : null);

describe("按标签页持久化的偏好", () => {
	beforeEach(() => {
		window.sessionStorage.clear();
		window.localStorage.clear();
	});

	it("本标签页有值时直接用，不看新标签页默认值与一次性推导", () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemActivityWindow, "red");
		window.localStorage.setItem(LocalStorageKey.ViewingSystemActivityWindow, "blue");
		expect(
			readInitialPerBrowserTabPersistedPreference({
				key: LocalStorageKey.ViewingSystemActivityWindow,
				normalize: normalizeColor,
				defaultValue: "blue",
				resolveFallbackWhenThisBrowserTabHasNoValue: () => "blue",
			}),
		).toBe("red");
	});

	it("本标签页没有值：一次性推导优先，其次新标签页默认值，最后缺省值；结果落一份到本标签页", () => {
		const key = LocalStorageKey.ViewingSystemActivityWindow;
		expect(
			readInitialPerBrowserTabPersistedPreference({
				key,
				normalize: normalizeColor,
				defaultValue: "blue",
				resolveFallbackWhenThisBrowserTabHasNoValue: () => "red",
			}),
		).toBe("red");
		expect(window.sessionStorage.getItem(key)).toBe("red");

		window.sessionStorage.clear();
		window.localStorage.setItem(key, "red");
		expect(
			readInitialPerBrowserTabPersistedPreference({ key, normalize: normalizeColor, defaultValue: "blue" }),
		).toBe("red");

		window.sessionStorage.clear();
		window.localStorage.setItem(key, "坏值");
		expect(
			readInitialPerBrowserTabPersistedPreference({ key, normalize: normalizeColor, defaultValue: "blue" }),
		).toBe("blue");
		// 本标签页的坏值同样当作没有。
		window.sessionStorage.setItem(key, "坏值");
		expect(
			readInitialPerBrowserTabPersistedPreference({ key, normalize: normalizeColor, defaultValue: "blue" }),
		).toBe("blue");
	});

	describe("hook", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		it("改值同时写本标签页与新标签页默认值", () => {
			let latest: ReturnType<typeof usePerBrowserTabPersistedPreference<"red" | "blue">> | null = null;
			function Probe(): null {
				latest = usePerBrowserTabPersistedPreference({
					key: LocalStorageKey.ViewingSystemActivityWindow,
					normalize: normalizeColor,
					defaultValue: "blue",
				});
				return null;
			}
			act(() => root.render(<Probe />));
			expect(latest?.[0]).toBe("blue");
			act(() => latest?.[1]("red"));
			expect(latest?.[0]).toBe("red");
			expect(window.sessionStorage.getItem(LocalStorageKey.ViewingSystemActivityWindow)).toBe("red");
			expect(window.localStorage.getItem(LocalStorageKey.ViewingSystemActivityWindow)).toBe("red");
		});
	});
});

describe("统一任务视图的视图偏好", () => {
	it("分组初值：部署前就开着的标签页按它自己的范围推出，保证上线那一刻画面不跳", () => {
		expect(deriveViewingSystemGroupingModeFromSelectedScope("board_scope_all_projects")).toBe("action_grouping");
		expect(deriveViewingSystemGroupingModeFromSelectedScope("single_project_scope")).toBe("task_stage_grouping");
		// 本标签页存着范围：无视新标签页默认分组。
		expect(
			resolveInitialViewingSystemGroupingModeWhenThisBrowserTabHasNone({
				selectedScopeStoredForThisBrowserTabBeforePageLoad: "single_project_scope",
				groupingModeDefaultForNewlyOpenedBrowserTabs: "action_grouping",
				selectedScopeDefaultForNewlyOpenedBrowserTabs: "board_scope_all_projects",
			}),
		).toBe("task_stage_grouping");
		// 新开标签页：用默认分组；还没有默认分组（首次部署）时按默认范围推出。
		expect(
			resolveInitialViewingSystemGroupingModeWhenThisBrowserTabHasNone({
				selectedScopeStoredForThisBrowserTabBeforePageLoad: null,
				groupingModeDefaultForNewlyOpenedBrowserTabs: "task_stage_grouping",
				selectedScopeDefaultForNewlyOpenedBrowserTabs: "board_scope_all_projects",
			}),
		).toBe("task_stage_grouping");
		expect(
			resolveInitialViewingSystemGroupingModeWhenThisBrowserTabHasNone({
				selectedScopeStoredForThisBrowserTabBeforePageLoad: null,
				groupingModeDefaultForNewlyOpenedBrowserTabs: null,
				selectedScopeDefaultForNewlyOpenedBrowserTabs: "board_scope_all_projects",
			}),
		).toBe("action_grouping");
	});

	it("排除集按 JSON 字符串数组校验，坏值当作没有", () => {
		expect(parseViewingSystemExcludedWorkspaceIds('["a","peer~b"]')).toBe('["a","peer~b"]');
		expect(parseViewingSystemExcludedWorkspaceIds("[1]")).toBeNull();
		expect(parseViewingSystemExcludedWorkspaceIds('{"a":1}')).toBeNull();
		expect(parseViewingSystemExcludedWorkspaceIds("not json")).toBeNull();
	});

	describe("hooks", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			window.sessionStorage.clear();
			window.localStorage.clear();
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		function renderProbe(render: () => void): void {
			function Probe(): ReactElement | null {
				render();
				return null;
			}
			act(() => root.render(<Probe />));
		}

		it("时间窗与排序默认 7 天、按对话推进", () => {
			let activityWindow: string | null = null;
			let orderingMode: string | null = null;
			renderProbe(() => {
				activityWindow = useViewingSystemActivityWindow().activityWindow;
				orderingMode = useViewingSystemTimeOrderedSectionOrderingMode().timeOrderedSectionOrderingMode;
			});
			expect(activityWindow).toBe("last_7_days");
			expect(orderingMode).toBe("most_recent_conversation_progress_only");
		});

		it("新标签页按 localStorage 的默认范围推出分组，之后改分组不受范围影响", () => {
			window.localStorage.setItem(LocalStorageKey.SelectedBoardOrSingleProjectScope, "board_scope_all_projects");
			let model: ReturnType<typeof useViewingSystemGroupingMode> | null = null;
			renderProbe(() => {
				model = useViewingSystemGroupingMode();
			});
			expect(model!.groupingMode).toBe("action_grouping");
			act(() => model!.setGroupingMode("task_stage_grouping"));
			expect(model!.groupingMode).toBe("task_stage_grouping");
			expect(window.sessionStorage.getItem(LocalStorageKey.ViewingSystemGroupingMode)).toBe("task_stage_grouping");
		});

		it("排除集去重、排序后存储，空集为 []", () => {
			let model: ReturnType<typeof useViewingSystemExcludedWorkspaceIds> | null = null;
			renderProbe(() => {
				model = useViewingSystemExcludedWorkspaceIds();
			});
			expect(model!.excludedWorkspaceIds).toEqual([]);
			act(() => model!.setExcludedWorkspaceIds(["peer~b", "a", "peer~b"]));
			expect(model!.excludedWorkspaceIds).toEqual(["a", "peer~b"]);
			expect(window.sessionStorage.getItem(LocalStorageKey.ViewingSystemExcludedWorkspaceIds)).toBe(
				'["a","peer~b"]',
			);
		});
	});
});
