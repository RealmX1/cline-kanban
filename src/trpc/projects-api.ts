import { readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { TRPCError } from "@trpc/server";
import pLimit from "p-limit";
import type {
	RuntimeAllProjectsTaskGroupQueryRequest,
	RuntimeAllProjectsTaskGroupQuerySnapshot,
	RuntimeAllProjectsTaskSearchIndexResponse,
	RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonRequest,
	RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeCrossProjectTaskWorktreeGitMetadata,
	RuntimeDirectoryListResponse,
	RuntimeInitiative,
	RuntimeProjectAddResponse,
	RuntimeProjectSummary,
	RuntimeProjectTaskCounts,
	RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesResponse,
	RuntimeRecordTaskOpenedByUserRequest,
	RuntimeRecordTaskOpenedByUserResponse,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import {
	parseDirectoryListRequest,
	parseProjectAddRequest,
	parseProjectPermanentDeletionPreviewRequest,
	parseProjectPermanentDeletionRequest,
} from "../core/api-validation";
import { CROSS_PROJECT_TASK_SWITCHER_EXTENDED_REMAINING_SECTION_ACTIVITY_HORIZON_MS } from "../core/cross-project-recently-active-task-switcher-section-assignment";
import { lockedFileSystem } from "../fs/locked-file-system";
import { resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import { assertProjectHasNoPendingPeerTaskOwnershipTransfer } from "../peer-kanban-instance-access/peer-task-ownership-transfer-project-guard";
import { createProject } from "../projects/create-project";
import {
	authorizeExplicitProjectRegistration,
	previewExplicitProjectRegistration,
} from "../projects/explicit-project-registration";
import { deriveProjectDisplayNameFromRepoPath } from "../projects/project-display-name";
import type { ActiveRuntimeSessionShutdownResult } from "../server/active-runtime-session-shutdown";
import {
	type AllProjectsTaskSearchIndexProjectInput,
	overlayLiveRuntimeSessionSummariesOntoPersistedAgentConversationProgressAndOwnershipSnapshot,
	projectAllProjectsTaskSearchIndex,
} from "../server/all-projects-task-search-index-projection";
import { createConfirmedProjectPermanentDeletionService } from "../server/confirmed-project-permanent-deletion";
import type { DuplicateProjectConsolidationService } from "../server/duplicate-project-consolidation";
import {
	assertProjectIsNotInPendingConsolidation,
	assertWorkspaceHasNotBeenConsolidated,
	duplicateProjectConsolidationDirectory,
} from "../state/duplicate-project-consolidation-status";
import { InitiativeIdConflictError, InitiativeNotFoundError, initiativeStore } from "../state/initiative-store";
import { projectVisualIdentityStore } from "../state/project-visual-identity-store";
import {
	recordTaskLastOpenedByUser,
	recordTaskLastOpenedByUserWithinPausedWrites,
	withTaskLastOpenedByUserRecordWritesPaused,
} from "../state/task-last-opened-by-user-record-store";
import { loadWorkspaceAgentConversationProgressAndOwnershipSnapshot } from "../state/workspace-agent-conversation-progress-observed-at-reader";
import {
	getWorkspaceDirectoryLockRequest,
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	loadWorkspaceContextById,
} from "../state/workspace-state";
import { cloneGitRepository } from "../workspace/git-clone";
import { ensureInitialCommit, initializeGitRepository } from "../workspace/initialize-repo";
import { isPathWithinRoot } from "../workspace/path-sandbox";
import type { RuntimeTrpcContext } from "./app-router";

export interface CreateProjectsApiDependencies {
	getAllProjectsTaskGroupQuerySnapshot: (
		input: RuntimeAllProjectsTaskGroupQueryRequest,
	) => Promise<RuntimeAllProjectsTaskGroupQuerySnapshot>;
	getActiveWorkspacePath: () => string | null;
	getActiveWorkspaceId: () => string | null;
	rememberWorkspace: (workspaceId: string, repoPath: string) => void;
	setActiveWorkspace: (workspaceId: string, repoPath: string) => Promise<void>;
	clearActiveWorkspace: () => void;
	resolveProjectInputPath: (inputPath: string, cwd: string) => string;
	assertPathIsDirectory: (path: string) => Promise<void>;
	hasGitRepository: (path: string) => boolean;
	summarizeProjectTaskCounts: (workspaceId: string, repoPath: string) => Promise<RuntimeProjectTaskCounts>;
	createProjectSummary: (project: {
		workspaceId: string;
		repoPath: string;
		taskCounts: RuntimeProjectTaskCounts;
	}) => RuntimeProjectSummary;
	broadcastRuntimeProjectsUpdated: (preferredCurrentProjectId: string | null) => Promise<void> | void;
	listProjectRuntimeSessionSummaries: (workspaceId: string) => RuntimeTaskSessionSummary[];
	stopAndCollectProjectRuntimeSessionsForSafePersistence: (
		workspaceId: string,
	) => Promise<ActiveRuntimeSessionShutdownResult>;
	disposeProjectRuntime: (workspaceId: string) => Promise<void>;
	duplicateProjectConsolidationService: DuplicateProjectConsolidationService;
	warn: (message: string) => void;
	buildProjectsPayload: (preferredCurrentProjectId: string | null) => Promise<{
		currentProjectId: string | null;
		projects: RuntimeProjectSummary[];
		initiatives?: RuntimeInitiative[];
	}>;
	pickDirectoryPathFromSystemDialog: () => string | null;
	serverCwd: string;
	listCrossProjectTaskSwitcherEntriesForAllProjectsWithinActivityHorizon: (
		activityHorizonMs: number | null,
		options?: { workspaceIds?: readonly string[]; omitsEntriesWithinBroadcastActivityScope?: boolean },
	) => Promise<
		Array<{ workspaceId: string; crossProjectTaskSwitcherEntries: RuntimeCrossProjectTaskSwitcherEntry[] }>
	>;
	// runtime 级单例缓存（见 cross-project-task-worktree-git-metadata-cache.ts）；api 对象按请求新建，缓存不能跟着新建。
	readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: (
		request: RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
	) => Promise<RuntimeCrossProjectTaskWorktreeGitMetadata[]>;
	// 用户打开任务时通知运行时延展该任务主会话的空闲待命保留窗口（可选，单测可省略）。
	onTaskOpenedByUser?: (workspaceId: string, taskId: string, openedAtMs: number) => void;
	// 测试注入用；缺省 Date.now。
	now?: () => number;
}

/**
 * 跨项目任务搜索索引构建时，逐项目加载 board 的**并发上限**（保守小常数，可调）。
 *
 * 动机：`getAllProjectsTaskSearchIndex` 对 `listWorkspaceIndexEntries()` 返回的**全部**注册项目直接
 * `Promise.all(entries.map(loadWorkspaceBoardById))`。每个 `loadWorkspaceBoardById` 会读盘（sessions/meta
 * 的 `readFile`）并在主线程 `JSON.parse`。项目/board 数增长时，这个 fan-out 的并发会**随项目数线性增长**，
 * 在同一 tick 里同步触发 N 次 fs 读 + N 次大块 JSON.parse，短时占满 Node 单事件循环主线程。
 *
 * 参照 `src/workspace/git-concurrency.ts` / `src/server/workspace-metadata-monitor.ts` 的既有模式：把逐项目
 * board 加载钳进一个**跨所有请求共享的模块级 p-limit 单例**，使任意负载下的并发 board 读取恒为常数、不再随
 * 项目数增长。共享是关键——即便多个 tRPC 请求同时各自 fan-out，总并发也被钳成 WORKSPACE_BOARD_LOAD_CONCURRENCY_LIMIT。
 *
 * 每个槽位里 board.json 与 sessions.json（只抽对话推进时刻）并行读：一个项目占一个槽，项目级并发上限不变，
 * 文件级并发最多翻倍到 2×LIMIT。
 */
const WORKSPACE_BOARD_LOAD_CONCURRENCY_LIMIT = 8;

const workspaceBoardLoadConcurrencyLimiter = pLimit(WORKSPACE_BOARD_LOAD_CONCURRENCY_LIMIT);

async function withInitiativeErrorMapping<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof InitiativeNotFoundError) throw new TRPCError({ code: "NOT_FOUND", message: error.message });
		if (error instanceof InitiativeIdConflictError) throw new TRPCError({ code: "CONFLICT", message: error.message });
		throw error;
	}
}

export function createProjectsApi(deps: CreateProjectsApiDependencies): RuntimeTrpcContext["projectsApi"] {
	async function register(
		projectPath: string,
		authorizationAudit: Awaited<ReturnType<typeof authorizeExplicitProjectRegistration>> = null,
	) {
		const context = await loadWorkspaceContext(projectPath);
		if (authorizationAudit)
			await lockedFileSystem.writeJsonFileAtomic(
				authorizationAudit.auditPath,
				{
					...authorizationAudit.audit,
					status: "registered",
					workspaceId: context.workspaceId,
					registeredAt: Date.now(),
				},
				{ durable: true, fileMode: 0o600 },
			);
		deps.rememberWorkspace(context.workspaceId, context.repoPath);
		const projectsAfterAdd = await listWorkspaceIndexEntries();
		const activeWorkspaceId = deps.getActiveWorkspaceId();
		const hasActiveWorkspace = activeWorkspaceId
			? projectsAfterAdd.some((project) => project.workspaceId === activeWorkspaceId)
			: false;
		if (!hasActiveWorkspace) {
			await deps.setActiveWorkspace(context.workspaceId, context.repoPath);
		}
		const taskCounts = await deps.summarizeProjectTaskCounts(context.workspaceId, context.repoPath);
		await deps.broadcastRuntimeProjectsUpdated(context.workspaceId);
		return {
			ok: true,
			project: {
				...deps.createProjectSummary({
					workspaceId: context.workspaceId,
					repoPath: context.repoPath,
					taskCounts,
				}),
				visualIdentity: await projectVisualIdentityStore.read(
					context.workspaceId,
					deriveProjectDisplayNameFromRepoPath(context.repoPath),
				),
			},
		} satisfies RuntimeProjectAddResponse;
	}
	const filesystemRoot = resolve(deps.serverCwd, "/");
	const consolidation = deps.duplicateProjectConsolidationService;
	const confirmedProjectPermanentDeletionService = createConfirmedProjectPermanentDeletionService({
		getActiveWorkspaceId: deps.getActiveWorkspaceId,
		setActiveWorkspace: deps.setActiveWorkspace,
		clearActiveWorkspace: deps.clearActiveWorkspace,
		listProjectRuntimeSessionSummaries: deps.listProjectRuntimeSessionSummaries,
		stopAndCollectProjectRuntimeSessionsForSafePersistence:
			deps.stopAndCollectProjectRuntimeSessionsForSafePersistence,
		disposeProjectRuntime: deps.disposeProjectRuntime,
		broadcastRuntimeProjectsUpdated: deps.broadcastRuntimeProjectsUpdated,
		warn: deps.warn,
	});

	return {
		listInitiatives: async () => ({ initiatives: await initiativeStore.list() }),
		createInitiative: async (input) => {
			const initiative = await withInitiativeErrorMapping(() => initiativeStore.create(input));
			void deps.broadcastRuntimeProjectsUpdated(null);
			return initiative;
		},
		updateInitiative: async (input) => {
			const initiative = await withInitiativeErrorMapping(() => initiativeStore.update(input));
			void deps.broadcastRuntimeProjectsUpdated(null);
			return initiative;
		},
		setInitiativeArchived: async (input) => {
			const initiative = await withInitiativeErrorMapping(() => initiativeStore.setArchived(input));
			void deps.broadcastRuntimeProjectsUpdated(null);
			return initiative;
		},
		previewDuplicateProjectConsolidation: consolidation.preview,
		consolidateDuplicateProject: async (input, evidence) => {
			// 合并会改写任务归属：任一侧还有未结束的跨实例迁出或认领时不合并。
			await assertProjectHasNoPendingPeerTaskOwnershipTransfer(input.sourceWorkspaceId);
			await assertProjectHasNoPendingPeerTaskOwnershipTransfer(input.targetWorkspaceId);
			return consolidation.consolidate(
				input,
				await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
					taskMutationIntentKind: "duplicate_project_consolidated",
					kanbanRequestOriginActorEvidence: evidence,
				}),
			);
		},
		getAllProjectsTaskGroupQuerySnapshot: (input) => deps.getAllProjectsTaskGroupQuerySnapshot(input),
		setProjectVisualIdentity: async (input) => {
			await assertWorkspaceHasNotBeenConsolidated(input.workspaceId);
			const identity = await projectVisualIdentityStore.save(input);
			await deps.broadcastRuntimeProjectsUpdated(null);
			return identity;
		},
		resetProjectVisualIdentityToDefault: async (input) => {
			await assertWorkspaceHasNotBeenConsolidated(input.workspaceId);
			const project = (await listWorkspaceIndexEntries()).find((entry) => entry.workspaceId === input.workspaceId);
			if (!project) throw new Error("项目未注册或已删除");
			const identity = await projectVisualIdentityStore.reset(
				input.workspaceId,
				deriveProjectDisplayNameFromRepoPath(project.repoPath),
			);
			await deps.broadcastRuntimeProjectsUpdated(null);
			return identity;
		},
		readProjectIconImage: (input) => projectVisualIdentityStore.readImage(input.workspaceId, input.imageAssetId),
		listProjects: async (preferredWorkspaceId) => {
			const payload = await deps.buildProjectsPayload(preferredWorkspaceId);
			return {
				currentProjectId: payload.currentProjectId,
				projects: payload.projects,
			};
		},
		createProject: (request, grant, authorize) =>
			createProject(request, grant, async (path) => (await register(path)).project.id, authorize),
		previewProjectAdd: async (input) =>
			previewExplicitProjectRegistration(deps.resolveProjectInputPath(input.path, deps.serverCwd)),
		addProject: async (preferredWorkspaceId, input, evidence) => {
			const body = parseProjectAddRequest(input);
			const authorizationAudit = await authorizeExplicitProjectRegistration(body, evidence);
			const preferredWorkspaceContext = preferredWorkspaceId
				? await loadWorkspaceContextById(preferredWorkspaceId)
				: null;
			const resolveBasePath = preferredWorkspaceContext?.repoPath ?? deps.getActiveWorkspacePath() ?? process.cwd();
			try {
				let projectPath: string;
				if (body.gitUrl) {
					// Clone from Git URL. If a custom path is provided alongside
					// gitUrl, use it as the clone destination. Otherwise derive
					// a destination from the URL.
					// Resolve relative to serverCwd (the default clone base), not the
					// active project — the clone target belongs under the kanban
					// working directory, not inside another project.
					const customDest = body.path ? deps.resolveProjectInputPath(body.path, deps.serverCwd) : undefined;
					const cloneResult = await cloneGitRepository(body.gitUrl, deps.serverCwd, customDest, filesystemRoot);
					if (!cloneResult.ok) {
						return {
							ok: false,
							project: null,
							error: cloneResult.error ?? "Git clone failed.",
						} satisfies RuntimeProjectAddResponse;
					}
					projectPath = cloneResult.clonedPath;
				} else {
					// path is guaranteed to exist here by the schema refine and the gitUrl branch above.
					projectPath = deps.resolveProjectInputPath(body.path as string, resolveBasePath);
				}
				await deps.assertPathIsDirectory(projectPath);
				if (!deps.hasGitRepository(projectPath)) {
					if (!body.initializeGit) {
						return {
							ok: false,
							project: null,
							requiresGitInitialization: true,
							error: "This folder is not a git repository. Cline requires git to manage worktrees. Initialize git to continue.",
						} satisfies RuntimeProjectAddResponse;
					}
					const initResult = await initializeGitRepository(projectPath);
					if (!initResult.ok) {
						return {
							ok: false,
							project: null,
							error: initResult.error ?? "Failed to initialize git repository.",
						} satisfies RuntimeProjectAddResponse;
					}
				} else {
					const commitResult = await ensureInitialCommit(projectPath);
					if (!commitResult.ok) {
						return {
							ok: false,
							project: null,
							error: commitResult.error ?? "Failed to ensure initial commit.",
						} satisfies RuntimeProjectAddResponse;
					}
				}
				return await register(projectPath, authorizationAudit);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					project: null,
					error: message,
				} satisfies RuntimeProjectAddResponse;
			}
		},
		getPermanentDeletionPreview: async (_preferredWorkspaceId, input) => {
			const body = parseProjectPermanentDeletionPreviewRequest(input);
			return await confirmedProjectPermanentDeletionService.getPermanentDeletionPreview(body);
		},
		permanentlyDeleteProjectData: async (_preferredWorkspaceId, input) => {
			const body = parseProjectPermanentDeletionRequest(input);
			return lockedFileSystem.withLock(
				{ path: duplicateProjectConsolidationDirectory(), type: "directory" },
				async () => {
					await assertProjectIsNotInPendingConsolidation(body.projectId);
					await assertProjectHasNoPendingPeerTaskOwnershipTransfer(body.projectId);
					return confirmedProjectPermanentDeletionService.permanentlyDeleteProjectData(body);
				},
			);
		},
		pickProjectDirectory: async () => {
			try {
				const selectedPath = deps.pickDirectoryPathFromSystemDialog();
				if (!selectedPath) {
					return {
						ok: false,
						path: null,
						error: "No directory was selected.",
					};
				}
				return {
					ok: true,
					path: selectedPath,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					path: null,
					error: message,
				};
			}
		},
		listDirectoryContents: async (_preferredWorkspaceId, input) => {
			const body = parseDirectoryListRequest(input);
			const rootPath = filesystemRoot;
			const requestedPath = body.path?.trim() || "";
			// Reject absolute paths that fall outside the sandbox
			if (requestedPath && isAbsolute(requestedPath)) {
				if (!isPathWithinRoot(rootPath, requestedPath)) {
					return {
						ok: false,
						currentPath: rootPath,
						parentPath: null,
						rootPath,
						entries: [],
						error: "Access denied: absolute path is outside the server root directory.",
					} satisfies RuntimeDirectoryListResponse;
				}
				// Absolute path is within sandbox — fall through to existing stat/readdir logic
			}
			const resolvedPath = resolve(rootPath, requestedPath) || rootPath;

			if (!isPathWithinRoot(rootPath, resolvedPath)) {
				return {
					ok: false,
					currentPath: rootPath,
					parentPath: null,
					rootPath,
					entries: [],
					error: "Access denied: path is outside the server root directory.",
				} satisfies RuntimeDirectoryListResponse;
			}

			try {
				const dirStat = await stat(resolvedPath);
				if (!dirStat.isDirectory()) {
					return {
						ok: false,
						currentPath: resolvedPath,
						parentPath: null,
						rootPath,
						entries: [],
						error: "The specified path is not a directory.",
					} satisfies RuntimeDirectoryListResponse;
				}

				const dirEntries = await readdir(resolvedPath, { withFileTypes: true });
				const directoryEntries = dirEntries.filter((entry) => {
					if (!entry.isDirectory()) {
						return false;
					}
					if (entry.name.startsWith(".")) {
						return false;
					}
					return true;
				});

				directoryEntries.sort((a, b) => a.name.localeCompare(b.name));

				const entries = await Promise.all(
					directoryEntries.map(async (entry) => {
						const entryPath = resolve(resolvedPath, entry.name);
						let isGitRepository = false;
						try {
							const gitDirStat = await stat(resolve(entryPath, ".git"));
							isGitRepository = gitDirStat.isDirectory() || gitDirStat.isFile();
						} catch {
							// .git does not exist or is not accessible
						}
						return {
							name: entry.name,
							path: entryPath,
							isGitRepository,
						};
					}),
				);

				const isAtRoot = resolvedPath === rootPath;
				const rawParent = dirname(resolvedPath);
				const parentIsWithinRoot = isPathWithinRoot(rootPath, rawParent);
				const parentPath = isAtRoot ? null : parentIsWithinRoot ? rawParent : null;

				return {
					ok: true,
					currentPath: resolvedPath,
					parentPath,
					rootPath,
					entries,
				} satisfies RuntimeDirectoryListResponse;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const isPermissionError =
					error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EACCES";
				const isNotFoundError =
					error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
				return {
					ok: false,
					currentPath: resolvedPath,
					parentPath: null,
					rootPath,
					entries: [],
					error: isPermissionError
						? "Permission denied: cannot read this directory."
						: isNotFoundError
							? "Directory not found."
							: message,
				} satisfies RuntimeDirectoryListResponse;
			}
		},
		getAllProjectsTaskSearchIndex: async (): Promise<RuntimeAllProjectsTaskSearchIndexResponse> => {
			const entries = await listWorkspaceIndexEntries();
			const projectInputs = await Promise.all(
				entries.map(
					(entry): Promise<AllProjectsTaskSearchIndexProjectInput> =>
						// 逐项目 board 加载经共享的模块级 p-limit 单例钳流，避免项目数增长时无界并发读盘 + 主线程 JSON.parse
						// 停摆事件循环（参见 WORKSPACE_BOARD_LOAD_CONCURRENCY_LIMIT 的动机说明）。
						workspaceBoardLoadConcurrencyLimiter(async () => {
							const projectName = deriveProjectDisplayNameFromRepoPath(entry.repoPath);
							const [boardLoadOutcome, persistedProgressAndOwnershipSnapshot] = await Promise.all([
								loadWorkspaceBoardById(entry.workspaceId).then(
									(board) => ({ board }),
									(error: unknown) => {
										// 单个项目读盘失败（盘损坏 / 迁移中等）不阻断整体索引：跳过该项目。
										deps.warn(
											`Failed to load board for cross-project task search index (workspace ${entry.workspaceId}): ${
												error instanceof Error ? error.message : String(error)
											}`,
										);
										return { board: null };
									},
								),
								loadWorkspaceAgentConversationProgressAndOwnershipSnapshot(entry.workspaceId).catch(
									(error: unknown) => {
										// 推进时刻只影响排序与药丸：读不了就当这个项目没有推进记录，board 照常进索引。
										deps.warn(
											`Failed to read agent conversation progress for cross-project task search index (workspace ${entry.workspaceId}): ${
												error instanceof Error ? error.message : String(error)
											}`,
										);
										return {
											agentConversationProgressObservedAtByTaskId: new Map<string, number>(),
											workspaceTaskIdByConversationSessionId: new Map<string, string | null>(),
										};
									},
								),
							]);
							return {
								projectId: entry.workspaceId,
								projectName,
								board: boardLoadOutcome.board,
								...overlayLiveRuntimeSessionSummariesOntoPersistedAgentConversationProgressAndOwnershipSnapshot(
									{
										persistedSnapshot: persistedProgressAndOwnershipSnapshot,
										// 未加载的项目这里是空数组；已加载的项目以内存摘要为准（盘上可能滞后，也可能已被回纠）。
										liveRuntimeSessionSummaries: deps.listProjectRuntimeSessionSummaries(entry.workspaceId),
									},
								),
							};
						}),
				),
			);
			return projectAllProjectsTaskSearchIndex(projectInputs);
		},
		recordTaskOpenedByUser: async (
			input: RuntimeRecordTaskOpenedByUserRequest,
		): Promise<RuntimeRecordTaskOpenedByUserResponse> => {
			const openedAtMs = (deps.now ?? Date.now)();
			// 无代次校验的打开请求立刻同步通知内存会话保护（仅匹配已加载工作区的活会话，未知工作区天然 no-op），
			// 不等待磁盘索引读取与写队列，避免到期边界打开时被回收调度器抢杀。
			if (input.taskIncarnationCreatedAtEpochMs === undefined) {
				deps.onTaskOpenedByUser?.(input.workspaceId, input.taskId, openedAtMs);
			}
			// 只认已注册项目：账本按 workspace 目录落盘，未知 id 不该凭空造出一个目录。
			const isRegisteredWorkspace = (await listWorkspaceIndexEntries()).some(
				(entry) => entry.workspaceId === input.workspaceId,
			);
			if (!isRegisteredWorkspace) {
				return { recorded: false };
			}
			const record = async (write: () => Promise<boolean>): Promise<RuntimeRecordTaskOpenedByUserResponse> => {
				if (input.taskIncarnationCreatedAtEpochMs !== undefined) {
					deps.onTaskOpenedByUser?.(input.workspaceId, input.taskId, openedAtMs);
				}
				const recorded = await write();
				if (recorded) {
					// 「我最后打开」进 projects_updated 的跨项目切换面板条目；其他标签页 / origin 据此重排。
					void deps.broadcastRuntimeProjectsUpdated(null);
				}
				return { recorded };
			};
			if (input.taskIncarnationCreatedAtEpochMs === undefined)
				return record(() => recordTaskLastOpenedByUser(input.workspaceId, input.taskId, openedAtMs));
			return await withTaskLastOpenedByUserRecordWritesPaused([input.workspaceId], async () =>
				lockedFileSystem.withLock(getWorkspaceDirectoryLockRequest(input.workspaceId), async () => {
					const board = await loadWorkspaceBoardById(input.workspaceId);
					const card = board.columns
						.flatMap((column) => column.cards)
						.find((candidate) => candidate.id === input.taskId);
					if (card?.createdAt !== input.taskIncarnationCreatedAtEpochMs) return { recorded: false };
					return record(() =>
						recordTaskLastOpenedByUserWithinPausedWrites(input.workspaceId, input.taskId, openedAtMs),
					);
				}),
			);
		},
		listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon: async (
			input?: RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonRequest,
		): Promise<RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse> => {
			const activityHorizonMs =
				input?.activityHorizon === "all_time"
					? null
					: CROSS_PROJECT_TASK_SWITCHER_EXTENDED_REMAINING_SECTION_ACTIVITY_HORIZON_MS;
			return {
				activityHorizonMs,
				projects: await deps.listCrossProjectTaskSwitcherEntriesForAllProjectsWithinActivityHorizon(
					activityHorizonMs,
					{
						workspaceIds: input?.workspaceIds,
						omitsEntriesWithinBroadcastActivityScope: input?.omitsEntriesWithinBroadcastActivityScope,
					},
				),
			};
		},
		readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: async (
			input: RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesRequest,
		): Promise<RuntimeReadTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntriesResponse> => {
			return { tasks: await deps.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries(input) };
		},
	};
}
