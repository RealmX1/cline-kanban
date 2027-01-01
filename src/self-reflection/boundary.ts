import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isTranscriptRecordedWorkingDirectoryOfSession } from "../agent-session-history/agent-native-transcript-recorded-working-directory-attribution";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
	splitCompleteJsonLines,
} from "../agent-session-history/bounded-agent-transcript-reader";
import {
	CodexTranscriptRecordTooLargeError,
	codexTranscriptMetadataMatchesPersistentMainConversation,
	openCodexTranscriptReadSource,
	readCodexTranscriptSessionMetadata,
	scanNativeTranscriptPrefix,
} from "../agent-session-history/codex-transcript-read-source";
import {
	resolveLastAgentConversationPromptCacheReferenceObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "../core/agent-conversation-activity-observation";
import type { ReflectionSource, RuntimeTaskSessionSummary } from "../core/api-contract";
import { digest, historyInfluences, identity } from "./analysis";
import { completionFromOutput, type HandbackCandidate, type HandbackReceipt } from "./handback";

// 与受管热分身的父转录核验一致。按单条原始 JSONL 字节（不含 LF）计，不限回合总长。
const maximumRecordBytes = 8 * 1024 * 1024;

interface Turn {
	id: string;
	startedAt: number;
	progress: string | null;
	completed: boolean;
	pending: Set<string>;
	receipt: HandbackReceipt | null;
}
export type Boundary = Pick<
	ReflectionSource,
	"turnId" | "progress" | "coverage" | "compaction" | "pendingTools" | "truncated" | "influences"
> & {
	receipt: HandbackReceipt | null;
};

// 转录是来源定位与交回证据。是否能复制同一份模型输入，仍由原生提供方单独证明。
export function codexBoundary(
	lines: string[],
	truncated: boolean,
	preTurn?: string,
	candidates: readonly HandbackCandidate[] = [],
): Boundary | null {
	const reader = boundaryReader(truncated, preTurn, candidates);
	reader.consume(lines);
	return reader.finish();
}

function boundaryReader(truncated: boolean, preTurn: string | undefined, candidates: readonly HandbackCandidate[]) {
	const influences = new Set<ReflectionSource["influences"][number]>();
	let turn: Turn | undefined,
		previous: Turn | undefined,
		compaction: string | null = null;
	function consume(lines: string[]) {
		for (const influence of historyInfluences(lines.join("\n"))) influences.add(influence);
		for (const line of lines) {
			const record = parseTranscriptJsonRecord(line);
			const p = readTranscriptRecord(record?.payload);
			if (!record || !p) {
				truncated = true;
				turn = previous = undefined;
				continue;
			}
			if ([record, p].some((item) => item.synthetic === true || item.isMeta === true || item.isSidechain === true))
				continue;
			if (record.type === "compacted" || (record.type === "event_msg" && p.type === "context_compacted")) {
				compaction = digest(line);
				// 自动压缩可能发生在同一回合中。只保留已核实、尚未闭合的回合身份，
				// 不把旧工具、旧交回或旧工作进展带入压缩后的历史。
				previous = undefined;
				if (!turn || turn.completed || turn.pending.size || (p.turn_id != null && p.turn_id !== turn.id)) {
					turn = undefined;
				} else {
					turn.progress = null;
					turn.receipt = null;
				}
				continue;
			}
			if (record.type === "event_msg") {
				if (p.type === "task_started" && typeof p.turn_id === "string") {
					previous = turn?.completed ? turn : undefined;
					turn = {
						id: p.turn_id,
						startedAt: Date.parse(String(record.timestamp)),
						progress: null,
						completed: false,
						pending: new Set(),
						receipt: null,
					};
				}
				if (
					["turn_aborted", "thread_rolled_back", "thread_reverted", "conversation_reverted"].includes(
						String(p.type),
					)
				)
					turn = previous = undefined;
				if (turn && p.type === "task_complete") {
					if (turn.id !== p.turn_id) {
						truncated = true;
						turn = previous = undefined;
						continue;
					}
					// 失败仅使这段工作失去资格，后续独立的正常回合仍可作为观察边界。
					if (p.error != null || turn.pending.size) {
						turn = previous = undefined;
						continue;
					}
					turn.completed = true;
				}
				continue;
			}
			if (!turn || turn.completed) continue;
			if (record.type === "turn_context" && p.turn_id !== turn.id) {
				truncated = true;
				turn = previous = undefined;
				continue;
			}
			if (record.type !== "response_item" || (p.turn_id != null && p.turn_id !== turn.id)) continue;
			if (p.type === "function_call" || p.type === "custom_tool_call") {
				if (typeof p.call_id !== "string" || turn.pending.has(p.call_id)) {
					truncated = true;
					turn = previous = undefined;
					continue;
				}
				turn.pending.add(p.call_id);
				turn.progress = digest(line);
			} else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
				if (typeof p.call_id !== "string" || !turn.pending.delete(p.call_id)) {
					truncated = true;
					turn = previous = undefined;
					continue;
				}
				turn.progress = digest(line);
				if (
					line.includes("operationId") ||
					(candidates.length && /REMOTE_INTEGRATED|LANDED_AND_VERIFIED/u.test(line))
				) {
					const at = Date.parse(String(record.timestamp));
					const result = completionFromOutput(p.output, candidates, at);
					if (result && at >= turn.startedAt) turn.receipt = { result, at };
				}
			} else if (p.type === "message" && p.role === "assistant") turn.progress = digest(line);
			else if (p.type === "message" && p.role === "user" && Array.isArray(p.content) && !turn.receipt) {
				for (const block of p.content) {
					const text = block?.type === "input_text" && typeof block.text === "string" ? block.text.trim() : "";
					if (!text.startsWith("【所属执行后台事件：")) continue;
					const at = Date.parse(String(record.timestamp));
					const result = completionFromOutput(text, candidates, at);
					if (result && at >= turn.startedAt) turn.receipt = { result, at, managedDigest: digest(text) };
				}
			}
		}
	}
	function finish(): Boundary | null {
		if (!turn || (preTurn !== undefined && turn.id !== preTurn)) return null;
		const partial = preTurn !== undefined && !turn.progress;
		const target = partial ? previous : turn;
		if (!target?.progress || (!preTurn && !target.completed)) return null;
		return {
			turnId: target.id,
			progress: target.progress,
			coverage: partial ? "previous_complete" : "current",
			compaction,
			pendingTools: target.pending.size,
			truncated,
			influences: [...influences],
			receipt: target.completed ? target.receipt : null,
		};
	}
	return { consume, finish };
}

export async function readBoundary(
	summary: RuntimeTaskSessionSummary,
	preTurn?: string,
	candidates: readonly HandbackCandidate[] = [],
	options?: { deadline?: number; cold: boolean; backup?: boolean },
): Promise<Boundary | null> {
	const native = summary.agentNativeConversationSessionIdentity;
	if (!native || native.sourceAgentId !== summary.agentId) return null;
	if (summary.agentId !== "codex") {
		// 暂无原生截止回执的 harness 只提供观察锚点，禁止冒充可派生的原生回合。
		const activity = resolveLastEffectiveAgentConversationActivityObservation(summary);
		const reference = resolveLastAgentConversationPromptCacheReferenceObservation(summary);
		if (
			!activity ||
			!reference ||
			activity.activityKind === "context_compaction" ||
			(activity.nativeSessionId && activity.nativeSessionId !== native.nativeSessionId)
		)
			return null;
		return {
			turnId: `observation:${reference.observedAtMs}`,
			progress: identity(reference.observedAtMs, reference.antigravityNativeResponse?.stepIndex),
			coverage: "current",
			compaction: null,
			pendingTools: null,
			truncated: true,
			influences: ["unknown"],
			receipt: null,
		};
	}
	if (!native.transcriptPath) return null;
	// 只看当前分片的连续完整行。不能拼接截断处或遍历父分片补造一个完整回合。
	const expired = () => options?.deadline !== undefined && Date.now() >= options.deadline;
	if (expired()) return null;
	const handle = await openCodexTranscriptReadSource(
		native.transcriptPath,
		native.nativeSessionId,
		undefined,
		maximumRecordBytes,
	);
	try {
		if (expired()) return null;
		const { record } = await readCodexTranscriptSessionMetadata(handle, maximumRecordBytes);
		if (expired()) return null;
		const meta = readTranscriptRecord(record.payload);
		if (
			!codexTranscriptMetadataMatchesPersistentMainConversation(native.nativeSessionId, record) ||
			(!isTranscriptRecordedWorkingDirectoryOfSession(summary, meta?.cwd) &&
				!(
					summary.workspacePath &&
					typeof meta?.cwd === "string" &&
					isAbsolute(meta.cwd) &&
					(await realpath(meta.cwd)) === (await realpath(summary.workspacePath))
				)) ||
			!["cli", "vscode"].includes(String(meta?.source))
		)
			return null;
		const before = await handle.stat();
		// 实际交回回合可超过 2 MiB。仅闭合后的扫描允许扩大窗口，实时 hook 继续严守小预算。
		const buf = Buffer.alloc(Math.min(before.size, (preTurn ? 1 : candidates.length ? 8 : 4) * 1024 * 1024));
		const start = before.size - buf.length;
		const { bytesRead } = await handle.read(buf, 0, buf.length, start);
		const after = await handle.stat();
		if (
			bytesRead !== buf.length ||
			buf.at(-1) !== 10 ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs
		)
			return null;
		const lines = splitCompleteJsonLines(buf, start ? "file_middle" : "file_start");
		const boundary = codexBoundary(lines, start > 0 || !!meta?.history_base, preTurn, candidates);
		// 普通扫表只查尾窗。有真实触发而尾窗不能证明完整回合时，从同一文件按完整行分批重放。
		if (
			boundary ||
			!start ||
			!(
				preTurn ||
				options?.deadline ||
				options?.cold ||
				options?.backup ||
				candidates.length ||
				lines.some((line) => line.includes("independent-backup"))
			)
		)
			return boundary;
		const reader = boundaryReader(!!meta?.history_base, preTurn, candidates);
		// 对流式压缩文件只能顺序解压一遍。读取器复用块内存，跨块保留未闭合的一行。
		const fragments: Buffer[] = [];
		let pending = 0;
		const decoder = new TextDecoder("utf-8", { fatal: true });
		const incomplete = new Error("超出反思读取期限");
		try {
			await scanNativeTranscriptPrefix(handle, before.size, (chunk) => {
				if (expired()) throw incomplete;
				const batch: string[] = [];
				let pos = 0;
				while (pos < chunk.length) {
					const nl = chunk.indexOf(10, pos);
					const part = chunk.subarray(pos, nl === -1 ? chunk.length : nl);
					pending += part.length;
					if (pending > maximumRecordBytes) throw new CodexTranscriptRecordTooLargeError();
					if (nl === -1) {
						fragments.push(Buffer.from(part));
						break;
					}
					if (pending) {
						const raw = decoder.decode(fragments.length ? Buffer.concat([...fragments, part]) : part);
						const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
						if (line) batch.push(line);
					}
					fragments.length = 0;
					pending = 0;
					pos = nl + 1;
				}
				reader.consume(batch);
			});
		} catch (error) {
			if (
				error === incomplete ||
				(error instanceof TypeError && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA")
			)
				return null;
			throw error;
		}
		if (pending || expired()) return null;
		const last = await handle.stat();
		if (last.size !== before.size || last.mtimeMs !== before.mtimeMs) return null;
		return reader.finish();
	} finally {
		await handle.close();
	}
}
