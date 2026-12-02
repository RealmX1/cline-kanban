import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { RuntimeBoardData } from "../../src/core/api-contract";
import type { Page } from "../../web-ui/node_modules/playwright-core";
import {
	clickTaskCardActionOnViewingSystemRow,
	hoverViewingSystemRowUntilFullTaskCard,
	presetViewingSystemPreferencesForThisBrowserTab,
	taskCardActionToolbarOwnedBy,
	viewingSystemMainTaskRow,
	viewingSystemSection,
	viewingSystemTaskRows,
} from "./viewing-system-real-browser-locators";

/** 复用现有隔离 HOME、runtime、CLI 与 Chromium 宿主，不触碰在线实例。 */
export async function runTaskShelvingRealBrowserCheck(input: {
	page: Page;
	webUiOrigin: string;
	workspaceId: string;
	otherWorkspaceId: string;
	focusTaskId: string;
	backlogTaskId: string;
	additionalFocusNavigationTaskId: string;
	otherTaskId: string;
	evidenceOutputDirectory: string;
	readBoard: (workspaceId: string) => Promise<RuntimeBoardData>;
	runCli: (workspaceId: string, arguments_: string[]) => Promise<unknown>;
	queryAllProjectsShelved: () => Promise<unknown>;
	restartRuntime: () => Promise<void>;
	observeUntil: (predicate: () => Promise<boolean>, description: string) => Promise<void>;
}): Promise<void> {
	const { page, workspaceId, otherWorkspaceId, focusTaskId, backlogTaskId, otherTaskId, observeUntil } = input;
	const checks: string[] = [];
	const readTask = async (taskId: string, targetWorkspaceId = workspaceId) => {
		const board = await input.readBoard(targetWorkspaceId);
		const column = board.columns.find((candidate) => candidate.cards.some((card) => card.id === taskId));
		return { card: column?.cards.find((card) => card.id === taskId), stage: column?.id };
	};
	// 单项目首页（新标签页由单项目范围推出 Stage 分组）：搁置后行离开 Review 分区，进入默认收起的 Shelved 分区。
	const row = (taskId: string, targetWorkspaceId = workspaceId) =>
		viewingSystemMainTaskRow(page, targetWorkspaceId, taskId);
	const shelvedSectionToggle = () => viewingSystemSection(page, "shelved").locator("button[aria-expanded]").first();
	expect((await readTask(focusTaskId)).stage).toBe("review");
	await viewingSystemSection(page, "review").locator(row(focusTaskId)).waitFor();
	await clickTaskCardActionOnViewingSystemRow(page, row(focusTaskId), "搁置任务");
	await observeUntil(
		async () => (await readTask(focusTaskId)).card?.taskShelvingState?.isShelved === true,
		"按钮搁置持久化",
	);
	expect((await readTask(focusTaskId)).stage).toBe("review");
	await page.mouse.move(1500, 950);
	// 搁置独占且优先于 Pinned：置顶的卡搁置后也不再有 Pinned 副本。
	await observeUntil(async () => (await viewingSystemTaskRows(page, focusTaskId).count()) === 0, "搁置后离开原分区");
	expect(await shelvedSectionToggle().getAttribute("aria-expanded")).toBe("false");
	await page.getByRole("button", { name: "Expand Shelved", exact: true }).click();
	await row(focusTaskId).waitFor();
	expect(await viewingSystemTaskRows(page, focusTaskId).count()).toBe(1);
	expect(await row(focusTaskId).textContent()).toContain("Review");
	const shelvedFullCard = await hoverViewingSystemRowUntilFullTaskCard(page, row(focusTaskId));
	expect(
		await (await taskCardActionToolbarOwnedBy(page, shelvedFullCard))
			.getByRole("button", { name: "Move task to validation", exact: true })
			.count(),
	).toBe(0);
	await page.screenshot({ path: join(input.evidenceOutputDirectory, "shelved-single-project.png") });
	checks.push("搁置保留真实 Stage；单项目首页 Shelved 默认收起；展开后只有一行、不提供移列");

	// 拖放已退役：取消搁置 / 重新搁置都走卡片按钮。
	await page.mouse.move(1500, 950);
	// 服务端已改状态不代表响应已回到浏览器；在途闸释放前紧接着的下一次卡片动作会被正确拒绝，所以等响应。
	const unshelveResponse = page.waitForResponse((response) => response.url().includes("/api/trpc/taskCardAction."));
	await clickTaskCardActionOnViewingSystemRow(page, row(focusTaskId), "取消搁置");
	await unshelveResponse;
	await observeUntil(
		async () => (await readTask(focusTaskId)).card?.taskShelvingState?.isShelved === false,
		"按钮取消搁置",
	);
	expect((await readTask(focusTaskId)).stage).toBe("review");
	await viewingSystemSection(page, "review").locator(row(focusTaskId)).waitFor();
	await page.mouse.move(1500, 950);
	await clickTaskCardActionOnViewingSystemRow(page, row(focusTaskId), "搁置任务");
	await observeUntil(
		async () => (await readTask(focusTaskId)).card?.taskShelvingState?.isShelved === true,
		"按钮重新搁置",
	);
	await viewingSystemSection(page, "shelved").locator(row(focusTaskId)).waitFor();
	checks.push("卡片按钮往返 Shelved，原 Stage 不变");

	await input.runCli(workspaceId, ["task", "shelve", "--task-id", backlogTaskId]);
	await input.runCli(otherWorkspaceId, ["task", "shelve", "--task-id", otherTaskId]);
	const repeated = await input.runCli(otherWorkspaceId, ["task", "shelve", "--task-id", otherTaskId]);
	expect(repeated).toMatchObject({
		ok: true,
		boardWasSaved: false,
		task: { column: "review", taskShelvingState: { isShelved: true } },
	});
	await input.runCli(workspaceId, ["task", "shelve", "--task-id", input.additionalFocusNavigationTaskId]);
	expect((await readTask(backlogTaskId)).stage).toBe("backlog");
	const allProjectsShelved = await input.queryAllProjectsShelved();
	expect(allProjectsShelved).toMatchObject({
		ok: true,
		groups: [
			{
				group: "shelved",
				tasks: expect.arrayContaining([
					expect.objectContaining({ taskId: otherTaskId, workspaceId: otherWorkspaceId }),
				]),
			},
		],
	});
	checks.push("真实 CLI 搁置、幂等、解除搁置及全项目分组查询，Backlog 保留原 Stage");

	// 切到所有项目范围：分组与分区展开态都不随范围变，Shelved 仍是展开的。
	await page.mouse.move(1500, 950);
	await page.getByTestId("toggle-board-scope-all-projects-button").click();
	const shelved = page.getByTestId("cross-project-task-switcher-section-shelved");
	await shelved.getByRole("button", { name: "Collapse Shelved", exact: true }).waitFor();
	for (const [taskId, targetWorkspaceId] of [
		[focusTaskId, workspaceId],
		[otherTaskId, otherWorkspaceId],
	] as const) {
		await shelved.locator(row(taskId, targetWorkspaceId)).waitFor();
		expect(await viewingSystemTaskRows(page, taskId).count()).toBe(1);
		expect(await row(taskId, targetWorkspaceId).textContent()).toContain("Review");
	}
	await page.screenshot({ path: join(input.evidenceOutputDirectory, "shelved-all-projects.png") });
	checks.push("All projects 里 Shelved 与其他分区互斥归属，跨项目任务各展示一次；展开态不随范围变");
	await page.goto(`${input.webUiOrigin}/${workspaceId}?task=${focusTaskId}`);
	await page.getByTestId("cross-project-recently-active-task-switcher-panel").waitFor();
	await shelved.locator(row(focusTaskId)).waitFor();
	await presetViewingSystemPreferencesForThisBrowserTab(page, { scope: "single_project_scope" });
	await page.goto(`${input.webUiOrigin}/${workspaceId}?task=${focusTaskId}`);
	const panel = page.getByTestId("cross-project-recently-active-task-switcher-panel");
	const shelfStage = viewingSystemSection(panel, "shelved");
	await shelfStage.locator(row(focusTaskId)).waitFor();
	expect(await shelfStage.locator("button[aria-expanded]").first().getAttribute("aria-expanded")).toBe("true");
	expect(await panel.locator(row(focusTaskId)).count()).toBe(1);
	await page.screenshot({ path: join(input.evidenceOutputDirectory, "shelved-focus-view.png") });
	// Alt+↑/↓ 按显示顺序在行间切换：在 Shelved 分区内走到相邻的搁置任务（原 Stage 各不相同）再回来。
	const shelvedTaskIdsInDisplayOrder = await shelfStage
		.locator('[data-verification-anchor^="cross-project-task-switcher-section-row:"]')
		.evaluateAll((elements) =>
			elements.map((element) => element.getAttribute("data-cross-project-task-switcher-task-id")),
		);
	expect(shelvedTaskIdsInDisplayOrder).toEqual(
		expect.arrayContaining([focusTaskId, backlogTaskId, input.additionalFocusNavigationTaskId]),
	);
	const focusIndex = shelvedTaskIdsInDisplayOrder.indexOf(focusTaskId);
	const [awayKey, backKey] =
		focusIndex > 0 ? (["Alt+ArrowUp", "Alt+ArrowDown"] as const) : (["Alt+ArrowDown", "Alt+ArrowUp"] as const);
	const neighborTaskId = shelvedTaskIdsInDisplayOrder[focusIndex + (focusIndex > 0 ? -1 : 1)];
	if (!neighborTaskId) throw new Error("Shelved 分区缺少相邻任务");
	await page.keyboard.press(awayKey);
	await observeUntil(async () => page.url().includes(`task=${neighborTaskId}`), "Shelved 跨原 Stage 键盘导航");
	await page.keyboard.press(backKey);
	await observeUntil(async () => page.url().includes(`task=${focusTaskId}`), "Shelved 键盘导航返回");
	await page.keyboard.press("Meta+k");
	const searchInput = page.getByRole("textbox", { name: "Search tasks", exact: true });
	await searchInput.fill(backlogTaskId);
	const backlogTitle = (await readTask(backlogTaskId)).card?.title;
	if (!backlogTitle) throw new Error("缺少搜索任务标题");
	await page.getByRole("dialog").getByText(backlogTitle, { exact: true }).waitFor();
	await searchInput.press("Enter");
	await observeUntil(async () => page.url().includes(`task=${backlogTaskId}`), "搜索搁置 Backlog 后聚焦 Shelved");
	expect((await readTask(backlogTaskId)).card?.taskShelvingState?.isShelved).toBe(true);
	await input.runCli(workspaceId, ["task", "unshelve", "--task-id", backlogTaskId]);
	expect((await readTask(backlogTaskId)).stage).toBe("backlog");
	await page.goto(`${input.webUiOrigin}/${workspaceId}?task=${focusTaskId}`);
	await shelfStage.waitFor();
	checks.push("搜索搁置 Backlog 可以定位并展开 Shelved，不解除搁置；CLI 解除后保留 Backlog");
	await page.setViewportSize({ width: 1600, height: 450 });
	// 面板本身就是滚动容器。
	await panel.evaluate((element) => {
		element.scrollTop = 0;
	});
	const shelfStageToggle = shelfStage.locator("button[aria-expanded]").first();
	await shelfStageToggle.click();
	expect(await shelfStageToggle.getAttribute("aria-expanded")).toBe("false");
	await shelfStageToggle.click();
	expect(await shelfStageToggle.getAttribute("aria-expanded")).toBe("true");
	await page.setViewportSize({ width: 1600, height: 1000 });
	checks.push("Focus View 按 Shelved 定位展开，键盘按显示顺序导航，分区标题可折叠展开");

	await input.restartRuntime();
	await page.reload();
	await shelfStage.locator(row(focusTaskId)).waitFor();
	expect((await readTask(focusTaskId)).card?.taskShelvingState?.isShelved).toBe(true);
	expect((await readTask(otherTaskId, otherWorkspaceId)).card?.taskShelvingState?.isShelved).toBe(true);
	expect(await shelfStageToggle.getAttribute("aria-expanded")).toBe("true");
	await input.runCli(workspaceId, ["task", "unshelve", "--task-id", focusTaskId]);
	await observeUntil(
		async () => (await readTask(focusTaskId)).card?.taskShelvingState?.isShelved === false,
		"重启后取消搁置",
	);
	expect((await readTask(focusTaskId)).stage).toBe("review");
	checks.push("runtime 重启与页面刷新恢复持久状态及展开偏好，解除搁置恢复原 Stage");
	writeFileSync(
		join(input.evidenceOutputDirectory, "task-shelving-browser-verification.json"),
		JSON.stringify({ checks }, null, 2),
	);
}
