import { spawn } from "node:child_process";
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

const VERIFICATION_TIMEOUT_MS = 150_000;
const SIGKILL_ESCALATION_MS = 4_000;

export async function runAgentCommandUsageAnalysisVerificationClass(verificationClass: string): Promise<void> {
	const isolatedHome = mkdtempSync(join(tmpdir(), "agent-command-analysis-home-"));
	try {
		const result = await new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
			stdout: string;
			stderr: string;
			timedOut: boolean;
			spawnError?: Error;
		}>((resolvePromise) => {
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			let settled = false;
			let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

			// 保持与父 Vitest worker / 列车阶段同一进程组（不设 detached），确保列车取消或孤儿进程组回收可直接终止 Python 子树。
			const child = spawn("python3", ["-B", verificationScript, verificationClass], {
				stdio: ["ignore", "pipe", "pipe"],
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

			const terminateChildGracefully = () => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				try {
					child.kill("SIGTERM");
				} catch {
					// 子进程已退出
				}
				if (!killEscalationTimer) {
					killEscalationTimer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							try {
								child.kill("SIGKILL");
							} catch {
								// 子进程已退出
							}
						}
					}, SIGKILL_ESCALATION_MS);
				}
			};

			const onParentTermination = () => {
				terminateChildGracefully();
			};
			process.once("SIGTERM", onParentTermination);
			process.once("SIGINT", onParentTermination);

			const clearTimersAndListeners = () => {
				clearTimeout(timeoutTimer);
				if (killEscalationTimer) {
					clearTimeout(killEscalationTimer);
					killEscalationTimer = null;
				}
				process.removeListener("SIGTERM", onParentTermination);
				process.removeListener("SIGINT", onParentTermination);
			};

			const timeoutTimer = setTimeout(() => {
				timedOut = true;
				terminateChildGracefully();
			}, VERIFICATION_TIMEOUT_MS);

			child.stdout?.on("data", (chunk: Buffer) => {
				stdout += chunk.toString("utf8");
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
			});
			child.once("error", (spawnError) => {
				if (settled) return;
				settled = true;
				clearTimersAndListeners();
				resolvePromise({ code: null, signal: null, stdout, stderr, timedOut, spawnError });
			});
			child.once("close", (code, signal) => {
				if (settled) return;
				settled = true;
				clearTimersAndListeners();
				resolvePromise({ code, signal, stdout, stderr, timedOut });
			});
		});

		expect(result.spawnError).toBeUndefined();
		expect(result.timedOut, `python3 ${verificationClass} timed out\n${result.stdout}\n${result.stderr}`).toBe(false);
		expect(result.code, `signal=${result.signal ?? "none"}\n${result.stdout}\n${result.stderr}`).toBe(0);
	} finally {
		rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}
