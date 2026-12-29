// 私有伴生仓上的跨设备协调 ref：绿水位、deploy-ready 与红灯认领。
//
// 远端布局（全部在私有协调远端上，权威只在那里）：
//   refs/kanban-coordination/<base>/green/<platformKey>   → 该平台最近判绿的 main 提交
//   refs/kanban-coordination/<base>/deploy-ready          → 严格证明覆盖的同一提交，部署信号
//   refs/kanban-coordination/<base>/red-claims/<platformKey>/<redSha>
//                                                         → 认领提交（树里只有 claim.json），父提交是上一任认领
// 本机只读副本 fetch 到 refs/kanban-coordination-remote/*。
//
// 每次写入都是对单个 ref 的 compare-and-swap（`--force-with-lease=<ref>:<预期旧值>`），并只做单调推进；
// 推送前一律经私有可见性门禁（fail-closed）。协调远端未配置、不可达或门禁拒绝时，结果是「未知」，调用方据此保守处理。
// 绿水位只发布已进入主线远端 base 的提交：协调仓不能成为第二个代码发布来源。

import { isAbsolute } from "node:path";
import { z } from "zod";
import { createGitProcessEnv } from "../core/git-process-env";
import {
	assertGitBackupTargetVisibilityAllowed,
	type GitBackupRemoteVisibilityInspection,
	inspectGitBackupRemoteVisibility,
	parseGitHubRepositorySlugFromRemoteUrl,
} from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import { configValues, remoteKey, verifyExpectedRepository } from "./configuration-policy";
import { createNonInteractiveGitEnv, isAncestor, isConcurrentRefUpdateRejection, readRefOid } from "./git-refs";
import { publicDestination, publicGitEnv, publicMainRef, requirePublicCommitIfEnabled } from "./public-first";
import { trainDeploymentBlocker } from "./train-lease";

export const COORDINATION_REMOTE_REF_ROOT = "refs/kanban-coordination";
export const COORDINATION_LOCAL_TRACKING_REF_ROOT = "refs/kanban-coordination-remote";
const NETWORK_TIMEOUT_MS = 30_000;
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

interface VerifiedCoordinationRemote {
	pushUrl: string;
	inspection: GitBackupRemoteVisibilityInspection;
	fetchUrl: string;
}

async function readRemoteUrls(repoPath: string, remote: string, push: boolean): Promise<string[] | null> {
	const listed = await runGit(repoPath, ["remote", "get-url", ...(push ? ["--push"] : []), "--all", "--", remote]);
	if (!listed.ok) return null;
	return listed.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

/** 两个 URL 都是 Git 展开后的实际地址。pushInsteadOf 不影响 fetch，insteadOf 仍须双向检查。 */
export function hasCoordinationUrlRewrite(rules: string, fetchUrl: string, pushUrl: string): boolean {
	return rules.split("\0").some((record) => {
		if (!record) return false;
		const separator = record.indexOf("\n");
		if (separator < 0) return true;
		const pushOnly = record.slice(0, separator).toLowerCase().endsWith(".pushinsteadof");
		const prefix = record.slice(separator + 1);
		return (!pushOnly && fetchUrl.startsWith(prefix)) || pushUrl.startsWith(prefix);
	});
}

/** 只读核对地址，用于只展示缓存的命令。发起网络操作前还必须重新核验私有可见性。 */
export async function coordinationEndpoint(repoPath: string, candidate?: string) {
	const config = await readCrossDeviceSyncConfig(repoPath);
	if (candidate) config.coordinationRemote = candidate;
	if (!config.coordinationRemote) {
		throw new CoordinationUnavailableError("not_configured", "未配置 kanban.crossDeviceSync.coordinationRemote");
	}
	const pushUrls = await readRemoteUrls(repoPath, config.coordinationRemote, true);
	const fetchUrls = await readRemoteUrls(repoPath, config.coordinationRemote, false);
	if (!pushUrls || !fetchUrls || fetchUrls.length === 0) {
		throw new CoordinationUnavailableError("remote_missing", `协调远端 ${config.coordinationRemote} 不存在`);
	}
	const fetchUrl = fetchUrls[0];
	const slug = fetchUrl && parseGitHubRepositorySlugFromRemoteUrl(fetchUrl)?.toLowerCase();
	const matches = (url: string) =>
		slug
			? parseGitHubRepositorySlugFromRemoteUrl(url)?.toLowerCase() === slug &&
				/^(?:https:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:)/u.test(url)
			: url === fetchUrl && (isAbsolute(url) || /^(?:\.\.?\/|file:\/\/\/)/u.test(url));
	if (
		!fetchUrl ||
		!pushUrls.length ||
		![...fetchUrls, ...pushUrls].every(matches) ||
		config.publicRemote === config.coordinationRemote
	) {
		throw new CoordinationUnavailableError(
			"visibility_refused",
			"协调仓全部读写地址须指向同一 GitHub 仓或同一本机路径，并与主线远端分离",
		);
	}
	const publicUrls = (
		await Promise.all([false, true].map((push) => readRemoteUrls(repoPath, config.publicRemote, push)))
	).flat();
	if (publicUrls.some((url) => url && matches(url))) {
		throw new CoordinationUnavailableError("visibility_refused", "协调仓不得使用主线仓的地址");
	}
	// 以下操作只使用已固定的实际地址，防止并发修改 remote.<name> 指向另一仓。
	const rules = await runGit(repoPath, ["config", "--null", "--get-regexp", "^url\\..*\\.(push)?insteadof$"], {
		trimStdout: false,
	});
	const pushUrl = pushUrls[0] as string;
	if (
		(!rules.ok && (rules.exitCode !== 1 || rules.stderr)) ||
		hasCoordinationUrlRewrite(rules.stdout, fetchUrl, pushUrl)
	)
		throw new CoordinationUnavailableError("visibility_refused", "协调仓地址不能二次重写");
	return { remote: config.coordinationRemote, fetchUrl, pushUrl, pushUrls: [...new Set(pushUrls)] };
}

async function verifyCoordinationRemote(
	repoPath: string,
	endpoint?: Awaited<ReturnType<typeof coordinationEndpoint>>,
): Promise<VerifiedCoordinationRemote> {
	const { remote, fetchUrl, pushUrl, pushUrls } = endpoint ?? (await coordinationEndpoint(repoPath));
	let inspection: GitBackupRemoteVisibilityInspection;
	try {
		if (
			(await verifyExpectedRepository(repoPath, remote, fetchUrl)) &&
			JSON.stringify(await configValues(repoPath, remoteKey)) !== JSON.stringify([remote])
		) {
			throw new Error("协调仓配置已变化或存在多值");
		}
		inspection = await inspectGitBackupRemoteVisibility({ repoPath, remote });
		if (JSON.stringify(pushUrls) !== JSON.stringify(inspection.resolvedPushUrls))
			throw new Error("协调仓核验时地址已变更");
		assertGitBackupTargetVisibilityAllowed(inspection);
	} catch (error) {
		throw new CoordinationUnavailableError(
			"visibility_refused",
			error instanceof Error ? error.message : String(error),
		);
	}
	return { fetchUrl, inspection, pushUrl };
}

export async function verifiedCoordinationPushUrl(repoPath: string, expectedFetchUrl: string): Promise<string> {
	const verified = await verifyCoordinationRemote(repoPath);
	if (verified.fetchUrl !== expectedFetchUrl)
		throw new CoordinationUnavailableError("visibility_refused", "协调仓在读取后已切换");
	return verified.pushUrl;
}

// 同一仓的并行读取（如交回规划同时取绿证与条件采纳）共享正在进行的可见性检查。
// 不缓存已完成的结果。写入和发帖均直接重新核验，不复用此处的读取检查。
const pendingReadInspections = new Map<string, Promise<VerifiedCoordinationRemote>>();
export async function resolveVerifiedCoordinationRemote(repoPath: string): Promise<string> {
	const endpoint = await coordinationEndpoint(repoPath);
	const key = JSON.stringify([repoPath, endpoint]);
	let pending = pendingReadInspections.get(key);
	if (!pending) {
		pending = verifyCoordinationRemote(repoPath, endpoint).finally(() => {
			pendingReadInspections.delete(key);
		});
		pendingReadInspections.set(key, pending);
	}
	return (await pending).fetchUrl;
}

/**
 * 协调远端对应的 GitHub 私有仓 slug：只有全部 push 地址都核验为私有 GitHub 仓、且 fetch 地址指向同一个仓时才返回，
 * 否则为 null（例如 fetch 与 push 分属不同仓、或是本机路径）。用于在私有仓开 issue，绝不按未核验的地址发帖。
 */
export async function resolveVerifiedCoordinationGitHubSlug(repoPath: string): Promise<string | null> {
	const verified = await verifyCoordinationRemote(repoPath);
	if (verified.inspection.visibility !== "private") return null;
	const slugs = new Set(verified.inspection.pushTargets.map((target) => target.githubRepositorySlug));
	if (slugs.size !== 1) return null;
	const [slug] = [...slugs];
	if (!slug || verified.inspection.pushTargets.some((target) => target.visibility !== "private")) return null;
	const fetchSlug = parseGitHubRepositorySlugFromRemoteUrl(verified.fetchUrl);
	return fetchSlug?.toLowerCase() === slug.toLowerCase() ? slug : null;
}

/** 从协调远端取单个 ref 到本机只读副本；远端没有这个 ref 时删掉本机副本并返回 null。 */
export async function fetchSingleCoordinationRef(
	repoPath: string,
	remote: string,
	remoteRef: string,
	trackingRef = toLocalTrackingRef(remoteRef),
	network: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
	const fetched = await runGit(
		repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"fetch",
			"--no-tags",
			"--no-write-fetch-head",
			"--no-recurse-submodules",
			"--refmap=",
			"--",
			remote,
			`+${remoteRef}:${trackingRef}`,
		],
		{ env: createNonInteractiveGitEnv(), timeoutMs: network.timeoutMs ?? NETWORK_TIMEOUT_MS, signal: network.signal },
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
export async function fetchAllCoordinationRefs(repoPath: string, options: { timeoutMs?: number } = {}): Promise<void> {
	const remote = await resolveVerifiedCoordinationRemote(repoPath);
	const fetched = await runGit(
		repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"fetch",
			"--no-tags",
			"--no-write-fetch-head",
			"--no-recurse-submodules",
			"--refmap=",
			"--prune",
			"--",
			remote,
			`+${COORDINATION_REMOTE_REF_ROOT}/*:${COORDINATION_LOCAL_TRACKING_REF_ROOT}/*`,
		],
		{ env: createNonInteractiveGitEnv(), timeoutMs: options.timeoutMs ?? NETWORK_TIMEOUT_MS },
	);
	if (!fetched.ok) {
		throw new CoordinationUnavailableError("unreachable", fetched.stderr || fetched.error || "fetch 失败");
	}
}

export type LeasedPushOutcome = "updated" | "stale" | "failed";

/** 对单个远端 ref 做 CAS：远端当前值必须等于 expectedOldOid（null 表示必须不存在）。 */
export async function pushRefWithLease(input: {
	repoPath: string;
	/** 备份对象放在独立的裸仓。远端授权仍从 repoPath 读取。 */
	sourceRepoPath?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	remote: string;
	sourceOid: string;
	destinationRef: string;
	expectedOldOid: string | null;
}): Promise<{ outcome: LeasedPushOutcome; detail: string }> {
	const pushed = await runGit(
		input.sourceRepoPath ?? input.repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"push",
			"--no-follow-tags",
			"--recurse-submodules=no",
			"--porcelain",
			"--no-verify",
			`--force-with-lease=${input.destinationRef}:${input.expectedOldOid ?? ""}`,
			"--",
			await verifiedCoordinationPushUrl(input.repoPath, input.remote),
			`${input.sourceOid}:${input.destinationRef}`,
		],
		{ env: createNonInteractiveGitEnv(), timeoutMs: input.timeoutMs ?? NETWORK_TIMEOUT_MS, signal: input.signal },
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
	| { outcome: "not_in_public_base"; publicBaseOid: string | null }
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

/** 本机记录的主线远端 base（上次 fetch 或推送后的 remote-tracking 值）。 */
async function readPublicBaseOid(repoPath: string, baseRef: string): Promise<string | null> {
	try {
		const ref = await publicMainRef(repoPath, baseRef);
		if (ref) await publicDestination(repoPath, ref);
		const publicRef = ref ?? `refs/remotes/${(await readCrossDeviceSyncConfig(repoPath)).publicRemote}/${baseRef}`;
		return await readRefOid(repoPath, publicRef);
	} catch {
		return null;
	}
}

/** 提交是否已进入主线远端的 base（以本机 remote-tracking 为准）。 */
export async function isCommitInPublicBase(repoPath: string, baseRef: string, commitOid: string): Promise<boolean> {
	const publicBaseOid = await readPublicBaseOid(repoPath, baseRef);
	return (
		publicBaseOid !== null &&
		(await runGit(repoPath, ["merge-base", "--is-ancestor", commitOid, publicBaseOid], { env: publicGitEnv() })).ok
	);
}

/** 推进某平台绿水位。提交尚未进入主线远端 base 时不发布（返回 not_in_public_base，之后由定时补推）。 */
export async function publishGreenWatermark(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	commitOid: string;
}): Promise<MonotonicPublishResult> {
	if (!(await isCommitInPublicBase(input.repoPath, input.baseRef, input.commitOid))) {
		return { outcome: "not_in_public_base", publicBaseOid: await readPublicBaseOid(input.repoPath, input.baseRef) };
	}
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

/** 只提名各必需平台均通过的同一提交，禁止用合并基点推导资格。 */
export async function recomputeAndPublishDeployReady(input: {
	completedRunId?: string;
	completedTarget?: string;
	repoPath: string;
	baseRef: string;
}): Promise<DeployReadyComputation> {
	const result: DeployReadyComputation = { greenByPlatformKey: {}, candidateOid: null, publish: null };
	const requiredPlatformKeys = (await readCrossDeviceSyncConfig(input.repoPath)).deployReadyPlatforms;
	if (requiredPlatformKeys === null) {
		result.publish = { outcome: "unknown", reason: "kanban.crossDeviceSync.deployReadyPlatforms 写法无效" };
		return result;
	}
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
	if (requiredPlatformKeys.some((key) => !result.greenByPlatformKey[key])) return result;
	const candidate = result.greenByPlatformKey[requiredPlatformKeys[0] ?? ""];
	if (
		!candidate ||
		candidate !== input.completedTarget ||
		!input.completedRunId ||
		requiredPlatformKeys.some((platform) => result.greenByPlatformKey[platform] !== candidate)
	)
		return result;
	const blocked = await trainDeploymentBlocker(input.repoPath, input.baseRef, candidate, input.completedRunId);
	if (blocked) {
		result.publish = { outcome: "unknown", reason: blocked };
		return result;
	}
	result.candidateOid = candidate;
	try {
		await requirePublicCommitIfEnabled(input.repoPath, result.candidateOid, input.baseRef);
	} catch {
		result.publish = {
			outcome: "not_in_public_base",
			publicBaseOid: await readPublicBaseOid(input.repoPath, input.baseRef),
		};
		result.candidateOid = null;
		return result;
	}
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

const RED_CLAIM_SCHEMA_VERSION = 1;
// 认领由版本不同的设备共同读写：忽略不认识的字段，只增可选字段不必升版本。
export const redClaimSchema = z.object({
	schemaVersion: z.literal(RED_CLAIM_SCHEMA_VERSION),
	redCommitSha: z.string().regex(/^[0-9a-f]{40,64}$/u),
	baseRef: z.string().min(1),
	/** 判红的平台：认领按平台区分，只有同一平台判绿才解决它。 */
	platformKey: z.string().min(1),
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
	return writeCoordinationCommit(
		repoPath,
		"claim.json",
		claim,
		parentOid,
		`kanban red claim ${claim.status} ${claim.platformKey} ${claim.redCommitSha} by ${claim.holderInstanceId}`,
	);
}
export async function writeCoordinationCommit(
	repoPath: string,
	file: "claim.json" | "decision.json" | "train.json",
	claim: unknown,
	parentOid: string | null,
	message: string,
): Promise<string> {
	const blob = await runGit(repoPath, ["hash-object", "-w", "--stdin"], {
		stdin: `${JSON.stringify(claim, null, 2)}\n`,
	});
	if (!blob.ok) throw new Error(blob.error ?? "写入认领内容失败");
	const tree = await runGit(repoPath, ["mktree"], { stdin: `100644 blob ${blob.stdout}\t${file}\n` });
	if (!tree.ok) throw new Error(tree.error ?? "写入认领树失败");
	const commit = await runGit(
		repoPath,
		["commit-tree", tree.stdout, ...(parentOid ? ["-p", parentOid] : []), "--no-gpg-sign", "-m", message],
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

function redClaimRemoteRef(baseRef: string, platformKey: string, redCommitSha: string): string {
	return coordinationRemoteRef(baseRef, "red-claims", platformKey, redCommitSha);
}

/**
 * 为某平台上的一个红提交做跨设备认领：没有人认领、上一任已解决或租约已过期时由本机认领（CAS）；
 * 本机已持有时续租；他人持有且仍在租约内时返回 held_by_other。协调远端不可用时返回 unknown。
 */
export async function claimRedCommit(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	redCommitSha: string;
	holderInstanceId: string;
	holderDisplayName: string | null;
	issueUrl?: string | null;
	leaseMs?: number;
	nowMs?: number;
}): Promise<RedClaimResult> {
	try {
		const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
		const remoteRef = redClaimRemoteRef(input.baseRef, input.platformKey, input.redCommitSha);
		const leaseMs = input.leaseMs ?? DEFAULT_RED_CLAIM_LEASE_MS;
		for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
			const nowMs = input.nowMs ?? Date.now();
			const currentOid = await fetchSingleCoordinationRef(input.repoPath, remote, remoteRef);
			const current = currentOid ? await readClaimFromCommit(input.repoPath, currentOid) : null;
			const heldBySelf = current?.status === "claimed" && current.holderInstanceId === input.holderInstanceId;
			if (current?.status === "claimed" && !heldBySelf && nowMs < current.leaseExpiresAtEpochMs) {
				return { outcome: "held_by_other", claim: current };
			}
			const claim: RedClaim =
				heldBySelf && current
					? { ...current, leaseExpiresAtEpochMs: nowMs + leaseMs }
					: {
							schemaVersion: RED_CLAIM_SCHEMA_VERSION,
							redCommitSha: input.redCommitSha,
							baseRef: input.baseRef,
							platformKey: input.platformKey,
							holderInstanceId: input.holderInstanceId,
							holderDisplayName: input.holderDisplayName,
							status: "claimed",
							claimedAtEpochMs: nowMs,
							leaseExpiresAtEpochMs: nowMs + leaseMs,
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
				return heldBySelf
					? { outcome: "already_held_by_self", claim }
					: { outcome: "claimed", claim, tookOverFrom: current };
			}
			if (pushed.outcome === "failed") return { outcome: "unknown", reason: pushed.detail };
		}
		return { outcome: "unknown", reason: `认领 CAS 连续 ${MAX_CAS_ATTEMPTS} 次被并发写入抢先` };
	} catch (error) {
		return { outcome: "unknown", reason: error instanceof Error ? error.message : String(error) };
	}
}

/** 认领持有者把失败记录 issue 链接写回自己的认领（CAS）。不是该持有者持有或状态已变时不写，返回 false。 */
export async function updateRedClaimIssueUrl(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	redCommitSha: string;
	holderInstanceId: string;
	issueUrl: string;
}): Promise<boolean> {
	const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
	const remoteRef = redClaimRemoteRef(input.baseRef, input.platformKey, input.redCommitSha);
	const currentOid = await fetchSingleCoordinationRef(input.repoPath, remote, remoteRef);
	const current = currentOid ? await readClaimFromCommit(input.repoPath, currentOid) : null;
	if (!currentOid || !current || current.status !== "claimed") return false;
	if (current.holderInstanceId !== input.holderInstanceId) return false;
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
 * 把同一平台上红提交已被 `greenCommitSha` 覆盖（是其祖先）的认领标为已解决。其他平台的认领不受影响。
 * 尽力而为：单条失败不影响其他条，返回成功标记的红提交列表。调用前应已 fetchAllCoordinationRefs。
 */
export async function resolveRedClaimsCoveredByGreen(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	greenCommitSha: string;
}): Promise<string[]> {
	const resolved: string[] = [];
	let remote: string;
	try {
		remote = await resolveVerifiedCoordinationRemote(input.repoPath);
	} catch {
		return resolved;
	}
	const claimsPrefix = toLocalTrackingRef(coordinationRemoteRef(input.baseRef, "red-claims", input.platformKey));
	for (const { oid } of await listLocalTrackingRefs(input.repoPath, `${claimsPrefix}/`)) {
		const claim = await readClaimFromCommit(input.repoPath, oid);
		if (!claim || claim.status !== "claimed" || claim.platformKey !== input.platformKey) continue;
		if (!(await isAncestor(input.repoPath, claim.redCommitSha, input.greenCommitSha))) continue;
		const resolvedClaim: RedClaim = { ...claim, status: "resolved", resolvedByCommitSha: input.greenCommitSha };
		try {
			const resolvedOid = await writeClaimCommit(input.repoPath, resolvedClaim, oid);
			const remoteRef = redClaimRemoteRef(input.baseRef, claim.platformKey, claim.redCommitSha);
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
