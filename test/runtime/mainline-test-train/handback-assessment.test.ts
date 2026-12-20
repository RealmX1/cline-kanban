import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { baselineWebInputs, parsePlannerCliArgs } from "../../../scripts/plan-base-branch-sync-validation";
import { externalTrackerId, hasRequiredWebInventory, regressionPath } from "../../../scripts/run-handback-assessment";
import {
	evaluateHandback,
	type HandbackPlan,
	type Observations,
	observationsSchema,
	previewHandback,
} from "../../../src/mainline-test-train/handback-assessment";
import {
	canContinueAfterFailure,
	captureHandbackSegment,
	evidenceDigest,
	type FileEvidence,
	type HandbackSegment,
} from "../../../src/mainline-test-train/handback-evidence";
import {
	handbackSubject,
	readObservations,
	requireNewHandback,
	revokeHandback,
	saveObservations,
	saveSupplement,
} from "../../../src/mainline-test-train/handback-history";
import { evaluateTaskMessagePreflightGuard } from "../../../src/mainline-test-train/mainline-train-alert-remediation-dispatcher";
import { requestHandbackAdvice } from "../../../src/mainline-test-train/train-failure-assessment";
import { linkValidationDependencies } from "../../../src/validation-cache/validation-worktree";

const file = "web-ui/src/utils/format-compact-elapsed.test.ts";
const guard = "test/runtime/example.test.ts";
const now = 10000;
function fixture() {
	const plan: HandbackPlan = {
		binding: {
			baseRef: "main",
			fixedBaseCommitSha: "a".repeat(40),
			candidateHeadSha: "b".repeat(40),
			candidateTreeOid: "c".repeat(40),
			policySha256: "d".repeat(64),
			dirtyPaths: [],
			worktreeDirty: false,
		},
		scope: {
			requiredAffectedTests: [guard],
			allWebTests: [file],
			changedFiles: ["src/example.ts"],
			blockers: [],
			unknownReasons: [],
		},
		platformKey: "mac",
		rootEnvironment: "e".repeat(64),
		webEnvironment: "f".repeat(64),
		baseTree: "d".repeat(40),
		manifest: "a".repeat(64),
		rootFiles: [guard],
		webFiles: [file],
		packaged: false,
	};
	const red: FileEvidence = {
		file,
		passed: 1,
		total: 2,
		failures: [
			{
				line: 14,
				column: 2,
				test: "f".repeat(64),
				error: "c".repeat(64),
				source: createHash("sha256").update(readFileSync(file)).digest("hex"),
			},
		],
	};
	const segment = (f: FileEvidence): HandbackSegment => ({
		name: "web:test",
		exitCode: Number(!!f.failures.length),
		signal: null,
		files: [structuredClone(f)],
	});
	const pass = () => segment({ ...red, passed: 2, failures: [] });
	const evidence: Observations = {
		schemaVersion: 1,
		kind: "handback-observations",
		planDigest: evidenceDigest(plan),
		startedAtMs: now - 1,
		exitCode: 1,
		segments: [
			...["lint", "typecheck", "web:typecheck", "test:policy"].map((name) => ({
				name,
				exitCode: 0,
				signal: null,
				files: [],
			})),
			segment(red),
			{
				name: "precommit-safe",
				exitCode: 0,
				signal: null,
				files: [{ file: guard, total: 1, passed: 1, failures: [] }],
			},
		],
		probes: [{ file, candidate: [pass(), pass()], baseline: [pass(), segment(red)] }],
		advice: { severity: "warning", recommendation: "accept_disjoint" },
	};
	return { plan, evidence, red, pass, fail: () => segment(red) };
}

function withTrain(plan: HandbackPlan) {
	plan.train = {
		schemaVersion: 2,
		requiredExecutorCapabilities: ["train_conditional_acceptance_v1"],
		candidateBinding: plan.binding,
		preLandMainlineHealthGate: {
			mode: "train_conditional_acceptance_v1",
			platformKey: plan.platformKey,
			requiredAffectedTests: [guard],
			decision: {
				runId: "train-x",
				targetCommitSha: "a".repeat(40),
				targetTreeOid: plan.baseTree,
				rootEnvironmentKeySha256: plan.rootEnvironment,
				webEnvironmentKeySha256: plan.webEnvironment,
				failureFingerprint: "b".repeat(64),
				failedTestFiles: [file],
				severity: "error",
				issuedAtMs: now - 100,
				expiresAtMs: now + 100,
				revoked: false,
			},
		},
	};
}
describe("交回失败评估", () => {
	it("任务隔离复验使用任务独立安装，列车仍默认使用主仓，双方均排除 dist", () => {
		const dir = mkdtempSync(join(tmpdir(), "handback-deps-"));
		try {
			const task = join(dir, "task");
			const main = join(dir, "main");
			for (const root of [task, main]) {
				for (const path of ["node_modules", "web-ui/node_modules", "dist"])
					mkdirSync(join(root, path), { recursive: true });
				writeFileSync(join(root, "dist/cli.js"), "packaged");
			}
			const probe = join(dir, "probe");
			const train = join(dir, "train");
			linkValidationDependencies(task, join(main, ".git"), probe, "task");
			linkValidationDependencies(task, join(main, ".git"), train);
			for (const [path, source] of [
				[probe, task],
				[train, main],
			]) {
				for (const name of ["node_modules", "web-ui/node_modules"])
					expect(realpathSync(join(path, name))).toBe(realpathSync(join(source, name)));
				expect(existsSync(join(path, "dist/cli.js"))).toBe(false);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("只在固定基线后的单链归因，允许主线为整合提交第一父，分叉时不猜测", () => {
		expect(regressionPath("b", "c", "a b\nc a")).toEqual(["a", "c"]);
		expect(regressionPath("b", "h", "a b\nc a\nh b c\n")).toEqual(["a", "c", "h"]);
		expect(regressionPath("b", "h", "a older\nc a\nh b c")).toEqual([]);
		expect(regressionPath("b", "h", "a b\nc b\nh b c")).toEqual([]);
	});
	it("先排除已结案、已删除和交回本卡，再核对跟踪标记唯一性", () => {
		const marker = "[handback-failure:key]";
		const history = ["done", "trash"].map((id) => ({ id, cards: [{ id, prompt: marker }] }));
		const active = { id: "in_progress", cards: [{ id: "self", prompt: marker }] };
		const tracker = { id: "review", cards: [{ id: "fix", prompt: "", taskDescription: marker }] };
		expect(externalTrackerId([...history, active], "self", marker)).toBeNull();
		expect(externalTrackerId([...history, active, tracker], "self", marker)).toBe("fix");
		active.cards.push({ id: "second", prompt: marker });
		expect(externalTrackerId([active, tracker], "self", marker)).toBeNull();
	});
	it("纯中断可重新采证，漂移前的真实失败保留但不可补证", () => {
		const dir = mkdtempSync(join(tmpdir(), "handback-drift-"));
		try {
			const { plan, evidence } = fixture();
			const drift = { name: "collection_invalidated", signal: null, exitCode: 2, files: null };
			const retry = saveObservations(dir, "candidate", [], plan, {
				...evidence,
				exitCode: 2,
				segments: [drift],
				probes: [],
				advice: null,
			});
			expect(() => readObservations(dir, retry)).toThrow(/重新 collect/);
			requireNewHandback(dir, handbackSubject(plan));
			evidence.segments.push(drift);
			const digest = saveObservations(dir, "candidate", [], plan, evidence);
			expect(() => readObservations(dir, digest)).toThrow(/禁止补证/);
			expect(() => requireNewHandback(dir, handbackSubject(plan))).toThrow(/已有记录/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("补证再次中断仍保留首次失败，拒绝反复抽样", () => {
		const dir = mkdtempSync(join(tmpdir(), "handback-once-"));
		try {
			const { plan, evidence } = fixture();
			evidence.advice = null;
			const digest = saveObservations(dir, "candidate", [], plan, evidence);
			const delta = {
				segments: [{ name: "supplement_interrupted", signal: "SIGTERM", exitCode: 2, files: null }],
				probes: [],
				advice: null,
			};
			saveSupplement(dir, digest, delta);
			const record = readObservations(dir, digest);
			expect(record.originalExitCode).toBe(1);
			expect(evaluateHandback(plan, record.evidence, now, true).disposition).toBe("retry");
			expect(() => saveSupplement(dir, digest, delta)).toThrow();
			expect(() => requireNewHandback(dir, handbackSubject(plan))).toThrow(/已有记录/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it.each(["typecheck", "web:typecheck"])("%s 诊断退出 2 必须阻断并保留失败索引", (name) => {
		const { plan, evidence } = fixture();
		evidence.exitCode = 2;
		evidence.segments = [{ name, exitCode: 2, signal: null, files: [] }];
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("static_check");
		const dir = mkdtempSync(join(tmpdir(), "handback-tsc-"));
		try {
			const digest = saveObservations(dir, "candidate", [], plan, evidence);
			expect(readObservations(dir, digest).evidence.exitCode).toBe(2);
			expect(() => requireNewHandback(dir, handbackSubject(plan))).toThrow(/已有记录/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("仅从基线移除已确认新增的文件，普通丢失输入仍待核查", () => {
		expect(parsePlannerCliArgs(["--json", "--handback-scope"]).handbackScope).toBe(true);
		const inputs = ["src/added.ts", "../src/new.ts", "src/missing.ts"];
		expect(baselineWebInputs("/repo", inputs, new Set(["web-ui/src/added.ts", "src/new.ts"]))).toEqual([
			"src/missing.ts",
		]);
	});
	it.each([1, 2, 130, 143])("进程退出 %i 后只补缺失分段和意见，首次失败与有效期不变", (code) => {
		const { plan, evidence } = fixture();
		const dir = mkdtempSync(join(tmpdir(), "handback-supplement-"));
		const root = evidence.segments.pop();
		if (!root) throw Error("缺少夹具");
		const advice = evidence.advice;
		evidence.advice = null;
		evidence.exitCode = code;
		evidence.segments.push({ ...root, signal: "SIGTERM", exitCode: 143, files: null });
		try {
			const digest = saveObservations(dir, "candidate", [], plan, evidence);
			expect(evaluateHandback(plan, evidence, now, true).disposition).toBe("retry");
			const delta = { segments: [root], probes: [], advice };
			saveSupplement(dir, digest, delta);
			expect(readObservations(dir, digest).originalExitCode).toBe(code);
			const restored = readObservations(dir, digest).evidence;
			expect(evaluateHandback(plan, restored, now, true).disposition).toBe("conditional_preview");
			expect(restored.startedAtMs).toBe(evidence.startedAtMs);
			expect(restored.exitCode).toBe(1);
			expect(() => saveSupplement(dir, digest, delta)).toThrow();
			expect(JSON.parse(readFileSync(join(dir, `${digest}.json`), "utf8")).evidence).toEqual(evidence);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("全量中的非影响文件也须核验报告，拒绝空跑与动态跳过", () => {
		const { plan, evidence } = fixture();
		const extra = "test/extra.test.ts";
		const f = { file: extra, total: 0, passed: 0, skipped: 0, declaredSkipped: 0, failures: [] };
		plan.rootFiles.push(extra);
		evidence.planDigest = evidenceDigest(plan);
		evidence.segments.push({ name: "precommit-safe", exitCode: 0, signal: null, files: [f] });
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("incomplete_coverage");
		f.total = 1;
		f.skipped = 1;
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("incomplete_coverage");
		f.declaredSkipped = 1;
		expect(evaluateHandback(plan, evidence, now, true).disposition).toBe("conditional_preview");
	});
	it("已复现的候选失败优先于基线中断，未归属的探针非零也阻断", () => {
		const { plan, evidence, fail } = fixture();
		evidence.probes[0].baseline[0].signal = "SIGTERM";
		evidence.probes[0].candidate[0] = fail();
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("intermittent_flake");
		evidence.segments.push({ name: "supplement_interrupted", signal: "SIGTERM", exitCode: 2, files: null });
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("intermittent_flake");
		evidence.probes[0].candidate[1] = fail();
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("deterministic_regression");
		evidence.probes[0].candidate[0].files = null;
		expect(evaluateHandback(plan, evidence, now, true).disposition).toBe("blocked");
	});
	it("后端无 Web 影响才可跳过 Web 清单，Web 必跑项和运行时不可省略", () => {
		const { plan } = fixture();
		const scope = { ...plan.scope, allWebTests: [], requiredAffectedTests: ["test/a.test.ts"] };
		expect(hasRequiredWebInventory(scope, false)).toBe(true);
		expect(hasRequiredWebInventory(scope, true)).toBe(false);
		expect(hasRequiredWebInventory({ ...scope, requiredAffectedTests: ["web-ui/src/a.test.tsx"] }, false)).toBe(
			false,
		);
	});
	it("完整候选实测通过无需借用列车建议，跟踪卡不能是交回本卡", () => {
		const { plan, evidence, pass } = fixture();
		plan.source = "candidate";
		plan.taskId = "my-task";
		withTrain(plan);
		evidence.planDigest = evidenceDigest(plan);
		expect(previewHandback(plan, evidence, now, "my-task").decision).toBeNull();
		evidence.exitCode = 0;
		evidence.segments[4] = pass();
		evidence.probes = [];
		expect(previewHandback(plan, evidence, now, null)).toMatchObject({ disposition: "passed", decision: null });
	});
	it("仅确证整文件门控的环境测试允许标记不适用，其余跳过不算通过", () => {
		const { plan, evidence } = fixture();
		const gated = "test/example.integration.test.ts";
		evidence.segments.push({
			name: "runtime-integration-parallel",
			signal: null,
			exitCode: 0,
			files: [{ file: gated, total: 2, passed: 0, skipped: 2, failures: [] }],
		});
		plan.rootFiles.push(gated);
		plan.scope.requiredAffectedTests.push(gated);
		evidence.planDigest = evidenceDigest(plan);
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("incomplete_coverage");
		plan.inactiveIntegrations = [gated];
		evidence.planDigest = evidenceDigest(plan);
		expect(evaluateHandback(plan, evidence, now, true).disposition).toBe("conditional_preview");
	});
	it("候选 0/2、自然基线同签名、无交集、覆盖完整才预览；不改原始失败", () => {
		const { plan, evidence } = fixture();
		const raw = JSON.stringify(evidence);
		const restored = observationsSchema.parse(JSON.parse(raw));
		expect(previewHandback(plan, restored, now, null)).toMatchObject({
			disposition: "needs_evidence",
			decision: null,
			reason: "tracking_unconfirmed",
		});
		const preview = previewHandback(plan, restored, now, "12345");
		expect(preview).toMatchObject({
			previewOnly: true,
			disposition: "conditional_preview",
			originalExitCode: 1,
			decision: { requiredExecutorCapabilities: ["candidate_failure_acceptance_v1"] },
		});
		expect(preview.decision).not.toHaveProperty("commands");
		expect(JSON.stringify(evidence)).toBe(raw);
		expect(previewHandback(plan, restored, now + 86400000, "12345").decision).toBeNull();
	});
	it("基线已有 error 仅在候选补证通过且建议有效时预览", () => {
		const { plan, evidence, pass } = fixture();
		withTrain(plan);
		evidence.planDigest = evidenceDigest(plan);
		evidence.probes = [];
		expect(previewHandback(plan, evidence, now, "owner").decision).toBeNull();
		evidence.segments[4] = pass();
		evidence.exitCode = 0;
		expect(previewHandback(plan, evidence, now, "owner").decision).toMatchObject({
			requiredExecutorCapabilities: ["train_conditional_acceptance_v1"],
			expiresAtMs: now + 100,
		});
		expect(previewHandback(plan, evidence, now + 100, "owner").decision).toBeNull();
		if (plan.train) plan.train.preLandMainlineHealthGate.decision.revoked = true;
		evidence.planDigest = evidenceDigest(plan);
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("train_changed_or_unsafe");
	});
	it.each([1, 2])("候选复现 %i/2，AI 无权降级", (count) => {
		const { plan, evidence, fail } = fixture();
		for (let i = 0; i < count; i++) evidence.probes[0].candidate[i] = fail();
		expect(evaluateHandback(plan, evidence, now, true)).toMatchObject({
			disposition: "blocked",
			reason: count === 1 ? "intermittent_flake" : "deterministic_regression",
		});
	});
	it("中断不作复验失败或成功，基线正常通过及改写断言不作同签名", () => {
		const { plan, evidence, pass, fail } = fixture();
		evidence.probes[0].baseline[1] = pass();
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("baseline_not_reproduced");
		const other = fail();
		if (other.files) other.files[0].failures[0].line++;
		evidence.probes[0].baseline[1] = other;
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("different_failure");
		other.signal = "SIGTERM";
		expect(evaluateHandback(plan, evidence, now, true).disposition).toBe("retry");
	});
	it("Web 后根分段、契约护栏或静态缺失时不得放行，后续非零仍阻断", () => {
		const { plan, evidence } = fixture();
		const last = evidence.segments.pop();
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("incomplete_coverage");
		if (!last) throw Error("缺少夹具");
		evidence.segments.push({ ...last, exitCode: 1, files: null });
		expect(evaluateHandback(plan, evidence, now, true).disposition).toBe("blocked");
		evidence.segments.pop();
		evidence.segments.push(last);
		evidence.segments.shift();
		expect(evaluateHandback(plan, evidence, now, true).reason).toBe("incomplete_coverage");
	});
	it.each(["policySha256", "candidateHeadSha", "candidateTreeOid", "fixedBaseCommitSha"] as const)(
		"恢复时校验 %s",
		(key) => {
			const { plan, evidence } = fixture();
			plan.binding[key] = "0".repeat(40);
			expect(previewHandback(plan, evidence, now, "owner").decision).toBeNull();
		},
	);
	it("受保护、影响交集、范围未知、未审核断言、报告损坏、AI 缺失一律拒绝", () => {
		const { plan, evidence, red } = fixture();
		const assess = () => {
			evidence.planDigest = evidenceDigest(plan);
			return evaluateHandback(plan, evidence, now, true);
		};
		plan.scope.requiredAffectedTests.push(file);
		expect(assess().reason).toBe("protected_or_affected");
		plan.scope.requiredAffectedTests.pop();
		plan.scope.unknownReasons.push("web");
		expect(assess().disposition).toBe("needs_evidence");
		plan.scope.unknownReasons = [];
		evidence.advice = null;
		expect(assess().reason).toBe("missing_advice");
		for (const unsafe of [
			"web-ui/src/components/task-editor-dialog.interaction.test.tsx",
			"test/integration/owned-command-supervisor-recovery.integration.test.ts",
		]) {
			expect(canContinueAfterFailure({ ...evidence.segments[4], files: [{ ...red, file: unsafe }] })).toBe(false);
		}
		red.failures[0].line = 120;
		expect(canContinueAfterFailure({ ...evidence.segments[4], files: [red] })).toBe(false);
		expect(canContinueAfterFailure({ ...evidence.segments[4], files: null })).toBe(false);
	});
	it("分段实绩拒绝缺文件、未捕获错误、空跑、退出码与报告矛盾", async () => {
		const { red } = fixture();
		for (const [complete, files, code] of [
			[true, [red], 1],
			[false, [red], 1],
			[true, [], 0],
			[true, [red], 0],
		] as const) {
			const { segment } = await captureHandbackSegment("/unused", "web:test", [file], async (_, env) => {
				const output = env.KANBAN_HANDBACK_REPORT;
				if (!output) throw new Error("缺少路径");
				writeFileSync(output, JSON.stringify({ complete, files }));
				return { exitCode: code, signal: null };
			});
			expect(canContinueAfterFailure(segment)).toBe(complete && code === 1);
		}
	});
	it("模型只接收已审查的最小证据，必须逐项引用", async () => {
		const request = vi.fn(async () => ({
			severity: "warning" as const,
			recommendation: "accept_disjoint" as const,
			reason: "x",
			followup: "x",
			evidenceReferences: ["wrong"],
		}));
		expect(await requestHandbackAdvice(["test/auth.test.ts"], "id", request)).toBeNull();
		expect(request).not.toHaveBeenCalled();
		expect(await requestHandbackAdvice([file], "id", request)).toBeNull();
		expect(request).toHaveBeenCalledWith(
			[
				{
					testFile: file,
					evidenceId: "test-0",
					isolatedFailures: 0,
					parallelIntegration: false,
					verdict: "suspected_flake_or_cross_file_pollution",
				},
			],
			"id",
		);
	});
	it("重启、换参数及撤销不能重签或覆盖原始失败，损坏原件停止复核", () => {
		const dir = mkdtempSync(join(tmpdir(), "handback-history-"));
		try {
			const { plan, evidence } = fixture();
			const subject = handbackSubject(plan);
			const digest = saveObservations(dir, "candidate", [], plan, evidence);
			expect(readObservations(dir, digest).evidence.exitCode).toBe(1);
			expect(() => requireNewHandback(dir, subject)).toThrow(/已有记录/);
			expect(() => saveObservations(dir, "train", ["--require-full"], plan, { ...evidence, exitCode: 0 })).toThrow();
			revokeHandback(dir, digest);
			expect(() => readObservations(dir, digest)).toThrow(/撤销/);
			expect(() => requireNewHandback(dir, subject)).toThrow(/撤销/);
			const path = join(dir, `${digest}.json`);
			expect(JSON.parse(readFileSync(path, "utf8")).evidence.exitCode).toBe(1);
			writeFileSync(path, "{}");
			expect(() => readObservations(dir, digest)).toThrow(/摘要/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("跟踪卡的 Stop、搁置和结案均使跟踪失效", () => {
		for (const extra of [
			{ hasExplicitUserStop: true },
			{ isShelved: true },
			{ columnId: "trash" },
			{ stopCheckUnavailable: true },
		])
			expect(
				evaluateTaskMessagePreflightGuard({ taskId: "a", columnId: "in_progress", ...extra }, "a").blocked,
			).toBe(true);
	});
});
