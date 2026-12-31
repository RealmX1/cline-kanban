import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createTRPCProxyClient, httpLink } from "@trpc/client";
import { afterEach, expect, it } from "vitest";
import { extractSubmittedUserPromptFromTranscriptRecord } from "../../src/agent-session-history/submitted-user-prompt-transcript-record-parser";
import {
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
	resolveTaskMessageNativeAcceptance,
} from "../../src/core/task-message-injection-ledger";
import type { RuntimeAppRouter } from "../../src/trpc/app-router";
import { BROWSER_UTTERANCE_SCHEMA_VERSION, collectBrowserRecord } from "../../src/user-intent-records/browser-records";
import { formatDecisionReference, proposeDecision } from "../../src/user-intent-records/decision-ledger";
import { createRecordsStorage } from "../../src/user-intent-records/records-storage";
import { loadUtteranceIndex, sha256Hex } from "../../src/user-intent-records/utterance-index";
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

async function priorDecision(home: string, instanceId: string, text: string) {
	const storage = createRecordsStorage(join(home, "intent"));
	const sessionId = randomUUID();
	await collectBrowserRecord(
		storage,
		{
			v: BROWSER_UTTERANCE_SCHEMA_VERSION,
			instanceId,
			recordId: randomUUID(),
			browserSessionId: sessionId,
			channel: "conversation",
			kind: "message",
			recordedAt: Date.parse("2025-03-02T06:00:00Z"),
			entries: [{ text, composed: false }],
		},
		{ actor: "verified_browser", sessionId, rejectText: () => false },
	);
	const { utterances } = await loadUtteranceIndex(storage);
	const u = utterances.find((u) => u.text === text);
	if (!u) throw Error("没有找到另一会话的合成原话");
	return formatDecisionReference(
		await proposeDecision(storage, utterances, {
			content: text,
			strength: "stated_on_its_own",
			recordedBy: null,
			quotes: [{ source: "utterance_index", utteranceId: u.utteranceId, quoteText: text }],
		}),
	);
}

function nativeInputs(home: string, dir: string, instanceId: string, thread: string) {
	const root = join(dir, sha256Hex(instanceId));
	const file = readdirSync(root).find((name) => name.startsWith("trial-evidence-"));
	if (!file) throw Error("缺回读记录");
	const { windows } = JSON.parse(readFileSync(join(root, file), "utf8"));
	const native = windows[0]?.native;
	expect(native?.thread).toBe(thread);
	const transcript = realpathSync(native.path);
	if (!transcript.startsWith(realpathSync(home) + "/")) throw Error("转录路径不在隔离实例内");
	const inputs: string[] = [];
	for (const line of readFileSync(transcript, "utf8").split("\n").slice(0, -1)) {
		const { payload } = JSON.parse(line);
		if (payload?.type !== "item_completed" || payload.thread_id !== thread || payload.item?.type !== "UserMessage")
			continue;
		const first = extractSubmittedUserPromptFromTranscriptRecord("codex", {
			type: "response_item",
			payload: { type: "message", role: "user", content: payload.item.content },
		});
		if (first) inputs.push(first.text);
	}
	return inputs;
}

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
				const prompt = "这次校对只看目录。只回复实际核对的项目。不要调用工具、编辑文件或提交。";
				const task = await add("样书校对", prompt, creator.taskId);
				const reference =
					process.env.KANBAN_TRIAL_TEST_REFERENCE === "1"
						? await priorDecision(home, instanceId, text)
						: undefined;
				const dir = join(home, ".cline", "kanban", "chief-of-staff");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				writeFileSync(
					join(dir, "trial.json"),
					JSON.stringify({ version: 1, instanceId, port: Number(port), task, creator, reference }),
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
					const start = Date.now();
					await chat.getByRole("button", { name: "发送", exact: true }).click();
					return start;
				};
				const take = (name: string) => page.screenshot({ path: join(evidence, `${name}.png`) });
				try {
					await open();
					await button("全局 Agent 试用").click();
					await button("仅查看").click();
					await bar.getByText(/仅查看，不会/).waitFor();
					await button("启动全局 Agent").click();
					if (!reference) await say(text);
					await button("确认并开始这张卡").waitFor();
					expect(await bar.textContent()).toContain(text);
					await take("preview");
					await button("确认并开始这张卡").click();
					await bar.getByText("全局 Agent 正在跟进", { exact: true }).waitFor();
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
					await bar.getByText("全局 Agent 正在跟进", { exact: true }).waitFor();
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
						"原讨论中的全局 Agent 收到回报",
						async () => (await bar.textContent())?.includes("全局 Agent 已收到") === true,
					);
					await take("recovered");
					await wait(
						"整条首轮原生回执",
						async () => (await bar.textContent())?.includes("执行卡已收到任务") === true,
					);
					const thread = before?.nativeConversationSessionId ?? "";
					const [first] = nativeInputs(home, dir, instanceId, thread);
					expect(first).toContain(prompt);
					expect(first).toContain(text);
					expect(first).toContain("## 全局 Agent 试用的现行要求");
					expect(first).toContain("不把附问当作指令");
					expect(first).toMatch(/依据 D-[a-z0-9]{4}@1/u);
					if (reference) expect(first).toContain(reference);
					await page.setViewportSize({ width: 1440, height: 900 });
					const question = "先前约定检查书稿的哪部分？如今进度如何？";
					const sentAt = await say(question);
					const answer = chat.locator("article[data-input]").filter({ hasText: question });
					const details = answer.locator("details").filter({ hasText: "本次查询" });
					await details.locator("summary").waitFor();
					writeFileSync(join(evidence, "answer-ms.txt"), String(Date.now() - sentAt));
					expect(await details.getAttribute("open")).toBeNull();
					expect(await answer.innerText()).not.toContain("退回程序查证");
					expect(await answer.innerText()).toContain("标题");
					expect(await answer.innerText()).not.toContain("本次查询");
					expect((await answer.innerText()).length).toBeLessThan(640);
					await take("short-answer");
					await details.locator("summary").click();
					expect(await details.innerText()).toContain("决定及其依据");
					expect(await details.innerText()).toContain("试用卡《样书校对》");
					if (reference)
						expect(await details.innerText()).toContain(
							new Date("2025-03-02T06:00:00Z").toLocaleDateString("sv-SE"),
						);
					await take("lookup");
					if (reference) await button("另开干净讨论").click();
					const correction = reference
						? "我改主意了，这次只看日期，不再看标题。"
						: "校对范围改为只看日期。执行卡处于什么状态？";
					await say(correction);
					if (reference) {
						const message = chat.locator("article[data-input]").filter({ hasText: correction });
						await message.getByText(/这句没有算作对这张卡的改口/).waitFor();
						await take("outside");
						await message.getByRole("button", { name: "按这张卡的改口核对" }).click();
						await message.getByText(/已按这句原话更新要求/).waitFor();
					}
					await wait("新要求取代旧决定", async () =>
						(
							await invoke(["user-intent", "dependencies", "--task-id", task.taskId, "--project-path", repo])
						).includes("取代"),
					);
					const notificationRecords = async () =>
						(
							await readTaskMessageInjectionLedger(
								getTaskMessageInjectionLedgerPath(join(home, ".cline", "kanban", "workspaces", workspaceId)),
							)
						).filter(
							(r) =>
								r.source === "chief_of_staff" &&
								r.task_id === task.taskId &&
								r.idempotency_key.startsWith("user-intent-"),
						);
					await wait("改口通知原生接受", async () => {
						const records = await notificationRecords();
						if (records.length !== 1) return false;
						const [notice] = records;
						if (notice.attempt_id !== task.taskId) return false;
						if (resolveTaskMessageNativeAcceptance(notice))
							return (
								(notice.codex_native_prompt_delivery_evidence?.nativeSessionId ??
									notice.codex_native_prompt_delivery_operation?.historicalAcceptanceEvidence
										?.nativeSessionId) === thread
							);
						if (notice.terminal_delivery_status !== "delivered_and_submit_confirmed") return false;
						const noticeId = /^user-intent-(N-[a-f0-9]{10})-1$/u.exec(notice.idempotency_key)?.[1];
						return (
							!!noticeId &&
							nativeInputs(home, dir, instanceId, thread)
								.slice(1)
								.some(
									(text) =>
										text.startsWith(`【改口通知 ${noticeId}】`) &&
										text.includes(correction) &&
										sha256Hex(text) === notice.prompt_sha256,
								)
						);
					});
					await wait(
						"试用回报核实执行卡收到通知",
						async () => (await bar.textContent())?.includes("执行卡已收到跟进消息") === true,
					);
					await button("紧急停写").click();
					await bar.getByText("试用已暂停，需要你重新确认").waitFor();
					await button("重新确认").waitFor();
					expect(await bar.textContent()).toContain(correction);
					await take("after-change");
					await button("重新确认").click();
					await bar.getByText("全局 Agent 正在跟进", { exact: true }).waitFor();
					expect((await ownership())?.nativeConversationSessionId).toBe(before?.nativeConversationSessionId);
					expect(await notificationRecords()).toHaveLength(1);
					await button("紧急停写").click();
					await bar.getByText("试用已暂停，需要你重新确认").waitFor();
					await button("停止全局 Agent").click();
					await page.goto(`${origin}/${workspaceId}?task=${task.taskId}`);
					const composer = page.getByTestId("task-message-composer").filter({ visible: true }).first();
					const blocked = composer.getByText("这张卡由全局 Agent 管理。要直接给执行卡发消息，请先结束试用。");
					await blocked.waitFor();
					const message = { taskId: task.taskId, text: "已结束校对，无需修改。请回复收到。" };
					await expect(api.runtime.sendTaskChatMessage.mutate(message)).rejects.toThrow("先结束试用");
					await take("take-back");
					await composer.getByRole("button", { name: "结束试用" }).click();
					await blocked.waitFor({ state: "detached" });
					expect((await api.runtime.sendTaskChatMessage.mutate(message)).ok).toBe(true);
					await open();
					await button("全局 Agent 试用").click();
					await bar.getByText("试用已结束", { exact: true }).waitFor();
					const cards = (await state()).board.columns.flatMap((c) => c.cards);
					expect(cards).toHaveLength(2);
					expect(cards.find((c) => c.id === task.taskId)).toMatchObject({
						title: "样书校对",
						prompt,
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
