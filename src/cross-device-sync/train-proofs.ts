// 私仓写入者是受信任的验证方。只接受该次取回的 ref 与证明，绝不将本机合并过的 notes 当作远端证据。
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	type MainlineTrainStageOutcome,
	mainlineTrainStageNameSchema,
	type PlatformGreenWatermark,
	resolveMainlineTestTrainRepoStateDirectory,
} from "../mainline-test-train/mainline-test-train-watermark-store";
import { computeValidationRuntimeEnvironment } from "../validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import { runGit } from "../workspace/git-utils";
import {
	coordinationEndpoint,
	coordinationRemoteRef,
	isCommitInPublicBase,
	pushRefWithLease,
	resolveVerifiedCoordinationRemote,
	writeCoordinationCommit,
} from "./coordination";
import { resolveRepositoryGitIdentity } from "./git-refs";
import {
	appendNoteLine,
	GREEN_ATTESTATION_NOTES_REF,
	readNoteRecords,
	syncNotesWithCoordinationRemote,
	toRemoteTrackingNotesRef,
} from "./notes";
import { digest, publicGitEnv } from "./public-first";
import { trainEnvironment, trainEnvironmentKey } from "./train-environment";

const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const runId = z.string().regex(/^[A-Za-z0-9_.-]{1,160}$/u);
const environment = { rootEnvironmentKeySha256: sha256, webEnvironmentKeySha256: sha256 };
const policyStages = mainlineTrainStageNameSchema.options;
export const proofSchema = z.strictObject({
	kind: z.literal("strict-train-green"),
	trainEnvironmentKey: sha256.optional(),
	schemaVersion: z.literal(1),
	baseRef: z.string().min(1),
	platformKey: z.string().min(1),
	trainRunId: runId,
	attestedByInstanceId: z.string().min(1).nullable(),
	commitOid: oid,
	treeOid: oid,
	policyOid: oid,
	contentManifestSha256: sha256,
	...environment,
	verifiedAtIso: z.iso.datetime(),
	passedStages: z
		.array(mainlineTrainStageNameSchema)
		.refine(
			(stages) => stages.length === policyStages.length && policyStages.every((stage) => stages.includes(stage)),
		),
});
type Proof = z.infer<typeof proofSchema>;

export interface StrictTrainEvidence {
	trainEnvironmentKey?: string;
	treeOid: string;
	contentManifestSha256: string;
	rootEnvironmentKeySha256: string;
	webEnvironmentKeySha256: string;
	stages: readonly MainlineTrainStageOutcome[];
}
type TrainScope = { repoPath: string; baseRef: string; platformKey: string; env?: NodeJS.ProcessEnv };
type ReadScope = TrainScope & { targetCommitSha: string; cachedOnly?: boolean };

async function proofDirectory(input: TrainScope) {
	const git = await resolveRepositoryGitIdentity(input.repoPath);
	if (!git) throw new Error("无法确定列车证据目录");
	return join(
		resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory: git.commonDirectory, env: input.env }),
		"cross-device-proofs",
		digest(JSON.stringify([input.baseRef, input.platformKey])),
	);
}

export async function policyOid(repoPath: string, commit: string) {
	const result = await runGit(
		repoPath,
		["rev-parse", "--verify", `${oid.parse(commit)}:test/mainline-test-train-policy.json`],
		{ env: publicGitEnv() },
	);
	return result.ok ? oid.parse(result.stdout) : null;
}

// 只从实际列车结果生成。离线或远端主线未包含该提交时，先存本机，禁止由旧水位臆造缺失的 Web/浏览器证据。
export async function stageStrictGreenProof(
	input: TrainScope & {
		trainRunId: string | null;
		commitOid: string;
		verifiedAtIso: string;
		strictEvidence?: StrictTrainEvidence;
	},
	attestedByInstanceId: string | null,
) {
	const e = input.strictEvidence;
	if (!e || !input.trainRunId) return null;
	const tree = await runGit(input.repoPath, ["rev-parse", "--verify", `${oid.parse(input.commitOid)}^{tree}`], {
		env: publicGitEnv(),
	});
	if (!tree.ok || tree.stdout !== e.treeOid || Date.parse(input.verifiedAtIso) > Date.now()) return null;
	const proof = proofSchema.parse({
		kind: "strict-train-green",
		trainEnvironmentKey: e.trainEnvironmentKey,
		schemaVersion: 1,
		baseRef: input.baseRef,
		platformKey: input.platformKey,
		trainRunId: input.trainRunId,
		attestedByInstanceId,
		commitOid: input.commitOid,
		verifiedAtIso: input.verifiedAtIso,
		treeOid: e.treeOid,
		policyOid: await policyOid(input.repoPath, input.commitOid),
		contentManifestSha256: e.contentManifestSha256,
		rootEnvironmentKeySha256: e.rootEnvironmentKeySha256,
		webEnvironmentKeySha256: e.webEnvironmentKeySha256,
		passedStages: e.stages.map((s) =>
			(s.status === "passed" || s.status === "reused") &&
			s.exitCode === 0 &&
			!s.errorSummary &&
			!s.failingTestFiles.length
				? s.stage
				: null,
		),
	});
	await writeJsonAtomically(join(await proofDirectory(input), `${digest(proof.trainRunId)}.json`), proof);
	return proof;
}

export async function attachStrictGreenProof(repoPath: string, proof: Proof) {
	await appendNoteLine({ repoPath, notesRef: GREEN_ATTESTATION_NOTES_REF, commitOid: proof.commitOid, record: proof });
}

export async function republishStrictGreenProof(input: TrainScope, watermark: PlatformGreenWatermark) {
	const path = join(await proofDirectory(input), `${digest(watermark.trainRunId)}.json`);
	const json = await readFile(path, "utf8").catch(() => null);
	if (!json) return;
	const proof = proofSchema.parse(JSON.parse(json));
	if (
		proof.trainRunId !== watermark.trainRunId ||
		proof.commitOid !== watermark.lastGreenCommitSha ||
		proof.baseRef !== input.baseRef ||
		proof.platformKey !== input.platformKey ||
		proof.rootEnvironmentKeySha256 !== watermark.environmentKeySha256 ||
		proof.treeOid !== watermark.lastGreenTreeOid ||
		proof.contentManifestSha256 !== watermark.lastGreenContentManifestSha256 ||
		proof.verifiedAtIso !== watermark.verifiedAtIso
	)
		return;
	const remoteNotes = await readNoteRecords(
		input.repoPath,
		toRemoteTrackingNotesRef(GREEN_ATTESTATION_NOTES_REF),
		proof.commitOid,
	);
	const sameProof = (record: unknown) => JSON.stringify(record) === JSON.stringify(proof);
	if (remoteNotes.some(sameProof)) return proof;
	const notes = await readNoteRecords(input.repoPath, GREEN_ATTESTATION_NOTES_REF, proof.commitOid);
	if (!notes.some(sameProof)) await attachStrictGreenProof(input.repoPath, proof);
	const sync = await syncNotesWithCoordinationRemote({
		repoPath: input.repoPath,
		notesRef: GREEN_ATTESTATION_NOTES_REF,
		push: true,
	});
	return sync.outcome === "unknown" ? null : proof;
}

function installedEnvironment(input: TrainScope) {
	const root = computeValidationRuntimeEnvironment(input.repoPath);
	const web = computeValidationRuntimeEnvironment(input.repoPath, { dependencyScope: "web" });
	return input.platformKey === root.platformKey &&
		root.rootLockfileSha256 &&
		web.webLockfileSha256 &&
		root.installedRootDependencyMetadataSha256 &&
		web.installedWebDependencyMetadataSha256
		? { root, web }
		: null;
}

function matchesEnvironment(
	env: ReturnType<typeof installedEnvironment>,
	evidence: Pick<StrictTrainEvidence, "rootEnvironmentKeySha256" | "webEnvironmentKeySha256">,
) {
	return (
		!!env &&
		env.root.environmentKeySha256 === evidence.rootEnvironmentKeySha256 &&
		env.web.environmentKeySha256 === evidence.webEnvironmentKeySha256
	);
}

async function verifiedTree(input: ReadScope, commit: string) {
	const { repoPath, baseRef, targetCommitSha } = input;

	if (!oid.safeParse(targetCommitSha).success || !(await isCommitInPublicBase(repoPath, baseRef, commit))) return null;
	const env = publicGitEnv();
	if (!(await runGit(repoPath, ["merge-base", "--is-ancestor", commit, targetCommitSha], { env })).ok) return null;
	const tree = await runGit(repoPath, ["rev-parse", "--verify", `${commit}^{tree}`], { env });
	return tree.ok ? tree.stdout : null;
}

// 短时隔离临时引用，避免其他设备的同步进程切换仓库或更新 tracking refs 后混用两次结果。
async function fetchSnapshot<T>(
	input: ReadScope,
	remote: string,
	kind: "green" | "conditional",
	read: (commit: string | null, notes: string) => Promise<T | null>,
) {
	const { repoPath, baseRef, platformKey } = input;
	const ref = coordinationRemoteRef(baseRef, kind, platformKey);
	const env = publicGitEnv();
	if (!(await runGit(repoPath, ["check-ref-format", ref], { env })).ok) return null;
	const key = randomUUID();
	const temp = `refs/kanban-fetch/${key}`;
	const notes = `refs/notes/kanban-fetch/${key}`;
	try {
		const fetched = await runGit(
			repoPath,
			[
				"-c",
				"core.hooksPath=/dev/null",
				"fetch",
				"--atomic",
				"--no-tags",
				"--no-write-fetch-head",
				"--no-recurse-submodules",
				"--refmap=",
				"--",
				remote,
				`${ref}:${temp}`,
				...(kind === "green" ? [`${GREEN_ATTESTATION_NOTES_REF}:${notes}`] : []),
			],
			{ env, timeoutMs: 10_000 },
		);
		if (!fetched.ok) return /couldn't find remote ref/iu.test(fetched.stderr) ? await read(null, notes) : null;
		const object = await runGit(repoPath, ["rev-parse", "--verify", temp], { env });
		if (
			!object.ok ||
			!oid.safeParse(object.stdout).success ||
			(await runGit(repoPath, ["cat-file", "-t", object.stdout], { env })).stdout !== "commit"
		)
			return null;
		if ((await coordinationEndpoint(repoPath)).fetchUrl !== remote) return null;
		return await read(object.stdout, notes);
	} finally {
		await runGit(repoPath, ["update-ref", "-d", temp], { env });
		if (kind === "green") await runGit(repoPath, ["update-ref", "-d", notes], { env });
	}
}

// 只让本次核验得到的对象携带 Web 环境凭据，序列化再读后须重新验证。
const verifiedWebKeys = new WeakMap<PlatformGreenWatermark, string>();
export function matchesRemoteWebEvidence(watermark: PlatformGreenWatermark, key: string): boolean {
	return verifiedWebKeys.get(watermark) === key;
}

async function loadRemoteGreen(input: ReadScope): Promise<PlatformGreenWatermark | null> {
	const { repoPath, baseRef, platformKey } = input;
	const endpoint = await coordinationEndpoint(repoPath);
	const key = digest(JSON.stringify(endpoint));
	const path = join(await proofDirectory(input), "recent.json");
	let candidates: Proof[];
	if (input.cachedOnly) {
		const cached = z
			.strictObject({ key: sha256, readAtMs: z.number(), proof: proofSchema })
			.parse(JSON.parse(await readFile(path, "utf8")));
		const age = Date.now() - cached.readAtMs;
		if (cached.key !== key || age < 0 || age > 60_000) return null;
		candidates = [cached.proof];
	} else {
		const remote = await resolveVerifiedCoordinationRemote(repoPath);
		if (remote !== endpoint.fetchUrl) return null;
		const records = await fetchSnapshot(input, remote, "green", async (commit, notes) => {
			if (!commit) return [];
			return (await readNoteRecords(repoPath, notes, commit))
				.map((record) => proofSchema.safeParse(record).data)
				.filter(
					(item): item is Proof =>
						!!item && item.commitOid === commit && item.platformKey === platformKey && item.baseRef === baseRef,
				);
		});
		// 网络不可达时保留限时展示快照。收到远端答复即作废旧快照，只有新证据通过全部校验才重新写入。
		if (!records) return null;
		await rm(path, { force: true }).catch(() => undefined);
		candidates = records;
	}
	const commit = candidates[0]?.commitOid;
	if (!commit) return null;
	const tree = await verifiedTree(input, commit);
	if (!tree) return null;
	const policy = await policyOid(repoPath, commit);
	if (!policy || (input.targetCommitSha !== commit && (await policyOid(repoPath, input.targetCommitSha)) !== policy))
		return null;
	const env = installedEnvironment(input);
	if (!env) return null;
	// 同一平台键可有多个 Node 补丁版本或安装状态，先匹配完整证据再选最近一次。
	const policyContents = await runGit(repoPath, ["cat-file", "blob", policy], {
		env: publicGitEnv(),
		trimStdout: false,
	});
	if (!policyContents.ok) return null;
	const localKey = trainEnvironmentKey({
		...trainEnvironment(repoPath, env.root, env.web),
		policy: digest(policyContents.stdout),
	});
	const proof = candidates
		.filter(
			(item) =>
				item.baseRef === baseRef &&
				item.platformKey === platformKey &&
				item.treeOid === tree &&
				item.policyOid === policy &&
				Date.parse(item.verifiedAtIso) <= Date.now() &&
				item.trainEnvironmentKey === localKey &&
				matchesEnvironment(env, item),
		)
		.sort((a, b) => Date.parse(b.verifiedAtIso) - Date.parse(a.verifiedAtIso))[0];
	if (!proof) return null;
	const { root } = env;
	if (!input.cachedOnly) await writeJsonAtomically(path, { key, readAtMs: Date.now(), proof }).catch(() => undefined);
	const watermark: PlatformGreenWatermark = {
		platformKey,
		osPlatform: root.osPlatform,
		cpuArch: root.cpuArch,
		nodeVersion: root.nodeVersion,
		environmentKeySha256: root.environmentKeySha256,
		lastGreenCommitSha: proof.commitOid,
		lastGreenTreeOid: proof.treeOid,
		lastGreenContentManifestSha256: proof.contentManifestSha256,
		verifiedAtIso: proof.verifiedAtIso,
		trainRunId: proof.trainRunId,
		receiptPaths: {},
	};
	verifiedWebKeys.set(watermark, proof.webEnvironmentKeySha256);
	return watermark;
}

// gh 与 git fetch 自身各有 10 秒进程超时。必须等待子进程退出及 finally 删除临时 ref 再返回。
export async function readVerifiedRemoteTrainGreen(input: ReadScope) {
	return await loadRemoteGreen(input).catch(() => null);
}

// 条件采纳是一份可撤销的短期决策，完全隔离于绿证、部署与认领。只允许指定快照、失败清单与资格时段。
const decisionSchema = z
	.strictObject({
		runId,
		targetCommitSha: oid,
		targetTreeOid: oid,
		...environment,
		failureFingerprint: sha256,
		failedTestFiles: z
			.array(
				z
					.string()
					.min(1)
					.max(512)
					.refine(
						(path) =>
							!/[\\:\p{Cc}]/u.test(path) && !path.split("/").some((p) => p === "" || p === ".." || p === "."),
					),
			)
			.min(1)
			.max(256),
		severity: z.enum(["warning", "error"]),
		issuedAtMs: z.number().int().positive(),
		expiresAtMs: z.number().int().positive(),
		revoked: z.boolean(),
	})
	.refine((d) => d.expiresAtMs > d.issuedAtMs && d.expiresAtMs - d.issuedAtMs <= 86_400_000);
export type ConditionalTrainDecision = z.infer<typeof decisionSchema>;
const envelope = z.strictObject({
	schemaVersion: z.literal(1),
	baseRef: z.string(),
	platformKey: z.string(),
	decision: decisionSchema,
});

async function readDecision(input: ReadScope, oid: string) {
	const result = await runGit(input.repoPath, ["cat-file", "blob", `${oid}:decision.json`], { env: publicGitEnv() });
	if (!result.ok) throw new Error("缺少条件采纳记录");
	const record = envelope.parse(JSON.parse(result.stdout));
	if (record.baseRef !== input.baseRef || record.platformKey !== input.platformKey)
		throw new Error("条件采纳记录归属不符");
	return record.decision;
}

async function validDecision(input: ReadScope, d: ConditionalTrainDecision) {
	return (
		d.targetCommitSha === input.targetCommitSha &&
		d.issuedAtMs <= Date.now() &&
		(d.revoked || (d.expiresAtMs > Date.now() && matchesEnvironment(installedEnvironment(input), d))) &&
		(await verifiedTree(input, d.targetCommitSha)) === d.targetTreeOid
	);
}

export async function publishConditionalTrainDecision(
	input: ReadScope & { decision: ConditionalTrainDecision },
): Promise<boolean> {
	if (input.cachedOnly) return false;
	try {
		const { repoPath, platformKey, baseRef } = input;
		const remote = await resolveVerifiedCoordinationRemote(repoPath);
		const decision = decisionSchema.parse(input.decision);
		if (!(await validDecision(input, decision))) return false;
		return (
			(await fetchSnapshot(input, remote, "conditional", async (parent) => {
				if (parent) {
					const previous = await readDecision(input, parent);
					if (previous.targetCommitSha === decision.targetCommitSha) {
						if (JSON.stringify(previous) === JSON.stringify(decision)) return true;
						// 撤销必须绑定原决策。撤销后同提交不能靠新的时间戳或迟到重试复活。
						if (
							previous.revoked ||
							!decision.revoked ||
							JSON.stringify({ ...previous, revoked: true }) !== JSON.stringify(decision)
						)
							return false;
					} else if (
						decision.revoked ||
						previous.issuedAtMs >= decision.issuedAtMs ||
						!(
							await runGit(
								repoPath,
								["merge-base", "--is-ancestor", previous.targetCommitSha, decision.targetCommitSha],
								{ env: publicGitEnv() },
							)
						).ok
					)
						return false;
				} else if (decision.revoked) return false;
				const sourceOid = await writeCoordinationCommit(
					repoPath,
					"decision.json",
					{ schemaVersion: 1, platformKey, baseRef, decision },
					parent,
					"kanban conditional train decision",
				);
				const pushed = await pushRefWithLease({
					repoPath,
					remote,
					sourceOid,
					destinationRef: coordinationRemoteRef(baseRef, "conditional", platformKey),
					expectedOldOid: parent,
				});
				return pushed.outcome === "updated";
			})) ?? false
		);
	} catch {
		return false;
	}
}

export async function readVerifiedConditionalTrainDecision(input: ReadScope): Promise<ConditionalTrainDecision | null> {
	if (input.cachedOnly) return null;
	try {
		const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
		return await fetchSnapshot(input, remote, "conditional", async (head) => {
			if (!head) return null;
			const decision = await readDecision(input, head);
			return !decision.revoked && (await validDecision(input, decision)) && decision.expiresAtMs > Date.now()
				? decision
				: null;
		});
	} catch {
		return null;
	}
}
