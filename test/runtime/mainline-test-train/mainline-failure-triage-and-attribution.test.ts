import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	attributeCommitToKanbanTask,
	bisectFirstBadCommitByStageCommand,
	bisectFirstBadCommitInIsolatedWorktree,
	classifyMonitorAiFailureCategory,
	classifyMonitorAiRemediationAction,
	computeCommitStablePatchId,
	parseKanbanOriginTrailersFromCommitMessage,
	readPersistedProvenanceSnapshotStrict,
	triageAndAttributeMainlineFailure,
	triageFailingTestFilesTwoOfTwo,
} from "../../../src/mainline-test-train/mainline-failure-triage-and-attribution";
import {
	prepareIsolatedTrainWorktree,
	runMainlineTestTrain,
} from "../../../src/mainline-test-train/mainline-test-train-runner";
import { resolveGitCommonDirectory } from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("mainline-failure-triage-and-attribution (Monitor AI Workstream 4)", () => {
	const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];

	afterEach(() => {
		while (activeFixtures.length > 0) {
			activeFixtures.pop()?.cleanup();
		}
	});

	it("2/2 隔离排抖准确区分确定性回归、偶发抖动与疑似并行跨文件污染", async () => {
		const attemptsByFile = new Map<string, number>();
		const triages = await triageFailingTestFilesTwoOfTwo({
			worktreePath: "/tmp/unused",
			failingTestFiles: [
				"test/integration/polluted-parallel.integration.test.ts",
				"test/runtime/flaky.test.ts",
				"test/runtime/deterministic.test.ts",
			],
			isolatedRunner: async ({ testFile }) => {
				const attempt = (attemptsByFile.get(testFile) ?? 0) + 1;
				attemptsByFile.set(testFile, attempt);
				if (testFile.includes("polluted-parallel")) {
					return { passed: true, errorExcerpt: null };
				}
				if (testFile.includes("flaky")) {
					return { passed: attempt === 2, errorExcerpt: attempt === 1 ? "transient timeout" : null };
				}
				return { passed: false, errorExcerpt: "AssertionError: expected 1 to be 2" };
			},
		});

		const byFile = new Map(triages.map((item) => [item.testFile, item]));
		expect(byFile.get("test/integration/polluted-parallel.integration.test.ts")).toMatchObject({
			verdict: "suspected_flake_or_cross_file_pollution",
			isolatedFailureCount: 0,
			suggestMoveToSerialList: true,
		});
		expect(byFile.get("test/runtime/flaky.test.ts")).toMatchObject({
			verdict: "intermittent_flake",
			isolatedFailureCount: 1,
			suggestMoveToSerialList: false,
		});
		expect(byFile.get("test/runtime/deterministic.test.ts")).toMatchObject({
			verdict: "deterministic_regression",
			isolatedFailureCount: 2,
			suggestMoveToSerialList: false,
		});
	});

	it("真实隔离 Git 仓库支持多提交二分定位、跨机 Kanban-Origin-* trailer 归因与本地 provenance 归因", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "monitor-ai-attribution",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "feature"), { recursive: true });
		mkdirSync(join(root, "test", "runtime"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "attr-mini", version: "1.0.0" }, null, 2));
		writeFileSync(join(root, "src", "feature", "calc.ts"), "export const BROKEN = false;\n");
		const c0 = repo.commitAllRepositoryFilesAtDate({
			message: "green base",
			authorAndCommitterIsoDate: "2026-12-10T01:00:00Z",
		});

		writeFileSync(join(root, "src", "feature", "other.ts"), "export const OK = 1;\n");
		const c1 = repo.commitAllRepositoryFilesAtDate({
			message: "unrelated commit 1",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});

		writeFileSync(join(root, "src", "feature", "calc.ts"), "export const BROKEN = true;\n");
		const c2 = repo.commitAllRepositoryFilesAtDate({
			message:
				"feat: change calc logic\n\nKanban-Origin-Instance-Id: peer-mac-studio\nKanban-Origin-Workspace-Id: cline-kanban\nKanban-Origin-Task-Id: ab123\n",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});

		writeFileSync(join(root, "src", "feature", "other.ts"), "export const OK = 2;\n");
		const c3 = repo.commitAllRepositoryFilesAtDate({
			message: "unrelated commit 3",
			authorAndCommitterIsoDate: "2026-12-10T01:15:00Z",
		});

		// 1. 验证 trailer 解析
		expect(
			parseKanbanOriginTrailersFromCommitMessage(
				"msg\n\nKanban-Origin-Instance-Id: peer-mac-studio\nKanban-Origin-Task-Id: ab123\n",
			),
		).toEqual({
			originInstanceId: "peer-mac-studio",
			originWorkspaceId: null,
			originTaskId: "ab123",
		});

		// 2. 验证多提交二分定位在隔离 worktree 上精准命中 c2（且测试文件在磁盘上存在）
		writeFileSync(join(root, "test", "runtime", "calc.test.ts"), "export {};\n");
		const c4WithTest = repo.commitAllRepositoryFilesAtDate({
			message: "add calc test file",
			authorAndCommitterIsoDate: "2026-12-10T01:18:00Z",
		});
		const isolatedWt = repo.createLinkedWorktree({
			worktreeDirectoryName: "bisect-wt",
			branchName: "bisect-probe",
			startPoint: c4WithTest,
		});
		// c1/c2/c3 时 test/runtime/calc.test.ts 尚未存在，二分会自动跳过不存在测试文件的旧提交并命中引入该测试的 c4WithTest
		const bisectMissingFile = await bisectFirstBadCommitInIsolatedWorktree({
			isolatedWorktreePath: isolatedWt.worktreePath,
			batchedCommitShas: [c1, c2, c3, c4WithTest],
			failingTestFile: "test/runtime/calc.test.ts",
			isolatedRunner: async ({ worktreePath }) => {
				const { readFileSync } = await import("node:fs");
				const content = readFileSync(join(worktreePath, "src", "feature", "calc.ts"), "utf8");
				return { passed: !content.includes("BROKEN = true"), errorExcerpt: "calc broken" };
			},
		});
		expect(bisectMissingFile.firstBadCommitSha).toBe(c4WithTest);

		// 当测试文件存在于全区间时（以 src/feature/calc.ts 作为存在路径验证），精准二分命中 c2
		const bisect = await bisectFirstBadCommitInIsolatedWorktree({
			isolatedWorktreePath: isolatedWt.worktreePath,
			batchedCommitShas: [c1, c2, c3],
			failingTestFile: "src/feature/calc.ts",
			isolatedRunner: async ({ worktreePath }) => {
				const { readFileSync } = await import("node:fs");
				const content = readFileSync(join(worktreePath, "src", "feature", "calc.ts"), "utf8");
				return { passed: !content.includes("BROKEN = true"), errorExcerpt: "calc broken" };
			},
		});
		expect(bisect.firstBadCommitSha).toBe(c2);
		expect(bisect.steps.length).toBeGreaterThanOrEqual(1);

		// 2b. 非测试阶段（typecheck）多提交二分同样精准命中 c2
		const stageBisect = await bisectFirstBadCommitByStageCommand({
			isolatedWorktreePath: isolatedWt.worktreePath,
			batchedCommitShas: [c1, c2, c3],
			stage: "typecheck",
			stageProbeRunner: async ({ worktreePath }) => {
				const { readFileSync } = await import("node:fs");
				const content = readFileSync(join(worktreePath, "src", "feature", "calc.ts"), "utf8");
				return { passed: !content.includes("BROKEN = true"), errorExcerpt: "TS2322" };
			},
		});
		expect(stageBisect.firstBadCommitSha).toBe(c2);

		// 3. 验证跨机 trailer 归因优先命中 c2 -> ab123
		const trailerAttr = attributeCommitToKanbanTask({
			repositoryPath: root,
			commitSha: c2,
		});
		expect(trailerAttr).toMatchObject({
			source: "kanban_origin_trailer",
			attributedTaskId: "ab123",
			attributedInstanceId: "peer-mac-studio",
			attributedWorkspaceId: "cline-kanban",
			matchedBy: "trailer",
		});

		// 4. 验证无 trailer 提交通过本地 provenance（精确 SHA 与 stablePatchId）归因
		const c3PatchId = computeCommitStablePatchId(root, c3);
		expect(c3PatchId).toMatch(/^[a-f0-9]{40}$/u);
		const provenanceAttrByPatch = attributeCommitToKanbanTask({
			repositoryPath: root,
			commitSha: c3,
			provenance: {
				tasks: {
					"99abc": {
						taskId: "99abc",
						incarnations: [
							{
								observedTaskCommits: [
									{
										commitSha: "1111111111111111111111111111111111111111",
										stablePatchId: c3PatchId,
									},
								],
							},
						],
					},
				},
			},
		});
		expect(provenanceAttrByPatch).toMatchObject({
			source: "local_task_provenance",
			attributedTaskId: "99abc",
			matchedBy: "stable_patch_id",
		});

		// 5. 严禁把刚吸收 main 的无辜任务 lastWorkspaceGitSnapshot.headCommit 误归因为提交作者
		const innocentHeadAttr = attributeCommitToKanbanTask({
			repositoryPath: root,
			commitSha: c3,
			provenance: {
				tasks: {
					"innocent-sync-task": {
						taskId: "innocent-sync-task",
						lastWorkspaceGitSnapshot: {
							headCommit: c3,
						},
					},
				},
			},
		});
		expect(innocentHeadAttr).toMatchObject({
			source: "commit_only",
			attributedTaskId: null,
			matchedBy: null,
		});
		expect(c0).not.toBe(c2);
	});

	it("选项 A 处置路由：浅层冲突/Done/迁出围栏自修，活跃原卡深层回归生成 task message 回派，显式 Stop 与跨文件污染上报用户", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "monitor-ai-option-a",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "server"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "opt-a", version: "1.0.0" }, null, 2));
		writeFileSync(join(root, "src", "server", "logic.ts"), "export const VAL = 1;\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "base green",
			authorAndCommitterIsoDate: "2026-12-10T01:00:00Z",
		});

		const stateRoot = join(fixture.fixtureRootDirectoryPath, "train-state");
		const receiptRoot = join(fixture.fixtureRootDirectoryPath, "receipts");
		await runMainlineTestTrain({
			repositoryPath: root,
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 10 }),
		});

		writeFileSync(join(root, "src", "server", "logic.ts"), "export const VAL = 2;\n");
		const badCommit = repo.commitAllRepositoryFilesAtDate({
			message: "feat: break deep business invariant",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});

		const failedRun = await runMainlineTestTrain({
			repositoryPath: root,
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				if (input.stage === "root-tests") {
					return {
						exitCode: 1,
						stdout: "",
						stderr: "AssertionError: business invariant violated",
						durationMs: 20,
						failingTestFiles: ["test/runtime/server/logic.test.ts"],
					};
				}
				return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
			},
		});
		expect(failedRun.outcome).toBe("failed");
		if (failedRun.outcome !== "failed" || !failedRun.isolatedWorktreePath) return;

		// 场景 1：活跃非 Stop 本机卡 + 深层业务回归 → 回派原任务（task message 负载完整）
		const activeDispatch = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: failedRun.runRecord,
			provenance: {
				tasks: {
					"55def": {
						taskId: "55def",
						incarnations: [{ observedTaskCommits: [{ commitSha: badCommit, stablePatchId: null }] }],
					},
				},
			},
			resolveLocalTaskContext: async (taskId) => ({
				taskId,
				columnId: "in_progress",
				hasExplicitUserStop: false,
			}),
			isolatedRunner: async () => ({ passed: false, errorExcerpt: "AssertionError: business invariant violated" }),
			stateRootDirectory: stateRoot,
		});
		expect(activeDispatch.report.failureCategory).toBe("deep_behavioral_regression");
		expect(activeDispatch.report.remediationAction).toBe("dispatch_back_to_active_task");
		expect(activeDispatch.report.taskMessageDispatchPlan?.taskId).toBe("55def");
		expect(activeDispatch.report.taskMessageDispatchPlan?.prompt).toContain(badCommit);
		expect(activeDispatch.report.taskMessageDispatchPlan?.prompt).toContain("test/runtime/server/logic.test.ts");

		// 场景 2：浅层类型/导入冲突 → 即使原卡活跃，仍由 Monitor AI 独立自修
		const shallowCategory = classifyMonitorAiFailureCategory({
			failedStage: "typecheck",
			errorExcerpt: "src/a.ts(1,1): error TS2305: Module has no exported member 'Foo'",
			isolationTriages: [],
		});
		expect(shallowCategory).toBe("typecheck_error");
		const shallowDecision = classifyMonitorAiRemediationAction({
			runId: "r-shallow",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: shallowCategory,
			isolationTriages: [],
			attribution: activeDispatch.report.attribution,
			localTaskContext: { taskId: "55def", columnId: "in_progress", hasExplicitUserStop: false },
		});
		expect(shallowDecision.remediationAction).toBe("auto_fix_in_isolated_worktree");

		// 场景 3：原卡已 Done（trash）→ 深层回归也由 Monitor AI 独立接手自修
		const doneDecision = classifyMonitorAiRemediationAction({
			runId: "r-done",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "deep_behavioral_regression",
			isolationTriages: activeDispatch.report.isolationTriages,
			attribution: activeDispatch.report.attribution,
			localTaskContext: { taskId: "55def", columnId: "trash", hasExplicitUserStop: false },
		});
		expect(doneDecision.remediationAction).toBe("auto_fix_in_isolated_worktree");

		// 场景 4：原卡存在用户显式 Stop → 即使命中浅层 typecheck 错误也优先上报用户，严禁绕过 Stop！
		const stopDecision = classifyMonitorAiRemediationAction({
			runId: "r-stop",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "deep_behavioral_regression",
			isolationTriages: activeDispatch.report.isolationTriages,
			attribution: activeDispatch.report.attribution,
			localTaskContext: { taskId: "55def", columnId: "review", hasExplicitUserStop: true },
		});
		expect(stopDecision.remediationAction).toBe("escalate_to_user");
		const shallowStopDecision = classifyMonitorAiRemediationAction({
			runId: "r-stop-shallow",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "typecheck_error",
			isolationTriages: [],
			attribution: activeDispatch.report.attribution,
			localTaskContext: { taskId: "55def", columnId: "in_progress", hasExplicitUserStop: true },
		});
		expect(shallowStopDecision.remediationAction).toBe("escalate_to_user");

		// 场景 5：原卡处于 Shelved 或 backlog 列 → 不自动唤醒回派，上报用户
		const shelvedDecision = classifyMonitorAiRemediationAction({
			runId: "r-shelved",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "deep_behavioral_regression",
			isolationTriages: activeDispatch.report.isolationTriages,
			attribution: activeDispatch.report.attribution,
			localTaskContext: { taskId: "55def", columnId: "in_progress", isShelved: true, hasExplicitUserStop: false },
		});
		expect(shelvedDecision.remediationAction).toBe("escalate_to_user");
		const backlogDecision = classifyMonitorAiRemediationAction({
			runId: "r-backlog",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "deep_behavioral_regression",
			isolationTriages: activeDispatch.report.isolationTriages,
			attribution: activeDispatch.report.attribution,
			localTaskContext: { taskId: "55def", columnId: "backlog", hasExplicitUserStop: false },
		});
		expect(backlogDecision.remediationAction).toBe("escalate_to_user");

		// 场景 6：跨机远端来源（attributedInstanceId !== currentInstanceId）严禁与本机同号 taskId 碰撞
		const remoteCollisionDecision = classifyMonitorAiRemediationAction({
			runId: "r-remote",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "deep_behavioral_regression",
			isolationTriages: activeDispatch.report.isolationTriages,
			attribution: {
				commitSha: badCommit,
				subject: "remote commit",
				authorName: "peer",
				authorEmail: "peer@example.com",
				source: "kanban_origin_trailer",
				attributedTaskId: "55def",
				attributedInstanceId: "peer-remote-instance",
				attributedWorkspaceId: "cline-kanban",
				matchedBy: "trailer",
			},
			localTaskContext: { taskId: "55def", columnId: "in_progress", hasExplicitUserStop: false },
			currentInstanceId: "local-instance-01",
		});
		expect(remoteCollisionDecision.remediationAction).toBe("escalate_to_user");
		expect(remoteCollisionDecision.taskMessageDispatchPlan).toBeNull();

		// 场景 7：权威 Stop 存储读取失败（stopCheckUnavailable=true）→ 即使浅层 typecheck 错误也必须 fail-closed 上报用户
		const unavailableStopDecision = classifyMonitorAiRemediationAction({
			runId: "r-stop-unavailable",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "typecheck_error",
			isolationTriages: [],
			attribution: activeDispatch.report.attribution,
			localTaskContext: {
				taskId: "55def",
				columnId: "in_progress",
				hasExplicitUserStop: false,
				stopCheckUnavailable: true,
			},
		});
		expect(unavailableStopDecision.remediationAction).toBe("escalate_to_user");

		// 场景 8：工作区索引解析失败导致 provenance/Stop 不可读（即便 attribution 无任务 ID）→ 必须 fail-closed 上报用户
		const unavailableWorkspaceDecision = classifyMonitorAiRemediationAction({
			runId: "r-ws-unavailable",
			targetCommitSha: badCommit,
			firstBadCommitSha: badCommit,
			failureCategory: "typecheck_error",
			isolationTriages: [],
			attribution: {
				commitSha: badCommit,
				subject: "some commit",
				authorName: "dev",
				authorEmail: "dev@example.com",
				source: "commit_only",
				attributedTaskId: null,
				attributedInstanceId: null,
				attributedWorkspaceId: null,
				matchedBy: null,
			},
			localTaskContext: null,
			workspaceStateUnavailableReason: "workspace index corrupted",
		});
		expect(unavailableWorkspaceDecision.remediationAction).toBe("escalate_to_user");
	});

	it("triage 拒绝非失败 runRecord、历史排抖先切回 targetCommitSha 且 0/2 flake 绝不误归因单提交", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "monitor-ai-triage-safety",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "safety", version: "1.0.0" }, null, 2));
		writeFileSync(join(root, "src", "v.ts"), "export const V = 1;\n");
		const c1 = repo.commitAllRepositoryFilesAtDate({
			message: "c1",
			authorAndCommitterIsoDate: "2026-12-10T01:00:00Z",
		});

		const stateRoot = join(fixture.fixtureRootDirectoryPath, "train-state");
		const receiptRoot = join(fixture.fixtureRootDirectoryPath, "receipts");
		const passedRun = await runMainlineTestTrain({
			repositoryPath: root,
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 }),
		});
		expect(passedRun.outcome).toBe("passed");
		if (passedRun.outcome !== "passed" || !passedRun.isolatedWorktreePath) return;

		// 1. 对非失败 Run 显式拒绝
		await expect(
			triageAndAttributeMainlineFailure({
				repositoryPath: root,
				isolatedWorktreePath: passedRun.isolatedWorktreePath,
				runRecord: passedRun.runRecord,
				stateRootDirectory: stateRoot,
			}),
		).rejects.toThrow(/非失败运行/u);

		// 2. 创建 c2（失败）与 c3（后续提交），手动把 isolatedWorktree 拨到 c3，验证历史排抖强制切回 c2
		writeFileSync(join(root, "src", "v.ts"), "export const V = 2;\n");
		const c2 = repo.commitAllRepositoryFilesAtDate({
			message: "c2 flaky run target",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});
		const failedRun = await runMainlineTestTrain({
			repositoryPath: root,
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				if (input.stage === "root-tests") {
					return {
						exitCode: 1,
						stdout: "",
						stderr: "transient flake",
						durationMs: 10,
						failingTestFiles: ["test/integration/flaky.integration.test.ts"],
					};
				}
				return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
			},
		});
		expect(failedRun.outcome).toBe("failed");
		if (failedRun.outcome !== "failed" || !failedRun.isolatedWorktreePath) return;

		writeFileSync(join(root, "src", "v.ts"), "export const V = 3;\n");
		const c3 = repo.commitAllRepositoryFilesAtDate({
			message: "c3 newer commit",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});
		prepareIsolatedTrainWorktree({
			sourceRepositoryPath: root,
			gitCommonDirectory: resolveGitCommonDirectory(root),
			worktreePath: failedRun.isolatedWorktreePath,
			targetCommitSha: c3,
		});
		expect(readFileSync(join(failedRun.isolatedWorktreePath, "src", "v.ts"), "utf8")).toContain("V = 3");

		let observedSourceDuringIsolation = "";
		const flakeReport = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: failedRun.runRecord,
			isolatedRunner: async ({ worktreePath }) => {
				observedSourceDuringIsolation = readFileSync(join(worktreePath, "src", "v.ts"), "utf8");
				return { passed: true, errorExcerpt: null };
			},
			stateRootDirectory: stateRoot,
		});
		expect(observedSourceDuringIsolation).toContain("V = 2");
		expect(c1).not.toBe(c2);
		// 0/2 排抖通过 → 严禁归因单个提交（firstBadCommitSha 与 attribution 必须为 null）
		expect(flakeReport.report.firstBadCommitSha).toBeNull();
		expect(flakeReport.report.attribution).toBeNull();
		expect(flakeReport.report.failureCategory).toBe("flake_or_cross_file_pollution");
		expect(flakeReport.report.remediationAction).toBe("escalate_to_user");

		// 3. 信号终止（如 SIGTERM exitCode=143）或无失败文件列表的测试阶段（疑似 canary/crash）绝不直接归因
		const signalRunRecord = {
			...failedRun.runRecord,
			runId: "train-signal-143",
			failingTestFiles: [],
			stages: [
				{
					stage: "lint" as const,
					status: "failed" as const,
					durationMs: 10,
					exitCode: 143,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: "terminated by SIGTERM",
				},
			],
		};
		const signalTriage = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: signalRunRecord,
			stateRootDirectory: stateRoot,
		});
		expect(signalTriage.report.firstBadCommitSha).toBeNull();
		expect(signalTriage.report.attribution).toBeNull();
		expect(signalTriage.report.remediationAction).toBe("escalate_to_user");

		const noFileEvidenceTestRunRecord = {
			...failedRun.runRecord,
			runId: "train-no-file-evidence",
			failingTestFiles: [],
			stages: [
				{
					stage: "root-tests" as const,
					status: "failed" as const,
					durationMs: 10,
					exitCode: 1,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: "mutation canary aborted",
				},
			],
		};
		const noFileTriage = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: noFileEvidenceTestRunRecord,
			stateRootDirectory: stateRoot,
		});
		expect(noFileTriage.report.firstBadCommitSha).toBeNull();
		expect(noFileTriage.report.attribution).toBeNull();
		expect(noFileTriage.report.remediationAction).toBe("escalate_to_user");

		// 4. 静态阶段（typecheck）前序绿基线本身也失败（环境变化）→ 保留归因未知并上报用户，不错误归咎当前提交
		const staticStageRunRecord = {
			...failedRun.runRecord,
			runId: "train-non-green-baseline",
			previousWatermarkCommitSha: c1,
			batchedCommitShas: [c2],
			failingTestFiles: [],
			stages: [
				{
					stage: "typecheck" as const,
					status: "failed" as const,
					durationMs: 10,
					exitCode: 1,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: "error TS2304",
				},
			],
		};
		const nonGreenBaselineTriage = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: staticStageRunRecord,
			stageBisectRunner: async () => ({ passed: false, errorExcerpt: "error TS2304" }),
			stateRootDirectory: stateRoot,
		});
		expect(nonGreenBaselineTriage.report.firstBadCommitSha).toBeNull();
		expect(nonGreenBaselineTriage.report.attribution).toBeNull();
		expect(nonGreenBaselineTriage.report.remediationAction).toBe("escalate_to_user");

		// 5. 多提交二分探针遇到 infraOrSignalFailure=true → 安全中止并保留 firstBadCommitSha=null
		const abortedBisect = await bisectFirstBadCommitByStageCommand({
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			batchedCommitShas: [c1, c2, c3],
			stage: "typecheck",
			stageProbeRunner: async () => ({
				passed: false,
				errorExcerpt: "ERR_DLOPEN_FAILED",
				infraOrSignalFailure: true,
			}),
		});
		expect(abortedBisect.abortedByInfraOrSignal).toBe(true);
		expect(abortedBisect.firstBadCommitSha).toBeNull();

		// 6. 隔离复跑两次均因信号/基础设施异常失败 → 绝不计为 deterministic_regression，保留归因未知
		const infraIsolation = await triageFailingTestFilesTwoOfTwo({
			worktreePath: failedRun.isolatedWorktreePath,
			failingTestFiles: ["test/runtime/v.test.ts"],
			isolatedRunner: async () => ({
				passed: false,
				errorExcerpt: "SIGTERM",
				infraOrSignalFailure: true,
			}),
		});
		expect(infraIsolation[0]?.verdict).toBe("intermittent_flake");
		expect(infraIsolation[0]?.hadInfraOrSignalFailure).toBe(true);

		// 7. 静态阶段（typecheck）缺少独立前序绿基线（previousWatermarkCommitSha=null）→ 保留归因未知并上报用户
		const noBaselineTriage = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: {
				...staticStageRunRecord,
				runId: "train-no-baseline",
				previousWatermarkCommitSha: null,
			},
			stageBisectRunner: async () => ({ passed: false, errorExcerpt: "error TS2304" }),
			stateRootDirectory: stateRoot,
		});
		expect(noBaselineTriage.report.firstBadCommitSha).toBeNull();
		expect(noBaselineTriage.report.attribution).toBeNull();
		expect(noBaselineTriage.report.remediationAction).toBe("escalate_to_user");

		// 8. provenance 中包含非法条目（如 {"tasks":{"task-1":null}}）必须判为 corrupted，绝不静默返回 loaded
		const badProvenancePath = join(fixture.fixtureRootDirectoryPath, "bad-provenance.json");
		writeFileSync(badProvenancePath, JSON.stringify({ tasks: { "task-1": null } }));
		const badProvenanceRead = await readPersistedProvenanceSnapshotStrict(badProvenancePath);
		expect(badProvenanceRead.status).toBe("corrupted");
	});
});
