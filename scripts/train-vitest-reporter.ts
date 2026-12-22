import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { Reporter, TestModule, Vitest } from "vitest/node";

export function duration(value: number | undefined) {
	return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

// 只保留错误类别。不把异常文本、断言值或堆栈带入性能记录。
export function failureKind(errors: readonly { name?: string; message?: string }[]) {
	if (errors.some((e) => /^Test timed out in \d+ms\./u.test(e.message ?? ""))) return "test_timeout";
	if (errors.some((e) => /^(?:Hook timed out in |The .* hook timed out after )\d+ms\./u.test(e.message ?? "")))
		return "hook_timeout";
	if (errors.some((e) => e.name === "AssertionError")) return "assertion";
	return "other";
}

// 和 JSON 收据分开，性能数据缺失绝不改变 Vitest 结论。
export default class TrainVitestReporter implements Reporter {
	private path?: string;
	onInit(ctx: Vitest) {
		const output = ctx.config.outputFile;
		if (typeof output === "string" && isAbsolute(output)) this.path = `${output}.metrics`;
	}
	onTestRunEnd(modules: readonly TestModule[]) {
		if (!this.path) return;
		try {
			const files = modules.map((module) => {
				const d = module.diagnostic();
				const tests = [...module.children.allTests()];
				const suiteErrors = [
					...module.errors(),
					...[...module.children.allSuites()].flatMap((suite) => suite.errors()),
				];
				// Vitest 的位置 ID 会随用例增删重排。文件内以完整名称和同名出现次数区分。
				const occurrences = new Map<string, number>();
				const ids = tests.map((t) => {
					const sequence = occurrences.get(t.fullName) ?? 0;
					occurrences.set(t.fullName, sequence + 1);
					return createHash("sha256")
						.update(JSON.stringify([t.fullName, sequence]))
						.digest("hex")
						.slice(0, 24);
				});
				const results = tests.map((t) => t.result());
				const states = results.map((r) => r.state);
				return {
					file: relative(process.cwd(), module.moduleId),
					setupMs: duration(d.setupDuration),
					environmentMs: duration(d.environmentSetupDuration),
					prepareMs: duration(d.prepareDuration),
					collectMs: duration(d.collectDuration),
					durationMs: duration(d.duration),
					suiteFailure: suiteErrors.length ? failureKind(suiteErrors) : undefined,
					executedIds: ids.filter((_, i) => states[i] === "passed" || states[i] === "failed"),
					failedCases: tests.flatMap((t, i) => {
						const result = results[i];
						return result.state === "failed"
							? [
									{
										id: ids[i],
										name: t.fullName.slice(0, 200),
										durationMs: duration(t.diagnostic()?.duration),
										timeoutMs: duration(t.options.timeout),
										kind: failureKind(result.errors),
									},
								]
							: [];
					}),
					passed: states.filter((s) => s === "passed").length,
					failed: states.filter((s) => s === "failed").length,
					skipped: states.filter((s) => s === "skipped").length,
					slowest: tests
						.map((t) => ({ name: t.fullName.slice(0, 200), durationMs: duration(t.diagnostic()?.duration) ?? 0 }))
						.filter((t) => t.durationMs >= 250)
						.sort((a, b) => b.durationMs - a.durationMs)
						.slice(0, 5),
				};
			});
			writeFileSync(this.path, JSON.stringify(files), { mode: 0o600, flag: "wx" });
		} catch {
			/* 诊断不可用时仍保留原始 JSON 报告。 */
		}
	}
}
