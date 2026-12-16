import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { createInitialBoardData } from "@/data/board-data";
import type { UsePostDeployVerificationResult } from "@/hooks/use-post-deploy-verification";
import type { RuntimePostDeployVerificationDeploymentGroup } from "@/runtime/types";
import type { BoardColumnId } from "@/types";
import { PostDeployVerificationReviewBeforeMoveIntoDoneDialog } from "./post-deploy-verification-review-before-move-into-done-dialog";
import { createPostDeployVerificationTaskReadModelTestFixture } from "./post-deploy-verification-task-read-model-test-fixtures";

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => undefined,
	useTaskWorkspaceInfoValue: () => null,
}));

let root: Root;
let container: HTMLDivElement;
let group: RuntimePostDeployVerificationDeploymentGroup;
let verification: UsePostDeployVerificationResult;
const confirm = vi.fn();
const cancel = vi.fn();

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	confirm.mockReset();
	cancel.mockReset();
	group = {
		deploymentId: "deployment-1",
		workspaceId: "cline-kanban",
		deployedSourceCommit: "a".repeat(40),
		previousDeployedSourceCommit: null,
		deployedAtIso: "2026-10-23T10:00:00.000Z",
		foldedAtIso: null,
		tasks: [
			createPostDeployVerificationTaskReadModelTestFixture({
				checklist: [
					{
						id: "manual-1",
						label: "验证实际交互",
						checked: false,
						source: "authored",
						kind: "guided_manual",
						guidance: null,
						script: null,
						run: null,
						cleanup: null,
					},
				],
			}),
		],
	};
	verification = {
		activeGroup: group,
		historyGroups: [],
		activeDeploymentId: group.deploymentId,
		loadError: null,
		hasLoadedOnce: true,
		pendingVerificationTaskCount: 1,
		refresh: vi.fn(),
		entryNavigationReadModelRequest: null,
		refreshAndReadActiveGroup: vi.fn(async () => group),
		isVerificationWriteInFlight: false,
		stayInFront: false,
		setStayInFront: vi.fn(),
		collapsed: true,
		setCollapsed: vi.fn(),
		toggleChecklistItem: vi.fn(async () => {}),
		addCustomChecklistItem: vi.fn(async () => {}),
		removeCustomChecklistItem: vi.fn(async () => {}),
		runVerificationItem: vi.fn(async () => {}),
		requestComplete: vi.fn(),
		confirmComplete: vi.fn(),
	};
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

function render(
	column: BoardColumnId = "validation",
	overrides?: {
		workspaceId?: string;
		isSubmittingClosure?: boolean;
		isRequestingTaskComment?: boolean;
		submissionErrorMessage?: string | null;
	},
) {
	const workspaceId = overrides?.workspaceId ?? "cline-kanban";
	const board = createInitialBoardData();
	const card = {
		id: "task-1",
		title: "等待核对的任务",
		prompt: "需求",
		baseRef: "main",
		startInPlanMode: false,
		createdAt: 1,
		updatedAt: 1,
	};
	board.columns.find((entry) => entry.id === column)?.cards.push(card);
	act(() =>
		root.render(
			<TooltipProvider>
				<PostDeployVerificationReviewBeforeMoveIntoDoneDialog
					workspaceId={workspaceId}
					taskId="task-1"
					board={board}
					verification={verification}
					realTaskCardRenderingInputs={{
						realTaskCardRenderingInputsBoardSourceKind: "current_project_board_hydrated_in_browser",
						currentProjectTaskSessions: {},
						currentProjectTaskCardActionHandlers: {},
						currentProjectWorkspacePath: null,
						onActivateTaskCardOpeningTaskDetail: vi.fn(),
						defaultAgentId: null,
					}}
					isSubmittingClosure={overrides?.isSubmittingClosure ?? false}
					isRequestingTaskComment={overrides?.isRequestingTaskComment ?? false}
					submissionErrorMessage={overrides?.submissionErrorMessage ?? null}
					onCancel={cancel}
					onConfirmClosureRequestsBySelectedTaskId={confirm}
				/>
			</TooltipProvider>,
		),
	);
}

function button(text: string) {
	const result = [...document.body.querySelectorAll("button")].find((entry) => entry.textContent === text);
	if (!result) throw new Error(`找不到按钮：${text}`);
	return result;
}

describe("结案前核对", () => {
	it.each<BoardColumnId>(["review", "validation", "in_progress"])(
		"%s 先显示真实任务卡和可操作清单，不直接问原因",
		(column) => {
			render(column);
			expect(document.body.textContent).toContain("结案前核对");
			expect(document.body.textContent).toContain("验证实际交互");
			expect(document.querySelector(".kb-board-card-shell")).not.toBeNull();
			expect(document.querySelector("select")).toBeNull();
			expect(confirm).not.toHaveBeenCalled();
		},
	);

	it("仍有未完成项才打开原因表单，返回后恢复清单", async () => {
		render();
		await act(async () => button("继续填写未完成原因").click());
		expect(document.querySelector("select")).not.toBeNull();
		expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
		act(() => button("返回核对").click());
		expect(document.querySelector("select")).toBeNull();
		expect(document.body.textContent).toContain("验证实际交互");
		expect(confirm).not.toHaveBeenCalled();
	});

	it("刷新后已全勾，直接交出无原因的结案请求", async () => {
		render();
		group.tasks[0]!.checklist[0]!.checked = true;
		await act(async () => button("继续填写未完成原因").click());
		expect(confirm).toHaveBeenCalledWith({ "task-1": {} });
		expect(document.querySelector("select")).toBeNull();
	});

	it("写入和脚本未结束时不能结案", () => {
		verification.isVerificationWriteInFlight = true;
		render();
		expect(button("继续填写未完成原因").disabled).toBe(true);
	});

	it("刷新失败保留核对界面，不能当成通过", async () => {
		verification.refreshAndReadActiveGroup = vi.fn(async () => {
			throw new Error("连接已断开");
		});
		render();
		await act(async () => button("继续填写未完成原因").click());
		expect(document.body.textContent).toContain("连接已断开");
		expect(document.querySelector("select")).toBeNull();
		expect(confirm).not.toHaveBeenCalled();
	});
	it("人工勾选继续使用 PDV 的保存动作", () => {
		render();
		const checkbox = document.querySelector<HTMLButtonElement>('[role="checkbox"]');
		expect(checkbox).not.toBeNull();
		act(() => checkbox!.click());
		expect(verification.toggleChecklistItem).toHaveBeenCalledWith("deployment-1", "task-1", "manual-1", true);
	});

	it("全通过的 In Progress 任务仍需显式确认停止会话", async () => {
		group.tasks[0]!.checklist[0]!.checked = true;
		render("in_progress");
		await act(async () => button("完成核对并结案").click());
		expect(confirm).not.toHaveBeenCalled();
		act(() => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
		await act(async () => button("完成核对并结案").click());
		expect(confirm).toHaveBeenCalledWith({
			"task-1": { confirmedAcknowledgements: ["skip_validation", "in_progress_active"] },
		});
	});

	it("部署切换不沿用旧清单的完成确认", async () => {
		verification.refreshAndReadActiveGroup = vi.fn(async () => ({ ...group, deploymentId: "new-deployment" }));
		render();
		await act(async () => button("继续填写未完成原因").click());
		expect(document.body.textContent).toContain("部署已变化");
		expect(confirm).not.toHaveBeenCalled();
		expect(document.querySelector("select")).toBeNull();
	});

	it("等待刷新期间任务换列，不发送旧确认", async () => {
		let finishRefresh!: (value: RuntimePostDeployVerificationDeploymentGroup) => void;
		verification.refreshAndReadActiveGroup = vi.fn(
			() =>
				new Promise<RuntimePostDeployVerificationDeploymentGroup>((resolve) => {
					finishRefresh = resolve;
				}),
		);
		render();
		act(() => button("继续填写未完成原因").click());
		render("in_progress");
		await act(async () => finishRefresh(group));
		expect(document.body.textContent).toContain("任务所在项目或列已变化");
		expect(confirm).not.toHaveBeenCalled();
	});
	it("其他浏览器启动的脚本仍在运行时禁止结案，并允许刷新运行结果", () => {
		group.tasks[0]!.checklist[0]!.run = {
			status: "running",
			exitCode: null,
			startedAtIso: null,
			finishedAtIso: null,
			outputExcerpt: "",
		};
		render();
		expect(button("继续填写未完成原因").disabled).toBe(true);
		expect(button("刷新核对清单").disabled).toBe(false);
	});

	it("继续时发现新的远端运行状态，不打开原因表单或移列", async () => {
		render();
		group.tasks[0]!.checklist[0]!.run = {
			status: "running",
			exitCode: null,
			startedAtIso: null,
			finishedAtIso: null,
			outputExcerpt: "",
		};
		await act(async () => button("继续填写未完成原因").click());
		expect(document.body.textContent).toContain("验证脚本仍在运行");
		expect(confirm).not.toHaveBeenCalled();
		expect(document.querySelector("select")).toBeNull();
	});

	it("非提交忙碌态不触发自动收起，仅真实提交结案触发自动收起且失败时保留红色进度条", () => {
		verification.isVerificationWriteInFlight = true;
		render("validation", { isRequestingTaskComment: true, isSubmittingClosure: false });
		const dialog = () => document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
		expect(dialog()?.getAttribute("data-collapsed")).toBe("false");
		expect(document.body.querySelector('[data-floating-form-submission-bar=""]')).toBeNull();

		verification.isVerificationWriteInFlight = false;
		render("validation", { isSubmittingClosure: true, submissionErrorMessage: null });
		expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
		expect(
			document.body.querySelector('[data-floating-form-submission-bar=""]')?.getAttribute("data-submission-status"),
		).toBe("running");

		render("validation", { isSubmittingClosure: false, submissionErrorMessage: "移入 Done 失败" });
		expect(dialog()?.getAttribute("data-collapsed")).toBe("false");
		expect(
			document.body.querySelector('[data-floating-form-submission-bar=""]')?.getAttribute("data-submission-status"),
		).toBe("failed");
	});

	it("远端项目弹窗以只读模式展示核对清单（禁勾选与自定义项），但允许继续填写未完成原因结案", async () => {
		const remoteWorkspaceId = "bbbbbbbbbbbb~cline-kanban";
		group.workspaceId = remoteWorkspaceId;
		render("validation", { workspaceId: remoteWorkspaceId });

		expect(
			document.body.querySelector('[data-remote-peer-post-deploy-verification-read-only-notice=""]'),
		).not.toBeNull();
		expect(document.body.querySelector('button[aria-label="添加自定义核对项"]')).toBeNull();

		const checkbox = document.body.querySelector<HTMLButtonElement>('button[role="checkbox"]');
		expect(checkbox?.disabled).toBe(true);
		act(() => checkbox?.click());
		expect(verification.toggleChecklistItem).not.toHaveBeenCalled();

		await act(async () => button("继续填写未完成原因").click());
		const select = document.body.querySelector<HTMLSelectElement>('select[aria-label="验证实际交互：原因"]');
		expect(select).not.toBeNull();
		act(() => {
			if (!select) return;
			Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
				select,
				"manual_reproduction_cost_exceeds_verification_value",
			);
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			button("确认结案").click();
			await Promise.resolve();
		});
		expect(confirm).toHaveBeenCalledWith({
			"task-1": {
				uncheckedChecklistItemClosureReasons: [
					expect.objectContaining({
						checklistItemId: "manual-1",
						uncheckedChecklistItemClosureReasonCode: "manual_reproduction_cost_exceeds_verification_value",
					}),
				],
			},
		});
	});

	it("远端旧对端不支持 PDV 查询导致 loadError 时展示升级提示", () => {
		const remoteWorkspaceId = "bbbbbbbbbbbb~cline-kanban";
		verification.activeGroup = null;
		verification.loadError = "这个操作不对其他实例开放，请在所属实例上执行。";
		render("validation", { workspaceId: remoteWorkspaceId });
		expect(document.body.textContent).toContain("请升级所属设备后重试");
	});

	it("点击刷新核对清单时强制刷新活跃组明细，不受顶栏面板折叠态跳过明细的短路影响", async () => {
		const remoteWorkspaceId = "bbbbbbbbbbbb~cline-kanban";
		group.workspaceId = remoteWorkspaceId;
		group.tasks[0]!.checklist[0]!.run = {
			status: "running",
			exitCode: null,
			startedAtIso: null,
			finishedAtIso: null,
			outputExcerpt: "",
		};
		render("validation", { workspaceId: remoteWorkspaceId });
		await act(async () => button("刷新核对清单").click());
		expect(verification.refreshAndReadActiveGroup).toHaveBeenCalledTimes(1);
		expect(verification.refresh).not.toHaveBeenCalled();
	});

	it("概览成功但活跃组详情请求失败时，消费 deploymentGroupDetailsErrors 并在弹窗展示错误与刷新按钮", () => {
		const remoteWorkspaceId = "bbbbbbbbbbbb~cline-kanban";
		verification.activeGroup = {
			...group,
			workspaceId: remoteWorkspaceId,
			tasks: [],
		};
		verification.loadError = null;
		verification.deploymentGroupDetailsErrors = {
			[group.deploymentId]: "对端读取部署组详情超时",
		};
		render("validation", { workspaceId: remoteWorkspaceId });
		expect(document.body.textContent).toContain("对端读取部署组详情超时");
		expect(button("刷新核对清单").disabled).toBe(false);
	});
});
