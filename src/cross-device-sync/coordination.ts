// 私有伴生仓上的跨设备协调 ref：绿水位、deploy-ready 与红灯认领。
//
// 远端布局（全部在私有协调远端上，权威只在那里）：
//   refs/kanban-coordination/<base>/green/<platformKey>   → 该平台最近判绿的 main 提交
//   refs/kanban-coordination/<base>/deploy-ready          → 各平台绿水位的共同祖先，部署信号
//   refs/kanban-coordination/<base>/red-claims/<redSha>   → 认领提交（树里只有 claim.json），父提交是上一任认领
// 本机只读副本 fetch 到 refs/kanban-coordination-remote/*。
//
// 每次写入都是对单个 ref 的 compare-and-swap（`--force-with-lease=<ref>:<预期旧值>`），并只做单调推进；
// 推送前一律经私有可见性门禁（fail-closed）。协调远端未配置、不可达或门禁拒绝时，结果是「未知」，调用方据此保守处理。

import { z } from "zod";
import { createGitProcessEnv } from "../core/git-process-env";
import {
	assertGitBackupTargetVisibilityAllowed,
	inspectGitBackupRemoteVisibility,
} from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import { createNonInteractiveGitEnv, isAncestor, isConcurrentRefUpdateRejection, readRefOid } from "./git-refs";

export const COORDINATION_REMOTE_REF_ROOT = "refs/kanban-coordination";
export const COORDINATION_LOCAL_TRACKING_REF_ROOT = "refs/kanban-coordination-remote";
const NETWORK_TIMEOUT_MS = 30_000;
const VISIBILITY_CACHE_TTL_MS = 10 * 60_000;
const MAX_CAS_ATTEMPTS = 3;
/** 认领默认租约：持有设备在此期间内未解决，其他设备可以接管。 */
export const DEFAULT_RED_CLAIM_LEASE_MS = 2 * 60 * 60_000;
const COORDINATION_COMMIT_IDENTITY = {
	GIT_AUTHOR_NAME: "Kanban Cross-Device Coordination",
	GIT_AUTHOR_EMAIL: "kanban-coordination@localhost",
	GIT_COMMITTER_NAME: "Kanban Cross-Device Coordination",
	GIT_COMMITTER_EMAIL: "kanban-coordination@localhost",
};

export type CoordinationUnavailableReason = "not_configured" | "remote_missing" | "visibility_refused" | "unreachable";

export class CoordinationUnavailableError extends Error {
	constructor(
		readonly reason: CoordinationUnavailableReason,
		message: string,
	) {
		super(message);
		this.name = "CoordinationUnavailableError";
	}
}

export function coordinationRemoteRef(baseRef: string, ...segments: string[]): string {
	return [COORDINATION_REMOTE_REF_ROOT, baseRef, ...segments].join("/");
}

function toLocalTrackingRef(remoteRef: string): string {
	return COORDINATION_LOCAL_TRACKING_REF_ROOT + remoteRef.slice(COORDINATION_REMOTE_REF_ROOT.length);
}

const visibilityCheckedAtByKey = new Map<string, number>();

/** 解析并核验协调远端；不可用时抛 CoordinationUnavailableError。核验结果在进程内缓存 10 分钟。 */
export async function resolveVerifiedCoordinationRemote(repoPath: string): Promise<string> {
	const config = await readCrossDeviceSyncConfig(repoPath);
	if (!config.coordinationRemote) {
		throw new CoordinationUnavailableError("not_configured", "未配置 kanban.crossDeviceSync.coordinationRemote");
	}
	const remoteUrl = await runGit(repoPath, ["remote", "get-url", "--push", "--", config.coordinationRemote]);
	if (!remoteUrl.ok) {
		throw new CoordinationUnavailableError("remote_missing", `协调远端 ${config.coordinationRemote} 不存在`);
	}
	const cacheKey = `${repoPath}\0${config.coordinationRemote}\0${remoteUrl.stdout}`;
	const checkedAt = visibilityCheckedAtByKey.get(cacheKey);
	if (checkedAt === undefined || Date.now() - checkedAt > VISIBILITY_CACHE_TTL_MS) {
		try {
			const inspection = await inspectGitBackupRemoteVisibility({ repoPath, remote: config.coordinationRemote });
			assertGitBackupTargetVisibilityAllowed(inspection);
		} catch (error) {
			throw new CoordinationUnavailableError(
				"visibility_refused",
				error instanceof Error ? error.message : String(error),
			);
		}
		visibilityCheckedAtByKey.set(cacheKey, Date.now());
	}
	return config.coordinationRemote;
}

/** 从协调远端取单个 ref 到本机只读副本；远端没有这个 ref 时删掉本机副本并返回 null。 */
async function fetchSingleCoordinationRef(repoPath: string, remote: string, remoteRef: string): Promise<string | null> {
	const trackingRef = toLocalTrackingRef(remoteRef);
	const fetched = await runGit(
		repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"fetch",
			"--no-tags",
			"--no-write-fetch-head",
			"--",
			remote,
			`+${remoteRef}:${trackingRef}`,
		],
		{ env: createNonInteractiveGitEnv(), timeoutMs: NETWORK_TIMEOUT_MS },
	);
	if (!fetched.ok) {
		if (/couldn't find remote ref/iu.test(fetched.stderr)) {
			await runGit(repoPath, ["update-ref", "-d", trackingRef]);
			return null;
		}
		throw new CoordinationUnavailableError("unreachable", fetched.stderr || fetched.error || "fetch 失败");
	}
	return await readRefOid(repoPath, trackingRef);
}

/** 把协调远端上全部协调 ref 取到本机只读副本（含删除远端已不存在的）。 */
export async function fetchAllCoordinationRefs(repoPath: string): Promise<void> {
	const remote = await resolveVerifiedCoordinationRemote(repoPath);
	const fetched = await runGit(
		repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"fetch",
			"--no-tags",
			"--no-write-fetch-head",
			"--prune",
			"--",
			remote,
			`+${COORDINATION_REMOTE_REF_ROOT}/*:${COORDINATION_LOCAL_TRACKING_REF_ROOT}/*`,
		],
		{ env: createNonInteractiveGitEnv(), timeoutMs: NETWORK_TIMEOUT_MS },
	);
	if (!fetched.ok) {
		throw new CoordinationUnavailableError("unreachable", fetched.stderr || fetched.error || "fetch 失败");
	}
}

export type LeasedPushOutcome = "updated" | "stale" | "failed";

/** 对单个远端 ref 做 CAS：远端当前值必须等于 expectedOldOid（null 表示必须不存在）。 */
async function pushRefWithLease(input: {
	repoPath: string;
	remote: string;
	sourceOid: string;
	destinationRef: string;
	expectedOldOid: string | null;
}): Promise<{ outcome: LeasedPushOutcome; detail: string }> {
	const pushed = await runGit(
		input.repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"push",
			"--porcelain",
			"--no-verify",
			`--force-with-lease=${input.destinationRef}:${input.expectedOldOid ?? ""}`,
			"--",
			input.remote,
			`${input.sourceOid}:${input.destinationRef}`,
		],
		{ env: createNonInteractiveGitEnv(), timeoutMs: NETWORK_TIMEOUT_MS },
	);
	if (pushed.ok) return { outcome: "updated", detail: pushed.stdout };
	if (isConcurrentRefUpdateRejection(pushed.output)) {
		return { outcome: "stale", detail: pushed.output };
	}
	return { outcome: "failed", detail: pushed.output || pushed.error || "push 失败" };
}

export type MonotonicPublishResult =
	| { outcome: "published"; previousOid: string | null; publishedOid: string }
	| { outcome: "already_at_or_beyond"; remoteOid: string }
	| { outcome: "not_descendant"; remoteOid: string }
	| { outcome: "unknown"; reason: string };

/** 单调推进一个指向 main 提交的协调 ref：只在新值是远端当前值的后代时推进。 */
async function publishMonotonicCommitRef(input: {
	repoPath: string;
	remoteRef: string;
	commitOid: string;
}): Promise<MonotonicPublishResult> {
	try {
		const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
		for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
			const remoteOid = await fetchSingleCoordinationRef(input.repoPath, remote, input.remoteRef);
			if (remoteOid) {
				if (await isAncestor(input.repoPath, input.commitOid, remoteOid)) {
					return { outcome: "already_at_or_beyond", remoteOid };
				}
				if (!(await isAncestor(input.repoPath, remoteOid, input.commitOid))) {
					return { outcome: "not_descendant", remoteOid };
				}
			}
			const pushed = await pushRefWithLease({
				repoPath: input.repoPath,
				remote,
				sourceOid: input.commitOid,
				destinationRef: input.remoteRef,
				expectedOldOid: remoteOid,
			});
			if (pushed.outcome === "updated") {
				await runGit(input.repoPath, ["update-ref", toLocalTrackingRef(input.remoteRef), input.commitOid]);
				return { outcome: "published", previousOid: remoteOid, publishedOid: input.commitOid };
			}
			if (pushed.outcome === "failed") return { outcome: "unknown", reason: pushed.detail };
		}
		return { outcome: "unknown", reason: `CAS 连续 ${MAX_CAS_ATTEMPTS} 次被并发写入抢先` };
	} catch (error) {
		return { outcome: "unknown", reason: error instanceof Error ? error.message : String(error) };
	}
}

export async function publishGreenWatermark(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	commitOid: string;
}): Promise<MonotonicPublishResult> {
	return await publishMonotonicCommitRef({
		repoPath: input.repoPath,
		remoteRef: coordinationRemoteRef(input.baseRef, "green", input.platformKey),
		commitOid: input.commitOid,
	});
}

async function listLocalTrackingRefs(repoPath: string, prefix: string): Promise<Array<{ ref: string; oid: string }>> {
	const listed = await runGit(repoPath, ["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
	if (!listed.ok || !listed.stdout) return [];
	return listed.stdout.split("\n").flatMap((line) => {
		const [ref, oid] = line.split(" ");
		return ref && oid ? [{ ref, oid }] : [];
	});
}

export interface DeployReadyComputation {
	greenByPlatformKey: Record<string, string>;
	candidateOid: string | null;
	publish: MonotonicPublishResult | null;
}

/**
 * 取协调远端上该 base 各平台绿水位的共同祖先，单调推进 deploy-ready。
 * `requiredPlatformKeys` 给出时，缺任一平台的绿水位就不推进。
 */
export async function recomputeAndPublishDeployReady(input: {
	repoPath: string;
	baseRef: string;
	requiredPlatformKeys?: readonly string[];
}): Promise<DeployReadyComputation> {
	const result: DeployReadyComputation = { greenByPlatformKey: {}, candidateOid: null, publish: null };
	try {
		await fetchAllCoordinationRefs(input.repoPath);
	} catch (error) {
		result.publish = { outcome: "unknown", reason: error instanceof Error ? error.message : String(error) };
		return result;
	}
	const greenPrefix = toLocalTrackingRef(coordinationRemoteRef(input.baseRef, "green"));
	for (const { ref, oid } of await listLocalTrackingRefs(input.repoPath, `${greenPrefix}/`)) {
		result.greenByPlatformKey[ref.slice(greenPrefix.length + 1)] = oid;
	}
	const greenOids = Object.values(result.greenByPlatformKey);
	const missingRequired = (input.requiredPlatformKeys ?? []).filter((key) => !result.greenByPlatformKey[key]);
	if (greenOids.length === 0 || missingRequired.length > 0) return result;
	if (greenOids.length === 1) {
		result.candidateOid = greenOids[0] ?? null;
	} else {
		const mergeBase = await runGit(input.repoPath, ["merge-base", "--octopus", ...greenOids]);
		result.candidateOid = mergeBase.ok && mergeBase.stdout ? mergeBase.stdout : null;
	}
	if (!result.candidateOid) return result;
	result.publish = await publishMonotonicCommitRef({
		repoPath: input.repoPath,
		remoteRef: coordinationRemoteRef(input.baseRef, "deploy-ready"),
		commitOid: result.candidateOid,
	});
	return result;
}

/** 本机只读副本里的 deploy-ready（不联网；需要最新值时先 fetchAllCoordinationRefs）。 */
export async function readTrackedDeployReady(repoPath: string, baseRef: string): Promise<string | null> {
	return await readRefOid(repoPath, toLocalTrackingRef(coordinationRemoteRef(baseRef, "deploy-ready")));
}

// ---------------------------------------------------------------------------------------------------------------
// 红灯认领

export const redClaimSchema = z.strictObject({
	schemaVersion: z.literal(1),
	redCommitSha: z.string().regex(/^[0-9a-f]{40,64}$/u),
	baseRef: z.string().min(1),
	holderInstanceId: z.string().min(1),
	holderDisplayName: z.string().nullable(),
	status: z.enum(["claimed", "resolved"]),
	claimedAtEpochMs: z.number().int().nonnegative(),
	leaseExpiresAtEpochMs: z.number().int().nonnegative(),
	issueUrl: z.string().nullable(),
	resolvedByCommitSha: z.string().nullable(),
});
export type RedClaim = z.infer<typeof redClaimSchema>;

export type RedClaimResult =
	| { outcome: "claimed"; claim: RedClaim; tookOverFrom: RedClaim | null }
	| { outcome: "already_held_by_self"; claim: RedClaim }
	| { outcome: "held_by_other"; claim: RedClaim }
	| { outcome: "unknown"; reason: string };

async function writeClaimCommit(repoPath: string, claim: RedClaim, parentOid: string | null): Promise<string> {
	const blob = await runGit(repoPath, ["hash-object", "-w", "--stdin"], {
		stdin: `${JSON.stringify(claim, null, 2)}\n`,
	});
	if (!blob.ok) throw new Error(blob.error ?? "写入认领内容失败");
	const tree = await runGit(repoPath, ["mktree"], { stdin: `100644 blob ${blob.stdout}\tclaim.json\n` });
	if (!tree.ok) throw new Error(tree.error ?? "写入认领树失败");
	const commit = await runGit(
		repoPath,
		[
			"commit-tree",
			tree.stdout,
			...(parentOid ? ["-p", parentOid] : []),
			"-m",
			`kanban red claim ${claim.status} ${claim.redCommitSha} by ${claim.holderInstanceId}`,
		],
		{ env: createGitProcessEnv(COORDINATION_COMMIT_IDENTITY) },
	);
	if (!commit.ok) throw new Error(commit.error ?? "写入认领提交失败");
	return commit.stdout;
}

async function readClaimFromCommit(repoPath: string, commitOid: string): Promise<RedClaim | null> {
	const content = await runGit(repoPath, ["cat-file", "blob", `${commitOid}:claim.json`]);
	if (!content.ok) return null;
	try {
		const parsed = redClaimSchema.safeParse(JSON.parse(content.stdout));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * 为一个红提交做跨设备认领：没有人认领、上一任已解决或租约已过期时由本机认领（CAS），
 * 他人持有且仍在租约内时返回 held_by_other。协调远端不可用时返回 unknown。
 */
export async function claimRedCommit(input: {
	repoPath: string;
	baseRef: string;
	redCommitSha: string;
	holderInstanceId: string;
	holderDisplayName: string | null;
	issueUrl?: string | null;
	leaseMs?: number;
	nowMs?: number;
}): Promise<RedClaimResult> {
	try {
		const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
		const remoteRef = coordinationRemoteRef(input.baseRef, "red-claims", input.redCommitSha);
		for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
			const nowMs = input.nowMs ?? Date.now();
			const currentOid = await fetchSingleCoordinationRef(input.repoPath, remote, remoteRef);
			const current = currentOid ? await readClaimFromCommit(input.repoPath, currentOid) : null;
			if (current?.status === "claimed") {
				if (current.holderInstanceId === input.holderInstanceId) {
					return { outcome: "already_held_by_self", claim: current };
				}
				if (nowMs < current.leaseExpiresAtEpochMs) return { outcome: "held_by_other", claim: current };
			}
			const claim: RedClaim = {
				schemaVersion: 1,
				redCommitSha: input.redCommitSha,
				baseRef: input.baseRef,
				holderInstanceId: input.holderInstanceId,
				holderDisplayName: input.holderDisplayName,
				status: "claimed",
				claimedAtEpochMs: nowMs,
				leaseExpiresAtEpochMs: nowMs + (input.leaseMs ?? DEFAULT_RED_CLAIM_LEASE_MS),
				issueUrl: input.issueUrl ?? null,
				resolvedByCommitSha: null,
			};
			const claimOid = await writeClaimCommit(input.repoPath, claim, currentOid);
			const pushed = await pushRefWithLease({
				repoPath: input.repoPath,
				remote,
				sourceOid: claimOid,
				destinationRef: remoteRef,
				expectedOldOid: currentOid,
			});
			if (pushed.outcome === "updated") {
				await runGit(input.repoPath, ["update-ref", toLocalTrackingRef(remoteRef), claimOid]);
				return { outcome: "claimed", claim, tookOverFrom: current };
			}
			if (pushed.outcome === "failed") return { outcome: "unknown", reason: pushed.detail };
		}
		return { outcome: "unknown", reason: `认领 CAS 连续 ${MAX_CAS_ATTEMPTS} 次被并发写入抢先` };
	} catch (error) {
		return { outcome: "unknown", reason: error instanceof Error ? error.message : String(error) };
	}
}

/** 认领持有者把失败记录 issue 链接写回自己的认领（CAS）。不是本机持有或状态已变时不写，返回 false。 */
export async function updateRedClaimIssueUrl(input: {
	repoPath: string;
	baseRef: string;
	redCommitSha: string;
	issueUrl: string;
}): Promise<boolean> {
	const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
	const remoteRef = coordinationRemoteRef(input.baseRef, "red-claims", input.redCommitSha);
	const currentOid = await fetchSingleCoordinationRef(input.repoPath, remote, remoteRef);
	const current = currentOid ? await readClaimFromCommit(input.repoPath, currentOid) : null;
	if (!currentOid || !current || current.status !== "claimed") return false;
	const updatedOid = await writeClaimCommit(input.repoPath, { ...current, issueUrl: input.issueUrl }, currentOid);
	const pushed = await pushRefWithLease({
		repoPath: input.repoPath,
		remote,
		sourceOid: updatedOid,
		destinationRef: remoteRef,
		expectedOldOid: currentOid,
	});
	if (pushed.outcome !== "updated") return false;
	await runGit(input.repoPath, ["update-ref", toLocalTrackingRef(remoteRef), updatedOid]);
	return true;
}

/**
 * 把红提交已被 `greenCommitSha` 覆盖（是其祖先）的认领标为已解决。尽力而为：单条失败不影响其他条，
 * 返回成功标记的红提交列表。调用前应已 fetchAllCoordinationRefs。
 */
export async function resolveRedClaimsCoveredByGreen(input: {
	repoPath: string;
	baseRef: string;
	greenCommitSha: string;
}): Promise<string[]> {
	const resolved: string[] = [];
	let remote: string;
	try {
		remote = await resolveVerifiedCoordinationRemote(input.repoPath);
	} catch {
		return resolved;
	}
	const claimsPrefix = toLocalTrackingRef(coordinationRemoteRef(input.baseRef, "red-claims"));
	for (const { oid } of await listLocalTrackingRefs(input.repoPath, `${claimsPrefix}/`)) {
		const claim = await readClaimFromCommit(input.repoPath, oid);
		if (!claim || claim.status !== "claimed") continue;
		if (!(await isAncestor(input.repoPath, claim.redCommitSha, input.greenCommitSha))) continue;
		const resolvedClaim: RedClaim = { ...claim, status: "resolved", resolvedByCommitSha: input.greenCommitSha };
		try {
			const resolvedOid = await writeClaimCommit(input.repoPath, resolvedClaim, oid);
			const remoteRef = coordinationRemoteRef(input.baseRef, "red-claims", claim.redCommitSha);
			const pushed = await pushRefWithLease({
				repoPath: input.repoPath,
				remote,
				sourceOid: resolvedOid,
				destinationRef: remoteRef,
				expectedOldOid: oid,
			});
			if (pushed.outcome === "updated") {
				await runGit(input.repoPath, ["update-ref", toLocalTrackingRef(remoteRef), resolvedOid]);
				resolved.push(claim.redCommitSha);
			}
		} catch {
			// 单条失败留给下一次判绿再试。
		}
	}
	return resolved;
}

/** 本机只读副本里的全部认领（不联网）。 */
export async function listTrackedRedClaims(repoPath: string, baseRef: string): Promise<RedClaim[]> {
	const claimsPrefix = toLocalTrackingRef(coordinationRemoteRef(baseRef, "red-claims"));
	const claims: RedClaim[] = [];
	for (const { oid } of await listLocalTrackingRefs(repoPath, `${claimsPrefix}/`)) {
		const claim = await readClaimFromCommit(repoPath, oid);
		if (claim) claims.push(claim);
	}
	return claims;
}
