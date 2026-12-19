import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	parseTranscriptJsonRecord,
	readBoundedJsonLines,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import type { RuntimeAgentNativeConversationSessionIdentity } from "../core/api-contract";
import type { CodexNativePromptDeliveryLedgerBinding } from "../core/codex-native-prompt-delivery-journal";
import {
	findTaskMessageInjectionRecord,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";

// 在人工队列、写入阶段和跨重启确认通过端到端验证前，不为生产会话启用此通道。
export const CLAUDE_INBOX_DELIVERY_ENABLED = false;

type Inbox = NonNullable<RuntimeAgentNativeConversationSessionIdentity["claudeInbox"]>;

function localSocket(pid: number) {
	return join(process.env.CLAUDE_CODE_TMPDIR || "/tmp", "cc-socks", `${String(pid)}.sock`);
}

function socketIdentity(path: string) {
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

// 2.1.353 空闲消息为 peer user，工作中则为 peer queued_command。预览、enqueue 或同文真人输入均非证明。
export function matchClaudeInboxAcceptance(
	record: Record<string, unknown>,
	nativeSessionId: string,
	wireText: string,
	senderPid: number,
) {
	if (
		record.sessionId !== nativeSessionId ||
		record.isSidechain === true ||
		record.synthetic === true ||
		typeof record.uuid !== "string" ||
		!record.uuid
	)
		return null;
	const queued = record.type === "attachment";
	const item = queued ? readTranscriptRecord(record.attachment) : record;
	const origin = readTranscriptRecord(item?.origin);
	if (item?.isMeta !== true || origin?.kind !== "peer" || origin.verifiedPeerPid !== senderPid) return null;
	if (queued) {
		if (item.type !== "queued_command" || item.commandMode !== "prompt" || item.prompt !== wireText) return null;
	} else {
		const content = readTranscriptRecord(record.message)?.content;
		if (
			record.type !== "user" ||
			record.turnOrigin !== "peer" ||
			typeof content !== "string" ||
			!content.startsWith(
				`Another Claude session sent a message:\n${wireText}\n\nThis came from another Claude session —`,
			)
		)
			return null;
	}
	return { nativeEventId: record.uuid, queuedBehindTurn: queued };
}

export function buildClaudePeerMessage(messageId: string, text: string) {
	return `[Kanban agent message ${messageId}]\n${text}`;
}

// 迟到 peer 与真人输入完全分开。随机标识只对应一次写入，可仅查有界尾窗，不依赖工具历史。
export async function readLateClaudeInboxAcceptance(input: {
	path: string;
	nativeSessionId: string;
	messageId: string;
	senderPid: number;
	text: string;
}) {
	const wireText = buildClaudePeerMessage(input.messageId, input.text);
	const file = await stat(input.path);
	if (!file.isFile()) return null;
	const { lines } = await readBoundedJsonLines(input.path, file.size, 2 * 1024 * 1024, "claude");
	for (const line of lines) {
		if (!line.includes(input.messageId)) continue;
		const record = parseTranscriptJsonRecord(line);
		if (!record) continue;
		const match = matchClaudeInboxAcceptance(record, input.nativeSessionId, wireText, input.senderPid);
		if (match) return match;
	}
	return null;
}

type DeliveryInput = {
	binding: CodexNativePromptDeliveryLedgerBinding;
	inbox: Inbox;
	nativeSessionId: string;
	taskId: string;
	transcriptPath: string;
	text: string;
	isCurrent: () => boolean;
	validate: () => Promise<boolean>;
	onWrite: () => void;
};

// Socket 没有可靠回包。写前固定原生转录文件和偏移，写后只读新增的完整行。
// 一旦登记写入意图，连接断开、暂扣、拒绝、超时一律禁止换通道重投。
export async function deliverClaudeInboxMessage(
	input: DeliveryInput,
): Promise<"unavailable" | "unconfirmed" | "accepted" | "queued" | "cancelled"> {
	const { binding, inbox, nativeSessionId } = input;
	const path = localSocket(inbox.pid);
	if (socketIdentity(path) !== inbox.fileIdentity) return "unavailable";
	const messageId = randomUUID();
	const wireText = buildClaudePeerMessage(messageId, input.text);
	// 首轮未开始时 Claude 的 SessionStart 已报告路径，但文件要到第一次输入才创建。
	const openTranscript = () =>
		open(input.transcriptPath, "r").catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
	let file: Awaited<ReturnType<typeof openTranscript>> = null;
	let reserved = false;
	const socket = createConnection(path);
	socket.on("error", () => socket.destroy());
	try {
		const connected = await new Promise<boolean>((resolve) => {
			socket.once("connect", () => resolve(true));
			socket.once("close", () => resolve(false));
			socket.setTimeout(1500, () => socket.destroy());
		});
		if (!connected || socketIdentity(path) !== inbox.fileIdentity) return "unavailable";
		file = await openTranscript();
		let offset = file ? (await file.stat()).size : 0;
		if (!input.isCurrent()) return "cancelled";
		const promptSha256 = createHash("sha256").update(input.text).digest("hex");
		const update = async (accepted?: { nativeEventId: string; queuedBehindTurn: boolean }) =>
			withTaskMessageInjectionLedgerLock(binding.ledgerPath, async (records) => {
				const entry = findTaskMessageInjectionRecord(records, binding.ledgerTaskId, binding.idempotencyKey);
				if (
					!entry ||
					entry.prompt_sha256 !== promptSha256 ||
					entry.attempt_id !== input.taskId ||
					entry.codex_native_prompt_delivery_operation ||
					entry.terminal_delivery_status !== "accepted_pending_submit_confirmation" ||
					(accepted ? entry.claude_inbox_delivery?.messageId !== messageId : !!entry.claude_inbox_delivery)
				)
					return { result: false };
				const operation = {
					nativeSessionId,
					runtimeSessionIncarnationId: inbox.incarnation,
					messageId,
					senderPid: process.pid,
					...accepted,
				};
				return {
					records: records.map((r) => (r === entry ? { ...r, claude_inbox_delivery: operation } : r)),
					result: true,
				};
			});
		reserved = true;
		if (!(await update())) return "unconfirmed";
		if (
			!(await input.validate()) ||
			!input.isCurrent() ||
			socket.destroyed ||
			socketIdentity(path) !== inbox.fileIdentity
		)
			return "cancelled";
		input.onWrite();
		socket.write(`${JSON.stringify({ type: "user", message: { role: "user", content: wireText } })}\n`);
		const deadline = Date.now() + 15_000;
		let rest = Buffer.alloc(0);
		const buffer = Buffer.allocUnsafe(128 * 1024);
		while (input.isCurrent() && Date.now() < deadline) {
			file ??= await openTranscript();
			if (!file) {
				await delay(200);
				continue;
			}
			const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
			if (!bytesRead) {
				await delay(200);
				continue;
			}
			offset += bytesRead;
			rest = Buffer.concat([rest, buffer.subarray(0, bytesRead)]);
			let newline = rest.indexOf(10);
			while (newline >= 0) {
				const line = rest.toString("utf8", 0, newline);
				rest = rest.subarray(newline + 1);
				if (line.includes(messageId)) {
					const record = parseTranscriptJsonRecord(line);
					const match = record && matchClaudeInboxAcceptance(record, nativeSessionId, wireText, process.pid);
					if (match && input.isCurrent() && (await update(match)))
						return match.queuedBehindTurn ? "queued" : "accepted";
				}
				newline = rest.indexOf(10);
			}
			if (rest.length > 4 * 1024 * 1024) return "unconfirmed";
		}
		return "unconfirmed";
	} catch {
		return reserved ? "unconfirmed" : "unavailable";
	} finally {
		socket.destroy();
		await file?.close().catch(() => {});
	}
}
