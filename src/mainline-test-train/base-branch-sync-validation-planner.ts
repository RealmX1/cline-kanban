import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Node } from "typescript";
import { z } from "zod";
import {
	DEFAULT_MAX_AFFECTED_INTEGRATION_FILES,
	globMatchesRelativePath,
} from "../../test/affected-integration-test-mapping";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../../test/runtime-integration-serial-files";
import type { ConditionalTrainDecision } from "../cross-device-sync/train-integration";
import {
	isPureUnconsumedMarkdownDoc,
	isWebUiBrowserSubsetOnlySeed,
	resolveExplicitNonImportRootTestConsumers,
} from "../validation-cache/non-import-root-test-dependencies";
import {
	WEB_UI_SHARED_CONFIG_TRIGGER_FILES,
	WEB_UI_SHARED_SOURCE_FILES,
} from "../validation-cache/shared-validation-receipt-store";
import type { MonitorAiTriageAndAttributionReport } from "./mainline-failure-triage-and-attribution";
import { type MainlineHealthAssessment, redRecoveryPolicySchema } from "./mainline-test-train-health-and-reverify";
import type { MainlineTrainRunRecord, PlatformGreenWatermark } from "./mainline-test-train-watermark-store";
import {
	TASK_VALIDATION_CAPABILITY,
	type TaskValidationAssessment,
	WORK_VALIDATION_CAPABILITY,
} from "./task-validation-reuse";
import { isReviewedPresentationTest } from "./train-conditional-scope";
import { type FailureExecutionEvidence, matchesFailureDecision } from "./train-failure-assessment";
import { loadValidationTypeScript } from "./validation-typescript";

const SERIAL_INTEGRATION_SET = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);

export const alertRemediationDispatchPolicySchema = z.object({
	enabled: z.boolean().default(true),
	autoStartMonitorFixTask: z.boolean().default(true),
	monitorFixTaskStartInPlanMode: z.boolean().default(false),
	maxRetryAttempts: z.number().int().nonnegative().default(3),
	retryCooldownMinutes: z.number().nonnegative().default(15),
});
export type AlertRemediationDispatchPolicy = z.infer<typeof alertRemediationDispatchPolicySchema>;
export type AlertRemediationDispatchPolicyInput = z.input<typeof alertRemediationDispatchPolicySchema>;

export const DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY: Readonly<AlertRemediationDispatchPolicy> = {
	enabled: true,
	autoStartMonitorFixTask: true,
	monitorFixTaskStartInPlanMode: false,
	maxRetryAttempts: 3,
	retryCooldownMinutes: 15,
};

export const FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY: Readonly<AlertRemediationDispatchPolicy> = {
	enabled: false,
	autoStartMonitorFixTask: false,
	monitorFixTaskStartInPlanMode: false,
	maxRetryAttempts: 0,
	retryCooldownMinutes: 15,
};

export const DEFAULT_IDLE_DISPATCH_NON_CODE_PATH_GLOBS: readonly string[] = [
	"docs/**",
	"*.md",
	"**/*.md",
	"LICENSE",
	"LICENSE*",
	"CHANGELOG*",
	".plan/**",
	"man/**",
];

export const idleDispatchPolicySchema = z.object({
	enabled: z.boolean().default(true),
	minimumEffectiveCommits: z.number().int().positive().default(10),
	maxWaitMinutes: z.number().int().positive().default(360),
	minimumIntervalMinutes: z.number().int().nonnegative().default(180),
	skipDocsOnlyDelta: z.boolean().default(true),
	nonCodePathGlobs: z.array(z.string()).default([...DEFAULT_IDLE_DISPATCH_NON_CODE_PATH_GLOBS]),
	launchdStartIntervalSeconds: z.number().int().min(60).default(300),
});
export type IdleDispatchPolicy = z.infer<typeof idleDispatchPolicySchema>;
export type IdleDispatchPolicyInput = z.input<typeof idleDispatchPolicySchema>;

export const DEFAULT_IDLE_DISPATCH_POLICY: Readonly<IdleDispatchPolicy> = idleDispatchPolicySchema.parse({});

function cloneDefaultIdleDispatchPolicy(): IdleDispatchPolicy {
	return {
		...DEFAULT_IDLE_DISPATCH_POLICY,
		nonCodePathGlobs: [...DEFAULT_IDLE_DISPATCH_POLICY.nonCodePathGlobs],
	};
}

export const mainlineTestTrainPolicyFileSchema = z.object({
	schemaVersion: z.number().int().positive(),
	enabled: z.boolean(),
	phaseNote: z.string().optional(),
	trainProvider: z.string().optional(),
	trainRunnerMode: z.string().optional(),
	trainDebounceSeconds: z.number().nonnegative().optional(),
	trainMaxDebounceSeconds: z.number().nonnegative().optional(),
	maxStaleTrainAgeHours: z.number().positive().optional(),
	tier1Command: z.string().optional(),
	tier1MaxAffectedPrecommitFiles: z.number().int().positive().optional(),
	fullValidationCommand: z.string().optional(),
	incrementalFullValidationCommand: z.string().optional(),
	fullSuiteBaselineMinutes: z.number().positive().optional(),
	supportedTrainPlatforms: z.array(z.string()).optional(),
	contractFastGatePathGlobs: z.array(z.string()).optional(),
	contractFastGateRequiredTests: z.array(z.string()).optional(),
	highBlastRadiusPathGlobs: z.array(z.string()).optional(),
	handbackReviewPathGlobs: z.array(z.string()).optional(),
	platformSpecificPathGlobs: z.array(z.string()).optional(),
	alertRemediationDispatch: alertRemediationDispatchPolicySchema.optional(),
	environmentRemediation: z.boolean().optional(),
	idleDispatchPolicy: idleDispatchPolicySchema.optional(),
	redRecoveryPolicy: redRecoveryPolicySchema.optional(),
});
export type MainlineTestTrainPolicyFile = z.infer<typeof mainlineTestTrainPolicyFileSchema>;

export function resolveIdleDispatchPolicy(
	policy?: Pick<MainlineTestTrainPolicyFile, "idleDispatchPolicy"> | IdleDispatchPolicyInput | null,
): IdleDispatchPolicy {
	if (!policy || typeof policy !== "object") {
		return cloneDefaultIdleDispatchPolicy();
	}
	// 完整策略文件对象（含 schemaVersion 或 idleDispatchPolicy 键）只能读取其嵌套 idleDispatchPolicy 子块，
	// 绝不能把顶层 enabled=false 误解析为 idleDispatchPolicy.enabled=false 而关闭闲时门控。
	const isTopLevelPolicyFile = "schemaVersion" in policy || "idleDispatchPolicy" in policy;
	const rawNested = isTopLevelPolicyFile
		? (policy as Pick<MainlineTestTrainPolicyFile, "idleDispatchPolicy">).idleDispatchPolicy
		: policy;
	if (!rawNested) {
		return cloneDefaultIdleDispatchPolicy();
	}
	const parsed = idleDispatchPolicySchema.safeParse(rawNested);
	if (!parsed.success) {
		// 策略子块非法时按 fail-closed 保持闲时门控开启并回落安全默认阈值，绝不因配置损坏解除忙时保护
		return cloneDefaultIdleDispatchPolicy();
	}
	return {
		...parsed.data,
		nonCodePathGlobs: [...parsed.data.nonCodePathGlobs],
	};
}

export function readMainlineTestTrainPolicyFromRepo(repoRoot: string): MainlineTestTrainPolicyFile | null {
	const policyPath = join(repoRoot, "test", "mainline-test-train-policy.json");
	if (!existsSync(policyPath)) {
		return null;
	}
	try {
		const parsed = mainlineTestTrainPolicyFileSchema.safeParse(JSON.parse(readFileSync(policyPath, "utf8")));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function readIdleDispatchPolicyFromRepo(repoRoot: string): IdleDispatchPolicy {
	const policy = readMainlineTestTrainPolicyFromRepo(repoRoot);
	return resolveIdleDispatchPolicy(policy);
}

export function resolveAlertRemediationDispatchPolicy(
	policy?: Pick<MainlineTestTrainPolicyFile, "enabled" | "alertRemediationDispatch"> | null,
): AlertRemediationDispatchPolicy {
	if (!policy) {
		return { ...DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY };
	}
	const baseResolved = policy.alertRemediationDispatch
		? alertRemediationDispatchPolicySchema.safeParse(policy.alertRemediationDispatch)
		: null;
	const resolved = baseResolved
		? baseResolved.success
			? baseResolved.data
			: { ...FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY }
		: { ...DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY };
	// 顶层主线测试列车总开关关闭时，联动停用自动处置派单
	if (policy.enabled === false) {
		return {
			...resolved,
			enabled: false,
		};
	}
	return resolved;
}

export function readAlertRemediationDispatchPolicyFromRepo(repoRoot: string): AlertRemediationDispatchPolicy {
	const policyPath = join(repoRoot, "test", "mainline-test-train-policy.json");
	if (!existsSync(policyPath)) {
		return { ...DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY };
	}
	try {
		const parsed = mainlineTestTrainPolicyFileSchema.safeParse(JSON.parse(readFileSync(policyPath, "utf8")));
		if (!parsed.success) {
			// 策略文件存在但 schema 非法时按 fail-closed 停用自动派单，绝不反向开启被关闭的开关
			return { ...FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY };
		}
		return resolveAlertRemediationDispatchPolicy(parsed.data);
	} catch {
		// 策略文件存在但 JSON 损坏或读取异常时按 fail-closed 停用自动派单
		return { ...FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY };
	}
}

export interface AffectedChecksJsonPlanInput {
	changedFiles: readonly string[];
	rootPackageWebInputsUnchanged?: boolean;
	runWebTypecheck: boolean;
	webSkipReason: string | null;
	webTestMode: "skip" | "related" | "full";
	webRelatedInputFiles: readonly string[];
	// 仅在交回采证时由 Vitest 的真实 related 图枚举。
	enumeratedWebTests?: readonly string[];
	rootRelatedInputFiles: readonly string[];
	explicitPrecommitTestFiles: readonly string[];
	precommitTestMode: "skip" | "related" | "budgeted-explicit";
	selectedPrecommitTestFiles: readonly string[];
	truncatedPrecommitOverflowFiles: readonly string[];
	totalAffectedPrecommitCount: number;
	maxPrecommitFiles: number;
	selectedIntegrationTestFiles: readonly string[];
	truncatedIntegrationOverflowFiles: readonly string[];
	highBlastRadiusMatches: readonly string[];
	platformSpecificMatches: readonly string[];
	policyEnabled: boolean;
}

export interface ValidationPlanCandidateBinding {
	baseRef: string;
	fixedBaseCommitSha: string | null;
	candidateHeadSha: string | null;
	candidateTreeOid: string | null;
	policySha256: string;
	worktreeDirty: boolean;
	dirtyPaths: string[];
}

export interface BaseBranchSyncValidationCommandSpec {
	name: string;
	argv: string[];
	coverage: string[];
}

export interface WorkObligations {
	role: "primary" | "supplement" | "review_only";
	carried: string[];
	required: string[];
	deferred: string[];
	selection: {
		rootTests: string[];
		webMode: AffectedChecksJsonPlanInput["webTestMode"];
		webInputs: string[];
		guards: string[];
		recoveryTests?: string[];
		deferredConsumers?: string[];
		overflow: string[];
		unknownReasons: string[];
	};
	inputs: Record<string, string[]>;
}

export type BaseBranchSyncValidationPlanDocument = {
	candidateBinding: ValidationPlanCandidateBinding;
	commands: BaseBranchSyncValidationCommandSpec[];
} & (
	| { schemaVersion: 1 }
	| {
			schemaVersion: 2;
			requiredExecutorCapabilities: [typeof TASK_VALIDATION_CAPABILITY | typeof WORK_VALIDATION_CAPABILITY];
			taskValidation: TaskValidationAssessment;
			validationScope: "full" | "affected" | "targeted" | "review_only";
			obligations?: WorkObligations;
			postHandback: "mainline_train" | "train_on_recovery" | "none";
			remainingImpact?: { unknownReasons: string[]; deferredCount: number };
	  }
);

export interface TrainProducerReadinessObservation {
	trainOutage?: "stalled" | "environment_blocked" | "integrity" | null;
	verifiedConditionalDecision?: ConditionalTrainDecision | null;
	latestFailureExecution?: FailureExecutionEvidence | null;
	latestTriageReport?: MonitorAiTriageAndAttributionReport | null;
	platformKey: string;
	osPlatform: string;
	cpuArch: string;
	watermark: PlatformGreenWatermark | null;
	latestRun: MainlineTrainRunRecord | null;
	stateIntegrityCorruptedReason?: string | null;
	mainlineHealth?: MainlineHealthAssessment | null;
	activeTrainLockPresent: boolean;
	launchdAgentLoaded: boolean;
	allowBootstrapTrigger: boolean;
	allowDeferWhenTrainRed: boolean;
	nowMs?: number;
}

export interface SyncValidationPlanningInput {
	taskValidation?: TaskValidationAssessment;
	mainlineDelta?: AffectedChecksJsonPlanInput;
	mainlineDeletions?: boolean;
	validationConsumers?: string[];
	deferredConsumers?: string[];
	policy: MainlineTestTrainPolicyFile;
	policySha256: string;
	affectedPlan: AffectedChecksJsonPlanInput;
	candidateBinding: Omit<ValidationPlanCandidateBinding, "policySha256">;
	trainReadiness: TrainProducerReadinessObservation;
	webRuntimeDirectEntryPaths?: readonly string[];
	webRuntimeDependencyGraph?: Readonly<Record<string, readonly string[]>>;
	npmExecutablePath: string;
	worktreeRootPath?: string;
	allLiveRootTestFiles?: readonly string[];
	ledgerId?: string;
	requireFull?: boolean;
	highSemanticConflict?: boolean;
	repairIncremental?: boolean;
	forceNonIncrementalFull?: boolean;
}

export type ValidationRoutingRoute = "defer_heavy_to_train" | "inline_full_before_handback";

export interface ValidationDimensionAssessment {
	dimension1TrainOperational: {
		ok: boolean;
		status:
			| "ready_green"
			| "ready_bootstrap_pending"
			| "policy_disabled"
			| "state_corrupted"
			| "train_red"
			| "train_unavailable"
			| "stale_train_watermark"
			| "no_producer_configured"
			| "candidate_base_unresolved";
		detail: string;
	};
	dimension2ChangeRisk: {
		tier: "standard" | "contract_fast_gate" | "high_blast_radius";
		highBlastRadiusMatches: string[];
		contractFastGateMatches: string[];
	};
	dimension3SemanticConflictRisk: {
		highRisk: boolean;
		detail: string;
	};
	dimension4UserProofRequirement: {
		requireFull: boolean;
		detail: string;
	};
	dimension5PlatformCoverage: {
		/** 包含路径提示在内的实际覆盖情况。仅宿主支持性参与交回门禁。 */
		covered: boolean;
		currentPlatformSupported: boolean;
		platformSpecificMatches: string[];
		currentPlatformId: string;
		supportedTrainPlatforms: string[];
		detail: string;
	};
}

export interface UnbudgetedSafetyImpactSet {
	allImpactedTestFiles: string[];
	unknown: boolean;
	unknownReasons: string[];
}

export interface RedPeriodShadowAssessment {
	shadowModeOnly: true;
	actualRoutePreserved: ValidationRoutingRoute;
	safetyImpactTestCount: number;
	safetyImpactUnknown: boolean;
	safetyImpactUnknownReasons: string[];
	intersectsFailedRunFiles: boolean;
	intersectingFailedRunFiles: string[];
	deterministic2Of2Unfixed: boolean;
	isPureUiOrMappedDocsCandidate: boolean;
	candidateWouldQualifyForFutureShadowDefer: boolean;
	disqualifyingReasons: string[];
}

// 仅供外部执行器联调。无 commands，永不写入实际执行的 validation-plan.json。
export interface ConditionalValidationPreview {
	schemaVersion: 2;
	requiredExecutorCapabilities: ["train_conditional_acceptance_v1"];
	candidateBinding: ValidationPlanCandidateBinding;
	preLandMainlineHealthGate: {
		mode: "train_conditional_acceptance_v1";
		platformKey: string;
		decision: ConditionalTrainDecision;
		requiredAffectedTests: string[];
	};
}

export interface HandbackScope {
	changedFiles: string[];
	requiredAffectedTests: string[];
	allWebTests: string[];
	unknownReasons: string[];
	blockers: string[];
}

export interface BaseBranchSyncValidationPlanDecision {
	conditionalValidationPreview?: ConditionalValidationPreview;
	mainlineObservation?: {
		quality: string;
		availability: string;
		implicatedTests: string[];
		unknownReasons: string[];
	};
	route: ValidationRoutingRoute;
	reasons: string[];
	warnings: string[];
	trainBootstrapPending: boolean;
	webTypecheckAffected: boolean;
	webRuntimeAffected: boolean;
	matchedWebRuntimePaths: string[];
	checkTaskEntersHeavyTestPool: boolean;
	matchedSerialIntegrationFiles: string[];
	recommendedRequiredValidationCoverage: string[];
	recommendedSyncFlags: string[];
	requiresBaseBranchSyncWs3Flags: boolean;
	recommendedPostHandbackAction: string | null;
	mainlineHealth?: MainlineHealthAssessment | null;
	redPeriodShadowAssessment?: RedPeriodShadowAssessment | null;
	dimensions: ValidationDimensionAssessment;
	validationPlan: BaseBranchSyncValidationPlanDocument;
}

/**
 * 调度预算集合与安全影响集合解耦：
 * 在预算截断（60 precommit / 20 integration）之前取全部受影响测试并集，并补齐非导入依赖映射（含 web-ui 浏览器集成子集与 Web 测试范围），
 * 防止 5f2b9 溢出区命中旧 2/2 失败、或 web-ui 改动漏算浏览器集成测试/Web 单测而产生假零交集。
 */
export function computeUnbudgetedSafetyImpactSet(
	affectedPlan: AffectedChecksJsonPlanInput,
	options?: {
		allLiveRootTestFiles?: readonly string[];
		repositoryRootPath?: string;
		failedRunWebTestFiles?: readonly string[];
	},
): UnbudgetedSafetyImpactSet {
	const impacted = new Set<string>();
	for (const list of [
		affectedPlan.selectedPrecommitTestFiles,
		affectedPlan.truncatedPrecommitOverflowFiles,
		affectedPlan.selectedIntegrationTestFiles,
		affectedPlan.truncatedIntegrationOverflowFiles,
		affectedPlan.explicitPrecommitTestFiles,
	]) {
		for (const file of list) {
			const normalized = normalizeRepoRelativePath(file);
			if (normalized) impacted.add(normalized);
		}
	}

	const unknownReasons: string[] = [];
	// 仅当 related 模式且未枚举出任何选定单测但存在待测输入时才标未枚举（run-affected-checks 在 <=60 预算内返回 related 但已完整枚举 selectedPrecommitTestFiles）
	if (
		affectedPlan.precommitTestMode === "related" &&
		affectedPlan.selectedPrecommitTestFiles.length === 0 &&
		(affectedPlan.rootRelatedInputFiles.length > 0 || affectedPlan.explicitPrecommitTestFiles.length > 0)
	) {
		unknownReasons.push("precommit_mode_related_unenumerated");
	}

	const changedFiles = affectedPlan.changedFiles.map(normalizeRepoRelativePath).filter(Boolean);
	for (const file of changedFiles) {
		const nonImportMatch = resolveExplicitNonImportRootTestConsumers({
			changedFile: file,
			allLiveTestFiles: options?.allLiveRootTestFiles,
			repositoryRootPath: options?.repositoryRootPath,
		});
		for (const testFile of nonImportMatch.matchedTestFiles) {
			impacted.add(testFile);
		}
		if (file.startsWith("web-ui/") && /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(file)) {
			impacted.add(file);
		}

		const isPureDoc = isPureUnconsumedMarkdownDoc(file);
		const isUiSubset = isWebUiBrowserSubsetOnlySeed(file);
		const hasExplicitRule = nonImportMatch.matchedRuleIds.length > 0;
		const isTrackedCodeExtension = /\.(?:[cm]?[jt]sx?|mjs|cjs|json|css|scss|html|svg)$/iu.test(file);
		const isKnownTrackedCodeFile =
			isTrackedCodeExtension &&
			(file.startsWith("src/") ||
				file.startsWith("scripts/") ||
				file.startsWith("test/") ||
				file.startsWith("web-ui/"));
		if (!isPureDoc && !isUiSubset && !hasExplicitRule && !isKnownTrackedCodeFile) {
			unknownReasons.push(`unmapped_or_outside_known_roots:${file}`);
		}
		if (isUiSubset && !options?.allLiveRootTestFiles) {
			unknownReasons.push("web_ui_browser_integration_inventory_unavailable");
		}
	}

	if (affectedPlan.enumeratedWebTests) {
		for (const test of affectedPlan.enumeratedWebTests) impacted.add(test);
	} else if (affectedPlan.webTestMode === "full") {
		unknownReasons.push("web_test_mode_full_unenumerated");
	} else if (affectedPlan.webTestMode === "related") {
		for (const webInput of affectedPlan.webRelatedInputFiles) {
			const normalized = normalizeRepoRelativePath(webInput);
			if (normalized) impacted.add(normalized);
		}
		if ((options?.failedRunWebTestFiles?.length ?? 0) > 0) {
			unknownReasons.push("web_test_related_scope_unenumerated_while_web_test_failed");
		}
	}

	return {
		allImpactedTestFiles: [...impacted].sort(),
		unknown: unknownReasons.length > 0,
		unknownReasons: [...new Set(unknownReasons)],
	};
}

function normalizeRepoRelativePath(rawPath: string): string {
	return rawPath.replaceAll("\\", "/").replace(/^\.\//u, "").trim();
}

export function computePolicySha256(rawText: string): string {
	return createHash("sha256").update(rawText, "utf8").digest("hex");
}

function isExistingRegularFile(candidatePath: string): boolean {
	try {
		return existsSync(candidatePath) && statSync(candidatePath).isFile();
	} catch {
		return false;
	}
}

export function resolveLocalImportTarget(
	fromRepoRelativeFile: string,
	specifier: string,
	repositoryRootPath: string,
): string | null {
	if (!specifier.startsWith(".")) return null;
	const baseDir = dirname(join(repositoryRootPath, fromRepoRelativeFile));
	const rawTarget = resolve(baseDir, specifier);
	const strippedJs = rawTarget.replace(/\.(?:[cm]?js)$/u, "");
	const candidates = [
		rawTarget,
		`${rawTarget}.ts`,
		`${rawTarget}.tsx`,
		`${rawTarget}.mts`,
		`${rawTarget}.cts`,
		`${strippedJs}.ts`,
		`${strippedJs}.tsx`,
		`${strippedJs}.mts`,
		`${strippedJs}.cts`,
		join(rawTarget, "index.ts"),
		join(rawTarget, "index.tsx"),
	];
	for (const candidate of candidates) {
		if (!isExistingRegularFile(candidate)) continue;
		const rel = normalizeRepoRelativePath(relative(repositoryRootPath, candidate));
		if (!rel.startsWith("..") && !rel.startsWith("/")) {
			return rel;
		}
	}
	return null;
}

/**
 * 使用 TypeScript AST 提取非纯类型的本地相对导入/再导出（过滤 import type / export type 以及全为 type 的具名导入）。
 */
export function collectRuntimeLocalImportSpecifiersFromSource(
	sourcePath: string,
	sourceText: string,
	ts = loadValidationTypeScript(),
): string[] {
	const scriptKind = sourcePath.endsWith(".tsx")
		? ts.ScriptKind.TSX
		: sourcePath.endsWith(".jsx")
			? ts.ScriptKind.JSX
			: ts.ScriptKind.TS;
	const sourceFile = ts.createSourceFile(sourcePath, sourceText, ts.ScriptTarget.Latest, false, scriptKind);
	const specifiers = new Set<string>();

	const visit = (node: Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			const clause = node.importClause;
			if (!clause) {
				// side-effect import: import "./foo"
				specifiers.add(node.moduleSpecifier.text);
			} else if (!clause.isTypeOnly) {
				const hasDefault = Boolean(clause.name);
				const bindings = clause.namedBindings;
				const hasRuntimeNamed =
					!bindings ||
					ts.isNamespaceImport(bindings) ||
					(ts.isNamedImports(bindings) && bindings.elements.some((el) => !el.isTypeOnly));
				if (hasDefault || hasRuntimeNamed) {
					specifiers.add(node.moduleSpecifier.text);
				}
			}
		} else if (
			ts.isExportDeclaration(node) &&
			!node.isTypeOnly &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const clause = node.exportClause;
			const hasRuntimeExport =
				!clause ||
				ts.isNamespaceExport(clause) ||
				(ts.isNamedExports(clause) && clause.elements.some((el) => !el.isTypeOnly));
			if (hasRuntimeExport) {
				specifiers.add(node.moduleSpecifier.text);
			}
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments.length >= 1 &&
			node.arguments[0] &&
			ts.isStringLiteral(node.arguments[0])
		) {
			specifiers.add(node.arguments[0].text);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return [...specifiers].filter((spec) => spec.startsWith(".")).sort();
}

/**
 * 从 web-ui/vitest.config.ts 提取真实运行时值引用别名（支持多行与尾逗号，严格排除仅存在于 web-ui/tsconfig.json 的纯类型 @runtime-trpc）。
 */
export function extractWebUiVitestRuntimeAliasPaths(vitestConfigText: string): string[] {
	const discovered = new Set<string>();
	const aliasResolveRegex = /resolve\s*\(\s*__dirname\s*,\s*["'](\.\.[^"']+)["']\s*,?\s*\)/gu;
	for (const match of vitestConfigText.matchAll(aliasResolveRegex)) {
		const rawRel = match[1];
		if (!rawRel) continue;
		const normalized = normalizeRepoRelativePath(rawRel.replace(/^\.\.\//u, ""));
		if (normalized && !normalized.startsWith("..")) {
			discovered.add(normalized);
		}
	}
	return [...discovered].sort();
}

function collectDirectRelativeRootImportsFromWebUiSrc(
	repositoryRootPath: string,
	ts: ReturnType<typeof loadValidationTypeScript>,
): string[] {
	const webUiSrcDir = join(repositoryRootPath, "web-ui", "src");
	if (!existsSync(webUiSrcDir)) return [];
	const discovered = new Set<string>();

	const walk = (directoryPath: string): void => {
		for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
			const entryPath = join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				walk(entryPath);
			} else if (entry.isFile() && /\.(?:[cm]?[jt]sx?)$/u.test(entry.name)) {
				const sourceText = readFileSync(entryPath, "utf8");
				if (!sourceText.includes("../")) continue;
				const repoRelFile = normalizeRepoRelativePath(relative(repositoryRootPath, entryPath));
				for (const specifier of collectRuntimeLocalImportSpecifiersFromSource(entryPath, sourceText, ts)) {
					if (!specifier.startsWith("..")) continue;
					const target = resolveLocalImportTarget(repoRelFile, specifier, repositoryRootPath);
					if (target && (target.startsWith("src/") || target.startsWith("test/"))) {
						discovered.add(target);
					}
				}
			}
		}
	};
	walk(webUiSrcDir);
	return [...discovered].sort();
}

/**
 * 构建 web-ui 真实运行时共享依赖图：
 * 以 web-ui/vitest.config.ts 的 resolve.alias、web-ui/src 运行时相对导入与 WEB_UI_SHARED_SOURCE_FILES 为入口，
 * 排除纯类型入口（如 src/trpc/app-router.ts），递归追踪非 type-only 的静态依赖。
 */
export function resolveWebUiRuntimeSharedDependencyGraph(repositoryRootPath: string): {
	directEntryPaths: string[];
	dependencyToDirectEntries: Record<string, string[]>;
} {
	const vitestConfigPath = join(repositoryRootPath, "web-ui", "vitest.config.ts");
	const aliasEntries = existsSync(vitestConfigPath)
		? extractWebUiVitestRuntimeAliasPaths(readFileSync(vitestConfigPath, "utf8"))
		: [];
	const ts = loadValidationTypeScript(repositoryRootPath);
	const directRelativeEntries = collectDirectRelativeRootImportsFromWebUiSrc(repositoryRootPath, ts);
	const directEntryPaths = [...new Set([...aliasEntries, ...directRelativeEntries, ...WEB_UI_SHARED_SOURCE_FILES])]
		.filter((entry) => entry !== "src/trpc/app-router.ts")
		.sort();

	const dependencyToEntriesSet = new Map<string, Set<string>>();
	const importsCache = new Map<string, string[]>();

	const getRuntimeImports = (repoRelFile: string): string[] => {
		const cached = importsCache.get(repoRelFile);
		if (cached) return cached;
		const absolutePath = join(repositoryRootPath, repoRelFile);
		if (!isExistingRegularFile(absolutePath)) {
			importsCache.set(repoRelFile, []);
			return [];
		}
		const sourceText = readFileSync(absolutePath, "utf8");
		const targets = new Set<string>();
		for (const specifier of collectRuntimeLocalImportSpecifiersFromSource(absolutePath, sourceText, ts)) {
			const target = resolveLocalImportTarget(repoRelFile, specifier, repositoryRootPath);
			if (target && target !== "src/trpc/app-router.ts") targets.add(target);
		}
		const list = [...targets].sort();
		importsCache.set(repoRelFile, list);
		return list;
	};

	for (const entryPath of directEntryPaths) {
		const visited = new Set<string>();
		const stack = [entryPath];
		while (stack.length > 0) {
			const current = stack.pop();
			if (!current || visited.has(current)) continue;
			visited.add(current);
			let owners = dependencyToEntriesSet.get(current);
			if (!owners) {
				owners = new Set<string>();
				dependencyToEntriesSet.set(current, owners);
			}
			owners.add(entryPath);
			for (const imported of getRuntimeImports(current)) {
				if (!visited.has(imported)) stack.push(imported);
			}
		}
	}

	const dependencyToDirectEntries: Record<string, string[]> = {};
	for (const [dep, entries] of [...dependencyToEntriesSet.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		dependencyToDirectEntries[dep] = [...entries].sort();
	}
	return { directEntryPaths, dependencyToDirectEntries };
}

export function evaluateWebRuntimeAffected(options: {
	changedFiles: readonly string[];
	webRuntimeDirectEntryPaths?: readonly string[];
	webRuntimeDependencyGraph?: Readonly<Record<string, readonly string[]>>;
}): { webRuntimeAffected: boolean; matchedPaths: string[] } {
	const configTriggers = new Set<string>(WEB_UI_SHARED_CONFIG_TRIGGER_FILES);
	const directSet = new Set<string>((options.webRuntimeDirectEntryPaths ?? []).map(normalizeRepoRelativePath));
	const depGraph = options.webRuntimeDependencyGraph ?? {};

	const matched: string[] = [];
	for (const rawFile of options.changedFiles) {
		const file = normalizeRepoRelativePath(rawFile);
		if (!file || file === "src/trpc/app-router.ts") continue;
		if (
			file.startsWith("web-ui/") ||
			file.startsWith("test/output-mode/") ||
			configTriggers.has(file) ||
			directSet.has(file) ||
			Boolean(depGraph[file]?.length)
		) {
			matched.push(file);
		}
	}
	const uniqueMatched = [...new Set(matched)].sort();
	return {
		webRuntimeAffected: uniqueMatched.length > 0,
		matchedPaths: uniqueMatched,
	};
}

/**
 * 账本 ID 必须绑定到稳定工作树路径 + baseRef（绝不绑定易变的 candidateHeadSha），
 * 确保因 base 漂移重吸收或修复提交后重新规划时，check:full:incremental 能跨提交结转已通过记录。
 */
export function deriveStableWorktreeLedgerId(baseRef: string, worktreeRootPath?: string): string {
	const seed = `${resolve(worktreeRootPath ?? process.cwd())}:${baseRef}`;
	const digest = createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 12);
	return `sync-${digest}`;
}

function parseNpmScriptCommand(rawCommand: string | undefined, fallbackScript: string): string[] {
	const trimmed = rawCommand?.trim();
	if (!trimmed) return ["run", fallbackScript];
	const tokens = trimmed.split(/\s+/u).filter(Boolean);
	if (tokens[0] === "npm" && tokens.length >= 2) {
		return tokens.slice(1);
	}
	return ["run", fallbackScript];
}

// 记录专项实际使用的本地输入。复核者可另列非导入的运行时消费者。
function testInputs(root: string | undefined, tests: Set<string>, declared: string[]) {
	const graph = new Map<string, string[]>();
	const inputs: Record<string, string[]> = {};
	for (const test of tests) {
		const paths = new Set([test, ...declared]);
		if (root)
			for (const file of paths) {
				if (!/\.[cm]?[jt]sx?$/u.test(file)) continue;
				const path = join(root, file);
				if (!isExistingRegularFile(path)) continue;
				const dependencies =
					graph.get(file) ??
					collectRuntimeLocalImportSpecifiersFromSource(
						file,
						readFileSync(path, "utf8"),
						loadValidationTypeScript(root),
					)
						.map((spec) => resolveLocalImportTarget(file, spec, root))
						.filter((p): p is string => p !== null);
				graph.set(file, dependencies);
				for (const child of dependencies) paths.add(child);
			}
		inputs[test] = [...paths].sort();
	}
	return inputs;
}

/**
 * 纯函数：按 5 维适用性决策矩阵生成确定性 base-branch-sync validation-plan.json 与推荐执行参数。
 */
export function planBaseBranchSyncValidation(input: SyncValidationPlanningInput): BaseBranchSyncValidationPlanDecision {
	const { policy, affectedPlan, trainReadiness, taskValidation } = input;
	const changedFiles = [...new Set(affectedPlan.changedFiles.map(normalizeRepoRelativePath).filter(Boolean))].sort();
	const candidateBinding: ValidationPlanCandidateBinding = {
		...input.candidateBinding,
		policySha256: input.policySha256,
	};
	if (
		taskValidation &&
		(candidateBinding.baseRef !== "main" ||
			candidateBinding.worktreeDirty ||
			candidateBinding.dirtyPaths.length ||
			taskValidation.snapshot.base !== candidateBinding.fixedBaseCommitSha ||
			taskValidation.snapshot.candidate !== candidateBinding.candidateHeadSha ||
			taskValidation.snapshot.tree !== candidateBinding.candidateTreeOid ||
			taskValidation.policySha256 !== candidateBinding.policySha256 ||
			!changedFiles.length)
	)
		throw new Error("交回资格与当前任务、基线或策略不符");

	const work = taskValidation?.work;
	if (work && !policy.enabled) throw new Error("工作版本协议已停用，保留原操作，不能在接续时切换到旧版");
	const highBlastRadiusGlobs = policy.highBlastRadiusPathGlobs ?? [];
	const contractFastGateGlobs = policy.contractFastGatePathGlobs ?? [];
	const contractFastGateRequiredTests = policy.contractFastGateRequiredTests ?? [];
	const platformSpecificGlobs = policy.platformSpecificPathGlobs ?? [];
	const supportedTrainPlatforms = policy.supportedTrainPlatforms ?? [];

	const highBlastRadiusMatches = changedFiles.filter((file) =>
		highBlastRadiusGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);
	const contractFastGateMatches = changedFiles.filter((file) =>
		contractFastGateGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);
	const platformSpecificMatches = changedFiles.filter((file) =>
		platformSpecificGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);

	const hasWebSupplement = taskValidation?.supplementalTests.some((file) => file.startsWith("web-ui/")) ?? false;
	const webTypecheckAffected = affectedPlan.runWebTypecheck || !!work?.requireWebRecovery;
	const webRuntimeEval = evaluateWebRuntimeAffected({
		changedFiles: affectedPlan.rootPackageWebInputsUnchanged
			? changedFiles.filter((file) => file !== "package.json")
			: changedFiles,
		webRuntimeDirectEntryPaths: input.webRuntimeDirectEntryPaths,
		webRuntimeDependencyGraph: input.webRuntimeDependencyGraph,
	});
	const webRuntimeAffected = webRuntimeEval.webRuntimeAffected || hasWebSupplement || !!work?.requireWebRecovery;

	const matchedSerialIntegrationFiles = affectedPlan.selectedIntegrationTestFiles
		.map(normalizeRepoRelativePath)
		.filter((file) => SERIAL_INTEGRATION_SET.has(file))
		.sort();
	const checkTaskEntersHeavyTestPool = matchedSerialIntegrationFiles.length > 0;

	const warnings: string[] = [];
	if (candidateBinding.worktreeDirty) {
		warnings.push(
			`工作树存在 ${candidateBinding.dirtyPaths.length} 个未提交/未跟踪路径；请确认未将临时产物写入 worktree，否则会影响变更面评估与候选绑定。`,
		);
	}

	// 维度 1：基线测试列车与 Producer 运转评估（严格 fail-closed）
	const nowMs = trainReadiness.nowMs ?? Date.now();
	const maxStaleHours = policy.maxStaleTrainAgeHours ?? 24;
	const watermark = trainReadiness.watermark;
	const verifiedAt = watermark ? Date.parse(watermark.verifiedAtIso) : nowMs;
	const watermarkBehindBase = !!watermark && watermark.lastGreenCommitSha !== candidateBinding.fixedBaseCommitSha;
	const staleExceeded = nowMs - verifiedAt > maxStaleHours * 3_600_000;
	const ancestryIntact = trainReadiness.mainlineHealth?.greenWatermarkAndPendingCoverage.ancestryIntact;
	const missingAncestry =
		watermarkBehindBase && (ancestryIntact === false || (staleExceeded && ancestryIntact !== true));
	const latestRun = trainReadiness.latestRun;
	const conditional = trainReadiness.verifiedConditionalDecision;
	const producerAvailable = trainReadiness.launchdAgentLoaded || trainReadiness.allowBootstrapTrigger;

	let dim1: ValidationDimensionAssessment["dimension1TrainOperational"];
	let trainBootstrapPending = false;

	if (!policy.enabled) {
		dim1 = {
			ok: false,
			status: "policy_disabled",
			detail: "test/mainline-test-train-policy.json 中 enabled=false，禁止将全量验证延迟到列车。",
		};
	} else if (trainReadiness.stateIntegrityCorruptedReason) {
		// 平台槽位或最新运行记录损坏/悬挂引用时严格 fail-closed，绝不降级成冷启动或绿灯放行
		dim1 = {
			ok: false,
			status: "state_corrupted",
			detail: `基线列车状态文件损坏或引用悬挂（${trainReadiness.stateIntegrityCorruptedReason}），按 fail-closed 回落 inline_full_before_handback。`,
		};
	} else if (!candidateBinding.fixedBaseCommitSha) {
		dim1 = {
			ok: false,
			status: "candidate_base_unresolved",
			detail: `无法解析基准分支 ${candidateBinding.baseRef} 的 commit SHA，fail-closed 回落 inline_full_before_handback。`,
		};
	} else if (!producerAvailable) {
		// 即使当前 main 恰好等于历史绿灯水位或存在一次性运行中的列车锁，本卡落地后会推进 main；若无匹配当前仓库/分支的常驻 launchd 代理或调用方显式触发承诺，新提交将无人执行全量验证
		dim1 = {
			ok: false,
			status: "no_producer_configured",
			detail: trainReadiness.activeTrainLockPresent
				? "检测到活跃列车锁但未检测到匹配当前仓库与基准分支的 launchd 代理，且调用方未指定 --allow-bootstrap-trigger（一次性列车不会消费落地后新增提交）；回落 inline_full_before_handback。"
				: "未检测到匹配当前仓库与基准分支的已加载 launchd 代理，且调用方未指定 --allow-bootstrap-trigger；无法保证本卡落地推进基准分支后有人消费全量验证，回落 inline_full_before_handback。",
		};
	} else if (trainReadiness.trainOutage) {
		dim1 = {
			ok: false,
			status: "train_unavailable",
			detail: `列车持续不可用（${trainReadiness.trainOutage}）。交回前独立验证，恢复后重新规划。`,
		};
	} else if (conditional && latestRun?.status !== "failed") {
		dim1 = {
			ok: false,
			status: "train_red",
			detail: "同平台存在已核验的失败及限时采纳建议，外部复核门禁联调完成前保留全量验证。",
		};
	} else if (
		latestRun?.status === "failed" &&
		(!trainReadiness.allowDeferWhenTrainRed ||
			!trainReadiness.mainlineHealth?.unattributedOrInfraPending.verified0Of2Unattributed)
	) {
		// runner 每次运行都会更新 latestRunIdByPlatform，因此 latestRun.status === "failed" 即表明最新运行未回绿（即便同 commit 存在旧绿水位）；
		// 在提供四维健康度时，即使调用方传入 --allow-defer-when-train-red，凡非严格认证的 0/2 窗口
		// （包含 triage_pending、归因不完整、2/2 未修、2/2 疑似已修但未复验、1/2 间歇失败及编译/lint/canary 异常）一律硬禁止红灯降级。
		const triagePendingSuffix =
			trainReadiness.mainlineHealth?.latestFailureFact.kind === "failed_triage_pending"
				? "（归因进行中 triage_pending）"
				: "";
		const hardBlockedByHealth =
			trainReadiness.allowDeferWhenTrainRed &&
			trainReadiness.mainlineHealth != null &&
			!trainReadiness.mainlineHealth.unattributedOrInfraPending.verified0Of2Unattributed;
		dim1 = {
			ok: false,
			status: "train_red",
			detail: hardBlockedByHealth
				? `最近一趟列车运行 ${latestRun.runId} 非严格认证的 0/2 窗口（failure=${trainReadiness.mainlineHealth?.latestFailureFact.kind}, deterministic=${trainReadiness.mainlineHealth?.deterministicRegressionScope.kind}, unattributed=${trainReadiness.mainlineHealth?.unattributedOrInfraPending.kind}）${triagePendingSuffix}，硬门禁拒绝 --allow-defer-when-train-red 覆盖，回落 inline_full_before_handback。`
				: `最近一趟列车运行 ${latestRun.runId} 状态为 failed${triagePendingSuffix}（target=${latestRun.targetCommitSha.slice(0, 9)}），且尚未回绿；默认保守回落 inline_full_before_handback。`,
		};
	} else if (!watermark) {
		trainBootstrapPending = true;
		dim1 = {
			ok: true,
			status: "ready_bootstrap_pending",
			detail:
				"当前平台尚无历史绿灯水位，但已确认存在可用触发闭环（已加载 launchd 代理或显式 --allow-bootstrap-trigger）；首次冷启动允许 defer_heavy_to_train，落地后将立即建立首条水位。",
		};
		warnings.push("首次冷启动列车尚无前序绿灯基线，若首趟列车红灯则无法自动 git bisect，需人工/常规归因。");
	} else {
		if (!Number.isFinite(verifiedAt)) {
			dim1 = {
				ok: false,
				status: "stale_train_watermark",
				detail: `当前平台水位 verifiedAtIso=${watermark.verifiedAtIso} 无法解析，按 fail-closed 回落 inline_full_before_handback。`,
			};
		} else {
			if (missingAncestry) {
				dim1 = {
					ok: false,
					status: "stale_train_watermark",
					detail: "绿灯水位落后且无法核实提交祖先关系，交回前独立验证。",
				};
			} else {
				if (watermarkBehindBase && staleExceeded)
					warnings.push(`历史绿灯已超过 ${maxStaleHours}h，祖先关系完整，新增提交仍须列车补验。`);
				dim1 = {
					ok: true,
					status: "ready_green",
					detail: `平台 ${trainReadiness.platformKey} 列车水位正常（lastGreen=${watermark.lastGreenCommitSha.slice(0, 9)}，verifiedAt=${watermark.verifiedAtIso}）。`,
				};
			}
		}
	}

	// v2 中主线故障只影响列车恢复。平台与主线质量单列，即使处于同一个红灯期也可能同时发生。
	if (work && !dim1.ok) {
		dim1 = { ...dim1, detail: `列车状态 ${dim1.status}，主线保留待验区间。按任务自身风险安排检查。` };
		warnings.push(dim1.detail);
	}
	// 维度 2：改动风险分级
	const dim2: ValidationDimensionAssessment["dimension2ChangeRisk"] =
		highBlastRadiusMatches.length > 0
			? { tier: "high_blast_radius", highBlastRadiusMatches, contractFastGateMatches }
			: contractFastGateMatches.length > 0
				? { tier: "contract_fast_gate", highBlastRadiusMatches: [], contractFastGateMatches }
				: { tier: "standard", highBlastRadiusMatches: [], contractFastGateMatches: [] };

	// 维度 3：语义冲突风险
	const highSemanticConflict = Boolean(input.highSemanticConflict && !work?.priorConflictValidated);
	const dim3: ValidationDimensionAssessment["dimension3SemanticConflictRisk"] = {
		highRisk: highSemanticConflict,
		detail: highSemanticConflict
			? "调用方显式声明本次存在高语义冲突风险（如并发改同一状态机/锁协议），需交回前内联全量验证。"
			: "未声明高语义冲突风险。",
	};

	// 维度 4：用户显式全量证明要求
	const requireFull = Boolean(input.requireFull);
	const dim4: ValidationDimensionAssessment["dimension4UserProofRequirement"] = {
		requireFull,
		detail: requireFull ? "调用方显式要求交回前提供全量通过证明（--require-full）。" : "未要求强制交回前全量证明。",
	};

	// 维度 5：平台覆盖缺口
	const currentPlatformId = `${trainReadiness.osPlatform}-${trainReadiness.cpuArch}`;
	const currentPlatformSupported =
		supportedTrainPlatforms.length === 0 || supportedTrainPlatforms.includes(currentPlatformId);
	const platformNotes: string[] = [];
	if (!currentPlatformSupported)
		platformNotes.push(
			`当前宿主平台 ${currentPlatformId} 不在 supportedTrainPlatforms [${supportedTrainPlatforms.join(", ")}] 内。`,
		);
	if (platformSpecificMatches.length) {
		const linuxOnly = platformSpecificMatches.every((file) => file.includes("linux-kernel-containment"));
		const otherPlatforms = Object.entries({ darwin: "macOS", linux: "Linux", win32: "Windows" })
			.filter(([os]) => os !== trainReadiness.osPlatform && (!linuxOnly || os === "linux"))
			.map(([, label]) => label);
		if (otherPlatforms.length)
			platformNotes.push(
				`平台覆盖缺口（${platformSpecificMatches.join(", ")}）：本机 ${currentPlatformId} 无法验证 ${otherPlatforms.join("、")} 上的行为。`,
			);
		if (
			platformSpecificMatches.some(
				(file) => file.startsWith("packages/desktop/") || file.startsWith(".github/workflows/"),
			)
		)
			platformNotes.push("根测试不执行桌面壳独立套件或 CI 工作流。");
	}
	const dim5: ValidationDimensionAssessment["dimension5PlatformCoverage"] = {
		covered: !platformNotes.length,
		currentPlatformSupported,
		platformSpecificMatches,
		currentPlatformId,
		supportedTrainPlatforms: [...supportedTrainPlatforms],
		detail: platformNotes.join("") || `当前宿主平台 ${currentPlatformId} 受列车覆盖。`,
	};

	const reasons: string[] = [];
	// 已完成当前任务版本所需的全量后，单纯生产者暂时停摆不再使这项义务重开。
	// 缺少生产者、完整性故障、真实失败和显式当前树要求不能用旧全量遮蔽。
	const priorCoverage = taskValidation?.priorCoverage;
	const fulfilled =
		taskValidation?.outcome === "reuse" &&
		!!priorCoverage &&
		(priorCoverage.includes("root-full-tests") || priorCoverage.includes("root-full-tests-incremental")) &&
		(!webRuntimeAffected || priorCoverage.includes("web:test:full")) &&
		(!webTypecheckAffected || priorCoverage.includes("web:typecheck"));
	const pendingRecovery =
		dim1.status === "train_unavailable" &&
		Number.isFinite(verifiedAt) &&
		!missingAncestry &&
		(trainReadiness.trainOutage === "stalled" || trainReadiness.trainOutage === "environment_blocked") &&
		trainReadiness.launchdAgentLoaded &&
		latestRun?.status !== "failed" &&
		!conditional &&
		currentPlatformSupported;
	const currentFull = work && fulfilled && taskValidation?.testedSnapshot?.tree === taskValidation?.snapshot.tree;
	if (!work && !dim1.ok && !(fulfilled && pendingRecovery)) reasons.push(`dim1:${dim1.status}:${dim1.detail}`);
	if (pendingRecovery && fulfilled) warnings.push("本任务已完成一次全量。整合树仍需在主线列车恢复后补验。");
	if (taskValidation) {
		const hints = changedFiles.filter((file) =>
			policy.handbackReviewPathGlobs?.some((glob) => globMatchesRelativePath(glob, file)),
		);
		if (hints.length) warnings.push(`请核查是否需前置全量，路径仅供参考：${hints.join(", ")}`);
		const { review, outcome } = taskValidation;
		if (review && !(fulfilled && review.candidate === taskValidation.testedSnapshot?.candidate)) {
			if (review.candidate !== candidateBinding.candidateHeadSha)
				throw new Error("已采纳建议的候选已变更，请核实适用性并更新或撤回原裁决");
			reasons.push(`review:full:${review.reason}`);
		}
		if (!work && (outcome === "revalidate" || (outcome === "reuse" && !fulfilled)))
			warnings.push(
				`原全量不适用，按当前风险重新规划（${outcome === "reuse" ? "coverage_changed" : taskValidation.reason}）。`,
			);
	} else {
		warnings.push(
			"未收到 task_validation_reuse_v1 交回上下文，旧执行器无法核验或沿用本任务已有全量与复核裁决，请升级后再使用资格沿用。",
		);
	}
	if (highBlastRadiusMatches.length) warnings.push(`高扇出改动需复核影响范围：${highBlastRadiusMatches.join(", ")}`);
	if (work?.scope === "full" && !currentFull) reasons.push("review:full:语义复核要求全量");
	if (dim3.highRisk && !currentFull) reasons.push(`dim3:high_semantic_conflict:${dim3.detail}`);
	if (dim4.requireFull && !currentFull) reasons.push(`dim4:require_full:${dim4.detail}`);
	if (!currentPlatformSupported && !(work && fulfilled)) reasons.push(`dim5:platform_gap:${dim5.detail}`);
	else if (!dim5.covered) warnings.push(dim5.detail);

	const route: ValidationRoutingRoute = reasons.length === 0 ? "defer_heavy_to_train" : "inline_full_before_handback";

	const npmExe = input.npmExecutablePath;
	const commands: BaseBranchSyncValidationCommandSpec[] = [];
	let remainingImpact: { unknownReasons: string[]; deferredCount: number } | undefined;

	let obligations: WorkObligations | undefined;
	const carried = taskValidation?.outcome === "reuse" ? [...new Set(priorCoverage)] : [];
	const supplementOnly = work && (work.scope === "review_only" || work.scope === "targeted" || currentFull);
	const guards = contractFastGateMatches.length ? [...contractFastGateRequiredTests] : [];
	const supplemental = new Set(taskValidation?.supplementalTests);
	const recoveryTests: string[] = [];
	if (route === "defer_heavy_to_train" && taskValidation?.recovery && !supplementOnly) {
		// 受影响检查已经明确选中的失败文件以实跑报告履约，省去同一计划中的第二次调用。
		for (const file of affectedPlan.selectedPrecommitTestFiles)
			if (supplemental.delete(file)) recoveryTests.push(file);
	}

	if (route === "defer_heavy_to_train" && supplementOnly) {
		const coveredByFull = carried.includes("root-full-tests") || carried.includes("root-full-tests-incremental");
		const priorTests = new Set(taskValidation?.priorTests);
		if (!coveredByFull && !carried.includes("contract-fast-gate-guards")) {
			for (const file of guards) if (!priorTests.has(file)) supplemental.add(file);
		}
		for (const file of input.validationConsumers ?? []) supplemental.add(file);
		const currentChecks = new Set(work.currentChecks);
		const changed = work.relationship === "changed" || !carried.length;
		const webChanged =
			changed && webRuntimeEval.matchedPaths.some((path) => !carried.length || work.incrementalPaths.includes(path));
		if (work.lint || currentChecks.has("lint") || !carried.length)
			commands.push({ name: "lint", argv: [npmExe, "run", "lint"], coverage: ["lint"] });
		if (work.typecheck || currentChecks.has("typecheck") || !carried.length || work.relationship === "changed")
			commands.push({ name: "typecheck", argv: [npmExe, "run", "typecheck"], coverage: ["typecheck"] });
		if (
			currentChecks.has("web:typecheck") ||
			webChanged ||
			(webTypecheckAffected && (!carried.includes("web:typecheck") || changed))
		)
			commands.push({ name: "web-typecheck", argv: [npmExe, "run", "web:typecheck"], coverage: ["web:typecheck"] });
		const priorWeb = carried.includes("web:test:full") || [...priorTests].some((path) => path.startsWith("web-ui/"));
		if (webRuntimeEval.webRuntimeAffected && (webChanged || !priorWeb) && !hasWebSupplement)
			commands.push({ name: "web-test-full", argv: [npmExe, "run", "web:test:full"], coverage: ["web:test:full"] });
		if (!commands.length && !supplemental.size && !carried.length) throw new Error("仅复核需要已有工作验证原件");
		reasons.push(
			commands.length || supplemental.size
				? "targeted:只补尚未履行的检查"
				: "review_only:沿用原工作证明，当前整合树交列车覆盖",
		);
	} else if (route === "defer_heavy_to_train") {
		const needsGuards = contractFastGateMatches.length > 0;
		reasons.push(
			needsGuards
				? `defer_heavy_to_train:命中 contractFastGatePathGlobs（${contractFastGateMatches.join(", ")}），执行 check:task + 契约护栏单测，重型全量交由单飞防抖列车合批验证。`
				: "defer_heavy_to_train:执行受影响检查 check:task，整合后的全量交由主线列车合批验证。",
		);

		const alreadyCoveredPrecommit = new Set<string>(
			affectedPlan.selectedPrecommitTestFiles.map(normalizeRepoRelativePath),
		);
		const missingContractGuards = needsGuards
			? contractFastGateRequiredTests
					.map(normalizeRepoRelativePath)
					.filter((testFile) => !alreadyCoveredPrecommit.has(testFile))
			: [];

		const tier1NpmArgs = parseNpmScriptCommand(policy.tier1Command, "check:task");
		const isDefaultTier1CheckTask =
			tier1NpmArgs.length === 2 && tier1NpmArgs[0] === "run" && tier1NpmArgs[1] === "check:task";
		const pinnedBaseArg = candidateBinding.fixedBaseCommitSha ?? candidateBinding.baseRef;

		if (missingContractGuards.length > 0 && isDefaultTier1CheckTask) {
			commands.push({
				name: "tier1-affected-check-with-contract-guards",
				argv: [
					npmExe,
					"run",
					"sync:tier1-contract-gate",
					"--",
					"--base",
					pinnedBaseArg,
					...missingContractGuards.flatMap((file) => ["--guard", file]),
				],
				coverage: [
					"lint",
					"typecheck",
					...(webTypecheckAffected ? ["web:typecheck"] : []),
					"affected-tests",
					"contract-fast-gate-guards",
				],
			});
		} else {
			if (!isDefaultTier1CheckTask) {
				warnings.push(
					`策略配置了自定义 tier1Command（${policy.tier1Command ?? ""}），仅声明 affected-tests 覆盖，不默认声明 lint/typecheck/web:typecheck。`,
				);
			}
			commands.push({
				name: "tier1-affected-check",
				argv: [npmExe, ...tier1NpmArgs, "--", "--base", pinnedBaseArg],
				coverage: isDefaultTier1CheckTask
					? [
							"lint",
							"typecheck",
							...(webTypecheckAffected ? ["web:typecheck"] : []),
							"affected-tests",
							...(needsGuards && missingContractGuards.length === 0 ? ["contract-fast-gate-guards"] : []),
						]
					: [
							"affected-tests",
							...(needsGuards && missingContractGuards.length === 0 ? ["contract-fast-gate-guards"] : []),
						],
			});

			if (missingContractGuards.length > 0) {
				warnings.push(
					"自定义 tier1Command 无法与 sync:tier1-contract-gate 原子合并，契约护栏单测已拆分为独立命令 contract-fast-gate-guard-tests；请确保 requiredValidationCoverage 包含 contract-fast-gate-guards。",
				);
				commands.push({
					name: "contract-fast-gate-guard-tests",
					argv: [npmExe, "run", "test:guarded", "--", "--project", "precommit-safe", ...missingContractGuards],
					coverage: ["contract-fast-gate-guards"],
				});
			}
		}
	}
	if (route === "defer_heavy_to_train") {
		if (taskValidation) {
			const overflow = [
				...affectedPlan.truncatedPrecommitOverflowFiles,
				...affectedPlan.truncatedIntegrationOverflowFiles,
			];
			if (!work && overflow.length && taskValidation.outcome === "reuse") {
				if (!input.mainlineDelta) throw new Error("缺少主线改动的影响集");
				const affectedByMain = computeUnbudgetedSafetyImpactSet(input.mainlineDelta, {
					allLiveRootTestFiles: input.allLiveRootTestFiles,
					repositoryRootPath: input.worktreeRootPath,
				});
				const shared = new Set([...affectedByMain.allImpactedTestFiles, ...input.mainlineDelta.changedFiles]);
				const overlap = overflow.filter((test) => shared.has(test) && !supplemental.has(test));
				const selected = overlap.slice(0, DEFAULT_MAX_AFFECTED_INTEGRATION_FILES);
				for (const test of selected) supplemental.add(test);
				const unknownReasons = [...affectedByMain.unknownReasons];
				if (input.mainlineDeletions) unknownReasons.push("deleted_or_type_changed_input");
				const deferredCount = overlap.length - selected.length;
				if (unknownReasons.length || deferredCount) {
					remainingImpact = { unknownReasons, deferredCount };
					warnings.push(
						`主线与本卡共同影响的预算外测试补跑 ${selected.length} 项，余 ${deferredCount} 项。影响未明 ${unknownReasons.length} 项，交列车补验，不能按零交集处理。`,
					);
				}
			}
		}
	} else if (input.forceNonIncrementalFull || (work && requireFull)) {
		const fullNpmArgs = parseNpmScriptCommand(policy.fullValidationCommand, "check:full");
		commands.push({
			name: "root-full-check",
			argv: [npmExe, ...fullNpmArgs],
			coverage: ["lint", "typecheck", "root-full-tests"],
		});
		if (webTypecheckAffected) {
			commands.push({
				name: "web-typecheck",
				argv: [npmExe, "run", "web:typecheck"],
				coverage: ["web:typecheck"],
			});
		}
		if (webRuntimeAffected) {
			commands.push({
				name: "web-test-full",
				argv: [npmExe, "run", "web:test:full"],
				coverage: ["web:test:full"],
			});
		}
	} else {
		// 默认优先使用工作树级稳定账本的断点增量全量检查（漂移重吸收后跨提交结转通过记录，彻底化解快路径活锁）
		const ledgerId =
			input.ledgerId?.trim() || deriveStableWorktreeLedgerId(candidateBinding.baseRef, input.worktreeRootPath);
		const incrementalBaseArgs = parseNpmScriptCommand(
			policy.incrementalFullValidationCommand,
			"check:full:incremental",
		);
		const incrementalArgs = [...incrementalBaseArgs, "--", "--ledger", ledgerId];
		if (!webRuntimeAffected) {
			incrementalArgs.push("--skip-web");
		}
		commands.push({
			name: input.repairIncremental ? "incremental-full-repair-check" : "incremental-full-check",
			argv: [npmExe, ...incrementalArgs],
			coverage: [
				"lint",
				"typecheck",
				"web:typecheck",
				...(webRuntimeAffected ? ["web:test:full"] : []),
				"root-full-tests-incremental",
			],
		});
	}

	if (
		(work?.requireWebTypecheck || work?.currentChecks?.includes("web:typecheck")) &&
		!commands.some((command) => command.coverage.includes("web:typecheck"))
	)
		commands.push({ name: "web-typecheck", argv: [npmExe, "run", "web:typecheck"], coverage: ["web:typecheck"] });
	// 默认全量没有逐项跳过证明。处置明确失败时仍核实原文件或其替代项。
	const explicitTests = route === "defer_heavy_to_train" ? supplemental : new Set(taskValidation?.retryTests);
	for (const web of [false, true]) {
		const tests = [...explicitTests].filter((file) => file.startsWith("web-ui/") === web).sort();
		if (!tests.length) continue;
		const name = web ? "integration-web-tests" : "integration-root-tests";
		commands.push({
			name,
			argv: web
				? [npmExe, "run", "web:test", "--", ...tests.map((file) => file.slice(7))]
				: [npmExe, "test", "--", ...tests],
			coverage: [name],
		});
	}
	const recommendedRequiredValidationCoverage = [...new Set(commands.flatMap((cmd) => cmd.coverage))];

	let mainlineObservation: BaseBranchSyncValidationPlanDecision["mainlineObservation"];
	const validationScope =
		route === "inline_full_before_handback"
			? "full"
			: !supplementOnly
				? "affected"
				: commands.length
					? "targeted"
					: "review_only";
	if (work && taskValidation) {
		const safety = computeUnbudgetedSafetyImpactSet(affectedPlan, {
			repositoryRootPath: input.worktreeRootPath,
			allLiveRootTestFiles: input.allLiveRootTestFiles,
		});
		const impact = new Set([...changedFiles, ...safety.allImpactedTestFiles, ...guards, ...supplemental]);
		const implicatedTests =
			latestRun?.status === "failed" ? latestRun.failingTestFiles.filter((test) => impact.has(test)) : [];
		const unknownReasons = [...safety.unknownReasons];
		if (input.mainlineDeletions) unknownReasons.push("deleted_or_type_changed_input");
		if (input.mainlineDelta) {
			const upstream = computeUnbudgetedSafetyImpactSet(input.mainlineDelta, {
				repositoryRootPath: input.worktreeRootPath,
				allLiveRootTestFiles: input.allLiveRootTestFiles,
			});
			unknownReasons.push(...upstream.unknownReasons);
			const shared = upstream.allImpactedTestFiles.filter((test) => impact.has(test));
			if (shared.length)
				warnings.push(`请复核累计交互，双方共同影响 ${shared.length} 项，包括 ${shared.slice(0, 8).join(", ")}`);
		}
		mainlineObservation = {
			quality: trainReadiness.mainlineHealth?.latestFailureFact.kind ?? latestRun?.status ?? "unknown",
			availability: trainReadiness.stateIntegrityCorruptedReason
				? "integrity"
				: !producerAvailable
					? "no_producer_configured"
					: (trainReadiness.trainOutage ?? "available"),
			implicatedTests,
			unknownReasons: [...new Set(unknownReasons)].sort(),
		};
		if (implicatedTests.length)
			warnings.push(`本任务可能影响主线失败项，请核对具体失败原因和交互风险：${implicatedTests.join(", ")}`);
		const role =
			validationScope === "review_only"
				? "review_only"
				: validationScope === "targeted" && taskValidation.outcome === "reuse"
					? "supplement"
					: "primary";
		const affected = validationScope === "affected";
		const overflow = [
			...affectedPlan.truncatedPrecommitOverflowFiles,
			...affectedPlan.truncatedIntegrationOverflowFiles,
		];
		const pending = [...new Set([...overflow, ...(input.deferredConsumers ?? [])])].filter(
			(test) => !supplemental.has(test),
		);
		remainingImpact = { unknownReasons: mainlineObservation.unknownReasons, deferredCount: pending.length };
		obligations = {
			role,
			carried: role === "primary" ? [] : carried.sort(),
			required: recommendedRequiredValidationCoverage,
			deferred: ["mainline-combination"],
			selection: {
				rootTests: [
					...new Set(
						[
							...(affected
								? [...affectedPlan.selectedPrecommitTestFiles, ...affectedPlan.selectedIntegrationTestFiles]
								: []),
							...supplemental,
						].filter((path) => path.startsWith("test/")),
					),
				].sort(),
				webMode: affected
					? affectedPlan.webTestMode
					: commands.some((c) => c.coverage.includes("web:test:full"))
						? "full"
						: "skip",
				webInputs: affected ? [...affectedPlan.webRelatedInputFiles] : [],
				guards: guards.sort(),
				...(recoveryTests.length ? { recoveryTests } : {}),
				...(input.deferredConsumers?.length ? { deferredConsumers: input.deferredConsumers } : {}),
				overflow: pending.sort(),
				unknownReasons: mainlineObservation.unknownReasons,
			},
			inputs:
				validationScope === "targeted" || affected
					? testInputs(input.worktreeRootPath, supplemental, work.integrationInputs)
					: {},
		};
	}
	const recommendedSyncFlags = taskValidation
		? route === "inline_full_before_handback"
			? ["--serialize-heavy-handback", "--heavy-handback-wait-timeout-seconds", "60"]
			: []
		: route === "inline_full_before_handback"
			? [
					"--abort-validation-on-base-drift",
					"--abort-on-base-drift-max-elapsed-seconds",
					"600",
					"--serialize-heavy-handback",
					"--heavy-handback-wait-timeout-seconds",
					"60",
				]
			: ["--abort-validation-on-base-drift"];

	const npmBinDir = dirname(npmExe);
	const recommendedPostHandbackAction =
		(route === "defer_heavy_to_train" || (taskValidation && dim1.ok && currentPlatformSupported)) &&
		!trainReadiness.launchdAgentLoaded
			? `PATH="${npmBinDir}:$PATH" "${npmExe}" run train:trigger -- --base-ref ${candidateBinding.baseRef} --detached --reason base-branch-sync-handback`
			: null;

	// Phase 2 影子评估：仅在 dim1=train_red 时输出未截断安全影响集合与未来受限降级候选评估，绝不改变真实放行 route
	let redPeriodShadowAssessment: RedPeriodShadowAssessment | null = null;
	if (dim1.status === "train_red" && latestRun?.status === "failed") {
		const failedRunWebTestFiles = latestRun.stages
			.filter((stage) => stage.stage === "web:test" && stage.status === "failed")
			.flatMap((stage) => stage.failingTestFiles.map(normalizeRepoRelativePath))
			.filter(Boolean);
		const safetySet = computeUnbudgetedSafetyImpactSet(affectedPlan, {
			allLiveRootTestFiles: input.allLiveRootTestFiles,
			repositoryRootPath: input.worktreeRootPath,
			failedRunWebTestFiles,
		});
		const failedRunSet = new Set(latestRun.failingTestFiles.map(normalizeRepoRelativePath).filter(Boolean));
		const intersectingFailedRunFiles = safetySet.allImpactedTestFiles.filter((file) => failedRunSet.has(file));
		const intersectsFailedRunFiles = intersectingFailedRunFiles.length > 0;
		const health = trainReadiness.mainlineHealth ?? null;
		const deterministic2Of2Unfixed =
			!health ||
			health.deterministicRegressionScope.kind === "unfixed_deterministic" ||
			health.deterministicRegressionScope.kind === "unknown_incomplete_triage";
		const isMappedDocOrUiFile = (file: string): boolean => {
			if (isWebUiBrowserSubsetOnlySeed(file) || isPureUnconsumedMarkdownDoc(file)) return true;
			if (!file.endsWith(".md")) return false;
			return resolveExplicitNonImportRootTestConsumers({ changedFile: file }).matchedRuleIds.length > 0;
		};
		const isPureUiOrMappedDocsCandidate =
			changedFiles.length > 0 && changedFiles.every((file) => isMappedDocOrUiFile(file));

		const disqualifyingReasons: string[] = [];
		if (requireFull) disqualifyingReasons.push("dim4_require_full");
		if (highSemanticConflict) disqualifyingReasons.push("dim3_high_semantic_conflict");
		if (!currentPlatformSupported) disqualifyingReasons.push("dim5_platform_gap");
		if (dim2.tier === "high_blast_radius") disqualifyingReasons.push("dim2_high_blast_radius");
		if (deterministic2Of2Unfixed) disqualifyingReasons.push("deterministic_2_of_2_unfixed_or_triage_incomplete");
		if (!health?.unattributedOrInfraPending.verified0Of2Unattributed) {
			disqualifyingReasons.push("not_verified_0_of_2_unattributed_window");
		}
		if (safetySet.unknown) disqualifyingReasons.push("safety_impact_set_unknown");
		if (intersectsFailedRunFiles) disqualifyingReasons.push("unbudgeted_safety_set_intersects_failed_run");
		if (!isPureUiOrMappedDocsCandidate) disqualifyingReasons.push("not_pure_ui_or_mapped_docs");

		redPeriodShadowAssessment = {
			shadowModeOnly: true,
			actualRoutePreserved: route,
			safetyImpactTestCount: safetySet.allImpactedTestFiles.length,
			safetyImpactUnknown: safetySet.unknown,
			safetyImpactUnknownReasons: safetySet.unknownReasons,
			intersectsFailedRunFiles,
			intersectingFailedRunFiles,
			deterministic2Of2Unfixed,
			isPureUiOrMappedDocsCandidate,
			candidateWouldQualifyForFutureShadowDefer: disqualifyingReasons.length === 0,
			disqualifyingReasons,
		};
	}

	let conditionalValidationPreview: ConditionalValidationPreview | undefined;
	if (
		!taskValidation &&
		conditional &&
		dim1.status === "train_red" &&
		dim2.tier !== "high_blast_radius" &&
		!highSemanticConflict &&
		!requireFull &&
		currentPlatformSupported &&
		candidateBinding.candidateHeadSha &&
		candidateBinding.candidateTreeOid &&
		!candidateBinding.worktreeDirty &&
		conditional.targetCommitSha === candidateBinding.fixedBaseCommitSha &&
		!conditional.revoked &&
		conditional.issuedAtMs <= nowMs &&
		conditional.expiresAtMs > nowMs &&
		conditional.expiresAtMs - conditional.issuedAtMs <= 86_400_000 &&
		conditional.failedTestFiles.length > 0 &&
		changedFiles.length > 0 &&
		conditional.failedTestFiles.every(isReviewedPresentationTest) &&
		latestRun?.status !== "aborted" &&
		(latestRun?.status !== "failed" ||
			(latestRun.platformKey === trainReadiness.platformKey &&
				latestRun.baseRef === candidateBinding.baseRef &&
				matchesFailureDecision(
					latestRun,
					trainReadiness.latestTriageReport ?? null,
					conditional,
					trainReadiness.latestFailureExecution ?? null,
				)))
	) {
		const safety = computeUnbudgetedSafetyImpactSet(affectedPlan, {
			allLiveRootTestFiles: input.allLiveRootTestFiles,
			repositoryRootPath: input.worktreeRootPath,
			failedRunWebTestFiles: conditional.failedTestFiles.filter((path) => path.startsWith("web-ui/")),
		});
		const affected = new Set([
			...safety.allImpactedTestFiles,
			...changedFiles,
			...(dim2.tier === "contract_fast_gate" ? contractFastGateRequiredTests : []),
		]);
		if (
			!safety.unknown &&
			!conditional.failedTestFiles.some((path) => affected.has(normalizeRepoRelativePath(path)))
		) {
			conditionalValidationPreview = {
				schemaVersion: 2,
				requiredExecutorCapabilities: ["train_conditional_acceptance_v1"],
				candidateBinding,
				preLandMainlineHealthGate: {
					mode: "train_conditional_acceptance_v1",
					platformKey: trainReadiness.platformKey,
					decision: conditional,
					requiredAffectedTests: [
						...new Set([
							...safety.allImpactedTestFiles,
							...(dim2.tier === "contract_fast_gate" ? contractFastGateRequiredTests : []),
						]),
					].sort(),
				},
			};
			warnings.push("存在限时条件采纳建议，仅供外部执行器联调。交回仍使用原验证计划。");
		}
	}

	return {
		route,
		...(conditionalValidationPreview ? { conditionalValidationPreview } : {}),
		...(mainlineObservation ? { mainlineObservation } : {}),
		reasons,
		warnings,
		trainBootstrapPending,
		webTypecheckAffected,
		webRuntimeAffected,
		matchedWebRuntimePaths: webRuntimeEval.matchedPaths,
		checkTaskEntersHeavyTestPool,
		matchedSerialIntegrationFiles,
		recommendedRequiredValidationCoverage,
		recommendedSyncFlags,
		requiresBaseBranchSyncWs3Flags: true,
		recommendedPostHandbackAction,
		...(trainReadiness.mainlineHealth !== undefined ? { mainlineHealth: trainReadiness.mainlineHealth } : {}),
		...(redPeriodShadowAssessment !== null ? { redPeriodShadowAssessment } : {}),
		dimensions: {
			dimension1TrainOperational: dim1,
			dimension2ChangeRisk: dim2,
			dimension3SemanticConflictRisk: dim3,
			dimension4UserProofRequirement: dim4,
			dimension5PlatformCoverage: dim5,
		},
		validationPlan: taskValidation
			? {
					schemaVersion: 2,
					requiredExecutorCapabilities: [work ? WORK_VALIDATION_CAPABILITY : TASK_VALIDATION_CAPABILITY],
					taskValidation,
					validationScope,
					...(obligations ? { obligations } : {}),
					postHandback: work
						? mainlineObservation?.availability === "available"
							? "mainline_train"
							: "train_on_recovery"
						: pendingRecovery
							? "train_on_recovery"
							: dim1.ok && currentPlatformSupported
								? "mainline_train"
								: "none",
					...(remainingImpact ? { remainingImpact } : {}),
					candidateBinding,
					commands,
				}
			: { schemaVersion: 1, candidateBinding, commands },
	};
}
