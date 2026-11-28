import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import {
	doesPeerKanbanInstanceAccessPermissionLevelSatisfy,
	type PeerKanbanInstanceAccessorPrincipal,
	type PeerKanbanInstanceIngressListenerSettings,
} from "../core/peer-kanban-instance-access-contract";
import { authenticatePeerKanbanInstanceAccessGrantByAccessToken } from "../peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { recordActivePeerKanbanInstanceIngressListener } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-listener-status";
import { readPeerKanbanInstanceAccessLocalSettings } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { extractBearerToken } from "../security/passcode-manager";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../trpc/app-router";
import { withCompressedHttpResponses } from "./http-response-compression";

// 对端入口：所属实例上只服务其他 Kanban 实例的独立监听。与浏览器主端口的差别：
// - 每个请求都必须带本实例签发、未撤销的 grant 令牌；没有「本机免鉴权」这回事。
// - 带 Origin 头的请求一律拒绝：实例间请求由 runtime 发出、不带 Origin，浏览器因此无法跨站冒用令牌。
// - 只挂 tRPC（以及后续阶段的状态流与终端升级），不提供静态页面，也不接受口令会话 cookie。
// - 鉴权结果作为来访身份进 tRPC 上下文，由基座中间件按分类表逐 procedure 默认拒绝。
// - 请求里的页面 nonce 与 CLI 声明头不被采信（上下文里合成为 absent）：它们指向来访实例的本地状态，
//   在本机解析会按撞号的 workspace / task ID 误归到别的卡。
// 入口从不把请求再转给第三个实例。

export type PeerKanbanInstanceIngressRequestAuthenticationResult =
	| { authenticated: true; principal: PeerKanbanInstanceAccessorPrincipal }
	| { authenticated: false; httpStatus: 401 | 403; message: string };

export async function authenticatePeerKanbanInstanceIngressRequest(
	request: Pick<IncomingMessage, "headers">,
): Promise<PeerKanbanInstanceIngressRequestAuthenticationResult> {
	if (request.headers.origin !== undefined) {
		return { authenticated: false, httpStatus: 403, message: "对端入口不接受来自浏览器页面的请求。" };
	}
	const accessToken = extractBearerToken(request.headers.authorization);
	const grant =
		accessToken === null ? null : await authenticatePeerKanbanInstanceAccessGrantByAccessToken(accessToken);
	if (!grant) {
		return { authenticated: false, httpStatus: 401, message: "需要所属实例签发且未撤销的访问令牌。" };
	}
	return {
		authenticated: true,
		principal: {
			grantId: grant.grantId,
			permissionLevel: grant.permissionLevel,
			accessorPersistentKanbanInstanceId: grant.boundAccessorPersistentKanbanInstanceId,
			accessorDisplayName: grant.boundAccessorDisplayName ?? grant.accessorDisplayNameDeclaredAtIssue,
		},
	};
}

export interface PeerKanbanInstanceIngressServerManager {
	// 让实际监听与落盘设置一致：未配置则关闭，地址变了则换监听。设置改动经它立即生效，不需要重启 runtime。
	reconcileWithPersistedSettings: () => Promise<PeerKanbanInstanceIngressListenerSettings | null>;
	close: () => Promise<void>;
}

function writeJson(response: ServerResponse, httpStatus: number, payload: unknown): void {
	response.writeHead(httpStatus, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	response.end(JSON.stringify(payload));
}

function isSameListener(
	left: PeerKanbanInstanceIngressListenerSettings | null,
	right: PeerKanbanInstanceIngressListenerSettings | null,
): boolean {
	return left?.host === right?.host && left?.port === right?.port;
}

export function createPeerKanbanInstanceIngressServerManager(deps: {
	// 鉴权与档位判定通过后的终端升级交给终端桥；不注入则入口不提供终端。
	acceptAuthenticatedTerminalWebSocketUpgrade?: (
		request: IncomingMessage,
		socket: Socket,
		head: Buffer,
		options: { clientIdPrefix: string },
	) => void;
	createTrpcContextForPeerKanbanInstanceAccessor: (
		request: IncomingMessage,
		principal: PeerKanbanInstanceAccessorPrincipal,
	) => Promise<RuntimeTrpcContext>;
	warn: (message: string) => void;
}): PeerKanbanInstanceIngressServerManager {
	const principalByRequest = new WeakMap<IncomingMessage, PeerKanbanInstanceAccessorPrincipal>();
	const trpcHttpHandler = createHTTPHandler({
		basePath: "/api/trpc/",
		router: runtimeAppRouter,
		createContext: async ({ req }) => {
			const principal = principalByRequest.get(req);
			// 鉴权在进 tRPC 之前完成；走到这里却没有身份只可能是接线错误，必须失败关闭。
			if (!principal) throw new Error("对端入口请求缺少已鉴权的来访身份。");
			return await deps.createTrpcContextForPeerKanbanInstanceAccessor(req, principal);
		},
	});
	const requestListener = withCompressedHttpResponses(async (request: IncomingMessage, response: ServerResponse) => {
		try {
			const authentication = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (!authentication.authenticated) {
				writeJson(response, authentication.httpStatus, { error: authentication.message });
				return;
			}
			const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
			if (!pathname.startsWith("/api/trpc/")) {
				writeJson(response, 404, { error: "Not found" });
				return;
			}
			principalByRequest.set(request, authentication.principal);
			await trpcHttpHandler(request, response);
		} catch (error) {
			deps.warn(`对端入口请求处理失败：${error instanceof Error ? error.message : String(error)}`);
			if (!response.headersSent) writeJson(response, 500, { error: "Internal error" });
			else response.end();
		}
	});

	let active: { listener: PeerKanbanInstanceIngressListenerSettings; server: Server } | null = null;
	let closed = false;
	// 串行化：并发的设置改动不能让两次换监听交错。
	let pendingReconciliation: Promise<unknown> = Promise.resolve();

	const stopActive = async (): Promise<void> => {
		const stopping = active;
		active = null;
		recordActivePeerKanbanInstanceIngressListener(null);
		if (!stopping) return;
		await new Promise<void>((resolveClose) => {
			stopping.server.close(() => resolveClose());
			stopping.server.closeAllConnections();
		});
	};

	const reconcile = async (): Promise<PeerKanbanInstanceIngressListenerSettings | null> => {
		const wanted = closed ? null : (await readPeerKanbanInstanceAccessLocalSettings()).ingressListener;
		if (isSameListener(active?.listener ?? null, wanted)) return active?.listener ?? null;
		await stopActive();
		if (!wanted) return null;
		const server = createServer(requestListener);
		// 入口上唯一接受的升级是任务终端（io / control），且要求 grant 达到 operate_and_terminal：
		// 终端能向 agent 的 TUI 直接键入，等同在所属机器上有一个 shell。状态流不经入口（聚合方用轮询读看板）。
		server.on("upgrade", (request, socket, head) => {
			const rejectUpgrade = (statusLine: string) => {
				socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			};
			void (async () => {
				const authentication = await authenticatePeerKanbanInstanceIngressRequest(request);
				if (!authentication.authenticated) {
					return rejectUpgrade(authentication.httpStatus === 401 ? "401 Unauthorized" : "403 Forbidden");
				}
				const { principal } = authentication;
				const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
				if (pathname !== "/api/terminal/io" && pathname !== "/api/terminal/control") {
					return rejectUpgrade("404 Not Found");
				}
				if (
					!deps.acceptAuthenticatedTerminalWebSocketUpgrade ||
					principal.accessorPersistentKanbanInstanceId === null ||
					!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "operate_and_terminal")
				) {
					return rejectUpgrade("403 Forbidden");
				}
				deps.acceptAuthenticatedTerminalWebSocketUpgrade(request, socket as Socket, head, {
					clientIdPrefix: `peer-${principal.accessorPersistentKanbanInstanceId}-`,
				});
			})().catch(() => socket.destroy());
		});
		try {
			await new Promise<void>((resolveListen, rejectListen) => {
				server.once("error", rejectListen);
				server.listen(wanted.port, wanted.host, () => {
					server.off("error", rejectListen);
					resolveListen();
				});
			});
		} catch (error) {
			// 入口起不来（端口被占、地址还没就绪）不能拖垮本机看板：告警后继续，本实例只是暂时不可被其他实例访问。
			deps.warn(
				`对端入口未能在 ${wanted.host}:${wanted.port} 监听，其他实例暂时无法访问本实例：${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return null;
		}
		active = { listener: wanted, server };
		recordActivePeerKanbanInstanceIngressListener(wanted);
		return wanted;
	};

	const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
		const next = pendingReconciliation.then(operation, operation);
		pendingReconciliation = next.catch(() => undefined);
		return next;
	};

	return {
		reconcileWithPersistedSettings: () => enqueue(reconcile),
		close: () =>
			enqueue(async () => {
				closed = true;
				await stopActive();
			}),
	};
}
