import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAntigravityNativeTranscriptPath } from "../../../src/agent-session-history/antigravity-native-transcript";
import { reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance } from "../../../src/server/pending-user-decision-answer-transcript-acceptance";
import type { AgentRaisedPendingUserDecisionAnswerDeliveryAttempt } from "../../../src/state/agent-raised-pending-user-decision-store";

const nativeSessionId = "b43775e5-a1c6-4187-82d5-743570eac61f";

function makeAttempt(input: {
	transcriptPath: string;
	fileIdentity: string;
	byteOffset: number;
	startedAt: number;
}): AgentRaisedPendingUserDecisionAnswerDeliveryAttempt {
	return {
		attemptId: "attempt-1",
		dispatchIdempotencyKey: "dispatch-1",
		answerMessageFormatVersion: 2,
		ownerRuntimeProcessInstanceId: "runtime-1",
		startedAt: input.startedAt,
		submissionPhase: "settled",
		state: "delivery_unconfirmed",
		promptSha256: "sha",
		targetNativeSessionId: nativeSessionId,
		transcriptPath: input.transcriptPath,
		preSubmissionTranscriptByteOffset: input.byteOffset,
		preSubmissionTranscriptFileIdentity: input.fileIdentity,
	};
}

describe("Antigravity 面板答案原生转录送达补证", () => {
	it("整秒截断时间戳对齐 + <USER_REQUEST> 解包后精确唯一匹配确认 delivered", async () => {
		const tempHome = await mkdtemp(join(tmpdir(), "agy-answer-acceptance-"));
		try {
			const transcriptPath = buildAntigravityNativeTranscriptPath(tempHome, nativeSessionId);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			await writeFile(
				transcriptPath,
				`${JSON.stringify({
					step_index: 0,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: "2026-12-16T10:00:00Z",
					content: "<USER_REQUEST>\n初始任务\n</USER_REQUEST>",
				})}\n`,
				"utf8",
			);
			const preMetadata = await stat(transcriptPath);
			const answerText = "关于你刚才的问题，我的回答：\n选择：继续实施";
			// startedAt 落在 10:00:12.678Z，而 agy 写出的 created_at 截断到整秒 10:00:12.000Z。
			const startedAt = Date.parse("2026-12-16T10:00:12.678Z");
			await appendFile(
				transcriptPath,
				`${JSON.stringify({
					step_index: 5,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: "2026-12-16T10:00:12Z",
					content: `<USER_REQUEST>\n${answerText}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
				})}\n`,
				"utf8",
			);

			const evidence = await reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
				makeAttempt({
					transcriptPath,
					fileIdentity: `${preMetadata.dev}:${preMetadata.ino}`,
					byteOffset: preMetadata.size,
					startedAt,
				}),
				answerText,
				Date.parse("2026-12-16T10:00:15.000Z"),
			);
			expect(evidence.state).toBe("delivered");
			expect(evidence.reason).toBe("native_acceptance_verified");
			expect(evidence.acceptanceVerification?.matchingNativeMessages).toEqual([
				{
					eventId: `antigravity:${nativeSessionId}:step:5`,
					nativeTurnId: "step:5",
					nativeItemId: "step:5",
					acceptedAtMs: Date.parse("2026-12-16T10:00:12Z"),
				},
			]);
		} finally {
			await rm(tempHome, { recursive: true, force: true });
		}
	});

	it("文件被替换或非规范路径时拒绝确认为已送达", async () => {
		const tempHome = await mkdtemp(join(tmpdir(), "agy-answer-acceptance-invalid-"));
		try {
			const transcriptPath = buildAntigravityNativeTranscriptPath(tempHome, nativeSessionId);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			await writeFile(transcriptPath, "", "utf8");
			const preMetadata = await stat(transcriptPath);

			const replaced = await reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
				makeAttempt({
					transcriptPath,
					fileIdentity: `${preMetadata.dev}:${preMetadata.ino + 999}`,
					byteOffset: 0,
					startedAt: Date.parse("2026-12-16T10:00:12.000Z"),
				}),
				"回答正文",
				Date.parse("2026-12-16T10:00:20.000Z"),
			);
			expect(replaced.state).toBe("delivery_unconfirmed");
			expect(replaced.reason).toBe("native_transcript_replaced");

			const nonCanonical = join(tempHome, "fake.jsonl");
			await writeFile(nonCanonical, "", "utf8");
			const nonCanonicalMeta = await stat(nonCanonical);
			const rejectedPath = await reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
				makeAttempt({
					transcriptPath: nonCanonical,
					fileIdentity: `${nonCanonicalMeta.dev}:${nonCanonicalMeta.ino}`,
					byteOffset: 0,
					startedAt: Date.parse("2026-12-16T10:00:12.000Z"),
				}),
				"回答正文",
				Date.parse("2026-12-16T10:00:20.000Z"),
			);
			expect(rejectedPath.state).toBe("delivery_unconfirmed");
			expect(rejectedPath.reason).toBe("submission_position_unavailable");
		} finally {
			await rm(tempHome, { recursive: true, force: true });
		}
	});

	it("多轮 256 KiB 分块扫描不原地修改 attempt.acceptanceVerification.transcriptCursor，可稳定推进至确认 delivered", async () => {
		const tempHome = await mkdtemp(join(tmpdir(), "agy-answer-acceptance-chunked-"));
		try {
			const transcriptPath = buildAntigravityNativeTranscriptPath(tempHome, nativeSessionId);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			await writeFile(transcriptPath, "", "utf8");
			const preMetadata = await stat(transcriptPath);
			const answerText = "确认采用增量扫描修复";
			const startedAt = Date.parse("2026-12-16T10:10:00.500Z");
			await appendFile(
				transcriptPath,
				`${JSON.stringify({
					step_index: 2,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: "2026-12-16T10:10:00Z",
					content: `<USER_REQUEST>\n${answerText}\n</USER_REQUEST>`,
				})}\n`,
				"utf8",
			);
			// 在答案之后追加约 700 KiB 工具输出，需要至少 3 轮 256 KiB 扫描才能扫完。
			for (let index = 0; index < 14; index += 1) {
				await appendFile(
					transcriptPath,
					`${JSON.stringify({
						step_index: 3 + index,
						source: "MODEL",
						type: "GENERIC",
						status: "DONE",
						created_at: "2026-12-16T10:10:01Z",
						content: "z".repeat(50 * 1024),
					})}\n`,
					"utf8",
				);
			}

			let attempt = makeAttempt({
				transcriptPath,
				fileIdentity: `${preMetadata.dev}:${preMetadata.ino}`,
				byteOffset: preMetadata.size,
				startedAt,
			});
			let latestEvidence = await reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
				attempt,
				answerText,
				Date.parse("2026-12-16T10:10:10.000Z"),
			);
			expect(latestEvidence.state).toBe("delivery_unconfirmed");
			expect(latestEvidence.reason).toBe("scanning_native_transcript");

			for (let round = 0; round < 6 && latestEvidence.state !== "delivered"; round += 1) {
				const previousOffset = latestEvidence.acceptanceVerification?.transcriptCursor?.nextByteOffset ?? 0;
				attempt = { ...attempt, acceptanceVerification: latestEvidence.acceptanceVerification };
				const nextEvidence = await reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
					attempt,
					answerText,
					Date.parse("2026-12-16T10:10:10.000Z"),
				);
				// 原 attempt 里的游标对象绝不能被原地改写，保证外层 madeScanProgress 比较准确。
				expect(attempt.acceptanceVerification?.transcriptCursor?.nextByteOffset).toBe(previousOffset);
				expect(nextEvidence.acceptanceVerification?.transcriptCursor?.nextByteOffset).toBeGreaterThan(
					previousOffset,
				);
				latestEvidence = nextEvidence;
			}
			expect(latestEvidence.state).toBe("delivered");
			expect(latestEvidence.reason).toBe("native_acceptance_verified");
		} finally {
			await rm(tempHome, { recursive: true, force: true });
		}
	});

	it("刚落盘消息的时间戳晚于本轮入口采样 now 时停在行首不越过，下一拍更新 now 后准确确认 delivered", async () => {
		const tempHome = await mkdtemp(join(tmpdir(), "agy-answer-acceptance-future-ts-"));
		try {
			const transcriptPath = buildAntigravityNativeTranscriptPath(tempHome, nativeSessionId);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			await writeFile(transcriptPath, "", "utf8");
			const preMetadata = await stat(transcriptPath);
			const answerText = "跨秒边界刚刚刷盘的答案";
			const startedAt = Date.parse("2026-12-16T10:20:00.900Z");
			await appendFile(
				transcriptPath,
				`${JSON.stringify({
					step_index: 4,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: "2026-12-16T10:20:01Z",
					content: `<USER_REQUEST>\n${answerText}\n</USER_REQUEST>`,
				})}\n`,
				"utf8",
			);

			const attempt = makeAttempt({
				transcriptPath,
				fileIdentity: `${preMetadata.dev}:${preMetadata.ino}`,
				byteOffset: preMetadata.size,
				startedAt,
			});
			// 首轮采样 now = 10:20:00.985Z 早于该行 created_at (10:20:01Z)：必须停在 offset=0 不越过该行。
			const firstEvidence = await reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
				attempt,
				answerText,
				Date.parse("2026-12-16T10:20:00.985Z"),
			);
			expect(firstEvidence.state).toBe("delivery_unconfirmed");
			expect(firstEvidence.acceptanceVerification?.transcriptCursor?.nextByteOffset).toBe(0);

			// 下一拍 now 推进至 10:20:02.000Z，从保留的 offset=0 重读即刻命中确认 delivered。
			const secondEvidence = await reconcileAntigravityPendingUserDecisionAnswerTranscriptAcceptance(
				{ ...attempt, acceptanceVerification: firstEvidence.acceptanceVerification },
				answerText,
				Date.parse("2026-12-16T10:20:02.000Z"),
			);
			expect(secondEvidence.state).toBe("delivered");
			expect(secondEvidence.reason).toBe("native_acceptance_verified");
		} finally {
			await rm(tempHome, { recursive: true, force: true });
		}
	});
});
