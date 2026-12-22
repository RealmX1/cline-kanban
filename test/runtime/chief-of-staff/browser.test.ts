import { createServer, request } from "node:http";
import { expect, it, vi } from "vitest";
import type { BoardPort } from "../../../src/chief-of-staff/board-port";
import { createPreviewHandler } from "../../../src/chief-of-staff/browser";
import { ConversationService } from "../../../src/chief-of-staff/conversation";

it("同源、本人页面与当前会话缺一不可，不接受程序身份和过期凭据", async () => {
	const board: BoardPort = {
		opening: async () => ({ longTerm: "", shortTerm: "", asOf: "", decisions: [], gaps: [] }),
		record: vi.fn(),
		search: vi.fn(),
	};
	const service = new ConversationService(board, { run: vi.fn() }, { v: 1, cursor: 0, messages: [] }, vi.fn());
	const handler = createPreviewHandler(service, board, new Map([["/index.html", "__NONCE__"]]));
	const server = createServer((req, res) => void handler(req, res));
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("没有测试端口");
		const port = address.port;
		const send = (path: string, headers: Record<string, string | undefined>, body?: string) =>
			new Promise<{ status?: number; cookie?: string; text: string }>((ok, fail) => {
				const call = request({ host: "127.0.0.1", port, path, headers, method: body ? "POST" : "GET" }, (res) => {
					let text = "";
					res.setEncoding("utf8");
					res.on("data", (chunk) => {
						text += chunk;
					});
					res.once("end", () =>
						ok({ status: res.statusCode, text, cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] }),
					);
				});
				call.on("error", fail);
				call.end(body);
			});
		const navigation = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
		const page = await send("/?view=trial", navigation);
		expect(page.status).toBe(200);
		const good = {
			"sec-fetch-site": "same-origin",
			cookie: page.cookie ?? "",
			"x-page-nonce": page.text,
			origin: `http://127.0.0.1:${port}`,
		};
		const snapshot = JSON.stringify({ action: "snapshot" });
		expect((await send("/api", good, snapshot)).status).toBe(200);
		const tab = await send("/", { ...navigation, cookie: good.cookie });
		expect(tab.text).toEqual(page.text);
		for (const invalid of [
			{ cookie: "" },
			{ origin: "https://example.invalid" },
			{ "x-page-nonce": "bad" },
			{ "x-kanban-actor": "agent" },
			{ authorization: "synthetic" },
		]) {
			expect((await send("/api", { ...good, ...invalid }, snapshot)).status).toBe(403);
		}
		expect((await send("/api", good, "x".repeat(65537))).status).toBe(413);
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + 13 * 3600000);
		expect((await send("/api", good, snapshot)).status).toBe(403);
	} finally {
		vi.restoreAllMocks();
		server.closeAllConnections();
		await new Promise<void>((ok) => server.close(() => ok()));
	}
});
