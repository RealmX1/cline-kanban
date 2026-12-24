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
		let calls = 0;
		let sent: Record<string, unknown> | undefined;
		await page.route("**/api/trpc/**", async (route) => {
			const { calls: requests, isBatch } = readIsolatedRuntimeTrpcRequest(route);
			const replies = requests.map(({ input, procedure }) => {
				if (procedure === "voice.transcribe") {
					const wav = Buffer.from(String(input.audio), "base64");
					expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
					expect(wav.readUInt32LE(24)).toBe(16000);
					expect(wav.readUInt32LE(40)).toBeGreaterThan(0);
					calls++;
					return {
						result: {
							data:
								calls === 1
									? { ok: false, reason: "network" }
									: {
											ok: true,
											text: "卡号 AB123",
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
		const mic = composer.getByRole("button", { name: "开始录音" });
		await mic.click();
		await expect(composer.getByText("保留本次 WAV 供下载")).toBeVisible();
		// 给 Chrome 的合成音源留足一个音频缓冲区。
		await page.waitForTimeout(500);
		await composer.getByRole("button", { name: "停止录音" }).click();
		await expect(composer.getByText(/无法连接识别服务/)).toBeVisible();
		await open();
		await field.evaluate((element: HTMLTextAreaElement) => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(element, "开始结束");
			element.dispatchEvent(
				new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: "开始结束" }),
			);
		});
		await field.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(2, 2));
		await composer.getByRole("button", { name: "重试识别" }).click();
		await expect(field).toHaveValue("开始卡号 ab123结束");
		await expect(composer.getByText(/已校正/)).toBeVisible();
		await expect(composer.getByText("ab123 · 校对示例")).toBeVisible();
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
		await mic.click();
		await expect(composer.getByText("保留本次 WAV 供下载")).toBeVisible();
		await composer.getByRole("button", { name: "停止录音" }).click();
		await expect(composer.getByText(/这一段可能没识别全/)).toBeVisible();
		await expect(field).toHaveValue("");
		await field.pressSequentially("Hi ");
		await composer.getByRole("button", { name: "插入这段文字" }).click();
		await expect(field).toHaveValue("Hi 卡号 ab123");
		await composer.getByRole("button", { name: "原文", exact: true }).click();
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
		await expect(composer.getByText(/麦克风权限被拒绝.*系统听写/)).toBeVisible();
		expect(calls).toBe(3);
	});
}
