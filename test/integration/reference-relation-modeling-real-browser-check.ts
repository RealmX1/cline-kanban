import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { RuntimeBoardData } from "../../src/core/api-contract";
import type { GetRelationNeighborhoodSummaryResponse } from "../../src/core/work-unit-relation-read-api-contract";
import type { Page } from "../../web-ui/node_modules/playwright-core";

export async function runReferenceRelationModelingRealBrowserCheck(input: {
	page: Page;
	workspaceId: string;
	webUiOrigin: string;
	evidenceOutputDirectory: string;
	focusId: string;
	chainStartId: string;
	chainMiddleId: string;
	chainEndId: string;
	seedRelation: (subjectTaskId: string, anchorTaskId: string) => Promise<unknown>;
	readBoard: () => Promise<RuntimeBoardData>;
	readNeighborhood: (taskId: string) => Promise<GetRelationNeighborhoodSummaryResponse>;
	observeUntil: (predicate: () => Promise<boolean>, description: string) => Promise<void>;
	recordCheck: (description: string) => void;
}) {
	const { page, workspaceId, webUiOrigin, evidenceOutputDirectory, observeUntil, recordCheck } = input;
	await input.seedRelation(input.chainStartId, input.chainMiddleId);
	await input.seedRelation(input.chainMiddleId, input.chainEndId);
	const getEditor = () => page.getByRole("region", { name: "任务关系建模", exact: true });
	async function addReference(taskId: string, reason: string) {
		const editor = getEditor();
		await editor.getByRole("button", { name: "添加关系", exact: true }).click();
		const search = editor.getByPlaceholder("Search tasks in all projects (title, prompt or task id)");
		await search.fill(taskId);
		await editor.locator(`[data-counterpart-candidate-kanban-board-card="${workspaceId}:${taskId}"]`).first().click();
		await editor.getByRole("list", { name: "待保存关联任务" }).locator("li").last().waitFor();
		await editor.getByRole("button", { name: "详情", exact: true }).last().click();
		await editor.locator("summary").filter({ hasText: "可选详情" }).click();
		await editor.getByLabel("关系理由（可选）", { exact: true }).fill(reason);
		await editor.getByLabel("证据位置（可选，每行一个）").fill("before-edit.md");
		await editor.getByRole("button", { name: "收起详情", exact: true }).first().click();
	}
	await page.goto(`${webUiOrigin}/${workspaceId}?task=${input.focusId}`);
	await page
		.getByRole("combobox", { name: /^工作台格位/ })
		.first()
		.selectOption("cross_task_relations");
	const relations = page.getByRole("region", { name: "Relations", exact: true });
	const openRelationsMenuAction = async (region: typeof relations, label: string) => {
		const action = page.getByRole("button", { name: label, exact: true });
		if (!(await action.isVisible())) await region.getByRole("button", { name: "更多关系操作", exact: true }).click();
		await action.click();
	};
	await openRelationsMenuAction(relations, "关系图与建模");
	await addReference(input.chainStartId, "浏览器验证：人工关联焦点任务");
	await getEditor().getByRole("button", { name: "保存关系变更", exact: true }).click();
	await observeUntil(
		async () => (await input.readNeighborhood(input.focusId)).assertedRelations.length === 1,
		"焦点任务关系落账",
	);
	recordCheck("Focus View 原 Relations section 内人工新增关系");
	const graph = getEditor().getByRole("group", { name: "任务多跳关系图" });
	await graph.locator(`[data-id]`).first().waitFor();
	await getEditor().getByRole("combobox", { name: "关系图跳数" }).selectOption("3");
	await observeUntil(
		async () => (await graph.textContent())?.includes("重试启动") ?? false,
		"第三跳包含已有人工参照关系",
	);
	await page.screenshot({ path: join(evidenceOutputDirectory, "focus-relations-three-hops-desktop.png") });
	recordCheck("默认两跳可展开至三跳，人工断言关系也参与展开");
	// 宽屏全屏建模时列表与关系图并排，只有窄栏需要切换。
	const listButton = getEditor().getByRole("button", { name: "列表", exact: true });
	if (await listButton.isVisible()) await listButton.click();
	await getEditor().getByRole("button", { name: "修改", exact: true }).first().click();
	await getEditor().locator("summary").filter({ hasText: "可选详情" }).click();
	await getEditor().getByLabel("关系理由（可选）", { exact: true }).fill("浏览器验证：修改后的理由");
	await getEditor().getByLabel("证据位置（可选，每行一个）").fill("after-edit.md");
	await getEditor().getByRole("button", { name: "保存详情到草稿", exact: true }).click();
	await getEditor().getByRole("button", { name: "保存关系变更", exact: true }).click();
	await observeUntil(
		async () =>
			(await input.readNeighborhood(input.focusId)).assertedRelations.some(
				(entry) => entry.relationAssertionEvidencePointers.join() === "after-edit.md",
			),
		"修改替代旧证据",
	);
	recordCheck("修改保存替代旧证据，非追加并集");
	const foregroundReturnButton = page.locator("[data-foreground-view-return]");
	if (await foregroundReturnButton.isVisible()) await foregroundReturnButton.click();
	await page.setViewportSize({ width: 390, height: 844 });
	const mobileToolsToggle = page.getByRole("button", { name: /^(展开|收起)上方导航与工具$/ });
	await mobileToolsToggle.waitFor({ state: "visible" });
	if ((await mobileToolsToggle.getAttribute("aria-expanded")) === "false") await mobileToolsToggle.press("Enter");
	await page.getByRole("button", { name: "Sessions", exact: true }).click();
	const mobileRelations = page.getByRole("region", { name: "Relations", exact: true });
	const mobileToggle = mobileRelations.getByRole("button", { name: /^Relations/ });
	if ((await mobileToggle.getAttribute("aria-expanded")) === "false") await mobileToggle.click();
	await openRelationsMenuAction(mobileRelations, "关系图与建模");
	await getEditor().getByRole("button", { name: "关系图", exact: true }).click();
	await graph.locator(".react-flow__node").first().waitFor({ state: "visible" });
	await graph.scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(evidenceOutputDirectory, "focus-relations-mobile.png") });
	expect(
		await page.evaluate(() => {
			const browserViewport = globalThis as unknown as {
				document: { documentElement: { scrollWidth: number } };
				innerWidth: number;
			};
			return browserViewport.document.documentElement.scrollWidth <= browserViewport.innerWidth;
		}),
	).toBe(true);
	recordCheck("手机宽度可切换列表与关系图，页面无横向溢出");
	await page.setViewportSize({ width: 1600, height: 1000 });
	await page.goto(`${webUiOrigin}/${workspaceId}`);
	await page.getByRole("button", { name: "新任务", exact: true }).first().click();
	const dialog = page.getByRole("dialog", { name: "创建任务", exact: true });
	await dialog.getByRole("textbox", { name: "任务正文", exact: true }).fill("浏览器验证：创建时关联任务");
	await dialog.getByLabel("任务名称（可选）", { exact: true }).fill("[TEST]创建关系验收");
	await addReference(input.chainStartId, "浏览器验证：创建草稿关系");
	expect((await dialog.boundingBox())?.width).toBeGreaterThanOrEqual(800);
	await getEditor().getByRole("button", { name: "关系图", exact: true }).click();
	await observeUntil(
		async () => (await graph.locator(".react-flow__node").count()) >= 3,
		"创建前虚拟根和两跳关系图可见",
	);
	await graph.locator(".react-flow__node").first().waitFor({ state: "visible" });
	await getEditor().scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(evidenceOutputDirectory, "creation-pending-relations-preview.png") });
	recordCheck("创建草稿按需打开虚拟根与两跳关系图");
	const originalCount = (await input.readBoard()).columns.flatMap((column) => column.cards).length;
	// 运行时现在以同一提交保存卡片及关系。丢弃已受理请求的响应，刷新后应复用原身份。
	let lostResponse = false;
	await page.route("**/api/trpc/*", async (route) => {
		if (!lostResponse && route.request().url().includes("taskEditorCreation.submit")) {
			await route.fetch();
			lostResponse = true;
			await route.abort("failed");
		} else await route.continue();
	});
	await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
	await observeUntil(async () => lostResponse, "已丢弃首次创建响应");
	await dialog.waitFor({ state: "hidden" });
	await page.reload();
	await observeUntil(async () => {
		const saved = (await input.readBoard()).columns
			.flatMap((column) => column.cards)
			.find((card) => card.title === "[TEST]创建关系验收");
		return !!saved && (await input.readNeighborhood(saved.id)).assertedRelations.length === 1;
	}, "丢失响应后，任务和关系均已持久化");
	const cards = (await input.readBoard()).columns.flatMap((column) => column.cards);
	expect(cards.length).toBe(originalCount + 1);
	const created = cards.find((entry) => entry.title === "[TEST]创建关系验收");
	if (!created) throw new Error("创建关系验收卡片缺失");
	expect((await input.readNeighborhood(created.id)).assertedRelations.length).toBe(1);
	recordCheck("丢失创建响应后刷新仍保存原任务关系，不重复建卡");
	writeFileSync(
		join(evidenceOutputDirectory, "relation-modeling-created-task.json"),
		JSON.stringify({ taskId: created.id, cardCountBefore: originalCount, cardCountAfter: cards.length }),
	);
	await page.getByRole("button", { name: "新任务", exact: true }).first().click();
	await dialog.getByRole("textbox", { name: "任务正文", exact: true }).fill("浏览器验证：先保存关系再启动");
	await dialog.getByLabel("任务名称（可选）", { exact: true }).fill("[TEST]创建关系后启动验收");
	await addReference(input.chainStartId, "浏览器验证：启动顺序");
	await dialog
		.getByRole("textbox", { name: "任务正文", exact: true })
		.press(process.platform === "darwin" ? "Meta+Shift+Enter" : "Control+Shift+Enter");
	await dialog.waitFor({ state: "detached" });
	// 启动在服务端接续，不再有独立的浏览器启动请求。首次看到卡片进入 In Progress 时核对账本。
	await observeUntil(async () => {
		const started = (await input.readBoard()).columns
			.find((column) => column.id === "in_progress")
			?.cards.find((card) => card.title === "[TEST]创建关系后启动验收");
		if (!started) return false;
		expect((await input.readNeighborhood(started.id)).assertedRelations).toHaveLength(1);
		return true;
	}, "创建任务进入 In Progress 时关系已落账");
	recordCheck("键盘 Create & Start 进入 In Progress 时任务及参照关系均已落账");
}
