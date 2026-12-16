import { createHash } from "node:crypto";
import { z } from "zod";

export const PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_KIND = "cline-kanban-packaged-browser-acceptance-receipt" as const;
export const PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_SCHEMA_VERSION = 1 as const;

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GIT_OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export const packagedBrowserAcceptanceDiagnosticCodeSchema = z.enum([
	"sandbox_blocked",
	"playwright_package_missing",
	"browser_binary_missing",
	"browser_launch_unsupported",
	"runtime_isolation_boot_failed",
	"assets_load_failed",
	"error_boundary_rendered",
	"react_runtime_error",
	"realtime_update_failed",
	"post_reload_realtime_update_failed",
	"timeout",
	"unknown_failure",
]);
export type PackagedBrowserAcceptanceDiagnosticCode = z.infer<typeof packagedBrowserAcceptanceDiagnosticCodeSchema>;

export const packagedBrowserAcceptanceProducerKindSchema = z.enum([
	"github-actions",
	"mainline-test-train",
	"remote-test-train",
	"local-redeployment",
	"manual-cli",
]);
export type PackagedBrowserAcceptanceProducerKind = z.infer<typeof packagedBrowserAcceptanceProducerKindSchema>;

export const packagedBrowserAcceptanceSourceIdentitySchema = z.strictObject({
	commitSha: z.string().regex(GIT_OBJECT_ID_PATTERN),
	treeOid: z.string().regex(GIT_OBJECT_ID_PATTERN),
	contentManifestSha256: z.string().regex(SHA256_PATTERN),
});
export type PackagedBrowserAcceptanceSourceIdentity = z.infer<typeof packagedBrowserAcceptanceSourceIdentitySchema>;

export const packagedBrowserAcceptanceArtifactIdentitySchema = z.strictObject({
	distributionSha256: z.string().regex(SHA256_PATTERN),
	/** 完整 `dist/` 下排除 `*.map` 后的全部可执行/运行产物摘要，使不同构建目录的同平台构建仍可 0s 复用 Layer B。 */
	runtimeDistributionSha256: z.string().regex(SHA256_PATTERN),
	/** `dist/web-ui` 下排除 `*.map` 后的全部实际运行静态资产摘要；跨平台复用 Layer A 的核心锚点。 */
	webUiRuntimeAssetsSha256: z.string().regex(SHA256_PATTERN),
	cliEntrypointSha256: z.string().regex(SHA256_PATTERN),
	appVersion: z.string().min(1),
});
export type PackagedBrowserAcceptanceArtifactIdentity = z.infer<typeof packagedBrowserAcceptanceArtifactIdentitySchema>;

export const packagedBrowserAcceptanceProducerSchema = z.strictObject({
	producerKind: packagedBrowserAcceptanceProducerKindSchema,
	producerRunId: z.string().min(1).nullable(),
	machineId: z.string().min(1).nullable(),
	osPlatform: z.string().min(1),
	cpuArch: z.string().min(1),
	nodeVersion: z.string().min(1),
	nodeModulesAbi: z.string().min(1),
	browserEngine: z.literal("chromium"),
	browserVersion: z.string().min(1).nullable(),
	playwrightVersion: z.string().min(1),
});
export type PackagedBrowserAcceptanceProducer = z.infer<typeof packagedBrowserAcceptanceProducerSchema>;

export const packagedBrowserMockE2eCheckSchema = z.strictObject({
	status: z.enum(["passed", "failed", "environment_blocked", "reused", "not_run"]),
	specFingerprintSha256: z.string().regex(SHA256_PATTERN),
	passedCount: z.number().int().nonnegative(),
	failedCount: z.number().int().nonnegative(),
	durationMs: z.number().nonnegative(),
	diagnosticCode: packagedBrowserAcceptanceDiagnosticCodeSchema.nullable(),
	reusedFromReceiptId: z.string().min(1).nullable(),
});
export type PackagedBrowserMockE2eCheck = z.infer<typeof packagedBrowserMockE2eCheckSchema>;

export const packagedBrowserIsolatedRuntimeSmokeCheckSchema = z.strictObject({
	status: z.enum(["passed", "failed", "environment_blocked", "reused", "headless_protocol_fallback", "not_run"]),
	specFingerprintSha256: z.string().regex(SHA256_PATTERN),
	durationMs: z.number().nonnegative(),
	assertions: z.strictObject({
		assetsHealthy: z.boolean(),
		zeroErrorBoundary: z.boolean(),
		zeroPageErrors: z.boolean(),
		initialSnapshotLoaded: z.boolean(),
		liveDeltaUpdated: z.boolean(),
		postReloadLiveDeltaUpdated: z.boolean(),
	}),
	diagnosticCode: packagedBrowserAcceptanceDiagnosticCodeSchema.nullable(),
	reusedFromReceiptId: z.string().min(1).nullable(),
});
export type PackagedBrowserIsolatedRuntimeSmokeCheck = z.infer<typeof packagedBrowserIsolatedRuntimeSmokeCheckSchema>;

const isoTimestampSchema = z
	.string()
	.min(1)
	.refine((value) => Number.isFinite(Date.parse(value)), "必须为有效 ISO 时间戳");

export const packagedBrowserAcceptanceReceiptSchema = z.strictObject({
	kind: z.literal(PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_KIND),
	schemaVersion: z.literal(PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_SCHEMA_VERSION),
	receiptId: z.string().min(1),
	sourceIdentity: packagedBrowserAcceptanceSourceIdentitySchema.nullable(),
	artifactIdentity: packagedBrowserAcceptanceArtifactIdentitySchema,
	producer: packagedBrowserAcceptanceProducerSchema,
	checks: z.strictObject({
		mockPackagedE2e: packagedBrowserMockE2eCheckSchema,
		isolatedRealRuntimeSmoke: packagedBrowserIsolatedRuntimeSmokeCheckSchema,
	}),
	overallStatus: z.enum(["passed", "failed", "environment_blocked"]),
	failureSummary: z.string().nullable(),
	startedAtIso: isoTimestampSchema,
	concludedAtIso: isoTimestampSchema,
	receiptContentSha256: z.string().regex(SHA256_PATTERN),
	/** 为异机列车（4f4f3）与多机发布（dd5b7）预留的可选签名或外部证明槽位，不参与核心内容哈希。 */
	issuerAttestation: z.record(z.string(), z.unknown()).nullable(),
});
export type PackagedBrowserAcceptanceReceipt = z.infer<typeof packagedBrowserAcceptanceReceiptSchema>;

export type PackagedBrowserAcceptanceReceiptUnsignedBody = Omit<
	PackagedBrowserAcceptanceReceipt,
	"receiptContentSha256" | "issuerAttestation"
>;

function canonicalizeJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeJsonValue(item));
	}
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			sorted[key] = canonicalizeJsonValue(record[key]);
		}
		return sorted;
	}
	return value;
}

export function computePackagedBrowserAcceptanceReceiptContentSha256(
	body: PackagedBrowserAcceptanceReceiptUnsignedBody,
): string {
	const canonical = JSON.stringify(canonicalizeJsonValue(body));
	return createHash("sha256").update(canonical).digest("hex");
}

export function buildSignedPackagedBrowserAcceptanceReceipt(
	body: PackagedBrowserAcceptanceReceiptUnsignedBody,
	issuerAttestation: Record<string, unknown> | null = null,
): PackagedBrowserAcceptanceReceipt {
	const receiptContentSha256 = computePackagedBrowserAcceptanceReceiptContentSha256(body);
	return packagedBrowserAcceptanceReceiptSchema.parse({
		...body,
		receiptContentSha256,
		issuerAttestation,
	});
}

export function verifyPackagedBrowserAcceptanceReceiptIntegrity(
	raw: unknown,
): { ok: true; receipt: PackagedBrowserAcceptanceReceipt } | { ok: false; reason: string } {
	const parsed = packagedBrowserAcceptanceReceiptSchema.safeParse(raw);
	if (!parsed.success) {
		return { ok: false, reason: `回执 schema 校验失败：${parsed.error.issues[0]?.message ?? "invalid"}` };
	}
	const receipt = parsed.data;
	const { receiptContentSha256, issuerAttestation: _unusedAttestation, ...unsignedBody } = receipt;
	const expectedHash = computePackagedBrowserAcceptanceReceiptContentSha256(unsignedBody);
	if (expectedHash !== receiptContentSha256) {
		return { ok: false, reason: "回执内容摘要不匹配（可能被篡改或截断）" };
	}
	return { ok: true, receipt };
}

export interface PackagedBrowserAcceptanceReuseTarget {
	sourceIdentity: PackagedBrowserAcceptanceSourceIdentity | null;
	artifactIdentity: PackagedBrowserAcceptanceArtifactIdentity;
	targetRuntimePlatform: {
		osPlatform: string;
		cpuArch: string;
		nodeModulesAbi: string;
	};
	expectedSpecFingerprintSha256: string;
}

export interface PackagedBrowserAcceptanceReceiptCandidate {
	receipt: PackagedBrowserAcceptanceReceipt;
	receiptPath: string;
}

export interface PackagedBrowserAcceptanceReuseEvaluation {
	reusableLayerA: PackagedBrowserAcceptanceReceiptCandidate | null;
	reusableLayerB: PackagedBrowserAcceptanceReceiptCandidate | null;
	blockedLayerAByNewerFailure: boolean;
	blockedLayerBByNewerFailure: boolean;
	/** 该产物是否存在任何未过期的真实浏览器（Layer A 或 Layer B）失败记录，用于阻断无头协议兜底覆盖已知失败。 */
	hasUnresolvedBrowserFailureForArtifact: boolean;
	corruptedReceiptCount: number;
	reason: string;
}

function sourceIdentityMatchesForPassReuse(
	receiptSource: PackagedBrowserAcceptanceSourceIdentity | null,
	targetSource: PackagedBrowserAcceptanceSourceIdentity | null,
): boolean {
	// 当消费端持有明确干净源码树时，必须严格匹配同 treeOid + contentManifestSha256（拒绝拿脏树或他树回执充数）；
	// 当消费端对脱离源码树的纯独立产物包做校验（targetSource === null）时，允许按精确产物内容摘要匹配来自 CI/列车的可信回执。
	if (targetSource === null) return true;
	if (receiptSource === null) return false;
	return (
		receiptSource.treeOid === targetSource.treeOid &&
		receiptSource.contentManifestSha256 === targetSource.contentManifestSha256
	);
}

function sourceIdentityStrictlyMatches(
	receiptSource: PackagedBrowserAcceptanceSourceIdentity | null,
	targetSource: PackagedBrowserAcceptanceSourceIdentity | null,
): boolean {
	if (targetSource === null) return receiptSource === null;
	if (receiptSource === null) return false;
	return (
		receiptSource.treeOid === targetSource.treeOid &&
		receiptSource.contentManifestSha256 === targetSource.contentManifestSha256
	);
}

function failureSourceIdentityApplies(
	failureSource: PackagedBrowserAcceptanceSourceIdentity | null,
	targetSource: PackagedBrowserAcceptanceSourceIdentity | null,
): boolean {
	// 同字节产物的失败记录无论是否附带源码身份，一律生效（fail-closed：脏树/归档实测出的新失败必阻断旧绿灯）。
	if (failureSource === null || targetSource === null) return true;
	return (
		failureSource.treeOid === targetSource.treeOid &&
		failureSource.contentManifestSha256 === targetSource.contentManifestSha256
	);
}

function receiptTimestampMs(receipt: PackagedBrowserAcceptanceReceipt): number {
	return Date.parse(receipt.concludedAtIso);
}

function compareNewestFirst(
	left: PackagedBrowserAcceptanceReceiptCandidate,
	right: PackagedBrowserAcceptanceReceiptCandidate,
): number {
	const delta = receiptTimestampMs(right.receipt) - receiptTimestampMs(left.receipt);
	if (delta !== 0) return delta;
	return right.receipt.receiptId.localeCompare(left.receipt.receiptId);
}

function isLayerBAssertionsAllPassed(assertions: PackagedBrowserIsolatedRuntimeSmokeCheck["assertions"]): boolean {
	return (
		assertions.assetsHealthy &&
		assertions.zeroErrorBoundary &&
		assertions.zeroPageErrors &&
		assertions.initialSnapshotLoaded &&
		assertions.liveDeltaUpdated &&
		assertions.postReloadLiveDeltaUpdated
	);
}

/**
 * Fail-closed 评估可复用证据：
 * - 只有真实实测通过（`status === "passed"`）的回执才具备被复用的源资格；派生的 `reused` 回执不参与时间比较与二次复用，防止旧绿灯借新时间戳反超更新的真实失败。
 * - Layer A 绑定源码身份 + `webUiRuntimeAssetsSha256` + `specFingerprintSha256` + `passedCount > 0`，跨 OS / 跨 Node 可复用。
 * - Layer B 绑定源码身份 + `runtimeDistributionSha256` + `cliEntrypointSha256` + `webUiRuntimeAssetsSha256` + `specFingerprintSha256` + 同平台同 ABI，支持不同输出目录的同平台构建 0s 复用。
 * - 若同产物存在更新（含同毫秒）的 `failed` 回执（不论失败回执的 `sourceIdentity` 是否为 null），阻断复用旧 `passed`。
 */
export function evaluatePackagedBrowserAcceptanceReceiptReuse(input: {
	rawCandidates: readonly { raw: unknown; receiptPath: string }[];
	target: PackagedBrowserAcceptanceReuseTarget;
}): PackagedBrowserAcceptanceReuseEvaluation {
	const verified: PackagedBrowserAcceptanceReceiptCandidate[] = [];
	let corruptedReceiptCount = 0;

	for (const candidate of input.rawCandidates) {
		const check = verifyPackagedBrowserAcceptanceReceiptIntegrity(candidate.raw);
		if (!check.ok) {
			corruptedReceiptCount++;
			continue;
		}
		verified.push({ receipt: check.receipt, receiptPath: candidate.receiptPath });
	}

	verified.sort(compareNewestFirst);

	const { sourceIdentity, artifactIdentity, targetRuntimePlatform, expectedSpecFingerprintSha256 } = input.target;

	let newestLayerAFailureMs = Number.NEGATIVE_INFINITY;
	let newestLayerBFailureMs = Number.NEGATIVE_INFINITY;
	let newestAnyBrowserFailureForArtifactMs = Number.NEGATIVE_INFINITY;
	let newestFullBrowserPassForArtifactMs = Number.NEGATIVE_INFINITY;

	for (const item of verified) {
		const { receipt } = item;
		if (!failureSourceIdentityApplies(receipt.sourceIdentity, sourceIdentity)) continue;
		const ts = receiptTimestampMs(receipt);
		const webAssetsMatch =
			receipt.artifactIdentity.webUiRuntimeAssetsSha256 === artifactIdentity.webUiRuntimeAssetsSha256;
		const runtimeDistMatch =
			receipt.artifactIdentity.runtimeDistributionSha256 === artifactIdentity.runtimeDistributionSha256 &&
			receipt.artifactIdentity.cliEntrypointSha256 === artifactIdentity.cliEntrypointSha256 &&
			webAssetsMatch;
		const platformMatch =
			receipt.producer.osPlatform === targetRuntimePlatform.osPlatform &&
			receipt.producer.cpuArch === targetRuntimePlatform.cpuArch &&
			receipt.producer.nodeModulesAbi === targetRuntimePlatform.nodeModulesAbi;

		if (
			webAssetsMatch &&
			receipt.checks.mockPackagedE2e.specFingerprintSha256 === expectedSpecFingerprintSha256 &&
			receipt.checks.mockPackagedE2e.status === "failed"
		) {
			if (ts > newestLayerAFailureMs) newestLayerAFailureMs = ts;
			if (ts > newestAnyBrowserFailureForArtifactMs) newestAnyBrowserFailureForArtifactMs = ts;
		}

		if (
			runtimeDistMatch &&
			receipt.checks.isolatedRealRuntimeSmoke.specFingerprintSha256 === expectedSpecFingerprintSha256 &&
			receipt.checks.isolatedRealRuntimeSmoke.status === "failed"
		) {
			if (platformMatch && ts > newestLayerBFailureMs) newestLayerBFailureMs = ts;
			if (ts > newestAnyBrowserFailureForArtifactMs) newestAnyBrowserFailureForArtifactMs = ts;
		}

		if (
			runtimeDistMatch &&
			receipt.overallStatus === "passed" &&
			receipt.checks.mockPackagedE2e.status === "passed" &&
			receipt.checks.isolatedRealRuntimeSmoke.status === "passed" &&
			receipt.checks.mockPackagedE2e.specFingerprintSha256 === expectedSpecFingerprintSha256 &&
			receipt.checks.isolatedRealRuntimeSmoke.specFingerprintSha256 === expectedSpecFingerprintSha256 &&
			ts > newestFullBrowserPassForArtifactMs
		) {
			newestFullBrowserPassForArtifactMs = ts;
		}
	}

	let reusableLayerA: PackagedBrowserAcceptanceReceiptCandidate | null = null;
	let reusableLayerB: PackagedBrowserAcceptanceReceiptCandidate | null = null;
	let blockedLayerAByNewerFailure = false;
	let blockedLayerBByNewerFailure = false;

	for (const item of verified) {
		const { receipt } = item;
		if (!sourceIdentityMatchesForPassReuse(receipt.sourceIdentity, sourceIdentity)) continue;
		const ts = receiptTimestampMs(receipt);

		// 仅接受真实实测通过（status === "passed" 且 overallStatus !== "failed" 的同层或已通过实测）作为复用源，杜绝派生 reused 覆盖更新失败。
		if (
			reusableLayerA === null &&
			receipt.artifactIdentity.webUiRuntimeAssetsSha256 === artifactIdentity.webUiRuntimeAssetsSha256 &&
			receipt.checks.mockPackagedE2e.specFingerprintSha256 === expectedSpecFingerprintSha256 &&
			receipt.checks.mockPackagedE2e.status === "passed" &&
			receipt.checks.mockPackagedE2e.passedCount > 0 &&
			receipt.checks.mockPackagedE2e.failedCount === 0 &&
			receipt.overallStatus === "passed"
		) {
			if (ts <= newestLayerAFailureMs) {
				blockedLayerAByNewerFailure = true;
			} else {
				reusableLayerA = item;
			}
		}

		if (
			reusableLayerB === null &&
			receipt.artifactIdentity.runtimeDistributionSha256 === artifactIdentity.runtimeDistributionSha256 &&
			receipt.artifactIdentity.cliEntrypointSha256 === artifactIdentity.cliEntrypointSha256 &&
			receipt.artifactIdentity.webUiRuntimeAssetsSha256 === artifactIdentity.webUiRuntimeAssetsSha256 &&
			receipt.checks.isolatedRealRuntimeSmoke.specFingerprintSha256 === expectedSpecFingerprintSha256 &&
			receipt.producer.osPlatform === targetRuntimePlatform.osPlatform &&
			receipt.producer.cpuArch === targetRuntimePlatform.cpuArch &&
			receipt.producer.nodeModulesAbi === targetRuntimePlatform.nodeModulesAbi &&
			receipt.checks.isolatedRealRuntimeSmoke.status === "passed" &&
			receipt.overallStatus === "passed" &&
			isLayerBAssertionsAllPassed(receipt.checks.isolatedRealRuntimeSmoke.assertions)
		) {
			if (ts <= newestLayerBFailureMs) {
				blockedLayerBByNewerFailure = true;
			} else {
				reusableLayerB = item;
			}
		}
	}

	const hasUnresolvedBrowserFailureForArtifact =
		newestAnyBrowserFailureForArtifactMs > Number.NEGATIVE_INFINITY &&
		newestAnyBrowserFailureForArtifactMs >= newestFullBrowserPassForArtifactMs;

	const reasons: string[] = [];
	if (reusableLayerA && reusableLayerB) {
		reasons.push("Layer A 与 Layer B 均命中可信实测回执");
	} else if (reusableLayerA) {
		reasons.push("仅 Layer A 命中可信实测回执（Layer B 需本机执行）");
	} else if (reusableLayerB) {
		reasons.push("仅 Layer B 命中可信实测回执（Layer A 需执行）");
	} else {
		reasons.push("未命中可复用实测回执");
	}
	if (blockedLayerAByNewerFailure) reasons.push("Layer A 存在同键更新失败记录，拒绝复用旧通过");
	if (blockedLayerBByNewerFailure) reasons.push("Layer B 存在同键更新失败记录，拒绝复用旧通过");
	if (hasUnresolvedBrowserFailureForArtifact) reasons.push("该产物存在未解决的真实浏览器失败记录");
	if (corruptedReceiptCount > 0) reasons.push(`跳过 ${corruptedReceiptCount} 份损坏或摘要不符的回执`);

	return {
		reusableLayerA,
		reusableLayerB,
		blockedLayerAByNewerFailure,
		blockedLayerBByNewerFailure,
		hasUnresolvedBrowserFailureForArtifact,
		corruptedReceiptCount,
		reason: reasons.join("；"),
	};
}

/**
 * 供主线测试列车在隔离构建前执行 0s 复用预检：
 * 仅当同一干净源码树 + 同平台同 ABI + 相同用例指纹已存在全量实测通过回执，且不存在更新的同源码树失败回执时才可跳过隔离构建。
 */
export function evaluatePreBuildTrainReuseBySourceTree(input: {
	rawCandidates: readonly { raw: unknown; receiptPath: string }[];
	sourceIdentity: PackagedBrowserAcceptanceSourceIdentity;
	targetRuntimePlatform: {
		osPlatform: string;
		cpuArch: string;
		nodeModulesAbi: string;
	};
	expectedSpecFingerprintSha256: string;
}): PackagedBrowserAcceptanceReceiptCandidate | null {
	const verified: PackagedBrowserAcceptanceReceiptCandidate[] = [];
	for (const candidate of input.rawCandidates) {
		const check = verifyPackagedBrowserAcceptanceReceiptIntegrity(candidate.raw);
		if (!check.ok) continue;
		verified.push({ receipt: check.receipt, receiptPath: candidate.receiptPath });
	}
	verified.sort(compareNewestFirst);

	let newestTreeFailureMs = Number.NEGATIVE_INFINITY;
	for (const item of verified) {
		const { receipt } = item;
		if (!sourceIdentityStrictlyMatches(receipt.sourceIdentity, input.sourceIdentity)) continue;
		if (receipt.overallStatus === "failed") {
			const ts = receiptTimestampMs(receipt);
			if (ts > newestTreeFailureMs) newestTreeFailureMs = ts;
		}
	}

	for (const item of verified) {
		const { receipt } = item;
		if (!sourceIdentityStrictlyMatches(receipt.sourceIdentity, input.sourceIdentity)) continue;
		const candidateTs = receiptTimestampMs(receipt);
		if (
			receipt.overallStatus === "passed" &&
			receipt.checks.mockPackagedE2e.status === "passed" &&
			receipt.checks.mockPackagedE2e.passedCount > 0 &&
			receipt.checks.mockPackagedE2e.failedCount === 0 &&
			receipt.checks.mockPackagedE2e.specFingerprintSha256 === input.expectedSpecFingerprintSha256 &&
			receipt.checks.isolatedRealRuntimeSmoke.status === "passed" &&
			receipt.checks.isolatedRealRuntimeSmoke.specFingerprintSha256 === input.expectedSpecFingerprintSha256 &&
			isLayerBAssertionsAllPassed(receipt.checks.isolatedRealRuntimeSmoke.assertions) &&
			receipt.producer.osPlatform === input.targetRuntimePlatform.osPlatform &&
			receipt.producer.cpuArch === input.targetRuntimePlatform.cpuArch &&
			receipt.producer.nodeModulesAbi === input.targetRuntimePlatform.nodeModulesAbi &&
			candidateTs > newestTreeFailureMs
		) {
			// 二次 fail-closed 核对：即使新失败是在脏树或独立产物目录测出（sourceIdentity === null），
			// 只要命中该候选的同产物摘要且时间不早于 candidateTs，一律阻断构建前复用！
			const hasNewerArtifactFailure = verified.some((other) => {
				const otherReceipt = other.receipt;
				if (receiptTimestampMs(otherReceipt) < candidateTs) return false;
				const sameWebUi =
					otherReceipt.artifactIdentity.webUiRuntimeAssetsSha256 ===
					receipt.artifactIdentity.webUiRuntimeAssetsSha256;
				const sameRuntimeDist =
					sameWebUi &&
					otherReceipt.artifactIdentity.runtimeDistributionSha256 ===
						receipt.artifactIdentity.runtimeDistributionSha256 &&
					otherReceipt.artifactIdentity.cliEntrypointSha256 === receipt.artifactIdentity.cliEntrypointSha256;
				const layerAFailed =
					sameWebUi &&
					otherReceipt.checks.mockPackagedE2e.specFingerprintSha256 === input.expectedSpecFingerprintSha256 &&
					otherReceipt.checks.mockPackagedE2e.status === "failed";
				const layerBFailed =
					sameRuntimeDist &&
					otherReceipt.checks.isolatedRealRuntimeSmoke.specFingerprintSha256 ===
						input.expectedSpecFingerprintSha256 &&
					otherReceipt.checks.isolatedRealRuntimeSmoke.status === "failed";
				return layerAFailed || layerBFailed;
			});
			if (hasNewerArtifactFailure) continue;
			return item;
		}
	}
	return null;
}
