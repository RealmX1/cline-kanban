import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maybeFormatPeerInstanceDeleteUnsupportedError } from "../../../src/commands/task";
import { stripRuntimeOnlyTaskSessionSummaryFieldsDeeply } from "../../../src/core/browser-task-session-summary-projection";
import type {
	PeerKanbanInstanceAccessorPrincipal,
	PeerKanbanInstanceAccessPermissionLevel,
} from "../../../src/core/peer-kanban-instance-access-contract";
import {
	decidePeerKanbanInstanceIngressProcedureAccess,
	isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId,
	PEER_KANBAN_INSTANCE_INGRESS_HANDSHAKE_PROCEDURE_PATH,
	PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS,
	resolvePeerKanbanInstanceIngressProcedureClassification,
} from "../../../src/core/peer-kanban-instance-ingress-procedure-classification";
import { digest } from "../../../src/cross-device-sync/public-first";
import { PublicMainConfirmations } from "../../../src/cross-device-sync/publication-approval";
import { issuePeerKanbanInstanceAccessGrant } from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	flushPeerKanbanInstanceIngressAccessLog,
	readRecentPeerKanbanInstanceIngressAccessLogEntries,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import { authenticatePeerKanbanInstanceIngressRequest } from "../../../src/server/peer-kanban-instance-ingress-server";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { getTaskWorktreePath } from "../../../src/workspace/task-worktree";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { createTempDir } from "../../utilities/temp-dir";

it("可视化查询只需 read，所有跨实例权限档都禁止发布与发起自动预览", () => {
	for (const permission of ["read", "operate", "act_as_user"] as const) {
		for (const method of ["list", "listRevisions", "preparePreview"]) {
			const path = `taskVisualizationArtifacts.${method}`;
			expect(decidePeerKanbanInstanceIngressProcedureAccess(permission, path).allowed).toBe(true);
			expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(path)).toBe(true);
		}
		for (const method of ["publish", "requestPreview"]) {
			const path = `taskVisualizationArtifacts.${method}`;
			expect(decidePeerKanbanInstanceIngressProcedureAccess(permission, path).allowed).toBe(false);
			expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(path)).toBe(false);
		}
	}
});

const procedurePaths = Object.keys(
	(runtimeAppRouter as unknown as { _def: { procedures: Record<string, unknown> } })._def.procedures,
);

function principal(
	permissionLevel: PeerKanbanInstanceAccessPermissionLevel,
	overrides: Partial<PeerKanbanInstanceAccessorPrincipal> = {},
): PeerKanbanInstanceAccessorPrincipal {
	return {
		grantId: "grant-under-test",
		permissionLevel,
		accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
		accessorDisplayName: "来访实例",
		...overrides,
	};
}

// 上下文里不放任何服务：被守卫拒绝的调用根本到不了 handler；放行的调用在这里只验证「不是被守卫拒的」。
function contextFor(peerPrincipal: PeerKanbanInstanceAccessorPrincipal | null): RuntimeTrpcContext {
	return {
		requestedWorkspaceId: null,
		workspaceScope: null,
		peerKanbanInstanceAccessorPrincipal: peerPrincipal,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
		},
	} as unknown as RuntimeTrpcContext;
}

async function callProcedure(context: RuntimeTrpcContext, procedurePath: string, input?: unknown): Promise<unknown> {
	let target: unknown = runtimeAppRouter.createCaller(context);
	for (const segment of procedurePath.split(".")) target = (target as Record<string, unknown>)[segment];
	return await (target as (input?: unknown) => Promise<unknown>)(input);
}

async function rejectionCodeOf(call: Promise<unknown>): Promise<string> {
	try {
		await call;
		return "resolved";
	} catch (error) {
		return error instanceof TRPCError ? error.code : "non_trpc_error";
	}
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("公开主线的待审明细与决定", () => {
	const decision = { id: "8fdb3f51-4427-40a9-8a0a-720c2d213412", approval: "1".repeat(64), approved: true };
	const scope = {
		taskId: "abcde",
		base: "2".repeat(40),
		candidate: "3".repeat(40),
		approval: decision.approval,
		gitDirectoryHash: "4".repeat(64),
	};
	const waiting = { key: "e5b16576-6a64-4f1f-a1ae-9daf6577ad9f", received: false };
	const peerOrigin = {
		originPersistentKanbanInstanceId: "aaaaaaaaaaaa",
		originKanbanInstanceDisplayName: "来访实例",
		peerKanbanInstanceAccessGrantId: "grant-under-test",
		actorAsResolvedByOriginKanbanInstance: {
			kanbanActorKind:
				"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
		},
	};
	const workspace = { workspaceId: "ws-1", workspacePath: "/fake/repo" };
	let fixture: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>;
	beforeEach(() => {
		fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv(
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
			join(fixture.fixtureRootDirectoryPath, "ledger"),
		);
	});
	afterEach(async () => {
		await flushPeerKanbanInstanceIngressAccessLog();
		fixture.cleanup();
	});

	function withApprovals(peer: PeerKanbanInstanceAccessorPrincipal | null) {
		const context = contextFor(peer);
		context.requestedWorkspaceId = workspace.workspaceId;
		context.workspaceScope = workspace;
		const service = new PublicMainConfirmations();
		context.publicMainConfirmations = service;
		context.broadcastPublicMainConfirmations = vi.fn();
		return { context, service };
	}

	async function prepareTaskWorktree(context: RuntimeTrpcContext) {
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		await writeFile(join(repo.repositoryPath, "file"), "content");
		repo.commitAllRepositoryFilesAtDate({ message: "initial", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
		context.workspaceScope = { ...workspace, workspacePath: repo.repositoryPath };
		const cwd = getTaskWorktreePath(repo.repositoryPath, scope.taskId);
		await mkdir(dirname(cwd), { recursive: true });
		repo.createLinkedWorktree({
			branchName: "work",
			worktreeDirectoryName: "repo",
			isolatedWorktreeParentDirectoryPath: dirname(cwd),
		});
		const gitDirectoryHash = digest(
			repo.runGit(["rev-parse", "--absolute-git-dir"], { workingDirectoryPath: cwd }).stdout.trim(),
		);
		const read = vi.fn().mockResolvedValue({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: {
				taskCard: { id: scope.taskId, worktreeMode: "branch" },
				boardColumnIdContainingTaskCard: "in_progress",
			},
		});
		context.taskCardActionApi = { ...context.taskCardActionApi, readTaskCardWithBoardColumn: read };
		return { cwd, read, input: { ...scope, gitDirectoryHash } };
	}

	it("默认免确认仍在推送前核实所属任务，通知刷新不能写入任意提交", async () => {
		const { context } = withApprovals(null);
		const { cwd, input, read } = await prepareTaskWorktree(context);
		const caller = runtimeAppRouter.createCaller(context).workspace;
		const binding = { taskId: input.taskId, gitDirectoryHash: input.gitDirectoryHash };
		const invoke = () => caller.checkPublicMainTask(binding);
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		const env: Record<string, string> = {
			KANBAN_TASK_ID: scope.taskId,
			KANBAN_HOOK_WORKSPACE_ID: workspace.workspaceId,
		};
		context.kanbanRequestOriginActorEvidence.decodedCliActorClaimsRequestHeader = {
			cliActorClaimsRequestHeaderStatus: "present",
			claims: {
				claimedEnvironmentVariableValuesByName: env,
				invokingProcessWorkingDirectory: cwd,
				invokingKanbanCliCodeVersion: "test",
			},
		};
		expect(await invoke()).toBe(true);
		expect(context.broadcastPublicMainConfirmations).not.toHaveBeenCalled();
		expect(await caller.checkPublicMainTask({ ...binding, refresh: true })).toBe(true);
		expect(context.broadcastPublicMainConfirmations).toHaveBeenCalledOnce();
		// 存量未注入 KANBAN_HOOK_WORKSPACE_ID 的会话凭匹配的绝对 KANBAN_PROJECT_PATH 可通过，缺失、相对路径或双声明冲突均拒绝。
		delete env.KANBAN_HOOK_WORKSPACE_ID;
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_PROJECT_PATH = ".";
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_PROJECT_PATH = "/nonexistent/other-workspace";
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_PROJECT_PATH = context.workspaceScope?.workspacePath ?? "";
		expect(await invoke()).toBe(true);
		// 仅带 KANBAN_PROJECT_PATH 而缺 KANBAN_TASK_ID 时必须拒绝，不回退到当前目录。
		delete env.KANBAN_TASK_ID;
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_TASK_ID = scope.taskId;
		// 双项目声明冲突：工作区 ID 错配或项目路径错配均拒绝。
		env.KANBAN_HOOK_WORKSPACE_ID = "other-workspace";
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_HOOK_WORKSPACE_ID = workspace.workspaceId;
		env.KANBAN_PROJECT_PATH = "/nonexistent/other-workspace";
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		delete env.KANBAN_PROJECT_PATH;
		env.KANBAN_TASK_ID = "other";
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_TASK_ID = scope.taskId;
		read.mockResolvedValueOnce({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: {
				taskCard: { id: scope.taskId, worktreeMode: "branch", baseRef: "release" },
				boardColumnIdContainingTaskCard: "in_progress",
			},
		});
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
	});

	it("真实的列表 POST 兼容旧版空体与不参选页面的 JSON，保留校验并向选页传递活动与中止信号", async () => {
		const { context, service } = withApprovals(principal("act_as_user"));
		context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin = peerOrigin;
		const read = vi.spyOn(service, "listForPage");
		const call = (body: string, procedure = "listPublicMainConfirmations") => {
			const req = new Request(`http://localhost/api/trpc/workspace.${procedure}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			});
			return fetchRequestHandler({
				router: runtimeAppRouter,
				endpoint: "/api/trpc",
				req,
				createContext: () => ({ ...context, emptyHttpPost: body.length === 0 }),
			});
		};
		expect((await call("")).status).toBe(403);
		expect(read).not.toHaveBeenCalled();
		context.peerVerifiedPublicMainBrowser = true;
		expect((await call("")).status).toBe(200);
		expect((await call("{}")).status).toBe(200);
		expect((await call("{")).status).toBe(400);
		expect((await call("", "decidePublicMainConfirmation")).status).toBe(400);
		const page = { pageId: decision.id, interactionAgeMs: 57 };
		expect((await call(JSON.stringify({ ...page, interactionAgeMs: -1 }))).status).toBe(400);
		expect((await call(JSON.stringify(page))).status).toBe(200);
		expect(read).toHaveBeenCalledTimes(3);
		expect(read).toHaveBeenLastCalledWith(workspace.workspaceId, page, expect.any(AbortSignal));
	});

	it.each([
		{ path: "workspace.listPublicMainConfirmations", input: undefined },
		{ path: "workspace.decidePublicMainConfirmation", input: decision },
	])("$path 同时要求已配对的最高档权限、原始网页身份和专用会话验证", async ({ path, input }) => {
		const { context, service } = withApprovals(principal("act_as_user"));
		const visible = {
			id: decision.id,
			taskId: scope.taskId,
			base: scope.base,
			candidate: scope.candidate,
			approval: scope.approval,
			target: "https://example.com/project.git",
			count: 1,
			createdAt: 1,
			commits: [{ sha: scope.candidate, author: "Tester", title: "example" }],
		};
		const internal = { ...visible, gitDirectoryHash: scope.gitDirectoryHash };
		const list = vi.spyOn(service, "list").mockReturnValue([internal]);
		const decide = vi.spyOn(service, "decide").mockResolvedValue(true);
		const invoke = () => callProcedure(context, path, input);
		context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin = peerOrigin;
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		context.peerVerifiedPublicMainBrowser = true;
		for (const level of ["read", "operate"] as const) {
			context.peerKanbanInstanceAccessorPrincipal = principal(level);
			expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		}
		context.peerKanbanInstanceAccessorPrincipal = principal("act_as_user", { grantId: "other" });
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		context.peerKanbanInstanceAccessorPrincipal = principal("act_as_user");
		context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin = {
			...peerOrigin,
			actorAsResolvedByOriginKanbanInstance: null,
		};
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		expect(list).not.toHaveBeenCalled();
		expect(decide).not.toHaveBeenCalled();
		context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin = peerOrigin;
		expect(await invoke()).toEqual(input ? true : [visible]);
		if (input) expect(decide).toHaveBeenCalledWith(workspace.workspaceId, decision.id, decision.approval, true);
		else expect(list).toHaveBeenCalledWith(workspace.workspaceId);

		context.peerKanbanInstanceAccessorPrincipal = null;
		delete context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin;
		context.kanbanRequestOriginActorEvidence.webUiPageLoadRequestOriginNonceVerificationStatus = "verified";
		context.hasBrowserRequestOriginHeaders = true;
		context.hasTrustedBrowserOriginForQuotaControlPlane = true;
		context.webUiPageLoadRequestOriginNonceBrowserSessionBound = true;
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		context.hasVerifiedBrowserUiSessionCookie = true;
		expect(await invoke()).toEqual(input ? true : [visible]);
	});

	it("本机 CLI 的任务或项目声明冲突时不回退到当前目录，等待时传递中断信号和签收值", async () => {
		const { context, service } = withApprovals(null);
		const { input, cwd } = await prepareTaskWorktree(context);
		const request = vi.spyOn(service, "request").mockResolvedValue(waiting.key);
		const wait = vi.spyOn(service, "wait").mockResolvedValue(false);
		const signal = new AbortController().signal;
		const caller = runtimeAppRouter.createCaller(context, { signal }).workspace;
		const invoke = () => caller.requestPublicMainConfirmation(input);
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		expect(await rejectionCodeOf(caller.waitForPublicMainConfirmation(waiting))).toBe("FORBIDDEN");
		const env: Record<string, string> = { KANBAN_TASK_ID: scope.taskId };
		context.kanbanRequestOriginActorEvidence.decodedCliActorClaimsRequestHeader = {
			cliActorClaimsRequestHeaderStatus: "present",
			claims: {
				claimedEnvironmentVariableValuesByName: env,
				invokingProcessWorkingDirectory: cwd,
				invokingKanbanCliCodeVersion: "test",
			},
		};
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_HOOK_WORKSPACE_ID = "other";
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_HOOK_WORKSPACE_ID = workspace.workspaceId;
		env.KANBAN_TASK_ID = "other";
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		env.KANBAN_TASK_ID = scope.taskId;
		expect(await rejectionCodeOf(caller.requestPublicMainConfirmation(scope))).toBe("FORBIDDEN");
		context.hasBrowserRequestOriginHeaders = true;
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		expect(await rejectionCodeOf(caller.waitForPublicMainConfirmation(waiting))).toBe("FORBIDDEN");
		expect(request).not.toHaveBeenCalled();
		expect(wait).not.toHaveBeenCalled();
		context.hasBrowserRequestOriginHeaders = false;
		expect(await invoke()).toBe(waiting.key);
		expect(await caller.waitForPublicMainConfirmation(waiting)).toBe(false);
		expect(wait).toHaveBeenCalledWith(workspace.workspaceId, waiting.key, signal, false);
	});

	it("无会话绑定的本机 CLI 必须位于当前项目真实任务的独立工作树", async () => {
		const { context, service } = withApprovals(null);
		const request = vi.spyOn(service, "request").mockResolvedValue(waiting.key);
		const { input, cwd, read } = await prepareTaskWorktree(context);
		read.mockResolvedValueOnce({ taskCardLookupOutcome: "task_card_not_found_on_workspace_board" });
		const claims = {
			claimedEnvironmentVariableValuesByName: {},
			invokingProcessWorkingDirectory: cwd,
			invokingKanbanCliCodeVersion: "test",
		};
		context.kanbanRequestOriginActorEvidence.decodedCliActorClaimsRequestHeader = {
			cliActorClaimsRequestHeaderStatus: "present",
			claims,
		};
		const invoke = () => callProcedure(context, "workspace.requestPublicMainConfirmation", input);
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		expect(read).toHaveBeenCalledWith(context.workspaceScope, { taskId: scope.taskId });
		claims.invokingProcessWorkingDirectory = fixture.isolatedHomeDirectoryPath;
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		expect(request).not.toHaveBeenCalled();
		claims.invokingProcessWorkingDirectory = cwd;
		expect(await invoke()).toBe(waiting.key);
	});
});

describe("对端入口的 procedure 守卫", () => {
	it("分类表里的每一项都对应路由器里真实存在的 procedure", () => {
		for (const path of Object.keys(PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS)) {
			expect(procedurePaths, `分类表登记了不存在的 procedure：${path}`).toContain(path);
		}
	});

	it("持最高档 grant 的来访实例调用任何未登记的 procedure 都被守卫拒绝，包括不走 nonce 基座的那几个", async () => {
		const context = contextFor(principal("act_as_user"));
		const unclassified = procedurePaths.filter(
			(path) => !Object.hasOwn(PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS, path),
		);
		// 表外 procedure 应占绝大多数：这条断言防止有人把守卫改成默认放行后测试仍然空转通过。
		expect(unclassified.length).toBeGreaterThan(150);
		for (const path of unclassified) {
			expect(await rejectionCodeOf(callProcedure(context, path)), path).toBe("FORBIDDEN");
		}
	});

	it.each([
		"runtime.saveConfig",
		"runtime.runCommand",
		"runtime.startShellSession",
		"runtime.openFile",
		"runtime.resetAllState",
		"runtime.requestRuntimeStopTerminatingHostedAgentSessions",
		"runtime.issueKanbanWebUiPageLoadRequestOriginNonce",
		"workspace.requestPublicMainConfirmation",
		"workspace.checkPublicMainTask",
		"workspace.waitForPublicMainConfirmation",
		"workspace.saveState",
		"workspace.runGitSyncAction",
		"workspace.discardGitChanges",
		"projects.add",
		"projects.permanentlyDeleteProjectData",
		"taskCardAction.transferNeverStartedBacklogTaskToProject",
		"hooks.ingest",
		"peerInstanceAccess.issueGrant",
		"peerInstanceAccess.listIngressAccessLog",
		"peerInstanceAccess.setGrantPermissionLevel",
		"peerInstanceAccess.revokeGrant",
		"peerInstanceAccess.pairWithOwningInstance",
		"peerInstanceAccess.setPairedPeerDisplayName",
		"peerInstanceAccess.updatePairedPeerEndpoints",
		"peerInstanceAccess.recheckPairedPeer",
		"peerInstanceAccess.removePairedPeer",
		"peerInstanceAccess.rotateSelfSignedIngressTlsCertificate",
		"peerInstanceAccess.updateLocalInstanceSettings",
		"taskConversationHistoryCache.read",
		"taskConversationHistoryCache.listForWorkspace",
		"taskConversationHistoryCache.clearSession",
	])("实例级管理与高危操作 %s 永不对来访实例开放", (path) => {
		expect(procedurePaths).toContain(path);
		expect(decidePeerKanbanInstanceIngressProcedureAccess("act_as_user", path)).toMatchObject({
			allowed: false,
			reason: "procedure_not_available_to_peer_instances",
		});
	});

	it("跨实例单卡永久删除在 operate 档开放，但拒绝只读档、拒绝整列清空、强制代次核对并记入来访日志", async () => {
		const home = createTempDir("kanban-peer-delete-guard-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const permanentlyDeleteMock = vi.fn().mockResolvedValue({ permanentlyDeletedTaskCards: [] });
		const makeWorkspaceContext = (permissionLevel: PeerKanbanInstanceAccessPermissionLevel): RuntimeTrpcContext =>
			({
				requestedWorkspaceId: "ws-1",
				workspaceScope: { workspaceId: "ws-1", workspacePath: "/fake/repo" },
				peerKanbanInstanceAccessorPrincipal: principal(permissionLevel),
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
				},
				taskCardActionApi: {
					permanentlyDeleteTaskCardsWithFullResourceCleanup: permanentlyDeleteMock,
				},
			}) as unknown as RuntimeTrpcContext;

		expect(
			isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(
				"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
			),
		).toBe(true);

		// 只读档拒绝。
		expect(
			await rejectionCodeOf(
				callProcedure(
					makeWorkspaceContext("read"),
					"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
					{
						expectedTaskIncarnationCreatedAtEpochMsByTaskId: { "task-1": 1000 },
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: ["task-1"],
						},
					},
				),
			),
		).toBe("FORBIDDEN");

		// operate 档尝试整列清空被拒。
		expect(
			await rejectionCodeOf(
				callProcedure(
					makeWorkspaceContext("operate"),
					"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
					{
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "every_task_card_in_board_column",
							selectedBoardColumnId: "backlog",
						},
					},
				),
			),
		).toBe("FORBIDDEN");

		// operate 档按任务 ID 一次删除多张卡被拒（仅开放单卡删除）。
		expect(
			await rejectionCodeOf(
				callProcedure(
					makeWorkspaceContext("operate"),
					"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
					{
						expectedTaskIncarnationCreatedAtEpochMsByTaskId: {
							"task-1": 1764201600000,
							"task-2": 1764201600001,
						},
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: ["task-1", "task-2"],
						},
					},
				),
			),
		).toBe("FORBIDDEN");

		// 非任务会话 ID（__ 开头）在 selectedTaskIds 中同样被入口基座拦截为 FORBIDDEN。
		expect(
			await rejectionCodeOf(
				callProcedure(
					makeWorkspaceContext("operate"),
					"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
					{
						expectedTaskIncarnationCreatedAtEpochMsByTaskId: { __home_terminal__: 1764201600000 },
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: ["__home_terminal__"],
						},
					},
				),
			),
		).toBe("FORBIDDEN");

		// operate 档按任务 ID 删除但缺少代次核对被拒。
		expect(
			await rejectionCodeOf(
				callProcedure(
					makeWorkspaceContext("operate"),
					"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
					{
						permanentlyDeletedTaskCardSelection: {
							permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
							selectedTaskIds: ["task-1"],
						},
					},
				),
			),
		).toBe("BAD_REQUEST");

		// operate 档按任务 ID + 代次核对放行并写入来访审计日志（含 taskId 与 taskIds）。
		await expect(
			callProcedure(
				makeWorkspaceContext("operate"),
				"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
				{
					expectedTaskIncarnationCreatedAtEpochMsByTaskId: { "task-1": 1764201600000 },
					permanentlyDeletedTaskCardSelection: {
						permanentlyDeletedTaskCardSelectionKind: "task_cards_selected_by_task_id",
						selectedTaskIds: ["task-1"],
					},
				},
			),
		).resolves.toEqual({ permanentlyDeletedTaskCards: [] });
		expect(permanentlyDeleteMock).toHaveBeenCalledTimes(1);

		await flushPeerKanbanInstanceIngressAccessLog();
		const entries = await readRecentPeerKanbanInstanceIngressAccessLogEntries({ limit: 10 });
		const succeededDeleteEntry = entries.find(
			(entry) =>
				entry.procedurePath === "taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup" &&
				entry.outcome === "succeeded",
		);
		expect(succeededDeleteEntry).toMatchObject({
			workspaceId: "ws-1",
			taskId: "task-1",
			taskIds: ["task-1"],
			grantedPermissionLevel: "operate",
			outcome: "succeeded",
		});

		// 旧版 v1 所属实例未暴露跨实例删除 procedure 时，CLI 应给出升级所属实例的明确提示；
		// 权限档位不足等其它 FORBIDDEN 不误判为旧版不兼容。
		const legacyUnsupported = maybeFormatPeerInstanceDeleteUnsupportedError(
			Object.assign(new Error("这个操作不对其他实例开放，请在所属实例上执行。"), {
				data: { code: "FORBIDDEN" },
			}),
			"ws-a",
		);
		expect(legacyUnsupported?.message).toContain("ws-a");
		expect(legacyUnsupported?.message).toContain("升级所属实例");
		expect(
			maybeFormatPeerInstanceDeleteUnsupportedError(
				Object.assign(new Error("所属实例授予的权限档位（read）不足以执行这个操作，需要 operate。"), {
					data: { code: "FORBIDDEN" },
				}),
				"ws-a",
			),
		).toBeNull();
		expect(
			maybeFormatPeerInstanceDeleteUnsupportedError(
				Object.assign(new Error("这个操作不对其他实例开放，请在所属实例上执行。"), {
					data: { code: "BAD_REQUEST" },
				}),
				"ws-a",
			),
		).toBeNull();
		home.cleanup();
	});

	it("登记的 procedure 在档位足够时通过守卫（之后才轮到 workspace 与输入校验）", async () => {
		const context = contextFor(principal("read"));
		// 缺 workspace scope / 输入不合法都说明请求已经越过守卫。
		expect(await rejectionCodeOf(callProcedure(context, "runtime.getTaskConversationHistoryPage", {}))).toBe(
			"BAD_REQUEST",
		);
		expect(await rejectionCodeOf(callProcedure(context, "runtime.getTaskConversationHistoryMessageBodies", {}))).toBe(
			"BAD_REQUEST",
		);
		expect(await rejectionCodeOf(callProcedure(context, "taskCardAction.readTaskCardWithBoardColumn", {}))).toBe(
			"BAD_REQUEST",
		);
	});

	it("来访的写操作（含被拒的尝试）记进所属实例的来访记录；读请求不记", async () => {
		const home = createTempDir("kanban-peer-ingress-access-log-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const context = contextFor(principal("read"));
		// 只读档发消息：被守卫拒绝，也要记下这次尝试。
		expect(
			await rejectionCodeOf(callProcedure(context, "runtime.sendTaskChatMessage", { taskId: "abc12", text: "x" })),
		).toBe("FORBIDDEN");
		// 读请求越过守卫后停在输入校验：不记。
		await rejectionCodeOf(callProcedure(context, "runtime.getTaskConversationHistoryPage", {}));
		await flushPeerKanbanInstanceIngressAccessLog();
		const entries = await readRecentPeerKanbanInstanceIngressAccessLogEntries({ limit: 10 });
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			event: "procedure_call",
			procedurePath: "runtime.sendTaskChatMessage",
			taskId: "abc12",
			grantId: "grant-under-test",
			accessorDisplayName: "来访实例",
			grantedPermissionLevel: "read",
			outcome: "failed",
			failureCode: "FORBIDDEN",
		});
		home.cleanup();
	});

	it("握手完成前只放行握手本身", async () => {
		const unbound = contextFor(principal("act_as_user", { accessorPersistentKanbanInstanceId: null }));
		expect(await rejectionCodeOf(callProcedure(unbound, "runtime.getTaskConversationHistoryPage", {}))).toBe(
			"FORBIDDEN",
		);
		// 握手自身越过守卫，停在输入校验。
		expect(
			await rejectionCodeOf(callProcedure(unbound, PEER_KANBAN_INSTANCE_INGRESS_HANDSHAKE_PROCEDURE_PATH, {})),
		).toBe("BAD_REQUEST");
	});

	it("本机请求不受守卫影响，但不能在主端口上发起握手", async () => {
		const local = contextFor(null);
		expect(await rejectionCodeOf(callProcedure(local, "runtime.getTaskConversationHistoryPage", {}))).toBe(
			"BAD_REQUEST",
		);
		expect(
			await rejectionCodeOf(
				callProcedure(local, PEER_KANBAN_INSTANCE_INGRESS_HANDSHAKE_PROCEDURE_PATH, {
					accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
					accessorDisplayName: "来访实例",
					accessorPeerProtocolVersion: 1,
					accessorKanbanRuntimeCodeVersion: "0.0.0",
				}),
			),
		).toBe("BAD_REQUEST");
	});

	it("实例级只读 procedure 不接受带限定项目 ID 的浏览器转发", () => {
		for (const path of [
			"taskTopicsPeer.readLocal",
			"taskTopicsPeer.readSnapshot",
			"taskTopicsPeer.correct",
			"deviceUsagePeer.readLocal",
			"deviceUsagePeer.checkClaudeActivity",
			"deviceUsage.getOverview",
		])
			expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(path)).toBe(false);
		expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId("projects.list")).toBe(false);
		expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId("workspace.getState")).toBe(true);
		expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId("runtime.saveConfig")).toBe(false);
		expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId("toString")).toBe(false);
	});

	it("跨实例认领的迁出接口只给来访实例的 runtime 作业直接调用，聚合方永不转发；本机的认领接口不对来访实例开放", () => {
		for (const procedurePath of [
			"taskPeerRelease.preview",
			"taskPeerRelease.getStatus",
			"taskPeerRelease.request",
			"taskPeerRelease.readMaterialBlob",
			"taskPeerRelease.commit",
			"taskPeerRelease.acknowledge",
			"taskPeerRelease.cancel",
		]) {
			expect(resolvePeerKanbanInstanceIngressProcedureClassification(procedurePath)?.scope).toBe(
				"peer_runtime_direct",
			);
			expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(procedurePath)).toBe(false);
		}
		expect(
			resolvePeerKanbanInstanceIngressProcedureClassification("taskPeerRelease.request")?.minimumPermissionLevel,
		).toBe("operate");
		for (const procedurePath of [
			"taskPeerRelease.cancelAsOwningUser",
			"peerTaskClaim.start",
			"peerTaskClaim.preview",
			"peerTaskClaim.discard",
		])
			expect(resolvePeerKanbanInstanceIngressProcedureClassification(procedurePath)).toBeNull();
	});

	it("主会话交接的只读与操作 procedure 按档位开放，显式重建恢复入口继续默认拒绝", () => {
		expect(
			resolvePeerKanbanInstanceIngressProcedureClassification("runtime.prepareTaskMainSessionHandover"),
		).toMatchObject({ scope: "workspace", minimumPermissionLevel: "read" });
		expect(
			resolvePeerKanbanInstanceIngressProcedureClassification("runtime.getTaskMainSessionHandoverStatus"),
		).toMatchObject({ scope: "workspace", minimumPermissionLevel: "read" });
		for (const opPath of [
			"runtime.requestTaskMainSessionHandover",
			"runtime.cancelTaskMainSessionHandover",
			"runtime.retryTaskMainSessionHandover",
		]) {
			expect(resolvePeerKanbanInstanceIngressProcedureClassification(opPath)).toMatchObject({
				scope: "workspace",
				minimumPermissionLevel: "operate",
			});
			expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(opPath)).toBe(true);
		}
		for (const recoveryPath of [
			"runtime.recoverTaskMainSessionHandoverWithNewAgentSession",
			"runtime.recoverTaskMainSessionHandoverWithNewCodexSession",
		]) {
			expect(resolvePeerKanbanInstanceIngressProcedureClassification(recoveryPath)).toBeNull();
			expect(decidePeerKanbanInstanceIngressProcedureAccess("act_as_user", recoveryPath)).toMatchObject({
				allowed: false,
				reason: "procedure_not_available_to_peer_instances",
			});
		}
	});

	it("已验证的视同本人网页可中断已确认的交接，拒绝缺证、错配和低权限", async () => {
		const context = contextFor(principal("act_as_user"));
		context.requestedWorkspaceId = "ws-1";
		context.workspaceScope = { workspaceId: "ws-1", workspacePath: "/repo" };
		const interrupt = vi.fn().mockResolvedValue({ record: null });
		const request = vi.fn().mockResolvedValue({ record: null });
		context.taskMainSessionHandoverApi = {
			interrupt,
			request,
		} as unknown as RuntimeTrpcContext["taskMainSessionHandoverApi"];
		const local = { ...context, peerKanbanInstanceAccessorPrincipal: null };
		expect(
			await rejectionCodeOf(
				callProcedure(local, "runtime.sendTaskChatMessage", {
					taskId: "task-1",
					text: "不受信的消息",
					source: "task_main_session_handover",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(context, "runtime.cancelTaskMainSessionHandover", {
					taskId: "task-1",
					expectedHandoverId: "original",
					finishInitialPromptWait: true,
				}),
			),
		).toBe("FORBIDDEN");
		const localInput = {
			taskId: "task-1",
			expectedTaskIncarnationCreatedAtEpochMs: 1,
			confirmedInterruptionFingerprints: ["seen"],
		};
		expect(
			await rejectionCodeOf(
				callProcedure(local, "runtime.interruptTaskMainSessionHandover", {
					...localInput,
					expectedHandoverId: "original",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(local, "runtime.requestTaskMainSessionHandover", {
					...localInput,
					expectedMainTaskConversationSessionId: "task-1",
					requestId: "11111111-1111-4111-8111-111111111111",
					destination: { kind: "new_codex_session" },
					busySessionHandoverStrategy: "interrupt_blocking_sessions",
				}),
			),
		).toBe("FORBIDDEN");
		const origin = {
			originPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			originKanbanInstanceDisplayName: "Mac",
			peerKanbanInstanceAccessGrantId: "grant-under-test",
			actorAsResolvedByOriginKanbanInstance: {
				kanbanActorKind:
					"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation" as const,
			},
		};
		context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin = origin;
		const common = {
			taskId: "task-1",
			expectedTaskIncarnationCreatedAtEpochMs: 1,
			confirmedInterruptionFingerprints: ["fingerprint"],
		};
		const invoke = () =>
			callProcedure(context, "runtime.interruptTaskMainSessionHandover", {
				...common,
				expectedHandoverId: "hand-1",
			});
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		context.peerVerifiedHandoverBrowser = true;
		for (const principalValue of [principal("operate"), principal("act_as_user", { grantId: "other" })]) {
			context.peerKanbanInstanceAccessorPrincipal = principalValue;
			expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		}
		context.peerKanbanInstanceAccessorPrincipal = principal("act_as_user");
		context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin = {
			...origin,
			actorAsResolvedByOriginKanbanInstance: null,
		};
		expect(await rejectionCodeOf(invoke())).toBe("FORBIDDEN");
		context.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin = origin;
		await invoke();
		expect(interrupt).toHaveBeenCalledOnce();
		// 对端视同本人只授权已有强制交接，不允许按原题开始。
		expect(
			await rejectionCodeOf(
				callProcedure(context, "runtime.requestTaskMainSessionHandover", {
					...common,
					requestId: "11111111-1111-4111-8111-111111111111",
					expectedMainTaskConversationSessionId: "task-1",
					expectedInitialPromptVersion: "a".repeat(64),
					destination: {
						kind: "new_agent_session",
						agentId: "codex",
						contextInheritanceMode: "fresh_context_with_initial_prompt",
					},
				}),
			),
		).toBe("FORBIDDEN");
		expect(request).not.toHaveBeenCalled();
		await callProcedure(context, "runtime.requestTaskMainSessionHandover", {
			...common,
			requestId: "11111111-1111-4111-8111-111111111111",
			expectedMainTaskConversationSessionId: "task-1",
			destination: { kind: "new_codex_session" },
			busySessionHandoverStrategy: "interrupt_blocking_sessions",
		});
		expect(request.mock.calls[0]?.[1]).toMatchObject({ busySessionHandoverStrategy: "interrupt_blocking_sessions" });
	});
	it("跨实例 requestTaskMainSessionHandover 拒绝自定义提示词/主机路径/强杀策略，并给备注标注来源设备；retry 强制禁强杀", async () => {
		const requestSpy = vi.fn(async (_scope: unknown, _input: unknown, _evidence: unknown) => ({ record: null }));
		const retrySpy = vi.fn(async (_scope: unknown, _input: unknown, _evidence: unknown) => ({ record: null }));
		const peerOrigin = {
			originPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			originKanbanInstanceDisplayName: "Remote-Mac",
			peerKanbanInstanceAccessGrantId: "grant-under-test",
			actorAsResolvedByOriginKanbanInstance: null,
		};
		const peerCtx = {
			requestedWorkspaceId: "ws-1",
			workspaceScope: { workspaceId: "ws-1", workspacePath: "/repo" },
			peerKanbanInstanceAccessorPrincipal: principal("operate"),
			kanbanRequestOriginActorEvidence: {
				decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" as const },
				webUiPageLoadRequestOriginNonceVerificationStatus: "absent" as const,
				peerKanbanInstanceRequestOrigin: peerOrigin,
			},
			taskMainSessionHandoverApi: {
				request: requestSpy,
				retry: retrySpy,
			},
		} as unknown as RuntimeTrpcContext;
		const baseReq = {
			taskId: "task-1",
			expectedMainTaskConversationSessionId: "task-1",
			requestId: "11111111-1111-4111-8111-111111111111",
			destination: { kind: "new_agent_session" as const, agentId: "codex" as const },
		};

		expect(
			await rejectionCodeOf(
				callProcedure(peerCtx, "runtime.requestTaskMainSessionHandover", {
					...baseReq,
					customReportPromptBody: "覆盖默认只读汇报",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(peerCtx, "runtime.requestTaskMainSessionHandover", {
					...baseReq,
					additionalPlanReferencePaths: ["/etc/passwd"],
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(peerCtx, "runtime.requestTaskMainSessionHandover", {
					...baseReq,
					busySessionHandoverStrategy: "interrupt_blocking_sessions",
				}),
			),
		).toBe("FORBIDDEN");
		expect(requestSpy).not.toHaveBeenCalled();

		await callProcedure(peerCtx, "runtime.requestTaskMainSessionHandover", {
			...baseReq,
			userContextNotes: "请切到 Codex",
		});
		expect(requestSpy).toHaveBeenCalledTimes(1);
		const forwardedReq = requestSpy.mock.calls[0]?.[1] as {
			busySessionHandoverStrategy?: string;
			userContextNotes?: string;
		};
		expect(forwardedReq.busySessionHandoverStrategy).toBe("wait_until_ready");
		expect(forwardedReq.userContextNotes).toContain("Remote-Mac");
		expect(forwardedReq.userContextNotes).toContain("请切到 Codex");

		// 单行斜杠开头的补充备注写入 HANDOVER.md，不是终端斜杠命令，同样必须无条件标注来源设备
		await callProcedure(peerCtx, "runtime.requestTaskMainSessionHandover", {
			...baseReq,
			requestId: "22222222-2222-4222-8222-222222222222",
			userContextNotes: "/plan 请直接按既有计划实施",
		});
		expect(requestSpy).toHaveBeenCalledTimes(2);
		const forwardedSlashReq = requestSpy.mock.calls[1]?.[1] as {
			userContextNotes?: string;
		};
		expect(forwardedSlashReq.userContextNotes).toContain("Remote-Mac");
		expect(forwardedSlashReq.userContextNotes).toContain("/plan 请直接按既有计划实施");

		await callProcedure(peerCtx, "runtime.retryTaskMainSessionHandover", { taskId: "task-1" });
		expect(retrySpy).toHaveBeenCalledTimes(1);
		expect(retrySpy.mock.calls[0]?.[1]).toMatchObject({
			taskId: "task-1",
			forbidInterruptBlockingSessions: true,
		});
	});
});

describe("对端入口的出口兜底", () => {
	it("深度剔除仅限本机 runtime 的会话字段，其余结构不变", () => {
		const response = {
			task: { id: "b9965", session: { state: "running", codexNativeSessionControlEndpoint: { socketPath: "/x" } } },
			sessions: [{ agentSessionForkReplayLaunchArguments: { model: "m" }, pid: 1 }],
			untouched: null,
		};
		expect(stripRuntimeOnlyTaskSessionSummaryFieldsDeeply(response)).toEqual({
			task: { id: "b9965", session: { state: "running" } },
			sessions: [{ pid: 1 }],
			untouched: null,
		});
	});
});

describe("对端入口的请求鉴权", () => {
	it("带 Origin 的请求、缺令牌和错令牌都被拒；有效令牌得到取自 grant 的来访身份", async () => {
		const home = createTempDir("kanban-peer-ingress-authentication-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "operate",
		});
		const authorization = `Bearer ${accessToken}`;
		expect(
			await authenticatePeerKanbanInstanceIngressRequest({
				headers: { authorization, origin: "http://127.0.0.1:3484" },
			}),
		).toMatchObject({ authenticated: false, httpStatus: 403 });
		expect(await authenticatePeerKanbanInstanceIngressRequest({ headers: {} })).toMatchObject({
			authenticated: false,
			httpStatus: 401,
		});
		expect(
			await authenticatePeerKanbanInstanceIngressRequest({ headers: { authorization: `${authorization}x` } }),
		).toMatchObject({ authenticated: false, httpStatus: 401 });
		expect(await authenticatePeerKanbanInstanceIngressRequest({ headers: { authorization } })).toEqual({
			authenticated: true,
			principal: {
				grantId: grant.grantId,
				permissionLevel: "operate",
				accessorPersistentKanbanInstanceId: null,
				accessorDisplayName: "M2",
			},
		});
	});
});

describe("本机高危跨实例管理操作的页面加载 Nonce 强校验（B5）", () => {
	function localContext(options: {
		hasBrowserRequestOriginHeaders?: boolean;
		nonceStatus?: "verified" | "unknown" | "absent";
		cliStatus?: "absent" | "present_valid" | "present_malformed";
	}): RuntimeTrpcContext {
		return {
			requestedWorkspaceId: null,
			workspaceScope: null,
			peerKanbanInstanceAccessorPrincipal: null,
			hasBrowserRequestOriginHeaders: options.hasBrowserRequestOriginHeaders ?? false,
			kanbanRequestOriginActorEvidence: {
				decodedCliActorClaimsRequestHeader:
					options.cliStatus === "present_valid"
						? {
								cliActorClaimsRequestHeaderStatus: "present_valid",
								decodedClaims: {
									kanbanTaskId: "83e8f",
									kanbanTaskWorkspaceId: "cline-kanban",
									kanbanTaskConversationSessionId: "83e8f",
								},
							}
						: options.cliStatus === "present_malformed"
							? { cliActorClaimsRequestHeaderStatus: "present_malformed" }
							: { cliActorClaimsRequestHeaderStatus: "absent" },
				webUiPageLoadRequestOriginNonceVerificationStatus: options.nonceStatus ?? "absent",
			},
		} as unknown as RuntimeTrpcContext;
	}

	it("浏览器来源且缺少 Nonce 时，高危控制面写操作一律 FORBIDDEN 拒绝，且不改动持久状态", async () => {
		const home = createTempDir("kanban-peer-nonce-guard-browser-absent-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const { grant } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M4-mini",
			permissionLevel: "read",
		});
		const ctx = localContext({ hasBrowserRequestOriginHeaders: true, nonceStatus: "absent" });
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.issueGrant", {
					accessorDisplayName: "Other",
					permissionLevel: "read",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.setGrantPermissionLevel", {
					grantId: grant.grantId,
					permissionLevel: "act_as_user",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(callProcedure(ctx, "peerInstanceAccess.revokeGrant", { grantId: grant.grantId })),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.updateLocalInstanceSettings", {
					acceptsNewTasksFromPeerInstances: true,
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(callProcedure(ctx, "peerInstanceAccess.removePairedPeer", { instance: "nonexistent" })),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(callProcedure(ctx, "peerInstanceAccess.rotateSelfSignedIngressTlsCertificate")),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.pairWithOwningInstance", {
					ingressBaseUrl: "http://127.0.0.1:9999",
					pairingCode: "invalid",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.updatePairedPeerEndpoints", {
					instance: "nonexistent",
					endpointSelectionMode: "manual",
				}),
			),
		).toBe("FORBIDDEN");
		home.cleanup();
	});

	it("显式传 requireVerifiedWebUiPageLoadNonce=true 但缺 Nonce 时同样 FORBIDDEN", async () => {
		const home = createTempDir("kanban-peer-nonce-guard-explicit-flag-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const ctx = localContext({ hasBrowserRequestOriginHeaders: false, nonceStatus: "absent" });
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.issueGrant", {
					accessorDisplayName: "Other",
					permissionLevel: "read",
					requireVerifiedWebUiPageLoadNonce: true,
				}),
			),
		).toBe("FORBIDDEN");
		home.cleanup();
	});

	it("浏览器来源带过期/未知 Nonce 返回 PRECONDITION_FAILED 供客户端自动重取并重试", async () => {
		const home = createTempDir("kanban-peer-nonce-guard-unknown-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const ctx = localContext({ hasBrowserRequestOriginHeaders: true, nonceStatus: "unknown" });
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.updateLocalInstanceSettings", {
					acceptsNewTasksFromPeerInstances: true,
					requireVerifiedWebUiPageLoadNonce: true,
				}),
			),
		).toBe("PRECONDITION_FAILED");
		home.cleanup();
	});

	it("浏览器来源同时伪造 CLI 声明头时即使带 verified Nonce 也拒绝 FORBIDDEN", async () => {
		const home = createTempDir("kanban-peer-nonce-guard-spoofed-cli-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const ctx = localContext({
			hasBrowserRequestOriginHeaders: true,
			nonceStatus: "verified",
			cliStatus: "present_valid",
		});
		expect(
			await rejectionCodeOf(
				callProcedure(ctx, "peerInstanceAccess.issueGrant", {
					accessorDisplayName: "Other",
					permissionLevel: "read",
					requireVerifiedWebUiPageLoadNonce: true,
				}),
			),
		).toBe("FORBIDDEN");
		home.cleanup();
	});

	it("浏览器来源带 verified Nonce 且无 CLI 头时放行；本机 CLI 无浏览器头且缺 Nonce 时继续兼容放行", async () => {
		const home = createTempDir("kanban-peer-nonce-guard-allowed-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const cliCtx = localContext({ hasBrowserRequestOriginHeaders: false, nonceStatus: "absent" });
		const issuedByCli = (await callProcedure(cliCtx, "peerInstanceAccess.issueGrant", {
			accessorDisplayName: "CLI-Peer",
			permissionLevel: "read",
		})) as { grant: { grantId: string; permissionLevel: string } };
		expect(issuedByCli.grant.permissionLevel).toBe("read");

		const browserCtx = localContext({ hasBrowserRequestOriginHeaders: true, nonceStatus: "verified" });
		const upgradedByBrowser = (await callProcedure(browserCtx, "peerInstanceAccess.setGrantPermissionLevel", {
			grantId: issuedByCli.grant.grantId,
			permissionLevel: "act_as_user",
			requireVerifiedWebUiPageLoadNonce: true,
		})) as { grant: { permissionLevel: string } };
		expect(upgradedByBrowser.grant.permissionLevel).toBe("act_as_user");

		const revokedByBrowser = (await callProcedure(browserCtx, "peerInstanceAccess.revokeGrant", {
			grantId: issuedByCli.grant.grantId,
			requireVerifiedWebUiPageLoadNonce: true,
		})) as { grant: { revokedAtEpochMs: number | null } };
		expect(revokedByBrowser.grant.revokedAtEpochMs).not.toBeNull();
		home.cleanup();
	});

	it("2dfb8 新增的三项对端入口 procedure 遵循最小权限与作用域边界", async () => {
		expect(
			resolvePeerKanbanInstanceIngressProcedureClassification(
				"projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries",
			),
		).toEqual({ minimumPermissionLevel: "read", scope: "instance" });
		expect(
			isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(
				"projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries",
			),
		).toBe(false);

		expect(
			resolvePeerKanbanInstanceIngressProcedureClassification("workUnit.getDirectlyRelatedTaskPreviewPage"),
		).toEqual({ minimumPermissionLevel: "read", scope: "workspace" });
		expect(
			isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId("workUnit.getDirectlyRelatedTaskPreviewPage"),
		).toBe(true);

		expect(resolvePeerKanbanInstanceIngressProcedureClassification("runtime.markTaskNotificationsVisited")).toEqual({
			minimumPermissionLevel: "operate",
			scope: "workspace",
		});
		expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId("runtime.markTaskNotificationsVisited")).toBe(
			true,
		);

		const markVisitedMock = vi.fn().mockResolvedValue({ ok: true });
		const makeContext = (
			permissionLevel: PeerKanbanInstanceAccessPermissionLevel,
			scopeWorkspaceId: string | null,
		): RuntimeTrpcContext =>
			({
				requestedWorkspaceId: scopeWorkspaceId,
				workspaceScope: scopeWorkspaceId ? { workspaceId: scopeWorkspaceId, workspacePath: "/fake/repo" } : null,
				peerKanbanInstanceAccessorPrincipal: principal(permissionLevel),
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
				},
				runtimeApi: {
					markTaskNotificationsVisited: markVisitedMock,
				},
			}) as unknown as RuntimeTrpcContext;

		// read 档拒绝标记已读。
		expect(
			await rejectionCodeOf(
				callProcedure(makeContext("read", "ws-1"), "runtime.markTaskNotificationsVisited", {
					workspaceId: "ws-1",
					taskId: "t1",
				}),
			),
		).toBe("FORBIDDEN");

		// operate 档越界指定别的 workspaceId 时被路由层 BAD_REQUEST 拒绝。
		expect(
			await rejectionCodeOf(
				callProcedure(makeContext("operate", "ws-1"), "runtime.markTaskNotificationsVisited", {
					workspaceId: "ws-other",
					taskId: "t1",
				}),
			),
		).toBe("BAD_REQUEST");

		// operate 档且 workspaceScope 匹配时放行。
		await expect(
			callProcedure(makeContext("operate", "ws-1"), "runtime.markTaskNotificationsVisited", {
				workspaceId: "ws-1",
				taskId: "t1",
			}),
		).resolves.toEqual({ ok: true });
		expect(markVisitedMock).toHaveBeenCalledTimes(1);
	});

	it("跨设备结案前只读 PDV 预检仅在 operate 档开放，PDV 写与脚本执行继续永不开放", async () => {
		for (const pdvReadPath of [
			"deployment.getPostDeployVerificationWorkspaceOverview",
			"deployment.getPostDeployVerificationDeploymentGroup",
			"deployment.getPostDeployVerificationState",
		]) {
			expect(resolvePeerKanbanInstanceIngressProcedureClassification(pdvReadPath)).toEqual({
				minimumPermissionLevel: "operate",
				scope: "workspace",
			});
			expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(pdvReadPath)).toBe(true);
			expect(decidePeerKanbanInstanceIngressProcedureAccess("read", pdvReadPath)).toMatchObject({
				allowed: false,
				reason: "granted_permission_level_insufficient",
				requiredPermissionLevel: "operate",
			});
			expect(decidePeerKanbanInstanceIngressProcedureAccess("operate", pdvReadPath)).toMatchObject({
				allowed: true,
			});
		}

		for (const pdvBlockedPath of [
			"deployment.updateVerificationChecklist",
			"deployment.runPostDeployVerificationItem",
			"deployment.prepareVerificationCompletion",
			"deployment.requestVerificationComplete",
			"deployment.confirmVerificationComplete",
			"deployment.markPostDeployVerificationTaskVerifiedAfterKanbanCliMovedItToDone",
			"deployment.resolveTaskPostDeployVerificationEntryNavigationTargets",
			"deployment.listDeferredNaturalUsageObservationRecords",
			"deployment.listWorkspacesHavingPostDeployVerificationDeploymentGroups",
		]) {
			expect(procedurePaths).toContain(pdvBlockedPath);
			expect(resolvePeerKanbanInstanceIngressProcedureClassification(pdvBlockedPath)).toBeNull();
			expect(decidePeerKanbanInstanceIngressProcedureAccess("act_as_user", pdvBlockedPath)).toMatchObject({
				allowed: false,
				reason: "procedure_not_available_to_peer_instances",
			});
			expect(isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(pdvBlockedPath)).toBe(false);
		}

		const overviewMock = vi.fn().mockResolvedValue({
			activeDeploymentId: null,
			pendingVerificationTaskCount: 0,
			deploymentGroups: [],
		});
		const groupMock = vi.fn().mockResolvedValue({
			status: "not_found",
			deploymentId: "11111111-1111-4111-8111-111111111111",
		});
		const stateMock = vi.fn().mockResolvedValue({
			activeDeploymentId: null,
			deploymentGroups: [],
		});
		const makeDeploymentContext = (permissionLevel: PeerKanbanInstanceAccessPermissionLevel): RuntimeTrpcContext =>
			({
				requestedWorkspaceId: "ws-1",
				workspaceScope: { workspaceId: "ws-1", workspacePath: "/fake/repo" },
				peerKanbanInstanceAccessorPrincipal: principal(permissionLevel),
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
				},
				deploymentApi: {
					getPostDeployVerificationWorkspaceOverview: overviewMock,
					getPostDeployVerificationDeploymentGroup: groupMock,
					getPostDeployVerificationState: stateMock,
				},
			}) as unknown as RuntimeTrpcContext;

		expect(
			await rejectionCodeOf(
				callProcedure(makeDeploymentContext("read"), "deployment.getPostDeployVerificationWorkspaceOverview"),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(makeDeploymentContext("read"), "deployment.getPostDeployVerificationDeploymentGroup", {
					deploymentId: "11111111-1111-4111-8111-111111111111",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await rejectionCodeOf(
				callProcedure(makeDeploymentContext("read"), "deployment.getPostDeployVerificationState", {
					activeOnly: true,
				}),
			),
		).toBe("FORBIDDEN");

		await expect(
			callProcedure(makeDeploymentContext("operate"), "deployment.getPostDeployVerificationWorkspaceOverview"),
		).resolves.toEqual({
			activeDeploymentId: null,
			pendingVerificationTaskCount: 0,
			deploymentGroups: [],
		});
		await expect(
			callProcedure(makeDeploymentContext("operate"), "deployment.getPostDeployVerificationDeploymentGroup", {
				deploymentId: "11111111-1111-4111-8111-111111111111",
			}),
		).resolves.toEqual({
			status: "not_found",
			deploymentId: "11111111-1111-4111-8111-111111111111",
		});
		await expect(
			callProcedure(makeDeploymentContext("operate"), "deployment.getPostDeployVerificationState", {
				activeOnly: true,
			}),
		).resolves.toEqual({
			activeDeploymentId: null,
			deploymentGroups: [],
		});
		expect(overviewMock).toHaveBeenCalledTimes(1);
		expect(groupMock).toHaveBeenCalledTimes(1);
		expect(stateMock).toHaveBeenCalledTimes(1);
	});
});
