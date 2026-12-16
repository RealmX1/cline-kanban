import { defineConfig } from "@playwright/test";
import { evaluateWebE2eSandboxGuard } from "./scripts/run-web-e2e.mjs";

const sandboxGuard = evaluateWebE2eSandboxGuard(process.env);
if (!sandboxGuard.allowed) {
	throw new Error(sandboxGuard.message ?? "当前环境禁止运行 Playwright 生产包浏览器验收。");
}

const layer = process.env.KANBAN_PACKAGED_ACCEPTANCE_LAYER === "live" ? "live" : "mock";
const baseURL = process.env.KANBAN_PACKAGED_ACCEPTANCE_BASE_URL?.trim();
if (!baseURL) {
	throw new Error("缺少环境变量 KANBAN_PACKAGED_ACCEPTANCE_BASE_URL（禁止回落到 Vite dev server）");
}
const outputDir = process.env.KANBAN_PACKAGED_ACCEPTANCE_OUTPUT_DIR?.trim() || "test-results/packaged-acceptance";
const reportFile = process.env.KANBAN_PACKAGED_ACCEPTANCE_REPORT_FILE?.trim();

export default defineConfig({
	testDir: "./tests",
	testMatch: layer === "live" ? "packaged-runtime-live-smoke.spec.ts" : "initial-board-snapshot-recovery.spec.ts",
	forbidOnly: true,
	fullyParallel: false,
	workers: 1,
	retries: 0,
	timeout: 20_000,
	outputDir,
	reporter: reportFile ? [["json", { outputFile: reportFile }]] : [["json"]],
	use: {
		baseURL,
		headless: true,
		screenshot: "only-on-failure",
		trace: "off",
	},
});
