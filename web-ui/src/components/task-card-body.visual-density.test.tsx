import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskCardBody } from "@/components/task-card-body";
import {
	type TaskCardBodyVisualDensity,
	TaskCardBodyVisualDensityProvider,
} from "@/components/task-card-body-visual-density-context";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardCard, BoardColumnId } from "@/types";

// 两种视觉密度只改排版、不改内容：Focus View 左栏的紧凑行必须与主看板卡片显示同一组信息项。

const workspaceSnapshotMock = vi.hoisted(() => vi.fn());

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: workspaceSnapshotMock,
	useTaskWorkspaceInfoValue: () => null,
}));

const NOW = Date.now();

function createCard(overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id: "task-1",
		title: "Fix cache anchor for restored sessions",
		prompt: "Fix cache anchor",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: NOW - 3 * 24 * 60 * 60_000,
		updatedAt: NOW,
		agentId: "claude",
		pinnedToTaskPinboardAt: NOW - 60_000,
		...overrides,
	};
}

function createSummary(): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: "/isolated/task-1",
		pid: 1,
		startedAt: NOW - 60 * 60_000,
		updatedAt: NOW,
		lastOutputAt: NOW - 12 * 60_000,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: NOW - 12 * 60_000,
		latestHookActivity: null,
		lastAgentConversationUserHandoffObservation: {
			observedAtMs: NOW - 12 * 60_000,
			signalConfidence: "harness_turn_complete",
			turnSequence: 3,
		},
		lastConversationProgressObservation: {
			observedAtMs: NOW - 12 * 60_000,
			evidenceKind: "agent_lifecycle_hook_event",
		},
		awaitingDispatchedBackgroundWork: null,
	};
}

let container: HTMLDivElement;
let root: Root;

function renderWithDensity(
	visualDensity: TaskCardBodyVisualDensity,
	columnId: BoardColumnId = "review",
): HTMLDivElement {
	act(() =>
		root.render(
			<TaskCardBodyVisualDensityProvider value={visualDensity}>
				<TaskCardBody
					renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
					card={createCard()}
					columnId={columnId}
					sessionSummary={createSummary()}
					onUnpinFromTaskPinboard={() => {}}
				/>
			</TaskCardBodyVisualDensityProvider>,
		),
	);
	return container;
}

// 两种密度都必须出现的信息项（按 data 属性 / 可见文本识别）。
function collectInformationItemsShown(host: HTMLElement): string[] {
	const shown: string[] = [];
	if (host.querySelector("[data-agent-badge]")) shown.push("agent");
	if (host.querySelector("[data-task-created-at-pill]")) shown.push("created-at-pill");
	if (host.querySelector("[data-agent-response-generation-stopped-pill]")) shown.push("stopped-pill");
	if (host.querySelector("[data-last-conversation-progress-pill]")) shown.push("progress-pill");
	if (host.querySelector("[data-task-card-corner-status-indicator=pinned]")) shown.push("pinned-marker");
	if (host.querySelector("[data-task-directory]")) shown.push("directory");
	if (host.textContent?.includes("Fix cache anchor for restored sessions")) shown.push("title");
	return shown.sort();
}

beforeEach(() => {
	workspaceSnapshotMock.mockReturnValue({ path: "/isolated/task-1", changedFiles: 3, additions: 12, deletions: 4 });
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	const baseRoot = createRoot(container);
	root = {
		render: (children: ReactNode) => baseRoot.render(<TooltipProvider>{children}</TooltipProvider>),
		unmount: () => baseRoot.unmount(),
	} as Root;
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe("TaskCardBody 的视觉密度", () => {
	it.each([
		"focused_task_card_copy_in_mobile_detail_header",
		"task_card_copy_in_related_task_preview",
		"task_card_copy_in_post_deploy_verification_panel_entry",
	] as const)("%s：没有列表条目时也按同一主会话识别已回收，保留真实输出并移除红色错误占位", (renderRole) => {
		const at = Date.parse("2026-11-05T03:00:00Z");
		const summary: RuntimeTaskSessionSummary = {
			...createSummary(),
			sessionTransport: "pty_terminal",
			runtimeSessionIncarnationId: "proc-a",
			agentResponseGenerationTurnSequence: 3,
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "error",
			reviewReason: "error",
			pid: null,
			exitCode: 143,
			startedAt: at - 1000,
			lastAgentConversationUserHandoffObservation: {
				turnSequence: 3,
				observedAtMs: at,
				signalConfidence: "harness_turn_complete",
			},
			currentAgentProcessUserTurnIdleRetentionStarted: {
				turnSequence: 3,
				stoppedAt: at,
				signalConfidence: "harness_turn_complete",
			},
			agentSessionRuntimeReclamationOutcome: {
				sessionTransport: "pty_terminal",
				runtimeSessionIncarnationId: "proc-a",
				reclamationTrigger: "response_generation_grace_period_expired",
				attemptedAt: at + 300_000,
				completedAt: at + 301_000,
				rootProcessExitConfirmed: true,
				descendantProcessesExitConfirmed: true,
				survivingDescendantPids: [],
				usedForcefulEscalation: false,
				releasedResources: ["pty"],
				failureReason: null,
				nextRetryAt: null,
			},
		};
		const show = (sessionSummary: RuntimeTaskSessionSummary) =>
			act(() =>
				root.render(
					<TaskCardBody
						renderRole={renderRole}
						card={createCard({ createdAt: at - 5000 })}
						columnId="review"
						taskCardWorkspaceIdForCrossProjectGitMetadataPolling="project-a"
						sessionSummary={sessionSummary}
					/>,
				),
			);
		show(summary);
		expect(container.querySelector("[data-task-card-idle-reclaimed-notice]")?.textContent).toBe("已回收");
		expect(container.querySelector("[data-task-card-interrupted-notice]")).toBeNull();
		expect(container.textContent).not.toContain("Encountered an error");
		show({
			...summary,
			latestHookActivity: {
				activityText: null,
				finalMessage: "本轮已交付",
				toolName: null,
				toolInputSummary: null,
				hookEventName: "stop",
				notificationType: null,
				source: "claude",
			},
		});
		expect(container.querySelector("[data-task-card-session-activity]")?.textContent).toContain("本轮已交付");
		expect(container.querySelector("[data-task-card-session-activity] span")?.getAttribute("title")).toBe("已回收");
	});

	it("无 hook 文本时保留 Cursor 原生会话未建立提示", () => {
		act(() =>
			root.render(
				<TaskCardBody
					renderRole="focused_task_card_copy_in_mobile_detail_header"
					card={createCard({ agentId: "cursor" })}
					columnId="in_progress"
					taskCardWorkspaceIdForCrossProjectGitMetadataPolling="project-a"
					sessionSummary={{
						...createSummary(),
						agentId: "cursor",
						turnOwner: "user",
						liveness: "exited",
						userTurnKind: "error",
						reviewReason: "error",
						pid: null,
						exitCode: 1,
						agentNativeConversationPersistenceObservation: {
							persistenceStatus: "conversation_never_established_in_agent_native_store",
							nativeSessionId: null,
							workingDirectoryPath: "/isolated/task-1",
							suspectedBlockingCause: null,
							observedAt: NOW,
						},
					}}
				/>,
			),
		);
		expect(container.querySelector("[data-task-card-interrupted-notice]")?.textContent).toBe("异常退出 · 1");
		expect(container.textContent).toContain("对话从未建立，无法续跑");
	});

	it.each(["standard_bordered_task_card", "compact_row_in_focus_view_left_column"] as const)(
		"%s：元信息在标题之前，接受提示独立于时间药丸",
		(visualDensity) => {
			act(() =>
				root.render(
					<TaskCardBodyVisualDensityProvider value={visualDensity}>
						<TaskCardBody
							renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
							card={createCard()}
							columnId="review"
							sessionSummary={{
								...createSummary(),
								agentConversationPromptSubmissionAcceptance: {
									status: "pending",
									attemptedAtMs: NOW,
									submissionId: "pending-input",
									runtimeSessionIncarnationId: "test-generation",
								},
							}}
						/>
					</TaskCardBodyVisualDensityProvider>,
				),
			);
			const metadata = container.querySelector("[data-task-card-secondary-metadata-row]")!;
			const title = container.querySelector("[data-task-card-title]")!;
			const notices = container.querySelector("[data-task-card-status-notices]")!;
			expect(metadata).not.toBeNull();
			expect(metadata.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
			expect(metadata.querySelector('[role="status"]')).toBeNull();
			expect(notices?.querySelector('[role="status"]')).not.toBeNull();
		},
	);
	it.each(["standard_bordered_task_card", "compact_row_in_focus_view_left_column"] as const)(
		"%s：Kimi 活体中断显示可继续输入，保持实心存活状态点",
		(visualDensity) => {
			const summary: RuntimeTaskSessionSummary = {
				...createSummary(),
				agentId: "kimi",
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "interrupted",
				reviewReason: "interrupted",
				latestHookActivity: {
					activityText: "Resumed after user input",
					toolName: null,
					toolInputSummary: null,
					finalMessage: null,
					hookEventName: "UserPromptSubmit",
					notificationType: null,
					source: "kimi",
				},
			};
			act(() => {
				root.render(
					<TaskCardBodyVisualDensityProvider value={visualDensity}>
						<TaskCardBody
							renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
							card={createCard({ agentId: "kimi" })}
							columnId="review"
							sessionSummary={summary}
						/>
					</TaskCardBodyVisualDensityProvider>,
				);
			});

			expect(container.textContent).toContain("已中断，可继续输入");
			expect(container.textContent).not.toContain("Agent 回合进行中");
			expect(container.textContent).not.toContain("Waiting for review");
			const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
			expect(dot).not.toBeNull();
			expect(dot?.style.backgroundColor).not.toBe("transparent");
			expect(dot?.style.border).toBe("");
			expect(dot?.getAttribute("title")).toBeNull();
		},
	);

	it.each([
		{ dirty: false, committed: false },
		{ dirty: true, committed: false },
		{ dirty: false, committed: true },
		{ dirty: true, committed: true },
	])("dirty=$dirty、已提交=$committed：在固定摘要单元格内分别隐藏零值", ({ dirty, committed }) => {
		workspaceSnapshotMock.mockReturnValue({
			path: "/isolated/task-1",
			changedFiles: dirty ? 3 : 0,
			additions: dirty ? 12 : 0,
			deletions: dirty ? 4 : 0,
			taskRetainedCommittedLineChangeSummary: {
				status: "complete",
				commitCount: 2,
				additions: committed ? 10 : 0,
				deletions: committed ? 10 : 0,
				historyVersion: "retained",
				unavailableReason: null,
			},
		});
		for (const density of ["standard_bordered_task_card", "compact_row_in_focus_view_left_column"] as const) {
			const host = renderWithDensity(density);
			const dirtyCell = host.querySelector('[data-task-card-summary-cell="dirty"]');
			const committedCell = host.querySelector('[data-task-card-summary-cell="committed_diff"]');
			expect(host.querySelectorAll("[data-task-card-summary-cell]")).toHaveLength(6);
			expect(dirtyCell?.textContent).toBe(dirty ? "(3 files +12 -4)" : "");
			expect(committedCell?.textContent).toBe(committed ? "+10 −10" : "");
		}
	});

	it("提交归属不完整时合入数、部署覆盖和累计均显示问号，保留已知领先数量", () => {
		workspaceSnapshotMock.mockReturnValue({
			path: "/isolated/task-1",
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			commitsAheadOfBaseRef: 2,
			taskCommitsIntegratedIntoBaseRef: null,
			taskCommitIntegrationTrackingStatus: "task_commit_ownership_history_incomplete",
		});
		const host = renderWithDensity("compact_row_in_focus_view_left_column");
		expect(host.querySelector('[data-task-card-summary-cell="base_relation"]')?.textContent).toContain("2");
		expect(host.querySelector("[data-task-commits-integrated-into-base-ref]")?.textContent).toBe("?");
		expect(host.querySelector('[data-task-card-summary-cell="deployment_coverage"]')?.textContent).toBe("?");
		expect(host.querySelector('[data-task-card-summary-cell="committed_diff"]')?.textContent).toBe("?");
	});

	it.each(["standard_bordered_task_card", "compact_row_in_focus_view_left_column"] as const)(
		"%s：dirty 与已提交行数各自按量级使用 K 缩写",
		(visualDensity) => {
			workspaceSnapshotMock.mockReturnValue({
				path: "/isolated/task-1",
				changedFiles: 3,
				additions: 12_345,
				deletions: 1_234,
				taskRetainedCommittedLineChangeSummary: {
					status: "complete",
					commitCount: 2,
					additions: 1_000,
					deletions: 10_000,
					historyVersion: "retained",
					unavailableReason: null,
				},
			});
			const host = renderWithDensity(visualDensity);
			expect(host.querySelector('[data-task-card-summary-cell="dirty"]')?.textContent).toBe("(3 files +12K -1.2K)");
			expect(host.querySelector('[data-task-card-summary-cell="committed_diff"]')?.textContent).toBe("+1.0K −10K");
		},
	);

	it("干净工作区和 Done 卡保留历史累计，dirty 零值仍隐藏", () => {
		workspaceSnapshotMock.mockReturnValue({
			path: "/isolated/task-1",
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			taskRetainedCommittedLineChangeSummary: {
				status: "complete",
				commitCount: 2,
				additions: 123,
				deletions: 45,
				historyVersion: "retained",
				unavailableReason: null,
			},
		});
		for (const density of ["standard_bordered_task_card", "compact_row_in_focus_view_left_column"] as const) {
			const host = renderWithDensity(density, "trash");
			expect(host.querySelector("[data-task-directory]")?.textContent).toContain("+123 −45");
			expect(host.querySelector("[data-task-directory]")?.textContent).not.toContain("0 files");
		}
	});
	it("紧凑行与标准卡片显示同一组信息项（只改排版不改内容）", () => {
		const standardItems = collectInformationItemsShown(renderWithDensity("standard_bordered_task_card"));
		const compactItems = collectInformationItemsShown(renderWithDensity("compact_row_in_focus_view_left_column"));
		expect(standardItems).toEqual([
			"agent",
			"created-at-pill",
			"directory",
			"pinned-marker",
			"progress-pill",
			"title",
		]);
		expect(compactItems).toEqual(standardItems);
	});

	it("紧凑卡片共享摘要且不显示旧自动操作", () => {
		const host = renderWithDensity("compact_row_in_focus_view_left_column");
		expect(host.querySelector(".-left-2")).toBeNull();
		expect(host.querySelector(".kb-board-card-surface")?.className).not.toContain("border-border-bright");
		const metadataRow = host.querySelector("[data-task-card-compact-metadata-row]");
		expect(metadataRow?.querySelector("[data-task-created-at-pill]")?.textContent).toBe("3.0d");
		expect(metadataRow?.querySelector("[data-agent-response-generation-stopped-pill]")).toBeNull();
		expect(metadataRow?.querySelector("[data-last-conversation-progress-pill]")).not.toBeNull();
		expect(metadataRow?.querySelector("[data-task-card-corner-status-indicator=pinned]")).toBeNull();
		expect(
			host.querySelector("[data-task-card-corner-status-indicator=pinned]")?.getAttribute("data-task-card-corner"),
		).toBe("topLeft");
		expect(metadataRow?.hasAttribute("data-task-directory")).toBe(true);
		const cancelButton = [...host.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("Cancel"),
		);
		expect(cancelButton).toBeUndefined();
	});

	it("标准卡片复用同一摘要，Agent 图标与标题同排", () => {
		const host = renderWithDensity("standard_bordered_task_card");
		const metadata = host.querySelector("[data-task-card-secondary-metadata-row]")!;
		expect(metadata.querySelector("[data-agent-badge]")).toBeNull();
		expect(metadata.querySelector("[data-task-created-at-pill]")).not.toBeNull();
		expect(
			host
				.querySelector("[data-task-card-title]")
				?.parentElement?.parentElement?.querySelector("[data-agent-badge]"),
		).not.toBeNull();
	});
});
