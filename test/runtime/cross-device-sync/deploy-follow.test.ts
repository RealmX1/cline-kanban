import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	fetchAllCoordinationRefs,
	publishGreenWatermark,
	recomputeAndPublishDeployReady,
} from "../../../src/cross-device-sync/coordination";
import {
	buildDeployFollowTaskPrompt,
	type DeployFollowTaskRequest,
	evaluateDeployFollow,
} from "../../../src/cross-device-sync/deploy-follow";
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
	await recomputeAndPublishDeployReady({ repoPath: device.repositoryPath, baseRef: "main" });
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
		expect(prompt).toContain(deployed);
		expect(prompt).toContain(`--from ${deployed} --to ${next}`);
		expect(prompt).toContain("versioned-rollback");
		expect(prompt).toContain("state-migration 时，不得直接切回旧版本");
	});

	it("deploy-ready 指向尚未进入公开 base 的提交时不跟进", async () => {
		const { device, deployed } = await createDeviceWithDeployReady();
		const unpublished = commitFiles(device, { "src/b.ts": "export const b = 1;\n" }, "unpublished");
		// 模拟另一台设备把未发布到公开 base 的提交推成了 deploy-ready（快进）。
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
