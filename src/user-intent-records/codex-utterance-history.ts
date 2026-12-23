// 原话包括回退掉的轮次。history_base 的截点只用来验证继承关系，绝不能用来裁剪原话。
import { basename } from "node:path";
import { z } from "zod";
import type { HostSession, UserIntentHostAccess } from "./host-access";
import { isPlainRecord } from "./records-storage";
import type { ParsedUserInput } from "./utterance-collection";
import type { CodexFile } from "./utterance-collector";
import { buildUtteranceId, sha256Hex } from "./utterance-index";

export interface CodexInventory {
	files: CodexFile[];
	gap: string | null;
}

// 每次收录每个原生存储目录只枚举一次。只按已登记的会话号找候选，随后再逐份核对元数据。
export function createCodexInventoryReader(host: UserIntentHostAccess) {
	const access = host.codexTranscripts;
	const codexTranscriptJsonlPath = access?.jsonlPath ?? ((path: string) => path);
	const listings = new Map<string, string[] | null>();
	return async (session: HostSession, previousPaths: string[]): Promise<CodexInventory> => {
		const paths = new Map<string, string>();
		let gap: string | null = null;
		for (const path of [session.transcriptPath, ...(session.otherTranscriptPaths ?? [])]) {
			if (!path) continue;
			paths.set(codexTranscriptJsonlPath(path), path);
			const root = access?.nativeStorageRoot(path);
			if (!root || !access || !session.nativeSessionId) continue;
			if (!listings.has(root)) listings.set(root, await access.listFiles(root).catch(() => null));
			const listing = listings.get(root);
			if (!listing) gap = "无法列全 Codex 转录目录";
			for (const candidate of listing ?? []) {
				const logicalPath = codexTranscriptJsonlPath(candidate);
				const name = basename(logicalPath);
				if (name.endsWith(`-${session.nativeSessionId}.jsonl`) || name.includes(`-${session.nativeSessionId}_`))
					paths.set(logicalPath, candidate);
			}
		}
		if (previousPaths.some((path) => !paths.has(codexTranscriptJsonlPath(path)))) gap = "以前收过的 Codex 分片缺失";
		const files: CodexFile[] = [];
		for (const path of [...paths.values()].sort())
			files.push({ path, stat: await host.statTranscript({ ...session, transcriptPath: path }, true) });
		return { files, gap };
	};
}

const historyBase = z.object({
	thread_id: z.string().min(1),
	end_byte_offset: z.number().int().positive().safe(),
	end_ordinal_exclusive: z.number().int().positive().safe(),
});

interface Segment {
	path: string;
	threadId: string;
	cwd: unknown;
	forkedFrom: unknown;
	base: z.infer<typeof historyBase> | null;
	lineEnds: number[];
	inputs: ParsedUserInput[];
}

function inspectSegment(
	access: NonNullable<UserIntentHostAccess["codexTranscripts"]>,
	path: string,
	nativeSessionId: string,
	text: string,
) {
	const lines = text.split("\n");
	const header: unknown = JSON.parse(lines[0] ?? "");
	if (!isPlainRecord(header) || !access.matchesIdentity(nativeSessionId, header))
		throw new Error("Codex 分片会话身份不匹配");
	const meta = isPlainRecord(header.payload) ? header.payload : null;
	const name = basename(access.jsonlPath(path), ".jsonl");
	const threadId = name.split(`${nativeSessionId}_`)[1] ?? nativeSessionId;
	const base = meta?.history_base == null ? null : historyBase.safeParse(meta.history_base);
	if (base && (!base.success || meta?.history_mode !== "paginated")) throw new Error("Codex 分片继承信息无法核对");
	const lineEnds: number[] = [];
	let end = 0;
	if (lines.at(-1) === "") lines.pop();
	for (const line of lines) {
		const record: unknown = JSON.parse(line);
		if (!isPlainRecord(record)) throw new Error("Codex 转录含无效记录");
		const payload = isPlainRecord(record.payload) ? record.payload : null;
		if (
			typeof record.type !== "string" ||
			!payload ||
			(record.type === "session_meta" && !access.matchesIdentity(nativeSessionId, record)) ||
			((record.type === "event_msg" || record.type === "response_item") && typeof payload.type !== "string") ||
			(record.type === "event_msg" && payload.type === "user_message" && typeof payload.message !== "string") ||
			(record.type === "response_item" &&
				payload.role === "user" &&
				(payload.type !== "message" || !Array.isArray(payload.content)))
		)
			throw new Error("Codex 转录含无法识别的记录");
		end += Buffer.byteLength(line) + 1;
		lineEnds.push(end);
	}
	return { path, threadId, cwd: meta?.cwd, forkedFrom: meta?.forked_from_id, base: base?.data ?? null, lineEnds };
}

function verifyLineage(segments: Segment[], nativeSessionId: string): string | null {
	const byThread = new Map(segments.map((segment) => [segment.threadId, segment]));
	if (byThread.size !== segments.length) return "Codex 分片身份不唯一";
	for (const segment of segments) {
		const { base } = segment;
		if (!base) {
			if (segment.threadId !== nativeSessionId) return "Codex 续接分片缺少继承信息";
			continue;
		}
		// 分叉父会话有独立身份，其历史不属于本会话的待对账分片。
		if (
			segment.threadId === nativeSessionId &&
			base.thread_id !== nativeSessionId &&
			base.thread_id === segment.forkedFrom
		)
			continue;
		const parent = byThread.get(base.thread_id);
		if (!parent) return "Codex 父分片缺失或读不到";
		const inherited = parent.base?.end_ordinal_exclusive ?? 0;
		if (parent.lineEnds[base.end_ordinal_exclusive - inherited - 1] !== base.end_byte_offset)
			return "Codex 父分片的字节或累计行号边界不匹配";
	}
	return null;
}

export async function readCodexUtteranceHistory(
	host: UserIntentHostAccess,
	session: HostSession,
	inventory: CodexInventory,
	lineSources: ReadonlyMap<string, string>,
) {
	const access = host.codexTranscripts;
	if (!access) return { parts: [], gap: "无法核验 Codex 分片身份" };
	const codexTranscriptJsonlPath = access.jsonlPath;
	const segments: Segment[] = [];
	let gap = inventory.gap;
	for (const { path, stat } of inventory.files) {
		const read = await host.readTranscript({ ...session, transcriptPath: path }, true);
		if (read.status !== "read") {
			gap = read.reason;
			continue;
		}
		try {
			const segment = inspectSegment(access, path, session.nativeSessionId, read.jsonlText);
			const parsed = host.parseTranscript("codex", read.jsonlText, path);
			if (!parsed || parsed.nativeSessionId !== session.nativeSessionId) throw new Error("Codex 分片解析身份不匹配");
			if (stat?.sizeBytes !== read.sizeBytes || stat.modifiedAtMs !== read.modifiedAtMs)
				gap = "Codex 分片在读取时发生变化";
			segments.push({ ...segment, inputs: parsed.inputs });
		} catch (error) {
			gap = error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Codex 分片解析失败";
		}
	}
	gap ??= verifyLineage(segments, session.nativeSessionId);
	const anchor = segments.find((part) => part.path === session.transcriptPath) ?? segments[0];
	const parts: Segment[] = [];
	for (const part of segments) {
		if (part.cwd !== anchor?.cwd) {
			gap = "Codex 分片的工作目录不一致";
			continue;
		}
		// 早期没有消息号时，共享包用文件内行号代替。已入账（含已撤销）的编号永远留给原文件。
		for (const input of part.inputs) {
			if (!input.messageId.startsWith("line-")) continue;
			const source = lineSources.get(buildUtteranceId({ ...session, messageId: input.messageId }));
			if (
				source
					? codexTranscriptJsonlPath(source) !== codexTranscriptJsonlPath(part.path)
					: part.threadId !== session.nativeSessionId
			)
				input.messageId = `${input.messageId}@${sha256Hex(part.threadId).slice(0, 16)}`;
		}
		parts.push(part);
	}
	parts.sort((a, b) => (a.base?.end_ordinal_exclusive ?? 0) - (b.base?.end_ordinal_exclusive ?? 0));
	return { parts, gap };
}
