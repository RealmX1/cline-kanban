import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { findActiveOptInRootTestEnvironmentVariables } from "../validation-cache/shared-validation-receipt-store";
import {
	type FrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";

const TRAIN_RUN_TIMEOUT_MS = 3_600_000;
const REMEDIATION_DISPATCH_TIMEOUT_MS = 300_000;
const TRAIN_BUSY_WAIT_MS = 1_800_000;
const TRAIN_BUSY_RETRY_INTERVAL_MS = 60_000;
const STOP_POLL_INTERVAL_MS = 2_000;
const TERMINATION_GRACE_MS = 10_000;
export const MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME = "mainline-train-validation.json";
const trainScriptRelativePath = join("scripts", "run-mainline-test-train.ts");
const triggerScriptRelativePath = join("scripts", "trigger-mainline-test-train-debounced.ts");
const candidateCheckoutFlag = "--deployment-candidate-checkout";

const remediationSchema = z.object({
	status: z.string(),
	action: z.string().nullish(),
	targetTaskId: z.string().nullish(),
	reason: z.string().nullish(),
	errorSummary: z.string().nullish(),
});
export type MainlineTrainRemediation = z.infer<typeof remediationSchema>;

const validationRecordSchema = z.object({
	schemaVersion: z.literal(1),
	requestSha256: z.string(),
	candidateSourceCommit: z.string(),
	/** `concluded` 由列车得出结论；`private_validation` 表示改由部署自行执行，原因见 reason。 */
	status: z.enum(["running", "concluded", "private_validation", "environment_blocked", "stopped"]),
	reason: z.string().nullable(),
	trainRunId: z.string().nullable(),
	trainOutcome: z.enum(["passed", "failed"]).nullable(),
	remediation: remediationSchema.nullable(),
	updatedAtEpochMs: z.number(),
});
export type MainlineTrainValidationRecord = z.infer<typeof validationRecordSchema>;

export type MainlineTrainValidationResult =
	| {
			status: "concluded";
			trainRunId: string;
			trainOutcome: "passed" | "failed";
			remediation: MainlineTrainRemediation | null;
	  }
	| { status: "private_validation"; reason: string }
	| { status: "environment_blocked"; reason: string }
	| { status: "stopped" };

const trainOutputSchema = z.discriminatedUnion("outcome", [
	z.object({ outcome: z.literal("already_running") }),
	z.object({ outcome: z.literal("not_eligible"), reason: z.string() }),
	z.object({
		outcome: z.literal("environment_blocked"),
		missingHostTools: z.array(z.object({ tool: z.string(), reason: z.string() })),
	}),
	z.object({ outcome: z.enum(["passed", "already_green", "failed"]), runId: z.string(), targetCommitSha: z.string() }),
]);

export async function readMainlineTrainValidationRecord(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<MainlineTrainValidationRecord | null> {
	const parsed = validationRecordSchema.safeParse(
		await readLocalRedeploymentJson(join(directory, MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME)),
	);
	return parsed.success && parsed.data.requestSha256 === frozen.requestSha256 ? parsed.data : null;
}

/** 移除部署注入的构建、服务与执行变量；列车对未知开关会拒签根测试收据，结论就无法被部署复用。 */
export function createMainlineTrainEnvironment(
	deploymentNodeBinaryPath: string,
	sourceEnvironment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const environment = { ...sourceEnvironment };
	for (const name of [
		...findActiveOptInRootTestEnvironmentVariables(sourceEnvironment),
		"KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID",
		"KANBAN_PREVIOUS_RELEASE_WEB_ROOT",
		"KANBAN_RUNTIME_RELEASE_LAUNCHER_PATH",
		"KANBAN_SHARED_VALIDATION_RECEIPTS",
	])
		delete environment[name];
	environment.PATH = [
		...new Set([
			dirname(deploymentNodeBinaryPath),
			...(sourceEnvironment.PATH ?? "").split(delimiter).filter(Boolean),
		]),
	].join(delimiter);
	return environment;
}

async function findReasonCandidateCannotUseTrain(candidate: string): Promise<string | null> {
	const script = join(candidate, trainScriptRelativePath);
	if (!existsSync(script) || !existsSync(join(candidate, triggerScriptRelativePath)))
		return "候选源码不含主线列车入口";
	// 旧版 CLI 会忽略未知参数并改验 main 最新提交，必须先确认候选自带的脚本支持候选模式。
	if (!(await readFile(script, "utf8")).includes(candidateCheckoutFlag))
		return "候选自带的列车版本不支持验证指定部署候选";
	const policy = z
		.object({ enabled: z.boolean() })
		.safeParse(await readLocalRedeploymentJson(join(candidate, "test", "mainline-test-train-policy.json")));
	return policy.success && policy.data.enabled ? null : "主线列车未启用";
}

type CandidateScriptRun =
	| { kind: "exited"; exitCode: number | null; stdout: string; outputDirectory: string }
	| { kind: "stopped" }
	| { kind: "timed_out" };

/**
 * 以部署执行的子进程运行候选自带的脚本。执行监督器按血缘管理全部后代，
 * 因此 Stop 会连同本次启动的列车一起终止；列车收到 SIGTERM 后先回收自己的阶段进程组。
 */
async function runCandidateScript(options: {
	directory: string;
	candidate: string;
	deploymentNodeBinaryPath: string;
	name: string;
	arguments_: string[];
	timeoutMs: number;
	shouldStop: () => Promise<boolean>;
}): Promise<CandidateScriptRun> {
	const outputDirectory = join(options.directory, "mainline-train-validation", `${options.name}-${Date.now()}`);
	await mkdir(outputDirectory, { recursive: true });
	const stdout = await open(join(outputDirectory, "stdout.txt"), "wx", 0o600);
	const stderr = await open(join(outputDirectory, "stderr.txt"), "wx", 0o600);
	try {
		const child = spawn(options.deploymentNodeBinaryPath, ["--import", "tsx", ...options.arguments_], {
			cwd: options.candidate,
			env: createMainlineTrainEnvironment(options.deploymentNodeBinaryPath),
			stdio: ["ignore", stdout.fd, stderr.fd],
		});
		let exitCode: number | null | undefined;
		let spawnError: Error | null = null;
		const closed = new Promise<void>((resolve) => {
			child.once("error", (error) => {
				spawnError = error;
				resolve();
			});
			child.once("close", (code) => {
				exitCode = code;
				resolve();
			});
		});
		const deadline = Date.now() + options.timeoutMs;
		let interruptedBy: "stopped" | "timed_out" | null = null;
		while (exitCode === undefined && !spawnError) {
			await Promise.race([closed, delay(STOP_POLL_INTERVAL_MS)]);
			if (exitCode !== undefined || spawnError) break;
			if (await options.shouldStop()) interruptedBy = "stopped";
			else if (Date.now() >= deadline) interruptedBy = "timed_out";
			if (!interruptedBy) continue;
			child.kill("SIGTERM");
			await Promise.race([closed, delay(TERMINATION_GRACE_MS)]);
			if (exitCode === undefined) child.kill("SIGKILL");
			await closed;
			return { kind: interruptedBy };
		}
		if (spawnError) throw spawnError;
		await stdout.sync();
		return {
			kind: "exited",
			exitCode: exitCode ?? null,
			stdout: await readFile(join(outputDirectory, "stdout.txt"), "utf8"),
			outputDirectory,
		};
	} finally {
		await stdout.close();
		await stderr.close();
	}
}

function parseJsonOutput(stdout: string): unknown {
	try {
		return JSON.parse(stdout);
	} catch {
		return null;
	}
}

async function dispatchRemediation(
	run: (name: string, arguments_: string[], timeoutMs: number) => Promise<CandidateScriptRun>,
	frozen: FrozenLocalRedeploymentRequest,
	trainRunId: string,
): Promise<MainlineTrainRemediation> {
	const result = await run(
		"remediation",
		[
			triggerScriptRelativePath,
			"--dispatch-recorded-failure-only",
			"--reason",
			`local-redeployment-${frozen.request.executionId}`,
		],
		REMEDIATION_DISPATCH_TIMEOUT_MS,
	);
	if (result.kind !== "exited") return { status: "not_dispatched", reason: `派修未完成：${result.kind}` };
	const parsed = z
		.object({
			outcome: z.string(),
			observedBaseSha: z.string().nullish(),
			lastRunId: z.string().nullish(),
			remediationDispatch: remediationSchema.nullish(),
		})
		.safeParse(parseJsonOutput(result.stdout));
	if (!parsed.success)
		return { status: "not_dispatched", reason: `派修命令未返回可读结果，原件 ${result.outputDirectory}` };
	if (parsed.data.remediationDispatch && parsed.data.lastRunId === trainRunId) return parsed.data.remediationDispatch;
	return {
		status: "not_dispatched",
		reason:
			parsed.data.observedBaseSha !== frozen.request.candidateSourceCommit
				? "main 已前进到其他提交，由后续列车接手"
				: `告警调度未派出本趟失败：${parsed.data.outcome}`,
	};
}

/**
 * 让主线列车验证本次部署候选；结论以共享收据为准，调用方须在返回后重新读取收据。
 * - `after_publication`：列车被占用时有界等待；失败后归因并派修。
 * - `before_publication`：被占用时立即改由部署自行验证；失败由当前部署会话处理，不归因、不派修。
 */
export async function runMainlineTrainForDeploymentCandidate(options: {
	directory: string;
	frozen: FrozenLocalRedeploymentRequest;
	phase: "after_publication" | "before_publication";
	shouldStop: () => Promise<boolean>;
	/** 等待他人列车后调用：已有同提交结论时不再重跑。 */
	hasExistingConclusion?: () => Promise<boolean>;
	busyWaitMs?: number;
	busyRetryIntervalMs?: number;
}): Promise<MainlineTrainValidationResult> {
	const { directory, frozen, phase, shouldStop } = options;
	const candidate = join(directory, "candidate-source-checkout");
	const record = async (
		fields: Partial<MainlineTrainValidationRecord> & Pick<MainlineTrainValidationRecord, "status">,
	) =>
		await writeLocalRedeploymentJson(join(directory, MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME), {
			schemaVersion: 1,
			requestSha256: frozen.requestSha256,
			candidateSourceCommit: frozen.request.candidateSourceCommit,
			reason: null,
			trainRunId: null,
			trainOutcome: null,
			remediation: null,
			...fields,
			updatedAtEpochMs: Date.now(),
		} satisfies MainlineTrainValidationRecord);
	const usePrivateValidation = async (reason: string): Promise<MainlineTrainValidationResult> => {
		await record({ status: "private_validation", reason });
		return { status: "private_validation", reason };
	};
	const run = (name: string, arguments_: string[], timeoutMs: number) =>
		runCandidateScript({
			directory,
			candidate,
			deploymentNodeBinaryPath: frozen.request.deploymentNodeBinaryPath,
			name,
			arguments_,
			timeoutMs,
			shouldStop,
		});
	const conclude = async (
		trainRunId: string,
		trainOutcome: "passed" | "failed",
	): Promise<MainlineTrainValidationResult> => {
		// 先落盘结论再派修：中断恢复后据此只补派修，不重跑列车。
		await record({ status: "concluded", trainRunId, trainOutcome });
		if (trainOutcome === "passed" || phase === "before_publication")
			return { status: "concluded", trainRunId, trainOutcome, remediation: null };
		const remediation = await dispatchRemediation(run, frozen, trainRunId).catch(
			(error: unknown): MainlineTrainRemediation => ({ status: "not_dispatched", reason: String(error) }),
		);
		await record({ status: "concluded", trainRunId, trainOutcome, remediation });
		return { status: "concluded", trainRunId, trainOutcome, remediation };
	};

	const previous = await readMainlineTrainValidationRecord(directory, frozen);
	if (previous?.status === "concluded" && previous.trainRunId && previous.trainOutcome) {
		if (previous.trainOutcome === "failed" && !previous.remediation)
			return await conclude(previous.trainRunId, previous.trainOutcome);
		return {
			status: "concluded",
			trainRunId: previous.trainRunId,
			trainOutcome: previous.trainOutcome,
			remediation: previous.remediation,
		};
	}

	const unusableReason = await findReasonCandidateCannotUseTrain(candidate);
	if (unusableReason) return await usePrivateValidation(unusableReason);

	const busyDeadline = Date.now() + (phase === "after_publication" ? (options.busyWaitMs ?? TRAIN_BUSY_WAIT_MS) : 0);
	await record({ status: "running" });
	for (;;) {
		if (await shouldStop()) {
			await record({ status: "stopped" });
			return { status: "stopped" };
		}
		const attempt = await run(
			"train",
			[
				trainScriptRelativePath,
				"run",
				"--base-ref",
				"main",
				"--target-commit",
				frozen.request.candidateSourceCommit,
				candidateCheckoutFlag,
				candidate,
				...(phase === "before_publication" ? ["--no-triage"] : []),
			],
			TRAIN_RUN_TIMEOUT_MS,
		);
		if (attempt.kind === "stopped") {
			await record({ status: "stopped" });
			return { status: "stopped" };
		}
		if (attempt.kind === "timed_out") return await usePrivateValidation("列车超过 1 小时未结束，已终止");
		const parsed = trainOutputSchema.safeParse(parseJsonOutput(attempt.stdout));
		if (!parsed.success)
			return await usePrivateValidation(
				`列车未返回可读结果（退出码 ${attempt.exitCode}），原件 ${attempt.outputDirectory}`,
			);
		const output = parsed.data;
		if (output.outcome === "not_eligible") return await usePrivateValidation(output.reason);
		if (output.outcome === "environment_blocked") {
			const reason = output.missingHostTools.map((tool) => tool.reason).join("；");
			await record({ status: "environment_blocked", reason });
			return { status: "environment_blocked", reason };
		}
		if (output.outcome !== "already_running") {
			if (output.targetCommitSha !== frozen.request.candidateSourceCommit)
				return await usePrivateValidation(`列车验证了其他提交 ${output.targetCommitSha}`);
			return await conclude(output.runId, output.outcome === "failed" ? "failed" : "passed");
		}
		if (Date.now() >= busyDeadline) return await usePrivateValidation("列车正被其他运行占用");
		const retryAt = Date.now() + (options.busyRetryIntervalMs ?? TRAIN_BUSY_RETRY_INTERVAL_MS);
		while (Date.now() < retryAt && !(await shouldStop()))
			await delay(Math.max(1, Math.min(STOP_POLL_INTERVAL_MS, retryAt - Date.now())));
		if (!(await shouldStop()) && (await options.hasExistingConclusion?.()))
			return await usePrivateValidation("等待期间，其他列车已给出同一提交的结论");
	}
}

/** 供部署会话的通知正文使用：说明谁在处理失败，避免两个 Agent 同时修。 */
export function describeMainlineTrainFailureForNotice(
	result: Extract<MainlineTrainValidationResult, { status: "concluded" }>,
): string {
	const { remediation } = result;
	const handled =
		remediation !== null && (remediation.status === "dispatched" || remediation.status === "reused_existing");
	return handled
		? `本次由主线列车 ${result.trainRunId} 执行，失败已归因并交给任务 ${remediation.targetTaskId ?? "（编号见告警记录）"} 修复；本会话只需知悉，不要重复修复。`
		: `本次由主线列车 ${result.trainRunId} 执行，尚未派出修复任务（${
				remediation?.reason ?? remediation?.errorSummary ?? remediation?.status ?? "未知原因"
			}）。`;
}
