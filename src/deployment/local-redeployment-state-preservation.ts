import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	chmod,
	cp,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import { resolveSessionFacets } from "../core/session-activity";
import { isTaskClosureOperationProgressActive } from "../core/task-closure-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { isFilesystemKernelAtomicWriteTemporaryFilePath, lockedFileSystem } from "../fs/locked-file-system";
import {
	getWorkspaceStateSnapshotReadFingerprintById,
	listWorkspaceIndexEntries,
	loadPersistedWorkspaceStateById,
	type PersistedWorkspaceStateById,
	readRegisteredWorkspaceIdsForRawSnapshot,
	readRegisteredWorkspaceRawSnapshot,
} from "../state/workspace-state";
import {
	WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME,
	WORKSPACE_STATE_SNAPSHOT_PROJECTION_FILENAMES,
} from "../state/workspace-state-snapshot-storage";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import {
	canTrustPreservedMetadataWithoutHash,
	canTrustSourceMetadataWithoutHash,
	cloneVerifiedPreservedFile,
	compareDeterministicCodeUnits,
	computeCompletedBackupEntryManifestSha256,
	computeDirectoryFingerprintFromFileManifest,
	computeEntrySourceFingerprintFromFileManifest,
	computeManifestPreservedStats,
	copyAndHashOrdinaryFileSinglePass,
	DEFAULT_PRESERVED_VERIFICATION_TTL_MS,
	hashRegularFileStream,
	isPathEqualOrInside,
	isStatWithinRacyWindow,
	isUnaliasedDirectoryPathInsideRoot,
	joinManifestRelativePath,
	listLocalPreservedRuntimeEntryNames,
	normalizeManifestRelativePath,
	type RuntimeStateBackupCheckpointManifestV2,
	type RuntimeStateFileManifestEntry,
	type RuntimeStateStatSnapshot,
	readStatSnapshot,
	resolveVerifiedBackupDestinationWithinOwner,
	runtimeStateBackupCheckpointManifestV2Schema,
	SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES,
	statSnapshotsEqual,
	verifySqliteDatabaseQuickCheckReadOnly,
} from "./local-redeployment-incremental-backup";
import {
	assertNoBoundMissingGitParentWorktreeWriter,
	type BoundWorktreeGitParent,
	preserveWorktreeWithMissingGitParent,
	readMissingWorktreeGitParent,
	verifyPreservedMissingGitParentWorktreeCopy,
} from "./local-redeployment-missing-git-parent-worktree";
import { reuseLocalRedeploymentCheck } from "./local-redeployment-persistent-checks";
import {
	assertLocalRedeploymentNotRevoked,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentIdentityMismatch,
	type LocalRedeploymentRequest,
	localRedeploymentSha256,
	readLocalRedeploymentJson,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import {
	type LocalRedeploymentStorageAdmissionReceipt,
	localRedeploymentMigrationWriteSchema,
} from "./local-redeployment-storage-compatibility";

export async function queryLocalRedeploymentRuntime(
	request: LocalRedeploymentRequest,
	procedure: string,
	workspaceId?: string,
	input?: unknown,
): Promise<unknown> {
	const url = new URL(
		`/api/trpc/${procedure}`,
		`http://${request.runtimeIdentity.runtimeHost === "::1" ? "[::1]" : request.runtimeIdentity.runtimeHost}:${request.runtimeIdentity.runtimePort}`,
	);
	if (input !== undefined) url.searchParams.set("input", JSON.stringify(input));
	const response = await (await getRuntimeFetch())(url, {
		headers: workspaceId ? { "x-kanban-workspace-id": workspaceId } : {},
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok) throw new Error(`${procedure} HTTP ${response.status}`);
	const envelope = (await response.json()) as { result?: { data?: unknown } };
	if (!envelope.result || envelope.result.data === undefined) throw new Error(`${procedure} 缺少原生结果`);
	return envelope.result.data;
}

export async function readLocalRedeploymentWorkspaceState(
	request: LocalRedeploymentRequest,
	directory: string,
	workspaceId: string,
): Promise<PersistedWorkspaceStateById> {
	const fingerprint = await getWorkspaceStateSnapshotReadFingerprintById(workspaceId);
	const validateWorkspaceState = (value: unknown): value is PersistedWorkspaceStateById =>
		!!value &&
		typeof value === "object" &&
		"workspaceId" in value &&
		value.workspaceId === workspaceId &&
		"board" in value &&
		!!value.board &&
		typeof value.board === "object" &&
		"columns" in value.board &&
		Array.isArray(value.board.columns);
	return reuseLocalRedeploymentCheck({
		directory,
		checkKey: `workspace-state:${workspaceId}`,
		inputFingerprint: fingerprint,
		validate: validateWorkspaceState,
		read: async () => {
			try {
				const value = await queryLocalRedeploymentRuntime(request, "workspace.getState", workspaceId);
				if (!validateWorkspaceState(value)) throw new Error(`workspace.getState 身份或结构缺证：${workspaceId}`);
				return { value, evidenceSource: "runtime_workspace_getState" };
			} catch (error) {
				const value = await loadPersistedWorkspaceStateById(workspaceId);
				await writeLocalRedeploymentJson(join(directory, "workspace-api-recovery", `${workspaceId}.json`), {
					workspaceId,
					apiFailure: String(error),
					candidateSourceCommit: request.candidateSourceCommit,
					revision: value.revision,
					fingerprint,
					evidenceSource: "consistent_persisted_workspace_snapshot",
				});
				return { value, evidenceSource: "consistent_persisted_workspace_snapshot" };
			}
		},
	});
}

async function readOnlyWorktreeGit(path: string, arguments_: string[]): Promise<Buffer> {
	return (
		await executeLocalRedeploymentFile(
			"git",
			["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", path, ...arguments_],
			{ encoding: "buffer", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
		)
	).stdout;
}

const LARGE_UNTRACKED_WORKTREE_FILE_THRESHOLD_BYTES = 10 * 1024 * 1024;

export async function preserveLocalRedeploymentWorktree(path: string, directory: string, preserveContents: boolean) {
	const scanStartedAt = performance.now();
	let worktreeScanElapsedMs = 0;
	let worktreeHashedBytes = 0;
	let worktreeHashElapsedMs = 0;
	let worktreeCopiedBytes = 0;
	let worktreeCopyElapsedMs = 0;
	function hashWorktreeBytes(bytes: Buffer) {
		const startedAt = performance.now();
		const digest = localRedeploymentSha256(bytes);
		worktreeHashedBytes += bytes.length;
		worktreeHashElapsedMs += performance.now() - startedAt;
		return digest;
	}
	const gitArguments = [
		["status", "--porcelain=v1", "-z"],
		["diff", "--binary", "--full-index", "HEAD", "--"],
		["diff", "--cached", "--binary", "--full-index", "HEAD", "--"],
		["ls-files", "--others", "--exclude-standard", "-z"],
		["diff", "--name-only", "-z", "HEAD", "--"],
		["rev-parse", "HEAD"],
	];
	const results = await Promise.all(gitArguments.map((arguments_) => readOnlyWorktreeGit(path, arguments_)));
	worktreeScanElapsedMs = performance.now() - scanStartedAt;
	for (const index of [3, 4])
		if (!Buffer.from(results[index].toString("utf8")).equals(results[index]))
			throw new Error("Git 路径不是可无损表示的 UTF-8，保留原始 NUL 清单，不能虚报保全");
	const untrackedNames = new Set(results[3].toString("utf8").split("\0").filter(Boolean));
	const names = [
		...new Set(`${results[3].toString("utf8")}${results[4].toString("utf8")}`.split("\0").filter(Boolean)),
	].sort();
	const headCommit = results[5].toString("utf8").trim();
	const statusSha256 = hashWorktreeBytes(results[0]);
	const diffSha256 = hashWorktreeBytes(results[1]);
	const stagedSha256 = hashWorktreeBytes(results[2]);
	const worktreeRoot = join(directory, "worktrees", localRedeploymentSha256(path));
	const existingWorktreeSnapshots = await readdir(worktreeRoot).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	// 只有已有已完成快照与当前 git 摘要及文件清单完全一致时才先流式哈希尝试命中缓存；否则直接单遍暂存，避免改后重跑退化为双遍读取。
	let hasMatchingCachedCandidate = false;
	if (preserveContents) {
		for (const candidateDir of existingWorktreeSnapshots) {
			if (candidateDir.startsWith(".staging-")) continue;
			const candidateReceipt = (await readLocalRedeploymentJson(
				join(worktreeRoot, candidateDir, "worktree-content-snapshot.json"),
			).catch(() => null)) as {
				headCommit?: string;
				statusSha256?: string;
				diffSha256?: string;
				stagedSha256?: string;
				concurrentChangeDuringCapture?: boolean;
				preservedDirectory?: string | null;
				files?: Record<string, unknown>;
			} | null;
			if (
				candidateReceipt &&
				!candidateReceipt.concurrentChangeDuringCapture &&
				candidateReceipt.preservedDirectory !== null &&
				candidateReceipt.headCommit === headCommit &&
				candidateReceipt.statusSha256 === statusSha256 &&
				candidateReceipt.diffSha256 === diffSha256 &&
				candidateReceipt.stagedSha256 === stagedSha256 &&
				candidateReceipt.files &&
				JSON.stringify(Object.keys(candidateReceipt.files).sort()) === JSON.stringify(names)
			) {
				hasMatchingCachedCandidate = true;
				break;
			}
		}
	}
	const useSinglePassStaging = preserveContents && !hasMatchingCachedCandidate;
	let stagingDirectory: string | null = useSinglePassStaging ? join(worktreeRoot, `.staging-${randomUUID()}`) : null;
	const stagingDirectoriesToSynchronize = new Set<string>(stagingDirectory ? [stagingDirectory] : []);
	const files: Record<
		string,
		{ sha256: string; sourceFilePermissionMode: number } | { symlinkTarget: string } | { absent: true }
	> = {};
	const largeUntrackedFiles: Array<{ relativePath: string; sizeBytes: number }> = [];
	const recordLargeUntrackedFile = (relativePath: string, sizeBytes: number) => {
		if (untrackedNames.has(relativePath) && sizeBytes > LARGE_UNTRACKED_WORKTREE_FILE_THRESHOLD_BYTES) {
			largeUntrackedFiles.push({ relativePath, sizeBytes });
		}
	};
	const singlePassCopyStartedAt = useSinglePassStaging ? performance.now() : 0;
	try {
		if (stagingDirectory) await mkdir(stagingDirectory, { recursive: true });
		for (const name of names) {
			const source = resolve(path, name);
			if (relative(path, source).startsWith("..")) throw new Error("Git 文件路径越出所属工作树");
			try {
				const metadata = await lstat(source);
				if (metadata.isSymbolicLink()) {
					const symlinkTarget = await readlink(source);
					files[name] = { symlinkTarget };
					if (stagingDirectory) {
						const destination = join(stagingDirectory, "preserved-working-files", name);
						await mkdir(dirname(destination), { recursive: true });
						for (let parent = dirname(destination); parent.startsWith(stagingDirectory); parent = dirname(parent))
							stagingDirectoriesToSynchronize.add(parent);
						await symlink(symlinkTarget, destination);
						if ((await readlink(destination)) !== symlinkTarget)
							throw new Error("已保留符号链接原件与内容摘要不一致");
					}
				} else if (metadata.isFile()) {
					recordLargeUntrackedFile(name, metadata.size);
					if (stagingDirectory) {
						const destination = join(stagingDirectory, "preserved-working-files", name);
						await mkdir(dirname(destination), { recursive: true });
						for (let parent = dirname(destination); parent.startsWith(stagingDirectory); parent = dirname(parent))
							stagingDirectoriesToSynchronize.add(parent);
						const hashStartedAt = performance.now();
						const copied = await copyAndHashOrdinaryFileSinglePass({
							source,
							destination,
							onBytesHashed: (bytes) => {
								worktreeHashedBytes += bytes;
							},
							onBytesCopied: (bytes) => {
								worktreeCopiedBytes += bytes;
							},
						});
						worktreeHashElapsedMs += performance.now() - hashStartedAt;
						files[name] = {
							sha256: copied.sha256,
							sourceFilePermissionMode: copied.sourceStat.mode,
						};
					} else {
						const hashStartedAt = performance.now();
						const hashed = await hashRegularFileStream(source, {
							onBytesHashed: (bytes) => {
								worktreeHashedBytes += bytes;
							},
						});
						worktreeHashElapsedMs += performance.now() - hashStartedAt;
						files[name] = {
							sha256: hashed.sha256,
							sourceFilePermissionMode: hashed.statSnapshot.mode,
						};
					}
				} else throw new Error(`WIP 包含无法保全的文件类型：${name}`);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				files[name] = { absent: true };
			}
		}
		largeUntrackedFiles.sort(
			(left, right) =>
				right.sizeBytes - left.sizeBytes || compareDeterministicCodeUnits(left.relativePath, right.relativePath),
		);
		const contentIdentity = {
			path,
			headCommit,
			statusSha256,
			diffSha256,
			stagedSha256,
			files,
		};
		const target = join(worktreeRoot, localRedeploymentSha256(JSON.stringify({ contentIdentity, preserveContents })));
		const receiptPath = join(target, "worktree-content-snapshot.json");
		const cached = (await readLocalRedeploymentJson(receiptPath)) as
			| (typeof contentIdentity & {
					concurrentChangeDuringCapture: boolean;
					preservedDirectory: string | null;
					largeUntrackedFiles?: Array<{ relativePath: string; sizeBytes: number }>;
			  })
			| null;
		if (cached && !cached.concurrentChangeDuringCapture) {
			if (stagingDirectory) await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
			return {
				...cached,
				largeUntrackedFiles: cached.largeUntrackedFiles ?? largeUntrackedFiles,
				preservationMeasurements: {
					worktreeScanElapsedMs,
					worktreeHashElapsedMs,
					worktreeHashedBytes,
					worktreeCopiedBytes: 0,
					worktreeCopyElapsedMs: 0,
					reusedWorktreeCheckpoint: true,
				},
			};
		}
		if (preserveContents) {
			const copyStartedAt = useSinglePassStaging ? singlePassCopyStartedAt : performance.now();
			// 非单遍分支同样先写入独立 staging 目录并校验摘要，绝不向最终内容寻址目标写入未核验/并发污染的半成品。
			if (!stagingDirectory) {
				stagingDirectory = join(worktreeRoot, `.staging-${randomUUID()}`);
				stagingDirectoriesToSynchronize.add(stagingDirectory);
				await mkdir(stagingDirectory, { recursive: true });
				for (const [name, fingerprint] of Object.entries(files)) {
					if ("absent" in fingerprint) continue;
					const stagedDestination = join(stagingDirectory, "preserved-working-files", name);
					await mkdir(dirname(stagedDestination), { recursive: true });
					for (
						let parent = dirname(stagedDestination);
						parent.startsWith(stagingDirectory);
						parent = dirname(parent)
					)
						stagingDirectoriesToSynchronize.add(parent);
					if ("symlinkTarget" in fingerprint) {
						await symlink(fingerprint.symlinkTarget, stagedDestination);
						if ((await readlink(stagedDestination)) !== fingerprint.symlinkTarget)
							throw new Error("已保留符号链接原件与内容摘要不一致");
					} else {
						const sourcePath = join(path, name);
						const hashStartedAt = performance.now();
						const copied = await copyAndHashOrdinaryFileSinglePass({
							source: sourcePath,
							destination: stagedDestination,
							onBytesHashed: (bytes) => {
								worktreeHashedBytes += bytes;
							},
							onBytesCopied: (bytes) => {
								worktreeCopiedBytes += bytes;
							},
						});
						worktreeHashElapsedMs += performance.now() - hashStartedAt;
						if (copied.sha256 !== fingerprint.sha256)
							throw Object.assign(new Error("文件在保全期间变化，等待逐项重验"), {
								code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
								path: sourcePath,
							});
					}
				}
			}
			for (const parent of [...stagingDirectoriesToSynchronize].sort((left, right) => right.length - left.length)) {
				const handle = await open(parent, "r");
				try {
					await handle.sync();
				} finally {
					await handle.close();
				}
			}
			const gitPatchFilenames = [
				"status-porcelain-v1.bin",
				"working-tree-vs-head.patch",
				"index-vs-head.patch",
				"untracked-files.bin",
			] as const;
			for (const [index, filename] of gitPatchFilenames.entries()) {
				await lockedWriteBuffer(join(stagingDirectory, filename), results[index]);
				worktreeCopiedBytes += results[index].length;
			}
			const targetExists = await lstat(target).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (!targetExists) {
				await rename(stagingDirectory, target);
				stagingDirectory = null;
				await fsyncScopedSnapshotPath(worktreeRoot);
			} else {
				// 已有无回执的同名目标目录（如上次崩溃遗留）：逐文件核验已有原件完整性并补齐缺件，绝不盲目覆盖或虚报通过。
				const directoriesToSync = new Set<string>([target]);
				for (const [name, fingerprint] of Object.entries(files)) {
					if ("absent" in fingerprint) continue;
					const stagedPath = join(stagingDirectory, "preserved-working-files", name);
					const finalPath = join(target, "preserved-working-files", name);
					await mkdir(dirname(finalPath), { recursive: true });
					for (let parent = dirname(finalPath); parent.startsWith(target); parent = dirname(parent))
						directoriesToSync.add(parent);
					const existing = await lstat(finalPath).catch((error: NodeJS.ErrnoException) => {
						if (error.code === "ENOENT") return null;
						throw error;
					});
					if ("symlinkTarget" in fingerprint) {
						if (!existing) await rename(stagedPath, finalPath);
						else if (!existing.isSymbolicLink() || (await readlink(finalPath)) !== fingerprint.symlinkTarget)
							throw new Error("已保留符号链接原件与内容摘要不一致");
					} else if (!existing) {
						await rename(stagedPath, finalPath);
					} else {
						if (!existing.isFile()) throw new Error("未完成的保全原件摘要不一致，禁止覆盖");
						const hashStartedAt = performance.now();
						const existingHashed = await hashRegularFileStream(finalPath, {
							onBytesHashed: (bytes) => {
								worktreeHashedBytes += bytes;
							},
						});
						worktreeHashElapsedMs += performance.now() - hashStartedAt;
						if (existingHashed.sha256 !== fingerprint.sha256)
							throw new Error("未完成的保全原件摘要不一致，禁止覆盖");
					}
				}
				for (const [index, filename] of gitPatchFilenames.entries()) {
					await lockedWriteBuffer(join(target, filename), results[index]);
				}
				for (const parent of [...directoriesToSync].sort((left, right) => right.length - left.length)) {
					await fsyncScopedSnapshotPath(parent);
				}
				await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
				stagingDirectory = null;
			}
			worktreeCopyElapsedMs = performance.now() - copyStartedAt;
		} else {
			await mkdir(target, { recursive: true });
		}
		const finalScanStartedAt = performance.now();
		const afterStatus = await readOnlyWorktreeGit(path, ["status", "--porcelain=v1", "-z"]);
		const afterDifference = await readOnlyWorktreeGit(path, ["diff", "--binary", "--full-index", "HEAD", "--"]);
		worktreeScanElapsedMs += performance.now() - finalScanStartedAt;
		const snapshot = {
			...contentIdentity,
			largeUntrackedFiles,
			preservationMeasurements: {
				worktreeScanElapsedMs,
				worktreeHashElapsedMs,
				worktreeHashedBytes,
				worktreeCopiedBytes,
				worktreeCopyElapsedMs,
				reusedWorktreeCheckpoint: false,
			},
			concurrentChangeDuringCapture: !results[0].equals(afterStatus) || !results[1].equals(afterDifference),
			preservedDirectory: preserveContents ? target : null,
		};
		await writeLocalRedeploymentJson(receiptPath, snapshot);
		return snapshot;
	} catch (error) {
		if (stagingDirectory) await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	}
}

async function lockedWriteBuffer(path: string, value: Buffer): Promise<void> {
	// base64 不改变补丁与 NUL 分隔清单的原始字节，也避免文本编码损失。
	await writeLocalRedeploymentJson(`${path}.base64.json`, { encoding: "base64", content: value.toString("base64") });
}

// Deployment changes its published release, while handoff and replication packages stay in
// their existing locations. An authoritative board or live session can still bind a worktree
// inside one of these historical roots, so the inventory always honors those explicit paths.
const historicalDeploymentArchiveDirectories = [
	"cross-task-handoff-artifacts",
	"task-cross-task-handoff-artifacts",
	"file-exchange",
	"engineering-workspace-replication",
	"native-agent-fork-prompt-cache-measurements",
];

function readBoundGitParentWorktrees(
	project: { workspaceId: string; repoPath: string },
	state: PersistedWorkspaceStateById,
) {
	const bindings = new Map<string, BoundWorktreeGitParent>();
	for (const column of state.board.columns) {
		if (!["in_progress", "review", "validation"].includes(column.id)) continue;
		for (const card of column.cards) {
			if (card.worktreeMode === "inplace") continue;
			const path = getTaskWorktreePath(project.repoPath, card.id);
			const mainSession = state.sessions[resolveMainTaskConversationSessionId(card)];
			if (mainSession?.workspacePath && mainSession.workspacePath !== path) continue;
			bindings.set(path, {
				repoPath: project.repoPath,
				workspaceId: project.workspaceId,
				recordedProcessIds: [
					...new Set(
						Object.values(state.sessions)
							.filter((session) => session.workspacePath === path)
							.flatMap(({ pid }) =>
								typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? [pid] : [],
							),
					),
				],
			});
		}
	}
	return bindings;
}

export async function observeBoundWorktreeWithMissingGitParent(
	request: LocalRedeploymentRequest,
	path: string,
	repoPath: string,
	allowRestoredGitIdentity = false,
) {
	const project = (await listWorkspaceIndexEntries({ requireCompleteRead: true })).find(
		(project) => project.repoPath === repoPath,
	);
	if (!project) throw new Error(`缺失 Git 父仓的项目归属待证：${path}`);
	const state = await loadPersistedWorkspaceStateById(project.workspaceId);
	const binding = readBoundGitParentWorktrees(project, state).get(path);
	if (!binding) throw new Error(`缺失 Git 父仓的工作树卡片归属待证：${path}`);
	const assertNoWriter = () =>
		assertNoBoundMissingGitParentWorktreeWriter(path, binding, request.runtimeIdentity, () =>
			queryLocalRedeploymentRuntime(request, "runtime.getAgentSessionPtyHostDiagnostics"),
		);
	const parent = await readMissingWorktreeGitParent(path, repoPath);
	const runtimeWriterEvidence = await assertNoWriter();
	let restoredGitIdentity: string[] | null = null;
	if (!parent && allowRestoredGitIdentity) {
		const git = (
			await readOnlyWorktreeGit(path, [
				"rev-parse",
				"--path-format=absolute",
				"--show-toplevel",
				"--git-common-dir",
				"--git-dir",
				"HEAD",
			])
		)
			.toString("utf8")
			.trimEnd()
			.split("\n");
		if (
			git.length === 4 &&
			git[0] === path &&
			git[1] === join(repoPath, ".git") &&
			dirname(git[2]) === join(git[1], "worktrees") &&
			/^[a-f0-9]{40,64}$/u.test(git[3])
		)
			restoredGitIdentity = git;
	}
	return { parent, binding, assertNoWriter, runtimeWriterEvidence, restoredGitIdentity };
}

export async function captureLocalRedeploymentState(
	request: LocalRedeploymentRequest,
	directory: string,
	label: string,
	preserveContents: boolean,
	requiredWorktreePaths: readonly string[] = [],
	{ inspectUnboundWorktrees = true }: { inspectUnboundWorktrees?: boolean } = {},
) {
	const target = join(directory, label);
	const projects = await listWorkspaceIndexEntries({ requireCompleteRead: true });
	const worktrees = new Set<string>();
	const boundGitParents = new Map<string, BoundWorktreeGitParent>();
	const explicitlyBoundPaths = new Set([
		request.sourceCheckoutPath,
		request.originatingTaskWorktreePath,
		...requiredWorktreePaths,
	]);
	const mappings = [];
	for (const project of projects) {
		assertLocalRedeploymentNotRevoked(directory);
		const state = await readLocalRedeploymentWorkspaceState(request, target, project.workspaceId);
		const projectPathMissing = await lstat(project.repoPath).then(
			() => false,
			(error: NodeJS.ErrnoException) => error.code === "ENOENT",
		);
		if (projectPathMissing)
			for (const [path, binding] of readBoundGitParentWorktrees(project, state)) {
				boundGitParents.set(path, binding);
				explicitlyBoundPaths.add(path);
			}
		await writeLocalRedeploymentJson(
			join(target, "consistent-workspace-states", `${project.workspaceId}.json`),
			state,
		);
		mappings.push({
			workspaceId: project.workspaceId,
			revision: state.revision,
			cards: state.board.columns
				.flatMap((column) => column.cards)
				.map((card) => ({ id: card.id, createdAt: card.createdAt })),
			sessions: Object.fromEntries(
				Object.entries(state.sessions).map(([id, summary]) => [
					id,
					{
						workspacePath: summary.workspacePath,
						runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId,
					},
				]),
			),
		});
		const boundCards = state.board.columns.flatMap((column) => {
			if (column.id === "in_progress" || column.id === "review" || column.id === "validation") return column.cards;
			if (inspectUnboundWorktrees) return [];
			return column.cards.filter((card) => isTaskClosureOperationProgressActive(card.taskClosureOperationProgress));
		});
		const boundTaskIds = new Set(boundCards.map((card) => card.id));
		const boundMainSessionIds = new Set(boundCards.map(resolveMainTaskConversationSessionId));
		for (const [sessionId, summary] of Object.entries(state.sessions)) {
			const { liveness } = resolveSessionFacets(summary);
			const scopedTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId;
			if (
				summary.workspacePath &&
				(liveness === "starting" ||
					liveness === "live" ||
					liveness === "retrying" ||
					boundMainSessionIds.has(sessionId) ||
					(scopedTaskId && boundTaskIds.has(scopedTaskId)))
			)
				explicitlyBoundPaths.add(summary.workspacePath);
		}
		if (!inspectUnboundWorktrees) {
			for (const card of boundCards) {
				const mainSessionId = resolveMainTaskConversationSessionId(card);
				if (card.worktreeMode === "inplace" || state.sessions[mainSessionId]?.workspacePath) continue;
				const worktreePath = getTaskWorktreePath(project.repoPath, card.id);
				try {
					await lstat(worktreePath);
					explicitlyBoundPaths.add(worktreePath);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
		}
		try {
			if (inspectUnboundWorktrees) {
				const registered = (
					await readOnlyWorktreeGit(project.repoPath, ["worktree", "list", "--porcelain", "-z"])
				).toString("utf8");
				for (const field of registered.split("\0"))
					if (field.startsWith("worktree ")) worktrees.add(field.slice(9));
			} else {
				const top = (await readOnlyWorktreeGit(project.repoPath, ["rev-parse", "--show-toplevel"]))
					.toString("utf8")
					.trim();
				if (!top || (await realpath(top)) !== (await realpath(project.repoPath)))
					throw new Error("注册项目的 Git 根已变化");
			}
			explicitlyBoundPaths.add(project.repoPath);
		} catch (error) {
			// 已删除的项目不等于部署丢失；仍保留其任务快照和不可读来源。
			await writeLocalRedeploymentJson(join(target, "unavailable-projects", `${project.workspaceId}.json`), {
				project,
				error: String(error),
			});
		}
	}
	for (const path of explicitlyBoundPaths) worktrees.add(path);
	const canonicalExplicitPaths = new Set(
		inspectUnboundWorktrees
			? await Promise.all(
					[...explicitlyBoundPaths].map(async (path) => {
						try {
							return await realpath(path);
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(path);
							throw error;
						}
					}),
				)
			: [],
	);
	const runtimeHome = await realpath(request.runtimeIdentity.runtimeHomeDirectoryPath);
	const historicalRoots = inspectUnboundWorktrees
		? historicalDeploymentArchiveDirectories.map((name) => join(runtimeHome, name))
		: [];
	const snapshots = [];
	const preservedInPlaceArchiveWorktrees: string[] = [];
	const preservedCanonicalWorktreePaths = new Set<string>();
	for (const path of [...worktrees].sort()) {
		assertLocalRedeploymentNotRevoked(directory);
		const canonicalWorktreePath = await realpath(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!canonicalWorktreePath) {
			snapshots.push({ path, missing: true });
			continue;
		}
		if (preservedCanonicalWorktreePaths.has(canonicalWorktreePath)) continue;
		preservedCanonicalWorktreePaths.add(canonicalWorktreePath);
		if (
			!canonicalExplicitPaths.has(canonicalWorktreePath) &&
			historicalRoots.some(
				(root) => canonicalWorktreePath === root || canonicalWorktreePath.startsWith(`${root}${sep}`),
			)
		) {
			preservedInPlaceArchiveWorktrees.push(canonicalWorktreePath);
			continue;
		}
		const gitParent = boundGitParents.get(path);
		// 只有原项目整个路径消失时才尝试普通文件保全。可读 Git 工作树保持原检查。
		if (
			gitParent &&
			path === canonicalWorktreePath &&
			(await readMissingWorktreeGitParent(path, gitParent.repoPath))
		) {
			const snapshot = await preserveWorktreeWithMissingGitParent(
				path,
				gitParent.repoPath,
				target,
				preserveContents,
				() => assertLocalRedeploymentNotRevoked(directory),
				() =>
					assertNoBoundMissingGitParentWorktreeWriter(path, gitParent, request.runtimeIdentity, () =>
						queryLocalRedeploymentRuntime(request, "runtime.getAgentSessionPtyHostDiagnostics"),
					),
			);
			snapshots.push(snapshot);
		} else {
			snapshots.push(await preserveLocalRedeploymentWorktree(canonicalWorktreePath, target, preserveContents));
		}
	}
	const result = {
		mappings,
		worktrees: snapshots,
		preservedInPlaceArchiveWorktrees,
		inspectedUnboundWorktrees: inspectUnboundWorktrees,
	};
	await writeLocalRedeploymentJson(join(target, "state-and-worktree-inventory.json"), result);
	return result;
}

export async function verifyLocalRedeploymentBoundMissingGitParentWorktreePreservation(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
) {
	const { request } = frozen;
	const beforeInventory = (await readLocalRedeploymentJson(
		join(directory, "before-publication/state-and-worktree-inventory.json"),
	)) as Awaited<ReturnType<typeof captureLocalRedeploymentState>> | null;
	if (!beforeInventory) throw new Error("发布前缺少状态保全清单");
	for (const before of beforeInventory.worktrees) {
		if (!("missingGitParent" in before)) continue;
		const { assertNoWriter } = await observeBoundWorktreeWithMissingGitParent(
			request,
			before.path,
			before.missingGitParent.repoPath,
		);
		await verifyPreservedMissingGitParentWorktreeCopy(join(directory, "before-publication"), before, () =>
			assertLocalRedeploymentNotRevoked(directory),
		);
		const current = await preserveWorktreeWithMissingGitParent(
			before.path,
			before.missingGitParent.repoPath,
			directory,
			false,
			() => assertLocalRedeploymentNotRevoked(directory),
			assertNoWriter,
		);
		if (
			JSON.stringify(before.missingGitParent) !== JSON.stringify(current.missingGitParent) ||
			JSON.stringify(before.sourceFingerprint) !== JSON.stringify(current.sourceFingerprint)
		)
			throw new LocalRedeploymentIdentityMismatch(`发布前失联工作树或 Git 指针已有变化：${before.path}`);
	}
}

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const localRedeploymentMigrationPreservationReceiptSchema = z.strictObject({
	schemaVersion: z.literal(1),
	executionId: z.uuid(),
	requestSha256: digestSchema,
	compatibilityEvidenceSha256: digestSchema,
	retiredWritersEvidenceSha256: digestSchema,
	resources: z
		.array(
			z.strictObject({
				write: localRedeploymentMigrationWriteSchema,
				state: z.enum(["preserved", "verified_absent"]),
				artifacts: z.array(
					z.strictObject({
						originalName: z.string(),
						path: z.string(),
						sha256: digestSchema,
						mode: z.number().int(),
					}),
				),
			}),
		)
		.min(1),
});
export type LocalRedeploymentMigrationPreservationReceipt = z.infer<
	typeof localRedeploymentMigrationPreservationReceiptSchema
>;

async function requireUnaliasedMigrationPath(runtimeHome: string, relativePath: string): Promise<string> {
	let current = runtimeHome;
	const parts = relativePath.split("/");
	for (const [index, part] of parts.entries()) {
		current = join(current, part);
		const metadata = await lstat(current).catch((error: unknown) => {
			if (index === parts.length - 1 && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		});
		if (metadata?.isSymbolicLink() || (index < parts.length - 1 && !metadata?.isDirectory()))
			throw new Error(`迁移保全路径不能沿链接或非目录前进：${relativePath}`);
	}
	return current;
}

async function writeScopedSnapshotFile(path: string, bytes: Buffer) {
	const file = await open(path, "wx", 0o600);
	try {
		await file.writeFile(bytes);
		await file.sync();
	} finally {
		await file.close();
	}
}

async function fsyncScopedSnapshotPath(path: string) {
	const file = await open(path, "r");
	try {
		await file.sync();
	} finally {
		await file.close();
	}
}

async function hashScopedSnapshotFile(path: string) {
	return (await hashRegularFileStream(path)).sha256;
}

async function copyLocalRedeploymentSqliteSnapshot(source: string, destination: string, reportProgress?: () => void) {
	const database = new Database(source, { readonly: true, fileMustExist: true });
	try {
		let fewestRemainingPages = Infinity;
		await database.backup(destination, {
			progress: ({ remainingPages }) => {
				if (remainingPages < fewestRemainingPages) {
					fewestRemainingPages = remainingPages;
					reportProgress?.();
				}
				return 100;
			},
		});
	} finally {
		database.close();
	}
	const quickCheckIssue = await verifySqliteDatabaseQuickCheckReadOnly(destination);
	if (quickCheckIssue) throw new Error(`运行时数据库备份未通过 SQLite 一致性核验：${source}（${quickCheckIssue}）`);
}

async function assertScopedSnapshotArtifactsIntact(
	directory: string,
	receipt: LocalRedeploymentMigrationPreservationReceipt,
) {
	const backupRoot = join(await realpath(directory), "migration-state-preservation");
	for (const { artifacts } of receipt.resources) {
		for (const artifact of artifacts) {
			const resolved = await realpath(artifact.path);
			if (
				resolved !== artifact.path ||
				!resolved.startsWith(`${backupRoot}${sep}`) ||
				!(await lstat(resolved)).isFile() ||
				(await hashScopedSnapshotFile(resolved)) !== artifact.sha256
			)
				throw new Error(`迁移原件摘要或归属变化：${artifact.path}`);
		}
	}
}

// The caller validates a migration-specific native writer retirement proof before each callback
// return. Snapshot creation never applies the migration or restores over newer state.
interface ScopedMigrationPreservationInput {
	request: LocalRedeploymentRequest;
	requestSha256: string;
	directory: string;
	admission: Extract<LocalRedeploymentStorageAdmissionReceipt, { kind: "migration" }>;
	verifyRetiredWriters: () => Promise<string>;
}

export async function preserveLocalRedeploymentMigrationWriteSet(
	input: ScopedMigrationPreservationInput,
): Promise<LocalRedeploymentMigrationPreservationReceipt> {
	const directory = await realpath(input.directory);
	const runtimeHome = await realpath(input.request.runtimeIdentity.runtimeHomeDirectoryPath);
	if (directory === runtimeHome || directory.startsWith(`${runtimeHome}${sep}`))
		throw new Error("迁移保全目录须独立于真实运行状态");
	return lockedFileSystem.withLock({ path: join(directory, "migration-preservation-single-flight") }, () =>
		captureLocalRedeploymentMigrationWriteSet(input, directory, runtimeHome),
	);
}

async function captureLocalRedeploymentMigrationWriteSet(
	input: ScopedMigrationPreservationInput,
	directory: string,
	runtimeHome: string,
): Promise<LocalRedeploymentMigrationPreservationReceipt> {
	const { request, admission } = input;
	if (
		admission.executionId !== request.executionId ||
		admission.requestSha256 !== input.requestSha256 ||
		admission.target.runtimeHomeDirectoryPath !== runtimeHome ||
		admission.target.runtimeHost !== request.runtimeIdentity.runtimeHost ||
		admission.target.runtimePort !== request.runtimeIdentity.runtimePort ||
		admission.candidateRelease.sourceCommit !== request.candidateSourceCommit
	)
		throw new Error("迁移准入回执与当前冻结请求或目标不匹配");
	assertLocalRedeploymentNotRevoked(directory);
	const retiredWritersEvidenceSha256 = digestSchema.parse(await input.verifyRetiredWriters());
	const receiptPath = join(directory, "migration-state-preservation-receipt.json");
	const writeSet = admission.migrations
		.flatMap((migration) => migration.writeSet)
		.map((write) => localRedeploymentMigrationWriteSchema.parse(write));
	const previousReceipt = await readLocalRedeploymentJson(receiptPath);
	if (previousReceipt) {
		const receipt = localRedeploymentMigrationPreservationReceiptSchema.parse(previousReceipt);
		if (
			receipt.executionId !== request.executionId ||
			receipt.requestSha256 !== admission.requestSha256 ||
			receipt.compatibilityEvidenceSha256 !== admission.compatibilityEvidenceSha256 ||
			receipt.retiredWritersEvidenceSha256 !== retiredWritersEvidenceSha256 ||
			JSON.stringify(receipt.resources.map((resource) => resource.write)) !== JSON.stringify(writeSet)
		)
			throw new Error("已有迁移保全回执与本次写入集合或退休写入者证据不一致");
		await assertScopedSnapshotArtifactsIntact(directory, receipt);
		if ((await input.verifyRetiredWriters()) !== retiredWritersEvidenceSha256)
			throw new Error("迁移快照重验期间退休写入者证据变化");
		assertLocalRedeploymentNotRevoked(directory);
		return receipt;
	}
	const backupRoot = join(directory, "migration-state-preservation");
	await mkdir(backupRoot, { recursive: true, mode: 0o700 });
	if ((await realpath(backupRoot)) !== backupRoot) throw new Error("迁移保全根被链接重定向");
	const attempt = join(backupRoot, randomUUID());
	await mkdir(attempt, { mode: 0o700 });
	const resources: LocalRedeploymentMigrationPreservationReceipt["resources"] = [];
	const seen = new Set<string>();
	for (const [index, write] of writeSet.entries()) {
		assertLocalRedeploymentNotRevoked(directory);
		const logicalPath = write.kind === "workspace_snapshot" ? `workspaces/${write.workspaceId}` : write.relativePath;
		const logicalKey = logicalPath.normalize("NFD").toUpperCase().toLowerCase();
		if (seen.has(logicalKey)) throw new Error(`迁移写入集合包含重复目标：${logicalPath}`);
		seen.add(logicalKey);
		const source = await requireUnaliasedMigrationPath(runtimeHome, logicalPath);
		const snapshotDirectory = join(attempt, String(index));
		const artifacts: LocalRedeploymentMigrationPreservationReceipt["resources"][number]["artifacts"] = [];
		await mkdir(snapshotDirectory, { mode: 0o700 });
		if (write.kind === "workspace_snapshot") {
			const snapshot = await readRegisteredWorkspaceRawSnapshot(runtimeHome, write.workspaceId);
			for (const { filename, bytes, mode } of snapshot.files) {
				const path = join(snapshotDirectory, filename);
				await writeScopedSnapshotFile(path, bytes);
				artifacts.push({ originalName: filename, path, sha256: localRedeploymentSha256(bytes), mode });
			}
		} else {
			if (
				logicalKey.startsWith("filesystem-kernel-write-locks/") ||
				/-(?:wal|shm)$/iu.test(logicalPath) ||
				(logicalKey.startsWith("workspaces/") &&
					[WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME, ...WORKSPACE_STATE_SNAPSHOT_PROJECTION_FILENAMES].some(
						(name) => logicalKey.endsWith(`/${name}`),
					)) ||
				(write.kind === "file" && /\.(?:sqlite|sqlite3|db)$/iu.test(logicalPath))
			)
				throw new Error(`迁移目标须使用权威快照、SQLite 在线备份或专用锁协议门禁：${logicalPath}`);
			const metadata = await lstat(source).catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			});
			if (metadata) {
				if (!metadata.isFile()) throw new Error(`按写入范围仅可保全普通文件：${logicalPath}`);
				const path = join(snapshotDirectory, basename(source));
				let sha256: string;
				if (write.kind === "sqlite") {
					await copyLocalRedeploymentSqliteSnapshot(source, path);
					await chmod(path, 0o600);
					await fsyncScopedSnapshotPath(path);
					sha256 = await hashScopedSnapshotFile(path);
				} else {
					const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
					try {
						const opened = await file.stat();
						if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino)
							throw new Error(`迁移源文件在读取前变化：${logicalPath}`);
						const bytes = await file.readFile();
						await writeScopedSnapshotFile(path, bytes);
						sha256 = localRedeploymentSha256(bytes);
						const current = await lstat(source);
						if (
							current.dev !== metadata.dev ||
							current.ino !== metadata.ino ||
							current.size !== metadata.size ||
							current.mtimeMs !== metadata.mtimeMs ||
							current.ctimeMs !== metadata.ctimeMs
						)
							throw new Error(`迁移源文件在保全期间变化：${logicalPath}`);
					} finally {
						await file.close();
					}
				}
				artifacts.push({ originalName: basename(source), path, sha256, mode: metadata.mode & 0o7777 });
			}
		}
		await fsyncScopedSnapshotPath(snapshotDirectory);
		resources.push({ write, state: artifacts.length ? "preserved" : "verified_absent", artifacts });
	}
	await fsyncScopedSnapshotPath(attempt);
	await fsyncScopedSnapshotPath(backupRoot);
	const receipt = localRedeploymentMigrationPreservationReceiptSchema.parse({
		schemaVersion: 1,
		executionId: request.executionId,
		requestSha256: admission.requestSha256,
		compatibilityEvidenceSha256: admission.compatibilityEvidenceSha256,
		retiredWritersEvidenceSha256,
		resources,
	});
	await assertScopedSnapshotArtifactsIntact(directory, receipt);
	if ((await input.verifyRetiredWriters()) !== retiredWritersEvidenceSha256)
		throw new Error("迁移快照采集期间退休写入者证据变化");
	assertLocalRedeploymentNotRevoked(directory);
	await writeLocalRedeploymentJson(receiptPath, receipt);
	return receipt;
}

export interface BackupLocalRedeploymentRuntimeStateOptions {
	nowEpochMs?: () => number;
	preservedVerificationMaxAgeMs?: number;
}

type ScannedRuntimeStateSourceItem =
	| {
			kind: "file";
			relativePath: string;
			sourcePath: string;
			stat: RuntimeStateStatSnapshot;
	  }
	| {
			kind: "symlink";
			relativePath: string;
			sourcePath: string;
			symlinkTarget: string;
	  }
	| {
			kind: "sqlite";
			relativePath: string;
			sourcePath: string;
			stat: RuntimeStateStatSnapshot;
			walStat: RuntimeStateStatSnapshot | null;
	  };

interface ScannedRuntimeStateSourceInventory {
	isRootDirectory: boolean;
	directoryModes: Record<string, number>;
	items: ScannedRuntimeStateSourceItem[];
}

function directoryModesEqual(left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>): boolean {
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (left[key] !== right[key]) return false;
	}
	return true;
}

export async function backupLocalRedeploymentRuntimeState(
	request: LocalRedeploymentRequest,
	directory: string,
	verifiedPredecessorBackupDirectories: readonly string[] = [],
	options?: BackupLocalRedeploymentRuntimeStateOptions,
): Promise<void> {
	const backupStartedAt = performance.now();
	const nowEpochMs = () => options?.nowEpochMs?.() ?? Date.now();
	const preservedVerificationMaxAgeMs =
		options?.preservedVerificationMaxAgeMs ?? DEFAULT_PRESERVED_VERIFICATION_TTL_MS;
	const canonicalDirectory = await realpath(directory);
	const canonicalVerifiedPredecessors = new Set<string>();
	const canonicalPredecessorList: Array<{ original: string; canonical: string }> = [];
	for (const predecessor of verifiedPredecessorBackupDirectories) {
		const canonical = await realpath(predecessor).catch(() => null);
		if (!canonical || canonicalVerifiedPredecessors.has(canonical)) continue;
		canonicalVerifiedPredecessors.add(canonical);
		canonicalPredecessorList.push({ original: predecessor, canonical });
	}
	let lastProgressReport = -Infinity;
	function reportBackupProgress(): void {
		const now = Date.now();
		if (process.connected && now - lastProgressReport >= 1_000) {
			lastProgressReport = now;
			process.send?.("runtime_state_backup_progress", () => undefined);
		}
	}
	reportBackupProgress();
	const backupRoot = join(directory, "preserved-runtime-state");
	const preservedInPlace = new Set([
		// 历史交接、复制与任务产物归档
		"codex-configuration-writer-bindings-and-sync",
		...historicalDeploymentArchiveDirectories,
		"task-handoff-artifacts",
		"task-validation-artifacts",
		"task-implementation-evidence",
		"verification-workspaces",
		"task-artifacts",
		"task-closure-preserved-artifacts",
		"task-scratch",
		// 退役与实验性观测归档
		"native-agent-fork-prompt-cache-measurements",
		// 瞬态写锁、进程心跳与原生探测
		"filesystem-kernel-write-locks",
		"task-closure-volume-write-locks",
		"task-lifecycle-operation-locks",
		"runtime-process-instance-heartbeats",
		"darwin-owned-process-native-probes",
		// 纯观测诊断日志与任务告警档案（AGENTS.md 明确不参与运行时决策）
		"diagnostic-event-journals",
		"runtime-process-logs",
		"task-session-start-diagnostics",
		"task-incident-event-archive",
		// 历史遗留测试 PTY 寿命记录目录（新测试默认已迁出生产 runtimeHome）
		"isolated-test-pty-lifetime-records",
	]);
	const skipped: string[] = [];
	const runtimeHome = request.runtimeIdentity.runtimeHomeDirectoryPath;
	const workspaceRoot = join(runtimeHome, "workspaces");
	const observedWorkspaceDirectoryNames = new Set<string>();
	const workspaceSnapshotFilenames = new Set<string>([
		WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME,
		...WORKSPACE_STATE_SNAPSHOT_PROJECTION_FILENAMES,
	]);
	const measurements = {
		inventoryScanElapsedMs: 0,
		contentHashElapsedMs: 0,
		hashedBytes: 0,
		hashedSourceBytes: 0,
		hashedPreservedBytes: 0,
		copyElapsedMs: 0,
		copiedBytes: 0,
		copiedFileCount: 0,
		checkpointVerificationElapsedMs: 0,
		reusedCheckpointCount: 0,
		reusedBytes: 0,
		reusedFileCount: 0,
		reusedFileBytes: 0,
		clonedFileCount: 0,
		clonedFileBytes: 0,
		fallbackCopiedUnchangedFileCount: 0,
		fallbackCopiedUnchangedBytes: 0,
		metadataOnlyVerifiedFileCount: 0,
		repairedCorruptFileCount: 0,
		totalElapsedMs: 0,
	};
	const referencedOwnerDirectories = new Set<string>();
	async function readRuntimeStateDirectory(path: string) {
		const start = performance.now();
		try {
			return (await readdir(path)).sort();
		} finally {
			measurements.inventoryScanElapsedMs += performance.now() - start;
		}
	}
	const currentEntryBackups: Array<{
		entryName: string;
		source: string;
		destination: string;
		sourceFingerprint: string | null;
		preservedFingerprint: string;
		preservedBytes: number;
		preservedFileCount: number;
		reusedFromPredecessor: boolean;
		reusedFromExecutionDirectory?: string;
	}> = [];
	function isRuntimeWorkspaceCommandExecutionArtifactDirectory(path: string): boolean {
		const runtimeHomeRelativePathSegments = relative(request.runtimeIdentity.runtimeHomeDirectoryPath, path).split(
			sep,
		);
		return (
			runtimeHomeRelativePathSegments.length === 3 &&
			runtimeHomeRelativePathSegments[0] === "workspaces" &&
			runtimeHomeRelativePathSegments[2] === "task-command-executions"
		);
	}
	function isUnpublishedNativeRuntimeAtomicWriteTemporaryFile(path: string): boolean {
		// 原生状态区的发布前临时文件可消失；用户资产与历史实验中的同形文件仍完整复制。
		const segments = relative(request.runtimeIdentity.runtimeHomeDirectoryPath, path).split(sep);
		return (
			(segments.length === 1 || segments[0] === "workspaces" || segments[0] === "agent-session-pty-host") &&
			isFilesystemKernelAtomicWriteTemporaryFilePath(path)
		);
	}
	function isRebuildableCodexCacheOrInternalLogFile(path: string): boolean {
		const [storageDirectory, ...subPath] = relative(request.runtimeIdentity.runtimeHomeDirectoryPath, path).split(
			sep,
		);
		if (storageDirectory !== "codex-conversation-storage-home") return false;
		if (
			subPath.length === 3 &&
			subPath[0] === "cache" &&
			(subPath[1] === "remote_plugin_catalog" || subPath[1] === "codex_apps_tools") &&
			/^[a-f0-9]+\.json$/u.test(subPath[2] ?? "")
		)
			return true;
		return (
			subPath.length === 1 && (subPath[0] === "models_cache.json" || /^logs_[^/]+\.sqlite$/u.test(subPath[0] ?? ""))
		);
	}
	async function hashMeasuredFileStream(
		path: string,
		side: "source" | "preserved",
	): Promise<{ sha256: string; bytesRead: number; statSnapshot: RuntimeStateStatSnapshot }> {
		const start = performance.now();
		try {
			return await hashRegularFileStream(path, {
				assertNotRevoked: () => assertLocalRedeploymentNotRevoked(directory),
				onBytesHashed: (bytes) => {
					measurements.hashedBytes += bytes;
					if (side === "source") measurements.hashedSourceBytes += bytes;
					else measurements.hashedPreservedBytes += bytes;
				},
				reportProgress: reportBackupProgress,
			});
		} finally {
			measurements.contentHashElapsedMs += performance.now() - start;
		}
	}
	const isEmptyWalStat = (walStat: RuntimeStateStatSnapshot | null): boolean => walStat === null || walStat.size === 0;
	const walStatsStructurallyEqual = (
		left: RuntimeStateStatSnapshot | null,
		right: RuntimeStateStatSnapshot | null,
	): boolean => {
		if (isEmptyWalStat(left) && isEmptyWalStat(right)) return true;
		if (left === null || right === null) return false;
		return statSnapshotsEqual(left, right);
	};
	async function readOptionalWalStat(sqliteSourcePath: string): Promise<RuntimeStateStatSnapshot | null> {
		return readStatSnapshot(`${sqliteSourcePath}-wal`).then(
			({ stats, snapshot }) => (stats.isFile() ? snapshot : null),
			(error: unknown) => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			},
		);
	}
	async function scanRuntimeStateEntryMetadata(
		entryRootPath: string,
		hasWorkspaceSnapshot: boolean,
		recordSkipped: boolean,
	): Promise<ScannedRuntimeStateSourceInventory | null> {
		assertLocalRedeploymentNotRevoked(directory);
		if (
			isRuntimeWorkspaceCommandExecutionArtifactDirectory(entryRootPath) ||
			isUnpublishedNativeRuntimeAtomicWriteTemporaryFile(entryRootPath)
		) {
			if (recordSkipped) skipped.push(entryRootPath);
			return null;
		}
		const scanStart = performance.now();
		const { stats: rootStats, snapshot: rootSnapshot } = await readStatSnapshot(entryRootPath);
		measurements.inventoryScanElapsedMs += performance.now() - scanStart;
		reportBackupProgress();
		if (
			rootStats.isSocket() ||
			entryRootPath.endsWith("-wal") ||
			entryRootPath.endsWith("-shm") ||
			(rootStats.isFile() && isRebuildableCodexCacheOrInternalLogFile(entryRootPath))
		) {
			if (recordSkipped) skipped.push(entryRootPath);
			return null;
		}
		if (rootStats.isSymbolicLink()) {
			return {
				isRootDirectory: false,
				directoryModes: {},
				items: [
					{
						kind: "symlink",
						relativePath: "",
						sourcePath: entryRootPath,
						symlinkTarget: await readlink(entryRootPath),
					},
				],
			};
		}
		if (rootStats.isFile()) {
			if (/\.(?:sqlite|sqlite3|db)$/u.test(entryRootPath)) {
				return {
					isRootDirectory: false,
					directoryModes: {},
					items: [
						{
							kind: "sqlite",
							relativePath: "",
							sourcePath: entryRootPath,
							stat: rootSnapshot,
							walStat: await readOptionalWalStat(entryRootPath),
						},
					],
				};
			}
			return {
				isRootDirectory: false,
				directoryModes: {},
				items: [{ kind: "file", relativePath: "", sourcePath: entryRootPath, stat: rootSnapshot }],
			};
		}
		if (!rootStats.isDirectory()) throw new Error(`运行时状态包含无法保全的文件类型：${entryRootPath}`);
		const directoryModes: Record<string, number> = { "": rootSnapshot.mode };
		const items: ScannedRuntimeStateSourceItem[] = [];
		async function walkDirectory(currentDirectory: string, relativeDirectory: string): Promise<void> {
			for (const childName of await readRuntimeStateDirectory(currentDirectory)) {
				assertLocalRedeploymentNotRevoked(directory);
				if (hasWorkspaceSnapshot && relativeDirectory === "" && workspaceSnapshotFilenames.has(childName)) continue;
				const childPath = join(currentDirectory, childName);
				if (
					isRuntimeWorkspaceCommandExecutionArtifactDirectory(childPath) ||
					isUnpublishedNativeRuntimeAtomicWriteTemporaryFile(childPath)
				) {
					if (recordSkipped) skipped.push(childPath);
					continue;
				}
				const statStart = performance.now();
				const { stats: childStats, snapshot: childSnapshot } = await readStatSnapshot(childPath);
				measurements.inventoryScanElapsedMs += performance.now() - statStart;
				reportBackupProgress();
				if (
					childStats.isSocket() ||
					childPath.endsWith("-wal") ||
					childPath.endsWith("-shm") ||
					(childStats.isFile() && isRebuildableCodexCacheOrInternalLogFile(childPath))
				) {
					if (recordSkipped) skipped.push(childPath);
					continue;
				}
				const childRelativePath = normalizeManifestRelativePath(
					relativeDirectory ? `${relativeDirectory}/${childName}` : childName,
				);
				if (childStats.isDirectory()) {
					directoryModes[childRelativePath] = childSnapshot.mode;
					await walkDirectory(childPath, childRelativePath);
				} else if (childStats.isSymbolicLink()) {
					items.push({
						kind: "symlink",
						relativePath: childRelativePath,
						sourcePath: childPath,
						symlinkTarget: await readlink(childPath),
					});
				} else if (childStats.isFile()) {
					if (/\.(?:sqlite|sqlite3|db)$/u.test(childPath)) {
						items.push({
							kind: "sqlite",
							relativePath: childRelativePath,
							sourcePath: childPath,
							stat: childSnapshot,
							walStat: await readOptionalWalStat(childPath),
						});
					} else {
						items.push({
							kind: "file",
							relativePath: childRelativePath,
							sourcePath: childPath,
							stat: childSnapshot,
						});
					}
				} else {
					throw new Error(`运行时状态包含无法保全的文件类型：${childPath}`);
				}
			}
		}
		await walkDirectory(entryRootPath, "");
		items.sort((left, right) => compareDeterministicCodeUnits(left.relativePath, right.relativePath));
		return { isRootDirectory: true, directoryModes, items };
	}
	async function preserveRuntimeStateEntry(name: string, workspaceId?: string): Promise<void> {
		const source = join(runtimeHome, name);
		if (
			preservedInPlace.has(name) ||
			isUnpublishedNativeRuntimeAtomicWriteTemporaryFile(source) ||
			resolve(directory) === resolve(source) ||
			resolve(directory).startsWith(`${resolve(source)}/`)
		) {
			skipped.push(source);
			return;
		}
		const sourceMetadataBeforeCapture = await lstat(source).catch((error: NodeJS.ErrnoException) => {
			if (workspaceId && error.code === "ENOENT") return null;
			throw error;
		});
		if (
			!workspaceId &&
			dirname(name) === "workspaces" &&
			sourceMetadataBeforeCapture?.isDirectory() &&
			(await readRuntimeStateDirectory(source)).includes(WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME)
		)
			throw Object.assign(new Error("工作区事务日志缺少登记归属"), {
				code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
				path: join(source, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME),
			});
		const receiptRelativePath = join("runtime-backup-checkpoints", `${localRedeploymentSha256(name)}.json`);
		const receiptPath = join(directory, receiptRelativePath);
		async function readReusableCheckpoint(path: string): Promise<Record<string, unknown> | null> {
			const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (!bytes) return null;
			try {
				const parsed = JSON.parse(bytes.toString("utf8"));
				return parsed && typeof parsed === "object" && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: null;
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
				await writeLocalRedeploymentJson(
					join(
						directory,
						"runtime-backup-rejected-checkpoints",
						`${localRedeploymentSha256(path + localRedeploymentSha256(bytes))}.json`,
					),
					{ checkpointPath: path, originalBytesBase64: bytes.toString("base64") },
				);
				return null;
			}
		}
		interface VerifiedPredecessorCheckpoint {
			checkpoint: RuntimeStateBackupCheckpointManifestV2;
			checkpointDirectory: string;
			receiptOwnerDirectory: string;
			canonicalOwnerDirectory: string;
			canonicalDestination: string;
			isLocalCheckpoint: boolean;
		}
		interface RawPreviousWorkspaceGuard {
			source?: string;
			workspaceSnapshotKind?: "uninitialized" | "legacy" | "journal" | "projection";
		}
		let rawPreviousForWorkspaceGuard: RawPreviousWorkspaceGuard | null = null;
		async function validatePredecessorCandidate(
			raw: Record<string, unknown>,
			checkpointDirectory: string,
			canonicalCheckpointDirectory: string,
			isLocalCheckpoint: boolean,
		): Promise<VerifiedPredecessorCheckpoint | null> {
			const parsed = runtimeStateBackupCheckpointManifestV2Schema.safeParse(raw);
			if (!parsed.success) return null;
			const checkpoint = parsed.data;
			if (checkpoint.source !== source) return null;
			const receiptOwnerDirectory = checkpoint.reusedFromExecutionDirectory ?? checkpointDirectory;
			const canonicalOwnerDirectory = await realpath(receiptOwnerDirectory).catch(() => null);
			const verifiedReceiptOwner =
				canonicalOwnerDirectory !== null &&
				(canonicalOwnerDirectory === canonicalCheckpointDirectory ||
					canonicalVerifiedPredecessors.has(canonicalOwnerDirectory));
			if (!verifiedReceiptOwner) return null;
			const verifiedDestination = await resolveVerifiedBackupDestinationWithinOwner({
				canonicalOwnerDirectory,
				entryName: name,
				candidateDestination: checkpoint.destination,
			});
			if (!verifiedDestination) return null;
			const expectedPreservedFingerprint = computeDirectoryFingerprintFromFileManifest(
				checkpoint.fileManifest,
				checkpoint.directoryModes,
			);
			if (expectedPreservedFingerprint !== checkpoint.preservedFingerprint) return null;
			return {
				checkpoint,
				checkpointDirectory,
				receiptOwnerDirectory,
				canonicalOwnerDirectory,
				canonicalDestination: verifiedDestination,
				isLocalCheckpoint,
			};
		}
		let verifiedPredecessor: VerifiedPredecessorCheckpoint | null = null;
		const localRawCheckpoint = await readReusableCheckpoint(receiptPath);
		if (localRawCheckpoint) {
			rawPreviousForWorkspaceGuard = localRawCheckpoint as RawPreviousWorkspaceGuard;
			verifiedPredecessor = await validatePredecessorCandidate(
				localRawCheckpoint,
				directory,
				canonicalDirectory,
				true,
			);
		}
		if (!verifiedPredecessor) {
			for (const candidate of canonicalPredecessorList) {
				const raw = await readReusableCheckpoint(join(candidate.original, receiptRelativePath));
				if (!raw) continue;
				rawPreviousForWorkspaceGuard ??= raw as RawPreviousWorkspaceGuard;
				const validated = await validatePredecessorCandidate(raw, candidate.original, candidate.canonical, false);
				if (validated) {
					verifiedPredecessor = validated;
					break;
				}
			}
		}
		const priorFailure = pendingEntries.get(name);
		let workspaceSnapshotKind: "uninitialized" | "legacy" | "journal" | "projection" | undefined;
		let initializedWorkspaceSnapshotObserved =
			(rawPreviousForWorkspaceGuard?.source === source &&
				rawPreviousForWorkspaceGuard.workspaceSnapshotKind !== "uninitialized") ||
			priorFailure?.code === "WORKSPACE_SNAPSHOT_UNAVAILABLE";
		const readWorkspaceSnapshot = workspaceId
			? async () => {
					const snapshot = await readRegisteredWorkspaceRawSnapshot(runtimeHome, workspaceId);
					if (snapshot.kind === "uninitialized" && initializedWorkspaceSnapshotObserved)
						throw Object.assign(new Error("已有保全或失败证据的工作区缺少状态"), {
							code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
							path: join(source, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME),
						});
					workspaceSnapshotKind = snapshot.kind;
					initializedWorkspaceSnapshotObserved ||= snapshot.kind !== "uninitialized";
					return snapshot;
				}
			: undefined;
		if (!sourceMetadataBeforeCapture || (workspaceId && !sourceMetadataBeforeCapture.isDirectory())) {
			if (
				readWorkspaceSnapshot &&
				!sourceMetadataBeforeCapture &&
				rawPreviousForWorkspaceGuard?.source !== source &&
				!priorFailure?.code &&
				!observedWorkspaceDirectoryNames.has(name) &&
				(await readWorkspaceSnapshot()).kind === "uninitialized"
			)
				return;
			throw Object.assign(new Error("已观察到的工作区快照目录缺失或类型无效"), {
				code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
				path: source,
				syscall: "lstat_workspace_directory",
			});
		}
		const scanned = await scanRuntimeStateEntryMetadata(source, Boolean(readWorkspaceSnapshot), true);
		if (scanned === null) return;
		const captureClockEpochMs = nowEpochMs();

		type PredecessorPreservedCheckResult =
			| {
					intact: true;
					preservedFilePath: string;
					verifiedAtEpochMs: number;
					metadataOnly: boolean;
					refreshedVerification: boolean;
			  }
			| { intact: false; corrupt: boolean };
		type SourceMatchCheckResult =
			| {
					unchanged: true;
					metadataOnly: boolean;
			  }
			| { unchanged: false };

		const predecessorEntryByRelativePath = new Map<string, RuntimeStateFileManifestEntry>(
			(verifiedPredecessor?.checkpoint.fileManifest ?? []).map((entry) => [entry.relativePath, entry]),
		);
		const preservedCheckCache = new Map<string, PredecessorPreservedCheckResult>();
		const sourceMatchCache = new Map<string, SourceMatchCheckResult>();
		const corruptFilesCounted = new Set<string>();
		const countCorruptPredecessorFileOnce = (relativePath: string) => {
			if (corruptFilesCounted.has(relativePath)) return;
			corruptFilesCounted.add(relativePath);
			measurements.repairedCorruptFileCount++;
		};

		async function verifyPredecessorPreservedEntry(
			predecessor: VerifiedPredecessorCheckpoint,
			predecessorEntry: RuntimeStateFileManifestEntry,
		): Promise<PredecessorPreservedCheckResult> {
			const cached = preservedCheckCache.get(predecessorEntry.relativePath);
			if (cached) return cached;
			const result = await (async (): Promise<PredecessorPreservedCheckResult> => {
				if (predecessorEntry.preservedRelativePath.split("/").includes("..")) {
					return { intact: false, corrupt: true };
				}
				const preservedFilePath = joinManifestRelativePath(
					predecessor.canonicalDestination,
					predecessorEntry.preservedRelativePath,
				);
				if (!isPathEqualOrInside(preservedFilePath, predecessor.canonicalDestination)) {
					return { intact: false, corrupt: true };
				}
				if (
					predecessorEntry.preservedRelativePath !== "" &&
					!(await isUnaliasedDirectoryPathInsideRoot(predecessor.canonicalDestination, dirname(preservedFilePath)))
				) {
					return { intact: false, corrupt: true };
				}
				const statResult = await readStatSnapshot(preservedFilePath).catch(() => null);
				if (!statResult) return { intact: false, corrupt: true };
				if (predecessorEntry.kind === "symlink") {
					if (!statResult.stats.isSymbolicLink()) return { intact: false, corrupt: true };
					const target = await readlink(preservedFilePath).catch(() => null);
					if (target !== predecessorEntry.symlinkTarget) return { intact: false, corrupt: true };
					return {
						intact: true,
						preservedFilePath,
						verifiedAtEpochMs: predecessorEntry.verifiedAtEpochMs,
						metadataOnly: false,
						refreshedVerification: false,
					};
				}
				if (!statResult.stats.isFile()) return { intact: false, corrupt: true };
				if (
					canTrustPreservedMetadataWithoutHash(
						statResult.snapshot,
						predecessorEntry,
						captureClockEpochMs,
						preservedVerificationMaxAgeMs,
					)
				) {
					return {
						intact: true,
						preservedFilePath,
						verifiedAtEpochMs: predecessorEntry.verifiedAtEpochMs,
						metadataOnly: true,
						refreshedVerification: false,
					};
				}
				if (
					statResult.snapshot.size !== predecessorEntry.preservedStat.size ||
					statResult.snapshot.mode !== predecessorEntry.preservedStat.mode
				) {
					return { intact: false, corrupt: true };
				}
				const hashed = await hashMeasuredFileStream(preservedFilePath, "preserved").catch(() => null);
				if (!hashed || hashed.sha256 !== predecessorEntry.preservedSha256) {
					return { intact: false, corrupt: true };
				}
				const refreshed = captureClockEpochMs - predecessorEntry.verifiedAtEpochMs > preservedVerificationMaxAgeMs;
				return {
					intact: true,
					preservedFilePath,
					verifiedAtEpochMs: refreshed ? captureClockEpochMs : predecessorEntry.verifiedAtEpochMs,
					metadataOnly: false,
					refreshedVerification: refreshed,
				};
			})();
			preservedCheckCache.set(predecessorEntry.relativePath, result);
			return result;
		}

		async function verifySourceItemMatchesPredecessor(
			predecessor: VerifiedPredecessorCheckpoint,
			item: ScannedRuntimeStateSourceItem,
			predecessorEntry: RuntimeStateFileManifestEntry,
		): Promise<SourceMatchCheckResult> {
			const cached = sourceMatchCache.get(item.relativePath);
			if (cached) return cached;
			const result = await (async (): Promise<SourceMatchCheckResult> => {
				if (item.kind !== predecessorEntry.kind) return { unchanged: false };
				if (item.kind === "symlink" && predecessorEntry.kind === "symlink") {
					return item.symlinkTarget === predecessorEntry.symlinkTarget
						? { unchanged: true, metadataOnly: false }
						: { unchanged: false };
				}
				if (item.kind === "file" && predecessorEntry.kind === "file") {
					if (
						canTrustSourceMetadataWithoutHash(
							item.stat,
							predecessorEntry.sourceStat,
							predecessor.checkpoint.capturedAtEpochMs,
							captureClockEpochMs,
						)
					) {
						return { unchanged: true, metadataOnly: true };
					}
					if (
						item.stat.size !== predecessorEntry.sourceStat.size ||
						item.stat.mode !== predecessorEntry.sourceStat.mode
					) {
						return { unchanged: false };
					}
					if (
						item.stat.size > SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
						!statSnapshotsEqual(item.stat, predecessorEntry.sourceStat)
					) {
						return { unchanged: false };
					}
					const hashed = await hashMeasuredFileStream(item.sourcePath, "source");
					return hashed.sha256 === predecessorEntry.sourceSha256
						? { unchanged: true, metadataOnly: false }
						: { unchanged: false };
				}
				if (item.kind === "sqlite" && predecessorEntry.kind === "sqlite") {
					if (predecessorEntry.concurrentlyMutatedDuringCapture) return { unchanged: false };
					let mainMetadataOnly = false;
					if (
						canTrustSourceMetadataWithoutHash(
							item.stat,
							predecessorEntry.sourceStat,
							predecessor.checkpoint.capturedAtEpochMs,
							captureClockEpochMs,
						)
					) {
						mainMetadataOnly = true;
					} else if (
						item.stat.size !== predecessorEntry.sourceStat.size ||
						item.stat.mode !== predecessorEntry.sourceStat.mode
					) {
						return { unchanged: false };
					} else if (
						item.stat.size > SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
						!statSnapshotsEqual(item.stat, predecessorEntry.sourceStat)
					) {
						return { unchanged: false };
					} else if (predecessorEntry.sourceSha256 === null) {
						return { unchanged: false };
					} else {
						const hashedMain = await hashMeasuredFileStream(item.sourcePath, "source");
						if (hashedMain.sha256 !== predecessorEntry.sourceSha256) return { unchanged: false };
					}
					let walMetadataOnly = false;
					if (isEmptyWalStat(item.walStat) && isEmptyWalStat(predecessorEntry.walStat)) {
						walMetadataOnly = true;
					} else if (isEmptyWalStat(item.walStat) || isEmptyWalStat(predecessorEntry.walStat)) {
						return { unchanged: false };
					} else if (
						item.walStat !== null &&
						predecessorEntry.walStat !== null &&
						canTrustSourceMetadataWithoutHash(
							item.walStat,
							predecessorEntry.walStat,
							predecessor.checkpoint.capturedAtEpochMs,
							captureClockEpochMs,
						)
					) {
						walMetadataOnly = true;
					} else if (
						item.walStat === null ||
						predecessorEntry.walStat === null ||
						item.walStat.size !== predecessorEntry.walStat.size
					) {
						return { unchanged: false };
					} else if (
						item.walStat.size > SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
						!statSnapshotsEqual(item.walStat, predecessorEntry.walStat)
					) {
						return { unchanged: false };
					} else if (predecessorEntry.walSha256 === null) {
						return { unchanged: false };
					} else {
						const hashedWal = await hashMeasuredFileStream(`${item.sourcePath}-wal`, "source").catch(
							(error: unknown) => {
								if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
								throw error;
							},
						);
						if (!hashedWal || hashedWal.sha256 !== predecessorEntry.walSha256) return { unchanged: false };
					}
					return { unchanged: true, metadataOnly: mainMetadataOnly && walMetadataOnly };
				}
				return { unchanged: false };
			})();
			sourceMatchCache.set(item.relativePath, result);
			return result;
		}

		// 1) 尝试整条目指针复用（0 拷贝、0 克隆、冷大文件 0 字节重读）
		if (verifiedPredecessor && verifiedPredecessor.checkpoint.sourceFingerprint !== null) {
			const checkpointStarted = performance.now();
			let canReuseWholeEntry = directoryModesEqual(
				scanned.directoryModes,
				verifiedPredecessor.checkpoint.directoryModes,
			);
			const predecessorWorkspaceEntries = verifiedPredecessor.checkpoint.fileManifest.filter(
				(entry) => entry.kind === "workspace_snapshot_file",
			);
			const predecessorOrdinaryEntries = verifiedPredecessor.checkpoint.fileManifest.filter(
				(entry) => entry.kind !== "workspace_snapshot_file",
			);
			if (canReuseWholeEntry && predecessorOrdinaryEntries.length !== scanned.items.length) {
				canReuseWholeEntry = false;
			}
			// 核验旧副本的实际目录结构、目录权限及无多余文件（仅 metadata 扫描，不读任何文件字节）。
			if (canReuseWholeEntry && scanned.isRootDirectory) {
				const expectedDirPaths = new Set(Object.keys(verifiedPredecessor.checkpoint.directoryModes));
				const expectedFilePaths = new Set(
					verifiedPredecessor.checkpoint.fileManifest.map((entry) => entry.preservedRelativePath),
				);
				const observedDirModes: Record<string, number> = {};
				const walkPreservedStructure = async (currentDir: string, relativeDir: string): Promise<boolean> => {
					if (!(await isUnaliasedDirectoryPathInsideRoot(verifiedPredecessor.canonicalDestination, currentDir)))
						return false;
					const dirStat = await readStatSnapshot(currentDir).catch(() => null);
					if (!dirStat?.stats.isDirectory()) return false;
					if (verifiedPredecessor.checkpoint.directoryModes[relativeDir] !== dirStat.snapshot.mode) return false;
					observedDirModes[relativeDir] = dirStat.snapshot.mode;
					const entries = await readRuntimeStateDirectory(currentDir).catch(() => null);
					if (!entries) return false;
					for (const childName of entries) {
						const childRel = normalizeManifestRelativePath(
							relativeDir ? `${relativeDir}/${childName}` : childName,
						);
						const childPath = join(currentDir, childName);
						const childStat = await readStatSnapshot(childPath).catch(() => null);
						if (!childStat) return false;
						if (childStat.stats.isDirectory()) {
							if (!expectedDirPaths.has(childRel)) return false;
							if (!(await walkPreservedStructure(childPath, childRel))) return false;
						} else if (!expectedFilePaths.has(childRel)) {
							return false;
						}
					}
					return true;
				};
				if (
					!(await walkPreservedStructure(verifiedPredecessor.canonicalDestination, "")) ||
					!directoryModesEqual(observedDirModes, verifiedPredecessor.checkpoint.directoryModes)
				) {
					canReuseWholeEntry = false;
				}
			}
			let metadataOnlyInEntry = 0;
			let anyVerificationRefreshed = false;
			let anySourceRacyReverified = false;
			const updatedVerifiedAtByPath = new Map<string, number>();

			if (canReuseWholeEntry && readWorkspaceSnapshot) {
				const liveSnapshot = await readWorkspaceSnapshot();
				if (
					verifiedPredecessor.checkpoint.workspaceSnapshotKind !== liveSnapshot.kind ||
					predecessorWorkspaceEntries.length !== liveSnapshot.files.length
				) {
					canReuseWholeEntry = false;
				} else {
					const predByFilename = new Map(
						predecessorWorkspaceEntries.map((entry) => [entry.relativePath, entry] as const),
					);
					for (const { filename, bytes, mode } of liveSnapshot.files) {
						const pred = predByFilename.get(filename);
						if (!pred || pred.mode !== mode) {
							canReuseWholeEntry = false;
							break;
						}
						const hashStart = performance.now();
						const sha256 = localRedeploymentSha256(bytes);
						measurements.contentHashElapsedMs += performance.now() - hashStart;
						measurements.hashedBytes += bytes.length;
						measurements.hashedSourceBytes += bytes.length;
						if (sha256 !== pred.sourceSha256) {
							canReuseWholeEntry = false;
							break;
						}
						const preservedCheck = await verifyPredecessorPreservedEntry(verifiedPredecessor, pred);
						if (!preservedCheck.intact) {
							if (preservedCheck.corrupt) countCorruptPredecessorFileOnce(pred.relativePath);
							canReuseWholeEntry = false;
							break;
						}
						if (preservedCheck.metadataOnly) metadataOnlyInEntry++;
						if (preservedCheck.refreshedVerification) anyVerificationRefreshed = true;
						updatedVerifiedAtByPath.set(pred.relativePath, preservedCheck.verifiedAtEpochMs);
					}
				}
			}

			if (canReuseWholeEntry) {
				for (const item of scanned.items) {
					const pred = predecessorEntryByRelativePath.get(item.relativePath);
					if (!pred) {
						canReuseWholeEntry = false;
						break;
					}
					const sourceCheck = await verifySourceItemMatchesPredecessor(verifiedPredecessor, item, pred);
					if (!sourceCheck.unchanged) {
						canReuseWholeEntry = false;
						break;
					}
					const preservedCheck = await verifyPredecessorPreservedEntry(verifiedPredecessor, pred);
					if (!preservedCheck.intact) {
						if (preservedCheck.corrupt) countCorruptPredecessorFileOnce(pred.relativePath);
						canReuseWholeEntry = false;
						break;
					}
					if (sourceCheck.metadataOnly && preservedCheck.metadataOnly) metadataOnlyInEntry++;
					if (
						!sourceCheck.metadataOnly &&
						(item.kind === "file" || item.kind === "sqlite") &&
						item.stat.size > SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
						!isStatWithinRacyWindow(item.stat, captureClockEpochMs)
					) {
						anySourceRacyReverified = true;
					}
					if (preservedCheck.refreshedVerification) anyVerificationRefreshed = true;
					updatedVerifiedAtByPath.set(pred.relativePath, preservedCheck.verifiedAtEpochMs);
				}
			}

			measurements.checkpointVerificationElapsedMs += performance.now() - checkpointStarted;
			if (canReuseWholeEntry) {
				const stats = computeManifestPreservedStats(verifiedPredecessor.checkpoint.fileManifest);
				measurements.reusedCheckpointCount++;
				measurements.reusedBytes += stats.preservedBytes;
				measurements.reusedFileCount += stats.preservedFileCount;
				measurements.reusedFileBytes += stats.preservedBytes;
				measurements.metadataOnlyVerifiedFileCount += metadataOnlyInEntry;
				if (verifiedPredecessor.canonicalOwnerDirectory !== canonicalDirectory) {
					referencedOwnerDirectories.add(verifiedPredecessor.canonicalOwnerDirectory);
				}
				if (!verifiedPredecessor.isLocalCheckpoint || anyVerificationRefreshed || anySourceRacyReverified) {
					const updatedManifest = verifiedPredecessor.checkpoint.fileManifest.map((entry) => {
						const refreshedAt = updatedVerifiedAtByPath.get(entry.relativePath);
						return refreshedAt !== undefined && refreshedAt !== entry.verifiedAtEpochMs
							? { ...entry, verifiedAtEpochMs: refreshedAt }
							: entry;
					});
					const nextReusedFrom = verifiedPredecessor.isLocalCheckpoint
						? verifiedPredecessor.checkpoint.reusedFromExecutionDirectory
						: verifiedPredecessor.receiptOwnerDirectory;
					await writeLocalRedeploymentJson(receiptPath, {
						...verifiedPredecessor.checkpoint,
						capturedAtEpochMs: anySourceRacyReverified
							? captureClockEpochMs
							: verifiedPredecessor.checkpoint.capturedAtEpochMs,
						...(nextReusedFrom ? { reusedFromExecutionDirectory: nextReusedFrom } : {}),
						fileManifest: updatedManifest,
					});
				}
				currentEntryBackups.push({
					entryName: name,
					source,
					destination: verifiedPredecessor.checkpoint.destination,
					sourceFingerprint: verifiedPredecessor.checkpoint.sourceFingerprint ?? null,
					preservedFingerprint: verifiedPredecessor.checkpoint.preservedFingerprint,
					preservedBytes: stats.preservedBytes,
					preservedFileCount: stats.preservedFileCount,
					reusedFromPredecessor: !verifiedPredecessor.isLocalCheckpoint,
					...(verifiedPredecessor.canonicalOwnerDirectory !== canonicalDirectory
						? { reusedFromExecutionDirectory: verifiedPredecessor.receiptOwnerDirectory }
						: {}),
				});
				return;
			}
		}

		// 2) 文件级增量捕获（未变子文件 CoW 克隆组装，变更/损坏/新增文件单遍流式拷贝哈希或 SQLite 在线备份）
		const initialDestination = join(backupRoot, name);
		const initialBackupExists = await lstat(initialDestination).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		});
		const captureDirectory = join(directory, "runtime-state-backup-capture-attempts", randomUUID());
		const capturedEntry = join(captureDirectory, basename(name));
		await mkdir(captureDirectory, { recursive: true });

		const newFileManifest: RuntimeStateFileManifestEntry[] = [];
		const copyStarted = performance.now();
		try {
			if (scanned.isRootDirectory) {
				const sortedDirectories = Object.keys(scanned.directoryModes).sort(
					(left, right) => left.length - right.length || left.localeCompare(right),
				);
				for (const relDir of sortedDirectories) {
					await mkdir(joinManifestRelativePath(capturedEntry, relDir), { recursive: true });
				}
			}

			for (const item of scanned.items) {
				assertLocalRedeploymentNotRevoked(directory);
				const destPath = joinManifestRelativePath(capturedEntry, item.relativePath);
				let clonedFromPredecessor = false;
				if (verifiedPredecessor) {
					const pred = predecessorEntryByRelativePath.get(item.relativePath);
					if (pred && pred.kind === item.kind) {
						const verifyStarted = performance.now();
						const sourceCheck = await verifySourceItemMatchesPredecessor(verifiedPredecessor, item, pred);
						if (sourceCheck.unchanged) {
							const preservedCheck = await verifyPredecessorPreservedEntry(verifiedPredecessor, pred);
							measurements.checkpointVerificationElapsedMs += performance.now() - verifyStarted;
							if (!preservedCheck.intact) {
								if (preservedCheck.corrupt) countCorruptPredecessorFileOnce(pred.relativePath);
							} else {
								if (item.kind === "symlink" && pred.kind === "symlink") {
									await mkdir(dirname(destPath), { recursive: true });
									await symlink(item.symlinkTarget, destPath);
									if ((await readlink(destPath)) !== item.symlinkTarget) {
										throw new Error(`已保留符号链接目标不一致：${destPath}`);
									}
									newFileManifest.push({
										...pred,
										verifiedAtEpochMs: preservedCheck.verifiedAtEpochMs,
									});
									measurements.clonedFileCount++;
									clonedFromPredecessor = true;
								} else if (
									(item.kind === "file" && pred.kind === "file") ||
									(item.kind === "sqlite" && pred.kind === "sqlite")
								) {
									const { preservedStat, usedCopyOnWrite } = await cloneVerifiedPreservedFile({
										predecessorFilePath: preservedCheck.preservedFilePath,
										destinationPath: destPath,
										expectedMode: pred.preservedStat.mode,
									});
									if (usedCopyOnWrite) {
										measurements.clonedFileCount++;
										measurements.clonedFileBytes += preservedStat.size;
									} else {
										measurements.fallbackCopiedUnchangedFileCount++;
										measurements.fallbackCopiedUnchangedBytes += preservedStat.size;
										measurements.copiedFileCount++;
										measurements.copiedBytes += preservedStat.size;
									}
									if (sourceCheck.metadataOnly && preservedCheck.metadataOnly) {
										measurements.metadataOnlyVerifiedFileCount++;
									}
									if (item.kind === "file" && pred.kind === "file") {
										newFileManifest.push({
											kind: "file",
											relativePath: item.relativePath,
											sourceStat: item.stat,
											sourceSha256: pred.sourceSha256,
											preservedRelativePath: item.relativePath,
											preservedStat,
											preservedSha256: pred.preservedSha256,
											verifiedAtEpochMs: preservedCheck.verifiedAtEpochMs,
										});
									} else if (item.kind === "sqlite" && pred.kind === "sqlite") {
										newFileManifest.push({
											kind: "sqlite",
											relativePath: item.relativePath,
											sourceStat: item.stat,
											walStat: item.walStat,
											sourceSha256: pred.sourceSha256,
											walSha256: pred.walSha256,
											preservedRelativePath: item.relativePath,
											preservedStat,
											preservedSha256: pred.preservedSha256,
											verifiedAtEpochMs: preservedCheck.verifiedAtEpochMs,
										});
									}
									clonedFromPredecessor = true;
								}
							}
						} else {
							measurements.checkpointVerificationElapsedMs += performance.now() - verifyStarted;
						}
					}
				}
				if (clonedFromPredecessor) continue;

				if (item.kind === "symlink") {
					await mkdir(dirname(destPath), { recursive: true });
					await symlink(item.symlinkTarget, destPath);
					const currentTarget = await readlink(item.sourcePath).catch(() => null);
					if (currentTarget !== item.symlinkTarget || (await readlink(destPath)) !== item.symlinkTarget) {
						throw Object.assign(new Error("运行时符号链接在保全期间变化，等待逐项重验"), {
							code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
							path: item.sourcePath,
							dest: destPath,
						});
					}
					newFileManifest.push({
						kind: "symlink",
						relativePath: item.relativePath,
						symlinkTarget: item.symlinkTarget,
						preservedRelativePath: item.relativePath,
						preservedSha256: localRedeploymentSha256(JSON.stringify({ symbolicLinkTarget: item.symlinkTarget })),
						verifiedAtEpochMs: captureClockEpochMs,
					});
					measurements.copiedFileCount++;
				} else if (item.kind === "sqlite") {
					await mkdir(dirname(destPath), { recursive: true });
					// 先采集备份前的源 stat 与小型库/WAL 摘要，再执行在线备份，最后核验期间未发生并发修改；
					// 若备份期间发生并发写入，则绝不把新源摘要绑定到旧副本，而是标记不可复用。
					const beforeMainStat = (await readStatSnapshot(item.sourcePath)).snapshot;
					const beforeWalStat = await readOptionalWalStat(item.sourcePath);
					const preSourceSha256 =
						beforeMainStat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES
							? (await hashMeasuredFileStream(item.sourcePath, "source")).sha256
							: null;
					const preWalSha256 =
						beforeWalStat &&
						beforeWalStat.size > 0 &&
						beforeWalStat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES
							? await hashMeasuredFileStream(`${item.sourcePath}-wal`, "source").then(
									(result) => result.sha256,
									(error: unknown) => {
										if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
										throw error;
									},
								)
							: null;
					await copyLocalRedeploymentSqliteSnapshot(item.sourcePath, destPath, reportBackupProgress);
					await chmod(destPath, beforeMainStat.mode);
					await fsyncScopedSnapshotPath(destPath);
					const preservedHashed = await hashMeasuredFileStream(destPath, "preserved");
					measurements.copiedBytes += preservedHashed.statSnapshot.size;
					measurements.copiedFileCount++;
					const afterMainStat = await readStatSnapshot(item.sourcePath).then(
						(result) => (result.stats.isFile() ? result.snapshot : null),
						() => null,
					);
					const afterWalStat = await readOptionalWalStat(item.sourcePath);
					let mutatedDuringBackup =
						!afterMainStat ||
						!statSnapshotsEqual(beforeMainStat, afterMainStat) ||
						!walStatsStructurallyEqual(beforeWalStat, afterWalStat);
					if (!mutatedDuringBackup && preSourceSha256 !== null) {
						const afterMainHashed = await hashMeasuredFileStream(item.sourcePath, "source").catch(() => null);
						if (!afterMainHashed || afterMainHashed.sha256 !== preSourceSha256) mutatedDuringBackup = true;
					}
					if (!mutatedDuringBackup && preWalSha256 !== null) {
						const afterWalHashed = await hashMeasuredFileStream(`${item.sourcePath}-wal`, "source").catch(
							() => null,
						);
						if (!afterWalHashed || afterWalHashed.sha256 !== preWalSha256) mutatedDuringBackup = true;
					}
					newFileManifest.push({
						kind: "sqlite",
						relativePath: item.relativePath,
						sourceStat: beforeMainStat,
						walStat: beforeWalStat,
						sourceSha256: mutatedDuringBackup ? null : preSourceSha256,
						walSha256: mutatedDuringBackup ? null : preWalSha256,
						...(mutatedDuringBackup ? { concurrentlyMutatedDuringCapture: true } : {}),
						preservedRelativePath: item.relativePath,
						preservedStat: preservedHashed.statSnapshot,
						preservedSha256: preservedHashed.sha256,
						verifiedAtEpochMs: captureClockEpochMs,
					});
				} else {
					const hashStart = performance.now();
					const copied = await copyAndHashOrdinaryFileSinglePass({
						source: item.sourcePath,
						destination: destPath,
						nowEpochMs,
						assertNotRevoked: () => assertLocalRedeploymentNotRevoked(directory),
						onBytesHashed: (bytes) => {
							measurements.hashedBytes += bytes;
							measurements.hashedSourceBytes += bytes;
						},
						onBytesCopied: (bytes) => {
							measurements.copiedBytes += bytes;
						},
						reportProgress: reportBackupProgress,
					});
					measurements.contentHashElapsedMs += performance.now() - hashStart;
					measurements.copiedFileCount++;
					newFileManifest.push({
						kind: "file",
						relativePath: item.relativePath,
						sourceStat: copied.sourceStat,
						sourceSha256: copied.sha256,
						preservedRelativePath: item.relativePath,
						preservedStat: copied.preservedStat,
						preservedSha256: copied.sha256,
						verifiedAtEpochMs: captureClockEpochMs,
					});
				}
			}

			// 已登记工作区的权威快照须在普通子文件复制后实时捕获，保持既有事务日志投影语义。
			if (readWorkspaceSnapshot) {
				const snapshot = await readWorkspaceSnapshot();
				for (const { filename, bytes, mode } of snapshot.files) {
					const destPath = join(capturedEntry, filename);
					const file = await open(destPath, "wx", mode);
					try {
						await file.writeFile(bytes);
						await file.chmod(mode);
						await file.sync();
						if (!(await readFile(destPath)).equals(bytes))
							throw new Error(`工作区原始快照副本与捕获字节不同：${filename}`);
						measurements.copiedBytes += bytes.length;
						measurements.copiedFileCount++;
					} finally {
						await file.close();
					}
					const hashStart = performance.now();
					const sha256 = localRedeploymentSha256(bytes);
					measurements.contentHashElapsedMs += performance.now() - hashStart;
					measurements.hashedBytes += bytes.length;
					measurements.hashedSourceBytes += bytes.length;
					const { snapshot: preservedStat } = await readStatSnapshot(destPath);
					newFileManifest.push({
						kind: "workspace_snapshot_file",
						relativePath: filename,
						mode,
						sourceSha256: sha256,
						preservedRelativePath: filename,
						preservedStat,
						preservedSha256: sha256,
						verifiedAtEpochMs: captureClockEpochMs,
					});
				}
			}

			if (scanned.isRootDirectory) {
				const deepestFirst = Object.entries(scanned.directoryModes).sort(
					([left], [right]) => right.length - left.length || left.localeCompare(right),
				);
				for (const [relDir, mode] of deepestFirst) {
					const dirPath = joinManifestRelativePath(capturedEntry, relDir);
					await chmod(dirPath, mode);
					await fsyncScopedSnapshotPath(dirPath);
				}
			}
		} finally {
			measurements.copyElapsedMs += performance.now() - copyStarted;
		}

		newFileManifest.sort((left, right) => compareDeterministicCodeUnits(left.relativePath, right.relativePath));
		const preservedWorkspaceSnapshotKind = workspaceSnapshotKind;
		const preservedFingerprint = computeDirectoryFingerprintFromFileManifest(newFileManifest, scanned.directoryModes);
		const sourceFingerprintBeforeCapture = computeEntrySourceFingerprintFromFileManifest(
			newFileManifest,
			scanned.directoryModes,
		);

		// 轻量后验：核对捕获期间源端是否发生并发变化（大文件仅比对 6 元组 stat，0 字节重读；小文件在实时 racy 窗口内复核摘要）。
		let concurrentSourceChangesObserved = false;
		let sourceFingerprintAfterCapture = sourceFingerprintBeforeCapture;
		const postCheckNowMs = Date.now();
		if (scanned.isRootDirectory) {
			const postScan = await scanRuntimeStateEntryMetadata(source, Boolean(readWorkspaceSnapshot), false);
			const postDiffMarkers: string[] = [];
			if (!postScan || !postScan.isRootDirectory) {
				postDiffMarkers.push("root_changed");
			} else {
				if (!directoryModesEqual(scanned.directoryModes, postScan.directoryModes)) {
					postDiffMarkers.push("directory_modes_changed");
				}
				const capturedByPath = new Map(
					newFileManifest
						.filter((entry) => entry.kind !== "workspace_snapshot_file")
						.map((entry) => [entry.relativePath, entry] as const),
				);
				if (capturedByPath.size !== postScan.items.length) {
					postDiffMarkers.push(`item_count:${capturedByPath.size}->${postScan.items.length}`);
				}
				for (const postItem of postScan.items) {
					const captured = capturedByPath.get(postItem.relativePath);
					if (!captured || captured.kind !== postItem.kind) {
						postDiffMarkers.push(`kind:${postItem.relativePath}`);
						continue;
					}
					if (postItem.kind === "symlink" && captured.kind === "symlink") {
						if (postItem.symlinkTarget !== captured.symlinkTarget)
							postDiffMarkers.push(`symlink:${postItem.relativePath}`);
					} else if (postItem.kind === "file" && captured.kind === "file") {
						if (!statSnapshotsEqual(postItem.stat, captured.sourceStat)) {
							postDiffMarkers.push(`stat:${postItem.relativePath}`);
						} else if (
							postItem.stat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
							isStatWithinRacyWindow(postItem.stat, postCheckNowMs)
						) {
							const rehashed = await hashMeasuredFileStream(postItem.sourcePath, "source").catch(() => null);
							if (!rehashed || rehashed.sha256 !== captured.sourceSha256) {
								postDiffMarkers.push(`content:${postItem.relativePath}`);
							}
						}
					} else if (postItem.kind === "sqlite" && captured.kind === "sqlite") {
						if (captured.concurrentlyMutatedDuringCapture) {
							postDiffMarkers.push(`sqlite_concurrent_capture:${postItem.relativePath}`);
						} else if (
							!statSnapshotsEqual(postItem.stat, captured.sourceStat) ||
							!walStatsStructurallyEqual(postItem.walStat, captured.walStat)
						) {
							postDiffMarkers.push(`sqlite_stat:${postItem.relativePath}`);
						} else {
							if (
								captured.sourceSha256 !== null &&
								postItem.stat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
								isStatWithinRacyWindow(postItem.stat, postCheckNowMs)
							) {
								const rehashedMain = await hashMeasuredFileStream(postItem.sourcePath, "source").catch(
									() => null,
								);
								if (!rehashedMain || rehashedMain.sha256 !== captured.sourceSha256) {
									postDiffMarkers.push(`sqlite_main:${postItem.relativePath}`);
								}
							}
							if (
								postItem.walStat &&
								captured.walSha256 !== null &&
								postItem.walStat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
								isStatWithinRacyWindow(postItem.walStat, postCheckNowMs)
							) {
								const rehashedWal = await hashMeasuredFileStream(`${postItem.sourcePath}-wal`, "source").catch(
									() => null,
								);
								if (!rehashedWal || rehashedWal.sha256 !== captured.walSha256) {
									postDiffMarkers.push(`sqlite_wal:${postItem.relativePath}`);
								}
							}
						}
					}
				}
			}
			if (readWorkspaceSnapshot) {
				if (preservedWorkspaceSnapshotKind === "uninitialized") {
					await readWorkspaceSnapshot();
					if (workspaceSnapshotKind !== "uninitialized")
						throw Object.assign(new Error("工作区在保全期间首次写入快照，等待补齐新状态"), {
							code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
							path: join(source, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME),
						});
				} else {
					const capturedWorkspaceFiles = newFileManifest.filter(
						(entry) => entry.kind === "workspace_snapshot_file",
					);
					const postSnapshot = await readWorkspaceSnapshot();
					if (
						postSnapshot.kind !== preservedWorkspaceSnapshotKind ||
						postSnapshot.files.length !== capturedWorkspaceFiles.length
					) {
						postDiffMarkers.push("workspace_snapshot_changed");
					} else {
						const byName = new Map(capturedWorkspaceFiles.map((entry) => [entry.relativePath, entry] as const));
						for (const file of postSnapshot.files) {
							const prev = byName.get(file.filename);
							const hashStart = performance.now();
							const currentSha256 = localRedeploymentSha256(file.bytes);
							measurements.contentHashElapsedMs += performance.now() - hashStart;
							measurements.hashedBytes += file.bytes.length;
							measurements.hashedSourceBytes += file.bytes.length;
							if (!prev || prev.mode !== file.mode || currentSha256 !== prev.sourceSha256) {
								postDiffMarkers.push(`workspace_snapshot:${file.filename}`);
							}
						}
					}
				}
			}
			if (postDiffMarkers.length > 0) {
				concurrentSourceChangesObserved = true;
				sourceFingerprintAfterCapture = localRedeploymentSha256(
					JSON.stringify({ before: sourceFingerprintBeforeCapture, diffs: postDiffMarkers }),
				);
			}
		} else if (newFileManifest[0]?.kind === "sqlite") {
			const captured = newFileManifest[0];
			const postStat = await readStatSnapshot(source).catch(() => null);
			const postWalStat = await readOptionalWalStat(source);
			let changed =
				Boolean(captured.concurrentlyMutatedDuringCapture) ||
				!postStat ||
				!postStat.stats.isFile() ||
				!statSnapshotsEqual(postStat.snapshot, captured.sourceStat) ||
				!walStatsStructurallyEqual(postWalStat, captured.walStat);
			if (
				!changed &&
				captured.sourceSha256 !== null &&
				postStat &&
				postStat.snapshot.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
				isStatWithinRacyWindow(postStat.snapshot, postCheckNowMs)
			) {
				const rehashedMain = await hashMeasuredFileStream(source, "source").catch(() => null);
				if (!rehashedMain || rehashedMain.sha256 !== captured.sourceSha256) changed = true;
			}
			if (
				!changed &&
				postWalStat &&
				captured.walSha256 !== null &&
				postWalStat.size <= SMALL_FILE_ALWAYS_HASH_THRESHOLD_BYTES &&
				isStatWithinRacyWindow(postWalStat, postCheckNowMs)
			) {
				const rehashedWal = await hashMeasuredFileStream(`${source}-wal`, "source").catch(() => null);
				if (!rehashedWal || rehashedWal.sha256 !== captured.walSha256) changed = true;
			}
			if (changed) {
				concurrentSourceChangesObserved = true;
				sourceFingerprintAfterCapture = localRedeploymentSha256(
					JSON.stringify({
						before: sourceFingerprintBeforeCapture,
						postStat: postStat?.snapshot ?? null,
						postWalStat,
					}),
				);
			}
		}

		// 活目录采用逐文件核验与 SQLite 在线快照；之后的新活动不使已保全副本作废。
		const supportsConcurrentSourceChanges =
			sourceMetadataBeforeCapture.isDirectory() ||
			(sourceMetadataBeforeCapture.isFile() && /\.(?:sqlite|sqlite3|db)$/u.test(source));
		if (concurrentSourceChangesObserved && !supportsConcurrentSourceChanges)
			throw Object.assign(new Error("运行时状态在保全期间变化，等待逐项重验"), {
				code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
				path: source,
			});

		const destination = initialBackupExists
			? join(
					directory,
					"preserved-runtime-state-versions",
					localRedeploymentSha256(name),
					randomUUID(),
					basename(name),
				)
			: initialDestination;
		await mkdir(dirname(destination), { recursive: true });
		await rename(capturedEntry, destination);
		await fsyncScopedSnapshotPath(dirname(destination));
		// POSIX/APFS 上直接 rename 顶层文件可能刷新该文件的 ctimeNs；发布后再采集一次 preservedStat 确保元数据一致。
		if (!scanned.isRootDirectory && newFileManifest.length === 1 && newFileManifest[0]?.kind !== "symlink") {
			const publishedStat = (await readStatSnapshot(destination)).snapshot;
			newFileManifest[0] = { ...newFileManifest[0], preservedStat: publishedStat };
		}
		const stats = computeManifestPreservedStats(newFileManifest);
		const receipt: RuntimeStateBackupCheckpointManifestV2 = {
			manifestVersion: 2,
			source,
			destination,
			sourceFingerprint: concurrentSourceChangesObserved ? null : sourceFingerprintBeforeCapture,
			sourceFingerprintBeforeCapture,
			sourceFingerprintAfterCapture,
			concurrentSourceChangesObserved,
			preservedFingerprint,
			workspaceSnapshotKind: preservedWorkspaceSnapshotKind,
			capturedAtEpochMs: captureClockEpochMs,
			copiedAtEpochMs: captureClockEpochMs,
			directoryModes: scanned.directoryModes,
			fileManifest: newFileManifest,
		};
		await writeLocalRedeploymentJson(join(captureDirectory, "verified-entry-backup.json"), receipt);
		await writeLocalRedeploymentJson(receiptPath, receipt);
		currentEntryBackups.push({
			entryName: name,
			source,
			destination,
			sourceFingerprint: receipt.sourceFingerprint ?? null,
			preservedFingerprint,
			preservedBytes: stats.preservedBytes,
			preservedFileCount: stats.preservedFileCount,
			reusedFromPredecessor: false,
		});
	}
	const progressPath = join(directory, "runtime-state-backup-progress.json");
	const previousProgress = (await readLocalRedeploymentJson(progressPath)) as {
		activeEntryName?: string | null;
		pendingEntries?: Array<{ entryName: string; reason: string; resource?: string; code?: string }>;
	} | null;
	const pendingEntries = new Map(
		(previousProgress?.pendingEntries ?? []).map(({ entryName, ...failure }) => [entryName, failure]),
	);
	if (previousProgress?.activeEntryName && !pendingEntries.has(previousProgress.activeEntryName))
		pendingEntries.set(previousProgress.activeEntryName, { reason: "原备份进程在本项未完成时退出" });
	const runtimeEntryNames = await readRuntimeStateDirectory(runtimeHome);
	const registeredWorkspaceIds = new Set<string>();
	const workspaceIndexEntryName = join("workspaces", "index.json");
	const workspaceIndexPath = join(runtimeHome, workspaceIndexEntryName);
	async function workspaceInventoryWasObserved(): Promise<boolean> {
		if (
			pendingEntries.has("workspaces") ||
			pendingEntries.has(workspaceIndexEntryName) ||
			[...pendingEntries.values()].some((failure) => failure.code === "WORKSPACE_SNAPSHOT_UNAVAILABLE")
		)
			return true;
		const checkpointRelativePath = join(
			"runtime-backup-checkpoints",
			`${localRedeploymentSha256(workspaceIndexEntryName)}.json`,
		);
		for (const checkpointOwnerDirectory of [directory, ...verifiedPredecessorBackupDirectories]) {
			if (!checkpointOwnerDirectory) continue;
			const checkpoint = await lstat(join(checkpointOwnerDirectory, checkpointRelativePath)).catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				},
			);
			if (checkpoint?.isFile()) return true;
		}
		return false;
	}
	let workspaceInventoryFailure: unknown;
	try {
		if (runtimeEntryNames.includes("workspaces")) {
			const workspaceRootMetadata = await lstat(workspaceRoot);
			if (!workspaceRootMetadata.isDirectory()) throw new Error("工作区库存根目录类型无效");
			const workspaceEntries = await readRuntimeStateDirectory(workspaceRoot);
			for (const workspaceEntry of workspaceEntries)
				observedWorkspaceDirectoryNames.add(join("workspaces", workspaceEntry));
			const requireExistingIndex =
				workspaceEntries.includes("index.json") || (await workspaceInventoryWasObserved());
			for (const workspaceId of await readRegisteredWorkspaceIdsForRawSnapshot(runtimeHome, {
				requireExistingIndex,
			})) {
				if (basename(workspaceId) !== workspaceId || [".", "..", "index.json"].includes(workspaceId))
					throw new Error(`工作区索引包含无效目录名称：${workspaceId}`);
				registeredWorkspaceIds.add(workspaceId);
			}
			runtimeEntryNames.splice(
				runtimeEntryNames.indexOf("workspaces"),
				1,
				...[...new Set([...workspaceEntries, ...registeredWorkspaceIds])].map((name) => join("workspaces", name)),
			);
			const preservedWorkspaces = join(backupRoot, "workspaces");
			await mkdir(preservedWorkspaces, { recursive: true });
			await chmod(preservedWorkspaces, workspaceRootMetadata.mode & 0o7777);
		} else if (await workspaceInventoryWasObserved()) {
			throw new Error("已观察到的工作区库存目录缺失");
		}
	} catch (error) {
		const failure = error as NodeJS.ErrnoException;
		const inventoryPathDisappeared =
			failure.code === "ENOENT" && (failure.path === workspaceRoot || failure.path === workspaceIndexPath);
		workspaceInventoryFailure = Object.assign(new Error(`工作区库存待证：${String(error)}`, { cause: error }), {
			code: inventoryPathDisappeared
				? "WORKSPACE_INDEX_UNAVAILABLE"
				: (failure.code ?? "WORKSPACE_INDEX_UNAVAILABLE"),
			path: inventoryPathDisappeared ? workspaceIndexPath : (failure.path ?? workspaceIndexPath),
		});
		if (!runtimeEntryNames.includes("workspaces")) runtimeEntryNames.push("workspaces");
	}
	for (const pendingName of pendingEntries.keys()) {
		if (
			!runtimeEntryNames.includes(pendingName) &&
			!(workspaceInventoryFailure && dirname(pendingName) === "workspaces")
		)
			pendingEntries.delete(pendingName);
	}
	runtimeEntryNames.sort((left, right) => Number(pendingEntries.has(left)) - Number(pendingEntries.has(right)));
	const recordBackupProgress = (activeEntryName: string | null, completedEntryManifestSha256: string | null = null) =>
		writeLocalRedeploymentJson(progressPath, {
			requestExecutionId: request.executionId,
			observedAtEpochMs: nowEpochMs(),
			backupMeasurements: { ...measurements, totalElapsedMs: performance.now() - backupStartedAt },
			activeEntryName,
			pendingEntries: [...pendingEntries].map(([entryName, failure]) => ({ entryName, ...failure })),
			completedEntryManifestSha256,
			recoveryCondition: pendingEntries.size ? "待保全项恢复可读或可复制后，重新核验并接续原检查点" : null,
		});
	const failures: unknown[] = [];
	for (const name of runtimeEntryNames) {
		assertLocalRedeploymentNotRevoked(directory);
		await recordBackupProgress(name);
		try {
			if (name === "workspaces" && workspaceInventoryFailure) throw workspaceInventoryFailure;
			const workspaceId =
				dirname(name) === "workspaces" && registeredWorkspaceIds.has(basename(name)) ? basename(name) : undefined;
			await preserveRuntimeStateEntry(name, workspaceId);
			pendingEntries.delete(name);
		} catch (error) {
			assertLocalRedeploymentNotRevoked(directory);
			const failure = error as NodeJS.ErrnoException;
			pendingEntries.set(name, { reason: String(error), resource: failure.path, code: failure.code });
			failures.push(error);
			await recordBackupProgress(null);
		}
	}
	await recordBackupProgress(null);
	const previousBuild = join(directory, "preserved-previous-distribution");
	if (!(await readLocalRedeploymentJson(join(directory, "previous-distribution-backup.json")))) {
		await cp(request.distributionDirectoryPath, previousBuild, {
			recursive: true,
			dereference: false,
			verbatimSymlinks: true,
		});
		const previousEntrypointSha256 = await readFile(join(previousBuild, "cli.js")).then(
			(bytes) => localRedeploymentSha256(bytes),
			(error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return null;
			},
		);
		await writeLocalRedeploymentJson(join(directory, "previous-distribution-backup.json"), {
			previousBuild,
			previousEntrypointSha256,
		});
	}
	if (failures.length) throw failures[0];
	measurements.totalElapsedMs = performance.now() - backupStartedAt;
	const largestEntries = [...currentEntryBackups]
		.sort(
			(left, right) =>
				right.preservedBytes - left.preservedBytes ||
				right.preservedFileCount - left.preservedFileCount ||
				left.entryName.localeCompare(right.entryName),
		)
		.slice(0, 10)
		.map((entry) => ({
			entryName: entry.entryName,
			source: entry.source,
			destination: entry.destination,
			preservedBytes: entry.preservedBytes,
			preservedFileCount: entry.preservedFileCount,
			reusedFromPredecessor: entry.reusedFromPredecessor,
		}));
	const coveredEntryNames = new Set(currentEntryBackups.map((entry) => entry.entryName));
	const coveredCheckpointFilenames = new Set(
		currentEntryBackups.map((entry) => `${localRedeploymentSha256(entry.entryName)}.json`),
	);
	const checkpointsDirectory = join(directory, "runtime-backup-checkpoints");
	const checkpointFilesOnDisk = (await readdir(checkpointsDirectory).catch(() => []))
		.filter((filename) => filename.endsWith(".json"))
		.sort(compareDeterministicCodeUnits);
	const retiredHistoricalCheckpointFilenames = checkpointFilesOnDisk.filter(
		(filename) => !coveredCheckpointFilenames.has(filename),
	);
	const localPreservedEntryNames = await listLocalPreservedRuntimeEntryNames(backupRoot);
	const retiredHistoricalEntryNames = localPreservedEntryNames.filter(
		(entryName) => !coveredEntryNames.has(entryName),
	);
	const completedEntryManifestSha256 = computeCompletedBackupEntryManifestSha256({
		currentEntryBackups,
		retiredHistoricalCheckpointFilenames,
		retiredHistoricalEntryNames,
	});
	await writeLocalRedeploymentJson(join(directory, "runtime-state-backup-receipt.json"), {
		backupRoot,
		captureConsistency: "workspace_snapshot_units_individually_verified_files_and_online_sqlite_snapshots",
		measurements,
		largestEntries,
		referencedBackupOwnerDirectories: [...referencedOwnerDirectories].sort(),
		currentEntryBackups,
		retiredHistoricalCheckpointFilenames,
		retiredHistoricalEntryNames,
		completedEntryManifestSha256,
		preservedInPlaceOrTransientEndpoints: skipped,
	});
	await recordBackupProgress(null, completedEntryManifestSha256);
}
