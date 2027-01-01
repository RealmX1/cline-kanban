import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, chmod, cp, mkdir, readFile, rename, rmdir, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { type CockpitAction, cockpitItemSchema, cockpitListSchema } from "../../src/core/api-contract";
import {
	collectKanbanCliInvocationEnvironmentActorClaims,
	encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../../src/core/kanban-cli-invocation-environment-actor-claims";
import {
	KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME,
	KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
} from "../../src/core/kanban-web-ui-page-load-request-origin-nonce";
import {
	decodePeerKanbanInstancePairingCode,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../../src/core/peer-kanban-instance-access-contract";
import { PEER_KANBAN_INSTANCE_STATE_STREAM_PATH } from "../../src/core/peer-kanban-instance-state-stream-contract";
import {
	AGENT_RAISED_PENDING_USER_DECISION_SCHEMA_VERSION,
	buildAgentRaisedPendingUserDecisionAnswerDeliveryIdempotencyKey,
	type PersistedAgentRaisedPendingUserDecision,
} from "../../src/state/agent-raised-pending-user-decision-store";
import type { RuntimeAppRouter } from "../../src/trpc/app-router";
import type { BrowserContextOptions, BrowserType } from "../../web-ui/node_modules/playwright-core";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline,
	waitForConditionWithinLoadSensitiveTwoTierDeadline,
} from "../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { startLoopbackTunnel } from "../utilities/loopback-tunnel";
import { nodeScriptHeader } from "../utilities/node-script-header";
import {
	computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts,
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	sigkillChildProcessAndWaitForExit,
	waitForRuntimeServerStartupBannerOrSigkillChild,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

// 跨实例统一看板的端到端回归：两个各有独立 HOME、端口与数据的真实 runtime，在同一台机器上互为「另一台设备」。
// 两边都登记一个同名目录的项目——workspaceId 因此相同——用来证明所属实例与本机的同名项目、同号空间不会串线。

const requireFromHere = createRequire(import.meta.url);
const tsxLoaderImportSpecifier = pathToFileURL(requireFromHere.resolve("tsx")).href;
const cliEntrypoint = resolve(process.cwd(), "src/cli.ts");
const SHARED_PROJECT_DIRECTORY_NAME = "shared-fixture-project";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
const proxyServers: HttpServer[] = [];
const streamClients: WebSocket[] = [];
afterEach(async () => {
	for (const client of streamClients.splice(0)) client.terminate();
	await Promise.all(
		proxyServers.splice(0).map(
			(server) =>
				new Promise<void>((resolveClose) => {
					server.close(() => resolveClose());
					server.closeAllConnections();
				}),
		),
	);
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
}, 30_000);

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
	lineCount: number;
}

interface IsolatedInstance {
	initialHead: string;
	runtimePort: number;
	repositoryPath: string;
	isolatedHomeDirectoryPath: string;
	runtime: ChildProcess;
	cli: (...args: string[]) => Promise<CliResult>;
	// 10d58：带额外环境变量跑 CLI（例如模拟「某张卡的 agent 在自己的任务终端里调用」）。
	cliWithEnvironment: (extraEnvironment: Record<string, string>, ...args: string[]) => Promise<CliResult>;
	// 停 runtime 并终止它托管的 agent 会话（直接杀进程会把 PTY host 里的会话留下）。
	stopRuntimeTerminatingHostedSessions: () => Promise<void>;
	restartRuntime: () => Promise<void>;
}

async function startIsolatedInstance(
	packagedCli?: string,
	captureInput = false,
	mockOrigin = false,
): Promise<IsolatedInstance> {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const repository = fixture.createNonBareRepository({
		repositoryDirectoryName: SHARED_PROJECT_DIRECTORY_NAME,
		initialBranchName: "main",
	});
	await writeFile(join(repository.repositoryPath, "initial.txt"), "跨实例回归夹具\n");
	repository.commitAllRepositoryFilesAtDate({
		message: "建立隔离仓库",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});

	const runtimePort = await findFreeLoopbackPort();
	// 假 agent：回答 --version，其余时候保持存活。只用来让任务有一个活会话可以接收消息。
	const fakeAgentDirectory = join(fixture.fixtureRootDirectoryPath, "isolated-fake-native-agent");
	await mkdir(fakeAgentDirectory);
	await writeFile(
		join(fakeAgentDirectory, "claude"),
		`${nodeScriptHeader()}\nif(process.argv.includes('--version')){process.stdout.write('2.1.20 (Claude Code)\\n');process.exit(0)}${
			captureInput
				? String.raw`process.stdin.setRawMode(true);
 process.stdout.write('Claude Code\r\n────────────────────────────────────────\r\n❯\u00a0\x1b[7mT\x1b[27;2mry "explain this code"\x1b[22m\r\n────────────────────────────────────────\x1b[1A\r\x1b[2C');
 process.stdin.on("data",data=>require("node:fs").appendFileSync(require("node:path").join(process.env.HOME,"fixture-input"),data));`
				: "process.stdout.write('隔离 Agent 已就绪\\n');"
		}process.stdin.resume();setInterval(()=>{},1000)\n`,
	);
	await chmod(join(fakeAgentDirectory, "claude"), 0o755);
	// 仅模拟目录读取 origin 的输出。仓库没有网络远端，所有真实 Git 操作保留夹具的 file 限制。
	if (mockOrigin) {
		const git = join(fakeAgentDirectory, "git");
		await writeFile(
			git,
			`#!/bin/sh
if [ "$*" = "-c core.quotepath=false config --get remote.origin.url" ]; then
 echo https://example.invalid/isolated/project.git
 exit 0
fi
exec /usr/bin/git "$@"
`,
		);
		await chmod(git, 0o755);
	}
	const environment = fixture.createIsolatedChildProcessEnvironment();
	// 测试进程自己可能就跑在一个 Kanban 任务会话里：任何指向那台常驻 runtime 或它的会话的变量都不能带进隔离实例。
	for (const key of Object.keys(environment)) {
		if (key.startsWith("CLINE_KANBAN_TEST_PTY_LIFETIME_")) continue;
		if (
			/^(KANBAN_|CLINE_KANBAN_|ANTIGRAVITY_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|CURSOR_|GEMINI_|GOOGLE_|KIMI_)/u.test(
				key,
			)
		)
			delete environment[key];
	}
	Object.assign(environment, {
		PATH: `${fakeAgentDirectory}:${dirname(process.execPath)}:/usr/bin:/bin`,
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(
			fixture.isolatedHomeDirectoryPath,
			"isolated-relations",
		),
		CLAUDE_CONFIG_DIR: join(fixture.isolatedHomeDirectoryPath, "isolated-claude-home"),
		KANBAN_RUNTIME_HOST: "127.0.0.1",
		KANBAN_RUNTIME_PORT: String(runtimePort),
		DO_NOT_TRACK: "1",
	});
	const spawnCli = (args: string[], extraEnvironment: Record<string, string> = {}) =>
		spawn(
			process.execPath,
			packagedCli ? [packagedCli, ...args] : ["--import", tsxLoaderImportSpecifier, cliEntrypoint, ...args],
			{
				cwd: fixture.isolatedHomeDirectoryPath,
				env: { ...environment, ...extraEnvironment },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
	const startRuntime = async () => {
		const started = children.register(spawnCli(["--port", String(runtimePort), "--no-open"]));
		await waitForRuntimeServerStartupBannerOrSigkillChild(started);
		return started;
	};
	const runtime = await startRuntime();

	const runCli = async (args: string[], extraEnvironment: Record<string, string> = {}) => {
		const child = children.register(spawnCli(args, extraEnvironment));
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const exitCode = await new Promise<number | null>((resolveExit) => child.once("close", resolveExit));
		return { exitCode, stdout, stderr };
	};
	const cliWithEnvironment = async (
		extraEnvironment: Record<string, string>,
		...args: string[]
	): Promise<CliResult> => {
		const { exitCode, stdout, stderr } = await runCli(args, extraEnvironment);
		try {
			return {
				exitCode,
				json: JSON.parse(stdout) as Record<string, unknown>,
				lineCount: stdout.trim().split("\n").length,
			};
		} catch {
			throw new Error(`CLI 输出不是 JSON：kanban ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`);
		}
	};
	const cli = async (...args: string[]): Promise<CliResult> => await cliWithEnvironment({}, ...args);

	// 以界面路径（已验证的页面 nonce）登记夹具项目，与用户在界面里添加项目走同一条入口。
	const base = `http://127.0.0.1:${runtimePort}/api/trpc`;
	const issued = (await (
		await fetch(`${base}/runtime.issueKanbanWebUiPageLoadRequestOriginNonce`, {
			method: "POST",
			headers: { "content-type": "application/json" },
		})
	).json()) as { result: { data: { kanbanWebUiPageLoadIssuedRequestOriginNonce: string } } };
	const added = await fetch(`${base}/projects.add`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-kanban-web-ui-page-load-request-origin-nonce":
				issued.result.data.kanbanWebUiPageLoadIssuedRequestOriginNonce,
		},
		body: JSON.stringify({ path: repository.repositoryPath }),
	});
	expect(added.status, await added.clone().text()).toBe(200);
	const instance: IsolatedInstance = {
		initialHead: repository.runGit(["rev-parse", "HEAD"]).stdout.trim(),
		runtimePort,
		repositoryPath: repository.repositoryPath,
		isolatedHomeDirectoryPath: fixture.isolatedHomeDirectoryPath,
		runtime,
		cli,
		cliWithEnvironment,
		stopRuntimeTerminatingHostedSessions: async () => {
			const stopped = await runCli(["runtime", "stop", "--terminate-hosted-agent-sessions"]);
			expect(stopped.exitCode, `${stopped.stdout}\n${stopped.stderr}`).toBe(0);
			await new Promise<void>((resolveExit) => {
				if (instance.runtime.exitCode !== null || instance.runtime.signalCode !== null) resolveExit();
				else instance.runtime.once("exit", () => resolveExit());
			});
		},
		restartRuntime: async () => {
			instance.runtime = await startRuntime();
		},
	};
	return instance;
}

async function issueWebUiPageLoadNonce(runtimePort: number): Promise<string> {
	const issued = (await (
		await fetch(`http://127.0.0.1:${runtimePort}/api/trpc/runtime.issueKanbanWebUiPageLoadRequestOriginNonce`, {
			method: "POST",
			headers: { "content-type": "application/json" },
		})
	).json()) as { result: { data: { kanbanWebUiPageLoadIssuedRequestOriginNonce: string } } };
	return issued.result.data.kanbanWebUiPageLoadIssuedRequestOriginNonce;
}

// 任务号由各自实例随机分配，靠撞号得不到同号的两张卡：经界面的整板保存（与用户拖拽落盘同一入口）
// 在本机的同名项目里放一张指定 ID 的卡。
async function seedLocalBacklogCardWithChosenTaskId(instance: IsolatedInstance, taskId: string, title: string) {
	const base = `http://127.0.0.1:${instance.runtimePort}/api/trpc`;
	const scope = { "x-kanban-workspace-id": SHARED_PROJECT_DIRECTORY_NAME };
	type Card = Record<string, unknown> & { id: string };
	const state = (
		(await (await fetch(`${base}/workspace.getState`, { headers: scope })).json()) as {
			result: {
				data: {
					revision: number;
					sessions: Record<string, unknown>;
					board: { columns: Array<{ id: string; cards: Card[] }> };
				};
			};
		}
	).result.data;
	const template = state.board.columns.flatMap((column) => column.cards)[0];
	const backlog = state.board.columns.find((column) => column.id === "backlog");
	if (!template || !backlog) throw new Error("本机看板没有可作模板的卡或 backlog 列");
	backlog.cards.push({ ...template, id: taskId, title, createdAt: Date.now(), updatedAt: Date.now() });
	const saved = await fetch(`${base}/workspace.saveState`, {
		method: "POST",
		headers: {
			...scope,
			"content-type": "application/json",
			"x-kanban-web-ui-page-load-request-origin-nonce": await issueWebUiPageLoadNonce(instance.runtimePort),
		},
		body: JSON.stringify({ board: state.board, sessions: state.sessions, expectedRevision: state.revision }),
	});
	expect(saved.status, await saved.clone().text()).toBe(200);
}

// 夹在来访实例与所属实例入口之间的代理：可以让某个 procedure 的下一次应答「丢在路上」——
// 请求照常交给所属实例执行完，应答回来后直接断开来访方的连接。
async function startReceiptDroppingProxy(ingressBaseUrl: string) {
	const proceduresWhoseNextResponseIsDropped = new Set<string>();
	const droppedResponses: string[] = [];
	const calls: string[] = [];
	const interrupt = new Set<string>();
	const conversationCalls: string[] = [];
	const faults = { legacy: false, offline: false, holdNextWait: false, oldConversation: false, browserOrigin: "" };
	const server = createHttpServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			void (async () => {
				const procedurePath = new URL(request.url ?? "/", "http://proxy").pathname.replace("/api/trpc/", "");
				calls.push(procedurePath);
				if (faults.offline || interrupt.delete(procedurePath)) {
					request.socket.destroy();
					return;
				}
				const headers: Record<string, string> = {};
				for (const [name, value] of Object.entries(request.headers)) {
					if (value === undefined || ["host", "connection", "content-length"].includes(name)) continue;
					headers[name] = Array.isArray(value) ? value.join(", ") : value;
				}
				const operation =
					procedurePath === "cockpit.serve" ? JSON.parse(Buffer.concat(chunks).toString()).name : null;
				if (operation?.startsWith("conversation")) conversationCalls.push(operation);
				// 暂挂下一次等待，排除所属端文件变化先唤醒的竞态。停用后由来访端中止连接。
				if (faults.holdNextWait && operation === "waitForChange") {
					faults.holdNextWait = false;
					return;
				}
				const dropCockpit = operation && proceduresWhoseNextResponseIsDropped.delete(`cockpit.serve.${operation}`);
				const upstream = await fetch(`${ingressBaseUrl}${request.url ?? "/"}`, {
					method: request.method,
					headers,
					body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
				});
				let body = Buffer.from(await upstream.arrayBuffer());
				if (
					upstream.ok &&
					(faults.legacy || faults.oldConversation || faults.browserOrigin) &&
					procedurePath === "peerInstanceAccess.handshakeWithOwningInstance"
				) {
					const envelope = JSON.parse(body.toString());
					if (faults.legacy) {
						delete envelope.result.data.supportsCockpit;
						delete envelope.result.data.cockpitHost;
					} else if (envelope.result.data.cockpitHost) {
						if (faults.oldConversation) delete envelope.result.data.cockpitHost.supportsConversation;
						if (faults.browserOrigin) envelope.result.data.cockpitHost.browserOrigin = faults.browserOrigin;
					}
					body = Buffer.from(JSON.stringify(envelope));
				}
				if (dropCockpit) {
					request.socket.destroy();
					return;
				}
				if (proceduresWhoseNextResponseIsDropped.delete(procedurePath)) {
					droppedResponses.push(procedurePath);
					request.socket.destroy();
					return;
				}
				response.writeHead(upstream.status, {
					"content-type": upstream.headers.get("content-type") ?? "application/json",
				});
				response.end(body);
			})().catch(() => request.socket.destroy());
		});
	});
	proxyServers.push(server);
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("代理没有拿到端口");
	return {
		url: `http://127.0.0.1:${address.port}`,
		calls,
		conversationCalls,
		interrupt,
		faults,
		dropNextResponseOf: (procedurePath: string) => proceduresWhoseNextResponseIsDropped.add(procedurePath),
		droppedResponses,
	};
}

// 配对本身是受测目标时仍走 CLI（含 TLS、自配对拒绝、降档和撤权）。其余场景通过
// 两个真实运行时的本机页面入口准备授权，保留 nonce、监听就绪和实际跨端握手。
async function pairForScenario(
	owner: IsolatedInstance,
	visitor: IsolatedInstance,
	options: {
		accessorDisplayName: string;
		permissionLevel: "read" | "operate" | "act_as_user";
		acceptsNewTasks?: boolean;
		dropReceipts?: boolean;
	},
) {
	const management = ({ runtimePort }: IsolatedInstance) => {
		return createTRPCProxyClient<RuntimeAppRouter>({
			links: [
				httpBatchLink({
					url: `http://127.0.0.1:${runtimePort}/api/trpc`,
					headers: async () => ({
						[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]:
							await issueWebUiPageLoadNonce(runtimePort),
					}),
				}),
			],
		}).peerInstanceAccess;
	};
	const owning = management(owner);
	const port = await findFreeLoopbackPort();
	const ingressListener = { host: "127.0.0.1", port };
	const settings = await owning.updateLocalInstanceSettings.mutate({
		ingressListener,
		acceptsNewTasksFromPeerInstances: options.acceptsNewTasks,
		requireVerifiedWebUiPageLoadNonce: true,
	});
	expect(settings.activeIngressListenerInThisRuntimeProcess).toEqual(ingressListener);
	const ingress = `http://127.0.0.1:${port}`;
	const proxy = options.dropReceipts ? await startReceiptDroppingProxy(ingress) : undefined;
	const { grant, pairingCode } = await owning.issueGrant.mutate({
		accessorDisplayName: options.accessorDisplayName,
		permissionLevel: options.permissionLevel,
		requireVerifiedWebUiPageLoadNonce: true,
	});
	const visiting = management(visitor);
	const { peer, handshake } = await visiting.pairWithOwningInstance.mutate({
		ingressBaseUrl: proxy?.url ?? ingress,
		pairingCode,
		requireVerifiedWebUiPageLoadNonce: true,
	});
	expect(handshake?.cockpitHost).toBeUndefined();
	expect(peer.persistentKanbanInstanceId).toBe(settings.identity.persistentKanbanInstanceId);
	return { owningInstanceId: peer.persistentKanbanInstanceId, grantId: grant.grantId, proxy };
}

type TaskListing = { tasks: Array<{ id: string; title: string; createdAt: number }> };

describe(
	"跨实例统一看板：两个隔离实例",
	{
		timeout: computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts({
			runtimeColdStartCount: 5,
			testBodyTimeoutBudgetMs: 420_000,
		}),
	},
	() => {
		it.runIf(!!process.env.KANBAN_COCKPIT_PACKAGED_CLI_PATH)(
			"全局对话真实配对，手机启动、丢回包、断开与停止",
			async () => {
				const packaged = process.env.KANBAN_COCKPIT_PACKAGED_CLI_PATH;
				assert(packaged);
				// 只替换测试副本的模型子进程。两个真实运行时均无用户登录文件和真实配置。
				const fixture = createIsolatedGitTestWorkspaceFixture();
				const root = fixture.fixtureRootDirectoryPath;
				const dist = join(root, "dist");
				await cp(dirname(packaged), dist, { recursive: true, filter: (path) => !path.endsWith(".map") });
				await symlink(resolve("node_modules"), join(root, "node_modules"), "dir");
				await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
				await build({
					entryPoints: ["test/runtime/chief-of-staff/model-worker.fixture.ts"],
					bundle: true,
					platform: "node",
					format: "esm",
					outfile: join(dist, "chief-model-host.js"),
				});
				const [host, visitor] = await Promise.all([
					startIsolatedInstance(join(dist, "cli.js")),
					startIsolatedInstance(packaged),
				]);
				const origin = (i: IsolatedInstance) => `http://127.0.0.1:${i.runtimePort}`;
				const name = async (i: IsolatedInstance, displayName: string) => {
					const client = createTRPCProxyClient<RuntimeAppRouter>({
						links: [
							httpBatchLink({
								url: `${origin(i)}/api/trpc`,
								headers: {
									[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]:
										await issueWebUiPageLoadNonce(i.runtimePort),
								},
							}),
						],
					});
					return (await client.peerInstanceAccess.setLocalInstanceDisplayName.mutate({ displayName })).identity
						.persistentKanbanInstanceId;
				};
				const instanceId = await name(host, "画室");
				const from = await name(visitor, "印厂");
				const card = async (title: string) => {
					const created = await host.cli(
						"task",
						"create",
						"--project-path",
						host.repositoryPath,
						"--title",
						title,
						"--prompt",
						title,
						"--start-in-plan-mode",
						"false",
					);
					expect(created.json.ok).toBe(true);
					const { id } = created.json.task as { id: string };
					const client = createTRPCProxyClient<RuntimeAppRouter>({
						links: [
							httpBatchLink({
								url: `${origin(host)}/api/trpc`,
								headers: { "x-kanban-workspace-id": SHARED_PROJECT_DIRECTORY_NAME },
							}),
						],
					});
					const item = (await client.workspace.getState.query()).board.columns
						.flatMap((c) => c.cards)
						.find((c) => c.id === id);
					assert(item);
					return { workspaceId: SHARED_PROJECT_DIRECTORY_NAME, taskId: id, taskCreatedAt: item.createdAt };
				};
				const trial = {
					version: 1,
					instanceId,
					port: host.runtimePort,
					creator: await card("编辑"),
					task: await card("校样"),
				};
				await host.stopRuntimeTerminatingHostedSessions();
				const dir = join(host.isolatedHomeDirectoryPath, ".cline", "kanban", "chief-of-staff");
				await mkdir(dir, { mode: 0o700, recursive: true });
				await writeFile(join(dir, "trial.json"), JSON.stringify(trial), { mode: 0o600 });
				await host.restartRuntime();
				const { proxy, grantId } = await pairForScenario(host, visitor, {
					accessorDisplayName: "印厂",
					permissionLevel: "act_as_user",
					dropReceipts: true,
				});
				assert(proxy);
				proxy.faults.browserOrigin = "https://studio.example";
				const { chromium, devices } = createRequire(resolve("web-ui/package.json"))("playwright-core") as {
					chromium: BrowserType;
					devices: Record<string, BrowserContextOptions>;
				};
				const browser = await chromium.launch({
					headless: true,
					args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
				});
				try {
					const directRequests: string[] = [];
					const open = async (i: IsolatedInstance, mobile = false) => {
						const page = await browser.newPage({
							...(mobile ? devices["Pixel 5"] : {}),
							viewport: { width: mobile ? 360 : 1400, height: 740 },
						});
						await page.addInitScript(() => localStorage.setItem("kanban.onboarding.dialog.shown", "true"));
						const trigger = page.getByRole("button", { name: "全局 Agent 对话", exact: true });
						if (mobile) {
							page.on("request", (r) => {
								if (new URL(r.url()).origin === origin(host)) directRequests.push(r.url());
							});
							await page.goto(origin(i));
							expect(
								await page.evaluate('navigator.userAgent.includes("Android") && navigator.maxTouchPoints > 0'),
							).toBe(true);
							await page
								.getByRole("link", { name: /驾驶舱/ })
								.first()
								.tap();
							await trigger.tap();
						} else {
							await page.goto(`${origin(i)}/?view=cockpit`);
							await trigger.click();
						}
						return page;
					};
					const phone = await open(visitor, true);
					expect(new URL(phone.url()).origin).toBe(origin(visitor));
					const chat = phone.getByTestId("embedded-conversation");
					const box = chat.getByLabel("消息", { exact: true });
					const send = chat.getByRole("button", { name: "发送", exact: true });
					await chat.getByRole("button", { name: "在 画室 启动", exact: true }).click();
					await chat.getByText("空闲", { exact: true }).waitFor();
					const desktop = await open(host);
					const link = chat.getByRole("link", { name: /打开 画室 驾驶舱/ });
					const icon = phone.locator('button[aria-controls="cockpit-chat"]');
					await chat.getByText(/现在这里只能问答，派活和改口请到 画室/).waitFor();
					expect(await icon.getAttribute("aria-description")).toContain("空闲");
					const question = "说个笑话。";
					proxy.dropNextResponseOf("cockpit.serve.conversationSend");
					await box.pressSequentially(question);
					const forwarding = phone.waitForRequest(
						(r) =>
							new URL(r.url()).pathname.endsWith("/cockpit.forward") &&
							!!r.postData()?.includes("conversationSend"),
					);
					await send.tap();
					expect(new URL((await forwarding).url()).origin).toBe(origin(visitor));
					await chat.getByText("收到", { exact: true }).waitFor();
					const id = await chat.locator("article").first().getAttribute("data-input");
					expect(id).toBeTruthy();
					await desktop.locator(`article[data-input="${id}"]`).getByText("收到", { exact: true }).waitFor();
					expect(await box.inputValue()).toBe("");
					const rows = async (i: IsolatedInstance) =>
						(
							await readFile(
								join(i.isolatedHomeDirectoryPath, ".cline", "user-intent-records", "browser-submissions.jsonl"),
								"utf8",
							).catch(() => "")
						)
							.trim()
							.split("\n")
							.filter(Boolean)
							.map((line) => JSON.parse(line));
					expect(await rows(host)).toMatchObject([
						{
							recordId: id,
							instanceId,
							openedFromInstanceId: from,
							channel: "conversation",
							entries: [{ text: question }],
						},
					]);
					expect(await rows(visitor)).toHaveLength(0);
					await box.fill("等待停止。");
					await host.stopRuntimeTerminatingHostedSessions();
					await chat.getByText(/连不上 画室/).waitFor();
					expect(await link.getAttribute("href")).toBe("https://studio.example/?view=cockpit");
					expect(await icon.getAttribute("title")).toContain("连不上 画室");
					expect(await box.inputValue()).toBe("等待停止。");
					await host.restartRuntime();
					await chat.getByRole("button", { name: "在 画室 启动", exact: true }).click();
					await chat.getByText("收到", { exact: true }).waitFor();
					expect(proxy.conversationCalls.filter((s) => s === "conversationSend")).toHaveLength(1);
					await send.click();
					await chat.getByText("正在回答…", { exact: true }).waitFor();
					await chat.getByText("正在回答", { exact: true }).waitFor();
					await phone.getByRole("button", { name: "返回驾驶舱" }).tap();
					await icon.getByText("全局 Agent", { exact: true }).waitFor({ state: "attached" });
					expect(await icon.getAttribute("title")).toBe("全局 Agent");
					expect(await icon.getAttribute("aria-description")).toBe(
						"全局 Agent。拖动或用方向键移动，Home 恢复默认位置，回车打开对话。",
					);
					await icon.tap();
					await chat.getByText("正在回答", { exact: true }).waitFor();
					await chat.getByRole("button", { name: "停止", exact: true }).click();
					await chat.getByText("已停止这一轮").waitFor();
					expect(await rows(host)).toHaveLength(2);
					// 浏览器使用合成麦克风。只替换开窗端识别响应和系统朗读，不接触真实服务商。
					let attempts = 0;
					await phone.route(`${origin(visitor)}/api/trpc/voice.transcribe**`, async (route) => {
						const recording = route.request().postDataJSON();
						expect(recording.purpose).toBe("chief_conversation");
						expect(recording.audio).toBeTruthy();
						const data = attempts++
							? { ok: true, accounted: true, text: "说个笑话。", corrections: [] }
							: { ok: false, reason: "configuration" };
						await route.fulfill({ json: { result: { data } } });
					});
					await chat.getByRole("button", { name: "开始录音" }).click();
					await chat.getByText("保留本次 WAV 供下载").waitFor();
					await chat.getByRole("button", { name: "停止录音" }).click();
					await chat.getByText(/请在 AI 与播报设置中配置/).waitFor();
					await chat.getByRole("button", { name: "重试识别" }).click();
					await chat.getByText(/语音草稿/).waitFor();
					expect(await box.inputValue()).toBe(question);
					await send.click();
					await chat.getByText("收到", { exact: true }).nth(1).waitFor();
					expect((await rows(host)).at(-1)).toMatchObject({
						openedFromInstanceId: from,
						entries: [{ text: question, voice: true }],
					});
					await phone.evaluate(`window.speechSynthesis.speak = (utterance) => {
						document.body.dataset.read = utterance.text;
						utterance.dispatchEvent(new Event("end"));
					}`);
					await chat.getByRole("button", { name: "念给我听" }).last().click();
					await phone.locator('body[data-read="收到"]').waitFor();
					expect(await chat.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
					proxy.faults.oldConversation = true;
					await phone.evaluate('window.dispatchEvent(new Event("online"))');
					await chat.getByText(/画室 需要更新/).waitFor();
					expect(await chat.locator("article").count()).toBe(0);
					await phone.reload();
					await phone.getByRole("button", { name: "全局 Agent 对话", exact: true }).click();
					await chat.getByText(/画室 需要更新/).waitFor();
					await chat.locator("header").getByText("需要更新", { exact: true }).waitFor();
					expect(await icon.getAttribute("aria-description")).toContain("需要更新");
					expect(await link.getAttribute("href")).toBe("https://studio.example/?view=cockpit");
					const count = proxy.conversationCalls.length;
					await phone.getByRole("button", { name: "返回驾驶舱" }).click();
					await phone.getByRole("button", { name: "全局 Agent 对话", exact: true }).click();
					await chat.getByText(/画室 需要更新/).waitFor();
					expect(proxy.conversationCalls).toHaveLength(count);
					proxy.faults.oldConversation = false;
					await phone.reload();
					await phone.getByRole("button", { name: "全局 Agent 对话", exact: true }).click();
					await chat.getByText("空闲", { exact: true }).waitFor();
					expect((await host.cli("instance", "grant", "revoke", "--grant-id", grantId)).exitCode).toBe(0);
					await phone.evaluate('window.dispatchEvent(new Event("online"))');
					await chat
						.locator("header")
						.getByText(/权限不足/)
						.waitFor();
					expect(await chat.locator("article").count()).toBe(0);
					expect(await rows(host)).toHaveLength(3);
					expect(directRequests).toEqual([]);
				} finally {
					await browser.close();
				}
			},
		);

		it("驾驶舱真实配对：只在所属端回答、查回执与收录，缺端不影响本机", async (context) => {
			const packaged = process.env.KANBAN_COCKPIT_PACKAGED_CLI_PATH;
			const [a, b] = await Promise.all([
				startIsolatedInstance(packaged, true),
				startIsolatedInstance(packaged, true),
			]);
			const origin = (instance: IsolatedInstance) => `http://127.0.0.1:${instance.runtimePort}`;
			const runtime = (instance: IsolatedInstance) => join(instance.isolatedHomeDirectoryPath, ".cline", "kanban");
			const workspaceId = SHARED_PROJECT_DIRECTORY_NAME;
			const port = async (instance: IsolatedInstance) => {
				const url = origin(instance);
				const headers = { origin: url, referer: `${url}/` };
				const status = await fetch(`${url}/api/passcode/status`, { headers });
				const cookie = status.headers.get("set-cookie")?.split(";")[0];
				assert(cookie);
				const session = { ...headers, cookie, "content-type": "application/json" };
				const nonce = await fetch(`${url}/api/trpc/runtime.issueKanbanWebUiPageLoadRequestOriginNonce`, {
					method: "POST",
					headers: session,
				});
				const token = (
					(await nonce.json()) as { result: { data: { kanbanWebUiPageLoadIssuedRequestOriginNonce: string } } }
				).result.data.kanbanWebUiPageLoadIssuedRequestOriginNonce;
				return createTRPCProxyClient<RuntimeAppRouter>({
					links: [
						httpBatchLink({
							url: `${url}/api/trpc`,
							headers: { ...session, [KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: token },
						}),
					],
				});
			};
			const seed = async (instance: IsolatedInstance, questionMarkdown: string) => {
				const args = ["--project-path", instance.repositoryPath];
				const created = await instance.cli(
					"task",
					"create",
					...args,
					"--title",
					questionMarkdown,
					"--prompt",
					"合成问题",
					"--start-in-plan-mode",
					"false",
					"--agent-id",
					"claude",
				);
				expect(created.json.ok).toBe(true);
				const taskId = String((created.json.task as { id: string }).id);
				expect((await instance.cli("task", "start", ...args, "--task-id", taskId)).json.ok).toBe(true);
				const client = createTRPCProxyClient<RuntimeAppRouter>({
					links: [
						httpBatchLink({
							url: `${origin(instance)}/api/trpc`,
							headers: { "x-kanban-workspace-id": workspaceId },
						}),
					],
				});
				const state = await client.workspace.getState.query();
				const card = state.board.columns.flatMap((c) => c.cards).find((c) => c.id === taskId);
				const incarnation = state.sessions[taskId]?.runtimeSessionIncarnationId;
				assert(card && incarnation);
				const decisionId = randomUUID(),
					now = Date.now();
				const record: PersistedAgentRaisedPendingUserDecision = {
					binding: { workspaceTaskId: taskId, taskCreatedAt: card.createdAt, conversationSessionId: taskId },
					workspaceId,
					taskId,
					decisionId,
					agentId: "claude",
					sessionTransport: "pty_terminal",
					decisionKind: "ordinary_user_question",
					questionMarkdown,
					options: [],
					allowsFreeformAnswer: true,
					askedAt: now,
					graceDeadlineAt: null,
					reclaimedAt: null,
					originRuntimeSessionIncarnationId: incarnation,
					originTurnSequence: 1,
					sourceHarnessSignal: "fixture",
					status: "pending",
					supersededByDecisionId: null,
					answer: null,
					pendingAnswerDraft: null,
					answerDeliveryState: "not_answered",
					answerDeliveryIdempotencyKey:
						buildAgentRaisedPendingUserDecisionAnswerDeliveryIdempotencyKey(decisionId),
					lastAnswerDeliveryFailureReason: null,
					createdAt: now,
					updatedAt: now,
					payloadSchemaVersion: AGENT_RAISED_PENDING_USER_DECISION_SCHEMA_VERSION,
				};
				const path = join(runtime(instance), "workspaces", workspaceId, "agent-raised-pending-user-decisions.json");
				const previous = JSON.parse(await readFile(path, "utf8").catch(() => "[]"));
				const publish = async () => {
					await writeFile(`${path}.tmp`, JSON.stringify([...previous, record]));
					await rename(`${path}.tmp`, path);
				};
				return { record, publish };
			};
			const left = await port(a),
				right = await port(b);
			await left.peerInstanceAccess.setLocalInstanceDisplayName.mutate({ displayName: "画室" });
			await right.peerInstanceAccess.setLocalInstanceDisplayName.mutate({ displayName: "印厂" });
			const [first, second] = await Promise.all([seed(a, "封面用哪种颜色？"), seed(b, "内页用哪种纸？")]);
			const {
				owningInstanceId: owner,
				proxy,
				grantId,
			} = await pairForScenario(b, a, {
				accessorDisplayName: "画室",
				permissionLevel: "act_as_user",
				dropReceipts: true,
			});
			assert(proxy);
			const { owningInstanceId: visitor } = await pairForScenario(a, b, {
				accessorDisplayName: "印厂",
				permissionLevel: "act_as_user",
			});

			const list = () =>
				left.cockpit.forward.mutate({ owner, request: { name: "listItems", input: { refresh: true } } });
			const remote = async () => {
				const result = await list();
				expect(result.status).toBe("ok");
				assert(result.status === "ok");
				return cockpitListSchema.parse(result.data);
			};
			await first.publish();
			const initial = await remote();
			expect(await list()).toMatchObject({ status: "ok", cockpitHost: { configured: false } });

			const browser = packaged
				? await (
						createRequire(resolve("web-ui/package.json"))("playwright-core") as { chromium: BrowserType }
					).chromium.launch({ headless: true })
				: null;
			try {
				const desktop = await browser?.newContext({ viewport: { width: 1340, height: 800 } });
				const page = await desktop?.newPage();
				const shot = async (name: string) => {
					const dir = process.env.KANBAN_COCKPIT_SCREENSHOTS;
					if (dir && page) await page.screenshot({ path: join(dir, `${name}.png`) });
				};
				if (page) {
					await page.goto(`${origin(a)}/?view=cockpit`);
					await page.getByRole("heading", { name: first.record.questionMarkdown }).waitFor();
				}
				const waiting = left.cockpit.forward.mutate({
					owner,
					request: { name: "waitForChange", input: { generation: initial.generation } },
				});
				const start = Date.now();
				await second.publish();
				const notice = await waiting;
				expect(notice.status).toBe("ok");
				if (notice.status === "ok") expect(notice.data).not.toEqual(initial.generation);
				if (page) {
					await page.getByRole("button", { name: /内页用哪种纸/ }).waitFor();
					await page.getByRole("button", { name: /等你决定.*2/ }).waitFor();
				}
				const addedMs = Date.now() - start;
				await context.annotate(`新题可见耗时 ${addedMs} ms`);
				await shot("inbox");
				const local = await left.cockpit.listItems.mutate({ refresh: true });
				const other = await remote();
				expect(local.counts.pending).toBe(1);
				expect(other.counts.pending).toBe(1);
				const row = other.rows[0];
				assert(row);
				const detail = async () => {
					const result = await left.cockpit.forward.mutate({
						owner,
						request: { name: "getItem", input: { itemId: row.itemId } },
					});
					assert(result.status === "ok");
					expect(result.cockpitHost).toBeUndefined();
					return cockpitItemSchema.parse(result.data);
				};
				let item = await detail();
				expect(item.capabilities).toContain("answer");
				const action = (text: string): Extract<CockpitAction, { kind: "answer" }> => ({
					kind: "answer",
					itemId: item.itemId,
					requestId: randomUUID(),
					occurrenceId: item.occurrenceId,
					questionId: item.questionId ?? "",
					expectedRevision: item.revision,
					expectedHandlingVersion: item.handlingVersion,
					channel: "cockpit",
					orderedQuestionAnswers: [
						{
							decisionQuestionId: item.orderedQuestions[0]?.decisionQuestionId ?? "",
							selectedOptionIds: [],
							freeformText: text,
						},
					],
				});
				const post = (input: CockpitAction) =>
					left.cockpit.forward.mutate({ owner, request: { name: "handleItem", input } });
				const check = (input: CockpitAction) =>
					left.cockpit.forward.mutate({
						owner,
						request: { name: "getHandlingResult", input: { itemId: item.itemId, requestId: input.requestId } },
					});
				expect((await post({ ...action("试写"), expectedRevision: "old" })).status).toBe("conflict");
				expect(await left.cockpit.listRecentHandlingRequests.mutate()).toEqual([]);
				let answer = action("cotton-paper");
				if (page) {
					await page.getByRole("button", { name: /内页用哪种纸/ }).click();
					await page.getByRole("heading", { name: second.record.questionMarkdown }).waitFor();
					await page.locator("article textarea").first().fill("previous-answer");
					let edited = false;
					await page.route("**/api/trpc/cockpit.forward**", async (route) => {
						if (!edited && route.request().postDataJSON()?.request?.name === "handleItem") {
							edited = true;
							second.record.questionMarkdown = "新版内页用哪种纸？";
							await second.publish();
						}
						await route.continue();
					});
					await page.getByRole("button", { name: "提交回答", exact: true }).click();
					await page.getByText("问题已更新，请核对新问题。").first().waitFor();
					await page.getByRole("heading", { name: "新版内页用哪种纸？" }).waitFor();
					expect(await page.locator("article textarea").first().inputValue()).toBe("");
					expect(await right.cockpit.listRecentHandlingRequests.mutate()).toEqual([]);
					await shot("revised");
					item = await detail();
					await page.locator("article textarea").first().fill("cotton-paper");
					await shot("answer");
				}
				proxy.dropNextResponseOf("cockpit.serve.handleItem");
				const time = Date.now();
				const submitted = page
					? (async () => {
							const response = page.waitForResponse(
								(r) =>
									r.url().includes("cockpit.forward") &&
									r.request().postDataJSON()?.request?.name === "handleItem",
							);
							await page.getByRole("button", { name: "提交回答", exact: true }).click();
							const reply = await response;
							answer = reply.request().postDataJSON().request.input;
							return (await reply.json()).result.data;
						})()
					: post(answer);
				if (page) await page.getByRole("button", { name: /等你决定.*1/ }).waitFor();
				const handledMs = Date.now() - time;
				if (page)
					for (const [description, elapsed] of Object.entries({ 新题: addedMs, 回答: handledMs }))
						await judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline(
							context,
							{
								waitedForDescription: `驾驶舱收到对端${description}`,
								softDeadlineMsExpectedOnUncontendedHost: 3000,
								hardDeadlineMsOnlyExplainedByRealHangOrRegression: 12000,
							},
							elapsed,
						);
				await context.annotate(`处理后更新耗时 ${handledMs} ms`);
				const artifacts = process.env.KANBAN_COCKPIT_SCREENSHOTS;
				if (page && artifacts)
					await writeFile(join(artifacts, "latency.json"), JSON.stringify({ addedMs, handledMs }));
				expect((await submitted).status).toBe("unknown");
				if (page) {
					await page
						.getByText(/提交结果未知/)
						.first()
						.waitFor();
					await shot("unknown");
					proxy.faults.offline = true;
					await page.getByRole("button", { name: "刷新", exact: true }).click();
					await page
						.getByText(/印厂.*结果未知/)
						.first()
						.waitFor();
					await page.getByRole("button", { name: /设备连接异常/ }).click();
					await page.getByRole("alert").filter({ hasText: "连接中断" }).waitFor();
					await shot("disconnected");
					await page.getByRole("alert").getByRole("button", { name: "先不看这台" }).click();
					await page.getByRole("alert").filter({ hasText: "连接中断" }).waitFor({ state: "hidden" });
					expect((await left.cockpit.devices.mutate()).peers[0]?.disabled).toBe(true);
					expect((await list()).status).toBe("disabled");
					await page.keyboard.press("Escape");
					await shot("disabled-unknown");
					await page.getByRole("button", { name: /等你决定/ }).click();
					await page.getByRole("heading", { name: first.record.questionMarkdown }).waitFor();
					proxy.faults.offline = false;
					await page.getByRole("button", { name: "核对处理结果" }).click();
					await page
						.getByText(/已核对回执/)
						.first()
						.waitFor();
				}
				if (!page) {
					const previous = await remote();
					proxy.faults.holdNextWait = true;
					const { revision } = await left.cockpit.devices.mutate();
					const wait = left.cockpit.waitForSources.mutate({
						revision,
						sources: [{ owner, generation: previous.generation }],
					});
					await waitForConditionWithinLoadSensitiveTwoTierDeadline(
						context,
						{
							waitedForDescription: "配对链路已收到只含对端的长等待",
							softDeadlineMsExpectedOnUncontendedHost: 3000,
							hardDeadlineMsOnlyExplainedByRealHangOrRegression: 12000,
						},
						() => !proxy.faults.holdNextWait,
					);
					await left.cockpit.setDevice.mutate({ owner, disabled: true });
					expect(await wait).toMatchObject({ kind: "devices", directory: { peers: [{ disabled: true }] } });
				}
				expect((await list()).status).toBe("disabled");
				const receipt = await check(answer);
				expect(receipt).toMatchObject({
					status: "ok",
					data: { kind: "answer", result: "recorded", requestId: answer.requestId },
				});
				expect(await check(answer)).toMatchObject({
					status: "ok",
					data: { requestId: answer.requestId, result: "recorded" },
				});
				await left.cockpit.setDevice.mutate({ owner, disabled: false });
				expect((await detail()).section).toBe("handled");
				expect(
					(await right.cockpit.listItems.mutate({ section: "handled", refresh: true })).rows.some(
						(r) => r.itemId === item.itemId,
					),
				).toBe(true);
				expect(await left.cockpit.listRecentHandlingRequests.mutate()).toEqual([]);
				const utterances = (instance: IsolatedInstance) =>
					readFile(
						join(
							instance.isolatedHomeDirectoryPath,
							".cline",
							"user-intent-records",
							"browser-submissions.jsonl",
						),
						"utf8",
					).catch(() => "");
				const delivered = () =>
					readFile(join(b.isolatedHomeDirectoryPath, "fixture-input"), "utf8").catch(() => "");

				await waitForConditionWithinLoadSensitiveTwoTierDeadline(
					context,
					{
						waitedForDescription: "所属端接收答案和原话",
						softDeadlineMsExpectedOnUncontendedHost: 5000,
						hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30000,
					},
					async () =>
						(await delivered()).includes("cotton-paper") && (await utterances(b)).includes("cotton-paper"),
				);
				expect((await delivered()).split("cotton-paper")).toHaveLength(2);
				expect(await utterances(a)).toBe("");
				expect(JSON.parse((await utterances(b)).trim())).toMatchObject({
					instanceId: owner,
					openedFromInstanceId: visitor,
				});
				expect((await post(action("other"))).status).toBe("conflict");
				const standalone = createTRPCProxyClient<RuntimeAppRouter>({
					links: [httpBatchLink({ url: `${origin(a)}/api/trpc` })],
				});
				await expect(
					standalone.cockpit.forward.mutate({ owner, request: { name: "listItems", input: {} } }),
				).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });
				const race = await seed(b, "书脊需要留白吗？");
				await race.publish();
				const question = (await remote()).rows.find((r) => r.headline === race.record.questionMarkdown);
				assert(question);
				const target = await right.cockpit.getItem.mutate({ itemId: question.itemId });
				assert(target?.questionId);
				const reply = (text: string): CockpitAction => ({
					...action(text),
					itemId: target.itemId,
					occurrenceId: target.occurrenceId,
					questionId: target.questionId ?? "",
					expectedHandlingVersion: target.handlingVersion,
					expectedRevision: target.revision,
				});
				const [one, two] = await Promise.all([
					post(reply("wide-margin")),
					right.cockpit.handleItem.mutate(reply("narrow-margin")).then(
						() => "ok",
						(e) => e.data?.code,
					),
				]);
				expect([one.status, two].filter((s) => s === "ok")).toHaveLength(1);
				expect([one.status, two].some((s) => s === "conflict" || s === "CONFLICT")).toBe(true);
				expect(
					(await right.cockpit.listRecentHandlingRequests.mutate()).filter((r) => r.itemId === target.itemId),
				).toHaveLength(1);
				proxy.faults.legacy = true;
				expect((await list()).status).toBe("old");
				if (page) {
					await page.goto(`${origin(a)}/?view=cockpit`);
					await page.getByRole("button", { name: /设备连接异常/ }).click();
					await page
						.getByText(/版本过旧/)
						.first()
						.waitFor();
					await shot("old");
					assert(browser);
					const phone = await browser.newPage({ viewport: { width: 360, height: 740 } });
					try {
						await phone.goto(`${origin(a)}/?view=cockpit`);
						await phone.getByRole("button", { name: /设备连接异常/ }).click();
						await phone.getByRole("alert").filter({ hasText: "版本过旧" }).waitFor();
						const board = await page.context().newPage();
						await board.goto(origin(a));
						await board
							.getByRole("link", { name: /驾驶舱 ≥1/ })
							.first()
							.waitFor();
						await page.getByRole("alert").getByRole("button", { name: "先不看这台" }).click();
						await board.getByRole("link", { name: "驾驶舱 1", exact: true }).first().waitFor();
						await board.close();
						await phone.getByRole("alert").filter({ hasText: "版本过旧" }).waitFor({ state: "hidden" });
						await phone.keyboard.press("Escape");
						await phone.getByRole("button", { name: "清单", exact: true }).click();
						await phone.getByRole("button", { name: /等你决定\s*1$/ }).waitFor();
						await phone.getByRole("button", { name: "数据来源、回执与标注" }).last().click();
						await phone.getByText("已停用").waitFor();
						await phone.getByRole("button", { name: "恢复", exact: true }).scrollIntoViewIfNeeded();
						if (artifacts)
							await phone.screenshot({ path: join(artifacts, "disabled-mobile.png"), animations: "disabled" });
						await phone.getByRole("button", { name: "恢复", exact: true }).click();
						await page.getByRole("alert").filter({ hasText: "版本过旧" }).waitFor();
					} finally {
						await phone.close();
					}
				}
				proxy.faults.legacy = false;
				await right.peerInstanceAccess.setGrantPermissionLevel.mutate({
					grantId,
					permissionLevel: "read",
					requireVerifiedWebUiPageLoadNonce: true,
				});
				expect((await list()).status).toBe("denied");
				if (page) {
					await page.reload();
					await page.getByRole("button", { name: /设备连接异常/ }).click();
					await page
						.getByText(/权限不足/)
						.first()
						.waitFor();
					await shot("denied");
				}
				await right.peerInstanceAccess.setGrantPermissionLevel.mutate({
					grantId,
					permissionLevel: "act_as_user",
					requireVerifiedWebUiPageLoadNonce: true,
				});
				proxy.faults.offline = true;
				expect((await list()).status).toBe("offline");
				expect((await left.cockpit.listItems.mutate({})).counts.pending).toBe(1);
				if (page) {
					await page.setViewportSize({ width: 360, height: 740 });
					await page.goto(`${origin(a)}/?view=cockpit`);
					await page.getByRole("button", { name: /设备连接异常/ }).click();
					await page.getByRole("alert").filter({ hasText: "连接中断" }).waitFor();
					await page.keyboard.press("Escape");
					await page.getByRole("button", { name: "清单", exact: true }).click();
					await page.getByRole("button", { name: /封面用哪种颜色/ }).waitFor();
					expect(await page.locator("body").evaluate((body) => body.scrollWidth)).toBeLessThanOrEqual(360);
					await shot("mobile");
					proxy.faults.offline = false;
					const restored = Date.now();
					await page.getByRole("button", { name: /设备连接异常/ }).waitFor({ state: "hidden", timeout: 60000 });
					await page.getByRole("button", { name: /已处理.*2/ }).waitFor();
					if (artifacts)
						await writeFile(
							join(artifacts, "latency.json"),
							JSON.stringify({ addedMs, handledMs, reconnectedMs: Date.now() - restored }),
						);
					await shot("restored");
					const oldCli = process.env.KANBAN_COCKPIT_PREVIOUS_CLI_PATH;
					if (oldCli) {
						const previous = await startIsolatedInstance(oldCli);
						try {
							await (await port(previous)).peerInstanceAccess.setLocalInstanceDisplayName.mutate({
								displayName: "旧印厂",
							});
							const oldPair = await pairForScenario(previous, a, {
								accessorDisplayName: "画室",
								permissionLevel: "act_as_user",
							});
							expect(
								(
									await left.cockpit.forward.mutate({
										owner: oldPair.owningInstanceId,
										request: { name: "listItems", input: {} },
									})
								).status,
							).toBe("old");
							await page.reload();
							await page.getByRole("button", { name: /设备连接异常/ }).click();
							await page
								.getByText(/旧印厂.*版本过旧/)
								.first()
								.waitFor();
							await shot("mixed");
							await page
								.getByRole("alert")
								.filter({ hasText: "旧印厂" })
								.getByRole("button", { name: "先不看这台" })
								.click();
							await page.getByRole("alert").filter({ hasText: "旧印厂" }).waitFor({ state: "hidden" });
							await page.keyboard.press("Escape");
							await page.getByRole("button", { name: "清单", exact: true }).click();
							await page.getByRole("button", { name: /等你决定\s*1$/ }).waitFor();
							await page.getByRole("button", { name: /已处理.*2/ }).waitFor();
							await shot("mixed-disabled");
							await page.close();
							await a.stopRuntimeTerminatingHostedSessions();
							await a.restartRuntime();
							const restarted = await port(a);
							const visible = await restarted.cockpit.devices.mutate();
							expect(visible.peers.find((p) => p.id === oldPair.owningInstanceId)?.disabled).toBe(true);
							expect(visible.peers.find((p) => p.id === owner)?.disabled).toBe(false);
						} finally {
							await previous.stopRuntimeTerminatingHostedSessions();
						}
					}
				}
			} finally {
				await browser?.close();
				await Promise.all([a.stopRuntimeTerminatingHostedSessions(), b.stopRuntimeTerminatingHostedSessions()]);
			}
		});

		it("任务文件由所属实例列目录和分段下载，降档后拒绝", async () => {
			const [owner, visitor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			const { owningInstanceId, grantId } = await pairForScenario(owner, visitor, {
				accessorDisplayName: "任务文件",
				permissionLevel: "act_as_user",
			});
			const workspaceId = `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`;
			const client = (instance: IsolatedInstance, id: string) =>
				createTRPCProxyClient<RuntimeAppRouter>({
					links: [
						httpBatchLink({
							url: `http://127.0.0.1:${instance.runtimePort}/api/trpc`,
							headers: async () => ({
								"x-kanban-workspace-id": id,
								[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]:
									await issueWebUiPageLoadNonce(instance.runtimePort),
							}),
						}),
					],
				});
			const local = client(owner, SHARED_PROJECT_DIRECTORY_NAME);
			const remote = client(visitor, workspaceId);
			const { taskId } = await local.workspace.addBacklogTask.mutate({ title: "文件测试", prompt: "文件测试" });
			const state = await local.workspace.getState.query();
			const card = state.board.columns.flatMap((c) => c.cards).find((c) => c.id === taskId);
			assert(card);
			card.worktreeMode = "inplace";
			await local.workspace.saveState.mutate({
				board: state.board,
				sessions: state.sessions,
				expectedRevision: state.revision,
			});
			const name = "未跟踪.txt";
			await writeFile(join(owner.repositoryPath, name), "owner");
			await writeFile(join(visitor.repositoryPath, name), "visitor");
			const list = () =>
				remote.runtime.listTaskDirectory.query({
					taskId,
					expectedTaskIncarnationCreatedAtEpochMs: card.createdAt,
					path: "",
				});
			expect((await list()).entries.some((e) => e.name === name)).toBe(true);
			const params = new URLSearchParams({
				workspaceId,
				taskId,
				expectedTaskIncarnationCreatedAtEpochMs: String(card.createdAt),
				source: "task_file",
				path: name,
			});
			const get = (init?: RequestInit) =>
				fetch(`http://127.0.0.1:${visitor.runtimePort}/api/task-file-download?${params.toString()}`, init);
			expect((await get({ method: "HEAD" })).headers.get("content-length")).toBe("5");
			expect(await (await get()).text()).toBe("owner");
			const part = await get({ headers: { range: "bytes=1-3" } });
			expect(part.status).toBe(206);
			expect(await part.text()).toBe("wne");
			expect((await get({ headers: { range: "bytes=10-" } })).status).toBe(416);
			params.set("source", "main_session_plan");
			expect((await get()).status).toBe(400);
			params.set("source", "task_file");
			expect((await get({ headers: { "If-Match": '"stale"' } })).status).toBe(409);
			await truncate(join(owner.repositoryPath, name), 64 * 1024 * 1024);
			const active = await get();
			expect(active.status).toBe(200);
			const reader = active.body?.getReader();
			assert(reader);
			expect((await reader.read()).done).toBe(false);
			for (const permissionLevel of ["operate", "read"] as const) {
				await local.peerInstanceAccess.setGrantPermissionLevel.mutate({
					grantId,
					permissionLevel,
					requireVerifiedWebUiPageLoadNonce: true,
				});
				if (permissionLevel === "operate") {
					const drain = async () => {
						while (!(await reader.read()).done) {
							/* 消耗降权前已在途的数据。 */
						}
					};
					await expect(drain()).rejects.toThrow();
				}
				expect((await get()).status).toBe(403);
				await expect(list()).rejects.toThrow();
			}
		});
		it("跨实例原生可视化：双向只读、历史、关联资源、断连恢复和撤权", async () => {
			const packaged = process.env.KANBAN_TASK_VISUALIZATION_PACKAGED_CLI_PATH;
			const [left, right] = await Promise.all([startIsolatedInstance(packaged), startIsolatedInstance(packaged)]);
			const origin = (instance: IsolatedInstance) => `http://127.0.0.1:${instance.runtimePort}`;
			const pair = async (owner: IsolatedInstance, visitor: IsolatedInstance, name: string) => {
				const { owningInstanceId: instanceId, grantId } = await pairForScenario(owner, visitor, {
					accessorDisplayName: name,
					permissionLevel: "read",
				});
				const workspaceId = `${instanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`;
				const task = await owner.cli(
					"task",
					"create",
					"--project-path",
					owner.repositoryPath,
					"--title",
					name,
					"--prompt",
					"可视化隔离测试",
					"--start-in-plan-mode",
					"true",
				);
				expect(task.exitCode).toBe(0);
				const taskId = (task.json.task as { id: string }).id;
				const source = join(owner.repositoryPath, "chart.html");
				const directory = join(owner.repositoryPath, "assets");
				await mkdir(directory);
				await writeFile(
					join(directory, "mark.js"),
					`document.body.dataset.loaded="yes";
					fetch("assets/value.json").then(r=>r.json()).then(x=>document.body.dataset.value=x.value);
					try{parent.document.title="unsafe";}catch{document.body.dataset.isolated="yes";}
					fetch("/api/passcode/status").then(()=>document.body.dataset.control="allowed",()=>document.body.dataset.control="blocked")`,
				);
				await writeFile(join(directory, "style.css"), "h1{color:rgb(50, 100, 150)}");
				await writeFile(join(directory, "value.json"), JSON.stringify({ value: name }));
				await writeFile(
					join(directory, "图.svg"),
					'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle r="5"/></svg>',
				);
				for (const version of [1, 2]) {
					await writeFile(
						source,
						`<!doctype html><link rel="stylesheet" href="assets/style.css"><h1>${name}-v${version}</h1><img src="assets/图.svg"><script src="assets/mark.js"></script>`,
					);
					const result = await owner.cli(
						"task",
						"visualization",
						"publish",
						"--project-path",
						owner.repositoryPath,
						"--task-id",
						taskId,
						"--title",
						name,
						"--source-html-file",
						source,
						"--resource-mapping",
						`assets=${directory}`,
					);
					expect(result.json.status).toBe("published");
				}
				const client = createTRPCProxyClient<RuntimeAppRouter>({
					links: [
						httpBatchLink({
							url: `${origin(visitor)}/api/trpc`,
							headers: { "x-kanban-workspace-id": workspaceId },
						}),
					],
				}).taskVisualizationArtifacts;
				const list = await client.list.query({ taskId });
				expect(list.latestPreviewRequest).toBeNull();
				expect(list.artifacts).toHaveLength(1);
				expect(list.artifacts[0]).toMatchObject({ workspaceId, taskId, versionNumber: 2 });
				const selection = { taskId, visualizationArtifactId: list.artifacts[0].visualizationArtifactId };
				const { revisions } = await client.listRevisions.query(selection);
				expect(revisions.map((v) => v.versionNumber)).toEqual([2, 1]);
				const [first, current] = await Promise.all(
					revisions
						.slice()
						.reverse()
						.map((item) => client.preparePreview.query({ ...selection, revisionId: item.revisionId })),
				);
				expect(first).not.toHaveProperty("peerContentAccess");
				expect(JSON.stringify(first)).not.toContain(owner.repositoryPath);
				expect(new URL(first.viewerRelativeUrl, origin(visitor)).searchParams.get("workspaceId")).toBe(workspaceId);
				const entry = new URL(first.contentRelativeUrl, origin(visitor));
				const html = await fetch(entry);
				expect(html.status).toBe(200);
				expect(html.headers.get("content-security-policy")).not.toContain("http: https:");
				expect(html.headers.get("cache-control")).toBe("no-store");
				const text = await html.text();
				expect(text).toContain(`${name}-v1`);
				expect(text).toContain(first.contentLoadConfirmationId);
				expect(text).toContain(workspaceId);
				expect(await (await fetch(new URL("assets/value.json", entry))).json()).toEqual({ value: name });
				expect((await fetch(new URL("assets/mark.js", entry), { method: "HEAD" })).status).toBe(200);
				expect((await fetch(new URL("undeclared.txt", entry))).status).toBe(404);
				expect((await fetch(entry, { method: "POST" })).status).toBe(405);
				await expect(client.requestPreview.mutate(selection)).rejects.toThrow();
				await expect(client.publish.mutate({ taskId, publicationRequestId: randomUUID() })).rejects.toThrow();
				return {
					entry,
					first,
					current,
					client,
					selection,
					createdAt: (
						(await owner.cli("task", "get", "--task-id", taskId, "--project-path", owner.repositoryPath)).json
							.task as { createdAt: number }
					).createdAt,
					grantId,
				};
			};
			const forward = await pair(left, right, "左侧");
			const reverse = await pair(right, left, "右侧");
			const browser = packaged
				? await (
						createRequire(resolve("web-ui/package.json"))("playwright-core") as { chromium: BrowserType }
					).chromium.launch({ headless: true })
				: null;
			try {
				const page = await browser?.newPage();
				if (page) {
					const query = new URLSearchParams({
						expandedView: "task_visualization",
						expandedWorkspaceId: forward.first.artifact.workspaceId,
						expandedTaskId: forward.first.artifact.taskId,
						expandedTaskIncarnationCreatedAtEpochMs: String(forward.createdAt),
						expandedVisualizationArtifactId: forward.first.artifact.visualizationArtifactId,
						expandedVisualizationRevisionId: forward.first.artifact.revisionId,
					});
					expect(Number.isSafeInteger(forward.createdAt)).toBe(true);
					query.set("task", forward.first.artifact.taskId);
					await page.goto(`${origin(right)}/${forward.first.artifact.workspaceId}?${query}`);
					await page.frameLocator('iframe[title="左侧"]').getByText("左侧-v1").waitFor({ timeout: 20_000 });
					await page.goto(origin(right) + forward.current.viewerRelativeUrl);
					const content = page.frameLocator("iframe");
					await content
						.locator('body[data-loaded="yes"][data-value="左侧"][data-isolated="yes"][data-control="blocked"]')
						.waitFor();
					const frame = page.frames().find((item) => item.url().includes("/api/task-visualization-content/peer/"));
					if (!frame) throw new Error("未找到远端预览 frame");
					expect(await frame.evaluate<string>('getComputedStyle(document.querySelector("h1")).color')).toBe(
						"rgb(50, 100, 150)",
					);
					expect(await frame.evaluate<number>('document.querySelector("img").naturalWidth')).toBe(16);
					await page.getByLabel("选择可视化版本").selectOption(forward.first.artifact.revisionId);
					await content.getByText("左侧-v1").waitFor();
					expect(new URL(page.url()).searchParams.get("revisionId")).toBe(forward.first.artifact.revisionId);
					await page.reload();
					await content.getByText("左侧-v1").waitFor();
					await page.getByText("正在读取可视化…").waitFor({ state: "hidden" });
				}
				await sigkillChildProcessAndWaitForExit(left.runtime);
				expect((await fetch(forward.entry)).ok).toBe(false);
				if (page) {
					await page.evaluate('window.dispatchEvent(new Event("online"))');
					await page.getByRole("alert").filter({ hasText: "不可达" }).waitFor();
					expect(await page.locator("iframe").count()).toBe(0);
				}
				await left.restartRuntime();
				if (page) {
					await page.evaluate('window.dispatchEvent(new Event("online"))');
					await page.frameLocator("iframe").getByText("左侧-v1").waitFor();
				}
				expect((await left.cli("instance", "grant", "revoke", "--grant-id", forward.grantId)).exitCode).toBe(0);
				expect((await fetch(forward.entry)).ok).toBe(false);
				expect((await fetch(new URL("assets/mark.js", forward.entry))).ok).toBe(false);
				if (page) {
					await page.evaluate('window.dispatchEvent(new Event("online"))');
					await page
						.getByRole("alert")
						.filter({ hasText: /授权|拒绝/ })
						.waitFor();
					expect(await page.locator("iframe").count()).toBe(0);
				}
				const reversePreview = await reverse.client.preparePreview.query(reverse.selection);
				expect(await (await fetch(new URL(reversePreview.contentRelativeUrl, origin(left)))).text()).toContain(
					"右侧-v2",
				);
			} finally {
				await browser?.close();
			}
		});

		it("配对后经本机转发读写所属实例的任务；同名项目不串线；降档与撤权立即生效；所属实例离线不影响本机", async (testContext) => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);

			const createLocalTask = async (instance: IsolatedInstance, title: string) => {
				const created = await instance.cli(
					"task",
					"create",
					"--project-path",
					instance.repositoryPath,
					"--title",
					title,
					"--prompt",
					`${title} 的正文`,
					"--start-in-plan-mode",
					"true",
				);
				expect(created.json.ok, JSON.stringify(created.json)).toBe(true);
				return (created.json.task as { id: string }).id;
			};
			const owningTaskId = await createLocalTask(owning, "所属实例上的任务");
			const accessorTaskId = await createLocalTask(accessor, "来访实例上的任务");

			// ── 所属实例开入口、签发只读 grant；来访实例用配对码配对 ─────────────────────────
			const ingressPort = await findFreeLoopbackPort();
			const settings = await owning.cli(
				"instance",
				"settings",
				"--ingress-host",
				"127.0.0.1",
				"--ingress-port",
				String(ingressPort),
				"--accepts-new-tasks",
				"true",
			);
			expect(settings.exitCode, JSON.stringify(settings.json)).toBe(0);
			expect(settings.json.activeIngressListenerInThisRuntimeProcess).toEqual({
				host: "127.0.0.1",
				port: ingressPort,
			});

			// ── 83e8f B5 回归：真实 runtime 上浏览器来源必须经页面加载 Nonce 强校验，CLI 放行绝不削弱浏览器防护 ──
			const owningOrigin = `http://127.0.0.1:${owning.runtimePort}`;
			const owningSettingsEndpoint = `${owningOrigin}/api/trpc/peerInstanceAccess.updateLocalInstanceSettings`;
			const NONCE_GUARD_ERROR_FRAGMENT = "高危跨实例管理操作需要已校验的本机页面加载 Nonce";
			const postSettingsRaw = async (
				headers: Record<string, string>,
				body: Record<string, unknown>,
			): Promise<{ status: number; text: string }> => {
				const response = await fetch(owningSettingsEndpoint, {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify(body),
				});
				return { status: response.status, text: await response.text() };
			};
			const browserWithoutNonce = await postSettingsRaw(
				{ origin: owningOrigin, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" },
				{ acceptsNewTasksFromPeerInstances: false },
			);
			expect(browserWithoutNonce.status, browserWithoutNonce.text).toBe(403);
			expect(browserWithoutNonce.text).toContain(NONCE_GUARD_ERROR_FRAGMENT);
			const secFetchSiteWithoutNonce = await postSettingsRaw(
				{ "sec-fetch-site": "same-origin" },
				{ acceptsNewTasksFromPeerInstances: false },
			);
			expect(secFetchSiteWithoutNonce.status, secFetchSiteWithoutNonce.text).toBe(403);
			expect(secFetchSiteWithoutNonce.text).toContain(NONCE_GUARD_ERROR_FRAGMENT);
			const refererWithoutNonce = await postSettingsRaw(
				{ referer: `${owningOrigin}/` },
				{ acceptsNewTasksFromPeerInstances: false },
			);
			expect(refererWithoutNonce.status, refererWithoutNonce.text).toBe(403);
			expect(refererWithoutNonce.text).toContain(NONCE_GUARD_ERROR_FRAGMENT);
			const explicitFlagWithoutNonce = await postSettingsRaw(
				{},
				{ acceptsNewTasksFromPeerInstances: false, requireVerifiedWebUiPageLoadNonce: true },
			);
			expect(explicitFlagWithoutNonce.status, explicitFlagWithoutNonce.text).toBe(403);
			expect(explicitFlagWithoutNonce.text).toContain(NONCE_GUARD_ERROR_FRAGMENT);
			const unknownNonceBrowser = await postSettingsRaw(
				{
					origin: owningOrigin,
					"sec-fetch-site": "same-origin",
					[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: "never-issued-nonce-2b803",
				},
				{ acceptsNewTasksFromPeerInstances: false, requireVerifiedWebUiPageLoadNonce: true },
			);
			expect(unknownNonceBrowser.status, unknownNonceBrowser.text).toBe(412);
			expect(unknownNonceBrowser.text).toContain(
				KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
			);
			const verifiedOwningNonce = await issueWebUiPageLoadNonce(owning.runtimePort);
			const spoofedCliHeader = encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
				collectKanbanCliInvocationEnvironmentActorClaims({
					environment: {
						KANBAN_TASK_ID: "2b803",
						KANBAN_HOOK_WORKSPACE_ID: SHARED_PROJECT_DIRECTORY_NAME,
						KANBAN_TASK_CONVERSATION_SESSION_ID: "2b803",
					},
					invokingKanbanCliCodeVersion: "test-version",
					invokingProcessWorkingDirectory: null,
				}),
			);
			// 省略 requireVerifiedWebUiPageLoadNonce：真实浏览器攻击者企图伪造 CLI（无 Nonce 或带合法 Nonce）均必拒 403
			const browserSpoofingCliNoNonceNoFlag = await postSettingsRaw(
				{
					origin: owningOrigin,
					"sec-fetch-site": "same-origin",
					"sec-fetch-dest": "empty",
					[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: spoofedCliHeader,
				},
				{ acceptsNewTasksFromPeerInstances: false },
			);
			expect(browserSpoofingCliNoNonceNoFlag.status, browserSpoofingCliNoNonceNoFlag.text).toBe(403);
			expect(browserSpoofingCliNoNonceNoFlag.text).toContain(NONCE_GUARD_ERROR_FRAGMENT);
			const browserSpoofingCliWithNonceNoFlag = await postSettingsRaw(
				{
					origin: owningOrigin,
					"sec-fetch-site": "same-origin",
					"sec-fetch-dest": "empty",
					[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: verifiedOwningNonce,
					[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: spoofedCliHeader,
				},
				{ acceptsNewTasksFromPeerInstances: false },
			);
			expect(browserSpoofingCliWithNonceNoFlag.status, browserSpoofingCliWithNonceNoFlag.text).toBe(403);
			expect(browserSpoofingCliWithNonceNoFlag.text).toContain(NONCE_GUARD_ERROR_FRAGMENT);
			const browserSpoofingCliWithNonceAndFlag = await postSettingsRaw(
				{
					origin: owningOrigin,
					"sec-fetch-site": "same-origin",
					"sec-fetch-dest": "empty",
					[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: verifiedOwningNonce,
					[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: spoofedCliHeader,
				},
				{ acceptsNewTasksFromPeerInstances: false, requireVerifiedWebUiPageLoadNonce: true },
			);
			expect(browserSpoofingCliWithNonceAndFlag.status, browserSpoofingCliWithNonceAndFlag.text).toBe(403);
			expect(browserSpoofingCliWithNonceAndFlag.text).toContain(NONCE_GUARD_ERROR_FRAGMENT);
			// 确认上述全部被拒请求均未产生任何持久状态副作用
			const overviewAfterRejectedBrowserCalls = (await owning.cli("instance", "show")).json as {
				settings: { acceptsNewTasksFromPeerInstances: boolean };
			};
			expect(overviewAfterRejectedBrowserCalls.settings.acceptsNewTasksFromPeerInstances).toBe(true);
			// 合法 Nonce 浏览器写入：实际把 acceptsNewTasksFromPeerInstances 从 true 翻为 false 并回读确认落盘，再恢复为 true
			const verifiedBrowserHeaders = {
				origin: owningOrigin,
				"sec-fetch-site": "same-origin",
				"sec-fetch-dest": "empty",
				referer: `${owningOrigin}/`,
				[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: verifiedOwningNonce,
			};
			const validBrowserToggleOff = await postSettingsRaw(verifiedBrowserHeaders, {
				acceptsNewTasksFromPeerInstances: false,
				requireVerifiedWebUiPageLoadNonce: true,
			});
			expect(validBrowserToggleOff.status, validBrowserToggleOff.text).toBe(200);
			expect(validBrowserToggleOff.text).toContain('"acceptsNewTasksFromPeerInstances":false');
			const overviewAfterBrowserToggleOff = (await owning.cli("instance", "show")).json as {
				settings: { acceptsNewTasksFromPeerInstances: boolean };
			};
			expect(overviewAfterBrowserToggleOff.settings.acceptsNewTasksFromPeerInstances).toBe(false);
			const validBrowserRestoreOn = await postSettingsRaw(verifiedBrowserHeaders, {
				acceptsNewTasksFromPeerInstances: true,
				requireVerifiedWebUiPageLoadNonce: true,
			});
			expect(validBrowserRestoreOn.status, validBrowserRestoreOn.text).toBe(200);
			expect(validBrowserRestoreOn.text).toContain('"acceptsNewTasksFromPeerInstances":true');
			const overviewAfterBrowserRestoreOn = (await owning.cli("instance", "show")).json as {
				settings: { acceptsNewTasksFromPeerInstances: boolean };
			};
			expect(overviewAfterBrowserRestoreOn.settings.acceptsNewTasksFromPeerInstances).toBe(true);

			const issued = await owning.cli(
				"instance",
				"grant",
				"issue",
				"--accessor-name",
				"来访实例",
				"--permission",
				"read",
			);
			expect(issued.exitCode, JSON.stringify(issued.json)).toBe(0);
			const grantId = (issued.json.grant as { grantId: string }).grantId;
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
			const owningInstanceId = (paired.json.peer as { persistentKanbanInstanceId: string })
				.persistentKanbanInstanceId;
			const remoteTarget = ["--instance", owningInstanceId, "--project", SHARED_PROJECT_DIRECTORY_NAME];

			// 配对码不能在签发它的实例上使用。
			const selfPair = await owning.cli(
				"instance",
				"peer",
				"add",
				"--url",
				`http://127.0.0.1:${ingressPort}`,
				"--pairing-code",
				String(issued.json.pairingCode),
			);
			expect(selfPair.json.ok).toBe(false);

			// ── 读：同名项目各看各的 ─────────────────────────────────────────────────────
			const remoteList = await accessor.cli("task", "list", ...remoteTarget);
			expect((remoteList.json as TaskListing).tasks.map((task) => task.id)).toEqual([owningTaskId]);
			expect(remoteList.json.qualifiedWorkspaceId).toBe(`${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`);
			const localList = await accessor.cli("task", "list", "--project-path", accessor.repositoryPath);
			expect((localList.json as TaskListing).tasks.map((task) => task.id)).toEqual([accessorTaskId]);
			// 所属实例的任务号在来访实例本机的同名项目里查不到。
			const crossTalk = await accessor.cli(
				"task",
				"get",
				"--project-path",
				accessor.repositoryPath,
				"--task-id",
				owningTaskId,
			);
			expect(crossTalk.json.ok).toBe(false);
			const remoteGet = await accessor.cli("task", "get", ...remoteTarget, "--task-id", owningTaskId);
			expect((remoteGet.json.task as { title: string }).title).toBe("所属实例上的任务");

			// ── 写：只读档被拒，升到 operate 后生效，且确实落在所属实例 ────────────────────────
			const refused = await accessor.cli(
				"task",
				"update",
				...remoteTarget,
				"--task-id",
				owningTaskId,
				"--title",
				"不该成功",
			);
			expect(refused.json.ok).toBe(false);
			expect(String(refused.json.error)).toContain("operate");
			const upgradedGrant = await owning.cli(
				"instance",
				"grant",
				"set-permission",
				"--grant-id",
				grantId,
				"--permission",
				"operate",
			);
			expect(upgradedGrant.exitCode, JSON.stringify(upgradedGrant.json)).toBe(0);
			const updated = await accessor.cli(
				"task",
				"update",
				...remoteTarget,
				"--task-id",
				owningTaskId,
				"--title",
				"来访实例改的标题",
				"--subtitle",
				"设备增量缓存方案",
			);
			expect(updated.json.ok, JSON.stringify(updated.json)).toBe(true);
			const seenByOwner = await owning.cli(
				"task",
				"get",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				owningTaskId,
			);
			expect(seenByOwner.json.task).toMatchObject({ title: "来访实例改的标题", taskSubtitle: "设备增量缓存方案" });

			// ── 建卡：不给幂等键时 CLI 按内容自己算，原样重跑只建一张；本机看板不受影响 ─────────────────
			const createRemote = () =>
				accessor.cli(
					"task",
					"create",
					...remoteTarget,
					"--title",
					"来访实例在所属实例建的卡",
					"--prompt",
					"跨实例建卡回归",
					"--start-in-plan-mode",
					"true",
				);
			const firstCreate = await createRemote();
			expect(firstCreate.json.taskCreated, JSON.stringify(firstCreate.json)).toBe(true);
			expect(firstCreate.json.idempotencyKeyDerivedByCli).toBe(true);
			const retriedCreate = await createRemote();
			expect(retriedCreate.json.taskCreated).toBe(false);
			expect(retriedCreate.json.idempotencyKey).toBe(firstCreate.json.idempotencyKey);
			expect((retriedCreate.json.task as { id: string }).id).toBe((firstCreate.json.task as { id: string }).id);
			const owningListAfterCreate = await owning.cli("task", "list", "--project-path", owning.repositoryPath);
			expect((owningListAfterCreate.json as TaskListing).tasks.map((task) => task.title).sort()).toEqual(
				["来访实例在所属实例建的卡", "来访实例改的标题"].sort(),
			);
			const accessorListAfterCreate = await accessor.cli("task", "list", "--project-path", accessor.repositoryPath);
			expect((accessorListAfterCreate.json as TaskListing).tasks).toHaveLength(1);
			// 所属实例把来访的写操作记进来访记录：来源设备、procedure 与结果都在。
			const owningAccessLog = (await owning.cli("instance", "access-log", "--limit", "200")).json as unknown as {
				entries: Array<{ procedurePath: string | null; accessorDisplayName: string; outcome: string | null }>;
			};
			expect(owningAccessLog.entries).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						procedurePath: "workspace.createBacklogTaskCardForPeerInstance",
						accessorDisplayName: "来访实例",
						outcome: "succeeded",
					}),
				]),
			);

			// ── 界面建卡：浏览器经本机转发调用与 CLI 同一个入口（页面 nonce + 限定项目 ID）；目录带着所属实例的开关 ──────
			type AdvertisedCatalog = {
				instances: Array<{
					owningInstanceAdvertisedAccess: {
						grantedPermissionLevel: string;
						acceptsNewTasksFromPeerInstances: boolean;
						acceptsPeerFileTransfers: boolean;
					} | null;
				}>;
			};
			const advertisedBeforeWebCreate = (await accessor.cli("instance", "projects"))
				.json as unknown as AdvertisedCatalog;
			expect(advertisedBeforeWebCreate.instances[0]?.owningInstanceAdvertisedAccess).toEqual({
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
				acceptsPeerFileTransfers: false,
				releasesTasksToPeerInstances: false,
				peerProtocolVersionCompatible: true,
				supportsTaskVisualizationRead: true,
				supportsTaskWorkspaceFiles: true,
				supportsTaskInterruptionDetails: true,
				supportsTaskEvidenceSearch: true,
				supportsTaskEvidenceFilter: true,
				supportsTaskSubtitle: true,
				supportsGitRepositoryInfo: true,
				supportsTaskDeployment: true,
				defaultAgentId: "claude",
				installedAgentIds: expect.arrayContaining(["claude"]),
			});
			const branches = await fetch(
				`http://127.0.0.1:${accessor.runtimePort}/api/trpc/workspace.getGitRepositoryInfo`,
				{
					headers: { "x-kanban-workspace-id": `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}` },
				},
			);
			expect(branches.status).toBe(200);
			expect(await branches.json()).toEqual({
				result: {
					data: {
						currentBranch: "main",
						defaultBranch: "main",
						branches: expect.arrayContaining([expect.objectContaining({ name: "main" })]),
					},
				},
			});
			const evidence = await accessor.cli("task", "search", "设备增量缓存方案", "--all-projects");
			expect(evidence.json).toMatchObject({
				ok: true,
				scope: "all_projects",
				includeToolOutput: false,
				hits: expect.arrayContaining([
					expect.objectContaining({
						taskId: owningTaskId,
						workspaceId: `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`,
						kind: "overview",
					}),
				]),
			});
			const filtered = await accessor.cli(
				"task",
				"search",
				"来访实例改的标题",
				"--all-projects",
				"--task-id",
				owningTaskId,
				"--summary",
			);
			expect(filtered.exitCode).toBe(0);
			expect(filtered.lineCount).toBe(1);
			expect(filtered.json).toMatchObject({
				ok: true,
				scope: "all_projects",
				taskFilter: { mode: "only", taskId: owningTaskId },
				hits: expect.arrayContaining([
					expect.objectContaining({ taskId: owningTaskId, excerpt: expect.stringContaining("来访实例改的标题") }),
				]),
			});
			const filteredHits = (filtered.json as { hits: Array<Record<string, unknown>> }).hits;
			expect(
				filteredHits.every((hit) => hit.taskId === owningTaskId && !("title" in hit) && !("score" in hit)),
			).toBe(true);
			const excluded = await accessor.cli(
				"task",
				"search",
				"来访实例改的标题",
				"--all-projects",
				"--exclude-task-id",
				owningTaskId,
			);
			expect(excluded.json).toMatchObject({ ok: true, taskFilter: { mode: "exclude", taskId: owningTaskId } });
			expect(
				(excluded.json as { hits: Array<{ taskId: string }> }).hits.some((hit) => hit.taskId === owningTaskId),
			).toBe(false);
			const conflict = await accessor.cli(
				"task",
				"search",
				"证据",
				"--task-id",
				"abc12",
				"--exclude-task-id",
				"bcd23",
				"--summary",
			);
			expect(conflict.exitCode).toBe(1);
			expect(conflict.lineCount).toBe(1);
			expect(conflict.json).toMatchObject({ ok: false, error: expect.stringContaining("互斥") });
			const createFromWebUi = async (idempotencyKey: string) =>
				(
					(await (
						await fetch(
							`http://127.0.0.1:${accessor.runtimePort}/api/trpc/workspace.createBacklogTaskCardForPeerInstance`,
							{
								method: "POST",
								headers: {
									"content-type": "application/json",
									"x-kanban-workspace-id": `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`,
									"x-kanban-web-ui-page-load-request-origin-nonce": await issueWebUiPageLoadNonce(
										accessor.runtimePort,
									),
								},
								body: JSON.stringify({
									idempotencyKey,
									requested: {
										title: "界面在所属实例建的卡",
										taskSubtitle: "在另一设备保存发现",
										prompt: "界面跨实例建卡回归",
										startInPlanMode: false,
									},
								}),
							},
						)
					).json()) as {
						result?: {
							data: { ok: boolean; taskId?: string; owningInstanceDoesNotAcceptNewTasks?: boolean };
						};
					}
				).result?.data;
			const firstWebCreate = await createFromWebUi("web-ui-integration-key-1");
			expect(firstWebCreate?.ok, JSON.stringify(firstWebCreate)).toBe(true);
			const retriedWebCreate = await createFromWebUi("web-ui-integration-key-1");
			expect(retriedWebCreate?.taskId).toBe(firstWebCreate?.taskId);
			const owningListAfterWebCreate = await owning.cli("task", "list", "--project-path", owning.repositoryPath);
			const webCreatedCards = (owningListAfterWebCreate.json as TaskListing).tasks.filter(
				(task) => task.title === "界面在所属实例建的卡",
			);
			expect(webCreatedCards).toHaveLength(1);
			expect(webCreatedCards[0]).toMatchObject({ taskSubtitle: "在另一设备保存发现" });
			const [webCreatedCard] = webCreatedCards;
			if (!webCreatedCard) throw new Error("Expected web-created peer task card.");
			// 跨实例单卡删除（operate 档）：缺代次被拒，带正确代次删除成功并在所属实例移除。
			const deleteWithoutIncarnation = await accessor.cli(
				"task",
				...remoteTarget,
				"delete",
				"--task-id",
				webCreatedCard.id,
			);
			expect(deleteWithoutIncarnation.exitCode).not.toBe(0);
			const deletedPeerCard = await accessor.cli(
				"task",
				...remoteTarget,
				"--expect-task-incarnation",
				String(webCreatedCard.createdAt),
				"delete",
				"--task-id",
				webCreatedCard.id,
			);
			expect(deletedPeerCard.exitCode, JSON.stringify(deletedPeerCard.json)).toBe(0);
			expect(deletedPeerCard.json).toMatchObject({ ok: true, count: 1 });
			const owningListAfterPeerDelete = await owning.cli("task", "list", "--project-path", owning.repositoryPath);
			expect(
				(owningListAfterPeerDelete.json as TaskListing).tasks.some((task) => task.id === webCreatedCard.id),
			).toBe(false);
			const switchedOffAcceptsNewTasks = await owning.cli("instance", "settings", "--accepts-new-tasks", "false");
			expect(switchedOffAcceptsNewTasks.exitCode, JSON.stringify(switchedOffAcceptsNewTasks.json)).toBe(0);
			const advertisedAfterSwitchOff = (await accessor.cli("instance", "projects"))
				.json as unknown as AdvertisedCatalog;
			expect(
				advertisedAfterSwitchOff.instances[0]?.owningInstanceAdvertisedAccess?.acceptsNewTasksFromPeerInstances,
			).toBe(false);
			const refusedWebCreate = await createFromWebUi("web-ui-integration-key-2");
			expect(refusedWebCreate).toMatchObject({ ok: false, owningInstanceDoesNotAcceptNewTasks: true });

			// ── 对端状态流 /api/peer-state/ws 端到端实时推送：直连对端入口验 hello/snapshot/delta + 撤权断流 ──
			const qualifiedWorkspaceId = `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`;
			const directPeerStreamFrames: Array<Record<string, unknown>> = [];
			let directPeerStreamClosed = false;
			const { accessToken: pairedAccessToken } = decodePeerKanbanInstancePairingCode(
				String(issued.json.pairingCode),
			);
			const directPeerStreamSocket = new WebSocket(
				`ws://127.0.0.1:${ingressPort}${PEER_KANBAN_INSTANCE_STATE_STREAM_PATH}`,
				{
					headers: {
						authorization: `Bearer ${pairedAccessToken}`,
						[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
							PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
						),
					},
				},
			);
			directPeerStreamSocket.on("error", () => undefined);
			directPeerStreamSocket.on("close", () => {
				directPeerStreamClosed = true;
			});
			streamClients.push(directPeerStreamSocket);
			directPeerStreamSocket.on("open", () => {
				directPeerStreamSocket.send(
					JSON.stringify({ type: "subscribe_workspaces", workspaceIds: [SHARED_PROJECT_DIRECTORY_NAME] }),
				);
			});
			directPeerStreamSocket.on("message", (raw) => {
				try {
					directPeerStreamFrames.push(JSON.parse(String(raw)) as Record<string, unknown>);
				} catch {
					// 忽略非 JSON 帧。
				}
			});
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "所属实例 /api/peer-state/ws 下发 hello、projects 与 workspace_snapshot",
					softDeadlineMsExpectedOnUncontendedHost: 5_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 20_000,
				},
				() =>
					directPeerStreamFrames.some((frame) => frame.type === "peer_stream_hello") &&
					directPeerStreamFrames.some((frame) => frame.type === "peer_projects_updated") &&
					directPeerStreamFrames.some((frame) => frame.type === "peer_workspace_snapshot"),
			);
			const directSnapshotFrame = directPeerStreamFrames.find(
				(frame) => frame.type === "peer_workspace_snapshot",
			) as { workspaceState: { sessions: Record<string, unknown> } };
			expect(Object.keys(directSnapshotFrame.workspaceState.sessions).some((id) => id.startsWith("__"))).toBe(false);

			const receivedStreamMessages: Array<Record<string, unknown>> = [];
			const accessorStreamSocket = new WebSocket(
				`ws://127.0.0.1:${accessor.runtimePort}/api/runtime/ws?stateProtocolVersion=2&workspaceId=${encodeURIComponent(qualifiedWorkspaceId)}`,
			);
			accessorStreamSocket.on("error", () => undefined);
			streamClients.push(accessorStreamSocket);
			accessorStreamSocket.on("message", (raw) => {
				try {
					receivedStreamMessages.push(JSON.parse(String(raw)) as Record<string, unknown>);
				} catch {
					// 忽略非 JSON 帧。
				}
			});
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "来访实例浏览器经 /api/peer-state/ws 收到远端项目首帧快照",
					softDeadlineMsExpectedOnUncontendedHost: 8_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
				},
				() =>
					receivedStreamMessages.some((message) => {
						const snapshotState =
							message.type === "snapshot"
								? (message.workspaceState as { board?: unknown } | null)
								: message.type === "state_snapshot_v2"
									? ((message.snapshot as { workspaceState?: { board?: unknown } | null } | undefined)
											?.workspaceState ?? null)
									: null;
						return snapshotState?.board != null;
					}),
			);

			// 在所属实例修改任务标题，验证所属侧 /api/peer-state/ws 发出真实 peer_workspace_delta，且来访浏览器实时收到。
			await owning.cli(
				"task",
				"update",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				owningTaskId,
				"--title",
				"状态流实时推送标题",
			);
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "所属实例 /api/peer-state/ws 发出 peer_workspace_delta 且来访浏览器收到新标题",
					softDeadlineMsExpectedOnUncontendedHost: 5_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 25_000,
				},
				() =>
					directPeerStreamFrames.some(
						(frame) =>
							frame.type === "peer_workspace_delta" && JSON.stringify(frame).includes("状态流实时推送标题"),
					) &&
					receivedStreamMessages.some(
						(message) =>
							(message.type === "workspace_state_updated" ||
								message.type === "state_delta_v2" ||
								message.type === "snapshot" ||
								message.type === "state_snapshot_v2") &&
							JSON.stringify(message).includes("状态流实时推送标题"),
					),
			);

			// 在所属实例通过 runtime.saveConfig 修改全局默认 Agent：必须立即失效通告缓存并经 /api/peer-state/ws
			// 推送新的 peer_projects_updated（defaultAgentId 更新为 codex），来访侧目录与状态流立即生效。
			const saveOwningConfigResponse = await fetch(
				`http://127.0.0.1:${owning.runtimePort}/api/trpc/runtime.saveConfig`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ selectedAgentId: "codex" }),
				},
			);
			expect(saveOwningConfigResponse.ok).toBe(true);
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "所属实例修改默认 Agent 后经 /api/peer-state/ws 推送 peer_projects_updated(codex)",
					softDeadlineMsExpectedOnUncontendedHost: 5_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 20_000,
				},
				() =>
					directPeerStreamFrames.some(
						(frame) =>
							frame.type === "peer_projects_updated" &&
							(frame.owningInstanceAdvertisedAccess as { defaultAgentId?: unknown } | undefined)
								?.defaultAgentId === "codex",
					),
			);
			const advertisedAfterDefaultAgentChange = (await accessor.cli("instance", "projects")).json as unknown as {
				instances: Array<{
					owningInstanceAdvertisedAccess: { defaultAgentId?: string | null } | null;
				}>;
			};
			expect(advertisedAfterDefaultAgentChange.instances[0]?.owningInstanceAdvertisedAccess?.defaultAgentId).toBe(
				"codex",
			);
			accessorStreamSocket.close();

			// ── 目录、撤权、离线 ─────────────────────────────────────────────────────────
			type Catalog = {
				instances: Array<{
					reachability: { status: string };
					projectsAreFromLastSuccessfulRead: boolean;
					projects: unknown[];
				}>;
			};
			const catalogWhileReachable = (await accessor.cli("instance", "projects")).json as unknown as Catalog;
			expect(catalogWhileReachable.instances[0]?.reachability.status).toBe("reachable");
			expect(catalogWhileReachable.instances[0]?.projects).toHaveLength(1);

			const revokedGrant = await owning.cli("instance", "grant", "revoke", "--grant-id", grantId);
			expect(revokedGrant.exitCode, JSON.stringify(revokedGrant.json)).toBe(0);
			// 撤权后活跃的 /api/peer-state/ws 连接必须被所属实例主动断开。
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "撤权后所属实例主动断开 /api/peer-state/ws",
					softDeadlineMsExpectedOnUncontendedHost: 4_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 15_000,
				},
				() => directPeerStreamClosed,
			);
			// 撤权之后本机第一次碰到所属实例走的是目录读取（不经 tRPC 转发）：同样要删掉看板缓存。
			const catalogAfterRevoke = (await accessor.cli("instance", "projects")).json as unknown as Catalog;
			expect(catalogAfterRevoke.instances[0]?.reachability.status).toBe("access_denied");
			// 读不到时仍给出上次成功读取的项目，并标明它们是旧数据。
			expect(catalogAfterRevoke.instances[0]?.projectsAreFromLastSuccessfulRead).toBe(true);
			expect(catalogAfterRevoke.instances[0]?.projects).toHaveLength(1);

			await sigkillChildProcessAndWaitForExit(owning.runtime);
			const catalogWhileOffline = (await accessor.cli("instance", "projects")).json as unknown as Catalog;
			expect(catalogWhileOffline.instances[0]?.reachability.status).toBe("unreachable");
			expect(catalogWhileOffline.instances[0]?.projectsAreFromLastSuccessfulRead).toBe(true);
			// 撤权时本机已删掉它的看板缓存：离线后 CLI 也回落不到旧数据。
			const remoteListAfterRevokeWhileOffline = await accessor.cli("task", "list", ...remoteTarget);
			expect(remoteListAfterRevokeWhileOffline.json.ok).toBe(false);
			expect(JSON.stringify(remoteListAfterRevokeWhileOffline.json)).toContain("本机没有这个项目的看板缓存");
			const localListWhileOwnerOffline = await accessor.cli(
				"task",
				"list",
				"--project-path",
				accessor.repositoryPath,
			);
			expect((localListWhileOwnerOffline.json as TaskListing).tasks.map((task) => task.id)).toEqual([
				accessorTaskId,
			]);
		});

		it("同号任务不串线；回执丢失后的建卡与消息重试各只生效一次；离线时打开的远端项目恢复后拿到看板；撤销一个方向不影响另一个方向", async (testContext) => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			const createLocalTaskWithFakeAgent = async (instance: IsolatedInstance, title: string) => {
				const created = await instance.cli(
					"task",
					"create",
					"--project-path",
					instance.repositoryPath,
					"--title",
					title,
					"--prompt",
					`${title} 的正文`,
					"--start-in-plan-mode",
					"false",
					"--agent-id",
					"claude",
				);
				expect(created.json.ok, JSON.stringify(created.json)).toBe(true);
				return (created.json.task as { id: string }).id;
			};
			const readLocalTask = async (instance: IsolatedInstance, taskId: string) =>
				(await instance.cli("task", "get", "--project-path", instance.repositoryPath, "--task-id", taskId)).json
					.task as { id: string; title: string; createdAt: number; session?: { state?: string } | null };

			const owningTaskId = await createLocalTaskWithFakeAgent(owning, "所属实例上的任务");
			const accessorOwnTaskId = await createLocalTaskWithFakeAgent(accessor, "来访实例自己的任务");
			await seedLocalBacklogCardWithChosenTaskId(accessor, owningTaskId, "来访实例本机的同号任务");
			expect((await readLocalTask(accessor, owningTaskId)).title).toBe("来访实例本机的同号任务");

			// ── 所属实例开入口；来访实例经「会丢回执的代理」配对，operate 档 ──────────────────────
			const {
				owningInstanceId,
				grantId: forwardGrantId,
				proxy,
			} = await pairForScenario(owning, accessor, {
				accessorDisplayName: "来访实例",
				permissionLevel: "operate",
				acceptsNewTasks: true,
				dropReceipts: true,
			});
			assert(proxy);
			const remoteTarget = ["--instance", owningInstanceId, "--project", SHARED_PROJECT_DIRECTORY_NAME];

			// ── 同号：两张卡各在各的实例上，读写互不串线 ──────────────────────────────────────
			const owningTaskCreatedAt = (await readLocalTask(owning, owningTaskId)).createdAt;
			const remoteGet = await accessor.cli("task", "get", ...remoteTarget, "--task-id", owningTaskId);
			expect((remoteGet.json.task as { title: string }).title).toBe("所属实例上的任务");
			const wrongIncarnation = await accessor.cli(
				"task",
				"--expect-task-incarnation",
				String(owningTaskCreatedAt + 1),
				"update",
				...remoteTarget,
				"--task-id",
				owningTaskId,
				"--title",
				"代次不对，不该成功",
			);
			expect(wrongIncarnation.json.ok).toBe(false);
			const remoteUpdate = await accessor.cli(
				"task",
				"--expect-task-incarnation",
				String(owningTaskCreatedAt),
				"update",
				...remoteTarget,
				"--task-id",
				owningTaskId,
				"--title",
				"来访实例改的所属实例任务",
			);
			expect(remoteUpdate.json.ok, JSON.stringify(remoteUpdate.json)).toBe(true);
			expect((await readLocalTask(owning, owningTaskId)).title).toBe("来访实例改的所属实例任务");
			expect((await readLocalTask(accessor, owningTaskId)).title).toBe("来访实例本机的同号任务");

			// ── 回执丢失：建卡 ──────────────────────────────────────────────────────────────
			proxy.dropNextResponseOf("workspace.createBacklogTaskCardForPeerInstance");
			const createdDespiteLostReceipt = await accessor.cli(
				"task",
				"create",
				...remoteTarget,
				"--idempotency-key",
				"lost-receipt-create-key",
				"--title",
				"回执丢失时建的卡",
				"--prompt",
				"回执丢失回归",
				"--start-in-plan-mode",
				"true",
			);
			expect(proxy.droppedResponses).toEqual(["workspace.createBacklogTaskCardForPeerInstance"]);
			expect(createdDespiteLostReceipt.json.ok, JSON.stringify(createdDespiteLostReceipt.json)).toBe(true);
			// 所属实例确实建了；CLI 按原键查到的就是那一张，没有再建。
			expect(createdDespiteLostReceipt.json.createdByEarlierRequestWithSameIdempotencyKey).toBe(true);
			const owningTitlesAfterCreate = (
				(await owning.cli("task", "list", "--project-path", owning.repositoryPath)).json as TaskListing
			).tasks.map((task) => task.title);
			expect(owningTitlesAfterCreate.filter((title) => title === "回执丢失时建的卡")).toHaveLength(1);

			// ── 回执丢失：消息 ──────────────────────────────────────────────────────────────
			const started = await owning.cli(
				"task",
				"start",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				owningTaskId,
			);
			expect(started.json.ok, JSON.stringify(started.json)).toBe(true);
			const marker = `跨实例回执丢失回归-${randomUUID()}`;
			const sendRemoteMessage = (key = "lost-receipt-message-key", text = marker, target = remoteTarget) =>
				accessor.cli(
					"task",
					"message",
					...target,
					"--task-id",
					owningTaskId,
					"--source",
					"peer-integration-test",
					"--idempotency-key",
					key,
					"--prompt",
					text,
				);
			proxy.dropNextResponseOf("runtime.deliverPeerInstanceOriginatedTaskMessage");
			const deliveredDespiteLostReceipt = await sendRemoteMessage();
			expect(proxy.droppedResponses).toContain("runtime.deliverPeerInstanceOriginatedTaskMessage");
			expect(deliveredDespiteLostReceipt.json.ok, JSON.stringify(deliveredDespiteLostReceipt.json)).toBe(true);
			expect(deliveredDespiteLostReceipt.json.reconciledByOriginalRequestIdentityAfterTransportFailure).toBe(true);
			// 再用同一个键显式重发一次：拿到的是同一条记录。
			const resent = await sendRemoteMessage();
			expect(resent.json.ok, JSON.stringify(resent.json)).toBe(true);
			expect(resent.json.owningInstanceLedgerIdempotencyKey).toBe(`peer:${forwardGrantId}:lost-receipt-message-key`);
			const outbox = async (...args: string[]) => (await accessor.cli("task", "message-outbox", ...args)).json;
			const sendProcedure = "runtime.deliverPeerInstanceOriginatedTaskMessage";
			const rows = await outbox();
			expect(rows).toMatchObject({
				ok: true,
				coverage: "ok",
				total: 2,
				items: [
					{ instanceId: owningInstanceId, grantId: forwardGrantId, requests: 1 },
					{ instanceId: owningInstanceId, grantId: forwardGrantId, requests: 1 },
				],
			});
			expect(JSON.stringify(rows)).not.toContain(marker);
			proxy.dropNextResponseOf(sendProcedure);
			await sendRemoteMessage("lost-receipt-message-key", "other-body");
			expect(await outbox("--unresolved", "--limit", "1")).toMatchObject({
				items: [{ status: "unknown", reason: "ambiguous" }],
			});
			const before = proxy.calls.filter((path) => path === sendProcedure).length;
			proxy.interrupt.add(sendProcedure);
			const retried = await sendRemoteMessage("lost-before-send");
			expect(retried.json.ok, JSON.stringify(retried.json)).toBe(true);
			expect(proxy.calls.filter((path) => path === sendProcedure)).toHaveLength(before + 2);
			expect(await outbox("--limit", "1")).toMatchObject({ total: 4, items: [{ requests: 2 }] });
			await sendRemoteMessage("unpaired", marker, [
				"--instance",
				"fixture-missing",
				"--project",
				SHARED_PROJECT_DIRECTORY_NAME,
			]);
			expect(await outbox("--limit", "1")).toMatchObject({
				total: 5,
				items: [{ status: "unknown", reason: "unpaired", requests: 0 }],
			});
			const file = join(
				accessor.isolatedHomeDirectoryPath,
				".cline",
				"kanban",
				"peer-kanban-instance-access",
				"outbound-task-messages.json",
			);
			expect(await readFile(file, "utf8")).not.toContain(marker);
			await writeFile(file, "{");
			expect(await outbox()).toMatchObject({ coverage: "unavailable" });
			expect(await readFile(file, "utf8")).toBe("{");
			expect((await sendRemoteMessage("after-corrupt")).json).toMatchObject({
				ok: true,
				outboxWarning: expect.any(String),
			});
			expect(await outbox()).toMatchObject({ coverage: "gap", recoveredAt: expect.any(Number), total: 1 });
			// 用目录占住文件路径，即使用高权限运行也无法写入。原有的同键重试不能由观察文件决定。
			const backup = `${file}.backup`;
			await rename(file, backup);
			await mkdir(file);
			try {
				const sent = proxy.calls.filter((name) => name === sendProcedure).length;
				proxy.interrupt.add(sendProcedure);
				const retry = await sendRemoteMessage("unwritable #=key");
				expect(retry.json).toMatchObject({ ok: true, outboxWarning: expect.any(String) });
				expect(proxy.calls.filter((name) => name === sendProcedure)).toHaveLength(sent + 2);
			} finally {
				await rmdir(file);
				await rename(backup, file);
			}
			// 记录在所属实例的账本里，不在来访实例本机那张同号卡的账本里。
			const owningLedgerRecord = await owning.cli(
				"task",
				"message-status",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				owningTaskId,
				"--idempotency-key",
				`peer:${forwardGrantId}:lost-receipt-message-key`,
			);
			expect(owningLedgerRecord.json.ok, JSON.stringify(owningLedgerRecord.json)).toBe(true);
			const accessorLedgerRecord = await accessor.cli(
				"task",
				"message-status",
				"--project-path",
				accessor.repositoryPath,
				"--task-id",
				owningTaskId,
				"--idempotency-key",
				"lost-receipt-message-key",
			);
			expect(accessorLedgerRecord.json.ok).toBe(false);
			// 来源行由所属实例加上，原样回报给调用方。agent 实际收到几次在这里证明不了：Kanban 要等到识别出
			// 真实 agent 的输入框才写入 PTY，假 agent 没有那个界面。「重试不会再投一次」由所属实例侧的单测覆盖
			//（peer-kanban-instance-originated-task-message-delivery.test.ts）。
			expect(resent.json.deliveredMessageOriginLine).toBe("【跨实例消息｜来自 来访实例】");

			// ── 所属实例离线时打开它的项目；恢复后浏览器连接拿到带看板的完整快照 ───────────────────
			await owning.stopRuntimeTerminatingHostedSessions();
			// CLI 的只读命令回落到本机上次读到的看板，并标明是旧数据；写命令照常失败。
			const remoteListWhileOffline = await accessor.cli("task", "list", ...remoteTarget);
			expect(remoteListWhileOffline.json.ok).toBe(true);
			expect(remoteListWhileOffline.json.lastReadBoardFallback).toMatchObject({
				capturedAtEpochMs: expect.any(Number),
				notice: expect.stringContaining("只读旧数据"),
			});
			expect((remoteListWhileOffline.json as TaskListing).tasks.map((task) => task.id)).toContain(owningTaskId);
			const remoteGetWhileOffline = await accessor.cli("task", "get", ...remoteTarget, "--task-id", owningTaskId);
			expect(remoteGetWhileOffline.json.ok).toBe(true);
			expect(remoteGetWhileOffline.json.lastReadBoardFallback).toBeTruthy();
			expect(remoteGetWhileOffline.json.taskWorkspace).toBeNull();
			// 旧看板里没有的卡：不能说成「不存在」，只能说无法确认。
			const remoteGetOfCardMissingFromLastReadBoard = await accessor.cli(
				"task",
				"get",
				...remoteTarget,
				"--task-id",
				"fffff",
			);
			expect(remoteGetOfCardMissingFromLastReadBoard.json.ok).toBe(false);
			expect(JSON.stringify(remoteGetOfCardMissingFromLastReadBoard.json)).toContain("无法确认这张卡是否存在");
			const remoteUpdateWhileOffline = await accessor.cli(
				"task",
				"update",
				...remoteTarget,
				"--task-id",
				owningTaskId,
				"--title",
				"离线时不该写进去",
			);
			expect(remoteUpdateWhileOffline.json.ok).toBe(false);
			const streamFrames: Array<{ type?: string; snapshot?: { workspaceState?: unknown } }> = [];
			const stream = new WebSocket(
				`ws://127.0.0.1:${accessor.runtimePort}/api/runtime/ws?stateProtocolVersion=2&workspaceId=${encodeURIComponent(
					`${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`,
				)}`,
			);
			streamClients.push(stream);
			stream.on("message", (data) => {
				try {
					streamFrames.push(JSON.parse(String(data)) as (typeof streamFrames)[number]);
				} catch {
					// 不是 JSON 的帧与本用例无关。
				}
			});
			const snapshotsWithBoard = () =>
				streamFrames.filter((frame) => frame.type === "state_snapshot_v2" && frame.snapshot?.workspaceState);
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "离线时打开远端项目的首帧",
					softDeadlineMsExpectedOnUncontendedHost: 5_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
				},
				() => streamFrames.some((frame) => frame.type === "state_snapshot_v2"),
			);
			expect(snapshotsWithBoard()).toHaveLength(0);
			expect(streamFrames.filter((frame) => frame.type === "error")).toHaveLength(0);
			await owning.restartRuntime();
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "所属实例恢复后收到带看板的完整快照",
					softDeadlineMsExpectedOnUncontendedHost: 30_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 90_000,
				},
				() => snapshotsWithBoard().length > 0,
			);
			expect(JSON.stringify(snapshotsWithBoard()[0]?.snapshot?.workspaceState)).toContain(owningTaskId);
			stream.terminate();

			// ── 单向撤权：撤掉所属实例给来访实例的 grant，反方向不受影响 ──────────────────────────
			const { owningInstanceId: accessorInstanceId } = await pairForScenario(accessor, owning, {
				accessorDisplayName: "所属实例",
				permissionLevel: "read",
			});
			const reverseTarget = ["--instance", accessorInstanceId, "--project", SHARED_PROJECT_DIRECTORY_NAME];
			const reverseListBefore = await owning.cli("task", "list", ...reverseTarget);
			expect(
				(reverseListBefore.json as TaskListing).tasks.map((task) => task.id).sort(),
				JSON.stringify(reverseListBefore.json),
			).toEqual([accessorOwnTaskId, owningTaskId].sort());

			const revokedForward = await owning.cli("instance", "grant", "revoke", "--grant-id", forwardGrantId);
			expect(revokedForward.exitCode, JSON.stringify(revokedForward.json)).toBe(0);
			expect((await accessor.cli("task", "list", ...remoteTarget)).json.ok).toBe(false);
			expect((await sendRemoteMessage("after-revoke")).json.ok).toBe(false);
			expect(await outbox("--limit", "1")).toMatchObject({ items: [{ status: "unknown", reason: "revoked" }] });
			const reverseListAfter = await owning.cli("task", "list", ...reverseTarget);
			expect((reverseListAfter.json as TaskListing).tasks.map((task) => task.id).sort()).toEqual(
				[accessorOwnTaskId, owningTaskId].sort(),
			);

			await Promise.all([
				owning.stopRuntimeTerminatingHostedSessions(),
				accessor.stopRuntimeTerminatingHostedSessions(),
			]);
		});

		// 10d58：跨设备建卡的创始来源。来访实例上一张卡的 agent（任务环境里的 CLI）在所属实例建卡：
		// 所属实例记下「来自哪台设备（grant 核实）、那台设备上的哪张卡与会话（对方自述、未核实）」；
		// 来访实例在本机补记反向事件，来源卡的关系邻域里看得到它在另一实例上建的卡，重复同一条命令只有一条。
		it("跨实例建卡的创始来源：所属实例记来访实例自述的来源卡与会话，来访实例的来源卡反向可见", async (testContext) => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			const createdSource = await accessor.cli(
				"task",
				"create",
				"--project-path",
				accessor.repositoryPath,
				"--title",
				"来访实例上的来源卡",
				"--prompt",
				"来源卡正文",
				"--start-in-plan-mode",
				"true",
			);
			expect(createdSource.json.ok, JSON.stringify(createdSource.json)).toBe(true);
			const sourceTaskId = (createdSource.json.task as { id: string }).id;
			const sourceTaskCreatedAt = (
				(await accessor.cli("task", "get", "--project-path", accessor.repositoryPath, "--task-id", sourceTaskId))
					.json.task as { createdAt: number }
			).createdAt;

			const { owningInstanceId } = await pairForScenario(owning, accessor, {
				accessorDisplayName: "来访实例",
				permissionLevel: "operate",
				acceptsNewTasks: true,
			});
			const accessorInstanceId = (
				(await accessor.cli("instance", "show")).json.identity as { persistentKanbanInstanceId: string }
			).persistentKanbanInstanceId;
			const remoteTarget = ["--instance", owningInstanceId, "--project", SHARED_PROJECT_DIRECTORY_NAME];

			// 来源卡的 agent 在自己的任务终端里调用 CLI：主会话的 kanban 会话 id 就是卡 id。
			const sourceCardAgentEnvironment = {
				KANBAN_TASK_ID: sourceTaskId,
				KANBAN_PROJECT_PATH: accessor.repositoryPath,
				KANBAN_TASK_CONVERSATION_SESSION_ID: sourceTaskId,
			};
			const createRemote = () =>
				accessor.cliWithEnvironment(
					sourceCardAgentEnvironment,
					"task",
					"create",
					...remoteTarget,
					"--title",
					"跨实例派生出的卡",
					"--prompt",
					"跨实例创始来源回归",
					"--start-in-plan-mode",
					"true",
				);
			const createdRemote = await createRemote();
			expect(createdRemote.json.ok, JSON.stringify(createdRemote.json)).toBe(true);
			const remoteTaskId = String(createdRemote.json.taskId ?? (createdRemote.json.task as { id?: string })?.id);
			// 同一条命令再跑一次：CLI 自动生成的幂等键相同，所属实例返回同一张卡。
			const createdAgain = await createRemote();
			expect(createdAgain.json.ok, JSON.stringify(createdAgain.json)).toBe(true);
			expect(createdAgain.json.createdByEarlierRequestWithSameIdempotencyKey).toBe(true);

			// ── 所属实例：创始来源 ──────────────────────────────────────────────────────────
			const owningView = await owning.cli(
				"task",
				"get",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				remoteTaskId,
			);
			expect(owningView.json.taskCreationOrigin, JSON.stringify(owningView.json.taskCreationOrigin)).toMatchObject({
				recordState: "recorded",
				creator: { creatorCategory: "agent", declaredByOtherKanbanInstanceUnverified: true },
				creationKanbanInstance: {
					persistentKanbanInstanceId: accessorInstanceId,
					isOwningKanbanInstanceOfThisRecord: false,
					verification: "verified_by_peer_kanban_instance_access_grant_binding",
				},
				derivationSource: {
					derivedFromWorkUnit: {
						workUnitType: "kanban_work_unit_on_other_kanban_instance",
						owningPersistentKanbanInstanceId: accessorInstanceId,
						workUnitInOwningKanbanInstanceNamespace: {
							workUnitType: "kanban_board_card",
							workspaceId: SHARED_PROJECT_DIRECTORY_NAME,
							taskId: sourceTaskId,
							taskIncarnationCreatedAtEpochMs: sourceTaskCreatedAt,
						},
					},
					derivationKind: "created_by_acting_work_unit",
					declaredByOtherKanbanInstanceUnverified: true,
				},
				derivationSourceConversationSession: {
					kanbanTaskConversationSessionId: sourceTaskId,
					conversationSessionRole: "main",
					verification: "declared_by_other_kanban_instance_unverified",
				},
				readerPersistentKanbanInstanceId: owningInstanceId,
			});
			// 所属实例的关系邻域里同样有这条来源，标注为对方自述。
			expect(
				(owningView.json.workUnitRelationNeighborhood as { renderedNeighborhoodSummaryText: string })
					.renderedNeighborhoodSummaryText,
			).toContain(`was created by task ${sourceTaskId} [${SHARED_PROJECT_DIRECTORY_NAME}] on Kanban instance`);
			// 来访记录指认得出建出的那张卡。
			const owningAccessLog = (await owning.cli("instance", "access-log", "--limit", "50")).json as unknown as {
				entries: Array<{ procedurePath: string | null; taskId: string | null; outcome: string | null }>;
			};
			expect(owningAccessLog.entries).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						procedurePath: "workspace.createBacklogTaskCardForPeerInstance",
						taskId: remoteTaskId,
						outcome: "succeeded",
					}),
				]),
			);

			// ── 来访实例：经转发读所属实例上的那张卡，指向本机的来源还原成本机引用 ───────────────
			const accessorRemoteView = await accessor.cli("task", "get", ...remoteTarget, "--task-id", remoteTaskId);
			expect(accessorRemoteView.json.taskCreationOrigin).toMatchObject({
				readerPersistentKanbanInstanceId: accessorInstanceId,
				creationKanbanInstance: { persistentKanbanInstanceId: accessorInstanceId },
				derivationSource: {
					derivedFromWorkUnit: {
						workUnitType: "kanban_board_card",
						workspaceId: SHARED_PROJECT_DIRECTORY_NAME,
						taskId: sourceTaskId,
					},
				},
			});

			// ── 来访实例：来源卡的关系邻域反向可见，且只有一条（反向事件在后台记，轮询等它落账）──────
			const readSourceNeighborhoodText = async () =>
				(
					(await accessor.cli("task", "get", "--project-path", accessor.repositoryPath, "--task-id", sourceTaskId))
						.json.workUnitRelationNeighborhood as { renderedNeighborhoodSummaryText?: string }
				).renderedNeighborhoodSummaryText ?? "";
			let lastSourceNeighborhoodText = "";
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "来访实例的来源卡看到它在另一实例上建的卡",
					softDeadlineMsExpectedOnUncontendedHost: 10_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 60_000,
				},
				async () => {
					lastSourceNeighborhoodText = await readSourceNeighborhoodText();
					return lastSourceNeighborhoodText.includes(`created task ${remoteTaskId}`);
				},
				{ pollIntervalMs: 500, describeLastObservedStateForFailureMessage: () => lastSourceNeighborhoodText },
			);
			expect(lastSourceNeighborhoodText).toContain(
				`This task created task ${remoteTaskId} [${SHARED_PROJECT_DIRECTORY_NAME}] on Kanban instance`,
			);
			expect(lastSourceNeighborhoodText.split(`created task ${remoteTaskId}`)).toHaveLength(2);

			await Promise.all([
				owning.stopRuntimeTerminatingHostedSessions(),
				accessor.stopRuntimeTerminatingHostedSessions(),
			]);
		});

		it("跨实例会话文档阅读：骨架分页 → O(1) 按需取正文 → 增量推进 → 断点补齐 → 对端离线可读 → 撤权清空缓存", async () => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);

			// 在所属实例建卡并绑定一份真实 Claude 原生转录（含两条 >256B 的大工具输出）
			const created = await owning.cli(
				"task",
				"create",
				"--project-path",
				owning.repositoryPath,
				"--prompt",
				"跨实例离线文档阅读测试任务",
				"--start-in-plan-mode",
				"false",
			);
			const taskId = String((created.json.task as { id: string }).id);
			const nativeSessionId = `claude-peer-doc-${randomUUID()}`;
			const transcriptDir = join(owning.isolatedHomeDirectoryPath, "isolated-claude-home", "projects", "test-proj");
			await mkdir(transcriptDir, { recursive: true });
			const transcriptPath = join(transcriptDir, `${nativeSessionId}.jsonl`);
			const largeOutput1 = `${"第一段工具大输出\n".repeat(30)}SENTINEL_ONE`;
			const largeOutput2 = `${"第二段工具大输出\n".repeat(30)}SENTINEL_TWO`;
			const claudeRecord = (
				uuid: string,
				parentUuid: string | null,
				role: "user" | "assistant",
				content: unknown,
			) => ({
				type: role,
				promptSource: role === "user" ? "typed" : undefined,
				sessionId: nativeSessionId,
				uuid,
				parentUuid,
				timestamp: "2026-10-23T10:00:00Z",
				message: { role, content },
			});
			await writeFile(
				transcriptPath,
				`${[
					claudeRecord("u1", null, "user", "请帮我检查构建状态"),
					claudeRecord("a1", "u1", "assistant", [
						{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm run check" } },
					]),
					claudeRecord("r1", "a1", "user", [
						{ type: "tool_result", tool_use_id: "tool-1", content: largeOutput1 },
					]),
					claudeRecord("a2", "r1", "assistant", [{ type: "text", text: "第一轮检查已完成" }]),
				]
					.map((r) => JSON.stringify(r))
					.join("\n")}\n`,
			);

			// 通过界面整板保存接口绑定会话摘要与原生转录路径
			const owningBase = `http://127.0.0.1:${owning.runtimePort}/api/trpc`;
			const owningScope = { "x-kanban-workspace-id": SHARED_PROJECT_DIRECTORY_NAME };
			const owningState = (
				(await (await fetch(`${owningBase}/workspace.getState`, { headers: owningScope })).json()) as {
					result: { data: { revision: number; board: unknown; sessions: Record<string, unknown> } };
				}
			).result.data;
			const now = Date.now();
			owningState.sessions[taskId] = {
				taskId,
				agentId: "claude",
				state: "awaiting_review",
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				workspacePath: owning.repositoryPath,
				pid: null,
				startedAt: now,
				updatedAt: now,
				lastOutputAt: now,
				reviewReason: null,
				exitCode: 0,
				lastHookAt: null,
				latestHookActivity: null,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId,
					transcriptPath,
					observedAt: now,
				},
			};
			const savedState = await fetch(`${owningBase}/workspace.saveState`, {
				method: "POST",
				headers: {
					...owningScope,
					"content-type": "application/json",
					"x-kanban-web-ui-page-load-request-origin-nonce": await issueWebUiPageLoadNonce(owning.runtimePort),
				},
				body: JSON.stringify({
					board: owningState.board,
					sessions: owningState.sessions,
					expectedRevision: owningState.revision,
				}),
			});
			expect(savedState.status, await savedState.clone().text()).toBe(200);

			// 配对 accessor -> owning（只读 read 档即可完成全部会话文档阅读与 O(1) 正文读取）
			const { owningInstanceId, grantId } = await pairForScenario(owning, accessor, {
				accessorDisplayName: "访问方",
				permissionLevel: "read",
			});

			const qualifiedWorkspaceId = `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`;
			const accessorBase = `http://127.0.0.1:${accessor.runtimePort}/api/trpc`;
			const accessorScope = { "x-kanban-workspace-id": qualifiedWorkspaceId };

			// 1. 经转发读取骨架页
			const pageInput1 = encodeURIComponent(
				JSON.stringify({
					workspaceTaskId: taskId,
					taskConversationSessionId: taskId,
					transcriptReadConsistency: "stable_snapshot",
					detailLevel: "skeleton",
					primaryMessageLimit: 20,
				}),
			);
			const page1Json = (await (
				await fetch(`${accessorBase}/runtime.getTaskConversationHistoryPage?input=${pageInput1}`, {
					headers: accessorScope,
				})
			).json()) as {
				result: {
					data: {
						availability: string;
						deltaMode?: string;
						detailLevel?: string;
						snapshotHeadCursor?: string | null;
						messages: Array<{
							id: string;
							role: string;
							content: string;
							meta?: {
								deferredBody?: {
									byteLength: number;
									locator: {
										messageId: string;
										segmentThreadId: string | null;
										byteOffset: number;
										subIndex: number;
									};
								};
							};
						}>;
					};
				};
			};
			const page1 = page1Json.result.data;
			expect(page1.availability).toBe("available");
			expect(page1.detailLevel).toBe("skeleton");
			expect(page1.snapshotHeadCursor).toBeTruthy();
			const deferred1 = page1.messages.find((m) => m.meta?.deferredBody);
			const locator1 = deferred1?.meta?.deferredBody?.locator;
			expect(deferred1).toBeDefined();
			expect(locator1).toBeDefined();
			expect(deferred1?.content).toBe("");
			if (!locator1) throw new Error("缺少第一条延迟正文定位器");

			// 2. O(1) 按需读取单条正文（POST），验证返回完整内容
			const bodies1Res = await fetch(`${accessorBase}/runtime.getTaskConversationHistoryMessageBodies`, {
				method: "POST",
				headers: { ...accessorScope, "content-type": "application/json" },
				body: JSON.stringify({
					workspaceTaskId: taskId,
					taskConversationSessionId: taskId,
					snapshotHeadCursor: page1.snapshotHeadCursor,
					locators: [locator1],
				}),
			});
			expect(bodies1Res.status).toBe(200);
			const bodies1 = (
				(await bodies1Res.json()) as {
					result: { data: { availability: string; bodies: Array<{ messageId: string; content: string }> } };
				}
			).result.data;
			expect(bodies1.availability).toBe("available");
			expect(bodies1.bodies[0]?.content).toBe(largeOutput1);

			// 3. 所属实例追加新回合 -> 访问方凭 afterSnapshotCursor 增量推进，只传新回合
			await appendFile(
				transcriptPath,
				`${[
					claudeRecord("u2", "a2", "user", "再跑一次测试"),
					claudeRecord("a3", "u2", "assistant", [
						{ type: "tool_use", id: "tool-2", name: "Bash", input: { command: "npm test" } },
					]),
					claudeRecord("r2", "a3", "user", [
						{ type: "tool_result", tool_use_id: "tool-2", content: largeOutput2 },
					]),
					claudeRecord("a4", "r2", "assistant", [{ type: "text", text: "第二轮测试通过" }]),
				]
					.map((r) => JSON.stringify(r))
					.join("\n")}\n`,
			);
			const pageInput2 = encodeURIComponent(
				JSON.stringify({
					workspaceTaskId: taskId,
					taskConversationSessionId: taskId,
					transcriptReadConsistency: "stable_snapshot",
					detailLevel: "skeleton",
					afterSnapshotCursor: page1.snapshotHeadCursor,
				}),
			);
			const page2 = (
				(await (
					await fetch(`${accessorBase}/runtime.getTaskConversationHistoryPage?input=${pageInput2}`, {
						headers: accessorScope,
					})
				).json()) as typeof page1Json
			).result.data;
			expect(page2.deltaMode).toBe("incremental_append");
			expect(page2.messages.some((m) => m.content === "第二轮测试通过")).toBe(true);
			expect(page2.messages.some((m) => m.content === "第一轮检查已完成")).toBe(false);
			const deferred2 = page2.messages.find((m) => m.meta?.deferredBody);
			const locator2 = deferred2?.meta?.deferredBody?.locator;
			expect(deferred2).toBeDefined();
			expect(locator2).toBeDefined();
			if (!locator2) throw new Error("缺少第二条延迟正文定位器");

			// 4. 仅补齐新增回合未缓存的正文（增量完整下载）
			const bodies2Res = await fetch(`${accessorBase}/runtime.getTaskConversationHistoryMessageBodies`, {
				method: "POST",
				headers: { ...accessorScope, "content-type": "application/json" },
				body: JSON.stringify({
					workspaceTaskId: taskId,
					taskConversationSessionId: taskId,
					snapshotHeadCursor: page2.snapshotHeadCursor,
					locators: [locator2],
				}),
			});
			expect(bodies2Res.status).toBe(200);

			// 5. 先签发并验证一个真实页面加载 Nonce（把默认值 false 翻为 true 并回读确认生效），随后停掉所属实例 -> 访问方仍可离线完整读取 L2 缓存（含两段已补齐正文）
			const owningOriginBeforeRestart = `http://127.0.0.1:${owning.runtimePort}`;
			const nonceIssuedBeforeOwningRestart = await issueWebUiPageLoadNonce(owning.runtimePort);
			const validBeforeRestartRes = await fetch(
				`${owningOriginBeforeRestart}/api/trpc/peerInstanceAccess.updateLocalInstanceSettings`,
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: owningOriginBeforeRestart,
						"sec-fetch-site": "same-origin",
						"sec-fetch-dest": "empty",
						[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: nonceIssuedBeforeOwningRestart,
					},
					body: JSON.stringify({
						acceptsNewTasksFromPeerInstances: true,
						requireVerifiedWebUiPageLoadNonce: true,
					}),
				},
			);
			const validBeforeRestartText = await validBeforeRestartRes.text();
			expect(validBeforeRestartRes.status, validBeforeRestartText).toBe(200);
			const overviewBeforeRestart = (await owning.cli("instance", "show")).json as {
				settings: { acceptsNewTasksFromPeerInstances: boolean };
			};
			expect(overviewBeforeRestart.settings.acceptsNewTasksFromPeerInstances).toBe(true);

			await owning.stopRuntimeTerminatingHostedSessions();
			const listInput = encodeURIComponent(JSON.stringify({ workspaceId: qualifiedWorkspaceId }));
			const listedCache = (
				(await (
					await fetch(`${accessorBase}/taskConversationHistoryCache.listForWorkspace?input=${listInput}`)
				).json()) as {
					result: { data: { sessions: Array<{ workspaceTaskId: string; completeness: string }> } };
				}
			).result.data;
			expect(listedCache.sessions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ workspaceTaskId: taskId, completeness: "full_downloaded" }),
				]),
			);
			const readCacheInput = encodeURIComponent(
				JSON.stringify({
					workspaceId: qualifiedWorkspaceId,
					workspaceTaskId: taskId,
					taskConversationSessionId: taskId,
				}),
			);
			const cachedOffline = (
				(await (
					await fetch(`${accessorBase}/taskConversationHistoryCache.read?input=${readCacheInput}`)
				).json()) as {
					result: {
						data: {
							cached: {
								completeness: string;
								messages: Array<{ content: string }>;
							} | null;
						};
					};
				}
			).result.data.cached;
			expect(cachedOffline?.completeness).toBe("full_downloaded");
			expect(cachedOffline?.messages.some((m) => m.content.includes("SENTINEL_ONE"))).toBe(true);
			expect(cachedOffline?.messages.some((m) => m.content.includes("SENTINEL_TWO"))).toBe(true);

			// 6. 重启所属实例：上一代签发过的真实页面加载 Nonce 必须立即失效（412 PRECONDITION_FAILED 且不改写设置），随后撤销 grant 清空缓存
			await owning.restartRuntime();
			const expiredAfterRestartRes = await fetch(
				`${owningOriginBeforeRestart}/api/trpc/peerInstanceAccess.updateLocalInstanceSettings`,
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: owningOriginBeforeRestart,
						"sec-fetch-site": "same-origin",
						"sec-fetch-dest": "empty",
						[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: nonceIssuedBeforeOwningRestart,
					},
					body: JSON.stringify({
						acceptsNewTasksFromPeerInstances: false,
						requireVerifiedWebUiPageLoadNonce: true,
					}),
				},
			);
			const expiredAfterRestartText = await expiredAfterRestartRes.text();
			expect(expiredAfterRestartRes.status, expiredAfterRestartText).toBe(412);
			expect(expiredAfterRestartText).toContain(
				KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
			);
			const overviewAfterExpiredNonce = (await owning.cli("instance", "show")).json as {
				settings: { acceptsNewTasksFromPeerInstances: boolean };
			};
			expect(overviewAfterExpiredNonce.settings.acceptsNewTasksFromPeerInstances).toBe(true);
			const revokedHistoryGrant = await owning.cli("instance", "grant", "revoke", "--grant-id", grantId);
			expect(revokedHistoryGrant.exitCode, JSON.stringify(revokedHistoryGrant.json)).toBe(0);
			const afterRevokeFetch = await fetch(
				`${accessorBase}/runtime.getTaskConversationHistoryPage?input=${pageInput1}`,
				{
					headers: accessorScope,
				},
			);
			expect(afterRevokeFetch.status).toBe(401);

			const cachedAfterRevoke = (
				(await (
					await fetch(`${accessorBase}/taskConversationHistoryCache.read?input=${readCacheInput}`)
				).json()) as {
					result: { data: { cached: unknown } };
				}
			).result.data.cached;
			expect(cachedAfterRevoke).toBeNull();

			await Promise.all([
				owning.stopRuntimeTerminatingHostedSessions(),
				accessor.stopRuntimeTerminatingHostedSessions(),
			]);
		});

		it("端到端自签 TLS（经中转零明文）、单对端多端点免重配对热切换、本机隧道未监听归因与证书轮换", async () => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			const owningIngressPort = await findFreeLoopbackPort();

			// 所属实例启用自签端到端 TLS 对端入口
			const setTls = await owning.cli(
				"instance",
				"settings",
				"--ingress-host",
				"127.0.0.1",
				"--ingress-port",
				String(owningIngressPort),
				"--ingress-tls",
				"self-signed",
			);
			expect(setTls.exitCode, JSON.stringify(setTls.json)).toBe(0);
			const owningOverview = (await owning.cli("instance", "show")).json as {
				activeIngressTlsCertificateSha256Fingerprint: string | null;
				warnings: string[];
			};
			expect(owningOverview.activeIngressTlsCertificateSha256Fingerprint).toMatch(/^[0-9a-f]{64}$/u);
			expect(owningOverview.warnings).toEqual([]);

			// F-03 回归：只改 --ingress-host / --ingress-port 而省略 --ingress-tls 时，必须保留既有自签 TLS 不得静默降级明文。
			const keepTlsOnPortUpdate = await owning.cli(
				"instance",
				"settings",
				"--ingress-host",
				"127.0.0.1",
				"--ingress-port",
				String(owningIngressPort),
			);
			expect(keepTlsOnPortUpdate.exitCode, JSON.stringify(keepTlsOnPortUpdate.json)).toBe(0);
			const owningOverviewAfterKeepTls = (await owning.cli("instance", "show")).json as {
				activeIngressTlsCertificateSha256Fingerprint: string | null;
			};
			expect(owningOverviewAfterKeepTls.activeIngressTlsCertificateSha256Fingerprint).toBe(
				owningOverview.activeIngressTlsCertificateSha256Fingerprint,
			);

			// 签发配对码，验证自动携带证书指纹
			const issued = await owning.cli(
				"instance",
				"grant",
				"issue",
				"--accessor-name",
				"M2-TLS",
				"--permission",
				"operate",
			);
			expect(issued.exitCode, JSON.stringify(issued.json)).toBe(0);
			const pairingCode = String(issued.json.pairingCode);
			const decodedPairing = decodePeerKanbanInstancePairingCode(pairingCode);
			expect(decodedPairing.tlsCertificateSha256Fingerprint).toBe(
				owningOverview.activeIngressTlsCertificateSha256Fingerprint,
			);

			// 搭建本地 TCP 转发器模拟中转隧道，并抓取经过中转的所有原始字节，验证零明文令牌/项目名泄露
			const capturedRelayBytes: Buffer[] = [];
			const tunnel = await startLoopbackTunnel({
				upstreamPort: owningIngressPort,
				onBytes: (chunk) => capturedRelayBytes.push(Buffer.from(chunk)),
			});
			const tunnelPort = tunnel.port;

			// 来访实例经模拟中转隧道完成 HTTPS Pinned TLS 配对
			const paired = await accessor.cli(
				"instance",
				"peer",
				"add",
				"--url",
				`https://127.0.0.1:${tunnelPort}`,
				"--pairing-code",
				pairingCode,
				"--endpoint-id",
				"zorocloud-tunnel",
				"--label",
				"ZoroCloud 隧道",
			);
			expect(paired.exitCode, JSON.stringify(paired.json)).toBe(0);
			const owningInstanceId = decodedPairing.owningPersistentKanbanInstanceId;

			// 经加密隧道访问远端项目，核验中转抓包完全不含明文令牌与项目目录名
			const projectsViaTunnel = await accessor.cli("instance", "projects", "--instance", owningInstanceId);
			expect(projectsViaTunnel.exitCode).toBe(0);
			const rawRelayText = Buffer.concat(capturedRelayBytes).toString("latin1");
			expect(rawRelayText.length).toBeGreaterThan(200);
			expect(rawRelayText).not.toContain(decodedPairing.accessToken);
			expect(rawRelayText).not.toContain(SHARED_PROJECT_DIRECTORY_NAME);

			// 免重配对新增第二个备用端点（直连），并并行探测双端点
			const addedBackup = await accessor.cli(
				"instance",
				"peer",
				"endpoints",
				"add",
				"--instance",
				owningInstanceId,
				"--id",
				"direct-fallback",
				"--label",
				"直连备用",
				"--url",
				`https://127.0.0.1:${owningIngressPort}`,
			);
			expect(addedBackup.exitCode, JSON.stringify(addedBackup.json)).toBe(0);
			const probedBoth = (
				await accessor.cli("instance", "peer", "endpoints", "probe", "--instance", owningInstanceId)
			).json as {
				probes: Array<{ endpoint: { id: string }; check: { reachable: boolean; transportSecurityMode?: string } }>;
			};
			expect(probedBoth.probes).toHaveLength(2);
			expect(probedBoth.probes.every((probe) => probe.check.reachable)).toBe(true);
			expect(probedBoth.probes.every((probe) => probe.check.transportSecurityMode === "tls_pinned_cert")).toBe(true);

			// 停掉本地中转隧道：manual 锁定时 check 明确报告 local_tunnel_port_not_listening
			await tunnel.stop();
			const setManualMode = await accessor.cli(
				"instance",
				"peer",
				"endpoints",
				"set-mode",
				"--instance",
				owningInstanceId,
				"--mode",
				"manual",
			);
			expect(setManualMode.exitCode, JSON.stringify(setManualMode.json)).toBe(0);
			const checkTunnelDown = (await accessor.cli("instance", "peer", "check", "--instance", owningInstanceId))
				.json as {
				check: { reachable: boolean; failureReasonCode?: string };
			};
			expect(checkTunnelDown.check.reachable).toBe(false);
			expect(checkTunnelDown.check.failureReasonCode).toBe("local_tunnel_port_not_listening");

			// 免重配对热切换到直连备用端点，立即恢复可读
			const switchedToBackup = await accessor.cli(
				"instance",
				"peer",
				"endpoints",
				"use",
				"--instance",
				owningInstanceId,
				"--endpoint",
				"direct-fallback",
			);
			expect(switchedToBackup.exitCode, JSON.stringify(switchedToBackup.json)).toBe(0);
			const checkAfterSwitch = (await accessor.cli("instance", "peer", "check", "--instance", owningInstanceId))
				.json as {
				check: { reachable: boolean; activeEndpointId?: string; transportSecurityMode?: string };
			};
			expect(checkAfterSwitch.check.reachable).toBe(true);
			expect(checkAfterSwitch.check.activeEndpointId).toBe("direct-fallback");
			expect(checkAfterSwitch.check.transportSecurityMode).toBe("tls_pinned_cert");

			// 所属实例主动轮换自签 TLS 证书：来访实例旧指纹立即拦截并报 tls_certificate_mismatch
			const rotatedResult = await owning.cli("instance", "tls", "rotate");
			expect(rotatedResult.exitCode, JSON.stringify(rotatedResult.json)).toBe(0);
			const rotated = rotatedResult.json as { sha256Fingerprint: string };
			expect(rotated.sha256Fingerprint).toMatch(/^[0-9a-f]{64}$/u);
			expect(rotated.sha256Fingerprint).not.toBe(owningOverview.activeIngressTlsCertificateSha256Fingerprint);
			const checkAfterRotate = (await accessor.cli("instance", "peer", "check", "--instance", owningInstanceId))
				.json as {
				check: { reachable: boolean; failureReasonCode?: string };
			};
			expect(checkAfterRotate.check.reachable).toBe(false);
			expect(checkAfterRotate.check.failureReasonCode).toBe("tls_certificate_mismatch");

			// 来访实例免重配对更新固定指纹后立刻恢复
			const updatedFingerprint = await accessor.cli(
				"instance",
				"peer",
				"set-url",
				"--instance",
				owningInstanceId,
				"--url",
				`https://127.0.0.1:${owningIngressPort}`,
				"--tls-fingerprint",
				rotated.sha256Fingerprint,
			);
			expect(updatedFingerprint.exitCode, JSON.stringify(updatedFingerprint.json)).toBe(0);
			const checkRecovered = (await accessor.cli("instance", "peer", "check", "--instance", owningInstanceId))
				.json as {
				check: { reachable: boolean; transportSecurityMode?: string };
			};
			expect(checkRecovered.check.reachable).toBe(true);
			expect(checkRecovered.check.transportSecurityMode).toBe("tls_pinned_cert");

			// 来访实例通过真实 CLI 移除配对对端（覆盖第 8 个高危写 procedure removePairedPeer）
			const removedPeer = await accessor.cli("instance", "peer", "remove", "--instance", owningInstanceId);
			expect(removedPeer.exitCode, JSON.stringify(removedPeer.json)).toBe(0);
			expect(removedPeer.json.removed).toBe(true);
			const peersAfterRemove = (await accessor.cli("instance", "peer", "list")).json as { peers: unknown[] };
			expect(peersAfterRemove.peers).toEqual([]);

			await Promise.all([
				owning.stopRuntimeTerminatingHostedSessions(),
				accessor.stopRuntimeTerminatingHostedSessions(),
			]);
		});

		it("2dfb8 端到端：跨实例 Worktree/Git 遥测扇出、关联任务预览转发、独立未读交棒红点同步与跨端已读熄灭", async (testContext) => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			const { owningInstanceId } = await pairForScenario(owning, accessor, {
				accessorDisplayName: "来访端-2dfb8",
				permissionLevel: "operate",
				acceptsNewTasks: true,
			});
			const qualifiedWorkspaceId = `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`;

			// 1) 在所属实例创建并启动任务（创建真实 worktree），写入一个未提交改动用于验证 P1 跨实例 Git 摘要遥测。
			const createdOwningTask = await owning.cli(
				"task",
				"create",
				"--project-path",
				owning.repositoryPath,
				"--title",
				"远端任务卡元信息验证",
				"--prompt",
				"验证远端任务卡元信息",
				"--start-in-plan-mode",
				"false",
				"--agent-id",
				"claude",
			);
			expect(createdOwningTask.json.ok, JSON.stringify(createdOwningTask.json)).toBe(true);
			const owningTaskId = String((createdOwningTask.json.task as { id: string }).id);
			const started = await owning.cli(
				"task",
				"start",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				owningTaskId,
			);
			expect(started.json.ok, JSON.stringify(started.json)).toBe(true);
			const owningTaskDetail = await owning.cli(
				"task",
				"get",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				owningTaskId,
			);
			const owningTaskCreatedAt = Number((owningTaskDetail.json.task as { createdAt: number }).createdAt);
			const owningWorktreePath = String((owningTaskDetail.json.taskWorkspace as { path: string }).path);
			await appendFile(join(owningWorktreePath, "initial.txt"), "peer worktree dirty line\n");

			// 2) P1：来访实例调本机 projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries，验证跨实例扇出与重写。
			const accessorTrpcBase = `http://127.0.0.1:${accessor.runtimePort}/api/trpc`;
			const gitMetaInput = encodeURIComponent(
				JSON.stringify({ tasks: [{ workspaceId: qualifiedWorkspaceId, taskId: owningTaskId }] }),
			);
			const gitMetaRes = (await (
				await fetch(
					`${accessorTrpcBase}/projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries?input=${gitMetaInput}`,
				)
			).json()) as {
				result?: {
					data?: {
						tasks: Array<{
							workspaceId: string;
							taskId: string;
							availability: string;
							taskWorkspaceMetadata?: { exists: boolean; changedFiles: number | null };
						}>;
					};
				};
			};
			expect(gitMetaRes.result?.data?.tasks).toEqual([
				expect.objectContaining({
					workspaceId: qualifiedWorkspaceId,
					taskId: owningTaskId,
					availability: "available",
					taskWorkspaceMetadata: expect.objectContaining({
						exists: true,
						changedFiles: 1,
					}),
				}),
			]);

			// 3) P3：来访实例带限定 workspaceId 调 workUnit.getDirectlyRelatedTaskPreviewPage，验证跨实例只读转发。
			const relatedInput = encodeURIComponent(
				JSON.stringify({
					task: {
						workUnitType: "kanban_board_card",
						workspaceId: qualifiedWorkspaceId,
						taskId: owningTaskId,
						taskIncarnationCreatedAtEpochMs: owningTaskCreatedAt,
					},
				}),
			);
			const relatedRes = (await (
				await fetch(`${accessorTrpcBase}/workUnit.getDirectlyRelatedTaskPreviewPage?input=${relatedInput}`, {
					headers: { "x-kanban-workspace-id": qualifiedWorkspaceId },
				})
			).json()) as {
				result?: {
					data?: {
						subjectTask: { workspaceId: string; taskId: string };
						totalTaskCount: number;
					};
				};
			};
			expect(relatedRes.result?.data?.subjectTask, JSON.stringify(relatedRes)).toMatchObject({
				workspaceId: qualifiedWorkspaceId,
				taskId: owningTaskId,
			});

			// 4) L1：连接来访端浏览器状态流，验证对端交棒产生未读红点经独立通道到达（不进本机 notificationLog），
			//    再经来访端调用 runtime.markTaskNotificationsVisited 同步熄灭红点。
			const accessorStreamMessages: Array<Record<string, unknown>> = [];
			const accessorWs = new WebSocket(
				`ws://127.0.0.1:${accessor.runtimePort}/api/runtime/ws?stateProtocolVersion=2&workspaceId=${encodeURIComponent(SHARED_PROJECT_DIRECTORY_NAME)}`,
			);
			accessorWs.on("error", () => undefined);
			streamClients.push(accessorWs);
			accessorWs.on("message", (raw) => {
				try {
					accessorStreamMessages.push(JSON.parse(String(raw)) as Record<string, unknown>);
				} catch {
					// ignore
				}
			});
			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "来访端浏览器收到首帧快照并激活对端状态流",
					softDeadlineMsExpectedOnUncontendedHost: 8_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
				},
				() =>
					accessorStreamMessages.some(
						(message) => message.type === "snapshot" || message.type === "state_snapshot_v2",
					),
			);

			// 在所属实例触发真实 agent 交棒 hook（进入 review），产生未读交棒通知。
			const owningTrpcBase = `http://127.0.0.1:${owning.runtimePort}/api/trpc`;
			const hookIngestRes = await fetch(`${owningTrpcBase}/hooks.ingest`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-kanban-workspace-id": SHARED_PROJECT_DIRECTORY_NAME,
				},
				body: JSON.stringify({
					workspaceId: SHARED_PROJECT_DIRECTORY_NAME,
					taskId: owningTaskId,
					event: "to_review",
					metadata: { source: "claude", hookEventName: "Stop", finalMessage: "已完成修改，请审查" },
				}),
			});
			expect(hookIngestRes.ok, await hookIngestRes.text()).toBe(true);

			const readLatestPeerUnreadMap = (): Record<string, string[]> => {
				for (let index = accessorStreamMessages.length - 1; index >= 0; index -= 1) {
					const message = accessorStreamMessages[index];
					if (message?.type === "peer_unread_handoff_tasks_updated") {
						return (message.peerUnreadHandoffTaskIdsByWorkspaceId as Record<string, string[]>) ?? {};
					}
					if (message?.type === "state_snapshot_v2") {
						const snap = message.snapshot as { peerUnreadHandoffTaskIdsByWorkspaceId?: Record<string, string[]> };
						if (snap?.peerUnreadHandoffTaskIdsByWorkspaceId) {
							return snap.peerUnreadHandoffTaskIdsByWorkspaceId;
						}
					}
				}
				return {};
			};

			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "来访端独立通道收到远端任务未读交棒红点",
					softDeadlineMsExpectedOnUncontendedHost: 10_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
				},
				() => (readLatestPeerUnreadMap()[qualifiedWorkspaceId] ?? []).includes(owningTaskId),
			);

			// 严格解耦校验：来访端收到的 notification_log_updated / snapshot.notificationLog 中绝不含远端限定 workspaceId。
			const hasPollutedLocalNotificationLog = accessorStreamMessages.some((message) => {
				if (message.type === "notification_log_updated") {
					return message.workspaceId === qualifiedWorkspaceId;
				}
				if (message.type === "state_snapshot_v2") {
					const entries = (message.snapshot as { notificationLog?: Array<{ workspaceId: string }> })
						?.notificationLog;
					return entries?.some((entry) => entry.workspaceId === qualifiedWorkspaceId) ?? false;
				}
				return false;
			});
			expect(hasPollutedLocalNotificationLog).toBe(false);

			// 来访端经转发层标记远端任务已读（operate 档），验证未读红点同步熄灭。
			const markVisitedRes = await fetch(`${accessorTrpcBase}/runtime.markTaskNotificationsVisited`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-kanban-workspace-id": qualifiedWorkspaceId,
				},
				body: JSON.stringify({ workspaceId: qualifiedWorkspaceId, taskId: owningTaskId }),
			});
			expect(markVisitedRes.ok).toBe(true);

			await waitForConditionWithinLoadSensitiveTwoTierDeadline(
				testContext,
				{
					waitedForDescription: "跨端标记已读后远端任务未读交棒红点同步熄灭",
					softDeadlineMsExpectedOnUncontendedHost: 10_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
				},
				() => !(readLatestPeerUnreadMap()[qualifiedWorkspaceId] ?? []).includes(owningTaskId),
			);

			await Promise.all([
				owning.stopRuntimeTerminatingHostedSessions(),
				accessor.stopRuntimeTerminatingHostedSessions(),
			]);
		});

		it("任务部署覆盖跨设备只读比对，目标机无需来源卡", async () => {
			const [owner, visitor] = await Promise.all([
				startIsolatedInstance(undefined, false, true),
				startIsolatedInstance(undefined, false, true),
			]);
			expect(visitor.initialHead).toBe(owner.initialHead);

			const { owningInstanceId } = await pairForScenario(owner, visitor, {
				accessorDisplayName: "来访端",
				permissionLevel: "read",
			});
			const workspaceId = SHARED_PROJECT_DIRECTORY_NAME;
			const taskId = "c0ffe";
			const sha = owner.initialHead;
			const home = (instance: IsolatedInstance) => join(instance.isolatedHomeDirectoryPath, ".cline", "kanban");
			const saved = await fetch(`http://127.0.0.1:${owner.runtimePort}/api/trpc/workspace.saveState`, {
				method: "POST",
				headers: {
					"x-kanban-workspace-id": workspaceId,
					"content-type": "application/json",
					"x-kanban-web-ui-page-load-request-origin-nonce": await issueWebUiPageLoadNonce(owner.runtimePort),
				},
				body: JSON.stringify({
					board: {
						columns: [
							{
								id: "in_progress",
								title: "进行中",
								cards: [
									{
										id: taskId,
										title: "来源",
										prompt: "测试",
										baseRef: "main",
										startInPlanMode: false,
										createdAt: 1,
										updatedAt: 1,
									},
								],
							},
						],
					},
					sessions: {},
				}),
			});
			expect(saved.status).toBe(200);
			const observedTaskCommits = [{ commitSha: sha, stablePatchId: null }];
			await writeFile(
				join(home(owner), "workspaces", workspaceId, "task-commit-integration-provenance.json"),
				JSON.stringify({
					schemaVersion: 1,
					tasks: {
						[taskId]: {
							taskId,
							baseRef: "main",
							incarnations: [
								{
									incarnationId: "first",
									initialBaseCommit: sha,
									captureSource: "worktree_creation",
									startedAt: 1,
									observedTaskCommits,
								},
							],
							lastWorkspaceGitSnapshot: {
								path: owner.repositoryPath,
								headCommit: sha,
								baseRefTipCommit: sha,
								taskCommitProvenanceIncarnationId: "first",
								commitsAheadOfBaseRef: 0,
								commitsBehindBaseRef: 0,
								taskCommitsIntegratedIntoBaseRef: 1,
								isDetached: false,
								observedAt: 1,
								taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: observedTaskCommits,
							},
							retainedCommittedLineChangeHistory: {
								summary: {
									status: "complete",
									commitCount: 1,
									additions: 1,
									deletions: 0,
									historyVersion: "one",
									unavailableReason: null,
								},
								commits: [{ commitSha: sha, subject: "测试", committedAtMs: 1, additions: 1, deletions: 0 }],
							},
						},
					},
				}),
			);
			const deploymentId = randomUUID();
			await writeFile(
				join(home(visitor), "post-deploy-verification-state.json"),
				JSON.stringify({
					deploymentGroups: [
						{
							workspaceId,
							deploymentId,
							deployedSourceCommit: sha,
							previousDeployedSourceCommit: null,
							deployedAtIso: "2026-10-23T09:00:00.000Z",
							foldedAtIso: null,
							tasks: [],
						},
					],
				}),
			);
			const args = [
				"task",
				"deployment-status",
				"--instance",
				owningInstanceId,
				"--project",
				workspaceId,
				"--task-id",
				taskId,
			];
			expect((await visitor.cli(...args)).json).toMatchObject({
				ok: true,
				deployment: { deploymentId, status: "all", knownCommits: 1, matchedCommits: 1 },
			});
			expect((await visitor.cli(...args, "--target-instance", owningInstanceId)).json).toMatchObject({
				ok: true,
				deployment: {
					targetInstanceId: owningInstanceId,
					status: "unknown",
					unavailableReason: "current_deployment_record_unavailable",
				},
			});
		});

		it("6c8e1 端到端：跨实例只读 PDV 预检转发与 ID 改写、PDV 写操作拒绝、CLI 跨实例单卡结案与服务端门禁", async () => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			// read 档不应暴露三个 PDV 只读预检接口。后续提权与单卡结案仍走真实 CLI。
			const { owningInstanceId, grantId } = await pairForScenario(owning, accessor, {
				accessorDisplayName: "来访端-6c8e1",
				permissionLevel: "read",
				acceptsNewTasks: true,
			});
			const qualifiedWorkspaceId = `${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`;

			// 在所属实例建两张卡：一张无 PDV 门禁，一张挂在活跃部署组里且有未勾核对项。
			const createTaskOnOwning = async (title: string): Promise<{ taskId: string; createdAt: number }> => {
				const created = await owning.cli(
					"task",
					"create",
					"--project-path",
					owning.repositoryPath,
					"--title",
					title,
					"--prompt",
					title,
					"--start-in-plan-mode",
					"false",
					"--agent-id",
					"claude",
				);
				expect(created.json.ok, JSON.stringify(created.json)).toBe(true);
				const taskId = String((created.json.task as { id: string }).id);
				const detail = await owning.cli(
					"task",
					"get",
					"--project-path",
					owning.repositoryPath,
					"--task-id",
					taskId,
				);
				expect(detail.json.ok, JSON.stringify(detail.json)).toBe(true);
				const createdAt = Number((detail.json.task as { createdAt: number }).createdAt);
				expect(Number.isSafeInteger(createdAt), JSON.stringify(detail.json)).toBe(true);
				return { taskId, createdAt };
			};
			const plainTask = await createTaskOnOwning("跨实例非门禁结案卡");
			const gatedTask = await createTaskOnOwning("跨实例受PDV门禁结案卡");
			// 受 PDV 门禁的卡需要处于非 backlog 列（移入 review）才能落入活跃部署组验证门禁。
			const startedGated = await owning.cli(
				"task",
				"start",
				"--project-path",
				owning.repositoryPath,
				"--task-id",
				gatedTask.taskId,
			);
			expect(startedGated.json.ok, JSON.stringify(startedGated.json)).toBe(true);

			const deploymentId = randomUUID();
			const nowIso = new Date().toISOString();
			const pdvStatePath = join(
				owning.isolatedHomeDirectoryPath,
				".cline",
				"kanban",
				"post-deploy-verification-state.json",
			);
			await mkdir(dirname(pdvStatePath), { recursive: true });
			await writeFile(
				pdvStatePath,
				JSON.stringify(
					{
						deploymentGroups: [
							{
								deploymentId,
								workspaceId: SHARED_PROJECT_DIRECTORY_NAME,
								deployedSourceCommit: "0000000000000000000000000000000000000001",
								previousDeployedSourceCommit: null,
								deployedAtIso: nowIso,
								foldedAtIso: null,
								tasks: [
									{
										taskId: gatedTask.taskId,
										taskIncarnationCreatedAtEpochMs: gatedTask.createdAt,
										columnIdAtMatch: "in_progress",
										matchedCommits: [],
										inclusionReason: "validation_column",
										checklist: [
											{
												id: "item-1",
												kind: "guided_manual",
												source: "authored",
												label: "验证真机跨设备结案流程",
												checked: false,
												guidance: null,
												script: null,
												run: null,
												cleanup: null,
											},
										],
										verifiedAt: null,
										boardMovedToDoneAt: null,
										pendingConfirmation: null,
										droppedReason: null,
									},
								],
							},
						],
					},
					null,
					2,
				),
				"utf8",
			);

			const accessorTrpcBase = `http://127.0.0.1:${accessor.runtimePort}/api/trpc`;
			const pdvHeaders = { "x-kanban-workspace-id": qualifiedWorkspaceId };

			// 1) read 档下 3 个 PDV 只读查询均被所属实例拒绝（FORBIDDEN）。
			const groupInput = encodeURIComponent(JSON.stringify({ deploymentId }));
			const stateInput = encodeURIComponent(JSON.stringify({ activeOnly: true }));
			const overviewOnReadRes = await fetch(
				`${accessorTrpcBase}/deployment.getPostDeployVerificationWorkspaceOverview`,
				{
					headers: pdvHeaders,
				},
			);
			expect(overviewOnReadRes.ok).toBe(false);
			expect(JSON.stringify(await overviewOnReadRes.json())).toContain("FORBIDDEN");

			const groupOnReadRes = await fetch(
				`${accessorTrpcBase}/deployment.getPostDeployVerificationDeploymentGroup?input=${groupInput}`,
				{
					headers: pdvHeaders,
				},
			);
			expect(groupOnReadRes.ok).toBe(false);
			expect(JSON.stringify(await groupOnReadRes.json())).toContain("FORBIDDEN");

			const stateOnReadRes = await fetch(
				`${accessorTrpcBase}/deployment.getPostDeployVerificationState?input=${stateInput}`,
				{
					headers: pdvHeaders,
				},
			);
			expect(stateOnReadRes.ok).toBe(false);
			expect(JSON.stringify(await stateOnReadRes.json())).toContain("FORBIDDEN");

			// 升级为 operate 档。
			const upgraded = await owning.cli(
				"instance",
				"grant",
				"set-permission",
				"--grant-id",
				grantId,
				"--permission",
				"operate",
			);
			expect(upgraded.exitCode, JSON.stringify(upgraded.json)).toBe(0);

			// 2) operate 档下 3 个 PDV 只读查询全部成功，且响应内 workspaceId 均被改写为限定 ID。
			const overviewJson = (await (
				await fetch(`${accessorTrpcBase}/deployment.getPostDeployVerificationWorkspaceOverview`, {
					headers: pdvHeaders,
				})
			).json()) as {
				result?: {
					data?: {
						activeDeploymentId: string | null;
						deploymentGroups: Array<{ deploymentId: string; workspaceId: string }>;
					};
				};
			};
			expect(overviewJson.result?.data, JSON.stringify(overviewJson)).toMatchObject({
				activeDeploymentId: deploymentId,
				deploymentGroups: [
					expect.objectContaining({
						deploymentId,
						workspaceId: qualifiedWorkspaceId,
					}),
				],
			});

			const groupJson = (await (
				await fetch(`${accessorTrpcBase}/deployment.getPostDeployVerificationDeploymentGroup?input=${groupInput}`, {
					headers: pdvHeaders,
				})
			).json()) as {
				result?: {
					data?: {
						status: string;
						deploymentGroup?: { deploymentId: string; workspaceId: string; tasks: Array<{ taskId: string }> };
					};
				};
			};
			expect(groupJson.result?.data, JSON.stringify(groupJson)).toMatchObject({
				status: "changed",
				deploymentGroup: expect.objectContaining({
					deploymentId,
					workspaceId: qualifiedWorkspaceId,
					tasks: [expect.objectContaining({ taskId: gatedTask.taskId })],
				}),
			});

			const stateJson = (await (
				await fetch(`${accessorTrpcBase}/deployment.getPostDeployVerificationState?input=${stateInput}`, {
					headers: pdvHeaders,
				})
			).json()) as {
				result?: {
					data?: {
						activeDeploymentId: string | null;
						deploymentGroups: Array<{ deploymentId: string; workspaceId: string }>;
					};
				};
			};
			expect(stateJson.result?.data, JSON.stringify(stateJson)).toMatchObject({
				activeDeploymentId: deploymentId,
				deploymentGroups: [
					expect.objectContaining({
						deploymentId,
						workspaceId: qualifiedWorkspaceId,
					}),
				],
			});

			// 3) PDV 写操作继续拒绝，绝不对来访实例开放。
			const checklistMutationRes = await fetch(`${accessorTrpcBase}/deployment.updateVerificationChecklist`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-kanban-workspace-id": qualifiedWorkspaceId,
				},
				body: JSON.stringify({
					deploymentId,
					taskId: gatedTask.taskId,
					op: { type: "toggle", itemId: "item-1", checked: true },
				}),
			});
			expect(checklistMutationRes.ok).toBe(false);

			// 4) CLI 跨实例结案：拒绝整列 --column、--preserve-path 与 --correct-existing。
			const rejectedColumn = await accessor.cli(
				"task",
				"--instance",
				owningInstanceId,
				"--project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"done",
				"--column",
				"backlog",
			);
			expect(rejectedColumn.exitCode).toBe(1);
			expect(String(rejectedColumn.json.error)).toContain("--column");

			const rejectedPreservePath = await accessor.cli(
				"task",
				"--instance",
				owningInstanceId,
				"--project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"done",
				"--task-id",
				plainTask.taskId,
				"--preserve-path",
				"report.md",
			);
			expect(rejectedPreservePath.exitCode).toBe(1);
			expect(String(rejectedPreservePath.json.error)).toContain("--preserve-path");

			const rejectedCorrectExisting = await accessor.cli(
				"task",
				"--instance",
				owningInstanceId,
				"--project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"done",
				"--task-id",
				plainTask.taskId,
				"--correct-existing",
				"--outcome",
				"delivery_accepted",
			);
			expect(rejectedCorrectExisting.exitCode).toBe(1);
			expect(String(rejectedCorrectExisting.json.error)).toContain("--correct-existing");

			// 5) 非门禁任务带 --expect-task-incarnation 成功跨实例结案移入 Done。
			const closedPlain = await accessor.cli(
				"task",
				"--instance",
				owningInstanceId,
				"--project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"done",
				"--task-id",
				plainTask.taskId,
				"--expect-task-incarnation",
				String(plainTask.createdAt),
				"--outcome",
				"delivery_accepted",
			);
			expect(closedPlain.exitCode, JSON.stringify(closedPlain.json)).toBe(0);
			expect(closedPlain.json).toMatchObject({
				ok: true,
				qualifiedWorkspaceId,
				workspaceIdOnOwningInstance: SHARED_PROJECT_DIRECTORY_NAME,
			});

			// 6) 受 PDV 门禁任务未给原因时被所属实例服务端门禁拒绝。
			const rejectedGated = await accessor.cli(
				"task",
				"--instance",
				owningInstanceId,
				"--project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"close",
				"--task-id",
				gatedTask.taskId,
				"--expect-task-incarnation",
				String(gatedTask.createdAt),
			);
			expect(rejectedGated.exitCode).toBe(1);
			expect(rejectedGated.json).toMatchObject({
				ok: false,
				rejectedByPostDeployVerificationDoneEntryGate: true,
				qualifiedWorkspaceId,
			});

			// 7) 携带未勾项结案原因后成功结案，且所属实例 PDV 状态记录原因、绝不写 verifiedAt。
			const closedGatedWithReasons = await accessor.cli(
				"task",
				"--instance",
				owningInstanceId,
				"--project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"trash",
				"--task-id",
				gatedTask.taskId,
				"--expect-task-incarnation",
				String(gatedTask.createdAt),
				"--closure-reason-for-all-unchecked-items",
				"trigger_condition_random_or_rare_so_deferred_to_natural_usage_observation",
				"--closure-reason-text",
				"跨设备按自然使用观察",
			);
			expect(closedGatedWithReasons.exitCode, JSON.stringify(closedGatedWithReasons.json)).toBe(0);
			expect(closedGatedWithReasons.json.ok).toBe(true);

			const afterGroupJson = (await (
				await fetch(`${accessorTrpcBase}/deployment.getPostDeployVerificationDeploymentGroup?input=${groupInput}`, {
					headers: pdvHeaders,
				})
			).json()) as {
				result?: {
					data?: {
						deploymentGroup?: {
							tasks: Array<{
								taskId: string;
								verifiedAt: string | null;
								postDeployVerificationClosure: {
									postDeployVerificationClosureOutcome: string;
									uncheckedChecklistItemClosureReasons: Array<{
										checklistItemId: string;
										uncheckedChecklistItemClosureReasonCode: string;
									}>;
								} | null;
							}>;
						};
					};
				};
			};
			const closedPdvTask = afterGroupJson.result?.data?.deploymentGroup?.tasks.find(
				(entry) => entry.taskId === gatedTask.taskId,
			);
			expect(closedPdvTask, JSON.stringify(afterGroupJson)).toMatchObject({
				taskId: gatedTask.taskId,
				verifiedAt: null,
				postDeployVerificationClosure: expect.objectContaining({
					postDeployVerificationClosureOutcome: "closed_into_done_with_unchecked_items_reasoned",
					uncheckedChecklistItemClosureReasons: [
						expect.objectContaining({
							checklistItemId: "item-1",
							uncheckedChecklistItemClosureReasonCode:
								"trigger_condition_random_or_rare_so_deferred_to_natural_usage_observation",
						}),
					],
				}),
			});

			await Promise.all([
				owning.stopRuntimeTerminatingHostedSessions(),
				accessor.stopRuntimeTerminatingHostedSessions(),
			]);
		});
	},
);
