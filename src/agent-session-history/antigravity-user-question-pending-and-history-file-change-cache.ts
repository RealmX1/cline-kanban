// Antigravity ask_question 转录恢复的按文件指纹缓存（单飞去重 + stat 失效）。
// 只供 pending/history 查询复用；实际答案投递的写前新鲜校验仍须直接调用
// recoverAntigravityUserQuestionsFromKnownConversation。
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
	getAntigravityUserHomeDirectoryPath,
	resolveVerifiedAntigravityNativeTranscriptPath,
} from "./antigravity-native-transcript";
import {
	type AntigravityUserQuestionTranscriptRecoveryInput,
	type RecoveredAntigravityUserQuestions,
	recoverAntigravityUserQuestionsFromKnownConversation,
} from "./antigravity-user-question-transcript-recovery";

interface CachedAntigravityUserQuestionRecovery {
	resolvedTranscriptPath: string;
	fileSignature: string;
	recovered: RecoveredAntigravityUserQuestions;
	retainedResultBytes: number;
}

async function readAntigravityTranscriptFileSignature(filePath: string): Promise<string | null> {
	try {
		const identity = await stat(filePath, { bigint: true });
		if (!identity.isFile()) return null;
		return `${identity.dev}:${identity.ino}:${identity.mode}:${identity.size}:${identity.mtimeNs}:${identity.ctimeNs}`;
	} catch {
		return null;
	}
}

export function createAntigravityUserQuestionPendingAndHistoryFileChangeCache(
	options: { maximumCachedConversations?: number; maximumCachedResultBytes?: number } = {},
) {
	const maximumCachedConversations = Math.max(1, options.maximumCachedConversations ?? 32);
	const maximumCachedResultBytes = Math.max(0, options.maximumCachedResultBytes ?? 8 * 1024 * 1024);
	const cachedRecoveries = new Map<string, CachedAntigravityUserQuestionRecovery>();
	const inFlightRecoveries = new Map<string, Promise<RecoveredAntigravityUserQuestions>>();
	let retainedResultBytes = 0;

	const removeCachedRecovery = (key: string) => {
		const cached = cachedRecoveries.get(key);
		if (cached) retainedResultBytes -= cached.retainedResultBytes;
		cachedRecoveries.delete(key);
	};

	return (input: AntigravityUserQuestionTranscriptRecoveryInput): Promise<RecoveredAntigravityUserQuestions> => {
		const homeDirectoryPath = resolve(getAntigravityUserHomeDirectoryPath(input.homeDirectoryPath));
		const cacheKey = JSON.stringify([
			homeDirectoryPath,
			input.sessionId,
			input.transcriptPath ? resolve(input.transcriptPath) : null,
			input.maximumTranscriptBytesToRead ?? 32 * 1024 * 1024,
		]);
		const inFlight = inFlightRecoveries.get(cacheKey);
		if (inFlight) return inFlight;
		if (inFlightRecoveries.size >= maximumCachedConversations) {
			return recoverAntigravityUserQuestionsFromKnownConversation(input);
		}
		const pendingRecovery = (async (): Promise<RecoveredAntigravityUserQuestions> => {
			const resolvedTranscriptPath = await resolveVerifiedAntigravityNativeTranscriptPath({
				conversationId: input.sessionId,
				recordedTranscriptPath: input.transcriptPath,
				homeDirectoryPath,
			});
			if (!resolvedTranscriptPath) {
				removeCachedRecovery(cacheKey);
				return { exchanges: [], coverage: "unavailable" };
			}
			const cached = cachedRecoveries.get(cacheKey);
			if (
				cached &&
				cached.resolvedTranscriptPath === resolvedTranscriptPath &&
				(await readAntigravityTranscriptFileSignature(resolvedTranscriptPath)) === cached.fileSignature
			) {
				cachedRecoveries.delete(cacheKey);
				cachedRecoveries.set(cacheKey, cached);
				return cached.recovered;
			}
			removeCachedRecovery(cacheKey);

			for (let attempt = 0; attempt < 2; attempt += 1) {
				const beforeSignature = await readAntigravityTranscriptFileSignature(resolvedTranscriptPath);
				if (!beforeSignature) return { exchanges: [], coverage: "unavailable" };
				const recovered = await recoverAntigravityUserQuestionsFromKnownConversation({
					...input,
					homeDirectoryPath,
					transcriptPath: resolvedTranscriptPath,
				});
				const afterSignature = await readAntigravityTranscriptFileSignature(resolvedTranscriptPath);
				if (afterSignature !== beforeSignature) continue;
				const resultBytes = Buffer.byteLength(JSON.stringify(recovered));
				if (recovered.coverage === "complete" && resultBytes <= maximumCachedResultBytes) {
					while (
						cachedRecoveries.size >= maximumCachedConversations ||
						retainedResultBytes + resultBytes > maximumCachedResultBytes
					) {
						const oldestKey = cachedRecoveries.keys().next().value;
						if (oldestKey === undefined) break;
						removeCachedRecovery(oldestKey);
					}
					cachedRecoveries.set(cacheKey, {
						resolvedTranscriptPath,
						fileSignature: beforeSignature,
						recovered,
						retainedResultBytes: resultBytes,
					});
					retainedResultBytes += resultBytes;
				}
				return recovered;
			}
			// 连续两次读取期间文件仍在写入，不缓存也不把半态当完整覆盖。
			return { exchanges: [], coverage: "incomplete" };
		})().finally(() => inFlightRecoveries.delete(cacheKey));
		inFlightRecoveries.set(cacheKey, pendingRecovery);
		return pendingRecovery;
	};
}

export const recoverAntigravityUserQuestionsForPendingAndHistoryWithFileChangeCache =
	createAntigravityUserQuestionPendingAndHistoryFileChangeCache();
