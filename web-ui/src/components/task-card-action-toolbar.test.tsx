import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	focusTaskCardKeyboardEntryIncludingPortalledActionToolbars,
	TaskCardActionToolbar,
} from "./task-card-action-toolbar";

const positioning = vi.hoisted(() => ({
	resolvePendingPositions: [] as Array<(position: { x: number; y: number; middlewareData: object }) => void>,
	autoUpdate: vi.fn(),
	stopObserving: vi.fn(),
}));
const inputDevice = vi.hoisted(() => ({ usesTouchActionToolbar: false }));
vi.mock("@/utils/react-use", () => ({ useMedia: () => inputDevice.usesTouchActionToolbar }));
vi.mock("@floating-ui/dom", () => ({
	autoUpdate: (anchor: HTMLElement, toolbar: HTMLElement, update: () => void) => {
		positioning.autoUpdate(anchor, toolbar);
		update();
		return positioning.stopObserving;
	},
	computePosition: () => new Promise((resolve) => positioning.resolvePendingPositions.push(resolve)),
	offset: () => ({}),
	shift: () => ({}),
	hide: () => ({}),
}));

function Harness({ isSourceCardInteractionActive = false, hidden = false, onCardClick = () => {} } = {}) {
	const anchorRef = useRef<HTMLDivElement>(null);
	return (
		<>
			<button type="button" data-testid="before">
				前一个控件
			</button>
			<div ref={anchorRef} data-testid="source" onClick={onCardClick}>
				<TaskCardActionToolbar
					sourceCardAnchorElementRef={anchorRef}
					isSourceCardInteractionActive={isSourceCardInteractionActive}
					hidden={hidden}
				>
					<button type="button">第一个动作</button>
					<button type="button" data-testid="expansion-toggle">
						保持展开
					</button>
				</TaskCardActionToolbar>
			</div>
			<button type="button" data-testid="outside">
				其他控件
			</button>
		</>
	);
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	positioning.resolvePendingPositions.length = 0;
	positioning.autoUpdate.mockClear();
	positioning.stopObserving.mockClear();
	inputDevice.usesTouchActionToolbar = false;
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	act(() => root.render(<Harness />));
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("隐藏动作组位于 body Portal，卡内只留无布局占位的键盘入口", () => {
	const toolbar = document.querySelector<HTMLElement>("[data-task-card-primary-actions]")!;
	expect(toolbar.parentElement).toBe(document.body);
	expect(toolbar.hasAttribute("inert")).toBe(true);
	expect(container.querySelector("[data-task-card-primary-actions]")).toBeNull();
	expect(container.querySelector("[data-task-card-action-toolbar-placeholder]")?.className).toBe("sr-only");
});

it("异步定位完成后才交接指定按钮的键盘焦点", async () => {
	const source = container.querySelector<HTMLElement>('[data-testid="source"]')!;
	act(() => focusTaskCardKeyboardEntryIncludingPortalledActionToolbars(source, '[data-testid="expansion-toggle"]'));
	expect(document.activeElement?.hasAttribute("data-task-card-action-toolbar-placeholder")).toBe(true);
	await act(async () => {
		positioning.resolvePendingPositions.shift()?.({ x: 10, y: 20, middlewareData: {} });
	});
	expect(document.activeElement).toBe(document.querySelector('[data-testid="expansion-toggle"]'));
});

it.each([false, true])("反向进入工具栏时聚焦最后动作，已定位=%s", async (isAlreadyPositioned) => {
	const source = container.querySelector<HTMLElement>('[data-testid="source"]')!;
	if (isAlreadyPositioned) {
		act(() => source.dispatchEvent(new Event("pointerenter")));
		await act(async () => {
			positioning.resolvePendingPositions.shift()?.({ x: 10, y: 20, middlewareData: {} });
		});
	}
	act(() => container.querySelector<HTMLElement>('[data-testid="outside"]')?.focus());
	act(() => container.querySelector<HTMLElement>("[data-task-card-action-toolbar-placeholder]")?.focus());
	await act(async () => {
		positioning.resolvePendingPositions.shift()?.({ x: 10, y: 20, middlewareData: {} });
	});
	expect(document.activeElement).toBe(document.querySelector('[data-testid="expansion-toggle"]'));
});

it("正向进入工具栏仍聚焦第一动作", async () => {
	act(() => container.querySelector<HTMLElement>('[data-testid="before"]')?.focus());
	act(() => container.querySelector<HTMLElement>("[data-task-card-action-toolbar-placeholder]")?.focus());
	await act(async () => {
		positioning.resolvePendingPositions.shift()?.({ x: 10, y: 20, middlewareData: {} });
	});
	expect(document.activeElement?.textContent).toBe("第一个动作");
});

it("指定动作的程序化交接优先于反向来源位置", async () => {
	const source = container.querySelector<HTMLElement>('[data-testid="source"]')!;
	act(() => container.querySelector<HTMLElement>('[data-testid="outside"]')?.focus());
	act(() => focusTaskCardKeyboardEntryIncludingPortalledActionToolbars(source, "button"));
	await act(async () => {
		positioning.resolvePendingPositions.shift()?.({ x: 10, y: 20, middlewareData: {} });
	});
	expect(document.activeElement?.textContent).toBe("第一个动作");
});

it("定位期间用户已移走焦点时不抢回焦点，并停止位置监听", async () => {
	act(() => container.querySelector<HTMLElement>("[data-task-card-action-toolbar-placeholder]")?.focus());
	const outside = container.querySelector<HTMLElement>('[data-testid="outside"]')!;
	act(() => outside.focus());
	await act(async () => {
		positioning.resolvePendingPositions.shift()?.({ x: 10, y: 20, middlewareData: {} });
	});
	expect(document.activeElement).toBe(outside);
	expect(positioning.stopObserving).toHaveBeenCalled();
	expect(
		document.querySelector("[data-task-card-primary-actions]")?.getAttribute("data-task-card-action-toolbar-state"),
	).toBe("hidden");
});

it("触屏默认收起态留在卡内原位且不启动 autoUpdate，展开后切入 body Portal，收起不触发来源卡导航", () => {
	inputDevice.usesTouchActionToolbar = true;
	positioning.autoUpdate.mockClear();
	const onCardClick = vi.fn();
	act(() => root.render(<Harness onCardClick={onCardClick} />));
	const source = container.querySelector<HTMLElement>('[data-testid="source"]')!;
	const collapsedToolbar = source.querySelector<HTMLElement>("[data-task-card-primary-actions]")!;
	expect(collapsedToolbar).not.toBeNull();
	expect(collapsedToolbar.parentElement).toBe(source);
	expect(positioning.autoUpdate).not.toHaveBeenCalled();
	expect(collapsedToolbar.querySelector<HTMLElement>("[data-task-card-action-toolbar-expanded-actions]")?.hidden).toBe(
		true,
	);
	expect(collapsedToolbar.hasAttribute("inert")).toBe(false);
	const collapsedDisclosure = collapsedToolbar.querySelector<HTMLButtonElement>(
		"[data-task-card-touch-actions-disclosure]",
	)!;
	expect(collapsedDisclosure.getAttribute("aria-expanded")).toBe("false");

	act(() => collapsedDisclosure.click());
	const expandedToolbar = document.querySelector<HTMLElement>("[data-task-card-primary-actions]")!;
	expect(expandedToolbar.parentElement).toBe(document.body);
	expect(positioning.autoUpdate).toHaveBeenCalledTimes(1);
	expect(expandedToolbar.querySelector<HTMLElement>("[data-task-card-action-toolbar-expanded-actions]")?.hidden).toBe(
		false,
	);
	const expandedDisclosure = expandedToolbar.querySelector<HTMLButtonElement>(
		"[data-task-card-touch-actions-disclosure]",
	)!;
	expect(expandedDisclosure.getAttribute("aria-expanded")).toBe("true");

	act(() => expandedDisclosure.click());
	const recollapsedToolbar = source.querySelector<HTMLElement>("[data-task-card-primary-actions]")!;
	expect(recollapsedToolbar.parentElement).toBe(source);
	expect(
		recollapsedToolbar.querySelector<HTMLElement>("[data-task-card-action-toolbar-expanded-actions]")?.hidden,
	).toBe(true);
	expect(onCardClick).not.toHaveBeenCalled();
});

it("触屏显式收起后仍可按指定动作接入键盘，Escape 归还触屏入口", async () => {
	inputDevice.usesTouchActionToolbar = true;
	act(() => root.render(<Harness />));
	const source = container.querySelector<HTMLElement>('[data-testid="source"]')!;
	act(() => document.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")?.click());
	act(() => document.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")?.click());
	act(() => focusTaskCardKeyboardEntryIncludingPortalledActionToolbars(source, '[data-testid="expansion-toggle"]'));
	expect(document.activeElement?.hasAttribute("data-task-card-action-toolbar-placeholder")).toBe(true);
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 20, middlewareData: {} });
		}
	});
	const action = document.querySelector<HTMLButtonElement>('[data-testid="expansion-toggle"]')!;
	expect(document.activeElement).toBe(action);
	act(() => action.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
	const recollapsedDisclosure = source.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")!;
	expect(document.activeElement).toBe(recollapsedDisclosure);
	expect(recollapsedDisclosure.getAttribute("aria-expanded")).toBe("false");
	act(() => recollapsedDisclosure.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
	expect(document.activeElement?.hasAttribute("data-task-card-action-toolbar-placeholder")).toBe(true);
	expect(recollapsedDisclosure.getAttribute("aria-expanded")).toBe("false");
});

it("触屏外部点按收起动作，但来源子浮层交互期间保留入口", () => {
	inputDevice.usesTouchActionToolbar = true;
	act(() => root.render(<Harness />));
	const outside = container.querySelector<HTMLElement>('[data-testid="outside"]')!;
	act(() => document.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")?.click());
	const expandedAction = document.querySelector<HTMLButtonElement>('[data-testid="expansion-toggle"]')!;
	act(() => expandedAction.focus());
	act(() => root.render(<Harness isSourceCardInteractionActive />));
	act(() => outside.dispatchEvent(new Event("pointerdown", { bubbles: true })));
	expect(
		document
			.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")
			?.getAttribute("aria-expanded"),
	).toBe("true");
	act(() => root.render(<Harness />));
	act(() => outside.dispatchEvent(new Event("pointerdown", { bubbles: true })));
	expect(
		document
			.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")
			?.getAttribute("aria-expanded"),
	).toBe("false");
	expect(document.activeElement).not.toBe(expandedAction);
});

it("触屏在外置对话框内点按或关闭对话框时保留工具栏，原按钮仍可接回焦点", () => {
	inputDevice.usesTouchActionToolbar = true;
	act(() => root.render(<Harness />));
	const dialog = container.appendChild(document.createElement("div"));
	dialog.setAttribute("role", "dialog");
	const editor = dialog.appendChild(document.createElement("input"));
	act(() => document.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")?.click());
	const expandedAction = document.querySelector<HTMLButtonElement>('[data-testid="expansion-toggle"]')!;
	act(() => editor.dispatchEvent(new Event("pointerdown", { bubbles: true })));
	expect(
		document
			.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")
			?.getAttribute("aria-expanded"),
	).toBe("true");
	act(() => editor.focus());
	act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
	expect(
		document
			.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")
			?.getAttribute("aria-expanded"),
	).toBe("true");
	dialog.remove();
	act(() => expandedAction.focus());
	expect(document.activeElement).toBe(expandedAction);
});

it("触屏点开另一张卡的 ...（含 stopPropagation）会收起前一张卡，滚动所属容器也自动收起", () => {
	inputDevice.usesTouchActionToolbar = true;
	function TwoCardsHarness() {
		const anchorA = useRef<HTMLDivElement>(null);
		const anchorB = useRef<HTMLDivElement>(null);
		return (
			<div data-testid="scroll-ancestor" style={{ overflowY: "auto" }}>
				<div ref={anchorA} data-testid="card-a">
					<TaskCardActionToolbar sourceCardAnchorElementRef={anchorA}>
						<button type="button">A 动作</button>
					</TaskCardActionToolbar>
				</div>
				<div ref={anchorB} data-testid="card-b">
					<TaskCardActionToolbar sourceCardAnchorElementRef={anchorB}>
						<button type="button">B 动作</button>
					</TaskCardActionToolbar>
				</div>
			</div>
		);
	}
	act(() => root.render(<TwoCardsHarness />));
	const cardA = container.querySelector<HTMLElement>('[data-testid="card-a"]')!;
	const cardB = container.querySelector<HTMLElement>('[data-testid="card-b"]')!;
	act(() => cardA.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")?.click());
	expect(document.querySelectorAll('[data-task-card-action-toolbar-disclosure-state="expanded"]')).toHaveLength(1);

	const cardBDisclosure = cardB.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")!;
	act(() => {
		cardBDisclosure.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		cardBDisclosure.click();
	});
	const expandedToolbars = document.querySelectorAll('[data-task-card-action-toolbar-disclosure-state="expanded"]');
	expect(expandedToolbars).toHaveLength(1);
	expect(expandedToolbars[0]?.textContent).toContain("B 动作");

	act(() => {
		container.querySelector('[data-testid="scroll-ancestor"]')?.dispatchEvent(new Event("scroll"));
	});
	expect(document.querySelectorAll('[data-task-card-action-toolbar-disclosure-state="expanded"]')).toHaveLength(0);
});

it("hidden prop 跳过 autoUpdate，display:none 祖先与被 .kb-stage-header-rail 遮挡时隐藏 Portal", async () => {
	positioning.autoUpdate.mockClear();
	act(() => root.render(<Harness isSourceCardInteractionActive hidden />));
	expect(positioning.autoUpdate).not.toHaveBeenCalled();

	function RailOccludedHarness({ ancestorDisplayNone = false } = {}) {
		const anchorRef = useRef<HTMLDivElement>(null);
		return (
			<div data-testid="rail-host" style={{ position: "relative" }}>
				<div data-testid="scroll-box" style={{ overflowY: "auto" }}>
					<div data-testid="ancestor" style={ancestorDisplayNone ? { display: "none" } : undefined}>
						<div ref={anchorRef} data-testid="occluded-source">
							<TaskCardActionToolbar sourceCardAnchorElementRef={anchorRef} isSourceCardInteractionActive>
								<button type="button">动作</button>
							</TaskCardActionToolbar>
						</div>
					</div>
				</div>
				<div className="kb-stage-header-rail" data-edge="top" data-testid="top-rail" />
			</div>
		);
	}
	act(() => root.render(<RailOccludedHarness ancestorDisplayNone />));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 20, middlewareData: {} });
		}
	});
	const toolbar = document.querySelector<HTMLElement>("[data-task-card-primary-actions]")!;
	expect(toolbar.style.visibility).toBe("hidden");
	expect(toolbar.style.pointerEvents).toBe("none");

	act(() => root.render(<RailOccludedHarness ancestorDisplayNone={false} />));
	const scrollBox = container.querySelector<HTMLElement>('[data-testid="scroll-box"]')!;
	const topRail = container.querySelector<HTMLElement>('[data-testid="top-rail"]')!;
	const occludedSource = container.querySelector<HTMLElement>('[data-testid="occluded-source"]')!;
	Object.defineProperty(scrollBox, "clientHeight", { configurable: true, value: 400 });
	Object.defineProperty(scrollBox, "clientWidth", { configurable: true, value: 300 });
	scrollBox.getBoundingClientRect = () => new DOMRect(0, 100, 300, 400);
	topRail.getBoundingClientRect = () => new DOMRect(0, 100, 300, 40);
	// 卡片顶边落入顶沿 rail 之内且露出不足半个按钮（110 + 22 = 132 < 140），即便仍在 scrollBox 内也必须隐藏。
	occludedSource.getBoundingClientRect = () => new DOMRect(0, 110, 280, 60);
	act(() => occludedSource.setAttribute("class", "recheck"));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 110, middlewareData: {} });
		}
	});
	expect(toolbar.style.visibility).toBe("hidden");
	expect(toolbar.style.pointerEvents).toBe("none");

	// 卡片顶边刚露出顶沿 rail（150 >= 140），原本计算出的浮层 top=138 会盖住 rail（底边 140）：钳制到 140 且保持可见。
	toolbar.getBoundingClientRect = () => new DOMRect(0, 0, 120, 32);
	occludedSource.getBoundingClientRect = () => new DOMRect(0, 150, 280, 60);
	act(() => occludedSource.setAttribute("class", "near-top-rail"));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 138, middlewareData: {} });
		}
	});
	expect(toolbar.style.visibility).toBe("visible");
	expect(toolbar.style.top).toBe("140px");
	expect(toolbar.style.pointerEvents).toBe("");

	// 卡片顶边轻微进入顶 rail（top=130，44px 按钮仍露出 34px），点开浮层不会凭空消失，同样钳制在 rail 下沿 140px。
	occludedSource.getBoundingClientRect = () => new DOMRect(0, 130, 280, 60);
	act(() => occludedSource.setAttribute("class", "slightly-under-rail"));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 120, middlewareData: {} });
		}
	});
	expect(toolbar.style.visibility).toBe("visible");
	expect(toolbar.style.top).toBe("140px");

	// 动态从 railHost 移除顶 rail 时（验证 MutationObserver childList 未被祖先 attributes 观察覆盖），浮层立即重算回可见位置。
	occludedSource.getBoundingClientRect = () => new DOMRect(0, 110, 280, 60);
	act(() => occludedSource.setAttribute("class", "hidden-by-rail"));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 110, middlewareData: {} });
		}
	});
	expect(toolbar.style.visibility).toBe("hidden");
	act(() => topRail.remove());
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 110, middlewareData: {} });
		}
	});
	expect(toolbar.style.visibility).toBe("visible");
	expect(toolbar.style.top).toBe("110px");

	// 无顶沿 rail 时，卡片顶边已向上滚入滚动容器顶沿 10px（90 < 100），浮层顶边钳制到 scrollBox 顶沿 100px，不越界盖住页头/Pinned。
	occludedSource.getBoundingClientRect = () => new DOMRect(0, 90, 280, 60);
	act(() => occludedSource.setAttribute("class", "scrolled-past-top-without-rail"));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 78, middlewareData: {} });
		}
	});
	expect(toolbar.style.visibility).toBe("visible");
	expect(toolbar.style.top).toBe("100px");
});

it("触屏按 Escape 回焦卡内 ... 后，键盘再激活展开切换到 Portal 仍保留焦点；前面隐藏/inert 内联工具栏不截断焦点交接", async () => {
	inputDevice.usesTouchActionToolbar = true;
	function MultiToolbarRowHarness() {
		const hiddenAnchorRef = useRef<HTMLDivElement>(null);
		const visibleAnchorRef = useRef<HTMLDivElement>(null);
		return (
			<div data-testid="row-root">
				<div ref={hiddenAnchorRef} {...{ inert: "" }} hidden>
					<TaskCardActionToolbar sourceCardAnchorElementRef={hiddenAnchorRef} hidden>
						<button type="button" data-testid="expansion-toggle">
							隐藏卡开关
						</button>
					</TaskCardActionToolbar>
				</div>
				<div ref={visibleAnchorRef} data-testid="visible-card">
					<TaskCardActionToolbar sourceCardAnchorElementRef={visibleAnchorRef}>
						<button type="button" data-testid="expansion-toggle">
							可见卡开关
						</button>
					</TaskCardActionToolbar>
				</div>
			</div>
		);
	}
	act(() => root.render(<MultiToolbarRowHarness />));
	const rowRoot = container.querySelector<HTMLElement>('[data-testid="row-root"]')!;
	act(() => focusTaskCardKeyboardEntryIncludingPortalledActionToolbars(rowRoot, '[data-testid="expansion-toggle"]'));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 20, middlewareData: {} });
		}
	});
	const activeVisibleToggle = document.activeElement as HTMLButtonElement | null;
	expect(activeVisibleToggle?.textContent).toBe("可见卡开关");

	// 按 Escape 回到卡内 ...，再模拟键盘激活（detail=0）重新展开到 Portal：焦点移交给新 Portal 按钮而不丢失。
	act(() =>
		activeVisibleToggle?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
		),
	);
	const collapsedDisclosure = container
		.querySelector<HTMLElement>('[data-testid="visible-card"]')!
		.querySelector<HTMLButtonElement>("[data-task-card-touch-actions-disclosure]")!;
	expect(document.activeElement).toBe(collapsedDisclosure);
	act(() => collapsedDisclosure.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
	await act(async () => {
		for (const resolvePosition of positioning.resolvePendingPositions.splice(0)) {
			resolvePosition({ x: 10, y: 20, middlewareData: {} });
		}
	});
	const expandedPortalDisclosure = document.querySelector<HTMLButtonElement>(
		'[data-task-card-action-toolbar-disclosure-state="expanded"] [data-task-card-touch-actions-disclosure]',
	)!;
	expect(document.activeElement).toBe(expandedPortalDisclosure);
});
