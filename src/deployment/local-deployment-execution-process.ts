import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { lockedFileSystem } from "../fs/locked-file-system";
import type { LocalDeploymentCommandRunner } from "./local-deployment-execution";

import {
	type LocalDeploymentExecutionRecord,
	type LocalDeploymentObservation,
	type LocalDeploymentStageCommand,
	localDeploymentCommandOriginalSchema,
} from "./local-deployment-execution-contract";

export async function commandOriginalProvesProcessWasNotStarted(
	directory: string,
	record: LocalDeploymentExecutionRecord,
	stage: LocalDeploymentStageCommand,
	attempt: LocalDeploymentObservation,
): Promise<boolean> {
	const expectedOutputDirectory = join(
		resolve(directory),
		"stage-command-originals",
		stage.stage,
		`attempt-${attempt.attemptNumber}`,
	);
	if (attempt.commandOutputDirectory !== expectedOutputDirectory) return false;
	try {
		const originalPath = join(expectedOutputDirectory, "command-result.json");
		if (
			(await realpath(expectedOutputDirectory)) !==
				join(
					await realpath(directory),
					"stage-command-originals",
					stage.stage,
					`attempt-${attempt.attemptNumber}`,
				) ||
			!(await lstat(originalPath)).isFile()
		)
			return false;
		const parsed = localDeploymentCommandOriginalSchema.safeParse(JSON.parse(await readFile(originalPath, "utf8")));
		if (!parsed.success) return false;
		const original = parsed.data;
		if (
			original.processWasStarted !== false ||
			original.processId !== null ||
			original.exitCode !== null ||
			original.cwd !== record.manifest.sourceCheckoutPath ||
			original.command.length !== stage.command.length ||
			!original.command.every((argument, index) => argument === stage.command[index]) ||
			original.finishedAtEpochMs < original.startedAtEpochMs
		)
			return false;
		const identity = original.attemptIdentity;
		// 旧版原件以规范尝试目录与意图之后的原生时间绑定；新版另核对执行、阶段和尝试身份。
		return identity
			? identity.executionId === record.manifest.executionId &&
					identity.stage === stage.stage &&
					identity.attemptNumber === attempt.attemptNumber &&
					identity.commandOutputDirectory === expectedOutputDirectory
			: original.startedAtEpochMs >= attempt.observedAtEpochMs;
	} catch {
		return false;
	}
}

// 原文完整落盘；超出核验预算的正文保留未知，不截取片段冒充 JSON。
const MAXIMUM_EFFECT_VERIFICATION_JSON_BYTES = 1_048_576;
// EXPERIMENT_NODE: 按真实备份的最长无进展间隔校准超时。
const LOCAL_REDEPLOYMENT_BACKUP_NO_PROGRESS_TIMEOUT_MS = 120_000;

export const runLocalDeploymentCommandPreservingOriginalOutput: LocalDeploymentCommandRunner = async (
	command,
	context,
) => {
	const stdoutPath = join(context.commandOutputDirectory, "stdout.txt");
	const stderrPath = join(context.commandOutputDirectory, "stderr.txt");
	let stdout: FileHandle | undefined;
	let stderr: FileHandle | undefined;
	try {
		try {
			stdout = await open(stdoutPath, "wx", 0o600);
			stderr = await open(stderrPath, "wx", 0o600);
		} catch (error) {
			// 输出文件尚未打开，spawn 没有执行。调用方据此记 command_not_started，而不是未知副作用。
			return { exitCode: null, processWasStarted: false, stdout: "", stderr: String(error) };
		}
		const startedAtEpochMs = Date.now();
		let backupProgressTimedOut = false;
		const superviseBackupProgress = context.stage === "state_preservation";
		const result = await new Promise<{
			exitCode: number | null;
			signal: NodeJS.Signals | null;
			processId: number | null;
			processWasStarted: boolean;
			spawnError?: string;
		}>((resolveResult) => {
			let child: ReturnType<typeof spawn>;
			try {
				context.assertCommandMayStart();
				child = spawn(command[0], command.slice(1), {
					cwd: context.cwd,
					env: {
						...process.env,
						KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID: context.executionId,
						KANBAN_LOCAL_DEPLOYMENT_STAGE: context.stage,
						KANBAN_LOCAL_DEPLOYMENT_STAGE_ATTEMPT_NUMBER: String(context.attemptNumber),
					},
					stdio: [
						"ignore",
						stdout?.fd,
						stderr?.fd ?? "ignore",
						...(superviseBackupProgress ? ["ipc" as const] : []),
					],
				});
			} catch (error) {
				resolveResult({
					exitCode: null,
					signal: null,
					processId: null,
					processWasStarted: false,
					spawnError: String(error),
				});
				return;
			}
			let backupProgressDeadline: NodeJS.Timeout | undefined;
			if (superviseBackupProgress) {
				child.on("message", (message) => {
					if (message !== "runtime_state_backup_progress" && message !== "runtime_state_backup_finished") return;
					clearTimeout(backupProgressDeadline);
					if (message === "runtime_state_backup_progress" && !backupProgressTimedOut)
						backupProgressDeadline = setTimeout(() => {
							backupProgressTimedOut = child.kill("SIGKILL");
						}, LOCAL_REDEPLOYMENT_BACKUP_NO_PROGRESS_TIMEOUT_MS);
				});
			}
			let spawnError: string | undefined;
			child.once("error", (error) => {
				spawnError = String(error);
			});
			child.once("close", (exitCode, signal) => {
				clearTimeout(backupProgressDeadline);
				resolveResult({
					exitCode,
					signal,
					processId: child.pid ?? null,
					processWasStarted: child.pid !== undefined,
					spawnError,
				});
			});
		});
		let originalPersistError: string | undefined;
		try {
			await Promise.all([stdout.sync(), stderr.sync()]);
			await lockedFileSystem.writeJsonFileAtomic(
				join(context.commandOutputDirectory, "command-result.json"),
				{
					...result,
					...(backupProgressTimedOut ? { backupProgressTimedOut } : {}),
					command,
					cwd: context.cwd,
					attemptIdentity: {
						executionId: context.executionId,
						stage: context.stage,
						attemptNumber: context.attemptNumber,
						commandOutputDirectory: context.commandOutputDirectory,
					},
					startedAtEpochMs,
					finishedAtEpochMs: Date.now(),
				},
				{ lock: null, durable: true, fileMode: 0o600 },
			);
		} catch (error) {
			// 原件同步失败不能抹掉已经确认的启动事实；未启动则仍然返回 false，便于有界重试。
			originalPersistError = String(error);
		}
		let stdoutText = "";
		let stderrText = "";
		try {
			stdoutText =
				(await stat(stdoutPath)).size <= MAXIMUM_EFFECT_VERIFICATION_JSON_BYTES
					? await readFile(stdoutPath, "utf8")
					: "";
			stderrText =
				(await stat(stderrPath)).size <= MAXIMUM_EFFECT_VERIFICATION_JSON_BYTES
					? await readFile(stderrPath, "utf8")
					: "错误输出超过核验预算，原文已完整保存";
		} catch (error) {
			originalPersistError ??= String(error);
		}
		return {
			exitCode: result.exitCode,
			processWasStarted: result.processWasStarted,
			stdout: stdoutText,
			stderr:
				result.spawnError ??
				originalPersistError ??
				(backupProgressTimedOut ? `备份 worker 无进展，已退出。${stderrText}` : stderrText),
		};
	} finally {
		// 关闭失败也不能把已知的 spawn 结果改写为未知副作用。
		await Promise.allSettled([stdout?.close(), stderr?.close()]);
	}
};
