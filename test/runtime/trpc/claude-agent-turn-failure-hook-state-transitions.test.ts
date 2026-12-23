// Claude 因触限、5xx、断网、登录或账单错误停下时只发 StopFailure。这里用真实会话管理器走完 hook → 状态 → 通知。
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAgentWaitingToSelfResumeAfterUsageLimit } from "../../../src/core/agent-turn-failure-reported-by-harness";
import {
	type RuntimeHookIngestRequest,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core/api-contract";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createHooksApi } from "../../../src/trpc/hooks-api";
import { createTempDir } from "../../utilities/temp-dir";

const TASK_ID = "isolated-claude-failure-task";
const TRANSCRIPT_PATH = "/isolated/claude-transcript.jsonl";
const managers: TerminalSessionManager[] = [];
const temporaryDirectories: ReturnType<typeof createTempDir>[] = [];
afterEach(() => {
	for (const manager of managers.splice(0)) manager.dispose();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	for (const directory of temporaryDirectories.splice(0)) directory.cleanup();
});

function createManager(writeTerminalInput = vi.fn()) {
	const manager = new TerminalSessionManager({
		hostedTerminalPtyProcessSpawner: {
			async spawnHostedTerminalPtyProcess() {
				return {
					pid: 45678,
					write: writeTerminalInput,
					resize: vi.fn(),
					pause: vi.fn(),
					resume: vi.fn(),
					stop: vi.fn(),
					hasExited: () => false,
					wasInterrupted: () => false,
					publishTerminalSessionAdoptionRecordForRuntimeRestart: vi.fn(),
				};
			},
		},
	});
	managers.push(manager);
	return manager;
}

async function createWorkingClaudeSession() {
	vi.useFakeTimers({ toFake: ["Date"] });
	const directory = createTempDir("claude-failure-hook-runtime-");
	temporaryDirectories.push(directory);
	vi.stubEnv("HOME", directory.path);
	const writeTerminalInput = vi.fn();
	const manager = createManager(writeTerminalInput);
	await manager.startTaskSession({
		taskId: TASK_ID,
		agentId: "claude",
		binary: "claude",
		args: [],
		cwd: directory.path,
		prompt: "验证真实模型回合中的失败状态迁移。",
	});
	const summary = () => {
		const current = manager.getSummary(TASK_ID);
		if (!current) throw new Error("缺少隔离会话摘要");
		return current;
	};
	manager.applyAgentNativeConversationSessionIdentity(TASK_ID, {
		sourceAgentId: "claude",
		nativeSessionId: "00000000-0000-4000-8000-000000000001",
		transcriptPath: TRANSCRIPT_PATH,
		observedAt: Date.now(),
	});
	writeTerminalInput.mockClear();
	const broadcastTaskReadyForReview = vi.fn();
	// 运行时为每个请求新建一个 hooksApi；这里照做，存在实例里的状态才会像线上一样丢掉。
	const createApiForOneRequest = () =>
		createHooksApi({
			getWorkspacePathById: () => directory.path,
			ensureTerminalManagerForWorkspace: async () => manager,
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
			captureTaskTurnCheckpoint: async () => {
				throw new Error("隔离测试不捕获 Git checkpoint");
			},
		});
	let deliverySequence = 0;
	const ingest = async (
		event: RuntimeHookIngestRequest["event"],
		hookEventName: string,
		request: Partial<RuntimeHookIngestRequest> = {},
	) => {
		vi.setSystemTime(Date.now() + 1_000);
		return await createApiForOneRequest().ingest({
			workspaceId: "isolated-claude-workspace",
			taskId: TASK_ID,
			event,
			hookEventCapturedAtEpochMs: Date.now(),
			hookEventDeliveryIdempotencyKey: `isolated-claude-hook-${++deliverySequence}`,
			...request,
			metadata: { source: "claude", hookEventName, ...request.metadata },
		});
	};
	return {
		manager,
		summary,
		writeTerminalInput,
		ingest,
		fail: async (failureType: string, request: Partial<RuntimeHookIngestRequest> = {}) =>
			await ingest("to_review", "StopFailure", {
				agentTurnFailureTypeReportedByHarness: failureType,
				...request,
			}),
		submitPrompt: async () => await ingest("to_in_progress", "UserPromptSubmit"),
		// 后台任务做完，Claude 自己把完成通知当作一条输入，立刻开始新的一轮。
		wakeByBackgroundTask: async () =>
			await ingest("to_in_progress", "UserPromptSubmit", {
				submittedPromptText:
					"<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>",
			}),
		stop: async () => await ingest("to_review", "Stop"),
		resumeNotice: async (request: Partial<RuntimeHookIngestRequest> = {}) =>
			await ingest("to_in_progress", "Notification", {
				...request,
				metadata: { source: "claude", hookEventName: "Notification", notificationType: "quota_auto_resume_fired" },
			}),
		notifiedKinds: () => broadcastTaskReadyForReview.mock.calls.map((call) => call[2]),
	};
}

const AGENT_TURN = { turnOwner: "agent", liveness: "live", userTurnKind: null } as const;
const ERROR_TURN = { turnOwner: "user", liveness: "live", userTurnKind: "error" } as const;
const REVIEW_TURN = { turnOwner: "user", liveness: "live", userTurnKind: "review" } as const;

describe("Claude 的 StopFailure", () => {
	it("旧版本留下的网络恢复记录随之取消并撤下，看板不再替它续跑", async () => {
		const runtime = await createWorkingClaudeSession();
		// 现在的看板不再为 Claude 登记网络恢复；这里造一条旧版本留下、重启后读回的记录。
		(
			runtime.manager as unknown as {
				getAutomaticFailureContinuationCoordinator(taskId: string): {
					observeFailure(reason: "connection"): void;
				};
			}
		)
			.getAutomaticFailureContinuationCoordinator(TASK_ID)
			.observeFailure("connection");
		expect(runtime.summary().automaticAgentFailureContinuation?.phase).toBe("waiting_backoff");
		await runtime.fail("server_error");
		expect(runtime.summary()).toMatchObject(ERROR_TURN);
		expect(runtime.summary().automaticAgentFailureContinuation).toBeNull();
		expect(runtime.writeTerminalInput).not.toHaveBeenCalled();
	});

	it.each(["rate_limit", "server_error", "authentication_failed", "billing_error"])(
		"%s：会话显示出错并记下类型，通知一次，看板不往终端写任何东西",
		async (failureType) => {
			const runtime = await createWorkingClaudeSession();
			const turnSequence = runtime.summary().agentResponseGenerationTurnSequence ?? 0;
			expect(await runtime.fail(failureType)).toMatchObject({ ok: true });
			expect(runtime.summary()).toMatchObject({
				...ERROR_TURN,
				reviewReason: "hook",
				agentTurnFailureReportedByHarness: {
					failureType,
					observedAtMs: Date.now(),
					runtimeSessionIncarnationId: runtime.summary().runtimeSessionIncarnationId,
					turnSequence,
				},
			});
			expect(runtime.summary().automaticAgentFailureContinuation ?? null).toBeNull();
			expect(runtime.notifiedKinds()).toEqual(["error"]);
			expect(runtime.writeTerminalInput).not.toHaveBeenCalled();
		},
	);

	it("旧版 hook 没带错误类型时仍显示出错，只是没有保护与暂扣的依据", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.ingest("to_review", "StopFailure");
		expect(runtime.summary()).toMatchObject(ERROR_TURN);
		expect(runtime.summary().agentTurnFailureReportedByHarness ?? null).toBeNull();
	});

	it("子代理触限不代表主会话停下", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit", { hookEventFiredInsideSubagentContext: true });
		expect(runtime.summary()).toMatchObject(AGENT_TURN);
		expect(runtime.summary().agentTurnFailureReportedByHarness ?? null).toBeNull();
		expect(runtime.notifiedKinds()).toEqual([]);
	});

	it("空闲自愈先误判成待审：随后到达的失败才是真实结局，照样记录", async () => {
		const runtime = await createWorkingClaudeSession();
		const turnSequence = runtime.summary().agentResponseGenerationTurnSequence ?? 0;
		runtime.manager.transitionToReview(TASK_ID, "idle_stall");
		expect(runtime.summary()).toMatchObject({ ...REVIEW_TURN, reviewReason: "idle_stall" });
		await runtime.fail("server_error");
		expect(runtime.summary()).toMatchObject({
			...ERROR_TURN,
			reviewReason: "hook",
			agentTurnFailureReportedByHarness: { failureType: "server_error" },
		});
		expect(runtime.summary().agentResponseGenerationTurnSequence).toBeGreaterThanOrEqual(turnSequence);
	});

	it("错误记录随持久摘要保留：看板重启后仍认得，仍在保护期内", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		const persisted = runtimeTaskSessionSummarySchema.parse(JSON.parse(JSON.stringify(runtime.summary())));
		expect(persisted.agentTurnFailureReportedByHarness).toEqual(runtime.summary().agentTurnFailureReportedByHarness);
		expect(isAgentWaitingToSelfResumeAfterUsageLimit(persisted, Date.now() + 2 * 60 * 60_000)).toBe(true);
	});

	it("换成别的 agent 启动后不再受原账号限额影响；同一 agent 重启则保留", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		const persisted = runtime.summary();
		const restartWith = async (agentId: "claude" | "droid"): Promise<RuntimeTaskSessionSummary | null> => {
			const manager = createManager();
			manager.hydrateFromRecord({ [TASK_ID]: persisted });
			await manager.startTaskSession({
				taskId: TASK_ID,
				agentId,
				binary: agentId,
				args: [],
				cwd: persisted.workspacePath ?? "",
				prompt: "",
			});
			return manager.getSummary(TASK_ID);
		};
		expect((await restartWith("claude"))?.agentTurnFailureReportedByHarness).toMatchObject({
			failureType: "rate_limit",
		});
		expect((await restartWith("droid"))?.agentTurnFailureReportedByHarness ?? null).toBeNull();
	});
});

describe("触限后重新启动没成功", () => {
	it("错误改为启动失败，不再沿用上一轮的触限", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: {
				spawnHostedTerminalPtyProcess: async () => {
					throw new Error("spawn /isolated/agent ENOENT");
				},
			},
		});
		managers.push(manager);
		manager.hydrateFromRecord({ [TASK_ID]: runtime.summary() });
		await expect(
			manager.startTaskSession({
				taskId: TASK_ID,
				agentId: "claude",
				binary: "/isolated/agent",
				args: [],
				cwd: runtime.summary().workspacePath ?? "",
				prompt: "",
			}),
		).rejects.toThrow();
		expect(manager.getSummary(TASK_ID)).toMatchObject({
			liveness: "failed",
			agentTurnFailureReportedByHarness: null,
		});
	});
});

describe("迟到或不属于本次的信号", () => {
	it("上一个进程或上一轮补送来的 StopFailure 整条忽略：不改状态、不通知", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.submitPrompt();
		const latestSubmissionAtMs = Date.now();
		await runtime.fail("rate_limit", { hookEventCapturedAtEpochMs: latestSubmissionAtMs - 500 });
		await runtime.fail("rate_limit", { hookEventCapturedAtEpochMs: (runtime.summary().startedAt ?? 0) - 1 });
		await runtime.fail("rate_limit", { hookRuntimeSessionIncarnationId: "00000000-0000-4000-8000-00000000dead" });
		expect(runtime.summary()).toMatchObject(AGENT_TURN);
		expect(runtime.summary().agentTurnFailureReportedByHarness ?? null).toBeNull();
		expect(runtime.notifiedKinds()).toEqual([]);

		await runtime.fail("rate_limit");
		expect(runtime.summary()).toMatchObject(ERROR_TURN);
	});

	it("后台任务唤醒的新一轮已经开始，上一轮补送来的 StopFailure 不把它翻成出错", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.submitPrompt();
		const firstTurnFailedAtMs = Date.now() + 1;
		await runtime.stop();
		await runtime.wakeByBackgroundTask();
		await runtime.fail("rate_limit", { hookEventCapturedAtEpochMs: firstTurnFailedAtMs });
		expect(runtime.summary()).toMatchObject(AGENT_TURN);
		expect(runtime.summary().agentTurnFailureReportedByHarness ?? null).toBeNull();
		expect(runtime.notifiedKinds()).toEqual(["review"]);
	});

	it("别的进程发来的失败或恢复通知：不改本会话的原生身份，也不结束触限等待", async () => {
		const runtime = await createWorkingClaudeSession();
		const anotherProcess = {
			hookRuntimeSessionIncarnationId: "00000000-0000-4000-8000-00000000dead",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude" as const,
				nativeSessionId: "00000000-0000-4000-8000-00000000beef",
				transcriptPath: "/isolated/another-transcript.jsonl",
				observedAt: Date.now() + 60_000,
			},
		};
		await runtime.fail("rate_limit", anotherProcess);
		expect(runtime.summary().agentNativeConversationSessionIdentity?.transcriptPath).toBe(TRANSCRIPT_PATH);

		await runtime.fail("rate_limit");
		await runtime.resumeNotice({ hookRuntimeSessionIncarnationId: anotherProcess.hookRuntimeSessionIncarnationId });
		expect(runtime.summary()).toMatchObject({
			...ERROR_TURN,
			agentTurnFailureReportedByHarness: { failureType: "rate_limit" },
		});
	});

	it("自动继续的通知迟到：会话已再次触限，或已因别的错误停下，都不翻回进行中", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		const firstResumeNoticeAtMs = Date.now() + 1;
		await runtime.submitPrompt();
		await runtime.fail("rate_limit");
		const secondFailure = runtime.summary().agentTurnFailureReportedByHarness;
		await runtime.resumeNotice({ hookEventCapturedAtEpochMs: firstResumeNoticeAtMs });
		expect(runtime.summary()).toMatchObject(ERROR_TURN);
		expect(runtime.summary().agentTurnFailureReportedByHarness).toEqual(secondFailure);

		await runtime.submitPrompt();
		await runtime.fail("authentication_failed");
		await runtime.resumeNotice();
		expect(runtime.summary()).toMatchObject({
			...ERROR_TURN,
			agentTurnFailureReportedByHarness: { failureType: "authentication_failed" },
		});
	});

	it("旧的自动续跑还没结束时触限：续跑到此为止，触限照样记下并受保护", async () => {
		const runtime = await createWorkingClaudeSession();
		const managerInternals = runtime.manager as unknown as {
			getAutomaticFailureContinuationCoordinator(taskId: string): { observeFailure(reason: "connection"): void };
		};
		managerInternals.getAutomaticFailureContinuationCoordinator(TASK_ID).observeFailure("connection");
		expect(runtime.summary().automaticAgentFailureContinuation?.phase).toBe("waiting_backoff");
		await runtime.fail("rate_limit");
		expect(runtime.summary()).toMatchObject({
			...ERROR_TURN,
			// 旧续跑记录撤下，不盖住「已达到使用上限」，也不再给出「重新开启恢复」。
			automaticAgentFailureContinuation: null,
			reviewReason: "hook",
			agentTurnFailureReportedByHarness: { failureType: "rate_limit" },
		});
		expect(isAgentWaitingToSelfResumeAfterUsageLimit(runtime.summary(), Date.now())).toBe(true);
		expect(runtime.writeTerminalInput).not.toHaveBeenCalled();
	});
});

describe("触限之后", () => {
	it("限额恢复、Claude 自己继续：回到进行中并清除错误，做完后照常通知", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		await runtime.submitPrompt();
		await runtime.resumeNotice();
		expect(runtime.summary()).toMatchObject(AGENT_TURN);
		expect(runtime.summary().agentTurnFailureReportedByHarness ?? null).toBeNull();
		await runtime.stop();
		expect(runtime.summary()).toMatchObject(REVIEW_TURN);
		expect(runtime.notifiedKinds()).toEqual(["error", "review"]);
	});

	it("恢复后的那一轮没用工具、完成信号先于恢复通知到达：错误照样清除，迟到的通知不把它翻回进行中", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		await runtime.submitPrompt();
		await runtime.stop();
		expect(runtime.summary()).toMatchObject(REVIEW_TURN);
		expect(runtime.summary().agentTurnFailureReportedByHarness ?? null).toBeNull();
		await runtime.resumeNotice();
		expect(runtime.summary()).toMatchObject(REVIEW_TURN);
		expect(runtime.notifiedKinds()).toEqual(["error", "review"]);
	});

	it("等待期间反复被唤醒又触限：状态始终如实，通知只响一次；正常完成过一轮后再触限会重新通知", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		const firstFailedAtMs = runtime.summary().agentTurnFailureReportedByHarness?.observedAtMs ?? 0;
		for (let attempt = 0; attempt < 3; attempt += 1) {
			await runtime.wakeByBackgroundTask();
			expect(runtime.summary()).toMatchObject(AGENT_TURN);
			expect(runtime.summary().agentTurnFailureReportedByHarness ?? null).toBeNull();
			await runtime.fail("rate_limit");
			expect(runtime.summary()).toMatchObject(ERROR_TURN);
		}
		expect(runtime.summary().agentTurnFailureReportedByHarness?.observedAtMs).toBeGreaterThan(firstFailedAtMs);
		expect(runtime.notifiedKinds()).toEqual(["error"]);

		await runtime.submitPrompt();
		await runtime.stop();
		await runtime.submitPrompt();
		await runtime.fail("rate_limit");
		expect(runtime.notifiedKinds()).toEqual(["error", "review", "error"]);
	});

	it("上一个看板进程已经通知过的触限，重启后再次被唤醒又触限，也不重复通知", async () => {
		const runtime = await createWorkingClaudeSession();
		// 只有会话摘要里的失败记录随重启留下；本进程没有处理过那次 StopFailure。
		runtime.manager.transitionToReview(TASK_ID, "hook", "error", undefined, "rate_limit");
		await runtime.wakeByBackgroundTask();
		expect(runtime.summary()).toMatchObject(AGENT_TURN);
		await runtime.fail("rate_limit");
		expect(runtime.summary()).toMatchObject(ERROR_TURN);
		expect(runtime.notifiedKinds()).toEqual([]);
	});

	it("换了新进程后第一次触限照常通知，不算上一个进程的那次", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		runtime.manager.hydrateFromRecord({
			[TASK_ID]: { ...runtime.summary(), runtimeSessionIncarnationId: "00000000-0000-4000-8000-0000000000b2" },
		});
		await runtime.wakeByBackgroundTask();
		await runtime.fail("rate_limit");
		expect(runtime.notifiedKinds()).toEqual(["error", "error"]);
	});

	it("换了一种错误要再通知：触限等待中登录失效，用户得去处理", async () => {
		const runtime = await createWorkingClaudeSession();
		await runtime.fail("rate_limit");
		await runtime.submitPrompt();
		await runtime.fail("authentication_failed");
		expect(runtime.notifiedKinds()).toEqual(["error", "error"]);
		expect(runtime.summary().agentTurnFailureReportedByHarness?.failureType).toBe("authentication_failed");
	});
});
