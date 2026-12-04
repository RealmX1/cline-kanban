// agent 异常退出时留存的屏幕尾：脱敏后进诊断 journal（用户决定：「进诊断 journal，先脱敏」）。
//
// 顺序固定为「拼逻辑行 → 整行脱敏 → 再截断」：
//   - xterm 的软折行（`isWrapped`）把一条长命令或一个 token 拆在两行，逐视觉行脱敏时只有前半截能被识别，
//     后半截原样留下。先按 `isWrapped` 拼回逻辑行再脱敏。（Ink 类 TUI 自己硬折行、`isWrapped` 恒为 false，
//     这类折断无法还原，属于脱敏正则本身的覆盖边界。）
//   - 先截断会让截断点之后的半截密钥逃过整段匹配的正则，所以截断一律放在脱敏之后。

import { redactSecretShapedSubstringsInCommandLineText } from "../diagnostics/process-command-line-text-truncation-and-secret-redaction";
import type { TerminalScreenLineSnapshot } from "./terminal-input-box-reader";

const ABNORMAL_EXIT_TERMINAL_TAIL_LOGICAL_LINE_COUNT = 40;
const ABNORMAL_EXIT_TERMINAL_TAIL_MAX_CHARACTERS_PER_LOGICAL_LINE = 2_000;
const ABNORMAL_EXIT_TERMINAL_TAIL_MAX_CHARACTERS = 16_000;

export function buildRedactedAbnormalExitTerminalTailText(
	lines: ReadonlyArray<Pick<TerminalScreenLineSnapshot, "text" | "isWrapped">>,
): string {
	const logicalLines: string[] = [];
	for (const line of lines) {
		if (line.isWrapped && logicalLines.length > 0) logicalLines[logicalLines.length - 1] += line.text;
		else logicalLines.push(line.text);
	}
	return logicalLines
		.slice(-ABNORMAL_EXIT_TERMINAL_TAIL_LOGICAL_LINE_COUNT)
		.map((line) =>
			redactSecretShapedSubstringsInCommandLineText(line).slice(
				0,
				ABNORMAL_EXIT_TERMINAL_TAIL_MAX_CHARACTERS_PER_LOGICAL_LINE,
			),
		)
		.join("\n")
		.slice(-ABNORMAL_EXIT_TERMINAL_TAIL_MAX_CHARACTERS);
}
