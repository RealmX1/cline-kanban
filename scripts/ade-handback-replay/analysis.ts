import { isDeepStrictEqual } from "node:util";
import { hash } from "../../src/mainline-test-train/handback-operation";
import {
	createNormalizedValidationCommandIdentityKey,
	doesArgvMatchValidationSuiteScope,
} from "../../src/validation-cache/shared-validation-receipt-store";
import { collect, type Observation, type ObservedOperation } from "./evidence";
import { type Facts, loadBatch, type Timing, timingSchema } from "./sources";

function matchesReceipt(row: Observation, prior: Observation, facts: Facts) {
	const receipt = row.receipt?.data;
	const previous = prior.command?.data.validationBinding;
	const source = facts.prior;
	if (!source || source.eligibility !== "eligible" || !receipt || !previous || !prior.facts) return false;
	return (
		row.receipt?.digest === source.receiptSha256 &&
		receipt.environment.environmentKeySha256 === facts.receiptEnvironmentKeySha256 &&
		receipt.environment.environmentKeySha256 === prior.facts.receiptEnvironmentKeySha256 &&
		receipt.treeOid === facts.snapshot.tree &&
		receipt.status === "passed" &&
		receipt.exitCode === 0 &&
		receipt.gitCommonDirectory === previous.gitCommonDirectory &&
		receipt.commitSha === prior.facts.snapshot.candidate &&
		receipt.treeOid === previous.treeOid &&
		receipt.contentManifestSha256 === previous.contentManifestSha256 &&
		receipt.subtreeFingerprint.treeOid === receipt.treeOid &&
		receipt.subtreeFingerprint.contentManifestSha256 === receipt.contentManifestSha256 &&
		receipt.subtreeScope === "full-tree" &&
		receipt.subtreeFingerprint.subtreeScope === receipt.subtreeScope &&
		receipt.commandIdentityKey === createNormalizedValidationCommandIdentityKey(receipt.argv) &&
		doesArgvMatchValidationSuiteScope(previous.argv, receipt.suiteScope) &&
		doesArgvMatchValidationSuiteScope(receipt.argv, receipt.suiteScope) &&
		Date.parse(receipt.startedAtIso) <= Date.parse(receipt.concludedAtIso) &&
		Date.parse(receipt.concludedAtIso) <= source.observedAtMs
	);
}

function classify(row: Observation, previous: Observation | undefined, laterFailure: boolean) {
	const facts = row.facts;
	if (!facts || row.issues.includes("initial_conflict")) return "unknown";
	const prior = facts.prior;
	const run = facts.action === "run";
	const old = previous?.facts;
	const source = previous?.command?.data.validationBinding;
	const current = row.command?.data.validationBinding;
	if (run && (!row.linked || !current || (row.exit !== "passed" && row.exit !== "failed"))) {
		row.issues.push("exit_unverified");
		return "unknown";
	}
	if (!prior) {
		if (run && facts.reason === "initial") return "initial";
		row.issues.push("prior_missing");
		return "unknown";
	}
	if (
		!previous?.linked ||
		previous.issues.includes("initial_conflict") ||
		(previous.exit !== "passed" && previous.exit !== "failed") ||
		!source ||
		!old ||
		old.target !== facts.target ||
		previous.validation?.digest !== prior.validationSha256 ||
		previous.ended === null ||
		previous.ended > prior.observedAtMs ||
		prior.observedAtMs > facts.decidedAtMs ||
		previous.started === null ||
		previous.ended < previous.started ||
		previous === row
	) {
		row.issues.push("prior_unverified");
		return "unknown";
	}
	const sameTree = facts.snapshot.tree === source.treeOid;
	const sameInputs =
		facts.dependenciesSha256 &&
		facts.dependenciesSha256 === old.dependenciesSha256 &&
		facts.netChangeSha256 &&
		facts.netChangeSha256 === old.netChangeSha256;
	function checkLaterFailure() {
		if (laterFailure) row.issues.push("later_failure");
		return laterFailure ? ("unknown" as const) : undefined;
	}
	if (!run) {
		if (previous.exit === "passed" && facts.reason === "covered" && prior.eligibility === "eligible" && sameInputs) {
			if (
				facts.action === "review_only" &&
				old.receiptEnvironmentKeySha256 &&
				old.receiptEnvironmentKeySha256 === facts.receiptEnvironmentKeySha256 &&
				(sameTree || isDeepStrictEqual(row.reviewedSnapshot, old.snapshot))
			)
				return checkLaterFailure() ?? "review_only";
			if (facts.action === "reuse" && matchesReceipt(row, previous, facts)) return checkLaterFailure() ?? "reused";
		}
		row.issues.push("reuse_unverified");
		return "unknown";
	}
	if (!current) return "unknown";
	const environment =
		current.environmentFingerprintSha256 !== source.environmentFingerprintSha256 ||
		current.commandEnvironmentFingerprintSha256 !== source.commandEnvironmentFingerprintSha256;
	const expanded =
		current.context !== source.context || current.coverage.some((suite) => !source.coverage.includes(suite));
	const deps =
		old.dependenciesSha256 && facts.dependenciesSha256 && old.dependenciesSha256 !== facts.dependenciesSha256;
	if (facts.reason === "after_failure" && previous.exit === "failed") return "after_failure";
	if (facts.reason === "required" && (facts.trigger === "user" || facts.trigger === "policy")) return "mandated";
	if (
		facts.reason === "candidate_changed" &&
		(!sameTree || current.contentManifestSha256 !== source.contentManifestSha256)
	)
		return "candidate_changed";
	if (
		(facts.reason === "dependencies_changed" && deps) ||
		(facts.reason === "scope_changed" && expanded) ||
		(facts.reason === "environment_changed" && environment)
	)
		return "necessary";
	const sameCheck =
		previous.exit === "passed" &&
		row.exit === "passed" &&
		sameTree &&
		source.contentManifestSha256 === current.contentManifestSha256 &&
		source.context === current.context &&
		isDeepStrictEqual([...current.coverage].sort(), [...source.coverage].sort()) &&
		isDeepStrictEqual(source.argv, current.argv);
	if (
		sameCheck &&
		facts.reason === "packaged_dist_present" &&
		prior.eligibility === "unissued" &&
		!prior.receiptSha256 &&
		!row.traces.some((t) => t.source === "receipt")
	)
		return checkLaterFailure() ?? "eligibility_gap";
	if (
		sameCheck &&
		sameInputs &&
		!environment &&
		old.capability === facts.capability &&
		(facts.trigger === "agent" || facts.trigger === "executor") &&
		(facts.reason === "not_found" || facts.reason === "declined") &&
		matchesReceipt(row, previous, facts)
	)
		return checkLaterFailure() ?? "suspected_non_reuse";
	if (prior.eligibility === "eligible" && !matchesReceipt(row, previous, facts)) row.issues.push("receipt_unverified");
	row.issues.push("decision_unverified");
	return "unknown";
}

const windows = ["queue", "compute", "delivery", "resume", "blocked"] as const;
function timing(row: Observation, asOf: number) {
	const input = row.facts?.timing;
	if (input === undefined) return {};
	const parsed = timingSchema.safeParse(input);
	if (!parsed.success) {
		row.issues.push("timing_invalid");
		return {};
	}
	const t = parsed.data;
	function drop(key: keyof Timing) {
		delete t[key];
		if (!row.issues.includes("timing_invalid")) row.issues.push("timing_invalid");
	}
	for (const key of windows) {
		const limits = t[key];
		if (limits && (limits[0] > limits[1] || limits[1] > asOf)) drop(key);
	}
	if (
		t.compute &&
		(row.started === null || row.ended === null || t.compute[0] < row.started || t.compute[1] > row.ended)
	)
		drop("compute");
	const earliest = row.ended ?? row.started ?? row.facts?.decidedAtMs ?? 0;
	if (t.delivery && earliest > t.delivery[0]) drop("delivery");
	if (t.queue && t.queue[1] > (t.compute?.[0] ?? row.ended ?? t.delivery?.[0] ?? asOf)) drop("queue");
	if (t.resume && ((t.delivery && t.delivery[1] !== t.resume[0]) || earliest > t.resume[0])) drop("resume");
	const start = t.queue?.[0] ?? row.started;
	const end = t.resume?.[1] ?? t.delivery?.[1] ?? row.ended;
	if (
		t.blocked &&
		(start === null || end === null || t.blocked[0] < Math.min(start, row.started ?? start) || t.blocked[1] > end)
	)
		drop("blocked");
	return t;
}

function union(intervals: [number, number][]) {
	if (!intervals.length) return null;
	let total = 0;
	let covered = 0;
	for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
		total += Math.max(0, end - Math.max(covered, start));
		covered = Math.max(covered, end);
	}
	return total;
}

function measure(rows: Timing[]) {
	return Object.fromEntries(
		windows.map((name) => {
			const intervals = rows.flatMap((row) => (row[name] ? [row[name]] : []));
			return [name, { known: intervals.length, missing: rows.length - intervals.length, unionMs: union(intervals) }];
		}),
	);
}

function attemptReport(row: Observation, prior: Observation | undefined, asOf: number, laterFailure: boolean) {
	const command = row.command?.data;
	const binding = command?.validationBinding;
	const facts = row.facts;
	const decision = classify(row, prior, laterFailure);
	const intervals = timing(row, asOf);
	return {
		id: row.id,
		conflicts: row.conflicts,
		traces: row.traces,
		issues: row.issues,
		attributed: row.bound,
		identified: row.identified,
		validationLinked: row.linked,
		status: command && /^[A-Z_]{1,50}$/.test(command.status) ? command.status : null,
		exit: row.exit,
		exitCode: command?.returncode ?? null,
		command: binding
			? {
					context: binding.context,
					tree: binding.treeOid,
					base: binding.fixedBaseTip ?? null,
					candidate: binding.candidateHeadSha ?? null,
					planSha256: binding.planSha256 ?? null,
					manifest: binding.contentManifestSha256,
					environment: binding.environmentFingerprintSha256,
					commandEnvironment: binding.commandEnvironmentFingerprintSha256,
					argvSha256: hash(JSON.stringify(binding.argv)),
					scopeSha256: hash(JSON.stringify([...binding.coverage].sort())),
					startedAtMs: row.started,
					endedAtMs: row.ended,
					durationMs: command?.durationSeconds == null ? null : Math.round(command.durationSeconds * 1000),
				}
			: null,
		facts: facts ? { ...facts, timing: undefined } : null,
		receipt: row.receipt
			? {
					suite: row.receipt.data.suiteScope,
					scope: row.receipt.data.subtreeScope,
					status: row.receipt.data.status,
					environmentKeySha256: row.receipt.data.environment.environmentKeySha256,
					direct: !!(
						prior?.command &&
						doesArgvMatchValidationSuiteScope(prior.command.data.argv, row.receipt.data.suiteScope)
					),
				}
			: null,
		capability: row.nativeCapability ?? facts?.capability ?? "unknown",
		decision,
		intervals,
	};
}
type Detail = ReturnType<typeof attemptReport>;

function summarize(rows: Detail[]) {
	const executed = rows.filter((row) => row.attributed);
	const measured = executed.flatMap((row) => (row.command?.durationMs == null ? [] : [row.command.durationMs]));
	const candidates = rows.filter((row) => row.decision === "suspected_non_reuse");
	const judgments = rows.map((row) => row.decision);
	const tallies = (labels: string[]) =>
		Object.fromEntries([...new Set(labels)].sort().map((key) => [key, labels.filter((x) => x === key).length]));
	return {
		attempts: rows.length,
		notStarted: rows.filter((row) => row.identified && row.exit === "not_started").length,
		executions: executed.length,
		exits: tallies(executed.map((row) => row.exit)),
		decisions: tallies(judgments),
		actual: {
			commandMs: measured.length ? measured.reduce((sum, n) => sum + n, 0) : null,
			missingDuration: executed.length - measured.length,
			cpuMs: null,
		},
		potential: {
			candidates: candidates.length,
			computeMs:
				candidates.length && candidates.every((r) => r.intervals.compute)
					? candidates.reduce(
							(n, r) => n + (r.intervals.compute ? r.intervals.compute[1] - r.intervals.compute[0] : 0),
							0,
						)
					: null,
		},
		realized: null,
	};
}

function reportFor(operations: ObservedOperation[], asOf: number) {
	const lookup = new Map<string, Observation>();
	const failures = new Map<string, number[]>();
	for (const op of operations) {
		for (const row of op.attempts) {
			lookup.set([op.origin, op.taskId, op.operationId, row.id].join("/"), row);
			if (!row.facts || row.exit !== "failed" || !row.bound || row.ended === null) continue;
			const key = [op.origin, op.taskId, row.facts.target].join("/");
			const times = failures.get(key) ?? [];
			times.push(row.ended);
			failures.set(key, times);
		}
	}
	for (const times of failures.values()) times.sort((a, b) => a - b);
	return operations.map(({ attempts, ...op }) => {
		const details = attempts.map((row) => {
			const prior = row.facts?.prior;
			const previous = prior
				? lookup.get([op.origin, op.taskId, prior.operationId, prior.attemptId].join("/"))
				: undefined;
			let laterFailure = false;
			if (previous?.exit === "passed" && previous.ended !== null && row.facts && row.exit !== "failed") {
				const times = failures.get([op.origin, op.taskId, row.facts.target].join("/")) ?? [];
				let lo = 0,
					hi = times.length;
				while (lo < hi) {
					const mid = Math.floor((lo + hi) / 2);
					if (times[mid] < previous.ended) lo = mid + 1;
					else hi = mid;
				}
				laterFailure = lo < times.length && times[lo] <= row.facts.decidedAtMs;
			}
			return attemptReport(row, previous, asOf, laterFailure);
		});
		return {
			...op,
			attempts: details,
			summary: summarize(details),
			timing: measure(details.map((row) => row.intervals)),
		};
	});
}

function provider(code: string) {
	if (code === "completion_conflict") return "executor";
	if (/^(?:facts|capability|decision|prior|initial|later_failure)/.test(code)) return "validator";
	if (/^(?:receipt|reuse)/.test(code)) return "receipt";
	if (/^(?:timing|command_time)/.test(code)) return "host";
	if (/conflict|inventory|no_attempts|unlisted|abandonment/.test(code)) return "inventory";
	return "executor";
}

function gaps(codes: string[]) {
	const counts = new Map<string, number>();
	for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
	return [...counts.keys()].sort().map((code) => ({ code, provider: provider(code), count: counts.get(code) }));
}

export function replay(file: string) {
	const start = performance.now();
	const input = loadBatch(file);
	const { batch } = input;
	const collected = collect(input);
	const operations = reportFor(collected.operations, Date.parse(batch.asOf));
	const handbacks = operations.filter((op) => op.role === "handback");
	const rows = handbacks.flatMap((op) => op.attempts);
	const capabilities = new Set(rows.map((row) => row.capability));
	const emptyLayer = (op: Pick<ObservedOperation, "work">) =>
		op.work?.role === "review_only" ? "task_validation_reuse_v2" : "unknown";
	for (const op of handbacks) if (!op.attempts.length) capabilities.add(emptyLayer(op));
	const layers = [...capabilities].sort().map((capability) => {
		const included = handbacks.filter(
			(op) =>
				(!op.attempts.length && capability === emptyLayer(op)) ||
				op.attempts.some((row) => row.capability === capability),
		);
		const group = included.flatMap((op) => op.attempts.filter((row) => row.capability === capability));
		const targets = new Set(
			included.flatMap((op) =>
				op.attempts.flatMap((row) =>
					row.capability === capability && row.facts ? [[op.origin, op.taskId, row.facts.target].join("/")] : [],
				),
			),
		);
		return {
			capability,
			operations: included.length,
			verifiedOperations: included.filter((op) => op.valid).length,
			targets: targets.size,
			unassigned: group.filter((row) => !row.facts).length,
			...summarize(group),
		};
	});
	const complete =
		batch.selection === "census" &&
		!batch.rejected.length &&
		handbacks.length > 0 &&
		operations.every((op) => op.valid && !op.issues.includes("landing_mismatch")) &&
		handbacks.every(
			(op) =>
				op.valid &&
				!op.issues.length &&
				op.attempts.every((row) => row.decision !== "unknown" && !row.traces.some((t) => t.problem)),
		);
	const repeats = rows.filter((row) => row.decision !== "unknown" && row.attributed && row.facts?.prior).length;

	const needs = gaps(operations.flatMap((op) => [...op.issues, ...op.attempts.flatMap((row) => row.issues)]));
	const templates = operations.flatMap((op) =>
		op.attempts.flatMap((row) => {
			if (row.facts || !row.attributed || !row.command) return [];
			return [
				{
					version: 1,
					taskId: op.taskId,
					operationId: op.operationId,
					attemptId: row.id,
					commandSha256: row.traces.find((t) => t.source === "command")?.digest,
					snapshot: {
						tree: row.command.tree,
						base: row.command.base ?? undefined,
						candidate: row.command.candidate ?? undefined,
					},
					planSha256: row.command.planSha256 ?? undefined,
					capability: row.capability === "unknown" ? undefined : row.capability,
					action: "run",
				},
			];
		}),
	);
	const summary = {
		needs,
		selection: batch.selection,
		listed: handbacks.length,
		verified: handbacks.filter((op) => op.valid).length,
		absorbs: operations.length - handbacks.length,
		abandoned: handbacks.filter((op) => op.landing === "abandoned").length,
		rejected: batch.rejected.length,
		explainedTargets: new Set(
			handbacks.flatMap((op) =>
				op.attempts.flatMap((row) =>
					row.facts && row.decision !== "unknown" ? [[op.origin, op.taskId, row.facts.target].join("/")] : [],
				),
			),
		).size,
		complete,
		confirmedRepeats: repeats || complete ? repeats : null,
		...summarize(rows),
		layers,
	};
	return {
		report: { version: 1, batch: batch.batch, asOf: batch.asOf, rejected: batch.rejected, summary, operations },
		locations: input.locations,
		templates,
		metrics: {
			...input.metrics,
			repeatedOperations: collected.repeatedOperations,
			repeatedAttempts: collected.repeatedAttempts,
			elapsedMs: Math.round(performance.now() - start),
		},
	};
}
