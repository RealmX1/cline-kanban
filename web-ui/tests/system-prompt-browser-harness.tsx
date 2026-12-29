import { createRoot } from "react-dom/client";
import { AgentSystemPromptButton } from "../src/components/agent-system-prompt-editor";
import { NonModalFloatingFormWindowHostProvider } from "../src/components/non-modal-floating-form-window-host-provider";
import { TooltipProvider } from "../src/components/ui/tooltip";
import "../src/styles/globals.css";

createRoot(document.body.appendChild(document.createElement("div"))).render(
	<TooltipProvider>
		<NonModalFloatingFormWindowHostProvider>
			<AgentSystemPromptButton
				workspaceId="isolated"
				agentId="codex"
				task={{ taskId: "abc12", conversationSessionId: "abc12", createdAt: 42 }}
			/>
		</NonModalFloatingFormWindowHostProvider>
	</TooltipProvider>,
);
