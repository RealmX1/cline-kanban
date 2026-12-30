import { expect, type Page, test } from "@playwright/test";

const harnessPath = "/tests/form-primary-action-submit-keyboard-shortcut.html";

async function installIsolatedRuntimeResponses(page: Page) {
	// 拦住全部 API；关系事件只写进本用例的请求记录，不连接真实 HOME 的只追加账本。
	await page.route("**/api/**", async (route) => {
		const procedures = new URL(route.request().url()).pathname.split("/api/trpc/")[1]?.split(",") ?? [];
		const responses = procedures.map((procedure, index) => {
			let data: unknown = {};
			if (procedure === "runtime.issueKanbanWebUiPageLoadRequestOriginNonce")
				data = { kanbanWebUiPageLoadIssuedRequestOriginNonce: "test" };
			else if (procedure === "peerInstanceAccess.listPairedPeersWithLiveStatus") data = { peers: [] };
			else if (procedure === "projects.provision") {
				const request = route.request().postDataJSON()[index].request;
				const prefill = new URL(page.url()).searchParams.has("prefill");
				if (request.action === "environment")
					data = {
						kind: "environment",
						login: "alice",
						parent: prefill ? "/isolated/projects" : "/isolated",
						roots: ["/isolated"],
					};
				if (request.action === "directories")
					data = {
						kind: "directories",
						paths: prefill
							? Array.from({ length: 12 }, (_, i) => `/isolated/projects/project-${i}`)
							: ["/isolated/project-a"],
					};
				if (request.action === "preview")
					data = { kind: "preview", id: "test", path: request.draft.path, initialize: false, slug: null };
				if (request.action === "submit") data = { kind: "registered", projectId: "isolated-added-project" };
			} else if (procedure === "projects.listDirectoryContents")
				data = {
					ok: true,
					rootPath: "/isolated",
					currentPath: "/isolated",
					parentPath: null,
					entries: new URL(page.url()).searchParams.has("prefill")
						? Array.from({ length: 12 }, (_, index) => ({
								name: `project-${index}`,
								path: `/isolated/projects/project-${index}`,
								isGitRepository: true,
							}))
						: [{ name: "project-a", path: "/isolated/project-a", isGitRepository: true }],
				};
			else if (procedure === "projects.add") data = { ok: true, project: { id: "isolated-added-project" } };
			else if (procedure === "projects.getAllProjectsTaskSearchIndex")
				data = {
					projects: [
						{
							projectId: "isolated-counterpart-workspace",
							projectName: "隔离项目",
							tasks: [
								{
									taskId: "other-task",
									title: "隔离关联任务",
									prompt: "快捷键测试",
									columnId: "in_progress",
									createdAt: 1,
									updatedAt: 2,
									agentId: null,
									mostRecentlyLaunchedAgentSessionAgentId: null,
									agentConversationProgressObservedAt: null,
								},
							],
						},
					],
				};
			else if (
				procedure === "workUnit.readRelationModelingEditorDraft" ||
				procedure === "workUnit.getRelationModelingPreview"
			)
				data = null;
			else if (procedure === "workUnit.resolveKanbanBoardCardIdentityByBareTaskId")
				data = {
					kanbanBoardCardIdentityCandidates: [
						{
							kanbanBoardCard: {
								workUnitType: "kanban_board_card",
								workspaceId: "isolated-counterpart-workspace",
								taskId: "other-task",
								taskIncarnationCreatedAtEpochMs: 1,
							},
							permanentlyRemovedFromBoardAt: null,
						},
					],
				};
			else if (procedure === "workUnit.assertReferenceRelationDirectlyAsWebUiUser")
				data = {
					relationAssertionWriteOutcome: "asserted_relation_applied_and_effective",
					relationStatementReadFromSubjectPerspective: "隔离关系已保存",
				};
			return { result: { data } };
		});
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify(new URL(route.request().url()).searchParams.has("batch") ? responses : responses[0]),
		});
	});
}

test.beforeEach(async ({ page }) => installIsolatedRuntimeResponses(page));

for (const modifier of ["Meta", "Control"]) {
	test(`${modifier}+Enter 提交宿主，普通 Enter 换行，Shift/Alt 不提交`, async ({ page }) => {
		await page.goto(harnessPath);
		const input = page.getByRole("textbox", { name: "宿主表单正文", exact: true });
		await input.fill("第一行");
		await input.press("End");
		await input.press("Enter");
		await expect(input).toHaveValue("第一行\n");
		await input.press(`${modifier}+Shift+Enter`);
		await input.press(`${modifier}+Alt+Enter`);
		await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
		await input.press(`${modifier}+Enter`);
		await expect(page.getByLabel("宿主提交次数")).toHaveText("1");
		await expect(page.getByLabel("Diff 动作次数")).toHaveText("0");
	});
}

test("长按、禁用态及嵌套编辑器不会重复提交或穿透外层", async ({ page }) => {
	await page.goto(harnessPath);
	await page.getByRole("textbox", { name: "子表单正文", exact: true }).focus();
	await page.keyboard.down("Control");
	await page.keyboard.down("Enter");
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await page.keyboard.up("Control");
	await expect(page.getByLabel("子表单提交次数")).toHaveText("1");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
	await page.getByLabel("禁用提交").check();
	await page.getByRole("textbox", { name: "子表单正文", exact: true }).press("Meta+Enter");
	await page.getByRole("textbox", { name: "宿主表单正文", exact: true }).press("Control+Enter");
	await expect(page.getByLabel("子表单提交次数")).toHaveText("1");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
	await expect(page.getByLabel("Diff 动作次数")).toHaveText("0");
});

test("真实 IME 组字期间保留文本且不提交", async ({ page }) => {
	await page.goto(harnessPath);
	await page.getByRole("textbox", { name: "宿主表单正文", exact: true }).focus();
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyDown",
		windowsVirtualKeyCode: 13,
		key: "Enter",
		code: "Enter",
		modifiers: 2,
	});
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", windowsVirtualKeyCode: 13, key: "Enter", code: "Enter" });
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
	await expect(page.getByLabel("Diff 动作次数")).toHaveText("0");
	await cdp.send("Input.insertText", { text: "中文" });
	await page.getByRole("textbox", { name: "宿主表单正文", exact: true }).press("Control+Enter");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("1");
});

test("Portal 选择器不提交宿主，关闭表单后 Diff 快捷键继续可用", async ({ page }) => {
	await page.goto(harnessPath);
	await page.getByRole("button", { name: "打开 Portal 选择器" }).click();
	await page.getByLabel("Portal 选择器输入").press("Control+Enter");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
	await expect(page.getByLabel("Diff 动作次数")).toHaveText("0");
	await page.keyboard.press("Escape");
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await page.getByLabel("Diff 快捷键目标").focus();
	await page.keyboard.press("Control+Enter");
	await expect(page.getByLabel("Diff 动作次数")).toHaveText("1");
});

test("目录补全的 Enter 选择候选，组合键提交添加项目", async ({ page }) => {
	await page.goto(`${harnessPath}?view=projects`);
	await page.getByRole("button", { name: "已有目录" }).click();
	const input = page.getByRole("combobox", { name: "Server path input" });
	await expect(input).toHaveValue("isolated/");
	await input.fill("isolated/project");
	await expect(page.getByRole("listbox").getByRole("option")).toBeVisible();
	await input.press("ArrowDown");
	await input.press("Enter");
	await expect(input).toHaveValue("isolated/project-a/");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
	await input.fill("isolated/proj");
	await expect(page.getByRole("listbox").getByRole("option")).toBeVisible();
	await input.press("ArrowDown");
	const request = page.waitForRequest(
		(entry) => entry.url().includes("projects.provision") && entry.postDataJSON()["0"].request.action === "preview",
	);
	await input.press("Meta+Enter");
	expect((await request).postDataJSON()["0"].request.draft.path).toBe("/isolated/proj");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("1");
});

for (const width of [1440, 320]) {
	test(`${width}px 项目目录预填与建议不受表单裁切`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto(`${harnessPath}?view=projects&prefill`);
		await page.getByRole("button", { name: "已有目录" }).click();
		for (const cloneTab of [false, true]) {
			if (cloneTab) {
				await page.getByRole("button", { name: "Git Clone", exact: true }).click();
				await expect(page.getByRole("textbox", { name: "Git URL input" })).toBeFocused();
			}
			const input = page.getByRole("combobox", { name: cloneTab ? "Clone destination path" : "Server path input" });
			await expect(input).toHaveValue("isolated/projects/");
			await expect(page.getByRole("listbox")).toHaveCount(0);
			await input.fill("isolated/projects/project-");
			const listbox = page.getByRole("listbox");
			await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(12);
			await expect(listbox).toBeVisible();
			const suggestionsBounds = (await listbox.boundingBox())!;
			const formBounds = (await page.getByRole("dialog", { name: "Add Project", exact: true }).boundingBox())!;
			expect(suggestionsBounds.y + suggestionsBounds.height).toBeGreaterThan(formBounds.y + formBounds.height + 12);
			expect(
				await listbox.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), {
					x: suggestionsBounds.x + suggestionsBounds.width / 2,
					y: formBounds.y + formBounds.height + 12,
				}),
			).toBe(true);
			await listbox.hover();
			await page.mouse.wheel(0, 600);
			await expect.poll(() => listbox.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
			await page.getByRole("listbox").getByRole("option").last().click();
			await expect(input).toHaveValue("isolated/projects/project-11/");
			await expect(input).toBeFocused();
		}
	});
}

test("项目目录预填不覆盖迟到响应之前已经编辑或清空的内容", async ({ page }) => {
	let releaseDirectoryResponses = () => {};
	const directoryResponseReady = new Promise<void>((resolve) => {
		releaseDirectoryResponses = resolve;
	});
	await page.route("**/api/trpc/**", async (route) => {
		await directoryResponseReady;
		await route.fallback();
	});
	await page.goto(`${harnessPath}?view=projects&prefill`);
	await page.getByRole("button", { name: "已有目录" }).click();
	const pathInput = page.getByRole("combobox", { name: "Server path input" });
	await pathInput.fill("custom/");
	await pathInput.fill("");
	await page.getByRole("button", { name: "Git Clone", exact: true }).click();
	await page.getByRole("combobox", { name: "Clone destination path" }).fill("custom-clone/");
	const directoryResponse = page.waitForResponse((response) => response.url().includes("projects.provision"));
	releaseDirectoryResponses();
	await directoryResponse;
	await page.evaluate(() => new Promise(requestAnimationFrame));
	await expect(page.getByRole("combobox", { name: "Clone destination path" })).toHaveValue("custom-clone/");
	await page.getByRole("button", { name: "已有目录", exact: true }).click();
	await expect(pathInput).toHaveValue("");
});

test("解锁表单的组合键发送原校验请求且不重复发送", async ({ page }) => {
	let requests = 0;
	await page.route("**/api/passcode/verify", async (route) => {
		requests++;
		expect(route.request().postDataJSON()).toEqual({ passcode: "isolated-test-only" });
		await route.fulfill({ contentType: "application/json", body: "{}" });
	});
	await page.goto(`${harnessPath}?view=unlock`);
	await page.getByPlaceholder("Passcode").fill("isolated-test-only");
	await page.getByPlaceholder("Passcode").press("Control+Enter");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("1");
	expect(requests).toBe(1);
});

test("关系详情的组合键不提交外层，保存关系保留可信键盘事件", async ({ page }) => {
	await page.goto(`${harnessPath}?view=relations`);
	await page.getByRole("button", { name: "添加关系", exact: true }).click();
	await page
		.locator('[data-counterpart-candidate-kanban-board-card="isolated-counterpart-workspace:other-task"] button')
		.click();
	await page.getByRole("button", { name: "详情", exact: true }).click();
	await page.getByText("可选详情", { exact: true }).click();
	const reason = page.locator('input[id$="-reason"]');
	await reason.fill("保留本条关系详情");
	await reason.press("Control+Enter");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
	await page.getByRole("button", { name: "收起详情", exact: true }).first().click();
	const request = page.waitForRequest((entry) =>
		entry.url().includes("workUnit.applyReferenceRelationModelingChangesDirectlyAsWebUiUser"),
	);
	await page.getByRole("button", { name: "保存关系变更", exact: true }).press("Control+Enter");
	const payload = (await request).postDataJSON()["0"];
	expect(payload.webUiUserDecisionClientCharacteristics.triggeringDomEventIsTrusted).toBe(true);
	expect(payload.referenceRelationDrafts[0].relationAssertionRationaleOneSentence).toBe("保留本条关系详情");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
});

test("添加关系的组合键保留可信事件及对端身份", async ({ page }) => {
	await page.goto(`${harnessPath}?view=assertion`);
	await page
		.locator('[data-counterpart-candidate-kanban-board-card="isolated-counterpart-workspace:other-task"] button')
		.click();
	const request = page.waitForRequest((entry) =>
		entry.url().includes("workUnit.assertReferenceRelationDirectlyAsWebUiUser"),
	);
	await page.getByRole("button", { name: "Add relation", exact: true }).press("Meta+Enter");
	const payload = (await request).postDataJSON()["0"];
	expect(payload.webUiUserDecisionClientCharacteristics.triggeringDomEventIsTrusted).toBe(true);
	expect(payload.counterpartWorkUnit).toMatchObject({
		workspaceId: "isolated-counterpart-workspace",
		bareTaskId: "other-task",
	});
	await expect(page.getByLabel("关系写入次数")).toHaveText("1");
	await expect(page.getByLabel("宿主提交次数")).toHaveText("0");
});
