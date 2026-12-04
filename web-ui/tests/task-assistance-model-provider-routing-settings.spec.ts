import { expect, test } from "@playwright/test";

const deepseekPreset = {
	id: "deepseek",
	name: "DeepSeek",
	baseUrl: "https://api.deepseek.com",
	models: [{ id: "deepseek-v4-flash", name: "DeepSeek Flash", imageInput: false, reasoning: ["none", "low"] }],
};
const preferred = { modelProviderId: "minimax", modelId: null, reasoning: "kanban_default" };
const fallback = { modelProviderId: "deepseek", modelId: null, reasoning: "kanban_default" };
for (const width of [390, 1280]) {
	test(`辅助 AI 设置在 ${width}px 下添加预设、按用途编辑提示词并持久化`, async ({ page }) => {
		await page.setViewportSize({ width, height: 850 });
		type Settings = {
			sharedRoute: { preferred: typeof preferred; fallback: typeof fallback | null };
			purposeRoutes: object;
			systemPrompts: Record<string, string>;
		};
		let saved: Settings = { sharedRoute: { preferred, fallback }, purposeRoutes: {}, systemPrompts: {} };
		const providers: Record<string, unknown>[] = [];
		let writes = 0;
		await page.route("**/api/trpc/**", async (route) => {
			const url = new URL(route.request().url());
			const names = url.pathname.split("/api/trpc/")[1]?.split(",") ?? [];
			const input = route.request().postDataJSON() ?? JSON.parse(url.searchParams.get("input") ?? "{}");
			const replies = names.map((name, index) => {
				const value = input[index];
				switch (name) {
					case "notificationIntelligence.saveProvider":
						providers.push({ ...value.profile, credentialConfigured: true, credentialStatusMessage: null });
						return { result: { data: { ok: true } } };
					case "notificationIntelligence.saveSettings":
						saved = value.auxiliaryAi;
						writes++;
						return { result: { data: { ok: true } } };
					case "notificationIntelligence.speechModels":
						return { result: { data: [] } };
					default:
						return {
							result: {
								data: {
									settings: {
										assessmentEnabled: false,
										fallbackAfterMinutes: 10,
										summaryLanguage: "zh-CN",
										speechMode: "chime",
									},
									auxiliaryAi: saved,
									providers,
									defaultSystemPrompts: {
										task_name_suggestion: "内置任务起名指引",
										notification_assessment: "内置摘要指引",
									},
									providerPresets: [deepseekPreset],
								},
							},
						};
				}
			});
			await route.fulfill({ json: url.searchParams.has("batch") ? replies : replies[0] });
		});
		await page.route("**/isolated-task-assistance-settings", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body></body></html>",
			}),
		);
		await page.goto("/isolated-task-assistance-settings");
		await page.addScriptTag({
			type: "module",
			content:
				"import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;",
		});
		await page.addScriptTag({
			type: "module",
			url: "/tests/task-assistance-model-provider-routing-settings-browser-harness.tsx",
		});
		const taskPrompt = page.getByRole("textbox", { name: "任务起名 System Prompt" });
		await expect(taskPrompt).toHaveValue("内置任务起名指引");
		await taskPrompt.fill("取消后不应保存");
		await page.getByRole("button", { name: "取消修改" }).click();
		await page.getByRole("button", { name: "打开 AI 与播报" }).click();
		await expect(taskPrompt).toHaveValue("内置任务起名指引");
		await page.getByLabel("Provider 预设").selectOption("deepseek");
		await page.getByRole("button", { name: "添加语言模型 Provider" }).click();
		await page.getByLabel("API Key（留空保留，保存后不回显）").fill("fixture-only");
		await page.getByLabel("默认文本模型").fill("deepseek-v4-flash");
		await page.getByLabel("共享备用 Provider").selectOption("");
		await page.getByLabel("共享首选 Provider").selectOption("deepseek");
		await page.getByLabel("共享首选 Reasoning effort").selectOption("low");
		await taskPrompt.fill("为测试任务生成名称");
		await page.getByRole("button", { name: "保存设置" }).click();
		await expect.poll(() => writes).toBe(1);
		await expect(taskPrompt).toBeHidden();
		await page.getByRole("button", { name: "打开 AI 与播报" }).click();
		await expect(taskPrompt).toHaveValue("为测试任务生成名称");
		await expect(page.getByLabel("共享首选 Reasoning effort")).toHaveValue("low");
		await page.getByRole("button", { name: "恢复默认提示词" }).click();
		await expect(taskPrompt).toHaveValue("内置任务起名指引");
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	});
}
