import { describe, expect, it } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import {
	advanceAgentWorkProgress,
	findCurrentAgentWorkProgress,
	preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot,
	projectLegacyWorkPhaseGoalIntoExistingProgress,
	resolveAgentWorkProgressEntriesForDisplay,
} from "../../../src/core/agent-work-progress";
import {
	runtimeRecordCurrentTaskProgressRequestSchema,
	runtimeRenameCurrentTaskRequestSchema,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core/api-contract";

import { resolveProgressRequest } from "../../../src/trpc/agent-work-progress-request";

describe("会话进展增量记录", () => {
	it("只改副标题无需重写原名，保留版本校验与长度限制", () => {
		const rename = { reason: "核实后补充" };
		expect(runtimeRenameCurrentTaskRequestSchema.safeParse(rename).success).toBe(false);
		expect(
			runtimeRenameCurrentTaskRequestSchema.parse({ ...rename, taskSubtitle: `查${" ".repeat(120)}验` })
				.taskSubtitle,
		).toBe("查 验");
		expect(runtimeRenameCurrentTaskRequestSchema.parse({ ...rename, taskSubtitle: "发现\n  原因" })).toEqual({
			...rename,
			taskSubtitle: "发现 原因",
		});
		expect(
			runtimeRenameCurrentTaskRequestSchema.safeParse({ ...rename, taskSubtitle: "x".repeat(121) }).success,
		).toBe(false);
		expect(
			runtimeRecordCurrentTaskProgressRequestSchema.parse({
				implementationStarted: true,
				progressText: "开始实施",
				expectedTaskCardUpdatedAt: 1,
				taskDescription: "背景与范围",
				taskSubtitle: "已核实",
			}).taskTitle,
		).toBeUndefined();
	});
	it("仅修改副标题也必须提供读取版本，空字符串允许清除", () => {
		const input = { progressText: "核对发现", taskSubtitle: "" };
		expect(runtimeRecordCurrentTaskProgressRequestSchema.safeParse(input).success).toBe(false);
		expect(
			runtimeRecordCurrentTaskProgressRequestSchema.parse({ ...input, expectedTaskCardUpdatedAt: 1 }).taskSubtitle,
		).toBe("");
	});
	it("省略 ID 时按所属会话和请求稳定重放，重放旧请求仍能区分当前条目", () => {
		const summary = createDefaultAcpSummary("task-1", "omp");
		const task = { id: "task-1", createdAt: 42 };
		const input = runtimeRecordCurrentTaskProgressRequestSchema.parse({ progressText: "  实施  " });
		const first = resolveProgressRequest(input, task, summary);
		const entries = advanceAgentWorkProgress(summary, first.request, first.fingerprint, 10);
		const next = resolveProgressRequest(
			{
				...input,
				previousProgressEntryId: first.request.progressEntryId,
				previousProgressEntryOutcome: "completed",
			},
			task,
			summary,
		);
		const updated = {
			...summary,
			agentWorkProgressEntries: advanceAgentWorkProgress(
				{ ...summary, agentWorkProgressEntries: entries },
				next.request,
				next.fingerprint,
				20,
			),
		};
		const retry = resolveProgressRequest({ progressText: "实施" }, task, updated);
		expect(retry).toEqual(first);
		expect(advanceAgentWorkProgress(updated, retry.request, retry.fingerprint, 30)).toBe(
			updated.agentWorkProgressEntries,
		);
		expect(findCurrentAgentWorkProgress(updated)?.progressEntryId).toBe(next.request.progressEntryId);
		expect(next.request.progressEntryId).not.toBe(first.request.progressEntryId);
		expect(resolveProgressRequest(input, task, { ...summary, taskId: "peer" }).request.progressEntryId).not.toBe(
			first.request.progressEntryId,
		);
		expect(resolveProgressRequest(input, { ...task, createdAt: 43 }, summary).request.progressEntryId).not.toBe(
			first.request.progressEntryId,
		);
		expect(
			resolveProgressRequest({ ...input, progressEntryId: "explicit" }, task, summary).request.progressEntryId,
		).toBe("explicit");
	});

	it("过期快照不能删除轨迹或撤销已确认结果，同一会话新输入后仍可完成上一条", () => {
		const summary = createDefaultAcpSummary("task-1", "omp");
		const first = advanceAgentWorkProgress(summary, { progressEntryId: "first", progressText: "实现" }, "first", 100);
		const next = advanceAgentWorkProgress(
			{ ...summary, agentWorkProgressEntries: first, agentCurrentWorkPhaseGoalInvalidatedAt: 200 },
			{
				progressEntryId: "next",
				progressText: "验证",
				previousProgressEntryId: "first",
				previousProgressEntryOutcome: "completed",
			},
			"next",
			300,
		);
		expect(next.map((entry) => entry.outcome)).toEqual(["completed", "in_progress"]);
		expect(preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(next, first)).toEqual(next);
		expect(preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(next, undefined)).toEqual(next);
	});
	it("终态条目无需再制造下一项，旧目标命令进入轨迹但不推断前项成功", () => {
		const summary = createDefaultAcpSummary("task-1", "omp");
		const entries = advanceAgentWorkProgress(
			summary,
			{
				progressEntryId: "finished",
				progressText: "阶段验证完成",
				progressEntryOutcome: "completed",
				outcomeExplanation: "相关回归已通过",
			},
			"finished",
			100,
		);
		expect(entries[0].outcome).toBe("completed");
		expect(entries[0].outcomeExplanation).toBe("相关回归已通过");
		const active = advanceAgentWorkProgress(
			{ ...summary, agentWorkProgressEntries: entries },
			{ progressEntryId: "next", progressText: "下一阶段" },
			"next",
			200,
		);
		const projected = projectLegacyWorkPhaseGoalIntoExistingProgress(
			{ ...summary, agentWorkProgressEntries: active },
			{
				goalText: "兼容入口更新进展",
				source: "agent_explicit_declaration",
				updatedAt: 300,
				owningKanbanTaskConversationSessionId: "task-1",
				owningNativeConversationSessionId: null,
				owningRuntimeSessionIncarnationId: null,
			},
			300,
		);
		expect(projected?.map((entry) => entry.outcome)).toEqual(["completed", "outcome_unknown", "in_progress"]);
	});
	it("完成或放弃上一条，追加新进展，原始条目保留且幂等重试不重复", () => {
		const summary = createDefaultAcpSummary("task-1", "omp");
		const first = { progressEntryId: "phase-1", progressText: "定位输入超限" };
		const entries = advanceAgentWorkProgress(summary, first, "first", 100);
		const next = {
			progressEntryId: "phase-2",
			progressText: "实现分级读取",
			previousProgressEntryId: "phase-1",
			previousProgressEntryOutcome: "completed" as const,
		};
		const updated = advanceAgentWorkProgress({ ...summary, agentWorkProgressEntries: entries }, next, "second", 200);
		expect(entries[0].outcome).toBe("in_progress");
		expect(updated.map((entry) => entry.outcome)).toEqual(["completed", "in_progress"]);
		expect(advanceAgentWorkProgress({ ...summary, agentWorkProgressEntries: updated }, next, "second", 300)).toBe(
			updated,
		);
		expect(() =>
			advanceAgentWorkProgress({ ...summary, agentWorkProgressEntries: updated }, next, "different", 300),
		).toThrow("不同内容");
		const abandoned = advanceAgentWorkProgress(
			{ ...summary, agentWorkProgressEntries: updated },
			{
				progressEntryId: "phase-3",
				progressText: "使用新的方案",
				previousProgressEntryId: "phase-2",
				previousProgressEntryOutcome: "abandoned",
				outcomeExplanation: "原路径不适用",
			},
			"third",
			300,
		);
		expect(abandoned[1]).toMatchObject({ outcome: "abandoned", outcomeExplanation: "原路径不适用" });
		expect(
			runtimeTaskSessionSummarySchema.parse(
				JSON.parse(JSON.stringify({ ...summary, agentWorkProgressEntries: abandoned })),
			).agentWorkProgressEntries,
		).toEqual(abandoned);
	});
	it("新输入或原生身份变化只把旧活动视为历史，不伪造完成，也不修改旁支记录", () => {
		const summary = createDefaultAcpSummary("task-1", "omp");
		const entries = advanceAgentWorkProgress(
			summary,
			{ progressEntryId: "one", progressText: "等待验证" },
			"one",
			100,
		);
		const invalidated = {
			...summary,
			agentWorkProgressEntries: entries,
			agentCurrentWorkPhaseGoalInvalidatedAt: 200,
		};
		expect(resolveAgentWorkProgressEntriesForDisplay(invalidated)[0].isHistorical).toBe(true);
		expect(resolveAgentWorkProgressEntriesForDisplay({ ...invalidated, taskId: "side-session" })).toEqual([]);
		expect(() =>
			advanceAgentWorkProgress(
				{ ...summary, agentWorkProgressEntries: entries },
				{ progressEntryId: "two", progressText: "另一条进展" },
				"two",
				200,
			),
		).toThrow("已变化");
	});
	it("旧阶段目标仅作为结果未记录的历史导入，实施开始要求名称与独立简介", () => {
		const summary = {
			...createDefaultAcpSummary("task-1", "omp"),
			agentCurrentWorkPhaseGoal: {
				goalText: "旧阶段",
				source: "agent_explicit_declaration" as const,
				updatedAt: 10,
				owningKanbanTaskConversationSessionId: "task-1",
				owningNativeConversationSessionId: null,
				owningRuntimeSessionIncarnationId: null,
			},
		};
		expect(
			advanceAgentWorkProgress(summary, { progressEntryId: "new", progressText: "新的进展" }, "new", 100)[0].outcome,
		).toBe("outcome_unknown");
		expect(
			runtimeRecordCurrentTaskProgressRequestSchema.safeParse({
				progressEntryId: "new",
				progressText: "开始实现",
				implementationStarted: true,
			}).success,
		).toBe(false);
		expect(
			runtimeRecordCurrentTaskProgressRequestSchema.safeParse({
				progressEntryId: "new",
				progressText: "开始实现",
				implementationStarted: true,
				taskTitle: "压缩查卡输入",
				taskDescription: "按范围分批召回，再核对候选原文",
				expectedTaskCardUpdatedAt: 1,
			}).success,
		).toBe(true);
	});
});
