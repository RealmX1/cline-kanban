import type { IncomingMessage, ServerResponse } from "node:http";
import { getKanbanAdditionalTrustedBrowserOrigins, isKanbanRuntimeHttps } from "../core/runtime-endpoint";
import { evaluateHost, getAllowedHostHeaders } from "../server/middleware";
import {
	type PeerVisualizationContent,
	VISUALIZATION_PROXY_PREFIX,
	VisualizationReadFailure,
} from "./peer-visualization-content";
import type { TaskVisualizationArtifactService } from "./task-visualization-artifact-service";

export const TASK_VISUALIZATION_CONTENT_SECURITY_POLICY =
	"sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' http: https: blob:; style-src 'unsafe-inline' http: https:; img-src http: https: data: blob:; font-src http: https: data:; connect-src http: https: blob:; media-src http: https: data: blob:; worker-src blob:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

function peerContentPolicy(host: string, id: string) {
	// 只使用通过 Host 门禁的入口，反向代理的外部协议取自受信配置。
	const trusted = getKanbanAdditionalTrustedBrowserOrigins().find((item) => item.hostHeaderValue === host);
	const origin = trusted?.browserOrigin ?? `${isKanbanRuntimeHttps() ? "https" : "http"}://${host}`;
	const origins = [origin];
	// dev:full 的 Vite 代理重写 Host，开发端口可能自动顺延。只给本次预览路径增加开发入口。
	const port = Number(process.env.KANBAN_WEB_UI_PORT ?? "4173");
	if (process.env.NODE_ENV === "development" && Number.isInteger(port) && port > 0 && port <= 65535) {
		origins.push(`http://127.0.0.1:${port}`, `http://localhost:${port}`);
	}
	const roots = origins.map((base) => `${base}${VISUALIZATION_PROXY_PREFIX}${id}/`).join(" ");
	return TASK_VISUALIZATION_CONTENT_SECURITY_POLICY.replaceAll("http: https:", roots);
}

export async function handleTaskVisualizationContentHttpRequest(
	request: IncomingMessage,
	response: ServerResponse,
	service: TaskVisualizationArtifactService,
	peerContent?: PeerVisualizationContent,
): Promise<boolean> {
	const url = new URL(request.url ?? "/", "http://localhost");
	if (!url.pathname.startsWith("/api/task-visualization-content/")) return false;
	response.setHeader("Cache-Control", "no-store");
	response.setHeader("Referrer-Policy", "no-referrer");
	response.setHeader("X-Content-Type-Options", "nosniff");
	let failureProof: ReturnType<PeerVisualizationContent["lookup"]> | undefined;
	let missingHandle: string | undefined;
	try {
		if (evaluateHost({ hostHeader: request.headers.host, allowedHosts: getAllowedHostHeaders() }).kind !== "allow")
			throw new Error("Host 不受信。");
		if (request.method !== "GET" && request.method !== "HEAD") {
			response.writeHead(405, { Allow: "GET, HEAD" });
			response.end();
			return true;
		}
		const match = /^\/api\/task-visualization-content\/(peer\/)?([A-Za-z0-9_.-]+)\/(.+)$/u.exec(url.pathname);
		if (!match) throw new Error("内容路径无效。");
		const [, remote, id, encodedPath] = match;
		const path = decodeURIComponent(encodedPath);
		let resource: Awaited<ReturnType<TaskVisualizationArtifactService["readContent"]>>;
		if (remote) {
			if (!peerContent) throw new VisualizationReadFailure(404);
			const item = peerContent.lookup(id);
			if (item?.entry === path) failureProof = item;
			if (!item && /^[0-9a-f-]{36}$/u.test(id)) missingHandle = id;
			const controller = new AbortController();
			response.once("close", () => controller.abort());
			resource = await peerContent.read(id, path, request.method === "HEAD", controller.signal);
		} else resource = await service.readContent(id, path);
		response.setHeader("Access-Control-Allow-Origin", "*");
		response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
		response.setHeader(
			"Content-Security-Policy",
			remote
				? peerContentPolicy(request.headers.host?.toLowerCase() ?? "", id)
				: TASK_VISUALIZATION_CONTENT_SECURITY_POLICY,
		);
		response.writeHead(200, { "Content-Type": resource.contentType });
		let content = resource.content;
		if (resource.contentLoadConfirmation && resource.contentType.startsWith("text/html")) {
			// 只有成功读取并校验当前修订的入口文档才含此证明，404 与旧 frame 的 load 均不能确认展示。
			const message = JSON.stringify(resource.contentLoadConfirmation).replace(/</gu, "\\u003c");
			const assetFailure = remote
				? `window.addEventListener("error",event=>{if(event.target instanceof HTMLScriptElement || event.target instanceof HTMLLinkElement || event.target instanceof HTMLImageElement)parent.postMessage({...${message},type:"kanban_visualization_content_failed",status:424},"*")},true);`
				: "";
			const confirmationScript = `<script>${assetFailure}window.addEventListener("load",()=>parent.postMessage(${message},"*"),{once:true});window.addEventListener("keydown",event=>{if(event.key==="Escape"&&!event.defaultPrevented){parent.postMessage({...${message},type:"kanban_visualization_request_collapse_foreground_view"},"*");}});</script>`;
			const html = content.toString("utf8");
			const doctype = /^(\s*<!doctype[^>]*>)/iu.exec(html)?.[0] ?? "";
			content = Buffer.from(`${doctype}${confirmationScript}${html.slice(doctype.length)}`);
		}
		response.end(request.method === "HEAD" ? undefined : content);
	} catch (error) {
		if (response.destroyed) return true;
		const status = error instanceof VisualizationReadFailure ? error.status : failureProof ? 503 : 404;
		if ((failureProof || missingHandle) && request.method === "GET") {
			const message = JSON.stringify({
				...(failureProof?.confirmation ?? { missingHandle }),
				type: "kanban_visualization_content_failed",
				status,
			}).replace(/</gu, "\\u003c");
			response.writeHead(status, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'self'",
			});
			response.end(
				"<!doctype html><p>远端可视化资源不可用，请重试。</p><script>parent.postMessage(" +
					message +
					',"*");</script>',
			);
			return true;
		}
		response.writeHead(status, {
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Security-Policy": "sandbox; default-src 'none'",
		});
		response.end("可视化资源不可用，请刷新查看器。");
	}
	return true;
}
