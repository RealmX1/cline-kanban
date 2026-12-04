import { expect, type Page, test } from "@playwright/test";

// 需要一个开发态 runtime（经 Vite 代理 /api）：本文件不拦截请求，切勿让 KANBAN_RUNTIME_PORT 指向在用的实例。
// 首页是统一任务视图：单项目范围的新标签页默认按 Stage 分组，Create task 在页头，任务以行呈现。

async function createTaskFromHomePage(page: Page, title: string) {
	await page.getByRole("button", { name: "Create task", exact: true }).first().click();
	const prompt = page.getByPlaceholder("Describe the task");
	await prompt.fill(title);
	await prompt.press("Control+Enter");
}

function taskRow(page: Page, title: string) {
	return page.locator("[data-cross-project-task-switcher-task-id]").filter({ hasText: title }).first();
}

async function openTaskFromHomePage(page: Page, title: string) {
	const row = taskRow(page, title);
	await expect(row).toBeVisible();
	await row.click();
}

test("renders kanban top bar and stage sections", async ({ page }) => {
	await page.goto("/");
	await expect(page).toHaveTitle(/Kanban/);
	await expect(page.getByRole("button", { name: "Projects" }).first()).toBeVisible();
	await expect(page.getByRole("button", { name: "Agent" })).toBeVisible();
	for (const sectionId of ["backlog", "in_progress", "review", "validation", "trash"]) {
		await expect(page.locator(`[data-viewing-system-section-id="${sectionId}"]`).first()).toBeVisible();
	}
	await expect(page.getByText("In Progress", { exact: true }).first()).toBeVisible();
	await expect(page.getByText("Done", { exact: true }).first()).toBeVisible();
	await expect(page.getByRole("button", { name: "Create task", exact: true }).first()).toBeVisible();
});

test("creating and opening a backlog task shows the inline editor", async ({ page }) => {
	await page.goto("/");
	const taskTitle = `smoke-${Date.now()}`;
	await createTaskFromHomePage(page, taskTitle);
	await openTaskFromHomePage(page, taskTitle);
	await expect(page.getByPlaceholder("Describe the task")).toHaveValue(taskTitle);
	await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible();
});

test("escape key closes the backlog inline editor", async ({ page }) => {
	await page.goto("/");
	const taskTitle = `escape-${Date.now()}`;
	await createTaskFromHomePage(page, taskTitle);
	await openTaskFromHomePage(page, taskTitle);
	await expect(page.getByPlaceholder("Describe the task")).toHaveValue(taskTitle);
	await page.keyboard.press("Escape");
	await expect(page.getByPlaceholder("Describe the task")).toHaveCount(0);
	await expect(page.locator('[data-viewing-system-section-id="backlog"]').first()).toBeVisible();
	await expect(taskRow(page, taskTitle)).toBeVisible();
});

test("settings button opens runtime settings dialog", async ({ page }) => {
	await page.goto("/");
	await page.getByTestId("open-settings-button").click();
	await expect(page.getByRole("dialog").getByText("Settings", { exact: true })).toBeVisible();
});
