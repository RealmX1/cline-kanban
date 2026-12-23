import { expect, type Page, test } from "@playwright/test";
import type { RuntimeCrossProjectTaskSwitcherEntry } from "../../src/core/api-contract";
import { fulfillIsolatedRuntimeTrpcRequest, readIsolatedRuntimeTrpcRequest } from "./isolated-runtime-trpc-route";

// 统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）：项目范围与分组模式是两个平行参数，
// 四种组合同一套代码；时间窗只作用于取景（30 天 / 全部经按需扩展快照补齐）；项目 / 设备筛选作用于全部分区。

const day = 86_400_000;

function olderEntry(taskId: string, ageMs: number): RuntimeCrossProjectTaskSwitcherEntry {
	const now = Date.now();
	return {
		taskId,
		title: `任务 ${taskId}`,
		agentId: "codex",
		columnId: "review",
		createdAt: now - 200 * day,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: null,
		liveness: "none",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: now - ageMs,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
	};
}

interface ExtendedActivityHorizonRequest {
	activityHorizon?: string;
	workspaceIds?: string[];
	omitsEntriesWithinBroadcastActivityScope?: boolean;
}

async function openViewingSystem(
	page: Page,
	{
		scope,
		grouping,
		initiative = false,
	}: { scope: "all" | "single"; grouping: "action_grouping" | "task_stage_grouping"; initiative?: boolean },
) {
	const pageErrors: string[] = [];
	const extendedActivityHorizonRequests: ExtendedActivityHorizonRequest[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	await page.setViewportSize({ width: 1600, height: 900 });
	// 所有 API 都在浏览器内截获、只读，绝不访问真实 runtime。更早的条目只经扩展快照给出。
	await page.route("**/api/**", async (route) => {
		expect(route.request().method()).toBe("GET");
		const request = readIsolatedRuntimeTrpcRequest(route);
		await fulfillIsolatedRuntimeTrpcRequest(
			route,
			request.isBatch,
			request.calls.map(({ procedure, input }) => {
				if (procedure === "projects.listInitiatives") {
					return { result: { data: { initiatives: [] } } };
				}
				if (procedure !== "projects.listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon") {
					return { result: { data: { tasks: [] } } };
				}
				const extendedRequest = input as ExtendedActivityHorizonRequest;
				extendedActivityHorizonRequests.push(extendedRequest);
				const isAllTime = extendedRequest.activityHorizon === "all_time";
				const entriesByWorkspaceId: Record<string, RuntimeCrossProjectTaskSwitcherEntry[]> = {
					"project-a": [olderEntry("a-old", 20 * day)],
					"project-b": isAllTime ? [olderEntry("b-ancient", 100 * day)] : [],
				};
				return {
					result: {
						data: {
							activityHorizonMs: isAllTime ? null : 30 * day,
							projects: Object.entries(entriesByWorkspaceId)
								.filter(
									([workspaceId]) =>
										!extendedRequest.workspaceIds || extendedRequest.workspaceIds.includes(workspaceId),
								)
								.map(([workspaceId, crossProjectTaskSwitcherEntries]) => ({
									workspaceId,
									crossProjectTaskSwitcherEntries,
								})),
						},
					},
				};
			}),
		);
	});
	await page.routeWebSocket("**/*", () => {});
	await page.route("**/isolated-viewing-system-grouping-and-window*", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body></body></html>",
		}),
	);
	await page.goto(
		`/isolated-viewing-system-grouping-and-window?scope=${scope}&grouping=${grouping}&initiative=${initiative ? "1" : "0"}`,
	);
	await page.addScriptTag({
		type: "module",
		content:
			"import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;",
	});
	await page.addScriptTag({ type: "module", url: "/tests/viewing-system-grouping-and-window-browser-harness.tsx" });
	await expect(viewControls(page)).toBeVisible();
	return { pageErrors, extendedActivityHorizonRequests };
}

const viewControls = (page: Page) => page.getByTestId("viewing-system-view-controls");
const projectDeviceFilter = (page: Page) => page.getByTestId("viewing-system-project-device-filter");

async function renderedSectionIds(page: Page): Promise<string[]> {
	return page
		.locator("section[data-viewing-system-section-id]")
		.evaluateAll((sections) =>
			sections.map((section) => section.getAttribute("data-viewing-system-section-id") ?? ""),
		);
}

async function rowTaskIds(page: Page, sectionId: string): Promise<string[]> {
	return page
		.locator(`[data-cross-project-task-switcher-section="${sectionId}"][data-cross-project-task-switcher-task-id]`)
		.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-cross-project-task-switcher-task-id") ?? ""));
}

async function chooseViewOption(page: Page, groupLabel: string, optionText: string) {
	await viewControls(page).click();
	const options = page.getByRole("dialog", { name: "View options" });
	await options.getByRole("radiogroup", { name: groupLabel }).getByRole("radio", { name: optionText }).click();
	await page.keyboard.press("Escape");
	await expect(options).toHaveCount(0);
	// 指针停在列表里会冻结显示顺序（新到的条目追加在末尾）；这里验证的是取景与分区，先把指针移出列表。
	await page.mouse.move(0, 0);
}

const ACTION_SECTION_IDS = ["pinned", "running", "prompt_cache_warm", "remaining", "shelved"];
const STAGE_SECTION_IDS = ["pinned", "backlog", "in_progress", "review", "validation", "trash", "shelved"];

test("四种组合：切范围不改分组，分组只经 View 控件切换，Pinned 是副本不独占", async ({ page }) => {
	const { pageErrors } = await openViewingSystem(page, { scope: "all", grouping: "action_grouping" });

	// All projects × Action：窗口外的置顶任务只在 Pinned；Recent 默认只看 In Progress + Review。
	await expect(viewControls(page)).toHaveAttribute("data-viewing-system-grouping-mode", "action_grouping");
	expect(await renderedSectionIds(page)).toEqual(ACTION_SECTION_IDS);
	await expect.poll(() => rowTaskIds(page, "remaining")).toEqual(["b-review", "a-review", "a-pinned"]);
	expect(await rowTaskIds(page, "running")).toEqual(["a-running"]);
	expect(await rowTaskIds(page, "pinned")).toEqual(["a-pinned", "a-pinned-old"]);
	await expect(projectDeviceFilter(page)).toBeVisible();

	// 单项目 × Action：只收窄成员，分组不变；范围内只有一个项目时不显示项目筛选。
	await page.getByRole("button", { name: "切换项目范围", exact: true }).click();
	await expect(page.getByLabel("当前项目范围")).toHaveText("single_project_scope");
	await expect(viewControls(page)).toHaveAttribute("data-viewing-system-grouping-mode", "action_grouping");
	expect(await renderedSectionIds(page)).toEqual(ACTION_SECTION_IDS);
	await expect.poll(() => rowTaskIds(page, "remaining")).toEqual(["a-review", "a-pinned"]);
	await expect(projectDeviceFilter(page)).toHaveCount(0);

	// 单项目 × Stage：Pinned 仍是副本，主行留在自己的阶段里（窗口外的置顶任务同样无条件进入取景）。
	await chooseViewOption(page, "分组", "Stage");
	await expect(viewControls(page)).toHaveAttribute("data-viewing-system-grouping-mode", "task_stage_grouping");
	expect(await renderedSectionIds(page)).toEqual(STAGE_SECTION_IDS);
	await expect.poll(() => rowTaskIds(page, "review")).toEqual(["a-review", "a-pinned", "a-pinned-old"]);
	expect(await rowTaskIds(page, "in_progress")).toEqual(["a-running"]);
	expect(await rowTaskIds(page, "backlog")).toEqual(["a-backlog"]);
	expect(await rowTaskIds(page, "pinned")).toEqual(["a-pinned", "a-pinned-old"]);

	// All projects × Stage：切回全部项目，分组仍是 Stage。
	await page.getByRole("button", { name: "切换项目范围", exact: true }).click();
	await expect(page.getByLabel("当前项目范围")).toHaveText("board_scope_all_projects");
	await expect(viewControls(page)).toHaveAttribute("data-viewing-system-grouping-mode", "task_stage_grouping");
	expect(await renderedSectionIds(page)).toEqual(STAGE_SECTION_IDS);
	await expect.poll(() => rowTaskIds(page, "review")).toEqual(["b-review", "a-review", "a-pinned", "a-pinned-old"]);
	await expect(projectDeviceFilter(page)).toBeVisible();
	await page.screenshot({ path: test.info().outputPath("all-projects-stage-grouping.png") });
	expect(pageErrors).toEqual([]);
});

test("时间窗 7 天 / 30 天 / 全部：更早的任务经按需扩展快照补齐，搁置任务不受时间窗限制", async ({ page }) => {
	const { pageErrors, extendedActivityHorizonRequests } = await openViewingSystem(page, {
		scope: "all",
		grouping: "task_stage_grouping",
	});
	await expect.poll(() => rowTaskIds(page, "review")).toEqual(["b-review", "a-review", "a-pinned", "a-pinned-old"]);
	expect(extendedActivityHorizonRequests).toEqual([]);

	await chooseViewOption(page, "时间窗（置顶、搁置、运行中与正在启动的任务不受限）", "30 天");
	await expect(viewControls(page)).toHaveAttribute("data-viewing-system-activity-window", "last_30_days");
	await expect.poll(() => rowTaskIds(page, "review")).toContain("a-old");
	expect(await rowTaskIds(page, "review")).not.toContain("b-ancient");
	expect(extendedActivityHorizonRequests.at(-1)).toEqual({
		activityHorizon: "last_30_days",
		omitsEntriesWithinBroadcastActivityScope: true,
	});

	await chooseViewOption(page, "时间窗（置顶、搁置、运行中与正在启动的任务不受限）", "全部");
	await expect(viewControls(page)).toHaveAttribute("data-viewing-system-activity-window", "all_time");
	await expect
		.poll(() => rowTaskIds(page, "review"))
		.toEqual(["b-review", "a-review", "a-pinned", "a-old", "a-pinned-old", "b-ancient"]);
	expect(extendedActivityHorizonRequests.at(-1)).toMatchObject({ activityHorizon: "all_time" });

	// 单项目范围的扩展快照只请求范围内的本机项目。
	await page.getByRole("button", { name: "切换项目范围", exact: true }).click();
	await expect
		.poll(() => extendedActivityHorizonRequests.at(-1))
		.toEqual({
			activityHorizon: "all_time",
			workspaceIds: ["project-a"],
			omitsEntriesWithinBroadcastActivityScope: true,
		});
	await expect.poll(() => rowTaskIds(page, "review")).toEqual(["a-review", "a-pinned", "a-old", "a-pinned-old"]);

	await chooseViewOption(page, "时间窗（置顶、搁置、运行中与正在启动的任务不受限）", "7 天");
	await expect(viewControls(page)).toHaveAttribute("data-viewing-system-activity-window", "last_7_days");
	await expect.poll(() => rowTaskIds(page, "review")).toEqual(["a-review", "a-pinned", "a-pinned-old"]);
	await page.getByRole("button", { name: "Expand Shelved", exact: true }).click();
	await expect.poll(() => rowTaskIds(page, "shelved")).toEqual(["a-shelved-old"]);
	expect(pageErrors).toEqual([]);
});

test("项目筛选作用于全部分区与两种分组，不允许隐藏最后一个项目，单成员范围不显示", async ({ page }) => {
	const { pageErrors } = await openViewingSystem(page, { scope: "all", grouping: "action_grouping" });
	await expect.poll(() => rowTaskIds(page, "remaining")).toEqual(["b-review", "a-review", "a-pinned"]);
	const trigger = page.getByRole("button", { name: "Filter tasks by project and device", exact: true });
	await expect(trigger).toHaveText(/Projects: All/);
	await trigger.click();
	const chooser = page.getByRole("dialog", { name: "Choose projects and devices" });
	await chooser.getByRole("checkbox", { name: "project-b", exact: true }).uncheck();
	await expect.poll(() => rowTaskIds(page, "remaining")).toEqual(["a-review", "a-pinned"]);
	await expect(trigger).toHaveText(/Projects: 1\/2/);
	// 最后一个可见项目不能再隐藏。
	await chooser.getByRole("checkbox", { name: "project-a", exact: true }).click();
	await expect(chooser.getByRole("checkbox", { name: "project-a", exact: true })).toBeChecked();
	expect(await rowTaskIds(page, "running")).toEqual(["a-running"]);
	await page.keyboard.press("Escape");

	await chooseViewOption(page, "分组", "Stage");
	await expect.poll(() => rowTaskIds(page, "review")).toEqual(["a-review", "a-pinned", "a-pinned-old"]);

	await page.getByRole("button", { name: "切换项目范围", exact: true }).click();
	await expect(projectDeviceFilter(page)).toHaveCount(0);
	expect(pageErrors).toEqual([]);
});

test("Initiative 分组保留到期任务并在窄屏显示组头与 revisit 状态", async ({ page }) => {
	const { pageErrors } = await openViewingSystem(page, {
		scope: "all",
		grouping: "action_grouping",
		initiative: true,
	});
	const group = page.locator(
		'[data-viewing-system-initiative-row-group="initiative:11111111-1111-4111-8111-111111111111"]',
	);
	await expect(group).toBeVisible();
	await expect(group).toContainText("Attention initiative");
	await expect(group.getByRole("img", { name: "需 revisit 1" })).toBeVisible();
	await expect.poll(() => rowTaskIds(page, "pinned")).toEqual(["a-pinned-old", "a-pinned"]);
	await expect(group).toContainText("需 revisit ·");
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(group).toBeVisible();
	await expect.poll(() => rowTaskIds(page, "pinned")).toEqual(["a-pinned-old", "a-pinned"]);
	await page.screenshot({ path: test.info().outputPath("mobile-initiative-revisit.png") });
	expect(pageErrors).toEqual([]);
});
