import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import type { Locator, Page } from "../../web-ui/node_modules/playwright-core";
import {
	openTaskFromViewingSystemRow,
	presetViewingSystemPreferencesForThisBrowserTab,
} from "./viewing-system-real-browser-locators";

export async function runTaskSessionConnectionRetryGroupingRealBrowserCheck(input: {
	page: Page;
	webUiOrigin: string;
	workspaceId: string;
	taskId: string;
	evidenceOutputDirectory: string;
	readSession: () => Promise<RuntimeTaskSessionSummary | undefined>;
	activateErrorOutput: () => void;
	stopErrorOutput: () => Promise<void>;
	recordTrustedRecovery: () => Promise<void>;
	observeUntil: (predicate: () => Promise<boolean>, description: string) => Promise<void>;
}) {
	const { page, observeUntil, taskId } = input;
	const checks: string[] = [];
	await observeUntil(async () => (await input.readSession())?.liveness === "live", "普通 Python 错误不进入网络重试");
	await page.goto(`${input.webUiOrigin}/${input.workspaceId}`);
	// 分组与范围平行：首次加载按单项目推出了 Stage，切到 All projects 时连分组一起切到 Action。
	await presetViewingSystemPreferencesForThisBrowserTab(page, {
		scope: "board_scope_all_projects",
		groupingMode: "action_grouping",
	});
	await page.reload();
	// 连接重试由自动恢复接管：重试中的任务归入「等待自动恢复」分区，行上显示自动恢复说明（「网络中断，…」），
	// 而不是旧版 Running 行上的「重连中」。
	const sectionOf = (suffix: string) => page.getByTestId(`cross-project-task-switcher-section-${suffix}`);
	const running = () => sectionOf("running");
	const waitingAutomaticRecovery = () => sectionOf("waiting-automatic-recovery");
	const rowIn = (section: Locator) => section.locator(`[data-cross-project-task-switcher-task-id="${taskId}"]`);
	const recoveryLabelIn = (row: Locator) => row.getByText(/^网络中断，/u).first();
	const expandInStackedPresentation = async (section: Locator) => {
		await section.waitFor();
		const toggle = section.locator('button[aria-expanded="false"]').first();
		if (await toggle.count()) await toggle.click();
	};
	await expandInStackedPresentation(running());
	await rowIn(running()).waitFor();
	expect(await recoveryLabelIn(rowIn(running())).count()).toBe(0);
	checks.push("真实 PTY 的 Python 错误名不触发网络重试，任务留在 Running");
	input.activateErrorOutput();
	await observeUntil(async () => (await input.readSession())?.liveness === "retrying", "真实输出反应进入 retrying");
	await recoveryLabelIn(rowIn(waitingAutomaticRecovery())).waitFor();
	expect(await rowIn(running()).count()).toBe(0);
	expect(await rowIn(sectionOf("remaining")).count()).toBe(0);
	await page.screenshot({ path: join(input.evidenceOutputDirectory, "retrying-all-projects-home.png") });
	checks.push("runtime 广播使重试任务进入首页「等待自动恢复」并显示恢复说明，Running 与 Recent 无副本");
	await openTaskFromViewingSystemRow(rowIn(waitingAutomaticRecovery()));
	await observeUntil(async () => page.url().includes(`?task=${taskId}`), "进入真实 Focus View");
	await expandInStackedPresentation(waitingAutomaticRecovery());
	await recoveryLabelIn(rowIn(waitingAutomaticRecovery())).waitFor();
	await page.screenshot({ path: join(input.evidenceOutputDirectory, "retrying-focus-view.png") });
	checks.push("Focus View 复用同一分组与恢复说明");
	await page.goto(`${input.webUiOrigin}/${input.workspaceId}`);
	await page.setViewportSize({ width: 390, height: 844 });
	await expandInStackedPresentation(waitingAutomaticRecovery());
	const mobileRow = rowIn(waitingAutomaticRecovery());
	await recoveryLabelIn(mobileRow).scrollIntoViewIfNeeded();
	const bounds = await mobileRow.boundingBox();
	const labelBounds = await recoveryLabelIn(mobileRow).boundingBox();
	expect(bounds).not.toBeNull();
	expect(labelBounds).not.toBeNull();
	expect((labelBounds?.x ?? 0) + (labelBounds?.width ?? 0)).toBeLessThanOrEqual(
		(bounds?.x ?? 0) + (bounds?.width ?? 0) + 1,
	);
	await page.screenshot({ path: join(input.evidenceOutputDirectory, "retrying-mobile-home.png") });
	checks.push("手机宽度下恢复说明保留在行内");
	await input.stopErrorOutput();
	await input.recordTrustedRecovery();
	await observeUntil(async () => {
		const summary = await input.readSession();
		return summary?.liveness === "live" && summary.connectionRetry == null;
	}, "可信 hook 清理真实重试状态");
	await expandInStackedPresentation(running());
	await observeUntil(
		async () =>
			(await rowIn(running()).count()) === 1 &&
			(await rowIn(waitingAutomaticRecovery()).count()) === 0 &&
			(await recoveryLabelIn(rowIn(running())).count()) === 0,
		"恢复后回到 Running 行并移除恢复说明",
	);
	checks.push("可信恢复经服务端广播清理重试，任务回到 Running");
	writeFileSync(
		join(input.evidenceOutputDirectory, "connection-retry-browser-results.json"),
		JSON.stringify({ checks }, null, 2),
	);
}
