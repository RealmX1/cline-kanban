import { TopBar } from "@/components/top-bar";
import { createRoot } from "react-dom/client";
import { DevicePaceIndicator } from "@/components/peer-kanban-instance-management/device-pace-indicator";
import { PeerKanbanInstanceManagementDialog } from "@/components/peer-kanban-instance-management/peer-kanban-instance-management-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { usePeerKanbanInstanceManagementPanel } from "@/hooks/use-peer-kanban-instance-management-panel";
import { useIsMobile } from "@/hooks/use-is-mobile";
import "@/styles/globals.css";

function Harness() {
	const controller = usePeerKanbanInstanceManagementPanel([]);
	return (
		<TooltipProvider>
			<main className="min-h-screen bg-surface-0 text-text-primary">
				<TopBar
					openTargetOptions={[]}
					selectedOpenTargetId="vscode"
					onSelectOpenTarget={() => {}}
					onOpenWorkspace={() => {}}
					canOpenWorkspace={false}
					isOpeningWorkspace={false}
					shortcuts={[]}
					devicePaceControl={<DevicePaceIndicator controller={controller} isMobile={useIsMobile()} />}
				/>
				<PeerKanbanInstanceManagementDialog controller={controller} />
			</main>
		</TooltipProvider>
	);
}
createRoot(document.body.appendChild(document.createElement("div"))).render(<Harness />);
