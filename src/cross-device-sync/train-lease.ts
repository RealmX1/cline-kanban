import { z } from "zod";
import {
	readMainlineTrainRunRecord,
	readPlatformMainlineTrainWatermarkDetailed,
} from "../mainline-test-train/mainline-test-train-watermark-store";
import { readTrainSupervision } from "../mainline-test-train/train-supervision";
import { computeValidationRuntimeEnvironment } from "../validation-cache/shared-validation-receipt-store";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import {
	COORDINATION_LOCAL_TRACKING_REF_ROOT,
	coordinationRemoteRef,
	fetchAllCoordinationRefs,
	fetchSingleCoordinationRef,
	isCommitInPublicBase,
	pushRefWithLease,
	resolveVerifiedCoordinationRemote,
	writeCoordinationCommit,
} from "./coordination";
import { resolveRepositoryGitIdentity } from "./git-refs";
import {
	fetchNotesToTrackingRef,
	GREEN_ATTESTATION_NOTES_REF,
	readNoteRecords,
	toRemoteTrackingNotesRef,
} from "./notes";
import { publicGitEnv } from "./public-first";
import { type Environment, environmentSchema, trainEnvironmentKey as key, trainEnvironment } from "./train-environment";
import { policyOid, proofSchema } from "./train-proofs";

const minute = 60_000;
const leaseDuration = 15 * minute;
const renewalInterval = 2 * minute;
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const execution = z.strictObject({
	commitOid: oid,
	runId: z.string().min(1),
	device: z.string().min(1),
	generation: z.number().int().positive(),
	startedAt: z.number(),
	expiresAt: z.number(),
	state: z.enum(["reserved", "running", "failed", "passed", "aborted"]),
	source: z.enum(["automatic", "manual", "deployment"]),
});
const ledger = z.strictObject({
	version: z.literal(1),
	baseRef: z.string(),
	platformKey: z.string(),
	environment: environmentSchema,
	current: execution,
	lastOrdinaryStart: z.number().nullable(),
	results: z.array(execution),
});
type Ledger = z.infer<typeof ledger>;

async function readLedger(repoPath: string, commit: string) {
	const content = await runGit(repoPath, ["cat-file", "blob", `${commit}:train.json`], { env: publicGitEnv() });
	if (!content.ok) throw new Error("列车租约无法读取");
	return ledger.parse(JSON.parse(content.stdout));
}

type Admission =
	| { acquired: false; reason: string }
	| { acquired: true; finish: (result: "failed" | "passed" | "aborted") => Promise<boolean | "unknown"> };
// 租约按私仓、基线、平台和环境分区。新目标不另开锁，CAS 同时提交结论和释放执行资格。
export async function acquireTrainLease(input: {
	repoPath: string;
	baseRef: string;
	platformKey: string;
	environment: Environment;
	commitOid: string;
	runId: string;
	device: string;
	source: "automatic" | "manual" | "deployment";
	ordinaryIntervalMinutes?: number;
	now?: () => number;
}): Promise<Admission> {
	const { repoPath, baseRef, platformKey, environment, device, commitOid, runId, source, now = Date.now } = input;
	const remote = await resolveVerifiedCoordinationRemote(repoPath);
	const destinationRef = coordinationRemoteRef(baseRef, "train", platformKey, key(environment));
	let expectedOldOid = await fetchSingleCoordinationRef(repoPath, remote, destinationRef);
	const previous = expectedOldOid ? await readLedger(repoPath, expectedOldOid) : null;
	if (
		previous &&
		(previous.baseRef !== baseRef ||
			previous.platformKey !== platformKey ||
			key(previous.environment) !== key(environment))
	)
		throw new Error("列车租约范围不一致");
	const preferred = (await readCrossDeviceSyncConfig(repoPath)).preferredValidationDevice;
	const startedAt = now();
	const prior = previous?.current;
	if (
		prior &&
		prior.expiresAt > startedAt &&
		(prior.state === "running" || (prior.state === "reserved" && preferred && preferred !== device))
	)
		return { acquired: false, reason: "其他设备已取得执行资格" };
	// 本机槽位落盘与严格证明推送之间有短暂窗口。冷启动设备也不能在此时追发同一目标。
	if (
		source === "automatic" &&
		prior?.state === "passed" &&
		prior.commitOid === commitOid &&
		startedAt < prior.expiresAt + renewalInterval
	)
		return { acquired: false, reason: "已完车，等待严格证明同步" };
	const last = previous?.lastOrdinaryStart ?? null;
	const ordinary = input.ordinaryIntervalMinutes !== undefined;
	if (
		ordinary &&
		prior?.state !== "running" &&
		last !== null &&
		startedAt < last + (input.ordinaryIntervalMinutes ?? 0) * minute
	)
		return { acquired: false, reason: "跨机普通发车间隔未满" };
	const reserve =
		source === "automatic" &&
		!!preferred &&
		preferred !== device &&
		prior?.state !== "reserved" &&
		!(prior?.state === "running" && prior.expiresAt <= startedAt);
	let state: Ledger = ledger.parse({
		version: 1,
		baseRef,
		platformKey,
		environment,
		lastOrdinaryStart: ordinary && !reserve ? startedAt : last,
		current: {
			commitOid,
			device,
			runId,
			source,
			generation: (prior?.generation ?? 0) + 1,
			state: reserve ? "reserved" : "running",
			startedAt,
			expiresAt: startedAt + (reserve ? 10 * minute : leaseDuration),
		},
		results: previous?.results ?? [],
	});
	let unresolved: { oid: string; value: Ledger } | undefined;
	const update = async (next: Ledger) => {
		if (unresolved) {
			const observed = await fetchSingleCoordinationRef(repoPath, remote, destinationRef);
			if (observed === unresolved.oid) {
				expectedOldOid = observed;
				state = unresolved.value;
				unresolved = undefined;
				if (state.current.state !== "running") return state.current.state === next.current.state;
			} else if (observed !== expectedOldOid) return false;
			else unresolved = undefined;
		}
		const sourceOid = await writeCoordinationCommit(
			repoPath,
			"train.json",
			next,
			expectedOldOid,
			`Mainline train ${next.current.state}`,
		);
		unresolved = { oid: sourceOid, value: next };
		const pushed = await pushRefWithLease({ repoPath, remote, sourceOid, destinationRef, expectedOldOid });
		if (pushed.outcome === "failed") {
			// 接受后掉线与真实冲突分开。只认本次写入的精确对象，仍持有旧值时可在期限内重试。
			const observed = await fetchSingleCoordinationRef(repoPath, remote, destinationRef);
			if (observed === expectedOldOid) throw new Error("无法更新私仓列车租约");
			if (observed !== sourceOid) return false;
		}
		if (pushed.outcome === "stale") return false;
		unresolved = undefined;
		expectedOldOid = sourceOid;
		state = next;
		return true;
	};
	if (!(await update(state))) return { acquired: false, reason: "并发设备已取得租约" };
	if (reserve) return { acquired: false, reason: "等待首选验证设备" };
	let renewing: Promise<boolean | null> | undefined;
	let lost = false;
	let closed = false;
	const timer = setInterval(() => {
		if (renewing || lost || closed) return;
		if (now() >= state.current.expiresAt) {
			lost = true;
			return;
		}
		renewing = update({ ...state, current: { ...state.current, expiresAt: now() + leaseDuration } }).catch(
			() => null,
		);
		void renewing.then((ok) => {
			lost = ok === false;
			renewing = undefined;
		});
	}, renewalInterval);
	timer.unref();
	return {
		acquired: true,
		async finish(result) {
			if (closed) return false;
			closed = true;
			clearInterval(timer);
			await renewing;
			if (lost || now() >= state.current.expiresAt) return false;
			const current = { ...state.current, state: result, expiresAt: now() };
			// 中断不冲销已经确认的失败。保留最近结论供派发与切版复核，超出窗口须重新验证。
			const results =
				result === "aborted"
					? state.results
					: [current, ...state.results.filter((r) => r.commitOid !== commitOid)].slice(0, 64);
			const next = {
				...state,
				current,
				results,
				lastOrdinaryStart: result === "aborted" && ordinary ? last : state.lastOrdinaryStart,
			};
			for (let attempt = 0; attempt < 2; attempt++) {
				if (now() >= state.current.expiresAt) return false;
				try {
					return await update(next);
				} catch {
					/* 仅在同一代次的租约有效期内重试。 */
				}
			}
			return "unknown";
		},
	};
}

async function trackedLedgers(repoPath: string, baseRef: string) {
	const prefix = `${COORDINATION_LOCAL_TRACKING_REF_ROOT}/${baseRef}/train/`;
	const list = await runGit(repoPath, ["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
	if (!list.ok) throw new Error("列车协调记录未知");
	const records: Ledger[] = [];
	for (const line of list.stdout.split("\n").filter(Boolean)) {
		const [ref, commit] = line.split(" ");
		const record = await readLedger(repoPath, oid.parse(commit));
		if (record.baseRef !== baseRef || ref !== `${prefix + record.platformKey}/${key(record.environment)}`)
			throw new Error("私仓列车记录范围不一致");
		records.push(record);
	}
	return records;
}
export async function describeTrainCoordination(repoPath: string, baseRef: string, platformKey: string) {
	const config = await readCrossDeviceSyncConfig(repoPath);
	if (!config.coordinationRemote) return { configured: false };
	try {
		const local = trainEnvironment(
			repoPath,
			computeValidationRuntimeEnvironment(repoPath),
			computeValidationRuntimeEnvironment(repoPath, { dependencyScope: "web" }),
		);
		const devices = (await trackedLedgers(repoPath, baseRef)).map(
			({ current, environment, platformKey: platform, lastOrdinaryStart }) => ({
				...current,
				platform,
				lastOrdinaryStart,
				differences: [
					...(platformKey === platform ? [] : ["platformKey"]),
					...(Object.keys(local) as (keyof Environment)[]).filter((k) => local[k] !== environment[k]),
				],
				environment,
			}),
		);
		return {
			configured: true,
			source: "local_tracking",
			preferred: config.preferredValidationDevice,
			local,
			devices,
		};
	} catch {
		return { configured: true, error: "无法核实跨设备列车状态" };
	}
}

// 历史发布原件只有错误文本。恢复只认本门禁的完整原因，不接受源码验证、授权或其他阶段的错误。
const trainConflictReasons = {
	repositoryUnknown: "无法确定部署仓库",
	invalidEnvironment: "必需验证环境配置无效",
	corruptedWatermark: "本机列车记录损坏",
	latestRunUnknown: "本机最新列车结论未知",
	localFailure: "同一候选已有本机失败",
	localRunning: "同一候选仍在本机验证",
	remoteRunning: "同一候选跨设备验证中",
	unresolvedFailure: "同一候选存在未复核的失败结论",
	conflictsUnknown: "无法核实列车冲突状态",
	proofUnknown: "无法核实完整列车结论",
	noRemote: "未配置私有协调仓",
	outsideBase: "候选不在远端基线",
	missingInputs: "缺少候选树或策略",
	unreadableProof: "严格证明无法取回",
	unverifiedOrigin: "未找到发起列车的完整证明",
	inconsistentProofs: "同一候选严格证明内容冲突",
	missingEquivalence: "必需环境缺少等价证明",
} as const;
const missingPlatformProof = "缺少完整列车证明或执行代次：";
export function isTrainConflictReason(reason: string) {
	if (reason.startsWith(missingPlatformProof))
		return /^[A-Za-z0-9._-]+$/u.test(reason.slice(missingPlatformProof.length));
	return Object.values(trainConflictReasons).some((value) => value === reason);
}

async function deploymentGate(
	repoPath: string,
	baseRef: string,
	commitOid: string,
	requireProof: boolean,
	completedRunId?: string,
	coordination: "refresh" | "observed" = "refresh",
): Promise<string | null> {
	const config = await readCrossDeviceSyncConfig(repoPath);
	const git = await resolveRepositoryGitIdentity(repoPath);
	if (!git) return trainConflictReasons.repositoryUnknown;
	const platforms = config.deployReadyPlatforms;
	const required = config.requiredValidationEnvironments;
	if (!platforms?.length || !required) return trainConflictReasons.invalidEnvironment;
	const local = computeValidationRuntimeEnvironment(repoPath);
	for (const platformKey of new Set([...platforms, local.platformKey])) {
		const scope = { gitCommonDirectory: git.commonDirectory, baseRef, platformKey };
		const slot = await readPlatformMainlineTrainWatermarkDetailed(scope);
		if (slot.kind === "corrupted") return trainConflictReasons.corruptedWatermark;
		if (slot.kind === "valid" && slot.value.latestRunId) {
			const run = await readMainlineTrainRunRecord({ ...scope, runId: slot.value.latestRunId });
			if (!run) return trainConflictReasons.latestRunUnknown;
			if (run.targetCommitSha === commitOid && run.status === "failed") return trainConflictReasons.localFailure;
		}
		const { inFlight } = await readTrainSupervision(scope);
		if (inFlight.some((f) => !f.retired && f.target === commitOid && f.runId !== completedRunId))
			return trainConflictReasons.localRunning;
	}
	if (!config.coordinationRemote)
		return requireProof || coordination === "observed" ? trainConflictReasons.noRemote : null;
	if (coordination === "refresh") await fetchAllCoordinationRefs(repoPath);
	const entries = await trackedLedgers(repoPath, baseRef);
	if (
		coordination === "observed" &&
		!entries.some((entry) => entry.results.some((r) => r.commitOid === commitOid && r.state === "passed"))
	)
		return trainConflictReasons.conflictsUnknown;
	for (const entry of entries) {
		if (
			entry.current.commitOid === commitOid &&
			entry.current.state === "running" &&
			entry.current.expiresAt > Date.now()
		)
			return trainConflictReasons.remoteRunning;
		// 只在同一执行环境复验通过后解除已知失败，不能用其他环境绿证冲销。
		if (entry.results.some((r) => r.commitOid === commitOid && r.state === "failed"))
			return trainConflictReasons.unresolvedFailure;
	}
	if (!requireProof) return null;
	if (!(await isCommitInPublicBase(repoPath, baseRef, commitOid))) return trainConflictReasons.outsideBase;
	const tree = await runGit(repoPath, ["rev-parse", "--verify", `${oid.parse(commitOid)}^{tree}`], {
		env: publicGitEnv(),
	});
	const policy = await policyOid(repoPath, commitOid);
	if (!tree.ok || !policy) return trainConflictReasons.missingInputs;
	if (await fetchNotesToTrackingRef({ repoPath, notesRef: GREEN_ATTESTATION_NOTES_REF }))
		return trainConflictReasons.unreadableProof;
	const notes = await readNoteRecords(repoPath, toRemoteTrackingNotesRef(GREEN_ATTESTATION_NOTES_REF), commitOid);
	const proven = new Set<string>();
	let originatingRunVerified = !completedRunId;
	const manifests = new Set<string>();
	for (const note of notes) {
		const proof = proofSchema.safeParse(note).data;
		if (
			!proof ||
			proof.commitOid !== commitOid ||
			proof.baseRef !== baseRef ||
			proof.policyOid !== policy ||
			proof.treeOid !== tree.stdout ||
			Date.parse(proof.verifiedAtIso) > Date.now()
		)
			continue;
		const authorized = entries.some(
			(entry) =>
				entry.platformKey === proof.platformKey &&
				key(entry.environment) === proof.trainEnvironmentKey &&
				entry.environment.rootKey === proof.rootEnvironmentKeySha256 &&
				entry.environment.webKey === proof.webEnvironmentKeySha256 &&
				entry.results.some(
					(r) => r.runId === proof.trainRunId && r.commitOid === commitOid && r.state === "passed",
				),
		);
		if (!authorized) continue;
		if (proof.trainRunId === completedRunId) originatingRunVerified = true;
		manifests.add(proof.contentManifestSha256);
		proven.add([proof.platformKey, proof.rootEnvironmentKeySha256, proof.webEnvironmentKeySha256].join(":"));
	}
	if (!originatingRunVerified) return trainConflictReasons.unverifiedOrigin;
	if (manifests.size > 1) return trainConflictReasons.inconsistentProofs;
	for (const platform of platforms)
		if (![...proven].some((k) => k.startsWith(`${platform}:`))) return `${missingPlatformProof}${platform}`;
	if (required.some((k) => !proven.has(k))) return trainConflictReasons.missingEquivalence;
	return null;
}

export async function trainConflictBlocker(repoPath: string, baseRef: string, commitOid: string) {
	return deploymentGate(repoPath, baseRef, commitOid, false).catch(() => trainConflictReasons.conflictsUnknown);
}
/** 部署预检已拉取协调记录。恢复观察与预算锁内复查旧提交时只读，不发起新的同步。 */
export async function observedTrainConflict(repoPath: string, baseRef: string, commitOid: string) {
	return deploymentGate(repoPath, baseRef, commitOid, false, undefined, "observed").catch(
		() => trainConflictReasons.conflictsUnknown,
	);
}
export async function trainDeploymentBlocker(
	repoPath: string,
	baseRef: string,
	commitOid: string,
	completedRunId?: string,
) {
	return deploymentGate(repoPath, baseRef, commitOid, true, completedRunId).catch(
		() => trainConflictReasons.proofUnknown,
	);
}
