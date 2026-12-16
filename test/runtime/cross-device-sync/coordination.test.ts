import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	claimRedCommit,
	fetchAllCoordinationRefs,
	listTrackedRedClaims,
	publishGreenWatermark,
	readTrackedDeployReady,
	recomputeAndPublishDeployReady,
	resolveRedClaimsCoveredByGreen,
} from "../../../src/cross-device-sync/coordination";
import {
	classifyDeployImpact,
	planDeployBatch,
	readDeployImpactDeclarations,
	writeDeployImpactDeclaration,
	writeGreenAttestation,
} from "../../../src/cross-device-sync/deploy-impact";
import { DEPLOY_IMPACT_NOTES_REF, syncNotesWithCoordinationRemote } from "../../../src/cross-device-sync/notes";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const COMMIT_DATE = "2026-12-16T00:00:00Z";

function commitFiles(repo: IsolatedGitTestRepository, files: Record<string, string>, message: string): string {
	for (const [relativePath, contents] of Object.entries(files)) {
		const absolutePath = join(repo.repositoryPath, relativePath);
		mkdirSync(dirname(absolutePath), { recursive: true });
		writeFileSync(absolutePath, contents);
	}
	return repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: COMMIT_DATE });
}

/** 两台设备：共用公开 bare 远端与私有协调 bare 远端，main 相同，均配置好协调远端。 */
function createTwoDevicesWithCoordinationRemote() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const publicRemote = fixture.createBareRepository({ repositoryDirectoryName: "public.git" });
	const privateRemote = fixture.createBareRepository({ repositoryDirectoryName: "private.git" });
	const deviceA = fixture.createNonBareRepository({ repositoryDirectoryName: "device-a", initialBranchName: "main" });
	const c0 = commitFiles(deviceA, { "README.md": "hello\n" }, "c0");
	const c1 = commitFiles(deviceA, { "src/a.ts": "export const a = 1;\n" }, "c1");
	const c2 = commitFiles(deviceA, { "src/a.ts": "export const a = 2;\n" }, "c2");
	deviceA.runGit(["remote", "add", "origin", publicRemote.repositoryPath]);
	deviceA.runGit(["push", "origin", "main"]);
	const deviceB = fixture.createNonBareRepository({ repositoryDirectoryName: "device-b", initialBranchName: "main" });
	deviceB.runGit(["remote", "add", "origin", publicRemote.repositoryPath]);
	deviceB.runGit(["fetch", "origin"]);
	deviceB.runGit(["reset", "--hard", "origin/main"]);
	for (const device of [deviceA, deviceB]) {
		device.runGit(["remote", "add", "kanban-private", privateRemote.repositoryPath]);
		device.runGit(["config", "kanban.crossDeviceSync.coordinationRemote", "kanban-private"]);
	}
	return { fixture, publicRemote, privateRemote, deviceA, deviceB, c0, c1, c2 };
}

describe("cross-device-sync 私有协调 ref", () => {
	it("绿水位只单调推进：祖先不回退，分叉不覆盖", async () => {
		const { deviceA, deviceB, privateRemote, c0, c1, c2 } = createTwoDevicesWithCoordinationRemote();
		const base = { baseRef: "main", platformKey: "darwin-arm64-node22" };

		expect((await publishGreenWatermark({ repoPath: deviceA.repositoryPath, ...base, commitOid: c1 })).outcome).toBe(
			"published",
		);
		expect((await publishGreenWatermark({ repoPath: deviceB.repositoryPath, ...base, commitOid: c0 })).outcome).toBe(
			"already_at_or_beyond",
		);
		expect((await publishGreenWatermark({ repoPath: deviceB.repositoryPath, ...base, commitOid: c2 })).outcome).toBe(
			"published",
		);
		deviceA.runGit(["checkout", "-b", "side", c0]);
		const sideCommit = commitFiles(deviceA, { "src/side.ts": "x\n" }, "side");
		expect(
			(await publishGreenWatermark({ repoPath: deviceA.repositoryPath, ...base, commitOid: sideCommit })).outcome,
		).toBe("not_descendant");
		expect(
			privateRemote.runGit(["rev-parse", "refs/kanban-coordination/main/green/darwin-arm64-node22"]).stdout.trim(),
		).toBe(c2);
		// 私有协调仓不会出现分支 ref。
		expect(privateRemote.runGit(["for-each-ref", "refs/heads"]).stdout.trim()).toBe("");
	});

	it("deploy-ready 取各平台绿水位的共同祖先，缺必需平台时不推进", async () => {
		const { deviceA, deviceB, c1, c2 } = createTwoDevicesWithCoordinationRemote();
		await publishGreenWatermark({
			repoPath: deviceA.repositoryPath,
			baseRef: "main",
			platformKey: "p1",
			commitOid: c2,
		});
		await publishGreenWatermark({
			repoPath: deviceB.repositoryPath,
			baseRef: "main",
			platformKey: "p2",
			commitOid: c1,
		});

		const missing = await recomputeAndPublishDeployReady({
			repoPath: deviceA.repositoryPath,
			baseRef: "main",
			requiredPlatformKeys: ["p1", "p2", "p3"],
		});
		expect(missing.publish).toBeNull();

		const computed = await recomputeAndPublishDeployReady({ repoPath: deviceA.repositoryPath, baseRef: "main" });
		expect(computed.greenByPlatformKey).toEqual({ p1: c2, p2: c1 });
		expect(computed.candidateOid).toBe(c1);
		expect(computed.publish?.outcome).toBe("published");

		await fetchAllCoordinationRefs(deviceB.repositoryPath);
		expect(await readTrackedDeployReady(deviceB.repositoryPath, "main")).toBe(c1);
	});

	it("红灯认领：并发只有一方成功；本机重复认领幂等；租约过期可接管；判绿覆盖后标为已解决", async () => {
		const { deviceA, deviceB, c1, c2 } = createTwoDevicesWithCoordinationRemote();
		const claimBy = (device: IsolatedGitTestRepository, instanceId: string, nowMs?: number) =>
			claimRedCommit({
				repoPath: device.repositoryPath,
				baseRef: "main",
				redCommitSha: c1,
				holderInstanceId: instanceId,
				holderDisplayName: instanceId.toUpperCase(),
				leaseMs: 60_000,
				nowMs: nowMs ?? 1_000_000,
			});

		const [first, second] = await Promise.all([claimBy(deviceA, "inst-a"), claimBy(deviceB, "inst-b")]);
		const outcomes = [first.outcome, second.outcome].sort();
		expect(outcomes).toEqual(["claimed", "held_by_other"]);
		const winner =
			first.outcome === "claimed" ? { device: deviceA, id: "inst-a" } : { device: deviceB, id: "inst-b" };
		const loser = first.outcome === "claimed" ? { device: deviceB, id: "inst-b" } : { device: deviceA, id: "inst-a" };

		expect((await claimBy(winner.device, winner.id)).outcome).toBe("already_held_by_self");
		const takeover = await claimBy(loser.device, loser.id, 1_000_000 + 60_001);
		expect(takeover.outcome).toBe("claimed");
		if (takeover.outcome === "claimed") expect(takeover.tookOverFrom?.holderInstanceId).toBe(winner.id);

		await fetchAllCoordinationRefs(winner.device.repositoryPath);
		expect(
			await resolveRedClaimsCoveredByGreen({
				repoPath: winner.device.repositoryPath,
				baseRef: "main",
				greenCommitSha: c2,
			}),
		).toEqual([c1]);
		await fetchAllCoordinationRefs(loser.device.repositoryPath);
		const claims = await listTrackedRedClaims(loser.device.repositoryPath, "main");
		expect(claims).toHaveLength(1);
		expect(claims[0]).toMatchObject({ status: "resolved", resolvedByCommitSha: c2, holderInstanceId: loser.id });
		// 已解决后，失败若再出现可以重新认领。
		expect((await claimBy(winner.device, winner.id, 1_000_000 + 60_002)).outcome).toBe("claimed");
	});

	it("未配置协调远端时认领结果为未知", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const lonely = fixture.createNonBareRepository({ repositoryDirectoryName: "lonely", initialBranchName: "main" });
		const commit = commitFiles(lonely, { "a.txt": "a\n" }, "a");
		const result = await claimRedCommit({
			repoPath: lonely.repositoryPath,
			baseRef: "main",
			redCommitSha: commit,
			holderInstanceId: "inst",
			holderDisplayName: null,
		});
		expect(result.outcome).toBe("unknown");
	});
});

describe("cross-device-sync 部署影响 notes 与部署计划", () => {
	it("两台设备对同一提交并发声明后合并推送，两条声明都保留", async () => {
		const { deviceA, deviceB, c1 } = createTwoDevicesWithCoordinationRemote();
		await writeDeployImpactDeclaration({
			repoPath: deviceA.repositoryPath,
			commitOids: [c1],
			categories: ["dependencies"],
			reason: "升级依赖",
			nowMs: 1,
		});
		await writeDeployImpactDeclaration({
			repoPath: deviceB.repositoryPath,
			commitOids: [c1],
			categories: ["other"],
			otherDescription: "改了外部服务回调地址",
			nowMs: 2,
		});
		expect(
			(
				await syncNotesWithCoordinationRemote({
					repoPath: deviceA.repositoryPath,
					notesRef: DEPLOY_IMPACT_NOTES_REF,
					push: true,
				})
			).outcome,
		).toBe("pushed");
		expect(
			(
				await syncNotesWithCoordinationRemote({
					repoPath: deviceB.repositoryPath,
					notesRef: DEPLOY_IMPACT_NOTES_REF,
					push: true,
				})
			).outcome,
		).toBe("pushed");
		await syncNotesWithCoordinationRemote({
			repoPath: deviceA.repositoryPath,
			notesRef: DEPLOY_IMPACT_NOTES_REF,
			push: false,
		});

		const declarations = await readDeployImpactDeclarations(deviceA.repositoryPath, c1);
		expect(declarations.map((declaration) => declaration.categories).sort()).toEqual([["dependencies"], ["other"]]);
		await expect(
			writeDeployImpactDeclaration({ repoPath: deviceA.repositoryPath, commitOids: [c1], categories: ["other"] }),
		).rejects.toThrow(/other/u);
	});

	it("分类器按路径与版本常量判类", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "classify", initialBranchName: "main" });
		const base = commitFiles(
			repo,
			{ "README.md": "x\n", "src/state.ts": "export const X_SCHEMA_VERSION = 1;\n" },
			"base",
		);
		const docsOnly = commitFiles(repo, { "docs/a.md": "doc\n", "web-ui/src/b.tsx": "b\n" }, "docs");
		const hooks = commitFiles(repo, { "src/commands/hook-events/x.ts": "x\n" }, "hooks");
		const schema = commitFiles(repo, { "src/state.ts": "export const X_SCHEMA_VERSION = 2;\n" }, "schema");
		const peer = commitFiles(
			repo,
			{ "src/peer.ts": "export const PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION = 3;\n", "package.json": "{}\n" },
			"peer",
		);
		const classify = (fromOid: string, toOid: string) =>
			classifyDeployImpact({ repoPath: repo.repositoryPath, fromOid, toOid });

		expect((await classify(base, docsOnly)).categories).toEqual(["none"]);
		expect((await classify(docsOnly, hooks)).categories).toEqual(["session-continuity"]);
		expect((await classify(hooks, schema)).categories).toEqual(["restart-only", "state-migration"]);
		expect((await classify(schema, peer)).categories).toEqual(["restart-only", "dependencies", "peer-protocol"]);
	});

	it("部署计划：并集取严，分歧可见；分界点判绿时只自动部署到分界点", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "plan", initialBranchName: "main" });
		const deployed = commitFiles(
			repo,
			{ "README.md": "x\n", "src/state.ts": "export const S_SCHEMA_VERSION = 1;\n" },
			"deployed",
		);
		const step1 = commitFiles(repo, { "src/feature.ts": "export const f = 1;\n" }, "step1");
		// step2：以 no-ff 落地的一个 task 分支，改了依赖清单。
		repo.runGit(["checkout", "-b", "task"]);
		const taskCommit = commitFiles(repo, { "package.json": '{"name":"x"}\n' }, "task change");
		repo.runGit(["checkout", "main"]);
		repo.runGit(["merge", "--no-ff", "--no-edit", "task"]);
		const step2 = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const step3 = commitFiles(repo, { "src/state.ts": "export const S_SCHEMA_VERSION = 2;\n" }, "step3");

		await writeDeployImpactDeclaration({ repoPath: repo.repositoryPath, commitOids: [step1], categories: ["none"] });
		const plan = await planDeployBatch({ repoPath: repo.repositoryPath, fromOid: deployed, toOid: step3 });
		expect(plan.steps.map((step) => step.commitOid)).toEqual([step1, step2, step3]);
		expect(plan.steps[0]?.classifierOnlyCategories).toEqual(["restart-only"]);
		expect(plan.steps[0]?.effectiveCategories).toEqual(["restart-only"]);
		expect(plan.steps[1]?.landedCommitCount).toBe(2);
		expect(plan.firstBlockingStepIndex).toBe(2);
		expect(plan.splitBoundaryGreen).toBe(false);
		expect(plan.autoDeployableTargetOid).toBeNull();
		expect(plan.requiresAgentReview).toBe(true);

		await writeGreenAttestation({
			repoPath: repo.repositoryPath,
			commitOid: step2,
			attestation: { platformKey: "p1", trainRunId: "run", attestedByInstanceId: null, verifiedAtIso: COMMIT_DATE },
		});
		const greenPlan = await planDeployBatch({ repoPath: repo.repositoryPath, fromOid: deployed, toOid: step3 });
		expect(greenPlan.splitBoundaryGreen).toBe(true);
		expect(greenPlan.autoDeployableTargetOid).toBe(step2);
		const strictPlan = await planDeployBatch({
			repoPath: repo.repositoryPath,
			fromOid: deployed,
			toOid: step3,
			requiredPlatformKeys: ["p1", "p2"],
		});
		expect(strictPlan.autoDeployableTargetOid).toBeNull();

		// task 提交上声明 other：阻塞点前移到 step2，分界点变成 step1（未判绿）。
		await writeDeployImpactDeclaration({
			repoPath: repo.repositoryPath,
			commitOids: [taskCommit],
			categories: ["other"],
			otherDescription: "需要手工迁移外部配置",
		});
		const otherPlan = await planDeployBatch({ repoPath: repo.repositoryPath, fromOid: deployed, toOid: step3 });
		expect(otherPlan.firstBlockingStepIndex).toBe(1);
		expect(otherPlan.steps[1]?.otherDescriptions).toEqual(["需要手工迁移外部配置"]);
		expect(otherPlan.autoDeployableTargetOid).toBeNull();

		const noBlockPlan = await planDeployBatch({ repoPath: repo.repositoryPath, fromOid: deployed, toOid: step1 });
		expect(noBlockPlan.autoDeployableTargetOid).toBe(step1);
		expect(noBlockPlan.requiresAgentReview).toBe(false);
	});
});
