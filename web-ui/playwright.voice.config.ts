import { defineConfig } from "@playwright/test";
import cockpit from "./playwright.cockpit.config";

export default defineConfig({
	...cockpit,
	testMatch: "voice.spec.ts",
	outputDir: "test-results/voice",
});
