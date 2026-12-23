import { Coins } from "lucide-react";
import {
	formatDailyWorkProgressCostUsd,
	formatDailyWorkProgressTokenCount,
} from "@/components/daily-work-progress-token-usage-heatmap";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import type {
	DailyWorkProgressTokenUsageController,
	DailyWorkProgressTokenUsageDeviceScope,
	DailyWorkProgressTokenUsageWindow,
} from "@/hooks/use-daily-work-progress-token-usage";
import type {
	RuntimeDailyWorkProgressTokenUsagePeerAggregation,
	RuntimeDailyWorkProgressTokenUsagePeerEntry,
	RuntimeDailyWorkProgressTokenUsageProviderBreakdown,
} from "@/runtime/types";

const WINDOW_LABELS: Record<DailyWorkProgressTokenUsageWindow, string> = {
	today: "今日",
	"24h": "近 24 小时",
	"6h": "近 6 小时",
	"1h": "近 1 小时",
};
const DEVICE_SCOPE_LABELS: Record<DailyWorkProgressTokenUsageDeviceScope, string> = {
	all_devices: "全部设备",
	local_only: "仅本机",
};
const CODING_PLAN_HARNESS_BY_PROVIDER: Record<string, string> = {
	anthropic: "Claude Code",
	openai: "Codex",
	antigravity: "Antigravity",
	"kimi-code": "Kimi Code",
};

export function describeDailyWorkProgressTokenUsageProvider(
	provider: RuntimeDailyWorkProgressTokenUsageProviderBreakdown,
): string {
	const harness = provider.providerId.startsWith("omp:")
		? "oh-my-pi"
		: provider.providerId.startsWith("kimi-custom:")
			? "Kimi 自定义"
			: CODING_PLAN_HARNESS_BY_PROVIDER[provider.providerId];
	return [
		provider.providerDisplayName,
		harness ? `（${harness}${provider.planLabel ? ` · ${provider.planLabel} 套餐` : ""}）` : provider.planLabel,
	].join("");
}

/** 缓存命中率：命中缓存输入 / 全部输入（未缓存输入 + cache write + cache read）。 */
export function formatDailyWorkProgressCacheHitRate(inputTokens: number, cacheReadInputTokens: number): string | null {
	const totalInput = inputTokens + cacheReadInputTokens;
	if (totalInput <= 0) return null;
	if (cacheReadInputTokens <= 0) return "0%";
	if (cacheReadInputTokens >= totalInput) return "100%";
	const percentage = Math.round((cacheReadInputTokens / totalInput) * 100);
	if (percentage <= 0) return "<1%";
	if (percentage >= 100) return ">99%";
	return `${percentage}%`;
}

export interface DailyWorkProgressProviderShareResult {
	basis: "cost" | "tokens";
	shares: number[];
}

/** 按等效费用占比计算各 Provider 宽度百分比（0–100）；存在未定价用量或总费用为 0 时回退按 token 总量占比。 */
export function calculateDailyWorkProgressProviderShares(
	providers: readonly Pick<
		RuntimeDailyWorkProgressTokenUsageProviderBreakdown,
		"estimatedCostUsd" | "totalTokens" | "unpricedTokens"
	>[],
): DailyWorkProgressProviderShareResult {
	const hasUnpricedTokens = providers.some((provider) => provider.unpricedTokens > 0);
	const totalCost = providers.reduce((sum, provider) => sum + Math.max(0, provider.estimatedCostUsd), 0);
	if (!hasUnpricedTokens && totalCost > 0) {
		return {
			basis: "cost",
			shares: providers.map((provider) =>
				Math.min(100, Math.max(0, (Math.max(0, provider.estimatedCostUsd) / totalCost) * 100)),
			),
		};
	}
	const totalTokens = providers.reduce((sum, provider) => sum + Math.max(0, provider.totalTokens), 0);
	if (totalTokens > 0) {
		return {
			basis: "tokens",
			shares: providers.map((provider) =>
				Math.min(100, Math.max(0, (Math.max(0, provider.totalTokens) / totalTokens) * 100)),
			),
		};
	}
	return { basis: "tokens", shares: providers.map(() => 0) };
}

export function formatDailyWorkProgressTokenPriceNote(asOfDate: string): string {
	return `等效 API 价格（价目 ${asOfDate}，按公开标价换算，不是账单）`;
}

function formatPeerSnapshotTime(epochMs: number, timeZone?: string): string {
	try {
		return new Intl.DateTimeFormat("zh-CN", {
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
			...(timeZone ? { timeZone } : {}),
		}).format(new Date(epochMs));
	} catch {
		return new Intl.DateTimeFormat("zh-CN", {
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		}).format(new Date(epochMs));
	}
}

export function formatDailyWorkProgressPeerStatusLabel(
	peer: Pick<RuntimeDailyWorkProgressTokenUsagePeerEntry, "status" | "capturedAtEpochMs">,
	timeZone?: string,
): string {
	if (peer.status === "live") return "在线";
	if (peer.status === "cached_offline") {
		return peer.capturedAtEpochMs !== null
			? `离线缓存 ${formatPeerSnapshotTime(peer.capturedAtEpochMs, timeZone)}`
			: "离线缓存";
	}
	if (peer.status === "unsupported") return "待升级";
	if (peer.status === "disabled") return "已关闭";
	return "不可达";
}

export function describeDailyWorkProgressPeerEntry(
	peer: RuntimeDailyWorkProgressTokenUsagePeerEntry,
	timeZone?: string,
): string {
	const parts = [`${peer.displayName}：${formatDailyWorkProgressPeerStatusLabel(peer, timeZone)}`];
	if (peer.priceSnapshotAsOfDate) parts.push(`价目 ${peer.priceSnapshotAsOfDate}`);
	if (peer.reason) parts.push(peer.reason);
	return parts.join(" · ");
}

function peerStatusDotClassName(status: RuntimeDailyWorkProgressTokenUsagePeerEntry["status"]): string {
	if (status === "live") return "bg-status-green";
	if (status === "cached_offline") return "bg-status-orange";
	return "bg-text-secondary/50";
}

export function countDailyWorkProgressContributingDevices(
	peerAggregation: RuntimeDailyWorkProgressTokenUsagePeerAggregation,
): number {
	const localContributed =
		peerAggregation.scope !== "single_peer" &&
		(peerAggregation.localStatus === undefined || peerAggregation.localStatus === "ready")
			? 1
			: 0;
	if (peerAggregation.scope === "local_only") return localContributed;
	const contributingPeers = peerAggregation.peers.filter(
		(peer) => peer.status === "live" || peer.status === "cached_offline",
	).length;
	return localContributed + contributingPeers;
}

function DailyWorkProgressTokenUsageDeviceBar({ tokenUsage }: { tokenUsage: DailyWorkProgressTokenUsageController }) {
	const summary = tokenUsage.summary;
	const peerAggregation = summary?.peerAggregation;
	if (!summary || !peerAggregation || peerAggregation.peers.length === 0) return null;
	const canToggleDeviceScope = summary.workspaceId === null && peerAggregation.scope !== "single_peer";
	const localStatus = peerAggregation.localStatus ?? "ready";
	const localStatusLabel = localStatus === "disabled" ? "已关闭" : localStatus === "unavailable" ? "不可用" : null;
	return (
		<div
			data-verification-anchor="daily-work-progress-token-usage-device-bar"
			className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-text-secondary"
		>
			{canToggleDeviceScope ? (
				<div
					role="radiogroup"
					aria-label="token 统计设备范围"
					className="inline-flex shrink-0 items-center gap-0.5 rounded bg-surface-2/60 p-0.5"
				>
					{(Object.keys(DEVICE_SCOPE_LABELS) as DailyWorkProgressTokenUsageDeviceScope[]).map((scope) => (
						<button
							key={scope}
							type="button"
							role="radio"
							aria-checked={tokenUsage.deviceScope === scope}
							onClick={() => tokenUsage.selectDeviceScope(scope)}
							className={cn(
								"rounded px-1.5 py-0.5 text-[10px] text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent",
								tokenUsage.deviceScope === scope && "bg-surface-3 text-text-primary",
							)}
						>
							{DEVICE_SCOPE_LABELS[scope]}
						</button>
					))}
				</div>
			) : null}
			{peerAggregation.scope !== "local_only" ? (
				<ul className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="参与汇总的设备状态">
					{peerAggregation.scope === "all_devices" ? (
						<li
							data-local-token-usage-status={localStatus}
							title={
								localStatusLabel
									? `${peerAggregation.localInstanceDisplayName}（本机）：${localStatusLabel}`
									: `${peerAggregation.localInstanceDisplayName}（本机）· 价目 ${summary.priceSnapshot.asOfDate}`
							}
							className="inline-flex max-w-48 items-center gap-1 rounded bg-surface-2/50 px-1.5 py-0.5"
						>
							<span
								className={cn(
									"h-1.5 w-1.5 shrink-0 rounded-full",
									localStatus === "ready" ? "bg-status-green" : "bg-text-secondary/50",
								)}
								aria-hidden="true"
							/>
							<span className="truncate text-text-primary">{peerAggregation.localInstanceDisplayName}</span>
							<span className="shrink-0">{localStatusLabel ? `本机 · ${localStatusLabel}` : "本机"}</span>
						</li>
					) : null}
					{peerAggregation.peers.map((peer) => (
						<li
							key={peer.persistentKanbanInstanceId}
							data-peer-token-usage-status={peer.status}
							title={describeDailyWorkProgressPeerEntry(peer, summary.timeZone)}
							className="inline-flex max-w-56 items-center gap-1 rounded bg-surface-2/50 px-1.5 py-0.5"
						>
							<span
								className={cn("h-1.5 w-1.5 shrink-0 rounded-full", peerStatusDotClassName(peer.status))}
								aria-hidden="true"
							/>
							<span className="truncate text-text-primary">{peer.displayName}</span>
							{peer.status !== "live" ? (
								<span className="shrink-0">
									{formatDailyWorkProgressPeerStatusLabel(peer, summary.timeZone)}
								</span>
							) : null}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

export function DailyWorkProgressTokenUsageSection({
	tokenUsage,
	className,
}: {
	tokenUsage: DailyWorkProgressTokenUsageController;
	className?: string;
}) {
	const { summary, displayed } = tokenUsage;
	if (!summary || !displayed)
		return (
			<section
				aria-label="token 用量"
				data-verification-anchor="daily-work-progress-token-usage"
				className={cn("flex min-w-0 flex-col gap-2", className)}
			>
				<div className="flex min-w-0 items-center gap-1.5">
					<Coins size={13} className="text-accent" aria-hidden="true" />
					<h3 className="text-xs font-semibold text-text-primary">Token 用量</h3>
				</div>
				<p className="text-xs text-text-secondary" role="status">
					{tokenUsage.error ?? "正在读取 token 用量…"}
				</p>
			</section>
		);
	if (summary.status !== "ready")
		return (
			<section
				aria-label="token 用量"
				data-verification-anchor="daily-work-progress-token-usage"
				className={cn("flex min-w-0 flex-col gap-2", className)}
			>
				<div className="flex min-w-0 items-center gap-1.5">
					<Coins size={13} className="text-accent" aria-hidden="true" />
					<h3 className="text-xs font-semibold text-text-primary">Token 用量</h3>
				</div>
				<DailyWorkProgressTokenUsageDeviceBar tokenUsage={tokenUsage} />
				<p className="text-xs text-text-secondary">{summary.unavailableReason ?? "token 用量暂不可用"}</p>
			</section>
		);
	const { total, providers } = displayed;
	const priceNote = formatDailyWorkProgressTokenPriceNote(summary.priceSnapshot.asOfDate);
	const cacheHitRate = formatDailyWorkProgressCacheHitRate(total.inputTokens, total.cacheReadInputTokens);
	const orderedProviders = providers.some((provider) => provider.unpricedTokens > 0)
		? [...providers].sort((a, b) => b.totalTokens - a.totalTokens || b.estimatedCostUsd - a.estimatedCostUsd)
		: providers;
	const { basis: providerShareBasis, shares: providerShares } =
		calculateDailyWorkProgressProviderShares(orderedProviders);
	return (
		<section
			aria-label="token 用量"
			data-verification-anchor="daily-work-progress-token-usage"
			className={cn("flex min-w-0 flex-col gap-2", className)}
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<div className="flex items-center gap-1.5">
					<Coins size={13} className="text-accent" aria-hidden="true" />
					<h3 className="text-xs font-semibold text-text-primary">Token 用量</h3>
				</div>
				<div role="radiogroup" aria-label="token 统计时间范围" className="ml-auto flex items-center gap-0.5">
					{(Object.keys(WINDOW_LABELS) as DailyWorkProgressTokenUsageWindow[]).map((window) => (
						<button
							key={window}
							type="button"
							role="radio"
							aria-checked={tokenUsage.selectedWindow === window}
							onClick={() => tokenUsage.selectWindow(window)}
							className={cn(
								"rounded px-1.5 py-0.5 text-[11px] text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent",
								tokenUsage.selectedWindow === window && "bg-surface-3 text-text-primary",
							)}
						>
							{WINDOW_LABELS[window]}
						</button>
					))}
				</div>
			</div>
			<DailyWorkProgressTokenUsageDeviceBar tokenUsage={tokenUsage} />
			<div className="flex min-w-0 flex-wrap items-end gap-x-5 gap-y-2">
				<div className="min-w-0">
					<p className="text-[11px] text-text-secondary">总量</p>
					<p className="font-mono text-xl font-semibold tabular-nums text-text-primary">
						{formatDailyWorkProgressTokenCount(total.totalTokens)}
						<span className="ml-1 text-xs font-normal text-text-secondary">tokens</span>
					</p>
				</div>
				<div className="min-w-0" title={priceNote}>
					<p className="text-[11px] text-text-secondary">等效 API 价格</p>
					<p className="font-mono text-xl font-semibold tabular-nums text-text-primary">
						{formatDailyWorkProgressCostUsd(total.estimatedCostUsd)}
						{total.unpricedTokens > 0 ? (
							<span className="ml-1 text-xs font-normal text-text-secondary">起</span>
						) : null}
					</p>
				</div>
				<dl className="grid min-w-0 grid-cols-3 gap-x-4 text-[11px]">
					<div title="未缓存输入加缓存写入（cache write）">
						<dt className="text-text-secondary">Input</dt>
						<dd className="font-mono tabular-nums text-text-primary">
							{formatDailyWorkProgressTokenCount(total.inputTokens)}
						</dd>
					</div>
					<div
						title={
							cacheHitRate
								? `命中缓存的输入（cache read）· 占全部输入 ${cacheHitRate}`
								: "命中缓存的输入（cache read）"
						}
					>
						<dt className="text-text-secondary">Cache read</dt>
						<dd className="flex items-baseline gap-1 font-mono tabular-nums text-text-primary">
							<span>{formatDailyWorkProgressTokenCount(total.cacheReadInputTokens)}</span>
							{cacheHitRate ? (
								<span className="text-[10px] text-text-secondary" data-cache-hit-rate={cacheHitRate}>
									{cacheHitRate}
								</span>
							) : null}
						</dd>
					</div>
					<div title={`含 reasoning ${formatDailyWorkProgressTokenCount(total.reasoningOutputTokens)}`}>
						<dt className="text-text-secondary">Output</dt>
						<dd className="font-mono tabular-nums text-text-primary">
							{formatDailyWorkProgressTokenCount(total.outputTokens)}
						</dd>
					</div>
				</dl>
			</div>
			{tokenUsage.selectedWindow === "today" && summary.sevenDayAverage ? (
				<p className="text-[11px] text-text-secondary">
					近 7 个工作日日均 {formatDailyWorkProgressTokenCount(summary.sevenDayAverage.totalTokens)} ·{" "}
					{formatDailyWorkProgressCostUsd(summary.sevenDayAverage.estimatedCostUsd)}
				</p>
			) : null}
			{orderedProviders.length ? (
				<ul
					className="flex min-w-0 flex-col gap-1"
					aria-label="按 Coding Plan Provider 拆分"
					data-provider-share-basis={providerShareBasis}
				>
					{orderedProviders.map((provider, index) => {
						const share = providerShares[index] ?? 0;
						const barWidth = share > 0 ? Math.max(2, share) : 0;
						const hasUnpriced = provider.unpricedTokens > 0;
						return (
							<li
								key={`${provider.providerId}:${provider.planLabel}`}
								title={
									providerShareBasis === "tokens"
										? "含未定价模型用量，排序与背景占比条按 token 总量计算"
										: "背景占比条按等效 API 价格计算"
								}
								className="relative flex min-w-0 items-center gap-2 overflow-hidden rounded bg-surface-2/40 px-1.5 py-0.5 text-[11px] text-text-secondary"
							>
								{barWidth > 0 ? (
									<span
										aria-hidden="true"
										className="pointer-events-none absolute inset-y-0 left-0 rounded bg-accent/15"
										style={{ width: `${barWidth}%` }}
									/>
								) : null}
								<AgentBrandIcon agentId={provider.providerId} size={13} className="relative" />
								<span className="relative min-w-0 truncate">
									{describeDailyWorkProgressTokenUsageProvider(provider)}
								</span>
								<span className="relative ml-auto shrink-0 font-mono tabular-nums">
									{formatDailyWorkProgressTokenCount(provider.totalTokens)}
								</span>
								<span className="relative min-w-[4.5rem] shrink-0 whitespace-nowrap text-right font-mono tabular-nums text-text-primary">
									{formatDailyWorkProgressCostUsd(provider.estimatedCostUsd)}
									{hasUnpriced ? <span className="ml-0.5 text-[10px] text-text-secondary">起</span> : null}
								</span>
							</li>
						);
					})}
				</ul>
			) : (
				<p className="text-[11px] text-text-secondary">
					{WINDOW_LABELS[tokenUsage.selectedWindow]}还没有看板任务会话的用量。
				</p>
			)}
			{tokenUsage.error ? (
				<p role="status" className="text-[11px] text-text-secondary">
					{tokenUsage.error}当前显示上一次读到的记录。
				</p>
			) : null}
		</section>
	);
}
