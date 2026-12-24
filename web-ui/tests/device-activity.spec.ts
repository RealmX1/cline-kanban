import { expect, test } from "@playwright/test";

// 仅挂载总览组件及隔离响应，不连接用户的运行时。
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div>
<script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$=()=>{};
window.$RefreshSig$=()=>type=>type;
window.__vite_plugin_react_preamble_installed__=true;
</script><script type="module">
import React from '/node_modules/.vite/deps/react.js';
import ReactDOMClient from '/node_modules/.vite/deps/react-dom_client.js';
import {PeerStatusOverview} from '/src/components/peer-kanban-instance-management/peer-status-overview.tsx';
import '/src/styles/globals.css';
const peers=['开发机','离线机器','长设备名字自动截断用于核验容器宽度'].map((displayName,i)=>({
 peer:{persistentKanbanInstanceId:'dev'+i,displayName,grantId:'grant'+i,ingressEndpoints:[]},
 activeStateTransport:'disconnected',reachabilityStatus:i===1?'unreachable':'reachable'
}));
ReactDOMClient.createRoot(document.getElementById('root')).render(React.createElement(PeerStatusOverview,{displayedPeers:peers,controller:{},adminData:{hasRefreshedSinceOpen:true},usage:{render:()=> '用量示例'}}));
</script></body></html>`;
for (const width of [375, 860]) {
	test("状态总览切换设备、队列和进度历史 " + width, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.routeWebSocket("**/*", () => {});
		await page.route("**/activity-fixture", (route) => route.fulfill({ contentType: "text/html", body: html }));
		await page.route("**/api/trpc/**", (route) => {
			const now = Date.now();
			const history = decodeURIComponent(route.request().url()).includes("history");
			const data = {
				projectCount: 0,
				sampledAt: now,
				resources: {
					sampledAtEpochMs: now,
					cpuUsagePercent: 25,
					memory: { usedBytes: 2 ** 30, totalBytes: 8 * 2 ** 30 },
					disk: { availableBytes: 32 * 2 ** 30 },
				},
				active: 0,
				queued: 1,
				tests: [
					{
						runId: "example",
						suite: "root",
						stage: "runtime-integration-parallel",
						pool: "heavy-test",
						position: 3,
						since: now - 5000,
					},
				],
				trains: [
					{
						workspaceId: "one",
						runId: history ? "train-old" : "train-1",
						started: now - 6000,
						ended: history ? now : null,
						target: "b".repeat(40),
						status: history ? "failed" : "running",
						nodes: [
							{ node: "checkout", state: "passed", durationMs: 1000 },
							{ node: "web:test", state: "waiting", durationMs: 2000 },
							{ node: "publication", state: "pending", durationMs: null },
						],
						events: [{ node: "checkout", state: "running", at: now - 1000 }],
					},
				],
			};
			return route.fulfill({ json: { result: { data: { status: "available", data } } } });
		});
		await page.goto("/activity-fixture");
		await expect(page.getByText("排队 #3")).toBeVisible();
		await expect(
			page.getByRole("button", { name: "查看本机测试与列车" }).getByText("0", { exact: true }),
		).toHaveCount(4);
		await expect(page.getByText("待执行")).toBeVisible();
		await page.getByText("进度历史", { exact: false }).click();
		await expect(page.locator("time")).toBeVisible();
		await page.getByRole("button", { name: "查看开发机测试与列车" }).click();
		await expect(page.getByText("开发机 · 单任务全量测试")).toBeVisible();
		await page.getByRole("button", { name: "历史列车" }).click();
		await expect(page.getByText("失败", { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "查看离线机器测试与列车" }).click();
		await expect(page.getByLabel("离线机器全量测试与列车")).toContainText("设备离线");
		await expect(page.getByText("排队 #3")).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await expect(page.getByText("用量示例", { exact: false })).toHaveCount(4);
	});
}
