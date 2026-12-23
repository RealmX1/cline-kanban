import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	digest,
	enablePublicFirst,
	publicDestination,
	publicMainRef,
} from "../../../src/cross-device-sync/public-first";
import { syncTask } from "../../../src/cross-device-sync/task-sync";
import { planBaseBranchSyncValidation } from "../../../src/mainline-test-train/base-branch-sync-validation-planner";
import {
	assessTaskValidation,
	prepareTaskValidationRecheck,
	prepareUnreferencedPublicationCheck,
	TASK_VALIDATION_CAPABILITY,
	type TaskValidationAssessment,
} from "../../../src/mainline-test-train/task-validation-reuse";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

afterEach(() => vi.unstubAllEnvs());
function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return digest(text);
}

const policy = { schemaVersion: 1, enabled: true, highBlastRadiusPathGlobs: ["src/**"] };
const taskId = "fixture";
const op = "handback-first";

function plan(taskValidation: TaskValidationAssessment, stalled = false) {
	const { snapshot } = taskValidation;
	return planBaseBranchSyncValidation({
		taskValidation,
		policy,
		policySha256: taskValidation.policySha256,
		npmExecutablePath: "/node/npm",
		ledgerId: "isolated",
		candidateBinding: {
			baseRef: "main",
			fixedBaseCommitSha: snapshot.base,
			candidateHeadSha: snapshot.candidate,
			candidateTreeOid: snapshot.tree,
			worktreeDirty: false,
			dirtyPaths: [],
		},
		trainReadiness: {
			trainOutage: stalled ? "stalled" : null,
			platformKey: "darwin-arm64-node22",
			osPlatform: "darwin",
			cpuArch: "arm64",
			watermark: null,
			latestRun: null,
			activeTrainLockPresent: false,
			launchdAgentLoaded: true,
			allowBootstrapTrigger: false,
			allowDeferWhenTrainRed: false,
		},
		affectedPlan: {
			changedFiles: ["src/feature.ts"],
			runWebTypecheck: false,
			webSkipReason: "backend",
			webTestMode: "skip",
			webRelatedInputFiles: [],
			rootRelatedInputFiles: ["src/feature.ts"],
			explicitPrecommitTestFiles: [],
			precommitTestMode: "related",
			selectedPrecommitTestFiles: ["test/feature.test.ts"],
			truncatedPrecommitOverflowFiles: [],
			totalAffectedPrecommitCount: 1,
			maxPrecommitFiles: 60,
			selectedIntegrationTestFiles: [],
			truncatedIntegrationOverflowFiles: [],
			highBlastRadiusMatches: ["src/feature.ts"],
			platformSpecificMatches: [],
			policyEnabled: true,
		},
	}).validationPlan;
}

async function setup(stalled = false) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(fixture.fixtureRootDirectoryPath, "ledger"));
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo", initialBranchName: "main" });
	const origin = fixture.createBareRepository({ repositoryDirectoryName: "origin.git" });
	const commit = (root: string, message: string) =>
		repo.commitAllRepositoryFilesAtDate({
			workingDirectoryPath: root,
			message,
			authorAndCommitterIsoDate: "2026-12-18T00:00:00Z",
		});
	const main = repo.repositoryPath;
	repo.runGit(["config", "user.name", "Fixture"]);
	repo.runGit(["config", "user.email", "fixture@example.invalid"]);
	write(join(main, "test/mainline-test-train-policy.json"), JSON.stringify(policy));
	write(join(main, "test/feature.test.ts"), "// shared consumer");
	const lines = Array.from({ length: 12 }, (_, i) => `// line ${i}`).join("\n");
	write(join(main, "src/feature.ts"), lines);
	write(join(main, ".gitignore"), "node_modules/\n");
	for (const prefix of ["", "web-ui"]) write(join(main, prefix, "package-lock.json"), "{}");
	commit(main, "base");
	repo.runGit(["remote", "add", "origin", origin.repositoryPath]);
	repo.runGit(["push", "origin", "main"]);
	const root = realpathSync(
		repo.createLinkedWorktree({ worktreeDirectoryName: "task", branchName: "topic" }).worktreePath,
	);
	const git = (...args: string[]) => repo.runGit(args, { workingDirectoryPath: root }).stdout.trim();
	git("checkout", "--detach");
	for (const prefix of ["", "web-ui"]) write(join(root, prefix, "node_modules/.package-lock.json"), "{}");
	write(join(root, "src/feature.ts"), `${lines}\nexport const feature = true;`);
	commit(root, "feature");
	const destination = await publicDestination(root);
	await enablePublicFirst(root, destination.fingerprint);
	const ref = await publicMainRef(root);
	if (!ref) throw new Error("missing reference");
	await syncTask(root, { mode: "absorb" });
	const ops = join(git("rev-parse", "--absolute-git-dir"), "base-branch-sync", "durable-operations");
	function context(extra: Record<string, unknown>, operationId = "resume") {
		const dir = join(ops, operationId);
		write(
			join(dir, "operation-state.json"),
			JSON.stringify({
				taskId,
				sessionId: "session",
				operationId,
				worktree: root,
				baseRef: "main",
				publicIntent: "AUTO_ROUTE_FROM_TOPOLOGY",
				publicProtocol: `v1:${destination.fingerprint}`,
			}),
		);
		const data = JSON.stringify({
			schemaVersion: 1,
			capability: TASK_VALIDATION_CAPABILITY,
			operationId,
			taskId,
			base: git("rev-parse", String(ref)),
			candidate: git("rev-parse", "HEAD"),
			tree: git("rev-parse", "HEAD^{tree}"),
			history: "clear",
			...extra,
		});
		const key = digest(data);
		write(join(dir, "handback", `${key}.json`), data);
		write(join(dir, "handback", "current.json"), JSON.stringify(key));
		return `${operationId}/${key}`;
	}
	const first = await assessTaskValidation(
		root,
		taskId,
		context(
			stalled
				? {}
				: { review: { candidate: git("rev-parse", "HEAD"), reason: "集中验证无法隔离此任务的运行器变更" } },
			op,
		),
	);
	const initialPlan = plan(first, stalled);
	const text = JSON.stringify(initialPlan);
	const planSha256 = write(join(ops, op, "handback", `${digest(text)}.plan.json`), text);
	const { argv, coverage } = initialPlan.commands[0];
	const commandId = "1".repeat(32);
	const dir = join(ops, op, "commands", commandId);
	const sourceCommandRecordPath = join(dir, "command.json");
	const sourceCommandRecordSha256 = write(
		sourceCommandRecordPath,
		JSON.stringify({ stage: "validation", status: "COMPLETED", returncode: 0, argv }),
	);
	const receipt = join(dir, "current-tree-validation.json");
	const sha256 = write(
		receipt,
		JSON.stringify({
			kind: "base-branch-sync-current-tree-validation",
			schemaVersion: 1,
			taskId,
			sessionId: "session",
			worktree: root,
			context: "task-tree",
			treeOid: first.snapshot.tree,
			contentManifestSha256: "a".repeat(64),
			status: "passed",
			exitCode: 0,
			argv,
			coverage,
			sourceCommandRecordPath,
			sourceCommandRecordSha256,
		}),
	);
	const priorFull = { operationId: op, planSha256, records: [{ commandId, sha256 }] };
	const advance = async (name: string) => {
		write(join(main, name), name === "src/feature.ts" ? `// parallel\n${lines}` : name);
		commit(main, name);
		repo.runGit(["push", "origin", "main"]);
		await syncTask(root, { mode: "absorb" });
	};
	const current = (extra: Record<string, unknown> = {}) =>
		context({ priorFull, integration: { reviewedTree: git("rev-parse", "HEAD^{tree}"), tests: [] }, ...extra });
	return { root, ops, git, commit, first, initialPlan, advance, receipt, sha256, current, priorFull };
}

describe("隔离 Remote-first 任务验证资格", () => {
	it("连续十次主线前进只规划一次必要全量，原始成功从未成为新树覆盖", async () => {
		const { root, first, initialPlan, advance, current, receipt, sha256 } = await setup(true);
		const plans = [initialPlan];
		const resumed = await assessTaskValidation(root, taskId, current({ integration: undefined }));
		expect(resumed.outcome).toBe("reuse");
		expect(plan(resumed, true)).toMatchObject({ validationScope: "affected" });
		for (let i = 0; i < 10; i++) {
			await advance(i === 8 ? "src/feature.ts" : `parallel-${i}.txt`);
			const assessment = await assessTaskValidation(root, taskId, current());
			expect(assessment.outcome).toBe("reuse");
			expect(assessment.testedSnapshot).toEqual(first.snapshot);
			expect(assessment.snapshot.tree).not.toBe(first.snapshot.tree);
			const updated = plan(assessment);
			expect(updated).toMatchObject({
				schemaVersion: 2,
				validationScope: "affected",
				postHandback: "mainline_train",
			});
			expect(updated.commands[0].argv).toContain(assessment.snapshot.base);
			expect(updated.commands.flatMap((c) => c.coverage)).not.toContain("root-full-tests-incremental");
			const fallback = plan(assessment, true);
			expect(fallback).toMatchObject({ validationScope: "affected", postHandback: "train_on_recovery" });
			plans.push(fallback);
		}
		expect(plans.flatMap((p) => p.commands).filter((c) => c.argv.includes("check:full:incremental"))).toHaveLength(1);
		expect(digest(readFileSync(receipt, "utf8"))).toBe(sha256);
	}, 120000);
	it("当前语义复核可要求专项，真实失败、缺证、撤销及损坏的旧回执不可消失", async () => {
		const { root, ops, git, advance, current, receipt } = await setup();
		await advance("shared.ts");
		const assess = (extra: Record<string, unknown>) => assessTaskValidation(root, taskId, current(extra));
		await expect(assess({ integration: undefined })).rejects.toThrow(/补证/u);
		const targeted = await assess({
			integration: { reviewedTree: git("rev-parse", "HEAD^{tree}"), tests: ["test/feature.test.ts"] },
		});
		expect(plan(targeted).commands.at(-1)?.argv).toContain("test/feature.test.ts");
		for (const history of ["failed", "interrupted", "unknown", "revoked"])
			await expect(assess({ history })).rejects.toThrow(/先处置/u);
		await expect(assess({ capability: "unknown" })).rejects.toThrow();
		await expect(assess({ previewOnly: true })).rejects.toThrow();
		await expect(assess({ taskId: "other" })).rejects.toThrow();
		const key = current();
		const original = await assessTaskValidation(root, taskId, key);
		const check = await prepareTaskValidationRecheck(root, taskId, `${key}/${digest(JSON.stringify(original))}`);
		check(original.snapshot.base, original.snapshot.candidate);
		expect(() => check(original.snapshot.base, original.snapshot.base)).toThrow(/区间/u);
		const [opId, sha] = key.split("/");
		const statePath = join(ops, opId, "operation-state.json");
		const originalState = readFileSync(statePath, "utf8");
		write(
			statePath,
			JSON.stringify({ ...JSON.parse(originalState), publicIntent: "SYNC_LOCAL_BASE_INTO_TASK_WORKTREE_ONLY" }),
		);
		expect(() => check(original.snapshot.base, original.snapshot.candidate)).toThrow();
		write(statePath, originalState);
		write(join(ops, opId, "handback", `${sha}.revoked`), "");
		expect(() => check(original.snapshot.base, original.snapshot.candidate)).toThrow(/撤销/u);
		await expect(assessTaskValidation(root, taskId, key)).rejects.toThrow(/先处置/u);
		write(receipt, "{}");
		await expect(assess({ review: { candidate: git("rev-parse", "HEAD"), reason: "new" } })).rejects.toThrow(/摘要/u);
	}, 30000);
	it("依赖漂移、验证规则变化或任务自身追加提交后须重判", async () => {
		const { root, advance, commit, current } = await setup();
		const assess = () => assessTaskValidation(root, taskId, current());
		await advance("parallel.ts");
		const lock = join(root, "web-ui/node_modules/.package-lock.json");
		write(lock, "changed");
		expect((await assess()).reason).toBe("environment_or_policy_changed");
		write(lock, "{}");
		await advance("vitest.config.ts");
		expect((await assess()).reason).toBe("validation_inputs_changed");
		write(join(root, "src/feature.ts"), "export const feature = false;");
		commit(root, "task changed");
		expect((await assess()).reason).toBe("task_or_merge_changed");
	}, 30000);
	it("同一主线下追加提交只重判任务风险，不要求补吸收证明", async () => {
		const { root, commit, current } = await setup();
		write(join(root, "src/extra.ts"), "export const extra = true;");
		commit(root, "extra");
		const assessment = await assessTaskValidation(root, taskId, current({ integration: undefined }));
		expect(assessment.reason).toBe("task_or_merge_changed");
		expect(plan(assessment)).toMatchObject({ validationScope: "affected" });
		expect(plan(assessment, true)).toMatchObject({ validationScope: "full" });
	}, 30000);
});
it("旧会话无协商记录时可继续，确认中出现已协商工作时不能只传候选 SHA", async () => {
	const { root, ops, git, first } = await setup();
	const head = git("rev-parse", "HEAD");
	const check = await prepareUnreferencedPublicationCheck(root, taskId, head);
	check(first.snapshot.base, head);
	const path = join(ops, op, "operation-state.json");
	const prior = JSON.parse(readFileSync(path, "utf8"));
	write(path, JSON.stringify({ ...prior, publicCandidate: head, handbackMode: "task_validation_reuse_v2" }));
	expect(() => check(first.snapshot.base, head)).toThrow(/已协商/u);
	write(
		path,
		JSON.stringify({
			...prior,
			fixedBaseTip: "0".repeat(40),
			status: "QUALITY_VALIDATION_FAILED",
			handbackMode: "task_validation_reuse_v2",
		}),
	);
	expect(() => check(first.snapshot.base, head)).toThrow(/已协商/u);
}, 30000);
