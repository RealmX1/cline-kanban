import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

function resolveRuntimePath(path: string | undefined): string | null {
	if (!path) return null;
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

export const RUNTIME_LOADED_ENTRYPOINT_PATH = resolveRuntimePath(process.argv[1]);
export const RUNTIME_NODE_BINARY_PATH = resolveRuntimePath(process.execPath);
export const RUNTIME_RELEASE_LAUNCHER_PATH = resolveRuntimePath(process.env.KANBAN_RUNTIME_RELEASE_LAUNCHER_PATH);

// 只在模块载入时取证，发布后不能重新读取磁盘冒充正在运行的代码。
export const RUNTIME_LOADED_ENTRYPOINT_SHA256: string | null = (() => {
	const entrypoint = RUNTIME_LOADED_ENTRYPOINT_PATH;
	if (!entrypoint) return null;
	try {
		return createHash("sha256").update(readFileSync(entrypoint)).digest("hex");
	} catch {
		return null;
	}
})();

// 只有前端变化时 CLI 可以字节相同。保留启动时含资源指纹的网页入口，不能用后来覆盖的文件补证。
export const RUNTIME_LOADED_WEB_INDEX_SHA256 = (() => {
	if (!RUNTIME_LOADED_ENTRYPOINT_PATH) return null;
	try {
		return createHash("sha256")
			.update(readFileSync(join(dirname(RUNTIME_LOADED_ENTRYPOINT_PATH), "web-ui", "index.html")))
			.digest("hex");
	} catch {
		return null;
	}
})();
