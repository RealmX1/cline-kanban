import { open, stat } from "node:fs/promises";
import {
	alignEpochMsFloorToAntigravitySecondPrecision,
	resolveVerifiedAntigravityNativeTranscriptPath,
} from "../agent-session-history/antigravity-native-transcript";
import {
	parseTranscriptJsonRecord,
	splitCompleteJsonLines,
} from "../agent-session-history/bounded-agent-transcript-reader";
import { resolveClaudeTranscriptFileForAgentNativeConversationSession } from "../agent-session-history/claude-transcript-file-location-for-resume";
import {
	reconcileCodexPromptSubmissionAcceptance,
	submittedPromptSha256,
} from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import {
	parseAcceptedKimiMainUserMessage,
	resolveExactKimiMainWirePath,
} from "../agent-session-history/kimi-native-conversation-activity-reader";
import { parseNativeAgentConversationTranscriptActivity } from "../agent-session-history/native-agent-conversation-transcript-activity";
import { transcriptMetadataMatchesNativeConversationIdentity } from "../agent-session-history/persisted-agent-transcript-last-conversation-progress-probe";
import type {
	RuntimeAgentConversationPromptSubmissionAcceptance,
	RuntimeAgentId,
	RuntimeAgentNativeConversationSessionIdentity,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";

const DEFAULT_MAX_INITIAL_LAUNCH_RECEIPT_READ_BYTES = 256_000;
const WORKSPACE_GUIDANCE_TASK_SECTION_SEPARATOR = "\n\n# Task\n";
const PLAN_COMMAND_PREFIX = "/plan ";

export interface BacklogInitialLaunchReceiptReconcilerInput {
	prepared: RuntimeTaskSessionSummary;
	nativeIdentity: RuntimeAgentNativeConversationSessionIdentity;
	launchTimestamp: number;
	generation: string;
	promptSha256: string;
	handedInitialPromptSha256?: string | null;
	launchReceiptCandidates: ReadonlyArray<RuntimeAgentConversationPromptSubmissionAcceptance>;
	requiredNativeEventId?: string;
	exclusiveAcceptedBeforeMs?: number;
	maximumReadBytes?: number;
	observedAtMs?: number;
}

export interface BacklogInitialLaunchReceiptReconcilerResult {
	accepted?: {
		eventId: string;
		acceptedAtMs: number;
		submittedPromptSha256: string;
	};
	updatedAcceptanceCandidate?: RuntimeAgentConversationPromptSubmissionAcceptance;
	verifiedNativeIdentity?: boolean;
}

export type BacklogInitialLaunchReceiptHarnessReconciler = (
	input: BacklogInitialLaunchReceiptReconcilerInput,
) => Promise<BacklogInitialLaunchReceiptReconcilerResult | null>;

type TranscriptCursor = NonNullable<
	NonNullable<RuntimeAgentConversationPromptSubmissionAcceptance["verification"]>["transcriptCursor"]
>;

function extractInitialLaunchPromptMatchVariants(candidateText: string): string[] {
	const normalized = candidateText.replace(/\r\n/gu, "\n").trim();
	if (!normalized) return [];
	const variants = new Set<string>([normalized]);
	const withoutPlanPrefix = normalized.startsWith(PLAN_COMMAND_PREFIX)
		? normalized.slice(PLAN_COMMAND_PREFIX.length).trim()
		: null;
	if (withoutPlanPrefix) variants.add(withoutPlanPrefix);
	for (const base of [normalized, ...(withoutPlanPrefix ? [withoutPlanPrefix] : [])]) {
		if (!base.startsWith("# Kanban ")) continue;
		const taskHeaderIndex = base.indexOf(WORKSPACE_GUIDANCE_TASK_SECTION_SEPARATOR);
		if (taskHeaderIndex < 0) continue;
		const strippedTaskPrompt = base.slice(taskHeaderIndex + WORKSPACE_GUIDANCE_TASK_SECTION_SEPARATOR.length).trim();
		if (strippedTaskPrompt) variants.add(strippedTaskPrompt);
	}
	return [...variants];
}

export function doesSubmittedPromptTextMatchInitialLaunchPrompt(
	candidateText: string,
	rawPromptSha256: string,
	handedInitialPromptSha256?: string | null,
): boolean {
	for (const variant of extractInitialLaunchPromptMatchVariants(candidateText)) {
		const variantSha256 = submittedPromptSha256(variant, "preserve_internal_whitespace");
		if (variantSha256 === rawPromptSha256) return true;
		if (handedInitialPromptSha256 && variantSha256 === handedInitialPromptSha256) return true;
	}
	return false;
}

// 有界分页读取：每轮沿持久化游标向前推进一页（同时在首页兼读尾部以加速 seeded 会话收敛），
// 避免超长历史继续增长时把首发记录夹在头尾盲区里。
async function readBoundedPaginatedTranscriptLines(
	filePath: string,
	maximumBytesPerSlice: number,
	previousCursor: TranscriptCursor | undefined,
): Promise<{ lines: string[]; nextCursor: TranscriptCursor; madeProgress: boolean } | null> {
	const metadata = await stat(filePath);
	if (!metadata.isFile() || metadata.size <= 0) return null;
	const fileIdentity = `${metadata.dev}:${metadata.ino}`;
	const cursorMatchesFile =
		previousCursor !== undefined &&
		previousCursor.fileIdentity === fileIdentity &&
		metadata.size >= previousCursor.lastObservedFileSize;
	const startOffset = cursorMatchesFile ? previousCursor.nextByteOffset : 0;
	let skippingOversizedRecord = cursorMatchesFile ? previousCursor.skippingOversizedRecord : false;
	const remainingBytes = Math.max(0, metadata.size - startOffset);
	const handle = await open(filePath, "r");
	try {
		const lines: string[] = [];
		let nextByteOffset = startOffset;
		if (remainingBytes > 0) {
			const bytesToRead = Math.min(maximumBytesPerSlice, remainingBytes);
			const buffer = Buffer.allocUnsafe(bytesToRead);
			const { bytesRead } = await handle.read(buffer, 0, bytesToRead, startOffset);
			const slice = buffer.subarray(0, bytesRead);
			let lineStart = 0;
			let foundNewline = false;
			for (
				let lineEnd = slice.indexOf(0x0a);
				lineEnd >= 0 && lineEnd < bytesRead;
				lineEnd = slice.indexOf(0x0a, lineStart)
			) {
				foundNewline = true;
				if (!skippingOversizedRecord) {
					const text = slice.subarray(lineStart, lineEnd).toString("utf8").replace(/\r$/u, "");
					if (text) lines.push(text);
				}
				skippingOversizedRecord = false;
				lineStart = lineEnd + 1;
			}
			if (foundNewline) {
				nextByteOffset = startOffset + lineStart;
				// 文件末尾无尾随换行且本次已读到 EOF 时消费最后一行。
				if (startOffset + bytesRead >= metadata.size && lineStart < bytesRead) {
					const trailing = slice.subarray(lineStart, bytesRead).toString("utf8").replace(/\r$/u, "");
					if (trailing) lines.push(trailing);
					nextByteOffset = metadata.size;
				}
			} else if (startOffset + bytesRead >= metadata.size) {
				if (!skippingOversizedRecord) {
					const whole = slice.toString("utf8").replace(/\r$/u, "");
					if (whole) lines.push(whole);
				}
				skippingOversizedRecord = false;
				nextByteOffset = metadata.size;
			} else {
				// 单行超过单页预算：跳过该超长行直到遇到换行符，防止游标停滞。
				skippingOversizedRecord = true;
				nextByteOffset = startOffset + bytesRead;
			}
		}
		// 首页且文件大于单页时顺带扫描尾部窗口，使从长历史 seeded 启动的会话首轮就能命中。
		if (startOffset === 0 && metadata.size > maximumBytesPerSlice) {
			const tailStartOffset = Math.max(nextByteOffset, metadata.size - maximumBytesPerSlice);
			const tailBytesToRead = metadata.size - tailStartOffset;
			if (tailBytesToRead > 0) {
				const tailBuffer = Buffer.allocUnsafe(tailBytesToRead);
				const { bytesRead: tailBytesRead } = await handle.read(tailBuffer, 0, tailBytesToRead, tailStartOffset);
				if (tailBytesRead > 0) {
					const tailSlice = tailBuffer.subarray(0, tailBytesRead);
					const tailLines =
						tailStartOffset === 0
							? tailSlice.toString("utf8").split(/\r?\n/u).filter(Boolean)
							: splitCompleteJsonLines(tailSlice, "file_end");
					lines.push(...tailLines);
				}
			}
		}
		return {
			lines,
			madeProgress: nextByteOffset > startOffset,
			nextCursor: {
				fileIdentity,
				nextByteOffset,
				lastObservedFileSize: metadata.size,
				verifiedSessionMetadata: true,
				skippingOversizedRecord,
			},
		};
	} finally {
		await handle.close();
	}
}

async function reconcileCodexInitialLaunchReceipt(
	input: BacklogInitialLaunchReceiptReconcilerInput,
): Promise<BacklogInitialLaunchReceiptReconcilerResult | null> {
	const candidate = input.launchReceiptCandidates.find(
		(entry) =>
			entry.status !== "accepted" &&
			(!entry.nativeSessionId || entry.nativeSessionId === input.nativeIdentity.nativeSessionId),
	) ?? {
		status: "pending" as const,
		attemptedAtMs: input.launchTimestamp,
		runtimeSessionIncarnationId: input.generation,
		nativeSessionId: input.nativeIdentity.nativeSessionId,
		submittedPromptSha256: input.promptSha256,
	};
	const additionalSubmittedPromptSha256s = [
		input.promptSha256,
		...(input.handedInitialPromptSha256 ? [input.handedInitialPromptSha256] : []),
	].filter((hash) => hash !== candidate.submittedPromptSha256);
	const observation = await reconcileCodexPromptSubmissionAcceptance({
		summary: {
			...input.prepared,
			agentNativeConversationSessionIdentity: input.nativeIdentity,
			agentConversationPromptSubmissionAcceptance: candidate,
		},
		observedAtMs: input.observedAtMs ?? Date.now(),
		maximumReadBytes: input.maximumReadBytes ?? DEFAULT_MAX_INITIAL_LAUNCH_RECEIPT_READ_BYTES,
		requiredNativeEventId: input.requiredNativeEventId,
		exclusiveAcceptedBeforeMs: input.exclusiveAcceptedBeforeMs,
		...(additionalSubmittedPromptSha256s.length > 0 ? { additionalSubmittedPromptSha256s } : {}),
	});
	if (!observation) return null;
	if (observation.accepted) {
		return {
			accepted: {
				eventId: observation.accepted.eventId,
				acceptedAtMs: observation.accepted.acceptedAtMs,
				submittedPromptSha256: candidate.submittedPromptSha256 ?? input.promptSha256,
			},
			updatedAcceptanceCandidate: {
				...candidate,
				verification: observation.verification,
				status: "accepted",
				confirmedAtMs: observation.accepted.acceptedAtMs,
				eventId: observation.accepted.eventId,
			},
			verifiedNativeIdentity: Boolean(observation.verification.transcriptCursor?.verifiedSessionMetadata),
		};
	}
	return {
		updatedAcceptanceCandidate: {
			...candidate,
			verification: observation.verification,
		},
		verifiedNativeIdentity: Boolean(observation.verification.transcriptCursor?.verifiedSessionMetadata),
	};
}

async function reconcileStandardTranscriptInitialLaunchReceipt(
	input: BacklogInitialLaunchReceiptReconcilerInput,
	options: {
		resolveTranscriptPath: () => Promise<string | null>;
		effectiveLaunchTimestamp: number;
		effectiveExclusiveAcceptedBeforeMs?: number;
		parseAcceptedPrompt: (
			record: Record<string, unknown>,
			serializedLine: string,
		) => { eventId: string; observedAtMs: number; submittedPromptText: string } | null;
		validateRecordIdentity?: boolean;
	},
): Promise<BacklogInitialLaunchReceiptReconcilerResult | null> {
	const transcriptPath = await options.resolveTranscriptPath();
	const effectiveExclusiveBeforeMs = options.effectiveExclusiveAcceptedBeforeMs ?? input.exclusiveAcceptedBeforeMs;
	const previousVerification = input.prepared.agentConversationPromptSubmissionAcceptance?.verification;
	const buildUnmatchedVerificationResult = (
		nextCursor?: TranscriptCursor,
		madeProgress = false,
	): BacklogInitialLaunchReceiptReconcilerResult | null => {
		if (input.exclusiveAcceptedBeforeMs === undefined && !input.requiredNativeEventId && !nextCursor) return null;
		const observedAtMs = input.observedAtMs ?? Date.now();
		const persistedExclusiveBeforeMs =
			input.exclusiveAcceptedBeforeMs !== undefined && previousVerification?.exclusiveAcceptedBeforeMs !== undefined
				? Math.min(input.exclusiveAcceptedBeforeMs, previousVerification.exclusiveAcceptedBeforeMs)
				: (input.exclusiveAcceptedBeforeMs ?? previousVerification?.exclusiveAcceptedBeforeMs);
		return {
			updatedAcceptanceCandidate: {
				...(input.prepared.agentConversationPromptSubmissionAcceptance?.status !== "accepted"
					? input.prepared.agentConversationPromptSubmissionAcceptance
					: {}),
				status: "pending",
				attemptedAtMs: options.effectiveLaunchTimestamp,
				runtimeSessionIncarnationId: input.generation,
				submittedPromptSha256: input.promptSha256,
				verification: {
					checkedAtMs: observedAtMs,
					nextCheckAtMs: madeProgress ? observedAtMs + 250 : null,
					consecutiveUnchangedCheckCount: 0,
					reason: madeProgress ? "scanning_native_transcript" : "native_evidence_unavailable",
					...(input.requiredNativeEventId ? { requiredNativeEventId: input.requiredNativeEventId } : {}),
					...(persistedExclusiveBeforeMs !== undefined
						? { exclusiveAcceptedBeforeMs: persistedExclusiveBeforeMs }
						: {}),
					...(nextCursor ? { transcriptCursor: nextCursor } : {}),
				},
			},
			verifiedNativeIdentity: false,
		};
	};
	if (!transcriptPath) return buildUnmatchedVerificationResult();
	const page = await readBoundedPaginatedTranscriptLines(
		transcriptPath,
		input.maximumReadBytes ?? DEFAULT_MAX_INITIAL_LAUNCH_RECEIPT_READ_BYTES,
		previousVerification?.transcriptCursor,
	);
	if (!page) return buildUnmatchedVerificationResult();
	for (const line of page.lines) {
		const record = parseTranscriptJsonRecord(line);
		if (!record) continue;
		if (
			options.validateRecordIdentity !== false &&
			!transcriptMetadataMatchesNativeConversationIdentity(input.nativeIdentity, record)
		)
			return buildUnmatchedVerificationResult();
		const activity = options.parseAcceptedPrompt(record, line);
		if (!activity) continue;
		if (activity.observedAtMs < options.effectiveLaunchTimestamp) continue;
		if (effectiveExclusiveBeforeMs !== undefined && activity.observedAtMs >= effectiveExclusiveBeforeMs) continue;
		if (input.requiredNativeEventId && activity.eventId !== input.requiredNativeEventId) continue;
		if (
			!doesSubmittedPromptTextMatchInitialLaunchPrompt(
				activity.submittedPromptText,
				input.promptSha256,
				input.handedInitialPromptSha256,
			)
		)
			continue;
		const matchedSha256 = submittedPromptSha256(activity.submittedPromptText, "preserve_internal_whitespace");
		return {
			accepted: {
				eventId: activity.eventId,
				acceptedAtMs: activity.observedAtMs,
				submittedPromptSha256: matchedSha256,
			},
			updatedAcceptanceCandidate: {
				status: "accepted",
				attemptedAtMs: options.effectiveLaunchTimestamp,
				confirmedAtMs: activity.observedAtMs,
				eventId: activity.eventId,
				nativeSessionId: input.nativeIdentity.nativeSessionId,
				runtimeSessionIncarnationId: input.generation,
				submittedPromptSha256: matchedSha256,
			},
			verifiedNativeIdentity: true,
		};
	}
	return buildUnmatchedVerificationResult(page.nextCursor, page.madeProgress);
}

async function resolveVerifiedExistingJsonlFilePath(filePath: string | null | undefined): Promise<string | null> {
	const trimmed = filePath?.trim();
	if (!trimmed || !trimmed.endsWith(".jsonl")) return null;
	try {
		const metadata = await stat(trimmed);
		return metadata.isFile() ? trimmed : null;
	} catch {
		return null;
	}
}

function parseGenericTranscriptAcceptedUserPrompt(
	identity: RuntimeAgentNativeConversationSessionIdentity,
	record: Record<string, unknown>,
	serializedLine: string,
): { eventId: string; observedAtMs: number; submittedPromptText: string } | null {
	const activity = parseNativeAgentConversationTranscriptActivity({
		identity,
		record,
		serializedRecord: serializedLine,
	});
	if (activity?.activityKind !== "accepted_user_input" || !activity.submittedPromptText || !activity.eventId)
		return null;
	return {
		eventId: activity.eventId,
		observedAtMs: activity.observedAtMs,
		submittedPromptText: activity.submittedPromptText,
	};
}

export const BACKLOG_INITIAL_LAUNCH_RECEIPT_RECONCILERS: Readonly<
	Partial<Record<RuntimeAgentId, BacklogInitialLaunchReceiptHarnessReconciler>>
> = {
	codex: reconcileCodexInitialLaunchReceipt,
	antigravity: async (input) =>
		await reconcileStandardTranscriptInitialLaunchReceipt(input, {
			resolveTranscriptPath: async () =>
				await resolveVerifiedAntigravityNativeTranscriptPath({
					conversationId: input.nativeIdentity.nativeSessionId,
					recordedTranscriptPath: input.nativeIdentity.transcriptPath,
				}),
			effectiveLaunchTimestamp: alignEpochMsFloorToAntigravitySecondPrecision(input.launchTimestamp),
			// Antigravity created_at 仅精确到整秒：对后代次起点也向下对齐整秒，保守排除同秒内后代提交的模糊记录。
			effectiveExclusiveAcceptedBeforeMs:
				input.exclusiveAcceptedBeforeMs !== undefined
					? alignEpochMsFloorToAntigravitySecondPrecision(input.exclusiveAcceptedBeforeMs)
					: undefined,
			parseAcceptedPrompt: (record, line) =>
				parseGenericTranscriptAcceptedUserPrompt(input.nativeIdentity, record, line),
		}),
	claude: async (input) =>
		await reconcileStandardTranscriptInitialLaunchReceipt(input, {
			resolveTranscriptPath: async () => {
				if (input.prepared.workspacePath) {
					const canonical = await resolveClaudeTranscriptFileForAgentNativeConversationSession({
						workspacePath: input.prepared.workspacePath,
						agentNativeConversationSessionId: input.nativeIdentity.nativeSessionId,
					});
					if (canonical) return canonical.filePath;
				}
				return await resolveVerifiedExistingJsonlFilePath(input.nativeIdentity.transcriptPath);
			},
			effectiveLaunchTimestamp: input.launchTimestamp,
			parseAcceptedPrompt: (record, line) =>
				parseGenericTranscriptAcceptedUserPrompt(input.nativeIdentity, record, line),
		}),
	omp: async (input) =>
		await reconcileStandardTranscriptInitialLaunchReceipt(input, {
			resolveTranscriptPath: async () =>
				await resolveVerifiedExistingJsonlFilePath(input.nativeIdentity.transcriptPath),
			effectiveLaunchTimestamp: input.launchTimestamp,
			parseAcceptedPrompt: (record, line) =>
				parseGenericTranscriptAcceptedUserPrompt(input.nativeIdentity, record, line),
		}),
	kimi: async (input) =>
		await reconcileStandardTranscriptInitialLaunchReceipt(input, {
			resolveTranscriptPath: async () =>
				await resolveExactKimiMainWirePath({
					summary: {
						...input.prepared,
						agentNativeConversationSessionIdentity: input.nativeIdentity,
					},
				}),
			effectiveLaunchTimestamp: input.launchTimestamp,
			validateRecordIdentity: false,
			parseAcceptedPrompt: (record) => {
				const activity = parseAcceptedKimiMainUserMessage(record, input.nativeIdentity.nativeSessionId);
				if (activity?.activityKind !== "accepted_user_input" || !activity.submittedPromptText || !activity.eventId)
					return null;
				return {
					eventId: activity.eventId,
					observedAtMs: activity.observedAtMs,
					submittedPromptText: activity.submittedPromptText,
				};
			},
		}),
};

export async function reconcileBacklogInitialLaunchReceiptForHarness(
	agentId: RuntimeAgentId,
	input: BacklogInitialLaunchReceiptReconcilerInput,
): Promise<BacklogInitialLaunchReceiptReconcilerResult | null> {
	const reconciler = BACKLOG_INITIAL_LAUNCH_RECEIPT_RECONCILERS[agentId];
	if (!reconciler) return null;
	return await reconciler(input);
}
