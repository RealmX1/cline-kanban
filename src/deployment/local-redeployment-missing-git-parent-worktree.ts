import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, open, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { agentSessionPtyHostReadOnlyHostStatusSchema } from "../core/agent-session-pty-host-diagnostics-contract";
import {
	executeLocalRedeploymentFile,
	localRedeploymentSha256,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";

export interface BoundWorktreeGitParent {
	workspaceId: string;
	repoPath: string;
	recordedProcessIds: number[];
}

export async function readMissingWorktreeGitParent(path: string, repoPath: string) {
	const parentExists = await lstat(repoPath).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
	if (parentExists) return null;
	const metadata = await lstat(path);
	const pointerPath = join(path, ".git");
	const pointer = await lstat(pointerPath);
	if (
		!metadata.isDirectory() ||
		!pointer.isFile() ||
		pointer.size > 4096 ||
		(await realpath(path)) !== path ||
		(await realpath(dirname(repoPath))) !== dirname(repoPath)
	)
		throw new Error(`失联工作树或原仓路径归属待证：${path}`);
	await using file = await open(pointerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	const opened = await file.stat();
	if (!opened.isFile() || opened.ino !== pointer.ino || opened.dev !== pointer.dev)
		throw new Error(`失联工作树 Git 指针已变化：${path}`);
	const bytes = await file.readFile();
	const text = bytes.toString("utf8");
	const gitDir = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(text)?.[1];
	if (
		!bytes.equals(Buffer.from(text)) ||
		!gitDir ||
		!isAbsolute(gitDir) ||
		resolve(gitDir) !== gitDir ||
		dirname(gitDir) !== join(repoPath, ".git", "worktrees")
	)
		throw new Error(`失联工作树没有指向已登记原仓的 Git 管理目录：${path}`);
	return {
		gitDir,
		rootIdentity: [metadata.dev, metadata.ino],
		gitPointerSha256: localRedeploymentSha256(bytes),
	};
}

const deploymentWriterDiagnosticsSchema = z.object({
	runtimeProcessId: z.number().int().positive(),
	runtimeProcessStatus: z.literal("running"),
	runtimeProcessStartTimeText: z.string().min(1),
	configurationReadError: z.null(),
	generations: z.array(
		z.object({
			readiness: z.enum(["ready", "not_listening", "unknown"]),
			hostStatus: z
				.object({
					hostedSessions: z.array(
						agentSessionPtyHostReadOnlyHostStatusSchema.shape.hostedSessions.element.pick({
							workspaceId: true,
							exited: true,
						}),
					),
				})
				.nullable(),
		}),
	),
	runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number().int() }),
	runtimePtySessions: z.array(z.object({ workspaceId: z.string() })),
	nonPtyAgentSessionsPreventingContinuity: z.array(z.object({ workspaceId: z.string() })),
	pendingHostedSessionSpawnOwnership: z.array(z.object({ workspaceId: z.string() })),
});

const boundMissingGitParentWorktreeVerificationCheckSchema = z.tuple([
	z.enum(["bound_missing_git_parent_worktree_writer", "bound_missing_git_parent_worktree_source_stability"]),
	z.string().refine(isAbsolute),
	z.string().refine(isAbsolute),
]);

export function readBoundMissingGitParentWorktreeVerificationCheck(key: string) {
	try {
		return boundMissingGitParentWorktreeVerificationCheckSchema.parse(JSON.parse(key));
	} catch {
		return null;
	}
}

export async function assertNoBoundMissingGitParentWorktreeWriter(
	path: string,
	binding: BoundWorktreeGitParent,
	runtimeIdentity: { runtimeHomeDirectoryPath: string; runtimePort: number },
	readRuntimeDiagnostics: () => Promise<unknown>,
) {
	try {
		return await sampleBoundMissingGitParentWorktreeWriters(path, binding, runtimeIdentity, readRuntimeDiagnostics);
	} catch (cause) {
		throw Object.assign(new Error(cause instanceof Error ? cause.message : String(cause), { cause }), {
			verificationCheckKey: JSON.stringify(["bound_missing_git_parent_worktree_writer", path, binding.repoPath]),
		});
	}
}

async function sampleBoundMissingGitParentWorktreeWriters(
	path: string,
	binding: BoundWorktreeGitParent,
	runtimeIdentity: { runtimeHomeDirectoryPath: string; runtimePort: number },
	readRuntimeDiagnostics: () => Promise<unknown>,
) {
	const [rawDiagnostics, files] = await Promise.allSettled([
		readRuntimeDiagnostics(),
		executeLocalRedeploymentFile(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-nP", "-F0n"], {
			timeout: 4_000,
			maxBuffer: 64 * 1024 * 1024,
		}),
	]);
	if (rawDiagnostics.status === "rejected") throw rawDiagnostics.reason;
	const report = deploymentWriterDiagnosticsSchema.parse(rawDiagnostics.value);
	if (
		report.runtimeIdentity.runtimeHomeDirectoryPath !== runtimeIdentity.runtimeHomeDirectoryPath ||
		report.runtimeIdentity.runtimePort !== runtimeIdentity.runtimePort ||
		report.generations.some(
			({ readiness, hostStatus }) =>
				readiness === "unknown" ||
				(readiness === "ready" && !hostStatus) ||
				hostStatus?.hostedSessions.some(
					(session) => session.workspaceId === binding.workspaceId && !session.exited,
				),
		) ||
		[
			...report.runtimePtySessions,
			...report.nonPtyAgentSessionsPreventingContinuity,
			...report.pendingHostedSessionSpawnOwnership,
		].some(({ workspaceId }) => workspaceId === binding.workspaceId)
	)
		throw new Error(`缺失 Git 父仓的绑定工作树仍有会话或运行时归属待证：${path}`);
	for (const pid of binding.recordedProcessIds) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
			throw error;
		}
		throw new Error(`缺失 Git 父仓的绑定工作树仍有历史绑定 PID 存活：${path}`);
	}
	if (files.status === "rejected") throw files.reason;
	if (files.value.stderr.trim()) throw new Error(`无法完整采样绑定工作树打开文件：${path}`);
	for (const field of files.value.stdout.split("\0")) {
		const filename = field.replace(/^\n+/u, "").replace(/^n/u, "");
		if (filename === path || filename.startsWith(path + sep))
			throw new Error(`缺失 Git 父仓的绑定工作树仍有进程引用：${path}`);
	}
	return {
		runtimeProcessId: report.runtimeProcessId,
		runtimeProcessStartTimeText: report.runtimeProcessStartTimeText,
	};
}

class MissingGitParentWorktreeSourceChanged extends Error {}

async function fingerprintOrdinaryWorktree(
	path: string,
	assertMayRead: () => void,
	synchronize = false,
): Promise<{ content: string; entity: string; files: number }> {
	assertMayRead();
	const metadata = await lstat(path);
	const mode = metadata.mode & 0o7777;
	let content: unknown;
	let files = 0;
	let childEntities: unknown;
	if (metadata.isSymbolicLink()) {
		// cp 的链接复制经过字符串转换，无法无损往返的目标不能作为可恢复副本。
		const bytes = await readlink(path, { encoding: "buffer" });
		const symlink = bytes.toString("utf8");
		if (!Buffer.from(symlink).equals(bytes)) throw new Error(`失联工作树符号链接目标无法无损保全：${path}`);
		content = { symlink };
	} else if (metadata.isDirectory()) {
		const names = (await readdir(path)).sort();
		if (names.some((name) => name.includes("\ufffd"))) throw new Error(`工作树文件名编码待证：${path}`);
		const entries = [];
		for (const name of names) {
			const child = await fingerprintOrdinaryWorktree(join(path, name), assertMayRead, synchronize);
			entries.push({ name, ...child });
			files += child.files;
		}
		if (synchronize) {
			await using directory = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
			await directory.sync();
		}
		content = entries.map(({ name, content }) => [name, content]);
		childEntities = entries.map(({ name, entity }) => [name, entity]);
	} else if (metadata.isFile()) {
		await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const opened = await file.stat();
		if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino)
			throw new MissingGitParentWorktreeSourceChanged(`工作树文件在打开前变化：${path}`);
		const hash = createHash("sha256");
		for await (const chunk of file.createReadStream({ autoClose: false })) {
			assertMayRead();
			hash.update(chunk);
		}
		if (synchronize) await file.sync();
		content = { fileSha256: hash.digest("hex") };
		files = 1;
	} else {
		throw new Error(`失联工作树含无法保全的文件类型：${path}`);
	}
	const after = await lstat(path);
	const identity = [metadata.dev, metadata.ino, metadata.size, metadata.mode, metadata.mtimeMs, metadata.ctimeMs];
	if (
		JSON.stringify(identity) !==
		JSON.stringify([after.dev, after.ino, after.size, after.mode, after.mtimeMs, after.ctimeMs])
	)
		throw new MissingGitParentWorktreeSourceChanged(`工作树源实体在采集期间变化：${path}`);
	return {
		content: localRedeploymentSha256(JSON.stringify({ mode, content })),
		entity: localRedeploymentSha256(JSON.stringify([identity, childEntities])),
		files,
	};
}

export async function preserveWorktreeWithMissingGitParent(
	path: string,
	repoPath: string,
	target: string,
	preserveContents: boolean,
	assertMayRead: () => void,
	assertNoWriter: () => Promise<unknown>,
) {
	const gitParent = await readMissingWorktreeGitParent(path, repoPath);
	if (!gitParent) throw new Error(`原 Git 父仓已重新出现，重新核验工作树：${path}`);
	await assertNoWriter();
	const verificationCheckKey = JSON.stringify(["bound_missing_git_parent_worktree_source_stability", path, repoPath]);
	const failSourceCapture = async (cause: unknown): Promise<never> => {
		if (cause instanceof MissingGitParentWorktreeSourceChanged) throw Object.assign(cause, { verificationCheckKey });
		const error = cause as NodeJS.ErrnoException | null;
		// 目录枚举后消失的子项不必按旧名重现。根目录、Git 指针和副本路径缺失仍按原始错误阻断。
		if (error?.code !== "ENOENT" || !error.path?.startsWith(path + sep) || error.path === join(path, ".git"))
			throw cause;
		if (JSON.stringify(await readMissingWorktreeGitParent(path, repoPath)) !== JSON.stringify(gitParent))
			throw new Error(`失联工作树或 Git 指针已变化：${path}`, { cause });
		// copyfile 的 ENOENT 也可能来自目标父目录。源仍存在时不把它归为源竞争。
		if ("dest" in error) {
			const source = await lstat(error.path).catch((failure: NodeJS.ErrnoException) => {
				if (failure.code !== "ENOENT") throw failure;
				return null;
			});
			if (source) throw cause;
		}
		throw Object.assign(
			new MissingGitParentWorktreeSourceChanged(`工作树源子项在采集期间消失：${error.path}`, { cause }),
			{
				verificationCheckKey,
			},
		);
	};
	const fingerprintSource = () => fingerprintOrdinaryWorktree(path, assertMayRead).catch(failSourceCapture);
	const source = await fingerprintSource();
	if (source.files <= 1) throw new Error(`失联工作树没有可验证的物理工作文件：${path}`);
	let preservedDirectory: string | null = null;
	let snapshotDirectory: string | null = null;
	let preservedCopyContent: string | null = null;
	if (preserveContents) {
		const backupRoot = join(target, "missing-git-parent-worktrees");
		if (backupRoot.startsWith(path + sep)) throw new Error(`保全目录不能位于失联工作树内：${path}`);
		await mkdir(backupRoot, { recursive: true, mode: 0o700 });
		if ((await realpath(backupRoot)) !== backupRoot) throw new Error(`失联工作树副本路径归属待证：${path}`);
		snapshotDirectory = join(backupRoot, randomUUID());
		await mkdir(snapshotDirectory, { mode: 0o700 });
		preservedDirectory = join(snapshotDirectory, "preserved-working-files");
		await cp(path, preservedDirectory, {
			recursive: true,
			force: false,
			errorOnExist: true,
			verbatimSymlinks: true,
		}).catch(failSourceCapture);
		preservedCopyContent = (await fingerprintOrdinaryWorktree(preservedDirectory, assertMayRead, true)).content;
		await using root = await open(backupRoot, constants.O_RDONLY | constants.O_NOFOLLOW);
		await root.sync();
	}
	const current = await fingerprintSource();
	await assertNoWriter();
	if (
		current.content !== source.content ||
		current.entity !== source.entity ||
		JSON.stringify(await readMissingWorktreeGitParent(path, repoPath)) !== JSON.stringify(gitParent)
	) {
		throw Object.assign(new MissingGitParentWorktreeSourceChanged(`失联工作树在保全期间变化：${path}`), {
			verificationCheckKey,
		});
	}
	if (preservedCopyContent !== null && preservedCopyContent !== source.content)
		throw new Error(`失联工作树副本摘要不一致：${path}`);
	const snapshot = {
		path,
		missingGitParent: { repoPath, ...gitParent },
		sourceFingerprint: source,
		preservedDirectory,
	};
	assertMayRead();
	if (snapshotDirectory)
		await writeLocalRedeploymentJson(join(snapshotDirectory, "worktree-content-snapshot.json"), snapshot);
	return snapshot;
}

export async function verifyPreservedMissingGitParentWorktreeCopy(
	target: string,
	snapshot: Awaited<ReturnType<typeof preserveWorktreeWithMissingGitParent>>,
	assertMayRead: () => void,
) {
	const copy = snapshot.preservedDirectory;
	if (
		!copy ||
		(await realpath(copy)) !== copy ||
		dirname(dirname(copy)) !== join(target, "missing-git-parent-worktrees") ||
		(await fingerprintOrdinaryWorktree(copy, assertMayRead)).content !== snapshot.sourceFingerprint.content
	)
		throw new Error(`失联工作树备份身份或内容已变化：${snapshot.path}`);
}
