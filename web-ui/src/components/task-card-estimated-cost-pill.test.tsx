import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskEstimatedCostDetailPanel } from "@/components/detail-panels/task-estimated-cost-detail-panel";
import {
	buildTaskEstimatedCostPillTooltipContent,
	combineDirectAndSubagentEstimatedCostUsage,
	formatEstimatedCostValue,
	formatSubagentEstimatedCostValue,
	TaskCardEstimatedCostPill,
} from "@/components/task-card-estimated-cost-pill";
import { readTaskEstimatedCostDetail } from "@/runtime/daily-work-progress-statistics-query";
import type {
	RuntimeTaskEstimatedCostSessionBreakdown,
	RuntimeTaskEstimatedCostSummary,
	RuntimeTaskEstimatedCostUsage,
} from "@/runtime/types";
import {
	replaceTaskEstimatedCostSummaries,
	resetTaskEstimatedCostStore,
	setTaskEstimatedCostWindowPreference,
} from "@/stores/task-estimated-cost-store";

vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: ({
		children,
		content,
		contentClassName,
	}: {
		children: React.ReactNode;
		content?: string;
		contentClassName?: string;
	}) => (
		<span data-tooltip-content={content ?? ""} data-tooltip-class={contentClassName ?? ""}>
			{children}
		</span>
	),
}));

vi.mock("@/runtime/daily-work-progress-statistics-query", () => ({
	readTaskEstimatedCostDetail: vi.fn(),
}));

function makeSummary(overrides: Partial<RuntimeTaskEstimatedCostSummary> = {}): RuntimeTaskEstimatedCostSummary {
	return {
		workspaceId: "ws-local",
		taskId: "t1",
		taskIncarnationCreatedAtEpochMs: 1_000,
		scope: "direct_managed_sessions",
		pricingSnapshotAsOfDate: "2026-12-10",
		generatedAtEpochMs: 2_000,
		recentWindowMinutes: 60,
		totalEstimatedCostUsd: 3.45,
		recentWindowEstimatedCostUsd: 0.62,
		totalRequestCount: 5,
		recentWindowRequestCount: 2,
		lastUsageObservedAtEpochMs: 1_900,
		costBoundKind: "exact_catalog_estimate",
		coverage: {
			directManagedSessionCount: 2,
			coveredSessionCount: 2,
			totalTokens: 250_000,
			recentWindowTokens: 45_000,
			unpricedTokens: 0,
			recentWindowUnpricedTokens: 0,
			unpricedModelIds: [],
			unsupportedAgentIds: [],
			missingTranscriptSessionCount: 0,
			unreadableTranscriptSessionCount: 0,
			oversizedLinesSkipped: 0,
			isBackfillPending: false,
		},
		...overrides,
	};
}

function makeSubagentUsage(overrides: Partial<RuntimeTaskEstimatedCostUsage> = {}): RuntimeTaskEstimatedCostUsage {
	return {
		totalEstimatedCostUsd: 0,
		recentWindowEstimatedCostUsd: 0,
		totalTokens: 0,
		recentWindowTokens: 0,
		unpricedTokens: 0,
		recentWindowUnpricedTokens: 0,
		totalRequestCount: 0,
		recentWindowRequestCount: 0,
		lastUsageObservedAtEpochMs: null,
		unpricedModelIds: [],
		...overrides,
	};
}

function makeSession(
	overrides: Partial<RuntimeTaskEstimatedCostSessionBreakdown> = {},
): RuntimeTaskEstimatedCostSessionBreakdown {
	const { coverage, ...direct } = makeSummary();
	return {
		...makeSubagentUsage(),
		conversationSessionId: "t1",
		role: "main",
		agentId: "claude",
		totalEstimatedCostUsd: direct.totalEstimatedCostUsd,
		recentWindowEstimatedCostUsd: direct.recentWindowEstimatedCostUsd,
		totalTokens: coverage.totalTokens,
		recentWindowTokens: coverage.recentWindowTokens,
		totalRequestCount: direct.totalRequestCount,
		recentWindowRequestCount: direct.recentWindowRequestCount,
		lastUsageObservedAtEpochMs: direct.lastUsageObservedAtEpochMs,
		costBoundKind: direct.costBoundKind,
		...overrides,
	};
}

describe("TaskCardEstimatedCostPill", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		resetTaskEstimatedCostStore();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetTaskEstimatedCostStore();
	});

	it("renders total and recent window cost for local cards and reacts to window preference changes", () => {
		act(() =>
			root.render(
				<TaskCardEstimatedCostPill
					workspaceId="ws-local"
					taskCardId="t1"
					isTrashCard={false}
					revealHoverActionTooltip={(label) => label ?? undefined}
				/>,
			),
		);
		expect(container.querySelector("[data-task-estimated-cost-pill]")).toBeNull();

		act(() => replaceTaskEstimatedCostSummaries([makeSummary()]));
		expect(container.textContent).toContain("$3.45");
		expect(container.textContent).toContain("(1h $0.62)");

		act(() => setTaskEstimatedCostWindowPreference("off"));
		expect(container.textContent).toContain("$3.45");
		expect(container.textContent).not.toContain("1h");
	});

	it("shows lower bound marker for unpriced models and renders remote peer instance cards and detail panels", async () => {
		const lowerBoundSummary = makeSummary({
			costBoundKind: "lower_bound_with_unpriced_usage",
			coverage: {
				...makeSummary().coverage,
				unpricedTokens: 12_000,
				unpricedModelIds: ["kimi-for-coding"],
			},
		});
		const peerSummary = makeSummary({
			workspaceId: "peerA~ws-local",
			taskId: "t1",
			totalEstimatedCostUsd: 9.8,
			recentWindowEstimatedCostUsd: 1.4,
		});
		const mockedReadDetail = vi.mocked(readTaskEstimatedCostDetail);
		mockedReadDetail.mockResolvedValue({
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: 2_000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-16",
			summary: peerSummary,
		});
		act(() => replaceTaskEstimatedCostSummaries([lowerBoundSummary, peerSummary]));
		act(() =>
			root.render(
				<>
					<TaskCardEstimatedCostPill
						workspaceId="ws-local"
						taskCardId="t1"
						isTrashCard={false}
						revealHoverActionTooltip={(label) => label ?? undefined}
					/>
					<TaskCardEstimatedCostPill
						workspaceId="peerA~ws-local"
						taskCardId="t1"
						isTrashCard={false}
						revealHoverActionTooltip={(label) => label ?? undefined}
					/>
					<TaskEstimatedCostDetailPanel
						workspaceId="peerA~ws-local"
						taskCardId="t1"
						taskCreatedAtEpochMs={1_000}
					/>
				</>,
			),
		);
		const pills = container.querySelectorAll("[data-task-estimated-cost-pill]");
		expect(pills).toHaveLength(2);
		expect(pills[0]?.textContent).toContain("≥$3.45");
		expect(pills[1]?.textContent).toContain("$9.80");
		const tooltipWrapper = container.querySelector("[data-tooltip-class]");
		expect(tooltipWrapper?.getAttribute("data-tooltip-class")).toContain("whitespace-pre-line");
		const tooltip = buildTaskEstimatedCostPillTooltipContent(lowerBoundSummary, true);
		expect(tooltip).toContain("未定价模型（费用为下界）：kimi-for-coding");
		// 旧版对端没有子代理小计：保留原数字并说明只含直接管理会话
		expect(tooltip).toContain("估算总成本 ≥$3.45");
		expect(tooltip).toContain("对端版本未提供子代理费用");

		const peerTrigger = container.querySelector<HTMLButtonElement>("[data-task-estimated-cost-detail-trigger]");
		expect(peerTrigger).not.toBeNull();
		expect(peerTrigger?.textContent).toContain("$9.80");
		await act(async () => {
			peerTrigger?.click();
		});
		expect(mockedReadDetail).toHaveBeenCalledWith({
			workspaceId: "peerA~ws-local",
			taskId: "t1",
			taskIncarnationCreatedAtEpochMs: 1_000,
			recentWindowMinutes: 60,
		});
	});

	it("adds agent-spawned subagent usage to the pill, tooltip and detail panel", async () => {
		const subagentUsage = makeSubagentUsage({
			totalEstimatedCostUsd: 1.55,
			recentWindowEstimatedCostUsd: 0.38,
			totalTokens: 50_000,
			recentWindowTokens: 5_000,
			totalRequestCount: 3,
			recentWindowRequestCount: 1,
			lastUsageObservedAtEpochMs: 1_950,
		});
		const summary = makeSummary({ agentSpawnedSubagentUsage: subagentUsage });
		vi.mocked(readTaskEstimatedCostDetail).mockResolvedValue({
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: 2_000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-16",
			summary: {
				...summary,
				sessions: [
					makeSession({ agentSpawnedSubagentUsage: subagentUsage }),
					// 没有子代理记录可能是没采集（如 Codex），不能显示成 $0.00
					makeSession({
						conversationSessionId: "side-codex",
						role: "task_collaborator",
						agentId: "codex",
						agentSpawnedSubagentUsage: makeSubagentUsage(),
					}),
				],
			},
		});
		act(() => replaceTaskEstimatedCostSummaries([summary]));
		act(() =>
			root.render(
				<>
					<TaskCardEstimatedCostPill
						workspaceId="ws-local"
						taskCardId="t1"
						isTrashCard={false}
						revealHoverActionTooltip={(label) => label ?? undefined}
					/>
					<TaskEstimatedCostDetailPanel workspaceId="ws-local" taskCardId="t1" taskCreatedAtEpochMs={1_000} />
				</>,
			),
		);
		expect(container.querySelector("[data-task-estimated-cost-pill]")?.textContent).toBe("$5.00(1h $1.00)");

		const tooltip = buildTaskEstimatedCostPillTooltipContent(summary, true).split("\n");
		expect(tooltip[0]).toBe("估算总成本 $5.00（8 次请求 · 300k tok）");
		expect(tooltip[1]).toBe("直接管理会话 $3.45 · 子代理 $1.55");
		expect(tooltip[2]).toBe("近 1h：$1.00（3 次请求 · 50k tok）");

		const trigger = container.querySelector<HTMLButtonElement>("[data-task-estimated-cost-detail-trigger]");
		expect(trigger?.textContent).toContain("$5.00");
		expect(trigger?.textContent).toContain("1h $1.00");
		await act(async () => {
			trigger?.click();
		});
		const popover = document.querySelector("[data-task-estimated-cost-detail-popover]");
		expect(popover?.textContent).toContain("任务累计（含子代理）");
		expect(popover?.textContent).toContain("直接会话 $3.45 · 子代理 $1.55");
		expect(popover?.textContent).toContain("直接会话 $0.62 · 子代理 $0.38");
		expect(popover?.textContent).toContain("仅统计 Claude、Antigravity、Kimi");
		expect(popover?.textContent).not.toContain("对端版本未提供子代理费用");
		expect(popover?.querySelector("table")?.parentElement?.classList.contains("overflow-x-auto")).toBe(true);
		const cells = [...(popover?.querySelectorAll("tbody td") ?? [])].map((cell) => cell.textContent);
		expect(cells).toEqual([
			...["主会话(8)", "Claude Code", "$5.00", "$1.55", "$1.00"],
			...["协作会话(5)", "OpenAI Codex", "$3.45", "—", "$0.62"],
		]);
	});

	it("keeps the detail panel on direct sessions only when an older peer omits the subagent usage", async () => {
		const summary = makeSummary();
		vi.mocked(readTaskEstimatedCostDetail).mockResolvedValue({
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: 2_000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-16",
			summary: { ...summary, sessions: [makeSession()] },
		});
		act(() => replaceTaskEstimatedCostSummaries([summary]));
		act(() =>
			root.render(
				<TaskEstimatedCostDetailPanel workspaceId="ws-local" taskCardId="t1" taskCreatedAtEpochMs={1_000} />,
			),
		);
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-task-estimated-cost-detail-trigger]")?.click();
		});
		const popover = document.querySelector("[data-task-estimated-cost-detail-popover]");
		expect(popover?.textContent).toContain("任务累计（仅直接管理会话）");
		expect(popover?.textContent).toContain("对端版本未提供子代理费用");
		const headers = [...(popover?.querySelectorAll("thead th") ?? [])].map((cell) => cell.textContent);
		expect(headers).toEqual(["会话", "Harness", "总计", "近 1h"]);
	});

	it.each([true, false])("只有新版子代理明细才解释多出的会话行（新版 %s）", async (hasSubagents) => {
		const subagent = hasSubagents ? makeSubagentUsage({ totalRequestCount: 1, totalEstimatedCostUsd: 1 }) : undefined;
		const summary = makeSummary({
			agentSpawnedSubagentUsage: subagent,
			coverage: { ...makeSummary().coverage, directManagedSessionCount: 0, coveredSessionCount: 0 },
			sessions: [
				makeSession({ agentSpawnedSubagentUsage: subagent, totalRequestCount: 0, totalEstimatedCostUsd: null }),
			],
		});
		vi.mocked(readTaskEstimatedCostDetail).mockResolvedValue({
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: 2000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-16",
			summary,
		});
		act(() => replaceTaskEstimatedCostSummaries([summary]));
		act(() =>
			root.render(
				<TaskEstimatedCostDetailPanel workspaceId="ws-local" taskCardId="t1" taskCreatedAtEpochMs={1000} />,
			),
		);
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-task-estimated-cost-detail-trigger]")?.click();
		});
		const text = document.querySelector("[data-task-estimated-cost-detail-popover]")?.textContent;
		expect(text?.includes("含仅有子代理记录的会话")).toBe(hasSubagents);
	});
	it("近期无定价基线和零 token 请求不显示为零美元", () => {
		const subagentOnly = makeSummary({
			recentWindowEstimatedCostUsd: 0,
			recentWindowRequestCount: 0,
			agentSpawnedSubagentUsage: makeSubagentUsage({
				totalRequestCount: 1,
				totalEstimatedCostUsd: null,
				recentWindowRequestCount: 1,
				recentWindowEstimatedCostUsd: null,
			}),
		});
		expect(buildTaskEstimatedCostPillTooltipContent(subagentOnly, true)).toContain("近 1h：—");
		for (const recentWindowRequestCount of [0, 1]) {
			const summary = makeSummary({
				totalEstimatedCostUsd: null,
				recentWindowEstimatedCostUsd: null,
				recentWindowRequestCount,
				coverage: { ...makeSummary().coverage, unpricedTokens: 100, recentWindowTokens: 0 },
				agentSpawnedSubagentUsage: makeSubagentUsage(),
			});
			expect(buildTaskEstimatedCostPillTooltipContent(summary, true)).toContain("近 1h：—");
		}
	});

	it("近期仅子代理有未定价请求时，详情按钮也给出未定价提示", () => {
		const summary = makeSummary({
			recentWindowEstimatedCostUsd: 0,
			recentWindowRequestCount: 0,
			agentSpawnedSubagentUsage: makeSubagentUsage({
				totalEstimatedCostUsd: null,
				totalRequestCount: 1,
				unpricedTokens: 30,
				recentWindowRequestCount: 1,
				recentWindowEstimatedCostUsd: null,
				recentWindowUnpricedTokens: 30,
			}),
		});
		act(() => replaceTaskEstimatedCostSummaries([summary]));
		act(() =>
			root.render(
				<TaskEstimatedCostDetailPanel workspaceId="ws-local" taskCardId="t1" taskCreatedAtEpochMs={1_000} />,
			),
		);
		expect(container.querySelector("[data-task-estimated-cost-detail-trigger]")?.textContent).toContain("1h 未定价");
		expect(buildTaskEstimatedCostPillTooltipContent(summary, true)).toContain("近 1h：未定价");
	});

	it("子代理近期分列以该窗口的已知请求为准，累计缺记录仍保留空值", () => {
		const subagent = makeSubagentUsage({ recentWindowEstimatedCostUsd: 2, recentWindowRequestCount: 1 });
		expect(formatSubagentEstimatedCostValue(subagent, "recent")).toBe("$2.00");
		expect(formatSubagentEstimatedCostValue(subagent, "total")).toBe("—");
	});
	it("combines recent-window cost and lower bounds without contradictory values", () => {
		const unpricedDirect = makeSession({
			totalEstimatedCostUsd: null,
			recentWindowEstimatedCostUsd: null,
			unpricedTokens: 100,
			recentWindowTokens: 0,
			recentWindowRequestCount: 0,
		});
		// 子代理有历史费用、窗口内没有请求：近期合计是 $0，不是「无法估算」
		expect(
			combineDirectAndSubagentEstimatedCostUsage(
				unpricedDirect,
				makeSubagentUsage({ totalEstimatedCostUsd: 24, totalRequestCount: 3 }),
			).recentWindowEstimatedCostUsd,
		).toBe(0);
		// 窗口内有未定价请求时不能显示 $0
		expect(
			combineDirectAndSubagentEstimatedCostUsage(
				{
					...unpricedDirect,
					recentWindowTokens: 100,
					recentWindowUnpricedTokens: 100,
					recentWindowRequestCount: 1,
				},
				makeSubagentUsage({ totalEstimatedCostUsd: 24, totalRequestCount: 3 }),
			).recentWindowEstimatedCostUsd,
		).toBeNull();
		expect(formatEstimatedCostValue(0.004, 100)).toBe("≥$0.00");
		expect(formatEstimatedCostValue(0.004, 0)).toBe("<$0.01");
	});

	it.each([
		{
			name: "子代理含未定价用量时合计为下界",
			summary: makeSummary({
				agentSpawnedSubagentUsage: makeSubagentUsage({
					totalEstimatedCostUsd: 1.55,
					unpricedTokens: 9_000,
					totalRequestCount: 2,
					unpricedModelIds: ["kimi-for-coding"],
				}),
			}),
			pillText: "≥$5.00(1h $0.62)",
		},
		{
			name: "直接会话全部未定价、子代理已定价时仍显示下界金额",
			summary: makeSummary({
				totalEstimatedCostUsd: null,
				recentWindowEstimatedCostUsd: null,
				costBoundKind: "unavailable",
				coverage: { ...makeSummary().coverage, unpricedTokens: 250_000, recentWindowUnpricedTokens: 45_000 },
				agentSpawnedSubagentUsage: makeSubagentUsage({ totalEstimatedCostUsd: 2, totalRequestCount: 1 }),
			}),
			pillText: "≥$2.00(1h 未定价)",
		},
		{
			name: "没有子代理时，零值小计不把未定价变成 $0.00",
			summary: makeSummary({
				totalEstimatedCostUsd: null,
				recentWindowEstimatedCostUsd: null,
				costBoundKind: "unavailable",
				coverage: { ...makeSummary().coverage, unpricedTokens: 250_000 },
				agentSpawnedSubagentUsage: makeSubagentUsage(),
			}),
			pillText: "未定价",
		},
		{
			name: "完全没有用量时不显示药丸",
			summary: makeSummary({
				totalEstimatedCostUsd: null,
				recentWindowEstimatedCostUsd: null,
				costBoundKind: "unavailable",
				coverage: { ...makeSummary().coverage, totalTokens: 0, recentWindowTokens: 0 },
				agentSpawnedSubagentUsage: makeSubagentUsage(),
			}),
			pillText: undefined,
		},
	])("$name", ({ summary, pillText }) => {
		act(() => replaceTaskEstimatedCostSummaries([summary]));
		act(() =>
			root.render(
				<TaskCardEstimatedCostPill
					workspaceId="ws-local"
					taskCardId="t1"
					isTrashCard={false}
					revealHoverActionTooltip={(label) => label ?? undefined}
				/>,
			),
		);
		expect(container.querySelector("[data-task-estimated-cost-pill]")?.textContent).toBe(pillText);
	});

	it("RVF regressions: enforces task incarnation match, exposes missing transcript warnings, prevents stale detail trigger values, and hides recent column in total-only mode", async () => {
		const mockedReadDetail = vi.mocked(readTaskEstimatedCostDetail);
		mockedReadDetail.mockResolvedValue({
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: 2_000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-10",
			summary: makeSummary({
				totalEstimatedCostUsd: 4,
				recentWindowEstimatedCostUsd: 2,
				sessions: [
					{
						conversationSessionId: "t1",
						role: "main",
						agentId: "claude",
						totalEstimatedCostUsd: 4,
						recentWindowEstimatedCostUsd: 2,
						totalTokens: 100_000,
						recentWindowTokens: 50_000,
						unpricedTokens: 0,
						recentWindowUnpricedTokens: 0,
						totalRequestCount: 2,
						recentWindowRequestCount: 1,
						lastUsageObservedAtEpochMs: 1_900,
						costBoundKind: "exact_catalog_estimate",
						unpricedModelIds: [],
					},
				],
			}),
		});

		const missingSummary = makeSummary({
			taskIncarnationCreatedAtEpochMs: 1_000,
			totalEstimatedCostUsd: 4,
			recentWindowEstimatedCostUsd: 2,
			coverage: {
				...makeSummary().coverage,
				missingTranscriptSessionCount: 1,
			},
		});
		act(() => replaceTaskEstimatedCostSummaries([missingSummary]));
		expect(buildTaskEstimatedCostPillTooltipContent(missingSummary, true)).toContain("1 个会话的转录文件缺失");

		// F6: Mismatched task incarnation must not render old incarnation cost
		act(() =>
			root.render(
				<>
					<TaskCardEstimatedCostPill
						workspaceId="ws-local"
						taskCardId="t1"
						taskCreatedAtEpochMs={9_999}
						isTrashCard={false}
						revealHoverActionTooltip={(label) => label ?? undefined}
					/>
					<TaskEstimatedCostDetailPanel workspaceId="ws-local" taskCardId="t1" taskCreatedAtEpochMs={1_000} />
				</>,
			),
		);
		expect(container.querySelector("[data-task-estimated-cost-pill]")).toBeNull();

		// F3: Open then close detail panel -> trigger button must immediately reflect newer batchSummary & window change
		const trigger = container.querySelector<HTMLButtonElement>("[data-task-estimated-cost-detail-trigger]");
		expect(trigger).not.toBeNull();
		await act(async () => {
			trigger?.click();
		});
		await act(async () => {
			trigger?.click();
		});
		act(() => {
			replaceTaskEstimatedCostSummaries([
				makeSummary({
					taskIncarnationCreatedAtEpochMs: 1_000,
					recentWindowMinutes: 15,
					totalEstimatedCostUsd: 7,
					recentWindowEstimatedCostUsd: 3,
				}),
			]);
			setTaskEstimatedCostWindowPreference(15);
		});
		expect(trigger?.textContent).toContain("$7.00");
		expect(trigger?.textContent).toContain("15m $3.00");

		// F12: Total-only mode ("off") hides recent window column in detail breakdown
		act(() => setTaskEstimatedCostWindowPreference("off"));
		await act(async () => {
			trigger?.click();
		});
		expect(document.body.textContent).toContain("按会话拆解");
		expect(document.body.textContent).not.toContain("近 1h");
	});
});
