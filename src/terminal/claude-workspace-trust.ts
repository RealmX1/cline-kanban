import type { RuntimeAgentId } from "../core/api-contract";
import { isKanbanTaskWorktreeWorkingDirectoryPath } from "./kanban-task-worktree-working-directory-path";
import { stripAnsi } from "./output-utils";
import { normalizeTerminalText, stripAnsiAndControl } from "./terminal-output-normalization";

export const WORKSPACE_TRUST_CONFIRM_DELAY_MS = 100;

const TRUST_QUESTION =
	/(?:do you trust (?:the files in )?this folder|is this a project you created or one you trust)\s*\?/u;
const SELECTED_TRUST_OPTION = /^[❯>]\s*(?:\d+\.\s*)?(?:no,?\s*exit|yes,?\s*(?:proceed|i trust this folder))$/iu;

// Ink 的硬折行逐行带框线。先剥框再拼问句，光标与选项则必须同一行。
function trustLines(text: string): string[] {
	return stripAnsiAndControl(text)
		.split(/[\r\n]/u)
		.map((line) =>
			line
				.trim()
				.replace(/^[│┃]|[│┃]$/gu, "")
				.trim()
				.toLowerCase(),
		)
		.filter(Boolean);
}

// 启动正文也可能引用信任文案，运行中的会话不能仅因正文命中就持续阻止输入。
export function isClaudeTrustMenuVisible(text: string): boolean {
	const lines = trustLines(text);
	const cursor = lines.filter((line) => /^[❯>]/u.test(line)).at(-1);
	if (cursor && SELECTED_TRUST_OPTION.test(cursor)) return true;
	if (cursor && /^[❯>](?:$|\s*try\s|\u00a0)/iu.test(cursor)) return false;
	return TRUST_QUESTION.test(normalizeTerminalText(lines.join(" ")));
}

// 只根据当前屏幕中有标题、选项和唯一光标的菜单决定按键。分块输出仅用于唤起读屏。
export function readClaudeTrustSelection(text: string): "yes" | "up" | "down" | "unknown" {
	const lines = trustLines(text);
	if (!TRUST_QUESTION.test(normalizeTerminalText(lines.join(" ")))) return "unknown";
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
	return hasClaudeWorkspaceTrustPrompt(text) || TRUST_QUESTION.test(normalizeTerminalText(trustLines(text).join(" ")));
}

// Claude 已进入正常交互界面（而非仍在展示工作区信任菜单）后，应撤防信任弹窗自动回车，
// 防止后续对话文本或用户草稿里出现 "trust this folder" 字样时误触发自动提交。
// 刻意不把裸 "Claude Code" 品牌头或裸框线 `╭`/`╰` 当成已过信任弹窗：它们可能先于信任问题在首个 chunk 抵达。
const CLAUDE_NORMAL_INTERACTIVE_COMPOSER_LINE_REGEX = /(?:^|[\n\r])\s*[>❯](?:\s+(?!\d+\.\s)|$)/u;

export function isClaudeOutputPastWorkspaceTrustPrompt(text: string): boolean {
	const lines = trustLines(text);
	const lastCursor = lines.filter((line) => /^[❯>]/u.test(line)).at(-1);
	if (lastCursor && /^[❯>](?:$|\s*try\s)/iu.test(lastCursor)) return true;
	if (hasClaudeWorkspaceTrustPrompt(text) || lines.some((line) => SELECTED_TRUST_OPTION.test(line))) {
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
