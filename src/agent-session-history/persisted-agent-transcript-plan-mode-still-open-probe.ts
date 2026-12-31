// 「这段 Claude 对话死掉时，是不是还停在一个没批准的 plan 里」——续跑前读 agent 自己落盘的转录来回答。
//
// 为什么非要有它：续跑（手动重启 / 打开任务时自动续跑 / 从 Done 恢复 / 为投递答案拉起已回收会话）一律不重放
// 「plan 起步」，却照样带上卡片的放权旗标（bypass 档是 `--dangerously-skip-permissions`）。Claude 自己本会在
// 交互式续跑时恢复 plan（存储的模式是 plan 且计划段落未退出），但命令行一旦显式指定权限模式就不再恢复。
// 于是会话死前若还在 plan 里，续跑出来就直接跳出了 plan——09-14 ～ 10-12 实测 18 次，其中 4 次 agent 没出计划
// 就开始改代码（最危险的形态：问题在 plan 里待答 → 会话被回收 → Kanban 补发答复 → 以 bypass 续跑）。
// 「起步意图」只回答开局那一刻；会话**此刻**在什么模式，只有转录记得。
//
// 转录里与此相关的记录（实测 Claude Code 2.1.x）：
//   - `{"type":"permission-mode","permissionMode":"plan"}`：每回合写一条当时的模式（无时间戳）；
//   - 人工提交的 user 记录自带 `permissionMode`；
//   - plan 期间每回合注入 `{"type":"attachment","attachment":{"type":"plan_mode"}}`，
//     退出后的下一回合注入 `attachment.type === "plan_mode_exit"`；
//   - agent 调 ExitPlanMode 后，获批的 tool_result 不带 `is_error`，被拒的 `is_error: true`。
// 「批准计划 → 立刻开工 → 还没到下一个人工回合就被回收」时，最后一条模式记录仍是 plan，只有其后获批的
// ExitPlanMode 结果能说明计划段落已经结束——故两类信号都要看。

import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import streamJson from "stream-json";
import type { RuntimeAgentId } from "../core/api-contract";
import {
	parseAntigravityTranscriptRecordTimestampMs,
	resolveVerifiedAntigravityNativeTranscriptPath,
	unwrapAntigravityUserInputContent,
} from "./antigravity-native-transcript";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";
import {
	readCompleteJsonLinesFromClaudeTranscriptTail,
	resolveClaudeTranscriptFileForAgentNativeConversationSession,
	resolveClaudeTranscriptFileThatContinueWouldResume,
} from "./claude-transcript-file-location-for-resume";

// 尾窗预算。plan 阶段的回合多是大块只读调研（Read / Grep 的大结果），最后一条模式记录可能离文件末尾不近，
// 故给得比模型探针（256KB）宽；续跑时只读一次，1MB 的顺序读成本可忽略。
export const MAX_TRANSCRIPT_TAIL_BYTES_PER_PLAN_MODE_PROBE_FILE = 1024 * 1024;

const CLAUDE_PLAN_PERMISSION_MODE = "plan";
const CLAUDE_EXIT_PLAN_MODE_TOOL_NAME = "ExitPlanMode";

export type ClaudeConversationPlanModeStateBeforeResume = "plan_mode_still_open" | "plan_mode_not_open";

export function supportsPersistedAgentTranscriptPlanModeStillOpenProbe(
	agentId: RuntimeAgentId | null | undefined,
): boolean {
	return agentId === "claude";
}

// 返回 null 的含义一律是「这次问不出结论」（agent 不支持 / 没有转录 / 读失败 / 尾窗里没有任何模式记录），
// 调用方必须把 null 当作「维持原有规则」，不得据此推断会话不在 plan 里。
export async function probeClaudeConversationPlanModeStateBeforeResume(input: {
	agentId: RuntimeAgentId | null | undefined;
	// 会话真正的工作目录（任务 worktree）：转录目录名由它编码而成，传错不会报错，只会静默查不到。
	workspacePath: string | null | undefined;
	// 有原生 session id（`--resume <id>` 续跑）就按 id 取；没有（`--continue`）就取 CLI 会接上的那一个。
	agentNativeConversationSessionId: string | null | undefined;
	// 覆盖 home 目录，供测试用真实文件系统夹具驱动（不 mock fs）。
	homeDirectoryPath?: string;
}): Promise<ClaudeConversationPlanModeStateBeforeResume | null> {
	const workspacePath = input.workspacePath?.trim();
	if (!workspacePath || !supportsPersistedAgentTranscriptPlanModeStillOpenProbe(input.agentId)) {
		return null;
	}
	const agentNativeConversationSessionId = input.agentNativeConversationSessionId?.trim();
	const transcriptFile = agentNativeConversationSessionId
		? await resolveClaudeTranscriptFileForAgentNativeConversationSession({
				workspacePath,
				agentNativeConversationSessionId,
				homeDirectoryPath: input.homeDirectoryPath,
			})
		: await resolveClaudeTranscriptFileThatContinueWouldResume(workspacePath, input.homeDirectoryPath);
	if (!transcriptFile) {
		return null;
	}
	const lines = await readCompleteJsonLinesFromClaudeTranscriptTail(
		transcriptFile,
		MAX_TRANSCRIPT_TAIL_BYTES_PER_PLAN_MODE_PROBE_FILE,
	);
	if (!lines) {
		return null;
	}
	return deriveClaudeConversationPlanModeStateFromTranscriptLines(lines);
}

export function deriveClaudeConversationPlanModeStateFromTranscriptLines(
	lines: readonly string[],
): ClaudeConversationPlanModeStateBeforeResume | null {
	let lastObservedPermissionMode: string | null = null;
	let planModeExitObservedAfterLastPermissionModeObservation = false;
	const exitPlanModeToolUseIdentities = new Set<string>();
	for (const line of lines) {
		const record = parseTranscriptJsonRecord(line);
		// 侧链（subagent）有自己的模式语境，不代表主对话。
		if (!record || record.isSidechain === true) {
			continue;
		}
		if (record.type === "permission-mode" && typeof record.permissionMode === "string") {
			lastObservedPermissionMode = record.permissionMode;
			planModeExitObservedAfterLastPermissionModeObservation = false;
			continue;
		}
		if (record.type === "attachment") {
			const attachmentType = readTranscriptRecord(record.attachment)?.type;
			if (attachmentType === "plan_mode") {
				lastObservedPermissionMode = CLAUDE_PLAN_PERMISSION_MODE;
				planModeExitObservedAfterLastPermissionModeObservation = false;
			} else if (attachmentType === "plan_mode_exit") {
				planModeExitObservedAfterLastPermissionModeObservation = true;
			}
			continue;
		}
		const message = readTranscriptRecord(record.message);
		const contentBlocks = Array.isArray(message?.content) ? message.content : [];
		if (record.type === "assistant") {
			for (const contentBlock of contentBlocks) {
				const block = readTranscriptRecord(contentBlock);
				if (
					block?.type === "tool_use" &&
					block.name === CLAUDE_EXIT_PLAN_MODE_TOOL_NAME &&
					typeof block.id === "string"
				) {
					exitPlanModeToolUseIdentities.add(block.id);
				}
			}
			continue;
		}
		if (record.type === "user") {
			if (typeof record.permissionMode === "string") {
				lastObservedPermissionMode = record.permissionMode;
				planModeExitObservedAfterLastPermissionModeObservation = false;
			}
			for (const contentBlock of contentBlocks) {
				const block = readTranscriptRecord(contentBlock);
				if (
					block?.type === "tool_result" &&
					typeof block.tool_use_id === "string" &&
					exitPlanModeToolUseIdentities.has(block.tool_use_id) &&
					block.is_error !== true
				) {
					planModeExitObservedAfterLastPermissionModeObservation = true;
				}
			}
		}
	}
	if (lastObservedPermissionMode === null) {
		return null;
	}
	return lastObservedPermissionMode === CLAUDE_PLAN_PERMISSION_MODE &&
		!planModeExitObservedAfterLastPermissionModeObservation
		? "plan_mode_still_open"
		: "plan_mode_not_open";
}

// Antigravity (`agy`) 本地会话的 cycle_mode 不随 SQLite 持久化；在缺乏实时 title 观测或看板外产生了更新回合时，
// 从 `transcript_full.jsonl` 末尾按有界 512 KiB 分块逆向扫描至多 8 MiB，找到最新一条确定性 `USER_INPUT`：
//   - 以 `/plan`（后接空白或行尾，大小写不敏感，可叠加 `/plan /grill-me ...`）开头的判定仍处于 Plan Mode；
//   - 否则判定已退出 Plan Mode；
//   - 跳过 `isSidechain === true`、`source === "SYSTEM_SDK"`（PreInvocation 钩子）、空白及 `/compact`；
//   - 超过单行安全上限（1 MiB）的记录经 stream-json 常数内存流式识别：非人类主对话记录（GENERIC / PLANNER_RESPONSE /
//     SYSTEM_SDK / 侧链）安全跳过；人类 USER_INPUT 仅截取 content 头部 4 KiB 识别 /plan 与普通指令前缀（支持尾部展开
//     @file 的超大附件消息），若前缀被超大 <CONTEXT_SUMMARY> 占满或记录无法解析则立刻 fail-neutral 终止返回 null；
//   - 扫完文件或耗尽预算仍无确定性 `USER_INPUT` 时返回 null（fail-neutral，维持调用方默认行为）。
export const MAX_ANTIGRAVITY_TRANSCRIPT_SCAN_BYTES_FOR_PLAN_MODE_PROBE = 8 * 1024 * 1024;
export const ANTIGRAVITY_TRANSCRIPT_REVERSE_CHUNK_BYTES = 512 * 1024;
const MAX_ANTIGRAVITY_TRANSCRIPT_SINGLE_LINE_BYTES_FOR_PLAN_MODE_PROBE = 1024 * 1024;
const MAX_OVERSIZED_ANTIGRAVITY_CONTENT_PREFIX_CHARS = 4096;
const MAX_OVERSIZED_ANTIGRAVITY_SCALAR_FIELD_CHARS = 128;
const ANTIGRAVITY_PLAN_MODE_PREFIX_PATTERN = /^\/plan(?:\s|$)/iu;
const ANTIGRAVITY_COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/iu;

type OversizedAntigravityTranscriptLineEvaluation =
	| { kind: "matched"; observation: AntigravityTranscriptPlanModeObservation }
	| { kind: "continue" }
	| { kind: "abort_indeterminate" };

async function inspectOversizedAntigravityTranscriptLine(
	transcriptPath: string,
	lineStart: number,
	lineEnd: number,
): Promise<OversizedAntigravityTranscriptLineEvaluation> {
	let depth = 0;
	let currentTopLevelKey: string | null = null;
	let inTopLevelString = false;
	let inTopLevelNumber = false;
	let sourceValue: string | null = null;
	let typeValue: string | null = null;
	let isSidechainValue = false;
	let createdAtString: string | null = null;
	let createdAtNumberText: string | null = null;
	let hasContentString = false;
	let contentPrefix = "";
	let contentWasTruncated = false;

	const appendBoundedScalar = (current: string | null, chunk: string): string => {
		const next = current ?? "";
		if (next.length >= MAX_OVERSIZED_ANTIGRAVITY_SCALAR_FIELD_CHARS) return next;
		return next + chunk.slice(0, MAX_OVERSIZED_ANTIGRAVITY_SCALAR_FIELD_CHARS - next.length);
	};

	try {
		await pipeline(
			createReadStream(transcriptPath, { start: lineStart, end: lineEnd - 1 }),
			streamJson.parser({ packValues: false, packKeys: true }),
			new Writable({
				objectMode: true,
				write(token: { name?: string; value?: unknown }, _encoding, callback) {
					const name = token.name;
					if (name === "startObject" || name === "startArray") {
						depth += 1;
						if (depth > 1) {
							inTopLevelString = false;
							inTopLevelNumber = false;
						}
					} else if (name === "endObject" || name === "endArray") {
						depth -= 1;
						if (depth === 1) currentTopLevelKey = null;
					} else if (depth === 1) {
						if (name === "keyValue" && typeof token.value === "string") {
							currentTopLevelKey = token.value;
						} else if (name === "startString") {
							inTopLevelString = true;
							if (currentTopLevelKey === "content") hasContentString = true;
						} else if (name === "endString") {
							inTopLevelString = false;
							currentTopLevelKey = null;
						} else if (name === "stringChunk" && inTopLevelString && typeof token.value === "string") {
							if (currentTopLevelKey === "source") {
								sourceValue = appendBoundedScalar(sourceValue, token.value);
							} else if (currentTopLevelKey === "type") {
								typeValue = appendBoundedScalar(typeValue, token.value);
							} else if (
								currentTopLevelKey === "created_at" ||
								currentTopLevelKey === "timestamp" ||
								currentTopLevelKey === "createdAt"
							) {
								if (createdAtString === null || currentTopLevelKey === "created_at") {
									createdAtString = appendBoundedScalar(
										currentTopLevelKey === "created_at" ? createdAtString : null,
										token.value,
									);
								}
							} else if (currentTopLevelKey === "content") {
								const remaining = MAX_OVERSIZED_ANTIGRAVITY_CONTENT_PREFIX_CHARS - contentPrefix.length;
								if (remaining > 0) {
									contentPrefix += token.value.slice(0, remaining);
									if (token.value.length > remaining) contentWasTruncated = true;
								} else if (token.value.length > 0) {
									contentWasTruncated = true;
								}
							}
						} else if (name === "startNumber") {
							inTopLevelNumber = true;
						} else if (name === "endNumber") {
							inTopLevelNumber = false;
							currentTopLevelKey = null;
						} else if (name === "numberChunk" && inTopLevelNumber && typeof token.value === "string") {
							if (
								currentTopLevelKey === "created_at" ||
								currentTopLevelKey === "timestamp" ||
								currentTopLevelKey === "createdAt"
							) {
								createdAtNumberText = appendBoundedScalar(createdAtNumberText, token.value);
							}
						} else if (name === "trueValue") {
							if (currentTopLevelKey === "isSidechain") isSidechainValue = true;
							currentTopLevelKey = null;
						} else if (name === "falseValue" || name === "nullValue") {
							currentTopLevelKey = null;
						}
					}
					callback();
				},
			}),
		);
	} catch {
		return { kind: "abort_indeterminate" };
	}

	if (!typeValue) return { kind: "abort_indeterminate" };
	if (isSidechainValue) return { kind: "continue" };
	if (typeValue !== "USER_INPUT" || (sourceValue !== "USER_EXPLICIT" && sourceValue !== "USER")) {
		return { kind: "continue" };
	}
	if (!hasContentString) return { kind: "abort_indeterminate" };
	// 若以 <CONTEXT_SUMMARY> 开头但 4 KiB 前缀内未闭合到 <USER_REQUEST>，无法看到真实用户请求，立即 fail-neutral 终止。
	if (contentPrefix.startsWith("<CONTEXT_SUMMARY>") && !contentPrefix.includes("</CONTEXT_SUMMARY>")) {
		return { kind: "abort_indeterminate" };
	}
	const unwrappedPrefix = unwrapAntigravityUserInputContent(contentPrefix).trim();
	if (unwrappedPrefix.length === 0) {
		return contentWasTruncated ? { kind: "abort_indeterminate" } : { kind: "continue" };
	}
	// 若前缀刚好截断在首个尚无空白的极短令牌上（例如 4090 个前导空白后只剩 `/pla`），fail-neutral 终止。
	if (contentWasTruncated && !/\s/u.test(unwrappedPrefix) && unwrappedPrefix.length < 16) {
		return { kind: "abort_indeterminate" };
	}
	if (ANTIGRAVITY_COMPACT_COMMAND_PATTERN.test(unwrappedPrefix)) {
		return { kind: "continue" };
	}
	const rawTimestampMs =
		createdAtString !== null
			? Date.parse(createdAtString)
			: createdAtNumberText !== null
				? Number(createdAtNumberText)
				: Number.NaN;
	const lastDefinitiveUserInputObservedAtMs =
		Number.isFinite(rawTimestampMs) && rawTimestampMs > 0 ? rawTimestampMs : null;
	return {
		kind: "matched",
		observation: {
			state: ANTIGRAVITY_PLAN_MODE_PREFIX_PATTERN.test(unwrappedPrefix)
				? "plan_mode_still_open"
				: "plan_mode_not_open",
			lastDefinitiveUserInputObservedAtMs,
		},
	};
}

export type AntigravityConversationPlanModeStateBeforeResume = "plan_mode_still_open" | "plan_mode_not_open";

export interface AntigravityTranscriptPlanModeObservation {
	state: AntigravityConversationPlanModeStateBeforeResume;
	lastDefinitiveUserInputObservedAtMs: number | null;
}

function extractAntigravityPlanModeObservationFromTranscriptLine(
	line: string,
): AntigravityTranscriptPlanModeObservation | null {
	if (!line.includes("USER_INPUT")) return null;
	const record = parseTranscriptJsonRecord(line);
	if (!record || record.isSidechain === true) return null;
	if (record.type !== "USER_INPUT") return null;
	if (record.source !== "USER_EXPLICIT" && record.source !== "USER") return null;
	if (typeof record.content !== "string") return null;
	const unwrapped = unwrapAntigravityUserInputContent(record.content).trim();
	if (unwrapped.length === 0) return null;
	if (ANTIGRAVITY_COMPACT_COMMAND_PATTERN.test(unwrapped)) return null;
	const rawTimestampMs = parseAntigravityTranscriptRecordTimestampMs(record);
	const lastDefinitiveUserInputObservedAtMs =
		Number.isFinite(rawTimestampMs) && rawTimestampMs > 0 ? rawTimestampMs : null;
	return {
		state: ANTIGRAVITY_PLAN_MODE_PREFIX_PATTERN.test(unwrapped) ? "plan_mode_still_open" : "plan_mode_not_open",
		lastDefinitiveUserInputObservedAtMs,
	};
}

export function deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines(
	lines: readonly string[],
): AntigravityTranscriptPlanModeObservation | null {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const observation = extractAntigravityPlanModeObservationFromTranscriptLine(lines[index] ?? "");
		if (observation) return observation;
	}
	return null;
}

export async function probeAntigravityConversationPlanModeStateBeforeResume(input: {
	conversationId: string | null | undefined;
	recordedTranscriptPath?: string | null;
	homeDirectoryPath?: string;
	maximumScanBytes?: number;
	reverseChunkBytes?: number;
	maximumSingleLineBytes?: number;
}): Promise<AntigravityTranscriptPlanModeObservation | null> {
	const conversationId = input.conversationId?.trim();
	if (!conversationId) return null;
	const transcriptPath = await resolveVerifiedAntigravityNativeTranscriptPath({
		conversationId,
		recordedTranscriptPath: input.recordedTranscriptPath,
		homeDirectoryPath: input.homeDirectoryPath,
	});
	if (!transcriptPath) return null;
	const maximumScanBytes = Math.max(
		1,
		input.maximumScanBytes ?? MAX_ANTIGRAVITY_TRANSCRIPT_SCAN_BYTES_FOR_PLAN_MODE_PROBE,
	);
	const reverseChunkBytes = Math.max(1, input.reverseChunkBytes ?? ANTIGRAVITY_TRANSCRIPT_REVERSE_CHUNK_BYTES);
	const maximumSingleLineBytes = Math.max(
		1,
		input.maximumSingleLineBytes ?? MAX_ANTIGRAVITY_TRANSCRIPT_SINGLE_LINE_BYTES_FOR_PLAN_MODE_PROBE,
	);
	try {
		const fileHandle = await open(transcriptPath, "r");
		try {
			const { size: fileSize } = await fileHandle.stat();
			if (fileSize <= 0) return null;
			const firstByteOffset = Math.max(0, fileSize - maximumScanBytes);
			let startsAtLineBoundary = firstByteOffset === 0;
			if (!startsAtLineBoundary) {
				const boundaryByte = Buffer.allocUnsafe(1);
				const { bytesRead } = await fileHandle.read(boundaryByte, 0, 1, firstByteOffset - 1);
				startsAtLineBoundary = bytesRead === 1 && boundaryByte[0] === 0x0a;
			}
			type LineRangeEvaluation =
				| { kind: "matched"; observation: AntigravityTranscriptPlanModeObservation }
				| { kind: "continue" }
				| { kind: "abort_indeterminate" };
			const evaluateLineRange = async (
				lineStart: number,
				lineEnd: number,
				inMemoryChunk?: Buffer,
				chunkStartOffset?: number,
			): Promise<LineRangeEvaluation> => {
				const byteLength = lineEnd - lineStart;
				if (byteLength <= 0) return { kind: "continue" };
				if (byteLength > maximumSingleLineBytes) {
					return await inspectOversizedAntigravityTranscriptLine(transcriptPath, lineStart, lineEnd);
				}
				let line: string;
				if (
					inMemoryChunk &&
					chunkStartOffset !== undefined &&
					lineStart >= chunkStartOffset &&
					lineEnd <= chunkStartOffset + inMemoryChunk.length
				) {
					line = inMemoryChunk.toString("utf8", lineStart - chunkStartOffset, lineEnd - chunkStartOffset);
				} else {
					const lineBuffer = Buffer.allocUnsafe(byteLength);
					let totalRead = 0;
					while (totalRead < byteLength) {
						const { bytesRead } = await fileHandle.read(
							lineBuffer,
							totalRead,
							byteLength - totalRead,
							lineStart + totalRead,
						);
						if (bytesRead <= 0) return { kind: "abort_indeterminate" };
						totalRead += bytesRead;
					}
					line = lineBuffer.toString("utf8");
				}
				const observation = extractAntigravityPlanModeObservationFromTranscriptLine(line);
				return observation ? { kind: "matched", observation } : { kind: "continue" };
			};

			let blockEnd = fileSize;
			let lineEnd = fileSize;
			while (blockEnd > firstByteOffset) {
				const blockStart = Math.max(firstByteOffset, blockEnd - reverseChunkBytes);
				const expectedByteCount = blockEnd - blockStart;
				const chunkBuffer = Buffer.allocUnsafe(expectedByteCount);
				let totalRead = 0;
				while (totalRead < expectedByteCount) {
					const { bytesRead } = await fileHandle.read(
						chunkBuffer,
						totalRead,
						expectedByteCount - totalRead,
						blockStart + totalRead,
					);
					if (bytesRead <= 0) break;
					totalRead += bytesRead;
				}
				if (totalRead !== expectedByteCount) return null;
				let scanEnd = expectedByteCount;
				while (scanEnd > 0) {
					const separator = chunkBuffer.lastIndexOf(0x0a, scanEnd - 1);
					if (separator < 0) break;
					const lineStart = blockStart + separator + 1;
					if (lineStart < lineEnd) {
						const evaluation = await evaluateLineRange(lineStart, lineEnd, chunkBuffer, blockStart);
						if (evaluation.kind === "matched") return evaluation.observation;
						if (evaluation.kind === "abort_indeterminate") return null;
					}
					lineEnd = lineStart - 1;
					scanEnd = separator;
				}
				blockEnd = blockStart;
			}
			if (startsAtLineBoundary && lineEnd > firstByteOffset) {
				const evaluation = await evaluateLineRange(firstByteOffset, lineEnd);
				return evaluation.kind === "matched" ? evaluation.observation : null;
			}
			return null;
		} finally {
			await fileHandle.close();
		}
	} catch {
		return null;
	}
}
