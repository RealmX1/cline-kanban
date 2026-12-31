import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	openPeerTaskFileStream,
	PeerFileExchangeTransportError,
	resolvePeerFileExchangeEndpointByInstanceId,
} from "../peer-kanban-instance-access/peer-file-exchange-transport";

export async function proxyTaskFileDownload(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
	res.setHeader("Cache-Control", "private, no-store, no-transform");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
	const fail = (status: number, message: string) => {
		if (res.headersSent) {
			res.destroy();
			return;
		}
		res.writeHead(status, { "X-Kanban-Download-Error": encodeURIComponent(message) });
		res.end();
	};
	const scope = parsePeerKanbanInstanceQualifiedWorkspaceId(id);
	const params = url.searchParams;
	if (!scope || params.get("source") !== "task_file" || params.has("candidateId"))
		return fail(400, "仅支持任务目录内的文件。");
	if (req.method !== "HEAD" && req.method !== "GET") return fail(405, "仅支持读取文件。");
	const query = new URLSearchParams();
	for (const key of ["taskId", "expectedTaskIncarnationCreatedAtEpochMs", "source", "path"]) {
		const value = params.get(key);
		if (!value) return fail(400, "文件请求不完整。");
		query.set(key, value);
	}
	const controller = new AbortController();
	res.once("close", () => {
		if (!res.writableFinished) controller.abort();
	});
	try {
		const { endpoint } = await resolvePeerFileExchangeEndpointByInstanceId(scope.persistentKanbanInstanceId);
		const headers: Record<string, string> = {};
		for (const name of ["range", "if-match"]) {
			const value = req.headers[name];
			if (typeof value === "string") headers[name] = value;
		}
		const stream = await openPeerTaskFileStream({
			endpoint,
			workspaceId: scope.workspaceId,
			method: req.method,
			query,
			headers,
			signal: controller.signal,
		});
		try {
			const range = stream.headers.get("content-range");
			if (range && /^bytes (?:\*|\d+-\d+)\/\d+$/u.test(range)) res.setHeader("Content-Range", range);
			const status = stream.status;
			const encoded = stream.headers.get("x-kanban-download-error");
			let detail: string | undefined;
			if (encoded) {
				try {
					detail = decodeURIComponent(encoded);
				} catch {
					/* 非法编码不应覆盖原始 HTTP 状态。 */
				}
			}
			if (status !== 200 && status !== 206)
				return fail(
					status >= 400 && status <= 599 ? status : 502,
					detail
						? detail
						: status === 403
							? "设备授权不足或文件不可读。"
							: status === 409
								? "文件或任务发生变化，请刷新。"
								: "所属设备上的文件暂不可读。",
				);
			const filename = encodeURIComponent(params.get("path")?.split("/").pop() || "download").replace(
				/['()*]/gu,
				(c) => `%${c.charCodeAt(0).toString(16)}`,
			);
			res.setHeader("Content-Disposition", `attachment; filename="task-file"; filename*=UTF-8''${filename}`);
			for (const key of ["content-length", "accept-ranges", "etag"]) {
				const value = stream.headers.get(key);
				if (value) res.setHeader(key, value);
			}
			res.writeHead(status, { "Content-Type": "application/octet-stream" });
			if (req.method === "HEAD") {
				stream.bodyStream.resume();
				res.end();
			} else await pipeline(stream.bodyStream, res);
		} finally {
			if (!res.writableEnded || (stream.status !== 200 && stream.status !== 206)) stream.abort();
		}
	} catch (error) {
		if (!res.destroyed)
			fail(
				error instanceof PeerFileExchangeTransportError ? (error.httpStatus ?? 502) : 502,
				error instanceof PeerFileExchangeTransportError && (error.httpStatus === 403 || error.httpStatus === 501)
					? error.message
					: "无法读取任务文件，请检查所属设备连接、版本和视同本人权限。",
			);
	}
}
