import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hash } from "../../src/mainline-test-train/handback-operation";
import { sharedValidationReceiptSchema } from "../../src/validation-cache/shared-validation-receipt-store";
import {
	type Attempt,
	type Batch,
	type Binding,
	commandSchema,
	factsSchema,
	type Operation,
	planSchema,
	type State,
	stateRole,
	stateSchema,
	type Trace,
	validationSchema,
} from "./sources";
import { summaryReader, workResult } from "./work-summary";

function ownerMatches(binding: Binding, state: State) {
	return (
		binding.taskId === state.taskId &&
		binding.sessionId === state.sessionId &&
		binding.gitCommonDirectory === state.gitCommonDirectory &&
		binding.worktree === state.worktree &&
		(!binding.operationId || binding.operationId === state.operationId)
	);
}

function variants<T>(items: T[], key: (item: T) => string) {
	const index = new Map<string, Map<string, T>>();
	for (const item of items) {
		const id = key(item);
		let group = index.get(id);
		if (!group) {
			group = new Map();
			index.set(id, group);
		}
		group.set(JSON.stringify(item), item);
	}
	return [...index.keys()].sort().map((id) => {
		const revisions = [...(index.get(id) ?? [])].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return {
			id,
			entry: revisions[0][1],
			conflicts:
				revisions.length > 1
					? revisions.map(([key, value]) => ({ digest: hash(key), refs: references(value) }))
					: [],
		};
	});
}
function references(value: unknown): string[] {
	if (!value || typeof value !== "object") return [];
	if ("path" in value && typeof value.path === "string") return [hash(value.path)];
	return Object.values(value).flatMap(references).sort();
}
function operationKey(entry: Operation) {
	return [entry.origin, entry.taskId, entry.operationId].join("/");
}

type Conflict = { digest: string; refs: string[] };
function observeOperation(
	batch: Batch,
	entry: Operation,
	conflicts: Conflict[],
	compare: ReturnType<typeof summaryReader>,
) {
	const traces: Trace[] = [];
	const issues: string[] = [];
	const rawState = batch.source(traces, "state", entry.state, stateSchema);
	const rawPlan = readPlan(batch, traces, entry);
	const state = rawState?.data;
	const owned =
		!!state &&
		state.operationId === entry.operationId &&
		state.taskId === entry.taskId &&
		stateRole(state) === entry.role;
	if (conflicts.length) issues.push("operation_conflict");
	if (!owned) issues.push(state ? "operation_mismatch" : "state_missing");
	const valid = owned && !conflicts.length;
	const absorbed = valid && state.status === "COMPLETED" && state.landingStatus === "ABSORBED_ONLY";
	const abandoned =
		valid &&
		state.status !== "COMPLETED" &&
		(state.status === "ABANDONED" || entry.abandonedBeforeValidation === true);
	if (valid && entry.role === "absorb" && state.landingStatus === "REMOTE_INTEGRATED") issues.push("landing_mismatch");
	const emptyAbandonment =
		abandoned &&
		entry.abandonedBeforeValidation &&
		!state.validationRecords?.length &&
		!entry.attempts.length &&
		!entry.imports?.length;
	if (entry.abandonedBeforeValidation && !emptyAbandonment) issues.push("abandonment_mismatch");
	const plan = valid && rawPlan && state.validationPlanPath === rawPlan.path ? rawPlan : undefined;
	if (entry.plan && !plan) issues.push("plan_unverified");
	const indexed = new Map<string, string | null>();
	for (const ref of state?.validationRecords ?? []) {
		if (indexed.has(ref.path) && indexed.get(ref.path) !== ref.sha256) {
			indexed.set(ref.path, null);
			issues.push("validation_conflict");
		} else indexed.set(ref.path, ref.sha256);
	}
	const seen = new Set<string>();
	for (const ref of entry.imports ?? []) {
		seen.add(ref.originalPath ?? ref.path);
		const known = batch.source(traces, "import", ref, validationSchema);
		if (
			!known ||
			!valid ||
			known.data.taskId !== state.taskId ||
			known.data.sessionId !== state.sessionId ||
			known.data.worktree !== state.worktree ||
			known.data.gitCommonDirectory !== state.gitCommonDirectory ||
			indexed.get(known.path) !== known.digest
		)
			issues.push("import_unverified");
	}
	const attempts = variants(entry.attempts, (row) => row.id).map(({ id, entry: row, conflicts: collisions }) => {
		const observation = observeAttempt(
			batch,
			row,
			valid ? state : undefined,
			plan,
			collisions,
			indexed,
			rawState?.path,
		);
		if (row.validation) seen.add(row.validation.originalPath ?? row.validation.path);
		return { id, ...observation };
	});
	const unaccounted = state?.validationRecords ? [...indexed.keys()].filter((path) => !seen.has(path)).length : null;
	if (unaccounted) issues.push("unlisted_validation");
	const emptyControl = absorbed && !state.validationRecords?.length && !attempts.length && !entry.imports?.length;
	if (!entry.complete || (!state?.validationRecords && !emptyAbandonment && !emptyControl))
		issues.push("inventory_incomplete");
	const binding = plan?.data.candidateBinding;
	const selected = valid ? state : undefined;
	const work = workResult(selected, plan);
	if (!attempts.length && !emptyAbandonment && !emptyControl)
		issues.push(work?.role === "review_only" ? "facts_missing" : "no_attempts");
	if (selected?.handbackMode === "task_validation_reuse_v2" && selected.taskValidationResult != null && !work)
		issues.push("work_result_unverified");
	// 同一命令的跨操作冲突在收齐清单后才能确定。
	const checkSummary = () =>
		compare(
			entry,
			selected,
			traces,
			issues,
			attempts.flatMap((row) => (row.command ? [row.command.data] : [])),
			!unaccounted &&
				!issues.some((code) =>
					["import_unverified", "validation_conflict", "work_result_unverified"].includes(code),
				) &&
				(attempts.length > 0 || work?.role === "review_only") &&
				attempts.every((row) =>
					row.command
						? row.identified &&
							row.command.data.validationBinding.context === "task-tree" &&
							!row.issues.includes("capability_mismatch") &&
							(!row.traces.some((t) => t.source === "validation") || row.linked)
						: row.facts?.action === "review_only" || row.facts?.action === "reuse",
				),
		);
	return {
		origin: entry.origin,
		taskId: entry.taskId,
		operationId: entry.operationId,
		role: absorbed ? "absorb" : entry.role,
		declaredRole: entry.role,
		work,
		checkSummary,
		valid,
		conflicts,
		issues,
		traces,
		unaccounted,
		landing: absorbed
			? "absorbed"
			: abandoned
				? "abandoned"
				: valid &&
						entry.role === "handback" &&
						state.status === "COMPLETED" &&
						state.landingStatus === "REMOTE_INTEGRATED"
					? "integrated"
					: "unknown",
		transport: valid && state.publicProtocol?.startsWith("v1:") ? "v1" : "unknown",
		finalPlan: plan
			? {
					schema: plan.data.schemaVersion,
					requested:
						plan.data.requiredExecutorCapabilities?.filter((value) => /^[a-z0-9_]{1,80}$/.test(value)) ?? [],
					plannedValidation: plan.data.taskValidation ?? null,
					commands: plan.data.commands.length,
					snapshot: binding
						? {
								base: binding.fixedBaseCommitSha,
								candidate: binding.candidateHeadSha,
								tree: binding.candidateTreeOid,
							}
						: null,
				}
			: null,
		attempts,
	};
}

function observeAttempt(
	batch: Batch,
	row: Attempt,
	state: State | undefined,
	plan: ReturnType<typeof readPlan>,
	conflicts: Conflict[],
	indexed: Map<string, string | null>,
	statePath: string | undefined,
) {
	const traces: Trace[] = [];
	const issues: string[] = [];
	const command = batch.source(traces, "command", row.command, commandSchema);
	const validation = batch.source(traces, "validation", row.validation, validationSchema);
	const receipt = batch.source(traces, "receipt", row.receipt, sharedValidationReceiptSchema);
	const supplement = batch.source(traces, "facts", row.facts, factsSchema);
	if (conflicts.length) issues.push("attempt_conflict");
	const cmd = command?.data;
	const raw = validation?.data;
	const binding = cmd?.validationBinding;
	const facts = supplement?.data;
	const observed = cmd?.completionObservation;
	const code = cmd?.returncode;
	const failed = !!(observed?.reportedFailure || observed?.failed?.length || observed?.inventoryUnknown);
	const omitted = !!observed?.missingRequiredTests?.length;
	const notStarted =
		!failed &&
		((code === 2 && observed?.notStarted === "candidate_changed_before_start") ||
			(observed?.notStarted === "tool_unavailable" && code != null && [1, 2, 126, 127].includes(code)));
	const interrupted =
		!failed &&
		observed?.interrupted?.exitCode === code &&
		((code === 130 && observed?.interrupted?.signal === "SIGINT") ||
			(code === 143 && observed?.interrupted?.signal === "SIGTERM"));
	const expectedStatus =
		notStarted || interrupted
			? "interrupted"
			: code === 0 && observed?.contentStable === true && !omitted
				? "passed"
				: "rejected";
	const noCommand = !row.command && !row.validation && facts && facts.action !== "run";
	const owned = !!(
		state &&
		!conflicts.length &&
		binding &&
		ownerMatches(binding, state) &&
		isDeepStrictEqual(binding.argv, cmd?.argv)
	);
	if (!noCommand && !owned) issues.push(cmd ? "owner_mismatch" : "command_missing");
	// 回执要从本操作登记的一端和实际命令的一端同时核对。状态文件中未声明的路径只计缺口。
	const linked = !!(
		owned &&
		command &&
		validation &&
		raw &&
		indexed.get(validation.path) === validation.digest &&
		raw.sourceCommandRecordPath === command.path &&
		raw.sourceCommandRecordSha256 === command.digest &&
		raw.exitCode === cmd?.returncode &&
		raw.operationId === binding.operationId &&
		raw.planSha256 === binding.planSha256 &&
		Object.entries(binding).every(([key, value]) => isDeepStrictEqual(value, raw[key as keyof Binding])) &&
		raw.fixedBaseTip === binding.fixedBaseTip &&
		raw.candidateHeadSha === binding.candidateHeadSha &&
		raw.runtimeSha256 === binding.runtimeSha256 &&
		raw.launcherSha256 === binding.launcherSha256 &&
		raw.status === expectedStatus
	);
	if (omitted) issues.push("required_tests_missing");
	if (failed && code === 0) issues.push("completion_conflict");
	if (!noCommand && !linked) issues.push(raw ? "validation_mismatch" : "validation_missing");
	// 旧版没有在命令里写操作号。缺回执时要求原生操作目录、UUID、命令和全部归属同时匹配。
	const native = !!(
		statePath &&
		state &&
		basename(statePath) === "operation-state.json" &&
		basename(dirname(statePath)) === state.operationId &&
		/^[0-9a-f]{32}$/.test(row.id) &&
		command?.path === join(dirname(statePath), "commands", row.id, "command.json")
	);
	const recovered =
		linked && (cmd?.status === "LEADER_EXITED" || cmd?.status === "PROCESS_GROUP_VERIFICATION_PENDING");
	const finished = (cmd?.status === "COMPLETED" || recovered) && cmd.returncode != null;
	const aborted = cmd?.status === "SUPERSEDED_BY_BASE_DRIFT" || cmd?.status === "TIMED_OUT";
	const exit =
		finished && notStarted
			? "not_started"
			: finished && interrupted
				? "interrupted"
				: !cmd
					? "absent"
					: !finished
						? aborted
							? "interrupted"
							: "unresolved"
						: cmd.returncode !== 0
							? "failed"
							: linked && raw?.status === "passed" && !failed
								? "passed"
								: "unconfirmed";
	const ran =
		finished ||
		aborted ||
		((cmd?.status === "LEADER_EXITED" || cmd?.status === "PROCESS_GROUP_VERIFICATION_PENDING") &&
			cmd.returncode != null);
	const identified = !!(owned && ran && (binding.operationId === state?.operationId || native || linked));
	const bound = identified && exit !== "not_started";
	if (owned && !ran) issues.push("execution_unconfirmed");
	if (owned && ran && !identified) issues.push("execution_unattributed");
	const started = cmd?.startedAtUtc ? Date.parse(cmd.startedAtUtc) : null;
	const finish = cmd?.finishedAtUtc ?? cmd?.leaderExitedAtUtc;
	const ended = finish ? Date.parse(finish) : null;
	const cutoff = Date.parse(batch.batch.asOf);
	const timeConflict =
		(started !== null && started > cutoff) ||
		(ended !== null && (ended > cutoff || (started !== null && ended < started)));
	if (timeConflict) issues.push("command_time_invalid");
	if (identified && !timeConflict && exit === "not_started") issues.push("validation_not_started");
	const planBinding = plan?.data.candidateBinding;
	const required = plan?.data.requiredExecutorCapabilities?.filter((x) => x.startsWith("task_validation_reuse_"));
	const negotiated = plan?.data.schemaVersion === 2 && required?.length ? required : ["legacy"];
	const mode = state?.handbackMode;
	const nativeCapability =
		(mode === "task_validation_reuse_v1" || mode === "task_validation_reuse_v2") &&
		((owned && binding?.planSha256 && binding.operationId === state?.operationId) || noCommand)
			? mode
			: undefined;
	const protocolConflict =
		(nativeCapability && plan && binding?.planSha256 === plan.digest && !negotiated.includes(nativeCapability)) ||
		(facts && nativeCapability && facts.capability !== nativeCapability) ||
		(facts && plan && facts.planSha256 === plan.digest && !negotiated.includes(facts.capability));
	if (protocolConflict) issues.push("capability_mismatch");
	const claimsExecution =
		facts?.action === "run" &&
		bound &&
		!timeConflict &&
		facts.commandSha256 === command?.digest &&
		facts.snapshot.tree === binding?.treeOid &&
		(!binding.fixedBaseTip || facts.snapshot.base === binding.fixedBaseTip) &&
		(!binding.candidateHeadSha || facts.snapshot.candidate === binding.candidateHeadSha) &&
		started !== null &&
		facts.decidedAtMs <= started &&
		(!binding.planSha256 || binding.planSha256 === facts.planSha256);
	const claimsReview =
		noCommand &&
		plan &&
		planBinding &&
		!facts.commandSha256 &&
		facts.planSha256 === plan.digest &&
		facts.snapshot.base === planBinding.fixedBaseCommitSha &&
		facts.snapshot.candidate === planBinding.candidateHeadSha &&
		facts.snapshot.tree === planBinding.candidateTreeOid &&
		plan.data.commands.length === 0 &&
		plan.data.validationScope === "review_only" &&
		plan.data.requiredExecutorCapabilities?.includes(facts.capability);
	const usableFacts = !!(
		facts &&
		!protocolConflict &&
		state &&
		!conflicts.length &&
		facts.taskId === state.taskId &&
		facts.operationId === state.operationId &&
		facts.attemptId === row.id &&
		facts.decidedAtMs <= cutoff &&
		(claimsExecution || claimsReview)
	);
	if (!usableFacts) {
		if (!facts) issues.push("facts_missing");
		else if (facts.attemptId !== row.id || facts.taskId !== state?.taskId || facts.operationId !== state?.operationId)
			issues.push("facts_identity");
		else if (facts.action === "run" && facts.commandSha256 !== command?.digest) issues.push("facts_command");
		else if (facts.decidedAtMs > cutoff || (started !== null && facts.decidedAtMs > started))
			issues.push("facts_time");
		else issues.push("facts_mismatch");
	}
	return {
		conflicts,
		issues,
		traces,
		command,
		nativeCapability:
			!timeConflict && !protocolConflict && (identified || usableFacts) ? nativeCapability : undefined,
		identified: identified && !timeConflict,
		validation,
		receipt,
		bound: bound && !timeConflict,
		linked,
		exit,
		started,
		ended,
		facts: usableFacts ? facts : undefined,
		reviewedSnapshot: claimsReview ? plan?.data.taskValidation?.testedSnapshot : undefined,
	};
}

function readPlan(batch: Batch, traces: Trace[], entry: Operation) {
	return batch.source(traces, "plan", entry.plan, planSchema);
}

function distinct<T>(list: T[]) {
	return [...new Map(list.map((item) => [JSON.stringify(item), item]))]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, item]) => item);
}
export function collect(batch: Batch) {
	const entries = batch.batch.operations.map(({ imports, abandonedBeforeValidation, ...entry }) => ({
		...entry,
		imports: distinct(imports ?? []),
		abandonedBeforeValidation: abandonedBeforeValidation ?? false,
		attempts: distinct(entry.attempts),
	}));
	const groups = variants(entries, operationKey);
	const compare = summaryReader(batch);
	const operations = groups.map(({ entry, conflicts }) => observeOperation(batch, entry, conflicts, compare));
	const repeatedOperations = entries.length - groups.reduce((n, g) => n + (g.conflicts.length || 1), 0);
	const repeatedAttempts = batch.batch.operations.reduce(
		(n, op, i) => n + op.attempts.length - entries[i].attempts.length,
		0,
	);
	// 同一命令的摘要出现在多个身份下时，不能任意把投入分给其中一项。
	const byDigest = new Map<string, Observation[]>();
	const initial = new Map<string, Observation[]>();
	for (const op of operations) {
		for (const row of op.attempts) {
			if (!row.command || !row.identified) continue;
			if (
				row.linked &&
				row.facts?.reason === "initial" &&
				!row.facts.prior &&
				(row.exit === "passed" || row.exit === "failed")
			) {
				const target = [op.origin, op.taskId, row.facts.target].join("/");
				const group = initial.get(target) ?? [];
				group.push(row);
				initial.set(target, group);
			}
			const digest = row.command.digest;
			const matches = byDigest.get(digest) ?? [];
			matches.push(row);
			byDigest.set(digest, matches);
		}
	}
	for (const matches of byDigest.values()) {
		if (matches.length < 2) continue;
		for (const row of matches) {
			row.issues.push("execution_conflict");
			row.facts = undefined;
			row.nativeCapability = undefined;
			row.identified = false;
			row.bound = false;
			row.linked = false;
			if (row.exit === "passed") row.exit = "unconfirmed";
		}
	}
	for (const group of initial.values()) {
		const linked = group.filter((row) => row.linked);
		if (linked.length > 1) for (const row of linked) row.issues.push("initial_conflict");
	}
	return {
		operations: operations.map(({ checkSummary, ...op }) => ({ ...op, upstream: checkSummary() })),
		repeatedAttempts,
		repeatedOperations,
	};
}
export type ObservedOperation = ReturnType<typeof collect>["operations"][number];
export type Observation = ReturnType<typeof observeOperation>["attempts"][number];
