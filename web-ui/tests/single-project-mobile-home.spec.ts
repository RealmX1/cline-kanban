import { expect, type Page, test } from "@playwright/test";
import { fulfillIsolatedRuntimeTrpcRequest, readIsolatedRuntimeTrpcRequest } from "./isolated-runtime-trpc-route";

// 单项目首页 = 统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）在单项目范围下的首页：
// 新标签页默认 Stage 分组，手机宽度回落竖排面板，桌面宽度横排成列。

const stackedPanel = '[data-testid="board-scope-all-projects-home-page-stacked-panel-on-mobile"]';
const panelScroll = '[data-testid="cross-project-recently-active-task-switcher-panel"]';
const row = (sectionId: string, taskId: string) =>
	`[data-cross-project-task-switcher-section="${sectionId}"][data-cross-project-task-switcher-task-id="${taskId}"]`;

async function openIsolatedSingleProjectHome(page: Page, width: number) {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	await page.setViewportSize({ width, height: 844 });
	// 所有 API 都在浏览器内截获，绝不访问真实 runtime；只读请求统一回空结果。
	await page.route("**/api/**", async (route) => {
		expect(route.request().method()).toBe("GET");
		const request = readIsolatedRuntimeTrpcRequest(route);
		await fulfillIsolatedRuntimeTrpcRequest(
			route,
			request.isBatch,
			request.calls.map(() => ({ result: { data: { tasks: [] } } })),
		);
	});
	await page.routeWebSocket("**/*", () => {});
	await page.route("**/isolated-single-project-mobile-home", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body><script type='module'>import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;const harness=document.createElement('script');harness.type='module';harness.src='/tests/single-project-mobile-home-browser-harness.tsx';document.body.append(harness);</script></body></html>",
		}),
	);
	await page.goto("/isolated-single-project-mobile-home");
	await expect(page.locator(row("backlog", "backlog-0"))).toBeVisible();
	return { pageErrors };
}

// 点行的标题位置打开（行中部的摘要元数据格自己接收指针，例如部署覆盖按钮）。目标先滚到面板中部，避开上下沿钉住的分区标题。
async function tapRowToOpen(page: Page, sectionId: string, taskId: string) {
	const target = page.locator(row(sectionId, taskId));
	await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
	const bounds = (await target.boundingBox())!;
	await target.tap({ position: { x: 48, y: bounds.height - 8 } });
}

// 分区标题的展开开关。分区标题被钉在面板上下沿时，钉住的孪生标题盖在行内标题上，点它（同一开关）。
async function tapSectionHeaderToggle(page: Page, name: string) {
	const railTwin = page.getByTestId("stage-header-rail").getByRole("button", { name, exact: true });
	if (await railTwin.count()) await railTwin.first().tap();
	else await page.getByRole("button", { name, exact: true }).first().tap();
}

async function renderedSectionIdsInOrder(page: Page): Promise<string[]> {
	return page
		.locator("section[data-viewing-system-section-id]")
		.evaluateAll((sections) =>
			sections.map((section) => section.getAttribute("data-viewing-system-section-id") ?? ""),
		);
}

test.describe("单项目手机首页", () => {
	test.use({ hasTouch: true });
	test("各手机断点竖排 Stage 分区，Done 与 Shelved 默认收起，置顶副本不持有主行锚点", async ({ page }) => {
		const { pageErrors } = await openIsolatedSingleProjectHome(page, 320);
		for (const width of [320, 375, 390, 768]) {
			await page.setViewportSize({ width, height: 844 });
			await expect(page.locator(stackedPanel)).toBeVisible();
			// 新标签页在单项目范围下默认 Stage 分组。
			await expect(page.getByTestId("viewing-system-view-controls")).toHaveAttribute(
				"data-viewing-system-grouping-mode",
				"task_stage_grouping",
			);
			expect(await renderedSectionIdsInOrder(page)).toEqual([
				"pinned",
				"backlog",
				"in_progress",
				"review",
				"validation",
				"trash",
				"shelved",
			]);
			const layout = await page
				.locator(`${panelScroll} > section[data-viewing-system-section-id]`)
				.evaluateAll((sections) =>
					sections.map((section) => {
						const box = section.getBoundingClientRect();
						return { top: box.top, bottom: box.bottom, left: box.left, width: box.width };
					}),
				);
			for (let index = 1; index < layout.length; index++) {
				expect(layout[index]!.top).toBeGreaterThanOrEqual(layout[index - 1]!.bottom - 0.5);
				expect(layout[index]!.left).toBe(layout[0]!.left);
			}
			expect(layout[0]!.width).toBeLessThanOrEqual(width);
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
			await expect(page.getByRole("button", { name: "展开 Done", exact: true }).first()).toBeAttached();
			await expect(page.getByRole("button", { name: "展开 Shelved", exact: true }).first()).toBeAttached();
			await expect(page.locator(row("trash", "trash-0"))).toHaveCount(0);
			// 手机首页不渲染冗余页头（项目名与计数摘要），工具栏内 Create task 与 View 控件等高对齐。
			await expect(page.locator(`${stackedPanel} > header`)).toHaveCount(0);
			await expect(page.locator("h1")).toHaveCount(0);
			await expect(page.getByTestId("board-scope-all-projects-home-page-summary")).toHaveCount(0);
			const createTaskBox = (await page.getByRole("button", { name: "Create task", exact: true }).boundingBox())!;
			const viewControlsBox = (await page.getByTestId("viewing-system-view-controls").boundingBox())!;
			expect(Math.abs(createTaskBox.height - viewControlsBox.height)).toBeLessThanOrEqual(1);
			// 行是精简行：卡片动作保持收起态、简介不铺开。
			const backlogRow = page.locator(row("backlog", "backlog-0"));
			await expect(backlogRow.locator("[data-task-card-action-toolbar-expanded-actions]")).toBeHidden();
			await expect(backlogRow).not.toContainText("完整任务简介与操作只在显式展开后显示。");
			// Pinned 是副本：不挂主行锚点，主行仍在自己的阶段里。
			const pinnedCopy = page.locator(row("pinned", "in_progress-0"));
			await expect(pinnedCopy).toHaveCount(1);
			await expect(pinnedCopy).not.toHaveAttribute("data-verification-anchor");
			await expect(page.locator(row("in_progress", "in_progress-0"))).toHaveAttribute(
				"data-verification-anchor",
				"cross-project-task-switcher-section-row:single-project:in_progress-0",
			);
			await page.screenshot({ path: test.info().outputPath(`single-project-mobile-home-${width}.png`) });
		}
		expect(pageErrors).toEqual([]);
	});

	test("点 Backlog 行原地打开编辑，点其他行打开任务；返回后仍停在原任务", async ({ page }) => {
		await openIsolatedSingleProjectHome(page, 390);
		await tapRowToOpen(page, "backlog", "backlog-1");
		await expect(page.locator("[data-browser-last-action]")).toHaveText("编辑:backlog-1");
		await expect(page.locator("[data-browser-opened-task]")).toHaveCount(0);
		const scroll = page.locator(panelScroll);
		const target = page.locator(row("in_progress", "in_progress-15"));
		for (let step = 0; step < 8 && (await target.count()) === 0; step++) {
			await scroll.evaluate((element) => {
				element.scrollTop = element.scrollHeight;
			});
			await page.waitForTimeout(100);
		}
		await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
		await expect(target).toBeVisible();
		const scrollTop = await scroll.evaluate((element) => element.scrollTop);
		await tapRowToOpen(page, "in_progress", "in_progress-15");
		await expect(page.locator("[data-browser-opened-task]")).toHaveAttribute(
			"data-browser-opened-task",
			"in_progress-15",
		);
		await page.getByRole("button", { name: "返回项目首页", exact: true }).tap();
		await expect.poll(() => page.locator(panelScroll).evaluate((element) => element.scrollTop)).toBe(scrollTop);
		await expect(page.locator(row("in_progress", "in_progress-15"))).toBeInViewport();
	});

	test("Done 与 Shelved 可展开，Done 行打开任务；搁置任务只在 Shelved；空项目各阶段留空并保留建卡入口", async ({
		page,
	}) => {
		const { pageErrors } = await openIsolatedSingleProjectHome(page, 390);
		await tapSectionHeaderToggle(page, "展开 Done");
		const done = page.locator(row("trash", "trash-0"));
		await expect(done).toBeAttached();
		await tapRowToOpen(page, "trash", "trash-0");
		await expect(page.locator("[data-browser-opened-task]")).toHaveAttribute("data-browser-opened-task", "trash-0");
		await page.getByRole("button", { name: "返回项目首页", exact: true }).tap();
		await tapSectionHeaderToggle(page, "展开 Shelved");
		await expect(page.locator(row("shelved", "review-1"))).toBeAttached();
		await expect(page.locator(row("review", "review-1"))).toHaveCount(0);
		await expect(page.locator(row("review", "review-0"))).toBeAttached();
		await page.evaluate(() => window.singleProjectMobileHomeBrowserFixture.showEmptyBoard());
		await expect(page.locator("[data-cross-project-task-switcher-task-id]")).toHaveCount(0);
		await expect(page.getByTestId("cross-project-task-switcher-section-backlog")).toContainText("No tasks.");
		await page.getByRole("button", { name: "Create task", exact: true }).tap();
		await expect(page.locator("[data-browser-last-action]")).toHaveText("新建任务");
		expect(pageErrors).toEqual([]);
	});

	test("触屏滑动只滚动首页，不误触打开任务", async ({ page }) => {
		await openIsolatedSingleProjectHome(page, 390);
		const scroll = page.locator(panelScroll);
		const source = (await page.locator(row("in_progress", "in_progress-1")).boundingBox())!;
		const client = await page.context().newCDPSession(page);
		await client.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: [{ x: source.x + 40, y: source.y + 6 }],
		});
		await client.send("Input.dispatchTouchEvent", {
			type: "touchMove",
			touchPoints: [{ x: source.x + 40, y: source.y - 100 }],
		});
		await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
		await expect(page.locator("[data-browser-opened-task]")).toHaveCount(0);
		await expect(page.locator("[data-browser-last-action]")).toHaveText("");
		await client.detach();
	});
});

test("桌面宽度横排成阶段列，缩到手机宽度回落竖排，分组不随宽度改变", async ({ page }) => {
	const { pageErrors } = await openIsolatedSingleProjectHome(page, 1440);
	const columns = page.getByTestId(
		"board-scope-all-projects-home-page-cross-project-task-switcher-section-columns-board",
	);
	await expect(columns).toHaveAttribute("data-viewing-system-grouping-mode", "task_stage_grouping");
	await expect(page.locator(stackedPanel)).toHaveCount(0);
	const columnTops = await columns
		.locator("section[data-viewing-system-section-id]")
		.evaluateAll((sections) => sections.map((section) => Math.round(section.getBoundingClientRect().top)));
	expect(new Set(columnTops).size).toBe(1);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.locator(stackedPanel)).toBeVisible();
	await page.setViewportSize({ width: 1440, height: 844 });
	await expect(columns).toHaveAttribute("data-viewing-system-grouping-mode", "task_stage_grouping");
	expect(pageErrors).toEqual([]);
});
