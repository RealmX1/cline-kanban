import { TRPCError } from "@trpc/server";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { issuePeerKanbanInstanceAccessGrant } from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	flushPeerKanbanInstanceIngressAccessLog,
	readRecentPeerKanbanInstanceIngressAccessLogEntries,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import { authenticatePeerKanbanInstanceIngressRequest } from "../../../src/server/peer-kanban-instance-ingress-server";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";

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
		"workspace.saveState",
		"workspace.runGitSyncAction",
		"workspace.discardGitChanges",
		"projects.add",
		"projects.permanentlyDeleteProjectData",
		"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup",
		"taskCardAction.transferNeverStartedBacklogTaskToProject",
		"hooks.ingest",
		"peerInstanceAccess.issueGrant",
		"peerInstanceAccess.revokeGrant",
		"peerInstanceAccess.pairWithOwningInstance",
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
