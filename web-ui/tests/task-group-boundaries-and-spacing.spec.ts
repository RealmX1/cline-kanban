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
