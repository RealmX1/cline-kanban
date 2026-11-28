import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE } from "../../../src/core/kanban-web-ui-page-load-request-origin-nonce";
import type { KanbanWebUiPageLoadRequestOriginNonceVerificationStatus } from "../../../src/inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
import type { PairedPeerKanbanInstanceRecordWithAccessToken } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import type { PeerKanbanInstanceLastReadWorkspaceBoardStore } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import { forwardTrpcHttpRequestToOwningPeerKanbanInstanceWhenWorkspaceIdIsQualified } from "../../../src/server/peer-kanban-instance-trpc-request-forwarder";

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
		ownerResponse?: { status: number; body: unknown };
		nonceStatus?: KanbanWebUiPageLoadRequestOriginNonceVerificationStatus;
		paired?: boolean;
		ownerReachable?: boolean;
		lastReadWorkspaceBoardStore?: PeerKanbanInstanceLastReadWorkspaceBoardStore;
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
				response.writeHead(ownerResponse.status, { "content-type": "application/json" });
				response.end(JSON.stringify(ownerResponse.body));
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
		return { status: response.status, body: (await response.json()) as unknown, handledByForwarder };
	};
	return { call, ownerRequests };
}

const qualified = `${OWNER}~cline-kanban`;

describe("聚合方的 tRPC 转发", () => {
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
});
