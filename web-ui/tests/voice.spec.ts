import { expect, test } from "@playwright/test";
import { fulfillIsolatedRuntimeTrpcRequest, readIsolatedRuntimeTrpcRequest } from "./isolated-runtime-trpc-route";

test.use({
	channel: "chrome",
	launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});
for (const width of [1440, 390]) {
	test(`语音草稿、重试和拒绝麦克风 ${width}`, async ({ page }) => {
		await page.setViewportSize({ width, height: 850 });
		await page.route("**/api/**", (route) => route.abort());
		await page.routeWebSocket("**/*", () => {});
		let releaseFirst!: () => void;
		const firstResult = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let calls = 0;
		let encoded = "";
		let inserted = false;
		let history = false;
		let revision = "",
			term = "";
		const id = "ceaa22e5-6030-4cd1-a655-cfc816a7764b";
		let sent: Record<string, unknown> | undefined;
		await page.route("**/api/trpc/**", async (route) => {
			const { calls: requests, isBatch } = readIsolatedRuntimeTrpcRequest(route);
			const replies = requests.map(({ input, procedure }) => {
				if (procedure === "voice.history")
					return {
						result: {
							data: history
								? [
										{
											id,
											position: 1,
											at: Date.now(),
											original: "卡号 AB123",
											model: "test",
											term,
											revision,
											inserted,
										},
									]
								: [],
						},
					};
				if (procedure === "voice.localModel") return { result: { data: "local-model" } };
				if (procedure === "voice.audio") return { result: { data: encoded } };
				if (procedure === "voice.markInserted") {
					inserted = true;
					return { result: { data: true } };
				}
				if (procedure === "voice.revise") {
					expect(input.term).toBe("API");
					revision = String(input.revision);
					term = String(input.term);
					return { result: { data: true } };
				}
				if (procedure === "voice.transcribe") {
					expect(input.historyTarget).toBe(JSON.stringify(["isolated", "ab123", 1, "ab123"]));
					if (calls === 1) {
						history = true;
						encoded = String(input.audio);
					}
					const wav = Buffer.from(String(input.audio), "base64");
					expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
					expect(wav.readUInt32LE(24)).toBe(16000);
					expect(wav.readUInt32LE(40)).toBeGreaterThan(0);
					calls++;
					if (calls >= 4) expect(input.provider).toBe("openvoice");
					return {
						result: {
							data:
								calls === 1 || calls === 4
									? { ok: false, reason: "network" }
									: {
											ok: true,
											text: "卡号 AB123",
											historyId: id,
											corrections: [
												{
													original: "AB123",
													start: 3,
													exact: true,
													choices: ["ab123"],
													labels: { ab123: "校对示例" },
												},
											],
											accounted: true,
											incomplete: calls === 3,
										},
						},
					};
				}
				if (procedure === "runtime.sendTaskChatMessage") {
					sent = input;
					return {
						result: { data: { ok: true, terminalDelivery: { status: "delivered_and_submit_confirmed" } } },
					};
				}
				return { result: { data: null } };
			});
			if (calls === 1 && requests.some((r) => r.procedure === "voice.transcribe")) await firstResult;
			await fulfillIsolatedRuntimeTrpcRequest(route, isBatch, replies);
		});
		await page.route("**/isolated-voice", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body></body></html>',
			}),
		);
		async function open() {
			await page.goto("/isolated-voice");
			await page.addScriptTag({
				type: "module",
				content:
					"import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;",
			});
			await page.addScriptTag({
				type: "module",
				url: "/tests/voice-browser-harness.tsx",
			});
		}
		await open();
		const composer = page.getByTestId("task-message-composer");
		const field = composer.getByLabel("给这个会话写消息");
		const panel = page.getByRole("dialog");
		const show = async () => {
			await composer.getByRole("button", { name: "录音历史" }).click();
			await expect(panel).toHaveAccessibleName("录音历史");
		};
		const mic = composer.getByRole("button", { name: "开始录音" });
		const idleWidth = (await field.boundingBox())!.width;
		await field.fill("语音");
		await expect(composer.getByRole("status")).toBeVisible();
		expect((await field.boundingBox())!.width).toBe(idleWidth);
		await field.fill("");
		await expect(mic).toHaveAttribute("aria-keyshortcuts", "Control+Alt+M");
		await mic.click();
		await expect(panel).toHaveAccessibleName("语音输入");
		await expect(panel.getByRole("combobox")).toHaveCount(0);
		await expect(panel.getByText(/录音、筛选后的任务关键词和确认过的术语会发送至 OpenAI/)).toBeVisible();
		await expect(composer.getByRole("button", { name: "停止录音" })).toBeVisible();
		await show();
		await panel.getByPlaceholder("搜索原文和校正").press("Control+Alt+m");
		await expect(composer.getByRole("button", { name: "停止录音" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(panel).toHaveAccessibleName("语音输入");
		await expect(composer.getByRole("button", { name: "停止录音" })).toBeFocused();
		await panel.getByRole("button", { name: "取消录音" }).click();
		await expect(mic).toBeEnabled();
		await expect(panel).toHaveCount(0);
		await expect(field).toHaveValue("");
		expect(calls).toBe(0);
		await mic.click();
		await expect(panel.getByText("保留本次 WAV 供下载")).toBeVisible();
		// 给 Chrome 的合成音源留足一个音频缓冲区。
		await page.waitForTimeout(500);
		if (width === 390) {
			await composer.getByRole("button", { name: "停止录音" }).click();
		} else {
			await panel.focus();
			await page.keyboard.press("Control+Alt+m");
		}
		await expect(panel.getByText(/识别中/)).toBeVisible();
		const close = panel.getByRole("button", { name: "关闭语音面板" });
		await close.press("Control+Alt+m");
		await expect(close).toBeFocused();
		await expect(panel).toHaveAccessibleName("语音输入");
		releaseFirst();
		await expect(panel.getByText(/无法连接识别服务/)).toBeVisible();
		await open();
		await show();
		await field.evaluate((element: HTMLTextAreaElement) => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(element, "开始结束");
			element.dispatchEvent(
				new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: "开始结束" }),
			);
		});
		await field.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(2, 2));
		await panel.getByRole("button", { name: "重试识别" }).click();
		await expect(field).toHaveValue("开始卡号 ab123结束");
		await expect(panel.getByText(/已校正/)).toBeVisible();
		await expect(panel.getByText("ab123 · 校对示例")).toBeVisible();
		await panel.getByRole("button", { name: /已插入过草稿/ }).click();
		const playback = panel.getByLabel("回放原声");
		await expect(playback).toBeVisible();
		await playback.evaluate(async (el: HTMLAudioElement) => {
			await el.play();
			el.pause();
		});
		await panel.getByLabel("校正文字").fill("卡号 API");
		await panel.getByLabel(/记住术语/).fill("API");
		await panel.getByRole("button", { name: "保存校正" }).click();
		await expect(panel.getByText("校正已保存")).toBeVisible();
		const latest = panel.getByRole("button", { name: /已插入过草稿/ });
		await latest.click();
		await expect(latest).toContainText("卡号 API");
		await latest.click();
		await expect(panel.getByLabel("校正文字")).toHaveValue("卡号 API");
		await expect(panel.getByLabel(/记住术语/)).toHaveValue("API");
		expect(calls).toBe(2);
		expect(sent).toBeUndefined();
		await field.fill("检查卡号 ab123 的 API");
		await composer.getByRole("button", { name: "发送", exact: true }).click();
		await expect(field).toHaveValue("");
		await expect
			.poll(() => sent)
			.toMatchObject({
				text: "检查卡号 ab123 的 API",
				deliveryOrigin: { messageType: "human_message", voiceInput: { original: "卡号 AB123", composed: true } },
			});
		await field.press("Control+Alt+m");
		await expect(panel.getByText("保留本次 WAV 供下载")).toBeVisible();
		await expect(field).toBeFocused();
		await page.keyboard.press("Control+Alt+m");
		await expect(panel.getByText(/这一段可能没识别全/)).toBeVisible();
		await expect(field).toHaveValue("");
		await field.pressSequentially("Hi ");
		await panel.getByRole("button", { name: "插入这段文字" }).click();
		await expect(field).toHaveValue("Hi 卡号 ab123");
		await panel.getByRole("button", { name: "原文", exact: true }).click();
		await expect(field).toHaveValue("Hi 卡号 AB123");
		await composer.getByRole("button", { name: "发送", exact: true }).click();
		await expect
			.poll(() => sent)
			.toMatchObject({ text: "Hi 卡号 AB123", deliveryOrigin: { voiceInput: { composed: false } } });
		await page.evaluate(() => {
			navigator.mediaDevices.getUserMedia = async () => {
				throw new DOMException("denied", "NotAllowedError");
			};
		});
		await mic.click();
		await expect(panel.getByText(/麦克风权限被拒绝.*系统听写/)).toBeVisible();
		expect(calls).toBe(3);
		await show();
		await panel.getByRole("combobox").selectOption("openvoice");
		await expect(panel.getByText("local-model")).toBeVisible();
		await latest.click();
		await panel.getByRole("button", { name: "用所选引擎重新识别" }).click();
		await expect(panel.getByText(/无法连接识别服务/)).toBeVisible();
		await panel.getByRole("button", { name: "重试识别" }).click();
		await expect(panel.getByText(/已重新识别/)).toBeVisible();
		await expect(field).toHaveValue("");
		await open();
		await show();
		await expect(mic).toBeEnabled();
		await expect(panel.getByRole("combobox")).toHaveValue("openvoice");
		expect(calls).toBe(5);
	});
}
