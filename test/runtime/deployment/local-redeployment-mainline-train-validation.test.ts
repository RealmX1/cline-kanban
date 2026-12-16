import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	createMainlineTrainEnvironment,
	describeMainlineTrainFailureForNotice,
	MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME,
	runMainlineTrainForDeploymentCandidate,
} from "../../../src/deployment/local-redeployment-mainline-train-validation";
import type { FrozenLocalRedeploymentRequest } from "../../../src/deployment/local-redeployment-preparation";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const CANDIDATE_COMMIT = "a".repeat(40);

// 假脚本按 responses 逐次应答并记录收到的参数与环境；`hang` 用于验证停止时会终止子进程。
const FAKE_SCRIPT = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
// 支持 --deployment-candidate-checkout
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

function createCandidate(options: { policyEnabled?: boolean; trainScript?: string | null } = {}) {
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
	writeFileSync(join(candidate, "scripts", "trigger-mainline-test-train-debounced.ts"), FAKE_SCRIPT);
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
	return { candidate, home, respond, calls, readRecord, run };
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
		expect(after.calls("trigger")[0]?.argv).toContain("--dispatch-recorded-failure-only");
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

	it("列车被占用：上线前立即自行验证，上线后等待，等到同提交结论时不再重跑", async () => {
		const busy = { outcome: "already_running", holder: null };
		const before = createCandidate();
		before.respond("train", [busy]);
		expect(await before.run("before_publication")).toMatchObject({ status: "private_validation" });
		expect(before.calls("train")).toHaveLength(1);

		const after = createCandidate();
		after.respond("train", [busy, busy, concluded("passed")]);
		expect(await after.run("after_publication")).toMatchObject({ status: "concluded", trainOutcome: "passed" });
		expect(after.calls("train")).toHaveLength(3);

		const shared = createCandidate();
		shared.respond("train", [busy]);
		expect(await shared.run("after_publication", { hasExistingConclusion: async () => true })).toMatchObject({
			status: "private_validation",
			reason: expect.stringContaining("同一提交的结论"),
		});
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
