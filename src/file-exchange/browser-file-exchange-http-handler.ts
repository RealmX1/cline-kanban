import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE } from "../core/kanban-web-ui-page-load-request-origin-nonce";
import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	openPeerFileExchangeEntryFileStream,
	openPeerFileExchangeOutboxArchiveStream,
	type PeerFileExchangeOutboundEndpoint,
	PeerFileExchangeTransportError,
	preflightPeerFileExchangeCapability,
	pushStagedPayloadToPeerInstance,
	resolvePeerFileExchangeEndpointByInstanceId,
} from "../peer-kanban-instance-access/peer-file-exchange-transport";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import type { FileExchangeTargetKind } from "./file-exchange-contract";
import { FileExchangePolicyError, validateRelativePathsForFileExchangeInbound } from "./file-exchange-policy";
import type { FileExchangeService } from "./file-exchange-service";

export const BROWSER_FILE_EXCHANGE_UPLOAD_PATH = "/api/file-exchange/upload" as const;
export const BROWSER_FILE_EXCHANGE_DOWNLOAD_PATH = "/api/file-exchange/download" as const;

export interface BrowserFileExchangeHttpHandlerDependencies {
	fileExchangeApi: FileExchangeService;
	resolveLocalWorkspaceScopeById: (
		workspaceId: string,
	) => Promise<{ workspaceId: string; workspacePath: string } | null>;
	verifyWebUiPageLoadRequestOriginNonce?: (req: IncomingMessage) => "verified" | "unknown" | "absent";
	warn?: (message: string) => void;
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
	if (res.headersSent) return;
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	res.end(JSON.stringify(payload));
}

function readSingleHeader(req: IncomingMessage, name: string): string | null {
	const raw = req.headers[name.toLowerCase()];
	const value = Array.isArray(raw) ? raw[0] : raw;
	const trimmed = value?.trim();
	return trimmed ? trimmed : null;
}

function readWorkspaceIdFromRequestOrQuery(req: IncomingMessage, requestUrl: URL): string | null {
	return requestUrl.searchParams.get("workspaceId")?.trim() || readSingleHeader(req, "x-kanban-workspace-id");
}

function parseSingleByteRangeHeader(
	rangeHeader: string | string[] | undefined,
	totalByteLength: number,
): { status: 200; start: number; end: number } | { status: 206; start: number; end: number } | { status: 416 } {
	const raw = Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader;
	if (!raw || raw.trim() === "") {
		return { status: 200, start: 0, end: Math.max(0, totalByteLength - 1) };
	}
	if (totalByteLength === 0) return { status: 416 };
	const match = /^bytes=(\d+)-(\d*)$/u.exec(raw.trim());
	if (!match) return { status: 416 };
	const start = Number.parseInt(match[1] ?? "", 10);
	const endRaw = match[2] ?? "";
	const end = endRaw === "" ? totalByteLength - 1 : Math.min(Number.parseInt(endRaw, 10), totalByteLength - 1);
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		start >= totalByteLength ||
		end < start
	) {
		return { status: 416 };
	}
	return { status: 206, start, end };
}

function mapErrorToHttpStatus(error: unknown): { status: number; message: string; violations?: unknown } {
	if (error instanceof Error && "code" in error && error.code === "OUTBOX_DOWNLOAD_BUSY") {
		return { status: 503, message: error.message };
	}
	if (error instanceof FileExchangePolicyError) {
		return { status: 422, message: error.message, violations: error.violations };
	}
	if (error instanceof PeerFileExchangeTransportError) {
		return { status: error.httpStatus ?? 502, message: error.message };
	}
	const message = error instanceof Error ? error.message : String(error);
	if (
		message.includes("只读列") ||
		message.includes("Done") ||
		message.includes("代次") ||
		message.includes("配额") ||
		message.includes("单活围栏") ||
		message.includes("已用于不同的文件")
	) {
		return { status: 409, message };
	}
	if (message.includes("无权") || message.includes("已关闭 Workspace Inbox") || message.includes("安全门禁拒绝")) {
		return { status: 403, message };
	}
	if (message.includes("不存在") || message.includes("未找到")) {
		return { status: 404, message };
	}
	if (message.includes("超出上限") || message.includes("体积")) {
		return { status: 413, message };
	}
	return { status: 400, message };
}

// 浏览器流式上传入口：POST /api/file-exchange/upload
// - 原始请求体直接流式落暂存文件并边写边算 SHA-256，零内存缓冲、零 Base64 膨胀；
// - 本机项目直接经 FileExchangeService.ingestArchiveToTarget(single_file) 落盘；
// - 限定项目 ID（<instance>~<workspaceId>）透明流式转发到所属实例对端入口。
export async function handleBrowserFileExchangeUploadHttpRequest(
	req: IncomingMessage,
	res: ServerResponse,
	requestUrl: URL,
	deps: BrowserFileExchangeHttpHandlerDependencies,
): Promise<void> {
	if (req.method !== "POST") {
		writeJson(res, 405, { error: "只支持 POST 流式上传文件。" });
		return;
	}
	const rawWorkspaceId = readWorkspaceIdFromRequestOrQuery(req, requestUrl);
	if (!rawWorkspaceId) {
		writeJson(res, 400, { error: "缺少 workspaceId 参数或 x-kanban-workspace-id 请求头。" });
		return;
	}
	const isPeerTarget = looksLikePeerKanbanInstanceQualifiedWorkspaceId(rawWorkspaceId);
	let nonceStatus: "verified" | "unknown" | "absent" = "absent";
	if (deps.verifyWebUiPageLoadRequestOriginNonce) {
		nonceStatus = deps.verifyWebUiPageLoadRequestOriginNonce(req);
		if (nonceStatus === "unknown") {
			writeJson(res, 403, {
				error: KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
			});
			return;
		}
		if (isPeerTarget && nonceStatus !== "verified") {
			writeJson(res, 403, {
				error: "跨实例浏览器文件上传必须携带已验证的页面来源 Nonce（请刷新页面后重试）。",
			});
			return;
		}
	}
	const rawTargetKind =
		requestUrl.searchParams.get("targetKind")?.trim() ||
		readSingleHeader(req, "x-kanban-file-exchange-target-kind") ||
		"task_inbox";
	if (rawTargetKind !== "task_inbox" && rawTargetKind !== "workspace_inbox") {
		writeJson(res, 400, { error: "targetKind 必须是 task_inbox 或 workspace_inbox。" });
		return;
	}
	const targetKind: FileExchangeTargetKind = rawTargetKind;
	const targetTaskId =
		requestUrl.searchParams.get("taskId")?.trim() || readSingleHeader(req, "x-kanban-file-exchange-task-id") || null;
	if (targetKind === "task_inbox" && !targetTaskId) {
		writeJson(res, 400, { error: "上传到 task_inbox 时必须提供 taskId。" });
		return;
	}
	const rawIncarnation = requestUrl.searchParams.get("expectedTargetTaskIncarnationCreatedAtEpochMs");
	const expectedTargetTaskIncarnationCreatedAtEpochMs = rawIncarnation === null ? undefined : Number(rawIncarnation);
	if (
		rawIncarnation !== null &&
		(targetKind !== "task_inbox" ||
			!/^[1-9]\d*$/u.test(rawIncarnation) ||
			!Number.isSafeInteger(expectedTargetTaskIncarnationCreatedAtEpochMs))
	) {
		writeJson(res, 400, { error: "目标任务代次必须是正整数且只能用于 task_inbox。" });
		return;
	}
	const rawFileNameHeader = readSingleHeader(req, "x-kanban-file-exchange-filename");
	let rawFileName = requestUrl.searchParams.get("fileName")?.trim() ?? "";
	if (!rawFileName && rawFileNameHeader) {
		try {
			rawFileName = decodeURIComponent(rawFileNameHeader);
		} catch {
			rawFileName = rawFileNameHeader;
		}
	}
	const normalizedFileName = rawFileName.trim().replace(/\\/gu, "/");
	if (!normalizedFileName) {
		writeJson(res, 400, { error: "缺少 fileName 参数或 x-kanban-file-exchange-filename 请求头。" });
		return;
	}
	try {
		validateRelativePathsForFileExchangeInbound([normalizedFileName]);
	} catch (error) {
		const mapped = mapErrorToHttpStatus(error);
		writeJson(res, mapped.status, {
			error: mapped.message,
			...(mapped.violations ? { violations: mapped.violations } : {}),
		});
		return;
	}

	const rawNoteHeader = readSingleHeader(req, "x-kanban-file-exchange-note");
	let note = requestUrl.searchParams.get("note")?.trim() || null;
	if (!note && rawNoteHeader) {
		try {
			note = decodeURIComponent(rawNoteHeader).trim() || null;
		} catch {
			note = rawNoteHeader.trim() || null;
		}
	}
	const idempotencyKey =
		requestUrl.searchParams.get("idempotencyKey")?.trim() ||
		readSingleHeader(req, "x-kanban-file-exchange-idempotency-key") ||
		`web-upload-${randomUUID()}`;

	const maxTransferBytes = deps.fileExchangeApi.getMaxTransferBytes();
	const declaredContentLengthRaw = readSingleHeader(req, "content-length");
	let declaredLength: number | undefined;
	if (declaredContentLengthRaw && /^\d+$/u.test(declaredContentLengthRaw)) {
		declaredLength = Number.parseInt(declaredContentLengthRaw, 10);
		if (declaredLength > maxTransferBytes) {
			writeJson(res, 413, {
				error: `上传文件大小（${Math.ceil(declaredLength / 1024 / 1024)} MiB）超过上限（${Math.floor(maxTransferBytes / 1024 / 1024)} MiB）。`,
			});
			return;
		}
	}

	// 提前校验目标：远端项目在落任何暂存字节前先解析对端并完成能力/开关预检，失败立即返回零落盘；本机项目先验项目存在。
	let preflightedPeerTarget: {
		endpoint: PeerFileExchangeOutboundEndpoint;
		workspaceIdOnOwningInstance: string;
	} | null = null;
	let resolvedLocalWorkspace: { workspaceId: string; workspacePath: string } | null = null;
	try {
		if (isPeerTarget) {
			const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(rawWorkspaceId);
			if (!parsed) {
				writeJson(res, 400, { error: "跨实例项目标识格式不合法。" });
				return;
			}
			const { endpoint } = await resolvePeerFileExchangeEndpointByInstanceId(parsed.persistentKanbanInstanceId);
			const preflight = await preflightPeerFileExchangeCapability(endpoint, {
				requireInboundPush: true,
				payloadBytes: declaredLength,
			});
			preflightedPeerTarget = {
				endpoint: preflight.resolvedEndpoint,
				workspaceIdOnOwningInstance: parsed.workspaceId,
			};
		} else {
			resolvedLocalWorkspace = await deps.resolveLocalWorkspaceScopeById(rawWorkspaceId);
			if (!resolvedLocalWorkspace) {
				writeJson(res, 404, { error: "指定项目不存在。" });
				return;
			}
		}
	} catch (error) {
		const mapped = mapErrorToHttpStatus(error);
		writeJson(res, mapped.status, { error: mapped.message });
		return;
	}

	let stagingFilePath: string | null = null;
	try {
		stagingFilePath = await deps.fileExchangeApi.createStagingFilePath("browser-upload");
		const writeStream = createWriteStream(stagingFilePath, { flags: "wx", mode: 0o600 });
		const hash = createHash("sha256");
		let receivedBytes = 0;
		let exceededLimit = false;

		await new Promise<void>((resolveRead, rejectRead) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				resolveRead();
			};
			const fail = (err: unknown) => {
				if (settled) return;
				settled = true;
				rejectRead(err);
			};
			writeStream.once("error", fail);
			req.once("error", fail);
			req.once("aborted", () => {
				if (!writeStream.destroyed) writeStream.destroy();
				fail(new Error("上传连接已中断。"));
			});
			req.on("data", (chunk: Buffer | string) => {
				if (exceededLimit) return;
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				receivedBytes += buf.length;
				if (receivedBytes > maxTransferBytes) {
					exceededLimit = true;
					req.pause();
					writeStream.destroy();
					done();
					return;
				}
				hash.update(buf);
				if (!writeStream.write(buf)) {
					req.pause();
					writeStream.once("drain", () => {
						if (!exceededLimit) req.resume();
					});
				}
			});
			req.once("end", () => {
				if (exceededLimit) {
					done();
					return;
				}
				writeStream.end(() => done());
			});
		});

		if (exceededLimit) {
			writeJson(res, 413, {
				error: `上传文件大小超过单次传输上限（${Math.floor(maxTransferBytes / 1024 / 1024)} MiB）。`,
			});
			return;
		}

		const payloadSha256 = hash.digest("hex");

		// 跨实例流式转发：预检已前置完成，这里直接推流并监听 res.once("close")（非已读完的 req）处理浏览器断连取消。
		if (preflightedPeerTarget) {
			const abortController = new AbortController();
			const onClientDisconnect = () => {
				if (!res.writableEnded) abortController.abort();
			};
			res.once("close", onClientDisconnect);
			try {
				const pushed = await pushStagedPayloadToPeerInstance({
					endpoint: preflightedPeerTarget.endpoint,
					targetWorkspaceId: preflightedPeerTarget.workspaceIdOnOwningInstance,
					targetKind,
					targetTaskId,
					expectedTargetTaskIncarnationCreatedAtEpochMs,
					idempotencyKey,
					format: "single_file",
					singleFileRelativePath: normalizedFileName,
					stagedPayloadPath: stagingFilePath,
					payloadSha256,
					payloadBytes: receivedBytes,
					note,
					senderActorKind: "web_ui",
					skipCapabilityPreflight: true,
					signal: abortController.signal,
				});
				writeJson(res, 200, {
					ok: true,
					deduplicated: pushed.deduplicated,
					manifest: pushed.manifest,
					landedFilePath: join(pushed.manifest.landedDirectoryPath, normalizedFileName),
				});
				return;
			} finally {
				res.off("close", onClientDisconnect);
			}
		}

		// 本机项目直接落盘。
		const workspaceScope = resolvedLocalWorkspace;
		if (!workspaceScope) {
			writeJson(res, 404, { error: "指定项目不存在。" });
			return;
		}
		const localIdentity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(() => null);
		const isVerifiedWebUi = nonceStatus === "verified" || !deps.verifyWebUiPageLoadRequestOriginNonce;
		const landed = await deps.fileExchangeApi.ingestArchiveToTarget({
			archivePath: stagingFilePath,
			format: "single_file",
			singleFileRelativePath: normalizedFileName,
			targetKind,
			targetWorkspaceId: workspaceScope.workspaceId,
			targetTaskId,
			expectedTargetTaskIncarnationCreatedAtEpochMs,
			idempotencyNamespace: isVerifiedWebUi ? "web_ui" : "http_api",
			idempotencyKey,
			note,
			sourceAttribution: {
				originKind: isVerifiedWebUi ? "local_web_ui" : "local_cli",
				instanceId: localIdentity?.persistentKanbanInstanceId ?? null,
				instanceDisplayName: localIdentity?.displayName ?? null,
				workspaceId: workspaceScope.workspaceId,
				taskId: targetTaskId,
				actorKind: isVerifiedWebUi ? "web_ui" : "runtime_caller",
				declaredSummary: isVerifiedWebUi ? "来自本机浏览器工作台上传" : "来自本机 HTTP 上传请求",
			},
		});
		writeJson(res, 200, {
			ok: true,
			deduplicated: landed.deduplicated,
			manifest: landed.manifest,
			landedFilePath: join(landed.manifest.landedDirectoryPath, normalizedFileName),
		});
	} catch (error) {
		const mapped = mapErrorToHttpStatus(error);
		if (mapped.status >= 500) {
			deps.warn?.(`浏览器文件交换上传失败：${mapped.message}`);
		}
		writeJson(res, mapped.status, {
			error: mapped.message,
			...(mapped.violations ? { violations: mapped.violations } : {}),
		});
	} finally {
		if (stagingFilePath) {
			await unlink(stagingFilePath).catch(() => undefined);
		}
	}
}

function attachmentDisposition(fileName: string): string {
	const asciiFallbackName = fileName.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\/]/gu, "_");
	const encodedFileName = encodeURIComponent(fileName).replaceAll("'", "%27");
	return `attachment; filename="${asciiFallbackName}"; filename*=UTF-8''${encodedFileName}`;
}

// 浏览器流式下载入口：GET/HEAD /api/file-exchange/download
// - 本机项目从受管 Inbox/Outbox 直接流式输出（支持 Range 续传）；
// - 限定项目 ID（<instance>~<workspaceId>）直通管道转发所属实例响应流，零本地落盘缓冲。
export async function handleBrowserFileExchangeDownloadHttpRequest(
	req: IncomingMessage,
	res: ServerResponse,
	requestUrl: URL,
	deps: BrowserFileExchangeHttpHandlerDependencies,
): Promise<void> {
	if (req.method !== "GET" && req.method !== "HEAD") {
		writeJson(res, 405, { error: "只支持 GET 或 HEAD 下载文件。" });
		return;
	}
	const rawWorkspaceId = readWorkspaceIdFromRequestOrQuery(req, requestUrl);
	const scopeRaw = requestUrl.searchParams.get("scope")?.trim() ?? "";
	const entryId = requestUrl.searchParams.get("entryId")?.trim() ?? "";
	const relativePath = requestUrl.searchParams.get("file")?.trim() ?? "";
	const taskId = requestUrl.searchParams.get("taskId")?.trim() || null;

	if (
		!rawWorkspaceId ||
		(scopeRaw !== "task_inbox" &&
			scopeRaw !== "task_outbox" &&
			scopeRaw !== "task_outbox_archive" &&
			scopeRaw !== "workspace_inbox") ||
		!entryId ||
		(scopeRaw !== "task_outbox_archive" && !relativePath) ||
		(scopeRaw === "task_outbox_archive" && !taskId)
	) {
		writeJson(res, 400, { error: "缺少合法的 workspaceId、scope、entryId、taskId 或 file 参数。" });
		return;
	}
	if (scopeRaw !== "task_outbox_archive") {
		try {
			validateRelativePathsForFileExchangeInbound([relativePath.replace(/\\/gu, "/")]);
		} catch (error) {
			const mapped = mapErrorToHttpStatus(error);
			writeJson(res, mapped.status, { error: mapped.message });
			return;
		}
	}

	// 跨实例零落盘直通下载代理。
	if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(rawWorkspaceId)) {
		const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(rawWorkspaceId);
		if (!parsed) {
			writeJson(res, 400, { error: "跨实例项目标识格式不合法。" });
			return;
		}
		const abortController = new AbortController();
		const onClientClose = () => {
			if (!res.writableEnded) abortController.abort();
		};
		res.once("close", onClientClose);
		try {
			const { endpoint } = await resolvePeerFileExchangeEndpointByInstanceId(parsed.persistentKanbanInstanceId);
			const preflight = await preflightPeerFileExchangeCapability(endpoint, {
				requireInboundPush: false,
				signal: abortController.signal,
			});
			const upstream =
				scopeRaw === "task_outbox_archive" && taskId
					? await openPeerFileExchangeOutboxArchiveStream({
							endpoint: preflight.resolvedEndpoint,
							workspaceIdOnOwningInstance: parsed.workspaceId,
							taskId,
							packageId: entryId,
							method: req.method,
							rangeHeader: readSingleHeader(req, "range"),
							signal: abortController.signal,
						})
					: await openPeerFileExchangeEntryFileStream({
							endpoint: preflight.resolvedEndpoint,
							workspaceIdOnOwningInstance: parsed.workspaceId,
							scope: scopeRaw as "task_inbox" | "task_outbox" | "workspace_inbox",
							taskId,
							entryId,
							relativePath,
							method: req.method,
							rangeHeader: readSingleHeader(req, "range"),
							signal: abortController.signal,
						});
			if (upstream.status !== 200 && upstream.status !== 206) {
				upstream.abort();
				const contentRange = upstream.headers.get("content-range");
				if (upstream.status === 416 && contentRange && /^bytes \*\/\d+$/u.test(contentRange)) {
					res.setHeader("Content-Range", contentRange);
				}
				writeJson(res, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502, {
					error: `对端文件下载失败（HTTP ${upstream.status}）。`,
				});
				return;
			}
			// 本机生成附件头，对端返回的类型、内联展示指令和错误正文均不进入本机页面源。
			const fileName =
				scopeRaw === "task_outbox_archive" ? `${entryId}.kpa` : relativePath.split(/[\\/]/u).pop() || "download";
			const responseHeaders: Record<string, string> = {
				"Content-Type": "application/octet-stream",
				"Content-Disposition": attachmentDisposition(fileName),
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Content-Encoding": "identity",
			};
			for (const passthrough of ["content-length", "content-range", "accept-ranges"]) {
				const value = upstream.headers.get(passthrough);
				if (value !== null) responseHeaders[passthrough] = value;
			}
			res.writeHead(upstream.status, responseHeaders);
			if (req.method === "HEAD") {
				upstream.abort();
				res.end();
				return;
			}
			// 保护极早断流：若上游流在 pipe 前已销毁或已报错，立即结束响应避免挂起。
			if (upstream.bodyStream.destroyed || upstream.bodyStream.errored) {
				if (!res.destroyed) res.destroy();
				return;
			}
			await new Promise<void>((resolvePipe) => {
				const onResClose = () => {
					upstream.abort();
					resolvePipe();
				};
				res.once("close", onResClose);
				res.once("finish", () => {
					res.off("close", onResClose);
					resolvePipe();
				});
				upstream.bodyStream.once("error", () => {
					res.off("close", onResClose);
					if (!res.destroyed) res.destroy();
					resolvePipe();
				});
				upstream.bodyStream.pipe(res);
			});
			return;
		} catch (error) {
			const mapped = mapErrorToHttpStatus(error);
			writeJson(res, mapped.status, { error: mapped.message });
			return;
		} finally {
			res.off("close", onClientClose);
		}
	}

	// 本机受管文件下载。
	const abortController = new AbortController();
	const onClientClose = () => {
		if (!res.writableEnded) abortController.abort();
	};
	res.once("close", onClientClose);
	let cleanup: (() => Promise<void>) | null = null;
	try {
		const workspaceScope = await deps.resolveLocalWorkspaceScopeById(rawWorkspaceId);
		if (!workspaceScope) {
			writeJson(res, 404, { error: "指定项目不存在。" });
			return;
		}
		const resolved =
			scopeRaw === "task_outbox_archive" && taskId
				? await (async () => {
						const pkg = await deps.fileExchangeApi.resolveOutboxPackageForStream({
							workspaceId: workspaceScope.workspaceId,
							taskId,
							packageId: entryId,
						});
						return {
							filePath: pkg.payloadPath,
							byteLength: pkg.byteLength,
							fileName: `${entryId}.kpa`,
							sha256: pkg.payloadSha256,
							cleanup: async () => undefined,
						};
					})()
				: await deps.fileExchangeApi.resolveEntryFileForDownload({
						workspaceId: workspaceScope.workspaceId,
						scope: scopeRaw as "task_inbox" | "task_outbox" | "workspace_inbox",
						taskId,
						entryId,
						relativePath,
						metadataOnly: req.method === "HEAD",
						signal: abortController.signal,
					});
		cleanup = resolved.cleanup;
		if (res.destroyed) return;

		const range = parseSingleByteRangeHeader(req.headers.range, resolved.byteLength);
		if (range.status === 416) {
			res.writeHead(416, {
				"Content-Type": "application/json; charset=utf-8",
				"Content-Range": `bytes */${resolved.byteLength}`,
				"Cache-Control": "no-store",
			});
			res.end(JSON.stringify({ error: "请求的字节范围超出文件长度。" }));
			return;
		}
		const contentLength = resolved.byteLength === 0 ? 0 : range.end - range.start + 1;
		res.writeHead(resolved.byteLength === 0 ? 200 : range.status, {
			"Content-Type": "application/octet-stream",
			"Content-Length": String(contentLength),
			"Content-Disposition": attachmentDisposition(resolved.fileName),
			"X-Content-Type-Options": "nosniff",
			"Accept-Ranges": "bytes",
			"Cache-Control": "no-store",
			"Content-Encoding": "identity",
			...(resolved.byteLength > 0 && range.status === 206
				? { "Content-Range": `bytes ${range.start}-${range.end}/${resolved.byteLength}` }
				: {}),
		});
		if (req.method === "HEAD" || resolved.byteLength === 0) {
			res.end();
			return;
		}
		const stream = createReadStream(resolved.filePath, { start: range.start, end: range.end });
		await new Promise<void>((resolveStream, rejectStream) => {
			const onClose = () => {
				if (!stream.destroyed) stream.destroy();
				resolveStream();
			};
			res.once("close", onClose);
			res.once("finish", () => {
				res.off("close", onClose);
				resolveStream();
			});
			stream.once("error", (err) => {
				res.off("close", onClose);
				rejectStream(err);
			});
			stream.pipe(res);
		});
	} catch (error) {
		const mapped = mapErrorToHttpStatus(error);
		writeJson(res, mapped.status, { error: mapped.message });
	} finally {
		res.off("close", onClientClose);
		if (cleanup) {
			await cleanup().catch(() => undefined);
		}
	}
}
