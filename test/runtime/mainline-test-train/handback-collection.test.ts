import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	collectionFailureSegment,
	collectionReceipt,
	remainingHandbackCoverage,
} from "../../../scripts/run-handback-assessment";
import { evidenceDigest, type HandbackSegment } from "../../../src/mainline-test-train/handback-evidence";
import { mergeSupplement } from "../../../src/mainline-test-train/handback-history";
import { freezeOperationPlan, hasCurrentHandbackPackage } from "../../../src/mainline-test-train/handback-plan";
import { findTracker } from "../../../src/mainline-test-train/handback-tracking";
import { loadWorkspaceContext } from "../../../src/state/workspace-state";
import { capturePackagedCliSnapshot } from "../../../src/validation-cache/shared-validation-receipt-store";
import { getTaskWorktreePath } from "../../../src/workspace/task-worktree";
import { DIST_TRIGGERED_RUNTIME_TEST } from "../../runtime-integration-serial-files";
import { createHandbackWorkspace, fixture } from "./handback-fixture";

afterEach(() => vi.unstubAllEnvs());

it("交回夹具为进程内复核和采证子进程隔离宿主构建目录", () => {
	vi.stubEnv("KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY", "/unused/dist");
	const { ws } = createHandbackWorkspace();
	const env = ws.createIsolatedChildProcessEnvironment({}, { independentPtyHostLaunchIsExcluded: true });
	expect(process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY).toBeUndefined();
	expect(env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY).toBeUndefined();
});

it("末次规划超时或收到信号仅允许一次补证，绑定变化不可补签", () => {
	expect(collectionFailureSegment(true, Object.assign(new Error(), { code: "ETIMEDOUT" }), false)).toBe(
		"collection_interrupted",
	);
	expect(collectionFailureSegment(true, Object.assign(new Error(), { signal: "SIGTERM" }), false)).toBe(
		"collection_interrupted",
	);
	expect(collectionFailureSegment(true, new Error(), true)).toBe("collection_interrupted");
	expect(collectionFailureSegment(true, new Error("候选变化"), false)).toBe("collection_invalidated");
});

it("已有普通分段保持有效，打包专项缺失、中断或换包只补当前产物并保留旧失败", () => {
	const { ws } = createHandbackWorkspace();
	try {
		const root = ws.fixtureRootDirectoryPath;
		mkdirSync(join(root, "dist"));
		const cli = join(root, "dist/cli.js");
		writeFileSync(cli, "original");
		const { plan, evidence } = fixture();
		expect(hasCurrentHandbackPackage(root, plan, evidence)).toBe(true);
		plan.packaged = true;
		evidence.planDigest = evidenceDigest(plan);
		const expected = new Set([...plan.rootFiles, ...plan.webFiles]);
		expect(remainingHandbackCoverage(root, plan, evidence)?.completed).toEqual(expected);
		expect(remainingHandbackCoverage(root, plan, evidence)?.completedStatic).toEqual(
			new Set(["lint", "typecheck", "web:typecheck", "test:policy"]),
		);
		const packaged: HandbackSegment = {
			name: "packaged",
			exitCode: 0,
			signal: null,
			files: [{ file: DIST_TRIGGERED_RUNTIME_TEST, passed: 1, total: 1, failures: [] }],
		};
		evidence.segments.push(packaged);
		expect(hasCurrentHandbackPackage(root, plan, evidence)).toBe(false);
		packaged.packagedCliSha256 = capturePackagedCliSnapshot(root)?.sha256;
		expect(hasCurrentHandbackPackage(root, plan, evidence)).toBe(true);
		expect(remainingHandbackCoverage(root, plan, evidence)).toBeNull();
		writeFileSync(cli, "updated");
		expect(remainingHandbackCoverage(root, plan, evidence)?.completed).toEqual(expected);
		const updated = { ...packaged, packagedCliSha256: capturePackagedCliSnapshot(root)?.sha256 };
		const delta = { segments: [updated], probes: [], advice: null };
		const merged = mergeSupplement(evidence, delta);
		expect(hasCurrentHandbackPackage(root, plan, merged)).toBe(true);
		expect(hasCurrentHandbackPackage(root, plan, evidence)).toBe(false);
		expect(merged.exitCode).toBe(1);
		packaged.exitCode = 2;
		expect(remainingHandbackCoverage(root, plan, evidence)?.completed).toEqual(expected);
		packaged.exitCode = 1;
		expect(mergeSupplement(evidence, delta).segments).toContainEqual(packaged);
		expect(hasCurrentHandbackPackage(root, plan, mergeSupplement(evidence, delta))).toBe(false);
	} finally {
		ws.cleanup();
	}
});
it("关联任务树从同一规划清单冻结正式命令，列车恢复后只复核，不改变既有实绩", async () => {
	const { ws, ledger } = createHandbackWorkspace();
	const repo = ws.createNonBareRepository({ repositoryDirectoryName: "repo", initialBranchName: "main" });
	const taskId = "abcde";
	const path = getTaskWorktreePath(repo.repositoryPath, taskId);
	expect(path.startsWith(ws.isolatedHomeDirectoryPath)).toBe(true);
	const workspace = await loadWorkspaceContext(repo.repositoryPath);
	const marker = "[handback-failure:fixture]";
	const cards = [taskId, "12345"].map((id) => ({
		id,
		title: id,
		prompt: id === taskId ? "task" : marker,
		baseRef: "main",
		startInPlanMode: false,
		createdAt: 1000,
		updatedAt: 1000,
	}));
	mkdirSync(workspace.statePath, { recursive: true });
	writeFileSync(
		join(workspace.statePath, "board.json"),
		JSON.stringify({ columns: [{ id: "in_progress", title: "In Progress", cards }] }),
	);
	const scopeFile = join(ws.fixtureRootDirectoryPath, "scope.json");
	mkdirSync(join(repo.repositoryPath, "scripts"));
	mkdirSync(join(repo.repositoryPath, "test"));
	writeFileSync(join(repo.repositoryPath, ".gitignore"), "node_modules/\n");
	writeFileSync(
		join(repo.repositoryPath, "test/mainline-test-train-policy.json"),
		JSON.stringify({ schemaVersion: 1, enabled: true, highBlastRadiusPathGlobs: ["scripts/**"] }),
	);
	// 仅替代影响枚举与列车观测。脚本和测试共同使用同一个固定输入。
	writeFileSync(
		join(repo.repositoryPath, "scripts/plan-base-branch-sync-validation.ts"),
		`import { readFileSync } from "node:fs";
		if (process.env.KANBAN_COMMAND_EXECUTION_ID) throw new Error("deployment-env-leaked");
		process.stdout.write(readFileSync(${JSON.stringify(scopeFile)}));`,
	);
	const commit = (message: string, workingDirectoryPath: string) =>
		repo.commitAllRepositoryFilesAtDate({
			message,
			workingDirectoryPath,
			authorAndCommitterIsoDate: "2026-12-18T00:00:00Z",
		});
	const base = commit("base", repo.repositoryPath);
	mkdirSync(dirname(path), { recursive: true });
	repo.createLinkedWorktree({
		worktreeDirectoryName: "repo",
		branchName: "task",
		isolatedWorktreeParentDirectoryPath: dirname(path),
	});
	mkdirSync(join(path, "node_modules"));
	symlinkSync(join(process.cwd(), "node_modules/tsx"), join(path, "node_modules/tsx"), "dir");
	writeFileSync(join(path, "feature"), "change");
	const head = commit("change", path);
	const tree = repo.runGit(["rev-parse", "HEAD^{tree}"], { workingDirectoryPath: path }).stdout.trim();
	const { plan, evidence } = fixture();
	const scope = {
		validationPlan: {
			candidateBinding: {
				...plan.binding,
				fixedBaseCommitSha: base,
				candidateHeadSha: head,
				candidateTreeOid: tree,
			},
		},
		webRuntimeAffected: true,
		handbackScope: plan.scope,
		handbackInventory: { allRoot: plan.rootFiles, inactiveIntegrations: [] },
		route: "inline_full_before_handback",
	};
	writeFileSync(scopeFile, JSON.stringify(scope));
	// 不启动运行时，子进程只读临时 HOME 内的项目。
	const env = ws.createIsolatedChildProcessEnvironment({
		KANBAN_TASK_ID: taskId,
		KANBAN_HOOK_WORKSPACE_ID: workspace.workspaceId,
		KANBAN_PROJECT_PATH: repo.repositoryPath,
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: ledger,
	});
	env.KANBAN_COMMAND_EXECUTION_ID = "previous-deploy";
	const run = (...args: string[]) =>
		spawnSync(
			process.execPath,
			["--import", "tsx", join(process.cwd(), "scripts/run-handback-assessment.ts"), ...args],
			{ cwd: path, env, encoding: "utf8", timeout: 30000 },
		);
	const result = run("plan", "candidate", "op");
	expect(result.status, result.stderr).toBe(0);
	const { validationPlan } = JSON.parse(result.stdout);
	expect(validationPlan.commands[0].argv.slice(-4)).toEqual([
		"execute",
		"candidate",
		"op",
		validationPlan.handbackAssessment.planDigest,
	]);
	expect(run("execute", "candidate", "op", "bad").status).toBe(2);
	expect(run("plan", "candidate", "op", "--require-full").status).toBe(2);
	expect(await findTracker(path, marker, "main", taskId)).toBe("12345");
	await expect(findTracker(path, marker, "main", "12345")).rejects.toThrow(/归属/);
	scope.route = "defer_heavy_to_train";
	writeFileSync(scopeFile, JSON.stringify(scope));
	await expect(freezeOperationPlan(path, "candidate", "op", taskId)).rejects.toThrow(/无可评估范围/);
	const current = await freezeOperationPlan(path, "candidate", "op", taskId, "recheck");
	expect(evidenceDigest(current)).toBe(validationPlan.handbackAssessment.planDigest);
	vi.stubEnv("KANBAN_LOCAL_DEPLOYMENT_STAGE", "previous-stage");
	expect(evidenceDigest(await freezeOperationPlan(path, "candidate", "op", taskId, "recheck"))).toBe(
		validationPlan.handbackAssessment.planDigest,
	);
	vi.stubEnv("RUN_PACKAGED_TESTS", "1");
	await expect(freezeOperationPlan(path, "candidate", "op", taskId, "recheck")).rejects.toThrow(/采证环境/);
	vi.stubEnv("RUN_PACKAGED_TESTS", undefined);
	scope.validationPlan.candidateBinding.fixedBaseCommitSha = head;
	writeFileSync(scopeFile, JSON.stringify(scope));
	await expect(freezeOperationPlan(path, "candidate", "op", taskId, "recheck")).rejects.toThrow(/实际固定基线/);
	const receipt = collectionReceipt(current, evidence, "fixture", 143);
	expect(receipt.originalExitCode).toBe(143);
	expect(receipt).not.toHaveProperty("previewOnly");
	expect(receipt).not.toHaveProperty("decision");
}, 90000);
