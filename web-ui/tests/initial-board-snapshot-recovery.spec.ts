import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";

const projectId = "snapshot-recovery-project";
const taskId = "t1234";
const taskTitle = "Task from the first usable snapshot";
const updatedTaskTitleAfterReload = "Task updated in real time after reload";
const runtimeGenerationId = "00000000-0000-4000-8000-000000000001";
const scopePreferenceKey = "kanban.selected-board-or-single-project-scope.v1";
// 统一任务视图里任务的主行（Pinned 副本不带行锚点），两种范围、两种分组同一个锚点。
const taskCard = `[data-verification-anchor="cross-project-task-switcher-section-row:${projectId}:${taskId}"]`;
const viewingSystemSection = "[data-viewing-system-section-id]";
const taskDetail = `[data-verification-anchor="task-detail:${taskId}"]`;
const errorBoundaryAnchor = '[data-verification-anchor="app-error-boundary-fallback"]';
const errorBoundaryHeadingText = "Cline hit an unexpected UI error.";

const FATAL_CONSOLE_ERROR_PATTERNS = [
	/Minified React error/iu,
	/Maximum update depth exceeded/iu,
	/The above error occurred in/iu,
	/Uncaught\b/iu,
	/ChunkLoadError/iu,
	/Loading chunk .* failed/iu,
];

interface BrowserHealthMonitor {
	pageErrors: string[];
	fatalConsoleErrors: string[];
	assetFailures: string[];
	assertHealthy: () => Promise<void>;
}

function attachBrowserHealthMonitor(page: Page): BrowserHealthMonitor {
	const pageErrors: string[] = [];
	const fatalConsoleErrors: string[] = [];
	const assetFailures: string[] = [];

	page.on("pageerror", (error) => {
		pageErrors.push(error instanceof Error ? error.message : String(error));
	});
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		const text = message.text();
		if (FATAL_CONSOLE_ERROR_PATTERNS.some((pattern) => pattern.test(text))) {
			fatalConsoleErrors.push(text);
		}
	});
	page.on("response", (response) => {
		const url = response.url();
		if (url.includes("/assets/") && response.status() >= 400) {
			assetFailures.push(`${response.status()} ${url}`);
		}
	});

	return {
		pageErrors,
		fatalConsoleErrors,
		assetFailures,
		async assertHealthy() {
			expect(assetFailures, "静态生产资产不得 4xx/5xx").toEqual([]);
			expect(pageErrors, "不得出现未捕获的 pageerror").toEqual([]);
			expect(fatalConsoleErrors, "不得出现 React 或致命控制台错误").toEqual([]);
			expect(await page.locator(errorBoundaryAnchor).count(), "不得触发 AppErrorBoundary 锚点").toBe(0);
			expect(
				await page.getByText(errorBoundaryHeadingText, { exact: false }).count(),
				"不得渲染 AppErrorBoundary 错误文案",
			).toBe(0);
			expect(
				await page.getByText("Minified React error", { exact: false }).count(),
				"页面不得呈现压缩 React 错误码",
			).toBe(0);
		},
	};
}

function buildUpdatedTaskDeltaFrames(nextTitle: string): [string, string] {
	const workspaceDelta = JSON.stringify({
		type: "state_delta_v2",
		runtimeGenerationId,
		workspaceId: projectId,
		previousSequenceNumber: 1,
		sequenceNumber: 2,
		update: {
			type: "workspace_patch",
			workspaceId: projectId,
			workspace: {
				repoPath: `/isolated/${projectId}`,
				statePath: `/isolated/${projectId}/state.json`,
				revision: 2,
				git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			},
			cards: {
				upserts: [
					{
						id: taskId,
						title: nextTitle,
						prompt: nextTitle,
						baseRef: "main",
						startInPlanMode: false,
						createdAt: 1,
						updatedAt: 2,
					},
				],
				removedKeys: [],
			},
			columns: { upserts: [], removedKeys: [] },
			sessions: { upserts: [], removedKeys: [] },
		},
	});
	const projectsDelta = JSON.stringify({
		type: "state_delta_v2",
		runtimeGenerationId,
		workspaceId: projectId,
		previousSequenceNumber: 2,
		sequenceNumber: 3,
		update: {
			type: "projects_patch",
			currentProjectId: projectId,
			projects: { upserts: [], removedKeys: [] },
			projectDetails: [
				{
					projectId,
					inProgressTaskDetails: { upserts: [], removedKeys: [] },
					crossProjectTaskSwitcherEntries: {
						upserts: [
							{
								taskId,
								title: nextTitle,
								createdAt: 1,
								agentId: "codex",
								columnId: "review",
								turnOwner: "user",
								liveness: "none",
								userTurnKind: null,
								lastOutputAt: null,
								lastSubstantiveOutputAt: null,
								isParkedAwaitingDispatchedBackgroundWork: false,
								taskDescriptionLastUpdatedAt: 2,
								lastOpenedByUserAt: null,
								pinnedToTaskPinboardAt: 1,
								taskPinboardPinReason: null,
							},
						],
						removedKeys: [],
					},
				},
			],
		},
	});
	return [workspaceDelta, projectsDelta];
}

function initialSnapshot(view: "task" | "empty-board" | "no-projects" | "unavailable" = "task") {
	const hasTask = view === "task";
	const hasProject = view !== "no-projects";
	const unavailable = view === "unavailable";
	return JSON.stringify({
		type: "state_snapshot_v2",
		runtimeGenerationId,
		sequenceNumber: 1,
		workspaceId: hasProject ? projectId : null,
		snapshot: {
			type: "snapshot",
			currentProjectId: hasProject ? projectId : null,
			projects: hasProject
				? [
						{
							id: projectId,
							name: "Snapshot recovery project",
							path: `/isolated/${projectId}`,
							taskCounts: { backlog: 0, in_progress: 0, review: Number(hasTask), validation: 0, trash: 0 },
							availability: unavailable
								? { status: "unavailable", reason: "project_path_missing" }
								: { status: "available" },
							crossProjectTaskSwitcherEntries: hasTask
								? [
										{
											taskId,
											title: taskTitle,
											createdAt: 1,
											agentId: "codex",
											columnId: "review",
											turnOwner: "user",
											liveness: "none",
											userTurnKind: null,
											lastOutputAt: null,
											lastSubstantiveOutputAt: null,
											isParkedAwaitingDispatchedBackgroundWork: false,
											taskDescriptionLastUpdatedAt: 1,
											lastOpenedByUserAt: null,
											pinnedToTaskPinboardAt: 1,
											taskPinboardPinReason: null,
										},
									]
								: [],
						},
					]
				: [],
			workspaceState:
				hasProject && !unavailable
					? {
							repoPath: `/isolated/${projectId}`,
							statePath: `/isolated/${projectId}/state.json`,
							revision: 1,
							git: { currentBranch: "main", defaultBranch: "main", branches: [] },
							sessions: {},
							board: {
								columns: [
									{
										id: "review",
										title: "Review",
										cards: hasTask
											? [
													{
														id: taskId,
														title: taskTitle,
														prompt: taskTitle,
														baseRef: "main",
														startInPlanMode: false,
														createdAt: 1,
														updatedAt: 1,
													},
												]
											: [],
									},
								],
							},
						}
					: null,
			workspaceMetadata: null,
			notificationLog: [],
		},
	});
}

async function isolateBrowser(page: Page, allProjects = false): Promise<BrowserHealthMonitor> {
	const health = attachBrowserHealthMonitor(page);
	await page.clock.install();
	await page.addInitScript(
		({ key, allProjects }) => {
			localStorage.setItem("kanban.onboarding.dialog.shown", "true");
			localStorage.setItem(key, allProjects ? "board_scope_all_projects" : "single_project_scope");
		},
		{ key: scopePreferenceKey, allProjects },
	);
	await page.route("**/api/**", (route) => {
		const url = new URL(route.request().url());
		const pathname = url.pathname;
		if (pathname === "/api/passcode/status") {
			return route.fulfill({ json: { enabled: false, authenticated: true } });
		}
		if (pathname.startsWith("/api/trpc/")) {
			const procedures = pathname.slice("/api/trpc/".length).split(",");
			const isBatch = url.searchParams.get("batch") === "1";
			const estimatedCostData = {
				status: "ready",
				unavailableReason: null,
				generatedAtEpochMs: 1,
				recentWindowMinutes: 60,
				pricingSnapshotAsOfDate: "2026-12-15",
				items: [],
			};
			if (procedures.includes("dailyWorkProgressStatistics.getTaskEstimatedCostBatch")) {
				if (isBatch) {
					const batchPayload = procedures.map((proc) =>
						proc === "dailyWorkProgressStatistics.getTaskEstimatedCostBatch"
							? { result: { data: estimatedCostData } }
							: { error: { message: "Isolated from the runtime", code: -32603, data: { httpStatus: 503 } } },
					);
					return route.fulfill({ status: 200, json: batchPayload });
				}
				return route.fulfill({ status: 200, json: { result: { data: estimatedCostData } } });
			}
		}
		return route.fulfill({ status: 503, body: "Isolated from the runtime" });
	});
	return health;
}

test("静默缺首帧时，项目看板和 All projects 都能自动出卡，且刷新后可接收实时增量更新", async ({ page }) => {
	const health = await isolateBrowser(page, true);
	let snapshotRequests = 0;
	const sockets: WebSocketRoute[] = [];
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		sockets.push(socket);
		socket.onMessage((message) => {
			if (JSON.parse(String(message)).type !== "request_state_snapshot_v2") return;
			snapshotRequests++;
			socket.send(initialSnapshot());
		});
	});
	// 夹具任务的活动时间在 7 天窗外、但已置顶：Action 分组只在 Pinned 里露副本，Stage 分组另有主行。
	// 这里只关心首帧恢复后两种范围都出卡，所以认任务的任意一行。
	const taskRow = page.locator(`[data-cross-project-task-switcher-task-id="${taskId}"]`).first();
	await page.goto(`/${projectId}`);
	await health.assertHealthy();
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await expect(page.getByText("No projects yet")).toHaveCount(0);
	await expect(page.locator(viewingSystemSection)).toHaveCount(0);
	await page.clock.fastForward(5000);
	await expect(taskRow).toBeVisible();
	expect(snapshotRequests).toBe(1);
	await health.assertHealthy();

	await page.getByRole("button", { name: "Show only the current project" }).click();
	await expect(taskRow).toBeVisible();
	await page.reload();
	await health.assertHealthy();
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await page.clock.fastForward(5000);
	await expect(taskRow).toBeVisible();
	expect(snapshotRequests).toBe(2);

	// 刷新恢复后继续推送 state_delta_v2，确认界面能无刷新实时呈现最新标题且无错误边界。
	const activeSocket = sockets.at(-1);
	expect(activeSocket, "刷新后应已建立新的 WebSocket 连接").toBeDefined();
	for (const frame of buildUpdatedTaskDeltaFrames(updatedTaskTitleAfterReload)) {
		activeSocket?.send(frame);
	}
	await expect(page.getByText(updatedTaskTitleAfterReload, { exact: true }).first()).toBeVisible();
	await health.assertHealthy();
});

test("首帧持续失败时保留任务链接，点击重试后打开 Focus View", async ({ page }) => {
	const health = await isolateBrowser(page);
	const workspaceRequests: Array<string | null> = [];
	let snapshotRequests = 0;
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		workspaceRequests.push(new URL(socket.url()).searchParams.get("workspaceId"));
		if (workspaceRequests.length > 1) {
			socket.send(initialSnapshot());
			return;
		}
		const sendError = () => socket.send(JSON.stringify({ type: "error", message: "Injected snapshot failure" }));
		socket.onMessage((message) => {
			if (JSON.parse(String(message)).type !== "request_state_snapshot_v2") return;
			snapshotRequests++;
			sendError();
		});
		sendError();
	});
	const url = `/${projectId}?task=${taskId}&source=restore#board`;
	await page.goto(url);
	await health.assertHealthy();
	await expect.poll(() => snapshotRequests).toBe(1);
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await expect(page.locator(taskDetail)).toHaveCount(0);
	for (const attempt of [2, 3]) {
		await page.clock.fastForward(5000);
		await expect.poll(() => snapshotRequests).toBe(attempt);
	}
	await page.clock.fastForward(5000);
	await expect(page.getByText("任务加载失败", { exact: true })).toBeVisible();
	expect(snapshotRequests).toBe(3);
	await expect(page).toHaveURL(new RegExp(`${projectId}\\?task=${taskId}&source=restore#board$`));
	await expect(page.getByText("No projects yet")).toHaveCount(0);

	const navigations: string[] = [];
	page.on("framenavigated", (frame) => {
		if (frame === page.mainFrame()) navigations.push(frame.url());
	});
	await page.getByRole("button", { name: "重试", exact: true }).click();
	await expect(page.locator(taskDetail)).toBeVisible();
	await expect(page.getByText("任务加载失败", { exact: true })).toHaveCount(0);
	await expect(page).toHaveURL(new RegExp(`${projectId}\\?task=${taskId}&source=restore#board$`));
	expect(workspaceRequests).toEqual([projectId, projectId]);
	expect(navigations).toEqual([]);
	await health.assertHealthy();
});

test("真实的空看板和无项目状态在成功收到快照后显示", async ({ page }) => {
	const health = await isolateBrowser(page);
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		socket.onMessage((message) => {
			if (JSON.parse(String(message)).type !== "request_state_snapshot_v2") return;
			const hasProject = new URL(socket.url()).searchParams.has("workspaceId");
			socket.send(initialSnapshot(hasProject ? "empty-board" : "no-projects"));
		});
	});
	await page.goto(`/${projectId}`);
	await health.assertHealthy();
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await expect(page.locator(viewingSystemSection)).toHaveCount(0);
	await page.clock.fastForward(5000);
	await expect(page.locator('[data-viewing-system-section-id="review"]')).toBeVisible();
	await expect(page.locator(taskCard)).toHaveCount(0);

	await page.goto("/");
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await expect(page.getByText("No projects yet")).toHaveCount(0);
	await page.clock.fastForward(5000);
	await expect(page.getByText("No projects yet")).toBeVisible();
	await health.assertHealthy();
});

test("同一项目重连仍保留卡片，补证耗尽后可从看板上重试", async ({ page }) => {
	const health = await isolateBrowser(page);
	const connections: WebSocketRoute[] = [];
	let snapshotRequests = 0;
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		connections.push(socket);
		if (connections.length !== 2) socket.send(initialSnapshot());
		else {
			socket.onMessage((message) => {
				if (JSON.parse(String(message)).type === "request_state_snapshot_v2") snapshotRequests++;
			});
		}
	});
	await page.goto(`/${projectId}`);
	await health.assertHealthy();
	await expect(page.locator(taskCard)).toBeVisible();
	await connections[0]?.close();
	await expect.poll(() => connections.length).toBe(2);
	await expect(page.locator(taskCard)).toBeVisible();
	await expect(page.getByText("正在加载任务", { exact: true })).toHaveCount(0);
	for (const attempt of [1, 2, 3]) {
		await page.clock.fastForward(5000);
		await expect.poll(() => snapshotRequests).toBe(attempt);
	}
	await page.clock.fastForward(5000);
	await expect(page.getByText("后台同步暂未完成，已保留当前内容")).toBeVisible();
	await expect(page.locator(taskCard)).toBeVisible();

	await page.getByRole("button", { name: "重试", exact: true }).click();
	await expect(page.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
	await expect(page.locator(taskCard)).toBeVisible();
	expect(connections).toHaveLength(3);
	await health.assertHealthy();
});

test("Focus 断线超过 20 秒仍保留详情和选中任务，联网后原地自动恢复", async ({ page }) => {
	const health = await isolateBrowser(page);
	const sockets: WebSocketRoute[] = [];
	let attempts = 0;
	await page.routeWebSocket("**/api/terminal/**", (socket) => {
		if (new URL(socket.url()).pathname === "/api/terminal/control")
			socket.send(JSON.stringify({ type: "restore", cols: 60, rows: 24, snapshot: "隔离终端\r\n> " }));
	});
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		sockets.push(socket);
		if (sockets.length === 1) socket.send(initialSnapshot());
		socket.onMessage((message) => {
			if (JSON.parse(String(message)).type !== "request_state_snapshot_v2") return;
			if (++attempts === 4) socket.send(initialSnapshot());
		});
	});
	await page.goto(`/${projectId}?task=${taskId}`);
	const detail = page.locator(taskDetail);
	await expect(detail).toBeVisible();
	const terminal = page.locator(".kb-terminal-container .xterm-screen").first();
	await expect(terminal).toBeVisible();
	await terminal.evaluate((el) => el.setAttribute("data-test-retained", "true"));
	await detail.evaluate((el) => el.setAttribute("data-test-retained", "true"));
	await sockets[0]?.close();
	await expect.poll(() => sockets.length).toBe(2);
	const status = page.getByText("后台同步暂未完成，已保留当前内容");
	await expect(status).toBeVisible();
	for (const expectedAttempts of [1, 2, 3, 3, 3]) {
		await page.clock.fastForward(5000);
		await expect.poll(() => attempts).toBe(expectedAttempts);
		await expect(detail).toHaveAttribute("data-test-retained", "true");
		await expect(terminal).toHaveAttribute("data-test-retained", "true");
		await expect(page).toHaveURL(new RegExp(`task=${taskId}$`));
		await expect(page.getByText("任务加载失败", { exact: true })).toHaveCount(0);
		await expect(page.getByText(/状态同步缺少完整基线/)).toHaveCount(0);
		await expect(status).toHaveCount(1);
	}
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(status).toHaveCount(0);
	await expect(detail).toHaveAttribute("data-test-retained", "true");
	await expect(terminal).toHaveAttribute("data-test-retained", "true");
	expect(attempts).toBe(4);
	expect(sockets).toHaveLength(2);
	await health.assertHealthy();
});

test("同项目 330 张卡片已加载后，切换 Focus 无需重新加载项目", async ({ page }, testInfo) => {
	const health = await isolateBrowser(page);
	const frame = JSON.parse(initialSnapshot());
	const project = frame.snapshot.projects[0];
	const review = frame.snapshot.workspaceState.board.columns[0];
	const otherTaskId = "t1235";
	const ids = [taskId, otherTaskId, ...Array.from({ length: 328 }, (_, index) => `k${1000 + index}`)];
	project.taskCounts.review = ids.length;
	review.cards = ids.map((id) => ({ ...review.cards[0], id, title: id }));
	project.crossProjectTaskSwitcherEntries = ids.map((id) => ({
		...project.crossProjectTaskSwitcherEntries[0],
		taskId: id,
		title: id,
		pinnedToTaskPinboardAt: id === taskId || id === otherTaskId ? 1 : null,
	}));
	let connections = 0;
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		connections++;
		socket.send(JSON.stringify(frame));
	});
	await page.goto(`/${projectId}?task=${taskId}`);
	await expect(page.locator(taskDetail)).toBeVisible();
	const durations: number[] = [];
	for (let index = 0; index < 20; index++) {
		const id = index % 2 === 0 ? otherTaskId : taskId;
		const row = page.locator(`[data-cross-project-task-switcher-task-id="${id}"]:visible`).first();
		await expect(row).toBeVisible();
		const start = performance.now();
		await row.click();
		await page.locator(`[data-verification-anchor="task-detail:${id}"]`).waitFor({ state: "visible" });
		durations.push(Math.round(performance.now() - start));
	}
	const p95 = durations.toSorted((a, b) => a - b)[18];
	await testInfo.attach("focus-duration-ms", {
		body: JSON.stringify({ durations, p95 }),
		contentType: "application/json",
	});
	expect(connections).toBe(1);
	await health.assertHealthy();
});

test("项目暂时不可用时保留任务链接，重新检查成功后恢复详情", async ({ page }) => {
	const health = await isolateBrowser(page);
	const connections: WebSocketRoute[] = [];
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		connections.push(socket);
		if (connections.length === 1) socket.send(initialSnapshot("unavailable"));
	});
	await page.goto(`/${projectId}?task=${taskId}`);
	await health.assertHealthy();
	await expect(page.getByText("Project unavailable", { exact: true })).toBeVisible();
	await expect(page).toHaveURL(new RegExp(`task=${taskId}$`));
	await page.getByRole("button", { name: "Recheck", exact: true }).click();
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await expect.poll(() => connections.length).toBe(2);
	await expect(page).toHaveURL(new RegExp(`task=${taskId}$`));
	await connections[1]?.send(initialSnapshot());
	await expect(page.locator(taskDetail)).toBeVisible();
	await health.assertHealthy();
});

test("同页进驾驶舱，返回看板和浏览器后退均保留原卡与地址", async ({ page }) => {
	const health = await isolateBrowser(page);
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => socket.send(initialSnapshot()));
	const url = `/${projectId}?task=${taskId}&source=restore#board`;
	await page.goto(url);
	await expect(page.locator(taskDetail)).toBeVisible();
	const entry = page.locator('[data-verification-anchor="cockpit-entry"]:visible').first();
	await expect(entry).not.toHaveAttribute("target", "_blank");
	await entry.click();
	await expect(page.getByTestId("cockpit-header")).toBeVisible();
	await expect(page).toHaveURL(/view=cockpit/);
	await page.getByRole("link", { name: "返回看板" }).click();
	await expect(page).toHaveURL(url);
	await expect(page.locator(taskDetail)).toBeVisible();
	await entry.click();
	await page.goBack();
	await expect(page).toHaveURL(url);
	await expect(page.locator(taskDetail)).toBeVisible();
	await health.assertHealthy();
});

test("驾驶舱弹出后复用原窗，双端刷新不重复创建，关闭后回到同页", async ({ page, context }) => {
	const health = await isolateBrowser(page);
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => socket.send(initialSnapshot()));
	await context.route("**/api/**", (route) =>
		new URL(route.request().url()).pathname === "/api/passcode/status"
			? route.fulfill({ json: { enabled: false, authenticated: true } })
			: route.fulfill({ status: 503, body: "isolated" }),
	);
	await context.routeWebSocket("**/*", () => {});
	const url = `/${projectId}?task=${taskId}`;
	await page.goto(url);
	const entry = page.locator('[data-verification-anchor="cockpit-entry"]:visible').first();
	await entry.click();
	const [child] = await Promise.all([
		page.waitForEvent("popup"),
		page.getByRole("button", { name: "弹出独立窗口" }).click(),
	]);
	await expect(page.locator(taskDetail)).toBeVisible();
	await expect(child.getByTestId("cockpit-header")).toBeVisible();
	await expect(child.getByRole("button", { name: "弹出独立窗口" })).toHaveCount(0);
	for (const refresh of [false, true]) {
		if (refresh) {
			await child.reload();
			await page.reload();
		}
		await expect(child.getByTestId("cockpit-header")).toBeVisible();
		await child.evaluate(() => {
			window.focus = () => {
				document.body.dataset.focused = "yes";
			};
		});
		await page.bringToFront();
		await entry.click();
		await expect(child.locator("body")).toHaveAttribute("data-focused", "yes");
		await expect(page).toHaveURL(url);
		expect(context.pages()).toHaveLength(2);
	}
	await child.evaluate(() => sessionStorage.setItem("chief-embedded-draft-v2", JSON.stringify({ text: "装帧讨论" })));
	await child.evaluate(() => {
		sessionStorage.setItem("cockpit.request.paper.one.open", "pending-local");
		sessionStorage.setItem('cockpit.peer.["studio","book","one","open"]', "pending-peer");
	});
	await child.close({ runBeforeUnload: true });
	await expect
		.poll(() => page.evaluate(() => sessionStorage.getItem("chief-embedded-draft-v2")))
		.toContain("装帧讨论");
	expect(await page.evaluate(() => sessionStorage.getItem("cockpit.request.paper.one.open"))).toBe("pending-local");
	expect(await page.evaluate(() => sessionStorage.getItem('cockpit.peer.["studio","book","one","open"]'))).toBe(
		"pending-peer",
	);
	await entry.click();
	await expect(page.getByTestId("cockpit-header")).toBeVisible();
	await page.evaluate(() => {
		window.open = () => null;
	});
	await page.getByRole("button", { name: "弹出独立窗口" }).click();
	await expect(page.getByText(/浏览器拦截了独立窗口/)).toBeVisible();
	await expect(page.getByTestId("cockpit-header")).toBeVisible();
	await health.assertHealthy();
});
