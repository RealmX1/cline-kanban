import { expect, it } from "vitest";

import { createCompactVitestReporter } from "./vitest-compact-reporter.js";

const passed = { moduleId: "/passed.test.ts", state: () => "passed" };
const affected = { moduleId: "/affected.test.ts", state: () => "passed" };
const unfinished = { moduleId: affected.moduleId, state: () => "pending" };
const passedLog = { content: "unrelated output", taskId: "passed" };
const affectedLog = { content: "context before exception", taskId: "affected" };
const failedLog = { content: "failed assertion", taskId: "affected" };
const unattachedLog = { content: "unattributed output" };

function createRecordingReporter(silent = false) {
	const output: string[] = [];
	const reporter = createCompactVitestReporter(
		class {
			readonly ctx = {
				config: { silent },
				state: {
					idMap: new Map([
						["passed", { file: { filepath: passed.moduleId } }],
						["affected", { file: { filepath: affected.moduleId } }],
					]),
				},
			};

			onUserConsoleLog(log: { content: string; taskId?: string }): void {
				output.push(log.content);
			}

			onTestRunEnd(
				_modules: readonly { moduleId: string; state(): string }[],
				_errors: readonly Record<string, unknown>[],
				_reason: string,
			): void {
				output.push("summary");
			}
		},
	);
	return { reporter, output };
}

it("replays only the affected file's logs for an attributed error, without duplicating failed test logs", () => {
	const { reporter, output } = createRecordingReporter();
	reporter.onUserConsoleLog(passedLog);
	reporter.onUserConsoleLog(affectedLog);
	reporter.onUserConsoleLog(failedLog);
	reporter.onUserConsoleLog(failedLog, "failed");
	reporter.onTestRunEnd([passed, affected], [{ VITEST_TEST_PATH: affected.moduleId }], "failed");
	expect(output).toEqual([failedLog.content, affectedLog.content, "summary"]);
});

it("keeps diagnostic context from unfinished files when the worker exit has no file attribution", () => {
	const { reporter, output } = createRecordingReporter();
	reporter.onUserConsoleLog(passedLog);
	reporter.onUserConsoleLog(affectedLog);
	reporter.onUserConsoleLog(unattachedLog);
	reporter.onTestRunEnd([passed, unfinished], [{ message: "Worker exited unexpectedly" }], "failed");
	expect(output).toEqual([affectedLog.content, unattachedLog.content, "summary"]);
});

it("clears passed logs and respects explicit silence", () => {
	const { reporter, output } = createRecordingReporter();
	reporter.onUserConsoleLog(affectedLog);
	reporter.onTestRunEnd([affected], [], "passed");
	reporter.onTestRunEnd([unfinished], [{}], "failed");
	expect(output).toEqual(["summary", "summary"]);

	const silent = createRecordingReporter(true);
	silent.reporter.onUserConsoleLog(failedLog, "failed");
	silent.reporter.onUserConsoleLog(affectedLog);
	silent.reporter.onTestRunEnd([unfinished], [{}], "failed");
	expect(silent.output).toEqual(["summary"]);
});
