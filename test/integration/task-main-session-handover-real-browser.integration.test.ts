import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createTRPCProxyClient, httpLink } from "@trpc/client";
import { afterEach, expect, it } from "vitest";
import { renderTaskMainSessionHandoverReportPrompt } from "../../src/server/task-main-session-handover-coordinator";
import type { RuntimeAppRouter } from "../../src/trpc/app-router";
import type { Browser, BrowserType } from "../../web-ui/node_modules/playwright-core";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { nodeScriptHeader } from "../utilities/node-script-header";
import { registerExistingProjectInIsolatedFixtureHome } from "./isolated-workspace-home-fixture";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExit,
	waitForRuntimeServerStartupBannerOrSigkillChild,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

const packagedCliPath = process.env.KANBAN_MAIN_SESSION_HANDOVER_PACKAGED_CLI_PATH;
const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(() => children.sigkillEveryStillRunningChildProcessAndWaitForExit());

it.skipIf(!packagedCliPath).each([
	{
		mainAgentId: "codex",
		destinationKind: "new_agent_session",
		targetAgentId: "codex",
		handoverAction: "initial_prompt",
	},
	{
		mainAgentId: "claude",
		destinationKind: "existing_codex_session",
		targetAgentId: "codex",
		handoverAction: "override",
	},
	{ mainAgentId: "claude", destinationKind: "new_codex_session", targetAgentId: "codex", handoverAction: "ready" },
	{
		mainAgentId: "claude",
		destinationKind: "existing_codex_session",
		targetAgentId: "codex",
		handoverAction: "clean_ready",
	},
	{
		mainAgentId: "claude",
		destinationKind: "existing_codex_session",
		targetAgentId: "codex",
		handoverAction: "ready",
	},
	{ mainAgentId: "codex", destinationKind: "new_codex_session", targetAgentId: "codex", handoverAction: "ready" },
	{ mainAgentId: "codex", destinationKind: "existing_codex_session", targetAgentId: "codex", handoverAction: "ready" },
	{ mainAgentId: "codex", destinationKind: "new_agent_session", targetAgentId: "claude", handoverAction: "ready" },
	{
		mainAgentId: "codex",
		destinationKind: "existing_agent_session",
		targetAgentId: "claude",
		handoverAction: "ready",
	},
	{ mainAgentId: "codex", destinationKind: "existing_agent_session", targetAgentId: "omp", handoverAction: "ready" },
	{ mainAgentId: "claude", destinationKind: "existing_codex_session", targetAgentId: "codex", handoverAction: "wait" },
	{
		mainAgentId: "claude",
		destinationKind: "existing_codex_session",
		targetAgentId: "codex",
		handoverAction: "force",
	},
] as const)(
	"打包态 $mainAgentId 主会话交接 $destinationKind/$handoverAction：真实浏览器、PTY、迟到 hook 与冷恢复",
	async ({ mainAgentId, destinationKind, targetAgentId, handoverAction }) => {
		const collaborationAgentId = targetAgentId;
		const isExistingTarget =
			destinationKind === "existing_codex_session" || destinationKind === "existing_agent_session";
		const targetSessionTransport =
			targetAgentId === "omp" ? ("acp_stdio_subprocess" as const) : ("pty_terminal" as const);

		if (!packagedCliPath) throw new Error("缺少隔离构建的 CLI 路径");
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const nativeCodexId = "22222222-2222-4222-8222-222222222222";
		const codexSessionsDirectoryPath = join(fixture.isolatedHomeDirectoryPath, ".codex", "sessions");
		mkdirSync(codexSessionsDirectoryPath, { recursive: true });
		const codexTranscriptPath = join(codexSessionsDirectoryPath, `rollout-${nativeCodexId}.jsonl`);
		writeFileSync(
			codexTranscriptPath,
			`${JSON.stringify({ type: "session_meta", payload: { id: nativeCodexId, source: "cli" } })}\n`,
		);
		const targetTranscriptPath =
			targetAgentId === "codex"
				? codexTranscriptPath
				: join(fixture.isolatedHomeDirectoryPath, "claude-target.jsonl");
		if (targetAgentId !== "codex") writeFileSync(targetTranscriptPath, "");
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "collaboration-browser" });
		writeFileSync(join(repository.repositoryPath, "initial.txt"), "隔离协作测试\n");
		repository.commitAllRepositoryFilesAtDate({
			message: "初始化隔离仓库",
			authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
		});
		const sourcePath = resolve(import.meta.dirname, "../..");
		const evidenceDirectory = join(
			process.env.KANBAN_MAIN_SESSION_HANDOVER_BROWSER_EVIDENCE_DIRECTORY ??
				join(fixture.fixtureRootDirectoryPath, "browser-evidence"),
			`${mainAgentId}-to-${collaborationAgentId}-${destinationKind}-${handoverAction}`,
		);
		mkdirSync(evidenceDirectory, { recursive: true });
		const fakeAgentBinaryDirectory = join(fixture.fixtureRootDirectoryPath, "isolated-agent-binaries");
		mkdirSync(fakeAgentBinaryDirectory);
		const fakeAgentProgram = String.raw`${nodeScriptHeader()}
const fs = require('node:fs');
const path = require('node:path');
const agent = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (agent === 'claude' && args[0] === 'agents' && args.includes('--json')) { process.stdout.write('[]\n'); process.exit(0); }
if (args.includes('--version') || args.includes('--help') || !process.env.KANBAN_TASK_CONVERSATION_SESSION_ID) {
  process.stdout.write(agent + ' 2.1.200\n'); process.exit(0);
}
const sessionId = process.env.KANBAN_TASK_CONVERSATION_SESSION_ID;
fs.writeFileSync(path.join(process.cwd(), 'launch-' + sessionId + '.json'), JSON.stringify({ agent, args, pid: process.pid, cwd: process.cwd(), sessionId, workspaceTaskId: process.env.KANBAN_TASK_ID }));
if (args.includes('acp')) {
 const nativeId = '22222222-2222-4222-8222-222222222222';
 const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
 const notify = text => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n');
 require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line); const params = message.params || {};
  fs.appendFileSync(path.join(process.cwd(), 'acp-methods-' + sessionId + '.jsonl'), JSON.stringify({ method: message.method, sessionId: params.sessionId }) + '\n');
  if (message.id === undefined) return;
  if (message.method === 'initialize') reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } });
  else if (message.method === 'session/new') reply(message.id, { sessionId: nativeId });
  else if (message.method === 'session/load') { if (params.sessionId !== nativeId) throw new Error('恢复身份不符'); reply(message.id, {}); }
  else if (message.method === 'session/prompt') { fs.appendFileSync(path.join(process.cwd(), 'input-' + sessionId + '.txt'), params.prompt.map(block => block.text || '').join('\n') + '\r'); notify('计划总览：核对材料。已经实现：保留 peer。有待进行：等待用户。'); reply(message.id, { stopReason: 'end_turn' }); }
  else reply(message.id, {});
 });
} else {
const firstFailedSessionFile = path.join(process.cwd(), 'codex-original-failure-session.txt');
if (agent === 'codex' && sessionId !== process.env.KANBAN_TASK_ID && process.env.KANBAN_MAIN_SESSION_HANDOVER_TEST_RECOVERY_SCENARIO === '1' && !fs.existsSync(firstFailedSessionFile)) fs.writeFileSync(firstFailedSessionFile, sessionId);
const simulatesUnconfirmedFirstReport = agent === 'codex' && fs.existsSync(firstFailedSessionFile) && fs.readFileSync(firstFailedSessionFile, 'utf8') === sessionId;
let startupReady = !simulatesUnconfirmedFirstReport;
let failureExitScheduled = false;
process.stdout.write(startupReady ? (agent === 'codex' ? 'OpenAI Codex\nmodel: gpt-test\n› \x1b[2m输入消息\x1b[22m\r\x1b[2C' : 'Claude Code\r\n────────────────────────────────────────\r\n❯\u00a0\x1b[7mT\x1b[27;2mry "explain this code"\x1b[22m\r\n────────────────────────────────────────\x1b[1A\r\x1b[2C') : 'OpenAI Codex\nmodel: loading\n› ');
if (!startupReady) setTimeout(() => {
 startupReady = true;
 process.stdout.write('\x1b[2J\x1b[HOpenAI Codex\nmodel: gpt-test\n› \x1b[2m输入消息\x1b[22m\r\x1b[2C');
}, 20000);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', chunk => {
 fs.appendFileSync(path.join(process.cwd(), 'input-' + sessionId + '.txt'), chunk);
 if (!startupReady && chunk.toString().includes('/plan ')) fs.writeFileSync(path.join(process.cwd(), 'incorrect-input-before-codex-ready.txt'), chunk);
 if (chunk.toString().includes('\r')) {
  if (simulatesUnconfirmedFirstReport) {
   if (!failureExitScheduled) { failureExitScheduled = true; setTimeout(() => process.exit(1), 20000); }
   return;
  }
  process.stdout.write('\x1b[2J\x1b[HWorking…\n');
  let ticks = 0;
  const output = setInterval(() => { process.stdout.write('只读核对材料…\n'); if (++ticks >= 12) clearInterval(output); }, 150);
 } else process.stdout.write(chunk);
});
}
setInterval(() => {}, 1000);
`;
		for (const agent of ["claude", "codex", "omp"]) {
			const binaryPath = join(fakeAgentBinaryDirectory, agent);
			writeFileSync(binaryPath, fakeAgentProgram);
			chmodSync(binaryPath, 0o755);
		}
		const environment = fixture.createIsolatedChildProcessEnvironment();
		for (const key of Object.keys(environment))
			if (/^(KANBAN_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|CURSOR_|GEMINI_|GOOGLE_|KIMI_)/u.test(key))
				delete environment[key];
		const portReservation = createServer();
		await new Promise<void>((done) => portReservation.listen(0, "127.0.0.1", done));
		const address = portReservation.address();
		if (!address || typeof address === "string") throw new Error("隔离端口分配失败");
		const port = address.port;
		await new Promise<void>((done) => portReservation.close(() => done()));
		expect(port).not.toBe(3484);
		Object.assign(environment, {
			PATH: `${fakeAgentBinaryDirectory}:${dirname(process.execPath)}:/usr/bin:/bin`,
			KANBAN_RUNTIME_PORT: String(port),
			KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(fixture.isolatedHomeDirectoryPath, "relations"),
			KANBAN_MAIN_SESSION_HANDOVER_TEST_CODEX_TRANSCRIPT_PATH: codexTranscriptPath,
			KANBAN_MAIN_SESSION_HANDOVER_TEST_RECOVERY_SCENARIO: destinationKind === "new_codex_session" ? "1" : "0",
		});
		const shutdownHook = join(sourcePath, "test/integration/shutdown-ipc-hook.cjs");
		const startRuntime = async () => {
			const child = children.register(
				spawn(
					process.execPath,
					["--require", shutdownHook, packagedCliPath, "--port", String(port), "--no-open", "--no-passcode"],
					{
						cwd: repository.repositoryPath,
						env: environment,
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					},
				),
			);
			let output = "";
			child.stdout?.on("data", (chunk) => {
				output += String(chunk);
			});
			child.stderr?.on("data", (chunk) => {
				output += String(chunk);
			});
			child.on("exit", () => writeFileSync(join(evidenceDirectory, "isolated-runtime.log"), output));
			await waitForRuntimeServerStartupBannerOrSigkillChild(child);
			return child;
		};
		await registerExistingProjectInIsolatedFixtureHome(fixture, repository.repositoryPath);
		let runtime = await startRuntime();
		let browser: Browser | undefined;
		let stopTestTaskSessions: (() => Promise<unknown>) | undefined;
		let captureRuntimeStateOnTestCompletion: (() => Promise<void>) | undefined;
		try {
			const createTaskProcess = children.register(
				spawn(
					process.execPath,
					[
						"--require",
						shutdownHook,
						packagedCliPath,
						"task",
						"create",
						"--start-in-plan-mode",
						"false",
						"--title",
						"协作会话隔离验收",
						"--prompt",
						"主会话工作",
						"--agent-id",
						mainAgentId,
						"--worktree-mode",
						"inplace",
						"--project-path",
						repository.repositoryPath,
					],
					{
						cwd: repository.repositoryPath,
						env: environment,
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					},
				),
			);
			let createdTaskOutput = "";
			let creationDiagnostics = "";
			createTaskProcess.stderr?.on("data", (chunk) => {
				creationDiagnostics += String(chunk);
			});
			createTaskProcess.stdout?.on("data", (chunk) => {
				createdTaskOutput += String(chunk);
			});
			expect(await waitForChildProcessExit(createTaskProcess, 45_000)).toBe(true);
			expect(createTaskProcess.exitCode, creationDiagnostics.slice(-1200)).toBe(0);
			const taskId = (JSON.parse(createdTaskOutput) as { task: { id: string } }).task.id;
			const origin = `http://127.0.0.1:${port}`;
			const client = (workspaceId?: string) =>
				createTRPCProxyClient<RuntimeAppRouter>({
					links: [
						httpLink({
							url: `${origin}/api/trpc`,
							headers: workspaceId ? { "x-kanban-workspace-id": workspaceId } : {},
						}),
					],
				});

			const workspaceId = (await client().projects.list.query()).projects.find(
				(project) => project.path === repository.repositoryPath,
			)?.id;
			if (!workspaceId) throw new Error("隔离项目未注册");
			const scoped = client(workspaceId);
			captureRuntimeStateOnTestCompletion = async () => {
				writeFileSync(
					join(evidenceDirectory, "last-runtime-state.json"),
					JSON.stringify(await scoped.workspace.getState.query(), null, 2),
				);
			};
			stopTestTaskSessions = () => scoped.runtime.stopTaskSession.mutate({ taskId });
			const state = await scoped.workspace.getState.query();
			const backlog = state.board.columns.find((column) => column.id === "backlog");
			const card = backlog?.cards.find((candidate) => candidate.id === taskId);
			if (!backlog || !card) throw new Error("隔离主卡片不存在");
			await scoped.taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress.mutate({ taskId });
			await expect
				.poll(() => existsSync(join(repository.repositoryPath, `launch-${taskId}.json`)), { timeout: 15000 })
				.toBe(true);
			const nativeSourceId = "11111111-1111-4111-8111-111111111111";
			const sourceTranscriptPath = join(fixture.isolatedHomeDirectoryPath, `old-${mainAgentId}-transcript.jsonl`);
			writeFileSync(
				sourceTranscriptPath,
				mainAgentId === "codex"
					? `${JSON.stringify({ type: "session_meta", payload: { id: nativeSourceId, source: "cli" } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "已完成材料整理，等待接任。" } })}\n`
					: `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "已完成材料整理，等待接任。" }] } })}\n`,
			);
			await scoped.hooks.ingest.mutate({
				taskId,
				workspaceId,
				event: "agent_conversation_session_identity_observed",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: mainAgentId,
					nativeSessionId: nativeSourceId,
					transcriptPath: sourceTranscriptPath,
					observedAt: Date.now(),
				},
			});
			await scoped.hooks.ingest.mutate({
				taskId,
				workspaceId,
				event: "to_review",
				metadata: { source: mainAgentId, hookEventName: "Stop" },
			});

			let existingPeerId = "";
			if (isExistingTarget) {
				const started = await scoped.runtime.createTaskConversationSession.mutate({
					taskId,
					agentId: targetAgentId,
					sessionRole: "task_collaborator",
					requestedAgentSessionTransport: targetSessionTransport,
					...(targetAgentId === "omp" ? { modelId: "test/isolated-omp" } : {}),
					contextSource: "fresh",
					initialMessage: "既有协作工作",
					creationReason: "隔离浏览器验证已有会话接任",
					idempotencyKey: "existing-target",
					startInPlanMode: false,
				});
				expect(started.ok, JSON.stringify(started)).toBe(true);
				existingPeerId = started.creation?.taskConversationSessionId ?? "";
				assert(existingPeerId);
				await expect
					.poll(() => existsSync(join(repository.repositoryPath, `launch-${existingPeerId}.json`)), {
						timeout: 15000,
					})
					.toBe(true);
				await scoped.hooks.ingest.mutate({
					taskId: existingPeerId,
					workspaceId,
					event: "agent_conversation_session_identity_observed",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: targetAgentId,
						nativeSessionId: nativeCodexId,
						transcriptPath: targetTranscriptPath,
						observedAt: Date.now(),
					},
				});
				await scoped.hooks.ingest.mutate({
					taskId: existingPeerId,
					workspaceId,
					event: "to_review",
					metadata: { source: targetAgentId, hookEventName: "Stop" },
				});
			}
			if (handoverAction === "wait" || handoverAction === "force" || handoverAction === "override") {
				for (const id of [taskId, existingPeerId])
					await scoped.hooks.ingest.mutate({
						taskId: id,
						workspaceId,
						event: "to_in_progress",
						metadata: { source: id === taskId ? mainAgentId : targetAgentId, hookEventName: "PreToolUse" },
					});
			}
			const existingPeerLaunch = isExistingTarget
				? readFileSync(join(repository.repositoryPath, `launch-${existingPeerId}.json`), "utf8")
				: null;
			const requireFromWeb = createRequire(join(sourcePath, "web-ui/package.json"));
			const { chromium } = requireFromWeb("playwright-core") as { chromium: BrowserType };
			browser = await chromium.launch({ headless: true });
			const browserContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
			let page = await browserContext.newPage();
			page.setDefaultTimeout(20_000);
			const pageErrors: string[] = [];
			page.on("pageerror", (error) => pageErrors.push(error.message));
			await page.goto(`${origin}/${workspaceId}?task=${taskId}`);
			const onboarding = page.getByRole("dialog").filter({ hasText: "Get started" });
			await onboarding.waitFor({ state: "visible" });
			await onboarding.getByRole("button", { name: "关闭填写窗口", exact: true }).click();
			await page.getByLabel("工作台格位 1").selectOption("task_sessions");
			await page.screenshot({ path: join(evidenceDirectory, "sessions-before-handover.png") });
			writeFileSync(join(evidenceDirectory, "sessions-before-handover.html"), await page.content());
			await page.getByRole("button", { name: "交接主会话", exact: true }).click();
			await expect.poll(() => page.getByLabel("接收会话").inputValue()).toBe("new_codex_session");
			if (isExistingTarget) {
				await page.getByLabel("接收会话").selectOption(existingPeerId);
				await expect.poll(() => page.getByLabel("交接方式").inputValue()).toBe("clean_switch_without_prompt");
				if (handoverAction !== "clean_ready") {
					await page.getByLabel("交接方式").selectOption("send_handover_report");
				}
			} else {
				await page.getByLabel("目标 Agent").selectOption(targetAgentId);
			}
			if (handoverAction === "initial_prompt") {
				await page.getByLabel("上下文方式").selectOption("fresh_context_with_initial_prompt");
				expect(await page.getByLabel("补充交接说明").count()).toBe(0);
				const response = page.waitForResponse((res) => res.url().includes("requestTaskMainSessionHandover"));
				await page.getByRole("button", { name: "交接并预填原题", exact: true }).click();
				const received = await response;
				expect(received.ok(), await received.text()).toBe(true);
				await page.close();
				// 没有网页在线时只准备草稿，不投递。重新打开网页核对编辑器中的实际内容，再手动发送。
				await expect
					.poll(
						async () => (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record?.status,
						{ timeout: 30000 },
					)
					.toBe("awaiting_user_message");
				const accepted = (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record;
				assert(accepted);
				expect(accepted.materialDirectoryPath).toBeNull();
				const targetId = accepted.targetTaskConversationSessionId;
				const inputFile = join(repository.repositoryPath, `input-${targetId}.txt`);
				const readInput = () =>
					existsSync(inputFile) ? stripVTControlCharacters(readFileSync(inputFile, "utf8")) : "";
				expect(readInput().trim()).toBe("");
				const target = (await scoped.workspace.getState.query()).sessions[targetId];
				assert(target.runtimeSessionIncarnationId);
				writeFileSync(
					targetTranscriptPath,
					`${JSON.stringify({ type: "session_meta", payload: { id: nativeCodexId, source: "cli", cwd: target.workspacePath } })}\n`,
				);
				await scoped.hooks.ingest.mutate({
					taskId: targetId,
					workspaceId,
					event: "agent_conversation_session_identity_observed",
					hookRuntimeSessionIncarnationId: target.runtimeSessionIncarnationId,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: nativeCodexId,
						transcriptPath: targetTranscriptPath,
						observedAt: Date.now(),
					},
				});
				page = await browserContext.newPage();
				page.on("pageerror", (error) => pageErrors.push(error.message));
				await page.goto(`${origin}/${workspaceId}?task=${taskId}`);
				const composer = page.getByTestId("task-message-composer");
				await composer.getByRole("button").filter({ hasText: card.prompt }).click();
				expect(await composer.getByLabel("给这个会话写消息").inputValue()).toBe(card.prompt);
				expect(readInput().trim()).toBe("");
				await composer.getByRole("button", { name: "发送", exact: true }).click();
				await expect.poll(readInput, { timeout: 30000 }).toContain("\r");
				expect(readInput().replaceAll("\r", "").trim()).toBe(card.prompt);
				appendFileSync(
					targetTranscriptPath,
					`${JSON.stringify({
						type: "event_msg",
						timestamp: new Date().toISOString(),
						payload: {
							type: "item_completed",
							thread_id: nativeCodexId,
							turn_id: "turn-1",
							item: { type: "UserMessage", id: "input-1", content: [{ type: "text", text: card.prompt }] },
						},
					})}\n`,
				);
				await scoped.hooks.ingest.mutate({
					taskId: targetId,
					workspaceId,
					event: "to_in_progress",
					submittedPromptText: card.prompt,
					hookRuntimeSessionIncarnationId: target.runtimeSessionIncarnationId,
					metadata: { source: "codex", hookEventName: "UserPromptSubmit" },
				});
				await scoped.hooks.ingest.mutate({
					taskId: targetId,
					workspaceId,
					event: "to_review",
					hookRuntimeSessionIncarnationId: target.runtimeSessionIncarnationId,
					metadata: { source: "codex", hookEventName: "Stop", finalMessage: "已按原题开始" },
				});
				// 模拟 PTY 没有 Codex 控制端口，只能补证历史输入。该证据不会伪造实时接受事件或解除暂停。
				await expect
					.poll(
						async () =>
							(await scoped.workspace.getState.query()).sessions[targetId]
								.agentConversationPromptSubmissionAcceptance?.acceptedByHistoricalReconciliation,
						{ timeout: 30000 },
					)
					.toBe(true);
				expect((await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record?.status).toBe(
					"awaiting_user_message",
				);
				await page.getByLabel("工作台格位 1").selectOption("task_sessions");
				await page.getByRole("button", { name: "重新交接主会话", exact: true }).waitFor({ state: "visible" });
				await page.getByRole("button", { name: "已确认收到，解除暂停", exact: true }).click();
				await expect
					.poll(
						async () => (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record?.status,
					)
					.toBe("completed");
				expect(readInput().split(card.prompt)).toHaveLength(2);
				expect(pageErrors).toEqual([]);
				return;
			}
			if (handoverAction !== "clean_ready") {
				await page.getByLabel("补充交接说明").fill("真实浏览器交接验收：只读报告后等待用户。");
			}
			await page.screenshot({ path: join(evidenceDirectory, "handover-material-preview.png") });
			await page.getByRole("button", { name: "确认交接", exact: true }).click();
			if (handoverAction === "clean_ready") {
				await expect
					.poll(
						async () => (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record?.status,
						{ timeout: 30_000 },
					)
					.toBe("completed");
				const cleanRecord = (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record;
				assert(cleanRecord);
				expect(cleanRecord.handoverPromptMode).toBe("clean_switch_without_prompt");
				expect(cleanRecord.materialDirectoryPath).toBeNull();
				expect(cleanRecord.targetSessionStartupCompletedAt).toEqual(expect.any(Number));
				expect(cleanRecord.targetTaskConversationSessionId).toBe(existingPeerId);
				expect(existsSync(join(repository.repositoryPath, `input-${existingPeerId}.txt`))).toBe(false);
				expect(readFileSync(join(repository.repositoryPath, `launch-${existingPeerId}.json`), "utf8")).toBe(
					existingPeerLaunch,
				);
				const stateAfterClean = await scoped.workspace.getState.query();
				const cardAfterClean = stateAfterClean.board.columns
					.flatMap((column) => column.cards)
					.find((entry) => entry.id === taskId);
				expect(cardAfterClean?.mainTaskConversationSessionId).toBe(existingPeerId);
				expect(pageErrors).toEqual([]);
				return;
			}
			if (handoverAction === "wait" || handoverAction === "force" || handoverAction === "override") {
				for (const name of ["暂不交接", "等待两者都停下后自动交接", "中断并强制交接"])
					await expect.poll(() => page.getByRole("button", { name, exact: true }).count()).toBe(1);
				await expect.poll(() => page.getByText("正在生成：Agent 回合尚未结束。", { exact: true }).count()).toBe(2);
				await page.screenshot({
					path: join(evidenceDirectory, "three-handover-actions.png"),
					animations: "disabled",
				});
				await page.setViewportSize({ width: 390, height: 844 });
				for (const name of ["暂不交接", "等待两者都停下后自动交接", "中断并强制交接"]) {
					const bounds = await page.getByRole("button", { name, exact: true }).boundingBox();
					assert(bounds);
					expect(bounds.x).toBeGreaterThanOrEqual(0);
					expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
					expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
				}
				await page.screenshot({
					path: join(evidenceDirectory, "three-handover-actions-mobile.png"),
					animations: "disabled",
				});
				await page.setViewportSize({ width: 1600, height: 1000 });
				await page.getByRole("button", { name: "暂不交接", exact: true }).click();
				expect((await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record).toBeNull();
				await page.getByRole("button", { name: "交接主会话", exact: true }).click();
				await page.getByLabel("接收会话").selectOption(existingPeerId);
				await page.getByLabel("交接方式").selectOption("send_handover_report");
				await page.getByRole("button", { name: "确认交接", exact: true }).click();
				await page
					.getByRole("button", {
						name: handoverAction === "force" ? "中断并强制交接" : "等待两者都停下后自动交接",
						exact: true,
					})
					.click();
				if (handoverAction === "override") {
					const control = page.getByRole("button", { name: "查看阻塞并强制交接", exact: true });
					await control.first().waitFor({ state: "visible" });
					const waiting = (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record;
					expect(waiting?.status).toBe("waiting_for_sessions_to_stop");
					expect(
						await page
							.getByRole("button", { name: "等待两者都停下后自动交接", exact: true, includeHidden: true })
							.count(),
					).toBe(0);
					await control.first().click();
					await page.getByRole("button", { name: "确认中断并交接", exact: true }).click();
					await expect
						.poll(async () => (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record)
						.toMatchObject({
							handoverId: waiting?.handoverId,
							busySessionHandoverStrategy: "interrupt_blocking_sessions",
						});
				}
				if (handoverAction === "wait") {
					await expect
						.poll(
							async () =>
								(await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record?.status,
						)
						.toBe("waiting_for_sessions_to_stop");
					await page.close();
					for (const id of [taskId, existingPeerId])
						await scoped.hooks.ingest.mutate({
							taskId: id,
							workspaceId,
							event: "to_review",
							metadata: { source: id === taskId ? mainAgentId : targetAgentId, hookEventName: "Stop" },
						});
					page = await browserContext.newPage();
					page.setDefaultTimeout(20_000);
					page.on("pageerror", (error) => pageErrors.push(error.message));
					await page.goto(`${origin}/${workspaceId}?task=${taskId}`);
				}
			}

			await expect
				.poll(
					async () =>
						(await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record
							?.materialDirectoryPath,
					{ timeout: 30_000 },
				)
				.toBeTruthy();
			const record = (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record;
			if (!record) throw new Error("缺少已持久化的交接记录");
			let targetId = record.targetTaskConversationSessionId;
			let failedTargetId: string | undefined;
			if (isExistingTarget) {
				expect(targetId).toBe(existingPeerId);
				expect(record.destination).toEqual({
					kind: "existing_agent_session",
					agentId: targetAgentId,
					taskConversationSessionId: existingPeerId,
				});
				if (handoverAction === "force" || handoverAction === "override") {
					await expect
						.poll(() => readFileSync(join(repository.repositoryPath, `launch-${existingPeerId}.json`), "utf8"), {
							timeout: 30_000,
						})
						.not.toBe(existingPeerLaunch);
					const restarted = JSON.parse(
						readFileSync(join(repository.repositoryPath, `launch-${existingPeerId}.json`), "utf8"),
					) as { args: string[] };
					expect(restarted.args).toContain(nativeCodexId);
					expect(record.busySessionHandoverStrategy).toBe("interrupt_blocking_sessions");
					await scoped.hooks.ingest.mutate({
						taskId: existingPeerId,
						workspaceId,
						event: "to_review",
						metadata: { source: "codex", hookEventName: "Stop" },
					});
				} else
					expect(readFileSync(join(repository.repositoryPath, `launch-${existingPeerId}.json`), "utf8")).toBe(
						existingPeerLaunch,
					);
				expect(record.existingTargetSessionBinding?.sessionTransport).toBe(targetSessionTransport);
			}
			await expect
				.poll(() => existsSync(join(repository.repositoryPath, `launch-${targetId}.json`)), { timeout: 30_000 })
				.toBe(true);
			const observeTargetIdentity = async (id: string) => {
				await expect
					.poll(() => existsSync(join(repository.repositoryPath, `launch-${id}.json`)), { timeout: 30_000 })
					.toBe(true);
				await scoped.hooks.ingest.mutate({
					taskId: id,
					hookRuntimeSessionIncarnationId:
						(await scoped.workspace.getState.query()).sessions[id].runtimeSessionIncarnationId ?? undefined,
					workspaceId,
					event: "agent_conversation_session_identity_observed",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: targetAgentId,
						nativeSessionId: nativeCodexId,
						transcriptPath: targetTranscriptPath,
						observedAt: Date.now(),
					},
				});
			};
			await observeTargetIdentity(targetId);
			if (destinationKind === "new_codex_session") {
				failedTargetId = targetId;
				await expect
					.poll(
						async () => {
							const status = await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId });
							return status.record?.status === "failed" && status.recoveryAvailability?.canRecreateCodexSession;
						},
						{ timeout: 90_000 },
					)
					.toBe(true);
				expect(existsSync(join(repository.repositoryPath, "incorrect-input-before-codex-ready.txt"))).toBe(false);
				expect(
					(await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record?.automaticRecovery
						?.classification,
				).toBe("waiting_for_machine_evidence");
				await page.getByRole("button", { name: "新建 Codex 并重新交接", exact: true }).click();
				await expect
					.poll(() => page.getByText("旧汇报的提交结果无法确认，重新交接可能重复汇报。", { exact: true }).count())
					.toBe(1);
				await page.screenshot({
					path: join(evidenceDirectory, "recovery-confirmation-desktop.png"),
					animations: "disabled",
				});
				await page.getByRole("button", { name: "取消恢复", exact: true }).click();
				await page.setViewportSize({ width: 390, height: 844 });
				const mobileNavigationAndToolsToggle = page.getByRole("button", { name: /^(展开|收起)上方导航与工具$/u });
				await mobileNavigationAndToolsToggle.waitFor({ state: "visible" });
				if ((await mobileNavigationAndToolsToggle.getAttribute("aria-expanded")) === "false")
					await mobileNavigationAndToolsToggle.click();
				await page.getByRole("button", { name: "Sessions", exact: true }).click();
				await page.getByRole("button", { name: "新建 Codex 并重新交接", exact: true }).click();
				await page.screenshot({
					path: join(evidenceDirectory, "recovery-confirmation-mobile.png"),
					animations: "disabled",
				});
				await page.getByRole("button", { name: "确认新建并重新交接", exact: true }).click();
				await expect
					.poll(
						async () =>
							(await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record
								?.targetTaskConversationSessionId,
					)
					.not.toBe(failedTargetId);
				const recovered = (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record;
				if (!recovered) throw new Error("恢复后交接记录缺失");
				targetId = recovered.targetTaskConversationSessionId;
				await observeTargetIdentity(targetId);
				expect(recovered.recoveryReceipts).toHaveLength(1);
				const retained = await scoped.workspace.getState.query();
				expect(retained.sessions[failedTargetId]).toBeDefined();
				expect(retained.sessions[taskId].agentId).toBe(mainAgentId);
				await page.setViewportSize({ width: 1600, height: 1000 });
			}
			await expect
				.poll(
					async () => {
						const status = await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId });
						writeFileSync(
							join(evidenceDirectory, "last-report-delivery-state.json"),
							JSON.stringify({ status, state: await scoped.workspace.getState.query() }, null, 2),
						);
						if (status.record?.status === "failed") throw new Error(status.record.errorMessage ?? "交接失败");
						const file = join(repository.repositoryPath, `input-${targetId}.txt`);
						return existsSync(file) ? readFileSync(file, "utf8") : "";
					},
					{ timeout: 30_000 },
				)
				.toContain("KANBAN_MAIN_SESSION_HANDOVER_REPORT:");
			const submittedRecord = (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record;
			assert(submittedRecord);
			const expectedPrompt = renderTaskMainSessionHandoverReportPrompt(submittedRecord);
			const readSubmittedReportInput = () => {
				const input = stripVTControlCharacters(
					readFileSync(join(repository.repositoryPath, `input-${targetId}.txt`), "utf8"),
				);
				const start = input.indexOf(
					`${targetAgentId === "codex" ? "/plan " : ""}KANBAN_MAIN_SESSION_HANDOVER_REPORT:`,
				);
				return start < 0 ? "" : input.slice(start);
			};
			await expect
				.poll(() => readSubmittedReportInput().replaceAll("\r", "").trim(), { timeout: 30_000 })
				.toBe(expectedPrompt);
			// 仅在真实 PTY 已收到完整正文和提交键后，模拟原生接受记录；不能用报告标记代替接受证明。
			await expect.poll(readSubmittedReportInput).toContain("\r");
			expect(readSubmittedReportInput().split("KANBAN_MAIN_SESSION_HANDOVER_REPORT:")).toHaveLength(2);

			appendFileSync(
				targetTranscriptPath,
				`${JSON.stringify(
					targetAgentId === "codex"
						? {
								type: "event_msg",
								timestamp: new Date().toISOString(),
								payload: { type: "user_message", message: expectedPrompt.slice(6) },
							}
						: {
								type: "user",
								promptSource: "typed",
								uuid: "44444444-4444-4444-8444-444444444444",
								sessionId: nativeCodexId,
								cwd: repository.repositoryPath,
								timestamp: new Date().toISOString(),
								message: { role: "user", content: expectedPrompt },
							},
				)}\n`,
			);

			await scoped.hooks.ingest.mutate({
				taskId: targetId,
				workspaceId,
				event: "agent_conversation_session_identity_observed",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: targetAgentId,
					nativeSessionId: nativeCodexId,
					transcriptPath: targetTranscriptPath,
					observedAt: Date.now(),
				},
			});
			await scoped.hooks.ingest.mutate({
				taskId: targetId,
				workspaceId,
				event: "to_in_progress",
				submittedPromptText: targetAgentId === "codex" ? expectedPrompt.slice(6) : expectedPrompt,
				metadata: { source: targetAgentId, hookEventName: "UserPromptSubmit" },
			});
			await scoped.hooks.ingest.mutate({
				taskId: targetId,
				workspaceId,
				event: "to_review",
				metadata: {
					source: targetAgentId,
					hookEventName: "Stop",
					finalMessage: "计划总览：核对原计划。已经实现：材料已读取。有待进行：等待用户。",
				},
			});
			await expect
				.poll(
					async () => (await scoped.runtime.getTaskMainSessionHandoverStatus.query({ taskId })).record?.status,
					{ timeout: 30_000 },
				)
				.toBe("awaiting_user_message");
			await page.reload();
			await page.getByLabel("工作台格位 1").selectOption("task_sessions");
			await expect.poll(() => page.getByText("前主会话", { exact: true }).count()).toBe(failedTargetId ? 2 : 1);
			await page.screenshot({ path: join(evidenceDirectory, "codex-main-former-source.png") });
			const beforeLateHook = await scoped.workspace.getState.query();
			const columnOfTask = (state: typeof beforeLateHook) =>
				state.board.columns.find((column) => column.cards.some((entry) => entry.id === taskId))?.id;
			await scoped.hooks.ingest.mutate({
				taskId,
				workspaceId,
				event: "to_in_progress",
				metadata: { source: mainAgentId, hookEventName: "PreToolUse" },
			});
			await scoped.hooks.ingest.mutate({
				taskId,
				workspaceId,
				event: "to_review",
				metadata: { source: mainAgentId, hookEventName: "Stop", finalMessage: "迟到的原会话消息" },
			});
			const afterLateHook = await scoped.workspace.getState.query();
			expect(columnOfTask(afterLateHook)).toBe(columnOfTask(beforeLateHook));
			expect(afterLateHook.sessions[targetId].agentId).toBe(targetAgentId);
			expect(afterLateHook.sessions[taskId].taskConversationSessionMetadata?.taskConversationSessionRole).toBe(
				"task_collaborator",
			);
			await browser.close();
			browser = undefined;
			const targetBeforeRuntimeRestart = (await scoped.workspace.getState.query()).sessions[targetId];
			runtime.kill("SIGINT");
			expect(await waitForChildProcessExit(runtime, 15_000)).toBe(true);
			runtime = await startRuntime();
			const coldState = await scoped.workspace.getState.query();
			expect(
				coldState.board.columns.flatMap((column) => column.cards).find((entry) => entry.id === taskId)
					?.mainTaskConversationSessionId,
			).toBe(targetId);
			const restarted = await scoped.runtime.startTaskSession.mutate({
				taskId,
				agentId: "claude",
				baseRef: card.baseRef,
				prompt: "绝不能重投旧 Claude 原始 prompt",
				worktreeMode: "inplace",
			});
			expect(restarted.ok, restarted.error).toBe(true);
			expect(restarted.summary?.taskId).toBe(targetId);
			expect(restarted.summary?.agentId).toBe(targetAgentId);
			if (targetSessionTransport === "acp_stdio_subprocess") {
				const methods = readFileSync(join(repository.repositoryPath, `acp-methods-${targetId}.jsonl`), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(methods.filter((entry) => entry.method === "session/load")).toEqual([
					{ method: "session/load", sessionId: nativeCodexId },
				]);
				expect(methods.filter((entry) => entry.method === "session/fork")).toHaveLength(0);
			} else if (
				targetBeforeRuntimeRestart.pid !== null &&
				restarted.summary?.runtimeSessionIncarnationId === targetBeforeRuntimeRestart.runtimeSessionIncarnationId &&
				restarted.summary?.pid === targetBeforeRuntimeRestart.pid &&
				restarted.summary?.startedAt === targetBeforeRuntimeRestart.startedAt
			) {
				// 独立 PTY host 可接回原活体；保持同一代际时不会产生新的 resume argv。
				expect(restarted.summary?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(nativeCodexId);
			} else {
				await expect
					.poll(
						() =>
							JSON.parse(readFileSync(join(repository.repositoryPath, `launch-${targetId}.json`), "utf8")).args,
						{ timeout: 20_000 },
					)
					.toContain("22222222-2222-4222-8222-222222222222");
			}
			expect(pageErrors).toEqual([]);
			writeFileSync(
				join(evidenceDirectory, "handover-result.json"),
				JSON.stringify(
					{
						taskId,
						targetId,
						failedTargetId,
						pageErrors,
						lateHookIsolationVerified: true,
						coldResumeVerified: true,
					},
					null,
					2,
				),
			);
		} finally {
			try {
				await captureRuntimeStateOnTestCompletion?.().catch(() => {});
				await stopTestTaskSessions?.();
			} finally {
				await browser?.close();
				runtime.kill("SIGINT");
				await waitForChildProcessExit(runtime, 15_000);
				fixture.cleanup();
			}
		}
	},
	180_000,
);
