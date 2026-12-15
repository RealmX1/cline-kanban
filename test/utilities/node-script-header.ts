import { quoteShellArg } from "../../src/core/shell";

/** 内核以空白切分 shebang，无法直接引用带空格的 Node，也不能假设隔离测试的 PATH 有 node。 */
export function nodeScriptHeader(nodePath = process.execPath): string {
	if (/[\r\n\u2028\u2029]/u.test(nodePath)) throw new Error("Node 解释器路径不能包含换行符");
	// 短路径沿用原始入口，较长的路径避免受内核对首行长度的限制。
	if (process.platform === "win32" || (!/\s/.test(nodePath) && Buffer.byteLength(nodePath) <= 120)) {
		return `#!${nodePath}`;
	}
	// sh 执行 : 和 exec。Node 将第二行视为字符串和行注释，仍以原脚本作为 argv[1]。
	return `#!/bin/sh\n':' //; exec ${quoteShellArg(nodePath)} -- "$0" "$@"\n;`;
}
