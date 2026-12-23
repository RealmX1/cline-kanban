import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replay } from "../../scripts/ade-handback-replay/analysis";
import { formatSummary } from "../../scripts/ade-handback-replay/cli";
import { type Attempt, draft, type Facts, type Operation } from "../../scripts/ade-handback-replay/sources";
import { hash } from "../../src/mainline-test-train/handback-operation";
import { createNormalizedValidationCommandIdentityKey } from "../../src/validation-cache/shared-validation-receipt-store";

let dir: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "ade-replay-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const owner = {
	taskId: "sample",
	sessionId: "private-session",
	worktree: "/private/sample",
	gitCommonDirectory: "/private/main/.git",
};
const snapshot = { base: "a".repeat(40), candidate: "b".repeat(40), tree: "c".repeat(40) };
const manifestSha = hash("content");
const argv = ["npm", "run", "test:full"];
const iso = (ms: number) => new Date(ms).toISOString();
const capability = "task_validation_reuse_v2";
function write(name: string, obj: unknown) {
	const path = join(dir, name);
	const body = JSON.stringify(obj);
	writeFileSync(path, body);
	return { path, sha256: hash(body), validity: "active" as const };
}

function strictReceipt(overrides: Record<string, unknown> = {}) {
	return write("strict", {
		kind: "cline-kanban-shared-validation-receipt",
		schemaVersion: 1,
		receiptId: "test",
		gitCommonDirectory: owner.gitCommonDirectory,
		commitSha: snapshot.candidate,
		treeOid: snapshot.tree,
		contentManifestSha256: manifestSha,
		subtreeScope: "full-tree",
		subtreeFingerprint: {
			subtreeScope: "full-tree",
			treeOid: snapshot.tree,
			contentManifestSha256: manifestSha,
			subtreeTreeOid: null,
			sharedDependencyFilesCount: 0,
			sharedDependencyFilesDigestSha256: hash("x"),
			targetFingerprintSha256: hash("y"),
		},
		suiteScope: "root-tests",
		argv,
		commandIdentityKey: createNormalizedValidationCommandIdentityKey(argv),
		environment: {
			osPlatform: "darwin",
			cpuArch: "arm64",
			nodeVersion: "v22",
			nodeModulesAbi: "127",
			platformKey: "test",
			dependencyScope: "root",
			rootLockfileSha256: null,
			webLockfileSha256: null,
			desktopLockfileSha256: null,
			installedRootDependencyMetadataSha256: null,
			installedWebDependencyMetadataSha256: null,
			installedDesktopDependencyMetadataSha256: null,
			environmentKeySha256: hash("runtime"),
		},
		status: "passed",
		exitCode: 0,
		stdoutPath: "/private/never-read",
		stderrPath: "/private/secret",
		stdoutSha256: hash(""),
		stderrSha256: hash(""),
		startedAtIso: iso(1000),
		concludedAtIso: iso(2000),
		producerKind: "manual-check",
		producerRunId: null,
		...overrides,
	});
}

function run(
	id: string,
	options: {
		operationId?: string;
		start?: number;
		exit?: number;
		status?: string;
		coverage?: string[];
		stable?: boolean;
		facts?: Partial<Facts>;
		receipt?: ReturnType<typeof strictReceipt>;
		binding?: Record<string, unknown>;
		command?: Record<string, unknown>;
		validation?: Record<string, unknown>;
	} = {},
): Attempt {
	const operationId = options.operationId ?? "work";
	const start = options.start ?? 1000;
	const exit = options.exit ?? 0;
	const stable = options.stable ?? true;
	const argv = ["/opt/tools/bin/npm", "run", "test:full"];
	const binding = {
		...owner,
		schemaVersion: 1,
		kind: "base-branch-sync-current-tree-validation",
		context: "task-tree",
		treeOid: snapshot.tree,
		contentManifestSha256: manifestSha,
		environmentFingerprintSha256: hash("env"),
		commandEnvironmentFingerprintSha256: hash("command-env"),
		argv,
		coverage: options.coverage ?? ["root-tests"],
		operationId,
		...options.binding,
	};
	const command = write(`${id}-command`, {
		stage: "validation",
		validationBinding: binding,
		argv,
		startedAtUtc: iso(start),
		finishedAtUtc: iso(start + 1000),
		durationSeconds: 1,
		status: options.status ?? "COMPLETED",
		returncode: exit,
		completionObservation: { contentStable: stable },
		stderrPath: "/private/must-never-leak",
		...options.command,
	});
	const validation = write(`${id}-validation`, {
		...binding,
		sourceCommandRecordPath: command.path,
		sourceCommandRecordSha256: command.sha256,
		exitCode: exit,
		status: exit || !stable ? "rejected" : "passed",
		...options.validation,
	});
	const facts: Facts = {
		version: 1,
		taskId: owner.taskId,
		operationId,
		attemptId: id,
		target: "target-1",
		capability,
		snapshot,
		netChangeSha256: hash("unchanged"),
		dependenciesSha256: hash("same"),
		receiptEnvironmentKeySha256: hash("runtime"),
		commandSha256: command.sha256,
		action: "run",
		trigger: "executor",
		reason: "initial",
		decidedAtMs: start - 100,
		...options.facts,
	};
	return { id, command, validation, facts: write(`${id}-facts`, facts), receipt: options.receipt };
}

function prior(
	first: Attempt,
	eligibility: NonNullable<Facts["prior"]>["eligibility"] = "ineligible",
	receipt?: ReturnType<typeof strictReceipt>,
) {
	return {
		operationId: "work",
		attemptId: first.id,
		validationSha256: first.validation?.sha256 ?? "",
		observedAtMs: 2200,
		eligibility,
		receiptSha256: receipt?.sha256,
	};
}
function op(
	attempts: Attempt[],
	operationId = "work",
	plan?: ReturnType<typeof write>,
	state: Record<string, unknown> = {},
): Operation {
	return {
		origin: "local",
		operationId,
		taskId: owner.taskId,
		role: "handback",
		complete: true,
		plan,
		attempts,
		state: write(`${operationId}-state`, {
			...owner,
			operationId,
			schemaVersion: 1,
			mode: "public-handback",
			status: "COMPLETED",
			landingStatus: "REMOTE_INTEGRATED",
			publicProtocol: "v1:opaque",
			validationPlanPath: plan?.path,
			validationRecords: attempts.flatMap((row) => (row.validation ? [row.validation] : [])),
			...state,
		}),
	};
}
function analyze(operations: Operation[], selection = "census") {
	return replay(write("manifest", { version: 1, selection, batch: "synthetic", asOf: iso(10000), operations }).path);
}

describe("ADE 交回验证只读回放", () => {
	it("从点名状态生成选例草稿，不读取草稿列出的路径或补全不明执行", () => {
		const id = "a".repeat(32);
		const path = join(dir, "commands", id, "current-tree-validation.json");
		const state = write("state", {
			...owner,
			schemaVersion: 1,
			operationId: "draft-test",
			mode: "public-handback",
			status: "COMPLETED",
			validationPlanPath: "/private/unread",
			validationRecords: [
				{ path, sha256: hash("native") },
				{ path: "/private/external", sha256: hash("foreign") },
			],
		});
		const batch = draft("local", [state.path]);
		expect(batch).toMatchObject({
			selection: "examples",
			operations: [
				{
					role: "handback",
					complete: false,
					state: { sha256: state.sha256 },
					attempts: [{ id, command: { path: join(dir, "commands", id, "command.json") } }],
					imports: [{ path: "/private/external" }],
				},
			],
		});
		expect(batch.operations[0].attempts).toHaveLength(1);
		expect(replay(write("draft", batch).path).report.rejected).toEqual([]);
		expect(() => draft("local", [join(dir, "absent")])).toThrow();
	});
	it("净改动相同，依赖变化触发重验并发现失败，不能计为机会", () => {
		const first = run("a");
		const second = run("b", {
			start: 3000,
			exit: 2,
			facts: { prior: prior(first), reason: "dependencies_changed", dependenciesSha256: hash("new") },
		});
		const plan = write("final", {
			schemaVersion: 2,
			commands: [{}],
			candidateBinding: {
				fixedBaseCommitSha: snapshot.base,
				candidateHeadSha: snapshot.candidate,
				candidateTreeOid: "d".repeat(40),
			},
		});
		const { report } = analyze([op([first, second], "work", plan)]);
		expect(report.operations[0].attempts.map((row) => [row.exitCode, row.decision])).toEqual([
			[0, "initial"],
			[2, "necessary"],
		]);
		expect(report.operations[0].attempts[0].command?.tree).toBe(snapshot.tree);
		expect(report.operations[0].finalPlan?.snapshot?.tree).toBe("d".repeat(40));
		expect(report.summary).toMatchObject({
			actual: { commandMs: 2000 },
			confirmedRepeats: 1,
			potential: { candidates: 0 },
			realized: null,
		});
	});
	it("同树区分当时可用的严格证明和打包环境未签发", () => {
		const first = run("a");
		const receipt = strictReceipt();
		const repeat = run("b", {
			start: 3000,
			receipt,
			facts: {
				prior: prior(first, "eligible", receipt),
				reason: "not_found",
				timing: { queue: [3000, 3800], compute: [3800, 4000] },
			},
		});
		const gap = run("c", {
			start: 5000,
			facts: { prior: prior(first, "unissued"), reason: "packaged_dist_present" },
		});
		const result = analyze([op([gap, first, repeat])], "examples");
		expect(result.report.summary).toMatchObject({
			complete: false,
			decisions: { initial: 1, suspected_non_reuse: 1, eligibility_gap: 1 },
			actual: { commandMs: 3000 },
			potential: { candidates: 1, computeMs: 200 },
			realized: null,
		});
		expect(formatSummary(result)).toContain("未签发");
		expect(JSON.stringify(result)).not.toMatch(/private|must-never-leak|npm|test:full/);
	});
	it.each([{ status: "failed" }, { concludedAtIso: iso(4000) }, { treeOid: "f".repeat(40) }, { suiteScope: "lint" }])(
		"严格证明不适用或迟到 %j",
		(overrides) => {
			const first = run("a");
			const receipt = strictReceipt(overrides);
			const repeat = run("b", {
				start: 3000,
				receipt,
				facts: { prior: prior(first, "eligible", receipt), reason: "declined" },
			});
			expect(analyze([op([first, repeat])]).report.summary).toMatchObject({
				complete: false,
				decisions: { unknown: 1 },
				potential: { candidates: 0 },
			});
		},
	);
	it("区分复用、只复核、执行中断、回执缺失及快照不稳定", () => {
		const first = run("a");
		const receipt = strictReceipt();
		const aborted = run("aborted", { start: 3100, status: "SUPERSEDED_BY_BASE_DRIFT" });
		const noRecord = run("no-record", { start: 3200 });
		const unstable = run("unstable", { start: 3300, stable: false });
		delete aborted.validation;
		delete noRecord.validation;
		const plan = write("review-plan", {
			schemaVersion: 2,
			requiredExecutorCapabilities: [capability],
			validationScope: "review_only",
			commands: [],
			candidateBinding: {
				fixedBaseCommitSha: snapshot.base,
				candidateHeadSha: snapshot.candidate,
				candidateTreeOid: snapshot.tree,
			},
		});
		const reviews = (["review_only", "reuse"] as const).map((action) => {
			const facts: Facts = {
				version: 1,
				operationId: action,
				taskId: owner.taskId,
				attemptId: "review",
				target: "target-1",
				snapshot,
				capability,
				planSha256: plan.sha256,
				receiptEnvironmentKeySha256: hash("runtime"),
				dependenciesSha256: hash("same"),
				netChangeSha256: hash("unchanged"),
				action,
				reason: "covered",
				prior: prior(first, "eligible", receipt),
				decidedAtMs: 2300,
				trigger: "policy",
			};
			return op([{ id: "review", receipt, facts: write(action, facts) }], action, plan);
		});
		const { report } = analyze([op([first, aborted, noRecord, unstable]), ...reviews]);
		expect(report.summary).toMatchObject({
			executions: 4,
			decisions: { review_only: 1, reused: 1, unknown: 3 },
			exits: { interrupted: 1, unconfirmed: 2, passed: 1 },
		});
		expect(
			report.operations
				.flatMap((o) => o.attempts)
				.filter((r) => r.exit === "absent")
				.map((r) => r.command),
		).toEqual([null, null]);
	});
	it("两个必要检查的命令、排队、计算、交付与关键路径使用独立口径", () => {
		const first = run("a");
		const rows = [0, 500].map((offset) =>
			run(`retry-${offset}`, {
				start: 4000 + offset,
				coverage: ["root-tests", "extra"],
				facts: {
					prior: prior(first),
					reason: "scope_changed",
					timing: {
						queue: [3000 + offset, 4000 + offset],
						compute: [4000 + offset, 5000 + offset],
						delivery: [5000 + offset, 6000 + offset],
						resume: [6000 + offset, 6300 + offset],
						blocked: [5200 + offset, 6100 + offset],
					},
				},
			}),
		);
		const { report } = analyze([op([first, ...rows])]);
		expect(report.operations[0].timing).toMatchObject({
			queue: { unionMs: 1500, known: 2, missing: 1 },
			compute: { unionMs: 1500 },
			delivery: { unionMs: 1500 },
			resume: { unionMs: 600 },
			blocked: { unionMs: 1400 },
		});
		expect(report.summary).toMatchObject({
			actual: { commandMs: 3000 },
			decisions: { necessary: 2 },
			potential: { candidates: 0 },
		});
	});
	it("零告警清单、放弃、排序、重复与身份冲突", () => {
		const first = run("a");
		const second = run("b", { start: 3000, facts: { target: "another" } });
		const ordered = op([first, second]);
		const before = analyze([ordered]);
		expect(before.report.summary).toMatchObject({ complete: true, confirmedRepeats: 0, listed: 1, attempts: 2 });
		expect(analyze([ordered, { ...ordered, attempts: [second, first, first] }]).report).toEqual(before.report);
		const abandoned = op([], "abandoned", undefined, { status: "ABANDONED" });
		const result = analyze([abandoned, ordered]);
		expect(result.report.summary).toMatchObject({ complete: false, confirmedRepeats: null, listed: 2, abandoned: 1 });
		const conflict = { ...ordered, attempts: [first, { ...second, id: "a" }] };
		const conflicted = analyze([conflict]).report;
		expect(conflicted.operations[0].attempts[0].conflicts).toHaveLength(2);
		expect(conflicted.summary.executions).toBe(0);
		expect(analyze([ordered, conflict]).report.operations[0].issues).toContain("operation_conflict");
	});
	it("缺失、撤回、过期、摘要不匹配和整批未知不冒充完整覆盖", () => {
		const item = op([run("a"), run("b", { start: 3100 }), run("c", { start: 5000 }), run("d", { start: 7000 })]);
		const [a, b, c, d] = item.attempts;
		if (!a.validation || !b.command || !c.facts || !d.command) throw new Error("fixture");
		a.validation.validity = "withdrawn";
		b.command.validity = "expired";
		c.facts.path = join(dir, "not-there");
		d.command.sha256 = hash("changed");
		const { report } = analyze([item]);
		expect(report.summary).toMatchObject({
			complete: false,
			confirmedRepeats: null,
			executions: 2,
			decisions: { unknown: 4 },
		});
		expect(report.operations[0].attempts.flatMap((row) => row.traces.flatMap((t) => t.problem ?? []))).toEqual([
			"withdrawn",
			"expired",
			"missing",
			"digest",
		]);
		const fresh = op([run("intact", { operationId: "other" })], "other");
		expect(analyze([item, fresh]).report.summary.decisions.initial).toBe(1);
	});
	it("只读显式清单内普通文件，不追随内嵌路径或软链", () => {
		const row = run("a");
		const operation = op([row]);
		if (!row.command) throw new Error("fixture");
		symlinkSync(row.command.path, join(dir, "symlink"));
		row.command.path = join(dir, "symlink");
		delete row.validation;
		const result = analyze([operation]);
		expect(result.metrics.filesRead).toBe(3);
		expect(result.report.operations[0].attempts[0].traces).toContainEqual(
			expect.objectContaining({ source: "command", problem: "unsafe" }),
		);
		expect(result.report.operations[0].issues).toContain("unlisted_validation");
		expect(result.report.summary.actual.commandMs).toBeNull();
	});
	it("多个首次声明或同一执行挂多个身份时不推断零重验", () => {
		const first = run("first");
		const next = run("next", { start: 3000 });
		const result = analyze([op([first, next])]);
		expect(result.report.summary).toMatchObject({
			complete: false,
			confirmedRepeats: null,
			executions: 2,
			decisions: { unknown: 2 },
		});
		expect(result.report.operations[0].attempts[0].issues).toContain("initial_conflict");
		const aliased = analyze([op([first, { ...first, id: "alias" }])]);
		expect(aliased.report.summary.executions).toBe(0);
		expect(aliased.report.operations[0].attempts[0].issues).toContain("execution_conflict");
	});
	it("缺失清单身份只隔离相应条目，不能让整批失效或假装覆盖完整", () => {
		const valid = op([run("ok")]);
		const report = replay(
			write("incomplete", {
				version: 1,
				selection: "census",
				batch: "unassigned",
				asOf: iso(10000),
				operations: [
					{ ...valid, attempts: [...valid.attempts, { command: { path: "private" } }] },
					{ taskId: "missing" },
				],
			}).path,
		).report;
		expect(report.summary).toMatchObject({
			verified: 1,
			executions: 1,
			complete: false,
			rejected: 2,
			confirmedRepeats: null,
		});
		expect(report.rejected).toHaveLength(2);
		expect(JSON.stringify(report)).not.toContain("private");
	});
	it("单向吸收和协议未知的旧执行分层，命令结束不构成交回证明", () => {
		const control = op([run("control", { operationId: "absorb" })], "absorb", undefined, {
			mode: "public-absorb",
			landingStatus: "ABSORBED_ONLY",
		});
		control.role = "absorb";
		const legacy = run("audit", { binding: { operationId: undefined } });
		delete legacy.facts;
		const handback = op([legacy], "work", undefined, { landingStatus: null });
		const result = analyze([control, handback], "examples");
		expect(result.report.summary).toMatchObject({
			listed: 1,
			absorbs: 1,
			executions: 1,
			confirmedRepeats: null,
			explainedTargets: 0,
			layers: [{ capability: "unknown", targets: 0, unassigned: 1, exits: { passed: 1 } }],
		});
		expect(result.report.operations[1].landing).toBe("unknown");
		expect(formatSummary(result)).toContain("不能判断真实重测原因");
	});
	it("缺失回执不由状态文件内嵌路径补读，冲突登记不能支持判定", () => {
		const first = run("a");
		const row = op([first], "work", undefined, {
			validationRecords: [first.validation, { ...first.validation, sha256: hash("other") }],
		});
		const result = analyze([row]);
		expect(result.report.operations[0].issues).toContain("validation_conflict");
		expect(result.report.operations[0].attempts[0].validationLinked).toBe(false);
		expect(result.report.summary.complete).toBe(false);
	});
	it("命令跨越冻结时点、缺耗时或时间矛盾时保留证据缺口", () => {
		const past = run("initial", {
			command: { durationSeconds: null },
			facts: { timing: { queue: [1000, 900], delivery: [1100, 1500] } },
		});
		const late = run("late", { start: 9900 });
		const result = analyze([op([past, late])]).report;
		expect(result.operations[0].timing.queue.unionMs).toBeNull();
		expect(result.operations[0].attempts[0].issues).toContain("timing_invalid");
		expect(result.operations[0].attempts[1].issues).toContain("command_time_invalid");
		expect(result.summary).toMatchObject({
			executions: 1,
			actual: { commandMs: null, missingDuration: 1 },
			confirmedRepeats: null,
		});
	});
	it("跨目标、后验决策、主动要求和后续非零均不能变成机会", () => {
		const first = run("a");
		const receipt = strictReceipt();
		const others = [{ target: "other" }, { decidedAtMs: 8000 }, { trigger: "user" as const }, {}].map((facts, i) =>
			run(`retry-${i}`, {
				start: 3000 + i * 1200,
				exit: i === 3 ? 1 : 0,
				receipt,
				facts: { reason: "not_found", prior: prior(first, "eligible", receipt), ...facts },
			}),
		);
		const result = analyze([op([first, ...others])]).report;
		expect(result.summary).toMatchObject({
			decisions: { unknown: 4 },
			potential: { candidates: 0 },
			exits: { failed: 1 },
		});
	});
});

describe("执行器生命周期和归属反例", () => {
	it("原生命令没有操作号时，只有精确原件链可核实无回执中断。启动意图不计执行", () => {
		const id = "a".repeat(32);
		const folder = join(dir, "work", "commands", id);
		mkdirSync(folder, { recursive: true });
		const actual = run(id, { status: "SUPERSEDED_BY_BASE_DRIFT", binding: { operationId: undefined } });
		if (!actual.command) throw new Error("fixture");
		delete actual.validation;
		const nativeFile = join(folder, "command.json");
		copyFileSync(actual.command.path, nativeFile);
		actual.command.path = nativeFile;
		const pending = run("pending", {
			start: 3100,
			status: "INTENT_PERSISTED",
			command: { returncode: null, finishedAtUtc: null, durationSeconds: null },
		});
		delete pending.validation;
		const operation = op([actual, pending]);
		if (!operation.state) throw new Error("fixture");
		const statePath = join(dir, "work", "operation-state.json");
		copyFileSync(operation.state.path, statePath);
		operation.state.path = statePath;
		const { report } = analyze([operation]);
		expect(report.summary).toMatchObject({ executions: 1, exits: { interrupted: 1 }, actual: { commandMs: 1000 } });
		expect(report.operations[0].attempts[1].issues).toContain("execution_unconfirmed");
		actual.id = "other";
		expect(analyze([operation]).report.summary.executions).toBe(0);
	});
	it("进程组回收后已登记的回执与未登记的退出分开", () => {
		const verified = run("ok", { status: "LEADER_EXITED" });
		const pending = run("possible", { start: 3100, status: "PROCESS_GROUP_VERIFICATION_PENDING" });
		delete pending.validation;
		const result = analyze([op([verified, pending])]);
		expect(result.report.summary.exits).toEqual({ passed: 1, unresolved: 1 });
	});
	it("同目标的吸收前证可解释交回，错误引用不会抹掉原执行", () => {
		const first = run("a");
		const control = op([first], "work", undefined, { mode: "public-absorb", landingStatus: "ABSORBED_ONLY" });
		control.role = "absorb";
		const repeat = run("b", {
			operationId: "again",
			start: 3000,
			facts: { reason: "required", trigger: "user", prior: prior(first) },
		});
		const next = op([repeat], "again");
		const wrong = op([first], "wrong");
		const { report } = analyze([wrong, control, next]);
		expect(report.summary).toMatchObject({
			listed: 2,
			absorbs: 1,
			decisions: { mandated: 1, unknown: 1 },
			executions: 1,
			confirmedRepeats: 1,
		});
		expect(report.operations.find((item) => item.operationId === "work")?.summary.executions).toBe(1);
		const mislabeled = run("new", { operationId: "third", start: 3100 });
		expect(analyze([control, op([mislabeled], "third")]).report.summary.confirmedRepeats).toBeNull();
	});
	it("未启动的放弃须由清单明确确认。交回中确认已经合入的仅吸收操作留作对照", () => {
		const early = op([], "early", undefined, {
			mode: undefined,
			publicIntent: "AUTO_ROUTE_FROM_TOPOLOGY",
			status: "PENDING",
			landingStatus: null,
			validationRecords: undefined,
		});
		const integrated = op([], "ahead", undefined, { landingStatus: "ABSORBED_ONLY" });
		const ok = op([run("a")]);
		expect(analyze([early, integrated, ok]).report.summary.complete).toBe(false);
		early.abandonedBeforeValidation = true;
		expect(analyze([early, integrated, ok]).report.summary).toMatchObject({
			listed: 2,
			abandoned: 1,
			absorbs: 1,
			confirmedRepeats: 0,
			complete: true,
		});
		const conflict = analyze([early, { ...early, role: "absorb" }, ok]);
		expect(conflict.report.summary.complete).toBe(false);
		expect(conflict.metrics.repeatedOperations).toBe(0);
		expect(conflict.report.operations[0].conflicts).toHaveLength(2);
	});
	it("错行也能撤证，相对路径与等价绝对路径不冲突，显式原位置需摘要", () => {
		const first = run("a");
		const item = op([first]);
		if (!first.command) throw new Error("fixture");
		const relative = { ...item, attempts: [{ ...first, command: { ...first.command, path: "./a-command" } }] };
		expect(analyze([item, relative]).report).toEqual(analyze([item]).report);
		const bad = write("bad", {
			version: 1,
			batch: "rev",
			asOf: iso(5000),
			selection: "census",
			operations: [item, { attempts: [{ command: { ...first.command, validity: "withdrawn" } }] }],
		});
		const revoked = replay(bad.path);
		expect(revoked.report.summary.executions).toBe(0);
		expect(revoked.report.operations[0].attempts[0].traces[0].problem).toBe("withdrawn");
		expect(revoked.locations.some((loc) => loc.fields?.includes("taskId"))).toBe(true);
		copyFileSync(first.command.path, join(dir, "archived"));
		first.command.originalPath = first.command.path;
		first.command.path = "archived";
		expect(analyze([item]).report.summary.exits.passed).toBe(1);
		delete first.command.sha256;
		expect(analyze([item]).report.rejected).toHaveLength(1);
	});
	it("失败后重验、范围缩小、候选变化与规则要求不混淆", () => {
		const failed = run("failed", { exit: 1 });
		const fixed = run("fixed", { start: 3000, facts: { reason: "after_failure", prior: prior(failed) } });
		const error = analyze([op([failed, fixed])]);
		expect(error.report.summary.decisions.after_failure).toBe(1);
		expect(formatSummary(error)).toContain("失败 1");
		const initial = run("root", { coverage: ["root-tests", "web"] });
		const narrower = run("narrow", { start: 3000, facts: { reason: "scope_changed", prior: prior(initial) } });
		const tree = "e".repeat(40);
		const changed = run("changed", {
			start: 4500,
			binding: { treeOid: tree },
			facts: { snapshot: { ...snapshot, tree }, reason: "candidate_changed", prior: prior(initial) },
		});
		const env = run("env", {
			start: 6000,
			binding: { environmentFingerprintSha256: hash("change") },
			facts: { reason: "environment_changed", prior: prior(initial) },
		});
		const forced = run("forced", {
			start: 7500,
			facts: { reason: "required", trigger: "policy", prior: prior(initial) },
		});
		expect(analyze([op([initial, narrower, changed, env, forced])]).report.summary.decisions).toEqual({
			initial: 1,
			unknown: 1,
			necessary: 1,
			candidate_changed: 1,
			mandated: 1,
		});
	});
	it("零命令、未签发均不能把前树收据用于新树。失败和收据环境错配不产生候选", () => {
		const first = run("a");
		const receipt = strictReceipt();
		const tree = "d".repeat(40);
		const plan = write("plan", {
			schemaVersion: 2,
			requiredExecutorCapabilities: [capability],
			validationScope: "review_only",
			commands: [],
			candidateBinding: {
				fixedBaseCommitSha: snapshot.base,
				candidateHeadSha: snapshot.candidate,
				candidateTreeOid: tree,
			},
		});
		const baseFacts = {
			version: 1,
			taskId: owner.taskId,
			operationId: "zero",
			attemptId: "review",
			target: "target-1",
			capability,
			snapshot: { ...snapshot, tree },
			netChangeSha256: hash("unchanged"),
			dependenciesSha256: hash("same"),
			receiptEnvironmentKeySha256: hash("runtime"),
			planSha256: plan.sha256,
			action: "reuse",
			reason: "covered",
			trigger: "policy",
			prior: prior(first, "eligible", receipt),
			decidedAtMs: 2400,
		};
		const review = op([{ id: "review", receipt, facts: write("facts", baseFacts) }], "zero", plan);
		const gap = run("gap", {
			start: 3000,
			binding: { treeOid: tree },
			facts: { snapshot: { ...snapshot, tree }, reason: "packaged_dist_present", prior: prior(first, "unissued") },
		});
		const failed = run("failed", {
			start: 4500,
			exit: 1,
			facts: { reason: "packaged_dist_present", prior: prior(first, "unissued") },
		});
		const mismatch = run("bad-env", {
			start: 6000,
			receipt,
			facts: {
				receiptEnvironmentKeySha256: hash("foreign"),
				prior: prior(first, "eligible", receipt),
				reason: "not_found",
			},
		});
		const { report } = analyze([op([first, gap, failed, mismatch]), review]);
		expect(report.summary.decisions).toEqual({ initial: 1, unknown: 4 });
		expect(report.summary.needs.some((gap) => gap.provider === "receipt")).toBe(true);
	});
	it("绑定可空，协议冲突未知；规划复用与子套件收据不能代替整条命令", () => {
		const plan = write("affected", {
			schemaVersion: 2,
			validationScope: "affected",
			requiredExecutorCapabilities: ["task_validation_reuse_v1"],
			taskValidation: { outcome: "reuse", testedSnapshot: snapshot },
			commands: [{}],
			candidateBinding: { fixedBaseCommitSha: null, candidateHeadSha: null, candidateTreeOid: null },
		});
		const first = run("a", { facts: { planSha256: plan.sha256 } });
		const operation = analyze([op([first], "work", plan)]).report.operations[0];
		expect(operation.finalPlan).toMatchObject({ commands: 1, plannedValidation: { outcome: "reuse" } });
		expect(operation.attempts[0].issues).toContain("capability_mismatch");
		const outer = ["/bin/npm", "run", "check:full:incremental", "--", "--ledger", "x"];
		const original = run("root", { binding: { argv: outer }, command: { argv: outer } });
		const receipt = strictReceipt();
		const again = run("repeat", {
			start: 3000,
			binding: { argv: outer },
			command: { argv: outer },
			receipt,
			facts: { prior: prior(original, "eligible", receipt), reason: "not_found" },
		});
		const result = analyze([op([original, again])]);
		expect(result.report.summary.potential.candidates).toBe(0);
		expect(result.report.operations[0].attempts.find((row) => row.id === "repeat")?.receipt?.direct).toBe(false);
	});
	it("同毫秒关联可核对，局部时间错误不清空有效区间", () => {
		const first = run("a");
		const retry = run("retry", {
			start: 3000,
			facts: {
				decidedAtMs: 3000,
				reason: "required",
				trigger: "user",
				prior: { ...prior(first), observedAtMs: 3000 },
				timing: {
					queue: [2500, 3000],
					compute: [3000, 4000],
					delivery: [4000, 4400],
					resume: [4401, 4500],
					blocked: [1, 5],
				},
			},
		});
		const result = analyze([op([first, retry])]).report;
		expect(result.summary.decisions.mandated).toBe(1);
		expect(result.operations[0].timing).toMatchObject({
			queue: { unionMs: 500 },
			compute: { unionMs: 1000 },
			delivery: { unionMs: 400 },
			blocked: { unionMs: null },
			resume: { unionMs: null },
		});
	});
	it("命令行在软链父目录支持草稿到回放、脱敏报错与退出码", () => {
		const cli = resolve("scripts/ade-handback-replay/cli.ts");
		const alias = join(dir, "cli.ts");
		symlinkSync(cli, alias);
		const execute = (...args: string[]) =>
			spawnSync(process.execPath, ["--import", "tsx", alias, ...args], { encoding: "utf8" });
		const temp = join(dir, "temporary");
		const actual = join(dir, "actual");
		mkdirSync(actual);
		symlinkSync(actual, temp);
		const control = op([], "one", undefined, { mode: "public-absorb", landingStatus: "ABSORBED_ONLY" });
		if (!control.state) throw new Error("fixture");
		const prepared = execute("--draft", "local", control.state.path);
		expect(prepared.status, prepared.stderr).toBe(0);
		const file = join(temp, "batch.json");
		writeFileSync(file, prepared.stdout);
		const read = execute(file, "--json");
		expect(read.status, read.stderr).toBe(0);
		expect(JSON.parse(read.stdout).report.summary.absorbs).toBe(1);
		expect(execute("--help").stdout).toContain("--draft");
		expect(execute("--oops").status).toBe(2);
		writeFileSync(file, "[invalid");
		const invalid = execute(file);
		expect(invalid.status).toBe(1);
		expect(invalid.stderr).toContain("invalid");
		expect(invalid.stderr).not.toContain(dir);
		expect(readFileSync(file, "utf8")).toBe("[invalid");
	});

	it("缺省摘要与同一原件显式摘要去重，前证后有同目标失败则降为待核实", () => {
		const first = run("first");
		const item = op([first]);
		if (!item.state) throw new Error("fixture");
		const alias = { ...item, state: { path: item.state.path, validity: "active" as const } };
		expect(analyze([item, alias]).metrics.repeatedOperations).toBe(1);
		const receipt = strictReceipt();
		const failure = run("failure", {
			start: 3200,
			exit: 1,
			facts: { prior: prior(first), reason: "required", trigger: "user" },
		});
		const stale = run("stale", {
			start: 5200,
			receipt,
			facts: { prior: prior(first, "eligible", receipt), reason: "not_found" },
		});
		const result = analyze([op([first, failure, stale])]).report;
		expect(result.summary.potential.candidates).toBe(0);
		expect(result.operations[0].attempts.find((row) => row.id === "stale")?.issues).toContain("later_failure");
	});
});

describe("补证冲突与协议边界", () => {
	it("已知摘要撤回在读取归档副本前生效，优先于路径过期", () => {
		const row = run("withdraw");
		if (!row.command) throw new Error("fixture");
		const original = row.command;
		row.command = { ...original, path: "absent-copy", originalPath: original.path };
		const good = op([row]);
		const bad = {
			attempts: [
				{ command: { ...original, validity: "withdrawn" } },
				{ command: { path: "absent-copy", validity: "expired" } },
			],
		};
		const result = replay(
			write("withdrawn", {
				version: 1,
				batch: "case",
				asOf: iso(10000),
				selection: "examples",
				operations: [good, bad],
			}).path,
		);
		expect(result.report.operations[0].attempts[0].traces[0].problem).toBe("withdrawn");
		expect(result.metrics.filesRead).toBe(4);
	});
	it("执行冲突不污染其他首次，任务树与基线工作树可有不同验证义务", () => {
		const first = run("a");
		const other = run("b", { start: 3000 });
		const next = run("c", {
			start: 5000,
			binding: { context: "base-worktree" },
			facts: { reason: "scope_changed", prior: prior(first) },
		});
		const result = analyze([op([other, first, { ...other, id: "alias" }, next])]).report;
		expect(result.summary.decisions).toEqual({ initial: 1, necessary: 1, unknown: 2 });
	});
	it("只有计划能回指实测树且输入不变时才认跨树语义复核", () => {
		const first = run("a");
		const tree = "d".repeat(40);
		const plan = write("review", {
			schemaVersion: 2,
			requiredExecutorCapabilities: [capability],
			validationScope: "review_only",
			commands: [],
			candidateBinding: {
				fixedBaseCommitSha: snapshot.base,
				candidateHeadSha: snapshot.candidate,
				candidateTreeOid: tree,
			},
			taskValidation: { outcome: "reuse", testedSnapshot: snapshot },
		});
		const review = (env: string) =>
			op(
				[
					{
						id: "verify",
						facts: write("verify", {
							version: 1,
							operationId: "later",
							taskId: owner.taskId,
							attemptId: "verify",
							target: "target-1",
							capability,
							action: "review_only",
							snapshot: { ...snapshot, tree },
							trigger: "policy",
							reason: "covered",
							planSha256: plan.sha256,
							prior: prior(first, "eligible"),
							decidedAtMs: 3000,
							dependenciesSha256: hash("same"),
							netChangeSha256: hash("unchanged"),
							receiptEnvironmentKeySha256: hash(env),
						}),
					},
				],
				"later",
				plan,
			);
		expect(analyze([op([first]), review("runtime")]).report.summary.decisions.review_only).toBe(1);
		expect(analyze([op([first]), review("changed")]).report.summary.decisions.unknown).toBe(1);
	});
	it("零尝试对照、无状态文件、无复用能力的计划与异仓导入分别处理", () => {
		const control = op([], "only", undefined, {
			mode: "public-absorb",
			landingStatus: "ABSORBED_ONLY",
			validationRecords: undefined,
		});
		control.role = "absorb";
		const empty = analyze([control]);
		expect(empty.report.summary.needs).toHaveLength(0);
		expect(empty.report.operations[0].unaccounted).toBeNull();
		const missing = op([], "missing");
		delete missing.state;
		expect(analyze([missing]).report.operations[0].unaccounted).toBeNull();
		const plan = write("v1", { schemaVersion: 1, commands: [] });
		const attempt = run("a", { facts: { planSha256: plan.sha256 } });
		const other = run("b", { binding: { gitCommonDirectory: "/other/repository" } });
		if (!other.validation) throw new Error("fixture");
		const operation = op([attempt], "work", plan, { validationRecords: [attempt.validation, other.validation] });
		operation.imports = [other.validation];
		const result = analyze([
			operation,
			{ ...operation, imports: [other.validation, other.validation], abandonedBeforeValidation: false },
		]);
		expect(result.metrics.repeatedOperations).toBe(1);
		expect(result.report.operations[0].issues).toContain("import_unverified");
		expect(result.report.operations[0].attempts[0].issues).toContain("capability_mismatch");
	});
	it("明确要求重跑无复用主张，不附带新失败警告。缺结束时间也拒绝倒挂交付", () => {
		const first = run("a");
		const failure = run("b", {
			start: 3000,
			exit: 2,
			facts: { reason: "required", trigger: "user", prior: prior(first) },
		});
		const next = run("c", {
			start: 5200,
			command: { finishedAtUtc: null },
			facts: {
				reason: "required",
				trigger: "policy",
				prior: prior(first),
				timing: { delivery: [100, 200], resume: [200, 300] },
			},
		});
		const result = analyze([op([first, failure, next])]).report;
		expect(result.operations[0].attempts[2].issues).toEqual(["timing_invalid"]);
		expect(result.operations[0].timing.delivery.unionMs).toBeNull();
		expect(result.operations[0].timing.resume.unionMs).toBeNull();
	});
});

describe("工作版本协议与单任务汇总", () => {
	const planSha256 = hash("p");
	const binding = {
		planSha256,
		fixedBaseTip: snapshot.base,
		candidateHeadSha: snapshot.candidate,
		runtimeSha256: hash("runtime"),
		launcherSha256: hash("launcher"),
	};
	it("登记中断和漏测保持可回查，不把未启动或信号中断算作真实失败", () => {
		const stopped = run("a", {
			exit: 143,
			binding,
			command: { completionObservation: { interrupted: { signal: "SIGTERM", exitCode: 143 } } },
			validation: { status: "interrupted" },
		});
		const unavailable = run("b", {
			exit: 127,
			start: 3000,
			binding,
			command: { completionObservation: { notStarted: "tool_unavailable" } },
			validation: { status: "interrupted" },
		});
		const missed = run("c", {
			start: 5000,
			binding,
			command: { completionObservation: { contentStable: true, missingRequiredTests: ["private-case"] } },
			validation: { status: "rejected" },
		});
		const failed = run("d", {
			start: 7000,
			exit: 130,
			binding,
			command: {
				completionObservation: { interrupted: { signal: "SIGINT", exitCode: 130 }, reportedFailure: true },
			},
		});
		const result = analyze([
			op([stopped, unavailable, missed, failed], "work", undefined, { handbackMode: capability }),
		]);
		const attempts = result.report.operations[0].attempts;
		expect(attempts.map((row) => row.exit)).toEqual(["interrupted", "not_started", "unconfirmed", "failed"]);
		expect(attempts.every((row) => row.validationLinked)).toBe(true);
		expect(result.report.summary).toMatchObject({
			notStarted: 1,
			executions: 3,
			exits: { interrupted: 1, failed: 1, unconfirmed: 1 },
		});
		expect(attempts[2].issues).toContain("required_tests_missing");
		expect(JSON.stringify(result)).not.toContain("private-case");
	});
	it("原生候选和协议优先，摘要不能补出命令、前证或节省", () => {
		const first = run("a", { binding });
		delete first.facts;
		const handback = op([first], "work", undefined, { handbackMode: capability });
		const line = {
			plan: planSha256,
			tree: snapshot.tree,
			candidate: snapshot.candidate,
			required: ["root-tests"],
			exitCode: 0,
		};
		const summary = {
			operation: "work",
			attempts: [line],
			unknownAttempts: 0,
			reviewOnly: 1,
			queueAdmissions: 2,
			queueTimeouts: 0,
			queueSeconds: 10,
		};
		handback.workSummary = write("summary", {
			operations: [summary, { ...summary, operation: "private-other" }],
			incomplete: 0,
		});
		const result = analyze([handback]);
		expect(result.report.operations[0].upstream).toMatchObject({ consistent: true, reviewOnly: 1, queueSeconds: 10 });
		expect(result.report.operations[0].timing.queue.unionMs).toBeNull();
		expect(result.report.summary).toMatchObject({
			layers: [{ capability, executions: 1 }],
			confirmedRepeats: null,
			potential: { candidates: 0 },
		});
		expect(result.templates[0]).toMatchObject({ snapshot, capability, planSha256 });
		expect(JSON.stringify(result)).not.toContain("private-other");
		handback.workSummary = write("summary", { operations: [{ ...summary, attempts: [line, line] }], incomplete: 0 });
		expect(analyze([handback]).report.operations[0].issues).toContain("summary_mismatch");
		const aliased = analyze([{ ...handback, attempts: [first, { ...first, id: "other" }] }]).report;
		expect(aliased.operations[0].upstream?.consistent).toBe(false);
		expect(aliased.summary.layers[0].capability).toBe("unknown");
		handback.workSummary = write("summary", { operations: [summary], incomplete: 0 });
		const missing = analyze([
			{ ...handback, attempts: [first, { id: "missing", command: { path: "absent", validity: "active" } }] },
		]).report;
		expect(missing.operations[0].upstream?.consistent).toBe(false);
		handback.workSummary = write("summary", { operations: [summary, summary], incomplete: 0 });
		expect(analyze([handback]).report.operations[0].issues).toContain("summary_unverified");
	});
	it("回执和尝试声明分别与候选核对，不能沿用最终计划", () => {
		const mismatch = run("a", { binding, validation: { candidateHeadSha: "e".repeat(40) }, facts: { planSha256 } });
		const wrongBase = run("b", {
			binding,
			start: 3000,
			facts: { planSha256, snapshot: { ...snapshot, base: "f".repeat(40) } },
		});
		const wrongProtocol = run("c", { binding, start: 5000, facts: { planSha256, capability: "legacy" } });
		const report = analyze([
			op([mismatch, wrongBase, wrongProtocol], "work", undefined, { handbackMode: capability }),
		]).report;
		expect(report.operations[0].attempts[0].issues).toContain("validation_mismatch");
		expect(report.operations[0].attempts[1].issues).toContain("facts_mismatch");
		expect(report.operations[0].attempts[2].issues).toContain("capability_mismatch");
		expect(report.summary.decisions).toEqual({ unknown: 3 });
	});
	it("原生工作版本复核须与计划及版本相符，零命令结果不证明本轮实跑", () => {
		const version = hash("v");
		const plan = write("p", {
			schemaVersion: 2,
			requiredExecutorCapabilities: [capability],
			taskValidation: { outcome: "reuse", testedSnapshot: snapshot, work: { version } },
			obligations: { role: "review_only" },
			validationScope: "review_only",
			commands: [],
		});
		const result = {
			validationScope: "review_only",
			role: "review_only",
			testedSnapshot: snapshot,
			planSha256: plan.sha256,
			version,
		};
		const entry = op([], "work", plan, { handbackMode: capability, taskValidationResult: result });
		const report = analyze([entry]).report;
		expect(report.operations[0].work).toMatchObject({ version, role: "review_only" });
		expect(report.summary.executions).toBe(0);
		expect(report.summary.layers[0].capability).toBe(capability);
		expect(report.summary.complete).toBe(false);
		expect(report.operations[0].issues).not.toContain("no_attempts");
		const wrong = op([], "work", plan, {
			handbackMode: capability,
			taskValidationResult: { ...result, version: hash("other") },
		});
		expect(analyze([wrong]).report.operations[0].issues).toContain("work_result_unverified");
	});
	it("未启动按已核实身份计数，悬而未决或冲突的尝试不增计", () => {
		const options = {
			exit: 127,
			binding,
			command: { completionObservation: { notStarted: "tool_unavailable" } },
			validation: { status: "interrupted" },
		};
		const first = run("never", options);
		const intent = run("intent", { ...options, start: 3000, status: "INTENT_PERSISTED" });
		const report = analyze([
			op([first, { ...first, id: "alias" }, intent], "work", undefined, { handbackMode: capability }),
		]).report;
		expect(report.summary).toMatchObject({ notStarted: 0, executions: 0 });
		expect(report.summary.layers[0].capability).toBe("unknown");
		expect(report.operations[0].attempts.find((row) => row.id === "intent")?.exit).toBe("unresolved");
	});
	it("辅助字段异常保留原始退出和时长，完成矛盾由执行器核对", () => {
		const attempted = run("a", { exit: 1, command: { completionObservation: { interrupted: {}, failed: null } } });
		const conflict = run("b", {
			start: 3000,
			command: { completionObservation: { reportedFailure: true, contentStable: true } },
		});
		const result = analyze([op([attempted, conflict])]).report;
		expect(result.summary).toMatchObject({ actual: { commandMs: 2000 }, exits: { failed: 1, unconfirmed: 1 } });
		expect(result.summary.needs).toContainEqual({ code: "completion_conflict", provider: "executor", count: 1 });
	});
	it("空对照仍标清单不完整，已绑定的旧计划不得声明 v2", () => {
		const control = op([], "control", undefined, { mode: "public-absorb", landingStatus: "ABSORBED_ONLY" });
		control.role = "absorb";
		control.complete = false;
		const plan = write("legacy", { schemaVersion: 1, commands: [] });
		const row = run("x", { binding: { ...binding, planSha256: plan.sha256 } });
		delete row.facts;
		const work = op([row], "work", plan, { handbackMode: capability, taskValidationResult: false });
		const result = analyze([control, work]).report;
		expect(result.operations[0].issues).toContain("inventory_incomplete");
		expect(result.operations[1].issues).toContain("work_result_unverified");
		expect(result.operations[1].attempts[0].issues).toContain("capability_mismatch");
		expect(result.summary.layers[0].capability).toBe("unknown");
	});
});
