import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveGitCommonDirectory } from "../validation-cache/shared-validation-receipt-store";
import {
	readPersistedProvenanceSnapshotStrict,
	triageAndAttributeMainlineFailure,
} from "./mainline-failure-triage-and-attribution";
import {
	type MainlineTrainStageExecutor,
	type RunMainlineTestTrainResult,
	runMainlineTestTrain,
} from "./mainline-test-train-runner";
import { assessTrainFailure } from "./train-failure-assessment";

import { createReadOnlyLocalTaskContextResolver, resolveCanonicalKanbanWorkspace } from "./train-workspace";

export {
	type CanonicalWorkspaceResolution,
	createReadOnlyLocalTaskContextResolver,
	resolveCanonicalKanbanWorkspace,
} from "./train-workspace";
export interface AutoTriageSummary {
	reportPath: string;
	remediationAction: string;
	remediationReason: string;
}

export interface RunMainlineTestTrainWithAutoTriageOptions {
	repositoryPath: string;
	baseRef: string;
	/** 精确验证 baseRef 链上的某个提交；缺省验证 baseRef 最新提交。 */
	targetCommitRef?: string;
	rerunRootTests?: boolean;
	deploymentCandidateCheckoutPath?: string;
	workspaceId?: string | null;
	autoTriage?: boolean;
	automatic?: boolean;
	ordinaryIntervalMinutes?: number;
	retryTarget?: string;
	resourcePriority?: "normal" | "train_recovery";
	onLockAcquiredTargetResolved?: (context: {
		runId: string;
		targetCommitSha: string;
		targetTreeOid: string;
		rootEnvironmentKeySha256: string;
		webEnvironmentKeySha256: string;
	}) => Promise<{ proceed?: boolean } | undefined> | { proceed?: boolean } | undefined;
	stateRootDirectory?: string;
	receiptStoreRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	stageExecutor?: MainlineTrainStageExecutor;
}

export interface RunMainlineTestTrainWithAutoTriageOutput {
	result: RunMainlineTestTrainResult;
	triage: AutoTriageSummary | null;
}

export function readLocalPersistentKanbanInstanceId(env: NodeJS.ProcessEnv = process.env): string | null {
	const home = env.HOME?.trim() || homedir();
	const identityPath = join(
		resolve(home),
		".cline",
		"kanban",
		"peer-kanban-instance-access",
		"persistent-kanban-instance-identity.json",
	);
	if (!existsSync(identityPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(identityPath, "utf8")) as {
			identity?: { persistentKanbanInstanceId?: string };
		};
		const id = parsed?.identity?.persistentKanbanInstanceId;
		return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
	} catch {
		return null;
	}
}

/**
 * 供 scripts/run-mainline-test-train.ts 与防抖触发器共用的列车执行入口：
 * 完整保留工作区解析、fail-closed Stop 核验与 onFailureInsideLock（2/2 排抖 + 多源归因 + 选项 A）。
 */
export async function runMainlineTestTrainWithAutoTriage(
	options: RunMainlineTestTrainWithAutoTriageOptions,
): Promise<RunMainlineTestTrainWithAutoTriageOutput> {
	const env = options.env ?? process.env;
	const repoRoot = resolve(options.repositoryPath);
	const gitCommonDirectory = resolveGitCommonDirectory(repoRoot, env);
	const workspaceResolution = await resolveCanonicalKanbanWorkspace(
		repoRoot,
		gitCommonDirectory,
		options.workspaceId ?? null,
	);
	const workspace = workspaceResolution.status === "found" ? workspaceResolution.workspace : null;
	const currentInstanceId = readLocalPersistentKanbanInstanceId(env);
	const provenanceResult = workspace
		? await readPersistedProvenanceSnapshotStrict(
				join(workspace.statePath, "task-commit-integration-provenance.json"),
			)
		: { status: "missing" as const };
	const provenance = provenanceResult.status === "loaded" ? provenanceResult.provenance : null;
	const workspaceStateUnavailableReason =
		workspaceResolution.status === "error"
			? workspaceResolution.errorMessage
			: provenanceResult.status === "corrupted"
				? provenanceResult.errorMessage
				: null;

	const autoTriage = options.autoTriage ?? true;
	let triageOutput: AutoTriageSummary | null = null;

	const result = await runMainlineTestTrain({
		repositoryPath: repoRoot,
		baseRef: options.baseRef,
		targetCommitRef: options.targetCommitRef,
		rerunRootTests: options.rerunRootTests,
		deploymentCandidateCheckoutPath: options.deploymentCandidateCheckoutPath,
		resourcePriority: options.resourcePriority,
		automatic: options.automatic,
		ordinaryIntervalMinutes: options.ordinaryIntervalMinutes,
		retryTarget: options.retryTarget,
		onLockAcquiredTargetResolved: options.onLockAcquiredTargetResolved,
		stateRootDirectory: options.stateRootDirectory,
		receiptStoreRootDirectory: options.receiptStoreRootDirectory,
		env,
		stageExecutor: options.stageExecutor,
		onFailureInsideLock: autoTriage
			? async ({ runRecord, isolatedWorktreePath }) => {
					const triageResult = await triageAndAttributeMainlineFailure({
						observedTrainId: runRecord.runId,
						repositoryPath: repoRoot,
						isolatedWorktreePath,
						runRecord,
						provenance,
						resolveLocalTaskContext: createReadOnlyLocalTaskContextResolver(workspaceResolution),
						currentInstanceId,
						currentWorkspaceId: workspace?.workspaceId ?? null,
						workspaceStateUnavailableReason,
						stateRootDirectory: options.stateRootDirectory,
						env,
					});
					triageOutput = {
						reportPath: triageResult.reportPath,
						remediationAction: triageResult.report.remediationAction,
						remediationReason: triageResult.report.remediationReason,
					};
					return triageResult.reportPath;
				}
			: undefined,
	});

	if (autoTriage && result.outcome === "failed" && !result.superseded && !options.stageExecutor) {
		await assessTrainFailure({
			repositoryPath: repoRoot,
			runRecord: result.runRecord,
			env,
			stateRootDirectory: options.stateRootDirectory,
			completeCoverage: result.completeCoverage,
			webEnvironmentKeySha256: result.webEnvironmentKeySha256,
		}).catch(() => null);
	}
	return {
		result,
		triage: triageOutput,
	};
}
