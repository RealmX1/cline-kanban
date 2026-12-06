// Antigravity 工作区信任弹窗识别与受管 task worktree 的单次会话 trustedWorkspaces 计算。
// 遵循安全边界：仅对 kanban 自己创建的 task worktree 注入单次 --settings trustedWorkspaces，
// 绝不改写 ~/.gemini/antigravity-cli/settings.json，也绝不替用户自动确认非 worktree 目录的信任弹窗。
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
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

export async function resolveAntigravityWorktreeTrustedWorkspacesForSession(input: {
	cwd: string;
	homeDirectoryPath: string;
	existingTrustedWorkspaces?: readonly string[];
}): Promise<string[] | undefined> {
	if (!isKanbanTaskWorktreeWorkingDirectoryPath(input.cwd)) return undefined;
	const userTrusted = await readAntigravityUserTrustedWorkspaces(input.homeDirectoryPath);
	const physicalCwd = await realpath(input.cwd).catch(() => input.cwd);
	const merged = new Set<string>();
	for (const candidate of [...userTrusted, ...(input.existingTrustedWorkspaces ?? []), input.cwd, physicalCwd]) {
		const trimmed = candidate.trim();
		if (trimmed) merged.add(trimmed);
	}
	return [...merged];
}
