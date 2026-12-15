import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const runtimeOrigin = process.env.KANBAN_PACKAGED_RUNTIME_ORIGIN?.trim() || "";
const fixtureRepoPath = process.env.KANBAN_PACKAGED_FIXTURE_REPO_PATH?.trim() || "";
const expectedRuntimePid = Number(process.env.KANBAN_PACKAGED_RUNTIME_EXPECTED_PID || "0");
const expectedRuntimeHome = process.env.KANBAN_PACKAGED_RUNTIME_EXPECTED_HOME?.trim() || "";
const assertionsOutputFile = process.env.KANBAN_PACKAGED_LIVE_ASSERTIONS_FILE?.trim() || "";

const errorBoundaryAnchor = '[data-verification-anchor="app-error-boundary-fallback"]';
const errorBoundaryHeadingText = "Cline hit an unexpected UI error.";

interface LiveSmokeAssertions {
	assetsHealthy: boolean;
	zeroErrorBoundary: boolean;
	zeroPageErrors: boolean;
	initialSnapshotLoaded: boolean;
	liveDeltaUpdated: boolean;
	postReloadLiveDeltaUpdated: boolean;
}

function writeAssertionsSnapshot(assertions: LiveSmokeAssertions): void {
	if (!assertionsOutputFile) return;
	try {
		writeFileSync(assertionsOutputFile, JSON.stringify(assertions), "utf8");
	} catch {
		// ignore diagnostic write error
	}
}

async function callTrpcQuery<TOutput>(
	origin: string,
	procedure: string,
	input?: Record<string, unknown>,
): Promise<TOutput> {
	const querySuffix = input ? `?input=${encodeURIComponent(JSON.stringify(input))}` : "";
	const url = `${origin}/api/trpc/${procedure}${querySuffix}`;
	const response = await fetch(url, {
		method: "GET",
		signal: AbortSignal.timeout(10_000),
	});
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`tRPC query ${procedure} 失败 (${response.status}): ${text.slice(0, 400)}`);
	}
	const parsed = JSON.parse(text) as { result?: { data?: TOutput } };
	if (!parsed.result || !("data" in parsed.result)) {
		throw new Error(`tRPC query ${procedure} 返回结构缺少 result.data: ${text.slice(0, 400)}`);
	}
	return parsed.result.data as TOutput;
}

async function callTrpcMutation<TOutput>(
	origin: string,
	procedure: string,
	input: Record<string, unknown>,
	workspaceId?: string,
): Promise<TOutput> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (workspaceId) {
		headers["x-kanban-workspace-id"] = workspaceId;
	}
	const response = await fetch(`${origin}/api/trpc/${procedure}`, {
		method: "POST",
		headers,
		body: JSON.stringify(input),
		signal: AbortSignal.timeout(10_000),
	});
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`tRPC ${procedure} 失败 (${response.status}): ${text.slice(0, 400)}`);
	}
	const parsed = JSON.parse(text) as { result?: { data?: TOutput } };
	if (!parsed.result || !("data" in parsed.result)) {
		throw new Error(`tRPC ${procedure} 返回结构缺少 result.data: ${text.slice(0, 400)}`);
	}
	return parsed.result.data as TOutput;
}

test.describe("Layer B：隔离真实服务生产包端到端浏览器冒烟", () => {
	test.skip(
		!runtimeOrigin || !fixtureRepoPath || !expectedRuntimePid || !expectedRuntimeHome,
		"仅在生产包真实隔离服务验收模式下运行（须提供完整隔离身份断言环境变量）",
	);

	test("首屏挂载、卡片交互、实时增量推送与刷新后再次实时更新全链路健康", async ({ page }) => {
		const assertions: LiveSmokeAssertions = {
			assetsHealthy: false,
			zeroErrorBoundary: false,
			zeroPageErrors: false,
			initialSnapshotLoaded: false,
			liveDeltaUpdated: false,
			postReloadLiveDeltaUpdated: false,
		};
		writeAssertionsSnapshot(assertions);

		const pageErrors: string[] = [];
		const consoleErrors: string[] = [];
		const failedAssets: string[] = [];
		const failedSameOriginRequests: string[] = [];
		const observedWsFrames: Array<{ socketIndex: number; type: string; raw: string }> = [];
		let wsConnectionCount = 0;

		page.on("pageerror", (error) => {
			pageErrors.push(error instanceof Error ? error.message : String(error));
		});
		page.on("console", (message) => {
			if (message.type() !== "error") return;
			consoleErrors.push(message.text());
		});
		page.on("requestfailed", (request) => {
			const url = request.url();
			// 离线或无网环境下仅校验同源隔离服务请求，不因外网遥测（如 Sentry）失败误杀。
			if (!url.startsWith(runtimeOrigin)) return;
			const failure = request.failure()?.errorText ?? "unknown";
			if (failure.includes("ERR_ABORTED")) return;
			failedSameOriginRequests.push(`${request.method()} ${url} (${failure})`);
		});
		page.on("response", (response) => {
			const url = response.url();
			if (
				url.startsWith(runtimeOrigin) &&
				(url.includes("/assets/") || url === `${runtimeOrigin}/` || url.endsWith("/index.html")) &&
				response.status() >= 400
			) {
				failedAssets.push(`${response.status()} ${url}`);
			}
		});
		page.on("websocket", (ws) => {
			if (!ws.url().includes("/api/runtime/ws")) return;
			const socketIndex = ++wsConnectionCount;
			ws.on("framereceived", (frame) => {
				if (typeof frame.payload !== "string") return;
				try {
					const parsed = JSON.parse(frame.payload) as { type?: unknown };
					if (typeof parsed.type === "string") {
						observedWsFrames.push({ socketIndex, type: parsed.type, raw: frame.payload });
					}
				} catch {
					// ignore non-json frames
				}
			});
		});

		async function assertNoErrorBoundaryOrCrash() {
			const assetsOk = failedAssets.length === 0 && failedSameOriginRequests.length === 0;
			const zeroErrors = pageErrors.length === 0 && consoleErrors.length === 0;
			const boundaryAnchorCount = await page.locator(errorBoundaryAnchor).count();
			const boundaryTextCount = await page.getByText(errorBoundaryHeadingText, { exact: false }).count();
			const minifiedErrorCount = await page.getByText("Minified React error", { exact: false }).count();
			const zeroBoundary = boundaryAnchorCount === 0 && boundaryTextCount === 0 && minifiedErrorCount === 0;

			assertions.assetsHealthy = assetsOk;
			assertions.zeroPageErrors = zeroErrors;
			assertions.zeroErrorBoundary = zeroBoundary;
			writeAssertionsSnapshot(assertions);

			expect(failedAssets, "首页与生产静态资产必须全部 2xx/304").toEqual([]);
			expect(failedSameOriginRequests, "同源隔离服务不得出现失败网络请求").toEqual([]);
			expect(pageErrors, "不得出现未捕获 pageerror").toEqual([]);
			expect(consoleErrors, "真实隔离服务下不得出现控制台错误").toEqual([]);
			expect(boundaryAnchorCount, "不得触发 AppErrorBoundary 锚点").toBe(0);
			expect(boundaryTextCount, "不得渲染 AppErrorBoundary 错误界面").toBe(0);
			expect(minifiedErrorCount, "页面不得出现压缩 React 错误码").toBe(0);
		}

		// 0. 发起任何写操作前，先核验目标回环实例确为本次拉起的隔离进程与隔离目录（防误写在线实例）。
		const diagnostics = await callTrpcQuery<{
			runtimeProcessId: number;
			runtimeIdentity: { runtimeHomeDirectoryPath: string; runtimePort: number };
		}>(runtimeOrigin, "runtime.getAgentSessionPtyHostDiagnostics");
		expect(diagnostics.runtimeProcessId, "目标隔离实例 PID 不匹配，拒绝写入").toBe(expectedRuntimePid);
		expect(diagnostics.runtimeIdentity.runtimeHomeDirectoryPath, "目标隔离实例运行目录不匹配，拒绝写入").toBe(
			expectedRuntimeHome,
		);
		expect(diagnostics.runtimeIdentity.runtimePort, "目标隔离实例端口不匹配，拒绝写入").toBe(
			Number(new URL(runtimeOrigin).port),
		);

		// 1. 仅在隔离实例按规范经 previewAdd + add 注册临时空仓库并创建首张测试卡（纯数据操作，绝不启动 Agent/PTY/Worktree）。
		const preview = await callTrpcQuery<{ path: string; previewFingerprint: string }>(
			runtimeOrigin,
			"projects.previewAdd",
			{ path: fixtureRepoPath },
		);
		expect(preview.previewFingerprint, "projects.previewAdd 必须返回路径预览指纹").toBeTruthy();

		const added = await callTrpcMutation<{
			ok: boolean;
			project: { id: string; name: string; path: string } | null;
			error?: string;
		}>(runtimeOrigin, "projects.add", {
			path: preview.path,
			previewFingerprint: preview.previewFingerprint,
			authorization: {
				userQuote: "isolated packaged browser acceptance fixture registration",
				sourceReference: "packaged-browser-acceptance:isolated-fixture",
			},
		});
		expect(added.ok, `注册隔离测试项目失败: ${added.error ?? "unknown"}`).toBe(true);
		const projectId = added.project?.id;
		expect(projectId, "注册隔离项目必须返回有效 projectId").toBeTruthy();

		const initialTaskTitle = "Packaged smoke initial card";
		const liveDeltaTaskTitle = "Packaged smoke live delta card";
		const postReloadTaskTitle = "Packaged smoke post-reload live card";

		const firstCardResult = await callTrpcMutation<{ taskId?: string }>(
			runtimeOrigin,
			"workspace.addBacklogTask",
			{
				title: initialTaskTitle,
				prompt: "Packaged browser acceptance initial card prompt",
			},
			projectId,
		);
		const firstTaskId = firstCardResult.taskId;
		expect(firstTaskId, "首张隔离测试卡必须返回 taskId").toBeTruthy();

		await page.addInitScript(() => {
			localStorage.setItem("kanban.onboarding.dialog.shown", "true");
			localStorage.setItem("kanban.selected-board-or-single-project-scope.v1", "single_project_scope");
		});

		// 2. 首屏打开隔离实例的真实生产页面，校验静态产物加载、WS 首帧快照、卡片渲染与点击交互。
		await page.goto(`${runtimeOrigin}/${projectId}`, { waitUntil: "domcontentloaded" });
		await assertNoErrorBoundaryOrCrash();
		const initialCardLocator = page.getByText(initialTaskTitle, { exact: true }).first();
		await expect(initialCardLocator).toBeVisible({ timeout: 12_000 });
		await expect(page.getByText("正在加载任务", { exact: true })).toHaveCount(0);
		await expect
			.poll(() => observedWsFrames.some((f) => f.socketIndex === 1 && f.type === "state_snapshot_v2"))
			.toBe(true);

		// 验证卡片真实可交互：聚焦任务行打开按钮并按 Enter 打开 Backlog 编辑浮窗，核对正文后按 Esc 关闭回看板。
		const openTaskButton = page
			.locator(
				`[data-cross-project-task-switcher-task-id="${firstTaskId}"] [data-cross-project-task-switcher-compact-row-open-task]`,
			)
			.first();
		await openTaskButton.focus();
		await page.keyboard.press("Enter");
		const promptEditor = page.getByLabel("任务正文");
		await expect(promptEditor).toBeVisible({ timeout: 8_000 });
		await expect(promptEditor).toHaveValue("Packaged browser acceptance initial card prompt");
		await page.getByRole("button", { name: /^关闭/u }).first().click();
		await expect(promptEditor).toHaveCount(0);
		await assertNoErrorBoundaryOrCrash();
		assertions.initialSnapshotLoaded = true;
		writeAssertionsSnapshot(assertions);

		const socketBeforeLiveMutation = wsConnectionCount;
		const frameCursorBeforeLiveMutation = observedWsFrames.length;

		// 3. 刷新前实时更新：通过真实服务端写入第 2 张卡，断言浏览器不刷新即经真实 state_delta_v2 收到并渲染。
		await callTrpcMutation(
			runtimeOrigin,
			"workspace.addBacklogTask",
			{
				title: liveDeltaTaskTitle,
				prompt: "Packaged browser acceptance live delta prompt",
			},
			projectId,
		);
		await expect(page.getByText(liveDeltaTaskTitle, { exact: true }).first()).toBeVisible({ timeout: 10_000 });
		await expect
			.poll(() =>
				observedWsFrames
					.slice(frameCursorBeforeLiveMutation)
					.some(
						(f) =>
							f.socketIndex === socketBeforeLiveMutation &&
							f.type === "state_delta_v2" &&
							f.raw.includes(liveDeltaTaskTitle),
					),
			)
			.toBe(true);
		await assertNoErrorBoundaryOrCrash();
		assertions.liveDeltaUpdated = true;
		writeAssertionsSnapshot(assertions);

		// 4. 刷新后恢复与再次实时更新：执行 page.reload()，确认新 WS 重连首帧恢复后再次经真实 state_delta_v2 收到新变更。
		const socketBeforeReload = wsConnectionCount;
		await page.reload({ waitUntil: "domcontentloaded" });
		await assertNoErrorBoundaryOrCrash();
		await expect(initialCardLocator).toBeVisible({ timeout: 12_000 });
		await expect(page.getByText(liveDeltaTaskTitle, { exact: true }).first()).toBeVisible({ timeout: 12_000 });
		await expect
			.poll(() => observedWsFrames.some((f) => f.socketIndex > socketBeforeReload && f.type === "state_snapshot_v2"))
			.toBe(true);
		const socketAfterReload = wsConnectionCount;
		const frameCursorAfterReload = observedWsFrames.length;

		await callTrpcMutation(
			runtimeOrigin,
			"workspace.addBacklogTask",
			{
				title: postReloadTaskTitle,
				prompt: "Packaged browser acceptance post-reload delta prompt",
			},
			projectId,
		);
		await expect(page.getByText(postReloadTaskTitle, { exact: true }).first()).toBeVisible({ timeout: 10_000 });
		await expect
			.poll(() =>
				observedWsFrames
					.slice(frameCursorAfterReload)
					.some(
						(f) =>
							f.socketIndex === socketAfterReload &&
							f.type === "state_delta_v2" &&
							f.raw.includes(postReloadTaskTitle),
					),
			)
			.toBe(true);
		await assertNoErrorBoundaryOrCrash();
		assertions.postReloadLiveDeltaUpdated = true;
		writeAssertionsSnapshot(assertions);
	});
});
