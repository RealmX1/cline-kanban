import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionRestartWithAdditionalStartupArgumentsDialog } from "@/components/detail-panels/agent-session-restart-with-additional-startup-arguments-dialog";
import { NonModalFloatingFormWindowHostProvider } from "@/components/non-modal-floating-form-window-host-provider";
import { TaskAgentSessionInitializationControl } from "@/components/task-agent-session-initialization-control";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskAgentSessionInitialization } from "@/runtime/types";

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: vi.fn(),
}));

const SESSION_ID_A = "11111111-2222-4333-8444-555555555555";
const SESSION_ID_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function setControlledInputValue(input: HTMLInputElement, nextValue: string): void {
	const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	nativeInputValueSetter?.call(input, nextValue);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Antigravity Web UI 适配与会话复用弹窗/高亮选择框", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.mocked(getRuntimeTrpcClient).mockReset();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.useRealTimers();
	});

	it("Session ID 为空或仅输入半截无效文本时，不展开 Reuse behavior 选择框，也不弹窗", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const onPendingChange = vi.fn();
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="antigravity"
					defaultAgentId="antigravity"
					workspaceId="ws-1"
					value={undefined}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
					onHasPendingReuseModeSelectionChange={onPendingChange}
				/>,
			);
		});

		expect(container.textContent).toContain("Initialize agent session");
		expect(container.querySelector('[data-testid="task-session-reuse-behavior-box"]')).toBeNull();
		expect(container.querySelector('[role="radiogroup"]')).toBeNull();
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		expect(onPendingChange).toHaveBeenLastCalledWith(false);

		const input = container.querySelector<HTMLInputElement>("input");
		expect(input).not.toBeNull();
		act(() => {
			if (input) {
				setControlledInputValue(input, "11111111-not-complete");
			}
		});
		expect(container.querySelector('[data-testid="task-session-reuse-behavior-box"]')).toBeNull();
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		expect(onChange).not.toHaveBeenCalled();
	});

	it("输入完整 Session UUID 时自动弹出确认弹窗且不静默提交；选定 Fork 后关闭弹窗并展示整块高亮选择框", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const onPendingChange = vi.fn();
		const renderWithValue = (nextValue: RuntimeTaskAgentSessionInitialization | undefined) => {
			act(() => {
				root.render(
					<TaskAgentSessionInitializationControl
						agentId="antigravity"
						defaultAgentId="antigravity"
						workspaceId="ws-1"
						value={nextValue}
						onChange={onChange}
						onAgentIdChange={onAgentIdChange}
						onHasPendingReuseModeSelectionChange={onPendingChange}
					/>,
				);
			});
		};
		renderWithValue(undefined);

		const input = container.querySelector<HTMLInputElement>("input");
		expect(input).not.toBeNull();
		act(() => {
			if (input) {
				setControlledInputValue(input, SESSION_ID_A);
			}
		});

		// 弹窗已弹出，包含 Resume / Fork 场景区分与 Antigravity 行为说明，但尚未调用 onChange 静默默认提交
		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.textContent).toContain("选择会话复用方式");
		expect(dialog?.textContent).toContain("Kanban 外部");
		expect(dialog?.textContent).toContain("复刻出独立新");
		expect(dialog?.textContent).toContain("ACP session/fork");
		expect(onChange).not.toHaveBeenCalled();
		expect(onPendingChange).toHaveBeenLastCalledWith(true);

		const forkChoiceButton = document.body.querySelector<HTMLButtonElement>(
			'[data-testid="reuse-mode-dialog-choose-fork"]',
		);
		expect(forkChoiceButton).not.toBeNull();
		expect(forkChoiceButton?.disabled).toBe(false);
		act(() => {
			forkChoiceButton?.click();
		});

		expect(onAgentIdChange).toHaveBeenCalledWith("antigravity");
		expect(onChange).toHaveBeenCalledWith({
			sourceAgentId: "antigravity",
			sourceSessionId: SESSION_ID_A,
			sourceSessionReuseMode: "fork_existing_session",
		});
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();

		renderWithValue({
			sourceAgentId: "antigravity",
			sourceSessionId: SESSION_ID_A,
			sourceSessionReuseMode: "fork_existing_session",
		});

		const reuseBox = container.querySelector<HTMLElement>('[data-testid="task-session-reuse-behavior-box"]');
		expect(reuseBox).not.toBeNull();
		expect(reuseBox?.getAttribute("data-reuse-behavior-state")).toBe("confirmed");
		expect(reuseBox?.className).toContain("border-accent");
		expect(reuseBox?.textContent).toContain("已选：Fork");
		expect(reuseBox?.textContent).toContain("ACP session/fork");
		expect(reuseBox?.textContent).toContain("prompt cache");
		expect(onPendingChange).toHaveBeenLastCalledWith(false);
	});

	it("从会话浏览器选中会话时也自动弹出确认弹窗，选定后携带工作目录元数据提交", async () => {
		vi.useFakeTimers();
		vi.mocked(getRuntimeTrpcClient).mockReturnValue({
			runtime: {
				getAvailableAgentSessions: {
					query: vi.fn(async () => ({
						sessions: [
							{
								sourceAgentId: "claude",
								sourceSessionId: SESSION_ID_B,
								sessionTitle: "外部排查会话",
								lastUpdatedAt: 1700000000000,
								previewConversationTurns: [{ role: "user", text: "调查缓存问题" }],
								sessionWorkingDirectoryPath: "/tmp/external-repo",
							},
						],
						nextPageCursor: null,
						totalMatchingSessions: 1,
						scanWarnings: [],
					})),
				},
			},
		} as never);

		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="claude"
					defaultAgentId="claude"
					workspaceId="ws-1"
					value={undefined}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});

		const browseButton = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Browse available agent sessions"]',
		);
		expect(browseButton).not.toBeNull();
		act(() => {
			browseButton?.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(250);
			await Promise.resolve();
		});

		const sessionOptionButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.includes("外部排查会话"),
		);
		expect(sessionOptionButton).not.toBeNull();
		act(() => {
			sessionOptionButton?.click();
		});

		// 弹窗弹出、显示会话标题且不静默提交
		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.textContent).toContain("外部排查会话");
		expect(onChange).not.toHaveBeenCalled();

		const resumeChoiceButton = document.body.querySelector<HTMLButtonElement>(
			'[data-testid="reuse-mode-dialog-choose-resume"]',
		);
		act(() => {
			resumeChoiceButton?.click();
		});

		expect(onChange).toHaveBeenCalledWith({
			sourceAgentId: "claude",
			sourceSessionId: SESSION_ID_B,
			sourceSessionReuseMode: "resume_existing_session",
			sourceSessionWorkingDirectoryPath: "/tmp/external-repo",
		});
	});

	it("未选择即关闭弹窗时不静默默认 Resume，改为展示橙色待选择高亮框并通知宿主；内联点选后生效", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const onPendingChange = vi.fn();
		const renderWithValue = (nextValue: RuntimeTaskAgentSessionInitialization | undefined) => {
			act(() => {
				root.render(
					<TaskAgentSessionInitializationControl
						agentId="codex"
						defaultAgentId="codex"
						workspaceId="ws-1"
						value={nextValue}
						onChange={onChange}
						onAgentIdChange={onAgentIdChange}
						onHasPendingReuseModeSelectionChange={onPendingChange}
					/>,
				);
			});
		};
		renderWithValue(undefined);

		const input = container.querySelector<HTMLInputElement>("input");
		act(() => {
			if (input) {
				setControlledInputValue(input, SESSION_ID_A);
			}
		});
		expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

		// 点击弹窗右上角关闭按钮而不做选择
		const closeButton = document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
		expect(closeButton).not.toBeNull();
		act(() => {
			closeButton?.click();
		});
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		expect(onChange).not.toHaveBeenCalled();
		expect(onPendingChange).toHaveBeenLastCalledWith(true);

		// 内联展开橙色待选择高亮框，且两项均未选中
		const reuseBox = container.querySelector<HTMLElement>('[data-testid="task-session-reuse-behavior-box"]');
		expect(reuseBox).not.toBeNull();
		expect(reuseBox?.getAttribute("data-reuse-behavior-state")).toBe("pending_selection");
		expect(reuseBox?.className).toContain("border-status-orange");
		const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios).toHaveLength(2);
		expect(radios[0]?.getAttribute("aria-checked")).toBe("false");
		expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
		expect(radios[0]?.tabIndex).toBe(0);

		// 在内联高亮框直接点选 Resume 后提交生效
		act(() => {
			radios[0]?.click();
		});
		expect(onChange).toHaveBeenCalledWith({
			sourceAgentId: "codex",
			sourceSessionId: SESSION_ID_A,
			sourceSessionReuseMode: "resume_existing_session",
		});
		renderWithValue({
			sourceAgentId: "codex",
			sourceSessionId: SESSION_ID_A,
			sourceSessionReuseMode: "resume_existing_session",
		});
		expect(onPendingChange).toHaveBeenLastCalledWith(false);
		expect(
			container
				.querySelector('[data-testid="task-session-reuse-behavior-box"]')
				?.getAttribute("data-reuse-behavior-state"),
		).toBe("confirmed");
	});

	it("编辑已有配置时不自动弹窗，支持内联切换、方向键/roving tabIndex、外部清空与切换 Agent 收起", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const existingValue: RuntimeTaskAgentSessionInitialization = {
			sourceAgentId: "antigravity",
			sourceSessionId: SESSION_ID_A,
			sourceSessionReuseMode: "resume_existing_session",
		};
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="antigravity"
					defaultAgentId="antigravity"
					workspaceId="ws-1"
					value={existingValue}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});

		// 编辑已有配置直接展示已确认整块高亮框，绝不突兀弹窗
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		const reuseBox = container.querySelector<HTMLElement>('[data-testid="task-session-reuse-behavior-box"]');
		expect(reuseBox?.getAttribute("data-reuse-behavior-state")).toBe("confirmed");
		let radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(radios[0]?.tabIndex).toBe(0);
		expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
		expect(radios[1]?.tabIndex).toBe(-1);

		// 方向键切换选项并移动焦点
		act(() => {
			radios[0]?.focus();
			radios[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		});
		expect(onChange).toHaveBeenCalledWith({
			...existingValue,
			sourceSessionReuseMode: "fork_existing_session",
		});
		expect(document.activeElement).toBe(radios[1]);

		// 点击「查看对比说明」可重开对比弹窗
		const reopenButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.includes("查看对比说明"),
		);
		expect(reopenButton).not.toBeNull();
		act(() => {
			reopenButton?.click();
		});
		expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

		// 外部重置 value -> undefined（例如 Create more）时收起选择框并关弹窗
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="antigravity"
					defaultAgentId="antigravity"
					workspaceId="ws-1"
					value={undefined}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});
		expect(container.querySelector('[data-testid="task-session-reuse-behavior-box"]')).toBeNull();
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();

		// 切换 Agent 到 Cursor：填入有效 UUID 时弹窗禁用 Fork 并如实说明复制 chat store 行为
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="cursor"
					defaultAgentId="cursor"
					workspaceId="ws-1"
					value={undefined}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});
		const input = container.querySelector<HTMLInputElement>("input");
		act(() => {
			if (input) {
				setControlledInputValue(input, SESSION_ID_B);
			}
		});
		const cursorForkChoice = document.body.querySelector<HTMLButtonElement>(
			'[data-testid="reuse-mode-dialog-choose-fork"]',
		);
		expect(cursorForkChoice?.disabled).toBe(true);
		expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("chat store");
		expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("旧版软链");
		act(() => {
			document.body.querySelector<HTMLButtonElement>('[data-testid="reuse-mode-dialog-choose-resume"]')?.click();
		});
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="cursor"
					defaultAgentId="cursor"
					workspaceId="ws-1"
					value={{
						sourceAgentId: "cursor",
						sourceSessionId: SESSION_ID_B,
						sourceSessionReuseMode: "resume_existing_session",
					}}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});
		radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(radios[1]?.disabled).toBe(true);
		expect(radios[1]?.textContent).toContain("Cursor 暂不支持原生 Fork");
		act(() => {
			radios[0]?.focus();
			radios[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		});
		expect(document.activeElement).toBe(radios[0]);

		// 清空输入框时立刻清除 value 并收起高亮选择框
		act(() => {
			if (input) {
				setControlledInputValue(input, "");
			}
		});
		expect(onChange).toHaveBeenLastCalledWith(undefined);
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="cursor"
					defaultAgentId="cursor"
					workspaceId="ws-1"
					value={undefined}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});
		expect(container.querySelector('[data-testid="task-session-reuse-behavior-box"]')).toBeNull();
	});

	it("已有绑定删掉 1 位变成无效 UUID 时绝不清空原绑定并上报 invalid_session_id；补全后无缝恢复且不弹窗", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const onIncompleteReasonChange = vi.fn();
		const existingValue: RuntimeTaskAgentSessionInitialization = {
			sourceAgentId: "claude",
			sourceSessionId: SESSION_ID_A,
			sourceSessionReuseMode: "fork_existing_session",
			sourceSessionWorkingDirectoryPath: "/tmp/worktree-orig",
		};
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="claude"
					defaultAgentId="claude"
					workspaceId="ws-1"
					value={existingValue}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
					onIncompleteSessionInitializationReasonChange={onIncompleteReasonChange}
				/>,
			);
		});
		expect(onIncompleteReasonChange).toHaveBeenLastCalledWith(null);
		const input = container.querySelector<HTMLInputElement>("input");
		expect(input).not.toBeNull();

		// 误删最后 1 位变成 35 位半截 UUID：绝不调用 onChange(undefined)，即时上报阻塞原因，但失焦前不抢先标红
		act(() => {
			if (input) {
				setControlledInputValue(input, SESSION_ID_A.slice(0, -1));
			}
		});
		expect(onChange).not.toHaveBeenCalled();
		expect(container.querySelector('[data-testid="task-session-reuse-behavior-box"]')).toBeNull();
		expect(input?.getAttribute("aria-invalid")).toBe("false");
		expect(container.textContent).not.toContain("Enter a complete session UUID.");
		expect(onIncompleteReasonChange).toHaveBeenLastCalledWith("invalid_session_id");

		// 失焦后展示红色 UUID 校验提示与 aria-invalid="true"
		act(() => {
			input?.focus();
			input?.blur();
		});
		expect(input?.getAttribute("aria-invalid")).toBe("true");
		expect(container.textContent).toContain("Enter a complete session UUID.");

		// 补回最后 1 位：直接无缝恢复原已确认高亮态，不弹窗、不重复写 onChange、解除阻塞
		act(() => {
			if (input) {
				setControlledInputValue(input, SESSION_ID_A);
			}
		});
		expect(onChange).not.toHaveBeenCalled();
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		expect(
			container
				.querySelector('[data-testid="task-session-reuse-behavior-box"]')
				?.getAttribute("data-reuse-behavior-state"),
		).toBe("confirmed");
		expect(onIncompleteReasonChange).toHaveBeenLastCalledWith(null);
	});

	it("Cursor 已有目录 A 绑定，在会话浏览器重选同 UUID 但目录为 B 的较新副本时更新为目录 B", async () => {
		vi.useFakeTimers();
		vi.mocked(getRuntimeTrpcClient).mockReturnValue({
			runtime: {
				getAvailableAgentSessions: {
					query: vi.fn(async () => ({
						sessions: [
							{
								sourceAgentId: "cursor",
								sourceSessionId: SESSION_ID_B,
								sessionTitle: "较新工作树副本 B",
								lastUpdatedAt: 1700000005000,
								previewConversationTurns: [{ role: "user", text: "最新进展" }],
								sessionWorkingDirectoryPath: "/tmp/worktree-b",
							},
						],
						nextPageCursor: null,
						totalMatchingSessions: 1,
						scanWarnings: [],
					})),
				},
			},
		} as never);

		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const existingCursorValue: RuntimeTaskAgentSessionInitialization = {
			sourceAgentId: "cursor",
			sourceSessionId: SESSION_ID_B,
			sourceSessionReuseMode: "resume_existing_session",
			sourceSessionWorkingDirectoryPath: "/tmp/worktree-a",
		};
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="cursor"
					defaultAgentId="cursor"
					workspaceId="ws-1"
					value={existingCursorValue}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});

		const browseButton = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Browse available agent sessions"]',
		);
		act(() => {
			browseButton?.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(250);
			await Promise.resolve();
		});

		const newerCopyButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.includes("较新工作树副本 B"),
		);
		expect(newerCopyButton).not.toBeNull();
		act(() => {
			newerCopyButton?.click();
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.textContent).toContain("较新工作树副本 B");

		act(() => {
			document.body.querySelector<HTMLButtonElement>('[data-testid="reuse-mode-dialog-choose-resume"]')?.click();
		});
		expect(onChange).toHaveBeenLastCalledWith({
			sourceAgentId: "cursor",
			sourceSessionId: SESSION_ID_B,
			sourceSessionReuseMode: "resume_existing_session",
			sourceSessionWorkingDirectoryPath: "/tmp/worktree-b",
		});
	});

	it("Cursor 已有目录 A 绑定，在会话浏览器重选同 UUID 但目录为空的条目时保留原目录 A", async () => {
		vi.useFakeTimers();
		vi.mocked(getRuntimeTrpcClient).mockReturnValue({
			runtime: {
				getAvailableAgentSessions: {
					query: vi.fn(async () => ({
						sessions: [
							{
								sourceAgentId: "cursor",
								sourceSessionId: SESSION_ID_B,
								sessionTitle: "缺目录的全量索引副本",
								lastUpdatedAt: 1700000005000,
								previewConversationTurns: [],
								sessionWorkingDirectoryPath: null,
							},
						],
						nextPageCursor: null,
						totalMatchingSessions: 1,
						scanWarnings: [],
					})),
				},
			},
		} as never);

		const onChange = vi.fn();
		const existingCursorValue: RuntimeTaskAgentSessionInitialization = {
			sourceAgentId: "cursor",
			sourceSessionId: SESSION_ID_B,
			sourceSessionReuseMode: "resume_existing_session",
			sourceSessionWorkingDirectoryPath: "/tmp/worktree-a",
		};
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="cursor"
					defaultAgentId="cursor"
					workspaceId="ws-1"
					value={existingCursorValue}
					onChange={onChange}
					onAgentIdChange={vi.fn()}
				/>,
			);
		});

		act(() => {
			container.querySelector<HTMLButtonElement>('button[aria-label="Browse available agent sessions"]')?.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(250);
			await Promise.resolve();
		});
		const missingDirButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.includes("缺目录的全量索引副本"),
		);
		expect(missingDirButton).not.toBeNull();
		act(() => {
			missingDirButton?.click();
		});
		act(() => {
			document.body.querySelector<HTMLButtonElement>('[data-testid="reuse-mode-dialog-choose-resume"]')?.click();
		});
		expect(onChange).toHaveBeenLastCalledWith({
			sourceAgentId: "cursor",
			sourceSessionId: SESSION_ID_B,
			sourceSessionReuseMode: "resume_existing_session",
			sourceSessionWorkingDirectoryPath: "/tmp/worktree-a",
		});
	});

	it("关闭确认弹窗（未选关闭 / 清除 ID / 选定 Fork）后将键盘焦点恢复到有效控件而不是 document.body", async () => {
		let currentValue: RuntimeTaskAgentSessionInitialization | undefined;
		const onAgentIdChange = vi.fn();
		const renderControl = (nextValue: RuntimeTaskAgentSessionInitialization | undefined) => {
			currentValue = nextValue;
			act(() => {
				root.render(
					<TaskAgentSessionInitializationControl
						agentId="antigravity"
						defaultAgentId="antigravity"
						workspaceId="ws-1"
						value={currentValue}
						onChange={(next) => {
							renderControl(next);
						}}
						onAgentIdChange={onAgentIdChange}
					/>,
				);
			});
		};
		const flushDialogCloseAutoFocus = async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		};
		renderControl(undefined);

		const input = container.querySelector<HTMLInputElement>("input");
		expect(input).not.toBeNull();
		act(() => {
			if (input) {
				setControlledInputValue(input, SESSION_ID_A);
			}
		});

		// 1. 未选直接关闭弹窗：焦点恢复到内联待选框的第一个 radio，而非 document.body
		act(() => {
			document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')?.click();
		});
		await flushDialogCloseAutoFocus();
		const radiosAfterDismiss = [
			...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]'),
		];
		expect(document.activeElement).toBe(radiosAfterDismiss[0]);

		// 2. 重开弹窗选定 Fork：焦点恢复到内联已选的 Fork radio
		const reopenPendingButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.includes("打开选择弹窗"),
		);
		act(() => {
			reopenPendingButton?.click();
		});
		act(() => {
			document.body.querySelector<HTMLButtonElement>('[data-testid="reuse-mode-dialog-choose-fork"]')?.click();
		});
		await flushDialogCloseAutoFocus();
		const radiosAfterFork = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(document.activeElement).toBe(radiosAfterFork[1]);

		// 2b. 内联切回 Resume 再切到 Fork（不经弹窗），随后输入新 UUID 并直接关闭弹窗：
		// 不受前一次内联选择污染，焦点应落在待选框首项（tabIndex=0），绝不落在未选且 tabIndex=-1 的 Fork 上
		act(() => {
			radiosAfterFork[0]?.click();
		});
		act(() => {
			radiosAfterFork[1]?.click();
		});
		act(() => {
			if (input) {
				setControlledInputValue(input, SESSION_ID_B);
			}
		});
		act(() => {
			document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')?.click();
		});
		await flushDialogCloseAutoFocus();
		const radiosForNewCandidate = [
			...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]'),
		];
		expect(radiosForNewCandidate[0]?.tabIndex).toBe(0);
		expect(radiosForNewCandidate[1]?.tabIndex).toBe(-1);
		expect(document.activeElement).toBe(radiosForNewCandidate[0]);

		// 3. 重开弹窗点「清除 Session ID」：焦点恢复回 Session ID 输入框
		const reopenForClearButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.includes("打开选择弹窗"),
		);
		act(() => {
			reopenForClearButton?.click();
		});
		const clearButton = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			(button) => button.textContent?.includes("清除 Session ID"),
		);
		act(() => {
			clearButton?.click();
		});
		await flushDialogCloseAutoFocus();
		expect(document.activeElement).toBe(input);
	});

	it("带参数重启弹窗对 Antigravity 显示专属标题与示例占位符", () => {
		act(() => {
			root.render(
				<NonModalFloatingFormWindowHostProvider>
					<AgentSessionRestartWithAdditionalStartupArgumentsDialog
						agentId="antigravity"
						workspaceId="ws-1"
						conversationSessionId="task-agy"
						runtimeSessionIncarnationId="inc-1"
						open
						openingRequestSequence={1}
						onOpenChange={() => {}}
						isAgentSessionInActiveTurn={false}
						onRestartAgentSession={async () => {}}
					/>
				</NonModalFloatingFormWindowHostProvider>,
			);
		});
		expect(document.body.textContent).toContain("带参数重启 Google Antigravity");
		const textarea = document.body.querySelector("textarea");
		expect(textarea?.placeholder).toContain("--model");
		expect(textarea?.placeholder).toContain("--effort");
	});
});
