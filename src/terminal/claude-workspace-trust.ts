import type { RuntimeAgentId } from "../core/api-contract";
import { isKanbanTaskWorktreeWorkingDirectoryPath } from "./kanban-task-worktree-working-directory-path";
import { stripAnsi } from "./output-utils";
import { normalizeTerminalText, stripAnsiAndControl } from "./terminal-output-normalization";

export const WORKSPACE_TRUST_CONFIRM_DELAY_MS = 100;

export function hasClaudeWorkspaceTrustPrompt(text: string): boolean {
	const normalized = normalizeTerminalText(stripAnsiAndControl(text));
	return (
		/yes,?\s*i\s*trust\s*this\s*folder/u.test(normalized) ||
		/do\s+you\s+trust\s+(?:the\s+files\s+in\s+)?this\s+folder/u.test(normalized) ||
		(/is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust/u.test(normalized) &&
			/yes,?\s*(?:proceed|i\s*trust)/u.test(normalized))
	);
}

// Claude 已进入正常交互界面（而非仍在展示工作区信任菜单）后，应撤防信任弹窗自动回车，
// 防止后续对话文本或用户草稿里出现 "trust this folder" 字样时误触发自动提交。
// 刻意不把裸 "Claude Code" 品牌头或裸框线 `╭`/`╰` 当成已过信任弹窗：它们可能先于信任问题在首个 chunk 抵达。
const CLAUDE_NORMAL_INTERACTIVE_COMPOSER_LINE_REGEX = /(?:^|[\n\r])\s*[>❯](?:\s+(?!\d+\.\s)|$)/u;

export function isClaudeOutputPastWorkspaceTrustPrompt(text: string): boolean {
	if (hasClaudeWorkspaceTrustPrompt(text)) {
		return false;
	}
	const normalized = normalizeTerminalText(stripAnsiAndControl(text));
	if (normalized.includes("do you trust") || normalized.includes("quick safety check")) {
		return false;
	}
	const stripped = stripAnsi(text);
	return (
		normalized.includes("how can i help") ||
		normalized.includes("tips for getting started") ||
		CLAUDE_NORMAL_INTERACTIVE_COMPOSER_LINE_REGEX.test(stripped)
	);
}

export function shouldAutoConfirmClaudeWorkspaceTrust(
	agentId: RuntimeAgentId,
	cwd: string,
	shouldAutoTrustWorkspaceDirectory?: boolean,
): boolean {
	if (agentId !== "claude") {
		return false;
	}
	return shouldAutoTrustWorkspaceDirectory ?? isKanbanTaskWorktreeWorkingDirectoryPath(cwd);
}

export function stopWorkspaceTrustTimers(state: { workspaceTrustConfirmTimer: NodeJS.Timeout | null }): void {
	if (state.workspaceTrustConfirmTimer) {
		clearTimeout(state.workspaceTrustConfirmTimer);
		state.workspaceTrustConfirmTimer = null;
	}
}
