import { createHash } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deviceActivitySchema, type TrainActivity } from "../../../src/core/device-activity-contract";
import {
	resolveMainlineTestTrainRepoStateDirectory,
	writeMainlineTrainRunRecord,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { readTrainActivity } from "../../../src/mainline-test-train/train-activity";
import { createTrainProgress, readTrainProgress } from "../../../src/mainline-test-train/train-progress";
import { projectLiveTests, projectTrainGate, readDeviceActivity } from "../../../src/server/device-activity";
import { findActiveOptInRootTestEnvironmentVariables } from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	clearTestRunIdentity,
	getHostTestResourceWaitEventsPath,
	HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR,
	identifyTestRun,
	inspectHostTestResourceGateActivity,
	STAGED_FULL_ROOT_TEST_PROJECTS,
} from "../../utilities/host-test-resource-concurrency-gate";
import { createTempDir } from "../../utilities/temp-dir";

const board = vi.hoisted(() => vi.fn());
vi.mock("../../../src/state/workspace-state", () => ({
	loadWorkspaceBoardById: board,
	listWorkspaceIndexEntries: async () => [],
}));
let temp: ReturnType<typeof createTempDir>;
beforeEach(() => {
	temp = createTempDir();
});
afterEach(() => {
	vi.unstubAllEnvs();
	temp.cleanup();
	board.mockReset();
});
const target = "a".repeat(40);
const scope = () => ({
	workspaceId: "p",
	gitCommonDirectory: temp.path,
	stateRootDirectory: temp.path,
	baseRef: "main",
	platformKey: "fixture",
});
async function record(id: string, ended: number) {
	const { platformKey, baseRef, gitCommonDirectory } = scope();
	await writeMainlineTrainRunRecord({
		...scope(),
		record: {
			schemaVersion: 1,
			runId: id,
			platformKey,
			baseRef,
			gitCommonDirectory,
			targetCommitSha: target,
			targetTreeOid: target,
			previousWatermarkCommitSha: null,
			batchedCommitShas: [],
			environmentKeySha256: "0".repeat(64),
			status: "failed",
			startedAtIso: new Date(1).toISOString(),
			concludedAtIso: new Date(ended).toISOString(),
			stages: [
				{
					stage: "lint",
					status: "failed",
					exitCode: 1,
					durationMs: 5,
					failingTestFiles: ["/private/path"],
					receiptPath: null,
					errorSummary: "sensitive log",
				},
			],
			failingTestFiles: ["/private/path"],
			receiptPaths: {},
			triageReportPath: null,
		},
	});
}
it("列车先发后到按完结排序，按 20 趟分页，旧结果不伪造事件或暴露路径", async () => {
	for (let i = 0; i < 21; i++) await record("train-" + i, 100 - i);
	const latest = await readTrainActivity([scope()], { view: "detail", page: 0 }, new Map());
	expect(latest.trains).toMatchObject([
		{
			runId: "train-0",
			status: "failed",
			events: [],
			failures: 1,
			nodes: [{ node: "lint", state: "failed", durationMs: 5 }],
		},
	]);
	expect(JSON.stringify(latest)).not.toMatch(/private|sensitive/);
	const first = await readTrainActivity([scope()], { view: "history", page: 0 }, new Map());
	expect(first.trains).toHaveLength(20);
	expect(first.more).toBe(true);
	expect(await readTrainActivity([scope()], { view: "history", page: 1 }, new Map())).toMatchObject({
		trains: [{ runId: "train-20" }],
		more: false,
	});
});
it("失败结果已写仍展开归因，另一列车排队时保留待节点、复用和阶段历史", async () => {
	const dir = resolveMainlineTestTrainRepoStateDirectory(scope());
	const { platformKey, baseRef } = scope();
	const now = Date.now();
	const key = createHash("sha256")
		.update(JSON.stringify([platformKey, baseRef]))
		.digest("hex");
	await mkdir(join(dir, "supervision"), { recursive: true });
	const active = ["triage", "stage"].map((phase, i) => ({
		runId: "train-" + i,
		phase,
		key,
		target,
		started: now,
		heartbeat: now,
		progress: now,
	}));
	await writeFile(
		join(dir, "supervision", key + ".json"),
		JSON.stringify({ version: 1, active, latestStart: now, issue: null }),
	);
	await record("train-0", now);
	const writer = createTrainProgress(
		dir,
		{ runId: "train-1", platformKey, baseRef, target, started: now },
		{ HOME: temp.path },
	);
	await writer.mark("checkout", "running");
	await writer.plan(["lint", "root-tests"]);
	await writer.mark("lint", "reused");
	await writer.mark("precommit-safe", "running");
	const current = await readTrainActivity(
		[scope()],
		{ view: "detail", page: 0 },
		new Map([["train-1", [{ node: "precommit-safe", state: "waiting", at: Date.now() }]]]),
	);
	expect(current.trains).toHaveLength(2);
	await writer.mark("precommit-safe", "passed");
	const late = await readTrainActivity(
		[scope()],
		{ view: "detail", page: 0 },
		new Map([
			[
				"train-1",
				[
					{ node: "precommit-safe", state: "waiting", at: now },
					{ node: "precommit-safe", state: "running", at: now + 2 },
				],
			],
		]),
	);
	const run = late.trains.find((item) => item.runId === "train-1");
	expect(run?.nodes[2]?.state).toBe("passed");
	expect(run?.events.at(-1)?.state).toBe("passed");
	expect(current.trains.find((run) => run.runId === "train-0")).toMatchObject({
		status: "running",
		ended: null,
		nodes: [{ state: "failed" }, { node: "triage", state: "running" }],
	});
	expect(current.trains.find((run) => run.runId === "train-1")?.nodes.map((n) => n.state)).toEqual([
		"passed",
		"reused",
		"waiting",
		"pending",
		"pending",
		"pending",
		"pending",
	]);
	expect(current.trains.find((run) => run.runId === "train-1")?.events).toHaveLength(5);
	expect((await readTrainActivity([scope()], { view: "history", page: 0 }, new Map())).trains).toEqual([]);
	await writer.finish();
	const supervisionPath = join(dir, "supervision", key + ".json");
	await writeFile(
		supervisionPath,
		JSON.stringify({
			version: 1,
			active: active.map((f) => ({ ...f, retired: true })),
			latestStart: now,
			issue: null,
		}),
	);
	expect((await readTrainActivity([scope()], { view: "history", page: 0 }, new Map())).trains).toEqual([]);
	await writeFile(supervisionPath, JSON.stringify({ version: 1, active: [], latestStart: now, issue: null }));
	expect((await readTrainActivity([scope()], { view: "history", page: 0 }, new Map())).trains).toHaveLength(2);
	await writeFile(
		supervisionPath,
		JSON.stringify({
			version: 1,
			active: [
				{ ...active[0], progress: now - 181 * 60_000 },
				{ ...active[1], runId: "bad/id" },
			],
			latestStart: now,
			issue: null,
		}),
	);
	expect(await readTrainActivity([scope()], { view: "detail", page: 0 }, new Map())).toMatchObject({
		trainIncomplete: true,
		trains: [{ runId: "train-0", status: "stalled" }],
	});
});
it("进度不可写不抛出，不干扰执行", async () => {
	const file = join(temp.path, "blocked");
	await writeFile(file, "");
	const writer = createTrainProgress(
		file,
		{ ...scope(), target, runId: "test", started: Date.now() },
		{ HOME: temp.path },
	);
	await writer.plan(["lint"]);
	await writer.mark("lint", "running");
	await writer.finish();
});
it("三段沿用同一轮，过滤定向和列车，获槽优先，任务重建后不链接旧轮次", async () => {
	const env = { KANBAN_TASK_ID: "task", KANBAN_PROJECT_PATH: "/registered", KANBAN_FULL_TEST_RUN_ID: "a".repeat(32) };
	expect(identifyTestRun("root", ["run", "test/a.test.ts"], {})).toBeUndefined();
	expect(identifyTestRun("web", ["run", "-t", "filter"], {})).toBeUndefined();
	const stages = STAGED_FULL_ROOT_TEST_PROJECTS.map((name) =>
		identifyTestRun("root", ["run", "--project", name], { ...env, KANBAN_TEST_STAGE: name }),
	);
	expect(stages.map((run) => run?.runId)).toEqual(Array(3).fill(env.KANBAN_FULL_TEST_RUN_ID));
	const entry = { pool: "heavy-test" as const, since: new Date(100).toISOString(), position: 2, testRun: stages[0] };
	board.mockResolvedValue({ columns: [{ cards: [{ id: "task", createdAt: 50 }] }] });
	const entries = [
		entry,
		{ ...entry, position: null },
		{ ...entry, testRun: identifyTestRun("web", ["run"], { ...env, KANBAN_FULL_TEST_RUN_ID: "b".repeat(32) }) },
		{ ...entry, testRun: identifyTestRun("root", ["run"], { KANBAN_OBSERVED_TRAIN_ID: "train-x" }) },
		{ ...entry, testRun: null },
	];
	const projects = [
		{ workspaceId: "other", repoPath: "/other" },
		{ workspaceId: "p", repoPath: "/registered" },
	];
	const detail = await projectLiveTests(entries, projects, true);
	expect(detail).toMatchObject({
		active: 1,
		queued: 1,
		incomplete: false,
		tests: [
			{ position: null, task: { workspaceId: "p" } },
			{ position: 2, suite: "web" },
		],
	});
	expect(JSON.stringify(detail.tests)).not.toContain("/registered");
	expect(detail.waiting.get("train-x")?.[0]?.state).toBe("waiting");
	board.mockResolvedValue({ columns: [{ cards: [{ id: "task", createdAt: 101 }] }] });
	expect((await projectLiveTests(entries, projects, true)).tests[0]?.task).toBeNull();
	expect(
		identifyTestRun("root", ["run", "test/a.test.ts"], { ...env, KANBAN_INCREMENTAL_FULL_SUITE: "1" })?.suite,
	).toBe("incremental");
});
it("零等待、跨池交接及列车内部测试每趟只计一次，摘要与详情一致", async () => {
	const since = new Date(100).toISOString();
	const slot = (runId: string, position: number | null) => ({
		pool: "heavy-test" as const,
		since,
		position,
		testRun: { suite: "train" as const, stage: "root-tests", runId },
	});
	const web = { suite: "web" as const, stage: "web:test", runId: "a".repeat(32) };
	const entries = [
		slot("running", 1),
		{ ...slot("running", null), pool: "typecheck" as const },
		slot("running", null),
		slot("running", 3),
		slot("waiting", 2),
		{ ...slot("", 2), testRun: web },
		{ ...slot("", null), testRun: { ...web, runId: "b".repeat(32) } },
		{ ...slot("", null), testRun: null },
	];
	for (const detail of [false, true]) {
		const result = await projectLiveTests(entries, [], detail);
		expect(result).toMatchObject({ active: 1, queued: 1, incomplete: false });
		expect(result.tests).toHaveLength(detail ? 2 : 0);
		expect([...result.waiting.keys()]).toEqual(["waiting"]);
		expect([...result.trainSlots]).toEqual([
			["running", "active"],
			["waiting", "queued"],
		]);
	}
	const partial = await projectLiveTests([slot("bad/id", null), { ...slot("", null), testRun: undefined }], [], false);
	expect(partial.incomplete).toBe(true);
	expect(partial.trainSlots.size).toBe(0);
});

it("设备查询汇总真实闸门文件，损坏条目只影响统计完整性，历史不携带当前占槽", async () => {
	vi.stubEnv(HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR, temp.path);
	const slot = join(temp.path, "heavy-test", "slots", "slot-0");
	const queue = join(temp.path, "medium-test", "queue");
	await mkdir(slot, { recursive: true });
	await mkdir(queue, { recursive: true });
	const read = (view: "summary" | "detail" | "history") => readDeviceActivity({ view, page: 0 }, null);
	await writeFile(join(slot, "lease.json"), "{");
	expect((await read("summary")).incomplete).toBe(true);
	expect(inspectHostTestResourceGateActivity().busy).toBe(false);
	await writeFile(
		join(slot, "lease.json"),
		JSON.stringify({
			pid: process.pid,
			acquiredAtIso: new Date().toISOString(),
			testRun: { runId: "train-probe", suite: "train", stage: "triage" },
		}),
	);
	await writeFile(join(queue, "ticket.json"), JSON.stringify({ pid: -1 }));
	expect((await read("detail")).incomplete).toBe(true);
	await writeFile(
		join(queue, "ticket.json"),
		JSON.stringify({
			pid: process.pid,
			enqueuedAtIso: new Date().toISOString(),
			testRun: { runId: "a".repeat(32), suite: "web", stage: "web:test" },
		}),
	);
	for (const view of ["summary", "detail"] as const) {
		const data = await read(view);
		expect(data).toMatchObject({
			active: 0,
			queued: 1,
			incomplete: false,
			trainGate: { active: 1, queued: 0, unmatchedActive: 1 },
		});
		expect(data.tests).toHaveLength(view === "summary" ? 0 : 1);
		expect(JSON.stringify(data)).not.toContain("train-probe");
	}
	expect(await read("history")).not.toHaveProperty("trainGate");
});

it("占槽只看活租约，停滞、退出残留、被接替列车和最近完结分别处理", () => {
	const run = (runId: string, status: TrainActivity["status"]): TrainActivity => ({
		runId,
		status,
		workspaceId: "p",
		started: 0,
		ended: status === "passed" ? 100 : null,
		target,
		failures: 0,
		nodes: [],
		events: [],
	});
	const trains = [run("hung", "stalled"), run("crashed", "running"), run("replacement", "running")];
	const slots = new Map([
		["hung", "active"],
		["retired", "active"],
		["replacement", "queued"],
	] as const);
	const projected = projectTrainGate(trains, slots);
	expect(projected.trainGate).toEqual({ active: 2, queued: 1, unmatchedActive: 1 });
	expect(projected.trains.map((t) => t.gateState)).toEqual(["active", undefined, "queued"]);
	const latest = [run("old", "passed")];
	expect(projectTrainGate(latest, new Map()).trainGate.active).toBe(0);
	expect(projectTrainGate(latest, new Map([["old", "active"]]))).toMatchObject({
		trains: latest,
		trainGate: { active: 1, unmatchedActive: 1 },
	});
	const data = deviceActivitySchema.parse({
		...projected,
		resources: null,
		active: 0,
		queued: 0,
		incomplete: false,
		trainIncomplete: true,
		tests: [],
		sampledAt: 200,
		more: false,
	});
	expect(data.trains[0]?.gateState).toBe("active");
	expect(JSON.stringify(data)).not.toContain("retired");
});

it("打包补测继承整轮归属，实际测试子进程不携带观测开关", () => {
	const env = {
		KANBAN_FULL_TEST_RUN_ID: "b".repeat(32),
		KANBAN_FULL_TEST_STARTED_AT: "100",
		KANBAN_INCREMENTAL_FULL_SUITE: "0",
		KANBAN_TEST_STAGE: "packaged",
	};
	expect(
		identifyTestRun("root", ["run", "--project", "runtime-integration-serial", "test/browser.test.ts"], env),
	).toMatchObject({ runId: env.KANBAN_FULL_TEST_RUN_ID, suite: "root", stage: "packaged" });
	const child = { ...env, KANBAN_OBSERVED_TRAIN_ID: "train-1" };
	clearTestRunIdentity(child);
	expect(findActiveOptInRootTestEnvironmentVariables(child)).toEqual([]);
});
it("符号链接项目关联到核实的一世任务，闸门获槽保留先前排队", async () => {
	const alias = join(temp.path, "alias");
	await symlink(temp.path, alias);
	board.mockResolvedValue({ columns: [{ cards: [{ id: "test", createdAt: 5, title: "真实任务" }] }] });
	const testRun = identifyTestRun("web", ["run"], { KANBAN_TASK_ID: "test", KANBAN_PROJECT_PATH: alias });
	const live = { pool: "medium-test" as const, since: new Date(20).toISOString(), position: null };
	const result = await projectLiveTests(
		[
			{ ...live, testRun },
			{
				...live,
				enqueuedAtIso: new Date(10).toISOString(),
				testRun: { suite: "train", stage: "web:test", runId: "a" },
			},
		],
		[{ workspaceId: "p", repoPath: temp.path }],
		true,
	);
	expect(result.tests[0]?.task).toMatchObject({ taskId: "test", title: "真实任务" });
	expect(result.waiting.get("a")?.map((e) => e.state)).toEqual(["waiting", "running"]);
});
it("同毫秒获槽再完成保持通过，零等待不生成事件，收尾中断单独呈现，检出早退清理旁证", async () => {
	const id = { ...scope(), target, runId: "train-timing", started: 1 };
	const writer = createTrainProgress(temp.path, id, { [HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]: temp.path });
	const time = vi.spyOn(Date, "now").mockReturnValue(100);
	try {
		await mkdir(join(temp.path, "telemetry"));
		const waits = [0, 4, 10].map((waitedMs) =>
			JSON.stringify({
				testRun: { runId: id.runId, stage: "web:test" },
				pool: "medium-test",
				schemaVersion: 1,
				worktreePath: temp.path,
				waitedMs,
				wasQueued: waitedMs === 10,
				heldMs: 0,
				releasedAtIso: new Date(100).toISOString(),
				acquiredAtIso: new Date(100).toISOString(),
				enqueuedAtIso: new Date(100 - waitedMs).toISOString(),
			}),
		);
		await writeFile(getHostTestResourceWaitEventsPath(temp.path), waits.join("\n"));
		await writer.plan(["web:test"]);
		await writer.mark("web:test", "passed");
		await writer.conclude(false, true);
		await writer.finish();
		const events = (await readTrainProgress(temp.path, id.runId))?.events;
		expect(events?.filter((e) => e.node === "web:test").map((e) => e.state)).toEqual([
			"waiting",
			"running",
			"passed",
		]);
		expect(events?.at(-1)).toMatchObject({ node: "concluding", state: "aborted" });
		const early = createTrainProgress(temp.path, { ...id, runId: "early" }, { HOME: temp.path });
		await early.mark("checkout", "running");
		await early.finish();
		expect(await readTrainProgress(temp.path, "early")).toBeNull();
	} finally {
		time.mockRestore();
	}
});
