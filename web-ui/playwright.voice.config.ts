import { defineConfig } from "@playwright/test";
import cockpit from "./playwright.cockpit.config";

export default defineConfig({
	...cockpit,
	testMatch: ["voice.spec.ts", "cockpit.spec.ts"],
	grep: /语音草稿、重试|全局语音/u,
	use: { ...cockpit.use, channel: "chrome" },
	outputDir: "test-results/voice",
});
