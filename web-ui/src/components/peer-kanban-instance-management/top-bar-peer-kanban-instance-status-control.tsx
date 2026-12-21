import * as Popover from "@radix-ui/react-popover";
import { AlertTriangle, Link2, Network, RefreshCw, Settings2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useDeviceUsage } from "@/components/peer-kanban-instance-management/device-account-usage";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { usePeerKanbanInstanceAdminData } from "@/hooks/use-peer-kanban-instance-admin-data";
import type { PeerKanbanInstanceManagementPanelController } from "@/hooks/use-peer-kanban-instance-management-panel";
import { recheckPairedPeer, updatePairedPeerEndpoints } from "@/runtime/peer-kanban-instance-admin-query";
import {
	describePeerReachabilityFailureReasonCode,
	labelForPeerStateTransport,
	PEER_PERMISSION_LEVEL_METADATA,
} from "@/utils/peer-kanban-instance-access-presentation";

interface TopBarPeerKanbanInstanceStatusControlProps {
	controller: PeerKanbanInstanceManagementPanelController;
	isMobile: boolean;
}

// 顶栏跨实例状态指示器 + 快捷状态 Popover（方案 B）：
// - 收起态仅消费既有 projects 推流（topBarStatusSummary），零额外轮询、不提前创建本机身份文件；
// - 展开 Popover 时才按需拉取本机入口与最新对端状态，支持单设备一键重检、本地隧道异常一键切备路、打开完整管理台。
export function TopBarPeerKanbanInstanceStatusControl({
	controller,
	isMobile,
}: TopBarPeerKanbanInstanceStatusControlProps): React.ReactElement {
	const [isPopoverOpen, setIsPopoverOpen] = useState(false);
	const [busyPeerId, setBusyPeerId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const { topBarStatusSummary } = controller;
	const adminData = usePeerKanbanInstanceAdminData({
		enabled: isPopoverOpen,
		includeAccessLog: false,
	});

	const indicatorDotClass =
		topBarStatusSummary.overallTone === "healthy"
			? "bg-status-green"
			: topBarStatusSummary.overallTone === "warning"
				? "bg-status-orange"
				: topBarStatusSummary.overallTone === "error"
					? "bg-status-red"
					: "bg-text-tertiary/60";

	const buttonLabel =
		topBarStatusSummary.totalPeerCount === 0
			? ""
			: topBarStatusSummary.overallTone === "error"
				? "异常"
				: `${topBarStatusSummary.reachablePeerCount}/${topBarStatusSummary.totalPeerCount}`;

	const handleRecheck = async (peerId: string) => {
		setBusyPeerId(peerId);
		setActionError(null);
		try {
			await recheckPairedPeer(peerId);
			await adminData.refreshAll();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusyPeerId(null);
		}
	};

	const handleSwitchToBackupEndpoint = async (peerId: string, backupEndpointId: string) => {
		setBusyPeerId(peerId);
		setActionError(null);
		try {
			await updatePairedPeerEndpoints({
				instance: peerId,
				activeIngressEndpointId: backupEndpointId,
			});
			await adminData.refreshAll();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusyPeerId(null);
		}
	};

	const activeListener = adminData.overview?.activeIngressListenerInThisRuntimeProcess ?? null;
	const configuredListener = adminData.overview?.settings.ingressListener ?? null;
	const activeIncoming = adminData.overview?.activeIncomingConnections;
	const totalIncoming = activeIncoming
		? activeIncoming.stateStreamCount + activeIncoming.terminalCount + activeIncoming.materialStreamCount
		: 0;

	// 当 Popover 已拉取到权威列表后（lastRefreshedAtEpochMs !== null），始终以权威列表为准（即使清空为 []），
	// 并实时叠加 projects 推流里的最新可达性/故障/活跃端点变化，同时并入弹窗打开期间新配对并推流到达的设备，
	// 避免弹窗打开期间与顶栏指示灯状态脱节。
	const displayedPeers = useMemo(() => {
		const buildStreamFallbackPeer = (summary: (typeof topBarStatusSummary.peers)[number]) => ({
			peer: {
				persistentKanbanInstanceId: summary.persistentKanbanInstanceId,
				displayName: summary.displayName,
				ingressBaseUrl: summary.activeIngressEndpointBaseUrl ?? "",
				ingressEndpoints: [],
				grantId: summary.grantId ?? "",
				addedAtEpochMs: 0,
			},
			reachabilityStatus: summary.reachabilityStatus,
			reachabilityFailureReasonCode: summary.reachabilityFailureReasonCode,
			reachabilityMessage: null,
			lastSuccessfulReadAtEpochMs: summary.lastSuccessfulReadAtEpochMs,
			activeIngressEndpointId: summary.activeIngressEndpointId,
			activeIngressEndpointLabel: summary.activeIngressEndpointLabel,
			activeIngressEndpointBaseUrl: summary.activeIngressEndpointBaseUrl ?? "",
			transportSecurityMode: summary.transportSecurityMode ?? "plaintext_http",
			activeStateTransport: summary.activeStateTransport ?? "disconnected",
			grantedPermissionLevel: summary.grantedPermissionLevel,
			acceptsNewTasksFromPeerInstances: null,
			releasesTasksToPeerInstances: null,
			peerProtocolVersionCompatible: null,
			lastObservedRoundTripLatencyMs: null,
		});
		const streamByPeerId = new Map(
			topBarStatusSummary.peers.map((summary) => [summary.persistentKanbanInstanceId, summary]),
		);
		if (adminData.lastRefreshedAtEpochMs !== null) {
			const seenPeerIds = new Set<string>();
			const mergedExistingPeers = adminData.peers.map((peerStatus) => {
				seenPeerIds.add(peerStatus.peer.persistentKanbanInstanceId);
				const streamPeer = streamByPeerId.get(peerStatus.peer.persistentKanbanInstanceId);
				if (!streamPeer) return peerStatus;
				return {
					...peerStatus,
					reachabilityStatus: streamPeer.reachabilityStatus,
					reachabilityFailureReasonCode: streamPeer.reachabilityFailureReasonCode,
					activeIngressEndpointId: streamPeer.activeIngressEndpointId ?? peerStatus.activeIngressEndpointId,
					activeIngressEndpointLabel:
						streamPeer.activeIngressEndpointLabel ?? peerStatus.activeIngressEndpointLabel,
					activeIngressEndpointBaseUrl:
						streamPeer.activeIngressEndpointBaseUrl ?? peerStatus.activeIngressEndpointBaseUrl,
					activeStateTransport: streamPeer.activeStateTransport ?? peerStatus.activeStateTransport,
					grantedPermissionLevel: streamPeer.grantedPermissionLevel ?? peerStatus.grantedPermissionLevel,
					lastSuccessfulReadAtEpochMs:
						streamPeer.lastSuccessfulReadAtEpochMs ?? peerStatus.lastSuccessfulReadAtEpochMs,
				};
			});
			const newlyStreamedPeers = topBarStatusSummary.peers
				.filter((summary) => !seenPeerIds.has(summary.persistentKanbanInstanceId))
				.map(buildStreamFallbackPeer);
			return [...mergedExistingPeers, ...newlyStreamedPeers];
		}
		return topBarStatusSummary.peers.map(buildStreamFallbackPeer);
	}, [adminData.lastRefreshedAtEpochMs, adminData.peers, topBarStatusSummary.peers]);

	const usage = useDeviceUsage(
		isPopoverOpen && adminData.hasRefreshedSinceOpen,
		displayedPeers,
		adminData.lastRefreshedAtEpochMs,
		() => setIsPopoverOpen(false),
	);
	return (
		<>
			<Popover.Root open={isPopoverOpen} onOpenChange={setIsPopoverOpen}>
				<Popover.Trigger asChild>
					<Button
						variant="ghost"
						size="sm"
						icon={
							<span className="relative inline-flex items-center">
								<Network size={16} aria-hidden="true" />
								{topBarStatusSummary.totalPeerCount > 0 ? (
									<span
										className={cn(
											"absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-1 ring-surface-1",
											indicatorDotClass,
										)}
									/>
								) : null}
							</span>
						}
						aria-label="跨实例互联状态与管理"
						title="跨实例互联状态与管理"
						data-testid="top-bar-peer-instance-status-trigger"
						data-verification-anchor="top-bar-peer-instance-status-control"
						className={cn(
							"ml-0.5 shrink-0 tabular-nums",
							isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME,
							topBarStatusSummary.overallTone === "warning" && "text-status-orange",
							topBarStatusSummary.overallTone === "error" && "text-status-red",
						)}
					>
						{!isMobile && buttonLabel ? <span className="whitespace-nowrap">{buttonLabel}</span> : null}
					</Button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						align="end"
						sideOffset={6}
						collisionPadding={12}
						aria-label="跨实例互联快捷状态"
						data-testid="top-bar-peer-instance-status-popover"
						className="z-50 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto w-96 max-w-[calc(100vw-24px)] rounded-lg border border-border-bright bg-surface-2 p-3.5 text-xs text-text-primary shadow-xl"
					>
						<div className="mb-2.5 flex items-center justify-between gap-2">
							<div className="flex items-center gap-1.5">
								<Network size={14} className="text-text-secondary" />
								<h2 className="text-sm font-semibold">跨实例互联状态</h2>
							</div>
							<Popover.Close asChild>
								<Button
									variant="ghost"
									size="xs"
									icon={<X size={14} />}
									aria-label="关闭跨实例状态弹窗"
									className={cn(isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME)}
								/>
							</Popover.Close>
						</div>

						<div className="mb-1.5 flex items-center justify-between text-[11px] text-text-secondary">
							<span>已配对设备</span>
							<span>本机 + {displayedPeers.length} 台</span>
						</div>
						<div className="rounded-md border border-border bg-surface-1 px-2.5 py-2">
							{adminData.isLoading && !adminData.overview ? (
								<div className="flex items-center gap-2 text-text-secondary">
									<Spinner size={12} />
									<span>正在读取本机入口状态…</span>
								</div>
							) : adminData.overview ? (
								<div className="space-y-1">
									<div className="flex items-center justify-between gap-2">
										<span className="font-medium text-text-primary">
											本机：{adminData.overview.identity.displayName}
										</span>
										<span
											className={cn(
												"rounded-full px-1.5 py-0.5 text-[10px] font-medium",
												activeListener
													? "bg-status-green/15 text-status-green"
													: configuredListener
														? "bg-status-red/15 text-status-red"
														: "bg-surface-3 text-text-secondary",
											)}
										>
											{activeListener
												? `监听 ${activeListener.host}:${activeListener.port}`
												: configuredListener
													? "监听失败"
													: "入口未开启"}
										</span>
									</div>
									<div className="flex items-center justify-between text-[11px] text-text-secondary">
										<span>
											{activeListener
												? activeListener.tls && activeListener.tls.mode !== "none"
													? "端到端 TLS 已开启"
													: "明文 HTTP"
												: "不接受入站连接"}
										</span>
										<span>活跃来访：{totalIncoming}</span>
									</div>
								</div>
							) : (
								<div className="text-text-secondary">本机入口状态暂不可用</div>
							)}
							{usage.render()}
						</div>

						{/* 已配对对端列表 */}
						<div className="mt-2.5">
							{displayedPeers.length === 0 ? (
								<div className="rounded-md border border-dashed border-border bg-surface-1/60 px-3 py-4 text-center text-[11px] text-text-secondary">
									尚未配对其他设备，可通过配对向导快速连接或签发配对码。
								</div>
							) : (
								<div className="space-y-1.5">
									{displayedPeers.map((peerStatus) => {
										const peerId = peerStatus.peer.persistentKanbanInstanceId;
										const diagnosis = describePeerReachabilityFailureReasonCode(
											peerStatus.reachabilityFailureReasonCode,
										);
										const backupEndpoint = (peerStatus.peer.ingressEndpoints ?? []).find(
											(ep) => ep.id !== peerStatus.activeIngressEndpointId,
										);
										const dotColor =
											peerStatus.reachabilityStatus === "reachable"
												? "bg-status-green"
												: peerStatus.reachabilityStatus === "access_denied" ||
														peerStatus.reachabilityStatus === "peer_reported_error"
													? "bg-status-red"
													: "bg-status-orange";

										return (
											<div
												key={peerId}
												className="rounded-md border border-border bg-surface-1 px-2.5 py-2 hover:border-border-bright"
											>
												<div className="flex items-center justify-between gap-2">
													<button
														type="button"
														className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
														onClick={() => {
															setIsPopoverOpen(false);
															controller.openPeerDetails(peerId, {
																expandEndpoints: peerStatus.reachabilityStatus !== "reachable",
															});
														}}
													>
														<span className={cn("h-2 w-2 shrink-0 rounded-full", dotColor)} />
														<span className="truncate font-medium text-text-primary">
															{peerStatus.peer.displayName}
														</span>
														{peerStatus.grantedPermissionLevel ? (
															<span className="shrink-0 rounded bg-surface-3 px-1 py-px text-[10px] text-text-secondary">
																{
																	PEER_PERMISSION_LEVEL_METADATA[peerStatus.grantedPermissionLevel]
																		.shortLabel
																}
															</span>
														) : null}
													</button>
													<div className="flex shrink-0 items-center gap-1">
														{peerStatus.reachabilityFailureReasonCode ===
															"local_tunnel_port_not_listening" && backupEndpoint ? (
															<Button
																size="xs"
																variant="primary"
																disabled={busyPeerId === peerId}
																onClick={() =>
																	void handleSwitchToBackupEndpoint(peerId, backupEndpoint.id)
																}
															>
																切备路
															</Button>
														) : null}
														<Button
															size="xs"
															variant="ghost"
															icon={
																busyPeerId === peerId ? <Spinner size={11} /> : <RefreshCw size={11} />
															}
															disabled={busyPeerId === peerId}
															aria-label={`重检 ${peerStatus.peer.displayName}`}
															onClick={() => void handleRecheck(peerId)}
														/>
													</div>
												</div>
												<div className="mt-1 flex flex-wrap items-center justify-between gap-1 text-[10px] text-text-secondary">
													<span className="truncate">
														{labelForPeerStateTransport(peerStatus.activeStateTransport)} ·{" "}
														{peerStatus.activeIngressEndpointLabel ??
															peerStatus.activeIngressEndpointBaseUrl}
													</span>
													{peerStatus.lastObservedRoundTripLatencyMs != null ? (
														<span className="tabular-nums">
															{peerStatus.lastObservedRoundTripLatencyMs} ms
														</span>
													) : null}
												</div>
												{usage.render(peerId)}
												{peerStatus.reachabilityStatus !== "reachable" && diagnosis ? (
													<div className="mt-1 flex items-center gap-1 text-[10px] text-status-orange">
														<AlertTriangle size={10} className="shrink-0" />
														<span className="truncate">{diagnosis.title}</span>
													</div>
												) : null}
											</div>
										);
									})}
								</div>
							)}
						</div>

						{actionError ? (
							<p className="mt-2 text-[11px] text-status-red" role="alert">
								{actionError}
							</p>
						) : null}

						{/* 底部快捷入口 */}
						<div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-2.5">
							<Button
								size="sm"
								variant="default"
								icon={<Link2 size={13} />}
								onClick={() => {
									setIsPopoverOpen(false);
									controller.openPairingWizard("pair");
								}}
							>
								配对向导
							</Button>
							<Button
								size="sm"
								variant="primary"
								icon={<Settings2 size={13} />}
								data-testid="popover-open-peer-management-button"
								onClick={() => {
									setIsPopoverOpen(false);
									controller.openManagementDialog();
								}}
							>
								打开跨实例管理
							</Button>
						</div>
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
			{usage.dialog}
		</>
	);
}
