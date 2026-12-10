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
	type TaskOwnershipExecutionContext,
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
		while (activeFixtures.length > 0) activeFixtures.pop()?.cleanup();
	});

	it("2/2 隔离排抖准确区分确定性回归、偶发抖动、并行跨文件污染与基础设施信号故障", async () => {
		const attempts = new Map<string, number>();
		const triages = await triageFailingTestFilesTwoOfTwo({
			worktreePath: "/tmp/unused",
			failingTestFiles: [
				"test/integration/polluted-parallel.integration.test.ts",
				"test/runtime/flaky.test.ts",
				"test/runtime/deterministic.test.ts",
				"test/runtime/infra-crash.test.ts",
			],
			isolatedRunner: async ({ testFile }) => {
				const attempt = (attempts.get(testFile) ?? 0) + 1;
				attempts.set(testFile, attempt);
				if (testFile.includes("polluted-parallel")) return { passed: true, errorExcerpt: null };
				if (testFile.includes("flaky"))
					return { passed: attempt === 2, errorExcerpt: attempt === 1 ? "timeout" : null };
				if (testFile.includes("infra-crash"))
					return { passed: false, errorExcerpt: "SIGTERM", infraOrSignalFailure: true };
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
		});
		expect(byFile.get("test/runtime/deterministic.test.ts")).toMatchObject({
			verdict: "deterministic_regression",
			isolatedFailureCount: 2,
		});
		expect(byFile.get("test/runtime/infra-crash.test.ts")).toMatchObject({
			verdict: "intermittent_flake",
			hadInfraOrSignalFailure: true,
		});
	});

	it("多提交二分定位（含跳过新增测试前旧提交与静态阶段二分）、跨机 trailer 与本地 provenance 归因", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "monitor-ai-attribution",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "feature"), { recursive: true });
		mkdirSync(join(root, "test", "runtime"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "attr-mini" }));
		writeFileSync(join(root, "src", "feature", "calc.ts"), "export const BROKEN = false;\n");
		repo.commitAllRepositoryFilesAtDate({ message: "green base", authorAndCommitterIsoDate: "2026-12-10T01:00:00Z" });

		writeFileSync(join(root, "src", "feature", "other.ts"), "export const OK = 1;\n");
		const c1 = repo.commitAllRepositoryFilesAtDate({
			message: "unrelated 1",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});
		writeFileSync(join(root, "src", "feature", "calc.ts"), "export const BROKEN = true;\n");
		const c2 = repo.commitAllRepositoryFilesAtDate({
			message:
				"feat: change calc\n\nKanban-Origin-Instance-Id: peer-mac-studio\nKanban-Origin-Workspace-Id: cline-kanban\nKanban-Origin-Task-Id: ab123\n",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});
		writeFileSync(join(root, "src", "feature", "other.ts"), "export const OK = 2;\n");
		const c3 = repo.commitAllRepositoryFilesAtDate({
			message: "unrelated 3",
			authorAndCommitterIsoDate: "2026-12-10T01:15:00Z",
		});
		writeFileSync(join(root, "test", "runtime", "calc.test.ts"), "export {};\n");
		const c4WithTest = repo.commitAllRepositoryFilesAtDate({
			message: "add calc test",
			authorAndCommitterIsoDate: "2026-12-10T01:18:00Z",
		});

		expect(
			parseKanbanOriginTrailersFromCommitMessage(
				"msg\n\nKanban-Origin-Instance-Id: peer\nKanban-Origin-Task-Id: ab123\n",
			),
		).toEqual({
			originInstanceId: "peer",
			originWorkspaceId: null,
			originTaskId: "ab123",
		});

		const isolatedWt = repo.createLinkedWorktree({
			worktreeDirectoryName: "bisect-wt",
			branchName: "bisect-probe",
			startPoint: c4WithTest,
		});
		const checkCalc = async ({ worktreePath }: { worktreePath: string }) => ({
			passed: !readFileSync(join(worktreePath, "src", "feature", "calc.ts"), "utf8").includes("BROKEN = true"),
			errorExcerpt: "broken",
		});

		// 新增测试文件在 c1/c2/c3 不存在 → 自动跳过并命中 c4WithTest；全区间存在时精准命中 c2
		expect(
			(
				await bisectFirstBadCommitInIsolatedWorktree({
					isolatedWorktreePath: isolatedWt.worktreePath,
					batchedCommitShas: [c1, c2, c3, c4WithTest],
					failingTestFile: "test/runtime/calc.test.ts",
					isolatedRunner: checkCalc,
				})
			).firstBadCommitSha,
		).toBe(c4WithTest);
		expect(
			(
				await bisectFirstBadCommitInIsolatedWorktree({
					isolatedWorktreePath: isolatedWt.worktreePath,
					batchedCommitShas: [c1, c2, c3],
					failingTestFile: "src/feature/calc.ts",
					isolatedRunner: checkCalc,
				})
			).firstBadCommitSha,
		).toBe(c2);
		expect(
			(
				await bisectFirstBadCommitByStageCommand({
					isolatedWorktreePath: isolatedWt.worktreePath,
					batchedCommitShas: [c1, c2, c3],
					stage: "typecheck",
					stageProbeRunner: checkCalc,
				})
			).firstBadCommitSha,
		).toBe(c2);
		// 二分遇基础设施故障中止并返回 null
		expect(
			await bisectFirstBadCommitByStageCommand({
				isolatedWorktreePath: isolatedWt.worktreePath,
				batchedCommitShas: [c1, c2, c3],
				stage: "typecheck",
				stageProbeRunner: async () => ({
					passed: false,
					errorExcerpt: "ERR_DLOPEN_FAILED",
					infraOrSignalFailure: true,
				}),
			}),
		).toMatchObject({ abortedByInfraOrSignal: true, firstBadCommitSha: null });

		// trailer 归因 + stablePatchId 归因 + 拒绝误归因无辜 headCommit
		expect(attributeCommitToKanbanTask({ repositoryPath: root, commitSha: c2 })).toMatchObject({
			source: "kanban_origin_trailer",
			attributedTaskId: "ab123",
			attributedInstanceId: "peer-mac-studio",
			matchedBy: "trailer",
		});
		const c3PatchId = computeCommitStablePatchId(root, c3);
		expect(c3PatchId).toMatch(/^[a-f0-9]{40}$/u);
		expect(
			attributeCommitToKanbanTask({
				repositoryPath: root,
				commitSha: c3,
				provenance: {
					tasks: {
						"99abc": {
							taskId: "99abc",
							incarnations: [{ observedTaskCommits: [{ commitSha: "1".repeat(40), stablePatchId: c3PatchId }] }],
						},
					},
				},
			}),
		).toMatchObject({ source: "local_task_provenance", attributedTaskId: "99abc", matchedBy: "stable_patch_id" });
		expect(
			attributeCommitToKanbanTask({
				repositoryPath: root,
				commitSha: c3,
				provenance: { tasks: { innocent: { taskId: "innocent", lastWorkspaceGitSnapshot: { headCommit: c3 } } } },
			}),
		).toMatchObject({ source: "commit_only", attributedTaskId: null });
	});

	it("选项 A 处置路由矩阵与 triage 端到端安全边界（非失败拒绝、切回 target、0/2 与信号/缺基线未知、损坏 provenance）", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "monitor-ai-option-a" });
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "server"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "opt-a" }));
		writeFileSync(join(root, "src", "server", "logic.ts"), "export const VAL = 1;\n");
		const c1 = repo.commitAllRepositoryFilesAtDate({
			message: "base green",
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

		await expect(
			triageAndAttributeMainlineFailure({
				repositoryPath: root,
				isolatedWorktreePath: passedRun.isolatedWorktreePath,
				runRecord: passedRun.runRecord,
				stateRootDirectory: stateRoot,
			}),
		).rejects.toThrow(/非失败运行/u);

		writeFileSync(join(root, "src", "server", "logic.ts"), "export const VAL = 2;\n");
		const badCommit = repo.commitAllRepositoryFilesAtDate({
			message: "break logic",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});
		const failedRun = await runMainlineTestTrain({
			repositoryPath: root,
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) =>
				input.stage === "root-tests"
					? {
							exitCode: 1,
							stdout: "",
							stderr: "AssertionError: invariant",
							durationMs: 10,
							failingTestFiles: ["test/runtime/server/logic.test.ts"],
						}
					: { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 },
		});
		expect(failedRun.outcome).toBe("failed");
		if (failedRun.outcome !== "failed" || !failedRun.isolatedWorktreePath) return;

		// 1. 端到端活跃非 Stop 深层回归 → 生成 task message 回派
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
			resolveLocalTaskContext: async (taskId) => ({ taskId, columnId: "in_progress", hasExplicitUserStop: false }),
			isolatedRunner: async () => ({ passed: false, errorExcerpt: "AssertionError: invariant" }),
			stateRootDirectory: stateRoot,
		});
		expect(activeDispatch.report.remediationAction).toBe("dispatch_back_to_active_task");
		expect(activeDispatch.report.taskMessageDispatchPlan?.taskId).toBe("55def");
		expect(activeDispatch.report.taskMessageDispatchPlan?.prompt).toContain(badCommit);

		// 2. 表驱动覆盖选项 A 全部关键边界
		expect(
			classifyMonitorAiFailureCategory({ failedStage: "typecheck", errorExcerpt: "TS2305", isolationTriages: [] }),
		).toBe("typecheck_error");
		const optionACases: Array<{
			name: string;
			failureCategory: "typecheck_error" | "deep_behavioral_regression";
			localTaskContext: TaskOwnershipExecutionContext | null;
			remoteInstanceId?: string | null;
			workspaceUnavailable?: string | null;
			expected: "auto_fix_in_isolated_worktree" | "dispatch_back_to_active_task" | "escalate_to_user";
		}> = [
			{
				name: "shallow-active",
				failureCategory: "typecheck_error",
				localTaskContext: { taskId: "55def", columnId: "in_progress", hasExplicitUserStop: false },
				expected: "auto_fix_in_isolated_worktree",
			},
			{
				name: "done-deep",
				failureCategory: "deep_behavioral_regression",
				localTaskContext: { taskId: "55def", columnId: "trash", hasExplicitUserStop: false },
				expected: "auto_fix_in_isolated_worktree",
			},
			{
				name: "stop-deep",
				failureCategory: "deep_behavioral_regression",
				localTaskContext: { taskId: "55def", columnId: "review", hasExplicitUserStop: true },
				expected: "escalate_to_user",
			},
			{
				name: "stop-shallow",
				failureCategory: "typecheck_error",
				localTaskContext: { taskId: "55def", columnId: "in_progress", hasExplicitUserStop: true },
				expected: "escalate_to_user",
			},
			{
				name: "shelved",
				failureCategory: "deep_behavioral_regression",
				localTaskContext: { taskId: "55def", columnId: "in_progress", isShelved: true },
				expected: "escalate_to_user",
			},
			{
				name: "backlog",
				failureCategory: "deep_behavioral_regression",
				localTaskContext: { taskId: "55def", columnId: "backlog" },
				expected: "escalate_to_user",
			},
			{
				name: "remote-collision",
				failureCategory: "deep_behavioral_regression",
				localTaskContext: { taskId: "55def", columnId: "in_progress" },
				remoteInstanceId: "peer-remote",
				expected: "escalate_to_user",
			},
			{
				name: "stop-unreadable",
				failureCategory: "typecheck_error",
				localTaskContext: { taskId: "55def", columnId: "in_progress", stopCheckUnavailable: true },
				expected: "escalate_to_user",
			},
			{
				name: "workspace-unreadable",
				failureCategory: "typecheck_error",
				localTaskContext: null,
				workspaceUnavailable: "index corrupted",
				expected: "escalate_to_user",
			},
		];
		for (const c of optionACases) {
			const decision = classifyMonitorAiRemediationAction({
				runId: `r-${c.name}`,
				targetCommitSha: badCommit,
				firstBadCommitSha: badCommit,
				failureCategory: c.failureCategory,
				isolationTriages: activeDispatch.report.isolationTriages,
				attribution:
					c.remoteInstanceId && activeDispatch.report.attribution
						? {
								...activeDispatch.report.attribution,
								attributedInstanceId: c.remoteInstanceId,
								source: "kanban_origin_trailer",
								matchedBy: "trailer",
							}
						: activeDispatch.report.attribution,
				localTaskContext: c.localTaskContext,
				currentInstanceId: "local-instance-01",
				workspaceStateUnavailableReason: c.workspaceUnavailable ?? null,
			});
			expect(decision.remediationAction, c.name).toBe(c.expected);
		}

		// 3. 历史排抖切回 targetCommitSha + 0/2 flake 绝不误归因单提交
		writeFileSync(join(root, "src", "server", "logic.ts"), "export const VAL = 3;\n");
		const c3 = repo.commitAllRepositoryFilesAtDate({
			message: "newer c3",
			authorAndCommitterIsoDate: "2026-12-10T01:15:00Z",
		});
		prepareIsolatedTrainWorktree({
			sourceRepositoryPath: root,
			gitCommonDirectory: resolveGitCommonDirectory(root),
			worktreePath: failedRun.isolatedWorktreePath,
			targetCommitSha: c3,
		});
		let seenSrc = "";
		const flakeReport = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: failedRun.runRecord,
			isolatedRunner: async ({ worktreePath }) => {
				seenSrc = readFileSync(join(worktreePath, "src", "server", "logic.ts"), "utf8");
				return { passed: true, errorExcerpt: null };
			},
			stateRootDirectory: stateRoot,
		});
		expect(seenSrc).toContain("VAL = 2");
		expect(flakeReport.report).toMatchObject({
			firstBadCommitSha: null,
			attribution: null,
			remediationAction: "escalate_to_user",
		});

		// 4. 信号终止 / 无文件级测试报告 / 静态阶段前序基线亦红或缺失 → 均保留未知并上报
		const safetyRuns = [
			{
				...failedRun.runRecord,
				runId: "sig-143",
				failingTestFiles: [],
				stages: [
					{
						stage: "lint" as const,
						status: "failed" as const,
						durationMs: 5,
						exitCode: 143,
						receiptPath: null,
						failingTestFiles: [],
						errorSummary: "SIGTERM",
					},
				],
			},
			{
				...failedRun.runRecord,
				runId: "no-files",
				failingTestFiles: [],
				stages: [
					{
						stage: "root-tests" as const,
						status: "failed" as const,
						durationMs: 5,
						exitCode: 1,
						receiptPath: null,
						failingTestFiles: [],
						errorSummary: "canary",
					},
				],
			},
			{
				...failedRun.runRecord,
				runId: "red-base",
				previousWatermarkCommitSha: c1,
				batchedCommitShas: [badCommit],
				failingTestFiles: [],
				stages: [
					{
						stage: "typecheck" as const,
						status: "failed" as const,
						durationMs: 5,
						exitCode: 1,
						receiptPath: null,
						failingTestFiles: [],
						errorSummary: "TS2304",
					},
				],
			},
			{
				...failedRun.runRecord,
				runId: "null-base",
				previousWatermarkCommitSha: null,
				batchedCommitShas: [badCommit],
				failingTestFiles: [],
				stages: [
					{
						stage: "typecheck" as const,
						status: "failed" as const,
						durationMs: 5,
						exitCode: 1,
						receiptPath: null,
						failingTestFiles: [],
						errorSummary: "TS2304",
					},
				],
			},
		];
		for (const runRecord of safetyRuns) {
			const res = await triageAndAttributeMainlineFailure({
				repositoryPath: root,
				isolatedWorktreePath: failedRun.isolatedWorktreePath,
				runRecord,
				stageBisectRunner: async () => ({ passed: false, errorExcerpt: "TS2304" }),
				stateRootDirectory: stateRoot,
			});
			expect(res.report, runRecord.runId).toMatchObject({
				firstBadCommitSha: null,
				attribution: null,
				remediationAction: "escalate_to_user",
			});
		}

		// 5. 损坏 provenance 必须判 corrupted
		const badProvPath = join(fixture.fixtureRootDirectoryPath, "bad-prov.json");
		writeFileSync(badProvPath, JSON.stringify({ tasks: { t1: null } }));
		expect((await readPersistedProvenanceSnapshotStrict(badProvPath)).status).toBe("corrupted");
	});
});
