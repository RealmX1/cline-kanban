import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { createGitProcessEnv } from "../core/git-process-env";
import { getGitStdout } from "../workspace/git-utils";

import { runSnapshotFileBatch } from "./git-working-state-file-batch";

const snapshotSchema = z.object({
	headCommit: z.string(),
	gitCommonDirectory: z.string(),
	indexHash: z.string(),
	sharedIndexName: z.string().nullable(),
	objectPackHash: z.string().optional(),
	sourceHadUncommittedChanges: z.boolean().default(false),
	selectedArtifactRelativePaths: z.array(z.string()).default([]),
	entries: z.array(
		z.object({ path: z.string(), kind: z.enum(["file", "symlink", "absent"]), hash: z.string(), mode: z.number() }),
	),
});
export type SourceGitWorkingStateSnapshot = z.infer<typeof snapshotSchema>;
export const sourceGitWorkingStateSnapshotSchema = snapshotSchema;

export interface GitWorkingStateSnapshotStorageLimits {
	maximumPayloadBytes: number;
	signal?: AbortSignal;
}

function createSnapshotPayloadByteAccount(limits?: GitWorkingStateSnapshotStorageLimits) {
	let bytes = 0;
	return (additionalBytes: number) => {
		limits?.signal?.throwIfAborted();
		bytes += additionalBytes;
		if (limits && bytes > limits.maximumPayloadBytes)
			throw Object.assign(new Error("Git 工作状态快照超过本请求冻结的字节上限，保留来源。"), {
				code: "KANBAN_SNAPSHOT_PAYLOAD_LIMIT_EXCEEDED",
			});
	};
}

const fingerprint = (content: Buffer | string) => createHash("sha256").update(content).digest("hex");
const gitReadOptions = () => ({ trimStdout: false, env: createGitProcessEnv({ GIT_OPTIONAL_LOCKS: "0" }) });
const git = async (cwd: string, args: string[]) =>
	await getGitStdout(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], cwd, gitReadOptions());

async function fingerprintFile(path: string) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

async function transferGitObjectPack(
	repoPath: string,
	packPath: string,
	revisions?: string[],
	accountBytes?: (bytes: number) => void,
	signal?: AbortSignal,
) {
	const child = spawn(
		"git",
		revisions ? ["pack-objects", "--stdout", "--revs", "--threads=1"] : ["index-pack", "--stdin"],
		{
			cwd: repoPath,
			env: createGitProcessEnv({ GIT_OPTIONAL_LOCKS: "0" }),
			stdio: ["pipe", "pipe", "pipe"],
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
		},
	);
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr = `${stderr}${String(chunk)}`.slice(-4000);
	});
	const exited = new Promise<void>((resolveExit, rejectExit) => {
		child.once("error", rejectExit);
		child.stdin.once("error", rejectExit);
		child.once("close", (code) =>
			code === 0 ? resolveExit() : rejectExit(new Error(`Git 对象快照处理失败：${stderr}`)),
		);
	});
	try {
		if (revisions) {
			child.stdin.end(`${revisions.join("\n")}\n`);
			await Promise.all([
				exited,
				pipeline(
					child.stdout,
					new Transform({
						transform(chunk: Buffer, _encoding, done) {
							try {
								accountBytes?.(chunk.byteLength);
								done(null, chunk);
							} catch (error) {
								done(error as Error);
							}
						},
					}),
					createWriteStream(packPath),
				),
			]);
		} else {
			child.stdout.resume();
			await Promise.all([exited, pipeline(createReadStream(packPath), child.stdin)]);
		}
	} catch (error) {
		child.kill("SIGKILL");
		await exited.catch(() => {});
		// spawn 可能包装成 AbortError，管道也可能先报告提前关闭。只还原外部取消，不掩盖 Git 自身超时。
		signal?.throwIfAborted();
		throw error;
	}
}

export async function restoreSourceGitObjectSnapshot(repoPath: string, artifactDirectory: string) {
	const snapshot = await readSourceGitWorkingStateSnapshot(artifactDirectory);
	if (!snapshot.objectPackHash) throw new Error("来源快照缺少持久 Git 对象，无法证明完整恢复。");
	const common = (await git(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
	if (common !== snapshot.gitCommonDirectory) throw new Error("来源 Git 对象快照属于另一仓库。");
	const path = join(artifactDirectory, "source-git-objects.pack");
	if ((await fingerprintFile(path)) !== snapshot.objectPackHash) throw new Error("持久 Git 对象快照校验失败。");
	await transferGitObjectPack(repoPath, path);
}

async function readSnapshotIdentity(sourcePath: string) {
	const [head, common, indexPath, shared, cached, committed, untracked, unmerged, stages] = await Promise.all([
		git(sourcePath, ["rev-parse", "HEAD"]),
		git(sourcePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
		git(sourcePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
		git(sourcePath, ["rev-parse", "--shared-index-path"]),
		git(sourcePath, ["ls-files", "--cached", "-z"]),
		git(sourcePath, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]),
		git(sourcePath, ["ls-files", "--others", "--exclude-standard", "-z"]),
		git(sourcePath, ["ls-files", "--unmerged"]),
		git(sourcePath, ["ls-files", "--stage"]),
	]);
	if (unmerged.trim()) throw new Error("来源任务存在尚未解决的 Git 冲突，请解决后再复制。");
	if (/^160000 /mu.test(stages)) throw new Error("来源包含 Git 子模块，暂不支持完整复制其独立工作状态。");
	const paths = [...new Set(`${cached}${committed}${untracked}`.split("\0").filter(Boolean))].sort();
	return { head: head.trim(), common: common.trim(), indexPath: indexPath.trim(), shared: shared.trim(), paths };
}

async function collectExplicitArtifactFilePaths(
	root: string,
	paths: string[],
	signal?: AbortSignal,
): Promise<string[]> {
	return paths.length ? runSnapshotFileBatch({ kind: "selected", root, paths }, signal) : [];
}

export async function captureSourceGitWorkingState(
	sourcePath: string,
	artifactDirectory: string,
	selectedArtifactRelativePaths: string[] = [],
	limits?: GitWorkingStateSnapshotStorageLimits,
) {
	const accountBytes = createSnapshotPayloadByteAccount(limits);
	const inventory = await readSourceGitWorkingStateCaptureInventory(
		sourcePath,
		selectedArtifactRelativePaths,
		limits?.signal,
	);
	const identity = await readSnapshotIdentity(sourcePath);
	identity.paths = [
		...new Set([
			...identity.paths,
			...(await collectExplicitArtifactFilePaths(sourcePath, selectedArtifactRelativePaths, limits?.signal)),
		]),
	].sort();
	const index = await readFile(identity.indexPath);
	if (fingerprint(index) !== inventory.indexHash) throw new Error("复制期间来源 Git 状态发生变化。");
	await mkdir(join(artifactDirectory, "working-files"), { recursive: true });
	const inventoryText = JSON.stringify(inventory);
	accountBytes(Buffer.byteLength(inventoryText));
	await writeFile(join(artifactDirectory, "git-working-state-capture-inventory.json"), inventoryText);
	const entries = inventory.entries;
	// 两次路径列表均去重并按相同规则排序，逐项核对即可，不再为每个文件重扫清单。
	if (identity.paths.length !== entries.length || identity.paths.some((path, index) => path !== entries[index]?.path))
		throw new Error("复制期间来源文件发生变化，请等写入结束后重试。");
	accountBytes(
		await runSnapshotFileBatch(
			{
				kind: "copy",
				root: sourcePath,
				workingFiles: join(artifactDirectory, "working-files"),
				entries,
				remainingBytes: (limits?.maximumPayloadBytes ?? Infinity) - Buffer.byteLength(inventoryText),
			},
			limits?.signal,
		),
	);
	accountBytes(index.byteLength);
	await writeFile(join(artifactDirectory, "source-git-index"), index);
	if (identity.shared) {
		accountBytes((await lstat(resolve(sourcePath, identity.shared))).size);
		await copyFile(resolve(sourcePath, identity.shared), join(artifactDirectory, "source-git-shared-index"));
	}
	// HEAD 历史和暂存 blob 一并归档，来源清理或 gc 后仍能恢复；pack-objects 不修改来源。
	const stagedObjects = (await git(sourcePath, ["ls-files", "--stage", "-z"])).split("\0").flatMap((entry) => {
		const objectId = entry.match(/^\d+ ([a-f0-9]+) /u)?.[1];
		return objectId && !/^0+$/u.test(objectId) ? [objectId] : [];
	});
	const objectPackPath = join(artifactDirectory, "source-git-objects.pack");
	await transferGitObjectPack(
		sourcePath,
		objectPackPath,
		[identity.head, ...new Set(stagedObjects)],
		accountBytes,
		limits?.signal,
	);
	const after = await readSnapshotIdentity(sourcePath);
	after.paths = [
		...new Set([
			...after.paths,
			...(await collectExplicitArtifactFilePaths(sourcePath, selectedArtifactRelativePaths, limits?.signal)),
		]),
	].sort();
	if (
		identity.head !== after.head ||
		JSON.stringify(identity.paths) !== JSON.stringify(after.paths) ||
		fingerprint(await readFile(after.indexPath)) !== fingerprint(index)
	) {
		throw new Error("复制期间来源 Git 状态发生变化，请等写入结束后重试。");
	}
	await runSnapshotFileBatch({ kind: "verify", phase: "capture", root: sourcePath, entries }, limits?.signal);
	const snapshot: SourceGitWorkingStateSnapshot = {
		headCommit: identity.head,
		gitCommonDirectory: identity.common,
		indexHash: fingerprint(index),
		sharedIndexName: identity.shared ? basename(identity.shared) : null,
		objectPackHash: await fingerprintFile(objectPackPath),
		sourceHadUncommittedChanges: Boolean((await git(sourcePath, ["status", "--porcelain=v1"])).trim()),
		selectedArtifactRelativePaths,
		entries,
	};
	const snapshotText = JSON.stringify(snapshot);
	accountBytes(Buffer.byteLength(snapshotText));
	await writeFile(join(artifactDirectory, "git-working-state.json"), snapshotText);
	return snapshot;
}

/** 捕获前冻结来源证据；未写完的候选只有仍受此清单覆盖时才可回收。 */
export async function readSourceGitWorkingStateCaptureInventory(
	sourcePath: string,
	selectedPaths: string[] = [],
	signal?: AbortSignal,
): Promise<SourceGitWorkingStateSnapshot> {
	const identity = await readSnapshotIdentity(sourcePath);
	const paths = [
		...new Set([...identity.paths, ...(await collectExplicitArtifactFilePaths(sourcePath, selectedPaths, signal))]),
	].sort();
	const entries = await runSnapshotFileBatch({ kind: "inventory", root: sourcePath, paths }, signal);
	return {
		headCommit: identity.head,
		gitCommonDirectory: identity.common,
		indexHash: fingerprint(await readFile(identity.indexPath)),
		sharedIndexName: identity.shared ? basename(identity.shared) : null,
		sourceHadUncommittedChanges: Boolean((await git(sourcePath, ["status", "--porcelain=v1"])).trim()),
		selectedArtifactRelativePaths: selectedPaths,
		entries,
	};
}

export async function estimateSourceGitWorkingStateStorageRequirements(
	sourcePath: string,
	selectedPaths: string[] = [],
	signal?: AbortSignal,
) {
	const identity = await readSnapshotIdentity(sourcePath);
	const paths = [
		...new Set([...identity.paths, ...(await collectExplicitArtifactFilePaths(sourcePath, selectedPaths, signal))]),
	];
	const workingFileBytes = await runSnapshotFileBatch({ kind: "estimate", root: sourcePath, paths }, signal);
	const objectSizes = (await git(sourcePath, ["cat-file", "--batch-all-objects", "--batch-check=%(objectsize)"]))
		.trim()
		.split("\n")
		.filter(Boolean);
	const maximumPackBytes = objectSizes.reduce((sum, text) => {
		const size = Number(text);
		if (!Number.isSafeInteger(size) || size < 0) throw new Error("无法取得 Git 对象体积上界，未开始归档。");
		return sum + 2 * size + 128;
	}, 1024 * 1024);
	const indexBytes =
		(await lstat(identity.indexPath)).size +
		(identity.shared ? (await lstat(resolve(sourcePath, identity.shared))).size : 0);
	const metadataBytes = Buffer.byteLength(JSON.stringify(paths)) * 12 + paths.length * 2048 + 1024 * 1024;
	return {
		maximumArchivePayloadBytes: workingFileBytes + indexBytes + maximumPackBytes + metadataBytes,
		maximumRestorationWorkspaceBytes: workingFileBytes + indexBytes + metadataBytes,
	};
}

export async function assertSourceGitWorkingStateMatchesCaptureInventory(
	sourcePath: string,
	artifactDirectory: string,
) {
	const inventory = snapshotSchema.parse(
		JSON.parse(await readFile(join(artifactDirectory, "git-working-state-capture-inventory.json"), "utf8")),
	);
	await assertSourceGitWorkingStateMatchesInventory(sourcePath, inventory);
}

export async function assertSourceGitWorkingStateMatchesInventory(
	sourcePath: string,
	inventory: SourceGitWorkingStateSnapshot,
) {
	const current = await readSourceGitWorkingStateCaptureInventory(sourcePath, inventory.selectedArtifactRelativePaths);
	const { objectPackHash: _objectPackHash, ...withoutPack } = inventory;
	if (JSON.stringify(current) !== JSON.stringify(withoutPack))
		throw new Error("来源已不再覆盖未完成候选，保留载荷等待恢复。");
}

/** 清理与恢复共用同一比对，包含 ignored 成果和原始 index，任何未知都不放行删除。 */
export async function assertSourceGitWorkingStateMatchesSnapshot(
	sourcePath: string,
	artifactDirectory: string,
	signal?: AbortSignal,
) {
	const snapshot = await readSourceGitWorkingStateSnapshot(artifactDirectory);
	const identity = await readSnapshotIdentity(sourcePath);
	const paths = [
		...new Set([
			...identity.paths,
			...(await collectExplicitArtifactFilePaths(sourcePath, snapshot.selectedArtifactRelativePaths, signal)),
		]),
	].sort();
	if (
		identity.head !== snapshot.headCommit ||
		identity.common !== snapshot.gitCommonDirectory ||
		fingerprint(await readFile(identity.indexPath)) !== snapshot.indexHash ||
		JSON.stringify(paths) !== JSON.stringify(snapshot.entries.map((entry) => entry.path))
	)
		throw new Error("来源 Git 状态发生变化，归档不再覆盖当前工作树。");
	await runSnapshotFileBatch(
		{ kind: "verify", phase: "snapshot", root: sourcePath, entries: snapshot.entries },
		signal,
	);
}

export async function readSourceGitWorkingStateSnapshot(artifactDirectory: string) {
	return snapshotSchema.parse(JSON.parse(await readFile(join(artifactDirectory, "git-working-state.json"), "utf8")));
}

export async function restoreSourceGitWorkingState(
	targetPath: string,
	artifactDirectory: string,
	limits?: GitWorkingStateSnapshotStorageLimits,
) {
	const accountBytes = createSnapshotPayloadByteAccount(limits);
	const snapshot = await readSourceGitWorkingStateSnapshot(artifactDirectory);
	await restoreSourceGitObjectSnapshot(targetPath, artifactDirectory);
	const identity = await readSnapshotIdentity(targetPath);
	if (identity.common !== snapshot.gitCommonDirectory || identity.head !== snapshot.headCommit) {
		throw new Error("目标 worktree 的仓库或起始提交与来源快照不一致，未应用复制。");
	}
	accountBytes(
		await runSnapshotFileBatch(
			{
				kind: "restore",
				root: targetPath,
				workingFiles: join(artifactDirectory, "working-files"),
				entries: snapshot.entries,
				remainingBytes: limits?.maximumPayloadBytes ?? Infinity,
			},
			limits?.signal,
		),
	);
	const index = await readFile(join(artifactDirectory, "source-git-index"));
	accountBytes(index.byteLength);
	if (fingerprint(index) !== snapshot.indexHash) throw new Error("持久 Git index 快照校验失败。");
	if (snapshot.sharedIndexName) {
		accountBytes((await lstat(join(artifactDirectory, "source-git-shared-index"))).size);
		await copyFile(
			join(artifactDirectory, "source-git-shared-index"),
			join(dirname(identity.indexPath), snapshot.sharedIndexName),
		);
	}
	await writeFile(identity.indexPath, index);
}
