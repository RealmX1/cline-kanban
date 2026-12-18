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
		expect(row.firstElementChild?.hasAttribute("data-task-card-identity-row")).toBe(true);
		expect(
			[...row.querySelectorAll("[data-task-card-summary-cell]")].map((cell) =>
				cell.getAttribute("data-task-card-summary-cell"),
			),
		).toEqual(["project", "time", "base_relation", "dirty", "deployment_coverage", "committed_diff"]);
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

it.each([
	["main", "main"],
	[`refs/kanban-public-first/${"a".repeat(64)}/origin/main`, "origin/main"],
])("原 baseRef 已合入默认分支并升格到 %s 时，卡面只展示简短引用和升格说明", async (ref, label) => {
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
				baseRef: ref,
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
			`6 commits behind ${label} · 7 commits from this task integrated into ${label} · Base ref task/b9965-cross-instance-unified-board merged into ${label}`,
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
		// 设备徽标位于全宽归属首行内，而不是挤在 project 单元格里面。
		for (const project of projects) {
			const card = container.querySelector(`[data-card-of="${project.id}"]`)!;
			const chip = card.querySelector("[data-owning-kanban-instance-device]");
			const identityRow = card.querySelector("[data-task-card-identity-row]");
			const projectCell = card.querySelector('[data-task-card-summary-cell="project"]');
			expect(identityRow?.contains(chip)).toBe(true);
			expect(projectCell?.contains(chip)).toBe(false);
		}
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

it("开启 Git 元数据时无论第三列是否有统计，始终保留固定三列轨道不塌缩；Backlog 与单遥测行按需合并或折叠", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const zeroCommittedSummary = {
		status: "complete" as const,
		commitCount: 0,
		additions: 0,
		deletions: 0,
		historyVersion: "v1",
		unavailableReason: null,
	};
	const nonZeroCommittedSummary = {
		status: "complete" as const,
		commitCount: 2,
		additions: 12,
		deletions: 3,
		historyVersion: "v1",
		unavailableReason: null,
	};
	const deploymentCoveragePresent = {
		coverageStatus: "some_known_task_commits_in_current_deployment" as const,
		knownTaskCommitCount: 2,
		matchedTaskCommitCountInCurrentDeployment: 1,
		currentDeploymentId: "dep-1",
		currentDeployedSourceCommit: "abcdef123456",
		currentDeploymentRecordedAtIso: "2026-10-23T09:00:00.000Z",
		unavailableReason: null,
		coverageVersion: "v1",
	};
	const deploymentCoverageNone = {
		coverageStatus: "no_known_task_commits" as const,
		knownTaskCommitCount: 0,
		matchedTaskCommitCountInCurrentDeployment: 0,
		currentDeploymentId: "dep-1",
		currentDeployedSourceCommit: "abcdef123456",
		currentDeploymentRecordedAtIso: "2026-10-23T09:00:00.000Z",
		unavailableReason: null,
		coverageVersion: "v1",
	};
	const scenarios = [
		{
			key: "both-populated",
			showGitMetadata: true,
			snapshot: createSnapshot({
				changedFiles: 2,
				additions: 15,
				deletions: 4,
				taskRetainedCommittedLineChangeSummary: nonZeroCommittedSummary,
				taskCommitCoverageInCurrentDeployment: deploymentCoveragePresent,
			}),
		},
		{
			key: "dirty-only",
			showGitMetadata: true,
			snapshot: createSnapshot({
				changedFiles: 1,
				additions: 5,
				deletions: 0,
				taskRetainedCommittedLineChangeSummary: zeroCommittedSummary,
				taskCommitCoverageInCurrentDeployment: deploymentCoveragePresent,
			}),
		},
		{
			key: "committed-only",
			showGitMetadata: true,
			snapshot: createSnapshot({
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				taskRetainedCommittedLineChangeSummary: nonZeroCommittedSummary,
				taskCommitCoverageInCurrentDeployment: deploymentCoveragePresent,
			}),
		},
		{
			key: "col3-both-empty",
			showGitMetadata: true,
			snapshot: createSnapshot({
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				taskRetainedCommittedLineChangeSummary: zeroCommittedSummary,
				taskCommitCoverageInCurrentDeployment: deploymentCoveragePresent,
			}),
		},
		{
			key: "single-telemetry-row",
			showGitMetadata: true,
			snapshot: createSnapshot({
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				taskRetainedCommittedLineChangeSummary: zeroCommittedSummary,
				taskCommitCoverageInCurrentDeployment: deploymentCoverageNone,
			}),
		},
		{
			key: "backlog-no-git",
			showGitMetadata: false,
			snapshot: null,
		},
	];
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={[]}>
						{scenarios.map((scenario) => (
							<div key={scenario.key} data-scenario={scenario.key}>
								<TaskCardSummaryMetadata
									workspaceId="project-a"
									projectName="project-a"
									task={{ id: `task-${scenario.key}` }}
									snapshot={scenario.snapshot}
									showGitMetadata={scenario.showGitMetadata}
									timePills={<span>2m</span>}
								/>
							</div>
						))}
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		for (const key of ["both-populated", "dirty-only", "committed-only", "col3-both-empty", "single-telemetry-row"]) {
			const row = container.querySelector(`[data-scenario="${key}"] [data-task-card-secondary-metadata-row]`)!;
			expect(row.className).toContain("grid-cols-[minmax(0,34fr)_minmax(0,28fr)_minmax(0,38fr)]");
			expect(row.className).not.toContain("fit-content");
			const dirty = row.querySelector('[data-task-card-summary-cell="dirty"]')!;
			expect(dirty.classList.contains("flex")).toBe(true);
			expect(dirty.classList.contains("hidden")).toBe(false);
		}
		// 第三列两项皆空但部署覆盖有值时，time 跨双行且第三列两格均保留网格占位。
		const col3EmptyRow = container.querySelector(
			'[data-scenario="col3-both-empty"] [data-task-card-secondary-metadata-row]',
		)!;
		expect(col3EmptyRow.querySelector('[data-task-card-summary-cell="time"]')?.classList.contains("row-span-2")).toBe(
			true,
		);
		expect(col3EmptyRow.querySelector('[data-task-card-summary-cell="dirty"]')?.textContent).toBe("");
		expect(col3EmptyRow.querySelector('[data-task-card-summary-cell="committed_diff"]')?.textContent).toBe("");
		expect(
			col3EmptyRow.querySelector('[data-task-card-summary-cell="committed_diff"]')?.classList.contains("flex"),
		).toBe(true);
		// 第二遥测行全空时折叠第二遥测行，但第一遥测行仍保持固定三列。
		const singleRow = container.querySelector(
			'[data-scenario="single-telemetry-row"] [data-task-card-secondary-metadata-row]',
		)!;
		expect(singleRow.querySelector('[data-task-card-summary-cell="time"]')?.classList.contains("row-span-2")).toBe(
			false,
		);
		expect(
			singleRow.querySelector('[data-task-card-summary-cell="deployment_coverage"]')?.classList.contains("hidden"),
		).toBe(true);
		expect(
			singleRow.querySelector('[data-task-card-summary-cell="committed_diff"]')?.classList.contains("hidden"),
		).toBe(true);
		// Backlog 无 Git 元数据时 time 占满第二行，4 个 Git 格隐藏。
		const backlogRow = container.querySelector(
			'[data-scenario="backlog-no-git"] [data-task-card-secondary-metadata-row]',
		)!;
		expect(backlogRow.querySelector('[data-task-card-summary-cell="time"]')?.classList.contains("col-span-3")).toBe(
			true,
		);
		for (const cellName of ["base_relation", "dirty", "deployment_coverage", "committed_diff"]) {
			const cell = backlogRow.querySelector(`[data-task-card-summary-cell="${cellName}"]`)!;
			expect(cell.classList.contains("hidden")).toBe(true);
			expect(cell.classList.contains("flex")).toBe(false);
		}
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("覆盖无项目名/无归属行隐藏、仅已提交 diff 保留部署列占位与离线状态后缀不参与截断", async () => {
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
			gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
		},
		{
			...base,
			id: "gpu123456789~cline-kanban",
			name: "cline-kanban",
			gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "gpu123456789",
				displayName: "Linux-GPU-Box",
				reachabilityStatus: "unreachable",
				lastSuccessfulReadAtEpochMs: 1,
			},
		},
	];
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ProjectVisualIdentityProvider projects={[]}>
						<KanbanInstanceDeviceLabelProvider projects={projects}>
							{/* 场景 1：无项目名且无设备徽标 → 顶行归属条 hidden */}
							<div data-case="empty-identity">
								<TaskCardSummaryMetadata
									workspaceId="unmatched"
									projectName={null}
									task={{ id: "t-empty" }}
									snapshot={null}
									showGitMetadata={false}
									timePills={<span>1m</span>}
								/>
							</div>
							{/* 场景 2：无项目名但有远端离线设备徽标 → 不限 52%，允许占满并保留独立「 · 离线」节点与 pointer-events-auto */}
							<div data-case="device-only-offline">
								<TaskCardSummaryMetadata
									workspaceId="gpu123456789~cline-kanban"
									projectName={null}
									task={{ id: "t-peer" }}
									snapshot={createSnapshot({
										changedFiles: 0,
										additions: 0,
										deletions: 0,
										taskCommitCoverageInCurrentDeployment: {
											coverageStatus: "no_known_task_commits",
											knownTaskCommitCount: 0,
											matchedTaskCommitCountInCurrentDeployment: 0,
											currentDeploymentId: "dep-1",
											currentDeployedSourceCommit: "abcdef123456",
											currentDeploymentRecordedAtIso: "2026-10-23T09:00:00.000Z",
											unavailableReason: null,
											coverageVersion: "v1",
										},
										taskRetainedCommittedLineChangeSummary: {
											status: "complete",
											commitCount: 2,
											additions: 10,
											deletions: 2,
											historyVersion: "v1",
											unavailableReason: null,
										},
									})}
									showGitMetadata
									timePills={<span>3m</span>}
								/>
							</div>
						</KanbanInstanceDeviceLabelProvider>
					</ProjectVisualIdentityProvider>
				</TooltipProvider>,
			),
		);
		const emptyIdentityRow = container.querySelector('[data-case="empty-identity"] [data-task-card-identity-row]')!;
		expect(emptyIdentityRow.classList.contains("hidden")).toBe(true);
		expect(emptyIdentityRow.classList.contains("flex")).toBe(false);

		const deviceOnly = container.querySelector('[data-case="device-only-offline"]')!;
		const chip = deviceOnly.querySelector("[data-owning-kanban-instance-device]")!;
		expect(chip.textContent).toBe("Linux-GPU-Box · 离线");
		expect(chip.classList.contains("pointer-events-auto")).toBe(true);
		expect(chip.classList.contains("max-w-full")).toBe(true);
		expect(chip.classList.contains("max-w-[52%]")).toBe(false);
		const statusSpan = chip.querySelector("[data-owning-kanban-instance-device-status]")!;
		expect(statusSpan.textContent).toBe(" · 离线");
		expect(statusSpan.classList.contains("shrink-0")).toBe(true);
		// 总文本宽度仍受同一 9rem 上限约束，避免共享徽标在项目侧栏等其他宿主变宽挤掉项目名。
		expect(statusSpan.parentElement?.classList.contains("max-w-[9rem]")).toBe(true);
		// no_known_task_commits 但 showsCommitted=true 时，deployment_coverage 仍保持 flex 占住第 2 列，防止 committed_diff 漂移到第 2 列。
		expect(
			deviceOnly.querySelector('[data-task-card-summary-cell="deployment_coverage"]')?.classList.contains("flex"),
		).toBe(true);
		expect(deviceOnly.querySelector('[data-task-card-summary-cell="deployment_coverage"]')?.textContent).toBe("");
		expect(
			deviceOnly.querySelector('[data-task-card-summary-cell="committed_diff"]')?.classList.contains("flex"),
		).toBe(true);
		expect(deviceOnly.querySelector('[data-task-card-summary-cell="time"]')?.classList.contains("row-span-2")).toBe(
			true,
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
