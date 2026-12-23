import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
	CrossProjectRecentlyActiveTaskSwitcherHostContextProvider,
	type CrossProjectRecentlyActiveTaskSwitcherHostContextValue,
} from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { WorkUnitRelationNeighborhoodPanel } from "@/components/detail-panels/work-unit-relation-neighborhood-panel";
import {
	buildEmptyRelationNeighborhoodSummaryResponseForTest,
	buildRelationNeighborhoodSummaryResponseForTest,
	buildStandardRelationNeighborhoodSummaryResponseForTest,
	buildTrpcClientErrorWithCodeForTest,
	CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
	OTHER_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
	SUBJECT_KANBAN_BOARD_CARD_TASK_ID_FOR_TEST,
	subjectKanbanBoardCardDisplayEntryForTest,
} from "@/hooks/work-unit-relation-neighborhood-summary-response-test-fixtures";
import type { RuntimeProjectSummary } from "@/runtime/types";

const {
	fetchRelationNeighborhoodSummaryMock,
	setRelationPresentationMutePreferenceMock,
	showAppToastMock,
	readRelationModelingPreviewMock,
} = vi.hoisted(() => ({
	fetchRelationNeighborhoodSummaryMock: vi.fn(),
	setRelationPresentationMutePreferenceMock: vi.fn(),
	showAppToastMock: vi.fn(),
	readRelationModelingPreviewMock: vi.fn(),
}));

// 只替换两个传输函数，错误分类沿用真实实现。
vi.mock("@/runtime/work-unit-relation-neighborhood-summary-query", async (importOriginal) => {
	const actualQueryModule: Record<string, unknown> = await importOriginal();
	return {
		...actualQueryModule,
		fetchWorkUnitRelationNeighborhoodSummaryOfKanbanBoardCard: fetchRelationNeighborhoodSummaryMock,
		setRecordedRelationPresentationMutePreferenceFromExplicitUserClick: setRelationPresentationMutePreferenceMock,
	};
});

vi.mock("@/runtime/work-unit-relation-modeling-query", async (importOriginal) => {
	const actualModule: Record<string, unknown> = await importOriginal();
	return {
		...actualModule,
		readRelationModelingPreview: readRelationModelingPreviewMock,
	};
});

vi.mock("@/components/app-toaster", () => ({
	showAppToast: showAppToastMock,
	notifyError: vi.fn(),
}));

function buildKanbanProjectSummaryForTest(workspaceId: string, projectName: string): RuntimeProjectSummary {
	return {
		id: workspaceId,
		path: `/repos/${projectName}`,
		name: projectName,
		availability: { status: "available" },
	} as RuntimeProjectSummary;
}

// dd2db 1b Relations 面板：分区渲染、主体视角成句、墓碑 / trash 标记、跨项目打开、读失败如实显示、空邻域、静音切换。
describe("WorkUnitRelationNeighborhoodPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let onOpenTaskInProject: Mock<(workspaceId: string, taskId: string) => void>;

	async function flushPendingPromiseCallbacks(): Promise<void> {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}

	async function renderPanel(
		withHeaderNavigation = false,
		options?: { taskIncarnationCreatedAtEpochMs?: number },
	): Promise<void> {
		const crossProjectTaskOpenHost: CrossProjectRecentlyActiveTaskSwitcherHostContextValue = {
			projects: [
				buildKanbanProjectSummaryForTest(CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST, "current-project"),
				buildKanbanProjectSummaryForTest(OTHER_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST, "other-project"),
			],
			notificationLogByWorkspaceId: {},
			currentProjectId: CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
			isBoardScopeAllProjectsSelected: false,
			focusedTaskInProject: null,
			onOpenTaskInProject,
			onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
			onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
			onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
		};
		await act(async () => {
			root.render(
				<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={crossProjectTaskOpenHost}>
					<WorkUnitRelationNeighborhoodPanel
						headerNavigationContent={withHeaderNavigation ? <span>区域导航</span> : undefined}
						headerEndActions={<button type="button" aria-label="隐藏任务工作台" />}
						workspaceId={CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST}
						kanbanBoardCardTaskId={SUBJECT_KANBAN_BOARD_CARD_TASK_ID_FOR_TEST}
						taskIncarnationCreatedAtEpochMs={options?.taskIncarnationCreatedAtEpochMs}
					/>
				</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>,
			);
		});
		await flushPendingPromiseCallbacks();
	}

	function findPanelHeaderToggleButton(): HTMLButtonElement {
		const headerToggleButton = container.querySelector<HTMLButtonElement>('section[aria-label="Relations"] button');
		expect(headerToggleButton).not.toBeNull();
		return headerToggleButton!;
	}

	async function clickElement(element: Element): Promise<void> {
		await act(async () => {
			element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		await flushPendingPromiseCallbacks();
	}

	async function expandPanel(): Promise<void> {
		await clickElement(findPanelHeaderToggleButton());
	}

	function findRelationRow(relationId: string): HTMLElement {
		const relationRow = container.querySelector<HTMLElement>(`[data-relation-id="${relationId}"]`);
		expect(relationRow).not.toBeNull();
		return relationRow!;
	}

	function findButtonByAccessibleLabel(scope: ParentNode, accessibleLabel: string): HTMLButtonElement {
		const button = scope.querySelector<HTMLButtonElement>(`button[aria-label="${accessibleLabel}"]`);
		expect(button).not.toBeNull();
		return button!;
	}

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		onOpenTaskInProject = vi.fn();
		fetchRelationNeighborhoodSummaryMock.mockReset();
		setRelationPresentationMutePreferenceMock.mockReset();
		showAppToastMock.mockReset();
		fetchRelationNeighborhoodSummaryMock.mockImplementation(async () =>
			buildStandardRelationNeighborhoodSummaryResponseForTest(),
		);
		readRelationModelingPreviewMock.mockReset().mockResolvedValue({
			rootWorkUnitKey: `${CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST}:${SUBJECT_KANBAN_BOARD_CARD_TASK_ID_FOR_TEST}:1000`,
			workUnits: [],
			relations: [],
			truncated: false,
			projectedThroughGlobalCommittedEventSequence: 42,
		});
		setRelationPresentationMutePreferenceMock.mockImplementation(
			async (input: { relationId: string; recordedRelationMutedInPresentation: boolean }) => ({
				relationId: input.relationId,
				recordedRelationMutedInPresentation: input.recordedRelationMutedInPresentation,
				relationPresentationPreferenceEventRecorded: true,
			}),
		);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("前景不提供隐藏工作台入口，返回后恢复该入口", async () => {
		await renderPanel(true);
		expect(container.querySelector('[aria-label="隐藏任务工作台"]')).not.toBeNull();
		await clickElement(findButtonByAccessibleLabel(container, "展开关系图"));
		expect(container.querySelector('[data-expanded-foreground-view="active"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="隐藏任务工作台"]')).toBeNull();
		await clickElement(container.querySelector<HTMLButtonElement>("[data-foreground-view-return]")!);
		expect(container.querySelector('[data-expanded-foreground-view="active"]')).toBeNull();
		expect(container.querySelector('[aria-label="隐藏任务工作台"]')).not.toBeNull();
	});

	it("工作台独立格位模式默认展开、占满格位且直接露出添加关系与视图切换；空态给出添加入口", async () => {
		fetchRelationNeighborhoodSummaryMock.mockResolvedValue(buildEmptyRelationNeighborhoodSummaryResponseForTest());
		await renderPanel(true);
		expect(container.querySelector('button[aria-label="展开关系内容"]')).toBeNull();
		expect(container.querySelector('button[aria-label="添加关系"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Relations 视图切换"]')).not.toBeNull();
		expect(container.textContent).toContain("暂未关联其他任务");
		expect(container.textContent).toContain("添加关联任务");
	});

	it("工作台独立格位模式支持切换至纯浏览关系图（跳数切换、不含建模保存栏）", async () => {
		await renderPanel(true);
		const graphTab = findButtonByAccessibleLabel(container, "关系图视图");
		await clickElement(graphTab);
		expect(graphTab.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[aria-label="关系图跳数"]')).not.toBeNull();
		expect(container.textContent).not.toContain("保存关系变更");
		expect(container.textContent).toContain("编辑关系");
		await clickElement(findButtonByAccessibleLabel(container, "列表视图"));
		expect(container.querySelector('section[aria-label="来源"]')).not.toBeNull();
	});

	it("移动端折叠形态默认收起，头部给出已列出关系数与静音数；展开后按「来源」「需求修订」「折叠（仅计数）」分区", async () => {
		await renderPanel();
		expect(findPanelHeaderToggleButton().getAttribute("aria-expanded")).toBe("false");
		// 可见 3 条 + 折叠 2 条；静音 1 条。
		expect(findPanelHeaderToggleButton().textContent).toContain("5");
		expect(findPanelHeaderToggleButton().querySelector('[aria-label="已静音 1 条"]')).not.toBeNull();

		await expandPanel();
		const sectionTitles = [...container.querySelectorAll('section[aria-label="Relations"] section')].map((section) =>
			section.getAttribute("aria-label"),
		);
		expect(sectionTitles).toEqual(["来源", "需求修订", "折叠（仅计数）", "已静音"]);
		const collapsedCountSection = container.querySelector('section[aria-label="折叠（仅计数）"]');
		expect(collapsedCountSection?.textContent).toContain("← 状态由其迁移 · 1");
		expect(collapsedCountSection?.textContent).toContain("调度其会话 → · 1");
		expect(container.textContent).toContain("另有 1 条关系的种类本版界面还不认识，未列出。");
	});

	it("以主体视角展示中文方向标签、对端 Stage 胶囊，同项目去噪仅跨项目标来源", async () => {
		await renderPanel();
		await expandPanel();
		const subjectAsRelationStatementSubjectRow = findRelationRow("relation-subject-created-by-creator");
		expect(subjectAsRelationStatementSubjectRow.textContent).toContain("← 创建来源");
		expect(subjectAsRelationStatementSubjectRow.textContent).toContain("Creator card in other project");
		expect(subjectAsRelationStatementSubjectRow.textContent).toContain("In Progress");
		expect(subjectAsRelationStatementSubjectRow.textContent).toContain("跨项目 · other-project");
		expect(subjectAsRelationStatementSubjectRow.textContent).toContain("创建时主来源");

		const subjectAsRelationStatementAnchorRow = findRelationRow("relation-subject-created-child");
		expect(subjectAsRelationStatementAnchorRow.textContent).toContain("创建了 →");
		expect(subjectAsRelationStatementAnchorRow.textContent).not.toContain("← 创建来源");
		expect(subjectAsRelationStatementAnchorRow.textContent).toContain("Child card in Done");
		// 同项目任务去噪：不再重复显示「（本项目）」。
		expect(subjectAsRelationStatementAnchorRow.textContent).not.toContain("（本项目）");
		expect(subjectAsRelationStatementAnchorRow.textContent).toContain("Done");

		const amendmentRow = findRelationRow("relation-subject-requirements-amended-by-tombstone");
		expect(amendmentRow.textContent).toContain("← 需求由其修订");
		expect(amendmentRow.textContent).toContain("2 次 · 字段：prompt, title");
	});

	it("跨项目邻居可点开（走宿主的 onOpenTaskInProject）；墓碑邻居只展示、不可点", async () => {
		await renderPanel();
		await expandPanel();
		await clickElement(
			findButtonByAccessibleLabel(
				findRelationRow("relation-subject-created-by-creator"),
				"打开 task def34 [workspace-other-project]",
			),
		);
		expect(onOpenTaskInProject).toHaveBeenCalledWith(OTHER_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST, "def34", 1_000);

		const tombstoneRow = findRelationRow("relation-subject-requirements-amended-by-tombstone");
		expect(tombstoneRow.textContent).toContain("墓碑 · 已永久删除");
		expect(tombstoneRow.querySelector('button[aria-label^="打开"]')).toBeNull();
	});

	it("SERVICE_UNAVAILABLE 如实显示「关系暂不可用」与原因，绝不显示成「没有关系」", async () => {
		fetchRelationNeighborhoodSummaryMock.mockImplementation(async () => {
			throw buildTrpcClientErrorWithCodeForTest("SERVICE_UNAVAILABLE", "Relation ledger database is not open.");
		});
		await renderPanel();
		expect(findPanelHeaderToggleButton().textContent).toContain("暂不可用");
		await expandPanel();
		expect(container.textContent).toContain("关系暂不可用");
		expect(container.textContent).toContain("原因：Relation ledger database is not open.");
		expect(container.textContent).not.toContain("还没有记录到与其他工作单元的关系");
	});

	it("空邻域显示「暂未关联其他任务」引导与添加入口", async () => {
		fetchRelationNeighborhoodSummaryMock.mockImplementation(async () =>
			buildEmptyRelationNeighborhoodSummaryResponseForTest(),
		);
		await renderPanel();
		await expandPanel();
		expect(container.textContent).toContain("暂未关联其他任务");
		expect(container.textContent).toContain("添加关联任务");
		expect(container.querySelector('section[aria-label="来源"]')).toBeNull();
	});

	it("已静音的关系收在「已静音」组里、置灰并标「已静音」，点「取消静音」才调用 mutation", async () => {
		await renderPanel();
		await expandPanel();
		expect(container.querySelector('[data-relation-id="relation-subject-forked-creator-muted"]')).toBeNull();
		expect(setRelationPresentationMutePreferenceMock).not.toHaveBeenCalled();

		await clickElement(findButtonByAccessibleLabel(container, "已静音的关系：1 条"));
		const mutedRow = findRelationRow("relation-subject-forked-creator-muted");
		expect(mutedRow.className).toContain("opacity-60");
		expect(mutedRow.textContent).toContain("已静音");
		expect(mutedRow.textContent).toContain("← 派生会话");

		await clickElement(findButtonByAccessibleLabel(mutedRow, "取消静音这条关系"));
		expect(setRelationPresentationMutePreferenceMock).toHaveBeenCalledWith({
			workspaceId: CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
			relationId: "relation-subject-forked-creator-muted",
			recordedRelationMutedInPresentation: false,
		});
	});

	it("点可见关系的「静音」按钮：调用 mutation 后重拉邻域", async () => {
		await renderPanel();
		await expandPanel();
		const fetchCallCountBeforeMute = fetchRelationNeighborhoodSummaryMock.mock.calls.length;
		await clickElement(
			findButtonByAccessibleLabel(findRelationRow("relation-subject-created-by-creator"), "静音这条关系"),
		);
		expect(setRelationPresentationMutePreferenceMock).toHaveBeenCalledWith({
			workspaceId: CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
			relationId: "relation-subject-created-by-creator",
			recordedRelationMutedInPresentation: true,
		});
		expect(fetchRelationNeighborhoodSummaryMock.mock.calls.length).toBe(fetchCallCountBeforeMute + 1);
	});

	it("静音失败（SERVICE_UNAVAILABLE）用 toast 如实提示", async () => {
		setRelationPresentationMutePreferenceMock.mockImplementation(async () => {
			throw buildTrpcClientErrorWithCodeForTest("SERVICE_UNAVAILABLE", "Relation ledger database is not open.");
		});
		await renderPanel();
		await expandPanel();
		await clickElement(
			findButtonByAccessibleLabel(findRelationRow("relation-subject-created-by-creator"), "静音这条关系"),
		);
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({
				intent: "danger",
				message: "静音没有保存：关系账本暂不可用（Relation ledger database is not open.）",
			}),
		);
	});

	it("空关系但存在会话归属冲突时仍展示冲突告警横幅", async () => {
		fetchRelationNeighborhoodSummaryMock.mockImplementation(async () =>
			buildRelationNeighborhoodSummaryResponseForTest({
				subjectWorkUnit: subjectKanbanBoardCardDisplayEntryForTest,
				recordedRelations: [],
				assertedRelations: [],
				neighborWorkUnits: [],
				conversationSessionOwnershipConflictCount: 2,
			}),
		);
		await renderPanel(true);
		expect(container.textContent).toContain("2 处共享会话冲突");
		expect(container.textContent).toContain("暂未关联其他任务");
	});

	it("窄栏切换关系图视图使用纯只读预览请求（无草稿/撤销）且支持跳数切换", async () => {
		readRelationModelingPreviewMock.mockReset().mockResolvedValue({
			rootWorkUnitKey: `${CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST}:${SUBJECT_KANBAN_BOARD_CARD_TASK_ID_FOR_TEST}:1000`,
			workUnits: [],
			relations: [],
			truncated: false,
			projectedThroughGlobalCommittedEventSequence: 42,
		});
		await renderPanel(true, { taskIncarnationCreatedAtEpochMs: 1_000 });
		const graphModeButton = container.querySelector<HTMLButtonElement>('button[aria-label="关系图视图"]')!;
		expect(graphModeButton).not.toBeNull();
		await clickElement(graphModeButton);
		await flushPendingPromiseCallbacks();
		expect(readRelationModelingPreviewMock).toHaveBeenCalledTimes(1);
		expect(readRelationModelingPreviewMock.mock.calls[0]?.[0]).toBe(CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST);
		expect(readRelationModelingPreviewMock.mock.calls[0]?.[1]).toMatchObject({
			relationNeighborhoodDepth: 2,
			referenceRelationDrafts: [],
			relationRevocations: [],
		});
		const threeHopButton = [
			...container.querySelectorAll<HTMLButtonElement>('[aria-label="关系图跳数"] button'),
		].find((button) => button.textContent?.trim() === "3 跳")!;
		expect(threeHopButton).toBeDefined();
		await clickElement(threeHopButton);
		await flushPendingPromiseCallbacks();
		expect(readRelationModelingPreviewMock.mock.calls.at(-1)?.[1]).toMatchObject({
			relationNeighborhoodDepth: 3,
			referenceRelationDrafts: [],
			relationRevocations: [],
		});
	});

	it("打开全屏建模后退出再返回仍保留已挂载的建模编辑器实例", async () => {
		readRelationModelingPreviewMock.mockReset().mockResolvedValue({
			rootWorkUnitKey: `${CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST}:${SUBJECT_KANBAN_BOARD_CARD_TASK_ID_FOR_TEST}:1000`,
			workUnits: [],
			relations: [],
			truncated: false,
			projectedThroughGlobalCommittedEventSequence: 42,
		});
		await renderPanel(true, { taskIncarnationCreatedAtEpochMs: 1_000 });
		await clickElement(container.querySelector<HTMLButtonElement>('button[aria-label="展开关系图"]')!);
		await flushPendingPromiseCallbacks();
		const section = container.querySelector<HTMLElement>('section[aria-label="Relations"]')!;
		expect(section.getAttribute("data-expanded-foreground-view")).toBe("active");
		const editorRegion = section.querySelector<HTMLElement>('[aria-label="任务关系建模"]');
		expect(editorRegion).not.toBeNull();

		// 退出全屏后编辑器仍保留挂载（隐藏），再次打开复用同一 DOM 实例。
		await clickElement(section.querySelector<HTMLButtonElement>("[data-foreground-view-return]")!);
		expect(section.getAttribute("data-expanded-foreground-view")).toBeNull();
		expect(section.querySelector('[aria-label="任务关系建模"]')).toBe(editorRegion);
		expect(editorRegion?.closest("[hidden]")).not.toBeNull();

		await clickElement(container.querySelector<HTMLButtonElement>('button[aria-label="展开关系图"]')!);
		expect(section.getAttribute("data-expanded-foreground-view")).toBe("active");
		expect(section.querySelector('[aria-label="任务关系建模"]')).toBe(editorRegion);
		expect(editorRegion?.closest("[hidden]")).toBeNull();
	});

	it("窄栏关系图遇到瞬时网络故障后，自动重试耗尽进入错误态并在 online 事件后自动恢复", async () => {
		vi.useFakeTimers();
		try {
			readRelationModelingPreviewMock
				.mockReset()
				.mockRejectedValueOnce(new Error("临时断网"))
				.mockRejectedValueOnce(new Error("临时断网"))
				.mockRejectedValueOnce(new Error("临时断网"))
				.mockResolvedValue({
					rootWorkUnitKey: `${CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST}:${SUBJECT_KANBAN_BOARD_CARD_TASK_ID_FOR_TEST}:1000`,
					workUnits: [],
					relations: [],
					truncated: false,
					projectedThroughGlobalCommittedEventSequence: 42,
				});
			await act(async () => {
				root.render(
					<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
						value={{
							projects: [
								buildKanbanProjectSummaryForTest(
									CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
									"current-project",
								),
								buildKanbanProjectSummaryForTest(OTHER_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST, "other-project"),
							],
							notificationLogByWorkspaceId: {},
							currentProjectId: CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST,
							isBoardScopeAllProjectsSelected: false,
							focusedTaskInProject: null,
							onOpenTaskInProject,
							onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
							onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
							onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
						}}
					>
						<WorkUnitRelationNeighborhoodPanel
							headerNavigationContent={<span>区域导航</span>}
							headerEndActions={<button type="button" aria-label="隐藏任务工作台" />}
							workspaceId={CURRENT_KANBAN_PROJECT_WORKSPACE_ID_FOR_TEST}
							kanbanBoardCardTaskId={SUBJECT_KANBAN_BOARD_CARD_TASK_ID_FOR_TEST}
							taskIncarnationCreatedAtEpochMs={1_000}
						/>
					</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>,
				);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			await act(async () => {
				container
					.querySelector<HTMLButtonElement>('button[aria-label="关系图视图"]')!
					.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2_000);
			});
			expect(readRelationModelingPreviewMock).toHaveBeenCalledTimes(3);
			expect(container.textContent).toContain("临时断网");

			await act(async () => {
				window.dispatchEvent(new Event("online"));
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(readRelationModelingPreviewMock).toHaveBeenCalledTimes(4);
			expect(container.textContent).not.toContain("临时断网");
		} finally {
			vi.useRealTimers();
		}
	});
});
