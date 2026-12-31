import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeClaudeProjectDirectoryName } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import { submittedPromptSha256 } from "../../../src/agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { doesSubmittedPromptTextMatchInitialLaunchPrompt } from "../../../src/backlog-task-start-readiness/backlog-task-initial-launch-receipt-reconciliation";
import { hasOriginalBacklogTaskLaunchOccurred } from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-launch-evidence";
import {
	type BacklogTaskStartReadinessOperation,
	writeBacklogTaskStartReadinessOperation,
} from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { observeBacklogTaskInitialLaunchReceipt } from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-service";
import { type RuntimeTaskSessionSummary, runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import { beginManagedTaskPromptDelivery } from "../../../src/state/managed-task-prompt-delivery-coordinator";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type {
	HostedTerminalPtyProcessSpawnRequest,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";

const DEFAULT_PROMPT = "请帮我修复 Antigravity 创建 Peer 会话触发 Backlog 门禁的问题";
const DEFAULT_LAUNCH_MS = 1_796_547_840_598;
const tempDirs: string[] = [];
const managersToDispose: TerminalSessionManager[] = [];

function createIsolatedHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "kanban-backlog-launch-receipt-"));
	tempDirs.push(dir);
	vi.stubEnv("HOME", dir);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(dir, "relation-ledger"));
	return dir;
}

function writeJsonl(path: string, records: unknown[]): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
	return path;
}

const agyTranscriptPath = (home: string, convId: string) =>
	join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript_full.jsonl");

const agyUserRecord = (stepIndex: number, epochMs: number, content: string) => ({
	step_index: stepIndex,
	source: "USER_EXPLICIT",
	type: "USER_INPUT",
	created_at: new Date(epochMs).toISOString(),
	content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>`,
});

const agyPadding = (startIndex: number, startMs: number, ch: string) =>
	Array.from({ length: 4 }, (_, i) => ({
		step_index: startIndex + i,
		source: "MODEL",
		type: "PLANNER_RESPONSE",
		created_at: new Date(startMs + i * 1000).toISOString(),
		content: ch.repeat(80_000),
	}));

function writeClaudeTranscript(
	home: string,
	worktreePath: string,
	sessionId: string,
	entries: Array<{ uuid: string; atMs: number; content: string }>,
): string {
	const path = join(
		home,
		".claude",
		"projects",
		encodeClaudeProjectDirectoryName(realpathSync(worktreePath)),
		`${sessionId}.jsonl`,
	);
	return writeJsonl(
		path,
		entries.map((e) => ({
			type: "user",
			promptSource: "typed",
			uuid: e.uuid,
			sessionId,
			timestamp: new Date(e.atMs).toISOString(),
			message: { role: "user", content: e.content },
		})),
	);
}

const codexUserEvent = (sessionId: string, atMs: number, turnId: string, msgId: string, text: string) => ({
	type: "event_msg",
	timestamp: new Date(atMs).toISOString(),
	payload: {
		type: "item_completed",
		thread_id: sessionId,
		turn_id: turnId,
		item: { type: "UserMessage", id: msgId, content: [{ type: "text", text }] },
	},
});

function createBaseSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return runtimeTaskSessionSummarySchema.parse({
		taskId: "task-agy",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		agentId: "antigravity",
		workspacePath: "/tmp/example-worktree",
		pid: 43210,
		runtimeSessionIncarnationId: "gen-1",
		startedAt: DEFAULT_LAUNCH_MS,
		updatedAt: DEFAULT_LAUNCH_MS,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	});
}

function createNativeLiveSession(opts: {
	taskId: string;
	agentId?: RuntimeTaskSessionSummary["agentId"];
	workspacePath?: string;
	incarnation?: string;
	startedAt?: number | null;
	nativeSessionId: string;
	transcriptPath: string | null;
	observedAt: number;
	acceptance?: RuntimeTaskSessionSummary["agentConversationPromptSubmissionAcceptance"];
}): RuntimeTaskSessionSummary {
	const agentId = opts.agentId ?? "antigravity";
	return createBaseSummary({
		taskId: opts.taskId,
		agentId,
		...(opts.workspacePath ? { workspacePath: opts.workspacePath } : {}),
		runtimeSessionIncarnationId: opts.incarnation ?? "gen-1",
		...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
		agentNativeConversationSessionIdentity: {
			sourceAgentId: agentId,
			nativeSessionId: opts.nativeSessionId,
			transcriptPath: opts.transcriptPath,
			observedAt: opts.observedAt,
		},
		...(opts.acceptance ? { agentConversationPromptSubmissionAcceptance: opts.acceptance } : {}),
	});
}

function createOperation(
	overrides: Partial<BacklogTaskStartReadinessOperation> = {},
): BacklogTaskStartReadinessOperation {
	const taskId = overrides.taskId ?? "task-agy";
	const launchTime = overrides.agentProcessLaunchMayHaveBegunAtEpochMs ?? DEFAULT_LAUNCH_MS;
	return {
		schemaVersion: 1,
		workspaceId: overrides.workspaceId ?? "ws-test",
		workspacePath: "/tmp/example-repo",
		taskId,
		taskIncarnationCreatedAtEpochMs: 1_796_547_830_000,
		acceptedAtEpochMs: 1_796_547_835_000,
		startRequested: true,
		acceptedStartRequest: { taskId },
		acceptedRequestOriginEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
		},
		review: {
			operationId: globalThis.crypto.randomUUID(),
			phase: "waiting_for_evidence",
			summary: "等待核验原会话是否已接受 Initial Prompt。",
			updatedAtEpochMs: launchTime,
		},
		reports: [],
		completedReadOnlyRoundCount: 0,
		readOnlyEvidence: [],
		lastDependencyFingerprint: null,
		sameDependencyAttemptCount: 0,
		nextAttemptAtEpochMs: 0,
		agentProcessLaunchMayHaveBegunAtEpochMs: launchTime,
		agentProcessLaunchConfirmedAtEpochMs: launchTime + 50,
		launchingSessionSnapshot:
			overrides.launchingSessionSnapshot ??
			createBaseSummary({
				taskId,
				agentId: "antigravity",
				runtimeSessionIncarnationId: "gen-1",
				startedAt: null,
				pid: null,
			}),
		initialPromptSha256: submittedPromptSha256(DEFAULT_PROMPT),
		appliedRevisionTaskFingerprint: null,
		failureHistory: [],
		previousWorkspaceIds: [],
		conditionOverrides: [],
		...overrides,
	};
}

async function persistOp(opts: {
	workspaceId?: string;
	taskId?: string;
	agentId?: RuntimeTaskSessionSummary["agentId"];
	workspacePath?: string;
	incarnation?: string;
	launchAt?: number;
	rawPrompt?: string;
	handedPrompt?: string;
	snapshotAcceptance?: RuntimeTaskSessionSummary["agentConversationPromptSubmissionAcceptance"];
}): Promise<BacklogTaskStartReadinessOperation> {
	const taskId = opts.taskId ?? "task-agy";
	const op = createOperation({
		...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
		taskId,
		agentProcessLaunchMayHaveBegunAtEpochMs: opts.launchAt ?? DEFAULT_LAUNCH_MS,
		launchingSessionSnapshot: createBaseSummary({
			taskId,
			agentId: opts.agentId ?? "antigravity",
			...(opts.workspacePath ? { workspacePath: opts.workspacePath } : {}),
			runtimeSessionIncarnationId: opts.incarnation ?? "gen-1",
			startedAt: null,
			pid: null,
			...(opts.snapshotAcceptance ? { agentConversationPromptSubmissionAcceptance: opts.snapshotAcceptance } : {}),
		}),
		initialPromptSha256: submittedPromptSha256(opts.rawPrompt ?? DEFAULT_PROMPT),
		...(opts.handedPrompt ? { handedInitialPromptSha256: submittedPromptSha256(opts.handedPrompt) } : {}),
	});
	await writeBacklogTaskStartReadinessOperation(op);
	return op;
}

afterEach(() => {
	for (const manager of managersToDispose.splice(0)) manager.markInterruptedAndStopAll();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("doesSubmittedPromptTextMatchInitialLaunchPrompt", () => {
	const rawPrompt = "排查 Antigravity 任务的 Backlog 首发门禁问题";
	const rawSha = submittedPromptSha256(rawPrompt);
	const wrappedPrompt = `# Kanban Task Workspace\n\n任务 ID：a10e8\n\n# Task\n${rawPrompt}`;
	const handedSha = submittedPromptSha256(wrappedPrompt);

	it("精确匹配原始提示词、实际交付哈希以及历史托管前缀和 /plan 包装", () => {
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt(rawPrompt, rawSha)).toBe(true);
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt(wrappedPrompt, rawSha)).toBe(true);
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt(`/plan ${rawPrompt}`, rawSha)).toBe(true);
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt(`/plan ${wrappedPrompt}`, rawSha)).toBe(true);
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt("自定义实际交付正文", rawSha, handedSha)).toBe(false);
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt(wrappedPrompt, "0".repeat(64), handedSha)).toBe(true);
	});

	it("拒绝无关的后续用户消息", () => {
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt("继续修改下一项", rawSha, handedSha)).toBe(false);
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt("/plan 继续修改下一项", rawSha, handedSha)).toBe(false);
		expect(doesSubmittedPromptTextMatchInitialLaunchPrompt("", rawSha, handedSha)).toBe(false);
	});
});

describe("hasOriginalBacklogTaskLaunchOccurred", () => {
	it("Codex 对话只留下 startedAt 时不算启动，进程确证后才允许恢复", async () => {
		const prepared = createBaseSummary({
			agentId: "codex",
			sessionTransport: "codex_app_server_subprocess",
			startedAt: null,
			pid: null,
		});
		const op = createOperation({
			launchingSessionSnapshot: prepared,
			agentProcessLaunchConfirmedAtEpochMs: undefined,
			launchedWithoutInitialPrompt: true,
			initialPromptSha256: null,
			handedInitialPromptSha256: null,
		});
		for (const pid of [null, 4321]) {
			const summary = { ...prepared, startedAt: DEFAULT_LAUNCH_MS + 10, pid };
			expect(await hasOriginalBacklogTaskLaunchOccurred(op, async () => false, { [op.taskId]: summary })).toBe(
				pid !== null,
			);
			expect(await observeBacklogTaskInitialLaunchReceipt(op, summary)).toBe(pid !== null);
		}
	});

	it("按四条铁证判定原 Backlog 启动是否已确认发生", async () => {
		const neverConfirmed = vi.fn(async () => false);
		expect(
			await hasOriginalBacklogTaskLaunchOccurred(
				createOperation({ agentProcessLaunchConfirmedAtEpochMs: 1_796_547_840_700 }),
				neverConfirmed,
			),
		).toBe(true);

		const unconfirmedOp = createOperation({ agentProcessLaunchConfirmedAtEpochMs: undefined });
		expect(await hasOriginalBacklogTaskLaunchOccurred(unconfirmedOp, neverConfirmed)).toBe(false);
		expect(
			await hasOriginalBacklogTaskLaunchOccurred(unconfirmedOp, neverConfirmed, {
				[unconfirmedOp.taskId]: createBaseSummary({
					taskId: unconfirmedOp.taskId,
					startedAt: 1_796_547_840_610,
					pid: 9999,
				}),
			}),
		).toBe(true);

		const turnConfirmed = vi.fn(async () => true);
		expect(await hasOriginalBacklogTaskLaunchOccurred(unconfirmedOp, turnConfirmed)).toBe(true);
		expect(turnConfirmed).toHaveBeenCalledOnce();
	});
});

describe("observeBacklogTaskInitialLaunchReceipt 多 Harness 补证与哈希对齐", () => {
	it("Antigravity：整秒 created_at 与 # Kanban Task Workspace 包装可经原生转录补证收敛", async () => {
		const home = createIsolatedHome();
		const convId = "d99d87fa-1111-4222-8333-444455556666";
		const transcriptPath = writeJsonl(agyTranscriptPath(home, convId), [
			agyUserRecord(
				0,
				Math.floor(DEFAULT_LAUNCH_MS / 1000) * 1000,
				`# Kanban Task Workspace\n\n任务 ID：a10e8\n\n# Task\n${DEFAULT_PROMPT}`,
			),
		]);
		const op = await persistOp({});
		const live = createNativeLiveSession({
			taskId: op.taskId,
			nativeSessionId: convId,
			transcriptPath,
			observedAt: DEFAULT_LAUNCH_MS + 200,
		});

		expect(await observeBacklogTaskInitialLaunchReceipt(op, live)).toBe(true);
		expect(op.launchingSessionSnapshot?.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
		expect(op.launchingSessionSnapshot?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(convId);
	});

	it("Antigravity 回收重启换代后（a10e8 场景）：凭原代次时间窗第 0 条 USER_INPUT 安全补证，且严格排除后代同文记录", async () => {
		const home = createIsolatedHome();
		const gen2StartedAt = DEFAULT_LAUNCH_MS + 60_000;

		// 先只放一条属于 gen-2（>= gen2StartedAt）的同文记录：必须被 exclusiveAcceptedBeforeMs 严格拒绝
		const rejectedConvId = "a10e8000-1111-4222-8333-444455556666";
		const rejectedPath = writeJsonl(agyTranscriptPath(home, rejectedConvId), [
			agyUserRecord(0, gen2StartedAt + 5_000, DEFAULT_PROMPT),
		]);
		const rejectedOp = await persistOp({});
		const gen2Session = createNativeLiveSession({
			taskId: rejectedOp.taskId,
			incarnation: "gen-2",
			startedAt: gen2StartedAt,
			nativeSessionId: rejectedConvId,
			transcriptPath: rejectedPath,
			observedAt: gen2StartedAt + 100,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(rejectedOp, gen2Session)).toBe(false);
		expect(rejectedOp.launchingSessionSnapshot?.agentNativeConversationSessionIdentity).toBeUndefined();

		// 真实 a10e8 场景：原代次时间窗内（launch + 11s < gen2StartedAt）的第 0 条首发记录可安全补证收敛
		const acceptedConvId = "a10e8001-1111-4222-8333-444455556666";
		const acceptedPath = writeJsonl(agyTranscriptPath(home, acceptedConvId), [
			agyUserRecord(
				0,
				Math.floor((DEFAULT_LAUNCH_MS + 11_000) / 1000) * 1000,
				`# Kanban Task Workspace\n\n# Task\n${DEFAULT_PROMPT}`,
			),
		]);
		const acceptedOp = await persistOp({ taskId: "task-agy-a10e8-accepted" });
		const acceptedGen2 = createNativeLiveSession({
			taskId: acceptedOp.taskId,
			incarnation: "gen-2",
			startedAt: gen2StartedAt,
			nativeSessionId: acceptedConvId,
			transcriptPath: acceptedPath,
			observedAt: gen2StartedAt + 100,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(acceptedOp, acceptedGen2)).toBe(true);
		expect(acceptedOp.launchingSessionSnapshot?.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
	});

	it("Claude：经规范项目目录原生转录补证首发回执", async () => {
		const home = createIsolatedHome();
		const worktreePath = join(home, "claude-wt");
		mkdirSync(worktreePath, { recursive: true });
		const sessionId = "11111111-2222-4333-8444-555555555555";
		writeClaudeTranscript(home, worktreePath, sessionId, [
			{ uuid: "claude-msg-1", atMs: DEFAULT_LAUNCH_MS + 1_000, content: DEFAULT_PROMPT },
		]);

		const op = await persistOp({
			taskId: "task-claude",
			agentId: "claude",
			workspacePath: worktreePath,
			incarnation: "gen-claude-1",
		});
		const live = createNativeLiveSession({
			taskId: "task-claude",
			agentId: "claude",
			workspacePath: worktreePath,
			incarnation: "gen-claude-1",
			nativeSessionId: sessionId,
			transcriptPath: null,
			observedAt: DEFAULT_LAUNCH_MS + 100,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(op, live)).toBe(true);
	});

	it("session_startup 队列条目带 # Kanban Task Workspace 或 /plan 前缀时仍正确匹配 initialPromptSha256", async () => {
		createIsolatedHome();
		const op = await persistOp({ workspaceId: "ws-queue-match", taskId: "task-queue", incarnation: "gen-q1" });
		const { handle } = await beginManagedTaskPromptDelivery({
			workspaceId: op.workspaceId,
			taskId: op.taskId,
			text: `/plan # Kanban Task Workspace\n\n# Task\n${DEFAULT_PROMPT}`,
			origin: { messageType: "session_startup", sourceLabel: "初始提示" },
			deliveryStrategy: "session_startup",
			summary: createBaseSummary({ taskId: op.taskId, runtimeSessionIncarnationId: "gen-q1" }),
		});
		await handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
		expect(await observeBacklogTaskInitialLaunchReceipt(op, null)).toBe(true);
	});

	it("confirmAcceptedAgentConversationInput 回填 submittedPromptSha256，使实时接受摘要可直接命中 observeBacklogTaskInitialLaunchReceipt", async () => {
		const home = createIsolatedHome();
		const worktreePath = join(home, "wt-live-accept");
		mkdirSync(worktreePath, { recursive: true });
		const emitOutputs: Array<(text: string) => void> = [];
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: {
				spawnHostedTerminalPtyProcess: async (request: HostedTerminalPtyProcessSpawnRequest) => {
					await request.beforeAgentProcessLaunch?.();
					let exited = false;
					emitOutputs.push((text) => request.onData(Buffer.from(text, "utf8")));
					const handle: TerminalPtyProcessHandle = {
						pid: 55555,
						hasExited: () => exited,
						wasInterrupted: () => false,
						write: () => {},
						resize: () => {},
						pause: () => {},
						resume: () => {},
						stop: () => {
							if (exited) return;
							exited = true;
							request.onExit({ exitCode: 0 });
						},
					};
					return handle;
				},
			},
		});
		managersToDispose.push(manager);

		const conversationId = "22222222-3333-4444-8555-666666666666";
		let capturedHandedPrompt: string | undefined;
		const started = await manager.startTaskSession({
			taskId: "task-live-sha",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: worktreePath,
			prompt: DEFAULT_PROMPT,
			beforeAgentProcessLaunch: async (_summary, ctx) => {
				capturedHandedPrompt = ctx?.startupPromptTextAsHandedToAgent;
			},
		});
		expect(capturedHandedPrompt).toContain(DEFAULT_PROMPT);
		expect(started.runtimeSessionIncarnationId).toBeTruthy();

		const incarnation = started.runtimeSessionIncarnationId ?? "";
		emitOutputs[0]?.(`\u001b]0;kanban-agy ${incarnation} working ${conversationId}\u0007`);
		const handedText = capturedHandedPrompt ?? DEFAULT_PROMPT;
		const launchTimestamp = started.startedAt ?? Date.now();
		manager.confirmAcceptedAgentConversationInput("task-live-sha", {
			observedAtMs: Math.floor((launchTimestamp + 1_000) / 1000) * 1000,
			eventId: `antigravity:${conversationId}:step-0`,
			nativeSessionId: conversationId,
			runtimeSessionIncarnationId: incarnation,
			submittedPromptText: handedText,
		});
		const liveAfterAccept = manager.getSummary("task-live-sha");
		expect(liveAfterAccept?.agentConversationPromptSubmissionAcceptance?.submittedPromptSha256).toBe(
			submittedPromptSha256(handedText),
		);

		const op = await persistOp({
			taskId: "task-live-sha",
			workspacePath: worktreePath,
			incarnation,
			launchAt: launchTimestamp,
			handedPrompt: handedText,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(op, liveAfterAccept)).toBe(true);
	});

	it("Antigravity 同秒换代边界与第三代覆盖第二代：严格排除同秒及第二代同文记录（RVF F2 + F3）", async () => {
		const home = createIsolatedHome();
		const convId = "f2f30000-1111-4222-8333-444455556666";
		const rawPrompt = "排查跨代同秒与三代覆盖边界";
		const launchAt = 1_796_547_840_100;
		const gen2StartedAt = 1_796_547_845_600;
		const gen3StartedAt = 1_796_547_890_000;

		// 情况 A：gen-2 在 .600s 启动并于同秒 .800s 提交同文，created_at 截断到 .000s
		const path = writeJsonl(agyTranscriptPath(home, convId), [agyUserRecord(0, 1_796_547_845_000, rawPrompt)]);
		const op = await persistOp({ taskId: "task-agy-f2f3", launchAt, rawPrompt });
		const gen2 = createNativeLiveSession({
			taskId: "task-agy-f2f3",
			incarnation: "gen-2",
			startedAt: gen2StartedAt,
			nativeSessionId: convId,
			transcriptPath: path,
			observedAt: gen2StartedAt + 50,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(op, gen2)).toBe(false);
		expect(
			op.launchingSessionSnapshot?.agentConversationPromptSubmissionAcceptance?.verification
				?.exclusiveAcceptedBeforeMs,
		).toBe(gen2StartedAt);

		// 情况 B：gen-3 覆盖 gen-2，gen-2 在 gen2StartedAt + 2s 的同文记录仍必须被持久化的最早边界排除
		writeJsonl(path, [agyUserRecord(0, 1_796_547_847_000, rawPrompt)]);
		const gen3 = createNativeLiveSession({
			taskId: "task-agy-f2f3",
			incarnation: "gen-3",
			startedAt: gen3StartedAt,
			nativeSessionId: convId,
			transcriptPath: path,
			observedAt: gen3StartedAt + 50,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(op, gen3)).toBe(false);
	});

	it("同代次后续消息或合成 steps:0 事件编号不锁死真实首发转录补证（RVF F4）", async () => {
		const home = createIsolatedHome();
		const convId = "f4000000-1111-4222-8333-444455556666";
		const rawPrompt = "第一条真实首发提示词";
		const path = writeJsonl(agyTranscriptPath(home, convId), [
			agyUserRecord(0, 1_796_547_841_000, rawPrompt),
			agyUserRecord(2, 1_796_547_850_000, "第二条后续消息"),
		]);

		const opFollowUp = await persistOp({ taskId: "task-agy-f4", rawPrompt });
		expect(
			await observeBacklogTaskInitialLaunchReceipt(
				opFollowUp,
				createNativeLiveSession({
					taskId: "task-agy-f4",
					nativeSessionId: convId,
					transcriptPath: path,
					observedAt: DEFAULT_LAUNCH_MS + 200,
					acceptance: {
						status: "accepted",
						attemptedAtMs: DEFAULT_LAUNCH_MS + 10_000,
						confirmedAtMs: DEFAULT_LAUNCH_MS + 10_000,
						eventId: `antigravity:${convId}:follow-up-event`,
						nativeSessionId: convId,
						runtimeSessionIncarnationId: "gen-1",
						submittedPromptSha256: submittedPromptSha256("第二条后续消息"),
					},
				}),
			),
		).toBe(true);

		const opSynthetic = await persistOp({ taskId: "task-agy-f4-steps0", rawPrompt });
		expect(
			await observeBacklogTaskInitialLaunchReceipt(
				opSynthetic,
				createNativeLiveSession({
					taskId: "task-agy-f4-steps0",
					nativeSessionId: convId,
					transcriptPath: path,
					observedAt: DEFAULT_LAUNCH_MS + 200,
					acceptance: {
						status: "accepted",
						attemptedAtMs: DEFAULT_LAUNCH_MS + 1_000,
						confirmedAtMs: DEFAULT_LAUNCH_MS + 1_000,
						eventId: `antigravity:${convId}:steps:0`,
						nativeSessionId: convId,
						runtimeSessionIncarnationId: "gen-1",
					},
				}),
			),
		).toBe(true);
	});

	it("Codex 双哈希（/plan 前缀）跨页扫描保留游标且第二页收敛（RVF F5）", async () => {
		const home = createIsolatedHome();
		const worktreePath = join(home, "codex-wt");
		mkdirSync(worktreePath, { recursive: true });
		const nativeSessionId = globalThis.crypto.randomUUID();
		const rawPrompt = "在 Codex plan 模式下的原始提示词";
		const handedPrompt = `/plan ${rawPrompt}`;
		const launchAt = 1_796_547_840_000;
		const transcriptPath = writeJsonl(join(home, "codex-paged.jsonl"), [
			{ type: "session_meta", payload: { id: nativeSessionId, cwd: worktreePath, source: "cli" } },
			...Array.from({ length: 4 }, () => ({ type: "noise", text: "p".repeat(80_000) })),
			codexUserEvent(nativeSessionId, launchAt + 500, "turn-1", "msg-1", handedPrompt),
		]);
		const op = await persistOp({
			taskId: "task-codex-paged",
			agentId: "codex",
			workspacePath: worktreePath,
			incarnation: "gen-codex-1",
			launchAt,
			rawPrompt,
			handedPrompt,
		});
		const live = createNativeLiveSession({
			taskId: "task-codex-paged",
			agentId: "codex",
			workspacePath: worktreePath,
			incarnation: "gen-codex-1",
			nativeSessionId,
			transcriptPath,
			observedAt: launchAt + 100,
		});

		const clock = vi.spyOn(Date, "now");
		clock.mockReturnValue(launchAt + 10_000);
		expect(await observeBacklogTaskInitialLaunchReceipt(op, live)).toBe(false);
		expect(
			op.launchingSessionSnapshot?.agentConversationPromptSubmissionAcceptance?.verification?.transcriptCursor
				?.nextByteOffset ?? 0,
		).toBeGreaterThan(0);

		clock.mockReturnValue(launchAt + 11_000);
		expect(await observeBacklogTaskInitialLaunchReceipt(op, live)).toBe(true);
		expect(op.launchingSessionSnapshot?.agentConversationPromptSubmissionAcceptance?.status).toBe("accepted");
	});

	it("Antigravity 从超过 256KB 的既有原生对话续接启动时，尾部扫描仍可补证追加的首发回执（RVF F10）", async () => {
		const home = createIsolatedHome();
		const convId = "f1000000-1111-4222-8333-444455556666";
		const rawPrompt = "续接大历史转录后的新任务首发提示词";
		const launchAt = 1_796_547_840_500;
		const path = writeJsonl(agyTranscriptPath(home, convId), [
			...agyPadding(0, launchAt - 60_000, "h"),
			agyUserRecord(4, 1_796_547_841_000, `# Kanban Task Workspace\n\n# Task\n${rawPrompt}`),
		]);
		const op = await persistOp({ taskId: "task-agy-seeded", launchAt, rawPrompt });
		const live = createNativeLiveSession({
			taskId: "task-agy-seeded",
			nativeSessionId: convId,
			transcriptPath: path,
			observedAt: launchAt + 100,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(op, live)).toBe(true);
	});

	it("修复复审回归：缺失 startedAt 的中间代次持久化拦截、旧 Claude 无哈希后续消息不锁死、Codex handed 候选同时匹配原文、大转录中间盲区分页命中（FR-2~FR-5）", async () => {
		const home = createIsolatedHome();
		const launchAt = 1_796_547_840_500;

		// FR-2：第二代缺少 startedAt，第三代覆盖后仍持续拒绝转录补证
		const fr2ConvId = "f2000000-1111-4222-8333-444455556666";
		const fr2Path = writeJsonl(agyTranscriptPath(home, fr2ConvId), [
			agyUserRecord(0, 1_796_547_850_000, "中间代次缺起点测试"),
		]);
		const fr2Op = await persistOp({ taskId: "task-fr2", launchAt, rawPrompt: "中间代次缺起点测试" });
		expect(
			await observeBacklogTaskInitialLaunchReceipt(
				fr2Op,
				createNativeLiveSession({
					taskId: "task-fr2",
					incarnation: "gen-2",
					startedAt: null,
					nativeSessionId: fr2ConvId,
					transcriptPath: fr2Path,
					observedAt: launchAt + 5_000,
				}),
			),
		).toBe(false);
		expect(fr2Op.laterGenerationWithoutStartObserved).toBe(true);
		expect(
			await observeBacklogTaskInitialLaunchReceipt(
				fr2Op,
				createNativeLiveSession({
					taskId: "task-fr2",
					incarnation: "gen-3",
					startedAt: launchAt + 60_000,
					nativeSessionId: fr2ConvId,
					transcriptPath: fr2Path,
					observedAt: launchAt + 60_050,
				}),
			),
		).toBe(false);

		// FR-3：旧 Claude 摘要无 submittedPromptSha256 且指向后续消息，不锁死真实首发补证
		const claudeWorktree = join(home, "claude-fr3");
		mkdirSync(claudeWorktree, { recursive: true });
		const claudeSessionId = "33333333-4444-4555-8666-777777777777";
		writeClaudeTranscript(home, claudeWorktree, claudeSessionId, [
			{ uuid: "claude-initial", atMs: launchAt + 500, content: "Claude 真实首发正文" },
			{ uuid: "claude-followup", atMs: launchAt + 5_000, content: "Claude 后续消息" },
		]);
		const claudeOp = await persistOp({
			taskId: "task-fr3",
			agentId: "claude",
			workspacePath: claudeWorktree,
			incarnation: "gen-c1",
			launchAt,
			rawPrompt: "Claude 真实首发正文",
		});
		expect(
			await observeBacklogTaskInitialLaunchReceipt(
				claudeOp,
				createNativeLiveSession({
					taskId: "task-fr3",
					agentId: "claude",
					workspacePath: claudeWorktree,
					incarnation: "gen-c1",
					nativeSessionId: claudeSessionId,
					transcriptPath: null,
					observedAt: launchAt + 100,
					acceptance: {
						status: "accepted",
						attemptedAtMs: launchAt + 5_000,
						confirmedAtMs: launchAt + 5_000,
						eventId: `claude:${claudeSessionId}:claude-followup`,
						nativeSessionId: claudeSessionId,
						runtimeSessionIncarnationId: "gen-c1",
					},
				}),
			),
		).toBe(true);

		// FR-4：Codex 待确认候选持有 handedInitialPromptSha256（/plan），转录只记原文哈希时仍匹配成功
		const codexWorktree = join(home, "codex-fr4");
		mkdirSync(codexWorktree, { recursive: true });
		const codexSessionId = globalThis.crypto.randomUUID();
		const codexRaw = "Codex 原文不含 plan 前缀";
		const codexHanded = `/plan ${codexRaw}`;
		const codexTranscript = writeJsonl(join(home, "codex-fr4.jsonl"), [
			{ type: "session_meta", payload: { id: codexSessionId, cwd: codexWorktree, source: "cli" } },
			codexUserEvent(codexSessionId, launchAt + 500, "turn-fr4", "msg-fr4", codexRaw),
		]);
		const codexOp = await persistOp({
			taskId: "task-fr4",
			agentId: "codex",
			workspacePath: codexWorktree,
			incarnation: "gen-codex-fr4",
			launchAt,
			rawPrompt: codexRaw,
			handedPrompt: codexHanded,
			snapshotAcceptance: {
				status: "pending",
				attemptedAtMs: launchAt,
				nativeSessionId: codexSessionId,
				runtimeSessionIncarnationId: "gen-codex-fr4",
				submittedPromptSha256: submittedPromptSha256(codexHanded),
			},
		});
		expect(
			await observeBacklogTaskInitialLaunchReceipt(
				codexOp,
				createNativeLiveSession({
					taskId: "task-fr4",
					agentId: "codex",
					workspacePath: codexWorktree,
					incarnation: "gen-codex-fr4",
					nativeSessionId: codexSessionId,
					transcriptPath: codexTranscript,
					observedAt: launchAt + 100,
				}),
			),
		).toBe(true);

		// FR-5：Antigravity 首发夹在 >256KB 旧历史与 >256KB 新输出之间时，多页扫描推进游标命中中间记录
		const fr5ConvId = "f5000000-1111-4222-8333-444455556666";
		const fr5Path = writeJsonl(agyTranscriptPath(home, fr5ConvId), [
			...agyPadding(0, launchAt - 60_000, "a"),
			agyUserRecord(4, 1_796_547_841_000, "位于头尾窗口之间的大转录首发提示词"),
			...agyPadding(5, launchAt + 10_000, "b"),
		]);
		const fr5Op = await persistOp({
			taskId: "task-fr5",
			incarnation: "gen-m1",
			launchAt,
			rawPrompt: "位于头尾窗口之间的大转录首发提示词",
		});
		const fr5Live = createNativeLiveSession({
			taskId: "task-fr5",
			incarnation: "gen-m1",
			nativeSessionId: fr5ConvId,
			transcriptPath: fr5Path,
			observedAt: launchAt + 100,
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(fr5Op, fr5Live)).toBe(false);
		expect(
			fr5Op.launchingSessionSnapshot?.agentConversationPromptSubmissionAcceptance?.verification?.transcriptCursor
				?.nextByteOffset ?? 0,
		).toBeGreaterThan(0);
		expect(await observeBacklogTaskInitialLaunchReceipt(fr5Op, fr5Live)).toBe(true);
	});

	it("无 Initial Prompt 的会话初始化启动在进程启动确认后直接收敛，不永久停在 waiting_for_evidence", async () => {
		createIsolatedHome();
		const op = createOperation({
			taskId: "empty-init",
			agentProcessLaunchConfirmedAtEpochMs: undefined,
			launchingSessionSnapshot: createBaseSummary({
				taskId: "empty-init",
				runtimeSessionIncarnationId: "gen-empty",
				startedAt: null,
				pid: null,
			}),
			initialPromptSha256: null,
			handedInitialPromptSha256: null,
			launchedWithoutInitialPrompt: true,
		});
		// 未确认启动且无同代 startedAt 时，不误判已启动
		expect(await observeBacklogTaskInitialLaunchReceipt(op, null)).toBe(false);
		// 进程启动确认时间戳到达 launchBoundary 后直接收敛
		op.agentProcessLaunchConfirmedAtEpochMs = DEFAULT_LAUNCH_MS + 100;
		expect(await observeBacklogTaskInitialLaunchReceipt(op, null)).toBe(true);
		// 重启恢复场景下，即使没有 agentProcessLaunchConfirmedAtEpochMs，凭同代 startedAt 摘要同样收敛
		op.agentProcessLaunchConfirmedAtEpochMs = undefined;
		expect(
			await observeBacklogTaskInitialLaunchReceipt(
				op,
				createBaseSummary({
					taskId: "empty-init",
					runtimeSessionIncarnationId: "gen-empty",
					startedAt: DEFAULT_LAUNCH_MS + 50,
					pid: 4321,
				}),
			),
		).toBe(true);

		// 空 raw prompt 但存在 handedStartupPromptText（例如附图）时，凭 handedInitialPromptSha256 收敛
		const handedText = "Attached reference images:\n- /tmp/a.png";
		const handedSha = submittedPromptSha256(handedText);
		const handedOnlyOp = createOperation({
			taskId: "empty-with-image",
			initialPromptSha256: null,
			handedInitialPromptSha256: handedSha,
			launchedWithoutInitialPrompt: false,
			launchingSessionSnapshot: createBaseSummary({
				taskId: "empty-with-image",
				runtimeSessionIncarnationId: "gen-1",
				agentConversationPromptSubmissionAcceptance: {
					status: "accepted",
					attemptedAtMs: DEFAULT_LAUNCH_MS + 10,
					confirmedAtMs: DEFAULT_LAUNCH_MS + 20,
					eventId: "ev-img",
					nativeSessionId: "native-1",
					runtimeSessionIncarnationId: "gen-1",
					submittedPromptSha256: handedSha,
				},
			}),
		});
		expect(await observeBacklogTaskInitialLaunchReceipt(handedOnlyOp, null)).toBe(true);
	});
});
