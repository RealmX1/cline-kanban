import {
	AlertTriangle,
	Check,
	CheckCheck,
	ChevronDown,
	ChevronRight,
	Database,
	Pause,
	Play,
	RefreshCw,
	Settings,
	ShieldAlert,
	ShieldCheck,
	ShieldOff,
	Terminal,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import {
	acknowledgeAllClaudeAccountUsageAnomalies,
	acknowledgeClaudeAccountUsageAnomaly,
	listClaudeAccountUsageMonitorHistory,
	pollClaudeAccountUsageMonitorNow,
	readClaudeAccountUsageMonitorSnapshot,
	updateClaudeAccountUsageMonitorSettings,
} from "@/runtime/claude-account-usage-monitor-query";
import type {
	ClaudeAccountUsageAnomalyRecord,
	ClaudeAccountUsageMonitorStatus,
	ClaudeAccountUsageSampleClassification,
	ClaudeAccountUsageSampleRecord,
	ClaudeSessionWeeklyShare,
} from "@/runtime/types";
import {
	observeClaudeAccountUsageMonitorSnapshot,
	useClaudeAccountUsageMonitorSnapshot,
} from "@/stores/claude-account-usage-monitor-store";

const STATUS_LABEL_BY_CODE: Record<ClaudeAccountUsageMonitorStatus, string> = {
	disabled: "已暂停",
	claude_unavailable: "未找到 Claude CLI",
	starting_probe: "探针启动中",
	healthy: "监测正常",
	rate_limited: "接口限流退避中",
	auth_required: "未登录，已暂停监测",
	probe_error: "探针异常",
};

const CLASSIFICATION_LABEL_BY_CODE: Record<ClaudeAccountUsageSampleClassification, string> = {
	initial_baseline: "初始基线",
	account_switched: "账号切换",
	no_increase: "无增长",
	window_reset: "周期重置",
	explained_local_activity: "本机活动",
	explained_peer_activity: "同账号设备活动",
	unexplained_increase: "异常增长",
};

function formatTime(epochMs: number | null | undefined): string {
	if (epochMs == null) {
		return "—";
	}
	return new Date(epochMs).toLocaleString(undefined, {
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
}

function formatResetIso(resetsAtIso: string | null): string {
	if (!resetsAtIso) {
		return "—";
	}
	const parsed = Date.parse(resetsAtIso);
	if (!Number.isFinite(parsed)) {
		return resetsAtIso;
	}
	return new Date(parsed).toLocaleString(undefined, {
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function formatPercentValue(value: number | null | undefined, isPrecise?: boolean): string {
	if (value == null) {
		return "—";
	}
	return isPrecise ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

const SHARE_UNAVAILABLE_REASON = {
	unknown_window: "无法确定额度重置时间",
	unknown_account: "无法确认当前账号",
	account_changed: "窗口内账号发生切换",
	usage_decreased: "本周用量读数出现回落",
	missing_history: "缺少可比较的历史读数",
};

function SessionWeeklyShare({ share, fetchedAt }: { share: ClaudeSessionWeeklyShare; fetchedAt: number }) {
	if (share.kind === "unavailable") {
		return (
			<p className="text-xs text-text-secondary">
				当前 Session 周用量占比数据不足（{SHARE_UNAVAILABLE_REASON[share.reason]}）
			</p>
		);
	}

	const { isPrecise, ofUsedPercent, ofLimitPercent } = share;
	const format = (bounds: typeof ofUsedPercent) => {
		if (!bounds) return "—";
		const { min, max } = bounds;
		if (max === min) return formatPercentValue(min, isPrecise);
		// 区间向外取整，避免把可确认的下限向上舍入。
		const scale = isPrecise ? 10 : 1;
		const lower = formatPercentValue(Math.floor(min * scale + 1e-9) / scale, isPrecise);
		if (max === null) return `至少 ${lower}`;
		const upper = formatPercentValue(Math.ceil(max * scale - 1e-9) / scale, isPrecise);
		return `${lower}–${upper}`;
	};
	return (
		<section
			aria-label="当前 Session 周用量占比"
			className="space-y-1.5 rounded border border-border bg-surface-1 p-2.5 text-xs"
		>
			<div className="font-medium text-text-primary">当前 Session（5 小时窗口）</div>
			<dl className="grid gap-x-5 gap-y-1.5 tabular-nums sm:grid-cols-2">
				<div className="flex flex-wrap items-baseline justify-between gap-x-2">
					<dt className="text-text-secondary">占本周已用量</dt>
					<dd className="font-semibold text-text-primary">{format(ofUsedPercent)}</dd>
				</div>
				<div className="flex flex-wrap items-baseline justify-between gap-x-2">
					<dt className="text-text-secondary">占本周总额度</dt>
					<dd className="font-semibold text-text-primary">{format(ofLimitPercent)}</dd>
				</div>
			</dl>
			<p className="text-text-secondary">
				按 {formatTime(share.startEpochMs)} 至 {formatTime(fetchedAt)} 的全模型周用量增量计算。
				{share.kind === "range" && "起点介于两次采样之间，显示占比范围。"}
				{share.kind === "lower_bound" && "缺少窗口起点读数，仅显示已观测下限。"}
				{!ofUsedPercent && "本周已用量为零。"}
			</p>
		</section>
	);
}

function formatExtraSpend(spend: {
	usedAmountMinor: number;
	currency: string | null;
	exponent: number | null;
	percent: number | null;
}): string {
	const exp = spend.exponent ?? 2;
	const major = (spend.usedAmountMinor / 10 ** exp).toFixed(exp);
	const currencyPrefix = spend.currency === "USD" || !spend.currency ? "$" : `${spend.currency} `;
	const percentPart = spend.percent != null ? ` (${spend.percent.toFixed(1)}%)` : "";
	return `${currencyPrefix}${major}${percentPart}`;
}

function UsageProgressBar({
	label,
	percent,
	isPrecise,
	resetsAtIso,
}: {
	label: string;
	percent: number;
	isPrecise: boolean;
	resetsAtIso: string | null;
}) {
	const clamped = Math.max(0, Math.min(100, percent));
	const barColor = clamped >= 90 ? "bg-status-red" : clamped >= 70 ? "bg-status-orange" : "bg-accent";
	return (
		<div className="space-y-1">
			<div className="flex items-center justify-between gap-2 text-xs">
				<span className="font-medium text-text-primary">{label}</span>
				<span className="tabular-nums text-text-secondary">
					<strong className="text-text-primary">{formatPercentValue(percent, isPrecise)}</strong>
					{resetsAtIso ? ` · 重置 ${formatResetIso(resetsAtIso)}` : ""}
				</span>
			</div>
			<div className="h-2 w-full overflow-hidden rounded-full bg-surface-3">
				<div className={cn("h-full rounded-full transition-all", barColor)} style={{ width: `${clamped}%` }} />
			</div>
		</div>
	);
}

function mergeOpenAndRecentAnomalies(
	openList: readonly ClaudeAccountUsageAnomalyRecord[],
	recentList: readonly ClaudeAccountUsageAnomalyRecord[],
): ClaudeAccountUsageAnomalyRecord[] {
	const byId = new Map<string, ClaudeAccountUsageAnomalyRecord>();
	for (const item of openList) {
		byId.set(item.anomalyId, item);
	}
	for (const item of recentList) {
		if (!byId.has(item.anomalyId)) {
			byId.set(item.anomalyId, item);
		}
	}
	return Array.from(byId.values()).sort((a, b) => {
		if (a.status === "open" && b.status !== "open") return -1;
		if (a.status !== "open" && b.status === "open") return 1;
		return b.detectedAtEpochMs - a.detectedAtEpochMs;
	});
}

export function ClaudeAccountUsageMonitorDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const snapshot = useClaudeAccountUsageMonitorSnapshot();
	const [samples, setSamples] = useState<ClaudeAccountUsageSampleRecord[]>([]);
	const [anomalies, setAnomalies] = useState<ClaudeAccountUsageAnomalyRecord[]>([]);
	const [isLoadingHistory, setIsLoadingHistory] = useState(false);
	const [isPollingNow, setIsPollingNow] = useState(false);
	const [isSavingSettings, setIsSavingSettings] = useState(false);
	const [actionFeedback, setActionFeedback] = useState<string | null>(null);
	const [settingsExpanded, setSettingsExpanded] = useState(false);

	const [intervalMinutesDraft, setIntervalMinutesDraft] = useState("5");
	const [graceMinutesDraft, setGraceMinutesDraft] = useState("5");
	const [thresholdPercentDraft, setThresholdPercentDraft] = useState("0.5");

	const historyRequestSeqRef = useRef(0);
	const wasOpenRef = useRef(false);
	const lastSyncedUpdatedAtRef = useRef<number | null>(null);

	const loadHistoryWithSequenceGuard = useCallback(async (includeSnapshotRefresh: boolean) => {
		const requestSeq = ++historyRequestSeqRef.current;
		setIsLoadingHistory(true);
		try {
			// 先读取最新快照，再查询历史，避免同步到新时间戳却采纳更早的历史。
			// 单项读取失败仍要显示可用的历史。
			if (includeSnapshotRefresh) {
				try {
					const freshSnapshot = await readClaudeAccountUsageMonitorSnapshot();
					if (requestSeq === historyRequestSeqRef.current) {
						lastSyncedUpdatedAtRef.current = freshSnapshot.updatedAtEpochMs;
					}
					observeClaudeAccountUsageMonitorSnapshot(freshSnapshot);
				} catch (error) {
					if (requestSeq === historyRequestSeqRef.current) {
						setActionFeedback(error instanceof Error ? error.message : "读取监测状态失败");
					}
				}
				if (requestSeq !== historyRequestSeqRef.current) return;
			}
			const [allHistory, openHistory] = await Promise.all([
				listClaudeAccountUsageMonitorHistory({ sampleLimit: 40, anomalyLimit: 50, anomalyStatus: "all" }),
				listClaudeAccountUsageMonitorHistory({ sampleLimit: 1, anomalyLimit: 100, anomalyStatus: "open" }),
			]);
			if (requestSeq !== historyRequestSeqRef.current) {
				return;
			}
			setSamples(allHistory.samples);
			setAnomalies(mergeOpenAndRecentAnomalies(openHistory.anomalies, allHistory.anomalies));
		} catch (error) {
			if (requestSeq === historyRequestSeqRef.current) {
				setActionFeedback(error instanceof Error ? error.message : "读取监测历史失败");
			}
		} finally {
			if (requestSeq === historyRequestSeqRef.current) {
				setIsLoadingHistory(false);
			}
		}
	}, []);

	// 仅在三个实际设置值变化或打开弹窗时同步草稿，不依赖整个 snapshot 对象，防止后台轮询推送冲掉用户正在输入的参数。
	const settingPollIntervalMinutes = snapshot?.settings.pollIntervalMinutes;
	const settingGraceWindowMinutes = snapshot?.settings.localActivityGraceWindowMinutes;
	const settingMinimumDeltaPercent = snapshot?.settings.minimumAlertDeltaPercent;
	useEffect(() => {
		if (!open) {
			return;
		}
		if (settingPollIntervalMinutes !== undefined) {
			setIntervalMinutesDraft(String(settingPollIntervalMinutes));
		}
		if (settingGraceWindowMinutes !== undefined) {
			setGraceMinutesDraft(String(settingGraceWindowMinutes));
		}
		if (settingMinimumDeltaPercent !== undefined) {
			setThresholdPercentDraft(String(settingMinimumDeltaPercent));
		}
	}, [open, settingPollIntervalMinutes, settingGraceWindowMinutes, settingMinimumDeltaPercent]);

	const snapshotUpdatedAtEpochMs = snapshot?.updatedAtEpochMs ?? null;
	useEffect(() => {
		const justOpened = open && !wasOpenRef.current;
		wasOpenRef.current = open;
		if (!open) {
			historyRequestSeqRef.current++;
			return;
		}
		if (!justOpened && lastSyncedUpdatedAtRef.current === snapshotUpdatedAtEpochMs) {
			return;
		}
		lastSyncedUpdatedAtRef.current = snapshotUpdatedAtEpochMs;
		void loadHistoryWithSequenceGuard(justOpened);
	}, [open, snapshotUpdatedAtEpochMs, loadHistoryWithSequenceGuard]);

	const handlePollNow = async () => {
		setIsPollingNow(true);
		setActionFeedback(null);
		try {
			const result = await pollClaudeAccountUsageMonitorNow({ force: false });
			lastSyncedUpdatedAtRef.current = result.snapshot.updatedAtEpochMs;
			observeClaudeAccountUsageMonitorSnapshot(result.snapshot);
			if (result.outcome === "cooldown_skipped" && result.cooldownRemainingMs != null) {
				setActionFeedback(`冷却/退避中：请 ${Math.ceil(result.cooldownRemainingMs / 1_000)} 秒后再手动刷新`);
			} else if (result.snapshot.status === "auth_required") {
				setActionFeedback("Claude 未登录，登录后自动恢复监测");
			} else if (result.outcome === "disabled") {
				setActionFeedback("监测已暂停，请先启用监测");
			} else if (result.outcome === "failed") {
				setActionFeedback(result.snapshot.lastErrorMessage ?? "刷新失败");
			} else if (result.anomaly) {
				setActionFeedback(`检测到非预期增长：${result.anomaly.summaryText}`);
			} else {
				setActionFeedback("已完成最新一次检测");
			}
			await loadHistoryWithSequenceGuard(false);
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "立即检测失败");
		} finally {
			setIsPollingNow(false);
		}
	};

	const handleToggleEnabled = async () => {
		if (!snapshot) {
			return;
		}
		setIsSavingSettings(true);
		setActionFeedback(null);
		try {
			const next = await updateClaudeAccountUsageMonitorSettings({ enabled: !snapshot.settings.enabled });
			observeClaudeAccountUsageMonitorSnapshot(next);
			setActionFeedback(next.settings.enabled ? "已启用本机 Claude 账号用量监测" : "已暂停监测并回收后台探针");
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "更新开关失败");
		} finally {
			setIsSavingSettings(false);
		}
	};

	const handleSaveSettings = async () => {
		const trimmedInterval = intervalMinutesDraft.trim();
		const trimmedGrace = graceMinutesDraft.trim();
		const trimmedThreshold = thresholdPercentDraft.trim();
		if (
			!/^\d+$/u.test(trimmedInterval) ||
			!/^\d+$/u.test(trimmedGrace) ||
			!/^\d+(?:\.\d+)?$/u.test(trimmedThreshold)
		) {
			setActionFeedback("参数格式无效：轮询与宽限期须为整数，阈值须为合法数字");
			return;
		}
		const pollIntervalMinutes = Number(trimmedInterval);
		const localActivityGraceWindowMinutes = Number(trimmedGrace);
		const minimumAlertDeltaPercent = Number(trimmedThreshold);
		if (
			pollIntervalMinutes < 1 ||
			pollIntervalMinutes > 60 ||
			localActivityGraceWindowMinutes < 1 ||
			localActivityGraceWindowMinutes > 30 ||
			!Number.isFinite(minimumAlertDeltaPercent) ||
			minimumAlertDeltaPercent < 0.1 ||
			minimumAlertDeltaPercent > 20
		) {
			setActionFeedback("参数范围无效：轮询 1-60 分钟，宽限期 1-30 分钟，周额度阈值 0.1-20 个百分点");
			return;
		}
		setIsSavingSettings(true);
		setActionFeedback(null);
		try {
			const next = await updateClaudeAccountUsageMonitorSettings({
				pollIntervalMinutes,
				localActivityGraceWindowMinutes,
				minimumAlertDeltaPercent,
			});
			observeClaudeAccountUsageMonitorSnapshot(next);
			setActionFeedback("监测参数已保存");
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "保存参数失败");
		} finally {
			setIsSavingSettings(false);
		}
	};

	const handleAcknowledgeAnomaly = async (anomalyId: string, status: "acknowledged" | "dismissed") => {
		try {
			const result = await acknowledgeClaudeAccountUsageAnomaly({ anomalyId, status });
			// 递增序号使更早发出的在途 listHistory 响应失效，防止旧响应把已确认告警回写为未确认。
			historyRequestSeqRef.current += 1;
			lastSyncedUpdatedAtRef.current = result.snapshot.updatedAtEpochMs;
			observeClaudeAccountUsageMonitorSnapshot(result.snapshot);
			setAnomalies((prev) =>
				prev.map((item) => (item.anomalyId === anomalyId && result.anomaly ? result.anomaly : item)),
			);
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "更新告警状态失败");
		}
	};

	const handleAcknowledgeAll = async () => {
		try {
			const result = await acknowledgeAllClaudeAccountUsageAnomalies({ status: "acknowledged" });
			lastSyncedUpdatedAtRef.current = result.snapshot.updatedAtEpochMs;
			observeClaudeAccountUsageMonitorSnapshot(result.snapshot);
			await loadHistoryWithSequenceGuard(false);
		} catch (error) {
			setActionFeedback(error instanceof Error ? error.message : "全部确认失败");
		}
	};

	const openAnomaliesInList = anomalies.filter((item) => item.status === "open");
	const effectiveOpenAnomalyCount = Math.max(snapshot?.openAnomalyCount ?? 0, openAnomaliesInList.length);
	const status = snapshot?.status ?? "starting_probe";
	const historyOnly = status === "auth_required" || snapshot === null;
	const showActiveAlert = !historyOnly && effectiveOpenAnomalyCount > 0;
	const latestReading = status === "auth_required" ? null : snapshot?.latestReading;
	const isInRateLimitBackoff =
		status === "rate_limited" && snapshot?.backoffUntilEpochMs != null && snapshot.backoffUntilEpochMs > Date.now();
	const statusBadgeClass = showActiveAlert
		? "border-status-red/50 bg-status-red/15 text-status-red"
		: status === "healthy"
			? "border-status-green/40 bg-status-green/10 text-status-green"
			: status === "disabled" || status === "auth_required"
				? "border-border bg-surface-2 text-text-secondary"
				: "border-status-orange/50 bg-status-orange/15 text-status-orange";

	const headerIcon = (
		<span className="inline-flex items-center gap-1.5">
			<AgentBrandIcon agentId="claude" size={16} />
			{showActiveAlert ? (
				<ShieldAlert size={16} className="text-status-red" />
			) : status === "disabled" || status === "auth_required" ? (
				<ShieldOff size={16} className="text-text-tertiary" />
			) : status === "healthy" ? (
				<ShieldCheck size={16} className="text-status-green" />
			) : (
				<ShieldAlert size={16} className="text-status-orange" />
			)}
		</span>
	);

	return (
		<Dialog open={open} onOpenChange={onOpenChange} size="wide" expandable>
			<DialogHeader title="本机 Claude 账号用量异常监测" icon={headerIcon} />
			<DialogBody className="@container space-y-5 text-sm [overflow-wrap:anywhere]">
				{/* Section 1: Overview & Controls */}
				<section className="space-y-3 rounded-lg border border-border bg-surface-2 p-3.5">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<span
								className={cn(
									"inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
									statusBadgeClass,
								)}
							>
								{STATUS_LABEL_BY_CODE[status]}
							</span>
							{latestReading ? (
								<span className="text-xs text-text-secondary">
									{[latestReading.emailAddress, latestReading.planTier, latestReading.organizationName]
										.filter(Boolean)
										.join(" · ") ||
										latestReading.accountUuid ||
										"已识别本机账号"}
								</span>
							) : status === "starting_probe" || status === "healthy" ? (
								<span className="text-xs text-text-secondary">等待首次采集读数</span>
							) : null}
						</div>
						<div className="flex items-center gap-1.5">
							<Button
								variant="default"
								size="sm"
								disabled={isPollingNow || !snapshot?.settings.enabled || isInRateLimitBackoff}
								onClick={() => void handlePollNow()}
								icon={<RefreshCw size={14} className={cn(isPollingNow && "animate-spin")} />}
							>
								{isInRateLimitBackoff ? "限流退避中" : "立即检测"}
							</Button>
							<Button
								variant={snapshot?.settings.enabled ? "ghost" : "primary"}
								size="sm"
								disabled={isSavingSettings || !snapshot}
								icon={snapshot?.settings.enabled ? <Pause size={13} /> : <Play size={13} />}
								onClick={() => void handleToggleEnabled()}
							>
								{snapshot?.settings.enabled ? "暂停监测" : "启用监测"}
							</Button>
						</div>
					</div>

					{snapshot?.lastErrorMessage ? (
						<div className="flex items-start gap-2 rounded-md border border-status-orange/40 bg-status-orange/10 px-3 py-2 text-xs text-status-orange">
							<AlertTriangle size={14} className="mt-0.5 shrink-0" />
							<span>
								{snapshot.lastErrorMessage}
								{snapshot.backoffUntilEpochMs ? `（退避至 ${formatTime(snapshot.backoffUntilEpochMs)}）` : ""}
							</span>
						</div>
					) : null}

					{actionFeedback ? (
						<p className="text-xs text-text-secondary" role="status">
							{actionFeedback}
						</p>
					) : null}

					{latestReading ? (
						<div className="space-y-2.5 pt-1">
							{latestReading.sevenDay ? (
								<UsageProgressBar
									label="7 天全模型 (Current week)"
									percent={latestReading.sevenDay.utilizationPercent}
									isPrecise={latestReading.sevenDay.isPrecise}
									resetsAtIso={latestReading.sevenDay.resetsAtIso}
								/>
							) : (
								<p className="text-xs text-text-secondary">本周全模型用量暂无读数</p>
							)}
							{snapshot?.currentSessionWeeklyShare ? (
								<SessionWeeklyShare
									share={snapshot.currentSessionWeeklyShare}
									fetchedAt={latestReading.fetchedAtEpochMs}
								/>
							) : null}
							{latestReading.scopedWeeklyLimits.map((scoped) => (
								<UsageProgressBar
									key={scoped.scopeKey}
									label={`7 天专项 (${scoped.scopeLabel})`}
									percent={scoped.utilizationPercent}
									isPrecise={scoped.isPrecise}
									resetsAtIso={scoped.resetsAtIso}
								/>
							))}
							{latestReading.extraUsageSpend ? (
								<div
									data-testid="claude-usage-extra-spend"
									className="flex items-center justify-between gap-2 rounded border border-border bg-surface-1 px-2.5 py-1.5 text-xs tabular-nums"
								>
									<span className="font-medium text-text-primary">Extra Usage 扣费</span>
									<span className="text-text-secondary">
										{latestReading.extraUsageSpend.enabled
											? formatExtraSpend(latestReading.extraUsageSpend)
											: "未启用"}
									</span>
								</div>
							) : null}
							{latestReading.sevenDayBreakdown.length > 0 ? (
								<div className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
									<span className="text-text-secondary">7 天渠道分布：</span>
									{latestReading.sevenDayBreakdown.map((row) => (
										<span
											key={row.key}
											className="rounded border border-border bg-surface-1 px-2 py-0.5 tabular-nums text-text-secondary"
										>
											{row.displayName}: {row.percentOfLimit.toFixed(1)}%
										</span>
									))}
								</div>
							) : null}
						</div>
					) : null}

					<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-xs text-text-secondary tabular-nums">
						<span>最近成功检测：{formatTime(snapshot?.lastSuccessfulPollAtEpochMs)}</span>
						<span>下次计划检测：{formatTime(snapshot?.nextScheduledPollAtEpochMs)}</span>
						<span>探针 PID：{snapshot?.probePid ?? "未运行"}</span>
					</div>

					{/* Collapsible Settings */}
					<div className="border-t border-border pt-2">
						<button
							type="button"
							onClick={() => setSettingsExpanded((prev) => !prev)}
							className="flex items-center gap-1 text-xs font-medium text-text-secondary hover:text-text-primary cursor-pointer"
						>
							{settingsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
							<Settings size={13} />
							监测参数设置（轮询 {snapshot?.settings.pollIntervalMinutes ?? 5}m · 宽限{" "}
							{snapshot?.settings.localActivityGraceWindowMinutes ?? 5}m · 周额度增长{" "}
							{snapshot?.settings.minimumAlertDeltaPercent ?? 0.5} 个百分点）
						</button>
						{settingsExpanded ? (
							<div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
								<label className="space-y-1 text-xs">
									<span className="block text-text-secondary">轮询间隔（分钟，1-60）</span>
									<input
										type="number"
										min={1}
										max={60}
										aria-label="轮询间隔"
										value={intervalMinutesDraft}
										onChange={(event) => setIntervalMinutesDraft(event.target.value)}
										className="w-full rounded border border-border bg-surface-1 px-2 py-1 text-xs text-text-primary"
									/>
								</label>
								<label className="space-y-1 text-xs">
									<span className="block text-text-secondary">本机宽限期（分钟，1-30）</span>
									<input
										type="number"
										min={1}
										max={30}
										aria-label="本机宽限期"
										value={graceMinutesDraft}
										onChange={(event) => setGraceMinutesDraft(event.target.value)}
										className="w-full rounded border border-border bg-surface-1 px-2 py-1 text-xs text-text-primary"
									/>
								</label>
								<label className="space-y-1 text-xs">
									<span className="block text-text-secondary">周额度告警阈值（百分点）</span>
									<input
										type="number"
										step="0.1"
										min={0.1}
										max={20}
										aria-label="周额度告警阈值（百分点）"
										value={thresholdPercentDraft}
										onChange={(event) => setThresholdPercentDraft(event.target.value)}
										className="w-full rounded border border-border bg-surface-1 px-2 py-1 text-xs text-text-primary"
									/>
								</label>
								<div className="sm:col-span-3 flex justify-end">
									<Button
										variant="primary"
										size="sm"
										disabled={isSavingSettings}
										onClick={() => void handleSaveSettings()}
									>
										保存参数
									</Button>
								</div>
							</div>
						) : null}
					</div>
				</section>

				<div className="grid items-start gap-5 @4xl:grid-cols-2">
					{/* Section 2: Anomalies */}
					<section className="space-y-2.5">
						<div className="flex items-center justify-between gap-2">
							<h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-text-secondary">
								{historyOnly ? "历史异常记录" : "异常增长告警"}
								{showActiveAlert ? (
									<span className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-status-red px-1.5 py-0.5 text-[11px] font-semibold text-white">
										{effectiveOpenAnomalyCount}
									</span>
								) : null}
							</h3>
							{showActiveAlert ? (
								<Button
									variant="ghost"
									size="sm"
									icon={<CheckCheck size={14} />}
									onClick={() => void handleAcknowledgeAll()}
								>
									全部确认
								</Button>
							) : null}
						</div>

						{anomalies.length === 0 ? (
							<p className="rounded-lg border border-border bg-surface-2 px-3 py-3 text-xs text-text-secondary">
								暂无异常记录。本机无 Claude Code 执行活动时，周额度用量增长达到阈值或产生额外扣费会触发提醒。
							</p>
						) : (
							<div className="space-y-2">
								{anomalies.map((anomaly) => {
									const isOpen = anomaly.status === "open";
									return (
										<div
											key={anomaly.anomalyId}
											data-testid={`claude-usage-anomaly-${anomaly.anomalyId}`}
											className={cn(
												"space-y-2 rounded-lg border p-3 text-xs",
												isOpen && !historyOnly
													? "border-status-red/60 bg-status-red/10"
													: "border-border bg-surface-2 opacity-80",
											)}
										>
											<div className="flex flex-wrap items-start justify-between gap-2">
												<div className="space-y-0.5">
													<div className="flex items-center gap-1.5 font-semibold text-text-primary">
														{isOpen && !historyOnly ? (
															<ShieldAlert size={14} className="text-status-red shrink-0" />
														) : null}
														<span>{anomaly.summaryText}</span>
													</div>
													<div className="text-[11px] text-text-secondary tabular-nums">
														检测时间：{formatTime(anomaly.detectedAtEpochMs)}
														{anomaly.previousSampledAtEpochMs
															? ` · 对比时段：${formatTime(anomaly.previousSampledAtEpochMs)} → ${formatTime(anomaly.detectedAtEpochMs)}`
															: ""}
													</div>
												</div>
												{isOpen && !historyOnly ? (
													<div className="flex items-center gap-1">
														<Button
															variant="default"
															size="sm"
															icon={<Check size={13} />}
															onClick={() =>
																void handleAcknowledgeAnomaly(anomaly.anomalyId, "acknowledged")
															}
														>
															确认已阅
														</Button>
														<Button
															variant="ghost"
															size="sm"
															onClick={() =>
																void handleAcknowledgeAnomaly(anomaly.anomalyId, "dismissed")
															}
														>
															忽略
														</Button>
													</div>
												) : (
													<span className="rounded border border-border bg-surface-1 px-1.5 py-0.5 text-[11px] text-text-secondary">
														{anomaly.status === "historical"
															? "仅历史记录"
															: isOpen
																? "未确认"
																: anomaly.status === "acknowledged"
																	? "已确认"
																	: "已忽略"}
													</span>
												)}
											</div>

											{anomaly.note ? (
												<p className="text-[11px] text-text-secondary">备注：{anomaly.note}</p>
											) : null}

											{anomaly.breakdownDeltas.length > 0 ? (
												<div className="flex flex-wrap items-center gap-1.5 text-[11px] text-text-secondary">
													<span>渠道变化：</span>
													{anomaly.breakdownDeltas.map((delta) => (
														<span
															key={delta.key}
															className="rounded border border-border bg-surface-1 px-1.5 py-0.5 tabular-nums"
														>
															{delta.displayName} {delta.deltaPercentOfLimit >= 0 ? "+" : ""}
															{delta.deltaPercentOfLimit.toFixed(1)}%
														</span>
													))}
												</div>
											) : null}

											<div className="rounded border border-border/70 bg-surface-1/70 px-2.5 py-1.5 text-[11px] text-text-secondary tabular-nums">
												本机活动核查（宽限{" "}
												{Math.round(anomaly.localActivityEvidence.graceWindowMs / 60_000)}
												m）： Kanban 活跃会话{" "}
												{anomaly.localActivityEvidence.kanbanActiveClaudeSessions.length} · 本地 JSONL
												推理写入 {anomaly.localActivityEvidence.localTranscriptUsageFiles.length} ·
												非探针活跃进程 {anomaly.localActivityEvidence.nonProbeActiveClaudeProcessCount} ·
												纯空闲挂机进程 {anomaly.localActivityEvidence.nonProbeIdleClaudeProcessCount}
											</div>
										</div>
									);
								})}
							</div>
						)}
					</section>

					{/* Section 3: Sample Timeline */}
					<section className="space-y-2">
						<div className="flex items-center justify-between">
							<h3 className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
								近期采样历史（最近 {samples.length} 条）
							</h3>
							{isLoadingHistory ? <span className="text-xs text-text-tertiary">刷新中…</span> : null}
						</div>
						{samples.length === 0 ? (
							<p className="rounded-lg border border-border bg-surface-2 px-3 py-3 text-xs text-text-secondary">
								尚无采样记录。
							</p>
						) : (
							<div className="max-h-[55dvh] divide-y divide-border overflow-y-auto rounded-lg border border-border bg-surface-2">
								{samples.map((sample) => (
									<div
										key={sample.sampleId}
										className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs tabular-nums"
									>
										<div className="flex items-center gap-2">
											<span className="text-text-secondary">{formatTime(sample.sampledAtEpochMs)}</span>
											<span
												className={cn(
													"rounded px-1.5 py-0.5 text-[11px] font-medium",
													sample.classification === "unexplained_increase" &&
														!historyOnly &&
														openAnomaliesInList.some((item) => item.anomalyId === sample.anomalyId)
														? "bg-status-red/15 text-status-red"
														: sample.classification === "explained_local_activity" ||
																sample.classification === "explained_peer_activity"
															? "bg-accent/15 text-accent"
															: "bg-surface-3 text-text-secondary",
												)}
											>
												{CLASSIFICATION_LABEL_BY_CODE[sample.classification]}
											</span>
										</div>
										<div className="flex items-center gap-3 text-text-secondary">
											<span>
												本周{" "}
												<strong className="text-text-primary">
													{formatPercentValue(
														sample.reading.sevenDay?.utilizationPercent,
														sample.reading.sevenDay?.isPrecise,
													)}
												</strong>
											</span>
											<Tooltip
												content={
													sample.reading.source === "claude_json_cache"
														? "采样来源：本地 cache"
														: "采样来源：PTY 探针"
												}
											>
												<span
													role="img"
													className="inline-flex items-center text-text-tertiary"
													aria-label={sample.reading.source === "claude_json_cache" ? "cache" : "pty"}
												>
													{sample.reading.source === "claude_json_cache" ? (
														<Database size={12} aria-hidden="true" />
													) : (
														<Terminal size={12} aria-hidden="true" />
													)}
												</span>
											</Tooltip>
										</div>
									</div>
								))}
							</div>
						)}
					</section>
				</div>
			</DialogBody>
		</Dialog>
	);
}
