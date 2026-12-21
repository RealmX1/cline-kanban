import { describe, expect, it, vi } from "vitest";
import { searchTaskEvidence } from "../../../src/task-indexing-support/task-evidence-search";

const peers = vi.hoisted(() => ({ list: vi.fn(), catalog: vi.fn(), remote: vi.fn() }));
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	listPairedPeerKanbanInstanceRecordsWithAccessToken: peers.list,
	buildOutboundEndpointFromPairedPeerRecord: () => ({}),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-project-catalog", () => ({
	readPeerKanbanInstanceProjectCatalog: peers.catalog,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client", () => ({
	createPeerKanbanInstanceIngressTrpcClient: (_: unknown, options: { workspaceId: string }) => ({
		runtime: { searchWorkspaceEvidence: { mutate: (input: unknown) => peers.remote(options.workspaceId, input) } },
	}),
}));

describe("跨设备会话检索范围", () => {
	it("仅向同源且声明能力的设备发送查询，按来源限定同号结果，保留旧端及离线缺口", async () => {
		const project = { id: "abc", name: "A", gitRemoteOriginUrl: "https://example.org/org/repo.git" };
		const records = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"].map((id) => ({
			persistentKanbanInstanceId: id,
			displayName: id,
		}));
		peers.list.mockResolvedValue(records);
		peers.catalog.mockImplementation(async (peer) => {
			const id = peer.persistentKanbanInstanceId;
			return {
				peer,
				reachability: { status: id.startsWith("b") ? "access_denied" : "reachable" },
				projectsAreFromLastSuccessfulRead: id.startsWith("b"),
				owningInstanceAdvertisedAccess: {
					peerProtocolVersionCompatible: true,
					supportsTaskEvidenceSearch: !id.startsWith("c"),
				},
				projects: [
					{
						...project,
						id: `${id}~abc`,
						gitRemoteOriginUrl: id.startsWith("d") ? "https://example.org/other" : project.gitRemoteOriginUrl,
					},
				],
			};
		});
		const response = {
			cards: 1,
			sessions: 1,
			indexed: 1,
			gaps: [],
			hits: [
				{
					taskId: "id",
					createdAt: 1,
					title: "t",
					timestamp: 1,
					sessionId: "session",
					messageId: "m",
					kind: "user_prompt" as const,
					excerpt: "内容",
					exact: true,
					score: 1,
				},
			],
		};
		peers.remote.mockResolvedValue(response);
		const query = { query: "查找", includeToolOutput: true, limit: 5 };
		const result = await searchTaskEvidence(
			{ ...query, allProjects: false, workspaceId: "abc" },
			[project],
			async () => response,
		);
		expect(peers.remote).toHaveBeenCalledTimes(1);
		expect(peers.remote).toHaveBeenCalledWith("abc", query);
		expect(result.coverage).toHaveLength(3);
		expect(result.gaps.join()).toContain("access_denied");
		expect(result.coverage.find((c) => c.device === "cccccccccccc")?.gaps.join()).toContain("未声明");
		expect(result.hits.map((h) => h.workspaceId).sort()).toEqual(["aaaaaaaaaaaa~abc", "abc"]);
	});
});

it("离线锚点只利用缓存中的同源关系，不复用历史命中，撤权不回退", async () => {
	const peer = { persistentKanbanInstanceId: "bbbbbbbbbbbb", displayName: "B" };
	const project = { id: "a", name: "A", gitRemoteOriginUrl: "https://example.org/team/root" };
	const workspaceId = "bbbbbbbbbbbb~abc";
	const catalog = { peer, projects: [{ ...project, id: workspaceId }], projectsAreFromLastSuccessfulRead: true };
	peers.list.mockResolvedValue([peer]);
	peers.catalog
		.mockResolvedValueOnce({ ...catalog, reachability: { status: "unreachable" } })
		.mockResolvedValueOnce({ ...catalog, reachability: { status: "access_denied" } });
	const query = { query: "词", workspaceId, allProjects: false, limit: 5, includeToolOutput: false };
	const run = vi.fn().mockResolvedValue({ hits: [], cards: 3, sessions: 1, indexed: 1, gaps: [] });
	const partial = await searchTaskEvidence(query, [project], run);
	expect(partial.coverage.map((c) => c.workspaceId)).toEqual(["a", workspaceId]);
	expect(partial.gaps.join()).toContain("离线");
	const revoked = await searchTaskEvidence(query, [project], run);
	expect(revoked.coverage).toEqual([]);
	expect(revoked.gaps.join()).toContain("access_denied");
	expect(run).toHaveBeenCalledTimes(1);
});

it("跨库融合按匹配覆盖度区分各库首项，近期单词命中不压过多词命中", async () => {
	peers.list.mockResolvedValue([]);
	const members = ["a", "b"].map((id) => ({ id, name: id, gitRemoteOriginUrl: null }));
	const result = await searchTaskEvidence(
		{ query: "路径 目录 缓存", limit: 1, allProjects: true, includeToolOutput: false },
		members,
		async (id) => ({
			cards: 1,
			sessions: 1,
			indexed: 1,
			gaps: [],
			hits: [
				{
					taskId: "id",
					createdAt: 1,
					title: "t",
					timestamp: id === "a" ? 200 : 1,
					sessionId: "s",
					messageId: "m",
					kind: "user_prompt",
					excerpt: id === "a" ? "路径" : "目录 缓存 路径",
					exact: false,
					score: 10,
				},
			],
		}),
	);
	expect(result.hits[0].workspaceId).toBe("b");
});
