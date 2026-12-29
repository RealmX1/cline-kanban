import { createRoot } from "react-dom/client";
import { TaskMessageComposer } from "@/components/task-message-draft/task-message-composer";
import { TooltipProvider } from "@/components/ui/tooltip";
import "@/styles/globals.css";

const target = {
	workspaceId: "isolated",
	taskId: "ab123",
	conversationSessionId: "ab123",
	taskCreatedAtEpochMs: 1,
	taskTitle: "语音校对",
};
createRoot(document.body.appendChild(document.createElement("main"))).render(
	<TooltipProvider>
		<div className="absolute inset-x-2 bottom-8 flex flex-col">
			<TaskMessageComposer
				target={target}
				isAgentTurnRunning={false}
				terminalOverlay={{ isExpanded: true, onExpandedChange: () => {} }}
			/>
		</div>
	</TooltipProvider>,
);
