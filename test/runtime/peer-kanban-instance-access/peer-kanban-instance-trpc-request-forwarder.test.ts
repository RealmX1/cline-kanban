import { createServer, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTaskConversationHistoryCacheStore } from "../../../src/agent-session-history/task-conversation-history-cache-store";
import { KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE } from "../../../src/core/kanban-web-ui-page-load-request-origin-nonce";
import {
	OUTBOUND_MESSAGE_ID_HEADER,
	OUTBOUND_MESSAGE_WARNING_HEADER,
} from "../../../src/core/outbound-task-message-headers";
import { decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue } from "../../../src/core/peer-kanban-instance-forwarded-request-origin-actor";
import {
	PEER_HANDOVER_BROWSER_HEADER,
	PEER_PUBLIC_MAIN_BROWSER_HEADER,
} from "../../../src/core/peer-kanban-instance-ingress-procedure-classification";
import { taskCreationOriginSchema } from "../../../src/core/task-creation-origin-contract";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import type { ResolvedKanbanActorWithEventEnvelopeContext } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import type { KanbanWebUiPageLoadRequestOriginNonceVerificationStatus } from "../../../src/inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
import type { TaskCardCreationOnOtherKanbanInstanceConfirmation } from "../../../src/inter-work-unit-relation-ledger/task-card-creation-on-other-kanban-instance-confirmed-event-recording";
import type { PairedPeerKanbanInstanceRecordWithAccessToken } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	createPeerKanbanInstanceLastReadWorkspaceBoardStore,
	type PeerKanbanInstanceLastReadWorkspaceBoardStore,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import {
	forwardTrpcHttpRequestToOwningPeerKanbanInstanceWhenWorkspaceIdIsQualified,
	type PeerKanbanInstanceTrpcRequestForwardingDependencies,
} from "../../../src/server/peer-kanban-instance-trpc-request-forwarder";
import { judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline } from "../../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { createTempDir } from "../../utilities/temp-dir";

const OWNER = "bbbbbbbbbbbb";
const ACCESS_TOKEN = "t".repeat(43);

interface CapturedOwnerRequest {
	method: string;
	url: string;
	headers: IncomingMessage["headers"];
	body: string;
}

const servers: Server[] = [];
afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
});

async function listen(server: Server): Promise<string> {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// 起一个假的所属实例入口和一个挂着转发器的「本机主端口」，用真实 HTTP 走完整条转发链路。
async function scenario(
	options: {
		ownerResponse?: { status: number; body: unknown; gzip?: boolean };
		nonceStatus?: KanbanWebUiPageLoadRequestOriginNonceVerificationStatus;
		paired?: boolean;
		ownerReachable?: boolean;
		lastReadWorkspaceBoardStore?: PeerKanbanInstanceLastReadWorkspaceBoardStore;
		extraDependencies?: Partial<PeerKanbanInstanceTrpcRequestForwardingDependencies>;
	} = {},
) {
	const ownerRequests: CapturedOwnerRequest[] = [];
	const ownerUrl = await listen(
		createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				ownerRequests.push({
					method: request.method ?? "",
					url: request.url ?? "",
					headers: request.headers,
					body: Buffer.concat(chunks).toString("utf8"),
				});
				const ownerResponse = options.ownerResponse ?? { status: 200, body: { result: { data: {} } } };
				const jsonBuffer = Buffer.from(JSON.stringify(ownerResponse.body), "utf8");
				if (ownerResponse.gzip) {
					response.writeHead(ownerResponse.status, {
						"content-type": "application/json",
						"content-encoding": "gzip",
					});
					response.end(gzipSync(jsonBuffer));
					return;
				}
				response.writeHead(ownerResponse.status, { "content-type": "application/json" });
				response.end(jsonBuffer);
			});
		}),
	);
	const peer: PairedPeerKanbanInstanceRecordWithAccessToken = {
		persistentKanbanInstanceId: OWNER,
		displayName: "所属实例",
		// 不可达场景指向一个没有监听的端口。
		ingressBaseUrl: options.ownerReachable === false ? "http://127.0.0.1:9" : ownerUrl,
		grantId: "grant-1",
		accessToken: ACCESS_TOKEN,
		addedAtEpochMs: 1,
	};
	let handledByForwarder: boolean | null = null;
	const localUrl = await listen(
		createServer((request, response) => {
			const requestUrl = new URL(request.url ?? "/", "http://localhost");
			const header = request.headers["x-kanban-workspace-id"];
			void forwardTrpcHttpRequestToOwningPeerKanbanInstanceWhenWorkspaceIdIsQualified(
				{
					verifyWebUiPageLoadRequestOriginNonce: () => options.nonceStatus ?? "absent",
					findPairedPeer: async (id) => (options.paired !== false && id === OWNER ? peer : null),
					lastReadWorkspaceBoardStore: options.lastReadWorkspaceBoardStore,
					...options.extraDependencies,
				},
				{
					request,
					response,
					requestUrl,
					requestedWorkspaceId:
						(typeof header === "string" ? header : null) ?? requestUrl.searchParams.get("workspaceId"),
				},
			).then((handled) => {
				handledByForwarder = handled;
				if (!handled) {
					response.writeHead(200, { "content-type": "application/json" });
					response.end(JSON.stringify({ handledLocally: true }));
				}
			});
		}),
	);
	const call = async (path: string, init: RequestInit & { workspaceId?: string } = {}) => {
		const { workspaceId, ...requestInit } = init;
		const response = await fetch(`${localUrl}${path}`, {
			...requestInit,
			headers: {
				...(workspaceId ? { "x-kanban-workspace-id": workspaceId } : {}),
				"x-kanban-web-ui-page-load-request-origin-nonce": "local-page-nonce",
				"x-kanban-cli-invocation-environment-actor-claims": "local-cli-claims",
				...(requestInit.headers as Record<string, string> | undefined),
			},
		});
		return {
			headers: response.headers,
			status: response.status,
			body: (await response.json()) as unknown,
			handledByForwarder,
		};
	};
	return { call, ownerRequests };
}

const qualified = `${OWNER}~cline-kanban`;

describe("聚合方的 tRPC 转发", () => {
	it("持有发送账锁时约一秒内仍发出且提示，实际授权指纹阻断换授权重试", async (testContext) => {
		const home = createTempDir();
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home.path, "relations"));
		try {
			const { call, ownerRequests } = await scenario();
			const file = join(home.path, ".cline", "kanban", "peer-kanban-instance-access", "outbound-task-messages.json");
			const release = await lockedFileSystem.acquireLock({ type: "file", path: file });
			try {
				const send = (headers: Record<string, string>) =>
					call("/api/trpc/runtime.deliverPeerInstanceOriginatedTaskMessage", {
						method: "POST",
						workspaceId: qualified,
						headers,
						body: JSON.stringify({
							taskId: "abcde",
							source: "fixture",
							idempotencyKey: "a #=b",
							promptSha256: "a".repeat(64),
							text: "fixture",
						}),
					});
				const start = performance.now();
				const result = await send({});
				await judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline(
					testContext,
					{
						waitedForDescription: "账本锁争用时本地转发端完成转发",
						softDeadlineMsExpectedOnUncontendedHost: 1000,
						hardDeadlineMsOnlyExplainedByRealHangOrRegression: 4000,
					},
					performance.now() - start,
				);
				expect(result.status).toBe(200);
				expect(result.headers.get(OUTBOUND_MESSAGE_WARNING_HEADER)).toBe("unavailable");
				const header = result.headers.get(OUTBOUND_MESSAGE_ID_HEADER);
				expect(header).toBeTruthy();
				expect((await send({ [OUTBOUND_MESSAGE_ID_HEADER]: String(header) })).status).toBe(200);
				expect((await send({ [OUTBOUND_MESSAGE_ID_HEADER]: `${header?.split(".")[0]}.other` })).status).toBe(412);
				expect(ownerRequests).toHaveLength(2);
				expect(ownerRequests[0]?.headers[OUTBOUND_MESSAGE_ID_HEADER]).toBeUndefined();
			} finally {
				await release();
			}
		} finally {
			vi.unstubAllEnvs();
			home.cleanup();
		}
	});
	it.each([true, false])("交接专用证明由本机核验生成，不透传来访头（verified=%s）", async (verified) => {
		const { call, ownerRequests } = await scenario({
			nonceStatus: "verified",
			extraDependencies: { isVerifiedBrowserForHandover: async () => verified },
		});
		for (const method of [
			"prepareTaskMainSessionHandover",
			"getTaskMainSessionHandoverStatus",
			"requestTaskMainSessionHandover",
			"interruptTaskMainSessionHandover",
		]) {
			const writing = method.startsWith("request") || method.startsWith("interrupt");
			await call(`/api/trpc/runtime.${method}`, {
				workspaceId: qualified,
				headers: { [PEER_HANDOVER_BROWSER_HEADER]: "1", "content-type": "application/json" },
				...(writing ? { method: "POST", body: "{}" } : {}),
			});
			expect(ownerRequests.at(-1)?.headers[PEER_HANDOVER_BROWSER_HEADER]).toBe(verified ? "1" : undefined);
		}
		expect(ownerRequests).toHaveLength(4);
	});

	it.each(["listPublicMainConfirmations", "decidePublicMainConfirmation"])(
		"推送确认 %s 仅转发经本机验证的网页 POST，不能借用来访请求提供的验证标记",
		async (procedure) => {
			const path = `/api/trpc/workspace.${procedure}`;
			const request = {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json", [PEER_PUBLIC_MAIN_BROWSER_HEADER]: "1" },
				body:
					procedure === "listPublicMainConfirmations"
						? JSON.stringify({ pageId: "14bf287c-d438-488e-b2da-bf0bd80eaa83", interactionAgeMs: 150 })
						: "{}",
			};
			const actor = {
				kanbanActorKind:
					"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
			} as const;
			const verified = {
				isVerifiedBrowserForPublicMainConfirmation: async () => true,
				resolveLocalRequestOriginActor: async () => ({
					resolvedKanbanActor: actor,
					actorNativeConversationSessionIdentity: null,
					actorKanbanTaskConversationSessionId: null,
					actorRepositoryIdentityAtEventTime: null,
					invokingKanbanCliCodeVersion: null,
				}),
			};
			for (const extraDependencies of [
				{ resolveLocalRequestOriginActor: verified.resolveLocalRequestOriginActor },
				{ ...verified, isVerifiedBrowserForPublicMainConfirmation: async () => false },
				{ isVerifiedBrowserForPublicMainConfirmation: verified.isVerifiedBrowserForPublicMainConfirmation },
			]) {
				const blocked = await scenario({ nonceStatus: "verified", extraDependencies });
				expect((await blocked.call(path, request)).status).toBe(403);
				expect(blocked.ownerRequests).toHaveLength(0);
			}
			const missingNonce = await scenario({ extraDependencies: verified });
			expect((await missingNonce.call(path, request)).status).toBe(403);
			expect(missingNonce.ownerRequests).toHaveLength(0);

			const { call, ownerRequests } = await scenario({ nonceStatus: "verified", extraDependencies: verified });
			expect((await call(path, { workspaceId: qualified })).status).toBe(403);
			expect((await call(path, { ...request, headers: { "content-type": "application/json" } })).status).toBe(200);
			expect(ownerRequests).toHaveLength(1);
			expect(ownerRequests[0]?.body).toBe(request.body);
			const headers = ownerRequests[0]?.headers;
			expect(headers?.[PEER_PUBLIC_MAIN_BROWSER_HEADER]).toBe("1");
			expect(headers?.["x-kanban-workspace-id"]).toBe("cline-kanban");
			expect(headers?.["x-kanban-web-ui-page-load-request-origin-nonce"]).toBeUndefined();
			expect(headers?.["x-kanban-cli-invocation-environment-actor-claims"]).toBeUndefined();
			expect(
				decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
					headers?.["x-kanban-peer-instance-forwarded-request-origin-actor"],
				),
			).toEqual(actor);

			if (procedure === "listPublicMainConfirmations") {
				let started!: () => void;
				const pending = new Promise<void>((resolve) => {
					started = resolve;
				});
				let aborted!: () => void;
				const disconnected = new Promise<void>((resolve) => {
					aborted = resolve;
				});
				const session = await scenario({
					nonceStatus: "verified",
					extraDependencies: {
						...verified,
						fetchFromOwningInstance: (_url, init) =>
							new Promise<Response>((_resolve, reject) => {
								init?.signal?.addEventListener(
									"abort",
									() => {
										aborted();
										reject(new Error("disconnected"));
									},
									{ once: true },
								);
								started();
							}),
					},
				});
				const controller = new AbortController();
				const response = session.call(path, { ...request, signal: controller.signal }).catch(() => undefined);
				await pending;
				controller.abort();
				await Promise.all([disconnected, response]);
			}
		},
	);

	it("本机项目与不带项目的请求不经转发器", async () => {
		const { call, ownerRequests } = await scenario();
		expect((await call("/api/trpc/workspace.getState", { workspaceId: "cline-kanban" })).body).toEqual({
			handledLocally: true,
		});
		expect((await call("/api/trpc/projects.list")).body).toEqual({ handledLocally: true });
		expect(ownerRequests).toHaveLength(0);
	});

	it("读请求：带令牌和裸项目 ID 发往所属实例，不带本机的 nonce 与 CLI 声明头；响应里的项目 ID 加上限定", async () => {
		const { call, ownerRequests } = await scenario({
			ownerResponse: {
				status: 200,
				body: [{ result: { data: { kanbanBoardCard: { workspaceId: "cline-kanban", taskId: "6fb5e" } } } }],
			},
		});
		const input = encodeURIComponent(JSON.stringify({ "0": { taskId: "6fb5e" } }));
		const result = await call(`/api/trpc/taskCardAction.readTaskCardWithBoardColumn?batch=1&input=${input}`, {
			workspaceId: qualified,
		});
		expect(result.status).toBe(200);
		expect(result.body).toEqual([
			{ result: { data: { kanbanBoardCard: { workspaceId: qualified, taskId: "6fb5e" } } } },
		]);
		expect(ownerRequests).toHaveLength(1);
		const forwarded = ownerRequests[0];
		expect(forwarded?.method).toBe("GET");
		expect(forwarded?.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
		expect(forwarded?.headers["x-kanban-workspace-id"]).toBe("cline-kanban");
		expect(forwarded?.headers["x-kanban-peer-instance-access-protocol-version"]).toBe("1");
		expect(forwarded?.headers["x-kanban-web-ui-page-load-request-origin-nonce"]).toBeUndefined();
		expect(forwarded?.headers["x-kanban-cli-invocation-environment-actor-claims"]).toBeUndefined();
		expect(forwarded?.headers.origin).toBeUndefined();
		expect(forwarded?.headers["accept-encoding"]).not.toBe("identity");
		const forwardedUrl = new URL(forwarded?.url ?? "/", "http://owner");
		expect(forwardedUrl.pathname).toBe("/api/trpc/taskCardAction.readTaskCardWithBoardColumn");
		expect(forwardedUrl.searchParams.get("batch")).toBe("1");
		expect(forwardedUrl.searchParams.get("workspaceId")).toBeNull();
		expect(JSON.parse(forwardedUrl.searchParams.get("input") ?? "null")).toEqual({ "0": { taskId: "6fb5e" } });
	});

	it("项目 ID 用查询参数给出时同样转发", async () => {
		const { call, ownerRequests } = await scenario();
		await call(`/api/trpc/workspace.getState?workspaceId=${encodeURIComponent(qualified)}`);
		expect(ownerRequests[0]?.headers["x-kanban-workspace-id"]).toBe("cline-kanban");
	});

	it("batch 里混入不可转发的 procedure 时整个请求被拒，所属实例收不到任何请求", async () => {
		const { call, ownerRequests } = await scenario();
		const result = await call("/api/trpc/workspace.getState,runtime.saveConfig?batch=1&input=%7B%7D", {
			workspaceId: qualified,
		});
		expect(result.status).toBe(403);
		expect(result.body).toMatchObject([
			{ error: { data: { code: "FORBIDDEN", path: "workspace.getState" } } },
			{ error: { data: { code: "FORBIDDEN", path: "runtime.saveConfig" } } },
		]);
		expect(ownerRequests).toHaveLength(0);
	});

	it.each([false, true])("写入和清空副标题前核对对端能力 %s", async (supports) => {
		const { call, ownerRequests } = await scenario({
			extraDependencies: { probeTaskSubtitleSupport: async () => supports },
		});
		const post = (path: string, data: unknown) =>
			call(`/api/trpc/${path}`, {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(data),
			});
		await post("workspace.createBacklogTaskCardForPeerInstance", { requested: { taskSubtitle: "已定位" } });
		await post("taskCardAction.updateTaskCardFieldValues?batch=1", {
			0: { taskCardFieldUpdate: { taskCardFieldValuePatch: { taskSubtitle: null } } },
		});
		await post("runtime.mutateWorkspaceTaskEditDrafts", {
			mutation: { kind: "save_task_edit_draft", draft: { taskSubtitle: "保存前" } },
		});
		await post("runtime.mutateWorkspaceTaskEditDrafts", {
			mutation: {
				kind: "merge_task_edit_drafts_migrated_from_browser_local_storage",
				drafts: [{ taskSubtitle: "历史" }],
			},
		});
		expect(ownerRequests).toHaveLength(supports ? 4 : 0);
		await post("workspace.createBacklogTaskCardForPeerInstance", { requested: { title: "只填主标题" } });
		expect(ownerRequests).toHaveLength(supports ? 5 : 1);
	});
	it("旧网页自动操作在转发给旧属主前被拒绝，手动 Git 正常转发", async () => {
		const { call, ownerRequests } = await scenario();
		const post = (path: string, input: unknown) =>
			call(`/api/trpc/${path}`, {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			});
		const old = {
			taskId: "6fb5e",
			text: "commit",
			deliveryOrigin: { messageType: "task_action", sourceLabel: "commit" },
		};
		const manual = { ...old, manualGitAction: "commit" };
		expect((await post("runtime.sendTaskChatMessage", old)).status).toBe(400);
		expect(
			(
				await post("taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree", {
					taskId: old.taskId,
					boardMutationInitiator: "web_ui_client_automation_auto_review_commit_mode_completion",
				})
			).status,
		).toBe(400);
		expect(
			(await post("workspace.createBacklogTaskCardForPeerInstance", { requested: { autoReviewEnabled: true } }))
				.status,
		).toBe(400);
		const mixed = await post("runtime.sendTaskChatMessage,runtime.sendTaskChatMessage?batch=1", {
			0: manual,
			1: old,
		});
		expect(mixed.status).toBe(400);
		expect(mixed.body).toMatchObject(
			[0, 1].map(() => ({ error: { message: expect.stringContaining("本批请求均未转发") } })),
		);
		expect(ownerRequests).toHaveLength(0);
		await post("runtime.sendTaskChatMessage", manual);
		expect(ownerRequests).toHaveLength(1);
	});
	it("实例级只读 procedure 不接受带限定项目 ID 的转发", async () => {
		const { call, ownerRequests } = await scenario();
		expect((await call("/api/trpc/projects.list", { workspaceId: qualified })).status).toBe(403);
		expect(ownerRequests).toHaveLength(0);
	});

	it("本机不认识的页面 nonce 按与本机请求相同的可重试错误拒绝", async () => {
		const { call, ownerRequests } = await scenario({ nonceStatus: "unknown" });
		const result = await call("/api/trpc/workspace.getState", { workspaceId: qualified });
		expect(result.status).toBe(412);
		expect(result.body).toMatchObject({
			error: {
				message: KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
				data: { code: "PRECONDITION_FAILED" },
			},
		});
		expect(ownerRequests).toHaveLength(0);
	});

	it("未配对的实例、不合法的限定 ID 都在本机拒绝", async () => {
		const unpaired = await scenario({ paired: false });
		expect((await unpaired.call("/api/trpc/workspace.getState", { workspaceId: qualified })).status).toBe(404);
		const malformed = await scenario();
		expect((await malformed.call("/api/trpc/workspace.getState", { workspaceId: "short~cline-kanban" })).status).toBe(
			400,
		);
		expect(malformed.ownerRequests).toHaveLength(0);
	});

	it("请求体里夹带本机或别的实例的项目 ID 时拒绝发送", async () => {
		const { call, ownerRequests } = await scenario();
		for (const smuggledWorkspaceId of ["cline-kanban", "cccccccccccc~cline-kanban"]) {
			const result = await call("/api/trpc/workspace.getTaskContext?batch=1", {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ "0": { taskId: "6fb5e", targetWorkspaceId: smuggledWorkspaceId } }),
			});
			expect(result.status).toBe(400);
		}
		expect(ownerRequests).toHaveLength(0);
	});

	it("所属实例拒绝令牌时报告授权已撤销，而不是不可达", async () => {
		const { call } = await scenario({ ownerResponse: { status: 401, body: { error: "revoked" } } });
		const result = await call("/api/trpc/workspace.getState", { workspaceId: qualified });
		expect(result.status).toBe(401);
		expect(result.body).toMatchObject({ error: { data: { code: "UNAUTHORIZED" } } });
	});

	it("所属实例的业务错误（含权限不足）原样交还", async () => {
		const forbidden = { error: { message: "档位不足", code: -32003, data: { code: "FORBIDDEN", httpStatus: 403 } } };
		const { call } = await scenario({ ownerResponse: { status: 403, body: forbidden } });
		const result = await call("/api/trpc/workspace.getState", { workspaceId: qualified });
		expect(result.status).toBe(403);
		expect(result.body).toEqual(forbidden);
	});

	it("所属实例报告协议版本不一致时给出明确结论，而不是无法解析", async () => {
		const { call } = await scenario({ ownerResponse: { status: 426, body: { error: "mismatch" } } });
		const result = await call("/api/trpc/workspace.getState", { workspaceId: qualified });
		expect(result.status).toBe(412);
		expect(result.body).toMatchObject({ error: { data: { code: "PRECONDITION_FAILED" } } });
		expect(JSON.stringify(result.body)).toContain("协议版本不一致");
	});

	it("写请求发出后连接失败：报结果未确认，且不重发", async () => {
		const { call, ownerRequests } = await scenario({ ownerReachable: false });
		const result = await call("/api/trpc/taskCardAction.updateTaskCardFieldValues?batch=1", {
			workspaceId: qualified,
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ "0": { taskId: "6fb5e" } }),
		});
		expect(result.status).toBe(502);
		expect(JSON.stringify(result.body)).toContain("结果未确认");
		expect(ownerRequests).toHaveLength(0);
	});

	it("所属实例不可达时读请求报告不可达", async () => {
		const { call } = await scenario({ ownerReachable: false });
		const result = await call("/api/trpc/workspace.getState", { workspaceId: qualified });
		expect(result.status).toBe(503);
		expect(result.body).toMatchObject({ error: { data: { code: "SERVICE_UNAVAILABLE" } } });
	});

	it("本机转发端口未监听（含 127.0.0.1 与 localhost AggregateError）：写保持 502 结果未确认、读报 503 并明确指向本机转发端口", async () => {
		const probe = createNetServer();
		await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
		const unusedPort = (probe.address() as AddressInfo).port;
		await new Promise<void>((resolve) => probe.close(() => resolve()));

		const { call: callLoopback } = await scenario({
			extraDependencies: {
				findPairedPeer: async () => ({
					persistentKanbanInstanceId: OWNER,
					displayName: "所属实例",
					ingressBaseUrl: `http://127.0.0.1:${unusedPort}`,
					grantId: "grant-1",
					accessToken: ACCESS_TOKEN,
					addedAtEpochMs: 1,
				}),
			},
		});
		const writeResult = await callLoopback("/api/trpc/taskCardAction.updateTaskCardFieldValues?batch=1", {
			workspaceId: qualified,
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ "0": { taskId: "6fb5e" } }),
		});
		expect(writeResult.status).toBe(502);
		expect(JSON.stringify(writeResult.body)).toContain("结果未确认");
		expect(JSON.stringify(writeResult.body)).toContain("本机转发端口");

		const readResult = await callLoopback("/api/trpc/workspace.getState", { workspaceId: qualified });
		expect(readResult.status).toBe(503);
		expect(JSON.stringify(readResult.body)).toContain("本机转发端口");

		// localhost 双栈解析在 Node 22 下会抛 AggregateError([ECONNREFUSED, ECONNREFUSED])，仍须准确识别本机转发端口未监听。
		const { call: callLocalhost } = await scenario({
			extraDependencies: {
				findPairedPeer: async () => ({
					persistentKanbanInstanceId: OWNER,
					displayName: "所属实例",
					ingressBaseUrl: `http://localhost:${unusedPort}`,
					grantId: "grant-1",
					accessToken: ACCESS_TOKEN,
					addedAtEpochMs: 1,
				}),
			},
		});
		const localhostResult = await callLocalhost("/api/trpc/workspace.getState", { workspaceId: qualified });
		expect(localhostResult.status).toBe(503);
		expect(JSON.stringify(localhostResult.body)).toContain("本机转发端口");
	});
	describe("上次读到的看板缓存", () => {
		function recordingStore() {
			const recorded: Array<{ qualifiedWorkspaceId: string; workspaceState: unknown }> = [];
			const removedPeers: string[] = [];
			const store: PeerKanbanInstanceLastReadWorkspaceBoardStore = {
				currentPurgeGenerationOfPeer: () => 0,
				record: (qualifiedWorkspaceId, workspaceState) => recorded.push({ qualifiedWorkspaceId, workspaceState }),
				read: async () => null,
				removeAllOfPeer: async (peerId) => {
					removedPeers.push(peerId);
				},
				flush: async () => undefined,
			};
			return { store, recorded, removedPeers };
		}

		it("读到的整板（单发与 batch 里的那一项）记进缓存，项目 ID 已带限定；错误信封与别的 procedure 不记", async () => {
			const single = recordingStore();
			const { call } = await scenario({
				lastReadWorkspaceBoardStore: single.store,
				ownerResponse: {
					status: 200,
					body: { result: { data: { repoPath: "/owner", workspaceId: "cline-kanban" } } },
				},
			});
			await call("/api/trpc/workspace.getState", { workspaceId: qualified });
			expect(single.recorded).toEqual([
				{ qualifiedWorkspaceId: qualified, workspaceState: { repoPath: "/owner", workspaceId: qualified } },
			]);

			const batch = recordingStore();
			const batched = await scenario({
				lastReadWorkspaceBoardStore: batch.store,
				ownerResponse: {
					status: 207,
					body: [
						{ result: { data: { taskWorkspaceGitStatuses: {} } } },
						{ result: { data: { repoPath: "/owner/batch" } } },
						{ error: { message: "x", code: -32603, data: { code: "INTERNAL_SERVER_ERROR" } } },
					],
				},
			});
			await batched.call(
				"/api/trpc/workspace.getTaskWorkspaceGitStatuses,workspace.getState,workspace.getState?batch=1",
				{ workspaceId: qualified },
			);
			expect(batch.recorded).toEqual([
				{ qualifiedWorkspaceId: qualified, workspaceState: { repoPath: "/owner/batch" } },
			]);
		});

		it("所属实例拒绝令牌时删掉这个实例的缓存", async () => {
			const tracked = recordingStore();
			const { call } = await scenario({
				lastReadWorkspaceBoardStore: tracked.store,
				ownerResponse: { status: 401, body: { error: "revoked" } },
			});
			await call("/api/trpc/workspace.getState", { workspaceId: qualified });
			expect(tracked.removedPeers).toEqual([OWNER]);
			expect(tracked.recorded).toEqual([]);
		});
	});

	describe("任务创始来源（10d58）", () => {
		const LOCAL = "aaaaaaaaaaaa";
		const sourceCard = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "local-ws",
			taskId: "s0001",
			taskIncarnationCreatedAtEpochMs: 10,
		};
		function cliCardActor(): ResolvedKanbanActorWithEventEnvelopeContext {
			return {
				resolvedKanbanActor: {
					kanbanActorKind: "kanban_board_card_work_unit",
					actingKanbanBoardCardWorkUnit: sourceCard,
				},
				actorNativeConversationSessionIdentity: {
					conversationSessionHostKanbanAgentId: "claude",
					nativeConversationSessionId: "native-1",
				},
				actorKanbanTaskConversationSessionId: "s0001",
				actorRepositoryIdentityAtEventTime: null,
				invokingKanbanCliCodeVersion: "1.0.0",
			};
		}
		const createBody = (extra: Record<string, unknown> = {}) =>
			JSON.stringify({
				"0": {
					idempotencyKey: "creation-key-1",
					requested: { prompt: "p", startInPlanMode: true },
					...extra,
				},
			});

		it("转述发起方时追加会话上下文；建卡成功后补记反向事件（不改变交还的应答）", async () => {
			const confirmations: TaskCardCreationOnOtherKanbanInstanceConfirmation[] = [];
			const ownerBody = [{ result: { data: { ok: true, taskId: "dd123", taskIncarnationCreatedAtEpochMs: 40 } } }];
			const { call, ownerRequests } = await scenario({
				ownerResponse: { status: 200, body: ownerBody },
				extraDependencies: {
					resolveLocalRequestOriginActor: async () => cliCardActor(),
					recordTaskCardCreationOnOtherKanbanInstanceConfirmed: (confirmation) => confirmations.push(confirmation),
				},
			});
			const result = await call("/api/trpc/workspace.createBacklogTaskCardForPeerInstance?batch=1", {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: createBody(),
			});
			expect(result.status).toBe(200);
			expect(result.body).toEqual(ownerBody);
			const declared = decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
				ownerRequests[0]?.headers["x-kanban-peer-instance-forwarded-request-origin-actor"],
			);
			expect(declared).toMatchObject({
				kanbanActorKind: "kanban_board_card_work_unit",
				originActorConversationSessionContext: {
					kanbanTaskConversationSessionId: "s0001",
					nativeConversationSessionIdentity: { nativeConversationSessionId: "native-1" },
				},
			});
			expect(confirmations).toEqual([
				expect.objectContaining({
					owningPersistentKanbanInstanceId: OWNER,
					owningKanbanInstanceDisplayName: "所属实例",
					workspaceIdOnOwningKanbanInstance: "cline-kanban",
					taskId: "dd123",
					taskIncarnationCreatedAtEpochMs: 40,
					peerInstanceOriginatedBacklogTaskCreationIdempotencyKey: "creation-key-1",
					confirmedByProcedurePath: "workspace.createBacklogTaskCardForPeerInstance",
				}),
			]);
		});

		it("建卡被拒、或反向记录抛错时，应答照常交还", async () => {
			const rejectedBody = [{ result: { data: { ok: false, error: "closed" } } }];
			const rejected = await scenario({
				ownerResponse: { status: 200, body: rejectedBody },
				extraDependencies: {
					resolveLocalRequestOriginActor: async () => cliCardActor(),
					recordTaskCardCreationOnOtherKanbanInstanceConfirmed: () => {
						throw new Error("should not be called");
					},
				},
			});
			const rejectedResult = await rejected.call(
				"/api/trpc/workspace.createBacklogTaskCardForPeerInstance?batch=1",
				{
					workspaceId: qualified,
					method: "POST",
					headers: { "content-type": "application/json" },
					body: createBody(),
				},
			);
			expect(rejectedResult.body).toEqual(rejectedBody);
			const okBody = [{ result: { data: { ok: true, taskId: "dd123", taskIncarnationCreatedAtEpochMs: 40 } } }];
			const throwing = await scenario({
				ownerResponse: { status: 200, body: okBody },
				extraDependencies: {
					resolveLocalRequestOriginActor: async () => cliCardActor(),
					recordTaskCardCreationOnOtherKanbanInstanceConfirmed: () => {
						throw new Error("ledger down");
					},
				},
			});
			const throwingResult = await throwing.call(
				"/api/trpc/workspace.createBacklogTaskCardForPeerInstance?batch=1",
				{
					workspaceId: qualified,
					method: "POST",
					headers: { "content-type": "application/json" },
					body: createBody(),
				},
			);
			expect(throwingResult.status).toBe(200);
			expect(throwingResult.body).toEqual(okBody);
		});

		it("按原键查到建卡结果时同样补记（幂等由账本的幂等键保证）", async () => {
			const confirmations: TaskCardCreationOnOtherKanbanInstanceConfirmation[] = [];
			const { call } = await scenario({
				ownerResponse: {
					status: 200,
					body: [
						{
							result: {
								data: {
									found: true,
									taskId: "dd123",
									taskIncarnationCreatedAtEpochMs: 40,
									createdBacklogTaskCard: null,
								},
							},
						},
					],
				},
				extraDependencies: {
					resolveLocalRequestOriginActor: async () => cliCardActor(),
					recordTaskCardCreationOnOtherKanbanInstanceConfirmed: (confirmation) => confirmations.push(confirmation),
				},
			});
			// 先有一次带这个键的建卡请求（回执没拿到确认），转发层记下原发起方。
			await call("/api/trpc/workspace.createBacklogTaskCardForPeerInstance?batch=1", {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: createBody({ idempotencyKey: "status-confirmation-key" }),
			});
			const input = encodeURIComponent(JSON.stringify({ "0": { idempotencyKey: "status-confirmation-key" } }));
			await call(`/api/trpc/workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus?batch=1&input=${input}`, {
				workspaceId: qualified,
			});
			expect(confirmations).toEqual([
				expect.objectContaining({
					taskId: "dd123",
					peerInstanceOriginatedBacklogTaskCreationIdempotencyKey: "status-confirmation-key",
					confirmedByProcedurePath: "workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus",
				}),
			]);
		});

		it("页面 nonce 已校验、带用户手势标注时，转述的发起方细化成用户手势", async () => {
			const { call, ownerRequests } = await scenario({
				nonceStatus: "verified",
				ownerResponse: { status: 200, body: [{ result: { data: { ok: false } } }] },
				extraDependencies: {
					resolveLocalRequestOriginActor: async () => ({
						resolvedKanbanActor: {
							kanbanActorKind:
								"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
						},
						actorNativeConversationSessionIdentity: null,
						actorKanbanTaskConversationSessionId: null,
						actorRepositoryIdentityAtEventTime: null,
						invokingKanbanCliCodeVersion: null,
					}),
				},
			});
			await call("/api/trpc/workspace.createBacklogTaskCardForPeerInstance?batch=1", {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: createBody({ boardMutationInitiatorOfNewBacklogTaskCard: "web_ui_user_gesture" }),
			});
			expect(
				decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
					ownerRequests[0]?.headers["x-kanban-peer-instance-forwarded-request-origin-actor"],
				),
			).toEqual({ kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" });
		});

		function originWithDerivation(derivedFromWorkUnit: unknown, migrationHistory: unknown[] = []) {
			return {
				recordState: "recorded",
				notRecordedReason: null,
				unavailableReason: null,
				subjectKanbanBoardCard: { ...sourceCard, workspaceId: "cline-kanban", taskId: "dd123" },
				createdAt: 1,
				creator: null,
				creationKanbanInstance: null,
				derivationSource: {
					derivedFromWorkUnit,
					derivedFromWorkUnitDisplayLabel: "label built by the owning instance",
					derivationKind: "created_by_acting_work_unit",
					provenanceRelationId: "recorded-relation-x",
					declaredByOtherKanbanInstanceUnverified: true,
				},
				derivationSourceConversationSession: null,
				creationOriginSource: "owning_kanban_instance_ledger",
				migrationHistory,
				creationLedgerEventId: "event-x",
			};
		}

		async function readForwardedTaskCreationOrigin(ownerOrigin: unknown) {
			const { call } = await scenario({
				ownerResponse: {
					status: 200,
					body: [
						{ result: { data: { readerPersistentKanbanInstanceId: OWNER, taskCreationOrigin: ownerOrigin } } },
					],
				},
				extraDependencies: { readLocalPersistentKanbanInstanceId: async () => LOCAL },
			});
			const input = encodeURIComponent(JSON.stringify({ "0": { taskId: "dd123" } }));
			const result = await call(`/api/trpc/workUnit.getTaskCreationOrigin?batch=1&input=${input}`, {
				workspaceId: qualified,
			});
			return (result.body as Array<{ result: { data: Record<string, unknown> } }>)[0]?.result.data;
		}

		it("读创始来源：指向本机的另一实例引用还原成本机引用，读取方改成本机，对方拼的标签清空", async () => {
			const data = await readForwardedTaskCreationOrigin(
				originWithDerivation({
					workUnitType: "kanban_work_unit_on_other_kanban_instance",
					owningPersistentKanbanInstanceId: LOCAL,
					workUnitInOwningKanbanInstanceNamespace: sourceCard,
				}),
			);
			expect(data?.readerPersistentKanbanInstanceId).toBe(LOCAL);
			expect(data?.taskCreationOrigin).toMatchObject({
				// 所属实例的本机卡：项目 ID 照常带上所属实例的限定。
				subjectKanbanBoardCard: { ...sourceCard, workspaceId: `${OWNER}~cline-kanban`, taskId: "dd123" },
				derivationSource: { derivedFromWorkUnit: sourceCard, derivedFromWorkUnitDisplayLabel: null },
			});
		});

		it("读创始来源：所属实例自己的卡换成另一实例上的工作单元，迁移来历原样保留且仍合契约", async () => {
			const ownerCard = { ...sourceCard, workspaceId: "cline-kanban", taskId: "p0001" };
			const claimedFromLocal = {
				migrationKind: "claimed_from_other_kanban_instance",
				sourceKanbanBoardCard: {
					workUnitType: "kanban_work_unit_on_other_kanban_instance",
					owningPersistentKanbanInstanceId: LOCAL,
					workUnitInOwningKanbanInstanceNamespace: sourceCard,
				},
				sourceKanbanInstanceDisplayName: "本机",
				migratedAt: 2,
				claimInitiator: null,
				ledgerEventId: "event-claim",
			};
			const data = await readForwardedTaskCreationOrigin(originWithDerivation(ownerCard, [claimedFromLocal]));
			const origin = taskCreationOriginSchema.parse(data?.taskCreationOrigin);
			expect(origin.derivationSource?.derivedFromWorkUnit).toEqual({
				workUnitType: "kanban_work_unit_on_other_kanban_instance",
				owningPersistentKanbanInstanceId: OWNER,
				workUnitInOwningKanbanInstanceNamespace: ownerCard,
			});
			expect(origin.derivationSource?.derivedFromWorkUnitDisplayLabel).toBe("label built by the owning instance");
			expect(origin.migrationHistory).toEqual([claimedFromLocal]);
		});

		it("读直接关联任务预览分页：重写所属实例项目 ID，并把指向本机实例的跨设备卡片提升进 entries（翻页不重复追加）", async () => {
			const THIRD_PEER = "cccccccccccc";
			const relationSummary = {
				relationId: "rel-1",
				relationKind: "provenance_created_by",
				relationClass: "recorded" as const,
				directionFromPreviewSubject: "outgoing" as const,
				mutedInPresentation: false,
				assertionActorKind: null,
				assertionDecisionSources: [],
			};
			const ownerPagePayload = {
				subjectTask: {
					workUnitType: "kanban_board_card",
					workspaceId: "cline-kanban",
					taskId: "dd123",
					taskIncarnationCreatedAtEpochMs: 20,
				},
				entries: [
					{
						task: {
							workUnitType: "kanban_board_card",
							workspaceId: "cline-kanban",
							taskId: "peer-neighbor-1",
							taskIncarnationCreatedAtEpochMs: 21,
						},
						title: "Peer Neighbor",
						workspaceRepositoryPath: "/peer/repo",
						lastKnownBoardColumnId: "review",
						permanentlyRemovedFromBoardAt: null,
						identityKnownToLedger: true,
						mutedOnly: false,
						relations: [relationSummary],
					},
				],
				otherKanbanInstanceWorkUnits: [
					{
						workUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: LOCAL,
							workUnitInOwningKanbanInstanceNamespace: sourceCard,
						},
						owningKanbanInstanceDisplayName: "来访设备",
						relations: [relationSummary],
					},
					{
						workUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: THIRD_PEER,
							workUnitInOwningKanbanInstanceNamespace: {
								workUnitType: "kanban_board_card",
								workspaceId: "third-repo",
								taskId: "t999",
								taskIncarnationCreatedAtEpochMs: 99,
							},
						},
						owningKanbanInstanceDisplayName: "第三台设备",
						relations: [relationSummary],
					},
				],
				totalTaskCount: 1,
				mutedOnlyTaskCount: 0,
				standaloneSessionCount: 0,
				neighborhoodRevision: "rev-1",
				nextCursor: "opaque-cursor-1",
			};

			const firstPageScenario = await scenario({
				ownerResponse: { status: 200, body: [{ result: { data: ownerPagePayload } }] },
				extraDependencies: { readLocalPersistentKanbanInstanceId: async () => LOCAL },
			});
			const firstPageInput = encodeURIComponent(
				JSON.stringify({
					"0": {
						task: {
							workUnitType: "kanban_board_card",
							workspaceId: qualified,
							taskId: "dd123",
							taskIncarnationCreatedAtEpochMs: 20,
						},
					},
				}),
			);
			const firstPageRes = await firstPageScenario.call(
				`/api/trpc/workUnit.getDirectlyRelatedTaskPreviewPage?batch=1&input=${firstPageInput}`,
				{ workspaceId: qualified },
			);
			const firstData = (firstPageRes.body as Array<{ result: { data: Record<string, unknown> } }>)[0]?.result.data;
			expect(firstData).toMatchObject({
				subjectTask: { workspaceId: qualified, taskId: "dd123" },
				totalTaskCount: 2,
				mutedOnlyTaskCount: 0,
				nextCursor: "opaque-cursor-1",
			});
			expect(firstData?.entries).toEqual([
				expect.objectContaining({
					task: expect.objectContaining({ workspaceId: qualified, taskId: "peer-neighbor-1" }),
				}),
				expect.objectContaining({
					task: sourceCard, // 本机裸 workspaceId，未被二次限定化
					identityKnownToLedger: true,
					mutedOnly: false,
				}),
			]);
			expect(firstData?.otherKanbanInstanceWorkUnits).toEqual([
				expect.objectContaining({
					owningKanbanInstanceDisplayName: "第三台设备",
					workUnit: expect.objectContaining({
						owningPersistentKanbanInstanceId: THIRD_PEER,
						workUnitInOwningKanbanInstanceNamespace: expect.objectContaining({
							workspaceId: "third-repo",
							taskId: "t999",
						}),
					}),
				}),
			]);

			// 翻页带 cursor 时，不再把同一本机卡片重复追加到 entries，但 totalTaskCount 仍保持一致且不残留在 otherKanbanInstanceWorkUnits。
			const secondPageScenario = await scenario({
				ownerResponse: { status: 200, body: [{ result: { data: ownerPagePayload } }] },
				extraDependencies: { readLocalPersistentKanbanInstanceId: async () => LOCAL },
			});
			const secondPageInput = encodeURIComponent(
				JSON.stringify({
					"0": {
						task: {
							workUnitType: "kanban_board_card",
							workspaceId: qualified,
							taskId: "dd123",
							taskIncarnationCreatedAtEpochMs: 20,
						},
						cursor: "opaque-cursor-1",
					},
				}),
			);
			const secondPageRes = await secondPageScenario.call(
				`/api/trpc/workUnit.getDirectlyRelatedTaskPreviewPage?batch=1&input=${secondPageInput}`,
				{ workspaceId: qualified },
			);
			const secondData = (secondPageRes.body as Array<{ result: { data: Record<string, unknown> } }>)[0]?.result
				.data;
			expect((secondData?.entries as unknown[]).length).toBe(1);
			expect(secondData?.totalTaskCount).toBe(2);
			expect((secondData?.otherKanbanInstanceWorkUnits as unknown[]).length).toBe(1);

			// F13 & F15：本机账本解析出迁移后项目/永久删除态，且本机独立会话并入 standaloneSessionCount 而不留在「另一台设备」下。
			const standaloneAndMigratedPayload = {
				...ownerPagePayload,
				entries: [],
				totalTaskCount: 0,
				standaloneSessionCount: 1,
				otherKanbanInstanceWorkUnits: [
					{
						workUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: LOCAL,
							workUnitInOwningKanbanInstanceNamespace: sourceCard,
						},
						owningKanbanInstanceDisplayName: "来访设备",
						relations: [relationSummary],
					},
					{
						workUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: LOCAL,
							workUnitInOwningKanbanInstanceNamespace: {
								workUnitType: "kanban_unmanaged_standalone_agent_conversation_session",
								conversationSessionHostKanbanAgentId: "codex",
								nativeConversationSessionId: "sess-local-1",
							},
						},
						owningKanbanInstanceDisplayName: "来访设备",
						relations: [relationSummary],
					},
				],
			};
			const resolvedScenario = await scenario({
				ownerResponse: { status: 200, body: [{ result: { data: standaloneAndMigratedPayload } }] },
				extraDependencies: {
					readLocalPersistentKanbanInstanceId: async () => LOCAL,
					resolveLocalKanbanBoardCardPreviewMetadata: async () => ({
						currentWorkspaceId: "migrated-local-repo",
						title: "已迁移且永久删除的本机卡",
						workspaceRepositoryPath: "/local/migrated-repo",
						lastKnownBoardColumnId: "trash",
						permanentlyRemovedFromBoardAt: 99_999,
						identityKnownToLedger: true,
					}),
				},
			});
			const resolvedRes = await resolvedScenario.call(
				`/api/trpc/workUnit.getDirectlyRelatedTaskPreviewPage?batch=1&input=${firstPageInput}`,
				{ workspaceId: qualified },
			);
			const resolvedData = (resolvedRes.body as Array<{ result: { data: Record<string, unknown> } }>)[0]?.result
				.data;
			expect(resolvedData).toMatchObject({
				totalTaskCount: 1,
				standaloneSessionCount: 2,
				otherKanbanInstanceWorkUnits: [],
			});
			expect(resolvedData?.entries).toEqual([
				expect.objectContaining({
					task: expect.objectContaining({ workspaceId: "migrated-local-repo", taskId: sourceCard.taskId }),
					title: "已迁移且永久删除的本机卡",
					permanentlyRemovedFromBoardAt: 99_999,
					identityKnownToLedger: true,
				}),
			]);

			// R3：迁移前后两条跨端条目重定位到同一本机卡时，合并双方关系且正常关系解除 mutedOnly，不丢关系。
			const duplicateMigratedPayload = {
				...ownerPagePayload,
				entries: [],
				totalTaskCount: 0,
				mutedOnlyTaskCount: 0,
				standaloneSessionCount: 0,
				otherKanbanInstanceWorkUnits: [
					{
						workUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: LOCAL,
							workUnitInOwningKanbanInstanceNamespace: { ...sourceCard, workspaceId: "old-ws" },
						},
						owningKanbanInstanceDisplayName: "来访设备",
						relations: [{ ...relationSummary, relationId: "rel-muted", mutedInPresentation: true }],
					},
					{
						workUnit: {
							workUnitType: "kanban_work_unit_on_other_kanban_instance",
							owningPersistentKanbanInstanceId: LOCAL,
							workUnitInOwningKanbanInstanceNamespace: { ...sourceCard, workspaceId: "migrated-local-repo" },
						},
						owningKanbanInstanceDisplayName: "来访设备",
						relations: [{ ...relationSummary, relationId: "rel-active", mutedInPresentation: false }],
					},
				],
			};
			const dedupScenario = await scenario({
				ownerResponse: { status: 200, body: [{ result: { data: duplicateMigratedPayload } }] },
				extraDependencies: {
					readLocalPersistentKanbanInstanceId: async () => LOCAL,
					resolveLocalKanbanBoardCardPreviewMetadata: async () => ({
						currentWorkspaceId: "migrated-local-repo",
						title: "合并关系测试卡",
						workspaceRepositoryPath: "/local/migrated-repo",
						lastKnownBoardColumnId: "in_progress",
						permanentlyRemovedFromBoardAt: null,
						identityKnownToLedger: true,
					}),
				},
			});
			const dedupRes = await dedupScenario.call(
				`/api/trpc/workUnit.getDirectlyRelatedTaskPreviewPage?batch=1&input=${firstPageInput}`,
				{ workspaceId: qualified },
			);
			const dedupData = (dedupRes.body as Array<{ result: { data: Record<string, unknown> } }>)[0]?.result.data;
			expect(dedupData).toMatchObject({ totalTaskCount: 1, mutedOnlyTaskCount: 0 });
			expect(dedupData?.entries).toEqual([
				expect.objectContaining({
					mutedOnly: false,
					relations: [
						expect.objectContaining({ relationId: "rel-muted", mutedInPresentation: true }),
						expect.objectContaining({ relationId: "rel-active", mutedInPresentation: false }),
					],
				}),
			]);
		});

		it("同键建卡的回执丢失后，按原键查到的结果记在原发起方名下；没见过原请求的查询不补记", async () => {
			const confirmations: TaskCardCreationOnOtherKanbanInstanceConfirmation[] = [];
			const queryingActor = (): ResolvedKanbanActorWithEventEnvelopeContext => ({
				...cliCardActor(),
				resolvedKanbanActor: {
					kanbanActorKind: "kanban_board_card_work_unit",
					actingKanbanBoardCardWorkUnit: { ...sourceCard, taskId: "q0001" },
				},
			});
			const failedCreation = await scenario({
				ownerResponse: { status: 500, body: { error: "lost" } },
				extraDependencies: {
					resolveLocalRequestOriginActor: async () => cliCardActor(),
					recordTaskCardCreationOnOtherKanbanInstanceConfirmed: (confirmation) => confirmations.push(confirmation),
				},
			});
			await failedCreation.call("/api/trpc/workspace.createBacklogTaskCardForPeerInstance?batch=1", {
				workspaceId: qualified,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: createBody({ idempotencyKey: "original-actor-key" }),
			});
			const statusBody = [
				{
					result: {
						data: {
							found: true,
							taskId: "dd777",
							taskIncarnationCreatedAtEpochMs: 70,
							createdBacklogTaskCard: null,
						},
					},
				},
			];
			const statusQuery = await scenario({
				ownerResponse: { status: 200, body: statusBody },
				extraDependencies: {
					resolveLocalRequestOriginActor: async () => queryingActor(),
					recordTaskCardCreationOnOtherKanbanInstanceConfirmed: (confirmation) => confirmations.push(confirmation),
				},
			});
			for (const idempotencyKey of ["original-actor-key", "never-seen-key"]) {
				const input = encodeURIComponent(JSON.stringify({ "0": { idempotencyKey } }));
				await statusQuery.call(
					`/api/trpc/workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus?batch=1&input=${input}`,
					{ workspaceId: qualified },
				);
			}
			expect(confirmations).toHaveLength(1);
			expect(confirmations[0]).toMatchObject({
				taskId: "dd777",
				peerInstanceOriginatedBacklogTaskCreationIdempotencyKey: "original-actor-key",
				localRequestOriginActor: { resolvedKanbanActor: { actingKanbanBoardCardWorkUnit: sourceCard } },
			});
		});

		it("批次里混进别的写操作、或建卡标注不一致时，不把发起方细化成用户手势", async () => {
			const webActor = async (): Promise<ResolvedKanbanActorWithEventEnvelopeContext> => ({
				resolvedKanbanActor: {
					kanbanActorKind:
						"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
				},
				actorNativeConversationSessionIdentity: null,
				actorKanbanTaskConversationSessionId: null,
				actorRepositoryIdentityAtEventTime: null,
				invokingKanbanCliCodeVersion: null,
			});
			const { call, ownerRequests } = await scenario({
				nonceStatus: "verified",
				ownerResponse: { status: 200, body: [{ result: { data: { ok: false } } }, { result: { data: {} } }] },
				extraDependencies: { resolveLocalRequestOriginActor: webActor },
			});
			await call(
				"/api/trpc/workspace.createBacklogTaskCardForPeerInstance,taskCardAction.updateTaskCardFieldValues?batch=1",
				{
					workspaceId: qualified,
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						"0": {
							idempotencyKey: "batch-key-1",
							requested: { prompt: "p", startInPlanMode: true },
							boardMutationInitiatorOfNewBacklogTaskCard: "web_ui_user_gesture",
						},
						"1": { taskId: "6fb5e" },
					}),
				},
			);
			expect(
				decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
					ownerRequests[0]?.headers["x-kanban-peer-instance-forwarded-request-origin-actor"],
				),
			).toEqual({
				kanbanActorKind:
					"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
			});
		});

		it("上游返回 gzip 压缩响应时透明解压并正确改写限定项目 ID", async () => {
			const { call, ownerRequests } = await scenario({
				ownerResponse: {
					status: 200,
					gzip: true,
					body: [{ result: { data: { kanbanBoardCard: { workspaceId: "cline-kanban", taskId: "6fb5e" } } } }],
				},
			});
			const input = encodeURIComponent(JSON.stringify({ "0": { taskId: "6fb5e" } }));
			const result = await call(`/api/trpc/taskCardAction.readTaskCardWithBoardColumn?batch=1&input=${input}`, {
				workspaceId: qualified,
			});
			expect(result.status).toBe(200);
			expect(ownerRequests[0]?.headers["accept-encoding"]).not.toBe("identity");
			expect(result.body).toEqual([
				{ result: { data: { kanbanBoardCard: { workspaceId: qualified, taskId: "6fb5e" } } } },
			]);
		});

		it("转发会话历史分页与正文按需读取时写穿 L2 缓存，且收到 401 撤权同步清理看板与会话缓存", async () => {
			const cacheDir = createTempDir("kanban-forwarder-history-cache-");
			try {
				const historyCacheStore = createTaskConversationHistoryCacheStore({
					storageDirectoryPath: () => cacheDir.path,
				});
				const boardCacheStore = createPeerKanbanInstanceLastReadWorkspaceBoardStore({
					storageDirectoryPath: () => cacheDir.path,
					persistIntervalMs: 0,
				});
				const pagePayload = {
					availability: "available",
					messages: [
						{ id: "m1", role: "assistant", content: "远端正文", createdAt: 1 },
						{
							id: "m2",
							role: "tool",
							content: "",
							createdAt: 2,
							meta: {
								toolName: "exec_command",
								deferredBody: {
									byteLength: 500,
									locator: { messageId: "m2", segmentThreadId: null, byteOffset: 100, subIndex: 0 },
								},
							},
						},
					],
					nextCursor: null,
					notice: null,
					snapshotHeadCursor: "head-1",
					deltaMode: "full_page",
					detailLevel: "skeleton",
					taskIncarnationCreatedAtEpochMs: 12345,
				};

				const { call } = await scenario({
					ownerResponse: { status: 200, body: { result: { data: pagePayload } } },
					extraDependencies: {
						lastReadWorkspaceBoardStore: boardCacheStore,
						taskConversationHistoryCacheStore: historyCacheStore,
					},
				});

				const pageInput = encodeURIComponent(
					JSON.stringify({ workspaceTaskId: "t1", taskConversationSessionId: "t1", detailLevel: "skeleton" }),
				);
				const pageRes = await call(`/api/trpc/runtime.getTaskConversationHistoryPage?input=${pageInput}`, {
					workspaceId: qualified,
				});
				expect(pageRes.status).toBe(200);
				await historyCacheStore.flush();

				let cached = await historyCacheStore.read({
					workspaceId: qualified,
					workspaceTaskId: "t1",
					taskConversationSessionId: "t1",
				});
				expect(cached?.completeness).toBe("skeleton_only");
				expect(cached?.messages).toHaveLength(2);
				expect(cached?.taskIncarnationCreatedAtEpochMs).toBe(12345);
				expect(
					await historyCacheStore.read({
						workspaceId: qualified,
						workspaceTaskId: "t1",
						taskConversationSessionId: "t1",
						taskIncarnationCreatedAtEpochMs: 99999,
					}),
				).toBeNull();

				// Forward POST getTaskConversationHistoryMessageBodies -> hydrates L2 cache to full_downloaded
				const { call: callBodies } = await scenario({
					ownerResponse: {
						status: 200,
						body: {
							result: {
								data: {
									availability: "available",
									bodies: [{ messageId: "m2", content: "FULL REMOTE BODY" }],
									notice: null,
								},
							},
						},
					},
					extraDependencies: {
						lastReadWorkspaceBoardStore: boardCacheStore,
						taskConversationHistoryCacheStore: historyCacheStore,
					},
				});
				const bodyRes = await callBodies("/api/trpc/runtime.getTaskConversationHistoryMessageBodies", {
					workspaceId: qualified,
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						workspaceTaskId: "t1",
						taskConversationSessionId: "t1",
						snapshotHeadCursor: "head-1",
						locators: [{ messageId: "m2", segmentThreadId: null, byteOffset: 100, subIndex: 0 }],
					}),
				});
				expect(bodyRes.status).toBe(200);
				await historyCacheStore.flush();

				cached = await historyCacheStore.read({
					workspaceId: qualified,
					workspaceTaskId: "t1",
					taskConversationSessionId: "t1",
				});
				expect(cached?.completeness).toBe("full_downloaded");
				expect(cached?.messages.find((m) => m.id === "m2")?.content).toBe("FULL REMOTE BODY");

				// 401 from owning instance purges L2 conversation history cache immediately
				const { call: callRevoked } = await scenario({
					ownerResponse: { status: 401, body: { error: "revoked" } },
					extraDependencies: {
						lastReadWorkspaceBoardStore: boardCacheStore,
						taskConversationHistoryCacheStore: historyCacheStore,
					},
				});
				const revokedRes = await callRevoked(
					`/api/trpc/runtime.getTaskConversationHistoryPage?input=${pageInput}`,
					{
						workspaceId: qualified,
					},
				);
				expect(revokedRes.status).toBe(401);
				expect(
					await historyCacheStore.read({
						workspaceId: qualified,
						workspaceTaskId: "t1",
						taskConversationSessionId: "t1",
					}),
				).toBeNull();

				// 只读 POST（getTaskConversationHistoryMessageBodies）遇到对端入口 500 应返回 BAD_GATEWAY 而非「结果未确认」写入错误
				const { call: callIngress500 } = await scenario({
					ownerResponse: { status: 500, body: { error: "upstream ingress crash" } },
					extraDependencies: {
						lastReadWorkspaceBoardStore: boardCacheStore,
						taskConversationHistoryCacheStore: historyCacheStore,
					},
				});
				const ingress500Res = await callIngress500("/api/trpc/runtime.getTaskConversationHistoryMessageBodies", {
					workspaceId: qualified,
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						workspaceTaskId: "t1",
						taskConversationSessionId: "t1",
						snapshotHeadCursor: "head-1",
						locators: [{ messageId: "m2", segmentThreadId: null, byteOffset: 100, subIndex: 0 }],
					}),
				});
				expect(ingress500Res.status).toBe(502);
				expect(JSON.stringify(ingress500Res.body)).toContain("BAD_GATEWAY");
				expect(JSON.stringify(ingress500Res.body)).not.toContain("可能已经写入");

				// 请求在途期间若另一并发请求触发撤权（purgeGeneration 前进），转发器拒绝把撤权前的 200 响应交回浏览器
				let releaseStaleUpstream!: () => void;
				const staleUpstreamGate = new Promise<void>((resolve) => {
					releaseStaleUpstream = resolve;
				});
				const { call: callDuringRevocation } = await scenario({
					extraDependencies: {
						lastReadWorkspaceBoardStore: boardCacheStore,
						taskConversationHistoryCacheStore: historyCacheStore,
						fetchFromOwningInstance: async () => {
							await staleUpstreamGate;
							return new Response(
								JSON.stringify({
									result: {
										data: {
											availability: "available",
											messages: [{ id: "leaked", role: "assistant", content: "LEAKED", createdAt: 1 }],
											nextCursor: null,
											notice: null,
										},
									},
								}),
								{ status: 200, headers: { "content-type": "application/json" } },
							);
						},
					},
				});
				const inFlightPromise = callDuringRevocation(
					`/api/trpc/runtime.getTaskConversationHistoryPage?input=${pageInput}`,
					{ workspaceId: qualified },
				);
				await new Promise((r) => setTimeout(r, 20));
				await historyCacheStore.removeAllOfPeer(OWNER);
				releaseStaleUpstream();
				const postRevocationRes = await inFlightPromise;
				expect(postRevocationRes.status).toBe(401);
				expect(JSON.stringify(postRevocationRes.body)).not.toContain("LEAKED");
			} finally {
				cacheDir.cleanup();
			}
		});

		it("下游客户端取消只读 GET 转发时立即中止上游 fetch 且不重试；POST 写请求不因下游断连提前取消", async () => {
			let upstreamGetCalls = 0;
			let upstreamGetAborted = false;
			let markUpstreamGetStarted = () => {};
			const upstreamGetStarted = new Promise<void>((resolve) => {
				markUpstreamGetStarted = resolve;
			});
			let markUpstreamGetAborted = () => {};
			const upstreamGetAbortedPromise = new Promise<void>((resolve) => {
				markUpstreamGetAborted = resolve;
			});
			const getScenario = await scenario({
				extraDependencies: {
					fetchFromOwningInstance: (_url, init) => {
						upstreamGetCalls += 1;
						markUpstreamGetStarted();
						return new Promise<Response>((_resolve, reject) => {
							init?.signal?.addEventListener(
								"abort",
								() => {
									upstreamGetAborted = true;
									markUpstreamGetAborted();
									reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
								},
								{ once: true },
							);
						});
					},
				},
			});
			const downstreamAbort = new AbortController();
			const downstreamFetch = getScenario
				.call("/api/trpc/workspace.getState?batch=1&input=%7B%7D", {
					workspaceId: qualified,
					signal: downstreamAbort.signal,
				})
				.catch(() => undefined);
			await upstreamGetStarted;
			downstreamAbort.abort();
			await Promise.all([upstreamGetAbortedPromise, downstreamFetch]);
			expect(upstreamGetAborted).toBe(true);
			expect(upstreamGetCalls).toBe(1);

			// POST 写请求：下游断连不提前取消上游（保留结果未确认语义）。
			let upstreamPostSignal: AbortSignal | null | undefined;
			let resolveUpstreamPost!: (response: Response) => void;
			let markUpstreamPostStarted = () => {};
			const upstreamPostStarted = new Promise<void>((resolve) => {
				markUpstreamPostStarted = resolve;
			});
			const postScenario = await scenario({
				extraDependencies: {
					fetchFromOwningInstance: (_url, init) => {
						upstreamPostSignal = init?.signal;
						markUpstreamPostStarted();
						return new Promise<Response>((resolve) => {
							resolveUpstreamPost = resolve;
						});
					},
				},
			});
			const postAbort = new AbortController();
			const postFetch = postScenario
				.call("/api/trpc/taskCardAction.appendTaskComment?batch=1", {
					workspaceId: qualified,
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ "0": { taskId: "6fb5e", text: "hi" } }),
					signal: postAbort.signal,
				})
				.catch(() => undefined);
			await upstreamPostStarted;
			postAbort.abort();
			await postFetch;
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(upstreamPostSignal?.aborted).toBe(false);
			resolveUpstreamPost(
				new Response(JSON.stringify([{ result: { data: {} } }]), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		});

		it("GET 首次建连失败重试后若第二次超时，返回 HTTP 504 GATEWAY_TIMEOUT 而非 SERVICE_UNAVAILABLE", async () => {
			let attempt = 0;
			const retryTimeoutScenario = await scenario({
				extraDependencies: {
					fetchFromOwningInstance: async () => {
						attempt += 1;
						if (attempt === 1) {
							const connRefused = Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
							throw Object.assign(new TypeError("fetch failed"), { cause: connRefused });
						}
						throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
					},
				},
			});
			const result = await retryTimeoutScenario.call("/api/trpc/workspace.getState?batch=1&input=%7B%7D", {
				workspaceId: qualified,
			});
			expect(attempt).toBe(2);
			expect(result.status).toBe(504);
			expect(result.body).toEqual([
				expect.objectContaining({
					error: expect.objectContaining({
						data: expect.objectContaining({ code: "GATEWAY_TIMEOUT" }),
					}),
				}),
			]);
		});
	});
});
