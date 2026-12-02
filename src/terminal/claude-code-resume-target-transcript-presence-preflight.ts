import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { encodeClaudeProjectDirectoryName } from "../agent-session-history/bounded-agent-transcript-reader";

// 按 id 续跑 Claude 之前，先确认要续的那段对话的转录还在。
//
// 转录不在时 `claude --resume <id>` 会以退出码 1 秒退（No conversation found），而崩溃自动重启与前端陈旧自动续跑
// 会一遍遍再试同一个 id，直到熔断，终端里只剩一串看不懂的退出。跨实例认领导入之后转录被删，就是这个样子（731ea）。
// 这里在拉起进程之前就如实拒绝，并说清找过哪些位置。
//
// 判据刻意保守：hook 记录的转录路径与「Claude 按工作目录会去找的位置」**都**不存在时才拒绝——宁可放过一次
// 注定失败的续跑（退化成现状），也不能误拒一段其实接得上的对话。所以工作目录变了、而旧位置的转录还在时
// 不拦（Claude 是否接得上取决于它自己的查找规则），这种情形仍会照常拉起进程。
export type ClaudeCodeResumeTargetTranscriptPresence =
	| { present: true; transcriptPath: string }
	| { present: false; searchedTranscriptPaths: string[] };

// 与 Claude CLI 同口径：设置了 CLAUDE_CONFIG_DIR 时会话存放在它下面（Kanban 启动的 Claude 继承 runtime 的环境）。
function claudeCodeProjectsDirectoryPath(): string {
	return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "projects");
}

// Claude 按真实路径编码项目目录；工作目录读不到真实路径（已被删）时按原样编码，结果照样是「找不到」。
async function resolveRealPathOrOriginal(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		return path;
	}
}

async function isRegularFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

export async function inspectClaudeCodeResumeTargetTranscriptPresence(input: {
	nativeSessionId: string;
	recordedTranscriptPath: string | null | undefined;
	workingDirectoryPath: string;
}): Promise<ClaudeCodeResumeTargetTranscriptPresence> {
	const fileName = `${input.nativeSessionId}.jsonl`;
	const searchedTranscriptPaths: string[] = [];
	if (input.recordedTranscriptPath && basename(input.recordedTranscriptPath) === fileName) {
		if (await isRegularFile(input.recordedTranscriptPath))
			return { present: true, transcriptPath: input.recordedTranscriptPath };
		searchedTranscriptPaths.push(input.recordedTranscriptPath);
	}
	const workingDirectoryTranscriptPath = join(
		claudeCodeProjectsDirectoryPath(),
		encodeClaudeProjectDirectoryName(await resolveRealPathOrOriginal(input.workingDirectoryPath)),
		fileName,
	);
	if (!searchedTranscriptPaths.includes(workingDirectoryTranscriptPath)) {
		if (await isRegularFile(workingDirectoryTranscriptPath))
			return { present: true, transcriptPath: workingDirectoryTranscriptPath };
		searchedTranscriptPaths.push(workingDirectoryTranscriptPath);
	}
	return { present: false, searchedTranscriptPaths };
}

export function describeClaudeCodeResumeTargetTranscriptMissingRefusal(input: {
	nativeSessionId: string;
	searchedTranscriptPaths: readonly string[];
}): string {
	return `没有续接 Claude 会话 ${input.nativeSessionId}：本机找不到它的转录（查过 ${input.searchedTranscriptPaths.join("、")}）。转录不在时按 id 续跑只会立即退出，所以没有启动新进程。`;
}
