import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";

// 保留两个 npm 项目各自的默认 reporter。命令行 --reporter 会覆盖紧凑输出、软档告警和 CI reporter。
export const DEVELOPMENT_REPORT_ENV = "CLINE_CHECK_TASK_REPORT";
export const FAILURE_OBSERVATION_ENV = "CLINE_CHECK_FAILURE_OBSERVATION";

export function unavailableValidationTool(error: unknown) {
	return (
		error instanceof Error &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "EACCES" || error.code === "ENOEXEC")
	);
}

export function observationDirectory(directory: string | undefined) {
	if (!directory || !isAbsolute(directory) || !/^kanban-check-task-[a-zA-Z0-9]{6}$/u.test(basename(directory))) return;
	try {
		return realpathSync(directory) === directory ? directory : undefined;
	} catch {
		return;
	}
}

// 各个命令使用父进程预先创建的独占目录，缺少输出只表示不能证明该项。
export function writeValidationObservation(
	directory: string | undefined,
	file:
		| "result.json"
		| "affected.json"
		| "web-receipt.json"
		| "interrupted.json"
		| "not-started.json"
		| "assertion-failed.json",
	result: object,
) {
	if (!directory || !observationDirectory(directory)) return;
	try {
		writeFileSync(join(directory, file), JSON.stringify(result), { flag: "wx", mode: 0o600 });
	} catch {
		// 旁路采证不得替换进程的真实退出码。
	}
}

// 退出码不足以证明收到信号。调用者须提供原始子进程或候位中断证据，且先排除此前的确定失败。
export function recordValidationInterruption(
	directory: string | undefined,
	facts: {
		exitCode: number | null;
		signal?: NodeJS.Signals | null;
		toolUnavailable?: boolean;
		failed?: boolean;
	},
) {
	const dir = observationDirectory(directory);
	if (!dir || facts.failed || existsSync(join(dir, "assertion-failed.json"))) return;
	if (facts.toolUnavailable && !facts.signal && facts.exitCode !== null && [1, 2, 126, 127].includes(facts.exitCode)) {
		writeValidationObservation(dir, "not-started.json", { reason: "tool_unavailable" });
		return;
	}
	const signal = facts.signal;
	if (signal !== "SIGINT" && signal !== "SIGTERM") return;
	const exitCode = signal === "SIGINT" ? 130 : 143;
	if (facts.exitCode === null || facts.exitCode === exitCode)
		writeValidationObservation(dir, "interrupted.json", { signal, exitCode });
}

interface ObservedModule {
	moduleId: string;
	state(): string;
	errors(): readonly unknown[];
	children: {
		allSuites(): Iterable<{ errors(): readonly unknown[] }>;
		allTests(): Iterable<{ result(): { state: string; errors?: readonly unknown[] } }>;
	};
}

type ObservedTest = { result(): { state: string } };

function observeFailure(directory: string | undefined, test: ObservedTest) {
	// 进程随后可能因信号终止，不能等整轮报告才保存已知失败。
	if (test.result().state === "failed")
		writeValidationObservation(directory, "assertion-failed.json", { failed: true });
}

// 显式 --reporter 会覆盖配置中的 reporter。增量入口仅附加失败观察，不重复收集文件清单。
export default class ValidationFailureReporter {
	private readonly directory = observationDirectory(process.env[FAILURE_OBSERVATION_ENV]);
	constructor() {
		delete process.env[FAILURE_OBSERVATION_ENV];
	}
	onTestCaseResult(test: ObservedTest) {
		observeFailure(this.directory, test);
	}
}

export function developmentValidationReporters(root: string, env: NodeJS.ProcessEnv = process.env) {
	if (process.argv.some((arg) => arg.startsWith("--reporter=") && arg.endsWith("development-validation-reporter.ts")))
		return [];
	const marker = observationDirectory(env[DEVELOPMENT_REPORT_ENV]);
	const failure = observationDirectory(env[FAILURE_OBSERVATION_ENV]) ?? marker;
	// 根项目的 canary 会替换 TMPDIR，须使用父进程分配的独占目录。
	if (!failure) return [];
	// 不把采集地址传入 worker 及其嵌套测试。
	delete env[DEVELOPMENT_REPORT_ENV];
	delete env[FAILURE_OBSERVATION_ENV];
	return [
		{
			onTestCaseResult(test: ObservedTest) {
				observeFailure(failure, test);
			},
			onTestRunEnd(modules: readonly ObservedModule[], errors: readonly unknown[], reason: string) {
				if (!marker) return;
				try {
					let complete = !errors.length && (reason === "passed" || reason === "failed");
					const files = modules.map((mod) => {
						if (mod.errors().length || [...mod.children.allSuites()].some((s) => s.errors().length))
							complete = false;
						const file = relative(realpathSync(root), realpathSync(mod.moduleId)).replaceAll("\\", "/");
						const counts = { file, passed: 0, skipped: 0, failed: 0 };
						for (const test of mod.children.allTests()) {
							const { state, errors } = test.result();
							if (state === "failed") counts.failed++;
							else if (state === "skipped") counts.skipped++;
							else if (state === "passed" && !errors?.length) counts.passed++;
							else complete = false;
						}
						if (
							mod.state() === "pending" ||
							mod.state() === "queued" ||
							(mod.state() === "failed") !== counts.failed > 0
						)
							complete = false;
						return counts;
					});
					writeValidationObservation(marker, "result.json", { complete, files });
				} catch {
					// 采集失败只取消这次复用资格，保留 Vitest 的真实退出码。
				}
			},
		},
	];
}
