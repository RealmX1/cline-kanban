import type { ViewingSystemSection } from "@runtime-viewing-system-task-section-grouping";
import { type ReactElement, useLayoutEffect, useRef } from "react";
import { ViewingSystemSectionBlock } from "@/components/detail-panels/viewing-system-section-block";
import { useCrossProjectTaskSwitcherRowHoverExpansionInPlace } from "@/hooks/use-cross-project-task-switcher-row-hover-expansion-in-place";
import type { CrossProjectTaskSwitcherSectionRowRenderingSharedAcrossScrollContainers } from "@/hooks/use-cross-project-task-switcher-section-row-rendering-shared-across-scroll-containers";
import {
	readCrossProjectTaskSwitcherPanelViewContinuity,
	writeBoardScopeAllProjectsHomePageSectionColumnScrollTopPx,
} from "@/stores/cross-project-task-switcher-panel-view-continuity-store";

/**
 * 统一任务视图首页横排的一列：这一列的内容容器自己滚动，并自持一个 hover 原地展开（与 Focus View 竖排面板
 * 同一个 hook、同一套悬浮语义——保留行占位，以这一列的可视区定位浮层）。
 *
 * hook 的「指针离开卡片约 300ms 收起」「Esc / 在面板外按下收起」都以这一列的滚动容器为面板：指针从 A 列移到
 * B 列，A 列 hover 展开的那一行约 300ms 后收起，B 列的行照常停够意图时长再展开。滚动位置跨重挂载保留
 * （Focus View 打开时首页被卸载），按分区 ID 记在 cross-project-task-switcher-panel-view-continuity-store。
 */
export function ViewingSystemSectionColumnWithOwnRowHoverExpansion({
	section,
	sharedSectionRowRendering,
}: {
	section: ViewingSystemSection;
	sharedSectionRowRendering: CrossProjectTaskSwitcherSectionRowRenderingSharedAcrossScrollContainers;
}): ReactElement | null {
	const { model, renderCrossProjectTaskSwitcherSectionRow, reportRenderedRowCountOfSection } =
		sharedSectionRowRendering;
	const sectionColumnScrollContainerRef = useRef<HTMLDivElement | null>(null);
	const rowHoverExpansionOfSectionColumnScrollContainer = useCrossProjectTaskSwitcherRowHoverExpansionInPlace({
		panelScrollContainerRef: sectionColumnScrollContainerRef,
	});
	const sectionId = section.id;
	useLayoutEffect(() => {
		if (sectionColumnScrollContainerRef.current) {
			sectionColumnScrollContainerRef.current.scrollTop =
				readCrossProjectTaskSwitcherPanelViewContinuity()
					.boardScopeAllProjectsHomePageSectionColumnScrollTopPxBySection[sectionId] ?? 0;
		}
	}, [sectionId]);
	return (
		<ViewingSystemSectionBlock
			section={section}
			presentation="section_column_on_board_scope_all_projects_home_page"
			model={model}
			onRenderedRowCountChange={reportRenderedRowCountOfSection}
			renderRowInHostingScrollContainer={(entryInProject, rowSectionId) =>
				renderCrossProjectTaskSwitcherSectionRow(
					entryInProject,
					rowSectionId,
					rowHoverExpansionOfSectionColumnScrollContainer,
				)
			}
			sectionScrollContainerBinding={{
				sectionColumnScrollContainerRef,
				onSectionColumnScroll: (event) =>
					writeBoardScopeAllProjectsHomePageSectionColumnScrollTopPx(sectionId, event.currentTarget.scrollTop),
				onSectionColumnPointerEnter:
					rowHoverExpansionOfSectionColumnScrollContainer.panelPointerHandlers.onPointerEnter,
				onSectionColumnPointerLeave:
					rowHoverExpansionOfSectionColumnScrollContainer.panelPointerHandlers.onPointerLeave,
				onSectionColumnPointerDownCapture:
					rowHoverExpansionOfSectionColumnScrollContainer.panelPointerHandlers.onPointerDownCapture,
			}}
		/>
	);
}
