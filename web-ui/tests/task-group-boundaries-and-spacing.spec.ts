import { expect, type Page, test } from "@playwright/test";
import { openIsolatedFocusViewCompactGroupHeadersBrowserHarness } from "./focus-view-group-header-browser-test-helpers";

async function expectTaskGroupBoundariesAndHeadingContrast(page: Page) {
	const errors = await page.locator(".kb-task-group").evaluateAll((groups) => {
		const errors: string[] = [];
		const canvas = document.createElement("canvas");
		canvas.width = canvas.height = 1;
		const context = canvas.getContext("2d")!;
		const luminance = (color: string) => {
			context.fillStyle = color;
			context.fillRect(0, 0, 1, 1);
			const channels = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((channel) => {
				const value = channel / 255;
				return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
			});
			return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
		};
		for (const group of groups) {
			const bounds = group.getBoundingClientRect();
			if (!bounds.width || !bounds.height) continue;
			const style = getComputedStyle(group);
			if (
				[style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].some(
					(width) => width !== "1px",
				)
			)
				errors.push("分组未使用完整的 1px 边框");
			if (style.borderRadius !== "4px") errors.push("分组圆角不是 4px");
			const header = group.querySelector<HTMLElement>(".kb-task-group-header")!;
			const headerStyle = getComputedStyle(header);
			if (headerStyle.backgroundColor === style.backgroundColor) errors.push("标题缺少着色底");
			if (headerStyle.borderBottomWidth !== "1px") errors.push("标题缺少细分隔线");
			for (const title of header.querySelectorAll<HTMLElement>(
				".font-semibold:not(.sr-only), .tabular-nums, span.text-xs",
			)) {
				const foreground = luminance(getComputedStyle(title).color);
				const background = luminance(headerStyle.backgroundColor);
				const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
				if (contrast < 4.5)
					errors.push(
						`${document.documentElement.dataset.theme} 标题文字「${title.textContent}」对比度不足：${contrast.toFixed(2)}（${title.className}）`,
					);
			}
			const firstCard = group.querySelector<HTMLElement>("[data-cross-project-task-switcher-task-id]");
			if (firstCard?.getBoundingClientRect().width) {
				const cardBounds = firstCard.getBoundingClientRect();
				if (Math.abs(cardBounds.left - bounds.left - 3) > 1) errors.push("卡片到分组内缘不是 2px");
				if (cardBounds.right > bounds.right - 1) errors.push("卡片超出分组右侧边框");
			}
		}
		if (document.documentElement.scrollWidth > innerWidth) errors.push("页面意外横向溢出");
		return errors;
	});
	expect(errors).toEqual([]);
}

// current = 单项目范围 + Stage 分组；all = 所有项目范围 + Action 分组。两者走同一套首页与 Focus View 呈现。
for (const scope of ["current", "all"] as const) {
	for (const view of ["focus", "board"] as const) {
		for (const width of [1440, 1024, 768, 390, 320]) {
			test(`${scope} ${view} ${width}px 分组边界、Pinned、长标题及明暗主题`, async ({ browser }) => {
				const context = await browser.newContext({
					viewport: { width, height: 900 },
					isMobile: width <= 768,
					hasTouch: width <= 768,
				});
				try {
					const page = await context.newPage();
					const pageErrors = await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, scope, {
						view,
						usesGroupBoundaryFixtures: true,
					});
					await page.mouse.move(width - 1, 1);
					await expect(page.locator(".kb-task-group").first()).toContainText("Pinned");
					for (const theme of ["graphite", "light", "high-contrast-dark", "high-contrast-light"]) {
						await page
							.locator("html")
							.evaluate((element, theme) => element.setAttribute("data-theme", theme), theme);
						await expectTaskGroupBoundariesAndHeadingContrast(page);
						if (theme === "light")
							await page.screenshot({ path: test.info().outputPath(`${scope}-${view}-${width}-light.png`) });
					}
					if (view === "focus" || width <= 768) {
						const toolbarMetrics = await page
							.locator('[data-testid="viewing-system-panel-toolbar"]')
							.evaluate((bar) => {
								const barRect = bar.getBoundingClientRect();
								const buttons = [...bar.querySelectorAll<HTMLButtonElement>("button")].filter((button) => {
									const rect = button.getBoundingClientRect();
									return rect.width > 0 && rect.height > 0;
								});
								return {
									barRight: barRect.right,
									buttons: buttons.map((button) => {
										const rect = button.getBoundingClientRect();
										return {
											label: button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "",
											top: rect.top,
											bottom: rect.bottom,
											left: rect.left,
											right: rect.right,
											height: rect.height,
											scrollWidth: button.scrollWidth,
											clientWidth: button.clientWidth,
										};
									}),
								};
							});
						expect(toolbarMetrics.buttons.length).toBeGreaterThan(0);
						for (const button of toolbarMetrics.buttons) {
							expect(button.height, button.label).toBeGreaterThanOrEqual(27);
							expect(button.height, button.label).toBeLessThanOrEqual(29);
							expect(button.right, button.label).toBeLessThanOrEqual(toolbarMetrics.barRight + 1);
							if (button.label === "Create task") {
								expect(button.scrollWidth, "Create task 文本不得溢出按钮盒").toBeLessThanOrEqual(
									button.clientWidth + 1,
								);
							}
						}
						for (let index = 0; index < toolbarMetrics.buttons.length; index++) {
							for (let otherIndex = index + 1; otherIndex < toolbarMetrics.buttons.length; otherIndex++) {
								const first = toolbarMetrics.buttons[index]!;
								const second = toolbarMetrics.buttons[otherIndex]!;
								const verticallyOverlaps = first.top < second.bottom - 1 && second.top < first.bottom - 1;
								const horizontallyOverlaps = first.left < second.right - 1 && second.left < first.right - 1;
								expect(
									verticallyOverlaps && horizontallyOverlaps,
									`${first.label} 与 ${second.label} 不得重叠`,
								).toBe(false);
							}
						}
						const scrollRoot = page.locator("[data-task-card-column-scroll-container]");
						const offsets = await scrollRoot.evaluate((root) => {
							const group = root.querySelector(".kb-task-group")!.getBoundingClientRect();
							const bounds = root.getBoundingClientRect();
							return [group.left - bounds.left, bounds.left + root.clientWidth - group.right];
						});
						expect(offsets).toEqual([2, 2]);
						const pinnedBounds = (await page.locator(".kb-task-group").first().boundingBox())!;
						expect((await scrollRoot.boundingBox())!.y - pinnedBounds.y - pinnedBounds.height).toBe(4);
						await expect(
							page.locator('[data-focus-view-group-header][data-presentation="standard"]').first(),
						).toHaveCSS("font-size", view === "focus" ? "13px" : "14px");
					} else {
						const gaps = await page
							.locator(
								'[data-testid="board-scope-all-projects-home-page-cross-project-task-switcher-section-columns-board"] > div',
							)
							.last()
							.evaluate((root) => {
								const groups = [...root.querySelectorAll<HTMLElement>(":scope > .kb-task-group")];
								return groups.slice(1).map((group, index) => {
									const previous = groups[index]!.getBoundingClientRect();
									const current = group.getBoundingClientRect();
									return current.left - previous.right;
								});
							});
						expect(gaps.length).toBeGreaterThan(0);
						for (const gap of gaps) expect(gap).toBeCloseTo(4, 0);
					}
					await page.locator("html").evaluate((element) => element.setAttribute("data-theme", "graphite"));
					await page.screenshot({ path: test.info().outputPath(`${scope}-${view}-${width}.png`) });
					expect(pageErrors).toEqual([]);
				} finally {
					await context.close();
				}
			});
		}
	}
}

for (const scenario of [
	{
		name: "桌面 260px 窄侧栏 All projects 完整五控件折行不挤压",
		viewportWidth: 1280,
		view: "focus" as const,
		panelWidthPx: 260,
	},
	{ name: "移动端 320px 看板 All projects 完整工具栏不重叠不溢出", viewportWidth: 320, view: "board" as const },
	{ name: "移动端 360px 看板 All projects 完整工具栏不重叠不溢出", viewportWidth: 360, view: "board" as const },
	{ name: "移动端 390px 看板 All projects 完整工具栏不重叠不溢出", viewportWidth: 390, view: "board" as const },
]) {
	test(scenario.name, async ({ browser }) => {
		const isMobile = scenario.viewportWidth <= 768;
		const context = await browser.newContext({
			viewport: { width: scenario.viewportWidth, height: 900 },
			isMobile,
			hasTouch: isMobile,
		});
		try {
			const page = await context.newPage();
			const pageErrors = await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "all", {
				view: scenario.view,
				usesFullToolbarControls: true,
				panelWidthPx: scenario.panelWidthPx,
			});
			const toolbar = page.locator('[data-testid="viewing-system-panel-toolbar"]');
			await expect(toolbar).toBeVisible();
			await expect(toolbar.getByRole("button", { name: "Create task", exact: true })).toBeVisible();
			await expect(toolbar.getByTestId("viewing-system-project-device-filter")).toBeVisible();
			await expect(toolbar.getByTestId("viewing-system-view-controls")).toBeVisible();
			if (scenario.view === "focus") {
				await expect(toolbar.getByRole("button", { name: "隐藏任务列表", exact: true })).toBeVisible();
				await expect(toolbar.getByRole("button", { name: "已删除 Task", exact: true })).toBeVisible();
			}
			const metrics = await toolbar.evaluate((bar) => {
				const barRect = bar.getBoundingClientRect();
				const buttons = [...bar.querySelectorAll<HTMLButtonElement>("button")].map((button) => {
					const rect = button.getBoundingClientRect();
					return {
						label: button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "",
						top: rect.top,
						bottom: rect.bottom,
						left: rect.left,
						right: rect.right,
						height: rect.height,
						scrollWidth: button.scrollWidth,
						clientWidth: button.clientWidth,
					};
				});
				return { barLeft: barRect.left, barRight: barRect.right, buttons };
			});
			expect(metrics.buttons.length).toBeGreaterThanOrEqual(scenario.view === "focus" ? 5 : 3);
			for (const button of metrics.buttons) {
				expect(button.height, button.label).toBeGreaterThanOrEqual(27);
				expect(button.height, button.label).toBeLessThanOrEqual(29);
				expect(button.left, button.label).toBeGreaterThanOrEqual(metrics.barLeft - 1);
				expect(button.right, button.label).toBeLessThanOrEqual(metrics.barRight + 1);
				if (button.label === "Create task") {
					expect(button.scrollWidth, "Create task 文本不得溢出按钮盒").toBeLessThanOrEqual(button.clientWidth + 1);
				}
			}
			for (let index = 0; index < metrics.buttons.length; index++) {
				for (let otherIndex = index + 1; otherIndex < metrics.buttons.length; otherIndex++) {
					const first = metrics.buttons[index]!;
					const second = metrics.buttons[otherIndex]!;
					const verticallyOverlaps = first.top < second.bottom - 1 && second.top < first.bottom - 1;
					const horizontallyOverlaps = first.left < second.right - 1 && second.left < first.right - 1;
					expect(verticallyOverlaps && horizontallyOverlaps, `${first.label} 与 ${second.label} 不得重叠`).toBe(
						false,
					);
				}
			}
			expect(pageErrors).toEqual([]);
		} finally {
			await context.close();
		}
	});
}
