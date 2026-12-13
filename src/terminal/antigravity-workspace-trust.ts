// Antigravity 工作区信任弹窗识别与单次会话 trustedWorkspaces 计算。
// 遵循安全边界：仅当统一 Workspace Trust 策略判定当前目录受信任时，通过单次 --settings trustedWorkspaces 放行，
// 绝不改写 ~/.gemini/antigravity-cli/settings.json，也绝不替用户自动确认未受信任目录的信任弹窗。
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildAntigravityCliStorageRootPath } from "../agent-session-history/antigravity-native-transcript";
import { isKanbanTaskWorktreeWorkingDirectoryPath } from "./kanban-task-worktree-working-directory-path";
import { normalizeTerminalText, stripAnsiAndControl } from "./terminal-output-normalization";

export function hasAntigravityWorkspaceTrustPrompt(text: string): boolean {
	const normalized = normalizeTerminalText(stripAnsiAndControl(text));
	return (
		normalized.includes("do you trust the contents of this project") &&
		(normalized.includes("antigravity cli") || normalized.includes("yes, i trust this folder"))
	);
}

export async function readAntigravityUserTrustedWorkspaces(homeDirectoryPath: string): Promise<string[]> {
	const settingsPath = join(buildAntigravityCliStorageRootPath(homeDirectoryPath), "settings.json");
	try {
		const raw = await readFile(settingsPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		const trusted = (parsed as Record<string, unknown>).trustedWorkspaces;
		if (!Array.isArray(trusted)) return [];
		return [
			...new Set(trusted.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)),
		];
	} catch {
		return [];
	}
}

export async function resolveAntigravityTrustedWorkspacesForSession(input: {
	cwd: string;
	homeDirectoryPath: string;
	shouldTrustDirectory?: boolean;
	physicalCwd?: string;
	existingTrustedWorkspaces?: readonly string[];
}): Promise<string[] | undefined> {
	const shouldTrust = input.shouldTrustDirectory ?? isKanbanTaskWorktreeWorkingDirectoryPath(input.cwd);
	if (!shouldTrust) return undefined;
	const userTrusted = await readAntigravityUserTrustedWorkspaces(input.homeDirectoryPath);
	const resolvedCwd = resolve(input.cwd);
	const physicalCwd = input.physicalCwd ?? (await realpath(input.cwd).catch(() => resolvedCwd));
	const merged = new Set<string>();
	for (const candidate of [
		...userTrusted,
		...(input.existingTrustedWorkspaces ?? []),
		input.cwd,
		resolvedCwd,
		physicalCwd,
	]) {
		// 保留路径首尾合法空格（POSIX 允许目录名以空格结尾，agy 做严格字节相等匹配）。
		if (candidate.trim().length > 0) merged.add(candidate);
	}
	return [...merged];
}

export const resolveAntigravityWorktreeTrustedWorkspacesForSession = resolveAntigravityTrustedWorkspacesForSession;
