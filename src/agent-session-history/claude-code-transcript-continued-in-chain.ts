// Claude Code `continued-in` 链的解析：被 `/background` 或 ← 手势搬进后台的对话，在原转录末尾留下
// `{type:"continued-in", continuedInSessionId}`，对话在同目录的另一份转录里继续。
//
// 从 claude-code-background-session-ownership-preflight-before-resume.ts 抽出：那个模块带着终端输入框读取器等
// 运行期依赖，跨实例迁出预检只需要这一段纯文件读取。

import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

// `continued-in` 记录写在被搬走的转录末尾，其后只跟几行很小的 cost-state，尾部这么大足够覆盖。
const CLAUDE_CODE_TRANSCRIPT_TAIL_BYTES_SCANNED_FOR_CONTINUED_IN_RECORD = 256 * 1024;
const CLAUDE_CODE_CONTINUED_IN_CHAIN_MAXIMUM_FOLLOWED_HOPS = 16;

// `continued-in` 链：被 `/background` 或 ← 手势搬进后台的对话，在原转录末尾留下 `{type:"continued-in", continuedInSessionId}`。
// hook 没能把新 id 报回本任务时（后台会话的 hook env 继承自守护进程，可能指向别的任务，实测），记录的身份还停在
// 原 id 上；按原 id 续跑会撞上 "moved to a background session"，或接回一段已被后续对话甩在后面的历史。
// 沿链走到对话最新所在的 id，才是要核对、要续跑的目标。

interface ClaudeCodeTranscriptTailConversationRecordSummary {
	lastConversationRecordType: "user" | "assistant" | "continued-in" | null;
	continuedInSessionId: string | null;
}

export async function readClaudeCodeTranscriptTailConversationRecordSummary(
	transcriptPath: string,
): Promise<ClaudeCodeTranscriptTailConversationRecordSummary | null> {
	let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		fileHandle = await open(transcriptPath, "r");
		const { size } = await fileHandle.stat();
		const tailByteCount = Math.min(size, CLAUDE_CODE_TRANSCRIPT_TAIL_BYTES_SCANNED_FOR_CONTINUED_IN_RECORD);
		const buffer = Buffer.alloc(tailByteCount);
		await fileHandle.read(buffer, 0, tailByteCount, size - tailByteCount);
		const lines = buffer.toString("utf8").split("\n");
		// 窗口起点多半切在某行中间，第一行不完整，丢掉（除非窗口覆盖了整个文件）。
		const completeLines = tailByteCount < size ? lines.slice(1) : lines;
		const summary: ClaudeCodeTranscriptTailConversationRecordSummary = {
			lastConversationRecordType: null,
			continuedInSessionId: null,
		};
		for (const line of completeLines) {
			if (!line.trim()) {
				continue;
			}
			let record: unknown;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (!record || typeof record !== "object") {
				continue;
			}
			const recordType = (record as { type?: unknown }).type;
			if (recordType === "user" || recordType === "assistant") {
				summary.lastConversationRecordType = recordType;
				summary.continuedInSessionId = null;
			} else if (recordType === "continued-in") {
				const continuedInSessionId = (record as { continuedInSessionId?: unknown }).continuedInSessionId;
				if (typeof continuedInSessionId === "string" && continuedInSessionId.trim()) {
					summary.lastConversationRecordType = "continued-in";
					summary.continuedInSessionId = continuedInSessionId.trim();
				}
			}
		}
		return summary;
	} catch {
		return null;
	} finally {
		await fileHandle?.close().catch(() => {
			// 只读探测，关闭失败无后果。
		});
	}
}

async function doesFileExist(filePath: string): Promise<boolean> {
	try {
		return (await stat(filePath)).isFile();
	} catch {
		return false;
	}
}

// 返回对话最新所在的位置；原转录不是被搬走的（或读不到）时返回 null。
// 只沿着**同一项目目录**里存在的转录走：后台会话若开了 worktree 隔离，续跑它的 cwd 本就不是本任务的。
export async function followClaudeCodeConversationContinuedInChainFromTranscript(input: {
	transcriptPath: string;
}): Promise<{ nativeSessionId: string; transcriptPath: string } | null> {
	const visitedTranscriptPaths = new Set<string>([input.transcriptPath]);
	let latest: { nativeSessionId: string; transcriptPath: string } | null = null;
	let currentTranscriptPath = input.transcriptPath;
	for (let hop = 0; hop < CLAUDE_CODE_CONTINUED_IN_CHAIN_MAXIMUM_FOLLOWED_HOPS; hop += 1) {
		const summary = await readClaudeCodeTranscriptTailConversationRecordSummary(currentTranscriptPath);
		if (!summary || summary.lastConversationRecordType !== "continued-in" || !summary.continuedInSessionId) {
			break;
		}
		const continuationTranscriptPath = join(dirname(currentTranscriptPath), `${summary.continuedInSessionId}.jsonl`);
		if (
			visitedTranscriptPaths.has(continuationTranscriptPath) ||
			!(await doesFileExist(continuationTranscriptPath))
		) {
			break;
		}
		visitedTranscriptPaths.add(continuationTranscriptPath);
		latest = { nativeSessionId: summary.continuedInSessionId, transcriptPath: continuationTranscriptPath };
		currentTranscriptPath = continuationTranscriptPath;
	}
	return latest;
}
