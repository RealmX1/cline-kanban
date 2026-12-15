import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { evaluateWebE2eSandboxGuard } from "../../web-ui/scripts/run-web-e2e.mjs";
import { nodeScriptHeader } from "../utilities/node-script-header";

const runWebE2eScriptPath = fileURLToPath(new URL("../../web-ui/scripts/run-web-e2e.mjs", import.meta.url));
const webUiDirectoryPath = realpathSync(fileURLToPath(new URL("../../web-ui", import.meta.url)));
const playwrightConfigPath = fileURLToPath(new URL("../../web-ui/playwright.config.ts", import.meta.url));

function createMinimalEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		TMPDIR: process.env.TMPDIR,
		SystemRoot: process.env.SystemRoot,
	};
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

describe("web-ui e2e 沙箱与审核席硬拦截护栏", () => {
	it("作为模块导入 evaluateWebE2eSandboxGuard 不会触发 main()，并准确判定四种环境", () => {
		expect(evaluateWebE2eSandboxGuard({})).toEqual({ allowed: true, reasonCode: null, message: null });
		expect(evaluateWebE2eSandboxGuard({ KANBAN_RVF_REVIEWER_SESSION: "1" })).toMatchObject({
			allowed: false,
			reasonCode: "rvf_reviewer_session",
		});
		expect(evaluateWebE2eSandboxGuard({ CODEX_SANDBOX: "seatbelt" })).toMatchObject({
			allowed: false,
			reasonCode: "codex_seatbelt_sandbox",
		});
		expect(evaluateWebE2eSandboxGuard({ CODEX_SANDBOX_NETWORK_DISABLED: "1" })).toMatchObject({
			allowed: false,
			reasonCode: "codex_sandbox_network_disabled",
		});
	});

	it("在 RVF 审核席、Codex Seatbelt 沙箱或断网沙箱中 fail-closed 拦截，绝不拉起 playwright", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "web-e2e-guard-"));
		onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }));
		const markerPath = join(tempDir, "playwright-invoked.txt");
		const fakePlaywrightPath = join(tempDir, "fake-playwright.mjs");
		writeFileSync(
			fakePlaywrightPath,
			`${nodeScriptHeader()}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, JSON.stringify(process.argv.slice(2)));\n`,
		);
		chmodSync(fakePlaywrightPath, 0o755);

		const blockedCases: Array<{ label: string; env: Record<string, string>; expectedMessage: string }> = [
			{
				label: "RVF 审核席",
				env: { KANBAN_RVF_REVIEWER_SESSION: "1" },
				expectedMessage: "KANBAN_RVF_REVIEWER_SESSION=1",
			},
			{
				label: "Codex Seatbelt 沙箱",
				env: { CODEX_SANDBOX: "seatbelt" },
				expectedMessage: "CODEX_SANDBOX=seatbelt",
			},
			{
				label: "Codex 断网沙箱",
				env: { CODEX_SANDBOX_NETWORK_DISABLED: "1" },
				expectedMessage: "CODEX_SANDBOX_NETWORK_DISABLED=1",
			},
		];

		for (const testCase of blockedCases) {
			const completed = spawnSync(process.execPath, [runWebE2eScriptPath, "tests/smoke.spec.ts"], {
				env: createMinimalEnv({
					...testCase.env,
					KANBAN_WEB_E2E_PLAYWRIGHT_BIN: fakePlaywrightPath,
				}),
				encoding: "utf8",
			});
			expect(completed.status, testCase.label).toBe(2);
			expect(completed.stderr, testCase.label).toContain(testCase.expectedMessage);
		}

		expect(() => readFileSync(markerPath, "utf8")).toThrow();
	});

	it("在沙箱外支持无前导 --、带前导 --、空参数调用，固定 cwd 为 web-ui 并透传非零退出码", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "web-e2e-pass-"));
		onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }));
		const markerPath = join(tempDir, "playwright-call.json");
		const fakePlaywrightPath = join(tempDir, "fake-playwright.mjs");
		writeFileSync(
			fakePlaywrightPath,
			`${nodeScriptHeader()}\nimport { realpathSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ args: process.argv.slice(2), cwd: realpathSync(process.cwd()) }));\nif (process.env.FAKE_PLAYWRIGHT_EXIT_CODE) process.exit(Number(process.env.FAKE_PLAYWRIGHT_EXIT_CODE));\n`,
		);
		chmodSync(fakePlaywrightPath, 0o755);

		const directNpmStyle = spawnSync(process.execPath, [runWebE2eScriptPath, "--workers=1", "tests/smoke.spec.ts"], {
			cwd: tempDir,
			env: createMinimalEnv({ KANBAN_WEB_E2E_PLAYWRIGHT_BIN: fakePlaywrightPath }),
			encoding: "utf8",
		});
		expect(directNpmStyle.status).toBe(0);
		expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
			args: ["test", "--workers=1", "tests/smoke.spec.ts"],
			cwd: webUiDirectoryPath,
		});

		const leadingDashDash = spawnSync(process.execPath, [runWebE2eScriptPath, "--", "tests/smoke.spec.ts"], {
			cwd: tempDir,
			env: createMinimalEnv({ KANBAN_WEB_E2E_PLAYWRIGHT_BIN: fakePlaywrightPath }),
			encoding: "utf8",
		});
		expect(leadingDashDash.status).toBe(0);
		expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
			args: ["test", "tests/smoke.spec.ts"],
			cwd: webUiDirectoryPath,
		});

		const emptyArgsWithFailure = spawnSync(process.execPath, [runWebE2eScriptPath], {
			cwd: tempDir,
			env: createMinimalEnv({
				KANBAN_WEB_E2E_PLAYWRIGHT_BIN: fakePlaywrightPath,
				FAKE_PLAYWRIGHT_EXIT_CODE: "17",
			}),
			encoding: "utf8",
		});
		expect(emptyArgsWithFailure.status).toBe(17);
		expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
			args: ["test"],
			cwd: webUiDirectoryPath,
		});
	});

	it("直接加载 web-ui/playwright.config.ts 在沙箱或审核席下同样 fail-closed 抛错", () => {
		const completed = spawnSync(
			process.execPath,
			["--import", "tsx", "-e", `import(${JSON.stringify(playwrightConfigPath)})`],
			{
				cwd: webUiDirectoryPath,
				env: createMinimalEnv({ CODEX_SANDBOX: "seatbelt" }),
				encoding: "utf8",
			},
		);
		expect(completed.status).not.toBe(0);
		expect(completed.stderr).toContain("CODEX_SANDBOX=seatbelt");
	});
});
