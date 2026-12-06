import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";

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
