import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildAntigravityNativeTranscriptPath,
	createAntigravityTranscriptTailStepTracker,
} from "../../../src/agent-session-history/antigravity-native-transcript";
import { createAntigravityUserQuestionPendingAndHistoryFileChangeCache } from "../../../src/agent-session-history/antigravity-user-question-pending-and-history-file-change-cache";
import {
	buildAntigravityUserQuestionTranscriptHistoryEntries,
	projectAntigravityUserQuestionTranscriptLines,
	recoverAntigravityUserQuestionsFromKnownConversation,
	selectActiveOrLatestAntigravityUserQuestionExchange,
} from "../../../src/agent-session-history/antigravity-user-question-transcript-recovery";

const sessionId = "b43775e5-a1c6-4187-82d5-743570eac61f";

function plannerAskQuestionLine(input: {
	stepIndex: number;
	createdAt?: string;
	leadingToolNames?: string[];
	questions: Array<{ question: string; options: string[]; is_multi_select?: boolean }>;
	extraPaddingText?: string;
}): string {
	const toolCalls = [
		...(input.leadingToolNames ?? []).map((name) => ({ name, args: {} })),
		{ name: "ask_question", args: { questions: input.questions } },
	];
	return JSON.stringify({
		step_index: input.stepIndex,
		source: "MODEL",
		type: "PLANNER_RESPONSE",
		status: "DONE",
		created_at: input.createdAt ?? "2026-12-16T10:00:00Z",
		...(input.extraPaddingText ? { content: input.extraPaddingText } : {}),
		tool_calls: toolCalls,
	});
}

function genericStepLine(input: {
	stepIndex: number;
	status: "DONE" | "CANCELED" | "ERROR" | "RUNNING";
	content: string;
	createdAt?: string;
}): string {
	return JSON.stringify({
		step_index: input.stepIndex,
		source: "MODEL",
		type: "GENERIC",
		status: input.status,
		created_at: input.createdAt ?? "2026-12-16T10:01:00Z",
		content: input.content,
	});
}

describe("Antigravity 原生转录问答恢复、历史构造与文件变更缓存", () => {
	it.each([11, 12, 13])("SDK 在步骤 %i 追加输入不会解除待答或占用回答步骤", (stepIndex) => {
		const question = plannerAskQuestionLine({
			stepIndex: 10,
			leadingToolNames: ["read_file"],
			questions: [{ question: "保留旧配置吗？", options: ["保留", "重建"] }],
		});
		const message = {
			step_index: stepIndex,
			type: "USER_INPUT",
			source: "SYSTEM_SDK",
			status: "DONE",
			created_at: "2026-12-16T10:00:01Z",
			content: "附加上下文",
		};
		const baseline = createAntigravityTranscriptTailStepTracker();
		baseline.observe(JSON.parse(question));
		const first = baseline.finalize();
		if (!first) throw new Error("缺少待答问题基线");
		const incremental = createAntigravityTranscriptTailStepTracker({
			...first,
			trackedPendingAskQuestions: first.pendingAskQuestionBatch,
		});
		incremental.observe(message);
		expect(incremental.finalize()).toMatchObject({
			pendingAskQuestion: { expectedAnswerStepIndex: 12 },
			highestStepIndex: 10,
			highestTurnProgressionStepIndex: 10,
			observedStepIndices: [10],
		});

		const lines = [question, JSON.stringify(message)];
		expect(projectAntigravityUserQuestionTranscriptLines(lines, sessionId)[0]?.resolution).toBeNull();
		const answer = genericStepLine({ stepIndex: 12, status: "DONE", content: "A1: 保留" });
		incremental.observe(JSON.parse(answer));
		expect(incremental.finalize()?.pendingAskQuestion).toBeNull();
		const answered = projectAntigravityUserQuestionTranscriptLines([...lines, answer], sessionId);
		expect(answered[0]?.resolution?.resolutionKind).toBe("answered_in_agent_terminal");
	});

	it("反向补读 SDK 输入仍保留提问，随后用户显式发起新回合才中断待答", () => {
		const question = plannerAskQuestionLine({
			stepIndex: 10,
			questions: [{ question: "继续吗？", options: ["继续", "暂停"] }],
		});
		const input = {
			step_index: 11,
			type: "USER_INPUT",
			source: "SYSTEM_SDK",
			status: "DONE",
			created_at: "2026-12-16T10:00:01Z",
			content: "继续",
		};
		const tracker = createAntigravityTranscriptTailStepTracker();
		tracker.observe(input, { order: "reverse_backfill" });
		tracker.observe(JSON.parse(question), { order: "reverse_backfill" });
		expect(tracker.finalize()?.pendingAskQuestion?.stepIndex).toBe(10);

		const explicit = { ...input, source: "USER_EXPLICIT", step_index: 12 };
		tracker.observe(explicit);
		expect(tracker.finalize()?.pendingAskQuestion).toBeNull();
		const lines = [question, JSON.stringify(input), JSON.stringify(explicit)];
		expect(projectAntigravityUserQuestionTranscriptLines(lines, sessionId)[0]?.resolution?.resolutionKind).toBe(
			"interrupted_without_answer",
		);
	});

	it("支持并行 tool_calls 精确对位（stepIndex + 1 + toolCallIndex）与多轮问答历史投影", () => {
		const lines = [
			plannerAskQuestionLine({
				stepIndex: 10,
				createdAt: "2026-12-16T10:00:00Z",
				leadingToolNames: ["read_file"],
				questions: [{ question: "保留旧配置吗？", options: ["保留", "重建"] }],
			}),
			genericStepLine({ stepIndex: 11, status: "DONE", content: "file content" }),
			genericStepLine({
				stepIndex: 12,
				status: "CANCELED",
				content: "Created At: 2026-12-16T10:00:00Z\nStep was canceled",
			}),
			plannerAskQuestionLine({
				stepIndex: 15,
				createdAt: "2026-12-16T10:02:00Z",
				questions: [
					{
						question: "启用哪些模块？",
						is_multi_select: true,
						options: ["A, 带逗号", "B"],
					},
				],
			}),
			genericStepLine({
				stepIndex: 16,
				status: "DONE",
				content: [
					"Created At: 2026-12-16T10:02:00Z",
					"Completed At: 2026-12-16T10:03:05Z",
					"Duration: 1m5s",
					"A1: A, 带逗号, 自定义补充",
				].join("\n"),
			}),
		];
		const exchanges = projectAntigravityUserQuestionTranscriptLines(lines, sessionId);
		expect(exchanges).toHaveLength(2);
		expect(exchanges[0]?.callId).toBe("step:10:tool:1");
		expect(exchanges[0]?.expectedAnswerStepIndex).toBe(12);
		expect(exchanges[0]?.resolution?.resolutionKind).toBe("interrupted_without_answer");
		expect(exchanges[1]?.callId).toBe("step:15:tool:0");
		expect(exchanges[1]?.resolution?.resolutionKind).toBe("answered_in_agent_terminal");
		expect(exchanges[1]?.resolvedAt).toBe(Date.parse("2026-12-16T10:03:05Z"));

		const history = buildAntigravityUserQuestionTranscriptHistoryEntries("42564", exchanges);
		expect(history.map((entry) => entry.resolution)).toEqual([
			"superseded_by_later_question_without_answer",
			"answered_in_agent_terminal",
		]);
		expect(history[1]?.questionAnswers[0]).toEqual({
			decisionQuestionId: "question-0",
			selectedOptionLabels: ["A, 带逗号"],
			freeformAnswerText: "自定义补充",
			notesText: null,
		});
	});

	it("大行（>512 KiB）含 ask_question 仍可流式提取，超预算或非法路径如实降级", async () => {
		const tempHome = await mkdtemp(join(tmpdir(), "agy-question-recovery-"));
		try {
			const transcriptPath = buildAntigravityNativeTranscriptPath(tempHome, sessionId);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			const largeLine = plannerAskQuestionLine({
				stepIndex: 4,
				createdAt: "2026-12-16T11:00:00Z",
				questions: [{ question: "大行里的提问", options: ["同意", "拒绝"] }],
				extraPaddingText: "x".repeat(600 * 1024),
			});
			await writeFile(transcriptPath, `${largeLine}\n`, "utf8");

			const recovered = await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId,
				transcriptPath,
				homeDirectoryPath: tempHome,
			});
			expect(recovered.coverage).toBe("complete");
			expect(recovered.exchanges).toHaveLength(1);
			expect(recovered.exchanges[0]?.payload.questionMarkdown).toBe("大行里的提问");
			expect(recovered.exchanges[0]?.resolution).toBeNull();

			// 超过读取预算必须诚实返回 incomplete。
			const overBudget = await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId,
				transcriptPath,
				homeDirectoryPath: tempHome,
				maximumTranscriptBytesToRead: 1024,
			});
			expect(overBudget.coverage).toBe("incomplete");
			expect(overBudget.exchanges).toEqual([]);

			// 非规范路径不得回退读取。
			const nonCanonicalPath = join(tempHome, "not-canonical.jsonl");
			await writeFile(nonCanonicalPath, `${largeLine}\n`, "utf8");
			const invalidPath = await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId,
				transcriptPath: nonCanonicalPath,
				homeDirectoryPath: tempHome,
			});
			expect(invalidPath.coverage).toBe("unavailable");
		} finally {
			await rm(tempHome, { recursive: true, force: true });
		}
	});

	it("文件变更缓存：文件未变命中缓存，追加回答步骤后自动失效并重新投影", async () => {
		const tempHome = await mkdtemp(join(tmpdir(), "agy-question-cache-"));
		try {
			const transcriptPath = buildAntigravityNativeTranscriptPath(tempHome, sessionId);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			const questionLine = plannerAskQuestionLine({
				stepIndex: 2,
				createdAt: "2026-12-16T12:00:00Z",
				questions: [{ question: "缓存测试问题", options: ["好", "不"] }],
			});
			await writeFile(transcriptPath, `${questionLine}\n`, "utf8");

			const cachedRecover = createAntigravityUserQuestionPendingAndHistoryFileChangeCache();
			const first = await cachedRecover({ sessionId, transcriptPath, homeDirectoryPath: tempHome });
			const second = await cachedRecover({ sessionId, transcriptPath, homeDirectoryPath: tempHome });
			expect(first).toBe(second);
			expect(first.exchanges[0]?.resolution).toBeNull();

			const injected = JSON.stringify({
				step_index: 3,
				source: "SYSTEM_SDK",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-16T12:00:01Z",
				content: "A1: 好",
			});
			await writeFile(transcriptPath, `${questionLine}\n${injected}\n`, "utf8");
			const pending = await cachedRecover({ sessionId, transcriptPath, homeDirectoryPath: tempHome });
			expect(pending).not.toBe(first);
			expect(pending.coverage).toBe("complete");
			expect(pending.exchanges[0]?.resolution).toBeNull();

			const answerLine = genericStepLine({
				stepIndex: 3,
				status: "DONE",
				content: "Completed At: 2026-12-16T12:01:00Z\nA1: 好",
			});
			await writeFile(transcriptPath, `${questionLine}\n${injected}\n${answerLine}\n`, "utf8");

			const answered = await cachedRecover({ sessionId, transcriptPath, homeDirectoryPath: tempHome });
			expect(answered).not.toBe(pending);
			expect(answered.coverage).toBe("complete");
			expect(answered.exchanges[0]?.resolution?.resolutionKind).toBe("answered_in_agent_terminal");
		} finally {
			await rm(tempHome, { recursive: true, force: true });
		}
	});

	it("支持回答步骤乱序先于提问落盘、agy rewind 复用较小 step_index，以及非法记录结构诚实降级为 incomplete", async () => {
		const tempHome = await mkdtemp(join(tmpdir(), "agy-question-edge-cases-"));
		try {
			const transcriptPath = buildAntigravityNativeTranscriptPath(tempHome, sessionId);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });

			// 1. 乱序落盘：step 11 回答先于 step 10 提问写入。
			await writeFile(
				transcriptPath,
				`${[
					genericStepLine({
						stepIndex: 11,
						status: "DONE",
						createdAt: "2026-12-16T12:01:00Z",
						content: "Completed At: 2026-12-16T12:01:02Z\nA1: 选 A",
					}),
					plannerAskQuestionLine({
						stepIndex: 10,
						createdAt: "2026-12-16T12:00:00Z",
						questions: [{ question: "乱序问题", options: ["选 A", "选 B"] }],
					}),
				].join("\n")}\n`,
				"utf8",
			);
			const outOfOrder = await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId,
				transcriptPath,
				homeDirectoryPath: tempHome,
			});
			expect(outOfOrder.coverage).toBe("complete");
			expect(outOfOrder.exchanges).toHaveLength(1);
			expect(outOfOrder.exchanges[0]?.resolution?.resolutionKind).toBe("answered_in_agent_terminal");

			// 2. Rewind 复用较小 step_index（从 step 12 回退到 step 4 再提问）：新题不得被旧高步号误判中断。
			await writeFile(
				transcriptPath,
				`${[
					plannerAskQuestionLine({
						stepIndex: 4,
						createdAt: "2026-12-16T12:00:00Z",
						questions: [{ question: "回退前的旧问题", options: ["旧 A", "旧 B"] }],
					}),
					genericStepLine({
						stepIndex: 5,
						status: "DONE",
						createdAt: "2026-12-16T12:00:10Z",
						content: "A1: 旧 A",
					}),
					JSON.stringify({
						step_index: 12,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-16T12:01:00Z",
						content: "推进到高步号",
					}),
					JSON.stringify({
						step_index: 3,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: "2026-12-16T12:02:00Z",
						content: "<USER_REQUEST>\n回退后重来\n</USER_REQUEST>",
					}),
					plannerAskQuestionLine({
						stepIndex: 4,
						createdAt: "2026-12-16T12:02:05Z",
						questions: [{ question: "回退后的活体新问题", options: ["新 A", "新 B"] }],
					}),
				].join("\n")}\n`,
				"utf8",
			);
			const rewound = await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId,
				transcriptPath,
				homeDirectoryPath: tempHome,
			});
			expect(rewound.coverage).toBe("complete");
			expect(rewound.exchanges).toHaveLength(2);
			expect(rewound.exchanges[1]?.payload.questionMarkdown).toBe("回退后的活体新问题");
			expect(rewound.exchanges[1]?.resolution).toBeNull();
			expect(rewound.exchanges[1]?.callId).toBe("step:4:tool:0:rev:1");

			// 3. 大行中并行包含 600 KiB 其他工具参数与小 ask_question，仅提取 ask_question args 不爆 512 KiB 预算。
			const parallelOversizedLine = JSON.stringify({
				step_index: 20,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-16T12:05:00Z",
				content: '这里正文也提到了 "ask_question" 字面量',
				tool_calls: [
					{ name: "write_file", args: { content: "y".repeat(600 * 1024) } },
					{
						name: "ask_question",
						args: { questions: [{ question: "并行大参数旁的小问题", options: ["好", "不"] }] },
					},
				],
			});
			await writeFile(transcriptPath, `${parallelOversizedLine}\n`, "utf8");
			const parallelRecovered = await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId,
				transcriptPath,
				homeDirectoryPath: tempHome,
			});
			expect(parallelRecovered.coverage).toBe("complete");
			expect(parallelRecovered.exchanges).toHaveLength(1);
			expect(parallelRecovered.exchanges[0]?.payload.questionMarkdown).toBe("并行大参数旁的小问题");

			// 4. 合法 JSON 但非法记录结构（step_index 为字符串）必须降级为 incomplete。
			await writeFile(
				transcriptPath,
				`${[
					plannerAskQuestionLine({
						stepIndex: 10,
						createdAt: "2026-12-16T12:00:00Z",
						questions: [{ question: "损坏记录测试", options: ["A", "B"] }],
					}),
					JSON.stringify({
						step_index: "11",
						source: "MODEL",
						type: "GENERIC",
						status: "DONE",
						content: "A1: A",
					}),
				].join("\n")}\n`,
				"utf8",
			);
			const corrupted = await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId,
				transcriptPath,
				homeDirectoryPath: tempHome,
			});
			expect(corrupted.coverage).toBe("incomplete");
		} finally {
			await rm(tempHome, { recursive: true, force: true });
		}
	});

	it("单条 PLANNER_RESPONSE 含两个独立 ask_question 时，尾部追踪器与恢复层一致指向第一个未闭合提问", () => {
		const dualAskRecord = {
			step_index: 10,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: "2026-12-16T12:10:00Z",
			tool_calls: [
				{ name: "ask_question", args: { questions: [{ question: "第一问", options: ["A"] }] } },
				{ name: "ask_question", args: { questions: [{ question: "第二问", options: ["B"] }] } },
			],
		};
		const tracker1 = createAntigravityTranscriptTailStepTracker();
		tracker1.observe(dualAskRecord);
		expect(tracker1.finalize()?.pendingAskQuestion?.toolCallIndex).toBe(0);

		const exchanges1 = projectAntigravityUserQuestionTranscriptLines([JSON.stringify(dualAskRecord)], sessionId);
		expect(selectActiveOrLatestAntigravityUserQuestionExchange(exchanges1)?.toolCallIndex).toBe(0);

		// 第一问作答后，两者同时推进到第二问（toolCallIndex: 1）。
		const answerFirst = {
			step_index: 11,
			source: "MODEL",
			type: "GENERIC",
			status: "DONE",
			created_at: "2026-12-16T12:11:00Z",
			content: "A1: A",
		};
		const tracker2 = createAntigravityTranscriptTailStepTracker();
		tracker2.observe(dualAskRecord);
		tracker2.observe(answerFirst);
		expect(tracker2.finalize()?.pendingAskQuestion?.toolCallIndex).toBe(1);

		const exchanges2 = projectAntigravityUserQuestionTranscriptLines(
			[JSON.stringify(dualAskRecord), JSON.stringify(answerFirst)],
			sessionId,
		);
		expect(selectActiveOrLatestAntigravityUserQuestionExchange(exchanges2)?.toolCallIndex).toBe(1);

		// 同批未闭合的多问排队中不应把前序未答提问提前输出为 superseded 历史。
		expect(buildAntigravityUserQuestionTranscriptHistoryEntries("42564", exchanges1)).toEqual([]);

		// 跨批次增量尾读：从第一批游标状态重建新 tracker 后，回答第一问必须无缝推进到第二问而不丢失。
		const firstObs = tracker1.finalize();
		if (!firstObs) throw new Error("expected firstObs");
		const nextBatchTracker = createAntigravityTranscriptTailStepTracker({
			highestStepIndex: firstObs.highestStepIndex,
			highestTurnProgressionStepIndex: firstObs.highestTurnProgressionStepIndex,
			highestTurnProgressionObservedAtMs: firstObs.highestTurnProgressionObservedAtMs,
			observedStepIndices: firstObs.observedStepIndices,
			trackedPendingAskQuestions: firstObs.pendingAskQuestionBatch,
		});
		nextBatchTracker.observe(answerFirst);
		const secondObs = nextBatchTracker.finalize();
		expect(secondObs?.pendingAskQuestion?.toolCallIndex).toBe(1);
		expect(secondObs?.pendingAskQuestion?.expectedAnswerStepIndex).toBe(12);
	});

	it("反向补读不触发假 rewind，且 PLANNER_RESPONSE 跨步乱序重复补写不复活已作答旧题", () => {
		const tracker = createAntigravityTranscriptTailStepTracker();
		tracker.observe({
			step_index: 20,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: "2026-12-16T13:00:00Z",
			tool_calls: [{ name: "ask_question", args: { questions: [{ question: "末尾活体问题", options: ["A"] }] } }],
		});
		// 模拟 >256 KiB 基线反向扫描逆序喂入旧记录：绝不触发假 rewind 或清空末尾活体提问。
		tracker.observe(
			{
				step_index: 15,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-16T12:55:00Z",
				content: "<USER_REQUEST>\n早期输入\n</USER_REQUEST>",
			},
			{ order: "reverse_backfill" },
		);
		const afterBackfill = tracker.finalize();
		expect(afterBackfill?.observedStepIndexRewind).toBeUndefined();
		expect(afterBackfill?.pendingAskQuestion?.stepIndex).toBe(20);

		// PLANNER_RESPONSE 乱序重复补写：step 6 问 → step 7 答 → step 8 推进 → 补写 step 6，绝不复活旧题。
		const reorderedLines = [
			plannerAskQuestionLine({
				stepIndex: 6,
				createdAt: "2026-12-16T13:00:00Z",
				questions: [{ question: "已作答旧题", options: ["好", "不"] }],
			}),
			genericStepLine({
				stepIndex: 7,
				status: "DONE",
				createdAt: "2026-12-16T13:00:10Z",
				content: "A1: 好",
			}),
			JSON.stringify({
				step_index: 8,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-16T13:00:20Z",
				content: "继续执行",
			}),
			plannerAskQuestionLine({
				stepIndex: 6,
				createdAt: "2026-12-16T13:00:00Z",
				questions: [{ question: "已作答旧题", options: ["好", "不"] }],
			}),
		];
		const projected = projectAntigravityUserQuestionTranscriptLines(reorderedLines, sessionId);
		expect(projected).toHaveLength(1);
		expect(projected[0]?.resolution?.resolutionKind).toBe("answered_in_agent_terminal");
	});
});
