import {
	AlertTriangle,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	KeyRound,
	Plus,
	RefreshCw,
	ShieldAlert,
	ShieldOff,
} from "lucide-react";
import { useMemo, useState } from "react";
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
import {
	revokeIssuedPeerAccessGrant,
	setIssuedPeerAccessGrantPermissionLevel,
	updateLocalInstancePeerAccessSettings,
} from "@/runtime/peer-kanban-instance-admin-query";
import {
	describeIngressAccessLogEvent,
	formatDeclaredForwardedActorSummary,
	formatPeerTimestampExactZh,
	formatPeerTimestampRelativeZh,
	type IssuedPeerAccessGrantSummary,
	isPeerPermissionLevelUpgrade,
	type LocalInstancePeerAccessOverview,
	type PairedPeerLiveStatus,
	PEER_INSTANCE_PERMISSION_LEVEL_ORDER,
	PEER_PERMISSION_LEVEL_METADATA,
	type PeerIngressAccessLogEntry,
	type PeerInstancePermissionLevel,
} from "@/utils/peer-kanban-instance-access-presentation";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

interface IssuedGrantsAndAccessLogPanelProps {
	overview: LocalInstancePeerAccessOverview;
	grants: IssuedPeerAccessGrantSummary[];
	latestAccessAtEpochMsByGrantId: Record<string, number>;
	peers: PairedPeerLiveStatus[];
	accessLogEntries: PeerIngressAccessLogEntry[];
	isAccessLogLoading: boolean;
	accessLogErrorMessage: string | null;
	accessLogGrantIdFilter: string | null;
	onChangeAccessLogGrantIdFilter: (grantId: string | null) => void;
	onRefreshAccessLog: () => Promise<void>;
	onOverviewUpdated: (overview: LocalInstancePeerAccessOverview) => void;
	onRefreshAll: () => Promise<void>;
	onOpenPairingWizard: (role: "issue" | "pair") => void;
}

function readErrorMessage(error: unknown): string {
	return error instanceof Error && error.message.trim() ? error.message : String(error);
}

export function IssuedGrantsAndAccessLogPanel({
	overview,
	grants,
	latestAccessAtEpochMsByGrantId,
	peers,
	accessLogEntries,
	isAccessLogLoading,
	accessLogErrorMessage,
	accessLogGrantIdFilter,
	onChangeAccessLogGrantIdFilter,
	onRefreshAccessLog,
	onOverviewUpdated,
	onRefreshAll,
	onOpenPairingWizard,
}: IssuedGrantsAndAccessLogPanelProps): React.ReactElement {
	const [showRevokedGrants, setShowRevokedGrants] = useState(false);
	const [showPermissionMatrix, setShowPermissionMatrix] = useState(false);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [copyError, setCopyError] = useState<string | null>(null);

	const [isUpdatingPolicySwitch, setIsUpdatingPolicySwitch] = useState<
		"accepts" | "releases" | "file_transfers" | "delegations" | null
	>(null);
	const [policySwitchError, setPolicySwitchError] = useState<string | null>(null);

	const [pendingPermissionChange, setPendingPermissionChange] = useState<{
		grant: IssuedPeerAccessGrantSummary;
		targetLevel: PeerInstancePermissionLevel;
	} | null>(null);
	const [actAsUserRiskAcknowledged, setActAsUserRiskAcknowledged] = useState(false);
	const [isSavingPermissionChange, setIsSavingPermissionChange] = useState(false);
	const [permissionChangeError, setPermissionChangeError] = useState<string | null>(null);

	const [grantPendingRevoke, setGrantPendingRevoke] = useState<IssuedPeerAccessGrantSummary | null>(null);
	const [isRevokingGrant, setIsRevokingGrant] = useState(false);
	const [revokeError, setRevokeError] = useState<string | null>(null);
	const [revokeWarningsBanner, setRevokeWarningsBanner] = useState<string[]>([]);

	const activeConnectionsByGrantId = overview.activeIncomingConnections?.byGrantId ?? {};

	const visibleGrants = useMemo(
		() => grants.filter((grant) => showRevokedGrants || grant.revokedAtEpochMs === null),
		[grants, showRevokedGrants],
	);
	const revokedGrantCount = useMemo(() => grants.filter((grant) => grant.revokedAtEpochMs !== null).length, [grants]);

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

	const handleTogglePolicySwitch = async (
		field: "accepts" | "releases" | "file_transfers" | "delegations",
		nextValue: boolean,
	) => {
		setIsUpdatingPolicySwitch(field);
		setPolicySwitchError(null);
		try {
			const updated = await updateLocalInstancePeerAccessSettings(
				field === "delegations"
					? { acceptsDelegations: nextValue }
					: field === "accepts"
						? { acceptsNewTasksFromPeerInstances: nextValue }
						: field === "releases"
							? { releasesTasksToPeerInstances: nextValue }
							: { acceptsPeerFileTransfers: nextValue },
			);
			onOverviewUpdated(updated);
		} catch (error) {
			setPolicySwitchError(readErrorMessage(error));
		} finally {
			setIsUpdatingPolicySwitch(null);
		}
	};

	const handleConfirmPermissionChange = async () => {
		if (!pendingPermissionChange) return;
		setIsSavingPermissionChange(true);
		setPermissionChangeError(null);
		try {
			await setIssuedPeerAccessGrantPermissionLevel({
				grantId: pendingPermissionChange.grant.grantId,
				permissionLevel: pendingPermissionChange.targetLevel,
			});
			setPendingPermissionChange(null);
			setActAsUserRiskAcknowledged(false);
			await onRefreshAll();
		} catch (error) {
			setPermissionChangeError(readErrorMessage(error));
		} finally {
			setIsSavingPermissionChange(false);
		}
	};

	const handleConfirmRevokeGrant = async () => {
		if (!grantPendingRevoke) return;
		setIsRevokingGrant(true);
		setRevokeError(null);
		try {
			const result = await revokeIssuedPeerAccessGrant(grantPendingRevoke.grantId);
			setGrantPendingRevoke(null);
			if (result.warnings && result.warnings.length > 0) {
				setRevokeWarningsBanner(result.warnings);
			}
			await onRefreshAll();
		} catch (error) {
			setRevokeError(readErrorMessage(error));
		} finally {
			setIsRevokingGrant(false);
		}
	};

	const isUpgradingToActAsUser =
		pendingPermissionChange !== null &&
		pendingPermissionChange.targetLevel === "act_as_user" &&
		isPeerPermissionLevelUpgrade(pendingPermissionChange.grant.permissionLevel, pendingPermissionChange.targetLevel);

	const grantPendingRevokeActiveConnections = grantPendingRevoke
		? (activeConnectionsByGrantId[grantPendingRevoke.grantId] ?? {
				stateStreamCount: 0,
				terminalCount: 0,
				materialStreamCount: 0,
			})
		: null;

	return (
		<div className="flex flex-col gap-4">
			{/* 1. 顶置独立「本机实例级开关」卡片（严格区分于单条 Grant） */}
			<section
				data-testid="instance-level-peer-policy-switches"
				className="rounded-lg border border-border bg-surface-2 p-4"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h4 className="text-sm font-semibold text-text-primary">本机实例级任务与文件接收开关</h4>
						<p className="mt-0.5 text-xs text-text-secondary">
							以下开关属于<strong>本机实例全局策略</strong>（对全部已授权来访设备统一生效），并非单条 Grant
							的属性。
						</p>
					</div>
				</div>

				<div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
					<label className="flex cursor-pointer items-start justify-between gap-3 rounded-md border border-border bg-surface-1 p-3">
						<div className="min-w-0">
							<div className="text-xs font-semibold text-text-primary">允许已授权设备委派 Claude</div>
							<p className="mt-0.5 text-[11px] leading-relaxed text-text-secondary">
								在本机运行 Claude。文件和命令由原任务设备管理，不新建任务。
							</p>
						</div>
						<input
							type="checkbox"
							aria-label="允许已授权设备委派 Claude"
							checked={overview.settings.acceptsDelegations ?? false}
							disabled={isUpdatingPolicySwitch !== null}
							onChange={(event) => void handleTogglePolicySwitch("delegations", event.target.checked)}
							className="h-4 w-4 accent-accent"
						/>
					</label>
					<label className="flex cursor-pointer items-start justify-between gap-3 rounded-md border border-border bg-surface-1 p-3">
						<div className="min-w-0">
							<div className="text-xs font-semibold text-text-primary">允许其他设备在本机新建任务</div>
							<p className="mt-0.5 text-[11px] leading-relaxed text-text-secondary">
								<code className="font-mono">acceptsNewTasksFromPeerInstances</code> · 关闭时即使对方持有{" "}
								<code className="font-mono">operate</code> / <code className="font-mono">act_as_user</code>
								，也会拒绝跨设备建卡。
							</p>
						</div>
						<div className="flex shrink-0 items-center gap-1.5 pt-0.5">
							{isUpdatingPolicySwitch === "accepts" ? <Spinner size={12} /> : null}
							<input
								type="checkbox"
								aria-label="允许其他设备在本机新建任务"
								checked={overview.settings.acceptsNewTasksFromPeerInstances}
								disabled={isUpdatingPolicySwitch !== null}
								onChange={(event) => void handleTogglePolicySwitch("accepts", event.target.checked)}
								className="h-4 w-4 accent-accent"
							/>
						</div>
					</label>

					<label className="flex cursor-pointer items-start justify-between gap-3 rounded-md border border-border bg-surface-1 p-3">
						<div className="min-w-0">
							<div className="text-xs font-semibold text-text-primary">允许其他设备从本机认领迁出任务</div>
							<p className="mt-0.5 text-[11px] leading-relaxed text-text-secondary">
								<code className="font-mono">releasesTasksToPeerInstances</code> ·
								关闭时拒绝新的跨实例认领请求（已受理的迁出不受影响）。
							</p>
						</div>
						<div className="flex shrink-0 items-center gap-1.5 pt-0.5">
							{isUpdatingPolicySwitch === "releases" ? <Spinner size={12} /> : null}
							<input
								type="checkbox"
								aria-label="允许其他设备从本机认领迁出任务"
								checked={overview.settings.releasesTasksToPeerInstances}
								disabled={isUpdatingPolicySwitch !== null}
								onChange={(event) => void handleTogglePolicySwitch("releases", event.target.checked)}
								className="h-4 w-4 accent-accent"
							/>
						</div>
					</label>

					<label className="flex cursor-pointer items-start justify-between gap-3 rounded-md border border-border bg-surface-1 p-3">
						<div className="min-w-0">
							<div className="text-xs font-semibold text-text-primary">允许其他设备向本机推送文件</div>
							<p className="mt-0.5 text-[11px] leading-relaxed text-text-secondary">
								<code className="font-mono">acceptsPeerFileTransfers</code> · 仅落入受管只读隔离
								Inbox（绝不直写任务工作树）；关闭时仍允许 read 档拉取已发布 Outbox。
							</p>
						</div>
						<div className="flex shrink-0 items-center gap-1.5 pt-0.5">
							{isUpdatingPolicySwitch === "file_transfers" ? <Spinner size={12} /> : null}
							<input
								type="checkbox"
								aria-label="允许其他设备向本机推送文件"
								checked={overview.settings.acceptsPeerFileTransfers}
								disabled={isUpdatingPolicySwitch !== null}
								onChange={(event) => void handleTogglePolicySwitch("file_transfers", event.target.checked)}
								className="h-4 w-4 accent-accent"
							/>
						</div>
					</label>
				</div>

				{policySwitchError ? (
					<p className="mt-2 text-xs text-status-red" role="alert">
						{policySwitchError}
					</p>
				) : null}
				{copyError ? (
					<p className="mt-2 text-xs text-status-red" role="alert">
						{copyError}
					</p>
				) : null}
			</section>

			{/* 撤权后未确认迁移的醒目提醒 */}
			{revokeWarningsBanner.length > 0 ? (
				<div
					role="alert"
					data-testid="grant-revoke-warnings-banner"
					className="flex items-start justify-between gap-3 rounded-lg border border-status-orange/45 bg-status-orange/10 p-3 text-xs text-text-primary"
				>
					<div className="flex items-start gap-2">
						<AlertTriangle size={15} className="mt-0.5 shrink-0 text-status-orange" />
						<div className="space-y-1">
							<div className="font-semibold text-status-orange">授权已撤销 · 请留意未确认激活的迁出任务</div>
							{revokeWarningsBanner.map((warning) => (
								<p key={warning} className="leading-relaxed">
									{warning}
								</p>
							))}
						</div>
					</div>
					<Button size="xs" variant="ghost" onClick={() => setRevokeWarningsBanner([])}>
						知道了
					</Button>
				</div>
			) : null}

			{/* 2. 已签发授权（Grants）列表 */}
			<section className="rounded-lg border border-border bg-surface-2 p-4">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h4 className="text-sm font-semibold text-text-primary">本机签发的访问授权（Grants）</h4>
						<p className="mt-0.5 text-xs text-text-secondary">
							控制<strong>其他设备访问本机</strong>的权限档位；授权是单向的，撤销只影响对应设备访问本机。
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						{revokedGrantCount > 0 ? (
							<label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-secondary">
								<input
									type="checkbox"
									checked={showRevokedGrants}
									onChange={(event) => setShowRevokedGrants(event.target.checked)}
									className="h-3.5 w-3.5 accent-accent"
								/>
								<span>显示已撤销 ({revokedGrantCount})</span>
							</label>
						) : null}
						<Button
							size="sm"
							variant="primary"
							icon={<Plus size={14} />}
							onClick={(event) => {
								event.currentTarget.focus({ preventScroll: true });
								onOpenPairingWizard("issue");
							}}
						>
							签发一次性配对码
						</Button>
					</div>
				</div>

				{/* 只读三档权限能力与风险参考矩阵（Decision 3c） */}
				<div className="mt-3 rounded-md border border-border bg-surface-1 px-3 py-2">
					<button
						type="button"
						className="flex w-full cursor-pointer items-center justify-between text-left text-xs font-medium text-text-secondary hover:text-text-primary"
						onClick={() => setShowPermissionMatrix((prev) => !prev)}
					>
						<span className="flex items-center gap-1.5">
							{showPermissionMatrix ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
							权限档位能力与风险参考（只读说明）
						</span>
						<span className="text-[11px] text-text-tertiary">read / operate / act_as_user</span>
					</button>
					{showPermissionMatrix ? (
						<div className="mt-2.5 grid grid-cols-1 gap-2 border-t border-border pt-2.5 md:grid-cols-3">
							{PEER_INSTANCE_PERMISSION_LEVEL_ORDER.map((level) => {
								const meta = PEER_PERMISSION_LEVEL_METADATA[level];
								return (
									<div key={level} className="rounded-md border border-border bg-surface-2 p-2.5 text-xs">
										<div className="flex items-center justify-between gap-1">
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
										</div>
										<p className="mt-1 text-[11px] leading-relaxed text-text-secondary">{meta.summary}</p>
										<p className="mt-1.5 text-[10px] text-status-blue">{meta.scenarioTag}</p>
									</div>
								);
							})}
						</div>
					) : null}
				</div>

				{visibleGrants.length === 0 ? (
					<div className="mt-3 flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border-bright bg-surface-1/60 px-6 py-8 text-center">
						<KeyRound size={24} className="text-text-tertiary" />
						<p className="text-sm font-medium text-text-primary">暂无生效的访问授权</p>
						<p className="max-w-md text-xs text-text-secondary">
							需要让其他设备访问本机看板时，点击「签发一次性配对码」生成专属授权并限定权限档位。
						</p>
					</div>
				) : (
					<div className="mt-3 space-y-2.5">
						{visibleGrants.map((grant) => {
							const isRevoked = grant.revokedAtEpochMs !== null;
							const activeConn = activeConnectionsByGrantId[grant.grantId];
							const activeConnTotal = activeConn
								? activeConn.stateStreamCount + activeConn.terminalCount + activeConn.materialStreamCount
								: 0;
							const latestAccessAtEpochMs = latestAccessAtEpochMsByGrantId[grant.grantId] ?? null;
							const reciprocalPeer = grant.boundAccessorPersistentKanbanInstanceId
								? peers.find(
										(item) =>
											item.peer.persistentKanbanInstanceId === grant.boundAccessorPersistentKanbanInstanceId,
									)
								: null;

							return (
								<div
									key={grant.grantId}
									data-testid={`issued-grant-card-${grant.grantId}`}
									className={cn(
										"rounded-md border p-3 text-xs",
										isRevoked
											? "border-border bg-surface-1/60 opacity-70"
											: "border-border-bright bg-surface-1",
									)}
								>
									<div className="flex flex-wrap items-start justify-between gap-2">
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-2">
												<span className="text-sm font-semibold text-text-primary">
													{grant.accessorDisplayNameDeclaredAtIssue}
												</span>
												{isRevoked ? (
													<span className="rounded-full bg-status-red/15 px-2 py-0.5 text-[11px] font-medium text-status-red">
														已撤销
													</span>
												) : grant.boundAccessorPersistentKanbanInstanceId ? (
													<span className="rounded-full bg-status-green/15 px-2 py-0.5 text-[11px] font-medium text-status-green">
														已绑定
													</span>
												) : (
													<span className="rounded-full bg-status-orange/15 px-2 py-0.5 text-[11px] font-medium text-status-orange">
														待首次握手绑定
													</span>
												)}
												{activeConn && activeConnTotal > 0 ? (
													<span
														data-testid={`grant-active-connections-${grant.grantId}`}
														className="rounded-full bg-status-blue/15 px-2 py-0.5 text-[11px] font-medium text-status-blue"
													>
														活跃连接：状态流 {activeConn.stateStreamCount} · 终端{" "}
														{activeConn.terminalCount} · 材料流 {activeConn.materialStreamCount}
													</span>
												) : null}
											</div>

											<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-secondary">
												<span className="inline-flex items-center gap-1">
													Grant ID：
													<code className="font-mono text-text-primary">{grant.grantId}</code>
													<button
														type="button"
														aria-label={`复制 Grant ID ${grant.grantId}`}
														className="cursor-pointer text-text-tertiary hover:text-text-primary"
														onClick={() => void handleCopy(`grant-${grant.grantId}`, grant.grantId)}
													>
														{copiedKey === `grant-${grant.grantId}` ? (
															<Check size={11} className="text-status-green" />
														) : (
															<Copy size={11} />
														)}
													</button>
												</span>
												{grant.boundAccessorPersistentKanbanInstanceId ? (
													<span>
														绑定实例：
														<code className="font-mono text-text-primary">
															{grant.boundAccessorPersistentKanbanInstanceId}
														</code>
														{grant.boundAccessorDisplayName &&
														grant.boundAccessorDisplayName !== grant.accessorDisplayNameDeclaredAtIssue
															? `（对方自报：${grant.boundAccessorDisplayName}）`
															: ""}
													</span>
												) : null}
												<span>签发于 {formatPeerTimestampExactZh(grant.issuedAtEpochMs)}</span>
												{grant.revokedAtEpochMs ? (
													<span className="text-status-red">
														撤销于 {formatPeerTimestampExactZh(grant.revokedAtEpochMs)}
													</span>
												) : null}
												<span>
													最近来访：
													{latestAccessAtEpochMs != null
														? formatPeerTimestampRelativeZh(latestAccessAtEpochMs)
														: "无记录"}
												</span>
												{reciprocalPeer ? (
													<span className="text-status-blue">
														双向对照：本机访问对方{" "}
														{reciprocalPeer.grantedPermissionLevel
															? PEER_PERMISSION_LEVEL_METADATA[reciprocalPeer.grantedPermissionLevel]
																	.shortLabel
															: "未知"}
													</span>
												) : null}
											</div>
										</div>

										<div className="flex shrink-0 flex-wrap items-center gap-2">
											<NativeSelect
												size="sm"
												aria-label={`调整 ${grant.accessorDisplayNameDeclaredAtIssue} 的权限档位`}
												value={grant.permissionLevel}
												disabled={isRevoked}
												onChange={(event) => {
													const nextLevel = event.target.value as PeerInstancePermissionLevel;
													if (nextLevel === grant.permissionLevel) return;
													setPermissionChangeError(null);
													setActAsUserRiskAcknowledged(false);
													setPendingPermissionChange({ grant, targetLevel: nextLevel });
												}}
											>
												{PEER_INSTANCE_PERMISSION_LEVEL_ORDER.map((level) => (
													<option key={level} value={level}>
														{PEER_PERMISSION_LEVEL_METADATA[level].label}
													</option>
												))}
											</NativeSelect>

											<Button
												size="sm"
												variant="ghost"
												onClick={() =>
													onChangeAccessLogGrantIdFilter(
														accessLogGrantIdFilter === grant.grantId ? null : grant.grantId,
													)
												}
											>
												{accessLogGrantIdFilter === grant.grantId ? "取消筛选日志" : "看此来访日志"}
											</Button>

											{!isRevoked ? (
												<Button
													size="sm"
													variant="danger"
													icon={<ShieldOff size={13} />}
													onClick={() => {
														setRevokeError(null);
														setGrantPendingRevoke(grant);
													}}
												>
													撤销授权
												</Button>
											) : null}
										</div>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</section>

			{/* 3. 最近来访记录 */}
			<section className="rounded-lg border border-border bg-surface-2 p-4">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h4 className="text-sm font-semibold text-text-primary">最近来访记录（本机审计日志）</h4>
						<p className="mt-0.5 text-xs text-text-secondary">
							仅记录来访写操作与任务终端连接（只读查询不记）。表中「转发发起方」系对方设备自述，所属实例无法核实。
						</p>
					</div>
					<div className="flex items-center gap-2">
						<NativeSelect
							size="sm"
							aria-label="按授权筛选来访记录"
							value={accessLogGrantIdFilter ?? "__all__"}
							onChange={(event) =>
								onChangeAccessLogGrantIdFilter(event.target.value === "__all__" ? null : event.target.value)
							}
						>
							<option value="__all__">全部授权</option>
							{grants.map((grant) => (
								<option key={grant.grantId} value={grant.grantId}>
									{grant.accessorDisplayNameDeclaredAtIssue} ({grant.grantId.slice(0, 8)}…)
								</option>
							))}
						</NativeSelect>
						<Button
							size="sm"
							variant="default"
							icon={isAccessLogLoading ? <Spinner size={12} /> : <RefreshCw size={13} />}
							disabled={isAccessLogLoading}
							onClick={() => void onRefreshAccessLog()}
						>
							刷新日志
						</Button>
					</div>
				</div>

				{accessLogErrorMessage ? (
					<p className="mt-2.5 text-xs text-status-red" role="alert">
						读取来访记录失败：{accessLogErrorMessage}
					</p>
				) : null}

				{accessLogEntries.length === 0 ? (
					<p className="mt-3 rounded-md border border-dashed border-border bg-surface-1/50 px-4 py-6 text-center text-xs text-text-secondary">
						{isAccessLogLoading ? "正在读取来访记录…" : "暂无匹配的来访写操作或终端连接记录。"}
					</p>
				) : (
					<div className="mt-3 overflow-x-auto rounded-md border border-border bg-surface-1">
						<table className="w-full border-collapse text-left text-xs">
							<thead>
								<tr className="border-b border-border bg-surface-2 text-[11px] text-text-secondary">
									<th className="px-2.5 py-2 font-medium">时间</th>
									<th className="px-2.5 py-2 font-medium">来访设备 / 档位</th>
									<th className="px-2.5 py-2 font-medium">操作 / 连接</th>
									<th className="px-2.5 py-2 font-medium">目标项目 / 任务</th>
									<th className="px-2.5 py-2 font-medium">结果与对方自述</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-border">
								{accessLogEntries.map((entry, idx) => {
									const actorSummary = formatDeclaredForwardedActorSummary(
										entry.forwardedActorAsDeclaredByAccessor,
									);
									const targetParts = [
										entry.workspaceId ? `项目 ${entry.workspaceId}` : null,
										entry.taskId ? `任务 ${entry.taskId}` : null,
										entry.taskIds && entry.taskIds.length > 0 ? `批量任务 ${entry.taskIds.join(",")}` : null,
										entry.claimIds && entry.claimIds.length > 0 ? `认领 ${entry.claimIds.length} 项` : null,
									].filter(Boolean);
									return (
										<tr
											key={`${entry.recordedAtEpochMs}-${entry.grantId}-${idx}`}
											className="hover:bg-surface-2/60"
										>
											<td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px] text-text-secondary">
												{new Date(entry.recordedAtEpochMs).toLocaleString()}
											</td>
											<td className="px-2.5 py-2">
												<div className="font-medium text-text-primary">{entry.accessorDisplayName}</div>
												<div className="text-[10px] text-text-tertiary">
													{PEER_PERMISSION_LEVEL_METADATA[entry.grantedPermissionLevel].shortLabel} ·{" "}
													{entry.grantId.slice(0, 8)}
												</div>
											</td>
											<td className="px-2.5 py-2 font-mono text-[11px] text-text-primary">
												{describeIngressAccessLogEvent(entry)}
											</td>
											<td className="px-2.5 py-2 text-[11px] text-text-secondary">
												{targetParts.length > 0 ? targetParts.join(" · ") : "—"}
											</td>
											<td className="px-2.5 py-2 text-[11px]">
												{entry.outcome === "failed" ? (
													<span className="font-medium text-status-red">
														拒绝/失败{entry.failureCode ? ` (${entry.failureCode})` : ""}
													</span>
												) : entry.outcome === "succeeded" ? (
													<span className="text-status-green">成功</span>
												) : (
													<span className="text-text-secondary">已记录</span>
												)}
												{actorSummary ? (
													<div className="mt-0.5 text-[10px] text-text-tertiary">{actorSummary}</div>
												) : null}
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
			</section>

			{/* 调档二次确认 AlertDialog */}
			<AlertDialog
				open={pendingPermissionChange !== null}
				onOpenChange={(nextOpen) => {
					if (!nextOpen) {
						setPendingPermissionChange(null);
						setActAsUserRiskAcknowledged(false);
						setPermissionChangeError(null);
					}
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>
						{pendingPermissionChange &&
						isPeerPermissionLevelUpgrade(
							pendingPermissionChange.grant.permissionLevel,
							pendingPermissionChange.targetLevel,
						)
							? `确认升级「${pendingPermissionChange.grant.accessorDisplayNameDeclaredAtIssue}」的访问权限？`
							: `确认调整「${pendingPermissionChange?.grant.accessorDisplayNameDeclaredAtIssue ?? ""}」的访问权限？`}
					</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					{pendingPermissionChange ? (
						<>
							<AlertDialogDescription>
								权限档位将从{" "}
								<strong className="text-text-primary">
									{PEER_PERMISSION_LEVEL_METADATA[pendingPermissionChange.grant.permissionLevel].label}
								</strong>{" "}
								变更为{" "}
								<strong className="text-text-primary">
									{PEER_PERMISSION_LEVEL_METADATA[pendingPermissionChange.targetLevel].label}
								</strong>
								。
							</AlertDialogDescription>

							{isUpgradingToActAsUser ? (
								<div className="rounded-md border border-status-red/45 bg-status-red/10 p-3 text-xs text-text-primary">
									<div className="flex items-center gap-1.5 font-semibold text-status-red">
										<ShieldAlert size={14} />
										<span>高危权限升级警示（act_as_user）</span>
									</div>
									<p className="mt-1.5 leading-relaxed">
										{PEER_PERMISSION_LEVEL_METADATA.act_as_user.upgradeWarning}
									</p>
									<label className="mt-2.5 flex cursor-pointer items-start gap-2 font-medium">
										<input
											type="checkbox"
											checked={actAsUserRiskAcknowledged}
											onChange={(event) => setActAsUserRiskAcknowledged(event.target.checked)}
											className="mt-0.5 h-4 w-4 accent-accent"
										/>
										<span>我确认信任该设备以本人身份操作任务终端、答复提问并审批工具权限</span>
									</label>
								</div>
							) : isPeerPermissionLevelUpgrade(
									pendingPermissionChange.grant.permissionLevel,
									pendingPermissionChange.targetLevel,
								) ? (
								<p className="rounded-md border border-status-orange/40 bg-status-orange/10 p-2.5 text-xs text-text-primary">
									{PEER_PERMISSION_LEVEL_METADATA[pendingPermissionChange.targetLevel].upgradeWarning}
								</p>
							) : (
								<p className="rounded-md border border-border bg-surface-2 p-2.5 text-xs text-text-secondary">
									降档将立即生效，并自动断开该授权名下不再满足新档位的活跃长连接（例如降离{" "}
									<code className="font-mono">act_as_user</code> 会立即断开任务终端，降离{" "}
									<code className="font-mono">operate</code> 会立即中断二进制材料流）。
								</p>
							)}
						</>
					) : null}
					{permissionChangeError ? <p className="text-xs text-status-red">{permissionChangeError}</p> : null}
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button size="sm" variant="default" disabled={isSavingPermissionChange}>
							取消
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							size="sm"
							variant={isUpgradingToActAsUser ? "danger" : "primary"}
							disabled={isSavingPermissionChange || (isUpgradingToActAsUser && !actAsUserRiskAcknowledged)}
							onClick={(event) => {
								event.preventDefault();
								void handleConfirmPermissionChange();
							}}
						>
							{isSavingPermissionChange ? <Spinner size={12} /> : null}
							<span>{isUpgradingToActAsUser ? "确认升级为视同本人" : "确认调整权限"}</span>
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>

			{/* 撤销授权二次确认 AlertDialog */}
			<AlertDialog
				open={grantPendingRevoke !== null}
				onOpenChange={(nextOpen) => {
					if (!nextOpen) {
						setGrantPendingRevoke(null);
						setRevokeError(null);
					}
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>
						确认即时撤销「{grantPendingRevoke?.accessorDisplayNameDeclaredAtIssue ?? ""}」的访问授权？
					</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						撤销后立即生效且<strong>不可恢复</strong>：
					</AlertDialogDescription>
					<ul className="list-disc space-y-1 pl-4 text-xs text-text-secondary">
						<li>
							立即断开该授权名下的全部活跃连接
							{grantPendingRevokeActiveConnections
								? `（当前活跃：状态流 ${grantPendingRevokeActiveConnections.stateStreamCount} · 任务终端 ${grantPendingRevokeActiveConnections.terminalCount} · 二进制材料流 ${grantPendingRevokeActiveConnections.materialStreamCount}）`
								: ""}
							。
						</li>
						<li>自动中止该授权名下尚未 commit 的跨机任务迁出（并解除原任务围栏）。</li>
						<li>如需日后恢复访问，必须重新签发新的一次性配对码并在对方设备重新配对。</li>
					</ul>
					{revokeError ? <p className="text-xs text-status-red">{revokeError}</p> : null}
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button size="sm" variant="default" disabled={isRevokingGrant}>
							取消
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							size="sm"
							variant="danger"
							disabled={isRevokingGrant}
							onClick={(event) => {
								event.preventDefault();
								void handleConfirmRevokeGrant();
							}}
						>
							{isRevokingGrant ? <Spinner size={12} /> : null}
							<span>确认即时撤销</span>
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</div>
	);
}
