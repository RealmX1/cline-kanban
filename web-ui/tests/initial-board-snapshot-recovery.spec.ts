import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";

const projectId = "snapshot-recovery-project";
const taskId = "t1234";
const taskTitle = "Task from the first usable snapshot";
const scopePreferenceKey = "kanban.selected-board-or-single-project-scope.v1";
// 统一任务视图里任务的主行（Pinned 副本不带行锚点），两种范围、两种分组同一个锚点。
const taskCard = `[data-verification-anchor="cross-project-task-switcher-section-row:${projectId}:${taskId}"]`;
const viewingSystemSection = "[data-viewing-system-section-id]";
const taskDetail = `[data-verification-anchor="task-detail:${taskId}"]`;

function initialSnapshot(view: "task" | "empty-board" | "no-projects" | "unavailable" = "task") {
	const hasTask = view === "task";
	const hasProject = view !== "no-projects";
	const unavailable = view === "unavailable";
	return JSON.stringify({
		type: "state_snapshot_v2",
		runtimeGenerationId: "00000000-0000-4000-8000-000000000001",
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
														autoReviewEnabled: false,
														autoReviewMode: "commit",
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

async function isolateBrowser(page: Page, allProjects = false) {
	await page.clock.install();
	await page.addInitScript(
		({ key, allProjects }) => {
			localStorage.setItem("kanban.onboarding.dialog.shown", "true");
			localStorage.setItem(key, allProjects ? "board_scope_all_projects" : "single_project_scope");
		},
		{ key: scopePreferenceKey, allProjects },
	);
	await page.route("**/api/**", (route) => {
		if (new URL(route.request().url()).pathname === "/api/passcode/status") {
			return route.fulfill({ json: { enabled: false, authenticated: true } });
		}
		return route.fulfill({ status: 503, body: "Isolated from the runtime" });
	});
}

test("静默缺首帧时，项目看板和 All projects 都能自动出卡", async ({ page }) => {
	await isolateBrowser(page, true);
	let snapshotRequests = 0;
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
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
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await expect(page.getByText("No projects yet")).toHaveCount(0);
	await expect(page.locator(viewingSystemSection)).toHaveCount(0);
	await page.clock.fastForward(5000);
	await expect(taskRow).toBeVisible();
	expect(snapshotRequests).toBe(1);

	await page.getByRole("button", { name: "Show only the current project" }).click();
	await expect(taskRow).toBeVisible();
	await page.reload();
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await page.clock.fastForward(5000);
	await expect(taskRow).toBeVisible();
	expect(snapshotRequests).toBe(2);
});

test("首帧持续失败时保留任务链接，点击重试后打开 Focus View", async ({ page }) => {
	await isolateBrowser(page);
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
});

test("真实的空看板和无项目状态在成功收到快照后显示", async ({ page }) => {
	await isolateBrowser(page);
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		socket.onMessage((message) => {
			if (JSON.parse(String(message)).type !== "request_state_snapshot_v2") return;
			const hasProject = new URL(socket.url()).searchParams.has("workspaceId");
			socket.send(initialSnapshot(hasProject ? "empty-board" : "no-projects"));
		});
	});
	await page.goto(`/${projectId}`);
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
});

test("同一项目重连仍保留卡片，补证耗尽后可从看板上重试", async ({ page }) => {
	await isolateBrowser(page);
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
	await expect(page.getByText("任务加载失败，正在显示上次加载的看板")).toBeVisible();
	await expect(page.locator(taskCard)).toBeVisible();

	await page.getByRole("button", { name: "重试", exact: true }).click();
	await expect(page.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
	await expect(page.locator(taskCard)).toBeVisible();
	expect(connections).toHaveLength(3);
});

test("项目暂时不可用时保留任务链接，重新检查成功后恢复详情", async ({ page }) => {
	await isolateBrowser(page);
	const connections: WebSocketRoute[] = [];
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		connections.push(socket);
		if (connections.length === 1) socket.send(initialSnapshot("unavailable"));
	});
	await page.goto(`/${projectId}?task=${taskId}`);
	await expect(page.getByText("Project unavailable", { exact: true })).toBeVisible();
	await expect(page).toHaveURL(new RegExp(`task=${taskId}$`));
	await page.getByRole("button", { name: "Recheck", exact: true }).click();
	await expect(page.getByText("正在加载任务", { exact: true })).toBeVisible();
	await expect.poll(() => connections.length).toBe(2);
	await expect(page).toHaveURL(new RegExp(`task=${taskId}$`));
	await connections[1]?.send(initialSnapshot());
	await expect(page.locator(taskDetail)).toBeVisible();
});
