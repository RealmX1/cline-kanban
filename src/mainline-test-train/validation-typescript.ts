import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type ts from "typescript";

const requireFromTool = createRequire(import.meta.url);
const toolDirectory = dirname(fileURLToPath(import.meta.url));

// 编译器只用于验证时的 AST 分析。直接打进 ESM CLI 会在启动时执行依赖 __filename 的 CommonJS 初始化。
// 源码工具优先用自身依赖。发布包可以没有开发依赖，此时只从待验仓库解析，不随调用者 cwd 变化。
export function loadValidationTypeScript(repositoryRoot?: string): typeof ts {
	const path = requireFromTool.resolve("typescript", {
		paths: repositoryRoot ? [toolDirectory, repositoryRoot] : [toolDirectory],
	});
	return requireFromTool(path);
}
