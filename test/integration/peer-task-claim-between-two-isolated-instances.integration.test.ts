import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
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

// 跨实例认领的端到端回归：两个各有独立 HOME、端口与数据的真实 runtime（A 所属、B 来访），同名项目各自登记。
// 证明：带未提交改动的工作树完整迁到 B 并通过回读；A 卡变为已迁出、拒绝执行；B 卡激活；同一来源任务不会被认领两次；
// 开关关闭时拒绝。

const requireFromHere = createRequire(import.meta.url);
const tsxLoaderImportSpecifier = pathToFileURL(requireFromHere.resolve("tsx")).href;
const cliEntrypoint = resolve(process.cwd(), "src/cli.ts");
const SHARED_PROJECT_DIRECTORY_NAME = "shared-claim-fixture-project";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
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
}

interface IsolatedInstance {
	runtimePort: number;
	repository: IsolatedGitTestRepository;
	isolatedHomeDirectoryPath: string;
	runtime: ChildProcess;
	cli: (...args: string[]) => Promise<CliResult>;
	trpcQuery: (path: string, input: unknown, workspaceId: string) => Promise<unknown>;
	trpcMutation: (path: string, input: unknown, workspaceId: string) => Promise<unknown>;
}

async function startIsolatedInstance(): Promise<IsolatedInstance> {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const repository = fixture.createNonBareRepository({
		repositoryDirectoryName: SHARED_PROJECT_DIRECTORY_NAME,
		initialBranchName: "main",
	});
	await writeFile(join(repository.repositoryPath, "initial.txt"), "跨实例认领夹具\n");
	repository.commitAllRepositoryFilesAtDate({
		message: "建立隔离仓库",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});
	const runtimePort = await findFreeLoopbackPort();
	const fakeAgentDirectory = join(fixture.fixtureRootDirectoryPath, "isolated-fake-native-agent");
	await mkdir(fakeAgentDirectory);
	await writeFile(
		join(fakeAgentDirectory, "claude"),
		`${nodeScriptHeader()}\nif(process.argv.includes('--version')){process.stdout.write('2.1.20 (Claude Code)\\n');process.exit(0)}process.stdout.write('隔离 Agent 已就绪\\n');process.stdin.resume();setInterval(()=>{},1000)\n`,
	);
	await chmod(join(fakeAgentDirectory, "claude"), 0o755);
	const environment = fixture.createIsolatedChildProcessEnvironment();
	for (const key of Object.keys(environment)) {
		if (/^(KANBAN_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|CURSOR_|GEMINI_|GOOGLE_|KIMI_)/u.test(key))
			delete environment[key];
	}
	Object.assign(environment, {
		PATH: `${fakeAgentDirectory}:${dirname(process.execPath)}:/usr/bin:/bin`,
		CLAUDE_CONFIG_DIR: join(fixture.isolatedHomeDirectoryPath, "isolated-claude-home"),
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
	const issueNonce = async () =>
		(
			(await (
				await fetch(`${base}/runtime.issueKanbanWebUiPageLoadRequestOriginNonce`, {
					method: "POST",
					headers: { "content-type": "application/json" },
				})
			).json()) as { result: { data: { kanbanWebUiPageLoadIssuedRequestOriginNonce: string } } }
		).result.data.kanbanWebUiPageLoadIssuedRequestOriginNonce;
	const added = await fetch(`${base}/projects.add`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-kanban-web-ui-page-load-request-origin-nonce": await issueNonce(),
		},
		body: JSON.stringify({ path: repository.repositoryPath }),
	});
	expect(added.status, await added.clone().text()).toBe(200);
	const trpcQuery = async (path: string, input: unknown, workspaceId: string) => {
		const response = await fetch(`${base}/${path}?input=${encodeURIComponent(JSON.stringify(input))}`, {
			headers: { "x-kanban-workspace-id": workspaceId },
		});
		const body = (await response.json()) as { result?: { data: unknown }; error?: unknown };
		if (!body.result) throw new Error(`tRPC ${path} 失败：${JSON.stringify(body.error)}`);
		return body.result.data;
	};
	const trpcMutation = async (path: string, input: unknown, workspaceId: string) => {
		const response = await fetch(`${base}/${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-kanban-workspace-id": workspaceId },
			body: JSON.stringify(input),
		});
		const body = (await response.json()) as { result?: { data: unknown }; error?: unknown };
		if (!body.result) throw new Error(`tRPC ${path} 失败：${JSON.stringify(body.error)}`);
		return body.result.data;
	};
	return {
		runtimePort,
		repository,
		isolatedHomeDirectoryPath: fixture.isolatedHomeDirectoryPath,
		runtime,
		cli,
		trpcQuery,
		trpcMutation,
	};
}

type BoardCard = {
	id: string;
	title: string;
	createdAt: number;
	taskPeerInstanceOwnershipTransfer?: { role: string; phase: string; claimId: string };
};

async function readBoardCard(instance: IsolatedInstance, taskId: string) {
	const state = (await instance.trpcQuery("workspace.getState", undefined, SHARED_PROJECT_DIRECTORY_NAME)) as {
		board: { columns: Array<{ id: string; cards: BoardCard[] }> };
	};
	for (const column of state.board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) return { card, columnId: column.id };
	}
	return null;
}

function findTaskWorktreePath(instance: IsolatedInstance, taskId: string): string {
	const listing = instance.repository.runGit(["worktree", "list", "--porcelain"]).stdout;
	const path = listing
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length))
		.find((candidate) => candidate.includes(`${taskId}`));
	if (!path) throw new Error(`找不到任务 ${taskId} 的工作树：\n${listing}`);
	return path;
}

async function pairWithOperateGrant(owning: IsolatedInstance, accessor: IsolatedInstance) {
	const ingressPort = await findFreeLoopbackPort();
	const settings = await owning.cli(
		"instance",
		"settings",
		"--ingress-host",
		"127.0.0.1",
		"--ingress-port",
		String(ingressPort),
		"--releases-tasks",
		"true",
	);
	expect(settings.json.ok ?? true, JSON.stringify(settings.json)).not.toBe(false);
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
	return {
		owningInstanceId: (paired.json.peer as { persistentKanbanInstanceId: string }).persistentKanbanInstanceId,
		grantId: (issued.json.grant as { grantId: string }).grantId,
	};
}

describe(
	"跨实例认领：两个隔离实例",
	{
		timeout: computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts({
			runtimeColdStartCount: 2,
			testBodyTimeoutBudgetMs: 300_000,
		}),
	},
	() => {
		it("带未提交改动的任务完整迁到本机：回读一致、来源变为已迁出并拒绝执行、同一任务不会被认领两次", async () => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			// 任务从来源上的本地分支起步，本机没有这个分支：物化只靠认领材料，不要求本机认得来源的 baseRef。
			const sourceOnlyBaseRef = "feature/only-on-source";
			owning.repository.runGit(["branch", sourceOnlyBaseRef, "main"]);
			const created = await owning.cli(
				"task",
				"create",
				"--project-path",
				owning.repository.repositoryPath,
				"--title",
				"要迁走的任务",
				"--prompt",
				"迁移回归的正文",
				"--base-ref",
				sourceOnlyBaseRef,
				"--start-in-plan-mode",
				"false",
			);
			expect(created.json.ok, JSON.stringify(created.json)).toBe(true);
			const taskId = (created.json.task as { id: string }).id;
			// 只准备工作树、不启动会话：假 agent 不会接收启动时的首条消息，那条投递会一直挂着，按规则是认领的阻塞项。
			const ensured = (await owning.trpcMutation(
				"workspace.ensureWorktree",
				{ taskId, baseRef: sourceOnlyBaseRef },
				SHARED_PROJECT_DIRECTORY_NAME,
			)) as { ok: boolean };
			expect(ensured.ok, JSON.stringify(ensured)).toBe(true);

			// 来源工作树里造出已暂存、未暂存与未跟踪三种改动。
			const sourceWorktree = findTaskWorktreePath(owning, taskId);
			await writeFile(join(sourceWorktree, "initial.txt"), "来源上改过、未暂存\n");
			await writeFile(join(sourceWorktree, "staged.txt"), "已暂存的新文件\n");
			owning.repository.runGit(["add", "staged.txt"], { workingDirectoryPath: sourceWorktree });
			await writeFile(join(sourceWorktree, "untracked.txt"), "未跟踪的新文件\n");

			// 附属存储：任务作用域的 prompt、部署后验证定义、可视化，认领后都应在本机卡上。
			await owning.trpcMutation(
				"runtime.mutateWorkspacePromptLibrary",
				{
					mutation: {
						kind: "upsert_prompt",
						promptId: "8f9a0b1c-2d3e-4f50-8a61-728394a5b6c7",
						text: "迁移带过来的草稿",
						scope: "task",
						taskId,
					},
				},
				SHARED_PROJECT_DIRECTORY_NAME,
			);
			const sideStoreFixtureDirectory = join(owning.isolatedHomeDirectoryPath, "side-store-fixture");
			await mkdir(sideStoreFixtureDirectory, { recursive: true });
			const definitionFile = join(sideStoreFixtureDirectory, "verification.json");
			await writeFile(
				definitionFile,
				JSON.stringify({
					kind: "guided_manual",
					label: "迁移后看一眼",
					cleanup: { mode: "retain", assetsDir: null, manualSteps: [] },
				}),
			);
			const registered = await owning.cli(
				"verification",
				"register",
				"--task-id",
				taskId,
				"--definition-file",
				definitionFile,
				"--project-path",
				owning.repository.repositoryPath,
			);
			expect(registered.exitCode, JSON.stringify(registered.json)).toBe(0);
			const htmlFile = join(sideStoreFixtureDirectory, "chart.html");
			await writeFile(htmlFile, "<!doctype html><html><head></head><body>迁移图正文</body></html>");
			const published = await owning.cli(
				"task",
				"visualization",
				"publish",
				"--task-id",
				taskId,
				"--project-path",
				owning.repository.repositoryPath,
				"--source-html-file",
				htmlFile,
				"--title",
				"迁移图",
				"--visualization-artifact-key",
				"claim-chart",
				"--no-preview",
			);
			expect(published.json.ok, JSON.stringify(published.json)).toBe(true);

			const { owningInstanceId } = await pairWithOperateGrant(owning, accessor);
			const claimArgs = [
				"task",
				"claim",
				"--from-instance",
				owningInstanceId,
				// 统一看板上显示的限定项目 ID 也认。
				"--from-project",
				`${owningInstanceId}~${SHARED_PROJECT_DIRECTORY_NAME}`,
				"--task-id",
				taskId,
				"--target-project-path",
				accessor.repository.repositoryPath,
				"--busy-strategy",
				"interrupt",
				"--wait-seconds",
				"180",
			];
			const claimed = await accessor.cli(...claimArgs);
			expect(claimed.json.ok, JSON.stringify(claimed.json)).toBe(true);
			const claim = (claimed.json.claims as Array<{ phase: string; targetTaskId: string; claimId: string }>)[0];
			expect(claim?.phase, JSON.stringify(claimed.json)).toBe("active");
			const targetTaskId = claim?.targetTaskId as string;

			// 本机卡已激活；工作树内容与来源冻结时一致（含三种改动）。
			const targetCard = await readBoardCard(accessor, targetTaskId);
			// 激活时已导入会话：来源没有启动过会话，主会话按「没有会话」记，启动时是普通的新会话。
			expect(targetCard?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
				role: "claimed_from_peer_instance",
				phase: "active",
				mainSessionContinuation: "no_session",
			});
			expect(targetCard?.card.title).toBe("要迁走的任务");
			const targetWorktree = findTaskWorktreePath(accessor, targetTaskId);
			expect(await readFile(join(targetWorktree, "initial.txt"), "utf8")).toBe("来源上改过、未暂存\n");
			expect(await readFile(join(targetWorktree, "untracked.txt"), "utf8")).toBe("未跟踪的新文件\n");
			const targetStatus = accessor.repository.runGit(["status", "--porcelain=v1"], {
				workingDirectoryPath: targetWorktree,
			}).stdout;
			expect(targetStatus).toContain("A  staged.txt");
			expect(targetStatus).toContain(" M initial.txt");
			expect(targetStatus).toContain("?? untracked.txt");

			// 附属存储都到了本机卡上（按本机卡改写了归属）。
			const library = (await accessor.trpcQuery(
				"runtime.getWorkspacePromptLibrary",
				{},
				SHARED_PROJECT_DIRECTORY_NAME,
			)) as { library: { taskScopedPromptsByTaskId: Record<string, Array<{ text: string }>> } };
			expect(library.library.taskScopedPromptsByTaskId[targetTaskId]?.map((entry) => entry.text)).toEqual([
				"迁移带过来的草稿",
			]);
			const verifications = await accessor.cli(
				"verification",
				"list",
				"--task-id",
				targetTaskId,
				"--project-path",
				accessor.repository.repositoryPath,
			);
			expect(JSON.stringify(verifications.json)).toContain("迁移后看一眼");
			const visualizations = await accessor.cli(
				"task",
				"visualization",
				"list",
				"--task-id",
				targetTaskId,
				"--project-path",
				accessor.repository.repositoryPath,
			);
			expect(visualizations.json.ok, JSON.stringify(visualizations.json)).toBe(true);
			expect(JSON.stringify(visualizations.json)).toContain("迁移图");
			const claimStatus = await accessor.cli("task", "claim-status");
			expect(JSON.stringify(claimStatus.json)).not.toContain("side_store_not_imported");
			// 来源卡在冻结那一刻的关系邻域作为只读快照另存了一份（记录里只记状态，不随 claim-status 输出）。
			const statusRecord = (
				claimStatus.json.claims as Array<{
					claimId: string;
					sourceRelationNeighborhoodSnapshotState: string | null;
				}>
			).find((candidate) => candidate.claimId === claim?.claimId);
			expect(statusRecord?.sourceRelationNeighborhoodSnapshotState).toBe("stored");

			// 创始来源随认领导入（后台写账本，不阻塞激活）：取自来源卡，迁移来历记一条「自来源实例认领」。
			let importedCreationOrigin: Record<string, unknown> | null = null;
			for (let attempt = 0; attempt < 40 && !importedCreationOrigin; attempt += 1) {
				const got = await accessor.cli(
					"task",
					"get",
					"--project-path",
					accessor.repository.repositoryPath,
					"--task-id",
					targetTaskId,
				);
				const origin = (got.json.taskCreationOrigin ?? null) as Record<string, unknown> | null;
				if (origin?.creationOriginSource === "imported_from_source_kanban_instance_at_claim")
					importedCreationOrigin = origin;
				else await new Promise((resolve) => setTimeout(resolve, 500));
			}
			expect(importedCreationOrigin, "认领来的卡应导入来源卡的创始来源").not.toBeNull();
			expect(importedCreationOrigin?.recordState).toBe("recorded");
			expect(importedCreationOrigin?.migrationHistory).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						migrationKind: "claimed_from_other_kanban_instance",
						sourceKanbanBoardCard: expect.objectContaining({
							owningPersistentKanbanInstanceId: owningInstanceId,
							workUnitInOwningKanbanInstanceNamespace: expect.objectContaining({ taskId }),
						}),
					}),
				]),
			);

			// 来源卡变为已迁出，拒绝再启动。
			const sourceCard = await readBoardCard(owning, taskId);
			expect(sourceCard?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
				role: "releasing_to_peer_instance",
				phase: "released",
			});
			const restart = await owning.cli(
				"task",
				"start",
				"--project-path",
				owning.repository.repositoryPath,
				"--task-id",
				taskId,
			);
			expect(restart.json.ok).toBe(false);

			// 原样重跑：来源上的卡已迁出，不会再认领一次。
			const again = await accessor.cli(...claimArgs.slice(0, -2));
			const notStarted = again.json.notStarted as Array<{ blockers: Array<{ code: string }> }>;
			expect(notStarted[0]?.blockers.map((blocker) => blocker.code)).toContain(
				"task_already_releasing_or_moved_out",
			);

			// 来访记录里看得出迁走了哪张卡。
			const accessLog = await owning.cli("instance", "access-log");
			expect(JSON.stringify(accessLog.json)).toContain("taskPeerRelease.request");
		});

		it("来源关掉「允许认领」时拒绝，来源卡不设围栏", async () => {
			const [owning, accessor] = await Promise.all([startIsolatedInstance(), startIsolatedInstance()]);
			const created = await owning.cli(
				"task",
				"create",
				"--project-path",
				owning.repository.repositoryPath,
				"--title",
				"不放行的任务",
				"--prompt",
				"开关回归",
				"--start-in-plan-mode",
				"false",
			);
			const taskId = (created.json.task as { id: string }).id;
			await owning.trpcMutation(
				"workspace.ensureWorktree",
				{ taskId, baseRef: "main" },
				SHARED_PROJECT_DIRECTORY_NAME,
			);
			const { owningInstanceId } = await pairWithOperateGrant(owning, accessor);
			await owning.cli("instance", "settings", "--releases-tasks", "false");
			const refused = await accessor.cli(
				"task",
				"claim",
				"--from-instance",
				owningInstanceId,
				"--from-project",
				SHARED_PROJECT_DIRECTORY_NAME,
				"--task-id",
				taskId,
				"--target-project-path",
				accessor.repository.repositoryPath,
				"--wait-seconds",
				"60",
			);
			const refusedClaim = (refused.json.claims as Array<{ phase: string; outcome: { code: string } | null }>)[0];
			expect(refusedClaim?.phase, JSON.stringify(refused.json)).toBe("failed");
			expect(refusedClaim?.outcome?.code).toBe("rejected_by_source");
			expect((await readBoardCard(owning, taskId))?.card.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		});
	},
);
