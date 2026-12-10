import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { KanbanInstanceDeviceLabelProvider } from "@/components/kanban-instance-device-label";
import { ProjectVisualIdentityProvider } from "@/components/project-visual-identity";
import { TaskCardSummaryMetadata } from "@/components/task-card-summary-metadata";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { getTaskWorkspaceInfo, setTaskWorkspaceInfo, toTaskWorkspaceSnapshot } from "@/stores/workspace-metadata-store";
import type { ReviewTaskWorkspaceSnapshot } from "@/types";

vi.mock("@/runtime/local-kanban-instance-identity-query", () => ({
	getCachedLocalKanbanInstanceIdentity: () => null,
	subscribeLocalKanbanInstanceIdentity: () => () => {},
	readLocalKanbanInstanceIdentity: vi.fn(async () => ({
		persistentKanbanInstanceId: "wsbwsbwsbwsb",
		displayName: "ws-b",
	})),
}));

function createSnapshot(overrides: Partial<ReviewTaskWorkspaceSnapshot> = {}): ReviewTaskWorkspaceSnapshot {
	return {
		taskId: "summary-task",
		path: "/isolated/summary-task",
		branch: "task/summary",
		isDetached: false,
		headCommit: "abc12345",
		baseCommit: "def67890",
		commitsAheadOfBaseRef: 0,
		commitsBehindBaseRef: 0,
		taskCommitsIntegratedIntoBaseRef: 0,
		taskCommitIntegrationTrackingStatus: "complete",
		changedFiles: 0,
		additions: 0,
		deletions: 0,
		...overrides,
	};
}

it.each([false, true])("摘要固定六格并按可见字符截断项目名，优先读取正式项目名=%s", async (hasProjectSummary) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const projectName = `${"👩🏽‍💻".repeat(21)}项目`;
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider
						projects={
							hasProjectSummary
								? [
										{
											id: "project-a",
											name: projectName,
											path: "/isolated/directory-fallback",
											availability: { status: "available" },
											taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
											inProgressTaskDetails: [],
											crossProjectTaskSwitcherEntries: [],
										},
									]
								: []
						}
					>
						<TaskCardSummaryMetadata
							workspaceId="project-a"
							projectName={hasProjectSummary ? "directory-fallback" : projectName}
							task={{ id: "summary-task" }}
							snapshot={null}
							showGitMetadata
							timePills={<span>1m</span>}
						/>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		const row = container.querySelector("[data-task-card-secondary-metadata-row]")!;
		expect([...row.children].map((cell) => cell.getAttribute("data-task-card-summary-cell"))).toEqual([
			"project",
			"base_relation",
			"dirty",
			"time",
			"deployment_coverage",
			"committed_diff",
		]);
		const project = container.querySelector("[data-task-card-project-metadata-group]")!;
		expect(project.textContent).toBe(`${"👩🏽‍💻".repeat(20)}…`);
		expect(project.getAttribute("aria-label")).toBe(projectName);
		expect(row.querySelector('[data-task-card-summary-cell="dirty"]')?.textContent).toBe("");
		expect(row.querySelector('[data-task-card-summary-cell="deployment_coverage"]')?.textContent).toContain("?");
		expect(row.querySelector('[data-task-card-summary-cell="committed_diff"]')?.textContent).toContain("—");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("非默认有效 baseRef 在卡面显式显示分支标签，即使 ahead/behind 均为 0 也可见", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={[]}>
						<TaskCardSummaryMetadata
							workspaceId="project-a"
							projectName="project-a"
							task={{ id: "summary-task", baseRef: "feature/payments" }}
							snapshot={createSnapshot({
								effectiveBaseRef: "feature/payments",
								declaredBaseRef: "feature/payments",
								baseRefComparisonTargetKind: "declared_base_ref",
								isEffectiveBaseRefRepositoryDefaultBranch: false,
								commitsAheadOfBaseRef: 0,
								commitsBehindBaseRef: 0,
								taskCommitsIntegratedIntoBaseRef: null,
								taskCommitIntegrationTrackingStatus: undefined,
							})}
							showGitMetadata
							timePills={<span>1m</span>}
						/>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		const badge = container.querySelector("[data-task-card-non-default-base-ref]");
		expect(badge?.textContent).toBe("feature/payments");
		const group = container.querySelector("[data-cross-project-task-switcher-row-worktree-git-metadata]");
		expect(group?.getAttribute("aria-label")).toBe("Up to date with feature/payments");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("原 baseRef 已合入默认分支并升格到 main 时：卡面保持紧凑无额外分支标签，并展示相对 main 的 behind/已集成与升格说明", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	try {
		const snapshot = toTaskWorkspaceSnapshot({
			taskId: "ad16b",
			path: "/isolated/ad16b",
			exists: true,
			baseRef: "task/b9965-cross-instance-unified-board",
			baseCommit: "d65490e8",
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 6,
			branch: "task/ad16b-cross-instance-task-claim",
			isDetached: false,
			headCommit: "d65490e8",
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			stateVersion: 1,
			workspaceGitStatus: {
				baseRef: "main",
				declaredBaseRef: "task/b9965-cross-instance-unified-board",
				baseRefComparisonTargetKind: "promoted_to_repository_default_branch",
				isEffectiveBaseRefRepositoryDefaultBranch: true,
				commitsAheadOfBaseRef: 0,
				commitsBehindBaseRef: 6,
				taskCommitsIntegratedIntoBaseRef: 7,
				taskCommitIntegrationTrackingStatus: "complete",
				observationSource: "live_worktree",
				observedAt: 1,
			},
		});
		// metadata.baseRef 保持卡片声明值，确保按 card.baseRef 查询工作树信息仍命中
		setTaskWorkspaceInfo({
			taskId: "ad16b",
			path: "/isolated/ad16b",
			exists: true,
			baseRef: "task/b9965-cross-instance-unified-board",
			branch: "task/ad16b-cross-instance-task-claim",
			isDetached: false,
			headCommit: "d65490e8",
		});
		expect(getTaskWorkspaceInfo("ad16b", "task/b9965-cross-instance-unified-board")?.path).toBe("/isolated/ad16b");

		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={[]}>
						<TaskCardSummaryMetadata
							workspaceId="project-a"
							projectName="project-a"
							task={{ id: "ad16b", baseRef: "task/b9965-cross-instance-unified-board" }}
							snapshot={snapshot}
							showGitMetadata
							timePills={<span>1m</span>}
						/>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		expect(container.querySelector("[data-task-card-non-default-base-ref]")).toBeNull();
		const group = container.querySelector("[data-cross-project-task-switcher-row-worktree-git-metadata]");
		expect(group?.getAttribute("aria-label")).toBe(
			"6 commits behind main · 7 commits from this task integrated into main · Base ref task/b9965-cross-instance-unified-board merged into main",
		);
		expect(group?.textContent).toContain("6");
		expect(group?.textContent).toContain("7");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("非默认有效 baseRef 在 ahead/behind 为 null 时不误报 Up to date；已删旧分支回落文案如实说明不再存在", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={[]}>
						<TaskCardSummaryMetadata
							workspaceId="project-a"
							projectName="project-a"
							task={{ id: "summary-null", baseRef: "feature/payments" }}
							snapshot={createSnapshot({
								effectiveBaseRef: "feature/payments",
								declaredBaseRef: "feature/payments",
								baseRefComparisonTargetKind: "declared_base_ref",
								isEffectiveBaseRefRepositoryDefaultBranch: false,
								commitsAheadOfBaseRef: null,
								commitsBehindBaseRef: null,
								taskCommitsIntegratedIntoBaseRef: null,
								taskCommitIntegrationTrackingStatus: undefined,
							})}
							showGitMetadata
							timePills={<span>1m</span>}
						/>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		const nullGroup = container.querySelector("[data-cross-project-task-switcher-row-worktree-git-metadata]");
		expect(nullGroup?.getAttribute("aria-label")).toBe("Comparing against feature/payments");
		expect(container.querySelector("[data-task-card-non-default-base-ref]")?.textContent).toBe("feature/payments");

		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={[]}>
						<TaskCardSummaryMetadata
							workspaceId="project-a"
							projectName="project-a"
							task={{ id: "summary-missing", baseRef: "task/deleted-base" }}
							snapshot={createSnapshot({
								effectiveBaseRef: "main",
								declaredBaseRef: "task/deleted-base",
								baseRefComparisonTargetKind:
									"fallback_to_repository_default_branch_after_declared_base_ref_missing",
								isEffectiveBaseRefRepositoryDefaultBranch: true,
								commitsAheadOfBaseRef: 0,
								commitsBehindBaseRef: 2,
								taskCommitsIntegratedIntoBaseRef: 1,
								taskCommitIntegrationTrackingStatus: "complete",
							})}
							showGitMetadata
							timePills={<span>1m</span>}
						/>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		const missingGroup = container.querySelector("[data-cross-project-task-switcher-row-worktree-git-metadata]");
		expect(missingGroup?.getAttribute("aria-label")).toBe(
			"2 commits behind main · 1 commit from this task integrated into main · Base ref task/deleted-base no longer exists; comparing against main",
		);
		expect(container.querySelector("[data-task-card-non-default-base-ref]")).toBeNull();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("有其他设备的项目时，本机与 M2 上同号的卡各自标出所属设备，只在本机的项目也标「本机」；没有远端项目时都不标", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const base = {
		path: "/repos/cline-kanban",
		availability: { status: "available" as const },
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
	};
	const projects: RuntimeProjectSummary[] = [
		{
			...base,
			id: "cline-kanban",
			name: "cline-kanban",
			gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
		},
		{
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
		},
		{
			...base,
			id: "notes",
			name: "notes",
			path: "/repos/notes",
			gitRemoteOriginUrl: "https://github.com/example/notes",
		},
	];
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={projects}>
						<KanbanInstanceDeviceLabelProvider projects={projects}>
							{projects.map((project) => (
								<div key={project.id} data-card-of={project.id}>
									<TaskCardSummaryMetadata
										workspaceId={project.id}
										task={{ id: "abcde" }}
										snapshot={null}
										showGitMetadata={false}
										timePills={<span>1m</span>}
									/>
								</div>
							))}
						</KanbanInstanceDeviceLabelProvider>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		const chipOf = (workspaceId: string) =>
			container.querySelector(`[data-card-of="${workspaceId}"] [data-owning-kanban-instance-device]`);
		expect(chipOf("cline-kanban")?.getAttribute("data-owning-kanban-instance-device")).toBe("local");
		expect(chipOf("cline-kanban")?.textContent).toBe("本机 · ws-b");
		expect(chipOf("m2m2m2m2m2m2~cline-kanban")?.getAttribute("data-owning-kanban-instance-device")).toBe("peer");
		expect(chipOf("m2m2m2m2m2m2~cline-kanban")?.textContent).toBe("M2");
		expect(chipOf("notes")?.textContent).toBe("本机 · ws-b");
		// 从没配对过其他设备：项目列表里只有本机项目，卡上不加设备标识。
		const localOnlyProjects = projects.filter((project) => !project.owningPeerKanbanInstance);
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={localOnlyProjects}>
						<KanbanInstanceDeviceLabelProvider projects={localOnlyProjects}>
							{localOnlyProjects.map((project) => (
								<div key={project.id} data-card-of={project.id}>
									<TaskCardSummaryMetadata
										workspaceId={project.id}
										task={{ id: "abcde" }}
										snapshot={null}
										showGitMetadata={false}
										timePills={<span>1m</span>}
									/>
								</div>
							))}
						</KanbanInstanceDeviceLabelProvider>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		expect(chipOf("cline-kanban")).toBeNull();
		expect(chipOf("notes")).toBeNull();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
