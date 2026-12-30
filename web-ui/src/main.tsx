import { useEffect, useSyncExternalStore } from "react";
import ReactDOM from "react-dom/client";
import { Toaster } from "sonner";
import App from "@/App";
import { AppErrorBoundary } from "@/components/app-error-boundary";
import { isCockpit, trackCockpitWindow } from "@/components/cockpit/navigation";
import { CockpitPage } from "@/components/cockpit/page";
import { PasscodeGateProvider } from "@/components/passcode-gate";
import { TaskVisualizationPreviewPage } from "@/components/task-visualization-preview-page";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UserInterfacePreferenceMigrationConflictNotice } from "@/components/user-interface-preference-migration-conflict-notice";
import { ExpandedForegroundViewProvider } from "@/expanded-foreground-view/expanded-foreground-view-provider";
import { isThemeId } from "@/hooks/use-theme";
import { startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins } from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";
import { migrateRenamedLocalStorageKeysIntoCurrentKeys } from "@/storage/legacy-local-storage-key-rename-migration";
import { TelemetryProvider } from "@/telemetry/posthog-provider";
import "@/styles/globals.css";

import { expireClips } from "@/voice/retry";

void expireClips().catch(() => {});
window.addEventListener("pageshow", () => void expireClips().catch(() => {}));

// 必须早于 React 渲染：任何消费者一旦先读到空值并把默认值写回新键，搬迁就再也搬不动了。
migrateRenamedLocalStorageKeysIntoCurrentKeys();

// 异步：读到之前界面先用 localStorage 镜像跑，读到后再切到服务端那份并把本地那份合并上去。
startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins();

// Apply the persisted theme synchronously before first paint to prevent a flash.
try {
	const _savedTheme = localStorage.getItem("kanban.theme");
	if (isThemeId(_savedTheme) && _savedTheme !== "default") {
		document.documentElement.setAttribute("data-theme", _savedTheme);
	}
} catch {
	// Ignore storage access failures and keep the default theme.
}

function subscribeToNavigation(update: () => void) {
	window.addEventListener("open-cockpit", update);
	window.addEventListener("popstate", update);
	return () => {
		window.removeEventListener("open-cockpit", update);
		window.removeEventListener("popstate", update);
	};
}

function BoardOrCockpit() {
	// 切换时释放看板的全局快捷键、终端和订阅，保留当前标签页的滚动记忆。
	useEffect(trackCockpitWindow, []);
	const cockpit = useSyncExternalStore(subscribeToNavigation, isCockpit);
	return cockpit ? <CockpitPage /> : <App />;
}

const root = document.getElementById("root");
if (!root) {
	throw new Error("Root element was not found.");
}

ReactDOM.createRoot(root).render(
	<PasscodeGateProvider>
		<TelemetryProvider>
			<AppErrorBoundary>
				<TooltipProvider>
					<ExpandedForegroundViewProvider>
						{window.location.pathname === "/task-visualization-preview" ? (
							<TaskVisualizationPreviewPage />
						) : (
							<BoardOrCockpit />
						)}
					</ExpandedForegroundViewProvider>
					<UserInterfacePreferenceMigrationConflictNotice />
					<Toaster
						theme="dark"
						position="bottom-right"
						offset={{ bottom: "calc(24px + var(--kb-terminal-virtual-key-bar-viewport-bottom-inset, 0px))" }}
						mobileOffset={{
							bottom: "calc(16px + var(--kb-terminal-virtual-key-bar-viewport-bottom-inset, 0px))",
						}}
						toastOptions={{
							style: {
								background: "var(--color-surface-1)",
								border: "1px solid var(--color-border)",
								color: "var(--color-text-primary)",
								fontSize: "13px",
								whiteSpace: "pre-line",
							},
						}}
					/>
				</TooltipProvider>
			</AppErrorBoundary>
		</TelemetryProvider>
	</PasscodeGateProvider>,
);
