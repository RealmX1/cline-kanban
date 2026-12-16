// 红灯归因用到的部署影响声明（git notes）：读取、据此认定本机责任任务、落盘为归因报告的附属文件。
//
// 归因报告是各工作树共用的 v1 严格格式，旧工作树遇到新增字段会整份拒读，所以声明证据单独写一个附属文件，
// 读不到时当作没有声明处理。

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { readCrossDeviceSyncConfig } from "../cross-device-sync/config";
import { deployImpactCategorySchema, readDeployImpactDeclarations } from "../cross-device-sync/deploy-impact";
import {
	DEPLOY_IMPACT_NOTES_REF,
	fetchNotesToTrackingRef,
	listAnnotatedCommitOids,
	toRemoteTrackingNotesRef,
} from "../cross-device-sync/notes";
import { runGit, writeJsonAtomically } from "../validation-cache/validation-cache-io";
import type { CommitOwnerAttribution } from "./mainline-failure-triage-and-attribution";

export const TRIAGE_DEPLOY_IMPACT_EVIDENCE_SCHEMA_VERSION = 1 as const;

const deployImpactEvidenceSchema = z.object({
	schemaVersion: z.literal(TRIAGE_DEPLOY_IMPACT_EVIDENCE_SCHEMA_VERSION),
	declarations: z.array(
		z.object({
			commitSha: z.string().min(1),
			categories: z.array(deployImpactCategorySchema).min(1),
			otherDescription: z.string().nullable(),
			reason: z.string().nullable(),
			declaredByInstanceId: z.string().nullable(),
			declaredByWorkspaceId: z.string().nullable(),
			declaredByTaskId: z.string().nullable(),
		}),
	),
	/** 带入的非合并提交里，没有任何声明的数量。 */
	undeclaredCommitCount: z.number().int().nonnegative(),
	/** 声明可能没读全的原因；非空时这些声明只能作线索。 */
	incompleteReason: z.string().nullable(),
});
export type DeployImpactEvidence = z.infer<typeof deployImpactEvidenceSchema>;

/** 单个落地提交最多查多少个带入的提交，防止异常大的合并拖慢归因。 */
const MAX_COMMITS_INSPECTED_FOR_DEPLOY_IMPACT_DECLARATIONS = 200;

/**
 * 读取首坏提交带入的全部提交上的部署影响声明。
 * 首坏提交沿第一父链二分得到，常是落地合并，声明则写在任务自己的提交上，所以要查 `<坏提交>^1..<坏提交>`。
 * 配置了协调远端时先取一次最新 notes，只写跟踪 ref、不动本机 notes。
 * 声明只是附加证据：读取失败时记下原因返回，不打断归因。
 */
export async function collectDeployImpactEvidenceIntroducedByCommit(options: {
	repositoryPath: string;
	commitSha: string;
	maxInspectedCommits?: number;
	env?: NodeJS.ProcessEnv;
}): Promise<DeployImpactEvidence> {
	const maxInspectedCommits = options.maxInspectedCommits ?? MAX_COMMITS_INSPECTED_FOR_DEPLOY_IMPACT_DECLARATIONS;
	const evidence: DeployImpactEvidence = {
		schemaVersion: TRIAGE_DEPLOY_IMPACT_EVIDENCE_SCHEMA_VERSION,
		declarations: [],
		undeclaredCommitCount: 0,
		incompleteReason: null,
	};
	try {
		const notesRefs = [DEPLOY_IMPACT_NOTES_REF];
		if ((await readCrossDeviceSyncConfig(options.repositoryPath)).coordinationRemote) {
			notesRefs.push(toRemoteTrackingNotesRef(DEPLOY_IMPACT_NOTES_REF));
			const fetchFailure = await fetchNotesToTrackingRef({
				repoPath: options.repositoryPath,
				notesRef: DEPLOY_IMPACT_NOTES_REF,
			});
			if (fetchFailure) evidence.incompleteReason = `未能取回其他设备的最新声明：${fetchFailure}`;
		}
		const [firstParentSha] = runGit(
			options.repositoryPath,
			["show", "-s", "--format=%P", options.commitSha],
			options.env,
		)
			.trim()
			.split(/\s+/u);
		const introducedCommits = runGit(
			options.repositoryPath,
			[
				"rev-list",
				"--parents",
				`--max-count=${maxInspectedCommits + 1}`,
				options.commitSha,
				...(firstParentSha ? [`^${firstParentSha}`] : []),
			],
			options.env,
		)
			.split("\n")
			.filter(Boolean)
			.map((line) => line.trim().split(/\s+/u));
		if (introducedCommits.length > maxInspectedCommits) {
			introducedCommits.length = maxInspectedCommits;
			evidence.incompleteReason = [
				evidence.incompleteReason,
				`首坏提交带入的提交超过 ${maxInspectedCommits} 个，只读取了最近的部分`,
			]
				.filter(Boolean)
				.join("；");
		}
		const annotatedCommitsByRef = new Map<string, Set<string>>();
		for (const notesRef of notesRefs) {
			annotatedCommitsByRef.set(notesRef, await listAnnotatedCommitOids(options.repositoryPath, notesRef));
		}
		for (const [commitSha = "", ...parentShas] of introducedCommits) {
			const seenDeclarations = new Set<string>();
			for (const [notesRef, annotatedCommits] of annotatedCommitsByRef) {
				if (!annotatedCommits.has(commitSha)) continue;
				for (const declaration of await readDeployImpactDeclarations(options.repositoryPath, commitSha, notesRef)) {
					const declarationKey = JSON.stringify(declaration);
					if (seenDeclarations.has(declarationKey)) continue;
					seenDeclarations.add(declarationKey);
					evidence.declarations.push({
						commitSha,
						categories: declaration.categories,
						otherDescription: declaration.otherDescription,
						reason: declaration.reason,
						declaredByInstanceId: declaration.declaredByInstanceId,
						declaredByWorkspaceId: declaration.declaredByWorkspaceId ?? null,
						declaredByTaskId: declaration.declaredByTaskId,
					});
				}
			}
			if (seenDeclarations.size === 0 && parentShas.length < 2) evidence.undeclaredCommitCount += 1;
		}
	} catch (error) {
		evidence.incompleteReason = `读取声明失败：${error instanceof Error ? error.message : String(error)}`;
	}
	return evidence;
}

/**
 * trailer 与本机 provenance 都认不出责任任务时，用声明补上。
 * 只在证据完整、带入的非合并提交都有声明、且全部指向本机实例与本工作区的同一个任务时采用；
 * 其余情形（别的设备、别的项目、混有未声明提交）只作线索，处置方式保持不变。
 */
export function attributeCommitByDeployImpactEvidence(
	attribution: CommitOwnerAttribution,
	evidence: DeployImpactEvidence,
	current: { instanceId?: string | null; workspaceId?: string | null },
): CommitOwnerAttribution {
	const { instanceId, workspaceId } = current;
	if (attribution.source !== "commit_only" || !instanceId || !workspaceId) return attribution;
	if (evidence.incompleteReason || evidence.undeclaredCommitCount > 0) return attribution;
	const taskId = evidence.declarations[0]?.declaredByTaskId;
	if (!taskId) return attribution;
	const allFromSameLocalTask = evidence.declarations.every(
		(item) =>
			item.declaredByTaskId === taskId &&
			item.declaredByInstanceId === instanceId &&
			item.declaredByWorkspaceId === workspaceId,
	);
	if (!allFromSameLocalTask) return attribution;
	return {
		...attribution,
		source: "local_task_provenance",
		attributedTaskId: taskId,
		attributedInstanceId: instanceId,
		attributedWorkspaceId: workspaceId,
		// 归因报告是冻结的 v1 严格格式，没有「按声明匹配」这一取值；具体依据在附属文件里。
		matchedBy: null,
	};
}

function getTriageDeployImpactEvidencePath(triageReportPath: string): string {
	return `${triageReportPath.replace(/\.triage\.json$/u, "")}.deploy-impact.json`;
}

export async function writeTriageDeployImpactEvidence(
	triageReportPath: string,
	evidence: DeployImpactEvidence,
): Promise<void> {
	await writeJsonAtomically(
		getTriageDeployImpactEvidencePath(triageReportPath),
		deployImpactEvidenceSchema.parse(evidence),
	);
}

/** 没有附属文件（旧报告）或格式不认识时返回 null。 */
export async function readTriageDeployImpactEvidence(
	triageReportPath: string,
	readText: (filePath: string) => Promise<string> = (filePath) => readFile(filePath, "utf8"),
): Promise<DeployImpactEvidence | null> {
	try {
		const parsed = deployImpactEvidenceSchema.safeParse(
			JSON.parse(await readText(getTriageDeployImpactEvidencePath(triageReportPath))),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
