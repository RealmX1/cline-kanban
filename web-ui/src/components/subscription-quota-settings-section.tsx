import * as RadixSwitch from "@radix-ui/react-switch";
import { Bell, Eye, EyeOff, Gauge, Radio, RefreshCw, Send, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { getNotificationChannelVisual } from "@/components/ui/external-service-brand-icons";
import { NativeSelect } from "@/components/ui/native-select";
import { Tooltip } from "@/components/ui/tooltip";
import {
	deleteSubscriptionQuotaNotificationChannel,
	fetchGatedSubscriptionQuotaForecast,
	fetchSubscriptionQuotaDiagnosticsSnapshot,
	fetchSubscriptionQuotaSettings,
	listSubscriptionQuotaNotificationChannels,
	refreshSubscriptionQuotaNow,
	saveSubscriptionQuotaNotificationChannel,
	saveSubscriptionQuotaSettings,
	testSubscriptionQuotaNotificationChannel,
} from "@/runtime/subscription-quota-query";
import type {
	SubscriptionQuotaForecastSnapshot,
	SubscriptionQuotaNotificationChannelKind,
	SubscriptionQuotaNotificationChannelRedacted,
	SubscriptionQuotaObserverSettings,
	SubscriptionQuotaProviderId,
} from "@/runtime/types";
import { observeSubscriptionQuotaForecastSnapshot } from "@/stores/subscription-quota-forecast-store";

const PROVIDER_LABELS: Readonly<Record<SubscriptionQuotaProviderId, string>> = {
	codex: "Codex",
	claude: "Claude",
	kimi: "Kimi",
	antigravity: "AGY",
};

const VISIBILITY_LABELS: Readonly<Record<string, string>> = {
	unavailable: "无可用样本",
	suppressed: "日常静默（未达门槛）",
	surfaced: "已激活提醒",
	urgent: "高优提醒",
	urgent_reset_credit: "ResetCredit 临期",
};

function formatDurationMs(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) return "未知";
	if (ms <= 0) return "即将重置";
	const totalMinutes = Math.round(ms / 60_000);
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}

/**
 * 人类操作者常驻的订阅配额观测、抗噪门槛与外部通知设置分区。
 * 即使顶部配额药丸在日常静默态下完全不渲染（零噪音），人类仍可随时在 Settings 中配置开关、
 * 门槛系数 k、Discord/Slack Webhook、手动刷新以及查看原始诊断态；所有接口受服务端浏览器会话门禁保护。
 */
export function SubscriptionQuotaSettingsSection({ open, disabled }: { open: boolean; disabled: boolean }) {
	const [settings, setSettings] = useState<SubscriptionQuotaObserverSettings | null>(null);
	const [channels, setChannels] = useState<SubscriptionQuotaNotificationChannelRedacted[]>([]);
	const [diagnostics, setDiagnostics] = useState<SubscriptionQuotaForecastSnapshot | null>(null);
	const [showDiagnostics, setShowDiagnostics] = useState(false);
	const [isLoading, setIsLoading] = useState(false);
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [feedback, setFeedback] = useState<string | null>(null);
	const [newChannelName, setNewChannelName] = useState("");
	const [newChannelKind, setNewChannelKind] = useState<SubscriptionQuotaNotificationChannelKind>("discord_webhook");
	const [newChannelUrl, setNewChannelUrl] = useState("");
	const [newChannelCooldownMinutes, setNewChannelCooldownMinutes] = useState("15");

	const reloadAll = useCallback(async (includeDiagnostics: boolean) => {
		setIsLoading(true);
		setLoadError(null);
		try {
			const [loadedSettings, loadedChannels, loadedDiagnostics] = await Promise.all([
				fetchSubscriptionQuotaSettings(),
				listSubscriptionQuotaNotificationChannels(),
				includeDiagnostics ? fetchSubscriptionQuotaDiagnosticsSnapshot() : Promise.resolve(null),
			]);
			setSettings(loadedSettings);
			setChannels(loadedChannels);
			if (loadedDiagnostics) {
				setDiagnostics(loadedDiagnostics);
			}
		} catch (error) {
			setLoadError(error instanceof Error ? error.message : "读取订阅配额设置失败");
		} finally {
			setIsLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setIsLoading(true);
		setLoadError(null);
		void Promise.all([fetchSubscriptionQuotaSettings(), listSubscriptionQuotaNotificationChannels()])
			.then(([loadedSettings, loadedChannels]) => {
				if (cancelled) return;
				setSettings(loadedSettings);
				setChannels(loadedChannels);
			})
			.catch((error) => {
				if (cancelled) return;
				setLoadError(error instanceof Error ? error.message : "读取订阅配额设置失败");
			})
			.finally(() => {
				if (!cancelled) {
					setIsLoading(false);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [open]);

	const handleToggleDiagnostics = useCallback(async () => {
		const nextOpen = !showDiagnostics;
		setShowDiagnostics(nextOpen);
		if (nextOpen) {
			try {
				setDiagnostics(await fetchSubscriptionQuotaDiagnosticsSnapshot());
			} catch (error) {
				setFeedback(error instanceof Error ? error.message : "读取原始诊断失败");
			}
		}
	}, [showDiagnostics]);

	const handleUpdateSettings = useCallback(
		async (patch: Partial<SubscriptionQuotaObserverSettings>, successMessage: string) => {
			if (!settings) return;
			setFeedback(null);
			try {
				const saved = await saveSubscriptionQuotaSettings({ ...settings, ...patch });
				setSettings(saved);
				setFeedback(successMessage);
				const [gated, nextDiag] = await Promise.all([
					fetchGatedSubscriptionQuotaForecast().catch(() => null),
					showDiagnostics ? fetchSubscriptionQuotaDiagnosticsSnapshot().catch(() => null) : Promise.resolve(null),
				]);
				if (gated) {
					observeSubscriptionQuotaForecastSnapshot(gated);
				}
				if (nextDiag) {
					setDiagnostics(nextDiag);
				}
			} catch (error) {
				setFeedback(error instanceof Error ? error.message : "保存订阅配额设置失败");
			}
		},
		[settings, showDiagnostics],
	);

	const handleRefreshNow = useCallback(async () => {
		setIsRefreshing(true);
		setFeedback(null);
		try {
			const updated = await refreshSubscriptionQuotaNow();
			observeSubscriptionQuotaForecastSnapshot(updated);
			if (showDiagnostics) {
				setDiagnostics(await fetchSubscriptionQuotaDiagnosticsSnapshot());
			}
			setFeedback("已刷新订阅配额采样");
		} catch (error) {
			setFeedback(error instanceof Error ? error.message : "手动刷新失败");
		} finally {
			setIsRefreshing(false);
		}
	}, [showDiagnostics]);

	const handleAddChannel = useCallback(async () => {
		const trimmedName = newChannelName.trim();
		const trimmedUrl = newChannelUrl.trim();
		if (!trimmedName || !trimmedUrl) {
			setFeedback("请填写通知通道名称与 Webhook URL");
			return;
		}
		const parsedMinutes = Number(newChannelCooldownMinutes);
		const cooldownMs =
			Number.isFinite(parsedMinutes) && parsedMinutes >= 1 ? Math.round(parsedMinutes * 60_000) : 15 * 60_000;
		setFeedback(null);
		try {
			await saveSubscriptionQuotaNotificationChannel({
				name: trimmedName,
				kind: newChannelKind,
				enabled: true,
				webhookUrl: trimmedUrl,
				cooldownMs,
			});
			setNewChannelName("");
			setNewChannelUrl("");
			setChannels(await listSubscriptionQuotaNotificationChannels());
			setFeedback(`已添加外部通知通道「${trimmedName}」`);
		} catch (error) {
			setFeedback(error instanceof Error ? error.message : "保存外部通知通道失败");
		}
	}, [newChannelCooldownMinutes, newChannelKind, newChannelName, newChannelUrl]);

	const handleDeleteChannel = useCallback(async (channelId: string, channelName: string) => {
		setFeedback(null);
		try {
			await deleteSubscriptionQuotaNotificationChannel(channelId);
			setChannels(await listSubscriptionQuotaNotificationChannels());
			setFeedback(`已删除通道「${channelName}」`);
		} catch (error) {
			setFeedback(error instanceof Error ? error.message : "删除通道失败");
		}
	}, []);

	const handleTestChannel = useCallback(
		async (channelId: string, channelName: string) => {
			setFeedback(null);
			try {
				const result = await testSubscriptionQuotaNotificationChannel(channelId);
				setFeedback(
					result.ok
						? `已向「${channelName}」发送测试通知`
						: `「${channelName}」测试失败：${result.error ?? "未知错误"}`,
				);
				await reloadAll(showDiagnostics);
			} catch (error) {
				setFeedback(error instanceof Error ? error.message : "测试通知失败");
			}
		},
		[reloadAll, showDiagnostics],
	);

	const currentKOn = settings?.defaultKOn ?? 1.75;
	const derivedKOff = Math.min(2.4, Number((currentKOn + 0.2).toFixed(2)));
	const controlsDisabled = disabled || isLoading || !settings;

	return (
		<div data-testid="subscription-quota-settings-section" data-verification-anchor="subscription-quota-settings">
			<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
				<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
					<Gauge size={16} className="text-text-secondary" />
					订阅配额节拍与 Quota-Blind 隔离
				</h2>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4 space-y-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-2">
						<RadixSwitch.Root
							aria-label="启用订阅配额节拍监测"
							checked={settings?.enabled ?? true}
							disabled={controlsDisabled}
							onCheckedChange={(checked) =>
								void handleUpdateSettings(
									{ enabled: checked },
									checked ? "已启用订阅配额节拍监测" : "已关闭订阅配额节拍监测（静默）",
								)
							}
							className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
						>
							<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
						</RadixSwitch.Root>
						<span className="text-[13px] text-text-primary">启用订阅配额监测与临期提醒</span>
					</div>
					<div className="flex items-center gap-2">
						<Button
							variant="ghost"
							size="sm"
							icon={<RefreshCw size={13} className={cn(isRefreshing && "animate-spin")} />}
							onClick={() => void handleRefreshNow()}
							disabled={disabled || isRefreshing}
						>
							立即刷新
						</Button>
						<Button
							variant="ghost"
							size="sm"
							icon={showDiagnostics ? <EyeOff size={13} /> : <Eye size={13} />}
							onClick={() => void handleToggleDiagnostics()}
							disabled={disabled}
						>
							{showDiagnostics ? "隐藏原始诊断" : "查看原始诊断"}
						</Button>
					</div>
				</div>

				<p className="flex items-center gap-1.5 text-xs text-text-secondary m-0">
					<ShieldCheck size={14} className="shrink-0 text-status-green" />
					仅面向人类与授权只读编排观察者；所有 Working Agent 保持严格 Quota-Blind 隔离，绝不自动消耗 ResetCredit。
				</p>

				{loadError ? (
					<p className="text-xs text-status-orange m-0">当前无法读取订阅配额控制面：{loadError}</p>
				) : null}

				{settings ? (
					<div className="space-y-1.5 border-t border-border/70 pt-3">
						<div className="flex items-center justify-between text-[13px]">
							<label htmlFor="subscription-quota-k-on-slider" className="text-text-primary">
								抗噪门槛系数 k（日常隐藏，仅当 ρ ≤ k 时显现）
							</label>
							<span className="tabular-nums font-medium text-text-primary">
								k = {currentKOn.toFixed(2)}×（滞回退出 {derivedKOff.toFixed(2)}×）
							</span>
						</div>
						<input
							id="subscription-quota-k-on-slider"
							type="range"
							min={1.5}
							max={2.0}
							step={0.05}
							value={currentKOn}
							disabled={controlsDisabled}
							onChange={(event) => {
								const nextKOn = Number(event.target.value);
								void handleUpdateSettings(
									{ defaultKOn: nextKOn },
									`已保存抗噪门槛系数 k = ${nextKOn.toFixed(2)}×`,
								);
							}}
							aria-label="设置订阅配额抗噪门槛系数 k"
							className="w-full accent-accent"
						/>
						<p className="text-xs text-text-secondary m-0">
							范围 1.50×–2.00×；顶层剩余不足 {Math.round(settings.minRemainingTopRatio * 100)}% 时自动防爆抑制，
							ResetCredit 在 24h / 6h / 1h 临期时独立提醒。
						</p>
					</div>
				) : null}

				{showDiagnostics ? (
					<div
						data-testid="subscription-quota-raw-diagnostics"
						className="space-y-2 border-t border-border/70 pt-3 text-xs tabular-nums"
					>
						<div className="font-medium text-text-primary">
							人类专用原始诊断快照（含日常静默订阅，Working Agent 不可访问）
						</div>
						{!diagnostics || diagnostics.accounts.length === 0 ? (
							<p className="text-text-secondary m-0">
								暂未发现本机或同组设备的订阅配额观测数据；可点击上方「立即刷新」触发只读采样。
							</p>
						) : (
							<div className="space-y-2">
								{diagnostics.accounts.map((account) => (
									<div
										key={`${account.providerId}:${account.accountFingerprint}`}
										className="rounded border border-border bg-surface-1 p-2.5 space-y-1.5"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
												<AgentBrandIcon agentId={account.providerId} size={13} />
												<span>
													{PROVIDER_LABELS[account.providerId]} · 账号{" "}
													{account.accountFingerprint.slice(0, 8)}
													{account.planTierLabel ? `（${account.planTierLabel}）` : ""}
												</span>
											</span>
											<span className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
												{account.isLocalPollerLeader ? (
													<Radio size={11} className="shrink-0 text-status-green" aria-hidden="true" />
												) : (
													<Eye size={11} className="shrink-0" aria-hidden="true" />
												)}
												<span>
													{account.isLocalPollerLeader ? "Leader 轮询" : "Follower 只读"} · 实例{" "}
													{account.samplingInstanceId}
												</span>
											</span>
										</div>
										{account.pools.map((pool) => (
											<div
												key={pool.poolId}
												className="rounded bg-surface-2 px-2 py-1.5 text-[11px] space-y-0.5"
											>
												<div className="flex flex-wrap items-center justify-between gap-2">
													<span className="font-medium text-text-primary">{pool.poolLabel}</span>
													<span className="text-text-secondary">
														{VISIBILITY_LABELS[pool.visibilityState] ?? pool.visibilityState}
														{pool.detail?.gating.slackRatioRho !== null &&
														pool.detail?.gating.slackRatioRho !== undefined
															? ` · ρ=${pool.detail.gating.slackRatioRho.toFixed(2)}`
															: ""}
													</span>
												</div>
												{pool.detail?.topWindow ? (
													<div className="text-text-secondary">
														顶层（{pool.detail.topWindow.label}）：剩{" "}
														{Math.round(pool.detail.topWindow.remainingPercent)}% · 重置{" "}
														{formatDurationMs(
															pool.detail.topWindow.resetsAtEpochMs !== null
																? pool.detail.topWindow.resetsAtEpochMs - diagnostics.generatedAtEpochMs
																: null,
														)}
														{pool.detail.secondaryWindow
															? ` ｜ 次级（${pool.detail.secondaryWindow.label}）：已用 ${Math.round(
																	pool.detail.secondaryWindow.usedPercent,
																)}%`
															: ""}
													</div>
												) : null}
												{pool.detail && pool.detail.resetCredits.length > 0 ? (
													<div className="text-status-orange">
														可用 ResetCredit：{pool.detail.resetCredits.length}{" "}
														枚（仅人工决策，绝不自动消耗）
													</div>
												) : null}
											</div>
										))}
									</div>
								))}
							</div>
						)}
					</div>
				) : null}

				<div className="space-y-2 border-t border-border/70 pt-3">
					<div className="flex items-center gap-1.5 text-[13px] font-medium text-text-primary">
						<Bell size={14} className="text-text-secondary" />
						外部聊天提醒通道（Discord / Slack / Generic Webhook）
					</div>
					<p className="text-xs text-text-secondary m-0">
						仅在抗噪门槛激活或 ResetCredit 跨越 24h / 6h / 1h 档位时由单一 Leader 实例推送，绝不向 Working Agent
						暴露。
					</p>

					{channels.length > 0 ? (
						<div className="space-y-1.5">
							{channels.map((channel) => {
								const channelVisual = getNotificationChannelVisual(channel.kind);
								const ChannelIcon = channelVisual.Icon;
								return (
									<div
										key={channel.id}
										className="flex items-center justify-between gap-2 rounded border border-border bg-surface-1 px-2.5 py-1.5 text-xs"
									>
										<div className="flex min-w-0 items-center gap-2">
											<ChannelIcon size={14} className={cn("shrink-0", channelVisual.className)} />
											<div className="min-w-0">
												<div className="truncate font-medium text-text-primary">{channel.name}</div>
												<div className="truncate text-[11px] text-text-secondary">
													{channelVisual.label} · {channel.redactedWebhookUrl}
													{channel.lastError ? ` · 上次失败：${channel.lastError}` : ""}
												</div>
											</div>
										</div>
										<div className="flex items-center gap-1 shrink-0">
											<Tooltip content={`发送测试通知（${channel.name}）`}>
												<Button
													variant="ghost"
													size="sm"
													icon={<Send size={13} />}
													onClick={() => void handleTestChannel(channel.id, channel.name)}
													disabled={disabled}
													aria-label={`测试通知通道 ${channel.name}`}
												/>
											</Tooltip>
											<Tooltip content={`删除通知通道 ${channel.name}`}>
												<Button
													variant="ghost"
													size="sm"
													icon={<Trash2 size={13} />}
													onClick={() => void handleDeleteChannel(channel.id, channel.name)}
													disabled={disabled}
													aria-label={`删除通知通道 ${channel.name}`}
												/>
											</Tooltip>
										</div>
									</div>
								);
							})}
						</div>
					) : (
						<p className="text-xs text-text-secondary m-0">尚未配置外部聊天 Webhook 通道。</p>
					)}

					<div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto_auto]">
						<input
							type="text"
							placeholder="通道名称（如：Ops Discord）"
							aria-label="外部通知通道名称"
							value={newChannelName}
							disabled={disabled}
							onChange={(event) => setNewChannelName(event.target.value)}
							className="rounded border border-border bg-surface-2 px-2 py-1 text-xs text-text-primary"
						/>
						<NativeSelect
							aria-label="外部通知通道类型"
							value={newChannelKind}
							disabled={disabled}
							onChange={(event) =>
								setNewChannelKind(event.target.value as SubscriptionQuotaNotificationChannelKind)
							}
						>
							<option value="discord_webhook">Discord Webhook</option>
							<option value="slack_webhook">Slack Webhook</option>
							<option value="generic_webhook">Generic JSON</option>
						</NativeSelect>
						<input
							type="number"
							min={1}
							max={1440}
							step={1}
							aria-label="通知冷却分钟数"
							value={newChannelCooldownMinutes}
							disabled={disabled}
							onChange={(event) => setNewChannelCooldownMinutes(event.target.value)}
							className="w-24 rounded border border-border bg-surface-2 px-2 py-1 text-xs text-text-primary tabular-nums"
							title="同一订阅池冷却时间（分钟）"
						/>
					</div>
					<div className="flex gap-2">
						<input
							type="url"
							placeholder="https://discord.com/api/webhooks/... 或 Slack Incoming Webhook URL"
							aria-label="外部通知 Webhook URL"
							value={newChannelUrl}
							disabled={disabled}
							onChange={(event) => setNewChannelUrl(event.target.value)}
							className="flex-1 rounded border border-border bg-surface-2 px-2 py-1 text-xs text-text-primary"
						/>
						<Button variant="default" size="sm" onClick={() => void handleAddChannel()} disabled={disabled}>
							添加通道
						</Button>
					</div>
				</div>

				{feedback ? (
					<p role="status" className="text-xs text-text-secondary m-0">
						{feedback}
					</p>
				) : null}
			</div>
		</div>
	);
}
