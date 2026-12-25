import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Page } from "../../web-ui/node_modules/playwright-core";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExit,
} from "./runtime-integration-test-spawned-child-process-lifecycle";
import { createTaskEditorPackagedRuntimeBrowserTestFixture } from "./task-editor-packaged-runtime-browser-test-fixture";

// 4c0ba：任务页长消息输入栏在真实运行时、真实浏览器、真实 PTY 下的端到端验证；只有 Claude 本体是合成的。
// 需要先做隔离构建，再用 KANBAN_TASK_MESSAGE_DRAFT_PACKAGED_CLI_PATH 指向它。等待空闲回收约需两分钟。
const packagedCliPath = process.env.KANBAN_TASK_MESSAGE_DRAFT_PACKAGED_CLI_PATH;
const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(() => children.sigkillEveryStillRunningChildProcessAndWaitForExit());

const composer = (page: Page) => page.getByTestId("task-message-composer");
const editor = (page: Page) => page.getByRole("textbox", { name: "给这个会话写消息" });
const expandComposer = async (page: Page) => {
	if ((await composer(page).getAttribute("data-expanded")) === "false")
		await composer(page).locator("button[aria-expanded=false]").click();
	await editor(page).waitFor();
};

it.skipIf(!packagedCliPath)(
	"断网、刷新、切卡、换设备、会话回收都不丢草稿，断线重试只送达一次",
	async () => {
		if (!packagedCliPath) throw new Error("缺少任务隔离构建的 CLI");
		const browserFixture = await createTaskEditorPackagedRuntimeBrowserTestFixture(packagedCliPath, children);
		const { fixture, client, origin, evidenceDirectory, environment } = browserFixture;
		const agentDirectory = join(fixture.fixtureRootDirectoryPath, "synthetic-agent");
		mkdirSync(agentDirectory);
		copyFileSync(
			join(import.meta.dirname, "fixtures/claude-hook-reporting-synthetic-tui.cjs"),
			join(agentDirectory, "claude"),
		);
		chmodSync(join(agentDirectory, "claude"), 0o755);
		environment.PATH = `${agentDirectory}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;

		const createTaskProject = (repositoryDirectoryName: string) => {
			const repository = fixture.createNonBareRepository({ repositoryDirectoryName });
			writeFileSync(join(repository.repositoryPath, ".gitignore"), "received-prompts.jsonl\nfinish-turn\n");
			repository.commitAllRepositoryFilesAtDate({
				message: "初始化隔离仓库",
				authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
			});
			return repository.repositoryPath;
		};
		const projectPath = createTaskProject("message-draft-project");
		const otherProjectPath = createTaskProject("message-draft-other-project");
		const receivedPrompts = (path: string): { text: string; resumed: boolean }[] => {
			const file = join(path, "received-prompts.jsonl");
			return existsSync(file)
				? readFileSync(file, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line))
				: [];
		};
		const timesReceived = (path: string, text: string) =>
			receivedPrompts(path).filter((prompt) => prompt.text.includes(text)).length;

		const runtime = await browserFixture.startRuntime(projectPath);
		const browser = await browserFixture.launchBrowser();
		const measurements: Record<string, unknown> = {};
		try {
			const nonce = (await client().runtime.issueKanbanWebUiPageLoadRequestOriginNonce.mutate())
				.kanbanWebUiPageLoadIssuedRequestOriginNonce;
			const addProject = async (path: string) => {
				const response = await fetch(`${origin}/api/trpc/projects.add`, {
					method: "POST",
					headers: { "content-type": "application/json", "x-kanban-web-ui-page-load-request-origin-nonce": nonce },
					body: JSON.stringify({ path }),
				});
				const id = ((await response.json()) as { result?: { data?: { project?: { id: string } } } }).result?.data
					?.project?.id;
				if (!id) throw new Error("隔离项目未登记");
				return id;
			};
			const workspaceId = await addProject(projectPath);
			const otherWorkspaceId = await addProject(otherProjectPath);
			await client().runtime.saveConfig.mutate({
				selectedAgentId: "claude",
				agentSessionUserTurnIdleProcessRetentionDurationMinutes: 1,
			});

			// 每个项目一张 inplace 任务，Agent 的工作目录就是项目目录，便于直接核对收到了什么。
			const startTask = async (scopeId: string, taskId: string, title: string) => {
				const scoped = client(scopeId);
				const state = await scoped.workspace.getState.query();
				const now = Date.now();
				state.board.columns
					.find((column) => column.id === "in_progress")
					?.cards.push({
						id: taskId,
						title,
						prompt: `初始任务 ${title}`,
						startInPlanMode: false,
						baseRef: "main",
						createdAt: now,
						updatedAt: now,
						agentId: "claude",
						worktreeMode: "inplace",
						taskAgentPermissionMode: "bypass_all_permission_prompts",
					} as never);
				await scoped.workspace.saveState.mutate({
					board: state.board,
					sessions: state.sessions,
					expectedRevision: state.revision,
				});
				const started = await scoped.runtime.startTaskSession.mutate({
					taskId,
					agentId: "claude",
					prompt: `初始任务 ${title}`,
					baseRef: "main",
					worktreeMode: "inplace",
					startInPlanMode: false,
				});
				expect(started.error).toBeUndefined();
			};
			await startTask(workspaceId, "aaaa1", "整理发布说明");
			await startTask(otherWorkspaceId, "bbbb2", "排查登录超时");
			await expect.poll(() => timesReceived(projectPath, "初始任务"), { timeout: 30_000 }).toBe(1);
			await expect.poll(() => timesReceived(otherProjectPath, "初始任务"), { timeout: 30_000 }).toBe(1);

			const pageErrors: string[] = [];
			const openDevice = async (options: Parameters<typeof browser.newContext>[0]) => {
				const context = await browser.newContext(options);
				const page = await context.newPage();
				page.setDefaultTimeout(20_000);
				page.on("pageerror", (error) => pageErrors.push(error.message));
				await page.addInitScript(() => localStorage.setItem("kanban.onboarding.dialog.shown", "true"));
				return { context, page };
			};
			const taskUrl = (scopeId: string, taskId: string) => `${origin}/${scopeId}?task=${taskId}`;
			const serverText = async (taskId: string) =>
				(await client().taskMessageDraft.list.query({})).documents?.find((draft) => draft.taskId === taskId)?.text;

			const { context: desktopContext, page: desktop } = await openDevice({
				viewport: { width: 1440, height: 900 },
			});
			await desktop.goto(taskUrl(workspaceId, "aaaa1"));
			await composer(desktop).waitFor();
			expect(await composer(desktop).getAttribute("data-expanded")).toBe("true");
			measurements.expandedHeightPx = (await composer(desktop).boundingBox())?.height;
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "收起输入栏" }).click();
			expect(await composer(desktop).getAttribute("data-expanded")).toBe("false");
			measurements.collapsedHeightPx = (await composer(desktop).boundingBox())?.height;

			// 约 200 毫秒往返延迟下逐字输入：记录每次按键到下一帧的时间。
			await expandComposer(desktop);
			const network = await desktopContext.newCDPSession(desktop);
			await network.send("Network.enable");
			await network.send("Network.emulateNetworkConditions", {
				offline: false,
				latency: 200,
				downloadThroughput: -1,
				uploadThroughput: -1,
			});
			const longPrefix = "背景说明，逐段写清楚。\n".repeat(400);
			await editor(desktop).fill(longPrefix);
			await desktop.evaluate(`window.draftTypingSamples = [];
				document.addEventListener("keydown", () => {
					const startedAt = performance.now();
					requestAnimationFrame(() => requestAnimationFrame(() => window.draftTypingSamples.push(performance.now() - startedAt)));
				}, true);`);
			await editor(desktop).press("ControlOrMeta+End");
			await desktop.keyboard.type("Typing while the link has two hundred ms latency. ".repeat(3), { delay: 30 });
			const samples = ((await desktop.evaluate("window.draftTypingSamples")) as number[]).sort(
				(first, second) => first - second,
			);
			measurements.typingToFrameMs = {
				keystrokes: samples.length,
				draftCharacters: longPrefix.length,
				p50: samples[Math.floor(samples.length * 0.5)],
				p95: samples[Math.floor(samples.length * 0.95)],
				max: samples.at(-1),
			};
			expect(samples[Math.floor(samples.length * 0.95)]).toBeLessThan(100);

			// 断网继续写，恢复后补存完整，刷新后仍在。
			await editor(desktop).fill("断网之前写的。");
			await expect.poll(() => serverText("aaaa1")).toBe("断网之前写的。");
			await desktopContext.setOffline(true);
			await editor(desktop).pressSequentially("断网时接着写的。");
			await composer(desktop).getByText("连不上，已存在本机").waitFor();
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-offline.png") });
			expect(await serverText("aaaa1")).toBe("断网之前写的。");
			await desktopContext.setOffline(false);
			await expect.poll(() => serverText("aaaa1"), { timeout: 30_000 }).toBe("断网之前写的。断网时接着写的。");
			await desktop.reload();
			await expect.poll(() => editor(desktop).inputValue()).toBe("断网之前写的。断网时接着写的。");

			// 切到另一张卡（另一个项目）：那张卡是空的；回来仍在。
			await desktop.goto(taskUrl(otherWorkspaceId, "bbbb2"));
			await expandComposer(desktop);
			expect(await editor(desktop).inputValue()).toBe("");

			// 找回入口：在另一个项目里也能看到并直接打开。
			await desktop.getByTestId("task-message-recovery-menu-trigger").first().click();
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-recovery-menu.png") });
			await desktop.getByTestId("task-message-recovery-menu").getByText("整理发布说明").click();
			await expect.poll(() => editor(desktop).inputValue()).toBe("断网之前写的。断网时接着写的。");

			// 手机是另一台设备：看到同一份草稿，接着写，电脑随后也能看到。
			const { page: mobile } = await openDevice({
				viewport: { width: 390, height: 844 },
				deviceScaleFactor: 2,
				hasTouch: true,
				isMobile: true,
			});
			await mobile.goto(taskUrl(workspaceId, "aaaa1"));
			await expect.poll(() => editor(mobile).inputValue()).toBe("断网之前写的。断网时接着写的。");
			await expandComposer(mobile);
			await editor(mobile).fill("断网之前写的。断网时接着写的。手机上补了一句。");
			await expect.poll(() => serverText("aaaa1")).toContain("手机上补了一句");
			await mobile.screenshot({ path: join(evidenceDirectory, "mobile-composer.png") });
			await desktop.evaluate("window.dispatchEvent(new Event('focus'))");
			await expect.poll(() => editor(desktop).inputValue()).toContain("手机上补了一句");

			// 两边同时改：都保留，选择后才写入。
			await expandComposer(desktop);
			await desktopContext.setOffline(true);
			await editor(desktop).fill("电脑上的改法。");
			await editor(mobile).fill("手机上的改法。");
			await expect.poll(() => serverText("aaaa1")).toBe("手机上的改法。");
			await desktopContext.setOffline(false);
			await composer(desktop).getByText("这份草稿在另一处也改过").waitFor({ timeout: 40_000 });
			expect(await editor(desktop).inputValue()).toBe("电脑上的改法。");
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-conflict.png") });
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "两份接在一起" }).click();
			await expect.poll(() => serverText("aaaa1")).toBe("电脑上的改法。\n\n手机上的改法。");

			// 请求到了但答复丢失：先核对再决定，查到已送达就不再重发，确认后才清空。
			// 同一请求原样到达两次，验证所属实例自己也会去重。
			let browserSendRequests = 0;
			await desktop.route("**/api/trpc/runtime.sendTaskChatMessage**", async (route) => {
				if (browserSendRequests++ > 0) return route.continue();
				expect((await route.fetch()).ok()).toBe(true);
				expect((await route.fetch()).ok()).toBe(true);
				await route.abort("connectionreset");
			});
			const singleDelivery = "这条只该送到一次。\n第二行\n第三行";
			await editor(desktop).fill(singleDelivery);
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "发送", exact: true }).click();
			await composer(desktop).getByLabel("还没确认送达的消息").waitFor();
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-awaiting-confirmation.png") });
			await expect.poll(() => timesReceived(projectPath, "这条只该送到一次"), { timeout: 60_000 }).toBe(1);
			await composer(desktop).getByLabel("还没确认送达的消息").waitFor({ state: "detached", timeout: 60_000 });
			expect(browserSendRequests).toBe(1);
			expect(timesReceived(projectPath, "这条只该送到一次")).toBe(1);
			expect(await serverText("aaaa1")).toBe("");
			expect(
				receivedPrompts(projectPath)
					.find(({ text }) => text.includes("只该送到一次"))
					?.text.trim(),
			).toBe(singleDelivery);

			// 终端输入框里有没提交的字：不混写，占着不放就退回输入栏；清掉后重新发送才送达。
			const writeToTerminal = (text: string) =>
				client(workspaceId).runtime.sendTaskSessionInput.mutate({ taskId: "aaaa1", text });
			await writeToTerminal("终端里打了一半");
			await editor(desktop).fill("来自输入栏的消息");
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "发送", exact: true }).click();
			await composer(desktop).getByText("终端输入框里有还没提交的内容").waitFor({ timeout: 30_000 });
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-terminal-occupied.png") });
			// 运行时最多等终端框约 75 秒，到点如实判为没写入。
			await expect.poll(() => editor(desktop).inputValue(), { timeout: 120_000 }).toBe("来自输入栏的消息");
			await composer(desktop).getByRole("status").filter({ hasText: "消息没有写入" }).waitFor();
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-returned-to-draft.png") });
			expect(timesReceived(projectPath, "来自输入栏的消息")).toBe(0);
			await writeToTerminal("\x03");
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "发送", exact: true }).click();
			await expect.poll(() => timesReceived(projectPath, "来自输入栏的消息"), { timeout: 60_000 }).toBe(1);
			expect(receivedPrompts(projectPath).some(({ text }) => text.includes("终端里打了一半"))).toBe(false);
			await expect.poll(() => serverText("aaaa1"), { timeout: 60_000 }).toBe("");

			// 本轮结束后发：agent 这一轮没停之前不送。
			await editor(desktop).fill("请保持运行");
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "发送", exact: true }).click();
			await expect.poll(() => timesReceived(projectPath, "请保持运行"), { timeout: 60_000 }).toBe(1);
			await editor(desktop).fill("这一轮完了再看");
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "本轮结束后发" }).click();
			await composer(desktop).getByText("已排队，本轮结束后发").waitFor();
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-composer.png") });
			await desktop.waitForTimeout(2_000);
			expect(timesReceived(projectPath, "这一轮完了再看")).toBe(0);
			writeFileSync(join(projectPath, "finish-turn"), "");
			await expect.poll(() => timesReceived(projectPath, "这一轮完了再看"), { timeout: 60_000 }).toBe(1);

			// 会话被空闲回收：草稿仍在，从界面点发送就自动唤醒并送达。用没敲过终端的那张卡，敲过键会推迟回收。
			await desktop.goto(taskUrl(otherWorkspaceId, "bbbb2"));
			await expandComposer(desktop);
			await editor(desktop).fill("回收之后发出的消息");
			await expect.poll(() => serverText("bbbb2")).toBe("回收之后发出的消息");
			const readSession = async () =>
				(await client(otherWorkspaceId).workspace.getState.query()).sessions.bbbb2 as
					| { pid: number | null; agentSessionRuntimeReclamationOutcome?: unknown }
					| undefined;
			const readPid = async () => (await readSession())?.pid ?? null;
			await expect.poll(readPid, { timeout: 300_000, interval: 3_000 }).toBeNull();
			measurements.reclamationOutcome = (await readSession())?.agentSessionRuntimeReclamationOutcome;
			expect(measurements.reclamationOutcome).toBeTruthy();
			expect(await editor(desktop).inputValue()).toBe("回收之后发出的消息");
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-session-reclaimed.png") });
			expect(await readPid()).toBeNull();
			await editor(desktop).hover();
			await composer(desktop).getByRole("button", { name: "发送", exact: true }).click();
			await expect.poll(() => timesReceived(otherProjectPath, "回收之后发出的消息"), { timeout: 90_000 }).toBe(1);
			expect(receivedPrompts(otherProjectPath).at(-1)?.resumed).toBe(true);
			await expect.poll(() => serverText("bbbb2"), { timeout: 60_000 }).toBe("");
			await desktop.screenshot({ path: join(evidenceDirectory, "desktop-woken-by-send.png") });
			expect(pageErrors).toEqual([]);
		} finally {
			writeFileSync(join(evidenceDirectory, "measurements.json"), JSON.stringify(measurements, null, "\t"));
			writeFileSync(
				join(evidenceDirectory, "received-prompts.json"),
				JSON.stringify([...receivedPrompts(projectPath), ...receivedPrompts(otherProjectPath)], null, "\t"),
			);
			browserFixture.writeRuntimeOutput();
			await browser.close();
			runtime.kill("SIGINT");
			await waitForChildProcessExit(runtime, 30_000);
		}
	},
	900_000,
);
