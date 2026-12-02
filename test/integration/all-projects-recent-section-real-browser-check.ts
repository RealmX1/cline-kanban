import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { Locator, Page } from "../../web-ui/node_modules/playwright-core";
import {
	openTaskFromViewingSystemRow,
	presetViewingSystemPreferencesForThisBrowserTab,
	viewingSystemSectionToggleButton,
} from "./viewing-system-real-browser-locators";

export async function runAllProjectsRecentSectionRealBrowserCheck(input: {
	page: Page;
	webUiOrigin: string;
	alphaWorkspaceId: string;
	betaWorkspaceId: string;
	alphaBacklogTaskId: string;
	betaBacklogTaskId: string;
	olderBacklogTaskId: string;
	expiredBacklogTaskId: string;
	validationTaskId: string;
	doneTaskId: string;
	alphaFocusTaskId: string;
	betaFocusTaskId: string;
	evidenceOutputDirectory: string;
	readBetaBacklogTask: () => Promise<{ columnId: string; prompt: string }>;
	observeUntil: (predicate: () => Promise<boolean>, description: string) => Promise<void>;
}): Promise<void> {
	const { page, webUiOrigin, alphaWorkspaceId, betaWorkspaceId, evidenceOutputDirectory, observeUntil } = input;
	const checks: string[] = [];
	const section = (suffix: string) => page.getByTestId(`cross-project-task-switcher-section-${suffix}`);
	const recent = section("remaining");
	const recentRow = (taskId: string) => recent.locator(`[data-cross-project-task-switcher-task-id="${taskId}"]`);
	// 首页列里阶段筛选内联在 Recent 列；Focus View 与手机竖排面板里收进「Recent 筛选」弹层，用前先打开。
	const stageFiltersOf = (targetPage: Page) => targetPage.getByRole("group", { name: "Filter recent tasks by stage" });
	const showStageFilters = async (targetPage: Page, recentSection: Locator, tap = false) => {
		if (await stageFiltersOf(targetPage).isVisible()) return;
		const trigger = recentSection.getByRole("button", { name: /^Recent 筛选，/ });
		if (tap) await trigger.tap();
		else await trigger.click();
		await stageFiltersOf(targetPage).waitFor();
	};
	const hideStageFiltersPopover = async (targetPage: Page) => {
		if (await targetPage.getByRole("dialog", { name: "Recent 筛选" }).isVisible())
			await targetPage.keyboard.press("Escape");
	};
	const filter = (name: string) => stageFiltersOf(page).getByRole("button", { name, exact: true });
	// 排序与时间窗是视图级控件（View 菜单），不再在 Recent 列里。等弹层真正收起再做下一步，免得下一次点击落在收起动画上。
	const viewOptions = page.getByRole("dialog", { name: "View options" });
	const withViewOptions = async <T>(read: () => Promise<T>) => {
		if (!(await viewOptions.isVisible())) await page.getByTestId("viewing-system-view-controls").click();
		await viewOptions.waitFor();
		const result = await read();
		await page.keyboard.press("Escape");
		// Focus View 里焦点可能落在终端上、吞掉 Escape：收不起来就再点一次触发按钮。
		await viewOptions.waitFor({ state: "hidden", timeout: 1_000 }).catch(async () => {
			await page.getByTestId("viewing-system-view-controls").click();
			await viewOptions.waitFor({ state: "hidden" });
		});
		return result;
	};
	const viewOptionRadio = (groupLabel: string, optionName: string) =>
		viewOptions.getByRole("radiogroup", { name: groupLabel }).getByRole("radio", { name: optionName, exact: true });
	const chooseViewOption = (groupLabel: string, optionName: string) =>
		withViewOptions(async () => {
			await viewOptionRadio(groupLabel, optionName).click();
			return viewOptionRadio(groupLabel, optionName).getAttribute("title");
		});
	const orderingGroupLabel = "排序（阶段与 Recent）";
	const activityWindowGroupLabel = "时间窗（置顶、搁置、运行中与正在启动的任务不受限）";
	const isViewOptionChecked = (groupLabel: string, optionName: string) =>
		withViewOptions(
			async () => (await viewOptionRadio(groupLabel, optionName).getAttribute("aria-checked")) === "true",
		);
	const recentTaskIds = () =>
		recent
			.locator("[data-cross-project-task-switcher-task-id]")
			.evaluateAll((elements) =>
				elements.map((element) => element.getAttribute("data-cross-project-task-switcher-task-id")).sort(),
			);
	// 保留真实 DOM 顺序；上面的集合断言会 sort，无法发现排序退化成项目 / Task ID。
	const backlogOrderingFixtureTaskIdsInDisplayOrder = async () =>
		(
			await recent
				.locator("[data-cross-project-task-switcher-task-id]")
				.evaluateAll((elements) =>
					elements.map((element) => element.getAttribute("data-cross-project-task-switcher-task-id")),
				)
		).filter((taskId) =>
			[input.alphaBacklogTaskId, input.betaBacklogTaskId, input.olderBacklogTaskId].some((id) => id === taskId),
		);
	const assertOrder = async (targetPage: Page) => {
		expect(
			await targetPage
				.locator('section[data-testid^="cross-project-task-switcher-section-"]')
				.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid"))),
		).toEqual(
			["pinned", "running", "prompt-cache-warm", "remaining", "shelved"].map(
				(suffix) => `cross-project-task-switcher-section-${suffix}`,
			),
		);
	};
	// 分组与范围平行：首次加载按单项目推出了 Stage，这里连分组一起切到 Action。
	await presetViewingSystemPreferencesForThisBrowserTab(page, {
		scope: "board_scope_all_projects",
		groupingMode: "action_grouping",
	});
	await page.goto(`${webUiOrigin}/${alphaWorkspaceId}`);
	await viewingSystemSectionToggleButton(recent, "Recent", "collapse").waitFor();
	await assertOrder(page);
	expect(await filter("In progress / Review").getAttribute("aria-pressed")).toBe("true");
	expect(await filter("All").getAttribute("aria-pressed")).toBe("false");
	expect(await recentRow(input.alphaBacklogTaskId).count()).toBe(0);
	await filter("All").click();
	for (const taskId of [input.alphaBacklogTaskId, input.betaBacklogTaskId, input.validationTaskId, input.doneTaskId]) {
		await recentRow(taskId).waitFor();
	}
	expect(await recentRow(input.olderBacklogTaskId).count()).toBe(0);
	expect(await recentRow(input.expiredBacklogTaskId).count()).toBe(0);
	const initialTaskIds = await recentTaskIds();
	expect(await isViewOptionChecked(orderingGroupLabel, "Conversation progress")).toBe(true);
	await chooseViewOption(orderingGroupLabel, "Recently touched");
	expect(await recentTaskIds()).toEqual(initialTaskIds);
	checks.push("分区同序（含常驻 Shelved）；All 包含近期各阶段；视图级排序切换保留没有对话进展的任务");

	await filter("Backlog").click();
	await recentRow(input.betaBacklogTaskId).waitFor();
	expect(await recentRow(input.validationTaskId).count()).toBe(0);
	expect(await recentRow(input.doneTaskId).count()).toBe(0);
	expect(await chooseViewOption(orderingGroupLabel, "Conversation progress")).toContain("Description 更新时间倒序");
	expect(await backlogOrderingFixtureTaskIdsInDisplayOrder()).toEqual([
		input.alphaBacklogTaskId,
		input.betaBacklogTaskId,
	]);
	await filter("已结案").click();
	await recentRow(input.doneTaskId).waitFor();
	expect(await filter("Backlog").getAttribute("aria-pressed")).toBe("true");
	expect(await filter("已结案").getAttribute("aria-pressed")).toBe("true");
	await filter("In progress / Review").click();
	await recentRow(input.alphaFocusTaskId).waitFor();
	await filter("All").click();
	expect(await filter("Backlog").getAttribute("aria-pressed")).toBe("false");
	expect(await filter("All").getAttribute("aria-pressed")).toBe("true");
	await filter("Validation").click();
	expect(await recentTaskIds()).toEqual([input.validationTaskId]);
	await filter("Validation").click();
	expect(await filter("All").getAttribute("aria-pressed")).toBe("true");
	checks.push("阶段多选取并集，In progress / Review 可组合，All 和取消最后一项均重置为全部");

	// 项目筛选是视图级的（作用于所有分区），存的是排除集：默认全部可见，取消勾选即隐藏该项目。
	const projectFilterTrigger = page.getByRole("button", { name: "Filter tasks by project and device", exact: true });
	await projectFilterTrigger.click();
	const projectChoices = page.getByRole("dialog", { name: "Choose projects and devices" });
	const alphaProjectCheckbox = projectChoices.getByRole("checkbox", { name: "e2e-project-alpha", exact: true });
	const betaProjectCheckbox = projectChoices.getByRole("checkbox", { name: "e2e-project-beta", exact: true });
	expect(await projectChoices.getByRole("checkbox", { name: "All projects", exact: true }).isChecked()).toBe(true);
	await betaProjectCheckbox.uncheck();
	await observeUntil(async () => (await recentRow(input.betaBacklogTaskId).count()) === 0, "排除另一个项目");
	await betaProjectCheckbox.check();
	await recentRow(input.betaBacklogTaskId).waitFor();
	await alphaProjectCheckbox.uncheck();
	await observeUntil(async () => (await recentRow(input.alphaBacklogTaskId).count()) === 0, "排除当前项目");
	await projectChoices.getByRole("searchbox", { name: "Search projects", exact: true }).fill("e2e-project-beta");
	expect(await projectChoices.getByRole("checkbox").count()).toBe(2);
	await page.keyboard.press("Escape");
	await filter("Validation").click();
	expect(await recentTaskIds()).toEqual([]);
	await projectFilterTrigger.click();
	await projectChoices.getByRole("checkbox", { name: "All projects", exact: true }).check();
	await page.keyboard.press("Escape");
	await recentRow(input.validationTaskId).waitFor();
	await filter("All").click();
	checks.push("项目默认全部可见，可搜索并按项目排除；项目筛选与阶段并集取交集，All projects 恢复全部项目");

	// 视图级时间窗取代 Recent 的「Show older」：30 天档按需读扩展快照。
	await chooseViewOption(activityWindowGroupLabel, "30 天");
	await recentRow(input.olderBacklogTaskId).waitFor();
	expect(await recentRow(input.expiredBacklogTaskId).count()).toBe(0);
	expect(await backlogOrderingFixtureTaskIdsInDisplayOrder()).toEqual([
		input.alphaBacklogTaskId,
		input.betaBacklogTaskId,
		input.olderBacklogTaskId,
	]);
	for (const [suffix, title] of [
		["remaining", "Recent"],
		["prompt-cache-warm", "Cache warm · your turn"],
	]) {
		const group = section(suffix);
		const toggle = group.getByRole("button", { name: `Collapse ${title}`, exact: true });
		await toggle.focus();
		await toggle.press("Enter");
		expect((await group.boundingBox())?.width).toBe(40);
		const expand = group.getByRole("button", { name: `Expand ${title}`, exact: true });
		expect(await expand.evaluate((element) => element === element.ownerDocument.activeElement)).toBe(true);
		await page.screenshot({ path: join(evidenceOutputDirectory, `${suffix}-board-collapsed.png`) });
		await expand.press("Enter");
		expect((await group.boundingBox())?.width).toBeGreaterThanOrEqual(260);
	}
	await page.screenshot({ path: join(evidenceOutputDirectory, "recent-board-expanded.png") });
	checks.push("统一 7 / 30 天窗口；Recent 与 Cache warm 可收为 40px 窄列，键盘切换保留焦点");

	const initialUrl = page.url();
	await filter("Backlog").click();
	await openTaskFromViewingSystemRow(recentRow(input.betaBacklogTaskId));
	const editor = page.getByRole("dialog").filter({ hasText: "编辑 Backlog 任务" });
	await editor.waitFor();
	expect(page.url()).toBe(initialUrl);
	await editor.getByRole("button", { name: "关闭任务编辑器", exact: true }).click();
	await editor.waitFor({ state: "detached" });
	expect(await backlogOrderingFixtureTaskIdsInDisplayOrder()).toEqual([
		input.alphaBacklogTaskId,
		input.betaBacklogTaskId,
		input.olderBacklogTaskId,
	]);
	await openTaskFromViewingSystemRow(recentRow(input.betaBacklogTaskId));
	await editor.waitFor();
	await editor.getByPlaceholder("描述要完成的任务…").fill("跨项目 Backlog 原地编辑已保存");
	await editor.getByRole("button", { name: /^保存更改/ }).click();
	await editor.waitFor({ state: "detached" });
	await observeUntil(
		async () => (await input.readBetaBacklogTask()).prompt === "跨项目 Backlog 原地编辑已保存",
		"跨项目编辑保存",
	);
	expect(page.url()).toBe(initialUrl);
	const backlogTaskIdsAfterDescriptionEdit = [
		input.betaBacklogTaskId,
		input.alphaBacklogTaskId,
		input.olderBacklogTaskId,
	];
	await observeUntil(
		async () =>
			JSON.stringify(await backlogOrderingFixtureTaskIdsInDisplayOrder()) ===
			JSON.stringify(backlogTaskIdsAfterDescriptionEdit),
		"跨项目 Description 编辑后实时更新排序",
	);
	await page.screenshot({ path: join(evidenceOutputDirectory, "recent-board-backlog-description-order.png") });
	checks.push(
		"Backlog 的 Conversation progress 按 Description 兜底；只打开不重排，编辑保存后实时重排，30 天时间窗沿用顺序",
	);

	await filter("All").click();
	await openTaskFromViewingSystemRow(recentRow(input.alphaFocusTaskId));
	await page.getByRole("button", { name: "Back to board", exact: true }).waitFor();
	await assertOrder(page);
	await showStageFilters(page, recent);
	await filter("Backlog").click();
	expect(await backlogOrderingFixtureTaskIdsInDisplayOrder()).toEqual(backlogTaskIdsAfterDescriptionEdit);
	await page.screenshot({ path: join(evidenceOutputDirectory, "recent-focus-backlog-description-order.png") });
	await filter("All").click();
	await filter("已结案").click();
	await recentRow(input.doneTaskId).waitFor();
	await page.locator("[data-cross-project-focused-task-outside-sections]").waitFor();
	await hideStageFiltersPopover(page);
	await viewingSystemSectionToggleButton(recent, "Recent", "collapse").click();
	await viewingSystemSectionToggleButton(section("prompt-cache-warm"), "Cache warm · your turn", "collapse").click();
	await page.screenshot({ path: join(evidenceOutputDirectory, "recent-focus-collapsed-with-focused-task.png") });
	await page.getByRole("button", { name: "Back to board", exact: true }).click();
	await viewingSystemSectionToggleButton(recent, "Recent", "expand").click();
	expect(await filter("已结案").getAttribute("aria-pressed")).toBe("true");
	await filter("All").click();
	await openTaskFromViewingSystemRow(recentRow(input.betaFocusTaskId));
	await observeUntil(
		async () => page.url().includes(`/${betaWorkspaceId}?task=${input.betaFocusTaskId}`),
		"跨项目 Focus 导航",
	);
	await viewingSystemSectionToggleButton(section("prompt-cache-warm"), "Cache warm · your turn", "expand").waitFor();
	await page.reload();
	await viewingSystemSectionToggleButton(recent, "Recent", "collapse").waitFor();
	await showStageFilters(page, recent);
	expect(await filter("In progress / Review").getAttribute("aria-pressed")).toBe("true");
	await hideStageFiltersPopover(page);
	// 分区展开态按分区 ID 持久化，刷新后保留；阶段筛选刷新回默认。
	await viewingSystemSectionToggleButton(section("prompt-cache-warm"), "Cache warm · your turn", "expand").waitFor();
	expect(await isViewOptionChecked(orderingGroupLabel, "Conversation progress")).toBe(true);
	// 时间窗是持久的视图偏好（不同于旧 Recent 的临时「Show older」），刷新后仍是 30 天，二十天前的任务保留。
	expect(await isViewOptionChecked(activityWindowGroupLabel, "30 天")).toBe(true);
	await showStageFilters(page, recent);
	await filter("All").click();
	await filter("Backlog").click();
	await recentRow(input.betaBacklogTaskId).waitFor();
	await recentRow(input.alphaBacklogTaskId).waitFor();
	expect(await backlogOrderingFixtureTaskIdsInDisplayOrder()).toEqual(backlogTaskIdsAfterDescriptionEdit);
	await chooseViewOption(activityWindowGroupLabel, "7 天");
	await observeUntil(
		async () =>
			JSON.stringify(await backlogOrderingFixtureTaskIdsInDisplayOrder()) ===
			JSON.stringify(backlogTaskIdsAfterDescriptionEdit.slice(0, 2)),
		"切回 7 天后二十天前的任务退出",
	);
	await showStageFilters(page, recent);
	await filter("All").click();
	await filter("In progress / Review").click();
	await hideStageFiltersPopover(page);
	checks.push("Focus 筛选外任务保留独立焦点卡；跨视图与跨项目保留筛选和折叠，刷新后阶段筛选回默认、折叠与时间窗保留");

	const browser = page.context().browser();
	if (!browser) throw new Error("缺少隔离浏览器");
	const mobileContext = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true,
		storageState: await page.context().storageState(),
	});
	try {
		const mobilePage = await mobileContext.newPage();
		await mobilePage.goto(`${webUiOrigin}/${alphaWorkspaceId}`);
		await mobilePage.getByTestId("board-scope-all-projects-home-page-stacked-panel-on-mobile").waitFor();
		await assertOrder(mobilePage);
		const mobileRecent = mobilePage.getByTestId("cross-project-task-switcher-section-remaining");
		const mobileFilters = stageFiltersOf(mobilePage);
		await showStageFilters(mobilePage, mobileRecent, true);
		expect(
			await mobileFilters
				.getByRole("button", { name: "In progress / Review", exact: true })
				.getAttribute("aria-pressed"),
		).toBe("true");
		await mobileFilters.getByRole("button", { name: "All", exact: true }).tap();
		await mobileFilters.getByRole("button", { name: "Backlog", exact: true }).tap();
		await mobileFilters.getByRole("button", { name: "已结案", exact: true }).tap();
		await mobileRecent.locator(`[data-cross-project-task-switcher-task-id="${input.doneTaskId}"]`).waitFor();
		const bounds = await mobileRecent.boundingBox();
		expect(bounds?.x).toBeGreaterThanOrEqual(0);
		expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(391);
		await mobilePage.screenshot({ path: join(evidenceOutputDirectory, "recent-mobile-stage-combination.png") });
		await hideStageFiltersPopover(mobilePage);
		await viewingSystemSectionToggleButton(mobileRecent, "Recent", "collapse").tap();
		await viewingSystemSectionToggleButton(mobileRecent, "Recent", "expand").tap();
		await mobilePage.reload();
		await showStageFilters(mobilePage, mobileRecent, true);
		expect(
			await mobileFilters
				.getByRole("button", { name: "In progress / Review", exact: true })
				.getAttribute("aria-pressed"),
		).toBe("true");
		checks.push("手机触屏阶段多选、展开收起与刷新默认，无横向溢出");
	} finally {
		await mobileContext.close();
	}

	writeFileSync(join(evidenceOutputDirectory, "recent-browser-results.json"), JSON.stringify({ checks }, null, 2));
}
