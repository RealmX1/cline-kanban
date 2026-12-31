import { KeyRound, Link2, MonitorSmartphone, Network, RefreshCw, Server } from "lucide-react";
import { useState } from "react";
import { IssuedGrantsAndAccessLogPanel } from "@/components/peer-kanban-instance-management/issued-grants-and-access-log-panel";
import { LocalKanbanInstancePanel } from "@/components/peer-kanban-instance-management/local-kanban-instance-panel";
import { PairedPeersManagementPanel } from "@/components/peer-kanban-instance-management/paired-peers-management-panel";
import { PeerPairingWizardDialog } from "@/components/peer-kanban-instance-management/peer-pairing-wizard-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { usePeerKanbanInstanceAdminData } from "@/hooks/use-peer-kanban-instance-admin-data";
import type {
	PeerKanbanInstanceManagementPanelController,
	PeerKanbanInstanceManagementTab,
} from "@/hooks/use-peer-kanban-instance-management-panel";
import { formatPeerTimestampRelativeZh } from "@/utils/peer-kanban-instance-access-presentation";
import { useDeviceUsage } from "./device-account-usage";
import { PeerStatusOverview, useOverviewPeers } from "./peer-status-overview";

interface PeerKanbanInstanceManagementDialogProps {
	controller: PeerKanbanInstanceManagementPanelController;
}

// 两个页签共用用量读取，设备、授权和可达性一致时沿用刷新周期。
function DevicePanels({
	data,
	controller,
}: PeerKanbanInstanceManagementDialogProps & { data: ReturnType<typeof usePeerKanbanInstanceAdminData> }) {
	const displayedPeers = useOverviewPeers(data, controller);
	const overview = controller.activeTab === "overview";
	const usage = useDeviceUsage(
		data.hasRefreshedSinceOpen,
		overview ? displayedPeers : data.peers,
		data.lastRefreshedAtEpochMs,
		true,
		controller,
	);
	return (
		<>
			{data.errorMessage && (
				<p role="alert" className="text-sm text-status-red">
					{data.errorMessage}
				</p>
			)}
			{overview ? (
				<PeerStatusOverview
					displayedPeers={displayedPeers}
					usage={usage}
					controller={controller}
					adminData={data}
				/>
			) : (
				<PairedPeersManagementPanel
					localName={data.overview?.identity.displayName}
					usage={usage}
					peers={data.peers}
					grants={data.grants}
					focusTarget={controller.focusTarget}
					onRefreshAll={data.refreshAll}
					onOpenPairingWizard={controller.openPairingWizard}
					onNavigateToGrantsTab={() => controller.setActiveTab("grants")}
				/>
			)}
			{usage.dialog}
		</>
	);
}

export function PeerKanbanInstanceManagementDialog({
	controller,
}: PeerKanbanInstanceManagementDialogProps): React.ReactElement {
	const [accessLogGrantIdFilter, setAccessLogGrantIdFilter] = useState<string | null>(null);
	const data = usePeerKanbanInstanceAdminData({
		enabled: controller.isOpen || controller.isPairingWizardOpen,
		includeAccessLog: controller.isOpen && controller.activeTab === "grants",
		accessLogGrantIdFilter,
	});

	const activeGrantCount = data.grants.filter((grant) => grant.revokedAtEpochMs === null).length;

	const tabs: ReadonlyArray<{
		id: PeerKanbanInstanceManagementTab;
		label: string;
		icon: React.ReactNode;
		badge?: number;
	}> = [
		{ id: "overview", label: "状态总览", icon: <Network size={14} /> },
		{ id: "local", label: "本机与入口", icon: <Server size={14} /> },
		{ id: "peers", label: "已配对设备", icon: <MonitorSmartphone size={14} />, badge: data.peers.length },
		{ id: "grants", label: "已签发授权与来访", icon: <KeyRound size={14} />, badge: activeGrantCount },
	];

	return (
		<>
			<Dialog
				onEscapeKeyDown={(event) => {
					if (document.activeElement?.matches('[data-window] button[aria-expanded="true"]'))
						event.preventDefault();
				}}
				open={controller.isOpen}
				onOpenChange={controller.setIsOpen}
				size="wide"
				expandable
			>
				<DialogHeader
					title={controller.activeTab === "overview" ? "跨实例互联" : "跨实例连接与权限管理"}
					icon={<Network size={15} />}
				>
					<div className="flex shrink-0 items-center gap-1">
						{data.lastRefreshedAtEpochMs ? (
							<span className="hidden text-[11px] text-text-tertiary sm:inline">
								更新于 {formatPeerTimestampRelativeZh(data.lastRefreshedAtEpochMs)}
							</span>
						) : null}
						<Button
							size="xs"
							variant="default"
							icon={<Link2 size={12} />}
							onClick={(event) => {
								event.currentTarget.focus({ preventScroll: true });
								controller.openPairingWizard(controller.activeTab === "grants" ? "issue" : "pair");
							}}
						>
							配对向导
						</Button>
						<Button
							size="xs"
							variant="ghost"
							icon={data.isRefreshing ? <Spinner size={12} /> : <RefreshCw size={12} />}
							disabled={data.isRefreshing || data.isLoading}
							className="max-sm:min-w-11"
							aria-label="刷新跨实例管理状态"
							onClick={() => void data.refreshAll()}
						>
							<span className="hidden sm:inline">刷新</span>
						</Button>
					</div>
				</DialogHeader>

				{/* 管理页签 */}
				<div
					role="tablist"
					aria-label="跨实例管理页签"
					className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-surface-2 px-3 py-1.5"
				>
					{tabs.map((tab) => {
						const isSelected = controller.activeTab === tab.id;
						return (
							<button
								key={tab.id}
								type="button"
								role="tab"
								aria-selected={isSelected}
								data-testid={`peer-management-tab-${tab.id}`}
								onClick={() => {
									if (controller.focusTarget?.deviceUsageId) controller.clearFocusTarget();
									controller.setActiveTab(tab.id);
								}}
								className={cn(
									"inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
									isSelected
										? "bg-surface-1 text-text-primary shadow-sm ring-1 ring-border-bright"
										: "text-text-secondary hover:bg-surface-3 hover:text-text-primary",
								)}
							>
								{tab.icon}
								<span>{tab.label}</span>
								{tab.badge !== undefined ? (
									<span className="rounded-full bg-surface-3 px-1.5 py-px text-[10px] tabular-nums text-text-secondary">
										{tab.badge}
									</span>
								) : null}
							</button>
						);
					})}
				</div>

				<DialogBody className="p-4">
					{controller.activeTab === "overview" || (controller.activeTab === "peers" && data.overview) ? (
						<DevicePanels data={data} controller={controller} />
					) : data.isLoading && !data.overview ? (
						<div className="flex flex-col items-center justify-center gap-3 py-16 text-xs text-text-secondary">
							<Spinner size={24} />
							<span>正在读取本机跨实例状态与授权配置…</span>
						</div>
					) : data.errorMessage && !data.overview ? (
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
							<p className="text-sm text-status-red" role="alert">
								加载失败：{data.errorMessage}
							</p>
							<Button size="sm" variant="default" onClick={() => void data.refreshAll()}>
								重试
							</Button>
						</div>
					) : data.overview ? (
						<>
							{data.errorMessage ? (
								<div className="mb-3 rounded-md border border-status-red/40 bg-status-red/10 px-3 py-2 text-xs text-status-red">
									部分刷新失败：{data.errorMessage}
								</div>
							) : null}

							{controller.activeTab === "local" ? (
								<LocalKanbanInstancePanel
									overview={data.overview}
									onOverviewUpdated={data.setOverview}
									onOpenPairingWizard={controller.openPairingWizard}
								/>
							) : null}

							{controller.activeTab === "grants" ? (
								<IssuedGrantsAndAccessLogPanel
									overview={data.overview}
									grants={data.grants}
									latestAccessAtEpochMsByGrantId={data.latestAccessAtEpochMsByGrantId}
									peers={data.peers}
									accessLogEntries={data.accessLogEntries}
									isAccessLogLoading={data.isAccessLogLoading}
									accessLogErrorMessage={data.accessLogErrorMessage}
									accessLogGrantIdFilter={accessLogGrantIdFilter}
									onChangeAccessLogGrantIdFilter={setAccessLogGrantIdFilter}
									onRefreshAccessLog={() => data.refreshAccessLog()}
									onOverviewUpdated={data.setOverview}
									onRefreshAll={data.refreshAll}
									onOpenPairingWizard={controller.openPairingWizard}
								/>
							) : null}
						</>
					) : null}
				</DialogBody>
			</Dialog>

			<PeerPairingWizardDialog
				open={controller.isPairingWizardOpen}
				initialRole={controller.pairingWizardInitialRole}
				localOverview={data.overview}
				isLoadingOverview={data.isLoading}
				overviewError={data.errorMessage}
				onRetryLoadOverview={data.refreshAll}
				existingPeers={data.peers}
				onOpenChange={controller.setIsPairingWizardOpen}
				onOverviewUpdated={data.setOverview}
				onCompleted={data.refreshAll}
			/>
		</>
	);
}
