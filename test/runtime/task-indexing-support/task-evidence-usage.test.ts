import { beforeEach, expect, it, vi } from "vitest";
import type { EvidenceResult } from "../../../src/core/task-evidence-search-contract";
import { measureEvidenceSearch } from "../../../src/task-indexing-support/task-evidence-usage";

const append = vi.hoisted(() => vi.fn());
vi.mock("../../../src/diagnostics/rotating-jsonl-diagnostic-event-journal", () => ({
	appendDiagnosticEventToRotatingJsonlJournal: append,
}));
beforeEach(() => {
	append.mockReset();
});

const input = { query: "私有查询", workspaceId: "私有工作区", allProjects: false, limit: 5, includeToolOutput: true };

it("多项目结果只记录一次计数，不保留查询、引文、身份或诊断详情", async () => {
	const result: EvidenceResult = {
		scope: "same_repository",
		coverageStatus: "partial",
		includeToolOutput: true,
		gaps: ["私有设备"],
		coverage: ["本机", "远端"].map((device) => ({
			device,
			project: "私有项目",
			workspaceId: "私有工作区",
			searched: true,
			cards: 1,
			sessions: 2,
			indexed: 1,
			gaps: ["私有缺口"],
		})),
		hits: [
			{
				workspaceId: "私有工作区",
				taskId: "私有任务",
				createdAt: 1,
				title: "私有标题",
				sessionId: "私有会话",
				messageId: "私有消息",
				timestamp: 2,
				kind: "discussion",
				excerpt: "私有引文",
				exact: true,
				score: 1,
			},
		],
	};
	expect(await measureEvidenceSearch("agent", { ...input, verificationRun: true }, async () => result)).toBe(result);
	expect(append).toHaveBeenCalledTimes(1);
	expect(append).toHaveBeenCalledWith("task-evidence-search-usage", {
		source: "agent",
		verificationRun: true,
		scope: "same_repository",
		includeToolOutput: true,
		outcome: "partial",
		taskFilterMode: "none",
		projectsUnavailable: 0,
		sessions: 4,
		indexed: 2,
		reusedSessions: null,
		pendingSessions: null,
		durationMs: expect.any(Number),
		projectsSearched: 2,
		hits: 1,
		exactHits: 1,
		excerptCharacters: 4,
	});
	expect(JSON.stringify(append.mock.calls)).not.toContain("私有");
});

it("累加已上报的会话数，空项目缺省计数不影响汇总，卡号只记筛选模式", async () => {
	const common = { project: "私有项目", device: "私有设备", searched: true, cards: 1, gaps: [] };
	const result: EvidenceResult = {
		scope: "same_repository",
		coverageStatus: "partial",
		includeToolOutput: true,
		gaps: [],
		hits: [],
		coverage: [
			{ ...common, workspaceId: "a", sessions: 6, indexed: 5, reusedSessions: 2, pendingSessions: 1 },
			{ ...common, workspaceId: "b", sessions: 5, indexed: 3, reusedSessions: 3, pendingSessions: 2 },
			{ ...common, workspaceId: "c", sessions: 0, indexed: 0 },
		],
	};
	await measureEvidenceSearch(
		"web",
		{ ...input, taskFilter: { mode: "only", taskId: "私有卡号" } },
		async () => result,
	);
	expect(append).toHaveBeenCalledWith(
		"task-evidence-search-usage",
		expect.objectContaining({
			taskFilterMode: "only",
			projectsSearched: 3,
			sessions: 11,
			indexed: 8,
			reusedSessions: 5,
			pendingSessions: 3,
		}),
	);
	expect(JSON.stringify(append.mock.calls)).not.toContain("私有");
});

it("异常和取消单独计数，不记录错误详情，原错误仍向调用方传播", async () => {
	const error = new Error("错误正文");
	const run = async () => {
		throw error;
	};
	await expect(measureEvidenceSearch("web", input, run)).rejects.toBe(error);
	await expect(measureEvidenceSearch("cli", input, run, AbortSignal.abort())).rejects.toBe(error);
	expect(append.mock.calls.map(([, payload]) => payload.outcome)).toEqual(["failed", "cancelled"]);
	expect(JSON.stringify(append.mock.calls)).not.toContain(error.message);
});
