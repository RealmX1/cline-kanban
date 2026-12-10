import {
	AlertTriangle,
	ArrowLeft,
	ArrowRight,
	Check,
	CheckCircle2,
	Copy,
	Eye,
	EyeOff,
	KeyRound,
	Link2,
	Lock,
	Plus,
	ShieldAlert,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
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
	Dialog,
	DialogBody,
	DialogFooter,
	DialogHeader,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import type { PeerPairingWizardRole } from "@/hooks/use-peer-kanban-instance-management-panel";
import {
	fetchIssuedPeerAccessGrants,
	issuePeerAccessGrant,
	pairWithOwningPeerInstance,
	updateLocalInstancePeerAccessSettings,
	updatePairedPeerEndpoints,
} from "@/runtime/peer-kanban-instance-admin-query";
import {
	buildSafePeerPairCliCommand,
	buildSuggestedPeerPairCliUrl,
	defaultPeerIngressEndpointLabel,
	formatTlsFingerprintShort,
	type IssuedPeerAccessGrantSummary,
	type IssuePeerAccessGrantResponse,
	inferPeerIngressEndpointKindFromUrl,
	isLoopbackHostnameString,
	type LocalInstancePeerAccessOverview,
	type PairedPeerLiveStatus,
	type PairedPeerSummary,
	type PairWithOwningPeerInstanceResponse,
	PEER_ENDPOINT_KIND_OPTIONS,
	PEER_INSTANCE_PERMISSION_LEVEL_ORDER,
	PEER_PERMISSION_LEVEL_METADATA,
	type PeerInstanceEndpointKind,
	type PeerInstancePermissionLevel,
	parsePeerPairingCodeNonSecretPreview,
} from "@/utils/peer-kanban-instance-access-presentation";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

interface PeerPairingWizardDialogProps {
	open: boolean;
	initialRole: PeerPairingWizardRole;
	localOverview: LocalInstancePeerAccessOverview | null;
	isLoadingOverview?: boolean;
	overviewError?: string | null;
	onRetryLoadOverview?: () => Promise<void>;
	existingPeers?: PairedPeerLiveStatus[];
	onOpenChange: (open: boolean) => void;
	onOverviewUpdated: (overview: LocalInstancePeerAccessOverview) => void;
	onCompleted: () => Promise<void>;
}

function readErrorMessage(error: unknown): string {
	return error instanceof Error && error.message.trim() ? error.message : String(error);
}

const ISSUER_BINDING_POLL_INTERVAL_MS = 3_000;

export function PeerPairingWizardDialog({
	open,
	initialRole,
	localOverview,
	isLoadingOverview = false,
	overviewError = null,
	onRetryLoadOverview,
	existingPeers = [],
	onOpenChange,
	onOverviewUpdated,
	onCompleted,
}: PeerPairingWizardDialogProps): React.ReactElement {
	const [role, setRole] = useState<PeerPairingWizardRole>(initialRole);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [copyError, setCopyError] = useState<string | null>(null);
	const wizardSessionGenerationRef = useRef(0);

	// ── 签发方（B）状态 ──────────────────────────────────────────────────────────
	const [issuerStep, setIssuerStep] = useState<1 | 2 | 3>(1);
	const [inlineHostDraft, setInlineHostDraft] = useState("127.0.0.1");
	const [inlinePortDraft, setInlinePortDraft] = useState("3611");
	const [inlineTlsModeDraft, setInlineTlsModeDraft] = useState<"self_signed" | "none" | "keep_custom_files">(
		"self_signed",
	);
	const [isInlineFormTouched, setIsInlineFormTouched] = useState(false);
	const [isInlineTlsModified, setIsInlineTlsModified] = useState(false);
	const [isEnablingIngress, setIsEnablingIngress] = useState(false);
	const [enableIngressError, setEnableIngressError] = useState<string | null>(null);

	const [accessorNameDraft, setAccessorNameDraft] = useState("");
	const [permissionDraft, setPermissionDraft] = useState<PeerInstancePermissionLevel>("operate");
	const [actAsUserAcknowledged, setActAsUserAcknowledged] = useState(false);
	const [isIssuingGrant, setIsIssuingGrant] = useState(false);
	const [issueGrantError, setIssueGrantError] = useState<string | null>(null);

	// 明文配对码仅驻留组件内存，关闭对话框立即清空，绝不落本地存储或日志。
	const [issuedResult, setIssuedResult] = useState<IssuePeerAccessGrantResponse | null>(null);
	const [revealPairingCode, setRevealPairingCode] = useState(false);
	const [hasCopiedIssuedCode, setHasCopiedIssuedCode] = useState(false);
	const [polledBoundGrant, setPolledBoundGrant] = useState<IssuedPeerAccessGrantSummary | null>(null);
	const [isUncopiedCloseWarningOpen, setIsUncopiedCloseWarningOpen] = useState(false);

	// ── 来访方（A）状态 ──────────────────────────────────────────────────────────
	const [accessorStep, setAccessorStep] = useState<1 | 2 | 3>(1);
	const [pastedPairingCode, setPastedPairingCode] = useState("");
	const [primaryUrlDraft, setPrimaryUrlDraft] = useState("");
	const [primaryKindDraft, setPrimaryKindDraft] = useState<PeerInstanceEndpointKind>("local_tunnel");
	const [primaryKindTouched, setPrimaryKindTouched] = useState(false);
	const [primaryLabelDraft, setPrimaryLabelDraft] = useState("");
	const [isPairing, setIsPairing] = useState(false);
	const [pairError, setPairError] = useState<string | null>(null);
	const [pairedResult, setPairedResult] = useState<PairWithOwningPeerInstanceResponse | null>(null);
	const [latestPairedPeerSummary, setLatestPairedPeerSummary] = useState<PairedPeerSummary | null>(null);

	// 配对成功页（Step 3）快捷补充备用端点（对齐 532de 2A 双端点常态）
	const [showBackupEndpointForm, setShowBackupEndpointForm] = useState(false);
	const [backupUrlDraft, setBackupUrlDraft] = useState("");
	const [backupKindDraft, setBackupKindDraft] = useState<PeerInstanceEndpointKind>("tailnet_direct");
	const [backupKindTouched, setBackupKindTouched] = useState(false);
	const [backupLabelDraft, setBackupLabelDraft] = useState("");
	const [isAddingBackup, setIsAddingBackup] = useState(false);
	const [backupError, setBackupError] = useState<string | null>(null);
	const [backupAddedNotice, setBackupAddedNotice] = useState<string | null>(null);

	const clearAllSensitiveAndDraftState = () => {
		setIssuerStep(1);
		setIsInlineFormTouched(false);
		setIsInlineTlsModified(false);
		setEnableIngressError(null);
		setCopyError(null);
		setAccessorNameDraft("");
		setPermissionDraft("operate");
		setActAsUserAcknowledged(false);
		setIssueGrantError(null);
		setIssuedResult(null);
		setRevealPairingCode(false);
		setHasCopiedIssuedCode(false);
		setPolledBoundGrant(null);
		setIsUncopiedCloseWarningOpen(false);

		setAccessorStep(1);
		setPastedPairingCode("");
		setPrimaryUrlDraft("");
		setPrimaryKindDraft("local_tunnel");
		setPrimaryKindTouched(false);
		setPrimaryLabelDraft("");
		setPairError(null);
		setPairedResult(null);
		setLatestPairedPeerSummary(null);
		setShowBackupEndpointForm(false);
		setBackupUrlDraft("");
		setBackupKindDraft("tailnet_direct");
		setBackupKindTouched(false);
		setBackupLabelDraft("");
		setBackupError(null);
		setBackupAddedNotice(null);
		setIsEnablingIngress(false);
		setIsIssuingGrant(false);
		setIsPairing(false);
		setIsAddingBackup(false);
	};

	useEffect(() => {
		wizardSessionGenerationRef.current += 1;
		if (open) {
			setRole(initialRole);
			clearAllSensitiveAndDraftState();
		} else {
			clearAllSensitiveAndDraftState();
		}
	}, [open, initialRole]);

	// 当 localOverview 在打开向导后异步就绪时，回填已有入口配置（含保留 custom_files 自定义证书），不覆盖用户已输入的草稿。
	useEffect(() => {
		if (!open || !localOverview || isInlineFormTouched) return;
		const existingListener = localOverview.settings.ingressListener;
		if (existingListener) {
			setInlineHostDraft(existingListener.host);
			setInlinePortDraft(String(existingListener.port));
			setInlineTlsModeDraft(
				existingListener.tls?.mode === "custom_files"
					? "keep_custom_files"
					: existingListener.tls?.mode === "self_signed"
						? "self_signed"
						: "none",
			);
			setIsInlineTlsModified(false);
		} else {
			setInlineHostDraft("127.0.0.1");
			setInlinePortDraft("3611");
			setInlineTlsModeDraft("self_signed");
			setIsInlineTlsModified(false);
		}
	}, [open, localOverview, isInlineFormTouched]);

	// 签发方 Step 3 每 3 秒轮询绑定回执，检测到对方握手绑定即停止轮询并刷新主列表。
	useEffect(() => {
		if (!open || role !== "issue" || issuerStep !== 3 || !issuedResult) return;
		if (polledBoundGrant?.boundAccessorPersistentKanbanInstanceId) return;
		const targetGrantId = issuedResult.grant.grantId;
		let cancelled = false;
		const pollOnce = async () => {
			try {
				const grants = await fetchIssuedPeerAccessGrants();
				if (cancelled) return;
				const matched = grants.find((item) => item.grantId === targetGrantId);
				if (matched?.boundAccessorPersistentKanbanInstanceId) {
					setPolledBoundGrant(matched);
					await onCompleted();
				}
			} catch {
				// 忽略单次轮询失败，下周期重试。
			}
		};
		const timer = window.setInterval(() => {
			void pollOnce();
		}, ISSUER_BINDING_POLL_INTERVAL_MS);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [open, role, issuerStep, issuedResult, polledBoundGrant, onCompleted]);

	const pairingCodePreview = useMemo(() => {
		if (!pastedPairingCode.trim()) return null;
		return parsePeerPairingCodeNonSecretPreview(pastedPairingCode);
	}, [pastedPairingCode]);

	const isSelfPairingCode = Boolean(
		pairingCodePreview?.ok &&
			localOverview?.identity.persistentKanbanInstanceId &&
			pairingCodePreview.owningPersistentKanbanInstanceId === localOverview.identity.persistentKanbanInstanceId,
	);

	const previewHasPinnedTls = Boolean(pairingCodePreview?.ok && pairingCodePreview.tlsCertificateSha256Fingerprint);
	const primaryUrlIsPlaintextHttp = primaryUrlDraft.trim().toLowerCase().startsWith("http://");
	const primaryUrlBlockedByTlsPin = previewHasPinnedTls && primaryUrlIsPlaintextHttp;

	const existingPeerBeingReplaced = useMemo(() => {
		if (!pairingCodePreview?.ok) return null;
		return (
			existingPeers.find(
				(item) => item.peer.persistentKanbanInstanceId === pairingCodePreview.owningPersistentKanbanInstanceId,
			) ?? null
		);
	}, [existingPeers, pairingCodePreview]);

	const handleCopy = async (key: string, text: string, markCodeCopied = false) => {
		setCopyError(null);
		try {
			await writeTextToSystemClipboardWithInsecureContextFallback(text);
			setCopiedKey(key);
			if (markCodeCopied) setHasCopiedIssuedCode(true);
			window.setTimeout(() => {
				setCopiedKey((current) => (current === key ? null : current));
			}, 1800);
		} catch (error) {
			setCopyError(`复制失败：${readErrorMessage(error)}`);
		}
	};

	const requestDialogOpenChange = (nextOpen: boolean) => {
		if (nextOpen) {
			onOpenChange(true);
			return;
		}
		// 签发或配对请求在途时禁止关闭，防止迟到响应泄露或丢失刚签发的一次性配对码。
		if (isIssuingGrant || isPairing) {
			return;
		}
		// 签发方 Step 3 若未复制配对码且尚未绑定，提示用户防误关丢失一次性配对码。
		if (
			role === "issue" &&
			issuerStep === 3 &&
			issuedResult !== null &&
			!hasCopiedIssuedCode &&
			!polledBoundGrant?.boundAccessorPersistentKanbanInstanceId
		) {
			setIsUncopiedCloseWarningOpen(true);
			return;
		}
		wizardSessionGenerationRef.current += 1;
		clearAllSensitiveAndDraftState();
		onOpenChange(false);
	};

	const handleInlineEnableIngress = async () => {
		setEnableIngressError(null);
		const trimmedHost = inlineHostDraft.trim();
		const parsedPort = Number.parseInt(inlinePortDraft.trim(), 10);
		if (!trimmedHost) {
			setEnableIngressError("请填写监听地址（Host）。");
			return;
		}
		if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
			setEnableIngressError("端口必须是 1–65535 之间的整数。");
			return;
		}
		const existingListener = localOverview?.settings.ingressListener ?? null;
		// 保留既有 custom_files 或未改 TLS 时省略 tls，由服务端在文件锁内原子保留原证书配置。
		const shouldIncludeTls =
			inlineTlsModeDraft !== "keep_custom_files" && (existingListener === null || isInlineTlsModified);
		const sessionGen = wizardSessionGenerationRef.current;
		setIsEnablingIngress(true);
		try {
			const updated = await updateLocalInstancePeerAccessSettings({
				ingressListener: {
					host: trimmedHost,
					port: parsedPort,
					...(shouldIncludeTls
						? { tls: inlineTlsModeDraft === "self_signed" ? { mode: "self_signed" } : { mode: "none" } }
						: {}),
				},
			});
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			onOverviewUpdated(updated);
			if (updated.activeIngressListenerInThisRuntimeProcess) {
				setIssuerStep(2);
			} else {
				setEnableIngressError(
					updated.ingressListenerLastFailure?.message ??
						"配置已写入，但端口暂未能监听成功，请换一个空闲端口重试。",
				);
			}
		} catch (error) {
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			setEnableIngressError(readErrorMessage(error));
		} finally {
			if (sessionGen === wizardSessionGenerationRef.current) {
				setIsEnablingIngress(false);
			}
		}
	};

	const handleIssueGrant = async () => {
		const trimmedName = accessorNameDraft.trim();
		if (!trimmedName) {
			setIssueGrantError("请填写来访设备的备注名称（如 M2-Max MBP）。");
			return;
		}
		if (permissionDraft === "act_as_user" && !actAsUserAcknowledged) {
			setIssueGrantError("签发「视同本人（act_as_user）」档位前请先勾选确认高危权限提示。");
			return;
		}
		const sessionGen = wizardSessionGenerationRef.current;
		setIsIssuingGrant(true);
		setIssueGrantError(null);
		try {
			const issued = await issuePeerAccessGrant({
				accessorDisplayName: trimmedName,
				permissionLevel: permissionDraft,
			});
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			setIssuedResult(issued);
			setRevealPairingCode(false);
			setHasCopiedIssuedCode(false);
			setPolledBoundGrant(null);
			setRole("issue");
			setIssuerStep(3);
			await onCompleted();
		} catch (error) {
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			setIssueGrantError(readErrorMessage(error));
		} finally {
			if (sessionGen === wizardSessionGenerationRef.current) {
				setIsIssuingGrant(false);
			}
		}
	};

	const handleSubmitPair = async () => {
		setPairError(null);
		const trimmedUrl = primaryUrlDraft.trim();
		if (!trimmedUrl) {
			setPairError("请填写目标所属实例的入口地址。");
			return;
		}
		if (primaryUrlBlockedByTlsPin) {
			setPairError("配对码已内置固定 TLS 证书指纹，入口地址必须使用 https://，禁止降级为明文 HTTP。");
			return;
		}
		const sessionGen = wizardSessionGenerationRef.current;
		setIsPairing(true);
		try {
			const result = await pairWithOwningPeerInstance({
				ingressBaseUrl: trimmedUrl,
				pairingCode: pastedPairingCode.trim(),
				endpointKind: primaryKindDraft,
				endpointLabel: primaryLabelDraft.trim() || defaultPeerIngressEndpointLabel(primaryKindDraft),
			});
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			// 配对成功后立即清空内存里的明文配对码！
			setPastedPairingCode("");
			setPairedResult(result);
			setLatestPairedPeerSummary(result.peer);
			setRole("pair");
			setAccessorStep(3);
			await onCompleted();
		} catch (error) {
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			setPairError(readErrorMessage(error));
		} finally {
			if (sessionGen === wizardSessionGenerationRef.current) {
				setIsPairing(false);
			}
		}
	};

	const handleAddBackupEndpoint = async () => {
		if (!latestPairedPeerSummary) return;
		setBackupError(null);
		setBackupAddedNotice(null);
		const trimmedUrl = backupUrlDraft.trim();
		if (!trimmedUrl) {
			setBackupError("请填写备用入口 URL。");
			return;
		}
		if (latestPairedPeerSummary.tlsCertificateSha256Fingerprint && trimmedUrl.toLowerCase().startsWith("http://")) {
			setBackupError("该配对已固定端到端 TLS 指纹，备用端点同样必须使用 https:// 地址。");
			return;
		}
		const existingEndpoints = latestPairedPeerSummary.ingressEndpoints ?? [
			{
				id: "primary",
				label: defaultPeerIngressEndpointLabel(
					inferPeerIngressEndpointKindFromUrl(latestPairedPeerSummary.ingressBaseUrl),
				),
				baseUrl: latestPairedPeerSummary.ingressBaseUrl,
				kind: inferPeerIngressEndpointKindFromUrl(latestPairedPeerSummary.ingressBaseUrl),
			},
		];
		const existingIds = new Set(existingEndpoints.map((item) => item.id));
		let nextId = backupKindDraft === "tailnet_direct" ? "tailnet" : "backup";
		let suffix = 2;
		while (existingIds.has(nextId)) {
			nextId = `backup-${suffix}`;
			suffix += 1;
		}
		const sessionGen = wizardSessionGenerationRef.current;
		setIsAddingBackup(true);
		try {
			const updated = await updatePairedPeerEndpoints({
				instance: latestPairedPeerSummary.persistentKanbanInstanceId,
				ingressEndpoints: [
					...existingEndpoints,
					{
						id: nextId,
						label: backupLabelDraft.trim() || defaultPeerIngressEndpointLabel(backupKindDraft),
						baseUrl: trimmedUrl,
						kind: backupKindDraft,
					},
				],
			});
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			setLatestPairedPeerSummary(updated.peer);
			setBackupUrlDraft("");
			setBackupLabelDraft("");
			setBackupKindTouched(false);
			const tlsSuffix = updated.peer.tlsCertificateSha256Fingerprint ? "（沿用既有固定 TLS 指纹）" : "";
			setBackupAddedNotice(`已成功添加并握手校验备用端点「${trimmedUrl}」${tlsSuffix}。`);
			await onCompleted();
		} catch (error) {
			if (sessionGen !== wizardSessionGenerationRef.current) return;
			setBackupError(readErrorMessage(error));
		} finally {
			if (sessionGen === wizardSessionGenerationRef.current) {
				setIsAddingBackup(false);
			}
		}
	};

	const activeListener = localOverview?.activeIngressListenerInThisRuntimeProcess ?? null;
	const suggestedPeerCliUrl = buildSuggestedPeerPairCliUrl(
		activeListener ?? localOverview?.settings.ingressListener ?? null,
	);
	const safeCliCommandForIssuedGrant = buildSafePeerPairCliCommand({
		ingressBaseUrl: suggestedPeerCliUrl,
	});
	const isBusyMutating = isIssuingGrant || isPairing || isEnablingIngress;
	const maskedPairingCode = issuedResult
		? `${issuedResult.pairingCode.slice(0, 12)}••••••••••••••••••••••••${issuedResult.pairingCode.slice(-8)}`
		: "";

	return (
		<>
			<Dialog open={open} onOpenChange={requestDialogOpenChange} contentClassName="max-w-2xl">
				<DialogHeader title="跨实例配对向导" icon={<Link2 size={15} />} />
				<DialogBody className="space-y-4">
					{/* 角色切换器（完成结果页前允许切换） */}
					<div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-surface-2 p-1.5">
						<button
							type="button"
							data-testid="pairing-wizard-role-pair"
							disabled={issuerStep === 3 || accessorStep === 3 || isBusyMutating}
							onClick={() => setRole("pair")}
							className={cn(
								"cursor-pointer rounded-md px-3 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
								role === "pair"
									? "bg-accent text-accent-fg font-semibold"
									: "text-text-secondary hover:bg-surface-3 hover:text-text-primary",
							)}
						>
							<div>连接其他设备（来访方）</div>
							<div
								className={cn(
									"mt-0.5 text-[11px] font-normal",
									role === "pair" ? "opacity-90" : "text-text-tertiary",
								)}
							>
								粘贴对方签发的一次性配对码
							</div>
						</button>
						<button
							type="button"
							data-testid="pairing-wizard-role-issue"
							disabled={issuerStep === 3 || accessorStep === 3 || isBusyMutating}
							onClick={() => setRole("issue")}
							className={cn(
								"cursor-pointer rounded-md px-3 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
								role === "issue"
									? "bg-accent text-accent-fg font-semibold"
									: "text-text-secondary hover:bg-surface-3 hover:text-text-primary",
							)}
						>
							<div>允许别人连我（签发方）</div>
							<div
								className={cn(
									"mt-0.5 text-[11px] font-normal",
									role === "issue" ? "opacity-90" : "text-text-tertiary",
								)}
							>
								生成一次性配对码并设定权限档位
							</div>
						</button>
					</div>

					{role === "issue" ? (
						<div className="space-y-4" data-testid="pairing-wizard-issuer-flow">
							{/* 步骤条 */}
							<div className="flex items-center gap-2 text-xs text-text-secondary">
								<span className={cn("font-semibold", issuerStep === 1 ? "text-accent" : "text-status-green")}>
									1. 检查本机入口
								</span>
								<span>→</span>
								<span
									className={cn(
										"font-semibold",
										issuerStep === 2
											? "text-accent"
											: issuerStep > 2
												? "text-status-green"
												: "text-text-tertiary",
									)}
								>
									2. 命名与定权
								</span>
								<span>→</span>
								<span className={cn("font-semibold", issuerStep === 3 ? "text-accent" : "text-text-tertiary")}>
									3. 分发一次性配对码
								</span>
							</div>

							{issuerStep === 1 ? (
								<div className="space-y-3 rounded-lg border border-border bg-surface-2 p-4 text-xs">
									{!localOverview ? (
										isLoadingOverview ? (
											<div className="flex items-center gap-2 py-4 text-text-secondary">
												<Spinner size={14} />
												<span>正在读取本机对端入口状态…</span>
											</div>
										) : (
											<div className="space-y-2 py-2">
												<p className="text-status-red" role="alert">
													读取本机入口状态失败：{overviewError ?? "请重试"}
												</p>
												{onRetryLoadOverview ? (
													<Button size="xs" variant="default" onClick={() => void onRetryLoadOverview()}>
														重试读取
													</Button>
												) : null}
											</div>
										)
									) : activeListener ? (
										<>
											<div className="flex items-center gap-2 font-semibold text-status-green">
												<CheckCircle2 size={15} />
												<span>
													本机对端入口已就绪，正在监听 {activeListener.host}:{activeListener.port}
												</span>
											</div>
											<p className="text-text-secondary">
												加密模式：
												<strong className="text-text-primary">
													{activeListener.tls && activeListener.tls.mode !== "none"
														? "端到端 TLS（配对码将自动携带固定证书指纹）"
														: "明文 HTTP（请确保经 Tailscale 或加密隧道传输）"}
												</strong>
											</p>
											{isLoopbackHostnameString(activeListener.host) ? (
												<p className="rounded-md border border-status-blue/35 bg-status-blue/10 p-2 text-[11px] text-text-primary">
													提示：入口当前绑定在回环地址{" "}
													<code className="font-mono">{activeListener.host}</code>
													，远端设备连接时需填写对应的隧道转发地址（如{" "}
													<code className="font-mono">https://127.0.0.1:13611</code>）。
												</p>
											) : null}
										</>
									) : (
										<div className="space-y-3">
											<div className="flex items-center gap-2 font-semibold text-status-orange">
												<AlertTriangle size={15} />
												<span>本机对端入口尚未监听，先开启入口再签发配对码</span>
											</div>
											<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
												<label className="flex flex-col gap-1">
													<span className="text-text-secondary">监听 Host</span>
													<input
														type="text"
														value={inlineHostDraft}
														onChange={(event) => {
															setInlineHostDraft(event.target.value);
															setIsInlineFormTouched(true);
														}}
														className="h-8 rounded-md border border-border-bright bg-surface-1 px-2 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
													/>
												</label>
												<label className="flex flex-col gap-1">
													<span className="text-text-secondary">端口</span>
													<input
														type="number"
														min={1}
														max={65535}
														value={inlinePortDraft}
														onChange={(event) => {
															setInlinePortDraft(event.target.value);
															setIsInlineFormTouched(true);
														}}
														className="h-8 rounded-md border border-border-bright bg-surface-1 px-2 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
													/>
												</label>
												<div className="flex flex-col gap-1">
													<label htmlFor="wizard-inline-tls-mode-select" className="text-text-secondary">
														TLS 模式
													</label>
													<NativeSelect
														id="wizard-inline-tls-mode-select"
														size="md"
														fill
														value={inlineTlsModeDraft}
														onChange={(event) => {
															setInlineTlsModeDraft(
																event.target.value as "self_signed" | "none" | "keep_custom_files",
															);
															setIsInlineFormTouched(true);
															setIsInlineTlsModified(true);
														}}
													>
														{localOverview.settings.ingressListener?.tls?.mode === "custom_files" ? (
															<option value="keep_custom_files">保留既有自定义证书（推荐）</option>
														) : null}
														<option value="self_signed">自签固定 TLS（推荐）</option>
														<option value="none">明文 HTTP</option>
													</NativeSelect>
												</div>
											</div>
											{enableIngressError ? (
												<p className="text-status-red" role="alert">
													{enableIngressError}
												</p>
											) : null}
											<Button
												size="sm"
												variant="primary"
												disabled={isEnablingIngress}
												onClick={() => void handleInlineEnableIngress()}
											>
												{isEnablingIngress ? <Spinner size={12} /> : null}
												<span>立即开启入口并继续</span>
											</Button>
										</div>
									)}
								</div>
							) : null}

							{issuerStep === 2 ? (
								<div className="space-y-3 text-xs">
									<label className="flex flex-col gap-1">
										<span className="font-medium text-text-primary">
											来访设备备注名（将写入本机来访记录与消息来源行）
										</span>
										<input
											type="text"
											value={accessorNameDraft}
											maxLength={80}
											placeholder="例如：M2-Max MBP / 办公室笔记本"
											aria-label="来访设备备注名"
											onChange={(event) => setAccessorNameDraft(event.target.value)}
											className="h-8 rounded-md border border-border-bright bg-surface-2 px-2.5 text-xs text-text-primary focus:border-border-focus focus:outline-none"
										/>
									</label>

									<div className="space-y-2">
										<div className="font-medium text-text-primary">选择授予的权限档位</div>
										{PEER_INSTANCE_PERMISSION_LEVEL_ORDER.map((level) => {
											const meta = PEER_PERMISSION_LEVEL_METADATA[level];
											const selected = permissionDraft === level;
											return (
												<label
													key={level}
													className={cn(
														"flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors",
														selected
															? "border-accent bg-accent/10"
															: "border-border bg-surface-2 hover:bg-surface-3/60",
													)}
												>
													<input
														type="radio"
														name="wizard-grant-permission-level"
														checked={selected}
														onChange={() => {
															setPermissionDraft(level);
															setActAsUserAcknowledged(false);
															setIssueGrantError(null);
														}}
														className="mt-0.5 h-3.5 w-3.5 accent-accent"
													/>
													<div className="min-w-0 flex-1">
														<div className="flex flex-wrap items-center gap-2">
															<span className="font-semibold text-text-primary">{meta.label}</span>
															<span
																className={cn(
																	"rounded-full px-1.5 py-0.5 text-[10px] font-medium",
																	meta.riskLevel === "high"
																		? "bg-status-red/15 text-status-red"
																		: meta.riskLevel === "medium"
																			? "bg-status-orange/15 text-status-orange"
																			: "bg-status-green/15 text-status-green",
																)}
															>
																{meta.riskBadgeText}
															</span>
															<span className="text-[10px] text-status-blue">{meta.scenarioTag}</span>
														</div>
														<p className="mt-1 leading-relaxed text-text-secondary">{meta.summary}</p>
													</div>
												</label>
											);
										})}
									</div>

									{permissionDraft === "act_as_user" ? (
										<label className="flex cursor-pointer items-start gap-2 rounded-md border border-status-red/45 bg-status-red/10 p-2.5 text-text-primary">
											<input
												type="checkbox"
												checked={actAsUserAcknowledged}
												onChange={(event) => setActAsUserAcknowledged(event.target.checked)}
												className="mt-0.5 h-4 w-4 accent-accent"
											/>
											<span>
												<strong>高危确认</strong>：
												{PEER_PERMISSION_LEVEL_METADATA.act_as_user.upgradeWarning}
											</span>
										</label>
									) : null}

									{issueGrantError ? (
										<p className="text-status-red" role="alert">
											{issueGrantError}
										</p>
									) : null}
								</div>
							) : null}

							{issuerStep === 3 && issuedResult ? (
								<div className="space-y-3 text-xs" data-testid="issued-pairing-code-step">
									<div className="rounded-lg border border-status-orange/45 bg-status-orange/10 p-3 text-text-primary">
										<div className="flex items-center gap-1.5 font-semibold text-status-orange">
											<KeyRound size={14} />
											<span>一次性配对码仅显示这一次，关闭窗口后将立即从内存清除</span>
										</div>
										<p className="mt-1 text-[11px] text-text-secondary">
											请经可信渠道带到「{issuedResult.grant.accessorDisplayNameDeclaredAtIssue}
											」的配对向导粘贴，或通过下方安全 stdin 命令导入。
										</p>
									</div>

									<div className="rounded-lg border border-border bg-surface-2 p-3">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="font-semibold text-text-primary">一次性配对码</span>
											<div className="flex items-center gap-1.5">
												<Button
													size="xs"
													variant="ghost"
													icon={revealPairingCode ? <EyeOff size={12} /> : <Eye size={12} />}
													onClick={() => setRevealPairingCode((prev) => !prev)}
												>
													{revealPairingCode ? "隐藏明文" : "显示明文"}
												</Button>
												<Button
													size="xs"
													variant="primary"
													icon={copiedKey === "pairingCode" ? <Check size={12} /> : <Copy size={12} />}
													onClick={() => void handleCopy("pairingCode", issuedResult.pairingCode, true)}
												>
													{copiedKey === "pairingCode" ? "已复制配对码" : "复制配对码"}
												</Button>
											</div>
										</div>
										<code
											data-testid="issued-pairing-code-display"
											className="mt-2 block break-all rounded bg-surface-1 p-2 font-mono text-[11px] text-text-primary select-all"
										>
											{revealPairingCode ? issuedResult.pairingCode : maskedPairingCode}
										</code>
									</div>

									<div className="rounded-lg border border-border bg-surface-2 p-3">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="font-medium text-text-primary">
												CLI 安全配对命令（走 <code className="font-mono">--pairing-code-stdin</code>
												，不含明文令牌）
											</span>
											<Button
												size="xs"
												variant="default"
												icon={
													copiedKey === "cliCmd" ? (
														<Check size={12} className="text-status-green" />
													) : (
														<Copy size={12} />
													)
												}
												onClick={() => void handleCopy("cliCmd", safeCliCommandForIssuedGrant)}
											>
												{copiedKey === "cliCmd" ? "已复制命令" : "复制命令"}
											</Button>
										</div>
										<code className="mt-1.5 block break-all rounded bg-surface-1 p-2 font-mono text-[11px] text-text-secondary">
											{safeCliCommandForIssuedGrant}
										</code>
										{copyError ? (
											<p className="mt-1.5 text-status-red" role="alert">
												{copyError}
											</p>
										) : null}
									</div>

									{/* 实时绑定回执轮询状态 */}
									<div
										role="status"
										data-testid="issuer-binding-status"
										className={cn(
											"flex items-center gap-2 rounded-lg border p-3",
											polledBoundGrant?.boundAccessorPersistentKanbanInstanceId
												? "border-status-green/45 bg-status-green/10 text-status-green"
												: "border-border bg-surface-2 text-text-secondary",
										)}
									>
										{polledBoundGrant?.boundAccessorPersistentKanbanInstanceId ? (
											<>
												<CheckCircle2 size={16} className="shrink-0" />
												<span>
													对方已完成首次握手并绑定：
													<strong className="text-text-primary">
														{polledBoundGrant.boundAccessorDisplayName ??
															polledBoundGrant.accessorDisplayNameDeclaredAtIssue}
													</strong>{" "}
													(
													<code className="font-mono">
														{polledBoundGrant.boundAccessorPersistentKanbanInstanceId}
													</code>
													)
												</span>
											</>
										) : (
											<>
												<Spinner size={14} />
												<span>正在等待对方设备使用此配对码完成首次握手（每 3 秒自动检测）…</span>
											</>
										)}
									</div>
								</div>
							) : null}
						</div>
					) : (
						<div className="space-y-4" data-testid="pairing-wizard-accessor-flow">
							{/* 步骤条 */}
							<div className="flex items-center gap-2 text-xs text-text-secondary">
								<span className={cn("font-semibold", accessorStep === 1 ? "text-accent" : "text-status-green")}>
									1. 粘贴配对码预览
								</span>
								<span>→</span>
								<span
									className={cn(
										"font-semibold",
										accessorStep === 2
											? "text-accent"
											: accessorStep > 2
												? "text-status-green"
												: "text-text-tertiary",
									)}
								>
									2. 填主入口地址
								</span>
								<span>→</span>
								<span
									className={cn("font-semibold", accessorStep === 3 ? "text-accent" : "text-text-tertiary")}
								>
									3. 完成与补录备路
								</span>
							</div>

							{accessorStep === 1 ? (
								<div className="space-y-3 text-xs">
									<label className="flex flex-col gap-1">
										<span className="font-medium text-text-primary">粘贴所属设备签发的一次性配对码</span>
										<textarea
											rows={4}
											value={pastedPairingCode}
											placeholder="在此粘贴 base64url 配对码（仅在浏览器本地预览目标设备信息，关闭或成功后立即清除内存）"
											aria-label="一次性配对码"
											onChange={(event) => {
												setPastedPairingCode(event.target.value);
												setPairError(null);
											}}
											className="w-full rounded-md border border-border-bright bg-surface-2 p-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
										/>
									</label>

									{pairingCodePreview ? (
										pairingCodePreview.ok ? (
											<div
												data-testid="pairing-code-local-preview"
												className={cn(
													"rounded-lg border p-3",
													isSelfPairingCode
														? "border-status-red/45 bg-status-red/10"
														: "border-status-green/40 bg-status-green/10",
												)}
											>
												{isSelfPairingCode ? (
													<div className="flex items-center gap-1.5 font-semibold text-status-red">
														<ShieldAlert size={14} />
														<span>这是本机自己签发的配对码，不能和自己配对</span>
													</div>
												) : (
													<div className="flex items-center gap-1.5 font-semibold text-status-green">
														<CheckCircle2 size={14} />
														<span>配对码格式有效 · 目标设备信息预览</span>
													</div>
												)}
												<dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
													<dt className="text-text-secondary">所属设备：</dt>
													<dd className="font-medium text-text-primary">
														{pairingCodePreview.owningDisplayName}
													</dd>
													<dt className="text-text-secondary">实例 ID：</dt>
													<dd className="font-mono text-text-primary">
														{pairingCodePreview.owningPersistentKanbanInstanceId}
													</dd>
													<dt className="text-text-secondary">授权 ID：</dt>
													<dd className="font-mono text-text-primary">{pairingCodePreview.grantId}</dd>
													<dt className="text-text-secondary">TLS 固定指纹：</dt>
													<dd className="font-mono text-text-primary">
														{pairingCodePreview.tlsCertificateSha256Fingerprint ? (
															<span className="inline-flex items-center gap-1 text-status-green">
																<Lock size={11} />
																已内置固定指纹（
																{formatTlsFingerprintShort(
																	pairingCodePreview.tlsCertificateSha256Fingerprint,
																)}
																）
															</span>
														) : (
															<span className="text-status-orange">
																未内置（将走明文 HTTP 或系统 CA HTTPS）
															</span>
														)}
													</dd>
												</dl>
												{existingPeerBeingReplaced && !isSelfPairingCode ? (
													<div
														data-testid="pairing-wizard-replace-existing-peer-warning"
														className="mt-2.5 flex items-start gap-1.5 rounded-md border border-status-orange/45 bg-status-orange/10 p-2 text-[11px] text-text-primary"
													>
														<AlertTriangle size={13} className="mt-0.5 shrink-0 text-status-orange" />
														<span>
															本机已存在与该设备的配对记录（当前本地显示名：
															<strong>{existingPeerBeingReplaced.peer.displayName}</strong>，共{" "}
															{Math.max(1, existingPeerBeingReplaced.peer.ingressEndpoints?.length ?? 1)}{" "}
															个端点）。继续重新配对将以新授权与新主端点替换原记录；原本地备注名、备用端点与手动模式不会自动保留，可在配对成功页立即补录备用端点。
														</span>
													</div>
												) : null}
											</div>
										) : (
											<p className="text-status-red" role="alert">
												{pairingCodePreview.error}
											</p>
										)
									) : null}
								</div>
							) : null}

							{accessorStep === 2 ? (
								<div className="space-y-3 text-xs">
									<label className="flex flex-col gap-1">
										<span className="font-medium text-text-primary">主入口地址（Ingress URL）</span>
										<input
											type="text"
											value={primaryUrlDraft}
											placeholder={
												previewHasPinnedTls
													? "https://127.0.0.1:13611 或 https://100.96.53.77:3611"
													: "http://100.96.53.77:3611 或 https://127.0.0.1:13611"
											}
											aria-label="主入口地址"
											onChange={(event) => {
												const nextUrl = event.target.value;
												setPrimaryUrlDraft(nextUrl);
												setPairError(null);
												if (!primaryKindTouched) {
													setPrimaryKindDraft(inferPeerIngressEndpointKindFromUrl(nextUrl));
												}
											}}
											className="h-8 rounded-md border border-border-bright bg-surface-2 px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
										/>
									</label>

									{primaryUrlBlockedByTlsPin ? (
										<div
											role="alert"
											data-testid="pairing-wizard-https-required-warning"
											className="flex items-start gap-2 rounded-md border border-status-red/45 bg-status-red/10 p-2.5 text-status-red"
										>
											<ShieldAlert size={14} className="mt-0.5 shrink-0" />
											<span>
												该配对码内置了固定端到端 TLS 证书指纹，必须填写{" "}
												<code className="font-mono">https://</code> 地址（已阻止明文{" "}
												<code className="font-mono">http://</code> 降级）。
											</span>
										</div>
									) : null}

									<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
										<div className="flex flex-col gap-1">
											<label htmlFor="wizard-primary-endpoint-kind-select" className="text-text-secondary">
												端点类型（自动推断，可微调）
											</label>
											<NativeSelect
												id="wizard-primary-endpoint-kind-select"
												size="md"
												fill
												aria-label="主端点类型"
												value={primaryKindDraft}
												onChange={(event) => {
													setPrimaryKindDraft(event.target.value as PeerInstanceEndpointKind);
													setPrimaryKindTouched(true);
												}}
											>
												{PEER_ENDPOINT_KIND_OPTIONS.map((opt) => (
													<option key={opt.kind} value={opt.kind}>
														{opt.label}
													</option>
												))}
											</NativeSelect>
										</div>

										<label className="flex flex-col gap-1">
											<span className="text-text-secondary">端点标签（可选）</span>
											<input
												type="text"
												value={primaryLabelDraft}
												maxLength={60}
												placeholder={`默认：${defaultPeerIngressEndpointLabel(primaryKindDraft)}`}
												aria-label="主端点标签"
												onChange={(event) => setPrimaryLabelDraft(event.target.value)}
												className="h-8 rounded-md border border-border-bright bg-surface-2 px-2.5 text-xs text-text-primary focus:border-border-focus focus:outline-none"
											/>
										</label>
									</div>

									{pairError ? (
										<p className="text-status-red" role="alert">
											{pairError}
										</p>
									) : null}
								</div>
							) : null}

							{accessorStep === 3 && pairedResult && latestPairedPeerSummary ? (
								<div className="space-y-3 text-xs" data-testid="pairing-wizard-accessor-success">
									<div className="rounded-lg border border-status-green/45 bg-status-green/10 p-3.5 text-text-primary">
										<div className="flex items-center gap-2 font-semibold text-status-green">
											<CheckCircle2 size={16} />
											<span>配对成功并完成握手！</span>
										</div>
										<dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
											<dt className="text-text-secondary">已配对设备：</dt>
											<dd className="font-medium text-text-primary">
												{latestPairedPeerSummary.displayName}
											</dd>
											<dt className="text-text-secondary">获得权限：</dt>
											<dd className="font-medium text-text-primary">
												{
													PEER_PERMISSION_LEVEL_METADATA[pairedResult.handshake.grantedPermissionLevel]
														.label
												}
											</dd>
											<dt className="text-text-secondary">已配端点：</dt>
											<dd className="font-mono text-text-primary">
												{(latestPairedPeerSummary.ingressEndpoints ?? [])
													.map((ep) => ep.baseUrl)
													.join(" , ")}
											</dd>
										</dl>
									</div>

									{/* 231ad 对齐：快捷补录备用端点（如主路 127.0.0.1:13611 + 备路 100.96.53.77:3611） */}
									<div className="rounded-lg border border-border bg-surface-2 p-3">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div>
												<div className="font-semibold text-text-primary">双路径容灾（推荐）</div>
												<p className="mt-0.5 text-[11px] text-text-secondary">
													如同时配置中转隧道（<code className="font-mono">local_tunnel</code>）与 Tailscale
													直连（
													<code className="font-mono">tailnet_direct</code>
													），可在此直接补录备用端点并自动沿用同一固定 TLS 指纹。
												</p>
											</div>
											{!showBackupEndpointForm ? (
												<Button
													size="sm"
													variant="default"
													icon={<Plus size={13} />}
													data-testid="pairing-wizard-open-backup-endpoint-button"
													onClick={() => setShowBackupEndpointForm(true)}
												>
													继续添加备用端点
												</Button>
											) : null}
										</div>

										{showBackupEndpointForm ? (
											<div className="mt-3 space-y-2.5 border-t border-border pt-3">
												<input
													type="text"
													value={backupUrlDraft}
													placeholder="备用入口 URL，如 https://100.96.53.77:3611"
													aria-label="备用端点地址"
													onChange={(event) => {
														const nextUrl = event.target.value;
														setBackupUrlDraft(nextUrl);
														setBackupError(null);
														if (!backupKindTouched) {
															setBackupKindDraft(inferPeerIngressEndpointKindFromUrl(nextUrl));
														}
													}}
													className="h-8 w-full rounded-md border border-border-bright bg-surface-1 px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
												/>
												<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
													<NativeSelect
														size="sm"
														fill
														aria-label="备用端点类型"
														value={backupKindDraft}
														onChange={(event) => {
															setBackupKindDraft(event.target.value as PeerInstanceEndpointKind);
															setBackupKindTouched(true);
														}}
													>
														{PEER_ENDPOINT_KIND_OPTIONS.map((opt) => (
															<option key={opt.kind} value={opt.kind}>
																{opt.label}
															</option>
														))}
													</NativeSelect>
													<input
														type="text"
														value={backupLabelDraft}
														maxLength={60}
														placeholder={`标签，默认：${defaultPeerIngressEndpointLabel(backupKindDraft)}`}
														aria-label="备用端点标签"
														onChange={(event) => setBackupLabelDraft(event.target.value)}
														className="h-7 rounded-md border border-border-bright bg-surface-1 px-2 text-xs text-text-primary focus:border-border-focus focus:outline-none"
													/>
												</div>
												{backupError ? (
													<p className="text-status-red" role="alert">
														{backupError}
													</p>
												) : null}
												<div className="flex justify-end gap-2">
													<Button
														size="xs"
														variant="ghost"
														onClick={() => setShowBackupEndpointForm(false)}
													>
														收起
													</Button>
													<Button
														size="xs"
														variant="primary"
														disabled={isAddingBackup}
														onClick={() => void handleAddBackupEndpoint()}
													>
														{isAddingBackup ? <Spinner size={11} /> : null}
														<span>握手校验并添加备用端点</span>
													</Button>
												</div>
											</div>
										) : null}

										{backupAddedNotice ? (
											<p className="mt-2 text-status-green" role="status">
												{backupAddedNotice}
											</p>
										) : null}
									</div>
								</div>
							) : null}
						</div>
					)}
				</DialogBody>

				<DialogFooter>
					{role === "issue" ? (
						<>
							{issuerStep === 1 ? (
								<>
									<Button size="sm" variant="default" onClick={() => requestDialogOpenChange(false)}>
										取消
									</Button>
									<Button
										size="sm"
										variant="primary"
										iconRight={<ArrowRight size={13} />}
										disabled={!activeListener}
										onClick={() => setIssuerStep(2)}
									>
										下一步：命名与定权
									</Button>
								</>
							) : null}
							{issuerStep === 2 ? (
								<>
									<Button
										size="sm"
										variant="default"
										icon={<ArrowLeft size={13} />}
										disabled={isIssuingGrant}
										onClick={() => setIssuerStep(1)}
									>
										上一步
									</Button>
									<Button
										size="sm"
										variant={permissionDraft === "act_as_user" ? "danger" : "primary"}
										disabled={
											isIssuingGrant ||
											!accessorNameDraft.trim() ||
											(permissionDraft === "act_as_user" && !actAsUserAcknowledged)
										}
										onClick={() => void handleIssueGrant()}
									>
										{isIssuingGrant ? <Spinner size={12} /> : null}
										<span>签发一次性配对码</span>
									</Button>
								</>
							) : null}
							{issuerStep === 3 ? (
								<Button size="sm" variant="primary" onClick={() => requestDialogOpenChange(false)}>
									完成并关闭
								</Button>
							) : null}
						</>
					) : (
						<>
							{accessorStep === 1 ? (
								<>
									<Button size="sm" variant="default" onClick={() => requestDialogOpenChange(false)}>
										取消
									</Button>
									<Button
										size="sm"
										variant="primary"
										iconRight={<ArrowRight size={13} />}
										disabled={
											!pairingCodePreview?.ok || isSelfPairingCode || (isLoadingOverview && !localOverview)
										}
										onClick={() => setAccessorStep(2)}
									>
										下一步：填写入口地址
									</Button>
								</>
							) : null}
							{accessorStep === 2 ? (
								<>
									<Button
										size="sm"
										variant="default"
										icon={<ArrowLeft size={13} />}
										disabled={isPairing}
										onClick={() => setAccessorStep(1)}
									>
										上一步
									</Button>
									<Button
										size="sm"
										variant="primary"
										disabled={isPairing || !primaryUrlDraft.trim() || primaryUrlBlockedByTlsPin}
										onClick={() => void handleSubmitPair()}
									>
										{isPairing ? <Spinner size={12} /> : null}
										<span>握手并完成配对</span>
									</Button>
								</>
							) : null}
							{accessorStep === 3 ? (
								<Button size="sm" variant="primary" onClick={() => requestDialogOpenChange(false)}>
									完成
								</Button>
							) : null}
						</>
					)}
				</DialogFooter>
			</Dialog>

			<AlertDialog open={isUncopiedCloseWarningOpen} onOpenChange={setIsUncopiedCloseWarningOpen}>
				<AlertDialogHeader>
					<AlertDialogTitle>尚未复制一次性配对码，确定关闭？</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						一次性配对码含明文令牌，关闭窗口后会立即清除，无法再次找回。如果对方尚未完成配对，建议先复制配对码；否则需重新签发并撤销旧授权。
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button size="sm" variant="primary">
							返回复制
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							size="sm"
							variant="danger"
							onClick={() => {
								setIsUncopiedCloseWarningOpen(false);
								clearAllSensitiveAndDraftState();
								onOpenChange(false);
							}}
						>
							仍要关闭并清除
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</>
	);
}
