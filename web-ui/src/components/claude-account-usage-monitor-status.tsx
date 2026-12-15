import { Shield, ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import { useState } from "react";
import { ClaudeAccountUsageMonitorDialog } from "@/components/claude-account-usage-monitor-dialog";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useClaudeAccountUsageMonitorSnapshot } from "@/stores/claude-account-usage-monitor-store";

function formatShortPercent(value: number | null | undefined, isPrecise?: boolean): string {
	if (value == null) {
		return "—";
	}
	return isPrecise ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

export function ClaudeAccountUsageMonitorStatus({ isMobile }: { isMobile: boolean }) {
	const snapshot = useClaudeAccountUsageMonitorSnapshot();
	const [dialogOpen, setDialogOpen] = useState(false);

	const openAnomalyCount = snapshot?.openAnomalyCount ?? 0;
	const status = snapshot?.status ?? "starting_probe";
	const hasOpenAnomaly = status !== "auth_required" && openAnomalyCount > 0;
	const isWarningState =
		!hasOpenAnomaly && (status === "rate_limited" || status === "probe_error" || status === "claude_unavailable");
	const isDisabled = !hasOpenAnomaly && (status === "disabled" || status === "auth_required");

	const fiveHourText = formatShortPercent(
		snapshot?.latestReading?.fiveHour?.utilizationPercent,
		snapshot?.latestReading?.fiveHour?.isPrecise,
	);
	const sevenDayText = formatShortPercent(
		snapshot?.latestReading?.sevenDay?.utilizationPercent,
		snapshot?.latestReading?.sevenDay?.isPrecise,
	);

	const tooltipText =
		status === "starting_probe"
			? "正在读取本机 Claude 账号监测状态"
			: hasOpenAnomaly
				? `Claude 账号异常用量告警（${openAnomalyCount} 条未确认）：${snapshot?.latestOpenAnomaly?.summaryText ?? "检测到非本机 Usage 增长"}`
				: status === "disabled"
					? "本机 Claude 账号用量监测已暂停 · 点击配置"
					: status === "auth_required"
						? "Claude 未登录，登录后自动恢复用量监测"
						: status === "rate_limited"
							? "Claude Usage 探针限流退避中 · 点击查看"
							: status === "claude_unavailable"
								? "未检测到本机 Claude CLI · 点击查看"
								: status === "probe_error"
									? `Claude 用量探针异常：${snapshot?.lastErrorMessage ?? "点击查看详情"}`
									: `本机 Claude 账号用量监测 · 5h ${fiveHourText} · 7d ${sevenDayText}`;

	const icon =
		status === "starting_probe" ? (
			<Shield size={16} aria-hidden="true" className="text-text-tertiary" />
		) : hasOpenAnomaly ? (
			<ShieldAlert size={16} aria-hidden="true" className="text-status-red" />
		) : isDisabled ? (
			<ShieldOff size={16} aria-hidden="true" className="text-text-tertiary" />
		) : isWarningState ? (
			<ShieldAlert size={16} aria-hidden="true" className="text-status-orange" />
		) : (
			<ShieldCheck size={16} aria-hidden="true" />
		);

	return (
		<>
			<Tooltip side="bottom" content={tooltipText}>
				<Button
					variant={hasOpenAnomaly ? "default" : "ghost"}
					size="sm"
					icon={icon}
					onClick={() => setDialogOpen(true)}
					aria-label="查看本机 Claude 账号用量监测"
					data-testid="claude-account-usage-monitor-status-button"
					data-verification-anchor="claude-account-usage-monitor-status"
					className={cn(
						"shrink-0 tabular-nums gap-1!",
						isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME,
						hasOpenAnomaly && "border-status-red/60 bg-status-red/10 text-status-red hover:bg-status-red/15",
						isWarningState && "text-status-orange",
						isDisabled && "text-text-tertiary",
					)}
				>
					{!isMobile ? (
						<span className="whitespace-nowrap">
							Claude
							{status === "auth_required" ? (
								<span> 未登录 · 已暂停</span>
							) : snapshot?.latestReading ? (
								<>
									<span className="hidden xl:inline"> 5h {fiveHourText}</span>
									<span className="hidden 2xl:inline"> · 7d {sevenDayText}</span>
								</>
							) : isDisabled ? (
								<span className="hidden xl:inline"> 已暂停</span>
							) : isWarningState ? (
								<span className="hidden xl:inline"> 需关注</span>
							) : null}
						</span>
					) : null}
					{hasOpenAnomaly ? (
						<span
							data-testid="claude-account-usage-monitor-anomaly-badge"
							className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-status-red px-1 text-[11px] font-semibold text-white"
						>
							{openAnomalyCount}
						</span>
					) : null}
				</Button>
			</Tooltip>
			<ClaudeAccountUsageMonitorDialog open={dialogOpen} onOpenChange={setDialogOpen} />
		</>
	);
}
