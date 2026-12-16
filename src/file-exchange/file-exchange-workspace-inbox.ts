import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	type GitBackupRemoteVisibility,
	type GitBackupVisibilityProbe,
	inspectGitBackupRemoteVisibility,
} from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import {
	DEFAULT_WORKSPACE_INBOX_REPO_SUBDIR,
	type FileExchangeLandedStorageMode,
	type WorkspaceInboxEffectiveSettings,
	type WorkspaceInboxMode,
	type WorkspaceInboxSettings,
	workspaceInboxSettingsSchema,
} from "./file-exchange-contract";
import {
	assertManagedFileExchangeAncestorsContainNoSymlinks,
	resolveWorkspaceInboxBatchesDirectoryPath,
	resolveWorkspaceInboxSettingsFilePath,
} from "./file-exchange-storage-paths";

// 独立于 task-worktree.ts 的 `.git/info/exclude` 标记块：绝不覆盖现有 ignored 镜像块，也绝不修改 `.gitignore`。
const KANBAN_MANAGED_WORKSPACE_INBOX_EXCLUDE_START = "# BEGIN kanban-managed-workspace-inbox";
const KANBAN_MANAGED_WORKSPACE_INBOX_EXCLUDE_END = "# END kanban-managed-workspace-inbox";

export interface WorkspaceInboxRootResolverContext {
	workspaceId: string;
	workspacePath: string;
	repositoryVisibility: GitBackupRemoteVisibility;
}

/**
 * 预留扩展口：当未来为 open repo 绑定独立的 private shadow repo 工作区时，
 * 注入该解析器即可把 Workspace Inbox 直接路由到该私有工作区的受管接收目录，无需改动上层传输契约。
 */
export type WorkspaceInboxShadowRootResolver = (
	context: WorkspaceInboxRootResolverContext,
) => Promise<string | null> | string | null;

export interface WorkspaceInboxPolicyDependencies {
	visibilityProbe?: GitBackupVisibilityProbe;
	shadowRootResolver?: WorkspaceInboxShadowRootResolver;
}

function escapeGitIgnoreLiteral(relativePath: string): string {
	return relativePath
		.split("/")
		.map((segment) => segment.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]"))
		.join("/")
		.replace(/^([#!])/u, "\\$1");
}

function stripWorkspaceInboxExcludeBlock(content: string): string {
	const lines = content.split(/\r?\n/u);
	const kept: string[] = [];
	let insideBlock = false;
	for (const line of lines) {
		if (line === KANBAN_MANAGED_WORKSPACE_INBOX_EXCLUDE_START) {
			insideBlock = true;
			continue;
		}
		if (insideBlock) {
			if (line === KANBAN_MANAGED_WORKSPACE_INBOX_EXCLUDE_END) {
				insideBlock = false;
			}
			continue;
		}
		kept.push(line);
	}
	return kept.join("\n").replace(/\n+$/gu, "");
}

export function normalizeAndValidateWorkspaceInboxRepoRelativeDir(rawRelativeDir: string): string {
	const normalized = rawRelativeDir.trim().replaceAll("\\", "/").replace(/^\/+/u, "").replace(/\/+$/u, "");
	if (!normalized || normalized.length > 200 || normalized.includes("\0")) {
		throw new Error("Workspace Inbox 仓库内相对目录不合法。");
	}
	if (isAbsolute(rawRelativeDir.trim())) {
		throw new Error("Workspace Inbox 目录必须是相对仓库根目录的子路径，禁止绝对路径。");
	}
	const segments = normalized.split("/");
	if (
		segments.some(
			(segment) =>
				segment.length === 0 ||
				segment === "." ||
				segment === ".." ||
				segment.toLowerCase() === ".git" ||
				segment.toLowerCase() === "kanban-quota-control-plane",
		)
	) {
		throw new Error(`Workspace Inbox 相对目录包含禁止路径段：${rawRelativeDir}`);
	}
	return segments.join("/");
}

function isPathInsideOrEqual(rootPath: string, candidatePath: string): boolean {
	const rel = relative(resolve(rootPath), resolve(candidatePath));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function inspectWorkspaceRepositoryVisibility(input: {
	workspacePath: string;
	visibilityProbe?: GitBackupVisibilityProbe;
}): Promise<{ visibility: GitBackupRemoteVisibility; reason: string }> {
	const remotesResult = await runGit(input.workspacePath, ["remote"]);
	if (!remotesResult.ok) {
		return {
			visibility: "local_filesystem",
			reason: "目标目录不是 Git 仓库或无远端，按仅本机路径处理。",
		};
	}
	const remoteNames = remotesResult.stdout
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (remoteNames.length === 0) {
		return {
			visibility: "local_filesystem",
			reason: "Git 仓库未配置任何远端，按仅本机仓库处理。",
		};
	}
	// 与 4127f 一致：若仓库配置了 kanban.crossDeviceSync.publicRemote 则优先检查它，否则检查 origin 及所有远端（任一公开即判公开）。
	const configuredPublicRemoteResult = await runGit(input.workspacePath, [
		"config",
		"--get",
		"kanban.crossDeviceSync.publicRemote",
	]);
	const configuredPublicRemote = configuredPublicRemoteResult.ok ? configuredPublicRemoteResult.stdout.trim() : "";
	const orderedRemotes = [
		...(configuredPublicRemote && remoteNames.includes(configuredPublicRemote) ? [configuredPublicRemote] : []),
		...(remoteNames.includes("origin") && configuredPublicRemote !== "origin" ? ["origin"] : []),
		...remoteNames.filter((name) => name !== "origin" && name !== configuredPublicRemote),
	];

	let sawUnknown: { reason: string } | null = null;
	let sawPrivate: { reason: string } | null = null;
	for (const remoteName of orderedRemotes) {
		const inspection = await inspectGitBackupRemoteVisibility({
			repoPath: input.workspacePath,
			remote: remoteName,
			probe: input.visibilityProbe,
		});
		if (inspection.visibility === "public") {
			return {
				visibility: "public",
				reason: `远端 ${remoteName} 为公开仓库（${inspection.reason}）。`,
			};
		}
		if (inspection.visibility === "unknown" && !sawUnknown) {
			sawUnknown = { reason: `远端 ${remoteName} 可见性未知（${inspection.reason}）。` };
		} else if (inspection.visibility === "private" && !sawPrivate) {
			sawPrivate = { reason: `远端 ${remoteName} 已确认私有（${inspection.reason}）。` };
		}
	}
	if (sawUnknown) {
		return { visibility: "unknown", reason: sawUnknown.reason };
	}
	if (sawPrivate) {
		return { visibility: "private", reason: sawPrivate.reason };
	}
	return { visibility: "local_filesystem", reason: "仓库全部远端均为本机文件系统路径。" };
}

export async function readWorkspaceInboxSettings(workspaceId: string): Promise<WorkspaceInboxSettings> {
	await assertManagedFileExchangeAncestorsContainNoSymlinks({ workspaceId });
	const settingsPath = resolveWorkspaceInboxSettingsFilePath(workspaceId);
	const raw = await readFile(settingsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!raw) {
		return workspaceInboxSettingsSchema.parse({});
	}
	return workspaceInboxSettingsSchema.parse(JSON.parse(raw));
}

export async function writeWorkspaceInboxSettings(input: {
	workspaceId: string;
	workspacePath: string;
	mode?: WorkspaceInboxMode;
	repoRelativeDir?: string;
	deps?: WorkspaceInboxPolicyDependencies;
}): Promise<WorkspaceInboxEffectiveSettings> {
	await assertManagedFileExchangeAncestorsContainNoSymlinks({ workspaceId: input.workspaceId });
	const current = await readWorkspaceInboxSettings(input.workspaceId);
	const nextMode = input.mode ?? current.mode;
	const nextRepoRelativeDir =
		input.repoRelativeDir !== undefined
			? normalizeAndValidateWorkspaceInboxRepoRelativeDir(input.repoRelativeDir)
			: current.repoRelativeDir;

	const visibility = await inspectWorkspaceRepositoryVisibility({
		workspacePath: input.workspacePath,
		visibilityProbe: input.deps?.visibilityProbe,
	});
	if (nextMode === "repo_subdir" && (visibility.visibility === "public" || visibility.visibility === "unknown")) {
		throw new Error(
			`安全门禁拒绝在公开或可见性未知的仓库中启用 repo_subdir Workspace Inbox（${visibility.reason}）。请保持 runtime_home_only 或使用受管私有伴生工作区。`,
		);
	}

	const nextSettings: WorkspaceInboxSettings = workspaceInboxSettingsSchema.parse({
		schemaVersion: 1,
		mode: nextMode,
		repoRelativeDir: nextRepoRelativeDir,
		updatedAtEpochMs: Date.now(),
	});
	const settingsPath = resolveWorkspaceInboxSettingsFilePath(input.workspaceId);
	await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 });
	await lockedFileSystem.writeTextFileAtomic(settingsPath, `${JSON.stringify(nextSettings, null, "\t")}\n`);
	return await resolveEffectiveWorkspaceInboxSettings({
		workspaceId: input.workspaceId,
		workspacePath: input.workspacePath,
		deps: input.deps,
	});
}

export async function resolveEffectiveWorkspaceInboxSettings(input: {
	workspaceId: string;
	workspacePath: string;
	deps?: WorkspaceInboxPolicyDependencies;
}): Promise<WorkspaceInboxEffectiveSettings> {
	const configured = await readWorkspaceInboxSettings(input.workspaceId);
	const visibility = await inspectWorkspaceRepositoryVisibility({
		workspacePath: input.workspacePath,
		visibilityProbe: input.deps?.visibilityProbe,
	});
	const shadowWorkspaceRootPath = input.deps?.shadowRootResolver
		? await input.deps.shadowRootResolver({
				workspaceId: input.workspaceId,
				workspacePath: input.workspacePath,
				repositoryVisibility: visibility.visibility,
			})
		: null;

	// Fail-closed：即便配置文件曾手工改为 repo_subdir，一旦仓库为 public/unknown 仍自动降级到 runtime_home_only。
	const isPublicOrUnknown = visibility.visibility === "public" || visibility.visibility === "unknown";
	const openRepoGuardApplied = configured.mode === "repo_subdir" && isPublicOrUnknown;
	const effectiveMode: WorkspaceInboxMode = openRepoGuardApplied ? "runtime_home_only" : configured.mode;

	return {
		configuredMode: configured.mode,
		effectiveMode,
		repoRelativeDir: configured.repoRelativeDir || DEFAULT_WORKSPACE_INBOX_REPO_SUBDIR,
		repositoryVisibility: visibility.visibility,
		repositoryVisibilityReason: visibility.reason,
		openRepoGuardApplied,
		shadowWorkspaceRootPath: shadowWorkspaceRootPath ? resolve(shadowWorkspaceRootPath) : null,
	};
}

/**
 * 写入独立 `.git/info/exclude` 标记块（位于 git common dir，覆盖主工作树与所有 linked worktree）。
 */
export async function syncWorkspaceInboxGitExclude(input: {
	workspacePath: string;
	repoRelativeDir: string;
}): Promise<void> {
	const excludeResult = await runGit(input.workspacePath, ["rev-parse", "--git-path", "info/exclude"]);
	if (!excludeResult.ok || !excludeResult.stdout.trim()) {
		return;
	}
	const rawExcludePath = excludeResult.stdout.trim();
	const excludePath = isAbsolute(rawExcludePath) ? rawExcludePath : join(input.workspacePath, rawExcludePath);
	const normalizedRel = normalizeAndValidateWorkspaceInboxRepoRelativeDir(input.repoRelativeDir);

	const existingContent = await readFile(excludePath, "utf8").catch(() => "");
	const preservedContent = stripWorkspaceInboxExcludeBlock(existingContent);
	const managedBlock = [
		KANBAN_MANAGED_WORKSPACE_INBOX_EXCLUDE_START,
		"# Keep Kanban managed workspace inbox excluded from git status without touching .gitignore.",
		`/${escapeGitIgnoreLiteral(normalizedRel)}/`,
		KANBAN_MANAGED_WORKSPACE_INBOX_EXCLUDE_END,
	].join("\n");

	const nextContent = [preservedContent, managedBlock].filter(Boolean).join("\n\n").replace(/\n+$/gu, "");
	const normalizedNextContent = `${nextContent}\n`;
	if (normalizedNextContent === existingContent) {
		return;
	}
	await mkdir(dirname(excludePath), { recursive: true, mode: 0o700 });
	await lockedFileSystem.writeTextFileAtomic(excludePath, normalizedNextContent);
}

/**
 * 核验并确保仓库内部或 shadow 工作区接收根路径存在且全链路无符号链接逃逸。
 */
async function ensureSymlinkFreeSubdirectoryInsideRoot(input: {
	rootDirectoryPath: string;
	relativeDir: string;
}): Promise<string> {
	const rootInfo = await lstat(input.rootDirectoryPath);
	if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
		throw new Error(`工作区根目录无效或为符号链接：${input.rootDirectoryPath}`);
	}
	const rootRealPath = await realpath(input.rootDirectoryPath);
	const normalizedRel = normalizeAndValidateWorkspaceInboxRepoRelativeDir(input.relativeDir);
	let currentPath = rootRealPath;
	for (const segment of normalizedRel.split("/")) {
		currentPath = join(currentPath, segment);
		const info = await lstat(currentPath).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!info) {
			await mkdir(currentPath, { mode: 0o700 });
		} else if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new Error(`Workspace Inbox 路径段不是普通目录（拒绝符号链接逃逸）：${currentPath}`);
		}
		const segmentRealPath = await realpath(currentPath);
		if (!isPathInsideOrEqual(rootRealPath, segmentRealPath)) {
			throw new Error(`Workspace Inbox 目录逃出工作区根目录：${currentPath}`);
		}
	}
	return await realpath(currentPath);
}

export async function resolveWorkspaceInboxLandingDestination(input: {
	workspaceId: string;
	workspacePath: string;
	deps?: WorkspaceInboxPolicyDependencies;
}): Promise<{
	storageMode: Exclude<FileExchangeLandedStorageMode, "task_inbox_runtime_home">;
	parentBatchesDirectoryPath: string;
	effectiveSettings: WorkspaceInboxEffectiveSettings;
}> {
	const effectiveSettings = await resolveEffectiveWorkspaceInboxSettings(input);
	if (effectiveSettings.effectiveMode === "disabled") {
		throw new Error("当前项目已关闭 Workspace Inbox 接收（mode=disabled）。");
	}
	if (effectiveSettings.shadowWorkspaceRootPath) {
		const shadowInboxRoot = await ensureSymlinkFreeSubdirectoryInsideRoot({
			rootDirectoryPath: effectiveSettings.shadowWorkspaceRootPath,
			relativeDir: "inbox",
		});
		return {
			storageMode: "workspace_inbox_shadow_dir",
			parentBatchesDirectoryPath: shadowInboxRoot,
			effectiveSettings,
		};
	}
	if (effectiveSettings.effectiveMode === "repo_subdir") {
		await syncWorkspaceInboxGitExclude({
			workspacePath: input.workspacePath,
			repoRelativeDir: effectiveSettings.repoRelativeDir,
		});
		const repoInboxRoot = await ensureSymlinkFreeSubdirectoryInsideRoot({
			rootDirectoryPath: input.workspacePath,
			relativeDir: effectiveSettings.repoRelativeDir,
		});
		return {
			storageMode: "workspace_inbox_repo_subdir",
			parentBatchesDirectoryPath: repoInboxRoot,
			effectiveSettings,
		};
	}
	await assertManagedFileExchangeAncestorsContainNoSymlinks({ workspaceId: input.workspaceId });
	const batchesRoot = resolveWorkspaceInboxBatchesDirectoryPath(input.workspaceId);
	await mkdir(batchesRoot, { recursive: true, mode: 0o700 });
	return {
		storageMode: "workspace_inbox_runtime_home",
		parentBatchesDirectoryPath: batchesRoot,
		effectiveSettings,
	};
}
