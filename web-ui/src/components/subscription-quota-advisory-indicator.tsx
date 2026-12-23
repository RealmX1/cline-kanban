import { Bell, Flame, Gauge, RefreshCw, Send, SlidersHorizontal, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { AgentBrandIcon, resolveAgentShortName } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { getNotificationChannelVisual } from "@/components/ui/external-service-brand-icons";
import { Tooltip } from "@/components/ui/tooltip";
import {
	deleteSubscriptionQuotaNotificationChannel,
	fetchGatedSubscriptionQuotaForecast,
	fetchSubscriptionQuotaSettings,
	listSubscriptionQuotaNotificationChannels,
	refreshSubscriptionQuotaNow,
	saveSubscriptionQuotaNotificationChannel,
	saveSubscriptionQuotaSettings,
	testSubscriptionQuotaNotificationChannel,
} from "@/runtime/subscription-quota-query";
import type {
	SubscriptionQuotaNotificationChannelKind,
	SubscriptionQuotaNotificationChannelRedacted,
	SubscriptionQuotaObserverSettings,
	SubscriptionQuotaPoolProjection,
	SubscriptionQuotaProviderId,
} from "@/runtime/types";
import {
	observeSubscriptionQuotaForecastSnapshot,
	useSubscriptionQuotaForecast,
	useSubscriptionQuotaForecastInvalidationGeneration,
} from "@/stores/subscription-quota-forecast-store";

const PROVIDER_LABELS: Readonly<Record<SubscriptionQuotaProviderId, string>> = {
	codex: "Codex",
	claude: "Claude",
	kimi: "Kimi",
	antigravity: "AGY",
};

const DIALOG_COUNTDOWN_TICK_INTERVAL_MS = 30_000;

function formatDurationMs(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) {
		return "未知";
	}
	if (ms <= 0) {
		return "即将重置";
	}
	const totalMinutes = Math.round(ms / 60_000);
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}

function formatPercent(value: number | null): string {
	return value === null ? "—" : `${Math.round(value)}%`;
}

function isPoolSurfaced(pool: SubscriptionQuotaPoolProjection): boolean {
	return (
		pool.visibilityState === "surfaced" ||
		pool.visibilityState === "urgent" ||
		pool.visibilityState === "urgent_reset_credit"
	);
}

/**
 * 依据真实触发原因与滞回区间生成精确徽章文本，避免在滞回带（kOn < ρ < kOff）或纯
 * ResetCredit 临期旁路（ρ > kOn）下出现数学矛盾的 `ρ=2.80 ≤ 1.75`。
 */
export function formatSubscriptionQuotaGatingBadge(pool: SubscriptionQuotaPoolProjection): string {
	const detail = pool.detail;
	if (!detail) {
		return "临期提醒";
	}
	const { slackRatioRho, kOn, kOff, triggerReasons } = detail.gating;
	const triggeredBySlackRatio = triggerReasons.includes("top_slower_than_secondary_cap");
	const triggeredByResetCredit = triggerReasons.includes("reset_credit_expiring");
	const triggeredBySingleWindow = triggerReasons.includes("single_window_fallback");

	if (slackRatioRho !== null && slackRatioRho <= kOn) {
		return `ρ=${slackRatioRho.toFixed(2)} ≤ ${kOn.toFixed(2)}`;
	}
	if (triggeredBySlackRatio && slackRatioRho !== null && slackRatioRho < kOff) {
		return `ρ=${slackRatioRho.toFixed(2)}（滞回 < ${kOff.toFixed(2)}）`;
	}
	if (triggeredByResetCredit) {
		return slackRatioRho !== null ? `ResetCredit 临期（ρ=${slackRatioRho.toFixed(2)}）` : "ResetCredit 临期";
	}
	if (triggeredBySingleWindow) {
		return "单窗结余提醒";
	}
	return slackRatioRho !== null ? `ρ=${slackRatioRho.toFixed(2)}` : "临期提醒";
}

export function SubscriptionQuotaAdvisoryIndicator({ isMobile }: { isMobile: boolean }) {
	const snapshot = useSubscriptionQuotaForecast();
	const invalidationGeneration = useSubscriptionQuotaForecastInvalidationGeneration();
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [clockNowMs, setClockNowMs] = useState<number>(() => Date.now());
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [showConfigPanel, setShowConfigPanel] = useState(false);
	const [settings, setSettings] = useState<SubscriptionQuotaObserverSettings | null>(null);
	const [channels, setChannels] = useState<SubscriptionQuotaNotificationChannelRedacted[]>([]);
	const [newChannelName, setNewChannelName] = useState("");
	const [newChannelKind, setNewChannelKind] = useState<SubscriptionQuotaNotificationChannelKind>("discord_webhook");
	const [newChannelUrl, setNewChannelUrl] = useState("");
	const [actionFeedback, setActionFeedback] = useState<string | null>(null);

	// WebSocket 仅广播 revision，这里经浏览器会话鉴权的 tRPC 拉取带门控的预测快照。
	useEffect(() => {
		if (invalidationGeneration <= 0) {
			return;
		}
		let cancelled = false;
		void fetchGatedSubscriptionQuotaForecast()
			.then((nextSnapshot) => {
				if (!cancelled) {
					observeSubscriptionQuotaForecastSnapshot(nextSnapshot);
				}
			})
			.catch(() => {
				// Non-blocking: ignore transient errors while runtime or nonce settles.
			});
		return () => {
			cancelled = true;
		};
	}, [invalidationGeneration]);

	// Dialog 打开期间每 30s 推进一次本地时钟，保证重置与 ResetCredit 倒计时实时递减。
	useEffect(() => {
		if (!isDialogOpen) {
			return;
		}
		setClockNowMs(Date.now());
		const timer = window.setInterval(() => {
			setClockNowMs(Date.now());
		}, DIALOG_COUNTDOWN_TICK_INTERVAL_MS);
		return () => {
			window.clearInterval(timer);
		};
	}, [isDialogOpen]);

	const loadConfig = useCallback(async () => {
		try {
			const [loadedSettings, loadedChannels] = await Promise.all([
				fetchSubscriptionQuotaSettings(),
				listSubscriptionQuotaNotificationChannels(),
			]);
			setSettings(loadedSettings);
			setChannels(loadedChannels);
		} catch {
			// keep dialog non-blocking
		}
	}, []);

	const handleToggleConfig = useCallback(() => {
		setShowConfigPanel((prev) => {
			const next = !prev;
			if (next) {
				void loadConfig();
			}
			return next;
		});
	}, [loadConfig]);

	const handleRefresh = useCallback(async () => {
		setIsRefreshing(true);
		setActionFeedback(null);
		try {
			const updated = await refreshSubscriptionQuotaNow();
			observeSubscriptionQuotaForecastSnapshot(updated);
			setClockNowMs(Date.now());
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "刷新失败");
		} finally {
			setIsRefreshing(false);
		}
	}, []);

	const handleKOnChange = useCallback(
		async (nextKOn: number) => {
			if (!settings) return;
			try {
				const saved = await saveSubscriptionQuotaSettings({ ...settings, defaultKOn: nextKOn });
				setSettings(saved);
				setActionFeedback(`已更新门槛系数 k = ${saved.defaultKOn.toFixed(2)}`);
				const updated = await fetchGatedSubscriptionQuotaForecast();
				observeSubscriptionQuotaForecastSnapshot(updated);
			} catch (error) {
				setActionFeedback(error instanceof Error ? error.message : "保存门槛失败");
			}
		},
		[settings],
	);

	const handleAddChannel = useCallback(async () => {
		if (!newChannelName.trim() || !newChannelUrl.trim()) return;
		setActionFeedback(null);
		try {
			await saveSubscriptionQuotaNotificationChannel({
				name: newChannelName.trim(),
				kind: newChannelKind,
				enabled: true,
				webhookUrl: newChannelUrl.trim(),
				cooldownMs: 15 * 60_000,
			});
			setNewChannelName("");
			setNewChannelUrl("");
			setChannels(await listSubscriptionQuotaNotificationChannels());
			setActionFeedback("已保存通知通道");
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "保存通知通道失败");
		}
	}, [newChannelKind, newChannelName, newChannelUrl]);

	const handleDeleteChannel = useCallback(async (channelId: string) => {
		try {
			await deleteSubscriptionQuotaNotificationChannel(channelId);
			setChannels(await listSubscriptionQuotaNotificationChannels());
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "删除通道失败");
		}
	}, []);

	const handleTestChannel = useCallback(async (channelId: string) => {
		setActionFeedback(null);
		try {
			const res = await testSubscriptionQuotaNotificationChannel(channelId);
			setActionFeedback(res.ok ? "测试通知已发送" : `测试失败：${res.error ?? "未知错误"}`);
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "测试失败");
		}
	}, []);

	// 提醒消退时移除旧读数，保留正在编辑的设置直到用户关闭。
	const surfacedEntries = snapshot?.anySurfaced
		? snapshot.accounts.flatMap((account) => account.pools.filter(isPoolSurfaced).map((pool) => ({ account, pool })))
		: [];
	const primaryEntry = surfacedEntries[0];
	if (!primaryEntry && !isDialogOpen) {
		return null;
	}

	const isCriticalResetCredit = snapshot?.highestVisibilityState === "urgent_reset_credit";
	const isUrgent = snapshot?.highestVisibilityState === "urgent";
	const effectiveNowMs = Math.max(clockNowMs, snapshot?.generatedAtEpochMs ?? 0);
	const uniqueSurfacedProviderIds = Array.from(
		new Set(surfacedEntries.map((entry) => entry.account.providerId)),
	).slice(0, 4);

	const statusBadge = isCriticalResetCredit ? (
		<span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-status-red" aria-hidden="true" />
	) : isUrgent ? (
		<span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-status-orange" aria-hidden="true" />
	) : undefined;

	const triggerIcon = !primaryEntry ? (
		<Gauge size={15} aria-hidden="true" />
	) : surfacedEntries.length === 1 ? (
		<AgentBrandIcon agentId={primaryEntry.account.providerId} size={15} badge={statusBadge} />
	) : (
		<span className="relative inline-flex items-center gap-0.5">
			{uniqueSurfacedProviderIds.map((providerId) => (
				<AgentBrandIcon key={providerId} agentId={providerId} size={13} />
			))}
			{isCriticalResetCredit ? (
				<span className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-status-red" aria-hidden="true" />
			) : isUrgent ? (
				<span className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-status-orange" aria-hidden="true" />
			) : null}
		</span>
	);

	const triggerDesktopContent = !primaryEntry ? (
		<span className="whitespace-nowrap">配额</span>
	) : surfacedEntries.length === 1 ? (
		<span className="inline-flex items-center gap-1 whitespace-nowrap">
			<span>
				{primaryEntry.pool.detail?.topWindow
					? `${Math.round(primaryEntry.pool.detail.topWindow.remainingPercent)}%`
					: "提醒"}
			</span>
			{isCriticalResetCredit ? <Flame size={12} className="shrink-0 text-status-red" aria-hidden="true" /> : null}
		</span>
	) : (
		<span className="whitespace-nowrap">{surfacedEntries.length}</span>
	);

	const pillTooltip = !primaryEntry ? (
		"订阅配额节拍提醒"
	) : (
		<div className="space-y-1 text-xs tabular-nums">
			<div className="font-medium text-text-primary">订阅配额节拍提醒</div>
			{surfacedEntries.map(({ account, pool }) => {
				const topWindow = pool.detail?.topWindow;
				const resetText =
					topWindow?.resetsAtEpochMs !== null && topWindow?.resetsAtEpochMs !== undefined
						? ` · 重置 ${formatDurationMs(topWindow.resetsAtEpochMs - effectiveNowMs)}`
						: "";
				const windowSummary = topWindow
					? `${topWindow.label ? `${topWindow.label} ` : ""}余 ${Math.round(topWindow.remainingPercent)}%${resetText}`
					: "配额提醒";
				return (
					<div
						key={`${account.providerId}:${account.accountFingerprint}:${pool.poolId}`}
						className="flex items-center gap-1.5 text-text-secondary"
					>
						<AgentBrandIcon agentId={account.providerId} size={12} />
						<span>
							{PROVIDER_LABELS[account.providerId]} · {pool.poolLabel}：{windowSummary}
							{pool.visibilityState === "urgent_reset_credit" ? " · 券临期" : ""}
						</span>
					</div>
				);
			})}
		</div>
	);

	const primaryTopWindow = primaryEntry?.pool.detail?.topWindow;
	const primaryResetText =
		primaryTopWindow?.resetsAtEpochMs !== null && primaryTopWindow?.resetsAtEpochMs !== undefined
			? `，重置 ${formatDurationMs(primaryTopWindow.resetsAtEpochMs - effectiveNowMs)}`
			: "";
	const triggerAriaLabel = !primaryEntry
		? "查看订阅配额速率预测提醒"
		: surfacedEntries.length === 1
			? `查看订阅配额速率预测提醒：${resolveAgentShortName(primaryEntry.account.providerId)} ${
					primaryTopWindow
						? `${primaryTopWindow.label ? `${primaryTopWindow.label} ` : ""}余 ${Math.round(primaryTopWindow.remainingPercent)}%${primaryResetText}`
						: "配额提醒"
				}${isCriticalResetCredit ? "，ResetCredit 临期" : ""}`
			: `查看订阅配额速率预测提醒：${surfacedEntries.length} 项配额提醒`;

	return (
		<>
			<Tooltip content={pillTooltip} side="bottom">
				<Button
					variant="ghost"
					size="sm"
					icon={triggerIcon}
					aria-label={triggerAriaLabel}
					data-testid="subscription-quota-advisory-pill"
					onPointerEnter={() => setClockNowMs(Date.now())}
					onFocus={() => setClockNowMs(Date.now())}
					onClick={() => setIsDialogOpen(true)}
					className={cn(
						"shrink-0 tabular-nums",
						isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME,
						isCriticalResetCredit ? "text-status-red" : isUrgent ? "text-status-orange" : "text-accent",
					)}
				>
					{!isMobile ? triggerDesktopContent : null}
				</Button>
			</Tooltip>
			<Dialog
				open={isDialogOpen}
				onOpenChange={setIsDialogOpen}
				size="wide"
				expandable
				contentLabel="订阅配额速率预测与刷新提醒"
			>
				<DialogHeader title="订阅配额节拍提醒">
					<div className="ml-auto flex items-center gap-1">
						<Button
							variant="ghost"
							size="sm"
							icon={<RefreshCw size={14} className={cn(isRefreshing && "animate-spin")} />}
							aria-label="立即刷新配额预测"
							onClick={() => void handleRefresh()}
							disabled={isRefreshing}
						/>
						<Button
							variant="ghost"
							size="sm"
							icon={<SlidersHorizontal size={14} />}
							aria-label="门槛与聊天通知设置"
							onClick={handleToggleConfig}
						/>
					</div>
				</DialogHeader>
				<DialogBody className="@container space-y-3 text-sm [overflow-wrap:anywhere]">
					<p className="text-xs text-text-secondary">
						仅在顶层约束慢于次级组合上限 × k 或 ResetCredit 临期时显现 · Working Agent 不可见
					</p>
					<div className="grid gap-3 @2xl:grid-cols-2">
						{!primaryEntry && (
							<p role="status" className="col-span-full text-text-secondary">
								当前没有需要显示的配额提醒。
							</p>
						)}
						{surfacedEntries.map(({ account, pool }) => {
							const detail = pool.detail;
							if (!detail) return null;
							const topWindow = detail.topWindow;
							const secWindow = detail.secondaryWindow;
							const expiringCredits = detail.resetCredits.filter(
								(credit) => credit.status === "available" && credit.urgencyTier !== "normal",
							);
							return (
								<div
									key={`${account.providerId}:${account.accountFingerprint}:${pool.poolId}`}
									className="min-w-0 rounded-md border border-border bg-surface-1 p-3 space-y-2 tabular-nums only:col-span-full"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
											<AgentBrandIcon agentId={account.providerId} size={14} />
											<span className="truncate">
												{PROVIDER_LABELS[account.providerId]} · {pool.poolLabel}
											</span>
										</span>
										<span
											data-testid="subscription-quota-gating-badge"
											className={cn(
												"rounded px-1.5 py-0.5 text-[11px] font-medium",
												pool.visibilityState === "urgent_reset_credit"
													? "bg-status-red/20 text-status-red"
													: pool.visibilityState === "urgent"
														? "bg-status-orange/20 text-status-orange"
														: "bg-accent/20 text-accent",
											)}
										>
											{formatSubscriptionQuotaGatingBadge(pool)}
										</span>
									</div>

									{topWindow ? (
										<div className="text-xs space-y-1">
											<div className="flex justify-between text-text-secondary">
												<span>顶层约束（{topWindow.label}）</span>
												<span className="text-text-primary font-medium">
													剩 {formatPercent(topWindow.remainingPercent)} · 重置{" "}
													{formatDurationMs(
														topWindow.resetsAtEpochMs !== null
															? topWindow.resetsAtEpochMs - effectiveNowMs
															: null,
													)}
												</span>
											</div>
											<div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3">
												<div
													className="h-full bg-accent"
													style={{ width: `${Math.min(100, Math.max(0, topWindow.usedPercent))}%` }}
												/>
											</div>
										</div>
									) : null}

									{secWindow ? (
										<div className="text-xs space-y-1">
											<div className="flex justify-between text-text-secondary">
												<span>次级窗口（{secWindow.label}）</span>
												<span>
													已用 {formatPercent(secWindow.usedPercent)} · 重置{" "}
													{formatDurationMs(
														secWindow.resetsAtEpochMs !== null
															? secWindow.resetsAtEpochMs - effectiveNowMs
															: null,
													)}
												</span>
											</div>
											<div className="flex justify-between text-[11px] text-text-secondary">
												<span>
													本窗结束预测：当前会话{" "}
													{formatPercent(
														detail.forecasts.expectedSecondaryUsagePercentAtReset.bySessionPace,
													)}{" "}
													/ 近期滑动{" "}
													{formatPercent(
														detail.forecasts.expectedSecondaryUsagePercentAtReset.byRollingPace,
													)}
												</span>
											</div>
										</div>
									) : null}

									{detail.forecasts.expectedTopUnburnedWastePercentAtReset !== null ? (
										<p className="text-[11px] text-text-secondary">
											按近 24h 滑动节拍预计顶层结余浪费：{" "}
											<span className="text-text-primary font-medium">
												{formatPercent(detail.forecasts.expectedTopUnburnedWastePercentAtReset)}
											</span>
										</p>
									) : null}

									{expiringCredits.length > 0 ? (
										<div className="rounded border border-status-red/40 bg-status-red/10 px-2 py-1.5 text-xs text-status-red">
											{expiringCredits.map((credit) => {
												const liveRemainingMs =
													credit.expiresAtEpochMs !== null
														? Math.max(0, credit.expiresAtEpochMs - effectiveNowMs)
														: credit.remainingMs;
												return (
													<div key={credit.creditId}>
														ResetCredit 将在 {formatDurationMs(liveRemainingMs)}{" "}
														后过期（仅人工决定，绝不自动消耗）
													</div>
												);
											})}
										</div>
									) : null}

									<div className="flex items-center justify-between text-[10px] text-text-secondary pt-1 border-t border-border/60">
										<span>
											标定：
											{detail.gating.calibrationStatus === "calibrated"
												? `已标定 α=${detail.gating.alphaSec?.toFixed(2)}`
												: detail.gating.calibrationStatus === "prior_uncalibrated"
													? `先验 α=${detail.gating.alphaSec?.toFixed(2)}`
													: "单窗降级"}
										</span>
										<span>
											{detail.provenance.isStale ? "观测已过期" : `来源 ${detail.provenance.sourceKind}`}
										</span>
									</div>
								</div>
							);
						})}
					</div>
					{showConfigPanel && settings ? (
						<div className="rounded-md border border-border bg-surface-1 p-3 space-y-3 text-xs">
							<div className="space-y-1">
								<div className="flex justify-between">
									<span className="font-medium">抗噪门槛系数 k</span>
									<span className="tabular-nums">{settings.defaultKOn.toFixed(2)}×</span>
								</div>
								<input
									type="range"
									min={1.5}
									max={2.0}
									step={0.05}
									value={settings.defaultKOn}
									onChange={(event) => void handleKOnChange(Number(event.target.value))}
									aria-label="抗噪门槛系数 k"
									className="w-full accent-accent"
								/>
							</div>

							<div className="space-y-2 border-t border-border pt-2">
								<div className="flex items-center gap-1 font-medium">
									<Bell size={12} /> 外部聊天通知（Discord / Slack Webhook）
								</div>
								{channels.map((ch) => {
									const channelVisual = getNotificationChannelVisual(ch.kind);
									const ChannelIcon = channelVisual.Icon;
									return (
										<div
											key={ch.id}
											className="flex items-center justify-between gap-2 rounded bg-surface-2 px-2 py-1"
										>
											<div className="flex min-w-0 items-center gap-2">
												<ChannelIcon size={14} className={cn("shrink-0", channelVisual.className)} />
												<div className="min-w-0">
													<div className="truncate font-medium">{ch.name}</div>
													<div className="truncate text-[10px] text-text-secondary">
														{channelVisual.label} · {ch.redactedWebhookUrl}
													</div>
												</div>
											</div>
											<div className="flex items-center gap-1 shrink-0">
												<Tooltip content={`发送测试通知（${ch.name}）`}>
													<Button
														variant="ghost"
														size="sm"
														icon={<Send size={12} />}
														onClick={() => void handleTestChannel(ch.id)}
														aria-label={`测试 ${ch.name}`}
													/>
												</Tooltip>
												<Tooltip content={`删除 ${ch.name}`}>
													<Button
														variant="ghost"
														size="sm"
														icon={<Trash2 size={12} />}
														onClick={() => void handleDeleteChannel(ch.id)}
														aria-label={`删除 ${ch.name}`}
													/>
												</Tooltip>
											</div>
										</div>
									);
								})}
								<div className="space-y-1.5">
									<div className="flex gap-1.5">
										<input
											type="text"
											placeholder="通道名称"
											value={newChannelName}
											onChange={(event) => setNewChannelName(event.target.value)}
											className="min-w-0 flex-1 rounded border border-border bg-surface-2 px-2 py-1 text-xs"
										/>
										<select
											value={newChannelKind}
											onChange={(event) =>
												setNewChannelKind(event.target.value as SubscriptionQuotaNotificationChannelKind)
											}
											className="rounded border border-border bg-surface-2 px-1.5 py-1 text-xs"
										>
											<option value="discord_webhook">Discord</option>
											<option value="slack_webhook">Slack</option>
											<option value="generic_webhook">Generic</option>
										</select>
									</div>
									<div className="flex gap-1.5">
										<input
											type="url"
											placeholder="https://discord.com/api/webhooks/..."
											value={newChannelUrl}
											onChange={(event) => setNewChannelUrl(event.target.value)}
											className="min-w-0 flex-1 rounded border border-border bg-surface-2 px-2 py-1 text-xs"
										/>
										<Button variant="default" size="sm" onClick={() => void handleAddChannel()}>
											添加
										</Button>
									</div>
								</div>
							</div>
						</div>
					) : null}

					{actionFeedback ? <p className="text-xs text-text-secondary">{actionFeedback}</p> : null}
				</DialogBody>
			</Dialog>
		</>
	);
}
