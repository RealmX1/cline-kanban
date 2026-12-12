import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	parseLaunchdCliArgs,
	renderMainlineTrainLaunchdPlistXml,
} from "../../../scripts/install-mainline-test-train-launchd";
import {
	buildEnvWithPreferredNodeBin,
	parseTriggerCliArgs,
} from "../../../scripts/trigger-mainline-test-train-debounced";
import {
	type DebouncedTriggerState,
	doesLaunchdPlistMatchTarget,
	type MainlineTrainAlertRecord,
	resolveDebouncedTriggerPaths,
	runDebouncedMainlineTestTrainTrigger,
} from "../../../src/mainline-test-train/mainline-test-train-debounced-trigger";
import type {
	MainlineTrainRunRecord,
	MainlineTrainWatermarksFile,
	PlatformGreenWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import type { RunMainlineTestTrainWithAutoTriageOutput } from "../../../src/mainline-test-train/run-mainline-test-train-with-auto-triage";
import { resolveGitCommonDirectory } from "../../../src/validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../../../src/validation-cache/validation-cache-io";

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
				executeTrain: async () => {
					trainCalls += 1;
					return makeTrainOutput("failed", COMMIT_A, TREE_A, "run-red-1", {
						failingTestFiles: ["test/runtime/red.test.ts"],
						triageReportPath: "/tmp/triage-red-1.json",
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
				executeTrain: async () => {
					trainCalls += 1;
					// 模拟 runMainlineTestTrain 内部 rev-parse 前一刻 main 前进到 COMMIT_B 并验证了 COMMIT_B
					snapshotSha = COMMIT_B;
					return makeTrainOutput("failed", COMMIT_B, TREE_A, "run-c2-fail", {
						failingTestFiles: ["test/runtime/c2.test.ts"],
						triageReportPath: "/tmp/triage-c2.json",
					});
				},
			},
		});

		expect(result.outcome).toBe("completed_failed");
		expect(result.observedBaseSha).toBe(COMMIT_B);
		expect(trainCalls).toBe(1);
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
				executeTrain: async () => {
					const runSha = commits[commitIndex] ?? COMMIT_C;
					commitIndex += 1;
					if (commitIndex === 1) {
						return makeTrainOutput("failed", runSha, TREE_A, "run-fail-1", {
							failingTestFiles: ["test/runtime/broken.test.ts"],
							triageReportPath: "/tmp/triage-fail-1.json",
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
			expect(alert.triageReportPath).toBe("/tmp/triage-fail-1.json");
			expect(alert.remediationAction).toBe("dispatch_to_active_task");
			expect(alert.resolvedByRunId).toBe("run-pass-2");
		}
	});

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

		expect(xml).toContain("<string>--import</string>");
		expect(xml).toContain("<string>tsx</string>");
		expect(xml).toContain("<key>WorkingDirectory</key>");
		expect(xml).toContain(
			"<string>/Users/realmx/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin:/Users/realmx/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>",
		);
		expect(xml).toContain("/Users/realmx/Documents/GitHub/cline-kanban/.git/packed-refs");
		expect(xml).toContain("<key>StartInterval</key>\n\t<integer>600</integer>");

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
				readLatestRun: async () =>
					manualPassedRunC1.outcome === "already_running" ? null : manualPassedRunC1.runRecord,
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
				readLatestRun: async () =>
					manualPassedRunC1.outcome === "already_running" ? null : manualPassedRunC1.runRecord,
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
				readLatestRun: async () =>
					manualPassedRunC2.outcome === "already_running" ? null : manualPassedRunC2.runRecord,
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
		const failedRecord = failedOutput.result.outcome === "already_running" ? null : failedOutput.result.runRecord;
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
});
