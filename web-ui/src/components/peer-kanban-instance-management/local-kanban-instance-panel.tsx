import {
	AlertTriangle,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Edit3,
	HardDrive,
	Lock,
	Radio,
	RefreshCw,
	ShieldAlert,
	ShieldCheck,
	Unlock,
} from "lucide-react";
import { useEffect, useState } from "react";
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
import { Tooltip } from "@/components/ui/tooltip";
import {
	rotateLocalSelfSignedIngressTlsCertificate,
	setLocalInstanceDisplayName,
	updateLocalInstancePeerAccessSettings,
} from "@/runtime/peer-kanban-instance-admin-query";
import {
	buildSuggestedLocalIngressUrl,
	formatPeerTimestampExactZh,
	formatTlsFingerprintColonSeparated,
	formatTlsFingerprintShort,
	isLoopbackHostnameString,
	type LocalInstancePeerAccessOverview,
	type PeerIngressTlsSettings,
} from "@/utils/peer-kanban-instance-access-presentation";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

interface LocalKanbanInstancePanelProps {
	overview: LocalInstancePeerAccessOverview;
	onOverviewUpdated: (overview: LocalInstancePeerAccessOverview) => void;
	onOpenPairingWizard: (role: "issue" | "pair") => void;
}

type TlsModeDraft = "self_signed" | "none" | "custom_files";

function readErrorMessage(error: unknown): string {
	return error instanceof Error && error.message.trim() ? error.message : String(error);
}

export function LocalKanbanInstancePanel({
	overview,
	onOverviewUpdated,
	onOpenPairingWizard,
}: LocalKanbanInstancePanelProps): React.ReactElement {
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [copyError, setCopyError] = useState<string | null>(null);
	const [isEditingName, setIsEditingName] = useState(false);
	const [displayNameDraft, setDisplayNameDraft] = useState(overview.identity.displayName);
	const [isSavingName, setIsSavingName] = useState(false);
	const [nameError, setNameError] = useState<string | null>(null);

	const configuredListener = overview.settings.ingressListener;
	const activeListener = overview.activeIngressListenerInThisRuntimeProcess;
	const lastFailure = overview.ingressListenerLastFailure ?? null;
	const activeIncoming = overview.activeIncomingConnections ?? {
		stateStreamCount: 0,
		terminalCount: 0,
		materialStreamCount: 0,
		byGrantId: {},
	};

	const [ingressEnabledDraft, setIngressEnabledDraft] = useState<boolean>(configuredListener !== null);
	const [hostDraft, setHostDraft] = useState<string>(configuredListener?.host ?? "127.0.0.1");
	const [portDraft, setPortDraft] = useState<string>(String(configuredListener?.port ?? 3611));
	const [tlsModeDraft, setTlsModeDraft] = useState<TlsModeDraft>(
		configuredListener ? (configuredListener.tls?.mode ?? "none") : "self_signed",
	);
	const [customCertPathDraft, setCustomCertPathDraft] = useState<string>(
		configuredListener?.tls?.mode === "custom_files" ? configuredListener.tls.certFilePath : "",
	);
	const [customKeyPathDraft, setCustomKeyPathDraft] = useState<string>(
		configuredListener?.tls?.mode === "custom_files" ? configuredListener.tls.keyFilePath : "",
	);
	const [isIngressDraftDirty, setIsIngressDraftDirty] = useState(false);
	const [isTlsDraftModified, setIsTlsDraftModified] = useState(false);
	const [isSavingIngress, setIsSavingIngress] = useState(false);
	const [ingressSaveError, setIngressSaveError] = useState<string | null>(null);
	const [ingressSaveNotice, setIngressSaveNotice] = useState<string | null>(null);
	const [showFullFingerprint, setShowFullFingerprint] = useState(false);

	const [showAdvancedTlsSection, setShowAdvancedTlsSection] = useState(false);
	const [isRotateConfirmOpen, setIsRotateConfirmOpen] = useState(false);
	const [isRotatingTls, setIsRotatingTls] = useState(false);
	const [rotatedFingerprintBanner, setRotatedFingerprintBanner] = useState<string | null>(null);
	const [rotateTlsError, setRotateTlsError] = useState<string | null>(null);

	useEffect(() => {
		if (!isEditingName) {
			setDisplayNameDraft(overview.identity.displayName);
		}
	}, [isEditingName, overview.identity.displayName]);

	useEffect(() => {
		if (isIngressDraftDirty) return;
		setIngressEnabledDraft(configuredListener !== null);
		if (configuredListener) {
			setHostDraft(configuredListener.host);
			setPortDraft(String(configuredListener.port));
			setTlsModeDraft(configuredListener.tls?.mode ?? "none");
			if (configuredListener.tls?.mode === "custom_files") {
				setCustomCertPathDraft(configuredListener.tls.certFilePath);
				setCustomKeyPathDraft(configuredListener.tls.keyFilePath);
			} else {
				setCustomCertPathDraft("");
				setCustomKeyPathDraft("");
			}
		}
		setIsTlsDraftModified(false);
	}, [configuredListener, isIngressDraftDirty]);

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

	const handleSaveDisplayName = async () => {
		const trimmed = displayNameDraft.trim();
		if (!trimmed) {
			setNameError("实例显示名不能为空。");
			return;
		}
		setIsSavingName(true);
		setNameError(null);
		try {
			const updated = await setLocalInstanceDisplayName(trimmed);
			onOverviewUpdated(updated);
			setIsEditingName(false);
		} catch (error) {
			setNameError(readErrorMessage(error));
		} finally {
			setIsSavingName(false);
		}
	};

	const handleSaveIngressConfig = async () => {
		setIngressSaveError(null);
		setIngressSaveNotice(null);
		if (!ingressEnabledDraft) {
			setIsSavingIngress(true);
			try {
				const updated = await updateLocalInstancePeerAccessSettings({ ingressListener: null });
				setIsIngressDraftDirty(false);
				setIsTlsDraftModified(false);
				onOverviewUpdated(updated);
				setIngressSaveNotice("已关闭本机对端入口监听。");
			} catch (error) {
				setIngressSaveError(readErrorMessage(error));
			} finally {
				setIsSavingIngress(false);
			}
			return;
		}
		const trimmedHost = hostDraft.trim();
		const parsedPort = Number.parseInt(portDraft.trim(), 10);
		if (!trimmedHost) {
			setIngressSaveError("监听地址（Host）不能为空。");
			return;
		}
		if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
			setIngressSaveError("端口必须是 1–65535 之间的整数。");
			return;
		}
		// 仅当新开启入口或用户明确改了 TLS 模式/路径时才发送 tls 字段；
		// 仅改 host/port 时省略 tls，由服务端在文件锁内原子保留最新 TLS 配置，防止旧标签页把并发开启的 TLS 降回明文。
		const shouldIncludeTlsInPatch = configuredListener === null || isTlsDraftModified;
		let tlsSettings: PeerIngressTlsSettings | undefined;
		if (shouldIncludeTlsInPatch) {
			if (tlsModeDraft === "self_signed") {
				tlsSettings = { mode: "self_signed" };
			} else if (tlsModeDraft === "none") {
				tlsSettings = { mode: "none" };
			} else {
				const certFilePath = customCertPathDraft.trim();
				const keyFilePath = customKeyPathDraft.trim();
				if (!certFilePath || !keyFilePath) {
					setIngressSaveError("自定义证书模式必须同时填写证书文件与私钥文件路径。");
					return;
				}
				tlsSettings = { mode: "custom_files", certFilePath, keyFilePath };
			}
		}
		setIsSavingIngress(true);
		try {
			const updated = await updateLocalInstancePeerAccessSettings({
				ingressListener: {
					host: trimmedHost,
					port: parsedPort,
					...(tlsSettings ? { tls: tlsSettings } : {}),
				},
			});
			setIsIngressDraftDirty(false);
			setIsTlsDraftModified(false);
			onOverviewUpdated(updated);
			setIngressSaveNotice(
				updated.activeIngressListenerInThisRuntimeProcess
					? `对端入口已生效并正在监听 ${updated.activeIngressListenerInThisRuntimeProcess.host}:${updated.activeIngressListenerInThisRuntimeProcess.port}。`
					: "配置已保存，但当前进程尚未成功监听该端口（请查看上方监听诊断）。",
			);
		} catch (error) {
			setIngressSaveError(readErrorMessage(error));
		} finally {
			setIsSavingIngress(false);
		}
	};

	const handleConfirmRotateTls = async () => {
		setIsRotatingTls(true);
		setRotateTlsError(null);
		try {
			const result = await rotateLocalSelfSignedIngressTlsCertificate();
			onOverviewUpdated(result.overview);
			setRotatedFingerprintBanner(result.sha256Fingerprint);
			setIsRotateConfirmOpen(false);
		} catch (error) {
			setRotateTlsError(readErrorMessage(error));
		} finally {
			setIsRotatingTls(false);
		}
	};

	const effectiveFingerprint =
		overview.activeIngressTlsCertificateSha256Fingerprint ??
		overview.configuredIngressTlsCertificateSha256Fingerprint ??
		null;
	const isTlsActive = Boolean(activeListener?.tls && activeListener.tls.mode !== "none");
	const suggestedLocalUrl = buildSuggestedLocalIngressUrl(activeListener ?? configuredListener);
	const totalIncomingCount =
		activeIncoming.stateStreamCount + activeIncoming.terminalCount + activeIncoming.materialStreamCount;
	const isListeningLoopbackOnly = Boolean(activeListener && isLoopbackHostnameString(activeListener.host));

	return (
		<div className="flex flex-col gap-4">
			{/* 1. 本机持久身份与数据根信息 */}
			<section className="rounded-lg border border-border bg-surface-2 p-4">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0 flex-1">
						<div className="flex items-center gap-2">
							<span className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
								本机实例身份
							</span>
							<span className="rounded-full border border-status-green/40 bg-status-green/15 px-2 py-0.5 text-[11px] font-medium text-status-green">
								协议 v{overview.peerProtocolVersion}
							</span>
							{overview.isUsingDefaultHomeStorageRoot === false ? (
								<span className="rounded-full border border-status-purple/40 bg-status-purple/15 px-2 py-0.5 text-[11px] font-medium text-status-purple">
									独立隔离数据根
								</span>
							) : null}
						</div>

						<div className="mt-2 flex flex-wrap items-center gap-2">
							{isEditingName ? (
								<div className="flex flex-wrap items-center gap-2">
									<input
										type="text"
										value={displayNameDraft}
										maxLength={80}
										aria-label="本机实例显示名"
										onChange={(event) => setDisplayNameDraft(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Enter") void handleSaveDisplayName();
											if (event.key === "Escape") {
												setIsEditingName(false);
												setNameError(null);
											}
										}}
										className="h-7 w-56 rounded-md border border-border-focus bg-surface-1 px-2 text-sm text-text-primary focus:outline-none"
									/>
									<Button
										size="sm"
										variant="primary"
										disabled={isSavingName}
										onClick={() => void handleSaveDisplayName()}
									>
										{isSavingName ? <Spinner size={12} /> : "保存"}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										disabled={isSavingName}
										onClick={() => {
											setIsEditingName(false);
											setNameError(null);
											setDisplayNameDraft(overview.identity.displayName);
										}}
									>
										取消
									</Button>
								</div>
							) : (
								<>
									<h3 className="text-base font-semibold text-text-primary">
										{overview.identity.displayName}
									</h3>
									<Button
										size="xs"
										variant="ghost"
										icon={<Edit3 size={12} />}
										onClick={() => {
											setDisplayNameDraft(overview.identity.displayName);
											setIsEditingName(true);
											setNameError(null);
										}}
									>
										重命名
									</Button>
								</>
							)}
						</div>
						{nameError ? <p className="mt-1 text-xs text-status-red">{nameError}</p> : null}

						<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-text-secondary">
							<span className="inline-flex items-center gap-1.5">
								<span>持久实例 ID：</span>
								<code className="rounded bg-surface-1 px-1.5 py-0.5 font-mono text-text-primary">
									{overview.identity.persistentKanbanInstanceId}
								</code>
								<Tooltip content={copiedKey === "instanceId" ? "已复制" : "复制本机持久实例 ID"}>
									<Button
										size="xs"
										variant="ghost"
										icon={
											copiedKey === "instanceId" ? (
												<Check size={11} className="text-status-green" />
											) : (
												<Copy size={11} />
											)
										}
										aria-label="复制本机持久实例 ID"
										onClick={() =>
											void handleCopy("instanceId", overview.identity.persistentKanbanInstanceId)
										}
									/>
								</Tooltip>
							</span>
							{overview.runtimeMainPort ? (
								<span className="inline-flex items-center gap-1 font-mono text-text-secondary">
									主控制面：{overview.runtimeMainHost ?? "127.0.0.1"}:{overview.runtimeMainPort}
								</span>
							) : null}
							<span>版本：{overview.kanbanRuntimeCodeVersion}</span>
						</div>
					</div>
					<div className="flex shrink-0 flex-wrap gap-2">
						<Button
							size="sm"
							variant="default"
							onClick={(event) => {
								event.currentTarget.focus({ preventScroll: true });
								onOpenPairingWizard("issue");
							}}
						>
							签发配对码（让别人连我）
						</Button>
						<Button
							size="sm"
							variant="primary"
							onClick={(event) => {
								event.currentTarget.focus({ preventScroll: true });
								onOpenPairingWizard("pair");
							}}
						>
							连接其他设备
						</Button>
					</div>
				</div>

				{copyError ? (
					<p className="mt-2 text-xs text-status-red" role="alert">
						{copyError}
					</p>
				) : null}
				{overview.storageDirectoryPath ? (
					<div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-2.5 text-[11px] text-text-secondary">
						<HardDrive size={12} className="shrink-0 text-text-tertiary" />
						<span className="shrink-0">
							{overview.isUsingDefaultHomeStorageRoot === false ? "隔离数据目录：" : "默认 HOME 数据目录："}
						</span>
						<code className="min-w-0 break-all font-mono text-text-tertiary">
							{overview.storageDirectoryPath}
						</code>
						<span className="text-text-tertiary">
							（同机运行多实例若共享数据目录会复用同一身份，请避免对端入口端口冲突）
						</span>
					</div>
				) : null}
			</section>

			{/* 2. 明确区分：本机监听状态（事实） vs 对端实际可达性说明与实证 */}
			<div className="grid grid-cols-1 gap-3 md:grid-cols-2">
				<section className="rounded-lg border border-border bg-surface-2 p-4">
					<div className="flex items-center justify-between gap-2">
						<span className="flex items-center gap-1.5 text-xs font-semibold text-text-primary">
							<Radio size={14} className={activeListener ? "text-status-green" : "text-text-tertiary"} />
							本机监听状态（进程事实）
						</span>
						{activeListener ? (
							<span className="rounded-full bg-status-green/15 px-2 py-0.5 text-[11px] font-medium text-status-green">
								正在监听
							</span>
						) : configuredListener ? (
							<span className="rounded-full bg-status-red/15 px-2 py-0.5 text-[11px] font-medium text-status-red">
								监听失败 / 重试中
							</span>
						) : (
							<span className="rounded-full bg-surface-3 px-2 py-0.5 text-[11px] font-medium text-text-secondary">
								未开启入口
							</span>
						)}
					</div>

					<div className="mt-3 space-y-2 text-xs">
						<div className="flex items-center justify-between gap-2">
							<span className="text-text-secondary">实际监听地址</span>
							<span className="font-mono text-text-primary">
								{activeListener ? `${activeListener.host}:${activeListener.port}` : "未监听"}
							</span>
						</div>
						<div className="flex items-center justify-between gap-2">
							<span className="text-text-secondary">传输加密</span>
							<span className="inline-flex items-center gap-1 text-text-primary">
								{activeListener ? (
									isTlsActive ? (
										<>
											<Lock size={12} className="text-status-green" />
											<span>
												{activeListener.tls?.mode === "self_signed"
													? "端到端 TLS（自签固定指纹）"
													: "端到端 TLS（自定义证书）"}
											</span>
										</>
									) : (
										<>
											<Unlock size={12} className="text-status-orange" />
											<span>明文 HTTP</span>
										</>
									)
								) : (
									<span className="text-text-tertiary">—</span>
								)}
							</span>
						</div>
						{suggestedLocalUrl ? (
							<div className="flex items-center justify-between gap-2">
								<span className="text-text-secondary">建议参考 URL</span>
								<div className="flex items-center gap-1">
									<code className="rounded bg-surface-1 px-1.5 py-0.5 font-mono text-[11px] text-text-primary">
										{suggestedLocalUrl}
									</code>
									<Button
										size="xs"
										variant="ghost"
										icon={
											copiedKey === "localUrl" ? (
												<Check size={11} className="text-status-green" />
											) : (
												<Copy size={11} />
											)
										}
										aria-label="复制参考入口 URL"
										onClick={() => void handleCopy("localUrl", suggestedLocalUrl)}
									/>
								</div>
							</div>
						) : null}
						{effectiveFingerprint ? (
							<div className="rounded-md border border-border bg-surface-1 p-2">
								<div className="flex items-center justify-between gap-2">
									<span className="text-[11px] text-text-secondary">TLS 证书 SHA-256 指纹</span>
									<div className="flex items-center gap-1">
										<Button size="xs" variant="ghost" onClick={() => setShowFullFingerprint((prev) => !prev)}>
											{showFullFingerprint ? "收起" : "展开"}
										</Button>
										<Tooltip content={copiedKey === "tlsFp" ? "已复制" : "复制 TLS 证书指纹"}>
											<Button
												size="xs"
												variant="ghost"
												icon={
													copiedKey === "tlsFp" ? (
														<Check size={11} className="text-status-green" />
													) : (
														<Copy size={11} />
													)
												}
												aria-label="复制 TLS 证书指纹"
												onClick={() => void handleCopy("tlsFp", effectiveFingerprint)}
											/>
										</Tooltip>
									</div>
								</div>
								<code className="mt-1 block break-all font-mono text-[11px] text-text-primary">
									{showFullFingerprint
										? formatTlsFingerprintColonSeparated(effectiveFingerprint)
										: formatTlsFingerprintShort(effectiveFingerprint)}
								</code>
							</div>
						) : null}

						{lastFailure ? (
							<div
								role="alert"
								data-testid="ingress-listener-failure-alert"
								className="rounded-md border border-status-red/40 bg-status-red/10 p-2.5 text-xs text-text-primary"
							>
								<div className="flex items-center gap-1.5 font-semibold text-status-red">
									<AlertTriangle size={13} />
									<span>对端入口监听失败</span>
								</div>
								<p className="mt-1 break-all font-mono text-[11px] text-text-primary">{lastFailure.message}</p>
								<p className="mt-1 text-[11px] text-text-secondary">
									发生于 {formatPeerTimestampExactZh(lastFailure.occurredAtEpochMs)}
									{lastFailure.nextRetryAtEpochMs
										? ` · 将于 ${new Date(lastFailure.nextRetryAtEpochMs).toLocaleTimeString()} 自动重试`
										: ""}
								</p>
							</div>
						) : null}
					</div>
				</section>

				<section className="rounded-lg border border-border bg-surface-2 p-4">
					<div className="flex items-center justify-between gap-2">
						<span className="flex items-center gap-1.5 text-xs font-semibold text-text-primary">
							<ShieldCheck size={14} className="text-status-blue" />
							对端实际可达性（需区分于本机监听）
						</span>
						<span
							className={cn(
								"rounded-full px-2 py-0.5 text-[11px] font-medium",
								totalIncomingCount > 0
									? "bg-status-green/15 text-status-green"
									: "bg-surface-3 text-text-secondary",
							)}
						>
							{totalIncomingCount > 0 ? `已有 ${totalIncomingCount} 条活跃来访` : "暂无活跃来访"}
						</span>
					</div>

					<p className="mt-2 text-xs leading-relaxed text-text-secondary">
						「本机正在监听」仅代表 Kanban 进程已在本地端口就绪，<strong>不等于其他设备一定能连上</strong>
						（仍取决于网络路由、Tailscale
						状态、防火墙或中转隧道）。下方实时来访计数与另一端「已配对设备」中的探测结果才是对端真实可达的证据。
					</p>

					{isListeningLoopbackOnly ? (
						<div className="mt-2.5 rounded-md border border-status-blue/30 bg-status-blue/10 px-2.5 py-2 text-[11px] text-text-primary">
							当前绑定在回环地址 <code className="font-mono">{activeListener?.host}</code>
							：仅本机进程可直连，适合搭配 SSH / frp / ZoroCloud 中转隧道暴露给远端设备。
						</div>
					) : null}

					<div
						className="mt-3 grid grid-cols-3 gap-2 text-center"
						data-testid="active-incoming-connections-summary"
					>
						<div className="rounded-md border border-border bg-surface-1 px-2 py-2">
							<div className="text-base font-semibold tabular-nums text-text-primary">
								{activeIncoming.stateStreamCount}
							</div>
							<div className="text-[11px] text-text-secondary">状态流 WS</div>
						</div>
						<div className="rounded-md border border-border bg-surface-1 px-2 py-2">
							<div className="text-base font-semibold tabular-nums text-text-primary">
								{activeIncoming.terminalCount}
							</div>
							<div className="text-[11px] text-text-secondary">任务终端</div>
						</div>
						<div className="rounded-md border border-border bg-surface-1 px-2 py-2">
							<div className="text-base font-semibold tabular-nums text-text-primary">
								{activeIncoming.materialStreamCount}
							</div>
							<div className="text-[11px] text-text-secondary">二进制材料流</div>
						</div>
					</div>
				</section>
			</div>

			{/* 明文风险告警 */}
			{overview.warnings.length > 0 ? (
				<div
					role="alert"
					className="flex items-start gap-2.5 rounded-lg border border-status-orange/45 bg-status-orange/10 p-3 text-xs text-text-primary"
				>
					<ShieldAlert size={16} className="mt-0.5 shrink-0 text-status-orange" />
					<div className="space-y-1">
						<div className="font-semibold text-status-orange">安全提醒</div>
						{overview.warnings.map((warning) => (
							<p key={warning} className="leading-relaxed text-text-primary">
								{warning}
							</p>
						))}
					</div>
				</div>
			) : null}

			{/* 3. 对端入口配置表单 */}
			<section className="rounded-lg border border-border bg-surface-2 p-4">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h4 className="text-sm font-semibold text-text-primary">对端入口监听配置</h4>
						<p className="mt-0.5 text-xs text-text-secondary">
							修改后立即热生效，无需重启 Kanban 运行时；若关闭入口将断开当前所有外部来访连接。
						</p>
					</div>
					<label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-text-primary">
						<input
							type="checkbox"
							checked={ingressEnabledDraft}
							onChange={(event) => {
								setIngressEnabledDraft(event.target.checked);
								setIsIngressDraftDirty(true);
								setIngressSaveError(null);
								setIngressSaveNotice(null);
							}}
							className="h-4 w-4 accent-accent"
						/>
						<span>启用对端入口监听</span>
					</label>
				</div>

				{ingressEnabledDraft ? (
					<div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
						<label className="flex flex-col gap-1 text-xs">
							<span className="text-text-secondary">监听地址（Host）</span>
							<input
								type="text"
								value={hostDraft}
								onChange={(event) => {
									setHostDraft(event.target.value);
									setIsIngressDraftDirty(true);
								}}
								placeholder="127.0.0.1 或 Tailscale IP"
								className="h-8 rounded-md border border-border-bright bg-surface-1 px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
							/>
							<div className="flex flex-wrap gap-1.5 pt-0.5">
								<button
									type="button"
									className="cursor-pointer rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-secondary hover:text-text-primary"
									onClick={() => {
										setHostDraft("127.0.0.1");
										setIsIngressDraftDirty(true);
									}}
								>
									127.0.0.1（隧道）
								</button>
								<button
									type="button"
									className="cursor-pointer rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-secondary hover:text-text-primary"
									onClick={() => {
										setHostDraft("0.0.0.0");
										setIsIngressDraftDirty(true);
									}}
								>
									0.0.0.0（全网卡）
								</button>
							</div>
						</label>

						<label className="flex flex-col gap-1 text-xs">
							<span className="text-text-secondary">端口（Port）</span>
							<input
								type="number"
								min={1}
								max={65535}
								value={portDraft}
								onChange={(event) => {
									setPortDraft(event.target.value);
									setIsIngressDraftDirty(true);
								}}
								className="h-8 rounded-md border border-border-bright bg-surface-1 px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
							/>
							<span className="text-[10px] text-text-tertiary">建议独立端口，如 3611</span>
						</label>

						<div className="flex flex-col gap-1 text-xs">
							<label htmlFor="local-ingress-tls-mode-select" className="text-text-secondary">
								端到端 TLS 模式
							</label>
							<NativeSelect
								id="local-ingress-tls-mode-select"
								size="md"
								fill
								value={tlsModeDraft}
								onChange={(event) => {
									setTlsModeDraft(event.target.value as TlsModeDraft);
									setIsIngressDraftDirty(true);
									setIsTlsDraftModified(true);
								}}
							>
								<option value="self_signed">自签证书（推荐 · 固定指纹）</option>
								<option value="none">关闭 TLS（仅限加密内网/隧道）</option>
								<option value="custom_files">自定义证书文件</option>
							</NativeSelect>
							<span className="text-[10px] text-text-tertiary">
								经中转 VPS / 跨网络传输时强烈推荐自签固定指纹
							</span>
						</div>

						{tlsModeDraft === "custom_files" ? (
							<>
								<label className="flex flex-col gap-1 text-xs sm:col-span-3">
									<span className="text-text-secondary">证书文件路径（PEM）</span>
									<input
										type="text"
										value={customCertPathDraft}
										onChange={(event) => {
											setCustomCertPathDraft(event.target.value);
											setIsIngressDraftDirty(true);
											setIsTlsDraftModified(true);
										}}
										placeholder="/path/to/fullchain.pem"
										className="h-8 rounded-md border border-border-bright bg-surface-1 px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
									/>
								</label>
								<label className="flex flex-col gap-1 text-xs sm:col-span-3">
									<span className="text-text-secondary">私钥文件路径（PEM）</span>
									<input
										type="text"
										value={customKeyPathDraft}
										onChange={(event) => {
											setCustomKeyPathDraft(event.target.value);
											setIsIngressDraftDirty(true);
											setIsTlsDraftModified(true);
										}}
										placeholder="/path/to/privkey.pem"
										className="h-8 rounded-md border border-border-bright bg-surface-1 px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
									/>
								</label>
							</>
						) : null}
					</div>
				) : (
					<p className="mt-2.5 text-xs text-text-secondary">
						关闭后本机将停止监听对端入口，不再接受其他设备的入站连接（本机仍可作为来访方连接其他已配对设备）。
					</p>
				)}

				{ingressSaveError ? (
					<p className="mt-2.5 text-xs text-status-red" role="alert">
						{ingressSaveError}
					</p>
				) : null}
				{ingressSaveNotice ? (
					<p className="mt-2.5 text-xs text-status-green" role="status">
						{ingressSaveNotice}
					</p>
				) : null}

				<div className="mt-3 flex justify-end">
					<Button
						size="sm"
						variant="primary"
						disabled={isSavingIngress}
						onClick={() => void handleSaveIngressConfig()}
					>
						{isSavingIngress ? <Spinner size={12} /> : null}
						<span>保存入口配置</span>
					</Button>
				</div>
			</section>

			{/* 4. 折叠高级区：自签 TLS 证书轮换 */}
			{configuredListener?.tls?.mode === "self_signed" ? (
				<section className="rounded-lg border border-border bg-surface-2 p-3">
					<button
						type="button"
						className="flex w-full cursor-pointer items-center justify-between text-left text-xs font-semibold text-text-primary"
						onClick={() => setShowAdvancedTlsSection((prev) => !prev)}
					>
						<span className="flex items-center gap-1.5">
							{showAdvancedTlsSection ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
							高级 TLS 维护：轮换自签证书
						</span>
						<span className="text-[11px] font-normal text-text-tertiary">仅证书泄露或过期时使用</span>
					</button>

					{showAdvancedTlsSection ? (
						<div className="mt-3 space-y-2.5 border-t border-border pt-3 text-xs text-text-secondary">
							<p>
								轮换后会生成新的自签 X.509
								证书并立即热重建本机对端入口监听。所有已固定旧证书指纹的来访设备将因指纹校验保护而阻断连接，需在对方「编辑端点与
								TLS」中更新新指纹或重新配对。
							</p>
							{rotatedFingerprintBanner ? (
								<div className="rounded-md border border-status-green/40 bg-status-green/10 p-2.5 text-text-primary">
									<div className="flex items-center justify-between gap-2">
										<span className="font-semibold text-status-green">已生成新证书指纹</span>
										<Button
											size="xs"
											variant="default"
											icon={
												copiedKey === "rotatedFp" ? (
													<Check size={11} className="text-status-green" />
												) : (
													<Copy size={11} />
												)
											}
											onClick={() => void handleCopy("rotatedFp", rotatedFingerprintBanner)}
										>
											{copiedKey === "rotatedFp" ? "已复制新指纹" : "复制新指纹"}
										</Button>
									</div>
									<code className="mt-1 block break-all font-mono text-[11px]">
										{rotatedFingerprintBanner}
									</code>
								</div>
							) : null}
							{rotateTlsError ? <p className="text-status-red">{rotateTlsError}</p> : null}
							<div>
								<Button
									size="sm"
									variant="danger"
									icon={<RefreshCw size={13} />}
									onClick={() => setIsRotateConfirmOpen(true)}
								>
									轮换自签 TLS 证书
								</Button>
							</div>
						</div>
					) : null}
				</section>
			) : null}

			<AlertDialog open={isRotateConfirmOpen} onOpenChange={setIsRotateConfirmOpen}>
				<AlertDialogHeader>
					<AlertDialogTitle>确认轮换本机自签 TLS 证书？</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						轮换将立即生成新的自签证书并重启本机对端入口监听。所有已固定旧指纹的来访设备会被安全阻断，直到你在这些设备上更新新证书指纹或重新配对。
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button size="sm" variant="default" disabled={isRotatingTls}>
							取消
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							size="sm"
							variant="danger"
							disabled={isRotatingTls}
							onClick={(event) => {
								event.preventDefault();
								void handleConfirmRotateTls();
							}}
						>
							{isRotatingTls ? <Spinner size={12} /> : null}
							<span>确认轮换证书</span>
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</div>
	);
}
