import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import type { Readable } from "node:stream";
import {
	doesPeerKanbanInstanceAccessPermissionLevelSatisfy,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
	type PeerKanbanInstanceFileExchangeCapabilities,
	type PeerKanbanInstanceIngressHandshakeResponse,
} from "../core/peer-kanban-instance-access-contract";
import {
	type FileExchangeInboxManifest,
	type FileExchangeOutboxManifest,
	type FileExchangePayloadFormat,
	type FileExchangeSenderActorKind,
	type FileExchangeTargetKind,
	fileExchangeOutboxManifestSchema,
	fileExchangePayloadFormatSchema,
	PEER_FILE_EXCHANGE_ENTRY_FILE_PATH,
	PEER_FILE_EXCHANGE_FORMAT_HEADER,
	PEER_FILE_EXCHANGE_INBOUND_PATH,
	PEER_FILE_EXCHANGE_MANIFEST_HEADER,
	PEER_FILE_EXCHANGE_META_HEADER,
	PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX,
	PEER_FILE_EXCHANGE_SHA256_HEADER,
	type PeerFileExchangeInboundMetadataHeader,
	peerFileExchangeInboundHttpResponseSchema,
	peerFileExchangeInboundMetadataHeaderSchema,
} from "../file-exchange/file-exchange-contract";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	type NormalizedPairedPeerKanbanInstanceRecordWithAccessToken,
	resolvePairedPeerKanbanInstanceByNameOrId,
} from "./paired-peer-kanban-instance-store";
import { performPeerKanbanInstanceIngressHandshakeAsAccessor } from "./peer-kanban-instance-access-local-administration";
import {
	createPeerKanbanInstanceIngressFetch,
	executePeerKanbanInstanceStreamingRequest,
	PeerIngressConnectionError,
	type PeerKanbanInstanceStreamingResponse,
} from "./peer-kanban-instance-ingress-tls-transport";

const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_RANGE_RESUME_ATTEMPTS = 3;

export type PeerFileExchangeTransportErrorCode =
	| "PEER_NOT_FOUND"
	| "PEER_PROTOCOL_MISMATCH"
	| "PEER_UPGRADE_REQUIRED"
	| "PEER_PERMISSION_DENIED"
	| "PEER_FILE_TRANSFERS_DISABLED"
	| "PAYLOAD_TOO_LARGE"
	| "REMOTE_REJECTED"
	| "INTEGRITY_MISMATCH"
	| "STREAM_INTERRUPTED"
	| "ABORTED";

export class PeerFileExchangeTransportError extends Error {
	readonly code: PeerFileExchangeTransportErrorCode;
	readonly httpStatus: number | null;

	constructor(code: PeerFileExchangeTransportErrorCode, message: string, httpStatus: number | null = null) {
		super(message);
		this.name = "PeerFileExchangeTransportError";
		this.code = code;
		this.httpStatus = httpStatus;
	}
}

export interface PeerFileExchangeOutboundEndpoint {
	ingressBaseUrl: string;
	endpointId: string;
	endpointLabel: string;
	accessToken: string;
	persistentKanbanInstanceId: string;
	displayName: string;
	grantId: string;
	tlsCertificateSha256Fingerprint: string | null;
	fallbackEndpoints?: readonly Omit<PeerFileExchangeOutboundEndpoint, "fallbackEndpoints">[];
}

function buildEndpointWithFallbacks(
	record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken,
): PeerFileExchangeOutboundEndpoint {
	const primaryOutbound = buildOutboundEndpointFromPairedPeerRecord(record);
	const fallbackEndpoints: Omit<PeerFileExchangeOutboundEndpoint, "fallbackEndpoints">[] = [];
	if (record.endpointSelectionMode !== "manual" && record.ingressEndpoints.length > 1) {
		for (const candidate of record.ingressEndpoints) {
			if (candidate.id === primaryOutbound.endpointId) continue;
			const built = buildOutboundEndpointFromPairedPeerRecord(record, candidate);
			fallbackEndpoints.push({
				...built,
				displayName: record.displayName,
				grantId: record.grantId,
			});
		}
	}
	return {
		...primaryOutbound,
		displayName: record.displayName,
		grantId: record.grantId,
		...(fallbackEndpoints.length > 0 ? { fallbackEndpoints } : {}),
	};
}

function listCandidateEndpoints(endpoint: PeerFileExchangeOutboundEndpoint): PeerFileExchangeOutboundEndpoint[] {
	const list: PeerFileExchangeOutboundEndpoint[] = [endpoint];
	if (endpoint.fallbackEndpoints) {
		for (const alt of endpoint.fallbackEndpoints) {
			list.push(alt);
		}
	}
	return list;
}

export async function resolvePeerFileExchangeEndpointByNameOrId(nameOrId: string): Promise<{
	record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken;
	endpoint: PeerFileExchangeOutboundEndpoint;
}> {
	let record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken;
	try {
		record = await resolvePairedPeerKanbanInstanceByNameOrId(nameOrId);
	} catch (error) {
		throw new PeerFileExchangeTransportError(
			"PEER_NOT_FOUND",
			error instanceof Error ? error.message : String(error),
			404,
		);
	}
	return {
		record,
		endpoint: buildEndpointWithFallbacks(record),
	};
}

export async function resolvePeerFileExchangeEndpointByInstanceId(persistentKanbanInstanceId: string): Promise<{
	record: NormalizedPairedPeerKanbanInstanceRecordWithAccessToken;
	endpoint: PeerFileExchangeOutboundEndpoint;
}> {
	const record = await findPairedPeerKanbanInstanceRecordWithAccessToken(persistentKanbanInstanceId);
	if (!record) {
		throw new PeerFileExchangeTransportError(
			"PEER_NOT_FOUND",
			`未找到已配对的对端实例：${persistentKanbanInstanceId}`,
			404,
		);
	}
	return {
		record,
		endpoint: buildEndpointWithFallbacks(record),
	};
}

export function encodePeerFileExchangeMetadataHeader(meta: PeerFileExchangeInboundMetadataHeader): string {
	const validated = peerFileExchangeInboundMetadataHeaderSchema.parse(meta);
	return Buffer.from(JSON.stringify(validated), "utf8").toString("base64url");
}

export function decodePeerFileExchangeMetadataHeader(rawHeader: string): PeerFileExchangeInboundMetadataHeader {
	const parsedJson = JSON.parse(Buffer.from(rawHeader.trim(), "base64url").toString("utf8")) as unknown;
	return peerFileExchangeInboundMetadataHeaderSchema.parse(parsedJson);
}

async function readBoundedTextFromStream(stream: Readable, maxBytes = MAX_JSON_RESPONSE_BYTES): Promise<string> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of stream) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > maxBytes) {
			stream.destroy();
			throw new PeerFileExchangeTransportError("REMOTE_REJECTED", "对端返回的响应体超出 JSON 上限。", 502);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function extractErrorMessageFromJsonBody(rawText: string, fallback: string): string {
	try {
		const parsed = JSON.parse(rawText) as { error?: unknown; message?: unknown };
		if (typeof parsed.error === "string" && parsed.error.trim().length > 0) return parsed.error;
		if (typeof parsed.message === "string" && parsed.message.trim().length > 0) return parsed.message;
	} catch {
		// 非 JSON 错误体直接回退。
	}
	return fallback;
}

async function preflightStreamEndpoint(
	endpoint: PeerFileExchangeOutboundEndpoint,
	options: { requestTimeoutMs?: number; signal?: AbortSignal },
) {
	const candidates = listCandidateEndpoints(endpoint);
	let handshake: PeerKanbanInstanceIngressHandshakeResponse | null = null;
	let resolvedEndpoint: PeerFileExchangeOutboundEndpoint = endpoint;
	let lastError: unknown = null;
	for (const candidate of candidates) {
		try {
			handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(
				{
					ingressBaseUrl: candidate.ingressBaseUrl,
					accessToken: candidate.accessToken,
					tlsCertificateSha256Fingerprint: candidate.tlsCertificateSha256Fingerprint,
				},
				{ requestTimeoutMs: options.requestTimeoutMs, signal: options.signal },
			);
			resolvedEndpoint =
				candidate === endpoint
					? candidate
					: {
							...candidate,
							fallbackEndpoints: candidates
								.filter((item) => item !== candidate)
								.map(({ fallbackEndpoints: _alternatives, ...item }) => item),
						};
			break;
		} catch (error) {
			if (options.signal?.aborted) throw new PeerFileExchangeTransportError("ABORTED", "跨实例握手已取消。");
			lastError = error;
		}
	}
	if (!handshake) {
		throw new PeerFileExchangeTransportError(
			"STREAM_INTERRUPTED",
			`与对端实例「${endpoint.displayName}」握手预检失败：${lastError instanceof Error ? lastError.message : String(lastError)}`,
			502,
		);
	}
	if (handshake.owningPersistentKanbanInstanceId !== endpoint.persistentKanbanInstanceId) {
		throw new PeerFileExchangeTransportError(
			"REMOTE_REJECTED",
			`对端实例身份不匹配：期望 ${endpoint.persistentKanbanInstanceId}，实际握手返回 ${handshake.owningPersistentKanbanInstanceId}，已拒绝传输。`,
			409,
		);
	}
	if (handshake.owningPeerProtocolVersion !== PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION) {
		throw new PeerFileExchangeTransportError(
			"PEER_PROTOCOL_MISMATCH",
			`对端实例「${endpoint.displayName}」的跨实例协议版本（v${handshake.owningPeerProtocolVersion}）与本实例（v${PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION}）不一致，请先升级两边版本。`,
			426,
		);
	}
	return { handshake, resolvedEndpoint };
}

export async function openPeerTaskFileStream(input: {
	endpoint: PeerFileExchangeOutboundEndpoint;
	workspaceId: string;
	query: URLSearchParams;
	method: "GET" | "HEAD";
	headers: Record<string, string>;
	signal: AbortSignal;
}) {
	const { response } = await requestPeerFileExchangeStream({
		...input,
		path: `/api/peer-task-file-download?${input.query.toString()}`,
		taskFile: true,
	});
	return response;
}

export async function preflightPeerFileExchangeCapability(
	endpoint: PeerFileExchangeOutboundEndpoint,
	options: {
		requireInboundPush: boolean;
		payloadBytes?: number;
		requestTimeoutMs?: number;
		signal?: AbortSignal;
	},
): Promise<{
	handshake: PeerKanbanInstanceIngressHandshakeResponse;
	capabilities: PeerKanbanInstanceFileExchangeCapabilities;
	resolvedEndpoint: PeerFileExchangeOutboundEndpoint;
}> {
	const { handshake, resolvedEndpoint } = await preflightStreamEndpoint(endpoint, options);
	const capabilities = handshake.fileExchangeCapabilities;
	if (!capabilities) {
		throw new PeerFileExchangeTransportError(
			"PEER_UPGRADE_REQUIRED",
			`对端实例「${endpoint.displayName}」尚未支持跨实例文件传输协议（缺少 fileExchangeCapabilities），请升级对端 Kanban 后重试。`,
			501,
		);
	}
	if (options.requireInboundPush) {
		if (!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(handshake.grantedPermissionLevel, "operate")) {
			throw new PeerFileExchangeTransportError(
				"PEER_PERMISSION_DENIED",
				`当前对「${endpoint.displayName}」的授权档位为 ${handshake.grantedPermissionLevel}，推送文件至少需要 operate 档位（单向只读 grant 可改用 pull 拉取对端 Outbox）。`,
				403,
			);
		}
		if (!capabilities.acceptsPeerFileTransfers) {
			throw new PeerFileExchangeTransportError(
				"PEER_FILE_TRANSFERS_DISABLED",
				`对端实例「${endpoint.displayName}」未开启接收跨实例文件传输开关（acceptsPeerFileTransfers=false），请在对端设置中开启后重试。`,
				403,
			);
		}
		if (options.payloadBytes !== undefined && options.payloadBytes > capabilities.maxTransferBytes) {
			throw new PeerFileExchangeTransportError(
				"PAYLOAD_TOO_LARGE",
				`传输体量 ${options.payloadBytes} 字节超过对端实例「${endpoint.displayName}」的单次上限 ${capabilities.maxTransferBytes} 字节。`,
				413,
			);
		}
	}
	return { handshake, capabilities, resolvedEndpoint };
}

// 每次切换端点都先核对实例身份与能力。只允许在尚未建连时切换 POST，避免重放已送出的请求。
async function requestPeerFileExchangeStream(input: {
	taskFile?: boolean;
	endpoint: PeerFileExchangeOutboundEndpoint;
	workspaceId: string;
	path: string;
	method: "GET" | "HEAD" | "POST";
	headers?: Record<string, string>;
	payload?: { path: string; bytes: number };
	skipCapabilityPreflight?: boolean;
	signal?: AbortSignal;
	attempt?: number;
}): Promise<{ response: PeerKanbanInstanceStreamingResponse; resolvedEndpoint: PeerFileExchangeOutboundEndpoint }> {
	const candidates = listCandidateEndpoints(input.endpoint);
	const offset = (input.attempt ?? 0) % candidates.length;
	const ordered = [...candidates.slice(offset), ...candidates.slice(0, offset)];
	for (const [index, candidate] of ordered.entries()) {
		const hasFallback = index < ordered.length - 1;
		if (!input.skipCapabilityPreflight || candidate !== input.endpoint) {
			try {
				if (input.taskFile) {
					const { handshake } = await preflightStreamEndpoint(
						{ ...candidate, fallbackEndpoints: undefined },
						{ signal: input.signal },
					);
					if (!handshake.supportsTaskWorkspaceFiles)
						throw new PeerFileExchangeTransportError("PEER_UPGRADE_REQUIRED", "请升级任务所属设备。", 501);
					if (handshake.grantedPermissionLevel !== "act_as_user")
						throw new PeerFileExchangeTransportError("PEER_PERMISSION_DENIED", "需要视同本人权限。", 403);
				} else
					await preflightPeerFileExchangeCapability(
						{ ...candidate, fallbackEndpoints: undefined },
						{
							requireInboundPush: input.method === "POST",
							payloadBytes: input.payload?.bytes,
							signal: input.signal,
						},
					);
			} catch (error) {
				if (hasFallback && error instanceof PeerFileExchangeTransportError && error.code === "STREAM_INTERRUPTED")
					continue;
				throw error;
			}
		}
		const body = input.payload ? createReadStream(input.payload.path) : undefined;
		try {
			const response = await executePeerKanbanInstanceStreamingRequest({
				url: candidate.ingressBaseUrl + input.path,
				method: input.method,
				headers: {
					authorization: `Bearer ${candidate.accessToken}`,
					"x-kanban-workspace-id": input.workspaceId,
					[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
						PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
					),
					...input.headers,
				},
				body,
				tlsCertificateSha256Fingerprint: candidate.tlsCertificateSha256Fingerprint,
				signal: input.signal,
				connectTimeoutMs: hasFallback ? 10_000 : undefined,
			});
			return { response, resolvedEndpoint: candidate };
		} catch (error) {
			body?.destroy();
			if (
				!hasFallback ||
				input.signal?.aborted ||
				(input.method === "POST" && !(error instanceof PeerIngressConnectionError))
			)
				throw error;
		}
	}
	throw new PeerFileExchangeTransportError("STREAM_INTERRUPTED", "没有可用的文件传输端点。", 502);
}

export async function pushStagedPayloadToPeerInstance(input: {
	endpoint: PeerFileExchangeOutboundEndpoint;
	targetWorkspaceId: string;
	targetKind: FileExchangeTargetKind;
	targetTaskId?: string | null;
	expectedTargetTaskIncarnationCreatedAtEpochMs?: number | null;
	idempotencyKey: string;
	format: FileExchangePayloadFormat;
	singleFileRelativePath?: string | null;
	stagedPayloadPath: string;
	payloadSha256: string;
	payloadBytes: number;
	label?: string | null;
	note?: string | null;
	skippedEntries?: readonly { relativePath: string; category: string; rule: string }[];
	senderTaskId?: string | null;
	senderWorkspaceId?: string | null;
	senderActorKind?: FileExchangeSenderActorKind;
	pinned?: boolean;
	skipCapabilityPreflight?: boolean;
	signal?: AbortSignal;
}): Promise<{
	deduplicated: boolean;
	manifest: FileExchangeInboxManifest;
	resolvedEndpoint: PeerFileExchangeOutboundEndpoint;
}> {
	const metaHeader = encodePeerFileExchangeMetadataHeader({
		version: 1,
		targetKind: input.targetKind,
		...(input.targetTaskId ? { targetTaskId: input.targetTaskId } : {}),
		...(input.expectedTargetTaskIncarnationCreatedAtEpochMs !== undefined &&
		input.expectedTargetTaskIncarnationCreatedAtEpochMs !== null
			? { expectedTargetTaskIncarnationCreatedAtEpochMs: input.expectedTargetTaskIncarnationCreatedAtEpochMs }
			: {}),
		idempotencyKey: input.idempotencyKey,
		format: input.format,
		...(input.singleFileRelativePath ? { singleFileRelativePath: input.singleFileRelativePath } : {}),
		payloadSha256: input.payloadSha256,
		payloadBytes: input.payloadBytes,
		...(input.label ? { label: input.label } : {}),
		...(input.note ? { note: input.note } : {}),
		...(input.skippedEntries && input.skippedEntries.length > 0
			? { skippedEntries: input.skippedEntries.slice(0, 200) }
			: {}),
		...(input.senderTaskId ? { senderTaskId: input.senderTaskId } : {}),
		...(input.senderWorkspaceId ? { senderWorkspaceId: input.senderWorkspaceId } : {}),
		senderActorKind: input.senderActorKind ?? "cli",
		...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
	});

	let response: PeerKanbanInstanceStreamingResponse;
	let activeEndpoint: PeerFileExchangeOutboundEndpoint;
	try {
		({ response, resolvedEndpoint: activeEndpoint } = await requestPeerFileExchangeStream({
			endpoint: input.endpoint,
			workspaceId: input.targetWorkspaceId,
			path: PEER_FILE_EXCHANGE_INBOUND_PATH,
			method: "POST",
			headers: {
				[PEER_FILE_EXCHANGE_META_HEADER]: metaHeader,
				"content-type":
					input.format === "kpa_archive"
						? "application/vnd.kanban.file-exchange-archive"
						: "application/octet-stream",
				"content-length": String(input.payloadBytes),
			},
			payload: { path: input.stagedPayloadPath, bytes: input.payloadBytes },
			skipCapabilityPreflight: input.skipCapabilityPreflight,
			signal: input.signal,
		}));
	} catch (error) {
		if (error instanceof PeerFileExchangeTransportError) throw error;
		throw new PeerFileExchangeTransportError(
			input.signal?.aborted ? "ABORTED" : "STREAM_INTERRUPTED",
			`向对端实例「${input.endpoint.displayName}」流式推送文件失败：${error instanceof Error ? error.message : String(error)}`,
			null,
		);
	}

	const rawBody = await readBoundedTextFromStream(response.bodyStream);
	if (response.status < 200 || response.status >= 300) {
		const message = extractErrorMessageFromJsonBody(
			rawBody,
			`对端实例「${input.endpoint.displayName}」拒绝接收文件（HTTP ${response.status}）。`,
		);
		const code: PeerFileExchangeTransportErrorCode =
			response.status === 403
				? "PEER_PERMISSION_DENIED"
				: response.status === 413
					? "PAYLOAD_TOO_LARGE"
					: response.status === 426
						? "PEER_PROTOCOL_MISMATCH"
						: "REMOTE_REJECTED";
		throw new PeerFileExchangeTransportError(code, message, response.status);
	}

	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(rawBody);
	} catch {
		throw new PeerFileExchangeTransportError("REMOTE_REJECTED", "对端返回了无法解析的文件接收回执。", 502);
	}
	const parsed = peerFileExchangeInboundHttpResponseSchema.safeParse(parsedJson);
	if (!parsed.success) {
		throw new PeerFileExchangeTransportError("REMOTE_REJECTED", "对端返回的文件接收回执缺少必要字段。", 502);
	}
	return {
		deduplicated: parsed.data.deduplicated,
		manifest: parsed.data.manifest,
		resolvedEndpoint: activeEndpoint,
	};
}

function parseContentRangeTotalBytes(contentRange: string | null): number | null {
	if (!contentRange) return null;
	const match = /^bytes \d+-\d+\/(\d+)$/u.exec(contentRange.trim());
	if (!match?.[1]) return null;
	const total = Number.parseInt(match[1], 10);
	return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

async function computeFileSha256(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	await new Promise<void>((resolveHash, rejectHash) => {
		const stream = createReadStream(filePath);
		stream.on("data", (chunk: Buffer | string) => {
			hash.update(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
		});
		stream.once("error", rejectHash);
		stream.once("end", resolveHash);
	});
	return hash.digest("hex");
}

export async function pullOutboxPackageFromPeerInstanceToFile(input: {
	endpoint: PeerFileExchangeOutboundEndpoint;
	sourceWorkspaceId: string;
	sourceTaskId: string;
	packageId: string;
	destinationStagingFilePath: string;
	maxTransferBytes: number;
	maxRangeResumeAttempts?: number;
	skipCapabilityPreflight?: boolean;
	signal?: AbortSignal;
}): Promise<{
	format: FileExchangePayloadFormat;
	payloadSha256: string;
	totalBytes: number;
	manifest: FileExchangeOutboxManifest | null;
	resumedByteRanges: number;
}> {
	const maxResumeAttempts = Math.max(0, input.maxRangeResumeAttempts ?? DEFAULT_MAX_RANGE_RESUME_ATTEMPTS);
	let writtenBytes = 0;
	let expectedTotalBytes: number | null = null;
	let expectedSha256: string | null = null;
	let format: FileExchangePayloadFormat | null = null;
	let manifest: FileExchangeOutboxManifest | null = null;
	let resumedByteRanges = 0;
	let attempt = 0;

	try {
		const existingStat = await stat(input.destinationStagingFilePath).catch(() => null);
		if (existingStat?.isFile() && existingStat.size > 0) {
			writtenBytes = existingStat.size;
		}

		while (true) {
			let response: PeerKanbanInstanceStreamingResponse;
			try {
				({ response } = await requestPeerFileExchangeStream({
					endpoint: input.endpoint,
					workspaceId: input.sourceWorkspaceId,
					path: `${PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX}${encodeURIComponent(input.sourceTaskId)}/${encodeURIComponent(input.packageId)}`,
					method: "GET",
					headers: writtenBytes > 0 ? { range: `bytes=${writtenBytes}-` } : undefined,
					signal: input.signal,
					skipCapabilityPreflight: input.skipCapabilityPreflight,
					attempt,
				}));
			} catch (connectErr) {
				if (connectErr instanceof PeerFileExchangeTransportError && connectErr.code !== "STREAM_INTERRUPTED")
					throw connectErr;
				if (input.signal?.aborted) {
					throw new PeerFileExchangeTransportError("ABORTED", "跨实例拉取已被取消。", null);
				}
				if (attempt < maxResumeAttempts && writtenBytes > 0) {
					attempt += 1;
					continue;
				}
				throw new PeerFileExchangeTransportError(
					"STREAM_INTERRUPTED",
					`连接对端拉取 Outbox 失败：${connectErr instanceof Error ? connectErr.message : String(connectErr)}`,
					null,
				);
			}

			if (response.status === 416 && writtenBytes > 0 && expectedTotalBytes === null) {
				// 已有文件可能正好等于完整长度，或与远端不符：清零重拉一次。
				response.bodyStream.resume();
				await unlink(input.destinationStagingFilePath).catch(() => undefined);
				writtenBytes = 0;
				continue;
			}

			if (response.status !== 200 && response.status !== 206) {
				const rawErr = await readBoundedTextFromStream(response.bodyStream);
				const message = extractErrorMessageFromJsonBody(
					rawErr,
					`从对端实例「${input.endpoint.displayName}」拉取 Outbox 包失败（HTTP ${response.status}）。`,
				);
				const code: PeerFileExchangeTransportErrorCode =
					response.status === 403
						? "PEER_PERMISSION_DENIED"
						: response.status === 426
							? "PEER_PROTOCOL_MISMATCH"
							: "REMOTE_REJECTED";
				throw new PeerFileExchangeTransportError(code, message, response.status);
			}

			if (response.status === 200 && writtenBytes > 0) {
				// 对端忽略了 Range，回退从头覆写。
				writtenBytes = 0;
			} else if (response.status === 206 && writtenBytes > 0) {
				resumedByteRanges += 1;
			}

			const headerFormat = response.headers.get(PEER_FILE_EXCHANGE_FORMAT_HEADER);
			if (headerFormat) {
				const parsedFormat = fileExchangePayloadFormatSchema.safeParse(headerFormat);
				if (parsedFormat.success) format = parsedFormat.data;
			}
			const headerSha = response.headers.get(PEER_FILE_EXCHANGE_SHA256_HEADER);
			if (headerSha && /^[0-9a-f]{64}$/u.test(headerSha)) {
				if (expectedSha256 && expectedSha256 !== headerSha) {
					response.abort();
					throw new PeerFileExchangeTransportError(
						"INTEGRITY_MISMATCH",
						"续传期间远端 Outbox 包摘要发生变化，已中止拉取。",
						409,
					);
				}
				expectedSha256 = headerSha;
			}
			const headerManifest = response.headers.get(PEER_FILE_EXCHANGE_MANIFEST_HEADER);
			if (headerManifest && !manifest) {
				try {
					const parsedManifest = fileExchangeOutboxManifestSchema.safeParse(
						JSON.parse(Buffer.from(headerManifest, "base64url").toString("utf8")),
					);
					if (parsedManifest.success) manifest = parsedManifest.data;
				} catch {
					// 可选头解析失败不阻塞主数据校验。
				}
			}

			const totalFromRange =
				response.status === 206 ? parseContentRangeTotalBytes(response.headers.get("content-range")) : null;
			const contentLengthRaw = response.headers.get("content-length");
			const contentLength =
				contentLengthRaw !== null && /^\d+$/u.test(contentLengthRaw) ? Number.parseInt(contentLengthRaw, 10) : null;
			const resolvedTotal = totalFromRange ?? (response.status === 200 ? contentLength : null);
			if (resolvedTotal !== null) {
				if (resolvedTotal > input.maxTransferBytes) {
					response.abort();
					throw new PeerFileExchangeTransportError(
						"PAYLOAD_TOO_LARGE",
						`远端 Outbox 包体积（${resolvedTotal} 字节）超过本机接收上限（${input.maxTransferBytes} 字节）。`,
						413,
					);
				}
				expectedTotalBytes = resolvedTotal;
			}

			const writeStream = createWriteStream(input.destinationStagingFilePath, {
				flags: writtenBytes > 0 ? "a" : "w",
				mode: 0o600,
			});

			let streamError: unknown = null;
			let receivedInThisAttempt = writtenBytes;
			try {
				await new Promise<void>((resolveWrite, rejectWrite) => {
					let settled = false;
					let closingWriteStream = false;
					const settleResolve = () => {
						if (settled) return;
						settled = true;
						resolveWrite();
					};
					const settleReject = (err: unknown) => {
						if (settled) return;
						settled = true;
						rejectWrite(err);
					};
					const fail = (err: unknown) => {
						if (settled || closingWriteStream) return;
						closingWriteStream = true;
						response.abort();
						// 仅在 writeStream.end 刷盘回调或 error 回调中最终 settle，避免刷盘报错（如 ENOSPC）被提前置位的 settled 吞掉而死锁。
						if (!writeStream.destroyed && !writeStream.writableEnded) {
							writeStream.end(() => settleReject(err));
						} else if (!writeStream.closed) {
							writeStream.once("close", () => settleReject(err));
						} else {
							settleReject(err);
						}
					};
					writeStream.once("error", (err) => {
						response.abort();
						writeStream.destroy();
						settleReject(err);
					});
					response.bodyStream.once("error", fail);
					response.bodyStream.on("data", (chunk: Buffer | string) => {
						if (closingWriteStream || settled) return;
						const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						receivedInThisAttempt += buf.length;
						if (receivedInThisAttempt > input.maxTransferBytes) {
							fail(
								new PeerFileExchangeTransportError(
									"PAYLOAD_TOO_LARGE",
									`远端 Outbox 流字节数超过本机上限（${input.maxTransferBytes} 字节）。`,
									413,
								),
							);
							return;
						}
						if (!writeStream.write(buf)) {
							response.bodyStream.pause();
							writeStream.once("drain", () => response.bodyStream.resume());
						}
					});
					response.bodyStream.once("end", () => {
						if (settled || closingWriteStream) return;
						closingWriteStream = true;
						writeStream.end(() => settleResolve());
					});
					response.bodyStream.once("aborted", () => {
						fail(new PeerFileExchangeTransportError("STREAM_INTERRUPTED", "对端下载流意外中止。", null));
					});
					response.bodyStream.once("close", () => {
						if (!settled && !closingWriteStream && !response.bodyStream.readableEnded) {
							fail(new PeerFileExchangeTransportError("STREAM_INTERRUPTED", "对端下载流提前关闭。", null));
						}
					});
				});
			} catch (err) {
				streamError = err;
			} finally {
				if (!writeStream.closed) {
					await new Promise<void>((resolveClose) => {
						writeStream.once("close", () => resolveClose());
						if (!writeStream.destroyed) writeStream.destroy();
					});
				}
			}

			// 关键不变式：始终以磁盘实际已刷盘字节数作为下一轮 Range 偏移，绝不采信未刷盘内存计数。
			const diskStat = await stat(input.destinationStagingFilePath).catch(() => null);
			writtenBytes = diskStat?.isFile() ? diskStat.size : 0;

			if (streamError) {
				if (
					streamError instanceof PeerFileExchangeTransportError &&
					(streamError.code === "PAYLOAD_TOO_LARGE" || streamError.code === "INTEGRITY_MISMATCH")
				) {
					throw streamError;
				}
				if (input.signal?.aborted) {
					throw new PeerFileExchangeTransportError("ABORTED", "跨实例拉取已被取消。", null);
				}
				const canResume =
					attempt < maxResumeAttempts && (expectedTotalBytes === null || writtenBytes < expectedTotalBytes);
				if (canResume) {
					attempt += 1;
					continue;
				}
				throw new PeerFileExchangeTransportError(
					"STREAM_INTERRUPTED",
					`从对端拉取 Outbox 流中断（已落盘 ${writtenBytes} 字节）：${streamError instanceof Error ? streamError.message : String(streamError)}`,
					null,
				);
			}

			if (expectedTotalBytes !== null && writtenBytes < expectedTotalBytes) {
				if (attempt < maxResumeAttempts) {
					attempt += 1;
					continue;
				}
				throw new PeerFileExchangeTransportError(
					"STREAM_INTERRUPTED",
					`远端 Outbox 流提前结束：期望 ${expectedTotalBytes} 字节，实际仅落盘 ${writtenBytes} 字节。`,
					null,
				);
			}
			break;
		}

		const actualSha256 = await computeFileSha256(input.destinationStagingFilePath);
		if (expectedSha256 && actualSha256 !== expectedSha256) {
			throw new PeerFileExchangeTransportError(
				"INTEGRITY_MISMATCH",
				`拉取到的 Outbox 包 SHA-256 校验失败（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）。`,
				502,
			);
		}
		const resolvedFormat: FileExchangePayloadFormat = format ?? "kpa_archive";
		return {
			format: resolvedFormat,
			payloadSha256: actualSha256,
			totalBytes: writtenBytes,
			manifest,
			resumedByteRanges,
		};
	} catch (error) {
		await unlink(input.destinationStagingFilePath).catch(() => undefined);
		throw error;
	}
}

export async function openPeerFileExchangeEntryFileStream(input: {
	endpoint: PeerFileExchangeOutboundEndpoint;
	workspaceIdOnOwningInstance: string;
	scope: "task_inbox" | "task_outbox" | "workspace_inbox";
	taskId?: string | null;
	entryId: string;
	relativePath: string;
	method?: "GET" | "HEAD";
	rangeHeader?: string | null;
	signal?: AbortSignal;
}): Promise<PeerKanbanInstanceStreamingResponse> {
	const search = new URLSearchParams({
		scope: input.scope,
		entryId: input.entryId,
		file: input.relativePath,
		...(input.taskId ? { taskId: input.taskId } : {}),
	});
	const { response } = await requestPeerFileExchangeStream({
		endpoint: input.endpoint,
		workspaceId: input.workspaceIdOnOwningInstance,
		path: `${PEER_FILE_EXCHANGE_ENTRY_FILE_PATH}?${search.toString()}`,
		method: input.method ?? "GET",
		headers: input.rangeHeader ? { range: input.rangeHeader } : undefined,
		signal: input.signal,
		skipCapabilityPreflight: true,
	});
	return response;
}

export async function openPeerFileExchangeOutboxArchiveStream(input: {
	endpoint: PeerFileExchangeOutboundEndpoint;
	workspaceIdOnOwningInstance: string;
	taskId: string;
	packageId: string;
	method?: "GET" | "HEAD";
	rangeHeader?: string | null;
	signal?: AbortSignal;
}): Promise<PeerKanbanInstanceStreamingResponse> {
	const { response } = await requestPeerFileExchangeStream({
		endpoint: input.endpoint,
		workspaceId: input.workspaceIdOnOwningInstance,
		path: `${PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX}${encodeURIComponent(input.taskId)}/${encodeURIComponent(input.packageId)}`,
		method: input.method ?? "GET",
		headers: input.rangeHeader ? { range: input.rangeHeader } : undefined,
		signal: input.signal,
		skipCapabilityPreflight: true,
	});
	return response;
}

// 复用对端入口的 deliverPeerInstanceOriginatedTaskMessage（直发 JSON POST，避免与 app-router.ts 循环依赖；支持多端点回退）。
export async function deliverPeerFileExchangeTaskNotification(input: {
	endpoint: PeerFileExchangeOutboundEndpoint;
	targetWorkspaceId: string;
	targetTaskId: string;
	expectedTaskIncarnationCreatedAtEpochMs?: number;
	text: string;
	source: string;
	idempotencyKey: string;
}): Promise<{ notified: boolean; notificationError: string | null }> {
	const promptSha256 = createHash("sha256").update(input.text, "utf8").digest("hex");
	const candidates = listCandidateEndpoints(input.endpoint);
	let lastErrorMessage = "对端未受理通知消息。";
	for (const candidate of candidates) {
		const ingressFetch = createPeerKanbanInstanceIngressFetch({
			tlsCertificateSha256Fingerprint: candidate.tlsCertificateSha256Fingerprint,
		});
		try {
			const response = await ingressFetch(
				`${candidate.ingressBaseUrl}/api/trpc/runtime.deliverPeerInstanceOriginatedTaskMessage`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${candidate.accessToken}`,
						"content-type": "application/json",
						"x-kanban-workspace-id": input.targetWorkspaceId,
						[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
							PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
						),
					},
					body: JSON.stringify({
						taskId: input.targetTaskId,
						...(input.expectedTaskIncarnationCreatedAtEpochMs !== undefined
							? { expectedTaskIncarnationCreatedAtEpochMs: input.expectedTaskIncarnationCreatedAtEpochMs }
							: {}),
						text: input.text,
						source: input.source,
						idempotencyKey: input.idempotencyKey,
						promptSha256,
					}),
					signal: AbortSignal.timeout(15_000),
				},
			);
			const rawText = await response.text();
			if (!response.ok) {
				return {
					notified: false,
					notificationError: extractErrorMessageFromJsonBody(
						rawText,
						`对端通知消息失败（HTTP ${response.status}）。`,
					),
				};
			}
			const parsed = JSON.parse(rawText) as {
				result?: { data?: { ok?: boolean; error?: string | null } };
			};
			const data = parsed.result?.data;
			if (data?.ok) {
				return { notified: true, notificationError: null };
			}
			return {
				notified: false,
				notificationError: typeof data?.error === "string" && data.error ? data.error : "对端未受理通知消息。",
			};
		} catch (error) {
			lastErrorMessage = error instanceof Error ? error.message : String(error);
		}
	}
	return {
		notified: false,
		notificationError: lastErrorMessage,
	};
}
