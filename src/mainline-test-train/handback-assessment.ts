import { z } from "zod";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../../test/runtime-integration-serial-files";
import type {
	ConditionalValidationPreview,
	HandbackScope,
	ValidationPlanCandidateBinding,
} from "./base-branch-sync-validation-planner";
import {
	evidenceDigest,
	exactFiles,
	type FileEvidence,
	failureSignatures,
	isHandbackInterruption,
	reviewedFailure,
	segmentSchema,
} from "./handback-evidence";
import { isReviewedPresentationTest } from "./train-conditional-scope";

const DAY = 86_400_000;
export const FAILURE_CAPABILITIES = ["train_conditional_acceptance_v1", "candidate_failure_acceptance_v1"] as const;
const serial = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);
export function handbackProject(file: string) {
	if (file.startsWith("web-ui/")) return "web:test";
	if (serial.has(file)) return "runtime-integration-serial";
	return file.endsWith(".integration.test.ts") ? "runtime-integration-parallel" : "precommit-safe";
}

// 每次复核从干净工作树和在线规划器重新计算，不接受调用方自报的影响集、期望覆盖或列车建议。
export interface HandbackPlan {
	binding: ValidationPlanCandidateBinding;
	scope: HandbackScope;
	platformKey: string;
	rootEnvironment: string;
	webEnvironment: string;
	baseTree: string;
	manifest: string;
	rootFiles: string[];
	webFiles: string[];
	packaged: boolean;
	// 仅允许规划前已由 AST 确认整文件门控的集成测试。仍保留在影响交集和实际执行清单内。
	inactiveIntegrations?: string[];
	source?: "train" | "candidate";
	taskId?: string;
	operationId?: string;
	train?: ConditionalValidationPreview;
}

export const observationsSchema = z.strictObject({
	schemaVersion: z.literal(1),
	kind: z.literal("handback-observations"),
	planDigest: z.string().regex(/^[0-9a-f]{64}$/u),
	startedAtMs: z.number().int().positive(),
	exitCode: z.number().int(),
	segments: z.array(segmentSchema),
	probes: z.array(
		z.strictObject({ file: z.string(), candidate: z.array(segmentSchema), baseline: z.array(segmentSchema) }),
	),
	advice: z
		.strictObject({
			severity: z.enum(["warning", "error", "critical"]),
			recommendation: z.enum(["reject", "accept_disjoint"]),
		})
		.nullable(),
});
export type Observations = z.infer<typeof observationsSchema>;

export type HandbackDisposition = "passed" | "blocked" | "needs_evidence" | "retry" | "conditional_preview";
export interface HandbackAssessment {
	disposition: HandbackDisposition;
	reason: string;
	failures: FileEvidence[];
}

function checkProbes(failed: FileEvidence, evidence: Observations) {
	const records = evidence.probes.filter((item) => item.file === failed.file);
	const probes = records[0];
	if (!probes || records.length !== 1) return "missing_probes";
	const expected = failureSignatures(failed);
	const matched = new Set<string>();
	let repeats = 0;
	let interrupted = false;
	let incomplete = false;
	for (const [isCandidate, pair] of [
		[true, probes.candidate],
		[false, probes.baseline],
	] as const) {
		for (const segment of pair) {
			if (isHandbackInterruption(segment)) {
				interrupted = true;
				continue;
			}
			if (segment.exitCode && !segment.files?.length) return "unattributed_failure";
			const file = segment.files?.[0];
			if (
				!file ||
				segment.files?.length !== 1 ||
				file.file !== failed.file ||
				segment.name !== handbackProject(file.file) ||
				file.total !== failed.total ||
				file.passed + file.failures.length !== file.total ||
				segment.exitCode !== Number(file.failures.length > 0)
			) {
				if (segment.exitCode) return "unattributed_failure";
				incomplete = true;
				continue;
			}
			if (isCandidate && file.failures.length) repeats++;
			for (const signature of failureSignatures(file)) {
				if (!expected.includes(signature)) return "different_failure";
				if (!isCandidate) matched.add(signature);
			}
		}
	}
	if (repeats) return repeats === 2 ? "deterministic_regression" : "intermittent_flake";
	if (interrupted) return "interrupted";
	if (probes.candidate.length !== 2 || probes.baseline.length !== 2) return "missing_probes";
	if (incomplete) return "invalid_probe";
	return expected.every((s) => matched.has(s)) ? null : "baseline_not_reproduced";
}

export function evaluateHandback(
	plan: HandbackPlan,
	evidence: Observations,
	nowMs: number,
	trackingVerified: boolean,
): HandbackAssessment {
	const failures: FileEvidence[] = [];
	const result = (disposition: HandbackDisposition, reason: string) => ({ disposition, reason, failures });
	const { binding, scope, train } = plan;
	if (
		evidence.planDigest !== evidenceDigest(plan) ||
		binding.worktreeDirty ||
		!binding.candidateHeadSha ||
		!binding.candidateTreeOid ||
		!binding.fixedBaseCommitSha ||
		binding.dirtyPaths.length ||
		scope.blockers.length
	)
		return result("blocked", "plan_changed_or_strict");
	if (!scope.changedFiles.length || scope.unknownReasons.length) return result("needs_evidence", "unknown_impact");
	if (nowMs < evidence.startedAtMs || nowMs - evidence.startedAtMs >= DAY) return result("blocked", "expired");
	const impact = new Set([...scope.changedFiles, ...scope.requiredAffectedTests]);
	if (train && (plan.operationId || plan.source !== "candidate" || evidence.exitCode !== 0)) {
		const gate = train.preLandMainlineHealthGate;
		const d = gate.decision;
		if (
			d.revoked ||
			d.issuedAtMs > nowMs ||
			d.expiresAtMs <= nowMs ||
			d.expiresAtMs - d.issuedAtMs > DAY ||
			d.targetCommitSha !== binding.fixedBaseCommitSha ||
			d.targetTreeOid !== plan.baseTree ||
			gate.platformKey !== plan.platformKey ||
			d.rootEnvironmentKeySha256 !== plan.rootEnvironment ||
			d.webEnvironmentKeySha256 !== plan.webEnvironment ||
			evidenceDigest(train.candidateBinding) !== evidenceDigest(binding) ||
			!exactFiles(gate.requiredAffectedTests, scope.requiredAffectedTests) ||
			!d.failedTestFiles.length ||
			d.failedTestFiles.some((f) => impact.has(f) || !isReviewedPresentationTest(f))
		)
			return result("blocked", "train_changed_or_unsafe");
	}
	const expectedStatic = ["lint", "typecheck", "web:typecheck", "test:policy"];
	const observedStatic: string[] = [];
	const actual: FileEvidence[] = [];
	let packaged = 0;
	let interrupted = false;
	let missing = false;
	for (const segment of evidence.segments) {
		if (isHandbackInterruption(segment)) {
			interrupted = true;
			continue;
		}
		if (expectedStatic.includes(segment.name)) {
			if (segment.exitCode || segment.files?.length !== 0) return result("blocked", "static_check");
			observedStatic.push(segment.name);
			continue;
		}
		if (segment.name === "packaged") {
			if (
				segment.exitCode ||
				segment.files?.length !== 1 ||
				!segment.files[0]?.passed ||
				segment.files[0].failures.length
			)
				return result("blocked", "packaged_check");
			packaged++;
			continue;
		}
		if (!segment.files?.length) {
			if (segment.exitCode) return result("blocked", "unattributed_failure");
			missing = true;
			continue;
		}
		if (segment.exitCode !== Number(segment.files.some((f) => f.failures.length)))
			return result("blocked", "conflicting_exit");
		for (const f of segment.files) {
			if (handbackProject(f.file) !== segment.name || f.passed + f.failures.length > f.total)
				return result("blocked", "inconsistent_report");
			actual.push(f);
			if (f.failures.length) {
				if (impact.has(f.file) || !reviewedFailure(f)) return result("blocked", "protected_or_affected");
				failures.push(f);
			}
		}
	}
	// 补证中断不能掩盖在此之前已确认的复现或其他硬失败。
	const reasons = failures.map((f) => checkProbes(f, evidence));
	const hard = reasons.find(
		(reason) =>
			reason && !["missing_probes", "invalid_probe", "baseline_not_reproduced", "interrupted"].includes(reason),
	);
	if (hard) return result("blocked", hard);
	if (interrupted || evidence.exitCode === 2 || evidence.exitCode >= 126) return result("retry", "interrupted");
	const passed = new Set(actual.filter((f) => f.total > 0 && f.passed === f.total && !f.skipped).map((f) => f.file));
	const inactive = new Set(
		actual
			.filter(
				(f) =>
					plan.inactiveIntegrations?.includes(f.file) &&
					f.total > 0 &&
					f.skipped === f.total &&
					!f.failures.length &&
					!f.passed,
			)
			.map((f) => f.file),
	);
	if (
		missing ||
		!exactFiles(observedStatic, expectedStatic) ||
		packaged !== Number(plan.packaged) ||
		!exactFiles(
			actual.map((f) => f.file),
			[...plan.rootFiles, ...plan.webFiles],
		) ||
		actual.some(
			(f) =>
				f.total === 0 ||
				f.passed + f.failures.length + (f.skipped ?? 0) !== f.total ||
				((f.skipped ?? 0) > (f.declaredSkipped ?? 0) && !inactive.has(f.file)),
		) ||
		scope.requiredAffectedTests.some((f) => !passed.has(f) && !inactive.has(f))
	)
		return result("needs_evidence", "incomplete_coverage");
	if (evidence.exitCode !== Number(failures.length > 0)) return result("blocked", "conflicting_exit");
	if (!failures.length && (!train || (plan.source === "candidate" && !plan.operationId)))
		return result("passed", "strict_checks_passed");
	if (failures.length) {
		if (evidence.probes.length > failures.length) return result("blocked", "unexpected_probes");
		for (const reason of reasons) {
			if (reason === "interrupted") return result("retry", reason);
			if (reason === "missing_probes" || reason === "invalid_probe" || reason === "baseline_not_reproduced")
				return result("needs_evidence", reason);
			if (reason) return result("blocked", reason);
		}
		if (!evidence.advice) return result("needs_evidence", "missing_advice");
		if (evidence.advice.severity !== "warning" || evidence.advice.recommendation !== "accept_disjoint")
			return result("blocked", "advice_rejected");
	}
	if (!trackingVerified) return result("needs_evidence", "tracking_unconfirmed");
	return result("conditional_preview", "known_disjoint_failure");
}

export function handbackIssue(plan: HandbackPlan, failures: FileEvidence[], startedAtMs: number) {
	const train = plan.train?.preLandMainlineHealthGate.decision;
	const issue = evidenceDigest([
		plan.platformKey,
		train?.failedTestFiles.slice().sort(),
		failures.flatMap(failureSignatures).sort(),
	]);
	return {
		trackingMarker: `[handback-failure:${issue}]`,
		expiresAtMs: Math.min(startedAtMs + DAY, train?.expiresAtMs ?? Infinity),
	};
}

export function previewHandback(
	plan: HandbackPlan,
	evidence: Observations,
	nowMs: number,
	trackingTaskId: string | null,
) {
	const assessment = evaluateHandback(plan, evidence, nowMs, !!trackingTaskId && trackingTaskId !== plan.taskId);
	const train = plan.train?.preLandMainlineHealthGate.decision;
	const { trackingMarker, expiresAtMs } = handbackIssue(plan, assessment.failures, evidence.startedAtMs);
	return {
		...assessment,
		previewOnly: true,
		originalExitCode: evidence.exitCode,
		trackingMarker,
		decision:
			assessment.disposition === "conditional_preview"
				? {
						schemaVersion: 2,
						requiredExecutorCapabilities: [
							...(train ? ["train_conditional_acceptance_v1"] : []),
							...(assessment.failures.length ? ["candidate_failure_acceptance_v1"] : []),
						],
						candidateBinding: plan.binding,
						planDigest: evidence.planDigest,
						evidenceDigest: evidenceDigest(evidence),
						trackingTaskId,
						issuedAtMs: evidence.startedAtMs,
						expiresAtMs,
					}
				: null,
	};
}
