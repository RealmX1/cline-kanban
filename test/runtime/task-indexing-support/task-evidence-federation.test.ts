import { describe, expect, it, vi } from "vitest";
import { taskEvidenceSearchSchema } from "../../../src/core/task-evidence-search-contract";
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
	it("已显式选择所有同源副本时，按最终实际覆盖判断，不误报重复缺口", async () => {
		peers.list.mockResolvedValue([]);
		const local = ["one", "two"].map((id) => ({
			id,
			name: id,
			gitRemoteOriginUrl: "https://example.org/team/project",
		}));
		const run = vi.fn().mockResolvedValue({ cards: 1, sessions: 1, indexed: 1, gaps: [], hits: [] });
		const result = await searchTaskEvidence(
			{ query: "test", workspaceIds: ["one", "two"], includeToolOutput: false, limit: 5, allProjects: false },
			local,
			run,
		);
		expect(result.coverageStatus).toBe("complete");
		expect(result.gaps).toEqual([]);
	});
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
	expect(partial.coverageStatus).toBe("partial");
	expect(partial.coverage.map((c) => c.searched)).toEqual([true, false]);
	expect(partial.coverage.map((c) => c.workspaceId)).toEqual(["a", workspaceId]);
	expect(partial.gaps.join()).toContain("离线");
	const revoked = await searchTaskEvidence(query, [project], run);
	expect(revoked.coverageStatus).toBe("unavailable");
	expect(revoked.coverage).toEqual([]);
	expect(revoked.gaps.join()).toContain("access_denied");
	expect(run).toHaveBeenCalledTimes(1);
});

it("区分可读空项目、无项目、查询失败和转录局限说明", async () => {
	peers.list.mockResolvedValue([]);
	const project = { id: "a", name: "A", gitRemoteOriginUrl: null };
	const query = { query: "词", allProjects: true, limit: 5, includeToolOutput: false };
	const run = vi
		.fn()
		.mockResolvedValue({ hits: [], cards: 0, sessions: 0, indexed: 0, gaps: [], notices: ["格式限制"] });
	expect((await searchTaskEvidence(query, [project], run)).coverageStatus).toBe("complete");
	expect((await searchTaskEvidence(query, [], run)).coverageStatus).toBe("unavailable");
	run.mockRejectedValueOnce(new Error("读取失败"));
	const failed = await searchTaskEvidence(query, [project], run);
	expect(failed.coverageStatus).toBe("unavailable");
	expect(failed.coverage[0].searched).toBe(false);
	run.mockResolvedValueOnce({ hits: [], cards: 2, sessions: 2, indexed: 1, gaps: [] });
	expect((await searchTaskEvidence(query, [project], run)).coverageStatus).toBe("partial");
});

it("取消时不向队列中尚未启动的项目发请求", async () => {
	peers.list.mockResolvedValue([]);
	const abort = new AbortController();
	const run = vi.fn(async () => {
		abort.abort();
		throw new Error("取消");
	});
	await expect(
		searchTaskEvidence(
			{ query: "词", allProjects: true, limit: 5, includeToolOutput: false },
			Array.from({ length: 8 }, (_, id) => ({ id: String(id), name: "项目", gitRemoteOriginUrl: null })),
			run,
			abort.signal,
		),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(run).toHaveBeenCalledTimes(1);
});

it("目录读取阶段可取消，终止后不再下发查询", async () => {
	const abort = new AbortController();
	peers.list.mockResolvedValue([{ displayName: "测试设备", persistentKanbanInstanceId: "aaaaaaaaaaaa" }]);
	peers.catalog.mockImplementationOnce(async (_peer, options) => {
		abort.abort();
		options.signal.throwIfAborted();
	});
	const run = vi.fn();
	await expect(
		searchTaskEvidence(
			{ query: "查证", allProjects: true, limit: 5, includeToolOutput: false },
			[],
			run,
			abort.signal,
		),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(peers.catalog).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ signal: abort.signal }));
	expect(run).not.toHaveBeenCalled();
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

it("多选只查指定项目，单项失效不扩大范围，拒绝混用全部与指定项目", async () => {
	peers.list.mockResolvedValue([]);
	const input = { query: "原话", workspaceIds: ["b", "c", "gone"] };
	const members = ["a", "b", "c"].map((id) => ({
		id,
		name: id,
		gitRemoteOriginUrl: `https://example.org/team/${id}`,
	}));
	const run = vi.fn().mockResolvedValue({ cards: 0, sessions: 0, indexed: 0, gaps: [], hits: [] });
	const result = await searchTaskEvidence(taskEvidenceSearchSchema.parse(input), members, run);
	expect(result.scope).toBe("selected_projects");
	expect(result.coverage.map((c) => c.workspaceId)).toEqual(["b", "c"]);
	expect(result.coverageStatus).toBe("partial");
	expect(run).toHaveBeenCalledTimes(2);
	expect(taskEvidenceSearchSchema.safeParse({ ...input, allProjects: true }).success).toBe(false);
	expect(taskEvidenceSearchSchema.safeParse({ ...input, workspaceId: "a" }).success).toBe(false);
});
