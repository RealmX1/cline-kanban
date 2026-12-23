import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { RuntimeDailyWorkProgressSummary, RuntimeDailyWorkProgressTokenUsageSummary } from "../src/runtime/types";

function fixture(): RuntimeDailyWorkProgressSummary {
	return {
		revision: 1,
		dateKey: "2026-10-23",
		timeZone: "UTC",
		workDayStartMinuteOfDay: 240,
		workspaceId: null,
		projects: [
			{ workspaceId: "project-a", projectName: "cline-kanban" },
			{ workspaceId: "project-b", projectName: "另一项目" },
		],
		metrics: ["entered_validation", "entered_done", "human_prompt"].map((metric, index) => ({
			metric: metric as RuntimeDailyWorkProgressSummary["metrics"][number]["metric"],
			value: [3, 2, 24][index] ?? 0,
			nextMilestoneValue: [5, 3, 25][index] ?? 1,
			historicalDailyRecord: 4,
			sevenDayAverage: 1.8,
			historyStartDate: "2026-10-01",
		})),
		achievements: [],
		celebrationEligibleAchievementIds: [],
		recentAccomplishments: [
			{
				workspaceId: "project-a",
				taskId: "abc12",
				taskTitle: "完成今日进展与里程碑庆祝组件",
				metric: "entered_done",
				occurredAtEpochMs: Date.now(),
			},
			{
				workspaceId: "project-b",
				taskId: "def34",
				taskTitle: "进入验证阶段的布局优化任务",
				metric: "entered_validation",
				occurredAtEpochMs: Date.now() - 60_000,
			},
		],
		coverage: { status: "complete", warnings: [] },
	};
}
const emptyTokenBreakdown = {
	inputTokens: 0,
	cacheWriteInputTokens: 0,
	cacheReadInputTokens: 0,
	outputTokens: 0,
	reasoningOutputTokens: 0,
	totalTokens: 0,
	requestCount: 0,
	estimatedCostUsd: 0,
	unpricedTokens: 0,
};
function tokenUsageFixture(dateKey: string, generatedAtEpochMs: number): RuntimeDailyWorkProgressTokenUsageSummary {
	const today = {
		...emptyTokenBreakdown,
		inputTokens: 1_200_000,
		cacheWriteInputTokens: 800_000,
		cacheReadInputTokens: 46_000_000,
		outputTokens: 900_000,
		reasoningOutputTokens: 300_000,
		totalTokens: 48_100_000,
		requestCount: 420,
		estimatedCostUsd: 31.42,
	};
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs,
		dateKey,
		timeZone: "UTC",
		workDayStartMinuteOfDay: 240,
		workspaceId: null,
		today,
		todayByProvider: [
			{ ...today, providerId: "anthropic", providerDisplayName: "Anthropic", planLabel: "", estimatedCostUsd: 25.1 },
			{
				...emptyTokenBreakdown,
				providerId: "openai",
				providerDisplayName: "OpenAI",
				planLabel: "pro",
				totalTokens: 3_000_000,
				estimatedCostUsd: 6.32,
			},
		],
		sevenDayAverage: { totalTokens: 39_000_000, estimatedCostUsd: 27 },
		recentMinuteBuckets: [
			{
				...today,
				minuteStartEpochMs: generatedAtEpochMs - 10 * 60_000,
				providerId: "anthropic",
				planLabel: "",
			},
		],
		dailySeries: Array.from({ length: 120 }, (_, index) => {
			const date = new Date(Date.parse(`${dateKey}T12:00:00Z`) - index * 86_400_000).toISOString().slice(0, 10);
			const totalTokens = index % 6 === 5 ? 0 : (index % 9) * 5_000_000 + 1_000_000;
			return {
				dateKey: date,
				totalTokens,
				inputOutputTokens: totalTokens / 20,
				estimatedCostUsd: totalTokens / 1_500_000,
				unpricedTokens: 0,
			};
		}).filter((day) => day.totalTokens > 0),
		coverageStartDateKey: new Date(Date.parse(`${dateKey}T12:00:00Z`) - 119 * 86_400_000).toISOString().slice(0, 10),
		priceSnapshot: {
			asOfDate: "2026-11-28",
			sources: [
				{
					providerId: "anthropic",
					displayName: "Anthropic",
					sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing",
				},
				{
					providerId: "openai",
					displayName: "OpenAI",
					sourceUrl: "https://developers.openai.com/api/docs/pricing",
				},
			],
		},
		unpricedModelIds: [],
		coverage: { status: "complete", warnings: [] },
	};
}
async function openHarness(page: Page) {
	await page.route("**/isolated-daily-work-progress-statistics", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body></body></html>",
		}),
	);
	await page.goto("/isolated-daily-work-progress-statistics");
	await page.addScriptTag({
		type: "module",
		content:
			"import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;",
	});
	await page.addScriptTag({ type: "module", url: "/tests/daily-work-progress-statistics-browser-harness.tsx" });
	await expect(page.getByRole("button", { name: "今日进展，全部项目" })).toBeVisible();
}
async function screenshot(page: Page, name: string) {
	const directory = process.env.KANBAN_WORK_PROGRESS_BROWSER_ARTIFACT_DIRECTORY;
	if (!directory) return;
	await mkdir(directory, { recursive: true });
	await page.screenshot({ path: join(directory, name), fullPage: true });
}
for (const viewport of [
	{ name: "桌面", width: 1280, height: 800 },
	{ name: "手机", width: 375, height: 812 },
]) {
	test(`${viewport.name}：覆盖展开不挤压工作区、庆祝计时、手动保持及焦点连续`, async ({ page }) => {
		await page.setViewportSize(viewport);
		await page.clock.install({ time: new Date("2026-10-23T12:00:00Z") });
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		let summary = fixture();
		const claimed = new Set<string>();
		await page.route("**/api/trpc/**", async (route) => {
			const url = new URL(route.request().url());
			const procedures = url.pathname.split("/api/trpc/")[1]?.split(",") ?? [];
			const inputs = JSON.parse(route.request().postData() ?? url.searchParams.get("input") ?? "{}");
			const responses = procedures.map((procedure, index) => {
				const input = inputs[String(index)] ?? {};
				let data: unknown = {};
				if (procedure === "dailyWorkProgressStatistics.getSummary")
					data = { ...summary, workspaceId: input.workspaceId };
				if (procedure === "dailyWorkProgressStatistics.getTokenUsageSummary")
					data = {
						...tokenUsageFixture(input.dateKey, Date.parse("2026-10-23T12:00:00Z")),
						workspaceId: input.workspaceId,
					};
				if (procedure === "dailyWorkProgressStatistics.setWorkDayStart") {
					summary = { ...summary, workDayStartMinuteOfDay: input.workDayStartMinuteOfDay };
					data = { workDayStartMinuteOfDay: input.workDayStartMinuteOfDay };
				}
				if (procedure === "dailyWorkProgressStatistics.claimCelebrations") {
					const achievements = summary.achievements.filter(
						(achievement) =>
							input.achievementIds.includes(achievement.achievementId) &&
							!claimed.has(achievement.achievementId),
					);
					for (const achievement of achievements) claimed.add(achievement.achievementId);
					data = { achievements };
				}
				return { result: { data } };
			});
			await route.fulfill({
				contentType: "application/json",
				body: JSON.stringify(url.searchParams.has("batch") ? responses : responses[0]),
			});
		});
		await openHarness(page);
		const trigger = page.getByRole("button", { name: "今日进展，全部项目" });
		const region = page.getByRole("region", { name: "今日进展详情" });
		await expect(region).toHaveCount(0);
		const input = page.getByRole("textbox", { name: "正在编辑的任务指令" });
		await input.fill("保留这段正在输入的指令");
		await input.focus();
		const workspaceBeforeExpansion = await page.getByRole("main").boundingBox();
		const inputBeforeExpansion = await input.boundingBox();
		summary = {
			...summary,
			revision: 2,
			metrics: summary.metrics.map((metric) =>
				metric.metric === "entered_done" ? { ...metric, value: 5, nextMilestoneValue: 10 } : metric,
			),
			achievements: [
				{
					achievementId: "daily-done-record",
					metric: "entered_done",
					kind: "personal_daily_record",
					value: 5,
					threshold: null,
					comparisonValue: 4,
				},
			],
			celebrationEligibleAchievementIds: ["daily-done-record"],
		};
		await page.evaluate(() => window.dispatchEvent(new CustomEvent("daily-work-progress-browser-test-update")));
		await expect(region).toBeVisible();
		await expect(region).toContainText("刷新单日纪录");
		await expect(input).toBeFocused();
		await expect(input).toHaveValue("保留这段正在输入的指令");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		const navigation = await page.locator("nav").boundingBox();
		const expanded = await region.boundingBox();
		expect(Math.abs((expanded?.y ?? 0) - ((navigation?.y ?? 0) + (navigation?.height ?? 0)))).toBeLessThan(2);
		expect(await page.getByRole("main").boundingBox()).toEqual(workspaceBeforeExpansion);
		expect(await input.boundingBox()).toEqual(inputBeforeExpansion);
		expect(expanded?.y).toBeLessThan((inputBeforeExpansion?.y ?? 0) + (inputBeforeExpansion?.height ?? 0));
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		await screenshot(
			page,
			viewport.name === "桌面" ? "desktop-expanded-celebration.png" : "mobile-expanded-celebration.png",
		);
		await page.clock.fastForward(8_100);
		await expect(region).toHaveCount(0);
		await trigger.click();
		await page.clock.fastForward(20_000);
		await expect(region).toBeVisible();
		await page.setViewportSize({ ...viewport, height: 240 });
		const compactWorkspace = await page.getByRole("main").boundingBox();
		const compactOverlay = await region.boundingBox();
		expect(compactOverlay?.height).toBeLessThanOrEqual(compactWorkspace?.height ?? 0);
		expect(await region.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
		await page.setViewportSize(viewport);
		await region.getByRole("button", { name: "收起今日进展" }).click();
		await expect(region).toHaveCount(0);
		await page.evaluate(() =>
			window.dispatchEvent(new CustomEvent("daily-work-progress-browser-test-update", { detail: { quiet: true } })),
		);
		await expect(region).toHaveCount(0);
		await trigger.click();
		// token 区块与格子图：桌面双栏左 Token 右任务指标、左热力图右最近成果；手机自动单列且格子图自己横向滚动。
		const tokenUsage = region.getByRole("region", { name: "token 用量" });
		const taskMetrics = region.getByRole("region", { name: "任务流转与 Prompt" });
		const recentAccomplishments = region.getByRole("region", { name: "最近任务成果" });
		await expect(tokenUsage).toContainText("48.1M");
		await expect(tokenUsage).toContainText("$31.42");
		await expect(tokenUsage).toContainText("97%");
		await expect(tokenUsage).toContainText("OpenAI（Codex · pro 套餐）");
		await expect(tokenUsage).toContainText("近 7 个工作日日均 39M");
		await expect(taskMetrics).toContainText("本工作日");
		await expect(taskMetrics).toContainText("完整记录自 2026-10-01");
		await expect(page.getByRole("button", { name: "今日进展，全部项目" })).toBeVisible();
		const heatmap = region.locator('[data-verification-anchor="daily-work-progress-token-usage-heatmap"]');
		await expect(heatmap.locator("[data-date-key]")).toHaveCount(53 * 7);
		await expect(heatmap.locator('[data-date-key="2026-10-23"]')).toHaveAttribute("data-level", /[1-4]/);
		const tokenUsageBox = await tokenUsage.boundingBox();
		const taskMetricsBox = await taskMetrics.boundingBox();
		const heatmapBox = await heatmap.boundingBox();
		const accomplishmentsBox = await recentAccomplishments.boundingBox();
		if (viewport.name === "桌面") {
			const summaryTokenBox = await trigger.locator('[data-summary-part="token-usage"]').boundingBox();
			const summaryMessageBox = await trigger.locator('[data-summary-part="human_prompt"]').boundingBox();
			const summaryDoneBox = await trigger.locator('[data-summary-part="entered_done"]').boundingBox();
			const summaryValidationBox = await trigger.locator('[data-summary-part="entered_validation"]').boundingBox();
			expect(summaryDoneBox?.y).toBeGreaterThan(summaryMessageBox?.y ?? 0);
			expect(summaryValidationBox?.y).toBeGreaterThan(summaryDoneBox?.y ?? 0);
			expect((await trigger.boundingBox())?.height).toBeLessThanOrEqual(40);
			expect((summaryTokenBox?.x ?? 0) + (summaryTokenBox?.width ?? 0)).toBeLessThanOrEqual(
				(summaryValidationBox?.x ?? 0) + 1,
			);
			expect((tokenUsageBox?.x ?? 0) + (tokenUsageBox?.width ?? 0)).toBeLessThanOrEqual(
				(taskMetricsBox?.x ?? 0) + 2,
			);
			expect(Math.abs((tokenUsageBox?.y ?? 0) - (taskMetricsBox?.y ?? 0))).toBeLessThan(4);
			expect((heatmapBox?.x ?? 0) + (heatmapBox?.width ?? 0)).toBeLessThanOrEqual((accomplishmentsBox?.x ?? 0) + 2);
			expect(Math.abs((heatmapBox?.y ?? 0) - (accomplishmentsBox?.y ?? 0))).toBeLessThan(4);
		} else {
			expect(taskMetricsBox?.y ?? 0).toBeGreaterThan((tokenUsageBox?.y ?? 0) + (tokenUsageBox?.height ?? 0) - 2);
			expect(accomplishmentsBox?.y ?? 0).toBeGreaterThan((heatmapBox?.y ?? 0) + (heatmapBox?.height ?? 0) - 2);
		}
		// 最近成果按指标渲染不同图标（entered_done vs entered_validation）。
		const doneIconHtml = await recentAccomplishments
			.locator('[data-accomplishment-metric="entered_done"]')
			.evaluate((element) => element.innerHTML);
		const validationIconHtml = await recentAccomplishments
			.locator('[data-accomplishment-metric="entered_validation"]')
			.evaluate((element) => element.innerHTML);
		expect(doneIconHtml).not.toBe(validationIconHtml);
		// 默认停在最近几周；先断言滚动位置，再做会把目标滚进视野的 hover。
		const heatmapScroller = heatmap.locator(".overflow-x-auto");
		const scroll = await heatmapScroller.evaluate((element) => ({
			scrollable: element.scrollWidth > element.clientWidth,
			atEnd: element.scrollLeft + element.clientWidth >= element.scrollWidth - 1,
		}));
		if (viewport.name === "手机") expect(scroll).toEqual({ scrollable: true, atEnd: true });
		else expect(scroll.scrollable).toBe(false);
		await heatmap.getByRole("radio", { name: "token 总量" }).click();
		await expect(heatmap.getByRole("radio", { name: "token 总量" })).toHaveAttribute("aria-checked", "true");
		await heatmap.locator('[data-date-key="2026-10-22"]').hover();
		await expect(heatmap.getByRole("tooltip")).toContainText("2026-10-22");
		// 顶行（周一）的 tooltip 不能被任何会裁剪溢出的祖先（横向滚动容器、覆盖层）裁掉。
		await heatmap.locator('[data-date-key="2026-10-19"]').hover();
		const tooltip = heatmap.getByRole("tooltip");
		await expect(tooltip).toContainText("2026-10-19");
		expect(
			await tooltip.evaluate((element) => {
				const box = element.getBoundingClientRect();
				for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
					const style = getComputedStyle(ancestor);
					if (style.overflowX === "visible" && style.overflowY === "visible") continue;
					const clip = ancestor.getBoundingClientRect();
					if (box.top < clip.top - 0.5 || box.bottom > clip.bottom + 0.5) return false;
					if (box.left < clip.left - 0.5 || box.right > clip.right + 0.5) return false;
				}
				return box.top >= 0 && box.bottom <= window.innerHeight && box.left >= 0 && box.right <= window.innerWidth;
			}),
		).toBe(true);
		await tokenUsage.getByRole("radio", { name: "近 1 小时" }).click();
		await expect(tokenUsage).toContainText("48.1M");
		await expect(taskMetrics).toContainText("固定本工作日");
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		await screenshot(page, viewport.name === "桌面" ? "desktop-token-usage.png" : "mobile-token-usage.png");
		await region.getByRole("combobox", { name: "工作日日界线" }).selectOption("120");
		await expect(region.getByRole("combobox", { name: "工作日日界线" })).toHaveValue("120");
		await region.getByRole("combobox", { name: "今日进展统计范围" }).selectOption("project-a");
		await expect(page.getByRole("button", { name: "今日进展，cline-kanban" })).toBeVisible();
		await region.getByRole("button", { name: /完成今日进展与里程碑庆祝组件/ }).click();
		await expect.poll(() => page.evaluate(() => document.body.dataset.openedTask)).toBe("project-a:abc12");
		expect(errors).toEqual([]);
	});
}

test("打包实例：真实 App、HTTP 统计与顶栏展开入口贯通", async ({ page }) => {
	const origin = process.env.KANBAN_WORK_PROGRESS_PACKAGED_RUNTIME_ORIGIN;
	test.skip(!origin, "仅在提供 HOME 隔离的打包实例地址时运行");
	if (!origin) return;
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto(origin);
	// 隔离 HOME 是新用户配置，先完成应用自带的首次使用引导。
	const onboarding = page.getByRole("dialog", { name: "Get started" });
	await expect(onboarding).toBeVisible();
	await onboarding.getByRole("button", { name: "关闭填写窗口", exact: true }).click();
	const trigger = page.getByRole("button", { name: "今日进展，全部项目" });
	await expect(trigger).toBeVisible();
	await trigger.click();
	const region = page.getByRole("region", { name: "今日进展详情" });
	await expect(region).toBeVisible();
	await expect(region.getByText("进入 Validation", { exact: true })).toBeVisible();
	await expect(region.getByText("结案", { exact: true })).toBeVisible();
	await expect(region.getByText("人工 prompt", { exact: true })).toBeVisible();
	await expect(region).not.toContainText("暂时无法读取");
	await screenshot(page, "packaged-real-app-expanded.png");
	await region.getByRole("button", { name: "收起今日进展" }).click();
	await expect(region).toHaveCount(0);
	expect(errors).toEqual([]);
});

test.describe("DST 时区下的工作日", () => {
	test.use({ timezoneId: "America/New_York" });
	test("秋令切换日凌晨 03:30（日界线 04:00 前）仍请求前一工作日", async ({ page }) => {
		await page.clock.install({ time: new Date("2026-11-01T08:30:00Z") });
		const requestedDateKeys: string[] = [];
		await page.route("**/api/trpc/**", async (route) => {
			const url = new URL(route.request().url());
			const procedures = url.pathname.split("/api/trpc/")[1]?.split(",") ?? [];
			const inputs = JSON.parse(route.request().postData() ?? url.searchParams.get("input") ?? "{}");
			const responses = procedures.map((procedure, index) => {
				const input = inputs[String(index)] ?? {};
				if (procedure === "dailyWorkProgressStatistics.getSummary") requestedDateKeys.push(input.dateKey);
				const data =
					procedure === "dailyWorkProgressStatistics.getSummary"
						? { ...fixture(), dateKey: input.dateKey, timeZone: input.timeZone }
						: procedure === "dailyWorkProgressStatistics.getTokenUsageSummary"
							? tokenUsageFixture(input.dateKey, Date.parse("2026-11-01T08:30:00Z"))
							: {};
				return { result: { data } };
			});
			await route.fulfill({
				contentType: "application/json",
				body: JSON.stringify(url.searchParams.has("batch") ? responses : responses[0]),
			});
		});
		await openHarness(page);
		await expect.poll(() => requestedDateKeys.at(-1)).toBe("2026-10-31");
		await page.clock.fastForward(31 * 60_000);
		await expect.poll(() => requestedDateKeys.at(-1)).toBe("2026-11-01");
	});
});

test("边界布局与展示：宽侧栏自动单列、12 月末列热力图不滚动、顶栏隐藏金额且详情保留未定价提示、长项目名不挤掉标题", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1600, height: 900 });
	await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
	const longProjectName = "very-long-monorepo-workspace-directory-name-for-layout-stress-check";
	await page.route("**/api/trpc/**", async (route) => {
		const url = new URL(route.request().url());
		const procedures = url.pathname.split("/api/trpc/")[1]?.split(",") ?? [];
		const inputs = JSON.parse(route.request().postData() ?? url.searchParams.get("input") ?? "{}");
		const responses = procedures.map((procedure, index) => {
			const input = inputs[String(index)] ?? {};
			if (procedure === "dailyWorkProgressStatistics.getSummary") {
				const base = fixture();
				return {
					result: {
						data: {
							...base,
							dateKey: "2026-12-01",
							workspaceId: input.workspaceId,
							projects: [{ workspaceId: "project-a", projectName: longProjectName }],
							metrics: base.metrics.map((metric) =>
								metric.metric === "human_prompt"
									? { ...metric, value: 199, nextMilestoneValue: 200, historyStartDate: null }
									: metric,
							),
							recentAccomplishments: [
								{
									workspaceId: "project-a",
									taskId: "abc12",
									taskTitle: "保持最近成果任务标题可读不被超长项目名挤没",
									metric: "entered_done",
									occurredAtEpochMs: Date.parse("2026-12-01T11:55:00Z"),
								},
							],
						},
					},
				};
			}
			if (procedure === "dailyWorkProgressStatistics.getTokenUsageSummary") {
				const baseToken = tokenUsageFixture("2026-12-01", Date.parse("2026-12-01T12:00:00Z"));
				const unpricedToday = {
					...emptyTokenBreakdown,
					inputTokens: 1_000,
					outputTokens: 20_000,
					totalTokens: 21_000,
					requestCount: 3,
					estimatedCostUsd: 0,
					unpricedTokens: 21_000,
				};
				return {
					result: {
						data: {
							...baseToken,
							workspaceId: input.workspaceId,
							today: unpricedToday,
							todayByProvider: [
								{
									...unpricedToday,
									providerId: "kimi-custom:demo",
									providerDisplayName: "demo",
									planLabel: "",
								},
							],
						},
					},
				};
			}
			return { result: { data: {} } };
		});
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify(url.searchParams.has("batch") ? responses : responses[0]),
		});
	});
	await openHarness(page);
	const trigger = page.getByRole("button", { name: "今日进展，全部项目" });
	await expect(trigger.locator('[data-summary-part="token-usage"]')).toContainText("tok");
	await expect(trigger.locator('[data-summary-part="token-usage"]')).not.toContainText("$");
	await trigger.click();
	const region = page.getByRole("region", { name: "今日进展详情" });
	const tokenUsage = region.getByRole("region", { name: "token 用量" });
	const taskMetrics = region.getByRole("region", { name: "任务流转与 Prompt" });
	const recentAccomplishments = region.getByRole("region", { name: "最近任务成果" });
	const heatmap = region.locator('[data-verification-anchor="daily-work-progress-token-usage-heatmap"]');
	// 12 月 1 日落第 53 列时，桌面双栏左栏仍应容纳完整热力图且不横向滚动。
	const scrollable = await heatmap
		.locator(".overflow-x-auto")
		.evaluate((element) => element.scrollWidth > element.clientWidth);
	expect(scrollable).toBe(false);
	// 未定价 Provider 行同步标注「起」，占比与排序一致按 token 总量计算。
	await expect(tokenUsage.getByRole("list", { name: "按 Coding Plan Provider 拆分" })).toContainText("$0.00起");
	// Prompt 缺历史起点时显式区分；199/200 进度条封顶 99%。
	await expect(taskMetrics).toContainText("完整记录自 Validation · 已结案 2026-10-01（Prompt 等待完整记录）");
	await expect(taskMetrics.locator('[data-milestone-progress-percent="99"]')).toHaveCount(1);
	// 超长项目名不应挤掉任务标题。
	const titleBox = await recentAccomplishments.getByText("保持最近成果任务标题可读不被超长项目名挤没").boundingBox();
	expect(titleBox?.width ?? 0).toBeGreaterThan(120);
	// 模拟 1280px 视口 + 600px 宽侧栏（主工作区剩余 680px）：两行均应自动退回单列，右栏不被挤至零宽。
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.locator("main").evaluate((element) => {
		element.style.width = "680px";
	});
	const narrowTokenBox = await tokenUsage.boundingBox();
	const narrowTaskBox = await taskMetrics.boundingBox();
	const narrowHeatmapBox = await heatmap.boundingBox();
	const narrowAccomplishmentsBox = await recentAccomplishments.boundingBox();
	expect(narrowTaskBox?.width ?? 0).toBeGreaterThan(500);
	expect(narrowTaskBox?.y ?? 0).toBeGreaterThan((narrowTokenBox?.y ?? 0) + (narrowTokenBox?.height ?? 0) - 2);
	expect(narrowAccomplishmentsBox?.width ?? 0).toBeGreaterThan(500);
	expect(narrowAccomplishmentsBox?.y ?? 0).toBeGreaterThan(
		(narrowHeatmapBox?.y ?? 0) + (narrowHeatmapBox?.height ?? 0) - 2,
	);
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
