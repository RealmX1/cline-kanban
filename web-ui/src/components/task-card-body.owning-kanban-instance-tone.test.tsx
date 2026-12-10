import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KanbanInstanceDeviceLabelProvider } from "@/components/kanban-instance-device-label";
import { TaskCardBody, type TaskCardBodyRenderRole } from "@/components/task-card-body";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeProjectSummary } from "@/runtime/types";
import type { BoardCard } from "@/types";

vi.mock("@/runtime/local-kanban-instance-identity-query", () => ({
	getCachedLocalKanbanInstanceIdentity: () => null,
	subscribeLocalKanbanInstanceIdentity: () => () => {},
	readLocalKanbanInstanceIdentity: vi.fn(async () => ({
		persistentKanbanInstanceId: "wsbwsbwsbwsb",
		displayName: "ws-b",
	})),
}));

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => undefined,
	useTaskWorkspaceInfoValue: () => null,
}));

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
});
