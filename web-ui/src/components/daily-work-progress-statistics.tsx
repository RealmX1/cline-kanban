import {
	formatDailyWorkProgressMinuteOfDay,
	listDailyWorkProgressWorkDayStartMinuteOptions,
} from "@runtime-daily-work-progress-work-day";
import {
	ArrowUpRight,
	CheckCheck,
	ListChecks,
	MessagesSquare,
	Send,
	Sparkles,
	TrendingUp,
	Trophy,
	X,
} from "lucide-react";
import {
	countDailyWorkProgressContributingDevices,
	DailyWorkProgressTokenUsageSection,
	formatDailyWorkProgressTokenPriceNote,
} from "@/components/daily-work-progress-token-usage";
import {
	DailyWorkProgressTokenUsageHeatmap,
	formatDailyWorkProgressTokenCount,
} from "@/components/daily-work-progress-token-usage-heatmap";
import { cn } from "@/components/ui/cn";
import type { DailyWorkProgressStatisticsController } from "@/hooks/use-daily-work-progress-statistics";
import type {
	RuntimeDailyWorkProgressAchievement,
	RuntimeDailyWorkProgressMetric,
	RuntimeDailyWorkProgressSummary,
} from "@/runtime/types";

const METRIC_PRESENTATION = {
	entered_validation: {
		label: "进入 Validation",
		shortLabel: "Validation",
		icon: Send,
		color: "text-status-purple",
		barColor: "bg-status-purple",
		priority: 2,
	},
	entered_done: {
		label: "结案",
		shortLabel: "已结案",
		icon: CheckCheck,
		color: "text-status-green",
		barColor: "bg-status-green",
		priority: 3,
	},
	human_prompt: {
		label: "人工 prompt",
		shortLabel: "Prompt",
		icon: MessagesSquare,
		color: "text-status-blue",
		barColor: "bg-status-blue",
		priority: 1,
	},
} satisfies Record<
	RuntimeDailyWorkProgressMetric,
	{ label: string; shortLabel: string; icon: typeof Send; color: string; barColor: string; priority: number }
>;
const STAGE_CHANGE_METRICS: RuntimeDailyWorkProgressMetric[] = ["entered_validation", "entered_done"];
const PROMPT_METRIC: RuntimeDailyWorkProgressMetric = "human_prompt";
const ALL_METRICS: RuntimeDailyWorkProgressMetric[] = [PROMPT_METRIC, "entered_done", "entered_validation"];
const WORK_DAY_START_OPTIONS = listDailyWorkProgressWorkDayStartMinuteOptions();
const formatCount = (value: number) => value.toLocaleString("zh-CN");

export function calculateDailyWorkProgressMilestoneProgressPercent(
	value: number,
	nextMilestoneValue: number | null,
): number {
	if (nextMilestoneValue === null) return 100;
	if (nextMilestoneValue <= 0 || value <= 0) return 0;
	if (value >= nextMilestoneValue) return 100;
	return Math.min(99, Math.max(1, Math.round((value / nextMilestoneValue) * 100)));
}

export function summarizeDailyWorkProgressHistoryStartDates(
	metrics: readonly Pick<RuntimeDailyWorkProgressSummary["metrics"][number], "metric" | "historyStartDate">[],
): string | null {
	const dated = metrics.filter(
		(metric): metric is { metric: RuntimeDailyWorkProgressMetric; historyStartDate: string } =>
			Boolean(metric.historyStartDate),
	);
	if (!dated.length) return null;
	const missing = metrics.filter((metric) => !metric.historyStartDate);
	const uniqueDates = [...new Set(dated.map((metric) => metric.historyStartDate))];
	if (missing.length === 0 && uniqueDates.length === 1) return `完整记录自 ${uniqueDates[0]}`;
	const groupedByDate = new Map<string, string[]>();
	for (const metric of dated) {
		const labels = groupedByDate.get(metric.historyStartDate) ?? [];
		labels.push(METRIC_PRESENTATION[metric.metric].shortLabel);
		groupedByDate.set(metric.historyStartDate, labels);
	}
	const parts = [...groupedByDate.entries()].map(([date, labels]) => `${labels.join(" · ")} ${date}`);
	const missingSuffix = missing.length
		? `（${missing.map((metric) => METRIC_PRESENTATION[metric.metric].shortLabel).join(" · ")} 等待完整记录）`
		: "";
	return `完整记录自 ${parts.join("；")}${missingSuffix}`;
}

export function describeDailyWorkProgressAchievement(achievement: RuntimeDailyWorkProgressAchievement): string {
	const label = METRIC_PRESENTATION[achievement.metric].label;
	if (achievement.kind === "personal_daily_record")
		return `${label}刷新单日纪录，今天已达 ${formatCount(achievement.value)}`;
	if (achievement.kind === "above_seven_day_average")
		return (
			label +
			"超过近 7 天日均 " +
			(achievement.comparisonValue ?? 0).toLocaleString("zh-CN", { maximumFractionDigits: 1 })
		);
	return (
		"今天已有 " +
		formatCount(achievement.threshold ?? achievement.value) +
		(achievement.metric === "human_prompt"
			? " 次人工 prompt"
			: achievement.metric === "entered_done"
				? " 个任务结案"
				: " 个任务进入 Validation")
	);
}
export function DailyWorkProgressSummaryButton({ progress }: { progress: DailyWorkProgressStatisticsController }) {
	const scope = progress.workspaceId
		? (progress.summary?.projects.find((project) => project.workspaceId === progress.workspaceId)?.projectName ??
			"单项目")
		: "全部项目";
	const readyTokenSummary = progress.tokenUsage.summary?.status === "ready" ? progress.tokenUsage.summary : null;
	const peerAggregation = readyTokenSummary?.peerAggregation;
	const contributingDeviceCount = peerAggregation ? countDailyWorkProgressContributingDevices(peerAggregation) : 0;
	const tokenScopeNote =
		peerAggregation && peerAggregation.peers.length > 0
			? peerAggregation.scope === "all_devices"
				? contributingDeviceCount > 1
					? `（含 ${contributingDeviceCount} 台设备汇总）`
					: peerAggregation.localStatus === undefined || peerAggregation.localStatus === "ready"
						? "（当前仅本机有数据）"
						: "（当前仅 1 台远端设备有数据）"
				: peerAggregation.scope === "local_only"
					? "（仅本机）"
					: ""
			: "";
	return (
		<button
			type="button"
			onClick={progress.toggleExpanded}
			aria-label={`今日进展，${scope}`}
			aria-expanded={progress.isExpanded}
			aria-controls="daily-work-progress-expanded-region"
			data-verification-anchor="daily-work-progress-summary"
			title={`${scope} · 本工作日（${formatDailyWorkProgressMinuteOfDay(progress.workDayStartMinuteOfDay)} 切日）Token 用量${tokenScopeNote}与实际进入各阶段的任务数，同一任务每阶段只计一次`}
			className={cn(
				"inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent",
				progress.isExpanded && "bg-surface-3 text-text-primary",
			)}
		>
			<span
				data-summary-part="token-usage"
				className="inline-flex items-center gap-1 whitespace-nowrap font-mono tabular-nums"
			>
				<TrendingUp size={14} className="text-accent" aria-hidden="true" />
				{readyTokenSummary
					? formatDailyWorkProgressTokenCount(readyTokenSummary.today.totalTokens)
					: progress.tokenUsage.summary || progress.tokenUsage.error
						? "—"
						: "…"}{" "}
				tok
			</span>
			{progress.summary ? (
				<span className="hidden flex-col text-[10px] leading-[11px] tabular-nums lg:flex">
					{ALL_METRICS.map((key) => {
						const metric = progress.summary?.metrics.find((metric) => metric.metric === key);
						const { icon: Icon, label, color } = METRIC_PRESENTATION[key];
						return (
							<span key={key} data-summary-part={key} className="inline-flex items-center gap-1" title={label}>
								<Icon size={10} className={color} aria-hidden="true" />
								{formatCount(metric?.value ?? 0)}
							</span>
						);
					})}
				</span>
			) : null}
		</button>
	);
}

function DailyWorkProgressMetricTile({ metric }: { metric: RuntimeDailyWorkProgressSummary["metrics"][number] }) {
	const presentation = METRIC_PRESENTATION[metric.metric];
	const Icon = presentation.icon;
	const progressPercent = calculateDailyWorkProgressMilestoneProgressPercent(metric.value, metric.nextMilestoneValue);
	return (
		<div className="min-w-0">
			<div className="flex items-center gap-1 text-[11px] text-text-secondary sm:text-xs">
				<Icon size={13} className={cn("shrink-0", presentation.color)} aria-hidden="true" />
				<span className="truncate">{presentation.label}</span>
			</div>
			<p className="mt-1 font-mono text-xl font-semibold tabular-nums text-text-primary">
				{formatCount(metric.value)}
				<span className="ml-1 text-xs font-normal text-text-secondary">
					{metric.metric === "human_prompt" ? "次" : "个"}
				</span>
			</p>
			<div
				className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-surface-3"
				aria-hidden="true"
				data-milestone-progress-percent={progressPercent}
			>
				<div
					className={cn(
						"h-full rounded-full transition-[width] motion-reduce:transition-none",
						presentation.barColor,
					)}
					style={{ width: `${progressPercent}%` }}
				/>
			</div>
			<p className="mt-1 text-[11px] text-text-secondary">
				{metric.nextMilestoneValue
					? "下一站 " +
						formatCount(metric.nextMilestoneValue) +
						" · 差 " +
						formatCount(metric.nextMilestoneValue - metric.value)
					: "今日里程碑全部达成"}
			</p>
			{metric.sevenDayAverage !== null ? (
				<p className="mt-0.5 text-[11px] text-text-secondary">
					日均 {metric.sevenDayAverage.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} · 纪录{" "}
					{formatCount(metric.historicalDailyRecord ?? 0)}
				</p>
			) : null}
		</div>
	);
}

export function DailyWorkProgressExpandedRegion({
	progress,
	onOpenTask,
}: {
	progress: DailyWorkProgressStatisticsController;
	onOpenTask: (workspaceId: string, taskId: string) => void;
}) {
	if (!progress.isExpanded) return null;
	const { summary } = progress;
	const readyTokenSummary = progress.tokenUsage.summary?.status === "ready" ? progress.tokenUsage.summary : null;
	const celebrations = progress.celebrations
		.map((achievement) =>
			achievement.kind === "personal_daily_record"
				? {
						...achievement,
						value:
							summary?.metrics.find((metric) => metric.metric === achievement.metric)?.value ??
							achievement.value,
					}
				: achievement,
		)
		.sort(
			(a, b) =>
				METRIC_PRESENTATION[b.metric].priority - METRIC_PRESENTATION[a.metric].priority ||
				(a.kind === "personal_daily_record" ? -1 : b.kind === "personal_daily_record" ? 1 : 0) ||
				(b.threshold ?? 0) - (a.threshold ?? 0),
		);
	const featured = celebrations[0];
	const stageChangeMetrics = summary
		? STAGE_CHANGE_METRICS.map((key) => summary.metrics.find((metric) => metric.metric === key)).filter(
				(metric): metric is RuntimeDailyWorkProgressSummary["metrics"][number] => Boolean(metric),
			)
		: [];
	const promptMetric = summary?.metrics.find((metric) => metric.metric === PROMPT_METRIC) ?? null;
	const historyStartSummary = summary ? summarizeDailyWorkProgressHistoryStartDates(summary.metrics) : null;
	const hasFooterNotes = Boolean(readyTokenSummary || (summary && summary.coverage.status !== "complete"));
	const isTokenRollingWindowActive = Boolean(readyTokenSummary && progress.tokenUsage.selectedWindow !== "today");
	return (
		<section
			id="daily-work-progress-expanded-region"
			aria-label="今日进展详情"
			data-verification-anchor="daily-work-progress-expanded-region"
			className="absolute inset-x-0 top-0 z-40 max-h-full overflow-y-auto border-b border-border bg-surface-1 shadow-md"
		>
			<div className="daily-work-progress-reveal @container mx-auto flex max-w-screen-2xl flex-col gap-3 px-3 py-3 sm:px-4">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<TrendingUp size={16} className="text-accent" aria-hidden="true" />
					<h2 className="text-sm font-semibold text-text-primary">今日进展</h2>
					<select
						aria-label="今日进展统计范围"
						value={progress.workspaceId ?? ""}
						onChange={(event) => progress.selectWorkspace(event.target.value || null)}
						className="min-w-0 max-w-48 rounded border border-border bg-surface-2 px-2 py-1 text-xs text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
					>
						<option value="">全部项目</option>
						{summary?.projects.map((project) => (
							<option key={project.workspaceId} value={project.workspaceId}>
								{project.projectName}
							</option>
						))}
					</select>
					<span className="text-[11px] text-text-secondary">
						{summary?.dateKey} {summary?.coverage.status !== "complete" && summary ? "· 已记录" : ""}
					</span>
					<label
						className="inline-flex items-center gap-1 text-[11px] text-text-secondary"
						title="工作日从这个本地时间开始；之前的活动算作前一个工作日。所有设备共用这个设置。"
					>
						<span>日界线</span>
						<select
							aria-label="工作日日界线"
							value={progress.workDayStartMinuteOfDay}
							disabled={progress.isSavingWorkDayStart}
							onChange={(event) => progress.changeWorkDayStart(Number(event.target.value))}
							className="rounded border border-border bg-surface-2 px-1.5 py-1 font-mono text-xs text-text-primary focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
						>
							{WORK_DAY_START_OPTIONS.map((minute) => (
								<option key={minute} value={minute}>
									{formatDailyWorkProgressMinuteOfDay(minute)}
								</option>
							))}
						</select>
					</label>
					{progress.workDayStartError ? (
						<span role="alert" className="text-[11px] text-status-orange">
							{progress.workDayStartError}
						</span>
					) : null}
					<div className="ml-auto flex items-center gap-2">
						{progress.isAutomaticallyExpanded ? (
							<span className="hidden text-[11px] text-text-secondary sm:inline">稍后自动收起</span>
						) : null}
						<button
							type="button"
							onClick={progress.collapse}
							aria-label="收起今日进展"
							className="rounded p-1.5 text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
						>
							<X size={16} />
						</button>
					</div>
				</div>
				{featured ? (
					<div role="status" aria-live="polite" className="flex items-start gap-2 text-text-primary">
						<Trophy size={20} className="mt-0.5 shrink-0 text-status-gold" aria-hidden="true" />
						<div className="min-w-0">
							<p className="text-sm font-semibold">{describeDailyWorkProgressAchievement(featured)}</p>
							<p className="mt-0.5 text-xs text-text-secondary">
								{celebrations.length > 1 ? `还达成 ${celebrations.length - 1} 项进展 · ` : ""}
								今天的工作又向前推进了一步。
							</p>
						</div>
						<Sparkles
							size={16}
							className="daily-work-progress-celebration ml-1 shrink-0 text-status-gold"
							aria-hidden="true"
						/>
					</div>
				) : null}
				{progress.error ? (
					<div className="flex items-center gap-2 text-xs text-status-orange">
						<p>{progress.error}</p>
						<button
							type="button"
							className="shrink-0 rounded px-2 py-1 underline hover:bg-surface-3"
							onClick={progress.refresh}
						>
							重试读取
						</button>
					</div>
				) : null}
				{!summary && !progress.error ? (
					<p className="text-xs text-text-secondary" role="status">
						正在读取已确认的进展…
					</p>
				) : null}
				{summary ? (
					<>
						<div className="grid grid-cols-1 gap-3 border-t border-border pt-3 @[66rem]:grid-cols-[43rem_minmax(0,1fr)] @[66rem]:gap-0">
							<DailyWorkProgressTokenUsageSection
								tokenUsage={progress.tokenUsage}
								className="@[66rem]:border-r @[66rem]:border-border @[66rem]:pr-4"
							/>
							<section
								aria-label="任务流转与 Prompt"
								data-verification-anchor="daily-work-progress-task-metrics"
								className="flex min-w-0 flex-col gap-2.5 border-t border-border pt-3 @[66rem]:border-t-0 @[66rem]:pl-4 @[66rem]:pt-0"
							>
								<div className="flex min-w-0 flex-wrap items-center gap-2">
									<div className="flex items-center gap-1.5">
										<ListChecks size={13} className="text-status-green" aria-hidden="true" />
										<h3 className="text-xs font-semibold text-text-primary">任务流转与 Prompt</h3>
									</div>
									<span
										className={cn(
											"ml-auto rounded px-1.5 py-0.5 text-[10px]",
											isTokenRollingWindowActive
												? "bg-surface-2 text-text-secondary"
												: "text-text-secondary",
										)}
										title="左侧滚动时间窗仅作用于 Token 用量，右侧始终统计本工作日"
									>
										{isTokenRollingWindowActive ? "固定本工作日" : "本工作日"}
									</span>
								</div>
								<div
									className={cn(
										"grid gap-x-2.5 gap-y-2",
										promptMetric && stageChangeMetrics.length === 2
											? "grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1px_minmax(0,1fr)]"
											: promptMetric && stageChangeMetrics.length === 1
												? "grid-cols-[minmax(0,1fr)_1px_minmax(0,1fr)]"
												: stageChangeMetrics.length === 2
													? "grid-cols-2"
													: "grid-cols-1",
									)}
								>
									{stageChangeMetrics.map((metric) => (
										<DailyWorkProgressMetricTile key={metric.metric} metric={metric} />
									))}
									{promptMetric && stageChangeMetrics.length > 0 ? (
										<div className="w-px self-stretch bg-border/70" aria-hidden="true" />
									) : null}
									{promptMetric ? <DailyWorkProgressMetricTile metric={promptMetric} /> : null}
								</div>
								{historyStartSummary ? (
									<p className="mt-auto text-[10px] text-text-secondary">{historyStartSummary}</p>
								) : null}
							</section>
						</div>
						<div
							className={cn(
								"grid grid-cols-1 gap-3 border-t border-border pt-3",
								readyTokenSummary && "@[66rem]:grid-cols-[43rem_minmax(0,1fr)] @[66rem]:gap-0",
							)}
						>
							{readyTokenSummary ? (
								<div className="min-w-0 @[66rem]:border-r @[66rem]:border-border @[66rem]:pr-4">
									<DailyWorkProgressTokenUsageHeatmap
										summary={readyTokenSummary}
										measure={progress.tokenUsage.heatmapMeasure}
										onSelectMeasure={progress.tokenUsage.selectHeatmapMeasure}
									/>
								</div>
							) : null}
							<section
								aria-label="最近任务成果"
								data-verification-anchor="daily-work-progress-recent-accomplishments"
								className={cn(
									"flex min-w-0 flex-col gap-1.5",
									readyTokenSummary &&
										"border-t border-border pt-3 @[66rem]:border-t-0 @[66rem]:pl-4 @[66rem]:pt-0",
								)}
							>
								<h3 className="text-[11px] font-medium text-text-secondary">最近成果</h3>
								{summary.recentAccomplishments.length ? (
									<div className="flex min-w-0 flex-col gap-1">
										{summary.recentAccomplishments.map((accomplishment, index) => {
											const presentation = METRIC_PRESENTATION[accomplishment.metric];
											const AccomplishmentIcon = presentation.icon;
											const projectName = summary.projects.find(
												(project) => project.workspaceId === accomplishment.workspaceId,
											)?.projectName;
											return (
												<button
													type="button"
													key={
														accomplishment.workspaceId +
														":" +
														accomplishment.taskId +
														":" +
														accomplishment.metric +
														":" +
														index
													}
													onClick={() => onOpenTask(accomplishment.workspaceId, accomplishment.taskId)}
													className="group flex min-w-0 items-center gap-2 rounded px-1.5 py-1 text-left text-xs text-text-secondary hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
												>
													<AccomplishmentIcon
														size={12}
														data-accomplishment-metric={accomplishment.metric}
														className={cn("shrink-0", presentation.color)}
														aria-hidden="true"
													/>
													<span className="shrink-0 text-[10px]">{presentation.shortLabel}</span>
													<span className="min-w-0 flex-1 truncate">{accomplishment.taskTitle}</span>
													{projectName ? (
														<span
															className="hidden max-w-28 shrink-0 truncate text-[10px] sm:inline"
															title={projectName}
														>
															{projectName}
														</span>
													) : null}
													<ArrowUpRight size={12} className="shrink-0" aria-hidden="true" />
												</button>
											);
										})}
									</div>
								) : (
									<p className="text-xs text-text-secondary">
										新的任务成果会留在这里，方便回看今天做成了什么。
									</p>
								)}
							</section>
						</div>
						{hasFooterNotes ? (
							<div className="flex flex-col gap-1 border-t border-border/60 pt-2 text-[10px] text-text-secondary">
								{readyTokenSummary ? (
									<p>
										{formatDailyWorkProgressTokenPriceNote(readyTokenSummary.priceSnapshot.asOfDate)}
										。只统计看板任务的主会话与侧会话（含 Claude / Antigravity / Kimi 子代理），不含 Kanban
										后台维护作业。
										{readyTokenSummary.peerAggregation &&
										readyTokenSummary.peerAggregation.scope === "all_devices" &&
										readyTokenSummary.peerAggregation.peers.length > 0
											? countDailyWorkProgressContributingDevices(readyTokenSummary.peerAggregation) > 1
												? "当前 Token 用量已汇总本机与在线/缓存的已配对设备，右侧任务流转与人工 prompt 仍统计本机。"
												: "当前已开启跨机 Token 汇总（其余设备暂未计入），右侧任务流转与人工 prompt 仍统计本机。"
											: ""}
									</p>
								) : null}
								{summary.coverage.status !== "complete" ? (
									<p title={summary.coverage.warnings.join("；")}>
										当前显示已确认的记录，部分历史仍在读取或暂不可用。积累 7
										天完整记录后，会开启历史成就比较。
									</p>
								) : null}
								{readyTokenSummary?.coverage.warnings.length ? (
									<ul className="flex flex-col gap-0.5" aria-label="token 统计覆盖说明">
										{readyTokenSummary.coverage.warnings.map((warning) => (
											<li key={warning}>{warning}</li>
										))}
									</ul>
								) : null}
							</div>
						) : null}
					</>
				) : null}
			</div>
		</section>
	);
}
