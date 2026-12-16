#!/usr/bin/env node
// 轻量静态 SPA 服务器：直接托管已构建的 `dist/web-ui`，彻底脱离 Vite dev server。
// 遵循 src/server/assets.ts 的 MIME 映射、路径安全与无扩展名 SPA 回退 index.html 语义。

import { createServer } from "node:http";
import { existsSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, join, normalize, relative, resolve } from "node:path";

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".map": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
};

function parseArgs(argv) {
	let webUiDir = process.env.KANBAN_PACKAGED_WEB_UI_DIR?.trim() || "";
	let port = Number(process.env.KANBAN_PACKAGED_WEB_UI_PORT || "0");
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--web-ui-dir" && argv[i + 1]) {
			webUiDir = argv[++i];
		} else if (argv[i] === "--port" && argv[i + 1]) {
			port = Number(argv[++i]);
		}
	}
	if (!webUiDir) {
		throw new Error("缺少 --web-ui-dir 或 KANBAN_PACKAGED_WEB_UI_DIR");
	}
	const resolvedDir = realpathSync(resolve(webUiDir));
	if (!existsSync(join(resolvedDir, "index.html"))) {
		throw new Error(`静态目录缺少 index.html：${resolvedDir}`);
	}
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`无效端口：${String(port)}`);
	}
	return { webUiDir: resolvedDir, port };
}

async function main() {
	const { webUiDir, port } = parseArgs(process.argv.slice(2));
	const indexHtmlPath = join(webUiDir, "index.html");

	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url || "/", "http://127.0.0.1");
			let pathname = decodeURIComponent(url.pathname);
			if (pathname === "/") pathname = "/index.html";
			const safeRelative = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, "").replace(/^\/+/, "");
			const candidatePath = resolve(webUiDir, safeRelative);
			const relToRoot = relative(webUiDir, candidatePath);
			const insideRoot = relToRoot === "" || (!relToRoot.startsWith("..") && !isAbsolute(relToRoot));
			if (!insideRoot) {
				res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Forbidden");
				return;
			}

			let filePath = null;
			try {
				const st = await stat(candidatePath);
				if (st.isFile()) {
					filePath = candidatePath;
				}
			} catch {
				filePath = null;
			}

			if (!filePath) {
				// 与生产 src/server/assets.ts 一致：带文件扩展名的缺失资产严格返回 404，无扩展名路径 SPA 回退 index.html。
				if (extname(pathname) !== "" || pathname.startsWith("/api/")) {
					res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
					res.end("Not Found");
					return;
				}
				filePath = indexHtmlPath;
			}

			const ext = extname(filePath).toLowerCase();
			const body = await readFile(filePath);
			res.writeHead(200, {
				"Content-Type": MIME_TYPES[ext] || "application/octet-stream",
				"Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
			});
			res.end(body);
		} catch (error) {
			res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
			res.end(error instanceof Error ? error.message : String(error));
		}
	});

	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(port, "127.0.0.1", () => resolveListen());
	});

	const address = server.address();
	const actualPort = typeof address === "object" && address ? address.port : port;
	process.stdout.write(`${JSON.stringify({ origin: `http://127.0.0.1:${actualPort}`, webUiDir })}\n`);

	const shutdown = () => {
		server.close(() => {
			process.exit(0);
		});
		setTimeout(() => process.exit(0), 1000).unref();
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}

void main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exit(1);
});
