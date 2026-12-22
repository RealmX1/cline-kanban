import { type ChildProcess, execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createTRPCProxyClient, httpLink } from "@trpc/client";
import { afterEach, expect, it } from "vitest";
import type { RuntimeAppRouter } from "../../src/trpc/app-router";
import type { Browser, BrowserType } from "../../web-ui/node_modules/playwright-core";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { waitForConditionWithinLoadSensitiveTwoTierDeadline } from "../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { registerExistingProjectInIsolatedFixtureHome } from "./isolated-workspace-home-fixture";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	hasChildProcessExited,
	waitForChildProcessExit,
	waitForRuntimeServerStartupBannerOrSigkillChild,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(() => children.sigkillEveryStillRunningChildProcessAndWaitForExit(), 30000);

// 仅在隔离构建产物中显式调用真实模型。日常本机与列车不借用用户登录。
it.skipIf(process.env.KANBAN_RUN_CHIEF_TRIAL_BROWSER_CHECK !== "1")(
	"本人只签一张原卡，重启保留终端并按原讨论补收，最后拿回原卡",
	async (testContext) => {
		const checkout = resolve(import.meta.dirname, "../..");
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const home = fixture.isolatedHomeDirectoryPath;
		const auth = process.env.KANBAN_TRIAL_TEST_AUTH_FILE;
		const codex = process.env.KANBAN_TRIAL_TEST_CODEX;
		const evidence = process.env.KANBAN_TRIAL_TEST_OUTPUT;
		let browser: Browser | undefined;
		let runtime: ChildProcess | undefined;
		try {
			if (!auth || !codex || !evidence) throw Error("需要显式设置隔离测试的模型、登录文件和证据目录");
			const { repositoryPath: repo, ...project } = fixture.createNonBareRepository({
				repositoryDirectoryName: "paper",
				initialBranchName: "main",
			});
			writeFileSync(join(repo, "example.txt"), "sample\n");
			project.commitAllRepositoryFilesAtDate({
				message: "样例数据",
				authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
			});
			await registerExistingProjectInIsolatedFixtureHome(fixture, repo);
			const model = join(home, ".codex");
			const bin = join(home, "bin");
			for (const dir of [model, bin, evidence]) mkdirSync(dir, { mode: 0o700, recursive: true });
			copyFileSync(auth, join(model, "auth.json"));
			const cache = join(dirname(auth), "models_cache.json");
			if (existsSync(cache)) copyFileSync(cache, join(model, "models_cache.json"));
			writeFileSync(
				join(model, "config.toml"),
				'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "low"\ncheck_for_update_on_startup = false\n',
			);
			symlinkSync(codex, join(bin, "codex"));
			const socket = createServer();
			await new Promise<void>((res) => socket.listen(0, "127.0.0.1", res));
			const addr = socket.address();
			await new Promise<void>((res) => socket.close(() => res()));
			if (!addr || typeof addr === "string" || [3484, 3485].includes(addr.port)) throw Error("没有隔离端口");
			const port = String(addr.port);
			const environment = fixture.createIsolatedChildProcessEnvironment();
			for (const k of Object.keys(environment))
				if (/^(KANBAN_|CLINE_|CODEX_|OPENAI_|ANTHROPIC_|CLAUDE_|TMUX)/u.test(k)) delete environment[k];
			Object.assign(environment, {
				HOME: home,
				USERPROFILE: home,
				CODEX_HOME: model,
				PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
				KANBAN_RUNTIME_PORT: port,
				KANBAN_RUNTIME_HOST: "127.0.0.1",
				KANBAN_AGENT_SESSION_PTY_HOST_MODE: "enabled",
				KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(home, "relations"),
				KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT: join(home, "intent"),
			});
			const cli = join(checkout, "dist/cli.js");
			const invoke = async (args: string[], extra: NodeJS.ProcessEnv = {}) =>
				(
					await promisify(execFile)(process.execPath, [cli, ...args], {
						cwd: repo,
						env: { ...environment, ...extra },
						timeout: 45000,
						maxBuffer: 1_000_000,
					})
				).stdout;
			const origin = `http://127.0.0.1:${port}`;
			const client = (id?: string) =>
				createTRPCProxyClient<RuntimeAppRouter>({
					links: [httpLink({ url: `${origin}/api/trpc`, headers: id ? { "x-kanban-workspace-id": id } : {} })],
				});
			const run = async () => {
				runtime = children.register(
					spawn(process.execPath, [cli, "--port", port, "--host", "127.0.0.1", "--no-open"], {
						cwd: repo,
						env: environment,
						stdio: ["ignore", "pipe", "pipe"],
					}),
				);
				await waitForRuntimeServerStartupBannerOrSigkillChild(runtime, 60000);
			};
			const restart = async () => {
				if (!runtime || hasChildProcessExited(runtime)) throw Error("隔离实例已退出");
				await invoke(["runtime", "handover-restart", "--wait-for-successor-seconds", "0"]);
				expect(await waitForChildProcessExit(runtime, 45000)).toBe(true);
				await run();
			};
			const wait = (description: string, check: () => Promise<boolean>) =>
				waitForConditionWithinLoadSensitiveTwoTierDeadline(
					testContext,
					{
						waitedForDescription: description,
						softDeadlineMsExpectedOnUncontendedHost: 15000,
						hardDeadlineMsOnlyExplainedByRealHangOrRegression: 150000,
					},
					check,
					{ pollIntervalMs: 600 },
				);
			try {
				await run();
				const workspaceId = (await client().projects.list.query()).projects.find((p) => p.path === repo)?.id;
				if (!workspaceId) throw Error("隔离项目未注册");
				const instanceId = (await client().peerInstanceAccess.getLocalInstanceOverview.query()).identity
					.persistentKanbanInstanceId;
				const api = client(workspaceId);
				const state = () => api.workspace.getState.query();
				async function add(title: string, prompt: string, parent?: string) {
					const result = JSON.parse(
						await invoke(
							[
								"task",
								"create",
								"--project-path",
								repo,
								"--title",
								title,
								"--prompt",
								prompt,
								"--agent-id",
								"codex",
								"--model",
								"gpt-6.3-astra",
								"--start-in-plan-mode",
								"false",
								"--task-agent-permission-mode",
								"auto_approve_file_edits_only",
							],
							parent
								? {
										KANBAN_TASK_ID: parent,
										KANBAN_HOOK_WORKSPACE_ID: workspaceId,
										KANBAN_TASK_CONVERSATION_SESSION_ID: parent,
										KANBAN_PROJECT_PATH: repo,
									}
								: {},
						),
					) as { task: { id: string } };
					const card = (await state()).board.columns.flatMap((c) => c.cards).find((c) => c.id === result.task.id);
					if (!card) throw Error("原卡不存在");
					return { taskId: card.id, taskCreatedAt: card.createdAt, workspaceId };
				}
				const creator = await add("编辑", "整理合成样例。");
				const text = "这次校对只看标题。";
				const task = await add(
					"样书校对",
					`${text}只回复标题已核对。不要调用工具、编辑文件或提交。`,
					creator.taskId,
				);
				const dir = join(home, ".cline", "kanban", "chief-of-staff");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				writeFileSync(
					join(dir, "trial.json"),
					JSON.stringify({ version: 1, instanceId, port: Number(port), task, creator }),
					{ mode: 0o600 },
				);
				await restart();
				await expect(client().chiefTrial.status.mutate({})).rejects.toThrow();
				const { chromium } = createRequire(join(checkout, "web-ui/package.json"))("playwright-core") as {
					chromium: BrowserType;
				};
				browser = await chromium.launch({ headless: true });
				const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
				await page.addInitScript(() => localStorage.setItem("kanban.onboarding.dialog.shown", "true"));
				page.setDefaultTimeout(90000);
				const open = () => page.goto(`${origin}/?view=cockpit`);
				const button = (name: string) => page.getByRole("button", { name, exact: true });
				const bar = page.getByTestId("chief-trial");
				const chat = page.getByTestId("embedded-conversation");
				const say = async (value: string) => {
					const box = chat.getByLabel("消息", { exact: true });
					await box.click();
					await page.keyboard.insertText(value);
					await chat.getByRole("button", { name: "发送", exact: true }).click();
				};
				const take = (name: string) => page.screenshot({ path: join(evidence, `${name}.png`) });
				try {
					await open();
					await button("仅查看").click();
					await bar.getByText(/仅查看，不会/).waitFor();
					await button("启动助理").click();
					await say(text);
					await button("确认并开始这张卡").waitFor();
					await take("preview");
					await button("确认并开始这张卡").click();
					await bar.getByText("助理正在跟进", { exact: true }).waitFor();
					const ownership = async () =>
						(await client().runtime.getAgentSessionPtyHostDiagnostics.query()).runtimePtySessions.find(
							(s) => s.workspaceId === workspaceId && s.conversationSessionId === task.taskId,
						);
					await wait("原生执行卡独立托管", async () => !!(await ownership())?.nativeConversationSessionId);
					const before = await ownership();
					expect(before?.ownership).toBe("independent_host");
					await take("started");
					await restart();
					await page.setViewportSize({ width: 390, height: 844 });
					// 原页等服务恢复，不通过重新加载掩盖会话续接问题。
					await bar.getByText("试用已暂停，需要你重新确认").waitFor();
					await take("paused");
					await button("重新确认").click();
					await bar.getByText("助理正在跟进", { exact: true }).waitFor();
					await wait("同一执行卡保活", async () => !!(await ownership())?.nativeConversationSessionId);
					const after = await ownership();
					for (const key of [
						"processId",
						"processStartedAtEpochMs",
						"nativeConversationSessionId",
						"hostedSessionKey",
					] as const) {
						expect(before?.[key]).toBeTruthy();
						expect(after?.[key]).toBe(before?.[key]);
					}
					await wait(
						"回报由原助理线程接收",
						async () => (await bar.textContent())?.includes("助理已收到") === true,
					);
					await take("recovered");
					await page.setViewportSize({ width: 1440, height: 900 });
					await say("我改主意了，这次只看日期，不再看标题。");
					await wait("新要求取代旧决定", async () =>
						(
							await invoke(["user-intent", "dependencies", "--task-id", task.taskId, "--project-path", repo])
						).includes("取代"),
					);
					await button("紧急停写").click();
					await bar.getByText("试用已暂停，需要你重新确认").waitFor();
					await button("停止助理").click();
					await page.goto(`${origin}/${workspaceId}?task=${task.taskId}`);
					const composer = page.getByTestId("task-message-composer").filter({ visible: true }).first();
					const blocked = composer.getByText("这张卡现在由助理管，要直接跟它说话，先结束试用。");
					await blocked.waitFor();
					const message = { taskId: task.taskId, text: "已结束校对，无需修改。请回复收到。" };
					await expect(api.runtime.sendTaskChatMessage.mutate(message)).rejects.toThrow("先结束试用");
					await take("take-back");
					await composer.getByRole("button", { name: "结束试用" }).click();
					await blocked.waitFor({ state: "detached" });
					expect((await api.runtime.sendTaskChatMessage.mutate(message)).ok).toBe(true);
					await open();
					await bar.getByText("试用已结束", { exact: true }).waitFor();
					const cards = (await state()).board.columns.flatMap((c) => c.cards);
					expect(cards).toHaveLength(2);
					expect(cards.find((c) => c.id === task.taskId)).toMatchObject({
						title: "样书校对",
						createdAt: task.taskCreatedAt,
					});
					await take("ended");
				} catch (error) {
					await take("failure").catch(() => {});
					throw error;
				}
			} finally {
				await browser?.close();
				if (runtime && !hasChildProcessExited(runtime)) {
					await invoke(["runtime", "stop", "--terminate-hosted-agent-sessions"]).catch(() => undefined);
					await waitForChildProcessExit(runtime, 25000);
				}
			}
		} finally {
			await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
			fixture.cleanup();
		}
	},
	780000,
);
