import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { evaluateWebE2eSandboxGuard } from "./scripts/run-web-e2e.mjs";

const sandboxGuard = evaluateWebE2eSandboxGuard(process.env);
if (!sandboxGuard.allowed) {
	throw new Error(sandboxGuard.message ?? "[web-e2e-guard] 已拦截沙箱内真实浏览器 E2E 执行。");
}

const currentDir = dirname(fileURLToPath(import.meta.url));

const webUiPort = Number(process.env.KANBAN_PLAYWRIGHT_WEB_UI_PORT ?? "4173");
const webUiBaseUrl = `http://127.0.0.1:${webUiPort}`;

export default defineConfig({
	testDir: "./tests",
	// 生产包真实服务冒烟只能由 playwright.packaged.config.ts 经隔离服务入口触发，防止日常 dev E2E 误扫。
	testIgnore: ["packaged-runtime-live-smoke.spec.ts"],
	timeout: 30_000,
	use: {
		baseURL: webUiBaseUrl,
		headless: true,
	},
	webServer: {
		command: `npm run dev -- --host 127.0.0.1 --port ${webUiPort}`,
		cwd: currentDir,
		url: webUiBaseUrl,
		reuseExistingServer: !process.env.CI && !process.env.KANBAN_PLAYWRIGHT_WEB_UI_PORT,
	},
});
