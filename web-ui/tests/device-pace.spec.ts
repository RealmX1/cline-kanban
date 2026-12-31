import { expect, test } from "@playwright/test";

for (const width of [1280, 375, 800, 1440, 1920]) {
	test(`设备用量 ${width}px 各计划进度条对齐且详情按需展示`, async ({ page }) => {
		await page.setViewportSize({ width, height: 860 });
		const errors: string[] = [];
		page.on("pageerror", (e) => errors.push(e.message));
		const now = Date.now();
		const metric = (used: number, minutes: number) => ({
			utilizationPercent: used,
			isPrecise: false,
			resetsAtIso: new Date(now + minutes * 60000).toISOString(),
		});
		const account = {
			accountFingerprint: "a".repeat(24),
			maskedEmail: "m***@example.com",
			planTier: "Max",
			sampledAtEpochMs: now,
			fiveHour: metric(30, 180),
			sevenDay: metric(48, 4200),
			shortPace: { percentPerHour: 14, expectedUsedPercent: 72, exhaustsAtEpochMs: null },
			weeklyPace: { percentPerHour: 1, expectedUsedPercent: 100, exhaustsAtEpochMs: now + 52 * 3600000 },
		};
		const local = [
			{ ...account, providerId: "claude", monitor: { status: "healthy", openAnomalyCount: 2, latestAnomaly: null } },
			{
				...account,
				providerId: "codex",
				codex: { status: "signed_in", shortWindowMinutes: 300 },
				planTier: "Pro",
				maskedEmail: null,
				fiveHour: metric(47, 140),
			},
			...["Gemini Models", "Claude and GPT models · Long Model Group for Cross Device Usage"].map((poolLabel) => ({
				...account,
				providerId: "antigravity",
				poolLabel,
				antigravityStatus: "signed_in",
				planTier: null,
			})),
		];
		await page.route("**/api/trpc/**", async (route) => {
			const url = new URL(route.request().url());
			const responses = url.pathname
				.split("/api/trpc/")[1]
				.split(",")
				.map((method) => {
					let data: unknown = { grants: [], peers: [] };
					if (method === "deviceUsage.getOverview") data = { local, peers: [] };
					if (method === "peerInstanceAccess.getLocalInstanceOverview")
						data = {
							identity: { persistentKanbanInstanceId: "local-test", displayName: "Studio" },
							settings: {},
						};
					if (method === "deviceActivity.read")
						return {
							error: {
								message: "fixture",
								code: -32603,
								data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
							},
						};
					return { result: { data } };
				});
			await route.fulfill({ json: url.searchParams.has("batch") ? responses : responses[0] });
		});
		await page.route("**/isolated-pace", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: "<!doctype html><meta name='viewport' content='width=device-width,initial-scale=1'><body></body>",
			}),
		);
		await page.goto("/isolated-pace");
		await page.addScriptTag({
			type: "module",
			content:
				"import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;",
		});
		await page.addScriptTag({ type: "module", url: "/tests/device-pace-browser-harness.tsx" });
		const trigger = page.locator('[data-verification-anchor="device-pace-indicator"]');
		await expect(trigger).toBeVisible();
		expect(await page.locator(".kb-top-bar").evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(
			width === 375 ? 90 : 40,
		);
		const short = trigger.locator('[data-pace-window="short"]').first();
		if (width >= 800) {
			await expect(short).toBeVisible();
			await page.locator(".kb-top-bar").evaluate((el) => {
				el.style.width = "500px";
			});
			await expect(short).toBeHidden();
			await page.locator(".kb-top-bar").evaluate((el) => {
				el.style.width = "";
			});
			await expect(short).toBeVisible();
			await page.locator(".kb-top-bar").evaluate((el) => {
				const tools = el.querySelector(".ml-auto");
				if (tools instanceof HTMLElement) tools.style.minWidth = el.clientWidth - 400 + "px";
			});
			await expect(short).toBeHidden();
			await page.locator(".kb-top-bar").evaluate((el) => {
				const tools = el.querySelector(".ml-auto");
				if (tools instanceof HTMLElement) tools.style.minWidth = "";
			});
			await expect(short).toBeVisible();
		} else await expect(short).toBeHidden();
		const week = trigger.locator('[data-pace-window="week"]');
		await expect(week).toHaveCount(3);
		const dims = await week.first().locator("[aria-hidden=true]").first().boundingBox();
		expect(dims?.width).toBe(width === 375 ? 48 : 56);
		expect(dims?.height).toBe(6);
		await trigger.click();
		const card = page.locator('[data-usage-device="local"]');
		await expect(card).toBeFocused();
		await expect(page.getByRole("button", { name: "设备用量", exact: true })).toHaveAttribute("aria-pressed", "true");
		if (width >= 1280)
			expect(await card.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(434 * 0.7);
		await expect(card.locator("[data-pace-time]")).toHaveCount(8);
		await expect(card.locator("[data-pace-forecast]")).toHaveCount(8);
		await expect(card.locator("time")).toHaveCount(0);
		await expect(card.getByText("距重置 3h00m").first()).toBeVisible();
		await card.scrollIntoViewIfNeeded();
		const bounds = await card.locator("[data-window]").evaluateAll((items) =>
			items.map((el) => ({
				x: el.getBoundingClientRect().x,
				w: el.clientWidth,
				overflow: el.scrollWidth - el.clientWidth,
			})),
		);
		expect(new Set(bounds.map((b) => b.w)).size).toBe(1);
		expect(new Set(bounds.map((b) => b.x)).size).toBe(width === 375 ? 1 : 2);
		expect(Math.max(...bounds.map((b) => b.overflow))).toBeLessThanOrEqual(1);
		const path = process.env.KANBAN_TASK_SCRATCH_DIR;
		if (path) await page.screenshot({ path: `${path}/pace-${width}.png` });
		const bar = card.locator('[data-window="week"] button').first();
		if (width > 400) {
			await bar.hover();
			await expect(page.getByRole("tooltip")).toContainText("预计期末已用 100%");
		}
		await bar.click();
		await expect(card.getByText("预计期末已用 100%")).toBeVisible();
		await bar.press("Escape");
		await expect(bar).toHaveAttribute("aria-expanded", "false");
		await expect(card).toBeVisible();
		await page.getByRole("button", { name: "总览", exact: true }).click();
		const load = page.getByRole("heading", { name: "设备负载与高负载工作" });
		await expect(load).toBeVisible();
		expect((await load.boundingBox())!.x > (await card.boundingBox())!.x + 50).toBe(width >= 1280);
		await page.getByRole("button", { name: "设备负载", exact: true }).click();
		await expect(card).toHaveCount(0);
		await page.getByTestId("peer-management-tab-peers").click();
		await page.getByTestId("peer-management-tab-overview").click();
		await expect(page.getByRole("button", { name: "总览", exact: true })).toHaveAttribute("aria-pressed", "true");
		expect(errors).toEqual([]);
	});
}
