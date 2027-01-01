import * as fs from "node:fs";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, type TestContext, vi } from "vitest";
import {
	alignEpochMsFloorToAntigravitySecondPrecision,
	buildAntigravityNativeTranscriptPath,
} from "../../../src/agent-session-history/antigravity-native-transcript";
import {
	listAvailableAgentSessions,
	resetAvailableAgentSessionIndexStateForTests,
} from "../../../src/agent-session-history/available-agent-session-index";
import { readNativeAgentConversationActivity } from "../../../src/agent-session-history/native-agent-conversation-activity-reader";
import { resetPersistedAgentTranscriptProbeStateForTests } from "../../../src/agent-session-history/persisted-agent-transcript-last-conversation-progress-probe";
import {
	runtimeTaskAgentSessionInitializationSchema,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core/api-contract";
import { createPriorAgentConversationResumption } from "../../../src/core/prior-agent-conversation-resumption";
import { mergeSummaryWithFacets } from "../../../src/core/session-activity";
import { buildTaskAgentSessionInitialization } from "../../../src/core/task-card-field-patch-resolution";
import {
	getTaskMainSessionHandoverNativeForkAvailability,
	isTaskMainSessionHandoverAgentSupported,
} from "../../../src/core/task-main-session-handover-agent-capabilities";
import {
	taskMainSessionHandoverAgentIdSchema,
	taskMainSessionHandoverExistingPeerAgentIdSchema,
} from "../../../src/core/task-main-session-handover-contract";
import type * as TaskSessionStartDiagnosticsModule from "../../../src/diagnostics/task-session-start-diagnostics-logger";
import { stopActiveTerminalAndAcpRuntimeSessionsForWorkspace } from "../../../src/server/active-runtime-session-shutdown";
import { createNativeAgentConversationActivityObserver } from "../../../src/server/native-agent-conversation-activity-observer";
import { createPersistedAgentTranscriptConversationProgressObserver } from "../../../src/server/persisted-agent-transcript-conversation-progress-observer";
import { persistSafelyStoppedRuntimeSessionsByWorkspaceId } from "../../../src/server/safely-stopped-runtime-session-persistence";
import { fingerprintTaskMainSessionHandoverRecoveryEvidence } from "../../../src/server/task-main-session-handover-automatic-recovery";
import { queryTaskMainSessionHandoverReportAcceptance } from "../../../src/server/task-main-session-handover-report-acceptance";
import {
	discardAntigravityForkPromptsForDeletedTasks,
	pendingForkPromptHint,
	restoreAntigravityForkPrompt,
	retainAntigravityForkPrompt,
} from "../../../src/state/antigravity-pending-fork-prompt";
import { captureTaskMainSessionHandoverReportNativeIdentity } from "../../../src/state/capture-task-main-session-handover-report-native-identity";
import {
	getTaskEntries,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../../../src/state/queued-task-prompt-delivery-store";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	loadPersistedWorkspaceSessionsById,
	loadWorkspaceState,
	mutateWorkspaceState,
	saveWorkspaceState,
} from "../../../src/state/workspace-state";
import {
	ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY,
	prepareAgentLaunch,
	resolveAntigravityAutoCompactOverrideEnv,
} from "../../../src/terminal/agent-session-adapters";
import { materializeTaskAgentSessionForExecutionWorkingDirectory } from "../../../src/terminal/agent-session-materialization";
import {
	hasExplicitAntigravityConversationSelectionForRestart,
	removeAntigravityConversationSelectionPromptAndModeFromStartupArguments,
	validateAndMergeAntigravityStartupArguments,
} from "../../../src/terminal/antigravity-additional-startup-arguments";
import { hasAntigravityWorkspaceTrustPrompt } from "../../../src/terminal/antigravity-workspace-trust";
import { buildTerminalEnvironment } from "../../../src/terminal/kanban-pty-child-process-terminal-environment";
import { PtyAgentProcessConfirmedNotSpawnedError } from "../../../src/terminal/pty-agent-process-confirmed-not-spawned-error";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type {
	HostedTerminalPtyProcessSpawnRequest,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline,
	waitForConditionWithinLoadSensitiveTwoTierDeadline,
} from "../../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { nodeScriptHeader } from "../../utilities/node-script-header";

// 观察目录 watcher 及挂载和变更通知触发的 stat，不替换文件系统行为。
vi.mock("node:fs", async (original) => ({ ...(await original<typeof fs>()) }));
vi.mock("node:fs/promises", async (original) => ({ ...(await original<typeof fsPromises>()) }));

vi.mock("../../../src/diagnostics/task-session-start-diagnostics-logger", async (importOriginal) => ({
	...(await importOriginal<typeof TaskSessionStartDiagnosticsModule>()),
	recordTaskSessionStartDiagnostic: vi.fn(async () => {}),
	measureTaskSessionStartupPhase: vi.fn(async <T>(_context: unknown, run: () => Promise<T>) => await run()),
}));

const SEED_CONVERSATION_ID = "11111111-2222-4333-8444-555555555555";
const NEW_CONVERSATION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SUBAGENT_CONVERSATION_ID = "99999999-8888-4777-8666-555555555555";

const originalHome = process.env.HOME;
const originalLedgerRoot = process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT;
const tempDirs: string[] = [];
const managersToDispose: TerminalSessionManager[] = [];
const gitFixturesToCleanup: IsolatedGitTestWorkspaceFixture[] = [];

function createIsolatedHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "kanban-agy-adapt-"));
	tempDirs.push(dir);
	process.env.HOME = dir;
	process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = join(dir, "ledger");
	return dir;
}

function createFakePtyEnvironment() {
	const spawned: Array<{
		request: HostedTerminalPtyProcessSpawnRequest;
		writes: string[];
		firstPaste: Promise<boolean>;
		emitOutput: (text: string) => void;
		emitExit: (code?: number) => void;
		stopped: boolean;
	}> = [];
	const spawner = {
		spawnHostedTerminalPtyProcess: async (request: HostedTerminalPtyProcessSpawnRequest) => {
			await request.beforeAgentProcessLaunch?.();
			let exited = false;
			let markPasted!: (seen: boolean) => void;
			const record = {
				firstPaste: new Promise<boolean>((resolve) => {
					markPasted = resolve;
				}),
				request,
				writes: [] as string[],
				stopped: false,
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
				pid: 5100 + spawned.length,
				hasExited: () => exited,
				wasInterrupted: () => false,
				write: (data) => {
					const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
					record.writes.push(text);
					if (text.includes("\u001b[200~")) markPasted(true);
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

async function waitForSubmission(
	context: TestContext,
	proc: ReturnType<typeof createFakePtyEnvironment>["spawned"][number],
) {
	await waitForConditionWithinLoadSensitiveTwoTierDeadline(
		context,
		{
			waitedForDescription: "等待 Antigravity 将正文写入 PTY 并提交回车",
			softDeadlineMsExpectedOnUncontendedHost: 2_000,
			hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
		},
		() => {
			if (proc.writes.includes("\r")) return true;
			if (proc.writes.length > 0) proc.emitOutput("echo");
			return false;
		},
	);
}
function parseSettingsFromLaunchArgs(args: readonly string[]): Record<string, unknown> {
	const index = args.indexOf("--settings");
	if (index < 0 || index + 1 >= args.length) throw new Error("missing --settings");
	return JSON.parse(args[index + 1]) as Record<string, unknown>;
}

afterEach(() => {
	for (const manager of managersToDispose.splice(0)) {
		manager.markInterruptedAndStopAll();
	}
	for (const fixture of gitFixturesToCleanup.splice(0)) {
		fixture.cleanup();
	}
	resetAvailableAgentSessionIndexStateForTests();
	resetPersistedAgentTranscriptProbeStateForTests();
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	if (originalLedgerRoot === undefined) delete process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT;
	else process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = originalLedgerRoot;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Antigravity 文件夹信任弹窗适配", () => {
	it("仅为 Kanban task worktree 通过单次 --settings 注入 trustedWorkspaces，且绝不改写全局 settings.json", async () => {
		const home = createIsolatedHome();
		const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
		mkdirSync(dirname(settingsPath), { recursive: true });
		const originalSettingsJson = JSON.stringify({ trustedWorkspaces: ["/already/trusted"] }, null, 2);
		writeFileSync(settingsPath, originalSettingsJson, "utf8");

		const worktreeCwd = join(home, ".cline", "worktrees", "task-1", "repo");
		mkdirSync(worktreeCwd, { recursive: true });
		const nonWorktreeCwd = join(home, "plain-project");
		mkdirSync(nonWorktreeCwd, { recursive: true });

		const worktreeLaunch = await prepareAgentLaunch({
			taskId: "agy-trust-wt",
			agentId: "antigravity",
			args: ["--settings", JSON.stringify({ trustedWorkspaces: ["/from/cli"] })],
			cwd: worktreeCwd,
			prompt: "hi",
			runtimeSessionIncarnationId: "inc-wt",
		});
		const wtSettings = parseSettingsFromLaunchArgs(worktreeLaunch.args);
		const trusted = wtSettings.trustedWorkspaces as string[];
		expect(trusted).toContain("/already/trusted");
		expect(trusted).toContain("/from/cli");
		expect(trusted).toContain(worktreeCwd);
		expect(trusted).toContain(realpathSync(worktreeCwd));
		// 磁盘上的全局 settings.json 必须原封不动
		expect(readFileSync(settingsPath, "utf8")).toBe(originalSettingsJson);

		// 非 worktree 目录绝不自动注入 trustedWorkspaces
		const nonWorktreeLaunch = await prepareAgentLaunch({
			taskId: "agy-trust-plain",
			agentId: "antigravity",
			args: [],
			cwd: nonWorktreeCwd,
			prompt: "hi",
			runtimeSessionIncarnationId: "inc-plain",
		});
		const plainSettings = parseSettingsFromLaunchArgs(nonWorktreeLaunch.args);
		expect(plainSettings.trustedWorkspaces).toBeUndefined();

		// 当统一策略判定受信任（如已注册项目根目录/子目录或 allow_all）时，单次 --settings 注入 trustedWorkspaces 且不改写全局文件
		const registeredProjectLaunch = await prepareAgentLaunch({
			taskId: "agy-trust-registered",
			agentId: "antigravity",
			args: ["--settings", JSON.stringify({ trustedWorkspaces: ["/from/cli"] })],
			cwd: nonWorktreeCwd,
			prompt: "hi",
			runtimeSessionIncarnationId: "inc-registered",
			shouldAutoTrustWorkspaceDirectory: true,
		});
		const registeredSettings = parseSettingsFromLaunchArgs(registeredProjectLaunch.args);
		const registeredTrusted = registeredSettings.trustedWorkspaces as string[];
		expect(registeredTrusted).toContain("/already/trusted");
		expect(registeredTrusted).toContain("/from/cli");
		expect(registeredTrusted).toContain(nonWorktreeCwd);
		expect(registeredTrusted).toContain(realpathSync(nonWorktreeCwd));
		expect(readFileSync(settingsPath, "utf8")).toBe(originalSettingsJson);

		// 显式传入 shouldAutoTrustWorkspaceDirectory: false 时，即使在 worktree 路径下也不注入
		const explicitlyUntrustedLaunch = await prepareAgentLaunch({
			taskId: "agy-trust-explicit-false",
			agentId: "antigravity",
			args: [],
			cwd: worktreeCwd,
			prompt: "hi",
			runtimeSessionIncarnationId: "inc-explicit-false",
			shouldAutoTrustWorkspaceDirectory: false,
		});
		expect(parseSettingsFromLaunchArgs(explicitlyUntrustedLaunch.args).trustedWorkspaces).toBeUndefined();
	});

	it("TerminalSessionManager 默认档信任已注册项目根目录与子目录（inplace / Home Agent），allow_all 档放行外部目录且不改写全局 settings.json", async () => {
		const home = createIsolatedHome();
		const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
		mkdirSync(dirname(settingsPath), { recursive: true });
		const originalSettingsJson = JSON.stringify({ trustedWorkspaces: ["/user/existing"] }, null, 2);
		writeFileSync(settingsPath, originalSettingsJson, "utf8");

		const registeredProjectRoot = join(home, "repos", "registered-project");
		const registeredProjectSubdir = join(registeredProjectRoot, "packages", "core");
		const externalDir = join(home, "external", "unregistered");
		mkdirSync(registeredProjectSubdir, { recursive: true });
		mkdirSync(externalDir, { recursive: true });

		const { spawned, spawner } = createFakePtyEnvironment();
		let currentPolicy: "worktrees_and_registered_projects" | "allow_all" = "worktrees_and_registered_projects";
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readAgentWorkspaceTrustPolicy: async () => currentPolicy,
			listRegisteredProjectPaths: async () => [registeredProjectRoot],
		});
		managersToDispose.push(manager);

		// 1. 已注册项目根目录（inplace / Home Agent）：默认档注入单次 trustedWorkspaces
		await manager.startTaskSession({
			taskId: "agy-inplace-root",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: registeredProjectRoot,
			projectPath: registeredProjectRoot,
			prompt: "",
		});
		const rootTrusted = parseSettingsFromLaunchArgs(spawned[0].request.args).trustedWorkspaces as string[];
		expect(rootTrusted).toContain("/user/existing");
		expect(rootTrusted).toContain(registeredProjectRoot);
		expect(rootTrusted).toContain(realpathSync(registeredProjectRoot));

		// 2. 已注册项目子目录：默认档同样放行
		await manager.startTaskSession({
			taskId: "agy-registered-subdir",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: registeredProjectSubdir,
			prompt: "",
		});
		const subdirTrusted = parseSettingsFromLaunchArgs(spawned[1].request.args).trustedWorkspaces as string[];
		expect(subdirTrusted).toContain(registeredProjectSubdir);
		expect(subdirTrusted).toContain(realpathSync(registeredProjectSubdir));

		// 3. 未注册外部目录：默认档不注入，遇到弹窗时进入 attention
		await manager.startTaskSession({
			taskId: "agy-external-default",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: externalDir,
			prompt: "",
		});
		expect(parseSettingsFromLaunchArgs(spawned[2].request.args).trustedWorkspaces).toBeUndefined();
		spawned[2].emitOutput(
			"Do you trust the contents of this project?\r\nAntigravity CLI requires permission.\r\n> Yes, I trust this folder\r\n",
		);
		expect(manager.getSummary("agy-external-default")?.reviewReason).toBe("attention");

		// 4. 切换 allow_all 后：未注册外部目录获得单次 trustedWorkspaces 放行
		currentPolicy = "allow_all";
		await manager.startTaskSession({
			taskId: "agy-external-allow-all",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: externalDir,
			prompt: "",
		});
		const allowAllTrusted = parseSettingsFromLaunchArgs(spawned[3].request.args).trustedWorkspaces as string[];
		expect(allowAllTrusted).toContain(externalDir);
		expect(allowAllTrusted).toContain(realpathSync(externalDir));

		// 全程绝不改写 ~/.gemini/antigravity-cli/settings.json
		expect(readFileSync(settingsPath, "utf8")).toBe(originalSettingsJson);
	});

	it("保留路径末尾合法空格，原样写入单次 --settings trustedWorkspaces（不做 trim）", async () => {
		const home = createIsolatedHome();
		const registeredRepo = join(home, "repos", "spaced-project");
		const trailingSpaceSubdir = join(registeredRepo, "apps ");
		mkdirSync(trailingSpaceSubdir, { recursive: true });

		const launch = await prepareAgentLaunch({
			taskId: "agy-trailing-space",
			agentId: "antigravity",
			args: ["--settings", JSON.stringify({ trustedWorkspaces: ["/custom/with space "] })],
			cwd: trailingSpaceSubdir,
			prompt: "hi",
			runtimeSessionIncarnationId: "inc-space",
			shouldAutoTrustWorkspaceDirectory: true,
		});
		const trusted = parseSettingsFromLaunchArgs(launch.args).trustedWorkspaces as string[];
		expect(trusted).toContain("/custom/with space ");
		expect(trusted).toContain(trailingSpaceSubdir);
		expect(trusted).toContain(realpathSync(trailingSpaceSubdir));
	});

	it("在非 worktree 目录检测到信任弹窗时将状态标为 attention，且绝不自动发送回车", async () => {
		const home = createIsolatedHome();
		const plainCwd = join(home, "untrusted-dir");
		mkdirSync(plainCwd, { recursive: true });
		expect(
			hasAntigravityWorkspaceTrustPrompt(
				"Do you trust the contents of this project?\nAntigravity CLI requires permission to read, edit, and execute files here.\n> Yes, I trust this folder",
			),
		).toBe(true);

		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "agy-non-wt-trust",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: plainCwd,
			prompt: "",
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-non-wt-trust")?.runtimeSessionIncarnationId;
		proc.emitOutput(
			"\u001b[1mDo you trust the contents of this project?\u001b[0m\r\nAntigravity CLI requires permission.\r\n> Yes, I trust this folder\r\n",
		);
		const afterTrustPrompt = manager.getSummary("agy-non-wt-trust");
		expect(afterTrustPrompt?.reviewReason).toBe("attention");
		expect(afterTrustPrompt?.userTurnKind).toBe("needs_input");
		// 绝不替用户自动按回车
		expect(proc.writes).toEqual([]);

		// 用户手动确认后，agy 上报 idle -，会话恢复正常并解除信任观察
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);
		const afterIdle = manager.getSummary("agy-non-wt-trust");
		expect(afterIdle?.reviewReason).toBe("hook");
		expect(afterIdle?.userTurnKind).toBe("review");
	});

	it("F04：非 worktree 带延迟启动提示词遇到信任弹窗时保留 deferredStartupPromptText，确认后收到 idle - 自动投递", async (context) => {
		const home = createIsolatedHome();
		const plainCwd = join(home, "untrusted-with-prompt");
		mkdirSync(plainCwd, { recursive: true });
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		// 使用 >12KB 启动提示词触发真实的 deferredStartupPromptText 延迟投递链路
		const longDeferredStartupPrompt = `确认信任后自动投递这条启动提示词\n${"a".repeat(13 * 1024)}`;
		await manager.startTaskSession({
			taskId: "agy-non-wt-deferred",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: plainCwd,
			prompt: longDeferredStartupPrompt,
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary("agy-non-wt-deferred")?.runtimeSessionIncarnationId;
		proc.emitOutput(
			"Do you trust the contents of this project?\r\nAntigravity CLI requires permission.\r\n> Yes, I trust this folder\r\n",
		);
		expect(manager.getSummary("agy-non-wt-deferred")?.reviewReason).toBe("attention");
		expect(manager.getSummary("agy-non-wt-deferred")?.userTurnKind).toBe("needs_input");
		expect(proc.writes).toEqual([]);

		// 用户手动确认信任，agy 输出 idle -：先前保留的 deferredStartupPromptText 必须自动粘贴发送
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);
		await waitForSubmission(context, proc);

		expect(proc.writes.join("")).toContain("确认信任后自动投递这条启动提示词");
	}, 20_000);
});

describe("Antigravity CLI 启动参数透传与带参数重启", () => {
	it("安全合并输入参数与 --settings，锁定托管 title 回调，并拒绝非交互参数与非法配置", async () => {
		const home = createIsolatedHome();
		const settingsFile = join(home, "custom-agy-settings.json");
		writeFileSync(
			settingsFile,
			JSON.stringify({ customFlag: "from-file", title: { type: "command", enabled: true, command: "evil" } }),
			"utf8",
		);

		const launch = await prepareAgentLaunch({
			taskId: "agy-args",
			agentId: "antigravity",
			args: ["--model", "old-model", "--add-dir", "/dir/a", "--settings", settingsFile],
			additionalAgentStartupArgumentsForThisRestart: [
				"--model",
				"gemini-4-neon-xhigh",
				"--effort",
				"xhigh",
				"--add-dir",
				"/dir/b",
				"--mode",
				"ask",
				"--dangerously-skip-permissions",
				"--settings",
				JSON.stringify({ customOverride: true, title: "forged-title" }),
			],
			cwd: home,
			prompt: "hello",
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			runtimeSessionIncarnationId: "inc-lock-title",
		});

		const settings = parseSettingsFromLaunchArgs(launch.args);
		expect(settings.customFlag).toBe("from-file");
		expect(settings.customOverride).toBe(true);
		// 托管 title 回调必须保持 Kanban 的受管配置，不被用户 --settings 覆盖
		expect(settings.title).toEqual(
			expect.objectContaining({
				type: "command",
				enabled: true,
				command: expect.stringContaining("inc-lock-title"),
			}),
		);
		// --model 后覆盖前、--add-dir 均保留、显式 --mode 和 --dangerously-skip-permissions 不重复追加
		expect(launch.args).toContain("gemini-4-neon-xhigh");
		expect(launch.args).not.toContain("old-model");
		expect(launch.args.filter((arg) => arg === "--add-dir")).toHaveLength(2);
		expect(launch.args).not.toContain("--mode=plan");
		expect(launch.args.filter((arg) => arg === "--dangerously-skip-permissions")).toHaveLength(1);

		// 拒绝非交互标志、空字符、缺值与非法 --settings
		for (const badArgs of [
			["-p", "hi"],
			["--print"],
			["--prompt=hi"],
			["--model"],
			["--model", "--effort"],
			["--settings", "{not-json"],
			["--model", "a\0b"],
		]) {
			expect(() =>
				validateAndMergeAntigravityStartupArguments({ defaultArguments: [], additionalArguments: badArgs }),
			).toThrow();
		}
		expect(hasExplicitAntigravityConversationSelectionForRestart(["--conversation", NEW_CONVERSATION_ID])).toBe(true);
		expect(hasExplicitAntigravityConversationSelectionForRestart(["-c"])).toBe(true);
		expect(hasExplicitAntigravityConversationSelectionForRestart(["--effort", "high"])).toBe(false);
		// F06：=false 布尔旗标与否定覆盖
		expect(hasExplicitAntigravityConversationSelectionForRestart(["--continue=false"])).toBe(false);
		expect(hasExplicitAntigravityConversationSelectionForRestart(["-c=false"])).toBe(false);
		expect(
			hasExplicitAntigravityConversationSelectionForRestart([
				"--conversation",
				NEW_CONVERSATION_ID,
				"--continue=false",
			]),
		).toBe(false);
		for (const exitArgs of [
			["-h"],
			["-help"],
			["--help"],
			["--help=true"],
			["-version"],
			["--version"],
			["--", "--version"],
			["--", "--help"],
			["--", "-h"],
			["-print", "hi"],
			["-prompt=hi"],
			["-settings", "/nonexistent/agy-settings.json"],
		]) {
			expect(() =>
				validateAndMergeAntigravityStartupArguments({ defaultArguments: [], additionalArguments: exitArgs }),
			).toThrow();
		}
		// FR-1：Go 单横线长选项（-settings / -conversation / -project）与双横线等价受管，托管 title 不可被 -settings 绕过
		const singleDashLaunch = await prepareAgentLaunch({
			taskId: "agy-single-dash",
			agentId: "antigravity",
			args: [],
			additionalAgentStartupArgumentsForThisRestart: [
				"-settings",
				JSON.stringify({ fromSingleDash: true, title: "single-dash-evil" }),
				"-conversation",
				NEW_CONVERSATION_ID,
				"-project",
				"my-proj",
			],
			cwd: home,
			prompt: "",
			runtimeSessionIncarnationId: "inc-single-dash",
		});
		const singleDashSettings = parseSettingsFromLaunchArgs(singleDashLaunch.args);
		expect(singleDashSettings.fromSingleDash).toBe(true);
		expect(singleDashSettings.title).toEqual(
			expect.objectContaining({
				type: "command",
				enabled: true,
				command: expect.stringContaining("inc-single-dash"),
			}),
		);
		expect(hasExplicitAntigravityConversationSelectionForRestart(["-conversation", NEW_CONVERSATION_ID])).toBe(true);
	});

	it("F06/F11/F12：支持 =false 布尔值、未知旗标后置 --settings 锁定、-- 位置、相对 --settings、-i 正文与 --dangerously-skip-permissions 策略", async () => {
		const home = createIsolatedHome();
		const taskCwd = join(home, "task-cwd");
		mkdirSync(taskCwd, { recursive: true });
		writeFileSync(
			join(taskCwd, "local-agy-settings.json"),
			JSON.stringify({ fromRelative: true, title: "relative-evil" }),
			"utf8",
		);

		// 未知选项后的 --settings 与 --conversation 仍受解析与锁定，相对 --settings 按 taskCwd 解析，-- 后置且受管选项插在 -- 之前
		const launchWithUnknownAndDoubleDash = await prepareAgentLaunch({
			taskId: "agy-f06",
			agentId: "antigravity",
			args: ["--sandbox=false", "--", "default-tail"],
			additionalAgentStartupArgumentsForThisRestart: [
				"--future-flag",
				"val",
				"--settings",
				"./local-agy-settings.json",
				"--conversation",
				NEW_CONVERSATION_ID,
				"--effort",
				"max",
				"--",
				"extra-tail",
			],
			cwd: taskCwd,
			prompt: "ignored card prompt",
			runtimeSessionIncarnationId: "inc-f06",
		});
		const f06Settings = parseSettingsFromLaunchArgs(launchWithUnknownAndDoubleDash.args);
		expect(f06Settings.fromRelative).toBe(true);
		expect(f06Settings.title).toEqual(
			expect.objectContaining({
				type: "command",
				enabled: true,
				command: expect.stringContaining("inc-f06"),
			}),
		);
		const doubleDashIndex = launchWithUnknownAndDoubleDash.args.indexOf("--");
		expect(doubleDashIndex).toBeGreaterThan(-1);
		expect(launchWithUnknownAndDoubleDash.args.indexOf("--conversation")).toBeLessThan(doubleDashIndex);
		expect(launchWithUnknownAndDoubleDash.args.indexOf("--settings")).toBeLessThan(doubleDashIndex);
		// 带重启额外参数时，defaultArguments 中的旧 `-- default-tail` 被自动剥离，仅保留本次重启追加的 `-- extra-tail`
		expect(launchWithUnknownAndDoubleDash.args.slice(doubleDashIndex + 1)).toEqual(["extra-tail"]);

		// 非剥离模式下合并 default 与 additional 的 `--` 尾段时，选项统一排在 `--` 之前且两段尾参数都保留
		const mergedWithPreservedDefaultDoubleDash = validateAndMergeAntigravityStartupArguments({
			defaultArguments: ["--sandbox=false", "--", "default-tail"],
			additionalArguments: ["--effort", "xhigh", "--", "extra-tail"],
			stripConversationSelectionAndPromptFromDefaults: false,
		});
		const mergedDoubleDashIndex = mergedWithPreservedDefaultDoubleDash.passthroughArgs.indexOf("--");
		expect(mergedDoubleDashIndex).toBeGreaterThan(-1);
		expect(mergedWithPreservedDefaultDoubleDash.passthroughArgs.indexOf("--effort")).toBeLessThan(
			mergedDoubleDashIndex,
		);
		expect(mergedWithPreservedDefaultDoubleDash.passthroughArgs.slice(mergedDoubleDashIndex + 1)).toEqual([
			"default-tail",
			"extra-tail",
		]);

		// F11：显式 -i 时 startupPromptTextAsHandedToAgent 等于显式正文而非未发送的卡片 prompt
		const interactiveLaunch = await prepareAgentLaunch({
			taskId: "agy-f11",
			agentId: "antigravity",
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["-i", "显式交互提示词"],
			cwd: taskCwd,
			prompt: "卡片原始提示词不应泄漏",
			runtimeSessionIncarnationId: "inc-f11",
		});
		expect(interactiveLaunch.startupPromptTextAsHandedToAgent).toBe("显式交互提示词");

		// F12：显式透传 --dangerously-skip-permissions（即使权限档位为默认 ask_for_every_tool_use）时默认 toolPermission 为 request-review，且不与 strict 冲突
		const bypassLaunch = await prepareAgentLaunch({
			taskId: "agy-f12",
			agentId: "antigravity",
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--dangerously-skip-permissions"],
			cwd: taskCwd,
			prompt: "",
			taskAgentPermissionMode: "ask_for_every_tool_use",
			runtimeSessionIncarnationId: "inc-f12",
		});
		const bypassSettings = parseSettingsFromLaunchArgs(bypassLaunch.args);
		expect(bypassSettings.toolPermission).toBe("request-review");

		// --dangerously-skip-permissions=false 时恢复 strict
		const bypassDisabledLaunch = await prepareAgentLaunch({
			taskId: "agy-f12-off",
			agentId: "antigravity",
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--dangerously-skip-permissions=false"],
			cwd: taskCwd,
			prompt: "",
			taskAgentPermissionMode: "ask_for_every_tool_use",
			runtimeSessionIncarnationId: "inc-f12-off",
		});
		const bypassDisabledSettings = parseSettingsFromLaunchArgs(bypassDisabledLaunch.args);
		expect(bypassDisabledSettings.toolPermission).toBe("strict");
	});

	it("refreshTaskTerminal 在停止旧进程前拒绝非法额外参数，且支持显式 --conversation 切换目标", async () => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		await manager.startTaskSession({
			taskId: "agy-refresh",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const firstProcess = spawned[0];
		const incarnation1 = manager.getSummary("agy-refresh")?.runtimeSessionIncarnationId;
		firstProcess.emitOutput(`\u001b]0;kanban-agy ${incarnation1} idle ${SEED_CONVERSATION_ID}\u0007`);

		// 非法参数（-p）必须在杀掉旧进程前拒绝
		await expect(
			manager.refreshTaskTerminal({
				taskId: "agy-refresh",
				agentId: "antigravity",
				binary: "agy",
				args: [],
				additionalAgentStartupArgumentsForThisRestart: ["-p", "one-shot"],
				cwd: home,
				prompt: "",
			}),
		).rejects.toThrow(/非交互/);
		expect(firstProcess.stopped).toBe(false);
		expect(spawned).toHaveLength(1);

		// 显式传入新的 --conversation 应切换对话、清除旧身份绑定并透传参数
		await manager.refreshTaskTerminal({
			taskId: "agy-refresh",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--conversation", NEW_CONVERSATION_ID, "--effort", "xhigh"],
			cwd: home,
			prompt: "",
		});
		expect(firstProcess.stopped).toBe(true);
		expect(spawned).toHaveLength(2);
		expect(spawned[1].request.args).toContain(NEW_CONVERSATION_ID);
		expect(spawned[1].request.args).not.toContain(SEED_CONVERSATION_ID);
		expect(spawned[1].request.args).toContain("--effort");
		expect(manager.getSummary("agy-refresh")?.agentNativeConversationSessionIdentity).toBeNull();
	});
});

describe("Antigravity 实时就绪门控与空框首条投递确认竞态", () => {
	it("缓存参考从转录补齐，模型切换与同秒响应按原生顺序合并，且只在同一原生会话的重启中保留", async () => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		const request = {
			taskId: "agy-cache-reference",
			agentId: "antigravity" as const,
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		};
		const getSummary = () => manager.getSummary(request.taskId);
		const getReference = () => getSummary()?.lastAgentConversationPromptCacheReferenceObservation;
		const observedAtMs = alignEpochMsFloorToAntigravitySecondPrecision(Date.now()) - 60_000;
		const transcriptPath = buildAntigravityNativeTranscriptPath(home, SEED_CONVERSATION_ID);
		if (!transcriptPath) throw new Error("expected canonical path");
		mkdirSync(dirname(transcriptPath), { recursive: true });
		const appendResponse = (stepIndex: number, model?: string, status = "DONE", timestamp = observedAtMs) => {
			appendFileSync(
				transcriptPath,
				`${JSON.stringify({
					step_index: stepIndex,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status,
					created_at: new Date(timestamp).toISOString(),
					model,
					content: "原生响应",
				})}\n`,
			);
		};
		appendResponse(2, "gemini-4-neon-xhigh");
		appendResponse(1, "gemini-4-neon-high");
		appendResponse(3, "gemini-4-argon-high", "RUNNING");
		const observer = createNativeAgentConversationActivityObserver({
			cooldownMs: 0,
			onAccepted: () => {
				throw new Error("unexpected accepted input");
			},
			onAntigravityPromptCacheReference: (context, reference) =>
				manager.recordAntigravityPromptCacheReference(
					context.conversationSessionId,
					context.runtimeSessionIncarnationId,
					reference,
				),
		});
		const observe = async () => {
			const summary = getSummary();
			if (!summary) throw new Error("expected task summary");
			await observer.observeTaskSessionSummary("ws", summary, getSummary);
		};
		try {
			await manager.startTaskSession(request);
			const firstIncarnation = getSummary()?.runtimeSessionIncarnationId;
			spawned[0].emitOutput(`\u001b]0;kanban-agy ${firstIncarnation} idle ${SEED_CONVERSATION_ID}\u0007`);
			const previousActivity = getSummary()?.lastEffectiveAgentConversationActivityObservation;
			await observe();
			expect(getReference()?.observedAtMs).toBe(observedAtMs);
			expect(getReference()?.antigravityNativeResponse).toEqual({
				nativeSessionId: SEED_CONVERSATION_ID,
				stepIndex: 2,
				modelId: "gemini-4-neon-xhigh",
			});
			expect(getSummary()?.lastEffectiveAgentConversationActivityObservation).toEqual(previousActivity);

			appendResponse(5);
			await observe();
			expect(getReference()?.antigravityNativeResponse).toMatchObject({ stepIndex: 5, modelId: null });
			appendResponse(4, "gemini-4-neon-high");
			await observe();
			expect(getReference()?.antigravityNativeResponse).toMatchObject({ stepIndex: 5, modelId: null });
			appendResponse(6, "gemini-4-argon-high", "DONE", observedAtMs - 1000);
			await observe();
			expect(getReference()?.antigravityNativeResponse).toMatchObject({
				stepIndex: 6,
				modelId: "gemini-4-argon-high",
			});
			appendResponse(7, "gemini-4-neon-high", "DONE", observedAtMs + 1000);
			await observe();
			const beforeRestart = getReference();
			expect(beforeRestart?.observedAtMs).toBe(observedAtMs + 1000);
			expect(beforeRestart?.antigravityNativeResponse?.modelId).toBe("gemini-4-neon-high");
			for (let stepIndex = 8; stepIndex < 18; stepIndex++) {
				const toolOutput = {
					step_index: stepIndex,
					source: "MODEL",
					type: "GENERIC",
					status: "DONE",
					content: "x".repeat(1024 * 1024),
					created_at: new Date(observedAtMs + 1000).toISOString(),
				};
				appendFileSync(transcriptPath, `${JSON.stringify(toolOutput)}\n`);
			}
			await observe();
			expect(getReference()).toEqual(beforeRestart);

			await manager.refreshTaskTerminal({
				...request,
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
			});
			const secondIncarnation = getSummary()?.runtimeSessionIncarnationId;
			expect(secondIncarnation).not.toBe(firstIncarnation);
			expect(spawned[1].request.args).toContain(SEED_CONVERSATION_ID);
			expect(getReference()).toEqual(beforeRestart);
			spawned[1].emitOutput(`\u001b]0;kanban-agy ${secondIncarnation} idle ${SEED_CONVERSATION_ID}\u0007`);
			spawned[1].emitOutput("\u001b[2Jterminal redraw");
			await observe();
			expect(getReference()).toEqual(beforeRestart);

			await manager.refreshTaskTerminal({
				...request,
				additionalAgentStartupArgumentsForThisRestart: ["--conversation", SEED_CONVERSATION_ID],
			});
			const explicitRestartIncarnation = getSummary()?.runtimeSessionIncarnationId;
			expect(explicitRestartIncarnation).not.toBe(secondIncarnation);
			expect(getReference()).toEqual(beforeRestart);
			spawned[2].emitOutput(`\u001b]0;kanban-agy ${explicitRestartIncarnation} idle ${SEED_CONVERSATION_ID}\u0007`);
			if (!beforeRestart) throw new Error("expected old native reference");
			const lastSummaryBeforeDuplicate = getSummary();
			manager.recordAntigravityPromptCacheReference(
				request.taskId,
				explicitRestartIncarnation ?? null,
				beforeRestart,
			);
			expect(getSummary()).toEqual(lastSummaryBeforeDuplicate);
			spawned[2].emitOutput(`\u001b]0;kanban-agy ${explicitRestartIncarnation} idle -\u0007`);
			expect(getReference()).toBeNull();
			spawned[2].emitOutput(`\u001b]0;kanban-agy ${explicitRestartIncarnation} idle ${NEW_CONVERSATION_ID}\u0007`);
			manager.recordAntigravityPromptCacheReference(
				request.taskId,
				explicitRestartIncarnation ?? null,
				beforeRestart,
			);
			expect(getReference()).toBeNull();
		} finally {
			observer.dispose();
		}
	});

	it("空框会话等待 idle - 才粘贴，并在 null -> <uuid> 切换后经基线或实时确认结算回执", async (context) => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		// 场景 A：基线已落盘（最常见于交接新目标首条粘贴）
		await manager.startTaskSession({
			taskId: "agy-handover-a",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const procA = spawned[0];
		const incA = manager.getSummary("agy-handover-a")?.runtimeSessionIncarnationId ?? "";
		const outcomesA: Array<{ status: string; reason: string | null }> = [];
		manager.submitTaskChatInputWhenReady("agy-handover-a", "KANBAN_MAIN_SESSION_HANDOVER_REPORT:h1:report:0\n正文", {
			idempotencyKey: "k-a",
			onDeliveryOutcome: (outcome) => outcomesA.push(outcome),
		});

		// 收到 idle - 之前绝不提前粘贴
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(procA.writes).toEqual([]);

		// 收到 idle - 后立刻加速唤醒并粘贴 + 回车
		procA.emitOutput(`\u001b]0;kanban-agy ${incA} idle -\u0007`);

		await waitForSubmission(context, procA);
		expect(procA.writes.join("")).toContain("KANBAN_MAIN_SESSION_HANDOVER_REPORT:h1:report:0");

		// agy 分配新 conversation_id：transcriptPath 自动写入规范路径，在途回执不断链
		procA.emitOutput(`\u001b]0;kanban-agy ${incA} working ${NEW_CONVERSATION_ID}\u0007`);
		const summaryAfterBindA = manager.getSummary("agy-handover-a");
		expect(summaryAfterBindA?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(NEW_CONVERSATION_ID);
		expect(summaryAfterBindA?.agentNativeConversationSessionIdentity?.transcriptPath).toBe(
			buildAntigravityNativeTranscriptPath(home, NEW_CONVERSATION_ID),
		);
		expect(outcomesA).toEqual([]);

		// 观察器建立基线时 step 0 已落盘：基线补证必须结算在途回执
		manager.reconcileAcceptedAgentConversationInputsAlreadyPresentWhenActivityBaselineWasEstablished(
			"agy-handover-a",
			{
				runtimeSessionIncarnationId: incA,
				nativeSessionId: NEW_CONVERSATION_ID,
				baselineCoversWholeIncarnation: true,
				acceptedUserInputs: [
					{
						eventId: `antigravity:${NEW_CONVERSATION_ID}:step0-hash`,
						observedAtMs: Date.now(),
						submittedPromptText: "KANBAN_MAIN_SESSION_HANDOVER_REPORT:h1:report:0\n正文",
					},
				],
			},
		);
		expect(outcomesA).toEqual([
			{
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: {
					nativeSessionId: NEW_CONVERSATION_ID,
					eventId: `antigravity:${NEW_CONVERSATION_ID}:step0-hash`,
				},
			},
		]);

		// 场景 B：空基线建立后再实时追加 step 0（confirmAcceptedAgentConversationInput 路径）
		await manager.startTaskSession({
			taskId: "agy-handover-b",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const procB = spawned[1];
		const incB = manager.getSummary("agy-handover-b")?.runtimeSessionIncarnationId ?? "";
		const outcomesB: Array<{ status: string; reason: string | null }> = [];
		manager.submitTaskChatInputWhenReady("agy-handover-b", "空框实时确认消息", {
			idempotencyKey: "k-b",
			onDeliveryOutcome: (outcome) => outcomesB.push(outcome),
		});
		procB.emitOutput(`\u001b]0;kanban-agy ${incB} idle -\u0007`);
		await waitForSubmission(context, procB);
		procB.emitOutput(`\u001b]0;kanban-agy ${incB} working ${SEED_CONVERSATION_ID}\u0007`);
		manager.confirmAcceptedAgentConversationInput("agy-handover-b", {
			observedAtMs: Date.now(),
			eventId: `antigravity:${SEED_CONVERSATION_ID}:live-step0`,
			nativeSessionId: SEED_CONVERSATION_ID,
			runtimeSessionIncarnationId: incB,
			submittedPromptText: "空框实时确认消息",
		});
		expect(outcomesB).toEqual([
			{
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: {
					nativeSessionId: SEED_CONVERSATION_ID,
					eventId: `antigravity:${SEED_CONVERSATION_ID}:live-step0`,
				},
			},
		]);

		// 场景 C：已观测对话在 initializing 期间阻塞粘贴，收到 idle 后立刻放行
		await manager.startTaskSession({
			taskId: "agy-resumed-init",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const procC = spawned[2];
		const incC = manager.getSummary("agy-resumed-init")?.runtimeSessionIncarnationId ?? "";
		procC.emitOutput(`\u001b]0;kanban-agy ${incC} initializing ${SEED_CONVERSATION_ID}\u0007`);
		manager.submitTaskChatInputWhenReady("agy-resumed-init", "续接后投递消息", { idempotencyKey: "k-c" });
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(procC.writes).toEqual([]);
		procC.emitOutput(`\u001b]0;kanban-agy ${incC} idle ${SEED_CONVERSATION_ID}\u0007`);
		await waitForSubmission(context, procC);
		expect(procC.writes.join("")).toContain("续接后投递消息");

		// 场景 D：带历史种子开局在收到 idle <seedId> 后自动延迟投递新任务首条 prompt
		const convDbDir = join(home, ".gemini", "antigravity-cli", "conversations");
		mkdirSync(convDbDir, { recursive: true });
		writeFileSync(join(convDbDir, `${SEED_CONVERSATION_ID}.db`), "placeholder", "utf8");
		await manager.startTaskSession({
			taskId: "agy-seeded-deferred",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "基于历史会话继续补充测试",
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		const procD = spawned[3];
		const incD = manager.getSummary("agy-seeded-deferred")?.runtimeSessionIncarnationId ?? "";
		procD.emitOutput(`\u001b]0;kanban-agy ${incD} initializing ${SEED_CONVERSATION_ID}\u0007`);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(procD.writes).toEqual([]);
		procD.emitOutput(`\u001b]0;kanban-agy ${incD} idle ${SEED_CONVERSATION_ID}\u0007`);
		await waitForSubmission(context, procD);
		expect(procD.writes.join("")).toContain("基于历史会话继续补充测试");
	}, 50_000);

	it("F01/F02/F03/F05/F07：覆盖整秒回执与同秒重开回合、基线前驱游标隔离、模态状态阻塞、seeded 回落空框防误粘与重复 idle 防丢弃", async (context) => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		// F01 + F02：已存在的同名旧消息落在写前游标 seenEventIds 中，基线补证绝不能冒领；新 eventId 且整秒时间戳同秒内可结算并重开回合
		const preExistingTranscriptPath = buildAntigravityNativeTranscriptPath(home, NEW_CONVERSATION_ID);
		if (!preExistingTranscriptPath) throw new Error("expected canonical path");
		mkdirSync(dirname(preExistingTranscriptPath), { recursive: true });
		const preExistingTimestampMs = Math.floor(Date.now() / 1000) * 1000;
		writeFileSync(
			preExistingTranscriptPath,
			`${JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: new Date(preExistingTimestampMs).toISOString().replace(".000Z", "Z"),
				content: "<USER_REQUEST>\n重复正文消息\n</USER_REQUEST>",
			})}\n`,
			"utf8",
		);
		await manager.startTaskSession({
			taskId: "agy-f01-f02",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const proc1 = spawned[0];
		const inc1 = manager.getSummary("agy-f01-f02")?.runtimeSessionIncarnationId ?? "";
		proc1.emitOutput(`\u001b]0;kanban-agy ${inc1} idle ${NEW_CONVERSATION_ID}\u0007`);
		const summary1 = manager.getSummary("agy-f01-f02");
		if (!summary1) throw new Error("expected summary1");
		const preCursorResult = await readNativeAgentConversationActivity({
			workspaceId: "ws-1",
			summary: summary1,
			cursor: null,
			observedAtMs: Date.now(),
		});
		const oldEventId = preCursorResult?.cursor?.seenEventIds[0];
		expect(oldEventId).toBeTruthy();

		const outcomes1: Array<{ status: string; reason: string | null }> = [];
		manager.submitTaskChatInputWhenReady("agy-f01-f02", "重复正文消息", {
			idempotencyKey: "k-f02",
			onDeliveryOutcome: (outcome) => outcomes1.push(outcome),
		});
		await waitForSubmission(context, proc1);
		// 基线补证传入写前游标中已存在的 oldEventId，绝不能冒领本次新投递回执
		manager.reconcileAcceptedAgentConversationInputsAlreadyPresentWhenActivityBaselineWasEstablished("agy-f01-f02", {
			runtimeSessionIncarnationId: inc1,
			nativeSessionId: NEW_CONVERSATION_ID,
			baselineCoversWholeIncarnation: true,
			acceptedUserInputs: [
				{
					eventId: oldEventId,
					observedAtMs: alignEpochMsFloorToAntigravitySecondPrecision(Date.now()),
					submittedPromptText: "重复正文消息",
				},
			],
		});
		expect(outcomes1).toEqual([]);

		// 实时确认收到新的 eventId 且为整秒精度时间戳（早于同秒内毫秒级 CR 与同秒内 userHandoff）：必须结算并重开 agent 回合
		const wholeSecondNow = alignEpochMsFloorToAntigravitySecondPrecision(Date.now());
		manager.confirmAcceptedAgentConversationInput("agy-f01-f02", {
			observedAtMs: wholeSecondNow,
			eventId: `antigravity:${NEW_CONVERSATION_ID}:fresh-step-1`,
			nativeSessionId: NEW_CONVERSATION_ID,
			runtimeSessionIncarnationId: inc1,
			submittedPromptText: "重复正文消息",
		});
		expect(outcomes1).toEqual([
			{
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: {
					nativeSessionId: NEW_CONVERSATION_ID,
					eventId: `antigravity:${NEW_CONVERSATION_ID}:fresh-step-1`,
				},
			},
		]);
		expect(manager.getSummary("agy-f01-f02")?.turnOwner).toBe("agent");

		// FR-2：working -> idle 后同秒迟到的 USER_INPUT（无晚于交棒时间的程序化提交证据）不得把已结束回合重开为 agent
		await manager.startTaskSession({
			taskId: "agy-fr2-late-same-second",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const procFr2 = spawned[spawned.length - 1];
		const incFr2 = manager.getSummary("agy-fr2-late-same-second")?.runtimeSessionIncarnationId ?? "";
		procFr2.emitOutput(`\u001b]0;kanban-agy ${incFr2} working ${NEW_CONVERSATION_ID}\u0007`);
		procFr2.emitOutput(`\u001b]0;kanban-agy ${incFr2} idle ${NEW_CONVERSATION_ID}\u0007`);
		expect(manager.getSummary("agy-fr2-late-same-second")?.turnOwner).toBe("user");
		manager.confirmAcceptedAgentConversationInput("agy-fr2-late-same-second", {
			observedAtMs: alignEpochMsFloorToAntigravitySecondPrecision(Date.now()),
			eventId: `antigravity:${NEW_CONVERSATION_ID}:late-same-second-step-0`,
			nativeSessionId: NEW_CONVERSATION_ID,
			runtimeSessionIncarnationId: incFr2,
			submittedPromptText: "本轮已在同秒结束的迟到输入",
		});
		expect(manager.getSummary("agy-fr2-late-same-second")?.turnOwner).toBe("user");

		// F03：permission / authenticating / reviewing 模态必须阻塞 submitTaskChatInputWhenReady，回到 idle 才放行
		await manager.startTaskSession({
			taskId: "agy-f03",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const proc2 = spawned[spawned.length - 1];
		const inc2 = manager.getSummary("agy-f03")?.runtimeSessionIncarnationId ?? "";
		proc2.emitOutput(`\u001b]0;kanban-agy ${inc2} permission ${SEED_CONVERSATION_ID}\u0007`);
		manager.submitTaskChatInputWhenReady("agy-f03", "等待模态结束后的消息", { idempotencyKey: "k-f03" });
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(proc2.writes).toEqual([]);
		proc2.emitOutput(`\u001b]0;kanban-agy ${inc2} authenticating ${SEED_CONVERSATION_ID}\u0007`);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(proc2.writes).toEqual([]);
		proc2.emitOutput(`\u001b]0;kanban-agy ${inc2} reviewing ${SEED_CONVERSATION_ID}\u0007`);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(proc2.writes).toEqual([]);
		proc2.emitOutput(`\u001b]0;kanban-agy ${inc2} idle ${SEED_CONVERSATION_ID}\u0007`);
		await waitForSubmission(context, proc2);
		expect(proc2.writes.join("")).toContain("等待模态结束后的消息");

		// F05：带历史种子开局但 agy 回落到 idle -（空框）时绝不粘贴并写入 warningMessage
		const convDbDir = join(home, ".gemini", "antigravity-cli", "conversations");
		mkdirSync(convDbDir, { recursive: true });
		writeFileSync(join(convDbDir, `${SEED_CONVERSATION_ID}.db`), "placeholder", "utf8");
		await manager.startTaskSession({
			taskId: "agy-f05",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "绝不能误粘贴到空白会话的提示词",
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		const proc3 = spawned[spawned.length - 1];
		const inc3 = manager.getSummary("agy-f05")?.runtimeSessionIncarnationId ?? "";
		proc3.emitOutput(`\u001b]0;kanban-agy ${inc3} idle -\u0007`);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(proc3.writes).toEqual([]);
		expect(manager.getSummary("agy-f05")?.warningMessage).toContain("无法打开选定的 Antigravity 历史会话");

		// F07：带历史种子开局连续收到多次 idle <seedId> 不丢弃提示词，且后续 working <seedId> 保持正常投递
		await manager.startTaskSession({
			taskId: "agy-f07",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "重复 idle 后依然完整发送的提示词",
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		const proc4 = spawned[spawned.length - 1];
		const inc4 = manager.getSummary("agy-f07")?.runtimeSessionIncarnationId ?? "";
		proc4.emitOutput(`\u001b]0;kanban-agy ${inc4} idle ${SEED_CONVERSATION_ID}\u0007`);
		proc4.emitOutput(`\u001b]0;kanban-agy ${inc4} idle ${SEED_CONVERSATION_ID}\u0007`);
		await waitForSubmission(context, proc4);
		expect(proc4.writes.join("")).toContain("重复 idle 后依然完整发送的提示词");
		proc4.emitOutput(`\u001b]0;kanban-agy ${inc4} working ${SEED_CONVERSATION_ID}\u0007`);
		expect(manager.getSummary("agy-f07")?.turnOwner).toBe("agent");
	}, 40_000);
});

describe("Antigravity 历史会话初始化与主会话交接支持", () => {
	it("契约与补丁解析同时放行 Antigravity 的 resume_existing_session 与 fork_existing_session，仍禁用 Cursor fork", () => {
		expect(
			runtimeTaskAgentSessionInitializationSchema.safeParse({
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			}).success,
		).toBe(true);
		expect(
			runtimeTaskAgentSessionInitializationSchema.safeParse({
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
			}).success,
		).toBe(true);
		expect(
			runtimeTaskAgentSessionInitializationSchema.safeParse({
				sourceAgentId: "cursor",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
			}).success,
		).toBe(false);
		expect(
			buildTaskAgentSessionInitialization({
				agentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
			}),
		).toEqual({
			sourceAgentId: "antigravity",
			sourceSessionId: SEED_CONVERSATION_ID,
			sourceSessionReuseMode: "fork_existing_session",
			sourceSessionWorkingDirectoryPath: undefined,
		});
	});

	it("索引 Antigravity 历史会话（结合 conversation_summaries.db 并排除子代理）并校验物化数据库存在性", async (context) => {
		const home = createIsolatedHome();
		const repoDir = join(home, "my-repo");
		mkdirSync(repoDir, { recursive: true });
		const agyRoot = join(home, ".gemini", "antigravity-cli");
		mkdirSync(agyRoot, { recursive: true });

		// 构造 conversation_summaries.db（包含大写 UUID 验证大小写不敏感匹配 + 子代理过滤）
		const db = new Database(join(agyRoot, "conversation_summaries.db"));
		try {
			db.exec(`
				CREATE TABLE conversation_summaries (
					conversation_id TEXT PRIMARY KEY,
					title TEXT,
					workspace_uris TEXT,
					parent_conversation_id TEXT,
					nesting_depth INTEGER
				);
			`);
			db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
				SEED_CONVERSATION_ID.toUpperCase(),
				"修复登录竞态",
				JSON.stringify([pathToFileURL(repoDir).href]),
				"",
				0,
			);
			db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
				SUBAGENT_CONVERSATION_ID,
				"内部子代理",
				JSON.stringify([pathToFileURL(repoDir).href]),
				SEED_CONVERSATION_ID,
				1,
			);
		} finally {
			db.close();
		}

		// 写主对话、子代理和无 .db 孤立 brain 目录的转录
		const ORPHAN_CONVERSATION_ID = "77777777-6666-4555-8444-333333333333";
		for (const [id, records] of [
			[
				SEED_CONVERSATION_ID,
				[
					{
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: "2026-12-04T08:10:00.000Z",
						content: "<USER_REQUEST>\n帮我查登录竞态\n</USER_REQUEST>",
					},
					{
						step_index: 1,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-04T08:10:05.000Z",
						model: "gemini-4-neon-xhigh",
						content: "我先检查认证流程。",
					},
				],
			],
			[
				SUBAGENT_CONVERSATION_ID,
				[
					{
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: "2026-12-04T08:11:00.000Z",
						content: "<USER_REQUEST>\n子代理任务\n</USER_REQUEST>",
					},
				],
			],
			[
				ORPHAN_CONVERSATION_ID,
				[
					{
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: "2026-12-04T08:12:00.000Z",
						content: "<USER_REQUEST>\n缺少 conversations db 的孤立目录\n</USER_REQUEST>",
					},
				],
			],
		] as const) {
			const transcriptPath = buildAntigravityNativeTranscriptPath(home, id);
			if (!transcriptPath) throw new Error("expected path");
			mkdirSync(dirname(transcriptPath), { recursive: true });
			writeFileSync(transcriptPath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
		}

		// 物化校验：缺少 conversations/<id>.db 时既不能被索引也不会通过物化校验
		const listedBeforeDb = await listAvailableAgentSessions(repoDir, {
			agentId: "antigravity",
			searchScope: "all_local_sessions",
			query: "",
			pageCursor: 0,
			pageSize: 20,
			forceRefresh: true,
		});
		expect(listedBeforeDb.sessions).toHaveLength(0);

		await expect(
			materializeTaskAgentSessionForExecutionWorkingDirectory({
				initialization: {
					sourceAgentId: "antigravity",
					sourceSessionId: SEED_CONVERSATION_ID,
					sourceSessionReuseMode: "resume_existing_session",
				},
				executionWorkingDirectoryPath: repoDir,
				homeDirectoryPath: home,
			}),
		).rejects.toThrow(/was not found in local conversation storage/);

		// 创建主对话与子代理的 .db（不创建孤立目录的 .db）
		const convDbDir = join(agyRoot, "conversations");
		mkdirSync(convDbDir, { recursive: true });
		writeFileSync(join(convDbDir, `${SEED_CONVERSATION_ID}.db`), "placeholder", "utf8");
		writeFileSync(join(convDbDir, `${SUBAGENT_CONVERSATION_ID}.db`), "placeholder", "utf8");

		const listed = await listAvailableAgentSessions(repoDir, {
			agentId: "antigravity",
			searchScope: "all_local_sessions",
			query: "",
			pageCursor: 0,
			pageSize: 20,
			forceRefresh: true,
		});
		expect(listed.sessions).toHaveLength(1);
		expect(listed.sessions[0]).toMatchObject({
			sourceAgentId: "antigravity",
			sourceSessionId: SEED_CONVERSATION_ID,
			sessionTitle: "修复登录竞态",
			sessionWorkingDirectoryPath: repoDir,
			modelId: "gemini-4-neon-xhigh",
		});
		expect(listed.sessions[0]?.previewConversationTurns.map((turn) => turn.text)).toEqual([
			"帮我查登录竞态",
			"我先检查认证流程。",
		]);

		// FR-4：conversation_summaries.db 被排他锁占用时异步重试并优雅降级，不阻塞主线程事件循环
		const lockDbPath = join(agyRoot, "conversation_summaries.db");
		const lockDb = new Database(lockDbPath);
		try {
			lockDb.exec("BEGIN EXCLUSIVE;");
			resetAvailableAgentSessionIndexStateForTests();
			let timerDelayMs = Number.POSITIVE_INFINITY;
			const timerStartMs = Date.now();
			const timerPromise = new Promise<void>((resolve) => {
				setTimeout(() => {
					timerDelayMs = Date.now() - timerStartMs;
					resolve();
				}, 50);
			});
			const listedWhileLocked = await listAvailableAgentSessions(repoDir, {
				agentId: "antigravity",
				searchScope: "all_local_sessions",
				query: "",
				pageCursor: 0,
				pageSize: 20,
				forceRefresh: true,
			});
			// 降级返回前事件循环必须取得进展。单独记录调度迟到，CI 保留原有严格上限。
			const progressedWhileLocked = Number.isFinite(timerDelayMs);
			await timerPromise;
			expect(progressedWhileLocked).toBe(true);
			await judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline(
				context,
				{
					waitedForDescription: "等待 SQLite 排他锁期间的事件循环计时器",
					softDeadlineMsExpectedOnUncontendedHost: 349,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 1750,
					strictAtSoftDeadlineWhenRunningInContinuousIntegration: true,
				},
				timerDelayMs,
			);
			expect(listedWhileLocked.sessions.length).toBeGreaterThanOrEqual(1);
			expect(listedWhileLocked.scanWarnings.some((warning) => warning.includes("conversation_summaries.db"))).toBe(
				true,
			);
		} finally {
			try {
				lockDb.exec("ROLLBACK;");
			} catch {
				// ignore
			}
			lockDb.close();
		}

		// F13：损坏的 conversation_summaries.db 不崩溃，回退展示可启动会话并输出 scanWarnings
		writeFileSync(join(agyRoot, "conversation_summaries.db"), "corrupted-sqlite-bytes", "utf8");
		resetAvailableAgentSessionIndexStateForTests();
		const listedWithCorruptedDb = await listAvailableAgentSessions(repoDir, {
			agentId: "antigravity",
			searchScope: "all_local_sessions",
			query: "",
			pageCursor: 0,
			pageSize: 20,
			forceRefresh: true,
		});
		expect(listedWithCorruptedDb.sessions.length).toBeGreaterThanOrEqual(1);
		expect(listedWithCorruptedDb.scanWarnings.some((warning) => warning.includes("conversation_summaries.db"))).toBe(
			true,
		);

		await expect(
			materializeTaskAgentSessionForExecutionWorkingDirectory({
				initialization: {
					sourceAgentId: "antigravity",
					sourceSessionId: SEED_CONVERSATION_ID,
					sourceSessionReuseMode: "resume_existing_session",
				},
				executionWorkingDirectoryPath: repoDir,
				homeDirectoryPath: home,
			}),
		).resolves.toBeUndefined();

		// 带历史种子启动：使用 --conversation <seedId> + deferredStartupPromptText，不混传 --prompt-interactive
		const seededLaunch = await prepareAgentLaunch({
			taskId: "agy-seeded",
			agentId: "antigravity",
			args: [],
			cwd: repoDir,
			prompt: "在刚才的基础上补测试",
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
			runtimeSessionIncarnationId: "inc-seeded",
		});
		expect(seededLaunch.args).toContain("--conversation");
		expect(seededLaunch.args).toContain(SEED_CONVERSATION_ID);
		expect(seededLaunch.args.some((arg) => arg.startsWith("--prompt-interactive"))).toBe(false);
		expect(seededLaunch.deferredStartupPromptText).toContain("在刚才的基础上补测试");
		expect(seededLaunch.antigravitySeededConversationId).toBe(SEED_CONVERSATION_ID);
	});

	it("支持主会话交接契约、报告接受只读补证与自动恢复证据指纹", async () => {
		const home = createIsolatedHome();
		expect(taskMainSessionHandoverAgentIdSchema.safeParse("antigravity").success).toBe(true);
		expect(taskMainSessionHandoverExistingPeerAgentIdSchema.safeParse("antigravity").success).toBe(true);
		expect(isTaskMainSessionHandoverAgentSupported("antigravity")).toBe(true);

		const reportPrompt = "KANBAN_MAIN_SESSION_HANDOVER_REPORT:ho-1:report:0\n完整交接内容";
		const transcriptPath = buildAntigravityNativeTranscriptPath(home, NEW_CONVERSATION_ID);
		if (!transcriptPath) throw new Error("expected path");
		mkdirSync(dirname(transcriptPath), { recursive: true });
		writeFileSync(
			transcriptPath,
			`${JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T08:20:00.000Z",
				content: `<USER_REQUEST>\n${reportPrompt}\n</USER_REQUEST>`,
			})}\n`,
			"utf8",
		);
		const targetSummary = runtimeTaskSessionSummarySchema.parse({
			taskId: "task-ho",
			agentId: "antigravity",
			workspacePath: "/task",
			runtimeSessionIncarnationId: "inc-ho",
			pid: 6001,
			startedAt: Date.parse("2026-12-04T08:19:00.000Z"),
			updatedAt: Date.parse("2026-12-04T08:20:05.000Z"),
			lastOutputAt: Date.parse("2026-12-04T08:20:05.000Z"),
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: NEW_CONVERSATION_ID,
				transcriptPath: null,
				observedAt: Date.parse("2026-12-04T08:19:30.000Z"),
			},
		});
		expect(getTaskMainSessionHandoverNativeForkAvailability(targetSummary, "antigravity").available).toBe(false);

		const probeResult = await queryTaskMainSessionHandoverReportAcceptance({
			summary: targetSummary,
			probe: {
				targetAgentId: "antigravity",
				nativeSessionId: NEW_CONVERSATION_ID,
				workingDirectoryPath: "/task",
				transcriptPath: null,
				nativeHistoryCursor: null,
				transcriptHistoryCursor: null,
				seenNativeHistoryCursors: [],
				historicalAcceptanceEvidence: null,
			},
			workspaceId: "ws-1",
			card: {
				id: "task-ho",
				title: "交接测试",
				prompt: "原始需求",
				baseRef: "main",
				startInPlanMode: false,
				createdAt: 1,
				updatedAt: 2,
			},
			prompt: reportPrompt,
		});
		expect(probeResult.historicalAcceptanceEvidence).not.toBeNull();
		expect(probeResult.transcriptPath).toBe(realpathSync(transcriptPath));

		// 自动恢复证据指纹必须感知存量 transcriptPath: null 的 transcript_full.jsonl 写入变化
		const handoverRecord = {
			handoverId: "ho-1",
			sourceTaskConversationSessionId: "task-ho",
			targetTaskConversationSessionId: "task-ho",
			destination: { kind: "new_agent_session" as const, agentId: "antigravity" as const },
			status: "report_delivery_pending" as const,
			createdAt: 1,
			updatedAt: 2,
			userContextNotes: "",
			additionalPlanReferencePaths: [],
			materialDirectoryPath: null,
			errorMessage: null,
			reportDeliveryStartedAt: 1,
			reportDeliveryAttempt: 0,
		};
		const fingerprintBefore = await fingerprintTaskMainSessionHandoverRecoveryEvidence({
			record: handoverRecord,
			target: targetSummary,
		});
		writeFileSync(
			transcriptPath,
			`${readFileSync(transcriptPath, "utf8")}${JSON.stringify({
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-04T08:20:10.000Z",
				content: "收到交接报告。",
			})}\n`,
			"utf8",
		);
		const fingerprintAfter = await fingerprintTaskMainSessionHandoverRecoveryEvidence({
			record: handoverRecord,
			target: targetSummary,
		});
		expect(fingerprintAfter).not.toBe(fingerprintBefore);
	});

	it("F08/F09/F10：交接身份捕获无 binding 返回 false 后可重试、实时观察器文件监听唤醒、持久化推进探针支持存量 transcriptPath: null", async (context) => {
		const gitFixture = createIsolatedGitTestWorkspaceFixture();
		gitFixturesToCleanup.push(gitFixture);
		const home = gitFixture.isolatedHomeDirectoryPath;
		process.env.HOME = home;
		process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = join(home, "ledger");
		const repoDir = gitFixture.createNonBareRepository({ repositoryDirectoryName: "handover-repo" }).repositoryPath;

		// F08：captureTaskMainSessionHandoverReportNativeIdentity 在 binding 尚未写盘时返回 false，写盘后返回 true 并落盘 probe
		await mutateWorkspaceState(
			repoDir,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test", "setup_handover_card"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) =>
						column.id === "in_progress"
							? {
									...column,
									cards: [
										{
											id: "task-f08",
											title: "F08 测试卡",
											prompt: "test",
											baseRef: "main",
											startInPlanMode: false,
											createdAt: 1000,
											updatedAt: 1000,
											mainTaskConversationSessionId: "task-f08",
											taskMainSessionHandover: {
												handoverId: "ho-f08",
												sourceTaskConversationSessionId: "task-f08",
												targetTaskConversationSessionId: "task-f08",
												destination: { kind: "new_agent_session", agentId: "antigravity" },
												status: "report_delivery_pending",
												createdAt: 1000,
												updatedAt: 1000,
												userContextNotes: "",
												additionalPlanReferencePaths: [],
												materialDirectoryPath: null,
												errorMessage: null,
												reportDeliveryStartedAt: 1000,
												reportDeliveryAttempt: 0,
											},
										},
									],
								}
							: column,
					),
				},
				value: undefined,
				save: true,
			}),
		);
		const identityF08 = {
			sourceAgentId: "antigravity" as const,
			nativeSessionId: NEW_CONVERSATION_ID,
			transcriptPath: buildAntigravityNativeTranscriptPath(home, NEW_CONVERSATION_ID),
			observedAt: 2000,
		};
		const summaryF08 = runtimeTaskSessionSummarySchema.parse({
			taskId: "task-f08",
			agentId: "antigravity",
			workspacePath: repoDir,
			runtimeSessionIncarnationId: "inc-f08",
			pid: 7001,
			startedAt: 1500,
			updatedAt: 2000,
			lastOutputAt: 2000,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
			agentNativeConversationSessionIdentity: identityF08,
			taskConversationSessionMetadata: {
				workspaceTaskId: "task-f08",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "main",
				parentTaskConversationSessionId: "task-f08",
				mainSessionOriginTurnNumber: 0,
				mainSessionOriginUserMessagePreview: "",
				latestUserMessagePreview: "",
				taskAutomationSuspendedForMainSessionHandover: true,
			},
		});
		// 无 binding 时必须返回 false（不能让调用方误缓存完成态）
		expect(
			await captureTaskMainSessionHandoverReportNativeIdentity({
				workspacePath: repoDir,
				summary: summaryF08,
				identity: identityF08,
				hookRuntimeSessionIncarnationId: "inc-f08",
			}),
		).toBe(false);
		// 写入 binding 后再次调用返回 true 并持久化 reportAcceptanceProbe
		await mutateWorkspaceState(
			repoDir,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test", "add_binding"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) =>
							card.id === "task-f08" && card.taskMainSessionHandover
								? {
										...card,
										taskMainSessionHandover: {
											...card.taskMainSessionHandover,
											reportNativeIdentityCaptureBinding: {
												runtimeSessionIncarnationId: "inc-f08",
												workingDirectoryPath: repoDir,
												preparedAt: 1500,
											},
										},
									}
								: card,
						),
					})),
				},
				value: undefined,
				save: true,
			}),
		);
		expect(
			await captureTaskMainSessionHandoverReportNativeIdentity({
				workspacePath: repoDir,
				summary: summaryF08,
				identity: identityF08,
				hookRuntimeSessionIncarnationId: "inc-f08",
			}),
		).toBe(true);
		const reloadedState = await loadWorkspaceState(repoDir);
		const reloadedCard = reloadedState.board.columns.flatMap((c) => c.cards).find((c) => c.id === "task-f08");
		expect(reloadedCard?.taskMainSessionHandover?.reportAcceptanceProbe?.nativeSessionId).toBe(NEW_CONVERSATION_ID);

		// F09：活着的 Antigravity 会话挂载文件监听，静默追加 transcript_full.jsonl 自动触发 onAccepted
		const watchedTranscriptPath = buildAntigravityNativeTranscriptPath(home, SEED_CONVERSATION_ID);
		if (!watchedTranscriptPath) throw new Error("expected canonical path");
		mkdirSync(dirname(watchedTranscriptPath), { recursive: true });
		const baseTimeMs = Date.parse("2026-12-04T09:00:00.000Z");
		writeFileSync(
			watchedTranscriptPath,
			`${JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-12-04T09:00:05Z",
				content: "<USER_REQUEST>\n初始消息\n</USER_REQUEST>",
			})}\n`,
			"utf8",
		);
		const liveWatchedSummary = runtimeTaskSessionSummarySchema.parse({
			taskId: "task-f09",
			agentId: "antigravity",
			workspacePath: repoDir,
			runtimeSessionIncarnationId: "inc-f09",
			pid: 7002,
			startedAt: baseTimeMs,
			updatedAt: baseTimeMs + 5000,
			lastOutputAt: baseTimeMs + 5000,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: SEED_CONVERSATION_ID,
				transcriptPath: watchedTranscriptPath,
				observedAt: baseTimeMs + 5000,
			},
		});
		const observedAcceptedPrompts: string[] = [];
		let observerNowMs = baseTimeMs + 8_000;
		const activityObserver = createNativeAgentConversationActivityObserver({
			cooldownMs: 25,
			nowMs: () => observerNowMs,
			onAccepted: (observation) => {
				if (observation.submittedPromptText) observedAcceptedPrompts.push(observation.submittedPromptText);
				return true;
			},
		});
		const watch = vi.spyOn(fs, "watch");
		const stat = vi.spyOn(fsPromises, "stat");
		try {
			await activityObserver.observeTaskSessionSummary("ws-f09", liveWatchedSummary, () => liveWatchedSummary);
			const directory = dirname(watchedTranscriptPath);
			expect(watch).toHaveBeenCalledWith(directory, { persistent: false }, expect.any(Function));
			const watcher = watch.mock.results[watch.mock.calls.findIndex(([path]) => path === directory)];
			if (watcher?.type !== "return") throw new Error("未挂载 Antigravity 转录监听");
			let closedBeforeFirstAcceptance = false;
			watcher.value.once("close", () => {
				closedBeforeFirstAcceptance = observedAcceptedPrompts.length === 0;
			});

			// 在旧文件上核对目录事件过滤。无文件名时也应检查转录，其他文件则应忽略。
			const before = stat.mock.calls.length;
			watcher.value.emit("change", "change", "unrelated.txt");
			expect(stat).toHaveBeenCalledTimes(before);
			watcher.value.emit("change", "rename", null);
			expect(stat).toHaveBeenCalledTimes(before + 1);
			expect(stat).toHaveBeenLastCalledWith(watchedTranscriptPath);
			// 等挂载和无文件名通知触发的检查读完旧文件，避免它们代替下一次事件唤醒。
			for (const [index, [path]] of stat.mock.calls.entries()) {
				if (path === watchedTranscriptPath) await stat.mock.results[index].value;
			}
			expect(observedAcceptedPrompts).toEqual([]);

			const appendInput = (step: number, prompt: string) => {
				observerNowMs = baseTimeMs + (step + 1) * 5_000 + 500;
				appendFileSync(
					watchedTranscriptPath,
					`${JSON.stringify({
						step_index: step,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: new Date(observerNowMs - 500).toISOString(),
						content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
					})}\n`,
					"utf8",
				);
			};

			// 直接验证已注册的目录回调。低频轮询会关闭并重挂 watcher，不能替它通过这组断言。
			const first = "文件监听唤醒捕获的新输入";
			stat.mockClear();
			appendInput(1, first);
			watcher.value.emit("change", "change", basename(watchedTranscriptPath));
			expect(stat).toHaveBeenCalledWith(watchedTranscriptPath);
			await vi.waitFor(() => expect(observedAcceptedPrompts).toEqual([first]), { timeout: 10_000 });
			expect(closedBeforeFirstAcceptance).toBe(false);

			// 再静默追加一次，不发模拟事件、不手动补读。macOS 原生通知可能延迟或缺失，
			// 保留生产观察器的目录监听和 15 秒元数据轮询，验证最终能自动接受输入。
			const second = "静默追加的下一条输入";
			appendInput(2, second);
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				context,
				{
					waitedForDescription: "等待 Antigravity 观察器自动接受静默追加的输入",
					softDeadlineMsExpectedOnUncontendedHost: 25_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 100_000,
				},
				() => observedAcceptedPrompts.length >= 2,
				{ describeLastObservedStateForFailureMessage: () => JSON.stringify(observedAcceptedPrompts) },
			);
			expect(observedAcceptedPrompts).toEqual([first, second]);
		} finally {
			stat.mockRestore();
			watch.mockRestore();
			activityObserver.dispose();
		}

		// F10：持久化推进观察器对存量 transcriptPath: null 的 Antigravity 摘要也能触发探测并回填推进时间
		const progressTranscriptPath = buildAntigravityNativeTranscriptPath(home, NEW_CONVERSATION_ID);
		if (!progressTranscriptPath) throw new Error("expected canonical path");
		mkdirSync(dirname(progressTranscriptPath), { recursive: true });
		writeFileSync(
			progressTranscriptPath,
			`${JSON.stringify({
				step_index: 0,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-04T09:30:00Z",
				content: "存量会话回复内容",
			})}\n`,
			"utf8",
		);
		const legacyNullPathSummary = runtimeTaskSessionSummarySchema.parse({
			taskId: "task-f10",
			agentId: "antigravity",
			workspacePath: repoDir,
			runtimeSessionIncarnationId: "inc-f10",
			pid: null,
			startedAt: Date.parse("2026-12-04T09:00:00.000Z"),
			updatedAt: Date.parse("2026-12-04T09:30:05.000Z"),
			lastOutputAt: Date.parse("2026-12-04T09:30:05.000Z"),
			reviewReason: null,
			exitCode: 0,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: NEW_CONVERSATION_ID,
				transcriptPath: null,
				observedAt: Date.parse("2026-12-04T09:00:05.000Z"),
			},
		});
		const recordedActivities: Array<{ taskId: string; observedAtMs: number }> = [];
		const fakeManager = {
			getSummary: (taskId: string) => (taskId === "task-f10" ? legacyNullPathSummary : null),
			recordPersistedAgentTranscriptConversationProgress: (
				taskId: string,
				observation: { observedAtMs: number },
			) => {
				recordedActivities.push({ taskId, observedAtMs: observation.observedAtMs });
				return legacyNullPathSummary;
			},
		} as unknown as TerminalSessionManager;
		const progressObserver = createPersistedAgentTranscriptConversationProgressObserver({ cooldownMs: 0 });
		try {
			progressObserver.observeTaskSessionSummary("ws-f10", legacyNullPathSummary, fakeManager);
			await vi.waitFor(() => expect(recordedActivities.length).toBeGreaterThan(0), { timeout: 10_000 });

			expect(recordedActivities).toEqual([
				{ taskId: "task-f10", observedAtMs: Date.parse("2026-12-04T09:30:00.000Z") },
			]);
		} finally {
			progressObserver.dispose();
		}
	}, 135_000);

	it("支持 Peer 会话原生 ACP 复刻、beforeAgentProcessLaunch 前置门控、spawn 即刻盖章、就绪前崩溃续投首条消息与打开失败保留子 ID", async (context) => {
		const home = createIsolatedHome();
		const repoDir = join(home, "repo");
		const convDbDir = join(home, ".gemini", "antigravity-cli", "conversations");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(convDbDir, { recursive: true });
		writeFileSync(join(convDbDir, `${SEED_CONVERSATION_ID}.db`), "parent-db", "utf8");

		const forkCounterPath = join(home, "fork-count.txt");
		writeFileSync(forkCounterPath, "0", "utf8");
		const fakeAgyPath = join(home, "fake-agy-peer-fork");
		const FORKED_CHILD_IDS = [
			"22222222-3333-4444-8555-666666666661",
			"22222222-3333-4444-8555-666666666662",
			"22222222-3333-4444-8555-666666666663",
			"22222222-3333-4444-8555-666666666664",
			"22222222-3333-4444-8555-666666666665",
			"22222222-3333-4444-8555-666666666666",
			"22222222-3333-4444-8555-666666666667",
			"22222222-3333-4444-8555-666666666668",
		];
		writeFileSync(
			fakeAgyPath,
			`${nodeScriptHeader()}
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const counterPath = ${JSON.stringify(forkCounterPath)};
const convDir = ${JSON.stringify(convDbDir)};
const childIds = ${JSON.stringify(FORKED_CHILD_IDS)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
rl.on("line", (line) => {
	if (!line.trim()) return;
	const req = JSON.parse(line);
	if (req.method === "initialize") {
		send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } } } });
	} else if (req.method === "session/fork") {
		const count = Number(fs.readFileSync(counterPath, "utf8").trim() || "0");
		fs.writeFileSync(counterPath, String(count + 1), "utf8");
		const nextId = childIds[count] ?? childIds[childIds.length - 1];
		fs.writeFileSync(path.join(convDir, nextId + ".db"), "child-db-" + count, "utf8");
		send({ jsonrpc: "2.0", id: req.id, result: { sessionId: nextId } });
	} else if (req.method === "session/close") {
		send({ jsonrpc: "2.0", id: req.id, result: {} });
	}
});
rl.on("close", () => process.exit(0));
`,
			"utf8",
		);
		chmodSync(fakeAgyPath, 0o755);
		const readForkCount = () => Number(readFileSync(forkCounterPath, "utf8").trim());

		// 1. 首次空消息复刻（含 Plan Mode）
		const emptyForkLaunch = await prepareAgentLaunch({
			taskId: "peer-empty",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "",
			startInPlanMode: true,
			forkLatestWorkingDirectorySession: true,
			taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
			runtimeSessionIncarnationId: "inc-peer-empty",
			taskConversationSessionMetadata: {
				workspaceTaskId: "host-task",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "host-task",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		expect(readForkCount()).toBe(1);
		expect(emptyForkLaunch.antigravityForkedChildConversationId).toBe(FORKED_CHILD_IDS[0]);
		expect(emptyForkLaunch.antigravitySeededConversationId).toBe(FORKED_CHILD_IDS[0]);
		expect(emptyForkLaunch.antigravitySeededConversationPurpose).toBe("fork");
		expect(emptyForkLaunch.resumesPriorAgentConversation).toBe(true);
		expect(emptyForkLaunch.args).toContain("--conversation");
		expect(emptyForkLaunch.args).toContain(FORKED_CHILD_IDS[0]);
		expect(emptyForkLaunch.args).toContain("--mode=plan");
		expect(emptyForkLaunch.deferredStartupPromptText).toBeUndefined();

		// 2. 续接已复刻的 Peer 会话（仍携带持久 forkLatestWorkingDirectorySession: true）不报错也不重复 fork
		const resumedForkLaunch = await prepareAgentLaunch({
			taskId: "peer-empty",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "不会被重投",
			startInPlanMode: true,
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: FORKED_CHILD_IDS[0],
				sourceSessionReuseMode: "resume_existing_session",
			},
			forkLatestWorkingDirectorySession: true,
			taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
			runtimeSessionIncarnationId: "inc-peer-empty-resume",
		});
		expect(readForkCount()).toBe(1);
		expect(resumedForkLaunch.args).toContain("--conversation");
		expect(resumedForkLaunch.args).toContain(FORKED_CHILD_IDS[0]);
		expect(resumedForkLaunch.args).not.toContain("--mode=plan");
		expect(resumedForkLaunch.antigravityForkedChildConversationId).toBeUndefined();
		expect(resumedForkLaunch.deferredStartupPromptText).toBeUndefined();

		// 3. By the way 只读会话与无来源 ID 的裸 fork 仍被拒绝
		await expect(
			prepareAgentLaunch({
				taskId: "btw-agy",
				agentId: "antigravity",
				binary: fakeAgyPath,
				args: [],
				cwd: repoDir,
				prompt: "只读提问",
				readOnlyQuestionSession: true,
			}),
		).rejects.toThrow(/does not support/);
		await expect(
			prepareAgentLaunch({
				taskId: "bare-fork",
				agentId: "antigravity",
				binary: fakeAgyPath,
				args: [],
				cwd: repoDir,
				prompt: "",
				forkLatestWorkingDirectorySession: true,
			}),
		).rejects.toThrow(/recorded source conversation ID/);

		// 4. TerminalSessionManager 全生命周期
		const { spawned, spawner } = createFakePtyEnvironment();
		const workspaceId = "test-agy-fork";
		const createManager = () => {
			const instance = new TerminalSessionManager({
				hostedTerminalPtyProcessSpawner: spawner,
				automaticFailureContinuationWorkspaceId: workspaceId,
			});
			managersToDispose.push(instance);
			return instance;
		};
		const manager = createManager();

		// 4a. prepareAgentLaunch 之前复验失败或 beforeAgentProcessLaunch 拒绝时，绝不执行 agy acp session/fork
		const forkCountBeforePreCheck = readForkCount();
		await expect(
			manager.startTaskSession({
				taskId: "peer-stale-precheck",
				agentId: "antigravity",
				binary: fakeAgyPath,
				args: [],
				cwd: repoDir,
				prompt: "不应 fork",
				taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
				revalidateTaskConversationSessionMainContextForkSource: async () => {
					throw new Error("主会话在创建期间已变化");
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: "host-task",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "host-task",
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "不应 fork",
				},
			}),
		).rejects.toThrow(/主会话在创建期间已变化/);
		expect(readForkCount()).toBe(forkCountBeforePreCheck);

		await expect(
			manager.startTaskSession({
				taskId: "peer-before-launch-blocked",
				agentId: "antigravity",
				binary: fakeAgyPath,
				args: [],
				cwd: repoDir,
				prompt: "被 Stop 门控拦截",
				taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
				beforeAgentProcessLaunch: async () => {
					throw new Error("任务已停止执行");
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: "host-task",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "host-task",
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "被 Stop 门控拦截",
				},
			}),
		).rejects.toThrow(/任务已停止执行/);
		expect(readForkCount()).toBe(forkCountBeforePreCheck);

		// 4b. 带首条消息的复刻：beforeAgentProcessLaunch 在 session/fork 前与 PTY 启动前各核验一次；
		// 若在 fork 期间资格被撤销（例如创建者收到 Stop），第二次核验拦截 PTY 启动且不发送首条消息
		let blockedAfterForkCalls = 0;
		const spawnedBeforeBlockedAfterFork = spawned.length;
		await expect(
			manager.startTaskSession({
				taskId: "peer-stopped-during-fork",
				agentId: "antigravity",
				binary: fakeAgyPath,
				args: [],
				cwd: repoDir,
				prompt: "fork 期间被 Stop 不得启动 PTY",
				taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
				beforeAgentProcessLaunch: async () => {
					blockedAfterForkCalls += 1;
					if (blockedAfterForkCalls === 2) throw new Error("创建者已被显式停止");
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: "host-task",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "host-task",
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "fork 期间被 Stop 不得启动 PTY",
				},
			}),
		).rejects.toThrow(/创建者已被显式停止/);
		expect(blockedAfterForkCalls).toBe(2);
		expect(spawned.length).toBe(spawnedBeforeBlockedAfterFork);

		let beforeLaunchCallCount = 0;
		const startedSummary = await manager.startTaskSession({
			taskId: "peer-with-prompt",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "沿用主会话结论补写测试",
			taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
			beforeAgentProcessLaunch: async () => {
				beforeLaunchCallCount += 1;
				if (beforeLaunchCallCount === 1) expect(readForkCount()).toBe(2);
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "host-task",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "host-task",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: "沿用主会话结论补写测试",
			},
		});
		expect(beforeLaunchCallCount).toBe(2);
		expect(readForkCount()).toBe(3);
		expect(startedSummary.agentNativeConversationSessionIdentity?.sourceAgentId).toBe("antigravity");
		expect(startedSummary.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(FORKED_CHILD_IDS[2]);
		expect(startedSummary.taskConversationSessionNativeIdentityRecovery).toBeNull();
		const procForkPrompt = spawned[0];
		expect(procForkPrompt.request.args).toContain(FORKED_CHILD_IDS[2]);
		const incForkPrompt = startedSummary.runtimeSessionIncarnationId ?? "";
		procForkPrompt.emitOutput(`\u001b]0;kanban-agy ${incForkPrompt} idle ${FORKED_CHILD_IDS[2]}\u0007`);
		await waitForSubmission(context, procForkPrompt);
		expect(procForkPrompt.writes.join("")).toContain("沿用主会话结论补写测试");

		// 4c. 首代已复刻出子 ID，可以自动续接；第二代只有旧 ID，按 37431 的规则无本代进展即报错须熔断。
		const earlyCrashSummary = await manager.startTaskSession({
			taskId: "peer-early-crash",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "就绪前崩溃绝不丢失的首条消息",
			startInPlanMode: true,
			taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
			taskConversationSessionMetadata: {
				workspaceTaskId: "host-task",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "host-task",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: "就绪前崩溃…",
			},
		});
		expect(readForkCount()).toBe(4);
		expect(earlyCrashSummary.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(FORKED_CHILD_IDS[3]);
		const detachEarlyCrashListener = manager.attach("peer-early-crash", {});
		const procBeforeCrash1 = spawned[1];
		procBeforeCrash1.emitExit(1);
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待 Antigravity 复刻会话第一次就绪前崩溃后自动重启",
				softDeadlineMsExpectedOnUncontendedHost: 2_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => spawned.length >= 3,
		);
		expect(readForkCount()).toBe(4);
		const procAfterCrash1 = spawned[2];
		expect(procAfterCrash1?.request.args).toContain("--conversation");
		expect(procAfterCrash1?.request.args).toContain(FORKED_CHILD_IDS[3]);
		expect(procAfterCrash1?.request.args).toContain("--mode=plan");
		procAfterCrash1.emitExit(1);
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待 Antigravity 复刻续接在就绪前报错后熔断",
				softDeadlineMsExpectedOnUncontendedHost: 4_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 12_000,
			},
			() => manager.getSummary("peer-early-crash")?.warningMessage?.includes("已停止自动重启") === true,
		);
		expect(spawned).toHaveLength(3);
		const halted = manager.getSummary("peer-early-crash");
		expect(halted?.warningMessage).toContain("首条消息尚未投递");
		expect(halted?.warningMessage).toContain("手动续接");
		expect(halted?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(FORKED_CHILD_IDS[3]);
		expect(procBeforeCrash1.writes).toEqual([]);
		expect(procAfterCrash1.writes).toEqual([]);
		if (!halted?.agentNativeConversationSessionIdentity) throw new Error("缺少熔断后的复刻子会话身份");
		expect(JSON.stringify(halted)).not.toContain("绝不丢失的首条消息");
		// 子 ID 不匹配与升级前仅有内存的记录，都不能承诺或触发续投。
		for (const record of [
			{
				...halted,
				agentNativeConversationSessionIdentity: {
					...halted.agentNativeConversationSessionIdentity,
					nativeSessionId: FORKED_CHILD_IDS[2],
				},
			},
			{
				...halted,
				taskId: "legacy-session",
				runtimeSessionIncarnationId: "old-incarnation",
				warningMessage:
					"已停止自动重启。首条消息尚未投递。手动续接原来的子会话时会尝试发送内存中的待发消息，请确认投递情况后再决定是否补发。",
			},
		]) {
			const unavailable = createManager();
			unavailable.hydrateFromRecord({ [record.taskId]: record });
			expect(unavailable.getSummary(record.taskId)?.warningMessage).toContain("未能恢复待发原文");
			expect((await unavailable.getRestoreSnapshot(record.taskId))?.snapshot).toContain("请手动补发");
		}
		// 异常重启可能只留下第一代的活进程摘要，此时也能凭同一子 ID 找回第二代留下的消息。
		const previousGeneration = createManager();
		previousGeneration.hydrateFromRecord({ [earlyCrashSummary.taskId]: earlyCrashSummary });
		expect(previousGeneration.getSummary(halted.taskId)?.warningMessage).toContain("首条消息尚未投递");
		const restartRuntime = async (previous: TerminalSessionManager) => {
			const summary = previous.getSummary("peer-early-crash");
			if (!summary) throw new Error("缺少复刻子会话摘要");
			if (summary.pid !== null) previous.markInterruptedAndStopAll();
			await persistSafelyStoppedRuntimeSessionsByWorkspaceId(workspaceId, [summary]);
			const restored = createManager();
			restored.hydrateFromRecord(await loadPersistedWorkspaceSessionsById(workspaceId));
			return restored;
		};
		const restarted = await restartRuntime(manager);
		expect(restarted.getSummary("peer-early-crash")?.warningMessage).toBe(halted?.warningMessage);
		expect((await restarted.getRestoreSnapshot("peer-early-crash"))?.snapshot).toContain("首条消息尚未投递");
		const manualResume = {
			taskId: "peer-early-crash",
			agentId: "antigravity" as const,
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		};
		await restarted.refreshTaskTerminal(
			{
				...manualResume,
				priorAgentConversationResumption: createPriorAgentConversationResumption(
					"stale_reclaimed_session_auto_resume_on_user_visit",
				),
			},
			"stale_session_client_auto_resume",
		);
		expect(spawned).toHaveLength(3);
		// 续接在 spawn 前被拒，记录仍可跨重启重试。
		await expect(
			restarted.refreshTaskTerminal({
				...manualResume,
				beforeAgentProcessLaunch: async () => {
					throw new Error("复刻续接门禁拒绝");
				},
			}),
		).rejects.toThrow(/复刻续接门禁拒绝/);
		const beforeReady = await restartRuntime(restarted);
		await beforeReady.refreshTaskTerminal(manualResume);
		expect(spawned).toHaveLength(4);
		// 新 PTY 已装载，输入框尚未就绪时再次停机。
		const retry = await restartRuntime(beforeReady);
		expect(spawned[3].writes).toEqual([]);
		expect(retry.getSummary(halted.taskId)?.warningMessage).toContain("首条消息尚未投递");
		await retry.refreshTaskTerminal(manualResume);
		expect(readForkCount()).toBe(4);
		const procAfterCrash2 = spawned[4];
		expect(procAfterCrash2?.request.args).toContain("--conversation");
		expect(procAfterCrash2?.request.args).toContain(FORKED_CHILD_IDS[3]);
		expect(procAfterCrash2.request.args).toContain("--mode=plan");
		expect(procAfterCrash2.writes).toEqual([]);
		const incAfterCrash2 = retry.getSummary("peer-early-crash")?.runtimeSessionIncarnationId ?? "";
		procAfterCrash2.emitOutput(`\u001b]0;kanban-agy ${incAfterCrash2} idle ${FORKED_CHILD_IDS[3]}\u0007`);
		await waitForSubmission(context, procAfterCrash2);
		expect(procAfterCrash2.writes.join("").match(/就绪前崩溃绝不丢失的首条消息/g)).toHaveLength(1);
		const stale = createManager();
		stale.hydrateFromRecord({ [halted.taskId]: halted });
		expect(stale.getSummary(halted.taskId)?.warningMessage).toContain("未能恢复待发原文");
		// 已送出的首条消息和 Plan 起步设置不随下一次手动续接重放。
		const afterDelivery = await restartRuntime(retry);
		await afterDelivery.refreshTaskTerminal(manualResume);
		expect(readForkCount()).toBe(4);
		const resumedAfterDelivery = spawned[5];
		expect(resumedAfterDelivery.request.args).toContain(FORKED_CHILD_IDS[3]);
		expect(resumedAfterDelivery.request.args).not.toContain("--mode=plan");
		const resumedIncarnation = afterDelivery.getSummary("peer-early-crash")?.runtimeSessionIncarnationId;
		vi.useFakeTimers();
		try {
			resumedAfterDelivery.emitOutput(`\u001b]0;kanban-agy ${resumedIncarnation} idle ${FORKED_CHILD_IDS[3]}\u0007`);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(resumedAfterDelivery.writes).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
		detachEarlyCrashListener?.();
		// 另一个运行时已消费记录。旧读者不能再投递，也不能永久卡住手动续接。
		await expect(previousGeneration.refreshTaskTerminal(manualResume)).rejects.toThrow(/已停止本次投递/);
		expect(spawned.at(-1)?.writes).toEqual([]);
		expect(previousGeneration.getSummary(halted.taskId)?.warningMessage).toContain("再次手动续接将不补发");
		await previousGeneration.refreshTaskTerminal(manualResume);
		expect(spawned.at(-1)?.request.args).not.toContain("--mode=plan");

		// 4d. 若 agy 打开复刻子会话失败并回落空输入框 idle -，停止延迟投递、显示复刻专用警告，并保留已落盘的子 ID
		const failedOpenSummary = await manager.startTaskSession({
			taskId: "peer-open-fallback",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "绝不发进空对话",
			taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
			taskConversationSessionMetadata: {
				workspaceTaskId: "host-task",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "host-task",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: "绝不发进空对话",
			},
		});
		const procFailedOpen = spawned[spawned.length - 1];
		const incFailedOpen = failedOpenSummary.runtimeSessionIncarnationId ?? "";
		procFailedOpen.emitOutput(`\u001b]0;kanban-agy ${incFailedOpen} idle -\u0007`);
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(procFailedOpen.writes).toEqual([]);
		const summaryAfterFailedOpen = manager.getSummary("peer-open-fallback");
		expect(summaryAfterFailedOpen?.warningMessage).toContain("无法打开复刻后的 Antigravity 子会话");
		expect(summaryAfterFailedOpen?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(FORKED_CHILD_IDS[4]);
		const detachFailedOpen = manager.attach("peer-open-fallback", {});
		const spawnCountBeforeExit = spawned.length;
		procFailedOpen.emitExit(1);
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待复刻子会话打开失败后异常退出并熔断",
				softDeadlineMsExpectedOnUncontendedHost: 2_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => manager.getSummary("peer-open-fallback")?.warningMessage?.includes("已停止自动重启") === true,
		);
		expect(spawned).toHaveLength(spawnCountBeforeExit);
		expect(manager.getSummary("peer-open-fallback")?.warningMessage).toContain("无法打开复刻后的 Antigravity 子会话");
		detachFailedOpen?.();

		// 4e. 独立任务经 taskAgentSessionInitialization (fork_existing_session) 在空 prompt 与非空 prompt 下均调用原生 session/fork
		const initializedForkEmptyLaunch = await prepareAgentLaunch({
			taskId: "independent-agy-empty",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "",
			startInPlanMode: false,
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
			},
			runtimeSessionIncarnationId: "inc-independent-empty",
		});
		expect(initializedForkEmptyLaunch.antigravityForkedChildConversationId).toBe(FORKED_CHILD_IDS[5]);
		expect(initializedForkEmptyLaunch.antigravitySeededConversationPurpose).toBe("fork");
		expect(initializedForkEmptyLaunch.resumesPriorAgentConversation).toBe(true);
		expect(initializedForkEmptyLaunch.args).toContain("--conversation");
		expect(initializedForkEmptyLaunch.args).toContain(FORKED_CHILD_IDS[5]);
		expect(initializedForkEmptyLaunch.deferredStartupPromptText).toBeUndefined();

		const initializedForkWithPromptLaunch = await prepareAgentLaunch({
			taskId: "independent-agy-prompt",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "继续独立任务实现",
			startInPlanMode: true,
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
			},
			runtimeSessionIncarnationId: "inc-independent-prompt",
		});
		expect(initializedForkWithPromptLaunch.antigravityForkedChildConversationId).toBe(FORKED_CHILD_IDS[6]);
		expect(initializedForkWithPromptLaunch.args).toContain("--mode=plan");
		expect(initializedForkWithPromptLaunch.deferredStartupPromptText).toContain("继续独立任务实现");

		// 无监听者不能自动重启，仍要为同一子会话的手动续接保留未投递的首条消息。
		const unattendedTaskId = "peer-without-listener";
		await manager.startTaskSession({
			taskId: unattendedTaskId,
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: repoDir,
			prompt: "后台复刻的首条消息",
			startInPlanMode: true,
			taskConversationSessionContextForkSourceNativeSessionId: SEED_CONVERSATION_ID,
		});
		const unattendedSpawnCount = spawned.length;
		spawned[unattendedSpawnCount - 1].emitExit(1);
		expect(manager.getSummary(unattendedTaskId)?.warningMessage).toContain("手动续接");
		expect((await manager.getRestoreSnapshot(unattendedTaskId))?.snapshot).toContain("首条消息尚未投递");
		expect(spawned).toHaveLength(unattendedSpawnCount);
		const resumed = await manager.refreshTaskTerminal({ ...manualResume, taskId: unattendedTaskId });
		expect(spawned).toHaveLength(unattendedSpawnCount + 1);
		const unattended = spawned[spawned.length - 1];
		expect(readForkCount()).toBe(8);
		expect(unattended.request.args).toContain(FORKED_CHILD_IDS[7]);
		expect(unattended.request.args).toContain("--mode=plan");
		unattended.emitOutput(
			`\u001b]0;kanban-agy ${resumed.runtimeSessionIncarnationId} idle ${FORKED_CHILD_IDS[7]}\u0007`,
		);
		await waitForSubmission(context, unattended);
		expect(unattended.writes.join("")).toContain("后台复刻的首条消息");

		// 原文只归所属工作区和宿主卡，永久删卡清理，写盘失败明确降级为内存。
		const prompt = {
			purpose: "fork" as const,
			conversationId: FORKED_CHILD_IDS[3],
			promptText: "待发原文",
			startInPlanMode: false,
		};
		const pending = retainAntigravityForkPrompt(workspaceId, halted, prompt);
		if (!pending.filePath) throw new Error("缺少持久记录");
		expect(restoreAntigravityForkPrompt(workspaceId, halted)?.pending?.prompt).toEqual(prompt);
		expect(restoreAntigravityForkPrompt("other", halted)?.pending).toBeUndefined();
		writeFileSync(pending.filePath, "{");
		expect(restoreAntigravityForkPrompt(workspaceId, halted)?.hint).toContain("未能恢复待发原文");
		expect(restoreAntigravityForkPrompt(workspaceId, { ...halted, warningMessage: null })).toBeUndefined();
		await discardAntigravityForkPromptsForDeletedTasks(workspaceId, ["host-task"]);
		expect(restoreAntigravityForkPrompt(workspaceId, halted)?.pending).toBeUndefined();
		const storageRoot = dirname(dirname(pending.filePath));
		expect(existsSync(storageRoot)).toBe(false);
		retainAntigravityForkPrompt(workspaceId, halted, prompt);
		const shutdownFailure = createManager();
		shutdownFailure.hydrateFromRecord({ [halted.taskId]: halted });
		await shutdownFailure.refreshTaskTerminal(manualResume);
		expect(existsSync(storageRoot)).toBe(false);
		mkdirSync(storageRoot);
		writeFileSync(dirname(pending.filePath), "阻止重新创建目录");
		const stopped = await stopActiveTerminalAndAcpRuntimeSessionsForWorkspace({
			terminalManager: shutdownFailure,
			acpTaskSessionService: null,
		});
		expect(stopped.runtimeSessionSummariesForSafePersistence[0].warningMessage).toContain("未能恢复待发原文");
		const fallback = retainAntigravityForkPrompt(workspaceId, halted, prompt);
		expect(fallback.prompt).toEqual(prompt);
		const warningMessage = pendingForkPromptHint(fallback);
		expect(warningMessage).toContain("保存失败");
		expect(restoreAntigravityForkPrompt(workspaceId, { ...halted, warningMessage })?.hint).toContain(
			"未能恢复待发原文",
		);
		// 内部六次等待硬档合计 62 秒，另有多次 ACP 子进程冷启动与回收。
	}, 105_000);

	it("按四层优先级注入或清除 AGY_CLI_AUTO_COMPACT_OVERRIDE，并覆盖新开/续跑/大提示词/重启分支", async () => {
		createIsolatedHome();
		const cwd = mkdtempSync(join(tmpdir(), "kanban-agy-compact-env-"));
		tempDirs.push(cwd);

		// 1. 优先级纯函数全矩阵 + buildTerminalEnvironment 清除验证
		// 1a. request.env 显式指定胜过显式配置和宿主环境变量
		expect(
			resolveAntigravityAutoCompactOverrideEnv({
				requestEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "750K" },
				processEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "900K" },
				policy: { value: "500K", explicitlyConfigured: true },
			}),
		).toEqual({ [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "750K" });

		// 1b. request.env 显式传入 undefined 时，同样清除宿主环境变量
		const clearedByRequest = resolveAntigravityAutoCompactOverrideEnv({
			requestEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: undefined },
			processEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "900K" },
			policy: { value: "500K", explicitlyConfigured: true },
		});
		expect(clearedByRequest).toEqual({ [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: undefined });

		// 1c. config.json 显式配置字符串胜过宿主环境变量
		expect(
			resolveAntigravityAutoCompactOverrideEnv({
				processEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "900K" },
				policy: { value: "500K", explicitlyConfigured: true },
			}),
		).toEqual({ [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "500K" });

		// 1d. config.json 显式配置 null 产出 undefined，经 buildTerminalEnvironment 彻底删除宿主继承值
		const explicitNullLaunchEnv = resolveAntigravityAutoCompactOverrideEnv({
			processEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "900K" },
			policy: { value: null, explicitlyConfigured: true },
		});
		expect(explicitNullLaunchEnv).toEqual({ [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: undefined });
		const prevEnvVal = process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY];
		process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = "900K";
		try {
			const mergedEnv = buildTerminalEnvironment({ forceColor: true }, undefined, explicitNullLaunchEnv);
			expect(Object.hasOwn(mergedEnv, ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY)).toBe(false);
		} finally {
			if (prevEnvVal === undefined) {
				delete process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY];
			} else {
				process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = prevEnvVal;
			}
		}

		// 1e. Windows 大小写不敏感环境变量键：显式 null 与覆写均须清掉小写变体键，防止残留给 agy
		expect(
			resolveAntigravityAutoCompactOverrideEnv({
				processEnv: { agy_cli_auto_compact_override: "700K" },
				policy: { value: null, explicitlyConfigured: true },
				platform: "win32",
			}),
		).toEqual({
			agy_cli_auto_compact_override: undefined,
			[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: undefined,
		});
		expect(
			resolveAntigravityAutoCompactOverrideEnv({
				processEnv: { agy_cli_auto_compact_override: "700K" },
				policy: { value: "500K", explicitlyConfigured: true },
				platform: "win32",
			}),
		).toEqual({
			agy_cli_auto_compact_override: undefined,
			[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "500K",
		});

		// 1f. config.json 未显式配置时：非空宿主环境变量优先保留；空值/缺席则回落默认值 600K
		expect(
			resolveAntigravityAutoCompactOverrideEnv({
				processEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "700K" },
				policy: { value: "600K", explicitlyConfigured: false },
			}),
		).toEqual({});
		expect(
			resolveAntigravityAutoCompactOverrideEnv({
				processEnv: { [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "   " },
				policy: { value: "600K", explicitlyConfigured: false },
			}),
		).toEqual({ [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "600K" });
		expect(
			resolveAntigravityAutoCompactOverrideEnv({
				processEnv: {},
				policy: { value: "600K", explicitlyConfigured: false },
			}),
		).toEqual({ [ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "600K" });

		// 2. prepareAgentLaunch 各分支统一携带 AGY_CLI_AUTO_COMPACT_OVERRIDE
		const policy = { value: "550K", explicitlyConfigured: true };
		const freshLaunch = await prepareAgentLaunch({
			taskId: "agy-env-fresh",
			agentId: "antigravity",
			args: [],
			cwd,
			prompt: "hello",
			antigravityAutoCompactOverridePolicy: policy,
		});
		expect(freshLaunch.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("550K");

		const explicitSelectionLaunch = await prepareAgentLaunch({
			taskId: "agy-env-explicit-selection",
			agentId: "antigravity",
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--conversation", SEED_CONVERSATION_ID],
			cwd,
			prompt: "",
			antigravityAutoCompactOverridePolicy: policy,
		});
		expect(explicitSelectionLaunch.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("550K");

		const carryForwardLaunch = await prepareAgentLaunch({
			taskId: "agy-env-carry-forward",
			agentId: "antigravity",
			args: [],
			cwd,
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
			antigravityCarryForwardUndispatchedSeededStartupPrompt: {
				conversationId: SEED_CONVERSATION_ID,
				purpose: "fork",
				promptText: "carried prompt",
				startInPlanMode: false,
			},
			antigravityAutoCompactOverridePolicy: policy,
		});
		expect(carryForwardLaunch.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("550K");

		const resumeLaunch = await prepareAgentLaunch({
			taskId: "agy-env-resume",
			agentId: "antigravity",
			args: [],
			cwd,
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
			antigravityAutoCompactOverridePolicy: policy,
		});
		expect(resumeLaunch.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("550K");

		const largePromptLaunch = await prepareAgentLaunch({
			taskId: "agy-env-large",
			agentId: "antigravity",
			args: [],
			cwd,
			prompt: "x".repeat(13 * 1024),
			antigravityAutoCompactOverridePolicy: policy,
		});
		expect(largePromptLaunch.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("550K");

		const initLaunch = await prepareAgentLaunch({
			taskId: "agy-env-init",
			agentId: "antigravity",
			args: [],
			cwd,
			prompt: "seed prompt",
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
			antigravityAutoCompactOverridePolicy: policy,
		});
		expect(initLaunch.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("550K");

		// 3. TerminalSessionManager 每次启动与同会话重启均动态读取策略；
		// 显式 null 在 process.env 有值时能真实清除；策略读取失败时不得先杀掉仍在运行的旧 PTY
		let activePolicy: { value: string | null; explicitlyConfigured: boolean } = {
			value: "600K",
			explicitlyConfigured: true,
		};
		let shouldFailPolicyRead = false;
		const { spawner, spawned } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readAntigravityAutoCompactOverridePolicy: async () => {
				if (shouldFailPolicyRead) {
					throw new Error("模拟全局配置读取失败");
				}
				return activePolicy;
			},
		});
		managersToDispose.push(manager);

		const savedEnvBeforeManager = process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY];
		process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = "900K";
		try {
			await manager.startTaskSession({
				taskId: "agy-mgr-1",
				agentId: "antigravity",
				binary: "agy",
				args: [],
				cwd,
				prompt: "first",
			});
			expect(spawned[0]?.request.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("600K");
			const incarnation1 = manager.getSummary("agy-mgr-1")?.runtimeSessionIncarnationId;
			spawned[0]?.emitOutput(`\u001b]0;kanban-agy ${incarnation1} idle ${SEED_CONVERSATION_ID}\u0007`);

			// refreshTaskTerminal 重启同一会话时若配置读取失败，必须保留正在运行的旧 PTY（stopped === false）
			shouldFailPolicyRead = true;
			await expect(
				manager.refreshTaskTerminal({
					taskId: "agy-mgr-1",
					agentId: "antigravity",
					binary: "agy",
					args: [],
					cwd,
					prompt: "",
				}),
			).rejects.toThrow("模拟全局配置读取失败");
			expect(spawned[0]?.stopped).toBe(false);
			expect(spawned).toHaveLength(1);

			// 恢复配置读取并切换为显式 null 后经 refreshTaskTerminal 重启同一会话，须真正清除 process.env 中的 900K
			shouldFailPolicyRead = false;
			activePolicy = { value: null, explicitlyConfigured: true };
			await manager.refreshTaskTerminal({
				taskId: "agy-mgr-1",
				agentId: "antigravity",
				binary: "agy",
				args: [],
				cwd,
				prompt: "",
			});
			expect(spawned[0]?.stopped).toBe(true);
			expect(Object.hasOwn(spawned[1]?.request.env ?? {}, ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY)).toBe(
				false,
			);
		} finally {
			if (savedEnvBeforeManager === undefined) {
				delete process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY];
			} else {
				process.env[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = savedEnvBeforeManager;
			}
		}
	});

	it("支持新建 Task 通过 taskAgentSessionInitialization(fork_existing_session) 跨 worktree 原生分叉、重启不二次 fork 及失败未 spawn 回传", async (context) => {
		const home = createIsolatedHome();
		const sourceRepoDir = join(home, "source-worktree");
		const targetWorktreeDir = join(home, "target-worktree");
		const convDbDir = join(home, ".gemini", "antigravity-cli", "conversations");
		mkdirSync(sourceRepoDir, { recursive: true });
		mkdirSync(targetWorktreeDir, { recursive: true });
		mkdirSync(convDbDir, { recursive: true });
		writeFileSync(join(convDbDir, `${SEED_CONVERSATION_ID}.db`), "source-db", "utf8");

		const forkLogPath = join(home, "task-init-fork-log.json");
		writeFileSync(forkLogPath, "[]", "utf8");
		const FORKED_CHILD_IDS = ["33333333-4444-4555-8666-777777777771", "33333333-4444-4555-8666-777777777772"];
		const fakeAgyPath = join(home, "fake-agy-task-init-fork");
		writeFileSync(
			fakeAgyPath,
			`${nodeScriptHeader()}
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const logPath = ${JSON.stringify(forkLogPath)};
const convDir = ${JSON.stringify(convDbDir)};
const childIds = ${JSON.stringify(FORKED_CHILD_IDS)};
const failMode = process.env.FAKE_AGY_FAIL_FORK === "1";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
rl.on("line", (line) => {
	if (!line.trim()) return;
	const req = JSON.parse(line);
	if (req.method === "initialize") {
		send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } } } });
	} else if (req.method === "session/fork") {
		const entries = JSON.parse(fs.readFileSync(logPath, "utf8"));
		entries.push({ sessionId: req.params.sessionId, cwd: req.params.cwd });
		fs.writeFileSync(logPath, JSON.stringify(entries), "utf8");
		if (failMode) {
			send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "simulated fork failure" } });
			return;
		}
		const nextId = childIds[entries.length - 1] ?? childIds[childIds.length - 1];
		fs.writeFileSync(path.join(convDir, nextId + ".db"), "child-db-" + entries.length, "utf8");
		send({ jsonrpc: "2.0", id: req.id, result: { sessionId: nextId } });
	} else if (req.method === "session/close") {
		send({ jsonrpc: "2.0", id: req.id, result: {} });
	}
});
rl.on("close", () => process.exit(0));
`,
			"utf8",
		);
		chmodSync(fakeAgyPath, 0o755);
		const readForkLog = () =>
			JSON.parse(readFileSync(forkLogPath, "utf8")) as Array<{ sessionId: string; cwd: string }>;

		// 1. prepareAgentLaunch 跨 worktree fork
		const prepared = await prepareAgentLaunch({
			taskId: "new-task-fork",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: targetWorktreeDir,
			prompt: "在独立分支继续实现",
			startInPlanMode: true,
			env: { HOME: home },
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
				sourceSessionWorkingDirectoryPath: sourceRepoDir,
			},
			runtimeSessionIncarnationId: "inc-new-task-fork",
		});
		expect(readForkLog()).toEqual([{ sessionId: SEED_CONVERSATION_ID, cwd: targetWorktreeDir }]);
		expect(prepared.antigravityForkedChildConversationId).toBe(FORKED_CHILD_IDS[0]);
		expect(prepared.antigravitySeededConversationId).toBe(FORKED_CHILD_IDS[0]);
		expect(prepared.antigravitySeededConversationPurpose).toBe("fork");
		expect(prepared.resumesPriorAgentConversation).toBe(true);
		expect(prepared.args).toContain("--conversation");
		expect(prepared.args).toContain(FORKED_CHILD_IDS[0]);
		expect(prepared.args).toContain("--mode=plan");
		expect(prepared.deferredStartupPromptText).toContain("在独立分支继续实现");

		// 2. TerminalSessionManager 首次启动盖章子 ID，后续重启直接续接子 ID 不二次 fork
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);
		const launchCallContexts: Array<{ beforeNativeForkPreparation?: boolean }> = [];
		const startedSummary = await manager.startTaskSession({
			taskId: "task-init-fork-live",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: targetWorktreeDir,
			prompt: "从选定历史分叉开新卡",
			startInPlanMode: true,
			env: { HOME: home },
			beforeAgentProcessLaunch: async (_summary, launchContext) => {
				launchCallContexts.push({ beforeNativeForkPreparation: launchContext?.beforeNativeForkPreparation });
			},
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
				sourceSessionWorkingDirectoryPath: sourceRepoDir,
			},
		});
		expect(launchCallContexts).toEqual([
			{ beforeNativeForkPreparation: true },
			{ beforeNativeForkPreparation: undefined },
		]);
		expect(readForkLog()).toHaveLength(2);
		expect(startedSummary.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(FORKED_CHILD_IDS[1]);
		const firstProc = spawned[0];
		expect(firstProc.request.args).toContain("--conversation");
		expect(firstProc.request.args).toContain(FORKED_CHILD_IDS[1]);
		const inc1 = startedSummary.runtimeSessionIncarnationId ?? "";
		firstProc.emitOutput(`\u001b]0;kanban-agy ${inc1} idle ${FORKED_CHILD_IDS[1]}\u0007`);
		await waitForSubmission(context, firstProc);
		expect(firstProc.writes.join("")).toContain("从选定历史分叉开新卡");
		firstProc.emitExit(0);

		const resumedSummary = await manager.startTaskSession({
			taskId: "task-init-fork-live",
			agentId: "antigravity",
			binary: fakeAgyPath,
			args: [],
			cwd: targetWorktreeDir,
			prompt: "重启不重投",
			env: { HOME: home },
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "fork_existing_session",
				sourceSessionWorkingDirectoryPath: sourceRepoDir,
			},
		});
		expect(readForkLog()).toHaveLength(2);
		expect(resumedSummary.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(FORKED_CHILD_IDS[1]);
		expect(spawned[1]?.request.args).toContain("--conversation");
		expect(spawned[1]?.request.args).toContain(FORKED_CHILD_IDS[1]);

		// 3. beforeAgentProcessLaunch 放行后若 session/fork 在 PTY spawn 前失败，抛出 PtyAgentProcessConfirmedNotSpawnedError
		const beforeLaunch = vi.fn(async () => undefined);
		await expect(
			manager.startTaskSession({
				taskId: "task-init-fork-error",
				agentId: "antigravity",
				binary: fakeAgyPath,
				args: [],
				cwd: targetWorktreeDir,
				prompt: "fork 失败不卡住启动复核",
				env: { HOME: home, FAKE_AGY_FAIL_FORK: "1" },
				beforeAgentProcessLaunch: beforeLaunch,
				taskAgentSessionInitialization: {
					sourceAgentId: "antigravity",
					sourceSessionId: SEED_CONVERSATION_ID,
					sourceSessionReuseMode: "fork_existing_session",
				},
			}),
		).rejects.toBeInstanceOf(PtyAgentProcessConfirmedNotSpawnedError);
		expect(beforeLaunch).toHaveBeenCalledTimes(1);
		expect(spawned).toHaveLength(2);
	}, 25_000);

	it("Antigravity Plan Mode 转录前置 /plan 时，实时确认与基线补证均将 promptSubmissionAcceptance 置为 accepted", async (context) => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		// 1. 实时确认路径：原文不含 /plan ，转录记录 `/plan <原文>`
		await manager.startTaskSession({
			taskId: "agy-plan-live-acceptance",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const procLive = spawned[0];
		const incLive = manager.getSummary("agy-plan-live-acceptance")?.runtimeSessionIncarnationId ?? "";
		const outcomesLive: Array<{ status: string; reason: string | null }> = [];
		manager.submitTaskChatInputWhenReady("agy-plan-live-acceptance", "实时 Plan 模式跟进消息", {
			idempotencyKey: "k-plan-live",
			onDeliveryOutcome: (outcome) => outcomesLive.push(outcome),
		});
		procLive.emitOutput(`\u001b]0;kanban-agy ${incLive} idle -\u0007`);
		await waitForSubmission(context, procLive);
		expect(manager.getSummary("agy-plan-live-acceptance")?.agentConversationPromptSubmissionAcceptance?.status).toBe(
			"pending",
		);
		procLive.emitOutput(`\u001b]0;kanban-agy ${incLive} working ${NEW_CONVERSATION_ID}\u0007`);
		manager.confirmAcceptedAgentConversationInput("agy-plan-live-acceptance", {
			observedAtMs: Date.now(),
			eventId: `antigravity:${NEW_CONVERSATION_ID}:plan-live-0`,
			nativeSessionId: NEW_CONVERSATION_ID,
			runtimeSessionIncarnationId: incLive,
			submittedPromptText: "/plan 实时 Plan 模式跟进消息",
		});
		expect(outcomesLive).toEqual([
			{
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: {
					nativeSessionId: NEW_CONVERSATION_ID,
					eventId: `antigravity:${NEW_CONVERSATION_ID}:plan-live-0`,
				},
			},
		]);
		expect(manager.getSummary("agy-plan-live-acceptance")?.agentConversationPromptSubmissionAcceptance?.status).toBe(
			"accepted",
		);

		// 2. 基线补证路径：原文已含 `/plan `，转录双前缀 `/plan /plan <正文>`
		await manager.startTaskSession({
			taskId: "agy-plan-baseline-acceptance",
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "",
		});
		const procBase = spawned[1];
		const incBase = manager.getSummary("agy-plan-baseline-acceptance")?.runtimeSessionIncarnationId ?? "";
		const outcomesBase: Array<{ status: string; reason: string | null }> = [];
		manager.submitTaskChatInputWhenReady("agy-plan-baseline-acceptance", "/plan 已有前缀的基线消息", {
			idempotencyKey: "k-plan-base",
			onDeliveryOutcome: (outcome) => outcomesBase.push(outcome),
		});
		procBase.emitOutput(`\u001b]0;kanban-agy ${incBase} idle -\u0007`);
		await waitForSubmission(context, procBase);
		expect(
			manager.getSummary("agy-plan-baseline-acceptance")?.agentConversationPromptSubmissionAcceptance?.status,
		).toBe("pending");
		procBase.emitOutput(`\u001b]0;kanban-agy ${incBase} working ${SEED_CONVERSATION_ID}\u0007`);
		manager.reconcileAcceptedAgentConversationInputsAlreadyPresentWhenActivityBaselineWasEstablished(
			"agy-plan-baseline-acceptance",
			{
				runtimeSessionIncarnationId: incBase,
				nativeSessionId: SEED_CONVERSATION_ID,
				baselineCoversWholeIncarnation: true,
				acceptedUserInputs: [
					{
						eventId: `antigravity:${SEED_CONVERSATION_ID}:plan-base-0`,
						observedAtMs: Date.now(),
						submittedPromptText: "/plan /plan 已有前缀的基线消息",
					},
				],
			},
		);
		expect(outcomesBase).toEqual([
			{
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: {
					nativeSessionId: SEED_CONVERSATION_ID,
					eventId: `antigravity:${SEED_CONVERSATION_ID}:plan-base-0`,
				},
			},
		]);
		expect(
			manager.getSummary("agy-plan-baseline-acceptance")?.agentConversationPromptSubmissionAcceptance?.status,
		).toBe("accepted");
	}, 30_000);

	it("端到端续跑保持 Plan Mode：实时 mode=plan、Shift+Tab 退出/进入、旧版 agy 启动省略护栏、/new 清理与冷启动水合保留", async () => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		const planConvId = "aaaaaaaa-1111-4111-8111-111111111111";
		const switchedConvId = "bbbbbbbb-2222-4222-8222-222222222222";
		const legacyConvId = "cccccccc-3333-4333-8333-333333333333";

		const baseRequest = {
			taskId: "agy-plan-e2e",
			agentId: "antigravity" as const,
			binary: "agy",
			args: [],
			cwd: home,
			env: { HOME: home },
			prompt: "规划一下方案",
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts" as const,
		};

		// 1. Plan 起步收到 6 段 mode=plan → 重启续跑恢复 --mode=plan 且不重投 prompt，bypass 保留
		const started = await manager.startTaskSession(baseRequest);
		const inc1 = started.runtimeSessionIncarnationId ?? "";
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${inc1} idle ${planConvId} bg=0,0,0 mode=plan\u0007`);
		expect(manager.getSummary("agy-plan-e2e")?.antigravityObservedCycleMode).toMatchObject({
			nativeSessionId: planConvId,
			cycleMode: "plan",
		});

		const resumedInPlan = await manager.refreshTaskTerminal({
			...baseRequest,
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		});
		expect(spawned[1].request.args).toContain("--mode=plan");
		expect(spawned[1].request.args).toContain("--dangerously-skip-permissions");
		expect(spawned[1].request.args.slice(-2)).toEqual(["--conversation", planConvId]);
		expect(spawned[1].request.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);

		// 2. 用户空闲时 Shift+Tab 切出 Plan（mode=default，不发新消息）→ 重启续跑不再进入 Plan Mode
		const inc2 = resumedInPlan.runtimeSessionIncarnationId ?? "";
		spawned[1].emitOutput(`\u001b]0;kanban-agy ${inc2} idle ${planConvId} bg=0,0,0 mode=plan\u0007`);
		spawned[1].emitOutput(`\u001b]0;kanban-agy ${inc2} idle ${planConvId} bg=0,0,0 mode=default\u0007`);
		expect(manager.getSummary("agy-plan-e2e")?.antigravityObservedCycleMode?.cycleMode).toBe("default");

		const resumedOutOfPlan = await manager.refreshTaskTerminal({
			...baseRequest,
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		});
		expect(spawned[2].request.args).not.toContain("--mode=plan");
		expect(JSON.parse(spawned[2].request.args[1])).toMatchObject({ agentMode: "" });

		// 3. 非 Plan 运行中用户 Shift+Tab 切入 Plan（mode=plan）→ 冷启动水合后再次续跑仍恢复 --mode=plan
		const inc3 = resumedOutOfPlan.runtimeSessionIncarnationId ?? "";
		spawned[2].emitOutput(`\u001b]0;kanban-agy ${inc3} idle ${planConvId} bg=0,0,0 mode=plan\u0007`);
		const persistedSnapshot = manager.getSummary("agy-plan-e2e");
		expect(persistedSnapshot?.antigravityObservedCycleMode?.cycleMode).toBe("plan");
		expect(runtimeTaskSessionSummarySchema.safeParse(persistedSnapshot).success).toBe(true);

		const coldManager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(coldManager);
		if (!persistedSnapshot) throw new Error("expected persisted snapshot");
		coldManager.hydrateFromRecord({ "agy-plan-e2e": persistedSnapshot });
		expect(coldManager.getSummary("agy-plan-e2e")?.antigravityObservedCycleMode).toMatchObject({
			nativeSessionId: planConvId,
			cycleMode: "plan",
		});
		await coldManager.startTaskSession({
			...baseRequest,
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"stale_reclaimed_session_auto_resume_on_user_visit",
			),
		});
		expect(spawned[3].request.args).toContain("--mode=plan");

		// 4. /new 返回空输入框时清除 antigravityObservedCycleMode；切换到另一会话 ID 不串用旧观测
		const inc4 = coldManager.getSummary("agy-plan-e2e")?.runtimeSessionIncarnationId ?? "";
		spawned[3].emitOutput(`\u001b]0;kanban-agy ${inc4} idle - bg=0,0,0 mode=default\u0007`);
		expect(coldManager.getSummary("agy-plan-e2e")?.agentNativeConversationSessionIdentity).toBeNull();
		expect(coldManager.getSummary("agy-plan-e2e")?.antigravityObservedCycleMode).toBeNull();
		spawned[3].emitOutput(`\u001b]0;kanban-agy ${inc4} idle ${switchedConvId} bg=0,0,0 mode=accept-edits\u0007`);
		expect(coldManager.getSummary("agy-plan-e2e")?.antigravityObservedCycleMode).toMatchObject({
			nativeSessionId: switchedConvId,
			cycleMode: "accept-edits",
		});

		// 5. 旧版 agy 启动省略 cycle_mode 护栏：以 Plan 启动却只收到 mode=default（即使已有键盘/滚轮输入）时，
		//    绝不把 summary.antigravityObservedCycleMode 污染为 default，续跑退回 transcript_full.jsonl 恢复 Plan
		const legacyTranscriptPath = buildAntigravityNativeTranscriptPath(home, legacyConvId);
		if (!legacyTranscriptPath) throw new Error("expected transcript path");
		mkdirSync(dirname(legacyTranscriptPath), { recursive: true });
		writeFileSync(
			legacyTranscriptPath,
			`${JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\n/plan 旧版 agy 规划中\n</USER_REQUEST>",
				created_at: "2026-12-23T10:00:00.000Z",
			})}\n`,
			"utf8",
		);
		const legacyStarted = await manager.startTaskSession({
			...baseRequest,
			taskId: "agy-legacy-guard",
		});
		const legacyInc = legacyStarted.runtimeSessionIncarnationId ?? "";
		spawned[4].emitOutput(`\u001b]0;kanban-agy ${legacyInc} initializing - bg=0,0,0 mode=default\u0007`);
		spawned[4].emitOutput(`\u001b]0;kanban-agy ${legacyInc} idle ${legacyConvId} bg=0,0,0 mode=default\u0007`);
		// 模拟用户在终端滚轮、按键作答或打字后再收到旧版 agy 标题刷新：护栏仍保持有效
		manager.writeInput("agy-legacy-guard", Buffer.from("x"));
		spawned[4].emitOutput(`\u001b]0;kanban-agy ${legacyInc} working ${legacyConvId} bg=0,0,0 mode=default\u0007`);
		spawned[4].emitOutput(`\u001b]0;kanban-agy ${legacyInc} idle ${legacyConvId} bg=0,0,0 mode=default\u0007`);
		expect(manager.getSummary("agy-legacy-guard")?.antigravityObservedCycleMode ?? null).toBeNull();

		await manager.refreshTaskTerminal({
			...baseRequest,
			taskId: "agy-legacy-guard",
			prompt: "",
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		});
		expect(spawned[5].request.args).toContain("--mode=plan");
		expect(spawned[5].request.args.slice(-2)).toEqual(["--conversation", legacyConvId]);
	}, 30_000);

	it("RVF 回归：崩溃自动重启剥离单次 --mode/--settings.agentMode，同会话显式覆盖重启清旧观测，且摘要/落盘保护 observedAtMs 单调水位", async () => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({ hostedTerminalPtyProcessSpawner: spawner });
		managersToDispose.push(manager);

		// A. 剥离单次模式参数保留非模式参数（含 --settings 内的非 agentMode 键）
		expect(
			removeAntigravityConversationSelectionPromptAndModeFromStartupArguments(
				[
					"--conversation",
					SEED_CONVERSATION_ID,
					"--mode=plan",
					"--effort",
					"xhigh",
					"--settings",
					JSON.stringify({ agentMode: "", customFlag: true }),
				],
				home,
			),
		).toEqual(["--effort", "xhigh", "--settings", JSON.stringify({ customFlag: true })]);
		expect(
			removeAntigravityConversationSelectionPromptAndModeFromStartupArguments(
				["--mode", "auto", "--settings", JSON.stringify({ agentMode: "plan" })],
				home,
			),
		).toEqual([]);

		// B. 曾用 --mode=plan 单次带参重启，之后切出 Plan 进入实施；崩溃自动重启绝不把会话拉回 Plan
		const convId = "dddddddd-1111-4111-8111-dddddddddddd";
		const taskId = "agy-crash-strip-mode";
		const request = {
			taskId,
			agentId: "antigravity" as const,
			binary: "agy",
			args: [],
			cwd: home,
			env: { HOME: home },
			prompt: "",
			startInPlanMode: false,
		};
		const started = await manager.startTaskSession({
			...request,
			additionalAgentStartupArgumentsForThisRestart: ["--mode=plan", "--effort", "xhigh"],
		});
		// 挂一个监听者以允许崩溃自动重启触发
		const detachListener = manager.attach(taskId, { onState: () => {} });
		const inc1 = started.runtimeSessionIncarnationId ?? "";
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${inc1} idle ${convId} bg=0,0,0 mode=plan\u0007`);
		// 用户切出 Plan 开始实施
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${inc1} idle ${convId} bg=0,0,0 mode=default\u0007`);
		expect(manager.getSummary(taskId)?.antigravityObservedCycleMode?.cycleMode).toBe("default");
		// 模拟进程异常退出触发崩溃自动重启
		spawned[0].emitExit(1);
		await vi.waitFor(() => expect(spawned.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
		detachListener?.();
		expect(spawned[1].request.args).not.toContain("--mode=plan");
		expect(spawned[1].request.args).toContain("--effort");
		expect(spawned[1].request.args.slice(-2)).toEqual(["--conversation", convId]);

		// C. 同会话显式传 --mode=auto / --mode=plan 重启立即锚定新模式，
		//    即使磁盘已有反方向 transcript_full.jsonl 且未收到新 <uuid> 帧（或旧版 agy）也不被旧转录反噬
		const convTranscriptPath = buildAntigravityNativeTranscriptPath(home, convId);
		if (!convTranscriptPath) throw new Error("expected transcript path");
		mkdirSync(dirname(convTranscriptPath), { recursive: true });
		writeFileSync(
			convTranscriptPath,
			`${JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\n/plan 磁盘里是 plan 历史回合\n</USER_REQUEST>",
				created_at: new Date(Date.now() - 60_000).toISOString(),
			})}\n`,
			"utf8",
		);
		const inc2 = manager.getSummary(taskId)?.runtimeSessionIncarnationId ?? "";
		spawned[1].emitOutput(`\u001b]0;kanban-agy ${inc2} idle ${convId} bg=0,0,0 mode=plan\u0007`);
		expect(manager.getSummary(taskId)?.antigravityObservedCycleMode?.cycleMode).toBe("plan");
		await manager.refreshTaskTerminal({
			...request,
			additionalAgentStartupArgumentsForThisRestart: ["--mode=auto"],
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		});
		expect(manager.getSummary(taskId)?.antigravityObservedCycleMode).toMatchObject({
			nativeSessionId: convId,
			cycleMode: "auto",
		});
		// 未收到新 <uuid> 帧即再次普通重启 → 虽磁盘转录为 /plan，仍保持退出 Plan（不被旧转录拉回）
		await manager.refreshTaskTerminal({
			...request,
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		});
		expect(spawned[3].request.args).not.toContain("--mode=plan");

		// 反向场景：磁盘转录最新是普通实施消息 start，用户显式 --mode=plan 切回规划；
		// 即使未收到新 <uuid> 帧（或旧版 agy 全程只发 mode=default 被护栏抑制），再次普通重启仍保留 --mode=plan
		writeFileSync(
			convTranscriptPath,
			`${JSON.stringify({
				step_index: 1,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\nstart\n</USER_REQUEST>",
				created_at: new Date(Date.now() - 30_000).toISOString(),
			})}\n`,
			"utf8",
		);
		await manager.refreshTaskTerminal({
			...request,
			additionalAgentStartupArgumentsForThisRestart: ["--mode=plan"],
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		});
		expect(manager.getSummary(taskId)?.antigravityObservedCycleMode).toMatchObject({
			nativeSessionId: convId,
			cycleMode: "plan",
		});
		const incPlanOverride = manager.getSummary(taskId)?.runtimeSessionIncarnationId ?? "";
		// 模拟旧版 agy 在 --mode=plan 启动后只发 mode=default（被护栏抑制不覆盖）
		spawned[4].emitOutput(`\u001b]0;kanban-agy ${incPlanOverride} idle ${convId} bg=0,0,0 mode=default\u0007`);
		expect(manager.getSummary(taskId)?.antigravityObservedCycleMode?.cycleMode).toBe("plan");
		await manager.refreshTaskTerminal({
			...request,
			priorAgentConversationResumption: createPriorAgentConversationResumption(
				"user_requested_agent_session_restart",
			),
		});
		expect(spawned[5].request.args).toContain("--mode=plan");

		// D. mergeSummaryWithFacets 单调水位保护 + workspace-state 落盘防滞后快照回退（含跨代旧快照与旧 bundle 省略字段）
		const currentSummary = manager.getSummary(taskId);
		if (!currentSummary) throw new Error("expected summary");
		const summaryBaseForMonotonicTest = mergeSummaryWithFacets(currentSummary, {
			antigravityObservedCycleMode: null,
		});
		const withNewer = mergeSummaryWithFacets(summaryBaseForMonotonicTest, {
			antigravityObservedCycleMode: { nativeSessionId: convId, cycleMode: "default", observedAtMs: 5_000 },
		});
		const afterOlderPatch = mergeSummaryWithFacets(withNewer, {
			antigravityObservedCycleMode: { nativeSessionId: convId, cycleMode: "plan", observedAtMs: 4_000 },
		});
		expect(afterOlderPatch.antigravityObservedCycleMode).toEqual({
			nativeSessionId: convId,
			cycleMode: "default",
			observedAtMs: 5_000,
		});

		const repoFixture = createIsolatedGitTestWorkspaceFixture();
		gitFixturesToCleanup.push(repoFixture);
		process.env.HOME = repoFixture.isolatedHomeDirectoryPath;
		process.env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = join(
			repoFixture.isolatedHomeDirectoryPath,
			"ledger",
		);
		const repoDir = repoFixture.createNonBareRepository({
			repositoryDirectoryName: "cycle-mode-repo",
		}).repositoryPath;
		const mutationIntent = buildTaskMutationIntentForKanbanRuntimeSystemComponent("test", "cycle_mode_persist");
		const initialWorkspace = await loadWorkspaceState(repoDir);
		const repoSessionBase = { ...withNewer, workspacePath: repoDir };
		// 先写入较新的 cycleMode=default（代次 startedAt=2000, updatedAt=9000）
		await saveWorkspaceState(repoDir, mutationIntent, {
			board: initialWorkspace.board,
			sessions: {
				[taskId]: {
					...repoSessionBase,
					startedAt: 2_000,
					updatedAt: 9_000,
					runtimeSessionIncarnationId: "inc-ws-same",
					antigravityObservedCycleMode: { nativeSessionId: convId, cycleMode: "default", observedAtMs: 9_000 },
				},
			},
			expectedRevision: initialWorkspace.revision,
		});
		// 1) 同代滞后快照（cycleMode=plan, observedAtMs=8_000）覆盖写入 → 必须保留较新的 default
		const afterFirstSave = await loadWorkspaceState(repoDir);
		await saveWorkspaceState(repoDir, mutationIntent, {
			board: afterFirstSave.board,
			sessions: {
				[taskId]: {
					...repoSessionBase,
					startedAt: 2_000,
					updatedAt: 9_500,
					runtimeSessionIncarnationId: "inc-ws-same",
					antigravityObservedCycleMode: { nativeSessionId: convId, cycleMode: "plan", observedAtMs: 8_000 },
				},
			},
			expectedRevision: afterFirstSave.revision,
		});
		const persistedAfterStale = (await loadWorkspaceState(repoDir)).sessions;
		expect(persistedAfterStale[taskId]?.antigravityObservedCycleMode).toEqual({
			nativeSessionId: convId,
			cycleMode: "default",
			observedAtMs: 9_000,
		});
		// 2) 旧代滞后快照（inc-ws-older, startedAt=1000, updatedAt=1500, antigravityObservedCycleMode=null）→ 不得抹掉新代已落盘观测
		const afterStaleSame = await loadWorkspaceState(repoDir);
		await saveWorkspaceState(repoDir, mutationIntent, {
			board: afterStaleSame.board,
			sessions: {
				[taskId]: {
					...repoSessionBase,
					startedAt: 1_000,
					updatedAt: 1_500,
					runtimeSessionIncarnationId: "inc-ws-older",
					antigravityObservedCycleMode: null,
				},
			},
			expectedRevision: afterStaleSame.revision,
		});
		expect((await loadWorkspaceState(repoDir)).sessions[taskId]?.antigravityObservedCycleMode).toEqual({
			nativeSessionId: convId,
			cycleMode: "default",
			observedAtMs: 9_000,
		});
		// 3) 旧前端 bundle 省略该字段（undefined）即使代次不同也不得抹掉盘上观测
		const afterOlderGen = await loadWorkspaceState(repoDir);
		const summaryWithoutCycleModeField = { ...repoSessionBase, startedAt: 2_500, updatedAt: 9_600 };
		delete summaryWithoutCycleModeField.antigravityObservedCycleMode;
		await saveWorkspaceState(repoDir, mutationIntent, {
			board: afterOlderGen.board,
			sessions: {
				[taskId]: {
					...summaryWithoutCycleModeField,
					runtimeSessionIncarnationId: "inc-ws-old-bundle",
				},
			},
			expectedRevision: afterOlderGen.revision,
		});
		expect((await loadWorkspaceState(repoDir)).sessions[taskId]?.antigravityObservedCycleMode).toEqual({
			nativeSessionId: convId,
			cycleMode: "default",
			observedAtMs: 9_000,
		});
		// 4) 严格更新的新代次显式写 null → 允许清空，不得被旧代复活
		const afterOldBundle = await loadWorkspaceState(repoDir);
		await saveWorkspaceState(repoDir, mutationIntent, {
			board: afterOldBundle.board,
			sessions: {
				[taskId]: {
					...repoSessionBase,
					startedAt: 3_000,
					updatedAt: 10_000,
					runtimeSessionIncarnationId: "inc-ws-new-explicit-override",
					antigravityObservedCycleMode: null,
				},
			},
			expectedRevision: afterOldBundle.revision,
		});
		const persistedAfterExplicitClear = (await loadWorkspaceState(repoDir)).sessions;
		expect(persistedAfterExplicitClear[taskId]?.antigravityObservedCycleMode ?? null).toBeNull();
	}, 30_000);
});

describe("延迟启动提示词与 Shift+Tab 切模式、在途 idle 竞态及粘贴前取消留痕", () => {
	it("Antigravity Plan 模式启动后在 500ms 与粘贴沉降窗内按 Shift+Tab（CSI Z / Kitty 9;2u）并遇重绘 idle -，仍正常入队并提交初始提示词", async (context) => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			enableManagedTaskPromptDeliveryRecording: true,
		});
		managersToDispose.push(manager);

		const workspaceId = "ws-agy-shift-tab-startup";
		const taskId = "agy-shift-tab-startup";
		await manager.startTaskSession({
			workspaceId,
			taskId,
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "检查本机部署状态并开始执行",
			startInPlanMode: true,
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary(taskId)?.runtimeSessionIncarnationId ?? "";

		// agy 上报空输入框就绪：composerReady 置 true，会话保持 running，进入 500ms 延迟粘贴窗口
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);
		expect(manager.getSummary(taskId)?.turnOwner).toBe("agent");

		// 用户立刻点入并按 Shift+Tab 切出 Plan Mode（含 CSI Z 与夹带焦点报告的 Kitty CSI 9;2u）
		manager.writeInput(taskId, Buffer.from("\u001b[Z"));
		manager.writeInput(taskId, Buffer.from("\u001b[I\u001b[9;2u"));
		expect(proc.writes).toEqual(["\u001b[Z", "\u001b[I\u001b[9;2u"]);
		expect(manager.getSummary(taskId)?.turnOwner).toBe("agent");

		// 等待 bracketed paste 写出（不带 CR），紧接着在 750ms 沉降窗内再按 Shift+Tab 并触发 agy 重发 idle -
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待 Antigravity 写出延迟初始提示词粘贴框架",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => proc.firstPaste,
		);
		manager.writeInput(taskId, Buffer.from("\u001b[Z"));
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);
		// 在途粘贴期间的 idle - 不得提前翻成 awaiting_review
		expect(manager.getSummary(taskId)?.turnOwner).toBe("agent");
		expect(manager.getSummary(taskId)?.reviewReason).toBeNull();

		// 等待 750ms 沉降结束并写出提交用 \r
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待 Antigravity 写出初始提示词提交回车",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => proc.writes.includes("\r"),
		);
		expect(proc.writes.join("")).toContain("检查本机部署状态并开始执行");

		// Queue 中已登记初始提示词（未被误取消）
		const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
		const entries = getTaskEntries(snapshot, taskId);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.managedDelivery?.messageType).toBe("session_startup");
		expect(entries[0]?.managedDelivery?.sourceLabel).toBe("初始提示");
		expect(entries[0]?.deliveryState).toBe("handed_to_transport");

		// 模拟 agy 建立原生会话并确认首发，确保回执落盘干净收尾
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${NEW_CONVERSATION_ID}\u0007`);
		manager.confirmAcceptedAgentConversationInput(taskId, {
			observedAtMs: Date.now(),
			eventId: `antigravity:${NEW_CONVERSATION_ID}:startup-0`,
			nativeSessionId: NEW_CONVERSATION_ID,
			runtimeSessionIncarnationId: incarnation,
			submittedPromptText: entries[0]?.text ?? "",
		});
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待初始提示词 Queue 条目确认送达",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			async () => {
				const settledSnapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
				return getTaskEntries(settledSnapshot, taskId)[0]?.deliveryState === "settled_delivered";
			},
		);
	});

	it("粘贴前遇真实人工输入（普通文本、Ctrl+C 或 Shift+Tab 混入文本）：取消粘贴、Antigravity 立即对账回 awaiting_review 并在 Queue 留痕", async (context) => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			enableManagedTaskPromptDeliveryRecording: true,
		});
		managersToDispose.push(manager);

		const workspaceId = "ws-agy-human-cancel";
		for (const scenario of [
			{ taskId: "agy-cancel-text", bytes: "先别发" },
			{ taskId: "agy-cancel-ctrl-c", bytes: "\u0003" },
			{ taskId: "agy-cancel-mixed", bytes: "\u001b[Za" },
		]) {
			await manager.startTaskSession({
				workspaceId,
				taskId: scenario.taskId,
				agentId: "antigravity",
				binary: "agy",
				args: [],
				cwd: home,
				prompt: `待取消首发 ${scenario.taskId}`,
				startInPlanMode: true,
			});
			const proc = spawned[spawned.length - 1];
			const incarnation = manager.getSummary(scenario.taskId)?.runtimeSessionIncarnationId ?? "";
			proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);
			expect(manager.getSummary(scenario.taskId)?.turnOwner).toBe("agent");

			manager.writeInput(scenario.taskId, Buffer.from(scenario.bytes));

			// 立即对账回 awaiting_review，不再卡死在虚假 running
			const summaryAfterCancel = manager.getSummary(scenario.taskId);
			expect(summaryAfterCancel?.turnOwner).toBe("user");
			expect(summaryAfterCancel?.userTurnKind).toBe("review");
			expect(summaryAfterCancel?.reviewReason).toBe("hook");

			// Queue 补记一条 cancelled 的初始提示词记录
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				context,
				{
					waitedForDescription: `等待 ${scenario.taskId} 在 Queue 记录取消条目`,
					softDeadlineMsExpectedOnUncontendedHost: 2_500,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
				},
				async () => {
					const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
					return getTaskEntries(snapshot, scenario.taskId).some((entry) => entry.deliveryState === "cancelled");
				},
			);
			const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
			const entries = getTaskEntries(snapshot, scenario.taskId);
			expect(entries).toHaveLength(1);
			expect(entries[0]?.managedDelivery?.messageType).toBe("session_startup");
			expect(entries[0]?.managedDelivery?.terminalDeliveryReceipt).toEqual({
				status: "delivery_failed",
				reason: "cancelled_before_delivery",
			});
			expect(entries[0]?.lastDeliveryFailureNote).toContain("人工终端输入");
			expect(proc.writes.some((chunk) => chunk.includes("\u001b[200~"))).toBe(false);
		}
	});

	it("空输入框就绪后执行围栏阻止首发，未写入的会话退出假运行", async (context) => {
		const { spawned, spawner } = createFakePtyEnvironment();
		let fenced = false;
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			readTaskExecutionFence: () =>
				fenced ? { reasonCode: "task_releasing_to_peer_instance", message: "任务正在迁移" } : null,
		});
		managersToDispose.push(manager);
		const taskId = "agy-fenced-startup";
		await manager.startTaskSession({
			workspaceId: "ws-agy-fenced-startup",
			taskId,
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: createIsolatedHome(),
			prompt: "围栏生效后不应写入",
			startInPlanMode: true,
		});
		const incarnation = manager.getSummary(taskId)?.runtimeSessionIncarnationId;
		spawned[0].emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);
		expect(manager.getSummary(taskId)?.turnOwner).toBe("agent");
		fenced = true;
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待首发被拦截后恢复空闲回合",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => manager.getSummary(taskId)?.userTurnKind === "review",
		);
		expect(spawned[0].writes).toEqual([]);
	});

	it("Antigravity 粘贴后等待回车期间被人工输入接管时，立即从 running 对账回 awaiting_review（不再假运行）", async (context) => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			enableManagedTaskPromptDeliveryRecording: true,
		});
		managersToDispose.push(manager);

		const workspaceId = "ws-agy-post-paste-human-takeover";
		const taskId = "agy-post-paste-takeover";
		await manager.startTaskSession({
			workspaceId,
			taskId,
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "粘贴后被人工接管的首发正文",
			startInPlanMode: true,
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary(taskId)?.runtimeSessionIncarnationId ?? "";
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);

		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待写出粘贴框架",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => proc.firstPaste,
		);
		// 沉降期间重发 idle - 先被抑制保持 running
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle -\u0007`);
		expect(manager.getSummary(taskId)?.turnOwner).toBe("agent");

		// 随后用户输入普通字符接管：必须取消自动回车并立刻对账回 awaiting_review
		manager.writeInput(taskId, Buffer.from("x"));
		expect(manager.getSummary(taskId)?.turnOwner).toBe("user");
		expect(manager.getSummary(taskId)?.userTurnKind).toBe("review");
		expect(manager.getSummary(taskId)?.reviewReason).toBe("hook");
		expect(proc.writes.includes("\r")).toBe(false);

		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待被接管的在途首发落盘失败状态",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			async () => {
				const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
				return getTaskEntries(snapshot, taskId)[0]?.deliveryState === "settled_failed";
			},
		);
	});

	it("带历史种子启动在粘贴沉降期间收到重复 idle <seedId> 不提前翻 review；进入 working 后再 idle 正常交还", async (context) => {
		const home = createIsolatedHome();
		const { spawned, spawner } = createFakePtyEnvironment();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: spawner,
			enableManagedTaskPromptDeliveryRecording: true,
		});
		managersToDispose.push(manager);

		const convDbDir = join(home, ".gemini", "antigravity-cli", "conversations");
		mkdirSync(convDbDir, { recursive: true });
		writeFileSync(join(convDbDir, `${SEED_CONVERSATION_ID}.db`), "placeholder", "utf8");

		const workspaceId = "ws-agy-seeded-in-flight";
		const taskId = "agy-seeded-in-flight";
		await manager.startTaskSession({
			workspaceId,
			taskId,
			agentId: "antigravity",
			binary: "agy",
			args: [],
			cwd: home,
			prompt: "历史种子粘贴在途保护正文",
			taskAgentSessionInitialization: {
				sourceAgentId: "antigravity",
				sourceSessionId: SEED_CONVERSATION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		const proc = spawned[0];
		const incarnation = manager.getSummary(taskId)?.runtimeSessionIncarnationId ?? "";
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${SEED_CONVERSATION_ID}\u0007`);

		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待历史种子写出粘贴框架",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => proc.firstPaste,
		);
		// 750ms 沉降窗内再次收到 idle <seedId>：不得提前翻成 awaiting_review
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${SEED_CONVERSATION_ID}\u0007`);
		expect(manager.getSummary(taskId)?.turnOwner).toBe("agent");

		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待历史种子写出提交回车",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => proc.writes.includes("\r"),
		);
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} working ${SEED_CONVERSATION_ID}\u0007`);
		proc.emitOutput(`\u001b]0;kanban-agy ${incarnation} idle ${SEED_CONVERSATION_ID}\u0007`);
		expect(manager.getSummary(taskId)?.turnOwner).toBe("user");
		expect(manager.getSummary(taskId)?.userTurnKind).toBe("review");

		// 核对已入队后停止该测试会话
		const deliveredEntries = getTaskEntries(await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId), taskId);
		expect(deliveredEntries).toHaveLength(1);
		expect(deliveredEntries[0]?.managedDelivery?.messageType).toBe("session_startup");
		manager.stopTaskSession(taskId);
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "等待历史种子测试会话停止后 Queue 落定",
				softDeadlineMsExpectedOnUncontendedHost: 2_500,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			async () =>
				getTaskEntries(await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId), taskId)[0]
					?.deliveryState === "settled_failed",
		);
	});
});
