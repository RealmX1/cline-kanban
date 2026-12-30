import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseLaunchdCliArgs } from "../../../scripts/install-mainline-test-train-launchd";
import {
	hasUnenumeratedWebImpact,
	inlineValidationWait,
	parsePlannerCliArgs,
} from "../../../scripts/plan-base-branch-sync-validation";
import { parseTier1ContractGateArgs } from "../../../scripts/run-sync-tier1-with-contract-guards";
import {
	type AffectedChecksJsonPlanInput,
	collectRuntimeLocalImportSpecifiersFromSource,
	computePolicySha256,
	DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY,
	DEFAULT_IDLE_DISPATCH_POLICY,
	deriveStableWorktreeLedgerId,
	extractWebUiVitestRuntimeAliasPaths,
	FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY,
	type MainlineTestTrainPolicyFile,
	mainlineTestTrainPolicyFileSchema,
	planBaseBranchSyncValidation,
	readAlertRemediationDispatchPolicyFromRepo,
	readIdleDispatchPolicyFromRepo,
	resolveAlertRemediationDispatchPolicy,
	resolveIdleDispatchPolicy,
	resolveLocalImportTarget,
	resolveWebUiRuntimeSharedDependencyGraph,
	type TrainProducerReadinessObservation,
} from "../../../src/mainline-test-train/base-branch-sync-validation-planner";
import { monitorAiTriageAndAttributionReportSchema } from "../../../src/mainline-test-train/mainline-failure-triage-and-attribution";
import { deriveMainlineHealthAssessment } from "../../../src/mainline-test-train/mainline-test-train-health-and-reverify";
import type {
	MainlineTrainRunRecord,
	PlatformGreenWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { mainlineTrainStageNameSchema } from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	captureFailureExecution,
	evaluateTrainFailure,
	matchesFailureDecision,
} from "../../../src/mainline-test-train/train-failure-assessment";

const BASE_COMMIT = "1111111111111111111111111111111111111111";
const HEAD_COMMIT = "2222222222222222222222222222222222222222";
const HEAD_COMMIT_2 = "4444444444444444444444444444444444444444";
const TREE_OID = "3333333333333333333333333333333333333333";
const SHA256_A = "a".repeat(64);
const SHA256_B = "b".repeat(64);

const REAL_POLICY_TEXT = readFileSync(resolve(process.cwd(), "test", "mainline-test-train-policy.json"), "utf8");
const REAL_POLICY: MainlineTestTrainPolicyFile = mainlineTestTrainPolicyFileSchema.parse(JSON.parse(REAL_POLICY_TEXT));
const REAL_POLICY_SHA = computePolicySha256(REAL_POLICY_TEXT);

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeWatermark(overrides: Partial<PlatformGreenWatermark> = {}): PlatformGreenWatermark {
	return {
		platformKey: "darwin-arm64-node22",
		osPlatform: "darwin",
		cpuArch: "arm64",
		nodeVersion: "v22.23.4",
		environmentKeySha256: SHA256_A,
		lastGreenCommitSha: BASE_COMMIT,
		lastGreenTreeOid: TREE_OID,
		lastGreenContentManifestSha256: SHA256_B,
		verifiedAtIso: "2026-12-13T04:00:00.000Z",
		trainRunId: "train-green-1",
		receiptPaths: {},
		...overrides,
	};
}

function makeFailedRun(overrides: Partial<MainlineTrainRunRecord> = {}): MainlineTrainRunRecord {
	return {
		schemaVersion: 1,
		runId: "train-red-1",
		gitCommonDirectory: "/tmp/repo/.git",
		baseRef: "main",
		platformKey: "darwin-arm64-node22",
		environmentKeySha256: SHA256_A,
		previousWatermarkCommitSha: BASE_COMMIT,
		targetCommitSha: "9999999999999999999999999999999999999999",
		targetTreeOid: TREE_OID,
		batchedCommitShas: ["9999999999999999999999999999999999999999"],
		status: "failed",
		startedAtIso: "2026-12-13T04:30:00.000Z",
		concludedAtIso: "2026-12-13T04:45:00.000Z",
		stages: [],
		failingTestFiles: ["test/runtime/example.test.ts"],
		receiptPaths: {},
		triageReportPath: "/tmp/triage.json",
		...overrides,
	};
}

function makeAffectedPlan(overrides: Partial<AffectedChecksJsonPlanInput> = {}): AffectedChecksJsonPlanInput {
	return {
		changedFiles: [],
		runWebTypecheck: false,
		webSkipReason: "no web-ui or shared runtime contract changes",
		webTestMode: "skip",
		webRelatedInputFiles: [],
		rootRelatedInputFiles: [],
		explicitPrecommitTestFiles: [],
		precommitTestMode: "related",
		selectedPrecommitTestFiles: [],
		truncatedPrecommitOverflowFiles: [],
		totalAffectedPrecommitCount: 0,
		maxPrecommitFiles: 60,
		selectedIntegrationTestFiles: [],
		truncatedIntegrationOverflowFiles: [],
		highBlastRadiusMatches: [],
		platformSpecificMatches: [],
		policyEnabled: true,
		...overrides,
	};
}

function makeReadiness(overrides: Partial<TrainProducerReadinessObservation> = {}): TrainProducerReadinessObservation {
	return {
		platformKey: "darwin-arm64-node22",
		osPlatform: "darwin",
		cpuArch: "arm64",
		watermark: makeWatermark(),
		latestRun: null,
		activeTrainLockPresent: false,
		launchdAgentLoaded: true,
		allowBootstrapTrigger: false,
		allowDeferWhenTrainRed: false,
		nowMs: Date.parse("2026-12-13T05:00:00.000Z"),
		...overrides,
	};
}

describe("base-branch-sync-validation-planner", () => {
	it("任何 Web 运行时输入漏枚举均需补证，包括资源和 related 混合改动", () => {
		const related = makeAffectedPlan({
			webTestMode: "related",
			webRelatedInputFiles: ["src/a.ts", "../src/shared.ts"],
		});
		expect(hasUnenumeratedWebImpact("/repo", related, ["web-ui/src/a.ts", "src/shared.ts"])).toBe(false);
		expect(hasUnenumeratedWebImpact("/repo", related, ["web-ui/src/a.ts", "web-ui/public/a.svg"])).toBe(true);
		expect(hasUnenumeratedWebImpact("/repo", makeAffectedPlan({ webTestMode: "skip" }), ["web-ui/src/x.json"])).toBe(
			true,
		);
	});
	it("extractWebUiVitestRuntimeAliasPaths 覆盖多行尾逗号别名且排除纯类型 app-router", () => {
		const vitestText = readFileSync(resolve(process.cwd(), "web-ui", "vitest.config.ts"), "utf8");
		const aliases = extractWebUiVitestRuntimeAliasPaths(vitestText);
		expect(aliases).toContain("src/core/api-contract.ts");
		expect(aliases).toContain("src/core/task-editor-creation-submission-contract.ts");
		expect(aliases).toContain("src/core/work-unit-relation-modeling-api-contract.ts");
		expect(aliases).not.toContain("src/trpc/app-router.ts");

		const graph = resolveWebUiRuntimeSharedDependencyGraph(process.cwd());
		expect(graph.dependencyToDirectEntries["src/core/api-contract.ts"]).toContain("src/core/api-contract.ts");
		expect(graph.dependencyToDirectEntries["src/core/task-editor-creation-submission-contract.ts"]).toContain(
			"src/core/task-editor-creation-submission-contract.ts",
		);
		expect(graph.dependencyToDirectEntries["src/trpc/app-router.ts"]).toBeUndefined();
	});

	it("AST 运行时导入解析过滤 import type / 行内全 type 导入与注释，目录导入解析到 index.ts 不触发 EISDIR", () => {
		const specifiers = collectRuntimeLocalImportSpecifiersFromSource(
			"example.ts",
			[
				'import type { OnlyType } from "./only-type";',
				'import { type InlineTypeA, type InlineTypeB } from "./inline-only-type";',
				'import { type MixedType, realValue } from "./mixed-runtime";',
				'export type { ReexportedType } from "./reexport-type";',
				'export { type ReexportedInlineType } from "./reexport-inline-type";',
				'export { realExport } from "./real-reexport";',
				'// import { fake } from "./commented-out";',
			].join("\n"),
		);
		expect(specifiers).toEqual(["./mixed-runtime", "./real-reexport"]);

		const tempRoot = mkdtempSync(join(tmpdir(), "planner-dir-import-"));
		tempDirs.push(tempRoot);
		mkdirSync(join(tempRoot, "src", "nested"), { recursive: true });
		writeFileSync(join(tempRoot, "src", "entry.ts"), 'import { x } from "./nested";\n', "utf8");
		writeFileSync(join(tempRoot, "src", "nested", "index.ts"), "export const x = 1;\n", "utf8");
		expect(resolveLocalImportTarget("src/entry.ts", "./nested", tempRoot)).toBe("src/nested/index.ts");
	});

	it("纯无共享依赖后端改动走 defer_heavy_to_train，直接输出 npm argv 并固定 --base 到 fixedBaseCommitSha", () => {
		const decision = planBaseBranchSyncValidation({
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/commands/task-main-session-handover.ts"],
				runWebTypecheck: false,
				webTestMode: "skip",
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness(),
			webRuntimeDirectEntryPaths: ["src/core/api-contract.ts"],
			npmExecutablePath: "/opt/node22/bin/npm",
		});

		expect(decision.route).toBe("defer_heavy_to_train");
		expect(decision.webTypecheckAffected).toBe(false);
		expect(decision.webRuntimeAffected).toBe(false);
		expect(decision.checkTaskEntersHeavyTestPool).toBe(false);
		expect(decision.validationPlan.commands).toHaveLength(1);
		expect(decision.validationPlan.commands[0]?.argv).toEqual([
			"/opt/node22/bin/npm",
			"run",
			"check:task",
			"--",
			"--base",
			BASE_COMMIT,
		]);
		expect(decision.validationPlan.candidateBinding).toEqual({
			baseRef: "main",
			fixedBaseCommitSha: BASE_COMMIT,
			candidateHeadSha: HEAD_COMMIT,
			candidateTreeOid: TREE_OID,
			policySha256: REAL_POLICY_SHA,
			worktreeDirty: false,
			dirtyPaths: [],
		});
	});

	it("改动 app-router + 非前端契约在缺漏护栏时生成单条原子 sync:tier1-contract-gate，且自定义 tier1Command 准确收敛 coverage", () => {
		const decision = planBaseBranchSyncValidation({
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/trpc/app-router.ts", "src/core/task-main-session-handover-contract.ts"],
				runWebTypecheck: true,
				webTestMode: "related",
				selectedPrecommitTestFiles: [
					"test/runtime/peer-kanban-instance-access/peer-kanban-instance-ingress-procedure-guard.test.ts",
				],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness({ launchdAgentLoaded: false, allowBootstrapTrigger: true }),
			webRuntimeDirectEntryPaths: ["src/core/api-contract.ts"],
			npmExecutablePath: "/opt/node22/bin/npm",
		});

		expect(decision.route).toBe("defer_heavy_to_train");
		expect(decision.dimensions.dimension2ChangeRisk.tier).toBe("contract_fast_gate");
		expect(decision.webTypecheckAffected).toBe(true);
		expect(decision.webRuntimeAffected).toBe(false);
		expect(decision.validationPlan.commands).toHaveLength(1);
		expect(decision.validationPlan.commands[0]).toEqual({
			name: "tier1-affected-check-with-contract-guards",
			argv: [
				"/opt/node22/bin/npm",
				"run",
				"sync:tier1-contract-gate",
				"--",
				"--base",
				BASE_COMMIT,
				"--guard",
				"test/runtime/commands/task-cli-write-verbs-delegate-to-task-card-action-procedures.test.ts",
			],
			coverage: ["lint", "typecheck", "web:typecheck", "affected-tests", "contract-fast-gate-guards"],
		});
		expect(decision.recommendedRequiredValidationCoverage).toContain("contract-fast-gate-guards");
		expect(decision.recommendedPostHandbackAction).toContain('PATH="/opt/node22/bin:$PATH"');
		expect(decision.recommendedPostHandbackAction).toContain("train:trigger");

		// 两条护栏测试均已在 check:task 覆盖时，第一条命令仍声明 contract-fast-gate-guards 避免授权模板拒收
		const allCovered = planBaseBranchSyncValidation({
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/trpc/app-router.ts"],
				runWebTypecheck: true,
				webTestMode: "related",
				selectedPrecommitTestFiles: REAL_POLICY.contractFastGateRequiredTests ?? [],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness(),
			npmExecutablePath: "/opt/node22/bin/npm",
		});
		expect(allCovered.validationPlan.commands).toHaveLength(1);
		expect(allCovered.validationPlan.commands[0]?.name).toBe("tier1-affected-check");
		expect(allCovered.validationPlan.commands[0]?.argv).toEqual([
			"/opt/node22/bin/npm",
			"run",
			"check:task",
			"--",
			"--base",
			BASE_COMMIT,
		]);
		expect(allCovered.validationPlan.commands[0]?.coverage).toContain("contract-fast-gate-guards");

		// 自定义 tier1Command（如 npm run test:affected）只声明 affected-tests，且拆分护栏命令仅声明 contract-fast-gate-guards
		const customTier1 = planBaseBranchSyncValidation({
			policy: { ...REAL_POLICY, tier1Command: "npm run test:affected" },
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/trpc/app-router.ts"],
				runWebTypecheck: true,
				webTestMode: "related",
				selectedPrecommitTestFiles: [
					"test/runtime/peer-kanban-instance-access/peer-kanban-instance-ingress-procedure-guard.test.ts",
				],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness(),
			npmExecutablePath: "/opt/node22/bin/npm",
		});
		expect(customTier1.validationPlan.commands).toEqual([
			{
				name: "tier1-affected-check",
				argv: ["/opt/node22/bin/npm", "run", "test:affected", "--", "--base", BASE_COMMIT],
				coverage: ["affected-tests"],
			},
			{
				name: "contract-fast-gate-guard-tests",
				argv: [
					"/opt/node22/bin/npm",
					"run",
					"test:guarded",
					"--",
					"--project",
					"precommit-safe",
					"test/runtime/commands/task-cli-write-verbs-delegate-to-task-card-action-procedures.test.ts",
				],
				coverage: ["contract-fast-gate-guards"],
			},
		]);
		expect(customTier1.warnings.some((warning) => warning.includes("自定义 tier1Command"))).toBe(true);
		expect(customTier1.warnings.some((warning) => warning.includes("requiredValidationCoverage"))).toBe(true);
	});

	it("明确要求全验时重吸收换 HEAD 后默认工作树账本 ID 保持稳定，纯后端附 --skip-web", () => {
		const round1 = planBaseBranchSyncValidation({
			requireFull: true,
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/state/workspace-state.ts", "src/trpc/app-router.ts"],
				runWebTypecheck: true,
				webTestMode: "related",
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: true,
				dirtyPaths: ["scratch.tmp"],
			},
			trainReadiness: makeReadiness(),
			webRuntimeDirectEntryPaths: ["src/core/api-contract.ts"],
			npmExecutablePath: "/opt/node22/bin/npm",
			worktreeRootPath: "/tmp/wt-card-1",
		});
		const round2 = planBaseBranchSyncValidation({
			requireFull: true,
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/state/workspace-state.ts", "src/trpc/app-router.ts"],
				runWebTypecheck: true,
				webTestMode: "related",
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: HEAD_COMMIT_2,
				candidateHeadSha: HEAD_COMMIT_2,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness(),
			webRuntimeDirectEntryPaths: ["src/core/api-contract.ts"],
			npmExecutablePath: "/opt/node22/bin/npm",
			worktreeRootPath: "/tmp/wt-card-1",
		});

		const expectedLedger = deriveStableWorktreeLedgerId("main", "/tmp/wt-card-1");
		expect(round1.route).toBe("inline_full_before_handback");
		expect(round1.validationPlan.commands[0]?.argv).toEqual([
			"/opt/node22/bin/npm",
			"run",
			"check:full:incremental",
			"--",
			"--ledger",
			expectedLedger,
			"--skip-web",
		]);
		expect(round2.validationPlan.commands[0]?.argv).toEqual(round1.validationPlan.commands[0]?.argv);
		expect(round1.warnings.some((warning) => warning.includes("未提交/未跟踪路径"))).toBe(true);
	});

	it("高爆破含前端改动生成不带 --skip-web 的增量命令，且命中串行集成测试时如实报告 heavy-test", () => {
		const webHbr = planBaseBranchSyncValidation({
			requireFull: true,
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["package-lock.json", "web-ui/src/App.tsx"],
				runWebTypecheck: true,
				webTestMode: "full",
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness(),
			npmExecutablePath: "/opt/node22/bin/npm",
			ledgerId: "web-hbr",
		});
		expect(webHbr.webRuntimeAffected).toBe(true);
		expect(webHbr.validationPlan.commands[0]?.argv).not.toContain("--skip-web");

		const serialTask = planBaseBranchSyncValidation({
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/deployment/verification-script-runner.ts"],
				selectedIntegrationTestFiles: [
					"test/runtime/deployment/verification-script-runner.integration.test.ts",
					"test/integration/local-deployment-execution.integration.test.ts",
				],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness(),
			npmExecutablePath: "/opt/node22/bin/npm",
		});
		expect(serialTask.checkTaskEntersHeavyTestPool).toBe(true);
		expect(serialTask.matchedSerialIntegrationFiles).toEqual([
			"test/integration/local-deployment-execution.integration.test.ts",
			"test/runtime/deployment/verification-script-runner.integration.test.ts",
		]);
	});

	it("维度 1 严格 fail-closed：无 Producer（即便水位==main）、同提交最新失败、非法 verifiedAtIso、base 无法解析均回落 inline_full", () => {
		const commonBase = {
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({ changedFiles: ["src/commands/task.ts"] }),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			npmExecutablePath: "/opt/node22/bin/npm",
		};

		// 1) 水位恰好等于 main，但无任何 Producer（无 launchd / 无 --allow-bootstrap-trigger）
		const noProducerAtGreen = planBaseBranchSyncValidation({
			...commonBase,
			trainReadiness: makeReadiness({
				watermark: makeWatermark({ lastGreenCommitSha: BASE_COMMIT }),
				launchdAgentLoaded: false,
				activeTrainLockPresent: false,
				allowBootstrapTrigger: false,
			}),
		});
		expect(noProducerAtGreen.route).toBe("inline_full_before_handback");
		expect(noProducerAtGreen.dimensions.dimension1TrainOperational.status).toBe("no_producer_configured");

		// 1b) 仅存在一次性活跃列车锁（无 launchd 且无 --allow-bootstrap-trigger）也必须 fail-closed
		const activeLockOnlyNoProducer = planBaseBranchSyncValidation({
			...commonBase,
			trainReadiness: makeReadiness({
				watermark: makeWatermark({ lastGreenCommitSha: BASE_COMMIT }),
				launchdAgentLoaded: false,
				activeTrainLockPresent: true,
				allowBootstrapTrigger: false,
			}),
		});
		expect(activeLockOnlyNoProducer.route).toBe("inline_full_before_handback");
		expect(activeLockOnlyNoProducer.dimensions.dimension1TrainOperational.status).toBe("no_producer_configured");

		// 2) 同 commit 曾绿过，但最新一次运行 failed -> 必须判红
		const sameCommitFailed = planBaseBranchSyncValidation({
			...commonBase,
			trainReadiness: makeReadiness({
				watermark: makeWatermark({ lastGreenCommitSha: BASE_COMMIT }),
				latestRun: makeFailedRun({ targetCommitSha: BASE_COMMIT }),
			}),
		});
		expect(sameCommitFailed.route).toBe("inline_full_before_handback");
		expect(sameCommitFailed.dimensions.dimension1TrainOperational.status).toBe("train_red");

		// 3) verifiedAtIso 损坏 -> fail-closed
		const badTimestamp = planBaseBranchSyncValidation({
			...commonBase,
			trainReadiness: makeReadiness({
				watermark: makeWatermark({ verifiedAtIso: "not-a-timestamp" }),
			}),
		});
		expect(badTimestamp.route).toBe("inline_full_before_handback");
		expect(badTimestamp.dimensions.dimension1TrainOperational.status).toBe("stale_train_watermark");

		const oldWatermark = makeWatermark({ lastGreenCommitSha: HEAD_COMMIT_2, verifiedAtIso: "2025-01-01T00:00:00Z" });
		for (const ancestryIntact of [true, false]) {
			const mainlineHealth = deriveMainlineHealthAssessment({
				currentBaseCommitSha: BASE_COMMIT,
				currentBaseTreeOid: TREE_OID,
				watermark: oldWatermark,
				latestRun: null,
				pendingCoverage: { ancestryIntact, pendingCommitCount: 1, pendingCommitShasPreview: [BASE_COMMIT] },
			});
			const old = planBaseBranchSyncValidation({
				...commonBase,
				trainReadiness: makeReadiness({ watermark: oldWatermark, mainlineHealth }),
			});
			expect(old.route).toBe(ancestryIntact ? "defer_heavy_to_train" : "inline_full_before_handback");
		}
		// 4) fixedBaseCommitSha 为 null -> fail-closed
		const unresolvedBase = planBaseBranchSyncValidation({
			...commonBase,
			candidateBinding: {
				...commonBase.candidateBinding,
				fixedBaseCommitSha: null,
			},
			trainReadiness: makeReadiness(),
		});
		expect(unresolvedBase.route).toBe("inline_full_before_handback");
		expect(unresolvedBase.dimensions.dimension1TrainOperational.status).toBe("candidate_base_unresolved");

		// 5) 缺少严格 0/2 证据时，显式标志也不能覆盖列车红灯
		const redOverridden = planBaseBranchSyncValidation({
			...commonBase,
			trainReadiness: makeReadiness({ latestRun: makeFailedRun(), allowDeferWhenTrainRed: true }),
		});
		expect(redOverridden.route).toBe("inline_full_before_handback");
		const interrupted = planBaseBranchSyncValidation({
			...commonBase,
			trainReadiness: makeReadiness({ latestRun: makeFailedRun({ status: "aborted" }) }),
		});
		expect(interrupted.route).toBe("defer_heavy_to_train");
		for (const trainOutage of ["stalled", "integrity", "environment_blocked"] as const) {
			const blocked = planBaseBranchSyncValidation({
				...commonBase,
				trainReadiness: makeReadiness({ trainOutage }),
			});
			expect(blocked.route).toBe("inline_full_before_handback");
			expect(blocked.dimensions.dimension1TrainOperational.status).toBe("train_unavailable");
		}
	});

	it("停摆时独立全量也缺工具才输出无可执行计划的等待态", () => {
		const missing = [{ tool: "tmux" as const, reason: "not found" }];
		expect(inlineValidationWait("defer_heavy_to_train", missing)).toBeNull();
		expect(inlineValidationWait("inline_full_before_handback", [])).toBeNull();
		expect(inlineValidationWait("inline_full_before_handback", missing, 1000)).toMatchObject({
			route: "waiting_for_environment",
			validationPlan: null,
			retryAfterMs: 301000,
			missingTools: ["tmux"],
		});
	});
	it("限时采纳仅生成候选绑定与未截断范围预览，外部联调前保留 v1", async () => {
		const testFile = "test/runtime/notification-speech-technical-text-to-spoken-form.test.ts";
		const stageNames = mainlineTrainStageNameSchema.options;
		const run = makeFailedRun({
			targetCommitSha: BASE_COMMIT,
			failingTestFiles: [testFile],
			stages: stageNames.map((stage) => ({
				stage,
				status: stage === "root-tests" ? "failed" : "passed",
				durationMs: 10,
				exitCode: stage === "root-tests" ? 1 : 0,
				receiptPath: null,
				failingTestFiles: stage === "root-tests" ? [testFile] : [],
				errorSummary: "do-not-forward-logs",
			})),
		});
		const report = monitorAiTriageAndAttributionReportSchema.parse({
			schemaVersion: 1,
			runId: run.runId,
			targetCommitSha: BASE_COMMIT,
			previousWatermarkCommitSha: BASE_COMMIT,
			batchedCommitShas: run.batchedCommitShas,
			isolationTriages: [
				{
					testFile,
					wasParallelIntegrationTest: false,
					isolatedRunCount: 2,
					isolatedFailureCount: 2,
					verdict: "deterministic_regression",
					suggestMoveToSerialList: false,
					sampleErrorExcerpt: "private-failure-log",
				},
			],
			firstBadCommitSha: null,
			bisectSteps: [],
			attribution: null,
			failureCategory: "flake_or_cross_file_pollution",
			remediationAction: "escalate_to_user",
			remediationReason: "需要隔离",
			taskMessageDispatchPlan: null,
			createdAtIso: run.concludedAtIso,
		});
		const advice = {
			severity: "warning",
			reason: "发现复现失败",
			followup: "独立修复",
			recommendation: "accept_disjoint",
			evidenceReferences: ["test-0"],
		} as const;
		const request = vi.fn(async () => ({ ...advice, evidenceReferences: ["test-0"] }));
		const options = {
			repositoryPath: "/tmp/repo",
			runRecord: run,
			completeCoverage: true,
			webEnvironmentKeySha256: SHA256_B,
			report,
			request,
		};
		expect((await evaluateTrainFailure({ ...options, completeCoverage: false })).decision).toBeNull();
		expect((await evaluateTrainFailure({ ...options, report: null })).decision).toBeNull();
		expect(
			(await evaluateTrainFailure({ ...options, runRecord: { ...run, status: "aborted" } })).decision,
		).toBeNull();
		for (const protectedFile of [
			"test/runtime/model-provider-access/task-assistance-provider-diagnostic-redaction.test.ts",
			"test/runtime/workspace/path-sandbox.test.ts",
		]) {
			const protectedRun = {
				...run,
				failingTestFiles: [protectedFile],
				stages: run.stages.map((stage) =>
					stage.stage === "root-tests" ? { ...stage, failingTestFiles: [protectedFile] } : stage,
				),
			};
			const protectedReport = {
				...report,
				isolationTriages: report.isolationTriages.map((item) => ({ ...item, testFile: protectedFile })),
			};
			expect(
				await evaluateTrainFailure({ ...options, runRecord: protectedRun, report: protectedReport }),
			).toMatchObject({ severity: "critical", decision: null });
		}
		expect(request).not.toHaveBeenCalled();
		const ordinaryFile = "test/runtime/new-unclassified.test.ts";
		const ordinary = await evaluateTrainFailure({
			...options,
			runRecord: {
				...run,
				failingTestFiles: [ordinaryFile],
				stages: run.stages.map((stage) =>
					stage.stage === "root-tests" ? { ...stage, failingTestFiles: [ordinaryFile] } : stage,
				),
			},
			report: {
				...report,
				isolationTriages: report.isolationTriages.map((item) => ({ ...item, testFile: ordinaryFile })),
			},
		});
		expect(request).toHaveBeenCalledTimes(1);
		expect(ordinary).toMatchObject({
			severity: "error",
			reason: advice.reason,
			followup: advice.followup,
			decision: null,
		});
		request.mockClear();
		const { decision } = await evaluateTrainFailure(options);
		expect(request).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(request.mock.calls)).not.toMatch(/private-failure-log|do-not-forward-logs/u);
		if (!decision) throw Error("缺少限时建议");
		expect(decision.severity).toBe("error");
		const peerRun = { ...run, runId: "train-peer-2", gitCommonDirectory: "/other/repo/.git" };
		const peerReport = { ...report, runId: peerRun.runId };
		const peer = await evaluateTrainFailure({ ...options, runRecord: peerRun, report: peerReport });
		expect(peer.decision?.failureFingerprint).toBe(decision.failureFingerprint);
		const execution = captureFailureExecution(options, report);
		const peerExecution = captureFailureExecution({ ...options, runRecord: peerRun }, peerReport);
		expect(matchesFailureDecision(peerRun, peerReport, decision, peerExecution)).toBe(true);
		expect(matchesFailureDecision(peerRun, peerReport, decision, execution)).toBe(false);
		const otherWebOptions = { ...options, webEnvironmentKeySha256: SHA256_A };
		const otherWeb = await evaluateTrainFailure(otherWebOptions);
		if (!otherWeb.decision) throw Error("缺少另一环境签发的建议");
		expect(matchesFailureDecision(peerRun, peerReport, otherWeb.decision, peerExecution)).toBe(false);
		expect(
			matchesFailureDecision(run, report, otherWeb.decision, captureFailureExecution(otherWebOptions, report)),
		).toBe(true);
		expect(captureFailureExecution({ ...options, completeCoverage: false }, report)).toBeNull();
		expect(
			matchesFailureDecision(peerRun, peerReport, { ...decision, webEnvironmentKeySha256: SHA256_A }, peerExecution),
		).toBe(false);
		expect(
			matchesFailureDecision(
				peerRun,
				{
					...peerReport,
					isolationTriages: peerReport.isolationTriages.map((item) => ({
						...item,
						isolatedFailureCount: 1,
						verdict: "intermittent_flake",
					})),
				},
				decision,
				peerExecution,
			),
		).toBe(false);
		expect(matchesFailureDecision(run, report, decision, execution)).toBe(true);
		expect(matchesFailureDecision(run, report, { ...decision, failureFingerprint: SHA256_A }, execution)).toBe(false);
		expect((await evaluateTrainFailure({ ...options, request: async () => null })).decision).toBeNull();
		expect(
			(
				await evaluateTrainFailure({
					...options,
					request: async () => ({ ...advice, evidenceReferences: ["wrong"] }),
				})
			).decision,
		).toBeNull();
		const base = {
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			npmExecutablePath: "/opt/node22/bin/npm",
			trainReadiness: makeReadiness({
				latestRun: run,
				nowMs: decision.issuedAtMs,
				verifiedConditionalDecision: decision,
				latestTriageReport: report,
				latestFailureExecution: execution,
			}),
			affectedPlan: makeAffectedPlan({
				changedFiles: ["docs/notes.md"],
				truncatedPrecommitOverflowFiles: ["test/runtime/extra.test.ts"],
			}),
		};
		const result = planBaseBranchSyncValidation(base);
		const linux = planBaseBranchSyncValidation({
			...base,
			affectedPlan: {
				...base.affectedPlan,
				changedFiles: ["src/deployment/verification-execution-linux-kernel-containment.ts"],
			},
		});
		expect(linux.conditionalValidationPreview?.preLandMainlineHealthGate.requiredAffectedTests).toEqual(
			expect.arrayContaining([
				"test/runtime/extra.test.ts",
				"test/versioned-contracts/versioned-contract-shapes.test.ts",
			]),
		);
		expect(linux.redPeriodShadowAssessment?.disqualifyingReasons).not.toContain("dim5_platform_gap");
		expect(
			planBaseBranchSyncValidation({
				...base,
				trainReadiness: {
					...base.trainReadiness,
					latestRun: peerRun,
					latestFailureExecution: peerExecution,
					latestTriageReport: peerReport,
				},
			}).conditionalValidationPreview,
		).toEqual(result.conditionalValidationPreview);
		expect(
			planBaseBranchSyncValidation({
				...base,
				trainReadiness: {
					...base.trainReadiness,
					latestRun: null,
					verifiedConditionalDecision: {
						...decision,
						failedTestFiles: ["test/runtime/workspace/path-sandbox.test.ts"],
					},
				},
			}).conditionalValidationPreview,
		).toBeUndefined();
		const incompleteRuns: MainlineTrainRunRecord[] = [
			{ ...run, status: "aborted" },
			{ ...run, stages: run.stages.slice(0, -1) },
			{
				...run,
				stages: run.stages.map((stage) => (stage.stage === "root-tests" ? { ...stage, exitCode: 143 } : stage)),
			},
			{
				...run,
				stages: run.stages.map((stage) =>
					stage.stage === "packaged-browser-acceptance" ? { ...stage, status: "skipped" } : stage,
				),
			},
			...run.stages
				.filter((stage) => stage.stage !== "root-tests")
				.map((failing) => ({
					...run,
					stages: run.stages.map((stage) =>
						stage === failing ? { ...stage, status: "failed" as const, exitCode: 1 } : stage,
					),
				})),
		];
		for (const latestRun of incompleteRuns) {
			expect(
				planBaseBranchSyncValidation({ ...base, trainReadiness: { ...base.trainReadiness, latestRun } })
					.conditionalValidationPreview,
			).toBeUndefined();
		}
		for (const invalid of [
			{ latestFailureExecution: null },
			{ latestFailureExecution: peerExecution },
			{ latestTriageReport: null },
			{ latestTriageReport: peerReport },
			{
				latestTriageReport: {
					...report,
					isolationTriages: report.isolationTriages.map((item) => ({ ...item, hadInfraOrSignalFailure: true })),
				},
			},
			{ verifiedConditionalDecision: otherWeb.decision },
		]) {
			expect(
				planBaseBranchSyncValidation({ ...base, trainReadiness: { ...base.trainReadiness, ...invalid } })
					.conditionalValidationPreview,
			).toBeUndefined();
		}
		expect(result.route).toBe("inline_full_before_handback");
		expect(result.validationPlan.schemaVersion).toBe(1);
		expect(result.validationPlan).not.toHaveProperty("preLandMainlineHealthGate");
		expect(result.conditionalValidationPreview?.preLandMainlineHealthGate.requiredAffectedTests).toContain(
			"test/runtime/extra.test.ts",
		);
		for (const change of [
			{ requireFull: true },
			{ highSemanticConflict: true },
			{ candidateBinding: { ...base.candidateBinding, worktreeDirty: true } },
			{ trainReadiness: { ...base.trainReadiness, nowMs: decision.expiresAtMs } },
			{ trainReadiness: { ...base.trainReadiness, verifiedConditionalDecision: { ...decision, revoked: true } } },
			{ affectedPlan: { ...base.affectedPlan, truncatedIntegrationOverflowFiles: [testFile] } },
			{ affectedPlan: { ...base.affectedPlan, changedFiles: ["unmapped.data"] } },
		])
			expect(planBaseBranchSyncValidation({ ...base, ...change }).conditionalValidationPreview).toBeUndefined();
	});
	it("维度 5 与 CLI 严格参数校验：Linux 路径仅提示缺口，未知参数/缺值抛错，--help 正常解析", () => {
		const platformGap = planBaseBranchSyncValidation({
			policy: REAL_POLICY,
			policySha256: REAL_POLICY_SHA,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/deployment/verification-execution-linux-kernel-containment.ts"],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: BASE_COMMIT,
				candidateHeadSha: HEAD_COMMIT,
				candidateTreeOid: TREE_OID,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: makeReadiness(),
			npmExecutablePath: "/opt/node22/bin/npm",
		});
		expect(platformGap.route).toBe("defer_heavy_to_train");
		expect(platformGap.validationPlan.commands.map((item) => item.name)).toEqual(["tier1-affected-check"]);
		expect(platformGap.warnings.filter((warning) => warning.includes("Linux"))).toHaveLength(1);
		expect(platformGap.warnings.join(" ")).not.toContain("Windows");
		expect(platformGap.dimensions.dimension5PlatformCoverage.covered).toBe(false);

		expect(parsePlannerCliArgs(["--help"]).help).toBe(true);
		expect(() => parsePlannerCliArgs(["--base", "release"])).toThrow(/未知或不支持的参数/u);
		expect(() => parsePlannerCliArgs(["--base-ref"])).toThrow(/缺少必填值/u);
		expect(() => parsePlannerCliArgs(["--base-ref", "   "])).toThrow(/缺少必填值/u);
		expect(() => parsePlannerCliArgs(["--write-plan", "  "])).toThrow(/缺少必填值/u);
		expect(() => parsePlannerCliArgs(["--ledger", " \t "])).toThrow(/缺少必填值/u);
		expect(() => parsePlannerCliArgs(["--npm-executable", "   "])).toThrow(/缺少必填值/u);

		expect(parseLaunchdCliArgs(["--help"]).help).toBe(true);
		expect(() => parseLaunchdCliArgs(["render", "--base-ref", "   "])).toThrow(/缺少必填值/u);
		expect(() => parseLaunchdCliArgs(["render", "--label", "  "])).toThrow(/缺少必填值/u);
		expect(() => parseLaunchdCliArgs(["render", "--node-executable", "  "])).toThrow(/缺少必填值/u);
		expect(() => parseLaunchdCliArgs(["render", "--start-interval="])).toThrow(/不能为空/u);
		expect(() => parseLaunchdCliArgs(["render", "--start-interval", "   "])).toThrow(/缺少必填值/u);

		expect(parseTier1ContractGateArgs(["--help"])).toEqual({
			help: true,
			baseRef: "",
			guardFiles: [],
		});
		expect(
			parseTier1ContractGateArgs([
				"--base",
				BASE_COMMIT,
				"--guard",
				"test/a.test.ts",
				"--guard=test/b.test.ts",
				"--guard",
				"test/a.test.ts",
			]),
		).toEqual({
			help: false,
			baseRef: BASE_COMMIT,
			guardFiles: ["test/a.test.ts", "test/b.test.ts"],
		});
		expect(() => parseTier1ContractGateArgs(["--guard", "test/a.test.ts"])).toThrow(/缺少必填参数 --base/u);
		expect(() => parseTier1ContractGateArgs(["--base", BASE_COMMIT])).toThrow(/至少需要指定一个 --guard/u);
		expect(() => parseTier1ContractGateArgs(["--base", "   ", "--guard", "test/a.test.ts"])).toThrow(/缺少必填值/u);
		expect(() => parseTier1ContractGateArgs(["--base=", "--guard", "test/a.test.ts"])).toThrow(/不能为空/u);
		expect(() => parseTier1ContractGateArgs(["--base", BASE_COMMIT, "--guard", "  "])).toThrow(/缺少必填值/u);
		expect(() => parseTier1ContractGateArgs(["--base", BASE_COMMIT, "--guard="])).toThrow(/不能为空/u);
		expect(() => parseTier1ContractGateArgs(["--unknown"])).toThrow(/未知或不支持的参数/u);
	});

	it("alertRemediationDispatch 策略块支持完整配置解析、maxRetryAttempts=0、顶层 enabled=false 联动与损坏文件 fail-closed", () => {
		// 1) 真实仓库策略包含完整 alertRemediationDispatch 配置块
		expect(REAL_POLICY.alertRemediationDispatch).toEqual({
			enabled: true,
			autoStartMonitorFixTask: true,
			monitorFixTaskStartInPlanMode: false,
			maxRetryAttempts: 3,
			retryCooldownMinutes: 15,
		});
		expect(resolveAlertRemediationDispatchPolicy(REAL_POLICY)).toEqual(DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY);

		// 2) 旧版无 alertRemediationDispatch 字段的策略向下兼容并回落安全默认值
		const legacyPolicy = mainlineTestTrainPolicyFileSchema.parse({
			schemaVersion: 1,
			enabled: true,
		});
		expect(legacyPolicy.alertRemediationDispatch).toBeUndefined();
		expect(resolveAlertRemediationDispatchPolicy(legacyPolicy)).toEqual(DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY);

		// 3) 仅声明部分字段及 maxRetryAttempts=0 时合法解析，不会反向开启已关闭开关
		const partialPolicy = mainlineTestTrainPolicyFileSchema.parse({
			schemaVersion: 1,
			enabled: true,
			alertRemediationDispatch: {
				enabled: false,
				autoStartMonitorFixTask: false,
				maxRetryAttempts: 0,
				retryCooldownMinutes: 30,
			},
		});
		expect(resolveAlertRemediationDispatchPolicy(partialPolicy)).toEqual({
			enabled: false,
			autoStartMonitorFixTask: false,
			monitorFixTaskStartInPlanMode: false,
			maxRetryAttempts: 0,
			retryCooldownMinutes: 30,
		});

		// 4) 策略文件顶层 enabled=false（停用主线测试列车）时联动停用自动处置派单
		const topLevelDisabledPolicy = mainlineTestTrainPolicyFileSchema.parse({
			schemaVersion: 1,
			enabled: false,
			alertRemediationDispatch: { enabled: true },
		});
		expect(resolveAlertRemediationDispatchPolicy(topLevelDisabledPolicy).enabled).toBe(false);

		// 5) 策略文件缺失回落默认；存在但 JSON 损坏或字段非法时必须 fail-closed 停用自动派单，绝不反向开启
		const emptyRepoDir = mkdtempSync(join(tmpdir(), "policy-missing-test-"));
		tempDirs.push(emptyRepoDir);
		expect(readAlertRemediationDispatchPolicyFromRepo(emptyRepoDir)).toEqual(
			DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY,
		);

		const brokenRepoDir = mkdtempSync(join(tmpdir(), "policy-broken-test-"));
		tempDirs.push(brokenRepoDir);
		mkdirSync(join(brokenRepoDir, "test"), { recursive: true });
		writeFileSync(join(brokenRepoDir, "test", "mainline-test-train-policy.json"), "{broken-json", "utf8");
		expect(readAlertRemediationDispatchPolicyFromRepo(brokenRepoDir)).toEqual(
			FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY,
		);

		const invalidFieldRepoDir = mkdtempSync(join(tmpdir(), "policy-invalid-field-test-"));
		tempDirs.push(invalidFieldRepoDir);
		mkdirSync(join(invalidFieldRepoDir, "test"), { recursive: true });
		writeFileSync(
			join(invalidFieldRepoDir, "test", "mainline-test-train-policy.json"),
			JSON.stringify({
				schemaVersion: 1,
				enabled: true,
				alertRemediationDispatch: {
					enabled: false,
					autoStartMonitorFixTask: false,
					maxRetryAttempts: -1,
				},
			}),
			"utf8",
		);
		expect(readAlertRemediationDispatchPolicyFromRepo(invalidFieldRepoDir)).toEqual(
			FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY,
		);
	});

	it("idleDispatchPolicy 向下兼容旧策略、允许局部覆盖，且在文件损坏/非法时 fail-closed 保持门控开启", () => {
		const repoPolicyRaw = JSON.parse(
			readFileSync(resolve(process.cwd(), "test", "mainline-test-train-policy.json"), "utf8"),
		);
		const repoPolicy = mainlineTestTrainPolicyFileSchema.parse(repoPolicyRaw);
		expect(resolveIdleDispatchPolicy(repoPolicy)).toEqual({
			...DEFAULT_IDLE_DISPATCH_POLICY,
			minimumEffectiveCommits: 10,
			maxWaitMinutes: 360,
			minimumIntervalMinutes: 180,
		});

		const legacyPolicy = mainlineTestTrainPolicyFileSchema.parse({ schemaVersion: 1, enabled: true });
		expect(legacyPolicy.idleDispatchPolicy).toBeUndefined();
		expect(resolveIdleDispatchPolicy(legacyPolicy)).toEqual(DEFAULT_IDLE_DISPATCH_POLICY);

		// 旧策略顶层 enabled=false 且无 idleDispatchPolicy 子块时，绝不能把顶层 enabled 误解成关闭闲时门控
		const legacyDisabledTopLevelPolicy = mainlineTestTrainPolicyFileSchema.parse({
			schemaVersion: 1,
			enabled: false,
		});
		expect(resolveIdleDispatchPolicy(legacyDisabledTopLevelPolicy)).toEqual(DEFAULT_IDLE_DISPATCH_POLICY);
		expect(resolveIdleDispatchPolicy(legacyDisabledTopLevelPolicy).enabled).toBe(true);

		const partialPolicy = mainlineTestTrainPolicyFileSchema.parse({
			schemaVersion: 1,
			enabled: true,
			idleDispatchPolicy: {
				maxRunningTasks: 1,
				minCpuIdlePercent: 75,
				launchdStartIntervalSeconds: 180,
			},
		});
		const resolvedPartial = resolveIdleDispatchPolicy(partialPolicy);
		expect(resolvedPartial.enabled).toBe(true);
		expect(resolvedPartial).not.toHaveProperty("maxRunningTasks");
		expect(resolvedPartial).not.toHaveProperty("minCpuIdlePercent");
		expect(resolvedPartial.launchdStartIntervalSeconds).toBe(180);
		expect(resolvedPartial).not.toHaveProperty("maxNormalizedLoad1m");

		const emptyDir = mkdtempSync(join(tmpdir(), "idle-policy-missing-"));
		tempDirs.push(emptyDir);
		expect(readIdleDispatchPolicyFromRepo(emptyDir)).toEqual(DEFAULT_IDLE_DISPATCH_POLICY);

		const brokenDir = mkdtempSync(join(tmpdir(), "idle-policy-broken-"));
		tempDirs.push(brokenDir);
		mkdirSync(join(brokenDir, "test"), { recursive: true });
		writeFileSync(join(brokenDir, "test", "mainline-test-train-policy.json"), "{broken", "utf8");
		expect(readIdleDispatchPolicyFromRepo(brokenDir)).toEqual(DEFAULT_IDLE_DISPATCH_POLICY);

		const invalidFieldDir = mkdtempSync(join(tmpdir(), "idle-policy-invalid-"));
		tempDirs.push(invalidFieldDir);
		mkdirSync(join(invalidFieldDir, "test"), { recursive: true });
		writeFileSync(
			join(invalidFieldDir, "test", "mainline-test-train-policy.json"),
			JSON.stringify({
				schemaVersion: 1,
				enabled: true,
				idleDispatchPolicy: { enabled: false, launchdStartIntervalSeconds: -1 },
			}),
			"utf8",
		);
		expect(readIdleDispatchPolicyFromRepo(invalidFieldDir).enabled).toBe(true);
	});
});

describe("任务验证资格与首次范围", () => {
	const eligibility = {
		context: `operation/${SHA256_A}`,
		snapshot: { base: BASE_COMMIT, candidate: HEAD_COMMIT, tree: TREE_OID },
		environmentSha256: SHA256_B,
		policySha256: REAL_POLICY_SHA,
		outcome: "initial" as const,
		reason: "no_prior_full",
		supplementalTests: [],
	};
	const input = {
		policy: REAL_POLICY,
		policySha256: REAL_POLICY_SHA,
		affectedPlan: makeAffectedPlan({
			changedFiles: ["scripts/run-incremental-full-check.ts", "src/trpc/app-router.ts"],
		}),
		candidateBinding: {
			baseRef: "main",
			fixedBaseCommitSha: BASE_COMMIT,
			candidateHeadSha: HEAD_COMMIT,
			candidateTreeOid: TREE_OID,
			worktreeDirty: false,
			dirtyPaths: [],
		},
		trainReadiness: makeReadiness(),
		npmExecutablePath: "/node/npm",
		taskValidation: eligibility,
	};
	const work = {
		version: SHA256_A,
		netDeltaSha256: SHA256_A,
		rootEnvironmentSha256: SHA256_B,
		relationship: "integrated" as const,
		changedTaskPaths: [],
		incrementalPaths: [],
		integrationInputs: [],
		overlap: [],
		validationInputs: [],
		invalidatedTests: [],
		lint: false,
		scope: "review_only" as const,
		trigger: "agent" as const,
	};
	const currentWork = {
		...eligibility,
		work,
		outcome: "reuse" as const,
		priorCoverage: ["lint", "typecheck", "affected-tests"],
		testedSnapshot: { base: BASE_COMMIT, candidate: HEAD_COMMIT_2, tree: SHA256_B.slice(0, 40) },
	};
	it("停摆与主线质量单独展示，已复核的推进无执行命令，旧覆盖不能算当前树通过", () => {
		const { validationPlan, mainlineObservation, recommendedSyncFlags, recommendedRequiredValidationCoverage } =
			planBaseBranchSyncValidation({
				...input,
				taskValidation: currentWork,
				affectedPlan: makeAffectedPlan({
					changedFiles: ["src/task.ts"],
					truncatedPrecommitOverflowFiles: ["test/runtime/example.test.ts"],
				}),
				trainReadiness: makeReadiness({
					launchdAgentLoaded: false,
					allowBootstrapTrigger: false,
					latestRun: makeFailedRun(),
				}),
			});
		expect(mainlineObservation).toMatchObject({
			quality: "failed",
			availability: "no_producer_configured",
			implicatedTests: ["test/runtime/example.test.ts"],
		});
		expect(validationPlan).toMatchObject({
			commands: [],
			requiredExecutorCapabilities: ["task_validation_reuse_v2"],
			validationScope: "review_only",
			postHandback: "train_on_recovery",
			obligations: {
				role: "review_only",
				carried: ["affected-tests", "lint", "typecheck"],
				required: [],
				deferred: ["mainline-combination"],
			},
		});
		expect(recommendedSyncFlags).toEqual([]);
		expect(recommendedRequiredValidationCoverage).toEqual([]);
	});
	it("只补未覆盖的契约护栏和 Web 类型检查，不按 affected 标签推导全选", () => {
		const [one, two] = REAL_POLICY.contractFastGateRequiredTests ?? [];
		const result = planBaseBranchSyncValidation({
			...input,
			taskValidation: { ...currentWork, priorTests: [one] },
			affectedPlan: makeAffectedPlan({ changedFiles: ["src/trpc/app-router.ts"], runWebTypecheck: true }),
		});
		expect(result.validationPlan).toMatchObject({ validationScope: "targeted", obligations: { role: "supplement" } });
		expect(result.validationPlan.commands.map((item) => item.argv)).toEqual([
			["/node/npm", "run", "web:typecheck"],
			["/node/npm", "test", "--", two],
		]);
	});
	it("宿主不受支持仍要求全量，路径提示不影响显式全量", () => {
		const affectedPlan = makeAffectedPlan({ changedFiles: ["packages/desktop/src/main.ts"] });
		for (const change of [{ trainReadiness: makeReadiness({ osPlatform: "linux" }) }, { requireFull: true }]) {
			const result = planBaseBranchSyncValidation({ ...input, affectedPlan, ...change });
			expect(result.route).toBe("inline_full_before_handback");
		}
	});
	it("交回仅在根清单差异已证明无关时排除它，不掩盖同时修改的 Web 文件", () => {
		for (const unchanged of [true, false]) {
			const affectedPlan = makeAffectedPlan({
				changedFiles: ["package.json"],
				rootPackageWebInputsUnchanged: unchanged,
				runWebTypecheck: true,
			});
			const decision = planBaseBranchSyncValidation({ ...input, affectedPlan });
			expect(decision.webRuntimeAffected).toBe(!unchanged);
			expect(decision.warnings.filter((message) => message.includes("高扇出"))).toHaveLength(1);
			const combined = planBaseBranchSyncValidation({
				...input,
				affectedPlan: { ...affectedPlan, changedFiles: ["package.json", "web-ui/src/app.ts"] },
			});
			expect(combined.webRuntimeAffected).toBe(true);
		}
	});
	it("新平台路径仍按增量复核，单纯推进不重开", () => {
		const path = "src/mac-only.ts";
		const next = {
			...input,
			policy: { ...REAL_POLICY, platformSpecificPathGlobs: [path] },
			affectedPlan: makeAffectedPlan({ changedFiles: [path] }),
		};
		const validated = { ...currentWork, priorCoverage: ["lint", "typecheck", "root-full-tests"] };
		expect(planBaseBranchSyncValidation({ ...next, taskValidation: validated }).validationPlan).toMatchObject({
			validationScope: "review_only",
		});
		const updated = {
			...validated,
			work: { ...work, relationship: "changed" as const, scope: "targeted" as const, incrementalPaths: [path] },
		};
		expect(planBaseBranchSyncValidation({ ...next, taskValidation: updated }).validationPlan).toMatchObject({
			validationScope: "targeted",
		});
	});
	it("已完成根验证的局部 Web 新改动补齐当前静态和实际 Web 覆盖", () => {
		const path = "web-ui/src/feature.tsx";
		const adapted = {
			...currentWork,
			priorCoverage: [...currentWork.priorCoverage, "web:typecheck", "web:test:full"],
			work: {
				...work,
				relationship: "changed" as const,
				scope: "targeted" as const,
				incrementalPaths: [path],
				lint: true,
				typecheck: true,
			},
		};
		const affectedPlan = makeAffectedPlan({ changedFiles: [path], runWebTypecheck: true });
		const first = planBaseBranchSyncValidation({ ...input, affectedPlan, taskValidation: adapted });
		expect(first.recommendedRequiredValidationCoverage).toEqual([
			"lint",
			"typecheck",
			"web:typecheck",
			"web:test:full",
		]);
		const targeted = planBaseBranchSyncValidation({
			...input,
			affectedPlan,
			taskValidation: { ...adapted, supplementalTests: ["web-ui/src/feature.test.tsx"] },
		});
		expect(targeted.recommendedRequiredValidationCoverage).toEqual([
			"lint",
			"typecheck",
			"web:typecheck",
			"integration-web-tests",
		]);
		const prior = planBaseBranchSyncValidation({ ...input, affectedPlan, taskValidation: currentWork });
		expect(prior.recommendedRequiredValidationCoverage).toEqual(["web:typecheck", "web:test:full"]);
	});
	it("验证设施只追加真实消费者，明确要求本轮静态检查不能用旧树替代", () => {
		const result = planBaseBranchSyncValidation({
			...input,
			affectedPlan: makeAffectedPlan({ changedFiles: ["src/feature.ts"] }),
			validationConsumers: ["test/scripts/run-affected-checks.test.ts"],
			taskValidation: { ...currentWork, work: { ...work, currentChecks: ["typecheck"] } },
		});
		expect(result.recommendedRequiredValidationCoverage).toEqual(["typecheck", "integration-root-tests"]);
	});
	it("用户明确要求当前树完整通过或具体语义高危时不降低强度；操作启动后停用不能换协议", () => {
		for (const flags of [{ requireFull: true }, { highSemanticConflict: true }]) {
			const result = planBaseBranchSyncValidation({ ...input, ...flags, taskValidation: currentWork });
			expect(result.validationPlan).toMatchObject({
				validationScope: "full",
				obligations: { role: "primary", carried: [] },
			});
			expect(result.recommendedSyncFlags).not.toContain("--abort-validation-on-base-drift");
		}
		expect(() =>
			planBaseBranchSyncValidation({
				...input,
				policy: { ...input.policy, enabled: false },
				taskValidation: currentWork,
			}),
		).toThrow(/停用/u);
	});
	it("旧端明确告警，契约与高扇出重合也运行契约护栏", () => {
		const legacy = planBaseBranchSyncValidation({ ...input, taskValidation: undefined });
		expect(legacy.route).toBe("defer_heavy_to_train");
		expect(legacy.warnings.join(" ")).toContain("task_validation_reuse_v1");
		expect(legacy.validationPlan.schemaVersion).toBe(1);
		const current = planBaseBranchSyncValidation({
			...input,
			policy: { ...REAL_POLICY, highBlastRadiusPathGlobs: ["src/trpc/app-router.ts"] },
		});
		expect(current.route).toBe("defer_heavy_to_train");
		expect(current.validationPlan).toMatchObject({
			schemaVersion: 2,
			requiredExecutorCapabilities: ["task_validation_reuse_v1"],
			validationScope: "affected",
			postHandback: "mainline_train",
		});
		expect(current.validationPlan.commands[0]?.argv).toEqual(
			expect.arrayContaining(REAL_POLICY.contractFastGateRequiredTests ?? []),
		);
		expect(current.warnings.join(" ")).toContain("路径仅供参考");
		expect(current.recommendedSyncFlags).toEqual([]);
		expect(current.conditionalValidationPreview).toBeUndefined();
	});
	it("仅采用当前快照已采纳的具体建议，缺席与过期不会强制全量", () => {
		const decide = (candidate: string) =>
			planBaseBranchSyncValidation({
				...input,
				taskValidation: { ...eligibility, review: { candidate, reason: "运行器切换时现有专项不能发现漏跑" } },
			});
		expect(() => decide(HEAD_COMMIT_2)).toThrow(/更新或撤回/u);
		const current = decide(HEAD_COMMIT);
		expect(current.route).toBe("inline_full_before_handback");
		expect(current.reasons[0]).toMatch(/^review:full:/u);
		expect(current.recommendedSyncFlags).not.toContain("--abort-validation-on-base-drift");
		expect(current.recommendedSyncFlags).toContain("--serialize-heavy-handback");
		expect(planBaseBranchSyncValidation(input).route).toBe("defer_heavy_to_train");
	});
	it("主线前进不转写覆盖，保留当前专项和硬约束", () => {
		const reused = {
			...input,
			taskValidation: {
				...eligibility,
				outcome: "reuse" as const,
				priorCoverage: ["root-full-tests", "web:typecheck", "web:test:full"],
				supplementalTests: ["test/state.test.ts", "web-ui/src/a.test.tsx"],
			},
		};
		const decision = planBaseBranchSyncValidation(reused);
		expect(decision.route).toBe("defer_heavy_to_train");
		expect(decision.validationPlan.commands.slice(-2).map((c) => c.argv)).toEqual([
			["/node/npm", "test", "--", "test/state.test.ts"],
			["/node/npm", "run", "web:test", "--", "src/a.test.tsx"],
		]);
		expect(decision.recommendedRequiredValidationCoverage).not.toContain("root-full-tests");
		const overlap = planBaseBranchSyncValidation({
			...reused,
			affectedPlan: makeAffectedPlan({
				changedFiles: ["src/task.ts"],
				truncatedPrecommitOverflowFiles: ["test/shared.test.ts", "test/other.test.ts"],
			}),
			mainlineDelta: makeAffectedPlan({
				changedFiles: ["src/parallel.ts"],
				truncatedPrecommitOverflowFiles: ["test/shared.test.ts"],
			}),
		});
		const targeted = overlap.validationPlan.commands.flatMap((c) => c.argv);
		expect(targeted).toContain("test/shared.test.ts");
		expect(targeted).not.toContain("test/other.test.ts");
		const shared = Array.from({ length: 23 }, (_, i) => `test/shared-${i}.test.ts`);
		const limited = planBaseBranchSyncValidation({
			...reused,
			affectedPlan: makeAffectedPlan({ changedFiles: ["src/task.ts"], truncatedPrecommitOverflowFiles: shared }),
			mainlineDelta: makeAffectedPlan({ changedFiles: ["unmapped.conf"], truncatedPrecommitOverflowFiles: shared }),
		});
		expect(limited.validationPlan).toMatchObject({
			remainingImpact: { unknownReasons: ["unmapped_or_outside_known_roots:unmapped.conf"], deferredCount: 3 },
		});
		expect(limited.validationPlan.commands.flatMap((c) => c.argv)).not.toContain(shared.at(-1));
		expect(
			planBaseBranchSyncValidation({ ...input, taskValidation: { ...eligibility, outcome: "revalidate" } }).route,
		).toBe("defer_heavy_to_train");
		expect(
			planBaseBranchSyncValidation({ ...reused, trainReadiness: makeReadiness({ trainOutage: "stalled" }) })
				.validationPlan,
		).toMatchObject({ validationScope: "affected", postHandback: "train_on_recovery" });
		const desktop = planBaseBranchSyncValidation({
			...reused,
			affectedPlan: makeAffectedPlan({ changedFiles: ["packages/desktop/foo.ts"] }),
		});
		expect(desktop.validationPlan).toMatchObject({ validationScope: "affected", postHandback: "mainline_train" });
		expect(desktop.warnings.filter((message) => message.includes("桌面壳"))).toHaveLength(1);
		for (const delta of [
			{ requireFull: true },
			{ highSemanticConflict: true },
			{ trainReadiness: makeReadiness({ trainOutage: "stalled", latestRun: makeFailedRun() }) },
			{ trainReadiness: makeReadiness({ trainOutage: "integrity" }) },
			{
				trainReadiness: makeReadiness({
					trainOutage: "stalled",
					watermark: makeWatermark({ verifiedAtIso: "invalid" }),
				}),
			},
			{
				trainReadiness: makeReadiness({
					trainOutage: "stalled",
					watermark: makeWatermark({ lastGreenCommitSha: HEAD_COMMIT_2, verifiedAtIso: "2020-01-01T00:00:00Z" }),
				}),
			},
			{ trainReadiness: makeReadiness({ latestRun: makeFailedRun() }) },
			{ trainReadiness: makeReadiness({ stateIntegrityCorruptedReason: "invalid" }) },
			{ trainReadiness: makeReadiness({ launchdAgentLoaded: false }) },
			{
				trainReadiness: makeReadiness({ trainOutage: "stalled" }),
				taskValidation: { ...reused.taskValidation, priorCoverage: ["root-full-tests"] },
				affectedPlan: makeAffectedPlan({ changedFiles: ["web-ui/src/foo.ts"], runWebTypecheck: true }),
			},
		])
			expect(planBaseBranchSyncValidation({ ...reused, ...delta }).route).toBe("inline_full_before_handback");
		expect(() => planBaseBranchSyncValidation({ ...reused, policySha256: SHA256_B })).toThrow(/不符/u);
		expect(() =>
			planBaseBranchSyncValidation({
				...reused,
				candidateBinding: { ...input.candidateBinding, worktreeDirty: true },
			}),
		).toThrow(/不符/u);
	});
	it("资格上下文与失败例外互斥，不识别的能力不可默默退回", () => {
		expect(parsePlannerCliArgs(["--capabilities"]).capabilities).toBe(true);
		expect(parsePlannerCliArgs([`--handback-context=${eligibility.context}`]).handbackContext).toBe(
			eligibility.context,
		);
		for (const flag of ["--handback-scope", "--allow-defer-when-train-red", "--capabilities", "--base-ref=topic"]) {
			expect(() => parsePlannerCliArgs(["--handback-context", eligibility.context, flag])).toThrow();
		}
	});
});
