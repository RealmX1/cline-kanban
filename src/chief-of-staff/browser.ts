import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
	type BoardPort,
	hasBrowserRequestOriginHeaders,
	isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound,
	issueKanbanWebUiPageLoadRequestOriginNonce,
	safeForPreview,
} from "./board-port";
import { ConversationError, type ConversationService, submission } from "./conversation";

import type { Hosting } from "./hosting";

import { requestCard } from "./topics";

const requestSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("transfer"), input: requestCard }).strict(),
	z.object({ action: z.literal("snapshot"), inputId: z.string().uuid().optional() }).strict(),
	z.object({ action: z.literal("switchHost"), change: z.string().uuid(), host: z.enum(["本机", "候补机"]) }).strict(),
	z
		.object({
			action: z.literal("reclaim"),
			change: z.string().uuid(),
			board: z.string(),
			recovery: z.string().length(64),
		})
		.strict(),
	z.object({ action: z.literal("retryHosting"), change: z.string().uuid() }).strict(),
	z.object({ action: z.literal("search"), text: z.string().max(256) }).strict(),
	z.object({ action: z.literal("send"), input: submission }).strict(),
	z.object({ action: z.literal("stop"), inputId: z.string().uuid(), turnId: z.string().min(1).optional() }).strict(),
]);

/** 体验入口只服务同一台机器上的本人浏览器。与正式看板一样，不防同账号进程。 */
export function createPreviewHandler(
	service: ConversationService,
	board: BoardPort,
	assets: Map<string, string | Uint8Array>,
	hosting?: Hosting,
) {
	const changes = new Set<() => void>();
	const sessions = new Map<string, { nonce: string; id: string; expires: number }>();
	const cookieName = `chief_${randomUUID()}`;
	return async (req: IncomingMessage, res: ServerResponse) => {
		const h = req.headers;
		const host = `127.0.0.1:${req.socket.localPort}`;
		const origin = `http://${host}`;
		const reply = (status: number, content: unknown) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(content));
		};
		res.setHeader("Cache-Control", "no-store");
		res.setHeader(
			"Content-Security-Policy",
			"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
		);
		res.setHeader("X-Content-Type-Options", "nosniff");
		if (
			h.host !== host ||
			(h.origin !== undefined && h.origin !== origin) ||
			h.authorization !== undefined ||
			Object.keys(h).some((k) => k.startsWith("x-kanban") || k.startsWith("x-cline"))
		)
			return reply(403, "请使用本机浏览器打开体验页");
		const previous = h.cookie
			?.split(/;\s*/u)
			.find((c) => c.startsWith(`${cookieName}=`))
			?.slice(cookieName.length + 1);
		const path = req.url?.split("?")[0] ?? "";
		if (req.method === "GET" && path === "/") {
			if (
				!hasBrowserRequestOriginHeaders(h) ||
				h["sec-fetch-mode"] !== "navigate" ||
				h["sec-fetch-dest"] !== "document"
			)
				return reply(403, "请在浏览器中打开");
			for (const [token, prior] of sessions) if (prior.expires <= Date.now()) sessions.delete(token);
			const key = previous && sessions.has(previous) ? previous : randomUUID();
			const current = sessions.get(key);
			const existing =
				current && isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound(current.nonce) ? current : undefined;
			const nonce =
				existing?.nonce ?? issueKanbanWebUiPageLoadRequestOriginNonce({ browserOriginSessionBound: true });
			if (!existing) sessions.set(key, { nonce, id: randomUUID(), expires: Date.now() + 12 * 3600000 });
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Set-Cookie": `${cookieName}=${key}; HttpOnly; Path=/; SameSite=Strict`,
			});
			res.end(String(assets.get("/index.html")).replace("__NONCE__", nonce));
			return;
		}
		if (req.method === "GET" && path.startsWith("/assets/") && assets.has(path)) {
			res.writeHead(200, { "Content-Type": path.endsWith(".js") ? "text/javascript" : "text/css" });
			res.end(assets.get(path));
			return;
		}
		const key = previous;
		const session = key ? sessions.get(key) : undefined;
		if (
			!session ||
			session.expires <= Date.now() ||
			h["sec-fetch-site"] !== "same-origin" ||
			!isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound(session.nonce)
		)
			return reply(403, "会话过期，请刷新");
		if (req.method === "GET" && path === "/events") {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const notify = () => res.write(`data: ${service.cursor}\n\n`);
			changes.add(notify);
			const unsubscribe = service.subscribe(notify);
			const timer = setTimeout(() => res.end(), session.expires - Date.now());
			res.once("close", () => {
				clearTimeout(timer);
				changes.delete(notify);
				unsubscribe();
			});
			notify();
			return;
		}
		if (req.method !== "POST" || path !== "/api" || h.origin !== origin || h["x-page-nonce"] !== session.nonce)
			return reply(403, "需要当前页面");
		try {
			let size = 0;
			const chunks: Buffer[] = [];
			for await (const data of req) {
				size += data.length;
				if (size > 65536) return reply(413, "输入太长");
				chunks.push(data);
			}
			const action = requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			switch (action.action) {
				case "transfer": {
					let status: ReturnType<Hosting["status"]> | undefined;
					try {
						status = hosting?.status();
					} catch {
						return reply(409, "主持权暂时无法核对");
					}
					if (
						!status ||
						status.host !== "本机" ||
						status.change !== action.input.change ||
						!status.targets.find((t) => t.board === "本地看板")?.ready
					)
						return reply(409, "本机未取得该看板主持权");
					if (
						!safeForPreview(JSON.stringify(action.input.brief ?? {})) ||
						!safeForPreview(action.input.draft ?? "")
					)
						return reply(422, "交接内容不可转交");
					await service.transfer(action.input);
					return reply(200, await service.snapshot());
				}
				case "snapshot": {
					const snapshot = await service.snapshot(action.inputId);
					let info: ReturnType<Hosting["status"]> | null | undefined;
					try {
						info = hosting?.status();
					} catch {
						snapshot.gaps.push("主持权无法核对，暂停写入");
						info = null;
					}
					return reply(200, { ...snapshot, hosting: info });
				}
				case "reclaim":
				case "switchHost":
				case "retryHosting": {
					if (service.transferring) return reply(409, "有交接正在登记");
					if (!hosting) return reply(409, "未接入隔离看板");
					let result: ReturnType<Hosting["status"]>;
					try {
						result =
							action.action === "switchHost"
								? hosting.switchHost(action.change, action.host)
								: action.action === "reclaim"
									? hosting.reclaim(action.change, action.board, action.recovery)
									: hosting.retry(action.change);
					} catch {
						return reply(409, "请先刷新核对各台看板的主持权");
					}
					for (const notify of changes) {
						try {
							notify();
						} catch {
							changes.delete(notify);
						}
					}
					return reply(200, result);
				}
				case "search":
					return reply(200, await board.search(action.text));
				case "send":
					if (action.input.itemRef || action.input.conflictRef) return reply(400, "请在驾驶舱中引用");
					if (action.input.voiceInput || !safeForPreview(action.input.text))
						return reply(422, "这条消息含不适合体验环境的内容，未发送");
					await service.submit(action.input, session.id);
					return reply(200, await service.snapshot(action.input.inputId));
				case "stop":
					return reply(200, await service.stop(action.inputId, action.turnId));
			}
		} catch (error) {
			if (error instanceof ConversationError) return reply(409, error.message);
			if (error instanceof SyntaxError || error instanceof z.ZodError) return reply(400, "请求内容无效");
			return reply(500, "服务暂不可用，请保留输入并核对记录");
		}
	};
}
