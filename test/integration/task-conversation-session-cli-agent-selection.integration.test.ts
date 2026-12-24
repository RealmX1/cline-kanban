import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { afterEach, describe, expect, it, type TestContext, vi } from "vitest";
import {
	type RuntimeBoardCard,
	type RuntimeBoardData,
	type RuntimeTaskSessionStartRequest,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../../src/core/api-contract";
import {
	decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../../src/core/kanban-cli-invocation-environment-actor-claims";
import { loadWorkspaceContext, saveWorkspaceState } from "../../src/state/workspace-state";
import {
	createTaskConversationSessionService,
	type TaskConversationSessionServiceDependencies,
} from "../../src/task-conversation-sessions/task-conversation-session-service";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../src/trpc/app-router";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

const requireFromHere = createRequire(import.meta.url);
const TSX_LOADER_IMPORT_SPECIFIER = pathToFileURL(requireFromHere.resolve("tsx")).href;
const CLI_ENTRYPOINT_PATH = resolve(process.cwd(), "src/cli.ts");

const HOST_TASK_ID = "d6948";
const HOST_TASK_CREATED_AT = 1_797_607_710_274;
const CREATOR_NATIVE_SESSION_ID = "01a289f0-ae39-7651-9e17-95fd9253c5e1";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
const cleanupCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
	for (const cleanup of cleanupCallbacks.splice(0).reverse()) {
		await cleanup();
	}
	vi.unstubAllEnvs();
});

interface CliInvocationResult {
	status: number | null;
	stdout: string;
	stderr: string;
	json: Record<string, unknown> | null;
}

async function createIsolatedRealCliHarness(testContext: TestContext) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);

	const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "cli-agent-selection-main" });
	const projectPath = repository.repositoryPath;
	await writeFile(join(projectPath, "README.md"), "侧会话 CLI --agent 真实组合根隔离测试\n");
	repository.commitAllRepositoryFilesAtDate({
		message: "初始化侧会话 CLI 测试仓库",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});

	const card: RuntimeBoardCard = {
		id: HOST_TASK_ID,
		title: "来源 Codex 宿主任务",
		prompt: "验证侧会话显式 Agent 解析",
		baseRef: "main",
		startInPlanMode: false,
		worktreeMode: "inplace",
		taskAgentPermissionMode: "bypass_all_permission_prompts",
		agentId: "codex",
		createdAt: HOST_TASK_CREATED_AT,
		updatedAt: HOST_TASK_CREATED_AT,
	};
	const board: RuntimeBoardData = {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [card] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
	const creatorSummary = runtimeTaskSessionSummarySchema.parse({
		taskId: HOST_TASK_ID,
		state: "running",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		agentId: "codex",
		workspacePath: projectPath,
		pid: 4242,
		startedAt: HOST_TASK_CREATED_AT + 10,
		updatedAt: HOST_TASK_CREATED_AT + 20,
		lastOutputAt: HOST_TASK_CREATED_AT + 20,
		reviewReason: null,
		exitCode: null,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: CREATOR_NATIVE_SESSION_ID,
			transcriptPath: null,
			observedAt: HOST_TASK_CREATED_AT + 15,
		},
	});
	const sessions: Record<string, RuntimeTaskSessionSummary> = {
		[HOST_TASK_ID]: creatorSummary,
	};

	await saveWorkspaceState(projectPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
		board,
		sessions,
	});
	const workspace = await loadWorkspaceContext(projectPath, { autoCreateIfMissing: false });
	const scope = { workspaceId: workspace.workspaceId, workspacePath: projectPath };

	const launchRequests: RuntimeTaskSessionStartRequest[] = [];
	let clock = HOST_TASK_CREATED_AT + 1_000;
	const startSession = vi.fn<TaskConversationSessionServiceDependencies["startSession"]>(
		async (_scope, launchRequest, beforeLaunch) => {
			launchRequests.push(launchRequest);
			await beforeLaunch();
			const createdSummary = runtimeTaskSessionSummarySchema.parse({
				taskId: launchRequest.taskId,
				state: "running",
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
				agentId: launchRequest.agentId,
				workspacePath: projectPath,
				pid: 5151,
				startedAt: clock,
				updatedAt: clock,
				lastOutputAt: clock,
				reviewReason: null,
				exitCode: null,
				taskConversationSessionMetadata: launchRequest.taskConversationSessionMetadata,
			});
			sessions[createdSummary.taskId] = createdSummary;
			clock += 100;
			return { ok: true, summary: createdSummary };
		},
	);

	const service = createTaskConversationSessionService({
		storageRootDirectoryPath: join(fixture.fixtureRootDirectoryPath, "task-conversation-session-operations"),
		now: () => clock,
		readState: async () => ({ board, sessions }),
		startSession,
		resumeSession: async (_scope, target) => ({ ok: true, summary: target }),
		stopResumedSession: async () => ({ cancellationRequested: false, processExitConfirmed: false }),
		enqueueReport: async () => ({ ok: true, injectionLedgerRecordDisposition: "created" }),
		cancelReport: async () => undefined,
		verifyAssistantReportOrigin: async () => ({ status: "verified", nextCursor: null }),
		readHistory: async () => ({ availability: "available", messages: [], nextCursor: null, notice: null }),
		readReportAcceptance: async () => null,
	});

	const runtimeApi: Pick<
		RuntimeTrpcContext["runtimeApi"],
		"previewTaskConversationSession" | "createTaskConversationSession" | "lookupTaskConversationSessionCreation"
	> = {
		previewTaskConversationSession: (workspaceScope, input, evidence) =>
			service.preview(workspaceScope, input, evidence),
		createTaskConversationSession: (workspaceScope, input, evidence) =>
			service.create(workspaceScope, input, evidence),
		lookupTaskConversationSessionCreation: (workspaceScope, input) => service.lookupCreation(workspaceScope, input),
	};
	const observedTrpcUrls: string[] = [];
	const trpcHandler = createHTTPHandler({
		router: runtimeAppRouter,
		createContext: ({ req }) => {
			const rawHeader = req.headers[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME];
			const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
			return {
				requestedWorkspaceId: scope.workspaceId,
				workspaceScope: scope,
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader:
						decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(headerValue),
				},
				runtimeApi,
			} as unknown as RuntimeTrpcContext;
		},
	});

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		if (req.url?.startsWith("/api/trpc/")) {
			const trpcPath = req.url.slice("/api/trpc".length);
			observedTrpcUrls.push(trpcPath);
			req.url = trpcPath;
			trpcHandler(req, res);
			return;
		}
		res.statusCode = 404;
		res.end("not found");
	});
	await new Promise<void>((accept) => server.listen(0, "127.0.0.1", accept));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("隔离测试服务端未能分配本地端口。");
	}
	cleanupCallbacks.push(async () => {
		await service.close();
		server.closeAllConnections();
		await new Promise<void>((accept) => server.close(() => accept()));
	});

	const ambientKanbanEnvCleared: NodeJS.ProcessEnv = {};
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("KANBAN_") || key === "CODEX_THREAD_ID") {
			ambientKanbanEnvCleared[key] = undefined;
		}
	}
	const baseChildEnv = fixture.createIsolatedChildProcessEnvironment({
		...ambientKanbanEnvCleared,
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
		NO_COLOR: undefined,
		FORCE_COLOR: undefined,
		DO_NOT_TRACK: "1",
		KANBAN_RUNTIME_HOST: "127.0.0.1",
		KANBAN_RUNTIME_PORT: String(address.port),
		KANBAN_TASK_ID: HOST_TASK_ID,
		KANBAN_PROJECT_PATH: projectPath,
		KANBAN_TASK_CONVERSATION_SESSION_ID: HOST_TASK_ID,
		CODEX_THREAD_ID: CREATOR_NATIVE_SESSION_ID,
	});

	async function runCli(args: string[]): Promise<CliInvocationResult> {
		const child = children.register(
			spawn(process.execPath, ["--import", TSX_LOADER_IMPORT_SPECIFIER, CLI_ENTRYPOINT_PATH, ...args], {
				cwd: projectPath,
				env: baseChildEnv,
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer | string) => {
			stdout += String(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += String(chunk);
		});
		const closedPromise = once(child, "close").catch(() => undefined);
		await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(
			testContext,
			child,
			{
				waitedForDescription: `real cli (${args.slice(0, 4).join(" ")})`,
				softDeadlineMsExpectedOnUncontendedHost: 8_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 45_000,
			},
			{ describeChildProcessOutputForFailureMessage: () => `${stdout}\n${stderr}` },
		);
		await closedPromise;
		let json: Record<string, unknown> | null = null;
		try {
			const parsed: unknown = JSON.parse(stdout.trim());
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				json = parsed as Record<string, unknown>;
			}
		} catch {
			json = null;
		}
		return { status: child.exitCode, stdout, stderr, json };
	}

	return {
		fixture,
		projectPath,
		launchRequests,
		startSession,
		observedTrpcUrls,
		runCli,
	};
}

describe.skipIf(process.platform === "win32")(
	"真实 CLI 组合根下的侧会话 --agent 解析与预览/创建一致性",
	{ timeout: 120_000 },
	() => {
		it("显式 --agent antigravity 在 fresh 预览、独立 preview/lookup 子命令与实际创建中一致生效，且与等价 --request-file 完全对齐", async (testContext) => {
			const harness = await createIsolatedRealCliHarness(testContext);

			const cliPreview = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"task_collaborator",
				"--context-source",
				"fresh",
				"--agent",
				"antigravity",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"同参数预览对照",
				"--message",
				"只用于预览",
				"--idempotency-key",
				"agent-preview-only",
				"--preview",
			]);
			expect(cliPreview.status, cliPreview.stderr || cliPreview.stdout).toBe(0);
			expect(cliPreview.json).toMatchObject({
				ok: true,
				resolvedSettings: {
					effectiveAgentId: { value: "antigravity", source: "explicit_request" },
					startInPlanMode: { value: false, source: "explicit_request" },
					roleReadOnlyConstraint: { value: false, source: "session_role_constraint" },
				},
			});
			expect(harness.startSession).not.toHaveBeenCalled();

			const previewSubcommand = await harness.runCli([
				"task",
				"conversation-session",
				"preview",
				"--role",
				"task_collaborator",
				"--context-source",
				"fresh",
				"--agent",
				"antigravity",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"同参数预览对照",
				"--message",
				"只用于预览",
				"--idempotency-key",
				"agent-preview-only",
			]);
			expect(previewSubcommand.status, previewSubcommand.stderr || previewSubcommand.stdout).toBe(0);
			expect(previewSubcommand.json).toEqual(cliPreview.json);
			expect(harness.startSession).not.toHaveBeenCalled();

			const requestFilePath = join(harness.fixture.fixtureRootDirectoryPath, "fresh-antigravity-request.json");
			await writeFile(
				requestFilePath,
				JSON.stringify({
					taskId: HOST_TASK_ID,
					expectedTaskIncarnationCreatedAtEpochMs: HOST_TASK_CREATED_AT,
					sessionRole: "task_collaborator",
					contextSource: "fresh",
					agentId: "antigravity",
					startInPlanMode: false,
					creationReason: "同参数预览对照",
					initialMessage: "只用于预览",
					idempotencyKey: "agent-request-file-create",
				}),
			);

			const filePreview = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--request-file",
				requestFilePath,
				"--preview",
			]);
			expect(filePreview.status, filePreview.stderr || filePreview.stdout).toBe(0);
			expect(filePreview.json).toEqual(cliPreview.json);
			expect(harness.startSession).not.toHaveBeenCalled();

			// --request-file 与 --agent 混用必须被子命令拦截，而不能被根命令静默吞掉 --agent。
			const mixedFileAndAgentFlag = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--request-file",
				requestFilePath,
				"--agent",
				"antigravity",
				"--preview",
			]);
			expect(mixedFileAndAgentFlag.status).toBe(1);
			expect(mixedFileAndAgentFlag.json).toMatchObject({
				ok: false,
				error: expect.stringContaining("--request-file 不能与另一份创建正文或启动设置混用"),
			});
			expect(harness.startSession).not.toHaveBeenCalled();

			// 实际创建：CLI --agent 与 --request-file 都真正以 antigravity 启动，绝不静默退回 codex。
			const cliCreate = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"task_collaborator",
				"--context-source",
				"fresh",
				"--agent",
				"antigravity",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"CLI 显式创建 Antigravity 协作会话",
				"--message",
				"执行独立核查",
				"--idempotency-key",
				"agent-cli-create",
			]);
			expect(cliCreate.status, cliCreate.stderr || cliCreate.stdout).toBe(0);
			expect(cliCreate.json).toMatchObject({
				ok: true,
				resolvedSettings: {
					effectiveAgentId: { value: "antigravity", source: "explicit_request" },
					startInPlanMode: { value: false, source: "explicit_request" },
				},
			});
			expect(harness.launchRequests).toHaveLength(1);
			expect(harness.launchRequests[0]).toMatchObject({
				agentId: "antigravity",
				startInPlanMode: false,
				prompt: "执行独立核查",
			});

			const fileCreate = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--request-file",
				requestFilePath,
			]);
			expect(fileCreate.status, fileCreate.stderr || fileCreate.stdout).toBe(0);
			expect(fileCreate.json).toMatchObject({
				ok: true,
				resolvedSettings: {
					effectiveAgentId: { value: "antigravity", source: "explicit_request" },
				},
			});
			expect(harness.launchRequests).toHaveLength(2);
			expect(harness.launchRequests[1]).toMatchObject({
				agentId: "antigravity",
				startInPlanMode: false,
				prompt: "只用于预览",
			});

			// lookup 子命令同样收到 --agent antigravity，可按与 --request-file 相同的请求指纹只读查回已创建的会话。
			const cliLookup = await harness.runCli([
				"task",
				"conversation-session",
				"lookup",
				"--task-incarnation",
				String(HOST_TASK_CREATED_AT),
				"--role",
				"task_collaborator",
				"--context-source",
				"fresh",
				"--agent",
				"antigravity",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"同参数预览对照",
				"--message",
				"只用于预览",
				"--idempotency-key",
				"agent-request-file-create",
			]);
			expect(cliLookup.status, cliLookup.stderr || cliLookup.stdout).toBe(0);
			expect(cliLookup.json).toMatchObject({
				ok: true,
				found: true,
				summary: {
					agentId: "antigravity",
				},
			});
			expect(harness.launchRequests).toHaveLength(2);
		});

		it("省略 --agent 时沿用创建者 Codex；跨 Agent 复刻与不支持的 by_the_way 角色在预览和创建均明确拒绝", async (testContext) => {
			const harness = await createIsolatedRealCliHarness(testContext);

			// 1) 省略 --agent：预览与创建沿用创建者 codex（creator_session_agent）。
			const omittedPreview = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"task_collaborator",
				"--context-source",
				"fresh",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"省略 Agent 对照",
				"--message",
				"默认沿用创建者",
				"--idempotency-key",
				"omitted-agent-create",
				"--preview",
			]);
			expect(omittedPreview.status, omittedPreview.stderr || omittedPreview.stdout).toBe(0);
			expect(omittedPreview.json).toMatchObject({
				ok: true,
				resolvedSettings: {
					effectiveAgentId: { value: "codex", source: "creator_session_agent" },
				},
			});
			expect(harness.startSession).not.toHaveBeenCalled();

			const omittedCreate = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"task_collaborator",
				"--context-source",
				"fresh",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"省略 Agent 对照",
				"--message",
				"默认沿用创建者",
				"--idempotency-key",
				"omitted-agent-create",
			]);
			expect(omittedCreate.status, omittedCreate.stderr || omittedCreate.stdout).toBe(0);
			expect(omittedCreate.json).toMatchObject({
				ok: true,
				resolvedSettings: {
					effectiveAgentId: { value: "codex", source: "creator_session_agent" },
				},
			});
			expect(harness.launchRequests).toHaveLength(1);
			expect(harness.launchRequests[0]?.agentId).toBe("codex");

			// 2) 跨 Agent 不兼容：Codex 创建者下未用 fresh（默认 creator）却显式指定 antigravity，预览与创建均拒绝。
			const crossAgentForkPreview = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"task_collaborator",
				"--context-source",
				"creator",
				"--agent",
				"antigravity",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"跨 Agent 复刻拦截",
				"--message",
				"不应回退到 codex",
				"--idempotency-key",
				"cross-agent-fork-rejected",
				"--preview",
			]);
			expect(crossAgentForkPreview.status).toBe(1);
			expect(crossAgentForkPreview.json).toMatchObject({
				ok: false,
				resolvedSettings: null,
				error: expect.stringContaining("所选 Agent 与来源会话不同，无法复刻来源会话，请使用全新上下文"),
			});

			const crossAgentForkCreate = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"task_collaborator",
				"--context-source",
				"creator",
				"--agent",
				"antigravity",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"跨 Agent 复刻拦截",
				"--message",
				"不应回退到 codex",
				"--idempotency-key",
				"cross-agent-fork-rejected",
			]);
			expect(crossAgentForkCreate.status).toBe(1);
			expect(crossAgentForkCreate.json).toMatchObject({
				ok: false,
				error: expect.stringContaining("所选 Agent 与来源会话不同，无法复刻来源会话，请使用全新上下文"),
			});

			// 3) 只读 by_the_way 角色约束：--agent antigravity 与等价 --request-file 均拒绝，不再因吞参误放行。
			const btwRequestFilePath = join(harness.fixture.fixtureRootDirectoryPath, "btw-antigravity-request.json");
			await writeFile(
				btwRequestFilePath,
				JSON.stringify({
					taskId: HOST_TASK_ID,
					sessionRole: "by_the_way",
					contextSource: "fresh",
					agentId: "antigravity",
					startInPlanMode: false,
					creationReason: "只读角色拦截对照",
					initialMessage: "不应放行",
					idempotencyKey: "btw-antigravity-rejected",
				}),
			);
			for (const args of [
				[
					"task",
					"conversation-session",
					"create",
					"--role",
					"by_the_way",
					"--context-source",
					"fresh",
					"--agent",
					"antigravity",
					"--start-in-plan-mode",
					"false",
					"--reason",
					"只读角色拦截对照",
					"--message",
					"不应放行",
					"--idempotency-key",
					"btw-antigravity-rejected",
					"--preview",
				],
				[
					"task",
					"conversation-session",
					"create",
					"--role",
					"by_the_way",
					"--context-source",
					"fresh",
					"--agent",
					"antigravity",
					"--start-in-plan-mode",
					"false",
					"--reason",
					"只读角色拦截对照",
					"--message",
					"不应放行",
					"--idempotency-key",
					"btw-antigravity-rejected",
				],
				["task", "conversation-session", "create", "--request-file", btwRequestFilePath, "--preview"],
				["task", "conversation-session", "create", "--request-file", btwRequestFilePath],
			]) {
				const rejected = await harness.runCli(args);
				expect(rejected.status, JSON.stringify(args)).toBe(1);
				expect(rejected.json, JSON.stringify(args)).toMatchObject({
					ok: false,
					error: expect.stringContaining("所选 Agent 不支持只读 By the way"),
				});
			}
			// 所有被拒绝的调用均未触发额外启动。
			expect(harness.launchRequests).toHaveLength(1);

			// 4) 省略 --agent 的 by_the_way 仍沿用创建者 codex 并允许预览和创建。
			const btwCodexPreview = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"by_the_way",
				"--context-source",
				"fresh",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"沿用 Codex 只读旁问",
				"--message",
				"只读核查",
				"--idempotency-key",
				"btw-codex-allowed",
				"--preview",
			]);
			expect(btwCodexPreview.status, btwCodexPreview.stderr || btwCodexPreview.stdout).toBe(0);
			expect(btwCodexPreview.json).toMatchObject({
				ok: true,
				resolvedSettings: {
					effectiveAgentId: { value: "codex", source: "creator_session_agent" },
					roleReadOnlyConstraint: { value: true, source: "session_role_constraint" },
				},
			});

			const btwCodexCreate = await harness.runCli([
				"task",
				"conversation-session",
				"create",
				"--role",
				"by_the_way",
				"--context-source",
				"fresh",
				"--start-in-plan-mode",
				"false",
				"--reason",
				"沿用 Codex 只读旁问",
				"--message",
				"只读核查",
				"--idempotency-key",
				"btw-codex-allowed",
			]);
			expect(btwCodexCreate.status, btwCodexCreate.stderr || btwCodexCreate.stdout).toBe(0);
			expect(harness.launchRequests).toHaveLength(2);
			expect(harness.launchRequests[1]).toMatchObject({
				agentId: "codex",
				taskConversationSessionMetadata: {
					taskConversationSessionRole: "by_the_way",
				},
			});
		});

		it("跨设备配置分诊与承接收到 --key，进入配置类型校验", async (testContext) => {
			const harness = await createIsolatedRealCliHarness(testContext);
			const options = ["--repo", ".", "--requirement", "invalid", "--key", "test-gap"];
			for (const args of [
				["configuration-triage", ...options],
				["configuration-accept", ...options, "--owner", "test", "--evidence", "test", "--next-check", "test"],
			]) {
				const result = await harness.runCli(["cross-device-sync", ...args]);
				expect(result.status).toBe(1);
				expect(result.json, result.stderr).toMatchObject({ ok: false, error: "未知配置要求" });
			}
		});

		it("保留根命令遗留 --agent 兼容行为，且不破坏 task 子命令的后置 --instance/--project 解析", async (testContext) => {
			const harness = await createIsolatedRealCliHarness(testContext);

			const legacyRootHelp = await harness.runCli(["--agent", "legacy-alias-value", "--help"]);
			expect(legacyRootHelp.status).toBe(0);
			expect(legacyRootHelp.stderr).toBe("");
			expect(legacyRootHelp.stdout).toContain("--port");
			expect(legacyRootHelp.stdout).not.toContain("--agent");

			// `task list --instance ... --project ...` 将 task 级选项放在子命令之后：
			// 若根命令的 enablePositionalOptions 误遗传给 task，此处会被 Commander 报 unknown option '--instance'；
			// 正确行为是 task 正常解析并进入 peerInstanceAccess.listPairedPeers 查找对端实例。
			const postSubcommandInstance = await harness.runCli([
				"task",
				"list",
				"--instance",
				"missing-peer",
				"--project",
				"remote-project",
			]);
			expect(postSubcommandInstance.status).toBe(1);
			expect(postSubcommandInstance.stderr).not.toContain("unknown option");
			expect(
				harness.observedTrpcUrls.some((url) => url.includes("peerInstanceAccess.listPairedPeers")),
				JSON.stringify(harness.observedTrpcUrls),
			).toBe(true);
			expect(postSubcommandInstance.json).toMatchObject({
				ok: false,
				error: expect.stringContaining("missing-peer"),
			});
		});
	},
);
