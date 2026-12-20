import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { parseErrorStacktrace } from "@vitest/utils/source-map";
import type { Reporter, TestModule } from "vitest/node";

function diskPath(path: string) {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

function hash(text: string | Buffer) {
	return createHash("sha256").update(text).digest("hex");
}

// 只在交回采证命令显式加载。普通 JSON reporter 没有未捕获错误、suite 清理错误和重试错误。
export default class HandbackEvidenceReporter implements Reporter {
	private readonly output = process.env.KANBAN_HANDBACK_REPORT;
	private readonly root = process.env.KANBAN_HANDBACK_ROOT;

	onTestRunEnd(modules: readonly TestModule[], unhandled: readonly unknown[], reason: string) {
		const root = this.root && diskPath(this.root);
		if (!root || !this.output) throw new Error("缺少交回采证目录");
		let complete = unhandled.length === 0 && (reason === "passed" || reason === "failed");
		const files = modules.map((mod) => {
			const path = diskPath(mod.moduleId);
			if (!path) complete = false;
			const file = relative(root, path ?? mod.moduleId).replaceAll("\\", "/");
			if (mod.errors().length || [...mod.children.allSuites()].some((s) => s.errors().length)) complete = false;
			const tests = [...mod.children.allTests()];
			const failures = [];
			let passed = 0;
			let skipped = 0;
			let declaredSkipped = 0;
			for (const test of tests) {
				const result = test.result();
				if (result.state === "passed") passed++;
				if (result.state === "skipped") {
					skipped++;
					if (test.options.mode === "skip" || test.options.mode === "todo") declaredSkipped++;
				}
				if (result.state !== "failed") {
					if (result.state === "pending" || result.errors?.length) complete = false;
					continue;
				}
				const [error] = result.errors;
				const frame = error && parseErrorStacktrace(error)[0];
				// 没有可验证的断言位置（含 before/afterEach、超时、清理失败）时绝不按用例名称推断。
				if (
					result.errors.length !== 1 ||
					error?.name !== "AssertionError" ||
					!frame?.file ||
					!path ||
					diskPath(frame.file) !== path ||
					tests.filter((t) => t.fullName === test.fullName).length !== 1
				) {
					complete = false;
					continue;
				}
				failures.push({
					test: hash(test.fullName),
					line: frame.line,
					column: frame.column,
					error: hash(String(error.message).replaceAll(root, "<worktree>")),
					source: hash(readFileSync(mod.moduleId)),
				});
			}
			if (
				mod.state() === "pending" ||
				mod.state() === "queued" ||
				(mod.state() === "failed") !== failures.length > 0
			)
				complete = false;
			return { file, passed, skipped, declaredSkipped, total: tests.length, failures };
		});
		writeFileSync(this.output, JSON.stringify({ complete, files }), { flag: "wx", mode: 0o600 });
	}
}
