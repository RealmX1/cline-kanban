import { open, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { getSessionMessages, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve } from "../agent-session-history/agent-native-transcript-recorded-working-directory-attribution";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import { isClaudeCodeUserInterruptionMarkerRecord } from "../agent-session-history/native-agent-conversation-transcript-activity";
import { pruneTreeStructuredTranscriptJsonlToActiveBranch } from "../agent-session-history/verified-canonical-session-transcript-reader";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { HotForkRejection, ParentNotReadyError } from "./rejection";
import { scanTranscriptLines } from "./transcript-lines";

function unavailable(reason: string): never {
	throw new HotForkRejection("parent_usage_unavailable", reason);
}

const knownModes = new Set(["default", "plan", "acceptEdits", "bypassPermissions", "auto", "dontAsk"]);

function record(text: string) {
	const row = parseTranscriptJsonRecord(text);
	if (!row || typeof row.type !== "string") unavailable("无法解析 Claude 历史记录");
	return row;
}
function isCompact(row: Record<string, unknown>) {
	return row.type === "system" && row.subtype === "compact_boundary";
}

// 数代次时才裁剪父链。取实际消息时交由 SDK，因为工具并行返回会产生多个兄弟节点。
// 单独保留结构，避免为了找有效压缩边界把所有旧正文装入内存。
async function readSource(path: string, sessionId: string, signal?: AbortSignal) {
	const handle = await open(path, "r");
	try {
		const before = await handle.stat({ bigint: true });
		const size = Number(before.size);
		if (!before.isFile() || !Number.isSafeInteger(size)) throw new HotForkRejection("source_changed");
		if (!size) throw new ParentNotReadyError("Claude 转录仍在写入");
		const links: string[] = [];
		let conversationEnd = 0,
			lastLink = 0;
		const positions = new Map<string, number>();
		let lastReportedMode: string | null = null;
		let last: Record<string, unknown> | undefined;
		await scanTranscriptLines(handle, size, signal, (text, position) => {
			const row = record(text);
			if (row.isSidechain === true) return;
			if (row.type === "continued-in" || row.type === "continued-from")
				unavailable("尚不能核实跨文件的 Claude 主干");
			if (row.sessionId !== undefined && row.sessionId !== sessionId) throw new HotForkRejection("source_changed");
			if ((row.type === "permission-mode" || row.type === "user") && typeof row.permissionMode === "string")
				lastReportedMode = knownModes.has(row.permissionMode) ? row.permissionMode : null;
			if (row.type === "assistant" || row.type === "user" || isCompact(row)) {
				if (!row.uuid || typeof row.uuid !== "string" || row.sessionId !== sessionId)
					unavailable("原生消息身份不完整");
				last = row;
				conversationEnd = position + Buffer.byteLength(text) + 1;
				lastLink = links.length + 1;
			}
			if (typeof row.uuid !== "string") return;
			if (!row.uuid) unavailable("转录包含空 UUID");
			if (positions.has(row.uuid)) unavailable("主干消息 UUID 重复");
			positions.set(row.uuid, position);
			const { type, subtype, uuid, sessionId: id, parentUuid, logicalParentUuid, isCompactSummary } = row;
			const preservedSegment = readTranscriptRecord(row.compactMetadata)?.preservedSegment;
			links.push(
				JSON.stringify({
					type,
					subtype,
					uuid,
					sessionId: id,
					parentUuid,
					logicalParentUuid,
					isCompactSummary,
					realAssistant:
						type === "assistant" &&
						row.isMeta !== true &&
						row.synthetic !== true &&
						row.isApiErrorMessage !== true &&
						readTranscriptRecord(row.message)?.model !== "<synthetic>",
					...(preservedSegment ? { compactMetadata: { preservedSegment } } : {}),
				}),
			);
		});
		if (!last) unavailable("没有可核对的 Claude 主干");
		// 尾部活动、附加信息和权限记录不能改变最后一个对话节点。
		links.length = lastLink;
		const active = pruneTreeStructuredTranscriptJsonlToActiveBranch(links.join("\n"), "claude")
			.trim()
			.split("\n")
			.map(record);
		const boundaries = active.filter(isCompact);
		const boundary = boundaries.at(-1);
		if (isCompact(last) || (boundary && !active.slice(active.indexOf(boundary) + 1).some((x) => x.realAssistant)))
			throw new HotForkRejection("cache_expired", "压缩后尚无独立的助手请求");
		if (last.type !== "assistant" || !active.some((x) => x.uuid === last?.uuid))
			unavailable("Claude 主干末消息未闭合");
		for (const row of active) {
			const ref = row.parentUuid ?? (isCompact(row) ? row.logicalParentUuid : undefined);
			if (typeof ref === "string" && (positions.get(ref) ?? Infinity) >= (positions.get(String(row.uuid)) ?? 0))
				unavailable("Claude 主干父消息缺失或顺序不明");
		}
		// 嵌套保留段可能引用更早压缩前的记录，存在保留段时不提前裁掉 SDK 的输入。
		const start =
			boundary && !readTranscriptRecord(boundary.compactMetadata)?.preservedSegment
				? (positions.get(String(boundary.uuid)) ?? 0)
				: 0;
		const entries: SessionStoreEntry[] = [];
		await scanTranscriptLines(
			handle,
			conversationEnd,
			signal,
			(text, offset) => {
				const row = record(text);
				if (row.isSidechain === true || typeof row.uuid !== "string") return;
				if (positions.get(row.uuid) !== offset) throw new HotForkRejection("source_changed");
				// progress 的正文不是消息。保留 SDK 连接父链所需的身份，不保存潜在的长工具流。
				if (row.type === "progress")
					entries.push({ type: row.type, uuid: row.uuid, parentUuid: row.parentUuid, sessionId: row.sessionId });
				else entries.push({ ...row, type: String(row.type), uuid: row.uuid });
			},
			{ startByteOffset: start },
		);
		const after = await handle.stat({ bigint: true });
		if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
			throw new ParentNotReadyError("Claude 转录仍在写入");
		return {
			entries,
			last,
			generation: boundaries.length,
			lastReportedMode,
			revision: [before.dev, before.ino, before.size, before.mtimeNs],
		};
	} finally {
		await handle.close();
	}
}

export async function readClaudeTranscript(
	summary: RuntimeTaskSessionSummary,
	sessionId: string,
	path: string,
	signal?: AbortSignal,
) {
	const { entries, last, generation, lastReportedMode, revision } = await readSource(path, sessionId, signal);
	const records = new Map(entries.map((x) => [x.uuid, x]));
	// 限定 SDK 只能读取刚核实的那一份文件，禁止按 cwd 另找会话、写入或启动 CLI。
	const messages = await getSessionMessages(sessionId, {
		dir: summary.workspacePath ?? undefined,
		sessionStore: {
			async load(key) {
				if (key.sessionId !== sessionId || key.subpath !== undefined) throw new HotForkRejection("source_changed");
				return entries;
			},
			async append() {
				throw new HotForkRejection("source_changed");
			},
		},
	});
	signal?.throwIfAborted();
	if (messages.at(-1)?.uuid !== last.uuid) unavailable("Claude SDK 返回的末消息与原生转录不一致");
	const checked = new Set<string>();
	for (const msg of messages) {
		const row = records.get(msg.uuid);
		if (
			!row ||
			row.type !== msg.type ||
			typeof row.cwd !== "string" ||
			!isAbsolute(row.cwd) ||
			msg.session_id !== sessionId
		)
			throw new HotForkRejection("source_changed");
		if (checked.has(row.cwd)) continue;
		if (!isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve(summary, row.cwd)) {
			const actual = await realpath(row.cwd).catch(() => null);
			if (!actual || !summary.workspacePath || actual !== (await realpath(summary.workspacePath)))
				throw new HotForkRejection("source_changed");
		}
		checked.add(row.cwd);
	}
	const projected = messages.map((msg) => {
		const row = records.get(msg.uuid);
		return {
			...msg,
			localNotice: Boolean(
				row &&
					(row.isApiErrorMessage === true ||
						row.synthetic === true ||
						(row.isMeta === true && msg.type === "assistant")),
			),
			metadata: row?.isMeta === true && msg.type === "user",
			interrupted: Boolean(row && isClaudeCodeUserInterruptionMarkerRecord(row)),
		};
	});
	return {
		messages: projected,
		generation,
		lastReportedMode,
		revision,
		version: typeof last.version === "string" ? last.version : "",
		lastAt: Date.parse(String(last.timestamp)),
	};
}
