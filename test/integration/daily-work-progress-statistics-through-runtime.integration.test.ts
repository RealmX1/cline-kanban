import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { expect, it, vi } from "vitest";
import { encodeClaudeProjectDirectoryName } from "../../src/agent-session-history/bounded-agent-transcript-reader";
import { type RuntimeBoardData, runtimeTaskSessionSummarySchema } from "../../src/core/api-contract";
import {
	DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY,
	formatDailyWorkProgressWorkDate,
} from "../../src/core/daily-work-progress-work-day";
import {
	createPendingTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	withTaskMessageInjectionLedgerLock,
} from "../../src/core/task-message-injection-ledger";
import { createDailyWorkProgressStatisticsCollector } from "../../src/daily-work-progress-statistics/daily-work-progress-statistics-collector";
import { createDailyWorkProgressStatisticsService } from "../../src/daily-work-progress-statistics/daily-work-progress-statistics-service";
import { createEmptyDailyWorkProgressStatisticsStore } from "../../src/daily-work-progress-statistics/daily-work-progress-statistics-store";
import { activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture } from "../../src/inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture } from "../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	getWorkspaceDirectoryPath,
	loadWorkspaceContext,
	mutateWorkspaceState,
	saveWorkspaceState,
} from "../../src/state/workspace-state";
import { type RuntimeAppRouter, type RuntimeTrpcContext, runtimeAppRouter } from "../../src/trpc/app-router";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";

it.each(
	Array.from({ length: 8 }, (_, combination) => ({
		receiptLedgerReadCacheDisabled: Boolean(combination & 1),
		receiptTimeIndexDisabled: Boolean(combination & 2),
		codexVerifiedHistoryReadCacheDisabled: Boolean(combination & 4),
	})),
)("三项回退组合 %j：程序化回执按任务与实际目标过滤，同文人工输入及其它会话仍计数", async (configuration) => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	try {
		vi.stubEnv(
			"KANBAN_DAILY_WORK_PROGRESS_RECEIPT_LEDGER_CACHE_DISABLED",
			configuration.receiptLedgerReadCacheDisabled ? "1" : undefined,
		);
		vi.stubEnv(
			"KANBAN_DAILY_WORK_PROGRESS_RECEIPT_INDEX_DISABLED",
			configuration.receiptTimeIndexDisabled ? "1" : undefined,
		);
		vi.stubEnv(
			"KANBAN_DAILY_WORK_PROGRESS_CODEX_HISTORY_CACHE_DISABLED",
			configuration.codexVerifiedHistoryReadCacheDisabled ? "1" : undefined,
		);
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "programmatic-prompt-targets" });
		await saveWorkspaceState(repository.repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
			board: { columns: [{ id: "backlog", title: "Backlog", cards: [] }] },
			sessions: {},
		});
		const workspace = await loadWorkspaceContext(repository.repositoryPath);
		const timestamp = Date.parse("2026-10-23T12:00:00Z");
		const prompt = "继续执行已授权步骤";
		const state = createEmptyDailyWorkProgressStatisticsStore(timestamp);
		const targets = [
			{ taskId: "owning-card", sessionId: "collaboration-session", expectedCount: 1 },
			{ taskId: "owning-card", sessionId: "independent-main-session", expectedCount: 1 },
			{ taskId: "owning-card", sessionId: "other-session", expectedCount: 2 },
			{ taskId: "legacy-card", sessionId: "legacy-card", expectedCount: 1 },
			{ taskId: "different-card", sessionId: "collaboration-session", expectedCount: 2 },
		];
		for (const [index, target] of targets.entries()) {
			const nativeSessionId = `native-session-${index}`;
			const transcriptPath = join(fixture.isolatedHomeDirectoryPath, `${nativeSessionId}.jsonl`);
			await writeFile(
				transcriptPath,
				`${JSON.stringify({ type: "session_meta", payload: { id: nativeSessionId } })}\n${[
					timestamp,
					timestamp + 60_000,
				]
					.map((submittedAt) =>
						JSON.stringify({
							type: "event_msg",
							id: `${nativeSessionId}:${submittedAt}`,
							timestamp: new Date(submittedAt).toISOString(),
							payload: { type: "user_message", message: prompt },
						}),
					)
					.join("\n")}\n`,
			);
			state.nativeSourcesByIdentityKey[JSON.stringify([workspace.workspaceId, "codex", nativeSessionId])] = {
				workspaceId: workspace.workspaceId,
				taskId: target.taskId,
				taskTitle: "投递目标验证",
				taskIncarnationCreatedAtEpochMs: timestamp - 1_000,
				sourceAgentId: "codex",
				nativeSessionId,
				transcriptPath,
				kanbanConversationSessionId: target.sessionId,
			};
		}
		const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspace.workspaceId));
		await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({
			records: targets
				.filter((target) => target.sessionId !== "other-session" && target.taskId !== "different-card")
				.map((target) => ({
					...createPendingTaskMessageInjectionRecord({
						taskId: target.taskId,
						...(target.taskId !== "legacy-card" ? { attemptId: target.sessionId } : {}),
						source: "automated-test",
						idempotencyKey: target.sessionId,
						promptSha256: createHash("sha256").update(prompt).digest("hex"),
						nowIso: new Date(timestamp).toISOString(),
					}),
					terminal_delivery_status: "delivered_and_submit_confirmed" as const,
				})),
			result: null,
		}));
		await createDailyWorkProgressStatisticsCollector({ now: () => timestamp + 120_000 })(state);
		for (const [index, target] of targets.entries()) {
			const cursorKey = JSON.stringify([workspace.workspaceId, "codex", `native-session-${index}`]);
			expect(state.transcriptCursorsByIdentityKey[cursorKey]?.firstPromptAtEpochMs).toBe(
				timestamp + (target.expectedCount === 1 ? 60_000 : 0),
			);
			expect(
				Object.values(state.factsByEventId).filter((fact) =>
					fact.eventId.startsWith(`prompt:codex:native-session-${index}:`),
				),
			).toHaveLength(target.expectedCount);
		}
	} finally {
		vi.unstubAllEnvs();
		fixture.cleanup();
	}
});

it("隔离 HTTP、真实移列账本与原生转录贯通，重复流转及重启不重复统计或庆祝", { timeout: 60_000 }, async () => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	try {
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "daily-work-progress-runtime" });
		const transcriptDirectory = join(fixture.isolatedHomeDirectoryPath, "confirmed-native-transcripts");
		await mkdir(transcriptDirectory, { recursive: true });
		const transcriptPath = join(transcriptDirectory, "confirmed-native-session.jsonl");
		const start = Date.now();
		const initialPrompt = "隔离环境中的真实人工需求";
		const promptRecord = (text: string, timestamp: number) =>
			JSON.stringify({
				type: "event_msg",
				timestamp: new Date(timestamp).toISOString(),
				payload: { type: "user_message", message: text },
			});
		const tokenCountRecord = (total: number, last: number, timestamp: number) =>
			JSON.stringify({
				type: "event_msg",
				timestamp: new Date(timestamp).toISOString(),
				payload: {
					type: "token_count",
					info: {
						total_token_usage: { input_tokens: total, cached_input_tokens: total - 100, output_tokens: 10 },
						last_token_usage: { input_tokens: last, cached_input_tokens: last - 100, output_tokens: 10 },
					},
					rate_limits: { plan_type: "pro" },
				},
			});
		await writeFile(
			transcriptPath,
			`${JSON.stringify({ type: "session_meta", timestamp: new Date(start - 2_000).toISOString(), payload: { id: "statistics-native-session", source: "cli", thread_source: "user" } })}\n${promptRecord(initialPrompt, start - 1_000)}\n${JSON.stringify({ type: "turn_context", timestamp: new Date(start - 900).toISOString(), payload: { model: "gpt-6.2-sol" } })}\n${tokenCountRecord(1_000, 1_000, start - 800)}\n${tokenCountRecord(1_000, 1_000, start - 700)}\n`,
		);
		const card = {
			id: "m0t11",
			title: "可回看的隔离任务成果",
			prompt: "统计测试",
			createdAt: start - 10_000,
			updatedAt: start,
			baseRef: "main",
			startInPlanMode: false,
		};
		const board: RuntimeBoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [card] },
				{ id: "validation", title: "Validation", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
		};
		await saveWorkspaceState(repository.repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
			board,
			sessions: {
				[card.id]: runtimeTaskSessionSummarySchema.parse({
					taskId: card.id,
					workspacePath: repository.repositoryPath,
					state: "idle",
					turnOwner: null,
					liveness: "none",
					userTurnKind: null,
					agentId: "codex",
					pid: null,
					startedAt: start,
					updatedAt: start,
					lastOutputAt: null,
					reviewReason: null,
					exitCode: null,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: "statistics-native-session",
						transcriptPath,
						observedAt: start,
					},
				}),
			},
		});
		const workspace = await loadWorkspaceContext(repository.repositoryPath);
		const capture = activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
		await capture.eagerBoardStateBaselineEstablishmentForEveryIndexedWorkspaceCompletion;
		const storageFilePath = join(
			fixture.isolatedHomeDirectoryPath,
			"daily-work-progress-statistics",
			"statistics.json",
		);
		const revisions: number[] = [];
		const dependencies = () => ({
			storageFilePath,
			collect: createDailyWorkProgressStatisticsCollector(),
			onUpdated: (revision: number) => revisions.push(revision),
			warn: () => {},
		});
		let service = createDailyWorkProgressStatisticsService(dependencies());
		const server = createServer(
			createHTTPHandler({
				basePath: "/api/trpc/",
				router: runtimeAppRouter,
				createContext: () =>
					({
						dailyWorkProgressStatisticsApi: {
							getSummary: service.getSummary,
							getTokenUsageSummary: service.getTokenUsageSummary,
							claimCelebrations: service.claimCelebrations,
							setWorkDayStart: service.setWorkDayStart,
						},
						kanbanRequestOriginActorEvidence: {
							decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						},
					}) as RuntimeTrpcContext,
			}),
		);
		try {
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("隔离 HTTP 没有分配端口");
			const client = createTRPCProxyClient<RuntimeAppRouter>({
				links: [httpBatchLink({ url: `http://127.0.0.1:${address.port}/api/trpc` })],
			});
			const request = {
				workspaceId: workspace.workspaceId,
				dateKey: formatDailyWorkProgressWorkDate(
					start,
					"UTC",
					DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY,
				),
				timeZone: "UTC",
			};
			const first = await client.dailyWorkProgressStatistics.getSummary.query(request);
			expect(first.metrics.map((metric) => metric.value)).toEqual([0, 0, 1]);
			expect(first.celebrationEligibleAchievementIds).toEqual([]);
			// 重复推送的 token_count 只计一次：1,000 输入（其中 900 命中缓存）加 10 输出。
			const firstTokens = await client.dailyWorkProgressStatistics.getTokenUsageSummary.query(request);
			expect(firstTokens.status).toBe("ready");
			expect(firstTokens.today).toMatchObject({ totalTokens: 1_010, cacheReadInputTokens: 900, requestCount: 1 });
			expect(firstTokens.todayByProvider.map((provider) => [provider.providerId, provider.planLabel])).toEqual([
				["openai", "pro"],
			]);
			const move = async (target: string) => {
				await mutateWorkspaceState(repository.repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: {
						columns: state.board.columns.map((column) => ({
							...column,
							cards:
								column.id === target ? [card] : column.cards.filter((candidate) => candidate.id !== card.id),
						})),
					},
					value: null,
				}));
				await service.refresh();
			};
			await move("validation");
			await move("review");
			await move("validation");
			await move("trash");
			await appendFile(
				transcriptPath,
				`${promptRecord("新的人工指令", Date.now())}\n${tokenCountRecord(3_000, 2_000, Date.now())}\n`,
			);
			await service.refresh();
			const updated = await client.dailyWorkProgressStatistics.getSummary.query(request);
			expect(updated.metrics.map((metric) => metric.value)).toEqual([1, 1, 2]);
			expect(updated.recentAccomplishments[0]?.taskTitle).toBe(card.title);
			expect(updated.celebrationEligibleAchievementIds.length).toBeGreaterThan(0);
			const claim = { ...request, achievementIds: updated.celebrationEligibleAchievementIds };
			const claimed = await Promise.all([
				client.dailyWorkProgressStatistics.claimCelebrations.mutate(claim),
				client.dailyWorkProgressStatistics.claimCelebrations.mutate(claim),
			]);
			expect(claimed.flatMap((result) => result.achievements).length).toBe(
				updated.celebrationEligibleAchievementIds.length,
			);
			expect(revisions.length).toBeGreaterThan(1);
			expect(await readFile(storageFilePath, "utf8")).not.toContain(initialPrompt);
			await service.close();
			service = createDailyWorkProgressStatisticsService(dependencies());
			const restored = await client.dailyWorkProgressStatistics.getSummary.query(request);
			expect(restored.metrics.map((metric) => metric.value)).toEqual([1, 1, 2]);
			// 重启后从持久 cursor 继续，token 不重复计数。
			const restoredTokens = await client.dailyWorkProgressStatistics.getTokenUsageSummary.query(request);
			expect(restoredTokens.today).toMatchObject({ totalTokens: 3_020, requestCount: 2 });
			expect((await client.dailyWorkProgressStatistics.claimCelebrations.mutate(claim)).achievements).toEqual([]);
		} finally {
			await service.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await capture.deactivate();
			registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture(null);
		}
	} finally {
		vi.unstubAllEnvs();
		fixture.cleanup();
	}
});

it(
	"隔离 HOME 下 Antigravity 与 Kimi（含无 transcriptPath 兜底解析）贯通人工 prompt、Token 与重启不重计",
	{ timeout: 60_000 },
	async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		try {
			const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "daily-work-progress-ag-kimi" });
			const start = Math.floor(Date.now() / 1000) * 1000;
			const agSessionId = "12345678-1234-4123-8123-123456789abc";
			const agSubagentId = "87654321-4321-4321-8321-cba987654321";
			const agTranscriptPath = join(
				fixture.isolatedHomeDirectoryPath,
				".gemini",
				"antigravity-cli",
				"brain",
				agSessionId,
				".system_generated",
				"logs",
				"transcript_full.jsonl",
			);
			const agSubagentPath = join(
				fixture.isolatedHomeDirectoryPath,
				".gemini",
				"antigravity-cli",
				"brain",
				agSubagentId,
				".system_generated",
				"logs",
				"transcript_full.jsonl",
			);
			await mkdir(
				join(
					fixture.isolatedHomeDirectoryPath,
					".gemini",
					"antigravity-cli",
					"brain",
					agSessionId,
					".system_generated",
					"logs",
				),
				{ recursive: true },
			);
			await mkdir(
				join(
					fixture.isolatedHomeDirectoryPath,
					".gemini",
					"antigravity-cli",
					"brain",
					agSubagentId,
					".system_generated",
					"logs",
				),
				{ recursive: true },
			);
			const agProgrammaticPrompt = "自动投递的后台结果";
			await writeFile(
				agTranscriptPath,
				`${[
					{
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						created_at: new Date(start - 3_000).toISOString(),
						content: "<USER_REQUEST>\n真人输入一\n</USER_REQUEST>",
					},
					{
						step_index: 1,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						created_at: new Date(start - 2_000).toISOString(),
						content: `<USER_REQUEST>\n${agProgrammaticPrompt}\n</USER_REQUEST>`,
					},
					{
						step_index: 2,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: new Date(start - 1_000).toISOString(),
						model: "gemini-4-neon-high",
						input_tokens: 1_000,
						cache_read_tokens: 2_000,
						output_tokens: 100,
					},
					{
						step_index: 3,
						source: "MODEL",
						type: "GENERIC",
						status: "DONE",
						created_at: new Date(start - 1_000).toISOString(),
						content: `Created the following subagent:\n{\n  "conversationId": "${agSubagentId}"\n}`,
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n")}\n`,
			);
			await writeFile(
				agSubagentPath,
				`${JSON.stringify({
					step_index: 0,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: new Date(start - 1_000).toISOString(),
					model: "gemini-4-hydrogen-low",
					input_tokens: 500,
					cache_read_tokens: 0,
					output_tokens: 50,
				})}\n`,
			);

			// Kimi：故意不在 session summary 里写 transcriptPath，验证 collector 经 resolveExactKimiMainWirePath 兜底。
			const kimiSessionId = "kimi-fallback-session";
			const kimiCodeHome = join(fixture.isolatedHomeDirectoryPath, ".cline", "kanban", "hooks", "kimi", "code-home");
			const kimiSessionDir = join(kimiCodeHome, "sessions", "proj-hash", kimiSessionId);
			await mkdir(join(kimiSessionDir, "agents", "main"), { recursive: true });
			await writeFile(
				join(kimiCodeHome, "session_index.jsonl"),
				`${JSON.stringify({ sessionId: kimiSessionId, workDir: repository.repositoryPath, sessionDir: kimiSessionDir })}\n`,
			);
			await writeFile(
				join(kimiSessionDir, "state.json"),
				JSON.stringify({ version: 2, id: kimiSessionId, cwd: repository.repositoryPath }),
			);
			await writeFile(
				join(kimiSessionDir, "agents", "main", "wire.jsonl"),
				`${[
					{ type: "metadata", protocol_version: "1.5" },
					{
						type: "context.append_message",
						agentId: "main",
						time: start - 2_000,
						message: {
							id: "km-1",
							role: "user",
							origin: { kind: "user" },
							content: [{ type: "text", text: "Kimi 真人输入" }],
						},
					},
					{
						type: "usage.record",
						agentId: "main",
						usageScope: "turn",
						model: "kimi-code/k3.1-pro",
						time: start - 1_000,
						usage: { inputOther: 600, inputCacheRead: 400, inputCacheCreation: 0, output: 100 },
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n")}\n`,
			);

			const agCard = {
				id: "ag111",
				title: "Antigravity 任务",
				prompt: "ag",
				createdAt: start - 10_000,
				updatedAt: start,
				baseRef: "main",
				startInPlanMode: false,
			};
			const kimiCard = {
				id: "km222",
				title: "Kimi 任务",
				prompt: "kimi",
				createdAt: start - 10_000,
				updatedAt: start,
				baseRef: "main",
				startInPlanMode: false,
			};
			await saveWorkspaceState(repository.repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: {
					columns: [
						{ id: "backlog", title: "Backlog", cards: [] },
						{ id: "in_progress", title: "In Progress", cards: [agCard, kimiCard] },
						{ id: "review", title: "Review", cards: [] },
						{ id: "validation", title: "Validation", cards: [] },
						{ id: "trash", title: "Done", cards: [] },
					],
				},
				sessions: {
					[agCard.id]: runtimeTaskSessionSummarySchema.parse({
						taskId: agCard.id,
						workspacePath: repository.repositoryPath,
						state: "idle",
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
						agentId: "antigravity",
						pid: null,
						startedAt: start,
						updatedAt: start,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "antigravity",
							nativeSessionId: agSessionId,
							transcriptPath: agTranscriptPath,
							observedAt: start,
						},
					}),
					[kimiCard.id]: runtimeTaskSessionSummarySchema.parse({
						taskId: kimiCard.id,
						workspacePath: repository.repositoryPath,
						state: "idle",
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
						agentId: "kimi",
						pid: null,
						startedAt: start,
						updatedAt: start,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "kimi",
							nativeSessionId: kimiSessionId,
							transcriptPath: null,
							observedAt: start,
						},
					}),
				},
			});
			const workspace = await loadWorkspaceContext(repository.repositoryPath);
			const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspace.workspaceId));
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({
				records: [
					{
						...createPendingTaskMessageInjectionRecord({
							taskId: agCard.id,
							source: "automated-test",
							idempotencyKey: "ag-prog-1",
							promptSha256: createHash("sha256").update(agProgrammaticPrompt).digest("hex"),
							nowIso: new Date(start - 1_500).toISOString(),
						}),
						terminal_delivery_status: "delivered_and_submit_confirmed" as const,
					},
				],
				result: null,
			}));
			const capture = activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
			await capture.eagerBoardStateBaselineEstablishmentForEveryIndexedWorkspaceCompletion;
			const storageFilePath = join(
				fixture.isolatedHomeDirectoryPath,
				"daily-work-progress-statistics",
				"statistics.json",
			);
			const createService = () =>
				createDailyWorkProgressStatisticsService({
					storageFilePath,
					collect: createDailyWorkProgressStatisticsCollector(),
					warn: () => {},
				});
			let service = createService();
			try {
				const request = {
					workspaceId: workspace.workspaceId,
					dateKey: formatDailyWorkProgressWorkDate(
						start,
						"UTC",
						DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY,
					),
					timeZone: "UTC",
				};
				const summary = await service.getSummary(request);
				// Antigravity 排除程序化回执后 1 条 + Kimi 兜底解析 1 条 = 2 条人工 prompt。
				expect(summary.metrics.map((metric) => metric.value)).toEqual([0, 0, 2]);
				const tokens = await service.getTokenUsageSummary(request);
				expect(tokens.status).toBe("ready");
				// Antigravity 主(3100) + 子(550) + Kimi 主(1100) = 4750 tokens, 3 requests。
				expect(tokens.today).toMatchObject({ totalTokens: 4_750, requestCount: 3 });
				expect(tokens.today.estimatedCostUsd).toBeGreaterThan(0);
				expect(
					tokens.todayByProvider
						.map((provider) => [provider.providerId, provider.providerDisplayName])
						.sort((left, right) => left[0].localeCompare(right[0])),
				).toEqual([
					["antigravity", "Google"],
					["kimi-code", "Moonshot"],
				]);
				expect(tokens.coverage.warnings).toEqual([]);
				await service.close();
				service = createService();
				const restartedTokens = await service.getTokenUsageSummary(request);
				expect(restartedTokens.today).toMatchObject({ totalTokens: 4_750, requestCount: 3 });
			} finally {
				await service.close();
				await capture.deactivate();
				registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture(null);
			}
		} finally {
			vi.unstubAllEnvs();
			fixture.cleanup();
		}
	},
);

it(
	"RVF 回归：缺失旧 Kimi 转录不锁死 200ms 回填、已落盘 Antigravity 程序化事实升级撤回、ACP 型 OMP 现身 Token 覆盖提示",
	{ timeout: 60_000 },
	async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		try {
			const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "daily-work-progress-rvf-reg" });
			const start = Math.floor(Date.now() / 1000) * 1000;
			const agSessionId = "22222222-3333-4444-8555-666666666666";
			const agTranscriptPath = join(
				fixture.isolatedHomeDirectoryPath,
				".gemini",
				"antigravity-cli",
				"brain",
				agSessionId,
				".system_generated",
				"logs",
				"transcript_full.jsonl",
			);
			await mkdir(
				join(
					fixture.isolatedHomeDirectoryPath,
					".gemini",
					"antigravity-cli",
					"brain",
					agSessionId,
					".system_generated",
					"logs",
				),
				{ recursive: true },
			);
			const automatedPrompt = "升级前曾误计的程序化投递";
			const automatedRecord = {
				step_index: 1,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: new Date(start - 2_000).toISOString(),
				content: `<USER_REQUEST>\n${automatedPrompt}\n</USER_REQUEST>`,
			};
			const humanRecord = {
				step_index: 2,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: new Date(start - 1_000).toISOString(),
				content: "<USER_REQUEST>\n保留的真人输入\n</USER_REQUEST>",
			};
			const agTranscriptContent = `${[automatedRecord, humanRecord].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
			await writeFile(agTranscriptPath, agTranscriptContent);

			const agCard = {
				id: "ag900",
				title: "Antigravity 历史纠偏",
				prompt: "ag",
				createdAt: start - 10_000,
				updatedAt: start,
				baseRef: "main",
				startInPlanMode: false,
			};
			const acpOmpCard = {
				id: "om901",
				title: "ACP 型 OMP 会话",
				prompt: "omp",
				createdAt: start - 10_000,
				updatedAt: start,
				baseRef: "main",
				startInPlanMode: false,
			};
			await saveWorkspaceState(repository.repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: {
					columns: [
						{ id: "backlog", title: "Backlog", cards: [] },
						{ id: "in_progress", title: "In Progress", cards: [agCard, acpOmpCard] },
						{ id: "review", title: "Review", cards: [] },
						{ id: "validation", title: "Validation", cards: [] },
						{ id: "trash", title: "Done", cards: [] },
					],
				},
				sessions: {
					[agCard.id]: runtimeTaskSessionSummarySchema.parse({
						taskId: agCard.id,
						workspacePath: repository.repositoryPath,
						state: "idle",
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
						agentId: "antigravity",
						pid: null,
						startedAt: start,
						updatedAt: start,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "antigravity",
							nativeSessionId: agSessionId,
							transcriptPath: agTranscriptPath,
							observedAt: start,
						},
					}),
					[acpOmpCard.id]: runtimeTaskSessionSummarySchema.parse({
						taskId: acpOmpCard.id,
						workspacePath: repository.repositoryPath,
						state: "idle",
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
						agentId: "omp",
						sessionTransport: "acp_stdio_subprocess",
						pid: null,
						startedAt: start,
						updatedAt: start,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "omp",
							nativeSessionId: "omp-acp-session-1",
							transcriptPath: null,
							observedAt: start,
						},
					}),
				},
			});
			const workspace = await loadWorkspaceContext(repository.repositoryPath);
			const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspace.workspaceId));
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({
				records: [
					{
						...createPendingTaskMessageInjectionRecord({
							taskId: agCard.id,
							source: "automated-test",
							idempotencyKey: "ag-old-prog",
							promptSha256: createHash("sha256").update(automatedPrompt).digest("hex"),
							nowIso: new Date(start - 1_500).toISOString(),
						}),
						terminal_delivery_status: "delivered_and_submit_confirmed" as const,
					},
				],
				result: null,
			}));

			// 预置旧版统计文件：含已误计的 Antigravity 程序化事实、旧 EOF 游标（parserVersion=0）以及缺失转录的旧 Kimi 游标。
			const wrongEventId = `prompt:antigravity:${createHash("sha256").update(JSON.stringify(automatedRecord)).digest("hex")}`;
			const humanEventId = `prompt:antigravity:${createHash("sha256").update(JSON.stringify(humanRecord)).digest("hex")}`;
			const state = createEmptyDailyWorkProgressStatisticsStore(start);
			const agSourceKey = JSON.stringify([workspace.workspaceId, "antigravity", agSessionId]);
			const missingKimiKey = JSON.stringify([workspace.workspaceId, "kimi", "missing-kimi-session"]);
			state.nativeSourcesByIdentityKey[agSourceKey] = {
				workspaceId: workspace.workspaceId,
				taskId: agCard.id,
				taskIncarnationCreatedAtEpochMs: agCard.createdAt,
				taskTitle: agCard.title,
				sourceAgentId: "antigravity",
				nativeSessionId: agSessionId,
				transcriptPath: agTranscriptPath,
				kanbanConversationSessionId: agCard.id,
			};
			state.nativeSourcesByIdentityKey[missingKimiKey] = {
				workspaceId: workspace.workspaceId,
				taskId: "gone-kimi",
				taskIncarnationCreatedAtEpochMs: agCard.createdAt,
				taskTitle: "缺失转录的 Kimi 卡",
				sourceAgentId: "kimi",
				nativeSessionId: "missing-kimi-session",
				transcriptPath: join(fixture.isolatedHomeDirectoryPath, "missing-wire.jsonl"),
				kanbanConversationSessionId: "gone-kimi",
			};
			state.transcriptCursorsByIdentityKey[agSourceKey] = {
				nextByteOffset: Buffer.byteLength(agTranscriptContent),
				fileIdentity: "legacy-dev:legacy-ino",
				rejectedDescendantSession: false,
				complete: true,
				firstPromptAtEpochMs: start - 2_000,
				sourceIntegrityWarning: null,
				pendingCodexRepresentation: null,
				parserVersion: 0,
				codexHistorySegmentCursorsByTranscriptPath: {},
				codexHistoryConfirmedSubmissionIds: [],
			};
			state.transcriptCursorsByIdentityKey[missingKimiKey] = {
				nextByteOffset: 1024,
				fileIdentity: "missing:1",
				rejectedDescendantSession: false,
				complete: false,
				firstPromptAtEpochMs: null,
				sourceIntegrityWarning: "部分人工输入缺少可确认的提交时间",
				pendingCodexRepresentation: null,
				parserVersion: 0,
				codexHistorySegmentCursorsByTranscriptPath: {},
				codexHistoryConfirmedSubmissionIds: [],
			};
			state.factsByEventId[wrongEventId] = {
				workspaceId: workspace.workspaceId,
				taskId: agCard.id,
				taskIncarnationCreatedAtEpochMs: agCard.createdAt,
				taskTitle: agCard.title,
				eventId: wrongEventId,
				metric: "human_prompt",
				occurredAtEpochMs: start - 2_000,
			};
			state.factsByEventId[humanEventId] = {
				workspaceId: workspace.workspaceId,
				taskId: agCard.id,
				taskIncarnationCreatedAtEpochMs: agCard.createdAt,
				taskTitle: agCard.title,
				eventId: humanEventId,
				metric: "human_prompt",
				occurredAtEpochMs: start - 1_000,
			};
			const storageFilePath = join(
				fixture.isolatedHomeDirectoryPath,
				"daily-work-progress-statistics",
				"statistics.json",
			);
			await mkdir(join(fixture.isolatedHomeDirectoryPath, "daily-work-progress-statistics"), { recursive: true });
			await writeFile(storageFilePath, JSON.stringify(state));

			const collector = createDailyWorkProgressStatisticsCollector();
			const collected = await collector(state);
			// 1. 缺失的旧 Kimi 来源被标记为 temporarilyUnreadable 后，不再锁死 hasPendingHistoricalReads。
			expect(collected.hasPendingHistoricalReads).toBe(false);
			// 2. 曾误计的 Antigravity 程序化事实被精准撤回，真人输入事实保留。
			expect(state.factsByEventId[wrongEventId]).toBeUndefined();
			expect(state.factsByEventId[humanEventId]).toBeDefined();
			expect(collected.retractedFactCount).toBe(1);
			// 3. ACP 型 OMP（transcriptPath: null）进入 Token 覆盖提示的未支持列表。
			expect(collected.unsupportedTokenUsageAgentIdsByWorkspaceId?.[workspace.workspaceId]).toEqual(["omp"]);

			// 通过完整 service 核实 Token 摘要的覆盖提示里出现 oh-my-pi。
			const capture = activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
			await capture.eagerBoardStateBaselineEstablishmentForEveryIndexedWorkspaceCompletion;
			const service = createDailyWorkProgressStatisticsService({
				storageFilePath,
				collect: createDailyWorkProgressStatisticsCollector(),
				warn: () => {},
			});
			try {
				const request = {
					workspaceId: workspace.workspaceId,
					dateKey: formatDailyWorkProgressWorkDate(
						start,
						"UTC",
						DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY,
					),
					timeZone: "UTC",
				};
				const summary = await service.getSummary(request);
				expect(summary.metrics.map((metric) => metric.value)).toEqual([0, 0, 1]);
				const tokens = await service.getTokenUsageSummary(request);
				expect(tokens.coverage.warnings.some((warning) => warning.includes("oh-my-pi"))).toBe(true);
			} finally {
				await service.close();
				await capture.deactivate();
				registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture(null);
			}
		} finally {
			vi.unstubAllEnvs();
			fixture.cleanup();
		}
	},
);

it(
	"Claude 缺少 transcriptPath 时按工作目录精确兜底（含 CLAUDE_CONFIG_DIR 覆盖），并递归采集 workflows 子代理且正确计价 Opus/Sonnet 5.6",
	{ timeout: 60_000 },
	async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const customClaudeConfigDir = join(fixture.isolatedHomeDirectoryPath, "custom-claude-config");
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("CLAUDE_CONFIG_DIR", customClaudeConfigDir);
		try {
			const repository = fixture.createNonBareRepository({
				repositoryDirectoryName: "daily-work-progress-claude-fb",
			});
			const start = Math.floor(Date.now() / 1000) * 1000;
			const claudeSessionId = "11111111-2222-4333-8444-555555555555";
			const encodedProjectDir = encodeClaudeProjectDirectoryName(await realpath(repository.repositoryPath));
			const claudeProjectDir = join(customClaudeConfigDir, "projects", encodedProjectDir);
			const workflowDir = join(claudeProjectDir, claudeSessionId, "subagents", "workflows", "wf_99");
			await mkdir(workflowDir, { recursive: true });
			const mainTranscriptPath = join(claudeProjectDir, `${claudeSessionId}.jsonl`);
			await writeFile(
				mainTranscriptPath,
				`${JSON.stringify({
					type: "assistant",
					timestamp: new Date(start - 2_000).toISOString(),
					message: {
						id: "msg_claude_main",
						model: "claude-opus-5-6",
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						usage: {
							input_tokens: 1_000,
							cache_creation_input_tokens: 0,
							cache_read_input_tokens: 2_000,
							output_tokens: 500,
							service_tier: "standard",
							inference_geo: "global",
							speed: "standard",
						},
					},
				})}\n`,
			);
			await writeFile(
				join(workflowDir, "agent-wf99.jsonl"),
				`${JSON.stringify({
					type: "assistant",
					timestamp: new Date(start - 1_000).toISOString(),
					message: {
						id: "msg_claude_wf",
						model: "claude-sonnet-5-6",
						role: "assistant",
						content: [{ type: "text", text: "wf" }],
						usage: {
							input_tokens: 2_000,
							cache_creation_input_tokens: 0,
							cache_read_input_tokens: 0,
							output_tokens: 1_000,
							service_tier: "standard",
							inference_geo: "global",
							speed: "standard",
						},
					},
				})}\n`,
			);

			const claudeCard = {
				id: "cl777",
				title: "Claude 兜底与嵌套子代理",
				prompt: "claude",
				createdAt: start - 10_000,
				updatedAt: start,
				baseRef: "main",
				startInPlanMode: false,
			};
			await saveWorkspaceState(repository.repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: {
					columns: [
						{ id: "backlog", title: "Backlog", cards: [] },
						{ id: "in_progress", title: "In Progress", cards: [claudeCard] },
						{ id: "review", title: "Review", cards: [] },
						{ id: "validation", title: "Validation", cards: [] },
						{ id: "trash", title: "Done", cards: [] },
					],
				},
				sessions: {
					[claudeCard.id]: runtimeTaskSessionSummarySchema.parse({
						taskId: claudeCard.id,
						workspacePath: repository.repositoryPath,
						state: "idle",
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
						agentId: "claude",
						pid: null,
						startedAt: start,
						updatedAt: start,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "claude",
							nativeSessionId: claudeSessionId,
							transcriptPath: null,
							observedAt: start,
						},
					}),
				},
			});
			const workspace = await loadWorkspaceContext(repository.repositoryPath);
			const capture = activateKanbanRuntimeInterWorkUnitRelationLedgerLiveCapture();
			await capture.eagerBoardStateBaselineEstablishmentForEveryIndexedWorkspaceCompletion;
			const storageFilePath = join(
				fixture.isolatedHomeDirectoryPath,
				"daily-work-progress-statistics",
				"statistics.json",
			);
			const service = createDailyWorkProgressStatisticsService({
				storageFilePath,
				collect: createDailyWorkProgressStatisticsCollector(),
				warn: () => {},
			});
			try {
				const request = {
					workspaceId: workspace.workspaceId,
					dateKey: formatDailyWorkProgressWorkDate(
						start,
						"UTC",
						DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY,
					),
					timeZone: "UTC",
				};
				const tokens = await service.getTokenUsageSummary(request);
				expect(tokens.status).toBe("ready");
				expect(tokens.today).toMatchObject({ totalTokens: 6_500, requestCount: 2, unpricedTokens: 0 });
				expect(tokens.today.estimatedCostUsd).toBeGreaterThan(0);
				expect(tokens.unpricedModelIds).toEqual([]);
			} finally {
				await service.close();
				await capture.deactivate();
				registerWorkspaceBoardPersistenceFunnelTaskMutationEventCapture(null);
			}
		} finally {
			vi.unstubAllEnvs();
			fixture.cleanup();
		}
	},
);
