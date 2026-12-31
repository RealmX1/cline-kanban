import { expect, test } from "@playwright/test";

// 仅挂载系统弹层、总览组件及隔离响应，不连接用户的运行时。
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
import {PeerStatusOverview,useOverviewPeers} from '/src/components/peer-kanban-instance-management/peer-status-overview.tsx';
import {RuntimeSystemLoadAndRuntimeStatus} from '/src/components/runtime-system-load-and-runtime-status.tsx';
import {CrossProjectRecentlyActiveTaskSwitcherHostContextProvider as Host} from '/src/components/detail-panels/cross-project-recently-active-task-switcher-host-context.tsx';
import '/src/styles/globals.css';
const peers=['开发机','离线机器','长设备名字自动截断用于核验容器宽度'].map((displayName,i)=>({
 peer:{persistentKanbanInstanceId:'dev'+i,displayName,grantId:'grant'+i,ingressEndpoints:[]},
 activeStateTransport:'disconnected',reachabilityStatus:i===1?'unreachable':'reachable'
}));
const local = {id:'one',name:'本机项目',crossProjectTaskSwitcherEntries:[]};
const host = {
 projects:[local,{...local,id:'dev0~one',name:'开发项目',owningPeerKanbanInstance:{...peers[0].peer,reachabilityStatus:'reachable'}}],
 onOpenTaskInProject:(...args)=>{document.body.dataset.opened=JSON.stringify(args)}
};
function Fixture(){
 const [grantId,changeGrant]=React.useState('grant0');
 const [adminGrant,refresh]=React.useState('grant0');
 const owner={...host.projects[1].owningPeerKanbanInstance,grantId};
 const adminData={hasRefreshedSinceOpen:true,lastRefreshedAtEpochMs:1,peers:peers.map((p,i)=>i?p:{...p,peer:{...p.peer,grantId:adminGrant}})};
 const controller={setIsOpen:()=>{},topBarStatusSummary:{peers:[owner]}};
 const displayedPeers=useOverviewPeers(adminData,controller);
 return React.createElement(Host,{value:{...host,projects:[local,{...host.projects[1],owningPeerKanbanInstance:owner}]}},
  React.createElement(RuntimeSystemLoadAndRuntimeStatus,{isMobile:window.innerWidth<600}),
  React.createElement('button',{onClick:()=>changeGrant('renewed')},'模拟重新配对'),
  React.createElement('button',{onClick:()=>refresh('newest')},'模拟管理页刷新'),
  React.createElement(PeerStatusOverview,{displayedPeers,controller,adminData,usage:{render:()=> '用量示例'}}));
}
ReactDOMClient.createRoot(document.getElementById('root')).render(React.createElement(Fixture));
</script></body></html>`;
for (const width of [375, 860]) {
	test("状态总览切换设备、队列和进度历史 " + width, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.routeWebSocket("**/*", () => {});
		await page.route("**/activity-fixture", (route) => route.fulfill({ contentType: "text/html", body: html }));
		let replaced = false;
		await page.route("**/api/trpc/**", (route) => {
			const now = Date.now();
			const input = decodeURIComponent(route.request().url());
			if (input.includes("getBackupStatus")) {
				const value = { result: { data: { summary: "已备份", warning: false } } };
				return route.fulfill({ json: input.includes("batch=") ? [value] : value });
			}
			if (replaced && input.includes("dev0") && !input.includes("newest"))
				return route.fulfill({ json: { result: { data: { status: "access_denied", data: null } } } });
			const history = input.includes("history");
			const dev = input.includes("dev0");
			const idle = input.includes("dev2");
			const testRun = {
				runId: "a".repeat(32),
				suite: "root",
				stage: "runtime-integration-parallel",
				pool: "heavy-test",
				position: dev ? null : 3,
				since: now - 5000,
				task: { workspaceId: "one", taskId: "abc", title: "验证任务", createdAt: dev ? 22 : 11 },
			};
			const data = {
				projectCount: idle ? 0 : 1,
				sampledAt: now,
				resources: {
					sampledAtEpochMs: now,
					cpuUsagePercent: dev ? 87 : idle ? 8 : 25,
					memory: { usedBytes: (dev ? 6 : 1) * 2 ** 30, totalBytes: 8 * 2 ** 30 },
					disk: { availableBytes: (dev ? 15 : 32) * 2 ** 30 },
				},
				active: dev ? 1 : 0,
				queued: dev || idle ? 0 : 1,
				incomplete: false,
				trainIncomplete: false,
				more: false,
				trainGate: { active: dev ? 1 : 0, queued: dev || idle ? 0 : 1, unmatchedActive: 0 },
				tests: input.includes("detail") && !idle ? [testRun] : [],
				trains: [
					{
						workspaceId: "one",
						runId: history ? "train-old" : "train-1",
						started: now - 6000,
						ended: history || idle ? now : null,
						target: "b".repeat(40),
						status: history ? "failed" : idle ? "passed" : "running",
						gateState: history || idle ? undefined : dev ? "active" : "queued",
						failures: history ? 1 : 0,
						nodes: [
							{ node: "checkout", state: "passed", durationMs: 1000 },
							{ node: "web:test", state: dev ? "running" : "waiting", durationMs: 2000 },
							{ node: "publication", state: "pending", durationMs: null },
						],
						events: [{ node: "checkout", state: "running", at: now - 1000 }],
					},
				],
			};
			return route.fulfill({ json: { result: { data: { status: "available", data } } } });
		});
		await page.goto("/activity-fixture");
		await expect(page.getByRole("heading", { name: "设备负载与高负载工作" })).toBeVisible();
		const local = page.getByRole("button", { name: "查看本机测试与列车" });
		const dev = page.getByRole("button", { name: "查看开发机测试与列车" });
		const idle = page.getByRole("button", { name: /查看长设备/ });
		await expect(local).toHaveAccessibleDescription(
			/CPU 25%.*高负载并发 0.*运行 \/ 排队 0 \/ 1.*占槽 \/ 在途 0 \/ 1/,
		);
		await expect(dev).toHaveAccessibleDescription(
			/CPU 87%.*6\/8 GB.*15 GB.*高负载并发 2.*运行 \/ 排队 1 \/ 0.*占槽 \/ 在途 1 \/ 1/,
		);
		await expect(idle).toHaveAccessibleDescription(/CPU 8%.*高负载并发 0.*最近通过/);
		await expect(page.getByText("排队 #3")).toHaveCount(0);
		await page.getByRole("button", { name: /全量测试/ }).press("Enter");
		await expect(page.getByText("排队 #3")).toBeVisible();
		await page.getByLabel("本机全量测试与列车").locator("summary").first().click();
		await expect(page.getByText("待执行")).toBeVisible();
		await page.getByText("进度历史", { exact: false }).click();
		await expect(page.locator("time")).toBeVisible();
		await dev.click();
		const details = page.getByLabel("开发机全量测试与列车");
		await expect(details.getByRole("heading", { name: /高负载并发/ })).toContainText("2");
		await expect(details.getByText("占槽中")).toBeVisible();
		await expect(page.getByText("排队 #3")).toHaveCount(0);
		await details.getByRole("button", { name: /全量测试/ }).click();
		await details.getByRole("button", { name: /开发项目 · abc/ }).click();
		await expect(page.locator("body")).toHaveAttribute("data-opened", '["dev0~one","abc",22]');
		await page.getByRole("button", { name: "历史列车" }).click();
		await expect(page.getByText("失败", { exact: true })).toBeVisible();
		replaced = true;
		await page.getByRole("button", { name: "模拟重新配对" }).click();
		await expect(details).toContainText("权限已失效");
		await expect(details).not.toContainText("验证任务");
		await expect(dev).not.toContainText("87%");
		await page.getByRole("button", { name: "模拟管理页刷新" }).click();
		await expect(dev).toContainText("87%");
		await details.getByRole("button", { name: /全量测试/ }).click();
		await expect(details).toContainText("尚未匹配到项目");
		await expect(details.getByRole("button", { name: /验证任务/ })).toHaveCount(0);
		await page.getByRole("button", { name: "查看离线机器测试与列车" }).click();
		await expect(page.getByLabel("离线机器全量测试与列车")).toContainText("设备离线");
		await expect(page.getByText("排队 #3")).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await expect(page.getByText("用量示例", { exact: false })).toHaveCount(4);
		await page.getByRole("button", { name: "查看系统负载与运行状态" }).click();
		const panel = page.getByLabel("本机全量测试与列车");
		await expect(panel.getByText("等待资源", { exact: true })).toBeVisible();
		await panel.getByRole("button", { name: /全量测试/ }).click();
		expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await panel.getByRole("button", { name: /本机项目 · abc/ }).click();
		await expect(page.locator("body")).toHaveAttribute("data-opened", '["one","abc",11]');
		await expect(panel).toHaveCount(0);
	});
}
