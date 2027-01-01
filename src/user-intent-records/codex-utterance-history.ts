// 原话包括回退掉的轮次。history_base 的截点只用来验证继承关系，绝不能用来裁剪原话。
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { HostSession, UserIntentHostAccess } from "./host-access";
import { isPlainRecord } from "./records-storage";
import type { ParsedUserInput } from "./utterance-collection";
import type { CodexFile } from "./utterance-collector";
import { buildUtteranceId, sha256Hex } from "./utterance-index";

import { codexCollaborationMode } from "./utterance-source-evidence";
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
		const registered = [session.transcriptPath, ...(session.otherTranscriptPaths ?? [])].filter(
			(path): path is string => !!path,
		);
		for (const path of registered) {
			const root = access?.nativeStorageRoot(path);
			if (!root || !access || !session.nativeSessionId) continue;
			for (const name of ["sessions", "archived_sessions"]) {
				const directory = join(dirname(root), name);
				if (!listings.has(directory))
					listings.set(
						directory,
						await access
							.listFiles(directory)
							.catch((error: NodeJS.ErrnoException) =>
								error.code === "ENOENT" && error.path === directory ? [] : null,
							),
					);
				const listing = listings.get(directory);
				if (!listing) gap = "无法列全 Codex 转录目录";
				for (const candidate of listing ?? []) {
					const logicalPath = access.jsonlPath(candidate);
					const fileName = basename(logicalPath);
					if (
						fileName.endsWith(`-${session.nativeSessionId}.jsonl`) ||
						fileName.includes(`-${session.nativeSessionId}_`)
					)
						paths.set(logicalPath, candidate);
				}
			}
		}
		// 归档会搬动路径而保留原文件名。读到两个同名文件则交给谱系检查拒绝歧义。
		const knownNames = new Set([...paths.keys()].map((path) => basename(path)));
		for (const path of registered) {
			const key = codexTranscriptJsonlPath(path);
			if (!knownNames.has(basename(key))) paths.set(key, path);
		}
		if (
			previousPaths.some(
				(path) =>
					!paths.has(codexTranscriptJsonlPath(path)) && !knownNames.has(basename(codexTranscriptJsonlPath(path))),
			)
		)
			gap = "以前收过的 Codex 分片缺失";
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
	modes: { ordinal: number; plan: boolean }[];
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
	const modes: Segment["modes"] = [];
	let end = 0;
	if (lines.at(-1) === "") lines.pop();
	for (const line of lines) {
		end += Buffer.byteLength(line) + 1;
		lineEnds.push(end);
		if (!line.trim()) continue;
		const record: unknown = JSON.parse(line);
		if (!isPlainRecord(record)) throw new Error("Codex 转录含无效记录");
		const payload = isPlainRecord(record.payload) ? record.payload : null;
		if (
			typeof record.type !== "string" ||
			(!payload && record.type !== "compacted") ||
			(record.type === "session_meta" && !access.matchesIdentity(nativeSessionId, record)) ||
			((record.type === "event_msg" || record.type === "response_item") && typeof payload?.type !== "string") ||
			(record.type === "event_msg" && payload?.type === "user_message" && typeof payload.message !== "string") ||
			(record.type === "response_item" &&
				payload?.role === "user" &&
				(payload.type !== "message" || !Array.isArray(payload.content)))
		)
			throw new Error("Codex 转录含无法识别的记录");
		if (record.type === "turn_context")
			modes.push({ ordinal: lineEnds.length, plan: codexCollaborationMode(payload?.collaboration_mode) === "plan" });
	}
	return {
		path,
		threadId,
		cwd: meta?.cwd,
		forkedFrom: meta?.forked_from_id,
		base: base?.data ?? null,
		lineEnds,
		modes,
	};
}

function checkedParts(segments: Segment[], session: HostSession, gap: string | null) {
	const { nativeSessionId } = session;
	const byThread = new Map(segments.map((segment) => [segment.threadId, segment]));
	if (byThread.size !== segments.length) return { parts: [], gap: "Codex 分片身份不唯一" };
	const ordered = segments.sort((a, b) => (a.base?.end_ordinal_exclusive ?? 0) - (b.base?.end_ordinal_exclusive ?? 0));
	const parts: Segment[] = [];
	const boundName = basename((session.transcriptPath ?? "").replace(/\.zst$/u, ""));
	const anchor =
		segments.find((part) => basename(part.path.replace(/\.zst$/u, "")) === boundName) ??
		byThread.get(nativeSessionId) ??
		segments[0];
	// 根段缺失时，当前文件和能沿继承指针找到的连续祖先仍然有独立的输入证据。
	const ancestors = new Set<Segment>();
	let cursor: Segment | undefined = anchor;
	while (cursor && !ancestors.has(cursor)) {
		ancestors.add(cursor);
		cursor = cursor.base ? byThread.get(cursor.base.thread_id) : undefined;
	}
	for (const part of ordered) {
		if (part.cwd !== anchor?.cwd) {
			gap = "Codex 分片的工作目录不一致";
			continue;
		}
		const { base } = part;
		if (!base) {
			if (part.threadId !== nativeSessionId) {
				gap = "Codex 续接分片缺少继承信息";
				continue;
			}
		} else if (
			!(
				part.threadId === nativeSessionId &&
				base.thread_id !== nativeSessionId &&
				base.thread_id === part.forkedFrom
			)
		) {
			const parent = byThread.get(base.thread_id);
			if (!parent) {
				gap ??= "Codex 父分片缺失或读不到";
				if (!ancestors.has(part)) continue;
			} else {
				const count = base.end_ordinal_exclusive - (parent.base?.end_ordinal_exclusive ?? 0);
				// 父段必须先通过校验，且累计行号严格递增，因此循环引用也不能通过。
				if (!parts.includes(parent) || parent.lineEnds[count - 1] !== base.end_byte_offset) {
					gap ??= "Codex 父分片的字节或累计行号边界不匹配";
					continue;
				}
				const inheritedPlan = parent.modes.filter((mode) => mode.ordinal <= count).at(-1)?.plan;
				if (inheritedPlan !== undefined) part.modes.unshift({ ordinal: 0, plan: inheritedPlan });
				for (const input of part.inputs)
					if (input.kind === "prompt" && input.planApproval === "check_parent")
						input.planApproval = inheritedPlan === true;
			}
		}
		parts.push(part);
	}
	return { parts, gap };
}

export async function readCodexUtteranceHistory(
	host: UserIntentHostAccess,
	session: HostSession,
	inventory: CodexInventory,
	lineSources: ReadonlyMap<string, string>,
	parseCurrentThread?: UserIntentHostAccess["parseTranscript"],
) {
	const access = host.codexTranscripts;
	if (!access) return { parts: [], gap: "无法核验 Codex 分片身份" };
	const codexTranscriptJsonlPath = access.jsonlPath;
	const segments: Segment[] = [];
	let gap = inventory.gap;
	for (const file of inventory.files) {
		const { path } = file;
		const read = await host.readTranscript({ ...session, transcriptPath: path }, true);
		if (read.status !== "read") {
			gap = read.reason;
			continue;
		}
		try {
			const segment = inspectSegment(access, path, session.nativeSessionId, read.jsonlText);
			const parsed =
				parseCurrentThread && segment.threadId === session.nativeSessionId
					? parseCurrentThread("codex", read.jsonlText, path)
					: host.parseTranscript("codex", read.jsonlText, path);
			if (!parsed || parsed.nativeSessionId !== session.nativeSessionId) throw new Error("Codex 分片解析身份不匹配");
			file.stat = { sizeBytes: read.sizeBytes, modifiedAtMs: read.modifiedAtMs };
			gap ??= read.incompleteReason ?? null;
			segments.push({ ...segment, inputs: parsed.inputs });
		} catch (error) {
			gap = error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Codex 分片解析失败";
		}
	}
	const checked = checkedParts(segments, session, gap);
	for (const part of checked.parts) {
		// 早期没有消息号时，共享包用文件内行号代替。已入账（含已撤销）的编号永远留给原文件。
		for (const input of part.inputs) {
			if (!input.messageId.startsWith("line-")) continue;
			const source = lineSources.get(buildUtteranceId({ ...session, messageId: input.messageId }));
			if (
				source
					? basename(codexTranscriptJsonlPath(source)) !== basename(codexTranscriptJsonlPath(part.path))
					: part.threadId !== session.nativeSessionId
			)
				input.messageId = `${input.messageId}@${sha256Hex(part.threadId).slice(0, 16)}`;
		}
	}
	return checked;
}
