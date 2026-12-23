import { expect, test } from "@playwright/test";
import {
	openIsolatedFocusViewCompactGroupHeadersBrowserHarness,
	setFocusViewTaskListScrollFractionAndWaitForLayout,
} from "./focus-view-group-header-browser-test-helpers";

// 焦点任务的源行（定位源）与上下沿的焦点副本；harness 的 current = 单项目范围 + Stage 分组的统一任务视图。
const focusedCardSelector = '[data-cross-project-focused-task-scroll-anchor="isolated-focus:in_progress-0"]';
const focusedCopySelector = "[data-cross-project-focused-task-sticky-edge]";
const topRailSelector = '.kb-stage-header-rail[data-edge="top"]';

// 直接使用真实 ViewingSystemPanel，取代手抄分类器与固定单行高度的合成页面。
test("焦点卡大幅跳过视口时切换上下副本，回到视口后恢复唯一真实卡", async ({ page }) => {
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current");
	const focusedCard = page.locator(focusedCardSelector);
	await setFocusViewTaskListScrollFractionAndWaitForLayout(page, 0);
	await expect(page.locator(`.kb-stage-header-rail[data-edge="bottom"] ${focusedCopySelector}`)).toHaveCount(1);
	await expect(focusedCard).toHaveCount(1);
	await expect(focusedCard).toHaveCSS("visibility", "hidden");
	await setFocusViewTaskListScrollFractionAndWaitForLayout(page, 1);
	await expect(page.locator(`${topRailSelector} ${focusedCopySelector}`)).toHaveCount(1);
	await expect(focusedCard).toHaveCount(1);
	await expect(focusedCard).toHaveCSS("visibility", "hidden");
	const ids = await page
		.locator(`${topRailSelector} [data-focus-view-group-header-rail-entry]`)
		.evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-focus-view-group-header-rail-entry")));
	expect(ids.slice(0, 2)).toEqual(["backlog", "in_progress"]);
	await focusedCard.evaluate((card) => card.scrollIntoView({ block: "center", inline: "nearest" }));
	await expect(page.locator(focusedCopySelector)).toHaveCount(0);
	await expect(focusedCard).toHaveCSS("visibility", "visible");
});

test("在可见分组折叠焦点阶段，唯一真实卡继续留存", async ({ page }) => {
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current");
	const focusedCard = page.locator(focusedCardSelector);
	await focusedCard.evaluate((card) => card.scrollIntoView({ block: "center", inline: "nearest" }));
	await expect(page.locator(focusedCopySelector)).toHaveCount(0);
	const section = page.getByTestId("cross-project-task-switcher-section-in-progress");
	await section.getByRole("button", { name: "收起 In Progress", exact: true }).click();
	await expect(section.getByRole("button", { name: "展开 In Progress", exact: true })).toHaveAttribute(
		"aria-expanded",
		"false",
	);
	await expect(focusedCard).toHaveCount(1);
	await expect(focusedCard).toHaveCSS("visibility", "visible");
	await expect(section.locator('[data-cross-project-task-switcher-task-id="in_progress-1"]')).toHaveCount(0);
});

test("从顶轨道折叠已滚过的焦点阶段，副本与真实卡身份继续唯一", async ({ page }) => {
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current");
	await setFocusViewTaskListScrollFractionAndWaitForLayout(page, 1);
	await page.locator(topRailSelector).getByRole("button", { name: "收起 In Progress", exact: true }).click();
	await expect(
		page.locator(topRailSelector).getByRole("button", { name: "展开 In Progress", exact: true }),
	).toHaveAttribute("aria-expanded", "false");
	await expect(page.locator(focusedCopySelector)).toHaveCount(1);
	await expect(page.locator(focusedCardSelector)).toHaveCount(1);
	await expect(page.locator(focusedCardSelector)).toHaveCSS("visibility", "hidden");
});

const listSelector = "[data-task-card-column-scroll-container]";
const precedingRowSelector = '[data-cross-project-task-switcher-task-id="in_progress-1"]';
const anchorSelector = "[data-cross-project-focused-task-scroll-anchor]";

for (const scope of ["current", "all"] as const) {
	test(`${scope} 工具提示反复出现不增加行高，焦点及相邻行停在吸附边界内`, async ({ page }) => {
		await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, scope, {
			usesRunningToolFixture: true,
			panelWidthPx: 260,
		});
		const list = page.locator(listSelector);
		const preceding = list.locator(precedingRowSelector);
		const anchor = list.locator(anchorSelector);
		await anchor.evaluate(async (card) => {
			const root = card.closest("[data-task-card-column-scroll-container]")!;
			const rail = document.querySelector('.kb-stage-header-rail[data-edge="bottom"]')!;
			root.scrollTop += card.getBoundingClientRect().bottom - rail.getBoundingClientRect().top + 6;
			await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
		});
		const readGeometry = () =>
			list.evaluate((root) => {
				const card = root.querySelector("[data-cross-project-focused-task-scroll-anchor]")!;
				return [
					root.scrollTop,
					card.getBoundingClientRect().top,
					card.nextElementSibling!.getBoundingClientRect().top,
				];
			});
		const initial = await readGeometry();
		const height = (await preceding.boundingBox())!.height;
		const notice = preceding.locator("[data-task-card-legal-background-work-notice]");
		for (const running of [true, false, true, false]) {
			await page.getByRole("button", { name: "切换工具执行" }).click();
			await expect(notice).toHaveCount(running ? 1 : 0);
			if (running) {
				await expect(notice).toHaveAttribute("aria-label", "命令/工具执行中");
				await expect(notice.locator("svg")).toBeVisible();
				await expect(notice).toHaveAttribute("title", /命令\/工具执行中/);
				await expect(
					preceding.locator("[data-cross-project-task-switcher-compact-row-open-task]"),
				).toHaveAccessibleDescription("命令/工具执行中");
			}
			expect((await preceding.boundingBox())!.height).toBe(height);
			expect(await readGeometry()).toEqual(initial);
			await expect(page.locator(focusedCopySelector)).toHaveCount(0);
		}
		if (scope === "current") {
			// Stage 里中断状态既增删卡片提示行，又更新组头的中断数，不能因组头换节点漏掉校正。
			for (const interrupted of [true, false]) {
				await page.getByRole("button", { name: "切换运行中断" }).click();
				await expect(list.locator("[data-stage-section-interrupted-count]")).toHaveCount(interrupted ? 1 : 0);
				await expect(preceding.locator("[data-task-card-interrupted-notice]")).toHaveCount(interrupted ? 1 : 0);
				const [, focus, neighbor] = await readGeometry();
				expect(Math.abs(focus - initial[1])).toBeLessThanOrEqual(1);
				expect(Math.abs(neighbor - initial[2])).toBeLessThanOrEqual(1);
				await expect(page.locator(focusedCopySelector)).toHaveCount(0);
			}
		}
	});
}

test("手动滚动后，上方行与 Pinned 自动变高变矮逐帧保持原位，下方行变化不滚动", async ({ page }) => {
	// 给 Pinned 留够自然增高的空间，避免触及 50% 限高。
	await page.setViewportSize({ width: 1280, height: 900 });
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current", {
		usesPinnedFixtures: true,
		usesRunningToolFixture: true,
	});
	const samples = await page.locator(listSelector).evaluate(async (root) => {
		const frame = () => new Promise(requestAnimationFrame);
		const card = root.querySelector<HTMLElement>("[data-cross-project-focused-task-scroll-anchor]")!;
		const above = root.querySelector<HTMLElement>('[data-cross-project-task-switcher-task-id="in_progress-1"]')!;
		const below = card.nextElementSibling as HTMLElement;
		const pinned = document.querySelector<HTMLElement>(
			'[data-viewing-system-section-id="pinned"] [data-cross-project-task-switcher-task-id]',
		)!;
		const y = (element: Element) => element.getBoundingClientRect().top;
		const start = y(card);
		root.scrollTop += 32;
		await frame();
		await frame();
		const base = y(card);
		const neighbor = y(below);
		const scroll = root.scrollTop;
		const heights = [above, below, pinned].map((row) => row.getBoundingClientRect().height);
		const offsets: number[] = [];
		const scrollChanges: number[] = [];
		const pins: string[] = [];
		for (const [a, b, p] of [
			[0, 32, 0],
			[32, 0, 0],
			[0, 0, 0],
			[0, 0, 14],
			[0, 0, 0],
		]) {
			above.style.minHeight = `${heights[0] + a}px`;
			below.style.minHeight = `${heights[1] + b}px`;
			pinned.style.minHeight = `${heights[2] + p}px`;
			for (let i = 0; i < 3; i++) {
				await frame();
				offsets.push(Math.abs(y(card) - base), Math.abs(y(below) - neighbor));
				pins.push(root.getAttribute("data-cross-project-focused-task-pin-state")!);
			}
			scrollChanges.push(root.scrollTop - scroll);
		}
		return { manual: start - base, offsets, pins, scrollChanges };
	});
	expect(samples.manual).toBe(32);
	expect(samples.scrollChanges).toEqual([0, 32, 0, 14, 0]);
	expect(Math.max(...samples.offsets)).toBeLessThanOrEqual(1);
	expect(new Set(samples.pins)).toEqual(new Set(["hidden"]));
});

test("纯样式引起的高度变化自动补偿，手动固定展开保留原滚动落点", async ({ page }) => {
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current", { usesRunningToolFixture: true });
	const list = page.locator(listSelector);
	const anchor = list.locator(anchorSelector);
	const above = list.locator(precedingRowSelector);
	const initial = (await anchor.boundingBox())!.y;
	const scroll = () => list.evaluate((root) => root.scrollTop);
	const start = await scroll();
	const height = (await above.boundingBox())!.height;
	const style = await page.addStyleTag({
		content: `${listSelector} ${precedingRowSelector} { min-height: ${height + 40}px; }`,
	});
	await expect.poll(scroll).toBe(start + 40);
	expect((await anchor.boundingBox())!.y).toBe(initial);
	await style.evaluate((element) => element.remove());
	await expect.poll(scroll).toBe(start);
	await above.hover();
	await page.getByRole("button", { name: "Keep expanded in list", exact: true }).click();
	await expect(above).toHaveAttribute(
		"data-cross-project-task-switcher-row-in-place-expansion-state",
		"kept_expanded_in_list",
	);
	expect((await above.boundingBox())!.height).toBeGreaterThan(height);
	expect(await scroll()).toBe(start);
});

test("顶部无法继续向上补偿时不留白，反向增高从实际落点开始", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 1100 });
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "all", { usesRunningToolFixture: true });
	const list = page.locator(listSelector);
	const anchor = list.locator(anchorSelector);
	const above = list.locator(precedingRowSelector);
	const grow = () =>
		above.evaluate((row) => {
			row.style.paddingBottom = "24px";
		});
	await grow();
	await setFocusViewTaskListScrollFractionAndWaitForLayout(page, 0);
	await expect(anchor).toHaveCSS("visibility", "visible");
	const before = (await anchor.boundingBox())!.y;
	await above.evaluate((row) => {
		row.style.paddingBottom = "";
	});
	await expect.poll(async () => (await anchor.boundingBox())!.y).toBe(before - 24);
	expect(await list.evaluate((root) => root.scrollTop)).toBe(0);
	await grow();
	await expect.poll(() => list.evaluate((root) => root.scrollTop)).toBe(24);
	expect((await anchor.boundingBox())!.y).toBe(before - 24);
});

test("底部自动缩短导致浏览器钳制滚动位置时，只补剩余位移", async ({ page }) => {
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current", { usesRunningToolFixture: true });
	const list = page.locator(listSelector);
	const anchor = list.locator(anchorSelector);
	await list.evaluate(async (root) => {
		const rows = [...root.querySelectorAll<HTMLElement>("[data-cross-project-task-switcher-task-id]")];
		const index = rows.findIndex((row) => row.hasAttribute("data-cross-project-focused-task-scroll-anchor"));
		for (const row of rows.slice(index + 5)) row.style.display = "none";
		rows[index - 1].style.paddingBottom = "110px";
		await new Promise(requestAnimationFrame);
		root.scrollTop = root.scrollHeight - root.clientHeight - 35;
		await new Promise(requestAnimationFrame);
	});
	await expect(anchor).toHaveCSS("visibility", "visible");
	const before = (await anchor.boundingBox())!.y;
	await list.locator(precedingRowSelector).evaluate((row) => {
		row.style.paddingBottom = "";
	});
	await expect.poll(() => list.evaluate((root) => root.scrollHeight - root.clientHeight - root.scrollTop)).toBe(35);
	expect((await anchor.boundingBox())!.y).toBe(before);
});

test("Pinned 增高超过焦点与顶轨的空隙时保留源行可见", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 960 });
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current", {
		usesPinnedFixtures: true,
		usesRunningToolFixture: true,
	});
	const anchor = page.locator(listSelector).locator(anchorSelector);
	const gap = () =>
		anchor.evaluate(
			(card) =>
				card.getBoundingClientRect().top -
				document.querySelector('.kb-stage-header-rail[data-edge="top"]')!.getBoundingClientRect().bottom,
		);
	await anchor.evaluate((card) => {
		card.scrollIntoView({ block: "start" });
	});
	await expect(page.locator(focusedCopySelector)).toHaveCount(1);
	await page.locator(listSelector).evaluate((root) => {
		root.scrollTop -= 100;
	});
	await expect(page.locator(focusedCopySelector)).toHaveCount(0);
	await page.locator(listSelector).evaluate(
		(root, offset) => {
			root.scrollTop += offset;
		},
		(await gap()) - 6,
	);
	await expect.poll(gap).toBeGreaterThan(0);
	await page
		.locator('[data-viewing-system-section-id="pinned"] [data-cross-project-task-switcher-task-id]')
		.first()
		.evaluate((row) => {
			row.style.paddingBottom = "24px";
		});
	await page.evaluate(async () => {
		for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
	});
	expect(await gap()).toBeGreaterThan(0);
	await expect(anchor).toHaveCSS("visibility", "visible");
	await expect(page.locator(focusedCopySelector)).toHaveCount(0);
});

test("同一焦点源行短暂卸载并被新元素替换后仍能补偿", async ({ page }) => {
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current", { usesRunningToolFixture: true });
	const list = page.locator(listSelector);
	const anchor = list.locator(anchorSelector);
	const before = (await anchor.boundingBox())!.y;
	await anchor.evaluate(async (card) => {
		const placeholder = document.createComment("等待分批挂载");
		card.replaceWith(placeholder);
		await new Promise(requestAnimationFrame);
		placeholder.replaceWith(card.cloneNode(true));
		await new Promise(requestAnimationFrame);
	});
	await list.locator(precedingRowSelector).evaluate((row) => {
		row.style.paddingBottom = "24px";
	});
	await expect.poll(async () => (await anchor.boundingBox())!.y).toBe(before);
});

test("首卡紧跟行内组头时，Pinned 增高不会把组头和焦点卡卷入顶轨", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 960 });
	await openIsolatedFocusViewCompactGroupHeadersBrowserHarness(page, "current", { usesPinnedFixtures: true });
	const list = page.locator(listSelector);
	const pinned = page.locator('[data-viewing-system-section-id="pinned"] [data-viewing-system-scroll-root]');
	await expect(pinned).toHaveCSS("overflow-anchor", "none");
	await list.evaluate(async (root) => {
		const section = root.querySelector('[data-focus-view-group-section-id="in_progress"]')!;
		const rail = document.querySelector('.kb-stage-header-rail[data-edge="top"]')!;
		root.scrollTop += section.getBoundingClientRect().top - rail.getBoundingClientRect().bottom - 6;
		await new Promise(requestAnimationFrame);
	});
	for (const padding of ["20px", ""]) {
		await pinned
			.locator("[data-cross-project-task-switcher-task-id]")
			.first()
			.evaluate(async (row, value) => {
				row.style.paddingBottom = value;
				for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
			}, padding);
		await expect(page.locator(focusedCardSelector)).toHaveCSS("visibility", "visible");
		await expect(page.locator(focusedCopySelector)).toHaveCount(0);
	}
});
