import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".wasm": "application/wasm",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
};

export interface RuntimeAsset {
	content: Buffer;
	contentType: string;
}

export function getRuntimeAssetCacheControl(pathname: string, contentType: string): string {
	const requiresUpdateRevalidation =
		contentType.startsWith("text/html") ||
		contentType.startsWith("application/manifest+json") ||
		/(?:^|\/)(?:sw|service[-.]?worker|manifest)(?:[.-][^/]*)?$/i.test(pathname);
	return !requiresUpdateRevalidation && /^\/assets\/[^/]+-[\w-]{8,}\.[\w.]+$/.test(pathname)
		? "public, max-age=31536000, immutable"
		: "no-cache";
}

export function getWebUiDir(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	// Bundled output (dist/cli.js): web-ui is at dist/web-ui
	const bundledPath = resolve(here, "web-ui");
	// tsc output (dist/server/assets.js): web-ui is at dist/../web-ui → dist/web-ui
	const packagedBuildPath = resolve(here, "../web-ui");
	const repoBuildPath = resolve(here, "../../web-ui/dist");
	const repoSourcePath = resolve(here, "../../web-ui");
	const hasAssets = (dir: string) => existsSync(join(dir, "index.html")) && existsSync(join(dir, "assets"));
	if (hasAssets(bundledPath)) {
		return bundledPath;
	}
	if (hasAssets(packagedBuildPath)) {
		return packagedBuildPath;
	}
	if (hasAssets(repoBuildPath)) {
		return repoBuildPath;
	}
	return repoSourcePath;
}

function shouldFallbackToIndexHtml(pathname: string): boolean {
	return !extname(pathname);
}

export function normalizeRequestPath(urlPathname: string): string {
	const trimmed = urlPathname === "/" ? "/index.html" : urlPathname;
	return decodeURIComponent(trimmed.split("?")[0] ?? trimmed);
}

function resolveAssetPath(rootDir: string, urlPathname: string): string {
	const normalizedRequest = normalize(urlPathname).replace(/^(\.\.(\/|\\|$))+/, "");
	const absolutePath = resolve(rootDir, `.${normalizedRequest}`);
	const normalizedRoot = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
	if (!absolutePath.startsWith(normalizedRoot)) {
		return resolve(rootDir, "index.html");
	}
	return absolutePath;
}

export async function readAsset(rootDir: string, requestPathname: string): Promise<RuntimeAsset> {
	let resolvedPath = resolveAssetPath(rootDir, requestPathname);

	try {
		const content = await readFile(resolvedPath);
		const extension = extname(resolvedPath).toLowerCase();
		return {
			content,
			contentType: MIME_TYPES[extension] ?? "application/octet-stream",
		};
	} catch (error) {
		const previousWebRoot = process.env.KANBAN_PREVIOUS_RELEASE_WEB_ROOT;
		// 仅允许旧 HTML 已引用的散列资源跨切换读取，不从旧版回退 HTML、SW 或非版本化资源。
		if (
			previousWebRoot &&
			(error as NodeJS.ErrnoException).code === "ENOENT" &&
			/^\/assets\/[^/\\]+-[\w-]{8,}\.[\w.]+$/u.test(requestPathname)
		) {
			const previousAsset = resolveAssetPath(previousWebRoot, requestPathname);
			const content = await readFile(previousAsset);
			return {
				content,
				contentType: MIME_TYPES[extname(previousAsset).toLowerCase()] ?? "application/octet-stream",
			};
		}
		if (!shouldFallbackToIndexHtml(requestPathname)) {
			throw error;
		}
		resolvedPath = resolve(rootDir, "index.html");
		const content = await readFile(resolvedPath);
		return {
			content,
			contentType: MIME_TYPES[".html"],
		};
	}
}
