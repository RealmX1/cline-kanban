import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type RunMainlineTestTrainResult,
	runMainlineTestTrain,
} from "../../../src/mainline-test-train/mainline-test-train-runner";
import {
	readMainlineTestTrainWarnings,
	writeMainlineTestTrainWarning,
} from "../../../src/mainline-test-train/mainline-test-train-warning";
import {
	acquireMainlineTestTrainLock,
	readPlatformMainlineTrainWatermark,
	resolveMainlineTestTrainRepoStateDirectory,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	canOverlap,
	inspectTrainSupervisor,
	isRetiredTrain,
	mayUseSecondCoordinator,
	observeTrainOutcome,
	readTrainOutage,
	registerTrain,
	trainRetry,
} from "../../../src/mainline-test-train/train-supervision";
import {
	computeValidationRuntimeEnvironment,
	findActiveOptInRootTestEnvironmentVariables,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const minute = 60_000;
const targetA = "a".repeat(40);
const targetB = "b".repeat(40);

function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
	const env = fixture.createIsolatedChildProcessEnvironment({}, { independentPtyHostLaunchIsExcluded: true });
	for (const key of findActiveOptInRootTestEnvironmentVariables(env)) delete env[key];
	const scope = {
		gitCommonDirectory: realpathSync(join(repo.repositoryPath, ".git")),
		stateRootDirectory: join(fixture.fixtureRootDirectoryPath, "state"),
		platformKey: computeValidationRuntimeEnvironment(repo.repositoryPath, { dependencyScope: "root" }).platformKey,
		baseRef: "main",
	};
	const now = Date.now();
	let time = now;
	vi.spyOn(Date, "now").mockImplementation(() => time);
	return {
		repo,
		env,
		scope,
		receiptStoreRootDirectory: join(fixture.fixtureRootDirectoryPath, "receipts"),
		advance: (ms: number) => {
			time += ms;
		},
	};
}

async function expectBusy(...args: Parameters<typeof registerTrain>) {
	const result = await registerTrain(...args);
	if (result.acquired) await result.release();
	expect(result.acquired).toBe(false);
}

describe("列车运行监督", { timeout: 60_000 }, () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("仅重叠时隔开半小时，其他目标重试不可免间隔，不能占第三槽或重复跑在途目标", () => {
		const active = [{ target: targetA, started: 0 }];
		expect(canOverlap(active, targetB, 30 * minute - 1)).toBe(false);
		expect(canOverlap(active, targetB, 30 * minute)).toBe(true);
		expect(canOverlap(active, targetB, 1, true)).toBe(false);
		expect(canOverlap(active, targetA, 60 * minute, true)).toBe(false);
		expect(canOverlap([...active, { target: targetB, started: 1 }], "another", 60 * minute, true)).toBe(false);
		expect(canOverlap([], targetA, 1)).toBe(true);
	});

	it("专机在执行锁内也禁止第二槽，前车停滞时不抢锁，释放后立即接续", async () => {
		const { scope, repo, advance } = setup();
		repo.runGit(["config", "--local", "kanban.mainlineTestTrain.dedicated", "true"]);
		const first = await registerTrain(scope, "first", targetA, false);
		if (!first.acquired) throw new Error("未取得首槽");
		try {
			const oldClient = await acquireMainlineTestTrainLock({
				...scope,
				platformKey: `${scope.platformKey}-overlap`,
				runId: "old-client",
			});
			if (oldClient.acquired) await oldClient.release();
			expect(oldClient.acquired).toBe(false);
			advance(31 * minute);
			await first.progress("stage");
			expect(await mayUseSecondCoordinator(scope, targetB, false)).toBe(false);
			await expectBusy(scope, "manual", targetB, false);
			advance(125 * minute);
			await expectBusy(scope, "retry", targetA, true);
		} finally {
			await first.release();
		}
		const next = await registerTrain(scope, "next", targetB, false);
		if (!next.acquired) throw new Error("专机未能接续");
		await next.release();
	});

	it("旧协议锁未交还时不得借第二槽绕开；退出后两趟分槽且重复目标拒绝", async () => {
		const { scope, advance } = setup();
		const legacy = await acquireMainlineTestTrainLock({ ...scope, runId: "legacy" });
		if (!legacy.acquired) throw new Error("未取得隔离旧锁");
		try {
			await expectBusy(scope, "blocked", targetA, true);
		} finally {
			await legacy.release();
		}
		const first = await registerTrain(scope, "first", targetA, false);
		if (!first.acquired) throw new Error("未取得首槽");
		try {
			await first.progress("stage");
			expect(await mayUseSecondCoordinator(scope, targetB, false)).toBe(false);
			advance(30 * minute);
			await first.progress("stage");
			expect(await mayUseSecondCoordinator(scope, targetB, false)).toBe(true);
			await expectBusy(scope, "duplicate", targetA, true);
			const second = await registerTrain(scope, "second", targetB, false);
			if (!second.acquired) throw new Error("未取得第二槽");
			try {
				expect(second.key).not.toBe(first.key);
				await expectBusy(scope, "third", "c".repeat(40), true);
			} finally {
				await second.release();
			}
		} finally {
			await first.release();
		}
	});

	it("进程退出遗留 owner 与活跃记录后，下一次登记收回空槽，不用等待间隔", async () => {
		const { scope, env, advance } = setup();
		// 独立进程自然退出，不执行 release，模拟崩溃后只剩 SQLite 记录与 owner 文件。
		execFileSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"--eval",
				`
			import {registerTrain} from "./src/mainline-test-train/train-supervision.ts";
			const admission=await registerTrain(${JSON.stringify(scope)},"crashed","${targetA}",false);
			if(!admission.acquired)throw new Error("expected admission");
		`,
			],
			{ env, timeout: 30_000, stdio: "pipe" },
		);
		advance(16 * minute);
		expect(await readTrainOutage(scope)).toBe("stalled");
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "stalled", targetCommit: targetA }]);
		const next = await registerTrain(scope, "replacement", targetA, false);
		if (!next.acquired) throw new Error("崩溃后未收回槽位");
		try {
			expect(next.key).toBe(scope.platformKey);
			expect(await readTrainOutage(scope)).toBeNull();
			expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
		} finally {
			await next.release();
		}
	});

	it("结案阶段没有进展，即使心跳仍在容忍窗口内也识别停摆", async () => {
		const { scope, advance } = setup();
		const run = await registerTrain(scope, "hung", targetA, false);
		if (!run.acquired) throw new Error("未取得隔离槽位");
		try {
			await run.progress("concluding");
			advance(6 * minute);
			expect(await readTrainOutage(scope)).toBe("stalled");
			await expectBusy(scope, "other", targetB, false);
			expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "stalled", inFlight: 1 }]);
		} finally {
			await run.release();
		}
		expect(await readTrainOutage(scope)).toBeNull();
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
	});

	it("防抖后无需发车，按正常退出结案，不会在下轮巡检误报停摆", async () => {
		const { scope, advance } = setup();
		const input = { target: targetA, snapshot: "clean", started: Date.now() };
		await observeTrainOutcome(scope, { ...input, kind: "pending" });
		await observeTrainOutcome(scope, { ...input, kind: "settled" });
		advance(20 * minute);
		expect(await readTrainOutage(scope)).toBeNull();
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
	});
	it("同目标仅在超出阶段进展预算后可补跑，原车保留锁但不能迟到发布", async () => {
		const { scope, advance } = setup();
		const old = await registerTrain(scope, "old", targetA, false);
		if (!old.acquired) throw new Error("未取得首槽");
		try {
			await old.progress("concluding");
			advance(6 * minute);
			expect(await mayUseSecondCoordinator(scope, targetA, false)).toBe(true);
			const replacement = await registerTrain(scope, "new", targetA, false);
			if (!replacement.acquired) throw new Error("未接替停滞列车");
			try {
				expect(await isRetiredTrain(scope, "old")).toBe(true);
				expect(await readTrainOutage(scope)).toBeNull();
			} finally {
				await replacement.release();
			}
		} finally {
			await old.release();
		}
	});
	it("监督文件损坏时生产者主动发出完整性告警", async () => {
		const { scope } = setup();
		await observeTrainOutcome(scope, { target: targetA, snapshot: "a", started: Date.now(), kind: "green" });
		const dir = join(resolveMainlineTestTrainRepoStateDirectory(scope), "supervision");
		const file = readdirSync(dir).find((name) => name.endsWith(".json"));
		if (!file) throw new Error("缺监督文件");
		writeFileSync(join(dir, file), "{");
		await expect(inspectTrainSupervisor(scope)).rejects.toThrow();
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "integrity" }]);
	});
	it("远端回绿自动消除早先降级，已退役前车迟到中断不再覆盖", async () => {
		const { scope, advance } = setup();
		await writeMainlineTestTrainWarning({ ...scope, producer: "planner", pending: false, reason: "fallback" });
		const started = Date.now();
		const old = await registerTrain(scope, "old", targetA, false);
		if (!old.acquired) throw new Error("未取得首槽");
		try {
			await old.progress("concluding");
			advance(6 * minute);
			await observeTrainOutcome(scope, { target: targetA, snapshot: "a", kind: "green", started: Date.now() });
			expect(await isRetiredTrain(scope, "old")).toBe(true);
			await observeTrainOutcome(scope, {
				target: targetA,
				snapshot: "a",
				runId: "old",
				kind: "interrupted",
				started,
			});
			expect(await trainRetry(scope, "a")).toBeNull();
			expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
		} finally {
			await old.release();
		}
	});
	it("旧协调器的正常退出不能清除新一代待验记录", async () => {
		const { scope, advance } = setup();
		const a = { target: targetA, snapshot: "a", started: Date.now() };
		await observeTrainOutcome(scope, { ...a, kind: "pending" });
		advance(minute);
		await observeTrainOutcome(scope, { target: targetB, snapshot: "b", started: Date.now(), kind: "pending" });
		await observeTrainOutcome(scope, { ...a, kind: "settled" });
		advance(16 * minute);
		expect(await readTrainOutage(scope)).toBe("stalled");
	});
	it("持续业务红灯单独告警，不消耗基础设施重试预算", async () => {
		const { scope } = setup();
		const input = { target: targetA, snapshot: "a", started: Date.now() };
		await observeTrainOutcome(scope, { ...input, kind: "persistent_failure" });
		expect(await readTrainOutage(scope)).toBeNull();
		expect(await trainRetry(scope, "a")).toBeNull();
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([
			{ reason: "persistent_failure", severity: "error" },
		]);
		await observeTrainOutcome(scope, { ...input, kind: "green" });
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
	});

	it("同一快照连续中断退避 5、15、30 分钟后转每小时探测，回绿清除状态和告警", async () => {
		const { scope, advance } = setup();
		const input = { target: targetA, snapshot: "snapshot-a", started: Date.now() };
		for (const [index, delay] of [5, 15, 30, 60, 60].entries()) {
			await observeTrainOutcome(scope, { ...input, kind: "interrupted" });
			const next = Date.now() + delay * minute;
			expect(await trainRetry(scope, "snapshot-a")).toMatchObject({
				attempts: index + 1,
				next,
				since: input.started,
			});
			expect(await trainRetry(scope, "snapshot-b")).toBeNull();
			expect(await readTrainOutage(scope)).toBe(index < 2 ? null : "stalled");
			const warnings = await readMainlineTestTrainWarnings(scope);
			if (index < 2) expect(warnings).toEqual([]);
			else expect(warnings).toMatchObject([{ reason: "stalled", nextRetryAtMs: next, severity: "warning" }]);
			advance(delay * minute);
		}
		await observeTrainOutcome(scope, { ...input, kind: "green" });
		expect(await trainRetry(scope, "snapshot-a")).toBeNull();
		expect(await readTrainOutage(scope)).toBeNull();
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
	});

	it("实际发车登记略晚于请求，工具缺失结果即使没有 runId 也要告警", async () => {
		const { scope, advance } = setup();
		const started = Date.now();
		advance(5);
		const first = await registerTrain(scope, "first", targetA, false);
		if (!first.acquired) throw new Error("未取得首槽");
		await first.release();
		await observeTrainOutcome(scope, { target: targetA, snapshot: "a", started, kind: "environment_blocked" });
		expect(await readTrainOutage(scope)).toBe("environment_blocked");
		expect(await readMainlineTestTrainWarnings(scope)).toMatchObject([{ reason: "environment_blocked" }]);
	});

	it("后车回绿后，迟到的前车中断不能重新触发停摆或退避", async () => {
		const { scope, advance } = setup();
		const started = Date.now();
		const first = await registerTrain(scope, "first", targetA, false);
		if (!first.acquired) throw new Error("未取得首槽");
		try {
			advance(30 * minute);
			await first.progress("stage");
			const second = await registerTrain(scope, "second", targetB, false);
			if (!second.acquired) throw new Error("未取得第二槽");
			await second.release();
			await observeTrainOutcome(scope, {
				target: targetB,
				snapshot: "b",
				runId: "second",
				started: Date.now(),
				kind: "green",
			});
		} finally {
			await first.release();
		}
		await observeTrainOutcome(scope, { target: targetA, snapshot: "a", runId: "first", started, kind: "integrity" });
		expect(await readTrainOutage(scope)).toBeNull();
		expect(await trainRetry(scope, "a")).toBeNull();
		expect(await readMainlineTestTrainWarnings(scope)).toEqual([]);
	});

	it("真实 Git 上重叠执行前后两个提交，前车迟到不能把后车的绿水位回滚", async () => {
		const { scope, repo, env, advance, receiptStoreRootDirectory } = setup();
		const repositoryPath = repo.repositoryPath;
		writeFileSync(join(repositoryPath, ".gitignore"), "node_modules\n");
		writeFileSync(join(repositoryPath, "package.json"), JSON.stringify({ name: "train", version: "1.0.0" }));
		writeFileSync(join(repositoryPath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
		const firstCommit = repo.commitAllRepositoryFilesAtDate({
			message: "first",
			authorAndCommitterIsoDate: "2026-12-10T01:00:00Z",
		});
		writeFileSync(join(repositoryPath, "example.ts"), "export const value = 2;\n");
		const secondCommit = repo.commitAllRepositoryFilesAtDate({
			message: "second",
			authorAndCommitterIsoDate: "2026-12-10T01:01:00Z",
		});
		const common = { env, repositoryPath, receiptStoreRootDirectory, stateRootDirectory: scope.stateRootDirectory };
		const passed = { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
		const laterRuns: RunMainlineTestTrainResult[] = [];
		const first = await runMainlineTestTrain({
			...common,
			targetCommitRef: firstCommit,
			stageExecutor: async () => {
				if (!laterRuns.length) {
					advance(30 * minute);
					laterRuns.push(
						await runMainlineTestTrain({
							...common,
							targetCommitRef: secondCommit,
							stageExecutor: async () => passed,
						}),
					);
				}
				return passed;
			},
		});
		const [second] = laterRuns;
		expect(second?.outcome).toBe("passed");
		expect(first.outcome).toBe("passed");
		if (first.outcome !== "passed" || second.outcome !== "passed") return;
		expect(first.isolatedWorktreePath).not.toBe(second.isolatedWorktreePath);
		expect(first.superseded).toBe(true);
		expect(second.superseded).toBe(false);
		expect(await readPlatformMainlineTrainWatermark(scope)).toMatchObject({
			latestRunId: second.runRecord.runId,
			watermark: { lastGreenCommitSha: secondCommit },
		});
	});
});
