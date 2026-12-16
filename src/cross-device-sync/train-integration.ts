// 测试列车与跨设备协调的衔接：判绿后发布绿水位与 deploy-ready、解决已被覆盖的认领；派修复前做跨设备认领，
// 认领成功后在私有协调仓开失败记录 issue。
//
// 仓库没有配置协调远端时全部直接返回「未配置」，不写本机 notes、不联网（单设备与测试仓库行为不变）。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	createGitHubCliJsonOutputEnvironment,
	parseGitHubRepositorySlugFromRemoteUrl,
} from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import {
	claimRedCommit,
	type DeployReadyComputation,
	type MonotonicPublishResult,
	publishGreenWatermark,
	type RedClaimResult,
	recomputeAndPublishDeployReady,
	resolveRedClaimsCoveredByGreen,
	resolveVerifiedCoordinationRemote,
	updateRedClaimIssueUrl,
} from "./coordination";
import { writeGreenAttestation } from "./deploy-impact";
import { GREEN_ATTESTATION_NOTES_REF, syncNotesWithCoordinationRemote } from "./notes";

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
	| { outcome: "not_configured" }
	| {
			outcome: "attempted";
			attestationNotes: { outcome: string; detail: string | null };
			green: MonotonicPublishResult;
			deployReady: DeployReadyComputation;
			resolvedRedClaims: string[];
	  };

/** 列车在某平台判绿后调用：写判绿证明、推绿水位、重算 deploy-ready、解决被覆盖的认领。不抛出。 */
export async function publishTrainGreenAcrossDevices(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	commitOid: string;
	trainRunId: string | null;
	verifiedAtIso: string;
	requiredPlatformKeys?: readonly string[];
}): Promise<TrainGreenPublication> {
	if (!(await readCrossDeviceSyncConfig(input.repoPath)).coordinationRemote) return { outcome: "not_configured" };
	const identity = await readLocalInstanceIdentity();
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
		requiredPlatformKeys: input.requiredPlatformKeys,
	});
	const resolvedRedClaims = await resolveRedClaimsCoveredByGreen({
		repoPath: input.repoPath,
		baseRef: input.baseRef,
		greenCommitSha: input.commitOid,
	}).catch(() => []);
	return { outcome: "attempted", attestationNotes, green, deployReady, resolvedRedClaims };
}

export type RemediationClaimGate =
	| { decision: "proceed"; claim: RedClaimResult | null; note: string }
	| { decision: "defer"; claim: RedClaimResult; note: string };

/**
 * 派修复前的跨设备认领门：
 * - 未配置协调远端或本机还没有实例身份：直接放行（单设备行为不变）；
 * - 本机认领成功或本来就由本机持有：放行；
 * - 他人持有且在租约内：延后；
 * - 协调远端不可达或门禁拒绝（状态未知）：由调用方按已延后次数决定，先延后、超过上限再放行。
 */
export async function evaluateRemediationClaimGate(input: {
	repoPath: string;
	baseRef: string;
	redCommitSha: string;
	previousUnknownDeferrals: number;
	maxUnknownDeferrals?: number;
}): Promise<RemediationClaimGate> {
	if (!(await readCrossDeviceSyncConfig(input.repoPath)).coordinationRemote) {
		return { decision: "proceed", claim: null, note: "未配置协调远端，按单设备处理" };
	}
	const identity = await readLocalInstanceIdentity();
	if (!identity) return { decision: "proceed", claim: null, note: "本机尚无持久实例身份，按单设备处理" };
	const claim = await claimRedCommit({
		repoPath: input.repoPath,
		baseRef: input.baseRef,
		redCommitSha: input.redCommitSha,
		holderInstanceId: identity.instanceId,
		holderDisplayName: identity.displayName,
	});
	if (claim.outcome === "claimed" || claim.outcome === "already_held_by_self") {
		return { decision: "proceed", claim, note: `本机已认领红提交 ${input.redCommitSha}` };
	}
	if (claim.outcome === "held_by_other") {
		const holder = claim.claim.holderDisplayName ?? claim.claim.holderInstanceId;
		return {
			decision: "defer",
			claim,
			note: `红提交 ${input.redCommitSha} 已由 ${holder} 认领修复，租约至 ${new Date(claim.claim.leaseExpiresAtEpochMs).toISOString()}`,
		};
	}
	const maxUnknownDeferrals = input.maxUnknownDeferrals ?? 2;
	if (input.previousUnknownDeferrals >= maxUnknownDeferrals) {
		return {
			decision: "proceed",
			claim,
			note: `认领状态连续未知 ${input.previousUnknownDeferrals} 次，按本机放行：${claim.reason}`,
		};
	}
	return { decision: "defer", claim, note: `认领状态未知，先延后：${claim.reason}` };
}

/**
 * 本机认领成功后，在私有协调仓开一条失败记录 issue，并把链接写回认领。尽力而为：失败返回 null。
 * 只在协调远端是 GitHub 私有仓库时进行。
 */
export async function openFailureIssueForClaimedRedCommit(input: {
	repoPath: string;
	baseRef: string;
	redCommitSha: string;
	title: string;
	body: string;
}): Promise<string | null> {
	try {
		const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
		const remoteUrl = await runGit(input.repoPath, ["remote", "get-url", "--", remote]);
		const slug = remoteUrl.ok ? parseGitHubRepositorySlugFromRemoteUrl(remoteUrl.stdout) : null;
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
			redCommitSha: input.redCommitSha,
			issueUrl,
		});
		return issueUrl;
	} catch {
		return null;
	}
}
