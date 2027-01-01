import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KanbanInstanceDeviceLabelProvider } from "@/components/kanban-instance-device-label";
import { TaskCardBody, type TaskCardBodyRenderRole } from "@/components/task-card-body";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	applyCrossProjectTaskWorktreeGitMetadataPollResults,
	markCrossProjectTaskWorktreeGitMetadataPollFailed,
	markCrossProjectTaskWorktreeGitMetadataPollStarted,
	resetCrossProjectTaskWorktreeGitMetadataStore,
} from "@/stores/cross-project-task-worktree-git-metadata-store";
import type { BoardCard } from "@/types";

vi.mock("@/runtime/local-kanban-instance-identity-query", () => ({
	getCachedLocalKanbanInstanceIdentity: () => null,
	subscribeLocalKanbanInstanceIdentity: () => () => {},
	readLocalKanbanInstanceIdentity: vi.fn(async () => ({
		persistentKanbanInstanceId: "wsbwsbwsbwsb",
		displayName: "ws-b",
	})),
}));

vi.mock("@/stores/workspace-metadata-store", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/stores/workspace-metadata-store")>();
	return {
		...actual,
		useTaskWorkspaceSnapshotValue: () => undefined,
		useTaskWorkspaceInfoValue: () => null,
	};
});

const base = {
	path: "/repos/cline-kanban",
	availability: { status: "available" as const },
	taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: [],
};
const localKanban: RuntimeProjectSummary = {
	...base,
	id: "cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
};
const m2Kanban: RuntimeProjectSummary = {
	...base,
	id: "m2m2m2m2m2m2~cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
	owningPeerKanbanInstance: {
		persistentKanbanInstanceId: "m2m2m2m2m2m2",
		displayName: "M2",
		reachabilityStatus: "reachable",
		lastSuccessfulReadAtEpochMs: 1,
	},
};

function card(): BoardCard {
	return {
		id: "abcde",
		title: "修复登录跳转",
		prompt: "修复登录跳转",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 2,
	};
}

describe("其他设备的卡：整张卡用虚线外框、底色略暗", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetCrossProjectTaskWorktreeGitMetadataStore();
		vi.unstubAllGlobals();
	});

	async function renderCard(input: {
		projects: RuntimeProjectSummary[];
		workspaceId: string;
		renderRole?: TaskCardBodyRenderRole;
	}): Promise<HTMLElement | null> {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<KanbanInstanceDeviceLabelProvider projects={input.projects}>
						<TaskCardBody
							card={card()}
							columnId="in_progress"
							renderRole={input.renderRole ?? "task_card_copy_in_post_deploy_verification_panel_entry"}
							taskCardOwnedByOtherProjectWorkspaceId={input.workspaceId}
						/>
					</KanbanInstanceDeviceLabelProvider>
				</TooltipProvider>,
			),
		);
		return container.querySelector<HTMLElement>(".kb-board-card-surface");
	}

	const renderRoles: TaskCardBodyRenderRole[] = [
		"task_card_copy_in_post_deploy_verification_panel_entry",
		"focused_task_card_copy_in_cross_project_task_switcher",
		"expanded_card_copy_in_cross_project_task_switcher_row",
	];

	it.each(renderRoles)("%s：远端的卡是虚线，本机的卡保持常态", async (renderRole) => {
		const projects = [localKanban, m2Kanban];
		const remoteSurface = await renderCard({ projects, workspaceId: m2Kanban.id, renderRole });
		expect(remoteSurface?.dataset.taskCardOwningKanbanInstance).toBe("peer");
		expect(remoteSurface?.className).toMatch(/(border|outline)-dashed/);
		expect(remoteSurface?.className).not.toContain("ring-1");

		const localSurface = await renderCard({ projects, workspaceId: localKanban.id, renderRole });
		expect(localSurface?.dataset.taskCardOwningKanbanInstance).toBeUndefined();
		expect(localSurface?.className).not.toMatch(/(border|outline)-dashed/);
	});

	it("All projects 面板悬停展开的远端行副本浮在其他行之上，底色不透明", async () => {
		const projects = [localKanban, m2Kanban];
		const remoteSurface = await renderCard({
			projects,
			workspaceId: m2Kanban.id,
			renderRole: "expanded_card_copy_in_cross_project_task_switcher_row",
		});
		expect(remoteSurface?.className).toContain("bg-surface-1");
		expect(remoteSurface?.className).not.toMatch(/bg-surface-\d\/\d+/);
	});

	it("没有配对过其他设备时不加任何样式", async () => {
		const surface = await renderCard({ projects: [localKanban], workspaceId: localKanban.id });
		expect(surface?.dataset.taskCardOwningKanbanInstance).toBeUndefined();
		expect(surface?.className).toContain("border-border-bright");
		expect(surface?.className).not.toContain("dashed");
	});

	it("远端卡隐藏不兼容的 PDV 跳转按钮，且在只读/断连权限下将贴纸入口切为只读", async () => {
		const readOnlyPeer: RuntimeProjectSummary = {
			...m2Kanban,
			owningPeerKanbanInstance: {
				...m2Kanban.owningPeerKanbanInstance!,
				grantedPermissionLevel: "read",
			},
		};
		const writablePeer: RuntimeProjectSummary = {
			...m2Kanban,
			owningPeerKanbanInstance: {
				...m2Kanban.owningPeerKanbanInstance!,
				grantedPermissionLevel: "operate",
			},
		};

		await renderCard({
			projects: [localKanban, readOnlyPeer],
			workspaceId: readOnlyPeer.id,
			renderRole: "focused_task_card_copy_in_mobile_detail_header",
		});
		expect(container.querySelector('[aria-label*="部署后验证"]')).toBeNull();
		expect(container.querySelector('[aria-label="添加便签"]')).toBeNull();

		await renderCard({
			projects: [localKanban, writablePeer],
			workspaceId: writablePeer.id,
			renderRole: "focused_task_card_copy_in_mobile_detail_header",
		});
		expect(container.querySelector('[aria-label*="部署后验证"]')).toBeNull();
		expect(container.querySelector('[aria-label="添加便签"]')).not.toBeNull();
	});

	it("远端完整卡区分加载中和暂不可用", async () => {
		const tasks = [{ workspaceId: m2Kanban.id, taskId: "abcde" }];
		markCrossProjectTaskWorktreeGitMetadataPollStarted(tasks);
		await renderCard({ projects: [localKanban, m2Kanban], workspaceId: m2Kanban.id });
		expect(container.textContent).toContain("Git 加载中…");
		act(() => markCrossProjectTaskWorktreeGitMetadataPollFailed(tasks));
		expect(container.textContent).toContain("Git 暂不可用");
		expect(container.textContent).not.toContain("Git 加载中…");
	});

	it("远端卡经跨项目轮询 store 读取 Worktree/Git 摘要与 worktreeExists", async () => {
		applyCrossProjectTaskWorktreeGitMetadataPollResults([
			{
				workspaceId: m2Kanban.id,
				taskId: "abcde",
				availability: "available",
				taskIncarnationCreatedAtEpochMs: 1,
				taskWorkspaceMetadata: {
					taskId: "abcde",
					path: "/remote/worktrees/abcde",
					exists: true,
					baseRef: "main",
					baseCommit: null,
					commitsAheadOfBaseRef: 3,
					commitsBehindBaseRef: 0,
					workspaceGitStatus: {
						baseRef: "main",
						commitsAheadOfBaseRef: 3,
						commitsBehindBaseRef: 0,
						taskCommitsIntegratedIntoBaseRef: 0,
						taskCommitIntegrationTrackingStatus: "complete",
						observationSource: "live_worktree",
						observedAt: 5_000,
					},
					branch: null,
					isDetached: true,
					headCommit: "abc",
					changedFiles: 2,
					additions: 11,
					deletions: 4,
					stateVersion: 1,
				},
			},
		]);
		await renderCard({
			projects: [localKanban, m2Kanban],
			workspaceId: m2Kanban.id,
			renderRole: "expanded_card_copy_in_cross_project_task_switcher_row",
		});
		act(() => markCrossProjectTaskWorktreeGitMetadataPollFailed([{ workspaceId: m2Kanban.id, taskId: "abcde" }]));
		expect(container.textContent).toContain("Git 刷新失败，显示上次数据");
		expect(container.querySelector("[data-task-card-base-branch-relation-group]")?.textContent).toContain("3");
		expect(container.querySelector("[data-task-card-line-change-statistics-group]")?.textContent).toContain("+11");
	});
});
