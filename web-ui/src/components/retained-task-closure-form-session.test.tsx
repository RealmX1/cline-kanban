import { POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX } from "@runtime-post-deploy-verification-done-entry-closure-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPostDeployVerificationTaskReadModelTestFixture } from "@/components/post-deploy-verification/post-deploy-verification-task-read-model-test-fixtures";
import { RetainedTaskClosureFormSession } from "@/components/retained-task-closure-form-session";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TaskCommentBeforeMoveIntoDoneController } from "@/hooks/use-task-comment-before-move-into-done";

const mocks = vi.hoisted(() => ({
	refreshAndReadActiveGroup: vi.fn(),
	readTaskCard: vi.fn(),
	completeClosure: vi.fn(),
}));

vi.mock("@/hooks/use-post-deploy-verification", () => ({
	usePostDeployVerification: () => ({
		activeGroup: null,
		historyGroups: [],
		activeDeploymentId: null,
		loadError: null,
		hasLoadedOnce: true,
		pendingVerificationTaskCount: 0,
		refresh: vi.fn(),
		entryNavigationReadModelRequest: null,
		refreshAndReadActiveGroup: mocks.refreshAndReadActiveGroup,
		isVerificationWriteInFlight: false,
		stayInFront: false,
		setStayInFront: vi.fn(),
		collapsed: true,
		setCollapsed: vi.fn(),
		toggleChecklistItem: vi.fn(),
		addCustomChecklistItem: vi.fn(),
		removeCustomChecklistItem: vi.fn(),
		runVerificationItem: vi.fn(),
		requestComplete: vi.fn(),
		confirmComplete: vi.fn(),
	}),
}));

vi.mock("@/runtime/task-card-action-query", () => ({
	readTaskCardWithBoardColumnInWorkspace: mocks.readTaskCard,
}));

vi.mock("@/state/complete-task-closure-from-bound-floating-form", () => ({
	completeTaskClosureFromBoundFloatingForm: mocks.completeClosure,
}));

const REMOTE_WORKSPACE_ID = "bbbbbbbbbbbb~cline-kanban";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	mocks.refreshAndReadActiveGroup.mockReset();
	mocks.readTaskCard.mockReset().mockResolvedValue({
		taskCardLookupOutcome: "task_card_found_on_workspace_board",
		taskCardSnapshot: {
			boardColumnIdContainingTaskCard: "validation",
			taskCard: {
				id: "task-remote-1",
				title: "远端任务",
				prompt: "原文",
				baseRef: "main",
				startInPlanMode: false,
				createdAt: 1700000000000,
				updatedAt: 1700000000000,
			},
		},
	});
	mocks.completeClosure.mockReset();
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

function makeController(
	cancel: () => void,
	workspaceId = REMOTE_WORKSPACE_ID,
): TaskCommentBeforeMoveIntoDoneController {
	return {
		request: {
			openingRequestIdentity: Symbol("open-1"),
			workspaceId,
			taskId: "task-remote-1",
			taskTitle: "远端任务",
			expectedTaskIncarnationCreatedAtEpochMs: 1700000000000,
			expectedTaskUpdatedAtEpochMs: 1700000000000,
			taskCommentEntryId: "comment-1",
			closureRequestId: "11111111-1111-4111-8111-111111111111",
			commentText: "",
			phase: "editing",
			errorMessage: null,
		},
		open: vi.fn(),
		cancel,
		suspendForConfirmation: vi.fn(),
		returnToEditing: vi.fn(),
		complete: vi.fn(),
		prepareSubmission: vi.fn(),
	};
}

async function submitDeliveryAccepted(): Promise<void> {
	const select = document.querySelector<HTMLSelectElement>('select[aria-label="结案结果"]');
	if (!select) throw new Error("未找到结案结果下拉框");
	await act(async () => {
		select.value = "delivery_accepted";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	const submitButton = [...document.querySelectorAll("button")].find((button) => button.textContent === "归档并结案");
	if (!submitButton) throw new Error("未找到归档并结案按钮");
	await act(async () => {
		submitButton.click();
	});
}

describe("RetainedTaskClosureFormSession 跨设备旧对端降级", () => {
	it("本机 Validation 空清单无需再次打开核对弹窗", async () => {
		mocks.refreshAndReadActiveGroup.mockResolvedValueOnce({
			tasks: [createPostDeployVerificationTaskReadModelTestFixture({ taskId: "task-remote-1" })],
		});
		await act(async () => {
			root.render(
				<TooltipProvider>
					<RetainedTaskClosureFormSession controller={makeController(vi.fn(), "local")} onSubmit={vi.fn()} />
				</TooltipProvider>,
			);
		});
		await submitDeliveryAccepted();
		expect(mocks.completeClosure).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).not.toContain("结案前核对");
	});

	it("远端 Review 空清单保留跳过 Validation 的确认，不宣称全勾或通过", async () => {
		mocks.readTaskCard.mockResolvedValueOnce({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: {
				boardColumnIdContainingTaskCard: "review",
				taskCard: {
					id: "task-remote-1",
					title: "远端任务",
					prompt: "原文",
					baseRef: "main",
					startInPlanMode: false,
					createdAt: 1700000000000,
					updatedAt: 1700000000000,
				},
			},
		});
		mocks.refreshAndReadActiveGroup.mockResolvedValueOnce({
			tasks: [createPostDeployVerificationTaskReadModelTestFixture({ taskId: "task-remote-1" })],
		});
		await act(async () => {
			root.render(
				<TooltipProvider>
					<RetainedTaskClosureFormSession controller={makeController(vi.fn())} onSubmit={vi.fn()} />
				</TooltipProvider>,
			);
		});
		await submitDeliveryAccepted();
		expect(mocks.completeClosure).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("无核对项");
		expect(document.body.textContent).not.toMatch(/已全勾|将按「通过」结案/u);
	});

	it("旧对端不支持 PDV 预检时，非门禁任务自动降级并完成结案", async () => {
		const cancel = vi.fn();
		mocks.refreshAndReadActiveGroup.mockRejectedValueOnce(
			Object.assign(new Error("这个操作不对其他实例开放，请在所属实例上执行。"), {
				data: { code: "FORBIDDEN" },
			}),
		);
		mocks.completeClosure.mockResolvedValueOnce(undefined);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<RetainedTaskClosureFormSession controller={makeController(cancel)} onSubmit={vi.fn()} />
				</TooltipProvider>,
			);
		});
		await submitDeliveryAccepted();
		expect(mocks.completeClosure).toHaveBeenCalledTimes(1);
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("旧对端不支持 PDV 预检且所属实例门禁拒绝时，给出清晰升级提示且不二次打开核对弹窗", async () => {
		const cancel = vi.fn();
		mocks.refreshAndReadActiveGroup.mockRejectedValueOnce(
			Object.assign(new Error("这个操作不对其他实例开放，请在所属实例上执行。"), {
				data: { code: "FORBIDDEN" },
			}),
		);
		mocks.completeClosure.mockRejectedValueOnce(
			new Error(
				`${POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX} 还有 1 项未核对`,
			),
		);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<RetainedTaskClosureFormSession controller={makeController(cancel)} onSubmit={vi.fn()} />
				</TooltipProvider>,
			);
		});
		await submitDeliveryAccepted();
		expect(cancel).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("请升级所属设备后重试");
		expect(document.body.textContent).not.toContain("结案前核对");
	});

	it("远端结案浮窗隐藏额外保全路径，且对已结案后重开/已移出核对的远端任务不会卡进无按钮核对窗", async () => {
		const cancel = vi.fn();
		mocks.refreshAndReadActiveGroup.mockResolvedValueOnce({
			deploymentId: "11111111-1111-4111-8111-111111111111",
			workspaceId: REMOTE_WORKSPACE_ID,
			deployedSourceCommit: "a".repeat(40),
			previousDeployedSourceCommit: null,
			deployedAtIso: "2026-12-16T00:00:00.000Z",
			foldedAtIso: null,
			tasks: [
				createPostDeployVerificationTaskReadModelTestFixture({
					taskId: "task-remote-1",
					verifiedAt: "2026-12-16T00:05:00.000Z",
					checklist: [
						{
							id: "item-1",
							label: "已验证项",
							checked: true,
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
		});
		mocks.completeClosure.mockResolvedValueOnce(undefined);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<RetainedTaskClosureFormSession controller={makeController(cancel)} onSubmit={vi.fn()} />
				</TooltipProvider>,
			);
		});
		// 远端浮窗不展示额外保全路径输入框。
		expect(document.querySelector('textarea[aria-label="额外保全路径"]')).toBeNull();

		await submitDeliveryAccepted();
		// 已结案后重开的远端任务直接完成结案，不会进入没有继续按钮的核对弹窗。
		expect(mocks.completeClosure).toHaveBeenCalledTimes(1);
		expect(mocks.completeClosure).toHaveBeenCalledWith(
			expect.objectContaining({
				taskCommentToAppendWhenMovingIntoDone: expect.objectContaining({
					closure: expect.objectContaining({
						selectedArtifactRelativePaths: [],
					}),
				}),
			}),
		);
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("旧对端降级且任务在 review 列时，确认弹窗标明验证状态未知而绝不宣称已全勾通过", async () => {
		const cancel = vi.fn();
		mocks.readTaskCard.mockResolvedValueOnce({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: {
				boardColumnIdContainingTaskCard: "review",
				taskCard: {
					id: "task-remote-1",
					title: "远端任务",
					prompt: "原文",
					baseRef: "main",
					startInPlanMode: false,
					createdAt: 1700000000000,
					updatedAt: 1700000000000,
				},
			},
		});
		mocks.refreshAndReadActiveGroup.mockRejectedValueOnce(
			Object.assign(new Error("这个操作不对其他实例开放，请在所属实例上执行。"), {
				data: { code: "FORBIDDEN" },
			}),
		);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<RetainedTaskClosureFormSession controller={makeController(cancel)} onSubmit={vi.fn()} />
				</TooltipProvider>,
			);
		});
		await submitDeliveryAccepted();
		expect(document.body.textContent).toContain("验证状态未知");
		expect(document.body.textContent).not.toContain("全部核对项已勾选，将按「通过」结案");
		expect(document.body.textContent).not.toContain("已全勾");
	});

	it("对端支持 PDV 读取但提交时刚命中服务端门禁拒绝时，自动刷新并切入核对窗、剥离机读前缀且不重复渲染 alert", async () => {
		const cancel = vi.fn();
		mocks.refreshAndReadActiveGroup.mockResolvedValue(null);
		mocks.completeClosure.mockRejectedValueOnce(
			new Error(
				`${POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX} 新部署后有 1 项未核对`,
			),
		);

		await act(async () => {
			root.render(
				<TooltipProvider>
					<RetainedTaskClosureFormSession controller={makeController(cancel)} onSubmit={vi.fn()} />
				</TooltipProvider>,
			);
		});
		await submitDeliveryAccepted();
		expect(cancel).not.toHaveBeenCalled();
		expect(mocks.refreshAndReadActiveGroup).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).toContain("结案前核对");
		expect(document.body.textContent).toContain("新部署后有 1 项未核对");
		expect(document.body.textContent).not.toContain(
			POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS_ERROR_MESSAGE_PREFIX,
		);
		expect(document.body.querySelectorAll('[role="alert"]')).toHaveLength(1);
	});
});
