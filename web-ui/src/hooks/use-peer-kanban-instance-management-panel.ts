import { useCallback, useMemo, useState } from "react";
import type { DeviceUsageOverview, RuntimeProjectSummary } from "@/runtime/types";
import type {
	PeerInstancePermissionLevel,
	PeerInstanceReachabilityFailureReasonCode,
	PeerInstanceStateTransport,
	PeerInstanceTransportSecurityMode,
} from "@/utils/peer-kanban-instance-access-presentation";

export type PeerKanbanInstanceManagementTab = "overview" | "local" | "peers" | "grants";
export type PeerPairingWizardRole = "issue" | "pair";

export interface PeerKanbanInstanceManagementFocusTarget {
	deviceUsageId?: string;
	peerId?: string | null;
	expandEndpoints?: boolean;
	highlightReason?: "permission_upgrade" | "disconnected" | "access_denied" | null;
}

export interface StreamDerivedPeerQuickSummary {
	persistentKanbanInstanceId: string;
	displayName: string;
	grantId: string | null;
	reachabilityStatus: "reachable" | "unreachable" | "access_denied" | "peer_reported_error";
	reachabilityFailureReasonCode: PeerInstanceReachabilityFailureReasonCode | null;
	activeIngressEndpointId: string | null;
	activeIngressEndpointLabel: string | null;
	activeIngressEndpointBaseUrl: string | null;
	configuredIngressEndpointCount: number;
	transportSecurityMode: PeerInstanceTransportSecurityMode | null;
	activeStateTransport: PeerInstanceStateTransport | null;
	grantedPermissionLevel: PeerInstancePermissionLevel | null;
	lastSuccessfulReadAtEpochMs: number | null;
	projectCount: number;
}

export interface StreamDerivedTopBarPeerStatusSummary {
	peers: StreamDerivedPeerQuickSummary[];
	totalPeerCount: number;
	reachablePeerCount: number;
	unreachablePeerCount: number;
	accessDeniedPeerCount: number;
	errorPeerCount: number;
	hasAnyLocalTunnelPortNotListening: boolean;
	overallTone: "idle" | "healthy" | "warning" | "error";
}

// 仅从既有 projects 推流派生顶栏跨实例摘要：零额外轮询、单机用户在未打开管理面板前不触发本机身份文件创建。
export function deriveTopBarPeerStatusSummaryFromProjects(
	projects: readonly RuntimeProjectSummary[],
): StreamDerivedTopBarPeerStatusSummary {
	const byPeerId = new Map<string, StreamDerivedPeerQuickSummary>();
	for (const project of projects) {
		const owner = project.owningPeerKanbanInstance;
		if (!owner) continue;
		const existing = byPeerId.get(owner.persistentKanbanInstanceId);
		if (existing) {
			existing.projectCount += 1;
			continue;
		}
		byPeerId.set(owner.persistentKanbanInstanceId, {
			persistentKanbanInstanceId: owner.persistentKanbanInstanceId,
			displayName: owner.displayName,
			grantId: owner.grantId ?? null,
			reachabilityStatus: owner.reachabilityStatus,
			reachabilityFailureReasonCode: owner.reachabilityFailureReasonCode ?? null,
			activeIngressEndpointId: owner.activeIngressEndpointId ?? null,
			activeIngressEndpointLabel: owner.activeIngressEndpointLabel ?? null,
			activeIngressEndpointBaseUrl: owner.activeIngressEndpointBaseUrl ?? null,
			configuredIngressEndpointCount: owner.configuredIngressEndpointCount ?? 1,
			transportSecurityMode: owner.transportSecurityMode ?? null,
			activeStateTransport: owner.activeStateTransport ?? null,
			grantedPermissionLevel: owner.grantedPermissionLevel ?? null,
			lastSuccessfulReadAtEpochMs: owner.lastSuccessfulReadAtEpochMs,
			projectCount: 1,
		});
	}
	const peers = Array.from(byPeerId.values());
	let reachablePeerCount = 0;
	let unreachablePeerCount = 0;
	let accessDeniedPeerCount = 0;
	let errorPeerCount = 0;
	let hasAnyLocalTunnelPortNotListening = false;
	for (const peer of peers) {
		if (peer.reachabilityStatus === "reachable") {
			reachablePeerCount += 1;
		} else if (peer.reachabilityStatus === "access_denied") {
			accessDeniedPeerCount += 1;
		} else if (peer.reachabilityStatus === "peer_reported_error") {
			errorPeerCount += 1;
		} else {
			unreachablePeerCount += 1;
		}
		if (peer.reachabilityFailureReasonCode === "local_tunnel_port_not_listening") {
			hasAnyLocalTunnelPortNotListening = true;
		}
	}
	const overallTone: StreamDerivedTopBarPeerStatusSummary["overallTone"] =
		peers.length === 0
			? "idle"
			: accessDeniedPeerCount > 0 || errorPeerCount > 0
				? "error"
				: unreachablePeerCount > 0
					? "warning"
					: "healthy";
	return {
		peers,
		totalPeerCount: peers.length,
		reachablePeerCount,
		unreachablePeerCount,
		accessDeniedPeerCount,
		errorPeerCount,
		hasAnyLocalTunnelPortNotListening,
		overallTone,
	};
}

export type UsageSnapshot = { overview: DeviceUsageOverview; streamKey: string; received: number };
export interface PeerKanbanInstanceManagementPanelController {
	usageSnapshot?: [UsageSnapshot | null, (value: UsageSnapshot | null) => void];
	streamKey?: string;
	isOpen: boolean;
	activeTab: PeerKanbanInstanceManagementTab;
	focusTarget: PeerKanbanInstanceManagementFocusTarget | null;
	isPairingWizardOpen: boolean;
	pairingWizardInitialRole: PeerPairingWizardRole;
	topBarStatusSummary: StreamDerivedTopBarPeerStatusSummary;
	setIsOpen: (open: boolean) => void;
	setActiveTab: (tab: PeerKanbanInstanceManagementTab) => void;
	openManagementDialog: (options?: {
		tab?: PeerKanbanInstanceManagementTab;
		focusTarget?: PeerKanbanInstanceManagementFocusTarget | null;
	}) => void;
	openPeerDetails: (
		peerId: string,
		options?: {
			expandEndpoints?: boolean;
			highlightReason?: PeerKanbanInstanceManagementFocusTarget["highlightReason"];
		},
	) => void;
	openPairingWizard: (role: PeerPairingWizardRole) => void;
	setIsPairingWizardOpen: (open: boolean) => void;
	clearFocusTarget: () => void;
}

export function usePeerKanbanInstanceManagementPanel(
	projects: readonly RuntimeProjectSummary[],
): PeerKanbanInstanceManagementPanelController {
	const usageSnapshot = useState<UsageSnapshot | null>(null);
	const [isOpen, setIsOpenState] = useState(false);
	const [activeTab, setActiveTab] = useState<PeerKanbanInstanceManagementTab>("peers");
	const [focusTarget, setFocusTarget] = useState<PeerKanbanInstanceManagementFocusTarget | null>(null);
	const [isPairingWizardOpen, setIsPairingWizardOpen] = useState(false);
	const [pairingWizardInitialRole, setPairingWizardInitialRole] = useState<PeerPairingWizardRole>("pair");

	const topBarStatusSummary = useMemo(() => deriveTopBarPeerStatusSummaryFromProjects(projects), [projects]);

	const setIsOpen = useCallback((nextOpen: boolean) => {
		setIsOpenState(nextOpen);
		if (!nextOpen) {
			setFocusTarget(null);
		}
	}, []);

	const openManagementDialog = useCallback(
		(options?: {
			tab?: PeerKanbanInstanceManagementTab;
			focusTarget?: PeerKanbanInstanceManagementFocusTarget | null;
		}) => {
			setActiveTab(options?.tab ?? (topBarStatusSummary.totalPeerCount > 0 ? "peers" : "local"));
			setFocusTarget(options?.focusTarget ?? null);
			setIsOpenState(true);
		},
		[topBarStatusSummary.totalPeerCount],
	);

	const openPeerDetails = useCallback(
		(
			peerId: string,
			options?: {
				expandEndpoints?: boolean;
				highlightReason?: PeerKanbanInstanceManagementFocusTarget["highlightReason"];
			},
		) => {
			setActiveTab("peers");
			setFocusTarget({
				peerId,
				expandEndpoints: options?.expandEndpoints ?? false,
				highlightReason: options?.highlightReason ?? null,
			});
			setIsOpenState(true);
		},
		[],
	);

	const openPairingWizard = useCallback((role: PeerPairingWizardRole) => {
		setPairingWizardInitialRole(role);
		setIsPairingWizardOpen(true);
	}, []);

	const clearFocusTarget = useCallback(() => {
		setFocusTarget(null);
	}, []);

	return {
		isOpen,
		activeTab,
		focusTarget,
		isPairingWizardOpen,
		pairingWizardInitialRole,
		topBarStatusSummary,
		usageSnapshot,
		streamKey: JSON.stringify(
			topBarStatusSummary.peers.map((p) => [p.persistentKanbanInstanceId, p.grantId, p.reachabilityStatus]),
		),
		setIsOpen,
		setActiveTab,
		openManagementDialog,
		openPeerDetails,
		openPairingWizard,
		setIsPairingWizardOpen,
		clearFocusTarget,
	};
}
