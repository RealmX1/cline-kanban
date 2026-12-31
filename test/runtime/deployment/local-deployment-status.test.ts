import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeDeployMarker } from "../../../src/deployment/deploy-marker";
import { readLocalDeploymentComparisonTasks } from "../../../src/deployment/local-deployment-comparison-tasks";
import {
	currentDeploymentComparison,
	deploymentDistance,
	readDeploymentHistory,
	readLocalDeploymentStatus,
} from "../../../src/deployment/local-deployment-status";
import { getPostDeployVerificationStatePath } from "../../../src/deployment/post-deploy-verification-state";
import { writePlatformMainlineTrainWatermark } from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { validationPlatformKey } from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("../../../src/workspace/git-private-backup-mirror", () => ({
	parseGitHubRepositorySlugFromRemoteUrl: () => "realmx1/cline-kanban",
}));

vi.mock("../../../src/state/runtime-loaded-entrypoint-identity", () => ({
	RUNTIME_LOADED_ENTRYPOINT_PATH: "/installation/dist/cli.js",
	RUNTIME_LOADED_ENTRYPOINT_SHA256: createHash("sha256").update("cli").digest("hex"),
	RUNTIME_LOADED_WEB_INDEX_SHA256: createHash("sha256").update("web").digest("hex"),
}));

describe.sequential("顶栏本机部署与平台绿水位", () => {
	let fixture: IsolatedGitTestWorkspaceFixture;
	let repo: IsolatedGitTestRepository;
	const workspaceId = "kanban";
	const at = "2026-10-01T00:00:00.000Z";
	beforeEach(() => {
		fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR", join(fixture.isolatedHomeDirectoryPath, "train"));
		repo = fixture.createNonBareRepository({ repositoryDirectoryName: "kanban", initialBranchName: "main" });
		repo.runGit(["remote", "add", "origin", repo.repositoryPath]);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.clearAllMocks();
		fixture.cleanup();
	});
	function commit(text: string) {
		writeFileSync(join(repo.repositoryPath, "fixture"), text);
		repo.runGit(["add", "fixture"]);
		repo.runGit(["commit", "--quiet", "-m", text]);
		return repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
	}
	it("Remote-first 指纹不匹配时隔离观测缓存", async () => {
		const scope = { workspaceId, workspacePath: repo.repositoryPath };
		const initial = commit("initial");
		expect((await readLocalDeploymentStatus(scope)).originMain?.commit).toBe(initial);
		repo.runGit(["config", "--local", "kanban.crossDeviceSync.publicFirst", "v1:" + "0".repeat(64)]);
		expect((await readLocalDeploymentStatus(scope, true)).originMain).toBeNull();
	});
	it("区分相同、落后、领先、分叉和缺失对象", async () => {
		const base = commit("base");
		commit("middle");
		const green = commit("green");
		const compare = (sha: string) => deploymentDistance(repo.repositoryPath, sha, green);
		expect(await compare(green)).toEqual({ ahead: 0, behind: 0 });
		expect(await compare(base)).toEqual({ ahead: 0, behind: 2 });
		expect(await compare(commit("ahead"))).toEqual({ ahead: 1, behind: 0 });
		repo.runGit(["checkout", "-b", "fork", base]);
		expect(await compare(commit("other"))).toEqual({ ahead: 1, behind: 2 });
		expect(await compare("a".repeat(40))).toBeNull();
		expect(await compare("HEAD")).toBeNull();
	});
	it("计入合入分支的文档和撤销，排除空提交，保留零有效差距的分叉", async () => {
		const base = commit("base");
		repo.runGit(["checkout", "-b", "docs"]);
		writeFileSync(join(repo.repositoryPath, "example.md"), "docs");
		repo.runGit(["add", "example.md"]);
		repo.runGit(["commit", "-m", "docs"]);
		repo.runGit(["revert", "--no-edit", "HEAD"]);
		repo.runGit(["checkout", "main"]);
		repo.runGit(["merge", "--no-ff", "docs", "-m", "merge"]);
		const head = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		expect(await readDeploymentHistory(repo.repositoryPath, { left: base, right: head })).toMatchObject({
			raw: { ahead: 0, behind: 3 },
			left: [],
			right: [expect.any(String), expect.any(String)],
		});
		repo.runGit(["commit", "--allow-empty", "-m", "empty"]);
		const empty = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		repo.runGit(["checkout", "--detach", head]);
		repo.runGit(["commit", "--allow-empty", "-m", "other"]);
		const other = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		expect(await readDeploymentHistory(repo.repositoryPath, { left: other, right: empty })).toEqual({
			raw: { ahead: 1, behind: 1 },
			left: [],
			right: [],
		});
	});
	it.each(["match", "other", "unconfirmed"])("按运行中的部署归属比较并合并并发读取 %s", async (mode) => {
		const scope = { workspaceId, workspacePath: repo.repositoryPath };
		const deploymentId = randomUUID();
		const deployed = commit("deployed");
		const green = commit("green");
		const remote = commit(
			"remote\n\nKanban-Origin-Instance-Id: peer\nKanban-Origin-Workspace-Id: project\nKanban-Origin-Task-Id: abcde",
		);
		mkdirSync(join(repo.repositoryPath, "push-only"));
		repo.runGit(["remote", "set-url", "--push", "origin", repo.repositoryPath + "/push-only"]);
		repo.runGit(["checkout", "--detach", deployed]);
		mkdirSync(join(repo.repositoryPath, "dist", "web-ui"), { recursive: true });
		writeFileSync(join(repo.repositoryPath, "dist", "cli.js"), "cli");
		writeFileSync(
			join(repo.repositoryPath, "dist", "web-ui", "index.html"),
			mode === "unconfirmed" ? "other UI" : "web",
		);
		const statePath = getPostDeployVerificationStatePath();
		mkdirSync(join(statePath, ".."), { recursive: true });
		writeFileSync(
			statePath,
			JSON.stringify({
				deploymentGroups: [
					{
						workspaceId,
						deploymentId,
						deployedSourceCommit: deployed,
						previousDeployedSourceCommit: null,
						deployedAtIso: at,
						foldedAtIso: null,
						tasks: [],
					},
				],
			}),
		);
		await writeDeployMarker({
			deploymentId: mode === "other" ? "1e872451-d7a0-4004-88b6-6b44b4a890fa" : deploymentId,
			deployedSourceCommit: deployed,
			deployedAtIso: at,
			sourceCheckoutPath: repo.repositoryPath,
			packageVersion: "1",
		});
		const platformKey = validationPlatformKey();
		await writePlatformMainlineTrainWatermark({
			gitCommonDirectory: realpathSync(join(repo.repositoryPath, ".git")),
			baseRef: "main",
			platformKey,
			latestRunId: null,
			updatedAtIso: at,
			watermark: {
				platformKey,
				osPlatform: process.platform,
				cpuArch: process.arch,
				nodeVersion: process.version,
				environmentKeySha256: "a".repeat(64),
				lastGreenCommitSha: green,
				lastGreenTreeOid: repo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim(),
				lastGreenContentManifestSha256: "b".repeat(64),
				verifiedAtIso: at,
				trainRunId: "test",
				receiptPaths: {},
			},
		});
		if (mode === "match") {
			repo.runGit([
				"notes",
				"--ref=refs/notes/kanban-remote/deploy-impact",
				"add",
				"-m",
				JSON.stringify({
					kind: "deploy-impact-declaration",
					schemaVersion: 1,
					categories: ["restart-only"],
					otherDescription: null,
					reason: null,
					declaredByInstanceId: "peer",
					declaredByWorkspaceId: "project",
					declaredByTaskId: "abcde",
					declaredAtEpochMs: 100,
				}),
				green,
			]);
		}
		const query = readLocalDeploymentStatus(scope);
		expect(readLocalDeploymentStatus(scope)).toBe(query);
		const status = await query;
		expect(readLocalDeploymentStatus(scope)).toBe(query);
		const fresh = readLocalDeploymentStatus(scope, true);
		expect(
			currentDeploymentComparison(scope, { pair: "greenOrigin", left: green, right: remote })?.effective?.behind,
		).toBe(1);
		expect(fresh).not.toBe(query);
		expect(readLocalDeploymentStatus(scope, true)).toBe(fresh);
		expect(await fresh).toMatchObject({
			...status,
			originMain: { commit: remote, stale: false },
			greenDistance: { ahead: 0, behind: 1 },
		});
		expect(status.commitTimes?.[green]).toBeTruthy();
		expect(status.comparisons).toContainEqual({
			pair: "greenOrigin",
			left: green,
			right: remote,
			relation: "behind",
			effective: { ahead: 0, behind: 1 },
		});
		const input = { pair: "greenOrigin", left: green, right: remote } as const;
		let allowed = true;
		const access = {
			localInstanceId: "local",
			readDirectory: async (instance: string, project: string) =>
				instance === "peer" && project === "project"
					? { device: "开发机", titles: new Map([["abcde", "跨设备任务"]]), stillAuthorized: () => allowed }
					: null,
		};
		expect(await readLocalDeploymentComparisonTasks(scope, { ...input, left: deployed }, access)).toBeNull();
		expect(await readLocalDeploymentComparisonTasks(scope, input, access)).toMatchObject({
			right: { tasks: [{ taskId: "abcde", title: "跨设备任务", device: "开发机", count: 1 }], unconfirmed: 0 },
		});
		if (mode === "match") {
			const broad = { pair: "deploymentOrigin", left: deployed, right: remote } as const;
			expect(await readLocalDeploymentComparisonTasks(scope, broad, access)).toMatchObject({
				right: { tasks: [{ taskId: "abcde", count: 2 }], unconfirmed: 0 },
			});
		}
		allowed = false;
		expect(await readLocalDeploymentComparisonTasks(scope, input, access)).toMatchObject({
			right: { tasks: [], unconfirmed: 1 },
		});
		repo.runGit(["branch", "-D", "main"]);
		expect((await readLocalDeploymentStatus(scope, true)).originMain).toMatchObject({ commit: remote, stale: true });
		expect(status.green?.commit).toBe(green);
		expect(status.deployment).toEqual(mode === "match" ? { commit: deployed, deployedAtIso: at } : null);
		expect(status.distance).toEqual(mode === "match" ? { ahead: 0, behind: 1 } : null);
	});
});
