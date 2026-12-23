import { lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { RuntimeAgentNativeConversationSessionIdentity } from "../core/api-contract";

// 在人工队列、写入阶段和跨重启确认通过端到端验证前，不为生产会话启用此通道。
export const CLAUDE_INBOX_DELIVERY_ENABLED = false;

export type Inbox = NonNullable<RuntimeAgentNativeConversationSessionIdentity["claudeInbox"]>;

export function localSocket(pid: number) {
	return join(process.env.CLAUDE_CODE_TMPDIR || "/tmp", "cc-socks", `${String(pid)}.sock`);
}

export function socketIdentity(path: string) {
	try {
		const dir = lstatSync(dirname(path));
		const file = lstatSync(path);
		if (
			!dir.isDirectory() ||
			dir.uid !== process.getuid?.() ||
			(dir.mode & 0o077) !== 0 ||
			!file.isSocket() ||
			file.uid !== dir.uid
		)
			return null;
		return [file.dev, file.ino, file.birthtimeMs].join(":");
	} catch {
		return null;
	}
}

// 仅由 SessionStart 采集，传递给本代 PTY。运行时按自己的临时目录重建路径，不接受任意路径。
export function observeClaudeInboxFromHook(): Inbox | undefined {
	const path = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
	const incarnation = process.env.KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID;
	if (!path || !incarnation) return;
	const pid = Number(basename(path, ".sock"));
	if (!Number.isSafeInteger(pid) || pid <= 0 || path !== localSocket(pid)) return;
	const fileIdentity = socketIdentity(path);
	if (fileIdentity) return { pid, incarnation, fileIdentity };
}
