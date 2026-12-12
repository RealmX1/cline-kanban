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

	it("TaskAgentSessionInitializationControl 对 Antigravity 渲染历史会话初始化且支持 Resume 与 Fork", () => {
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
		const select = container.querySelector("select");
		expect(select).not.toBeNull();
		expect(select?.disabled).toBe(false);
		const options = [...(select?.querySelectorAll("option") ?? [])].map((option) => option.value);
		expect(options).toEqual(["resume_existing_session", "fork_existing_session"]);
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
