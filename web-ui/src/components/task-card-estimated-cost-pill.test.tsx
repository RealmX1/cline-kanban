import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	TaskEstimatedCostDetailPanel,
	TaskEstimatedCostWindowSelectorPopover,
} from "@/components/detail-panels/task-estimated-cost-detail-panel";
import {
	buildTaskEstimatedCostPillTooltipContent,
	TaskCardEstimatedCostPill,
} from "@/components/task-card-estimated-cost-pill";
import { readTaskEstimatedCostDetail } from "@/runtime/daily-work-progress-statistics-query";
import type { RuntimeTaskEstimatedCostSummary } from "@/runtime/types";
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
		expect(tooltip).toContain("不含 Agent 自发子代理");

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
					<TaskEstimatedCostWindowSelectorPopover />
				</>,
			),
		);
		expect(container.querySelector("[data-task-estimated-cost-pill]")).toBeNull();
		expect(container.querySelector("[data-task-estimated-cost-window-selector-trigger]")).not.toBeNull();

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
		expect(document.body.textContent).toContain("按直接管理会话拆解");
		expect(document.body.textContent).not.toContain("近 1h");
	});
});
