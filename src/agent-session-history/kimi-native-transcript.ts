// Kimi 2.x wire 1.5 主会话转录路径解析；独立于活动读取器，避免把实时活动监控子图拉进其他消费者。
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { getKanbanManagedKimiCodeHome } from "../terminal/kimi-hook-config";
import { parseTranscriptJsonRecord, splitCompleteJsonLines } from "./bounded-agent-transcript-reader";

const MAX_KIMI_SESSION_INDEX_READ_BYTES = 1024 * 1024;
const MAX_KIMI_STATE_READ_BYTES = 1024 * 1024;

export async function readKimiBoundedCompleteTail(path: string, maximumBytes: number) {
	const handle = await open(path, "r");
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile()) return null;
		const offset = Math.max(0, metadata.size - maximumBytes);
		const buffer = Buffer.alloc(Math.min(metadata.size, maximumBytes));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
		const completeByteLength = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
		return {
			lines: splitCompleteJsonLines(
				buffer.subarray(0, completeByteLength),
				offset === 0 ? "file_start" : "file_end",
			),
			nextByteOffset: offset + completeByteLength,
			fileIdentity: `${metadata.dev}:${metadata.ino}`,
		};
	} finally {
		await handle.close();
	}
}

async function readBoundedJsonObject(path: string): Promise<Record<string, unknown> | null> {
	const handle = await open(path, "r");
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile() || metadata.size > MAX_KIMI_STATE_READ_BYTES) return null;
		const buffer = Buffer.alloc(metadata.size);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return parseTranscriptJsonRecord(buffer.subarray(0, bytesRead).toString("utf8"));
	} finally {
		await handle.close();
	}
}

export async function resolveExactKimiMainWirePath(input: {
	summary: Pick<RuntimeTaskSessionSummary, "agentId" | "workspacePath" | "agentNativeConversationSessionIdentity">;
}): Promise<string | null> {
	const identity = input.summary.agentNativeConversationSessionIdentity;
	const cwd = input.summary.workspacePath;
	if (identity?.sourceAgentId !== "kimi" || !identity.nativeSessionId || input.summary.agentId !== "kimi" || !cwd)
		return null;
	const home = getKanbanManagedKimiCodeHome();
	const index = await readKimiBoundedCompleteTail(
		join(home, "session_index.jsonl"),
		MAX_KIMI_SESSION_INDEX_READ_BYTES,
	);
	if (!index) return null;
	const matchingDirectories = new Set<string>();
	for (const line of index.lines) {
		const record = parseTranscriptJsonRecord(line);
		if (
			record?.sessionId === identity.nativeSessionId &&
			typeof record.workDir === "string" &&
			resolve(record.workDir) === resolve(cwd) &&
			typeof record.sessionDir === "string" &&
			isAbsolute(record.sessionDir)
		)
			matchingDirectories.add(record.sessionDir);
	}
	if (matchingDirectories.size !== 1) return null;
	const [matchedDirectory] = [...matchingDirectories];
	if (!matchedDirectory) return null;
	const directory = await realpath(matchedDirectory);
	const sessionsRoot = await realpath(join(home, "sessions"));
	const relativeDirectory = relative(sessionsRoot, directory);
	if (!relativeDirectory || relativeDirectory.startsWith("..") || isAbsolute(relativeDirectory)) return null;
	const state = await readBoundedJsonObject(join(directory, "state.json"));
	if (
		state?.version !== 2 ||
		state.id !== identity.nativeSessionId ||
		typeof state.cwd !== "string" ||
		resolve(state.cwd) !== resolve(cwd)
	)
		return null;
	const path = await realpath(join(directory, "agents", "main", "wire.jsonl"));
	if (relative(directory, path) !== join("agents", "main", "wire.jsonl")) return null;
	// 每次读取核实协议头，不能用未知协议中的相似字段推断接受。
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(1024);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const firstLf = buffer.subarray(0, bytesRead).indexOf(0x0a);
		if (firstLf < 0) return null;
		const header = parseTranscriptJsonRecord(buffer.subarray(0, firstLf).toString("utf8"));
		return header?.type === "metadata" && header.protocol_version === "1.5" ? path : null;
	} finally {
		await handle.close();
	}
}
