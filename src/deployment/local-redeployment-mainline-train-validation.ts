import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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

/** 上线后含归因与二分（历史记录为 37–85 分钟）；上线前不归因，与部署自己的全量上限一致。 */
const TRAIN_RUN_TIMEOUT_MS = { after_publication: 3 * 3_600_000, before_publication: 3_600_000 } as const;
const REMEDIATION_DISPATCH_TIMEOUT_MS = 300_000;
const TRAIN_BUSY_WAIT_MS = 1_800_000;
const TRAIN_BUSY_RETRY_INTERVAL_MS = 60_000;
/** 别的列车公布失败后仍在归因时最多等这么久；历史归因耗时为 37–85 分钟。 */
const TRIAGE_WAIT_MS = 5_400_000;
/** 失败收据先于列车运行记录落盘，其间可能还在跑浏览器验收。 */
const RUN_RECORD_PUBLICATION_WAIT_MS = 600_000;
const STOP_POLL_INTERVAL_MS = 2_000;
const TERMINATION_GRACE_MS = 10_000;
export const MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME = "mainline-train-validation.json";
const trainScriptRelativePath = join("scripts", "run-mainline-test-train.ts");
const triggerScriptRelativePath = join("scripts", "trigger-mainline-test-train-debounced.ts");
const candidateCheckoutFlag = "--deployment-candidate-checkout";
const expectedBaseCommitFlag = "--expected-base-commit";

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
	/**
	 * `concluded` 由列车得出结论；`existing_conclusion` 表示等待期间他人已给出同一提交的结论；
	 * `private_validation` 表示改由部署自行执行，原因见 reason。
	 */
	status: z.enum([
		"running",
		"concluded",
		"existing_conclusion",
		"private_validation",
		"environment_blocked",
		"stopped",
	]),
	reason: z.string().nullable(),
	trainRunId: z.string().nullable(),
	trainOutcome: z.enum(["passed", "failed"]).nullable(),
	remediation: remediationSchema.nullable(),
	updatedAtEpochMs: z.number(),
});
export type MainlineTrainValidationRecord = z.infer<typeof validationRecordSchema>;

export interface ConcludedMainlineTrainValidation {
	status: "concluded";
	trainRunId: string;
	trainOutcome: "passed" | "failed";
	remediation: MainlineTrainRemediation | null;
}

export type MainlineTrainValidationResult =
	| ConcludedMainlineTrainValidation
	| { status: "existing_conclusion" }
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
	z.object({
		outcome: z.enum(["passed", "already_green", "failed", "aborted"]),
		requestDedicatedFollowup: z.boolean().optional(),
		runId: z.string(),
		targetCommitSha: z.string(),
	}),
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
	if (
		!(await readFile(script, "utf8")).includes(candidateCheckoutFlag) ||
		!(await readFile(join(candidate, triggerScriptRelativePath), "utf8")).includes(expectedBaseCommitFlag)
	)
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
	// 已经很快就能跑完的命令也不得在停止之后启动：派修会产生真实副作用
	if (await options.shouldStop()) return { kind: "stopped" };
	const outputDirectory = join(
		options.directory,
		"mainline-train-validation",
		`${options.name}-${Date.now()}-${randomUUID().slice(0, 8)}`,
	);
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

type CandidateScriptRunner = (name: string, arguments_: string[], timeoutMs: number) => Promise<CandidateScriptRun>;

type RemediationAttempt =
	| { status: "stopped" }
	/** 列车已公布失败，归因尚未结束。 */
	| { status: "triage_pending" }
	/** 列车跑红但没有归因（`--no-triage` 或归因被终止），须重跑列车补上。 */
	| { status: "awaits_first_triage" }
	/** 触发器的最新记录不是这趟失败：可能尚未公布，也可能已被别的运行取代。 */
	| { status: "no_recorded_failure"; reason: string }
	| { status: "settled"; remediation: MainlineTrainRemediation };

/**
 * 为指定的一趟列车失败派修。只认候选提交与该趟运行：main 已前进，或最新记录是同一提交的另一趟时都不采用，
 * 避免把别的失败的处理方说成本次失败的处理方。已派出过的会原样返回，可重复调用。
 */
async function dispatchRemediation(
	run: CandidateScriptRunner,
	frozen: FrozenLocalRedeploymentRequest,
	failedTrainRunId: string,
): Promise<RemediationAttempt> {
	const notDispatched = (reason: string) =>
		({ status: "settled", remediation: { status: "not_dispatched", reason } }) as const;
	const result = await run(
		"remediation",
		[
			triggerScriptRelativePath,
			"--dispatch-recorded-failure-only",
			expectedBaseCommitFlag,
			frozen.request.candidateSourceCommit,
			"--reason",
			`local-redeployment-${frozen.request.executionId}`,
		],
		REMEDIATION_DISPATCH_TIMEOUT_MS,
	).catch((error: unknown) => String(error));
	if (typeof result === "string") return notDispatched(result);
	if (result.kind === "stopped") return { status: "stopped" };
	if (result.kind === "timed_out") return notDispatched("派修命令超时");
	const parsed = z
		.object({
			outcome: z.string(),
			observedBaseSha: z.string().nullish(),
			lastRunId: z.string().nullish(),
			remediationDispatch: remediationSchema.nullish(),
			mainlineHealth: z
				.object({
					latestFailureFact: z.object({ kind: z.string() }),
					recoveryEligibility: z.object({ reason: z.string() }),
				})
				.nullish(),
		})
		.safeParse(parseJsonOutput(result.stdout));
	if (!parsed.success) return notDispatched(`派修命令未返回可读结果，原件 ${result.outputDirectory}`);
	const { outcome, observedBaseSha, lastRunId, remediationDispatch, mainlineHealth } = parsed.data;
	if (observedBaseSha !== frozen.request.candidateSourceCommit)
		return notDispatched("main 已前进到其他提交，列车不再为本候选派修");
	if (lastRunId && lastRunId !== failedTrainRunId)
		return { status: "no_recorded_failure", reason: `同一提交的最新列车记录是另一趟 ${lastRunId}` };
	if (lastRunId && remediationDispatch) return { status: "settled", remediation: remediationDispatch };
	if (mainlineHealth?.latestFailureFact.kind === "failed_triage_pending") return { status: "triage_pending" };
	if (mainlineHealth?.recoveryEligibility.reason === "awaits_first_triage") return { status: "awaits_first_triage" };
	const reason = `告警调度未派出本提交的失败：${outcome}`;
	return lastRunId ? notDispatched(reason) : { status: "no_recorded_failure", reason };
}

function createTrainValidationContext(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	shouldStop: () => Promise<boolean>,
) {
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
	const run: CandidateScriptRunner = (name, arguments_, timeoutMs) =>
		runCandidateScript({
			directory,
			candidate,
			deploymentNodeBinaryPath: frozen.request.deploymentNodeBinaryPath,
			name,
			arguments_,
			timeoutMs,
			shouldStop,
		});
	return { candidate, record, run };
}

/** 失败收据由列车签发时返回其运行 ID；前序部署或手动检查得出的失败返回 null。 */
async function readTrainRunIdFromReceipt(evidencePath: string | undefined): Promise<string | null> {
	if (!evidencePath) return null;
	const receipt = z
		.object({ producerKind: z.literal("mainline-test-train"), producerRunId: z.string().min(1) })
		.safeParse(await readLocalRedeploymentJson(evidencePath).catch(() => null));
	return receipt.success ? receipt.data.producerRunId : null;
}

/**
 * 上线后的结论不是由本次调用的列车当场给出时（恢复执行，或采用了别的列车的收据），
 * 查明失败由哪趟列车得出、交给谁修，尚未派修则补派；别的列车仍在归因时等它结束，避免两边同时修。
 * 返回 null 表示失败与列车无关，由部署会话自行处理；`awaits_first_triage` 表示须重跑列车补归因。
 */
export async function resolveRecordedMainlineTrainFailure(options: {
	directory: string;
	frozen: FrozenLocalRedeploymentRequest;
	shouldStop: () => Promise<boolean>;
	/** 根测试收据已通过时，只关心本次部署自己的列车是否在其他阶段失败。 */
	conclusion: { status: "verified" } | { status: "quality_validation_failed"; evidencePath?: string };
	triageWaitMs?: number;
	runRecordPublicationWaitMs?: number;
	retryIntervalMs?: number;
}): Promise<ConcludedMainlineTrainValidation | { status: "awaits_first_triage" } | { status: "stopped" } | null> {
	const { directory, frozen, shouldStop, conclusion } = options;
	const { candidate, record, run } = createTrainValidationContext(directory, frozen, shouldStop);
	const previous = await readMainlineTrainValidationRecord(directory, frozen);
	const ownFailure = previous?.status === "concluded" && previous.trainOutcome === "failed" ? previous : null;
	const failedRunId =
		ownFailure?.trainRunId ??
		(conclusion.status === "verified" ? null : await readTrainRunIdFromReceipt(conclusion.evidencePath));
	if (!failedRunId) return null;
	const conclude = (remediation: MainlineTrainRemediation) =>
		({ status: "concluded", trainRunId: failedRunId, trainOutcome: "failed", remediation }) as const;
	if (ownFailure?.remediation) return conclude(ownFailure.remediation);
	if (await findReasonCandidateCannotUseTrain(candidate)) return null;

	const startedAt = Date.now();
	for (;;) {
		const attempt = await dispatchRemediation(run, frozen, failedRunId);
		if (attempt.status === "stopped" || attempt.status === "awaits_first_triage") return attempt;
		const waitMs =
			attempt.status === "triage_pending"
				? (options.triageWaitMs ?? TRIAGE_WAIT_MS)
				: attempt.status === "no_recorded_failure" && !ownFailure
					? (options.runRecordPublicationWaitMs ?? RUN_RECORD_PUBLICATION_WAIT_MS)
					: 0;
		if (Date.now() - startedAt >= waitMs) {
			const settled =
				attempt.status === "settled"
					? conclude(attempt.remediation)
					: conclude({
							status: "not_dispatched",
							reason: attempt.status === "triage_pending" ? "列车归因仍未结束" : attempt.reason,
						});
			await record(settled);
			return settled;
		}
		if (await waitUnlessStopped(options.retryIntervalMs ?? TRAIN_BUSY_RETRY_INTERVAL_MS, shouldStop))
			return { status: "stopped" };
	}
}

/** 等待期间需要停止时提前返回 true。 */
async function waitUnlessStopped(durationMs: number, shouldStop: () => Promise<boolean>): Promise<boolean> {
	const until = Date.now() + durationMs;
	for (;;) {
		if (await shouldStop()) return true;
		if (Date.now() >= until) return false;
		await delay(Math.max(1, Math.min(STOP_POLL_INTERVAL_MS, until - Date.now())));
	}
}

/**
 * 让主线列车验证本次部署候选；结论以共享收据为准，调用方须在返回后重新读取收据。
 * - `after_publication`：列车被占用时有界等待；失败后归因并派修。
 * - `before_publication`：被占用时有界等待，超时暂停发布；失败由当前部署会话处理，不归因、不派修。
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
	const { candidate, record, run } = createTrainValidationContext(directory, frozen, shouldStop);
	const usePrivateValidation = async (reason: string): Promise<MainlineTrainValidationResult> => {
		await record({ status: "private_validation", reason });
		return { status: "private_validation", reason };
	};
	const conclude = async (
		trainRunId: string,
		trainOutcome: "passed" | "failed",
	): Promise<MainlineTrainValidationResult> => {
		// 先落盘结论再派修：中断恢复后据此只补派修，不重跑列车。
		await record({ status: "concluded", trainRunId, trainOutcome });
		if (trainOutcome === "passed" || phase === "before_publication")
			return { status: "concluded", trainRunId, trainOutcome, remediation: null };
		const attempt = await dispatchRemediation(run, frozen, trainRunId);
		// 停止时保留“尚未派修”的记录，恢复后再补派
		if (attempt.status === "stopped") return { status: "stopped" };
		const remediation: MainlineTrainRemediation =
			attempt.status === "settled"
				? attempt.remediation
				: {
						status: "not_dispatched",
						reason: attempt.status === "no_recorded_failure" ? attempt.reason : "列车没有完成归因",
					};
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

	const busyDeadline = Date.now() + (options.busyWaitMs ?? TRAIN_BUSY_WAIT_MS);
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
			TRAIN_RUN_TIMEOUT_MS[phase],
		);
		if (attempt.kind === "stopped") {
			await record({ status: "stopped" });
			return { status: "stopped" };
		}
		if (attempt.kind === "timed_out") return await usePrivateValidation("列车超时未结束，已终止");
		const parsed = trainOutputSchema.safeParse(parseJsonOutput(attempt.stdout));
		if (!parsed.success)
			return await usePrivateValidation(
				`列车未返回可读结果（退出码 ${attempt.exitCode}），原件 ${attempt.outputDirectory}`,
			);
		const output = parsed.data;
		if (output.outcome === "aborted") return await usePrivateValidation("列车中断，未取得可信全量验证结论");
		if (output.outcome === "not_eligible") return await usePrivateValidation(output.reason);
		if (output.outcome === "environment_blocked") {
			// 缺 Chromium 仅影响列车的浏览器验收，主仓依赖不一致仅影响软链主仓依赖的列车；
			// 部署自己的全量两者都不依赖，浏览器门禁另有既有策略。
			const blocking = output.missingHostTools.filter(({ tool }) => tool !== "chromium" && tool !== "node_modules");
			const reason = (blocking.length > 0 ? blocking : output.missingHostTools)
				.map((tool) => tool.reason)
				.join("；");
			if (blocking.length === 0) return await usePrivateValidation(reason);
			await record({ status: "environment_blocked", reason });
			return { status: "environment_blocked", reason };
		}
		if (output.outcome !== "already_running") {
			if (output.targetCommitSha !== frozen.request.candidateSourceCommit)
				return await usePrivateValidation(`列车验证了其他提交 ${output.targetCommitSha}`);
			const conclusion = await conclude(output.runId, output.outcome === "failed" ? "failed" : "passed");
			// 仅由支持交接的候选请求。上线前的失败由部署会话处理，不能立即触发补归因。
			if (
				output.requestDedicatedFollowup &&
				conclusion.status === "concluded" &&
				!(phase === "before_publication" && output.outcome === "failed")
			) {
				// 接续失败不改变部署原件，LaunchAgent 的定时巡检仍会处理新工作。
				await run("followup", [triggerScriptRelativePath, "--wake-after-train"], 90_000).catch(() => undefined);
			}
			return conclusion;
		}
		if (Date.now() >= busyDeadline) {
			const reason = "列车正被其他运行占用，等待同一提交的完整验证结论";
			if (phase === "after_publication") return await usePrivateValidation(reason);
			await record({ status: "environment_blocked", reason });
			return { status: "environment_blocked", reason };
		}
		const stopped = await waitUnlessStopped(options.busyRetryIntervalMs ?? TRAIN_BUSY_RETRY_INTERVAL_MS, shouldStop);
		if (!stopped && (await options.hasExistingConclusion?.())) {
			await record({ status: "existing_conclusion", reason: "等待期间已有同一提交的结论" });
			return { status: "existing_conclusion" };
		}
	}
}

/** 供部署会话的通知正文使用：说明谁在处理失败，避免两个 Agent 同时修。 */
export function describeMainlineTrainFailureForNotice(result: ConcludedMainlineTrainValidation): string {
	const { remediation } = result;
	const handled =
		remediation !== null && (remediation.status === "dispatched" || remediation.status === "reused_existing");
	return handled
		? `本次由主线列车 ${result.trainRunId} 执行，失败已归因并交给任务 ${remediation.targetTaskId ?? "（编号见告警记录）"} 修复；本会话只需知悉，不要重复修复。`
		: `本次由主线列车 ${result.trainRunId} 执行，尚未派出修复任务（${
				remediation?.reason ?? remediation?.errorSummary ?? remediation?.status ?? "未知原因"
			}）。请先确认 main 最新提交是否仍然失败、是否已有任务在修，再决定由本会话修复。`;
}
