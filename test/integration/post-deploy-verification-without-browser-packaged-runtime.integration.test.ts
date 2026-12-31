import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX as rejection } from "../../src/core/post-deploy-verification-done-entry-closure-contract";
import { moveTaskToColumn } from "../../src/core/task-board-mutations";
import { upsertAuthoredVerificationDefinition } from "../../src/deployment/authored-verification-definitions";
import { authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone } from "../../src/deployment/post-deploy-verification-done-entry-gate";
import {
	createDeploymentGroup,
	mutatePostDeployVerificationState,
	readPostDeployVerificationStateSnapshot,
} from "../../src/deployment/post-deploy-verification-state";
import {
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	mutateWorkspaceState,
	saveWorkspaceState,
} from "../../src/state/workspace-state";
import { waitForConditionWithinLoadSensitiveTwoTierDeadline } from "../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE as intent } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts,
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline,
} from "./runtime-integration-test-spawned-child-process-lifecycle";
import { createTaskEditorPackagedRuntimeBrowserTestFixture } from "./task-editor-packaged-runtime-browser-test-fixture";

const packagedCliPath = process.env.KANBAN_PDV_PACKAGED_CLI_PATH ?? "";
const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
	vi.unstubAllEnvs();
});

it.skipIf(!process.env.KANBAN_PDV_PACKAGED_CLI_PATH)(
	"无网页时，打包版按已提交的短暂入组拦截 HTTP 和 CLI，冷启动恢复中断的结案",
	{
		timeout: computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts({
			runtimeColdStartCount: 3,
			testBodyTimeoutBudgetMs: 70000,
		}),
	},
	async (context) => {
		const runtime = await createTaskEditorPackagedRuntimeBrowserTestFixture(packagedCliPath, children);
		const { fixture, environment } = runtime;
		const home = fixture.isolatedHomeDirectoryPath;
		const ledger = join(home, ".cline", "kanban", "inter-work-unit-relation-ledger");
		vi.stubEnv("HOME", home);
		vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", ledger);
		environment.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT = ledger;
		environment.KANBAN_AGENT_SESSION_PTY_HOST_MODE = "disabled";
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "project", initialBranchName: "main" });
		const cwd = repo.repositoryPath;
		await writeFile(join(cwd, "original.txt"), "PDV test\n");
		const commit = repo.commitAllRepositoryFilesAtDate({
			message: "fixture",
			authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
		});
		const { workspaceId } = await loadWorkspaceContext(cwd);
		const cards = ["abc12", "def34", "abc56", "def78"].map((id, index) => ({
			id,
			title: id,
			prompt: "验证",
			startInPlanMode: true,
			baseRef: "main",
			createdAt: 1234 + index,
			updatedAt: 1234 + index,
		}));
		await saveWorkspaceState(cwd, intent, {
			board: { columns: [{ id: "review", title: "Review", cards }] },
			sessions: {},
		});
		const deploymentId = randomUUID();
		await createDeploymentGroup(
			{
				workspaceId,
				deploymentId,
				deployedSourceCommit: commit,
				previousDeployedSourceCommit: null,
				sourceCheckoutPath: cwd,
				packageVersion: "0.0.1",
				tasks: [],
			},
			new Date(Date.now() - 120_000).toISOString(),
		);
		const read = async (id: string) =>
			(await readPostDeployVerificationStateSnapshot(true)).deploymentGroups[0].tasks.find(
				(task) => task.taskId === id,
			);
		const cli = async (...args: string[]) => {
			try {
				return (await promisify(execFile)(process.execPath, [packagedCliPath, ...args], { cwd, env: environment }))
					.stdout;
			} catch (error) {
				if (error instanceof Error && "stdout" in error) return String(error.stdout) + error.message;
				throw error;
			}
		};
		for (const taskId of ["abc12", "def34", "abc56"]) {
			const now = new Date().toISOString();
			await upsertAuthoredVerificationDefinition(
				{
					verificationId: randomUUID(),
					workspaceId,
					taskId,
					kind: "guided_manual",
					label: "核对部署结果",
					guidance: null,
					script: null,
					cleanup: { mode: "manual", assetsDir: null, manualSteps: [] },
					createdAtIso: now,
				},
				now,
			);
		}
		let child = await runtime.startRuntime(cwd);
		const restart = async () => {
			child.kill("SIGKILL");
			await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(context, child, {
				waitedForDescription: "结束隔离实例",
				softDeadlineMsExpectedOnUncontendedHost: 2000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10000,
			});
		};
		const { taskCardAction } = runtime.client(workspaceId);
		const move = (taskId: string, targetBoardColumnId: "review" | "validation") =>
			taskCardAction.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects.mutate({
				taskId,
				targetBoardColumnId,
			});
		const done = () =>
			taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree.mutate({ taskId: "abc12" });
		await move("def78", "validation");
		expect(await cli("task", "done", "--task-id", "def78")).toMatch(/"ok"\s*:\s*true/);
		expect(await read("def78")).toMatchObject({
			checklist: [],
			verifiedAt: null,
			postDeployVerificationClosure: { postDeployVerificationClosureOutcome: "no_checklist_items" },
		});
		expect(JSON.parse(await cli("deployment", "verification-summary"))).toMatchObject({
			pendingCount: 0,
			doneCount: 1,
			closedWithoutChecklistItemsCount: 1,
			passedCount: 0,
			closedWithUncheckedItemsReasonedCount: 0,
		});
		await move("abc12", "validation");
		await move("abc12", "review");
		await expect(done()).rejects.toThrow(rejection);
		expect(await cli("task", "done", "--task-id", "abc12")).toMatch(
			/"rejectedByPostDeployVerificationDoneEntryGate"\s*:\s*true/,
		);
		await move("def34", "validation");
		const complete = ["deployment", "verification-complete", "--deployment-id", deploymentId, "--task-id", "def34"];
		expect(await cli(...complete)).toContain("Checklist is not fully checked");
		const result = await cli(
			...complete,
			"--closure-reason-for-all-unchecked-items",
			"manual_reproduction_cost_exceeds_verification_value",
		);
		expect(result).toMatch(/"ok"\s*:\s*true/);
		expect(await read("def34")).toMatchObject({ verifiedAt: null, postDeployVerificationClosure: expect.anything() });
		await move("abc56", "validation");
		await restart();
		// 模拟 PDV 更新漏处理和授权后只提交看板的崩溃窗口；保留真实的账本、看板快照和授权。
		await mutatePostDeployVerificationState(new Date().toISOString(), (state) => {
			const group = state.deploymentGroups[0];
			group.tasks = group.tasks.filter((task) => task.taskId !== "abc12");
		});
		await authorizePostDeployVerificationDoneEntryBeforeMovingTaskCardIntoDone({
			workspaceId,
			taskId: "abc56",
			taskIncarnationCreatedAtEpochMs: 1236,
			boardColumnIdOfTaskCardBeforeMove: "validation",
			postDeployVerificationDoneEntryClosure: {
				closureReasonAppliedToRemainingUncheckedChecklistItems: {
					uncheckedChecklistItemClosureReasonCode: "manual_reproduction_cost_exceeds_verification_value",
				},
			},
			postDeployVerificationCompletionPath:
				"kanban_runtime_task_card_action_move_into_done_through_post_deploy_verification_done_entry_gate",
			nowIso: new Date(Date.now() - 90_000).toISOString(),
		});
		await mutateWorkspaceState(cwd, intent, (state) => ({
			board: moveTaskToColumn(state.board, "abc56", "trash").board,
			value: null,
		}));
		expect(
			(await loadWorkspaceBoardById(workspaceId)).columns
				.find((c) => c.id === "trash")
				?.cards.some((card) => card.id === "abc56"),
		).toBe(true);
		expect((await read("abc56"))?.doneEntryClosureAuthorizationInFlight).toBeTruthy();
		expect((await read("abc56"))?.postDeployVerificationClosure).toBeNull();
		child = await runtime.startRuntime(cwd);
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			context,
			{
				waitedForDescription: "零客户端下恢复结案和晚入组",
				softDeadlineMsExpectedOnUncontendedHost: 5000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 20000,
			},
			async () => Boolean((await read("abc56"))?.postDeployVerificationClosure && (await read("abc12"))),
		).catch(async (error) => {
			runtime.writeRuntimeOutput();
			const diagnostics = (await readFile(join(runtime.evidenceDirectory, "isolated-runtime.log"), "utf8"))
				.split("\n")
				.filter((line) => line.includes("verification") || line.includes("ledger"))
				.slice(-6);
			const facts = (await readPostDeployVerificationStateSnapshot(true)).deploymentGroups[0].tasks.map((task) => [
				task.taskId,
				task.droppedReason,
				Boolean(task.postDeployVerificationClosure),
				Boolean(task.doneEntryClosureAuthorizationInFlight),
			]);
			throw new Error(JSON.stringify({ facts, diagnostics }).slice(0, 1600), { cause: error });
		});
		const recovered = await read("abc56");
		expect(recovered?.verifiedAt).toBeNull();
		await expect(done()).rejects.toThrow(rejection);
		await restart();
		child = await runtime.startRuntime(cwd);
		await expect(done()).rejects.toThrow(rejection);
		expect(await read("abc56")).toEqual(recovered);
	},
);
