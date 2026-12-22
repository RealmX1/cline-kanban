import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	createMainlineTrainEnvironment,
	describeMainlineTrainFailureForNotice,
	MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME,
	resolveRecordedMainlineTrainFailure,
	runMainlineTrainForDeploymentCandidate,
} from "../../../src/deployment/local-redeployment-mainline-train-validation";
import type { FrozenLocalRedeploymentRequest } from "../../../src/deployment/local-redeployment-preparation";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须经守卫测试提供临时目录");
	return { ...actual, lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(guardedTestDirectory) };
});

const CANDIDATE_COMMIT = "a".repeat(40);

// 假脚本按 responses 逐次应答并记录收到的参数与环境；`hang` 用于验证停止时会终止子进程。
const FAKE_SCRIPT = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
// 支持 --deployment-candidate-checkout 与 --expected-base-commit
const name = process.argv[1].includes("trigger") ? "trigger" : "train";
const root = process.env.HOME + "/";
appendFileSync(root + name + "-calls.jsonl", JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env) }) + "\\n");
const count = readFileSync(root + name + "-calls.jsonl", "utf8").trim().split("\\n").length;
const responses = JSON.parse(readFileSync(root + name + "-responses.json", "utf8"));
const response = responses[Math.min(count, responses.length) - 1];
if (response === "hang") {
	process.on("SIGTERM", () => { writeFileSync(root + "terminated", "1"); process.exit(143); });
	writeFileSync(root + "hanging", "1");
	setInterval(() => {}, 1000);
} else {
	process.stdout.write(typeof response === "string" ? response : JSON.stringify(response));
	if (response.outcome === "failed") process.exitCode = 1;
}
`;

function createCandidate(
	options: { policyEnabled?: boolean; trainScript?: string | null; triggerScript?: string } = {},
) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(fixture.cleanup);
	const directory = fixture.fixtureRootDirectoryPath;
	const home = join(directory, "fake-home");
	const candidate = join(directory, "candidate-source-checkout");
	for (const path of [home, join(candidate, "scripts"), join(candidate, "test"), join(candidate, "node_modules")])
		mkdirSync(path, { recursive: true });
	symlinkSync(resolve(process.cwd(), "node_modules", "tsx"), join(candidate, "node_modules", "tsx"), "dir");
	if (options.trainScript !== null)
		writeFileSync(join(candidate, "scripts", "run-mainline-test-train.ts"), options.trainScript ?? FAKE_SCRIPT);
	writeFileSync(
		join(candidate, "scripts", "trigger-mainline-test-train-debounced.ts"),
		options.triggerScript ?? FAKE_SCRIPT,
	);
	writeFileSync(join(candidate, "package.json"), JSON.stringify({ type: "module" }));
	writeFileSync(
		join(candidate, "test", "mainline-test-train-policy.json"),
		JSON.stringify({ schemaVersion: 1, enabled: options.policyEnabled ?? true }),
	);
	vi.stubEnv("HOME", home);
	const frozen = {
		request: {
			executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
			candidateSourceCommit: CANDIDATE_COMMIT,
			deploymentNodeBinaryPath: process.execPath,
		},
		requestSha256: "b".repeat(64),
	} as FrozenLocalRedeploymentRequest;
	const respond = (name: "train" | "trigger", responses: unknown[]) =>
		writeFileSync(join(home, `${name}-responses.json`), JSON.stringify(responses));
	const calls = (name: "train" | "trigger"): Array<{ argv: string[]; env: string[] }> =>
		existsSync(join(home, `${name}-calls.jsonl`))
			? readFileSync(join(home, `${name}-calls.jsonl`), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
			: [];
	const readRecord = () =>
		JSON.parse(readFileSync(join(directory, MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME), "utf8"));
	const run = (
		phase: "after_publication" | "before_publication",
		overrides: Partial<Parameters<typeof runMainlineTrainForDeploymentCandidate>[0]> = {},
	) =>
		runMainlineTrainForDeploymentCandidate({
			directory,
			frozen,
			phase,
			shouldStop: async () => false,
			busyRetryIntervalMs: 10,
			...overrides,
		});
	const failedReceiptPath = join(directory, "failed-receipt.json");
	const writeFailedReceipt = (producerKind: string) =>
		writeFileSync(failedReceiptPath, JSON.stringify({ producerKind, producerRunId: "train-other" }));
	const resolveRecorded = (
		status: "verified" | "quality_validation_failed",
		overrides: Partial<Parameters<typeof resolveRecordedMainlineTrainFailure>[0]> = {},
	) =>
		resolveRecordedMainlineTrainFailure({
			directory,
			frozen,
			shouldStop: async () => false,
			conclusion: status === "verified" ? { status } : { status, evidencePath: failedReceiptPath },
			retryIntervalMs: 10,
			...overrides,
		});
	return { candidate, home, respond, calls, readRecord, run, resolveRecorded, writeFailedReceipt };
}

const concluded = (outcome: "passed" | "already_green" | "failed") => ({
	outcome,
	runId: "train-1",
	targetCommitSha: CANDIDATE_COMMIT,
});

describe("部署候选交由主线列车验证", { timeout: 30_000 }, () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("精确指定候选提交并清洗环境，结论落盘后恢复不重跑", async () => {
		const context = createCandidate();
		context.respond("train", [concluded("already_green")]);
		vi.stubEnv("KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY", "/tmp/dist");
		vi.stubEnv("KANBAN_3484_SERVICE_RUNTIME_PORT", "3484");
		vi.stubEnv("KANBAN_OWNED_COMMAND_EXECUTION_NONCE", "owner");
		const expected = { status: "concluded", trainRunId: "train-1", trainOutcome: "passed", remediation: null };
		expect(await context.run("after_publication")).toEqual(expected);
		const [call] = context.calls("train");
		expect(call?.argv).toEqual([
			"run",
			"--base-ref",
			"main",
			"--target-commit",
			CANDIDATE_COMMIT,
			"--deployment-candidate-checkout",
			context.candidate,
		]);
		expect(call?.env).not.toContain("KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY");
		expect(call?.env).not.toContain("KANBAN_3484_SERVICE_RUNTIME_PORT");
		// 归属令牌必须保留，否则监督器无法确认列车进程已经退出
		expect(call?.env).toContain("KANBAN_OWNED_COMMAND_EXECUTION_NONCE");

		expect(await context.run("after_publication")).toEqual(expected);
		expect(context.calls("train")).toHaveLength(1);
		expect(context.calls("trigger")).toHaveLength(0);
	});

	it("专机上线后跑红先派修再交接，上线前跑红不唤醒，成功仅交接一次", async () => {
		const after = createCandidate();
		after.respond("train", [{ ...concluded("failed"), requestDedicatedFollowup: true }]);
		after.respond("trigger", [
			{
				outcome: "already_failed_recorded",
				observedBaseSha: CANDIDATE_COMMIT,
				lastRunId: "train-1",
				remediationDispatch: { status: "dispatched", targetTaskId: "fix01" },
			},
			{},
		]);
		await after.run("after_publication");
		expect(after.readRecord().remediation.status).toBe("dispatched");
		expect(after.calls("trigger").map((call) => call.argv[0])).toEqual([
			"--dispatch-recorded-failure-only",
			"--wake-after-train",
		]);
		const before = createCandidate();
		before.respond("train", [{ ...concluded("failed"), requestDedicatedFollowup: true }]);
		await before.run("before_publication");
		expect(before.calls("trigger")).toHaveLength(0);
		const passed = createCandidate();
		passed.respond("train", [{ ...concluded("passed"), requestDedicatedFollowup: true }]);
		passed.respond("trigger", [{}]);
		await passed.run("after_publication");
		await passed.run("after_publication");
		expect(passed.calls("trigger").map((call) => call.argv)).toEqual([["--wake-after-train"]]);
	});

	it("上线后失败只派修一次；上线前失败不归因也不派修", async () => {
		const after = createCandidate();
		after.respond("train", [concluded("failed")]);
		after.respond("trigger", [
			{
				outcome: "already_failed_recorded",
				observedBaseSha: CANDIDATE_COMMIT,
				lastRunId: "train-1",
				remediationDispatch: {
					status: "dispatched",
					action: "auto_fix_in_isolated_worktree",
					targetTaskId: "fix01",
				},
			},
		]);
		const result = await after.run("after_publication");
		expect(result).toMatchObject({
			trainOutcome: "failed",
			remediation: { status: "dispatched", targetTaskId: "fix01" },
		});
		expect(after.calls("trigger")[0]?.argv.slice(0, 3)).toEqual([
			"--dispatch-recorded-failure-only",
			"--expected-base-commit",
			CANDIDATE_COMMIT,
		]);
		if (result.status !== "concluded") throw new Error("unexpected");
		expect(describeMainlineTrainFailureForNotice(result)).toMatch(/train-1.*fix01.*不要重复修复/u);
		await after.run("after_publication");
		expect(after.calls("trigger")).toHaveLength(1);

		const before = createCandidate();
		before.respond("train", [concluded("failed")]);
		expect(await before.run("before_publication")).toMatchObject({ trainOutcome: "failed", remediation: null });
		expect(before.calls("train")[0]?.argv).toContain("--no-triage");
		expect(before.calls("trigger")).toHaveLength(0);
	});

	it("结论已落盘但派修前中断时，恢复后只补派修、不重跑列车", async () => {
		const context = createCandidate();
		context.respond("train", [concluded("failed")]);
		context.respond("trigger", [
			{ outcome: "already_failed_recorded", observedBaseSha: "f".repeat(40), lastRunId: null },
		]);
		await context.run("after_publication");
		const recordPath = join(dirname(context.candidate), MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME);
		writeFileSync(recordPath, JSON.stringify({ ...context.readRecord(), remediation: null }));
		const resumed = await context.run("after_publication");
		expect(resumed).toMatchObject({
			remediation: { status: "not_dispatched", reason: expect.stringContaining("main 已前进") },
		});
		expect(context.calls("train")).toHaveLength(1);
		expect(context.calls("trigger")).toHaveLength(2);
		if (resumed.status !== "concluded") throw new Error("unexpected");
		expect(describeMainlineTrainFailureForNotice(resumed)).not.toContain("不要重复修复");
	});

	const dispatchedByOtherTrain = {
		outcome: "already_failed_recorded",
		observedBaseSha: CANDIDATE_COMMIT,
		lastRunId: "train-other",
		remediationDispatch: { status: "dispatched", targetTaskId: "fix01" },
	};
	const withoutDispatch = (kind: string, reason: string, lastRunId: string | null = null) => ({
		outcome: lastRunId ? "already_failed_recorded" : "no_dispatchable_failure",
		observedBaseSha: CANDIDATE_COMMIT,
		lastRunId,
		mainlineHealth: { latestFailureFact: { kind }, recoveryEligibility: { reason } },
	});

	it("失败收据由别的列车签发时，等它归因结束再确认处理方，且只派修一次", async () => {
		const context = createCandidate();
		context.writeFailedReceipt("mainline-test-train");
		// 收据先落盘、运行记录尚未公布 → 归因中 → 已派修
		context.respond("trigger", [
			{ outcome: "no_dispatchable_failure", observedBaseSha: CANDIDATE_COMMIT, lastRunId: null },
			// 同一提交更早一趟的修复任务不是这次失败的处理方
			{ ...dispatchedByOtherTrain, lastRunId: "train-old", remediationDispatch: { status: "dispatched" } },
			withoutDispatch("failed_triage_pending", "red_snapshot_awaiting_fix", "train-other"),
			dispatchedByOtherTrain,
		]);
		expect(await context.resolveRecorded("verified")).toBeNull();
		expect(context.calls("trigger")).toHaveLength(0);
		const expected = { trainRunId: "train-other", trainOutcome: "failed", remediation: { targetTaskId: "fix01" } };
		expect(await context.resolveRecorded("quality_validation_failed")).toMatchObject(expected);
		expect(context.calls("trigger")).toHaveLength(4);
		// 已落盘后再次恢复：直接沿用
		expect(await context.resolveRecorded("quality_validation_failed")).toMatchObject(expected);
		expect(await context.resolveRecorded("verified")).toMatchObject(expected);
		expect(context.calls("trigger")).toHaveLength(4);
	});

	it("失败不是列车得出时交回部署会话；列车从未归因时要求重跑；等待中被停止则不留派修结论", async () => {
		const privateFailure = createCandidate();
		privateFailure.writeFailedReceipt("manual-check");
		expect(await privateFailure.resolveRecorded("quality_validation_failed")).toBeNull();
		expect(privateFailure.calls("trigger")).toHaveLength(0);

		const untriaged = createCandidate();
		untriaged.writeFailedReceipt("mainline-test-train");
		untriaged.respond("trigger", [withoutDispatch("failed_triage_incomplete", "awaits_first_triage")]);
		expect(await untriaged.resolveRecorded("quality_validation_failed")).toEqual({ status: "awaits_first_triage" });

		const alreadyStopped = createCandidate();
		alreadyStopped.writeFailedReceipt("mainline-test-train");
		alreadyStopped.respond("trigger", [dispatchedByOtherTrain]);
		expect(
			await alreadyStopped.resolveRecorded("quality_validation_failed", { shouldStop: async () => true }),
		).toEqual({ status: "stopped" });
		expect(alreadyStopped.calls("trigger")).toHaveLength(0);

		const stopped = createCandidate();
		stopped.writeFailedReceipt("mainline-test-train");
		stopped.respond("trigger", [
			withoutDispatch("failed_triage_pending", "red_snapshot_awaiting_fix", "train-other"),
		]);
		expect(
			await stopped.resolveRecorded("quality_validation_failed", {
				shouldStop: async () => stopped.calls("trigger").length > 0,
			}),
		).toEqual({ status: "stopped" });
		expect(existsSync(join(dirname(stopped.candidate), MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME))).toBe(false);
	});

	it("派修途中被停止时按停止收尾，恢复后补派", async () => {
		const context = createCandidate();
		context.respond("train", [concluded("failed")]);
		context.respond("trigger", ["hang", { ...dispatchedByOtherTrain, lastRunId: "train-1" }]);
		expect(
			await context.run("after_publication", {
				shouldStop: async () => existsSync(join(context.home, "hanging")),
			}),
		).toEqual({ status: "stopped" });
		expect(context.readRecord()).toMatchObject({ trainOutcome: "failed", remediation: null });
		expect(await context.resolveRecorded("quality_validation_failed")).toMatchObject({
			trainRunId: "train-1",
			remediation: { targetTaskId: "fix01" },
		});
	});

	it("列车被占用：上线前后均等待，前验超时暂停，等到同提交结论时不再重跑", async () => {
		const busy = { outcome: "already_running", holder: null };
		const before = createCandidate();
		before.respond("train", [busy]);
		expect(await before.run("before_publication", { hasExistingConclusion: async () => true })).toMatchObject({
			status: "existing_conclusion",
		});
		const timedOut = createCandidate();
		timedOut.respond("train", [busy]);
		expect(await timedOut.run("before_publication", { busyWaitMs: 0 })).toMatchObject({
			status: "environment_blocked",
		});
		expect(before.calls("train")).toHaveLength(1);

		const after = createCandidate();
		after.respond("train", [busy, busy, concluded("passed")]);
		expect(await after.run("after_publication")).toMatchObject({ status: "concluded", trainOutcome: "passed" });
		expect(after.calls("train")).toHaveLength(3);

		const shared = createCandidate();
		shared.respond("train", [busy]);
		expect(await shared.run("after_publication", { hasExistingConclusion: async () => true })).toMatchObject({
			status: "existing_conclusion",
		});
		expect(shared.readRecord().status).toBe("existing_conclusion");
		expect(shared.calls("train")).toHaveLength(1);

		const exhausted = createCandidate();
		exhausted.respond("train", [busy]);
		expect(await exhausted.run("after_publication", { busyWaitMs: 0 })).toMatchObject({
			status: "private_validation",
			reason: expect.stringContaining("占用"),
		});
	});

	it.each([
		["不符合条件", { outcome: "not_eligible", reason: "提交早于水位" }, "private_validation", "提交早于水位"],
		[
			"缺宿主工具",
			{ outcome: "environment_blocked", missingHostTools: [{ tool: "python3", reason: "当前为 3.9.6" }] },
			"environment_blocked",
			"3.9.6",
		],
		[
			"只缺 Chromium（部署自己的全量不依赖它）",
			{ outcome: "environment_blocked", missingHostTools: [{ tool: "chromium", reason: "缺少 Chromium" }] },
			"private_validation",
			"Chromium",
		],
		[
			"只有主仓依赖不一致（部署自己的全量用候选的独立依赖）",
			{ outcome: "environment_blocked", missingHostTools: [{ tool: "node_modules", reason: "主仓依赖不一致" }] },
			"private_validation",
			"主仓依赖不一致",
		],
		["崩溃无结果", "", "private_validation", "未返回可读结果"],
		[
			"验证了其他提交",
			{ outcome: "passed", runId: "train-1", targetCommitSha: "c".repeat(40) },
			"private_validation",
			"其他提交",
		],
	])("%s时不形成质量结论", async (_name, response, status, reason) => {
		const context = createCandidate();
		context.respond("train", [response]);
		expect(await context.run("after_publication")).toMatchObject({ status, reason: expect.stringContaining(reason) });
		expect(context.readRecord()).toMatchObject({ status, trainOutcome: null });
		expect(context.calls("trigger")).toHaveLength(0);
	});

	it("停止时终止自己启动的列车并记为 stopped", async () => {
		const context = createCandidate();
		context.respond("train", ["hang"]);
		const result = await context.run("after_publication", {
			shouldStop: async () => existsSync(join(context.home, "hanging")),
		});
		expect(result).toEqual({ status: "stopped" });
		expect(existsSync(join(context.home, "terminated"))).toBe(true);
		expect(context.readRecord().status).toBe("stopped");
	});

	it.each([
		["候选没有列车入口", { trainScript: null }, "不含主线列车入口"],
		["候选自带旧版列车", { trainScript: "console.log('old');" }, "不支持验证指定部署候选"],
		["候选自带旧版触发器", { triggerScript: "console.log('old');" }, "不支持验证指定部署候选"],
		["策略关闭", { policyEnabled: false }, "未启用"],
	])("%s时不启动列车", async (_name, options, reason) => {
		const context = createCandidate(options);
		context.respond("train", [concluded("passed")]);
		expect(await context.run("after_publication")).toMatchObject({
			status: "private_validation",
			reason: expect.stringContaining(reason),
		});
		expect(context.calls("train")).toHaveLength(0);
	});

	it("PATH 首位固定为部署使用的 Node", () => {
		const environment = createMainlineTrainEnvironment("/opt/node22/bin/node", { PATH: "/usr/bin:/opt/node22/bin" });
		expect(environment.PATH).toBe("/opt/node22/bin:/usr/bin");
	});
});
