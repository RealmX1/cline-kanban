import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	parseLaunchdCliArgs,
	renderMainlineTrainLaunchdPlistXml,
} from "../../../scripts/install-mainline-test-train-launchd";
import {
	buildTrainStatusDispatchReadiness,
	buildTrainStatusLatestAlertSummary,
} from "../../../scripts/run-mainline-test-train";
import {
	buildEnvWithPreferredNodeBin,
	parseTriggerCliArgs,
	shouldDetachTrainTrigger,
} from "../../../scripts/trigger-mainline-test-train-debounced";
import { DEFAULT_IDLE_DISPATCH_POLICY } from "../../../src/mainline-test-train/base-branch-sync-validation-planner";
import { isDedicatedTrain, refreshAfterTrain } from "../../../src/mainline-test-train/dedicated-train";
import {
	type DebouncedTrainTriggerOptions,
	type DebouncedTriggerState,
	doesLaunchdPlistMatchTarget,
	type MainlineTrainAlertRecord,
	mainlineTrainAlertRecordSchema,
	readMainlineTrainAlertRecord,
	resolveDebouncedTriggerPaths,
	runDebouncedMainlineTestTrainTrigger as trigger,
} from "../../../src/mainline-test-train/mainline-test-train-debounced-trigger";
import type { MainlineTrainDispatchEligibilityResult } from "../../../src/mainline-test-train/mainline-test-train-dispatch-gate";
import type { readMainlineTrainRunTelemetrySidecar } from "../../../src/mainline-test-train/mainline-test-train-telemetry-sidecar";
import type {
	MainlineTrainRunRecord,
	MainlineTrainWatermarksFile,
	PlatformGreenWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS } from "../../../src/mainline-test-train/mainline-train-alert-remediation-dispatcher";
import type { RunMainlineTestTrainWithAutoTriageOutput } from "../../../src/mainline-test-train/run-mainline-test-train-with-auto-triage";
import {
	evaluateSharedValidationReceiptSafetyGate,
	resolveGitCommonDirectory,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../../../src/validation-cache/validation-cache-io";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { isRvfReviewerSession } from "../../utilities/host-test-resource-concurrency-gate";

const COMMIT_A = "1111111111111111111111111111111111111111";
const COMMIT_B = "2222222222222222222222222222222222222222";
const COMMIT_C = "3333333333333333333333333333333333333333";
const TREE_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TREE_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ENV_KEY_1 = "e".repeat(64);
const ENV_KEY_2 = "f".repeat(64);
const WEB_ENV_KEY_1 = "d".repeat(64);
const WEB_ENV_KEY_2 = "a".repeat(64);
const MANIFEST_A = "c".repeat(64);
const FORBID_REAL_CLI_DEPS = {
	resolveKanbanCli: () => {
		throw new Error("测试隔离断言：单测绝不允许解析或调用真实宿主机 Kanban CLI");
	},
	cliCommandRunner: async () => {
		throw new Error("测试隔离断言：单测绝不允许执行真实宿主机 Kanban CLI");
	},
} as const;

// 既有防抖/锁/告警单测聚焦触发状态机本身，默认跳过宿主机实时闲时采样与真实 /tmp 闸门扫描；下方专项套件直接调 Raw 测真实门控链路。
function runDebouncedMainlineTestTrainTrigger(options: DebouncedTrainTriggerOptions) {
	return runDebouncedMainlineTestTrainTriggerRaw({
		ignoreIdleGate: true,
		...options,
		deps: {
			evaluateDispatchEligibility: async () => ({
				eligible: true,
				mode: "manual_bypass",
				deferReason: null,
				triggerDeferOutcome: null,
				deltaEvaluationReason: null,
				urgentBacklogQualified: false,
				blockingReasons: [],
				delta: null,
				runningTasks: null,
				hostIdle: null,
				appliedPolicy: { ...DEFAULT_IDLE_DISPATCH_POLICY },
				maxStaleTrainAgeHours: 24,
			}),
			...options.deps,
		},
	});
}

// 继承宿主仓专机配置会改变原有防抖用例，只有隔离 Git 仓测试真实读取本机设置。
function runDebouncedMainlineTestTrainTriggerRaw(options: DebouncedTrainTriggerOptions) {
	return trigger({ dedicated: false, ...options });
}

const tempDirs: string[] = [];

function createTempStateDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "mainline-train-trigger-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeWatermark(
	commitSha: string,
	treeOid: string,
	envKey: string = ENV_KEY_1,
	runId = "run-green-1",
): PlatformGreenWatermark {
	return {
		platformKey: "darwin-arm64-node22",
		osPlatform: "darwin",
		cpuArch: "arm64",
		nodeVersion: "v22.23.4",
		environmentKeySha256: envKey,
		lastGreenCommitSha: commitSha,
		lastGreenTreeOid: treeOid,
		lastGreenContentManifestSha256: MANIFEST_A,
		verifiedAtIso: "2026-12-13T05:00:00.000Z",
		trainRunId: runId,
		receiptPaths: {},
	};
}

function makeTrainOutput(
	outcome: "passed" | "failed" | "already_green",
	commitSha: string,
	treeOid: string,
	runId: string,
	options: { failingTestFiles?: string[]; triageReportPath?: string | null; remediationAction?: string } = {},
): RunMainlineTestTrainWithAutoTriageOutput {
	const record: MainlineTrainRunRecord = {
		schemaVersion: 1,
		runId,
		gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
		baseRef: "main",
		platformKey: "darwin-arm64-node22",
		environmentKeySha256: ENV_KEY_1,
		previousWatermarkCommitSha: null,
		targetCommitSha: commitSha,
		targetTreeOid: treeOid,
		batchedCommitShas: [commitSha],
		status: outcome,
		startedAtIso: "2026-12-13T05:00:00.000Z",
		concludedAtIso: "2026-12-13T05:01:00.000Z",
		stages: [],
		failingTestFiles: options.failingTestFiles ?? [],
		receiptPaths: {},
		triageReportPath: options.triageReportPath ?? null,
	};
	const watermarks: MainlineTrainWatermarksFile = {
		schemaVersion: 1,
		gitCommonDirectory: record.gitCommonDirectory,
		baseRef: "main",
		updatedAtIso: "2026-12-13T05:01:00.000Z",
		watermarksByPlatform:
			outcome === "failed" ? {} : { "darwin-arm64-node22": makeWatermark(commitSha, treeOid, ENV_KEY_1, runId) },
		latestRunIdByPlatform: { "darwin-arm64-node22": runId },
	};
	return {
		result: {
			outcome,
			runRecord: record,
			runRecordPath: `/tmp/${runId}.json`,
			watermarksPath: "/tmp/watermarks.json",
			watermarks,
			isolatedWorktreePath: null,
		},
		triage:
			outcome === "failed" && options.triageReportPath
				? {
						reportPath: options.triageReportPath,
						remediationAction: options.remediationAction ?? "escalate_to_user",
						remediationReason: "unit-test-failure",
					}
				: null,
	};
}

describe("mainline-test-train-debounced-trigger", () => {
	it("入口 already_green 快检同时校验 root 与 web 依赖环境，任一变化均不误跳过", async () => {
		const stateDir = createTempStateDir();
		let trainCalls = 0;

		const hit = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1),
				readLatestRun: async () => null,
				verifyWebReceiptEnvironmentMatches: () => true,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "unexpected");
				},
			},
		});
		expect(hit.outcome).toBe("already_green");
		expect(trainCalls).toBe(0);

		// web-ui 依赖环境变化 -> 不得误跳过
		const webEnvChanged = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				now: () => 1_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1),
				readLatestRun: async () => null,
				verifyWebReceiptEnvironmentMatches: () => false,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-web-env-changed");
				},
			},
		});
		expect(webEnvChanged.outcome).toBe("completed_passed");
		expect(trainCalls).toBe(1);

		// root 依赖环境变化 -> 不得误跳过
		const rootEnvChanged = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				now: () => 2_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_2,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1),
				readLatestRun: async () => null,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-root-env-2");
				},
			},
		});
		expect(rootEnvChanged.outcome).toBe("completed_passed");
		expect(trainCalls).toBe(2);
	});

	it("红灯期同提交短路返回 already_failed_recorded，阻断 launchd 无限重跑风暴，forceRerunFailed 可显式覆盖", async () => {
		const stateDir = createTempStateDir();
		let trainCalls = 0;

		const firstRun = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				now: () => 10_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				...FORBID_REAL_CLI_DEPS,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("failed", COMMIT_A, TREE_A, "run-red-1", {
						failingTestFiles: ["test/runtime/red.test.ts"],
						triageReportPath: join(stateDir, "triage-red-1.json"),
					});
				},
			},
		});
		expect(firstRun.outcome).toBe("completed_failed");
		expect(trainCalls).toBe(1);

		// 同一红灯提交再次被 launchd WatchPaths / StartInterval 触发 -> 0ms 短路不重跑
		const repeatedTrigger = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 90,
			deps: {
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("failed", COMMIT_A, TREE_A, "unexpected-rerun");
				},
			},
		});
		expect(repeatedTrigger.outcome).toBe("already_failed_recorded");
		expect(trainCalls).toBe(1);

		// 显式 forceRerunFailed=true 允许人工复跑
		const forcedRerun = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			forceRerunFailed: true,
			deps: {
				now: () => 20_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-forced-pass");
				},
			},
		});
		expect(forcedRerun.outcome).toBe("completed_passed");
		expect(trainCalls).toBe(2);
	});

	it("多次并发触发合并为 1 次 executeTrain，且协调器写回绝不覆写并发新写入的 requestGeneration", async () => {
		const stateDir = createTempStateDir();
		let virtualNow = 10_000;
		let locked = false;
		let trainCalls = 0;

		const sharedAcquireLock = async () => {
			if (locked) return { acquired: false as const };
			locked = true;
			return {
				acquired: true as const,
				release: async () => {
					locked = false;
				},
			};
		};

		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		let injectedExtraTriggers = 0;
		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 90,
			maxDebounceSeconds: 300,
			pollIntervalMs: 30_000,
			deps: {
				now: () => virtualNow,
				sleep: async (ms) => {
					virtualNow += ms;
					if (injectedExtraTriggers < 3 && virtualNow < 310_000) {
						injectedExtraTriggers += 1;
						const concurrentResult = await runDebouncedMainlineTestTrainTrigger({
							repositoryPath: process.cwd(),
							baseRef: "main",
							stateRootDirectory: stateDir,
							debounceSeconds: 90,
							maxDebounceSeconds: 300,
							deps: {
								now: () => virtualNow,
								readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
								readRuntimeEnvironment: () => ({
									platformKey: "darwin-arm64-node22",
									environmentKeySha256: ENV_KEY_1,
									webEnvironmentKeySha256: null,
								}),
								readWatermark: async () => null,
								readLatestRun: async () => null,
								acquireCoordinatorLock: sharedAcquireLock,
							},
						});
						expect(concurrentResult.outcome).toBe("coalesced_into_active_coordinator");
					}
				},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: sharedAcquireLock,
				executeTrain: async () => {
					trainCalls += 1;
					expect(virtualNow).toBeLessThanOrEqual(310_000);
					return makeTrainOutput("passed", COMMIT_B, TREE_B, "run-coalesced-1");
				},
			},
		});

		expect(result.outcome).toBe("completed_passed");
		expect(trainCalls).toBe(1);
		const persistedState = JSON.parse(readFileSync(paths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(persistedState.requestGeneration).toBe(4);
		expect(persistedState.lastConsumedGeneration).toBe(4);
	});

	it("关闭窗口 TOCTOU：释锁瞬间到达的新 requestGeneration 在双重复检中被接续执行不丢失", async () => {
		const stateDir = createTempStateDir();
		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		let currentCommit = COMMIT_A;
		let currentTree = TREE_A;
		let releaseCount = 0;
		const executedCommits: string[] = [];

		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			followupDebounceSeconds: 0,
			deps: {
				now: () => 50_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: currentCommit, treeOid: currentTree }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => ({
					acquired: true as const,
					release: async () => {
						releaseCount += 1;
						if (releaseCount === 1) {
							currentCommit = COMMIT_B;
							currentTree = TREE_B;
							const currentState = JSON.parse(
								readFileSync(paths.stateFilePath, "utf8"),
							) as DebouncedTriggerState;
							await writeJsonAtomically(paths.stateFilePath, {
								...currentState,
								requestGeneration: currentState.requestGeneration + 1,
								observedBaseSha: COMMIT_B,
								debounceUntilMs: 50_000,
							} satisfies DebouncedTriggerState);
						}
					},
				}),
				executeTrain: async () => {
					executedCommits.push(currentCommit);
					return makeTrainOutput("passed", currentCommit, currentTree, `run-${executedCommits.length}`);
				},
			},
		});

		expect(result.outcome).toBe("completed_passed");
		expect(executedCommits).toEqual([COMMIT_A, COMMIT_B]);
		expect(releaseCount).toBe(2);
	});

	it("宿主缺测试工具时不写告警、不派修、不消费待办，并透出缺失原因", async () => {
		const stateDir = createTempStateDir();
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});
		let dispatchCalls = 0;
		const missingHostTools = [{ tool: "python3" as const, reason: "当前为 3.9.6" }];
		const blocked = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			ignoreIdleGate: true,
			deps: {
				now: () => 1_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				dispatchAlertRemediation: async () => {
					dispatchCalls += 1;
					throw new Error("环境故障不得派修");
				},
				executeTrain: async () => ({
					result: { outcome: "environment_blocked", targetCommitSha: COMMIT_A, missingHostTools },
					triage: null,
				}),
			},
		});
		expect(blocked.outcome).toBe("environment_blocked");
		expect(blocked.missingHostTools).toEqual(missingHostTools);
		expect(blocked.runsExecuted).toBe(0);
		expect(dispatchCalls).toBe(0);
		expect(existsSync(paths.alertFilePath)).toBe(false);
		const state = JSON.parse(readFileSync(paths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(state.lastConsumedGeneration).toBe(0);
	});

	it("只派修模式：为当前提交已记录的失败补建告警并派修，任何情况下都不启动列车", async () => {
		const failedOutput = makeTrainOutput("failed", COMMIT_A, TREE_A, "run-deploy-failed");
		const failedRecord = "runRecord" in failedOutput.result ? failedOutput.result.runRecord : null;
		let dispatched = 0;
		const trigger = (snapshot: { commitSha: string; treeOid: string }, expectedBaseSha?: string) =>
			runDebouncedMainlineTestTrainTrigger({
				repositoryPath: process.cwd(),
				baseRef: "main",
				stateRootDirectory: createTempStateDir(),
				debounceSeconds: 0,
				dispatchRecordedFailureOnly: true,
				expectedBaseSha,
				ignoreIdleGate: true,
				alertRemediationDispatchPolicy: { enabled: true },
				deps: {
					sleep: async () => {},
					readBaseSnapshot: () => snapshot,
					readRuntimeEnvironment: () => ({
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => null,
					readLatestRun: async () => failedRecord,
					dispatchAlertRemediation: async () => {
						dispatched += 1;
						return {
							status: "dispatched",
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey: "key",
							attemptCount: 1,
							lastAttemptAtIso: "2026-12-16T00:00:00.000Z",
							dispatchedAtIso: "2026-12-16T00:00:00.000Z",
							targetTaskId: "fix01",
							errorSummary: null,
						};
					},
					executeTrain: async () => {
						throw new Error("只派修模式不得启动列车");
					},
				},
			});

		const onFailedCommit = await trigger({ commitSha: COMMIT_A, treeOid: TREE_A });
		expect(onFailedCommit).toMatchObject({
			outcome: "already_failed_recorded",
			lastRunId: "run-deploy-failed",
			remediationDispatch: { status: "dispatched", targetTaskId: "fix01" },
		});
		expect(dispatched).toBe(1);

		const mainMovedOn = await trigger({ commitSha: COMMIT_B, treeOid: TREE_B });
		expect(mainMovedOn).toMatchObject({
			outcome: "no_dispatchable_failure",
			observedBaseSha: COMMIT_B,
			runsExecuted: 0,
		});
		expect(dispatched).toBe(1);

		// 当前提交确有可派修的失败，但调用方等的是另一个提交：不得替它派修
		const boundToOtherCommit = await trigger({ commitSha: COMMIT_A, treeOid: TREE_A }, COMMIT_B);
		expect(boundToOtherCommit).toMatchObject({ outcome: "no_dispatchable_failure", observedBaseSha: COMMIT_A });
		expect(dispatched).toBe(1);
	});

	it("可信失败之后又中断，重发请求留在待办但下轮巡检须遵守退避", async () => {
		const stateRootDirectory = createTempStateDir();
		const output = makeTrainOutput("failed", COMMIT_A, TREE_A, "mixed");
		if (!("runRecord" in output.result)) throw new Error("缺运行记录");
		output.result.interrupted = true;
		const record = output.result.runRecord;
		let executions = 0;
		const trigger = (forceRerunFailed: boolean) =>
			runDebouncedMainlineTestTrainTrigger({
				repositoryPath: process.cwd(),
				baseRef: "main",
				stateRootDirectory,
				debounceSeconds: 0,
				ignoreIdleGate: true,
				forceRerunFailed,
				deps: {
					readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
					readRuntimeEnvironment: () => ({
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => null,
					readLatestRun: async () => (executions ? record : null),
					executeTrain: async () => {
						executions++;
						return output;
					},
				},
			});
		expect(await trigger(true)).toMatchObject({ outcome: "interrupted", lastRunId: "mixed" });
		expect(await trigger(false)).toMatchObject({ outcome: "retry_backoff", runsExecuted: 0 });
		expect(executions).toBe(1);
		expect(await trigger(true)).toMatchObject({ outcome: "interrupted" });
		expect(executions).toBe(2);
	});
	it("同一提交跑红但从未归因时，重跑一次补上归因，而不是直接升级给用户", async () => {
		const failedOutput = makeTrainOutput("failed", COMMIT_A, TREE_A, "run-without-triage");
		const failedRecord = "runRecord" in failedOutput.result ? failedOutput.result.runRecord : null;
		const trigger = async (triageStatus: "skipped" | "failed", dispatchRecordedFailureOnly = false) => {
			let executed = 0;
			const dispatchedAlerts: string[] = [];
			const result = await runDebouncedMainlineTestTrainTrigger({
				repositoryPath: process.cwd(),
				baseRef: "main",
				stateRootDirectory: createTempStateDir(),
				debounceSeconds: 0,
				ignoreIdleGate: true,
				dispatchRecordedFailureOnly,
				alertRemediationDispatchPolicy: { enabled: true },
				deps: {
					sleep: async () => {},
					readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
					readRuntimeEnvironment: () => ({
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => null,
					readLatestRun: async () => failedRecord,
					readRunTelemetry: async (runId) =>
						runId === "run-without-triage"
							? ({ triageStatus } as Awaited<ReturnType<typeof readMainlineTrainRunTelemetrySidecar>>)
							: null,
					executeTrain: async () => {
						executed += 1;
						return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-rerun");
					},
					dispatchAlertRemediation: async ({ alert }) => {
						dispatchedAlerts.push(alert.runId);
						throw new Error("测试不派修");
					},
				},
			});
			return { executed, dispatchedAlerts, result };
		};
		expect(await trigger("skipped")).toMatchObject({ executed: 1, dispatchedAlerts: [] });
		// 部署侧据此得知须重跑列车补归因，而不是把失败当成自己的
		expect(await trigger("skipped", true)).toMatchObject({
			executed: 0,
			dispatchedAlerts: [],
			result: {
				outcome: "no_dispatchable_failure",
				mainlineHealth: { recoveryEligibility: { reason: "awaits_first_triage" } },
			},
		});
		expect((await trigger("failed")).executed).toBe(0);
	});

	it("跨机协调延后仅尝试一次，保留待办给下次巡检", async () => {
		let attempts = 0;
		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: createTempStateDir(),
			debounceSeconds: 0,
			deps: {
				sleep: async () => {
					throw new Error("跨机等待不得在本轮重试");
				},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () => {
					attempts += 1;
					return {
						result: { outcome: "already_running", holder: null, coordinationDeferred: "等待专机" },
						triage: null,
					};
				},
			},
		});
		expect(result).toMatchObject({
			outcome: "deferred_pending_followup",
			coordinationDeferred: "等待专机",
			runsExecuted: 0,
		});
		expect(attempts).toBe(1);
		expect(JSON.parse(readFileSync(result.stateFilePath, "utf8"))).toMatchObject({
			requestGeneration: 1,
			lastConsumedGeneration: 0,
		});
	});

	it("already_running 等待耗尽时不误推进 lastConsumedGeneration，且防抖期分支消失不空转重抢锁", async () => {
		const stateDir = createTempStateDir();
		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		const exhausted = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alreadyRunningBackoffMs: 10,
			maxAlreadyRunningWaitMs: 20,
			deps: {
				now: () => 1_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () => ({
					result: {
						outcome: "already_running",
						holder: {
							pid: 99999,
							processStartedAt: null,
							runId: "manual-1",
							acquiredAtIso: "2026-12-13T05:00:00Z",
						},
					},
					triage: null,
				}),
			},
		});
		expect(exhausted.outcome).toBe("already_running_wait_exhausted");
		expect(exhausted.runsExecuted).toBe(0);
		const stateAfterExhaust = JSON.parse(readFileSync(paths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(stateAfterExhaust.requestGeneration).toBe(1);
		expect(stateAfterExhaust.lastConsumedGeneration).toBe(0);

		// 分支在防抖等待后消失 -> 立即干净退出，只抢锁 1 次不自旋
		const stateDir2 = createTempStateDir();
		let snapshotCalls = 0;
		let lockAcquisitions = 0;
		const vanished = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir2,
			debounceSeconds: 0,
			deps: {
				now: () => 1_000,
				sleep: async () => {},
				readBaseSnapshot: () => {
					snapshotCalls += 1;
					return snapshotCalls === 1 ? { commitSha: COMMIT_A, treeOid: TREE_A } : null;
				},
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => {
					lockAcquisitions += 1;
					return { acquired: true as const, release: async () => {} };
				},
			},
		});
		expect(vanished.outcome).toBe("base_ref_unresolvable");
		expect(lockAcquisitions).toBe(1);
	});

	it("executeTrain 实际验证更新后的 targetCommitSha 且失败时，同步 latestObservedBaseSha 不对同提交重复重跑", async () => {
		const stateDir = createTempStateDir();
		let snapshotSha = COMMIT_A;
		let trainCalls = 0;

		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			followupDebounceSeconds: 0,
			deps: {
				now: () => 1_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: snapshotSha, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				...FORBID_REAL_CLI_DEPS,
				executeTrain: async () => {
					trainCalls += 1;
					// 模拟 runMainlineTestTrain 内部 rev-parse 前一刻 main 前进到 COMMIT_B 并验证了 COMMIT_B
					snapshotSha = COMMIT_B;
					return makeTrainOutput("failed", COMMIT_B, TREE_A, "run-c2-fail", {
						failingTestFiles: ["test/runtime/c2.test.ts"],
						triageReportPath: join(stateDir, "triage-c2.json"),
					});
				},
			},
		});

		expect(result.outcome).toBe("completed_failed");
		expect(result.observedBaseSha).toBe(COMMIT_B);
		expect(trainCalls).toBe(1);
	});

	it("专机只限制并发，状态与试运行沿用共享合批策略和显式配置", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "dedicated" });
		const key = "kanban.mainlineTestTrain.dedicated";
		const input = {
			repositoryPath: repo.repositoryPath,
			baseRef: "main",
			environmentKeySha256: ENV_KEY_1,
			watermark: null,
			latestRun: null,
			deps: { readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }) },
		};
		expect((await buildTrainStatusDispatchReadiness(input)).dedicated).toBe(false);
		repo.runGit(["config", "--local", key, "true"]);
		const status = await buildTrainStatusDispatchReadiness(input);
		expect(status).toMatchObject({
			dedicated: true,
			maxConcurrentRuns: 1,
			appliedPolicy: { minimumEffectiveCommits: 10, maxWaitMinutes: 360, minimumIntervalMinutes: 180 },
		});
		expect(isDedicatedTrain(repo.repositoryPath, "feature")).toBe(false);
		expect(isDedicatedTrain(repo.repositoryPath, "refs/heads/main")).toBe(true);
		expect((await refreshAfterTrain(repo.repositoryPath, "main"))?.message).toContain("Public-first");
		expect(parseTriggerCliArgs(["--wake-after-train"]).wakeAfterTrain).toBe(true);
		expect(() => parseTriggerCliArgs(["--wake-after-train", "--dry-run"])).toThrow();
		const refresh = vi.fn(async () => null);
		const dry = await trigger({
			...input,
			dryRun: true,
			stateRootDirectory: createTempStateDir(),
			idleDispatchPolicy: { minimumEffectiveCommits: 12 },
			deps: {
				...input.deps,
				refreshAfterTrain: refresh,
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
			},
		});
		expect(dry.dispatchEligibility?.appliedPolicy.minimumEffectiveCommits).toBe(12);
		expect(refresh).not.toHaveBeenCalled();
		repo.runGit(["config", "--local", "--add", key, "false"]);
		expect(await buildTrainStatusDispatchReadiness(input)).toMatchObject({ dedicated: false, maxConcurrentRuns: 2 });
	});

	it("专机已建基线时，一个普通提交不会绕过合批门槛", async () => {
		const repo = createIsolatedGitTestWorkspaceFixture().createNonBareRepository({
			repositoryDirectoryName: "dedicated-batching",
			initialBranchName: "main",
		});
		repo.runGit(["config", "--local", "kanban.mainlineTestTrain.dedicated", "true"]);
		const commit = (value: number) => {
			writeFileSync(join(repo.repositoryPath, "example.ts"), `export const value = ${value};\n`);
			return repo.commitAllRepositoryFilesAtDate({
				message: `value ${value}`,
				authorAndCommitterIsoDate: "2026-12-19T00:00:00Z",
			});
		};
		const watermark = makeWatermark(commit(1), repo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim());
		commit(2);
		const input = { repositoryPath: repo.repositoryPath, baseRef: "main" };
		const status = await buildTrainStatusDispatchReadiness({
			...input,
			environmentKeySha256: ENV_KEY_1,
			watermark,
			latestRun: null,
		});
		expect(status).toMatchObject({
			dedicated: true,
			maxConcurrentRuns: 1,
			wouldDispatchNow: false,
			delta: { effectiveCommitCount: 1 },
		});
		const dry = await trigger({
			...input,
			stateRootDirectory: createTempStateDir(),
			dryRun: true,
			deps: {
				...FORBID_REAL_CLI_DEPS,
				readRuntimeEnvironment: () => ({
					platformKey: watermark.platformKey,
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => watermark,
				readLatestRun: async () => null,
			},
		});
		expect(dry.dispatchEligibility).toMatchObject({
			eligible: false,
			deltaEvaluationReason: "insufficient_effective_commits",
		});
	});

	it.each([true, false])("专机完车立即刷新，连续三趟交接待办，刷新失败保留已验证结果（成功 %s）", async (success) => {
		const targets = [COMMIT_A, COMMIT_B, COMMIT_C, "4".repeat(40)];
		const executed: string[] = [];
		let current = COMMIT_A;
		const refresh = vi.fn(async () => {
			if (success) current = targets[executed.length] ?? current;
			return success ? null : { message: "offline", blocked: true };
		});
		const stateRootDirectory = createTempStateDir();
		const start = () =>
			runDebouncedMainlineTestTrainTrigger({
				repositoryPath: process.cwd(),
				baseRef: "main",
				dedicated: true,
				stateRootDirectory,
				deps: {
					now: () => 100_000,
					sleep: async () => {
						throw new Error("专机不应防抖等待");
					},
					readBaseSnapshot: () => ({ commitSha: current, treeOid: TREE_A }),
					readRuntimeEnvironment: () => ({
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => null,
					readLatestRun: async () => null,
					refreshAfterTrain: refresh,
					executeTrain: async () => {
						executed.push(current);
						return makeTrainOutput("passed", current, TREE_A, `pass-${executed.length}`);
					},
				},
			});
		const result = await start();
		expect(executed).toEqual(success ? targets.slice(0, 3) : [COMMIT_A]);
		expect(refresh).toHaveBeenCalledTimes(executed.length);
		if (success) {
			expect(result).toMatchObject({ requestImmediateFollowup: true, outcome: "deferred_pending_followup" });
			expect(await start()).toMatchObject({ runsExecuted: 1, outcome: "completed_passed" });
			expect(executed).toEqual(targets);
		} else expect(result).toMatchObject({ refreshWarning: "offline", outcome: "completed_passed" });
	});

	it("专机离线时保留在途多次更新的最新快照，已绿目标不重复运行", async () => {
		let current = COMMIT_A;
		const executed: string[] = [];
		let watermark: PlatformGreenWatermark | null = null;
		const options: DebouncedTrainTriggerOptions = {
			repositoryPath: process.cwd(),
			baseRef: "main",
			dedicated: true,
			stateRootDirectory: createTempStateDir(),
			deps: {
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readBaseSnapshot: () => ({ commitSha: current, treeOid: current === COMMIT_A ? TREE_A : TREE_B }),
				readWatermark: async () => watermark,
				readLatestRun: async () => null,
				refreshAfterTrain: async () =>
					current === COMMIT_C && executed.length === 1 ? { message: "offline", blocked: true } : null,
				executeTrain: async () => {
					const target = current;
					executed.push(target);
					const tree = target === COMMIT_A ? TREE_A : TREE_B;
					watermark = makeWatermark(target, tree);
					if (target === COMMIT_A) {
						current = COMMIT_B;
						await Promise.resolve();
						current = COMMIT_C;
					}
					return makeTrainOutput("passed", target, tree, "done");
				},
			},
		};
		expect(await runDebouncedMainlineTestTrainTrigger(options)).toMatchObject({
			runsExecuted: 1,
			lastRunId: "done",
			outcome: "deferred_pending_followup",
			refreshWarning: "offline",
		});
		expect(executed).toEqual([COMMIT_A]);
		expect(await runDebouncedMainlineTestTrainTrigger(options)).toMatchObject({
			runsExecuted: 1,
			outcome: "completed_passed",
		});
		expect(await runDebouncedMainlineTestTrainTrigger(options)).toMatchObject({
			runsExecuted: 0,
			outcome: "already_green",
		});
		expect(executed).toEqual([COMMIT_A, COMMIT_C]);
	});

	it("运行期间 main 持续前移触发自动跟进并受 maxConsecutiveRuns 封顶，同时正确记录/解决隔离告警", async () => {
		const stateDir = createTempStateDir();
		const commits = [COMMIT_A, COMMIT_B, COMMIT_C];
		let commitIndex = 0;
		let latestWatermark: PlatformGreenWatermark | null = null;

		const failThenPass = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			followupDebounceSeconds: 0,
			maxConsecutiveRuns: 2,
			deps: {
				now: () => 100_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: commits[commitIndex] ?? COMMIT_C, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => latestWatermark,
				readLatestRun: async () => null,
				...FORBID_REAL_CLI_DEPS,
				executeTrain: async () => {
					const runSha = commits[commitIndex] ?? COMMIT_C;
					commitIndex += 1;
					if (commitIndex === 1) {
						return makeTrainOutput("failed", runSha, TREE_A, "run-fail-1", {
							failingTestFiles: ["test/runtime/broken.test.ts"],
							triageReportPath: join(stateDir, "triage-fail-1.json"),
							remediationAction: "dispatch_to_active_task",
						});
					}
					latestWatermark = makeWatermark(runSha, TREE_A, ENV_KEY_1, `run-pass-${commitIndex}`);
					return makeTrainOutput("passed", runSha, TREE_A, `run-pass-${commitIndex}`);
				},
			},
		});

		expect(failThenPass.outcome).toBe("deferred_pending_followup");
		expect(failThenPass.runsExecuted).toBe(2);
		expect(failThenPass.alertPath).toBeTruthy();
		if (failThenPass.alertPath) {
			const alert = JSON.parse(readFileSync(failThenPass.alertPath, "utf8")) as MainlineTrainAlertRecord;
			expect(alert.status).toBe("resolved");
			expect(alert.triageReportPath).toBe(join(stateDir, "triage-fail-1.json"));
			expect(alert.remediationAction).toBe("dispatch_to_active_task");
			expect(alert.resolvedByRunId).toBe("run-pass-2");
		}
	});

	it("launchd 只派生一次，Node 重启保留 worker 身份，列车和派修进程不继承", () => {
		const args = parseTriggerCliArgs(["--reason", "launchd-watchpaths"]);
		const first = buildEnvWithPreferredNodeBin(process.execPath, {}, shouldDetachTrainTrigger(args, false));
		expect(first.KANBAN_TRAIN_TRIGGER_WORKER).toBe("1");
		const reexec = buildEnvWithPreferredNodeBin(process.execPath, first, true);
		expect(reexec.KANBAN_TRAIN_TRIGGER_WORKER).toBe("1");
		expect(shouldDetachTrainTrigger(args, reexec.KANBAN_TRAIN_TRIGGER_WORKER === "1")).toBe(false);
		expect(shouldDetachTrainTrigger({ ...args, detached: true }, true)).toBe(false);
		expect(shouldDetachTrainTrigger({ ...args, dryRun: true }, false)).toBe(false);
		expect(buildEnvWithPreferredNodeBin(process.execPath, reexec)).not.toHaveProperty("KANBAN_TRAIN_TRIGGER_WORKER");
	});
	it("launchd worker 入口消费内部标志，不污染根测试收据与后代进程", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const { repositoryPath, commitAllRepositoryFilesAtDate } = fixture.createNonBareRepository({
			repositoryDirectoryName: "worker",
		});
		writeFileSync(join(repositoryPath, "package.json"), "{}");
		commitAllRepositoryFilesAtDate({ message: "worker fixture", authorAndCommitterIsoDate: "2026-12-19T00:00:00Z" });
		const env = fixture.createIsolatedChildProcessEnvironment(
			{
				KANBAN_TRAIN_TRIGGER_WORKER: "1",
				KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR: join(fixture.fixtureRootDirectoryPath, "train-state"),
			},
			{ independentPtyHostLaunchIsExcluded: true },
		);
		const gate = (worker: string) =>
			evaluateSharedValidationReceiptSafetyGate({
				repositoryPath,
				suiteScope: "root-tests",
				env: { KANBAN_TRAIN_TRIGGER_WORKER: worker },
			});
		expect(gate("1")).toMatchObject({ allowed: false, reason: "opt_in_env:KANBAN_TRAIN_TRIGGER_WORKER" });
		// 只观察真实 CLI 子进程退出时的单个标志，不修改 Vitest 进程的环境，也不执行列车。
		const observer = join(fixture.fixtureRootDirectoryPath, "observe.mjs");
		const marker = join(fixture.fixtureRootDirectoryPath, "worker.txt");
		writeFileSync(
			observer,
			`import {writeFileSync} from "node:fs";process.once("exit",()=>writeFileSync(${JSON.stringify(marker)}, process.env.KANBAN_TRAIN_TRIGGER_WORKER ?? ""));`,
		);
		const output = spawnSync(
			process.execPath,
			[
				"--import",
				join(process.cwd(), "node_modules/tsx/dist/loader.mjs"),
				"--import",
				observer,
				join(process.cwd(), "scripts/trigger-mainline-test-train-debounced.ts"),
				"--dry-run",
				"--reason",
				"launchd-watchpaths",
			],
			{ cwd: repositoryPath, env, encoding: "utf8", timeout: 30000, stdio: "pipe" },
		);
		if (isRvfReviewerSession(env)) {
			expect(output.status).toBe(2);
			expect(output.stderr).toContain("KANBAN_RVF_REVIEWER_SESSION=1");
		} else {
			expect(output.status, output.stderr).toBe(0);
			expect(JSON.parse(output.stdout)).toMatchObject({ outcome: "dry_run_would_schedule" });
		}
		const observed = readFileSync(marker, "utf8");
		expect(observed).toBe("");
		expect(gate(observed).allowed).toBe(true);
	}, 40000);
	it("launchd plist 渲染与 CLI 参数严格解析均符合契约", () => {
		const xml = renderMainlineTrainLaunchdPlistXml({
			label: "com.realmx1.cline-kanban-mainline-test-train",
			nodeExecutablePath: "/Users/realmx/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin/node",
			mainRepositoryRoot: "/Users/realmx/Documents/GitHub/cline-kanban",
			gitCommonDirectory: "/Users/realmx/Documents/GitHub/cline-kanban/.git",
			baseRef: "main",
			userHome: "/Users/realmx",
			stdoutLogPath: "/tmp/stdout.log",
			stderrLogPath: "/tmp/stderr.log",
			startIntervalSeconds: 600,
			throttleIntervalSeconds: 15,
			nice: 10,
		});

		expect(xml).toContain("scripts/launch-mainline-test-train.mjs</string>");
		expect(xml).toContain("<string>trigger</string>");
		expect(xml).not.toContain("<string>tsx</string>");
		expect(xml).toContain("<key>WorkingDirectory</key>");
		expect(xml).toContain(
			"<string>/Users/realmx/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin:/Users/realmx/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>",
		);
		expect(xml).toContain("/Users/realmx/Documents/GitHub/cline-kanban/.git/packed-refs");
		expect(xml).toContain("<key>StartInterval</key>\n\t<integer>600</integer>");
		expect(xml).toContain("<key>ProcessType</key>\n\t<string>Standard</string>");
		expect(xml).toContain("<key>Nice</key>\n\t<integer>10</integer>");
		expect(xml).not.toContain("<string>Background</string>");
		expect(xml).not.toContain("<key>LowPriorityIO</key>");

		expect(
			parseTriggerCliArgs(["--node-executable=/opt/node22/bin/node", "--force-rerun-failed"]).nodeExecutablePath,
		).toBe("/opt/node22/bin/node");
		expect(() => parseTriggerCliArgs(["--unknown-flag"])).toThrow(/未知或不支持的参数/u);
		expect(() => parseTriggerCliArgs(["--debounce-seconds="])).toThrow(/非负数字/u);
		expect(() => parseTriggerCliArgs(["--max-debounce-seconds=   "])).toThrow(/非负数字/u);
		expect(() => parseTriggerCliArgs(["--debounce-seconds", "   "])).toThrow(/缺少必填值/u);
		expect(() => parseTriggerCliArgs(["--base-ref", "   "])).toThrow(/缺少必填值/u);
		expect(
			parseLaunchdCliArgs(["render", "--start-interval=900", "--node-executable=/opt/node22/bin/node"])
				.startIntervalSeconds,
		).toBe(900);
		expect(() => parseLaunchdCliArgs(["bogus-action"])).toThrow(/未知子命令/u);

		// buildEnvWithPreferredNodeBin 不重复拼接已在 PATH 队首的 binDir
		const firstEnv = buildEnvWithPreferredNodeBin("/opt/node22/bin/node", {
			PATH: "/usr/bin:/bin",
		});
		expect(firstEnv.PATH).toBe("/opt/node22/bin:/usr/bin:/bin");
		const secondEnv = buildEnvWithPreferredNodeBin("/opt/node22/bin/node", firstEnv);
		expect(secondEnv.PATH).toBe("/opt/node22/bin:/usr/bin:/bin");
	});

	it("F2: 手动 train:run 将同提交 C1 或新提交 C2 变绿后自动关闭陈旧 open 告警并返回 already_green", async () => {
		const stateDir = createTempStateDir();
		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		// 1) 先失败一次，落盘 open 告警
		const failedRun = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				now: () => 1_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				...FORBID_REAL_CLI_DEPS,
				executeTrain: async () => makeTrainOutput("failed", COMMIT_A, TREE_A, "run-fail-c1"),
			},
		});
		expect(failedRun.outcome).toBe("completed_failed");

		// dryRun=true 时返回 already_green，但不改写告警文件
		const manualPassedRunC1 = makeTrainOutput("passed", COMMIT_A, TREE_A, "run-manual-c1-green").result;
		const dryRunGreen = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			dryRun: true,
			deps: {
				now: () => 2_000,
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1, "run-manual-c1-green"),
				readLatestRun: async () => ("runRecord" in manualPassedRunC1 ? manualPassedRunC1.runRecord : null),
				verifyWebReceiptEnvironmentMatches: () => true,
			},
		});
		expect(dryRunGreen.outcome).toBe("already_green");
		expect((JSON.parse(readFileSync(paths.alertFilePath, "utf8")) as MainlineTrainAlertRecord).status).toBe("open");

		// 2) 非 dryRun 触发：同提交 C1 已被手动 train:run 跑绿 -> 自动关闭陈旧 open 告警并返回 already_green
		let unexpectedCalls = 0;
		const greenSameCommit = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			deps: {
				now: () => 3_000,
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1, "run-manual-c1-green"),
				readLatestRun: async () => ("runRecord" in manualPassedRunC1 ? manualPassedRunC1.runRecord : null),
				verifyWebReceiptEnvironmentMatches: () => true,
				executeTrain: async () => {
					unexpectedCalls += 1;
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "unexpected");
				},
			},
		});
		expect(greenSameCommit.outcome).toBe("already_green");
		expect(greenSameCommit.runsExecuted).toBe(0);
		expect(greenSameCommit.lastRunId).toBe("run-manual-c1-green");
		expect(unexpectedCalls).toBe(0);
		const resolvedAlertC1 = JSON.parse(readFileSync(paths.alertFilePath, "utf8")) as MainlineTrainAlertRecord;
		expect(resolvedAlertC1.status).toBe("resolved");
		expect(resolvedAlertC1.resolvedByRunId).toBe("run-manual-c1-green");

		// 3) 陈旧 open 告警停留在 C1，而手动 train:run 已把新提交 C2 跑绿 -> 同样自动关闭告警并返回 already_green
		await writeJsonAtomically(paths.alertFilePath, {
			...resolvedAlertC1,
			status: "open",
			resolvedByRunId: null,
		} satisfies MainlineTrainAlertRecord);
		const manualPassedRunC2 = makeTrainOutput("passed", COMMIT_B, TREE_B, "run-manual-c2-green").result;
		const greenNewCommit = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			deps: {
				now: () => 4_000,
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => makeWatermark(COMMIT_B, TREE_B, ENV_KEY_1, "run-manual-c2-green"),
				readLatestRun: async () => ("runRecord" in manualPassedRunC2 ? manualPassedRunC2.runRecord : null),
				verifyWebReceiptEnvironmentMatches: () => true,
				executeTrain: async () => {
					unexpectedCalls += 1;
					return makeTrainOutput("passed", COMMIT_B, TREE_B, "unexpected");
				},
			},
		});
		expect(greenNewCommit.outcome).toBe("already_green");
		expect(unexpectedCalls).toBe(0);
		const resolvedAlertC2 = JSON.parse(readFileSync(paths.alertFilePath, "utf8")) as MainlineTrainAlertRecord;
		expect(resolvedAlertC2.status).toBe("resolved");
		expect(resolvedAlertC2.resolvedByRunId).toBe("run-manual-c2-green");
	});

	it("F2: webEnvironmentKeySha256 变化时即使 root 环境与提交未变也绕过 already_failed_recorded 重新运行列车", async () => {
		const stateDir = createTempStateDir();
		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		const failedOutput = makeTrainOutput("failed", COMMIT_A, TREE_A, "run-web-broken-1");
		const failedRecord = "runRecord" in failedOutput.result ? failedOutput.result.runRecord : null;
		let trainCalls = 0;

		const firstFail = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				now: () => 1_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () => {
					trainCalls += 1;
					return failedOutput;
				},
				...FORBID_REAL_CLI_DEPS,
			},
		});
		expect(firstFail.outcome).toBe("completed_failed");
		const persistedAlert = JSON.parse(readFileSync(paths.alertFilePath, "utf8")) as MainlineTrainAlertRecord;
		expect(persistedAlert.webEnvironmentKeySha256).toBe(WEB_ENV_KEY_1);

		// 相同 webEnvironmentKeySha256 -> 短路 already_failed_recorded
		const sameWebEnv = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_1,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => failedRecord,
			},
		});
		expect(sameWebEnv.outcome).toBe("already_failed_recorded");
		expect(trainCalls).toBe(1);

		// web-ui 依赖修复后 webEnvironmentKeySha256 变为 WEB_ENV_KEY_2 -> 绕过去重并重跑通过
		const repairedWebEnv = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			deps: {
				now: () => 2_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: WEB_ENV_KEY_2,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => failedRecord,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-web-repaired-pass");
				},
			},
		});
		expect(repairedWebEnv.outcome).toBe("completed_passed");
		expect(trainCalls).toBe(2);
	});

	it("F6: 合并到活跃协调器的 --force-rerun-failed 持久化 forceRerunRequested，防抖期与运行中到达均不被吞掉", async () => {
		const stateDir = createTempStateDir();
		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		let virtualNow = 10_000;
		let locked = false;
		let trainCalls = 0;
		let injectedDuringDebounce = false;
		let injectedMidRun = false;

		const sharedAcquireLock = async () => {
			if (locked) return { acquired: false as const };
			locked = true;
			return {
				acquired: true as const,
				release: async () => {
					locked = false;
				},
			};
		};

		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 30,
			followupDebounceSeconds: 0,
			pollIntervalMs: 30_000,
			deps: {
				now: () => virtualNow,
				sleep: async (ms) => {
					virtualNow += ms;
					if (!injectedDuringDebounce) {
						injectedDuringDebounce = true;
						// 防抖期间同一提交出现历史失败告警，随后用户发来 --force-rerun-failed 并被合并进活跃协调器
						await writeJsonAtomically(paths.alertFilePath, {
							schemaVersion: 1,
							status: "open",
							baseRef: "main",
							platformKey: "darwin-arm64-node22",
							runId: "run-prior-fail",
							targetCommitSha: COMMIT_A,
							targetTreeOid: TREE_A,
							environmentKeySha256: ENV_KEY_1,
							webEnvironmentKeySha256: null,
							failingTestFiles: ["test/runtime/flaky.test.ts"],
							triageReportPath: null,
							remediationAction: null,
							remediationReason: null,
							updatedAtIso: "2026-12-13T05:00:00.000Z",
							resolvedByRunId: null,
						} satisfies MainlineTrainAlertRecord);

						const coalesced = await runDebouncedMainlineTestTrainTrigger({
							repositoryPath: process.cwd(),
							baseRef: "main",
							stateRootDirectory: stateDir,
							debounceSeconds: 0,
							forceRerunFailed: true,
							deps: {
								now: () => virtualNow,
								readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
								readRuntimeEnvironment: () => ({
									platformKey: "darwin-arm64-node22",
									environmentKeySha256: ENV_KEY_1,
									webEnvironmentKeySha256: null,
								}),
								readWatermark: async () => null,
								readLatestRun: async () => null,
								acquireCoordinatorLock: sharedAcquireLock,
							},
						});
						expect(coalesced.outcome).toBe("coalesced_into_active_coordinator");
						const stateMidDebounce = JSON.parse(
							readFileSync(paths.stateFilePath, "utf8"),
						) as DebouncedTriggerState;
						expect(stateMidDebounce.forceRerunRequested).toBe(true);
					}
				},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: sharedAcquireLock,
				executeTrain: async () => {
					trainCalls += 1;
					if (trainCalls === 1) {
						// 第 1 次执行中又到达新的 --force-rerun-failed，消费完 gen2 时不得擦除 gen3 的标记
						if (!injectedMidRun) {
							injectedMidRun = true;
							const midRunCoalesced = await runDebouncedMainlineTestTrainTrigger({
								repositoryPath: process.cwd(),
								baseRef: "main",
								stateRootDirectory: stateDir,
								debounceSeconds: 0,
								forceRerunFailed: true,
								deps: {
									now: () => virtualNow,
									readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
									readRuntimeEnvironment: () => ({
										platformKey: "darwin-arm64-node22",
										environmentKeySha256: ENV_KEY_1,
										webEnvironmentKeySha256: null,
									}),
									readWatermark: async () => null,
									readLatestRun: async () => null,
									acquireCoordinatorLock: sharedAcquireLock,
								},
							});
							expect(midRunCoalesced.outcome).toBe("coalesced_into_active_coordinator");
						}
						return makeTrainOutput("failed", COMMIT_A, TREE_A, "run-force-1-still-red");
					}
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-force-2-green");
				},
				...FORBID_REAL_CLI_DEPS,
			},
		});

		expect(result.outcome).toBe("completed_passed");
		expect(trainCalls).toBe(2);
		const finalState = JSON.parse(readFileSync(paths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(finalState.requestGeneration).toBe(3);
		expect(finalState.lastConsumedGeneration).toBe(3);
		expect(finalState.forceRerunRequested).toBe(false);
	});

	it("F9: 释锁后复检触发 maxConsecutiveRuns 封顶时持久化未消费的后续代次", async () => {
		const stateDir = createTempStateDir();
		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		let currentCommit = COMMIT_A;
		let currentTree = TREE_A;

		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			followupDebounceSeconds: 15,
			maxConsecutiveRuns: 1,
			deps: {
				now: () => 50_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: currentCommit, treeOid: currentTree }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => ({
					acquired: true as const,
					release: async () => {
						// 释锁瞬间 main 前移到 COMMIT_B，未有外部 trigger 递增 requestGeneration
						currentCommit = COMMIT_B;
						currentTree = TREE_B;
					},
				}),
				executeTrain: async () => makeTrainOutput("passed", COMMIT_A, TREE_A, "run-cap-1"),
			},
		});

		expect(result.outcome).toBe("deferred_pending_followup");
		expect(result.runsExecuted).toBe(1);
		const persistedState = JSON.parse(readFileSync(paths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(persistedState.requestGeneration).toBe(2);
		expect(persistedState.lastConsumedGeneration).toBe(1);
		expect(persistedState.lastConsumedGeneration).toBeLessThan(persistedState.requestGeneration);
		expect(persistedState.observedBaseSha).toBe(COMMIT_B);
	});

	it("F10: 释锁后遇到同提交已绿/已失败的冗余触发会推进 lastConsumedGeneration，使下一波获得全新防抖窗口", async () => {
		// 1) 已绿分支
		const stateDirGreen = createTempStateDir();
		const gitCommonDirectory = resolveGitCommonDirectory(process.cwd());
		const greenPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDirGreen,
		});

		let watermarkGreen: PlatformGreenWatermark | null = null;
		const greenResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDirGreen,
			debounceSeconds: 0,
			deps: {
				now: () => 10_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => watermarkGreen,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => ({
					acquired: true as const,
					release: async () => {
						const cur = JSON.parse(readFileSync(greenPaths.stateFilePath, "utf8")) as DebouncedTriggerState;
						await writeJsonAtomically(greenPaths.stateFilePath, {
							...cur,
							requestGeneration: cur.requestGeneration + 1,
							observedBaseSha: COMMIT_A,
							firstRequestedAtMs: 10_000,
							lastRequestedAtMs: 10_000,
							debounceUntilMs: 10_000,
							forceRerunRequested: true,
						} satisfies DebouncedTriggerState);
					},
				}),
				executeTrain: async () => {
					watermarkGreen = makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1, "run-green-unlock-1");
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-green-unlock-1");
				},
			},
		});
		expect(greenResult.outcome).toBe("completed_passed");
		const greenStateAfterUnlock = JSON.parse(readFileSync(greenPaths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(greenStateAfterUnlock.requestGeneration).toBe(2);
		expect(greenStateAfterUnlock.lastConsumedGeneration).toBe(2);
		expect(greenStateAfterUnlock.forceRerunRequested).toBe(false);

		// 下一波在 500_000 到达 -> firstRequestedAtMs 应是全新的 500_000，而非旧波次的 10_000
		const nextWave = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDirGreen,
			debounceSeconds: 90,
			maxDebounceSeconds: 300,
			deps: {
				now: () => 500_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => watermarkGreen,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => ({ acquired: false as const }),
			},
		});
		expect(nextWave.outcome).toBe("coalesced_into_active_coordinator");
		const nextWaveState = JSON.parse(readFileSync(greenPaths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(nextWaveState.firstRequestedAtMs).toBe(500_000);
		expect(nextWaveState.debounceUntilMs).toBe(590_000);

		// 2) 已失败分支
		const stateDirFailed = createTempStateDir();
		const failedPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDirFailed,
		});

		const failedResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDirFailed,
			debounceSeconds: 0,
			deps: {
				now: () => 20_000,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => ({
					acquired: true as const,
					release: async () => {
						const cur = JSON.parse(readFileSync(failedPaths.stateFilePath, "utf8")) as DebouncedTriggerState;
						await writeJsonAtomically(failedPaths.stateFilePath, {
							...cur,
							requestGeneration: cur.requestGeneration + 1,
							observedBaseSha: COMMIT_A,
							debounceUntilMs: 20_000,
							forceRerunRequested: false,
						} satisfies DebouncedTriggerState);
					},
				}),
				...FORBID_REAL_CLI_DEPS,
				executeTrain: async () => makeTrainOutput("failed", COMMIT_A, TREE_A, "run-failed-unlock-1"),
			},
		});
		expect(failedResult.outcome).toBe("completed_failed");
		const failedStateAfterUnlock = JSON.parse(
			readFileSync(failedPaths.stateFilePath, "utf8"),
		) as DebouncedTriggerState;
		expect(failedStateAfterUnlock.requestGeneration).toBe(2);
		expect(failedStateAfterUnlock.lastConsumedGeneration).toBe(2);
	});

	it("F11: 防抖等待期间依赖环境发生变化时，运行前复检重算 runtimeEnv 不误用旧绿水位跳过", async () => {
		const stateDir = createTempStateDir();
		let virtualNow = 1_000;
		let currentEnvKey = ENV_KEY_1;
		let currentWatermark: PlatformGreenWatermark | null = null;
		let trainCalls = 0;

		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 30,
			pollIntervalMs: 30_000,
			deps: {
				now: () => virtualNow,
				sleep: async (ms) => {
					virtualNow += ms;
					// 防抖期间：旧环境 ENV_KEY_1 写入了绿水位，同时宿主依赖升级为 ENV_KEY_2
					currentWatermark = makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1, "run-old-env-green");
					currentEnvKey = ENV_KEY_2;
				},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: currentEnvKey,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => currentWatermark,
				readLatestRun: async () => null,
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-new-env-green");
				},
			},
		});

		expect(result.outcome).toBe("completed_passed");
		expect(trainCalls).toBe(1);
		expect(result.lastRunId).toBe("run-new-env-green");
	});

	it("F4: doesLaunchdPlistMatchTarget 精确校验目标仓库根与 baseRef，拒绝仓库或分支不匹配", () => {
		const xml = renderMainlineTrainLaunchdPlistXml({
			label: "com.realmx1.cline-kanban-mainline-test-train",
			nodeExecutablePath: "/Users/realmx/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin/node",
			mainRepositoryRoot: "/Users/realmx/Documents/GitHub/cline-kanban",
			gitCommonDirectory: "/Users/realmx/Documents/GitHub/cline-kanban/.git",
			baseRef: "main",
			userHome: "/Users/realmx",
			stdoutLogPath: "/tmp/stdout.log",
			stderrLogPath: "/tmp/stderr.log",
			startIntervalSeconds: 600,
			throttleIntervalSeconds: 15,
			nice: 10,
		});

		expect(xml).toContain(
			"<string>/Users/realmx/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin:/Users/realmx/.local/bin:/opt/homebrew/bin:",
		);
		expect(
			doesLaunchdPlistMatchTarget(xml, {
				expectedMainRepositoryRoot: "/Users/realmx/Documents/GitHub/cline-kanban",
				expectedBaseRef: "main",
			}),
		).toBe(true);
		expect(
			doesLaunchdPlistMatchTarget(xml, {
				expectedMainRepositoryRoot: "/Users/realmx/Documents/GitHub/other-repo",
				expectedBaseRef: "main",
			}),
		).toBe(false);
		expect(
			doesLaunchdPlistMatchTarget(xml, {
				expectedMainRepositoryRoot: "/Users/realmx/Documents/GitHub/cline-kanban",
				expectedBaseRef: "release",
			}),
		).toBe(false);

		// 支持 XML 实体解码与 --base-ref=<value> 写法
		const xmlWithEqualsAndEntities = renderMainlineTrainLaunchdPlistXml({
			label: "com.realmx1.cline-kanban-mainline-test-train",
			nodeExecutablePath: "/opt/node22/bin/node",
			mainRepositoryRoot: "/Users/realmx/R&D/cline-kanban",
			gitCommonDirectory: "/Users/realmx/R&D/cline-kanban/.git",
			baseRef: "release/v1",
			userHome: "/Users/realmx",
			stdoutLogPath: "/tmp/stdout.log",
			stderrLogPath: "/tmp/stderr.log",
			startIntervalSeconds: 600,
			throttleIntervalSeconds: 15,
			nice: 10,
		}).replace(
			"<string>--base-ref</string>\n\t\t<string>release/v1</string>",
			"<string>--base-ref=release/v1</string>",
		);
		expect(
			doesLaunchdPlistMatchTarget(xmlWithEqualsAndEntities, {
				expectedMainRepositoryRoot: "/Users/realmx/R&D/cline-kanban",
				expectedBaseRef: "release/v1",
			}),
		).toBe(true);
		expect(
			doesLaunchdPlistMatchTarget(xmlWithEqualsAndEntities, {
				expectedMainRepositoryRoot: "/Users/realmx/R&D/cline-kanban",
				expectedBaseRef: "main",
			}),
		).toBe(false);
	});

	it("旧格式 latest-alert 100% 向下兼容，且 train:status 的 latestAlert 摘要正确暴露失败数与派单回执", async () => {
		const stateDir = createTempStateDir();
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		// 1) 历史无 remediationDispatch 字段的旧 latest-alert 文件可正常解析
		const legacyAlertPayload = {
			schemaVersion: 1,
			status: "open",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			runId: "run-legacy-01",
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			environmentKeySha256: ENV_KEY_1,
			webEnvironmentKeySha256: null,
			failingTestFiles: ["test/runtime/a.test.ts", "test/runtime/b.test.ts"],
			triageReportPath: "/isolated/triage-legacy.json",
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "legacy reason",
			updatedAtIso: "2026-12-13T05:00:00.000Z",
			resolvedByRunId: null,
		};
		const parsedLegacy = mainlineTrainAlertRecordSchema.parse(legacyAlertPayload);
		expect(parsedLegacy.remediationDispatch).toBeUndefined();
		await writeJsonAtomically(paths.alertFilePath, legacyAlertPayload);
		const readBack = await readMainlineTrainAlertRecord(paths.alertFilePath);
		expect(readBack).toEqual(parsedLegacy);

		// 2) train:status 的 buildTrainStatusLatestAlertSummary
		expect(buildTrainStatusLatestAlertSummary(null, paths.alertFilePath)).toBeNull();
		const summaryWithoutDispatch = buildTrainStatusLatestAlertSummary(readBack, paths.alertFilePath);
		expect(summaryWithoutDispatch).toEqual({
			alertFilePath: paths.alertFilePath,
			status: "open",
			runId: "run-legacy-01",
			targetCommitSha: COMMIT_A,
			failingTestFilesCount: 2,
			failingTestFiles: ["test/runtime/a.test.ts", "test/runtime/b.test.ts"],
			triageReportPath: "/isolated/triage-legacy.json",
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "legacy reason",
			remediationDispatch: null,
			updatedAtIso: "2026-12-13T05:00:00.000Z",
			resolvedByRunId: null,
		});
	});

	it("列车失败写入 open 告警并在释锁后自动派单落盘；策略关闭记 skipped_disabled；调度异常不破坏列车状态落盘", async () => {
		// 1) 正常失败 -> 释锁后执行自动处置并原子写回 latest-alert
		const stateDir = createTempStateDir();
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});
		let coordinatorLocked = false;
		let coordinatorLockedDuringDispatch: boolean | null = null;
		let dispatchCalls = 0;

		const failedWithDispatch = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: {
				enabled: true,
				autoStartMonitorFixTask: true,
				monitorFixTaskStartInPlanMode: false,
				maxRetryAttempts: 3,
				retryCooldownMinutes: 15,
			},
			deps: {
				now: () => Date.parse("2026-12-14T07:00:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => {
					coordinatorLocked = true;
					return {
						acquired: true,
						release: async () => {
							coordinatorLocked = false;
						},
					};
				},
				executeTrain: async () =>
					makeTrainOutput("failed", COMMIT_A, TREE_A, "run-dispatch-ok", {
						failingTestFiles: ["test/runtime/broken.test.ts"],
						triageReportPath: "/isolated/triage-ok.json",
						remediationAction: "dispatch_back_to_active_task",
					}),
				dispatchAlertRemediation: async ({ alert }) => {
					dispatchCalls += 1;
					coordinatorLockedDuringDispatch = coordinatorLocked;
					return {
						status: "dispatched",
						action: "dispatch_back_to_active_task",
						idempotencyKey: `mainline-train-regression-${alert.runId}-task-99`,
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T07:00:00.000Z",
						dispatchedAtIso: "2026-12-14T07:00:00.000Z",
						targetTaskId: "task-99",
						errorSummary: null,
						reason: "mock dispatched",
					};
				},
			},
		});

		expect(failedWithDispatch.outcome).toBe("completed_failed");
		expect(dispatchCalls).toBe(1);
		expect(coordinatorLockedDuringDispatch).toBe(false);
		expect(failedWithDispatch.remediationDispatch?.status).toBe("dispatched");
		const persistedAlert = await readMainlineTrainAlertRecord(paths.alertFilePath);
		expect(persistedAlert?.remediationDispatch?.status).toBe("dispatched");
		expect(persistedAlert?.remediationDispatch?.targetTaskId).toBe("task-99");

		// 2) 策略禁用 -> 记 skipped_disabled 且不调用 dispatchAlertRemediation
		const disabledStateDir = createTempStateDir();
		const disabledPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: disabledStateDir,
		});
		let disabledDispatchCalls = 0;
		const disabledResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: disabledStateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: false },
			deps: {
				now: () => Date.parse("2026-12-14T07:05:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () =>
					makeTrainOutput("failed", COMMIT_A, TREE_A, "run-disabled", {
						failingTestFiles: ["test/runtime/broken.test.ts"],
						triageReportPath: "/isolated/triage-disabled.json",
						remediationAction: "auto_fix_in_isolated_worktree",
					}),
				dispatchAlertRemediation: async () => {
					disabledDispatchCalls += 1;
					throw new Error("should not be called when disabled");
				},
			},
		});
		expect(disabledResult.outcome).toBe("completed_failed");
		expect(disabledDispatchCalls).toBe(0);
		const disabledAlert = await readMainlineTrainAlertRecord(disabledPaths.alertFilePath);
		expect(disabledAlert?.remediationDispatch?.status).toBe("skipped_disabled");

		// 3) 调度器抛出未预期异常 -> 仍 fail-closed 落盘 failed，且 trigger-state 与锁释放不受影响
		const errorStateDir = createTempStateDir();
		const errorPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: errorStateDir,
		});
		const throwingResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: errorStateDir,
			debounceSeconds: 0,
			deps: {
				now: () => Date.parse("2026-12-14T07:10:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () =>
					makeTrainOutput("failed", COMMIT_A, TREE_A, "run-dispatch-throws", {
						failingTestFiles: ["test/runtime/broken.test.ts"],
						triageReportPath: "/isolated/triage-throws.json",
						remediationAction: "auto_fix_in_isolated_worktree",
					}),
				dispatchAlertRemediation: async () => {
					throw new Error("simulated unexpected crash");
				},
			},
		});
		expect(throwingResult.outcome).toBe("completed_failed");
		expect(throwingResult.remediationDispatch?.status).toBe("failed");
		expect(throwingResult.remediationDispatch?.errorSummary).toContain("simulated unexpected crash");
		const throwingAlert = await readMainlineTrainAlertRecord(errorPaths.alertFilePath);
		expect(throwingAlert?.remediationDispatch?.status).toBe("failed");
		const persistedState = JSON.parse(readFileSync(errorPaths.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(persistedState.lastConsumedGeneration).toBe(persistedState.requestGeneration);
	});

	it("already_failed_recorded：终态零锁短路；failed 告警在冷却期后有界轻量补派且达上限停止，补派遇解警绝不覆写", async () => {
		const stateDir = createTempStateDir();
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});

		let currentNowMs = Date.parse("2026-12-14T08:00:00.000Z");
		let trainCalls = 0;
		let dispatchCalls = 0;
		let alertLockAcquisitions = 0;
		let shouldFailDispatch = true;

		const policy = {
			enabled: true,
			autoStartMonitorFixTask: true,
			monitorFixTaskStartInPlanMode: false,
			maxRetryAttempts: 2,
			retryCooldownMinutes: 15,
		};

		const commonDeps = {
			now: () => currentNowMs,
			sleep: async () => {},
			readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
			readRuntimeEnvironment: () => ({
				platformKey: "darwin-arm64-node22",
				environmentKeySha256: ENV_KEY_1,
				webEnvironmentKeySha256: null,
			}),
			readWatermark: async () => null,
			readLatestRun: async () => null,
			acquireAlertDispatchLock: async () => {
				alertLockAcquisitions += 1;
				return { acquired: true as const, release: async () => {} };
			},
			executeTrain: async () => {
				trainCalls += 1;
				return makeTrainOutput("failed", COMMIT_A, TREE_A, "run-retry-1", {
					failingTestFiles: ["test/runtime/broken.test.ts"],
					triageReportPath: "/isolated/triage-retry.json",
					remediationAction: "auto_fix_in_isolated_worktree",
				});
			},
			dispatchAlertRemediation: async ({ alert }: { alert: { remediationDispatch?: { attemptCount: number } } }) => {
				dispatchCalls += 1;
				const nextAttempt = (alert.remediationDispatch?.attemptCount ?? 0) + 1;
				if (shouldFailDispatch) {
					return {
						status: "failed" as const,
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey: "k-retry-1",
						attemptCount: nextAttempt,
						lastAttemptAtIso: new Date(currentNowMs).toISOString(),
						dispatchedAtIso: null,
						targetTaskId: null,
						errorSummary: "kanban runtime offline",
						reason: null,
					};
				}
				return {
					status: "dispatched" as const,
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey: "k-retry-1",
					attemptCount: nextAttempt,
					lastAttemptAtIso: new Date(currentNowMs).toISOString(),
					dispatchedAtIso: new Date(currentNowMs).toISOString(),
					targetTaskId: "mon-fix-recovered",
					errorSummary: null,
					reason: "recovered",
				};
			},
		};

		// 1) 首趟列车失败且 Kanban 离线 -> 落盘 failed (attemptCount=1)
		const firstFail = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: policy,
			deps: commonDeps,
		});
		expect(firstFail.outcome).toBe("completed_failed");
		expect(trainCalls).toBe(1);
		expect(dispatchCalls).toBe(1);
		expect(firstFail.remediationDispatch?.status).toBe("failed");
		expect(firstFail.remediationDispatch?.attemptCount).toBe(1);

		// 2) 10 分钟后（冷却未满 15m）launchd 巡检 -> 零锁快速短路，不补派也不重跑列车
		currentNowMs = Date.parse("2026-12-14T08:10:00.000Z");
		const lockCountBeforeCooldown = alertLockAcquisitions;
		const inCooldown = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: policy,
			deps: commonDeps,
		});
		expect(inCooldown.outcome).toBe("already_failed_recorded");
		expect(trainCalls).toBe(1);
		expect(dispatchCalls).toBe(1);
		expect(alertLockAcquisitions).toBe(lockCountBeforeCooldown);

		// 3) 过冷却期但 dryRun=true -> 不补派、不写盘
		currentNowMs = Date.parse("2026-12-14T08:20:00.000Z");
		const dryRunAfterCooldown = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			dryRun: true,
			alertRemediationDispatchPolicy: policy,
			deps: commonDeps,
		});
		expect(dryRunAfterCooldown.outcome).toBe("already_failed_recorded");
		expect(dispatchCalls).toBe(1);

		// 4) 过冷却期（20m >= 15m）且 attemptCount(1) < maxRetryAttempts(2) -> 轻量补派一次（不重跑列车）
		shouldFailDispatch = false;
		const retriedOk = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: policy,
			deps: commonDeps,
		});
		expect(retriedOk.outcome).toBe("already_failed_recorded");
		expect(retriedOk.runsExecuted).toBe(0);
		expect(trainCalls).toBe(1);
		expect(dispatchCalls).toBe(2);
		expect(retriedOk.remediationDispatch?.status).toBe("dispatched");
		expect(retriedOk.remediationDispatch?.targetTaskId).toBe("mon-fix-recovered");
		expect(retriedOk.remediationDispatch?.attemptCount).toBe(2);

		// 5) 成功后再次巡检 -> 终态 dispatched 零锁零派单快速短路
		currentNowMs = Date.parse("2026-12-14T09:00:00.000Z");
		const lockCountAfterDispatched = alertLockAcquisitions;
		const terminalShortCircuit = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: policy,
			deps: commonDeps,
		});
		expect(terminalShortCircuit.outcome).toBe("already_failed_recorded");
		expect(dispatchCalls).toBe(2);
		expect(alertLockAcquisitions).toBe(lockCountAfterDispatched);

		// 6) 达到 maxRetryAttempts 上限的 failed 告警 -> 永久停止补派防风暴
		await writeJsonAtomically(paths.alertFilePath, {
			schemaVersion: 1,
			status: "open",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			runId: "run-exhausted",
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			environmentKeySha256: ENV_KEY_1,
			webEnvironmentKeySha256: null,
			failingTestFiles: ["test/runtime/broken.test.ts"],
			triageReportPath: "/isolated/triage-exhausted.json",
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "exhausted",
			remediationDispatch: {
				status: "failed",
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey: "k-exhausted",
				attemptCount: 2,
				lastAttemptAtIso: "2026-12-14T08:00:00.000Z",
				dispatchedAtIso: null,
				targetTaskId: null,
				errorSummary: "offline twice",
				reason: null,
			},
			updatedAtIso: "2026-12-14T08:00:00.000Z",
			resolvedByRunId: null,
		} satisfies MainlineTrainAlertRecord);
		currentNowMs = Date.parse("2026-12-14T12:00:00.000Z");
		const exhaustedResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: policy,
			deps: commonDeps,
		});
		expect(exhaustedResult.outcome).toBe("already_failed_recorded");
		expect(dispatchCalls).toBe(2);

		// 7) 补派执行期间磁盘告警被并发绿灯标为 resolved -> 写回前二次校验绝不覆写已解警记录
		await writeJsonAtomically(paths.alertFilePath, {
			schemaVersion: 1,
			status: "open",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			runId: "run-race-resolved",
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			environmentKeySha256: ENV_KEY_1,
			webEnvironmentKeySha256: null,
			failingTestFiles: ["test/runtime/broken.test.ts"],
			triageReportPath: "/isolated/triage-race.json",
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "race",
			remediationDispatch: {
				status: "failed",
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey: "k-race",
				attemptCount: 1,
				lastAttemptAtIso: "2026-12-14T08:00:00.000Z",
				dispatchedAtIso: null,
				targetTaskId: null,
				errorSummary: "offline once",
				reason: null,
			},
			updatedAtIso: "2026-12-14T08:00:00.000Z",
			resolvedByRunId: null,
		} satisfies MainlineTrainAlertRecord);
		await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: policy,
			deps: {
				...commonDeps,
				dispatchAlertRemediation: async () => {
					const existing = await readMainlineTrainAlertRecord(paths.alertFilePath);
					if (existing) {
						await writeJsonAtomically(paths.alertFilePath, {
							...existing,
							status: "resolved",
							resolvedByRunId: "run-green-concurrent",
							updatedAtIso: "2026-12-14T12:00:01.000Z",
						} satisfies MainlineTrainAlertRecord);
					}
					return {
						status: "dispatched",
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey: "k-race",
						attemptCount: 2,
						lastAttemptAtIso: "2026-12-14T12:00:00.000Z",
						dispatchedAtIso: "2026-12-14T12:00:00.000Z",
						targetTaskId: "mon-race-card",
						errorSummary: null,
						reason: "late",
					};
				},
			},
		});
		const afterRaceAlert = await readMainlineTrainAlertRecord(paths.alertFilePath);
		expect(afterRaceAlert?.status).toBe("resolved");
		expect(afterRaceAlert?.resolvedByRunId).toBe("run-green-concurrent");
	});

	it("跨设备认领延后不消耗重试额度：他人持有期间多轮冷却补派后 attemptCount 仍保持，租约到期仍可接管派单", async () => {
		const stateDir = createTempStateDir();
		let currentNowMs = Date.parse("2026-12-14T08:00:00.000Z");
		let claimHeldByOther = true;
		const dispatchAttemptCounts: number[] = [];
		const policy = {
			enabled: true,
			autoStartMonitorFixTask: true,
			monitorFixTaskStartInPlanMode: false,
			maxRetryAttempts: 2,
			retryCooldownMinutes: 15,
		};
		const deps = {
			now: () => currentNowMs,
			sleep: async () => {},
			readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
			readRuntimeEnvironment: () => ({
				platformKey: "darwin-arm64-node22",
				environmentKeySha256: ENV_KEY_1,
				webEnvironmentKeySha256: null,
			}),
			readWatermark: async () => null,
			readLatestRun: async () => null,
			acquireAlertDispatchLock: async () => ({ acquired: true as const, release: async () => {} }),
			executeTrain: async () =>
				makeTrainOutput("failed", COMMIT_A, TREE_A, "run-claim-1", {
					failingTestFiles: ["test/runtime/broken.test.ts"],
					triageReportPath: "/isolated/triage-claim.json",
					remediationAction: "auto_fix_in_isolated_worktree",
				}),
			dispatchAlertRemediation: async ({ alert }: { alert: { remediationDispatch?: { attemptCount: number } } }) => {
				const previousAttemptCount = alert.remediationDispatch?.attemptCount ?? 0;
				dispatchAttemptCounts.push(previousAttemptCount);
				if (claimHeldByOther) {
					return {
						status: "failed" as const,
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey: "k-claim",
						attemptCount: previousAttemptCount,
						lastAttemptAtIso: new Date(currentNowMs).toISOString(),
						dispatchedAtIso: null,
						targetTaskId: null,
						errorSummary: "已由 M4 MM 认领修复",
						reason: null,
						deliveryStatus: DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS,
					};
				}
				return {
					status: "dispatched" as const,
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey: "k-claim",
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: new Date(currentNowMs).toISOString(),
					dispatchedAtIso: new Date(currentNowMs).toISOString(),
					targetTaskId: "mon-fix-after-takeover",
					errorSummary: null,
					reason: null,
				};
			},
		};
		const run = () =>
			runDebouncedMainlineTestTrainTrigger({
				repositoryPath: process.cwd(),
				baseRef: "main",
				stateRootDirectory: stateDir,
				debounceSeconds: 0,
				alertRemediationDispatchPolicy: policy,
				deps,
			});

		const first = await run();
		expect(first.remediationDispatch?.deliveryStatus).toBe(DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS);
		expect(first.remediationDispatch?.attemptCount).toBe(0);
		// 超过 maxRetryAttempts 轮的冷却补派：认领仍被他人持有，额度不被消耗。
		for (let round = 1; round <= 4; round += 1) {
			currentNowMs += 16 * 60_000;
			const deferred = await run();
			expect(deferred.remediationDispatch?.attemptCount).toBe(0);
		}
		claimHeldByOther = false;
		currentNowMs += 16 * 60_000;
		const takenOver = await run();
		expect(takenOver.remediationDispatch?.status).toBe("dispatched");
		expect(takenOver.remediationDispatch?.targetTaskId).toBe("mon-fix-after-takeover");
		expect(dispatchAttemptCounts).toEqual([0, 0, 0, 0, 0, 0]);
	});

	it("RVF 回归：train:run 手动跑红无告警自动补建派单，同提交重跑切换 runId 不中断冷却补派，pending 排队可冷却对账收敛", async () => {
		// 单机补派场景不得继承调用仓库或宿主机的协调配置。
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
		vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
		vi.stubEnv("GIT_CONFIG_COUNT", "0");
		vi.stubEnv("GIT_CONFIG_PARAMETERS", undefined);
		const { repositoryPath } = createIsolatedGitTestWorkspaceFixture().createNonBareRepository({
			repositoryDirectoryName: "manual-red",
			initialBranchName: "main",
		});
		const stateDir = createTempStateDir();
		const paths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(repositoryPath),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: stateDir,
		});
		const policy = {
			enabled: true,
			autoStartMonitorFixTask: true,
			monitorFixTaskStartInPlanMode: false,
			maxRetryAttempts: 3,
			retryCooldownMinutes: 15,
		};

		// 1) 仅有手动 train:run 落盘的 latestRun（磁盘无 latest-alert）-> launchd 巡检自动补建 open 告警并派单
		const manualTriagePath = join(stateDir, "manual-run-1.triage.json");
		await writeJsonAtomically(manualTriagePath, {
			schemaVersion: 1,
			runId: "run-manual-red-1",
			targetCommitSha: COMMIT_A,
			previousWatermarkCommitSha: null,
			batchedCommitShas: [COMMIT_A],
			isolationTriages: [],
			firstBadCommitSha: COMMIT_A,
			bisectSteps: [],
			attribution: null,
			failureCategory: "deep_behavioral_regression",
			remediationAction: "dispatch_back_to_active_task",
			remediationReason: "回派活跃卡",
			taskMessageDispatchPlan: {
				taskId: "task-live-1",
				idempotencyKey: "mainline-train-regression-run-manual-red-1-task-live-1",
				prompt: "请修复回归",
			},
			createdAtIso: "2026-12-14T09:00:00.000Z",
		});

		const manualFailedRun: MainlineTrainRunRecord = {
			schemaVersion: 1,
			runId: "run-manual-red-1",
			gitCommonDirectory: resolveGitCommonDirectory(repositoryPath),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			environmentKeySha256: ENV_KEY_1,
			previousWatermarkCommitSha: null,
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			batchedCommitShas: [COMMIT_A],
			status: "failed",
			startedAtIso: "2026-12-14T08:55:00.000Z",
			concludedAtIso: "2026-12-14T09:00:00.000Z",
			stages: [],
			failingTestFiles: ["test/runtime/manual.test.ts"],
			receiptPaths: {},
			triageReportPath: manualTriagePath,
		};

		let currentNowMs = Date.parse("2026-12-14T09:01:00.000Z");
		let cliCalls = 0;
		const invokedSubcommands: string[] = [];
		let deliveryStatusToReturn = "accepted_pending_submit_confirmation";
		let latestRunRef: MainlineTrainRunRecord = manualFailedRun;

		const runInspection = () =>
			runDebouncedMainlineTestTrainTrigger({
				repositoryPath,
				baseRef: "main",
				stateRootDirectory: stateDir,
				debounceSeconds: 0,
				alertRemediationDispatchPolicy: policy,
				env: {},
				deps: {
					now: () => currentNowMs,
					sleep: async () => {},
					readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
					readRuntimeEnvironment: () => ({
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => null,
					readLatestRun: async () => latestRunRef,
					resolveLocalTaskContext: async () => ({
						taskId: "task-live-1",
						columnId: "in_progress",
						hasExplicitUserStop: false,
					}),
					resolveKanbanCli: () => ({
						ok: true,
						spec: { command: "/isolated/kanban", prefixArgs: [], source: "runtime_bound_env" },
					}),
					cliCommandRunner: async (input) => {
						cliCalls += 1;
						invokedSubcommands.push(input.args.slice(0, 2).join(" "));
						return {
							exitCode: 0,
							signal: null,
							stdout: JSON.stringify({
								ok: true,
								task_id: "task-live-1",
								terminal_delivery_status: deliveryStatusToReturn,
								...(deliveryStatusToReturn === "delivery_failed"
									? {
											terminal_delivery_failure_reason:
												"agent_never_became_idle_before_queued_delivery_deadline",
											terminal_delivery_failure_detail: "等待 1 小时超时",
										}
									: {}),
							}),
							stderr: "",
							timedOut: false,
							spawnError: null,
						};
					},
				},
			});

		const firstInspect = await runInspection();
		expect(firstInspect.outcome).toBe("already_failed_recorded");
		expect(firstInspect.alertPath).toBe(paths.alertFilePath);
		expect(firstInspect.remediationDispatch?.status).toBe("dispatched");
		expect(firstInspect.remediationDispatch?.deliveryStatus).toBe("accepted_pending_submit_confirmation");
		expect(firstInspect.remediationDispatch?.dispatchedAtIso).toBeNull();
		expect(cliCalls).toBe(1);
		expect(invokedSubcommands).toEqual(["task message"]);

		// 2) 冷却期内（5m < 15m）不重复对账；即使人工同提交同故障重跑 train:run 产生 run-manual-red-2 也不重置或打断
		latestRunRef = { ...manualFailedRun, runId: "run-manual-red-2" };
		currentNowMs = Date.parse("2026-12-14T09:06:00.000Z");
		const inCooldownInspect = await runInspection();
		expect(inCooldownInspect.outcome).toBe("already_failed_recorded");
		expect(cliCalls).toBe(1);

		// 3) 过冷却期（20m >= 15m）改走只读 task message-status 对账，发现账本已落定 delivery_failed -> 诚实翻转为 failed，之后永久短路
		currentNowMs = Date.parse("2026-12-14T09:21:00.000Z");
		deliveryStatusToReturn = "delivery_failed";
		const reconciledFailed = await runInspection();
		expect(reconciledFailed.remediationDispatch?.status).toBe("failed");
		expect(reconciledFailed.remediationDispatch?.deliveryStatus).toBe("delivery_failed");
		expect(reconciledFailed.remediationDispatch?.errorSummary).toContain(
			"agent_never_became_idle_before_queued_delivery_deadline",
		);
		expect(cliCalls).toBe(2);
		expect(invokedSubcommands).toEqual(["task message", "task message-status"]);

		currentNowMs = Date.parse("2026-12-14T10:00:00.000Z");
		await runInspection();
		expect(cliCalls).toBe(2);
	});

	it("RVF 回归：同提交手动重跑切换 runId 不中断 failed 告警冷却补派，且预写盘失败 0 次派单防风暴、连续失败封顶与重抢锁退出均不漏派单", async () => {
		// A) 写盘持久化失败 -> 预登记租约失败直接中止，0 次调用外部派单彻底防风暴；终态回写失败诚实返回 failed
		const writeFailStateDir = createTempStateDir();
		const writeFailPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: writeFailStateDir,
		});
		await writeJsonAtomically(writeFailPaths.alertFilePath, {
			schemaVersion: 1,
			status: "open",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			runId: "run-disk-fail-1",
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			environmentKeySha256: ENV_KEY_1,
			webEnvironmentKeySha256: null,
			failingTestFiles: ["test/runtime/broken.test.ts"],
			triageReportPath: join(writeFailStateDir, "triage.json"),
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "disk fail test",
			remediationDispatch: {
				status: "failed",
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey: "k-disk",
				attemptCount: 1,
				lastAttemptAtIso: "2026-12-14T08:00:00.000Z",
				dispatchedAtIso: null,
				targetTaskId: null,
				errorSummary: "offline",
				reason: null,
				deliveryStatus: null,
			},
			updatedAtIso: "2026-12-14T08:00:00.000Z",
			resolvedByRunId: null,
		} satisfies MainlineTrainAlertRecord);

		let stormCalls = 0;
		for (let i = 0; i < 3; i++) {
			const res = await runDebouncedMainlineTestTrainTrigger({
				repositoryPath: process.cwd(),
				baseRef: "main",
				stateRootDirectory: writeFailStateDir,
				debounceSeconds: 0,
				alertRemediationDispatchPolicy: { enabled: true, maxRetryAttempts: 3, retryCooldownMinutes: 15 },
				env: {},
				deps: {
					now: () => Date.parse("2026-12-14T09:00:00.000Z"),
					sleep: async () => {},
					readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
					readRuntimeEnvironment: () => ({
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => null,
					// 同时模拟人工重跑同提交切换为 run-disk-fail-2
					readLatestRun: async () => ({
						schemaVersion: 1,
						runId: "run-disk-fail-2",
						gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
						baseRef: "main",
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						previousWatermarkCommitSha: null,
						targetCommitSha: COMMIT_A,
						targetTreeOid: TREE_A,
						batchedCommitShas: [COMMIT_A],
						status: "failed",
						startedAtIso: "2026-12-14T08:30:00.000Z",
						concludedAtIso: "2026-12-14T08:35:00.000Z",
						stages: [],
						failingTestFiles: ["test/runtime/broken.test.ts"],
						receiptPaths: {},
						triageReportPath: null,
					}),
					writeAlertRecord: async () => {
						throw new Error("ENOSPC: simulated disk full");
					},
					dispatchAlertRemediation: async () => {
						stormCalls += 1;
						return {
							status: "dispatched",
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey: "k-disk",
							attemptCount: 2,
							lastAttemptAtIso: "2026-12-14T09:00:00.000Z",
							dispatchedAtIso: "2026-12-14T09:00:00.000Z",
							targetTaskId: "mon-x",
							errorSummary: null,
							reason: "ok",
							deliveryStatus: null,
						};
					},
				},
			});
			expect(res.remediationDispatch?.status).toBe("failed");
			expect(res.remediationDispatch?.errorSummary).toContain("ENOSPC");
		}
		expect(stormCalls).toBe(0);

		// 磁盘恢复可写后（即便 latestRun.runId 仍为 run-disk-fail-2），正常对原快照 open 告警补派一次
		const recoveredAfterSwitch = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: writeFailStateDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true, maxRetryAttempts: 3, retryCooldownMinutes: 15 },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T09:00:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => ({
					schemaVersion: 1,
					runId: "run-disk-fail-2",
					gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
					baseRef: "main",
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					previousWatermarkCommitSha: null,
					targetCommitSha: COMMIT_A,
					targetTreeOid: TREE_A,
					batchedCommitShas: [COMMIT_A],
					status: "failed",
					startedAtIso: "2026-12-14T08:30:00.000Z",
					concludedAtIso: "2026-12-14T08:35:00.000Z",
					stages: [],
					failingTestFiles: ["test/runtime/broken.test.ts"],
					receiptPaths: {},
					triageReportPath: null,
				}),
				dispatchAlertRemediation: async ({ alert }) => {
					stormCalls += 1;
					return {
						status: "dispatched",
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey: "k-disk",
						attemptCount: (alert.remediationDispatch?.attemptCount ?? 0) + 1,
						lastAttemptAtIso: "2026-12-14T09:00:00.000Z",
						dispatchedAtIso: "2026-12-14T09:00:00.000Z",
						targetTaskId: "mon-after-switch",
						errorSummary: null,
						reason: "recovered",
						deliveryStatus: null,
					};
				},
			},
		});
		expect(stormCalls).toBe(1);
		expect(recoveredAfterSwitch.remediationDispatch?.status).toBe("dispatched");
		expect(recoveredAfterSwitch.remediationDispatch?.targetTaskId).toBe("mon-after-switch");

		// B) 持续有新提交导致连续失败并触发 maxConsecutiveRuns 封顶（deferred_pending_followup）-> 仍对最新 open 告警派单
		const capStateDir = createTempStateDir();
		const commits = [COMMIT_A, COMMIT_B, COMMIT_C];
		let commitIdx = 0;
		let capDispatchedRunId: string | null = null;
		let failFollowup = false;
		const capOptions: DebouncedTrainTriggerOptions = {
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: capStateDir,
			dedicated: true,
			debounceSeconds: 0,
			followupDebounceSeconds: 0,
			maxConsecutiveRuns: 2,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				refreshAfterTrain: async () => null,
				now: () => Date.parse("2026-12-14T10:00:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: commits[Math.min(commitIdx, 2)] ?? COMMIT_C, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () => {
					const sha = commits[commitIdx] ?? COMMIT_C;
					commitIdx += 1;
					if (failFollowup && commitIdx === 2) throw new Error("second run failed");
					return makeTrainOutput("failed", sha, TREE_A, `run-cap-fail-${commitIdx}`, {
						failingTestFiles: ["test/runtime/cap.test.ts"],
						triageReportPath: join(capStateDir, `triage-cap-${commitIdx}.json`),
						remediationAction: "auto_fix_in_isolated_worktree",
					});
				},
				dispatchAlertRemediation: async ({ alert }) => {
					capDispatchedRunId = alert.runId;
					return {
						status: "dispatched",
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey: `k-${alert.runId}`,
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T10:00:00.000Z",
						dispatchedAtIso: "2026-12-14T10:00:00.000Z",
						targetTaskId: "mon-cap-latest",
						errorSummary: null,
						reason: "dispatched on cap",
						deliveryStatus: null,
					};
				},
			},
		};
		const cappedResult = await runDebouncedMainlineTestTrainTrigger(capOptions);
		expect(cappedResult.requestImmediateFollowup).toBe(true);
		expect(cappedResult.outcome).toBe("deferred_pending_followup");
		expect(cappedResult.runsExecuted).toBe(2);
		expect(capDispatchedRunId).toBe("run-cap-fail-2");
		expect(cappedResult.remediationDispatch?.status).toBe("dispatched");
		expect(cappedResult.remediationDispatch?.targetTaskId).toBe("mon-cap-latest");

		failFollowup = true;
		commitIdx = 0;
		capDispatchedRunId = null;
		await expect(
			runDebouncedMainlineTestTrainTrigger({ ...capOptions, stateRootDirectory: createTempStateDir() }),
		).rejects.toThrow("second run failed");
		expect(capDispatchedRunId).toBe("run-cap-fail-1");

		// C) TOCTOU 重抢锁失败提前退出（runsExecuted > 0 且已写下 open 告警）-> 同样执行派单并返回 remediationDispatch
		const reacquireFailDir = createTempStateDir();
		let lockAttempt = 0;
		let snapshotForReacquire = COMMIT_A;
		let reacquireDispatched = false;
		const reacquireResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: reacquireFailDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T10:30:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: snapshotForReacquire, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => {
					lockAttempt += 1;
					if (lockAttempt === 1) {
						return {
							acquired: true,
							release: async () => {
								// 释锁瞬间 main 推进触发外层循环第 2 轮重抢锁，但第 2 轮被并发进程抢占
								snapshotForReacquire = COMMIT_B;
							},
						};
					}
					return { acquired: false };
				},
				executeTrain: async () =>
					makeTrainOutput("failed", COMMIT_A, TREE_A, "run-reacquire-fail-1", {
						failingTestFiles: ["test/runtime/reacquire.test.ts"],
						triageReportPath: join(reacquireFailDir, "triage-reacquire.json"),
						remediationAction: "auto_fix_in_isolated_worktree",
					}),
				dispatchAlertRemediation: async () => {
					reacquireDispatched = true;
					return {
						status: "dispatched",
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey: "k-reacquire",
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T10:30:00.000Z",
						dispatchedAtIso: "2026-12-14T10:30:00.000Z",
						targetTaskId: "mon-reacquire",
						errorSummary: null,
						reason: "ok",
						deliveryStatus: null,
					};
				},
			},
		});
		expect(reacquireResult.outcome).toBe("completed_failed");
		expect(reacquireDispatched).toBe(true);
		expect(reacquireResult.remediationDispatch?.status).toBe("dispatched");
		expect(reacquireResult.remediationDispatch?.targetTaskId).toBe("mon-reacquire");

		// D) 非法 alertRemediationDispatchPolicy 不抛 ZodError 且 fail-closed 落盘 skipped_disabled
		const invalidPolicyDir = createTempStateDir();
		let invalidPolicyDispatched = false;
		const invalidPolicyResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: invalidPolicyDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true, maxRetryAttempts: -2 },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T10:40:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () =>
					makeTrainOutput("failed", COMMIT_A, TREE_A, "run-invalid-policy", {
						failingTestFiles: ["test/runtime/inv.test.ts"],
						triageReportPath: join(invalidPolicyDir, "triage-inv.json"),
						remediationAction: "auto_fix_in_isolated_worktree",
					}),
				dispatchAlertRemediation: async () => {
					invalidPolicyDispatched = true;
					throw new Error("should never run on invalid policy");
				},
			},
		});
		expect(invalidPolicyResult.outcome).toBe("completed_failed");
		expect(invalidPolicyDispatched).toBe(false);
		expect(invalidPolicyResult.remediationDispatch?.status).toBe("skipped_disabled");

		// E) enabled:true + maxRetryAttempts:0 -> 落盘可观测终态 skipped_disabled，绝不悬空 undefined
		const zeroRetryDir = createTempStateDir();
		const zeroRetryResult = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: zeroRetryDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true, maxRetryAttempts: 0 },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T10:45:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				...FORBID_REAL_CLI_DEPS,
				executeTrain: async () =>
					makeTrainOutput("failed", COMMIT_A, TREE_A, "run-zero-retry", {
						failingTestFiles: ["test/runtime/zero.test.ts"],
						triageReportPath: join(zeroRetryDir, "triage-zero.json"),
						remediationAction: "auto_fix_in_isolated_worktree",
					}),
			},
		});
		expect(zeroRetryResult.remediationDispatch?.status).toBe("skipped_disabled");
		expect(zeroRetryResult.remediationDispatch?.reason).toContain("maxRetryAttempts=0");
	});

	it("RVF 复审回归：同提交不同故障不被旧终态吞掉、followup 命中新提交失败不错派旧提交、且协调器不抹掉并发补建回执", async () => {
		// 1) 同提交先因偶发故障 A 落盘 escalated 终态，手动重跑同提交发现不同故障 B -> 更新告警为 B 并触发派单
		const diffFailDir = createTempStateDir();
		const diffFailPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: diffFailDir,
		});
		await writeJsonAtomically(diffFailPaths.alertFilePath, {
			schemaVersion: 1,
			status: "open",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			runId: "run-flake-a",
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			environmentKeySha256: ENV_KEY_1,
			webEnvironmentKeySha256: null,
			failingTestFiles: ["test/runtime/flake-a.test.ts"],
			triageReportPath: join(diffFailDir, "triage-a.json"),
			remediationAction: "escalate_to_user",
			remediationReason: "偶发抖动 A",
			remediationDispatch: {
				status: "escalated",
				action: "escalate_to_user",
				idempotencyKey: "mainline-train-escalate-run-flake-a",
				attemptCount: 1,
				lastAttemptAtIso: "2026-12-14T11:00:00.000Z",
				dispatchedAtIso: null,
				targetTaskId: null,
				errorSummary: null,
				reason: "偶发抖动 A",
				deliveryStatus: null,
			},
			updatedAtIso: "2026-12-14T11:00:00.000Z",
			resolvedByRunId: null,
		} satisfies MainlineTrainAlertRecord);

		const triageBPath = join(diffFailDir, "triage-b.json");
		await writeJsonAtomically(triageBPath, {
			schemaVersion: 1,
			runId: "run-reg-b",
			targetCommitSha: COMMIT_A,
			previousWatermarkCommitSha: null,
			batchedCommitShas: [COMMIT_A],
			isolationTriages: [],
			firstBadCommitSha: COMMIT_A,
			bisectSteps: [],
			attribution: null,
			failureCategory: "deep_behavioral_regression",
			remediationAction: "dispatch_back_to_active_task",
			remediationReason: "确定性业务回归 B",
			taskMessageDispatchPlan: {
				taskId: "task-reg-b",
				idempotencyKey: "mainline-train-regression-run-reg-b-task-reg-b",
				prompt: "修复 B",
			},
			createdAtIso: "2026-12-14T11:10:00.000Z",
		});

		let dispatchedRunForDiffFailure: string | null = null;
		const diffFailureRes = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: diffFailDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T11:15:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => ({
					schemaVersion: 1,
					runId: "run-reg-b",
					gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
					baseRef: "main",
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					previousWatermarkCommitSha: null,
					targetCommitSha: COMMIT_A,
					targetTreeOid: TREE_A,
					batchedCommitShas: [COMMIT_A],
					status: "failed",
					startedAtIso: "2026-12-14T11:05:00.000Z",
					concludedAtIso: "2026-12-14T11:10:00.000Z",
					stages: [],
					failingTestFiles: ["test/runtime/regression-b.test.ts"],
					receiptPaths: {},
					triageReportPath: triageBPath,
				}),
				dispatchAlertRemediation: async ({ alert }) => {
					dispatchedRunForDiffFailure = alert.runId;
					return {
						status: "dispatched",
						action: "dispatch_back_to_active_task",
						idempotencyKey: "k-reg-b",
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T11:15:00.000Z",
						dispatchedAtIso: "2026-12-14T11:15:00.000Z",
						targetTaskId: "task-reg-b",
						errorSummary: null,
						reason: "dispatched B",
						deliveryStatus: "delivered_and_submit_confirmed",
					};
				},
			},
		});
		expect(diffFailureRes.outcome).toBe("already_failed_recorded");
		expect(dispatchedRunForDiffFailure).toBe("run-reg-b");
		expect(diffFailureRes.remediationDispatch?.targetTaskId).toBe("task-reg-b");
		const diskAlertB = await readMainlineTrainAlertRecord(diffFailPaths.alertFilePath);
		expect(diskAlertB?.runId).toBe("run-reg-b");

		// 2) followup 迭代推进到 COMMIT_B 并命中已记录失败 run-b-manual -> 清空旧 COMMIT_A 的 lastFreshFailedRunId，为 COMMIT_B 补建并派单
		const followupSwitchDir = createTempStateDir();
		let currentSha = COMMIT_A;
		let latestRunForFollowup: MainlineTrainRunRecord | null = null;
		const dispatchedRunIds: string[] = [];
		const followupSwitchRes = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: followupSwitchDir,
			debounceSeconds: 0,
			followupDebounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T12:00:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: currentSha, treeOid: currentSha === COMMIT_A ? TREE_A : TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => latestRunForFollowup,
				executeTrain: async () => {
					// 执行完 COMMIT_A 失败后，main 推进到 COMMIT_B 且 COMMIT_B 已有手动失败记录 run-b-manual
					currentSha = COMMIT_B;
					latestRunForFollowup = {
						schemaVersion: 1,
						runId: "run-b-manual",
						gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
						baseRef: "main",
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						previousWatermarkCommitSha: null,
						targetCommitSha: COMMIT_B,
						targetTreeOid: TREE_B,
						batchedCommitShas: [COMMIT_B],
						status: "failed",
						startedAtIso: "2026-12-14T11:58:00.000Z",
						concludedAtIso: "2026-12-14T12:00:00.000Z",
						stages: [],
						failingTestFiles: ["test/runtime/commit-b.test.ts"],
						receiptPaths: {},
						triageReportPath: null,
					};
					return makeTrainOutput("failed", COMMIT_A, TREE_A, "run-a-stale", {
						failingTestFiles: ["test/runtime/commit-a.test.ts"],
						triageReportPath: join(followupSwitchDir, "triage-a.json"),
						remediationAction: "auto_fix_in_isolated_worktree",
					});
				},
				dispatchAlertRemediation: async ({ alert }) => {
					dispatchedRunIds.push(alert.runId);
					return {
						status: "escalated",
						action: "escalate_to_user",
						idempotencyKey: `esc-${alert.runId}`,
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T12:00:00.000Z",
						dispatchedAtIso: null,
						targetTaskId: null,
						errorSummary: null,
						reason: "escalated B",
						deliveryStatus: null,
					};
				},
			},
		});
		expect(followupSwitchRes.outcome).toBe("already_failed_recorded");
		expect(followupSwitchRes.lastRunId).toBe("run-b-manual");
		expect(dispatchedRunIds).toEqual(["run-b-manual"]);

		// 3) 列车返回协调器写告警前，并发巡检已为同一 runId 补建并完成派单 -> 协调器保留既有 remediationDispatch 绝不重复派单
		const preserveConcurrentDir = createTempStateDir();
		const preservePaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: preserveConcurrentDir,
		});
		let duplicateDispatchCount = 0;
		const preserveRes = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: preserveConcurrentDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T12:30:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => null,
				executeTrain: async () => {
					// 模拟运行器公布 latestRunId 后并发巡检抢先补建并完成派单
					await writeJsonAtomically(preservePaths.alertFilePath, {
						schemaVersion: 1,
						status: "open",
						baseRef: "main",
						platformKey: "darwin-arm64-node22",
						runId: "run-concurrent-same",
						targetCommitSha: COMMIT_A,
						targetTreeOid: TREE_A,
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
						failingTestFiles: ["test/runtime/c.test.ts"],
						triageReportPath: join(preserveConcurrentDir, "triage-c.json"),
						remediationAction: "auto_fix_in_isolated_worktree",
						remediationReason: "concurrent",
						remediationDispatch: {
							status: "dispatched",
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey: "k-concurrent",
							attemptCount: 1,
							lastAttemptAtIso: "2026-12-14T12:30:00.000Z",
							dispatchedAtIso: "2026-12-14T12:30:00.000Z",
							targetTaskId: "mon-pre-dispatched",
							errorSummary: null,
							reason: "already dispatched by concurrent inspect",
							deliveryStatus: null,
						},
						updatedAtIso: "2026-12-14T12:30:00.000Z",
						resolvedByRunId: null,
					} satisfies MainlineTrainAlertRecord);
					return makeTrainOutput("failed", COMMIT_A, TREE_A, "run-concurrent-same", {
						failingTestFiles: ["test/runtime/c.test.ts"],
						triageReportPath: join(preserveConcurrentDir, "triage-c.json"),
						remediationAction: "auto_fix_in_isolated_worktree",
					});
				},
				dispatchAlertRemediation: async () => {
					duplicateDispatchCount += 1;
					throw new Error("should not dispatch twice when concurrent backfill already succeeded");
				},
			},
		});
		expect(preserveRes.outcome).toBe("completed_failed");
		expect(duplicateDispatchCount).toBe(0);
		expect(preserveRes.remediationDispatch?.status).toBe("dispatched");
		expect(preserveRes.remediationDispatch?.targetTaskId).toBe("mon-pre-dispatched");

		// 4) 旧告警对账刷新了 updatedAtIso（晚于新提交 B 的 concludedAtIso），仍按不可变 failedRunConcludedAtIso 允许为 B 补建告警
		const crossCommitBackfillDir = createTempStateDir();
		const crossCommitPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: crossCommitBackfillDir,
		});
		await writeJsonAtomically(crossCommitPaths.alertFilePath, {
			schemaVersion: 1,
			status: "open",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			runId: "run-old-commit-a",
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			environmentKeySha256: ENV_KEY_1,
			webEnvironmentKeySha256: null,
			failingTestFiles: ["test/runtime/a.test.ts"],
			triageReportPath: null,
			remediationAction: "escalate_to_user",
			remediationReason: "old",
			failedRunConcludedAtIso: "2026-12-14T10:00:00.000Z",
			// 模拟对账在 10:15:05 刷新了 updatedAtIso（晚于新提交 B 在 10:15:00 的 concludedAtIso）
			updatedAtIso: "2026-12-14T10:15:05.000Z",
			resolvedByRunId: null,
		} satisfies MainlineTrainAlertRecord);
		let dispatchedCommitBRunId: string | null = null;
		const commitBBackfillRes = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: crossCommitBackfillDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T10:16:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => ({
					schemaVersion: 1,
					runId: "run-new-commit-b",
					gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
					baseRef: "main",
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					previousWatermarkCommitSha: null,
					targetCommitSha: COMMIT_B,
					targetTreeOid: TREE_B,
					batchedCommitShas: [COMMIT_B],
					status: "failed",
					startedAtIso: "2026-12-14T10:10:00.000Z",
					concludedAtIso: "2026-12-14T10:15:00.000Z",
					stages: [],
					failingTestFiles: ["test/runtime/b.test.ts"],
					receiptPaths: {},
					triageReportPath: null,
				}),
				dispatchAlertRemediation: async ({ alert }) => {
					dispatchedCommitBRunId = alert.runId;
					return {
						status: "escalated",
						action: "escalate_to_user",
						idempotencyKey: `esc-${alert.runId}`,
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T10:16:00.000Z",
						dispatchedAtIso: null,
						targetTaskId: null,
						errorSummary: null,
						reason: "escalated B",
						deliveryStatus: null,
					};
				},
			},
		});
		expect(commitBBackfillRes.outcome).toBe("already_failed_recorded");
		expect(dispatchedCommitBRunId).toBe("run-new-commit-b");

		// 5) 协调器第 1 轮绿灯通过后推进到已红新提交 COMMIT_B -> 切换为 already_failed_recorded 并为 B 补建派单，绝不谎报 completed_passed
		const greenThenRedDir = createTempStateDir();
		let shaGreenThenRed = COMMIT_A;
		let latestRunGreenThenRed: MainlineTrainRunRecord | null = null;
		let dispatchedAfterGreenRunId: string | null = null;
		const greenThenRedRes = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: greenThenRedDir,
			debounceSeconds: 0,
			followupDebounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T13:00:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({
					commitSha: shaGreenThenRed,
					treeOid: shaGreenThenRed === COMMIT_A ? TREE_A : TREE_B,
				}),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => latestRunGreenThenRed,
				executeTrain: async () => {
					shaGreenThenRed = COMMIT_B;
					latestRunGreenThenRed = {
						schemaVersion: 1,
						runId: "run-b-red-after-green",
						gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
						baseRef: "main",
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						previousWatermarkCommitSha: COMMIT_A,
						targetCommitSha: COMMIT_B,
						targetTreeOid: TREE_B,
						batchedCommitShas: [COMMIT_B],
						status: "failed",
						startedAtIso: "2026-12-14T12:55:00.000Z",
						concludedAtIso: "2026-12-14T12:59:00.000Z",
						stages: [],
						failingTestFiles: ["test/runtime/b-after-green.test.ts"],
						receiptPaths: {},
						triageReportPath: null,
					};
					return makeTrainOutput("passed", COMMIT_A, TREE_A, "run-a-green");
				},
				dispatchAlertRemediation: async ({ alert }) => {
					dispatchedAfterGreenRunId = alert.runId;
					return {
						status: "escalated",
						action: "escalate_to_user",
						idempotencyKey: `esc-${alert.runId}`,
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T13:00:00.000Z",
						dispatchedAtIso: null,
						targetTaskId: null,
						errorSummary: null,
						reason: "escalated B after green",
						deliveryStatus: null,
					};
				},
			},
		});
		expect(greenThenRedRes.outcome).toBe("already_failed_recorded");
		expect(greenThenRedRes.lastRunId).toBe("run-b-red-after-green");
		expect(dispatchedAfterGreenRunId).toBe("run-b-red-after-green");

		// 6) 旧无归因告警（remediationAction: null -> escalated）不被沿用，同提交后续产出有效归因报告时更新告警并派单
		const nullActionDir = createTempStateDir();
		const nullActionPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: nullActionDir,
		});
		await writeJsonAtomically(nullActionPaths.alertFilePath, {
			schemaVersion: 1,
			status: "open",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			runId: "run-no-triage-1",
			targetCommitSha: COMMIT_A,
			targetTreeOid: TREE_A,
			environmentKeySha256: ENV_KEY_1,
			webEnvironmentKeySha256: null,
			failingTestFiles: ["test/runtime/same-file.test.ts"],
			triageReportPath: null,
			remediationAction: null,
			remediationReason: null,
			remediationDispatch: {
				status: "escalated",
				action: "escalate_to_user",
				idempotencyKey: "mainline-train-escalate-run-no-triage-1",
				attemptCount: 1,
				lastAttemptAtIso: "2026-12-14T13:10:00.000Z",
				dispatchedAtIso: null,
				targetTaskId: null,
				errorSummary: null,
				reason: "缺少归因报告",
				deliveryStatus: null,
			},
			updatedAtIso: "2026-12-14T13:10:00.000Z",
			resolvedByRunId: null,
		} satisfies MainlineTrainAlertRecord);
		const newTriagePath = join(nullActionDir, "run-with-triage-2.triage.json");
		await writeJsonAtomically(newTriagePath, {
			schemaVersion: 1,
			runId: "run-with-triage-2",
			targetCommitSha: COMMIT_A,
			previousWatermarkCommitSha: null,
			batchedCommitShas: [COMMIT_A],
			isolationTriages: [],
			firstBadCommitSha: COMMIT_A,
			bisectSteps: [],
			attribution: null,
			failureCategory: "typecheck_error",
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "开启归因后定位为浅层故障",
			taskMessageDispatchPlan: null,
			createdAtIso: "2026-12-14T13:15:00.000Z",
		});
		let upgradedTriageDispatchedRunId: string | null = null;
		const upgradedTriageRes = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: nullActionDir,
			debounceSeconds: 0,
			alertRemediationDispatchPolicy: { enabled: true },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T13:20:00.000Z"),
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => null,
				readLatestRun: async () => ({
					schemaVersion: 1,
					runId: "run-with-triage-2",
					gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
					baseRef: "main",
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					previousWatermarkCommitSha: null,
					targetCommitSha: COMMIT_A,
					targetTreeOid: TREE_A,
					batchedCommitShas: [COMMIT_A],
					status: "failed",
					startedAtIso: "2026-12-14T13:12:00.000Z",
					concludedAtIso: "2026-12-14T13:15:00.000Z",
					stages: [],
					failingTestFiles: ["test/runtime/same-file.test.ts"],
					receiptPaths: {},
					triageReportPath: newTriagePath,
				}),
				dispatchAlertRemediation: async ({ alert }) => {
					upgradedTriageDispatchedRunId = alert.runId;
					return {
						status: "dispatched",
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey: "k-upgraded",
						attemptCount: 1,
						lastAttemptAtIso: "2026-12-14T13:20:00.000Z",
						dispatchedAtIso: "2026-12-14T13:20:00.000Z",
						targetTaskId: "mon-upgraded",
						errorSummary: null,
						reason: "upgraded",
						deliveryStatus: null,
					};
				},
			},
		});
		expect(upgradedTriageRes.outcome).toBe("already_failed_recorded");
		expect(upgradedTriageDispatchedRunId).toBe("run-with-triage-2");
		expect(upgradedTriageRes.remediationDispatch?.targetTaskId).toBe("mon-upgraded");
	});
});

describe("mainline-test-train-debounced-trigger 三元准入与微增量/忙时延后门控", () => {
	function makeEligibility(
		overrides: Partial<MainlineTrainDispatchEligibilityResult>,
	): MainlineTrainDispatchEligibilityResult {
		return {
			eligible: true,
			mode: "idle_opportunistic",
			deferReason: null,
			triggerDeferOutcome: null,
			deltaEvaluationReason: "sufficient_delta",
			urgentBacklogQualified: false,
			blockingReasons: [],
			delta: null,
			runningTasks: null,
			hostIdle: null,
			appliedPolicy: { ...DEFAULT_IDLE_DISPATCH_POLICY },
			maxStaleTrainAgeHours: 24,
			...overrides,
		};
	}

	it("微增量、宿主繁忙或工作区不可用延后时：不写 trigger-state、不推进消费代数、不写告警、不进 90s 等待", async () => {
		const deferCases = [
			{
				outcome: "deferred_minimal_delta" as const,
				deferReason: "minimal_delta" as const,
			},
			{
				outcome: "deferred_host_busy" as const,
				deferReason: "too_many_running_tasks" as const,
			},
			{
				outcome: "deferred_running_tasks_unavailable" as const,
				deferReason: "running_tasks_unavailable" as const,
			},
		];

		for (const testCase of deferCases) {
			const stateDir = createTempStateDir();
			let sleepCalls = 0;
			let executeCalls = 0;

			const res = await runDebouncedMainlineTestTrainTriggerRaw({
				repositoryPath: process.cwd(),
				baseRef: "main",
				stateRootDirectory: stateDir,
				debounceSeconds: 90,
				env: {},
				deps: {
					...FORBID_REAL_CLI_DEPS,
					sleep: async () => {
						sleepCalls += 1;
					},
					readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
					readRuntimeEnvironment: () => ({
						platformKey: "darwin-arm64-node22",
						environmentKeySha256: ENV_KEY_1,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
					readLatestRun: async () => null,
					evaluateDispatchEligibility: async () =>
						makeEligibility({
							eligible: false,
							mode: null,
							deferReason: testCase.deferReason,
							triggerDeferOutcome: testCase.outcome,
							blockingReasons: [testCase.deferReason],
						}),
					executeTrain: async () => {
						executeCalls += 1;
						return makeTrainOutput("passed", COMMIT_B, TREE_B, "run-deferred-never");
					},
				},
			});

			expect(res.outcome).toBe(testCase.outcome);
			expect(res.runsExecuted).toBe(0);
			expect(res.alertPath).toBeNull();
			expect(res.dispatchEligibility?.deferReason).toBe(testCase.deferReason);
			expect(sleepCalls).toBe(0);
			expect(executeCalls).toBe(0);
			expect(existsSync(res.stateFilePath)).toBe(false);
		}
	});

	it("入口放行但 90s 防抖期间宿主转忙时，发车前二次复核延后且不推进 lastConsumedGeneration、不写告警、不空转", async () => {
		const stateDir = createTempStateDir();
		let evalCount = 0;
		let executeCalls = 0;
		let nowMs = 1_700_000_000_000;

		const res = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 10,
			maxDebounceSeconds: 30,
			pollIntervalMs: 10,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				now: () => nowMs,
				sleep: async (ms) => {
					nowMs += ms;
				},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => null,
				evaluateDispatchEligibility: async () => {
					evalCount += 1;
					if (evalCount === 1) {
						return makeEligibility({ eligible: true, mode: "idle_opportunistic" });
					}
					return makeEligibility({
						eligible: false,
						mode: null,
						deferReason: "host_test_gate_busy",
						triggerDeferOutcome: "deferred_host_busy",
						blockingReasons: ["host_test_gate_busy"],
					});
				},
				executeTrain: async () => {
					executeCalls += 1;
					return makeTrainOutput("passed", COMMIT_B, TREE_B, "run-precheck-deferred");
				},
			},
		});

		expect(res.outcome).toBe("deferred_host_busy");
		expect(evalCount).toBe(2);
		expect(executeCalls).toBe(0);
		expect(res.alertPath).toBeNull();
		const persistedState = JSON.parse(readFileSync(res.stateFilePath, "utf8")) as DebouncedTriggerState;
		expect(persistedState.requestGeneration).toBe(1);
		expect(persistedState.lastConsumedGeneration).toBe(0);
	});

	it("ignoreIdleGate 透传给评估器放行发车；--dry-run 无论已绿、延后或放行均附带完整 dispatchEligibility；CLI/launchd 默认参数准确", async () => {
		expect(parseTriggerCliArgs(["--ignore-idle-gate", "--dry-run"])).toMatchObject({
			ignoreIdleGate: true,
			dryRun: true,
		});
		expect(parseLaunchdCliArgs(["render"]).startIntervalSeconds).toBe(300);
		expect(parseLaunchdCliArgs(["render"]).explicitStartInterval).toBe(false);
		expect(parseLaunchdCliArgs(["render", "--start-interval=600"])).toMatchObject({
			startIntervalSeconds: 600,
			explicitStartInterval: true,
		});

		const stateDir = createTempStateDir();
		let observedIgnoreFlag: boolean | undefined;
		let observedDryRunSampleFlag: boolean | undefined;

		// 1) --dry-run 即使已绿也输出 dispatchEligibility
		const dryRunGreen = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			dryRun: true,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => null,
				evaluateDispatchEligibility: async (opts) => {
					observedDryRunSampleFlag = opts.sampleHostEvenIfDeltaDeferred;
					return makeEligibility({
						eligible: false,
						mode: null,
						deferReason: "no_new_commits",
						triggerDeferOutcome: "deferred_minimal_delta",
					});
				},
			},
		});
		expect(dryRunGreen.outcome).toBe("already_green");
		expect(observedDryRunSampleFlag).toBe(true);
		expect(dryRunGreen.dispatchEligibility?.deferReason).toBe("no_new_commits");

		// 2) ignoreIdleGate=true 透传并实际发车
		const forcedRes = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: stateDir,
			debounceSeconds: 0,
			ignoreIdleGate: true,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => null,
				evaluateDispatchEligibility: async (opts) => {
					observedIgnoreFlag = opts.ignoreIdleGate;
					return makeEligibility({ eligible: true, mode: "manual_bypass" });
				},
				executeTrain: async () => makeTrainOutput("passed", COMMIT_B, TREE_B, "run-ignore-gate"),
			},
		});
		expect(observedIgnoreFlag).toBe(true);
		expect(forcedRes.outcome).toBe("completed_passed");
		expect(forcedRes.runsExecuted).toBe(1);
		expect(forcedRes.dispatchEligibility?.mode).toBe("manual_bypass");
	});

	it("回退到历史绿灯恢复红灯、文档提交后环境漂移、采样期间并发 --ignore-idle-gate、采样期间分支移动与 train:status 失败短路均正确闭环", async () => {
		// 1) 主线 A 已绿 -> B 失败 -> 回退到 A：evaluateDispatchGate 必须传 recoveryFromFailedLatestRun=true，解除红灯死锁
		const rollbackDir = createTempStateDir();
		let observedRecoveryFlag: boolean | undefined;
		const rollbackRes = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: rollbackDir,
			debounceSeconds: 0,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_A, treeOid: TREE_A }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => ({
					schemaVersion: 1,
					runId: "run-red-b",
					gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
					baseRef: "main",
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					previousWatermarkCommitSha: COMMIT_A,
					targetCommitSha: COMMIT_B,
					targetTreeOid: TREE_B,
					batchedCommitShas: [COMMIT_B],
					status: "failed",
					startedAtIso: "2026-12-14T00:00:00.000Z",
					concludedAtIso: "2026-12-14T00:05:00.000Z",
					stages: [],
					failingTestFiles: ["test/foo.test.ts"],
					receiptPaths: {},
					triageReportPath: null,
				}),
				evaluateDispatchEligibility: async (opts) => {
					observedRecoveryFlag = opts.recoveryFromFailedLatestRun;
					return makeEligibility({
						eligible: Boolean(opts.recoveryFromFailedLatestRun),
						deltaEvaluationReason: "recovery_from_failed_latest_run",
					});
				},
				executeTrain: async () => makeTrainOutput("passed", COMMIT_A, TREE_A, "run-recover-a"),
			},
		});
		expect(observedRecoveryFlag).toBe(true);
		expect(rollbackRes.outcome).toBe("completed_passed");
		expect(rollbackRes.runsExecuted).toBe(1);

		// 2) A 已绿 -> B（新提交）且环境指纹漂移：即使 target !== lastGreenCommitSha，也必须传 environmentChangedSinceWatermark=true
		const envDriftDir = createTempStateDir();
		let observedEnvDriftFlag: boolean | undefined;
		await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: envDriftDir,
			dryRun: true,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_2,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A, ENV_KEY_1),
				readLatestRun: async () => null,
				evaluateDispatchEligibility: async (opts) => {
					observedEnvDriftFlag = opts.environmentChangedSinceWatermark;
					return makeEligibility({ eligible: true, deltaEvaluationReason: "environment_or_receipt_drift" });
				},
			},
		});
		expect(observedEnvDriftFlag).toBe(true);

		// 3) 发车前 1.5s 采样期间并发到达 --ignore-idle-gate：原协调器在采样返回忙后立刻复查 state 并放行执行，绝不搁置
		const raceDir = createTempStateDir();
		let evalStep = 0;
		let concurrentCoalescedOutcome: string | null = null;
		let executedCount = 0;
		const raceRes = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: raceDir,
			debounceSeconds: 0,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => null,
				evaluateDispatchEligibility: async (opts) => {
					evalStep += 1;
					if (opts.ignoreIdleGate) {
						return makeEligibility({ eligible: true, mode: "manual_bypass" });
					}
					if (evalStep === 1) {
						return makeEligibility({ eligible: true, mode: "idle_opportunistic" });
					}
					// 模拟 1.5s 采样窗口中用户并发发起 --ignore-idle-gate
					const manualRes = await runDebouncedMainlineTestTrainTriggerRaw({
						repositoryPath: process.cwd(),
						baseRef: "main",
						stateRootDirectory: raceDir,
						debounceSeconds: 0,
						ignoreIdleGate: true,
						env: {},
						deps: {
							...FORBID_REAL_CLI_DEPS,
							sleep: async () => {},
							readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
							readRuntimeEnvironment: () => ({
								platformKey: "darwin-arm64-node22",
								environmentKeySha256: ENV_KEY_1,
								webEnvironmentKeySha256: null,
							}),
							readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
							readLatestRun: async () => null,
							evaluateDispatchEligibility: async () =>
								makeEligibility({ eligible: true, mode: "manual_bypass" }),
						},
					});
					concurrentCoalescedOutcome = manualRes.outcome;
					return makeEligibility({
						eligible: false,
						mode: null,
						deferReason: "too_many_running_tasks",
						triggerDeferOutcome: "deferred_host_busy",
					});
				},
				executeTrain: async () => {
					executedCount += 1;
					return makeTrainOutput("passed", COMMIT_B, TREE_B, "run-manual-rescued");
				},
			},
		});
		expect(concurrentCoalescedOutcome).toBe("coalesced_into_active_coordinator");
		expect(raceRes.outcome).toBe("completed_passed");
		expect(executedCount).toBe(1);

		// 4) 发车前 1.5s 采样期间主线从 COMMIT_B 移至 COMMIT_C：必须重新针对 COMMIT_C 评估，不拿旧提交评估结果跑新提交
		const moveDir = createTempStateDir();
		let currentCommit = COMMIT_B;
		let currentTree = TREE_B;
		const evaluatedCommits: string[] = [];
		let moveExecuteCalls = 0;
		const moveRes = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: moveDir,
			debounceSeconds: 0,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: currentCommit, treeOid: currentTree }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => null,
				evaluateDispatchEligibility: async (opts) => {
					evaluatedCommits.push(opts.targetCommitSha);
					if (evaluatedCommits.length === 2) {
						// 模拟二次复核采样期间 main 切到了微增量 COMMIT_C
						currentCommit = COMMIT_C;
						currentTree = "cccccccccccccccccccccccccccccccccccccccc";
					}
					if (opts.targetCommitSha === COMMIT_C) {
						return makeEligibility({
							eligible: false,
							mode: null,
							deferReason: "minimal_delta",
							triggerDeferOutcome: "deferred_minimal_delta",
						});
					}
					return makeEligibility({ eligible: true, mode: "idle_opportunistic" });
				},
				executeTrain: async () => {
					moveExecuteCalls += 1;
					return makeTrainOutput("passed", currentCommit, currentTree, "run-should-not-happen");
				},
			},
		});
		expect(evaluatedCommits).toEqual([COMMIT_B, COMMIT_B, COMMIT_C]);
		expect(moveExecuteCalls).toBe(0);
		expect(moveRes.outcome).toBe("deferred_minimal_delta");

		// 5) train:status 的 buildTrainStatusDispatchReadiness 对已记录失败提交准确报 wouldDispatchNow=false & already_failed_recorded
		const statusReadiness = await buildTrainStatusDispatchReadiness({
			repositoryPath: process.cwd(),
			baseRef: "main",
			environmentKeySha256: ENV_KEY_1,
			watermark: makeWatermark(COMMIT_A, TREE_A),
			latestRun: {
				schemaVersion: 1,
				runId: "run-failed-b",
				gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
				baseRef: "main",
				platformKey: "darwin-arm64-node22",
				environmentKeySha256: ENV_KEY_1,
				previousWatermarkCommitSha: COMMIT_A,
				targetCommitSha: COMMIT_B,
				targetTreeOid: TREE_B,
				batchedCommitShas: [COMMIT_B],
				status: "failed",
				startedAtIso: "2026-12-14T00:00:00.000Z",
				concludedAtIso: "2026-12-14T00:05:00.000Z",
				stages: [],
				failingTestFiles: ["test/foo.test.ts"],
				receiptPaths: {},
				triageReportPath: null,
			},
			latestAlert: null,
			deps: {
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readWebEnvironmentKeySha256: () => null,
				evaluateDispatchEligibility: async () => makeEligibility({ eligible: true, mode: "idle_opportunistic" }),
			},
		});
		expect(statusReadiness.alreadyFailedForBaseRef).toBe(true);
		expect(statusReadiness.wouldDispatchNow).toBe(false);
		expect(statusReadiness.deferReason).toBe("already_failed_recorded");
		expect(statusReadiness.mode).toBeNull();

		// 6) 释锁后接续新到达的 --ignore-idle-gate + --force-rerun-failed 时，不残留旧轮 deferred_host_busy 且正常计次、写告警、推消费代数
		const unlockReacquireDir = createTempStateDir();
		let lockAcquireCount = 0;
		let unlockEvalCount = 0;
		let unlockExecuteCount = 0;
		const unlockReacquireRes = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: unlockReacquireDir,
			debounceSeconds: 0,
			maxConsecutiveRuns: 1,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => null,
				acquireCoordinatorLock: async () => {
					lockAcquireCount += 1;
					return {
						acquired: true,
						release: async () => {
							if (lockAcquireCount === 1) {
								// 模拟在释放锁前瞬间到达人工 --ignore-idle-gate --force-rerun-failed 请求
								const statePath = resolveDebouncedTriggerPaths({
									gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
									baseRef: "main",
									platformKey: "darwin-arm64-node22",
									stateRootDirectory: unlockReacquireDir,
								}).stateFilePath;
								const prev = JSON.parse(readFileSync(statePath, "utf8")) as DebouncedTriggerState;
								await writeJsonAtomically(statePath, {
									...prev,
									requestGeneration: prev.requestGeneration + 1,
									ignoreIdleGateRequested: true,
									forceRerunRequested: true,
								});
							}
						},
					};
				},
				evaluateDispatchEligibility: async (opts) => {
					unlockEvalCount += 1;
					if (opts.ignoreIdleGate) {
						return makeEligibility({ eligible: true, mode: "manual_bypass" });
					}
					if (unlockEvalCount === 1) {
						return makeEligibility({ eligible: true, mode: "idle_opportunistic" });
					}
					return makeEligibility({
						eligible: false,
						mode: null,
						deferReason: "too_many_running_tasks",
						triggerDeferOutcome: "deferred_host_busy",
					});
				},
				executeTrain: async () => {
					unlockExecuteCount += 1;
					return makeTrainOutput("failed", COMMIT_B, TREE_B, `run-unlock-fail-${unlockExecuteCount}`);
				},
			},
		});
		expect(lockAcquireCount).toBe(2);
		expect(unlockExecuteCount).toBe(1);
		expect(unlockReacquireRes.outcome).toBe("completed_failed");
		expect(unlockReacquireRes.runsExecuted).toBe(1);
		expect(unlockReacquireRes.lastRunId).toBe("run-unlock-fail-1");
		expect(unlockReacquireRes.alertPath).not.toBeNull();
		const unlockStateAfter = JSON.parse(
			readFileSync(unlockReacquireRes.stateFilePath, "utf8"),
		) as DebouncedTriggerState;
		expect(unlockStateAfter.lastConsumedGeneration).toBe(unlockStateAfter.requestGeneration);

		// 7) 持久化的 --force-rerun-failed 在防抖期间因忙延后后，下一次普通巡检必须拾取它而非被入口 already_failed_recorded 永久搁置
		const persistedForceDir = createTempStateDir();
		let persistedForceEvalCount = 0;
		let persistedForceExecutions = 0;
		const failedRunRecord = {
			schemaVersion: 1 as const,
			runId: "run-failed-existing",
			gitCommonDirectory: resolveGitCommonDirectory(process.cwd()),
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			environmentKeySha256: ENV_KEY_1,
			previousWatermarkCommitSha: COMMIT_A,
			targetCommitSha: COMMIT_B,
			targetTreeOid: TREE_B,
			batchedCommitShas: [COMMIT_B],
			status: "failed" as const,
			startedAtIso: "2026-12-14T00:00:00.000Z",
			concludedAtIso: "2026-12-14T00:05:00.000Z",
			stages: [],
			failingTestFiles: ["test/foo.test.ts"],
			receiptPaths: {},
			triageReportPath: null,
		};
		const firstForceDeferred = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: persistedForceDir,
			debounceSeconds: 0,
			forceRerunFailed: true,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => failedRunRecord,
				evaluateDispatchEligibility: async () => {
					persistedForceEvalCount += 1;
					if (persistedForceEvalCount === 1) return makeEligibility({ eligible: true });
					return makeEligibility({
						eligible: false,
						mode: null,
						deferReason: "host_load_too_high",
						triggerDeferOutcome: "deferred_host_busy",
					});
				},
				executeTrain: async () => {
					persistedForceExecutions += 1;
					return makeTrainOutput("passed", COMMIT_B, TREE_B, "run-force-retry");
				},
			},
		});
		expect(firstForceDeferred.outcome).toBe("deferred_host_busy");
		expect(persistedForceExecutions).toBe(0);

		const secondRoutinePickup = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: persistedForceDir,
			debounceSeconds: 0,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => failedRunRecord,
				evaluateDispatchEligibility: async () => makeEligibility({ eligible: true }),
				executeTrain: async () => {
					persistedForceExecutions += 1;
					return makeTrainOutput("passed", COMMIT_B, TREE_B, "run-force-retry");
				},
			},
		});
		expect(secondRoutinePickup.outcome).toBe("completed_passed");
		expect(persistedForceExecutions).toBe(1);

		// 8) 采样期间分支连续移动超过重试上限（5 次）时，即使带 --ignore-idle-gate 也只抢锁 1 次、不误报 deferred_host_busy 且不反复重入
		const churnDir = createTempStateDir();
		let churnStep = 0;
		let churnExecutions = 0;
		let churnLockCount = 0;
		const churnRes = await runDebouncedMainlineTestTrainTriggerRaw({
			repositoryPath: process.cwd(),
			baseRef: "main",
			stateRootDirectory: churnDir,
			debounceSeconds: 0,
			ignoreIdleGate: true,
			env: {},
			deps: {
				...FORBID_REAL_CLI_DEPS,
				sleep: async () => {},
				acquireCoordinatorLock: async () => {
					churnLockCount += 1;
					return { acquired: true, release: async () => {} };
				},
				readBaseSnapshot: () => {
					churnStep += 1;
					const hex = churnStep.toString(16).padStart(40, "0");
					return { commitSha: hex, treeOid: hex };
				},
				readRuntimeEnvironment: () => ({
					platformKey: "darwin-arm64-node22",
					environmentKeySha256: ENV_KEY_1,
					webEnvironmentKeySha256: null,
				}),
				readWatermark: async () => makeWatermark(COMMIT_A, TREE_A),
				readLatestRun: async () => null,
				evaluateDispatchEligibility: async () => makeEligibility({ eligible: true, mode: "manual_bypass" }),
				executeTrain: async () => {
					churnExecutions += 1;
					return makeTrainOutput("passed", COMMIT_B, TREE_B, "run-churn");
				},
			},
		});
		expect(churnLockCount).toBe(1);
		expect(churnExecutions).toBe(0);
		expect(churnRes.outcome).toBe("deferred_pending_followup");
		expect(churnRes.dispatchEligibility).toBeNull();

		// 9) train:status 在盘上存在未消费 ignoreIdleGateRequested 时与触发器一致报告 wouldDispatchNow=true / manual_bypass
		const statusWithPersistedBypass = await buildTrainStatusDispatchReadiness({
			repositoryPath: process.cwd(),
			baseRef: "main",
			environmentKeySha256: ENV_KEY_1,
			watermark: makeWatermark(COMMIT_A, TREE_A),
			latestRun: null,
			persistedTriggerState: {
				schemaVersion: 1,
				baseRef: "main",
				requestGeneration: 2,
				lastConsumedGeneration: 0,
				observedBaseSha: COMMIT_B,
				firstRequestedAtMs: 1_700_000_000_000,
				lastRequestedAtMs: 1_700_000_001_000,
				debounceUntilMs: 1_700_000_002_000,
				triggerReason: "manual-bypass",
				requestedByPid: process.pid,
				ignoreIdleGateRequested: true,
			},
			deps: {
				readBaseSnapshot: () => ({ commitSha: COMMIT_B, treeOid: TREE_B }),
				readWebEnvironmentKeySha256: () => null,
				evaluateDispatchEligibility: async (opts) =>
					makeEligibility({
						eligible: Boolean(opts.ignoreIdleGate),
						mode: opts.ignoreIdleGate ? "manual_bypass" : null,
						deferReason: opts.ignoreIdleGate ? null : "host_load_too_high",
					}),
			},
		});
		expect(statusWithPersistedBypass.wouldDispatchNow).toBe(true);
		expect(statusWithPersistedBypass.mode).toBe("manual_bypass");
	});
});
