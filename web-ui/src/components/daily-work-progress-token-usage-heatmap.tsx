import { shiftDailyWorkProgressCalendarDate } from "@runtime-daily-work-progress-work-day";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/components/ui/cn";
import type { DailyWorkProgressTokenUsageHeatmapMeasure } from "@/hooks/use-daily-work-progress-token-usage";
import type { RuntimeDailyWorkProgressTokenUsageSummary } from "@/runtime/types";

const WEEK_COUNT = 53;
const TOOLTIP_MAXIMUM_WIDTH_PX = 280;
const TOOLTIP_ESTIMATED_HEIGHT_PX = 72;

/** 最近一个会裁剪纵向溢出的祖先的可见上沿；没有时为视口顶部。 */
function readVisibleTopEdge(element: Element | null): number {
	for (let current = element; current; current = current.parentElement) {
		const overflowY = getComputedStyle(current).overflowY;
		if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden")
			return current.getBoundingClientRect().top;
	}
	return 0;
}
const WEEKDAY_LABELS = ["一", "", "三", "", "五", "", "日"];
export const DAILY_WORK_PROGRESS_TOKEN_USAGE_HEATMAP_MEASURE_LABELS: Record<
	DailyWorkProgressTokenUsageHeatmapMeasure,
	string
> = {
	cost: "等效费用",
	total: "token 总量",
	input_output: "仅输入与输出",
};
// 单色相顺序色阶：主题强调色与卡片底色按比例混合，随主题切换；深色主题下自然是「暗→亮」。
const LEVEL_BACKGROUNDS = [
	"var(--color-surface-3)",
	"color-mix(in oklab, var(--color-accent) 30%, var(--color-surface-2))",
	"color-mix(in oklab, var(--color-accent) 55%, var(--color-surface-2))",
	"color-mix(in oklab, var(--color-accent) 78%, var(--color-surface-2))",
	"var(--color-accent)",
];

type DailySeriesEntry = RuntimeDailyWorkProgressTokenUsageSummary["dailySeries"][number];
export interface DailyWorkProgressTokenUsageHeatmapCell {
	dateKey: string;
	entry: DailySeriesEntry | null;
	level: number;
	/** 早于有记录的第一天。 */
	beforeCoverage: boolean;
	/** 本周今天之后的日子，不绘制。 */
	future: boolean;
}

export function readDailyWorkProgressTokenUsageHeatmapMeasureValue(
	entry: DailySeriesEntry | null,
	measure: DailyWorkProgressTokenUsageHeatmapMeasure,
): number {
	if (!entry) return 0;
	return measure === "cost"
		? entry.estimatedCostUsd
		: measure === "total"
			? entry.totalTokens
			: entry.inputOutputTokens;
}

/** 列为周（周一开始），行为周一到周日；分级按非零日的四分位，零值单独一级。 */
export function buildDailyWorkProgressTokenUsageHeatmapCells(
	summary: Pick<RuntimeDailyWorkProgressTokenUsageSummary, "dateKey" | "dailySeries" | "coverageStartDateKey">,
	measure: DailyWorkProgressTokenUsageHeatmapMeasure,
): DailyWorkProgressTokenUsageHeatmapCell[][] {
	const weekdayIndex = (new Date(`${summary.dateKey}T12:00:00Z`).getUTCDay() + 6) % 7;
	const firstDateKey = shiftDailyWorkProgressCalendarDate(summary.dateKey, -weekdayIndex - (WEEK_COUNT - 1) * 7);
	const entries = new Map(summary.dailySeries.map((entry) => [entry.dateKey, entry]));
	const nonZeroValues = summary.dailySeries
		.filter((entry) => entry.dateKey >= firstDateKey && entry.dateKey <= summary.dateKey)
		.map((entry) => readDailyWorkProgressTokenUsageHeatmapMeasureValue(entry, measure))
		.filter((value) => value > 0)
		.sort((a, b) => a - b);
	// 阈值取非零日的四分位（按 (n-1)·f 取样）；严格大于才升级，最大的那一档总能到达最深色。
	const quantile = (fraction: number) => nonZeroValues[Math.floor((nonZeroValues.length - 1) * fraction)] ?? 0;
	const thresholds = [quantile(0.25), quantile(0.5), quantile(0.75)];
	const maximum = nonZeroValues.at(-1) ?? 0;
	// 最大的那一天总是最深色；只有一个非零日时也一样。
	const levelOf = (value: number) =>
		value <= 0 ? 0 : value >= maximum ? 4 : 1 + thresholds.filter((threshold) => value > threshold).length;
	return Array.from({ length: WEEK_COUNT }, (_, week) =>
		Array.from({ length: 7 }, (_, day) => {
			const dateKey = shiftDailyWorkProgressCalendarDate(firstDateKey, week * 7 + day);
			const entry = entries.get(dateKey) ?? null;
			return {
				dateKey,
				entry,
				// 按费用着色时，全部来自未定价模型的日子费用为 0，但有用量：最浅一级，不与零用量同色。
				level:
					measure === "cost" && entry && entry.estimatedCostUsd === 0 && entry.unpricedTokens > 0
						? 1
						: levelOf(readDailyWorkProgressTokenUsageHeatmapMeasureValue(entry, measure)),
				beforeCoverage: summary.coverageStartDateKey === null || dateKey < summary.coverageStartDateKey,
				future: dateKey > summary.dateKey,
			};
		}),
	);
}

export function formatDailyWorkProgressTokenCount(value: number): string {
	return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}
export function formatDailyWorkProgressCostUsd(value: number): string {
	if (value > 0 && value < 0.01) return "<$0.01";
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: value >= 100 ? 0 : 2,
	}).format(value);
}
function describeCell(cell: DailyWorkProgressTokenUsageHeatmapCell): string {
	if (cell.beforeCoverage && !cell.entry) return `${cell.dateKey} · 无记录`;
	return [
		cell.dateKey,
		`等效费用 ${formatDailyWorkProgressCostUsd(cell.entry?.estimatedCostUsd ?? 0)}`,
		`总量 ${formatDailyWorkProgressTokenCount(cell.entry?.totalTokens ?? 0)}`,
		`输入与输出 ${formatDailyWorkProgressTokenCount(cell.entry?.inputOutputTokens ?? 0)}`,
		...(cell.entry?.unpricedTokens
			? [`含未定价 ${formatDailyWorkProgressTokenCount(cell.entry.unpricedTokens)}`]
			: []),
	].join(" · ");
}

export function DailyWorkProgressTokenUsageHeatmap({
	summary,
	measure,
	onSelectMeasure,
}: {
	summary: RuntimeDailyWorkProgressTokenUsageSummary;
	measure: DailyWorkProgressTokenUsageHeatmapMeasure;
	onSelectMeasure: (measure: DailyWorkProgressTokenUsageHeatmapMeasure) => void;
}) {
	const weeks = useMemo(() => buildDailyWorkProgressTokenUsageHeatmapCells(summary, measure), [summary, measure]);
	const [hovered, setHovered] = useState<{
		cell: DailyWorkProgressTokenUsageHeatmapCell;
		left: number;
		top: number;
		placement: "above" | "below";
	} | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const rootRef = useRef<HTMLDivElement>(null);
	// 窄屏横向滚动时默认停在最近几周。
	useLayoutEffect(() => {
		const element = scrollRef.current;
		if (element) element.scrollLeft = element.scrollWidth;
	}, []);
	const monthStartColumns = weeks.map((week) => week.find((cell) => cell.dateKey.endsWith("-01")));
	const monthLabels = monthStartColumns.map((firstOfMonth, index) => {
		if (firstOfMonth) return `${Number(firstOfMonth.dateKey.slice(5, 7))}月`;
		// 第一列补标所在月份，但紧接着就换月时省略，避免两个标签挤在一起。
		return index === 0 && !monthStartColumns.slice(1, 4).some(Boolean)
			? `${Number(weeks[0]?.[0]?.dateKey.slice(5, 7))}月`
			: "";
	});
	const daysWithUsage = summary.dailySeries.filter((entry) => entry.totalTokens > 0);
	return (
		<div
			ref={rootRef}
			className="relative flex min-w-0 flex-col gap-1.5"
			data-verification-anchor="daily-work-progress-token-usage-heatmap"
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<span className="text-[11px] text-text-secondary">近一年 · 每格一个工作日</span>
				<div role="radiogroup" aria-label="格子图着色依据" className="ml-auto flex items-center gap-0.5">
					{(
						Object.keys(
							DAILY_WORK_PROGRESS_TOKEN_USAGE_HEATMAP_MEASURE_LABELS,
						) as DailyWorkProgressTokenUsageHeatmapMeasure[]
					).map((option) => (
						<button
							key={option}
							type="button"
							role="radio"
							aria-checked={measure === option}
							onClick={() => onSelectMeasure(option)}
							className={cn(
								"rounded px-1.5 py-0.5 text-[11px] text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent",
								measure === option && "bg-surface-3 text-text-primary",
							)}
						>
							{DAILY_WORK_PROGRESS_TOKEN_USAGE_HEATMAP_MEASURE_LABELS[option]}
						</button>
					))}
				</div>
			</div>
			<div ref={scrollRef} className="relative overflow-x-auto pb-1">
				<div className="inline-flex flex-col gap-0.5">
					<div className="ml-4 flex gap-0.5 text-[9px] leading-none text-text-secondary" aria-hidden="true">
						{monthLabels.map((label, index) => (
							// 每列一个固定宽度占位，月份文字可溢出到相邻空列。
							<span
								key={weeks[index]?.[0]?.dateKey}
								className="w-2.5 shrink-0 overflow-visible whitespace-nowrap"
							>
								{label}
							</span>
						))}
					</div>
					<div className="flex gap-0.5">
						<div
							className="sticky left-0 z-[1] flex w-3.5 shrink-0 flex-col gap-0.5 bg-surface-1 text-[9px] leading-none text-text-secondary"
							aria-hidden="true"
						>
							{WEEKDAY_LABELS.map((label, index) => (
								<span key={index} className="flex h-2.5 items-center">
									{label}
								</span>
							))}
						</div>
						<div
							role="img"
							aria-label={`近一年 token 用量格子图，按${DAILY_WORK_PROGRESS_TOKEN_USAGE_HEATMAP_MEASURE_LABELS[measure]}着色，${daysWithUsage.length} 个工作日有用量`}
							className="flex gap-0.5"
							onPointerLeave={() => setHovered(null)}
						>
							{weeks.map((week) => (
								<div key={week[0]?.dateKey} className="flex flex-col gap-0.5">
									{week.map((cell) => (
										<span
											key={cell.dateKey}
											data-date-key={cell.dateKey}
											data-level={cell.future ? undefined : cell.level}
											onPointerEnter={(event) => {
												if (cell.future) return;
												// tooltip 挂在不滚动的根节点上：横向滚动容器会把竖向溢出一并裁掉。
												const target = event.currentTarget.getBoundingClientRect();
												const root = rootRef.current?.getBoundingClientRect();
												// tooltip 最宽 TOOLTIP_MAXIMUM_WIDTH_PX 且不超过根节点，中心点据此限制在根节点之内。
												const width = root?.width ?? 0;
												const halfWidth = Math.min(TOOLTIP_MAXIMUM_WIDTH_PX, width) / 2;
												// 上方放不下（会被外层滚动区域裁掉）时改为向下展开。
												const placement =
													target.top - TOOLTIP_ESTIMATED_HEIGHT_PX <
													readVisibleTopEdge(event.currentTarget.parentElement)
														? "below"
														: "above";
												setHovered({
													cell,
													left: Math.min(
														Math.max(target.left + target.width / 2 - (root?.left ?? 0), halfWidth),
														Math.max(halfWidth, width - halfWidth),
													),
													top:
														placement === "above"
															? target.top - (root?.top ?? 0) - 4
															: target.bottom - (root?.top ?? 0) + 4,
													placement,
												});
											}}
											className={cn(
												"size-2.5 rounded-[2px]",
												cell.future && "invisible",
												cell.beforeCoverage &&
													!cell.entry &&
													"border border-dashed border-border bg-transparent",
												hovered?.cell.dateKey === cell.dateKey && "outline outline-1 outline-text-primary",
											)}
											style={
												cell.beforeCoverage && !cell.entry
													? undefined
													: { background: LEVEL_BACKGROUNDS[cell.level] }
											}
										/>
									))}
								</div>
							))}
						</div>
					</div>
				</div>
			</div>
			{hovered ? (
				<div
					role="tooltip"
					className={cn(
						"pointer-events-none absolute z-10 w-max max-w-full -translate-x-1/2 rounded border border-border bg-surface-2 px-2 py-1 text-[11px] text-text-primary shadow-md",
						hovered.placement === "above" && "-translate-y-full",
					)}
					style={{ left: hovered.left, top: hovered.top, maxWidth: TOOLTIP_MAXIMUM_WIDTH_PX }}
				>
					{hovered.cell.beforeCoverage && !hovered.cell.entry ? (
						<span>{hovered.cell.dateKey} · 无记录</span>
					) : (
						<>
							<span className="font-mono font-semibold tabular-nums">
								{readDailyWorkProgressTokenUsageHeatmapMeasureLabelValue(hovered.cell, measure)}
							</span>
							<span className="ml-1 text-text-secondary">{hovered.cell.dateKey}</span>
							<span className="block text-text-secondary">
								{describeCell(hovered.cell).split(" · ").slice(1).join(" · ")}
							</span>
						</>
					)}
				</div>
			) : null}
			<div className="flex items-center gap-1 text-[10px] text-text-secondary" aria-hidden="true">
				<span>少</span>
				{LEVEL_BACKGROUNDS.map((background) => (
					<span key={background} className="size-2.5 rounded-[2px]" style={{ background }} />
				))}
				<span>多</span>
				<span className="ml-2 inline-flex items-center gap-1">
					<span className="size-2.5 rounded-[2px] border border-dashed border-border" />
					无记录
				</span>
			</div>
			<table className="sr-only">
				<caption>有 token 用量的工作日</caption>
				<thead>
					<tr>
						<th>工作日</th>
						<th>等效费用</th>
						<th>token 总量</th>
						<th>仅输入与输出</th>
					</tr>
				</thead>
				<tbody>
					{daysWithUsage.map((entry) => (
						<tr key={entry.dateKey}>
							<td>{entry.dateKey}</td>
							<td>{formatDailyWorkProgressCostUsd(entry.estimatedCostUsd)}</td>
							<td>{entry.totalTokens}</td>
							<td>{entry.inputOutputTokens}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function readDailyWorkProgressTokenUsageHeatmapMeasureLabelValue(
	cell: DailyWorkProgressTokenUsageHeatmapCell,
	measure: DailyWorkProgressTokenUsageHeatmapMeasure,
): string {
	const value = readDailyWorkProgressTokenUsageHeatmapMeasureValue(cell.entry, measure);
	return measure === "cost" ? formatDailyWorkProgressCostUsd(value) : formatDailyWorkProgressTokenCount(value);
}
