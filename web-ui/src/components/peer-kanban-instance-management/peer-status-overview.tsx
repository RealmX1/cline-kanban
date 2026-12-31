import { AlertTriangle, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { useDeviceUsage } from "@/components/peer-kanban-instance-management/device-account-usage";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { PeerKanbanInstanceAdminDataState } from "@/hooks/use-peer-kanban-instance-admin-data";
import type { PeerKanbanInstanceManagementPanelController } from "@/hooks/use-peer-kanban-instance-management-panel";
import { recheckPairedPeer, updatePairedPeerEndpoints } from "@/runtime/peer-kanban-instance-admin-query";
import {
	describePeerReachabilityFailureReasonCode,
	formatPeerTimestampRelativeZh,
	labelForPeerStateTransport,
	PEER_PERMISSION_LEVEL_METADATA,
	peerReachabilityTone,
} from "@/utils/peer-kanban-instance-access-presentation";
import { type ActivityDevice, DeviceComparison, TestAndTrainDetails } from "./device-activity";
export function useOverviewPeers(
	adminData: PeerKanbanInstanceAdminDataState,
	{ topBarStatusSummary }: PeerKanbanInstanceManagementPanelController,
) {
	// 总览已拉取到权威列表后（lastRefreshedAtEpochMs !== null），始终以权威列表为准（即使清空为 []），
	// 并实时叠加 projects 推流里的最新可达性/故障/活跃端点变化，同时并入弹窗打开期间新配对并推流到达的设备，
	// 避免弹窗打开期间与顶栏指示灯状态脱节。
	return useMemo(() => {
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
				// 管理接口和项目推流可能先后到达。不同授权的可达性不能覆盖当前配对。
				if (!streamPeer || (streamPeer.grantId && streamPeer.grantId !== peerStatus.peer.grantId))
					return peerStatus;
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
}

export function PeerStatusOverview({
	displayedPeers,
	usage,
	adminData,
	controller,
}: {
	displayedPeers: ReturnType<typeof useOverviewPeers>;
	usage: ReturnType<typeof useDeviceUsage>;
	adminData: PeerKanbanInstanceAdminDataState;
	controller: PeerKanbanInstanceManagementPanelController;
}) {
	const [busyPeerId, setBusyPeerId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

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

	const usageSection = useRef<HTMLElement>(null);
	const target = controller.focusTarget;
	const [view, setView] = useState<"overview" | "usage" | "activity">(target?.deviceUsageId ? "usage" : "overview");
	const [selectedId, setSelectedId] = useState("");
	const clearFocusTarget = controller.clearFocusTarget;
	useEffect(() => {
		if (target?.deviceUsageId) setView("usage");
	}, [target]);
	useEffect(() => {
		if (
			!target?.deviceUsageId ||
			view !== "usage" ||
			!adminData.hasRefreshedSinceOpen ||
			(!usage.ready && !adminData.errorMessage)
		)
			return;
		setSelectedId(target.deviceUsageId === "local" ? "" : target.deviceUsageId);
		const section = usageSection.current;
		if (!section) return;
		const el =
			Array.from(section.querySelectorAll<HTMLElement>("[data-usage-device]")).find(
				(e) => e.dataset.usageDevice === target.deviceUsageId,
			) ?? section;
		clearFocusTarget();
		el.focus({ preventScroll: true });
		el.scrollIntoView?.({ block: "start" });
	}, [target, clearFocusTarget, view, adminData.hasRefreshedSinceOpen, adminData.errorMessage, usage.ready]);

	const [diagnostics, setDiagnostics] = useState(false);
	const refreshAt = adminData.lastRefreshedAtEpochMs;
	// 推流授权只用于使旧结果失效，查询始终由本机服务端按配对清单重新核验。
	const streamGrants = new Map(
		controller.topBarStatusSummary.peers.map((p) => [p.persistentKanbanInstanceId, p.grantId]),
	);
	const devices: ActivityDevice[] = [
		{ id: "", name: "本机", refreshAt },
		...displayedPeers.map(({ peer, reachabilityStatus }) => ({
			id: peer.persistentKanbanInstanceId,
			name: peer.displayName,
			grantId: adminData.hasRefreshedSinceOpen ? peer.grantId : undefined,
			streamGrantId: streamGrants.get(peer.persistentKanbanInstanceId),
			refreshAt,
			pending: reachabilityStatus === "unknown",
			offline: reachabilityStatus === "unreachable",
			blocked: reachabilityStatus === "peer_reported_error",
			denied: reachabilityStatus === "access_denied",
		})),
	];
	const selected = devices.find((item) => item.id === selectedId) ?? devices[0]!;
	const activeListener = adminData.overview?.activeIngressListenerInThisRuntimeProcess ?? null;
	const configuredListener = adminData.overview?.settings.ingressListener ?? null;
	const activeIncoming = adminData.overview?.activeIncomingConnections;
	const totalIncoming = activeIncoming
		? activeIncoming.stateStreamCount + activeIncoming.terminalCount + activeIncoming.materialStreamCount
		: 0;

	return (
		<section
			className="@container space-y-3 text-xs text-text-primary [overflow-wrap:anywhere]"
			aria-label="跨实例互联状态"
		>
			<div className="flex flex-wrap items-center gap-1.5">
				<div role="group" aria-label="状态视图" className="flex gap-1 rounded-lg bg-surface-2 p-1">
					{(
						[
							["overview", "总览"],
							["usage", "设备用量"],
							["activity", "设备负载"],
						] as const
					).map(([id, label]) => (
						<button
							key={id}
							type="button"
							aria-pressed={view === id}
							className={cn(
								"rounded px-2 py-1 font-medium max-sm:min-h-11",
								view === id ? "bg-surface-3 text-text-primary" : "text-text-secondary hover:text-text-primary",
							)}
							onClick={() => {
								if (target?.deviceUsageId) clearFocusTarget();
								setView(id);
							}}
						>
							{label}
						</button>
					))}
				</div>
				<span className="mr-1 text-text-secondary">已配对设备</span>
				{devices.map((device) => {
					const peer = displayedPeers.find((p) => p.peer.persistentKanbanInstanceId === device.id);
					const tone = peer && peerReachabilityTone(peer.reachabilityStatus);
					return (
						<button
							key={device.id}
							type="button"
							aria-pressed={selected.id === device.id}
							onClick={() => {
								setSelectedId(device.id);
								if (target?.deviceUsageId) clearFocusTarget();
							}}
							className={cn(
								"inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 hover:bg-surface-3",
								selected.id === device.id ? "border-status-blue/60 bg-status-blue/10" : "border-border",
							)}
						>
							<span className="truncate">{device.name}</span>
							{device.offline ||
							device.blocked ||
							device.denied ||
							(!peer && configuredListener && !activeListener) ? (
								<AlertTriangle size={12} className="text-status-orange" />
							) : null}
							{tone && <span className={cn("shrink-0 text-[10px]", tone.className)}>{tone.label}</span>}
						</button>
					);
				})}
				<button
					type="button"
					aria-expanded={diagnostics}
					className="ml-auto cursor-pointer text-text-secondary hover:text-text-primary"
					onClick={() => setDiagnostics(!diagnostics)}
				>
					{diagnostics ? "收起连接信息" : "连接信息"}
				</button>
			</div>
			{diagnostics &&
				(!selected.id ? (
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
					</div>
				) : (
					displayedPeers
						.filter((item) => item.peer.persistentKanbanInstanceId === selected.id)
						.map((peerStatus) => {
							const peerId = peerStatus.peer.persistentKanbanInstanceId;
							const diagnosis = describePeerReachabilityFailureReasonCode(
								peerStatus.reachabilityFailureReasonCode,
							);
							const backupEndpoint = (peerStatus.peer.ingressEndpoints ?? []).find(
								(ep) => ep.id !== peerStatus.activeIngressEndpointId,
							);
							const tone = peerReachabilityTone(peerStatus.reachabilityStatus);

							return (
								<div
									key={peerId}
									className="grid items-center gap-2 rounded-md border border-border bg-surface-1 p-3 @2xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)]"
								>
									<div className="flex items-center justify-between gap-2">
										<button
											type="button"
											className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
											onClick={() => {
												controller.openPeerDetails(peerId, {
													expandEndpoints: peerStatus.reachabilityStatus !== "reachable",
												});
											}}
										>
											<span className="font-medium text-text-primary">{peerStatus.peer.displayName}</span>
											{peerStatus.grantedPermissionLevel ? (
												<span className="shrink-0 rounded bg-surface-3 px-1 py-px text-[10px] text-text-secondary">
													{PEER_PERMISSION_LEVEL_METADATA[peerStatus.grantedPermissionLevel].shortLabel}
												</span>
											) : null}
										</button>
										<div className="flex shrink-0 items-center gap-1">
											{peerStatus.reachabilityFailureReasonCode === "local_tunnel_port_not_listening" &&
											backupEndpoint ? (
												<Button
													size="xs"
													variant="primary"
													disabled={busyPeerId !== null}
													onClick={() => void handleSwitchToBackupEndpoint(peerId, backupEndpoint.id)}
												>
													切备路
												</Button>
											) : null}
											<Button
												size="xs"
												variant="ghost"
												icon={busyPeerId === peerId ? <Spinner size={11} /> : <RefreshCw size={11} />}
												disabled={busyPeerId !== null}
												aria-label={`重检 ${peerStatus.peer.displayName}`}
												onClick={() => void handleRecheck(peerId)}
											/>
										</div>
									</div>
									<div className="flex flex-wrap items-center justify-between gap-1 text-xs text-text-secondary">
										<span className="min-w-0">
											{labelForPeerStateTransport(peerStatus.activeStateTransport)} ·{" "}
											{peerStatus.activeIngressEndpointLabel ?? peerStatus.activeIngressEndpointBaseUrl}
										</span>
										{peerStatus.lastObservedRoundTripLatencyMs != null ? (
											<span className="tabular-nums">{peerStatus.lastObservedRoundTripLatencyMs} ms</span>
										) : null}
									</div>
									<div>
										<span className="text-text-secondary">
											<span className={cn("rounded border px-1 py-0.5", tone.className)}>{tone.label}</span>{" "}
											· 最近同步 {formatPeerTimestampRelativeZh(peerStatus.lastSuccessfulReadAtEpochMs)}
										</span>
										{peerStatus.reachabilityStatus !== "reachable" && diagnosis ? (
											<div className="mt-1 flex items-center gap-1 text-[10px] text-status-orange">
												<AlertTriangle size={10} className="shrink-0" />
												<span className="min-w-0">{diagnosis.title}</span>
											</div>
										) : null}
									</div>
								</div>
							);
						})
				))}
			{displayedPeers.length === 0 && <p className="text-text-tertiary">尚未配对其他设备，可通过配对向导连接。</p>}
			{actionError ? (
				<p className="mt-2 text-[11px] text-status-red" role="alert">
					{actionError}
				</p>
			) : null}
			<div className={cn("grid min-w-0 items-start gap-4", view === "overview" && "@min-[56rem]:grid-cols-2")}>
				{view !== "activity" && (
					<section
						ref={usageSection}
						tabIndex={-1}
						aria-label="设备用量"
						className="min-w-0 space-y-2 outline-none"
					>
						<div className="sticky top-0 z-10 flex flex-wrap items-baseline justify-between gap-2 bg-surface-1 py-2">
							<h3 className="text-sm font-semibold text-text-primary">设备用量</h3>
							<div className="flex flex-wrap items-center gap-3 text-[11px] text-text-secondary">
								<span className="inline-flex items-center gap-1.5">
									<span className="h-1.5 w-4 rounded bg-accent" />
									已用额度
								</span>
								<span className="inline-flex items-center gap-1.5">
									<span className="h-3 w-0.5 bg-white" />
									已过时间
								</span>
								<span className="inline-flex items-center gap-1.5">
									<span className="size-2 rotate-45 bg-amber-300" />
									预计期末已用
								</span>
							</div>
						</div>
						{[
							{
								id: "local",
								name: adminData.overview ? `本机 · ${adminData.overview.identity.displayName}` : "本机",
							},
							...displayedPeers.map(({ peer }) => ({
								id: peer.persistentKanbanInstanceId,
								name: peer.displayName,
							})),
						].map((device) => (
							<article
								tabIndex={-1}
								key={device.id}
								data-usage-device={device.id}
								data-selected={selected.id === (device.id === "local" ? "" : device.id)}
								className="data-[selected=true]:border-status-blue/50 min-w-0 scroll-mt-16 rounded-lg border border-border bg-surface-2 px-2 pb-1 focus:border-accent focus:outline-none"
							>
								<h4 className="py-1.5 text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
									{device.name}
								</h4>
								{usage.render(device.id)}
							</article>
						))}
					</section>
				)}
				{view !== "usage" && (
					<div className="min-w-0 space-y-3">
						<DeviceComparison
							devices={devices}
							selected={selected.id}
							onSelect={setSelectedId}
							localId={adminData.overview?.identity.persistentKanbanInstanceId}
						/>
						<TestAndTrainDetails
							key={JSON.stringify([selected.id, selected.grantId, selected.streamGrantId])}
							device={selected}
							onNavigate={() => controller.setIsOpen(false)}
						/>
					</div>
				)}
			</div>
		</section>
	);
}
