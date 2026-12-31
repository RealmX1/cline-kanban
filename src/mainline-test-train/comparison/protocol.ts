import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { STAGED_FULL_ROOT_TEST_PROJECTS } from "../../../test/utilities/host-test-resource-concurrency-gate";
import { CORE_COMMIT_VALIDATION_SUITES } from "../../validation-cache/core-commit-validation-suite-catalog";
import { mainlineTrainStageNameSchema } from "../mainline-test-train-watermark-store";

export const heartbeatMs = 120_000;
export const leaseMs = 15 * 60_000;
export const bundleLimit = 32 * 1024 * 1024;
export const deviceId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
export const commit = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const version = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[\w .()+:-]+$/);
export const stages = mainlineTrainStageNameSchema.options;
export const planSha256 = sha256(
	JSON.stringify({ stages, commands: CORE_COMMIT_VALIDATION_SUITES, projects: STAGED_FULL_ROOT_TEST_PROJECTS }),
);
export function sha256(content: string | Buffer) {
	return createHash("sha256").update(content).digest("hex");
}

export const candidateSchema = z.strictObject({
	base: commit,
	commitSha: commit,
	treeOid: commit,
	contentManifestSha256: digest,
	policyOid: commit,
	planSha256: z.literal(planSha256),
	bundleSha256: digest.nullable(),
	platform: z.enum(["darwin-arm64-node22", "darwin-arm64-node26"]),
	stages: z.array(mainlineTrainStageNameSchema).refine((value) => isDeepStrictEqual(value, stages)),
});
export type Candidate = z.infer<typeof candidateSchema>;
export const identity = z.strictObject({ repository: deviceId, dispatcher: deviceId, device: deviceId });
export const ticketSchema = identity.extend({
	version: z.literal(1),
	candidate: candidateSchema,
	generation: z.number().int().positive(),
	attempt: z.uuid(),
});
export type Ticket = z.infer<typeof ticketSchema>;
export const assignment = z.strictObject({
	ticket: ticketSchema,
	bundle: z
		.base64()
		.max(Math.ceil(bundleLimit / 3) * 4)
		.nullable(),
});
export type Assignment = z.infer<typeof assignment>;
export const toolsSchema = z.strictObject({
	node: version,
	abi: version,
	npm: version,
	git: version,
	python: version,
	tmux: version,
	lsof: version,
	playwright: version,
	chromium: version,
	executor: digest,
	root: digest,
	web: digest,
});
const relativeFile = z
	.string()
	.max(1024)
	.regex(/^(?!-)(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\p{Cc}\\]+$/u);
const rerun = z.strictObject({
	testFile: relativeFile,
	isolatedFailureCount: z.number().int().min(0).max(2),
	hadInfraOrSignalFailure: z.boolean(),
});
export const observation = z
	.strictObject({
		ticket: ticketSchema,
		tools: toolsSchema,
		runId: deviceId,
		rootProjects: z.array(z.string()).max(STAGED_FULL_ROOT_TEST_PROJECTS.length),
		policyViolation: z.boolean(),
		status: z.enum(["passed", "failed"]),
		stages: z
			.array(
				z.strictObject({
					stage: mainlineTrainStageNameSchema,
					status: z.enum(["passed", "failed"]),
					exitCode: z.number().int().nonnegative(),
					durationMs: z.number().nonnegative(),
					failingTestFiles: z.array(relativeFile),
				}),
			)
			.length(stages.length),
		reruns: z.array(rerun),
		elapsedMs: z.number().nonnegative(),
	})
	.superRefine((item, ctx) => {
		const names = item.stages.map((row) => row.stage);
		const failures = item.stages.filter((row) => row.status === "failed");
		const failedFiles = new Set(failures.flatMap((row) => row.failingTestFiles));
		const validProjects = item.policyViolation
			? failures.some((row) => row.stage === "root-tests") &&
				item.rootProjects.length < STAGED_FULL_ROOT_TEST_PROJECTS.length &&
				isDeepStrictEqual(item.rootProjects, STAGED_FULL_ROOT_TEST_PROJECTS.slice(0, item.rootProjects.length))
			: isDeepStrictEqual(item.rootProjects, STAGED_FULL_ROOT_TEST_PROJECTS);
		if (
			!validProjects ||
			!stages.every((name) => names.includes(name)) ||
			(item.status === "passed") !== !failures.length ||
			item.stages.some(
				(row) =>
					(row.status === "passed") !== (row.exitCode === 0) ||
					(row.status === "passed" && row.failingTestFiles.length > 0),
			) ||
			item.reruns.length !== failedFiles.size ||
			!isDeepStrictEqual(failedFiles, new Set(item.reruns.map((row) => row.testFile)))
		)
			ctx.addIssue({ code: "custom", message: "阶段或复验记录不完整" });
	});
export type Observation = z.infer<typeof observation>;
export const unavailable = z.enum([
	"busy",
	"offline",
	"expired",
	"invalid",
	"environment_blocked",
	"aborted",
	"stopped",
]);
export type Unavailable = z.infer<typeof unavailable>;
export type Outcome = Observation | Unavailable;

// 租约只使用接收方时钟。心跳与最终应答必须属于同一条已认证连接、同一代次。
export class Lease {
	private expires: number;
	private closed = false;
	constructor(
		readonly ticket: Ticket,
		now: number,
	) {
		this.expires = now + leaseMs;
	}
	active(now: number) {
		return !this.closed && now < this.expires;
	}
	revoke() {
		this.closed = true;
	}
	renew(attempt: string, now: number) {
		if (!this.active(now) || attempt !== this.ticket.attempt) return false;
		this.expires = now + leaseMs;
		return true;
	}
	accept(value: unknown, now: number): Outcome {
		if (!this.active(now)) return "expired";
		this.revoke();
		const record = observation.safeParse(value);
		return record.success && isDeepStrictEqual(record.data.ticket, this.ticket) ? record.data : "invalid";
	}
}

export function compare(local: Outcome, remote: Outcome) {
	if (typeof local === "string") return "local_inconclusive";
	if (typeof remote === "string") return "local_only";
	if (
		!isDeepStrictEqual(local.ticket.candidate, remote.ticket.candidate) ||
		local.ticket.dispatcher !== remote.ticket.dispatcher ||
		local.ticket.repository !== remote.ticket.repository ||
		local.ticket.generation !== remote.ticket.generation ||
		local.ticket.device === remote.ticket.device ||
		!isDeepStrictEqual(local.tools, remote.tools)
	)
		return "incompatible";
	const signature = (record: Observation) =>
		stages.map((stage) => {
			const row = record.stages.find((item) => item.stage === stage);
			return [row?.status, row?.exitCode, row?.failingTestFiles.slice().sort()];
		});
	if ([...local.reruns, ...remote.reruns].some((row) => row.hadInfraOrSignalFailure)) return "inconclusive";
	if (local.policyViolation !== remote.policyViolation || !isDeepStrictEqual(local.rootProjects, remote.rootProjects))
		return "diverged";
	const counts = (record: Observation) => record.reruns.map((row) => [row.testFile, row.isolatedFailureCount]).sort();
	return isDeepStrictEqual(signature(local), signature(remote)) && isDeepStrictEqual(counts(local), counts(remote))
		? "matched"
		: "diverged";
}
