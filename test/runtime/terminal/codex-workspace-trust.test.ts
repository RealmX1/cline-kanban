import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	hasClaudeWorkspaceTrustPrompt,
	shouldAutoConfirmClaudeWorkspaceTrust,
	WORKSPACE_TRUST_CONFIRM_DELAY_MS,
} from "../../../src/terminal/claude-workspace-trust";
import { hasCodexStartupPromptReady } from "../../../src/terminal/codex-readiness";
import {
	hasCodexWorkspaceTrustPrompt,
	shouldAutoConfirmCodexWorkspaceTrust,
} from "../../../src/terminal/codex-workspace-trust";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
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
	const spawned: Array<{
		taskId: string;
		args: string[];
		writes: string[];
		stopped: boolean;
		emitOutput: (text: string) => void;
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
			};
			spawned.push(record);
			return {
				pid: 50_000 + spawned.length,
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
		},
	};
	return { spawned, spawner };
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
