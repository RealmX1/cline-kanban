import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";

import type { RuntimePostDeployVerificationRun } from "../../../src/core/api-contract";
import { ensureVerificationAssetsDir } from "../../../src/deployment/verification-assets";
import {
	readVerificationExecutionAttempt,
	verificationExecutionAttemptDirectory,
} from "../../../src/deployment/verification-execution-attempt-store";
import {
	readVerificationExecutionTerminalRun,
	readVerificationSupervisorProgress,
	runVerificationScript,
} from "../../../src/deployment/verification-script-runner";
import { LockedFileSystem } from "../../../src/fs/locked-file-system";
import { prepareDarwinProcessOriginalParentGenerationProbe } from "../../../src/task-command-execution/darwin-process-original-parent-generation-probe";
import { readProcessIdentity } from "../../../src/task-command-execution/task-command-execution-supervisor";
import { waitForConditionWithinLoadSensitiveTwoTierDeadline } from "../../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { createTempDir } from "../../utilities/temp-dir";
import { cleanupIsolatedVerificationExecutionAttempts } from "./verification-execution-isolated-runtime-fixture";

// 最长链为脚本 30s + RPC 5s + 终态补证 120s，另留准备与清理余量。
describe.sequential("verification-script-runner", { timeout: 180_000 }, () => {
	let precompiledProbeSandbox: ReturnType<typeof createTempDir> | null = null;
	let precompiledProbeDirectoryPath: string | null = null;
	let sandbox: ReturnType<typeof createTempDir>;
	let descendantCleanup: (() => Promise<void>) | undefined;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;

	beforeAll(async () => {
		if (process.platform !== "darwin") return;
		precompiledProbeSandbox = createTempDir("kanban-verification-probe-cache-");
		const savedHome = process.env.HOME;
		const savedUserProfile = process.env.USERPROFILE;
		process.env.HOME = precompiledProbeSandbox.path;
		process.env.USERPROFILE = precompiledProbeSandbox.path;
		try {
			const fileSystem = await LockedFileSystem.forIsolatedTestDirectory(precompiledProbeSandbox.path);
			const probePath =
				(await prepareDarwinProcessOriginalParentGenerationProbe(fileSystem)) ??
				(await prepareDarwinProcessOriginalParentGenerationProbe(fileSystem));
			if (!probePath) throw new Error("Darwin 原生探针隔离预编译失败");
			precompiledProbeDirectoryPath = dirname(dirname(probePath));
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
			if (savedUserProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = savedUserProfile;
		}
	}, 45_000);

	afterAll(() => {
		precompiledProbeSandbox?.cleanup();
		precompiledProbeSandbox = null;
		precompiledProbeDirectoryPath = null;
	});

	beforeEach(async () => {
		sandbox = createTempDir("kanban-verification-runner-");
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = sandbox.path;
		process.env.USERPROFILE = sandbox.path;
		vi.stubEnv("CODEX_HOME", join(sandbox.path, "codex"));
		vi.stubEnv("CODEX_SQLITE_HOME", join(sandbox.path, "codex-sqlite"));
		if (precompiledProbeDirectoryPath) {
			const targetProbesRoot = join(sandbox.path, ".cline", "kanban", "darwin-owned-process-native-probes");
			mkdirSync(dirname(targetProbesRoot), { recursive: true });
			cpSync(precompiledProbeDirectoryPath, targetProbesRoot, { recursive: true });
		}
	});

	afterEach(async () => {
		try {
			try {
				await cleanupIsolatedVerificationExecutionAttempts();
			} finally {
				await descendantCleanup?.();
			}
		} finally {
			descendantCleanup = undefined;
			if (previousHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = previousHome;
			}
			if (previousUserProfile === undefined) {
				delete process.env.USERPROFILE;
			} else {
				process.env.USERPROFILE = previousUserProfile;
			}
			vi.unstubAllEnvs();
			sandbox.cleanup();
		}
	});

	const FIXED_START = "2026-06-01T00:00:00.000Z";
	const FIXED_FINISH = "2026-06-01T00:00:01.000Z";

	async function writeScript(verificationId: string, filename: string, contents: string): Promise<void> {
		const dir = await ensureVerificationAssetsDir(verificationId);
		writeFileSync(join(dir, filename), contents, "utf8");
	}

	// 直接读原件以保留查询失败诊断。公共进度 schema 会剔除这些字段。
	function describeProgress(attemptId: string | undefined) {
		if (!attemptId) return "尚未收到脚本执行回执";
		try {
			const path = join(verificationExecutionAttemptDirectory(attemptId), `supervisor-progress-${attemptId}.json`);
			const {
				launchNonce,
				status,
				timedOut,
				returncode,
				signal,
				unprovenOwnershipProcesses,
				postScriptOwnershipRecoveryBudget,
				nativeQueryFailureObservations,
			} = JSON.parse(readFileSync(path, "utf8"));
			return JSON.stringify({
				attemptId,
				launchNonce,
				status,
				timedOut,
				returncode,
				signal,
				unprovenOwnershipProcesses,
				postScriptOwnershipRecoveryBudget,
				nativeQueryFailureObservations,
			});
		} catch (error) {
			return `attempt ${attemptId} 进度不可读，${String(error)}`;
		}
	}

	async function runAndConfirm(
		context: TestContext,
		verificationId: string,
		script: Parameters<typeof runVerificationScript>[0]["script"],
		expected: "passed" | "failed" | "timed_out",
		descendantWritesPath?: string,
	) {
		let attemptId: string | undefined;
		let stopped = false;
		const diagnostics = { describeLastObservedStateForFailureMessage: () => describeProgress(attemptId) };
		async function observe() {
			const outcome = await runVerificationScript({
				verificationId,
				script,
				startedAtIso: FIXED_START,
				finishedAtIsoProvider: () => FIXED_FINISH,
			});
			attemptId = outcome.verificationExecutionAttemptId;
			if (outcome.status !== "running") {
				expect(outcome.status, describeProgress(attemptId)).toBe(expected);
				return outcome;
			}
			expect(outcome.recoveryObservation?.reason).toBe("awaiting_exit_confirmation");
			if (!attemptId) throw new Error("running 结果缺少 attempt ID");
			const attempt = await readVerificationExecutionAttempt(attemptId);
			expect(attempt.verificationExecutionAttemptId).toBe(attemptId);
			expect(attempt.verificationId).toBe(verificationId);
			expect(attempt.postDeployVerificationTaskInstanceId).toBe(outcome.postDeployVerificationTaskInstanceId);
			const receipt: { run?: RuntimePostDeployVerificationRun | null } = {};
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				context,
				{
					waitedForDescription: `验证脚本同一次执行 ${attemptId} 的终结回执`,
					softDeadlineMsExpectedOnUncontendedHost: 30_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 120_000,
				},
				async () => {
					if (stopped) throw new Error("后代就绪等待已失败");
					receipt.run = await readVerificationExecutionTerminalRun(
						await readVerificationExecutionAttempt(attempt.verificationExecutionAttemptId),
						() => FIXED_FINISH,
					);
					return receipt.run !== null;
				},
				diagnostics,
			);
			const { run } = receipt;
			if (!run) throw new Error("缺少终结回执");
			expect(run.status, describeProgress(attemptId)).toBe(expected);
			expect(run.verificationExecutionAttemptId).toBe(attemptId);
			if (expected === "timed_out") {
				expect(await readVerificationSupervisorProgress(attempt)).toMatchObject({
					status: "cancelled",
					timedOut: true,
				});
			}
			return run;
		}
		if (!descendantWritesPath) return observe();
		// 任一侧失败即中止另一侧轮询，等在途观察结束后才能恢复 HOME 并清理测试目录。
		const observation = observe().finally(() => {
			stopped = true;
		});
		const readiness = waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "验证脚本后代首次写入",
				softDeadlineMsExpectedOnUncontendedHost: 25_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 100_000,
			},
			() => {
				if (existsSync(descendantWritesPath)) return true;
				if (stopped) throw new Error(`验证执行已终结但后代未写入，${describeProgress(attemptId)}`);
				return false;
			},
			diagnostics,
		);
		try {
			const [outcome] = await Promise.all([observation, readiness]);
			return outcome;
		} catch (error) {
			stopped = true;
			await Promise.allSettled([observation, readiness]);
			throw error;
		}
	}

	async function confirmDescendantStopped(descendantPidPath: string) {
		const descendantPid = Number(readFileSync(descendantPidPath, "utf8"));
		expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
		expect(await readProcessIdentity(descendantPid)).toBeNull();
	}

	async function cleanupDescendant(descendantPidPath: string, descendantWritesPath: string) {
		if (!existsSync(descendantPidPath)) return;
		const pid = Number(readFileSync(descendantPidPath, "utf8"));
		if (!Number.isSafeInteger(pid) || pid <= 0) return;
		// PID 可能已复用，只清理命令行仍指向本次隔离写入路径的后代。
		if ((await readProcessIdentity(pid))?.startAndCommand.includes(descendantWritesPath)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
	}

	it("exit 0 → passed，捕获 stdout，注入 KANBAN_VERIFICATION_ID", async (context) => {
		const verificationId = randomUUID();
		await writeScript(verificationId, "run.sh", 'echo "hello from $KANBAN_VERIFICATION_ID"\nexit 0\n');

		const outcome = await runAndConfirm(
			context,
			verificationId,
			{ entrypoint: "run.sh", interpreter: "bash", timeoutMs: 30_000 },
			"passed",
		);

		expect(outcome.status).toBe("passed");
		expect(outcome.exitCode).toBe(0);
		expect(outcome.outputExcerpt).toContain(verificationId);
		expect(outcome.startedAtIso).toBe(FIXED_START);
		expect(outcome.finishedAtIso).toBe(FIXED_FINISH);
	});

	it("exit 非 0 → failed，捕获 stderr", async (context) => {
		const verificationId = randomUUID();
		await writeScript(verificationId, "run.sh", 'echo "boom" 1>&2\nexit 3\n');

		const outcome = await runAndConfirm(
			context,
			verificationId,
			{ entrypoint: "run.sh", interpreter: "bash", timeoutMs: 30_000 },
			"failed",
		);

		expect(outcome.status).toBe("failed");
		expect(outcome.exitCode).toBe(3);
		expect(outcome.outputExcerpt).toContain("boom");
	});

	it("超过 timeout → timed_out", async (context) => {
		const verificationId = randomUUID();
		const scriptStartedPath = join(sandbox.path, "short-timeout-script-started.txt");
		await writeScript(
			verificationId,
			"run.js",
			`require('node:fs').writeFileSync(${JSON.stringify(scriptStartedPath)},'started');setInterval(()=>{},1000)`,
		);

		await runAndConfirm(
			context,
			verificationId,
			{ entrypoint: "run.js", interpreter: "node", timeoutMs: 15_000 },
			"timed_out",
		);

		expect(readFileSync(scriptStartedPath, "utf8")).toBe("started");
	});

	it("超时返回前确认孙进程停止写入", async (context) => {
		const verificationId = randomUUID();
		const descendantPidPath = join(sandbox.path, "verification-descendant-pid.txt");
		const descendantWritesPath = join(sandbox.path, "verification-descendant-writes.txt");
		const descendantSource = `const fs=require('node:fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(descendantWritesPath)},'x'),20)`;
		await writeScript(
			verificationId,
			"run.js",
			`const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendantSource)}],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(descendantPidPath)},String(child.pid));setInterval(()=>{},1000)`,
		);
		descendantCleanup = () => cleanupDescendant(descendantPidPath, descendantWritesPath);
		await runAndConfirm(
			context,
			verificationId,
			{ entrypoint: "run.js", interpreter: "node", timeoutMs: 15_000 },
			"timed_out",
			descendantWritesPath,
		);
		await confirmDescendantStopped(descendantPidPath);
		const writesAfterConfirmedExit = readFileSync(descendantWritesPath, "utf8");
		await delay(200);
		expect(readFileSync(descendantWritesPath, "utf8")).toBe(writesAfterConfirmedExit);
	});

	it("快速双重脱组的孙进程在超时后停止写入", async (context) => {
		const verificationId = randomUUID();
		const descendantPidPath = join(sandbox.path, "detached-verification-descendant-pid.txt");
		const descendantWritesPath = join(sandbox.path, "detached-verification-descendant-writes.txt");
		const descendantSource = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(descendantPidPath)},String(process.pid));setInterval(()=>fs.appendFileSync(${JSON.stringify(descendantWritesPath)},'x'),20)`;
		const intermediateSource = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendantSource)}],{detached:true,stdio:'ignore'}).unref()`;
		await writeScript(
			verificationId,
			"run.js",
			`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(intermediateSource)}],{detached:true,stdio:'ignore'}).unref()`,
		);
		descendantCleanup = () => cleanupDescendant(descendantPidPath, descendantWritesPath);
		await runAndConfirm(
			context,
			verificationId,
			{ entrypoint: "run.js", interpreter: "node", timeoutMs: 15_000 },
			"timed_out",
			descendantWritesPath,
		);
		await confirmDescendantStopped(descendantPidPath);
		const writesAfterConfirmedExit = readFileSync(descendantWritesPath, "utf8");
		await delay(200);
		expect(readFileSync(descendantWritesPath, "utf8")).toBe(writesAfterConfirmedExit);
	});

	it("node 解释器运行 .js 入口", async (context) => {
		const verificationId = randomUUID();
		await writeScript(verificationId, "run.js", 'console.log("from node"); process.exit(0);\n');

		const outcome = await runAndConfirm(
			context,
			verificationId,
			{ entrypoint: "run.js", interpreter: "node", timeoutMs: 30_000 },
			"passed",
		);

		expect(outcome.status).toBe("passed");
		expect(outcome.outputExcerpt).toContain("from node");
	});

	it("entrypoint 相对路径逃逸（../）→ errored 且不执行脚本", async () => {
		const verificationId = randomUUID();
		// 确保资产目录存在（护栏在其后按 realpath 判定），并在资产目录之外放一个会留痕的脚本。
		const assetsDir = await ensureVerificationAssetsDir(verificationId);
		const escapeMarkerPath = join(sandbox.path, "escape-executed.marker");
		writeFileSync(join(assetsDir, "..", "outside.sh"), `touch "${escapeMarkerPath}"\nexit 0\n`, "utf8");

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: "../outside.sh", interpreter: "bash", timeoutMs: 10000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

		expect(outcome.status).toBe("errored");
		expect(outcome.exitCode).toBeNull();
		expect(outcome.outputExcerpt).toContain("entrypoint 校验失败");
		expect(existsSync(escapeMarkerPath)).toBe(false);
	});

	it("entrypoint 绝对路径 → errored 且不执行脚本", async () => {
		const verificationId = randomUUID();
		await ensureVerificationAssetsDir(verificationId);
		const absoluteScriptPath = join(sandbox.path, "absolute-outside.sh");
		const escapeMarkerPath = join(sandbox.path, "absolute-executed.marker");
		writeFileSync(absoluteScriptPath, `touch "${escapeMarkerPath}"\nexit 0\n`, "utf8");

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: absoluteScriptPath, interpreter: "bash", timeoutMs: 10000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

		expect(outcome.status).toBe("errored");
		expect(outcome.outputExcerpt).toContain("不允许绝对路径");
		expect(existsSync(escapeMarkerPath)).toBe(false);
	});

	it("entrypoint 为指向资产目录外的 symlink → errored 且不执行脚本", async () => {
		const verificationId = randomUUID();
		const assetsDir = await ensureVerificationAssetsDir(verificationId);
		const outsideScriptPath = join(sandbox.path, "symlink-target-outside.sh");
		const escapeMarkerPath = join(sandbox.path, "symlink-executed.marker");
		writeFileSync(outsideScriptPath, `touch "${escapeMarkerPath}"\nexit 0\n`, "utf8");
		symlinkSync(outsideScriptPath, join(assetsDir, "run.sh"));

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: "run.sh", interpreter: "bash", timeoutMs: 30_000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

		expect(outcome.status).toBe("errored");
		expect(outcome.outputExcerpt).toContain("越界");
		expect(existsSync(escapeMarkerPath)).toBe(false);
	});

	it("高输出脚本：运行期缓冲被裁剪，摘录仍保留尾部且总长有界", async (context) => {
		const verificationId = randomUUID();
		// 输出远超运行期缓冲上限（2×4000），末尾输出一个可断言的哨兵行。
		await writeScript(
			verificationId,
			"run.sh",
			'for i in $(seq 1 2000); do echo "line-$i-padding-padding-padding-padding"; done\necho "FINAL-TAIL-SENTINEL"\nexit 0\n',
		);

		const outcome = await runAndConfirm(
			context,
			verificationId,
			{ entrypoint: "run.sh", interpreter: "bash", timeoutMs: 30_000 },
			"passed",
		);

		expect(outcome.status).toBe("passed");
		expect(outcome.outputExcerpt).toContain("已截断");
		expect(outcome.outputExcerpt).toContain("FINAL-TAIL-SENTINEL");
		// 摘录 = 截断标记行 + 尾部 4000 字符，总长必然远小于原始输出。
		expect(outcome.outputExcerpt.length).toBeLessThan(4200);
	});
});
