import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskLongRunningProgressContent } from "@/components/detail-panels/task-long-running-progress-content";
import { TaskLongRunningProgressPanel } from "@/components/detail-panels/task-long-running-progress-panel";
import {
	consumePendingOpenTaskProgressWorkbenchIntent,
	OPEN_TASK_PROGRESS_WORKBENCH_EVENT,
	TaskLongRunningProgressPreviewButton,
} from "@/components/task-long-running-progress-preview-button";
import type { RuntimeTaskLongRunningProgressSnapshotResponse } from "@/runtime/types";

const fetchSnapshotMock = vi.fn();
const mutateObjectivesMock = vi.fn();

vi.mock("@/runtime/task-long-running-progress-query", async () => {
	const actual = await vi.importActual<typeof import("@/runtime/task-long-running-progress-query")>(
		"@/runtime/task-long-running-progress-query",
	);
	return {
		...actual,
		fetchTaskLongRunningProgressSnapshot: (...args: unknown[]) => fetchSnapshotMock(...args),
		mutateTaskDeliveryObjectives: (...args: unknown[]) => mutateObjectivesMock(...args),
	};
});

function makeSnapshot(
	overrides: Partial<RuntimeTaskLongRunningProgressSnapshotResponse> = {},
): RuntimeTaskLongRunningProgressSnapshotResponse {
	return {
		ok: true,
		taskId: "ca6d3",
		workspaceId: "cline-kanban",
		taskTitle: "[FEAT,UI]长程任务进度界面",
		taskDescription: "区分计划、进度与实测结果",
		taskColumn: "in_progress",
		taskIncarnationCreatedAtEpochMs: 1000,
		taskCardUpdatedAt: 50_000,
		observedAtEpochMs: 60_000,
		freshness: { status: "live", reason: null, snapshotObservedAtEpochMs: 60_000 },
		handoverAndRecovery: {
			isHandoverInProgress: false,
			handoverNote: "主会话已完成交接；旧原生计划已归档，跨轮目标与实测证据继续延续。",
			isPersistenceRecoveryActive: false,
			persistenceRecoveryNote: null,
			peerOwnershipTransferNote: null,
			hasUnprovenSupervisorRecovery: false,
		},
		liveStatus: {
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
			agentId: "codex",
			sessionTransport: "pty_terminal",
			startedAtEpochMs: 10_000,
			lastRealProgressAtEpochMs: 55_000,
			lastHeartbeatAtEpochMs: 59_000,
			waitingOn: "M4 发布锁释放",
			blockingReason: "端口 3484 被旧构建占用",
			blockingSeverity: "blocked",
			retrySummary: "恢复重试 1/3",
			nextStep: "锁释放后自动继续部署",
		},
		nativePlan: {
			protocolSupport: "protocol_unsupported",
			protocolLabel: "Codex 计划协议",
			unsupportedReason: "当前通道未提供结构化原生计划。",
			isHistorical: true,
			staleReason: "新用户输入前的历史计划（已失效）",
			observedAtEpochMs: 30_000,
			entries: [],
		},
		turnProgress: {
			currentTurnStartedAtEpochMs: 40_000,
			currentTurnEntries: [
				{
					progressEntryId: "cur-1",
					progressText: "本轮已完成后端聚合接口",
					outcome: "completed",
					recordedAt: 45_000,
					updatedAt: 50_000,
					isHistorical: false,
				},
			],
			earlierEntries: [
				{
					progressEntryId: "old-1",
					progressText: "早先完成历史调研",
					outcome: "completed",
					recordedAt: 15_000,
					updatedAt: 20_000,
					isHistorical: false,
				},
			],
			legacyFallbackGoal: null,
		},
		deliveryObjectivePhases: [
			{
				phaseId: "phase-1",
				title: "阶段一：基础准备",
				status: "archived",
				summary: "已收口归档",
				objectives: [
					{
						objectiveId: "p1-1",
						title: "归档旧目标",
						status: "achieved",
						writerRole: "orchestrator",
						createdAt: 10_000,
						updatedAt: 15_000,
					},
				],
				createdAt: 10_000,
				updatedAt: 15_000,
				archivedAt: 16_000,
			},
			{
				phaseId: "phase-2",
				title: "阶段二：三机部署",
				status: "active",
				objectives: [
					{
						objectiveId: "p2-1",
						title: "部署 M4 与 WSA",
						status: "blocked",
						statusExplanation: "等待 M4 锁",
						targetDeviceLabel: "M4 Mac Mini",
						writerRole: "orchestrator",
						createdAt: 20_000,
						updatedAt: 50_000,
					},
				],
				createdAt: 20_000,
				updatedAt: 50_000,
				archivedAt: null,
			},
		],
		backgroundExecutions: [
			{
				executionId: "11111111-1111-4111-8111-111111111111",
				label: "本地重部署自动执行",
				targetDeviceLabel: "M4 Mac Mini",
				launchState: "running",
				businessDisposition: "machine_evidence_pending",
				stage: null,
				versionOrSummary: "校验:passed",
				startedAtEpochMs: 12_000,
				lastProgressAtEpochMs: null,
				updatedAtEpochMs: 58_000,
				waitingOn: "M4 锁释放",
				blockingReason: "端口 3484 占用",
				nextStep: null,
				retry: {
					attemptsUsed: 1,
					maxAttempts: 3,
					nextRetryAtEpochMs: 90_000,
					observationStatus: "unknown",
					recoveryAction: "resume_same_run",
				},
				resultDelivery: null,
				revokedAtEpochMs: null,
				unprovenSupervisorRecovery: null,
				evidenceLinks: [
					{
						label: "结果文件",
						kind: "command_execution",
						target: "/tmp/result.json",
						readability: "missing",
					},
				],
				unknownFields: ["stage", "lastProgressAt", "nextStep"],
			},
		],
		parallelDevices: [
			{
				deviceKey: "d-m2",
				deviceLabel: "M2-Max MBP",
				sourceKind: "command_execution",
				status: "completed",
				stage: "已登记 0.1.68",
				versionOrSummary: "6237dbfe",
				lastProgressAtEpochMs: 50_000,
				waitingOrBlockingReason: null,
				retrySummary: null,
			},
			{
				deviceKey: "d-wsa",
				deviceLabel: "WSA",
				sourceKind: "peer_related_task",
				status: "offline",
				stage: "任务 18b0a",
				versionOrSummary: "列位置未知",
				lastProgressAtEpochMs: null,
				waitingOrBlockingReason: "对端实例离线或未同步详细状态（未知）",
				retrySummary: null,
				relatedTaskRef: {
					workspaceId: "0wooj2qgl094~cline-kanban",
					taskId: "18b0a",
					taskIncarnationCreatedAtEpochMs: 2000,
					instanceDisplayName: "WSA",
					column: null,
				},
			},
		],
		verifiedEvidence: {
			pdvItems: [
				{
					definitionId: "pdv-1",
					title: "验证首屏交互",
					kind: "automated_script",
					verified: false,
					verifiedAtIso: null,
					runStatus: "failed",
					exitCode: 1,
					finishedAtIso: "2026-12-16T10:00:00Z",
					outputExcerpt: "AssertionError: expected button",
				},
			],
			externalWorkflow: null,
			visualizations: [{ artifactId: "v1", title: "三机部署总览", version: 2, publishedAtEpochMs: 48_000 }],
			findingsSummary: {
				totalCount: 1,
				acceptedCount: 1,
				pendingCount: 0,
				recentItems: [{ findingId: "f1", title: "锁争用根因", status: "active", provenanceCount: 2 }],
			},
			executionEvidenceLinks: [],
		},
		digest: {
			t: 1,
			a: 0,
			o: 0,
			b: 1,
			ar: 1,
			bg: 1,
			dv: 2,
			s: "blocked",
			h: "阻塞：端口 3484 占用",
			lp: 55_000,
			u: true,
		},
		...overrides,
	};
}

describe("TaskLongRunningProgressPreviewButton, Panel & Content", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		vi.useFakeTimers();
		fetchSnapshotMock.mockReset();
		mutateObjectivesMock.mockReset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.useRealTimers();
	});

	it("opens right-side progress preview on 250ms hover, renders 4 sections + edge states, and records pending workbench open intent", async () => {
		fetchSnapshotMock.mockResolvedValue(makeSnapshot());
		const receivedEvents: CustomEvent[] = [];
		const listener = (event: Event) => receivedEvents.push(event as CustomEvent);
		window.addEventListener(OPEN_TASK_PROGRESS_WORKBENCH_EVENT, listener);

		try {
			await act(async () => {
				root.render(
					<TaskLongRunningProgressPreviewButton
						workspaceId="cline-kanban"
						taskId="ca6d3"
						taskIncarnationCreatedAtEpochMs={1000}
						taskCardUpdatedAt={50_000}
						progressDigest={makeSnapshot().digest}
						canMutateObjectives
					/>,
				);
			});

			const trigger = container.querySelector<HTMLButtonElement>("[data-task-progress-preview-button]");
			expect(trigger).not.toBeNull();
			expect(trigger?.textContent).toContain("进度 0/1");

			await act(async () => {
				trigger?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
				vi.advanceTimersByTime(260);
				await Promise.resolve();
			});

			const dialog = document.body.querySelector("[data-task-progress-preview-dialog]");
			expect(dialog).not.toBeNull();
			expect(fetchSnapshotMock).toHaveBeenCalledTimes(1);

			const text = dialog?.textContent ?? "";
			expect(text).toContain("M2-Max MBP");
			expect(text).toContain("WSA");
			expect(text).toContain("离线/未知");
			expect(text).toContain("已折叠归档");
			expect(text).toContain("声明态 · 不代表已验收");
			expect(text).toContain("阶段：未知");
			expect(text).toContain("历史快照（已失效）");
			expect(text).toContain("当前通道未提供结构化原生计划");
			expect(text).toContain("交接：主会话已完成交接");
			expect(text).toContain("验证首屏交互");
			expect(text).toContain("exit 1");
			expect(text).not.toContain("归档旧目标");

			const openWbButton = [...(dialog?.querySelectorAll("button") ?? [])].find((btn) =>
				btn.textContent?.includes("在工作台固定"),
			);
			expect(openWbButton).toBeDefined();
			await act(async () => {
				openWbButton?.click();
			});
			expect(receivedEvents).toHaveLength(1);
			// 跨未挂载详情页的待消费意图可被后续挂载的详情页正确消费
			expect(consumePendingOpenTaskProgressWorkbenchIntent({ workspaceId: "cline-kanban", taskId: "ca6d3" })).toBe(
				true,
			);
			expect(consumePendingOpenTaskProgressWorkbenchIntent({ workspaceId: "cline-kanban", taskId: "ca6d3" })).toBe(
				false,
			);
		} finally {
			window.removeEventListener(OPEN_TASK_PROGRESS_WORKBENCH_EVENT, listener);
		}
	});

	it("does NOT fetch when workbench progress panel is hidden (isVisible=false), and fetches once shown", async () => {
		fetchSnapshotMock.mockResolvedValue(makeSnapshot());
		await act(async () => {
			root.render(
				<TaskLongRunningProgressPanel
					workspaceId="cline-kanban"
					taskId="ca6d3"
					taskIncarnationCreatedAtEpochMs={1000}
					taskCardUpdatedAt={50_000}
					surface="workbench"
					isVisible={false}
					canMutateObjectives
					refreshSignal="100:50000"
				/>,
			);
		});
		expect(fetchSnapshotMock).not.toHaveBeenCalled();

		// 隐藏态下 refreshSignal 变化也不得触发后台请求
		await act(async () => {
			root.render(
				<TaskLongRunningProgressPanel
					workspaceId="cline-kanban"
					taskId="ca6d3"
					taskIncarnationCreatedAtEpochMs={1000}
					taskCardUpdatedAt={50_000}
					surface="workbench"
					isVisible={false}
					canMutateObjectives
					refreshSignal="200:50000"
				/>,
			);
			vi.advanceTimersByTime(1000);
		});
		expect(fetchSnapshotMock).not.toHaveBeenCalled();

		// 切为可见后立即按需拉取一次
		await act(async () => {
			root.render(
				<TaskLongRunningProgressPanel
					workspaceId="cline-kanban"
					taskId="ca6d3"
					taskIncarnationCreatedAtEpochMs={1000}
					taskCardUpdatedAt={50_000}
					surface="workbench"
					isVisible
					canMutateObjectives
					refreshSignal="200:50000"
				/>,
			);
			await Promise.resolve();
		});
		expect(fetchSnapshotMock).toHaveBeenCalledTimes(1);
	});

	it("单机任务优先列出当前等待，已取消和其他历史记录默认折叠", () => {
		const base = makeSnapshot().backgroundExecutions[0];
		if (!base) throw new Error("缺少后台命令样例");
		const snapshot = makeSnapshot({
			parallelDevices: [],
			backgroundExecutions: Array.from({ length: 8 }, (_, index) => ({
				...base,
				executionId: String(index),
				label: `验证 ${index}`,
				targetDeviceLabel: null,
				businessDisposition: index === 7 ? "cancelled" : "agent_review_ready",
				activity: index < 3 ? "waiting_for_result" : "history",
				blockingReason: null,
				waitingOn: null,
				resultDelivery: {
					stage: "final_agent_review",
					state: "submission_unknown",
					awaitingTransportReceipt: false,
					attemptCount: 1,
				},
			})),
		});
		act(() =>
			root.render(
				<TaskLongRunningProgressContent
					snapshot={snapshot}
					loading={false}
					refreshing={false}
					errorKind={null}
					errorMessage={null}
					staleAfterRefreshError={false}
					surface="card_popover"
					onRefresh={() => {}}
				/>,
			),
		);
		const section = container.querySelector('[data-progress-section="background-and-devices"]');
		expect(section?.querySelector("[data-parallel-devices-matrix]")).toBeNull();
		expect(section?.textContent).toContain("3 项等待结果接续");
		expect(section?.textContent).toContain("接收未确认");
		expect(section?.textContent).not.toContain("执行中");
		const history = section?.querySelector("details");
		expect(history?.open).toBe(false);
		expect(history?.querySelectorAll("[data-background-execution-id]")).toHaveLength(5);
		expect(history?.textContent).toContain("已取消");
		expect(history?.textContent).not.toContain("受阻");
	});

	it("renders explicit peer protocol incompatible and mobile stacked layouts", async () => {
		await act(async () => {
			root.render(
				<TaskLongRunningProgressContent
					snapshot={null}
					loading={false}
					refreshing={false}
					errorKind="peer_protocol_incompatible"
					errorMessage="对端实例协议版本不支持完整长程进度快照"
					staleAfterRefreshError={false}
					surface="mobile_tab"
					onRefresh={() => {}}
				/>,
			);
		});
		expect(container.textContent).toContain("对端协议不支持完整进度快照");

		await act(async () => {
			root.render(
				<TaskLongRunningProgressContent
					snapshot={makeSnapshot()}
					loading={false}
					refreshing={false}
					errorKind={null}
					errorMessage="网络抖动"
					staleAfterRefreshError
					surface="mobile_tab"
					onRefresh={() => {}}
				/>,
			);
		});
		expect(container.textContent).toContain("刷新失败，以下内容可能已陈旧");
		const matrix = container.querySelector("[data-parallel-devices-matrix]");
		expect(matrix?.className).toContain("grid-cols-1");
		expect(matrix?.className).not.toContain("sm:grid-cols-2");
	});
});
