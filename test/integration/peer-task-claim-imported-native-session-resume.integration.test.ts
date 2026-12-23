import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { nodeScriptHeader } from "../utilities/node-script-header";
import {
	computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts,
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForRuntimeServerStartupBannerOrSigkillChild,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

// 731ea 端到端回归：跨实例认领导入的 Claude 主会话，在本机从各个程序化入口唤醒时都按认领时记录的原生身份续接。
// 事故原型：ad16b 认领后 `kanban task start` 唤醒 e3357，Kanban 以 Initial Prompt 全新开局（51d9bb43），
// 没有续接记录的 b9b3ffe9。这里用两个各有独立 HOME、端口与 Claude 配置目录的真实 runtime 复现：
//   - `task start` 对已有对话的认领卡拒绝全新开局，指向 `task resume`，不拉起任何进程；
//   - `task resume` 以 `--resume <导入的原生 id>` 续接，不重投 Initial Prompt，身份不变；
//   - `task message` 唤醒另一张认领卡（本机从未启动过），同样按导入的原生 id 续接。
// 假 claude 会读 `--settings` 里 Kanban 注入的 hook 命令并执行，写出转录，借此产生真实的原生身份；每次启动的 argv
// 记进证据文件，断言据此判断「续接还是全新开局」。

const requireFromHere = createRequire(import.meta.url);
const tsxLoaderImportSpecifier = pathToFileURL(requireFromHere.resolve("tsx")).href;
const cliEntrypoint = resolve(process.cwd(), "src/cli.ts");
// 项目名也计入 Claude 的单层目录名，刻意取短。
const SHARED_PROJECT_DIRECTORY_NAME = "cfx";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
}, 30_000);

// 假 claude：`--version` 供 agent 检测；其余启动按 `--resume` 决定会话 id，写一份最小转录，执行 SessionStart hook
// 上报身份；全新开局（argv 末尾带 prompt）时再走一轮 UserPromptSubmit → Stop，让会话停在等用户审查。之后从 stdin
// 收到以回车结尾的输入时，同样记一轮。不调用任何真实模型。
const FAKE_CLAUDE_SOURCE = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const evidenceFile = process.argv[1] + ".launches.jsonl";
process.on("uncaughtException", (error) => {
	fs.appendFileSync(process.argv[1] + ".errors.log", String(error && error.stack ? error.stack : error) + "\n");
	process.exit(1);
});
const argv = process.argv.slice(2);
if (argv.includes("--version")) {
	process.stdout.write("2.1.20 (Claude Code)\n");
	process.exit(0);
}
// 续跑前的后台会话预检会问 \`claude agents --json\`：没有后台会话。不算一次启动。
if (argv[0] === "agents") {
	process.stdout.write("[]\n");
	process.exit(0);
}
const optionValue = (name) => {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
};
const resumedSessionId = optionValue("--resume");
const sessionId = resumedSessionId ?? crypto.randomUUID();
const prompt = resumedSessionId ? null : argv[argv.length - 1];
const cwd = fs.realpathSync(process.cwd());
fs.appendFileSync(
	evidenceFile,
	JSON.stringify({ argv, cwd, sessionId, resumedSessionId: resumedSessionId ?? null }) + "\n",
);
const projectDirectory = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(require("node:os").homedir(), ".claude"), "projects", path.resolve(cwd).replace(/[^a-zA-Z0-9]/gu, "-"));
fs.mkdirSync(projectDirectory, { recursive: true });
const transcriptPath = path.join(projectDirectory, sessionId + ".jsonl");
const appendTranscript = (record) =>
	fs.appendFileSync(transcriptPath, JSON.stringify({ sessionId, cwd, timestamp: new Date().toISOString(), uuid: crypto.randomUUID(), ...record }) + "\n");
const settingsPath = optionValue("--settings");
const hooks = settingsPath ? JSON.parse(fs.readFileSync(settingsPath, "utf8")).hooks ?? {} : {};
const runHook = (eventName, extra) => {
	for (const group of hooks[eventName] ?? []) {
		for (const hook of group.hooks ?? []) {
			try {
				childProcess.execSync(hook.command, {
					input: JSON.stringify({ session_id: sessionId, transcript_path: transcriptPath, cwd, hook_event_name: eventName, ...extra }),
					env: process.env,
					shell: "/bin/sh",
					stdio: ["pipe", "ignore", "ignore"],
				});
			} catch {}
		}
	}
};
const readyScreen = 'Claude Code\r\n────────────────────────────────────────\r\n❯\u00a0\x1b[7mT\x1b[27;2mry "explain this code"\x1b[22m\r\n────────────────────────────────────────\x1b[1A\r\x1b[2C';
const runTurn = (text) => {
	appendTranscript({ type: "user", promptSource: "typed", message: { role: "user", content: text } });
	runHook("UserPromptSubmit", { prompt: text });
	appendTranscript({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "已收到：" + text }] } });
	runHook("Stop", { stop_hook_active: false });
	process.stdout.write("\r\n" + readyScreen);
};
if (!fs.existsSync(transcriptPath)) appendTranscript({ type: "summary", summary: "fake claude conversation" });
// 真实 claude 启动要几秒；首轮稍等再跑，免得接受证据早于 Kanban 登记这条首条消息的投递。
setTimeout(() => {
	runHook("SessionStart", { source: resumedSessionId ? "resume" : "startup" });
	// Kanban 按 Claude 的启动画面与输入框提示判断就绪，之后才往 PTY 投递消息。
	process.stdout.write(readyScreen);
	if (prompt) setTimeout(() => runTurn(prompt), 1500);
}, 1000);
let pending = "";
process.stdin.on("data", (chunk) => {
	pending += String(chunk);
	if (/[\r\n]$/u.test(pending)) {
		const text = pending.replace(/\u001b\[[0-9;?]*[A-Za-z~]/gu, "").replace(/\u001b\[20[01]~/gu, "").trim();
		pending = "";
		if (text) runTurn(text);
	}
});
process.stdin.resume();
setInterval(() => {}, 1000);
`;

async function findFreeLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const address = server.address();
	await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
	if (!address || typeof address === "string") throw new Error("未取得空闲端口");
	return address.port;
}

interface CliResult {
	exitCode: number | null;
	json: Record<string, unknown>;
}

interface FakeClaudeLaunch {
	argv: string[];
	cwd: string;
	sessionId: string;
	resumedSessionId: string | null;
}

interface IsolatedInstance {
	repository: IsolatedGitTestRepository;
	runtime: ChildProcess;
	cli: (...args: string[]) => Promise<CliResult>;
	readFakeClaudeLaunches: () => Promise<FakeClaudeLaunch[]>;
	readFakeClaudeErrors: () => Promise<string>;
}

async function startIsolatedInstance(): Promise<IsolatedInstance> {
	// Claude 把工作树绝对路径编码成单个目录名。给夹具根到 cfx 的路径（当前 99 字节）留出余量，
	// 通常沿用 canary 的临时目录以便兜底清理，只有路径过深时才改用短父目录。
	const fixture = createIsolatedGitTestWorkspaceFixture({
		fixtureRootParentDirectoryPath: Buffer.byteLength(await realpath(tmpdir())) + 110 > 255 ? "/tmp" : undefined,
	});
	const repository = fixture.createNonBareRepository({
		repositoryDirectoryName: SHARED_PROJECT_DIRECTORY_NAME,
		initialBranchName: "main",
	});
	await writeFile(join(repository.repositoryPath, "initial.txt"), "认领续接夹具\n");
	repository.commitAllRepositoryFilesAtDate({
		message: "建立隔离仓库",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});
	const runtimePort = await findFreeLoopbackPort();
	const fakeAgentDirectory = join(fixture.fixtureRootDirectoryPath, "isolated-fake-native-agent");
	await mkdir(fakeAgentDirectory);
	await writeFile(join(fakeAgentDirectory, "claude"), `${nodeScriptHeader()}\n${FAKE_CLAUDE_SOURCE}`);
	await chmod(join(fakeAgentDirectory, "claude"), 0o755);
	// 证据文件与错误日志放在假 claude 旁边（按脚本路径推出），不依赖 Kanban 透传给 agent 的环境变量。
	const launchEvidenceFile = `${join(fakeAgentDirectory, "claude")}.launches.jsonl`;
	await writeFile(launchEvidenceFile, "");
	// 在夹具注入测试专用的配额与 PTY 隔离设置之前清除外层会话身份。
	const overrides: NodeJS.ProcessEnv = {};
	const inheritedAgentVariable =
		/^(KANBAN_|CLINE_KANBAN_|ANTIGRAVITY_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|CURSOR_|GEMINI_|GOOGLE_|KIMI_)/u;
	for (const key of Object.keys(process.env)) {
		if (inheritedAgentVariable.test(key) && !key.startsWith("CLINE_KANBAN_TEST_PTY_LIFETIME_"))
			overrides[key] = undefined;
	}
	const environment = fixture.createIsolatedChildProcessEnvironment({
		...overrides,
		PATH: `${fakeAgentDirectory}:${dirname(process.execPath)}:/usr/bin:/bin`,
		CLAUDE_CONFIG_DIR: join(fixture.isolatedHomeDirectoryPath, "isolated-claude-home"),
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(fixture.isolatedHomeDirectoryPath, "relations"),
		KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED: "1",
		KANBAN_DISPATCHED_WORK_MONITORING_DISABLED: "1",
		KANBAN_RUNTIME_HOST: "127.0.0.1",
		KANBAN_RUNTIME_PORT: String(runtimePort),
		DO_NOT_TRACK: "1",
	});
	const spawnCli = (args: string[]) =>
		spawn(process.execPath, ["--import", tsxLoaderImportSpecifier, cliEntrypoint, ...args], {
			cwd: fixture.isolatedHomeDirectoryPath,
			env: environment,
			stdio: ["ignore", "pipe", "pipe"],
		});
	const runtime = children.register(spawnCli(["--port", String(runtimePort), "--no-open"]));
	await waitForRuntimeServerStartupBannerOrSigkillChild(runtime);
	const cli = async (...args: string[]): Promise<CliResult> => {
		const child = children.register(spawnCli(args));
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const exitCode = await new Promise<number | null>((resolveExit) => child.once("close", resolveExit));
		try {
			return { exitCode, json: JSON.parse(stdout) as Record<string, unknown> };
		} catch {
			throw new Error(`CLI 输出不是 JSON：kanban ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`);
		}
	};
	const base = `http://127.0.0.1:${runtimePort}/api/trpc`;
	const nonce = (
		(await (
			await fetch(`${base}/runtime.issueKanbanWebUiPageLoadRequestOriginNonce`, {
				method: "POST",
				headers: { "content-type": "application/json" },
			})
		).json()) as { result: { data: { kanbanWebUiPageLoadIssuedRequestOriginNonce: string } } }
	).result.data.kanbanWebUiPageLoadIssuedRequestOriginNonce;
	const added = await fetch(`${base}/projects.add`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-kanban-web-ui-page-load-request-origin-nonce": nonce },
		body: JSON.stringify({ path: repository.repositoryPath }),
	});
	expect(added.status, await added.clone().text()).toBe(200);
	const readFakeClaudeErrors = async () =>
		await readFile(`${join(fakeAgentDirectory, "claude")}.errors.log`, "utf8").catch(() => "");
	const readFakeClaudeLaunches = async () =>
		(await readFile(launchEvidenceFile, "utf8"))
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as FakeClaudeLaunch);
	return { repository, runtime, cli, readFakeClaudeLaunches, readFakeClaudeErrors };
}

async function pairWithOperateGrant(owning: IsolatedInstance, accessor: IsolatedInstance) {
	const ingressPort = await findFreeLoopbackPort();
	await owning.cli(
		"instance",
		"settings",
		"--ingress-host",
		"127.0.0.1",
		"--ingress-port",
		String(ingressPort),
		"--releases-tasks",
		"true",
	);
	const issued = await owning.cli(
		"instance",
		"grant",
		"issue",
		"--accessor-name",
		"认领方",
		"--permission",
		"operate",
	);
	const paired = await accessor.cli(
		"instance",
		"peer",
		"add",
		"--url",
		`http://127.0.0.1:${ingressPort}`,
		"--pairing-code",
		String(issued.json.pairingCode),
	);
	expect(paired.json.ok, JSON.stringify(paired.json)).toBe(true);
	return (paired.json.peer as { persistentKanbanInstanceId: string }).persistentKanbanInstanceId;
}

type TaskSession = {
	state?: string;
	agentNativeConversationSessionIdentity?: { nativeSessionId: string; transcriptPath?: string | null } | null;
} | null;

async function readTaskSession(instance: IsolatedInstance, taskId: string): Promise<TaskSession> {
	const got = await instance.cli(
		"task",
		"get",
		"--project-path",
		instance.repository.repositoryPath,
		"--task-id",
		taskId,
	);
	return ((got.json.task as { session?: TaskSession } | undefined)?.session ?? null) as TaskSession;
}

async function waitForMessageDelivered(instance: IsolatedInstance, taskId: string, idempotencyKey: string) {
	return await waitUntil(
		async () =>
			(
				await instance.cli(
					"task",
					"message-status",
					"--project-path",
					instance.repository.repositoryPath,
					"--task-id",
					taskId,
					"--idempotency-key",
					idempotencyKey,
				)
			).json,
		(status) => status.terminal_delivery_status === "delivered_and_submit_confirmed",
		`消息 ${idempotencyKey} 送达并确认提交`,
	);
}

async function waitUntil<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> {
	let latest = await read();
	for (let attempt = 0; attempt < 120 && !accept(latest); attempt += 1) {
		await new Promise((resolveWait) => setTimeout(resolveWait, 500));
		latest = await read();
	}
	if (!accept(latest)) throw new Error(`等待超时：${label}\n最后读到：${JSON.stringify(latest)}`);
	return latest;
}

async function createAndStartSourceTask(owning: IsolatedInstance, title: string) {
	const created = await owning.cli(
		"task",
		"create",
		"--project-path",
		owning.repository.repositoryPath,
		"--title",
		title,
		"--prompt",
		`${title} 的 Initial Prompt`,
		"--start-in-plan-mode",
		"false",
	);
	expect(created.json.ok, JSON.stringify(created.json)).toBe(true);
	const taskId = (created.json.task as { id: string }).id;
	const started = await owning.cli(
		"task",
		"start",
		"--project-path",
		owning.repository.repositoryPath,
		"--task-id",
		taskId,
	);
	expect(started.json.ok, JSON.stringify(started.json)).toBe(true);
	// 假 claude 的 SessionStart hook 记下原生身份，Stop hook 把回合交还用户。
	const session = await waitUntil(
		async () => ({
			...(await readTaskSession(owning, taskId)),
			fakeClaudeErrors: await owning.readFakeClaudeErrors(),
		}),
		(value) =>
			Boolean(value?.agentNativeConversationSessionIdentity?.nativeSessionId) && value?.state === "awaiting_review",
		`来源任务 ${taskId} 记下原生身份并停在等审查`,
	);
	return { taskId, nativeSessionId: session?.agentNativeConversationSessionIdentity?.nativeSessionId as string };
}

describe(
	"跨实例认领导入的 Claude 主会话：本机程序化入口按记录的原生身份续接（731ea）",
	{
		timeout: computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts({
			runtimeColdStartCount: 2,
			testBodyTimeoutBudgetMs: 300_000,
		}),
	},
	() => {
		it("task start 拒绝全新开局；task resume 与 task message 唤醒都按导入的原生 id 续接，不重投 Initial Prompt", async () => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			const resumedViaCommand = await createAndStartSourceTask(owning, "经 task resume 续接的任务");
			const wokenViaMessage = await createAndStartSourceTask(owning, "经 task message 唤醒的任务");
			const wokenViaQueuedMessage = await createAndStartSourceTask(owning, "经排队消息唤醒的任务");
			const transcriptLost = await createAndStartSourceTask(owning, "转录在本机丢失的任务");

			const owningInstanceId = await pairWithOperateGrant(owning, accessor);
			const claimed = await accessor.cli(
				"task",
				"claim",
				"--from-instance",
				owningInstanceId,
				"--from-project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"--task-id",
				resumedViaCommand.taskId,
				"--task-id",
				wokenViaMessage.taskId,
				"--task-id",
				wokenViaQueuedMessage.taskId,
				"--task-id",
				transcriptLost.taskId,
				"--target-project-path",
				accessor.repository.repositoryPath,
				"--busy-strategy",
				"interrupt",
				"--wait-seconds",
				"180",
			);
			expect(claimed.json.ok, JSON.stringify(claimed.json)).toBe(true);
			const claims = claimed.json.claims as Array<{ phase: string; targetTaskId: string; sourceTaskId: string }>;
			expect(claims.map((claim) => claim.phase)).toEqual(["active", "active", "active", "active"]);
			const targetTaskIdOf = (sourceTaskId: string) =>
				claims.find((claim) => claim.sourceTaskId === sourceTaskId)?.targetTaskId as string;
			const resumeTarget = targetTaskIdOf(resumedViaCommand.taskId);
			const messageTarget = targetTaskIdOf(wokenViaMessage.taskId);
			const queuedMessageTarget = targetTaskIdOf(wokenViaQueuedMessage.taskId);
			const transcriptLostTarget = targetTaskIdOf(transcriptLost.taskId);

			// 导入后的本机摘要记着来源的原生身份；本机还没有启动过任何 claude。
			expect(
				(await readTaskSession(accessor, resumeTarget))?.agentNativeConversationSessionIdentity?.nativeSessionId,
			).toBe(resumedViaCommand.nativeSessionId);
			expect(await accessor.readFakeClaudeLaunches()).toEqual([]);

			// 复现 e3357：task start 不再以 Initial Prompt 全新开局，而是拒绝并指向 task resume。
			const refusedStart = await accessor.cli(
				"task",
				"start",
				"--project-path",
				accessor.repository.repositoryPath,
				"--task-id",
				resumeTarget,
			);
			expect(refusedStart.exitCode).toBe(1);
			expect(refusedStart.json).toMatchObject({ ok: false, reason: "agent_session_has_prior_conversation" });
			expect(String(refusedStart.json.next_action)).toContain(`kanban task resume --task-id ${resumeTarget}`);
			expect(await accessor.readFakeClaudeLaunches()).toEqual([]);

			// task resume：按导入的原生 id 续接，argv 末尾没有 Initial Prompt。
			const resumed = await accessor.cli(
				"task",
				"resume",
				"--project-path",
				accessor.repository.repositoryPath,
				"--task-id",
				resumeTarget,
			);
			expect(resumed.json, JSON.stringify(resumed.json)).toMatchObject({
				ok: true,
				resumed: true,
				resumed_native_session_id: resumedViaCommand.nativeSessionId,
			});
			const launchesAfterResume = await waitUntil(
				() => accessor.readFakeClaudeLaunches(),
				(launches) => launches.length >= 1,
				"task resume 拉起 claude",
			);
			expect(launchesAfterResume[0]?.resumedSessionId, JSON.stringify(launchesAfterResume)).toBe(
				resumedViaCommand.nativeSessionId,
			);
			expect(launchesAfterResume[0]?.argv.join(" ")).not.toContain("的 Initial Prompt");
			await waitUntil(
				() => readTaskSession(accessor, resumeTarget),
				(value) =>
					value?.agentNativeConversationSessionIdentity?.nativeSessionId === resumedViaCommand.nativeSessionId,
				"续接后身份仍是认领时记录的那个",
			);

			// task message：本机从未启动过的另一张认领卡，被程序化消息唤醒并按导入的原生 id 续接。
			const messaged = await accessor.cli(
				"task",
				"message",
				"--project-path",
				accessor.repository.repositoryPath,
				"--task-id",
				messageTarget,
				"--prompt",
				"编排任务：请继续",
				"--source",
				"integration-test",
				"--idempotency-key",
				"claim-native-resume-message-1",
			);
			expect(messaged.json.ok, JSON.stringify(messaged.json)).toBe(true);
			expect(messaged.json.terminal_delivery_failure_reason, JSON.stringify(messaged.json)).toBeUndefined();
			await waitForMessageDelivered(accessor, messageTarget, "claim-native-resume-message-1");
			const launchesAfterMessage = await waitUntil(
				() => accessor.readFakeClaudeLaunches(),
				(launches) => launches.some((launch) => launch.resumedSessionId === wokenViaMessage.nativeSessionId),
				"task message 唤醒 claude",
			);
			expect(launchesAfterMessage.every((launch) => launch.resumedSessionId !== null)).toBe(true);
			await waitUntil(
				() => readTaskSession(accessor, messageTarget),
				(value) =>
					value?.agentNativeConversationSessionIdentity?.nativeSessionId === wokenViaMessage.nativeSessionId,
				"唤醒后身份仍是认领时记录的那个",
			);

			// 空闲投递（--deliver-when-agent-idle）：出队调度同样唤醒认领导入的主会话，并按导入的原生 id 续接。
			const queued = await accessor.cli(
				"task",
				"message",
				"--project-path",
				accessor.repository.repositoryPath,
				"--task-id",
				queuedMessageTarget,
				"--prompt",
				"编排任务：排队后继续",
				"--source",
				"integration-test",
				"--idempotency-key",
				"claim-native-resume-queued-message-1",
				"--deliver-when-agent-idle",
				"--max-wait-for-agent-idle-ms",
				"120000",
			);
			expect(queued.json.ok, JSON.stringify(queued.json)).toBe(true);
			await waitForMessageDelivered(accessor, queuedMessageTarget, "claim-native-resume-queued-message-1");
			expect(
				(await accessor.readFakeClaudeLaunches()).some(
					(launch) => launch.resumedSessionId === wokenViaQueuedMessage.nativeSessionId,
				),
			).toBe(true);

			// 转录在本机丢失：唤醒与续接都如实报出缺失的转录，不拉起注定秒退的进程，也不改用 Initial Prompt 开局。
			const lostTranscriptPath = (await readTaskSession(accessor, transcriptLostTarget))
				?.agentNativeConversationSessionIdentity?.transcriptPath;
			expect(lostTranscriptPath).toBeTruthy();
			await rm(lostTranscriptPath as string);
			const launchCountBeforeLostTranscript = (await accessor.readFakeClaudeLaunches()).length;
			const messagedLost = await accessor.cli(
				"task",
				"message",
				"--project-path",
				accessor.repository.repositoryPath,
				"--task-id",
				transcriptLostTarget,
				"--prompt",
				"编排任务：转录丢了还能继续吗",
				"--source",
				"integration-test",
				"--idempotency-key",
				"claim-native-resume-lost-transcript-message-1",
			);
			expect(messagedLost.json, JSON.stringify(messagedLost.json)).toMatchObject({
				terminal_delivery_failure_reason: "no_active_terminal_session",
				session_wake_outcome: { outcome: "failed", error: expect.stringContaining("找不到它的转录") },
			});
			expect(String(messagedLost.json.terminal_delivery_failure_detail)).toContain("找不到它的转录");
			expect(String(messagedLost.json.next_action)).toContain(
				`kanban task resume --task-id ${transcriptLostTarget}`,
			);
			const resumedLost = await accessor.cli(
				"task",
				"resume",
				"--project-path",
				accessor.repository.repositoryPath,
				"--task-id",
				transcriptLostTarget,
			);
			expect(resumedLost.json, JSON.stringify(resumedLost.json)).toMatchObject({
				ok: false,
				outcome: "agent_session_resume_failed",
				resumed_native_session_id: null,
				error: expect.stringContaining("找不到它的转录"),
			});
			expect(String(resumedLost.json.next_action)).toContain("--discard-prior-conversation");
			expect((await accessor.readFakeClaudeLaunches()).length).toBe(launchCountBeforeLostTranscript);
		});
	},
);
