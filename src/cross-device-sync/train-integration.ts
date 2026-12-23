// 测试列车与跨设备协调的衔接：判绿后发布绿水位与 deploy-ready、解决已被覆盖的认领；派修复前做跨设备认领，
// 认领后在私有协调仓开失败记录 issue。
//
// 仓库没有配置协调远端时全部直接返回「未配置」，不写本机 notes、不联网（单设备与测试仓库行为不变）。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readMainlineTrainWatermarks } from "../mainline-test-train/mainline-test-train-watermark-store";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { createGitHubCliJsonOutputEnvironment } from "../workspace/git-private-backup-mirror";
import { readCrossDeviceSyncConfig } from "./config";
import { isCoordinationPilot, readConfigurationPolicy } from "./configuration-policy";
import {
	claimRedCommit,
	type DeployReadyComputation,
	isCommitInPublicBase,
	type MonotonicPublishResult,
	publishGreenWatermark,
	type RedClaimResult,
	readTrackedDeployReady,
	recomputeAndPublishDeployReady,
	resolveRedClaimsCoveredByGreen,
	resolveVerifiedCoordinationGitHubSlug,
	updateRedClaimIssueUrl,
} from "./coordination";
import { writeGreenAttestation } from "./deploy-impact";
import { isAncestor, resolveRepositoryGitIdentity } from "./git-refs";
import { GREEN_ATTESTATION_NOTES_REF, syncNotesWithCoordinationRemote } from "./notes";
import { requirePublicCommitIfEnabled } from "./public-first";
import {
	attachStrictGreenProof,
	republishStrictGreenProof,
	type StrictTrainEvidence,
	stageStrictGreenProof,
} from "./train-proofs";

export {
	type ConditionalTrainDecision,
	publishConditionalTrainDecision,
	readVerifiedConditionalTrainDecision,
	readVerifiedRemoteTrainGreen,
} from "./train-proofs";

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 20_000;

export interface LocalInstanceIdentity {
	instanceId: string;
	displayName: string | null;
}

/** 本机持久实例身份；从未生成过时为 null（此时不参与跨设备认领）。 */
export async function readLocalInstanceIdentity(): Promise<LocalInstanceIdentity | null> {
	const identity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(() => null);
	if (!identity) return null;
	return { instanceId: identity.persistentKanbanInstanceId, displayName: identity.displayName ?? null };
}

export type TrainGreenPublication =
	| { outcome: "invalid_evidence" }
	| { outcome: "public_base_unverified" }
	| { outcome: "not_configured" }
	| {
			outcome: "attempted";
			attestationNotes: { outcome: string; detail: string | null };
			green: MonotonicPublishResult;
			deployReady: DeployReadyComputation;
			resolvedRedClaims: string[];
	  };

/**
 * 列车在某平台判绿后调用：写判绿证明、推绿水位（仅当提交已进入远端 base）、重算 deploy-ready、
 * 解决同一平台上被覆盖的认领。不抛出。
 */
export async function publishTrainGreenAcrossDevices(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	commitOid: string;
	trainRunId: string | null;
	verifiedAtIso: string;
	strictEvidence?: StrictTrainEvidence;
}): Promise<TrainGreenPublication> {
	if (!(await readCrossDeviceSyncConfig(input.repoPath)).coordinationRemote) return { outcome: "not_configured" };
	const identity = await readLocalInstanceIdentity();
	const proof = await stageStrictGreenProof(input, identity?.instanceId ?? null).catch(() => null);
	if (input.strictEvidence && !proof) return { outcome: "invalid_evidence" };
	try {
		await requirePublicCommitIfEnabled(input.repoPath, input.commitOid, input.baseRef);
		if (!(await isCommitInPublicBase(input.repoPath, input.baseRef, input.commitOid)))
			return { outcome: "public_base_unverified" };
	} catch {
		return { outcome: "public_base_unverified" };
	}
	let attestationNotes: { outcome: string; detail: string | null };
	try {
		await writeGreenAttestation({
			repoPath: input.repoPath,
			commitOid: input.commitOid,
			attestation: {
				platformKey: input.platformKey,
				trainRunId: input.trainRunId,
				attestedByInstanceId: identity?.instanceId ?? null,
				verifiedAtIso: input.verifiedAtIso,
			},
		});
		if (proof) await attachStrictGreenProof(input.repoPath, proof);
		attestationNotes = await syncNotesWithCoordinationRemote({
			repoPath: input.repoPath,
			notesRef: GREEN_ATTESTATION_NOTES_REF,
			push: true,
		});
	} catch (error) {
		attestationNotes = { outcome: "unknown", detail: error instanceof Error ? error.message : String(error) };
	}
	const green = await publishGreenWatermark({
		repoPath: input.repoPath,
		baseRef: input.baseRef,
		platformKey: input.platformKey,
		commitOid: input.commitOid,
	});
	const deployReady = await recomputeAndPublishDeployReady({
		repoPath: input.repoPath,
		baseRef: input.baseRef,
		completedRunId: proof?.trainRunId,
		completedTarget: proof?.commitOid,
	});
	const resolvedRedClaims =
		green.outcome === "published" || green.outcome === "already_at_or_beyond"
			? await resolveRedClaimsCoveredByGreen({
					repoPath: input.repoPath,
					baseRef: input.baseRef,
					platformKey: input.platformKey,
					greenCommitSha: input.commitOid,
				}).catch(() => [])
			: [];
	return { outcome: "attempted", attestationNotes, green, deployReady, resolvedRedClaims };
}

export interface LocalTrainGreenRepublication {
	greenByPlatformKey: Record<string, MonotonicPublishResult["outcome"]>;
	/** 有已在远端的绿水位时重算的 deploy-ready 结果；没有时为 null。 */
	deployReady: MonotonicPublishResult | null;
}

/**
 * 补推本机测试列车记录的各平台绿水位（判绿时协调远端不可达、或提交当时还没进入远端 base 的情况），
 * 解决各平台已被覆盖的认领。候选生成仅在完整列车结束后触发。
 */
export async function republishLocalTrainGreenWatermarks(input: {
	repoPath: string;
	baseRef: string;
}): Promise<LocalTrainGreenRepublication> {
	const result: LocalTrainGreenRepublication = { greenByPlatformKey: {}, deployReady: null };
	const identity = await resolveRepositoryGitIdentity(input.repoPath);
	if (!identity) return result;
	const watermarks = await readMainlineTrainWatermarks({
		gitCommonDirectory: identity.commonDirectory,
		baseRef: input.baseRef,
	}).catch(() => null);
	const tracked = await readTrackedDeployReady(input.repoPath, input.baseRef);
	const coveredGreens: Array<{ platformKey: string; commitOid: string }> = [];
	for (const [platformKey, watermark] of Object.entries(watermarks?.watermarksByPlatform ?? {})) {
		if (!watermark) continue;
		const published = await publishGreenWatermark({
			repoPath: input.repoPath,
			baseRef: input.baseRef,
			platformKey,
			commitOid: watermark.lastGreenCommitSha,
		});
		result.greenByPlatformKey[platformKey] = published.outcome;
		if (published.outcome === "published" || published.outcome === "already_at_or_beyond") {
			const recovered = await republishStrictGreenProof({ ...input, platformKey }, watermark).catch(() => undefined);
			if (
				recovered?.trainEnvironmentKey &&
				(!tracked || !(await isAncestor(input.repoPath, recovered.commitOid, tracked)))
			) {
				result.deployReady = (
					await recomputeAndPublishDeployReady({
						...input,
						completedTarget: recovered.commitOid,
						completedRunId: recovered.trainRunId,
					})
				).publish;
			}
			coveredGreens.push({ platformKey, commitOid: watermark.lastGreenCommitSha });
		}
	}
	if (coveredGreens.length === 0) return result;
	// 周期恢复只补推已存在的绿水位与证明，不从旧水位生成新部署目标。
	for (const green of coveredGreens) {
		await resolveRedClaimsCoveredByGreen({
			repoPath: input.repoPath,
			baseRef: input.baseRef,
			platformKey: green.platformKey,
			greenCommitSha: green.commitOid,
		}).catch(() => []);
	}
	return result;
}

export type RemediationClaimGate =
	| { decision: "proceed"; claim: RedClaimResult | null; note: string }
	| { decision: "defer"; claim: RedClaimResult; note: string };

/**
 * 派修复前的跨设备认领门（按平台区分）：
 * - 显式要求跨机协调时只凭有效认领派修，其他项目保留原单机退化策略；
 * - 本机认领成功或本来就由本机持有（续租）：放行；
 * - 他人持有且在租约内：延后；
 * - 已配置协调远端时，认领未知只延后本次派修；超时不授予执行资格。
 */
export async function evaluateRemediationClaimGate(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	redCommitSha: string;
	previousUnknownDeferrals: number;
	/** 兼容旧调用方，重试次数不授予派修资格。 */
	maxUnknownDeferrals?: number;
}): Promise<RemediationClaimGate> {
	const deferred = (reason: string): RemediationClaimGate => ({
		decision: "defer",
		claim: { outcome: "unknown", reason },
		note: reason,
	});
	const policy = await readConfigurationPolicy(input.repoPath).catch(() => false as const);
	if (policy === false) return deferred("无法核验本机项目配置，仅暂停自动派修");
	const required = policy ? Boolean(policy.coordination) : await isCoordinationPilot(input.repoPath).catch(() => true);
	if (!(await readCrossDeviceSyncConfig(input.repoPath)).coordinationRemote) {
		if (required) return deferred("缺少必需的协调远端，仅暂停自动派修");
		return { decision: "proceed", claim: null, note: "未配置协调远端，按单设备处理" };
	}
	const identity = await readLocalInstanceIdentity();
	if (!identity) return deferred("缺少持久实例身份，仅暂停自动派修");

	const claim = await claimRedCommit({
		repoPath: input.repoPath,
		baseRef: input.baseRef,
		platformKey: input.platformKey,
		redCommitSha: input.redCommitSha,
		holderInstanceId: identity.instanceId,
		holderDisplayName: identity.displayName,
	});
	if (claim.outcome === "claimed" || claim.outcome === "already_held_by_self") {
		return {
			decision: "proceed",
			claim,
			note: `本机持有 ${input.platformKey} 上红提交 ${input.redCommitSha} 的认领`,
		};
	}
	if (claim.outcome === "held_by_other") {
		const holder = claim.claim.holderDisplayName ?? claim.claim.holderInstanceId;
		return {
			decision: "defer",
			claim,
			note: `${input.platformKey} 上红提交 ${input.redCommitSha} 已由 ${holder} 认领修复，租约至 ${new Date(claim.claim.leaseExpiresAtEpochMs).toISOString()}`,
		};
	}
	return { decision: "defer", claim, note: `认领状态未知，先延后：${claim.reason}` };
}

/** 本机持有的认领还没有失败记录 issue 时为 true（新认领或续租后补开）。 */
export function shouldOpenFailureIssueForClaim(claim: RedClaimResult | null): boolean {
	return (claim?.outcome === "claimed" || claim?.outcome === "already_held_by_self") && claim.claim.issueUrl === null;
}

/**
 * 本机认领后，在私有协调仓开一条失败记录 issue，并把链接写回认领。尽力而为：失败返回 null。
 * 仓库 slug 只取经可见性核验的私有 GitHub 仓（fetch 与 push 地址一致），绝不按未核验的地址发帖。
 */
export async function openFailureIssueForClaimedRedCommit(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	redCommitSha: string;
	holderInstanceId: string;
	title: string;
	body: string;
}): Promise<string | null> {
	try {
		const slug = await resolveVerifiedCoordinationGitHubSlug(input.repoPath);
		if (!slug) return null;
		const { stdout } = await execFileAsync(
			"gh",
			["issue", "create", "--repo", slug, "--title", input.title, "--body", input.body],
			{ encoding: "utf8", timeout: GH_TIMEOUT_MS, env: createGitHubCliJsonOutputEnvironment(process.env) },
		);
		const issueUrl = stdout.trim().split("\n").pop()?.trim() ?? "";
		if (!/^https:\/\/github\.com\/.+\/issues\/\d+$/u.test(issueUrl)) return null;
		await updateRedClaimIssueUrl({
			repoPath: input.repoPath,
			baseRef: input.baseRef,
			platformKey: input.platformKey,
			redCommitSha: input.redCommitSha,
			holderInstanceId: input.holderInstanceId,
			issueUrl,
		});
		return issueUrl;
	} catch {
		return null;
	}
}
