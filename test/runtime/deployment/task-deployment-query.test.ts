import { describe, expect, it, vi } from "vitest";
import { createDeploymentLookup } from "../../../src/commands/task-deployment";
import type { DeploymentEvidenceRequest, TaskDeploymentResult } from "../../../src/core/api-contract";
import { compareDeploymentGroup, queryTaskDeployment } from "../../../src/deployment/task-deployment-query";

const peers = vi.hoisted(() => ({ catalog: vi.fn(), connect: vi.fn() }));
vi.mock("../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store", () => ({
	readPersistentKanbanInstanceIdentityIfAlreadyCreated: async () => null,
}));
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	listPairedPeerKanbanInstanceRecordsWithAccessToken: async () => [
		{ persistentKanbanInstanceId: "aaaaaaaaaaaa", displayName: "A" },
	],
	buildOutboundEndpointFromPairedPeerRecord: () => ({}),
	resolveEffectiveEndpointOfPairedPeerRecord: () => ({}),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-project-catalog", () => ({
	readPeerKanbanInstanceProjectCatalog: peers.catalog,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client", () => ({
	createPeerKanbanInstanceIngressTrpcClient: peers.connect,
	classifyPeerKanbanInstanceIngressRequestFailure: () => ({ kind: "access_denied" }),
}));
const ref = { workspaceId: "aaaaaaaaaaaa~source", taskId: "abc12", createdAt: 5 };
const target = { targetInstance: "本机", targetInstanceId: "bbbbbbbbbbbb" };
const version = {
	deploymentId: "deployment",
	deployedSourceCommit: "a".repeat(40),
	deployedAt: "2026-10-23T09:00:00.000Z",
};
function devices() {
	const source = {
		current: () => true,
		projects: async () => [{ id: "source", gitRemoteOriginUrl: "git@example.org:org/repo.git" }],
		read: vi.fn(async ({ workspaceId, repository, compare }: DeploymentEvidenceRequest) => ({
			workspaceId,
			repository,
			version: compare?.version ?? null,
			matches: compare?.tasks.map((task) => ({ ...task, known: 3, matched: 2, unmatched: ["b".repeat(40)] })) ?? [],
		})),
	};
	const destination = {
		current: () => true,
		projects: async () => [{ id: "copy", gitRemoteOriginUrl: "https://example.org/org/repo" }],
		read: vi.fn(async ({ workspaceId, repository }: DeploymentEvidenceRequest) => ({
			workspaceId,
			repository,
			version,
			matches: [],
		})),
	};
	return { source, destination };
}
describe("任务部署覆盖查询", () => {
	it("旧设备未声明能力、协议不兼容、离线目录都不会收到新请求", async () => {
		const online = { reachability: { status: "reachable" }, projectsAreFromLastSuccessfulRead: false };
		for (const [catalog, reason] of [
			[{ ...online, owningInstanceAdvertisedAccess: { peerProtocolVersionCompatible: true } }, "unsupported_device"],
			[
				{
					...online,
					owningInstanceAdvertisedAccess: { peerProtocolVersionCompatible: false, supportsTaskDeployment: true },
				},
				"unsupported_device",
			],
			[{ ...online, projectsAreFromLastSuccessfulRead: true }, "device_unreachable"],
			[{ ...online, reachability: { status: "access_denied" } }, "access_denied"],
		] as const) {
			peers.catalog.mockResolvedValueOnce(catalog);
			const [row] = await queryTaskDeployment({ tasks: [ref] }, async () => []);
			expect(row.deployment).toMatchObject({ status: "unknown", unavailableReason: reason });
		}
		expect(peers.connect).not.toHaveBeenCalled();
	});
	it("证据读取阶段撤权，拒绝沿用目录权限", async () => {
		peers.catalog.mockResolvedValueOnce({
			reachability: { status: "reachable" },
			owningInstanceAdvertisedAccess: { peerProtocolVersionCompatible: true, supportsTaskDeployment: true },
		});
		peers.connect.mockReturnValueOnce({
			support: { deploymentEvidence: { mutate: vi.fn().mockRejectedValue(new Error("401")) } },
		});
		const [row] = await queryTaskDeployment({ tasks: [ref], targetInstance: "A" }, async () => []);
		expect(row.deployment).toMatchObject({ status: "unknown", unavailableReason: "access_denied" });
	});
	it("同名但缺网络源时拒绝推断；同机连续换版只重试一次", async () => {
		const { source, destination } = devices();
		const [unknown] = await compareDeploymentGroup(
			[ref],
			{ ...source, projects: async () => [{ id: "source", gitRemoteOriginUrl: "file:///local" }] },
			destination,
			target,
			false,
		);
		expect(unknown.deployment.unavailableReason).toBe("source_repository_unknown");
		const read = vi.fn(async ({ workspaceId, repository }: DeploymentEvidenceRequest) => ({
			workspaceId,
			repository,
			version: null,
			matches: [
				{ taskId: ref.taskId, createdAt: ref.createdAt, known: null, matched: null, reason: "deployment_changed" },
			],
		}));
		const local = { ...source, read };
		const [unstable] = await compareDeploymentGroup([ref], local, local, target, false);
		expect(unstable.deployment.unavailableReason).toBe("deployment_changed");
		expect(read).toHaveBeenCalledTimes(2);
	});
	it("来源与目标分开寻址，目标不需要任务卡；切版后按新版本重算", async () => {
		const { source, destination } = devices();
		destination.read.mockImplementationOnce(async ({ workspaceId, repository }) => ({
			workspaceId,
			repository,
			version: { ...version, deploymentId: "old" },
			matches: [],
		}));
		const [result] = await compareDeploymentGroup([ref], source, destination, target, true);
		expect(result.deployment).toMatchObject({
			status: "partial",
			knownCommits: 3,
			matchedCommits: 2,
			unmatchedCommits: ["b".repeat(40)],
			deploymentId: "deployment",
			targetWorkspaceId: "copy",
		});
		expect(source.read).toHaveBeenCalledTimes(2);
		expect(source.read.mock.calls[1][0]).toMatchObject({
			workspaceId: "source",
			compare: { tasks: [{ taskId: ref.taskId, createdAt: 5 }], version },
		});
		for (const [request] of destination.read.mock.calls) {
			expect(request.workspaceId).toBe("copy");
			expect(request.compare).toBeUndefined();
		}
	});
	it("同源多副本不任选，卡片创建时间不匹配不采用旧结果", async () => {
		const { source, destination } = devices();
		const same = await destination.projects();
		const [ambiguous] = await compareDeploymentGroup(
			[ref],
			source,
			{ ...destination, projects: async () => same.concat(same) },
			target,
			false,
		);
		expect(ambiguous.deployment.unavailableReason).toBe("target_project_ambiguous");
		expect(source.read).not.toHaveBeenCalled();
		source.read.mockImplementationOnce(async ({ workspaceId, repository }) => ({
			workspaceId,
			repository,
			version,
			matches: [{ taskId: ref.taskId, createdAt: 3, known: 1, matched: 1, unmatched: [] }],
		}));
		expect((await compareDeploymentGroup([ref], source, destination, target, false))[0].deployment.status).toBe(
			"unknown",
		);
	});
	it("列表按代次去重、分批，旧运行时缺接口只影响相关批次", async () => {
		const tasks = Array.from({ length: 101 }, (_, createdAt) => ({ ...ref, createdAt }));
		const sizes: number[] = [];
		const lookup = createDeploymentLookup(async ({ tasks }) => {
			sizes.push(tasks.length);
			if (tasks.length === 1) throw new Error("NOT_FOUND");
			return tasks.map(
				(task): TaskDeploymentResult => ({
					...task,
					deployment: { ...target, status: "none", matchedCommits: 0, knownCommits: 2 },
				}),
			);
		});
		const result = await lookup([...tasks, ref], { list: true });
		expect(sizes).toEqual([100, 1]);
		expect(result(ref)).toMatchObject({ status: "none", matchedCommits: 0 });
		expect(result(tasks[100])).toMatchObject({ status: "unknown", matchedCommits: null });
		expect((await lookup([ref], { offline: true }))(ref).unavailableReason).toBe("device_unreachable");
		expect(sizes).toEqual([100, 1]);
	});
});
