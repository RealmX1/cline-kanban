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
		durationMs: expect.any(Number),
		projectsSearched: 2,
		hits: 1,
		exactHits: 1,
		excerptCharacters: 4,
	});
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
