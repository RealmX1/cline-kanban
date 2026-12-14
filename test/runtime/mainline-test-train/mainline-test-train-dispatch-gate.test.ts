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
import { WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME } from "../../../src/state/workspace-state-snapshot-storage";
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
				latestRun: makeLatestRun(),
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

		it("无绿灯水位时回退 latestRun.targetCommitSha 并标记冷启动；rebase 祖先断裂标 ancestryIntact=false", () => {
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
			expect(deltaCold.isColdStart).toBe(true);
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

		it("微增量与纯文档场景直接短路返回 deferred_minimal_delta，且不触发活跃任务统计与 1.5s CPU 采样", async () => {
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

			// 2) 非高风险微增量（1 commit, 2 files, 39 lines 均低于阈值）
			const minimalRes = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () =>
						makeDelta({
							firstParentCommitCount: 1,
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

		it("高风险路径、冷启动、祖先断裂、同提交环境漂移以及满足单阈值（>=40行）均突破微增量限制并在闲时放行", async () => {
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
					expectedReason: "elevated_risk_path",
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
					name: "单提交 40 行代码改动达标",
					delta: makeDelta({
						firstParentCommitCount: 1,
						changedFileCount: 1,
						codeChangedFileCount: 1,
						codeChangedLines: 40,
					}),
					expectedReason: "sufficient_delta",
				},
			];

			for (const testCase of cases) {
				const res = await evaluateMainlineTrainDispatchEligibility({
					repositoryPath: "/tmp/repo",
					targetCommitSha: COMMIT_HEAD,
					watermark: testCase.delta.isColdStart ? null : makeWatermark(),
					latestRun: null,
					policy: TEST_POLICY,
					deps: {
						measureDelta: () => testCase.delta,
						observeRunningTasks: async () => makeRunning(2),
						sampleHostIdle: async () => makeIdleHost(),
					},
				});
				expect(res.eligible, testCase.name).toBe(true);
				expect(res.mode, testCase.name).toBe("idle_opportunistic");
				expect(res.deltaEvaluationReason, testCase.name).toBe(testCase.expectedReason);
			}
		});

		it("活跃任务过多、负载偏高、CPU 空闲不足、测试闸门占槽或工作区索引不可用时准确延后", async () => {
			// 工作区不可用 fail-closed 且跳过 1.5s CPU 采样
			let hostSampled = false;
			const unavailableRes = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () => makeDelta(),
					observeRunningTasks: async () => ({
						status: "unavailable",
						runtimeHome: "/tmp/home",
						workspaceCount: 0,
						runningTaskCount: null,
						runningSessions: [],
						excludedStalePidCount: 0,
						excludedTrashCount: 0,
						excludedShellTerminalCount: 0,
						unavailableReason: "index corrupted",
					}),
					sampleHostIdle: async () => {
						hostSampled = true;
						return makeIdleHost();
					},
				},
			});
			expect(unavailableRes.eligible).toBe(false);
			expect(unavailableRes.triggerDeferOutcome).toBe("deferred_running_tasks_unavailable");
			expect(hostSampled).toBe(false);

			// 活跃任务 3 > 2
			const tooManyTasks = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () => makeDelta(),
					observeRunningTasks: async () => makeRunning(3),
					sampleHostIdle: async () => makeIdleHost(),
				},
			});
			expect(tooManyTasks.eligible).toBe(false);
			expect(tooManyTasks.deferReason).toBe("too_many_running_tasks");
			expect(tooManyTasks.triggerDeferOutcome).toBe("deferred_host_busy");

			// 测试闸门繁忙
			const gateBusy = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () => makeDelta(),
					observeRunningTasks: async () => makeRunning(0),
					sampleHostIdle: async () => makeIdleHost({ testGate: makeGateActivity(true) }),
				},
			});
			expect(gateBusy.eligible).toBe(false);
			expect(gateBusy.deferReason).toBe("host_test_gate_busy");

			// CPU 空闲率不足与负载偏高
			const cpuBusy = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () => makeDelta(),
					observeRunningTasks: async () => makeRunning(1),
					sampleHostIdle: async () => makeIdleHost({ normalizedLoad1m: 0.45, cpuIdlePercent: 50 }),
				},
			});
			expect(cpuBusy.eligible).toBe(false);
			expect(cpuBusy.blockingReasons).toEqual(["host_load_too_high", "cpu_not_idle_enough"]);
		});

		it("紧急代码积压（>=8 commits 或 >=24h）在 load1m<=0.85 且闸门空闲时进入 backlog_override；超载或闸门忙时仍拦截", async () => {
			// 1) >=8 commits + 活跃任务 5 + CPU 40% + load1m=0.80 + 闸门空闲 => backlog_override 放行
			const commitBacklog = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () =>
						makeDelta({ firstParentCommitCount: 8, codeChangedFileCount: 2, codeChangedLines: 20 }),
					observeRunningTasks: async () => makeRunning(5),
					sampleHostIdle: async () =>
						makeIdleHost({ normalizedLoad1m: 0.8, normalizedLoad5m: 0.7, cpuIdlePercent: 40 }),
				},
			});
			expect(commitBacklog.eligible).toBe(true);
			expect(commitBacklog.mode).toBe("backlog_override");

			// 2) 1 小代码提交但距上次绿灯 25 小时 => 突破微增量且进入 backlog_override
			const staleCode = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () =>
						makeDelta({
							firstParentCommitCount: 1,
							changedFileCount: 1,
							codeChangedFileCount: 1,
							codeChangedLines: 5,
							ageSinceLastGreenHours: 25,
						}),
					observeRunningTasks: async () => makeRunning(4),
					sampleHostIdle: async () =>
						makeIdleHost({ normalizedLoad1m: 0.75, normalizedLoad5m: 0.65, cpuIdlePercent: 45 }),
				},
			});
			expect(staleCode.eligible).toBe(true);
			expect(staleCode.mode).toBe("backlog_override");
			expect(staleCode.deltaEvaluationReason).toBe("stale_green_watermark");

			// 3) 积压达到保底但 load1m > 0.85 => 仍拦截
			const overloaded = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () => makeDelta({ firstParentCommitCount: 12 }),
					observeRunningTasks: async () => makeRunning(5),
					sampleHostIdle: async () => makeIdleHost({ normalizedLoad1m: 0.92, cpuIdlePercent: 20 }),
				},
			});
			expect(overloaded.eligible).toBe(false);
			expect(overloaded.triggerDeferOutcome).toBe("deferred_host_busy");

			// 4) 积压达到保底但测试闸门繁忙 => 仍拦截
			const gateBusy = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () => makeDelta({ firstParentCommitCount: 12 }),
					observeRunningTasks: async () => makeRunning(0),
					sampleHostIdle: async () => makeIdleHost({ testGate: makeGateActivity(true) }),
				},
			});
			expect(gateBusy.eligible).toBe(false);
			expect(gateBusy.deferReason).toBe("host_test_gate_busy");

			// 5) 无代码改动（0 代码文件）时，即便距上次绿灯超 24h 且环境漂移或祖先断裂，绝不触发忙时 backlog_override
			const envDriftNoCodeBusy = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () =>
						makeDelta({
							baselineCommitSha: COMMIT_HEAD,
							environmentChangedSinceWatermark: true,
							firstParentCommitCount: 0,
							changedFileCount: 0,
							codeChangedFileCount: 0,
							codeChangedLines: 0,
							ageSinceLastGreenHours: 48,
						}),
					observeRunningTasks: async () => makeRunning(7),
					sampleHostIdle: async () =>
						makeIdleHost({ normalizedLoad1m: 0.7, normalizedLoad5m: 0.7, cpuIdlePercent: 20 }),
				},
			});
			expect(envDriftNoCodeBusy.eligible).toBe(false);
			expect(envDriftNoCodeBusy.urgentBacklogQualified).toBe(false);
			expect(envDriftNoCodeBusy.triggerDeferOutcome).toBe("deferred_host_busy");

			const brokenAncestryBusy = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				deps: {
					measureDelta: () =>
						makeDelta({
							ancestryIntact: false,
							firstParentCommitCount: 0,
							changedFileCount: 0,
							codeChangedFileCount: 0,
							codeChangedLines: 0,
							ageSinceLastGreenHours: 48,
						}),
					observeRunningTasks: async () => makeRunning(7),
					sampleHostIdle: async () =>
						makeIdleHost({ normalizedLoad1m: 0.7, normalizedLoad5m: 0.7, cpuIdlePercent: 20 }),
				},
			});
			expect(brokenAncestryBusy.eligible).toBe(false);
			expect(brokenAncestryBusy.urgentBacklogQualified).toBe(false);
			expect(brokenAncestryBusy.triggerDeferOutcome).toBe("deferred_host_busy");

			// 6) 即使策略关闭普通闲时的 requireHostTestGateIdle=false，忙时 backlog_override 仍强制要求宿主机测试闸门空闲
			const relaxedIdleGateBusy = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				idlePolicy: { ...DEFAULT_IDLE_DISPATCH_POLICY, requireHostTestGateIdle: false },
				deps: {
					measureDelta: () => makeDelta({ firstParentCommitCount: 12 }),
					observeRunningTasks: async () => makeRunning(5),
					sampleHostIdle: async () =>
						makeIdleHost({ normalizedLoad1m: 0.6, cpuIdlePercent: 40, testGate: makeGateActivity(true) }),
				},
			});
			expect(relaxedIdleGateBusy.eligible).toBe(false);
			expect(relaxedIdleGateBusy.deferReason).toBe("host_test_gate_busy");

			// 7) recoveryFromFailedLatestRun（如主线回退到历史绿灯提交以解除红灯）：闲时放行，忙时不抢跑
			const recoveryIdle = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_BASE,
				watermark: makeWatermark(),
				latestRun: makeLatestRun({ status: "failed" }),
				policy: TEST_POLICY,
				deps: {
					measureDelta: () =>
						makeDelta({
							targetCommitSha: COMMIT_BASE,
							baselineCommitSha: COMMIT_BASE,
							recoveryFromFailedLatestRun: true,
							firstParentCommitCount: 0,
							changedFileCount: 0,
							codeChangedFileCount: 0,
							codeChangedLines: 0,
						}),
					observeRunningTasks: async () => makeRunning(1),
					sampleHostIdle: async () => makeIdleHost(),
				},
			});
			expect(recoveryIdle.eligible).toBe(true);
			expect(recoveryIdle.mode).toBe("idle_opportunistic");
			expect(recoveryIdle.deltaEvaluationReason).toBe("recovery_from_failed_latest_run");

			// 8) 即使关闭普通纯文档抑制（skipDocsOnlyDelta=false），0 代码文件的纯文档提交在忙时也绝不触发 backlog_override
			const docsNotUrgentWhenSkipDisabled = await evaluateMainlineTrainDispatchEligibility({
				repositoryPath: "/tmp/repo",
				targetCommitSha: COMMIT_HEAD,
				watermark: makeWatermark(),
				latestRun: null,
				policy: TEST_POLICY,
				idlePolicy: { ...DEFAULT_IDLE_DISPATCH_POLICY, skipDocsOnlyDelta: false },
				deps: {
					measureDelta: () =>
						makeDelta({
							firstParentCommitCount: 10,
							changedFileCount: 5,
							codeChangedFileCount: 0,
							totalChangedLines: 300,
							codeChangedLines: 0,
							docsOnly: true,
							environmentChangedSinceWatermark: true,
							ageSinceLastGreenHours: 48,
						}),
					observeRunningTasks: async () => makeRunning(7),
					sampleHostIdle: async () =>
						makeIdleHost({ normalizedLoad1m: 0.6, normalizedLoad5m: 0.6, cpuIdlePercent: 30 }),
				},
			});
			expect(docsNotUrgentWhenSkipDisabled.eligible).toBe(false);
			expect(docsNotUrgentWhenSkipDisabled.urgentBacklogQualified).toBe(false);
			expect(docsNotUrgentWhenSkipDisabled.triggerDeferOutcome).toBe("deferred_host_busy");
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
