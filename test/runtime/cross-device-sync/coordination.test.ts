import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDeclaringWorkspaceId } from "../../../src/commands/cross-device-sync";
import {
	claimRedCommit,
	fetchAllCoordinationRefs,
	listTrackedRedClaims,
	publishGreenWatermark,
	readTrackedDeployReady,
	recomputeAndPublishDeployReady,
	resolveRedClaimsCoveredByGreen,
	updateRedClaimIssueUrl,
} from "../../../src/cross-device-sync/coordination";
import {
	classifyDeployImpact,
	planDeployBatch,
	readDeployImpactDeclarations,
	writeDeployImpactDeclaration,
	writeGreenAttestation,
} from "../../../src/cross-device-sync/deploy-impact";
import {
	appendNoteLine,
	DEPLOY_IMPACT_NOTES_REF,
	fetchNotesToTrackingRef,
	listAnnotatedCommitOids,
	syncNotesWithCoordinationRemote,
	toRemoteTrackingNotesRef,
} from "../../../src/cross-device-sync/notes";
import { republishLocalTrainGreenWatermarks } from "../../../src/cross-device-sync/train-integration";
import {
	MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR,
	writePlatformMainlineTrainWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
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
	afterEach(() => {
		vi.unstubAllEnvs();
	});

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
		// 尚未进入公开 base 的提交（旁支、或本机领先未推送）不发布：私有仓不能成为第二个代码来源。
		deviceA.runGit(["checkout", "-b", "side", c0]);
		const sideCommit = commitFiles(deviceA, { "src/side.ts": "x\n" }, "side");
		expect(
			(await publishGreenWatermark({ repoPath: deviceA.repositoryPath, ...base, commitOid: sideCommit })).outcome,
		).toBe("not_in_public_base");
		deviceB.runGit(["checkout", "main"]);
		const unpushed = commitFiles(deviceB, { "src/unpushed.ts": "x\n" }, "unpushed");
		expect(
			(await publishGreenWatermark({ repoPath: deviceB.repositoryPath, ...base, commitOid: unpushed })).outcome,
		).toBe("not_in_public_base");
		expect(
			privateRemote.runGit(["rev-parse", "refs/kanban-coordination/main/green/darwin-arm64-node22"]).stdout.trim(),
		).toBe(c2);
		// 私有协调仓不会出现分支 ref。
		expect(privateRemote.runGit(["for-each-ref", "refs/heads"]).stdout.trim()).toBe("");
	});

	it("deploy-ready 取必需平台绿水位的共同祖先：缺必需平台不推进，非必需旧平台不拖住，配置写错 fail-closed", async () => {
		const { deviceA, deviceB, c0, c1, c2 } = createTwoDevicesWithCoordinationRemote();
		await publishGreenWatermark({
			repoPath: deviceA.repositoryPath,
			baseRef: "main",
			platformKey: "retired",
			commitOid: c0,
		});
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

		deviceA.runGit(["config", "kanban.crossDeviceSync.deployReadyPlatforms", "p1,p2,p3"]);
		const missing = await recomputeAndPublishDeployReady({ repoPath: deviceA.repositoryPath, baseRef: "main" });
		expect(missing.publish).toBeNull();

		deviceA.runGit(["config", "kanban.crossDeviceSync.deployReadyPlatforms", "p1 p2"]);
		const invalid = await recomputeAndPublishDeployReady({ repoPath: deviceA.repositoryPath, baseRef: "main" });
		expect(invalid.publish?.outcome).toBe("unknown");

		deviceA.runGit(["config", "kanban.crossDeviceSync.deployReadyPlatforms", "p1,p2"]);
		const computed = await recomputeAndPublishDeployReady({ repoPath: deviceA.repositoryPath, baseRef: "main" });
		expect(computed.greenByPlatformKey).toEqual({ p1: c2, p2: c1, retired: c0 });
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
				platformKey: "p1",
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

		const renewed = await claimBy(winner.device, winner.id, 1_000_000 + 30_000);
		expect(renewed.outcome).toBe("already_held_by_self");
		if (renewed.outcome === "already_held_by_self") expect(renewed.claim.leaseExpiresAtEpochMs).toBe(1_090_000);
		// 只有持有者能写回 issue 链接。
		expect(
			await updateRedClaimIssueUrl({
				repoPath: loser.device.repositoryPath,
				baseRef: "main",
				platformKey: "p1",
				redCommitSha: c1,
				holderInstanceId: loser.id,
				issueUrl: "https://github.com/example/private/issues/9",
			}),
		).toBe(false);
		const takeover = await claimBy(loser.device, loser.id, 1_090_001);
		expect(takeover.outcome).toBe("claimed");
		if (takeover.outcome === "claimed") expect(takeover.tookOverFrom?.holderInstanceId).toBe(winner.id);

		await fetchAllCoordinationRefs(winner.device.repositoryPath);
		// 另一平台判绿不解决本平台的认领。
		expect(
			await resolveRedClaimsCoveredByGreen({
				repoPath: winner.device.repositoryPath,
				baseRef: "main",
				platformKey: "p2",
				greenCommitSha: c2,
			}),
		).toEqual([]);
		expect(
			await resolveRedClaimsCoveredByGreen({
				repoPath: winner.device.repositoryPath,
				baseRef: "main",
				platformKey: "p1",
				greenCommitSha: c2,
			}),
		).toEqual([c1]);
		await fetchAllCoordinationRefs(loser.device.repositoryPath);
		const claims = await listTrackedRedClaims(loser.device.repositoryPath, "main");
		expect(claims).toHaveLength(1);
		expect(claims[0]).toMatchObject({ status: "resolved", resolvedByCommitSha: c2, holderInstanceId: loser.id });
		// 已解决后，失败若再出现可以重新认领。
		expect((await claimBy(winner.device, winner.id, 1_090_002)).outcome).toBe("claimed");
	});

	it("补推本机列车绿水位：判绿时未进入公开 base 的提交，推送后下一轮补上并重算 deploy-ready", async () => {
		const { fixture, deviceA, privateRemote, c2 } = createTwoDevicesWithCoordinationRemote();
		vi.stubEnv(MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR, join(fixture.fixtureRootDirectoryPath, "train-state"));
		const c3 = commitFiles(deviceA, { "src/a.ts": "export const a = 3;\n" }, "c3");
		const gitCommonDirectory = deviceA
			.runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"])
			.stdout.trim();
		await writePlatformMainlineTrainWatermark({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "p1",
			watermark: {
				platformKey: "p1",
				osPlatform: "darwin",
				cpuArch: "arm64",
				nodeVersion: "22.0.0",
				environmentKeySha256: "a".repeat(64),
				lastGreenCommitSha: c3,
				lastGreenTreeOid: deviceA.runGit(["rev-parse", `${c3}^{tree}`]).stdout.trim(),
				lastGreenContentManifestSha256: "b".repeat(64),
				verifiedAtIso: COMMIT_DATE,
				trainRunId: "run-1",
				receiptPaths: {},
			},
			latestRunId: "run-1",
			updatedAtIso: COMMIT_DATE,
		});

		const republish = () => republishLocalTrainGreenWatermarks({ repoPath: deviceA.repositoryPath, baseRef: "main" });
		expect(await republish()).toEqual({ greenByPlatformKey: { p1: "not_in_public_base" }, deployReady: null });
		deviceA.runGit(["push", "origin", "main"]);
		expect((await republish()).greenByPlatformKey).toEqual({ p1: "published" });
		expect(privateRemote.runGit(["rev-parse", "refs/kanban-coordination/main/deploy-ready"]).stdout.trim()).toBe(c3);
		// 上一次判绿后半段失败（deploy-ready 没推上去）时，下一轮即使绿水位已在远端也会补上。
		privateRemote.runGit(["update-ref", "-d", "refs/kanban-coordination/main/deploy-ready"]);
		const healed = await republish();
		expect(healed.greenByPlatformKey).toEqual({ p1: "already_at_or_beyond" });
		expect(healed.deployReady?.outcome).toBe("published");
		expect(privateRemote.runGit(["rev-parse", "refs/kanban-coordination/main/deploy-ready"]).stdout.trim()).toBe(c3);
		expect(c3).not.toBe(c2);
	});

	it("未配置协调远端时认领结果为未知", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const lonely = fixture.createNonBareRepository({ repositoryDirectoryName: "lonely", initialBranchName: "main" });
		const commit = commitFiles(lonely, { "a.txt": "a\n" }, "a");
		const result = await claimRedCommit({
			repoPath: lonely.repositoryPath,
			baseRef: "main",
			platformKey: "p1",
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

	it("声明读取：忽略不认识的字段；读不懂的声明按需要复核处理，不当作没有声明", async () => {
		const { deviceA, c1, c2 } = createTwoDevicesWithCoordinationRemote();
		const repoPath = deviceA.repositoryPath;
		const declared = await writeDeployImpactDeclaration({ repoPath, commitOids: [c1], categories: ["none"] });
		expect(declared).not.toHaveProperty("declaredByWorkspaceId");
		const append = (commitOid: string, record: unknown) =>
			appendNoteLine({ repoPath, notesRef: DEPLOY_IMPACT_NOTES_REF, commitOid, record });
		await append(c1, { ...declared, fieldFromNewerVersion: true });
		expect((await readDeployImpactDeclarations(repoPath, c1)).map((item) => item.categories)).toEqual([
			["none"],
			["none"],
		]);
		await append(c2, { ...declared, schemaVersion: 2 });
		await append(c2, { kind: "someone-else" });
		expect((await readDeployImpactDeclarations(repoPath, c2)).map((item) => item.categories)).toEqual([["other"]]);
	});

	it("远端换成没有声明的协调仓后，清掉旧的 notes 跟踪副本", async () => {
		const { deviceA, c1 } = createTwoDevicesWithCoordinationRemote();
		const repoPath = deviceA.repositoryPath;
		const trackingRef = toRemoteTrackingNotesRef(DEPLOY_IMPACT_NOTES_REF);
		await writeDeployImpactDeclaration({ repoPath, commitOids: [c1], categories: ["none"] });
		await syncNotesWithCoordinationRemote({ repoPath, notesRef: DEPLOY_IMPACT_NOTES_REF, push: true });
		expect((await listAnnotatedCommitOids(repoPath, trackingRef)).has(c1)).toBe(true);
		deviceA.runGit(["push", "kanban-private", `:${DEPLOY_IMPACT_NOTES_REF}`]);
		expect(await fetchNotesToTrackingRef({ repoPath, notesRef: DEPLOY_IMPACT_NOTES_REF })).toBeNull();
		expect((await listAnnotatedCommitOids(repoPath, trackingRef)).size).toBe(0);
	});

	it("声明自动带上工作区：按卡片 ID 判断是否本任务，侧会话同样适用", () => {
		const sideSessionEnv = {
			KANBAN_TASK_ID: "77abc",
			KANBAN_HOOK_TASK_ID: "side-session",
			KANBAN_HOOK_WORKSPACE_ID: "ws-1",
		};
		expect(resolveDeclaringWorkspaceId({ taskId: "77abc" }, sideSessionEnv)).toBe("ws-1");
		expect(resolveDeclaringWorkspaceId({ taskId: "other" }, sideSessionEnv)).toBeNull();
		expect(resolveDeclaringWorkspaceId({}, sideSessionEnv)).toBeNull();
		expect(resolveDeclaringWorkspaceId({ taskId: "other", workspaceId: "ws-2" }, sideSessionEnv)).toBe("ws-2");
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

		const cliEntry = commitFiles(repo, { "src/cli.ts": "export {};\n" }, "cli");
		expect((await classify(peer, cliEntry)).categories).toEqual(["session-continuity"]);
		const indexVersion = commitFiles(repo, { "src/index-store.ts": "const INDEX_VERSION = 2;\n" }, "index");
		expect((await classify(cliEntry, indexVersion)).categories).toEqual(["restart-only", "state-migration"]);
		const claimProtocol = commitFiles(
			repo,
			{ "src/claim.ts": "export const PEER_TASK_CLAIM_PROTOCOL_VERSION: number = 2;\n" },
			"claim",
		);
		expect((await classify(indexVersion, claimProtocol)).categories).toEqual(["restart-only", "peer-protocol"]);
		// 比较语句、名字里提到版本的集合与测试文件不算版本变化/运行时改动。
		const comparison = commitFiles(
			repo,
			{
				"src/check.ts":
					"export const ok = (v: number) => X_SCHEMA_VERSION === v;\nexport const PEER_PATHS_SERVED_REGARDLESS_OF_PROTOCOL_VERSION = new Set();\n",
			},
			"comparison",
		);
		expect((await classify(claimProtocol, comparison)).categories).toEqual(["restart-only"]);
		const testOnly = commitFiles(repo, { "src/a.test.ts": "x\n" }, "test only");
		expect((await classify(comparison, testOnly)).categories).toEqual(["none"]);
		repo.runGit(["rm", "-q", "src/index-store.ts"]);
		const deleted = repo.commitAllRepositoryFilesAtDate({
			message: "delete",
			authorAndCommitterIsoDate: COMMIT_DATE,
		});
		const deletion = await classify(testOnly, deleted);
		expect(deletion.categories).toEqual(["restart-only", "state-migration"]);
		expect(deletion.evidence.join("\n")).toContain("src/index-store.ts");
		expect(deletion.evidence.join("\n")).not.toContain("/dev/null");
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

	it("部署计划：当前部署在第二父链上时，不会把不含当前部署的旧点当分界点", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "hotfix", initialBranchName: "main" });
		const base = commitFiles(
			repo,
			{ "README.md": "x\n", "src/state.ts": "export const S_SCHEMA_VERSION = 1;\n" },
			"base",
		);
		repo.runGit(["checkout", "-b", "hotfix"]);
		const hotfix = commitFiles(repo, { "src/hotfix.ts": "export const h = 1;\n" }, "hotfix (deployed)");
		repo.runGit(["checkout", "main"]);
		commitFiles(repo, { "src/state.ts": "export const S_SCHEMA_VERSION = 2;\n" }, "schema");
		repo.runGit(["merge", "--no-ff", "--no-edit", "hotfix"]);
		const merged = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		await writeGreenAttestation({
			repoPath: repo.repositoryPath,
			commitOid: base,
			attestation: { platformKey: "p1", trainRunId: "run", attestedByInstanceId: null, verifiedAtIso: COMMIT_DATE },
		});
		const plan = await planDeployBatch({ repoPath: repo.repositoryPath, fromOid: hotfix, toOid: merged });
		expect(plan.firstBlockingStepIndex).toBe(0);
		expect(plan.splitBoundaryGreen).toBe(false);
		expect(plan.autoDeployableTargetOid).toBeNull();
	});
});
