import { type ChildProcess, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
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
afterEach(() => children.sigkillEveryStillRunningChildProcessAndWaitForExit(), 30_000);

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

interface IsolatedInstance {
	runtimePort: number;
	repositoryPath: string;
	runtime: ChildProcess;
	cli: (...args: string[]) => Promise<CliResult>;
}

async function startIsolatedInstance(): Promise<IsolatedInstance> {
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
	const environment = fixture.createIsolatedChildProcessEnvironment();
	// 测试进程自己可能就跑在一个 Kanban 任务会话里：任何指向那台常驻 runtime 或它的会话的变量都不能带进隔离实例。
	for (const key of Object.keys(environment)) {
		if (/^(KANBAN_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|CURSOR_|GEMINI_|GOOGLE_|KIMI_)/u.test(key))
			delete environment[key];
	}
	Object.assign(environment, {
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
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
	return { runtimePort, repositoryPath: repository.repositoryPath, runtime, cli };
}

type TaskListing = { tasks: Array<{ id: string; title: string }> };

describe(
	"跨实例统一看板：两个隔离实例",
	{
		timeout: computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts({
			runtimeColdStartCount: 2,
			testBodyTimeoutBudgetMs: 300_000,
		}),
	},
	() => {
		it("配对后经本机转发读写所属实例的任务；同名项目不串线；降档与撤权立即生效；所属实例离线不影响本机", async () => {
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
			expect(settings.json.activeIngressListenerInThisRuntimeProcess).toEqual({
				host: "127.0.0.1",
				port: ingressPort,
			});
			const issued = await owning.cli(
				"instance",
				"grant",
				"issue",
				"--accessor-name",
				"来访实例",
				"--permission",
				"read",
			);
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
			await owning.cli("instance", "grant", "set-permission", "--grant-id", grantId, "--permission", "operate");
			const updated = await accessor.cli(
				"task",
				"update",
				...remoteTarget,
				"--task-id",
				owningTaskId,
				"--title",
				"来访实例改的标题",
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
			expect((seenByOwner.json.task as { title: string }).title).toBe("来访实例改的标题");

			// ── 建卡：同键重试只建一张，本机看板不受影响 ─────────────────────────────────────
			const createRemote = () =>
				accessor.cli(
					"task",
					"create",
					...remoteTarget,
					"--idempotency-key",
					"integration-create-key-1",
					"--title",
					"来访实例在所属实例建的卡",
					"--prompt",
					"跨实例建卡回归",
					"--start-in-plan-mode",
					"true",
				);
			const firstCreate = await createRemote();
			expect(firstCreate.json.taskCreated, JSON.stringify(firstCreate.json)).toBe(true);
			const retriedCreate = await createRemote();
			expect(retriedCreate.json.taskCreated).toBe(false);
			expect((retriedCreate.json.task as { id: string }).id).toBe((firstCreate.json.task as { id: string }).id);
			const owningListAfterCreate = await owning.cli("task", "list", "--project-path", owning.repositoryPath);
			expect((owningListAfterCreate.json as TaskListing).tasks.map((task) => task.title).sort()).toEqual(
				["来访实例在所属实例建的卡", "来访实例改的标题"].sort(),
			);
			const accessorListAfterCreate = await accessor.cli("task", "list", "--project-path", accessor.repositoryPath);
			expect((accessorListAfterCreate.json as TaskListing).tasks).toHaveLength(1);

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

			await owning.cli("instance", "grant", "revoke", "--grant-id", grantId);
			const afterRevoke = await accessor.cli("task", "list", ...remoteTarget);
			expect(afterRevoke.json.ok).toBe(false);
			const catalogAfterRevoke = (await accessor.cli("instance", "projects")).json as unknown as Catalog;
			expect(catalogAfterRevoke.instances[0]?.reachability.status).toBe("access_denied");
			// 读不到时仍给出上次成功读取的项目，并标明它们是旧数据。
			expect(catalogAfterRevoke.instances[0]?.projectsAreFromLastSuccessfulRead).toBe(true);
			expect(catalogAfterRevoke.instances[0]?.projects).toHaveLength(1);

			await sigkillChildProcessAndWaitForExit(owning.runtime);
			const catalogWhileOffline = (await accessor.cli("instance", "projects")).json as unknown as Catalog;
			expect(catalogWhileOffline.instances[0]?.reachability.status).toBe("unreachable");
			expect(catalogWhileOffline.instances[0]?.projectsAreFromLastSuccessfulRead).toBe(true);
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
	},
);
