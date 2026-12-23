import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { oid, operationId, sha, snapshot } from "../../src/mainline-test-train/handback-operation";
import type { Batch, commandSchema, Operation, planSchema, Source, State, Trace } from "./sources";

const count = z.number().int().nonnegative();
const resultSchema = z.object({
	planSha256: sha,
	version: sha,
	role: z.enum(["primary", "supplement", "review_only"]),
	validationScope: z.enum(["full", "affected", "targeted", "review_only"]),
	testedSnapshot: snapshot.nullish(),
});
export function workResult(state: State | undefined, plan: Source<z.infer<typeof planSchema>> | undefined) {
	if (state?.handbackMode !== "task_validation_reuse_v2" || !plan) return null;
	const result = resultSchema.safeParse(state.taskValidationResult);
	if (!result.success) return null;
	const task = plan.data.taskValidation;
	const data = result.data;
	const review = data.role === "review_only";
	return plan.data.schemaVersion === 2 &&
		isDeepStrictEqual(plan.data.requiredExecutorCapabilities, ["task_validation_reuse_v2"]) &&
		plan.data.obligations?.role === data.role &&
		data.planSha256 === plan.digest &&
		data.version === task?.work?.version &&
		data.validationScope === plan.data.validationScope &&
		isDeepStrictEqual(data.testedSnapshot ?? null, task.testedSnapshot ?? null) &&
		review === (data.validationScope === "review_only") &&
		review === (plan.data.commands.length === 0) &&
		(!review || !!data.testedSnapshot) &&
		(data.role !== "supplement" || (data.validationScope === "targeted" && !!data.testedSnapshot))
		? data
		: null;
}

const summaryAttempt = z.object({
	plan: sha,
	tree: oid,
	candidate: oid,
	required: z.array(z.string()),
	exitCode: z.number().int().nullable(),
});
const summaryRow = z.object({
	operation: operationId,
	unknownAttempts: count,
	reviewOnly: count,
	queueAdmissions: count,
	queueTimeouts: count,
	queueSeconds: z.number().nonnegative(),
	attempts: z.array(summaryAttempt),
});
const envelope = z.object({ operations: z.array(z.unknown()), incomplete: count });
function index(data: unknown) {
	const summary = envelope.safeParse(data);
	if (!summary.success) return null;
	const rows = new Map<string, z.infer<typeof summaryRow> | null>();
	for (const item of summary.data.operations) {
		const key = z.object({ operation: operationId }).safeParse(item);
		if (!key.success) continue;
		const id = key.data.operation;
		const row = summaryRow.safeParse(item);
		rows.set(id, !rows.has(id) && row.success ? row.data : null);
	}
	return { rows, incomplete: summary.data.incomplete };
}

// 单任务汇总没有命令 UUID，也不提供资格。只按声明操作核对多重集合，不能作前证或补算区间。
export function summaryReader(batch: Batch) {
	const cache = new Map<string, ReturnType<typeof index>>();
	return (
		entry: Operation,
		state: State | undefined,
		traces: Trace[],
		issues: string[],
		commands: z.infer<typeof commandSchema>[],
		verified: boolean,
	) => {
		if (!entry.workSummary) return null;
		const raw = batch.source(traces, "workSummary", entry.workSummary, z.unknown());
		if (raw && !cache.has(raw.digest)) cache.set(raw.digest, index(raw.data));
		const summary = raw && cache.get(raw.digest);
		const row = summary?.rows.get(entry.operationId);
		if (!row || state?.handbackMode !== "task_validation_reuse_v2") {
			issues.push("summary_unverified");
			return null;
		}
		const key = (a: z.infer<typeof summaryAttempt>) =>
			JSON.stringify([a.plan, a.candidate, a.tree, [...a.required].sort(), a.exitCode]);
		const actual = commands
			.map((command) => {
				const b = command.validationBinding;
				return key({
					plan: b.planSha256 ?? "",
					candidate: b.candidateHeadSha ?? "",
					tree: b.treeOid,
					required: b.coverage,
					exitCode: command.returncode ?? null,
				});
			})
			.sort();
		const consistent =
			verified &&
			!row.unknownAttempts &&
			commands.every(
				({ validationBinding: b }) =>
					b.operationId === entry.operationId &&
					b.taskId === state.taskId &&
					b.sessionId === state.sessionId &&
					b.worktree === state.worktree &&
					b.gitCommonDirectory === state.gitCommonDirectory,
			) &&
			isDeepStrictEqual(actual, row.attempts.map(key).sort());
		if (!consistent) issues.push("summary_mismatch");
		return {
			consistent,
			sourceIncomplete: summary?.incomplete,
			attempts: row.attempts.length,
			unknownAttempts: row.unknownAttempts,
			reviewOnly: row.reviewOnly,
			queueAdmissions: row.queueAdmissions,
			queueTimeouts: row.queueTimeouts,
			queueSeconds: row.queueSeconds,
		};
	};
}
