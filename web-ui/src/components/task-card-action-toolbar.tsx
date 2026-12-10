import { autoUpdate, computePosition, hide, offset, shift } from "@floating-ui/dom";
import { Ellipsis, X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useTaskCardPortalWheelScrollForwarding } from "@/hooks/use-task-card-portal-wheel-scroll-forwarding";
import { useMedia } from "@/utils/react-use";

const TASK_CARD_ACTION_TOOLBAR_KEYBOARD_ENTRY_SELECTOR =
	"button:not(:disabled):not([data-task-card-touch-actions-disclosure]), select:not(:disabled), [tabindex='0']";
const TASK_CARD_ACTION_TOOLBAR_OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"]';
const OVERFLOW_CLIPPING_VALUES = new Set(["auto", "scroll", "hidden", "clip"]);

function isOverflowClippingStyle(style: CSSStyleDeclaration): boolean {
	return (
		OVERFLOW_CLIPPING_VALUES.has(style.overflow) ||
		OVERFLOW_CLIPPING_VALUES.has(style.overflowX) ||
		OVERFLOW_CLIPPING_VALUES.has(style.overflowY)
	);
}

interface TaskCardActionToolbarClippingContext {
	isUnconditionallyHidden: boolean;
	hasMeasuredClipRect: boolean;
	clipTop: number;
	clipBottom: number;
	clipLeft: number;
	clipRight: number;
	topRailBottom: number | null;
	bottomRailTop: number | null;
}

function measureTaskCardActionToolbarClipping(anchor: HTMLElement): TaskCardActionToolbarClippingContext {
	if (!anchor.isConnected || anchor.closest("[hidden], [inert]") !== null) {
		return {
			isUnconditionallyHidden: true,
			hasMeasuredClipRect: false,
			clipTop: 0,
			clipBottom: 0,
			clipLeft: 0,
			clipRight: 0,
			topRailBottom: null,
			bottomRailTop: null,
		};
	}
	const anchorStyle = getComputedStyle(anchor);
	if (anchorStyle.visibility === "hidden" || anchorStyle.visibility === "collapse") {
		return {
			isUnconditionallyHidden: true,
			hasMeasuredClipRect: false,
			clipTop: 0,
			clipBottom: 0,
			clipLeft: 0,
			clipRight: 0,
			topRailBottom: null,
			bottomRailTop: null,
		};
	}

	let hasMeasuredClipRect = false;
	let clipTop = 0;
	let clipBottom = window.innerHeight > 0 ? window.innerHeight : Number.POSITIVE_INFINITY;
	let clipLeft = 0;
	let clipRight = window.innerWidth > 0 ? window.innerWidth : Number.POSITIVE_INFINITY;
	let topRailBottom: number | null = null;
	let bottomRailTop: number | null = null;

	for (let current: HTMLElement | null = anchor; current; current = current.parentElement) {
		const style = getComputedStyle(current);
		if (style.display === "none") {
			return {
				isUnconditionallyHidden: true,
				hasMeasuredClipRect: false,
				clipTop: 0,
				clipBottom: 0,
				clipLeft: 0,
				clipRight: 0,
				topRailBottom: null,
				bottomRailTop: null,
			};
		}
		if (
			current !== anchor &&
			current !== document.documentElement &&
			current !== document.body &&
			isOverflowClippingStyle(style)
		) {
			const rect = current.getBoundingClientRect();
			if (rect.width > 0 || rect.height > 0) {
				hasMeasuredClipRect = true;
				const containerTop = rect.top + current.clientTop;
				const containerBottom = containerTop + (current.clientHeight > 0 ? current.clientHeight : rect.height);
				const containerLeft = rect.left + current.clientLeft;
				const containerRight = containerLeft + (current.clientWidth > 0 ? current.clientWidth : rect.width);
				clipTop = Math.max(clipTop, containerTop);
				clipBottom = Math.min(clipBottom, containerBottom);
				clipLeft = Math.max(clipLeft, containerLeft);
				clipRight = Math.min(clipRight, containerRight);

				const railHost: HTMLElement | null = current.parentElement;
				if (railHost) {
					for (const headerRail of Array.from(
						railHost.querySelectorAll<HTMLElement>(":scope > .kb-stage-header-rail"),
					)) {
						if (headerRail === current || headerRail.contains(anchor)) continue;
						if (getComputedStyle(headerRail).display === "none") continue;
						const railRect = headerRail.getBoundingClientRect();
						if (railRect.height <= 0) continue;
						if (headerRail.dataset.edge === "top") {
							topRailBottom =
								topRailBottom === null ? railRect.bottom : Math.max(topRailBottom, railRect.bottom);
							clipTop = Math.max(clipTop, railRect.bottom);
						} else if (headerRail.dataset.edge === "bottom") {
							bottomRailTop = bottomRailTop === null ? railRect.top : Math.min(bottomRailTop, railRect.top);
							clipBottom = Math.min(clipBottom, railRect.top);
						}
					}
				}
			}
		}
	}

	return {
		isUnconditionallyHidden: false,
		hasMeasuredClipRect,
		clipTop,
		clipBottom,
		clipLeft,
		clipRight,
		topRailBottom,
		bottomRailTop,
	};
}

/** 结合锚点裁剪区与吸顶/吸底分组 rail，算出 Portal 是否应隐藏以及不覆盖 rail 的安全 y 坐标。 */
function resolvePortalledToolbarVisibilityAndY({
	anchor,
	toolbar,
	computedY,
	referenceHiddenFromFloatingUi,
}: {
	anchor: HTMLElement;
	toolbar: HTMLElement;
	computedY: number;
	referenceHiddenFromFloatingUi: boolean;
}): { isHidden: boolean; y: number } {
	const clipping = measureTaskCardActionToolbarClipping(anchor);
	if (clipping.isUnconditionallyHidden) return { isHidden: true, y: computedY };

	const anchorRect = anchor.getBoundingClientRect();
	let clampedY = computedY;
	if (clipping.hasMeasuredClipRect && (anchorRect.width > 0 || anchorRect.height > 0)) {
		if (clipping.clipBottom <= clipping.clipTop || clipping.clipRight <= clipping.clipLeft) {
			return { isHidden: true, y: computedY };
		}
		if (
			anchorRect.bottom <= clipping.clipTop ||
			anchorRect.top >= clipping.clipBottom ||
			anchorRect.right <= clipping.clipLeft ||
			anchorRect.left >= clipping.clipRight
		) {
			return { isHidden: true, y: computedY };
		}
		// 卡片顶部 44px 右上角槽位中心已被顶沿或顶 rail 滚出遮盖（露出不足半个触控目标）时，隐藏悬浮操作条。
		if (anchorRect.top + 22 < clipping.clipTop) {
			return { isHidden: true, y: computedY };
		}
		// 存在吸顶/吸底分组 rail，或卡片顶边已向上滚入滚动容器顶沿时，将浮层 y 钳制到有效可视区，绝不覆盖 rail 或列表上方页头/Pinned 区。
		// 未滚出顶沿且无顶 rail 的首卡保留原有向上偏移，不破坏首卡零顶边距契约。
		const toolbarHeight = toolbar.getBoundingClientRect().height;
		if (clipping.topRailBottom !== null) {
			clampedY = Math.max(clampedY, clipping.topRailBottom);
		} else if (anchorRect.top < clipping.clipTop - 2) {
			clampedY = Math.max(clampedY, clipping.clipTop);
		}
		if (clipping.bottomRailTop !== null && toolbarHeight > 0) {
			clampedY = Math.min(clampedY, clipping.bottomRailTop - toolbarHeight);
		}
		if (
			clipping.topRailBottom !== null &&
			clipping.bottomRailTop !== null &&
			toolbarHeight > 0 &&
			clipping.bottomRailTop - clipping.topRailBottom < toolbarHeight
		) {
			return { isHidden: true, y: clampedY };
		}
		if (clipping.topRailBottom !== null && clampedY < clipping.topRailBottom - 0.5) {
			return { isHidden: true, y: clampedY };
		}
	}

	return { isHidden: referenceHiddenFromFloatingUi, y: clampedY };
}

/** Portal 仍归原卡所有；卸载与形态切换时，焦点接力同时查卡内 DOM 和动作组。 */
export function getTaskCardDomRootsIncludingPortalledActionToolbars(source: HTMLElement): HTMLElement[] {
	return [
		source,
		...[...source.querySelectorAll<HTMLElement>("[data-task-card-action-toolbar-placeholder]")].flatMap(
			(placeholder) => {
				const toolbar = source.ownerDocument.getElementById(placeholder.getAttribute("aria-owns") ?? "");
				return toolbar && !source.contains(toolbar) ? [toolbar] : [];
			},
		),
	];
}

export function focusTaskCardKeyboardEntryIncludingPortalledActionToolbars(
	source: HTMLElement,
	selector: string,
): void {
	for (const root of getTaskCardDomRootsIncludingPortalledActionToolbars(source)) {
		for (const entry of Array.from(root.querySelectorAll<HTMLElement>(selector))) {
			const hiddenAncestor = entry.closest("[hidden]");
			const isCollapsedToolbarAction =
				hiddenAncestor?.hasAttribute("data-task-card-action-toolbar-expanded-actions") === true &&
				hiddenAncestor.parentElement?.closest("[hidden]") === null;
			if (
				(hiddenAncestor && !isCollapsedToolbarAction) ||
				(entry.closest("[inert]") && entry.closest("[inert]") !== root)
			)
				continue;
			const owningToolbar = entry.closest<HTMLElement>("[data-task-card-primary-actions]");
			if (root === source && !isCollapsedToolbarAction) {
				entry.focus({ preventScroll: true });
				return;
			}
			const toolbarId = root !== source ? root.id : owningToolbar?.id;
			const placeholder = [
				...source.querySelectorAll<HTMLElement>("[data-task-card-action-toolbar-placeholder]"),
			].find(
				(element) =>
					(!toolbarId || element.getAttribute("aria-owns") === toolbarId) && !element.closest("[hidden], [inert]"),
			);
			if (!placeholder) continue;
			placeholder.dataset.requestedTaskCardActionKeyboardEntrySelector = selector;
			placeholder.focus({ preventScroll: true });
			return;
		}
	}
}

/** 浮动动作只覆盖内容，不进入卡片或滚动容器的几何；行内触屏卡头沿用原布局。 */
export function TaskCardActionToolbar({
	sourceCardAnchorElementRef,
	isSourceCardInteractionActive = false,
	isCompactTaskRow = false,
	actionToolbarRightInsetPx = 0,
	usesDocumentFlowActionToolbar = false,
	hidden = false,
	children,
}: {
	sourceCardAnchorElementRef: RefObject<HTMLElement | null>;
	isSourceCardInteractionActive?: boolean;
	isCompactTaskRow?: boolean;
	actionToolbarRightInsetPx?: number;
	usesDocumentFlowActionToolbar?: boolean;
	hidden?: boolean;
	children: ReactNode;
}) {
	const taskCardActionToolbarDomId = useId();
	const inlineKeyboardEntryPlaceholderElementRef = useRef<HTMLSpanElement>(null);
	const taskCardActionToolbarElementRef = useRef<HTMLDivElement>(null);
	const touchActionToolbarDisclosureButtonRef = useRef<HTMLButtonElement>(null);
	const [actionToolbarPortalContainer, setActionToolbarPortalContainer] = useState<HTMLElement>(document.body);
	const forwardTaskCardActionToolbarWheelScrollRef = useTaskCardPortalWheelScrollForwarding(
		sourceCardAnchorElementRef,
		taskCardActionToolbarElementRef,
	);
	const [isPointerOverSourceCard, setIsPointerOverSourceCard] = useState(false);
	const [isPointerOverActionToolbar, setIsPointerOverActionToolbar] = useState(false);
	const [hasActionToolbarKeyboardFocus, setHasActionToolbarKeyboardFocus] = useState(false);
	const requestedActionToolbarKeyboardEntryRef = useRef<{
		selector: string;
		enterFromLastAction: boolean;
	} | null>(null);
	const isReturningFocusToInlineTabOrderRef = useRef(false);
	const shouldRestoreFocusToTouchDisclosureButtonRef = useRef(false);
	const shouldFocusExpandedTouchDisclosureButtonRef = useRef(false);
	const usesTouchActionToolbar = useMedia("(hover: none), (pointer: coarse)", false);
	// 未显式切换时沿用长按展开等宿主交互；收起后不被同一次交互重新撑开。
	const [explicitTouchActionToolbarExpansion, setExplicitTouchActionToolbarExpansion] = useState<boolean | null>(null);
	const areActionToolbarActionsExpanded =
		usesDocumentFlowActionToolbar ||
		!usesTouchActionToolbar ||
		hasActionToolbarKeyboardFocus ||
		(explicitTouchActionToolbarExpansion ?? isSourceCardInteractionActive);
	// 触屏收起态直接留在卡片内（position: absolute），零 Portal、零 autoUpdate，随合成器滚动零滞后且自然受吸顶 rail 遮挡；
	// 点开后切入 Portal，保证列表 scrollHeight 不变且按钮不被窄卡裁切。
	const usesInlineAnchoredCollapsedTouchToolbar =
		!usesDocumentFlowActionToolbar && usesTouchActionToolbar && !areActionToolbarActionsExpanded;
	const usesPortalledFloatingToolbar = !usesDocumentFlowActionToolbar && !usesInlineAnchoredCollapsedTouchToolbar;
	const isTaskCardActionToolbarVisible =
		isSourceCardInteractionActive ||
		isPointerOverSourceCard ||
		isPointerOverActionToolbar ||
		hasActionToolbarKeyboardFocus ||
		usesTouchActionToolbar;

	useLayoutEffect(() => {
		if (!areActionToolbarActionsExpanded && shouldRestoreFocusToTouchDisclosureButtonRef.current) {
			shouldRestoreFocusToTouchDisclosureButtonRef.current = false;
			touchActionToolbarDisclosureButtonRef.current?.focus({ preventScroll: true });
		} else if (areActionToolbarActionsExpanded && shouldFocusExpandedTouchDisclosureButtonRef.current) {
			const toolbar = taskCardActionToolbarElementRef.current;
			if (!usesPortalledFloatingToolbar || toolbar?.style.visibility === "visible") {
				shouldFocusExpandedTouchDisclosureButtonRef.current = false;
				touchActionToolbarDisclosureButtonRef.current?.focus({ preventScroll: true });
			}
		}
	}, [areActionToolbarActionsExpanded, usesPortalledFloatingToolbar]);

	useEffect(() => {
		if (usesDocumentFlowActionToolbar || !usesTouchActionToolbar || !areActionToolbarActionsExpanded) return;
		const collapseExpandedTouchActions = () => {
			const toolbar = taskCardActionToolbarElementRef.current;
			setExplicitTouchActionToolbarExpansion(false);
			setHasActionToolbarKeyboardFocus(false);
			if (document.activeElement instanceof HTMLElement && toolbar?.contains(document.activeElement)) {
				document.activeElement.blur();
			}
		};
		const dismissTouchActions = (event: PointerEvent) => {
			const toolbar = taskCardActionToolbarElementRef.current;
			if (isSourceCardInteractionActive || !(event.target instanceof Node) || toolbar?.contains(event.target))
				return;
			// 先让子浮层处理关闭和回焦；编辑器内点按不算返回列表。
			if (
				(event.target instanceof Element && event.target.closest(TASK_CARD_ACTION_TOOLBAR_OVERLAY_SELECTOR)) ||
				document.activeElement?.closest(TASK_CARD_ACTION_TOOLBAR_OVERLAY_SELECTOR)
			)
				return;
			collapseExpandedTouchActions();
		};
		const dismissTouchActionsOnAncestorScroll = (event: Event) => {
			const anchor = sourceCardAnchorElementRef.current;
			const toolbar = taskCardActionToolbarElementRef.current;
			const target = event.target;
			if (isSourceCardInteractionActive || !anchor || !(target instanceof Node) || toolbar?.contains(target)) return;
			if (
				(target instanceof Element && target.closest(TASK_CARD_ACTION_TOOLBAR_OVERLAY_SELECTOR)) ||
				document.activeElement?.closest(TASK_CARD_ACTION_TOOLBAR_OVERLAY_SELECTOR)
			)
				return;
			if (
				target === document ||
				target === document.documentElement ||
				target === document.body ||
				target.contains(anchor)
			) {
				collapseExpandedTouchActions();
			}
		};
		// 捕获阶段监听：点另一张卡的 `...`（其 onPointerDown 会 stopPropagation）时，仍能先收起当前展开的操作条。
		document.addEventListener("pointerdown", dismissTouchActions, true);
		document.addEventListener("scroll", dismissTouchActionsOnAncestorScroll, true);
		return () => {
			document.removeEventListener("pointerdown", dismissTouchActions, true);
			document.removeEventListener("scroll", dismissTouchActionsOnAncestorScroll, true);
		};
	}, [
		sourceCardAnchorElementRef,
		usesDocumentFlowActionToolbar,
		usesTouchActionToolbar,
		areActionToolbarActionsExpanded,
		isSourceCardInteractionActive,
	]);

	useEffect(() => {
		const anchor = sourceCardAnchorElementRef.current;
		if (usesDocumentFlowActionToolbar || !anchor) return;
		// PDV 保持最前时沿用其堆叠上下文，菜单和对话框仍由原有面板降层机制处理。
		setActionToolbarPortalContainer(
			anchor.closest<HTMLElement>(".kb-viewport-bottom-verification-floating-panel") ?? document.body,
		);
		const enter = () => setIsPointerOverSourceCard(true);
		const leave = () => setIsPointerOverSourceCard(false);
		anchor.addEventListener("pointerenter", enter);
		anchor.addEventListener("pointerleave", leave);
		return () => {
			anchor.removeEventListener("pointerenter", enter);
			anchor.removeEventListener("pointerleave", leave);
		};
	}, [sourceCardAnchorElementRef, usesDocumentFlowActionToolbar]);

	useEffect(() => {
		const anchor = sourceCardAnchorElementRef.current;
		const toolbar = taskCardActionToolbarElementRef.current;
		if (!usesPortalledFloatingToolbar || hidden || !isTaskCardActionToolbarVisible || !anchor || !toolbar) return;
		let isPositionObservationDisposed = false;
		const updateFloatingToolbarPosition = () => {
			void computePosition(anchor, toolbar, {
				strategy: "fixed",
				placement: "top-end",
				middleware: [
					offset(({ rects }) => ({
						mainAxis: (isCompactTaskRow ? 12 : 6) - rects.floating.height,
						crossAxis: -actionToolbarRightInsetPx,
					})),
					shift({ boundary: [], padding: 4, crossAxis: true }),
					hide({ strategy: "referenceHidden" }),
				],
			}).then(({ x, y, middlewareData }) => {
				if (isPositionObservationDisposed) return;
				const resolved = resolvePortalledToolbarVisibilityAndY({
					anchor,
					toolbar,
					computedY: y,
					referenceHiddenFromFloatingUi: Boolean(middlewareData.hide?.referenceHidden),
				});
				Object.assign(toolbar.style, {
					left: `${x}px`,
					top: `${resolved.y}px`,
					visibility: resolved.isHidden ? "hidden" : "visible",
					pointerEvents: resolved.isHidden ? "none" : "",
				});
				const requestedActionToolbarKeyboardEntry = requestedActionToolbarKeyboardEntryRef.current;
				if (
					!resolved.isHidden &&
					requestedActionToolbarKeyboardEntry &&
					document.activeElement === inlineKeyboardEntryPlaceholderElementRef.current
				) {
					requestedActionToolbarKeyboardEntryRef.current = null;
					[...toolbar.querySelectorAll<HTMLElement>(requestedActionToolbarKeyboardEntry.selector)]
						.at(requestedActionToolbarKeyboardEntry.enterFromLastAction ? -1 : 0)
						?.focus({ preventScroll: true });
				} else if (!resolved.isHidden && shouldFocusExpandedTouchDisclosureButtonRef.current) {
					shouldFocusExpandedTouchDisclosureButtonRef.current = false;
					touchActionToolbarDisclosureButtonRef.current?.focus({ preventScroll: true });
				}
			});
		};
		const stopObservingActionToolbarPosition = autoUpdate(anchor, toolbar, updateFloatingToolbarPosition);
		const observedResizeTargets = new Set<HTMLElement>();
		const resizeObserver =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(() => {
						if (!isPositionObservationDisposed) updateFloatingToolbarPosition();
					});
		const observedHeaderRails = new Set<HTMLElement>();
		const registerHeaderRailObservers = (railHost: HTMLElement, mutationObserver: MutationObserver) => {
			for (const headerRail of Array.from(
				railHost.querySelectorAll<HTMLElement>(":scope > .kb-stage-header-rail"),
			)) {
				if (headerRail === toolbar || toolbar.contains(headerRail) || observedHeaderRails.has(headerRail)) continue;
				observedHeaderRails.add(headerRail);
				mutationObserver.observe(headerRail, {
					attributes: true,
					attributeFilter: ["hidden", "class", "style", "data-edge"],
					childList: true,
					subtree: true,
				});
				if (resizeObserver && !observedResizeTargets.has(headerRail)) {
					observedResizeTargets.add(headerRail);
					resizeObserver.observe(headerRail);
				}
			}
		};
		const railHostsToObserve: HTMLElement[] = [];
		const visibilityMutationObserver =
			typeof MutationObserver === "undefined"
				? null
				: new MutationObserver((_records, observer) => {
						if (isPositionObservationDisposed) return;
						for (const railHost of railHostsToObserve) {
							registerHeaderRailObservers(railHost, observer);
						}
						updateFloatingToolbarPosition();
					});
		if (visibilityMutationObserver) {
			// 先合并同一节点上的 attributes 与 childList 配置，避免祖先链遍历二次 observe 覆盖掉 railHost 的 childList。
			const mutationOptionsByTarget = new Map<HTMLElement, MutationObserverInit>();
			const ancestorAttributeFilter = [
				"hidden",
				"inert",
				"class",
				"style",
				"data-cross-project-focused-task-pin-state",
			];
			const mergeTargetOptions = (target: HTMLElement, next: MutationObserverInit) => {
				if (target === toolbar || toolbar.contains(target)) return;
				const existing = mutationOptionsByTarget.get(target);
				if (!existing) {
					mutationOptionsByTarget.set(target, { ...next });
					return;
				}
				if (next.attributes) {
					existing.attributes = true;
					existing.attributeFilter = Array.from(
						new Set([...(existing.attributeFilter ?? []), ...(next.attributeFilter ?? [])]),
					);
				}
				if (next.childList) existing.childList = true;
				if (next.subtree) existing.subtree = true;
			};
			for (
				let current: HTMLElement | null = anchor;
				current && current !== document.body;
				current = current.parentElement
			) {
				mergeTargetOptions(current, {
					attributes: true,
					attributeFilter: ancestorAttributeFilter,
				});
				if (current !== anchor && isOverflowClippingStyle(getComputedStyle(current))) {
					if (resizeObserver && !observedResizeTargets.has(current)) {
						observedResizeTargets.add(current);
						resizeObserver.observe(current);
					}
					const railHost: HTMLElement | null = current.parentElement;
					if (railHost && railHost !== toolbar && !toolbar.contains(railHost)) {
						mergeTargetOptions(railHost, { childList: true });
						if (!railHostsToObserve.includes(railHost)) railHostsToObserve.push(railHost);
					}
				}
			}
			for (const [target, options] of mutationOptionsByTarget) {
				visibilityMutationObserver.observe(target, options);
			}
			for (const railHost of railHostsToObserve) {
				registerHeaderRailObservers(railHost, visibilityMutationObserver);
			}
		}
		return () => {
			isPositionObservationDisposed = true;
			stopObservingActionToolbarPosition();
			visibilityMutationObserver?.disconnect();
			resizeObserver?.disconnect();
		};
	}, [
		sourceCardAnchorElementRef,
		usesPortalledFloatingToolbar,
		hidden,
		isTaskCardActionToolbarVisible,
		isCompactTaskRow,
		actionToolbarRightInsetPx,
		actionToolbarPortalContainer,
		areActionToolbarActionsExpanded,
	]);

	const toolbar = (
		<div
			id={taskCardActionToolbarDomId}
			ref={forwardTaskCardActionToolbarWheelScrollRef}
			data-task-card-primary-actions=""
			hidden={hidden}
			data-task-card-action-toolbar-disclosure-state={areActionToolbarActionsExpanded ? "expanded" : "collapsed"}
			data-task-card-action-toolbar-state={
				!hidden && (usesDocumentFlowActionToolbar || isTaskCardActionToolbarVisible) ? "visible" : "hidden"
			}
			style={usesPortalledFloatingToolbar ? { left: 0, top: 0, visibility: "hidden" } : undefined}
			{...{ inert: usesPortalledFloatingToolbar && !isTaskCardActionToolbarVisible ? "" : undefined }}
			onPointerEnter={() => setIsPointerOverActionToolbar(true)}
			onPointerLeave={() => setIsPointerOverActionToolbar(false)}
			onFocusCapture={(event) => {
				const isActionFocused = !touchActionToolbarDisclosureButtonRef.current?.contains(event.target);
				setHasActionToolbarKeyboardFocus(isActionFocused);
				if (usesTouchActionToolbar && isActionFocused) setExplicitTouchActionToolbarExpansion(true);
			}}
			onBlurCapture={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setHasActionToolbarKeyboardFocus(false);
			}}
			onKeyDown={(event) => {
				if (
					usesTouchActionToolbar &&
					!usesDocumentFlowActionToolbar &&
					event.key === "Escape" &&
					!event.defaultPrevented &&
					event.currentTarget.contains(event.target as Node)
				) {
					event.preventDefault();
					event.stopPropagation();
					shouldRestoreFocusToTouchDisclosureButtonRef.current = true;
					setExplicitTouchActionToolbarExpansion(false);
					setHasActionToolbarKeyboardFocus(false);
					if (!areActionToolbarActionsExpanded) {
						shouldRestoreFocusToTouchDisclosureButtonRef.current = false;
						touchActionToolbarDisclosureButtonRef.current?.focus({ preventScroll: true });
					}
					return;
				}
				if (
					usesDocumentFlowActionToolbar ||
					event.key !== "Tab" ||
					!event.currentTarget.contains(event.target as Node)
				)
					return;
				const actionToolbarKeyboardEntryElements = [
					...event.currentTarget.querySelectorAll<HTMLElement>(TASK_CARD_ACTION_TOOLBAR_KEYBOARD_ENTRY_SELECTOR),
				];
				if (
					event.target !== touchActionToolbarDisclosureButtonRef.current &&
					event.target !==
						(event.shiftKey ? actionToolbarKeyboardEntryElements[0] : actionToolbarKeyboardEntryElements.at(-1))
				)
					return;
				// 让浏览器从原位置继续 Tab，而不是跳往 body 尾部的下一份 Portal。
				isReturningFocusToInlineTabOrderRef.current = true;
				inlineKeyboardEntryPlaceholderElementRef.current?.focus({ preventScroll: true });
				isReturningFocusToInlineTabOrderRef.current = false;
			}}
			className={
				hidden
					? usesDocumentFlowActionToolbar
						? undefined
						: "kb-task-card-floating-actions"
					: cn(
							"kb-task-card-primary-actions",
							usesDocumentFlowActionToolbar
								? "order-last mt-2 flex flex-wrap items-center gap-0.5"
								: usesInlineAnchoredCollapsedTouchToolbar
									? "kb-task-card-floating-actions absolute top-0 right-0 z-10 flex items-center"
									: "kb-task-card-floating-actions fixed z-40 flex max-w-[calc(100vw-8px)] flex-wrap items-center gap-0.5 rounded-md bg-surface-3 px-0.5 shadow-sm transition-opacity motion-reduce:transition-none",
							usesPortalledFloatingToolbar && !isTaskCardActionToolbarVisible && "pointer-events-none opacity-0",
						)
			}
		>
			<div
				id={`${taskCardActionToolbarDomId}-expanded-actions`}
				data-task-card-action-toolbar-expanded-actions=""
				hidden={!areActionToolbarActionsExpanded}
				className={areActionToolbarActionsExpanded ? "contents" : "hidden"}
			>
				{children}
			</div>
			{usesTouchActionToolbar && !usesDocumentFlowActionToolbar ? (
				<Button
					ref={touchActionToolbarDisclosureButtonRef}
					data-task-card-touch-actions-disclosure=""
					aria-label={areActionToolbarActionsExpanded ? "收起任务操作" : "显示任务操作"}
					aria-expanded={areActionToolbarActionsExpanded}
					aria-controls={`${taskCardActionToolbarDomId}-expanded-actions`}
					tabIndex={-1}
					variant="ghost"
					size="xs"
					className={
						usesInlineAnchoredCollapsedTouchToolbar
							? "text-text-secondary hover:bg-surface-3/80 hover:text-text-primary"
							: undefined
					}
					icon={areActionToolbarActionsExpanded ? <X size={16} /> : <Ellipsis size={16} />}
					onPointerDown={(event) => event.stopPropagation()}
					onClick={(event) => {
						event.stopPropagation();
						const willExpand = !areActionToolbarActionsExpanded;
						if (
							willExpand &&
							(event.detail === 0 || document.activeElement === touchActionToolbarDisclosureButtonRef.current)
						) {
							shouldFocusExpandedTouchDisclosureButtonRef.current = true;
						}
						setHasActionToolbarKeyboardFocus(false);
						setExplicitTouchActionToolbarExpansion(willExpand);
					}}
				/>
			) : null}
		</div>
	);
	return usesDocumentFlowActionToolbar ? (
		toolbar
	) : (
		<>
			<span
				ref={inlineKeyboardEntryPlaceholderElementRef}
				data-task-card-action-toolbar-placeholder=""
				aria-owns={taskCardActionToolbarDomId}
				hidden={hidden}
				tabIndex={hidden ? -1 : 0}
				className="sr-only"
				onBlur={(event) => {
					if (!taskCardActionToolbarElementRef.current?.contains(event.relatedTarget)) {
						requestedActionToolbarKeyboardEntryRef.current = null;
						setHasActionToolbarKeyboardFocus(false);
					}
				}}
				onFocus={(event) => {
					if (isReturningFocusToInlineTabOrderRef.current) return;
					const explicitSelector = event.currentTarget.dataset.requestedTaskCardActionKeyboardEntrySelector;
					const selector = explicitSelector ?? TASK_CARD_ACTION_TOOLBAR_KEYBOARD_ENTRY_SELECTOR;
					// 来源位于行内入口之后时，从末项接回反向 Tab；显式交接仍按指定按钮进入。
					const enterFromLastAction =
						!explicitSelector &&
						event.relatedTarget instanceof Node &&
						(event.currentTarget.compareDocumentPosition(event.relatedTarget) &
							Node.DOCUMENT_POSITION_FOLLOWING) !==
							0;
					delete event.currentTarget.dataset.requestedTaskCardActionKeyboardEntrySelector;
					requestedActionToolbarKeyboardEntryRef.current = { selector, enterFromLastAction };
					setHasActionToolbarKeyboardFocus(true);
					if (usesTouchActionToolbar) setExplicitTouchActionToolbarExpansion(true);
					if (
						usesPortalledFloatingToolbar &&
						areActionToolbarActionsExpanded &&
						isTaskCardActionToolbarVisible &&
						taskCardActionToolbarElementRef.current?.style.visibility === "visible"
					) {
						requestedActionToolbarKeyboardEntryRef.current = null;
						[...taskCardActionToolbarElementRef.current.querySelectorAll<HTMLElement>(selector)]
							.at(enterFromLastAction ? -1 : 0)
							?.focus({ preventScroll: true });
					}
				}}
			/>
			{usesInlineAnchoredCollapsedTouchToolbar ? toolbar : createPortal(toolbar, actionToolbarPortalContainer)}
		</>
	);
}
