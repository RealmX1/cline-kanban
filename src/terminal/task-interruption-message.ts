import { stripVTControlCharacters } from "node:util";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import { redactSecretShapedSubstringsInCommandLineText } from "../diagnostics/process-command-line-text-truncation-and-secret-redaction";
import { stripAnsiAndControl } from "./terminal-output-normalization";

// 仅用于明确的错误文本或从屏幕单独提取的错误段。落盘和详情出口都在截断前处理完整消息。
export function sanitizeTaskInterruptionMessage(message: string, source: "error" | "stderr" = "error"): string | null {
	const text = stripVTControlCharacters(stripAnsiAndControl(message))
		.replace(/\r\n?|[\u2028\u2029]/gu, "\n")
		.replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, " ")
		.trim();
	if (!text || !scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed) return null;
	// 区分已知错误名和可能带用户输入或凭据的字段。对不确定的内容仍拒绝输出。
	const sensitive = text.replace(
		/\b(?:authorization failed|prompt (?:is )?too long|session\/prompt|cookies? (?:expired|missing))\b/giu,
		"",
	);
	if (
		/(?:authorization|cookie|prompt|quota|resets?\s+(?:at|in|on|\d)|usage limit|配额|用量|提示词|BEGIN .*PRIVATE KEY|(?:^|\n)\s*(?:[❯›>$]|(?:user|system|assistant|用户|x-[\w-]+|(?:request )?(?:body|payload|messages?|content|headers?))\s*[:：=]))/iu.test(
			sensitive,
		)
	)
		return null;
	// ACP stderr 是累计输出。先检查完整上下文，再只取末尾错误段，不能把前面的日志一起落盘。
	if (source === "stderr") {
		// 完整的单行 JSON 日志不会跨行带入下一段错误。残缺对象和无值的字段仍可能是请求正文。
		if (/[:：=][ \t]*\n/u.test(text)) return null;
		for (const line of text.split("\n")) {
			if (!/[{}]/u.test(line)) continue;
			if (!line.trimStart().startsWith("{")) return null;
			try {
				JSON.parse(line);
			} catch {
				return null;
			}
		}
	}
	const diagnostic = source === "stderr" ? (extractTaskInterruptionErrorLine(text) ?? text) : text;
	// 先遮盖 URL 和单值凭据，避免把端口、查询串中的分隔符当作请求头。逐行处理以免吞掉下一行。
	const redacted = diagnostic.split("\n").map((line) =>
		redactSecretShapedSubstringsInCommandLineText(
			line
				.replace(/\b(?:https?|wss?|file):\/\/[^\s"'`{}<>]+/giu, (url) => (url.endsWith(")") ? "[URL])" : "[URL]"))
				.replace(/\b(connect (?:ETIMEDOUT|ECONNREFUSED)) (?:\d{1,3}\.){3}\d{1,3}:\d{1,5}\b/gu, "$1 [URL]"),
		)
			.replace(/(^|\s)(?:secret|token|password|api[_-]?key)=\[REDACTED\](?=$|\s)/giu, "$1[REDACTED]")
			.replace(/\b[\w.+-]+@[\w.-]+\.[a-z]+\b/giu, "[EMAIL]"),
	);
	// 错误对象可能回显整个请求。每一行都必须具备独立诊断格式，未知头部、请求体和任意键值仍整段拒绝。
	return redacted.every((line) => isDiagnosticLine(line.trim())) ? redacted.join("\n") : null;
}

// 只接收 Node 的函数名和位置格式，兼容作用域包、内部模块以及脱敏后的 ESM 地址。
const stackFrame =
	/^at\s+(?:async\s+|new\s+)?(?:(?:[\w.$]+(?:<anonymous>)?|<anonymous>)(?: \[as [\w.$]+\])?\s+\()?(?:\[URL\]|(?:node:internal\/)?[\w.@/+~-]+:\d+:\d+)\)?$/u;

function isDiagnosticLine(line: string): boolean {
	if (!line) return true;
	if (stackFrame.test(line)) return true;
	if (/^(?:根进程|ACP 子进程) pid=\d+ 在 SIGKILL 后仍存活$/u.test(line)) return true;
	if (
		/^"[\w./-]+" was not found on PATH, so the [\w.-]+ ACP session cannot start\. Install it and restart Kanban so the new PATH entry is inherited\.$/u.test(
			line,
		)
	)
		return true;
	if (
		/^([\w./-]+) requires authentication before it can start an ACP session\. Run `\1` in a terminal once to sign in, then start the task again\.$/u.test(
			line,
		)
	)
		return true;
	if (
		/^Failed to launch "[\w./-]+"\. Command not found\. Install a supported agent CLI and select it in Settings\.$/u.test(
			line,
		)
	)
		return true;
	// 只接受诊断前缀后的纯文本。未知的键值对（包括任意厂商自定义的鉴权头）一律拒绝。
	const plain = line.replace(/\[(?:REDACTED|EMAIL|URL)\]/gu, "");
	const rest = plain
		.replace(
			/^(?:Failed to start the [\w./-]+ ACP session|Failed to launch "[\w./-]+"|会话宿主通信失败|Kanban 原生控制宿主失败|stream disconnected before completion)[:：]\s*/u,
			"",
		)
		.replace(/^(?:(?:codex|claude|cursor):\s*)?(?:API Error|[\w.]*error|fatal|panic|caused by)\s*[:：]\s*/iu, "")
		.replace(/^(?:Transport error:\s*)?(?:network error:\s*)?error decoding response body$/u, "")
		.replace(/^request failed \(status=[45]\d\d\)$/iu, "")
		.replace(/^(?:ENOENT|ECONNRESET|ETIMEDOUT):\s*/u, "")
		.replace(/^(?:account\/read failed[:：]\s*)+/iu, "")
		.replace(/^原生实时查询超时[:：]\s*/u, "");
	if (/[{}[\]<>"\u0060]|%[a-f\d]{2}|\\(?:x[a-f\d]{2}|u[a-f\d]{4})/iu.test(rest)) return false;
	if (
		/[:：=]|\b(?:headers?|body|payload|messages|content|access[-_ ]?key|api[-_ ]?key|credential|password)\b/iu.test(
			rest,
		)
	)
		return false;
	return (
		rest !== plain ||
		errorStart.test(line) ||
		errorContinuation.test(line) ||
		/^(?:session\/prompt failed|SIGKILL 后仍有 \d+ 个后代进程存活|无法清理进程|(?:connection|stream|thread\/resume) (?:timed out|timeout|lost|failed|disconnected)|(?:ECONNRESET|ENOENT|ETIMEDOUT)\b)/iu.test(
			line,
		)
	);
}

const errorStart =
	/^(?:(?:codex|claude|cursor):\s*)?(?:(?:API Error|[\w.]*error|fatal|panic|caused by)\s*[:：]\s*\S|Kanban 原生控制宿主失败[：:]|会话宿主通信失败[：:]|无法确认复刻首条消息是否已被取走，已停止本次投递。|No conversation found\b|No previous chats found\b|Prompt (?:is )?too long\b|spawn \S+ ENOENT\b|account\/read failed:|unexpected status [45]\d\d\b|(?:■\s*)?Selected model is at capacity\.|stream disconnected before completion:)/iu;
const errorContinuation =
	/^(?:at\s+.+(?:\(\S+:\d+:\d+\)|:\d+:\d+)|Node\.js v\d|(?:account\/read failed:\s*)?workspace routing discovery (?:failed|timed out)|\(code -?\d+\)|thread\/resume\b)/iu;
const terminalDecoration = /^(?:[╭╮╰╯─━│┌┐└┘\s]+|[❯›>$]|(?:\?\s+for shortcuts|esc to interrupt))$/iu;

// 终端回显可能包含用户给出的报错示例。只读结尾的连续报错段，跳过已知边框/空提示符；
// 遇到普通内容即停止，不回扫任意历史行。运行时判定可要求错误独占最后一行。
export function extractTaskInterruptionErrorLine(tail: string, options?: { lastLineOnly: boolean }): string | null {
	const lines = stripAnsiAndControl(tail)
		.trimEnd()
		.split(/\r\n?|\n/u);
	const suffix: string[] = [];
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].trim().replace(/^(?:[\d;]{1,20}[Mm])?(?:\^\[\[<\d+;\d+;\d+[Mm]\s*)+/u, "");
		if (errorStart.test(line)) return [line, ...suffix].join("\n");
		if (options?.lastLineOnly) break;
		if (!line || terminalDecoration.test(line)) continue;
		if (!stackFrame.test(line) && !errorContinuation.test(line)) break;
		suffix.unshift(line);
	}
	return null;
}
