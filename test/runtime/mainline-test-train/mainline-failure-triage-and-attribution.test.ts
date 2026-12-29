import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeDeployImpactDeclaration } from "../../../src/cross-device-sync/deploy-impact";
import { DEPLOY_IMPACT_NOTES_REF } from "../../../src/cross-device-sync/notes";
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
import {
	attributeCommitByDeployImpactEvidence,
	collectDeployImpactEvidenceIntroducedByCommit,
	type DeployImpactEvidence,
	readTriageDeployImpactEvidence,
} from "../../../src/mainline-test-train/triage-deploy-impact-evidence";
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

	it("首坏提交是落地合并时，读取它带入的任务提交上的声明；证据不完整或不一致时只作线索", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "monitor-ai-notes" });
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo", initialBranchName: "main" });
		const root = repo.repositoryPath;
		const commitFile = (name: string, hour: string) => {
			writeFileSync(join(root, name), `${name}\n`);
			return repo.commitAllRepositoryFilesAtDate({
				message: name,
				authorAndCommitterIsoDate: `2026-12-10T${hour}:00:00Z`,
			});
		};
		commitFile("base.txt", "01");
		repo.runGit(["checkout", "-b", "task"]);
		const firstTaskCommit = commitFile("task-1.txt", "02");
		const secondTaskCommit = commitFile("task-2.txt", "03");
		repo.runGit(["checkout", "main"]);
		const mainCommit = commitFile("main.txt", "04");
		repo.runGit(["merge", "--no-ff", "-m", "land task", "task"]);
		const landing = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const declare = (commitOid: string, declaredByTaskId: string) =>
			writeDeployImpactDeclaration({
				repoPath: root,
				commitOids: [commitOid],
				categories: ["restart-only"],
				declaredByInstanceId: "inst-local",
				declaredByWorkspaceId: "ws-1",
				declaredByTaskId,
			});
		const collect = () => collectDeployImpactEvidenceIntroducedByCommit({ repositoryPath: root, commitSha: landing });
		const unattributed = attributeCommitToKanbanTask({ repositoryPath: root, commitSha: landing });
		const attribute = (evidence: DeployImpactEvidence) =>
			attributeCommitByDeployImpactEvidence(unattributed, evidence, {
				instanceId: "inst-local",
				workspaceId: "ws-1",
			});

		// 合并前主线上的声明不属于这次落地；带入的提交里还有未声明的，不认定责任
		await declare(mainCommit, "other");
		await declare(secondTaskCommit, "77abc");
		const partial = await collect();
		expect(partial).toMatchObject({ undeclaredCommitCount: 1, incompleteReason: null });
		expect(partial.declarations.map((item) => [item.commitSha, item.declaredByTaskId])).toEqual([
			[secondTaskCommit, "77abc"],
		]);
		expect(attribute(partial)).toEqual(unattributed);

		await declare(firstTaskCommit, "77abc");
		const complete = await collect();
		expect(attribute(complete)).toMatchObject({
			source: "local_task_provenance",
			attributedTaskId: "77abc",
			attributedWorkspaceId: "ws-1",
		});
		expect(attribute({ ...complete, incompleteReason: "截断" })).toEqual(unattributed);
		expect(attributeCommitByDeployImpactEvidence(unattributed, complete, { instanceId: "inst-local" })).toEqual(
			unattributed,
		);

		// 另一台设备的声明先只取到跟踪 ref：归因能读到，本机 notes 不变
		const privateRemote = fixture.createBareRepository({ repositoryDirectoryName: "private.git" });
		const localNotes = repo.runGit(["rev-parse", DEPLOY_IMPACT_NOTES_REF]).stdout.trim();
		await declare(firstTaskCommit, "another");
		repo.runGit(["remote", "add", "kanban-private", privateRemote.repositoryPath]);
		repo.runGit(["config", "kanban.crossDeviceSync.coordinationRemote", "kanban-private"]);
		repo.runGit(["push", "kanban-private", DEPLOY_IMPACT_NOTES_REF]);
		repo.runGit(["update-ref", DEPLOY_IMPACT_NOTES_REF, localNotes]);
		const withRemote = await collect();
		expect(withRemote.incompleteReason).toBeNull();
		expect(withRemote.declarations.map((item) => item.declaredByTaskId).sort()).toEqual([
			"77abc",
			"77abc",
			"another",
		]);
		expect(attribute(withRemote)).toEqual(unattributed);
		expect(repo.runGit(["rev-parse", DEPLOY_IMPACT_NOTES_REF]).stdout.trim()).toBe(localNotes);

		// 协调远端取不到时，本机已有的声明只作线索
		repo.runGit(["config", "kanban.crossDeviceSync.coordinationRemote", "missing-remote"]);
		const offline = await collect();
		expect(offline.incompleteReason).toContain("未能取回其他设备的最新声明");
		expect(offline.declarations.length).toBeGreaterThan(0);
		expect(attribute(offline)).toEqual(unattributed);

		// 带入的提交超过上限时标记不完整，不盖掉取回失败的原因
		const truncated = await collectDeployImpactEvidenceIntroducedByCommit({
			repositoryPath: root,
			commitSha: landing,
			maxInspectedCommits: 2,
		});
		expect(truncated.incompleteReason).toContain("未能取回其他设备的最新声明");
		expect(truncated.incompleteReason).toContain("超过 2 个");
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

		// 用隔离的 npm 记录默认探针实际收到的归属。手工复核历史记录不沿用列车身份。
		const bin = fixture.fixtureRootDirectoryPath;
		const probes = join(bin, "probes");
		writeFileSync(
			join(bin, "npm"),
			'#!/bin/sh\necho "$2 $KANBAN_OBSERVED_TRAIN_ID/$KANBAN_TEST_STAGE" >> "$PROBE_LOG"\n',
			{ mode: 0o755 },
		);
		vi.stubEnv("PATH", bin + ":" + process.env.PATH);
		vi.stubEnv("PROBE_LOG", probes);
		vi.stubEnv("KANBAN_OBSERVED_TRAIN_ID", "inherited");
		vi.stubEnv("KANBAN_TEST_STAGE", "root-tests");
		try {
			const params = {
				repositoryPath: root,
				isolatedWorktreePath: failedRun.isolatedWorktreePath,
				stateRootDirectory: stateRoot,
				runRecord: failedRun.runRecord,
			};
			const observedTrainId = failedRun.runRecord.runId;
			await triageAndAttributeMainlineFailure({
				...params,
				observedTrainId,
				runRecord: {
					...params.runRecord,
					failingTestFiles: ["test/sample.test.ts", "web-ui/sample.test.ts"],
				},
			});
			await triageAndAttributeMainlineFailure({
				...params,
				observedTrainId,
				runRecord: {
					...params.runRecord,
					failingTestFiles: [],
					stages: params.runRecord.stages.map((s) => ({ ...s, stage: "typecheck" as const })),
				},
			});
			await triageAndAttributeMainlineFailure(params);
			const id = observedTrainId + "/triage";
			expect(readFileSync(probes, "utf8").trim().split("\n")).toEqual([
				"test:guarded " + id,
				"test:guarded " + id,
				"web:test " + id,
				"web:test " + id,
				"typecheck " + id,
				"test:guarded /",
				"test:guarded /",
			]);
		} finally {
			vi.unstubAllEnvs();
		}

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

		const failedRunWorktreePath = failedRun.isolatedWorktreePath;
		// 1b. 本机 provenance 认不出时，用首坏提交上的部署影响声明认定本机任务；别的设备的声明只作线索，不改处置
		const triageWithDeclarationFrom = async (declaredByInstanceId: string, declaredByWorkspaceId = "ws-1") => {
			repo.runGit(["update-ref", "-d", DEPLOY_IMPACT_NOTES_REF]);
			await writeDeployImpactDeclaration({
				repoPath: root,
				commitOids: [badCommit],
				categories: ["session-continuity"],
				reason: "改了会话协议",
				declaredByInstanceId,
				declaredByWorkspaceId,
				declaredByTaskId: "77abc",
			});
			return await triageAndAttributeMainlineFailure({
				repositoryPath: root,
				isolatedWorktreePath: failedRunWorktreePath,
				runRecord: failedRun.runRecord,
				currentInstanceId: "inst-local",
				currentWorkspaceId: "ws-1",
				resolveLocalTaskContext: async (taskId) => ({
					taskId,
					columnId: "in_progress",
					hasExplicitUserStop: false,
				}),
				isolatedRunner: async () => ({ passed: false, errorExcerpt: "AssertionError: invariant" }),
				stateRootDirectory: stateRoot,
			});
		};
		const declaredLocally = await triageWithDeclarationFrom("inst-local");
		expect(declaredLocally.report).toMatchObject({
			remediationAction: "dispatch_back_to_active_task",
			taskMessageDispatchPlan: { taskId: "77abc" },
			attribution: { source: "local_task_provenance", matchedBy: null, attributedWorkspaceId: "ws-1" },
		});
		// 同一实例的另一个项目里可能有同号任务，不能回派到本项目的任务
		const declaredInOtherWorkspace = await triageWithDeclarationFrom("inst-local", "ws-2");
		expect(declaredInOtherWorkspace.report).toMatchObject({
			remediationAction: "auto_fix_in_isolated_worktree",
			attribution: { source: "commit_only" },
		});
		const declaredElsewhere = await triageWithDeclarationFrom("inst-other-device");
		expect(declaredElsewhere.report).toMatchObject({
			remediationAction: "auto_fix_in_isolated_worktree",
			attribution: { source: "commit_only", attributedTaskId: null },
		});
		// 声明写在附属文件里；归因报告不多出字段，旧工作树的严格格式仍能读
		expect(Object.keys(declaredElsewhere.report).sort()).toEqual(Object.keys(activeDispatch.report).sort());
		expect(await readTriageDeployImpactEvidence(declaredElsewhere.reportPath)).toMatchObject({
			declarations: [
				{ commitSha: badCommit, categories: ["session-continuity"], declaredByInstanceId: "inst-other-device" },
			],
			incompleteReason: null,
		});
		expect(await readTriageDeployImpactEvidence(join(stateRoot, "missing.triage.json"))).toBeNull();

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

	it("测试文件确定性失败在前序绿基线复核同样失败时保留归因未知并拒绝误归因无辜首提交；新增测试不受误拦截", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "monitor-ai-baseline-guard",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "test", "runtime"), { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "baseline-guard" }));
		writeFileSync(join(root, "src", "app.ts"), "export const v = 1;\n");
		writeFileSync(join(root, "test", "runtime", "existing.test.ts"), "export {};\n");
		const baseGreen = repo.commitAllRepositoryFilesAtDate({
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

		writeFileSync(join(root, "src", "app.ts"), "export const v = 2;\n");
		const innocentFirst = repo.commitAllRepositoryFilesAtDate({
			message: "innocent commit 1",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});
		writeFileSync(join(root, "src", "app.ts"), "export const v = 3;\n");
		writeFileSync(join(root, "test", "runtime", "newly-added.test.ts"), "export {};\n");
		const secondCommitWithNewTest = repo.commitAllRepositoryFilesAtDate({
			message: "add new test",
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
							stderr: "Error: Test timed out in 15000ms.",
							durationMs: 10,
							failingTestFiles: ["test/runtime/existing.test.ts"],
						}
					: { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 },
		});
		expect(failedRun.outcome).toBe("failed");
		if (failedRun.outcome !== "failed" || !failedRun.isolatedWorktreePath) return;

		// 1) 环境/QoS 节流导致前序绿基线同样失败：必须拦截二分，绝不把 innocentFirst 判为首坏提交
		const probedCommits: string[] = [];
		const envBlocked = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: failedRun.runRecord,
			isolatedRunner: async ({ commitSha }) => {
				if (commitSha) probedCommits.push(commitSha);
				return { passed: false, errorExcerpt: "Error: Test timed out in 15000ms." };
			},
			stateRootDirectory: stateRoot,
		});
		expect(probedCommits).toEqual([baseGreen]);
		expect(envBlocked.report).toMatchObject({
			firstBadCommitSha: null,
			bisectSteps: [],
			attribution: null,
			failureCategory: "flake_or_cross_file_pollution",
			remediationAction: "escalate_to_user",
		});
		expect(envBlocked.report.remediationReason).toContain(baseGreen.slice(0, 7));

		// 2) 混合场景：A 在基线就报模块缺失，B 仅在目标提交报业务断言失败且责任卡活跃
		//    → A 被基线排除后不得污染故障分类或混入 B 责任卡的回派内容
		const mixedReport = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: {
				...failedRun.runRecord,
				runId: "mixed-env-and-new-test",
				failingTestFiles: ["test/runtime/existing.test.ts", "test/runtime/newly-added.test.ts"],
			},
			provenance: {
				tasks: {
					"88abc": {
						taskId: "88abc",
						incarnations: [
							{ observedTaskCommits: [{ commitSha: secondCommitWithNewTest, stablePatchId: null }] },
						],
					},
				},
			},
			resolveLocalTaskContext: async (taskId) => ({
				taskId,
				columnId: "in_progress",
				hasExplicitUserStop: false,
			}),
			isolatedRunner: async ({ testFile }) => ({
				passed: false,
				errorExcerpt:
					testFile === "test/runtime/existing.test.ts"
						? "Error: Cannot find module './missing-legacy'"
						: "AssertionError: business invariant failed",
			}),
			stateRootDirectory: stateRoot,
		});
		expect(mixedReport.report.firstBadCommitSha).toBe(secondCommitWithNewTest);
		expect(JSON.parse(readFileSync(`${mixedReport.reportPath}.selection.json`, "utf8"))).toMatchObject({
			firstBadCommitSha: secondCommitWithNewTest,
			attributionTestFile: "test/runtime/newly-added.test.ts",
			baselineExcludedTestFiles: ["test/runtime/existing.test.ts"],
		});
		expect(mixedReport.report).not.toHaveProperty("attributionTestFile");
		expect(mixedReport.report.failureCategory).toBe("deep_behavioral_regression");
		expect(mixedReport.report.remediationAction).toBe("dispatch_back_to_active_task");
		expect(mixedReport.report.taskMessageDispatchPlan?.taskId).toBe("88abc");
		expect(mixedReport.report.taskMessageDispatchPlan?.prompt).toContain("test/runtime/newly-added.test.ts");
		expect(mixedReport.report.taskMessageDispatchPlan?.prompt).not.toContain("test/runtime/existing.test.ts");
		expect(mixedReport.report.taskMessageDispatchPlan?.prompt).not.toContain("missing-legacy");
		expect(innocentFirst).not.toBe(secondCommitWithNewTest);

		// 3) 基线复核中任一探针遇到信号/基础设施异常 → 立即 fail-closed，不绕过继续归因后续测试
		const infraAborted = await triageAndAttributeMainlineFailure({
			repositoryPath: root,
			isolatedWorktreePath: failedRun.isolatedWorktreePath,
			runRecord: {
				...failedRun.runRecord,
				runId: "baseline-infra-abort",
				failingTestFiles: ["test/runtime/existing.test.ts", "test/runtime/newly-added.test.ts"],
			},
			isolatedRunner: async ({ testFile, commitSha }) => {
				if (commitSha === baseGreen && testFile === "test/runtime/existing.test.ts") {
					return { passed: false, errorExcerpt: "SIGTERM", infraOrSignalFailure: true };
				}
				return { passed: false, errorExcerpt: "AssertionError: business invariant failed" };
			},
			stateRootDirectory: stateRoot,
		});
		expect(infraAborted.report).toMatchObject({
			firstBadCommitSha: null,
			attribution: null,
			remediationAction: "escalate_to_user",
		});

		// 4) 历史绿水位对象缺失 / 同提交重跑变红 / 冷启动无水位 / 历史分叉非祖先 → 均安全产出 escalate_to_user 报告而不抛错或误归因
		const divergedWt = repo.createLinkedWorktree({
			worktreeDirectoryName: "diverged-wt",
			branchName: "diverged-old-watermark",
			startPoint: baseGreen,
		});
		writeFileSync(join(divergedWt.worktreePath, "src", "app.ts"), "export const v = 999;\n");
		const divergedNonAncestorWatermark = repo.commitAllRepositoryFilesAtDate({
			message: "diverged old watermark",
			authorAndCommitterIsoDate: "2026-12-10T01:02:00Z",
			workingDirectoryPath: divergedWt.worktreePath,
		});

		const guardCases = [
			{
				runId: "missing-baseline-object",
				previousWatermarkCommitSha: "deadbeef".repeat(5),
			},
			{
				runId: "same-commit-rerun-red",
				previousWatermarkCommitSha: secondCommitWithNewTest,
				batchedCommitShas: [secondCommitWithNewTest],
			},
			{
				runId: "cold-start-no-baseline",
				previousWatermarkCommitSha: null,
				batchedCommitShas: [secondCommitWithNewTest],
			},
			{
				runId: "diverged-non-ancestor-baseline",
				previousWatermarkCommitSha: divergedNonAncestorWatermark,
				batchedCommitShas: [secondCommitWithNewTest],
			},
		];
		for (const guard of guardCases) {
			const res = await triageAndAttributeMainlineFailure({
				repositoryPath: root,
				isolatedWorktreePath: failedRun.isolatedWorktreePath,
				runRecord: {
					...failedRun.runRecord,
					runId: guard.runId,
					previousWatermarkCommitSha: guard.previousWatermarkCommitSha,
					...(guard.batchedCommitShas ? { batchedCommitShas: guard.batchedCommitShas } : {}),
				},
				isolatedRunner: async ({ commitSha }) => ({
					// 模拟分叉旧水位本身可以通过测试，但因不是目标提交祖先仍不可直接将目标提交判为首坏
					passed: commitSha === divergedNonAncestorWatermark,
					errorExcerpt: "AssertionError: red",
				}),
				stateRootDirectory: stateRoot,
			});
			expect(res.report, guard.runId).toMatchObject({
				firstBadCommitSha: null,
				attribution: null,
				remediationAction: "escalate_to_user",
			});
		}
	});
});
