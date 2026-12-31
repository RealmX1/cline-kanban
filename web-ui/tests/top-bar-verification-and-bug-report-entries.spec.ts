import { expect, type Page, test } from "@playwright/test";
import { createPostDeployVerificationTaskReadModelTestFixture } from "../src/components/post-deploy-verification/post-deploy-verification-task-read-model-test-fixtures";

// 挂载真实顶栏、报告入口和验证 controller / hook；部署响应隔离，绝不修改用户任务。
const fixtureHtml = `<!doctype html><html><body><div id="root"></div><script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => (type) => type;
window.__vite_plugin_react_preamble_installed__ = true;
</script><script type="module">
import React from '/node_modules/.vite/deps/react.js';
import ReactDOMClient from '/node_modules/.vite/deps/react-dom_client.js';
import { LocalDeploymentStatus } from '/src/components/local-deployment-status.tsx';
import { TopBar } from '/src/components/top-bar.tsx';
import { BugReportTriggerButton } from '/src/components/bug-report/bug-report-trigger-button.tsx';
import { PostDeployVerificationController } from '/src/components/post-deploy-verification/post-deploy-verification-controller.tsx';
import { usePostDeployVerification } from '/src/hooks/use-post-deploy-verification.ts';
import { Button } from '/src/components/ui/button.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { createInitialBoardData } from '/src/data/board-data.ts';
import '/src/styles/globals.css';
const h = React.createElement;
function Fixture() {
 const [denied,setDenied]=React.useState(false);
 React.useEffect(()=>{const revoke=()=>setDenied(true);window.addEventListener("fixture-revoke",revoke);return ()=>window.removeEventListener("fixture-revoke",revoke)},[]);
 const verification = usePostDeployVerification('isolated-browser-fixture');
 return h(TooltipProvider, null,
  h(TopBar, { openTargetOptions: [], selectedOpenTargetId:'vscode', onSelectOpenTarget() {}, onOpenWorkspace() {}, canOpenWorkspace:false, isOpeningWorkspace:false,
   localDeploymentStatus:h(LocalDeploymentStatus, {projects:[{id:'dev~workspace',owningPeerKanbanInstance:{grantId:'fixture',reachabilityStatus:denied?'access_denied':'reachable'}},{id:'another',gitRemoteOriginUrl:'https://github.com/RealmX1/cline-kanban.git'},{id:'fixture', gitRemoteOriginUrl:'https://github.com/RealmX1/cline-kanban.git'}]}),
   shortcuts:[{label:"Run",command:"npm run dogfood",description:"构建并启动打包版"}], onRunShortcut(){}, workspaceHint:'example-workspace', runtimeHint:'test-runtime', onOpenSettings() {}, onToggleTaskLookupWorkbench() {},
   onToggleSidebar() {}, onBack() {}, workspacePath:'/fixture/cline-kanban', onOpenTaskSpotlightSearch() {}, onToggleTerminal() {},
   onToggleTaskChangesSidebar() {}, onToggleFindings() {}, onToggleBetweenBoardScopeAllProjectsAndSingleProjectScope() {},
   postDeployVerificationPendingCount:verification.pendingVerificationTaskCount, onOpenPostDeployVerification:()=>verification.setCollapsed(false),
   bugReportTriggerButton:h(BugReportTriggerButton, { projects:[], currentProjectId:null, activeView:'task:fixture' }),
   notificationCenter:h(Button, { 'aria-label':'Notifications', className:'min-w-[44px] min-h-[44px]', icon:h('span', null, 'N') }) }),
  h('div', { style:{position:'fixed',right:16,bottom:16,width:280} }, h('textarea', { 'aria-label':'Prompts' }), h('textarea', { 'aria-label':'Comments' }), h('button', { type:'button' }, 'Save')),
  h(PostDeployVerificationController, { verification, board:createInitialBoardData(), completePostDeployVerificationMoveToDone:async()=>({ok:true}), onSelectTask() {}, onNavigateToBoard() {} }));
}
ReactDOMClient.createRoot(document.getElementById('root')).render(h(Fixture));
</script></body></html>`;

async function mountIsolatedFixture(page: Page, historyOnly = false) {
	await page.addInitScript(() => localStorage.setItem("kanban.post-deploy-verification-collapsed", "true"));
	await page.routeWebSocket("**/*", () => {});
	const deploymentGroup = {
		deploymentId: "b16356bd-ec40-4ffb-b438-efdd36e15eac",
		workspaceId: "isolated-browser-fixture",
		deployedSourceCommit: "abcdef1",
		previousDeployedSourceCommit: null,
		deployedAtIso: "2026-10-01T00:00:00.000Z",
		foldedAtIso: historyOnly ? "2026-10-01T01:00:00.000Z" : null,
		tasks: Array.from({ length: 12 }, (_, index) =>
			createPostDeployVerificationTaskReadModelTestFixture({
				taskId: `fixture-${index}`,
				columnIdAtMatch: "validation",
				inclusionReason: "validation_column",
			}),
		),
	};
	const { tasks: _tasks, ...groupMetadata } = deploymentGroup;
	const overview = {
		activeDeploymentId: historyOnly ? null : deploymentGroup.deploymentId,
		pendingVerificationTaskCount: historyOnly ? 0 : 12,
		deploymentGroups: [
			{
				...groupMetadata,
				contentVersion: "fixture-version",
				pendingVerificationTaskCount: 12,
				closedTaskCount: 0,
				taskCountRequiringVerification: 12,
				carriedForwardTaskCount: 0,
			},
		],
	};
	await page.route("**/api/trpc/**", (route) => {
		const procedures = new URL(route.request().url()).pathname.split("/").at(-1)!.split(",");
		return route.fulfill({
			json: procedures.map((procedure) => ({
				result: {
					data: procedure.endsWith("getLocalDeploymentStatus")
						? {
								packageVersion: "0.1.68",
								platformKey: "darwin-arm64-node22",
								deployment:
									route.request().headers()["x-kanban-workspace-id"] === "another"
										? null
										: { commit: "a".repeat(40), deployedAtIso: "2026-10-01T00:00:00.000Z" },
								green: { commit: "b".repeat(40), verifiedAtIso: "2026-10-03T00:00:00.000Z" },
								originMain: { commit: "c".repeat(40), observedAtIso: "2026-10-03T00:01:00.000Z", stale: false },
								commitTimes: {
									["a".repeat(40)]: "2026-09-30T00:00:00Z",
									["b".repeat(40)]: "2026-10-02T00:00:00Z",
									["c".repeat(40)]: "2026-10-02T00:00:00Z",
								},
								comparisons: [
									["deploymentGreen", "a", "b", 12],
									["greenOrigin", "b", "c", 5],
									["deploymentOrigin", "a", "c", 17],
								].map(([pair, l, r, behind]) => ({
									pair,
									left: String(l).repeat(40),
									right: String(r).repeat(40),
									relation: "behind",
									effective: { ahead: 0, behind },
								})),
								greenDistance: { ahead: 0, behind: 5 },
								distance: { ahead: 0, behind: 12 },
							}
						: procedure.endsWith("getLocalDeploymentComparisonTasks")
							? {
									left: { tasks: [], unconfirmed: 0 },
									right: {
										tasks: [
											{
												device: "开发机",
												title: "合入示例",
												taskId: "abcde",
												instanceId: "dev",
												workspaceId: "workspace",
												count: 4,
											},
										],
										unconfirmed: 1,
									},
								}
							: procedure.endsWith("getPostDeployVerificationWorkspaceOverview")
								? overview
								: {
										status: "changed",
										deploymentId: deploymentGroup.deploymentId,
										contentVersion: "fixture-version",
										deploymentGroup,
									},
				},
			})),
		});
	});
	await page.route("**/isolated-top-bar-fixture", (route) =>
		route.fulfill({ contentType: "text/html", body: fixtureHtml }),
	);
	await page.goto("/isolated-top-bar-fixture");
	await expect(page.getByTestId("open-post-deploy-verification-button")).toBeVisible();
	await expect(page.getByTestId("open-post-deploy-verification-button")).toHaveText(historyOnly ? "" : "12");
}

for (const viewport of [
	{ width: 1440, height: 900 },
	{ width: 375, height: 812 },
]) {
	test(`入口在 ${viewport.width}px 视口不遮挡编辑区，未 hover 时有整体边界`, async ({ page }) => {
		await page.setViewportSize(viewport);
		await mountIsolatedFixture(page);
		const verification = page.getByTestId("open-post-deploy-verification-button");
		await expect(page.getByTestId("open-bug-report-button").locator("svg.lucide-bug.text-status-red")).toBeVisible();
		await expect(verification.locator("svg.lucide-clipboard-check")).toBeVisible();
		await expect(page.getByRole("button", { name: /配置提醒/ })).toHaveCount(0);
		await page.screenshot({ path: test.info().outputPath(`top-bar-distinct-icons-${viewport.width}.png`) });
		const appearance = await verification.evaluate((element) => {
			const style = getComputedStyle(element);
			return {
				gap: style.columnGap,
				borderWidth: style.borderTopWidth,
				background: style.backgroundColor,
				borderColor: style.borderTopColor,
			};
		});
		expect(appearance.gap).toBe("4px");
		expect(appearance.borderWidth).toBe("1px");
		expect(appearance.background).not.toBe("rgba(0, 0, 0, 0)");
		expect(appearance.borderColor).not.toBe("rgba(0, 0, 0, 0)");
		for (const entry of [verification, page.getByTestId("open-bug-report-button")]) {
			const box = await entry.boundingBox();
			if (!box) throw new Error("顶部入口没有布局区域");
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
			if (viewport.width === 375) {
				expect(box.width).toBeGreaterThanOrEqual(44);
				expect(box.height).toBeGreaterThanOrEqual(44);
			}
			await entry.focus();
			await expect(entry).toBeFocused();
		}
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth),
		).toBe(false);
		if (viewport.width === 375) {
			const searchBox = await page.getByTestId("open-task-spotlight-search-button").boundingBox();
			const navigationLeftZoneBox = await page.locator("nav.kb-top-bar > div").first().boundingBox();
			if (!searchBox || !navigationLeftZoneBox) throw new Error("搜索入口或顶栏左区没有布局区域");
			expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(
				navigationLeftZoneBox.x + navigationLeftZoneBox.width + 1,
			);
		}
		for (const name of ["Prompts", "Comments"]) {
			await page.getByRole("textbox", { name }).fill("编辑区域可用");
		}
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByLabel("展开 Post-Deploy Verification 面板")).toHaveCount(0);
		await verification.click();
		await expect(page.getByLabel("折叠 Post-Deploy Verification 面板")).toBeVisible();
		await page.getByLabel("折叠 Post-Deploy Verification 面板").click();
		await expect(page.getByLabel("折叠 Post-Deploy Verification 面板")).toHaveCount(0);
		await expect(page.getByLabel("展开 Post-Deploy Verification 面板")).toHaveCount(0);
		await verification.click();
		await expect(page.getByLabel("折叠 Post-Deploy Verification 面板")).toBeVisible();
		await page.getByLabel("折叠 Post-Deploy Verification 面板").click();
		await page.getByTestId("open-bug-report-button").click();
		await expect(page.getByRole("dialog")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
	});
}

test("仅历史记录仍能从顶部唯一入口访问", async ({ page }) => {
	await mountIsolatedFixture(page, true);
	await page.getByTestId("open-post-deploy-verification-button").click();
	await expect(page.getByLabel("折叠 Post-Deploy Verification 面板")).toBeVisible();
});

test("窄桌面顶栏可双向翻页，Tab 自动露出操作，部署信息不随操作滚动", async ({ page }) => {
	await page.setViewportSize({ width: 800, height: 640 });
	await mountIsolatedFixture(page);
	const bar = page.locator(".kb-top-bar");
	await expect(bar).toHaveCSS("height", "40px");
	const status = page.getByRole("button", { name: /绿水位相对 origin\/main 落后 5.*本机相对绿水位 落后 12/ });
	await expect(status).toBeInViewport({ ratio: 1 });
	const right = page.getByRole("button", { name: "向右查看顶栏操作" });
	const left = page.getByRole("button", { name: "向左查看顶栏操作" });
	await expect(left).toBeDisabled();
	await bar.getByRole("button", { name: "Run", exact: true }).hover();
	await expect(page.getByRole("tooltip")).toContainText("npm run dogfood");
	await expect(page.getByRole("tooltip")).toContainText("Ctrl+C");
	if (await left.isEnabled()) await left.click();
	await right.click();
	await expect(left).toBeEnabled();
	const settings = page.getByTestId("open-settings-button");
	await settings.focus();
	await expect(settings).toBeInViewport({ ratio: 1 });
	await left.click();
	await page.getByRole("button", { name: "切换 AI 查卡工作台" }).focus();
	await expect(page.getByRole("button", { name: "切换 AI 查卡工作台" })).toBeInViewport({ ratio: 1 });
	await status.click();
	await expect(page.getByLabel("本机部署详情")).toContainText("darwin-arm64-node22");
	await expect(page.getByLabel("本机部署详情")).not.toContainText("c".repeat(40));
	const copy = page.getByLabel("复制origin/main SHA");
	await copy.focus();
	await expect(page.getByRole("tooltip")).toContainText("c".repeat(40));
	await page.context().grantPermissions(["clipboard-write", "clipboard-read"]);
	await copy.click();
	await expect(copy).toContainText("已复制");
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("c".repeat(40));
	await page.evaluate(() => {
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: async () => {
					throw new Error("denied");
				},
			},
		});
		document.execCommand = () => false;
	});
	await copy.click();
	await expect(copy).toContainText("复制失败");
	const interval = page.getByRole("button", { name: "落后 5 次", exact: true });
	await interval.hover();
	await expect(page.getByText("合入示例", { exact: false })).toBeVisible();
	await interval.click();
	await expect(page.getByText("已固定", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "落后 12 次", exact: true }).hover();
	await expect(interval).toHaveAttribute("aria-pressed", "true");
	await page.evaluate(() => window.dispatchEvent(new Event("fixture-revoke")));
	await expect(page.getByLabel("本机部署详情")).not.toContainText("合入示例");
	await expect(interval).toHaveAttribute("aria-pressed", "false");
	await page.keyboard.press("Escape");
	await page.setViewportSize({ width: 1920, height: 800 });
	await expect(right).toHaveCount(0);
	await expect(settings).toBeInViewport({ ratio: 1 });
	await expect(status.locator("[data-deployment-axis]")).toHaveCount(2);
});

test("项目侧栏拉宽只剩 200px 时导航和操作都能在栏内滚动抵达", async ({ page }) => {
	await page.setViewportSize({ width: 800, height: 640 });
	await mountIsolatedFixture(page);
	const bar = page.locator(".kb-top-bar");
	await page.getByRole("button", { name: /绿水位相对 origin\/main 落后 5.*本机相对绿水位 落后 12/ }).click();
	await bar.evaluate((el) => {
		el.style.width = "200px";
		el.style.marginLeft = "600px";
	});
	const strip = bar.locator("[data-top-bar-scroll]");
	await expect(strip.getByRole("button", { name: "Back to board" })).toBeVisible();
	await expect(page.getByLabel("本机部署详情")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("button", { name: "向右查看顶栏操作" })).toBeInViewport({ ratio: 1 });
	const settings = page.getByTestId("open-settings-button");
	await settings.focus();
	await expect(settings).toBeInViewport({ ratio: 1 });
	const back = bar.getByRole("button", { name: "Back to board" });
	await back.focus();
	await expect(back).toBeInViewport({ ratio: 1 });
	await expect(bar).toHaveCSS("height", "40px");
	expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});
