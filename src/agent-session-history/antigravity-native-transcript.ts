// Antigravity 原生转录路径解析、安全边界校验与记录辅助工具。
// 所有消费者共用同一规范路径布局与 <USER_REQUEST> 包装解包规则。
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isAntigravityConversationId } from "../terminal/antigravity-terminal-status";

const USER_REQUEST_OPEN_TAG = "<USER_REQUEST>";
const USER_REQUEST_CLOSE_TAG = "</USER_REQUEST>";
const LEADING_CONTEXT_SUMMARY_BEFORE_USER_REQUEST_PATTERN =
	/^<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>(?:\r?\n)?(?=<USER_REQUEST>)/u;
const TRAILING_ANTIGRAVITY_SYSTEM_TAGS = ["ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"] as const;

function stripTrailingAntigravitySystemBlocks(text: string): string {
	let current = text;
	while (true) {
		const trimmedEnd = current.trimEnd();
		let stripped = false;
		for (const tag of TRAILING_ANTIGRAVITY_SYSTEM_TAGS) {
			const closeTag = `</${tag}>`;
			const openTag = `<${tag}>`;
			if (!trimmedEnd.endsWith(closeTag)) continue;
			const openIndex = trimmedEnd.lastIndexOf(openTag, trimmedEnd.length - closeTag.length);
			if (openIndex < 0) continue;
			current = trimmedEnd.slice(0, openIndex).replace(/\r?\n$/u, "");
			stripped = true;
			break;
		}
		if (!stripped) return current;
	}
}

// agy 写入 transcript_full.jsonl 的 created_at 仅精确到整秒（毫秒位恒为 .000Z）。
// 与毫秒级下界比较时向下对齐到整秒底，避免同秒内产生的真实输入被误判为早于边界。
export function alignEpochMsFloorToAntigravitySecondPrecision(epochMs: number): number {
	return Math.floor(epochMs / 1000) * 1000;
}

export function getAntigravityUserHomeDirectoryPath(homeDirectoryPath?: string): string {
	const trimmed = homeDirectoryPath?.trim();
	if (trimmed) return trimmed;
	const envHome = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
	return envHome?.trim() || homedir();
}

export function buildAntigravityCliStorageRootPath(homeDirectoryPath?: string): string {
	return join(getAntigravityUserHomeDirectoryPath(homeDirectoryPath), ".gemini", "antigravity-cli");
}

export function buildAntigravityNativeTranscriptPath(homeDirectoryPath: string, conversationId: string): string | null {
	if (!isAntigravityConversationId(conversationId)) return null;
	return join(
		buildAntigravityCliStorageRootPath(homeDirectoryPath),
		"brain",
		conversationId,
		".system_generated",
		"logs",
		"transcript_full.jsonl",
	);
}

export function buildAntigravityConversationDatabasePath(
	homeDirectoryPath: string,
	conversationId: string,
): string | null {
	if (!isAntigravityConversationId(conversationId)) return null;
	return join(buildAntigravityCliStorageRootPath(homeDirectoryPath), "conversations", `${conversationId}.db`);
}

export function isCanonicalAntigravityNativeTranscriptPath(filePath: string, conversationId: string): boolean {
	if (!isAntigravityConversationId(conversationId)) return false;
	if (basename(filePath) !== "transcript_full.jsonl") return false;
	const logsDirectory = dirname(filePath);
	if (basename(logsDirectory) !== "logs") return false;
	const systemGeneratedDirectory = dirname(logsDirectory);
	if (basename(systemGeneratedDirectory) !== ".system_generated") return false;
	const conversationBrainDirectory = dirname(systemGeneratedDirectory);
	if (basename(conversationBrainDirectory).toLowerCase() !== conversationId.toLowerCase()) return false;
	const brainDirectory = dirname(conversationBrainDirectory);
	if (basename(brainDirectory) !== "brain") return false;
	const antigravityCliDirectory = dirname(brainDirectory);
	if (basename(antigravityCliDirectory) !== "antigravity-cli") return false;
	const geminiDirectory = dirname(antigravityCliDirectory);
	return basename(geminiDirectory) === ".gemini";
}

async function resolveVerifiedExistingTranscriptCandidate(
	candidatePath: string,
	conversationId: string,
): Promise<string | null> {
	try {
		const metadata = await stat(candidatePath);
		if (!metadata.isFile()) return null;
		const resolvedPath = await realpath(candidatePath);
		return isCanonicalAntigravityNativeTranscriptPath(resolvedPath, conversationId) ? resolvedPath : null;
	} catch {
		return null;
	}
}

export async function resolveVerifiedAntigravityNativeTranscriptPath(input: {
	conversationId: string;
	recordedTranscriptPath?: string | null;
	homeDirectoryPath?: string;
}): Promise<string | null> {
	if (!isAntigravityConversationId(input.conversationId)) return null;
	const recordedTranscriptPath = input.recordedTranscriptPath?.trim();
	if (recordedTranscriptPath) {
		const verifiedRecorded = await resolveVerifiedExistingTranscriptCandidate(
			recordedTranscriptPath,
			input.conversationId,
		);
		if (verifiedRecorded) return verifiedRecorded;
		// 显式记录的路径若本身不符合 Antigravity 规范目录结构，拒绝静默回退到其他文件。
		if (!isCanonicalAntigravityNativeTranscriptPath(recordedTranscriptPath, input.conversationId)) return null;
	}
	const canonicalPath = buildAntigravityNativeTranscriptPath(
		getAntigravityUserHomeDirectoryPath(input.homeDirectoryPath),
		input.conversationId,
	);
	if (!canonicalPath) return null;
	return await resolveVerifiedExistingTranscriptCandidate(canonicalPath, input.conversationId);
}

export function unwrapAntigravityUserInputContent(rawContent: string): string {
	// Compaction 后 Antigravity 会在 <USER_REQUEST> 之前拼接 <CONTEXT_SUMMARY>...</CONTEXT_SUMMARY>。
	// 非贪婪且仅当紧跟 <USER_REQUEST> 时剥离，防止正文自身出现 </CONTEXT_SUMMARY> 造成错切。
	const working = rawContent.replace(LEADING_CONTEXT_SUMMARY_BEFORE_USER_REQUEST_PATTERN, "");
	if (!working.startsWith(USER_REQUEST_OPEN_TAG)) return rawContent;
	const afterOpenTag = working.slice(USER_REQUEST_OPEN_TAG.length).replace(/^\r?\n/u, "");
	// 从末尾反向剥离完整闭合的系统附注块，避免正文自身提及 <ADDITIONAL_METADATA> 时被左向正则提前吞掉。
	// 同时裁掉 </USER_REQUEST> 后的尾部空白/换行，避免无附注的闭合记录被误判为截断。
	const strippedTrailing = stripTrailingAntigravitySystemBlocks(afterOpenTag).trimEnd();
	if (strippedTrailing.endsWith(USER_REQUEST_CLOSE_TAG)) {
		return strippedTrailing.slice(0, strippedTrailing.length - USER_REQUEST_CLOSE_TAG.length).replace(/\r?\n$/u, "");
	}
	// 超长提示词可能被截断而缺失闭合 </USER_REQUEST>，此时剥离开头包装标签并保留全部剩余正文。
	return afterOpenTag;
}

export function parseAntigravityTranscriptRecordTimestampMs(record: Record<string, unknown>): number {
	const raw = record.created_at ?? record.timestamp ?? record.createdAt;
	return typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : Number.NaN;
}

export function isValidAntigravityTranscriptRecordShape(record: Record<string, unknown>): boolean {
	return (
		typeof record.step_index === "number" &&
		Number.isInteger(record.step_index) &&
		record.step_index >= 0 &&
		typeof record.source === "string" &&
		record.source.length > 0 &&
		typeof record.type === "string" &&
		record.type.length > 0
	);
}
