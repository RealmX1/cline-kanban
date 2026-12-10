import { Coins } from "lucide-react";
import {
	DailyWorkProgressTokenUsageHeatmap,
	formatDailyWorkProgressCostUsd,
	formatDailyWorkProgressTokenCount,
} from "@/components/daily-work-progress-token-usage-heatmap";
import { cn } from "@/components/ui/cn";
import type {
	DailyWorkProgressTokenUsageController,
	DailyWorkProgressTokenUsageWindow,
} from "@/hooks/use-daily-work-progress-token-usage";
import type { RuntimeDailyWorkProgressTokenUsageProviderBreakdown } from "@/runtime/types";

const WINDOW_LABELS: Record<DailyWorkProgressTokenUsageWindow, string> = {
	today: "今日",
	"24h": "近 24 小时",
	"6h": "近 6 小时",
	"1h": "近 1 小时",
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

export function DailyWorkProgressTokenUsageSection({
	tokenUsage,
}: {
	tokenUsage: DailyWorkProgressTokenUsageController;
}) {
	const { summary, displayed } = tokenUsage;
	if (!summary || !displayed)
		return (
			<p className="text-xs text-text-secondary" role="status">
				{tokenUsage.error ?? "正在读取 token 用量…"}
			</p>
		);
	if (summary.status !== "ready")
		return <p className="text-xs text-text-secondary">{summary.unavailableReason ?? "token 用量暂不可用"}</p>;
	const { total, providers } = displayed;
	const priceNote = `等效 API 价格（价目 ${summary.priceSnapshot.asOfDate}，按公开标价换算，不是账单）`;
	return (
		<section
			aria-label="token 用量"
			data-verification-anchor="daily-work-progress-token-usage"
			className="flex min-w-0 flex-col gap-2 border-t border-border pt-2"
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Coins size={13} className="text-accent" aria-hidden="true" />
				<h3 className="text-xs font-semibold text-text-primary">Token 用量</h3>
				<div role="radiogroup" aria-label="token 统计时间范围" className="flex items-center gap-0.5">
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
			<div className="flex min-w-0 flex-wrap items-end gap-x-6 gap-y-2">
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
					<div title="命中缓存的输入（cache read）">
						<dt className="text-text-secondary">Cache read</dt>
						<dd className="font-mono tabular-nums text-text-primary">
							{formatDailyWorkProgressTokenCount(total.cacheReadInputTokens)}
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
			{providers.length ? (
				<ul className="flex min-w-0 flex-col gap-0.5" aria-label="按 Coding Plan Provider 拆分">
					{providers.map((provider) => (
						<li
							key={`${provider.providerId}:${provider.planLabel}`}
							className="flex min-w-0 items-center gap-2 text-[11px] text-text-secondary"
						>
							<span className="min-w-0 truncate">{describeDailyWorkProgressTokenUsageProvider(provider)}</span>
							<span className="ml-auto shrink-0 font-mono tabular-nums">
								{formatDailyWorkProgressTokenCount(provider.totalTokens)}
							</span>
							<span className="w-16 shrink-0 text-right font-mono tabular-nums text-text-primary">
								{formatDailyWorkProgressCostUsd(provider.estimatedCostUsd)}
							</span>
						</li>
					))}
				</ul>
			) : (
				<p className="text-[11px] text-text-secondary">
					{WINDOW_LABELS[tokenUsage.selectedWindow]}还没有看板任务会话的用量。
				</p>
			)}
			<DailyWorkProgressTokenUsageHeatmap
				summary={summary}
				measure={tokenUsage.heatmapMeasure}
				onSelectMeasure={tokenUsage.selectHeatmapMeasure}
			/>
			<p className="text-[10px] text-text-secondary">
				{priceNote}。只统计看板任务的主会话与侧会话（含 Claude / Antigravity / Kimi 子代理），不含 Kanban
				后台维护作业。
			</p>
			{tokenUsage.error ? (
				<p role="status" className="text-[11px] text-text-secondary">
					{tokenUsage.error}当前显示上一次读到的记录。
				</p>
			) : null}
			{summary.coverage.warnings.length ? (
				<ul className="flex flex-col gap-0.5 text-[10px] text-text-secondary" aria-label="token 统计覆盖说明">
					{summary.coverage.warnings.map((warning) => (
						<li key={warning}>{warning}</li>
					))}
				</ul>
			) : null}
		</section>
	);
}
