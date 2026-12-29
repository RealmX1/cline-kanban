import { expect, test } from "@playwright/test";

const guidance =
	"# 标题\n\n**验证** {{taskId}}\n\n<observation>原文</observation>\n\n![外链](https://example.invalid/image)\n\n<note>\n  保留缩进\n</note>\n\n|列|\n|---|\n|值|";

for (const width of [390, 1440]) {
	test(`系统提示词在 ${width}px 下的尺寸、同文分组和三种视图`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const external: string[] = [];
		await page.route("https://example.invalid/**", (route) => {
			external.push(route.request().url());
			return route.abort();
		});
		await page.route("**/api/trpc/**", (route) => {
			const url = new URL(route.request().url());
			const base = { status: "native_record", source: "session_meta.base_instructions", text: "原生基础" };
			const data = {
				settings: { revision: 1, taskGuidance: null, extraAppend: null, nativeBase: null },
				templates: { taskGuidance: guidance },
				nextLaunch: {
					kanbanGuidance: guidance,
					generatedGuidance: [],
					extraAppend: null,
					nativeBase: null,
					explicitBaseSource: null,
					explicitAppendSource: null,
				},
				recordedLaunch: {
					harness: "codex",
					kanbanGuidance: guidance,
					extraAppend: null,
					generatedGuidance: [],
					base,
					append: { status: "handed_to_harness", source: "-c developer_instructions", text: guidance },
				},
				nativeBaseEvidence: base,
			};
			const result = { result: { data } };
			return route.fulfill({ json: url.searchParams.has("batch") ? [result] : result });
		});
		await page.route("**/isolated-system-prompt", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head><body></body></html>",
			}),
		);
		await page.goto("/isolated-system-prompt");
		await page.addScriptTag({
			type: "module",
			content:
				"import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;",
		});
		await page.addScriptTag({ type: "module", url: "/tests/system-prompt-browser-harness.tsx" });
		await page.getByRole("button", { name: "系统提示词", exact: true }).click();
		const panel = page.locator("[data-non-modal-floating-form-window]");
		const records = panel.locator('section[aria-label="本次启动记录"]');
		await expect(records.locator("pre").filter({ hasText: "{{taskId}}" })).toHaveCount(1);
		await expect(records.getByText("同一正文")).toBeVisible();
		const source = panel.getByRole("textbox", { name: "Kanban 内置指导" });
		await expect(source).toHaveValue(guidance);
		const bounds = await panel.boundingBox();
		expect(bounds?.width).toBeLessThanOrEqual(width);
		expect(bounds?.width).toBeGreaterThan(width === 1440 ? 1050 : 320);
		expect((await source.boundingBox())?.height).toBeGreaterThanOrEqual(320);
		await expect(page.locator("body")).toHaveJSProperty("scrollWidth", width);
		const editor = panel.locator("[data-markdown-prompt]:visible");
		await expect(editor.locator('[aria-hidden="true"] span').first()).toBeAttached();
		const highlight = editor.locator("[data-prompt-highlight]");
		await expect(highlight).toHaveCSS("font-size", await source.evaluate((el) => getComputedStyle(el).fontSize));
		await source.dispatchEvent("compositionstart");
		await expect(highlight).toBeHidden();
		await source.dispatchEvent("compositionend");
		await expect(highlight).toBeVisible();
		await editor.getByRole("button", { name: "即时渲染" }).click();
		const live = editor.locator(".cm-content");
		await expect(live).not.toHaveCSS("caret-color", "rgb(0, 0, 0)");
		if (width === 390) await expect(live).toHaveCSS("font-size", "16px");
		await expect(editor.locator(".cm-content .font-bold")).toHaveText("验证");
		await editor.getByRole("button", { name: "预览", exact: true }).click();
		await expect(editor.locator("strong")).toHaveText("验证");
		await expect(editor.locator(".kb-markdown")).toContainText("<observation>原文</observation>");
		await expect(editor.locator(".kb-markdown table")).toHaveCSS("white-space", "normal");
		await expect(editor.locator(".kb-markdown span").filter({ hasText: "保留缩进" })).toHaveCSS(
			"white-space",
			"pre-wrap",
		);
		await expect(editor.locator(".kb-markdown img")).toHaveCount(0);
		await expect(editor.locator(".kb-markdown")).toContainText("[图片 · 外链]");
		await expect(editor.locator("img[src]")).toHaveCount(0);
		expect(external).toEqual([]);
		await editor.getByRole("button", { name: "源码高亮" }).click();
		await expect(source).toHaveValue(guidance);
		await page.screenshot({ path: test.info().outputPath("prompt.png") });
	});
}
