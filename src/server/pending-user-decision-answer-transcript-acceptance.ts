import { open, stat } from "node:fs/promises";
import {
	alignEpochMsFloorToAntigravitySecondPrecision,
	isValidAntigravityTranscriptRecordShape,
	resolveVerifiedAntigravityNativeTranscriptPath,
} from "../agent-session-history/antigravity-native-transcript";
import { parseTranscriptJsonRecord } from "../agent-session-history/bounded-agent-transcript-reader";
import { extractSubmittedUserPromptFromTranscriptRecord } from "../agent-session-history/submitted-user-prompt-transcript-record-parser";
import type { AgentRaisedPendingUserDecisionAnswerDeliveryAttempt } from "../state/agent-raised-pending-user-decision-store";
import type { PendingUserDecisionAnswerDeliveryEvidence } from "./agent-raised-pending-user-decision-answer-delivery-reconciliation";

// 复用原生用户记录解析器，从本次提交前的文件位置开始；不把重绘或同文旧调用当作接受。
export async function reconcileClaudePendingUserDecisionAnswerTranscriptAcceptance(
	attempt: AgentRaisedPendingUserDecisionAnswerDeliveryAttempt,
	text: string,
	now: number,
): Promise<PendingUserDecisionAnswerDeliveryEvidence> {
	if (
		!attempt.transcriptPath ||
		!attempt.targetNativeSessionId ||
		attempt.preSubmissionTranscriptByteOffset === undefined ||
		!attempt.preSubmissionTranscriptFileIdentity
	)
		return { state: "delivery_unconfirmed", reason: "submission_position_unavailable" };
	const metadata = await stat(attempt.transcriptPath);
	const fileIdentity = `${metadata.dev}:${metadata.ino}`;
	if (
		fileIdentity !== attempt.preSubmissionTranscriptFileIdentity ||
		metadata.size < attempt.preSubmissionTranscriptByteOffset
	)
		return { state: "delivery_unconfirmed", reason: "native_transcript_replaced" };
	const progress = attempt.acceptanceVerification;
	// 浅拷贝游标，避免原地修改 attempt.acceptanceVerification.transcriptCursor 导致外层误判扫描无进展。
	const cursor = progress?.transcriptCursor
		? { ...progress.transcriptCursor }
		: {
				fileIdentity,
				nextByteOffset: attempt.preSubmissionTranscriptByteOffset,
				lastObservedFileSize: metadata.size,
				verifiedSessionMetadata: false,
				skippingOversizedRecord: false,
			};
	if (cursor.fileIdentity !== fileIdentity || metadata.size < cursor.lastObservedFileSize)
		return { state: "delivery_unconfirmed", reason: "native_transcript_replaced" };
	const matches = [...(progress?.matchingNativeMessages ?? [])];
	const buffer = Buffer.alloc(Math.min(256 * 1024, metadata.size - cursor.nextByteOffset));
	const file = await open(attempt.transcriptPath, "r");
	let bytesRead: number;
	try {
		({ bytesRead } = await file.read(buffer, 0, buffer.length, cursor.nextByteOffset));
	} finally {
		await file.close();
	}
	let start = 0;
	let pausedAtFutureRecord = false;
	for (let end = buffer.indexOf(10); end >= 0 && end < bytesRead; end = buffer.indexOf(10, start)) {
		const lineStart = start;
		const record = cursor.skippingOversizedRecord
			? null
			: parseTranscriptJsonRecord(buffer.subarray(lineStart, end).toString("utf8"));
		cursor.skippingOversizedRecord = false;
		if (
			!record ||
			record.sessionId !== attempt.targetNativeSessionId ||
			record.cwd !== attempt.workingDirectoryPath
		) {
			start = end + 1;
			continue;
		}
		const message = extractSubmittedUserPromptFromTranscriptRecord("claude", record);
		// 记录时间戳超过本次核验上界 now 时（例如多步异步 I/O 期间刚刷盘的新消息），停止游标推进留在行首，
		// 待下一轮核验以更新后的 now 重读，避免越过该行永久漏认送达。
		if (message && message.submittedAtEpochMs !== null && message.submittedAtEpochMs > now) {
			pausedAtFutureRecord = true;
			break;
		}
		start = end + 1;
		if (
			!message ||
			!message.messageId ||
			message.submittedAtEpochMs === null ||
			message.submittedAtEpochMs < attempt.startedAt ||
			message.text.replace(/\r\n/g, "\n").trim() !== text.replace(/\r\n/g, "\n").trim()
		)
			continue;
		if (matches.length < 2 && !matches.some((match) => match.nativeItemId === message.messageId))
			matches.push({
				eventId: `claude:${attempt.targetNativeSessionId}:${message.messageId}`,
				nativeTurnId: message.messageId,
				nativeItemId: message.messageId,
				acceptedAtMs: message.submittedAtEpochMs,
			});
	}
	if (!pausedAtFutureRecord && start === 0 && bytesRead === buffer.length && buffer.length === 256 * 1024) {
		cursor.skippingOversizedRecord = true;
		start = bytesRead;
	}
	cursor.nextByteOffset += start;
	cursor.lastObservedFileSize = metadata.size;
	const scanning = !pausedAtFutureRecord && cursor.nextByteOffset < metadata.size;
	return {
		state: !scanning && matches.length === 1 ? "delivered" : "delivery_unconfirmed",
		reason: scanning
			? "scanning_native_transcript"
			: matches.length > 1
				? "ambiguous_native_messages"
				: matches.length === 1
					? "native_acceptance_verified"
					: "no_matching_native_message",
		acceptanceVerification: {
			checkedAtMs: now,
			nextCheckAtMs: null,
			consecutiveUnchangedCheckCount: 0,
			reason: scanning
				? "scanning_native_transcript"
				: matches.length === 1
					? "native_acceptance_verified"
					: matches.length > 1
						? "ambiguous_native_messages"
						: "no_matching_native_message",
			transcriptCursor: cursor,
			matchingNativeMessages: matches,
		},
	};
}

// Antigravity 原生转录（transcript_full.jsonl）的答案送达补证：
// - 严格校验规范路径与提交前文件 dev:ino / byteOffset；
// - agy created_at 仅精确到整秒，下界需经 alignEpochMsFloorToAntigravitySecondPrecision 对齐；
// - USER_INPUT 记录以 step_index 作为唯一身份。
export async function reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
	attempt: AgentRaisedPendingUserDecisionAnswerDeliveryAttempt,
	text: string,
	now: number,
): Promise<PendingUserDecisionAnswerDeliveryEvidence> {
	if (
		!attempt.targetNativeSessionId ||
		attempt.preSubmissionTranscriptByteOffset === undefined ||
		!attempt.preSubmissionTranscriptFileIdentity
	)
		return { state: "delivery_unconfirmed", reason: "submission_position_unavailable" };
	const resolvedTranscriptPath = await resolveVerifiedAntigravityNativeTranscriptPath({
		conversationId: attempt.targetNativeSessionId,
		recordedTranscriptPath: attempt.transcriptPath,
	});
	if (!resolvedTranscriptPath) return { state: "delivery_unconfirmed", reason: "submission_position_unavailable" };
	const metadata = await stat(resolvedTranscriptPath);
	const fileIdentity = `${metadata.dev}:${metadata.ino}`;
	if (
		fileIdentity !== attempt.preSubmissionTranscriptFileIdentity ||
		metadata.size < attempt.preSubmissionTranscriptByteOffset
	)
		return { state: "delivery_unconfirmed", reason: "native_transcript_replaced" };
	const progress = attempt.acceptanceVerification;
	// 浅拷贝游标，避免原地修改 attempt.acceptanceVerification.transcriptCursor 导致外层误判扫描无进展。
	const cursor = progress?.transcriptCursor
		? { ...progress.transcriptCursor }
		: {
				fileIdentity,
				nextByteOffset: attempt.preSubmissionTranscriptByteOffset,
				lastObservedFileSize: metadata.size,
				verifiedSessionMetadata: false,
				skippingOversizedRecord: false,
			};
	if (cursor.fileIdentity !== fileIdentity || metadata.size < cursor.lastObservedFileSize)
		return { state: "delivery_unconfirmed", reason: "native_transcript_replaced" };
	const matches = [...(progress?.matchingNativeMessages ?? [])];
	const buffer = Buffer.alloc(Math.min(256 * 1024, metadata.size - cursor.nextByteOffset));
	const file = await open(resolvedTranscriptPath, "r");
	let bytesRead: number;
	try {
		({ bytesRead } = await file.read(buffer, 0, buffer.length, cursor.nextByteOffset));
	} finally {
		await file.close();
	}
	const startedAtFloorMs = alignEpochMsFloorToAntigravitySecondPrecision(attempt.startedAt);
	const expectedNormalizedText = text.replace(/\r\n/g, "\n").trim();
	let start = 0;
	let pausedAtFutureRecord = false;
	for (let end = buffer.indexOf(10); end >= 0 && end < bytesRead; end = buffer.indexOf(10, start)) {
		const lineStart = start;
		const record = cursor.skippingOversizedRecord
			? null
			: parseTranscriptJsonRecord(buffer.subarray(lineStart, end).toString("utf8"));
		cursor.skippingOversizedRecord = false;
		if (!record || !isValidAntigravityTranscriptRecordShape(record) || record.isSidechain === true) {
			start = end + 1;
			continue;
		}
		const stepIndex = record.step_index as number;
		const message = extractSubmittedUserPromptFromTranscriptRecord("antigravity", record);
		// 记录时间戳超过本次核验上界 now 时（例如多步异步 I/O 期间刚落盘的新消息），停止游标推进留在行首，
		// 待下一轮核验以更新后的 now 重读，避免越过该行永久漏认送达。
		if (message && message.submittedAtEpochMs !== null && message.submittedAtEpochMs > now) {
			pausedAtFutureRecord = true;
			break;
		}
		start = end + 1;
		if (
			!message ||
			message.submittedAtEpochMs === null ||
			message.submittedAtEpochMs < startedAtFloorMs ||
			message.text.replace(/\r\n/g, "\n").trim() !== expectedNormalizedText
		)
			continue;
		const nativeItemId = `step:${stepIndex}`;
		if (matches.length < 2 && !matches.some((match) => match.nativeItemId === nativeItemId))
			matches.push({
				eventId: `antigravity:${attempt.targetNativeSessionId}:${nativeItemId}`,
				nativeTurnId: nativeItemId,
				nativeItemId,
				acceptedAtMs: message.submittedAtEpochMs,
			});
	}
	if (!pausedAtFutureRecord && start === 0 && bytesRead === buffer.length && buffer.length === 256 * 1024) {
		cursor.skippingOversizedRecord = true;
		start = bytesRead;
	}
	cursor.nextByteOffset += start;
	cursor.lastObservedFileSize = metadata.size;
	const scanning = !pausedAtFutureRecord && cursor.nextByteOffset < metadata.size;
	return {
		state: !scanning && matches.length === 1 ? "delivered" : "delivery_unconfirmed",
		reason: scanning
			? "scanning_native_transcript"
			: matches.length > 1
				? "ambiguous_native_messages"
				: matches.length === 1
					? "native_acceptance_verified"
					: "no_matching_native_message",
		acceptanceVerification: {
			checkedAtMs: now,
			nextCheckAtMs: null,
			consecutiveUnchangedCheckCount: 0,
			reason: scanning
				? "scanning_native_transcript"
				: matches.length === 1
					? "native_acceptance_verified"
					: matches.length > 1
						? "ambiguous_native_messages"
						: "no_matching_native_message",
			transcriptCursor: cursor,
			matchingNativeMessages: matches,
		},
	};
}
