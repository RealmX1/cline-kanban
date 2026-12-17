import {
	AlertTriangle,
	ArrowDown,
	ArrowUp,
	Check,
	Copy,
	Edit3,
	KeyRound,
	Lock,
	MonitorSmartphone,
	Plus,
	Radar,
	RefreshCw,
	SlidersHorizontal,
	Trash2,
	Unlock,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useDeviceUsage } from "@/components/peer-kanban-instance-management/device-account-usage";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import type { PeerKanbanInstanceManagementFocusTarget } from "@/hooks/use-peer-kanban-instance-management-panel";
import {
	probePairedPeerEndpoints,
	recheckPairedPeer,
	removePairedPeer,
	setPairedPeerDisplayName,
	updatePairedPeerEndpoints,
} from "@/runtime/peer-kanban-instance-admin-query";
import {
	buildGrantUpgradeCliCommand,
	defaultPeerIngressEndpointLabel,
	describePeerReachabilityFailureReasonCode,
	formatPeerTimestampRelativeZh,
	formatTlsFingerprintShort,
	type IssuedPeerAccessGrantSummary,
	inferPeerIngressEndpointKindFromUrl,
	labelForPeerEndpointKind,
	labelForPeerStateTransport,
	labelForPeerTransportSecurityMode,
	normalizeTlsFingerprintInput,
	type PairedPeerEndpointProbeResult,
	type PairedPeerLiveStatus,
	type PairedPeerRecheckResponse,
	PEER_ENDPOINT_KIND_OPTIONS,
	PEER_PERMISSION_LEVEL_METADATA,
	type PeerIngressEndpointEntry,
	type PeerInstanceEndpointKind,
	type PeerInstanceEndpointSelectionMode,
} from "@/utils/peer-kanban-instance-access-presentation";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

interface PairedPeersManagementPanelProps {
	localName?: string;
	lastRefreshedAt?: number | null;
	usageEnabled?: boolean;
	peers: PairedPeerLiveStatus[];
	grants: IssuedPeerAccessGrantSummary[];
	focusTarget: PeerKanbanInstanceManagementFocusTarget | null;
	onRefreshAll: () => Promise<void>;
	onOpenPairingWizard: (role: "issue" | "pair") => void;
	onNavigateToGrantsTab: () => void;
}

interface EndpointDraftRow {
	id: string;
	label: string;
	baseUrl: string;
	kind: PeerInstanceEndpointKind;
	kindTouchedByUser: boolean;
}

function readErrorMessage(error: unknown): string {
	return error instanceof Error && error.message.trim() ? error.message : String(error);
}

function createInitialEndpointDrafts(peerStatus: PairedPeerLiveStatus): EndpointDraftRow[] {
	const rawList =
		peerStatus.peer.ingressEndpoints && peerStatus.peer.ingressEndpoints.length > 0
			? peerStatus.peer.ingressEndpoints
			: [
					{
						id: "primary",
						label: labelForPeerEndpointKind(inferPeerIngressEndpointKindFromUrl(peerStatus.peer.ingressBaseUrl)),
						baseUrl: peerStatus.peer.ingressBaseUrl,
						kind: inferPeerIngressEndpointKindFromUrl(peerStatus.peer.ingressBaseUrl),
					},
				];
	return rawList.map((entry) => ({
		id: entry.id,
		label: entry.label,
		baseUrl: entry.baseUrl,
		kind: entry.kind,
		kindTouchedByUser: true,
	}));
}

function generateUniqueEndpointId(existingRows: readonly EndpointDraftRow[], preferredBase: string): string {
	const existingIds = new Set(existingRows.map((row) => row.id));
	if (!existingIds.has(preferredBase)) return preferredBase;
	for (let index = 2; index < 100; index += 1) {
		const candidate = `${preferredBase}-${index}`;
		if (!existingIds.has(candidate)) return candidate;
	}
	return `endpoint-${Date.now()}`;
}

export function PairedPeersManagementPanel({
	localName,
	lastRefreshedAt,
	usageEnabled = true,
	peers,
	grants,
	focusTarget,
	onRefreshAll,
	onOpenPairingWizard,
	onNavigateToGrantsTab,
}: PairedPeersManagementPanelProps): React.ReactElement {
	const usage = useDeviceUsage(usageEnabled, peers, lastRefreshedAt ?? null);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [copyError, setCopyError] = useState<string | null>(null);
	const [recheckingPeerId, setRecheckingPeerId] = useState<string | null>(null);
	const [recheckFeedbackByPeerId, setRecheckFeedbackByPeerId] = useState<
		Record<string, { ok: boolean; text: string; observedName?: string | null }>
	>({});
	const [probingPeerId, setProbingPeerId] = useState<string | null>(null);
	const [probeResultsByPeerId, setProbeResultsByPeerId] = useState<Record<string, PairedPeerEndpointProbeResult[]>>(
		{},
	);
	const [probeErrorByPeerId, setProbeErrorByPeerId] = useState<Record<string, string>>({});

	const [renamingPeerId, setRenamingPeerId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [isSavingRename, setIsSavingRename] = useState(false);
	const [renameError, setRenameError] = useState<string | null>(null);

	const [editingPeerId, setEditingPeerId] = useState<string | null>(null);
	const [endpointDrafts, setEndpointDrafts] = useState<EndpointDraftRow[]>([]);
	const [activeEndpointIdDraft, setActiveEndpointIdDraft] = useState<string>("");
	const [initialActiveEndpointIdDraft, setInitialActiveEndpointIdDraft] = useState<string>("");
	const [selectionModeDraft, setSelectionModeDraft] = useState<PeerInstanceEndpointSelectionMode>("auto_failover");
	const [tlsFingerprintDraft, setTlsFingerprintDraft] = useState<string>("");
	const [clearTlsPinRequested, setClearTlsPinRequested] = useState<boolean>(false);
	const [allowHttpDowngradeConfirmed, setAllowHttpDowngradeConfirmed] = useState<boolean>(false);
	const [skipHandshakeVerification, setSkipHandshakeVerification] = useState<boolean>(false);
	const [isSavingEndpoints, setIsSavingEndpoints] = useState(false);
	const [endpointSaveError, setEndpointSaveError] = useState<string | null>(null);
	const [quickSwitchingPeerId, setQuickSwitchingPeerId] = useState<string | null>(null);

	const [peerPendingRemoval, setPeerPendingRemoval] = useState<PairedPeerLiveStatus | null>(null);
	const [isRemovingPeer, setIsRemovingPeer] = useState(false);
	const [removeError, setRemoveError] = useState<string | null>(null);

	const lastConsumedFocusTargetRef = useRef<PeerKanbanInstanceManagementFocusTarget | null>(null);

	const openEndpointsEditor = (peerStatus: PairedPeerLiveStatus) => {
		const drafts = createInitialEndpointDrafts(peerStatus);
		const persistedActiveId =
			peerStatus.peer.activeIngressEndpointId ?? peerStatus.activeIngressEndpointId ?? drafts[0]?.id ?? "primary";
		setEditingPeerId(peerStatus.peer.persistentKanbanInstanceId);
		setEndpointDrafts(drafts);
		setActiveEndpointIdDraft(persistedActiveId);
		setInitialActiveEndpointIdDraft(persistedActiveId);
		setSelectionModeDraft(peerStatus.peer.endpointSelectionMode ?? "auto_failover");
		setTlsFingerprintDraft(peerStatus.peer.tlsCertificateSha256Fingerprint ?? "");
		setClearTlsPinRequested(false);
		setAllowHttpDowngradeConfirmed(false);
		setSkipHandshakeVerification(false);
		setEndpointSaveError(null);
	};

	useEffect(() => {
		if (!focusTarget?.peerId || !focusTarget.expandEndpoints) return;
		if (lastConsumedFocusTargetRef.current === focusTarget) return;
		const targetPeer = peers.find((item) => item.peer.persistentKanbanInstanceId === focusTarget.peerId);
		if (!targetPeer) return;
		lastConsumedFocusTargetRef.current = focusTarget;
		openEndpointsEditor(targetPeer);
	}, [focusTarget, peers]);

	const handleCopy = async (key: string, text: string) => {
		setCopyError(null);
		try {
			await writeTextToSystemClipboardWithInsecureContextFallback(text);
			setCopiedKey(key);
			window.setTimeout(() => {
				setCopiedKey((current) => (current === key ? null : current));
			}, 1800);
		} catch (error) {
			setCopyError(`复制失败：${readErrorMessage(error)}`);
		}
	};

	const handleRecheckPeer = async (peerStatus: PairedPeerLiveStatus) => {
		const peerId = peerStatus.peer.persistentKanbanInstanceId;
		setRecheckingPeerId(peerId);
		try {
			const response: PairedPeerRecheckResponse = await recheckPairedPeer(peerId);
			const check = response.check;
			if (check.reachable) {
				const latency = check.roundTripLatencyMs != null ? ` · ${check.roundTripLatencyMs} ms` : "";
				const level = PEER_PERMISSION_LEVEL_METADATA[check.handshake.grantedPermissionLevel].shortLabel;
				const observedName = check.handshake.owningDisplayName;
				setRecheckFeedbackByPeerId((prev) => ({
					...prev,
					[peerId]: {
						ok: true,
						text: `重检成功（${level}${latency}）`,
						observedName,
					},
				}));
			} else {
				const diag = describePeerReachabilityFailureReasonCode(check.failureReasonCode ?? null);
				const failureText = diag ? `${diag.title}：${check.message}` : check.message;
				setRecheckFeedbackByPeerId((prev) => ({
					...prev,
					[peerId]: {
						ok: false,
						text: failureText,
					},
				}));
			}
			await onRefreshAll();
		} catch (error) {
			setRecheckFeedbackByPeerId((prev) => ({
				...prev,
				[peerId]: { ok: false, text: readErrorMessage(error) },
			}));
		} finally {
			setRecheckingPeerId(null);
		}
	};

	const handleProbeAllEndpoints = async (peerStatus: PairedPeerLiveStatus) => {
		const peerId = peerStatus.peer.persistentKanbanInstanceId;
		setProbingPeerId(peerId);
		setProbeErrorByPeerId((prev) => {
			const next = { ...prev };
			delete next[peerId];
			return next;
		});
		try {
			const response = await probePairedPeerEndpoints(peerId);
			setProbeResultsByPeerId((prev) => ({ ...prev, [peerId]: response.probes }));
		} catch (error) {
			setProbeErrorByPeerId((prev) => ({ ...prev, [peerId]: readErrorMessage(error) }));
		} finally {
			setProbingPeerId(null);
		}
	};

	const handleQuickActivateEndpoint = async (peerStatus: PairedPeerLiveStatus, endpointId: string) => {
		const peerId = peerStatus.peer.persistentKanbanInstanceId;
		setQuickSwitchingPeerId(peerId);
		try {
			await updatePairedPeerEndpoints({
				instance: peerId,
				activeIngressEndpointId: endpointId,
			});
			await onRefreshAll();
		} catch (error) {
			setProbeErrorByPeerId((prev) => ({ ...prev, [peerId]: readErrorMessage(error) }));
		} finally {
			setQuickSwitchingPeerId(null);
		}
	};

	const handleSaveRename = async (peerId: string) => {
		const trimmed = renameDraft.trim();
		if (!trimmed) {
			setRenameError("设备显示名不能为空。");
			return;
		}
		setIsSavingRename(true);
		setRenameError(null);
		try {
			await setPairedPeerDisplayName(peerId, trimmed);
			setRenamingPeerId(null);
			await onRefreshAll();
		} catch (error) {
			setRenameError(readErrorMessage(error));
		} finally {
			setIsSavingRename(false);
		}
	};

	const handleSaveEndpoints = async (peerStatus: PairedPeerLiveStatus) => {
		const peerId = peerStatus.peer.persistentKanbanInstanceId;
		setEndpointSaveError(null);
		if (endpointDrafts.length === 0) {
			setEndpointSaveError("至少保留 1 个入口端点。");
			return;
		}
		const normalizedEntries: PeerIngressEndpointEntry[] = [];
		for (const row of endpointDrafts) {
			const trimmedUrl = row.baseUrl.trim();
			if (!trimmedUrl) {
				setEndpointSaveError("所有端点的 URL 地址都不能为空。");
				return;
			}
			try {
				const parsed = new URL(trimmedUrl);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
					setEndpointSaveError(`端点「${row.label || row.id}」只支持 http:// 或 https:// 地址。`);
					return;
				}
			} catch {
				setEndpointSaveError(`端点「${row.label || row.id}」的地址不是合法 URL：${trimmedUrl}`);
				return;
			}
			normalizedEntries.push({
				id: row.id.trim() || "endpoint",
				label: row.label.trim() || defaultPeerIngressEndpointLabel(row.kind),
				baseUrl: trimmedUrl,
				kind: row.kind,
			});
		}

		const existingPin = peerStatus.peer.tlsCertificateSha256Fingerprint ?? null;
		const hasPlaintextHttp = normalizedEntries.some((entry) =>
			entry.baseUrl.trim().toLowerCase().startsWith("http://"),
		);
		const trimmedPinInput = tlsFingerprintDraft.trim();

		let requestedTlsFingerprint: string | null | undefined;
		if (clearTlsPinRequested) {
			requestedTlsFingerprint = null;
		} else if (trimmedPinInput !== (existingPin ?? "")) {
			if (!trimmedPinInput) {
				requestedTlsFingerprint = existingPin ? null : undefined;
			} else {
				const normalizedFp = normalizeTlsFingerprintInput(trimmedPinInput);
				if (!normalizedFp) {
					setEndpointSaveError("TLS 证书 SHA-256 指纹必须是 64 位十六进制字符（允许带冒号分隔）。");
					return;
				}
				requestedTlsFingerprint = normalizedFp;
			}
		}

		if (existingPin === null && requestedTlsFingerprint != null && hasPlaintextHttp) {
			setEndpointSaveError(
				"启用固定端到端 TLS 指纹时，所有候选端点都必须使用 https:// 地址（请先移除或升级明文 http:// 端点）。",
			);
			return;
		}

		const isDowngradingFromPin =
			existingPin !== null && (clearTlsPinRequested || requestedTlsFingerprint === null || hasPlaintextHttp);

		if (isDowngradingFromPin && !allowHttpDowngradeConfirmed) {
			setEndpointSaveError("检测到明文 HTTP 地址或解除固定 TLS 指纹，请先勾选下方安全降级确认框后再保存。");
			return;
		}

		const resolvedActiveId = normalizedEntries.some((entry) => entry.id === activeEndpointIdDraft)
			? activeEndpointIdDraft
			: (normalizedEntries[0]?.id ?? "primary");
		// 仅在用户主动切换活跃端点或原首选端点被删时才传 activeIngressEndpointId，
		// 否则省略该字段以保留自动故障转移期间运行态已恢复的备路覆盖，避免编辑第三端点把流量切回故障主路。
		const shouldExplicitlySendActiveEndpointId =
			resolvedActiveId !== initialActiveEndpointIdDraft ||
			!normalizedEntries.some((entry) => entry.id === initialActiveEndpointIdDraft);

		setIsSavingEndpoints(true);
		try {
			await updatePairedPeerEndpoints({
				instance: peerId,
				ingressEndpoints: normalizedEntries,
				...(shouldExplicitlySendActiveEndpointId ? { activeIngressEndpointId: resolvedActiveId } : {}),
				endpointSelectionMode: selectionModeDraft,
				...(requestedTlsFingerprint !== undefined
					? { tlsCertificateSha256Fingerprint: requestedTlsFingerprint }
					: {}),
				...(isDowngradingFromPin && allowHttpDowngradeConfirmed ? { allowInsecureHttpDowngrade: true } : {}),
				...(skipHandshakeVerification ? { skipHandshakeVerification: true } : {}),
			});
			setEditingPeerId(null);
			await onRefreshAll();
		} catch (error) {
			setEndpointSaveError(readErrorMessage(error));
		} finally {
			setIsSavingEndpoints(false);
		}
	};

	const handleConfirmRemovePeer = async () => {
		if (!peerPendingRemoval) return;
		setIsRemovingPeer(true);
		setRemoveError(null);
		try {
			await removePairedPeer(peerPendingRemoval.peer.persistentKanbanInstanceId);
			setPeerPendingRemoval(null);
			await onRefreshAll();
		} catch (error) {
			setRemoveError(readErrorMessage(error));
		} finally {
			setIsRemovingPeer(false);
		}
	};

	return (
		<div className="flex flex-col gap-3">
			{/* 方向性说明条 */}
			<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-2 px-3.5 py-2.5 text-xs">
				<div className="min-w-0 flex-1 text-text-secondary">
					<strong className="text-text-primary">本机访问对方（收到的权限）</strong>
					：这里的权限档位由对方设备签发决定，本机无法单方面提权；如需升级权限，请在对方设备的「已签发授权」中调整或执行升级命令。
				</div>
				<Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => onOpenPairingWizard("pair")}>
					配对新设备
				</Button>
			</div>

			{copyError ? (
				<p className="text-xs text-status-red" role="alert">
					{copyError}
				</p>
			) : null}

			<div className="rounded-lg border border-border bg-surface-2 p-3.5 text-sm">
				<strong>本机{localName ? ` · ${localName}` : ""}</strong>
				{usage.render()}
			</div>
			{usage.dialog}
			{peers.length === 0 ? (
				<div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-bright bg-surface-2/60 px-6 py-10 text-center">
					<MonitorSmartphone size={28} className="text-text-tertiary" />
					<p className="text-sm font-medium text-text-primary">尚未配对任何远端设备</p>
					<p className="max-w-md text-xs text-text-secondary">
						在另一台设备上签发一次性配对码后，点击下方按钮输入配对码与入口地址，即可在本机统一看板浏览并协作处理对方项目。
					</p>
					<Button size="sm" variant="primary" className="mt-2" onClick={() => onOpenPairingWizard("pair")}>
						开始配对新设备
					</Button>
				</div>
			) : (
				<div className="flex flex-col gap-3">
					{peers.map((peerStatus) => {
						const peerId = peerStatus.peer.persistentKanbanInstanceId;
						const isFocused = focusTarget?.peerId === peerId;
						const isEditing = editingPeerId === peerId;
						const isRenaming = renamingPeerId === peerId;
						const diagnosis = describePeerReachabilityFailureReasonCode(peerStatus.reachabilityFailureReasonCode);
						const recheckFeedback = recheckFeedbackByPeerId[peerId] ?? null;
						const probes = probeResultsByPeerId[peerId] ?? null;
						const probeError = probeErrorByPeerId[peerId] ?? null;
						const observedRemoteName =
							recheckFeedback?.observedName ?? peerStatus.lastObservedOwningDisplayName ?? null;
						const hasDifferentRemoteName = Boolean(
							observedRemoteName && observedRemoteName !== peerStatus.peer.displayName,
						);
						const reciprocalGrant = grants.find(
							(grant) =>
								grant.boundAccessorPersistentKanbanInstanceId === peerId && grant.revokedAtEpochMs === null,
						);
						const endpoints = peerStatus.peer.ingressEndpoints ?? [];
						const backupEndpoint = endpoints.find((entry) => entry.id !== peerStatus.activeIngressEndpointId);

						const statusTone =
							peerStatus.reachabilityStatus === "reachable"
								? { label: "在线", className: "bg-status-green/15 text-status-green border-status-green/35" }
								: peerStatus.reachabilityStatus === "access_denied"
									? { label: "授权被拒", className: "bg-status-red/15 text-status-red border-status-red/35" }
									: peerStatus.reachabilityStatus === "peer_reported_error"
										? {
												label: "安全 / 协议阻断",
												className: "bg-status-red/15 text-status-red border-status-red/35",
											}
										: peerStatus.reachabilityStatus === "unreachable"
											? {
													label: "不可达",
													className: "bg-status-orange/15 text-status-orange border-status-orange/35",
												}
											: { label: "待探测", className: "bg-surface-3 text-text-secondary border-border" };

						const upgradeCommand = buildGrantUpgradeCliCommand(peerStatus.peer.grantId, "act_as_user");

						// Decision 3d: 除已有指纹/证书不匹配外，无指纹明文对端在编辑器中添加或改为 https:// 端点时也主动露出固定指纹输入框。
						const editorHasHttpsEndpoint =
							isEditing && endpointDrafts.some((row) => row.baseUrl.trim().toLowerCase().startsWith("https://"));
						const editorHasPlaintextHttpEndpoint =
							isEditing && endpointDrafts.some((row) => row.baseUrl.trim().toLowerCase().startsWith("http://"));
						const existingPin = peerStatus.peer.tlsCertificateSha256Fingerprint ?? null;
						const showTlsFingerprintInput =
							existingPin !== null ||
							peerStatus.reachabilityFailureReasonCode === "tls_certificate_mismatch" ||
							peerStatus.reachabilityFailureReasonCode === "tls_handshake_failed" ||
							editorHasHttpsEndpoint;
						const editorRequiresDowngradeConfirmation =
							existingPin !== null &&
							(clearTlsPinRequested || !tlsFingerprintDraft.trim() || editorHasPlaintextHttpEndpoint);

						return (
							<article
								key={peerId}
								data-testid={`paired-peer-card-${peerId}`}
								className={cn(
									"rounded-lg border bg-surface-2 p-4 transition-colors",
									isFocused ? "border-accent ring-1 ring-accent/50" : "border-border",
								)}
							>
								{/* 卡片头 */}
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-2">
											{isRenaming ? (
												<div className="flex flex-wrap items-center gap-1.5">
													<input
														type="text"
														value={renameDraft}
														maxLength={80}
														aria-label="编辑已配对设备显示名"
														onChange={(event) => setRenameDraft(event.target.value)}
														onKeyDown={(event) => {
															if (event.key === "Enter") void handleSaveRename(peerId);
															if (event.key === "Escape") {
																setRenamingPeerId(null);
																setRenameError(null);
															}
														}}
														className="h-7 w-48 rounded-md border border-border-focus bg-surface-1 px-2 text-xs text-text-primary focus:outline-none"
													/>
													<Button
														size="xs"
														variant="primary"
														disabled={isSavingRename}
														onClick={() => void handleSaveRename(peerId)}
													>
														保存
													</Button>
													<Button
														size="xs"
														variant="ghost"
														disabled={isSavingRename}
														onClick={() => {
															setRenamingPeerId(null);
															setRenameError(null);
														}}
													>
														取消
													</Button>
												</div>
											) : (
												<>
													<h4 className="text-sm font-semibold text-text-primary">
														{peerStatus.peer.displayName}
													</h4>
													<Button
														size="xs"
														variant="ghost"
														icon={<Edit3 size={11} />}
														aria-label={`重命名 ${peerStatus.peer.displayName}`}
														onClick={() => {
															setRenamingPeerId(peerId);
															setRenameDraft(peerStatus.peer.displayName);
															setRenameError(null);
														}}
													/>
												</>
											)}

											<span
												className={cn(
													"rounded-full border px-2 py-0.5 text-[11px] font-medium",
													statusTone.className,
												)}
											>
												{statusTone.label}
											</span>
											<span className="rounded-full bg-surface-3 px-2 py-0.5 text-[11px] text-text-secondary">
												{labelForPeerStateTransport(peerStatus.activeStateTransport)}
											</span>
											<span className="inline-flex items-center gap-1 rounded-full bg-surface-3 px-2 py-0.5 text-[11px] text-text-secondary">
												{peerStatus.transportSecurityMode === "plaintext_http" ? (
													<Unlock size={10} className="text-status-orange" />
												) : (
													<Lock size={10} className="text-status-green" />
												)}
												{labelForPeerTransportSecurityMode(peerStatus.transportSecurityMode)}
											</span>
										</div>

										{renameError && isRenaming ? (
											<p className="mt-1 text-xs text-status-red">{renameError}</p>
										) : null}

										{/* 3b: 远端自报名差异只读轻提示 */}
										{hasDifferentRemoteName ? (
											<p
												data-testid={`peer-remote-self-name-hint-${peerId}`}
												className="mt-1 text-[11px] text-text-secondary"
											>
												对方当前自报名：<span className="text-text-primary">{observedRemoteName}</span>
												（已保留你在本机设置的显示名）
											</p>
										) : null}

										{usage.render(peerId)}
										{/* 元数据摘要行 */}
										<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-secondary">
											<span>
												实例 ID：<code className="font-mono text-text-primary">{peerId}</code>
											</span>
											<span>
												收到权限：
												<strong className="text-text-primary">
													{peerStatus.grantedPermissionLevel
														? PEER_PERMISSION_LEVEL_METADATA[peerStatus.grantedPermissionLevel].label
														: "暂未确认"}
												</strong>
											</span>
											{peerStatus.lastObservedRoundTripLatencyMs != null ? (
												<span className="tabular-nums">
													延迟：{peerStatus.lastObservedRoundTripLatencyMs} ms
												</span>
											) : null}
											<span>
												最近同步：{formatPeerTimestampRelativeZh(peerStatus.lastSuccessfulReadAtEpochMs)}
											</span>
											<button
												type="button"
												className="cursor-pointer text-[11px] text-status-blue hover:underline"
												onClick={onNavigateToGrantsTab}
											>
												{reciprocalGrant
													? `双向对照：本机已授对方 ${PEER_PERMISSION_LEVEL_METADATA[reciprocalGrant.permissionLevel].shortLabel}`
													: "双向对照：本机未授对方访问权"}
											</button>
										</div>

										{/* 当前活跃端点行 */}
										<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
											<span>
												活跃端点：
												<span className="text-text-primary">
													{peerStatus.activeIngressEndpointLabel ??
														peerStatus.activeIngressEndpointId ??
														"默认"}
												</span>{" "}
												<code className="rounded bg-surface-1 px-1.5 py-0.5 font-mono text-[11px] text-text-primary">
													{peerStatus.activeIngressEndpointBaseUrl}
												</code>
											</span>
											<span>
												切换模式：
												{peerStatus.peer.endpointSelectionMode === "manual" ? "手动锁定" : "自动故障转移"}
												（共 {Math.max(1, endpoints.length)} 个端点）
											</span>
											{existingPin ? (
												<span className="font-mono text-[11px] text-status-green">
													指纹：{formatTlsFingerprintShort(existingPin)}
												</span>
											) : null}
										</div>
									</div>

									{/* 操作按钮组 */}
									<div className="flex shrink-0 flex-wrap gap-1.5">
										<Button
											size="sm"
											variant="default"
											icon={recheckingPeerId === peerId ? <Spinner size={12} /> : <RefreshCw size={13} />}
											disabled={recheckingPeerId === peerId}
											onClick={() => void handleRecheckPeer(peerStatus)}
										>
											立即重检
										</Button>
										<Button
											size="sm"
											variant="default"
											icon={probingPeerId === peerId ? <Spinner size={12} /> : <Radar size={13} />}
											disabled={probingPeerId === peerId}
											onClick={() => void handleProbeAllEndpoints(peerStatus)}
										>
											探测端点
										</Button>
										<Button
											size="sm"
											variant={isEditing ? "primary" : "default"}
											icon={<SlidersHorizontal size={13} />}
											onClick={() => (isEditing ? setEditingPeerId(null) : openEndpointsEditor(peerStatus))}
										>
											{isEditing ? "收起编辑" : "端点与 TLS"}
										</Button>
										<Button
											size="sm"
											variant="danger"
											icon={<Trash2 size={13} />}
											aria-label={`解除与 ${peerStatus.peer.displayName} 的配对`}
											onClick={() => {
												setRemoveError(null);
												setPeerPendingRemoval(peerStatus);
											}}
										>
											解除配对
										</Button>
									</div>
								</div>

								{/* 权限不足快捷升级提示（当权限低于 act_as_user 时） */}
								{peerStatus.grantedPermissionLevel && peerStatus.grantedPermissionLevel !== "act_as_user" ? (
									<div
										className={cn(
											"mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs",
											isFocused && focusTarget?.highlightReason === "permission_upgrade"
												? "border-accent/50 bg-accent/10"
												: "border-border bg-surface-1",
										)}
									>
										<div className="min-w-0 flex-1 text-text-secondary">
											<span className="text-text-primary">
												如需交互式终端或完全操作权限，请在「{peerStatus.peer.displayName}
												」的「已签发授权」将其升级为 <code className="font-mono">act_as_user</code>
												{upgradeCommand ? "，或在对方终端执行：" : "。"}
											</span>
											{upgradeCommand ? (
												<code className="mt-1 block break-all font-mono text-[11px] text-text-primary">
													{upgradeCommand}
												</code>
											) : (
												<p className="mt-1 text-[11px] text-status-orange">
													当前 Grant ID 包含异常字符，已阻止生成可复制 Shell
													命令；请在对方界面直接调整权限。
												</p>
											)}
										</div>
										{upgradeCommand ? (
											<Button
												size="xs"
												variant="default"
												icon={
													copiedKey === `upgrade-${peerId}` ? (
														<Check size={11} className="text-status-green" />
													) : (
														<Copy size={11} />
													)
												}
												onClick={() => void handleCopy(`upgrade-${peerId}`, upgradeCommand)}
											>
												{copiedKey === `upgrade-${peerId}` ? "已复制命令" : "复制升级命令"}
											</Button>
										) : null}
									</div>
								) : null}

								{/* 故障归因诊断条 */}
								{peerStatus.reachabilityStatus !== "reachable" &&
								(diagnosis || peerStatus.reachabilityMessage) ? (
									<div
										role="alert"
										className={cn(
											"mt-2.5 rounded-md border p-2.5 text-xs",
											diagnosis?.severity === "error" || peerStatus.reachabilityStatus === "access_denied"
												? "border-status-red/40 bg-status-red/10"
												: "border-status-orange/40 bg-status-orange/10",
										)}
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="flex items-center gap-1.5 font-semibold text-text-primary">
												<AlertTriangle
													size={13}
													className={
														diagnosis?.severity === "error" ? "text-status-red" : "text-status-orange"
													}
												/>
												{diagnosis?.title ?? "连接异常"}
											</span>
											<div className="flex flex-wrap gap-1.5">
												{peerStatus.reachabilityFailureReasonCode === "local_tunnel_port_not_listening" &&
												backupEndpoint ? (
													<Button
														size="xs"
														variant="primary"
														disabled={quickSwitchingPeerId === peerId}
														onClick={() =>
															void handleQuickActivateEndpoint(peerStatus, backupEndpoint.id)
														}
													>
														{quickSwitchingPeerId === peerId ? <Spinner size={10} /> : null}
														一键切至备路（{backupEndpoint.label}）
													</Button>
												) : null}
												{peerStatus.reachabilityStatus === "access_denied" ? (
													<Button
														size="xs"
														variant="primary"
														icon={<KeyRound size={11} />}
														onClick={() => onOpenPairingWizard("pair")}
													>
														重新配对
													</Button>
												) : null}
											</div>
										</div>
										{diagnosis ? (
											<p className="mt-1 text-text-secondary">
												{diagnosis.detail} {diagnosis.suggestedAction}
											</p>
										) : null}
										{peerStatus.reachabilityMessage ? (
											<p className="mt-1 font-mono text-[11px] text-text-tertiary">
												详细报错：{peerStatus.reachabilityMessage}
											</p>
										) : null}
									</div>
								) : null}

								{/* 即时重检反馈 */}
								{recheckFeedback ? (
									<p
										role="status"
										className={cn(
											"mt-2 text-xs",
											recheckFeedback.ok ? "text-status-green" : "text-status-orange",
										)}
									>
										{recheckFeedback.text}
									</p>
								) : null}

								{/* 并行探测全部端点结果 */}
								{probeError ? <p className="mt-2 text-xs text-status-red">{probeError}</p> : null}
								{probes ? (
									<div className="mt-2.5 rounded-md border border-border bg-surface-1 p-2.5">
										<div className="mb-1.5 text-[11px] font-semibold text-text-secondary">
											全端点并行探测结果
										</div>
										<div className="space-y-1.5">
											{probes.map((probe) => {
												const failDiag = !probe.check.reachable
													? describePeerReachabilityFailureReasonCode(
															probe.check.failureReasonCode ?? null,
														)
													: null;
												return (
													<div
														key={probe.endpoint.id}
														className="flex flex-wrap items-center justify-between gap-2 rounded bg-surface-2 px-2.5 py-1.5 text-xs"
													>
														<div className="min-w-0 flex-1">
															<span className="font-medium text-text-primary">
																{probe.endpoint.label}
															</span>
															<span className="ml-1.5 text-[11px] text-text-tertiary">
																[{labelForPeerEndpointKind(probe.endpoint.kind)}]
															</span>
															<code className="ml-2 font-mono text-[11px] text-text-secondary">
																{probe.endpoint.baseUrl}
															</code>
															{probe.isActive ? (
																<span className="ml-2 rounded bg-accent/20 px-1.5 py-0.5 text-[10px] text-accent">
																	当前活跃
																</span>
															) : null}
															<div
																className={cn(
																	"mt-0.5 text-[11px]",
																	probe.check.reachable ? "text-status-green" : "text-status-orange",
																)}
															>
																{probe.check.reachable
																	? `可达 · ${probe.check.roundTripLatencyMs ?? 0} ms · ${PEER_PERMISSION_LEVEL_METADATA[probe.check.handshake.grantedPermissionLevel].shortLabel}`
																	: `${failDiag?.title ?? "不可达"}：${probe.check.message}`}
															</div>
														</div>
														{probe.check.reachable && !probe.isActive ? (
															<Button
																size="xs"
																variant="default"
																disabled={quickSwitchingPeerId === peerId}
																onClick={() =>
																	void handleQuickActivateEndpoint(peerStatus, probe.endpoint.id)
																}
															>
																设为活跃
															</Button>
														) : null}
													</div>
												);
											})}
										</div>
									</div>
								) : null}

								{/* 多端点与 TLS 编辑器 */}
								{isEditing ? (
									<div
										data-testid={`peer-endpoints-editor-${peerId}`}
										className="mt-3 space-y-3 rounded-md border border-border-bright bg-surface-1 p-3"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="text-xs font-semibold text-text-primary">
												多端点优先级与端到端 TLS 配置
											</span>
											<div className="flex items-center gap-2 text-xs">
												<span className="text-text-secondary">路由策略：</span>
												<NativeSelect
													size="sm"
													value={selectionModeDraft}
													aria-label="端点切换策略"
													onChange={(event) =>
														setSelectionModeDraft(event.target.value as PeerInstanceEndpointSelectionMode)
													}
												>
													<option value="auto_failover">自动故障转移（推荐）</option>
													<option value="manual">手动锁定活跃端点</option>
												</NativeSelect>
											</div>
										</div>

										{/* 候选端点列表 */}
										<div className="space-y-2">
											{endpointDrafts.map((row, index) => (
												<div
													key={row.id}
													className="grid grid-cols-1 gap-2 rounded-md border border-border bg-surface-2 p-2.5 lg:grid-cols-[auto_1fr_1.4fr_140px_auto]"
												>
													<div className="flex items-center gap-1">
														<input
															type="radio"
															name={`active-endpoint-${peerId}`}
															checked={activeEndpointIdDraft === row.id}
															onChange={() => setActiveEndpointIdDraft(row.id)}
															title="设为持久首选活跃端点"
															aria-label={`将端点 ${row.label || row.id} 设为活跃`}
															className="h-3.5 w-3.5 accent-accent"
														/>
														<span className="text-[11px] font-mono text-text-tertiary">#{index + 1}</span>
													</div>

													<input
														type="text"
														value={row.label}
														maxLength={60}
														placeholder="端点标签（如 ZoroCloud 隧道）"
														aria-label={`端点 ${index + 1} 标签`}
														onChange={(event) =>
															setEndpointDrafts((prev) =>
																prev.map((item, i) =>
																	i === index ? { ...item, label: event.target.value } : item,
																),
															)
														}
														className="h-7 rounded-md border border-border-bright bg-surface-1 px-2 text-xs text-text-primary focus:border-border-focus focus:outline-none"
													/>

													<input
														type="text"
														value={row.baseUrl}
														placeholder="https://127.0.0.1:13611"
														aria-label={`端点 ${index + 1} 地址`}
														onChange={(event) => {
															const nextUrl = event.target.value;
															setEndpointDrafts((prev) =>
																prev.map((item, i) => {
																	if (i !== index) return item;
																	const nextKind = item.kindTouchedByUser
																		? item.kind
																		: inferPeerIngressEndpointKindFromUrl(nextUrl);
																	return { ...item, baseUrl: nextUrl, kind: nextKind };
																}),
															);
														}}
														className="h-7 rounded-md border border-border-bright bg-surface-1 px-2 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
													/>

													<NativeSelect
														size="sm"
														fill
														value={row.kind}
														aria-label={`端点 ${index + 1} 类型`}
														onChange={(event) => {
															const nextKind = event.target.value as PeerInstanceEndpointKind;
															setEndpointDrafts((prev) =>
																prev.map((item, i) =>
																	i === index
																		? { ...item, kind: nextKind, kindTouchedByUser: true }
																		: item,
																),
															);
														}}
													>
														{PEER_ENDPOINT_KIND_OPTIONS.map((opt) => (
															<option key={opt.kind} value={opt.kind}>
																{opt.label}
															</option>
														))}
													</NativeSelect>

													<div className="flex items-center justify-end gap-1">
														<Button
															size="xs"
															variant="ghost"
															icon={<ArrowUp size={12} />}
															disabled={index === 0}
															aria-label="上移优先级"
															onClick={() =>
																setEndpointDrafts((prev) => {
																	if (index === 0) return prev;
																	const next = [...prev];
																	const current = next[index];
																	const above = next[index - 1];
																	if (!current || !above) return prev;
																	next[index - 1] = current;
																	next[index] = above;
																	return next;
																})
															}
														/>
														<Button
															size="xs"
															variant="ghost"
															icon={<ArrowDown size={12} />}
															disabled={index === endpointDrafts.length - 1}
															aria-label="下移优先级"
															onClick={() =>
																setEndpointDrafts((prev) => {
																	if (index >= prev.length - 1) return prev;
																	const next = [...prev];
																	const current = next[index];
																	const below = next[index + 1];
																	if (!current || !below) return prev;
																	next[index + 1] = current;
																	next[index] = below;
																	return next;
																})
															}
														/>
														<Button
															size="xs"
															variant="ghost"
															icon={<Trash2 size={12} />}
															disabled={endpointDrafts.length <= 1}
															aria-label="删除端点"
															onClick={() => {
																setEndpointDrafts((prev) => {
																	const next = prev.filter((_, i) => i !== index);
																	if (row.id === activeEndpointIdDraft && next[0]) {
																		setActiveEndpointIdDraft(next[0].id);
																	}
																	return next;
																});
															}}
														/>
													</div>
												</div>
											))}
										</div>

										<div>
											<Button
												size="xs"
												variant="default"
												icon={<Plus size={12} />}
												onClick={() =>
													setEndpointDrafts((prev) => [
														...prev,
														{
															id: generateUniqueEndpointId(prev, "backup"),
															label: "",
															baseUrl: "",
															kind: "tailnet_direct",
															kindTouchedByUser: false,
														},
													])
												}
											>
												添加备用端点
											</Button>
										</div>

										{/* TLS 固定指纹区（含 3d：明文对端新增/修改为 https:// 时自动露出固定指纹引导） */}
										{showTlsFingerprintInput ? (
											<div
												data-testid={`peer-tls-fingerprint-section-${peerId}`}
												className="space-y-2 rounded-md border border-border bg-surface-2 p-2.5 text-xs"
											>
												<div className="flex flex-wrap items-center justify-between gap-2">
													<span className="font-medium text-text-primary">
														固定端到端 TLS 证书 SHA-256 指纹
														{!existingPin && editorHasHttpsEndpoint
															? "（明文 → Pinned TLS 原地升级）"
															: ""}
													</span>
													{existingPin ? (
														<label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-status-orange">
															<input
																type="checkbox"
																checked={clearTlsPinRequested}
																onChange={(event) => setClearTlsPinRequested(event.target.checked)}
																className="h-3.5 w-3.5 accent-accent"
															/>
															<span>解除指纹固定</span>
														</label>
													) : null}
												</div>
												{!existingPin && editorHasHttpsEndpoint ? (
													<p className="text-[11px] text-status-blue">
														检测到为无指纹对端配置了 https:// 端点：粘贴所属设备「本机与入口」展示的 64 位
														SHA-256 指纹并保留握手校验，即可原地免重配对升级为端到端固定 TLS。
													</p>
												) : null}
												{!clearTlsPinRequested ? (
													<input
														type="text"
														value={tlsFingerprintDraft}
														placeholder="可选：输入 64 位十六进制 SHA-256 指纹（支持冒号分隔或 sha256: 前缀）"
														aria-label="固定 TLS 证书 SHA-256 指纹"
														onChange={(event) => setTlsFingerprintDraft(event.target.value)}
														className="h-8 w-full rounded-md border border-border-bright bg-surface-1 px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
													/>
												) : null}
											</div>
										) : null}

										{/* 明文降级显式二次勾选 */}
										{editorRequiresDowngradeConfirmation ? (
											<label className="flex cursor-pointer items-start gap-2 rounded-md border border-status-orange/45 bg-status-orange/10 p-2.5 text-xs text-text-primary">
												<input
													type="checkbox"
													checked={allowHttpDowngradeConfirmed}
													onChange={(event) => setAllowHttpDowngradeConfirmed(event.target.checked)}
													className="mt-0.5 h-4 w-4 accent-accent"
												/>
												<span>
													我已知晓：该对端原本已固定端到端 TLS 证书指纹，本次保存将解除指纹固定或降级为明文
													HTTP（
													<code className="font-mono">allowInsecureHttpDowngrade</code>）。
												</span>
											</label>
										) : null}

										<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
											<label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-secondary">
												<input
													type="checkbox"
													checked={skipHandshakeVerification}
													onChange={(event) => setSkipHandshakeVerification(event.target.checked)}
													className="h-3.5 w-3.5 accent-accent"
												/>
												<span>跳过即时握手校验（仅对端离线预先修改配置时勾选）</span>
											</label>
											<div className="flex items-center gap-2">
												<Button
													size="sm"
													variant="ghost"
													disabled={isSavingEndpoints}
													onClick={() => setEditingPeerId(null)}
												>
													取消
												</Button>
												<Button
													size="sm"
													variant="primary"
													disabled={isSavingEndpoints}
													onClick={() => void handleSaveEndpoints(peerStatus)}
												>
													{isSavingEndpoints ? <Spinner size={12} /> : null}
													<span>保存端点配置</span>
												</Button>
											</div>
										</div>
										{endpointSaveError ? (
											<p className="text-xs text-status-red" role="alert">
												{endpointSaveError}
											</p>
										) : null}
									</div>
								) : null}
							</article>
						);
					})}
				</div>
			)}

			{/* 解除配对二次确认 */}
			<AlertDialog
				open={peerPendingRemoval !== null}
				onOpenChange={(nextOpen) => {
					if (!nextOpen) setPeerPendingRemoval(null);
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>确认解除与「{peerPendingRemoval?.peer.displayName ?? ""}」的配对？</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						解除配对会删除本机保存的访问令牌、断开与该设备相关的活终端连接，并清除本机缓存的离线看板与会话历史快照。此操作仅影响本机出站配对，不会撤销对方设备上的
						Grant 记录。
					</AlertDialogDescription>
					{removeError ? <p className="text-xs text-status-red">{removeError}</p> : null}
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button size="sm" variant="default" disabled={isRemovingPeer}>
							取消
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							size="sm"
							variant="danger"
							disabled={isRemovingPeer}
							onClick={(event) => {
								event.preventDefault();
								void handleConfirmRemovePeer();
							}}
						>
							{isRemovingPeer ? <Spinner size={12} /> : null}
							<span>确认解除配对</span>
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</div>
	);
}
