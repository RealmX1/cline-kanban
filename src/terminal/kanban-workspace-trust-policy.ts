// 跨 Agent Harness 的统一 Workspace Trust 策略判定模块。
// 单一真相源：所有 Harness 统一消费这里的决策，不再各自复制「仅 worktree 放行」或无条件放行逻辑，
// 且绝不改写各 Agent 自己的全局私有配置文件。
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import {
	DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
	type RuntimeAgentWorkspaceTrustPolicy,
} from "../core/api-contract";
import { getTaskWorktreesHomePath } from "../state/workspace-state";

export type KanbanWorkspaceTrustDecisionReason =
	| "policy_allow_all"
	| "kanban_task_worktree"
	| "registered_project_directory"
	| "unregistered_directory";

export interface KanbanWorkspaceTrustDecision {
	trusted: boolean;
	reason: KanbanWorkspaceTrustDecisionReason;
	physicalCwd: string;
}

export interface EvaluateKanbanWorkspaceTrustDecisionSyncInput {
	cwd: string;
	policy?: RuntimeAgentWorkspaceTrustPolicy;
	projectPath?: string | null;
	registeredProjectPaths?: readonly string[];
}

export interface ResolveKanbanWorkspaceTrustDecisionInput extends EvaluateKanbanWorkspaceTrustDecisionSyncInput {
	listRegisteredProjectPaths?: () => Promise<readonly string[]>;
}

function normalizePathForDirectoryBoundaryComparison(targetPath: string): string {
	const resolved = resolve(targetPath);
	if (process.platform === "win32") {
		const normalized = resolved.replaceAll("\\", "/");
		const withoutTrailingSlash =
			normalized.length > 1 && !/^[A-Za-z]:\/$/u.test(normalized) ? normalized.replace(/\/+$/u, "") : normalized;
		return withoutTrailingSlash.toLowerCase();
	}
	return resolved.length > 1 ? resolved.replace(/\/+$/u, "") : resolved;
}

export function isPathEqualOrInsideDirectory(candidatePath: string, rootDirectoryPath: string): boolean {
	if (candidatePath.trim().length === 0 || rootDirectoryPath.trim().length === 0) {
		return false;
	}
	const candidate = normalizePathForDirectoryBoundaryComparison(candidatePath);
	const root = normalizePathForDirectoryBoundaryComparison(rootDirectoryPath);
	if (candidate === root) {
		return true;
	}
	const rootWithSlash = root.endsWith("/") ? root : `${root}/`;
	return candidate.startsWith(rootWithSlash);
}

function resolvePhysicalPathOrNullSync(targetPath: string): string | null {
	try {
		return realpathSync.native(targetPath);
	} catch {
		return null;
	}
}

// 按操作系统真实路径语义逐段归约符号链接与 `..`：
// 绝不在 `realpathSync` 之前调用 `path.resolve` 词法折叠 `symlink/..`（含 `..` 时始终走逐段归约），
// 既兼容 macOS `/tmp -> /private/tmp` 与合法项目根软链，又能阻止 `symlink/..` 逃逸到未注册外部目录。
export function resolveCanonicalPathSync(targetPath: string): string {
	const rawSegmentsCheck = targetPath.split(process.platform === "win32" ? /[\\/]+/u : /\/+/u);
	if (!rawSegmentsCheck.includes("..")) {
		const directPhysical = resolvePhysicalPathOrNullSync(targetPath);
		if (directPhysical !== null) {
			return directPhysical;
		}
	}
	const absoluteRaw = isAbsolute(targetPath) ? targetPath : join(process.cwd(), targetPath);
	const parsed = parse(absoluteRaw);
	const rawSegments = absoluteRaw.slice(parsed.root.length).split(process.platform === "win32" ? /[\\/]+/u : /\/+/u);
	let current = resolvePhysicalPathOrNullSync(parsed.root) ?? parsed.root;
	let stillExists = true;
	for (const segment of rawSegments) {
		if (!segment || segment === ".") {
			continue;
		}
		if (segment === "..") {
			current = dirname(current);
			const physicalParent = resolvePhysicalPathOrNullSync(current);
			if (physicalParent !== null) {
				current = physicalParent;
				stillExists = true;
			}
			continue;
		}
		const candidate = join(current, segment);
		if (stillExists) {
			const physical = resolvePhysicalPathOrNullSync(candidate);
			if (physical !== null) {
				current = physical;
				continue;
			}
			stillExists = false;
		}
		current = candidate;
	}
	return current;
}

export function resolveDirectoryOverridePathPreservingSymlinkSemanticsSync(
	baseDirectoryPath: string,
	overrideDirectoryPath: string,
): string {
	if (isAbsolute(overrideDirectoryPath)) {
		return resolveCanonicalPathSync(overrideDirectoryPath);
	}
	const physicalBaseDirectoryPath = resolveCanonicalPathSync(baseDirectoryPath);
	return resolveCanonicalPathSync(join(physicalBaseDirectoryPath, overrideDirectoryPath));
}

function resolveCanonicalKanbanTaskWorktreesRootSync(): string {
	const worktreesRoot = getTaskWorktreesHomePath();
	const directPhysical = resolvePhysicalPathOrNullSync(worktreesRoot);
	if (directPhysical !== null) {
		return directPhysical;
	}
	const physicalHome = resolvePhysicalPathOrNullSync(homedir());
	if (physicalHome !== null) {
		return join(physicalHome, ".cline", "worktrees");
	}
	return resolveCanonicalPathSync(worktreesRoot);
}

export async function loadRegisteredProjectPathsSafely(
	listRegisteredProjectPaths?: () => Promise<readonly string[]>,
): Promise<string[]> {
	if (!listRegisteredProjectPaths) {
		return [];
	}
	try {
		const indexedPaths = await listRegisteredProjectPaths();
		const validPaths: string[] = [];
		for (const projectPath of indexedPaths) {
			if (typeof projectPath === "string" && projectPath.trim().length > 0) {
				validPaths.push(projectPath);
			}
		}
		return validPaths;
	} catch {
		// 读取项目注册表异常时降级为空列表（仅检查 input.projectPath 与 worktree），避免阻断正常会话启动。
		return [];
	}
}

export function evaluateKanbanWorkspaceTrustDecisionSync(
	input: EvaluateKanbanWorkspaceTrustDecisionSyncInput,
): KanbanWorkspaceTrustDecision {
	const policy = input.policy ?? DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY;
	const physicalCwd = resolveCanonicalPathSync(input.cwd);

	if (policy === "allow_all") {
		return {
			trusted: true,
			reason: "policy_allow_all",
			physicalCwd,
		};
	}

	// 严格基于 canonical 物理路径做边界校验：
	// 项目或 worktree 内部指向未注册外部目录的符号链接、以及经 `..` 逃逸的路径绝不会命中逻辑前缀放行。
	const canonicalWorktreesRoot = resolveCanonicalKanbanTaskWorktreesRootSync();
	if (isPathEqualOrInsideDirectory(physicalCwd, canonicalWorktreesRoot)) {
		return {
			trusted: true,
			reason: "kanban_task_worktree",
			physicalCwd,
		};
	}

	const candidateProjectPaths = new Set<string>();
	if (typeof input.projectPath === "string" && input.projectPath.trim().length > 0) {
		candidateProjectPaths.add(input.projectPath);
	}
	if (input.registeredProjectPaths) {
		for (const projectPath of input.registeredProjectPaths) {
			if (typeof projectPath === "string" && projectPath.trim().length > 0) {
				candidateProjectPaths.add(projectPath);
			}
		}
	}

	for (const projectRootPath of candidateProjectPaths) {
		const canonicalProjectRootPath = resolveCanonicalPathSync(projectRootPath);
		if (isPathEqualOrInsideDirectory(physicalCwd, canonicalProjectRootPath)) {
			return {
				trusted: true,
				reason: "registered_project_directory",
				physicalCwd,
			};
		}
	}

	return {
		trusted: false,
		reason: "unregistered_directory",
		physicalCwd,
	};
}

export async function resolveKanbanWorkspaceTrustDecision(
	input: ResolveKanbanWorkspaceTrustDecisionInput,
): Promise<KanbanWorkspaceTrustDecision> {
	const policy = input.policy ?? DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY;
	if (policy === "allow_all") {
		return evaluateKanbanWorkspaceTrustDecisionSync({
			cwd: input.cwd,
			policy,
			projectPath: input.projectPath,
			registeredProjectPaths: input.registeredProjectPaths,
		});
	}
	const registeredProjectPaths =
		input.registeredProjectPaths ?? (await loadRegisteredProjectPathsSafely(input.listRegisteredProjectPaths));
	return evaluateKanbanWorkspaceTrustDecisionSync({
		cwd: input.cwd,
		policy,
		projectPath: input.projectPath,
		registeredProjectPaths,
	});
}
