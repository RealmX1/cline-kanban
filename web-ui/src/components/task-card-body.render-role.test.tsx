import type { ReactNode } from "react";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteTaskDialog } from "@/components/delete-task-dialog";
import { TaskCardBody, type TaskCardBodyRenderRole } from "@/components/task-card-body";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeInitiative } from "@/runtime/types";
import type { BoardCard } from "@/types";
import { queryTaskCardElementIncludingPortalledActionToolbars } from "../../tests/task-card-action-toolbar-dom-test-queries";

// renderRole 的行为矩阵：同一张卡在界面上可能同时存在多份 DOM，卡体一律不输出 data-task-id /
// data-verification-anchor（统一任务视图里任务的 DOM 身份与锚点在主行上，PDV 条目的在 wrapper 上）。

const workspaceSnapshotMock = vi.hoisted(() => vi.fn());

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: workspaceSnapshotMock,
	useTaskWorkspaceInfoValue: () => null,
}));

function createCard(overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id: "task-1",
		title: "Review API changes",
		prompt: "Review API changes",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: Date.now() - 60_000,
		updatedAt: Date.now(),
		...overrides,
	};
}

let container: HTMLDivElement;
let root: Root;
let previousActEnvironment: boolean | undefined;

// 缺省用 PDV 面板条目副本：它是现存角色里交互最完整的一份（单击进详情、双击改标题、全部动作按钮）。
const FULLY_INTERACTIVE_RENDER_ROLE: TaskCardBodyRenderRole = "task_card_copy_in_post_deploy_verification_panel_entry";

function renderCardBody(props: {
	renderRole?: TaskCardBodyRenderRole;
	card?: BoardCard;
	onRequestPinToTaskPinboard?: (taskId: string) => void;
	onUnpinFromTaskPinboard?: (taskId: string) => void;
	initiatives?: readonly RuntimeInitiative[];
	onSetTaskInitiative?: (taskId: string, initiativeId: string | null) => void;
	onClick?: () => void;
}): HTMLDivElement {
	const { card = createCard(), renderRole = FULLY_INTERACTIVE_RENDER_ROLE, ...rest } = props;
	act(() => root.render(<TaskCardBody card={card} columnId="review" renderRole={renderRole} {...rest} />));
	return container;
}

function cardShell(host: HTMLElement): HTMLElement | null {
	return host.querySelector<HTMLElement>(".kb-board-card-shell");
}

beforeEach(() => {
	workspaceSnapshotMock.mockReturnValue(undefined);
	previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
		.IS_REACT_ACT_ENVIRONMENT;
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	const baseRoot = createRoot(container);
	root = {
		render: (children: ReactNode) => baseRoot.render(<TooltipProvider>{children}</TooltipProvider>),
		unmount: () => baseRoot.unmount(),
	};
});

afterEach(() => {
	act(() => root.unmount());
	vi.useRealTimers();
	vi.restoreAllMocks();
	container.remove();
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
		previousActEnvironment;
});

describe("TaskCardBody 的渲染角色", () => {
	it.each<TaskCardBodyRenderRole>([FULLY_INTERACTIVE_RENDER_ROLE, "task_card_copy_in_related_task_preview"])(
		"删除确认取消延时 Tooltip，首次 Escape 关闭确认框且不触发卡片导航：%s",
		async (renderRole) => {
			vi.useFakeTimers();
			const taskCardPendingDeletion = createCard();
			const requestTaskDeletion = vi.fn();
			const confirmTaskDeletion = vi.fn();
			const activateTaskCard = vi.fn();
			function TaskCardDeleteConfirmationHarness() {
				const [isDeleteTaskDialogOpen, setIsDeleteTaskDialogOpen] = useState(false);
				return (
					<>
						<TaskCardBody
							card={taskCardPendingDeletion}
							columnId="review"
							renderRole={renderRole}
							onClick={activateTaskCard}
							onDeleteTask={(taskId) => {
								requestTaskDeletion(taskId);
								setIsDeleteTaskDialogOpen(true);
							}}
						/>
						<DeleteTaskDialog
							task={isDeleteTaskDialogOpen ? taskCardPendingDeletion : null}
							onCancel={() => setIsDeleteTaskDialogOpen(false)}
							onConfirm={confirmTaskDeletion}
						/>
					</>
				);
			}
			await act(async () => root.render(<TaskCardDeleteConfirmationHarness />));
			await act(async () => cardShell(container)!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
			const deleteTaskButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'[aria-label="Delete task permanently"]',
			)!;
			await act(async () => deleteTaskButton.dispatchEvent(new MouseEvent("pointermove", { bubbles: true })));
			expect(document.querySelector('[role="tooltip"]')).toBeNull();
			const deleteTaskMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
			await act(async () => {
				deleteTaskButton.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
				deleteTaskButton.dispatchEvent(deleteTaskMouseDown);
				deleteTaskButton.click();
			});
			expect(deleteTaskMouseDown.defaultPrevented).toBe(true);
			expect(requestTaskDeletion).toHaveBeenCalledExactlyOnceWith(taskCardPendingDeletion.id);
			expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
			// 等待悬停延时到期，确保 Tooltip 不会在确认框之上补开并抢走首次 Escape。
			await act(async () => vi.advanceTimersByTime(500));
			expect(document.querySelector('[role="tooltip"]')).toBeNull();
			await act(async () =>
				document.activeElement!.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
				),
			);
			expect(document.querySelector('[role="alertdialog"]')).toBeNull();
			expect(confirmTaskDeletion).not.toHaveBeenCalled();
			expect(activateTaskCard).not.toHaveBeenCalled();
		},
	);

	it("关联预览的操作按钮在悬停切换时保持 DOM 身份与键盘焦点", () => {
		act(() =>
			root.render(
				<TaskCardBody
					card={createCard()}
					columnId="backlog"
					renderRole="task_card_copy_in_related_task_preview"
					onOpenTaskEditor={vi.fn()}
				/>,
			),
		);
		const relatedPreviewCardShell = cardShell(container)!;
		const originatingEditTaskButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'[aria-label="Edit task title"]',
		)!;
		act(() => originatingEditTaskButton.focus());
		act(() =>
			relatedPreviewCardShell.dispatchEvent(
				new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }),
			),
		);
		act(() =>
			relatedPreviewCardShell.dispatchEvent(
				new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }),
			),
		);
		expect(queryTaskCardElementIncludingPortalledActionToolbars(container, '[aria-label="Edit task title"]')).toBe(
			originatingEditTaskButton,
		);
		expect(document.activeElement).toBe(originatingEditTaskButton);
	});

	it.each<TaskCardBodyRenderRole>([
		FULLY_INTERACTIVE_RENDER_ROLE,
		"focused_task_card_copy_in_cross_project_task_switcher",
		"focused_task_card_copy_in_mobile_detail_header",
		"expanded_card_copy_in_cross_project_task_switcher_row",
	])("Review 卡片有未提交变化时也不显示 Git 操作按钮：%s", (renderRole) => {
		workspaceSnapshotMock.mockReturnValue({ path: "/isolated/task-1", changedFiles: 2, additions: 3, deletions: 1 });
		const host = renderCardBody({ renderRole });
		const buttonLabels = Array.from(host.querySelectorAll("button"), (button) => button.textContent?.trim());
		expect(buttonLabels).not.toContain("Commit");
		expect(buttonLabels).not.toContain("Open PR");
	});

	it.each<TaskCardBodyRenderRole>([
		"focused_task_card_copy_in_cross_project_task_switcher",
		"focused_task_card_copy_in_mobile_detail_header",
		"expanded_card_copy_in_cross_project_task_switcher_row",
		"task_card_copy_in_post_deploy_verification_panel_entry",
		"task_card_copy_in_related_task_preview",
	])("卡体不输出 data-task-id 与 verification 锚点：%s", (renderRole) => {
		const shell = cardShell(renderCardBody({ renderRole }));
		expect(shell?.getAttribute("data-task-id")).toBeNull();
		expect(shell?.getAttribute("data-verification-anchor")).toBeNull();
	});

	it("手机顶部卡片点击空白不会重新打开任务", () => {
		const onClick = vi.fn();
		const host = renderCardBody({ renderRole: "focused_task_card_copy_in_mobile_detail_header", onClick });
		act(() => cardShell(host)?.click());
		expect(onClick).not.toHaveBeenCalled();
	});

	it("跨项目焦点副本不触发卡级导航或双击编辑，卡片动作仍然可用", () => {
		const onClick = vi.fn();
		const onMoveToValidation = vi.fn();
		act(() =>
			root.render(
				<TaskCardBody
					card={createCard()}
					columnId="review"
					renderRole="focused_task_card_copy_in_cross_project_task_switcher"
					onClick={onClick}
					onSaveTitle={vi.fn()}
					onMoveToValidation={onMoveToValidation}
				/>,
			),
		);
		act(() => {
			cardShell(container)?.click();
			cardShell(container)?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
		});
		expect(onClick).not.toHaveBeenCalled();
		expect(container.querySelector("textarea")).toBeNull();
		act(() =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="Move task to validation"]',
			)?.click(),
		);
		expect(onMoveToValidation).toHaveBeenCalledWith("task-1");
	});

	it("PDV 面板条目副本可单击进详情（pointer）、双击改标题", () => {
		const onSaveTitle = vi.fn();
		act(() =>
			root.render(
				<TaskCardBody
					card={createCard()}
					columnId="review"
					renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
					onClick={vi.fn()}
					onSaveTitle={onSaveTitle}
				/>,
			),
		);
		const postDeployVerificationPanelEntryCopy = cardShell(container);
		expect(postDeployVerificationPanelEntryCopy?.dataset.taskCardRenderRole).toBe(
			"task_card_copy_in_post_deploy_verification_panel_entry",
		);
		expect(postDeployVerificationPanelEntryCopy?.style.cursor).toBe("pointer");
		expect(postDeployVerificationPanelEntryCopy?.onclick).not.toBeNull();
		act(() => {
			postDeployVerificationPanelEntryCopy?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
		});
		expect(container.querySelector("textarea")).not.toBeNull();
	});

	it("每份卡体都标出自己的渲染角色，供 CSS 与断言区分同名的多份 DOM", () => {
		expect(
			cardShell(renderCardBody({ renderRole: "expanded_card_copy_in_cross_project_task_switcher_row" }))?.dataset
				.taskCardRenderRole,
		).toBe("expanded_card_copy_in_cross_project_task_switcher_row");
		expect(cardShell(renderCardBody({}))?.dataset.taskCardRenderRole).toBe(FULLY_INTERACTIVE_RENDER_ROLE);
	});

	it("可交互副本单击进详情（pointer），左栏当前任务副本是只读镜像（default）", () => {
		const interactiveCopy = cardShell(renderCardBody({ onClick: vi.fn() }));
		// review 是「会跳转的列」：单击延迟触发以留出双击窗口，这里只断言 handler 已被接上（未被 undefined 掉）。
		expect(interactiveCopy?.onclick).not.toBeNull();
		expect(interactiveCopy?.style.cursor).toBe("pointer");

		const focusedCopy = cardShell(
			renderCardBody({ renderRole: "focused_task_card_copy_in_cross_project_task_switcher", onClick: vi.fn() }),
		);
		expect(focusedCopy?.style.cursor).toBe("default");
	});

	it("卡体不铺开置顶原因，已置顶的卡改为常驻的置顶标记", () => {
		const card = createCard({ pinnedToTaskPinboardAt: 5_000, taskPinboardPinReason: "blocked on review" });
		for (const renderRole of [
			FULLY_INTERACTIVE_RENDER_ROLE,
			"expanded_card_copy_in_cross_project_task_switcher_row",
		] as const) {
			const host = renderCardBody({ card, renderRole });
			expect(host.querySelector("[data-task-pinboard-pin-reason]")).toBeNull();
			expect(host.querySelector("[data-task-pinboard-stage-label]")).toBeNull();
			const pin = host.querySelector("[data-task-card-corner-status-indicator=pinned]");
			if (renderRole === FULLY_INTERACTIVE_RENDER_ROLE)
				expect(pin?.getAttribute("aria-label")).toBe("已置顶 · blocked on review");
			else expect(pin).toBeNull(); // 跨项目展开卡由行外框绘制角标。
		}
		expect(renderCardBody({}).querySelector("[data-task-card-corner-status-indicator=pinned]")).toBeNull();
	});

	it("已迁出卡片不再显示旧置顶、未读或运行角标", () => {
		const card = createCard({
			pinnedToTaskPinboardAt: 5_000,
			taskPeerInstanceOwnershipTransfer: {
				role: "releasing_to_peer_instance",
				claimId: "22222222-2222-4222-8222-222222222222",
				claimingPeerInstance: { persistentKanbanInstanceId: "m2instance01", displayName: "M2", grantId: "g" },
				phase: "released",
				busyStrategy: "wait_until_ready",
				requestedAtEpochMs: 5_000,
				lastChangedAtEpochMs: 5_000,
			},
		});
		expect(renderCardBody({ card }).querySelector("[data-task-card-corner]")).toBeNull();
	});

	it("未置顶时 pin 按钮走「请求置顶」，已置顶时走「取消置顶」", () => {
		const onRequestPinToTaskPinboard = vi.fn();
		const onUnpinFromTaskPinboard = vi.fn();

		const unpinnedCard = renderCardBody({ onRequestPinToTaskPinboard, onUnpinFromTaskPinboard });
		act(() =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				unpinnedCard,
				'[aria-label="Pin task to pinboard"]',
			)?.click(),
		);
		expect(onRequestPinToTaskPinboard).toHaveBeenCalledWith("task-1");
		expect(onUnpinFromTaskPinboard).not.toHaveBeenCalled();

		const pinnedCard = renderCardBody({
			card: createCard({ pinnedToTaskPinboardAt: 5_000 }),
			onRequestPinToTaskPinboard,
			onUnpinFromTaskPinboard,
		});
		act(() =>
			queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				pinnedCard,
				'[aria-label="Unpin task from pinboard"]',
			)?.click(),
		);
		expect(onUnpinFromTaskPinboard).toHaveBeenCalledWith("task-1");
	});

	it("没接 pin 回调时不渲染 pin 按钮", () => {
		const host = renderCardBody({});
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(host, '[aria-label="Pin task to pinboard"]'),
		).toBeNull();
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(host, '[aria-label="Unpin task from pinboard"]'),
		).toBeNull();
	});

	it("无法解析的 Initiative 归属仍可清除，已归档选项带标识", () => {
		const onSetTaskInitiative = vi.fn();
		const host = renderCardBody({
			card: createCard({ taskInitiativeId: "11111111-1111-4111-8111-111111111111" }),
			initiatives: [],
			onSetTaskInitiative,
		});
		const select = queryTaskCardElementIncludingPortalledActionToolbars<HTMLSelectElement>(
			host,
			'[aria-label="Task initiative"]',
		);
		expect(select).not.toBeNull();
		expect(select?.textContent).toContain("Unavailable initiative (current)");
		act(() => {
			if (select) {
				select.value = "";
				select.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		expect(onSetTaskInitiative).toHaveBeenCalledWith("task-1", null);

		const archived = renderCardBody({
			card: createCard({ taskInitiativeId: "11111111-1111-4111-8111-111111111111" }),
			initiatives: [
				{
					initiativeId: "11111111-1111-4111-8111-111111111111",
					title: "Alpha",
					description: null,
					createdAt: 1,
					updatedAt: 1,
					archivedAt: 2,
				},
			],
			onSetTaskInitiative: vi.fn(),
		});
		const archivedSelect = queryTaskCardElementIncludingPortalledActionToolbars<HTMLSelectElement>(
			archived,
			'[aria-label="Task initiative"]',
		);
		expect(archivedSelect?.textContent).toContain("Alpha · Archived");
	});
});
