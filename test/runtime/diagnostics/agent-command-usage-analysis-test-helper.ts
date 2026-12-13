import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

const verificationScript = fileURLToPath(
	new URL(
		"../../fixtures/agent-command-usage-analysis/verify_declared_execution_record_analysis_and_reporting.py",
		import.meta.url,
	),
);

export function runAgentCommandUsageAnalysisVerificationClass(verificationClass: string): void {
	const isolatedHome = mkdtempSync(join(tmpdir(), "agent-command-analysis-home-"));
	try {
		const result = spawnSync("python3", ["-B", verificationScript, verificationClass], {
			encoding: "utf8",
			timeout: 150_000,
			killSignal: "SIGKILL",
			env: {
				PATH: process.env.PATH,
				SystemRoot: process.env.SystemRoot,
				HOME: isolatedHome,
				USERPROFILE: isolatedHome,
				CODEX_HOME: join(isolatedHome, "codex-configuration"),
				CODEX_SQLITE_HOME: join(isolatedHome, "codex-storage"),
				TMPDIR: isolatedHome,
				TEMP: isolatedHome,
				PYTHONUTF8: "1",
			},
		});
		expect(result.error).toBeUndefined();
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	} finally {
		rmSync(isolatedHome, { recursive: true, force: true });
	}
}
