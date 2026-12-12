import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionRestartWithAdditionalStartupArgumentsDialog } from "@/components/detail-panels/agent-session-restart-with-additional-startup-arguments-dialog";
import { NonModalFloatingFormWindowHostProvider } from "@/components/non-modal-floating-form-window-host-provider";
import { TaskAgentSessionInitializationControl } from "@/components/task-agent-session-initialization-control";
import type { RuntimeTaskAgentSessionInitialization } from "@/runtime/types";

describe("Antigravity Web UI 适配", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("TaskAgentSessionInitializationControl 对 Antigravity 并排展示默认 Resume 与备选 Fork，支持切换并提示首轮缓存预期", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const value: RuntimeTaskAgentSessionInitialization = {
			sourceAgentId: "antigravity",
			sourceSessionId: "11111111-2222-4333-8444-555555555555",
			sourceSessionReuseMode: "resume_existing_session",
		};
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="antigravity"
					defaultAgentId="antigravity"
					workspaceId="ws-1"
					value={value}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});
		expect(container.textContent).toContain("Initialize agent session");
		expect(container.textContent).toContain("Google Antigravity resumes the selected conversation directly");
		const radioGroup = container.querySelector('[role="radiogroup"]');
		expect(radioGroup).not.toBeNull();
		const radios = [...(radioGroup?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])];
		expect(radios).toHaveLength(2);
		expect(radios[0]?.textContent).toContain("Resume existing session");
		expect(radios[0]?.textContent).toContain("Default");
		expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(radios[1]?.textContent).toContain("Fork into a new session");
		expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
		expect(radios[1]?.disabled).toBe(false);

		act(() => {
			radios[1]?.click();
		});
		expect(onChange).toHaveBeenCalledWith({
			...value,
			sourceSessionReuseMode: "fork_existing_session",
		});

		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="antigravity"
					defaultAgentId="antigravity"
					workspaceId="ws-1"
					value={{ ...value, sourceSessionReuseMode: "fork_existing_session" }}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});
		expect(container.textContent).toContain("ACP session/fork");
		expect(container.textContent).toContain("Turn 1 typically does not reuse the parent session's prompt cache");
	});

	it("TaskAgentSessionInitializationControl 支持填入 Session ID 前预选 Fork，且对 Cursor 禁用 Fork", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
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
		const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios).toHaveLength(2);
		act(() => {
			radios[1]?.click();
		});
		expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
		const input = container.querySelector<HTMLInputElement>("input");
		expect(input).not.toBeNull();
		const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		act(() => {
			nativeInputValueSetter?.call(input, "11111111-2222-4333-8444-555555555555");
			input?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(onChange).toHaveBeenCalledWith({
			sourceAgentId: "antigravity",
			sourceSessionId: "11111111-2222-4333-8444-555555555555",
			sourceSessionReuseMode: "fork_existing_session",
		});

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
		const cursorRadios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(cursorRadios).toHaveLength(2);
		expect(cursorRadios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(cursorRadios[1]?.disabled).toBe(true);
		expect(cursorRadios[1]?.textContent).toContain("Unavailable for Cursor");
		act(() => {
			cursorRadios[0]?.focus();
			cursorRadios[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		});
		expect(cursorRadios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(document.activeElement).toBe(cursorRadios[0]);
	});

	it("TaskAgentSessionInitializationControl 在外部清空或切换 Agent 时重置回默认 Resume，且支持方向键与 roving tabIndex", () => {
		const onChange = vi.fn();
		const onAgentIdChange = vi.fn();
		const forkValue: RuntimeTaskAgentSessionInitialization = {
			sourceAgentId: "antigravity",
			sourceSessionId: "11111111-2222-4333-8444-555555555555",
			sourceSessionReuseMode: "fork_existing_session",
		};
		act(() => {
			root.render(
				<TaskAgentSessionInitializationControl
					agentId="antigravity"
					defaultAgentId="antigravity"
					workspaceId="ws-1"
					value={forkValue}
					onChange={onChange}
					onAgentIdChange={onAgentIdChange}
				/>,
			);
		});
		let radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios[0]?.tabIndex).toBe(-1);
		expect(radios[1]?.tabIndex).toBe(0);
		expect(radios[1]?.getAttribute("aria-checked")).toBe("true");

		// 1. 外部重置 value 为 undefined（如 Create more 连续建卡）时，回到默认 Resume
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
		radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(radios[0]?.tabIndex).toBe(0);
		expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
		expect(radios[1]?.tabIndex).toBe(-1);

		// 2. 方向键切换选项并移动焦点
		act(() => {
			radios[0]?.focus();
			radios[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		});
		radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
		expect(radios[1]?.tabIndex).toBe(0);
		expect(document.activeElement).toBe(radios[1]);

		// 3. 切换 Agent（claude -> antigravity）时重置回默认 Resume，不残留 Fork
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
		radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
		act(() => {
			radios[1]?.click();
		});
		expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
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
		radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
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
