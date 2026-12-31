import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runtimeBoardCardSchema } from "../../../src/core/api-contract";
import { fetchAllCoordinationRefs, publishGreenWatermark } from "../../../src/cross-device-sync/coordination";
import {
	buildDeployFollowTaskPrompt,
	type DeployFollowTaskRequest,
	evaluateDeployFollow,
} from "../../../src/cross-device-sync/deploy-follow";
import * as followHistory from "../../../src/cross-device-sync/deploy-follow-history";
import { reconcileFollowHistory } from "../../../src/cross-device-sync/deploy-follow-history";
import {
	assertDeployFollowAuthorization,
	followAuthorizationSource,
	readDeployFollowState,
} from "../../../src/cross-device-sync/deploy-follow-state";
import {
	assertDeployPeerCompatibility,
	planDeployBatch,
	readDeployImpactDeclarations,
	writeDeployImpactDeclaration,
} from "../../../src/cross-device-sync/deploy-impact";
import { observedDeployFollow } from "../../../src/cross-device-sync/periodic-refresh";
import { digest } from "../../../src/cross-device-sync/public-first";
import { trainDeploymentBlocker } from "../../../src/cross-device-sync/train-lease";
import * as workspace from "../../../src/state/workspace-state";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("../../../src/cross-device-sync/train-lease", () => ({ trainDeploymentBlocker: vi.fn(async () => null) }));

const COMMIT_DATE = "2026-12-16T00:00:00Z";

function commitFiles(repo: IsolatedGitTestRepository, files: Record<string, string>, message: string): string {
	for (const [relativePath, contents] of Object.entries(files)) {
		const absolutePath = join(repo.repositoryPath, relativePath);
		mkdirSync(dirname(absolutePath), { recursive: true });
		writeFileSync(absolutePath, contents);
	}
	return repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: COMMIT_DATE });
}

async function createDeviceWithDeployReady() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const privateRemote = fixture.createBareRepository({ repositoryDirectoryName: "private.git" });
	const device = fixture.createNonBareRepository({ repositoryDirectoryName: "device", initialBranchName: "main" });
	const publicRemote = fixture.createBareRepository({ repositoryDirectoryName: "public.git" });
	const deployed = commitFiles(device, { "README.md": "x\n" }, "deployed");
	const next = commitFiles(device, { "src/a.ts": "export const a = 1;\n" }, "next");
	device.runGit(["remote", "add", "origin", publicRemote.repositoryPath]);
	device.runGit(["push", "origin", "main"]);
	device.runGit(["remote", "add", "kanban-private", privateRemote.repositoryPath]);
	device.runGit(["config", "kanban.crossDeviceSync.coordinationRemote", "kanban-private"]);
	await publishGreenWatermark({
		repoPath: device.repositoryPath,
		baseRef: "main",
		platformKey: "p1",
		commitOid: next,
	});
	device.runGit(["push", "kanban-private", `${next}:refs/kanban-coordination/main/deploy-ready`]);
	await fetchAllCoordinationRefs(device.repositoryPath);
	return { device, deployed, next };
}

describe("cross-device-sync 跟进 deploy-ready", () => {
	it("默认不派发；开启但无授权原话不派发；有原话时每个 deploy-ready 只派发一次", async () => {
		const { device, deployed, next } = await createDeviceWithDeployReady();
		const requests: DeployFollowTaskRequest[] = [];
		const evaluate = (notesSynced = true) =>
			evaluateDeployFollow({
				repoPath: device.repositoryPath,
				baseRef: "main",
				readDeployedOid: async () => deployed,
				dispatchFollowTask: async (request) => {
					requests.push(request);
					return { ok: true, taskId: `follow-${requests.length}`, started: true };
				},
				notesSynced,
			});

		const disabled = await evaluate();
		expect(disabled.state).toBe("update_available");
		expect(disabled.plan).toMatchObject({ stepCount: 1, requiresAgentReview: false, autoDeployableTargetOid: next });
		expect(disabled.dispatch).toMatchObject({ outcome: "disabled" });

		device.runGit(["config", "kanban.crossDeviceSync.autoDeploy", "true"]);
		expect((await evaluate()).dispatch).toMatchObject({ outcome: "disabled" });

		device.runGit(["config", "kanban.crossDeviceSync.autoDeployAuthorizationQuote", "deploy-ready 前进就自动部署"]);
		// notes 本轮未同步时只评估不派发。
		expect((await evaluate(false)).dispatch).toMatchObject({ outcome: "disabled" });
		expect(requests).toHaveLength(0);
		expect((await evaluate()).dispatch).toEqual({ outcome: "dispatched", taskId: "follow-1", started: true });
		expect((await evaluate()).dispatch).toEqual({ outcome: "already_dispatched" });
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ deployReadyOid: next, deployedOid: deployed, baseRef: "main" });
		const prompt = buildDeployFollowTaskPrompt(requests[0] as DeployFollowTaskRequest);
		expect(prompt).toContain("deploy-ready 前进就自动部署");
		expect(prompt).toContain("cline-kanban-local-deploy");
		expect(prompt).toContain("对其他工作影响小的阻塞由你自行解决");
		expect(prompt).toContain("禁止越过 Stop、质量失败及证据门禁");
		expect(prompt).toContain(deployed);
		expect(prompt).toContain(`--from ${deployed} --to ${next}`);
		expect(prompt).toContain("versioned-rollback");
		expect(prompt).toContain("目标已上线的旧自动部署卡");
		expect(prompt).toContain("后续自动部署会暂停，以及需要用户回答的具体问题");
		expect(prompt).toContain("state-migration 时，不得直接切回旧版本");
	});

	it("从工作区历史跟进卡核对授权和启动，缺失投影不能视作空看板", async () => {
		const snapshot = vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly");
		const scope = [{ workspaceId: "fixture-follow", repoPath: "/fixture" }];
		try {
			snapshot.mockResolvedValueOnce({ kind: "projection", board: null, sessions: {}, commitId: null });
			await expect(followHistory.readFollowHistory(scope)).rejects.toThrow("无法完整读取");
			const prompt = buildDeployFollowTaskPrompt({
				repoPath: "/fixture",
				baseRef: "main",
				deployedOid: "a".repeat(40),
				deployReadyOid: "b".repeat(40),
				authorizationQuote: "本机允许",
				requestId: "12345678-1234-4000-8000-123456789012",
				plan: {
					stepCount: 1,
					effectiveCategories: [],
					requiresAgentReview: false,
					autoDeployableTargetOid: null,
					splitBoundaryGreen: null,
					discrepancyStepCount: 0,
				},
			});
			const card = runtimeBoardCardSchema.parse({
				id: "old",
				title: "跟进",
				prompt,
				startInPlanMode: false,
				baseRef: "main",
				createdAt: 17,
				updatedAt: 19,
				mostRecentlyLaunchedAgentSessionAgentId: "codex",
			});
			snapshot.mockResolvedValueOnce({
				kind: "journal",
				sessions: {},
				commitId: null,
				board: { columns: [{ id: "review", title: "Review", cards: [card] }] },
			});
			expect(await followHistory.readFollowHistory(scope)).toMatchObject([
				{
					taskId: "old",
					requestId: "12345678-1234-4000-8000-123456789012",
					startedAt: 17,
					authorizationDigest: digest("本机允许"),
					closed: false,
				},
			]);
		} finally {
			snapshot.mockRestore();
		}
	});
	it("建卡超时先对账，重复巡检不重派，原请求接回后保留 Stop 与冻结区间", async () => {
		const { device, deployed, next } = await createDeviceWithDeployReady();
		const repoPath = device.repositoryPath;
		device.runGit(["config", "kanban.crossDeviceSync.autoDeploy", "true"]);
		device.runGit(["config", "kanban.crossDeviceSync.autoDeployAuthorizationQuote", "允许"]);
		const dispatch = vi.fn(async () => ({ ok: false as const, detail: "timeout" }));
		const evaluate = () =>
			evaluateDeployFollow({
				repoPath,
				baseRef: "main",
				readDeployedOid: async () => deployed,
				dispatchFollowTask: dispatch,
				notesSynced: true,
			});
		expect((await evaluate()).dispatch).toMatchObject({ outcome: "failed" });
		expect((await evaluate()).dispatch).toMatchObject({ outcome: "disabled" });
		expect(dispatch).toHaveBeenCalledTimes(1);
		const state = await readDeployFollowState(repoPath);
		if (!state?.lastRequest) throw new Error("缺少持久化请求");
		expect(state.lastRequest.outcome).toBe("create_uncertain");
		const missing = structuredClone(state);
		expect(reconcileFollowHistory(missing, [], deployed, 10, true)).toContain("等待对账");
		expect(reconcileFollowHistory(missing, [], deployed, 120010, true)).toBeNull();
		expect(missing.lastRequest?.outcome).toBe("missing");
		const card = {
			workspaceId: "w",
			taskId: "t",
			requestId: state.lastRequest.requestId,
			target: next,
			predecessor: deployed,
			createdAt: 1,
			startedAt: 2,
			closed: false,
			paused: true,
			execution: null,
		};
		expect(reconcileFollowHistory(state, [card], deployed, 5)).toContain("暂停");
		expect(state.lastRequest).toMatchObject({ taskId: "t", startedAt: 2, outcome: "paused" });
		expect(
			reconcileFollowHistory(state, [{ ...card, paused: false, execution: "execution_failed" }], deployed, 7),
		).toBeTruthy();
		expect(state.lastRequest.outcome).toBe("execution_failed");
		expect(reconcileFollowHistory(state, [{ ...card, paused: false }], next, 8)).toBeNull();
		expect(state.lastStartedAt).toBe(2);
		expect(reconcileFollowHistory(structuredClone(state), [card], next, 8)).toBeNull();
		expect(
			reconcileFollowHistory(structuredClone(state), [{ ...card, execution: "in_flight" }], next, 8),
		).toBeTruthy();
		expect(state.lastRequest.outcome).toBe("switched");
		expect(reconcileFollowHistory(state, [{ ...card, paused: false, execution: "accepted" }], next, 9)).toBeNull();
		expect(state.lastRequest.outcome).toBe("accepted");
	});

	it("冲突时不派，启动失败只保留一张卡", async () => {
		const { device, deployed } = await createDeviceWithDeployReady();
		const repoPath = device.repositoryPath;
		device.runGit(["config", "kanban.crossDeviceSync.autoDeploy", "true"]);
		device.runGit(["config", "kanban.crossDeviceSync.autoDeployAuthorizationQuote", "允许"]);
		const dispatch = vi.fn<NonNullable<Parameters<typeof evaluateDeployFollow>[0]["dispatchFollowTask"]>>(
			async () => ({ ok: true, taskId: "t", started: false }),
		);
		dispatch.mockResolvedValueOnce({ ok: false, detail: "无法启动 CLI", definitelyNotCreated: true });
		const evaluate = () =>
			evaluateDeployFollow({
				repoPath,
				baseRef: "main",
				readDeployedOid: async () => deployed,
				dispatchFollowTask: dispatch,
				notesSynced: true,
			});
		vi.mocked(trainDeploymentBlocker).mockResolvedValueOnce("本机失败");
		expect((await evaluate()).dispatch).toMatchObject({ outcome: "disabled", reason: "本机失败" });
		expect(dispatch).not.toHaveBeenCalled();
		expect((await evaluate()).dispatch).toMatchObject({ outcome: "failed" });
		await Promise.all([evaluate(), evaluate()]);
		expect(dispatch).toHaveBeenCalledTimes(2);
		expect(await readDeployFollowState(repoPath)).toMatchObject({
			lastStartedAt: null,
			lastRequest: { taskId: "t", outcome: "start_failed" },
		});
	});

	it("核对旧游标，开始时计入冷却，绑定目标、来源和前驱", async () => {
		const { device, deployed, next } = await createDeviceWithDeployReady();
		const repoPath = device.repositoryPath;
		device.runGit(["config", "kanban.crossDeviceSync.autoDeploy", "true"]);
		device.runGit(["config", "kanban.crossDeviceSync.autoDeployAuthorizationQuote", "允许"]);
		device.runGit(["config", "kanban.crossDeviceSync.lastDeployFollowDispatchedFor", deployed]);
		const dispatch = vi.fn(async () => ({ ok: true as const, taskId: "task", started: true }));
		const observe = vi.spyOn(followHistory, "readFollowHistory").mockResolvedValue([]);
		const now = vi.spyOn(Date, "now");
		try {
			const evaluate = () =>
				evaluateDeployFollow({
					repoPath,
					baseRef: "main",
					readDeployedOid: async () => deployed,
					dispatchFollowTask: dispatch,
					workspaces: [{ workspaceId: "w", repoPath }],
					notesSynced: true,
				});
			await evaluate();
			const state = await readDeployFollowState(repoPath);
			if (!state?.lastStartedAt) throw new Error("缺少启动记录");
			expect(state.cooldownUntil).toBe(state.lastStartedAt + 86400000);
			await expect(
				assertDeployFollowAuthorization({
					repoPath,
					workspaceId: "other",
					taskId: "task",
					sourceReference: followAuthorizationSource,
					deployedOid: deployed,
					candidateOid: next,
					userRequestQuote: "允许",
				}),
			).rejects.toThrow("跟进授权");
			await expect(
				assertDeployFollowAuthorization({
					repoPath,
					workspaceId: "w",
					taskId: "task",
					sourceReference: followAuthorizationSource,
					deployedOid: deployed,
					candidateOid: next,
					userRequestQuote: "允许",
				}),
			).resolves.toBe(true);
			observe.mockResolvedValue([
				{
					taskId: "task",
					workspaceId: "w",
					target: next,
					predecessor: deployed,
					requestId: state.lastRequest?.requestId ?? null,
					createdAt: state.lastStartedAt,
					startedAt: state.lastStartedAt,
					closed: true,
					paused: false,
					execution: null,
				},
			]);
			for (const name of ["a", "b"]) {
				const tip = commitFiles(device, { [`src/${name}.ts`]: name }, name);
				device.runGit(["push", "origin", "main"]);
				device.runGit(["push", "kanban-private", `${tip}:refs/kanban-coordination/main/deploy-ready`]);
				await fetchAllCoordinationRefs(repoPath);
				expect((await evaluate()).dispatch).toMatchObject({ outcome: "disabled", reason: "自动部署冷却中" });
				expect(await readDeployFollowState(repoPath)).toMatchObject({
					pendingOid: tip,
					lastRequest: { target: next, predecessor: deployed },
				});
			}
			expect(dispatch).toHaveBeenCalledTimes(1);
			now.mockReturnValue(state.lastStartedAt + 86400000);
			const pending = (await readDeployFollowState(repoPath))?.pendingOid;
			expect((await evaluate()).dispatch).toMatchObject({ outcome: "dispatched", started: true });
			expect((await readDeployFollowState(repoPath))?.lastRequest?.target).toBe(pending);
			expect(dispatch).toHaveBeenCalledTimes(2);
		} finally {
			now.mockRestore();
			observe.mockRestore();
		}
	});
	// 同一隔离仓库内连续评估 11 次，外层预算覆盖整段 Git 操作。
	it("一次列出全部缺证落地，同步失败不消警，补齐后只派一次", { timeout: 45_000 }, async () => {
		const { device, deployed, next } = await createDeviceWithDeployReady();
		const repoPath = device.repositoryPath;
		const guardPath = "src/a.ts",
			testPath = "test/a.test.ts";
		const second = commitFiles(device, { [testPath]: "// compatibility" }, "second");
		const candidate = commitFiles(device, { "docs.md": "candidate" }, "candidate");
		device.runGit(["push", "origin", "main"]);
		device.runGit(["push", "kanban-private", `${candidate}:refs/kanban-coordination/main/deploy-ready`]);
		await fetchAllCoordinationRefs(repoPath);
		await writeDeployImpactDeclaration({ repoPath, commitOids: [next, second], categories: ["peer-protocol"] });
		const dispatch = vi.fn(async () => ({ ok: true as const, taskId: "follow", started: true }));
		const evaluate = (notesSynced = true, workspaces?: { workspaceId: string; repoPath: string }[]) =>
			evaluateDeployFollow({
				repoPath,
				baseRef: "main",
				notesSynced,
				workspaces,
				readDeployedOid: async () => deployed,
				dispatchFollowTask: dispatch,
			});
		expect((await evaluate()).missingPeerEvidence).toEqual([]);
		device.runGit(["config", "kanban.crossDeviceSync.autoDeploy", "true"]);
		device.runGit(["config", "kanban.crossDeviceSync.autoDeployAuthorizationQuote", "允许"]);
		vi.mocked(trainDeploymentBlocker).mockResolvedValueOnce("缺少平台绿证");
		const notGreen = await evaluate();
		expect(notGreen).toMatchObject({ dispatch: { outcome: "disabled", reason: "缺少平台绿证" } });
		expect(notGreen.missingPeerEvidence).toBeUndefined();
		const missing = await evaluate();
		expect(missing.missingPeerEvidence).toEqual([next, second]);
		const reason = (await readDeployFollowState(repoPath))?.blockedReason;
		for (const sha of [next, second]) expect(reason).toContain(sha.slice(0, 12));
		await expect(assertDeployPeerCompatibility(repoPath, deployed, candidate)).rejects.toThrow(
			new RegExp(`${next.slice(0, 12)}.*${second.slice(0, 12)}`),
		);
		const snapshot = {
			repositoryKey: "repo",
			workspaceId: "w",
			checkedAtEpochMs: 100,
			result: null,
			error: null,
			coordination: null,
			deployFollow: missing,
		};
		expect(observedDeployFollow([snapshot], 101)).toMatchObject([
			{ workspaceId: "w", candidate, missing: [next, second] },
		]);
		expect(observedDeployFollow([snapshot, { ...snapshot, autoDeployDisabled: true }], 3600000)).toMatchObject([
			{ missing: null },
			{ missing: null },
		]);
		expect(observedDeployFollow([{ ...snapshot, autoDeployDisabled: true, error: "failed" }], 101)).toMatchObject([
			{ missing: null },
		]);
		expect(observedDeployFollow([{ ...snapshot, deployFollow: await evaluate(false) }], 101)).toMatchObject([
			{ missing: null },
		]);
		for (const reviewedLandingOid of [next, second]) {
			expect((await evaluate()).missingPeerEvidence).toContain(reviewedLandingOid);
			expect(dispatch).not.toHaveBeenCalled();
			await writeDeployImpactDeclaration({
				repoPath,
				commitOids: [candidate],
				categories: ["peer-protocol"],
				peerCompatibility: { kind: "optional_capability", guardPath, testPath, reviewedLandingOid },
			});
		}
		expect(await evaluate()).toMatchObject({ missingPeerEvidence: [], dispatch: { outcome: "dispatched" } });
		expect((await evaluate()).dispatch).toEqual({ outcome: "already_dispatched" });
		expect(dispatch).toHaveBeenCalledTimes(1);
		const changed = commitFiles(device, { [testPath]: "// changed" }, "drift");
		device.runGit(["push", "origin", "main"]);
		device.runGit(["push", "kanban-private", `${changed}:refs/kanban-coordination/main/deploy-ready`]);
		await fetchAllCoordinationRefs(repoPath);
		const pending = await evaluate();
		expect(pending.dispatch).toMatchObject({ outcome: "disabled", reason: expect.stringContaining("对账") });
		expect(pending.missingPeerEvidence).toBeUndefined();
		const request = (await readDeployFollowState(repoPath))?.lastRequest;
		if (!request) throw new Error("缺少已派发请求");
		const history = vi.spyOn(followHistory, "readFollowHistory").mockResolvedValue([
			{
				taskId: "follow",
				workspaceId: "w",
				target: candidate,
				predecessor: deployed,
				requestId: request.requestId,
				createdAt: request.requestedAt,
				startedAt: request.startedAt,
				closed: true,
				paused: false,
				execution: null,
			},
		]);
		const clock = vi.spyOn(Date, "now");
		const workspaces = [{ workspaceId: "w", repoPath }];
		try {
			const cooling = await evaluate(true, workspaces);
			expect(cooling.dispatch).toMatchObject({ outcome: "disabled", reason: "自动部署冷却中" });
			expect(cooling.missingPeerEvidence).toBeUndefined();
			clock.mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
			expect((await evaluate(true, workspaces)).missingPeerEvidence).toEqual([next, second]);
			expect(dispatch).toHaveBeenCalledTimes(1);
		} finally {
			clock.mockRestore();
			history.mockRestore();
		}
	});

	it("保留协议分类，重复声明不追加，破坏性升级需要隔离证据和未漂移的测试", async () => {
		const { device, next } = await createDeviceWithDeployReady();
		const repoPath = device.repositoryPath;
		const guardPath = "src/guard.ts",
			testPath = "test/guard.test.ts";
		const landing = commitFiles(
			device,
			{
				[guardPath]: "export const PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION = 2;\n",
				[testPath]: "// protocol verification",
			},
			"peer",
		);
		const check = (candidate = landing) => assertDeployPeerCompatibility(repoPath, next, candidate);
		await expect(check()).rejects.toThrow("隔离");
		const declaration = { repoPath, commitOids: [landing], categories: ["peer-protocol"] as const };
		await writeDeployImpactDeclaration({
			...declaration,
			peerCompatibility: { kind: "optional_capability", guardPath, testPath },
		});
		await expect(check()).rejects.toThrow("隔离");
		const peerCompatibility = { kind: "isolated_incompatible" as const, guardPath, testPath };
		await writeDeployImpactDeclaration({ ...declaration, peerCompatibility });
		await writeDeployImpactDeclaration({ ...declaration, peerCompatibility, reason: "同类复核" });
		expect(await readDeployImpactDeclarations(repoPath, landing)).toHaveLength(2);
		expect((await planDeployBatch({ repoPath, fromOid: next, toOid: landing })).effectiveCategories).toContain(
			"peer-protocol",
		);
		await expect(check()).resolves.toBeUndefined();
		const changed = commitFiles(device, { [testPath]: "// changed" }, "changed");
		await expect(check(changed)).rejects.toThrow("隔离");
		await writeDeployImpactDeclaration({
			...declaration,
			commitOids: [changed],
			categories: ["peer-protocol"],
			peerCompatibility: { ...peerCompatibility, reviewedLandingOid: landing },
		});
		await expect(check(changed)).resolves.toBeUndefined();
		const later = commitFiles(device, { "docs.md": "unrelated" }, "unrelated");
		await expect(check(later)).resolves.toBeUndefined();
		await expect(assertDeployPeerCompatibility(repoPath, landing, later)).resolves.toBeUndefined();
		const drift = commitFiles(device, { [testPath]: "// changed again" }, "drift");
		await expect(check(drift)).rejects.toThrow("隔离");
	});
	it("deploy-ready 指向尚未进入远端 base 的提交时不跟进", async () => {
		const { device, deployed } = await createDeviceWithDeployReady();
		const unpublished = commitFiles(device, { "src/b.ts": "export const b = 1;\n" }, "unpublished");
		// 模拟另一台设备把未发布到远端 base 的提交推成了 deploy-ready（快进）。
		device.runGit(["push", "kanban-private", `${unpublished}:refs/kanban-coordination/main/deploy-ready`]);
		await fetchAllCoordinationRefs(device.repositoryPath);
		const evaluation = await evaluateDeployFollow({
			repoPath: device.repositoryPath,
			baseRef: "main",
			readDeployedOid: async () => deployed,
			notesSynced: true,
		});
		expect(evaluation.state).toBe("deploy_ready_not_in_public_base");
	});

	it("当前部署已在 deploy-ready 或之后时为 up_to_date；没有部署记录时不评估", async () => {
		const { device, next } = await createDeviceWithDeployReady();
		const upToDate = await evaluateDeployFollow({
			repoPath: device.repositoryPath,
			baseRef: "main",
			readDeployedOid: async () => next,
			notesSynced: true,
		});
		expect(upToDate.state).toBe("up_to_date");
		const noDeployment = await evaluateDeployFollow({
			repoPath: device.repositoryPath,
			baseRef: "main",
			readDeployedOid: async () => null,
			notesSynced: true,
		});
		expect(noDeployment.state).toBe("no_current_deployment");
	});
});
