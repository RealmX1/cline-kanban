import { expect, type Page, test } from "@playwright/test";
import type { RuntimeTaskCardActionUpdateFieldValuesRequest } from "../src/runtime/types";
import type { BoardCard, TaskCommentEntry } from "../src/types";

test.setTimeout(60_000);
test.describe.configure({ mode: "parallel" });

async function openWorkbench(page: Page, width: number, height: number, scenario = "") {
	await page.setViewportSize({ width, height });
	await page.route("**/api/**", (route) => route.abort());
	let terminalConnections = 0;
	await page.routeWebSocket("**/*", (socket) => {
		const url = new URL(socket.url());
		if (url.pathname === "/api/terminal/io") terminalConnections++;
		if (url.pathname === "/api/terminal/control")
			socket.send(
				JSON.stringify({
					type: "restore",
					cols: 60,
					rows: 24,
					snapshot: scenario.includes("empty_terminal") ? "" : "隔离工作台终端\r\n> ",
				}),
			);
	});
	await page.route("**/isolated-desktop-task-workbench*", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body></body></html>",
		}),
	);
	await page.goto(`/isolated-desktop-task-workbench${scenario ? `?${scenario}` : ""}`);
	await page.addScriptTag({
		type: "module",
		content:
			"import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;",
	});
	await page.addScriptTag({ type: "module", url: "/tests/desktop-focus-view-task-workbench-browser-harness.tsx" });
	await expect(page.locator('[data-verification-anchor="task-detail:workbench-test-task"]')).toBeVisible();
	if (!scenario.includes("column=trash") && !scenario.includes("acp") && !scenario.includes("native_chat"))
		await expect(page.locator(".xterm-screen")).toBeVisible();
	return () => terminalConnections;
}

async function openNativeChat(page: Page, width: number, remote = false) {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.text().includes("same key")) errors.push(message.text());
	});
	await openWorkbench(page, width, 900, remote ? "native_chat&remote" : "native_chat");
	const agent = page.locator("[data-focus-view-agent-panel]");
	return {
		agent,
		timeline: agent.locator("[data-agent-conversation-timeline]"),
		notices: agent.locator("[data-agent-conversation-chat-readonly-notice]"),
		switchTask: page.getByRole("button", { name: "切换对话任务" }),
		errors,
	};
}

for (const { label, width, remote, readOnly } of [
	{ label: "本机桌面", width: 1380, remote: false, readOnly: false },
	{ label: "手机", width: 390, remote: false, readOnly: true },
	{ label: "远程项目", width: 1380, remote: true, readOnly: true },
]) {
	test(`${label}原生对话连续切卡不堆积只读面板`, async ({ page }) => {
		const { timeline, notices, switchTask, errors } = await openNativeChat(page, width, remote);
		let initialHeight = 0;
		for (let i = 0; i <= 20; i++) {
			if (i > 0) await switchTask.click();
			const taskId = i % 2 === 0 ? "workbench-test-task" : "another-task";
			await expect(timeline).toHaveText([new RegExp(`当前会话 ${taskId}`)]);
			await expect(notices).toHaveCount(readOnly ? 1 : 0);
			const height = await timeline.evaluate((node) => node.parentElement!.clientHeight);
			if (i === 0) initialHeight = height;
			expect(height).toBeGreaterThan(0);
			expect(Math.abs(height - initialHeight)).toBeLessThanOrEqual(1);
		}
		expect(errors).toEqual([]);
	});
}

test("原生对话连续切卡和切入只读布局时按卡找回草稿", async ({ page }) => {
	const { agent, timeline, notices, switchTask, errors } = await openNativeChat(page, 1380);
	const composer = agent.getByPlaceholder(/Codex 发送消息/);
	const draft = "仅第一张卡的草稿";
	await expect(composer).toBeEditable();
	await composer.fill(draft);
	await switchTask.click();
	await expect(composer).toHaveValue("");
	await switchTask.click();
	await expect(composer).toHaveValue(draft);

	await page.setViewportSize({ width: 390, height: 900 });
	const preview = agent.getByTestId("task-message-composer");
	await expect(preview).toContainText(draft);
	const height = await timeline.evaluate((node) => node.parentElement!.clientHeight);
	expect(height).toBeGreaterThan(0);
	await switchTask.click();
	await expect(preview).toHaveCount(0);
	await switchTask.click();
	await expect(preview).toContainText(draft);
	await expect(notices).toHaveCount(1);
	await expect(timeline).toHaveCount(1);
	expect(await timeline.evaluate((node) => node.parentElement!.clientHeight)).toBe(height);
	expect(errors).toEqual([]);
});

test("录音快捷键从收起状态开录，不把按键传给终端", async ({ page }) => {
	await openWorkbench(page, 1440, 950, "compact&column=review");
	const terminal = page.locator(".kb-terminal-container textarea").first();
	const composer = page.getByTestId("task-message-composer");
	const editor = composer.getByRole("textbox");
	await editor.fill("保留草稿");
	await editor.press("Escape");
	await expect(editor).toHaveCount(0);
	await expect(composer.getByRole("button", { name: "写长消息" })).toBeFocused();
	await terminal.evaluate((element) => {
		element.addEventListener("keydown", (event) => {
			if (event instanceof KeyboardEvent && event.code === "KeyM") element.setAttribute("data-leaked", "");
		});
		// 模拟权限弹窗等待，确保键盘也可以取消。
		navigator.mediaDevices.getUserMedia = () => new Promise<MediaStream>(() => {});
	});
	await terminal.press("Control+Alt+m");
	await expect(composer.getByRole("button", { name: "取消录音" })).toBeVisible();
	await expect(terminal).not.toHaveAttribute("data-leaked", "");
	await expect(editor).toBeFocused();
	await expect(editor).toHaveValue("保留草稿");
	expect(await editor.evaluate((field: HTMLTextAreaElement) => field.selectionStart)).toBe("保留草稿".length);
	await page.keyboard.press("Control+Alt+m");
	await expect(composer.getByRole("button", { name: "开始录音" })).toBeVisible();
	await expect(editor).toHaveValue("保留草稿");
	await composer.getByRole("button", { name: "收起输入栏" }).click();
	await page.keyboard.press("Control+Alt+m");
	await expect(composer.getByRole("button", { name: "取消录音" })).toBeVisible();
	await page.keyboard.press("Control+Alt+m");
	await expect(composer.getByRole("button", { name: "开始录音" })).toBeVisible();
});

test("矮屏下长消息编辑区和空终端恢复操作均可点击", async ({ page }) => {
	await openWorkbench(page, 390, 400, "empty_terminal&column=review");
	const restart = page.getByRole("button", { name: "Restart terminal session", exact: true });
	const composer = page.getByTestId("task-message-composer");
	await expect(composer).toHaveAttribute("data-expanded", "true");
	await expect(restart).toBeVisible();
	const assertRecoveryIsAccessible = async () => {
		await restart.scrollIntoViewIfNeeded();
		const button = (await restart.boundingBox())!;
		expect(button.y + button.height).toBeLessThanOrEqual((await composer.boundingBox())!.y);
		await restart.click({ trial: true });
	};
	await assertRecoveryIsAccessible();
	await composer.getByRole("button", { name: "放大输入区" }).click();
	await assertRecoveryIsAccessible();
});

test("手机分屏长消息让出滚动目标按钮，切到仅摘要再返回保留收起状态", async ({ page }) => {
	await openWorkbench(page, 390, 850, "compact&column=review");
	const composer = page.getByTestId("task-message-composer");
	const split = page.locator("[data-terminal-context-split-toggle]");
	await split.click();
	const toggle = page.locator("[data-mobile-split-scroll-target-toggle]");
	await expect(toggle).toBeVisible();
	await page.locator("[data-context-pane-close-button]").click({ trial: true });
	await composer.getByRole("button", { name: "放大输入区" }).click();
	const box = (await composer.boundingBox())!;
	expect(box.x + box.width).toBeLessThanOrEqual((await toggle.boundingBox())!.x);
	await toggle.click();
	await composer.getByRole("button", { name: "收起输入栏" }).click();
	await page.locator("[data-context-pane-solo-button]").click();
	await expect(page.locator('[data-terminal-pane-view-mode="context_only"]')).toBeVisible();
	await page.locator("[data-context-pane-switch-terminal-button]").click({ trial: true });
	await split.click();
	await expect(page.locator('[data-terminal-live-split-pane] [data-testid="task-message-composer"]')).toHaveAttribute(
		"data-expanded",
		"false",
	);
});

test("草稿栏分布局记忆高度，支持微调、双击、Home 和重置布局", async ({ page }) => {
	await openWorkbench(page, 1440, 950, "compact&column=review");
	const handle = page.getByRole("separator", { name: "调整草稿栏高度" });
	const editor = page.getByRole("textbox", { name: "给这个会话写消息" });
	await handle.press("ArrowUp");
	await expect(editor).toHaveCSS("height", "104px");
	await editor.press("Escape");
	await page.setViewportSize({ width: 390, height: 850 });
	await page.getByRole("button", { name: "写长消息" }).click();
	await expect(editor).toHaveCSS("height", "120px");
	await handle.press("ArrowDown");
	await expect(editor).toHaveCSS("height", "112px");
	await openWorkbench(page, 1440, 950, "compact&column=review");
	await expect(editor).toHaveCSS("height", "104px");
	await handle.dblclick();
	await expect(editor).toHaveCSS("height", "96px");
	await handle.press("ArrowUp");
	await handle.press("Home");
	await expect(editor).toHaveCSS("height", "96px");
	await handle.press("ArrowUp");
	await page.setViewportSize({ width: 390, height: 850 });
	await expect(editor).toHaveCSS("height", "112px");
	await page.getByRole("button", { name: "重置布局" }).click();
	await expect(editor).toHaveCSS("height", "120px");
	await page.setViewportSize({ width: 1440, height: 950 });
	await expect(editor).toHaveCSS("height", "96px");
});

test("草稿栏在矮屏触顶不会覆盖高度偏好，放大后仍能缩小", async ({ page }) => {
	await openWorkbench(page, 390, 850, "compact&column=review");
	const handle = page.getByRole("separator", { name: "调整草稿栏高度" });
	const editor = page.getByRole("textbox", { name: "给这个会话写消息" });
	const dragUp = async () => {
		const box = (await handle.boundingBox())!;
		await page.mouse.move(box.x + 12, box.y + 8);
		await page.mouse.down();
		await page.mouse.move(box.x + 12, 2, { steps: 4 });
		await page.mouse.up();
	};
	await dragUp();
	await expect(editor).toHaveCSS("height", "467px");
	await page.setViewportSize({ width: 390, height: 400 });
	await expect.poll(async () => (await editor.boundingBox())!.height).toBeLessThanOrEqual(220);
	await handle.press("ArrowUp");
	await dragUp();
	await page.setViewportSize({ width: 390, height: 850 });
	await expect(editor).toHaveCSS("height", "467px");
	await handle.press("Home");
	await handle.press("ArrowUp");
	await page.getByRole("button", { name: "放大输入区" }).click();
	await handle.press("ArrowUp");
	await dragUp();
	await page.getByRole("button", { name: "缩小输入区" }).click();
	await expect(editor).toHaveCSS("height", "128px");
});

test("分屏调高草稿栏只保存可见高度，状态提示与收起按钮可见", async ({ page }) => {
	await openWorkbench(page, 390, 850, "compact&column=review");
	const composer = page.getByTestId("task-message-composer");
	const handle = composer.getByRole("separator");
	const editor = composer.getByRole("textbox");
	await page.locator("[data-terminal-context-split-toggle]").click();
	await expect(page.locator("[data-mobile-split-scroll-target-toggle]")).toBeVisible();
	const box = (await handle.boundingBox())!;
	await page.mouse.move(box.x + 12, box.y + 8);
	await page.mouse.down();
	await page.mouse.move(box.x + 12, 1, { steps: 6 });
	await page.mouse.up();
	const visibleHeight = Math.round((await editor.boundingBox())!.height);
	expect(visibleHeight).toBeLessThan(467);
	await expect(handle).toHaveAttribute("aria-valuenow", String(visibleHeight));
	await page.evaluate(() => {
		const setItem = Storage.prototype.setItem;
		Storage.prototype.setItem = function (key, value) {
			if (key.startsWith("kanban.task-message-draft.v1.")) throw new DOMException("quota", "QuotaExceededError");
			setItem.call(this, key, value);
		};
	});
	await editor.fill("保留草稿");
	await composer.getByRole("button", { name: "放大输入区" }).click();
	await expect(composer.getByText(/浏览器存储已满/)).toBeInViewport({ ratio: 1 });
	const top = (await composer.boundingBox())!.y;
	const edgeHandle = (await handle.boundingBox())!;
	expect(edgeHandle.y).toBeGreaterThanOrEqual((await page.locator(".kb-terminal-container").boundingBox())!.y - 3);
	expect(edgeHandle.y).toBeLessThan(top);
	expect(edgeHandle.y + edgeHandle.height).toBeGreaterThan(top);
	await expect(composer.getByRole("button", { name: "收起输入栏" })).toBeInViewport({ ratio: 1 });
	await composer.getByRole("button", { name: "缩小输入区" }).click();
	await page.setViewportSize({ width: 390, height: 1450 });
	await expect(editor).toHaveCSS("height", `${String(visibleHeight)}px`);
});

test.describe("触屏", () => {
	test.use({ hasTouch: true });
	test("轻触终端不收起，触摸拖动草稿栏遵守上下限", async ({ page }) => {
		await openWorkbench(page, 390, 850, "compact&column=review");
		const handle = page.getByRole("separator", { name: "调整草稿栏高度" });
		const editor = page.getByRole("textbox", { name: "给这个会话写消息" });
		await editor.fill("触摸草稿");
		await page.locator(".kb-terminal-container").tap({ position: { x: 10, y: 10 } });
		await expect(editor).toHaveValue("触摸草稿");
		const client = await page.context().newCDPSession(page);
		const drag = async (end: number) => {
			const box = (await handle.boundingBox())!;
			const x = box.x + box.width / 2;
			await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: box.y + 8 }] });
			await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: end }] });
			await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		};
		await drag(5);
		await expect(editor).toHaveCSS("height", "467px");
		await drag(849);
		await expect(editor).toHaveCSS("height", "88px");
		await expect(editor).toHaveValue("触摸草稿");
	});
});

for (const width of [320, 390, 1440]) {
	test(`${width}px 长消息覆盖实时终端且不改变终端行列和尺寸`, async ({ page }) => {
		const connections = await openWorkbench(page, width, 850, "compact&column=review");
		const terminal = page.locator(".kb-terminal-container");
		const composer = page.getByTestId("task-message-composer");
		const editor = composer.getByRole("textbox", { name: "给这个会话写消息" });
		await expect(editor).toBeVisible();
		await expect(editor).not.toBeFocused();
		const beforeConnections = connections();
		const geometry = async () => ({
			rect: await terminal.boundingBox(),
			grid: await page.evaluate(() =>
				(window as unknown as { readWorkbenchTerminalGeometry(): number[] }).readWorkbenchTerminalGeometry(),
			),
		});
		const before = await geometry();
		expect(before.grid[0]).toBeGreaterThan(0);
		expect(before.grid[1]).toBeGreaterThan(0);
		const box = (await composer.boundingBox())!;
		const textBox = (await editor.boundingBox())!;
		expect(textBox.height).toBe(width < 769 ? 120 : 96);
		expect(box.y).toBeGreaterThanOrEqual(before.rect!.y);
		expect(box.y + box.height).toBeLessThanOrEqual(before.rect!.y + before.rect!.height + 1);
		expect(textBox.width).toBeGreaterThan(90);
		expect(textBox.y - box.y).toBeLessThanOrEqual(4);
		expect(box.height - textBox.height).toBeLessThanOrEqual(8);
		const checkStatusLine = async () => {
			const screen = (await page.locator(".xterm-screen").boundingBox())!;
			for (const offset of [8, 36, 80]) {
				expect(
					await page.evaluate(
						([x, y]) => !!document.elementFromPoint(x, y)?.closest(".kb-terminal-container"),
						[screen.x + screen.width - offset, screen.y + screen.height - 7],
					),
				).toBe(true);
			}
		};
		await checkStatusLine();
		const sizes = composer.getByRole("group", { name: "输入栏大小" });
		const delivery = composer.getByRole("group", { name: "录音与发送" });
		for (const [group, names] of [
			[sizes, ["收起输入栏", "放大输入区"]],
			[delivery, ["开始录音", "录音历史", "本轮结束后发", "发送"]],
		] as const) {
			for (const name of names) {
				const control = group.getByRole("button", { name, exact: true });
				await expect(control).toBeVisible();
				const button = (await control.boundingBox())!;
				expect(button.x).toBeGreaterThanOrEqual(textBox.x + textBox.width);
				expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
				expect(button.y).toBeGreaterThanOrEqual(textBox.y);
				expect(button.y + button.height).toBeLessThanOrEqual(textBox.y + textBox.height);
			}
		}
		expect((await sizes.boundingBox())!.y).toBe(textBox.y);
		const bottom = (await delivery.boundingBox())!;
		expect(bottom.y + bottom.height).toBe(textBox.y + textBox.height);
		await composer.getByRole("button", { name: "开始录音" }).click({ trial: true });
		const actions = page.getByRole("button", { name: "任务操作", exact: true });
		await expect(actions).toHaveText("");
		expect((await actions.boundingBox())!.y).toBeLessThan(box.y);
		if (width > 768) expect(box.width).toBeGreaterThan(before.rect!.width - 14);
		if (width < 769) {
			const controls = page.getByRole("button", { name: "展开下方按键栏" });
			expect(box.x + box.width).toBeLessThanOrEqual((await controls.boundingBox())!.x);
		}
		await composer.getByRole("button", { name: "放大输入区" }).click();
		expect((await editor.boundingBox())!.height).toBeGreaterThan(textBox.height);
		expect(await geometry()).toEqual(before);
		await composer.getByRole("button", { name: "缩小输入区" }).click();
		const dragHandle = composer.getByRole("separator", { name: "调整草稿栏高度" });
		const handleBox = (await dragHandle.boundingBox())!;
		const edge = (await composer.boundingBox())!.y;
		expect(handleBox.height).toBeGreaterThanOrEqual(12);
		expect(handleBox.y).toBeLessThan(edge);
		expect(handleBox.y + handleBox.height).toBeLessThanOrEqual(textBox.y + 1);
		await page.mouse.move(handleBox.x + 10, edge);
		await page.mouse.down();
		await page.mouse.move(handleBox.x + 10, edge - 40, { steps: 5 });
		await page.mouse.up();
		await expect(editor).toHaveCSS("height", `${textBox.height + 40}px`);
		expect(await geometry()).toEqual(before);
		await composer.getByRole("button", { name: "放大输入区" }).click();
		await composer.getByRole("button", { name: "缩小输入区" }).click();
		await expect(editor).toHaveCSS("height", `${textBox.height + 40}px`);
		// 隔离工作台的保存请求会进入离线状态，提示出现后上边缘会移动。先测量拖动，再输入草稿。
		await editor.fill("保留未发送的草稿");
		const sync = composer.getByRole("status");
		await expect(sync).toBeVisible();
		expect((await sync.boundingBox())!.x).toBeGreaterThanOrEqual(textBox.x + textBox.width);
		await page.screenshot({ path: test.info().outputPath(`composer-${width}.png`) });
		await editor.press("Escape");
		await expect(editor).toHaveCount(0);
		await checkStatusLine();
		expect(await geometry()).toEqual(before);
		await composer.getByRole("button", { name: "写长消息" }).click();
		await expect(editor).toBeFocused();
		await expect(editor).toHaveValue("保留未发送的草稿");
		await terminal.click({ position: { x: 15, y: 15 } });
		await expect(editor).toHaveValue("保留未发送的草稿");
		const screen = (await terminal.locator(".xterm-screen").boundingBox())!;
		await page.mouse.move(screen.x + 5, screen.y + 8);
		await page.mouse.down();
		await page.mouse.move(screen.x + 80, screen.y + 8, { steps: 5 });
		await page.mouse.up();
		await expect(editor).toHaveValue("保留未发送的草稿");
		await terminal.locator(".xterm-helper-textarea").press("a");
		await expect(editor).toHaveCount(0);
		expect(await geometry()).toEqual(before);
		expect(connections()).toBe(beforeConnections);
	});

	test(`${width}px 终端底部选项在默认和放大时均可一次收起查看`, async ({ page }) => {
		await openWorkbench(page, width, 850, "compact&column=review");
		const composer = page.getByTestId("task-message-composer");
		const editor = composer.getByRole("textbox");
		await editor.fill("保留这份草稿");
		const options = await page.evaluate(() =>
			(window as unknown as { writeWorkbenchOptions(): Promise<string[]> }).writeWorkbenchOptions(),
		);
		expect(options).toEqual(["1. Continue", "2. Cancel", "3. Go back"]);
		const screen = (await page.locator(".xterm-screen").boundingBox())!;
		const [cols, rows] = await page.evaluate(() =>
			(window as unknown as { readWorkbenchTerminalGeometry(): [number, number] }).readWorkbenchTerminalGeometry(),
		);
		for (const tall of [false, true]) {
			if (tall) await composer.getByRole("button", { name: "放大输入区" }).click();
			const collapse = composer.getByRole("button", { name: "收起输入栏" });
			await expect(collapse).toBeInViewport({ ratio: 1 });
			await collapse.click();
			await expect(editor).toHaveCount(0);
			for (const [i, option] of options.entries()) {
				for (const col of [0, option.length - 1]) {
					const x = screen.x + ((col + 0.5) * screen.width) / cols;
					const y = screen.y + screen.height * (1 - (options.length - i - 0.5) / rows);
					expect(
						await page.evaluate(
							([x, y]) => !!document.elementFromPoint(x, y)?.closest(".kb-terminal-container"),
							[x, y],
						),
					).toBe(true);
				}
			}
			await composer.getByRole("button", { name: "写长消息" }).click();
			await expect(editor).toHaveValue("保留这份草稿");
		}
	});

	for (const panel of ["terminal", "chat", "history"]) {
		test(`${width}px ${panel} 项目入口截断长名称且保留工具和会话内容`, async ({ page }) => {
			const scenario = panel === "chat" ? "acp" : panel === "history" ? "column=trash" : "column=review";
			const connections = await openWorkbench(
				page,
				width,
				900,
				`${scenario}&project_navigation&compact&back_to_board`,
			);
			const projectButton = page.getByTestId("agent-session-toolbar-focused-task-project-narrowing-button");
			await expect(projectButton).toBeVisible();
			const projectName = await projectButton.innerText();
			expect(await projectButton.getAttribute("title")).toContain(`${projectName} (`);
			expect(await projectButton.getAttribute("aria-label")).toBe(`仅显示项目 ${projectName}`);
			expect(
				await projectButton
					.locator("span")
					.last()
					.evaluate((name) => name.scrollWidth > name.clientWidth),
			).toBe(true);
			const question = page.getByRole("button", { name: "展开问答记录", exact: true });
			expect((await projectButton.boundingBox())!.x).toBeLessThan((await question.boundingBox())!.x);
			if (width < 769) {
				const header = page.locator("[data-mobile-focused-task-card-header]");
				for (const button of await header.locator("button:visible").all()) {
					const box = (await button.boundingBox())!;
					expect(box.width).toBeGreaterThanOrEqual(44);
					expect(box.height).toBeGreaterThanOrEqual(44);
					expect(box.x).toBeGreaterThanOrEqual(0);
					expect(box.x + box.width).toBeLessThanOrEqual(width);
				}
			}
			await question.click();
			await expect(page.getByRole("dialog", { name: "问答记录", exact: true })).toBeVisible();
			await page.keyboard.press("Escape");
			if (panel === "terminal") {
				await page.getByRole("button", { name: "终端工具与更多信息", exact: true }).click();
				await expect(page.getByRole("dialog", { name: "终端工具与更多信息", exact: true })).toBeVisible();
				await page.keyboard.press("Escape");
			}
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
			await page.screenshot({ path: test.info().outputPath(`session-toolbar-project-${panel}-${width}.png`) });
			const terminal = panel === "terminal" ? await page.locator(".xterm-screen").elementHandle() : null;
			const beforeConnections = connections();
			// 先关闭前一工具的提示，再独立验证项目入口的点击与会话连续性。
			await page.keyboard.press("Escape");
			await expect(page.getByRole("tooltip")).toHaveCount(0);
			await projectButton.click();
			await expect(projectButton).toHaveCount(0);
			expect(
				await page.evaluate(() =>
					(window as unknown as { readTaskActionInvocations: () => string[] }).readTaskActionInvocations(),
				),
			).toEqual(["project:isolated-workbench"]);
			if (terminal) expect(await terminal.evaluate((element) => element.isConnected)).toBe(true);
			expect(connections()).toBe(beforeConnections);
		});
	}
}

for (const width of [320, 360, 390, 599, 600, 768, 960]) {
	test(`${width}px 紧凑信息入口、浮层与任务操作不压缩终端`, async ({ page }) => {
		const connections = await openWorkbench(page, width, 812, "compact&column=review");
		const beforeConnections = connections();
		const toolbar = page.locator("[data-focus-view-session-information-toolbar]");
		await expect(toolbar).toBeVisible();
		expect((await toolbar.boundingBox())!.height).toBe(width <= 768 ? 44 : 32);
		const terminal = page.locator(".kb-terminal-container");
		const before = (await terminal.boundingBox())!;
		if (width <= 768) expect(before.height).toBeGreaterThan(600);
		const questionTrigger = page.getByRole("button", { name: "展开问答记录", exact: true });
		const stop = page.getByRole("button", { name: "停止当前会话", exact: true });
		const restart = toolbar.getByRole("button", { name: "Restart agent session", exact: true });
		if (width >= 600) {
			await expect(restart).toBeVisible();
		} else {
			await expect(restart).toBeHidden();
		}
		if (width <= 768) {
			const targets = [questionTrigger, stop, page.getByRole("button", { name: "终端工具与更多信息" })];
			if (width >= 600) targets.push(restart);
			for (const target of targets) {
				const box = (await target.boundingBox())!;
				expect(box.width).toBeGreaterThanOrEqual(44);
				expect(box.height).toBeGreaterThanOrEqual(44);
			}
		}
		// 核对「…」弹层内的重启按钮在 <600px 可见、>=600px 隐藏（无 1px 空档，也不重复出现）。
		await page.getByRole("button", { name: "终端工具与更多信息", exact: true }).click();
		const toolsPopover = page.getByRole("dialog", { name: "终端工具与更多信息", exact: true });
		const popoverRestart = toolsPopover.getByRole("button", { name: "Restart agent session", exact: true });
		if (width < 600) {
			await expect(popoverRestart).toBeVisible();
		} else {
			await expect(popoverRestart).toBeHidden();
		}
		await page.keyboard.press("Escape");
		await expect(toolsPopover).toHaveCount(0);
		let historyReads = 0;
		await page.route("**/api/trpc/runtime.listAgentRaisedUserDecisionHistoryForTask*", (route) => {
			historyReads++;
			return route.fulfill({ json: [{ result: { data: { historyEntries: [] } } }] });
		});
		expect(historyReads).toBe(0);
		await questionTrigger.click();
		const history = page.getByRole("dialog", { name: "问答记录", exact: true });
		await expect(history).toBeVisible();
		await expect(history).toContainText("还没有已了结");
		expect(historyReads).toBe(1);
		expect((await terminal.boundingBox())!.height).toBe(before.height);
		const popup = (await history.boundingBox())!;
		expect(popup.x).toBeGreaterThanOrEqual(0);
		expect(popup.x + popup.width).toBeLessThanOrEqual(width);
		await page.keyboard.press("Escape");
		await expect(history).toHaveCount(0);
		await expect(questionTrigger).toBeFocused();
		if (width < 360) await page.getByRole("button", { name: "终端工具与更多信息" }).click();
		await page.getByRole("button", { name: "展开资源占用明细", exact: true }).click();
		await expect(page.getByRole("dialog", { name: "资源占用", exact: true })).toContainText("CPU 12%");
		expect((await terminal.boundingBox())!.height).toBe(before.height);
		await page.keyboard.press("Escape");
		if (width < 360) await page.keyboard.press("Escape");
		const actions = page.getByRole("button", { name: "任务操作", exact: true });
		await expect(page.getByRole("menuitem", { name: "结案任务", exact: true })).toHaveCount(0);
		await actions.click();
		await expect(page.getByRole("menuitem", { name: "移至 Validation", exact: true })).toBeVisible();
		await expect(page.getByRole("menuitem", { name: "Commit", exact: true })).toBeVisible();
		await expect(page.getByRole("menu", { name: "任务操作", exact: true })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(actions).toBeFocused();
		if (width <= 768) {
			await page.getByRole("button", { name: "展开下方按键栏", exact: true }).click();
			await expect(page.locator("[data-terminal-virtual-key-input-bar]")).toBeVisible();
			await expect(actions).toBeVisible();
			await page.getByRole("button", { name: "收起下方按键栏", exact: true }).click();
			await expect(page.locator("[data-terminal-virtual-key-input-bar]")).toHaveCount(0);
		}
		expect(connections()).toBe(beforeConnections);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: test.info().outputPath(`compact-focus-view-${width}.png`) });
	});
}

for (const width of [320, 359, 360, 390]) {
	test(`${width}px 旧卡隐藏自动操作，保留完整的手机导航及触控目标`, async ({ page }) => {
		await openWorkbench(page, width, 812, "compact&column=review&back_to_board&auto_review");
		const header = page.locator("[data-mobile-focused-task-card-header]");
		for (const button of await header.locator("button:visible").all()) {
			const box = (await button.boundingBox())!;
			expect(box.width).toBeGreaterThanOrEqual(44);
			expect(box.height).toBeGreaterThanOrEqual(44);
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(width);
		}
		await expect(header.getByRole("button", { name: "返回看板", exact: true })).toBeVisible();
		await expect(header.getByRole("button", { name: "展开上方导航与工具", exact: true })).toBeVisible();
		await expect(header.getByRole("button", { name: "展开问答记录", exact: true })).toBeVisible();
		if (width >= 360)
			await expect(header.getByRole("button", { name: "展开资源占用明细", exact: true })).toBeVisible();
		const cancelAutomaticAction = page.getByRole("button", { name: "Cancel Auto-commit", exact: true });
		await expect(cancelAutomaticAction).toHaveCount(0);
		await page.getByRole("button", { name: "展开下方按键栏", exact: true }).click();
		await expect(cancelAutomaticAction).toHaveCount(0);
		await page.getByRole("button", { name: "收起下方按键栏", exact: true }).click();
		await page.getByRole("button", { name: "终端工具与更多信息", exact: true }).click();
		const tools = page.getByRole("dialog", { name: "终端工具与更多信息", exact: true });
		await tools.getByRole("button", { name: "Find in terminal", exact: true }).click();
		const search = page.getByRole("textbox", { name: "Find in terminal", exact: true });
		await expect(search).toBeVisible();
		await expect(search).toBeFocused();
		await search.press("Escape");
		await expect(search).toHaveCount(0);
		await expect(header.getByRole("button", { name: "展开上方导航与工具", exact: true })).toBeVisible();
	});
}

for (const width of [320, 360]) {
	test(`${width}px ACP 旧卡没有移列资格时不显示自动操作`, async ({ page }) => {
		await openWorkbench(page, width, 812, "compact&acp&back_to_board&auto_review");
		const cancelAutomaticAction = page.getByRole("button", { name: "Cancel Auto-commit", exact: true });
		await expect(page.getByRole("button", { name: "任务操作", exact: true })).toHaveCount(0);
		await expect(cancelAutomaticAction).toHaveCount(0);
		await expect(page.locator("textarea")).toBeVisible();
	});
}

for (const sessionScenario of ["acp&column=review", "column=trash&auto_review"]) {
	for (const width of [320, 359]) {
		test(`${width}px 非 PTY 工作台保留资源详情入口：${sessionScenario}`, async ({ page }) => {
			await openWorkbench(page, width, 812, `compact&back_to_board&${sessionScenario}`);
			const moreInformation = page.getByRole("button", { name: "会话更多信息", exact: true });
			await moreInformation.click();
			const resourceDetails = page
				.getByRole("dialog", { name: "会话更多信息", exact: true })
				.getByRole("button", { name: "展开资源占用明细", exact: true });
			await expect(resourceDetails).toBeVisible();
			const box = (await resourceDetails.boundingBox())!;
			expect(box.width).toBeGreaterThanOrEqual(44);
			expect(box.x + box.width).toBeLessThanOrEqual(width);
			await resourceDetails.click();
			const resourcePopover = page.getByRole("dialog", { name: "资源占用", exact: true });
			await expect(resourcePopover).toContainText("CPU 12%");
			await expect(resourcePopover).toBeFocused();
			// 焦点不足以证明 Radix 交互层已就绪；先等浮层稳定且可命中，再验证键盘关闭。
			await resourcePopover.click({ trial: true });
			await resourcePopover.press("Escape");
			await expect(resourcePopover).toHaveCount(0);
			await expect(resourceDetails).toBeFocused();
			await page.keyboard.press("Escape");
			await expect(moreInformation).toBeFocused();
			if (sessionScenario.includes("acp")) {
				await expect(page.getByRole("menuitem", { name: "结案任务", exact: true })).toHaveCount(0);
				const actions = page.getByRole("button", { name: "任务操作", exact: true });
				await actions.click();
				await expect(page.getByRole("menuitem", { name: "Commit", exact: true })).toBeVisible();
				await expect(page.getByRole("menuitem", { name: "移至 Validation", exact: true })).toBeVisible();
				await page.keyboard.press("Escape");
				await expect(actions).toBeFocused();
			} else {
				await expect(page.getByRole("button", { name: "任务操作", exact: true })).toHaveCount(0);
				await expect(page.getByRole("button", { name: "Cancel Auto-commit", exact: true })).toHaveCount(0);
			}
		});
	}
}

for (const width of [320, 360, 390, 599, 600, 768, 960, 1440]) {
	test(`${width}px 任务图标独立可用且不拦截终端最后一行`, async ({ page }) => {
		const connections = await openWorkbench(page, width, 850, "compact&column=review");
		const actions = page.getByRole("button", { name: "任务操作", exact: true });
		await expect(actions).toBeInViewport({ ratio: 1 });
		await expect(actions).toHaveText("");
		const before = connections();
		await actions.click();
		const menu = page.getByRole("menu", { name: "任务操作", exact: true });
		await expect(menu).toBeFocused();
		await expect(menu.getByRole("menuitem", { name: "移至 Validation", exact: true })).toBeVisible();
		await menu.press("Escape");
		await expect(actions).toBeFocused();
		await expect(menu).toHaveCount(0);
		const screen = (await page.locator(".xterm-screen").boundingBox())!;
		expect(
			await page.evaluate(
				([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest(".kb-terminal-container")),
				[screen.x + screen.width - 32, screen.y + screen.height - 6],
			),
		).toBe(true);
		expect(connections()).toBe(before);
	});
}

test("窄屏放大草稿时仍可回到终端底部", async ({ page }) => {
	await openWorkbench(page, 390, 650, "compact&column=review");
	await page.locator("[data-terminal-context-split-toggle]").click();
	const composer = page.getByTestId("task-message-composer");
	await composer.getByRole("button", { name: "放大输入区" }).click();
	await page.evaluate(() => (window as unknown as { scrollWorkbenchAway: () => Promise<void> }).scrollWorkbenchAway());
	const latest = page.getByRole("button", { name: "Scroll to latest output" });
	await expect(latest).toBeInViewport({ ratio: 1 });
	await latest.click();
	await expect(latest).toHaveCount(0);
});
test("主会话执行中保留任务操作图标，说明当前无法移列", async ({ page }) => {
	await openWorkbench(page, 1080, 900, "column=in_progress&compact");
	const actions = page.getByRole("button", { name: "任务操作", exact: true });
	await actions.click();
	await expect(page.getByText("进入 Review 后可移至验证或结案", { exact: true })).toBeVisible();
	await expect(page.getByRole("menu")).toHaveCount(0);
	await expect(actions).toHaveAttribute("title", /Review/);
	await expect(actions).toHaveText("");
});
test("任务菜单保留回调与 Stage/Shelved/侧会话资格", async ({ page }) => {
	await openWorkbench(page, 1080, 900, "column=review&side");
	const actions = page.getByRole("button", { name: "任务操作", exact: true });
	await actions.click();
	await page.getByRole("menuitem", { name: "移至 Validation", exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				(window as unknown as { readTaskActionInvocations: () => string[] }).readTaskActionInvocations(),
			),
		)
		.toEqual(["validation"]);
	await page.getByLabel("工作台格位 1", { exact: true }).selectOption("task_sessions");
	await page.getByText("侧会话验证", { exact: true }).click();
	await expect(actions).toHaveCount(0);
});

test("Validation 菜单只保留结案并沿用回调", async ({ page }) => {
	await openWorkbench(page, 1080, 900, "column=validation");
	await page.getByRole("button", { name: "任务操作", exact: true }).click();
	await expect(page.getByRole("menuitem", { name: "移至 Validation", exact: true })).toHaveCount(0);
	await expect(page.getByRole("menuitem", { name: "Commit", exact: true })).toHaveCount(0);
	await page.getByRole("menuitem", { name: "结案任务", exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				(window as unknown as { readTaskActionInvocations: () => string[] }).readTaskActionInvocations(),
			),
		)
		.toEqual(["done"]);
});

for (const scenario of ["column=review&shelved", "column=trash"])
	test(`${scenario} 不提供任务执行菜单`, async ({ page }) => {
		await openWorkbench(page, 1080, 900, scenario);
		await expect(page.getByRole("button", { name: "任务操作", exact: true })).toHaveCount(0);
	});

for (const [width, height] of [
	[1080, 1920],
	[1440, 2560],
	[769, 1024],
	[1920, 1080],
]) {
	test(`${width}×${height} 自动布局、模块交换和终端连续性`, async ({ page }) => {
		const connections = await openWorkbench(page, width!, height!);
		const initialConnections = connections();
		const arrangement = height! > width! ? "agent_above_workbench_below" : "agent_left_workbench_right";
		await expect(page.locator("[data-focus-view-panel-arrangement]")).toHaveAttribute(
			"data-focus-view-panel-arrangement",
			arrangement,
		);
		const terminal = await page.locator(".kb-terminal-container").boundingBox();
		const workbench = await page.getByRole("region", { name: "任务工作台", exact: true }).boundingBox();
		expect(terminal).not.toBeNull();
		expect(workbench).not.toBeNull();
		if (height! > width!) {
			expect(workbench!.y).toBeGreaterThan(terminal!.y + terminal!.height - 2);
			expect(terminal!.width).toBeGreaterThan(width! * 0.7);
		} else expect(workbench!.x).toBeGreaterThan(terminal!.x);
		await page.screenshot({ path: test.info().outputPath(`task-workbench-${width}x${height}.png`) });
		await page.getByLabel("工作台格位 1", { exact: true }).selectOption("prompt_queue");
		await expect(page.getByLabel("工作台格位 2", { exact: true })).toHaveValue("cross_task_relations");
		await page.getByLabel("工作台格位 1", { exact: true }).selectOption("task_sessions");
		await page.getByLabel("工作台格位 1", { exact: true }).selectOption("exploration_map");
		await page.getByRole("button", { name: "工作台布局", exact: true }).click();
		await page.getByRole("menuitemradio", { name: "上下", exact: true }).click();
		await page.keyboard.press("Escape");
		await page.setViewportSize({ width: 1920, height: 1080 });
		await expect(page.locator("[data-focus-view-panel-arrangement]")).toHaveAttribute(
			"data-focus-view-panel-arrangement",
			"agent_above_workbench_below",
		);
		if (width === 1080) {
			const terminalNode = await page.locator(".kb-terminal-container").elementHandle();
			await page.setViewportSize({ width: 390, height: 812 });
			await expect(page.locator("[data-mobile-focused-task-session-toolbar-host]")).toBeVisible();
			await page.setViewportSize({ width: 1920, height: 1080 });
			expect(
				await terminalNode!.evaluate((element) => element === document.querySelector(".kb-terminal-container")),
			).toBe(true);
		}
		expect(connections()).toBe(initialConnections);
		expect(
			await page.evaluate(() =>
				(window as unknown as { readWorkbenchTerminalCount: () => number }).readWorkbenchTerminalCount(),
			),
		).toBe(1);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1920);
		await page.getByRole("button", { name: "重置布局", exact: true }).click();
		await expect(page.getByLabel("工作台格位 1", { exact: true })).toHaveValue("cross_task_relations");
		await expect(page.getByLabel("工作台格位 2", { exact: true })).toHaveValue("prompt_queue");
		await page.getByRole("button", { name: "工作台布局", exact: true }).click();
		await expect(page.getByRole("menuitemradio", { name: "自动", exact: true })).toHaveAttribute(
			"aria-checked",
			"true",
		);
	});
}

test("会话对话框关闭、换格与 Changes 返回后保留草稿", async ({ page }) => {
	await openWorkbench(page, 1080, 1920);
	await page.getByLabel("工作台格位 1", { exact: true }).selectOption("task_sessions");
	await page.getByRole("button", { name: "新建会话", exact: true }).click();
	await page.getByPlaceholder("首条消息可留空，创建后再输入…").fill("跨格位保留的会话草稿");
	await page.keyboard.press("Escape");
	await page.getByLabel("工作台格位 1", { exact: true }).selectOption("cross_task_relations");
	await page.getByRole("button", { name: "Changes", exact: true }).click();
	await page.getByRole("button", { name: "Changes", exact: true }).click();
	await page.getByLabel("工作台格位 1", { exact: true }).selectOption("task_sessions");
	await page.getByRole("button", { name: "新建会话", exact: true }).click();
	await expect(page.getByPlaceholder("首条消息可留空，创建后再输入…")).toHaveValue("跨格位保留的会话草稿");
	await page.route("**/api/trpc/runtime.lookupTaskConversationSessionCreation*", (route) =>
		route.fulfill({ json: [{ result: { data: null } }] }),
	);
	await page.route("**/api/trpc/runtime.createTaskConversationSession*", (route) =>
		route.fulfill({
			json: [{ result: { data: { ok: false, error: "隔离环境：创建失败后保留草稿", creation: null } } }],
		}),
	);
	await page.getByRole("button", { name: "创建会话", exact: true }).click();
	await expect(page.getByText("隔离环境：创建失败后保留草稿", { exact: true })).toBeVisible();
	await expect(page.getByPlaceholder("首条消息可留空，创建后再输入…")).toHaveValue("跨格位保留的会话草稿");
	await page.screenshot({ path: test.info().outputPath("portrait-session-creation.png") });
});

test("拖动比例和手动布局在刷新后恢复", async ({ page }) => {
	await openWorkbench(page, 1080, 1920);
	const handle = await page
		.getByRole("separator", { name: "Resize agent and diff panels", exact: true })
		.boundingBox();
	await page.mouse.move(handle!.x + handle!.width / 2, handle!.y);
	await page.mouse.down();
	await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + 100);
	await page.mouse.up();
	const ratio = await page.evaluate(() =>
		localStorage.getItem("kanban.focus-view-stacked-agent-panel-height-ratio.v1"),
	);
	expect(Number(ratio)).toBeGreaterThan(0.6);
	await page.getByRole("separator", { name: "调整任务工作台格位大小" }).focus();
	await page.keyboard.press("ArrowRight");
	await page.getByLabel("工作台格位 2", { exact: true }).selectOption("exploration_map");
	await page.getByRole("button", { name: "工作台布局", exact: true }).click();
	await page.getByRole("menuitemradio", { name: "上下", exact: true }).click();
	await page.keyboard.press("Escape");
	await openWorkbench(page, 1920, 1080);
	await page.getByRole("button", { name: "工作台布局", exact: true }).click();
	await expect(page.getByRole("menuitemradio", { name: "上下", exact: true })).toHaveAttribute("aria-checked", "true");
	await page.keyboard.press("Escape");
	await expect(page.getByLabel("工作台格位 2", { exact: true })).toHaveValue("exploration_map");
	expect(
		await page.evaluate(() => localStorage.getItem("kanban.focus-view-stacked-agent-panel-height-ratio.v1")),
	).toBe(ratio);
	expect(
		Number(await page.evaluate(() => localStorage.getItem("kanban.task-workbench-side-by-side-slot-width-ratio.v1"))),
	).toBeCloseTo(0.55);
});

test("手机任务卡保留评论入口，读取失败不提供覆盖评论的保存入口", async ({ page }) => {
	await openWorkbench(page, 390, 812);
	await page.getByRole("button", { name: "展开任务卡", exact: true }).click();
	const button = page.getByRole("button", { name: "任务评论", exact: true });
	const box = await button.boundingBox();
	expect(box!.width).toBeGreaterThanOrEqual(44);
	expect(box!.height).toBeGreaterThanOrEqual(44);
	await button.click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await expect(page.getByRole("button", { name: "重新读取", exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "Add comment", exact: true })).toHaveCount(0);
});

async function openCommentsWithIsolatedRuntime(page: Page, failFirstSave = false) {
	await openWorkbench(page, 390, 812);
	const currentTaskCard = await page.evaluate(() =>
		(window as unknown as { readWorkbenchTaskCard: () => BoardCard }).readWorkbenchTaskCard(),
	);
	const savedComments: TaskCommentEntry[] = [];
	const writes: unknown[] = [];
	await page.route("**/api/trpc/taskCardAction.*", async (route) => {
		const snapshot = () => ({
			taskCard: { ...currentTaskCard, title: "隔离评论验证", taskCommentEntries: [...savedComments] },
			boardColumnIdContainingTaskCard: "in_progress",
			taskSessionSummaryLiveInRuntimeProcessMemory: null,
			taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
		});
		if (route.request().url().includes("readTaskCardWithBoardColumn")) {
			await route.fulfill({
				json: [
					{
						result: {
							data: {
								taskCardLookupOutcome: "task_card_found_on_workspace_board",
								taskCardSnapshot: snapshot(),
							},
						},
					},
				],
			});
		} else if (route.request().url().includes("updateTaskCardFieldValues")) {
			const input = (
				route.request().postDataJSON() as Record<string, RuntimeTaskCardActionUpdateFieldValuesRequest>
			)["0"]!;
			writes.push(input);
			if (failFirstSave && writes.length === 1) {
				await route.fulfill({
					status: 500,
					json: [
						{
							error: {
								message: "隔离环境：评论保存失败",
								code: -32603,
								data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
							},
						},
					],
				});
				return;
			}
			if (input.taskCardFieldUpdate.taskCardFieldUpdateInputKind !== "three_state_task_card_field_value_patch")
				throw new Error("评论保存必须使用字段 patch。");
			savedComments.splice(
				0,
				savedComments.length,
				...(input.taskCardFieldUpdate.taskCardFieldValuePatch.taskCommentEntries ?? []),
			);
			await route.fulfill({ json: [{ result: { data: { taskCardSnapshotAfterAction: snapshot() } } }] });
		} else await route.abort();
	});
	await page.getByRole("button", { name: "展开任务卡", exact: true }).click();
	await page.getByRole("button", { name: "任务评论", exact: true }).click();
	await expect(page.getByPlaceholder("Write a task comment...")).toBeVisible();
	return { writes, savedComments };
}

for (const closeMethod of ["关闭按钮", "Escape"] as const) {
	test(`评论对话框通过${closeMethod}关闭不会提交新评论草稿`, async ({ page }) => {
		const { writes, savedComments } = await openCommentsWithIsolatedRuntime(page);
		await page.getByPlaceholder("Write a task comment...").fill("尚未确认的新评论");
		if (closeMethod === "关闭按钮") await page.getByRole("button", { name: "关闭填写窗口", exact: true }).click();
		else await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toBeHidden();
		await page.getByRole("button", { name: "任务评论", exact: true }).click();
		await expect(page.getByPlaceholder("Write a task comment...")).toBeVisible();
		expect(writes).toHaveLength(0);
		expect(savedComments).toHaveLength(0);
	});
}

test("评论浮窗允许操作背景，保留草稿且不自动提交", async ({ page }) => {
	const { writes } = await openCommentsWithIsolatedRuntime(page);
	await page.getByPlaceholder("Write a task comment...").fill("背景操作后保留的评论");
	await page.mouse.click(1, 1);
	await expect(page.getByRole("dialog")).toBeVisible();
	await expect(page.getByPlaceholder("Write a task comment...")).toHaveValue("背景操作后保留的评论");
	expect(writes).toHaveLength(0);
});

test("评论对话框新评论只显式提交，失败可重试且既有评论仍在失焦时保存", async ({ page }) => {
	const { writes, savedComments } = await openCommentsWithIsolatedRuntime(page, true);
	const newComment = page.getByPlaceholder("Write a task comment...");
	await newComment.fill("明确提交的新评论");
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Add comment", exact: true })).toBeFocused();
	expect(writes).toHaveLength(0);
	await expect(newComment).toHaveValue("明确提交的新评论");
	await page.getByRole("button", { name: "Add comment", exact: true }).click();
	await expect(page.getByRole("alert")).toContainText("隔离环境：评论保存失败");
	await expect(page.getByPlaceholder("Edit task comment...")).toHaveValue("明确提交的新评论");
	expect(savedComments).toHaveLength(0);
	await page.getByRole("button", { name: "重试保存", exact: true }).click();
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect.poll(() => writes.length).toBe(2);
	await expect(newComment).toBeEnabled();
	expect(savedComments).toEqual([expect.objectContaining({ commentText: "明确提交的新评论" })]);
	await page.getByPlaceholder("Edit task comment...").fill("修改已有评论");
	await newComment.click();
	await expect.poll(() => savedComments[0]?.commentText).toBe("修改已有评论");
	expect(writes).toHaveLength(3);
});

test("普通详情从后台核验打开旧正文，权威绑定出现时保留已加载页", async ({ page }) => {
	const connections = await openWorkbench(page, 1440, 900, "legacy_native_history&column=review");
	const initialConnections = connections();
	let reads = 0;
	let authorityAvailable = false;
	const chatRecord = (id: string, content: string) => ({ id, content, role: "assistant", createdAt: 1 });
	await page.route("**/api/trpc/runtime.getTaskConversationHistoryPage*", async (route) => {
		reads++;
		const input = new URL(route.request().url()).searchParams.get("input") ?? "";
		const older = input.includes("older-cursor");
		const value =
			reads === 1
				? {
						availability: "unavailable",
						messages: [],
						nextCursor: null,
						notice: "正在后台核验原生转录目录",
						unavailabilityReason: "binding_pending",
						nativeHistoryLookup: { status: "scanning", searchedDirectories: [] },
					}
				: authorityAvailable
					? {
							availability: "available",
							messages: [chatRecord("bound", "权威绑定的正文")],
							nextCursor: null,
							notice: null,
						}
					: {
							availability: "available",
							messages: [older ? chatRecord("older", "更早的只读正文") : chatRecord("latest", "最新的只读正文")],
							nextCursor: older ? null : "older-cursor",
							notice: "已核实，仅供阅读。",
							nativeHistorySource: "verified_read_only",
							nativeHistoryLookup: { status: "verified", searchedDirectories: [] },
						};
		await route.fulfill({ json: [{ result: { data: value } }] });
	});
	await page.getByRole("button", { name: "终端工具与更多信息", exact: true }).click();
	await page.getByRole("button", { name: "以文档阅读会话记录", exact: true }).click();
	const reader = page.getByRole("region", { name: "会话转录文档" });
	await expect(reader.getByText("正在后台核验原生转录目录")).toBeVisible();
	await expect(reader.getByText("最新的只读正文")).toBeVisible();
	await reader.getByRole("button", { name: "加载更早记录" }).click();
	await expect(reader.getByText("更早的只读正文")).toBeVisible();
	authorityAvailable = true;
	await page.evaluate(() =>
		(
			window as unknown as { publishWorkbenchAuthoritativeNativeHistoryBinding: () => void }
		).publishWorkbenchAuthoritativeNativeHistoryBinding(),
	);
	await expect(reader.getByText("历史读取来源已切换", { exact: false })).toBeVisible();
	await expect(reader.getByText("更早的只读正文")).toBeVisible();
	await reader.getByRole("button", { name: "刷新到最新" }).click();
	await expect(reader.getByText("权威绑定的正文")).toBeVisible();
	expect(connections()).toBe(initialConnections);
});

for (const transport of ["terminal", "acp"]) {
	test(`旧卡只保留手动 Git 快捷操作 · ${transport}`, async ({ page }) => {
		await openWorkbench(page, 1080, 900, `column=review&auto_review&${transport}`);
		await expect(page.getByRole("button", { name: /Cancel Auto-/ })).toHaveCount(0);
		const readActions = () =>
			page.evaluate(() =>
				(window as unknown as { readTaskActionInvocations: () => string[] }).readTaskActionInvocations(),
			);
		expect(await readActions()).toEqual([]);
		const menu = page.getByRole("button", { name: "任务操作", exact: true });
		await menu.click();
		await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
		await expect.poll(readActions).toEqual(["commit"]);
		await menu.click();
		await page.getByRole("menuitem", { name: "打开 PR", exact: true }).click();
		await expect.poll(readActions).toEqual(["commit", "pr"]);
	});
}
