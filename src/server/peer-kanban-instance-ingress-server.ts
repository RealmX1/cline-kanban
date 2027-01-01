import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { TRPCError } from "@trpc/server";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import {
	doesPeerKanbanInstanceAccessPermissionLevelSatisfy,
	isPeerKanbanInstanceIngressListenerTlsEnabled,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
	type PeerKanbanInstanceAccessLocalSettings,
	type PeerKanbanInstanceAccessorPrincipal,
	type PeerKanbanInstanceAccessPermissionLevel,
	type PeerKanbanInstanceActiveIncomingConnectionCounts,
	type PeerKanbanInstanceActiveIncomingConnectionsOverview,
	type PeerKanbanInstanceIngressListenerSettings,
} from "../core/peer-kanban-instance-access-contract";
import { PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_PATHS_SERVED_REGARDLESS_OF_PROTOCOL_VERSION } from "../core/peer-kanban-instance-ingress-procedure-classification";
import type { PeerKanbanInstanceOwningAdvertisedAccess } from "../core/peer-kanban-instance-project-catalog-contract";
import { PEER_KANBAN_INSTANCE_STATE_STREAM_PATH } from "../core/peer-kanban-instance-state-stream-contract";
import { PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX } from "../core/peer-task-claim-protocol-contract";
import type { RuntimeAgentId } from "../core/runtime-agent-id-schema";
import {
	isWorkspaceHomeUserShellTerminalSessionTaskId,
	parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId,
} from "../core/user-shell-terminal-session-task-id";
import { observeNetworkServer } from "../diagnostics/network-usage";
import { DELEGATION_PATH } from "../external-delegation/remote-protocol";
import { acceptDelegationUpgrade } from "../external-delegation/remote-server";
import {
	PEER_FILE_EXCHANGE_ENTRY_FILE_PATH,
	PEER_FILE_EXCHANGE_FORMAT_HEADER,
	PEER_FILE_EXCHANGE_INBOUND_PATH,
	PEER_FILE_EXCHANGE_MANIFEST_HEADER,
	PEER_FILE_EXCHANGE_MAX_META_HEADER_BYTES,
	PEER_FILE_EXCHANGE_META_HEADER,
	PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX,
	PEER_FILE_EXCHANGE_SHA256_HEADER,
	type PeerFileExchangeInboundMetadataHeader,
	peerFileExchangeInboundMetadataHeaderSchema,
} from "../file-exchange/file-exchange-contract";
import { FileExchangePolicyError } from "../file-exchange/file-exchange-policy";
import {
	authenticatePeerKanbanInstanceAccessGrantByAccessToken,
	findIssuedPeerKanbanInstanceAccessGrantById,
} from "../peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { readLocalKanbanInstanceAdvertisedAgentSettings } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { recordPeerKanbanInstanceIngressAccess } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import {
	recordActivePeerKanbanInstanceIngressListener,
	recordPeerKanbanInstanceIngressListenerFailure,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-listener-status";
import {
	type LoadedPeerKanbanInstanceIngressTlsMaterial,
	loadConfiguredPeerIngressTlsMaterial,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-tls-certificate";
import { PeerTaskReleaseRequestRejectedError } from "../peer-kanban-instance-access/peer-task-release/peer-task-release-service";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	readPeerKanbanInstanceAccessLocalSettings,
} from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { extractBearerToken } from "../security/passcode-manager";
import { parseSingleByteRangeHeader } from "../task-file-downloads/single-byte-range";
import { handleTaskFileDownloadHttpRequest } from "../task-file-downloads/task-file-download-http-handler";
import {
	PEER_VISUALIZATION_HEADER,
	PEER_VISUALIZATION_INGRESS,
} from "../task-visualization-artifacts/peer-visualization-content";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../trpc/app-router";
import { withCompressedHttpResponses } from "./http-response-compression";
import { createTrpcInternalServerErrorDiagnosticLogger } from "./trpc-internal-server-error-diagnostic-logging";

// 对端入口：所属实例上只服务其他 Kanban 实例的独立监听。与浏览器主端口的差别：
// - 每个请求都必须带本实例签发、未撤销的 grant 令牌；没有「本机免鉴权」这回事。
// - 带 Origin 头的请求一律拒绝：实例间请求由 runtime 发出、不带 Origin，浏览器因此无法跨站冒用令牌。
// - 只挂 tRPC、已鉴权的材料与可视化读取、状态流与终端升级，不提供静态页面，也不接受口令会话 cookie。
// - 鉴权结果作为来访身份进 tRPC 上下文，由基座中间件按分类表逐 procedure 默认拒绝。

// 对端入口 HTTP/HTTPS 长连接空闲保持时长：Node 默认仅 5 秒，在跨洋/DERP 链路下会导致客户端连接池
// 每次闲置 5 秒就被对端踢断并重走数秒冷 TLS 握手；延长至 90 秒可让连续操作与轮询持续复用暖套接字。
export const PEER_KANBAN_INSTANCE_INGRESS_KEEP_ALIVE_TIMEOUT_MS = 90_000;
export const PEER_KANBAN_INSTANCE_INGRESS_HEADERS_TIMEOUT_MS = 95_000;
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
	const bearerToken = extractBearerToken(request.headers.authorization);
	const grant =
		bearerToken === null ? null : await authenticatePeerKanbanInstanceAccessGrantByAccessToken(bearerToken);
	if (!grant) {
		return { authenticated: false, httpStatus: 401, message: "需要所属实例签发且未撤销的访问令牌。" };
	}
	return {
		authenticated: true,
		principal: {
			grantId: grant.grantId,
			permissionLevel: grant.permissionLevel,
			accessorPersistentKanbanInstanceId: grant.boundAccessorPersistentKanbanInstanceId,
			// 显示名用签发 grant 时本实例管理员起的名字，不用来访方握手时自报的：它会进消息来源行与 Queue 标签，
			// 取自报值等于让来访方自己决定「我是谁」。
			accessorDisplayName: grant.accessorDisplayNameDeclaredAtIssue,
		},
	};
}

export interface PeerKanbanInstanceIngressServerManager {
	// 让实际监听与落盘设置一致：未配置则关闭，地址变了则换监听。设置改动经它立即生效，不需要重启 runtime。
	reconcileWithPersistedSettings: () => Promise<PeerKanbanInstanceIngressListenerSettings | null>;
	// grant 被撤销或降档后调用：立即断开那些 grant 已不再允许的长连接（终端）。不调用也会被定时复核发现。
	disconnectLiveConnectionsNoLongerPermittedByTheirGrant: () => Promise<void>;
	// 实时统计当前活跃的来访状态流、任务终端与二进制材料流连接数（按总计与 grantId 聚合）。
	getActiveIncomingConnections: () => PeerKanbanInstanceActiveIncomingConnectionsOverview;
	close: () => Promise<void>;
}

function writeJson(response: ServerResponse, httpStatus: number, payload: unknown): void {
	response.writeHead(httpStatus, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	response.end(JSON.stringify(payload));
}

function normalizeTlsSettingsKey(listener: PeerKanbanInstanceIngressListenerSettings | null): string {
	if (!listener?.tls || listener.tls.mode === "none") return "none";
	if (listener.tls.mode === "self_signed") return "self_signed";
	return `custom_files:${listener.tls.certFilePath}:${listener.tls.keyFilePath}`;
}

function buildLocalPeerAccessPolicySignature(
	localSettings: Pick<
		PeerKanbanInstanceAccessLocalSettings,
		| "acceptsNewTasksFromPeerInstances"
		| "releasesTasksToPeerInstances"
		| "acceptsPeerFileTransfers"
		| "acceptsDelegations"
	>,
	advertisedAgents: { defaultAgentId: RuntimeAgentId | null; installedAgentIds: RuntimeAgentId[] | undefined },
): string {
	return JSON.stringify([
		localSettings.acceptsNewTasksFromPeerInstances,
		localSettings.releasesTasksToPeerInstances,
		localSettings.acceptsPeerFileTransfers,
		localSettings.acceptsDelegations === true,
		advertisedAgents.defaultAgentId,
		advertisedAgents.installedAgentIds ?? null,
	]);
}

function isSameListener(
	left: PeerKanbanInstanceIngressListenerSettings | null,
	right: PeerKanbanInstanceIngressListenerSettings | null,
	leftTlsFingerprint: string | null,
	rightTlsFingerprint: string | null,
): boolean {
	return (
		left?.host === right?.host &&
		left?.port === right?.port &&
		normalizeTlsSettingsKey(left) === normalizeTlsSettingsKey(right) &&
		leftTlsFingerprint === rightTlsFingerprint
	);
}

// 协议号不同的来访实例只能握手和读项目目录（界面据此显示「不兼容」而不是空白）；其余请求一律拒绝。
// 来访方每个请求都带协议号头；没带的视为不兼容——握手之外没有任何请求可以不声明协议号。
export function isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(
	request: Pick<IncomingMessage, "headers">,
	procedurePaths: readonly string[],
): boolean {
	const header = request.headers[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME];
	const declared = Number.parseInt((Array.isArray(header) ? header[0] : header) ?? "", 10);
	if (declared === PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION) return true;
	return (
		procedurePaths.length > 0 &&
		procedurePaths.every((path) =>
			PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_PATHS_SERVED_REGARDLESS_OF_PROTOCOL_VERSION.has(path),
		)
	);
}

// 用户自己的 shell 终端（首页终端、卡片详情终端）不是任务的 agent 会话，任何档位的来访实例都不能接入。
export function isUserShellTerminalSessionTaskId(sessionTaskId: string): boolean {
	return (
		isWorkspaceHomeUserShellTerminalSessionTaskId(sessionTaskId) ||
		parseTaskCardIdFromTaskCardDetailUserShellTerminalSessionTaskId(sessionTaskId) !== null ||
		sessionTaskId.startsWith("__")
	);
}

const BINARY_MATERIAL_STREAM_CLAIM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const BINARY_MATERIAL_STREAM_SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const LIVE_CONNECTION_GRANT_RECHECK_INTERVAL_MS = 2_000;
const LISTEN_RETRY_INITIAL_DELAY_MS = 5_000;
const LISTEN_RETRY_MAXIMUM_DELAY_MS = 60_000;

export function createPeerKanbanInstanceIngressServerManager(deps: {
	// 鉴权与档位判定通过后的终端升级交给终端桥；不注入则入口不提供终端。
	acceptAuthenticatedTerminalWebSocketUpgrade?: (
		request: IncomingMessage,
		socket: Socket,
		head: Buffer,
		options: { clientIdPrefix: string },
	) => void;
	// 鉴权通过后的只读对端状态流升级（/api/peer-state/ws）交给 runtimeStateHub；不注入则回 404（旧端回退 HTTP 轮询）。
	acceptAuthenticatedPeerStateStreamWebSocketUpgrade?: (
		request: IncomingMessage,
		socket: Socket,
		head: Buffer,
		context: {
			principal: PeerKanbanInstanceAccessorPrincipal;
			readOwningInstanceAdvertisedAccess: () => Promise<PeerKanbanInstanceOwningAdvertisedAccess | null>;
		},
	) => void;
	onPeerAccessSettingsChanged?: () => void;
	createTrpcContextForPeerKanbanInstanceAccessor: (
		request: IncomingMessage,
		principal: PeerKanbanInstanceAccessorPrincipal,
	) => Promise<RuntimeTrpcContext>;
	warn: (message: string) => void;
	// 测试注入：缩短定时复核与监听重试的间隔。
	timing?: { liveConnectionGrantRecheckIntervalMs?: number; listenRetryInitialDelayMs?: number };
}): PeerKanbanInstanceIngressServerManager {
	const liveConnectionGrantRecheckIntervalMs =
		deps.timing?.liveConnectionGrantRecheckIntervalMs ?? LIVE_CONNECTION_GRANT_RECHECK_INTERVAL_MS;
	const listenRetryInitialDelayMs = deps.timing?.listenRetryInitialDelayMs ?? LISTEN_RETRY_INITIAL_DELAY_MS;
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
		onError: createTrpcInternalServerErrorDiagnosticLogger("peer_ingress"),
	});
	const compressedTrpcRequestListener = withCompressedHttpResponses(
		async (request: IncomingMessage, response: ServerResponse) => {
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
				const procedurePaths = decodeURIComponent(pathname.slice("/api/trpc/".length))
					.split(",")
					.filter((path) => path.length > 0);
				if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, procedurePaths)) {
					writeJson(response, 426, {
						error: "来访实例与本实例的跨实例协议版本不一致；请把两台设备升级到相同版本。",
						owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
					});
					return;
				}
				principalByRequest.set(request, authentication.principal);
				await trpcHttpHandler(request, response);
			} catch (error) {
				deps.warn(`对端入口请求处理失败：${error instanceof Error ? error.message : String(error)}`);
				if (!response.headersSent) writeJson(response, 500, { error: "Internal error" });
				else response.end();
			}
		},
	);

	let active: {
		listener: PeerKanbanInstanceIngressListenerSettings;
		tlsCertificateSha256Fingerprint: string | null;
		server: Server;
		connectedSockets: Set<Socket>;
	} | null = null;
	let closed = false;
	// 串行化：并发的设置改动不能让两次换监听交错。
	let pendingReconciliation: Promise<unknown> = Promise.resolve();
	let listenRetryTimer: NodeJS.Timeout | null = null;
	let listenRetryDelayMs = listenRetryInitialDelayMs;

	// 已升级的终端、对端状态流连接以及活跃的二进制材料流：握手/开流时的鉴权只代表那一刻。
	// grant 之后被撤销或改档，这些长连接/长传输必须及时断开（终端需 act_as_user、材料流需 operate；
	// 状态流被撤销立即断开，改档时也断开触发对方重连立即拿到最新档位）。
	const liveTerminalSocketsByGrantId = new Map<string, Set<Socket>>();
	const liveStateStreamSocketsByGrantId = new Map<
		string,
		Map<Socket, { permissionLevelAtConnect: PeerKanbanInstanceAccessPermissionLevel }>
	>();
	type LiveTransfer = {
		abort: () => void;
		minimumPermission: "operate" | "read" | "act_as_user";
		kind: "material" | "visualization" | "inbound" | "download" | "delegation";
	};
	const liveMaterialStreamsByGrantId = new Map<string, Set<LiveTransfer>>();
	let liveConnectionGrantRecheckTimer: NodeJS.Timeout | null = null;
	let lastObservedLocalPeerAccessPolicySignature: string | null = null;

	const stopLiveConnectionGrantRecheckWhenIdle = (): void => {
		if (
			liveTerminalSocketsByGrantId.size > 0 ||
			liveStateStreamSocketsByGrantId.size > 0 ||
			liveMaterialStreamsByGrantId.size > 0 ||
			!liveConnectionGrantRecheckTimer
		)
			return;
		clearInterval(liveConnectionGrantRecheckTimer);
		liveConnectionGrantRecheckTimer = null;
	};

	const ensureLiveConnectionGrantRecheckTimerRunning = (): void => {
		// 定时复核兜住所有改动授权文件的途径（包括 runtime 之外的直接改写），改权接口另外会立即触发一次。
		if (!liveConnectionGrantRecheckTimer) {
			liveConnectionGrantRecheckTimer = setInterval(() => {
				void disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
			}, liveConnectionGrantRecheckIntervalMs);
			liveConnectionGrantRecheckTimer.unref();
		}
	};

	const trackLiveMaterialStream = (grantId: string, handle: LiveTransfer): (() => void) => {
		const streams = liveMaterialStreamsByGrantId.get(grantId) ?? new Set<LiveTransfer>();
		streams.add(handle);
		liveMaterialStreamsByGrantId.set(grantId, streams);
		ensureLiveConnectionGrantRecheckTimerRunning();
		return () => {
			streams.delete(handle);
			if (streams.size === 0 && liveMaterialStreamsByGrantId.get(grantId) === streams) {
				liveMaterialStreamsByGrantId.delete(grantId);
			}
			stopLiveConnectionGrantRecheckWhenIdle();
		};
	};

	// 二进制材料直连流：绕过 withCompressedHttpResponses（杜绝二次压缩），支持 Range 续传，
	// 复用同一鉴权、协议版本、operate 权限档位与 grant 归属校验，并纳入实时撤权/降档断开与来访审计日志。
	const handleBinaryMaterialStreamRequest = async (
		request: IncomingMessage,
		response: ServerResponse,
		pathname: string,
	): Promise<void> => {
		let auditContext: {
			principal: PeerKanbanInstanceAccessorPrincipal;
			workspaceId: string | null;
			claimId: string;
		} | null = null;
		const recordMaterialStreamAudit = (outcome: "succeeded" | "failed", failureCode: string | null) => {
			if (!auditContext) return;
			recordPeerKanbanInstanceIngressAccess({
				grantId: auditContext.principal.grantId,
				accessorPersistentKanbanInstanceId: auditContext.principal.accessorPersistentKanbanInstanceId,
				accessorDisplayName: auditContext.principal.accessorDisplayName,
				grantedPermissionLevel: auditContext.principal.permissionLevel,
				event: "procedure_call",
				procedurePath: "taskPeerRelease.streamMaterialBlob",
				workspaceId: auditContext.workspaceId,
				taskId: null,
				claimIds: [auditContext.claimId],
				forwardedActorAsDeclaredByAccessor: null,
				outcome,
				failureCode,
				terminalChannel: null,
				terminalInboundByteCount: null,
			});
		};
		let untrackStream: (() => void) | null = null;
		let activeReadStream: ReturnType<typeof createReadStream> | null = null;
		let abortedByGrantRevocation = false;
		try {
			const authentication = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (!authentication.authenticated) {
				writeJson(response, authentication.httpStatus, { error: authentication.message });
				return;
			}
			const { principal } = authentication;
			if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) {
				writeJson(response, 426, {
					error: "来访实例与本实例的跨实例协议版本不一致；请把两台设备升级到相同版本。",
					owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				});
				return;
			}
			if (request.method !== "GET") {
				writeJson(response, 405, { error: "只支持 GET 读取二进制材料流。" });
				return;
			}
			if (
				principal.accessorPersistentKanbanInstanceId === null ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "operate")
			) {
				writeJson(response, 403, { error: "当前访问令牌的权限档位不足，无法读取认领材料。" });
				return;
			}
			// 鉴权通过后立即登记活跃句柄，覆盖后续异步解析材料期间的撤权/降权窗口，防止撤权后仍开流发送数据。
			untrackStream = trackLiveMaterialStream(principal.grantId, {
				kind: "material",
				minimumPermission: "operate",
				abort: () => {
					abortedByGrantRevocation = true;
					if (activeReadStream && !activeReadStream.destroyed) activeReadStream.destroy();
					if (response.headersSent && !response.destroyed) response.destroy();
				},
			});
			const remainder = pathname.slice(PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX.length);
			const parts = remainder.split("/");
			if (parts.length !== 2) {
				writeJson(response, 400, { error: "材料流路径格式不合法。" });
				return;
			}
			let claimId: string;
			let blobSha256: string;
			try {
				claimId = decodeURIComponent(parts[0] ?? "");
				blobSha256 = decodeURIComponent(parts[1] ?? "");
			} catch {
				writeJson(response, 400, { error: "材料流路径编码不合法。" });
				return;
			}
			if (
				!BINARY_MATERIAL_STREAM_CLAIM_ID_PATTERN.test(claimId) ||
				!BINARY_MATERIAL_STREAM_SHA256_PATTERN.test(blobSha256)
			) {
				writeJson(response, 400, { error: "材料流参数 claimId 或 blobSha256 格式不合法。" });
				return;
			}
			const ctx = await deps.createTrpcContextForPeerKanbanInstanceAccessor(request, principal);
			const origin = ctx.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin;
			if (!ctx.workspaceScope || !origin) {
				writeJson(response, 400, { error: "缺少有效的项目作用域头 x-kanban-workspace-id。" });
				return;
			}
			auditContext = {
				principal,
				workspaceId: ctx.workspaceScope.workspaceId,
				claimId,
			};
			if (!ctx.peerTaskReleaseApi) {
				recordMaterialStreamAudit("failed", "SERVICE_UNAVAILABLE");
				writeJson(response, 503, { error: "迁出服务未启动。" });
				return;
			}
			let fileInfo: { filePath: string; byteLength: number };
			try {
				fileInfo = await ctx.peerTaskReleaseApi.resolveMaterialBlobForStream(ctx.workspaceScope, origin, {
					claimId,
					blobSha256,
				});
			} catch (error) {
				if (error instanceof PeerTaskReleaseRequestRejectedError) {
					recordMaterialStreamAudit("failed", "NOT_FOUND");
					writeJson(response, 404, { error: error.message });
					return;
				}
				throw error;
			}
			// 开流前二次复验授权状态与撤权标记，闭合异步解析材料与写响应头之间的竞态窗口。
			const preStreamAuthRecheck = abortedByGrantRevocation
				? null
				: await authenticatePeerKanbanInstanceIngressRequest(request);
			if (
				abortedByGrantRevocation ||
				!preStreamAuthRecheck?.authenticated ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(
					preStreamAuthRecheck.principal.permissionLevel,
					"operate",
				)
			) {
				recordMaterialStreamAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
				const status =
					preStreamAuthRecheck && !preStreamAuthRecheck.authenticated ? preStreamAuthRecheck.httpStatus : 403;
				writeJson(response, status, { error: "访问授权在开流前已撤销或权限降级。" });
				return;
			}
			const range = parseSingleByteRangeHeader(request.headers.range, fileInfo.byteLength);
			if (range.status === 416) {
				recordMaterialStreamAudit("failed", "RANGE_NOT_SATISFIABLE");
				response.writeHead(416, {
					"Content-Type": "application/json; charset=utf-8",
					"Content-Range": `bytes */${fileInfo.byteLength}`,
					"Cache-Control": "no-store",
				});
				response.end(JSON.stringify({ error: "请求的字节范围超出材料长度。" }));
				return;
			}
			if (fileInfo.byteLength === 0) {
				response.writeHead(200, {
					"Content-Type": "application/octet-stream",
					"Content-Length": "0",
					"Accept-Ranges": "bytes",
					"Cache-Control": "no-store",
					"Content-Encoding": "identity",
				});
				response.end();
				recordMaterialStreamAudit("succeeded", null);
				return;
			}
			const contentLength = range.end - range.start + 1;
			response.writeHead(range.status, {
				"Content-Type": "application/octet-stream",
				"Content-Length": String(contentLength),
				"Accept-Ranges": "bytes",
				"Cache-Control": "no-store",
				"Content-Encoding": "identity",
				...(range.status === 206
					? { "Content-Range": `bytes ${range.start}-${range.end}/${fileInfo.byteLength}` }
					: {}),
			});
			const stream = createReadStream(fileInfo.filePath, { start: range.start, end: range.end });
			activeReadStream = stream;
			let completedNormally = false;
			if (abortedByGrantRevocation) {
				stream.destroy();
				if (!response.destroyed) response.destroy();
			} else {
				await new Promise<void>((resolveStream, rejectStream) => {
					const onClose = () => {
						if (!stream.destroyed) stream.destroy();
						resolveStream();
					};
					response.once("close", onClose);
					response.once("finish", () => {
						completedNormally = true;
						response.off("close", onClose);
						resolveStream();
					});
					stream.once("error", (streamError) => {
						response.off("close", onClose);
						rejectStream(streamError);
					});
					stream.pipe(response);
				});
			}
			if (abortedByGrantRevocation) {
				recordMaterialStreamAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
			} else if (completedNormally) {
				recordMaterialStreamAudit("succeeded", null);
			} else {
				recordMaterialStreamAudit("failed", "CLIENT_DISCONNECTED");
			}
		} catch (error) {
			recordMaterialStreamAudit("failed", "INTERNAL_SERVER_ERROR");
			deps.warn(`对端入口二进制材料流请求失败：${error instanceof Error ? error.message : String(error)}`);
			if (!response.headersSent) writeJson(response, 500, { error: "Internal error" });
			else response.end();
		} finally {
			untrackStream?.();
		}
	};

	// 只发已验证的原始字节。浏览器安全头、限定项目和加载证明由来访实例生成。
	const readVisualizationResource = async (request: IncomingMessage, response: ServerResponse, pathname: string) => {
		response.setHeader("Cache-Control", "no-store");
		const fail = (status: number) => writeJson(response, status, { error: "可视化资源不可用。" });
		try {
			const auth = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (!auth.authenticated) return fail(auth.httpStatus);
			if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) return fail(426);
			if (request.method !== "GET" && request.method !== "HEAD") return fail(405);
			const { principal } = auth;
			if (
				!principal.accessorPersistentKanbanInstanceId ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "read")
			)
				return fail(403);
			const capability = request.headers[PEER_VISUALIZATION_HEADER];
			const workspaceId = request.headers["x-kanban-workspace-id"];
			if (
				typeof capability !== "string" ||
				typeof workspaceId !== "string" ||
				!workspaceId ||
				workspaceId.includes("~")
			)
				return fail(400);
			const untrack = trackLiveMaterialStream(principal.grantId, {
				kind: "visualization",
				minimumPermission: "read",
				abort: () => response.destroy(),
			});
			// 发送完成和连接中断都会触发 close，保留跟踪直至最后的字节写出。
			response.once("close", untrack);
			if (response.destroyed) {
				untrack();
				return;
			}
			const ctx = await deps.createTrpcContextForPeerKanbanInstanceAccessor(request, principal);
			if (ctx.workspaceScope?.workspaceId !== workspaceId || !ctx.taskVisualizationArtifactApi) return fail(404);
			const resource = await ctx.taskVisualizationArtifactApi.readContent(
				capability,
				decodeURIComponent(pathname.slice(PEER_VISUALIZATION_INGRESS.length)),
				{ workspaceId, grantId: principal.grantId },
			);
			const current = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (response.destroyed) return;
			if (!current.authenticated || current.principal.grantId !== principal.grantId) return fail(401);
			response.writeHead(200, {
				"Content-Type": "application/octet-stream",
				"X-Content-Type-Options": "nosniff",
				"X-Kanban-Visualization-Resource": resource.contentLoadConfirmation ? "entry" : "asset",
			});
			response.end(request.method === "HEAD" ? undefined : resource.content);
		} catch (error) {
			if (!response.destroyed && !response.headersSent)
				fail(error instanceof TRPCError && error.code === "UNAUTHORIZED" ? 410 : 404);
		}
	};

	// 跨实例安全文件交换：POST /api/peer-file-exchange/inbound（operate 档 + acceptsPeerFileTransfers 开关）。
	// 零内存缓冲流式落盘暂存 → 二次鉴权/开关复核 → 接收端凭据与路径硬校验 → 0o400 只读原子落位；
	// 全程纳入撤权/降档/关开关即时掐流与来访审计日志，中断时自动清理半截暂存文件。
	const handleFileExchangeInboundRequest = async (
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> => {
		let auditContext: {
			principal: PeerKanbanInstanceAccessorPrincipal;
			workspaceId: string | null;
			taskId: string | null;
		} | null = null;
		const recordAudit = (outcome: "succeeded" | "failed", failureCode: string | null) => {
			if (!auditContext) return;
			recordPeerKanbanInstanceIngressAccess({
				grantId: auditContext.principal.grantId,
				accessorPersistentKanbanInstanceId: auditContext.principal.accessorPersistentKanbanInstanceId,
				accessorDisplayName: auditContext.principal.accessorDisplayName,
				grantedPermissionLevel: auditContext.principal.permissionLevel,
				event: "procedure_call",
				procedurePath: "fileExchange.peerInboundPush",
				workspaceId: auditContext.workspaceId,
				taskId: auditContext.taskId,
				claimIds: [],
				forwardedActorAsDeclaredByAccessor: null,
				outcome,
				failureCode,
				terminalChannel: null,
				terminalInboundByteCount: null,
			});
		};
		let untrackStream: (() => void) | null = null;
		let stagingFilePath: string | null = null;
		let activeWriteStream: ReturnType<typeof createWriteStream> | null = null;
		let abortedByPolicy = false;
		try {
			const authentication = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (!authentication.authenticated) {
				writeJson(response, authentication.httpStatus, { error: authentication.message });
				return;
			}
			const { principal } = authentication;
			// 鉴权通过后立刻初始化审计上下文，确保所有后续 403/400/413/426 拒收请求也完整入审计日志。
			const rawWorkspaceHeader = Array.isArray(request.headers["x-kanban-workspace-id"])
				? request.headers["x-kanban-workspace-id"][0]
				: request.headers["x-kanban-workspace-id"];
			auditContext = {
				principal,
				workspaceId: rawWorkspaceHeader?.trim() || null,
				taskId: null,
			};
			if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) {
				recordAudit("failed", "PROTOCOL_VERSION_MISMATCH");
				writeJson(response, 426, {
					error: "来访实例与本实例的跨实例协议版本不一致；请把两台设备升级到相同版本。",
					owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				});
				return;
			}
			if (request.method !== "POST") {
				recordAudit("failed", "METHOD_NOT_ALLOWED");
				writeJson(response, 405, { error: "只支持 POST 推送入站文件流。" });
				return;
			}
			if (
				principal.accessorPersistentKanbanInstanceId === null ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "operate")
			) {
				recordAudit("failed", "PERMISSION_DENIED");
				writeJson(response, 403, { error: "当前访问令牌的权限档位不足，推送文件需要 operate 及以上档位。" });
				return;
			}
			const localSettings = await readPeerKanbanInstanceAccessLocalSettings();
			if (!localSettings.acceptsPeerFileTransfers) {
				recordAudit("failed", "FILE_TRANSFERS_DISABLED");
				writeJson(response, 403, { error: "所属实例未开启接收跨实例文件传输（acceptsPeerFileTransfers=false）。" });
				return;
			}
			untrackStream = trackLiveMaterialStream(principal.grantId, {
				minimumPermission: "operate",
				kind: "inbound",
				abort: () => {
					abortedByPolicy = true;
					if (activeWriteStream && !activeWriteStream.destroyed) activeWriteStream.destroy();
					if (!request.destroyed) request.destroy();
					if (response.headersSent && !response.destroyed) response.destroy();
				},
			});

			const rawMetaHeader = request.headers[PEER_FILE_EXCHANGE_META_HEADER];
			const metaHeaderValue = Array.isArray(rawMetaHeader) ? rawMetaHeader[0] : rawMetaHeader;
			if (
				!metaHeaderValue ||
				Buffer.byteLength(metaHeaderValue, "utf8") > PEER_FILE_EXCHANGE_MAX_META_HEADER_BYTES
			) {
				recordAudit("failed", "INVALID_METADATA_HEADER");
				writeJson(response, 400, { error: `缺少或过长的请求头 ${PEER_FILE_EXCHANGE_META_HEADER}。` });
				return;
			}
			let meta: PeerFileExchangeInboundMetadataHeader;
			try {
				const parsedJson = JSON.parse(Buffer.from(metaHeaderValue.trim(), "base64url").toString("utf8")) as unknown;
				meta = peerFileExchangeInboundMetadataHeaderSchema.parse(parsedJson);
			} catch (metaError) {
				recordAudit("failed", "INVALID_METADATA_HEADER");
				writeJson(response, 400, {
					error: `文件交换元数据头格式不合法：${metaError instanceof Error ? metaError.message : String(metaError)}`,
				});
				return;
			}

			const ctx = await deps.createTrpcContextForPeerKanbanInstanceAccessor(request, principal);
			const origin = ctx.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin;
			if (!ctx.workspaceScope || !origin) {
				recordAudit("failed", "MISSING_WORKSPACE_SCOPE");
				writeJson(response, 400, { error: "缺少有效的项目作用域头 x-kanban-workspace-id。" });
				return;
			}
			auditContext = {
				principal,
				workspaceId: ctx.workspaceScope.workspaceId,
				taskId: meta.targetKind === "task_inbox" ? (meta.targetTaskId ?? null) : null,
			};
			if (!ctx.fileExchangeApi) {
				recordAudit("failed", "SERVICE_UNAVAILABLE");
				writeJson(response, 503, { error: "文件交换服务未启动。" });
				return;
			}
			const maxTransferBytes = ctx.fileExchangeApi.getMaxTransferBytes();
			if (meta.payloadBytes > maxTransferBytes) {
				recordAudit("failed", "PAYLOAD_TOO_LARGE");
				writeJson(response, 413, {
					error: `声明的入站文件大小（${meta.payloadBytes} 字节）超出上限（${maxTransferBytes} 字节）。`,
				});
				return;
			}

			stagingFilePath = await ctx.fileExchangeApi.createStagingFilePath("peer-inbound");
			if (abortedByPolicy || request.destroyed) throw new Error("CLIENT_DISCONNECTED");
			const writeStream = createWriteStream(stagingFilePath, { flags: "wx", mode: 0o600 });
			activeWriteStream = writeStream;
			const hash = createHash("sha256");
			let receivedBytes = 0;
			let bodyLimitError: { status: number; code: string; message: string } | null = null;

			await new Promise<void>((resolveRead, rejectRead) => {
				let settled = false;
				const finishResolve = () => {
					if (settled) return;
					settled = true;
					resolveRead();
				};
				const finishReject = (err: unknown) => {
					if (settled) return;
					settled = true;
					rejectRead(err);
				};
				writeStream.once("error", finishReject);
				// 关入口或降档时，写流可能仍在等 drain 或刷盘，destroy 后只收到 close。
				writeStream.once("close", () => {
					if (!writeStream.writableFinished) finishReject(new Error("CLIENT_DISCONNECTED"));
				});
				request.once("error", finishReject);
				request.once("aborted", () => {
					if (!writeStream.destroyed) writeStream.destroy();
					finishReject(new Error("CLIENT_DISCONNECTED"));
				});
				request.on("data", (chunk: Buffer | string) => {
					if (abortedByPolicy || bodyLimitError) return;
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					receivedBytes += buf.length;
					if (receivedBytes > maxTransferBytes || receivedBytes > meta.payloadBytes) {
						bodyLimitError = {
							status: 413,
							code: "PAYLOAD_TOO_LARGE",
							message: `实际上传字节数（${receivedBytes}）超过声明或上限（${Math.min(maxTransferBytes, meta.payloadBytes)}）。`,
						};
						request.pause();
						writeStream.destroy();
						finishResolve();
						return;
					}
					hash.update(buf);
					if (!writeStream.write(buf)) {
						request.pause();
						writeStream.once("drain", () => {
							if (!abortedByPolicy && !bodyLimitError) request.resume();
						});
					}
				});
				request.once("end", () => {
					if (abortedByPolicy || bodyLimitError) {
						finishResolve();
						return;
					}
					writeStream.end((error?: Error | null) => (error ? finishReject(error) : finishResolve()));
				});
			});

			if (abortedByPolicy) {
				recordAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
				if (!response.headersSent && !response.destroyed) {
					writeJson(response, 403, { error: "访问授权或跨实例文件传输开关在传输中被撤销，已中止并清理暂存。" });
				}
				return;
			}
			if (bodyLimitError) {
				const err: { status: number; code: string; message: string } = bodyLimitError;
				recordAudit("failed", err.code);
				writeJson(response, err.status, { error: err.message });
				return;
			}
			if (receivedBytes !== meta.payloadBytes) {
				recordAudit("failed", "PAYLOAD_LENGTH_MISMATCH");
				writeJson(response, 400, {
					error: `入站文件字节数不匹配：声明 ${meta.payloadBytes} 字节，实际接收 ${receivedBytes} 字节。`,
				});
				return;
			}
			const actualSha256 = hash.digest("hex");
			if (actualSha256 !== meta.payloadSha256) {
				recordAudit("failed", "PAYLOAD_SHA256_MISMATCH");
				writeJson(response, 422, {
					error: `入站文件 SHA-256 校验失败（期望 ${meta.payloadSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）。`,
				});
				return;
			}

			const verifyInboundStillPermitted = async (): Promise<void> => {
				if (abortedByPolicy) {
					throw new Error("GRANT_REVOKED_OR_SWITCH_DISABLED_BEFORE_COMMIT");
				}
				const [recheckAuth, recheckSettings] = await Promise.all([
					authenticatePeerKanbanInstanceIngressRequest(request),
					readPeerKanbanInstanceAccessLocalSettings(),
				]);
				if (
					abortedByPolicy ||
					!recheckAuth.authenticated ||
					!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(recheckAuth.principal.permissionLevel, "operate") ||
					!recheckSettings.acceptsPeerFileTransfers
				) {
					abortedByPolicy = true;
					throw new Error("GRANT_REVOKED_OR_SWITCH_DISABLED_BEFORE_COMMIT");
				}
			};
			try {
				await verifyInboundStillPermitted();
			} catch {
				recordAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
				writeJson(response, 403, { error: "访问授权或接收开关在落盘前已撤销/关闭，拒绝入库。" });
				return;
			}

			const result = await ctx.fileExchangeApi.ingestArchiveToTarget({
				archivePath: stagingFilePath,
				format: meta.format,
				singleFileRelativePath: meta.singleFileRelativePath ?? null,
				targetKind: meta.targetKind,
				targetWorkspaceId: ctx.workspaceScope.workspaceId,
				targetTaskId: meta.targetTaskId ?? null,
				...(meta.expectedTargetTaskIncarnationCreatedAtEpochMs !== undefined
					? { expectedTargetTaskIncarnationCreatedAtEpochMs: meta.expectedTargetTaskIncarnationCreatedAtEpochMs }
					: {}),
				idempotencyNamespace: `peer:${principal.grantId}`,
				idempotencyKey: meta.idempotencyKey,
				label: meta.label ?? null,
				note: meta.note ?? null,
				pinned: meta.pinned,
				skippedEntries: meta.skippedEntries ?? [],
				assertStillPermittedBeforeCommit: verifyInboundStillPermitted,
				sourceAttribution: {
					originKind: "peer_instance",
					instanceId: principal.accessorPersistentKanbanInstanceId,
					instanceDisplayName: principal.accessorDisplayName,
					peerGrantId: principal.grantId,
					workspaceId: meta.senderWorkspaceId ?? null,
					taskId: meta.senderTaskId ?? null,
					actorKind: meta.senderActorKind,
					declaredSummary: `来自对端实例 ${principal.accessorDisplayName}（grant ${principal.grantId.slice(0, 8)}）`,
				},
			});
			recordAudit("succeeded", null);
			writeJson(response, 200, {
				ok: true,
				deduplicated: result.deduplicated,
				manifest: result.manifest,
			});
		} catch (error) {
			if (abortedByPolicy) {
				recordAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
				if (!response.headersSent && !response.destroyed) {
					writeJson(response, 403, { error: "访问授权在传输中被撤销，已中止并清理暂存。" });
				}
				return;
			}
			if (error instanceof FileExchangePolicyError) {
				recordAudit("failed", "POLICY_REJECTED");
				if (!response.headersSent) {
					writeJson(response, 422, { error: error.message, violations: error.violations });
				}
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			if (message === "CLIENT_DISCONNECTED") {
				recordAudit("failed", "CLIENT_DISCONNECTED");
				return;
			}
			const isConflict =
				message.includes("已用于不同的文件") ||
				message.includes("只读列") ||
				message.includes("Done") ||
				message.includes("代次") ||
				message.includes("配额") ||
				message.includes("单活围栏");
			const isNotFound = message.includes("不存在") || message.includes("未找到");
			const isBadRequest =
				message.includes("不包含任何文件") ||
				message.includes("禁止") ||
				message.includes("文件集") ||
				error instanceof SyntaxError ||
				message.includes("不合法") ||
				message.includes("缺少") ||
				message.includes("格式");
			const isTooLarge = /超出(?:解压硬|声明|硬)?上限|体积/u.test(message);
			const isForbidden =
				message.includes("已关闭 Workspace Inbox") || message.includes("安全门禁拒绝") || message.includes("无权");
			const httpStatus = isConflict
				? 409
				: isForbidden
					? 403
					: isTooLarge
						? 413
						: isNotFound
							? 404
							: isBadRequest
								? 400
								: 500;
			recordAudit("failed", httpStatus === 500 ? "INTERNAL_SERVER_ERROR" : "REQUEST_REJECTED");
			if (httpStatus === 500) {
				deps.warn(`对端入口文件推送失败：${message}`);
			}
			if (!response.headersSent) {
				writeJson(response, httpStatus, { error: message });
			} else if (!response.destroyed) {
				response.end();
			}
		} finally {
			untrackStream?.();
			if (activeWriteStream && !activeWriteStream.destroyed) {
				activeWriteStream.destroy();
			}
			if (stagingFilePath) {
				await unlink(stagingFilePath).catch(() => undefined);
			}
		}
	};

	// 跨实例安全文件交换：GET/HEAD /api/peer-file-exchange/outbox/:taskId/:packageId（read 档 + Range 续传）。
	// 仅暴露发送方本机已显式 publish 的不可变 Outbox 包，支持单向 read grant 反向拉取。
	const handleFileExchangeOutboxStreamRequest = async (
		request: IncomingMessage,
		response: ServerResponse,
		pathname: string,
	): Promise<void> => {
		let auditContext: {
			principal: PeerKanbanInstanceAccessorPrincipal;
			workspaceId: string | null;
			taskId: string | null;
		} | null = null;
		const recordAudit = (outcome: "succeeded" | "failed", failureCode: string | null) => {
			if (!auditContext) return;
			recordPeerKanbanInstanceIngressAccess({
				grantId: auditContext.principal.grantId,
				accessorPersistentKanbanInstanceId: auditContext.principal.accessorPersistentKanbanInstanceId,
				accessorDisplayName: auditContext.principal.accessorDisplayName,
				grantedPermissionLevel: auditContext.principal.permissionLevel,
				event: "procedure_call",
				procedurePath: "fileExchange.peerOutboxPull",
				workspaceId: auditContext.workspaceId,
				taskId: auditContext.taskId,
				claimIds: [],
				forwardedActorAsDeclaredByAccessor: null,
				outcome,
				failureCode,
				terminalChannel: null,
				terminalInboundByteCount: null,
			});
		};
		let untrackStream: (() => void) | null = null;
		let activeReadStream: ReturnType<typeof createReadStream> | null = null;
		let abortedByGrantRevocation = false;
		try {
			const authentication = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (!authentication.authenticated) {
				writeJson(response, authentication.httpStatus, { error: authentication.message });
				return;
			}
			const { principal } = authentication;
			const rawWorkspaceHeader = Array.isArray(request.headers["x-kanban-workspace-id"])
				? request.headers["x-kanban-workspace-id"][0]
				: request.headers["x-kanban-workspace-id"];
			auditContext = {
				principal,
				workspaceId: rawWorkspaceHeader?.trim() || null,
				taskId: null,
			};
			if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) {
				recordAudit("failed", "PROTOCOL_VERSION_MISMATCH");
				writeJson(response, 426, {
					error: "来访实例与本实例的跨实例协议版本不一致；请把两台设备升级到相同版本。",
					owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				});
				return;
			}
			if (request.method !== "GET" && request.method !== "HEAD") {
				recordAudit("failed", "METHOD_NOT_ALLOWED");
				writeJson(response, 405, { error: "只支持 GET 或 HEAD 读取 Outbox 文件包。" });
				return;
			}
			if (
				principal.accessorPersistentKanbanInstanceId === null ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "read")
			) {
				recordAudit("failed", "PERMISSION_DENIED");
				writeJson(response, 403, { error: "当前访问令牌未完成握手或权限不足，无法拉取 Outbox 包。" });
				return;
			}
			untrackStream = trackLiveMaterialStream(principal.grantId, {
				minimumPermission: "read",
				kind: "download",
				abort: () => {
					abortedByGrantRevocation = true;
					if (activeReadStream && !activeReadStream.destroyed) activeReadStream.destroy();
					if (response.headersSent && !response.destroyed) response.destroy();
				},
			});
			const remainder = pathname.slice(PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX.length);
			const parts = remainder.split("/");
			if (parts.length !== 2 || !parts[0] || !parts[1]) {
				recordAudit("failed", "INVALID_OUTBOX_PATH");
				writeJson(response, 400, {
					error: "Outbox 流路径格式应为 /api/peer-file-exchange/outbox/:taskId/:packageId。",
				});
				return;
			}
			let taskId: string;
			let packageId: string;
			try {
				taskId = decodeURIComponent(parts[0]);
				packageId = decodeURIComponent(parts[1]);
			} catch {
				recordAudit("failed", "INVALID_OUTBOX_PATH");
				writeJson(response, 400, { error: "Outbox 流路径编码不合法。" });
				return;
			}
			const ctx = await deps.createTrpcContextForPeerKanbanInstanceAccessor(request, principal);
			if (!ctx.workspaceScope) {
				recordAudit("failed", "MISSING_WORKSPACE_SCOPE");
				writeJson(response, 400, { error: "缺少有效的项目作用域头 x-kanban-workspace-id。" });
				return;
			}
			auditContext = {
				principal,
				workspaceId: ctx.workspaceScope.workspaceId,
				taskId,
			};
			if (!ctx.fileExchangeApi) {
				recordAudit("failed", "SERVICE_UNAVAILABLE");
				writeJson(response, 503, { error: "文件交换服务未启动。" });
				return;
			}
			let pkg: Awaited<
				ReturnType<NonNullable<RuntimeTrpcContext["fileExchangeApi"]>["resolveOutboxPackageForStream"]>
			>;
			try {
				pkg = await ctx.fileExchangeApi.resolveOutboxPackageForStream({
					workspaceId: ctx.workspaceScope.workspaceId,
					taskId,
					packageId,
				});
			} catch (error) {
				recordAudit("failed", "NOT_FOUND");
				writeJson(response, 404, { error: error instanceof Error ? error.message : String(error) });
				return;
			}
			const preStreamAuthRecheck = abortedByGrantRevocation
				? null
				: await authenticatePeerKanbanInstanceIngressRequest(request);
			if (response.destroyed) {
				recordAudit("failed", abortedByGrantRevocation ? "GRANT_REVOKED_OR_DOWNGRADED" : "CLIENT_DISCONNECTED");
				return;
			}
			if (
				abortedByGrantRevocation ||
				!preStreamAuthRecheck?.authenticated ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(preStreamAuthRecheck.principal.permissionLevel, "read")
			) {
				recordAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
				writeJson(response, 403, { error: "访问授权在开流前已撤销。" });
				return;
			}
			const range = parseSingleByteRangeHeader(request.headers.range, pkg.byteLength);
			if (range.status === 416) {
				recordAudit("failed", "RANGE_NOT_SATISFIABLE");
				response.writeHead(416, {
					"Content-Type": "application/json; charset=utf-8",
					"Content-Range": `bytes */${pkg.byteLength}`,
					"Cache-Control": "no-store",
				});
				response.end(JSON.stringify({ error: "请求的字节范围超出 Outbox 包长度。" }));
				return;
			}
			const encodedManifest = Buffer.from(JSON.stringify(pkg.manifest), "utf8").toString("base64url");
			const contentLength = pkg.byteLength === 0 ? 0 : range.end - range.start + 1;
			response.writeHead(pkg.byteLength === 0 ? 200 : range.status, {
				"Content-Type": "application/vnd.kanban.file-exchange-archive",
				"Content-Length": String(contentLength),
				"Accept-Ranges": "bytes",
				"Cache-Control": "no-store",
				"Content-Encoding": "identity",
				[PEER_FILE_EXCHANGE_FORMAT_HEADER]: pkg.format,
				[PEER_FILE_EXCHANGE_SHA256_HEADER]: pkg.payloadSha256,
				...(encodedManifest.length <= 12 * 1024 ? { [PEER_FILE_EXCHANGE_MANIFEST_HEADER]: encodedManifest } : {}),
				...(pkg.byteLength > 0 && range.status === 206
					? { "Content-Range": `bytes ${range.start}-${range.end}/${pkg.byteLength}` }
					: {}),
			});
			if (request.method === "HEAD" || pkg.byteLength === 0) {
				response.end();
				recordAudit("succeeded", null);
				return;
			}
			const stream = createReadStream(pkg.payloadPath, { start: range.start, end: range.end });
			activeReadStream = stream;
			let completedNormally = false;
			if (abortedByGrantRevocation) {
				stream.destroy();
				if (!response.destroyed) response.destroy();
			} else {
				await new Promise<void>((resolveStream, rejectStream) => {
					const onClose = () => {
						if (!stream.destroyed) stream.destroy();
						resolveStream();
					};
					response.once("close", onClose);
					response.once("finish", () => {
						completedNormally = true;
						response.off("close", onClose);
						resolveStream();
					});
					stream.once("error", (streamError) => {
						response.off("close", onClose);
						rejectStream(streamError);
					});
					stream.pipe(response);
				});
			}
			if (abortedByGrantRevocation) {
				recordAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
			} else if (completedNormally) {
				recordAudit("succeeded", null);
			} else {
				recordAudit("failed", "CLIENT_DISCONNECTED");
			}
		} catch (error) {
			recordAudit("failed", "INTERNAL_SERVER_ERROR");
			deps.warn(`对端入口 Outbox 流拉取失败：${error instanceof Error ? error.message : String(error)}`);
			if (!response.headersSent) writeJson(response, 500, { error: "Internal error" });
			else if (!response.destroyed) response.end();
		} finally {
			untrackStream?.();
		}
	};

	// 跨实例单文件下载（read 档）：从受管 Task Inbox / Task Outbox / Workspace Inbox 读取指定文件供聚合方浏览器下载。
	const handleFileExchangeEntryFileRequest = async (
		request: IncomingMessage,
		response: ServerResponse,
		requestUrl: URL,
	): Promise<void> => {
		let auditContext: {
			principal: PeerKanbanInstanceAccessorPrincipal;
			workspaceId: string | null;
			taskId: string | null;
		} | null = null;
		const recordAudit = (outcome: "succeeded" | "failed", failureCode: string | null) => {
			if (!auditContext) return;
			recordPeerKanbanInstanceIngressAccess({
				grantId: auditContext.principal.grantId,
				accessorPersistentKanbanInstanceId: auditContext.principal.accessorPersistentKanbanInstanceId,
				accessorDisplayName: auditContext.principal.accessorDisplayName,
				grantedPermissionLevel: auditContext.principal.permissionLevel,
				event: "procedure_call",
				procedurePath: "fileExchange.peerEntryFileDownload",
				workspaceId: auditContext.workspaceId,
				taskId: auditContext.taskId,
				claimIds: [],
				forwardedActorAsDeclaredByAccessor: null,
				outcome,
				failureCode,
				terminalChannel: null,
				terminalInboundByteCount: null,
			});
		};
		let untrackStream: (() => void) | null = null;
		let activeReadStream: ReturnType<typeof createReadStream> | null = null;
		let cleanupExtracted: (() => Promise<void>) | null = null;
		let abortedByGrantRevocation = false;
		const extraction = new AbortController();
		const abortExtraction = () => extraction.abort();
		response.once("close", abortExtraction);
		try {
			const authentication = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (!authentication.authenticated) {
				writeJson(response, authentication.httpStatus, { error: authentication.message });
				return;
			}
			const { principal } = authentication;
			const rawWorkspaceHeader = Array.isArray(request.headers["x-kanban-workspace-id"])
				? request.headers["x-kanban-workspace-id"][0]
				: request.headers["x-kanban-workspace-id"];
			auditContext = {
				principal,
				workspaceId: rawWorkspaceHeader?.trim() || null,
				taskId: requestUrl.searchParams.get("taskId")?.trim() || null,
			};
			if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) {
				recordAudit("failed", "PROTOCOL_VERSION_MISMATCH");
				writeJson(response, 426, {
					error: "来访实例与本实例的跨实例协议版本不一致；请把两台设备升级到相同版本。",
					owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
				});
				return;
			}
			if (request.method !== "GET" && request.method !== "HEAD") {
				recordAudit("failed", "METHOD_NOT_ALLOWED");
				writeJson(response, 405, { error: "只支持 GET 或 HEAD 下载单文件。" });
				return;
			}
			if (
				principal.accessorPersistentKanbanInstanceId === null ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "read")
			) {
				recordAudit("failed", "PERMISSION_DENIED");
				writeJson(response, 403, { error: "当前访问令牌未完成握手或权限不足。" });
				return;
			}
			untrackStream = trackLiveMaterialStream(principal.grantId, {
				minimumPermission: "read",
				kind: "download",
				abort: () => {
					abortedByGrantRevocation = true;
					abortExtraction();
					if (activeReadStream && !activeReadStream.destroyed) activeReadStream.destroy();
					if (response.headersSent && !response.destroyed) response.destroy();
				},
			});
			const scopeRaw = requestUrl.searchParams.get("scope");
			const entryId = requestUrl.searchParams.get("entryId")?.trim() ?? "";
			const relativePath = requestUrl.searchParams.get("file")?.trim() ?? "";
			const taskId = requestUrl.searchParams.get("taskId")?.trim() || null;
			if (
				(scopeRaw !== "task_inbox" && scopeRaw !== "task_outbox" && scopeRaw !== "workspace_inbox") ||
				!entryId ||
				!relativePath
			) {
				recordAudit("failed", "INVALID_ENTRY_FILE_PARAMETERS");
				writeJson(response, 400, { error: "缺少合法的 scope、entryId 或 file 参数。" });
				return;
			}
			const ctx = await deps.createTrpcContextForPeerKanbanInstanceAccessor(request, principal);
			if (!ctx.workspaceScope) {
				recordAudit("failed", "MISSING_WORKSPACE_SCOPE");
				writeJson(response, 400, { error: "缺少有效的项目作用域头 x-kanban-workspace-id。" });
				return;
			}
			auditContext = {
				principal,
				workspaceId: ctx.workspaceScope.workspaceId,
				taskId,
			};
			if (!ctx.fileExchangeApi) {
				recordAudit("failed", "SERVICE_UNAVAILABLE");
				writeJson(response, 503, { error: "文件交换服务未启动。" });
				return;
			}
			let resolved: Awaited<
				ReturnType<NonNullable<RuntimeTrpcContext["fileExchangeApi"]>["resolveEntryFileForDownload"]>
			>;
			try {
				resolved = await ctx.fileExchangeApi.resolveEntryFileForDownload({
					workspaceId: ctx.workspaceScope.workspaceId,
					scope: scopeRaw,
					taskId,
					entryId,
					relativePath,
					peerGrantIdFilter: principal.grantId,
					metadataOnly: request.method === "HEAD",
					signal: extraction.signal,
				});
				cleanupExtracted = resolved.cleanup;
			} catch (error) {
				if (abortedByGrantRevocation || extraction.signal.aborted) {
					recordAudit("failed", abortedByGrantRevocation ? "GRANT_REVOKED_OR_DOWNGRADED" : "CLIENT_DISCONNECTED");
					if (!response.destroyed) writeJson(response, 403, { error: "传输已中止。" });
					return;
				}
				if (error instanceof Error && "code" in error && error.code === "OUTBOX_DOWNLOAD_BUSY") {
					recordAudit("failed", "OUTBOX_DOWNLOAD_BUSY");
					writeJson(response, 503, { error: error.message });
					return;
				}
				if (error instanceof FileExchangePolicyError) {
					recordAudit("failed", "POLICY_REJECTED");
					writeJson(response, 422, { error: error.message });
					return;
				}
				const errMsg = error instanceof Error ? error.message : String(error);
				if (errMsg.includes("无权")) {
					recordAudit("failed", "PERMISSION_DENIED");
					writeJson(response, 403, { error: errMsg });
					return;
				}
				recordAudit("failed", "NOT_FOUND");
				writeJson(response, 404, { error: errMsg });
				return;
			}
			// 开流及写响应头前二次复核撤权状态与实时鉴权（覆盖解压期间撤权或外部改盘撤权，且阻断 HEAD/0 字节误返回 200）。
			const preStreamAuthRecheck = abortedByGrantRevocation
				? null
				: await authenticatePeerKanbanInstanceIngressRequest(request);
			if (response.destroyed || extraction.signal.aborted) {
				recordAudit("failed", abortedByGrantRevocation ? "GRANT_REVOKED_OR_DOWNGRADED" : "CLIENT_DISCONNECTED");
				return;
			}
			if (
				abortedByGrantRevocation ||
				!preStreamAuthRecheck?.authenticated ||
				!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(preStreamAuthRecheck.principal.permissionLevel, "read")
			) {
				recordAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
				writeJson(response, 403, { error: "访问授权在开流前已撤销。" });
				return;
			}
			const range = parseSingleByteRangeHeader(request.headers.range, resolved.byteLength);
			if (range.status === 416) {
				recordAudit("failed", "RANGE_NOT_SATISFIABLE");
				response.writeHead(416, {
					"Content-Type": "application/json; charset=utf-8",
					"Content-Range": `bytes */${resolved.byteLength}`,
					"Cache-Control": "no-store",
				});
				response.end(JSON.stringify({ error: "请求的字节范围超出文件长度。" }));
				return;
			}
			const encodedFileName = encodeURIComponent(resolved.fileName);
			const asciiFallbackName = resolved.fileName.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
			const contentLength = resolved.byteLength === 0 ? 0 : range.end - range.start + 1;
			response.writeHead(resolved.byteLength === 0 ? 200 : range.status, {
				"Content-Type": "application/octet-stream",
				"Content-Length": String(contentLength),
				"Content-Disposition": `attachment; filename="${asciiFallbackName}"; filename*=UTF-8''${encodedFileName}`,
				"X-Content-Type-Options": "nosniff",
				"Accept-Ranges": "bytes",
				"Cache-Control": "no-store",
				"Content-Encoding": "identity",
				[PEER_FILE_EXCHANGE_SHA256_HEADER]: resolved.sha256,
				...(resolved.byteLength > 0 && range.status === 206
					? { "Content-Range": `bytes ${range.start}-${range.end}/${resolved.byteLength}` }
					: {}),
			});
			if (request.method === "HEAD" || resolved.byteLength === 0) {
				response.end();
				recordAudit("succeeded", null);
				return;
			}
			const stream = createReadStream(resolved.filePath, { start: range.start, end: range.end });
			activeReadStream = stream;
			let completedNormally = false;
			if (abortedByGrantRevocation) {
				stream.destroy();
				if (!response.destroyed) response.destroy();
			} else {
				await new Promise<void>((resolveStream, rejectStream) => {
					const onClose = () => {
						if (!stream.destroyed) stream.destroy();
						resolveStream();
					};
					response.once("close", onClose);
					response.once("finish", () => {
						completedNormally = true;
						response.off("close", onClose);
						resolveStream();
					});
					stream.once("error", (streamError) => {
						response.off("close", onClose);
						rejectStream(streamError);
					});
					stream.pipe(response);
				});
			}
			if (abortedByGrantRevocation) {
				recordAudit("failed", "GRANT_REVOKED_OR_DOWNGRADED");
			} else if (completedNormally) {
				recordAudit("succeeded", null);
			} else {
				recordAudit("failed", "CLIENT_DISCONNECTED");
			}
		} catch (error) {
			recordAudit("failed", "INTERNAL_SERVER_ERROR");
			deps.warn(`对端入口单文件下载失败：${error instanceof Error ? error.message : String(error)}`);
			if (!response.headersSent) writeJson(response, 500, { error: "Internal error" });
			else if (!response.destroyed) response.end();
		} finally {
			untrackStream?.();
			response.off("close", abortExtraction);
			if (cleanupExtracted) {
				await cleanupExtracted().catch(() => undefined);
			}
		}
	};

	const serveTaskFile = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
		const fail = (status: number) => writeJson(response, status, { error: "任务文件不可用。" });
		try {
			const auth = await authenticatePeerKanbanInstanceIngressRequest(request);
			if (!auth.authenticated) return fail(auth.httpStatus);
			const { principal } = auth;
			const id = request.headers["x-kanban-workspace-id"];
			// 记录任务归属与结果，避免文件名和正文进入来访记录。
			response.once("close", () => {
				const succeeded = response.writableFinished && response.statusCode < 400;
				recordPeerKanbanInstanceIngressAccess({
					grantId: principal.grantId,
					accessorPersistentKanbanInstanceId: principal.accessorPersistentKanbanInstanceId,
					accessorDisplayName: principal.accessorDisplayName,
					grantedPermissionLevel: principal.permissionLevel,
					event: "procedure_call",
					procedurePath: "runtime.taskFileDownload",
					workspaceId: typeof id === "string" ? id : null,
					taskId: url.searchParams.get("taskId"),
					claimIds: [],
					forwardedActorAsDeclaredByAccessor: null,
					outcome: succeeded ? "succeeded" : "failed",
					failureCode: succeeded
						? null
						: response.writableFinished
							? String(response.statusCode)
							: "TRANSFER_INTERRUPTED",
					terminalChannel: null,
					terminalInboundByteCount: null,
				});
			});
			if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) return fail(426);
			if (!principal.accessorPersistentKanbanInstanceId || principal.permissionLevel !== "act_as_user")
				return fail(403);
			if (typeof id !== "string" || !id || id.includes("~")) return fail(400);
			const ctx = await deps.createTrpcContextForPeerKanbanInstanceAccessor(request, principal);
			const scope = ctx.workspaceScope;
			if (!scope || scope.workspaceId !== id) return fail(404);
			if (response.destroyed) return;
			response.once(
				"close",
				trackLiveMaterialStream(principal.grantId, {
					kind: "download",
					minimumPermission: "act_as_user",
					abort: () => response.destroy(),
				}),
			);
			await handleTaskFileDownloadHttpRequest(
				request,
				response,
				async (input) => {
					if (input.source !== "task_file" || input.candidateId !== undefined)
						throw new TRPCError({ code: "BAD_REQUEST", message: "无效文件来源" });
					return ctx.runtimeApi.openTaskFileDownload(scope, input);
				},
				async () => {
					const current = await authenticatePeerKanbanInstanceIngressRequest(request);
					return (
						current.authenticated &&
						current.principal.grantId === principal.grantId &&
						current.principal.permissionLevel === "act_as_user" &&
						current.principal.accessorPersistentKanbanInstanceId === principal.accessorPersistentKanbanInstanceId
					);
				},
			);
		} catch {
			if (response.headersSent) response.destroy();
			else fail(500);
		}
	};
	const requestListener = (request: IncomingMessage, response: ServerResponse) => {
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(request.url ?? "/", "http://localhost");
		} catch {
			writeJson(response, 400, { error: "Malformed request URL." });
			return;
		}
		const { pathname } = parsedUrl;
		if (pathname === "/api/peer-task-file-download") {
			void serveTaskFile(request, response, parsedUrl);
			return;
		}
		if (pathname.startsWith(PEER_VISUALIZATION_INGRESS)) {
			void readVisualizationResource(request, response, pathname);
			return;
		}
		if (pathname.startsWith(PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX)) {
			void handleBinaryMaterialStreamRequest(request, response, pathname);
			return;
		}
		if (pathname === PEER_FILE_EXCHANGE_INBOUND_PATH) {
			void handleFileExchangeInboundRequest(request, response);
			return;
		}
		if (pathname.startsWith(PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX)) {
			void handleFileExchangeOutboxStreamRequest(request, response, pathname);
			return;
		}
		if (pathname === PEER_FILE_EXCHANGE_ENTRY_FILE_PATH) {
			void handleFileExchangeEntryFileRequest(request, response, parsedUrl);
			return;
		}
		compressedTrpcRequestListener(request, response);
	};

	const disconnectLiveConnectionsNoLongerPermittedByTheirGrant = async (): Promise<void> => {
		const grantIds = new Set<string>([
			...liveTerminalSocketsByGrantId.keys(),
			...liveStateStreamSocketsByGrantId.keys(),
			...liveMaterialStreamsByGrantId.keys(),
		]);
		let cachedLocalSettingsForFileExchange: PeerKanbanInstanceAccessLocalSettings | null | undefined;
		const readLocalSettingsOnce = async (): Promise<PeerKanbanInstanceAccessLocalSettings | null> => {
			if (cachedLocalSettingsForFileExchange !== undefined) return cachedLocalSettingsForFileExchange;
			try {
				cachedLocalSettingsForFileExchange = await readPeerKanbanInstanceAccessLocalSettings();
			} catch {
				cachedLocalSettingsForFileExchange = null;
			}
			return cachedLocalSettingsForFileExchange;
		};
		for (const grantId of grantIds) {
			let grant: Awaited<ReturnType<typeof findIssuedPeerKanbanInstanceAccessGrantById>> = null;
			try {
				grant = await findIssuedPeerKanbanInstanceAccessGrantById(grantId);
			} catch {
				// 授权文件读不出来时无法证明连接仍被允许：断开。
				grant = null;
			}
			const isGrantActive = grant !== null && grant.revokedAtEpochMs === null;

			const terminalSockets = liveTerminalSocketsByGrantId.get(grantId);
			if (terminalSockets) {
				const terminalStillPermitted =
					isGrantActive &&
					grant !== null &&
					doesPeerKanbanInstanceAccessPermissionLevelSatisfy(grant.permissionLevel, "act_as_user");
				if (!terminalStillPermitted) {
					for (const socket of terminalSockets) socket.destroy();
					liveTerminalSocketsByGrantId.delete(grantId);
				}
			}

			const stateStreamSockets = liveStateStreamSocketsByGrantId.get(grantId);
			if (stateStreamSockets) {
				for (const [socket, tracked] of [...stateStreamSockets]) {
					const stateStreamStillMatches =
						isGrantActive && grant !== null && grant.permissionLevel === tracked.permissionLevelAtConnect;
					if (stateStreamStillMatches) continue;
					socket.destroy();
					stateStreamSockets.delete(socket);
				}
				if (stateStreamSockets.size === 0) {
					liveStateStreamSocketsByGrantId.delete(grantId);
				}
			}

			const materialStreams = liveMaterialStreamsByGrantId.get(grantId);
			if (materialStreams) {
				for (const handle of [...materialStreams]) {
					if (
						isGrantActive &&
						grant &&
						doesPeerKanbanInstanceAccessPermissionLevelSatisfy(grant.permissionLevel, handle.minimumPermission) &&
						(handle.kind !== "inbound" || (await readLocalSettingsOnce())?.acceptsPeerFileTransfers) &&
						(handle.kind !== "delegation" || (await readLocalSettingsOnce())?.acceptsDelegations)
					)
						continue;
					handle.abort();
					materialStreams.delete(handle);
				}
				if (!materialStreams.size) liveMaterialStreamsByGrantId.delete(grantId);
			}
		}
		stopLiveConnectionGrantRecheckWhenIdle();
		if (liveStateStreamSocketsByGrantId.size > 0 && deps.onPeerAccessSettingsChanged) {
			try {
				const [localSettings, advertisedAgents] = await Promise.all([
					readPeerKanbanInstanceAccessLocalSettings(),
					readLocalKanbanInstanceAdvertisedAgentSettings(),
				]);
				const nextSignature = buildLocalPeerAccessPolicySignature(localSettings, advertisedAgents);
				if (
					lastObservedLocalPeerAccessPolicySignature !== null &&
					lastObservedLocalPeerAccessPolicySignature !== nextSignature
				) {
					deps.onPeerAccessSettingsChanged();
				}
				lastObservedLocalPeerAccessPolicySignature = nextSignature;
			} catch {
				// 忽略本地设置瞬时读取失败，下次周期再核对。
			}
		}
	};

	const trackLiveTerminalSocket = (grantId: string, socket: Socket): void => {
		const sockets = liveTerminalSocketsByGrantId.get(grantId) ?? new Set<Socket>();
		sockets.add(socket);
		liveTerminalSocketsByGrantId.set(grantId, sockets);
		socket.once("close", () => {
			sockets.delete(socket);
			if (sockets.size === 0 && liveTerminalSocketsByGrantId.get(grantId) === sockets) {
				liveTerminalSocketsByGrantId.delete(grantId);
			}
			stopLiveConnectionGrantRecheckWhenIdle();
		});
		ensureLiveConnectionGrantRecheckTimerRunning();
	};

	const trackLiveStateStreamSocket = (
		grantId: string,
		permissionLevelAtConnect: PeerKanbanInstanceAccessPermissionLevel,
		socket: Socket,
	): void => {
		const sockets =
			liveStateStreamSocketsByGrantId.get(grantId) ??
			new Map<Socket, { permissionLevelAtConnect: PeerKanbanInstanceAccessPermissionLevel }>();
		sockets.set(socket, { permissionLevelAtConnect });
		liveStateStreamSocketsByGrantId.set(grantId, sockets);
		socket.once("close", () => {
			sockets.delete(socket);
			if (sockets.size === 0 && liveStateStreamSocketsByGrantId.get(grantId) === sockets) {
				liveStateStreamSocketsByGrantId.delete(grantId);
			}
			stopLiveConnectionGrantRecheckWhenIdle();
		});
		ensureLiveConnectionGrantRecheckTimerRunning();
	};

	const readOwningInstanceAdvertisedAccessForGrant = async (
		grantId: string,
	): Promise<PeerKanbanInstanceOwningAdvertisedAccess | null> => {
		try {
			const [grant, localSettings, advertisedAgents] = await Promise.all([
				findIssuedPeerKanbanInstanceAccessGrantById(grantId),
				readPeerKanbanInstanceAccessLocalSettings(),
				readLocalKanbanInstanceAdvertisedAgentSettings(),
			]);
			if (!grant || grant.revokedAtEpochMs !== null) return null;
			return {
				grantedPermissionLevel: grant.permissionLevel,
				acceptsNewTasksFromPeerInstances: localSettings.acceptsNewTasksFromPeerInstances,
				releasesTasksToPeerInstances: localSettings.releasesTasksToPeerInstances,
				acceptsPeerFileTransfers: localSettings.acceptsPeerFileTransfers,
				peerProtocolVersionCompatible: true,
				supportsTaskVisualizationRead: true,
				supportsTaskWorkspaceFiles: true,
				supportsTaskInterruptionDetails: true,
				supportsTaskEvidenceSearch: true,
				supportsTaskSubtitle: true,
				supportsGitRepositoryInfo: true,
				supportsTaskEvidenceFilter: true,
				supportsTaskDeployment: true,
				defaultAgentId: advertisedAgents.defaultAgentId,
				...(advertisedAgents.installedAgentIds !== undefined
					? { installedAgentIds: advertisedAgents.installedAgentIds }
					: {}),
			};
		} catch {
			return null;
		}
	};

	const cancelListenRetry = (): void => {
		if (listenRetryTimer) clearTimeout(listenRetryTimer);
		listenRetryTimer = null;
	};

	const stopActive = async (): Promise<void> => {
		const stopping = active;
		active = null;
		recordActivePeerKanbanInstanceIngressListener(null, null);
		if (!stopping) return;
		const socketsToClose = [...stopping.connectedSockets];
		// 必须在调用 socket.destroy() 之前检查 socket.closed 并注册 close 监听：
		// Node.js 22 中 destroy() 会同步置 socket.closed=true，但 "close" 事件（含异步审计日志入队）仍在 nextTick 派发；
		// 先注册监听再 destroy 才能确保所有 socket close 回调均在 stopActive 返回前执行完毕，彻底消除 ENOTEMPTY 竞态。
		const socketClosePromises = socketsToClose.map((socket) =>
			socket.closed
				? Promise.resolve()
				: new Promise<void>((resolveSocketClose) => {
						socket.once("close", () => resolveSocketClose());
					}),
		);
		await Promise.all([
			new Promise<void>((resolveClose) => {
				stopping.server.close(() => resolveClose());
				// HTTP 请求体可能已收完，关闭 socket 之外也要让待落盘的接收任务看到中止标记。
				for (const streams of liveMaterialStreamsByGrantId.values()) {
					for (const handle of streams) handle.abort();
				}
				liveMaterialStreamsByGrantId.clear();
				stopLiveConnectionGrantRecheckWhenIdle();
				// server.close 要等所有连接结束，而已升级成 WebSocket 的连接不在 closeAllConnections 的管辖内：
				// 逐个销毁，否则换监听会被一条开着的终端连接卡住，入口在此期间整体不可用。
				for (const socket of socketsToClose) socket.destroy();
				stopping.server.closeAllConnections();
			}),
			...socketClosePromises,
		]);
	};

	const scheduleListenRetry = (reasonMessage: string, listener: PeerKanbanInstanceIngressListenerSettings): void => {
		// 入口起不来（端口被占、地址还没就绪、证书暂不可读）不能拖垮本机看板：告警后继续，并按退避间隔自动重试——
		// 开机时网络地址晚于 runtime 就绪是常态，而这台机器可能没有人能上去手动重试。
		const now = Date.now();
		recordPeerKanbanInstanceIngressListenerFailure({
			message: reasonMessage,
			occurredAtEpochMs: now,
			nextRetryAtEpochMs: now + listenRetryDelayMs,
		});
		deps.warn(
			`对端入口未能在 ${listener.host}:${listener.port} 监听，其他实例暂时无法访问本实例，${Math.round(
				listenRetryDelayMs / 1000,
			)} 秒后重试：${reasonMessage}`,
		);
		listenRetryTimer = setTimeout(() => {
			listenRetryTimer = null;
			void enqueue(reconcile).catch(() => undefined);
		}, listenRetryDelayMs);
		listenRetryTimer.unref();
		listenRetryDelayMs = Math.min(listenRetryDelayMs * 2, LISTEN_RETRY_MAXIMUM_DELAY_MS);
	};

	const getActiveIncomingConnections = (): PeerKanbanInstanceActiveIncomingConnectionsOverview => {
		const byGrantId: Record<string, PeerKanbanInstanceActiveIncomingConnectionCounts> = {};
		const ensureGrantEntry = (grantId: string): PeerKanbanInstanceActiveIncomingConnectionCounts => {
			const existing = byGrantId[grantId];
			if (existing) return existing;
			const created: PeerKanbanInstanceActiveIncomingConnectionCounts = {
				stateStreamCount: 0,
				terminalCount: 0,
				materialStreamCount: 0,
			};
			byGrantId[grantId] = created;
			return created;
		};
		let stateStreamCount = 0;
		for (const [grantId, sockets] of liveStateStreamSocketsByGrantId) {
			if (sockets.size === 0) continue;
			stateStreamCount += sockets.size;
			ensureGrantEntry(grantId).stateStreamCount = sockets.size;
		}
		let terminalCount = 0;
		for (const [grantId, sockets] of liveTerminalSocketsByGrantId) {
			if (sockets.size === 0) continue;
			terminalCount += sockets.size;
			ensureGrantEntry(grantId).terminalCount = sockets.size;
		}
		let materialStreamCount = 0;
		for (const [grantId, streams] of liveMaterialStreamsByGrantId) {
			if (streams.size === 0) continue;
			const materials = [...streams].filter(
				(stream) => stream.kind !== "visualization" && stream.kind !== "delegation",
			).length;
			if (!materials) continue;
			materialStreamCount += materials;
			ensureGrantEntry(grantId).materialStreamCount = materials;
		}
		return { stateStreamCount, terminalCount, materialStreamCount, byGrantId };
	};

	const reconcile = async (): Promise<PeerKanbanInstanceIngressListenerSettings | null> => {
		cancelListenRetry();
		let wanted: PeerKanbanInstanceIngressListenerSettings | null = null;
		let nextPolicySignature: string | null = null;
		let settingsReadErrorMessage: string | null = null;
		if (!closed) {
			try {
				const localSettings = await readPeerKanbanInstanceAccessLocalSettings();
				wanted = localSettings.ingressListener;
				if (wanted !== null || liveStateStreamSocketsByGrantId.size > 0) {
					const advertisedAgents = await readLocalKanbanInstanceAdvertisedAgentSettings();
					nextPolicySignature = buildLocalPeerAccessPolicySignature(localSettings, advertisedAgents);
				}
			} catch (error) {
				// 设置文件读不出来或内容不合法：按「不开入口」处理并告警。入口是可选能力，不能让它拖垮本机看板的启动。
				settingsReadErrorMessage = error instanceof Error ? error.message : String(error);
				deps.warn(`对端入口设置无法读取，入口保持关闭：${settingsReadErrorMessage}`);
			}
		}
		let wantedTlsMaterial: LoadedPeerKanbanInstanceIngressTlsMaterial | null = null;
		if (wanted && isPeerKanbanInstanceIngressListenerTlsEnabled(wanted)) {
			try {
				const identity = await readOrCreatePersistentKanbanInstanceIdentity();
				wantedTlsMaterial = await loadConfiguredPeerIngressTlsMaterial(
					wanted.tls,
					identity.persistentKanbanInstanceId,
				);
			} catch (error) {
				await stopActive();
				scheduleListenRetry(error instanceof Error ? error.message : String(error), wanted);
				return null;
			}
		}
		const wantedTlsFingerprint = wantedTlsMaterial?.sha256Fingerprint ?? null;
		if (
			isSameListener(
				active?.listener ?? null,
				wanted,
				active?.tlsCertificateSha256Fingerprint ?? null,
				wantedTlsFingerprint,
			)
		) {
			if (!wanted) {
				recordPeerKanbanInstanceIngressListenerFailure(
					settingsReadErrorMessage
						? {
								message: `对端入口设置无法读取：${settingsReadErrorMessage}`,
								occurredAtEpochMs: Date.now(),
								nextRetryAtEpochMs: null,
							}
						: null,
				);
			}
			if (nextPolicySignature !== null) {
				const policyChanged =
					lastObservedLocalPeerAccessPolicySignature !== null &&
					lastObservedLocalPeerAccessPolicySignature !== nextPolicySignature;
				lastObservedLocalPeerAccessPolicySignature = nextPolicySignature;
				if (policyChanged && liveStateStreamSocketsByGrantId.size > 0) {
					deps.onPeerAccessSettingsChanged?.();
				}
				if (policyChanged && liveMaterialStreamsByGrantId.size > 0) {
					await disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
				}
			}
			return active?.listener ?? null;
		}
		if (nextPolicySignature !== null) {
			lastObservedLocalPeerAccessPolicySignature = nextPolicySignature;
		}
		await stopActive();
		if (!wanted) {
			recordPeerKanbanInstanceIngressListenerFailure(
				settingsReadErrorMessage
					? {
							message: `对端入口设置无法读取：${settingsReadErrorMessage}`,
							occurredAtEpochMs: Date.now(),
							nextRetryAtEpochMs: null,
						}
					: null,
			);
			return null;
		}
		const connectedSockets = new Set<Socket>();
		const server: Server = wantedTlsMaterial
			? createHttpsServer(
					{
						cert: wantedTlsMaterial.certPem,
						key: wantedTlsMaterial.keyPem,
						minVersion: "TLSv1.2",
					},
					requestListener,
				)
			: createHttpServer(requestListener);
		observeNetworkServer(server, Boolean(wantedTlsMaterial), true, runtimeAppRouter._def.procedures);
		server.keepAliveTimeout = PEER_KANBAN_INSTANCE_INGRESS_KEEP_ALIVE_TIMEOUT_MS;
		server.headersTimeout = PEER_KANBAN_INSTANCE_INGRESS_HEADERS_TIMEOUT_MS;
		const trackConnectedSocket = (socket: Socket) => {
			connectedSockets.add(socket);
			socket.once("close", () => connectedSockets.delete(socket));
		};
		server.on("connection", trackConnectedSocket);
		if (wantedTlsMaterial) {
			server.on("secureConnection", trackConnectedSocket);
		}
		// 入口接受三类 WebSocket 升级：
		// 1. 对端只读状态流（/api/peer-state/ws）：read 及以上档位即可，只推送脱敏后的本机目录与已订阅看板增量；
		// 2. 任务终端（/api/terminal/io & /api/terminal/control）：要求 grant 达到 act_as_user（视同本人），且禁止非任务 shell。
		// 3. 专用 Claude 委派通道：要求已绑定的 operate grant 和本机独立开关。
		server.on("upgrade", (request, socket, head) => {
			socket.on("error", () => {
				if (!socket.destroyed) socket.destroy();
			});
			const rejectUpgrade = (statusLine: string) => {
				if (!socket.destroyed) {
					socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
				}
			};
			void (async () => {
				const authentication = await authenticatePeerKanbanInstanceIngressRequest(request);
				if (!authentication.authenticated) {
					return rejectUpgrade(authentication.httpStatus === 401 ? "401 Unauthorized" : "403 Forbidden");
				}
				const { principal } = authentication;
				const upgradeUrl = new URL(request.url ?? "/", "http://localhost");
				if (upgradeUrl.pathname === DELEGATION_PATH) {
					const audit = (operation: string, success: boolean) =>
						recordPeerKanbanInstanceIngressAccess({
							grantId: principal.grantId,
							accessorPersistentKanbanInstanceId: principal.accessorPersistentKanbanInstanceId,
							accessorDisplayName: principal.accessorDisplayName,
							grantedPermissionLevel: principal.permissionLevel,
							event: "procedure_call",
							procedurePath: `peerDelegation.${operation}`,
							workspaceId: null,
							taskId: null,
							forwardedActorAsDeclaredByAccessor: null,
							outcome: success ? "succeeded" : "failed",
							failureCode: success ? null : "DELEGATION_FAILED",
							terminalChannel: null,
							terminalInboundByteCount: null,
						});
					const rejectDelegation = (status: string) => {
						audit("connect", false);
						return rejectUpgrade(status);
					};
					if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, []))
						return rejectDelegation("426 Upgrade Required");
					if (
						!principal.accessorPersistentKanbanInstanceId ||
						!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "operate") ||
						!(await readPeerKanbanInstanceAccessLocalSettings()).acceptsDelegations
					)
						return rejectDelegation("403 Forbidden");
					if (socket.destroyed) return;
					const untrack = trackLiveMaterialStream(principal.grantId, {
						kind: "delegation",
						minimumPermission: "operate",
						abort: () => {
							socket.destroy();
						},
					});
					socket.once("close", untrack);
					acceptDelegationUpgrade(request, socket as Socket, head, principal.grantId, audit);
					return;
				}
				if (upgradeUrl.pathname === PEER_KANBAN_INSTANCE_STATE_STREAM_PATH) {
					if (!deps.acceptAuthenticatedPeerStateStreamWebSocketUpgrade) {
						return rejectUpgrade("404 Not Found");
					}
					if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) {
						return rejectUpgrade("426 Upgrade Required");
					}
					// 握手配对完成前 grant 尚未绑定来访实例身份，只允许 tRPC 握手，不允许订阅状态流。
					if (principal.accessorPersistentKanbanInstanceId === null) {
						return rejectUpgrade("403 Forbidden");
					}
					trackLiveStateStreamSocket(principal.grantId, principal.permissionLevel, socket as Socket);
					deps.acceptAuthenticatedPeerStateStreamWebSocketUpgrade(request, socket as Socket, head, {
						principal,
						readOwningInstanceAdvertisedAccess: () =>
							readOwningInstanceAdvertisedAccessForGrant(principal.grantId),
					});
					return;
				}
				if (upgradeUrl.pathname !== "/api/terminal/io" && upgradeUrl.pathname !== "/api/terminal/control") {
					return rejectUpgrade("404 Not Found");
				}
				if (!isPeerKanbanInstanceIngressRequestProtocolVersionAcceptable(request, [])) {
					return rejectUpgrade("426 Upgrade Required");
				}
				if (
					!deps.acceptAuthenticatedTerminalWebSocketUpgrade ||
					principal.accessorPersistentKanbanInstanceId === null ||
					!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(principal.permissionLevel, "act_as_user") ||
					isUserShellTerminalSessionTaskId(upgradeUrl.searchParams.get("taskId")?.trim() ?? "")
				) {
					return rejectUpgrade("403 Forbidden");
				}
				trackLiveTerminalSocket(principal.grantId, socket as Socket);
				// 终端键入不带来源、agent 视同用户本人：所属实例这里按连接记下是谁、对哪张卡开的终端。
				const terminalAccess = {
					grantId: principal.grantId,
					accessorPersistentKanbanInstanceId: principal.accessorPersistentKanbanInstanceId,
					accessorDisplayName: principal.accessorDisplayName,
					grantedPermissionLevel: principal.permissionLevel,
					procedurePath: null,
					workspaceId: upgradeUrl.searchParams.get("workspaceId"),
					taskId: upgradeUrl.searchParams.get("taskId"),
					forwardedActorAsDeclaredByAccessor: null,
					outcome: null,
					failureCode: null,
					terminalChannel: upgradeUrl.pathname === "/api/terminal/io" ? ("io" as const) : ("control" as const),
				};
				recordPeerKanbanInstanceIngressAccess({
					...terminalAccess,
					event: "terminal_connected",
					terminalInboundByteCount: null,
				});
				socket.once("close", () => {
					recordPeerKanbanInstanceIngressAccess({
						...terminalAccess,
						event: "terminal_disconnected",
						terminalInboundByteCount: (socket as Socket).bytesRead,
					});
				});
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
			scheduleListenRetry(error instanceof Error ? error.message : String(error), wanted);
			return null;
		}
		listenRetryDelayMs = listenRetryInitialDelayMs;
		active = {
			listener: wanted,
			tlsCertificateSha256Fingerprint: wantedTlsFingerprint,
			server,
			connectedSockets,
		};
		recordActivePeerKanbanInstanceIngressListener(wanted, wantedTlsFingerprint);
		return wanted;
	};

	function enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const next = pendingReconciliation.then(operation, operation);
		pendingReconciliation = next.catch(() => undefined);
		return next;
	}

	return {
		reconcileWithPersistedSettings: () => enqueue(reconcile),
		disconnectLiveConnectionsNoLongerPermittedByTheirGrant,
		getActiveIncomingConnections,
		close: () =>
			enqueue(async () => {
				closed = true;
				cancelListenRetry();
				if (liveConnectionGrantRecheckTimer) clearInterval(liveConnectionGrantRecheckTimer);
				liveConnectionGrantRecheckTimer = null;
				recordPeerKanbanInstanceIngressListenerFailure(null);
				await stopActive();
			}),
	};
}
