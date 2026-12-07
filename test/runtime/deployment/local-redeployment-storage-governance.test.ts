import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalDeploymentExecutionCommandLineProgram } from "../../../src/deployment/local-deployment-execution-command-line";
import {
	resolveTargetBackupBaselinesCoordinationLockPath,
	TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME,
	writeTargetVerifiedBackupBaseline,
} from "../../../src/deployment/local-redeployment-incremental-backup";
import {
	cleanupLocalRedeploymentPostSuccessCandidateNodeModules,
	pruneLocalDeploymentExecutions,
} from "../../../src/deployment/local-redeployment-storage-governance";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须通过 guarded runner 提供独占测试目录。");
	return { ...actual, lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(guardedTestDirectory) };
});

const createdRoots: string[] = [];

afterEach(async () => {
	while (createdRoots.length > 0) {
		const root = createdRoots.pop();
		if (root) await rm(root, { recursive: true, force: true });
	}
});

async function createTempRoot(): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "kanban-storage-gov-")));
	createdRoots.push(dir);
	return dir;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

async function writeJson(path: string, data: unknown): Promise<void> {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function setFileMtime(path: string, epochMs: number): Promise<void> {
	const date = new Date(epochMs);
	await utimes(path, date, date);
}

interface FixtureExecutionOptions {
	executionsRoot: string;
	runtimeHome: string;
	sourceCheckoutPath: string;
	executionId?: string;
	dirName?: string;
	runtimePort?: number;
	commit?: string;
	sourceValidationProfile?: "full_before_publication" | "fast_then_background";
	outcome?: "succeeded" | "failed" | "in_flight";
	withBackgroundIntent?: boolean;
	backgroundResultStatus?: "passed" | "superseded" | "failed" | "environment_failed" | "uncertain" | null;
	backgroundStatusOnly?: "pending" | "running" | "superseded" | "cancelled" | "environment_failed" | null;
	withCandidateNodeModules?: boolean;
	automaticCleanupEnabled?: boolean;
	referencedBackupOwnerDirectories?: string[];
	reusedFromExecutionDirectory?: string;
	v1BackupDestination?: string;
	checkpointDestination?: string;
	checkpointReusedFrom?: string;
	previousDeploymentExecution?: { executionId: string; executionDirectory: string };
	repairContinuation?: { rootExecutionDirectory: string; failedExecutionDirectory: string };
	manifestFinishedOutcome?: string | null;
	deployedAtIso?: string;
	revocationOnly?: boolean;
	mtimeEpochMs?: number;
}

async function createExecutionFixture(options: FixtureExecutionOptions): Promise<{
	executionDirectory: string;
	executionId: string;
	commit: string;
	requestSha256: string;
}> {
	const executionId = options.executionId ?? randomUUID();
	const dirName = options.dirName ?? executionId;
	const commit = options.commit ?? "a".repeat(40);
	const executionDirectory = join(options.executionsRoot, dirName);
	const distDir = join(options.sourceCheckoutPath, "dist");
	await mkdir(executionDirectory, { recursive: true });
	await mkdir(distDir, { recursive: true });

	const request = {
		schemaVersion: 1 as const,
		executionId,
		workspaceId: "cline-kanban",
		taskId: "d89bb",
		originatingTaskWorktreePath: options.sourceCheckoutPath,
		sourceCheckoutPath: options.sourceCheckoutPath,
		candidateSourceCommit: commit,
		...(options.sourceValidationProfile ? { sourceValidationProfile: options.sourceValidationProfile } : {}),
		deploymentNodeBinaryPath: process.execPath,
		distributionDirectoryPath: distDir,
		runtimeIdentity: {
			runtimeHomeDirectoryPath: options.runtimeHome,
			runtimeHost: "127.0.0.1" as const,
			runtimePort: options.runtimePort ?? 3484,
		},
		serviceLaunch: {
			command: [process.execPath, join(distDir, "cli.js")],
		},
		authorization: {
			sourceReference: "user-message:test",
			userRequestQuote: "local deploy",
		},
		...(options.previousDeploymentExecution
			? { previousDeploymentExecution: options.previousDeploymentExecution }
			: {}),
	};
	const requestSha256 = sha256(JSON.stringify(request));
	const executorContent = "// executor fixture\n";
	const executorSha256 = sha256(executorContent);
	await writeFile(join(executionDirectory, "frozen-local-redeployment-executor.mjs"), executorContent, "utf8");
	await writeJson(join(executionDirectory, "frozen-redeployment-request.json"), {
		request,
		requestSha256,
		executorSha256,
		npmCliEntrypointPath: "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
		serviceExecutableSha256: sha256("node-fixture"),
		owner: null,
	});

	if (options.manifestFinishedOutcome !== undefined) {
		await writeJson(join(executionDirectory, "local-deployment-execution.json"), {
			schemaVersion: 1,
			createdAtEpochMs: options.mtimeEpochMs ?? Date.now(),
			finishedOutcome: options.manifestFinishedOutcome,
			observations: [],
			retrospective: {
				status: "not_requested",
				analysisFingerprint: null,
				independentFindingsFilePath: null,
			},
			manifest: {
				executionId,
				runtimeIdentity: request.runtimeIdentity,
			},
		});
	}

	if (options.withCandidateNodeModules) {
		const candidate = join(executionDirectory, "candidate-source-checkout");
		await mkdir(join(candidate, "node_modules", "pkg-a"), { recursive: true });
		await writeFile(join(candidate, "node_modules", "pkg-a", "index.js"), "x".repeat(4096), "utf8");
		await mkdir(join(candidate, "web-ui", "node_modules", "pkg-b"), { recursive: true });
		await writeFile(join(candidate, "web-ui", "node_modules", "pkg-b", "index.js"), "y".repeat(2048), "utf8");
		await mkdir(join(candidate, "packages", "desktop", "node_modules", "pkg-c"), { recursive: true });
		await writeFile(
			join(candidate, "packages", "desktop", "node_modules", "pkg-c", "index.js"),
			"z".repeat(1024),
			"utf8",
		);
		await mkdir(join(candidate, "dist"), { recursive: true });
		await writeFile(join(candidate, "dist", "cli.js"), "// keep dist\n", "utf8");
		await mkdir(join(candidate, "scripts"), { recursive: true });
		await writeFile(join(candidate, "scripts", "check.mjs"), "// keep scripts\n", "utf8");
	}

	if (options.automaticCleanupEnabled !== undefined) {
		await writeJson(join(executionDirectory, "failed-attempt-artifact-cleanup.json"), {
			schemaVersion: 1,
			executionId,
			requestSha256,
			executorSha256,
			automaticCleanupEnabled: options.automaticCleanupEnabled,
			settingHistory: [],
			lastConfirmedExitEvidenceFilePath: null,
			artifacts: [],
		});
	}

	if (options.outcome === "succeeded") {
		await writeJson(join(executionDirectory, "deployment-record-receipt.json"), {
			ok: true,
			deploymentId: executionId,
			workspaceId: "cline-kanban",
			deployedSourceCommit: commit,
			...(options.deployedAtIso ? { deployedAtIso: options.deployedAtIso } : {}),
		});
		await writeJson(join(executionDirectory, "owned-command-business-result.json"), {
			disposition: "agent_review_ready",
			deploymentExecutionId: executionId,
			analysis: {
				deploymentOutcome: "succeeded",
			},
		});
	} else if (options.outcome === "failed") {
		await writeJson(join(executionDirectory, "owned-command-business-result.json"), {
			disposition: "agent_review_ready",
			deploymentExecutionId: executionId,
			analysis: {
				deploymentOutcome: "quality_validation_failed",
			},
		});
	}

	if (options.revocationOnly) {
		await writeJson(join(executionDirectory, "redeployment-revocation.json"), {
			executionId,
			revokedAtEpochMs: options.mtimeEpochMs ?? Date.now(),
		});
	}

	if (options.withBackgroundIntent) {
		await writeJson(join(executionDirectory, "background-validation-intent.json"), {
			schemaVersion: 1,
			deploymentExecutionId: executionId,
			candidateSourceCommit: commit,
			candidateDistributionSha256: sha256("dist"),
			candidateEntrypointSha256: sha256("cli"),
			requestSha256,
			planSha256: sha256("plan"),
		});
	}

	if (options.backgroundResultStatus) {
		await writeJson(join(executionDirectory, "background-validation-result.json"), {
			disposition: "agent_review_ready",
			status: options.backgroundResultStatus,
			deploymentExecutionId: executionId,
			candidateSourceCommit: commit,
		});
	}

	if (options.backgroundStatusOnly) {
		await writeJson(join(executionDirectory, "background-validation-status.json"), {
			schemaVersion: 1,
			deploymentExecutionId: executionId,
			candidateSourceCommit: commit,
			status: options.backgroundStatusOnly,
			updatedAtEpochMs: options.mtimeEpochMs ?? Date.now(),
		});
	}

	if (options.repairContinuation) {
		await writeJson(join(executionDirectory, "deployment-repair-continuation.json"), {
			rootExecutionDirectory: options.repairContinuation.rootExecutionDirectory,
			failedExecutionDirectory: options.repairContinuation.failedExecutionDirectory,
		});
	}

	if (
		options.referencedBackupOwnerDirectories ||
		options.reusedFromExecutionDirectory ||
		options.v1BackupDestination
	) {
		const entries: Array<Record<string, unknown>> = [];
		if (options.reusedFromExecutionDirectory) {
			entries.push({
				entryName: "config.json",
				source: join(options.runtimeHome, "config.json"),
				destination: join(options.reusedFromExecutionDirectory, "preserved-runtime-state", "config.json"),
				preservedFingerprint: sha256("cfg"),
				reusedFromExecutionDirectory: options.reusedFromExecutionDirectory,
			});
		}
		if (options.v1BackupDestination) {
			// Legacy v1 receipt: no referencedBackupOwnerDirectories or reusedFromExecutionDirectory field
			entries.push({
				source: join(options.runtimeHome, "workspaces"),
				destination: options.v1BackupDestination,
				preservedFingerprint: sha256("v1-ws"),
			});
		}
		await writeJson(join(executionDirectory, "runtime-state-backup-receipt.json"), {
			backupRoot: join(executionDirectory, "preserved-runtime-state"),
			...(options.referencedBackupOwnerDirectories
				? { referencedBackupOwnerDirectories: options.referencedBackupOwnerDirectories }
				: {}),
			currentEntryBackups: entries,
		});
	}

	if (options.checkpointDestination) {
		await writeJson(join(executionDirectory, "runtime-backup-checkpoints", `${sha256("cp")}.json`), {
			destination: options.checkpointDestination,
			...(options.checkpointReusedFrom ? { reusedFromExecutionDirectory: options.checkpointReusedFrom } : {}),
		});
	}

	if (options.mtimeEpochMs !== undefined) {
		const filesToTouch = [
			"frozen-redeployment-request.json",
			"local-deployment-execution.json",
			"deployment-record-receipt.json",
			"owned-command-business-result.json",
			"background-validation-intent.json",
			"background-validation-result.json",
			"background-validation-status.json",
			"runtime-state-backup-receipt.json",
			"failed-attempt-artifact-cleanup.json",
			"deployment-repair-continuation.json",
			"redeployment-revocation.json",
		];
		for (const name of filesToTouch) {
			const filePath = join(executionDirectory, name);
			if (existsSync(filePath)) await setFileMtime(filePath, options.mtimeEpochMs);
		}
		await setFileMtime(executionDirectory, options.mtimeEpochMs);
	}

	return { executionDirectory, executionId, commit, requestSha256 };
}

describe("local-redeployment-storage-governance", () => {
	describe("cleanupLocalRedeploymentPostSuccessCandidateNodeModules", () => {
		it("cleans candidate node_modules after background validation passes while preserving dist and scripts", async () => {
			const root = await createTempRoot();
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const fixture = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: true,
				backgroundResultStatus: "passed",
				withCandidateNodeModules: true,
			});

			const result = await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(fixture.executionDirectory, {
				trigger: "background_validation_terminal",
			});
			expect(result.ok).toBe(true);
			expect(result.status).toBe("cleaned");
			expect(result.removedPaths).toHaveLength(3);
			expect(result.reclaimedBytes).toBe(4096 + 2048 + 1024);
			expect(result.receiptPath).toBeTruthy();

			const candidate = join(fixture.executionDirectory, "candidate-source-checkout");
			expect(existsSync(join(candidate, "node_modules"))).toBe(false);
			expect(existsSync(join(candidate, "web-ui", "node_modules"))).toBe(false);
			expect(existsSync(join(candidate, "packages", "desktop", "node_modules"))).toBe(false);
			expect(existsSync(join(candidate, "dist", "cli.js"))).toBe(true);
			expect(existsSync(join(candidate, "scripts", "check.mjs"))).toBe(true);

			const receipt = JSON.parse(await readFile(result.receiptPath as string, "utf8")) as {
				executionId: string;
				reclaimedBytes: number;
			};
			expect(receipt.executionId).toBe(fixture.executionId);
			expect(receipt.reclaimedBytes).toBe(4096 + 2048 + 1024);

			const rerun = await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(fixture.executionDirectory, {
				trigger: "manual_cli",
			});
			expect(rerun.ok).toBe(true);
			expect(rerun.status).toBe("already_clean");
			expect(rerun.removedPaths).toEqual([]);
		});

		it("refuses to clean when background validation is pending, failed, superseded, intent missing on fast profile, or disabled", async () => {
			const root = await createTempRoot();
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const pendingBg = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: true,
				backgroundResultStatus: null,
				withCandidateNodeModules: true,
			});
			expect(
				(await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(pendingBg.executionDirectory)).status,
			).toBe("skipped_validation_not_passed");
			expect(existsSync(join(pendingBg.executionDirectory, "candidate-source-checkout", "node_modules"))).toBe(true);

			const supersededBg = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: true,
				backgroundResultStatus: "superseded",
				withCandidateNodeModules: true,
			});
			expect(
				(await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(supersededBg.executionDirectory)).status,
			).toBe("skipped_validation_not_passed");
			expect(existsSync(join(supersededBg.executionDirectory, "candidate-source-checkout", "node_modules"))).toBe(
				true,
			);

			const missingIntentFastProfile = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: false,
				backgroundResultStatus: null,
				withCandidateNodeModules: true,
			});
			expect(
				(await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(missingIntentFastProfile.executionDirectory))
					.status,
			).toBe("skipped_validation_not_passed");
			expect(
				existsSync(join(missingIntentFastProfile.executionDirectory, "candidate-source-checkout", "node_modules")),
			).toBe(true);

			const failedBg = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: true,
				backgroundResultStatus: "failed",
				withCandidateNodeModules: true,
			});
			expect(
				(await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(failedBg.executionDirectory)).status,
			).toBe("skipped_validation_not_passed");

			const disabled = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: true,
				backgroundResultStatus: "passed",
				withCandidateNodeModules: true,
				automaticCleanupEnabled: false,
			});
			expect(
				(await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(disabled.executionDirectory)).status,
			).toBe("disabled");
			expect(existsSync(join(disabled.executionDirectory, "candidate-source-checkout", "node_modules"))).toBe(true);
		});

		it("refuses to follow or delete symlinked node_modules pointing outside candidate checkout", async () => {
			const root = await createTempRoot();
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			const sharedNodeModules = join(root, "shared-main-node_modules");
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });
			await mkdir(sharedNodeModules, { recursive: true });
			await writeFile(join(sharedNodeModules, "sentinel.txt"), "do-not-delete", "utf8");

			const fixture = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "full_before_publication",
				outcome: "succeeded",
				withBackgroundIntent: false,
				withCandidateNodeModules: false,
			});
			const candidate = join(fixture.executionDirectory, "candidate-source-checkout");
			await mkdir(candidate, { recursive: true });
			await symlink(sharedNodeModules, join(candidate, "node_modules"), "dir");

			const result = await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(fixture.executionDirectory, {
				trigger: "manual_cli",
				requireConfirmedProcessExit: false,
			});
			expect(result.ok).toBe(false);
			expect(result.status).toBe("skipped_unsafe");
			expect(result.removedPaths).toEqual([]);
			expect(result.skippedPaths).toHaveLength(1);
			expect(existsSync(join(sharedNodeModules, "sentinel.txt"))).toBe(true);
		});

		it("requires confirmed process exit for full_before_publication automatic hook", async () => {
			const root = await createTempRoot();
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const fixture = await createExecutionFixture({
				executionsRoot: join(root, "executions"),
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "full_before_publication",
				outcome: "succeeded",
				withBackgroundIntent: false,
				withCandidateNodeModules: true,
			});

			const autoAttempt = await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(fixture.executionDirectory, {
				trigger: "post_process_exit_full_before_publication",
				requireConfirmedProcessExit: true,
			});
			expect(autoAttempt.status).toBe("skipped_process_exit_unconfirmed");
			expect(existsSync(join(fixture.executionDirectory, "candidate-source-checkout", "node_modules"))).toBe(true);

			const manualAttempt = await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(
				fixture.executionDirectory,
				{
					trigger: "manual_cli",
					requireConfirmedProcessExit: false,
				},
			);
			expect(manualAttempt.status).toBe("cleaned");
			expect(existsSync(join(fixture.executionDirectory, "candidate-source-checkout", "node_modules"))).toBe(false);
		});
	});

	describe("pruneLocalDeploymentExecutions", () => {
		it("dry-runs by default and protects baselines, transitive backup chains, live marker, in-flight, pinned, and min-age", async () => {
			const root = await createTempRoot();
			const executionsRoot = join(root, "executions");
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(executionsRoot, { recursive: true });
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const now = Date.UTC(2026, 11, 7, 12, 0, 0);
			const oldMs = (daysAgo: number) => now - daysAgo * 24 * 3_600_000;

			const ownerC = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-owner-c",
				outcome: "succeeded",
				mtimeEpochMs: oldMs(10),
			});
			const ownerB = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-owner-b",
				outcome: "succeeded",
				referencedBackupOwnerDirectories: [ownerC.executionDirectory],
				mtimeEpochMs: oldMs(8),
			});
			const baselineA = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-baseline-a",
				outcome: "succeeded",
				reusedFromExecutionDirectory: ownerB.executionDirectory,
				mtimeEpochMs: oldMs(2),
			});
			await writeTargetVerifiedBackupBaseline({
				executionDirectory: baselineA.executionDirectory,
				runtimeHomeDirectoryPath: runtimeHome,
				runtimeHost: "127.0.0.1",
				runtimePort: 3484,
				executionId: baselineA.executionId,
				referencedBackupOwnerDirectories: [ownerB.executionDirectory],
				recordedAtEpochMs: oldMs(2),
			});

			const liveMarked = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-live-marked",
				outcome: "succeeded",
				mtimeEpochMs: oldMs(9),
			});
			await writeJson(join(runtimeHome, "last-deployed-source-commit.json"), {
				deploymentId: liveMarked.executionId,
				deployedSourceCommit: liveMarked.commit,
			});

			const prunableOld = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-prunable-old",
				outcome: "succeeded",
				withCandidateNodeModules: true,
				mtimeEpochMs: oldMs(7),
			});

			// Dispatch-stage superseded execution (only background-validation-status.json) IS terminal and prunable!
			const prunableDispatchedSuperseded = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-prunable-superseded-status",
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: true,
				backgroundResultStatus: null,
				backgroundStatusOnly: "superseded",
				mtimeEpochMs: oldMs(6),
			});

			const youngExec = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-young",
				outcome: "succeeded",
				mtimeEpochMs: now - 5 * 3_600_000,
			});

			const inFlight = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-in-flight",
				sourceValidationProfile: "fast_then_background",
				outcome: "succeeded",
				withBackgroundIntent: true,
				backgroundResultStatus: null,
				mtimeEpochMs: oldMs(6),
			});

			// Bare revocation file without business result or finishedOutcome stays in_flight (isolated port target).
			const revokingInFlight = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-revoking-live",
				runtimePort: 3485,
				outcome: "in_flight",
				revocationOnly: true,
				mtimeEpochMs: oldMs(6),
			});

			const pinnedFailed = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-pinned-failed",
				outcome: "failed",
				automaticCleanupEnabled: false,
				mtimeEpochMs: oldMs(12),
			});

			const prunableFailed = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-prunable-failed",
				outcome: "failed",
				mtimeEpochMs: oldMs(11),
			});

			const unknownDir = join(executionsRoot, "manual-notes");
			await mkdir(unknownDir, { recursive: true });
			await writeFile(join(unknownDir, "readme.txt"), "keep me", "utf8");

			const preview = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 24,
				apply: false,
				nowEpochMs: now,
			});

			expect(preview.ok).toBe(true);
			expect(preview.applied).toBe(false);
			expect(preview.blockedReasons).toEqual([]);
			expect(preview.prunableExecutions.map((item) => item.executionDirectory).sort()).toEqual(
				[
					prunableDispatchedSuperseded.executionDirectory,
					prunableFailed.executionDirectory,
					prunableOld.executionDirectory,
				].sort(),
			);
			expect(preview.reclaimableBytes).toBeGreaterThan(0);
			expect(preview.deletedExecutions).toEqual([]);
			expect(preview.skippedEntries.some((item) => item.path === unknownDir)).toBe(true);

			const protectedMap = new Map(
				preview.protectedExecutions.map((item) => [item.executionDirectory, item.protectionReasons]),
			);
			expect(protectedMap.get(baselineA.executionDirectory)).toContain("target_verified_backup_baseline");
			expect(protectedMap.get(ownerB.executionDirectory)).toContain("target_baseline_referenced_owner");
			expect(protectedMap.get(ownerC.executionDirectory)).toContain(
				"referenced_by_protected_execution_backup_chain",
			);
			expect(protectedMap.get(liveMarked.executionDirectory)).toContain("live_deployed_marker");
			expect(protectedMap.get(youngExec.executionDirectory)).toContain("younger_than_min_age_hours");
			expect(protectedMap.get(inFlight.executionDirectory)).toContain("execution_in_flight_or_unterminated");
			expect(protectedMap.get(revokingInFlight.executionDirectory)).toContain("execution_in_flight_or_unterminated");
			expect(protectedMap.get(pinnedFailed.executionDirectory)).toContain("automatic_cleanup_disabled_by_operator");

			const applied = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 24,
				apply: true,
				nowEpochMs: now,
			});
			expect(applied.ok).toBe(true);
			expect(applied.applied).toBe(true);
			expect(applied.deletedExecutions.map((item) => item.executionDirectory).sort()).toEqual(
				[
					prunableDispatchedSuperseded.executionDirectory,
					prunableFailed.executionDirectory,
					prunableOld.executionDirectory,
				].sort(),
			);
			expect(existsSync(prunableOld.executionDirectory)).toBe(false);
			expect(existsSync(prunableFailed.executionDirectory)).toBe(false);
			expect(existsSync(prunableDispatchedSuperseded.executionDirectory)).toBe(false);
			expect(existsSync(ownerC.executionDirectory)).toBe(true);
			expect(existsSync(revokingInFlight.executionDirectory)).toBe(true);
			expect(existsSync(unknownDir)).toBe(true);
		});

		it("protects legacy v1 backup owners, checkpoint owners, repair continuation chains, and recovery budget blocking failures", async () => {
			const root = await createTempRoot();
			const executionsRoot = join(root, "executions");
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(executionsRoot, { recursive: true });
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const now = Date.UTC(2026, 11, 7, 12, 0, 0);
			const oldMs = (daysAgo: number) => now - daysAgo * 24 * 3_600_000;

			// 1. Legacy v1 receipt pointing destination to older owner
			const v1Owner = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-v1-owner",
				outcome: "succeeded",
				mtimeEpochMs: oldMs(20),
			});
			const v1Kept = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-v1-kept",
				outcome: "succeeded",
				v1BackupDestination: join(v1Owner.executionDirectory, "preserved-runtime-state", "workspaces"),
				mtimeEpochMs: oldMs(2),
			});

			// 2. Checkpoint-only reference (in-flight v2 execution without final receipt yet)
			const cpOwner = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-cp-owner",
				runtimePort: 3486,
				outcome: "succeeded",
				mtimeEpochMs: oldMs(19),
			});
			await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-cp-in-flight",
				runtimePort: 3487,
				outcome: "in_flight",
				checkpointDestination: join(cpOwner.executionDirectory, "preserved-runtime-state", "config.json"),
				checkpointReusedFrom: cpOwner.executionDirectory,
				mtimeEpochMs: oldMs(15),
			});

			// 3. Repair continuation chain (root -> failed -> in-flight repair)
			const repairRoot = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-repair-root",
				runtimePort: 3488,
				outcome: "failed",
				mtimeEpochMs: oldMs(18),
			});
			const repairFailed = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-repair-failed",
				runtimePort: 3488,
				outcome: "failed",
				mtimeEpochMs: oldMs(17),
			});
			await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-repair-active",
				runtimePort: 3489,
				outcome: "in_flight",
				repairContinuation: {
					rootExecutionDirectory: repairRoot.executionDirectory,
					failedExecutionDirectory: repairFailed.executionDirectory,
				},
				mtimeEpochMs: oldMs(16),
			});

			// 4. Target stage recovery budget with active blockingFailure
			const budgetBlocked = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-budget-blocked",
				outcome: "failed",
				mtimeEpochMs: oldMs(14),
			});
			await writeJson(join(runtimeHome, "local-deployment-target-stage-recovery-budgets", "budget-1.json"), {
				blockingFailure: {
					originalErrorReference: join(
						budgetBlocked.executionDirectory,
						"stage-failure-originals",
						"state_preservation",
						"attempt-1.json",
					),
				},
				attempts: [{ executionDirectory: budgetBlocked.executionDirectory }],
			});

			// 5. Unknown-target execution (no frozen request or manifest) -> protected fail-closed
			const unknownTargetDir = join(executionsRoot, "exec-unknown-target");
			await writeJson(join(unknownTargetDir, "owned-command-business-result.json"), {
				disposition: "agent_review_ready",
				deploymentExecutionId: "unknown-1",
				analysis: { deploymentOutcome: "succeeded" },
			});
			await setFileMtime(join(unknownTargetDir, "owned-command-business-result.json"), oldMs(13));
			await setFileMtime(unknownTargetDir, oldMs(13));

			const result = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 24,
				apply: true,
				nowEpochMs: now,
			});
			expect(result.ok).toBe(true);
			expect(result.deletedExecutions).toEqual([]);
			const protectedMap = new Map(
				result.protectedExecutions.map((item) => [item.executionDirectory, item.protectionReasons]),
			);
			expect(protectedMap.get(v1Kept.executionDirectory)).toContain("retention_keep_recent_succeeded");
			expect(protectedMap.get(v1Owner.executionDirectory)).toContain(
				"referenced_by_protected_execution_backup_chain",
			);
			expect(protectedMap.get(cpOwner.executionDirectory)).toContain(
				"referenced_by_protected_execution_backup_chain",
			);
			expect(protectedMap.get(repairRoot.executionDirectory)).toContain("referenced_by_repair_continuation");
			expect(protectedMap.get(repairFailed.executionDirectory)).toContain("referenced_by_repair_continuation");
			expect(protectedMap.get(budgetBlocked.executionDirectory)).toContain(
				"target_stage_recovery_budget_blocking_failure",
			);
			expect(protectedMap.get(unknownTargetDir)).toContain("unknown_target_fail_closed");
		});

		it("decouples deployment ordering from post-hoc cleanup writes and handles rolled_back finishedOutcome", async () => {
			const root = await createTempRoot();
			const executionsRoot = join(root, "executions");
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(executionsRoot, { recursive: true });
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const now = Date.UTC(2026, 11, 7, 12, 0, 0);
			const oldMs = (daysAgo: number) => now - daysAgo * 24 * 3_600_000;

			const olderExec = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-older-cleaned",
				outcome: "succeeded",
				withCandidateNodeModules: true,
				deployedAtIso: new Date(oldMs(30)).toISOString(),
				mtimeEpochMs: oldMs(30),
			});
			const newerExec = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-newer-real",
				outcome: "succeeded",
				deployedAtIso: new Date(oldMs(2)).toISOString(),
				mtimeEpochMs: oldMs(2),
			});
			const rolledBack = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-rolled-back",
				outcome: "succeeded",
				manifestFinishedOutcome: "rolled_back",
				deployedAtIso: new Date(oldMs(1)).toISOString(),
				mtimeEpochMs: oldMs(1),
			});

			// Clean node_modules on the 30-day-old execution (touches dir mtime to "now")!
			const cleaned = await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(olderExec.executionDirectory, {
				trigger: "manual_cli",
			});
			expect(cleaned.status).toBe("cleaned");

			const preview = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 24,
				apply: false,
				nowEpochMs: now,
			});
			expect(preview.ok).toBe(true);
			// newerExec must win keepRecentSucceeded=1, NOT olderExec or rolledBack!
			expect(preview.protectedExecutions.map((item) => item.executionDirectory)).toEqual([
				newerExec.executionDirectory,
			]);
			expect(preview.prunableExecutions.map((item) => item.executionDirectory).sort()).toEqual(
				[olderExec.executionDirectory, rolledBack.executionDirectory].sort(),
			);
		});

		it("fails closed when target baseline index or protected receipt (including empty {}) is corrupt", async () => {
			const root = await createTempRoot();
			const executionsRoot = join(root, "executions");
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(executionsRoot, { recursive: true });
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const now = Date.UTC(2026, 11, 7, 12, 0, 0);
			const old1 = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-old-1",
				outcome: "succeeded",
				mtimeEpochMs: now - 10 * 24 * 3_600_000,
			});
			const keptNew = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-new-1",
				outcome: "succeeded",
				mtimeEpochMs: now - 2 * 24 * 3_600_000,
			});
			// Write structurally empty {} receipt on kept execution -> MUST fail closed!
			await writeJson(join(keptNew.executionDirectory, "runtime-state-backup-receipt.json"), {});

			const blockedEmptyReceipt = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 0,
				apply: true,
				nowEpochMs: now,
			});
			expect(blockedEmptyReceipt.ok).toBe(false);
			expect(blockedEmptyReceipt.applied).toBe(false);
			expect(blockedEmptyReceipt.deletedExecutions).toEqual([]);
			expect(existsSync(old1.executionDirectory)).toBe(true);

			// Restore valid receipt, then corrupt baseline index -> MUST also fail closed!
			await rm(join(keptNew.executionDirectory, "runtime-state-backup-receipt.json"));
			const baselinesDir = join(executionsRoot, TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME);
			await mkdir(baselinesDir, { recursive: true });
			await writeFile(join(baselinesDir, "corrupt-baseline.json"), "{not-json", "utf8");

			const blockedCorruptBaseline = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 0,
				apply: true,
				nowEpochMs: now,
			});
			expect(blockedCorruptBaseline.ok).toBe(false);
			expect(blockedCorruptBaseline.deletedExecutions).toEqual([]);
			expect(existsSync(old1.executionDirectory)).toBe(true);
		});

		it("serializes prune --apply with concurrent writeTargetVerifiedBackupBaseline via coordination lock", async () => {
			const root = await createTempRoot();
			const executionsRoot = join(root, "executions");
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(executionsRoot, { recursive: true });
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const now = Date.UTC(2026, 11, 7, 12, 0, 0);
			const oldOwner = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-race-owner",
				outcome: "succeeded",
				mtimeEpochMs: now - 10 * 24 * 3_600_000,
			});
			const newest = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-race-newest",
				outcome: "succeeded",
				mtimeEpochMs: now - 2 * 24 * 3_600_000,
			});

			// Hold coordination lock, start prune --apply (waits on lock), write baseline referencing oldOwner, release lock.
			const coordLock = resolveTargetBackupBaselinesCoordinationLockPath(executionsRoot);
			const release = await lockedFileSystem.acquireLock({ path: coordLock });
			const prunePromise = pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 24,
				apply: true,
				nowEpochMs: now,
			});
			// Write baseline while holding lock (manually write file matching schema to avoid re-entrant deadlock)
			const baselinesDir = join(executionsRoot, TARGET_VERIFIED_BACKUP_BASELINES_DIRECTORY_NAME);
			await mkdir(baselinesDir, { recursive: true });
			await writeJson(join(baselinesDir, "target-1.json"), {
				schemaVersion: 1,
				runtimeHomeDirectoryPath: runtimeHome,
				runtimeHost: "127.0.0.1",
				runtimePort: 3484,
				executionId: newest.executionId,
				executionDirectory: newest.executionDirectory,
				referencedBackupOwnerDirectories: [oldOwner.executionDirectory],
				recordedAtEpochMs: now - 2 * 24 * 3_600_000,
			});
			await release();

			const result = await prunePromise;
			expect(result.ok).toBe(true);
			expect(result.deletedExecutions).toEqual([]);
			expect(existsSync(oldOwner.executionDirectory)).toBe(true);
		});

		it("handles fix-review regressions: reverse race baseline refusal, corrupt repair file fail-closed, outer finishedOutcome, and orphaned trash drain", async () => {
			const root = await createTempRoot();
			const executionsRoot = join(root, "executions");
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(executionsRoot, { recursive: true });
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const now = Date.UTC(2026, 11, 7, 12, 0, 0);
			const oldMs = (daysAgo: number) => now - daysAgo * 24 * 3_600_000;

			// 1. Reverse race: if prune already deleted an old owner, writeTargetVerifiedBackupBaseline refuses to write a dangling baseline!
			const deletedOwnerPath = join(executionsRoot, "exec-already-pruned");
			const currentExec = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-current-valid",
				outcome: "succeeded",
				mtimeEpochMs: oldMs(2),
			});
			const writtenBaseline = await writeTargetVerifiedBackupBaseline({
				executionDirectory: currentExec.executionDirectory,
				runtimeHomeDirectoryPath: runtimeHome,
				runtimeHost: "127.0.0.1",
				runtimePort: 3484,
				executionId: currentExec.executionId,
				referencedBackupOwnerDirectories: [deletedOwnerPath],
				recordedAtEpochMs: oldMs(2),
			});
			expect(writtenBaseline).toBeNull();

			// 2. Production outer-level finishedOutcome="rolled_back" without business result is classified as failed & prunable!
			const rolledBackNoBusinessResult = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-outer-rolled-back",
				outcome: "in_flight",
				manifestFinishedOutcome: "rolled_back",
				mtimeEpochMs: oldMs(5),
			});

			// 3. Crash-orphaned .prune-trash-* directory is drained on next --apply!
			const orphanedTrashDir = join(executionsRoot, ".prune-trash-orphaned-1234");
			await mkdir(join(orphanedTrashDir, "stale-exec"), { recursive: true });
			await writeFile(join(orphanedTrashDir, "stale-exec", "blob.bin"), "x".repeat(8192), "utf8");

			const cleanedResult = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 24,
				apply: true,
				nowEpochMs: now,
			});
			expect(cleanedResult.ok).toBe(true);
			expect(cleanedResult.deletedExecutions.map((item) => item.executionDirectory)).toEqual([
				rolledBackNoBusinessResult.executionDirectory,
			]);
			expect(existsSync(rolledBackNoBusinessResult.executionDirectory)).toBe(false);
			expect(existsSync(orphanedTrashDir)).toBe(false);
			expect(cleanedResult.reclaimedBytes).toBeGreaterThanOrEqual(8192);

			// 4. Corrupt deployment-repair-continuation.json MUST block prune completely so referenced failed originals cannot be deleted!
			const oldFailed = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-failed-for-corrupt-repair",
				runtimePort: 3490,
				outcome: "failed",
				mtimeEpochMs: oldMs(10),
			});
			const corruptRepairExec = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				dirName: "exec-corrupt-repair-holder",
				runtimePort: 3491,
				outcome: "in_flight",
				mtimeEpochMs: oldMs(3),
			});
			await writeFile(
				join(corruptRepairExec.executionDirectory, "deployment-repair-continuation.json"),
				"{truncated",
				"utf8",
			);

			const blockedByCorruptRepair = await pruneLocalDeploymentExecutions({
				executionsRoot,
				keepRecentSucceeded: 1,
				keepRecentFailed: 0,
				minAgeHours: 0,
				apply: true,
				nowEpochMs: now,
			});
			expect(blockedByCorruptRepair.ok).toBe(false);
			expect(blockedByCorruptRepair.applied).toBe(false);
			expect(blockedByCorruptRepair.blockedReasons.some((reason) => reason.includes("修复接续原件损坏"))).toBe(true);
			expect(existsSync(oldFailed.executionDirectory)).toBe(true);
		});

		it("surgically removes only the deleted execution candidate worktree registration without touching unrelated moved worktrees", async () => {
			const fixture = createIsolatedGitTestWorkspaceFixture();
			try {
				const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "source-repo" });
				await writeFile(join(repo.repositoryPath, "README.md"), "hello\n", "utf8");
				repo.commitAllRepositoryFilesAtDate({
					message: "initial",
					authorAndCommitterIsoDate: "2026-12-01T00:00:00Z",
				});

				// Create an unrelated task worktree and temporarily move it aside!
				const { worktreePath: unrelatedWorktree } = repo.createLinkedWorktree({
					worktreeDirectoryName: "unrelated-task-wt",
					branchName: "unrelated-task",
				});
				const movedAsidePath = `${unrelatedWorktree}.temporarily-moved`;
				await rename(unrelatedWorktree, movedAsidePath);

				const executionsRoot = join(fixture.fixtureRootDirectoryPath, "executions");
				const runtimeHome = join(fixture.fixtureRootDirectoryPath, "runtime-home");
				await mkdir(executionsRoot, { recursive: true });
				await mkdir(runtimeHome, { recursive: true });

				const now = Date.UTC(2026, 11, 7, 12, 0, 0);
				const oldExec = await createExecutionFixture({
					executionsRoot,
					runtimeHome,
					sourceCheckoutPath: repo.repositoryPath,
					dirName: "exec-with-wt",
					outcome: "succeeded",
					mtimeEpochMs: now - 5 * 24 * 3_600_000,
				});
				await createExecutionFixture({
					executionsRoot,
					runtimeHome,
					sourceCheckoutPath: repo.repositoryPath,
					dirName: "exec-keep-newest",
					outcome: "succeeded",
					mtimeEpochMs: now - 2 * 24 * 3_600_000,
				});

				const { worktreePath: candidateWorktreePath } = repo.createLinkedWorktree({
					worktreeDirectoryName: "candidate-source-checkout",
					branchName: "candidate-wt",
					isolatedWorktreeParentDirectoryPath: oldExec.executionDirectory,
				});
				await setFileMtime(oldExec.executionDirectory, now - 5 * 24 * 3_600_000);
				expect(repo.runGit(["worktree", "list"]).stdout).toContain(candidateWorktreePath);
				expect(repo.runGit(["worktree", "list"]).stdout).toContain(unrelatedWorktree);

				const result = await pruneLocalDeploymentExecutions({
					executionsRoot,
					keepRecentSucceeded: 1,
					keepRecentFailed: 0,
					minAgeHours: 24,
					apply: true,
					nowEpochMs: now,
				});
				expect(result.ok).toBe(true);
				expect(result.deletedExecutions.map((item) => item.executionDirectory)).toEqual([
					oldExec.executionDirectory,
				]);
				expect(result.prunedGitWorktreeRepos).toContain(repo.repositoryPath);

				const remainingWorktrees = repo.runGit(["worktree", "list"]).stdout;
				expect(remainingWorktrees).not.toContain(candidateWorktreePath);
				// Unrelated temporarily-moved worktree MUST still be registered!
				expect(remainingWorktrees).toContain(unrelatedWorktree);
				await rename(movedAsidePath, unrelatedWorktree);
			} finally {
				fixture.cleanup();
			}
		});

		it("exposes cleanup-candidate-node-modules and prune-executions via CLI and rejects empty --min-age-hours", async () => {
			const root = await createTempRoot();
			const executionsRoot = join(root, "executions");
			const runtimeHome = join(root, "runtime-home");
			const repoDir = join(root, "repo");
			await mkdir(executionsRoot, { recursive: true });
			await mkdir(runtimeHome, { recursive: true });
			await mkdir(repoDir, { recursive: true });

			const oldExec = await createExecutionFixture({
				executionsRoot,
				runtimeHome,
				sourceCheckoutPath: repoDir,
				sourceValidationProfile: "full_before_publication",
				dirName: "cli-exec-1",
				outcome: "succeeded",
				withCandidateNodeModules: true,
			});

			const originalWrite = process.stdout.write.bind(process.stdout);
			const chunks: string[] = [];
			process.stdout.write = ((chunk: string | Uint8Array) => {
				chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
				return true;
			}) as typeof process.stdout.write;
			const previousExitCode = process.exitCode;
			try {
				const program = createLocalDeploymentExecutionCommandLineProgram();
				program.exitOverride();
				await program.parseAsync([
					"node",
					"local-deployment-execution",
					"cleanup-candidate-node-modules",
					"--execution-directory",
					oldExec.executionDirectory,
				]);
				const cleanupOutput = JSON.parse(chunks.join("")) as { status: string };
				expect(cleanupOutput.status).toBe("cleaned");

				chunks.length = 0;
				await program.parseAsync([
					"node",
					"local-deployment-execution",
					"prune-executions",
					"--executions-root",
					executionsRoot,
					"--keep-recent-succeeded",
					"1",
				]);
				const pruneOutput = JSON.parse(chunks.join("")) as { ok: boolean; applied: boolean };
				expect(pruneOutput.ok).toBe(true);
				expect(pruneOutput.applied).toBe(false);

				await expect(
					program.parseAsync([
						"node",
						"local-deployment-execution",
						"prune-executions",
						"--executions-root",
						executionsRoot,
						"--min-age-hours",
						"",
					]),
				).rejects.toThrow("--min-age-hours");
			} finally {
				process.stdout.write = originalWrite;
				process.exitCode = previousExitCode;
			}
		});
	});
});
