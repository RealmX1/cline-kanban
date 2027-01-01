import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTaskInterruption } from "../../../src/core/task-interruption";
import { readTaskInterruptionDetails } from "../../../src/diagnostics/task-interruption-details";
import {
	hasClaudeTrustStartupEvidence,
	hasClaudeWorkspaceTrustPrompt,
	isClaudeOutputPastWorkspaceTrustPrompt,
	isClaudeTrustMenuVisible,
	readClaudeTrustSelection,
	shouldAutoConfirmClaudeWorkspaceTrust,
	WORKSPACE_TRUST_CONFIRM_DELAY_MS,
} from "../../../src/terminal/claude-workspace-trust";
import { hasCodexStartupPromptReady } from "../../../src/terminal/codex-readiness";
import {
	hasCodexWorkspaceTrustPrompt,
	shouldAutoConfirmCodexWorkspaceTrust,
} from "../../../src/terminal/codex-workspace-trust";
import {
	reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess,
	TerminalSessionManager,
} from "../../../src/terminal/session-manager";
import type {
	HostedTerminalPtyProcessSpawner,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";

const originalHome = process.env.HOME;
let tempHome: string | null = null;
const managersToDispose: TerminalSessionManager[] = [];

function setupTempHome(): string {
	tempHome = mkdtempSync(join(tmpdir(), "kanban-codex-workspace-trust-"));
	process.env.HOME = tempHome;
	return tempHome;
}

function createFakePtyEnvironment() {
	let adoptionRecord: unknown;
	const handles: TerminalPtyProcessHandle[] = [];
	const spawned: Array<{
		taskId: string;
		args: string[];
		writes: string[];
		stopped: boolean;
		emitOutput: (text: string) => void;
		exit: (exitCode?: number) => void;
	}> = [];
	const spawner: HostedTerminalPtyProcessSpawner = {
		async spawnHostedTerminalPtyProcess(options): Promise<TerminalPtyProcessHandle> {
			const writes: string[] = [];
			const record = {
				taskId: options.taskId,
				args: [...options.args],
				writes,
				stopped: false,
				emitOutput: (text: string) => options.onData(Buffer.from(text, "utf8")),
				exit: (exitCode = 0) => options.onExit({ exitCode }),
			};
			spawned.push(record);
			const handle: TerminalPtyProcessHandle = {
				pid: 50_000 + spawned.length,
				publishTerminalSessionAdoptionRecordForRuntimeRestart: (value) => {
					adoptionRecord = value;
				},
				write: (data: string | Buffer) => {
					writes.push(typeof data === "string" ? data : data.toString("utf8"));
				},
				resize: () => {},
				pause: () => {},
				resume: () => {},
				stop: () => {
					if (record.stopped) return;
					record.stopped = true;
					options.onExit({ exitCode: 0 });
				},
				hasExited: () => record.stopped,
				wasInterrupted: () => false,
			};
			handles.push(handle);
			return handle;
		},
	};
	return { spawned, spawner, handles, readRecord: () => adoptionRecord };
}

afterEach(() => {
	vi.useRealTimers();
	for (const manager of managersToDispose.splice(0)) {
		manager.dispose();
	}
	if (originalHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = originalHome;
	}
	if (tempHome) {
		rmSync(tempHome, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
		tempHome = null;
	}
});

describe("codex and claude workspace trust helpers", () => {
	const title = "Quick safety check: Is this a project you created or one you trust?";
	const no = `${title}\r\n ❯ No, exit\r\n   Yes, I trust this folder`;
	const yes = `${title}\r\n   No, exit\r\n ❯ Yes, I trust this folder`;
	const clear = "\u001b[2J\u001b[H";
	async function startClaude(trusted = true, prompt = "original prompt") {
		vi.useFakeTimers();
		const cwd = setupTempHome();
		const { spawned, spawner, handles, readRecord } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "first",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd,
			...(trusted ? { projectPath: cwd } : {}),
			prompt,
		});
		return { manager, pty: spawned[0], summary: () => manager.getSummary("first"), handle: handles[0], readRecord };
	}

	it.each([
		{ record: true, exitCode: null, output: yes },
		{ record: false, exitCode: null, output: yes },
		{ record: true, exitCode: 1, output: "Error: connection timed out" },
		{ record: true, exitCode: 0, output: `${title}\r\n${"─".repeat(60)}\r\n❯ 1. Prepare\r\n${"─".repeat(60)}` },
	])(
		"does not replay the confirmation key on hosted PTY adoption (record=$record, exit=$exitCode)",
		async ({ record, exitCode, output }) => {
			const { pty, summary, handle, readRecord } = await startClaude();
			pty.emitOutput(yes);
			await vi.advanceTimersByTimeAsync(150);
			expect(pty.writes).toEqual(["\r"]);
			const previous = summary();
			if (!previous?.pid || !previous.startedAt) throw new Error("缺少会话身份");
			// 接管会等终端镜像完成异步写入，不能冻结 xterm 的调度器。
			vi.useRealTimers();
			const adopted = new TerminalSessionManager();
			managersToDispose.push(adopted);
			adopted.hydrateFromRecord({ first: previous }, new Set(["first"]));
			await adopted.adoptHostedTerminalPtySessionsAfterRuntimeRestart([
				{
					taskId: "first",
					hostedSessionKind: "task_agent_session",
					pid: previous.pid,
					spawnedAtEpochMs: previous.startedAt,
					cols: 100,
					rows: 24,
					exitedWhileRuntimeWasAbsent: exitCode !== null,
					reclaimedByHostWhileRuntimeWasAbsent: false,
					retainedOutputStartByteOffset: 0,
					outputEndByteOffset: Buffer.byteLength(output),
					terminalSessionAdoptionRecord: record ? readRecord() : null,
					async adoptHostedTerminalPtyProcess(callbacks) {
						callbacks.onCatchUpOutput(Buffer.from(output));
						if (exitCode !== null) callbacks.onExit({ exitCode });
						return handle;
					},
					terminateHostedTerminalPtyProcessAfterRefusedAdoption: () => handle.stop({ force: true }),
				},
			]);
			if (exitCode === null) {
				await vi.waitFor(() => expect(adopted.getSummary("first")?.startupBlocker).toBe("claude_workspace_trust"));
			} else {
				expect(adopted.getSummary("first")?.exitCode).toBe(exitCode);
				expect(adopted.getSummary("first")?.startupBlocker).toBeUndefined();
			}
			expect(pty.writes).toEqual(["\r"]);
		},
	);

	it("requires a unique selected option on the current Claude menu", () => {
		expect(readClaudeTrustSelection(no)).toBe("down");
		expect(readClaudeTrustSelection(yes)).toBe("yes");
		expect(readClaudeTrustSelection(`${title}\r\n1. Yes, I trust this folder\r\n❯ 2. No, exit`)).toBe("up");
		expect(readClaudeTrustSelection(`${yes}\r\n❯ No, exit`)).toBe("unknown");
		expect(readClaudeTrustSelection("❯ Yes, I trust this folder")).toBe("unknown");
		const wrapped = "│ Is this a project you │\r\n│ created or one you trust? │\r\n│ ❯ Yes, proceed │";
		expect(hasClaudeTrustStartupEvidence(wrapped)).toBe(true);
		expect(readClaudeTrustSelection(wrapped)).toBe("yes");
		expect(isClaudeTrustMenuVisible(wrapped)).toBe(true);
		expect(isClaudeTrustMenuVisible(`${wrapped}\r\n❯\u00a0`)).toBe(false);
		expect(isClaudeTrustMenuVisible(`${wrapped}\r\n❯ Try a command`)).toBe(false);
		expect(isClaudeTrustMenuVisible("❯\u00a0\r\nYes, proceed")).toBe(false);
		expect(isClaudeTrustMenuVisible("Bypass permissions?\r\n❯ 1. No, exit\r\n  2. Yes, proceed")).toBe(false);
		for (const lastLine of ["❯ 2", "❯ Y", "❯ N", "> partial repaint"]) {
			expect(isClaudeOutputPastWorkspaceTrustPrompt(`${yes}\r\n${lastLine}`)).toBe(false);
		}
		expect(readClaudeTrustSelection("│ Do you trust this folder? │\n│ ❯ 1. Yes, proceed │\n│ 2. No, exit │")).toBe(
			"yes",
		);
	});

	it("waits for a split menu and does not misreport the cold-start banner or quoted prompt as unresolved trust", async () => {
		const { pty, summary } = await startClaude();
		pty.emitOutput("Is this a project you created or one you trust?\r\n❯ No, exit");
		await vi.advanceTimersByTimeAsync(170);
		expect(pty.writes).toEqual([]);
		pty.emitOutput("\r\n  Yes, I trust this folder");
		await vi.advanceTimersByTimeAsync(200);
		expect(pty.writes).toEqual(["\u001b[B"]);
		await vi.advanceTimersByTimeAsync(400);
		pty.emitOutput(clear + yes);
		await vi.advanceTimersByTimeAsync(250);
		expect(pty.writes).toEqual(["\u001b[B", "\r"]);
		pty.emitOutput(`${clear}Claude Code`);
		await vi.advanceTimersByTimeAsync(2500);
		expect(summary()?.turnOwner).toBe("agent");
		pty.emitOutput("\r\n❯ Investigate Yes, I trust this folder");
		await vi.advanceTimersByTimeAsync(1500);
		expect(summary()?.startupBlocker).toBeUndefined();
		expect(pty.writes).toHaveLength(2);
	});

	it.each([true, false])(
		"bounds programmatic input during trust (deferWhileUserTurn=%s)",
		async (deferWhileUserTurn) => {
			const { manager, pty } = await startClaude(false);
			pty.emitOutput(yes);
			await vi.advanceTimersByTimeAsync(300);
			const reasons: (string | null)[] = [];
			manager.submitTaskChatInputWhenReady("first", "new request", {
				idempotencyKey: "trust-delivery",
				deferWhileUserTurn,
				onDeliveryOutcome: (outcome) => {
					reasons.push(outcome.reason);
				},
			});
			await vi.advanceTimersByTimeAsync(185_000);
			expect(pty.writes).toEqual([]);
			expect(reasons).toEqual([
				deferWhileUserTurn ? "agent_awaiting_user_decision_timeout" : "terminal_prompt_readiness_timeout",
			]);
		},
	);

	it("retains the startup cause when the trust session is stopped or no longer recoverable", async () => {
		const { manager, pty, summary } = await startClaude(false);
		pty.emitOutput(yes);
		await vi.advanceTimersByTimeAsync(250);
		const pending = summary();
		if (!pending) throw new Error("缺少会话");
		const cold = reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(pending, {
			logsReconciliation: false,
		});
		expect(resolveTaskInterruption(cold)).toMatchObject({
			kind: "startup_exit",
			label: "目录信任未完成",
			observedAtMs: null,
		});
		manager.stopTaskSession("first");
		const stopped = summary();
		if (!stopped) throw new Error("缺少停止后的会话");
		const interruption = resolveTaskInterruption(stopped);
		if (!interruption) throw new Error("缺少启动中断");
		expect(interruption).toMatchObject({
			kind: "startup_exit",
			label: "目录信任未完成",
			observedAtMs: expect.any(Number),
		});
		const details = await readTaskInterruptionDetails(
			"test",
			{ ...interruption, taskId: "first", createdAt: 0 },
			stopped,
			interruption,
		);
		expect(details).toMatchObject({
			label: interruption.label,
			phase: "启动",
			observedAtMs: interruption.observedAtMs,
		});
	});

	it("keeps observing an unfinished question and a partial navigation repaint", async () => {
		const { pty } = await startClaude();
		pty.emitOutput("Do you trust this folder");
		await vi.advanceTimersByTimeAsync(150);
		pty.emitOutput("?\r\n❯ No, exit\r\n  Yes, I trust this folder");
		await vi.advanceTimersByTimeAsync(200);
		expect(pty.writes).toEqual(["\u001b[B"]);
		pty.emitOutput(`${clear}Claude Code`);
		await vi.advanceTimersByTimeAsync(400);
		pty.emitOutput(clear + yes);
		await vi.advanceTimersByTimeAsync(250);
		expect(pty.writes).toEqual(["\u001b[B", "\r"]);
	});

	it("keeps manual trust pending across an incomplete redraw until the composer appears", async () => {
		const { manager, pty, summary } = await startClaude(false);
		const handoff = summary()?.lastAgentConversationUserHandoffObservation;
		pty.emitOutput(yes);
		await vi.advanceTimersByTimeAsync(600);
		expect(summary()?.startupBlocker).toBe("claude_workspace_trust");
		expect(summary()?.lastAgentConversationUserHandoffObservation).toEqual(handoff);
		manager.writeInput("first", Buffer.from("\u001b[A"));
		pty.emitOutput(`${clear}Quick safety check:`);
		await vi.advanceTimersByTimeAsync(900);
		expect(summary()?.userTurnKind).toBe("needs_input");
		pty.emitOutput(clear + no);
		await vi.advanceTimersByTimeAsync(1000);
		expect(summary()?.startupBlocker).toBe("claude_workspace_trust");
		expect(pty.writes).toEqual(["\u001b[A"]);
		pty.emitOutput(`${clear}Claude Code\r\n❯ `);
		await vi.advanceTimersByTimeAsync(500);
		expect(summary()?.startupBlocker).toBeUndefined();
		expect(summary()?.turnOwner).toBe("agent");
	});

	it.each(["continue writing", "1. Prepare", "yes, continue", "no, skip"])(
		"does not keep a stale trust heading above the composer: %s",
		async (draft) => {
			const { manager, pty, summary } = await startClaude(false, "");
			pty.emitOutput(yes);
			await vi.advanceTimersByTimeAsync(500);
			manager.writeInput("first", Buffer.from("\r"));
			const border = "─".repeat(60);
			pty.emitOutput(`${clear}${title}\r\n${border}\r\n❯ ${draft}\r\n${border}`);
			await vi.advanceTimersByTimeAsync(800);
			expect(summary()?.startupBlocker).toBeUndefined();
			expect(summary()?.userTurnKind).toBe("review");
		},
	);

	it("preserves a startup error after Enter instead of masking it with a trust interruption", async () => {
		const { pty, summary } = await startClaude();
		pty.emitOutput(yes);
		await vi.advanceTimersByTimeAsync(250);
		expect(pty.writes).toEqual(["\r"]);
		pty.emitOutput(`${clear}Error: connection timed out`);
		pty.exit(1);
		// 退出末屏的错误类型由镜像异步补证。
		await vi.waitFor(() => {
			const stopped = summary();
			if (!stopped) throw new Error("缺少退出摘要");
			expect(stopped.startupBlocker).toBeUndefined();
			expect(resolveTaskInterruption(stopped)?.kind).toBe("connection_timeout");
		});
	});

	it("rechecks the menu after a partial redraw following automatic confirmation without repeating Enter", async () => {
		const { pty, summary } = await startClaude();
		pty.emitOutput(yes);
		await vi.advanceTimersByTimeAsync(250);
		pty.emitOutput(`${clear}Claude Code`);
		await vi.advanceTimersByTimeAsync(2000);
		expect(summary()?.startupBlocker).toBeUndefined();
		pty.emitOutput(clear + yes);
		await vi.advanceTimersByTimeAsync(1600);
		expect(summary()?.startupBlocker).toBe("claude_workspace_trust");
		expect(pty.writes).toEqual(["\r"]);
	});

	it("returns to review after manual trust on an empty Claude launch", async () => {
		const { manager, pty, summary } = await startClaude(false, "");
		expect(summary()?.userTurnKind).toBe("review");
		pty.emitOutput(yes);
		await vi.advanceTimersByTimeAsync(700);
		expect(summary()).toMatchObject({ userTurnKind: "needs_input", startupBlocker: "claude_workspace_trust" });
		manager.writeInput("first", Buffer.from("\r"));
		pty.emitOutput(`${clear}Claude Code\r\n❯ `);
		await vi.advanceTimersByTimeAsync(500);
		expect(summary()?.startupBlocker).toBeUndefined();
		expect(summary()).toMatchObject({ turnOwner: "user", liveness: "live", userTurnKind: "review" });
		expect(pty.writes).toEqual(["\r"]);
	});

	it("does not treat an echoed question in a Claude prompt as a trust menu", async () => {
		const { pty, summary } = await startClaude(true, "Investigate Do you trust this folder?");
		pty.emitOutput("❯ Investigate Do you trust this folder?");
		await vi.advanceTimersByTimeAsync(1100);
		expect(summary()?.startupBlocker).toBeUndefined();
		expect(summary()?.turnOwner).toBe("agent");
		expect(pty.writes).toEqual([]);
		pty.exit();
		expect(summary()?.startupBlocker).toBeUndefined();
	});

	it("stops waiting for trust when the current native Claude turn accepts the prompt", async () => {
		const { manager, pty, summary } = await startClaude(false);
		pty.emitOutput(yes);
		await vi.advanceTimersByTimeAsync(800);
		expect(summary()?.startupBlocker).toBe("claude_workspace_trust");
		const runtimeSessionIncarnationId = summary()?.runtimeSessionIncarnationId;
		if (!runtimeSessionIncarnationId) throw new Error("缺少测试进程代际");
		const nativeSessionId = "9878b147-3e2d-40f9-a24e-41d340504887";
		manager.applyAgentNativeConversationSessionIdentity("first", {
			sourceAgentId: "claude",
			nativeSessionId,
			transcriptPath: null,
			observedAt: Date.now(),
		});
		manager.confirmAcceptedAgentConversationInput("first", {
			runtimeSessionIncarnationId,
			nativeSessionId,
			observedAtMs: Date.now(),
			eventId: "accepted-after-trust",
			submittedPromptText: "original prompt",
		});
		expect(summary()?.turnOwner).toBe("agent");
		pty.emitOutput(clear + yes);
		await vi.advanceTimersByTimeAsync(900);
		expect(pty.writes).toEqual([]);
		expect(summary()?.startupBlocker).toBeUndefined();
		pty.exit();
		expect(summary()?.startupBlocker).toBeUndefined();
	});

	it("moves off No, verifies Yes before Enter, then leaves Claude's original argv prompt alone", async () => {
		const { pty, summary } = await startClaude();
		pty.emitOutput(no);
		await vi.advanceTimersByTimeAsync(150);
		expect(pty.writes).toEqual(["\u001b[B"]);
		pty.emitOutput(clear + yes);
		await vi.advanceTimersByTimeAsync(400);
		expect(pty.writes).toEqual(["\u001b[B", "\r"]);
		pty.emitOutput(`${clear}Claude Code\r\n❯ `);
		await vi.advanceTimersByTimeAsync(1500);
		expect(summary()?.turnOwner).toBe("agent");
		expect(summary()?.startupBlocker).toBeUndefined();
		expect(pty.args).toContain("original prompt");
		expect(pty.writes).toHaveLength(2);
	});

	it.each([true, false])(
		"hands an unresolved trust dialog to the user without idle auto-review (trusted=%s)",
		async (trusted) => {
			const { manager, pty, summary } = await startClaude(trusted);
			pty.emitOutput(yes);
			await vi.advanceTimersByTimeAsync(2000);
			expect(pty.writes).toEqual(trusted ? ["\r"] : []);
			expect(summary()).toMatchObject({
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "needs_input",
				startupBlocker: "claude_workspace_trust",
			});
			pty.emitOutput(clear + yes);
			await vi.advanceTimersByTimeAsync(330_000);
			expect(summary()?.userTurnKind).toBe("needs_input");
			expect(pty.writes).toEqual(trusted ? ["\r"] : []);
			manager.writeInput("first", Buffer.from("\r"));
			pty.emitOutput(`${clear}Claude Code\r\n❯ `);
			await vi.advanceTimersByTimeAsync(500);
			expect(summary()?.startupBlocker).toBeUndefined();
			expect(summary()?.turnOwner).toBe("agent");
		},
	);

	it("does not confirm an unchanged No or race with manual keys", async () => {
		const { manager, pty, summary } = await startClaude();
		pty.emitOutput(no);
		await vi.advanceTimersByTimeAsync(1000);
		expect(pty.writes).toEqual(["\u001b[B"]);
		expect(summary()?.userTurnKind).toBe("needs_input");
		manager.writeInput("first", Buffer.from("\u001b[B"));
		pty.emitOutput(clear + yes);
		await vi.advanceTimersByTimeAsync(500);
		expect(pty.writes).toEqual(["\u001b[B", "\u001b[B"]);
	});

	it("cancels scheduled confirmation on human takeover and marks even a clean exit as startup interruption", async () => {
		const { manager, pty, summary } = await startClaude();
		pty.emitOutput(yes);
		manager.writeInput("first", Buffer.from("\u001b[A"));
		await vi.advanceTimersByTimeAsync(250);
		pty.exit();
		expect(pty.writes).toEqual(["\u001b[A"]);
		expect(summary()).toMatchObject({
			turnOwner: "user",
			userTurnKind: "interrupted",
			startupBlocker: "claude_workspace_trust",
			interruptionEvidence: { kind: "startup_exit" },
		});
	});

	it("detects Codex trust prompt", () => {
		const codexPrompt = `
You are in /Users/saoud/.cline/worktrees/6df3a/mcp-swift-sdk

Do you trust the contents of this directory? Working with untrusted
contents comes with higher risk of prompt injection.

› 1. Yes, continue
  2. No, quit

Press enter to continue`;
		expect(hasCodexWorkspaceTrustPrompt(codexPrompt)).toBe(true);
	});

	it("detects Codex trust prompt with ANSI formatting", () => {
		const ansiPrompt =
			"Do you trust the \u001b[31mcontents\u001b[0m of this directory? Working with untrusted contents comes with higher risk of prompt injection.";
		expect(hasCodexWorkspaceTrustPrompt(ansiPrompt)).toBe(true);
	});

	it("aligns Codex and Claude auto-confirm helpers with unified workspace trust decision", () => {
		const home = setupTempHome();
		const taskWorktreePath = join(home, ".cline", "worktrees", "task-123", "context");
		const externalPath = join(home, "projects", "repo");

		// Default fallback (without explicit decision) trusts only kanban task worktrees, not external directories
		expect(shouldAutoConfirmCodexWorkspaceTrust("codex", taskWorktreePath)).toBe(true);
		expect(shouldAutoConfirmCodexWorkspaceTrust("codex", externalPath)).toBe(false);
		expect(shouldAutoConfirmCodexWorkspaceTrust("claude", taskWorktreePath)).toBe(false);

		expect(shouldAutoConfirmClaudeWorkspaceTrust("claude", taskWorktreePath)).toBe(true);
		expect(shouldAutoConfirmClaudeWorkspaceTrust("claude", externalPath)).toBe(false);
		expect(shouldAutoConfirmClaudeWorkspaceTrust("codex", taskWorktreePath)).toBe(false);

		// Explicit policy decision overrides worktree-only fallback
		expect(shouldAutoConfirmCodexWorkspaceTrust("codex", externalPath, true)).toBe(true);
		expect(shouldAutoConfirmCodexWorkspaceTrust("codex", taskWorktreePath, false)).toBe(false);
		expect(shouldAutoConfirmCodexWorkspaceTrust("claude", externalPath, true)).toBe(false);

		expect(shouldAutoConfirmClaudeWorkspaceTrust("claude", externalPath, true)).toBe(true);
		expect(shouldAutoConfirmClaudeWorkspaceTrust("claude", taskWorktreePath, false)).toBe(false);
		expect(shouldAutoConfirmClaudeWorkspaceTrust("codex", externalPath, true)).toBe(false);

		expect(hasClaudeWorkspaceTrustPrompt("Yes, I trust this folder")).toBe(true);
	});

	it("gates Codex and Claude trust prompt auto-confirmation in TerminalSessionManager by unified policy", async () => {
		vi.useFakeTimers();
		const home = setupTempHome();
		const registeredProject = join(home, "registered-repo");
		const externalDir = join(home, "unregistered-dir");
		mkdirSync(registeredProject, { recursive: true });
		mkdirSync(externalDir, { recursive: true });

		const { spawned, spawner } = createFakePtyEnvironment();
		let currentPolicy: "worktrees_and_registered_projects" | "allow_all" = "worktrees_and_registered_projects";
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readAgentWorkspaceTrustPolicy: async () => currentPolicy,
			listRegisteredProjectPaths: async () => [registeredProject],
		});
		managersToDispose.push(manager);

		const codexTrustOutput = "Do you trust the contents of this directory?\n› 1. Yes, continue\n";
		const claudeTrustOutput = "Do you trust the files in this folder?\n> 1. Yes, I trust this folder\n";

		// 1. Default policy + unregistered directory: Codex MUST NOT auto-confirm (tightened from legacy unconditional true)
		await manager.startTaskSession({
			taskId: "codex-unregistered-default",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: externalDir,
			prompt: "",
		});
		spawned[0].emitOutput(codexTrustOutput);
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[0].writes).toEqual([]);

		// 2. Default policy + registered project directory: Codex auto-confirms with "\r"
		await manager.startTaskSession({
			taskId: "codex-registered-default",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		spawned[1].emitOutput(codexTrustOutput);
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[1].writes).toEqual(["\r"]);

		// 3. Default policy + registered project directory: Claude auto-confirms with "\r"
		await manager.startTaskSession({
			taskId: "claude-registered-default",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		spawned[2].emitOutput(claudeTrustOutput);
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[2].writes).toEqual(["\r"]);

		// 4. Default policy + unregistered directory: Claude does NOT auto-confirm
		await manager.startTaskSession({
			taskId: "claude-unregistered-default",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: externalDir,
			prompt: "",
		});
		spawned[3].emitOutput(claudeTrustOutput);
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[3].writes).toEqual([]);

		// 5. allow_all policy + unregistered directory: Codex and Claude both auto-confirm
		currentPolicy = "allow_all";
		await manager.startTaskSession({
			taskId: "codex-unregistered-allow-all",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: externalDir,
			prompt: "",
		});
		spawned[4].emitOutput(codexTrustOutput);
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[4].writes).toEqual(["\r"]);

		await manager.startTaskSession({
			taskId: "claude-unregistered-allow-all",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: externalDir,
			prompt: "",
		});
		spawned[5].emitOutput(claudeTrustOutput);
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[5].writes).toEqual(["\r"]);
	});

	it("re-evaluates Codex trust when restart args override --cd to an unregistered directory", async () => {
		vi.useFakeTimers();
		const home = setupTempHome();
		const registeredProject = join(home, "registered-repo");
		const externalDir = join(home, "outside-unregistered");
		mkdirSync(registeredProject, { recursive: true });
		mkdirSync(externalDir, { recursive: true });

		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readAgentWorkspaceTrustPolicy: async () => "worktrees_and_registered_projects",
			listRegisteredProjectPaths: async () => [registeredProject],
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "codex-cd-override",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		await manager.refreshTaskTerminal({
			taskId: "codex-cd-override",
			agentId: "codex",
			binary: "codex",
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--cd", externalDir],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		expect(spawned[1].args).toContain("--cd");
		expect(spawned[1].args).toContain(externalDir);
		spawned[1].emitOutput("Do you trust the contents of this directory?\n› 1. Yes, continue\n");
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[1].writes).toEqual([]);
	});

	it("blocks Codex deferred startup prompt on wrapped narrow-screen trust prompt in unregistered directory", async () => {
		vi.useFakeTimers();
		const home = setupTempHome();
		const externalDir = join(home, "unregistered-narrow");
		mkdirSync(externalDir, { recursive: true });

		const wrappedTrustPrompt =
			"Do you trust\nthe contents\nof this\ndirectory?\n\n› 1. Yes, continue\n  2. No, quit\n";
		expect(hasCodexStartupPromptReady(wrappedTrustPrompt)).toBe(false);

		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readAgentWorkspaceTrustPolicy: async () => "worktrees_and_registered_projects",
			listRegisteredProjectPaths: async () => [],
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "codex-narrow-trust-guard",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: externalDir,
			prompt: "Investigate issue",
			startInPlanMode: true,
			cols: 18,
			rows: 24,
		});
		spawned[0].emitOutput(wrappedTrustPrompt);
		await vi.advanceTimersByTimeAsync(500);
		expect(spawned[0].writes).toEqual([]);
	});

	it("disarms Claude trust auto-confirm once normal interactive UI renders so user drafts never auto-submit", async () => {
		vi.useFakeTimers();
		const home = setupTempHome();
		const registeredProject = join(home, "registered-claude-repo");
		mkdirSync(registeredProject, { recursive: true });

		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readAgentWorkspaceTrustPolicy: async () => "worktrees_and_registered_projects",
			listRegisteredProjectPaths: async () => [registeredProject],
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "claude-no-spurious-enter",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		// Claude skips trust prompt and renders normal interactive prompt
		spawned[0].emitOutput("Claude Code v2.1\r\n❯ ");
		await vi.advanceTimersByTimeAsync(50);
		// User types a draft mentioning "trust this folder"
		spawned[0].emitOutput("\r\n❯ Should I trust this folder");
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 100);
		expect(spawned[0].writes).toEqual([]);
	});

	it("keeps Claude trust observer armed across split banner + trust prompt chunks, and disarms Codex after loading->ready screen clear", async () => {
		vi.useFakeTimers();
		const home = setupTempHome();
		const registeredProject = join(home, "registered-split-repo");
		mkdirSync(registeredProject, { recursive: true });

		// 历史普通文本含相关词但非连续信任短语时，不得阻塞 Codex 就绪判定
		expect(
			hasCodexStartupPromptReady("Do you want to trust the generated contents of this build directory?\n› "),
		).toBe(true);

		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readAgentWorkspaceTrustPolicy: async () => "worktrees_and_registered_projects",
			listRegisteredProjectPaths: async () => [registeredProject],
		});
		managersToDispose.push(manager);

		// 1. Claude 首 chunk 只有品牌头与框线，第二 chunk 才是信任弹窗 -> 仍应自动回车确认
		await manager.startTaskSession({
			taskId: "claude-split-banner-trust",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		spawned[0].emitOutput("╭────────────────╮\r\n│ Claude Code    │\r\n╰────────────────╯\r\n");
		await vi.advanceTimersByTimeAsync(50);
		spawned[0].emitOutput("Do you trust the files in this folder?\r\n❯ 1. Yes, I trust this folder\r\n");
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[0].writes).toEqual(["\r"]);

		// 2. Codex 先输出 model: loading 再清屏进入正常输入框 -> 立即撤防，后续草稿包含信任文案绝不误发回车
		await manager.startTaskSession({
			taskId: "codex-loading-then-ready-disarm",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		spawned[1].emitOutput("model: loading\r\n› ");
		await vi.advanceTimersByTimeAsync(20);
		spawned[1].emitOutput("\u001b[2J\u001b[H› ");
		await vi.advanceTimersByTimeAsync(20);
		spawned[1].emitOutput("Do you trust the contents of this directory?");
		await vi.advanceTimersByTimeAsync(WORKSPACE_TRUST_CONFIRM_DELAY_MS + 50);
		expect(spawned[1].writes).toEqual([]);
	});

	it("completes full trust resolution including registry lookup before stopping prior process on refreshTaskTerminal", async () => {
		const home = setupTempHome();
		const registeredProject = join(home, "registered-refresh-order");
		mkdirSync(registeredProject, { recursive: true });

		const events: string[] = [];
		let releaseRegistryLookup!: () => void;
		let registryCallCount = 0;
		const { spawned, spawner } = createFakePtyEnvironment();
		const wrappedSpawner: HostedTerminalPtyProcessSpawner = {
			async spawnHostedTerminalPtyProcess(options) {
				const handle = await spawner.spawnHostedTerminalPtyProcess(options);
				return {
					...handle,
					stop: () => {
						events.push(`stop:${spawned.length}`);
						handle.stop();
					},
				};
			},
		};
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: wrappedSpawner,
			readAgentWorkspaceTrustPolicy: async () => {
				events.push("read-policy");
				return "worktrees_and_registered_projects";
			},
			listRegisteredProjectPaths: async () => {
				registryCallCount += 1;
				events.push(`list-registry-start:${registryCallCount}`);
				if (registryCallCount === 2) {
					await new Promise<void>((resolve) => {
						releaseRegistryLookup = resolve;
					});
				}
				events.push(`list-registry-done:${registryCallCount}`);
				return [registeredProject];
			},
		});
		managersToDispose.push(manager);

		await manager.startTaskSession({
			taskId: "refresh-order-task",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		events.length = 0;

		const refreshPromise = manager.refreshTaskTerminal({
			taskId: "refresh-order-task",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: registeredProject,
			projectPath: registeredProject,
			prompt: "",
		});
		// Wait until refresh hits the suspended registry lookup
		for (let i = 0; i < 20 && !releaseRegistryLookup; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(events).toEqual(["read-policy", "list-registry-start:2"]);
		expect(spawned[0].stopped).toBe(false);

		releaseRegistryLookup();
		await refreshPromise;
		expect(events).toEqual(["read-policy", "list-registry-start:2", "list-registry-done:2", "stop:1"]);
	});
});
