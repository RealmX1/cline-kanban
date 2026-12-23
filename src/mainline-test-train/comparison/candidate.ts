import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inspectPublication } from "../../cross-device-sync/publication-check";
import { captureCleanCandidateTreeSnapshot } from "../../validation-cache/shared-validation-receipt-store";
import { createCleanGitEnv, runGit } from "../../validation-cache/validation-cache-io";
import {
	type Assignment,
	bundleLimit,
	type Candidate,
	candidateSchema,
	commit,
	planSha256,
	sha256,
	stages,
} from "./protocol";

const policy = "test/mainline-test-train-policy.json";
function git(repo: string, ...args: string[]) {
	return runGit(repo, ["--no-replace-objects", ...args]).trim();
}
function snapshot(repo: string, sha: string) {
	if (git(repo, "rev-parse", "HEAD") !== sha || git(repo, "replace", "-l"))
		throw new Error("需要固定的干净 HEAD，禁止替换对象");
	return { ...captureCleanCandidateTreeSnapshot(repo, sha), policyOid: git(repo, "rev-parse", `${sha}:${policy}`) };
}

export async function freeze(repo: string, sha: string, platform: string) {
	commit.parse(sha);
	const source = snapshot(repo, sha);
	const base = commit.parse(git(repo, "merge-base", sha, "refs/remotes/origin/main"));
	let bytes: Buffer | null = null;
	if (base !== sha) {
		await inspectPublication(repo, base, sha);
		// 只导出已检查的精确对象。HEAD 漂移时绝不交付另一提交。
		bytes = execFileSync("git", ["--no-replace-objects", "-C", repo, "bundle", "create", "-", "HEAD", `^${base}`], {
			env: createCleanGitEnv(),
			maxBuffer: bundleLimit,
		});
		verifyHeader(bytes, sha);
	}
	if (!isDeepStrictEqual(source, snapshot(repo, sha))) throw new Error("候选漂移");
	const candidate = candidateSchema.parse({
		...source,
		base,
		platform,
		planSha256,
		stages,
		bundleSha256: bytes ? sha256(bytes) : null,
	});
	return { candidate, bundle: bytes?.toString("base64") ?? null };
}

function verifyHeader(bytes: Buffer, sha: string) {
	const boundary = bytes.indexOf("\n\n");
	if (boundary < 0 || boundary > 65536 || bytes.length > bundleLimit) throw new Error("候选包头或大小无效");
	const lines = bytes.subarray(0, boundary).toString("utf8").split("\n");
	if (
		lines.shift() !== "# v2 git bundle" ||
		lines.pop() !== `${sha} HEAD` ||
		!lines.every((line) => /^-([0-9a-f]{40})( |$)/.test(line))
	)
		throw new Error("只允许单一候选引用");
}
export function verifySnapshot(repo: string, candidate: Candidate) {
	const { commitSha, treeOid, contentManifestSha256, policyOid } = candidate;
	if (!isDeepStrictEqual(snapshot(repo, commitSha), { commitSha, treeOid, contentManifestSha256, policyOid }))
		throw new Error("候选内容或策略不一致");
}

// seed 是执行机预置仓库。只从中取得已知远端基线的可达对象，绝不链接其配置、工作树或对象目录。
export function materialize(seed: string, root: string, { ticket: { candidate }, bundle }: Assignment) {
	const { base, commitSha, bundleSha256 } = candidate;
	git(seed, "merge-base", "--is-ancestor", base, "refs/remotes/origin/main");
	const repo = join(root, "source");
	mkdirSync(repo);
	git(repo, "init", "--template=", "--initial-branch=main");
	const fetch = (source: string, ref: string) =>
		git(
			repo,
			"-c",
			"fetch.fsckObjects=true",
			"fetch",
			"--no-tags",
			"--no-write-fetch-head",
			"--no-recurse-submodules",
			"--",
			source,
			ref,
		);
	// 只向受信 seed 请求已宣告的远端跟踪引用，兼容拒绝按非 tip SHA 取对象的 Git 配置。
	fetch(seed, "refs/remotes/origin/main:refs/compare/public");
	git(repo, "merge-base", "--is-ancestor", base, "refs/compare/public");
	git(repo, "update-ref", "-d", "refs/compare/public");
	if (base !== commitSha) {
		if (!bundle) throw new Error("缺少未推送提交");
		const bytes = Buffer.from(bundle, "base64");
		if (sha256(bytes) !== bundleSha256) throw new Error("候选包摘要不一致");
		verifyHeader(bytes, commitSha);
		const path = join(root, "candidate.bundle");
		writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
		git(repo, "bundle", "verify", "--quiet", path);
		fetch(path, "HEAD");
		git(repo, "merge-base", "--is-ancestor", base, commitSha);
	} else if (bundle !== null || bundleSha256 !== null) throw new Error("多余的候选包");
	git(repo, "checkout", "-q", "-B", "main", commitSha);
	verifySnapshot(repo, candidate);
	return repo;
}
