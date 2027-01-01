import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	inferCodexHomeDirectoryPathFromTranscriptPath,
	resolveMigratedCodexConversationHome,
	resolveRecordedCodexConversationHome,
} from "../codex-conversation-storage/codex-conversation-storage-home";
import {
	extractCodexUserQuestionPayload,
	extractCodexUserQuestionResolution,
} from "../commands/codex-user-question-payload-extraction";
import { splitAgentTerminalAnswerTextIntoSelectedOptionLabelsAndFreeformAnswerText } from "../core/agent-terminal-multi-select-answer-text-parsing";
import type {
	RuntimeAgentRaisedUserDecisionHistoryEntry,
	RuntimeAgentRaisedUserQuestionPayload,
	RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload,
} from "../core/api-contract";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";
import {
	type CodexQuestionHooks,
	matchLatestCodexExecQuestion,
	mayCallCodexQuestion,
} from "./codex-exec-user-question";
import { listKnownCodexTranscriptSegmentPaths } from "./codex-native-conversation-transcript-location-for-resume";
import {
	codexTranscriptJsonlPath,
	openCodexTranscriptReadSource,
	readCodexTranscriptSessionMetadata,
} from "./codex-transcript-read-source";
import { transcriptMetadataMatchesNativeConversationIdentity } from "./persisted-agent-transcript-last-conversation-progress-probe";

export interface CodexUserQuestionTranscriptExchange {
	callId: string;
	askedAt: number;
	payload: RuntimeAgentRaisedUserQuestionPayload;
	resolution: RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload | null;
	resolvedAt: number | null;
}

function projectCodexUserQuestionTranscriptRecords(
	records: ReadonlyArray<Record<string, unknown> | null>,
	nativeSessionId?: string,
	exchanges = new Map<string, CodexUserQuestionTranscriptExchange>(),
): CodexUserQuestionTranscriptExchange[] {
	for (const record of records) {
		if (!record) continue;
		const payload = readTranscriptRecord(record.payload);
		if (!payload) continue;
		const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
		// 新进程的 session_meta 是活体边界；旧工具调用不会因为旧画面的重播继续等待键盘输入。
		if (record.type === "session_meta") {
			for (const exchange of exchanges.values()) {
				if (exchange.resolution === null)
					exchange.resolution = {
						decisionSourceId: exchange.payload.decisionSourceId,
						sourceAgentId: "codex",
						...(nativeSessionId ? { nativeConversationSessionId: nativeSessionId } : {}),
						resolutionKind: "interrupted_without_answer",
						answersForQuestions: [],
					};
			}
			continue;
		}
		// 用户答案可能已被 verified_answer 持久化，而进程在 PostToolUse 结束前退出，尚未来得及写工具结果。
		// 只接受精确 call id、完整逐问数量与问题正文边界，绝不从 TUI 或普通用户消息猜答案。
		if (
			record.type === "retained_context" &&
			payload.type === "verified_answer" &&
			typeof payload.call_id === "string"
		) {
			const exchange = exchanges.get(payload.call_id);
			const verifiedQuestions = Array.isArray(payload.questions) ? payload.questions.map(readTranscriptRecord) : [];
			if (
				exchange &&
				exchange.resolution?.resolutionKind !== "answered_in_agent_terminal" &&
				verifiedQuestions.length === exchange.payload.orderedQuestions.length &&
				verifiedQuestions.every((entry, index) => {
					const questionText = exchange.payload.orderedQuestions[index]?.questionMarkdown;
					return (
						entry &&
						typeof entry.answer === "string" &&
						entry.answer.trim().length > 0 &&
						typeof entry.question === "string" &&
						(entry.question === questionText || entry.question.startsWith(`${questionText}\n`))
					);
				})
			) {
				const answers = Object.fromEntries(
					exchange.payload.orderedQuestions.map((question, index) => [
						question.decisionQuestionId,
						{ answers: [verifiedQuestions[index]?.answer] },
					]),
				);
				exchange.resolution = extractCodexUserQuestionResolution({
					callId: exchange.callId,
					payload: exchange.payload,
					toolResponse: { answers },
				});
				exchange.resolvedAt = Number.isFinite(timestamp) ? timestamp : null;
			}
			continue;
		}
		if (record.type !== "response_item") continue;
		if (
			payload.type === "function_call" &&
			payload.name === "request_user_input" &&
			typeof payload.call_id === "string" &&
			typeof payload.arguments === "string" &&
			Number.isFinite(timestamp)
		) {
			if (exchanges.has(payload.call_id)) continue;
			try {
				const question = extractCodexUserQuestionPayload({
					callId: payload.call_id,
					toolInput: readTranscriptRecord(JSON.parse(payload.arguments) as unknown),
					nativeConversationSessionId: nativeSessionId,
				});
				if (question)
					exchanges.set(payload.call_id, {
						callId: payload.call_id,
						askedAt: timestamp,
						payload: question,
						resolution: null,
						resolvedAt: null,
					});
			} catch {
				/* 不完整或非法参数不能补录为可作答问题。 */
			}
		} else if (payload.type === "function_call_output" && typeof payload.call_id === "string") {
			const exchange = exchanges.get(payload.call_id);
			if (!exchange || exchange.resolution?.resolutionKind === "answered_in_agent_terminal") continue;
			exchange.resolution = extractCodexUserQuestionResolution({
				callId: exchange.callId,
				payload: exchange.payload,
				toolResponse: payload.output,
			});
			exchange.resolvedAt = Number.isFinite(timestamp) ? timestamp : null;
		}
	}
	return [...exchanges.values()];
}

// 嵌套问题的 verified_answer 使用 hook 的内层编号。仅对已有记录进行精确回填。
export function resolveVerifiedExecAnswer(
	records: Record<string, unknown>[],
	initial: CodexUserQuestionTranscriptExchange,
) {
	return projectCodexUserQuestionTranscriptRecords(
		records,
		initial.payload.nativeConversationSessionId,
		new Map([[initial.callId, initial]]),
	)[0];
}
export function projectCodexUserQuestionTranscriptLines(
	lines: readonly string[],
	nativeSessionId?: string,
): CodexUserQuestionTranscriptExchange[] {
	return projectCodexUserQuestionTranscriptRecords(
		lines.map((line) => parseTranscriptJsonRecord(line)),
		nativeSessionId,
	);
}

export function buildCodexUserQuestionTranscriptHistoryEntries(
	taskId: string,
	exchanges: readonly CodexUserQuestionTranscriptExchange[],
): RuntimeAgentRaisedUserDecisionHistoryEntry[] {
	return exchanges.flatMap((exchange, index) => {
		const answered = exchange.resolution?.resolutionKind === "answered_in_agent_terminal";
		const successor = exchanges[index + 1];
		const resolution = answered
			? "answered_in_agent_terminal"
			: successor
				? "superseded_by_later_question_without_answer"
				: exchange.resolution?.resolutionKind;
		if (!resolution) return [];
		return [
			{
				historyEntryId: `transcript:${exchange.payload.decisionSourceId}`,
				taskId,
				recordSource: "agent_conversation_transcript" as const,
				decisionKind: "ordinary_user_question" as const,
				askedAt: exchange.askedAt,
				resolvedAt: answered ? exchange.resolvedAt : (successor?.askedAt ?? null),
				resolution,
				orderedQuestions: exchange.payload.orderedQuestions,
				questionAnswers: exchange.payload.orderedQuestions.map((question, questionIndex) => {
					const text = exchange.resolution?.answersForQuestions[questionIndex]?.answerText;
					const parsed = text
						? splitAgentTerminalAnswerTextIntoSelectedOptionLabelsAndFreeformAnswerText(
								text,
								question.options.map((option) => option.label),
							)
						: { selectedOptionLabels: [], freeformAnswerText: null };
					return { decisionQuestionId: question.decisionQuestionId, ...parsed, notesText: null };
				}),
				answerDeliveryState: null,
			},
		];
	});
}

interface CodexTranscriptSegment {
	filePath: string;
	rolloutThreadId: string | null;
	byteLength: number;
	startedAt: number;
	metadata: Record<string, unknown>;
}

export interface RecoveredCodexUserQuestions {
	exchanges: CodexUserQuestionTranscriptExchange[];
	coverage: "complete" | "incomplete" | "unavailable";
	execQuestionUnverified?: boolean;
	verifiedExecAnswers?: Record<string, unknown>[];
}

export interface CodexUserQuestionTranscriptRecoveryInput {
	sessionId: string;
	transcriptPath?: string | null;
	homeDirectoryPath?: string;
	maximumTranscriptBytesToRead?: number;
	questionHooks?: CodexQuestionHooks;
}

export async function resolveCodexUserQuestionTranscriptRecoveryStorageBinding(
	input: CodexUserQuestionTranscriptRecoveryInput,
) {
	const recordedHomeDirectoryPath = resolve(input.homeDirectoryPath ?? resolveRecordedCodexConversationHome(input));
	const homeDirectoryPath = await resolveMigratedCodexConversationHome(recordedHomeDirectoryPath, input.sessionId);
	const transcriptHomeDirectoryPath = inferCodexHomeDirectoryPathFromTranscriptPath(input.transcriptPath);
	// 正式绑定改变后，旧目录的分片提示不再代表当前分片，也不能重新读入已经归档的旧副本。
	const transcriptPath =
		resolve(homeDirectoryPath) !== recordedHomeDirectoryPath ||
		(transcriptHomeDirectoryPath && resolve(transcriptHomeDirectoryPath) !== resolve(homeDirectoryPath))
			? undefined
			: input.transcriptPath;
	return { ...input, homeDirectoryPath, transcriptPath };
}

export async function readCodexQuestionTranscriptRecords(
	input: CodexUserQuestionTranscriptRecoveryInput,
	includeNested: boolean,
): Promise<{ records: Record<string, unknown>[]; coverage: RecoveredCodexUserQuestions["coverage"] }> {
	const storageBinding = await resolveCodexUserQuestionTranscriptRecoveryStorageBinding(input);
	input = storageBinding;
	let root = join(storageBinding.homeDirectoryPath, "sessions");
	if (input.transcriptPath) {
		try {
			const source = await openCodexTranscriptReadSource(input.transcriptPath, input.sessionId);
			input = { ...input, transcriptPath: source.nativePath };
			await source.close();
		} catch {
			return { records: [], coverage: "unavailable" };
		}
		const selectedStorageRoot = [root, join(storageBinding.homeDirectoryPath, "archived_sessions")].find(
			(candidateRoot) => {
				const location = relative(candidateRoot, resolve(input.transcriptPath as string));
				return !isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`);
			},
		);
		if (!selectedStorageRoot) return { records: [], coverage: "unavailable" };
		root = selectedStorageRoot;
	}
	const paths = new Map(
		(await listKnownCodexTranscriptSegmentPaths(root, input.sessionId, { includeCompressedTranscripts: true })).map(
			(path) => [codexTranscriptJsonlPath(resolve(path)), path],
		),
	);
	if (input.transcriptPath) {
		const key = codexTranscriptJsonlPath(resolve(input.transcriptPath));
		paths.set(key, resolve(input.transcriptPath));
	}
	const segments: CodexTranscriptSegment[] = [];
	for (const filePath of paths.values()) {
		let source: Awaited<ReturnType<typeof openCodexTranscriptReadSource>> | null = null;
		try {
			source = await openCodexTranscriptReadSource(filePath);
			const byteLength = (await source.stat()).size;
			const first = (await readCodexTranscriptSessionMetadata(source)).record;
			const metadata = readTranscriptRecord(first?.payload);
			if (
				first?.type !== "session_meta" ||
				!transcriptMetadataMatchesNativeConversationIdentity(
					{ sourceAgentId: "codex", nativeSessionId: input.sessionId },
					first,
				) ||
				!metadata ||
				metadata.id !== input.sessionId ||
				(metadata.session_id !== undefined && metadata.session_id !== input.sessionId)
			)
				continue;
			const startedAt = Date.parse(
				typeof metadata.timestamp === "string" ? metadata.timestamp : String(first.timestamp),
			);
			const fileName = basename(codexTranscriptJsonlPath(filePath));
			const resumedRolloutMarker = `-${input.sessionId}_`;
			const resumedRolloutMarkerIndex = fileName.lastIndexOf(resumedRolloutMarker);
			const resumedRolloutThreadId =
				resumedRolloutMarkerIndex >= 0
					? fileName.slice(resumedRolloutMarkerIndex + resumedRolloutMarker.length, -6)
					: null;
			// 原生会话 id 在恢复后保持不变；history_base 引用的是父文件名中的 rollout 身份。
			const rolloutThreadId = fileName.endsWith(`-${input.sessionId}.jsonl`)
				? input.sessionId
				: resumedRolloutThreadId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(resumedRolloutThreadId)
					? resumedRolloutThreadId
					: null;
			if (Number.isFinite(startedAt))
				segments.push({ filePath: source.nativePath, rolloutThreadId, byteLength, startedAt, metadata });
		} catch {
			/* 身份或文件不可验证时不猜测归属。 */
		} finally {
			await source?.close();
		}
	}
	segments.sort(
		(left, right) =>
			left.startedAt - right.startedAt || basename(left.filePath).localeCompare(basename(right.filePath)),
	);
	const current = input.transcriptPath
		? segments.find(
				(segment) =>
					codexTranscriptJsonlPath(resolve(segment.filePath)) ===
					codexTranscriptJsonlPath(resolve(input.transcriptPath as string)),
			)
		: segments.at(-1);
	if (!current) return { records: [], coverage: "unavailable" };
	// EXPERIMENT_NODE: 32 MiB 按需恢复预算需结合真实长会话体量和查询耗时校准；超预算必须如实返回覆盖不足。
	let remainingBytes = input.maximumTranscriptBytesToRead ?? 32 * 1024 * 1024;
	const visited = new Set<string>();
	const readSegment = async (
		segment: CodexTranscriptSegment,
		endByteOffset: number,
	): Promise<{
		relevantRecords: Record<string, unknown>[];
		knownQuestionCallIds: Set<string>;
		totalRecordCount: number;
		complete: boolean;
	}> => {
		if (
			visited.has(segment.filePath) ||
			endByteOffset > segment.byteLength ||
			endByteOffset > remainingBytes ||
			endByteOffset <= 0
		)
			return { relevantRecords: [], knownQuestionCallIds: new Set<string>(), totalRecordCount: 0, complete: false };
		visited.add(segment.filePath);
		remainingBytes -= endByteOffset;
		const transcriptFileHandle = await openCodexTranscriptReadSource(segment.filePath);
		let transcriptPrefixBuffer: Buffer;
		try {
			transcriptPrefixBuffer = Buffer.allocUnsafe(endByteOffset);
			const { bytesRead } = await transcriptFileHandle.read(transcriptPrefixBuffer, 0, endByteOffset, 0);
			// 分页字节边界必须落在整条 JSONL 记录之后，不能碰巧截出一段合法 JSON。
			if (
				bytesRead !== endByteOffset ||
				(endByteOffset < segment.byteLength && transcriptPrefixBuffer[endByteOffset - 1] !== 0x0a)
			)
				return {
					relevantRecords: [],
					knownQuestionCallIds: new Set<string>(),
					totalRecordCount: 0,
					complete: false,
				};
		} finally {
			await transcriptFileHandle.close();
		}
		let complete = true;
		let prefixRecords: Record<string, unknown>[] = [];
		let prefixRecordCount = 0;
		const knownQuestionCallIds = new Set<string>();
		if (segment.metadata.history_mode === "paginated" && segment.metadata.history_base != null) {
			const base = readTranscriptRecord(segment.metadata.history_base);
			const matchingParentSegments = segments.filter((candidate) => candidate.rolloutThreadId === base?.thread_id);
			const parentSegment = matchingParentSegments.length === 1 ? matchingParentSegments[0] : null;
			if (
				!base ||
				typeof base.thread_id !== "string" ||
				!Number.isSafeInteger(base.end_byte_offset) ||
				!Number.isSafeInteger(base.end_ordinal_exclusive) ||
				!parentSegment
			)
				complete = false;
			else {
				const recoveredParentPrefix = await readSegment(parentSegment, base.end_byte_offset as number);
				if (
					recoveredParentPrefix.complete &&
					recoveredParentPrefix.totalRecordCount === base.end_ordinal_exclusive
				) {
					prefixRecords = recoveredParentPrefix.relevantRecords;
					prefixRecordCount = recoveredParentPrefix.totalRecordCount;
					for (const callId of recoveredParentPrefix.knownQuestionCallIds) {
						knownQuestionCallIds.add(callId);
					}
				} else complete = false;
			}
		}
		const lines = transcriptPrefixBuffer.toString("utf8").split(/\r?\n/u).filter(Boolean);
		const relevantRecords: Record<string, unknown>[] = [];
		for (let index = 0; index < lines.length; index++) {
			const parsedRecord = parseTranscriptJsonRecord(lines[index] as string);
			if (parsedRecord === null) {
				complete = false;
				continue;
			}
			// 仅保留 session_meta、retained_context(verified_answer)、request_user_input 及其对应 call_id 的工具结果，
			// 避免把大量普通工具调用的 function_call / function_call_output 解析对象滞留在 V8 堆中。
			if (
				parsedRecord.type === "session_meta" ||
				parsedRecord.type === "retained_context" ||
				(includeNested && !input.questionHooks && parsedRecord.type === "turn_context")
			) {
				relevantRecords.push(parsedRecord);
				continue;
			}
			const payload = readTranscriptRecord(parsedRecord.payload);
			if (!payload) continue;
			if (
				includeNested &&
				parsedRecord.type === "response_item" &&
				payload.type === "custom_tool_call" &&
				payload.name === "exec" &&
				typeof payload.input === "string" &&
				mayCallCodexQuestion(payload.input)
			) {
				relevantRecords.push(parsedRecord);
				if (typeof payload.call_id === "string") knownQuestionCallIds.add(payload.call_id);
				continue;
			}
			if (payload.name === "request_user_input") {
				if (
					parsedRecord.type === "response_item" &&
					payload.type === "function_call" &&
					typeof payload.call_id === "string"
				) {
					knownQuestionCallIds.add(payload.call_id);
				}
				relevantRecords.push(parsedRecord);
				continue;
			}
			if (
				parsedRecord.type === "response_item" &&
				(payload.type === "function_call_output" || payload.type === "custom_tool_call_output") &&
				typeof payload.call_id === "string" &&
				knownQuestionCallIds.has(payload.call_id)
			) {
				relevantRecords.push(parsedRecord);
			}
		}
		return {
			relevantRecords: [...prefixRecords, ...relevantRecords],
			knownQuestionCallIds,
			totalRecordCount: prefixRecordCount + lines.length,
			complete,
		};
	};
	try {
		const recoveredCurrentSegment = await readSegment(current, current.byteLength);
		return {
			records: recoveredCurrentSegment.relevantRecords,
			coverage: recoveredCurrentSegment.complete ? "complete" : "incomplete",
		};
	} catch {
		return { records: [], coverage: "incomplete" };
	}
}

export async function recoverCodexUserQuestionsFromKnownConversation(
	input: CodexUserQuestionTranscriptRecoveryInput,
): Promise<RecoveredCodexUserQuestions> {
	const { records: relevantRecords, coverage } = await readCodexQuestionTranscriptRecords(
		input,
		!!input.questionHooks,
	);
	if (coverage === "unavailable") return { exchanges: [], coverage };
	try {
		let complete = coverage === "complete";
		const exchanges = projectCodexUserQuestionTranscriptRecords(relevantRecords, input.sessionId);
		if (input.questionHooks) {
			const nested = matchLatestCodexExecQuestion(relevantRecords, input.sessionId, input.questionHooks);
			if (nested === null) return { exchanges, coverage: "incomplete", execQuestionUnverified: true };
			if (nested) {
				if (nested.requiresTerminalAnswer) {
					const answer = resolveVerifiedExecAnswer(
						relevantRecords.filter((r) => r.type === "retained_context"),
						nested.exchange,
					);
					if (answer?.resolution?.resolutionKind !== "answered_in_agent_terminal")
						return { exchanges, coverage: "incomplete", execQuestionUnverified: true };
					exchanges.push(answer);
				} else exchanges.push(nested.exchange);
			}
		}
		const recoveredCallIds = new Set(exchanges.map((exchange) => exchange.callId));
		for (const record of relevantRecords) {
			const payload = readTranscriptRecord(record.payload);
			if (
				payload?.name === "request_user_input" &&
				(typeof payload.call_id !== "string" ||
					!recoveredCallIds.has(payload.call_id) ||
					payload.type !== "function_call")
			)
				complete = false;
		}
		const verifiedExecAnswers = relevantRecords.filter((record) => {
			const p = readTranscriptRecord(record.payload);
			return (
				record.type === "retained_context" &&
				p?.type === "verified_answer" &&
				typeof p.call_id === "string" &&
				p.call_id.startsWith("exec-")
			);
		});
		return {
			...(verifiedExecAnswers.length ? { verifiedExecAnswers } : {}),
			exchanges,
			coverage: complete ? "complete" : "incomplete",
		};
	} catch {
		return { exchanges: [], coverage: "incomplete" };
	}
}
