import { describe, expect, it } from "vitest";
import {
	type AllProjectsTaskGroupMonitorEvent,
	runAllProjectsTaskGroupMonitor,
} from "../../../src/commands/all-projects-task-group-monitor";
import {
	projectCompactTaskGetOutput,
	projectCompactTaskListOutput,
} from "../../../src/commands/cli-compact-output-projection";
import {
	attachEstimatedCostToAllProjectsQueryResult,
	parseEstimatedCostWindowMinutes,
	resolveTaskEstimatedCostCliRequest,
} from "../../../src/commands/task-estimated-cost-cli-options";
import type { AllProjectsTaskGroupQueryResult } from "../../../src/core/all-projects-task-group-query";
import {
	runtimeAllProjectsTaskGroupQueryRequestSchema,
	runtimeTaskCardActionReadTaskCardWithBoardColumnRequestSchema,
	runtimeTaskContextQueryRequestSchema,
} from "../../../src/core/api-contract";

describe("task estimated cost CLI opt-in contract", () => {
	it("defaults to hidden and requires explicit --include-estimated-cost before accepting window minutes", () => {
		expect(resolveTaskEstimatedCostCliRequest({})).toEqual({
			includeEstimatedCost: false,
			recentWindowMinutes: 60,
		});
		expect(resolveTaskEstimatedCostCliRequest({ includeEstimatedCost: true })).toEqual({
			includeEstimatedCost: true,
			recentWindowMinutes: 60,
		});
		expect(
			resolveTaskEstimatedCostCliRequest({ includeEstimatedCost: true, estimatedCostWindowMinutes: 15 }),
		).toEqual({
			includeEstimatedCost: true,
			recentWindowMinutes: 15,
		});
		expect(() => resolveTaskEstimatedCostCliRequest({ estimatedCostWindowMinutes: 30 })).toThrow(
			/--include-estimated-cost/,
		);
		expect(() => parseEstimatedCostWindowMinutes("4")).toThrow(/5 至 2880/);
		expect(() => parseEstimatedCostWindowMinutes("2881")).toThrow(/5 至 2880/);
		expect(parseEstimatedCostWindowMinutes("120")).toBe(120);
	});

	it("preserves semantic null fields inside estimatedCost when explicitly included and keeps default/--verbose clean", () => {
		const baseGetPayload = {
			ok: true,
			workspacePath: "/repo",
			task: { id: "t1", title: "Demo", column: "in_progress" },
		};
		expect(Object.hasOwn(projectCompactTaskGetOutput(baseGetPayload), "estimatedCost")).toBe(false);
		expect(Object.hasOwn(projectCompactTaskGetOutput(baseGetPayload, { verbose: true }), "estimatedCost")).toBe(
			false,
		);

		const optInGetPayload = {
			...baseGetPayload,
			estimatedCost: {
				workspaceId: "ws1",
				taskId: "t1",
				totalEstimatedCostUsd: null,
				recentWindowEstimatedCostUsd: null,
				lastUsageObservedAtEpochMs: null,
				costBoundKind: "unavailable",
			},
		};
		const projectedGet = projectCompactTaskGetOutput(optInGetPayload);
		expect(projectedGet.estimatedCost).toEqual(optInGetPayload.estimatedCost);

		const optInListPayload = {
			ok: true,
			column: null,
			estimatedCostMetadata: {
				status: "ready",
				unavailableReason: null,
				recentWindowMinutes: 60,
			},
			tasks: [
				{
					id: "t1",
					title: "Demo",
					estimatedCost: {
						totalEstimatedCostUsd: 1.25,
						recentWindowEstimatedCostUsd: 0,
						lastUsageObservedAtEpochMs: null,
					},
				},
			],
			count: 1,
		};
		const projectedList = projectCompactTaskListOutput(optInListPayload);
		expect(projectedList.estimatedCostMetadata).toEqual(optInListPayload.estimatedCostMetadata);
		expect((projectedList.tasks as Array<{ estimatedCost: unknown }>)[0]?.estimatedCost).toEqual(
			optInListPayload.tasks[0]?.estimatedCost,
		);
	});

	it("attaches batch estimated cost to matching local tasks in all-projects query results", () => {
		const mockResult = {
			ok: true,
			scope: "all_projects",
			observedAtMs: 1_000,
			recentDays: 7,
			filters: { group: null, query: null, column: null },
			coverage: { status: "complete", projects: [] },
			groups: [
				{
					group: "running",
					tasks: [
						{ workspaceId: "ws1", taskId: "t1", createdAt: 500, title: "Local task" },
						{ workspaceId: "ws1", taskId: "t1", createdAt: 999, title: "Recreated incarnation" },
						{ workspaceId: "peerA~ws9", taskId: "t9", createdAt: 500, title: "Remote peer task" },
					],
				},
			],
			count: 3,
		} as unknown as AllProjectsTaskGroupQueryResult;

		const enriched = attachEstimatedCostToAllProjectsQueryResult(mockResult, {
			status: "ready",
			unavailableReason: null,
			generatedAtEpochMs: 1_000,
			recentWindowMinutes: 60,
			pricingSnapshotAsOfDate: "2026-12-10",
			items: [
				{
					workspaceId: "ws1",
					taskId: "t1",
					taskIncarnationCreatedAtEpochMs: 500,
					scope: "direct_managed_sessions",
					pricingSnapshotAsOfDate: "2026-12-10",
					generatedAtEpochMs: 1_000,
					recentWindowMinutes: 60,
					totalEstimatedCostUsd: 2.5,
					recentWindowEstimatedCostUsd: 0.75,
					totalRequestCount: 4,
					recentWindowRequestCount: 1,
					lastUsageObservedAtEpochMs: 900,
					costBoundKind: "exact_catalog_estimate",
					coverage: {
						directManagedSessionCount: 1,
						coveredSessionCount: 1,
						totalTokens: 100_000,
						recentWindowTokens: 25_000,
						unpricedTokens: 0,
						recentWindowUnpricedTokens: 0,
						unpricedModelIds: [],
						unsupportedAgentIds: [],
						missingTranscriptSessionCount: 0,
						unreadableTranscriptSessionCount: 0,
						oversizedLinesSkipped: 0,
						isBackfillPending: false,
					},
				},
			],
		});

		const groups = enriched.groups as Array<{ tasks: Array<{ taskId: string; estimatedCost: unknown }> }>;
		expect(groups[0]?.tasks[0]?.estimatedCost).toMatchObject({
			totalEstimatedCostUsd: 2.5,
			recentWindowEstimatedCostUsd: 0.75,
		});
		// F6: Different task incarnation with same ID must not inherit old incarnation's cost
		expect(groups[0]?.tasks[1]?.estimatedCost).toBeNull();
		expect(groups[0]?.tasks[2]?.estimatedCost).toBeNull();
	});

	it("F5 & F13: monitor degrades optional estimated-cost failures without dropping snapshots and existing tRPC schemas accept opt-in flags", async () => {
		const emitted: AllProjectsTaskGroupMonitorEvent[] = [];
		const controller = new AbortController();
		const exitCode = await runAllProjectsTaskGroupMonitor({
			querySnapshot: async () => ({
				observedAtMs: 1_000,
				recentDays: 7,
				projects: [
					{
						workspaceId: "ws1",
						projectName: "Repo",
						projectPath: "/repo",
						taskEntriesReadStatus: "complete",
						crossProjectTaskSwitcherEntries: [],
					},
				],
			}),
			enrichResult: async () => {
				throw new Error("simulated cost timeout");
			},
			filters: { group: "running" },
			intervalMs: 1_000,
			exitWhenEmpty: true,
			signal: controller.signal,
			wait: async () => {},
			emit: async (event) => {
				emitted.push(event);
			},
		});
		expect(exitCode).toBe(0);
		const snapshots = emitted.filter((event) => event.eventType === "all_projects_task_group_snapshot");
		expect(snapshots).toHaveLength(2);
		expect((snapshots[0] as Record<string, unknown>).estimatedCostMetadata).toMatchObject({
			status: "unavailable",
			unavailableReason: "simulated cost timeout",
		});

		expect(
			runtimeTaskContextQueryRequestSchema.parse({
				taskId: "t1",
				baseRef: "main",
				includeEstimatedCost: true,
				estimatedCostWindowMinutes: 30,
			}),
		).toMatchObject({ includeEstimatedCost: true, estimatedCostWindowMinutes: 30 });
		expect(
			runtimeTaskCardActionReadTaskCardWithBoardColumnRequestSchema.parse({
				taskId: "t1",
				includeEstimatedCost: true,
				estimatedCostWindowMinutes: 15,
			}),
		).toMatchObject({ includeEstimatedCost: true, estimatedCostWindowMinutes: 15 });
		expect(
			runtimeAllProjectsTaskGroupQueryRequestSchema.parse({
				recentDays: 7,
				includeEstimatedCost: true,
				estimatedCostWindowMinutes: 120,
			}),
		).toMatchObject({ includeEstimatedCost: true, estimatedCostWindowMinutes: 120 });
	});
});
