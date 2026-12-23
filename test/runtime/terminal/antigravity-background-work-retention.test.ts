import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeAgentSessionReclamationOutcome } from "../../../src/core/api-contract";
import * as retentionLogger from "../../../src/diagnostics/agent-session-retention-logger";
import type * as TaskSessionStartDiagnosticsModule from "../../../src/diagnostics/task-session-start-diagnostics-logger";
import * as tuiFreezeLogger from "../../../src/diagnostics/tui-freeze-logger";
import {
	trySnapshotDescendantPids,
	trySnapshotShellToolCommandDescendantPids,
} from "../../../src/server/agent-session-descendant-process-inspection";
import { createAgentSessionInactivityReclamationScheduler } from "../../../src/server/agent-session-inactivity-reclamation-scheduler";
import { deriveAgentSessionRetentionDeadlineTransition } from "../../../src/server/agent-session-response-generation-stop-observer";
import { resolveHostedSessionOrphanReclamationEligibleAtFromReclamationDeadlineRecords } from "../../../src/server/hosted-agent-session-orphan-reclamation-deadline-at-runtime-detach";
import { createTransportAwareAgentSessionReclamationExecutor } from "../../../src/server/transport-aware-agent-session-reclamation";
import type { PersistedAgentSessionReclamationDeadlineRecord } from "../../../src/state/agent-session-reclamation-deadline-store";
import {
	ANTIGRAVITY_TITLE_CALLBACK_SCRIPT,
	hasActiveAntigravityNativeBackgroundWork,
	isAntigravityActiveProcessEligibleForIdleStallAutoReview,
	readAntigravityTerminalStatus,
} from "../../../src/terminal/antigravity-terminal-status";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type {
	HostedTerminalPtyProcessSpawnRequest,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";
import {
	type ActiveProcessStateFieldsCarriedInAdoptionRecord,
	readAntigravityNativeBackgroundWorkObservationFromCarriedFields,
} from "../../../src/terminal/terminal-session-adoption-record-for-runtime-restart";

vi.mock("../../../src/diagnostics/task-session-start-diagnostics-logger", async (importOriginal) => ({
	...(await importOriginal<typeof TaskSessionStartDiagnosticsModule>()),
	recordTaskSessionStartDiagnostic: vi.fn(async () => {}),
	measureTaskSessionStartupPhase: vi.fn(async <T>(_context: unknown, run: () => Promise<T>) => await run()),
}));

const CONVERSATION_ID = "27f6a4af-5555-4226-90b0-7b6aee247cc9";
const INCARNATION_ID = "85a7582a-e3c1-47de-9738-ccafd4eb78c7";

const tempDirs: string[] = [];
const managersToDispose: TerminalSessionManager[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "kanban-agy-bg-retention-"));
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
	}> = [];
	const spawner = {
		spawnHostedTerminalPtyProcess: async (request: HostedTerminalPtyProcessSpawnRequest) => {
			let exited = false;
			const pid = 5900 + spawned.length + 1;
			const record = {
				request,
				writes: [] as string[],
				stopped: false,
				pid,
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
			};
			return handle;
		},
	};
	return { spawned, spawner };
}

function runTitleCallbackScript(payload: unknown, incarnationId = INCARNATION_ID): string {
	const dir = createTempDir();
	const scriptPath = join(dir, "terminal-title.cjs");
	writeFileSync(scriptPath, ANTIGRAVITY_TITLE_CALLBACK_SCRIPT, "utf8");
	return execFileSync(process.execPath, [scriptPath, incarnationId], {
		input: typeof payload === "string" ? payload : JSON.stringify(payload),
		encoding: "utf8",
	});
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

describe("Antigravity title 回调脚本、后台计数解析与接管字段读侧兼容", () => {
	it("输出非敏感的 bg=<tasks>,<subagents>,<pendingInputs> 与 mode=<cycleMode> 且不泄漏账号/路径/正文", () => {
		const output = runTitleCallbackScript({
			product: "antigravity",
			agent_state: "idle",
			conversation_id: CONVERSATION_ID,
			email: "secret-user@example.com",
			cwd: "/Users/secret/private-repo",
			cycle_mode: "plan",
			task_count: 2,
			pending_input_count: 3,
			subagents: [
				{ name: "secret-subagent-1", role: "Codebase Researcher", status: "running" },
				{ name: "secret-subagent-2", role: "Done Worker", status: "completed" },
				{ name: "secret-subagent-3", role: "Active Worker", status: "running" },
			],
		});
		expect(output).toBe(`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=2,2,3 mode=plan`);
		expect(output).not.toContain("secret");

		// 缺省/非法值归零；tool_confirmation_pending 保留 permission 态同时保留后台计数与 cycle_mode 白名单归一化
		expect(
			runTitleCallbackScript({
				product: "antigravity",
				agent_state: "idle",
				tool_confirmation_pending: true,
				conversation_id: CONVERSATION_ID,
				cycle_mode: "accept-edits",
				task_count: 1,
				pending_input_count: -4,
				subagents: [{ status: "completed" }, null],
			}),
		).toBe(`kanban-agy ${INCARNATION_ID} permission ${CONVERSATION_ID} bg=1,0,0 mode=accept-edits`);

		expect(
			runTitleCallbackScript({
				product: "antigravity",
				agent_state: "idle",
				conversation_id: CONVERSATION_ID,
				cycle_mode: "auto",
			}),
		).toBe(`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=0,0,0 mode=auto`);

		expect(
			runTitleCallbackScript({
				product: "antigravity",
				agent_state: "idle",
				conversation_id: "",
			}),
		).toBe(`kanban-agy ${INCARNATION_ID} idle - bg=0,0,0 mode=default`);

		// 未知 cycle_mode 一律收敛为 other，绝不把任意文本透出到终端标题
		const unknownModeOutput = runTitleCallbackScript({
			product: "antigravity",
			agent_state: "idle",
			conversation_id: CONVERSATION_ID,
			cycle_mode: "secret-custom-mode",
		});
		expect(unknownModeOutput).toBe(`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=0,0,0 mode=other`);
		expect(unknownModeOutput).not.toContain("secret");
	});

	it("readAntigravityTerminalStatus 兼容旧 4/5 段与新 6 段协议并正确判定事件、模式与空白会话绑定", () => {
		// 旧 4 段兼容
		expect(
			readAntigravityTerminalStatus(`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID}`, INCARNATION_ID),
		).toEqual({
			nativeSessionId: CONVERSATION_ID,
			terminalState: "idle",
			backgroundWork: null,
			cycleMode: null,
			event: { type: "agent.terminal-status-user-turn", reviewReason: "hook" },
		});

		// 5 段兼容：无后台工作 → 正常交棒，cycleMode 为 null
		expect(
			readAntigravityTerminalStatus(`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=0,0,0`, INCARNATION_ID),
		).toEqual({
			nativeSessionId: CONVERSATION_ID,
			terminalState: "idle",
			backgroundWork: { runningTaskCount: 0, runningSubagentCount: 0, pendingInputCount: 0 },
			cycleMode: null,
			event: { type: "agent.terminal-status-user-turn", reviewReason: "hook" },
		});

		// 新 6 段：白名单 cycleMode 原样解析
		for (const mode of ["default", "plan", "accept-edits", "auto", "other"] as const) {
			expect(
				readAntigravityTerminalStatus(
					`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=0,0,0 mode=${mode}`,
					INCARNATION_ID,
				),
			).toEqual({
				nativeSessionId: CONVERSATION_ID,
				terminalState: "idle",
				backgroundWork: { runningTaskCount: 0, runningSubagentCount: 0, pendingInputCount: 0 },
				cycleMode: mode,
				event: { type: "agent.terminal-status-user-turn", reviewReason: "hook" },
			});
		}

		// 新 5/6 段：idle + 运行中后台任务/子代理/待输入 → 保持 agent 回合，不误翻 review
		for (const token of ["bg=1,0,0", "bg=0,1,0", "bg=0,0,1"]) {
			const parsed = readAntigravityTerminalStatus(
				`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} ${token} mode=plan`,
				INCARNATION_ID,
			);
			expect(parsed?.event).toEqual({ type: "hook.to_in_progress" });
			expect(parsed?.cycleMode).toBe("plan");
			expect(hasActiveAntigravityNativeBackgroundWork(parsed?.backgroundWork)).toBe(true);
		}

		// id === "-" 且 idle + bg>0 时不清空会话绑定，也不触发 emptyComposerReady
		expect(readAntigravityTerminalStatus(`kanban-agy ${INCARNATION_ID} idle - bg=1,0,0`, INCARNATION_ID)).toEqual({
			nativeSessionId: undefined,
			terminalState: "idle",
			backgroundWork: { runningTaskCount: 1, runningSubagentCount: 0, pendingInputCount: 0 },
			cycleMode: null,
			event: { type: "hook.to_in_progress" },
		});

		// 模态待答（permission/authenticating/reviewing/error）即使带后台任务也必须显露待答状态
		expect(
			readAntigravityTerminalStatus(
				`kanban-agy ${INCARNATION_ID} permission ${CONVERSATION_ID} bg=1,1,0 mode=plan`,
				INCARNATION_ID,
			),
		).toEqual({
			nativeSessionId: CONVERSATION_ID,
			terminalState: "permission",
			backgroundWork: { runningTaskCount: 1, runningSubagentCount: 1, pendingInputCount: 0 },
			cycleMode: "plan",
			event: {
				type: "agent.terminal-status-user-turn",
				reviewReason: "attention",
				userTurnKindOverride: "permission",
			},
		});

		// 畸形 bg 字段、畸形 mode 字段、多余字段、不匹配 incarnation 一律拒绝
		expect(
			readAntigravityTerminalStatus(`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=1,2`, INCARNATION_ID),
		).toBeNull();
		expect(
			readAntigravityTerminalStatus(
				`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=-1,0,0`,
				INCARNATION_ID,
			),
		).toBeNull();
		expect(
			readAntigravityTerminalStatus(
				`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=0,0,0 extra`,
				INCARNATION_ID,
			),
		).toBeNull();
		expect(
			readAntigravityTerminalStatus(
				`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=0,0,0 mode=bogus`,
				INCARNATION_ID,
			),
		).toBeNull();
		expect(
			readAntigravityTerminalStatus(
				`kanban-agy ${INCARNATION_ID} idle ${CONVERSATION_ID} bg=0,0,0 mode=plan extra`,
				INCARNATION_ID,
			),
		).toBeNull();
		expect(
			readAntigravityTerminalStatus(`kanban-agy other-inc idle ${CONVERSATION_ID} bg=0,0,0`, INCARNATION_ID),
		).toBeNull();
	});

	it("isAntigravityActiveProcessEligibleForIdleStallAutoReview 严格拦截执行中与后台等待态（含 pendingInputCount）", () => {
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({ terminalState: "working", backgroundWork: null }),
		).toBe(false);
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({ terminalState: "tool_use", backgroundWork: null }),
		).toBe(false);
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({
				terminalState: "initializing",
				backgroundWork: null,
			}),
		).toBe(false);
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({ terminalState: null, backgroundWork: null }),
		).toBe(false);
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({
				terminalState: "idle",
				backgroundWork: { runningTaskCount: 1, runningSubagentCount: 0, pendingInputCount: 0 },
			}),
		).toBe(false);
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({
				terminalState: "idle",
				backgroundWork: { runningTaskCount: 0, runningSubagentCount: 1, pendingInputCount: 0 },
			}),
		).toBe(false);
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({
				terminalState: "idle",
				backgroundWork: { runningTaskCount: 0, runningSubagentCount: 0, pendingInputCount: 1 },
			}),
		).toBe(false);
		expect(
			isAntigravityActiveProcessEligibleForIdleStallAutoReview({
				terminalState: "idle",
				backgroundWork: { runningTaskCount: 0, runningSubagentCount: 0, pendingInputCount: 0 },
			}),
		).toBe(true);
	});

	it("readAntigravityNativeBackgroundWorkObservationFromCarriedFields 兼容缺失字段与畸形数据并保留 lastChangedAtMs", () => {
		expect(readAntigravityNativeBackgroundWorkObservationFromCarriedFields(null)).toBeNull();
		expect(
			readAntigravityNativeBackgroundWorkObservationFromCarriedFields(
				{} as ActiveProcessStateFieldsCarriedInAdoptionRecord,
			),
		).toBeNull();
		for (const bad of [
			"not-an-object",
			{
				runningTaskCount: -1,
				runningSubagentCount: 0,
				pendingInputCount: 0,
				observedAtMs: 100,
				activeSinceMs: null,
			},
			{
				runningTaskCount: 1.5,
				runningSubagentCount: 0,
				pendingInputCount: 0,
				observedAtMs: 100,
				activeSinceMs: null,
			},
			{
				runningTaskCount: 1,
				runningSubagentCount: 0,
				pendingInputCount: 0,
				observedAtMs: Number.NaN,
				activeSinceMs: null,
			},
		]) {
			expect(
				readAntigravityNativeBackgroundWorkObservationFromCarriedFields({
					antigravityNativeBackgroundWorkObservation: bad,
				} as unknown as ActiveProcessStateFieldsCarriedInAdoptionRecord),
			).toBeNull();
		}
		expect(
			readAntigravityNativeBackgroundWorkObservationFromCarriedFields({
				antigravityNativeBackgroundWorkObservation: {
					runningTaskCount: 1,
					runningSubagentCount: 2,
					pendingInputCount: 0,
					observedAtMs: 1_700_000_100_000,
					lastChangedAtMs: 1_700_000_050_000,
					activeSinceMs: 1_700_000_000_000,
				},
			} as unknown as ActiveProcessStateFieldsCarriedInAdoptionRecord),
		).toEqual({
			runningTaskCount: 1,
			runningSubagentCount: 2,
			pendingInputCount: 0,
			observedAtMs: 1_700_000_100_000,
			lastChangedAtMs: 1_700_000_050_000,
			activeSinceMs: 1_700_000_000_000,
		});
	});

	it("trySnapshotDescendantPids 在 win32 或 ps 异常时返回 null（绝不误报成 0 个后代）", async () => {
		expect(await trySnapshotDescendantPids(4242, { platform: "win32" })).toBeNull();
		expect(
			await trySnapshotDescendantPids(4242, {
				platform: "darwin",
				readProcessTable: async () => {
					throw new Error("ps unavailable");
				},
			}),
		).toBeNull();
		expect(
			await trySnapshotDescendantPids(4242, {
				platform: "darwin",
				readProcessTable: async () => "4242 1\n",
			}),
		).toEqual([]);
	});

	it("trySnapshotShellToolCommandDescendantPids 仅识别独立 pgid 的 shell 工具命令，排除常驻 MCP 与 helper 后代", async () => {
		const psWithShellAndMcp = [
			"68341 13840 68341 agy --settings {}",
			"70001 68341 68341 node /opt/mcp-server/index.js",
			"70002 68341 68341 node /opt/helper/worker.js",
			"90640 68341 90640 zsh -c npm run check",
		].join("\n");
		expect(
			await trySnapshotShellToolCommandDescendantPids(68341, {
				platform: "darwin",
				readProcessTable: async () => psWithShellAndMcp,
			}),
		).toEqual([90640]);

		const psWithOnlyMcp = [
			"68341 13840 68341 agy --settings {}",
			"70001 68341 68341 node /opt/mcp-server/index.js",
			"70002 68341 68341 node /opt/helper/worker.js",
		].join("\n");
		expect(
			await trySnapshotShellToolCommandDescendantPids(68341, {
				platform: "darwin",
				readProcessTable: async () => psWithOnlyMcp,
			}),
		).toEqual([]);
		expect(await trySnapshotShellToolCommandDescendantPids(68341, { platform: "win32" })).toBeNull();
	});
});

describe("Antigravity 后台等待三层保活、宽限期重锚、TOCTOU 竞态与旧版兼容", () => {
	it("idle + bg=1,0,0 保持 agent 回合、不伪造有效活动/交棒/待命起点；bg 归零后正常交棒且允许 1 小时回收", async () => {
		const cwd = createTempDir();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readDescendantPidsForRetentionDiagnostics: async () => [9001],
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "agy-bg-wait",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "run long tests",
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-bg-wait")?.runtimeSessionIncarnationId;
		expect(incarnation).toBeTruthy();

		// 启动后进入 working + 启动原生后台任务
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${CONVERSATION_ID} bg=1,0,0\u0007`);
		const duringWorking = manager.getSummary("agy-bg-wait");
		expect(duringWorking?.turnOwner).toBe("agent");
		expect(duringWorking?.lastEffectiveAgentConversationActivityObservation).toBeUndefined();

		// 主模型回复结束等待后台任务唤醒：agy 上报 idle + bg=1,0,0
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=1,0,0\u0007`);
		const duringWait = manager.getSummary("agy-bg-wait");
		expect(duringWait?.turnOwner).toBe("agent");
		expect(duringWait?.userTurnKind).toBeNull();
		expect(duringWait?.reviewReason).toBeNull();
		// 红线：不伪造有效活动、不写交棒、不写待命起点
		expect(duringWait?.lastEffectiveAgentConversationActivityObservation).toBeUndefined();
		expect(duringWait?.lastAgentConversationUserHandoffObservation).toBeUndefined();
		expect(duringWait?.currentAgentProcessUserTurnIdleRetentionStarted).toBeUndefined();
		// Layer 3 核验明确推迟回收
		expect(await manager.inspectNativeExecutionBeforeReviewSessionReclamation("agy-bg-wait")).toBe(
			"defer_reclamation",
		);

		// 后台任务完成，主模型回复结束并进入真正空闲 idle + bg=0,0,0
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${CONVERSATION_ID} bg=0,0,0\u0007`);
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=0,0,0\u0007`);
		const afterComplete = manager.getSummary("agy-bg-wait");
		expect(afterComplete?.turnOwner).toBe("user");
		expect(afterComplete?.userTurnKind).toBe("review");
		expect(afterComplete?.reviewReason).toBe("hook");
		expect(afterComplete?.lastAgentConversationUserHandoffObservation).toBeTruthy();
		expect(afterComplete?.currentAgentProcessUserTurnIdleRetentionStarted).toBeTruthy();
		// 真正空闲后允许正常 1 小时回收
		expect(await manager.inspectNativeExecutionBeforeReviewSessionReclamation("agy-bg-wait")).toBe(
			"allow_reclamation",
		);
	});

	it("带 seededConversationId 启动遇到 idle <seed> bg=1,0,0 时不误判 seededComposerReady", async () => {
		const cwd = createTempDir();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		const longPrompt = `种子会话延迟投递提示词\n${"x".repeat(13 * 1024)}`;
		await manager.startTaskSession({
			taskId: "agy-seed-bg",
			agentId: "antigravity",
			binary: "agy",
			args: ["--conversation", CONVERSATION_ID],
			cwd,
			prompt: longPrompt,
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-seed-bg")?.runtimeSessionIncarnationId;
		if (!incarnation) throw new Error("expected incarnation");

		// 仍在后台运行中：不进入 composerReady，也不提前粘贴发送
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=1,0,0\u0007`);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(proc.writes).toEqual([]);
	});

	it("manual_review 期间收到被动 idle bg=1,0,0 不会被弹回 running，同时仍保护在途后台不被回收", async () => {
		const cwd = createTempDir();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readDescendantPidsForRetentionDiagnostics: async () => [9005],
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "agy-manual-review",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "manual review test",
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-manual-review")?.runtimeSessionIncarnationId;
		if (!incarnation) throw new Error("expected incarnation");

		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=1,0,0\u0007`);
		expect(manager.getSummary("agy-manual-review")?.turnOwner).toBe("agent");

		// 用户手动移至 Review
		manager.transitionToReview("agy-manual-review", "manual_review");
		expect(manager.getSummary("agy-manual-review")?.turnOwner).toBe("user");
		expect(manager.getSummary("agy-manual-review")?.reviewReason).toBe("manual_review");

		// 被动 idle bg=1,0,0 刷新不得把卡片弹回 In Progress，但回收守卫仍推迟回收
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=1,0,0\u0007`);
		expect(manager.getSummary("agy-manual-review")?.turnOwner).toBe("user");
		expect(manager.getSummary("agy-manual-review")?.reviewReason).toBe("manual_review");
		expect(await manager.inspectNativeExecutionBeforeReviewSessionReclamation("agy-manual-review")).toBe(
			"defer_reclamation",
		);

		// 真正新回合（working）才回到 running
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${CONVERSATION_ID} bg=1,0,0\u0007`);
		expect(manager.getSummary("agy-manual-review")?.turnOwner).toBe("agent");
	});

	it("permission + 后台任务超 1 小时后归零：重新起算完整 1 小时宽限期（不即杀、不篡改历史交棒/有效活动）", async () => {
		vi.useFakeTimers();
		const baseTime = Date.parse("2026-12-09T00:00:00.000Z");
		vi.setSystemTime(baseTime);

		const cwd = createTempDir();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readDescendantPidsForRetentionDiagnostics: async () => [9002],
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "agy-perm-bg",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "work with background task",
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-perm-bg")?.runtimeSessionIncarnationId;
		if (!incarnation) throw new Error("expected incarnation");

		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${CONVERSATION_ID} bg=1,0,0\u0007`);
		const beforePerm = manager.getSummary("agy-perm-bg");
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} permission ${CONVERSATION_ID} bg=1,0,0\u0007`);
		const permSummary = manager.getSummary("agy-perm-bg");
		if (!permSummary) throw new Error("expected permSummary");
		expect(permSummary.turnOwner).toBe("user");
		expect(permSummary.userTurnKind).toBe("permission");
		const initialHandoffAt = permSummary.lastAgentConversationUserHandoffObservation?.observedAtMs;

		const initialTransition = deriveAgentSessionRetentionDeadlineTransition(beforePerm, permSummary, {
			nowMs: baseTime,
			gracePeriodMs: 60 * 60_000,
		});
		expect(initialTransition.kind).toBe("start_retention_deadline");
		if (initialTransition.kind !== "start_retention_deadline") throw new Error("expected deadline");

		const records: PersistedAgentSessionReclamationDeadlineRecord[] = [
			{
				recordId: `agy-perm-bg:${incarnation}:${initialTransition.input.agentResponseGenerationTurnSequence}`,
				...initialTransition.input,
				reclamationState: "grace_running",
				reclamationAttemptCount: 0,
				nextReclaimRetryAt: null,
				lastReclaimFailureReason: null,
				createdAt: baseTime,
				updatedAt: baseTime,
				schemaVersion: 1,
			},
		];
		const reclaimCalls: string[] = [];
		const scheduler = createAgentSessionInactivityReclamationScheduler({
			now: () => Date.now(),
			readUserTurnIdleProcessRetentionDurationMinutes: async () => 60,
			hasBackgroundAgentExecutionRequiringRetention: async () => false,
			getTaskSessionSummary: (_ws, taskId) => manager.getSummary(taskId),
			inspectNativeTurnExecutionBeforeReviewReclamation: async (_ws, taskId) =>
				await manager.inspectNativeExecutionBeforeReviewSessionReclamation(taskId),
			isSessionStillEligibleForScheduledReclamationSynchronously: (_ws, record) =>
				manager.isSessionStillEligibleForScheduledReclamationSynchronously(record),
			readAllDeadlineRecords: async () => ({ "ws-1": records }),
			refreshUserTurnIdleProcessRetentionDeadline: async (_ws, recordId, durationMinutes, updatedAt) => {
				const idx = records.findIndex((r) => r.recordId === recordId);
				const existing = idx >= 0 ? records[idx] : undefined;
				if (!existing) return null;
				const refreshed = {
					...existing,
					reclamationEligibleAt: existing.retentionAnchorAt + durationMinutes * 60_000,
					updatedAt,
				};
				records[idx] = refreshed;
				return refreshed;
			},
			updateReclamationProgress: async (_ws, recordId, input) => {
				const idx = records.findIndex((r) => r.recordId === recordId);
				const existing = idx >= 0 ? records[idx] : undefined;
				if (!existing) return null;
				const updated = { ...existing, reclamationState: input.reclamationState };
				records[idx] = updated;
				return updated;
			},
			supersedeRetentionDeadlines: async () => 1,
			markPendingUserDecisionsReclaimed: async () => 0,
			reclaimAgentSession: async (request): Promise<RuntimeAgentSessionReclamationOutcome> => {
				reclaimCalls.push(request.record.taskId);
				return {
					runtimeSessionIncarnationId: request.record.runtimeSessionIncarnationId,
					sessionTransport: "pty_terminal",
					reclamationTrigger: "response_generation_grace_period_expired",
					attemptedAt: request.attemptedAt,
					completedAt: request.attemptedAt + 5,
					rootProcessExitConfirmed: true,
					descendantProcessesExitConfirmed: true,
					survivingDescendantPids: [],
					usedForcefulEscalation: false,
					releasedResources: ["pty"],
					failureReason: null,
					nextRetryAt: null,
				};
			},
		});

		// T0 + 61m：后台任务仍在运行 → 必须推迟，绝不误杀
		vi.setSystemTime(baseTime + 61 * 60_000);
		await scheduler.runSweepNow();
		expect(reclaimCalls).toEqual([]);
		expect(proc.stopped).toBe(false);

		// T0 + 70m：后台任务归零但仍停在 permission → 重新锚定本代待命起点到 T0 + 70m，且不伪造有效活动或交棒
		const clearedAt = baseTime + 70 * 60_000;
		vi.setSystemTime(clearedAt);
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} permission ${CONVERSATION_ID} bg=0,0,0\u0007`);
		const afterCleared = manager.getSummary("agy-perm-bg");
		if (!afterCleared) throw new Error("expected afterCleared");
		expect(afterCleared.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt).toBe(clearedAt);
		expect(afterCleared.lastEffectiveAgentConversationActivityObservation).toBeUndefined();
		expect(afterCleared.lastAgentConversationUserHandoffObservation?.observedAtMs).toBe(initialHandoffAt);

		// FR1：在 stop observer 尚未落盘新期限前，旧锚点记录（T0）必须被同步终检与热交接孤儿期限投影共同拒绝
		const staleInitialRecord = records[0];
		if (!staleInitialRecord) throw new Error("expected staleInitialRecord");
		expect(manager.isSessionStillEligibleForScheduledReclamationSynchronously(staleInitialRecord)).toBe(false);
		expect(
			resolveHostedSessionOrphanReclamationEligibleAtFromReclamationDeadlineRecords(
				[staleInitialRecord],
				afterCleared,
			),
		).toBeNull();

		// stop observer 识别到新的待命锚点并就地刷新期限至 T0 + 130m
		const refreshedTransition = deriveAgentSessionRetentionDeadlineTransition(permSummary, afterCleared, {
			nowMs: clearedAt,
			gracePeriodMs: 60 * 60_000,
		});
		expect(refreshedTransition.kind).toBe("start_retention_deadline");
		if (refreshedTransition.kind !== "start_retention_deadline") throw new Error("expected refreshed deadline");
		records[0] = {
			...records[0],
			retentionAnchorAt: refreshedTransition.input.retentionAnchorAt,
			reclamationEligibleAt: refreshedTransition.input.reclamationEligibleAt,
			updatedAt: clearedAt,
		};

		// T0 + 71m：刚刚结束后台，必须享有完整 1 小时宽限，绝不立即强杀
		vi.setSystemTime(baseTime + 71 * 60_000);
		await scheduler.runSweepNow();
		expect(reclaimCalls).toEqual([]);

		// T0 + 131m（后台结束后满 1 小时）：正常触发 1 小时回收
		vi.setSystemTime(baseTime + 131 * 60_000);
		await scheduler.runSweepNow();
		expect(reclaimCalls).toEqual(["agy-perm-bg"]);
	});

	it("TOCTOU 防护：回收账本落盘或后代枚举期间收到新后台任务/恢复执行，同步终检阻断强杀", async () => {
		const cwd = createTempDir();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "agy-toctou-1",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "race test 1",
		});
		const proc1 = spawned[0];
		const inc1 = manager.getSummary("agy-toctou-1")?.runtimeSessionIncarnationId;
		if (!inc1) throw new Error("expected inc1");
		proc1.emitOutput(`\u001b]0;kanban-agy ${inc1} permission ${CONVERSATION_ID} bg=0,0,0\u0007`);
		const sum1 = manager.getSummary("agy-toctou-1");
		const nowMs = Date.now() + 65 * 60_000;

		const records1: PersistedAgentSessionReclamationDeadlineRecord[] = [
			{
				recordId: `agy-toctou-1:${inc1}:${sum1?.agentResponseGenerationTurnSequence ?? 1}`,
				taskId: "agy-toctou-1",
				agentId: "antigravity",
				sessionTransport: "pty_terminal",
				runtimeSessionIncarnationId: inc1,
				agentResponseGenerationTurnSequence: sum1?.agentResponseGenerationTurnSequence ?? 1,
				retentionAnchorKind: "agent_response_generation_stopped",
				retentionAnchorAt: nowMs - 65 * 60_000,
				responseGenerationStopSignalConfidence: "harness_turn_complete",
				reclamationEligibleAt: nowMs - 5 * 60_000,
				reclamationState: "grace_running",
				reclamationAttemptCount: 0,
				nextReclaimRetryAt: null,
				lastReclaimFailureReason: null,
				createdAt: nowMs - 65 * 60_000,
				updatedAt: nowMs - 65 * 60_000,
				schemaVersion: 1,
			},
		];
		const reclaimMock = vi.fn();
		const markDecisionsMock = vi.fn(async () => 0);
		let injectedDuringReclaiming = false;
		const scheduler1 = createAgentSessionInactivityReclamationScheduler({
			now: () => nowMs,
			readUserTurnIdleProcessRetentionDurationMinutes: async () => 60,
			hasBackgroundAgentExecutionRequiringRetention: async () => false,
			getTaskSessionSummary: (_ws, taskId) => manager.getSummary(taskId),
			inspectNativeTurnExecutionBeforeReviewReclamation: async (_ws, taskId) =>
				await manager.inspectNativeExecutionBeforeReviewSessionReclamation(taskId),
			isSessionStillEligibleForScheduledReclamationSynchronously: (_ws, record) =>
				manager.isSessionStillEligibleForScheduledReclamationSynchronously(record),
			readAllDeadlineRecords: async () => ({ "ws-1": records1 }),
			refreshUserTurnIdleProcessRetentionDeadline: async (_ws, recordId) =>
				records1.find((r) => r.recordId === recordId) ?? null,
			updateReclamationProgress: async (_ws, recordId, input) => {
				const idx = records1.findIndex((r) => r.recordId === recordId);
				const existing = idx >= 0 ? records1[idx] : undefined;
				if (!existing) return null;
				const updated = { ...existing, reclamationState: input.reclamationState };
				records1[idx] = updated;
				// 在写 reclaiming 期间注入 permission bg=1,0,0（turnOwner 与 turnSequence 均未变）
				if (input.reclamationState === "reclaiming" && !injectedDuringReclaiming) {
					injectedDuringReclaiming = true;
					proc1.emitOutput(`\u001b]0;kanban-agy ${inc1} permission ${CONVERSATION_ID} bg=1,0,0\u0007`);
				}
				return updated;
			},
			supersedeRetentionDeadlines: async () => 1,
			markPendingUserDecisionsReclaimed: markDecisionsMock,
			reclaimAgentSession: reclaimMock,
		});

		await scheduler1.runSweepNow();
		expect(markDecisionsMock).not.toHaveBeenCalled();
		expect(reclaimMock).not.toHaveBeenCalled();
		expect(proc1.stopped).toBe(false);
		expect(records1[0]?.reclamationState).toBe("grace_running");

		// 场景 2：在真实 transport-aware 执行器异步枚举后代进程期间，会话恢复 working bg=1,0,0 → 执行器同步拦截，绝不调用 forceStop
		await manager.startTaskSession({
			taskId: "agy-toctou-2",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "race test 2",
		});
		const proc2 = spawned[1];
		const inc2 = manager.getSummary("agy-toctou-2")?.runtimeSessionIncarnationId;
		if (!inc2) throw new Error("expected inc2");
		proc2.emitOutput(`\u001b]0;kanban-agy ${inc2} idle ${CONVERSATION_ID} bg=0,0,0\u0007`);
		const sum2 = manager.getSummary("agy-toctou-2");
		const anchor2 = sum2?.currentAgentProcessUserTurnIdleRetentionStarted?.stoppedAt ?? Date.now();
		const nowMs2 = anchor2 + 65 * 60_000;
		const records2: PersistedAgentSessionReclamationDeadlineRecord[] = [
			{
				recordId: `agy-toctou-2:${inc2}:${sum2?.agentResponseGenerationTurnSequence ?? 1}`,
				taskId: "agy-toctou-2",
				agentId: "antigravity",
				sessionTransport: "pty_terminal",
				runtimeSessionIncarnationId: inc2,
				agentResponseGenerationTurnSequence: sum2?.agentResponseGenerationTurnSequence ?? 1,
				retentionAnchorKind: "agent_response_generation_stopped",
				retentionAnchorAt: anchor2,
				responseGenerationStopSignalConfidence: "harness_turn_complete",
				reclamationEligibleAt: anchor2 + 60 * 60_000,
				reclamationState: "grace_running",
				reclamationAttemptCount: 0,
				nextReclaimRetryAt: null,
				lastReclaimFailureReason: null,
				createdAt: anchor2,
				updatedAt: anchor2,
				schemaVersion: 1,
			},
		];
		const supersededIds: string[] = [];
		const unmarkedCalls: Array<{ workspaceId: string; taskId: string; reclaimedAt: number }> = [];
		const executor = createTransportAwareAgentSessionReclamationExecutor({
			getTerminalManager: () => manager,
			getAcpTaskSessionService: () => null,
			snapshotDescendantPids: async () => {
				// 枚举后代期间会话恢复执行并快速结束新回合（turn N -> N+1），同时在账本落盘新回合期限
				proc2.emitOutput(`\u001b]0;kanban-agy ${inc2} working ${CONVERSATION_ID} bg=1,0,0\u0007`);
				proc2.emitOutput(`\u001b]0;kanban-agy ${inc2} idle ${CONVERSATION_ID} bg=0,0,0\u0007`);
				const newerTurnSequence = manager.getSummary("agy-toctou-2")?.agentResponseGenerationTurnSequence ?? 2;
				records2.push({
					recordId: `agy-toctou-2:${inc2}:${newerTurnSequence}`,
					taskId: "agy-toctou-2",
					agentId: "antigravity",
					sessionTransport: "pty_terminal",
					runtimeSessionIncarnationId: inc2,
					agentResponseGenerationTurnSequence: newerTurnSequence,
					retentionAnchorKind: "agent_response_generation_stopped",
					retentionAnchorAt: nowMs2,
					responseGenerationStopSignalConfidence: "harness_turn_complete",
					reclamationEligibleAt: nowMs2 + 60 * 60_000,
					reclamationState: "grace_running",
					reclamationAttemptCount: 0,
					nextReclaimRetryAt: null,
					lastReclaimFailureReason: null,
					createdAt: nowMs2,
					updatedAt: nowMs2,
					schemaVersion: 1,
				});
				return [9999];
			},
			isProcessAlive: () => false,
		});
		const scheduler2 = createAgentSessionInactivityReclamationScheduler({
			now: () => nowMs2,
			readUserTurnIdleProcessRetentionDurationMinutes: async () => 60,
			hasBackgroundAgentExecutionRequiringRetention: async () => false,
			getTaskSessionSummary: (_ws, taskId) => manager.getSummary(taskId),
			inspectNativeTurnExecutionBeforeReviewReclamation: async (_ws, taskId) =>
				await manager.inspectNativeExecutionBeforeReviewSessionReclamation(taskId),
			isSessionStillEligibleForScheduledReclamationSynchronously: (_ws, record) =>
				manager.isSessionStillEligibleForScheduledReclamationSynchronously(record),
			readAllDeadlineRecords: async () => ({ "ws-1": [...records2] }),
			refreshUserTurnIdleProcessRetentionDeadline: async (_ws, recordId) =>
				records2.find((r) => r.recordId === recordId) ?? null,
			updateReclamationProgress: async (_ws, recordId, input) => {
				const idx = records2.findIndex((r) => r.recordId === recordId);
				const existing = idx >= 0 ? records2[idx] : undefined;
				if (!existing) return null;
				const updated = { ...existing, reclamationState: input.reclamationState };
				records2[idx] = updated;
				return updated;
			},
			supersedeRetentionDeadlines: async (_ws, taskId) => {
				supersededIds.push(taskId);
				return 1;
			},
			markPendingUserDecisionsReclaimed: async () => 1,
			unmarkPendingUserDecisionsReclaimed: async (workspaceId, taskId, reclaimedAt) => {
				unmarkedCalls.push({ workspaceId, taskId, reclaimedAt });
				return 1;
			},
			reclaimAgentSession: executor,
		});

		const result2 = await scheduler2.runSweepNow();
		expect(proc2.stopped).toBe(false);
		expect(result2.reclaimedCount).toBe(0);
		expect(result2.failedCount).toBe(0);
		expect(result2.supersededStaleCount).toBe(1);
		// FR2：仅作废旧 recordId，绝不按 taskId 清掉新回合的 live 期限
		expect(supersededIds).toEqual([]);
		expect(records2[0]?.reclamationState).toBe("superseded");
		expect(records2[1]?.reclamationState).toBe("grace_running");
		// FR3：终止取消后必须撤销本次尝试写入的待答 reclaimedAt
		expect(unmarkedCalls).toEqual([{ workspaceId: "ws-1", taskId: "agy-toctou-2", reclaimedAt: nowMs2 }]);
	});

	it("热接管旧版 4 段标题 Antigravity 会话（无 bg 计数）：有存活后代时保守推迟回收，无后代时照常放行 1 小时回收", async () => {
		const cwd = createTempDir();
		let currentDescendants: number[] | null = [9100, 9101];
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readDescendantPidsForRetentionDiagnostics: async () => currentDescendants,
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "agy-legacy-4field",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "legacy task",
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-legacy-4field")?.runtimeSessionIncarnationId;
		if (!incarnation) throw new Error("expected incarnation");

		// 模拟旧版 4 段标题（不带 bg=...）
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID}\u0007`);
		expect(manager.getSummary("agy-legacy-4field")?.turnOwner).toBe("user");
		expect(await manager.inspectNativeExecutionBeforeReviewSessionReclamation("agy-legacy-4field")).toBe(
			"defer_reclamation",
		);

		// 后代进程全部结束后，照常允许 1 小时回收
		currentDescendants = [];
		expect(await manager.inspectNativeExecutionBeforeReviewSessionReclamation("agy-legacy-4field")).toBe(
			"allow_reclamation",
		);
	});

	it("attemptIdleStallAutoReview 在 working / tool_use / 后台等待期间超 5 分钟不误翻 idle_stall，真正 idle 卡住时仍自愈", async () => {
		vi.useFakeTimers();
		const baseTime = Date.parse("2026-12-09T00:00:00.000Z");
		vi.setSystemTime(baseTime);

		const cwd = createTempDir();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "agy-stall-guard",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "long work",
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-stall-guard")?.runtimeSessionIncarnationId;
		if (!incarnation) throw new Error("expected incarnation");

		const runStallScan = async () => {
			await (manager as unknown as { scanForStalls: () => Promise<void> }).scanForStalls();
		};

		// 1. working 超过 6 分钟：不得误翻 idle_stall
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${CONVERSATION_ID} bg=0,0,0\u0007`);
		vi.setSystemTime(baseTime + 6 * 60_000);
		await runStallScan();
		expect(manager.getSummary("agy-stall-guard")?.turnOwner).toBe("agent");
		expect(manager.getSummary("agy-stall-guard")?.reviewReason).toBeNull();

		// 2. tool_use 超过 12 分钟：不得误翻 idle_stall
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} tool_use ${CONVERSATION_ID} bg=0,0,0\u0007`);
		vi.setSystemTime(baseTime + 12 * 60_000);
		await runStallScan();
		expect(manager.getSummary("agy-stall-guard")?.turnOwner).toBe("agent");

		// 3. idle + 后台任务运行中超过 20 分钟：不得误翻 idle_stall，也不得误打 [tui-freeze] stall-detected
		const stallLogSpy = vi.spyOn(tuiFreezeLogger, "logTuiFreezeWarning").mockImplementation(() => {});
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=1,0,0\u0007`);
		vi.setSystemTime(baseTime + 20 * 60_000);
		await runStallScan();
		expect(manager.getSummary("agy-stall-guard")?.turnOwner).toBe("agent");
		expect(manager.getSummary("agy-stall-guard")?.reviewReason).toBeNull();
		expect(stallLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("stall-detected"));

		// 4. 真正无后台任务且已 idle，但 summary 因异常滞留在 agent 回合超过 6 分钟 → 仍允许 idle_stall 自愈
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=0,0,0\u0007`);
		manager.transitionToRunning("agy-stall-guard");
		expect(manager.getSummary("agy-stall-guard")?.turnOwner).toBe("agent");
		vi.setSystemTime(baseTime + 30 * 60_000);
		await runStallScan();
		expect(manager.getSummary("agy-stall-guard")?.turnOwner).toBe("user");
		expect(manager.getSummary("agy-stall-guard")?.reviewReason).toBe("idle_stall");
	});

	it("主路径 idle + bg=1,0,0 在卡顿扫描周期可达 suspected_stale_background_task_count 告警，重复无变化标题不重置静默计时，且按 15 分钟节流", async () => {
		vi.useFakeTimers();
		const baseTime = Date.parse("2026-12-09T00:00:00.000Z");
		vi.setSystemTime(baseTime);

		const warnSpy = vi.spyOn(retentionLogger, "logAgentSessionRetentionWarning").mockImplementation(() => {});

		const cwd = createTempDir();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			automaticFailureContinuationWorkspaceId: "ws-diag",
			hostedTerminalPtyProcessSpawner: spawner,
			readDescendantPidsForRetentionDiagnostics: async () => [],
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "agy-stale-diag",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd,
			prompt: "stale test",
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-stale-diag")?.runtimeSessionIncarnationId;
		if (!incarnation) throw new Error("expected incarnation");

		const runStallScan = async () => {
			await (manager as unknown as { scanForStalls: () => Promise<void> }).scanForStalls();
		};

		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=1,0,0\u0007`);
		expect(manager.getSummary("agy-stale-diag")?.turnOwner).toBe("agent");

		// 30 分钟后：未满 60 分钟阈值，不误报陈旧告警
		vi.setSystemTime(baseTime + 30 * 60_000);
		await runStallScan();
		expect(warnSpy).toHaveBeenCalledTimes(0);

		// 60 分钟时重发一次完全相同的 idle bg=1,0,0（如窗口聚焦/配额刷新），不得重置 lastChangedAtMs 静默窗口
		vi.setSystemTime(baseTime + 60 * 60_000);
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${CONVERSATION_ID} bg=1,0,0\u0007`);

		// 65 分钟后经真实 scanForStalls 主路径触发 suspected_stale_background_task_count=true 告警，仍 fail-safe 保持保活
		vi.setSystemTime(baseTime + 65 * 60_000);
		await runStallScan();
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("suspected_stale_background_task_count=true"));
		expect(manager.getSummary("agy-stale-diag")?.turnOwner).toBe("agent");

		// 5 分钟后再次扫描 → 15 分钟节流不重复刷屏
		vi.setSystemTime(baseTime + 70 * 60_000);
		await runStallScan();
		expect(warnSpy).toHaveBeenCalledTimes(1);
	});
});
