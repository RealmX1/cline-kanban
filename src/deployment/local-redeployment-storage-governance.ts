import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { hasConfirmedLocalRedeploymentProcessExit } from "./local-redeployment-failed-attempt-artifact-cleanup";
import {
	compareDeterministicCodeUnits,
	isPathEqualOrInside,
	resolveCanonicalPathHandlingMissingTail,
	resolveTargetBackupBaselinesCoordinationLockPath,
	TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME,
	targetVerifiedBackupBaselineSchema,
} from "./local-redeployment-incremental-backup";
import { readFrozenLocalRedeploymentRequest, writeLocalRedeploymentJson } from "./local-redeployment-preparation";

const CANDIDATE_NODE_MODULES_RELATIVE_SEGMENTS: readonly (readonly string[])[] = [
	["node_modules"],
	["web-ui", "node_modules"],
	["packages", "desktop", "node_modules"],
];

const POST_SUCCESS_CLEANUP_RECEIPT_FILENAME = "post-success-candidate-node-modules-cleanup.json";
const TARGET_STAGE_RECOVERY_BUDGETS_DIRECTORY_NAME = "local-deployment-target-stage-recovery-budgets";
const EXECUTION_RECOGNITION_MARKERS = [
	"frozen-redeployment-request.json",
	"local-deployment-execution.json",
	"runtime-state-backup-receipt.json",
	"owned-command-business-result.json",
] as const;

const TERMINAL_BACKGROUND_VALIDATION_STATUSES = new Set([
	"passed",
	"failed",
	"environment_failed",
	"uncertain",
	"cancelled",
	"superseded",
]);

const deploymentRecordReceiptSchema = z.object({
	ok: z.literal(true),
	deploymentId: z.string().min(1),
	deployedSourceCommit: z.string().min(1),
	deployedAtIso: z.string().optional(),
});

const ownedCommandBusinessResultSchema = z.object({
	disposition: z.string().optional(),
	deploymentExecutionId: z.string().optional(),
	analysis: z
		.object({
			deploymentOutcome: z.string().optional(),
		})
		.optional(),
});

const backgroundValidationTerminalFileSchema = z.object({
	status: z.string().min(1),
	deploymentExecutionId: z.string().min(1),
	candidateSourceCommit: z.string().min(1),
});

const failedAttemptCleanupSettingSchema = z.object({
	automaticCleanupEnabled: z.boolean(),
});

const deployMarkerSchema = z.object({
	deploymentId: z.string().min(1),
});

const backupReceiptReferenceSchema = z.object({
	backupRoot: z.string().min(1),
	referencedBackupOwnerDirectories: z.array(z.string().min(1)).optional(),
	currentEntryBackups: z.array(
		z.object({
			destination: z.string().min(1),
			reusedFromExecutionDirectory: z.string().min(1).optional(),
		}),
	),
});

const backupCheckpointReferenceSchema = z.object({
	destination: z.string().min(1),
	reusedFromExecutionDirectory: z.string().min(1).optional(),
});

const repairContinuationMinimalSchema = z.object({
	rootExecutionDirectory: z.string().min(1),
	failedExecutionDirectory: z.string().min(1),
});

const targetStageRecoveryBudgetMinimalSchema = z.object({
	blockingFailure: z
		.object({
			originalErrorReference: z.string().min(1),
		})
		.nullable(),
	attempts: z.array(
		z.object({
			executionDirectory: z.string().min(1),
		}),
	),
});

const frozenRequestMetadataMinimalSchema = z.object({
	request: z.object({
		executionId: z.string().min(1),
		sourceCheckoutPath: z.string().min(1).optional(),
		sourceValidationProfile: z.enum(["full_before_publication", "fast_then_background"]).optional(),
		versionedRelease: z.unknown().optional(),
		runtimeIdentity: z
			.object({
				runtimeHomeDirectoryPath: z.string().min(1),
				runtimeHost: z.string().min(1),
				runtimePort: z.number().int().positive(),
			})
			.optional(),
		previousDeploymentExecution: z
			.object({
				executionDirectory: z.string().min(1),
			})
			.optional(),
	}),
});

const executionManifestMinimalSchema = z.object({
	executionId: z.string().min(1).optional(),
	sourceCheckoutPath: z.string().min(1).optional(),
	createdAtEpochMs: z.number().finite().optional(),
	finishedAtEpochMs: z.number().finite().nullable().optional(),
	finishedOutcome: z.string().nullable().optional(),
	runtimeIdentity: z
		.object({
			runtimeHomeDirectoryPath: z.string().min(1),
			runtimeHost: z.string().min(1),
			runtimePort: z.number().int().positive(),
		})
		.optional(),
});

const executionRecordMinimalSchema = z.object({
	manifest: executionManifestMinimalSchema,
	createdAtEpochMs: z.number().finite().optional(),
	finishedAtEpochMs: z.number().finite().nullable().optional(),
	finishedOutcome: z.string().nullable().optional(),
});

export type PostSuccessCandidateNodeModulesCleanupTrigger =
	| "background_validation_terminal"
	| "post_process_exit_full_before_publication"
	| "manual_cli";

export interface PostSuccessCandidateNodeModulesCleanupResult {
	ok: boolean;
	executionDirectory: string;
	executionId: string;
	trigger: PostSuccessCandidateNodeModulesCleanupTrigger;
	status:
		| "cleaned"
		| "already_clean"
		| "disabled"
		| "skipped_not_succeeded"
		| "skipped_validation_not_passed"
		| "skipped_process_exit_unconfirmed"
		| "skipped_unsafe";
	reason: string | null;
	removedPaths: string[];
	skippedPaths: Array<{ path: string; reason: string }>;
	reclaimedBytes: number;
	receiptPath: string | null;
}

async function readLstatIfPresent(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function readJsonFileStrictIfPresent(
	path: string,
): Promise<
	{ status: "missing" } | { status: "ok"; value: unknown; mtimeMs: number } | { status: "corrupt"; reason: string }
> {
	const metadata = await readLstatIfPresent(path).catch((error: unknown) => ({ error }));
	if (!metadata) return { status: "missing" };
	if ("error" in metadata) return { status: "corrupt", reason: String(metadata.error) };
	if (!metadata.isFile() || metadata.isSymbolicLink()) {
		return { status: "corrupt", reason: "目标不是普通文件或为符号链接" };
	}
	try {
		const raw = await readFile(path, "utf8");
		return { status: "ok", value: JSON.parse(raw), mtimeMs: metadata.mtimeMs };
	} catch (error) {
		return { status: "corrupt", reason: String(error) };
	}
}

async function measureDirectoryBytesBestEffort(rootPath: string): Promise<number> {
	let totalBytes = 0;
	const stack = [rootPath];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) continue;
		const stats = await readLstatIfPresent(current).catch(() => null);
		if (!stats) continue;
		if (stats.isSymbolicLink()) continue;
		if (stats.isFile()) {
			totalBytes += stats.size;
			continue;
		}
		if (!stats.isDirectory()) continue;
		const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const childPath = join(current, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				stack.push(childPath);
			} else if (entry.isFile()) {
				const childStats = await readLstatIfPresent(childPath).catch(() => null);
				if (childStats && !childStats.isSymbolicLink() && childStats.isFile()) {
					totalBytes += childStats.size;
				}
			}
		}
	}
	return totalBytes;
}

function requestUsesBackgroundValidation(request: {
	sourceValidationProfile?: "full_before_publication" | "fast_then_background";
	versionedRelease?: unknown;
}): boolean {
	return request.sourceValidationProfile === undefined
		? request.versionedRelease !== undefined
		: request.sourceValidationProfile === "fast_then_background";
}

/**
 * 仅在部署已成功登记且完整验证明确通过后，安全清理 candidate-source-checkout 下可重建的 node_modules。
 * 严格拒绝对任何符号链接、越界路径、未通过后台验证或人工关闭自动清理的执行进行删除。
 */
export async function cleanupLocalRedeploymentPostSuccessCandidateNodeModules(
	directory: string,
	options: {
		trigger?: PostSuccessCandidateNodeModulesCleanupTrigger;
		requireConfirmedProcessExit?: boolean;
	} = {},
): Promise<PostSuccessCandidateNodeModulesCleanupResult> {
	const trigger = options.trigger ?? "manual_cli";
	const canonicalDirectory = await realpath(directory);
	const frozen = await readFrozenLocalRedeploymentRequest(canonicalDirectory);
	const executionId = frozen.request.executionId;
	const baseResult = (
		status: PostSuccessCandidateNodeModulesCleanupResult["status"],
		reason: string | null,
		ok = true,
	): PostSuccessCandidateNodeModulesCleanupResult => ({
		ok,
		executionDirectory: canonicalDirectory,
		executionId,
		trigger,
		status,
		reason,
		removedPaths: [],
		skippedPaths: [],
		reclaimedBytes: 0,
		receiptPath: null,
	});

	return lockedFileSystem.withLock({ path: join(canonicalDirectory, "candidate-node-modules-cleanup") }, async () => {
		const cleanupSetting = await readJsonFileStrictIfPresent(
			join(canonicalDirectory, "failed-attempt-artifact-cleanup.json"),
		);
		if (cleanupSetting.status === "corrupt") {
			return baseResult("skipped_unsafe", `自动清理配置损坏，拒绝删除：${cleanupSetting.reason}`, false);
		}
		if (cleanupSetting.status === "ok") {
			const parsedSetting = failedAttemptCleanupSettingSchema.safeParse(cleanupSetting.value);
			if (!parsedSetting.success) {
				return baseResult("skipped_unsafe", "自动清理配置字段无效，拒绝删除", false);
			}
			if (!parsedSetting.data.automaticCleanupEnabled) {
				return baseResult("disabled", "自动清理已被人工关闭以保留现场");
			}
		}

		const deploymentRecord = await readJsonFileStrictIfPresent(
			join(canonicalDirectory, "deployment-record-receipt.json"),
		);
		if (deploymentRecord.status !== "ok") {
			return baseResult("skipped_not_succeeded", "缺少有效的部署登记成功回执");
		}
		const parsedDeploymentRecord = deploymentRecordReceiptSchema.safeParse(deploymentRecord.value);
		if (
			!parsedDeploymentRecord.success ||
			parsedDeploymentRecord.data.deploymentId !== frozen.request.executionId ||
			parsedDeploymentRecord.data.deployedSourceCommit !== frozen.request.candidateSourceCommit
		) {
			return baseResult("skipped_not_succeeded", "部署登记回执与冻结执行身份不匹配");
		}

		const businessResult = await readJsonFileStrictIfPresent(
			join(canonicalDirectory, "owned-command-business-result.json"),
		);
		if (businessResult.status !== "ok") {
			return baseResult("skipped_not_succeeded", "缺少部署终态业务结果文件");
		}
		const parsedBusinessResult = ownedCommandBusinessResultSchema.safeParse(businessResult.value);
		if (!parsedBusinessResult.success || parsedBusinessResult.data.analysis?.deploymentOutcome !== "succeeded") {
			return baseResult("skipped_not_succeeded", "部署尚未达到 succeeded 终态");
		}

		const backgroundIntentStat = await readLstatIfPresent(
			join(canonicalDirectory, "background-validation-intent.json"),
		);
		if (backgroundIntentStat && (!backgroundIntentStat.isFile() || backgroundIntentStat.isSymbolicLink())) {
			return baseResult("skipped_unsafe", "后台验证意图文件类型异常，拒绝删除", false);
		}
		const requiresBackgroundValidationPass =
			backgroundIntentStat !== null || requestUsesBackgroundValidation(frozen.request);
		if (requiresBackgroundValidationPass) {
			const backgroundResult = await readJsonFileStrictIfPresent(
				join(canonicalDirectory, "background-validation-result.json"),
			);
			if (backgroundResult.status === "corrupt") {
				return baseResult("skipped_unsafe", `后台验证结果损坏，拒绝删除：${backgroundResult.reason}`, false);
			}
			if (backgroundResult.status !== "ok") {
				return baseResult("skipped_validation_not_passed", "后台完整验证尚未写入通过结果");
			}
			const parsedBackgroundResult = backgroundValidationTerminalFileSchema.safeParse(backgroundResult.value);
			if (
				!parsedBackgroundResult.success ||
				parsedBackgroundResult.data.deploymentExecutionId !== frozen.request.executionId ||
				parsedBackgroundResult.data.candidateSourceCommit !== frozen.request.candidateSourceCommit
			) {
				return baseResult("skipped_unsafe", "后台验证结果与冻结执行身份不匹配", false);
			}
			if (parsedBackgroundResult.data.status !== "passed") {
				return baseResult(
					"skipped_validation_not_passed",
					`后台完整验证状态为 ${parsedBackgroundResult.data.status}（仅 passed 允许清理候选依赖）`,
				);
			}
		} else if (options.requireConfirmedProcessExit) {
			const exited = await hasConfirmedLocalRedeploymentProcessExit(canonicalDirectory, frozen);
			if (!exited) {
				return baseResult("skipped_process_exit_unconfirmed", "尚未确认部署进程及子进程退出");
			}
		}

		const candidateCheckoutPath = join(canonicalDirectory, "candidate-source-checkout");
		const candidateCheckoutStat = await readLstatIfPresent(candidateCheckoutPath);
		if (!candidateCheckoutStat) {
			return baseResult("already_clean", null);
		}
		if (!candidateCheckoutStat.isDirectory() || candidateCheckoutStat.isSymbolicLink()) {
			return baseResult("skipped_unsafe", "candidate-source-checkout 不是真实目录或为符号链接", false);
		}
		if ((await realpath(candidateCheckoutPath)) !== candidateCheckoutPath) {
			return baseResult("skipped_unsafe", "candidate-source-checkout 规范路径与执行目录归属不一致", false);
		}

		const removedPaths: string[] = [];
		const skippedPaths: Array<{ path: string; reason: string }> = [];
		let reclaimedBytes = 0;

		for (const segments of CANDIDATE_NODE_MODULES_RELATIVE_SEGMENTS) {
			let currentPath = candidateCheckoutPath;
			let missing = false;
			let unsafeReason: string | null = null;
			for (const segment of segments) {
				currentPath = join(currentPath, segment);
				const stat = await readLstatIfPresent(currentPath);
				if (!stat) {
					missing = true;
					break;
				}
				if (stat.isSymbolicLink() || !stat.isDirectory()) {
					unsafeReason = "路径或中间目录为符号链接或非目录，禁止删除";
					break;
				}
			}
			if (missing) continue;
			if (unsafeReason) {
				skippedPaths.push({ path: currentPath, reason: unsafeReason });
				continue;
			}
			const canonicalTarget = await realpath(currentPath);
			if (canonicalTarget !== currentPath || !isPathEqualOrInside(canonicalTarget, candidateCheckoutPath)) {
				skippedPaths.push({ path: currentPath, reason: "规范路径不在 candidate-source-checkout 内" });
				continue;
			}
			const bytes = await measureDirectoryBytesBestEffort(currentPath);
			await rm(currentPath, { recursive: true, force: false });
			removedPaths.push(currentPath);
			reclaimedBytes += bytes;
		}

		if (removedPaths.length === 0) {
			const existingReceiptPath = join(canonicalDirectory, POST_SUCCESS_CLEANUP_RECEIPT_FILENAME);
			return {
				ok: skippedPaths.length === 0,
				executionDirectory: canonicalDirectory,
				executionId,
				trigger,
				status: skippedPaths.length > 0 ? "skipped_unsafe" : "already_clean",
				reason: skippedPaths.length > 0 ? "存在不安全的候选依赖路径被跳过" : null,
				removedPaths,
				skippedPaths,
				reclaimedBytes: 0,
				receiptPath: existsSync(existingReceiptPath) ? existingReceiptPath : null,
			};
		}

		const receiptPath = join(canonicalDirectory, POST_SUCCESS_CLEANUP_RECEIPT_FILENAME);
		await writeLocalRedeploymentJson(receiptPath, {
			schemaVersion: 1,
			executionId,
			requestSha256: frozen.requestSha256,
			trigger,
			removedPaths,
			skippedPaths,
			reclaimedBytes,
			cleanedAtEpochMs: Date.now(),
		});
		return {
			ok: skippedPaths.length === 0,
			executionDirectory: canonicalDirectory,
			executionId,
			trigger,
			status: "cleaned",
			reason: null,
			removedPaths,
			skippedPaths,
			reclaimedBytes,
			receiptPath,
		};
	});
}

export interface PruneLocalDeploymentExecutionsInput {
	executionsRoot: string;
	keepRecentSucceeded?: number;
	keepRecentFailed?: number;
	minAgeHours?: number;
	apply?: boolean;
	nowEpochMs?: number;
}

export interface PruneExecutionEntrySummary {
	executionDirectory: string;
	executionId: string;
	targetKey: string;
	outcome: "succeeded" | "failed" | "in_flight";
	activityTimestampEpochMs: number;
	deploymentTimestampEpochMs: number;
	protectionReasons: string[];
	sizeBytes?: number;
}

export interface PruneLocalDeploymentExecutionsResult {
	ok: boolean;
	applied: boolean;
	executionsRoot: string;
	policy: {
		keepRecentSucceeded: number;
		keepRecentFailed: number;
		minAgeHours: number;
	};
	blockedReasons: string[];
	protectedExecutions: PruneExecutionEntrySummary[];
	prunableExecutions: PruneExecutionEntrySummary[];
	deletedExecutions: PruneExecutionEntrySummary[];
	skippedEntries: Array<{ path: string; reason: string }>;
	reclaimableBytes: number;
	reclaimedBytes: number;
	prunedGitWorktreeRepos: string[];
	warnings: string[];
}

interface ScannedExecutionRecord {
	executionDirectory: string;
	executionId: string;
	targetKey: string;
	runtimeHomeDirectoryPath: string | null;
	outcome: "succeeded" | "failed" | "in_flight";
	activePreCompletionDeployment: boolean;
	deploymentTimestampEpochMs: number;
	activityTimestampEpochMs: number;
	automaticCleanupDisabled: boolean;
	metadataCorruptReason: string | null;
	backupReferenceCorruptReason: string | null;
	repairContinuationCorruptReason: string | null;
	backupOwnerReferences: string[];
	previousDeploymentExecutionDirectory: string | null;
	repairContinuationDirectories: string[];
}

interface VerifiedCandidateWorktreeAdminReference {
	adminDirectoryPath: string;
	expectedCandidateGitFilePath: string;
	repositoryRootPath: string;
}

function addProtectionReason(reasonsByDir: Map<string, Set<string>>, directory: string, reason: string): boolean {
	let reasons = reasonsByDir.get(directory);
	const isNewDirectory = !reasons;
	if (!reasons) {
		reasons = new Set<string>();
		reasonsByDir.set(directory, reasons);
	}
	reasons.add(reason);
	return isNewDirectory;
}

async function resolveBackupDestinationOwnerDirectory(
	destination: string,
	currentDir: string,
	canonicalRoot: string,
): Promise<string | null> {
	const canonicalDest = await resolveCanonicalPathHandlingMissingTail(destination);
	if (isPathEqualOrInside(canonicalDest, currentDir)) return null;
	if (isPathEqualOrInside(canonicalDest, canonicalRoot)) {
		const rel = relative(canonicalRoot, canonicalDest);
		const topSegment = rel.split(sep)[0];
		if (topSegment && topSegment !== "." && topSegment !== "..") {
			return join(canonicalRoot, topSegment);
		}
	}
	let cursor = canonicalDest;
	while (true) {
		const name = basename(cursor);
		const parent = dirname(cursor);
		if (parent === cursor) return null;
		if (name === "preserved-runtime-state" || name === "runtime-state-backup-capture-attempts") {
			return parent;
		}
		cursor = parent;
	}
}

async function extractBackupOwnerReferencesFromExecution(
	executionDir: string,
	canonicalRoot: string,
): Promise<{ ok: true; owners: string[]; mtimeMs: number | null } | { ok: false; reason: string }> {
	const owners = new Set<string>();
	let maxMtimeMs: number | null = null;

	const receiptPath = join(executionDir, "runtime-state-backup-receipt.json");
	const receiptFile = await readJsonFileStrictIfPresent(receiptPath);
	if (receiptFile.status === "corrupt") {
		return { ok: false, reason: `runtime-state-backup-receipt.json 损坏：${receiptFile.reason}` };
	}
	if (receiptFile.status === "ok") {
		maxMtimeMs = receiptFile.mtimeMs;
		const parsed = backupReceiptReferenceSchema.safeParse(receiptFile.value);
		if (!parsed.success) {
			return { ok: false, reason: "runtime-state-backup-receipt.json 缺少必需字段或结构无效" };
		}
		for (const owner of parsed.data.referencedBackupOwnerDirectories ?? []) {
			const canonicalOwner = await resolveCanonicalPathHandlingMissingTail(owner);
			if (canonicalOwner !== executionDir) owners.add(canonicalOwner);
		}
		for (const entry of parsed.data.currentEntryBackups) {
			if (entry.reusedFromExecutionDirectory) {
				const canonicalOwner = await resolveCanonicalPathHandlingMissingTail(entry.reusedFromExecutionDirectory);
				if (canonicalOwner !== executionDir) owners.add(canonicalOwner);
			}
			const inferredOwner = await resolveBackupDestinationOwnerDirectory(
				entry.destination,
				executionDir,
				canonicalRoot,
			);
			if (inferredOwner && inferredOwner !== executionDir) owners.add(inferredOwner);
		}
	}

	const checkpointsDir = join(executionDir, "runtime-backup-checkpoints");
	const checkpointsStat = await readLstatIfPresent(checkpointsDir).catch((error: unknown) => ({ error }));
	if (checkpointsStat) {
		if ("error" in checkpointsStat) {
			return { ok: false, reason: `无法读取 runtime-backup-checkpoints：${String(checkpointsStat.error)}` };
		}
		if (!checkpointsStat.isDirectory() || checkpointsStat.isSymbolicLink()) {
			return { ok: false, reason: "runtime-backup-checkpoints 不是普通目录或为符号链接" };
		}
		const entries = (await readdir(checkpointsDir, { withFileTypes: true })).sort((left, right) =>
			compareDeterministicCodeUnits(left.name, right.name),
		);
		for (const entry of entries) {
			if (!entry.name.endsWith(".json")) continue;
			const checkpointPath = join(checkpointsDir, entry.name);
			const cpFile = await readJsonFileStrictIfPresent(checkpointPath);
			if (cpFile.status === "corrupt") {
				return { ok: false, reason: `备份检查点损坏（${checkpointPath}）：${cpFile.reason}` };
			}
			if (cpFile.status !== "ok") continue;
			maxMtimeMs = maxMtimeMs === null ? cpFile.mtimeMs : Math.max(maxMtimeMs, cpFile.mtimeMs);
			const parsedCp = backupCheckpointReferenceSchema.safeParse(cpFile.value);
			if (!parsedCp.success) {
				return { ok: false, reason: `备份检查点缺少 destination 字段（${checkpointPath}）` };
			}
			if (parsedCp.data.reusedFromExecutionDirectory) {
				const canonicalOwner = await resolveCanonicalPathHandlingMissingTail(
					parsedCp.data.reusedFromExecutionDirectory,
				);
				if (canonicalOwner !== executionDir) owners.add(canonicalOwner);
			}
			const inferredOwner = await resolveBackupDestinationOwnerDirectory(
				parsedCp.data.destination,
				executionDir,
				canonicalRoot,
			);
			if (inferredOwner && inferredOwner !== executionDir) owners.add(inferredOwner);
		}
	}

	return { ok: true, owners: [...owners].sort(compareDeterministicCodeUnits), mtimeMs: maxMtimeMs };
}

async function resolveExecutionDirectoryFromReferencePath(
	referencePath: string,
	canonicalRoot: string,
): Promise<string | null> {
	const canonicalRef = await resolveCanonicalPathHandlingMissingTail(referencePath);
	if (!isPathEqualOrInside(canonicalRef, canonicalRoot) || canonicalRef === canonicalRoot) return null;
	const rel = relative(canonicalRoot, canonicalRef);
	const topSegment = rel.split(sep)[0];
	if (!topSegment || topSegment === "." || topSegment === "..") return null;
	return join(canonicalRoot, topSegment);
}

async function captureVerifiedCandidateWorktreeAdminDirectory(
	executionDirectory: string,
): Promise<VerifiedCandidateWorktreeAdminReference | null> {
	const candidateCheckoutPath = join(executionDirectory, "candidate-source-checkout");
	const candidateGitFilePath = join(candidateCheckoutPath, ".git");
	const gitFileStat = await readLstatIfPresent(candidateGitFilePath).catch(() => null);
	if (!gitFileStat || !gitFileStat.isFile() || gitFileStat.isSymbolicLink()) return null;
	const rawGitFile = await readFile(candidateGitFilePath, "utf8").catch(() => null);
	if (!rawGitFile) return null;
	const match = rawGitFile.trim().match(/^gitdir:\s*(.+)$/u);
	if (!match?.[1]) return null;
	const rawAdminPath = match[1].trim();
	const resolvedAdminPath = isAbsolute(rawAdminPath) ? rawAdminPath : resolve(candidateCheckoutPath, rawAdminPath);
	const canonicalAdminPath = await realpath(resolvedAdminPath).catch(() => null);
	if (!canonicalAdminPath) return null;
	const worktreesParent = dirname(canonicalAdminPath);
	if (basename(worktreesParent) !== "worktrees") return null;
	const commonGitDir = dirname(worktreesParent);
	const adminStat = await readLstatIfPresent(canonicalAdminPath).catch(() => null);
	if (!adminStat || !adminStat.isDirectory() || adminStat.isSymbolicLink()) return null;
	if (await readLstatIfPresent(join(canonicalAdminPath, "locked")).catch(() => null)) return null;
	const backPointerRaw = await readFile(join(canonicalAdminPath, "gitdir"), "utf8").catch(() => null);
	if (!backPointerRaw) return null;
	const backPointerCanonical = await resolveCanonicalPathHandlingMissingTail(backPointerRaw.trim());
	const expectedCandidateGitFilePath = await resolveCanonicalPathHandlingMissingTail(candidateGitFilePath);
	if (backPointerCanonical !== expectedCandidateGitFilePath) return null;
	const repositoryRootPath = basename(commonGitDir) === ".git" ? dirname(commonGitDir) : commonGitDir;
	return {
		adminDirectoryPath: canonicalAdminPath,
		expectedCandidateGitFilePath,
		repositoryRootPath,
	};
}

async function removeVerifiedCandidateWorktreeAdminDirectory(
	reference: VerifiedCandidateWorktreeAdminReference,
): Promise<boolean> {
	const adminStat = await readLstatIfPresent(reference.adminDirectoryPath).catch(() => null);
	if (!adminStat || !adminStat.isDirectory() || adminStat.isSymbolicLink()) return false;
	if (await readLstatIfPresent(join(reference.adminDirectoryPath, "locked")).catch(() => null)) return false;
	const backPointerRaw = await readFile(join(reference.adminDirectoryPath, "gitdir"), "utf8").catch(() => null);
	if (!backPointerRaw) return false;
	const backPointerCanonical = await resolveCanonicalPathHandlingMissingTail(backPointerRaw.trim());
	if (backPointerCanonical !== reference.expectedCandidateGitFilePath) return false;
	if (existsSync(reference.expectedCandidateGitFilePath)) return false;
	await rm(reference.adminDirectoryPath, { recursive: true, force: false });
	return true;
}

async function scanExecutionDirectory(
	dirPath: string,
	entryName: string,
	dirMtimeMs: number,
	canonicalRoot: string,
): Promise<ScannedExecutionRecord | null> {
	let recognized = false;
	for (const marker of EXECUTION_RECOGNITION_MARKERS) {
		const stat = await readLstatIfPresent(join(dirPath, marker)).catch(() => null);
		if (stat) {
			recognized = true;
			break;
		}
	}
	if (!recognized) return null;

	let deploymentTimestampEpochMs: number | null = null;
	let activityTimestampEpochMs = 0;
	let executionId = entryName;
	let runtimeHomeDirectoryPath: string | null = null;
	let runtimeHost: string | null = null;
	let runtimePort: number | null = null;
	let previousDeploymentExecutionDirectory: string | null = null;
	let usesBackgroundValidationFromRequest = false;
	let metadataCorruptReason: string | null = null;

	const frozenFile = await readJsonFileStrictIfPresent(join(dirPath, "frozen-redeployment-request.json"));
	if (frozenFile.status === "corrupt") {
		metadataCorruptReason = `无法解析 frozen-redeployment-request.json：${frozenFile.reason}`;
	} else if (frozenFile.status === "ok") {
		activityTimestampEpochMs = Math.max(activityTimestampEpochMs, frozenFile.mtimeMs);
		deploymentTimestampEpochMs ??= frozenFile.mtimeMs;
		const parsedFrozen = frozenRequestMetadataMinimalSchema.safeParse(frozenFile.value);
		if (!parsedFrozen.success) {
			metadataCorruptReason = "frozen-redeployment-request.json 缺少基本执行身份字段";
		} else {
			executionId = parsedFrozen.data.request.executionId;
			usesBackgroundValidationFromRequest = requestUsesBackgroundValidation(parsedFrozen.data.request);
			if (parsedFrozen.data.request.runtimeIdentity) {
				runtimeHomeDirectoryPath = await resolveCanonicalPathHandlingMissingTail(
					parsedFrozen.data.request.runtimeIdentity.runtimeHomeDirectoryPath,
				);
				runtimeHost = parsedFrozen.data.request.runtimeIdentity.runtimeHost;
				runtimePort = parsedFrozen.data.request.runtimeIdentity.runtimePort;
			}
			if (parsedFrozen.data.request.previousDeploymentExecution?.executionDirectory) {
				previousDeploymentExecutionDirectory = await resolveCanonicalPathHandlingMissingTail(
					parsedFrozen.data.request.previousDeploymentExecution.executionDirectory,
				);
			}
		}
	}

	let manifestFinishedOutcome: string | null = null;
	const manifestFile = await readJsonFileStrictIfPresent(join(dirPath, "local-deployment-execution.json"));
	if (manifestFile.status === "corrupt") {
		metadataCorruptReason ??= `无法解析 local-deployment-execution.json：${manifestFile.reason}`;
	} else if (manifestFile.status === "ok") {
		activityTimestampEpochMs = Math.max(activityTimestampEpochMs, manifestFile.mtimeMs);
		const isWrappedRecord =
			manifestFile.value !== null && typeof manifestFile.value === "object" && "manifest" in manifestFile.value;
		const parsedWrapped = isWrappedRecord ? executionRecordMinimalSchema.safeParse(manifestFile.value) : null;
		const parsedFlat = isWrappedRecord ? null : executionManifestMinimalSchema.safeParse(manifestFile.value);
		if ((parsedWrapped && !parsedWrapped.success) || (parsedFlat && !parsedFlat.success)) {
			metadataCorruptReason ??= "local-deployment-execution.json 结构无效";
		} else {
			const manifestData = parsedWrapped?.success ? parsedWrapped.data.manifest : parsedFlat?.data;
			const outerCreatedAt = parsedWrapped?.success ? parsedWrapped.data.createdAtEpochMs : undefined;
			const outerFinishedAt = parsedWrapped?.success ? parsedWrapped.data.finishedAtEpochMs : undefined;
			const outerFinishedOutcome = parsedWrapped?.success ? parsedWrapped.data.finishedOutcome : undefined;
			if (manifestData) {
				if (frozenFile.status !== "ok" && manifestData.executionId) {
					executionId = manifestData.executionId;
				}
				const resolvedFinishedAt =
					typeof outerFinishedAt === "number"
						? outerFinishedAt
						: typeof manifestData.finishedAtEpochMs === "number"
							? manifestData.finishedAtEpochMs
							: null;
				const resolvedCreatedAt =
					typeof outerCreatedAt === "number"
						? outerCreatedAt
						: typeof manifestData.createdAtEpochMs === "number"
							? manifestData.createdAtEpochMs
							: null;
				if (resolvedFinishedAt !== null) {
					deploymentTimestampEpochMs = resolvedFinishedAt;
				} else if (resolvedCreatedAt !== null) {
					deploymentTimestampEpochMs = resolvedCreatedAt;
				} else if (deploymentTimestampEpochMs === null) {
					deploymentTimestampEpochMs = manifestFile.mtimeMs;
				}
				manifestFinishedOutcome = outerFinishedOutcome ?? manifestData.finishedOutcome ?? null;
				if (!runtimeHomeDirectoryPath && manifestData.runtimeIdentity) {
					runtimeHomeDirectoryPath = await resolveCanonicalPathHandlingMissingTail(
						manifestData.runtimeIdentity.runtimeHomeDirectoryPath,
					);
					runtimeHost = manifestData.runtimeIdentity.runtimeHost;
					runtimePort = manifestData.runtimeIdentity.runtimePort;
				}
			}
		}
	}

	const deploymentRecordFile = await readJsonFileStrictIfPresent(join(dirPath, "deployment-record-receipt.json"));
	if (deploymentRecordFile.status === "ok") {
		activityTimestampEpochMs = Math.max(activityTimestampEpochMs, deploymentRecordFile.mtimeMs);
		const parsedRecord = deploymentRecordReceiptSchema.safeParse(deploymentRecordFile.value);
		if (parsedRecord.success && parsedRecord.data.deployedAtIso) {
			const parsedIso = Date.parse(parsedRecord.data.deployedAtIso);
			if (Number.isFinite(parsedIso)) {
				deploymentTimestampEpochMs = parsedIso;
			}
		}
	}

	const repairContinuationDirectories: string[] = [];
	let repairContinuationCorruptReason: string | null = null;
	const repairFile = await readJsonFileStrictIfPresent(join(dirPath, "deployment-repair-continuation.json"));
	if (repairFile.status === "corrupt") {
		repairContinuationCorruptReason = `无法解析 deployment-repair-continuation.json：${repairFile.reason}`;
		metadataCorruptReason ??= repairContinuationCorruptReason;
	} else if (repairFile.status === "ok") {
		activityTimestampEpochMs = Math.max(activityTimestampEpochMs, repairFile.mtimeMs);
		const parsedRepair = repairContinuationMinimalSchema.safeParse(repairFile.value);
		if (!parsedRepair.success) {
			repairContinuationCorruptReason =
				"deployment-repair-continuation.json 缺少 rootExecutionDirectory 或 failedExecutionDirectory";
			metadataCorruptReason ??= repairContinuationCorruptReason;
		} else {
			repairContinuationDirectories.push(
				await resolveCanonicalPathHandlingMissingTail(parsedRepair.data.rootExecutionDirectory),
				await resolveCanonicalPathHandlingMissingTail(parsedRepair.data.failedExecutionDirectory),
			);
		}
	}

	let automaticCleanupDisabled = false;
	const cleanupSetting = await readJsonFileStrictIfPresent(join(dirPath, "failed-attempt-artifact-cleanup.json"));
	if (cleanupSetting.status === "corrupt") {
		automaticCleanupDisabled = true;
		metadataCorruptReason ??= `无法解析 failed-attempt-artifact-cleanup.json：${cleanupSetting.reason}`;
	} else if (cleanupSetting.status === "ok") {
		const parsedSetting = failedAttemptCleanupSettingSchema.safeParse(cleanupSetting.value);
		if (!parsedSetting.success || !parsedSetting.data.automaticCleanupEnabled) {
			automaticCleanupDisabled = true;
		}
	}

	const backupRefs = await extractBackupOwnerReferencesFromExecution(dirPath, canonicalRoot);
	let backupReferenceCorruptReason: string | null = null;
	let backupOwnerReferences: string[] = [];
	if (!backupRefs.ok) {
		backupReferenceCorruptReason = backupRefs.reason;
		metadataCorruptReason ??= backupRefs.reason;
	} else {
		backupOwnerReferences = backupRefs.owners;
		if (backupRefs.mtimeMs !== null) {
			activityTimestampEpochMs = Math.max(activityTimestampEpochMs, backupRefs.mtimeMs);
		}
	}

	let outcome: ScannedExecutionRecord["outcome"] = "in_flight";
	let businessResultDeploymentSucceeded = false;
	const businessResultFile = await readJsonFileStrictIfPresent(join(dirPath, "owned-command-business-result.json"));
	if (businessResultFile.status === "corrupt") {
		metadataCorruptReason ??= `无法解析 owned-command-business-result.json：${businessResultFile.reason}`;
	} else if (businessResultFile.status === "ok") {
		activityTimestampEpochMs = Math.max(activityTimestampEpochMs, businessResultFile.mtimeMs);
		deploymentTimestampEpochMs ??= businessResultFile.mtimeMs;
		const parsedBusiness = ownedCommandBusinessResultSchema.safeParse(businessResultFile.value);
		if (parsedBusiness.success) {
			if (frozenFile.status !== "ok" && manifestFile.status !== "ok" && parsedBusiness.data.deploymentExecutionId) {
				executionId = parsedBusiness.data.deploymentExecutionId;
			}
			const deploymentOutcome = parsedBusiness.data.analysis?.deploymentOutcome;
			const disposition = parsedBusiness.data.disposition;
			if (deploymentOutcome === "succeeded") {
				businessResultDeploymentSucceeded = true;
				const bgIntentStat = await readLstatIfPresent(join(dirPath, "background-validation-intent.json")).catch(
					() => null,
				);
				if (bgIntentStat || usesBackgroundValidationFromRequest) {
					const bgResult = await readJsonFileStrictIfPresent(join(dirPath, "background-validation-result.json"));
					if (bgResult.status === "corrupt") {
						metadataCorruptReason ??= `background-validation-result.json 损坏：${bgResult.reason}`;
						outcome = "in_flight";
					} else if (bgResult.status === "ok") {
						activityTimestampEpochMs = Math.max(activityTimestampEpochMs, bgResult.mtimeMs);
						const parsedBg = backgroundValidationTerminalFileSchema.safeParse(bgResult.value);
						if (!parsedBg.success || parsedBg.data.deploymentExecutionId !== executionId) {
							metadataCorruptReason ??= "background-validation-result.json 结构或归属无效";
							outcome = "in_flight";
						} else if (TERMINAL_BACKGROUND_VALIDATION_STATUSES.has(parsedBg.data.status)) {
							outcome = "succeeded";
						}
					} else {
						const bgStatus = await readJsonFileStrictIfPresent(
							join(dirPath, "background-validation-status.json"),
						);
						if (bgStatus.status === "corrupt") {
							metadataCorruptReason ??= `background-validation-status.json 损坏：${bgStatus.reason}`;
							outcome = "in_flight";
						} else if (bgStatus.status === "ok") {
							activityTimestampEpochMs = Math.max(activityTimestampEpochMs, bgStatus.mtimeMs);
							const parsedStatus = backgroundValidationTerminalFileSchema.safeParse(bgStatus.value);
							if (!parsedStatus.success || parsedStatus.data.deploymentExecutionId !== executionId) {
								metadataCorruptReason ??= "background-validation-status.json 结构或归属无效";
								outcome = "in_flight";
							} else if (TERMINAL_BACKGROUND_VALIDATION_STATUSES.has(parsedStatus.data.status)) {
								outcome = "succeeded";
							}
						}
					}
				} else {
					outcome = "succeeded";
				}
			} else if (
				disposition === "agent_review_ready" ||
				disposition === "agent_judgment_required" ||
				disposition === "cancelled"
			) {
				outcome = "failed";
			}
		}
	}

	if (
		manifestFinishedOutcome === "rolled_back" ||
		manifestFinishedOutcome === "failed" ||
		manifestFinishedOutcome === "abandoned"
	) {
		outcome = "failed";
	} else if (outcome === "in_flight" && manifestFinishedOutcome === "succeeded") {
		outcome = "succeeded";
	}

	const stableDeploymentTs = deploymentTimestampEpochMs ?? dirMtimeMs;
	const stableActivityTs = Math.max(activityTimestampEpochMs, stableDeploymentTs);

	const targetKey =
		runtimeHomeDirectoryPath && runtimeHost && runtimePort !== null
			? `${runtimeHomeDirectoryPath}|${runtimeHost}|${runtimePort}`
			: "unknown-target";

	return {
		executionDirectory: dirPath,
		executionId,
		targetKey,
		runtimeHomeDirectoryPath,
		outcome,
		activePreCompletionDeployment: outcome === "in_flight" && !businessResultDeploymentSucceeded,
		deploymentTimestampEpochMs: stableDeploymentTs,
		activityTimestampEpochMs: stableActivityTs,
		automaticCleanupDisabled,
		metadataCorruptReason,
		backupReferenceCorruptReason: backupReferenceCorruptReason,
		repairContinuationCorruptReason,
		backupOwnerReferences,
		previousDeploymentExecutionDirectory,
		repairContinuationDirectories,
	};
}

interface AnalyzedPrunePlan {
	blockedReasons: string[];
	skippedEntries: Array<{ path: string; reason: string }>;
	scannedByDir: Map<string, ScannedExecutionRecord>;
	protectedExecutions: PruneExecutionEntrySummary[];
	prunableExecutions: PruneExecutionEntrySummary[];
}

async function analyzePrunePlan(input: {
	canonicalRoot: string;
	keepRecentSucceeded: number;
	keepRecentFailed: number;
	minAgeHours: number;
	nowEpochMs: number;
}): Promise<AnalyzedPrunePlan> {
	const { canonicalRoot, keepRecentSucceeded, keepRecentFailed, minAgeHours, nowEpochMs } = input;
	const blockedReasons: string[] = [];
	const skippedEntries: Array<{ path: string; reason: string }> = [];
	const protectionReasonsByDir = new Map<string, Set<string>>();
	const knownRuntimeHomes = new Set<string>();

	const baselinesDir = join(canonicalRoot, TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME);
	const baselinesStat = await readLstatIfPresent(baselinesDir);
	if (baselinesStat) {
		if (!baselinesStat.isDirectory() || baselinesStat.isSymbolicLink()) {
			blockedReasons.push(`目标备份基线索引目录类型异常或为符号链接：${baselinesDir}`);
		} else {
			const baselineEntries = (await readdir(baselinesDir, { withFileTypes: true })).sort((left, right) =>
				compareDeterministicCodeUnits(left.name, right.name),
			);
			for (const entry of baselineEntries) {
				if (!entry.name.endsWith(".json")) continue;
				const baselinePath = join(baselinesDir, entry.name);
				const file = await readJsonFileStrictIfPresent(baselinePath);
				if (file.status !== "ok") {
					blockedReasons.push(
						`目标备份基线索引文件不可读或损坏（${baselinePath}）：${file.status === "corrupt" ? file.reason : "missing"}`,
					);
					continue;
				}
				const parsed = targetVerifiedBackupBaselineSchema.safeParse(file.value);
				if (!parsed.success) {
					blockedReasons.push(`目标备份基线索引文件结构无效：${baselinePath}`);
					continue;
				}
				const baseline = parsed.data;
				knownRuntimeHomes.add(await resolveCanonicalPathHandlingMissingTail(baseline.runtimeHomeDirectoryPath));
				addProtectionReason(
					protectionReasonsByDir,
					await resolveCanonicalPathHandlingMissingTail(baseline.executionDirectory),
					"target_verified_backup_baseline",
				);
				for (const owner of baseline.referencedBackupOwnerDirectories) {
					addProtectionReason(
						protectionReasonsByDir,
						await resolveCanonicalPathHandlingMissingTail(owner),
						"target_baseline_referenced_owner",
					);
				}
				for (const recent of baseline.recentBaselines ?? []) {
					addProtectionReason(
						protectionReasonsByDir,
						await resolveCanonicalPathHandlingMissingTail(recent.executionDirectory),
						"target_verified_backup_recent_baseline",
					);
					for (const owner of recent.referencedBackupOwnerDirectories) {
						addProtectionReason(
							protectionReasonsByDir,
							await resolveCanonicalPathHandlingMissingTail(owner),
							"target_baseline_referenced_owner",
						);
					}
				}
			}
		}
	}

	const rootEntries = (await readdir(canonicalRoot, { withFileTypes: true })).sort((left, right) =>
		compareDeterministicCodeUnits(left.name, right.name),
	);
	const scannedByDir = new Map<string, ScannedExecutionRecord>();
	for (const entry of rootEntries) {
		const childPath = join(canonicalRoot, entry.name);
		if (entry.name.startsWith(".")) {
			skippedEntries.push({ path: childPath, reason: "dot_entry" });
			continue;
		}
		if (entry.isSymbolicLink() || !entry.isDirectory()) {
			skippedEntries.push({ path: childPath, reason: "non_directory_or_symlink" });
			continue;
		}
		const childStat = await lstat(childPath);
		const scanned = await scanExecutionDirectory(childPath, entry.name, childStat.mtimeMs, canonicalRoot);
		if (!scanned) {
			skippedEntries.push({ path: childPath, reason: "unrecognized_directory" });
			continue;
		}
		scannedByDir.set(childPath, scanned);
		if (scanned.runtimeHomeDirectoryPath) {
			knownRuntimeHomes.add(scanned.runtimeHomeDirectoryPath);
		}
	}

	const liveDeployedIdsByRuntimeHome = new Map<string, string>();
	for (const runtimeHome of [...knownRuntimeHomes].sort(compareDeterministicCodeUnits)) {
		const markerPath = join(runtimeHome, "last-deployed-source-commit.json");
		const markerFile = await readJsonFileStrictIfPresent(markerPath);
		if (markerFile.status === "corrupt") {
			blockedReasons.push(`部署标记文件不可读或损坏（${markerPath}）：${markerFile.reason}`);
		} else if (markerFile.status === "ok") {
			const parsedMarker = deployMarkerSchema.safeParse(markerFile.value);
			if (!parsedMarker.success) {
				blockedReasons.push(`部署标记文件缺少有效 deploymentId：${markerPath}`);
			} else {
				liveDeployedIdsByRuntimeHome.set(runtimeHome, parsedMarker.data.deploymentId);
			}
		}

		const budgetsDir = join(runtimeHome, TARGET_STAGE_RECOVERY_BUDGETS_DIRECTORY_NAME);
		const budgetsStat = await readLstatIfPresent(budgetsDir).catch((error: unknown) => ({ error }));
		if (budgetsStat) {
			if ("error" in budgetsStat) {
				blockedReasons.push(`无法读取目标阶段恢复预算目录（${budgetsDir}）：${String(budgetsStat.error)}`);
			} else if (!budgetsStat.isDirectory() || budgetsStat.isSymbolicLink()) {
				blockedReasons.push(`目标阶段恢复预算目录类型异常或为符号链接：${budgetsDir}`);
			} else {
				const budgetEntries = (await readdir(budgetsDir, { withFileTypes: true })).sort((left, right) =>
					compareDeterministicCodeUnits(left.name, right.name),
				);
				for (const entry of budgetEntries) {
					if (!entry.name.endsWith(".json")) continue;
					const budgetPath = join(budgetsDir, entry.name);
					const budgetFile = await readJsonFileStrictIfPresent(budgetPath);
					if (budgetFile.status !== "ok") {
						blockedReasons.push(
							`目标阶段恢复预算文件损坏（${budgetPath}）：${budgetFile.status === "corrupt" ? budgetFile.reason : "missing"}`,
						);
						continue;
					}
					const parsedBudget = targetStageRecoveryBudgetMinimalSchema.safeParse(budgetFile.value);
					if (!parsedBudget.success) {
						blockedReasons.push(`目标阶段恢复预算文件结构无效：${budgetPath}`);
						continue;
					}
					if (parsedBudget.data.blockingFailure !== null) {
						for (const attempt of parsedBudget.data.attempts) {
							addProtectionReason(
								protectionReasonsByDir,
								await resolveCanonicalPathHandlingMissingTail(attempt.executionDirectory),
								"target_stage_recovery_budget_blocking_failure",
							);
						}
						const errorOwner = await resolveExecutionDirectoryFromReferencePath(
							parsedBudget.data.blockingFailure.originalErrorReference,
							canonicalRoot,
						);
						if (errorOwner) {
							addProtectionReason(
								protectionReasonsByDir,
								errorOwner,
								"target_stage_recovery_budget_blocking_failure",
							);
						}
					}
				}
			}
		}
	}

	const minAgeMs = minAgeHours * 3_600_000;
	const byTarget = new Map<string, ScannedExecutionRecord[]>();
	for (const record of scannedByDir.values()) {
		if (record.outcome === "in_flight") {
			addProtectionReason(protectionReasonsByDir, record.executionDirectory, "execution_in_flight_or_unterminated");
		}
		if (record.automaticCleanupDisabled) {
			addProtectionReason(
				protectionReasonsByDir,
				record.executionDirectory,
				"automatic_cleanup_disabled_by_operator",
			);
		}
		if (record.metadataCorruptReason) {
			addProtectionReason(protectionReasonsByDir, record.executionDirectory, "corrupt_metadata_fail_closed");
		}
		if (record.runtimeHomeDirectoryPath === null) {
			addProtectionReason(protectionReasonsByDir, record.executionDirectory, "unknown_target_fail_closed");
		}
		if (nowEpochMs - record.activityTimestampEpochMs < minAgeMs) {
			addProtectionReason(protectionReasonsByDir, record.executionDirectory, "younger_than_min_age_hours");
		}
		if (
			record.runtimeHomeDirectoryPath &&
			liveDeployedIdsByRuntimeHome.get(record.runtimeHomeDirectoryPath) === record.executionId
		) {
			addProtectionReason(protectionReasonsByDir, record.executionDirectory, "live_deployed_marker");
		}
		let group = byTarget.get(record.targetKey);
		if (!group) {
			group = [];
			byTarget.set(record.targetKey, group);
		}
		group.push(record);
	}

	const sortNewestByDeploymentTime = (left: ScannedExecutionRecord, right: ScannedExecutionRecord) =>
		right.deploymentTimestampEpochMs - left.deploymentTimestampEpochMs ||
		compareDeterministicCodeUnits(right.executionDirectory, left.executionDirectory);

	for (const group of byTarget.values()) {
		if (group.some((item) => item.activePreCompletionDeployment)) {
			for (const item of group) {
				addProtectionReason(protectionReasonsByDir, item.executionDirectory, "target_has_in_flight_deployment");
			}
		}
		const succeeded = group.filter((item) => item.outcome === "succeeded").sort(sortNewestByDeploymentTime);
		for (const kept of succeeded.slice(0, keepRecentSucceeded)) {
			addProtectionReason(protectionReasonsByDir, kept.executionDirectory, "retention_keep_recent_succeeded");
		}
		const failed = group.filter((item) => item.outcome === "failed").sort(sortNewestByDeploymentTime);
		for (const kept of failed.slice(0, keepRecentFailed)) {
			addProtectionReason(protectionReasonsByDir, kept.executionDirectory, "retention_keep_recent_failed");
		}
	}

	// 传递保护：受保护执行的备份拥有者链（v1 + v2 回执与检查点）、修复接续链、未成功执行的前序执行链
	const queue = [...protectionReasonsByDir.keys()];
	const visited = new Set<string>();
	while (queue.length > 0) {
		const currentDir = queue.pop();
		if (!currentDir || visited.has(currentDir)) continue;
		visited.add(currentDir);

		const scanned = scannedByDir.get(currentDir);
		let owners: string[] = [];
		if (scanned) {
			if (scanned.backupReferenceCorruptReason) {
				blockedReasons.push(
					`受保护执行的备份引用原件损坏，无法确认前序备份拥有者（${currentDir}）：${scanned.backupReferenceCorruptReason}`,
				);
				continue;
			}
			if (scanned.repairContinuationCorruptReason) {
				blockedReasons.push(
					`受保护执行的修复接续原件损坏，无法确认根执行与失败原件引用（${currentDir}）：${scanned.repairContinuationCorruptReason}`,
				);
				continue;
			}
			owners = scanned.backupOwnerReferences;
			if (scanned.outcome !== "succeeded" && scanned.previousDeploymentExecutionDirectory) {
				const added = addProtectionReason(
					protectionReasonsByDir,
					scanned.previousDeploymentExecutionDirectory,
					"referenced_as_previous_deployment_execution",
				);
				if (added || !visited.has(scanned.previousDeploymentExecutionDirectory)) {
					queue.push(scanned.previousDeploymentExecutionDirectory);
				}
			}
			for (const repairDir of scanned.repairContinuationDirectories) {
				const added = addProtectionReason(protectionReasonsByDir, repairDir, "referenced_by_repair_continuation");
				if (added || !visited.has(repairDir)) {
					queue.push(repairDir);
				}
			}
		} else {
			const refs = await extractBackupOwnerReferencesFromExecution(currentDir, canonicalRoot);
			if (!refs.ok) {
				blockedReasons.push(`受保护基线目录的备份引用原件损坏（${currentDir}）：${refs.reason}`);
				continue;
			}
			owners = refs.owners;
		}

		for (const owner of owners) {
			const added = addProtectionReason(
				protectionReasonsByDir,
				owner,
				"referenced_by_protected_execution_backup_chain",
			);
			if (added || !visited.has(owner)) {
				queue.push(owner);
			}
		}
	}

	const protectedExecutions: PruneExecutionEntrySummary[] = [];
	const prunableExecutions: PruneExecutionEntrySummary[] = [];

	for (const record of [...scannedByDir.values()].sort(sortNewestByDeploymentTime)) {
		const reasons = protectionReasonsByDir.get(record.executionDirectory);
		if (reasons && reasons.size > 0) {
			protectedExecutions.push({
				executionDirectory: record.executionDirectory,
				executionId: record.executionId,
				targetKey: record.targetKey,
				outcome: record.outcome,
				activityTimestampEpochMs: record.activityTimestampEpochMs,
				deploymentTimestampEpochMs: record.deploymentTimestampEpochMs,
				protectionReasons: [...reasons].sort(compareDeterministicCodeUnits),
			});
		} else {
			prunableExecutions.push({
				executionDirectory: record.executionDirectory,
				executionId: record.executionId,
				targetKey: record.targetKey,
				outcome: record.outcome,
				activityTimestampEpochMs: record.activityTimestampEpochMs,
				deploymentTimestampEpochMs: record.deploymentTimestampEpochMs,
				protectionReasons: [],
			});
		}
	}

	return {
		blockedReasons,
		skippedEntries,
		scannedByDir,
		protectedExecutions,
		prunableExecutions,
	};
}

/**
 * 预览或执行本地部署 executions 根目录的安全裁剪。
 * 默认 dry-run（apply=false）；严格 fail-closed 保护：
 * 1) .target-verified-backup-baselines/* 及其全部 recentBaselines 与 referencedBackupOwnerDirectories；
 * 2) 当前活跃/未终结、人工关闭自动清理、未知目标或低于 minAgeHours 的执行；
 * 3) 各目标最新部署标记（last-deployed-source-commit.json）、目标阶段恢复预算阻塞原件及保留配额内的成功/失败执行；
 * 4) 任意受保护执行的传递备份拥有者链（含 v1 路径与 runtime-backup-checkpoints/*.json）及修复接续链。
 * apply=true 时在基线协调锁下原子重扫并隔离迁入临时垃圾桶，锁外逐目录安全删除并仅注销被删候选工作树自身的 Git 管理目录。
 */
export async function pruneLocalDeploymentExecutions(
	input: PruneLocalDeploymentExecutionsInput,
): Promise<PruneLocalDeploymentExecutionsResult> {
	const keepRecentSucceeded = input.keepRecentSucceeded ?? 2;
	const keepRecentFailed = input.keepRecentFailed ?? 2;
	const minAgeHours = input.minAgeHours ?? 24;
	const apply = input.apply === true;
	const nowEpochMs = input.nowEpochMs ?? Date.now();

	if (!Number.isInteger(keepRecentSucceeded) || keepRecentSucceeded < 1) {
		throw new Error("keepRecentSucceeded 必须为 >= 1 的整数，至少保留最近 1 次成功部署");
	}
	if (!Number.isInteger(keepRecentFailed) || keepRecentFailed < 0) {
		throw new Error("keepRecentFailed 必须为 >= 0 的整数");
	}
	if (!Number.isFinite(minAgeHours) || minAgeHours < 0) {
		throw new Error("minAgeHours 必须为 >= 0 的有限数值");
	}

	const canonicalRoot = await realpath(resolve(input.executionsRoot));
	const rootStat = await lstat(canonicalRoot);
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
		throw new Error(`executionsRoot 不是有效目录：${canonicalRoot}`);
	}

	if (!apply) {
		const plan = await analyzePrunePlan({
			canonicalRoot,
			keepRecentSucceeded,
			keepRecentFailed,
			minAgeHours,
			nowEpochMs,
		});
		let reclaimableBytes = 0;
		for (const item of plan.prunableExecutions) {
			const sizeBytes = await measureDirectoryBytesBestEffort(item.executionDirectory);
			item.sizeBytes = sizeBytes;
			reclaimableBytes += sizeBytes;
		}
		return {
			ok: plan.blockedReasons.length === 0,
			applied: false,
			executionsRoot: canonicalRoot,
			policy: { keepRecentSucceeded, keepRecentFailed, minAgeHours },
			blockedReasons: plan.blockedReasons,
			protectedExecutions: plan.protectedExecutions,
			prunableExecutions: plan.prunableExecutions,
			deletedExecutions: [],
			skippedEntries: plan.skippedEntries,
			reclaimableBytes,
			reclaimedBytes: 0,
			prunedGitWorktreeRepos: [],
			warnings: [],
		};
	}

	const warnings: string[] = [];
	const coordinationLockPath = resolveTargetBackupBaselinesCoordinationLockPath(canonicalRoot);
	const trashRoot = join(canonicalRoot, `.prune-trash-${randomUUID()}`);
	const quarantined: Array<{
		summary: PruneExecutionEntrySummary;
		quarantinedPath: string;
		worktreeAdminRef: VerifiedCandidateWorktreeAdminReference | null;
	}> = [];
	const ownTrashLockRef: { release: (() => Promise<void>) | null } = { release: null };

	const planUnderLock = await lockedFileSystem.withLock({ path: coordinationLockPath }, async () => {
		const plan = await analyzePrunePlan({
			canonicalRoot,
			keepRecentSucceeded,
			keepRecentFailed,
			minAgeHours,
			nowEpochMs,
		});
		if (plan.blockedReasons.length > 0 || plan.prunableExecutions.length === 0) {
			return plan;
		}
		await mkdir(trashRoot, { recursive: true, mode: 0o700 });
		ownTrashLockRef.release = await lockedFileSystem.acquireLock({ path: trashRoot, retries: 0 });
		for (const candidate of plan.prunableExecutions) {
			const dirPath = candidate.executionDirectory;
			if (dirname(dirPath) !== canonicalRoot) {
				warnings.push(`跳过越界路径：${dirPath}`);
				continue;
			}
			const stat = await readLstatIfPresent(dirPath);
			if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
				warnings.push(`删除前路径状态已变化，跳过：${dirPath}`);
				continue;
			}
			let releaseCleanupLock: (() => Promise<void>) | null = null;
			let releaseExecutionLock: (() => Promise<void>) | null = null;
			try {
				releaseCleanupLock = await lockedFileSystem.acquireLock({
					path: join(dirPath, "failed-attempt-artifact-cleanup.json"),
					retries: 0,
				});
				releaseExecutionLock = await lockedFileSystem.acquireLock({
					type: "directory",
					path: dirPath,
					lockfileName: ".local-deployment-execution.lock",
					retries: 0,
				});
			} catch {
				warnings.push(`执行目录存在并发锁占用，跳过删除：${dirPath}`);
				await releaseExecutionLock?.().catch(() => undefined);
				await releaseCleanupLock?.().catch(() => undefined);
				continue;
			}
			try {
				const liveCleanupSetting = await readJsonFileStrictIfPresent(
					join(dirPath, "failed-attempt-artifact-cleanup.json"),
				);
				if (liveCleanupSetting.status === "corrupt") {
					warnings.push(`删除前自动清理配置异常，跳过：${dirPath}`);
					continue;
				}
				if (liveCleanupSetting.status === "ok") {
					const parsedLiveSetting = failedAttemptCleanupSettingSchema.safeParse(liveCleanupSetting.value);
					if (!parsedLiveSetting.success || !parsedLiveSetting.data.automaticCleanupEnabled) {
						warnings.push(`删除前自动清理已被人工关闭，跳过：${dirPath}`);
						continue;
					}
				}
				const worktreeAdminRef = await captureVerifiedCandidateWorktreeAdminDirectory(dirPath);
				const quarantinedPath = join(trashRoot, basename(dirPath));
				await rename(dirPath, quarantinedPath);
				quarantined.push({ summary: candidate, quarantinedPath, worktreeAdminRef });
			} catch (error) {
				warnings.push(`隔离待删执行目录失败（${dirPath}）：${String(error)}`);
			} finally {
				await releaseExecutionLock().catch(() => undefined);
				await releaseCleanupLock().catch(() => undefined);
			}
		}
		return plan;
	});

	if (planUnderLock.blockedReasons.length > 0) {
		return {
			ok: false,
			applied: false,
			executionsRoot: canonicalRoot,
			policy: { keepRecentSucceeded, keepRecentFailed, minAgeHours },
			blockedReasons: planUnderLock.blockedReasons,
			protectedExecutions: planUnderLock.protectedExecutions,
			prunableExecutions: planUnderLock.prunableExecutions,
			deletedExecutions: [],
			skippedEntries: planUnderLock.skippedEntries,
			reclaimableBytes: 0,
			reclaimedBytes: 0,
			prunedGitWorktreeRepos: [],
			warnings,
		};
	}

	const deletedExecutions: PruneExecutionEntrySummary[] = [];
	let reclaimableBytes = 0;
	let reclaimedBytes = 0;
	const prunedRepos = new Set<string>();

	try {
		for (const entry of quarantined) {
			const sizeBytes = await measureDirectoryBytesBestEffort(entry.quarantinedPath);
			entry.summary.sizeBytes = sizeBytes;
			reclaimableBytes += sizeBytes;
			try {
				await rm(entry.quarantinedPath, { recursive: true, force: false });
				deletedExecutions.push(entry.summary);
				reclaimedBytes += sizeBytes;
				if (entry.worktreeAdminRef) {
					try {
						const removed = await removeVerifiedCandidateWorktreeAdminDirectory(entry.worktreeAdminRef);
						if (removed) prunedRepos.add(entry.worktreeAdminRef.repositoryRootPath);
					} catch (error) {
						warnings.push(
							`注销已删候选工作树管理目录失败（${entry.worktreeAdminRef.adminDirectoryPath}）：${String(error)}`,
						);
					}
				}
			} catch (error) {
				warnings.push(`删除已隔离执行目录失败（${entry.summary.executionDirectory}）：${String(error)}`);
			}
		}

		if (existsSync(trashRoot)) {
			await rmdir(trashRoot).catch(() => undefined);
		}
	} finally {
		await ownTrashLockRef.release?.().catch(() => undefined);
	}

	// 补清因前次裁剪进程中途退出而遗留的孤立 .prune-trash-* 目录
	const postEntries = (await readdir(canonicalRoot, { withFileTypes: true }).catch(() => [])).sort((left, right) =>
		compareDeterministicCodeUnits(left.name, right.name),
	);
	for (const entry of postEntries) {
		if (!entry.name.startsWith(".prune-trash-")) continue;
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		const staleTrashPath = join(canonicalRoot, entry.name);
		if (staleTrashPath === trashRoot) continue;
		let releaseStaleLock: (() => Promise<void>) | null = null;
		try {
			releaseStaleLock = await lockedFileSystem.acquireLock({ path: staleTrashPath, retries: 0 });
		} catch {
			continue;
		}
		try {
			const staleBytes = await measureDirectoryBytesBestEffort(staleTrashPath);
			await rm(staleTrashPath, { recursive: true, force: false });
			reclaimableBytes += staleBytes;
			reclaimedBytes += staleBytes;
		} catch (error) {
			warnings.push(`清理遗留隔离目录失败（${staleTrashPath}）：${String(error)}`);
		} finally {
			await releaseStaleLock().catch(() => undefined);
		}
	}

	return {
		ok: true,
		applied: true,
		executionsRoot: canonicalRoot,
		policy: { keepRecentSucceeded, keepRecentFailed, minAgeHours },
		blockedReasons: [],
		protectedExecutions: planUnderLock.protectedExecutions,
		prunableExecutions: planUnderLock.prunableExecutions,
		deletedExecutions,
		skippedEntries: planUnderLock.skippedEntries,
		reclaimableBytes,
		reclaimedBytes,
		prunedGitWorktreeRepos: [...prunedRepos].sort(compareDeterministicCodeUnits),
		warnings,
	};
}
