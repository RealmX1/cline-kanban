import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	CrossProjectRecentlyActiveTaskSwitcherHostContextProvider,
	type CrossProjectRecentlyActiveTaskSwitcherHostContextValue,
} from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskCardCornerStatusIndicatorsFromRuntimeState } from "@/components/task-card-corner-status-indicators-from-runtime-state";
import { useViewingSystemModel } from "@/hooks/use-viewing-system-model";
import type { RuntimeNotificationFeedEntry, RuntimeProjectSummary, RuntimeTaskSessionSummary } from "@/runtime/types";

const nowMs = Date.now();
const runningSummary: RuntimeTaskSessionSummary = {
	taskId: "same-id",
	state: "running",
	turnOwner: "agent",
	liveness: "live",
	userTurnKind: null,
	agentId: "codex",
	workspacePath: "/isolated/project-a",
	pid: 1,
	startedAt: nowMs,
	updatedAt: nowMs,
	lastOutputAt: nowMs,
	lastHookAt: null,
	latestHookActivity: null,
	reviewReason: null,
	exitCode: null,
};

function notification(workspaceId: string, visitedAt: number | null): RuntimeNotificationFeedEntry {
	return {
		id: workspaceId,
		workspaceId,
		taskId: "same-id",
		repoName: workspaceId,
		taskTitle: "跨项目同号任务",
		userTurnKind: "review",
		triggeredAt: nowMs,
		visitedAt,
		isDone: false,
	};
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

function NotificationProjectionHost({
	host,
	usesSectionsModel,
	children,
}: {
	host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue;
	usesSectionsModel: boolean;
	children: ReactNode;
}) {
	const model = useViewingSystemModel({
		isActive: true,
		selectedScope: "board_scope_all_projects",
		projects: host.projects,
		notificationLogByWorkspaceId: host.notificationLogByWorkspaceId,
		peerUnreadHandoffTaskIdsByWorkspaceId: host.peerUnreadHandoffTaskIdsByWorkspaceId,
		currentProjectId: host.currentProjectId,
	});
	return (
		<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
			value={{ ...host, viewingSystemModel: usesSectionsModel ? model : undefined }}
		>
			{children}
		</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
	);
}

function renderNotifications(
	projectAVisitedAt: number | null,
	summary: RuntimeTaskSessionSummary,
	usesSectionsModel: boolean,
	projects: RuntimeProjectSummary[] = [],
) {
	const host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue = {
		projects,
		notificationLogByWorkspaceId: {
			"project-a": [notification("project-a", projectAVisitedAt)],
			"project-b": [notification("project-b", null)],
		},
		currentProjectId: "project-a",
		isBoardScopeAllProjectsSelected: false,
		focusedTaskInProject: null,
		onOpenTaskInProject: vi.fn(),
		onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
		onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
		onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
	};
	act(() =>
		root.render(
			<NotificationProjectionHost host={host} usesSectionsModel={usesSectionsModel}>
				<TaskCardCornerStatusIndicatorsFromRuntimeState
					createdAt={nowMs}
					isPinned={false}
					taskId="same-id"
					workspaceId={null}
					columnId="in_progress"
					sessionSummary={summary}
				/>
			</NotificationProjectionHost>,
		),
	);
}

it.each([true, false])("使用通知投影 %s：读完当前项目的通知只撤掉未读角标", (usesSectionsModel) => {
	renderNotifications(null, runningSummary, usesSectionsModel);
	expect(container.querySelectorAll("[data-task-card-corner-status-indicator]")).toHaveLength(2);
	renderNotifications(nowMs, runningSummary, usesSectionsModel);
	expect(container.querySelector('[data-task-card-corner-status-indicator="running"]')).not.toBeNull();
	// 另一个项目仍有同号未读通知，不得污染当前项目。
	expect(container.querySelector('[data-task-card-corner-status-indicator="unread_handoff"]')).toBeNull();
});

it.each([true, false])("使用通知投影 %s：用户接手后移除运行角标，未读通知仍保留", (usesSectionsModel) => {
	renderNotifications(null, runningSummary, usesSectionsModel);
	renderNotifications(
		null,
		{ ...runningSummary, state: "awaiting_review", turnOwner: "user", userTurnKind: "review" },
		usesSectionsModel,
	);
	expect(container.querySelector('[data-task-card-corner-status-indicator="running"]')).toBeNull();
	expect(container.querySelector('[data-task-card-corner-status-indicator="unread_handoff"]')).not.toBeNull();
});

it.each([true, false])(
	"使用通知投影 %s：远端任务通过独立 peerUnreadHandoffTaskIdsByWorkspaceId 显示和熄灭未读红点，不依赖本机 notificationLog",
	(usesSectionsModel) => {
		const remoteWorkspaceId = "aaaaaaaaaaaa~remote-repo";
		const renderPeer = (peerUnreadTaskIds: string[]) => {
			const host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue = {
				projects: [],
				notificationLogByWorkspaceId: {},
				peerUnreadHandoffTaskIdsByWorkspaceId:
					peerUnreadTaskIds.length > 0 ? { [remoteWorkspaceId]: peerUnreadTaskIds } : {},
				currentProjectId: "project-a",
				isBoardScopeAllProjectsSelected: true,
				focusedTaskInProject: null,
				onOpenTaskInProject: vi.fn(),
				onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
				onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
				onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
			};
			act(() =>
				root.render(
					<NotificationProjectionHost host={host} usesSectionsModel={usesSectionsModel}>
						<TaskCardCornerStatusIndicatorsFromRuntimeState
							createdAt={nowMs}
							isPinned={false}
							taskId="remote-task-1"
							workspaceId={remoteWorkspaceId}
							columnId="review"
							sessionSummary={undefined}
						/>
					</NotificationProjectionHost>,
				),
			);
		};

		renderPeer(["remote-task-1"]);
		expect(container.querySelector('[data-task-card-corner-status-indicator="unread_handoff"]')).not.toBeNull();

		renderPeer([]);
		expect(container.querySelector('[data-task-card-corner-status-indicator="unread_handoff"]')).toBeNull();
	},
);

it("静默超过 15 分钟显示橙点，可信有效活动可恢复运行状态", () => {
	const quiet = { ...runningSummary, startedAt: nowMs - 20 * 60_000 };
	renderNotifications(null, quiet, true);
	expect(container.querySelector('[data-task-card-corner-status-indicator="running_quiet"]')).not.toBeNull();
	renderNotifications(
		null,
		{
			...quiet,
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: nowMs,
				evidenceKind: "persisted_agent_transcript",
				activityKind: "agent_output",
			},
		},
		true,
	);
	expect(container.querySelector('[data-task-card-corner-status-indicator="running"]')).not.toBeNull();
});

it.each(["background_execution_running", "waiting_for_machine_evidence", "waiting_for_result_continuation"] as const)(
	"%s：有会话摘要时同代投影中的所属后台等待也排除运行角标，跨项目或代次不串卡",
	(ownedBackgroundWorkWaitingStatus) => {
		const project = (id: string, createdAt: number): RuntimeProjectSummary => ({
			id,
			name: id,
			path: `/isolated/${id}`,
			availability: { status: "available" },
			taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [
				{
					taskId: "same-id",
					title: "等待后台",
					agentId: "codex",
					createdAt,
					columnId: "in_progress",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					lastOutputAt: null,
					lastSubstantiveOutputAt: null,
					isParkedAwaitingDispatchedBackgroundWork: true,
					ownedBackgroundWorkWaitingStatus,
					taskDescriptionLastUpdatedAt: createdAt,
					lastOpenedByUserAt: null,
					pinnedToTaskPinboardAt: null,
					taskPinboardPinReason: null,
				},
			],
		});
		renderNotifications(null, runningSummary, true, [project("project-b", nowMs), project("project-a", nowMs - 1)]);
		expect(container.querySelector('[data-task-card-corner-status-indicator="running"]')).not.toBeNull();
		renderNotifications(null, runningSummary, true, [project("project-a", nowMs)]);
		expect(container.querySelector('[data-task-card-corner-status-indicator="running"]')).toBeNull();
		expect(container.querySelector('[data-task-card-corner-status-indicator="unread_handoff"]')).not.toBeNull();
	},
);
