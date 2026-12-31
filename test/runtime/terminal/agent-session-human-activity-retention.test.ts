import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	RuntimeAgentSessionReclamationOutcome,
	RuntimeTaskSessionSummary,
	RuntimeTerminalWsExitReason,
} from "../../../src/core/api-contract";
import { canCorrectCodexReviewMisclassificationForSameNativeTurn } from "../../../src/core/codex-native-agent-turn-execution-observation";
import type * as TaskSessionStartDiagnosticsModule from "../../../src/diagnostics/task-session-start-diagnostics-logger";
import { createAgentSessionInactivityReclamationScheduler } from "../../../src/server/agent-session-inactivity-reclamation-scheduler";
import { deriveAgentSessionRetentionDeadlineTransition } from "../../../src/server/agent-session-response-generation-stop-observer";
import { resolveHostedSessionOrphanReclamationEligibleAtFromReclamationDeadlineRecords } from "../../../src/server/hosted-agent-session-orphan-reclamation-deadline-at-runtime-detach";
import { createTransportAwareAgentSessionReclamationExecutor } from "../../../src/server/transport-aware-agent-session-reclamation";
import type { PersistedAgentSessionReclamationDeadlineRecord } from "../../../src/state/agent-session-reclamation-deadline-store";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import {
	isClaudeFrameProofOfEmptyInputBox,
	type TerminalInputBoxOccupancyTrackerState,
} from "../../../src/terminal/terminal-input-box-occupancy";
import type {
	HostedTerminalPtyProcessSpawnRequest,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";
import type { TerminalSessionAdoptionRecord } from "../../../src/terminal/terminal-session-adoption-record-for-runtime-restart";

vi.mock("../../../src/diagnostics/task-session-start-diagnostics-logger", async (importOriginal) => ({
	...(await importOriginal<typeof TaskSessionStartDiagnosticsModule>()),
	recordTaskSessionStartDiagnostic: vi.fn(async () => {}),
	measureTaskSessionStartupPhase: vi.fn(async <T>(_context: unknown, run: () => Promise<T>) => await run()),
}));

const tempDirs: string[] = [];
const managersToDispose: TerminalSessionManager[] = [];

const CONVERSATION_ID = "5fe6fd0c-f494-4334-a1c0-6ad6ff164765";
const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const AGY_BORDER = "─".repeat(80);
const CLAUDE_BORDER = "─".repeat(80);

function useFakeClock(initialTimeMs: number): void {
	// 只 mock Date，保留真实 setTimeout 让 @xterm/headless 的异步 write 回调与 forceStopTaskSession 轮询正常推进。
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(initialTimeMs);
}

function advanceClock(ms: number): void {
	vi.setSystemTime(Date.now() + ms);
}

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "kanban-human-retention-"));
	tempDirs.push(dir);
	return dir;
}

function createFakePtyEnvironment() {
	const spawned: Array<{
		request: HostedTerminalPtyProcessSpawnRequest;
		writes: string[];
		emitOutput: (text: string) => void;
		emitExit: (code?: number) => void;
		stopped: boolean;
		pid: number;
		publishedAdoptionRecords: TerminalSessionAdoptionRecord[];
		publishedOrphanReclamationEligibleAt: Array<number | null>;
		detached: boolean;
	}> = [];
	const spawner = {
		spawnHostedTerminalPtyProcess: async (request: HostedTerminalPtyProcessSpawnRequest) => {
			let exited = false;
			const pid = 6100 + spawned.length + 1;
			const record = {
				request,
				writes: [] as string[],
				stopped: false,
				pid,
				publishedAdoptionRecords: [] as TerminalSessionAdoptionRecord[],
				publishedOrphanReclamationEligibleAt: [] as Array<number | null>,
				detached: false,
				emitOutput: (text: string) => {
					request.onData(Buffer.from(text, "utf8"));
				},
				emitExit: (code = 0) => {
					if (exited) return;
					exited = true;
					request.onExit({ exitCode: code });
				},
			};
			spawned.push(record);
			const handle: TerminalPtyProcessHandle = {
				pid,
				hasExited: () => exited,
				wasInterrupted: () => false,
				write: (data) => {
					record.writes.push(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
				},
				resize: () => {},
				pause: () => {},
				resume: () => {},
				stop: () => {
					record.stopped = true;
					record.emitExit(0);
				},
				publishTerminalSessionAdoptionRecordForRuntimeRestart: (adoptionRecord, orphanReclamationEligibleAt) => {
					record.publishedAdoptionRecords.push(adoptionRecord as TerminalSessionAdoptionRecord);
					record.publishedOrphanReclamationEligibleAt.push(orphanReclamationEligibleAt ?? null);
				},
				detachFromRuntimeForHandoverRestartWithoutSignallingProcess: () => {
					record.detached = true;
				},
			};
			return handle;
		},
	};
	return { spawned, spawner };
}

function renderAntigravityScreen(bodyLines: string[], cursorRow: number, cursorColumn: number): string {
	const content = [AGY_BORDER, ...bodyLines, AGY_BORDER, "Gemini 4 Neon (High) | idle | v1.5.30"].join("\r\n");
	return `\x1b[2J\x1b[H${content}\x1b[${cursorRow + 1};${cursorColumn + 1}H`;
}

function renderClaudeEmptyScreen(): string {
	return `\x1b[2J\x1b[H${CLAUDE_BORDER}\r\n❯\u00a0\r\n${CLAUDE_BORDER}\x1b[2;3H`;
}

function emitAntigravityStatus(
	proc: { emitOutput: (text: string) => void },
	incarnation: string,
	state: "working" | "idle",
): void {
	proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} ${state} ${CONVERSATION_ID} bg=0,0,0\u0007`);
}

function createReclamationHarness(
	manager: TerminalSessionManager,
	options: { retentionMinutes?: number; workspaceId?: string } = {},
) {
	const workspaceId = options.workspaceId ?? "workspace-human-retention";
	const retentionMinutes = options.retentionMinutes ?? 60;
	const records = new Map<string, PersistedAgentSessionReclamationDeadlineRecord>();
	let previousSummary: RuntimeTaskSessionSummary | null = null;
	const emittedSummaries: RuntimeTaskSessionSummary[] = [];

	const unsubscribe = manager.onSummary((summary) => {
		emittedSummaries.push(summary);
		const transition = deriveAgentSessionRetentionDeadlineTransition(previousSummary, summary, {
			nowMs: Date.now(),
			gracePeriodMs: retentionMinutes * ONE_MINUTE_MS,
		});
		previousSummary = summary;
		if (transition.kind === "supersede_retention_deadlines") {
			for (const [id, rec] of records) {
				if (rec.taskId === summary.taskId) {
					records.set(id, { ...rec, reclamationState: "superseded", updatedAt: Date.now() });
				}
			}
			return;
		}
		if (transition.kind === "start_retention_deadline") {
			const input = transition.input;
			const recordId = `${input.taskId}:${input.runtimeSessionIncarnationId}:${input.agentResponseGenerationTurnSequence}:${input.retentionAnchorKind}`;
			const existing = records.get(recordId);
			records.set(recordId, {
				recordId,
				taskId: input.taskId,
				agentId: input.agentId,
				sessionTransport: input.sessionTransport,
				runtimeSessionIncarnationId: input.runtimeSessionIncarnationId,
				agentResponseGenerationTurnSequence: input.agentResponseGenerationTurnSequence,
				retentionAnchorKind: input.retentionAnchorKind,
				retentionAnchorAt: input.retentionAnchorAt,
				responseGenerationStopSignalConfidence: input.responseGenerationStopSignalConfidence,
				reclamationEligibleAt: input.reclamationEligibleAt,
				reclamationState: existing?.reclamationState === "reclaimed" ? "reclaimed" : "grace_running",
				reclamationAttemptCount: existing?.reclamationAttemptCount ?? 0,
				nextReclaimRetryAt: null,
				lastReclaimFailureReason: null,
				createdAt: existing?.createdAt ?? Date.now(),
				updatedAt: Date.now(),
				schemaVersion: 1,
			});
		}
	});

	const scheduler = createAgentSessionInactivityReclamationScheduler({
		now: () => Date.now(),
		readUserTurnIdleProcessRetentionDurationMinutes: async () => retentionMinutes,
		getTaskSessionSummary: (_ws, taskId) => manager.getSummary(taskId),
		inspectNativeTurnExecutionBeforeReviewReclamation: async (_ws, taskId) =>
			await manager.inspectNativeExecutionBeforeReviewSessionReclamation(taskId),
		isSessionStillEligibleForScheduledReclamationSynchronously: (_ws, record) =>
			manager.isSessionStillEligibleForScheduledReclamationSynchronously(record),
		reclaimAgentSession: createTransportAwareAgentSessionReclamationExecutor({
			getTerminalManager: () => manager,
			getAcpTaskSessionService: () => null,
			now: () => Date.now(),
			snapshotDescendantPids: async () => [],
			listSurvivingPids: () => [],
			isProcessAlive: () => false,
		}),
		readAllDeadlineRecords: async () => ({ [workspaceId]: [...records.values()] }),
		refreshUserTurnIdleProcessRetentionDeadline: async (_ws, recordId, minutes, nowMs) => {
			const existing = records.get(recordId);
			if (!existing) return null;
			const updated = {
				...existing,
				reclamationEligibleAt: existing.retentionAnchorAt + minutes * ONE_MINUTE_MS,
				updatedAt: nowMs,
			};
			records.set(recordId, updated);
			return updated;
		},
		updateReclamationProgress: async (_ws, recordId, patch) => {
			const existing = records.get(recordId);
			if (!existing) return null;
			const updated = {
				...existing,
				reclamationState: patch.reclamationState,
				updatedAt: patch.updatedAt,
				reclamationAttemptCount: patch.incrementAttemptCount
					? existing.reclamationAttemptCount + 1
					: existing.reclamationAttemptCount,
				nextReclaimRetryAt:
					patch.nextReclaimRetryAt !== undefined ? patch.nextReclaimRetryAt : existing.nextReclaimRetryAt,
				lastReclaimFailureReason:
					patch.lastReclaimFailureReason !== undefined
						? patch.lastReclaimFailureReason
						: existing.lastReclaimFailureReason,
			};
			records.set(recordId, updated);
			return updated;
		},
		supersedeRetentionDeadlines: async (_ws, taskId, nowMs) => {
			let count = 0;
			for (const [id, rec] of records) {
				if (
					rec.taskId === taskId &&
					(rec.reclamationState === "grace_running" || rec.reclamationState === "reclaiming")
				) {
					records.set(id, { ...rec, reclamationState: "superseded", updatedAt: nowMs });
					count += 1;
				}
			}
			return count;
		},
		markPendingUserDecisionsReclaimed: async () => 0,
		unmarkPendingUserDecisionsReclaimed: async () => 0,
		onReclamationOutcome: ({ record, outcome }) => {
			manager.applyAgentSessionReclamationOutcome(record.taskId, outcome);
		},
	});

	return { scheduler, records, emittedSummaries, unsubscribe };
}

async function startAntigravitySessionInReviewTurn(options: {
	taskId: string;
	fakePty: ReturnType<typeof createFakePtyEnvironment>;
	cwd: string;
	retentionMinutes?: number;
}) {
	const manager = new TerminalSessionManager({
		hostedTerminalPtyProcessSpawner: options.fakePty.spawner,
		readDescendantPidsForRetentionDiagnostics: async () => [],
	});
	managersToDispose.push(manager);
	const harness = createReclamationHarness(manager, { retentionMinutes: options.retentionMinutes });
	await manager.startTaskSession({
		taskId: options.taskId,
		agentId: "antigravity",
		binary: "agy",
		args: [],
		cwd: options.cwd,
		prompt: "initial prompt",
	});
	const proc = options.fakePty.spawned[options.fakePty.spawned.length - 1];
	const incarnation = manager.getSummary(options.taskId)?.runtimeSessionIncarnationId;
	if (!proc || !incarnation) {
		throw new Error("Expected spawned antigravity process and runtimeSessionIncarnationId");
	}
	emitAntigravityStatus(proc, incarnation, "working");
	emitAntigravityStatus(proc, incarnation, "idle");
	return { manager, harness, proc, incarnation };
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const manager of managersToDispose.splice(0)) {
		manager.markInterruptedAndStopAll();
		manager.dispose();
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("人类活动与未发草稿对空闲会话回收的保护", () => {
	it("复现 5f2b9：用户在待命第 59 分钟连续输入多行提示词时不会被回收，且不篡改历史交棒时间戳并按 60s 节流", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 14, 57, 20);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-5f2b9",
			fakePty,
			cwd,
		});
		const initialSummary = manager.getSummary("task-5f2b9");
		expect(initialSummary?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(baseTime);
		const originalHandoffAt = initialSummary?.lastAgentConversationUserHandoffObservation?.observedAtMs;

		// 59 分钟后用户开始逐字输入多行草稿。
		advanceClock(59 * ONE_MINUTE_MS);
		const firstKeystrokeAt = Date.now();
		const emissionsBeforeTyping = harness.emittedSummaries.length;
		manager.writeInput("task-5f2b9", Buffer.from("1. 可。\n2. 可", "utf8"));
		advanceClock(10_000);
		manager.writeInput("task-5f2b9", Buffer.from("\n3. 可", "utf8"));
		advanceClock(10_000);
		manager.writeInput("task-5f2b9", Buffer.from("\n4.", "utf8"));

		// 20 秒内的连续击键只应触发一次待命起点重锚广播（60s 节流），且历史交棒时间不变。
		expect(harness.emittedSummaries.length - emissionsBeforeTyping).toBe(1);
		const updatedSummary = manager.getSummary("task-5f2b9");
		expect(updatedSummary?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(firstKeystrokeAt);
		expect(updatedSummary?.lastAgentConversationUserHandoffObservation?.observedAtMs).toBe(originalHandoffAt);

		// 跨过原始 60 分钟窗口（第 61 分钟）执行 sweep：绝不能杀死正在打字的会话。
		advanceClock(2 * ONE_MINUTE_MS);
		const sweepResult = await harness.scheduler.runSweepNow();
		expect(sweepResult.reclaimedCount).toBe(0);
		expect(proc.stopped).toBe(false);
		harness.unsubscribe();
	});

	it("复现 95559：用户在第 59 分钟打开任务（不输入）后延展完整待命窗，离开满 60 分钟后干净回收且无泄漏", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 15, 1, 39);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-95559",
			fakePty,
			cwd,
		});
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		// 第 59 分钟用户打开任务。
		advanceClock(59 * ONE_MINUTE_MS);
		const openedAt = Date.now();
		manager.noteUserActivityForIdleRetention("task-95559", "task_opened", openedAt);
		expect(manager.getSummary("task-95559")?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(
			openedAt,
		);

		// 第 61 分钟（打开仅 2 分钟后）sweep：受保护，不回收。
		advanceClock(2 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect(proc.stopped).toBe(false);

		// 再过 59 分钟（距打开满 61 分钟、全程无新活动）：应干净回收，证明零进程泄漏。
		advanceClock(59 * ONE_MINUTE_MS);
		const finalSweep = await harness.scheduler.runSweepNow();
		expect(finalSweep.reclaimedCount).toBe(1);
		expect(proc.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("短待命窗口（1 分钟）+ 60 秒节流窗口内的人类访问：预检冲刷重锚并延期，新窗口满后正常回收", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 16, 0, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-1min",
			fakePty,
			cwd,
			retentionMinutes: 1,
		});
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		// 40 秒时打开任务（< 60s 节流窗，未立即改写 summary.stoppedAt，但已记录 lastUserPresenceAt）。
		advanceClock(40_000);
		const openedAt = Date.now();
		manager.noteUserActivityForIdleRetention("task-1min", "terminal_viewer_visible", openedAt);
		expect(manager.getSummary("task-1min")?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(
			baseTime,
		);

		// 61 秒（原 1 分钟期限已到）sweep：预检冲刷重锚到 40s，不回收且不作废期限。
		advanceClock(21_000);
		const firstSweep = await harness.scheduler.runSweepNow();
		expect(firstSweep.reclaimedCount).toBe(0);
		expect(firstSweep.supersededStaleCount).toBe(0);
		expect(manager.getSummary("task-1min")?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(
			openedAt,
		);
		expect(proc.stopped).toBe(false);

		// 再过 45 秒（距 40s 打开已满 66s > 60s）：此时应干净回收。
		advanceClock(45_000);
		const secondSweep = await harness.scheduler.runSweepNow();
		expect(secondSweep.reclaimedCount).toBe(1);
		expect(proc.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("未提交草稿跨过完整待命窗仍受保护；Antigravity 退格回空后经 3 拍读屏自愈并正常回收", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 17, 0, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-draft-agy",
			fakePty,
			cwd,
		});

		// 10 分钟后用户输入草稿但不回车。
		advanceClock(10 * ONE_MINUTE_MS);
		manager.writeInput("task-draft-agy", Buffer.from("半截草稿", "utf8"));
		proc.emitOutput(renderAntigravityScreen(["> 半截草稿"], 1, 10));

		// 推进 65 分钟（超过最后击键后的 60 分钟窗口）：草稿仍在框内，必须保护。
		advanceClock(65 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect(proc.stopped).toBe(false);

		// 模拟用户把字全退格清空（输入侧闩仍咬住，但屏幕已回到空框 `> ` 且人已离开 >= 5 分钟）。
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));
		// 第 1、2 拍读屏空框：累计确认中，尚未放行。
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect(proc.stopped).toBe(false);
		// 第 3 拍读屏空框：输入侧闩自愈清零并干净回收。
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(1);
		expect(proc.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("Claude 未提交草稿受保护，3 拍读屏空框后恢复正常回收", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 17, 30, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: fakePty.spawner });
		managersToDispose.push(manager);
		const harness = createReclamationHarness(manager);
		await manager.startTaskSession({
			taskId: "task-draft-claude",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd,
			prompt: "initial",
		});
		manager.transitionToReview("task-draft-claude", "hook");

		advanceClock(5 * ONE_MINUTE_MS);
		manager.writeInput("task-draft-claude", Buffer.from("unsent draft", "utf8"));

		advanceClock(65 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);

		// 退格后 Claude 渲染空框，连续 3 拍空屏自愈并回收。
		fakePty.spawned[0]?.emitOutput(renderClaudeEmptyScreen());
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(1);
		expect(fakePty.spawned[0]?.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("旧回合单键模态确认（无回车）不污染下一回合的空闲回收", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 18, 0, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc, incarnation } = await startAntigravitySessionInReviewTurn({
			taskId: "task-modal-turn",
			fakePty,
			cwd,
		});

		// 回合 1：按下单键 "1" 确认模态项（无回车），输入侧闩置位在 turnSequence=1。
		manager.writeInput("task-modal-turn", Buffer.from("1", "utf8"));
		// 回合 2 开始并结束（turnSequence 推进到 2），且屏幕上为空框。
		advanceClock(ONE_MINUTE_MS);
		emitAntigravityStatus(proc, incarnation, "working");
		advanceClock(ONE_MINUTE_MS);
		emitAntigravityStatus(proc, incarnation, "idle");
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		// 推进 61 分钟后 sweep：旧回合的单键闩不应永久锁死新回合。
		advanceClock(61 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(1);
		expect(proc.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("终端协议应答（焦点/光标报告）不延展待命保留起点", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 19, 0, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-proto-reply",
			fakePty,
			cwd,
		});
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		advanceClock(50 * ONE_MINUTE_MS);
		manager.writeInput("task-proto-reply", Buffer.from("\x1b[I", "latin1"));
		manager.writeInput("task-proto-reply", Buffer.from("\x1b[12;34R", "latin1"));
		expect(manager.getSummary("task-proto-reply")?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(
			baseTime,
		);

		advanceClock(11 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(1);
		harness.unsubscribe();
	});

	it("热交接 detach 尊重重锚后的孤儿期限，且在存在未发草稿时取消孤儿期限", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 20, 0, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-handover",
			fakePty,
			cwd,
		});
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		advanceClock(20 * ONE_MINUTE_MS);
		const openedAt = Date.now();
		manager.noteUserActivityForIdleRetention("task-handover", "task_opened", openedAt);

		await manager.detachHostedPtySessionsForRuntimeHandover({
			readHostedSessionOrphanReclamationEligibleAtEpochMs: (summary) =>
				resolveHostedSessionOrphanReclamationEligibleAtFromReclamationDeadlineRecords(
					[...harness.records.values()],
					summary,
				),
		});
		expect(proc.publishedOrphanReclamationEligibleAt.at(-1)).toBe(openedAt + ONE_HOUR_MS);
		harness.unsubscribe();

		// 第二条会话带有未发草稿：detach 时孤儿期限必须置 null，防止重启窗口被宿主误杀。
		const {
			manager: managerWithDraft,
			harness: draftHarness,
			proc: draftProc,
		} = await startAntigravitySessionInReviewTurn({
			taskId: "task-handover-draft",
			fakePty,
			cwd,
		});
		managerWithDraft.writeInput("task-handover-draft", Buffer.from("draft text", "utf8"));
		await managerWithDraft.detachHostedPtySessionsForRuntimeHandover({
			readHostedSessionOrphanReclamationEligibleAtEpochMs: (summary) =>
				resolveHostedSessionOrphanReclamationEligibleAtFromReclamationDeadlineRecords(
					[...draftHarness.records.values()],
					summary,
				),
		});
		expect(draftProc.publishedOrphanReclamationEligibleAt.at(-1)).toBeNull();
		draftHarness.unsubscribe();
	});

	it("空闲回收退出时向监听器传递 reason=inactivity_reclamation，且 applyAgentSessionReclamationOutcome 同步推送 onState", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 21, 0, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-exit-reason",
			fakePty,
			cwd,
		});
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		const exitEvents: Array<{ code: number | null; reason?: RuntimeTerminalWsExitReason }> = [];
		const stateUpdates: Array<RuntimeAgentSessionReclamationOutcome | null | undefined> = [];
		const detach = manager.attach("task-exit-reason", {
			onExit: (code, details) => {
				exitEvents.push({ code, reason: details?.reason });
			},
			onState: (summary) => {
				stateUpdates.push(summary.agentSessionRuntimeReclamationOutcome);
			},
		});

		advanceClock(61 * ONE_MINUTE_MS);
		const result = await harness.scheduler.runSweepNow();
		expect(result.reclaimedCount).toBe(1);
		expect(exitEvents).toEqual([{ code: 0, reason: "inactivity_reclamation" }]);
		expect(
			stateUpdates.some((outcome) => outcome?.reclamationTrigger === "response_generation_grace_period_expired"),
		).toBe(true);
		detach?.();
		harness.unsubscribe();
	});

	it("RVF F2：Claude 读屏非 dim 草稿（如方向键历史召回/tmux 输入）受保护，dim 占位提示不阻塞回收", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 21, 10, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: fakePty.spawner });
		managersToDispose.push(manager);
		const harness = createReclamationHarness(manager);
		await manager.startTaskSession({
			taskId: "task-claude-screen-draft",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd,
			prompt: "initial",
		});
		manager.transitionToReview("task-claude-screen-draft", "hook");

		// 模拟未经过 writeInput 文本字节（如上箭头召回历史或 tmux 直敲）的非 dim 草稿。
		fakePty.spawned[0]?.emitOutput(`\x1b[2J\x1b[H${CLAUDE_BORDER}\r\n❯\u00a0recalled draft\r\n${CLAUDE_BORDER}`);
		advanceClock(65 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect(fakePty.spawned[0]?.stopped).toBe(false);

		// 替换为全 dim 占位提示后，不应阻塞空闲回收。
		fakePty.spawned[0]?.emitOutput(
			`\x1b[2J\x1b[H${CLAUDE_BORDER}\r\n❯\u00a0\x1b[2mTry "refactor session-manager.ts"\x1b[0m\r\n${CLAUDE_BORDER}`,
		);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(1);
		expect(fakePty.spawned[0]?.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("RVF F3：打开 Codex 会话重锚待命起点时保留 initialStoppedAt 与 latestCodexStopHookBoundary，不破坏原生回合纠偏", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 21, 20, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: fakePty.spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "task-codex-reanchor",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd,
			prompt: "initial",
		});
		manager.transitionToReview("task-codex-reanchor", "hook");
		const stopAt = Date.now();
		const summaryBeforeOpen = manager.getSummary("task-codex-reanchor");
		expect(summaryBeforeOpen?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(stopAt);
		const incarnationId = summaryBeforeOpen?.runtimeSessionIncarnationId;
		if (!incarnationId) throw new Error("Expected runtimeSessionIncarnationId");

		// 工具活动发生在 Stop 之后 30 秒，用户打开发生在 Stop 之后 2 分钟。
		const toolActivityAt = stopAt + 30_000;
		advanceClock(2 * ONE_MINUTE_MS);
		const openedAt = Date.now();
		manager.noteUserActivityForIdleRetention("task-codex-reanchor", "task_opened", openedAt);

		const summaryAfterOpen = manager.getSummary("task-codex-reanchor");
		expect(summaryAfterOpen?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(openedAt);
		expect(summaryAfterOpen?.currentAgentProcessUserTurnIdleRetentionStarted?.initialStoppedAt).toBe(stopAt);
		expect(
			summaryAfterOpen &&
				canCorrectCodexReviewMisclassificationForSameNativeTurn(
					{
						...summaryAfterOpen,
						agentNativeConversationSessionIdentity: {
							sourceAgentId: "codex",
							nativeSessionId: "codex-native-1",
							transcriptPath: null,
							observedAt: stopAt - 10_000,
						},
					},
					{
						workspaceId: "workspace-human-retention",
						conversationSessionId: "task-codex-reanchor",
						canAcceptDirectInput: false,
						nativeSessionId: "codex-native-1",
						nativeTurnId: "turn-1",
						runtimeSessionIncarnationId: incarnationId,
						executionStatus: "running",
						threadStatus: "active",
						nativeTurnStatus: "inProgress",
						activeFlags: [],
						nativeTurnStartedAtMs: stopAt - 10_000,
						observedAtMs: openedAt + 1_000,
						latestSameNativeTurnPersistedToolActivityObservation: {
							observedAtMs: toolActivityAt,
							evidenceKind: "persisted_agent_transcript",
							activityKind: "tool_activity",
							nativeSessionId: "codex-native-1",
							eventId: "codex:codex-native-1:turn-1:tool-1",
						},
					},
				),
		).toBe(true);
	});

	it("RVF F8：空框近期按导航键后热交接不把孤儿回收期限永久置空，而是按重锚与近期窗口钳制", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 21, 30, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-handover-nav-key",
			fakePty,
			cwd,
		});
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		advanceClock(58 * ONE_MINUTE_MS);
		const navKeyAt = Date.now();
		// 按左方向键（不产生未提交正文，仅触发人类活动重锚与近期键入窗口）。
		manager.writeInput("task-handover-nav-key", Buffer.from("\x1b[D", "latin1"));
		await manager.detachHostedPtySessionsForRuntimeHandover({
			readHostedSessionOrphanReclamationEligibleAtEpochMs: (summary) =>
				resolveHostedSessionOrphanReclamationEligibleAtFromReclamationDeadlineRecords(
					[...harness.records.values()],
					summary,
				),
		});
		expect(proc.publishedOrphanReclamationEligibleAt.at(-1)).toBe(navKeyAt + ONE_HOUR_MS);
		harness.unsubscribe();
	});

	it("RVF F9：旧回合单键模态确认后，新回合空框按方向键不会把旧闩重新提拔为本回合草稿", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 21, 40, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: fakePty.spawner });
		managersToDispose.push(manager);
		const harness = createReclamationHarness(manager);
		await manager.startTaskSession({
			taskId: "task-gemini-nav-turn",
			agentId: "gemini",
			binary: "gemini",
			args: [],
			cwd,
			prompt: "initial",
		});
		manager.transitionToReview("task-gemini-nav-turn", "hook");

		// 回合 1 按下 "1" 确认模态（无回车）。
		manager.writeInput("task-gemini-nav-turn", Buffer.from("1", "utf8"));
		// 进入回合 2 并完成。
		advanceClock(ONE_MINUTE_MS);
		manager.transitionToRunning("task-gemini-nav-turn");
		advanceClock(ONE_MINUTE_MS);
		manager.transitionToReview("task-gemini-nav-turn", "hook");

		// 回合 2 在空框按一次左方向键：不应把回合 1 的残留闩归属到回合 2。
		advanceClock(2 * ONE_MINUTE_MS);
		manager.writeInput("task-gemini-nav-turn", Buffer.from("\x1b[D", "latin1"));

		advanceClock(61 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(1);
		expect(fakePty.spawned[0]?.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("RVF F10：Antigravity 输入空格再退格回空后，3 拍精确光标空框读屏可正常自愈并回收", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 21, 50, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const { manager, harness, proc } = await startAntigravitySessionInReviewTurn({
			taskId: "task-agy-space-bs",
			fakePty,
			cwd,
		});

		advanceClock(5 * ONE_MINUTE_MS);
		manager.writeInput("task-agy-space-bs", Buffer.from(" ", "utf8"));
		manager.writeInput("task-agy-space-bs", Buffer.from("\x7f", "utf8"));
		proc.emitOutput(renderAntigravityScreen([`> ${" ".repeat(78)}`], 1, 2));

		advanceClock(65 * ONE_MINUTE_MS);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(0);
		expect((await harness.scheduler.runSweepNow()).reclaimedCount).toBe(1);
		expect(proc.stopped).toBe(true);
		harness.unsubscribe();
	});

	it("RVF F1：运行时热接管后保留已确认的本回合未发草稿保护（含无读屏判空能力的 Gemini）", async () => {
		const baseTime = Date.UTC(2026, 11, 14, 22, 0, 0);
		useFakeClock(baseTime);

		const cwd = createTempDir();
		const fakePty = createFakePtyEnvironment();
		const oldManager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: fakePty.spawner });
		managersToDispose.push(oldManager);
		const oldHarness = createReclamationHarness(oldManager);
		await oldManager.startTaskSession({
			taskId: "task-adopted-draft",
			agentId: "gemini",
			binary: "gemini",
			args: [],
			cwd,
			prompt: "initial",
		});
		oldManager.transitionToReview("task-adopted-draft", "hook");

		// 用户在旧运行时键入未发送草稿，随后发生热交接。
		advanceClock(5 * ONE_MINUTE_MS);
		oldManager.writeInput("task-adopted-draft", Buffer.from("important draft across restart", "utf8"));
		await oldManager.detachHostedPtySessionsForRuntimeHandover({
			readHostedSessionOrphanReclamationEligibleAtEpochMs: (summary) =>
				resolveHostedSessionOrphanReclamationEligibleAtFromReclamationDeadlineRecords(
					[...oldHarness.records.values()],
					summary,
				),
		});
		const adoptionRecord = fakePty.spawned[0]?.publishedAdoptionRecords.at(-1);
		if (!adoptionRecord) throw new Error("Expected adoption record published on handover");
		expect(adoptionRecord.carriedActiveProcessStateFields.lastUncommittedInputTurnSequence).toBe(1);
		oldHarness.unsubscribe();

		// 新运行时接管同一个活进程：未再次键入，推进 65 分钟后草稿保护仍须生效。
		const newManager = new TerminalSessionManager();
		managersToDispose.push(newManager);
		let adoptedStopped = false;
		const adoptedOutcomes = await newManager.adoptHostedTerminalPtySessionsAfterRuntimeRestart([
			{
				taskId: "task-adopted-draft",
				hostedSessionKind: "task_agent_session",
				pid: fakePty.spawned[0]?.pid ?? 6101,
				cols: 80,
				rows: 24,
				spawnedAtEpochMs: baseTime,
				exitedWhileRuntimeWasAbsent: false,
				reclaimedByHostWhileRuntimeWasAbsent: false,
				retainedOutputStartByteOffset: 0,
				outputEndByteOffset: 0,
				terminalSessionAdoptionRecord: adoptionRecord,
				adoptHostedTerminalPtyProcess: async (handlers) => {
					let exited = false;
					return {
						pid: fakePty.spawned[0]?.pid ?? 6101,
						hasExited: () => exited,
						wasInterrupted: () => false,
						write: () => {},
						resize: () => {},
						pause: () => {},
						resume: () => {},
						stop: () => {
							adoptedStopped = true;
							exited = true;
							handlers.onExit({ exitCode: 0 });
						},
					};
				},
				terminateHostedTerminalPtyProcessAfterRefusedAdoption: () => {
					adoptedStopped = true;
				},
			},
		]);
		expect(adoptedOutcomes[0]?.adoptionOutcome).toBe("adopted_running_session");
		// 接管前按过什么键已不可知：只有占位提示能立即证明框空，空白读数仍要等人离开。
		const adoptedTracker = (
			newManager as unknown as {
				entries: Map<string, { active: { inputBoxOccupancyTracker: TerminalInputBoxOccupancyTrackerState } }>;
			}
		).entries.get("task-adopted-draft")?.active.inputBoxOccupancyTracker;
		if (!adoptedTracker) throw new Error("Expected adopted input box occupancy tracker");
		const provesEmpty = (composer: "empty" | "placeholder", outputChunkArrivalSequenceNumber: number) =>
			isClaudeFrameProofOfEmptyInputBox({
				trackerState: adoptedTracker,
				composer,
				outputChunkArrivalSequenceNumber,
				nowEpochMs: (adoptedTracker.lastInputAtEpochMs ?? Number.POSITIVE_INFINITY) + 3_000,
			});
		expect(provesEmpty("placeholder", 1)).toBe(true);
		expect(provesEmpty("placeholder", 0)).toBe(false);
		expect(provesEmpty("empty", 1)).toBe(false);

		advanceClock(65 * ONE_MINUTE_MS);
		expect(await newManager.inspectNativeExecutionBeforeReviewSessionReclamation("task-adopted-draft")).toBe(
			"defer_reclamation",
		);
		expect(adoptedStopped).toBe(false);

		// 用户按 Ctrl+C 清空草稿后，放行回收。
		newManager.writeInput("task-adopted-draft", Buffer.from("\u0003", "utf8"));
		advanceClock(6 * ONE_MINUTE_MS);
		expect(await newManager.inspectNativeExecutionBeforeReviewSessionReclamation("task-adopted-draft")).toBe(
			"allow_reclamation",
		);
	});
});
