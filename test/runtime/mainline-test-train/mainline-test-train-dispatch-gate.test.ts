import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type CpuInfo, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	DEFAULT_IDLE_DISPATCH_POLICY,
	type MainlineTestTrainPolicyFile,
} from "../../../src/mainline-test-train/base-branch-sync-validation-planner";
import {
	type DeltaSinceLastTrainMeasurement,
	evaluateMainlineTrainDispatchEligibility,
	type GitCommandRunResult,
	type HostSystemIdleSnapshot,
	type LocalKanbanRunningTasksObservation,
	measureDeltaSinceLastTrain,
	observeLocalKanbanRunningTasks,
	parseGitDiffNumstatZ,
	parseLinuxProcStatProcessRuntime,
	sampleHostSystemIdleSnapshot,
} from "../../../src/mainline-test-train/mainline-test-train-dispatch-gate";
import type {
	MainlineTrainRunRecord,
	PlatformGreenWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	observeTrainOutcome,
	pendingBatchSince,
	readDispatchHistory,
	recordDispatchStart,
	registerTrain,
	trainRetry,
} from "../../../src/mainline-test-train/train-supervision";
import { WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME } from "../../../src/state/workspace-state-snapshot-storage";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	ALL_HOST_TEST_RESOURCE_POOLS,
	type HostTestResourceGateActivitySnapshot,
	type HostTestResourcePool,
	type HostTestResourcePoolActivity,
} from "../../utilities/host-test-resource-concurrency-gate";

const COMMIT_BASE = "1111111111111111111111111111111111111111";
const COMMIT_HEAD = "2222222222222222222222222222222222222222";
const COMMIT_RUN = "3333333333333333333333333333333333333333";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeBoard(
	columns: Partial<
		Record<
			"backlog" | "in_progress" | "review" | "validation" | "trash",
			Array<{ id: string; mainTaskConversationSessionId?: string }>
		>
	>,
): RuntimeBoardData {
	const makeCard = (entry: { id: string; mainTaskConversationSessionId?: string }) => ({
		id: entry.id,
		title: `task ${entry.id}`,
		prompt: `task ${entry.id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...(entry.mainTaskConversationSessionId
			? { mainTaskConversationSessionId: entry.mainTaskConversationSessionId }
			: {}),
	});
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: (columns.backlog ?? []).map(makeCard) },
			{ id: "in_progress", title: "In Progress", cards: (columns.in_progress ?? []).map(makeCard) },
			{ id: "review", title: "Review", cards: (columns.review ?? []).map(makeCard) },
			{ id: "validation", title: "Validation", cards: (columns.validation ?? []).map(makeCard) },
			{ id: "trash", title: "已结案", cards: (columns.trash ?? []).map(makeCard) },
		],
	};
}

function makeSessionSummary(
	overrides: Partial<RuntimeTaskSessionSummary> & { taskId: string },
): RuntimeTaskSessionSummary {
	return {
		taskId: overrides.taskId,
		state: overrides.state ?? "running",
		agentId: overrides.agentId ?? "codex",
		workspacePath: overrides.workspacePath ?? "/tmp/repo",
		pid: overrides.pid === undefined ? 40_001 : overrides.pid,
		startedAt: overrides.startedAt === undefined ? 1_700_000_000_000 : overrides.startedAt,
		updatedAt: overrides.updatedAt ?? 1_700_000_001_000,
		lastOutputAt: overrides.lastOutputAt ?? 1_700_000_001_000,
		reviewReason: overrides.reviewReason ?? null,
		exitCode: overrides.exitCode ?? null,
		lastHookAt: overrides.lastHookAt ?? null,
		latestHookActivity: overrides.latestHookActivity ?? null,
		warningMessage: overrides.warningMessage ?? null,
		latestTurnCheckpoint: overrides.latestTurnCheckpoint ?? null,
		previousTurnCheckpoint: overrides.previousTurnCheckpoint ?? null,
		...(overrides.turnOwner !== undefined ? { turnOwner: overrides.turnOwner } : {}),
		...(overrides.liveness !== undefined ? { liveness: overrides.liveness } : {}),
		...(overrides.userTurnKind !== undefined ? { userTurnKind: overrides.userTurnKind } : {}),
		...(overrides.taskConversationSessionMetadata !== undefined
			? { taskConversationSessionMetadata: overrides.taskConversationSessionMetadata }
			: {}),
	};
}

function writeWorkspaceIndex(runtimeHome: string, workspaceIds: readonly string[]): void {
	const workspacesDir = join(runtimeHome, "workspaces");
	mkdirSync(workspacesDir, { recursive: true });
	const entries: Record<string, { workspaceId: string; repoPath: string }> = {};
	const repoPathToId: Record<string, string> = {};
	for (const id of workspaceIds) {
		const repoPath = `/tmp/fake-repo-${id}`;
		entries[id] = { workspaceId: id, repoPath };
		repoPathToId[repoPath] = id;
	}
	writeFileSync(
		join(workspacesDir, "index.json"),
		JSON.stringify({ version: 1, entries, repoPathToId }, null, 2),
		"utf8",
	);
}

function writeWorkspaceProjection(
	runtimeHome: string,
	workspaceId: string,
	board: RuntimeBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
): void {
	const dir = join(runtimeHome, "workspaces", workspaceId);
	mkdirSync(dir, { recursive: true });
	const commitId = "11111111-1111-4111-8111-111111111111";
	writeFileSync(join(dir, "board.json"), JSON.stringify(board), "utf8");
	writeFileSync(join(dir, "sessions.json"), JSON.stringify(sessions), "utf8");
	writeFileSync(
		join(dir, "meta.json"),
		JSON.stringify({ revision: 1, updatedAt: 1_700_000_000_000, workspaceStateSnapshotCommitId: commitId }),
		"utf8",
	);
}

function makeCpuCores(count: number, idle: number, busy: number): CpuInfo[] {
	return Array.from({ length: count }, () => ({
		model: "Apple M2 Max",
		speed: 3500,
		times: { user: busy, nice: 0, sys: 0, idle, irq: 0 },
	}));
}

function makeGateActivity(busy: boolean): HostTestResourceGateActivitySnapshot {
	const pools = {} as Record<HostTestResourcePool, HostTestResourcePoolActivity>;
	for (const pool of ALL_HOST_TEST_RESOURCE_POOLS) {
		pools[pool] = {
			pool,
			limit: pool === "light-test" ? 3 : pool === "typecheck" ? 2 : 1,
			activeSlots: busy && pool === "heavy-test" ? 1 : 0,
			queuedWaiters: 0,
			activeCommands: busy && pool === "heavy-test" ? ["vitest-root"] : [],
			queuedCommands: [],
		};
	}
	return {
		gateRootDirectory: "/tmp/isolated-gate",
		busy,
		totalActiveSlots: busy ? 1 : 0,
		totalQueuedWaiters: 0,
		unreadablePools: [],
		inspectErrors: [],
		pools,
	};
}

function makeWatermark(overrides?: Partial<PlatformGreenWatermark>): PlatformGreenWatermark {
	return {
		platformKey: "darwin-arm64-node22",
		osPlatform: "darwin",
		cpuArch: "arm64",
		nodeVersion: "v22.23.4",
		environmentKeySha256: "e".repeat(64),
		lastGreenCommitSha: COMMIT_BASE,
		lastGreenTreeOid: "a".repeat(40),
		lastGreenContentManifestSha256: "c".repeat(64),
		verifiedAtIso: "2026-12-14T00:00:00.000Z",
		trainRunId: "train-green-1",
		receiptPaths: {},
		...overrides,
	};
}

function makeLatestRun(overrides?: Partial<MainlineTrainRunRecord>): MainlineTrainRunRecord {
	return {
		schemaVersion: 1,
		runId: "train-run-1",
		gitCommonDirectory: "/tmp/repo/.git",
		baseRef: "main",
		platformKey: "darwin-arm64-node22",
		environmentKeySha256: "e".repeat(64),
		previousWatermarkCommitSha: null,
		targetCommitSha: COMMIT_RUN,
		targetTreeOid: "b".repeat(40),
		batchedCommitShas: [COMMIT_RUN],
		status: "failed",
		startedAtIso: "2026-12-14T00:00:00.000Z",
		concludedAtIso: "2026-12-14T00:05:00.000Z",
		stages: [],
		failingTestFiles: ["test/foo.test.ts"],
		receiptPaths: {},
		triageReportPath: null,
		...overrides,
	};
}

const TEST_POLICY: MainlineTestTrainPolicyFile = {
	schemaVersion: 1,
	enabled: true,
	maxStaleTrainAgeHours: 24,
	highBlastRadiusPathGlobs: ["package.json", "src/mainline-test-train/**"],
	contractFastGatePathGlobs: ["src/core/api-contract.ts"],
	platformSpecificPathGlobs: ["packages/desktop/**"],
	idleDispatchPolicy: { ...DEFAULT_IDLE_DISPATCH_POLICY },
};

describe("mainline-test-train-dispatch-gate", () => {
	describe("observeLocalKanbanRunningTasks", () => {
		it("index.json 缺失时视为 0 个运行中任务，绝不报 unavailable", async () => {
			const isolatedHome = createTempDir("dispatch-gate-empty-home-");
			const obs = await observeLocalKanbanRunningTasks({ runtimeHome: isolatedHome });
			expect(obs.status).toBe("ok");
			expect(obs.runningTaskCount).toBe(0);
			expect(obs.workspaceCount).toBe(0);
			expect(obs.unavailableReason).toBeNull();
		});

		it("index.json 损坏或非对象、以及已注册工作区快照损坏时均 fail-closed 返回 unavailable", async () => {
			const brokenJsonHome = createTempDir("dispatch-gate-broken-index-");
			mkdirSync(join(brokenJsonHome, "workspaces"), { recursive: true });
			writeFileSync(join(brokenJsonHome, "workspaces", "index.json"), "{not-valid-json", "utf8");
			const brokenObs = await observeLocalKanbanRunningTasks({ runtimeHome: brokenJsonHome });
			expect(brokenObs.status).toBe("unavailable");
			expect(brokenObs.runningTaskCount).toBeNull();

			const arrayIndexHome = createTempDir("dispatch-gate-array-index-");
			mkdirSync(join(arrayIndexHome, "workspaces"), { recursive: true });
			writeFileSync(join(arrayIndexHome, "workspaces", "index.json"), "[]", "utf8");
			const arrayObs = await observeLocalKanbanRunningTasks({ runtimeHome: arrayIndexHome });
			expect(arrayObs.status).toBe("unavailable");

			const brokenWorkspaceHome = createTempDir("dispatch-gate-broken-ws-");
			writeWorkspaceIndex(brokenWorkspaceHome, ["proj-bad"]);
			mkdirSync(join(brokenWorkspaceHome, "workspaces", "proj-bad"), { recursive: true });
			writeFileSync(join(brokenWorkspaceHome, "workspaces", "proj-bad", "sessions.json"), "{bad", "utf8");
			writeFileSync(
				join(brokenWorkspaceHome, "workspaces", "proj-bad", "meta.json"),
				JSON.stringify({ revision: 1, updatedAt: 1_700_000_000_000 }),
				"utf8",
			);
			const badWsObs = await observeLocalKanbanRunningTasks({ runtimeHome: brokenWorkspaceHome });
			expect(badWsObs.status).toBe("unavailable");
			expect(badWsObs.unavailableReason).toContain("proj-bad");
		});

		it("通过 resolveSessionFacets 跨项目统计活跃主/侧/主页代理会话，排除 trash、详情/首页终端、死 PID 与 PID 复用，并支持 journal 日志与空目录", async () => {
			const home = createTempDir("dispatch-gate-multi-ws-");
			writeWorkspaceIndex(home, ["proj-a", "proj-b", "proj-empty"]);

			// proj-a: 常规 projection 快照
			const boardA = makeBoard({
				in_progress: [{ id: "card-live" }, { id: "card-retrying" }, { id: "card-legacy" }],
				trash: [{ id: "card-done", mainTaskConversationSessionId: "session-done-main" }],
			});
			const baseStart = 1_700_000_000_000;
			const sessionsA: Record<string, RuntimeTaskSessionSummary> = {
				// 1) 真实存活主会话（含完整三 facet）
				"card-live": makeSessionSummary({
					taskId: "card-live",
					state: "running",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_001,
					startedAt: baseStart,
				}),
				// 2) 真实存活侧会话（collaborator）
				"card-live-peer": makeSessionSummary({
					taskId: "card-live-peer",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_002,
					startedAt: baseStart,
					taskConversationSessionMetadata: {
						workspaceTaskId: "card-live",
						taskConversationSessionRole: "task_collaborator",
						taskConversationSessionContextSource: "forked_from_main_current_turn",
						parentTaskConversationSessionId: "card-live",
						mainSessionOriginTurnNumber: 1,
						mainSessionOriginUserMessagePreview: null,
						latestUserMessagePreview: null,
					},
				}),
				// 3) 仅带 legacy state=running（缺三 facet），由 resolveSessionFacets 自动派生为 agent+live
				"card-legacy": makeSessionSummary({
					taskId: "card-legacy",
					state: "running",
					pid: 10_003,
					startedAt: baseStart,
				}),
				// 4) 重试态（legacy state 仍为 running，但 facet 为 liveness=retrying），必须经 resolveSessionFacets 排除
				"card-retrying": makeSessionSummary({
					taskId: "card-retrying",
					state: "running",
					turnOwner: "agent",
					liveness: "retrying",
					userTurnKind: null,
					pid: 10_004,
					startedAt: baseStart,
				}),
				// 5) trash 结案卡（即便是 live + 活 PID 也必须排除）
				"session-done-main": makeSessionSummary({
					taskId: "session-done-main",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_005,
					startedAt: baseStart,
				}),
				// 6) trash 结案卡名下的侧会话也要排除
				"card-done-side": makeSessionSummary({
					taskId: "card-done-side",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_006,
					startedAt: baseStart,
					taskConversationSessionMetadata: {
						workspaceTaskId: "card-done",
						taskConversationSessionRole: "by_the_way",
						taskConversationSessionContextSource: "forked_from_main_current_turn",
						parentTaskConversationSessionId: "session-done-main",
						mainSessionOriginTurnNumber: 1,
						mainSessionOriginUserMessagePreview: null,
						latestUserMessagePreview: null,
					},
				}),
				// 7) 详情用户终端与首页用户终端均排除
				"__detail_terminal__:card-live": makeSessionSummary({
					taskId: "__detail_terminal__:card-live",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_007,
					startedAt: baseStart,
				}),
				__home_terminal__: makeSessionSummary({
					taskId: "__home_terminal__",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_008,
					startedAt: baseStart,
				}),
				// 8) 死 PID 残留排除
				"card-dead-pid": makeSessionSummary({
					taskId: "card-dead-pid",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_009,
					startedAt: baseStart,
				}),
				// 9) PID 被新进程复用（启动时间漂移超过 120s）排除
				"card-reused-pid": makeSessionSummary({
					taskId: "card-reused-pid",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 10_010,
					startedAt: baseStart,
				}),
			};
			writeWorkspaceProjection(home, "proj-a", boardA, sessionsA);

			// proj-b: 未投影完的 journal 提交日志，含主页侧边栏代理会话（计入活跃代理会话）
			const homeAgentSessionId = `${"__home"}_agent__:proj-b:codex`;
			const boardB = makeBoard({ in_progress: [] });
			const sessionsB: Record<string, RuntimeTaskSessionSummary> = {
				[homeAgentSessionId]: makeSessionSummary({
					taskId: homeAgentSessionId,
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 20_001,
					startedAt: baseStart,
				}),
			};
			const projBDir = join(home, "workspaces", "proj-b");
			mkdirSync(projBDir, { recursive: true });
			const commitIdB = "22222222-2222-4222-8222-222222222222";
			writeFileSync(
				join(projBDir, WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME),
				JSON.stringify({
					schemaVersion: 1,
					workspaceId: "proj-b",
					workspaceStateSnapshotCommitId: commitIdB,
					boardJsonText: JSON.stringify(boardB),
					sessionsJsonText: JSON.stringify(sessionsB),
					meta: {
						revision: 2,
						updatedAt: baseStart,
						workspaceStateSnapshotCommitId: commitIdB,
					},
				}),
				"utf8",
			);

			// proj-empty: 目录存在但未初始化（0 任务，不报错）
			mkdirSync(join(home, "workspaces", "proj-empty"), { recursive: true });

			const obs = await observeLocalKanbanRunningTasks({
				runtimeHome: home,
				deps: {
					observeSessionProcesses: (pids) => {
						const map = new Map<number, { alive: boolean; startedAtEpochMs: number | null }>();
						for (const pid of pids) {
							if (pid === 10_009) {
								map.set(pid, { alive: false, startedAtEpochMs: null });
							} else if (pid === 10_010) {
								map.set(pid, { alive: true, startedAtEpochMs: baseStart + 600_000 });
							} else {
								map.set(pid, { alive: true, startedAtEpochMs: baseStart + 5_000 });
							}
						}
						return map;
					},
				},
			});

			expect(obs.status).toBe("ok");
			expect(obs.workspaceCount).toBe(3);
			expect(obs.runningTaskCount).toBe(4);
			expect(obs.runningSessions.map((entry) => entry.sessionTaskId).sort()).toEqual(
				[homeAgentSessionId, "card-legacy", "card-live", "card-live-peer"].sort(),
			);
			expect(obs.excludedTrashCount).toBe(2);
			expect(obs.excludedShellTerminalCount).toBe(2);
			expect(obs.excludedStalePidCount).toBe(2);
		});

		it("过滤跨工作区串写会话、对自身 PID 同样执行启动时间防复用校验，并解析 Linux /proc/<pid>/stat 启动时间", async () => {
			// 1) Linux /proc/<pid>/stat 解析（含含空格与括号的 comm、僵尸 Z、以及 btime+starttime 毫秒换算）
			const bootSec = 1_700_000_000;
			const fieldsAfterComm = Array.from({ length: 22 }, (_, i) => (i === 0 ? "S" : i === 19 ? "12345" : "0"));
			const statLine = `42 (node (worker)) ${fieldsAfterComm.join(" ")}`;
			expect(parseLinuxProcStatProcessRuntime(statLine, bootSec, 100)).toEqual({
				alive: true,
				startedAtEpochMs: (bootSec + 123.45) * 1000,
			});
			const zombieLine = `43 (defunct) Z ${Array.from({ length: 21 }, () => "0").join(" ")}`;
			expect(parseLinuxProcStatProcessRuntime(zombieLine, bootSec, 100).alive).toBe(false);

			// 2) 同一主页代理会话被历史串写进三个工作区时，过滤归属并去重仅计 1 次；
			//    同时验证 PID 等于当前探针 process.pid 但 startedAt 是一天前的旧会话会被准确识别为 PID 复用并剔除
			const home = createTempDir("dispatch-gate-cross-ws-dedupe-");
			writeWorkspaceIndex(home, ["proj-owner", "proj-copy-1", "proj-copy-2"]);
			const homeAgentOwnerId = `${"__home"}_agent__:proj-owner:codex`;
			const nowMs = Date.now();
			const staleOneDayAgoMs = nowMs - 86_400_000;
			const emptyBoard = makeBoard({});

			writeWorkspaceProjection(home, "proj-owner", emptyBoard, {
				[homeAgentOwnerId]: makeSessionSummary({
					taskId: homeAgentOwnerId,
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 30_001,
					startedAt: nowMs,
				}),
				"card-self-pid-reused": makeSessionSummary({
					taskId: "card-self-pid-reused",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: process.pid,
					startedAt: staleOneDayAgoMs,
				}),
			});
			// 另两个工作区盘上残留同一个主页代理的串写副本
			for (const copyId of ["proj-copy-1", "proj-copy-2"]) {
				writeWorkspaceProjection(home, copyId, emptyBoard, {
					[homeAgentOwnerId]: makeSessionSummary({
						taskId: homeAgentOwnerId,
						turnOwner: "agent",
						liveness: "live",
						userTurnKind: null,
						pid: 30_001,
						startedAt: nowMs,
					}),
				});
			}

			const obs = await observeLocalKanbanRunningTasks({
				runtimeHome: home,
				deps: {
					observeSessionProcesses: () =>
						new Map([
							[30_001, { alive: true, startedAtEpochMs: nowMs }],
							[process.pid, { alive: true, startedAtEpochMs: nowMs }],
						]),
				},
			});
			expect(obs.status).toBe("ok");
			expect(obs.runningTaskCount).toBe(1);
			expect(obs.runningSessions).toHaveLength(1);
			expect(obs.runningSessions[0]?.workspaceId).toBe("proj-owner");
			expect(obs.excludedStalePidCount).toBe(1);

			// 3) 原项目 inplace 会话已交还用户（updatedAt 更新、turnOwner=user），另一项目残留旧 running 副本（同 pid/taskId）时，
			//    必须以最新 updatedAt 为准，不得被陈旧副本算作活跃运行任务
			const staleCopyHome = createTempDir("dispatch-gate-stale-copy-");
			writeWorkspaceIndex(staleCopyHome, ["proj-real", "proj-stale-copy"]);
			writeWorkspaceProjection(staleCopyHome, "proj-real", emptyBoard, {
				"inplace-card-1": makeSessionSummary({
					taskId: "inplace-card-1",
					state: "awaiting_review",
					turnOwner: "user",
					liveness: "live",
					userTurnKind: "review",
					pid: 31_001,
					startedAt: nowMs,
					updatedAt: nowMs + 5_000,
				}),
			});
			writeWorkspaceProjection(staleCopyHome, "proj-stale-copy", emptyBoard, {
				"inplace-card-1": makeSessionSummary({
					taskId: "inplace-card-1",
					state: "running",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					pid: 31_001,
					startedAt: nowMs,
					updatedAt: nowMs + 1_000,
				}),
			});
			const staleCopyObs = await observeLocalKanbanRunningTasks({
				runtimeHome: staleCopyHome,
				deps: {
					observeSessionProcesses: () => new Map([[31_001, { alive: true, startedAtEpochMs: nowMs }]]),
				},
			});
			expect(staleCopyObs.status).toBe("ok");
			expect(staleCopyObs.runningTaskCount).toBe(0);

			// 4) 跨项目原样副本（updatedAt 完全相同）：排序靠前的非属主项目没有该卡片，排序靠后的属主项目已将其移入 trash；
			//    去重必须优先采信属主看板的 trash 记录，返回 0 个运行任务
			const trashTieHome = createTempDir("dispatch-gate-trash-tie-");
			writeWorkspaceIndex(trashTieHome, ["a-copy-without-card", "z-owner-with-trash"]);
			const tiedSummary = makeSessionSummary({
				taskId: "tied-trash-card",
				state: "running",
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
				pid: 32_001,
				startedAt: nowMs,
				updatedAt: nowMs + 2_000,
			});
			writeWorkspaceProjection(trashTieHome, "a-copy-without-card", emptyBoard, {
				"tied-trash-card": tiedSummary,
			});
			writeWorkspaceProjection(
				trashTieHome,
				"z-owner-with-trash",
				makeBoard({ trash: [{ id: "tied-trash-card" }] }),
				{
					"tied-trash-card": tiedSummary,
				},
			);
			const trashTieObs = await observeLocalKanbanRunningTasks({
				runtimeHome: trashTieHome,
				deps: {
					observeSessionProcesses: () => new Map([[32_001, { alive: true, startedAtEpochMs: nowMs }]]),
				},
			});
			expect(trashTieObs.status).toBe("ok");
			expect(trashTieObs.runningTaskCount).toBe(0);
			expect(trashTieObs.excludedTrashCount).toBe(1);
		});
	});

	describe("sampleHostSystemIdleSnapshot", () => {
		it("通过双点 os.cpus() 计算真实 CPU 空闲率并整合 loadavg 与测试闸门状态", async () => {
			const samples = [makeCpuCores(12, 1000, 500), makeCpuCores(12, 1800, 700)];
			let sampleIdx = 0;
			let sleptMs = -1;

			const snap = await sampleHostSystemIdleSnapshot({
				sampleDurationMs: 1500,
				deps: {
					readCpuTimes: () => samples[sampleIdx++] ?? samples[1] ?? makeCpuCores(12, 1800, 700),
					sleep: async (ms) => {
						sleptMs = ms;
					},
					readLoadAvg: () => [2.4, 3.6, 4.8],
					inspectHostTestGate: () => makeGateActivity(false),
				},
			});

			expect(sleptMs).toBe(1500);
			expect(snap.cpuCount).toBe(12);
			expect(snap.normalizedLoad1m).toBe(0.2);
			expect(snap.normalizedLoad5m).toBe(0.3);
			// 每核 deltaIdle=800, deltaBusy=200 => idle=80%
			expect(snap.cpuIdlePercent).toBe(80);
			expect(snap.testGate.busy).toBe(false);
		});

		it("双点采样总 tick 差 <= 0 时保守返回 cpuIdlePercent=0", async () => {
			const same = makeCpuCores(8, 1000, 500);
			const snap = await sampleHostSystemIdleSnapshot({
				sampleDurationMs: 100,
				deps: {
					readCpuTimes: () => same,
					sleep: async () => {},
					readLoadAvg: () => [0.8, 0.8, 0.8],
					inspectHostTestGate: () => makeGateActivity(false),
				},
			});
			expect(snap.cpuIdlePercent).toBe(0);
		});
	});

	describe("measureDeltaSinceLastTrain & parseGitDiffNumstatZ", () => {
		it("parseGitDiffNumstatZ 正确解析普通、二进制及 rename 条目", () => {
			const raw = ["12\t4\tsrc/foo.ts", "-\t-\tassets/logo.png", "3\t1\t", "old/a.ts", "new/b.ts", ""].join(
				"\u0000",
			);
			expect(parseGitDiffNumstatZ(raw)).toEqual([
				{ filePath: "src/foo.ts", addedLines: 12, deletedLines: 4 },
				{ filePath: "assets/logo.png", addedLines: 0, deletedLines: 0 },
				{ filePath: "new/b.ts", addedLines: 3, deletedLines: 1 },
				{ filePath: "old/a.ts", addedLines: 0, deletedLines: 0 },
			]);
		});

		it("优先以平台绿灯水位为基准统计提交、代码文件、代码行数与高风险路径", () => {
			const runGit = (args: readonly string[]): GitCommandRunResult => {
				if (args[0] === "merge-base") return { status: 0, stdout: "", stderr: "" };
				if (args[0] === "rev-list") return { status: 0, stdout: "3\n", stderr: "" };
				if (args[0] === "diff") {
					return {
						status: 0,
						stdout: ["25\t5\tsrc/core/api-contract.ts", "100\t10\tdocs/guide.md", "12\t3\tsrc/foo.ts", ""].join(
							"\u0000",
						),
						stderr: "",
					};
				}
				return { status: 1, stdout: "", stderr: "unexpected" };
			};

			const delta = measureDeltaSinceLastTrain({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark({ verifiedAtIso: "2026-12-13T12:00:00.000Z" }),
				latestRun: null,
				policy: TEST_POLICY,
				nowMs: Date.parse("2026-12-14T00:00:00.000Z"),
				deps: { runGit },
			});

			expect(delta.baselineSource).toBe("platform_green_watermark");
			expect(delta.baselineCommitSha).toBe(COMMIT_BASE);
			expect(delta.isColdStart).toBe(false);
			expect(delta.ancestryIntact).toBe(true);
			expect(delta.firstParentCommitCount).toBe(3);
			expect(delta.changedFileCount).toBe(3);
			expect(delta.codeChangedFileCount).toBe(2);
			expect(delta.codeChangedLines).toBe(45);
			expect(delta.totalChangedLines).toBe(155);
			expect(delta.touchesElevatedRiskPath).toBe(true);
			expect(delta.elevatedRiskMatchedFiles).toEqual(["src/core/api-contract.ts"]);
			expect(delta.docsOnly).toBe(false);
			expect(delta.ageSinceLastGreenHours).toBe(12);
		});

		it("无绿灯水位时仍从失败提交开始下一批；rebase 祖先断裂标 ancestryIntact=false", () => {
			const deltaCold = measureDeltaSinceLastTrain({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: null,
				latestRun: makeLatestRun({ targetCommitSha: COMMIT_RUN }),
				policy: TEST_POLICY,
				deps: {
					runGit: (args) => {
						if (args[0] === "merge-base") return { status: 0, stdout: "", stderr: "" };
						if (args[0] === "rev-list") return { status: 0, stdout: "1\n", stderr: "" };
						return { status: 0, stdout: "2\t1\tsrc/tiny.ts\0", stderr: "" };
					},
				},
			});
			expect(deltaCold.baselineSource).toBe("latest_run_fallback");
			expect(deltaCold.baselineCommitSha).toBe(COMMIT_RUN);
			expect(deltaCold.isColdStart).toBe(false);
			expect(deltaCold.ageSinceLastGreenHours).toBeNull();

			const deltaBroken = measureDeltaSinceLastTrain({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					runGit: () => ({ status: 1, stdout: "", stderr: "" }),
				},
			});
			expect(deltaBroken.ancestryIntact).toBe(false);
			expect(deltaBroken.isColdStart).toBe(false);
		});
	});

	describe("evaluateMainlineTrainDispatchEligibility", () => {
		const batchPolicy = { minimumEffectiveCommits: 5, maxWaitMinutes: 120 };

		it("合并独有的净变化开始计时，旧观察不能覆盖新批次，绿线推进只保留未完成的提交", async () => {
			const scope = {
				gitCommonDirectory: createTempDir("git-clock-"),
				stateRootDirectory: createTempDir("clock-"),
				baseRef: "main",
				platformKey: "darwin-arm64-node22",
			};
			const clock = (commits: string[], at: number, base: string | null) =>
				pendingBatchSince(scope, commits, at, base, true);
			expect(await clock([], 1, COMMIT_BASE)).toBe(1);
			expect(await clock([COMMIT_HEAD], 5, COMMIT_BASE)).toBe(1);
			await clock([], 2, null);
			expect(await clock([COMMIT_HEAD], 6, COMMIT_RUN)).toBe(5);
			await clock([], 7, null);
			expect(await clock([COMMIT_HEAD], 9, COMMIT_RUN)).toBe(9);
		});

		function makeDelta(overrides?: Partial<DeltaSinceLastTrainMeasurement>): DeltaSinceLastTrainMeasurement {
			return {
				targetCommitSha: COMMIT_HEAD,
				baselineCommitSha: COMMIT_BASE,
				baselineSource: "platform_green_watermark",
				isColdStart: false,
				ancestryIntact: true,
				environmentChangedSinceWatermark: false,
				recoveryFromFailedLatestRun: false,
				firstParentCommitCount: 2,
				changedFileCount: 3,
				codeChangedFileCount: 3,
				totalChangedLines: 80,
				codeChangedLines: 80,
				touchesElevatedRiskPath: false,
				elevatedRiskMatchedFiles: [],
				docsOnly: false,
				ageSinceLastGreenHours: 2,
				...overrides,
			};
		}

		function makeRunning(count: number): LocalKanbanRunningTasksObservation {
			return {
				status: "ok",
				runtimeHome: "/tmp/home",
				workspaceCount: 2,
				runningTaskCount: count,
				runningSessions: [],
				excludedStalePidCount: 0,
				excludedTrashCount: 0,
				excludedShellTerminalCount: 0,
				unavailableReason: null,
			};
		}

		function makeIdleHost(overrides?: Partial<HostSystemIdleSnapshot>): HostSystemIdleSnapshot {
			return {
				cpuCount: 12,
				load1m: 2.4,
				load5m: 3.0,
				load15m: 3.0,
				normalizedLoad1m: 0.2,
				normalizedLoad5m: 0.25,
				cpuIdlePercent: 82,
				cpuSampleDurationMs: 1500,
				testGate: makeGateActivity(false),
				...overrides,
			};
		}

		it("重启保留普通间隔和复验去重，十提交、六小时和三小时间隔均含边界", async () => {
			const scope = {
				gitCommonDirectory: createTempDir("git-interval-"),
				stateRootDirectory: createTempDir("interval-"),
				baseRef: "main",
				platformKey: "darwin-arm64-node22",
			};
			const minute = 60_000;
			const evaluate = async (count: number, at: number, inFlight = false) =>
				evaluateMainlineTrainDispatchEligibility({
					repositoryPath: "/tmp/repo",
					targetCommitSha: COMMIT_HEAD,
					watermark: makeWatermark(),
					latestRun: null,
					nowMs: at * minute,
					history: { ...(await readDispatchHistory(scope)), inFlight },
					deps: { measureDelta: () => makeDelta({ effectiveCommitCount: count, pendingSinceMs: 0 }) },
				});
			expect((await evaluate(9, 359)).eligible).toBe(false);
			expect((await evaluate(9, 360)).eligible).toBe(true);
			expect((await evaluate(10, 1, true)).eligible).toBe(false);
			expect((await evaluate(10, 1)).eligible).toBe(true);
			const run = async (id: string, kind: "interrupted" | "green" | "failed", fix?: string) => {
				const slot = await registerTrain(scope, id, COMMIT_HEAD, false);
				if (!slot.acquired) throw new Error("未取得隔离执行锁");
				try {
					const accepted = await recordDispatchStart(scope, id, minute, 180, "snapshot", fix);
					if (accepted)
						await observeTrainOutcome(scope, {
							target: COMMIT_HEAD,
							snapshot: "snapshot",
							started: minute,
							kind,
							runId: id,
						});
					return accepted;
				} finally {
					await slot.release();
				}
			};
			expect(await run("aborted", "interrupted")).toBe(true);
			expect((await readDispatchHistory(scope)).lastOrdinaryStart).toBeUndefined();
			expect(await trainRetry(scope, "snapshot")).toMatchObject({ attempts: 1, kind: "interrupted" });
			expect(await run("first", "green")).toBe(true);
			expect(await run("aborted-fix", "interrupted", "failure:fix")).toBe(true);
			expect((await readDispatchHistory(scope)).lastFix).toBeUndefined();
			expect(await run("fix", "failed", "failure:fix")).toBe(true);
			expect(await run("duplicate", "green", "failure:fix")).toBe(false);
			expect(await evaluate(10, 180)).toMatchObject({
				deferReason: "minimum_interval",
				delta: { earliestDispatchMs: 181 * minute },
			});
			expect((await evaluate(10, 181)).eligible).toBe(true);
		});

		it("回放 12 月 22 日 00–16 时本机 main 的 11 次快进与 24 个有效提交", async () => {
			// main reflog c26cab7de..812bf3f9b，各次落地范围单独测量有效提交，时间为 UTC+8。
			const sample = [
				["02:15", 3],
				["02:31", 2],
				["03:43", 1],
				["04:16", 2],
				["06:14", 2],
				["06:19", 1],
				["08:56", 3],
				["09:21", 3],
				["11:01", 1],
				["12:16", 4],
				["14:26", 2],
			] as const;
			let count = 0;
			let first: number | undefined;
			let lastOrdinaryStart: number | undefined;
			const dispatched: string[] = [];
			for (const [time, commits] of sample) {
				const nowMs = Date.parse(`2026-12-22T${time}:00+08:00`);
				count += commits;
				first ??= nowMs;
				const result = await evaluateMainlineTrainDispatchEligibility({
					repositoryPath: "/tmp/repo",
					targetCommitSha: COMMIT_HEAD,
					watermark: makeWatermark(),
					latestRun: null,
					nowMs,
					history: { lastOrdinaryStart, inFlight: false },
					deps: { measureDelta: () => makeDelta({ effectiveCommitCount: count, pendingSinceMs: first }) },
				});
				if (result.eligible) {
					dispatched.push(time);
					count = 0;
					first = undefined;
					lastOrdinaryStart = nowMs;
				}
			}
			expect(dispatched).toEqual(["06:14", "12:16"]);
			expect(count).toBe(2);
		});

		it.each([
			[9, 119, false],
			[10, 1, true],
			[9, 120, true],
		] as const)("自定义两小时上限下 %i 次有效提交等待 %i 分钟", async (count, minutes, eligible) => {
			const result = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				idlePolicy: { minimumEffectiveCommits: 10, maxWaitMinutes: 120 },
				nowMs: 1000 + minutes * 60_000,
				batchClock: async () => 1000,
				deps: { measureDelta: () => makeDelta({ effectiveCommitCount: count, pendingCommitShas: [COMMIT_HEAD] }) },
			});
			expect(result.eligible).toBe(eligible);
		});

		it("合并带入的有效提交逐个计数，等待从首次观察主线有效改动开始，满五次或两小时即可发车", async () => {
			const fixture = createIsolatedGitTestWorkspaceFixture();
			const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo", initialBranchName: "main" });
			const landedAt = Date.parse("2026-12-14T12:00:00Z");
			const atMinute = (offset: number) => landedAt + offset * 60_000;
			const commit = (message: string, offset: number) =>
				repo.commitAllRepositoryFilesAtDate({
					message,
					authorAndCommitterIsoDate: new Date(atMinute(offset)).toISOString(),
				});
			const changeCode = (value: number, offset: number) => {
				writeFileSync(join(repo.repositoryPath, "feature.ts"), `export const value = ${value};\n`);
				return commit(`change ${value}`, offset);
			};
			const base = changeCode(0, -720);
			repo.runGit(["checkout", "-b", "topic"]);
			changeCode(1, -360);
			changeCode(2, -350);
			changeCode(3, -340);
			repo.runGit(["commit", "--allow-empty", "-m", "empty"]);
			repo.runGit(["checkout", "main"]);
			mkdirSync(join(repo.repositoryPath, "docs"));
			writeFileSync(join(repo.repositoryPath, "docs", "guide.md"), "Guide\n");
			const docsOnly = commit("docs only", -180);
			repo.runGit(["merge", "--no-ff", "--no-commit", "topic"]);
			const merged = commit("merge topic", -150);
			const fourth = changeCode(4, 30);

			const scope = {
				gitCommonDirectory: join(repo.repositoryPath, ".git"),
				stateRootDirectory: createTempDir("batch-"),
				baseRef: "main",
				platformKey: "darwin-arm64-node22",
			};
			const evaluate = (targetCommitSha: string, minutes: number, record = true) =>
				evaluateMainlineTrainDispatchEligibility({
					repositoryPath: repo.repositoryPath,
					targetCommitSha,
					watermark: makeWatermark({ lastGreenCommitSha: base }),
					latestRun: null,
					policy: TEST_POLICY,
					idlePolicy: batchPolicy,
					nowMs: atMinute(minutes),
					batchClock: (commits, now, baseline) => pendingBatchSince(scope, commits, now, baseline, record),
				});
			expect(await evaluate(docsOnly, 0)).toMatchObject({
				eligible: false,
				deferReason: "docs_only_delta",
				delta: { pendingCommitShas: [], pendingSinceMs: null },
			});
			expect(await evaluate(merged, -145, false)).toMatchObject({ eligible: false });
			expect(await evaluate(merged, 0)).toMatchObject({
				eligible: false,
				delta: { pendingSinceMs: landedAt, effectiveCommitCount: 3 },
			});
			expect(await evaluate(fourth, 119)).toMatchObject({
				eligible: false,
				triggerDeferOutcome: "deferred_minimal_delta",
				deferReason: "minimal_delta",
				deltaEvaluationReason: "insufficient_effective_commits",
				delta: { firstParentCommitCount: 3, effectiveCommitCount: 4, pendingSinceMs: landedAt },
			});
			expect(await evaluate(fourth, 120, false)).toMatchObject({
				eligible: true,
				deltaEvaluationReason: "max_wait_elapsed",
			});
			const fifth = changeCode(5, 60);
			expect(await evaluate(fifth, 60)).toMatchObject({
				eligible: true,
				deltaEvaluationReason: "sufficient_delta",
				delta: { effectiveCommitCount: 5 },
			});
		});

		it("未指定提交数时按默认策略合批，纯文档跳过，均不采样宿主负载", async () => {
			let runningTasksCalled = 0;
			let hostSampleCalled = 0;

			// 1) 纯文档（即便 10 次提交、距上次绿灯 48 小时也不触发发车或保底）
			const docsRes = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () =>
						makeDelta({
							firstParentCommitCount: 10,
							changedFileCount: 5,
							codeChangedFileCount: 0,
							totalChangedLines: 400,
							codeChangedLines: 0,
							docsOnly: true,
							ageSinceLastGreenHours: 48,
						}),
					observeRunningTasks: async () => {
						runningTasksCalled += 1;
						return makeRunning(0);
					},
					sampleHostIdle: async () => {
						hostSampleCalled += 1;
						return makeIdleHost();
					},
				},
			});
			expect(docsRes.eligible).toBe(false);
			expect(docsRes.deferReason).toBe("docs_only_delta");
			expect(docsRes.triggerDeferOutcome).toBe("deferred_minimal_delta");
			expect(runningTasksCalled).toBe(0);
			expect(hostSampleCalled).toBe(0);

			// 2) 配置缺项保留默认合批。
			const minimalRes = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				idlePolicy: { enabled: true },
				nowMs: Date.parse("2026-12-14T00:05:00Z"),
				deps: {
					measureDelta: () =>
						makeDelta({
							firstParentCommitCount: 1,
							effectiveCommitCount: 1,
							pendingSinceMs: Date.parse("2026-12-14T00:04:00Z"),
							changedFileCount: 2,
							codeChangedFileCount: 2,
							totalChangedLines: 39,
							codeChangedLines: 39,
						}),
					observeRunningTasks: async () => {
						runningTasksCalled += 1;
						return makeRunning(0);
					},
					sampleHostIdle: async () => {
						hostSampleCalled += 1;
						return makeIdleHost();
					},
				},
			});
			expect(minimalRes.eligible).toBe(false);
			expect(minimalRes.deferReason).toBe("minimal_delta");
			expect(minimalRes.triggerDeferOutcome).toBe("deferred_minimal_delta");
			expect(runningTasksCalled).toBe(0);
			expect(hostSampleCalled).toBe(0);
		});

		it("高风险路径与环境漂移合批，修复、冷启动和祖先断裂可以提前发车", async () => {
			const cases: Array<{ name: string; delta: DeltaSinceLastTrainMeasurement; expectedReason: string }> = [
				{
					name: "高风险 1 行改动",
					delta: makeDelta({
						firstParentCommitCount: 1,
						changedFileCount: 1,
						codeChangedFileCount: 1,
						codeChangedLines: 1,
						touchesElevatedRiskPath: true,
						elevatedRiskMatchedFiles: ["package.json"],
					}),
					expectedReason: "insufficient_effective_commits",
				},
				{
					name: "首次冷启动",
					delta: makeDelta({
						baselineCommitSha: null,
						baselineSource: "none",
						isColdStart: true,
						firstParentCommitCount: 0,
						changedFileCount: 0,
						codeChangedFileCount: 0,
						codeChangedLines: 0,
					}),
					expectedReason: "cold_start",
				},
				{
					name: "祖先断裂",
					delta: makeDelta({
						ancestryIntact: false,
						firstParentCommitCount: 0,
						changedFileCount: 0,
						codeChangedFileCount: 0,
						codeChangedLines: 0,
					}),
					expectedReason: "ancestry_broken",
				},
				{
					name: "同 SHA 环境/收据漂移",
					delta: makeDelta({
						baselineCommitSha: COMMIT_HEAD,
						environmentChangedSinceWatermark: true,
						firstParentCommitCount: 0,
						changedFileCount: 0,
						codeChangedFileCount: 0,
						codeChangedLines: 0,
					}),
					expectedReason: "environment_or_receipt_drift",
				},
				{
					name: "红灯恢复",
					delta: makeDelta({ firstParentCommitCount: 1, recoveryFromFailedLatestRun: true }),
					expectedReason: "recovery_from_failed_latest_run",
				},
			];

			for (const testCase of cases) {
				const res = await evaluateMainlineTrainDispatchEligibility({
					repositoryPath: "/tmp/repo",
					targetCommitSha: COMMIT_HEAD,
					watermark: testCase.delta.isColdStart ? null : makeWatermark(),
					latestRun: null,
					policy: TEST_POLICY,
					idlePolicy: batchPolicy,
					nowMs: Date.parse("2026-12-14T00:05:00Z"),
					deps: {
						measureDelta: () => ({
							...testCase.delta,
							effectiveCommitCount: testCase.delta.firstParentCommitCount,
							pendingSinceMs: testCase.delta.firstParentCommitCount ? Date.parse("2026-12-14T00:04:00Z") : null,
						}),
						observeRunningTasks: async () => makeRunning(2),
						sampleHostIdle: async () => makeIdleHost(),
					},
				});
				const allowed = !testCase.delta.touchesElevatedRiskPath && !testCase.delta.environmentChangedSinceWatermark;
				expect(res.eligible, testCase.name).toBe(allowed);
				expect(res.mode, testCase.name).toBe(allowed ? "resource_queue" : null);
				expect(res.deltaEvaluationReason, testCase.name).toBe(testCase.expectedReason);
			}
		});

		it.each([
			{},
			{ firstParentCommitCount: 8 },
			{ ageSinceLastGreenHours: 48 },
			{ recoveryFromFailedLatestRun: true },
			{ isColdStart: true },
		])("自动调度不读取工作区、CPU 或瞬时闸门占用 %j", async (delta) => {
			const result = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () => makeDelta({ effectiveCommitCount: 10, ...delta }),
					observeRunningTasks: async () => {
						throw new Error("不应观察会话");
					},
					sampleHostIdle: async () => {
						throw new Error("不应采样");
					},
				},
			});
			expect(result).toMatchObject({ eligible: true, mode: "resource_queue", runningTasks: null, hostIdle: null });
		});
		it("ignoreIdleGate=true 直接 manual_bypass 且默认跳过全部采样；includeTelemetryWhenBypassed 时补齐诊断指标", async () => {
			let sampled = 0;
			const fastBypass = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				ignoreIdleGate: true,
				deps: {
					measureDelta: () => {
						sampled += 1;
						return makeDelta();
					},
					observeRunningTasks: async () => {
						sampled += 1;
						return makeRunning(9);
					},
					sampleHostIdle: async () => {
						sampled += 1;
						return makeIdleHost({ testGate: makeGateActivity(true) });
					},
				},
			});
			expect(fastBypass.eligible).toBe(true);
			expect(fastBypass.mode).toBe("manual_bypass");
			expect(sampled).toBe(0);

			const diagnosticBypass = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				ignoreIdleGate: true,
				includeTelemetryWhenBypassed: true,
				deps: {
					measureDelta: () =>
						makeDelta({ firstParentCommitCount: 1, codeChangedFileCount: 1, codeChangedLines: 5 }),
					observeRunningTasks: async () => makeRunning(4),
					sampleHostIdle: async () => makeIdleHost({ testGate: makeGateActivity(true) }),
				},
			});
			expect(diagnosticBypass.eligible).toBe(true);
			expect(diagnosticBypass.mode).toBe("manual_bypass");
			expect(diagnosticBypass.runningTasks?.runningTaskCount).toBe(4);
			expect(diagnosticBypass.hostIdle?.testGate.busy).toBe(true);
		});
	});
});
