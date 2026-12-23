import type { ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import { type RefObject, useLayoutEffect } from "react";
import { STAGE_RAIL_GAP_PX } from "@/components/detail-panels/stage-header-rail-geometry";
import type { ViewingSystemModel } from "@/hooks/use-viewing-system-model";

const rowSelector = "[data-cross-project-task-switcher-task-id]";

function availableSpaceAbove(root: HTMLElement, anchor: HTMLElement) {
	const rail = root.parentElement?.querySelector(':scope > .kb-stage-header-rail[data-edge="top"]');
	const edge = rail?.getBoundingClientRect().bottom ?? root.getBoundingClientRect().top;
	const section = anchor.closest<HTMLElement>("[data-focus-view-group-section-id]");
	// 分组首卡紧跟行内标题。标题一旦越过停靠线，顶轨会新增这个标题并反过来遮住首卡。
	if (section && root.contains(section) && section.querySelector(rowSelector) === anchor) {
		return section.getBoundingClientRect().top - edge - (rail ? STAGE_RAIL_GAP_PX : 0) - 1;
	}
	return anchor.getBoundingClientRect().top - edge - 1;
}

/** 保住可见源行在面板内的坐标。Pinned 在主滚动口外，单看 scrollHeight 或相对滚动口的坐标都会漏掉它。 */
export function useFocusViewCardPosition({
	panelRef,
	scrollRootRef,
	anchorSelector,
	sourceSection,
	model,
	isEntryKeptExpandedInList,
}: {
	panelRef: RefObject<HTMLElement | null>;
	scrollRootRef: RefObject<HTMLElement | null>;
	anchorSelector: string;
	sourceSection: ViewingSystemSectionId | null;
	model: ViewingSystemModel;
	isEntryKeptExpandedInList: (key: string) => boolean;
}) {
	// 两个查询函数随各自的展开集合变化。用户修改展开或筛选偏好时，重绑定并接受导航后的落点。
	useLayoutEffect(() => {
		const panel = panelRef.current;
		const root = scrollRootRef.current;
		if (!sourceSection || !panel || !root || typeof ResizeObserver === "undefined") return;
		let anchor = root.querySelector<HTMLElement>(anchorSelector);
		const relativeTop = () => (anchor ? anchor.getBoundingClientRect().top - panel.getBoundingClientRect().top : 0);
		let top = relativeTop();
		let scrollTop = root.scrollTop;
		const scrollLimit = () => Math.max(0, root.scrollHeight - root.clientHeight);
		let maximum = scrollLimit();
		let width = root.clientWidth;
		const rebase = () => {
			top = relativeTop();
			scrollTop = root.scrollTop;
			maximum = scrollLimit();
			width = root.clientWidth;
		};
		const preservePosition = () => {
			if (!anchor?.isConnected) return;
			const current = root.scrollTop;
			const previousMaximum = maximum;
			maximum = scrollLimit();
			// 内容缩短时浏览器可能已将 scrollTop 钳到新底端。只补实际残差，主动滚动沿用新位置。
			const clamped = previousMaximum > maximum && scrollTop > maximum && Math.abs(current - maximum) <= 1;
			if ((current !== scrollTop && !clamped) || width !== root.clientWidth || !root.clientHeight) {
				rebase();
				return;
			}
			const delta = relativeTop() - top;
			scrollTop = current;
			if (Math.abs(delta) < 0.5) return;
			const target = current + delta;
			let next = Math.min(maximum, Math.max(0, target));
			// Pinned 增高可能让原坐标落入顶轨道。优先保留原卡可见，避免主动把它卷进吸附区。
			if (next > current) {
				next = Math.min(next, current + Math.max(0, availableSpaceAbove(root, anchor)));
			}
			root.scrollTop = next;
			scrollTop = root.scrollTop;
			// 到边界接受剩余位移；正常取整仍保留小数基准，防止反复变化产生漂移。
			if (next !== target) rebase();
		};
		const onScroll = () => {
			if (root.scrollTop !== scrollTop) preservePosition();
		};
		const resize = new ResizeObserver(preservePosition);
		let precedingRows: Element[] = [];
		const observePrecedingRows = () => {
			resize.disconnect();
			resize.observe(root);
			precedingRows = [];
			if (!anchor) return;
			for (const row of root.querySelectorAll(rowSelector)) {
				if (row === anchor) break;
				resize.observe(row);
				precedingRows.push(row);
			}
		};
		observePrecedingRows();
		const mutations = new MutationObserver((records) => {
			let structureChanged = false;
			let rowChanged = false;
			for (const record of records) {
				const element = record.target instanceof Element ? record.target : record.target.parentElement;
				if (!element || element.hasAttribute("data-task-card-corner-status-indicator")) continue;
				if (element.closest(".kb-stage-header-rail")) continue;
				const row = element.closest(rowSelector);
				if (!row && record.type === "childList" && root.contains(element)) structureChanged = true;
				if (!row || (anchor && row.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING))
					rowChanged = true;
			}
			if (structureChanged) {
				const previous = anchor;
				const previousRows = precedingRows;
				anchor = root.querySelector<HTMLElement>(anchorSelector);
				observePrecedingRows();
				// 加载更多、重排和换分组改变了行集合，不能把新展开的内容自动卷走。
				if (
					previous !== anchor ||
					previousRows.length !== precedingRows.length ||
					previousRows.some((row, index) => row !== precedingRows[index])
				) {
					rebase();
					return;
				}
			}
			// 同次提交可能既更新分组头计数又改变行高。在吸附判定的 rAF 之前按最终布局校正一次。
			if (rowChanged || structureChanged) preservePosition();
		});
		mutations.observe(panel, {
			childList: true,
			subtree: true,
			characterData: true,
			attributeFilter: ["style", "class", "hidden"],
		});
		root.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			root.removeEventListener("scroll", onScroll);
			mutations.disconnect();
			resize.disconnect();
		};
	}, [
		panelRef,
		scrollRootRef,
		anchorSelector,
		sourceSection,
		isEntryKeptExpandedInList,
		model.isSectionExpanded,
		model.showsAllPinnedEntries,
		model.scopeIdentity,
		model.groupingMode,
		model.activityWindow,
		model.creationFilter,
		model.timeOrderedSectionOrderingMode,
		model.excludedWorkspaceIds,
		model.selectedRecentTaskStageFilters,
		model.showsOnlyRecentTasksWithWorktreeChanges,
	]);
}
