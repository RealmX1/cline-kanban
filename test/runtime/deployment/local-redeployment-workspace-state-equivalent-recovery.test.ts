import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getRuntimeFetch } from "../../../src/core/runtime-endpoint";
import {
	type LocalRedeploymentRequest,
	localRedeploymentSha256,
} from "../../../src/deployment/local-redeployment-preparation";
import {
	captureLocalRedeploymentState,
	readLocalRedeploymentWorkspaceState,
} from "../../../src/deployment/local-redeployment-state-preservation";
import {
	getTaskWorktreesHomePath,
	getWorkspaceStateSnapshotReadFingerprintById,
	listWorkspaceIndexEntries,
	loadPersistedWorkspaceStateById,
	type PersistedWorkspaceStateById,
} from "../../../src/state/workspace-state";
import { getTaskWorktreePath } from "../../../src/workspace/task-worktree";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("../../../src/core/runtime-endpoint", () => ({ getRuntimeFetch: vi.fn() }));
vi.mock("../../../src/state/workspace-state", () => ({
	getTaskWorktreesHomePath: vi.fn(),
	getWorkspaceStateSnapshotReadFingerprintById: vi.fn(),
	loadPersistedWorkspaceStateById: vi.fn(),
	listWorkspaceIndexEntries: vi.fn(),
}));

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(getWorkspaceStateSnapshotReadFingerprintById).mockResolvedValue("committed-snapshot-identity");
});

function createWorkspaceStateRecoveryFixture() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(fixture.cleanup);
	const directory = join(fixture.fixtureRootDirectoryPath, "workspace-state-verification");
	const state: PersistedWorkspaceStateById = {
		workspaceId: "isolated-workspace",
		statePath: join(fixture.isolatedHomeDirectoryPath, "workspace-state"),
		board: { columns: [] },
		sessions: {},
		revision: 42,
	};
	const request: LocalRedeploymentRequest = {
		schemaVersion: 1,
		executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
		workspaceId: state.workspaceId,
		taskId: "isolated-task",
		originatingTaskWorktreePath: fixture.fixtureRootDirectoryPath,
		sourceCheckoutPath: fixture.fixtureRootDirectoryPath,
		candidateSourceCommit: "a".repeat(40),
		deploymentNodeBinaryPath: process.execPath,
		distributionDirectoryPath: join(fixture.fixtureRootDirectoryPath, "distribution"),
		runtimeIdentity: {
			runtimeHomeDirectoryPath: fixture.isolatedHomeDirectoryPath,
			runtimeHost: "127.0.0.1",
			runtimePort: 39884,
		},
		serviceLaunch: { command: [process.execPath] },
		authorization: { sourceReference: "test:workspace-state-recovery", userRequestQuote: "仅验证隔离实例" },
	};
	vi.mocked(loadPersistedWorkspaceStateById).mockResolvedValue(state);
	const checkpointName = `${localRedeploymentSha256(`workspace-state:${state.workspaceId}`)}.json`;
	return { directory, state, request, checkpointName };
}

function respondWithWorkspaceState(value: unknown) {
	vi.mocked(getRuntimeFetch).mockResolvedValue(
		vi.fn(async () => new Response(JSON.stringify({ result: { data: value } }))),
	);
}

describe("workspace API 结构或身份缺证时采用已提交快照，保留身份门禁", () => {
	it.each(["missing_identity", "wrong_identity", "invalid_board"] as const)(
		"HTTP 200 的 %s 响应使用原生一致快照补证",
		async (invalidResponseKind) => {
			const { directory, state, request, checkpointName } = createWorkspaceStateRecoveryFixture();
			const { workspaceId: _workspaceId, ...stateWithoutIdentity } = state;
			respondWithWorkspaceState(
				invalidResponseKind === "missing_identity"
					? stateWithoutIdentity
					: invalidResponseKind === "wrong_identity"
						? { ...state, workspaceId: "another-workspace" }
						: { ...state, board: { columns: null } },
			);
			expect(await readLocalRedeploymentWorkspaceState(request, directory, state.workspaceId)).toEqual(state);
			expect(loadPersistedWorkspaceStateById).toHaveBeenCalledWith(state.workspaceId);
			const checkpoint = JSON.parse(
				await readFile(join(directory, "verification-checkpoints", checkpointName), "utf8"),
			);
			expect(checkpoint).toMatchObject({
				evidenceSource: "consistent_persisted_workspace_snapshot",
				inputFingerprint: "committed-snapshot-identity",
				value: { workspaceId: state.workspaceId, revision: 42 },
			});
		},
	);

	it("API 自带完整所属身份时保留在线证据来源", async () => {
		const { directory, state, request, checkpointName } = createWorkspaceStateRecoveryFixture();
		respondWithWorkspaceState(state);
		expect(await readLocalRedeploymentWorkspaceState(request, directory, state.workspaceId)).toEqual(state);
		expect(loadPersistedWorkspaceStateById).not.toHaveBeenCalled();
		const checkpoint = JSON.parse(
			await readFile(join(directory, "verification-checkpoints", checkpointName), "utf8"),
		);
		expect(checkpoint.evidenceSource).toBe("runtime_workspace_getState");
	});

	it("补证快照归属错误时继续拒绝，不产生通过记录", async () => {
		const { directory, state, request, checkpointName } = createWorkspaceStateRecoveryFixture();
		respondWithWorkspaceState({ board: state.board });
		vi.mocked(loadPersistedWorkspaceStateById).mockResolvedValue({ ...state, workspaceId: "another-workspace" });
		await expect(readLocalRedeploymentWorkspaceState(request, directory, state.workspaceId)).rejects.toThrow(
			"核验结果身份或结构不完整",
		);
		await expect(readFile(join(directory, "verification-checkpoints", checkpointName))).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(JSON.parse(await readFile(join(directory, "machine-evidence-requests", checkpointName), "utf8"))).toEqual({
			kind: "verification_check",
			checkKey: `workspace-state:${state.workspaceId}`,
		});
	});
});

it("旧保全原地保留纯归档工作树，继续保全仍绑定在办卡的非标准工作树", async () => {
	const { directory, state, request } = createWorkspaceStateRecoveryFixture();
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(fixture.cleanup);
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "source" });
	await writeFile(join(repo.repositoryPath, "base.txt"), "initial");
	repo.commitAllRepositoryFilesAtDate({ message: "initial", authorAndCommitterIsoDate: "2026-12-06T00:00:00Z" });
	// The test owns both the archive root and two actual linked trees. The production filter
	// compares canonical paths relative to the frozen runtime home.
	const archiveRoot = join(fixture.fixtureRootDirectoryPath, "cross-task-handoff-artifacts");
	await mkdir(archiveRoot);
	const live = repo.createLinkedWorktree({
		worktreeDirectoryName: "live",
		branchName: "live",
		isolatedWorktreeParentDirectoryPath: archiveRoot,
	});
	const archive = repo.createLinkedWorktree({
		worktreeDirectoryName: "archive",
		branchName: "archive",
		isolatedWorktreeParentDirectoryPath: archiveRoot,
	});
	await writeFile(join(live.worktreePath, "dirty.txt"), "active nonstandard worktree");
	await writeFile(join(archive.worktreePath, "dirty.txt"), "history stays in place");
	vi.mocked(listWorkspaceIndexEntries).mockResolvedValue([
		{ workspaceId: state.workspaceId, repoPath: repo.repositoryPath },
	]);
	const activeWorkspace = {
		...state,
		board: { columns: [{ id: "review", cards: [{ id: "active-task", createdAt: 25 }] }] },
		sessions: {
			"active-task": {
				workspacePath: live.worktreePath,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
			},
		},
	};
	respondWithWorkspaceState(activeWorkspace);
	const deployRequest = {
		...request,
		sourceCheckoutPath: repo.repositoryPath,
		originatingTaskWorktreePath: repo.repositoryPath,
		runtimeIdentity: { ...request.runtimeIdentity, runtimeHomeDirectoryPath: fixture.fixtureRootDirectoryPath },
	};
	const inventory = await captureLocalRedeploymentState(deployRequest, directory, "before-publication", true);
	expect(inventory.preservedInPlaceArchiveWorktrees).toEqual([archive.worktreePath]);
	expect(inventory.worktrees).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				path: live.worktreePath,
				files: expect.objectContaining({ "dirty.txt": expect.anything() }),
			}),
		]),
	);
	expect(await readFile(join(archive.worktreePath, "dirty.txt"), "utf8")).toBe("history stays in place");
	respondWithWorkspaceState({
		...activeWorkspace,
		board: { columns: [{ ...activeWorkspace.board.columns[0], id: "trash" }] },
	});
	const after = await captureLocalRedeploymentState(
		deployRequest,
		directory,
		"after-publication",
		false,
		inventory.worktrees.filter((worktree) => !("missing" in worktree)).map((worktree) => worktree.path),
	);
	expect(after.preservedInPlaceArchiveWorktrees).toEqual([archive.worktreePath]);
	expect(after.worktrees).toEqual(expect.arrayContaining([expect.objectContaining({ path: live.worktreePath })]));
});

it("日常范围保全明确 WIP 和在办卡工作树，未绑定的脏工作树留在原地", async () => {
	const { directory, state, request } = createWorkspaceStateRecoveryFixture();
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(fixture.cleanup);
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "source" });
	await writeFile(join(repo.repositoryPath, "base.txt"), "base");
	repo.commitAllRepositoryFilesAtDate({ message: "initial", authorAndCommitterIsoDate: "2026-12-06T00:00:00Z" });
	const worktreeHome = join(fixture.fixtureRootDirectoryPath, "runtime-worktrees");
	vi.mocked(getTaskWorktreesHomePath).mockReturnValue(worktreeHome);
	const activeTaskId = "active-no-session";
	const standardActivePath = getTaskWorktreePath(repo.repositoryPath, activeTaskId);
	await mkdir(dirname(standardActivePath), { recursive: true });
	const standard = repo.createLinkedWorktree({
		worktreeDirectoryName: basename(standardActivePath),
		isolatedWorktreeParentDirectoryPath: dirname(standardActivePath),
		branchName: "standard-active",
	});
	const bound = repo.createLinkedWorktree({ worktreeDirectoryName: "bound-live", branchName: "bound-live" });
	const required = repo.createLinkedWorktree({ worktreeDirectoryName: "required-wip", branchName: "required-wip" });
	const unbound = repo.createLinkedWorktree({ worktreeDirectoryName: "unbound-wip", branchName: "unbound-wip" });
	for (const tree of [standard, bound, required, unbound])
		await writeFile(join(tree.worktreePath, "dirty.txt"), basename(tree.worktreePath));
	await writeFile(join(required.worktreePath, "base.txt"), "staged explicit WIP");
	repo.runGit(["add", "base.txt"], { workingDirectoryPath: required.worktreePath });
	vi.mocked(listWorkspaceIndexEntries).mockResolvedValue([
		{ workspaceId: state.workspaceId, repoPath: repo.repositoryPath },
	]);
	respondWithWorkspaceState({
		...state,
		board: { columns: [{ id: "in_progress", cards: [{ id: activeTaskId, createdAt: 25 }] }] },
		sessions: {
			"bound-live": {
				workspacePath: bound.worktreePath,
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			},
		},
	});
	const observed = await captureLocalRedeploymentState(
		{
			...request,
			sourceCheckoutPath: repo.repositoryPath,
			originatingTaskWorktreePath: repo.repositoryPath,
		},
		directory,
		"before-publication",
		true,
		[required.worktreePath],
		{ inspectUnboundWorktrees: false },
	);
	expect(observed.inspectedUnboundWorktrees).toBe(false);
	expect(observed.worktrees.map((item) => item.path).sort()).toEqual(
		[repo.repositoryPath, standard.worktreePath, bound.worktreePath, required.worktreePath].sort(),
	);
	for (const tree of [standard, bound, required]) {
		const snapshot = observed.worktrees.find((item) => item.path === tree.worktreePath);
		expect(snapshot).toMatchObject({ files: { "dirty.txt": { sha256: expect.any(String) } } });
	}
	const requiredSnapshot = observed.worktrees.find((item) => item.path === required.worktreePath);
	expect(requiredSnapshot).toMatchObject({
		files: { "base.txt": { sha256: localRedeploymentSha256("staged explicit WIP") } },
	});
	if (!requiredSnapshot || !("preservedDirectory" in requiredSnapshot) || !requiredSnapshot.preservedDirectory)
		throw new Error("显式 WIP 备份原件缺失");
	expect(
		await readFile(join(requiredSnapshot.preservedDirectory, "preserved-working-files", "base.txt"), "utf8"),
	).toBe("staged explicit WIP");
	expect(await readFile(join(unbound.worktreePath, "dirty.txt"), "utf8")).toBe("unbound-wip");
});
