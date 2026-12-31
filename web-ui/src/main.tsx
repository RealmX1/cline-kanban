import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import ReactDOM from "react-dom/client";
import { Toaster } from "sonner";
import App from "@/App";
import { AppErrorBoundary } from "@/components/app-error-boundary";
import { forgetCockpit, isCockpit, returnToBoard, trackCockpitWindow } from "@/components/cockpit/navigation";
import { CockpitPage } from "@/components/cockpit/page";
import { PasscodeGateProvider } from "@/components/passcode-gate";
import { TaskVisualizationPreviewPage } from "@/components/task-visualization-preview-page";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UserInterfacePreferenceMigrationConflictNotice } from "@/components/user-interface-preference-migration-conflict-notice";
import { ExpandedForegroundViewProvider } from "@/expanded-foreground-view/expanded-foreground-view-provider";
import { PageActive, PagePortal } from "@/hooks/use-page-activity";
import { isThemeId } from "@/hooks/use-theme";
import { startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins } from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";
import { migrateRenamedLocalStorageKeysIntoCurrentKeys } from "@/storage/legacy-local-storage-key-rename-migration";
import { TelemetryProvider } from "@/telemetry/posthog-provider";
import { setBoardTerminalsVisible } from "@/terminal/persistent-terminal-manager";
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

const Board = memo(App);

// 保持同一个通知宿主，切页只移动挂载点，避免清空进行中的提示。
const toastHost = document.createElement("div");
document.body.append(toastHost);

function BoardOrCockpit() {
	const [{ cockpit, boardMounted, cockpitMounted }, setPages] = useState(() => {
		const cockpit = isCockpit();
		return { cockpit, boardMounted: !cockpit, cockpitMounted: cockpit };
	});
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const board = useRef<HTMLDivElement>(null);
	useEffect(trackCockpitWindow, []);
	useLayoutEffect(() => {
		const sync = () => {
			const cockpit = isCockpit();
			setPages((prev) =>
				prev.cockpit === cockpit
					? prev
					: {
							cockpit,
							boardMounted: prev.boardMounted || !cockpit,
							cockpitMounted: prev.cockpitMounted || cockpit,
						},
			);
		};
		const detach = () => setPages((prev) => ({ ...prev, cockpitMounted: false }));
		window.addEventListener("open-cockpit", sync);
		window.addEventListener("popstate", sync);
		window.addEventListener("detach-cockpit", detach);
		return () => {
			window.removeEventListener("open-cockpit", sync);
			window.removeEventListener("popstate", sync);
			window.removeEventListener("detach-cockpit", detach);
			if (toastHost.parentElement !== document.body) document.body.append(toastHost);
			forgetCockpit();
			setBoardTerminalsVisible(true);
		};
	}, []);
	useLayoutEffect(() => {
		if (board.current) board.current.inert = cockpit;
		setBoardTerminalsVisible(!cockpit);
		(cockpit && layer ? layer : document.body).append(toastHost);
		if (!layer) return;
		if (cockpit) {
			// 浏览器原生隔离看板及其挂在 body 下的 Portal，不破坏填写窗和终端节点。
			if (!layer.open) layer.showModal();
		} else layer.close();
	}, [cockpit, layer]);

	return (
		<>
			{boardMounted && (
				<PageActive.Provider value={!cockpit}>
					<div className={cockpit ? "invisible h-full" : "h-full"} ref={board} aria-hidden={cockpit || undefined}>
						<ExpandedForegroundViewProvider>
							<Board />
						</ExpandedForegroundViewProvider>
					</div>
				</PageActive.Provider>
			)}
			{cockpitMounted && !boardMounted && <CockpitPage />}
			{cockpitMounted && boardMounted && (
				<dialog
					ref={setLayer}
					aria-label="驾驶舱"
					className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-hidden border-0 bg-surface-0 p-0 text-text-primary backdrop:bg-surface-0"
					onClose={(event) => {
						// 浏览器系统返回键或 Esc 原生关闭时，不能留下隐藏的看板。
						if (!event.currentTarget.open && isCockpit()) returnToBoard();
					}}
					onKeyDown={(event) => {
						if (event.key === "Escape" && !event.nativeEvent.isComposing) event.preventDefault();
						event.stopPropagation();
					}}
					onKeyUp={(event) => event.stopPropagation()}
				>
					<PageActive.Provider value={cockpit}>
						<PagePortal.Provider value={layer}>
							<CockpitPage />
						</PagePortal.Provider>
					</PageActive.Provider>
				</dialog>
			)}
		</>
	);
}

const notifications = (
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
);
const root = document.getElementById("root");
if (!root) {
	throw new Error("Root element was not found.");
}

ReactDOM.createRoot(root).render(
	<PasscodeGateProvider>
		<TelemetryProvider>
			<AppErrorBoundary>
				<TooltipProvider>
					{window.location.pathname === "/task-visualization-preview" ? (
						<ExpandedForegroundViewProvider>
							<TaskVisualizationPreviewPage />
						</ExpandedForegroundViewProvider>
					) : (
						<BoardOrCockpit />
					)}
					<UserInterfacePreferenceMigrationConflictNotice />
					{createPortal(notifications, toastHost)}
				</TooltipProvider>
			</AppErrorBoundary>
		</TelemetryProvider>
	</PasscodeGateProvider>,
);
