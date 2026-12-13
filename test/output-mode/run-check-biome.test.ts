import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const biomeCheck = fileURLToPath(new URL("./run-check-biome.ts", import.meta.url));
const tsxEntrypoint = import.meta.resolve("tsx");

it("keeps Biome errors and the exit status when hiding warning diagnostics", () => {
	const directory = mkdtempSync(join(tmpdir(), "kanban-biome-check-output-"));
	function runCheck(mode: "compact" | "full") {
		return spawnSync(process.execPath, ["--import", tsxEntrypoint, biomeCheck], {
			cwd: directory,
			encoding: "utf8",
			env: { HOME: directory, PATH: process.env.PATH, KANBAN_TEST_OUTPUT: mode },
		});
	}

	try {
		writeFileSync(
			join(directory, "biome.json"),
			JSON.stringify({ linter: { rules: { style: { noNonNullAssertion: "warn" } } } }, null, "\t") + "\n",
		);
		const file = join(directory, "probe.ts");
		writeFileSync(file, "export const read = (input?: string) => input!;\n");
		const full = runCheck("full");
		expect(full.status, full.stderr).toBe(0);
		expect(full.stderr).toContain("noNonNullAssertion");

		const compact = runCheck("compact");
		expect(compact.status, compact.stderr).toBe(0);
		expect(compact.stdout).toContain("Checked");
		expect(compact.stderr).toBe("");

		writeFileSync(file, "export const result={value:1}\n");
		const formatError = runCheck("compact");
		expect(formatError.status, formatError.stderr).toBe(1);
		expect(formatError.stderr).toContain("probe.ts format");

		// 定向目标模式：仅检查指定文件并通过 `--` 传参，未匹配扩展名由 `--no-errors-on-unmatched` 放行
		const cleanFile = join(directory, "clean.ts");
		writeFileSync(cleanFile, "export const clean = 1;\n");
		const scopedClean = spawnSync(
			process.execPath,
			["--import", tsxEntrypoint, biomeCheck, "--", "clean.ts", "README.md"],
			{
				cwd: directory,
				encoding: "utf8",
				env: { HOME: directory, PATH: process.env.PATH, KANBAN_TEST_OUTPUT: "compact" },
			},
		);
		expect(scopedClean.status, scopedClean.stderr).toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
