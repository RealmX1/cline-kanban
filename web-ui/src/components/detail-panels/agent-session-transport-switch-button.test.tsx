import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AgentSessionTransportSwitchButton } from "@/components/detail-panels/agent-session-transport-switch-button";
import { TooltipProvider } from "@/components/ui/tooltip";

describe("AgentSessionTransportSwitchButton", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("renders concrete target transport icons (MessageSquare for ACP, Terminal for PTY)", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentSessionTransportSwitchButton
						workspaceId="ws-1"
						taskId="task-1"
						agentId="omp"
						currentSessionTransport="pty_terminal"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("svg.lucide-message-square")).not.toBeNull();
		expect(container.querySelector("svg.lucide-terminal")).toBeNull();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentSessionTransportSwitchButton
						workspaceId="ws-1"
						taskId="task-1"
						agentId="omp"
						currentSessionTransport="acp_stdio_subprocess"
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("svg.lucide-terminal")).not.toBeNull();
		expect(container.querySelector("svg.lucide-message-square")).toBeNull();
	});
});
