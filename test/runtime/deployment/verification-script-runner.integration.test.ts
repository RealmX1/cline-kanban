import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureVerificationAssetsDir } from "../../../src/deployment/verification-assets";
import { readVerificationExecutionAttempt } from "../../../src/deployment/verification-execution-attempt-store";
import {
	readVerificationExecutionTerminalRun,
	readVerificationSupervisorProgress,
	runVerificationScript,
} from "../../../src/deployment/verification-script-runner";
import { LockedFileSystem } from "../../../src/fs/locked-file-system";
import { prepareDarwinProcessOriginalParentGenerationProbe } from "../../../src/task-command-execution/darwin-process-original-parent-generation-probe";
import { readProcessIdentity } from "../../../src/task-command-execution/task-command-execution-supervisor";
import { createTempDir } from "../../utilities/temp-dir";
import { cleanupIsolatedVerificationExecutionAttempts } from "./verification-execution-isolated-runtime-fixture";

describe.sequential("verification-script-runner", { timeout: 90_000 }, () => {
	let precompiledProbeSandbox: ReturnType<typeof createTempDir> | null = null;
	let precompiledProbeDirectoryPath: string | null = null;
	let sandbox: ReturnType<typeof createTempDir>;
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
		await cleanupIsolatedVerificationExecutionAttempts();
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
	});

	const FIXED_START = "2026-06-01T00:00:00.000Z";
	const FIXED_FINISH = "2026-06-01T00:00:01.000Z";

	async function writeScript(verificationId: string, filename: string, contents: string): Promise<void> {
		const dir = await ensureVerificationAssetsDir(verificationId);
		writeFileSync(join(dir, filename), contents, "utf8");
	}

	async function waitForDescendantWritesAndOutcome(
		descendantWritesPath: string,
		pendingOutcome: ReturnType<typeof runVerificationScript>,
	) {
		const [readiness, outcome] = await Promise.allSettled([
			vi.waitFor(() => expect(existsSync(descendantWritesPath)).toBe(true), { timeout: 25_000 }),
			pendingOutcome,
		]);
		if (outcome.status === "rejected") throw outcome.reason;
		if (readiness.status === "rejected") {
			throw new Error(`后代未写入；outcome=${JSON.stringify(outcome.value)}`, { cause: readiness.reason });
		}
		return outcome.value;
	}

	async function confirmTimedOutAfterOutcome(outcome: Awaited<ReturnType<typeof runVerificationScript>>) {
		if (outcome.status === "running") {
			expect(outcome.recoveryObservation?.reason).toBe("awaiting_exit_confirmation");
			const attemptId = outcome.verificationExecutionAttemptId;
			if (!attemptId) throw new Error("running 结果缺少 attempt ID");
			const attempt = await readVerificationExecutionAttempt(attemptId);
			await vi.waitFor(
				async () => {
					const progress = await readVerificationSupervisorProgress(attempt);
					expect(progress?.status).toBe("cancelled");
					expect(progress?.timedOut).toBe(true);
				},
				{ timeout: 30_000 },
			);
			const terminal = await readVerificationExecutionTerminalRun(
				await readVerificationExecutionAttempt(attemptId),
				() => FIXED_FINISH,
			);
			expect(terminal?.status).toBe("timed_out");
		} else {
			expect(outcome.status).toBe("timed_out");
		}
	}

	async function confirmDescendantStoppedAfterOutcome(
		outcome: Awaited<ReturnType<typeof runVerificationScript>>,
		descendantPidPath: string,
	) {
		await confirmTimedOutAfterOutcome(outcome);
		const descendantPid = Number(readFileSync(descendantPidPath, "utf8"));
		expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
		expect(await readProcessIdentity(descendantPid)).toBeNull();
	}

	it("exit 0 → passed，捕获 stdout，注入 KANBAN_VERIFICATION_ID", async () => {
		const verificationId = randomUUID();
		await writeScript(verificationId, "run.sh", 'echo "hello from $KANBAN_VERIFICATION_ID"\nexit 0\n');

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: "run.sh", interpreter: "bash", timeoutMs: 30_000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

		expect(outcome.status).toBe("passed");
		expect(outcome.exitCode).toBe(0);
		expect(outcome.outputExcerpt).toContain(verificationId);
		expect(outcome.startedAtIso).toBe(FIXED_START);
		expect(outcome.finishedAtIso).toBe(FIXED_FINISH);
	});

	it("exit 非 0 → failed，捕获 stderr", async () => {
		const verificationId = randomUUID();
		await writeScript(verificationId, "run.sh", 'echo "boom" 1>&2\nexit 3\n');

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: "run.sh", interpreter: "bash", timeoutMs: 30_000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

		expect(outcome.status).toBe("failed");
		expect(outcome.exitCode).toBe(3);
		expect(outcome.outputExcerpt).toContain("boom");
	});

	it("超过 timeout → timed_out", async () => {
		const verificationId = randomUUID();
		const scriptStartedPath = join(sandbox.path, "short-timeout-script-started.txt");
		await writeScript(
			verificationId,
			"run.js",
			`require('node:fs').writeFileSync(${JSON.stringify(scriptStartedPath)},'started');setInterval(()=>{},1000)`,
		);

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: "run.js", interpreter: "node", timeoutMs: 15_000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

		await confirmTimedOutAfterOutcome(outcome);
		expect(readFileSync(scriptStartedPath, "utf8")).toBe("started");
	});

	it("超时返回前确认孙进程停止写入", async () => {
		const verificationId = randomUUID();
		const descendantPidPath = join(sandbox.path, "verification-descendant-pid.txt");
		const descendantWritesPath = join(sandbox.path, "verification-descendant-writes.txt");
		const descendantSource = `const fs=require('node:fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(descendantWritesPath)},'x'),20)`;
		await writeScript(
			verificationId,
			"run.js",
			`const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendantSource)}],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(descendantPidPath)},String(child.pid));setInterval(()=>{},1000)`,
		);
		try {
			const pendingOutcome = runVerificationScript({
				verificationId,
				script: { entrypoint: "run.js", interpreter: "node", timeoutMs: 15_000 },
				startedAtIso: FIXED_START,
				finishedAtIsoProvider: () => FIXED_FINISH,
			});
			const outcome = await waitForDescendantWritesAndOutcome(descendantWritesPath, pendingOutcome);
			await confirmDescendantStoppedAfterOutcome(outcome, descendantPidPath);
			const writesAfterConfirmedExit = readFileSync(descendantWritesPath, "utf8");
			await delay(200);
			expect(readFileSync(descendantWritesPath, "utf8")).toBe(writesAfterConfirmedExit);
		} finally {
			if (existsSync(descendantPidPath)) {
				try {
					process.kill(Number(readFileSync(descendantPidPath, "utf8")), "SIGKILL");
				} catch {
					// 孙进程已由监督者确认退出。
				}
			}
		}
	});

	it("快速双重脱组的孙进程在超时后停止写入", async () => {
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
		try {
			const pendingOutcome = runVerificationScript({
				verificationId,
				script: { entrypoint: "run.js", interpreter: "node", timeoutMs: 15_000 },
				startedAtIso: FIXED_START,
				finishedAtIsoProvider: () => FIXED_FINISH,
			});
			// 两级脱组也包含进程冷启动；先观察目标后代，再核对超时后的停止写入。
			const outcome = await waitForDescendantWritesAndOutcome(descendantWritesPath, pendingOutcome);
			await confirmDescendantStoppedAfterOutcome(outcome, descendantPidPath);
			const writesAfterConfirmedExit = readFileSync(descendantWritesPath, "utf8");
			await delay(200);
			expect(readFileSync(descendantWritesPath, "utf8")).toBe(writesAfterConfirmedExit);
		} finally {
			if (existsSync(descendantPidPath)) {
				try {
					process.kill(Number(readFileSync(descendantPidPath, "utf8")), "SIGKILL");
				} catch {
					/* 已确认退出。 */
				}
			}
		}
	});

	it("node 解释器运行 .js 入口", async () => {
		const verificationId = randomUUID();
		await writeScript(verificationId, "run.js", 'console.log("from node"); process.exit(0);\n');

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: "run.js", interpreter: "node", timeoutMs: 30_000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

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

	it("高输出脚本：运行期缓冲被裁剪，摘录仍保留尾部且总长有界", async () => {
		const verificationId = randomUUID();
		// 输出远超运行期缓冲上限（2×4000），末尾输出一个可断言的哨兵行。
		await writeScript(
			verificationId,
			"run.sh",
			'for i in $(seq 1 2000); do echo "line-$i-padding-padding-padding-padding"; done\necho "FINAL-TAIL-SENTINEL"\nexit 0\n',
		);

		const outcome = await runVerificationScript({
			verificationId,
			script: { entrypoint: "run.sh", interpreter: "bash", timeoutMs: 30_000 },
			startedAtIso: FIXED_START,
			finishedAtIsoProvider: () => FIXED_FINISH,
		});

		expect(outcome.status).toBe("passed");
		expect(outcome.outputExcerpt).toContain("已截断");
		expect(outcome.outputExcerpt).toContain("FINAL-TAIL-SENTINEL");
		// 摘录 = 截断标记行 + 尾部 4000 字符，总长必然远小于原始输出。
		expect(outcome.outputExcerpt.length).toBeLessThan(4200);
	});
});
