import {
	createServer as createHttpServer,
	type Server as HttpServer,
	request as httpRequest,
	type IncomingHttpHeaders,
} from "node:http";
import { connect as connectTcp, type Socket } from "node:net";
import type * as NodeOs from "node:os";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	collectKanbanCliInvocationEnvironmentActorClaims,
	decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../../../src/core/kanban-cli-invocation-environment-actor-claims";
import {
	KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME,
	KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
} from "../../../src/core/kanban-web-ui-page-load-request-origin-nonce";
import { encodePeerKanbanInstancePairingCode } from "../../../src/core/peer-kanban-instance-access-contract";
import { verifyKanbanWebUiPageLoadRequestOriginNonceRequestHeaderValue } from "../../../src/inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
import { listIssuedPeerKanbanInstanceAccessGrants } from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { clearRuntimePeerKanbanInstanceTracking } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import { hasBrowserRequestOriginHeaders } from "../../../src/server/browser-request-origin-headers";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";

// 文件内核锁的目录按操作系统账号定位（不跟 HOME）：测试里定向到隔离 HOME，不在真实账号的锁目录留下数据库。
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const httpServers: HttpServer[] = [];
const sockets: Socket[] = [];
const trackedPeerIds: string[] = [];
const tempDirs: Array<{ cleanup: () => void }> = [];

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.destroy();
	await Promise.all(
		httpServers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
	for (const peerId of trackedPeerIds.splice(0)) clearRuntimePeerKanbanInstanceTracking(peerId);
	for (const dir of tempDirs.splice(0)) dir.cleanup();
	vi.unstubAllEnvs();
});

function createValidCliActorClaimsHeaderValue(): string {
	return encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
		collectKanbanCliInvocationEnvironmentActorClaims({
			environment: {
				KANBAN_TASK_ID: "2b803",
				KANBAN_HOOK_WORKSPACE_ID: "cline-kanban",
				KANBAN_TASK_CONVERSATION_SESSION_ID: "2b803",
			},
			invokingKanbanCliCodeVersion: "test-version",
			invokingProcessWorkingDirectory: null,
		}),
	);
}

async function startLocalAdminTrpcHttpServer(): Promise<{
	baseUrl: string;
	port: number;
	getLastReceivedHeaders: () => IncomingHttpHeaders | null;
}> {
	let lastReceivedHeaders: IncomingHttpHeaders | null = null;
	const trpcHttpHandler = createHTTPHandler({
		basePath: "/api/trpc/",
		router: runtimeAppRouter,
		createContext: async ({ req }) => {
			lastReceivedHeaders = { ...req.headers };
			return {
				requestedWorkspaceId: null,
				workspaceScope: null,
				peerKanbanInstanceAccessorPrincipal: null,
				hasBrowserRequestOriginHeaders: hasBrowserRequestOriginHeaders(req.headers),
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
						req.headers[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME],
					),
					webUiPageLoadRequestOriginNonceVerificationStatus:
						verifyKanbanWebUiPageLoadRequestOriginNonceRequestHeaderValue(
							req.headers[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME],
						),
				},
			} as unknown as RuntimeTrpcContext;
		},
	});
	const server = createHttpServer((req, res) => {
		void trpcHttpHandler(req, res);
	});
	httpServers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		baseUrl: `http://127.0.0.1:${port}/api/trpc`,
		port,
		getLastReceivedHeaders: () => lastReceivedHeaders,
	};
}

async function sendRawHttpPost(
	port: number,
	path: string,
	headers: Record<string, string>,
	body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const serializedBody = JSON.stringify(body);
	return await new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port,
				path,
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": String(Buffer.byteLength(serializedBody)),
					...headers,
				},
			},
			(res) => {
				let responseText = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					responseText += chunk;
				});
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						json: JSON.parse(responseText) as Record<string, unknown>,
					});
				});
			},
		);
		req.on("error", reject);
		req.write(serializedBody);
		req.end();
	});
}

async function sendDuplicateSecFetchModeCorsRawTcpPost(
	port: number,
	path: string,
	body: unknown,
): Promise<{ status: number; rawBody: string }> {
	const serializedBody = JSON.stringify(body);
	return await new Promise((resolve, reject) => {
		const socket = connectTcp({ host: "127.0.0.1", port }, () => {
			socket.write(
				[
					`POST ${path} HTTP/1.1`,
					`Host: 127.0.0.1:${port}`,
					"Content-Type: application/json",
					"Sec-Fetch-Mode: cors",
					"Sec-Fetch-Mode: cors",
					`Content-Length: ${Buffer.byteLength(serializedBody)}`,
					"Connection: close",
					"",
					serializedBody,
				].join("\r\n"),
			);
		});
		sockets.push(socket);
		let rawResponse = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			rawResponse += chunk;
		});
		socket.on("error", reject);
		socket.on("end", () => {
			const headerBoundary = rawResponse.indexOf("\r\n\r\n");
			const statusLine = rawResponse.slice(0, rawResponse.indexOf("\r\n"));
			const status = Number.parseInt(statusLine.split(" ")[1] ?? "0", 10);
			resolve({
				status,
				rawBody: headerBoundary === -1 ? "" : rawResponse.slice(headerBoundary + 4),
			});
		});
	});
}

async function startStubOwningHandshakeServer(owningPeerId: string): Promise<string> {
	const server = createHttpServer((req, res) => {
		if ((req.url ?? "").startsWith("/api/trpc/peerInstanceAccess.handshakeWithOwningInstance")) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					result: {
						data: {
							owningPersistentKanbanInstanceId: owningPeerId,
							owningDisplayName: "Stub-Owning-Instance",
							owningPeerProtocolVersion: 1,
							owningKanbanRuntimeCodeVersion: "test-version",
							grantId: "grant-stub-1",
							grantedPermissionLevel: "operate",
							acceptsNewTasksFromPeerInstances: true,
							releasesTasksToPeerInstances: false,
						},
					},
				}),
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	httpServers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return `http://127.0.0.1:${port}`;
}

describe("hasBrowserRequestOriginHeaders 纯函数矩阵", () => {
	it.each<{ label: string; headers: IncomingHttpHeaders }>([
		{ label: "无任何浏览器头（curl / http.request）", headers: { host: "127.0.0.1:3484" } },
		{ label: "裸单值 sec-fetch-mode: cors", headers: { "sec-fetch-mode": "cors" } },
		{
			label: "带 RFC 9110 HTTP OWS（空格/制表符）的小写单值 sec-fetch-mode: cors",
			headers: { "sec-fetch-mode": " \tcors\t " },
		},
		{
			label: "Node 22 undici 默认 fetch 头 + CLI 行动者声明头",
			headers: {
				host: "127.0.0.1:3484",
				connection: "keep-alive",
				"content-type": "application/json",
				accept: "*/*",
				"accept-language": "*",
				"sec-fetch-mode": "cors",
				"user-agent": "node",
				"accept-encoding": "gzip, deflate",
				[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]:
					createValidCliActorClaimsHeaderValue(),
			},
		},
		{
			label: "显式 undefined 浏览器头 + 单值 sec-fetch-mode: cors",
			headers: {
				origin: undefined,
				"sec-fetch-site": undefined,
				"sec-fetch-dest": undefined,
				"sec-fetch-user": undefined,
				referer: undefined,
				"sec-fetch-mode": "cors",
			},
		},
	])("非浏览器来源放行：$label", ({ headers }) => {
		expect(hasBrowserRequestOriginHeaders(headers)).toBe(false);
	});

	it.each<{ label: string; headers: IncomingHttpHeaders }>([
		{ label: "同源 origin", headers: { origin: "http://127.0.0.1:3484" } },
		{ label: "跨源 origin", headers: { origin: "https://evil.example" } },
		{ label: '沙箱 iframe / opaque origin ("null")', headers: { origin: "null" } },
		{ label: "空字符串 origin（fail-closed）", headers: { origin: "" } },
		{
			label: "origin + sec-fetch-mode: cors",
			headers: { origin: "http://127.0.0.1:3484", "sec-fetch-mode": "cors" },
		},
		{ label: "sec-fetch-site: same-origin", headers: { "sec-fetch-site": "same-origin" } },
		{ label: "sec-fetch-site: same-site", headers: { "sec-fetch-site": "same-site" } },
		{ label: "sec-fetch-site: cross-site", headers: { "sec-fetch-site": "cross-site" } },
		{ label: "sec-fetch-site: none", headers: { "sec-fetch-site": "none" } },
		{
			label: "sec-fetch-site + sec-fetch-mode: cors",
			headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" },
		},
		{ label: "sec-fetch-dest: empty", headers: { "sec-fetch-dest": "empty" } },
		{ label: "sec-fetch-dest: document", headers: { "sec-fetch-dest": "document" } },
		{
			label: "sec-fetch-dest + sec-fetch-mode: cors",
			headers: { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" },
		},
		{ label: "sec-fetch-user: ?1", headers: { "sec-fetch-user": "?1" } },
		{ label: "referer", headers: { referer: "http://127.0.0.1:3484/" } },
		{
			label: "referer + sec-fetch-mode: cors",
			headers: { referer: "http://127.0.0.1:3484/", "sec-fetch-mode": "cors" },
		},
		{ label: "非裸 undici sec-fetch-mode: no-cors", headers: { "sec-fetch-mode": "no-cors" } },
		{ label: "非裸 undici sec-fetch-mode: same-origin", headers: { "sec-fetch-mode": "same-origin" } },
		{ label: "非裸 undici sec-fetch-mode: navigate", headers: { "sec-fetch-mode": "navigate" } },
		{ label: "非裸 undici sec-fetch-mode: websocket", headers: { "sec-fetch-mode": "websocket" } },
		{ label: "非标准大写的 sec-fetch-mode: CORS（fail-closed）", headers: { "sec-fetch-mode": "CORS" } },
		{ label: "非标准大小写的 sec-fetch-mode: Cors（fail-closed）", headers: { "sec-fetch-mode": "Cors" } },
		{
			label: "带非 HTTP OWS 空白的 sec-fetch-mode（NBSP，fail-closed）",
			headers: { "sec-fetch-mode": "\u00a0cors" },
		},
		{ label: "带非 HTTP OWS 控制空白的 sec-fetch-mode（VT，fail-closed）", headers: { "sec-fetch-mode": "\vcors" } },
		{ label: "空字符串 sec-fetch-mode（fail-closed）", headers: { "sec-fetch-mode": "" } },
		{ label: "重复合并后的 sec-fetch-mode: cors, cors", headers: { "sec-fetch-mode": "cors, cors" } },
		{ label: "多值 sec-fetch-mode: cors, no-cors", headers: { "sec-fetch-mode": "cors, no-cors" } },
		{
			label: "数组形式 sec-fetch-mode（fail-closed）",
			headers: { "sec-fetch-mode": ["cors"] } as unknown as IncomingHttpHeaders,
		},
	])("真实浏览器或可疑来源头必判为 true：$label", ({ headers }) => {
		expect(hasBrowserRequestOriginHeaders(headers)).toBe(true);
	});
});

describe("真实 Node fetch 与 HTTP 请求头矩阵下的本机 Nonce 守卫", () => {
	it("真实 Node fetch（undici 默认 sec-fetch-mode: cors）+ CLI 头可无 Nonce 通过全部 8 个敏感写 procedure", async () => {
		const home = createTempDir("kanban-peer-undici-cli-all8-");
		tempDirs.push(home);
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const server = await startLocalAdminTrpcHttpServer();
		const owningPeerId = "peer2b803abc";
		trackedPeerIds.push(owningPeerId);
		const stubOwningUrl = await startStubOwningHandshakeServer(owningPeerId);
		const cliHeaders = {
			"content-type": "application/json",
			[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: createValidCliActorClaimsHeaderValue(),
		};

		const postAsCli = async (procedure: string, input?: Record<string, unknown>) => {
			const response = await fetch(`${server.baseUrl}/peerInstanceAccess.${procedure}`, {
				method: "POST",
				headers: cliHeaders,
				...(input === undefined ? {} : { body: JSON.stringify(input) }),
			});
			const json = (await response.json()) as { result?: { data?: Record<string, unknown> }; error?: unknown };
			return { status: response.status, json };
		};

		// 1. updateLocalInstanceSettings — 同时实证当前 Node fetch 确实在网络层发送了 sec-fetch-mode: cors
		const settingsRes = await postAsCli("updateLocalInstanceSettings", {
			acceptsNewTasksFromPeerInstances: true,
		});
		expect(settingsRes.status, JSON.stringify(settingsRes.json)).toBe(200);
		const observedHeaders = server.getLastReceivedHeaders();
		expect(observedHeaders?.["sec-fetch-mode"]).toBe("cors");
		expect(observedHeaders?.origin).toBeUndefined();
		expect(observedHeaders?.["sec-fetch-site"]).toBeUndefined();
		expect(observedHeaders?.["sec-fetch-dest"]).toBeUndefined();
		expect(observedHeaders?.referer).toBeUndefined();

		// 2. issueGrant
		const issuedRes = await postAsCli("issueGrant", {
			accessorDisplayName: "CLI-Node22",
			permissionLevel: "read",
		});
		expect(issuedRes.status, JSON.stringify(issuedRes.json)).toBe(200);
		const grantId = (issuedRes.json.result?.data?.grant as { grantId: string }).grantId;

		// 3. setGrantPermissionLevel
		const upgradedRes = await postAsCli("setGrantPermissionLevel", {
			grantId,
			permissionLevel: "operate",
		});
		expect(upgradedRes.status, JSON.stringify(upgradedRes.json)).toBe(200);

		// 4. revokeGrant
		const revokedRes = await postAsCli("revokeGrant", { grantId });
		expect(revokedRes.status, JSON.stringify(revokedRes.json)).toBe(200);

		// 5. rotateSelfSignedIngressTlsCertificate
		const rotatedRes = await postAsCli("rotateSelfSignedIngressTlsCertificate", {});
		expect(rotatedRes.status, JSON.stringify(rotatedRes.json)).toBe(200);

		// 6. pairWithOwningInstance
		const pairingCode = encodePeerKanbanInstancePairingCode({
			pairingCodeVersion: 1,
			owningPersistentKanbanInstanceId: owningPeerId,
			owningDisplayName: "Stub-Owning-Instance",
			grantId: "grant-stub-1",
			accessToken: "t".repeat(48),
		});
		const pairedRes = await postAsCli("pairWithOwningInstance", {
			ingressBaseUrl: stubOwningUrl,
			pairingCode,
		});
		expect(pairedRes.status, JSON.stringify(pairedRes.json)).toBe(200);

		// 7. updatePairedPeerEndpoints
		const updatedEndpointsRes = await postAsCli("updatePairedPeerEndpoints", {
			instance: owningPeerId,
			endpointSelectionMode: "manual",
			skipHandshakeVerification: true,
		});
		expect(updatedEndpointsRes.status, JSON.stringify(updatedEndpointsRes.json)).toBe(200);

		// 8. removePairedPeer
		const removedRes = await postAsCli("removePairedPeer", { instance: owningPeerId });
		expect(removedRes.status, JSON.stringify(removedRes.json)).toBe(200);
		expect(removedRes.json.result?.data?.removed).toBe(true);
	});

	it("裸 Node fetch 显式声明 requireVerifiedWebUiPageLoadNonce=true 但缺 Nonce 时仍返回 403 FORBIDDEN", async () => {
		const home = createTempDir("kanban-peer-undici-explicit-nonce-");
		tempDirs.push(home);
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const server = await startLocalAdminTrpcHttpServer();
		const response = await fetch(`${server.baseUrl}/peerInstanceAccess.issueGrant`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				accessorDisplayName: "Should-Fail",
				permissionLevel: "read",
				requireVerifiedWebUiPageLoadNonce: true,
			}),
		});
		expect(response.status).toBe(403);
		expect(await listIssuedPeerKanbanInstanceAccessGrants()).toEqual([]);
	});

	it("真实 HTTP 请求携带任意浏览器来源头且缺 Nonce 时一律 403 FORBIDDEN 且不写入状态", async () => {
		const home = createTempDir("kanban-peer-http-browser-headers-rejected-");
		tempDirs.push(home);
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const server = await startLocalAdminTrpcHttpServer();
		const payload = { accessorDisplayName: "Browser-No-Nonce", permissionLevel: "act_as_user" };

		const rejectedCases: Array<{ label: string; headers: Record<string, string> }> = [
			{ label: "同源 Origin", headers: { origin: `http://127.0.0.1:${server.port}`, "sec-fetch-mode": "cors" } },
			{ label: '沙箱 iframe Origin: "null"', headers: { origin: "null", "sec-fetch-mode": "cors" } },
			{ label: "仅 Sec-Fetch-Site", headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" } },
			{ label: "仅 Sec-Fetch-Dest", headers: { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" } },
			{ label: "仅 Sec-Fetch-User", headers: { "sec-fetch-user": "?1" } },
			{ label: "仅 Referer", headers: { referer: `http://127.0.0.1:${server.port}/`, "sec-fetch-mode": "cors" } },
			{ label: "非默认 Sec-Fetch-Mode: no-cors", headers: { "sec-fetch-mode": "no-cors" } },
			{ label: "非默认 Sec-Fetch-Mode: same-origin", headers: { "sec-fetch-mode": "same-origin" } },
			{ label: "非默认 Sec-Fetch-Mode: navigate", headers: { "sec-fetch-mode": "navigate" } },
		];

		for (const testCase of rejectedCases) {
			const res = await sendRawHttpPost(
				server.port,
				"/api/trpc/peerInstanceAccess.issueGrant",
				testCase.headers,
				payload,
			);
			expect(res.status, `${testCase.label}: ${JSON.stringify(res.json)}`).toBe(403);
		}

		// 真实 Node fetch 指定 mode="same-origin" 时，网络层发送 sec-fetch-mode: same-origin（非默认 cors），必须 403 拒绝。
		const sameOriginFetchRes = await fetch(`${server.baseUrl}/peerInstanceAccess.issueGrant`, {
			method: "POST",
			mode: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
		expect(sameOriginFetchRes.status).toBe(403);
		expect(server.getLastReceivedHeaders()?.["sec-fetch-mode"]).toBe("same-origin");

		// 重复发送两条 Sec-Fetch-Mode: cors（Node 解析为 "cors, cors"）同样按可疑头拒绝。
		const duplicateModeRes = await sendDuplicateSecFetchModeCorsRawTcpPost(
			server.port,
			"/api/trpc/peerInstanceAccess.issueGrant",
			payload,
		);
		expect(duplicateModeRes.status, duplicateModeRes.rawBody).toBe(403);

		expect(await listIssuedPeerKanbanInstanceAccessGrants()).toEqual([]);
	});

	it("浏览器来源：未知 Nonce 返 412 PRECONDITION_FAILED；合法 Nonce 放行；无论是否显式传校验标志，伪造 CLI 头必拒 403 FORBIDDEN", async () => {
		const home = createTempDir("kanban-peer-http-browser-nonce-lifecycle-");
		tempDirs.push(home);
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const server = await startLocalAdminTrpcHttpServer();
		const fullBrowserHeaders = {
			origin: `http://127.0.0.1:${server.port}`,
			"sec-fetch-site": "same-origin",
			"sec-fetch-mode": "cors",
			"sec-fetch-dest": "empty",
			referer: `http://127.0.0.1:${server.port}/`,
		};

		// 1. 未知/未签发 Nonce -> 412 PRECONDITION_FAILED（真实重启失效覆盖见双实例集成测试）
		const unknownNonceRes = await sendRawHttpPost(
			server.port,
			"/api/trpc/peerInstanceAccess.issueGrant",
			{
				...fullBrowserHeaders,
				[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: "never-issued-unknown-nonce",
			},
			{
				accessorDisplayName: "Unknown-Nonce",
				permissionLevel: "read",
				requireVerifiedWebUiPageLoadNonce: true,
			},
		);
		expect(unknownNonceRes.status, JSON.stringify(unknownNonceRes.json)).toBe(412);
		expect(JSON.stringify(unknownNonceRes.json)).toContain(
			KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
		);

		// 2. 向 runtime 签发真实页面加载 Nonce
		const issuedNonceResponse = await fetch(`${server.baseUrl}/runtime.issueKanbanWebUiPageLoadRequestOriginNonce`, {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		expect(issuedNonceResponse.status).toBe(200);
		const issuedNoncePayload = (await issuedNonceResponse.json()) as {
			result: { data: { kanbanWebUiPageLoadIssuedRequestOriginNonce: string } };
		};
		const verifiedNonce = issuedNoncePayload.result.data.kanbanWebUiPageLoadIssuedRequestOriginNonce;

		// 3. 浏览器伪造有效 CLI 声明头：攻击者省略 requireVerifiedWebUiPageLoadNonce（无 Nonce / 带合法 Nonce）均必拒 403
		const validCliHeaderValue = createValidCliActorClaimsHeaderValue();
		expect(
			decodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(validCliHeaderValue)
				.cliActorClaimsRequestHeaderStatus,
		).toBe("present");
		const spoofedCliWithoutNonceOrFlagRes = await sendRawHttpPost(
			server.port,
			"/api/trpc/peerInstanceAccess.issueGrant",
			{
				...fullBrowserHeaders,
				[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: validCliHeaderValue,
			},
			{
				accessorDisplayName: "Spoofed-CLI-No-Nonce-No-Flag",
				permissionLevel: "act_as_user",
			},
		);
		expect(spoofedCliWithoutNonceOrFlagRes.status, JSON.stringify(spoofedCliWithoutNonceOrFlagRes.json)).toBe(403);
		expect(JSON.stringify(spoofedCliWithoutNonceOrFlagRes.json)).toContain(
			"高危跨实例管理操作需要已校验的本机页面加载 Nonce",
		);

		const spoofedValidCliWithoutFlagRes = await sendRawHttpPost(
			server.port,
			"/api/trpc/peerInstanceAccess.issueGrant",
			{
				...fullBrowserHeaders,
				[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: verifiedNonce,
				[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: validCliHeaderValue,
			},
			{
				accessorDisplayName: "Spoofed-Valid-CLI-No-Flag",
				permissionLevel: "act_as_user",
			},
		);
		expect(spoofedValidCliWithoutFlagRes.status, JSON.stringify(spoofedValidCliWithoutFlagRes.json)).toBe(403);
		expect(JSON.stringify(spoofedValidCliWithoutFlagRes.json)).toContain(
			"高危跨实例管理操作需要已校验的本机页面加载 Nonce",
		);

		const spoofedValidCliWithFlagRes = await sendRawHttpPost(
			server.port,
			"/api/trpc/peerInstanceAccess.issueGrant",
			{
				...fullBrowserHeaders,
				[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: verifiedNonce,
				[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: validCliHeaderValue,
			},
			{
				accessorDisplayName: "Spoofed-Valid-CLI-With-Flag",
				permissionLevel: "act_as_user",
				requireVerifiedWebUiPageLoadNonce: true,
			},
		);
		expect(spoofedValidCliWithFlagRes.status, JSON.stringify(spoofedValidCliWithFlagRes.json)).toBe(403);
		expect(JSON.stringify(spoofedValidCliWithFlagRes.json)).toContain(
			"高危跨实例管理操作需要已校验的本机页面加载 Nonce",
		);

		// 4. 浏览器带合法 Nonce 但伪造畸形 CLI 声明头（省略 requireVerifiedWebUiPageLoadNonce）-> 403 FORBIDDEN
		const spoofedMalformedCliRes = await sendRawHttpPost(
			server.port,
			"/api/trpc/peerInstanceAccess.issueGrant",
			{
				...fullBrowserHeaders,
				[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: verifiedNonce,
				[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]: "not-valid-base64url-json",
			},
			{
				accessorDisplayName: "Spoofed-Malformed-CLI",
				permissionLevel: "act_as_user",
			},
		);
		expect(spoofedMalformedCliRes.status, JSON.stringify(spoofedMalformedCliRes.json)).toBe(403);
		expect(JSON.stringify(spoofedMalformedCliRes.json)).toContain("高危跨实例管理操作需要已校验的本机页面加载 Nonce");
		expect(await listIssuedPeerKanbanInstanceAccessGrants()).toEqual([]);

		// 5. 浏览器带合法 Nonce 且无 CLI 声明头 -> 200 OK
		const allowedBrowserRes = await sendRawHttpPost(
			server.port,
			"/api/trpc/peerInstanceAccess.issueGrant",
			{
				...fullBrowserHeaders,
				[KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_REQUEST_HEADER_NAME]: verifiedNonce,
			},
			{
				accessorDisplayName: "Legit-Web-UI",
				permissionLevel: "operate",
				requireVerifiedWebUiPageLoadNonce: true,
			},
		);
		expect(allowedBrowserRes.status, JSON.stringify(allowedBrowserRes.json)).toBe(200);
		expect(await listIssuedPeerKanbanInstanceAccessGrants()).toHaveLength(1);
	});
});
