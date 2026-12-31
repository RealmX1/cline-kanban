import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDeclaringWorkspaceId } from "../../../src/commands/cross-device-sync";
import * as coordination from "../../../src/cross-device-sync/coordination";
import {
	claimRedCommit,
	fetchAllCoordinationRefs,
	hasCoordinationUrlRewrite,
	listTrackedRedClaims,
	publishGreenWatermark,
	readTrackedDeployReady,
	recomputeAndPublishDeployReady,
	resolveRedClaimsCoveredByGreen,
	resolveVerifiedCoordinationRemote,
	updateRedClaimIssueUrl,
	verifiedCoordinationPushUrl,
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
	GREEN_ATTESTATION_NOTES_REF,
	listAnnotatedCommitOids,
	syncNotesWithCoordinationRemote,
	toRemoteTrackingNotesRef,
} from "../../../src/cross-device-sync/notes";
import { trainEnvironment, trainEnvironmentKey } from "../../../src/cross-device-sync/train-environment";
import {
	type ConditionalTrainDecision,
	publishConditionalTrainDecision,
	publishTrainGreenAcrossDevices,
	readVerifiedConditionalTrainDecision,
	readVerifiedRemoteTrainGreen,
	republishLocalTrainGreenWatermarks,
} from "../../../src/cross-device-sync/train-integration";
import {
	acquireTrainLease,
	describeTrainCoordination,
	trainDeploymentBlocker,
} from "../../../src/cross-device-sync/train-lease";
import {
	computePolicySha256,
	mainlineTestTrainPolicyFileSchema,
	planBaseBranchSyncValidation,
} from "../../../src/mainline-test-train/base-branch-sync-validation-planner";
import {
	effectiveTrainWatermark,
	matchesRemoteWebEvidence,
} from "../../../src/mainline-test-train/effective-train-watermark";
import { runDebouncedMainlineTestTrainTrigger } from "../../../src/mainline-test-train/mainline-test-train-debounced-trigger";
import {
	MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR,
	type MainlineTrainRunRecord,
	mainlineTrainStageNameSchema,
	writePlatformMainlineTrainWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import * as visibility from "../../../src/workspace/git-private-backup-mirror";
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

/** 两台设备：共用主线 bare 远端与私有协调 bare 远端，main 相同，均配置好协调远端。 */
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
		// 尚未进入远端 base 的提交（旁支、或本机领先未推送）不发布：私有仓不能成为第二个代码来源。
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

	it("deploy-ready 拒绝未经证明的共同祖先：缺必需平台不推进，非必需旧平台不拖住，配置写错 fail-closed", async () => {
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
		expect(computed.candidateOid).toBeNull();
		expect(computed.publish).toBeNull();

		await fetchAllCoordinationRefs(deviceB.repositoryPath);
		expect(await readTrackedDeployReady(deviceB.repositoryPath, "main")).toBeNull();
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

	it("补推本机列车绿水位：判绿时未进入远端 base 的提交，推送后下一轮仅恢复水位，不创建部署目标", async () => {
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
		expect(privateRemote.runGit(["for-each-ref", "refs/kanban-coordination/main/deploy-ready"]).stdout.trim()).toBe(
			"",
		);
		expect((await republish()).deployReady).toBeNull();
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
		const fileExchange = commitFiles(
			repo,
			{
				"src/core/peer-kanban-instance-access-contract.ts":
					"fileExchangeCapabilities: peerKanbanInstanceFileExchangeCapabilitiesSchema.optional(),\n",
			},
			"file exchange capability",
		);
		expect((await classify(deleted, fileExchange)).categories).toEqual(["restart-only", "peer-protocol"]);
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

function trainProofDevices() {
	const pair = createTwoDevicesWithCoordinationRemote();
	const { deviceA, deviceB, fixture } = pair;
	vi.stubEnv(MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR, join(fixture.fixtureRootDirectoryPath, "train-state"));
	const targetCommitSha = commitFiles(
		deviceA,
		{
			".gitignore": "node_modules/\n",
			"package-lock.json": "{}",
			"web-ui/package-lock.json": "{}",
			"web-ui/package.json": "{}",
			"test/mainline-test-train-policy.json": readFileSync(
				join(process.cwd(), "test", "mainline-test-train-policy.json"),
				"utf8",
			),
		},
		"lock",
	);
	deviceA.runGit(["push", "origin", "main"]);
	deviceB.runGit(["fetch", "origin"]);
	deviceB.runGit(["reset", "--hard", "origin/main"]);
	for (const device of [deviceA, deviceB]) {
		for (const scope of ["", "web-ui"]) {
			const dir = join(device.repositoryPath, scope, "node_modules");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, ".package-lock.json"), "{}");
		}
	}
	const root = computeValidationRuntimeEnvironment(deviceA.repositoryPath);
	const web = computeValidationRuntimeEnvironment(deviceA.repositoryPath, { dependencyScope: "web" });
	const snapshot = captureCleanCandidateTreeSnapshot(deviceA.repositoryPath);
	const strictEvidence = {
		trainEnvironmentKey: trainEnvironmentKey(trainEnvironment(deviceA.repositoryPath, root, web)),
		treeOid: snapshot.treeOid,
		contentManifestSha256: snapshot.contentManifestSha256,
		rootEnvironmentKeySha256: root.environmentKeySha256,
		webEnvironmentKeySha256: web.environmentKeySha256,
		stages: mainlineTrainStageNameSchema.options.map((stage) => ({
			stage,
			status: "passed" as const,
			durationMs: 10,
			exitCode: 0,
			receiptPath: "/private",
			failingTestFiles: [],
			errorSummary: null,
		})),
	};
	const base = { targetCommitSha, baseRef: "main", platformKey: root.platformKey };
	const a = { ...base, repoPath: deviceA.repositoryPath };
	const b = { ...base, repoPath: deviceB.repositoryPath };
	const publication = {
		...a,
		strictEvidence,
		verifiedAtIso: new Date().toISOString(),
		trainRunId: "train-1",
		commitOid: targetCommitSha,
	};
	return { ...pair, a, b, publication };
}

describe("私仓列车证据回读", { timeout: 60_000 }, () => {
	afterEach(() => vi.unstubAllEnvs());

	it("同等环境同时发车只有一个持有者，到期前仍单飞，过期接管拒绝旧代次结论", async () => {
		const { a, b, publication } = trainProofDevices();
		let now = Date.now();
		const environment = trainEnvironment(
			a.repoPath,
			computeValidationRuntimeEnvironment(a.repoPath),
			computeValidationRuntimeEnvironment(a.repoPath, { dependencyScope: "web" }),
		);
		const claim = (device: string) =>
			acquireTrainLease({
				...publication,
				repoPath: device === "a" ? a.repoPath : b.repoPath,
				runId: device,
				device,
				environment,
				source: "automatic",
				now: () => now,
			});
		const results = await Promise.all([claim("a"), claim("b")]);
		expect(results.filter((r) => r.acquired)).toHaveLength(1);
		const owner = results.find((r) => r.acquired);
		if (!owner?.acquired) throw new Error("未取得租约");
		const rival = results[0]?.acquired ? "b" : "a";
		now += 14 * 60000;
		expect((await claim(rival)).acquired).toBe(false);
		now += 60000;
		const takeover = await claim(rival);
		if (!takeover.acquired) throw new Error("接管失败");
		expect(await owner.finish("passed")).toBe(false);
		expect(await takeover.finish("failed")).toBe(true);
		expect(await trainDeploymentBlocker(a.repoPath, a.baseRef, a.targetCommitSha)).toContain("失败");
		expect((await describeTrainCoordination(a.repoPath, a.baseRef, a.platformKey)).devices?.[0]).toMatchObject({
			generation: 2,
			device: rival,
		});
	});
	it("续约和结案遭遇瞬时网络抖动仍可在原代次提交，严格证明按目标策略读取", async () => {
		const { a, b, publication } = trainProofDevices();
		const environment = trainEnvironment(
			a.repoPath,
			computeValidationRuntimeEnvironment(a.repoPath),
			computeValidationRuntimeEnvironment(a.repoPath, { dependencyScope: "web" }),
		);
		const push = vi.spyOn(coordination, "pushRefWithLease");
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const lease = await acquireTrainLease({
				...publication,
				environment,
				source: "automatic",
				device: "a",
				runId: publication.trainRunId,
			});
			if (!lease.acquired) throw new Error("租约缺失");
			push
				.mockRejectedValueOnce(new Error("renewal offline"))
				.mockRejectedValueOnce(new Error("completion offline"));
			await vi.advanceTimersByTimeAsync(120000);
			expect(await lease.finish("passed")).toBe(true);
			expect(push).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
			push.mockRestore();
		}
		await publishTrainGreenAcrossDevices(publication);
		writeFileSync(join(b.repoPath, "test/mainline-test-train-policy.json"), "{}");
		expect((await readVerifiedRemoteTrainGreen(b))?.trainRunId).toBe(publication.trainRunId);
	});
	it("私仓接受结案后回包和立即回读均中断，下次只核对原写入身份", async () => {
		const { a, publication } = trainProofDevices();
		const environment = trainEnvironment(
			a.repoPath,
			computeValidationRuntimeEnvironment(a.repoPath),
			computeValidationRuntimeEnvironment(a.repoPath, { dependencyScope: "web" }),
		);
		const lease = await acquireTrainLease({
			...publication,
			environment,
			source: "manual",
			device: "a",
			runId: publication.trainRunId,
		});
		if (!lease.acquired) throw new Error("租约缺失");
		const original = coordination.pushRefWithLease;
		const push = vi.spyOn(coordination, "pushRefWithLease").mockImplementationOnce(async (input) => {
			await original(input);
			return { outcome: "failed", detail: "timeout" };
		});
		const fetch = vi.spyOn(coordination, "fetchSingleCoordinationRef").mockRejectedValueOnce(new Error("offline"));
		try {
			expect(await lease.finish("passed")).toBe(true);
			expect(push).toHaveBeenCalledTimes(1);
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			push.mockRestore();
			fetch.mockRestore();
		}
	});
	it("首选实例有优先窗口，异环境独立竞争，私仓不可达时不得取得资格", async () => {
		const { a, b, publication, deviceA, deviceB } = trainProofDevices();
		const environment = trainEnvironment(
			a.repoPath,
			computeValidationRuntimeEnvironment(a.repoPath),
			computeValidationRuntimeEnvironment(a.repoPath, { dependencyScope: "web" }),
		);
		for (const device of [deviceA, deviceB])
			device.runGit(["config", "kanban.crossDeviceSync.preferredValidationDevice", "a"]);
		const request = { ...publication, environment, source: "automatic" as const, runId: "preferred", device: "a" };
		const backup = { ...request, repoPath: b.repoPath, device: "b", runId: "backup" };
		expect((await acquireTrainLease(backup)).acquired).toBe(false);
		const primary = await acquireTrainLease(request);
		if (!primary.acquired) throw new Error("首选设备未取得资格");
		const alternate = await acquireTrainLease({
			...request,
			environment: { ...environment, native: "e".repeat(64) },
			runId: "other",
		});
		if (!alternate.acquired) throw new Error("异环境被误拦");
		expect(await alternate.finish("aborted")).toBe(true);
		expect(await primary.finish("aborted")).toBe(true);
		deviceB.runGit(["remote", "remove", "kanban-private"]);
		await expect(acquireTrainLease(backup)).rejects.toThrow();
	});
	it("严格证明与有效代次共同推进候选，812bf3f9 同候选再验中和后续失败阻止派发", async () => {
		const { a, b, publication, deviceA, deviceB } = trainProofDevices();
		for (const device of [deviceA, deviceB])
			device.runGit(["config", "kanban.crossDeviceSync.deployReadyPlatforms", a.platformKey]);
		const environment = trainEnvironment(
			a.repoPath,
			computeValidationRuntimeEnvironment(a.repoPath),
			computeValidationRuntimeEnvironment(a.repoPath, { dependencyScope: "web" }),
		);
		const first = await acquireTrainLease({
			...publication,
			runId: publication.trainRunId,
			device: "a",
			environment,
			source: "automatic",
			ordinaryIntervalMinutes: 180,
		});
		if (!first.acquired) throw new Error("未取得租约");
		expect(await first.finish("passed")).toBe(true);
		const result = await publishTrainGreenAcrossDevices(publication);
		expect(result).toMatchObject({
			outcome: "attempted",
			deployReady: { candidateOid: a.targetCommitSha, publish: { outcome: "published" } },
		});
		expect(await trainDeploymentBlocker(b.repoPath, b.baseRef, b.targetCommitSha)).toBeNull();
		deviceB.runGit([
			"config",
			"kanban.crossDeviceSync.requiredValidationEnvironments",
			[b.platformKey, environment.rootKey, "e".repeat(64)].join(":"),
		]);
		expect(await trainDeploymentBlocker(b.repoPath, b.baseRef, b.targetCommitSha)).toContain("必需环境");
		deviceB.runGit(["config", "--unset", "kanban.crossDeviceSync.requiredValidationEnvironments"]);
		const other = { ...publication, repoPath: b.repoPath, device: "b", environment, runId: "second" };
		expect((await acquireTrainLease({ ...other, source: "automatic", ordinaryIntervalMinutes: 180 })).acquired).toBe(
			false,
		);
		const recheck = await acquireTrainLease({ ...other, source: "manual" });
		if (!recheck.acquired) throw new Error("复验未开始");
		expect(await trainDeploymentBlocker(a.repoPath, a.baseRef, a.targetCommitSha)).toContain("验证中");
		expect(await recheck.finish("failed")).toBe(true);
		expect(await trainDeploymentBlocker(a.repoPath, a.baseRef, a.targetCommitSha)).toContain("失败");
	});
	it("A 的整轮严格证据可在 B 使用。环境变化或撤回 notes 后不使用缓存或本机 notes", async () => {
		const { publication, b, privateRemote, deviceB, publicRemote, c0 } = trainProofDevices();
		expect((await publishTrainGreenAcrossDevices(publication)).outcome).toBe("attempted");
		const expected = {
			lastGreenCommitSha: b.targetCommitSha,
			lastGreenTreeOid: publication.strictEvidence.treeOid,
			lastGreenContentManifestSha256: publication.strictEvidence.contentManifestSha256,
			receiptPaths: {},
		};
		expect(await readVerifiedRemoteTrainGreen(b)).toMatchObject(expected);
		expect(await readVerifiedRemoteTrainGreen({ ...b, cachedOnly: true })).toMatchObject(expected);
		expect(await readVerifiedRemoteTrainGreen({ ...b, targetCommitSha: c0 })).toBeNull();
		expect(await readVerifiedRemoteTrainGreen({ ...b, platformKey: "other" })).toBeNull();
		const metadata = join(deviceB.repositoryPath, "web-ui", "node_modules", ".package-lock.json");
		writeFileSync(metadata, "changed");
		expect(await readVerifiedRemoteTrainGreen(b)).toBeNull();
		writeFileSync(metadata, "{}");
		// 环境恢复后也不能复活上一次在线核验已否定的旧展示快照。
		expect(await readVerifiedRemoteTrainGreen({ ...b, cachedOnly: true })).toBeNull();
		expect(await readVerifiedRemoteTrainGreen(b)).toMatchObject(expected);
		await syncNotesWithCoordinationRemote({
			repoPath: b.repoPath,
			notesRef: GREEN_ATTESTATION_NOTES_REF,
			push: false,
		});
		privateRemote.runGit(["update-ref", "-d", GREEN_ATTESTATION_NOTES_REF]);
		expect(await readVerifiedRemoteTrainGreen(b)).toBeNull();
		expect(await readVerifiedRemoteTrainGreen({ ...b, cachedOnly: true })).toBeNull();
		expect(publicRemote.runGit(["for-each-ref", "refs/notes", "refs/kanban-coordination"]).stdout.trim()).toBe("");
	});

	it("同平台较新的异环境证明不能遮蔽旧的匹配证明，临时引用在返回前回收", async () => {
		const { publication, b, deviceB } = trainProofDevices();
		const original = { ...publication, verifiedAtIso: new Date(Date.now() - 10000).toISOString() };
		expect((await publishTrainGreenAcrossDevices(original)).outcome).toBe("attempted");
		const other = {
			...publication,
			trainRunId: "other",
			strictEvidence: { ...publication.strictEvidence, webEnvironmentKeySha256: "f".repeat(64) },
		};
		expect((await publishTrainGreenAcrossDevices(other)).outcome).toBe("attempted");
		expect((await readVerifiedRemoteTrainGreen(b))?.trainRunId).toBe(original.trainRunId);
		expect(deviceB.runGit(["for-each-ref", "refs/kanban-fetch", "refs/notes/kanban-fetch"]).stdout.trim()).toBe("");
	});

	it("允许 Git 将 HTTPS 推送地址重写为同一仓的 SSH，仍拒绝二次改写 push 地址", () => {
		const fetch = "https://github.com/example/coordination.git";
		const sshPrefix = "git@github.com:";
		const push = `${sshPrefix}example/coordination.git`;
		const rules = "url.ssh://git@github.com/.pushinsteadof\nhttps://github.com/\0";
		expect(hasCoordinationUrlRewrite(rules, fetch, push)).toBe(false);
		expect(hasCoordinationUrlRewrite(rules, fetch, fetch)).toBe(true);
		expect(hasCoordinationUrlRewrite(rules.replace("pushinsteadof", "insteadof"), fetch, push)).toBe(true);
		expect(
			hasCoordinationUrlRewrite(
				`${rules}url.ssh://git@elsewhere.invalid/.pushinsteadof\n${sshPrefix}\0`,
				fetch,
				push,
			),
		).toBe(true);
	});

	it("并发读取共享在途可见性探测，写入仍需独立复核，探测完成后不缓存权限", async () => {
		const { deviceB, privateRemote } = createTwoDevicesWithCoordinationRemote();
		const repo = deviceB.repositoryPath;
		const real = visibility.inspectGitBackupRemoteVisibility;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = vi
			.spyOn(visibility, "inspectGitBackupRemoteVisibility")
			.mockImplementationOnce(async (input) => {
				await gate;
				return real(input);
			})
			.mockRejectedValueOnce(new Error("权限已撤销"));
		const reads = Promise.all([resolveVerifiedCoordinationRemote(repo), resolveVerifiedCoordinationRemote(repo)]);
		try {
			await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1), { timeout: 5000 });
			await expect(verifiedCoordinationPushUrl(repo, privateRemote.repositoryPath)).rejects.toThrow("权限已撤销");
			release();
			await expect(reads).resolves.toEqual([privateRemote.repositoryPath, privateRemote.repositoryPath]);
			await resolveVerifiedCoordinationRemote(repo);
			expect(spy).toHaveBeenCalledTimes(3);
		} finally {
			release();
			spy.mockRestore();
		}
	});

	it("B 启动自动触发器和规划交回时消费 A 的绿证，保留本机业务失败与平台边界", async () => {
		const { publication, b, deviceB } = trainProofDevices();
		expect((await publishTrainGreenAcrossDevices(publication)).outcome).toBe("attempted");
		const repositoryPath = b.repoPath;
		const executeTrain = vi.fn(async (): Promise<never> => {
			throw new Error("同目标已覆盖");
		});
		const result = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath,
			baseRef: b.baseRef,
			debounceSeconds: 0,
			maxDebounceSeconds: 0,
			deps: { executeTrain },
		});
		expect(result).toMatchObject({ outcome: "already_green", runsExecuted: 0, lastRunId: publication.trainRunId });
		expect(executeTrain).not.toHaveBeenCalled();
		const scope = { ...b, repositoryPath, watermark: null, latestRun: null };
		const watermark = await effectiveTrainWatermark(scope);
		expect(watermark?.trainRunId).toBe(publication.trainRunId);
		if (!watermark) throw new Error("缺少 A 的绿证");
		expect(matchesRemoteWebEvidence(watermark, publication.strictEvidence.webEnvironmentKeySha256)).toBe(true);
		expect(matchesRemoteWebEvidence({ ...watermark }, publication.strictEvidence.webEnvironmentKeySha256)).toBe(
			false,
		);
		expect(await effectiveTrainWatermark({ ...scope, platformKey: "other" })).toBeNull();
		const failure: MainlineTrainRunRecord = {
			schemaVersion: 1,
			runId: "train-red-b",
			baseRef: b.baseRef,
			gitCommonDirectory: join(repositoryPath, ".git"),
			platformKey: b.platformKey,
			environmentKeySha256: watermark.environmentKeySha256,
			previousWatermarkCommitSha: null,
			targetCommitSha: b.targetCommitSha,
			targetTreeOid: watermark.lastGreenTreeOid,
			batchedCommitShas: [b.targetCommitSha],
			status: "failed",
			startedAtIso: publication.verifiedAtIso,
			concludedAtIso: publication.verifiedAtIso,
			stages: [],
			failingTestFiles: ["test/sample.test.ts"],
			receiptPaths: {},
			triageReportPath: null,
		};
		expect(await effectiveTrainWatermark({ ...scope, latestRun: failure })).toBeNull();
		deviceB.runGit(["checkout", "-b", "task-b"]);
		const changedPath = "src/commands/local-example.ts";
		const head = commitFiles(deviceB, { [changedPath]: "export const answer=42;\n" }, "task");
		const rawPolicy = readFileSync(join(process.cwd(), "test", "mainline-test-train-policy.json"), "utf8");
		const decision = planBaseBranchSyncValidation({
			policy: mainlineTestTrainPolicyFileSchema.parse(JSON.parse(rawPolicy)),
			policySha256: computePolicySha256(rawPolicy),
			affectedPlan: {
				changedFiles: [changedPath],
				runWebTypecheck: false,
				webSkipReason: "backend only",
				webTestMode: "skip",
				webRelatedInputFiles: [],
				rootRelatedInputFiles: [],
				explicitPrecommitTestFiles: [],
				precommitTestMode: "related",
				selectedPrecommitTestFiles: [],
				truncatedPrecommitOverflowFiles: [],
				totalAffectedPrecommitCount: 0,
				maxPrecommitFiles: 60,
				selectedIntegrationTestFiles: [],
				truncatedIntegrationOverflowFiles: [],
				highBlastRadiusMatches: [],
				platformSpecificMatches: [],
				policyEnabled: true,
			},
			candidateBinding: {
				baseRef: b.baseRef,
				fixedBaseCommitSha: b.targetCommitSha,
				candidateHeadSha: head,
				candidateTreeOid: deviceB.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim(),
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: {
				platformKey: b.platformKey,
				osPlatform: watermark.osPlatform,
				cpuArch: watermark.cpuArch,
				watermark,
				latestRun: null,
				activeTrainLockPresent: false,
				launchdAgentLoaded: true,
				allowBootstrapTrigger: false,
				allowDeferWhenTrainRed: false,
			},
			webRuntimeDirectEntryPaths: ["src/core/api-contract.ts"],
			npmExecutablePath: "/opt/node/bin/npm",
		});
		expect(decision.dimensions.dimension1TrainOperational.status).toBe("ready_green");
		expect(decision.route).toBe("defer_heavy_to_train");
	});

	it("先在本地判绿，远端主线随后才推进时可补推严格证据。策略更改后不复用祖先", async () => {
		const { publication, a, b, deviceA, deviceB, privateRemote } = trainProofDevices();
		const commitOid = commitFiles(deviceA, { "src/example.ts": "export const x=1;\n" }, "offline");
		const snapshot = captureCleanCandidateTreeSnapshot(a.repoPath);
		const strictEvidence = {
			...publication.strictEvidence,
			treeOid: snapshot.treeOid,
			contentManifestSha256: snapshot.contentManifestSha256,
		};
		expect((await publishTrainGreenAcrossDevices({ ...publication, commitOid, strictEvidence })).outcome).toBe(
			"public_base_unverified",
		);
		expect(privateRemote.runGit(["for-each-ref"]).stdout.trim()).toBe("");
		const root = computeValidationRuntimeEnvironment(a.repoPath);
		await writePlatformMainlineTrainWatermark({
			gitCommonDirectory: deviceA.runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim(),
			baseRef: a.baseRef,
			platformKey: a.platformKey,
			watermark: {
				platformKey: a.platformKey,
				osPlatform: root.osPlatform,
				cpuArch: root.cpuArch,
				nodeVersion: root.nodeVersion,
				environmentKeySha256: root.environmentKeySha256,
				lastGreenCommitSha: commitOid,
				lastGreenTreeOid: snapshot.treeOid,
				lastGreenContentManifestSha256: snapshot.contentManifestSha256,
				verifiedAtIso: publication.verifiedAtIso,
				trainRunId: publication.trainRunId,
				receiptPaths: {},
			},
			latestRunId: publication.trainRunId,
			updatedAtIso: publication.verifiedAtIso,
		});
		deviceA.runGit(["push", "origin", "main"]);
		deviceB.runGit(["fetch", "origin"]);
		expect((await republishLocalTrainGreenWatermarks(a)).greenByPlatformKey[a.platformKey]).toBe("published");
		expect(await readVerifiedRemoteTrainGreen({ ...b, targetCommitSha: commitOid })).toMatchObject({
			lastGreenCommitSha: commitOid,
		});
		deviceB.runGit(["reset", "--hard", "origin/main"]);
		const next = commitFiles(deviceB, { "docs.md": "hi" }, "next");
		expect(await readVerifiedRemoteTrainGreen({ ...b, targetCommitSha: next })).toMatchObject({
			lastGreenCommitSha: commitOid,
		});
		const changed = commitFiles(deviceB, { "test/mainline-test-train-policy.json": "{}" }, "policy");
		expect(await readVerifiedRemoteTrainGreen({ ...b, targetCommitSha: changed })).toBeNull();
	});

	it("未验证的地址组合、缺少浏览器阶段或只有旧判绿声明时不复用", async () => {
		const { publication, deviceB, publicRemote, a, b } = trainProofDevices();
		const { strictEvidence, ...legacy } = publication;
		expect(
			(
				await publishTrainGreenAcrossDevices({
					...publication,
					strictEvidence: { ...strictEvidence, stages: strictEvidence.stages.slice(0, -1) },
				})
			).outcome,
		).toBe("invalid_evidence");
		expect((await publishTrainGreenAcrossDevices(legacy)).outcome).toBe("attempted");
		expect(await readVerifiedRemoteTrainGreen(b)).toBeNull();
		expect((await publishTrainGreenAcrossDevices(publication)).outcome).toBe("attempted");
		expect(await readVerifiedRemoteTrainGreen(b)).not.toBeNull();
		deviceB.runGit(["config", "remote.kanban-private.pushurl", publicRemote.repositoryPath]);
		expect(await readVerifiedRemoteTrainGreen(b)).toBeNull();
		expect(await readVerifiedRemoteTrainGreen({ ...b, cachedOnly: true })).toBeNull();
		expect(
			(
				await syncNotesWithCoordinationRemote({
					repoPath: b.repoPath,
					notesRef: GREEN_ATTESTATION_NOTES_REF,
					push: true,
				})
			).outcome,
		).toBe("unknown");
		expect((await publishGreenWatermark({ ...b, commitOid: a.targetCommitSha })).outcome).toBe("unknown");
		expect(publicRemote.runGit(["for-each-ref", "refs/notes", "refs/kanban-coordination"]).stdout.trim()).toBe("");
	});

	it("条件采纳不发绿证，不更新部署与认领，必须在线回读，撤销后迟到结论不能复活", async () => {
		const { publication, privateRemote, a, b, c0 } = trainProofDevices();
		const { strictEvidence: e } = publication;
		const issuedAtMs = Date.now();
		const decision: ConditionalTrainDecision = {
			runId: "train-a",
			targetCommitSha: a.targetCommitSha,
			targetTreeOid: e.treeOid,
			rootEnvironmentKeySha256: e.rootEnvironmentKeySha256,
			webEnvironmentKeySha256: e.webEnvironmentKeySha256,
			failureFingerprint: "b".repeat(64),
			failedTestFiles: ["test/sample.test.ts"],
			severity: "warning",
			issuedAtMs,
			expiresAtMs: issuedAtMs + 60_000,
			revoked: false,
		};
		expect(await publishConditionalTrainDecision({ ...a, decision })).toBe(true);
		expect(await readVerifiedConditionalTrainDecision(b)).toEqual(decision);
		expect(await readVerifiedConditionalTrainDecision({ ...b, cachedOnly: true })).toBeNull();
		expect(await readVerifiedConditionalTrainDecision({ ...b, targetCommitSha: c0 })).toBeNull();
		expect(await readVerifiedRemoteTrainGreen(b)).toBeNull();
		expect(privateRemote.runGit(["for-each-ref", "--format=%(refname)"]).stdout.trim()).toBe(
			`refs/kanban-coordination/main/conditional/${a.platformKey}`,
		);
		expect(await publishConditionalTrainDecision({ ...a, decision: { ...decision, revoked: true } })).toBe(true);
		expect(await readVerifiedConditionalTrainDecision(b)).toBeNull();
		expect(await publishConditionalTrainDecision({ ...a, decision })).toBe(false);
		expect(await readVerifiedConditionalTrainDecision(b)).toBeNull();
	});
});
