// 复用当前 Web 项目的 Vite 转换图和 Vitest related 筛选规则，不启动任何用例。
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { createVitest } from "vitest/node";

const root = process.cwd();
const related = process.argv.slice(2).map((file) => resolve(root, file));
if (related.some((file) => !existsSync(file) || relative(resolve(root, ".."), file).startsWith(".."))) {
	throw new Error("Web 依赖输入缺失或越界");
}
const ctx = await createVitest("test", { root, watch: false, related });
try {
	const paths = (specs) => specs.map((s) => relative(resolve(root, ".."), s.moduleId).replaceAll("\\","/")).sort();
	const all = paths(await ctx.globTestSpecifications());
	const affected = paths(await ctx.getRelevantTestSpecifications());
	process.stdout.write(JSON.stringify({ all, affected }));
} finally {
	await ctx.close();
}
