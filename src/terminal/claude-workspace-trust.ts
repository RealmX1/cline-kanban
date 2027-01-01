import type { RuntimeAgentId } from "../core/api-contract";
import { isKanbanTaskWorktreeWorkingDirectoryPath } from "./kanban-task-worktree-working-directory-path";
import { stripAnsi } from "./output-utils";
import { normalizeTerminalText, stripAnsiAndControl } from "./terminal-output-normalization";

export const WORKSPACE_TRUST_CONFIRM_DELAY_MS = 100;

// 只接受独立的菜单标题。输入回显中的「❯ Investigate Do you trust this folder?」不是启动菜单。
const TRUST_QUESTION =
	/^(?:quick\s+safety\s+check:\s*)?(?:do\s+you\s+trust\s+(?:the\s+files\s+in\s+)?this\s+folder|is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust)\s*\?/mu;
const SELECTED_TRUST_OPTION = /^[❯>]\s*(?:\d+\.\s*)?(?:no,?\s*exit|yes,?\s*(?:proceed|i trust this folder))$/iu;
const TRUST_OPTION = /^(?:[❯>]\s*)?(?:\d+\.\s*)?yes,?\s*i trust this folder$/u;
const OPTION_PREFIX = /^[❯>]\s*(?:\d+(?:\.|$)|y(?:e(?:s\b)?)?$|n$|yes,?\s*(?:i trust|proceed|$)|no,?\s*(?:exit|$))/u;

// Ink 的硬折行逐行带框线。先剥框再拼问句，光标与选项则必须同一行。
function trustLines(text: string): string[] {
	return stripAnsiAndControl(text)
		.split(/[\r\n]/u)
		.map((line) =>
			normalizeTerminalText(
				line
					.trim()
					.replace(/^[│┃]|[│┃]$/gu, "")
					.trim(),
			),
		)
		.filter(Boolean);
}

function hasTrustQuestion(lines: string[]): boolean {
	return TRUST_QUESTION.test(lines.join("\n"));
}

export function isSelectedClaudeTrustOption(line: string): boolean {
	return SELECTED_TRUST_OPTION.test(line.trim());
}

// 启动正文也可能引用信任文案，运行中的会话不能仅因正文命中就持续阻止输入。
export function isClaudeTrustMenuVisible(text: string): boolean {
	const lines = trustLines(text);
	const cursor = lines.filter((line) => /^[❯>]/u.test(line)).at(-1);
	if (cursor && !OPTION_PREFIX.test(cursor)) return false;
	// 其他启动菜单也可能包含 No, exit 和 Yes, proceed。
	return lines.some((line) => TRUST_OPTION.test(line)) || (cursor !== undefined && hasTrustQuestion(lines));
}

// 只根据当前屏幕中有标题、选项和唯一光标的菜单决定按键。分块输出仅用于唤起读屏。
export function readClaudeTrustSelection(text: string): "yes" | "up" | "down" | "unknown" {
	const lines = trustLines(text);
	if (!hasTrustQuestion(lines)) return "unknown";
	const selected = lines.filter((line) => /^[❯>]/u.test(line));
	const cursor = selected[0];
	if (!cursor || selected.length !== 1) return "unknown";
	const yes = /^(?:[❯>]\s*)?(?:\d+\.\s*)?yes,?\s*(?:i trust this folder|proceed)$/u;
	if (lines.filter((line) => yes.test(line)).length !== 1) return "unknown";
	if (yes.test(cursor)) return "yes";
	if (!/^[❯>]\s*(?:\d+\.\s*)?no,?\s*exit$/u.test(cursor)) return "unknown";
	const distance = lines.findIndex((line) => yes.test(line)) - lines.indexOf(cursor);
	return distance === 1 ? "down" : distance === -1 ? "up" : "unknown";
}

export function hasClaudeWorkspaceTrustPrompt(text: string): boolean {
	const normalized = normalizeTerminalText(stripAnsiAndControl(text));
	return (
		/yes,?\s*i\s*trust\s*this\s*folder/u.test(normalized) ||
		/do\s+you\s+trust\s+(?:the\s+files\s+in\s+)?this\s+folder/u.test(normalized) ||
		(/is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust/u.test(normalized) &&
			/yes,?\s*(?:proceed|i\s*trust)/u.test(normalized))
	);
}

// 允许问题和选项分块抵达，但独立的 No, exit / Yes, proceed 也可能来自其他启动菜单。
export function hasClaudeTrustStartupEvidence(text: string): boolean {
	const lines = trustLines(text);
	return hasTrustQuestion(lines) || lines.some((line) => TRUST_OPTION.test(line));
}

// Claude 已进入正常交互界面（而非仍在展示工作区信任菜单）后，应撤防信任弹窗自动回车，
// 防止后续对话文本或用户草稿里出现 "trust this folder" 字样时误触发自动提交。
// 刻意不把裸 "Claude Code" 品牌头或裸框线 `╭`/`╰` 当成已过信任弹窗：它们可能先于信任问题在首个 chunk 抵达。
const CLAUDE_NORMAL_INTERACTIVE_COMPOSER_LINE_REGEX = /(?:^|[\n\r])\s*[>❯](?:\s+(?!\d+\.\s)|$)/u;

export function isClaudeOutputPastWorkspaceTrustPrompt(text: string): boolean {
	const lines = trustLines(text);
	const lastCursor = lines.filter((line) => /^[❯>]/u.test(line)).at(-1);
	// 菜单的一行可能跨多个输出块。旧标题上方的正文不代表当前输入框已出现。
	if (lastCursor && OPTION_PREFIX.test(lastCursor)) return false;
	if (lines.some(isSelectedClaudeTrustOption)) return false;
	if (lines.some((line) => /^(?:do you trust|quick safety check|is this a project)/u.test(line))) {
		return false;
	}
	const normalized = normalizeTerminalText(stripAnsiAndControl(text));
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
