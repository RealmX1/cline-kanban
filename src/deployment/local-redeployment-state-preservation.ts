import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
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
	symlink,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import { resolveSessionFacets } from "../core/session-activity";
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
	assertNoBoundMissingGitParentWorktreeWriter,
	type BoundWorktreeGitParent,
	preserveWorktreeWithMissingGitParent,
	readMissingWorktreeGitParent,
} from "./local-redeployment-missing-git-parent-worktree";
import { reuseLocalRedeploymentCheck } from "./local-redeployment-persistent-checks";
import {
	assertLocalRedeploymentNotRevoked,
	executeLocalRedeploymentFile,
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

export async function preserveLocalRedeploymentWorktree(path: string, directory: string, preserveContents: boolean) {
	const scanStartedAt = performance.now();
	let worktreeScanElapsedMs = 0;
	let worktreeHashedBytes = 0;
	let worktreeHashElapsedMs = 0;
	let worktreeCopiedBytes = 0;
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
	const names = [
		...new Set(`${results[3].toString("utf8")}${results[4].toString("utf8")}`.split("\0").filter(Boolean)),
	].sort();
	const files: Record<
		string,
		{ sha256: string; sourceFilePermissionMode: number } | { symlinkTarget: string } | { absent: true }
	> = {};
	for (const name of names) {
		const source = resolve(path, name);
		if (relative(path, source).startsWith("..")) throw new Error("Git 文件路径越出所属工作树");
		try {
			const metadata = await lstat(source);
			if (metadata.isSymbolicLink()) files[name] = { symlinkTarget: await readlink(source) };
			else if (metadata.isFile())
				files[name] = {
					sha256: hashWorktreeBytes(await readFile(source)),
					sourceFilePermissionMode: metadata.mode & 0o7777,
				};
			else throw new Error(`WIP 包含无法保全的文件类型：${name}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			files[name] = { absent: true };
		}
	}
	const contentIdentity = {
		path,
		headCommit: results[5].toString("utf8").trim(),
		statusSha256: hashWorktreeBytes(results[0]),
		diffSha256: hashWorktreeBytes(results[1]),
		stagedSha256: hashWorktreeBytes(results[2]),
		files,
	};
	const target = join(
		directory,
		"worktrees",
		localRedeploymentSha256(path),
		localRedeploymentSha256(JSON.stringify({ contentIdentity, preserveContents })),
	);
	const receiptPath = join(target, "worktree-content-snapshot.json");
	const cached = (await readLocalRedeploymentJson(receiptPath)) as
		| (typeof contentIdentity & { concurrentChangeDuringCapture: boolean; preservedDirectory: string | null })
		| null;
	const copyStartedAt = performance.now();
	if (cached && !cached.concurrentChangeDuringCapture)
		return {
			...cached,
			preservationMeasurements: {
				worktreeScanElapsedMs,
				worktreeHashElapsedMs,
				worktreeHashedBytes,
				worktreeCopiedBytes,
				worktreeCopyElapsedMs: 0,
				reusedWorktreeCheckpoint: true,
			},
		};
	await mkdir(target, { recursive: true });
	if (preserveContents) {
		const directoriesToSynchronize = new Set<string>([target]);
		for (const [name, fingerprint] of Object.entries(files)) {
			if ("absent" in fingerprint) continue;
			const destination = join(target, "preserved-working-files", name);
			await mkdir(dirname(destination), { recursive: true });
			for (let parent = dirname(destination); parent.startsWith(target); parent = dirname(parent))
				directoriesToSynchronize.add(parent);
			if ("symlinkTarget" in fingerprint) {
				if (
					!(await lstat(destination).catch((error) => {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
						throw error;
					}))
				)
					await symlink(fingerprint.symlinkTarget, destination);
				if ((await readlink(destination)) !== fingerprint.symlinkTarget)
					throw new Error("已保留符号链接原件与内容摘要不一致");
			} else {
				const bytes = await readFile(join(path, name));
				if (hashWorktreeBytes(bytes) !== fingerprint.sha256)
					throw Object.assign(new Error("文件在保全期间变化，等待逐项重验"), {
						code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
						path: join(path, name),
					});
				if (
					await lstat(destination).catch((error) => {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
						throw error;
					})
				) {
					if (hashWorktreeBytes(await readFile(destination)) !== fingerprint.sha256)
						throw new Error("未完成的保全原件摘要不一致，禁止覆盖");
				} else {
					const file = await open(destination, "wx", 0o600);
					try {
						await file.writeFile(bytes);
						await file.sync();
						worktreeCopiedBytes += bytes.length;
					} finally {
						await file.close();
					}
				}
			}
		}
		for (const parent of [...directoriesToSynchronize].sort((left, right) => right.length - left.length)) {
			const handle = await open(parent, "r");
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
		}
		for (const [index, filename] of [
			"status-porcelain-v1.bin",
			"working-tree-vs-head.patch",
			"index-vs-head.patch",
			"untracked-files.bin",
		].entries()) {
			await lockedWriteBuffer(join(target, filename), results[index]);
			worktreeCopiedBytes += results[index].length;
		}
	}
	const worktreeCopyElapsedMs = preserveContents ? performance.now() - copyStartedAt : 0;
	const finalScanStartedAt = performance.now();
	const afterStatus = await readOnlyWorktreeGit(path, ["status", "--porcelain=v1", "-z"]);
	const afterDifference = await readOnlyWorktreeGit(path, ["diff", "--binary", "--full-index", "HEAD", "--"]);
	worktreeScanElapsedMs += performance.now() - finalScanStartedAt;
	const snapshot = {
		...contentIdentity,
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
			return column.cards.filter((card) => {
				const phase = card.taskClosureOperationProgress?.phase;
				return phase && phase !== "completed" && phase !== "cancelled";
			});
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
	const hash = createHash("sha256");
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
	} finally {
		await file.close();
	}
	return hash.digest("hex");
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
	const preserved = new Database(destination, { readonly: true, fileMustExist: true });
	try {
		if (preserved.pragma("quick_check", { simple: true }) !== "ok")
			throw new Error(`运行时数据库备份未通过 SQLite 一致性核验：${source}`);
	} finally {
		preserved.close();
	}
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

export async function backupLocalRedeploymentRuntimeState(
	request: LocalRedeploymentRequest,
	directory: string,
	verifiedPredecessorBackupDirectories: readonly string[] = [],
): Promise<void> {
	const [checkpointReuseDirectory] = verifiedPredecessorBackupDirectories;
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
		"codex-configuration-writer-bindings-and-sync",
		...historicalDeploymentArchiveDirectories,
		"task-handoff-artifacts",
		"task-validation-artifacts",
		"task-implementation-evidence",
		"verification-workspaces",
		"task-artifacts",
		"task-closure-preserved-artifacts",
		"filesystem-kernel-write-locks",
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
		copyElapsedMs: 0,
		copiedBytes: 0,
		checkpointVerificationElapsedMs: 0,
		reusedCheckpointCount: 0,
		reusedBytes: 0,
	};
	let measuredBytes = 0;
	async function readRuntimeStateDirectory(path: string) {
		const start = performance.now();
		try {
			return (await readdir(path)).sort();
		} finally {
			measurements.inventoryScanElapsedMs += performance.now() - start;
		}
	}
	const currentEntryBackups: Array<{
		source: string;
		destination: string;
		sourceFingerprint: string | null;
		preservedFingerprint: string;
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
	function isRebuildableCodexCatalogCacheFile(path: string): boolean {
		const [storageDirectory, ...cachePath] = relative(request.runtimeIdentity.runtimeHomeDirectoryPath, path).split(
			sep,
		);
		return (
			storageDirectory === "codex-conversation-storage-home" &&
			cachePath.length === 3 &&
			cachePath[0] === "cache" &&
			(cachePath[1] === "remote_plugin_catalog" || cachePath[1] === "codex_apps_tools") &&
			/^[a-f0-9]+\.json$/.test(cachePath[2] ?? "")
		);
	}
	async function hashRuntimeStateFileContents(path: string): Promise<string> {
		const hash = createHash("sha256");
		const start = performance.now();
		try {
			for await (const chunk of createReadStream(path)) {
				hash.update(chunk);
				measurements.hashedBytes += chunk.length;
				measuredBytes += chunk.length;
				reportBackupProgress();
			}
			return hash.digest("hex");
		} finally {
			measurements.contentHashElapsedMs += performance.now() - start;
		}
	}
	async function fingerprintRuntimeStateEntry(
		path: string,
		recordSkipped = false,
		readWorkspaceSnapshot?: () => ReturnType<typeof readRegisteredWorkspaceRawSnapshot>,
	): Promise<string | null> {
		assertLocalRedeploymentNotRevoked(directory);
		// 活跃监督原件原地保留；内核发布前临时文件可随 rename 消失，不作为正式状态。
		if (
			isRuntimeWorkspaceCommandExecutionArtifactDirectory(path) ||
			isUnpublishedNativeRuntimeAtomicWriteTemporaryFile(path)
		) {
			if (recordSkipped) skipped.push(path);
			return null;
		}
		const metadata = await lstat(path);
		reportBackupProgress();
		if (
			metadata.isSocket() ||
			path.endsWith("-wal") ||
			path.endsWith("-shm") ||
			(metadata.isFile() && isRebuildableCodexCatalogCacheFile(path))
		) {
			if (recordSkipped) skipped.push(path);
			return null;
		}
		if (metadata.isSymbolicLink())
			return localRedeploymentSha256(JSON.stringify({ symbolicLinkTarget: await readlink(path) }));
		const mode = metadata.mode & 0o7777;
		if (metadata.isDirectory()) {
			const children: Array<[string, string]> = [];
			for (const name of await readRuntimeStateDirectory(path)) {
				if (readWorkspaceSnapshot && workspaceSnapshotFilenames.has(name)) continue;
				const fingerprint = await fingerprintRuntimeStateEntry(join(path, name), recordSkipped);
				if (fingerprint !== null) children.push([name, fingerprint]);
			}
			if (readWorkspaceSnapshot) {
				const snapshot = await readWorkspaceSnapshot();
				for (const { filename, bytes, mode } of snapshot.files) {
					const start = performance.now();
					children.push([
						filename,
						localRedeploymentSha256(JSON.stringify({ mode, sha256: localRedeploymentSha256(bytes) })),
					]);
					measurements.contentHashElapsedMs += performance.now() - start;
					measurements.hashedBytes += bytes.length;
					measuredBytes += bytes.length;
				}
			}
			return localRedeploymentSha256(JSON.stringify({ mode, children }));
		}
		if (!metadata.isFile()) throw new Error(`运行时状态包含无法保全的文件类型：${path}`);
		const databaseWalContentSha256 = /\.(?:sqlite|sqlite3|db)$/u.test(path)
			? await hashRuntimeStateFileContents(`${path}-wal`).catch((error: unknown) => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw error;
				})
			: undefined;
		return localRedeploymentSha256(
			JSON.stringify({
				mode,
				contentSha256: await hashRuntimeStateFileContents(path),
				databaseWalContentSha256,
			}),
		);
	}
	async function copyRuntimeStateEntry(
		source: string,
		destination: string,
		readWorkspaceSnapshot?: () => ReturnType<typeof readRegisteredWorkspaceRawSnapshot>,
	): Promise<void> {
		assertLocalRedeploymentNotRevoked(directory);
		if (
			isRuntimeWorkspaceCommandExecutionArtifactDirectory(source) ||
			isUnpublishedNativeRuntimeAtomicWriteTemporaryFile(source)
		) {
			skipped.push(source);
			return;
		}
		const metadata = await lstat(source);
		reportBackupProgress();
		if (
			metadata.isSocket() ||
			source.endsWith("-wal") ||
			source.endsWith("-shm") ||
			(metadata.isFile() && isRebuildableCodexCatalogCacheFile(source))
		) {
			skipped.push(source);
			return;
		}
		if (metadata.isDirectory()) {
			await mkdir(destination, { recursive: true });
			for (const name of await readRuntimeStateDirectory(source)) {
				if (readWorkspaceSnapshot && workspaceSnapshotFilenames.has(name)) continue;
				await copyRuntimeStateEntry(join(source, name), join(destination, name));
			}
			if (readWorkspaceSnapshot) {
				const snapshot = await readWorkspaceSnapshot();
				for (const { filename, bytes, mode } of snapshot.files) {
					const file = await open(join(destination, filename), "wx", mode);
					try {
						await file.writeFile(bytes);
						await file.chmod(mode);
						await file.sync();
						if (!(await readFile(join(destination, filename))).equals(bytes))
							throw new Error(`工作区原始快照副本与捕获字节不同：${filename}`);
						measurements.copiedBytes += bytes.length;
					} finally {
						await file.close();
					}
				}
			}
			await chmod(destination, metadata.mode & 0o7777);
		} else if (metadata.isFile() && /\.(?:sqlite|sqlite3|db)$/u.test(source)) {
			await mkdir(dirname(destination), { recursive: true });
			await copyLocalRedeploymentSqliteSnapshot(source, destination, reportBackupProgress);
			await chmod(destination, metadata.mode & 0o7777);
			measurements.copiedBytes += (await lstat(destination)).size;
		} else {
			await cp(source, destination, { dereference: false, verbatimSymlinks: true });
			if (metadata.isFile()) measurements.copiedBytes += metadata.size;
			if ((await fingerprintRuntimeStateEntry(source)) !== (await fingerprintRuntimeStateEntry(destination)))
				throw Object.assign(new Error("运行时文件副本与源内容不一致，等待逐项重验"), {
					code: "SOURCE_CONTENT_CHANGED_DURING_CAPTURE",
					path: source,
				});
		}
		if (!metadata.isSymbolicLink()) {
			const handle = await open(destination, "r");
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
		}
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
		async function readReusableCheckpoint(path: string) {
			const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (!bytes) return null;
			try {
				return JSON.parse(bytes.toString("utf8"));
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
		const localCheckpoint = await readReusableCheckpoint(receiptPath);
		const previous = (localCheckpoint ??
			(checkpointReuseDirectory &&
				(await readReusableCheckpoint(join(checkpointReuseDirectory, receiptRelativePath))))) as {
			source?: string;
			destination?: string;
			sourceFingerprint?: string;
			preservedFingerprint?: string;
			reusedFromExecutionDirectory?: string;
			workspaceSnapshotKind?: "uninitialized" | "legacy" | "journal" | "projection";
		} | null;
		const priorFailure = pendingEntries.get(name);
		let workspaceSnapshotKind: NonNullable<typeof previous>["workspaceSnapshotKind"];
		let initializedWorkspaceSnapshotObserved =
			(previous?.source === source && previous.workspaceSnapshotKind !== "uninitialized") ||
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
				previous?.source !== source &&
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
		const sourceFingerprint = await fingerprintRuntimeStateEntry(source, true, readWorkspaceSnapshot);
		if (sourceFingerprint === null) return;
		if (
			previous?.source === source &&
			previous.sourceFingerprint === sourceFingerprint &&
			typeof previous.destination === "string"
		) {
			const previousDestination = previous.destination;
			const checkpointStarted = performance.now();
			const checkpointBytesBefore = measuredBytes;
			const checkpointDirectory = localCheckpoint ? directory : checkpointReuseDirectory;
			const receiptOwnerDirectory = previous.reusedFromExecutionDirectory ?? checkpointDirectory;
			const verifiedReceiptOwner =
				typeof receiptOwnerDirectory === "string" &&
				(receiptOwnerDirectory === checkpointDirectory ||
					verifiedPredecessorBackupDirectories.includes(receiptOwnerDirectory));
			const preservedParent = await realpath(dirname(previousDestination)).catch(() => null);
			const directBackupParent = verifiedReceiptOwner
				? join(receiptOwnerDirectory, "preserved-runtime-state", dirname(name))
				: null;
			const versionBackupRoot = verifiedReceiptOwner
				? join(receiptOwnerDirectory, "preserved-runtime-state-versions", localRedeploymentSha256(name))
				: null;
			const belongsToVerifiedBackup =
				verifiedReceiptOwner &&
				preservedParent !== null &&
				(preservedParent === directBackupParent || dirname(preservedParent) === versionBackupRoot);
			const preservedFingerprint =
				!belongsToVerifiedBackup || basename(previousDestination) !== basename(name)
					? null
					: await fingerprintRuntimeStateEntry(previousDestination).catch(() => null);
			measurements.checkpointVerificationElapsedMs += performance.now() - checkpointStarted;
			if (preservedFingerprint !== null && preservedFingerprint === previous.preservedFingerprint) {
				measurements.reusedCheckpointCount++;
				measurements.reusedBytes += measuredBytes - checkpointBytesBefore;
				if (!localCheckpoint)
					await writeLocalRedeploymentJson(receiptPath, {
						...previous,
						reusedFromExecutionDirectory: receiptOwnerDirectory,
					});
				currentEntryBackups.push({
					source,
					destination: previous.destination,
					sourceFingerprint,
					preservedFingerprint,
				});
				return;
			}
		}
		const initialDestination = join(backupRoot, name);
		const initialBackupExists = await lstat(initialDestination).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		});
		const captureDirectory = join(directory, "runtime-state-backup-capture-attempts", randomUUID());
		const capturedEntry = join(captureDirectory, basename(name));
		await mkdir(captureDirectory, { recursive: true });
		const copyStarted = performance.now();
		try {
			await copyRuntimeStateEntry(source, capturedEntry, readWorkspaceSnapshot);
		} finally {
			measurements.copyElapsedMs += performance.now() - copyStarted;
		}
		const preservedWorkspaceSnapshotKind = workspaceSnapshotKind;
		const preservedFingerprint = await fingerprintRuntimeStateEntry(capturedEntry);
		const sourceFingerprintAfterCapture = await fingerprintRuntimeStateEntry(source, false, readWorkspaceSnapshot);
		const concurrentSourceChangesObserved = sourceFingerprintAfterCapture !== sourceFingerprint;
		if (preservedWorkspaceSnapshotKind === "uninitialized" && workspaceSnapshotKind !== "uninitialized")
			throw Object.assign(new Error("工作区在保全期间首次写入快照，等待补齐新状态"), {
				code: "WORKSPACE_SNAPSHOT_UNAVAILABLE",
				path: join(source, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME),
			});
		// 活目录采用逐文件核验与 SQLite 在线快照；之后的新活动不使已保全副本作废。
		const supportsConcurrentSourceChanges =
			sourceMetadataBeforeCapture.isDirectory() ||
			(sourceMetadataBeforeCapture.isFile() && /\.(?:sqlite|sqlite3|db)$/u.test(source));
		if (preservedFingerprint === null || (concurrentSourceChangesObserved && !supportsConcurrentSourceChanges))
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
		const destinationParent = await open(dirname(destination), "r");
		try {
			await destinationParent.sync();
		} finally {
			await destinationParent.close();
		}
		const receipt = {
			source,
			destination,
			sourceFingerprint: concurrentSourceChangesObserved ? null : sourceFingerprint,
			sourceFingerprintBeforeCapture: sourceFingerprint,
			sourceFingerprintAfterCapture,
			concurrentSourceChangesObserved,
			preservedFingerprint,
			workspaceSnapshotKind: preservedWorkspaceSnapshotKind,
			copiedAtEpochMs: Date.now(),
		};
		await writeLocalRedeploymentJson(join(captureDirectory, "verified-entry-backup.json"), receipt);
		await writeLocalRedeploymentJson(receiptPath, receipt);
		currentEntryBackups.push(receipt);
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
		for (const checkpointOwnerDirectory of [directory, checkpointReuseDirectory]) {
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
	const recordBackupProgress = (activeEntryName: string | null) =>
		writeLocalRedeploymentJson(progressPath, {
			requestExecutionId: request.executionId,
			observedAtEpochMs: Date.now(),
			backupMeasurements: measurements,
			activeEntryName,
			pendingEntries: [...pendingEntries].map(([entryName, failure]) => ({ entryName, ...failure })),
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
	await writeLocalRedeploymentJson(join(directory, "runtime-state-backup-receipt.json"), {
		backupRoot,
		captureConsistency: "workspace_snapshot_units_individually_verified_files_and_online_sqlite_snapshots",
		measurements,
		currentEntryBackups,
		preservedInPlaceOrTransientEndpoints: skipped,
	});
}
