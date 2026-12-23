import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CORE_COMMIT_VALIDATION_SUITES } from "../validation-cache/core-commit-validation-suite-catalog";
import { findInstalledDependencyLockfileMismatches } from "../validation-cache/full-test-suite-host-tool-preflight";
import {
	type CleanCandidateTreeSnapshot,
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	computeValidationSubtreeFingerprint,
	evaluateSharedValidationReceiptSafetyGate,
	getReceiptBucketDirectory,
	hasCleanTreeWorkingDirectoryForReceipts,
	hasPackagedDistributionArtifact,
	isSharedValidationReceiptsEnabled,
	type LatestConclusiveSharedValidationReceipt,
	lookupLatestConclusiveSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	resolveGitCommonDirectory,
	resolveSharedValidationReceiptStoreRoot,
	rootTestExecutionEnvironment,
	serializeCanonicalJson,
	sharedValidationReceiptSchema,
	type ValidationSubtreeFingerprint,
	type VerifiedSharedValidationReceiptMatch,
	verifySharedValidationReceiptFile,
	WEB_UI_SHARED_CONFIG_TRIGGER_FILES,
	WEB_UI_SHARED_SOURCE_FILES,
	WEB_UI_SHARED_TREE_DIRS,
} from "../validation-cache/shared-validation-receipt-store";
import { createCleanGitEnv, runReadOnlyGit } from "../validation-cache/validation-cache-io";
import { hash, oid, readArtifact, sha } from "./handback-operation";

const scopes = [...CORE_COMMIT_VALIDATION_SUITES.map((s) => s.suiteScope), "check:full"] as const;
type Scope = (typeof scopes)[number];
type Candidate = { base: string; candidate: string; tree: string };
type Historical = { tree: string; manifest: string; commit: string };
type Proof = { suite: string; sha256: string; path: string };
type Match = Proof & { subtreeScope: "full-tree" | "web-ui-subtree" };
type Observation = LatestConclusiveSharedValidationReceipt;

const primary = ["lint", "typecheck", "root-full-tests"];
function coverageOf(suite: Scope) {
	if (suite === "check:full") return primary;
	if (suite === "root-tests") return ["root-full-tests"];
	return [suite === "web:test" ? "web:test:full" : suite];
}

function stamp(path: string) {
	const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return s ? [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size].join("/") : "";
}

// 只监听这个仓库、环境、阶段和目标。连同日志一起在长读取前后取文件身份；锁内不再读取日志正文。
function bucketState(directory: string) {
	if (!existsSync(directory)) return "";
	const keys = readdirSync(directory)
		.filter((file) => file.endsWith(".json"))
		.sort();
	return JSON.stringify(
		keys.map((key) => {
			const logs = join(directory, `${key.slice(0, -5)}.logs`);
			return [key, stamp(join(directory, key)), stamp(join(logs, "stdout.log")), stamp(join(logs, "stderr.log"))];
		}),
	);
}

// 旧提交仅用于追查后发失败。共享指纹常规入口会从工作区读跨包文件，旧树必须改从提交读取。
// 一次取目录与 blob 身份，一次读取显式文件。只算 Web 的依赖清单，不为缺收据的仓库遍历全树。
function committedWebTarget(root: string, commit: string) {
	const files = [...new Set([...WEB_UI_SHARED_CONFIG_TRIGGER_FILES, ...WEB_UI_SHARED_SOURCE_FILES])].sort();
	const dirs = [...WEB_UI_SHARED_TREE_DIRS].sort();
	const listing = runReadOnlyGit(root, [
		"--no-replace-objects",
		"ls-tree",
		"-z",
		oid.parse(commit),
		"--",
		"web-ui",
		...dirs,
		...files,
	]);
	const entries = new Map(
		listing
			.split("\0")
			.filter(Boolean)
			.map((item) => {
				const [metadata, name] = item.split("\t");
				const [mode, kind, id] = metadata.split(" ");
				return [name, { mode, kind, id }];
			}),
	);
	const subproject = entries.get("web-ui");
	if (subproject?.kind !== "tree") return;
	const treeEntries = dirs.map((dir) => ({ dir, treeOid: entries.get(dir)?.id ?? null }));
	const blobs = files.flatMap((path) => {
		const entry = entries.get(path);
		return entry ? [{ ...entry, path }] : [];
	});
	const input = blobs.map((b) => `${b.id}\n`).join("");
	const output = execFileSync(
		"git",
		[
			"--no-replace-objects",
			"--no-optional-locks",
			"-c",
			"core.hooksPath=/dev/null",
			"-C",
			root,
			"cat-file",
			"--batch",
		],
		{ env: createCleanGitEnv(), input, maxBuffer: 32 * 1024 * 1024 },
	);
	let offset = 0;
	const fileEntries = blobs.map(({ id, path, mode }) => {
		const end = output.indexOf(10, offset);
		const [found, kind, size] = output.toString("utf8", offset, end).split(" ");
		const next = end + 1 + Number(size);
		if (end < 0 || found !== id || kind !== "blob" || output[next] !== 10) throw new Error("历史 Web 依赖原件不完整");
		offset = next + 1;
		return { path, sha256: hash(output.subarray(end + 1, next)), executable: mode === "100755" };
	});
	const sharedDependencyFilesDigestSha256 = hash(serializeCanonicalJson({ dirs: treeEntries, files: fileEntries }));
	const identity = {
		subtreeScope: "web-ui-subtree" as const,
		subtreeTreeOid: subproject.id,
		sharedDependencyFilesDigestSha256,
	};
	return {
		...identity,
		targetFingerprintSha256: hash(serializeCanonicalJson(identity)),
		sharedDependencyFilesCount: treeEntries.filter((e) => e.treeOid).length + fileEntries.length,
	};
}

function context(root: string) {
	const common = resolveGitCommonDirectory(root);
	const store = resolveSharedValidationReceiptStoreRoot();
	const current = () => ({
		root: computeValidationRuntimeEnvironment(root),
		web: computeValidationRuntimeEnvironment(root, { dependencyScope: "web" }),
		enabled: isSharedValidationReceiptsEnabled(),
		safety: evaluateSharedValidationReceiptSafetyGate({
			repositoryPath: root,
			suiteScope: "root-tests",
			env: rootTestExecutionEnvironment(),
		}),
		packaged: hasPackagedDistributionArtifact(root),
	});
	const initial = current();
	const environment = (scope: Scope) =>
		resolveDependencyScopeForSuite(scope) === "root" ? initial.root : initial.web;
	const bucket = (scope: Scope, target: string) =>
		getReceiptBucketDirectory(store, common, environment(scope).environmentKeySha256, scope, target);
	const watches = new Map<string, string>();
	const observations = new Map<string, Promise<Observation | null>>();
	function query(scope: Scope, fingerprint: ValidationSubtreeFingerprint) {
		const directory = bucket(scope, fingerprint.targetFingerprintSha256);
		let result = observations.get(directory);
		if (!result) {
			watches.set(directory, bucketState(directory));
			result = lookupLatestConclusiveSharedValidationReceipt({
				storeRootDirectory: store,
				repositoryPath: root,
				suiteScope: scope,
				subtreeScope: fingerprint.subtreeScope,
				precomputedGitCommonDirectory: common,
				precomputedEnvironment: environment(scope),
				precomputedFingerprint: fingerprint,
			});
			observations.set(directory, result);
		}
		return result;
	}
	const verify = () => {
		const now = current();
		if (
			resolveSharedValidationReceiptStoreRoot() !== store ||
			now.enabled !== initial.enabled ||
			now.packaged !== initial.packaged ||
			now.safety.reason !== initial.safety.reason ||
			now.root.environmentKeySha256 !== initial.root.environmentKeySha256 ||
			now.web.environmentKeySha256 !== initial.web.environmentKeySha256
		)
			throw new Error("等待确认期间严格收据环境已变化");
		for (const [dir, before] of watches)
			if (bucketState(dir) !== before) throw new Error("等待确认期间同一目标的严格收据或日志已变化");
	};
	return { root, common, store, initial, environment, bucket, query, verify };
}
type Source = ReturnType<typeof context>;

function canonical(
	source: Source,
	match: VerifiedSharedValidationReceiptMatch,
	fingerprint: ValidationSubtreeFingerprint,
) {
	const { receipt: r, receiptPath } = match;
	if (r.subtreeScope === "packages-desktop-subtree" || Date.parse(r.concludedAtIso) < Date.parse(r.startedAtIso))
		return false;
	const scope = r.suiteScope as Scope;
	const directory = source.bucket(scope, fingerprint.targetFingerprintSha256);
	const actual = source.environment(scope);
	const bound = r.environment;
	if (
		(existsSync(join(source.root, "package.json")) &&
			(!actual.rootLockfileSha256 || !actual.installedRootDependencyMetadataSha256)) ||
		(actual.dependencyScope === "web" &&
			existsSync(join(source.root, "web-ui", "package.json")) &&
			(!actual.webLockfileSha256 || !actual.installedWebDependencyMetadataSha256)) ||
		actual.osPlatform !== bound.osPlatform ||
		actual.cpuArch !== bound.cpuArch ||
		actual.platformKey !== bound.platformKey ||
		actual.dependencyScope !== bound.dependencyScope ||
		actual.nodeModulesAbi !== bound.nodeModulesAbi ||
		actual.nodeVersion !== bound.nodeVersion ||
		actual.rootLockfileSha256 !== bound.rootLockfileSha256 ||
		actual.installedRootDependencyMetadataSha256 !== bound.installedRootDependencyMetadataSha256 ||
		(actual.dependencyScope === "web" &&
			(actual.webLockfileSha256 !== bound.webLockfileSha256 ||
				actual.installedWebDependencyMetadataSha256 !== bound.installedWebDependencyMetadataSha256))
	)
		return false;
	const dir = realpathSync(directory);
	const logs = join(dir, `${r.receiptId}.logs`);
	return (
		basename(receiptPath) === `${r.receiptId}.json` &&
		dir === dirname(receiptPath) &&
		r.stdoutPath === join(directory, `${r.receiptId}.logs`, "stdout.log") &&
		r.stderrPath === join(directory, `${r.receiptId}.logs`, "stderr.log") &&
		realpathSync(r.stdoutPath) === join(logs, "stdout.log") &&
		realpathSync(r.stderrPath) === join(logs, "stderr.log") &&
		isDeepStrictEqual(r.subtreeFingerprint, {
			...fingerprint,
			treeOid: r.treeOid,
			contentManifestSha256: r.contentManifestSha256,
		})
	);
}

function oldSnapshot(item: Historical) {
	return {
		commitSha: oid.parse(item.commit),
		treeOid: oid.parse(item.tree),
		contentManifestSha256: sha.parse(item.manifest),
	};
}

async function inspect(source: Source, snapshot: CleanCandidateTreeSnapshot, historical: boolean) {
	const { root, initial } = source;
	const full = computeValidationSubtreeFingerprint(
		root,
		"full-tree",
		snapshot.commitSha,
		undefined,
		snapshot,
	).fingerprint;
	let web: ValidationSubtreeFingerprint | undefined;
	if (historical) {
		const target = committedWebTarget(root, snapshot.commitSha);
		if (target) web = { ...target, treeOid: snapshot.treeOid, contentManifestSha256: snapshot.contentManifestSha256 };
	} else if (existsSync(join(root, "web-ui"))) {
		try {
			web = computeValidationSubtreeFingerprint(
				root,
				"web-ui-subtree",
				snapshot.commitSha,
				undefined,
				snapshot,
			).fingerprint;
		} catch {
			/* 无法证明跨包范围时只采用整树收据。 */
		}
	}
	const decisions = new Map<string, Observation[]>();
	for (const scope of scopes) {
		for (const target of scope === "web:test" && web ? [full, web] : [full]) {
			let result = await source.query(scope, target);
			if (!result) continue;
			if (result.status === "passed" && !canonical(source, result.match, target))
				result = {
					status: "corrupted",
					receiptPath: result.receiptPath,
					concludedAtMs: Date.parse(result.match.receipt.concludedAtIso),
				};
			for (const stage of coverageOf(scope)) {
				const entries = decisions.get(stage) ?? [];
				entries.push(result);
				decisions.set(stage, entries);
			}
		}
	}

	// 同一阶段的不同证明（尤其 Web 整树/子树）按完成时间共同裁决；同刻失败优先。
	const coverage: string[] = [];
	const receipts = new Map<string, Match>();
	const unusable = new Set<string>();
	for (const [stage, entries] of decisions) {
		const valid = entries.filter((e) => e.status !== "corrupted");
		const latest = valid.sort((left, right) => {
			const time = (e: typeof left) =>
				Date.parse((e.status === "passed" ? e.match.receipt : e.receipt).concludedAtIso);
			return time(right) - time(left) || Number(left.status === "passed") - Number(right.status === "passed");
		})[0];
		if (latest?.status === "failed")
			throw new Error(
				`同一内容有后发严格失败（${stage}，退出码 ${latest.receipt.exitCode}）：${latest.receiptPath}`,
			);
		if (
			!latest ||
			entries.length !== valid.length ||
			valid.some((e) => e.status === "failed" && e.hasCorruptedNewerRecord)
		) {
			unusable.add(stage);
			continue;
		}
		const { receipt, receiptSha256, receiptPath } = latest.match;
		const suite = receipt.suiteScope;
		if (!initial.enabled || historical || receipt.subtreeScope === "packages-desktop-subtree") continue;
		if (
			(suite === "check:full" || suite === "root-tests") &&
			!initial.safety.allowed &&
			initial.safety.reason !== "packaged_dist_present"
		)
			continue;
		coverage.push(stage);
		receipts.set(receiptSha256, {
			suite,
			sha256: receiptSha256,
			path: receiptPath,
			subtreeScope: receipt.subtreeScope,
		});
	}
	return {
		coverage: coverage.sort(),
		receipts: [...receipts.values()].sort((a, b) => a.suite.localeCompare(b.suite)),
		full,
		unusable,
	};
}

// 阶段目录可能已为在途签发建立，但尚无任何结论。
function hasConclusions(source: Source) {
	return scopes.some((scope) => {
		const stage = source.bucket(scope, "");
		return (
			existsSync(stage) &&
			readdirSync(stage, { withFileTypes: true }).some(
				(item) => item.isDirectory() && readdirSync(join(stage, item.name)).some((file) => file.endsWith(".json")),
			)
		);
	});
}

// 若此前没有任何收据，不为构造整树桶名读取整个工作区。只有新文件出现时才看其目标身份。
function watchInitiallyEmpty(source: Source, targets: { tree: string; commit: string }[]) {
	const trees = new Set(targets.map((item) => oid.parse(item.tree)));
	const web = new Set(targets.map((item) => committedWebTarget(source.root, item.commit)?.targetFingerprintSha256));
	const verify = () => {
		source.verify();
		for (const scope of scopes) {
			const stage = source.bucket(scope, "");
			if (!existsSync(stage)) continue;
			for (const item of readdirSync(stage, { withFileTypes: true })) {
				if (!item.isDirectory()) continue;
				const directory = join(stage, item.name);
				for (const file of readdirSync(directory).filter((file) => file.endsWith(".json"))) {
					const parsed = sharedValidationReceiptSchema.safeParse(
						readArtifact(join(realpathSync(directory), file)),
					);
					if (!parsed.success) continue;
					const r = parsed.data;
					if (
						trees.has(r.treeOid) ||
						(r.subtreeScope === "web-ui-subtree" && web.has(r.subtreeFingerprint.targetFingerprintSha256))
					)
						throw new Error("等待确认期间新增同一目标的严格收据");
				}
			}
		}
	};
	verify();
	return verify;
}

export async function prepareWorkReceipts(
	root: string,
	candidate: Candidate,
	historical: Historical[] = [],
): Promise<{
	verify: () => void;
	coverage: string[];
	receipts: Match[];
	packagedRequired: boolean;
	manifest?: string;
}> {
	const source = context(root);
	const packagedRequired = source.initial.packaged;
	if (
		!hasCleanTreeWorkingDirectoryForReceipts(root) ||
		runReadOnlyGit(root, ["--no-replace-objects", "rev-parse", "HEAD", "HEAD^{tree}"]).trim() !==
			[candidate.candidate, candidate.tree].join("\n")
	)
		throw new Error("严格收据要求当前洁净候选");
	if (!hasConclusions(source)) {
		const verify = watchInitiallyEmpty(source, [
			{ tree: candidate.tree, commit: candidate.candidate },
			...historical,
		]);
		return { verify, coverage: [], receipts: [], packagedRequired };
	}
	const current = captureCleanCandidateTreeSnapshot(root, candidate.candidate);
	if (current.treeOid !== candidate.tree) throw new Error("核验期间候选发生变化");
	const { coverage, receipts } = await inspect(source, current, false);
	for (const item of historical) if (item.tree !== candidate.tree) await inspect(source, oldSnapshot(item), true);
	source.verify();
	const eligible = coverage.length && !findInstalledDependencyLockfileMismatches(root).length;
	return {
		verify: source.verify,
		coverage: eligible ? coverage : [],
		receipts: eligible ? receipts : [],
		manifest: current.contentManifestSha256,
		packagedRequired,
	};
}

// 主锚点只承认与完整树和内容清单直接绑定的证明。Web 子树可以满足当前阶段，不能抬升原工作版本。
export async function verifyHistoricalWorkReceipts(
	root: string,
	candidate: Candidate,
	manifest: string,
	receipts: Proof[],
): Promise<() => void> {
	const source = context(root);
	const snapshot = oldSnapshot({ tree: candidate.tree, manifest, commit: candidate.candidate });
	if (
		!source.initial.enabled ||
		(!source.initial.safety.allowed && source.initial.safety.reason !== "packaged_dist_present") ||
		runReadOnlyGit(root, ["--no-replace-objects", "rev-parse", `${snapshot.commitSha}^{tree}`]).trim() !==
			snapshot.treeOid ||
		findInstalledDependencyLockfileMismatches(root).length
	)
		throw new Error("历史严格收据的环境或候选已变化");
	const { full, unusable } = await inspect(source, snapshot, true);
	const covered = new Set<string>();
	for (const proof of receipts) {
		const scope = scopes.find((s) => s === proof.suite);
		if (!scope) throw new Error("未知的严格阶段");
		const directory = source.bucket(scope, full.targetFingerprintSha256);
		if (!existsSync(directory) || dirname(proof.path) !== realpathSync(directory))
			throw new Error("主版本必须引用原整树收据");
		// 末次确认通常仍引用该桶最新结论；此时直接复用锁外已核验的日志。新通过不能代替原签发。
		const latest = await source.query(scope, full);
		const verified =
			latest?.status === "passed" && latest.receiptPath === proof.path
				? latest.match
				: await verifySharedValidationReceiptFile({
						receiptPath: proof.path,
						expectedGitCommonDirectory: source.common,
						expectedSuiteScope: scope,
						expectedEnvironment: source.environment(scope),
						expectedSubtreeFingerprint: full,
						storeRootDirectory: source.store,
					});
		if (
			!verified ||
			verified.receiptSha256 !== proof.sha256 ||
			verified.receipt.status !== "passed" ||
			verified.receiptPath !== proof.path ||
			!canonical(source, verified, full)
		)
			throw new Error("历史严格收据或日志与原件不符");
		for (const stage of coverageOf(scope)) {
			if (unusable.has(stage)) throw new Error("同一目标存在损坏的较新原件");
			covered.add(stage);
		}
	}
	if (!primary.every((stage) => covered.has(stage))) throw new Error("主版本没有完整的根验证证明");
	source.verify();
	return source.verify;
}
