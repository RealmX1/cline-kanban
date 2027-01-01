import { expect, type Locator, type Page, test, type WebSocketRoute } from "@playwright/test";
import { USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET } from "../../src/config/user-interface-preferences-shared-across-browser-origins";
import type {
	RuntimeConfigResponse,
	RuntimeTerminalAgentModelSelectionOptionsResponse,
	TaskEditorCreationSubmissionStatus,
} from "../src/runtime/types";
import { taskCardActionToolbar } from "./task-card-action-toolbar-browser-locators";

const sourceProjectId = "editor-source-project";
const backgroundProjectId = "editor-background-project";
const task = {
	id: "editor-navigation-task",
	title: "来源项目的待办任务",
	prompt: "任务原文",
	baseRef: "main",
	startInPlanMode: false,
	createdAt: 123,
	updatedAt: 123,
};
const focusedTask = { ...task, id: "foc01", title: "始终保留的 Focus 任务" };
const crossProjectBacklogTask = { ...task, agentId: "claude" as const, title: "跨项目待办任务", createdAt: 456 };
function runtimeConfig(workspaceId: string): RuntimeConfigResponse {
	const selectedAgentId = workspaceId === backgroundProjectId ? "claude" : "codex";
	return {
		selectedAgentId,
		selectedShortcutLabel: null,
		agentAutonomousModeEnabled: true,
		newTaskStartInPlanModeByDefault: true,
		ompAgentSessionTransportForNewTasks: "pty_terminal",
		effectiveCommand: selectedAgentId,
		globalConfigPath: "/isolated/config.json",
		projectConfigPath: `/isolated/${workspaceId}/config.json`,
		readyForReviewNotificationsEnabled: false,
		notificationSoundEnabled: false,
		autoContinueOnConnectionDropEnabled: false,
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: false,
		postDeployVerificationForceCompleteEnabled: false,
		detectedCommands: ["codex", "claude"],
		agents: ["codex", "claude"].map((id) => ({
			id: id as "codex" | "claude",
			label: id === "codex" ? "OpenAI Codex" : "Claude Code",
			binary: id,
			command: id,
			defaultArgs: [],
			installed: true,
			configured: true,
		})),
		shortcuts: [],
		clineProviderSettings: {
			providerId: null,
			modelId: null,
			baseUrl: null,
			apiKeyConfigured: false,
			oauthProvider: null,
			oauthAccessTokenConfigured: false,
			oauthRefreshTokenConfigured: false,
			oauthAccountId: null,
			oauthExpiresAt: null,
		},
		commitPromptTemplate: "",
		openPrPromptTemplate: "",
		commitPromptTemplateDefault: "",
		openPrPromptTemplateDefault: "",
		userInterfacePreferencesSharedAcrossBrowserOrigins: {
			...USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
			taskCreateTerminalAgentModelSelectionsByProjectAndAgentKey: {
				[JSON.stringify([sourceProjectId, "codex"])]: "source-codex-model",
				[JSON.stringify([sourceProjectId, "claude"])]: "wrong-background-model",
			},
		},
		runtimeHostRemoteEditorAccessIdentity: {
			operatingSystemAccountUsername: "isolated-user",
			operatingSystemHostname: "isolated-host",
		},
	};
}
function workspaceState(workspaceId: string, includesFocusedTask = false) {
	return {
		repoPath: `/isolated/${workspaceId}`,
		statePath: `/isolated/${workspaceId}/state.json`,
		revision: 1,
		git: { currentBranch: "main", defaultBranch: "main", branches: [{ name: "main", isCurrent: true }] },
		sessions:
			includesFocusedTask && workspaceId === sourceProjectId
				? {
						[focusedTask.id]: {
							taskId: focusedTask.id,
							agentId: "codex",
							sessionTransport: "pty_terminal",
							turnOwner: "agent",
							liveness: "live",
							userTurnKind: null,
							workspacePath: `/isolated/${workspaceId}`,
							pid: 1,
							startedAt: Date.now(),
							updatedAt: Date.now(),
							lastOutputAt: Date.now(),
							reviewReason: null,
							exitCode: null,
						},
					}
				: {},
		board: {
			columns: ["backlog", "in_progress", "review", "validation", "trash"].map((id) => ({
				id,
				title: id,
				cards:
					id === "backlog"
						? workspaceId === sourceProjectId
							? [task]
							: includesFocusedTask
								? [crossProjectBacklogTask]
								: []
						: id === "review" && includesFocusedTask && workspaceId === sourceProjectId
							? [focusedTask]
							: [],
			})),
		},
	};
}
async function openRealApp(page: Page, includesFocusedTask = false, suggestAnotherProject = false) {
	const errors: string[] = [];
	const requests: Array<{ procedure: string; workspaceId: string; input: unknown }> = [];
	let savedSettingPresentationPreferences: Record<string, string> = {};
	let allocatedTaskIdSequence = 0;
	const savedPatches = new Map<string, Record<string, unknown>>();
	page.on("pageerror", (error) => {
		errors.push(error.message);
		console.error("隔离 App 页面错误：", error.stack);
	});
	page.on("console", (message) => {
		if (message.type() === "error") console.error("隔离 App 控制台：", message.text());
	});
	await page.addInitScript(() => localStorage.setItem("kanban.onboarding.dialog.shown", "true"));
	const sockets: WebSocketRoute[] = [];
	let terminalConnectionCount = 0;
	if (includesFocusedTask) {
		await page.addInitScript(() =>
			localStorage.setItem("kanban.selected-board-or-single-project-scope.v1", "board_scope_all_projects"),
		);
		await page.routeWebSocket("**/api/terminal/*", (socket) => {
			if (new URL(socket.url()).pathname === "/api/terminal/io") terminalConnectionCount++;
			if (new URL(socket.url()).pathname === "/api/terminal/control")
				socket.send(
					JSON.stringify({ type: "restore", cols: 60, rows: 24, snapshot: "来源 Focus 的隔离终端\r\n> " }),
				);
		});
	}
	const projects = [sourceProjectId, backgroundProjectId].map((id) => ({
		id,
		name: id === sourceProjectId ? "编辑来源项目" : "背景导航项目",
		path: `/isolated/${id}`,
		availability: { status: "available" },
		taskCounts: { backlog: id === sourceProjectId ? 1 : 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		// 统一任务视图（两种范围）的行只来自项目摘要的跨项目条目（真实 runtime 的广播会带），与整板保持一致。
		crossProjectTaskSwitcherEntries: (includesFocusedTask
			? [id === sourceProjectId ? task : crossProjectBacklogTask]
			: id === sourceProjectId
				? [task]
				: []
		).map((card) => ({
			taskId: card.id,
			title: card.title,
			createdAt: card.createdAt,
			agentId: id === sourceProjectId ? null : "claude",
			columnId: "backlog",
			turnOwner: "user",
			liveness: "none",
			userTurnKind: null,
			lastOutputAt: null,
			lastSubstantiveOutputAt: null,
			isParkedAwaitingDispatchedBackgroundWork: false,
			taskDescriptionLastUpdatedAt: Date.now(),
			lastOpenedByUserAt: Date.now(),
			pinnedToTaskPinboardAt: includesFocusedTask ? Date.now() : null,
			taskPinboardPinReason: null,
		})),
	}));
	await page.routeWebSocket("**/api/runtime/ws*", (socket) => {
		sockets.push(socket);
		const workspaceId = new URL(socket.url()).searchParams.get("workspaceId") ?? sourceProjectId;
		socket.send(
			JSON.stringify({
				type: "snapshot",
				currentProjectId: workspaceId,
				projects,
				workspaceState: workspaceState(workspaceId, includesFocusedTask),
				workspaceMetadata: { homeGitSummary: null, homeGitStateVersion: 0, taskWorkspaces: [] },
				clineSessionContextVersion: 0,
				notificationLog: [],
			}),
		);
	});
	await page.route("**/api/passcode/status", (route) =>
		route.fulfill({ json: { enabled: false, authenticated: true } }),
	);
	await page.route("**/api/trpc/**", async (route) => {
		const url = new URL(route.request().url());
		const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
		const payload = route.request().postDataJSON() ?? JSON.parse(url.searchParams.get("input") ?? "{}");
		const workspaceId = route.request().headers()["x-kanban-workspace-id"] ?? sourceProjectId;
		const results = procedures.map((procedure, index) => {
			const input = (url.searchParams.get("batch") === "1" ? payload[index] : payload) ?? {};
			requests.push({ procedure, workspaceId, input });
			let value: unknown;
			if (procedure === "cockpit.devices") return { result: { data: { local: "画室", peers: [], revision: 1 } } };
			if (procedure === "cockpit.getInboxBadgeSummary")
				return { result: { data: { counts: { pending: 2 }, complete: true } } };
			if (procedure === "cockpit.listItems")
				return {
					result: {
						data: {
							section: "pending",
							counts: { pending: 0 },
							rows: [],
							sources: [],
							projects: [],
							complete: true,
							offset: 0,
							nextOffset: null,
						},
					},
				};
			if (procedure.startsWith("chief")) return { result: { data: null } };
			if (procedure === "runtime.getConfig" || procedure === "runtime.saveConfig") {
				const preferencePatch =
					input.userInterfacePreferencesSharedAcrossBrowserOrigins?.taskEditorSettingPresentationBySettingKey;
				if (preferencePatch)
					savedSettingPresentationPreferences = { ...savedSettingPresentationPreferences, ...preferencePatch };
				const configuration = runtimeConfig(workspaceId);
				value = {
					...configuration,
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						...configuration.userInterfacePreferencesSharedAcrossBrowserOrigins,
						...(suggestAnotherProject ? { taskProjectAssignmentAutomaticAnalysisEnabled: true } : {}),
						taskEditorSettingPresentationBySettingKey: savedSettingPresentationPreferences,
					},
				};
			} else if (procedure === "workspace.getState" || procedure === "workspace.saveState")
				value = workspaceState(workspaceId, includesFocusedTask);
			else if (
				procedure === "taskCardAction.readTaskCardWithBoardColumn" ||
				procedure === "taskCardAction.updateTaskCardFieldValues"
			) {
				const column = workspaceState(workspaceId, includesFocusedTask).board.columns.find((column) =>
					column.cards.some((card) => card.id === input.taskId),
				);
				const card = column?.cards.find((card) => card.id === input.taskId);
				const key = JSON.stringify([workspaceId, input.taskId]);
				if (procedure === "taskCardAction.updateTaskCardFieldValues")
					savedPatches.set(key, {
						...savedPatches.get(key),
						...input.taskCardFieldUpdate.taskCardFieldValuePatch,
					});
				const snapshot = {
					taskCard: { ...card, ...savedPatches.get(key) },
					boardColumnIdContainingTaskCard: column?.id,
					taskSessionSummaryLiveInRuntimeProcessMemory: null,
					taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
				};
				value =
					procedure === "taskCardAction.updateTaskCardFieldValues"
						? { taskCardSnapshotAfterAction: snapshot }
						: { taskCardLookupOutcome: "task_card_found_on_workspace_board", taskCardSnapshot: snapshot };
			} else if (procedure === "taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress") {
				value = {
					agentSessionStartOutcome: "agent_session_started",
					taskCardSnapshotAfterAction: {
						taskCard: {
							...crossProjectBacklogTask,
							...savedPatches.get(JSON.stringify([workspaceId, input.taskId])),
						},
					},
				};
			} else if (procedure === "projects.getAllProjectsTaskSearchIndex")
				value = {
					projects: [
						{
							projectId: backgroundProjectId,
							projectName: "背景导航项目",
							tasks: [
								{
									...crossProjectBacklogTask,
									taskId: crossProjectBacklogTask.id,
									columnId: "backlog",
									agentId: "codex",
									mostRecentlyLaunchedAgentSessionAgentId: null,
									agentConversationProgressObservedAt: null,
								},
							],
						},
					],
				};
			else if (procedure === "workspace.getGitRepositoryInfo")
				value = workspaceState(workspaceId, includesFocusedTask).git;
			else if (procedure === "runtime.issueKanbanWebUiPageLoadRequestOriginNonce")
				value = { kanbanWebUiPageLoadIssuedRequestOriginNonce: "isolated-page-nonce" };
			else if (procedure === "runtime.getCodexConfigurationSyncOverview")
				value = { revision: 0, changes: [], sourceObservations: [], observationProblem: null };
			else if (procedure === "runtime.getClineKanbanAccess") value = { enabled: true };
			else if (procedure === "runtime.listAgentRaisedPendingUserDecisions") value = { decisions: [] };
			else if (procedure === "dailyWorkProgressStatistics.getSummary")
				value = {
					projects: [],
					metrics: [],
					achievements: [],
					celebrationEligibleAchievementIds: [],
					workspaceId: null,
					dateKey: "2026-10-25",
					timeZone: "America/New_York",
				};
			else if (procedure === "runtime.getClineProviderCatalog") value = { providers: [] };
			else if (procedure === "runtime.getTaskPromptDeliveryQueue")
				value = { entries: [], projectedEntriesByTaskId: {} };
			else if (procedure === "notificationIntelligence.listPanelTaskGroups") value = { groups: [] };
			else if (
				procedure === "runtime.getCodexNativeChatAvailability" ||
				procedure === "runtime.getNativeChatAvailability"
			)
				value = null;
			else if (procedure === "runtime.getTerminalAgentModelSelectionOptions")
				value = {
					agentId: input.agentId,
					defaultModelId: null,
					defaultLabel: "Default",
					options: [
						{ modelId: "source-codex-model", label: "来源模型", description: "来源模型" },
						{ modelId: "wrong-background-model", label: "错误背景模型", description: "错误背景模型" },
					],
				} satisfies RuntimeTerminalAgentModelSelectionOptionsResponse;
			else if (procedure === "workUnit.getRelationModelingPreview")
				value = {
					rootWorkUnitKey: "draft-root",
					workUnits: [],
					relations: [],
					depthsByWorkUnitKey: {},
					truncated: false,
				};
			else if (procedure === "workUnit.readRelationModelingEditorDraft") value = null;
			else if (procedure === "workUnit.resolveKanbanBoardCardIdentityByBareTaskId")
				value = {
					kanbanBoardCardIdentityCandidates: [sourceProjectId, backgroundProjectId].flatMap((projectId) =>
						workspaceState(projectId, includesFocusedTask).board.columns.flatMap((column) =>
							column.cards
								.filter((card) => card.id === input.bareTaskId)
								.map((card) => ({
									kanbanBoardCard: {
										workUnitType: "kanban_board_card",
										workspaceId: projectId,
										taskId: card.id,
										taskIncarnationCreatedAtEpochMs: card.createdAt,
									},
									workspaceRepositoryPath: `/isolated/${projectId}`,
									currentTitle: card.title,
									promptFirstParagraph: card.prompt,
									lastKnownBoardColumnId: column.id,
									movedToTrashColumnAt: null,
									permanentlyRemovedFromBoardAt: null,
									creationActorKind: null,
									kanbanBoardCardFirstObservationRoute: "isolated_browser_fixture",
								})),
						),
					),
				};
			else if (procedure === "workUnit.applyReferenceRelationModelingChangesDirectlyAsWebUiUser") value = {};
			else if (procedure === "workUnit.saveRelationModelingEditorDraft") value = { saved: true };
			else if (procedure === "workspace.allocateTaskIdForNewWebUiTaskCard")
				value = {
					allocatedTaskIdUniqueAgainstGlobalTaskIdentityRegistry: `a${String(++allocatedTaskIdSequence).padStart(4, "0")}`,
				};
			else if (procedure === "taskEditorCreation.getStatus") value = null;
			else if (procedure === "taskEditorCreation.submit")
				value = {
					submissionId: input.submissionId,
					workspaceId,
					taskId: input.newTaskCard.id,
					taskIncarnationCreatedAtEpochMs: input.newTaskCard.createdAt,
					cardPersisted: true,
					relationsCompleted: true,
					startRequested: input.startAgentAfterCreation,
					startCompleted: false,
					phase: input.startAgentAfterCreation ? "waiting_for_dependency" : "completed",
					lastError: null,
					recoveryCondition: input.startAgentAfterCreation ? "等待隔离 Agent 启动" : null,
					attemptsInCurrentRecoveryRound: 1,
					acceptedAtEpochMs: 1,
					updatedAtEpochMs: 1,
				} satisfies TaskEditorCreationSubmissionStatus;
			else if (
				procedure === "runtime.getWorkspaceTaskEditDrafts" ||
				procedure === "runtime.mutateWorkspaceTaskEditDrafts"
			)
				value = { ok: true, drafts: { draftsByTaskId: {}, supersededDraftCopies: [] } };
			else if (procedure === "deployment.getPostDeployVerificationState")
				value = { deploymentGroups: [], activeDeploymentId: null };
			else if (procedure.includes("Findings")) value = { findings: [] };
			else if (procedure.includes("QueuedTaskPromptDelivery")) value = { projectionsByTaskId: {} };
			else if (procedure === "support.analyzeTaskProjectAssignment")
				value = {
					operationId: input.operationId,
					currentWorkspaceId: workspaceId,
					inputFingerprint: "isolated",
					suggestedWorkspaceId: suggestAnotherProject ? backgroundProjectId : null,
					suggestedProjectName: suggestAnotherProject ? "另一项目" : null,
					rationale: "保留当前目标",
					confidence: "high",
					stablePromptPrefixSha256: "isolated",
				};
			if (value === undefined && includesFocusedTask)
				return {
					error: {
						message: `隔离浏览器夹具未提供 ${procedure}`,
						code: -32004,
						data: { code: "NOT_FOUND", httpStatus: 404 },
					},
				};
			return { result: { data: value === undefined ? {} : value } };
		});
		await route.fulfill({ json: url.searchParams.get("batch") === "1" ? results : results[0] });
	});
	await page.goto(`/${sourceProjectId}${includesFocusedTask ? `?task=${focusedTask.id}` : ""}`);
	try {
		if (includesFocusedTask) await expect(page.locator(".xterm-screen")).toBeVisible();
		else
			await expect(
				page.locator('[data-cross-project-task-switcher-task-id="editor-navigation-task"]').first(),
			).toBeVisible();
	} catch (failure) {
		throw new Error(
			JSON.stringify({ errors, requests, body: await page.locator("body").innerText() }) + String(failure),
		);
	}
	return {
		errors,
		requests,
		terminalConnectionCount: () => terminalConnectionCount,
		runtimeConnections: () => sockets.length,
		markBackgroundProjectUnavailable: () => {
			for (const socket of sockets) {
				try {
					socket.send(
						JSON.stringify({
							type: "projects_updated",
							currentProjectId: backgroundProjectId,
							projects: projects.map((project) =>
								project.id === backgroundProjectId
									? { ...project, availability: { status: "unavailable", reason: "project_path_missing" } }
									: project,
							),
						}),
					);
				} catch {
					/* 已结束的连接不再接收广播。 */
				}
			}
		},
	};
}

/**
 * 悬停精简行取出浮动动作条（挂在 body 上，按 aria-owns 找），点「Keep expanded in list」让完整卡留在列表里。
 * 行已是完整卡（没有精简行占位）时不用再展开。
 */
async function keepRowExpandedInList(row: Locator) {
	const compactRowPlaceholder = row.locator("[data-cross-project-task-switcher-compact-row-placeholder]").first();
	if ((await compactRowPlaceholder.count()) === 0) return;
	await compactRowPlaceholder.dispatchEvent("pointerenter", { pointerType: "mouse" });
	await (await taskCardActionToolbar(row)).getByRole("button", { name: "Keep expanded in list", exact: true }).click();
}

test("浮窗跟随原项目更新的默认 Agent，固定同款后保留选择", async ({ page }) => {
	await openRealApp(page);
	await page.locator('[data-cross-project-task-switcher-task-id="editor-navigation-task"]').first().click();
	const picker = page.getByRole("group", { name: "启动 Agent", exact: true });
	await expect(picker.getByRole("button", { name: "跟随默认 · Codex" })).toHaveAttribute("aria-pressed", "true");
	let next = "claude";
	await page.route("**/api/trpc/runtime.getConfig*", async (route) => {
		const data = { ...runtimeConfig(sourceProjectId), selectedAgentId: next };
		const response = { result: { data } };
		await route.fulfill({
			json: new URL(route.request().url()).searchParams.get("batch") === "1" ? [response] : response,
		});
	});
	await page.evaluate(() => window.dispatchEvent(new Event("kanban-default-agent-changed")));
	await expect(picker.getByRole("button", { name: "跟随默认 · Claude" })).toHaveAttribute("aria-pressed", "true");
	await picker.getByRole("button", { name: "固定 · Claude" }).click();
	next = "codex";
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect(picker.getByRole("button", { name: "跟随默认 · Codex" })).toHaveAttribute("aria-pressed", "false");
	await expect(picker.getByRole("button", { name: "固定 · Claude" })).toHaveAttribute("aria-pressed", "true");
});

for (const width of [320, 390, 1440]) {
	test(`${width}px 真实 App 项目入口从全局顶栏移至会话工具栏，收窄范围保留原终端`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const fixture = await openRealApp(page, true);
		const projectSwitcher = page.getByTestId("top-bar-project-switcher-trigger");
		const projectButton = page.getByTestId("agent-session-toolbar-focused-task-project-narrowing-button");
		await expect(projectSwitcher).toContainText("All projects");
		await expect(projectButton).toHaveText("编辑来源项目");
		await expect(page.locator("[data-focus-view-session-information-toolbar]")).toContainText("编辑来源项目");
		await expect(
			page.locator('[data-testid="top-bar-project-switcher-board-scope-focused-task-project-breadcrumb"]'),
		).toHaveCount(0);
		const terminal = await page.locator(".xterm-screen").elementHandle();
		await expect.poll(fixture.terminalConnectionCount).toBe(1);
		const connectionsBeforeScopeChange = fixture.terminalConnectionCount();
		await projectButton.click();
		await expect(projectSwitcher).toContainText("编辑来源项目");
		await expect(projectButton).toHaveCount(0);
		expect(await terminal!.evaluate((element) => element.isConnected)).toBe(true);
		expect(fixture.terminalConnectionCount()).toBe(connectionsBeforeScopeChange);
		expect(new URL(page.url()).searchParams.get("task")).toBe(focusedTask.id);
		const expandNavigation = page.getByRole("button", { name: "展开上方导航与工具", exact: true });
		if (await expandNavigation.isVisible()) await expandNavigation.click();
		await projectSwitcher.click();
		await page.getByTestId("project-switcher-board-scope-all-projects-pseudo-row").click();
		await page.goto(`/${sourceProjectId}`);
		await expect(projectSwitcher).toContainText("All projects");
		await expect(projectButton).toHaveCount(0);
		expect(fixture.errors).toEqual([]);
	});
}

for (const action of ["创建任务", "创建并启动"] as const) {
	test(`${action}：慢保存确认后关闭真实 App 浮窗，不重新打开空白窗口`, async ({ page }) => {
		const fixture = await openRealApp(page);
		let releaseCreationConfirmation = () => {};
		const creationConfirmationAllowed = new Promise<void>((resolve) => {
			releaseCreationConfirmation = resolve;
		});
		let pendingCreationCount = 0;
		await page.route("**/api/trpc/taskEditorCreation.submit*", async (route) => {
			pendingCreationCount += 1;
			await creationConfirmationAllowed;
			await route.fallback();
		});
		await page.getByRole("button", { name: "新任务", exact: true }).first().click();
		const dialog = page
			.getByRole("dialog")
			.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
		const prompt = "创建成功后应关闭，不能留下空白创建窗口";
		await dialog.getByRole("textbox", { name: "任务正文", exact: true }).fill(prompt);
		await expect(dialog.getByRole("switch", { name: "连续创建", exact: true })).not.toBeChecked();
		await dialog.getByRole("button", { name: action, exact: true }).click();
		await expect.poll(() => pendingCreationCount).toBe(1);
		// 保存时窗口自动收起，正文节点仍须保留输入。
		await expect(dialog.locator('textarea[aria-label="任务正文"]')).toHaveValue(prompt);
		releaseCreationConfirmation();
		await expect(dialog).toHaveCount(0);
		expect(fixture.requests.filter((request) => request.procedure === "taskEditorCreation.submit")).toHaveLength(1);
		await page.getByRole("button", { name: "新任务", exact: true }).first().click();
		await expect(dialog).toHaveCount(1);
		await expect(dialog.getByRole("textbox", { name: "任务正文", exact: true })).toHaveValue("");
		await dialog.getByRole("button", { name: "关闭任务编辑器", exact: true }).click();
		await expect(dialog).toHaveCount(0);
		expect(fixture.errors).toEqual([]);
	});
}

test("同项目未提交的创建窗可同时填写，提交新窗保留旧草稿", async ({ page }) => {
	const fixture = await openRealApp(page);
	const create = page.getByRole("button", { name: "新任务", exact: true }).first();
	const dialogs = page
		.getByRole("dialog")
		.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
	const prompt = page.getByRole("textbox", { name: "任务正文", exact: true });
	await create.click();
	await prompt.fill("仍在构思的任务");
	await dialogs.getByRole("button", { name: "关闭任务编辑器", exact: true }).focus();
	await page.keyboard.press("c");
	await expect(dialogs).toHaveCount(1);
	await create.click();
	await expect(dialogs).toHaveCount(2);
	await expect(prompt.nth(0)).toHaveValue("仍在构思的任务");
	await expect(prompt.nth(1)).toHaveValue("");
	await prompt.nth(1).fill("先保存这张");
	await dialogs.nth(1).getByRole("button", { name: "创建任务", exact: true }).click();
	await expect(dialogs).toHaveCount(1);
	await expect(prompt).toHaveValue("仍在构思的任务");
	await dialogs.getByRole("button", { name: "收起任务编辑器", exact: true }).click();
	await expect(dialogs.getByRole("button", { name: "展开任务编辑器", exact: true })).toBeFocused();
	await page.keyboard.press("c");
	await expect(dialogs).toHaveCount(2);
	await expect(prompt).toHaveValue("");
	expect(fixture.errors).toEqual([]);
});

for (const firstFinishesFirst of [false, true]) {
	test(`提交期间可另建同项目任务，${firstFinishesFirst ? "原窗先完成" : "新窗先完成"}互不干扰`, async ({ page }) => {
		const fixture = await openRealApp(page);
		const create = page.getByRole("button", { name: "新任务", exact: true }).first();
		const dialogs = page
			.getByRole("dialog")
			.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
		const prompt = page.getByRole("textbox", { name: "任务正文", exact: true });
		const submit = page.getByRole("button", { name: "创建任务", exact: true });
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let submissions = 0;
		await page.route("**/api/trpc/taskEditorCreation.submit*", async (route) => {
			const gate = gates[submissions++];
			if (gate) await gate.promise;
			await route.fallback();
		});
		const pending = () =>
			page.evaluate(() =>
				Object.keys(localStorage)
					.filter((key) => key.startsWith("task-editor-pending-creation-submission:"))
					.map((key) => JSON.parse(localStorage.getItem(key) ?? "{}").request),
			);
		try {
			await create.click();
			await prompt.fill("相同的任务正文");
			await submit.click();
			await expect.poll(() => submissions).toBe(1);
			if (firstFinishesFirst) await page.keyboard.press("c");
			else await create.click();
			await expect(dialogs).toHaveCount(2);
			await expect(prompt).toHaveValue("");
			await prompt.fill("相同的任务正文");
			await submit.click();
			await expect.poll(() => submissions).toBe(2);
			const requests = await pending();
			expect(requests).toHaveLength(2);
			expect(new Set(requests.map((request) => request.submissionId)).size).toBe(2);
			expect(new Set(requests.map((request) => request.newTaskCard.id)).size).toBe(2);
			await create.click();
			await expect(dialogs).toHaveCount(3);
			await prompt.fill("第三张独立草稿");
			gates[firstFinishesFirst ? 0 : 1]?.resolve();
			await expect(dialogs).toHaveCount(2);
			expect(await pending()).toHaveLength(1);
			await expect(prompt).toBeFocused();
			gates[firstFinishesFirst ? 1 : 0]?.resolve();
			await expect(dialogs).toHaveCount(1);
			await expect(prompt).toHaveValue("第三张独立草稿");
			await expect(prompt).toBeFocused();
			expect(await pending()).toHaveLength(0);
			expect(submissions).toBe(2);
			expect(fixture.errors).toEqual([]);
		} finally {
			for (const gate of gates) gate.resolve();
		}
	});
}

test("旧窗的迟到项目建议只在返回旧窗后显示", async ({ page }) => {
	await openRealApp(page, false, true);
	const gate = Promise.withResolvers<void>();
	let analyzing = false;
	await page.route("**/api/trpc/support.analyzeTaskProjectAssignment*", async (route) => {
		analyzing = true;
		await gate.promise;
		await route.fallback();
	});
	const create = page.getByRole("button", { name: "新任务", exact: true }).first();
	const prompt = page.getByRole("textbox", { name: "任务正文", exact: true });
	try {
		await create.click();
		await prompt.fill("待分析的第一张任务");
		await page.getByRole("button", { name: "创建任务", exact: true }).click();
		await expect.poll(() => analyzing).toBe(true);
		await create.click();
		await prompt.fill("第二张任务");
		gate.resolve();
		await expect(page.getByText("等待确认项目归属…").first()).toBeVisible();
		await expect(prompt).toBeFocused();
		await expect(page.getByRole("button", { name: "保留原项目" })).toHaveCount(0);
		await prompt.fill("");
		await page.getByRole("button", { name: "关闭任务编辑器", exact: true }).last().click();
		await expect(page.getByRole("button", { name: "关闭任务编辑器", exact: true })).toHaveCount(1);
		await expect(page.getByRole("button", { name: "保留原项目" })).toHaveCount(0);
		await page.getByRole("button", { name: "展开任务编辑器" }).press("Enter");
		await expect(page.getByRole("dialog", { name: "项目归属建议" })).toContainText("待分析的第一张任务");
		await page.getByRole("button", { name: "保留原项目" }).click();
		await expect(page.getByRole("button", { name: "关闭任务编辑器", exact: true })).toHaveCount(0);
	} finally {
		gate.resolve();
	}
});
test("旧窗保存失败不抢新草稿焦点，重试沿用原提交", async ({ page }) => {
	const fixture = await openRealApp(page);
	const create = page.getByRole("button", { name: "新任务", exact: true }).first();
	const dialogs = page
		.getByRole("dialog")
		.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
	const prompt = page.getByRole("textbox", { name: "任务正文", exact: true });
	const submit = page.getByRole("button", { name: "创建任务", exact: true });
	const gate = Promise.withResolvers<void>();
	const attempts: string[] = [];
	await page.route("**/api/trpc/taskEditorCreation.submit*", async (route) => {
		const payload = route.request().postDataJSON();
		attempts.push((payload[0] ?? payload).submissionId);
		if (attempts.length <= 3) {
			await gate.promise;
			await route.abort();
		} else await route.fallback();
	});
	try {
		await create.click();
		await prompt.fill("原窗");
		await submit.click();
		await expect.poll(() => attempts.length).toBe(1);
		await create.click();
		await prompt.fill("正在写的新任务");
		gate.resolve();
		const first = dialogs.first();
		await expect(first.getByRole("button", { name: "创建任务", exact: true })).toBeEnabled();
		await expect(dialogs.last().getByRole("textbox", { name: "任务正文", exact: true })).toBeFocused();
		await first.getByRole("button", { name: "创建任务", exact: true }).press("Enter");
		await expect(dialogs).toHaveCount(1);
		await expect(prompt).toHaveValue("正在写的新任务");
		expect(attempts).toHaveLength(4);
		expect(new Set(attempts).size).toBe(1);
		expect(fixture.errors).toEqual([]);
	} finally {
		gate.resolve();
	}
});

test("刷新后逐窗核验未确认提交，重投各自原请求", async ({ page }) => {
	const fixture = await openRealApp(page);
	const create = page.getByRole("button", { name: "新任务", exact: true }).first();
	const original: string[] = [];
	const gate = Promise.withResolvers<void>();
	await page.route(
		"**/api/trpc/taskEditorCreation.submit*",
		async (route) => {
			const payload = route.request().postDataJSON();
			original.push((payload[0] ?? payload).submissionId);
			await gate.promise;
			await route.abort();
		},
		{ times: 2 },
	);
	try {
		for (const prompt of ["待核验甲", "待核验乙"]) {
			await create.click();
			await page.getByRole("textbox", { name: "任务正文", exact: true }).fill(prompt);
			await page.getByRole("button", { name: "创建任务", exact: true }).click();
			await expect.poll(() => original.length).toBe(prompt === "待核验甲" ? 1 : 2);
		}
		await page.reload();
		await create.click();
		const retries = () => fixture.requests.filter((entry) => entry.procedure === "taskEditorCreation.submit");
		await expect.poll(() => retries().length).toBe(2);
		expect(
			retries()
				.map((entry) => (entry.input as { submissionId: string }).submissionId)
				.sort(),
		).toEqual(original.sort());
		await expect(page.getByRole("button", { name: "关闭任务编辑器", exact: true })).toHaveCount(0);
		expect(
			await page.evaluate(() =>
				Object.keys(localStorage).filter((key) => key.startsWith("task-editor-pending-creation-submission:")),
			),
		).toHaveLength(0);
		expect(fixture.errors).toEqual([]);
	} finally {
		gate.resolve();
	}
});

test("连续创建保留空白浮窗，关闭开关后再次创建正常关闭", async ({ page }) => {
	const fixture = await openRealApp(page);
	await page.getByRole("button", { name: "新任务", exact: true }).first().click();
	const dialog = page
		.getByRole("dialog")
		.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
	const prompt = dialog.getByRole("textbox", { name: "任务正文", exact: true });
	const createMore = dialog.getByRole("switch", { name: "连续创建", exact: true });
	await prompt.fill("连续创建的第一张任务");
	await createMore.check();
	await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
	await expect(prompt).toHaveValue("");
	await expect(createMore).toBeChecked();
	await prompt.fill("关闭连续创建后的第二张任务");
	await createMore.uncheck();
	await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	const submissions = fixture.requests.filter((request) => request.procedure === "taskEditorCreation.submit");
	expect(submissions).toHaveLength(2);
	expect(fixture.errors).toEqual([]);
});

for (const kind of ["create", "edit"] as const) {
	for (const backgroundBecomesUnavailable of [false, true]) {
		test(`${kind}：真实 App 跨项目导航${backgroundBecomesUnavailable ? "且后台项目不可用时" : "时"}保留正文、名称、固定项目与默认 Agent`, async ({
			page,
		}) => {
			const fixture = await openRealApp(page);
			if (kind === "create") await page.getByRole("button", { name: "新任务", exact: true }).first().click();
			else await page.locator('[data-cross-project-task-switcher-task-id="editor-navigation-task"]').first().click();
			const dialog = page
				.getByRole("dialog")
				.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
			await expect(dialog).toBeVisible();
			if (kind === "create") {
				await dialog.getByRole("button", { name: /^模型与参数：/ }).click();
				await dialog.getByRole("button", { name: "来源模型", exact: true }).click();
			}
			await dialog.getByRole("textbox", { name: "任务名称（可选）", exact: true }).fill("切换后保留的名称");
			await dialog.locator("textarea").first().fill("切换后台项目时不能丢失的正文");
			await dialog.getByRole("textbox", { name: "任务名称（可选）", exact: true }).focus();
			await page.getByRole("button", { name: "收起任务编辑器", exact: true }).click();
			await page
				.getByRole("button", { name: /背景导航项目/ })
				.first()
				.click();
			await expect(page).toHaveURL(new RegExp(`/${backgroundProjectId}`));
			if (backgroundBecomesUnavailable) fixture.markBackgroundProjectUnavailable();
			await expect(page.getByRole("button", { name: "展开任务编辑器", exact: true })).toBeVisible();
			await page.getByRole("button", { name: "展开任务编辑器", exact: true }).click();
			await expect(dialog.locator("textarea").first()).toHaveValue("切换后台项目时不能丢失的正文");
			await expect(dialog.getByRole("textbox", { name: "任务名称（可选）", exact: true })).toHaveValue(
				"切换后保留的名称",
			);
			await expect(dialog.locator('[data-testid="task-creation-target-project-field"]')).toContainText(
				"编辑来源项目",
			);
			if (kind === "create") await dialog.getByRole("button", { name: /^Agent：/ }).click();
			await expect(
				dialog.getByRole("button", {
					name: kind === "create" ? "OpenAI Codex (default agent)" : "跟随默认 · Codex",
					exact: true,
				}),
			).toHaveAttribute("aria-pressed", "true");
			if (kind === "create") {
				const collapsedModelSettings = dialog.getByRole("button", { name: /^模型与参数：/ });
				if (await collapsedModelSettings.isVisible()) await collapsedModelSettings.click();
				await expect(dialog.getByRole("button", { name: "来源模型", exact: true })).toHaveAttribute(
					"aria-pressed",
					"true",
				);
			}
			expect(fixture.errors).toEqual([]);
		});
	}
}

for (const width of [1440, 390]) {
	for (const target of ["current-project", "other-project"] as const) {
		for (const entry of width < 768 ? (["search"] as const) : (["list", "expanded-card", "search"] as const)) {
			test(`${width}px：从 ${entry} 编辑 ${target} Backlog 时保持来源 Focus、URL 和终端`, async ({ page }) => {
				await page.setViewportSize({ width, height: 1000 });
				const fixture = await openRealApp(page, true);
				const sourceUrl = page.url();
				await expect.poll(fixture.terminalConnectionCount).toBe(1);
				const initialConnections = fixture.terminalConnectionCount();
				const terminal = await page.locator(".xterm-screen").elementHandle();
				const workspaceId = target === "current-project" ? sourceProjectId : backgroundProjectId;
				const title = target === "current-project" ? task.title : crossProjectBacklogTask.title;
				const row = page
					.locator(
						`[data-cross-project-task-switcher-workspace-id="${workspaceId}"][data-cross-project-task-switcher-task-id="${task.id}"]`,
					)
					.first();
				const openEditor = async () => {
					if (entry === "search") {
						const expandNavigation = page.getByRole("button", { name: "展开上方导航与工具", exact: true });
						if (await expandNavigation.isVisible()) await expandNavigation.click();
						await page.getByTestId("open-task-spotlight-search-button").click();
						await page.getByRole("textbox", { name: "Search tasks", exact: true }).fill(title);
						await page
							.getByRole("dialog", { name: "Search tasks", exact: true })
							.getByText(title, { exact: true })
							.click();
					} else if (entry === "expanded-card") {
						await keepRowExpandedInList(row);
						await row.getByText(title, { exact: true }).first().click();
					} else {
						// 中央活动详情有独立点击行为，打开任务要点精简行的留白。
						await row
							.getByRole("button", { name: `打开任务：${title}`, exact: true })
							.click({ position: { x: 4, y: 4 } });
					}
				};
				const editor = page
					.getByRole("dialog")
					.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
				await openEditor();
				await expect(editor).toBeVisible();
				await expect(page).toHaveURL(sourceUrl);
				if (entry === "search" && target === "other-project")
					await page.screenshot({ path: test.info().outputPath(`focus-backlog-floating-editor-${width}.png`) });
				await editor.getByRole("button", { name: "关闭任务编辑器", exact: true }).click();
				await expect(editor).toBeHidden();
				await expect(page).toHaveURL(sourceUrl);
				await openEditor();
				await expect(editor).toBeVisible();
				await expect(
					editor.getByRole("button", {
						name: target === "current-project" ? "跟随默认 · Codex" : "跟随默认 · Claude",
						exact: true,
					}),
				).toBeVisible();
				await expect(
					editor.getByRole("button", {
						name: target === "current-project" ? "跟随默认 · Codex" : "固定 · Claude",
						exact: true,
					}),
				).toHaveAttribute("aria-pressed", "true");
				await editor.getByRole("button", { name: "固定 · Codex", exact: true }).click();
				await editor.getByRole("textbox", { name: "任务名称（可选）", exact: true }).fill("原地编辑保存的名称");
				await editor.getByRole("button", { name: "保存更改", exact: true }).click();
				await expect(editor).toBeHidden();
				await expect(page).toHaveURL(sourceUrl);
				expect(fixture.requests).toContainEqual(
					expect.objectContaining({
						procedure: "taskCardAction.updateTaskCardFieldValues",
						workspaceId,
						input: expect.objectContaining({
							expectedTaskIncarnationCreatedAtEpochMs: target === "current-project" ? 123 : 456,
							taskCardFieldUpdate: expect.objectContaining({
								taskCardFieldValuePatch: expect.objectContaining({ agentId: "codex" }),
							}),
						}),
					}),
				);
				const update = fixture.requests.find(
					({ procedure }) => procedure === "taskCardAction.updateTaskCardFieldValues",
				);
				expect(JSON.stringify(update?.input)).not.toContain("taskAgentPermissionMode");
				if (entry === "list" && target === "other-project") {
					await openEditor();
					await expect(editor.getByRole("button", { name: "固定 · Codex", exact: true })).toHaveAttribute(
						"aria-pressed",
						"true",
					);
					await expect(editor.getByRole("textbox", { name: "任务正文", exact: true })).toHaveValue(task.prompt);
					await editor.getByRole("button", { name: "保存并启动", exact: true }).click();
					await expect(editor).toBeHidden();
					expect(fixture.requests).toContainEqual(
						expect.objectContaining({
							procedure: "taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress",
							workspaceId,
							input: expect.objectContaining({ taskId: task.id, expectedTaskIncarnationCreatedAtEpochMs: 456 }),
						}),
					);
				}
				expect(await terminal?.evaluate((element) => element.isConnected)).toBe(true);
				expect(fixture.terminalConnectionCount()).toBe(initialConnections);
				expect(fixture.errors).toEqual([]);
				await page.screenshot({ path: test.info().outputPath(`focus-backlog-${width}-${target}-${entry}.png`) });
			});
		}
	}
}

for (const entry of ["list", "expanded-card"] as const) {
	test(`普通看板从 ${entry} 编辑跨项目 Backlog 时原地打开浮窗`, async ({ page }) => {
		const fixture = await openRealApp(page, true);
		await page.getByRole("button", { name: "Back to board", exact: true }).click();
		await expect(page).toHaveURL(new RegExp(`/${sourceProjectId}$`));
		const sourceBoardUrl = page.url();
		const row = page
			.locator(
				`[data-cross-project-task-switcher-workspace-id="${backgroundProjectId}"][data-cross-project-task-switcher-task-id="${task.id}"]`,
			)
			.first();
		if (entry === "expanded-card") {
			await keepRowExpandedInList(row);
			await row.getByText(crossProjectBacklogTask.title, { exact: true }).first().click();
		} else
			await row
				.getByRole("button", { name: `打开任务：${crossProjectBacklogTask.title}`, exact: true })
				.click({ position: { x: 4, y: 4 } });
		const editor = page
			.getByRole("dialog")
			.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
		await expect(editor).toBeVisible();
		await expect(editor.getByRole("textbox", { name: "任务名称（可选）", exact: true })).toHaveValue(
			crossProjectBacklogTask.title,
		);
		await expect(page).toHaveURL(sourceBoardUrl);
		await editor.getByRole("button", { name: "关闭任务编辑器", exact: true }).click();
		await expect(editor).toBeHidden();
		await expect(page).toHaveURL(sourceBoardUrl);
		expect(fixture.errors).toEqual([]);
	});

	for (const navigation of ["back", "current-project-backlog"] as const) {
		test(`从 ${entry} 读取跨项目 Backlog 期间 ${navigation} 后忽略旧响应`, async ({ page }) => {
			const fixture = await openRealApp(page, true);
			const sourceUrl = page.url();
			const crossProjectRow = page
				.locator(
					`[data-cross-project-task-switcher-workspace-id="${backgroundProjectId}"][data-cross-project-task-switcher-task-id="${task.id}"]`,
				)
				.first();
			if (entry === "expanded-card") {
				await keepRowExpandedInList(crossProjectRow);
				await expect(
					crossProjectRow.getByText(crossProjectBacklogTask.title, { exact: true }).first(),
				).toBeVisible();
			}
			let releaseOldRead!: () => void;
			const oldReadBarrier = new Promise<void>((resolve) => {
				releaseOldRead = resolve;
			});
			let acknowledgeReadStarted!: () => void;
			const readStarted = new Promise<void>((resolve) => {
				acknowledgeReadStarted = resolve;
			});
			await page.route("**/api/trpc/**", async (route) => {
				const procedures = decodeURIComponent(new URL(route.request().url()).pathname).split("/api/trpc/")[1];
				if (
					procedures?.split(",").includes("taskCardAction.readTaskCardWithBoardColumn") &&
					route.request().headers()["x-kanban-workspace-id"] === backgroundProjectId
				) {
					acknowledgeReadStarted();
					await oldReadBarrier;
				}
				await route.fallback();
			});
			if (entry === "expanded-card")
				await crossProjectRow.getByText(crossProjectBacklogTask.title, { exact: true }).first().click();
			else
				await crossProjectRow
					.getByRole("button", { name: `打开任务：${crossProjectBacklogTask.title}`, exact: true })
					.click({ position: { x: 4, y: 4 } });
			await readStarted;
			const editor = page
				.getByRole("dialog")
				.filter({ has: page.getByRole("button", { name: "关闭任务编辑器", exact: true }) });
			if (navigation === "back") {
				await page.getByRole("button", { name: "Back to board", exact: true }).click();
				await expect(page).not.toHaveURL(sourceUrl);
			} else {
				await page
					.locator(
						`[data-cross-project-task-switcher-workspace-id="${sourceProjectId}"][data-cross-project-task-switcher-task-id="${task.id}"]`,
					)
					.first()
					.getByRole("button", { name: `打开任务：${task.title}`, exact: true })
					.click({ position: { x: 4, y: 4 } });
				await expect(editor).toBeVisible();
			}
			const oldReadResponse = page.waitForResponse(
				(response) =>
					response.url().includes("taskCardAction.readTaskCardWithBoardColumn") &&
					response.request().headers()["x-kanban-workspace-id"] === backgroundProjectId,
			);
			releaseOldRead();
			await (await oldReadResponse).finished();
			await page.evaluate(
				() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
			);
			if (navigation === "back") await expect(editor).toBeHidden();
			else {
				await expect(editor.getByRole("textbox", { name: "任务名称（可选）", exact: true })).toHaveValue(
					task.title,
				);
				await expect(page).toHaveURL(sourceUrl);
			}
			expect(fixture.errors).toEqual([]);
		});
	}
}

for (const width of [1440, 390]) {
	test(`${width}px 同页驾驶舱保留终端、选中事项和草稿，隐藏侧不处理快捷键或长等待`, async ({ page }) => {
		await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
		await page.addInitScript(() => {
			const request = window.fetch;
			window.fetch = (...args) => {
				if (!String(args[0]).includes("cockpit.waitForChange")) return request(...args);
				const signal = args[1]?.signal;
				const data = document.documentElement.dataset;
				data.waits = String(Number(data.waits ?? 0) + 1);
				return new Promise<Response>((_, reject) =>
					signal?.addEventListener(
						"abort",
						() => {
							data.waits = String(Number(data.waits) - 1);
							reject(new DOMException("cancel", "AbortError"));
						},
						{ once: true },
					),
				);
			};
		});
		const app = await openRealApp(page, true);
		const terminal = await page.locator(".xterm-screen").elementHandle();
		const entry = page.locator('[data-verification-anchor="cockpit-entry"]:visible').first();
		const id = "a".repeat(32);
		const rows = ["封面", "扉页"].map((name, i) => {
			const itemId = String(i).repeat(32);
			return {
				itemId,
				occurrenceId: id,
				revision: id,
				handlingVersion: id,
				workspaceId: sourceProjectId,
				taskId: focusedTask.id,
				section: "pending",
				source: "native",
				headline: `${name}用什么纸？`,
				questionId: id,
				capabilities: ["answer"],
				evidence: [],
				deliveryOutcome: "not_applicable",
				href: `/${sourceProjectId}?view=cockpit&item=${itemId}&occ=${id}&rev=${id}`,
				orderedQuestions: [
					{
						decisionQuestionId: "paper",
						questionMarkdown: "纸张",
						selectionMode: "single",
						allowsFreeformAnswer: true,
						options: [],
					},
				],
				observedAt: 10,
			};
		});
		await expect(page.getByTestId("cockpit-header")).toHaveCount(0);
		expect(app.requests.some((r) => r.procedure === "cockpit.listItems")).toBe(false);
		let freeze = false;
		await page.route("**/api/trpc/**", async (route) => {
			const url = new URL(route.request().url());
			const procedures = url.pathname.split("/api/trpc/")[1]!.split(",");
			if (!procedures.some((name) => ["cockpit.listItems", "cockpit.getItem", "cockpit.saveDraft"].includes(name)))
				return route.fallback();
			if (freeze) return;
			const batch = url.searchParams.has("batch");
			const payload = route.request().postDataJSON();
			const responses = procedures.map((name, index) => {
				const input = batch ? payload[index] : payload;
				const data =
					name === "cockpit.listItems"
						? {
								section: "pending",
								rows,
								counts: { pending: 2 },
								projects: [sourceProjectId],
								sources: [],
								offset: 0,
								nextOffset: null,
								complete: true,
								version: id,
								generation: "one",
							}
						: name === "cockpit.getItem"
							? rows.find((row) => row.itemId === input.itemId)
							: name === "cockpit.saveDraft"
								? true
								: null;
				return { result: { data } };
			});
			await route.fulfill({ json: batch ? responses : responses[0] });
		});
		const title = await page.title();
		await entry.click();
		await expect(page).toHaveTitle(/驾驶舱/);
		await expect(page.getByRole("heading", { name: "封面用什么纸？" })).toBeVisible();
		await page.getByRole("button", { name: "下一件" }).click();
		await expect(page.getByRole("heading", { name: "扉页用什么纸？" })).toBeVisible();
		const draft = page.getByRole("textbox", { name: "第 1 问回答" });
		await draft.fill("试用暖白纸");
		const launcher = page.getByRole("button", { name: "全局 Agent 对话" });
		await launcher.press("ArrowLeft");
		const placement = await launcher.boundingBox();
		const node = await draft.elementHandle();
		const address = page.url();
		await expect(page.locator("html")).toHaveAttribute("data-waits", "1");
		await page.getByRole("heading", { name: "扉页用什么纸？" }).click();
		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
		});
		await page.keyboard.press("c");
		await page.keyboard.press("ControlOrMeta+k");
		await expect(page.locator("[data-task-spotlight-search-dialog]")).toHaveCount(0);
		await expect(page.locator("[data-non-modal-floating-form-window]")).toHaveCount(0);
		await page.getByRole("button", { name: "设备与数据来源" }).click();
		await expect(page.getByRole("heading", { name: "数据来源" })).toBeVisible();
		await page.keyboard.press("Escape");
		await page.goBack();
		await expect(entry).toBeVisible();
		await expect(page.locator("html")).toHaveAttribute("data-waits", "0");
		await expect(page).toHaveTitle(title);
		await expect(page).toHaveURL(new RegExp(`task=${focusedTask.id}`));
		expect(await terminal!.evaluate((el) => el.isConnected && el.getBoundingClientRect().width > 0)).toBe(true);
		await expect(draft).toHaveCount(0);
		freeze = true;
		await page.goForward();
		await expect(page).toHaveURL(address);
		await expect(draft).toHaveValue("试用暖白纸");
		await expect.poll(() => launcher.boundingBox()).toEqual(placement);
		await page.goBack();
		await entry.click();
		await expect(page).toHaveURL(address);
		await expect(draft).toHaveValue("试用暖白纸");
		expect(await node!.evaluate((el) => el.isConnected)).toBe(true);
		await page.keyboard.press("Escape");
		await expect(draft).toBeVisible();
		await page.getByRole("dialog", { name: "驾驶舱", exact: true }).evaluate((el: HTMLDialogElement) => el.close());
		await expect(entry).toBeVisible();
		expect(app.runtimeConnections()).toBe(1);
		expect(app.terminalConnectionCount()).toBe(1);
		expect(app.errors).toEqual([]);
	});
}

test("驾驶舱与填写浮窗互不抢焦点，返回继续填写原节点", async ({ page }) => {
	const fixture = await openRealApp(page);
	await page.getByRole("button", { name: "新任务", exact: true }).first().click();
	const draft = page.getByRole("textbox", { name: "任务正文", exact: true });
	await draft.fill("未提交的打样任务");
	const node = await draft.elementHandle();
	await page.locator('[data-verification-anchor="cockpit-entry"]:visible').first().click();
	await expect(page.getByTestId("cockpit-header")).toBeVisible();
	await node!.evaluate((el) => el.focus());
	expect(await node!.evaluate((el) => document.activeElement === el)).toBe(false);
	await page.keyboard.press("ControlOrMeta+j");
	await page.getByRole("link", { name: "返回看板" }).click();
	await expect(draft).toHaveValue("未提交的打样任务");
	expect(await node!.evaluate((el) => el.isConnected)).toBe(true);
	expect(fixture.runtimeConnections()).toBe(1);
	expect(fixture.errors).toEqual([]);
});

for (const [name, search] of [
	["没有选卡", ""],
	["另一张卡", "?task=editor-navigation-task"],
] as const) {
	test(`从驾驶舱一次后退两条，看板跟到${name}`, async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openRealApp(page, true);
		await page.evaluate(
			([base, target, task]) => {
				history.replaceState(history.state, "", base + target);
				history.pushState(history.state, "", `${base}?task=${task}`);
			},
			[`/${sourceProjectId}`, search, focusedTask.id],
		);
		await page.locator('[data-verification-anchor="cockpit-entry"]:visible').first().click();
		await expect(page.getByTestId("cockpit-header")).toBeVisible();
		// 必须由浏览器派发 popstate。脚本 dispatchEvent 期间不会跑微任务，测不出这个问题。
		await page.evaluate(() => history.go(-2));
		await expect(page.getByTestId("cockpit-header")).toBeHidden();
		if (search) {
			await expect(page.locator(".xterm-screen")).toBeHidden();
		} else {
			await expect(page.getByRole("button", { name: `打开任务：${task.title}`, exact: true })).toBeVisible();
		}
		expect(new URL(page.url()).search).toBe(search);
	});
}
