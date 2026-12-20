import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
	type ConditionalTrainDecision,
	publishConditionalTrainDecision,
	readVerifiedConditionalTrainDecision,
} from "../cross-device-sync/train-integration";
import { auxiliaryAiSystemPromptDefaults } from "../model-provider-access/auxiliary-ai-system-prompts";
import { requestTaskAssistanceJsonObject } from "../model-provider-access/task-assistance-model-provider-routing";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import type { MonitorAiTriageAndAttributionReport } from "./mainline-failure-triage-and-attribution";
import { readTriageReportForRunStrict } from "./mainline-test-train-health-and-reverify";
import {
	type MainlineTrainRunRecord,
	mainlineTrainStageNameSchema,
	readPlatformMainlineTrainStateDetailed,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";
import { isReviewedPresentationTest } from "./train-conditional-scope";

const adviceSchema = z.strictObject({
	severity: z.enum(["warning", "error", "critical"]),
	recommendation: z.enum(["reject", "accept_disjoint"]),
	evidenceReferences: z.array(z.string().max(32)).min(1).max(64),
	reason: z.string().trim().min(1).max(400),
	followup: z.string().trim().min(1).max(400),
});
type Advice = z.infer<typeof adviceSchema>;

export interface TrainFailureAssessment {
	severity: Advice["severity"];
	reason: string;
	followup: string;
	decision: ConditionalTrainDecision | null;
}

function sameFiles(left: string[], right: string[]): boolean {
	const expected = new Set(right);
	return left.length === right.length && expected.size === right.length && left.every((file) => expected.delete(file));
}

// 只允许具备全阶段、全分段和双次隔离证据的测试失败进入模型。编译、完整性和安全故障绝不转授。
function collectEvidence(run: MainlineTrainRunRecord, report: MonitorAiTriageAndAttributionReport | null) {
	if (
		!report ||
		report.runId !== run.runId ||
		report.targetCommitSha !== run.targetCommitSha ||
		run.status !== "failed" ||
		!run.failingTestFiles.length ||
		run.failingTestFiles.length > 64 ||
		!sameFiles(
			run.stages.map((stage) => stage.stage),
			mainlineTrainStageNameSchema.options,
		) ||
		!sameFiles(
			run.failingTestFiles,
			report.isolationTriages.map((t) => t.testFile),
		)
	)
		return null;
	const failed: string[] = [];
	for (const stage of run.stages) {
		if (stage.status === "failed") {
			if (
				!["root-tests", "web:test"].includes(stage.stage) ||
				!stage.failingTestFiles.length ||
				stage.failingTestFiles.some((file) => file.startsWith("web-ui/") !== (stage.stage === "web:test")) ||
				stage.exitCode !== 1
			)
				return null;
			failed.push(...stage.failingTestFiles);
		} else if (stage.status === "skipped" || stage.exitCode !== 0 || stage.failingTestFiles.length) return null;
	}
	if (!sameFiles(run.failingTestFiles, failed)) return null;
	const evidence = [];
	for (const item of [...report.isolationTriages].sort((left, right) =>
		left.testFile < right.testFile ? -1 : left.testFile > right.testFile ? 1 : 0,
	)) {
		const count = item.isolatedFailureCount;
		if (
			item.hadInfraOrSignalFailure ||
			item.isolatedRunCount !== 2 ||
			item.verdict !==
				["suspected_flake_or_cross_file_pollution", "intermittent_flake", "deterministic_regression"][count] ||
			// 先拦截受保护的诊断输入。其余测试可分级，签发资格还须独立匹配显式审核名单。
			!/^(test|web-ui)\/[\w./-]+\.test\.[cm]?[tj]sx?$/u.test(item.testFile) ||
			item.testFile.length > 512 ||
			item.testFile.split("/").some((part) => ["", ".", ".."].includes(part)) ||
			/auth|credential|secret|security|permission|deploy|sync|mutation|train|storage|ownership|quota|recovery|integrity|redact|sandbox|model-provider-access|encryption|privacy|access-control|token|filesystem|containment/iu.test(
				item.testFile,
			)
		)
			return null;
		evidence.push({
			evidenceId: `test-${evidence.length}`,
			testFile: item.testFile,
			isolatedFailures: count,
			parallelIntegration: item.wasParallelIntegrationTest,
			verdict: item.verdict,
		});
	}
	return evidence;
}
type Evidence = NonNullable<ReturnType<typeof collectEvidence>>;

function verifyAdvice(evidence: Evidence, advice: Advice) {
	if (
		!sameFiles(
			advice.evidenceReferences,
			evidence.map((item) => item.evidenceId),
		)
	)
		throw new Error("列车故障评估未引用完整证据");
}

async function requestAdvice(evidence: Evidence, runId: string): Promise<Advice | null> {
	const result = await requestTaskAssistanceJsonObject(
		{
			modelUsagePurpose: "mainline_train_failure_assessment",
			operationId: runId,
			stage: "failure_assessment",
			requestTimeoutMs: 30_000,
			abortSignal: AbortSignal.timeout(60_000),
			systemPrompt: auxiliaryAiSystemPromptDefaults.mainline_train_failure_assessment,
			userPrompt: JSON.stringify({ isolatedRuns: 2, evidence }),
		},
		adviceSchema,
		{ validateParsedJsonObject: (advice) => verifyAdvice(evidence, advice) },
	);
	return result.status === "completed" ? result.parsedJsonObject : null;
}

// 调用方已核验全部断言、双次隔离与基线对照。模型只收到与列车相同的受限字段。
export async function requestHandbackAdvice(
	files: string[],
	runId: string,
	request: typeof requestAdvice = requestAdvice,
) {
	if (!files.length || files.length > 64 || !files.every(isReviewedPresentationTest)) return null;
	const evidence: Evidence = files.map((testFile, i) => ({
		evidenceId: `test-${i}`,
		testFile,
		isolatedFailures: 0,
		parallelIntegration: false,
		verdict: "suspected_flake_or_cross_file_pollution",
	}));
	try {
		const advice = adviceSchema.parse(await request(evidence, runId));
		verifyAdvice(evidence, advice);
		return { severity: advice.severity, recommendation: advice.recommendation };
	} catch {
		return null;
	}
}

function fingerprint(run: MainlineTrainRunRecord, evidence: Evidence, webEnvironmentKeySha256: string): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"train-failure-v2",
				run.platformKey,
				run.baseRef,
				run.targetCommitSha,
				run.targetTreeOid,
				run.environmentKeySha256,
				webEnvironmentKeySha256,
				evidence,
			]),
		)
		.digest("hex");
}

type AssessmentOptions = {
	repositoryPath: string;
	runRecord: MainlineTrainRunRecord;
	env?: NodeJS.ProcessEnv;
	stateRootDirectory?: string;
	webEnvironmentKeySha256?: string | null;
	completeCoverage?: boolean;
};

export async function evaluateTrainFailure(
	options: AssessmentOptions & {
		report: MonitorAiTriageAndAttributionReport | null;
		request: (evidence: Evidence, runId: string) => Promise<Advice | null>;
	},
): Promise<TrainFailureAssessment> {
	const { runRecord: run, report, webEnvironmentKeySha256 } = options;
	const evidence = collectEvidence(run, report);
	if (
		!options.completeCoverage ||
		!webEnvironmentKeySha256 ||
		!/^[0-9a-f]{64}$/u.test(webEnvironmentKeySha256) ||
		!evidence
	) {
		return {
			severity: "critical",
			reason: "受保护的失败类型或验证证据不完整，禁止条件采纳。",
			followup: "核查阶段与隔离复验记录。",
			decision: null,
		};
	}
	const fallback: TrainFailureAssessment = {
		severity: evidence.some((item) => item.isolatedFailures > 0) ? "error" : "warning",
		reason: "未取得有效的辅助评估，保留失败事实。",
		followup: "按复验预算重试或人工复核。",
		decision: null,
	};
	try {
		const advice = adviceSchema.parse(await options.request(evidence, run.runId));
		verifyAdvice(evidence, advice);
		const severity =
			advice.severity === "critical" ? "critical" : fallback.severity === "error" ? "error" : advice.severity;
		const issuedAtMs = Date.now();
		return {
			severity,
			reason: advice.reason,
			followup: advice.followup,
			decision:
				advice.recommendation === "accept_disjoint" &&
				severity !== "critical" &&
				run.failingTestFiles.every(isReviewedPresentationTest)
					? {
							runId: run.runId,
							targetCommitSha: run.targetCommitSha,
							targetTreeOid: run.targetTreeOid,
							rootEnvironmentKeySha256: run.environmentKeySha256,
							webEnvironmentKeySha256,
							failureFingerprint: fingerprint(run, evidence, webEnvironmentKeySha256),
							failedTestFiles: run.failingTestFiles,
							severity,
							issuedAtMs,
							expiresAtMs: issuedAtMs + 86_400_000,
							revoked: false,
						}
					: null,
		};
	} catch {
		return fallback;
	}
}

type AssessmentReadOptions = {
	runRecord: MainlineTrainRunRecord;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
};

function assessmentDirectory({ runRecord, env, stateRootDirectory }: AssessmentReadOptions) {
	return join(
		resolveMainlineTestTrainRepoStateDirectory({
			gitCommonDirectory: runRecord.gitCommonDirectory,
			env,
			stateRootDirectory,
		}),
		"failure-assessments",
		createHash("sha256").update(runRecord.runId).digest("hex"),
	);
}

// v1 运行记录不含 Web 指纹与分段覆盖。只保存本次 runner 的实测输入，不从当前工作区或远端建议补齐。
const executionSchema = z.strictObject({
	schemaVersion: z.literal(1),
	runId: z.string().min(1),
	completeCoverage: z.literal(true),
	webEnvironmentKeySha256: z.string().regex(/^[a-f0-9]{64}$/u),
	failureFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type FailureExecutionEvidence = z.infer<typeof executionSchema>;

export function captureFailureExecution(
	options: Pick<AssessmentOptions, "runRecord" | "webEnvironmentKeySha256" | "completeCoverage">,
	report: MonitorAiTriageAndAttributionReport | null,
): FailureExecutionEvidence | null {
	const { runRecord: run, webEnvironmentKeySha256, completeCoverage } = options;
	const evidence = collectEvidence(run, report);
	if (!evidence || !completeCoverage || !webEnvironmentKeySha256 || !/^[a-f0-9]{64}$/u.test(webEnvironmentKeySha256))
		return null;
	return {
		schemaVersion: 1,
		runId: run.runId,
		completeCoverage,
		webEnvironmentKeySha256,
		failureFingerprint: fingerprint(run, evidence, webEnvironmentKeySha256),
	};
}

export async function readTrainFailureExecution(
	options: AssessmentReadOptions,
): Promise<FailureExecutionEvidence | null> {
	if (options.runRecord.status !== "failed") return null;
	try {
		const data = executionSchema.parse(
			JSON.parse(await readFile(join(assessmentDirectory(options), "execution.json"), "utf8")),
		);
		return data.runId === options.runRecord.runId ? data : null;
	} catch {
		return null;
	}
}

// 本机记录仅供诊断。展示端不获取原始凭证，许可必须在线重新核验撤销状态。
const summarySchema = adviceSchema.pick({ severity: true, reason: true, followup: true }).extend({
	schemaVersion: z.literal(1),
	runId: z.string(),
	decision: z.object({ expiresAtMs: z.number().positive() }).nullable(),
});
export async function readTrainFailureAssessment(options: AssessmentReadOptions) {
	if (options.runRecord.status !== "failed") return null;
	try {
		const data = summarySchema.parse(
			JSON.parse(await readFile(join(assessmentDirectory(options), "assessment.json"), "utf8")),
		);
		if (data.runId !== options.runRecord.runId) return null;
		return {
			severity: data.severity,
			reason: data.reason,
			followup: data.followup,
			suggestedExpiryMs: data.decision?.expiresAtMs ?? null,
		};
	} catch {
		return null;
	}
}

// 每个 run 一次。崩溃留下的空目录代表评估未知，不能借用上一轮结论。
export async function assessTrainFailure(options: AssessmentOptions): Promise<TrainFailureAssessment | null> {
	const { runRecord: run, repositoryPath, env, stateRootDirectory } = options;
	if (run.status !== "failed") return null;
	const scope = {
		gitCommonDirectory: run.gitCommonDirectory,
		platformKey: run.platformKey,
		baseRef: run.baseRef,
		stateRootDirectory,
		env,
	};
	const current = async () => {
		const state = await readPlatformMainlineTrainStateDetailed(scope);
		return state.latestRun?.kind === "valid" && state.latestRun.value.runId === run.runId;
	};
	if (!(await current())) return null;
	const directory = assessmentDirectory(options);
	await mkdir(dirname(directory), { recursive: true });
	try {
		await mkdir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
		throw error;
	}
	const report = await readTriageReportForRunStrict(run);
	const execution = captureFailureExecution(options, report);
	if (execution) await writeJsonAtomically(join(directory, "execution.json"), execution);
	const assessment = await evaluateTrainFailure({ ...options, report, request: requestAdvice });
	await writeJsonAtomically(join(directory, "assessment.json"), { schemaVersion: 1, runId: run.runId, ...assessment });
	if (!(await current())) return null;
	const input = {
		repoPath: repositoryPath,
		baseRef: run.baseRef,
		platformKey: run.platformKey,
		targetCommitSha: run.targetCommitSha,
		env,
	};
	const previous = await readVerifiedConditionalTrainDecision(input);
	if (!(await current())) return null;
	if (previous) {
		// 同一提交的不同证据只能撤销旧决定，不能用更新的时间戳重新授权。
		if (
			previous.issuedAtMs < Date.parse(run.startedAtIso) &&
			!matchesFailureDecision(run, report, previous, execution)
		) {
			await publishConditionalTrainDecision({ ...input, decision: { ...previous, revoked: true } });
		}
	} else if (assessment.decision) {
		await publishConditionalTrainDecision({ ...input, decision: assessment.decision });
	}
	return assessment;
}

export function matchesFailureDecision(
	run: MainlineTrainRunRecord,
	report: MonitorAiTriageAndAttributionReport | null,
	decision: ConditionalTrainDecision,
	execution: FailureExecutionEvidence | null,
): boolean {
	const local = executionSchema.safeParse(execution);
	if (
		!local.success ||
		local.data.runId !== run.runId ||
		local.data.webEnvironmentKeySha256 !== decision.webEnvironmentKeySha256 ||
		local.data.failureFingerprint !== decision.failureFingerprint
	)
		return false;
	const evidence = collectEvidence(run, report);
	return (
		!!evidence &&
		run.failingTestFiles.every(isReviewedPresentationTest) &&
		decision.targetTreeOid === run.targetTreeOid &&
		decision.targetCommitSha === run.targetCommitSha &&
		decision.rootEnvironmentKeySha256 === run.environmentKeySha256 &&
		decision.failureFingerprint === fingerprint(run, evidence, local.data.webEnvironmentKeySha256) &&
		sameFiles(run.failingTestFiles, decision.failedTestFiles)
	);
}
