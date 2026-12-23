import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_AGENT_CATALOG } from "../../../src/core/agent-catalog";
import type { RuntimeAgentId, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { resolveCreationStartupSettings } from "../../../src/core/creation-startup-settings";
import { selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance } from "../../../src/core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery";
import { areSubmittedPromptTextsEqualForReceiptConfirmation } from "../../../src/core/submitted-prompt-text-receipt-equality";
import { renderTaskInitialPromptAuthoringAndStartupSettingsGuidance } from "../../../src/core/task-initial-prompt-authoring-and-startup-settings-guidance";
import type * as TaskSessionStartDiagnosticsModule from "../../../src/diagnostics/task-session-start-diagnostics-logger";
import { readSystemPromptSettings, saveSystemPromptSetting } from "../../../src/prompts/agent-system-prompt-settings";
import {
	KANBAN_CLAUDE_CODE_TERMINAL_RENDERING_MODE_ENV_VAR,
	prepareAgentLaunch,
} from "../../../src/terminal/agent-session-adapters";
import { readAntigravityStartupPromptEvidence } from "../../../src/terminal/antigravity-startup-prompt-evidence";
import { resolveKimiLaunchDefaultModelId } from "../../../src/terminal/kimi-latest-managed-stable-model-selection";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type {
	HostedTerminalPtyProcessSpawnRequest,
	TerminalPtyProcessHandle,
} from "../../../src/terminal/terminal-pty-process-handle";

// cursorAdapter 会从模型目录动态解析启动默认值。这里换成一个**故意不存在于任何真实目录**的哨兵值，
// 既让测试不去 spawn `cursor-agent`，又能证明 argv 里的 `--model` 确实来自探测结果而非某个写死的常量：
// 上游发布新代次时无需改代码就会跟上。
const CURSOR_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL = "cursor-grok-9.9-high";
// 适配器夹具隔离启动诊断，避免后台 mkdir 与 HOME 回收并发；诊断模块另有独立测试。
vi.mock("../../../src/diagnostics/task-session-start-diagnostics-logger", async (importOriginal) => ({
	...(await importOriginal<typeof TaskSessionStartDiagnosticsModule>()),
	recordTaskSessionStartDiagnostic: vi.fn(async () => {}),
	measureTaskSessionStartupPhase: vi.fn(async <T>(_context: unknown, run: () => Promise<T>) => await run()),
}));
vi.mock("../../../src/terminal/terminal-agent-model-selection", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../src/terminal/terminal-agent-model-selection")>()),
	resolveCursorLaunchDefaultModelId: vi.fn(async () => CURSOR_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL),
}));

const KIMI_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL = "kimi-code/k9.9-pro";
vi.mock("../../../src/terminal/kimi-latest-managed-stable-model-selection", () => ({
	resolveKimiLaunchDefaultModelId: vi.fn(async () => "kimi-code/k9.9-pro"),
}));

const originalHome = process.env.HOME;
const originalAppData = process.env.APPDATA;
const originalLocalAppData = process.env.LOCALAPPDATA;
let tempHome: string | null = null;
const originalArgv = [...process.argv];
const originalExecArgv = [...process.execArgv];
const originalExecPath = process.execPath;

function setupTempHome(): string {
	tempHome = mkdtempSync(join(tmpdir(), "kanban-agent-adapters-"));
	process.env.HOME = tempHome;
	return tempHome;
}

it.each([
	{ permission: "ask_for_every_tool_use", plan: false, mode: "default", toolPermission: "strict", bypass: false },
	{ permission: "ask_for_every_tool_use", plan: true, mode: "plan", toolPermission: "strict", bypass: false },
	{
		permission: "auto_approve_file_edits_only",
		plan: false,
		mode: "default",
		toolPermission: "strict",
		bypass: false,
	},
	{
		permission: "auto_approve_file_edits_only",
		plan: true,
		mode: "plan",
		toolPermission: "strict",
		bypass: false,
	},
	{
		permission: "bypass_all_permission_prompts",
		plan: true,
		mode: "plan",
		toolPermission: "request-review",
		bypass: true,
	},
] as const)(
	"maps Antigravity $permission with Plan=$plan to native startup settings",
	async ({ permission, plan, mode, toolPermission, bypass }) => {
		const launch = await prepareAgentLaunch({
			taskId: "agy-task",
			agentId: "antigravity",
			args: [],
			cwd: setupTempHome(),
			prompt: "Read the repository.",
			startInPlanMode: plan,
			taskAgentPermissionMode: permission,
		});
		expect(launch.args.includes("--mode=plan")).toBe(mode === "plan");
		expect(JSON.parse(launch.args[launch.args.indexOf("--settings") + 1])).toEqual({
			agentMode: mode === "plan" ? "plan" : "",
			toolPermission,
		});
		expect(launch.args.includes("--dangerously-skip-permissions")).toBe(bypass);
		if (mode === "plan") {
			// Plan Mode 下禁止走 --prompt-interactive=（agy 不展开 /plan <PLAN>），必须走 deferred TUI bracketed paste。
			expect(launch.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);
			expect(launch.deferredStartupPromptText).toBe(launch.startupPromptTextAsHandedToAgent);
		} else {
			expect(launch.args.filter((arg) => arg.startsWith("--prompt-interactive="))).toEqual([
				`--prompt-interactive=${launch.startupPromptTextAsHandedToAgent}`,
			]);
			expect(launch.deferredStartupPromptText).toBeUndefined();
		}
		expect(launch.startupPromptTextAsHandedToAgent).toContain("Read the repository.");
	},
);

it("injects KANBAN_HOOK_WORKSPACE_ID and KANBAN_HOOK_TASK_ID for Antigravity launches with workspaceId", async () => {
	const withWorkspace = await prepareAgentLaunch({
		taskId: "agy-hook-env",
		workspaceId: "cline-kanban",
		agentId: "antigravity",
		args: [],
		cwd: setupTempHome(),
		prompt: "Check hook env.",
		startInPlanMode: false,
	});
	expect(withWorkspace.env).toMatchObject({
		KANBAN_HOOK_TASK_ID: "agy-hook-env",
		KANBAN_HOOK_WORKSPACE_ID: "cline-kanban",
	});

	const withoutWorkspace = await prepareAgentLaunch({
		taskId: "agy-no-workspace",
		agentId: "antigravity",
		args: [],
		cwd: setupTempHome(),
		prompt: "Check no hook env.",
		startInPlanMode: false,
	});
	expect(withoutWorkspace.env?.KANBAN_HOOK_TASK_ID).toBeUndefined();
	expect(withoutWorkspace.env?.KANBAN_HOOK_WORKSPACE_ID).toBeUndefined();
});

it("delivers Antigravity startup prompt via deferred PTY paste when explicit --mode=plan or settings.agentMode=plan is passed", async () => {
	const viaExplicitMode = await prepareAgentLaunch({
		taskId: "agy-explicit-plan",
		agentId: "antigravity",
		args: ["--mode=plan"],
		cwd: setupTempHome(),
		prompt: "Plan the migration.",
		startInPlanMode: false,
	});
	expect(viaExplicitMode.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);
	expect(viaExplicitMode.deferredStartupPromptText).toContain("Plan the migration.");

	const viaExplicitSettings = await prepareAgentLaunch({
		taskId: "agy-settings-plan",
		agentId: "antigravity",
		args: ["--settings", JSON.stringify({ agentMode: "plan" })],
		cwd: setupTempHome(),
		prompt: "Plan via settings.",
		startInPlanMode: false,
	});
	expect(viaExplicitSettings.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);
	expect(viaExplicitSettings.deferredStartupPromptText).toContain("Plan via settings.");

	const overriddenOutOfPlan = await prepareAgentLaunch({
		taskId: "agy-override-ask",
		agentId: "antigravity",
		args: ["--mode=ask"],
		cwd: setupTempHome(),
		prompt: "Quick question.",
		startInPlanMode: true,
	});
	expect(overriddenOutOfPlan.args.filter((arg) => arg.startsWith("--prompt-interactive="))).toEqual([
		`--prompt-interactive=${overriddenOutOfPlan.startupPromptTextAsHandedToAgent}`,
	]);
	expect(overriddenOutOfPlan.deferredStartupPromptText).toBeUndefined();

	// startInPlanMode: true 且未显式传 --mode 时，managedPrefixArgs 会注入 --mode=plan（优先级高于 --settings.agentMode），
	// 因此即使 --settings 指定了其他 agentMode，仍必须走 deferred PTY 粘贴而非 --prompt-interactive=。
	const settingsAskWithInjectedPlanFlag = await prepareAgentLaunch({
		taskId: "agy-injected-plan-over-settings",
		agentId: "antigravity",
		args: ["--settings", JSON.stringify({ agentMode: "ask" })],
		cwd: setupTempHome(),
		prompt: "Plan despite settings.",
		startInPlanMode: true,
	});
	expect(settingsAskWithInjectedPlanFlag.args).toContain("--mode=plan");
	expect(settingsAskWithInjectedPlanFlag.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);
	expect(settingsAskWithInjectedPlanFlag.deferredStartupPromptText).toContain("Plan despite settings.");
});

it("hoists Antigravity leading /skill commands before workspace guidance and delivers via deferred PTY paste", async () => {
	const cwd = setupTempHome();
	const promptWithLeadingSkill = "/base-branch-sync\ncommit and /base-branch-sync";
	for (const startInPlanMode of [false, true]) {
		const launch = await prepareAgentLaunch({
			taskId: `agy-leading-skill-${startInPlanMode ? "plan" : "default"}`,
			agentId: "antigravity",
			args: [],
			cwd,
			prompt: promptWithLeadingSkill,
			startInPlanMode,
		});
		expect(launch.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);
		expect(launch.deferredStartupPromptText).toBe(launch.startupPromptTextAsHandedToAgent);
		expect(launch.startupPromptTextAsHandedToAgent?.startsWith("/base-branch-sync\n# Kanban Task Workspace")).toBe(
			true,
		);
		expect(launch.startupPromptTextAsHandedToAgent?.endsWith(`\n\n# Task\n${promptWithLeadingSkill}`)).toBe(true);
		// 系统提示快照必须仍标为 awaiting_user_prompt，不能退化为 unrecorded 导致关系注入回执过早落账。
		expect(launch.sessionSystemPromptSnapshot?.append).toEqual(
			expect.objectContaining({
				status: "awaiting_user_prompt",
				source: "启动用户消息",
			}),
		);
	}

	// 附带参考图片时，`prepareTaskPromptWithImages` 会在正文前拼入 `Attached reference images:`；
	// 仍须从原始用户正文提取句首 `/skill` 提升至最前端，并走 deferred PTY 粘贴与 awaiting_user_prompt 快照。
	const launchWithImages = await prepareAgentLaunch({
		taskId: "agy-leading-skill-with-image",
		agentId: "antigravity",
		args: [],
		cwd,
		prompt: promptWithLeadingSkill,
		images: [
			{
				id: "img-1",
				name: "screenshot.png",
				mimeType: "image/png",
				data: Buffer.from("fake-png-bytes").toString("base64"),
			},
		],
		startInPlanMode: false,
	});
	expect(launchWithImages.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);
	expect(launchWithImages.deferredStartupPromptText).toBe(launchWithImages.startupPromptTextAsHandedToAgent);
	expect(
		launchWithImages.startupPromptTextAsHandedToAgent?.startsWith("/base-branch-sync\n# Kanban Task Workspace"),
	).toBe(true);
	expect(launchWithImages.startupPromptTextAsHandedToAgent).toContain("Attached reference images:");
	expect(launchWithImages.startupPromptTextAsHandedToAgent?.endsWith(`\n\nTask:\n${promptWithLeadingSkill}`)).toBe(
		true,
	);
	expect(launchWithImages.sessionSystemPromptSnapshot?.append).toEqual(
		expect.objectContaining({
			status: "awaiting_user_prompt",
			source: "启动用户消息",
		}),
	);

	// 普通路径或未知单段路径词开头的提示词（非已知 slash command）不提升，默认模式仍走 --prompt-interactive=。
	for (const nonSlashPrompt of ["/Users/realmx/project fix issue", "/tmp is full, please clean up"]) {
		const nonSlashLaunch = await prepareAgentLaunch({
			taskId: "agy-non-slash-prefixed",
			agentId: "antigravity",
			args: [],
			cwd,
			prompt: nonSlashPrompt,
			startInPlanMode: false,
		});
		expect(nonSlashLaunch.deferredStartupPromptText).toBeUndefined();
		expect(nonSlashLaunch.startupPromptTextAsHandedToAgent?.startsWith("# Kanban Task Workspace")).toBe(true);
		expect(nonSlashLaunch.startupPromptTextAsHandedToAgent?.endsWith(`\n\n# Task\n${nonSlashPrompt}`)).toBe(true);
		expect(nonSlashLaunch.args).toContain(`--prompt-interactive=${nonSlashLaunch.startupPromptTextAsHandedToAgent}`);
	}
});

it("Codex 的 /plan 命令可被消费，保留内部空白和迟到回执的唯一匹配约束", () => {
	const options = { agentId: "codex" };
	expect(areSubmittedPromptTextsEqualForReceiptConfirmation("原题  正文", "/plan 原题  正文", options)).toBe(true);
	expect(areSubmittedPromptTextsEqualForReceiptConfirmation("原题 正文", "/plan 原题  正文", options)).toBe(false);
	expect(areSubmittedPromptTextsEqualForReceiptConfirmation("/plan 原题", "原题", options)).toBe(false);
	expect(areSubmittedPromptTextsEqualForReceiptConfirmation("原题", "/plan 原题", { agentId: "omp" })).toBe(false);
	const entry = {
		queueEntryId: "plan",
		text: "/plan 原题",
		source: "user_chat",
		deliveryState: "settled_failed",
		enqueuedAt: 1000,
		managedDelivery: {
			imageAttachmentCount: 0,
			targetRuntimeSessionIncarnationId: "inc",
			targetNativeSessionId: "native",
			terminalDeliveryReceipt: {
				status: "delivery_failed",
				reason: "submit_confirmation_budget_exhausted",
				settledAt: 1200,
			},
		},
	};
	const accepted = {
		agentId: "codex",
		runtimeSessionIncarnationId: "inc",
		nativeSessionId: "native",
		acceptedAtMs: 1500,
		submittedPromptText: "原题",
	};
	expect(
		selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance([entry as never], accepted, 60000)
			?.queueEntryId,
	).toBe("plan");
	expect(
		selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
			[entry as never, { ...entry, queueEntryId: "plain", text: "原题" } as never],
			accepted,
			60000,
		),
	).toBeNull();
});

it("accepts Antigravity /plan prefix in transcript-based receipt confirmation and late native acceptance only for antigravity", () => {
	expect(
		areSubmittedPromptTextsEqualForReceiptConfirmation("/plan Read the repository.", "Read the repository.", {
			agentId: "antigravity",
		}),
	).toBe(true);
	expect(
		areSubmittedPromptTextsEqualForReceiptConfirmation("/plan Read the repository.", "/plan Read the repository.", {
			agentId: "antigravity",
		}),
	).toBe(true);
	expect(
		areSubmittedPromptTextsEqualForReceiptConfirmation(
			"/plan /plan Read the repository.",
			"/plan Read the repository.",
			{
				agentId: "antigravity",
			},
		),
	).toBe(true);
	expect(
		areSubmittedPromptTextsEqualForReceiptConfirmation(
			"/plan /plan Read the repository.",
			"/plan Read the repository.",
			{
				agentId: "claude",
			},
		),
	).toBe(false);
	expect(
		areSubmittedPromptTextsEqualForReceiptConfirmation("/plan Read the repository.", "Read the repository.", {
			agentId: "claude",
		}),
	).toBe(false);
	expect(
		areSubmittedPromptTextsEqualForReceiptConfirmation("/plan Read the repository.", "Read the repository."),
	).toBe(false);
	expect(
		areSubmittedPromptTextsEqualForReceiptConfirmation("/plan Other prompt.", "Read the repository.", {
			agentId: "antigravity",
		}),
	).toBe(false);

	const selected = selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
		[
			{
				queueEntryId: "q-1",
				text: "KANBAN_MAIN_SESSION_HANDOVER_REPORT:h1:report:0\n读取交接材料",
				source: "user_chat",
				deliveryState: "settled_failed",
				enqueuedAt: 1000,
				lastAttemptedAt: 1000,
				managedDelivery: {
					imageAttachmentCount: 0,
					targetRuntimeSessionIncarnationId: "inc-1",
					targetNativeSessionId: "native-1",
					terminalDeliveryReceipt: {
						status: "delivery_failed",
						reason: "runtime_restarted_before_confirmation",
						settledAt: 1200,
					},
				},
			} as never,
		],
		{
			runtimeSessionIncarnationId: "inc-1",
			nativeSessionId: "native-1",
			acceptedAtMs: 1500,
			submittedPromptText: "/plan KANBAN_MAIN_SESSION_HANDOVER_REPORT:h1:report:0\n读取交接材料",
			agentId: "antigravity",
		},
		60_000,
	);
	expect(selected?.queueEntryId).toBe("q-1");
});

it("keeps oversized Antigravity startup text out of argv for deferred PTY submission", async () => {
	const prompt = "多行任务正文\n".repeat(10_000);
	const launch = await prepareAgentLaunch({
		taskId: "agy-task",
		agentId: "antigravity",
		args: [],
		cwd: setupTempHome(),
		prompt,
	});
	expect(launch.args.every((argument) => Buffer.byteLength(argument, "utf8") < 12 * 1024)).toBe(true);
	expect(launch.args.some((argument) => argument.startsWith("--prompt-interactive="))).toBe(false);
	expect(launch.deferredStartupPromptText).toContain(prompt.trim());
});

it("recognizes only an exact first native Antigravity input from the current process's conversation", () => {
	const homeDirectory = setupTempHome();
	const conversationId = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
	const conversations = join(homeDirectory, ".gemini", "antigravity-cli", "conversations");
	mkdirSync(conversations, { recursive: true });
	const path = join(conversations, `${conversationId}.db`);
	const database = new Database(path);
	try {
		database.exec("CREATE TABLE steps(idx, step_type, status, step_format, step_payload)");
		const prompt = Buffer.from("/plan Read the repository.");
		const inputField = Buffer.concat([Buffer.from([0x12, prompt.length]), prompt]);
		const payload = Buffer.concat([Buffer.from([0x9a, 0x01, inputField.length]), inputField]);
		database.prepare("INSERT INTO steps VALUES (0, 14, 3, 0, ?)").run(payload);
		const evidence = { homeDirectory, conversationId, processSpawnedAtMs: 0, expectedPrompt: "Read the repository." };
		expect(readAntigravityStartupPromptEvidence(evidence)).toBe(true);
		expect(readAntigravityStartupPromptEvidence({ ...evidence, expectedPrompt: "Read" })).toBe(false);
		expect(readAntigravityStartupPromptEvidence({ ...evidence, processSpawnedAtMs: Date.now() + 60_000 })).toBe(
			false,
		);
		// Expanded `/plan` slash-command item (~10 KiB payload) on a short prompt must still be accepted.
		const encodeVarint = (value: number): Buffer => {
			const bytes: number[] = [];
			let remaining = value;
			while (remaining >= 0x80) {
				bytes.push((remaining & 0x7f) | 0x80);
				remaining >>>= 7;
			}
			bytes.push(remaining);
			return Buffer.from(bytes);
		};
		const expandedPlanItem = Buffer.from(`<PLAN>${"x".repeat(10 * 1024)}</PLAN>`);
		const userInputWithExpandedPlan = Buffer.concat([
			Buffer.from([0x12]),
			encodeVarint(prompt.length),
			prompt,
			Buffer.from([0x1a]),
			encodeVarint(expandedPlanItem.length),
			expandedPlanItem,
		]);
		const expandedPayload = Buffer.concat([
			Buffer.from([0x9a, 0x01]),
			encodeVarint(userInputWithExpandedPlan.length),
			userInputWithExpandedPlan,
		]);
		database.prepare("UPDATE steps SET step_payload = ?").run(expandedPayload);
		expect(readAntigravityStartupPromptEvidence(evidence)).toBe(true);
		database.prepare("UPDATE steps SET step_type = 15").run();
		expect(readAntigravityStartupPromptEvidence(evidence)).toBe(false);
	} finally {
		database.close();
	}
});

it("takes Antigravity status and identity from the current PTY and restarts each task by its own ID", async () => {
	const cwd = setupTempHome();
	const spawns: HostedTerminalPtyProcessSpawnRequest[] = [];
	const manager = new TerminalSessionManager({
		hostedTerminalPtyProcessSpawner: {
			spawnHostedTerminalPtyProcess: async (request) => {
				spawns.push(request);
				let exited = false;
				return {
					pid: 100 + spawns.length,
					write: vi.fn(),
					resize: vi.fn(),
					pause: vi.fn(),
					resume: vi.fn(),
					stop: () => {
						exited = true;
						request.onExit({ exitCode: 0 });
					},
					hasExited: () => exited,
					wasInterrupted: () => false,
				};
			},
		},
	});
	const request = {
		taskId: "agy-first",
		agentId: "antigravity",
		binary: "agy",
		cwd,
		args: [],
		prompt: "First",
		startInPlanMode: true,
		taskAgentPermissionMode: "ask_for_every_tool_use",
	} as const;
	const second = { ...request, taskId: "agy-second", prompt: "Second" };
	const initialId = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
	const secondId = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
	const forkId = "cccccccc-3333-4333-8333-cccccccccccc";
	const frame = (incarnation: string | null | undefined, state: string, id = "-") =>
		Buffer.from(`\u001b]0;kanban-agy ${incarnation} ${state} ${id}\u0007`);
	const resume = {
		...request,
		args: [],
		priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
	};
	try {
		const first = await manager.startTaskSession({ ...request, args: [] });
		const other = await manager.startTaskSession({ ...second, args: [] });
		const originalPty = spawns[0];
		expect(originalPty).toMatchObject({ binary: "agy", cwd });
		await expect(manager.refreshTaskTerminal(resume)).rejects.toThrow("原生会话 ID");
		expect(manager.getSummary(request.taskId)?.pid).toBe(first.pid);
		expect(spawns).toHaveLength(2);

		const incarnation = first.runtimeSessionIncarnationId;
		originalPty.onData(frame(incarnation, "authenticating"));
		expect(manager.getSummary(request.taskId)?.userTurnKind).toBe("needs_input");
		const workingFrame = frame(incarnation, "working", initialId);
		originalPty.onData(workingFrame.subarray(0, 18));
		expect(manager.getSummary(request.taskId)?.agentNativeConversationSessionIdentity).toBeNull();
		originalPty.onData(workingFrame.subarray(18));
		expect(manager.getSummary(request.taskId)?.turnOwner).toBe("agent");
		expect(manager.getSummary(request.taskId)?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(
			initialId,
		);
		originalPty.onData(frame(incarnation, "permission", initialId));
		expect(manager.getSummary(request.taskId)?.userTurnKind).toBe("permission");
		originalPty.onData(frame(incarnation, "idle", initialId));
		expect(manager.getSummary(request.taskId)?.userTurnKind).toBe("review");
		originalPty.onData(frame(incarnation, "idle", forkId));
		originalPty.onData(frame(incarnation, "idle", "malformed"));
		spawns[1].onData(frame(other.runtimeSessionIncarnationId, "idle", secondId));

		const reopened = await manager.refreshTaskTerminal(resume);
		expect(spawns[2].args.slice(-2)).toEqual(["--conversation", forkId]);
		expect(JSON.parse(spawns[2].args[1])).toMatchObject({ agentMode: "", toolPermission: "strict" });
		expect(spawns[2].args.some((arg) => arg === "--mode=plan" || arg.startsWith("--prompt-interactive="))).toBe(
			false,
		);
		expect(manager.getSummary(second.taskId)?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(secondId);
		originalPty.onData(frame(incarnation, "idle", initialId));
		spawns[2].onData(frame(incarnation, "idle", initialId));
		expect(manager.getSummary(request.taskId)?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(forkId);
		spawns[2].onData(frame(reopened.runtimeSessionIncarnationId, "authenticating"));
		expect(manager.getSummary(request.taskId)?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(forkId);
		spawns[2].onData(frame(reopened.runtimeSessionIncarnationId, "idle"));
		expect(manager.getSummary(request.taskId)?.agentNativeConversationSessionIdentity).toBeNull();
		await expect(manager.refreshTaskTerminal(resume)).rejects.toThrow("原生会话 ID");
		expect(manager.getSummary(request.taskId)?.pid).toBe(reopened.pid);
		expect(spawns).toHaveLength(3);
	} finally {
		await manager.forceStopTaskSession(request.taskId);
		await manager.forceStopTaskSession(second.taskId);
		manager.dispose();
	}
});

function getCodexConfigOverrideValues(args: string[], key: string): string[] {
	const values: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "-c" || arg === "--config") {
			const next = args[index + 1];
			if (typeof next === "string" && next.startsWith(`${key}=`)) {
				values.push(next.slice(key.length + 1));
			}
			index += 1;
			continue;
		}
		if (arg.startsWith(`-c${key}=`)) {
			values.push(arg.slice(key.length + 3));
			continue;
		}
		if (arg.startsWith(`--config=${key}=`)) {
			values.push(arg.slice(key.length + 10));
		}
	}
	return values;
}

afterEach(() => {
	vi.unstubAllEnvs();
	if (originalHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = originalHome;
	}
	if (tempHome) {
		rmSync(tempHome, { recursive: true, force: true });
		tempHome = null;
	}
	if (originalAppData === undefined) {
		delete process.env.APPDATA;
	} else {
		process.env.APPDATA = originalAppData;
	}
	if (originalLocalAppData === undefined) {
		delete process.env.LOCALAPPDATA;
	} else {
		process.env.LOCALAPPDATA = originalLocalAppData;
	}
	process.argv = [...originalArgv];
	process.execArgv = [...originalExecArgv];
	Object.defineProperty(process, "execPath", {
		configurable: true,
		value: originalExecPath,
	});
});

describe("cursorAdapter", () => {
	it("launches with the dynamically probed Cursor default model instead of a hardcoded model id", async () => {
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-default-model",
			agentId: "cursor" as RuntimeAgentId,
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Implement the feature",
			terminalAgentModelOverrideSettings: undefined,
		});

		const modelIndex = launch.args.indexOf("--model");
		expect(modelIndex).toBeGreaterThan(-1);
		expect(launch.args[modelIndex + 1]).toBe(CURSOR_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL);
		expect(launch.args).not.toContain("composer-2.5-fast");
	});

	it("uses an explicit Cursor model override when present", async () => {
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-explicit-model",
			agentId: "cursor" as RuntimeAgentId,
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Implement the feature",
			terminalAgentModelOverrideSettings: { agentId: "cursor", modelId: "auto" },
		});

		const modelIndex = launch.args.indexOf("--model");
		expect(modelIndex).toBeGreaterThan(-1);
		expect(launch.args[modelIndex + 1]).toBe("auto");
	});

	it("resumes the selected Cursor chat in the task workspace", async () => {
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-resume-existing-session",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "cursor",
				sourceSessionId: "11111111-2222-3333-4444-555555555555",
				sourceSessionReuseMode: "resume_existing_session",
				sourceSessionWorkingDirectoryPath: "/tmp/repo",
			},
		});

		const resumeIndex = launch.args.indexOf("--resume");
		expect(resumeIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[resumeIndex + 1]).toBe("11111111-2222-3333-4444-555555555555");
		expect(launch.args.some((argument) => argument.includes("Continue this work"))).toBe(true);
	});

	it("prepares a Cursor session from a different checkout after runtime materialization", async () => {
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-cross-checkout-session",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp/task-worktree",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "cursor",
				sourceSessionId: "11111111-2222-3333-4444-555555555555",
				sourceSessionReuseMode: "resume_existing_session",
				sourceSessionWorkingDirectoryPath: "/tmp/source-checkout",
			},
		});
		expect(launch.args).toContain("--resume");
		expect(launch.args).toContain("11111111-2222-3333-4444-555555555555");
	});

	it("rejects Cursor fork initialization because the CLI cannot fork chats", async () => {
		await expect(
			prepareAgentLaunch({
				taskId: "task-cursor-fork-existing-session",
				agentId: "cursor",
				binary: "cursor-agent",
				args: [],
				cwd: "/tmp/repo",
				prompt: "Continue this work",
				taskAgentSessionInitialization: {
					sourceAgentId: "cursor",
					sourceSessionId: "11111111-2222-3333-4444-555555555555",
					sourceSessionReuseMode: "fork_existing_session",
				},
			}),
		).rejects.toThrow("Cursor");
	});

	// task 203f3：Cursor 的身份由 kanban 在启动前分配，argv 必须把这个 id 用对。
	const KANBAN_ASSIGNED_CURSOR_CHAT_ID = "a57d8fb0-3047-45d0-9695-b73f429974a5";
	const RECORDED_CURSOR_CHAT_ID = "4debf190-1111-4222-8333-944444444444";

	it("starts a fresh Cursor session on the kanban-assigned chat id and still submits the prompt and plan mode", async () => {
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-fresh-start-assigned-chat-id",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Implement the feature",
			startInPlanMode: true,
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		const resumeIndex = launch.args.indexOf("--resume");
		expect(launch.args[resumeIndex + 1]).toBe(KANBAN_ASSIGNED_CURSOR_CHAT_ID);
		expect(launch.args).toContain("--plan");
		expect(launch.args.at(-1)).toContain("Implement the feature");
		expect(launch.args).not.toContain("--continue");
		// 全新开局不是续跑：不能武装实质输出抑制。
		expect(launch.resumesPriorAgentConversation).toBe(false);
	});

	it("resumes a restarted Cursor session by its recorded chat id without re-sending the prompt or replaying plan mode", async () => {
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-restart-by-recorded-chat-id",
			agentId: "cursor",
			binary: "cursor-agent",
			// 用户自己写进 agent 命令的 `--continue` 会静默压过 `--resume <id>`（实测），必须剥掉。
			args: ["--continue", "--resume", "11111111-2222-4333-8444-555555555555"],
			cwd: "/tmp/repo",
			prompt: "",
			startInPlanMode: true,
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "cursor",
				sourceSessionId: RECORDED_CURSOR_CHAT_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(launch.args).not.toContain("--continue");
		expect(launch.args.filter((argument) => argument === "--resume")).toHaveLength(1);
		expect(launch.args[launch.args.indexOf("--resume") + 1]).toBe(RECORDED_CURSOR_CHAT_ID);
		expect(launch.args).not.toContain("11111111-2222-4333-8444-555555555555");
		// `--plan` 在续跑时会把 chat 的 mode 覆写回 plan。
		expect(launch.args).not.toContain("--plan");
		expect(launch.args.at(-1)).toBe(RECORDED_CURSOR_CHAT_ID);
		expect(launch.resumesPriorAgentConversation).toBe(true);
	});

	it("keeps --continue only for a legacy Cursor resume that has no recorded chat id", async () => {
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-legacy-resume-latest",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp/repo",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			// 即便会话上还挂着一个分配好的 id，续跑也不该拿它开新对话。
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		expect(launch.args).toContain("--continue");
		expect(launch.args).not.toContain("--resume");
	});

	it("passes --trust only for kanban task worktrees so the Workspace Trust dialog cannot swallow the first prompt", async () => {
		const homeDirectoryPath = setupTempHome();
		const taskWorktreeLaunch = await prepareAgentLaunch({
			taskId: "task-cursor-worktree-trust",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: join(homeDirectoryPath, ".cline", "worktrees", "8ef28", "review-validate-fix"),
			prompt: "Implement the feature",
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		expect(taskWorktreeLaunch.args).toContain("--trust");

		const userRepositoryLaunch = await prepareAgentLaunch({
			taskId: "task-cursor-inplace-no-trust",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: join(homeDirectoryPath, "Documents", "GitHub", "review-validate-fix"),
			prompt: "Implement the feature",
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		expect(userRepositoryLaunch.args).not.toContain("--trust");

		const policyTrustedRepositoryLaunch = await prepareAgentLaunch({
			taskId: "task-cursor-registered-project-trust",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: join(homeDirectoryPath, "Documents", "GitHub", "review-validate-fix"),
			prompt: "Implement the feature",
			shouldAutoTrustWorkspaceDirectory: true,
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		expect(policyTrustedRepositoryLaunch.args).toContain("--trust");

		const explicitlyUntrustedWorktreeLaunch = await prepareAgentLaunch({
			taskId: "task-cursor-explicitly-untrusted",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: join(homeDirectoryPath, ".cline", "worktrees", "8ef28", "review-validate-fix"),
			prompt: "Implement the feature",
			shouldAutoTrustWorkspaceDirectory: false,
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		expect(explicitlyUntrustedWorktreeLaunch.args).not.toContain("--trust");

		// 当 args 显式通过 --workspace 覆盖目标目录时，按最终生效目录判定是否追加 --trust，绝不沿用原 cwd 的信任放行外部目录
		const registeredRepoPath = join(homeDirectoryPath, "Documents", "GitHub", "review-validate-fix");
		const externalWorkspacePath = join(homeDirectoryPath, "outside-unregistered");
		const overriddenToUntrustedLaunch = await prepareAgentLaunch({
			taskId: "task-cursor-workspace-override-untrusted",
			agentId: "cursor",
			binary: "cursor-agent",
			args: ["--workspace", externalWorkspacePath],
			cwd: registeredRepoPath,
			prompt: "Implement the feature",
			shouldAutoTrustWorkspaceDirectory: true,
			resolveShouldAutoTrustWorkspaceDirectory: (dir) => dir === registeredRepoPath,
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		expect(overriddenToUntrustedLaunch.args).not.toContain("--trust");

		const overriddenToTrustedLaunch = await prepareAgentLaunch({
			taskId: "task-cursor-workspace-override-trusted",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [`--workspace=${externalWorkspacePath}`],
			cwd: registeredRepoPath,
			prompt: "Implement the feature",
			shouldAutoTrustWorkspaceDirectory: true,
			resolveShouldAutoTrustWorkspaceDirectory: () => true,
			kanbanAssignedAgentNativeConversationSessionIdForFreshStart: KANBAN_ASSIGNED_CURSOR_CHAT_ID,
		});
		expect(overriddenToTrustedLaunch.args).toContain("--trust");
	});
});

describe("prepareAgentLaunch hook strategies", () => {
	it("configures Codex hooks without legacy notify", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});

		expect(launch.env.KANBAN_HOOK_TASK_ID).toBe("task-1");
		expect(launch.env.KANBAN_HOOK_WORKSPACE_ID).toBe("workspace-1");

		const launchCommand = [launch.binary ?? "", ...launch.args].join(" ");
		expect(launchCommand).toContain("codex");
		expect(launchCommand).toContain("codex-hook");
		expect(launchCommand).toContain("hooks.UserPromptSubmit");
		expect(launchCommand).toContain("hooks.Stop");
		expect(launchCommand).toContain("hooks.PermissionRequest");
		expect(getCodexConfigOverrideValues(launch.args, "features.hooks")).toEqual(["true"]);
		expect(getCodexConfigOverrideValues(launch.args, "features.codex_hooks")).toEqual([]);
		const hookTrustState = getCodexConfigOverrideValues(launch.args, "hooks.state");
		expect(hookTrustState).toHaveLength(1);
		expect(hookTrustState[0]).toContain('"/<session-flags>/config.toml:user_prompt_submit:0:0"');
		expect(hookTrustState[0]).toContain('"/<session-flags>/config.toml:stop:0:0"');
		expect(hookTrustState[0]).toContain('"/<session-flags>/config.toml:permission_request:0:0"');
		expect(hookTrustState[0]).toContain('"/<session-flags>/config.toml:pre_tool_use:0:0"');
		expect(hookTrustState[0]).toContain('"/<session-flags>/config.toml:post_tool_use:0:0"');
		expect(hookTrustState[0]).toContain('"/<session-flags>/config.toml:post_compact:0:0"');
		expect(hookTrustState[0]).toMatch(/"trusted_hash"\s*=\s*"sha256:/);
		expect(launchCommand).toContain("timeout=8");
		expect(launchCommand).not.toContain("codex-wrapper");
		expect(launchCommand).not.toContain("notify=");

		const wrapperPath = join(homedir(), ".cline", "kanban", "hooks", "codex", "codex-wrapper.mjs");
		expect(existsSync(wrapperPath)).toBe(false);
	});

	it("registers a dedicated Claude PreToolUse matcher routing ExitPlanMode/AskUserQuestion to review (Stage 5)", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-stage5-hooks",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});

		const settingsIndex = launch.args.indexOf("--settings");
		expect(settingsIndex).toBeGreaterThanOrEqual(0);
		const settingsPath = launch.args[settingsIndex + 1];
		const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
			hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
		};

		const preToolUse = settings.hooks.PreToolUse;
		expect(preToolUse).toHaveLength(2);
		// 专用 matcher 必须排在兜底 *（activity）之前，且路由到 to_review。
		expect(preToolUse[0].matcher).toBe("ExitPlanMode|AskUserQuestion");
		expect(preToolUse[0].hooks[0].command).toContain("--event");
		expect(preToolUse[0].hooks[0].command).toContain("to_review");
		expect(preToolUse[1].matcher).toBe("*");
		expect(preToolUse[1].hooks[0].command).toContain("activity");
	});

	it.each(["claude", "codex"] as const)("旧侧栏会话不能准备 %s 启动参数", async (agentId) => {
		await expect(
			prepareAgentLaunch({
				taskId: `__home_agent__:workspace-1:${agentId}`,
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp",
				prompt: "",
			}),
		).rejects.toThrow("旧侧栏 Agent 已退役");
	});

	it("disables Codex startup update checks for Kanban-launched sessions", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-updates",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
		});

		expect(getCodexConfigOverrideValues(launch.args, "check_for_update_on_startup")).toEqual(["false"]);
	});

	it("adds task workspace guard instructions to Codex developer instructions", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-worktree-guard",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/worktrees/task-1/repo",
			prompt: "",
		});

		const developerInstructions = getCodexConfigOverrideValues(launch.args, "developer_instructions");
		expect(developerInstructions).toHaveLength(1);
		expect(developerInstructions[0]).toContain("你负责在分配的工作区完成本任务");
		const decodedInstructions: string = JSON.parse(developerInstructions[0]);
		expect(decodedInstructions.split(renderTaskInitialPromptAuthoringAndStartupSettingsGuidance())).toHaveLength(2);
		expect(decodedInstructions).not.toContain("# CRITICAL: You are NOT a coding agent");
		expect(developerInstructions[0]).toContain("`/tmp/worktrees/task-1/repo`");
		expect(developerInstructions[0]).toContain("先确认其编辑归属");
	});

	// 防回灌守卫：codex 默认必须跑原生 alt-screen（原地重绘），绝不能强制注入 --no-alt-screen。
	// 强制 inline 会让 codex 每次 resize 整屏 ESC[2J ESC[3J + 全量重印，叠加 20k 行 mirror 全量重放，
	// 复现「从顶滚到底」的历史顽疾（见 6b5c42dd 引入、b296352 修复、后被 main merge 反复回灌）。
	// 若未来某次 merge 又把强制注入带回来，这条会当场失败。
	it("launches Codex on its native alt-screen by NOT injecting --no-alt-screen by default", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-default-alt-screen",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
		});

		expect(launch.args).not.toContain("--no-alt-screen");
	});

	it("launches Claude on the fullscreen renderer by default", async () => {
		setupTempHome();
		// Kanban 自己可能跑在一个 Claude Code 会话里，从而继承到它注入的这个变量。它在 Claude 的
		// 判定顺序里排在 NO_FLICKER 之前，若原样传下去会把 fullscreen 否决掉——必须被抹成 undefined。
		vi.stubEnv("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN", "1");
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-fullscreen-renderer",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "",
		});

		expect(launch.env.CLAUDE_CODE_NO_FLICKER).toBe("1");
		expect(launch.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBeUndefined();
		expect(launch.env.FORCE_HYPERLINK).toBe("1");
	});

	it("falls back to the inline renderer when the Kanban escape hatch asks for it", async () => {
		setupTempHome();
		vi.stubEnv(KANBAN_CLAUDE_CODE_TERMINAL_RENDERING_MODE_ENV_VAR, "inline");
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-renderer-escape-hatch",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "",
		});

		expect(launch.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBe("1");
		expect(launch.env.CLAUDE_CODE_NO_FLICKER).toBeUndefined();
	});

	it("passes Claude task prompts as startup argv", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-deferred-prompt",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Implement the task",
		});

		expect(launch.args).toContain("Implement the task");
		expect(launch.deferredStartupPromptText).toBeUndefined();
	});

	it("does not replay the saved Claude task prompt when resuming a task", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-resume",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Original task prompt",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});

		expect(launch.args).toContain("--continue");
		expect(launch.args).not.toContain("Original task prompt");
		expect(launch.deferredStartupPromptText).toBeUndefined();
	});

	it("appends task workspace guard instructions for Claude task sessions", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-worktree-guard",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/worktrees/task-1/repo",
			prompt: "Implement the task",
		});

		const appendPromptIndex = launch.args.indexOf("--append-system-prompt");
		expect(appendPromptIndex).toBeGreaterThanOrEqual(0);
		const appendedPrompt = launch.args[appendPromptIndex + 1];
		expect(appendedPrompt).toContain("你负责在分配的工作区完成本任务");
		expect(appendedPrompt.split(renderTaskInitialPromptAuthoringAndStartupSettingsGuidance())).toHaveLength(2);
		expect(appendedPrompt).not.toContain("# CRITICAL: You are NOT a coding agent");
		expect(appendedPrompt).toContain("`/tmp/worktrees/task-1/repo`");
		expect(appendedPrompt).toContain("先确认其编辑归属");
	});

	it("exposes a Claude prompt-ready detector and inspection predicate", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-prompt-detector",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Implement the task",
		});

		expect(typeof launch.detectOutputTransition).toBe("function");
		expect(typeof launch.shouldInspectOutputForTransition).toBe("function");

		const attentionSummary: RuntimeTaskSessionSummary = {
			taskId: "task-claude-prompt-detector",
			state: "awaiting_review",
			agentId: "claude",
			workspacePath: "/tmp",
			pid: 1,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			lastOutputAt: Date.now(),
			reviewReason: "attention",
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
		};

		const promptReady = launch.detectOutputTransition?.("╭──────────────────────╮", attentionSummary) ?? null;
		expect(promptReady).toEqual({ type: "agent.prompt-ready" });

		const noEvent = launch.detectOutputTransition?.("Loading hooks…", attentionSummary) ?? null;
		expect(noEvent).toBeNull();

		const runningSummary: RuntimeTaskSessionSummary = {
			...attentionSummary,
			state: "running",
			reviewReason: null,
		};
		const ignoredWhileRunning = launch.detectOutputTransition?.("╭──────────────────────╮", runningSummary) ?? null;
		expect(ignoredWhileRunning).toBeNull();

		expect(launch.shouldInspectOutputForTransition?.(attentionSummary)).toBe(true);
		expect(launch.shouldInspectOutputForTransition?.(runningSummary)).toBe(false);
	});

	it("does not flip Claude back to running when reviewReason is 'hook' and the input box re-renders", async () => {
		// 回归测试 RVF G1-002：Stop / Notification hook 把 session 推到
		// awaiting_review(reviewReason='hook')，Claude TUI 后续随便一次重绘都
		// 会渲染输入框边框 / 启动横幅。如果 claudePromptDetector 在 'hook' 下
		// 也接受 prompt-ready，那么状态会被立刻翻回 running，"等待审查" 的语义
		// 就丢失了。修复后 detector 应只在 reviewReason === "attention" 下放行。
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-hook-redraw",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Implement the task",
		});

		const hookSummary: RuntimeTaskSessionSummary = {
			taskId: "task-claude-hook-redraw",
			state: "awaiting_review",
			agentId: "claude",
			workspacePath: "/tmp",
			pid: 1,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			lastOutputAt: Date.now(),
			reviewReason: "hook",
			exitCode: null,
			lastHookAt: Date.now(),
			latestHookActivity: null,
		};

		// 输入框边框出现在每次 TUI 重绘里 — 不应该在 hook 状态触发 prompt-ready。
		const borderEvent = launch.detectOutputTransition?.("╭──────────────────────╮", hookSummary) ?? null;
		expect(borderEvent).toBeNull();
		const bottomBorderEvent = launch.detectOutputTransition?.("╰──────────────────────╯", hookSummary) ?? null;
		expect(bottomBorderEvent).toBeNull();
		// 启动横幅同理 — Claude TUI 重启 / 重绘时仍可能出现 "Claude Code"。
		const bannerEvent = launch.detectOutputTransition?.("Claude Code v1.2.3", hookSummary) ?? null;
		expect(bannerEvent).toBeNull();

		// shouldInspectClaudeOutputForTransition 必须与 detector 保持一致，
		// 在 hook 下不需要解码输出去探测转移。
		expect(launch.shouldInspectOutputForTransition?.(hookSummary)).toBe(false);
	});

	it("采信显式 facet：exited（进程已退仍等人审）的 attention 会话仍探测 prompt-ready", async () => {
		// Stage 3：detector 门控从 legacy `state==="awaiting_review"` 翻为 facet 真相源
		// isAwaitingUserReviewTurn。本例显式带 facet（turnOwner=user/liveness=exited），验证：
		//   ① 被直接采信（不回退 legacy 派生）；
		//   ② exited 与 live 折叠为同一「等人审」分支（live↔exited 不敏感，无 distinction ② 偷渡）——
		//      进程已退但仍 reviewReason==="attention" 的会话照旧探测 prompt-ready。
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-exited-attention",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Implement the task",
		});

		const exitedAttentionSummary: RuntimeTaskSessionSummary = {
			taskId: "task-claude-exited-attention",
			state: "awaiting_review",
			agentId: "claude",
			workspacePath: "/tmp",
			pid: null,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			lastOutputAt: Date.now(),
			reviewReason: "attention",
			exitCode: 0,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "needs_input",
		};

		const promptReady = launch.detectOutputTransition?.("╭──────────────────────╮", exitedAttentionSummary) ?? null;
		expect(promptReady).toEqual({ type: "agent.prompt-ready" });
		expect(launch.shouldInspectOutputForTransition?.(exitedAttentionSummary)).toBe(true);
	});

	it("does not duplicate an explicit Codex no-alt-screen flag", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-explicit-inline-history",
			agentId: "codex",
			binary: "codex",
			args: ["--no-alt-screen"],
			cwd: "/tmp",
			prompt: "",
		});

		expect(launch.args.filter((arg) => arg === "--no-alt-screen")).toHaveLength(1);
	});

	it("preserves an explicit Codex update-check override", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-custom-update-check",
			agentId: "codex",
			binary: "codex",
			args: ["-c", "check_for_update_on_startup=true"],
			cwd: "/tmp",
			prompt: "",
		});

		expect(getCodexConfigOverrideValues(launch.args, "check_for_update_on_startup")).toEqual(["true"]);
	});

	it("forks Codex when parentSessionId is provided", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-fork",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "do the thing",
			parentSessionId: "11111111-2222-3333-4444-555555555555",
		});

		const forkIndex = launch.args.indexOf("fork");
		expect(forkIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[forkIndex + 1]).toBe("11111111-2222-3333-4444-555555555555");
		const cwdIndex = launch.args.indexOf("-C");
		expect(cwdIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[cwdIndex + 1]).toBe("/tmp");
		expect(cwdIndex).toBeLessThan(forkIndex);
		const promptIndex = launch.args.indexOf("do the thing");
		expect(promptIndex).toBeGreaterThan(forkIndex);
		expect(launch.args).not.toContain("resume");
		expect(launch.args).not.toContain("--last");
		// Config flags (-c ...) must precede the subcommand.
		const configFlagIndex = launch.args.indexOf("-c");
		expect(configFlagIndex).toBeGreaterThanOrEqual(0);
		expect(configFlagIndex).toBeLessThan(forkIndex);
	});

	it("resumes the selected Codex session without forking it", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-resume-existing-session",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "codex",
				sourceSessionId: "11111111-2222-3333-4444-555555555555",
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		const resumeIndex = launch.args.indexOf("resume");
		expect(resumeIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[resumeIndex + 1]).toBe("11111111-2222-3333-4444-555555555555");
		expect(launch.args).not.toContain("fork");
		expect(launch.args.indexOf("-C")).toBeLessThan(resumeIndex);
		expect(launch.args.indexOf("Continue this work")).toBeGreaterThan(resumeIndex);
	});

	it("prefers an explicitly selected Codex session over forking the latest working-directory session", async () => {
		setupTempHome();
		const sourceSessionId = "11111111-2222-3333-4444-555555555555";
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-explicit-session-precedence",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "codex",
				sourceSessionId,
				sourceSessionReuseMode: "resume_existing_session",
			},
			forkLatestWorkingDirectorySession: true,
		});

		const resumeIndex = launch.args.indexOf("resume");
		expect(resumeIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[resumeIndex + 1]).toBe(sourceSessionId);
		expect(launch.args).not.toContain("fork");
		expect(launch.args).not.toContain("--last");
	});

	it("forks the selected Claude session with a new session id", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-fork-existing-session",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: "11111111-2222-3333-4444-555555555555",
				sourceSessionReuseMode: "fork_existing_session",
				sourceSessionWorkingDirectoryPath: "/tmp",
			},
		});

		const resumeIndex = launch.args.indexOf("--resume");
		expect(resumeIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[resumeIndex + 1]).toBe("11111111-2222-3333-4444-555555555555");
		expect(launch.args).toContain("--fork-session");
		expect(launch.args).toContain("Continue this work");
	});

	it("prepares manually entered Claude session initialization without a source checkout", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-unverified-session",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: "11111111-2222-3333-4444-555555555555",
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(launch.args).toContain("--resume");
		expect(launch.args).toContain("11111111-2222-3333-4444-555555555555");
	});

	it.each(["claude", "codex"] as const)(
		"首次 By the way 按主原生 ID fork %s，保持只读并清除最近会话选择",
		async (agentId) => {
			setupTempHome();
			const mainNativeSessionId = "11111111-2222-4333-8444-555555555555";
			const launch = await prepareAgentLaunch({
				taskId: "first-by-the-way",
				agentId,
				binary: agentId,
				args:
					agentId === "claude"
						? ["--continue", "--resume", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "--dangerously-skip-permissions"]
						: ["fork", "--last", "--dangerously-bypass-approvals-and-sandbox"],
				cwd: "/tmp/task-worktree",
				prompt: "解释实现",
				readOnlyQuestionSession: true,
				forkLatestWorkingDirectorySession: true,
				taskConversationSessionContextForkSourceNativeSessionId: mainNativeSessionId,
			});
			expect(launch.args).not.toContain("--last");
			expect(launch.args).not.toContain("--continue");
			expect(launch.args).not.toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
			expect(launch.resumesPriorAgentConversation).toBe(true);
			if (agentId === "claude") {
				expect(launch.args[launch.args.indexOf("--resume") + 1]).toBe(mainNativeSessionId);
				expect(launch.args).toContain("--fork-session");
				expect(launch.args).toContain("Read,Glob,Grep,WebSearch,WebFetch");
				expect(launch.args).not.toContain("--dangerously-skip-permissions");
			} else {
				expect(launch.args[launch.args.indexOf("fork") + 1]).toBe(mainNativeSessionId);
				expect(launch.args).toContain("read-only");
				expect(launch.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
			}
		},
	);

	it.each(["claude", "codex", "omp"] as const)(
		"协作 fork %s 使用精确来源，保持可写且不注入陈旧默认模型",
		async (agentId) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "collaborator",
				agentId,
				binary: agentId,
				args: ["--model", "stale-default"],
				cwd: "/tmp/task-worktree",
				prompt: "执行新的工作",
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				taskConversationSessionContextForkSourceNativeSessionId: "11111111-2222-4333-8444-555555555555",
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "task-1",
					mainSessionOriginTurnNumber: 1,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "执行新的工作",
				},
			});
			expect(launch.resumesPriorAgentConversation).toBe(true);
			expect(launch.args).toContain("11111111-2222-4333-8444-555555555555");
			expect(launch.args).not.toContain("stale-default");
			expect(launch.args).not.toContain("read-only");
			expect(launch.args).not.toContain("default");
			if (agentId === "omp") expect(launch.args).toContain("--fork");
		},
	);

	it.each(["claude", "codex", "omp"] as const)(
		"共享工作台新建 %s fork 实际采用所选模型并保留精确来源",
		async (agentId) => {
			setupTempHome();
			const settings = resolveCreationStartupSettings({
				agentId,
				startInPlanMode: false,
				modelId: "selected-agent-model",
			});
			const launch = await prepareAgentLaunch({
				taskId: "new-workbench-child",
				agentId,
				binary: agentId,
				args: ["--model", "source-old-model"],
				cwd: "/tmp/task-worktree",
				prompt: "首轮必须使用新模型",
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				terminalAgentModelOverrideSettings: { agentId, modelId: "selected-agent-model" },
				taskConversationSessionContextForkSourceNativeSessionId: "11111111-2222-4333-8444-555555555555",
				taskConversationSessionMetadata: {
					workspaceTaskId: "host",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_conversation_session",
					parentTaskConversationSessionId: "main",
					mainSessionOriginTurnNumber: 1,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "新输入",
					taskConversationSessionLaunchSettings: {
						taskAgentPermissionMode: "bypass_all_permission_prompts",
						startInPlanMode: false,
						sessionTransport: "pty_terminal",
						resolvedSettings: settings,
					},
				},
			});
			expect(launch.args[launch.args.indexOf("--model") + 1]).toBe("selected-agent-model");
			expect(launch.args).not.toContain("source-old-model");
			expect(launch.args).toContain("11111111-2222-4333-8444-555555555555");
		},
	);

	it("OMP 协作 fork 的 Plan 起步携带仅对子会话生效的原生模式落盘扩展", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "omp-plan-child",
			agentId: "omp",
			binary: "omp",
			args: [],
			cwd: "/tmp/worktree",
			prompt: "先规划新工作",
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			taskConversationSessionContextForkSourceNativeSessionId: "parent-native",
		});
		expect(launch.args).toContain("--fork");
		expect(launch.args).toContain("parent-native");
		expect(launch.args.filter((arg) => arg.endsWith("omp-plan-child.fork-initial-plan-mode.mjs"))).toHaveLength(1);
		expect(launch.args.filter((arg) => arg.includes("先规划新工作"))).toHaveLength(1);
	});

	it.each(["claude", "codex", "omp"] as const)(
		"协作 fork 的 %s 重启优先恢复子身份，不重复 fork 或首条消息",
		async (agentId) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "child",
				agentId,
				binary: agentId,
				args: [],
				cwd: "/tmp/worktree",
				prompt: "不能重投的首条消息",
				startInPlanMode: true,
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
				taskConversationSessionContextForkSourceNativeSessionId: "11111111-2222-4333-8444-555555555555",
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: agentId,
					sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
					sourceSessionReuseMode: "resume_existing_session",
				},
			});
			expect(launch.args).toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
			expect(launch.args).not.toContain("11111111-2222-4333-8444-555555555555");
			expect(launch.args.some((arg) => arg.includes("不能重投的首条消息"))).toBe(false);
			expect(launch.deferredStartupPromptText).toBeUndefined();
			expect(launch.args).not.toContain("--fork");
			expect(launch.args).not.toContain("fork");
			expect(launch.args).not.toContain("--fork-session");
		},
	);

	it.each(["claude", "codex", "omp"] as const)(
		"协作 fork 的 %s 真实崩溃重启恢复独立 child，不重投首条消息或 Plan 起步",
		async (agentId) => {
			const isolatedHome = setupTempHome();
			vi.useFakeTimers();
			const spawnRequests: HostedTerminalPtyProcessSpawnRequest[] = [];
			const handles: TerminalPtyProcessHandle[] = [];
			const manager = new TerminalSessionManager({
				hostedTerminalPtyProcessSpawner: {
					spawnHostedTerminalPtyProcess: async (request) => {
						spawnRequests.push(request);
						const handle: TerminalPtyProcessHandle = {
							pid: 100 + spawnRequests.length,
							write: vi.fn(),
							resize: vi.fn(),
							pause: vi.fn(),
							resume: vi.fn(),
							stop: vi.fn(),
							hasExited: () => false,
							wasInterrupted: () => false,
						};
						handles.push(handle);
						return handle;
					},
				},
			});
			const parentNativeSessionId = "11111111-2222-4333-8444-555555555555";
			const childNativeSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
			let childNativeConversationTranscriptPath: string | null = null;
			if (agentId === "codex") {
				const codexHomeDirectoryPath = join(isolatedHome, ".codex");
				vi.stubEnv("CODEX_HOME", codexHomeDirectoryPath);
				vi.stubEnv("CODEX_SQLITE_HOME", codexHomeDirectoryPath);
				const codexSessionsDirectoryPath = join(codexHomeDirectoryPath, "sessions");
				mkdirSync(codexSessionsDirectoryPath, { recursive: true });
				childNativeConversationTranscriptPath = join(
					codexSessionsDirectoryPath,
					`rollout-${childNativeSessionId}.jsonl`,
				);
				writeFileSync(
					childNativeConversationTranscriptPath,
					`${JSON.stringify({ type: "session_meta", payload: { id: childNativeSessionId, source: "cli" } })}\n`,
				);
			}
			const revalidateForkSource = vi.fn(async () => {});
			try {
				manager.attach("crashed-fork-child", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
				await manager.startTaskSession({
					taskId: "crashed-fork-child",
					agentId,
					binary: "fixture-agent",
					args: [],
					cwd: isolatedHome,
					prompt: "不能重投的首条消息",
					startInPlanMode: true,
					taskConversationSessionContextForkSourceNativeSessionId: parentNativeSessionId,
					revalidateTaskConversationSessionMainContextForkSource: revalidateForkSource,
					taskConversationSessionMetadata: {
						workspaceTaskId: "parent-task",
						taskConversationSessionRole: "task_collaborator",
						taskConversationSessionContextSource: "forked_from_main_current_turn",
						parentTaskConversationSessionId: "parent-task",
						mainSessionOriginTurnNumber: 1,
						mainSessionOriginUserMessagePreview: null,
						latestUserMessagePreview: "不能重投的首条消息",
					},
				});
				expect(spawnRequests[0].args).toContain(parentNativeSessionId);
				// 首次 fork 启动在 prepareAgentLaunch 前后各复验一次来源，避免过期来源触发准备副作用或竞态 spawn。
				expect(revalidateForkSource).toHaveBeenCalledTimes(2);
				revalidateForkSource.mockClear();
				manager.applyAgentNativeConversationSessionIdentity("crashed-fork-child", {
					sourceAgentId: agentId,
					nativeSessionId: childNativeSessionId,
					transcriptPath: childNativeConversationTranscriptPath,
					observedAt: Date.now(),
				});
				// 真实 manager 的 onExit(1) 入口，首轮快退退避也由原实现执行。
				spawnRequests[0].onExit({ exitCode: 1 });
				await vi.waitFor(() => expect(spawnRequests).toHaveLength(2));
				const restarted = spawnRequests[1];
				expect(restarted.args).toContain(childNativeSessionId);
				expect(restarted.args).not.toContain(parentNativeSessionId);
				expect(restarted.args).not.toContain("fork");
				expect(restarted.args).not.toContain("--fork");
				expect(restarted.args).not.toContain("--fork-session");
				expect(restarted.args.some((arg) => arg.includes("不能重投的首条消息"))).toBe(false);
				expect(restarted.args).not.toContain("plan");
				expect(restarted.args.some((arg) => arg.endsWith(".fork-initial-plan-mode.mjs"))).toBe(false);
				if (agentId === "omp") {
					expect(
						JSON.parse(readFileSync(restarted.args[restarted.args.indexOf("--config") + 1], "utf8")),
					).not.toHaveProperty("plan");
				}
				restarted.onData(Buffer.from("model: fixture\r\n› "));
				await vi.advanceTimersByTimeAsync(5_000);
				expect(handles[1].write).not.toHaveBeenCalled();
				expect(revalidateForkSource).not.toHaveBeenCalled();
			} finally {
				manager.markInterruptedAndStopAll();
				manager.dispose();
				vi.useRealTimers();
			}
		},
	);

	it.each(
		(["claude", "codex", "omp"] as const).flatMap((agentId) =>
			(["missing", "parent", "different_agent"] as const).map((identityState) => ({ agentId, identityState })),
		),
	)(
		"协作 fork 的 $agentId 无可靠 child 身份（$identityState）时崩溃不重新 fork 或按 cwd 猜测恢复",
		async ({ agentId, identityState }) => {
			const isolatedHome = setupTempHome();
			vi.useFakeTimers();
			const spawnRequests: HostedTerminalPtyProcessSpawnRequest[] = [];
			const manager = new TerminalSessionManager({
				hostedTerminalPtyProcessSpawner: {
					spawnHostedTerminalPtyProcess: async (request) => {
						spawnRequests.push(request);
						return {
							pid: 100,
							write: vi.fn(),
							resize: vi.fn(),
							pause: vi.fn(),
							resume: vi.fn(),
							stop: vi.fn(),
							hasExited: () => false,
							wasInterrupted: () => false,
						};
					},
				},
			});
			try {
				manager.attach("unobserved-fork-child", { onState: vi.fn(), onOutput: vi.fn(), onExit: vi.fn() });
				await manager.startTaskSession({
					taskId: "unobserved-fork-child",
					agentId,
					binary: "fixture-agent",
					args: [],
					cwd: isolatedHome,
					prompt: "不能重投的首条消息",
					taskConversationSessionContextForkSourceNativeSessionId: "11111111-2222-4333-8444-555555555555",
				});
				if (identityState !== "missing") {
					manager.applyAgentNativeConversationSessionIdentity("unobserved-fork-child", {
						sourceAgentId:
							identityState === "different_agent" ? (agentId === "codex" ? "claude" : "codex") : agentId,
						nativeSessionId:
							identityState === "parent"
								? "11111111-2222-4333-8444-555555555555"
								: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
						transcriptPath: null,
						observedAt: Date.now(),
					});
				}
				spawnRequests[0].onExit({ exitCode: 1 });
				await vi.waitFor(() => {
					expect(manager.getSummary("unobserved-fork-child")?.warningMessage).toContain(
						agentId === "codex" ? "等待本会话的原生身份或转录" : "尚未记录独立子会话原生 ID",
					);
				});
				await vi.advanceTimersByTimeAsync(60_000);
				expect(spawnRequests).toHaveLength(1);
				expect(manager.getSummary("unobserved-fork-child")?.pid).toBeNull();
			} finally {
				manager.markInterruptedAndStopAll();
				manager.dispose();
				vi.useRealTimers();
			}
		},
	);

	it("启动准备期间来源变化时，不 spawn 过期的协作 fork", async () => {
		setupTempHome();
		const spawn = vi.fn();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: { spawnHostedTerminalPtyProcess: spawn },
		});
		try {
			await expect(
				manager.startTaskSession(
					{
						taskId: "fork-child",
						agentId: "claude",
						binary: "fixture-agent",
						args: [],
						cwd: "/tmp/worktree",
						prompt: "新工作",
						taskConversationSessionContextForkSourceNativeSessionId: "11111111-2222-4333-8444-555555555555",
						revalidateTaskConversationSessionMainContextForkSource: async () => {
							throw new Error("来源已变化");
						},
					},
					"external_entry_point",
				),
			).rejects.toThrow("来源已变化");
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			manager.markInterruptedAndStopAll();
		}
	});

	it("forks the latest Codex session in read-only mode for a By the way session", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-codex",
			agentId: "codex",
			binary: "codex",
			args: ["--dangerously-bypass-approvals-and-sandbox"],
			cwd: "/tmp/task-worktree",
			prompt: "Explain this module",
			readOnlyQuestionSession: true,
			forkLatestWorkingDirectorySession: true,
		});

		expect(launch.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
		expect(launch.args).toContain("read-only");
		expect(launch.args).toContain("never");
		expect(launch.args).toContain("fork");
		expect(launch.args).toContain("--last");
		expect(launch.args).toContain("Explain this module");
	});

	it("preserves explicit Codex working directory when parentSessionId is provided", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-fork-explicit-cwd",
			agentId: "codex",
			binary: "codex",
			args: ["--cd", "/explicit"],
			cwd: "/tmp",
			prompt: "",
			parentSessionId: "11111111-2222-3333-4444-555555555555",
		});

		expect(launch.args.filter((arg) => arg === "-C")).toHaveLength(0);
		expect(launch.args).toContain("--cd");
		expect(launch.args[launch.args.indexOf("--cd") + 1]).toBe("/explicit");
		expect(launch.args).toContain("fork");
	});

	it("prefers resume over parent fork when both parentSessionId and priorAgentConversationResumption are set", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-fork-vs-resume",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
			parentSessionId: "11111111-2222-3333-4444-555555555555",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});

		expect(launch.args).not.toContain("fork");
		expect(launch.args).not.toContain("11111111-2222-3333-4444-555555555555");
		expect(launch.args).toContain("resume");
		expect(launch.args).toContain("--last");
	});

	it("ignores a non-UUID parentSessionId on Codex", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-bad-parent",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
			parentSessionId: "not-a-uuid",
		});

		expect(launch.args).not.toContain("fork");
		expect(launch.args).not.toContain("not-a-uuid");
	});

	it("writes Claude settings with explicit permission hook", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-1",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});

		const settingsPath = launch.args[launch.args.indexOf("--settings") + 1] ?? "";
		expect(settingsPath).toMatch(/[/\\]\.cline[/\\]kanban[/\\]hooks[/\\]claude[/\\]settings-[0-9a-f]{12}\.json$/);
		const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
			hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
		};
		expect(settings.hooks?.PermissionRequest).toBeDefined();
		expect(settings.hooks?.PreToolUse).toBeDefined();
		expect(settings.hooks?.PostToolUse).toBeDefined();
		expect(settings.hooks?.PostToolUseFailure).toBeDefined();
		// 触限、5xx、断网等让回合结束时不发 Stop，只发 StopFailure；不带 matcher（所有错误类型都收）。
		expect(settings.hooks?.StopFailure).toHaveLength(1);
		expect(settings.hooks?.StopFailure?.[0]?.matcher).toBeUndefined();
		expect(settings.hooks?.StopFailure?.[0]?.hooks[0]?.command).toContain("to_review");
		// 限额恢复后 Claude 自己继续时只有这条通知能说明新的一轮已开始。
		expect(
			settings.hooks?.Notification?.find((entry) => entry.matcher === "quota_auto_resume_fired")?.hooks[0]?.command,
		).toContain("to_in_progress");
		// 压缩完成推进 Cache warm 起点：不带 matcher（manual / auto 都收）。
		expect(JSON.stringify(settings.hooks?.PostCompact)).toContain(
			"main_agent_conversation_context_compaction_completed",
		);
	});

	it("never rewrites a hook settings file a running agent may have loaded: new content goes to a new file", async () => {
		setupTempHome();
		const launchWithDefaultPermissions = await prepareAgentLaunch({
			taskId: "task-1",
			agentId: "droid",
			binary: "droid",
			args: [],
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});
		const settingsPathOfDefaultPermissions =
			launchWithDefaultPermissions.args[launchWithDefaultPermissions.args.indexOf("--settings") + 1] ?? "";
		const settingsContentLoadedByFirstAgent = readFileSync(settingsPathOfDefaultPermissions, "utf8");

		const launchStartingInPlanMode = await prepareAgentLaunch({
			taskId: "task-2",
			agentId: "droid",
			binary: "droid",
			args: [],
			startInPlanMode: true,
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});
		const settingsPathOfPlanModeStart =
			launchStartingInPlanMode.args[launchStartingInPlanMode.args.indexOf("--settings") + 1] ?? "";

		expect(settingsPathOfPlanModeStart).not.toBe(settingsPathOfDefaultPermissions);
		expect(readFileSync(settingsPathOfDefaultPermissions, "utf8")).toBe(settingsContentLoadedByFirstAgent);
		expect(JSON.parse(readFileSync(settingsPathOfPlanModeStart, "utf8")).autonomyMode).toBe("spec");

		const relaunchWithDefaultPermissions = await prepareAgentLaunch({
			taskId: "task-3",
			agentId: "droid",
			binary: "droid",
			args: [],
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});
		expect(relaunchWithDefaultPermissions.args[relaunchWithDefaultPermissions.args.indexOf("--settings") + 1]).toBe(
			settingsPathOfDefaultPermissions,
		);
	});

	it("forks Claude with a read-only tool set for a By the way session", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-claude",
			agentId: "claude",
			binary: "claude",
			args: ["--dangerously-skip-permissions"],
			cwd: "/tmp/task-worktree",
			prompt: "Explain this module",
			readOnlyQuestionSession: true,
			forkLatestWorkingDirectorySession: true,
		});

		expect(launch.args).not.toContain("--dangerously-skip-permissions");
		expect(launch.args).not.toContain("--permission-mode");
		expect(launch.args).not.toContain("plan");
		expect(launch.args).toContain("Read,Glob,Grep,WebSearch,WebFetch");
		expect(launch.args).toContain("--continue");
		expect(launch.args).toContain("--fork-session");
	});

	it("opens Claude By the way in plan only when Plan was explicitly requested", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-claude-plan",
			agentId: "claude",
			binary: "claude",
			args: ["--dangerously-skip-permissions"],
			cwd: "/tmp/task-worktree",
			prompt: "Explain this module",
			readOnlyQuestionSession: true,
			startInPlanMode: true,
		});

		expect(launch.args).not.toContain("--dangerously-skip-permissions");
		expect(launch.args[launch.args.indexOf("--permission-mode") + 1]).toBe("plan");
		expect(launch.args).toContain("Read,Glob,Grep,WebSearch,WebFetch");
	});

	it("keeps Claude By the way sessions read-only when autonomous mode is enabled", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-claude-autonomous",
			agentId: "claude",
			binary: "claude",
			args: [],
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			cwd: "/tmp/task-worktree",
			prompt: "Explain this module",
			readOnlyQuestionSession: true,
		});

		expect(launch.args).not.toContain("--dangerously-skip-permissions");
		expect(launch.args).not.toContain("--permission-mode");
		expect(launch.args).toContain("Read,Glob,Grep,WebSearch,WebFetch");
	});

	it("writes Gemini settings with AfterTool mapped to to_in_progress", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-1",
			agentId: "gemini",
			binary: "gemini",
			args: [],
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});

		const settingsPath = launch.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "";
		expect(settingsPath.startsWith(join(homedir(), ".cline", "kanban", "hooks", "gemini", "settings-"))).toBe(true);
		const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
			hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
		};
		const afterToolCommand = settings.hooks?.AfterTool?.[0]?.hooks?.[0]?.command;
		expect(afterToolCommand).toContain("hooks");
		expect(afterToolCommand).toContain("gemini-hook");
		const hookScriptPath = join(homedir(), ".cline", "kanban", "hooks", "gemini", "gemini-hook.mjs");
		expect(existsSync(hookScriptPath)).toBe(false);
	});

	it("writes OpenCode plugin with root-session filtering and permission hooks", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-1",
			agentId: "opencode",
			binary: "opencode",
			args: [],
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});

		const config = JSON.parse(readFileSync(launch.env.OPENCODE_CONFIG ?? "", "utf8")) as { plugin: string[] };
		const pluginPath = fileURLToPath(config.plugin[0] ?? "");
		expect(pluginPath.startsWith(join(homedir(), ".cline", "kanban", "hooks", "opencode", "kanban-"))).toBe(true);
		const plugin = readFileSync(pluginPath, "utf8");
		expect(plugin).toContain("parentID");
		expect(plugin).toContain('"permission.ask"');
		expect(plugin).toContain('"tool.execute.before"');
		expect(plugin).toContain('"tool.execute.after"');
		expect(plugin).toContain("session.status");
		expect(plugin).toContain("message.part.updated");
		expect(plugin).toContain("last_assistant_message");
		expect(plugin).toContain("--metadata-base64");
		expect(plugin).toContain('if (kind === "review")');
		expect(plugin).toContain('currentState = "idle"');
	});

	it("loads OpenCode preferred model from LOCALAPPDATA state and auth paths", async () => {
		const homePath = setupTempHome();
		const localAppDataPath = join(homePath, "AppData", "Local");
		process.env.LOCALAPPDATA = localAppDataPath;

		const statePath = join(localAppDataPath, "opencode", "state");
		mkdirSync(statePath, { recursive: true });
		writeFileSync(
			join(statePath, "model.json"),
			JSON.stringify(
				{
					recent: [
						{ providerID: "anthropic", modelID: "claude-3-7-sonnet" },
						{ providerID: "openai", modelID: "gpt-4o" },
					],
				},
				null,
				2,
			),
			"utf8",
		);

		const authPath = join(localAppDataPath, "opencode");
		mkdirSync(authPath, { recursive: true });
		writeFileSync(
			join(authPath, "auth.json"),
			JSON.stringify(
				{
					openai: { key: "sk-test" },
				},
				null,
				2,
			),
			"utf8",
		);

		const launch = await prepareAgentLaunch({
			taskId: "task-opencode-model",
			agentId: "opencode",
			binary: "opencode",
			args: [],
			cwd: "/tmp",
			prompt: "",
		});

		const modelIndex = launch.args.indexOf("--model");
		expect(modelIndex).toBeGreaterThan(-1);
		expect(launch.args[modelIndex + 1]).toBe("openai/gpt-4o");
	});

	it("writes Droid settings with hook transitions and runtime autonomy mode", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-1",
			agentId: "droid",
			binary: "droid",
			args: [],
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			cwd: "/tmp",
			prompt: "",
			workspaceId: "workspace-1",
		});

		expect(launch.env.KANBAN_HOOK_TASK_ID).toBe("task-1");
		expect(launch.env.KANBAN_HOOK_WORKSPACE_ID).toBe("workspace-1");

		const settingsArgIndex = launch.args.indexOf("--settings");
		expect(settingsArgIndex).toBeGreaterThanOrEqual(0);
		const settingsPath = launch.args[settingsArgIndex + 1];
		expect(settingsPath).toBeDefined();

		const settings = JSON.parse(readFileSync(settingsPath ?? "", "utf8")) as {
			autonomyMode?: string;
			hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>;
		};
		expect(settings.autonomyMode).toBe("auto-high");
		expect(settings.hooks?.Stop?.[0]?.hooks?.[0]?.command).toContain("to_review");
		expect(settings.hooks?.Notification?.[0]?.hooks?.[0]?.command).toContain("activity");
		expect(settings.hooks?.Notification?.[1]?.hooks?.[0]?.command).toContain("to_review");
		expect(settings.hooks?.PreToolUse?.[0]?.matcher).toBe("*");
		expect(settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command).toContain("activity");
		const preToolInProgressHook = settings.hooks?.PreToolUse?.find(
			(hook) => hook.matcher === "Read|Grep|Glob|FetchUrl|WebSearch|Execute|Task|Edit|Create",
		);
		expect(preToolInProgressHook?.hooks?.[0]?.command).toContain("to_in_progress");
		const preToolReviewHook = settings.hooks?.PreToolUse?.find((hook) => hook.matcher === "AskUser");
		expect(preToolReviewHook?.hooks?.[0]?.command).toContain("to_review");
		expect(settings.hooks?.PostToolUse?.[0]?.matcher).toBe("*");
		expect(settings.hooks?.PostToolUse?.[0]?.hooks?.[0]?.command).toContain("activity");
		const postToolInProgressHook = settings.hooks?.PostToolUse?.find((hook) => hook.matcher === "AskUser");
		expect(postToolInProgressHook?.hooks?.[0]?.command).toContain("to_in_progress");
		expect(settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command).toContain("to_in_progress");
	});

	it.each(
		(["claude", "codex", "cursor", "droid", "kiro", "kimi", "omp"] as const).flatMap((agentId) =>
			[false, true].map((startInPlanMode) => ({ agentId, startInPlanMode })),
		),
	)("$agentId 空创建 Plan=$startInPlanMode 保持待输入，启动横幅不生成回答", async ({ agentId, startInPlanMode }) => {
		const isolatedHome = setupTempHome();
		vi.stubEnv("CODEX_HOME", join(isolatedHome, ".codex"));
		const spawnRequests: HostedTerminalPtyProcessSpawnRequest[] = [];
		const write = vi.fn();
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: {
				spawnHostedTerminalPtyProcess: async (request) => {
					spawnRequests.push(request);
					return {
						pid: 42,
						write,
						resize: vi.fn(),
						pause: vi.fn(),
						resume: vi.fn(),
						stop: vi.fn(),
						hasExited: () => false,
						wasInterrupted: () => false,
					};
				},
			},
		});
		try {
			const summary = await manager.startTaskSession({
				taskId: "empty-collaborator",
				agentId,
				binary: "fixture-agent",
				args: agentId === "kiro" ? ["chat"] : [],
				cwd: isolatedHome,
				prompt: " \n\t",
				startInPlanMode,
			});
			expect(summary).toMatchObject({ turnOwner: "user", liveness: "live", userTurnKind: "review" });
			vi.useFakeTimers();
			spawnRequests[0].onData(Buffer.from("启动横幅：历史与配置正在加载\r\n"));
			await vi.advanceTimersByTimeAsync(100);
			expect(manager.getSummary(summary.taskId)?.agentResponseGenerationTurnSequence ?? 0).toBe(0);
			expect(manager.getSummary(summary.taskId)?.lastAgentConversationUserHandoffObservation ?? null).toBeNull();
			expect(
				manager.getSummary(summary.taskId)?.lastEffectiveAgentConversationActivityObservation ?? null,
			).toBeNull();
			expect(write).not.toHaveBeenCalled();
		} finally {
			manager.dispose();
		}
	});

	it("没有文字但带图片的启动仍属于真实首发输入", async () => {
		const isolatedHome = setupTempHome();
		const spawnRequests: HostedTerminalPtyProcessSpawnRequest[] = [];
		const manager = new TerminalSessionManager({
			hostedTerminalPtyProcessSpawner: {
				spawnHostedTerminalPtyProcess: async (request) => {
					spawnRequests.push(request);
					return {
						pid: 42,
						write: vi.fn(),
						resize: vi.fn(),
						pause: vi.fn(),
						resume: vi.fn(),
						stop: vi.fn(),
						hasExited: () => false,
						wasInterrupted: () => false,
					};
				},
			},
		});
		try {
			const summary = await manager.startTaskSession({
				taskId: "image-only-first-input",
				agentId: "codex",
				binary: "fixture-agent",
				args: [],
				cwd: isolatedHome,
				prompt: "",
				images: [{ id: "reference-image", name: "reference.png", mimeType: "image/png", data: "aW1hZ2U=" }],
			});
			expect(summary.turnOwner).toBe("agent");
			expect(spawnRequests[0].args.join(" ")).toContain("Attached reference images:");
		} finally {
			manager.dispose();
		}
	});

	it.each([false, true])("Kiro 空启动不合成提问，Plan=%s 的指导留在托管配置", async (startInPlanMode) => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-kiro-empty",
			agentId: "kiro",
			args: ["chat"],
			cwd: "/tmp",
			prompt: " \n\t",
			startInPlanMode,
			workspaceId: "workspace-1",
			taskAgentPermissionMode: "ask_for_every_tool_use",
		});
		expect(launch.args).toEqual(["chat", "--agent", "kanban"]);
		expect(launch.deferredStartupPromptText).toBeUndefined();
		const configuration = JSON.parse(readFileSync(join(homedir(), ".kiro/agents/kanban.json"), "utf8")) as {
			prompt: string;
		};
		expect(configuration.prompt.includes("Do not modify files")).toBe(startInPlanMode);
	});

	it("writes Kiro agent hooks and uses a Kanban-managed soft planning prompt", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-kiro-1",
			agentId: "kiro",
			binary: "kiro-cli",
			args: ["chat"],
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			cwd: "/tmp",
			prompt: "Investigate deployment drift",
			startInPlanMode: true,
			workspaceId: "workspace-1",
		});

		expect(launch.env.KANBAN_HOOK_TASK_ID).toBe("task-kiro-1");
		expect(launch.env.KANBAN_HOOK_WORKSPACE_ID).toBe("workspace-1");
		expect(launch.args).toContain("--agent");
		expect(launch.args[launch.args.indexOf("--agent") + 1]).toBe("kanban");
		expect(launch.args).toContain("--trust-all-tools");
		const initialPrompt = launch.args.at(-1) ?? "";
		expect(initialPrompt).toContain("Do not modify files");
		expect(initialPrompt).toContain("Task:\nInvestigate deployment drift");

		const configPath = join(homedir(), ".kiro", "agents", "kanban.json");
		const config = JSON.parse(readFileSync(configPath, "utf8")) as {
			tools?: string[];
			hooks?: Record<string, Array<{ command?: string }>>;
		};
		expect(config.tools).toEqual(["*"]);
		expect(config.hooks?.agentSpawn?.[0]?.command).toContain("agent_conversation_session_identity_observed");
		expect(config.hooks?.userPromptSubmit?.[0]?.command).toContain("to_in_progress");
		expect(config.hooks?.preToolUse?.[0]?.command).toContain("activity");
		expect(config.hooks?.preToolUse?.[1]?.command).toContain("to_in_progress");
		expect(config.hooks?.postToolUse?.[0]?.command).toContain("activity");
		expect(config.hooks?.stop?.[0]?.command).toContain("to_review");
		expect(config.hooks?.stop?.[0]?.command).toContain("Waiting for review");
	});

	it("materializes task images for CLI prompts", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-images",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "Inspect the attached design",
			images: [
				{
					id: "img-1",
					data: Buffer.from("hello").toString("base64"),
					mimeType: "image/png",
					name: "diagram.png",
				},
			],
		});

		const initialPrompt = launch.args.at(-1) ?? "";
		expect(initialPrompt).toContain("Attached reference images:");
		expect(initialPrompt).toContain("Task:\nInspect the attached design");

		const imagePathMatch = initialPrompt.match(/1\. (.+?) \(diagram\.png\)/);
		expect(imagePathMatch?.[1]).toBeDefined();
		const imagePath = imagePathMatch?.[1] ?? "";
		expect(existsSync(imagePath)).toBe(true);
		expect(readFileSync(imagePath).toString("utf8")).toBe("hello");
		// 启动首发的接受核验拿实际交给 agent 的正文（含图片路径前缀）与原生转录比对，而不是用户填写的原文。
		expect(launch.startupPromptTextAsHandedToAgent).toContain("Attached reference images:");
		expect(launch.startupPromptTextAsHandedToAgent).toContain(imagePath);
	});

	it("defers Codex plan-mode startup input until startup UI is ready", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-plan",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "Audit the deployment pipeline",
			startInPlanMode: true,
		});

		expect(launch.args).not.toContain("Audit the deployment pipeline");
		expect(launch.deferredStartupPromptText).toBe("/plan Audit the deployment pipeline");
	});

	it("defers a bare /plan command when Codex plan mode has no prompt text", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-plan-empty",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
			startInPlanMode: true,
		});

		expect(launch.deferredStartupPromptText).toBe("/plan");
		expect(launch.deferredStartupPromptText).not.toContain("/plan ");
	});

	it.each(["user_requested_agent_session_restart", "agent_session_transport_channel_switch"] as const)(
		"Codex 恢复标记 %s 不重发原任务或残留 Plan 命令",
		async (resumeFlag) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-codex-plan-restoration",
				agentId: "codex",
				args: [],
				cwd: "/tmp",
				prompt: "不应重发的原始任务",
				startInPlanMode: true,
				priorAgentConversationResumption: { resumptionCause: resumeFlag },
				workspaceId: "workspace-1",
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: "codex",
					sourceSessionId: "11111111-2222-3333-4444-555555555555",
					sourceSessionReuseMode: "resume_existing_session",
				},
			});
			expect(launch.deferredStartupPromptText).toBeUndefined();
			expect(launch.args).not.toContain("不应重发的原始任务");
			expect(launch.args).not.toContain("--last");
			expect(launch.args).toContain("11111111-2222-3333-4444-555555555555");
		},
	);

	it.each(["resume_existing_session", "fork_existing_session"] as const)(
		"Codex 从历史 %s 播种的新任务仍提交新的 Plan 文本",
		async (sourceSessionReuseMode) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-codex-plan-seeding",
				agentId: "codex",
				args: [],
				cwd: "/tmp",
				prompt: "新的任务\n保留换行",
				startInPlanMode: true,
				workspaceId: "workspace-1",
				taskAgentSessionInitialization: {
					sourceAgentId: "codex",
					sourceSessionId: "11111111-2222-3333-4444-555555555555",
					sourceSessionReuseMode,
				},
			});
			expect(launch.deferredStartupPromptText).toBe("/plan 新的任务\n保留换行");
			expect(launch.resumesPriorAgentConversation).toBe(true);
			expect(launch.env.KANBAN_HOOK_WORKSPACE_ID).toBe("workspace-1");
		},
	);

	it("adds resume flags for each agent", async () => {
		setupTempHome();

		const codexLaunch = await prepareAgentLaunch({
			taskId: "task-codex",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});
		expect(codexLaunch.args).toEqual(expect.arrayContaining(["resume", "--last"]));

		const claudeLaunch = await prepareAgentLaunch({
			taskId: "task-claude",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});
		expect(claudeLaunch.args).toContain("--continue");

		const geminiLaunch = await prepareAgentLaunch({
			taskId: "task-gemini",
			agentId: "gemini",
			binary: "gemini",
			args: [],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});
		expect(geminiLaunch.args).toEqual(expect.arrayContaining(["--resume", "latest"]));

		const opencodeLaunch = await prepareAgentLaunch({
			taskId: "task-opencode",
			agentId: "opencode",
			binary: "opencode",
			args: [],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});
		expect(opencodeLaunch.args).toContain("--continue");

		const droidLaunch = await prepareAgentLaunch({
			taskId: "task-droid",
			agentId: "droid",
			binary: "droid",
			args: [],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});
		expect(droidLaunch.args).toContain("--resume");

		const kiroLaunch = await prepareAgentLaunch({
			taskId: "task-kiro",
			agentId: "kiro",
			binary: "kiro-cli",
			args: ["chat"],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});
		expect(kiroLaunch.args).toContain("--resume");
	});

	// 合并前这四个 adapter 只认 resumeFromTrash：收到「不带恢复效果」的续跑（通道切换、durable 恢复、
	// 自动续跑等）会以空 prompt 全新开局，静默丢掉整段对话。现在 adapter 只看字段是否存在。
	it.each([
		{ agentId: "gemini" as const, binary: "gemini", args: [] as string[], expected: ["--resume", "latest"] },
		{ agentId: "opencode" as const, binary: "opencode", args: [] as string[], expected: ["--continue"] },
		{ agentId: "droid" as const, binary: "droid", args: [] as string[], expected: ["--resume"] },
		{ agentId: "kiro" as const, binary: "kiro-cli", args: ["chat"], expected: ["--resume"] },
	])("$agentId 对不带恢复效果的续跑成因同样续跑", async ({ agentId, binary, args, expected }) => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: `task-${agentId}-durable-resume`,
			agentId,
			binary,
			args,
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "durable_task_conversation_session_resume" },
		});
		expect(launch.args).toEqual(expect.arrayContaining(expected));
	});

	// Plan 起步只属于首次启动：已退出 plan 的会话被回收后唤醒，原启动请求里的 startInPlanMode 不能把它按回 plan。
	it("gemini / opencode 续跑既有对话时不重放 Plan 起步", async () => {
		setupTempHome();
		const resumption = { resumptionCause: "programmatic_task_message_delivery_wake" as const };
		const gemini = await prepareAgentLaunch({
			taskId: "task-gemini-plan-resume",
			agentId: "gemini",
			binary: "gemini",
			args: [],
			cwd: "/tmp",
			prompt: "",
			startInPlanMode: true,
			priorAgentConversationResumption: resumption,
		});
		expect(gemini.args).not.toContain("--approval-mode=plan");
		const opencode = await prepareAgentLaunch({
			taskId: "task-opencode-plan-resume",
			agentId: "opencode",
			binary: "opencode",
			args: [],
			cwd: "/tmp",
			prompt: "",
			startInPlanMode: true,
			priorAgentConversationResumption: resumption,
		});
		expect(opencode.args).not.toContain("plan");
		expect(opencode.env.OPENCODE_EXPERIMENTAL_PLAN_MODE).toBeUndefined();
		const freshGemini = await prepareAgentLaunch({
			taskId: "task-gemini-plan-fresh",
			agentId: "gemini",
			binary: "gemini",
			args: [],
			cwd: "/tmp",
			prompt: "",
			startInPlanMode: true,
		});
		expect(freshGemini.args).toContain("--approval-mode=plan");
	});

	it("places Codex hook config before the resume subcommand", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-resume-hooks",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			workspaceId: "workspace-1",
		});

		const resumeIndex = launch.args.indexOf("resume");
		expect(resumeIndex).toBeGreaterThan(0);
		for (const key of [
			"features.hooks",
			"hooks.state",
			"hooks.UserPromptSubmit",
			"hooks.Stop",
			"hooks.PermissionRequest",
			"hooks.PreToolUse",
			"hooks.PostToolUse",
			"hooks.PostCompact",
		]) {
			const configIndex = launch.args.findIndex((arg) => arg.startsWith(`${key}=`));
			expect(configIndex).toBeGreaterThan(-1);
			expect(configIndex).toBeLessThan(resumeIndex);
		}
	});

	it("applies the bypass permission tier to every harness that can express it", async () => {
		setupTempHome();

		const bypassFlagByAgentId: ReadonlyArray<{
			agentId: RuntimeAgentId;
			binary: string;
			args: string[];
			flag: string;
		}> = [
			{ agentId: "claude", binary: "claude", args: [], flag: "--dangerously-skip-permissions" },
			{ agentId: "codex", binary: "codex", args: [], flag: "--dangerously-bypass-approvals-and-sandbox" },
			{ agentId: "gemini", binary: "gemini", args: [], flag: "--yolo" },
			{ agentId: "kiro", binary: "kiro-cli", args: ["chat"], flag: "--trust-all-tools" },
			{ agentId: "kimi", binary: "kimi", args: [], flag: "--auto" },
			{ agentId: "cursor", binary: "cursor-agent", args: [], flag: "--force" },
		];

		for (const { agentId, binary, args, flag } of bypassFlagByAgentId) {
			const launch = await prepareAgentLaunch({
				taskId: `task-${agentId}-bypass`,
				agentId,
				binary,
				args: [...args],
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				cwd: "/tmp",
				prompt: "",
			});
			expect(launch.args, `${agentId} should receive ${flag}`).toContain(flag);
		}
	});

	it("显式纯命令行权限保留各 harness 既有规则，Codex 任务受限档覆盖全局放行", async () => {
		setupTempHome();

		const explicitFlagByAgentId: ReadonlyArray<{
			agentId: RuntimeAgentId;
			binary: string;
			args: string[];
			flag: string;
		}> = [
			{
				agentId: "claude",
				binary: "claude",
				args: ["--dangerously-skip-permissions"],
				flag: "--dangerously-skip-permissions",
			},
			{ agentId: "gemini", binary: "gemini", args: ["--yolo"], flag: "--yolo" },
			{ agentId: "kiro", binary: "kiro-cli", args: ["chat", "--trust-all-tools"], flag: "--trust-all-tools" },
		];

		for (const { agentId, binary, args, flag } of explicitFlagByAgentId) {
			const launch = await prepareAgentLaunch({
				taskId: `task-${agentId}-ask`,
				agentId,
				binary,
				args: [...args],
				taskAgentPermissionMode: "ask_for_every_tool_use",
				cwd: "/tmp",
				prompt: "",
			});
			expect(launch.args, `${agentId} should keep an explicitly provided ${flag}`).toContain(flag);
		}

		// 没有显式旗标时，ask 档不得自行添加任何放行旗标。
		const claudeLaunch = await prepareAgentLaunch({
			taskId: "task-claude-ask-clean",
			agentId: "claude",
			binary: "claude",
			args: [],
			taskAgentPermissionMode: "ask_for_every_tool_use",
			cwd: "/tmp",
			prompt: "",
		});
		expect(claudeLaunch.args).not.toContain("--dangerously-skip-permissions");
		expect(claudeLaunch.args).not.toContain("--permission-mode");

		// 任务权限优先于全局启动参数。受限档在原生沙箱外操作时询问。
		const codexAskLaunch = await prepareAgentLaunch({
			taskId: "task-codex-ask-clean",
			agentId: "codex",
			binary: "codex",
			args: ["--dangerously-bypass-approvals-and-sandbox", "--approve-for-me"],
			taskAgentPermissionMode: "ask_for_every_tool_use",
			cwd: "/tmp",
			prompt: "",
		});
		expect(codexAskLaunch.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
		expect(codexAskLaunch.args).toContain("--ask-for-approval");
		expect(codexAskLaunch.args).toContain("on-request");
		expect(codexAskLaunch.args).toContain("read-only");
		expect(codexAskLaunch.args).not.toContain("--approve-for-me");
		expect(codexAskLaunch.args).toContain('approvals_reviewer="user"');
	});

	it("expresses the middle tier natively where supported and degrades to ask elsewhere", async () => {
		setupTempHome();

		const claudeLaunch = await prepareAgentLaunch({
			taskId: "task-claude-accept-edits",
			agentId: "claude",
			binary: "claude",
			args: [],
			taskAgentPermissionMode: "auto_approve_file_edits_only",
			cwd: "/tmp",
			prompt: "",
		});
		expect(claudeLaunch.args).toContain("--permission-mode");
		expect(claudeLaunch.args).toContain("acceptEdits");
		expect(claudeLaunch.args).not.toContain("--dangerously-skip-permissions");

		// Codex 无法原生表达中间档，使用只读沙箱和沙箱外审批。
		const codexLaunch = await prepareAgentLaunch({
			taskId: "task-codex-accept-edits",
			agentId: "codex",
			binary: "codex",
			args: [],
			taskAgentPermissionMode: "auto_approve_file_edits_only",
			cwd: "/tmp",
			prompt: "",
		});
		expect(codexLaunch.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
		expect(codexLaunch.args).toContain("--ask-for-approval");
		expect(codexLaunch.args).toContain("on-request");
		expect(codexLaunch.args).toContain("read-only");

		// cursor / kimi 无法表达中间档：必须保守降级到 ask，绝不回落成全放行。
		for (const { agentId, binary, forbiddenFlag } of [
			{ agentId: "cursor", binary: "cursor-agent", forbiddenFlag: "--force" },
			{ agentId: "kimi", binary: "kimi", forbiddenFlag: "--auto" },
		] as const) {
			const launch = await prepareAgentLaunch({
				taskId: `task-${agentId}-accept-edits`,
				agentId,
				binary,
				args: [],
				taskAgentPermissionMode: "auto_approve_file_edits_only",
				cwd: "/tmp",
				prompt: "",
			});
			expect(launch.args, `${agentId} must not silently widen to full bypass`).not.toContain(forbiddenFlag);
		}
	});

	// 用户拍板的正交约束：plan 起步只决定「开局先只读规划」，不得剥夺所选放权档。
	it("keeps plan-mode start orthogonal to the permission tier", async () => {
		setupTempHome();

		const claudePlanBypass = await prepareAgentLaunch({
			taskId: "task-claude-plan-bypass",
			agentId: "claude",
			binary: "claude",
			args: [],
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			cwd: "/tmp",
			prompt: "",
		});
		// 开局只读，但预授权本会话后续可切到 bypass。
		expect(claudePlanBypass.args).toContain("--permission-mode");
		expect(claudePlanBypass.args).toContain("plan");
		expect(claudePlanBypass.args).toContain("--allow-dangerously-skip-permissions");
		expect(claudePlanBypass.args).not.toContain("--dangerously-skip-permissions");
		// --permission-mode 只能出现一次，否则两个分支各推一个会互相打架。
		expect(claudePlanBypass.args.filter((arg) => arg === "--permission-mode")).toHaveLength(1);

		const claudePlanAsk = await prepareAgentLaunch({
			taskId: "task-claude-plan-ask",
			agentId: "claude",
			binary: "claude",
			args: [],
			startInPlanMode: true,
			taskAgentPermissionMode: "ask_for_every_tool_use",
			cwd: "/tmp",
			prompt: "",
		});
		// ask 档没选 bypass，就不该预授权升档。
		expect(claudePlanAsk.args).not.toContain("--allow-dangerously-skip-permissions");

		// cursor 的 --plan 与 --force 是独立旗标，实测可并存，故两者都要在。
		const cursorPlanBypass = await prepareAgentLaunch({
			taskId: "task-cursor-plan-bypass",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			cwd: "/tmp",
			prompt: "",
		});
		expect(cursorPlanBypass.args).toContain("--plan");
		expect(cursorPlanBypass.args).toContain("--force");

		// kimi 同理：--plan 与 --auto 各自独立。
		const kimiPlanBypass = await prepareAgentLaunch({
			taskId: "task-kimi-plan-bypass",
			agentId: "kimi",
			binary: "kimi",
			args: [],
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			cwd: "/tmp",
			prompt: "",
		});
		expect(kimiPlanBypass.args).toContain("--plan");
		expect(kimiPlanBypass.args).toContain("--auto");
	});

	// 续跑不重放「plan 起步」，但会话死前若仍停在**没批准**的 plan 里，必须按转录恢复：否则卡片的
	// `--dangerously-skip-permissions` 会让它直接跳出 plan 开工（09-14 ～ 10-12 实测 18 次，4 次没出计划就改了代码）。
	describe("resuming a Claude conversation keeps an unapproved plan mode", () => {
		const RESUMED_CLAUDE_SESSION_ID = "cccccccc-3333-4333-8333-333333333333";

		function writeResumedClaudeTranscript(
			homeDirectoryPath: string,
			workspacePath: string,
			records: unknown[],
		): void {
			const projectDirectoryPath = join(
				homeDirectoryPath,
				".claude",
				"projects",
				realpathSync(workspacePath).replace(/[^a-zA-Z0-9]/gu, "-"),
			);
			mkdirSync(projectDirectoryPath, { recursive: true });
			writeFileSync(
				join(projectDirectoryPath, `${RESUMED_CLAUDE_SESSION_ID}.jsonl`),
				`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
				"utf8",
			);
		}

		async function prepareResumedClaudeLaunch(workspacePath: string, startInPlanMode: boolean) {
			return await prepareAgentLaunch({
				taskId: "task-claude-resume-plan-mode",
				agentId: "claude",
				binary: "claude",
				args: [],
				startInPlanMode,
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				cwd: workspacePath,
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: "claude",
					sourceSessionId: RESUMED_CLAUDE_SESSION_ID,
					sourceSessionReuseMode: "resume_existing_session",
				},
			});
		}

		it("会话死前仍在未批准的 plan 里 → 续跑回到 plan，并保留日后切 bypass 的预授权", async () => {
			const homeDirectoryPath = setupTempHome();
			const workspacePath = join(homeDirectoryPath, "worktree");
			mkdirSync(workspacePath, { recursive: true });
			writeResumedClaudeTranscript(homeDirectoryPath, workspacePath, [
				{ type: "permission-mode", permissionMode: "plan" },
				{ type: "user", permissionMode: "plan", message: { role: "user", content: "先调研" } },
			]);

			const launch = await prepareResumedClaudeLaunch(workspacePath, true);

			expect(launch.args[launch.args.indexOf("--permission-mode") + 1]).toBe("plan");
			expect(launch.args.filter((argument) => argument === "--permission-mode")).toHaveLength(1);
			expect(launch.args).toContain("--allow-dangerously-skip-permissions");
			expect(launch.args).not.toContain("--dangerously-skip-permissions");
			expect(launch.args[launch.args.indexOf("--resume") + 1]).toBe(RESUMED_CLAUDE_SESSION_ID);
		});

		it("会话是在 TUI 里手动进入 plan 的（卡片没选 plan 起步）→ 续跑同样回到 plan", async () => {
			const homeDirectoryPath = setupTempHome();
			const workspacePath = join(homeDirectoryPath, "worktree");
			mkdirSync(workspacePath, { recursive: true });
			writeResumedClaudeTranscript(homeDirectoryPath, workspacePath, [
				{ type: "permission-mode", permissionMode: "bypassPermissions" },
				{ type: "permission-mode", permissionMode: "plan" },
			]);

			const launch = await prepareResumedClaudeLaunch(workspacePath, false);

			expect(launch.args[launch.args.indexOf("--permission-mode") + 1]).toBe("plan");
			expect(launch.args).not.toContain("--dangerously-skip-permissions");
		});

		it("计划已获批、会话已离开 plan → 续跑维持卡片放权档，不把它拽回 plan", async () => {
			const homeDirectoryPath = setupTempHome();
			const workspacePath = join(homeDirectoryPath, "worktree");
			mkdirSync(workspacePath, { recursive: true });
			writeResumedClaudeTranscript(homeDirectoryPath, workspacePath, [
				{ type: "permission-mode", permissionMode: "plan" },
				{
					type: "assistant",
					message: {
						role: "assistant",
						content: [{ type: "tool_use", id: "toolu_exit", name: "ExitPlanMode", input: {} }],
					},
				},
				{
					type: "user",
					message: {
						role: "user",
						content: [
							{ type: "tool_result", tool_use_id: "toolu_exit", content: "User has approved your plan." },
						],
					},
				},
			]);

			const launch = await prepareResumedClaudeLaunch(workspacePath, true);

			expect(launch.args).toContain("--dangerously-skip-permissions");
			expect(launch.args).not.toContain("--permission-mode");
		});

		it("读不到转录（问不出结论）→ 与改动前逐字一致：续跑不带 plan、照常带卡片放权旗标", async () => {
			const homeDirectoryPath = setupTempHome();
			const workspacePath = join(homeDirectoryPath, "worktree");
			mkdirSync(workspacePath, { recursive: true });

			const launch = await prepareResumedClaudeLaunch(workspacePath, true);

			expect(launch.args).toContain("--dangerously-skip-permissions");
			expect(launch.args).not.toContain("--permission-mode");
		});
	});
});

describe("Kimi 原生权限参数与任务权限档位", () => {
	it.each([
		{ managed: true, shouldAutoTrustWorkspaceDirectory: undefined, explicitTrust: undefined, expectedTrust: "1" },
		{
			managed: false,
			shouldAutoTrustWorkspaceDirectory: undefined,
			explicitTrust: undefined,
			expectedTrust: undefined,
		},
		{ managed: true, shouldAutoTrustWorkspaceDirectory: undefined, explicitTrust: "0", expectedTrust: undefined },
		{ managed: false, shouldAutoTrustWorkspaceDirectory: true, explicitTrust: undefined, expectedTrust: "1" },
		{ managed: false, shouldAutoTrustWorkspaceDirectory: true, explicitTrust: "0", expectedTrust: undefined },
		{ managed: true, shouldAutoTrustWorkspaceDirectory: false, explicitTrust: undefined, expectedTrust: undefined },
	])(
		"按统一 Workspace Trust 策略声明 Kimi 进程级信任 ($managed / $shouldAutoTrustWorkspaceDirectory / $explicitTrust)",
		async (testCase) => {
			const home = setupTempHome();
			vi.stubEnv("KIMI_CODE_TRUST_WORKSPACE", undefined);
			const launch = await prepareAgentLaunch({
				taskId: "kimi-owned-worktree-trust",
				agentId: "kimi",
				args: ["--model", "isolated-model"],
				cwd: testCase.managed ? join(home, ".cline", "worktrees", "isolated-task", "repository") : "/user-project",
				prompt: "",
				shouldAutoTrustWorkspaceDirectory: testCase.shouldAutoTrustWorkspaceDirectory,
				env: { KIMI_CODE_TRUST_WORKSPACE: testCase.explicitTrust },
			});
			expect(launch.env.KIMI_CODE_TRUST_WORKSPACE).toBe(testCase.expectedTrust);
		},
	);

	it("catalog 的自主权限参数使用 Never Ask", () => {
		expect(RUNTIME_AGENT_CATALOG.find(({ id }) => id === "kimi")?.autonomousArgs).toEqual(["--auto"]);
	});

	it.each([false, true])("Bypass 使用 Never Ask，Plan 起步为 %s", async (startInPlanMode) => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-bypass-native-permission-mode",
			agentId: "kimi",
			args: ["--model", "isolated-model"],
			cwd: "/isolated-working-directory",
			prompt: "任务文本",
			startInPlanMode,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
		});
		expect(launch.args).toEqual(["--model", "isolated-model", "--auto", ...(startInPlanMode ? ["--plan"] : [])]);
	});

	it.each(["--auto", "--yolo", "-y", "--yes", "--auto-approve"])(
		"显式权限参数 %s 保持优先且不追加互斥权限参数",
		async (permissionArgument) => {
			setupTempHome();
			const args = ["--model", "isolated-model", permissionArgument];
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-explicit-native-permission-mode",
				agentId: "kimi",
				args,
				cwd: "/isolated-working-directory",
				prompt: "",
				taskAgentPermissionMode: "bypass_all_permission_prompts",
			});
			expect(launch.args).toEqual(args);
		},
	);

	it.each(["ask_for_every_tool_use", "auto_approve_file_edits_only"] as const)(
		"%s 不自动注入放权参数",
		async (taskAgentPermissionMode) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-conservative-native-permission-mode",
				agentId: "kimi",
				args: ["--model", "isolated-model"],
				cwd: "/isolated-working-directory",
				prompt: "",
				taskAgentPermissionMode,
			});
			expect(launch.args).toEqual(["--model", "isolated-model"]);
		},
	);

	it.each(["--auto", "--yolo", "-y", "--yes", "--auto-approve"])(
		"已绑定的原生恢复保留显式权限参数 %s",
		async (permissionArgument) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-bound-resume-explicit-native-permission-mode",
				agentId: "kimi",
				args: [permissionArgument],
				cwd: "/isolated-working-directory",
				prompt: "不得重发任务文本",
				startInPlanMode: true,
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: "kimi",
					sourceSessionId: "session-task-bound",
					sourceSessionReuseMode: "resume_existing_session",
				},
			});
			expect(launch.args).toEqual([permissionArgument, "--session", "session-task-bound"]);
			expect(launch.deferredStartupPromptText).toBeUndefined();
		},
	);

	it.each(["--auto", "--yolo", "-y", "--yes", "--auto-approve"])(
		"选项值及终止符后的 %s 不被当成显式权限参数",
		async (permissionLiteral) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-native-permission-option-value-boundaries",
				agentId: "kimi",
				args: ["--model", permissionLiteral, "--", permissionLiteral],
				cwd: "/isolated-working-directory",
				prompt: "",
				taskAgentPermissionMode: "bypass_all_permission_prompts",
			});
			expect(launch.args).toEqual(["--model", permissionLiteral, "--auto", "--", permissionLiteral]);
		},
	);
});

describe("kimiAdapter model selection", () => {
	it("passes an explicit Kimi model override through to the CLI", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-explicit-model",
			agentId: "kimi",
			binary: "kimi",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Implement the feature",
			terminalAgentModelOverrideSettings: { agentId: "kimi", modelId: "kimi-code/k3-256k" },
		});

		const modelIndex = launch.args.indexOf("--model");
		expect(modelIndex).toBeGreaterThan(-1);
		expect(launch.args[modelIndex + 1]).toBe("kimi-code/k3-256k");
	});

	it("未指定模型的新会话固定使用本次目录解析出的最新稳定模型", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-default-model",
			agentId: "kimi",
			binary: "kimi",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Implement the feature",
			terminalAgentModelOverrideSettings: undefined,
		});

		expect(launch.args[launch.args.indexOf("--model") + 1]).toBe(KIMI_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL);
	});

	it("ignores a model override that belongs to a different agent", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-foreign-model-override",
			agentId: "kimi",
			binary: "kimi",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Implement the feature",
			terminalAgentModelOverrideSettings: { agentId: "cursor", modelId: "cursor-grok-4.6-high" },
		});

		expect(launch.args[launch.args.indexOf("--model") + 1]).toBe(KIMI_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL);
	});

	it.each([
		["--model", "kimi-code/k3"],
		["--model=kimi-code/k3"],
		["-m", "kimi-code/k3"],
		["-mkimi-code/k3"],
		["-ym", "kimi-code/k3"],
		["-ymkimi-code/k3"],
		["--continue"],
		["-c"],
		["-yc"],
		["--session", "session-existing"],
		["--session=session-existing"],
		["-S", "session-existing"],
		["-Ssession-existing"],
		["--resume", "session-existing"],
		["--resume=session-existing"],
		["-r", "session-existing"],
		["-rsession-existing"],
		["-yrsession-existing"],
	])("显式模型或原生恢复参数 %j 不触发自动选模", async (...args) => {
		setupTempHome();
		const previousCallCount = vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls.length;
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-native-argument-preserved",
			agentId: "kimi",
			args,
			cwd: "/tmp/repo",
			prompt: "继续任务",
		});
		expect(launch.args).toEqual(expect.arrayContaining(args));
		expect(vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls).toHaveLength(previousCallCount);
	});

	it.each([["--resume", "session-existing"], ["-r", "session-existing"], ["-yc"], ["-yrsession-existing"]])(
		"原生恢复参数 %j 不重发首发文本或 Plan，并保留权限档位",
		async (...args) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-native-resume-startup-semantics",
				agentId: "kimi",
				args,
				cwd: "/tmp/repo",
				prompt: "不得重发任务文本",
				startInPlanMode: true,
				taskAgentPermissionMode: "bypass_all_permission_prompts",
			});
			expect(launch.args).toEqual(args[0].startsWith("-y") ? args : [...args, "--auto"]);
			expect(launch.resumesPriorAgentConversation).toBe(true);
			expect(launch.deferredStartupPromptText).toBeUndefined();
		},
	);

	it.each([["-ym", "kimi-code/k3"], ["-ymkimi-code/k3"]])(
		"合并模型参数 %j 的新会话保留首发文本与 Plan",
		async (...args) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-combined-model-startup-semantics",
				agentId: "kimi",
				args,
				cwd: "/tmp/repo",
				prompt: "新任务首发文本",
				startInPlanMode: true,
				taskAgentPermissionMode: "bypass_all_permission_prompts",
			});
			expect(launch.args).toEqual([...args, "--plan"]);
			expect(launch.resumesPriorAgentConversation).toBe(false);
			expect(launch.deferredStartupPromptText).toContain("新任务首发文本");
		},
	);

	it.each([
		["--prompt", "--resume"],
		["--prompt", "--model"],
		["-p", "-yc"],
		["-p", "-ymkimi-code/k3"],
		["--skills-dir", "--session"],
		["--add-dir", "-Sworkspace"],
		["--agent", "--continue"],
		["--agent-file", "--model"],
		["--output-format", "-mtext"],
		["--model", "--continue"],
		["-m", "-yc"],
	])("Kimi %s 的值 %s 不会被当成模型或恢复旗标", async (optionName, optionValue) => {
		setupTempHome();
		const previousCallCount = vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls.length;
		const hasExplicitModelArgument = optionName === "--model" || optionName === "-m";
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-option-value-boundary",
			agentId: "kimi",
			args: [optionName, optionValue],
			cwd: "/tmp/repo",
			prompt: "新任务首发文本",
			startInPlanMode: true,
			taskAgentPermissionMode: "ask_for_every_tool_use",
		});
		expect(launch.args.slice(0, 2)).toEqual([optionName, optionValue]);
		expect(launch.resumesPriorAgentConversation).toBe(false);
		expect(launch.deferredStartupPromptText).toContain("新任务首发文本");
		expect(launch.args).toContain("--plan");
		expect(vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls).toHaveLength(
			previousCallCount + (hasExplicitModelArgument ? 0 : 1),
		);
	});

	it.each([
		{ args: ["-mkimi-code/old"], preserved: [] },
		{ args: ["-m=kimi-code/old"], preserved: [] },
		{ args: ["--model=kimi-code/old"], preserved: [] },
		{ args: ["-ymkimi-code/old"], preserved: ["-y"] },
		{ args: ["-ym", "kimi-code/old"], preserved: ["-y"] },
		{ args: ["--prompt", "--model", "-ymkimi-code/old"], preserved: ["--prompt", "--model", "-y"] },
		{ args: ["-yp--model", "-mkimi-code/old"], preserved: ["-y", "-p", "--model"] },
		{ args: ["--add-dir", "--model", "-mkimi-code/old"], preserved: ["--add-dir", "--model"] },
	])("任务级模型覆盖移除 compact 模型参数并保留其余参数值 ($args)", async ({ args, preserved }) => {
		setupTempHome();
		const previousCallCount = vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls.length;
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-model-override-argument-precedence",
			agentId: "kimi",
			args,
			cwd: "/tmp/repo",
			prompt: "任务",
			taskAgentPermissionMode: "ask_for_every_tool_use",
			terminalAgentModelOverrideSettings: { agentId: "kimi", modelId: "kimi-code/task-selected" },
		});
		expect(launch.args).toEqual([...preserved, "--model", "kimi-code/task-selected"]);
		expect(vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls).toHaveLength(previousCallCount);
	});

	it.each([
		{ args: ["--resume", "old-native-id"], preserved: [] },
		{ args: ["--resume=old-native-id"], preserved: [] },
		{ args: ["-r", "old-native-id"], preserved: [] },
		{ args: ["-rold-native-id"], preserved: [] },
		{ args: ["-yc"], preserved: ["-y"] },
		{ args: ["-yrold-native-id"], preserved: ["-y"] },
		{ args: ["-ycr", "old-native-id", "--prompt", "旧首发文本", "--plan"], preserved: ["-y"] },
		{
			args: [
				"--resume",
				"old-native-id",
				"-rother-native-id",
				"-yc",
				"--session=third-native-id",
				"-Sfourth-native-id",
			],
			preserved: ["-y"],
		},
	])("已绑定 Kimi 身份压过恢复别名及合并短参数 ($args)", async ({ args, preserved }) => {
		setupTempHome();
		const previousCallCount = vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls.length;
		const nativeSessionId = "session-task-bound";
		const literalOptionValues = ["--skills-dir", "--resume", "--model", "--continue", "--add-dir", "-yc"];
		const launch = await prepareAgentLaunch({
			taskId: "task-kimi-bound-session-argument-precedence",
			agentId: "kimi",
			args: [...args, ...literalOptionValues],
			cwd: "/tmp/repo",
			prompt: "不得重发任务文本",
			startInPlanMode: true,
			taskAgentPermissionMode: "ask_for_every_tool_use",
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "kimi",
				sourceSessionId: nativeSessionId,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(launch.args).toEqual([...preserved, ...literalOptionValues, "--session", nativeSessionId]);
		expect(launch.resumesPriorAgentConversation).toBe(true);
		expect(launch.deferredStartupPromptText).toBeUndefined();
		expect(vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls).toHaveLength(previousCallCount);
	});

	it.each(["user_requested_agent_session_restart", "agent_session_transport_channel_switch"] as const)(
		"%s 恢复保留原模型并跳过刷新",
		async (resumeFlag) => {
			setupTempHome();
			const previousCallCount = vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls.length;
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-resume-model-preserved",
				agentId: "kimi",
				args: [],
				cwd: "/tmp/repo",
				prompt: "继续任务",
				priorAgentConversationResumption: { resumptionCause: resumeFlag },
			});
			expect(launch.args).not.toContain("--model");
			expect(launch.args).toContain("--continue");
			expect(vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls).toHaveLength(previousCallCount);
		},
	);

	describe("Kimi 终止符边界", () => {
		it.each([
			{
				args: ["--"],
				taskModelId: null,
				defaultModelResolutionCount: 1,
				expectedArgs: ["--model", KIMI_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL, "--auto", "--plan", "--"],
			},
			{
				args: ["--model", "kimi-code/explicit", "--"],
				taskModelId: null,
				defaultModelResolutionCount: 0,
				expectedArgs: ["--model", "kimi-code/explicit", "--auto", "--plan", "--"],
			},
			{
				args: ["-ymkimi-code/old", "--"],
				taskModelId: "kimi-code/task-selected",
				defaultModelResolutionCount: 0,
				expectedArgs: ["-y", "--model", "kimi-code/task-selected", "--plan", "--"],
			},
			{
				args: ["--prompt", "--"],
				taskModelId: null,
				defaultModelResolutionCount: 1,
				expectedArgs: [
					"--prompt",
					"--",
					"--model",
					KIMI_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL,
					"--auto",
					"--plan",
				],
			},
			{
				args: ["--add-dir", "--", "--"],
				taskModelId: null,
				defaultModelResolutionCount: 1,
				expectedArgs: [
					"--add-dir",
					"--",
					"--model",
					KIMI_LAUNCH_DEFAULT_MODEL_ID_PROBE_SENTINEL,
					"--auto",
					"--plan",
					"--",
				],
			},
			{
				args: ["--model", "--"],
				taskModelId: null,
				defaultModelResolutionCount: 0,
				expectedArgs: ["--model", "--", "--auto", "--plan"],
			},
		])(
			"模型、权限与 Plan 选项位于真正终止符之前 ($args)",
			async ({ args, taskModelId, defaultModelResolutionCount, expectedArgs }) => {
				setupTempHome();
				const previousCallCount = vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls.length;
				const launch = await prepareAgentLaunch({
					taskId: "task-kimi-option-insertion-before-argument-terminator",
					agentId: "kimi",
					args,
					cwd: "/tmp/repo",
					prompt: "新任务首发文本",
					startInPlanMode: true,
					taskAgentPermissionMode: "bypass_all_permission_prompts",
					terminalAgentModelOverrideSettings: taskModelId ? { agentId: "kimi", modelId: taskModelId } : undefined,
				});
				expect(launch.args).toEqual(expectedArgs);
				expect(launch.resumesPriorAgentConversation).toBe(false);
				expect(launch.deferredStartupPromptText).toContain("新任务首发文本");
				expect(vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls).toHaveLength(
					previousCallCount + defaultModelResolutionCount,
				);
			},
		);

		it.each(["user_requested_agent_session_restart", "agent_session_transport_channel_switch"] as const)(
			"%s 的 continue 与权限选项也位于真正终止符之前",
			async (resumeFlag) => {
				setupTempHome();
				const previousCallCount = vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls.length;
				const launch = await prepareAgentLaunch({
					taskId: "task-kimi-resume-option-insertion-before-argument-terminator",
					agentId: "kimi",
					args: ["--"],
					cwd: "/tmp/repo",
					prompt: "不得重发任务文本",
					startInPlanMode: true,
					taskAgentPermissionMode: "bypass_all_permission_prompts",
					priorAgentConversationResumption: { resumptionCause: resumeFlag },
				});
				expect(launch.args).toEqual(["--auto", "--continue", "--"]);
				expect(launch.resumesPriorAgentConversation).toBe(true);
				expect(launch.deferredStartupPromptText).toBeUndefined();
				expect(vi.mocked(resolveKimiLaunchDefaultModelId).mock.calls).toHaveLength(previousCallCount);
			},
		);

		it("已绑定恢复保留值中的字面量终止符，并移除 prompt 的对应值", async () => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "task-kimi-bound-resume-literal-argument-terminator-values",
				agentId: "kimi",
				args: ["--skills-dir", "--", "--model", "--", "--prompt", "--"],
				cwd: "/tmp/repo",
				prompt: "不得重发任务文本",
				startInPlanMode: true,
				taskAgentPermissionMode: "ask_for_every_tool_use",
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: "kimi",
					sourceSessionId: "session-task-bound",
					sourceSessionReuseMode: "resume_existing_session",
				},
			});
			expect(launch.args).toEqual(["--skills-dir", "--", "--model", "--", "--session", "session-task-bound"]);
			expect(launch.resumesPriorAgentConversation).toBe(true);
			expect(launch.deferredStartupPromptText).toBeUndefined();
		});
	});

	it("刷新失败阻断新会话，不继承旧默认模型", async () => {
		setupTempHome();
		vi.mocked(resolveKimiLaunchDefaultModelId).mockRejectedValueOnce(new Error("Kimi 官方目录刷新失败"));
		await expect(
			prepareAgentLaunch({
				taskId: "task-kimi-refresh-fails",
				agentId: "kimi",
				args: [],
				cwd: "/tmp/repo",
				prompt: "任务",
			}),
		).rejects.toThrow("Kimi 官方目录刷新失败");
	});
});

// resumesPriorAgentConversation 是 session-manager 武装 resume substantive guard 的唯一依据：
// 续跑启动会把整段旧 transcript 重播进新 TUI，那不是「agent 刚刚响应」，不得刷新卡片时间戳。
// 反过来，全新启动必须为 false，否则真实新产出会被误冻住。
describe("prepareAgentLaunch resumesPriorAgentConversation", () => {
	it("marks a Claude --resume launch as resuming a prior conversation", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-resume-flag",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: "11111111-2222-3333-4444-555555555555",
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		expect(launch.args).toContain("--resume");
		expect(launch.resumesPriorAgentConversation).toBe(true);
	});

	it("marks a Claude fork-latest launch as resuming a prior conversation", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-fork-latest-flag",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Explain this module",
			forkLatestWorkingDirectorySession: true,
		});

		expect(launch.args).toContain("--fork-session");
		expect(launch.resumesPriorAgentConversation).toBe(true);
	});

	it("marks a Codex fork launch as resuming a prior conversation", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-codex-fork-flag",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "Explain this module",
			forkLatestWorkingDirectorySession: true,
		});

		expect(launch.resumesPriorAgentConversation).toBe(true);
	});

	it("marks a Cursor --resume launch as resuming a prior conversation", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-cursor-resume-flag",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			taskAgentSessionInitialization: {
				sourceAgentId: "cursor",
				sourceSessionId: "cursor-prior-session",
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		expect(launch.args).toContain("--resume");
		expect(launch.resumesPriorAgentConversation).toBe(true);
	});

	it("does not mark a brand new launch as resuming a prior conversation", async () => {
		setupTempHome();
		for (const agentId of ["claude", "codex", "cursor"] as const) {
			const launch = await prepareAgentLaunch({
				taskId: `task-${agentId}-fresh-flag`,
				agentId,
				binary: agentId === "cursor" ? "cursor-agent" : agentId,
				args: [],
				cwd: "/tmp",
				prompt: "Implement the task",
			});
			expect(launch.resumesPriorAgentConversation ?? false).toBe(false);
		}
	});

	// 回归护栏：生产任务会话恒带 workspaceId（→ resolveHookContext 非空 → 走各 adapter 的 hooks
	// 配置路径）。上面不带 workspaceId 的用例覆盖不到那条路径，历史上 codexAdapter 正是因为
	// hooks 分支另有一份重复的 return 对象字面量，新增字段只补到默认分支，使生产路径静默丢字段。
	// 下面这组用例把「带 hooks 上下文」的续跑启动钉死。
	it("keeps marking resumed launches when hook wiring is active (workspaceId present)", async () => {
		setupTempHome();

		const codexForkLaunch = await prepareAgentLaunch({
			taskId: "task-codex-fork-flag-with-hooks",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "Explain this module",
			workspaceId: "workspace-1",
			forkLatestWorkingDirectorySession: true,
		});
		expect(codexForkLaunch.env.KANBAN_HOOK_WORKSPACE_ID).toBe("workspace-1");
		expect(codexForkLaunch.args).toContain("fork");
		expect(codexForkLaunch.resumesPriorAgentConversation).toBe(true);

		const codexResumeLaunch = await prepareAgentLaunch({
			taskId: "task-codex-resume-flag-with-hooks",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			workspaceId: "workspace-1",
			taskAgentSessionInitialization: {
				sourceAgentId: "codex",
				sourceSessionId: "codex-prior-session",
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(codexResumeLaunch.env.KANBAN_HOOK_WORKSPACE_ID).toBe("workspace-1");
		expect(codexResumeLaunch.args).toContain("resume");
		expect(codexResumeLaunch.resumesPriorAgentConversation).toBe(true);

		const claudeResumeLaunch = await prepareAgentLaunch({
			taskId: "task-claude-resume-flag-with-hooks",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			workspaceId: "workspace-1",
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: "11111111-2222-3333-4444-555555555555",
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(claudeResumeLaunch.env.KANBAN_HOOK_WORKSPACE_ID).toBe("workspace-1");
		expect(claudeResumeLaunch.args).toContain("--resume");
		expect(claudeResumeLaunch.resumesPriorAgentConversation).toBe(true);

		const cursorResumeLaunch = await prepareAgentLaunch({
			taskId: "task-cursor-resume-flag-with-hooks",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp",
			prompt: "Continue this work",
			workspaceId: "workspace-1",
			taskAgentSessionInitialization: {
				sourceAgentId: "cursor",
				sourceSessionId: "cursor-prior-session",
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(cursorResumeLaunch.args).toContain("--resume");
		expect(cursorResumeLaunch.resumesPriorAgentConversation).toBe(true);
	});

	it("does not mark a brand new launch as resuming when hook wiring is active", async () => {
		setupTempHome();
		for (const agentId of ["claude", "codex", "cursor"] as const) {
			const launch = await prepareAgentLaunch({
				taskId: `task-${agentId}-fresh-flag-with-hooks`,
				agentId,
				binary: agentId === "cursor" ? "cursor-agent" : agentId,
				args: [],
				cwd: "/tmp",
				prompt: "Implement the task",
				workspaceId: "workspace-1",
			});
			expect(launch.resumesPriorAgentConversation ?? false).toBe(false);
		}
	});
});

// oh-my-pi 的 PTY TUI 通道。它与 ACP 通道共用同一份 omp 磁盘会话存储，可随时互切，
// 所以这些断言不只是「参数拼对了」，还钉住了几条会让托管会话直接卡死的前提。
describe("ompAdapter", () => {
	async function prepareOmpLaunch(
		overrides: Partial<Parameters<typeof prepareAgentLaunch>[0]> = {},
	): ReturnType<typeof prepareAgentLaunch> {
		setupTempHome();
		return await prepareAgentLaunch({
			taskId: "task-omp",
			agentId: "omp",
			binary: "omp",
			args: [],
			cwd: "/tmp/repo",
			prompt: "Implement the feature",
			...overrides,
		});
	}

	function readOmpLaunchConfigOverlay(args: string[]): Record<string, unknown> {
		const configIndex = args.indexOf("--config");
		expect(configIndex).toBeGreaterThanOrEqual(0);
		const configPath = args[configIndex + 1];
		expect(existsSync(configPath)).toBe(true);
		return JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
	}

	it("maps each permission tier onto omp's --approval-mode", async () => {
		const expectedApprovalModeByPermissionMode = {
			bypass_all_permission_prompts: "yolo",
			auto_approve_file_edits_only: "write",
			ask_for_every_tool_use: "always-ask",
		} as const;
		for (const [permissionMode, expectedApprovalMode] of Object.entries(expectedApprovalModeByPermissionMode)) {
			const launch = await prepareOmpLaunch({
				taskId: `task-omp-${permissionMode}`,
				taskAgentPermissionMode: permissionMode as keyof typeof expectedApprovalModeByPermissionMode,
			});
			const approvalModeIndex = launch.args.indexOf("--approval-mode");
			expect(approvalModeIndex).toBeGreaterThanOrEqual(0);
			expect(launch.args[approvalModeIndex + 1]).toBe(expectedApprovalMode);
		}
	});

	// 绝不能起成 ACP server：`acp` 子命令只属于另一条通道。
	it("launches the interactive TUI, not the ACP server", async () => {
		const launch = await prepareOmpLaunch();
		expect(launch.args).not.toContain("acp");
	});

	// 位置 prompt 会在 TUI 初始化完成后由 omp 自动提交，因此不需要 deferredStartupPromptText。
	it("passes the task prompt positionally and does not defer startup input", async () => {
		const launch = await prepareOmpLaunch({ prompt: "Implement the feature" });
		expect(launch.args.some((argument) => argument.includes("Implement the feature"))).toBe(true);
		expect(launch.deferredStartupPromptText).toBeUndefined();
	});

	// 坑 ①：omp 的大粘贴菜单默认 100 行触发，会挂住会话等人选。overlay 必须把它关掉（0）。
	// 同时 titleState 必须开着——Kanban 的状态判定全靠 OSC 标题。
	it("writes a launch overlay that disables the blocking large-paste menu and keeps title state on", async () => {
		const launch = await prepareOmpLaunch();
		const overlay = readOmpLaunchConfigOverlay(launch.args);
		expect(overlay.paste).toEqual({ largeMenuThreshold: 0 });
		expect(overlay.tui).toEqual({ titleState: true });
		expect(overlay.startup).toEqual({ showSplash: false });
	});

	// 坑 ②：plan 起步只能经 plan.defaultOnStartup 表达。`--plan-yolo` 会自动批准计划并立刻开始实现，
	// 与「先只读规划、停下等人批准」的语义相反。plan 起步也不得动放权档（正交轴铁律）。
	it("expresses plan start through the overlay without touching the permission tier", async () => {
		const launch = await prepareOmpLaunch({
			taskId: "task-omp-plan-start",
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
		});
		const overlay = readOmpLaunchConfigOverlay(launch.args);
		expect(overlay.plan).toEqual({ enabled: true, defaultOnStartup: true });
		expect(launch.args).not.toContain("--plan-yolo");
		const approvalModeIndex = launch.args.indexOf("--approval-mode");
		expect(launch.args[approvalModeIndex + 1]).toBe("yolo");
	});

	it("omits the plan overlay when plan start is off", async () => {
		const launch = await prepareOmpLaunch({ taskId: "task-omp-no-plan-start" });
		expect(readOmpLaunchConfigOverlay(launch.args).plan).toBeUndefined();
	});

	// 续跑：垃圾桶恢复与通道切换重开是同一条分支——加 --continue、不重投 prompt、武装重播守卫。
	// 而且**绝不**发裸 --resume：无值时 omp 会弹全屏 session picker 等人上下键选，托管会话就此卡死。
	for (const [caseName, resumeOverrides] of [
		[
			"restored from trash",
			{ priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const } },
		],
		[
			"reopened after a transport switch",
			{ priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const } },
		],
	] as const) {
		it(`continues the prior conversation without resending the prompt when ${caseName}`, async () => {
			const launch = await prepareOmpLaunch({
				taskId: `task-omp-${caseName.replaceAll(" ", "-")}`,
				prompt: "Implement the feature",
				...resumeOverrides,
			});
			expect(launch.args).toContain("--continue");
			expect(launch.args).not.toContain("--resume");
			expect(launch.args).not.toContain("-r");
			expect(launch.args.some((argument) => argument.includes("Implement the feature"))).toBe(false);
			expect(launch.resumesPriorAgentConversation).toBe(true);
		});
	}

	it("does not replay plan start when continuing a prior conversation", async () => {
		const launch = await prepareOmpLaunch({
			taskId: "task-omp-resume-no-plan-replay",
			startInPlanMode: true,
			priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
		});
		expect(readOmpLaunchConfigOverlay(launch.args).plan).toBeUndefined();
	});

	// 首启的全屏 setup 向导会切 alt-screen 盖住 TUI 并等人操作。
	it("skips the full-screen setup wizard", async () => {
		const launch = await prepareOmpLaunch({ taskId: "task-omp-skip-setup" });
		expect(launch.env.OMP_SKIP_SETUP).toBe("1");
	});

	it("detects run state from omp's OSC terminal title", async () => {
		const launch = await prepareOmpLaunch({ taskId: "task-omp-detector" });
		expect(typeof launch.detectOutputTransition).toBe("function");
		// 不设 shouldInspectOutputForTransition：缺省即恒扫，spinner 帧本来就要被看到。
		expect(launch.shouldInspectOutputForTransition).toBeUndefined();
	});
});

// 重启寻址轴（observedAgentNativeConversationSessionResumeAddressing）——本轴修的是：主会话与它的
// By the way 侧问、以及同仓库下多个 inplace 任务共用同一个 cwd 时，`--continue` / `resume --last`
// 这种「工作目录下最近一段对话」寻址必然抢错对话。
describe("observed agent native conversation session resume addressing", () => {
	const OBSERVED_NATIVE_SESSION_ID = "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c";
	const SEEDED_SOURCE_SESSION_ID = "11111111-2222-3333-4444-555555555555";

	it("resumes Claude by the observed session id without forking", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-claude-by-id",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-worktree",
			prompt: "",
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "claude",
				sourceSessionId: OBSERVED_NATIVE_SESSION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		const resumeIndex = launch.args.indexOf("--resume");
		expect(resumeIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[resumeIndex + 1]).toBe(OBSERVED_NATIVE_SESSION_ID);
		// fork 会让 harness 新造 id，sidecar 追不上，下次重启就会去续被 fork 的源对话。
		expect(launch.args).not.toContain("--fork-session");
		expect(launch.args).not.toContain("--continue");
		expect(launch.resumesPriorAgentConversation).toBe(true);
	});

	// 本次修复的核心断言：重启路径恒发 resumeFromTrash，寻址轴必须压过它，否则 By the way 的重启
	// 会用 `--continue` 抢到主会话的对话。
	it("lets the addressing axis win over cwd-latest resumption for Claude", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-claude-refresh",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-worktree",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "claude",
				sourceSessionId: OBSERVED_NATIVE_SESSION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		expect(launch.args).not.toContain("--continue");
		expect(launch.args[launch.args.indexOf("--resume") + 1]).toBe(OBSERVED_NATIVE_SESSION_ID);
	});

	// 回归护栏：前端从垃圾桶恢复时会**同时**发 resumeFromTrash 与卡片上的播种 id，此时续的必须是
	// 本任务自己的对话（`--continue`），不是播种源。寻址轴不得让这条既有行为改变。
	it("keeps cwd-latest resumption winning over the card's seeding initialization when no addressing is given", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-claude-trash-restore-with-seeding",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-worktree",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: SEEDED_SOURCE_SESSION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		expect(launch.args).toContain("--continue");
		expect(launch.args).not.toContain("--resume");
		expect(launch.args).not.toContain(SEEDED_SOURCE_SESSION_ID);
	});

	it("does not weaken the read-only constraint of a By the way session addressed by id", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-claude-read-only",
			agentId: "claude",
			binary: "claude",
			args: [],
			cwd: "/tmp/task-worktree",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			readOnlyQuestionSession: true,
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "claude",
				sourceSessionId: OBSERVED_NATIVE_SESSION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		expect(launch.args[launch.args.indexOf("--resume") + 1]).toBe(OBSERVED_NATIVE_SESSION_ID);
		expect(launch.args).not.toContain("--permission-mode");
		expect(launch.args).toContain("Read,Glob,Grep,WebSearch,WebFetch");
		expect(launch.args).not.toContain("--dangerously-skip-permissions");
	});

	it("resumes Codex by the observed session id instead of `resume --last`", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-codex-by-id",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: "/tmp/task-worktree",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "codex",
				sourceSessionId: OBSERVED_NATIVE_SESSION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		const resumeIndex = launch.args.indexOf("resume");
		expect(resumeIndex).toBeGreaterThanOrEqual(0);
		expect(launch.args[resumeIndex + 1]).toBe(OBSERVED_NATIVE_SESSION_ID);
		expect(launch.args).not.toContain("--last");
		expect(launch.args).not.toContain("fork");
		// 按-id 续跑必须钉住工作目录，否则 codex 会在别处找这条会话。
		expect(launch.args[launch.args.indexOf("-C") + 1]).toBe("/tmp/task-worktree");
	});

	it("resumes Cursor by the observed session id instead of `--continue`", async () => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-cursor-by-id",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: "/tmp/task-worktree",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "cursor",
				sourceSessionId: OBSERVED_NATIVE_SESSION_ID,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});

		expect(launch.args[launch.args.indexOf("--resume") + 1]).toBe(OBSERVED_NATIVE_SESSION_ID);
		expect(launch.args).not.toContain("--continue");
		expect(launch.resumesPriorAgentConversation).toBe(true);
	});

	// 解析器已保证两者一致；走到 adapter 还不一致说明有人绕过了漏斗，此时静默换回 cwd-latest 更糟。
	it("throws when the addressing was recorded by a different harness than the one being launched", async () => {
		setupTempHome();
		await expect(
			prepareAgentLaunch({
				taskId: "task-conversation-session-mismatched-harness",
				agentId: "codex",
				binary: "codex",
				args: [],
				cwd: "/tmp/task-worktree",
				prompt: "",
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: "claude",
					sourceSessionId: OBSERVED_NATIVE_SESSION_ID,
					sourceSessionReuseMode: "resume_existing_session",
				},
			}),
		).rejects.toThrow(/does not match selected agent/);
	});
});

describe("Kimi 延迟首发文本", () => {
	it.each([false, true])("恢复标记 %s：仅新会话保留原始多行文本", async (resumesPriorConversation) => {
		const launch = await prepareAgentLaunch({
			taskId: "kimi-startup-text",
			agentId: "kimi",
			binary: "kimi",
			args: [],
			cwd: "/tmp",
			prompt: "第一行\n第二行",
			...(resumesPriorConversation
				? { priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const } }
				: {}),
		});
		if (resumesPriorConversation) {
			expect(launch.deferredStartupPromptText).toBeUndefined();
		} else {
			expect(launch.deferredStartupPromptText).toContain("rename-current-task");
			expect(launch.deferredStartupPromptText?.endsWith("第一行\n第二行")).toBe(true);
		}
	});
});

// 回归：配置不能分别落到 Codex 根命令与 resume 子命令的独立配置层。
describe("原生会话身份恢复回归", () => {
	it.each(["resume", "fork"])("Codex %s 的全部配置保持在根参数区", async (subcommand) => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "identity",
			agentId: "codex",
			args: [
				"--config",
				'model="before"',
				subcommand,
				"6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c",
				"-c",
				'model="after"',
			],
			cwd: "/tmp",
			prompt: "literal resume and fork",
			workspaceId: "workspace-1",
		});
		const boundary = launch.args.indexOf(subcommand);
		expect(boundary).toBeGreaterThan(0);
		expect(launch.args.slice(boundary)).not.toContain("-c");
		expect(launch.args.slice(boundary)).not.toContain("--config");
		expect(getCodexConfigOverrideValues(launch.args, "model")).toEqual(['"before"', '"after"']);
		expect(getCodexConfigOverrideValues(launch.args, "hooks.SessionStart")[0]).toContain(
			"agent_conversation_session_identity_observed",
		);
	});
	it.each(["kimi", "omp"] as const)("%s 绑定优先于 continue，恢复不重发 prompt 或 plan", async (agentId) => {
		setupTempHome();
		const sessionId =
			agentId === "kimi" ? "session_6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c" : "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c";
		const launch = await prepareAgentLaunch({
			taskId: "identity",
			agentId,
			args: ["--continue"],
			cwd: "/tmp",
			prompt: "must not replay",
			startInPlanMode: true,
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: agentId,
				sourceSessionId: sessionId,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(launch.args).not.toContain("--continue");
		expect(launch.args).not.toContain("--plan");
		expect(launch.args).not.toContain("must not replay");
		expect(launch.args[launch.args.indexOf(agentId === "kimi" ? "--session" : "--resume") + 1]).toBe(sessionId);
		expect(launch.resumesPriorAgentConversation).toBe(true);
		expect(launch.deferredStartupPromptText).toBeUndefined();
	});
});

it("Codex 已绑定身份压过配置的旧 resume ID，并保留同名字面模型值", async () => {
	setupTempHome();
	const id = "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c";
	const launch = await prepareAgentLaunch({
		taskId: "identity",
		agentId: "codex",
		args: ["--model", "fork", "resume", "old-native-id", "--last"],
		cwd: "/tmp",
		prompt: "",
		priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		observedAgentNativeConversationSessionResumeAddressing: {
			sourceAgentId: "codex",
			sourceSessionId: id,
			sourceSessionReuseMode: "resume_existing_session",
		},
	});
	expect(launch.args).not.toContain("old-native-id");
	expect(launch.args).not.toContain("--last");
	expect(launch.args[launch.args.indexOf("--model") + 1]).toBe("fork");
	expect(launch.args[launch.args.indexOf("resume") + 1]).toBe(id);
});

it.each(["claude", "codex", "kimi", "omp"] as const)("%s 已绑定身份拒绝被位置参数分隔符吞掉", async (agentId) => {
	setupTempHome();
	await expect(
		prepareAgentLaunch({
			taskId: "identity-argument-separator",
			agentId,
			args: ["--", "literal"],
			cwd: "/tmp",
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: agentId,
				sourceSessionId: "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c",
				sourceSessionReuseMode: "resume_existing_session",
			},
		}),
	).rejects.toThrow("argument separator");
});

it.each(["claude", "codex"] as const)("%s 仅有本任务绑定也不重发开局 prompt 或 plan", async (agentId) => {
	setupTempHome();
	const launch = await prepareAgentLaunch({
		taskId: "observed-resume",
		agentId,
		args: [],
		cwd: "/tmp",
		prompt: "must not replay",
		startInPlanMode: true,
		observedAgentNativeConversationSessionResumeAddressing: {
			sourceAgentId: agentId,
			sourceSessionId: "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c",
			sourceSessionReuseMode: "resume_existing_session",
		},
	});
	expect(launch.args).not.toContain("must not replay");
	expect(launch.args).not.toContain("plan");
	expect(launch.deferredStartupPromptText).toBeUndefined();
	expect(launch.resumesPriorAgentConversation).toBe(true);
});

it.each([
	{
		agentId: "codex",
		args: ["--model", "fork", "resume", "old-native-id", "stale startup prompt"],
		preserved: ["--model", "fork"],
	},
	{
		agentId: "codex",
		args: ["fork", "--model", "resume", "old-native-id", "stale startup prompt", "--all"],
		preserved: ["--model", "resume"],
	},
	{
		agentId: "claude",
		args: ["--resume", "old-native-id", "stale startup prompt", "--append-system-prompt", "--continue"],
		preserved: ["--append-system-prompt", "--continue"],
	},
	{
		agentId: "claude",
		args: ["--continue", "stale startup prompt", "--allowedTools", "Read", "Edit"],
		preserved: ["--allowedTools", "Read", "Edit"],
	},
	{
		agentId: "kimi",
		args: ["--session", "old-native-id", "--prompt", "stale startup prompt", "--model", "--continue", "--plan"],
		preserved: ["--model", "--continue"],
	},
	{ agentId: "kimi", args: ["-S=old-native-id", "-pstale startup prompt", "--yolo"], preserved: ["--yolo"] },
	{
		agentId: "omp",
		args: ["--resume", "old-native-id", "stale startup prompt", "--append-system-prompt", "--continue"],
		preserved: ["--append-system-prompt", "--continue"],
	},
	{
		agentId: "omp",
		args: ["--continue", "stale startup prompt", "--plan", "plan-model", "--approval-mode", "write"],
		preserved: ["--plan", "plan-model", "--approval-mode", "write"],
	},
] as const)(
	"$agentId 已绑定恢复移除已有开局输入并按本家语法保留参数值 ($args)",
	async ({ agentId, args, preserved }) => {
		setupTempHome();
		const nativeSessionId = "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c";
		const launch = await prepareAgentLaunch({
			taskId: "observed-resume-existing-arguments",
			agentId,
			args: [...args],
			cwd: "/tmp",
			prompt: "must not replay",
			startInPlanMode: true,
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: agentId,
				sourceSessionId: nativeSessionId,
				sourceSessionReuseMode: "resume_existing_session",
			},
		});
		expect(launch.args).not.toContain("old-native-id");
		expect(launch.args.join("\n")).not.toContain("stale startup prompt");
		expect(launch.args).not.toContain("must not replay");
		expect(launch.args.join("\0")).toContain(preserved.join("\0"));
		expect(launch.args).toContain(nativeSessionId);
		expect(launch.deferredStartupPromptText).toBeUndefined();
		if (agentId === "kimi") expect(launch.args).not.toContain("--plan");
	},
);

it.each(["claude", "codex", "kimi", "omp"] as const)("%s 已绑定恢复拒绝歧义的未知选项值", async (agentId) => {
	setupTempHome();
	for (const unknownOptionValue of ["must preserve this value", "--continue"]) {
		await expect(
			prepareAgentLaunch({
				taskId: "observed-resume-unknown-option",
				agentId,
				args: ["--future-option", unknownOptionValue],
				cwd: "/tmp",
				prompt: "",
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: agentId,
					sourceSessionId: "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c",
					sourceSessionReuseMode: "resume_existing_session",
				},
			}),
		).rejects.toThrow("ambiguous value");
	}
});

it.each(["--session", "--fork"])("OMP 已绑定恢复清理隐藏选择器 %s", async (selector) => {
	setupTempHome();
	const launch = await prepareAgentLaunch({
		taskId: "observed-omp-resume-hidden-selector",
		agentId: "omp",
		args: [selector, "old-native-id", "stale startup prompt"],
		cwd: "/tmp",
		prompt: "",
		observedAgentNativeConversationSessionResumeAddressing: {
			sourceAgentId: "omp",
			sourceSessionId: "6f1a0c9e-4f8b-4a2f-9b3c-2f4d5e6a7b8c",
			sourceSessionReuseMode: "resume_existing_session",
		},
	});
	expect(launch.args).not.toContain(selector);
	expect(launch.args).not.toContain("old-native-id");
	expect(launch.args).not.toContain("stale startup prompt");
});

describe("Codex 当前任务目录最近会话隔离", () => {
	it.each(["resume", "fork", "resume-without-prompt"] as const)(
		"%s --last 关闭跨 worktree 扩展且不解析 prompt 为参数",
		async (operation) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "cwd-isolation",
				agentId: "codex",
				args: [],
				cwd: "/tmp/task-a",
				prompt: "--all --enable worktrees",
				...(operation === "resume"
					? {
							priorAgentConversationResumption: {
								resumptionCause: "user_requested_agent_session_restart" as const,
							},
						}
					: operation === "resume-without-prompt"
						? {
								priorAgentConversationResumption: {
									resumptionCause: "agent_session_transport_channel_switch" as const,
								},
							}
						: {}),
				forkLatestWorkingDirectorySession: operation === "fork",
			});
			expect(launch.args[launch.args.indexOf("-C") + 1]).toBe("/tmp/task-a");
			expect(launch.args.indexOf("features.worktrees=false")).toBeLessThan(
				launch.args.indexOf(operation === "fork" ? "fork" : "resume"),
			);
			expect(launch.args).toContain(operation === "fork" ? "fork" : "resume");
			expect(launch.args).toContain("--last");
			expect(launch.args.filter((arg) => arg === "-C")).toHaveLength(1);
		},
	);

	it.each([
		["--all"],
		["--all=true"],
		["--cd", "/tmp/task-b"],
		["--cd=/tmp/task-b"],
		["-C/tmp/task-b"],
		["-C=/tmp/task-b"],
		["-C", "/tmp/task-a", "-C", "/tmp/task-b"],
		["-c", "features.worktrees=true"],
		["--config=features.worktrees=true"],
		["-cfeatures.worktrees=true"],
		["-c=features.worktrees=true"],
		["-c", 'features."worktrees" = true'],
		["-c", "features={worktrees=true}"],
		["--enable", "worktrees"],
		["--enable=foo,worktrees"],
		["-c", "features.worktrees=true", "-c", "features.worktrees=false"],
		["--"],
	])("拒绝破坏目录隔离的参数 %j", async (...args) => {
		setupTempHome();
		await expect(
			prepareAgentLaunch({
				taskId: "cwd-isolation",
				agentId: "codex",
				args,
				cwd: "/tmp/task-a",
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			}),
		).rejects.toThrow("latest conversation in this task directory");
	});

	it.each([["-C/tmp/task-a"], ["--cd=/tmp/task-a"], ["-C", "."], ["-c", "features.worktrees=false"]])(
		"允许等价目录和显式关闭扩展 %j",
		async (...args) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "cwd-isolation",
				agentId: "codex",
				args,
				cwd: "/tmp/task-a",
				prompt: "",
				forkLatestWorkingDirectorySession: true,
			});
			expect(launch.args.filter((arg) => arg === "-C")).toHaveLength(1);
			expect(getCodexConfigOverrideValues(launch.args, "features.worktrees")).toContain("false");
		},
	);

	it.each([undefined, "11111111-2222-3333-4444-555555555555"])(
		"新会话 / 显式 ID %s 不关闭扩展",
		async (parentSessionId) => {
			setupTempHome();
			const launch = await prepareAgentLaunch({
				taskId: "cwd-isolation",
				agentId: "codex",
				args: ["--cd", "/tmp/task-b"],
				cwd: "/tmp/task-a",
				prompt: "",
				parentSessionId,
			});
			expect(getCodexConfigOverrideValues(launch.args, "features.worktrees")).toEqual([]);
			expect(launch.args[launch.args.indexOf("--cd") + 1]).toBe("/tmp/task-b");
		},
	);
});

describe("可写协作会话启动", () => {
	it.each(["claude", "codex"] as const)("%s 在首条消息前恢复协作 fork 时保留子会话模型", async (agentId) => {
		setupTempHome();
		for (const modelId of [undefined, "explicit-child-model"]) {
			const launch = await prepareAgentLaunch({
				taskId: "empty-fork-child",
				agentId,
				args: ["--model", "stale-default"],
				cwd: "/tmp/collaboration-worktree",
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: agentId,
					sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
					sourceSessionReuseMode: "resume_existing_session",
				},
				terminalAgentModelOverrideSettings: modelId ? { agentId, modelId } : undefined,
				taskConversationSessionMetadata: {
					workspaceTaskId: "owner-task",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "owner-task",
					mainSessionOriginTurnNumber: 1,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			});
			expect(launch.args).toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
			expect(launch.args).not.toContain("stale-default");
			expect(launch.args).not.toContain("default");
			if (modelId) expect(launch.args[launch.args.indexOf("--model") + 1]).toBe(modelId);
			else expect(launch.args).not.toContain("--model");
			expect(launch.args).not.toContain("fork");
			expect(launch.args).not.toContain("--fork-session");
		}
	});

	it.each(["claude", "codex"] as const)("%s 保留写权限并声明两个 ID，不 fork 主会话", async (agentId) => {
		setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "task-conversation-session-independent",
			agentId,
			args: [],
			cwd: "/tmp/collaboration-worktree",
			prompt: "仅处理本次协作",
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			taskConversationSessionMetadata: {
				workspaceTaskId: "owner-task",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: 1,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		expect(launch.args).not.toContain("read-only");
		expect(launch.args).not.toContain("fork");
		expect(launch.args).not.toContain("--fork-session");
		expect(JSON.stringify(launch)).toContain("owner-task");
		expect(JSON.stringify(launch)).toContain("task-conversation-session-independent");
	});
});

describe("交接报告的空白准备与原生只读起步", () => {
	const metadata = {
		workspaceTaskId: "task",
		taskConversationSessionRole: "main" as const,
		taskConversationSessionRoleAtCreation: "task_collaborator" as const,
		taskConversationSessionContextSource: "forked_from_main_current_turn" as const,
		taskAutomationSuspendedForMainSessionHandover: true,
		parentTaskConversationSessionId: "source",
		mainSessionOriginTurnNumber: null,
		mainSessionOriginUserMessagePreview: null,
		latestUserMessagePreview: null,
	};
	it("Claude 已准备的 fork 首次接任仍以 Plan 启动，模型沿用原生会话", async () => {
		const cwd = setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "target",
			agentId: "claude",
			args: [],
			cwd,
			prompt: "",
			startInPlanMode: true,
			priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
			taskConversationSessionMetadata: metadata,
		});
		expect(launch.args).toContain("plan");
		expect(launch.args).not.toContain("--model");
	});
	it("Kiro 的交接空启动不额外发送一次规划提问", async () => {
		const cwd = setupTempHome();
		const launch = await prepareAgentLaunch({
			taskId: "target",
			agentId: "kiro",
			args: [],
			cwd,
			prompt: "",
			startInPlanMode: true,
			taskConversationSessionMetadata: metadata,
		});
		expect(launch.args.join(" ")).not.toContain("Ask the user what they want planned");
	});
});

it("Droid 实际启动参数中角色流程与需求各出现一次", async () => {
	setupTempHome();
	const launch = await prepareAgentLaunch({
		taskId: "unique-guidance-task",
		agentId: "droid",
		binary: "droid",
		args: [],
		cwd: "/workspace/unique-task",
		prompt: "需求唯一哨兵",
	});
	const sent = [...launch.args, launch.deferredStartupPromptText ?? ""].join("\n");
	expect(sent.split("需求唯一哨兵")).toHaveLength(2);
	expect(sent.split("# Kanban Task Workspace")).toHaveLength(2);
});

it("Cline CLI adapter 在任何文件写入前明确拒绝退役身份", async () => {
	await expect(
		prepareAgentLaunch({
			taskId: "retired-cline",
			agentId: "cline",
			binary: "cline",
			args: [],
			cwd: "/must-not-be-created",
			prompt: "不会执行",
		}),
	).rejects.toThrow("Cline agent 已退役");
});

describe("session system prompt settings", () => {
	it("updates independent layers under the same file lock and detects an overlapping edit", async () => {
		setupTempHome();
		await Promise.all([
			saveSystemPromptSetting({ harness: "claude", layer: "extraAppend", expectedValue: null, value: "Extra" }),
			saveSystemPromptSetting({ harness: "claude", layer: "taskGuidance", expectedValue: null, value: "Guidance" }),
		]);
		await expect(
			saveSystemPromptSetting({
				harness: "claude",
				layer: "extraAppend",
				expectedValue: null,
				value: "Stale",
			}),
		).rejects.toThrow("其他窗口");
		expect(await readSystemPromptSettings("claude")).toMatchObject({
			revision: 2,
			extraAppend: "Extra",
			taskGuidance: "Guidance",
		});
		expect(await readSystemPromptSettings("codex")).toMatchObject({
			revision: 0,
			extraAppend: null,
			taskGuidance: null,
		});
	});

	it("combines the three Claude layers, replays the source settings and leaves snapshot mode to Claude", async () => {
		const cwd = setupTempHome();
		const input = { agentId: "claude" as const, cwd, taskId: "task", args: [], prompt: "" };
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "nativeBase",
			expectedValue: null,
			value: "Original base",
		});
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "extraAppend",
			expectedValue: null,
			value: "Original append",
		});
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "taskGuidance",
			expectedValue: null,
			value: "Workspace {{taskId}}",
		});
		const first = await prepareAgentLaunch(input);
		expect(first.args).toEqual(
			expect.arrayContaining([
				"--system-prompt",
				"Original base",
				"--append-system-prompt",
				"Workspace task\n\nOriginal append",
			]),
		);
		expect(first.args).not.toContain("--system-prompt-snapshot");
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "nativeBase",
			expectedValue: "Original base",
			value: "New base",
		});
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "extraAppend",
			expectedValue: "Original append",
			value: "New append",
		});
		const resumed = await prepareAgentLaunch({
			...input,
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			priorTaskSessionSummary: {
				agentId: "claude",
				sessionSystemPromptSnapshot: first.sessionSystemPromptSnapshot,
			} as RuntimeTaskSessionSummary,
		});
		expect(resumed.args).toContain("Original base");
		expect(resumed.args).toContain("Workspace task\n\nOriginal append");
		expect(resumed.args).not.toContain("New base");
		const legacy = await prepareAgentLaunch({
			...input,
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
		});
		expect(legacy.args).not.toContain("--system-prompt");
		expect(legacy.args.join(" ")).not.toContain("New append");
		const fresh = await prepareAgentLaunch(input);
		expect(fresh.args).toContain("New base");
		expect(fresh.args).toContain("Workspace task\n\nNew append");
	});

	it("preserves explicit Claude options independently of their configured counterparts", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "nativeBase",
			expectedValue: null,
			value: "Settings base",
		});
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "extraAppend",
			expectedValue: null,
			value: "Settings append",
		});
		const launch = await prepareAgentLaunch({
			agentId: "claude",
			cwd,
			taskId: "task",
			prompt: "",
			args: ["--system-prompt-file", "native.md", "--append-system-prompt=Explicit append"],
		});
		expect(launch.args).not.toContain("Settings base");
		expect(launch.args.join(" ")).not.toContain("Settings append");
		expect(launch.sessionSystemPromptSnapshot).toMatchObject({
			base: { status: "handed_to_harness", source: "显式参数 --system-prompt-file", text: null },
			append: { status: "handed_to_harness", text: "Explicit append" },
		});
	});

	it("uses Codex native configuration and gives command-line overrides precedence", async () => {
		const home = setupTempHome();
		const codeHome = join(home, ".codex");
		mkdirSync(codeHome);
		writeFileSync(join(codeHome, "config.toml"), 'developer_instructions = "Native developer"');
		await saveSystemPromptSetting({
			harness: "codex",
			layer: "nativeBase",
			expectedValue: null,
			value: "Settings base",
		});
		await saveSystemPromptSetting({
			harness: "codex",
			layer: "extraAppend",
			expectedValue: null,
			value: "Settings append",
		});
		const input = {
			agentId: "codex" as const,
			cwd: home,
			env: { CODEX_HOME: codeHome },
			taskId: "task",
			prompt: "",
			args: [],
		};
		const launch = await prepareAgentLaunch(input);
		expect(
			readFileSync(JSON.parse(getCodexConfigOverrideValues(launch.args, "model_instructions_file")[0]), "utf8"),
		).toBe("Settings base");
		expect(getCodexConfigOverrideValues(launch.args, "developer_instructions")).toEqual([]);
		expect(launch.sessionSystemPromptSnapshot?.append.text).toBe("Native developer");
		const explicit = await prepareAgentLaunch({ ...input, args: ["-c", 'model_instructions_file="explicit.md"'] });
		expect(getCodexConfigOverrideValues(explicit.args, "model_instructions_file")).toEqual(['"explicit.md"']);
	});

	it("keeps Gemini's fallback tied to a real startup prompt and respects an explicit environment override", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({
			harness: "gemini",
			layer: "extraAppend",
			expectedValue: null,
			value: "Add this",
		});
		await saveSystemPromptSetting({
			harness: "gemini",
			layer: "nativeBase",
			expectedValue: null,
			value: "Base prompt",
		});
		const input = { agentId: "gemini" as const, cwd, taskId: "task", args: [], prompt: "" };
		const empty = await prepareAgentLaunch(input);
		expect(empty.args).not.toContain("-i");
		expect(readFileSync(empty.env.GEMINI_SYSTEM_MD ?? "", "utf8")).toBe("Base prompt");
		expect(empty.sessionSystemPromptSnapshot?.append.status).toBe("unrecorded");
		const explicit = await prepareAgentLaunch({
			...input,
			env: { GEMINI_SYSTEM_MD: "native.md" },
			prompt: "User prompt",
		});
		expect(explicit.env.GEMINI_SYSTEM_MD).toBeUndefined();
		expect(explicit.sessionSystemPromptSnapshot?.append).toMatchObject({
			source: "启动用户消息",
			status: "handed_to_harness",
		});
		expect(explicit.args.join(" ")).toContain("Add this\n\n# Task\nUser prompt");
	});

	it("hands Kimi a managed agent only on a fresh start and preserves an explicit selection", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({
			harness: "kimi",
			layer: "nativeBase",
			expectedValue: null,
			value: "Base prompt",
		});
		const input = { agentId: "kimi" as const, cwd, taskId: "task", args: [], prompt: "" };
		const initial = await prepareAgentLaunch(input);
		const fileIndex = initial.args.indexOf("--agent-file");
		expect(fileIndex).toBeGreaterThan(-1);
		expect(readFileSync(initial.args[fileIndex + 1], "utf8")).toMatch(/---\n\nBase prompt$/);
		expect(
			(
				await prepareAgentLaunch({
					...input,
					priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
				})
			).args,
		).not.toContain("--agent-file");
		const explicit = await prepareAgentLaunch({ ...input, args: ["--agent", "reviewer"] });
		expect(explicit.args).not.toContain("--agent-file");
		expect(explicit.sessionSystemPromptSnapshot?.base.source).toBe("显式参数 --agent");
	});

	it("hands OMP both options, leaves the first user message unmodified, and preserves explicit files", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({ harness: "omp", layer: "nativeBase", expectedValue: null, value: "OMP base" });
		await saveSystemPromptSetting({ harness: "omp", layer: "extraAppend", expectedValue: null, value: "OMP append" });
		const input = { agentId: "omp" as const, cwd, taskId: "task", args: [], prompt: "User prompt" };
		const launch = await prepareAgentLaunch(input);
		expect(readFileSync(launch.args[launch.args.indexOf("--system-prompt") + 1], "utf8")).toBe("OMP base");
		expect(readFileSync(launch.args[launch.args.indexOf("--append-system-prompt") + 1], "utf8")).toContain(
			"OMP append",
		);
		expect(launch.args.at(-1)).toBe("User prompt");
		mkdirSync(join(cwd, ".omp"));
		writeFileSync(join(cwd, ".omp", "SYSTEM.md"), "Local base");
		const explicit = await prepareAgentLaunch(input);
		expect(explicit.args).not.toContain("--system-prompt");
		expect(explicit.sessionSystemPromptSnapshot?.base.source).toContain("SYSTEM.md");
	});

	it("applies OpenCode's selected-agent setting while preserving explicit configuration", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({
			harness: "opencode",
			layer: "nativeBase",
			expectedValue: null,
			value: "OpenCode base",
		});
		const input = {
			agentId: "opencode" as const,
			binary: process.execPath,
			cwd,
			taskId: "task",
			args: ["--agent=plan"],
			prompt: "",
		};
		const launch = await prepareAgentLaunch(input);
		expect(JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT ?? "{}")).toMatchObject({
			agents: { plan: { system: "OpenCode base" } },
		});
		writeFileSync(join(cwd, "opencode.jsonc"), '{ "agents": { "plan": { "system": "Explicit", }, }, }');
		const explicit = await prepareAgentLaunch(input);
		expect(explicit.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
		expect(explicit.sessionSystemPromptSnapshot?.base.source).toContain("opencode.jsonc");
	});
});

describe("system prompt conflict and delivery evidence regressions", () => {
	it("uses the resumed task's prompt before its original creation seed", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({ harness: "claude", layer: "nativeBase", expectedValue: null, value: "Own base" });
		const input = { agentId: "claude" as const, taskId: "child", cwd, args: [], prompt: "" };
		const original = await prepareAgentLaunch(input);
		const resumed = await prepareAgentLaunch({
			...input,
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: "11111111-2222-4333-8444-555555555555",
				sourceSessionReuseMode: "fork_existing_session",
			},
			priorTaskSessionSummary: {
				agentId: "claude",
				sessionSystemPromptSnapshot: original.sessionSystemPromptSnapshot,
			} as RuntimeTaskSessionSummary,
		});
		expect(resumed.args).toEqual(expect.arrayContaining(["--continue", "--system-prompt", "Own base"]));
		expect(resumed.args).not.toContain("--resume");
	});

	it("reads new Gemini settings when launch ignores a seed and a legacy Codex parent ID", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({
			harness: "gemini",
			layer: "nativeBase",
			expectedValue: null,
			value: "New Gemini base",
		});
		const launch = await prepareAgentLaunch({
			agentId: "gemini",
			taskId: "fresh",
			cwd,
			args: [],
			prompt: "",
			parentSessionId: "ignored-parent",
			taskAgentSessionInitialization: {
				sourceAgentId: "codex",
				sourceSessionId: "11111111-2222-4333-8444-555555555555",
				sourceSessionReuseMode: "fork_existing_session",
			},
		});
		expect(launch.sessionSystemPromptSnapshot?.base.text).toBe("New Gemini base");
	});

	it("takes the Claude fork's source snapshot when a boolean selector precedes the native ID", async () => {
		const cwd = setupTempHome();
		const nativeSessionId = "11111111-2222-4333-8444-555555555555";
		await saveSystemPromptSetting({
			harness: "claude",
			layer: "nativeBase",
			expectedValue: null,
			value: "Source base",
		});
		const input = { agentId: "claude" as const, taskId: "forked", cwd, args: [], prompt: "" };
		const original = await prepareAgentLaunch(input);
		const launch = await prepareAgentLaunch({
			...input,
			args: ["--fork-session", "--resume", nativeSessionId],
			priorTaskSessionSummary: {
				agentId: "claude",
				agentNativeConversationSessionIdentity: { sourceAgentId: "claude", nativeSessionId },
				sessionSystemPromptSnapshot: original.sessionSystemPromptSnapshot,
			} as RuntimeTaskSessionSummary,
		});
		expect(launch.args).toEqual(expect.arrayContaining(["--system-prompt", "Source base"]));
	});

	it.each([["-c"], ["-s", "ses_4f2a1c"]])("retains OpenCode history with %s", async (...args) => {
		// The code has no live OpenCode dependency. Node is enough for the version/configuration probe.
		const cwd = setupTempHome();
		await saveSystemPromptSetting({
			harness: "opencode",
			layer: "extraAppend",
			expectedValue: null,
			value: "New guidance",
		});
		const launch = await prepareAgentLaunch({
			agentId: "opencode",
			binary: process.execPath,
			taskId: "resumed",
			cwd,
			args,
			prompt: "",
		});
		expect(launch.sessionSystemPromptSnapshot?.extraAppend).toBeNull();
	});

	it("keeps trusted Codex project configuration and honors native spacing in -c overrides", async () => {
		const cwd = setupTempHome();
		const codeHome = join(cwd, "user-codex");
		mkdirSync(codeHome);
		mkdirSync(join(cwd, ".codex"));
		writeFileSync(join(cwd, "marker"), "");
		writeFileSync(
			join(codeHome, "config.toml"),
			`project_root_markers = ["marker"]\n[projects.${JSON.stringify(realpathSync(cwd))}]\ntrust_level = "trusted"\n`,
		);
		writeFileSync(
			join(cwd, ".codex", "config.toml"),
			'developer_instructions = "Project append"\nmodel_instructions_file = "project.md"',
		);
		await saveSystemPromptSetting({
			harness: "codex",
			layer: "nativeBase",
			expectedValue: null,
			value: "Kanban base",
		});
		await saveSystemPromptSetting({
			harness: "codex",
			layer: "extraAppend",
			expectedValue: null,
			value: "Kanban append",
		});
		const input = {
			agentId: "codex" as const,
			taskId: "task",
			cwd,
			args: [],
			prompt: "",
			env: { CODEX_HOME: codeHome },
		};
		const parts = await prepareAgentLaunch(input);
		expect(parts.sessionSystemPromptSnapshot?.base.source).toContain(".codex/config.toml");
		expect(parts.sessionSystemPromptSnapshot?.append.text).toBe("Project append");
		expect(parts.args.join(" ")).not.toContain("Kanban append");
		expect(parts.args.join(" ")).not.toContain("model_instructions_file");
		const explicit = await prepareAgentLaunch({ ...input, args: ["-c", 'developer_instructions = "CLI append"'] });
		expect(explicit.args.filter((argument) => argument.startsWith("developer_instructions"))).toEqual([
			'developer_instructions = "CLI append"',
		]);
		expect(explicit.sessionSystemPromptSnapshot?.append).toMatchObject({
			source: "-c developer_instructions",
			text: "CLI append",
		});
	});

	it("uses only original OMP history options and respects an environment-selected append file", async () => {
		const cwd = setupTempHome();
		await saveSystemPromptSetting({
			harness: "omp",
			layer: "extraAppend",
			expectedValue: null,
			value: "New appendix",
		});
		const input = { agentId: "omp" as const, taskId: "task", cwd, prompt: "", args: [] };
		for (const option of ["-c", "--restore"]) {
			const launch = await prepareAgentLaunch({ ...input, args: [option] });
			expect(launch.args).not.toContain("--append-system-prompt");
			expect(launch.sessionSystemPromptSnapshot?.extraAppend).toBeNull();
		}
		const directory = join(cwd, ".omp", "profiles", "work", "agent");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "APPEND_SYSTEM.md"), "Native text");
		const explicit = await prepareAgentLaunch({ ...input, env: { OMP_PROFILE: "work" } });
		expect(explicit.args).not.toContain("--append-system-prompt");
		expect(explicit.sessionSystemPromptSnapshot?.append.source).toContain("profiles/work/agent/APPEND_SYSTEM.md");
	});

	it("resets stale startup evidence and labels deferred guidance as pending", async () => {
		const cwd = setupTempHome();
		const issued = await prepareAgentLaunch({
			agentId: "gemini",
			taskId: "task",
			cwd,
			args: [],
			prompt: "First message",
		});
		const resumed = await prepareAgentLaunch({
			agentId: "gemini",
			taskId: "task",
			cwd,
			args: [],
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" as const },
			priorTaskSessionSummary: {
				agentId: "gemini",
				sessionSystemPromptSnapshot: issued.sessionSystemPromptSnapshot,
			} as RuntimeTaskSessionSummary,
		});
		expect(resumed.sessionSystemPromptSnapshot?.append.status).toBe("unrecorded");
		const deferred = await prepareAgentLaunch({
			agentId: "kimi",
			taskId: "task",
			cwd,
			args: [],
			prompt: "First message",
		});
		expect(deferred.sessionSystemPromptSnapshot?.append).toMatchObject({
			status: "awaiting_user_prompt",
			source: "启动用户消息",
		});
	});

	it("rejects templates that could exhaust the launch argument budget after expansion", async () => {
		setupTempHome();
		await expect(
			saveSystemPromptSetting({
				harness: "claude",
				layer: "taskGuidance",
				expectedValue: null,
				value: "{{workspacePath}}".repeat(20),
			}),
		).rejects.toThrow("变量展开后可能超出指导大小限制");
		expect((await readSystemPromptSettings("claude")).taskGuidance).toBeNull();
	});

	it("supports Antigravity system prompt settings, inline/deferred append evidence, resume inheritance, and nativeBase rejection", async () => {
		const cwd = setupTempHome();
		await expect(
			saveSystemPromptSetting({
				harness: "antigravity",
				layer: "nativeBase",
				expectedValue: null,
				value: "Unsupported base",
			}),
		).rejects.toThrow("Antigravity CLI 未提供基础系统提示词替换入口。");

		await saveSystemPromptSetting({
			harness: "antigravity",
			layer: "taskGuidance",
			expectedValue: null,
			value: "Antigravity 指导 {{taskId}}",
		});
		await saveSystemPromptSetting({
			harness: "antigravity",
			layer: "extraAppend",
			expectedValue: null,
			value: "Antigravity 追加",
		});

		const shortLaunch = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "ag123",
			cwd,
			args: [],
			prompt: "修复顶栏按钮",
		});
		expect(
			shortLaunch.args.some((arg) =>
				arg.startsWith("--prompt-interactive=Antigravity 指导 ag123\n\nAntigravity 追加\n\n# Task\n修复顶栏按钮"),
			),
		).toBe(true);
		expect(shortLaunch.sessionSystemPromptSnapshot).toMatchObject({
			harness: "antigravity",
			kanbanGuidance: "Antigravity 指导 ag123",
			extraAppend: "Antigravity 追加",
			append: {
				status: "handed_to_harness",
				source: "启动用户消息",
				text: "Antigravity 指导 ag123\n\nAntigravity 追加",
			},
			base: { status: "unrecorded", source: null, text: null },
		});

		const deferredLaunch = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "ag123",
			cwd,
			args: [],
			prompt: "x".repeat(13 * 1024),
		});
		expect(deferredLaunch.deferredStartupPromptText).toContain("Antigravity 指导 ag123");
		expect(deferredLaunch.sessionSystemPromptSnapshot?.append).toMatchObject({
			status: "awaiting_user_prompt",
			source: "启动用户消息",
			text: "Antigravity 指导 ag123\n\nAntigravity 追加",
		});

		const resumedLaunch = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "ag123",
			cwd,
			args: [],
			prompt: "",
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: "11111111-1111-4111-8111-111111111111",
				sourceSessionReuseMode: "resume_existing_session",
			},
			priorTaskSessionSummary: {
				agentId: "antigravity",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: "11111111-1111-4111-8111-111111111111",
					transcriptPath: null,
					observedAt: 100,
				},
				sessionSystemPromptSnapshot: shortLaunch.sessionSystemPromptSnapshot,
			} as RuntimeTaskSessionSummary,
		});
		expect(resumedLaunch.args).toContain("--conversation");
		expect(resumedLaunch.sessionSystemPromptSnapshot).toMatchObject({
			harness: "antigravity",
			kanbanGuidance: "Antigravity 指导 ag123",
			extraAppend: "Antigravity 追加",
			append: { status: "unrecorded", source: null, text: null },
		});
	});
});

describe("Antigravity 续跑 Plan Mode 双源融合保持与显式覆盖", () => {
	const CONVERSATION_A = "11111111-1111-4111-8111-111111111111";
	const CONVERSATION_B = "22222222-2222-4222-8222-222222222222";

	function writeAgyTranscript(homeDirectoryPath: string, conversationId: string, records: unknown[]): string {
		const filePath = join(
			homeDirectoryPath,
			".gemini",
			"antigravity-cli",
			"brain",
			conversationId,
			".system_generated",
			"logs",
			"transcript_full.jsonl",
		);
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
		return filePath;
	}

	it("实时 title 观测为 plan 时续跑自动恢复 --mode=plan 且不重投 prompt；Shift+Tab 退出后不再拉回", async () => {
		const cwd = setupTempHome();
		const home = process.env.HOME ?? cwd;
		const tPlan = Date.parse("2026-12-23T08:00:00.000Z");
		const transcriptPath = writeAgyTranscript(home, CONVERSATION_A, [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\n/plan 起草计划\n</USER_REQUEST>",
				created_at: new Date(tPlan).toISOString(),
			},
		]);

		const resumedInPlan = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "agy-resume-live-plan",
			cwd,
			args: [],
			prompt: "original prompt should not resend",
			startInPlanMode: true,
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: CONVERSATION_A,
				sourceSessionReuseMode: "resume_existing_session",
			},
			priorTaskSessionSummary: {
				agentId: "antigravity",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: CONVERSATION_A,
					transcriptPath,
					observedAt: tPlan,
				},
				antigravityObservedCycleMode: {
					nativeSessionId: CONVERSATION_A,
					cycleMode: "plan",
					observedAtMs: tPlan + 1500,
				},
			} as RuntimeTaskSessionSummary,
		});
		expect(resumedInPlan.args).toContain("--mode=plan");
		expect(resumedInPlan.args).toContain("--dangerously-skip-permissions");
		expect(resumedInPlan.args.slice(-2)).toEqual(["--conversation", CONVERSATION_A]);
		expect(JSON.parse(resumedInPlan.args[1])).toMatchObject({ agentMode: "plan" });
		expect(resumedInPlan.antigravityLaunchedInPlanMode).toBe(true);
		expect(resumedInPlan.deferredStartupPromptText).toBeUndefined();
		expect(resumedInPlan.args.some((arg) => arg.startsWith("--prompt-interactive="))).toBe(false);

		// Shift+Tab 退出 Plan（未发新消息）：即使转录尾条仍是 /plan，live 更新（或同秒）仍以 live 为准
		for (const exitedMode of ["default", "accept-edits", "auto"] as const) {
			const resumedAfterExit = await prepareAgentLaunch({
				agentId: "antigravity",
				taskId: `agy-resume-exited-${exitedMode}`,
				cwd,
				args: [],
				prompt: "",
				startInPlanMode: true,
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
				observedAgentNativeConversationSessionResumeAddressing: {
					sourceAgentId: "antigravity",
					sourceSessionId: CONVERSATION_A,
					sourceSessionReuseMode: "resume_existing_session",
				},
				priorTaskSessionSummary: {
					agentId: "antigravity",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "antigravity",
						nativeSessionId: CONVERSATION_A,
						transcriptPath,
						observedAt: tPlan,
					},
					antigravityObservedCycleMode: {
						nativeSessionId: CONVERSATION_A,
						cycleMode: exitedMode,
						observedAtMs: tPlan + 400,
					},
				} as RuntimeTaskSessionSummary,
			});
			expect(resumedAfterExit.args).not.toContain("--mode=plan");
			expect(JSON.parse(resumedAfterExit.args[1])).toMatchObject({ agentMode: "" });
			expect(resumedAfterExit.antigravityLaunchedInPlanMode).toBeUndefined();
		}
	});

	it("看板外新回合晚于实时观测时由转录覆盖陈旧 live，且无实时观测时退回转录探针", async () => {
		const cwd = setupTempHome();
		const home = process.env.HOME ?? cwd;
		const tLive = Date.parse("2026-12-23T08:00:10.500Z");
		const tLaterOutsideKanban = Date.parse("2026-12-23T08:00:25.000Z");

		// 1) live 为 plan，但看板外用户后续发了普通消息 → 不再恢复 plan
		const transcriptExitedOutside = writeAgyTranscript(home, CONVERSATION_A, [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\n/plan 起草计划\n</USER_REQUEST>",
				created_at: "2026-12-23T08:00:01.000Z",
			},
			{
				step_index: 3,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\n开始实施吧\n</USER_REQUEST>",
				created_at: new Date(tLaterOutsideKanban).toISOString(),
			},
		]);
		const exitedOutsideLaunch = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "agy-outside-exit-plan",
			cwd,
			args: [],
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: CONVERSATION_A,
				sourceSessionReuseMode: "resume_existing_session",
			},
			priorTaskSessionSummary: {
				agentId: "antigravity",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: CONVERSATION_A,
					transcriptPath: transcriptExitedOutside,
					observedAt: tLive,
				},
				antigravityObservedCycleMode: {
					nativeSessionId: CONVERSATION_A,
					cycleMode: "plan",
					observedAtMs: tLive,
				},
			} as RuntimeTaskSessionSummary,
		});
		expect(exitedOutsideLaunch.args).not.toContain("--mode=plan");

		// 2) 无实时观测（升级前存量会话），转录末尾为 /plan → 恢复 --mode=plan
		const transcriptLegacyPlan = writeAgyTranscript(home, CONVERSATION_B, [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\n/plan 存量未退出计划\n</USER_REQUEST>",
				created_at: new Date(tLaterOutsideKanban).toISOString(),
			},
		]);
		const legacyResumed = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "agy-legacy-transcript-plan",
			cwd,
			args: [],
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: CONVERSATION_B,
				sourceSessionReuseMode: "resume_existing_session",
			},
			priorTaskSessionSummary: {
				agentId: "antigravity",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: CONVERSATION_B,
					transcriptPath: transcriptLegacyPlan,
					observedAt: tLive,
				},
			} as RuntimeTaskSessionSummary,
		});
		expect(legacyResumed.args).toContain("--mode=plan");
		expect(JSON.parse(legacyResumed.args[1])).toMatchObject({ agentMode: "plan" });
	});

	it("带参数重启显式 --mode / --settings.agentMode 优先让位；--conversation 切换目标不串用旧 live；交接空 fork 保留 Plan", async () => {
		const cwd = setupTempHome();
		const home = process.env.HOME ?? cwd;
		const tNow = Date.parse("2026-12-23T09:00:00.000Z");
		const transcriptPlanB = writeAgyTranscript(home, CONVERSATION_B, [
			{
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>\n/plan 目标会话 B 在 plan 中\n</USER_REQUEST>",
				created_at: new Date(tNow).toISOString(),
			},
		]);
		const priorSummaryAInPlan = {
			agentId: "antigravity",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: CONVERSATION_A,
				transcriptPath: null,
				observedAt: tNow,
			},
			antigravityObservedCycleMode: {
				nativeSessionId: CONVERSATION_A,
				cycleMode: "plan",
				observedAtMs: tNow,
			},
		} as RuntimeTaskSessionSummary;

		// 显式 --mode=auto 覆盖自动 Plan 恢复
		const explicitModeOverride = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "agy-explicit-mode-override",
			cwd,
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--mode=auto"],
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: CONVERSATION_A,
				sourceSessionReuseMode: "resume_existing_session",
			},
			priorTaskSessionSummary: priorSummaryAInPlan,
		});
		expect(explicitModeOverride.args).toContain("--mode=auto");
		expect(explicitModeOverride.args).not.toContain("--mode=plan");
		expect(JSON.parse(explicitModeOverride.args[1])).not.toHaveProperty("agentMode");

		// 显式重启 --settings '{"agentMode":""}' 覆盖自动 Plan 恢复
		const explicitSettingsOverride = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "agy-explicit-settings-override",
			cwd,
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--settings", JSON.stringify({ agentMode: "" })],
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: CONVERSATION_A,
				sourceSessionReuseMode: "resume_existing_session",
			},
			priorTaskSessionSummary: priorSummaryAInPlan,
		});
		expect(explicitSettingsOverride.args).not.toContain("--mode=plan");
		expect(JSON.parse(explicitSettingsOverride.args[1])).toMatchObject({ agentMode: "" });

		// 显式 --conversation <B> 不串用 A 的 live（即便 A 为 default），转而探测 B 自身转录恢复 Plan
		const switchedTargetLaunch = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "agy-switch-target",
			cwd,
			args: [],
			additionalAgentStartupArgumentsForThisRestart: ["--conversation", CONVERSATION_B],
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
			priorTaskSessionSummary: {
				agentId: "antigravity",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: CONVERSATION_A,
					transcriptPath: transcriptPlanB,
					observedAt: tNow,
				},
				antigravityObservedCycleMode: {
					nativeSessionId: CONVERSATION_A,
					cycleMode: "default",
					observedAtMs: tNow + 60_000,
				},
			} as RuntimeTaskSessionSummary,
		});
		expect(switchedTargetLaunch.args).toContain("--mode=plan");
		expect(switchedTargetLaunch.args).toContain(CONVERSATION_B);
		expect(switchedTargetLaunch.deferredStartupPromptText).toBeUndefined();

		// 主会话交接空 fork（无 live 且无转录）：沿用 startInPlanMode
		const handoverLaunch = await prepareAgentLaunch({
			agentId: "antigravity",
			taskId: "agy-handover-empty-fork",
			cwd,
			args: [],
			prompt: "",
			startInPlanMode: true,
			priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "antigravity",
				sourceSessionId: CONVERSATION_A,
				sourceSessionReuseMode: "resume_existing_session",
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "task",
				taskConversationSessionRole: "main",
				taskConversationSessionRoleAtCreation: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				taskAutomationSuspendedForMainSessionHandover: true,
				parentTaskConversationSessionId: "source",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		expect(handoverLaunch.args).toContain("--mode=plan");
		expect(JSON.parse(handoverLaunch.args[1])).toMatchObject({ agentMode: "plan" });
	});
});
