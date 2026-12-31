import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RuntimeTaskSessionSummary, runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import { isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId } from "../../../src/core/peer-kanban-instance-ingress-procedure-classification";
import { formatUtcDayStamp } from "../../../src/diagnostics/retained-append-only-file-segments";
import {
	DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR,
	getDiagnosticEventJournalActiveFilePath,
	waitForPendingDiagnosticEventJournalWrites,
} from "../../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { recordTaskInterruptionFailureMessage } from "../../../src/terminal/task-interruption-journal";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createRuntimeApi } from "../../../src/trpc/runtime-api";
import { createTempDir } from "../../utilities/temp-dir";

const { snapshot, archive } = vi.hoisted(() => ({ snapshot: vi.fn(), archive: vi.fn() }));
vi.mock("../../../src/state/duplicate-project-consolidation-status", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	listCompletedDuplicateProjectConsolidationSourceWorkspaceIdsMergedInto: async () => ["merged-project"],
}));
vi.mock("../../../src/state/workspace-state", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	loadPersistedWorkspaceStateById: snapshot,
}));
vi.mock("../../../src/task-incident-event-archive/task-incident-event-archive", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getTaskIncidentEventArchive: () => ({ list: archive }),
}));

const workspaceScope = { workspaceId: "test-owner", workspacePath: "/tmp/test-owner" };
const request = {
	taskId: "abcde",
	createdAt: 100,
	conversationSessionId: "abcde",
	runtimeSessionIncarnationId: "this-process",
	turnSequence: 3,
};
const at = Date.now() - 10_000;
const entry = {
	taskId: request.conversationSessionId,
	runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
	workspaceId: workspaceScope.workspaceId,
	recordedAtIso: new Date(at).toISOString(),
	exitCode: 1,
};
const journal = "task-session-abnormal-exit";
const host = "codex-app-server-abnormal-exit-stderr-tail";

function summary(overrides: Partial<RuntimeTaskSessionSummary> = {}) {
	return runtimeTaskSessionSummarySchema.parse({
		taskId: request.taskId,
		agentId: "codex",
		turnOwner: "user",
		liveness: "exited",
		userTurnKind: "error",
		pid: null,
		startedAt: at - 60_000,
		sessionTransport: "pty_terminal",
		updatedAt: at + 1000,
		lastOutputAt: at - 1,
		workspacePath: null,
		exitCode: 1,
		reviewReason: "error",
		runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
		agentResponseGenerationTurnSequence: request.turnSequence,
		agentResponseGenerationTurnStarted: { turnSequence: request.turnSequence, startedAt: at - 2000 },
		...overrides,
	});
}

function state(session = summary(), mainTaskConversationSessionId = request.conversationSessionId) {
	return {
		board: {
			columns: [
				{
					id: "review",
					cards: [{ id: request.taskId, createdAt: request.createdAt, mainTaskConversationSessionId }],
				},
			],
		},
		sessions: { [request.conversationSessionId]: session },
	};
}

const manager = vi.fn();
const live = vi.fn();
function caller() {
	const runtimeApi = createRuntimeApi({
		getScopedTerminalManager: manager,
		getScopedAcpTaskSessionService: manager,
		peekScopedTerminalManager: () => ({ getSummary: live }),
	} as never);
	return runtimeAppRouter.createCaller({
		requestedWorkspaceId: workspaceScope.workspaceId,
		workspaceScope,
		peerKanbanInstanceAccessorPrincipal: {
			grantId: "test",
			permissionLevel: "read",
			accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			accessorDisplayName: "reader",
		},
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
		},
		runtimeApi,
	} as unknown as RuntimeTrpcContext).runtime;
}

async function records(channel: typeof journal | typeof host, ...rows: Record<string, unknown>[]) {
	const path = getDiagnosticEventJournalActiveFilePath(channel);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${rows.map((row) => JSON.stringify({ ...entry, ...row })).join("\n")}\n{`);
}

describe("中断详情的归属与按需取证", () => {
	let dir: ReturnType<typeof createTempDir>;
	beforeEach(() => {
		dir = createTempDir("kanban-interruption-details-");
		vi.stubEnv(DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR, dir.path);
		snapshot.mockReset().mockResolvedValue(state());
		archive.mockReset().mockResolvedValue({ entries: [] });
		live.mockReset();
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		dir.cleanup();
		expect(manager).not.toHaveBeenCalled();
	});
	it("允许 read 档查询，按同次退出细化存量路由错误，拒绝混入侧会话、其他项目、旧进程与上轮记录", async () => {
		expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId("runtime.getTaskInterruptionDetails")).toBe(
			true,
		);
		const line = "Error: account/read failed: workspace routing discovery timed out (code -32603)";
		const wrong = { terminalTailText: "Error: other" };
		await records(
			journal,
			{ terminalTailText: `private prompt\n^[[<35;1;24M${line}`, signal: 0, socketPath: "not-public" },
			{ ...wrong, taskId: "side" },
			{ ...wrong, workspaceId: "other" },
			{ ...wrong, runtimeSessionIncarnationId: "old" },
			{ ...wrong, recordedAtIso: new Date(at - 3000).toISOString() },
		);
		const result = await caller().getTaskInterruptionDetails(request);
		expect(result).toMatchObject({
			raw: line,
			observedAtMs: at,
			exitCode: 1,
			label: "路由超时",
			signal: null,
			truncated: false,
			source: "终端退出记录",
		});
		expect(JSON.stringify(result)).not.toMatch(/private prompt|not-public/);
	});
	it("重复 account/read 前缀的工作区路由失败单列显示", async () => {
		const raw = "Error: account/read failed: account/read failed: workspace routing discovery failed (code -32603)";
		await records(journal, { terminalTailText: raw });
		expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({ raw, label: "路由失败" });
	});
	it("从原生宿主读取恢复超时，无正文时保留真实退出时间，跳过侧会话的时间", async () => {
		await records(host, {
			conversationSessionId: request.taskId,
			hostFailureMessage: "原生实时查询超时：thread/resume",
		});
		const client = caller();
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			label: "恢复超时",
			raw: "原生实时查询超时：thread/resume",
			source: "Codex 原生控制宿主",
		});
		await records(host, { conversationSessionId: "other", hostFailureMessage: "原生实时查询超时：thread/resume" });
		const event = { ...request, kind: "session_process_exited_nonzero", code: "1", occurredAt: at };
		archive.mockResolvedValue({
			entries: [{ ...event, conversationSessionId: "side", occurredAt: at + 100 }, event],
		});
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			raw: null,
			observedAtMs: at,
			exitCode: 1,
			unavailableReason: expect.any(String),
		});
	});
	it("剥离凭据及控制符再截断，无可靠原文时不透传终端", async () => {
		const client = caller();
		const exampleValue = "x".repeat(24);
		await records(journal, {
			terminalTailText: `Error: \u001b[31mfailed\u001b[0m Bearer ${exampleValue} ${"X".repeat(1500)}`,
		});
		const result = await client.getTaskInterruptionDetails(request);
		expect(result.raw).toHaveLength(1024);
		expect(result.truncated).toBe(true);
		expect(result.raw).toContain("Bearer [REDACTED]");
		expect(result.raw).not.toContain(exampleValue);
		expect(result.raw).not.toContain("[31m");
		await records(journal, {
			terminalTailText: "$ echo 'Error: from the prompt'\nError: reached quota, resets at 12:00",
		});
		expect((await client.getTaskInterruptionDetails(request)).raw).toBeNull();
		await records(journal, { terminalTailText: "Error: earlier line\nready>" });
		expect((await client.getTaskInterruptionDetails(request)).raw).toBeNull();
	});
	it("仅为启动窗口内、无当前代有效活动的存量 PTY 补充秒退说明，排除信号中断", async () => {
		const client = caller();
		live.mockReturnValue(summary({ startedAt: at - 387 }));
		await records(journal, { terminalTailText: "" });
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			label: "启动后秒退",
			observedAtMs: at,
			exitCode: 1,
			raw: null,
		});
		live.mockReturnValue(
			summary({
				startedAt: at - 387,
				agentNativeConversationSessionIdentity: {
					nativeSessionId: "active",
					transcriptPath: null,
					sourceAgentId: "codex",
					observedAt: at - 50,
				},
			}),
		);
		expect((await client.getTaskInterruptionDetails(request)).label).toBe("异常退出 · 1");
		live.mockReturnValue(
			summary({
				startedAt: at - 387,
				exitCode: 143,
				userTurnKind: "interrupted",
				liveness: "interrupted",
				reviewReason: "interrupted",
			}),
		);
		archive.mockResolvedValue({
			entries: [{ ...request, kind: "session_process_exited_nonzero", code: "143", occurredAt: at }],
		});
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			label: "中断",
			exitCode: 143,
			observedAtMs: at,
			raw: null,
		});
	});
	it("旧提示只认同一退出码、可归类的错误，有原始日志时优先取日志", async () => {
		const warningMessage =
			"会话启动后立即异常退出（退出码 1），已停止自动重启以保留上方报错。最后一次退出前的输出：「4M^[[<35;1;24MError: account/read failed: workspace routing discovery timed out」。";
		live.mockReturnValue(summary({ warningMessage }));
		const client = caller();
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			label: "路由超时",
			raw: "Error: account/read failed: workspace routing discovery timed out",
		});
		live.mockReturnValue(summary({ warningMessage, exitCode: 2 }));
		expect((await client.getTaskInterruptionDetails(request)).raw).toBeNull();
		live.mockReturnValue(summary());
		const line = "Kanban 原生控制宿主失败：原生实时查询超时：thread/resume";
		await records(journal, { terminalTailText: line });
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({ label: "恢复超时", raw: line });
	});
	it("同代回收失败显示清理结果，不用回收前的错误覆盖", async () => {
		const failureReason = "SIGKILL 后仍有 2 个后代进程存活";
		live.mockReturnValue(
			summary({
				startedAt: 110,
				agentResponseGenerationTurnStarted: { startedAt: 110, turnSequence: request.turnSequence },
				exitCode: 143,
				sessionTransport: "pty_terminal",
				agentSessionRuntimeReclamationOutcome: {
					runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
					sessionTransport: "pty_terminal",
					reclamationTrigger: "response_generation_grace_period_expired",
					attemptedAt: 200,
					completedAt: 300,
					rootProcessExitConfirmed: true,
					descendantProcessesExitConfirmed: false,
					survivingDescendantPids: [2, 3],
					usedForcefulEscalation: true,
					releasedResources: ["pty"],
					failureReason,
					nextRetryAt: null,
				},
			}),
		);
		expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({
			label: "回收异常",
			raw: failureReason,
			observedAtMs: 300,
			explanation: expect.stringContaining("残留 PID 2、3"),
		});
		expect(archive).not.toHaveBeenCalled();
	});
	it("旧版空闲回收展示结果，交棒证据不足时说明缺项，不误报原文缺失", async () => {
		const idle = summary({
			startedAt: 110,
			exitCode: 143,
			agentResponseGenerationTurnStarted: { turnSequence: 3, startedAt: 111 },
			currentAgentProcessUserTurnIdleRetentionStarted: {
				stoppedAt: 120,
				turnSequence: 3,
				signalConfidence: "harness_turn_complete",
			},
			agentSessionRuntimeReclamationOutcome: {
				runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
				sessionTransport: "pty_terminal",
				reclamationTrigger: "response_generation_grace_period_expired",
				attemptedAt: 200,
				completedAt: 300,
				rootProcessExitConfirmed: true,
				descendantProcessesExitConfirmed: true,
				survivingDescendantPids: [],
				usedForcefulEscalation: true,
				releasedResources: ["pty"],
				failureReason: null,
				nextRetryAt: null,
			},
		});
		const client = caller();
		live.mockReturnValue(idle);
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			label: "回收待核实",
			explanation: expect.stringContaining("缺少本轮完成交棒"),
			unavailableReason: null,
			source: "进程回收记录",
		});
		const handedOff = summary({
			...idle,
			lastAgentConversationUserHandoffObservation: {
				turnSequence: 3,
				signalConfidence: "harness_turn_complete",
				observedAtMs: 120,
			},
		});
		live.mockReturnValue(handedOff);
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			label: "已回收",
			explanation: expect.stringContaining("根进程已退出，后代进程已退出"),
			unavailableReason: null,
		});
		const recovery = idle.agentSessionRuntimeReclamationOutcome;
		if (!recovery) throw new Error("Missing recovery fixture");
		live.mockReturnValue({
			...handedOff,
			currentAgentProcessUserTurnIdleRetentionStarted: {
				stoppedAt: 120,
				turnSequence: 3,
				signalConfidence: "structured_user_turn",
			},
			agentTurnFailureReportedByHarness: {
				failureType: "server_error",
				turnSequence: 3,
				runtimeSessionIncarnationId: "earlier-process",
				observedAtMs: 130,
			},
			agentSessionRuntimeReclamationOutcome: { ...recovery, completedAt: Date.parse("2026-12-16T00:00:00Z") },
			activeBackgroundWork: {
				runningTaskCount: 1,
				runningSubagentCount: 0,
				pendingInputCount: 0,
				inFlightToolCallCount: 0,
				hasLiveShellToolProcess: false,
			},
		});
		const uncertain = await client.getTaskInterruptionDetails(request);
		expect(uncertain.label).toBe("回收待核实");
		expect(uncertain.explanation).toContain("空闲信号不足");
		expect(uncertain.explanation).toContain("交棒后本轮又有失败记录");
		expect(uncertain.explanation).toContain("回收完成时间");
		expect(uncertain.explanation).toContain("仍有后台活动记录");
		live.mockReturnValue(
			summary({
				userTurnKind: "review",
				reviewReason: "hook",
				exitCode: null,
				sessionTransport: "acp_stdio_subprocess",
				agentSessionRuntimeReclamationOutcome: {
					...recovery,
					sessionTransport: "acp_stdio_subprocess",
					reclamationTrigger: "park_abandoned",
					attemptedAt: at - 100,
					completedAt: at,
					descendantProcessesExitConfirmed: false,
					survivingDescendantPids: [45],
					failureReason: "无法清理进程\nSIGKILL 后仍有 1 个后代进程存活",
				},
			}),
		);
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			label: "回收异常",
			phase: "后台等待回收",
			explanation: expect.stringContaining("残留 PID 45"),
			raw: "无法清理进程\nSIGKILL 后仍有 1 个后代进程存活",
		});
	});
	it("没有已加载会话的项目对无主 agent 回合给出失联解释，不采用退出记录", async () => {
		snapshot.mockResolvedValue(
			state(
				summary({
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: null,
					reviewReason: null,
					exitCode: null,
				}),
			),
		);
		expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({
			label: "运行时失联",
			observedAtMs: null,
			raw: null,
		});
	});
	it("启动失败无新进程或仍保留旧进程代号时，严格核对失败时间与回合，不能借用旧进程原文", async () => {
		const client = caller();
		for (const id of [null, request.runtimeSessionIncarnationId]) {
			const current = { ...request, runtimeSessionIncarnationId: id, observedAtMs: at };
			live.mockReturnValue(
				summary({
					liveness: "failed",
					exitCode: null,
					runtimeSessionIncarnationId: id,
					interruptionEvidence: {
						runtimeSessionIncarnationId: id,
						turnSequence: 3,
						observedAtMs: at,
						kind: "startup_failed",
					},
				}),
			);
			const record = {
				runtimeSessionIncarnationId: id,
				turnSequence: 3,
				observedAtMs: at,
				exitCode: null,
				failureMessage: "spawn codex ENOENT\nat launch (cli.ts:8:4)",
			};
			await records(
				journal,
				{ ...record, observedAtMs: at - 100 },
				{ ...record, turnSequence: 2 },
				{ terminalTailText: "Error: earlier request" },
			);
			expect((await client.getTaskInterruptionDetails(current)).raw).toBeNull();
			await records(journal, record);
			expect(await client.getTaskInterruptionDetails(current)).toMatchObject({
				raw: record.failureMessage,
				source: "会话失败记录",
			});
			await expect(client.getTaskInterruptionDetails({ ...current, observedAtMs: at - 1 })).rejects.toMatchObject({
				code: "CONFLICT",
			});
		}
	});
	it("活进程回合失败保留多行错误，ACP 被信号终止时读取 stderr 和信号", async () => {
		const client = caller();
		const evidence = {
			runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
			turnSequence: 3,
			observedAtMs: at,
		};
		live.mockReturnValue(
			summary({ liveness: "live", exitCode: null, interruptionEvidence: { ...evidence, kind: "turn_failed" } }),
		);
		await records(journal, {
			...evidence,
			exitCode: null,
			failureMessage: "session/prompt failed\nError: Prompt is too long",
		});
		expect((await client.getTaskInterruptionDetails(request)).raw).toBe(
			"session/prompt failed\nError: Prompt is too long",
		);
		live.mockReturnValue(
			summary({
				exitCode: null,
				agentId: "omp",
				sessionTransport: "acp_stdio_subprocess",
				interruptionEvidence: { ...evidence, kind: "process_exit" },
			}),
		);
		await records(journal, {
			exitCode: null,
			sessionTransport: "acp_stdio_subprocess",
			signal: "SIGKILL",
			stderrTailText: "FATAL: connection lost",
		});
		expect(await client.getTaskInterruptionDetails(request)).toMatchObject({
			signal: "SIGKILL",
			raw: "FATAL: connection lost",
			source: "ACP 标准错误",
		});
	});
	it("Codex 对话无退出码时仍能按本代信号提取标准错误", async () => {
		live.mockReturnValue(
			summary({
				agentId: "codex",
				sessionTransport: "codex_app_server_subprocess",
				exitCode: null,
				interruptionEvidence: {
					runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
					turnSequence: 3,
					observedAtMs: at,
					kind: "process_exit",
				},
			}),
		);
		await records(journal, {
			sessionTransport: "codex_app_server_subprocess",
			exitCode: null,
			signal: "SIGTERM",
			stderrTailText: "Error: connection lost",
		});
		expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({
			signal: "SIGTERM",
			raw: "Error: connection lost",
			source: "Codex 对话 标准错误",
		});
	});

	it("拒绝把结构化请求和未知凭据头写入失败记录，也不返回旧日志里的这些字段", async () => {
		const client = caller();
		const evidence = {
			runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
			turnSequence: 3,
			observedAtMs: at,
			kind: "turn_failed" as const,
		};
		const session = summary({ liveness: "live", exitCode: null, interruptionEvidence: evidence });
		live.mockReturnValue(session);
		const rejected = [
			'session/prompt failed\nRequest body: {"messages":[{"role":"user","content":"PRIVATE TASK"}]}',
			"X-Access-Key: internal-value",
			"Error: X-Other-Header: internal-value",
			'Error: {"custom":["PRIVATE TASK"]}',
			"Error: failed\nPRIVATE TASK",
			"Error: failed\nRequest body: PRIVATE TASK",
		];
		for (const message of [...rejected, "Error: connection timeout"]) {
			recordTaskInterruptionFailureMessage(workspaceScope.workspaceId, session, message);
		}
		await waitForPendingDiagnosticEventJournalWrites();
		const persisted = await readFile(getDiagnosticEventJournalActiveFilePath(journal), "utf8");
		expect(persisted).toContain("Error: connection timeout");
		expect(persisted).not.toMatch(/PRIVATE TASK|internal-value/u);
		for (const failureMessage of rejected) {
			await records(journal, { ...evidence, exitCode: null, failureMessage });
			expect((await client.getTaskInterruptionDetails(request)).raw).toBeNull();
		}
	});
	it("退出前明确没有失败时，读取退出行即停止，不借用同一毫秒的其他失败", async () => {
		const evidence = {
			runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
			turnSequence: 3,
			observedAtMs: at,
			kind: "connection_lost" as const,
		};
		live.mockReturnValue(summary({ interruptionEvidence: evidence }));
		await records(
			journal,
			{ observedAtMs: at, priorInterruptionObservedAtMs: null, terminalTailText: "Error: connection lost" },
			{ ...evidence, exitCode: null, failureMessage: "Error: unrelated failure" },
		);
		expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({
			raw: "Error: connection lost",
			source: "终端退出记录",
		});
	});
	it("同一回合先失败再退出，任一日志顺序都保留失败原文和实际退出信号", async () => {
		const evidence = {
			runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
			turnSequence: 3,
			observedAtMs: at,
			kind: "connection_timeout" as const,
		};
		live.mockReturnValue(
			summary({
				agentId: "omp",
				exitCode: null,
				sessionTransport: "acp_stdio_subprocess",
				interruptionEvidence: evidence,
			}),
		);
		const failure = { ...evidence, exitCode: null, failureMessage: "Error: connection timeout" };
		const exit = {
			exitCode: null,
			sessionTransport: "acp_stdio_subprocess",
			signal: "SIGTERM",
			stderrTailText: "Error: pipe closed",
		};
		for (const rows of [
			[failure, exit],
			[exit, failure],
			[{ ...exit, priorInterruptionObservedAtMs: at }, failure],
			[failure, { ...exit, priorInterruptionObservedAtMs: null }],
		]) {
			await records(journal, ...rows);
			expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({
				raw: failure.failureMessage,
				signal: "SIGTERM",
				observedAtMs: at,
			});
		}
	});
	it("续跑终止后恢复的失败时间早于 PTY 退出，退出行不能截断本轮失败证据", async () => {
		const evidence = {
			runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
			turnSequence: 3,
			observedAtMs: at,
			kind: "connection_lost" as const,
		};
		live.mockReturnValue(summary({ interruptionEvidence: evidence }));
		await records(
			journal,
			{ observedAtMs: at + 50, priorInterruptionObservedAtMs: null, terminalTailText: "Error: exit", signal: 9 },
			{ ...evidence, exitCode: null, failureMessage: "Error: connection lost" },
		);
		expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({
			raw: "Error: connection lost",
			signal: "9",
			observedAtMs: at,
		});
	});
	it("允许已知技术错误名和栈帧，不放行凭据、配额、用户输入或无界终端历史", async () => {
		const client = caller();
		for (const raw of [
			"Error: Authorization failed",
			"No previous chats found.",
			"TypeError: invalid argument\nat read (app.ts:1:1)\nNode.js v22.23.4",
			"APIError: bad request",
			"panic: abort",
		]) {
			await records(journal, { terminalTailText: `unrelated conversation\n${raw}\n╰──────╯\n❯` });
			expect((await client.getTaskInterruptionDetails(request)).raw).toBe(raw);
		}
		for (const raw of [
			"Error: Authorization: Bearer secret",
			"Error: Cookie: session=secret",
			"Error: prompt: private",
			"Error: quota resets at 13:00",
			"Error: earlier message\nnew input",
		]) {
			await records(journal, { terminalTailText: raw });
			expect((await client.getTaskInterruptionDetails(request)).raw).toBeNull();
		}
		await records(host, {
			conversationSessionId: request.conversationSessionId,
			hostFailureMessage: "account/read failed: workspace routing discovery failed (code -32603)",
		});
		expect((await client.getTaskInterruptionDetails(request)).raw).toBe(
			"account/read failed: workspace routing discovery failed (code -32603)",
		);
	});
	it("按卡片时间定位已合并项目的旧分片开头，再兼容平铺轮转文件", async () => {
		const client = caller();
		const oldAt = at - 8 * 86_400_000;
		live.mockReturnValue(
			summary({ startedAt: oldAt - 60_000, lastOutputAt: oldAt - 10, agentResponseGenerationTurnStarted: null }),
		);
		const folder = join(dir.path, journal);
		await mkdir(folder, { recursive: true });
		const raw = "Error: old merged project";
		const row = {
			...entry,
			workspaceId: "merged-project",
			recordedAtIso: new Date(oldAt).toISOString(),
			terminalTailText: raw,
		};
		const path = join(folder, `${formatUtcDayStamp(oldAt)}.jsonl`);
		await writeFile(path, `${JSON.stringify(row)}\n${"x".repeat(300_000)}\n`);
		for (let n = 1; n < 7; n++)
			await writeFile(join(folder, `${formatUtcDayStamp(oldAt + n * 86_400_000)}.jsonl`), "{}\n");
		expect((await client.getTaskInterruptionDetails(request)).raw).toBe(raw);
		await writeFile(path, "{}\n");
		await writeFile(join(dir.path, `${journal}.2.jsonl`), `${JSON.stringify(row)}\n`);
		expect((await client.getTaskInterruptionDetails(request)).raw).toBe(raw);
	});
	it("主会话交接、短号复用、运行代次或回合变化均拒绝，取证返回前再次核实", async () => {
		const client = caller();
		for (const patch of [
			{ createdAt: 99 },
			{ conversationSessionId: "side" },
			{ turnSequence: 2 },
			{ observedAtMs: at },
			{ runtimeSessionIncarnationId: "earlier" },
		]) {
			await expect(client.getTaskInterruptionDetails({ ...request, ...patch })).rejects.toMatchObject({
				code: "CONFLICT",
			});
		}
		expect(archive).not.toHaveBeenCalled();
		snapshot.mockResolvedValueOnce(state()).mockResolvedValueOnce(state(summary(), "handover"));
		await expect(client.getTaskInterruptionDetails(request)).rejects.toMatchObject({ code: "CONFLICT" });
		live.mockReturnValue(summary({ runtimeSessionIncarnationId: "another" }));
		await expect(client.getTaskInterruptionDetails(request)).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("同回合触限只显示 harness 失败类型，不读退出日志或暴露恢复时间", async () => {
		live.mockReturnValue(
			summary({
				agentTurnFailureReportedByHarness: {
					failureType: "rate_limit",
					observedAtMs: at,
					turnSequence: request.turnSequence,
					runtimeSessionIncarnationId: request.runtimeSessionIncarnationId,
				},
			}),
		);
		expect(await caller().getTaskInterruptionDetails(request)).toMatchObject({
			label: "触限",
			raw: "rate_limit",
			observedAtMs: at,
		});
		expect(archive).not.toHaveBeenCalled();
	});
});
