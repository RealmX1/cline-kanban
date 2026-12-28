import { ChevronRight, Clock3 } from "lucide-react";
import { useState } from "react";
import { AgentBrandIcon, resolveAgentShortName } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useDocumentVisibility } from "@/hooks/use-document-visibility";
import type { PeerKanbanInstanceManagementPanelController } from "@/hooks/use-peer-kanban-instance-management-panel";
import { useInterval, useMedia } from "@/utils/react-use";
import { codexUsagePresentation } from "./codex-device-usage";
import { useDeviceUsage } from "./device-account-usage";
import { PaceBar, windowReading } from "./usage-window";

export function DevicePaceIndicator({
	controller,
	isMobile,
}: {
	controller: PeerKanbanInstanceManagementPanelController;
	isMobile: boolean;
}) {
	const peers = controller.topBarStatusSummary.peers.map((p) => ({
		peer: { ...p, grantId: p.grantId ?? "" },
		reachabilityStatus: p.reachabilityStatus,
	}));
	// 弹窗接管读取期间停止顶栏计时和查询。
	const { devices, now, sharedAccounts, ready } = useDeviceUsage(!controller.isOpen, peers, null, false, controller);
	const [width, setWidth] = useState(0);
	const pages = [...devices].flatMap(([id, device]) => {
		const rows = device.accounts.flatMap((account, index) => {
			if (account.monitor?.status === "auth_required" || account.monitor?.status === "disabled") return [];
			const codex =
				account.providerId === "codex" ? codexUsagePresentation(account, sharedAccounts(id, account)) : null;
			const sample = codex?.sample ?? account;
			if (!sample.fiveHour && !sample.sevenDay) return [];
			const week = !sample.fiveHour || Date.parse(sample.fiveHour.resetsAtIso ?? "") <= now;
			if (week && !sample.sevenDay) return [];
			const reading = windowReading(sample, week, now);
			if (reading.expired) return [];
			const label = account.poolLabel ?? resolveAgentShortName(account.providerId);
			const name = `${label} · ${week ? "周" : (codex?.label ?? "5h")}`;
			return [
				{
					key: `${account.providerId}-${index}-${name}`,
					provider: account.providerId,
					name,
					week,
					reading,
					pool: account.poolLabel,
					description: `${name}，${reading.stale ? "上次读数，" : ""}额度余 ${reading.remaining}，时间余 ${reading.remainingTime}，距重置 ${reading.countdown} ${reading.forecast} ${reading.warning ?? ""}${codex?.sourceName ? `，读数来自${codex.sourceName}` : ""}`,
				},
			];
		});
		return Array.from({ length: Math.ceil(rows.length / 3) }, (_, i) => ({
			id,
			name: device.name,
			rows: rows.slice(i * 3, i * 3 + 3),
		}));
	});
	const [index, setIndex] = useState(0);
	const [hover, setHover] = useState(false);
	const [focus, setFocus] = useState(false);
	const visible = useDocumentVisibility();
	const reduced = useMedia("(prefers-reduced-motion: reduce)", false);
	const next = () => setIndex((i) => (i + 1) % Math.max(1, pages.length));
	useInterval(next, pages.length > 1 && !controller.isOpen && visible && !focus && !hover && !reduced ? 6000 : null);
	const page = pages[index % pages.length];
	if (!page) return !ready && width > 0 ? <span aria-hidden="true" className="shrink-0" style={{ width }} /> : null;
	return (
		<div
			ref={(node) => {
				if (node && node.offsetWidth !== width) setWidth(node.offsetWidth);
			}}
			className="flex shrink-0 items-center rounded-md hover:bg-surface-3"
			onMouseEnter={() => setHover(true)}
			onMouseLeave={() => setHover(false)}
			onFocus={() => setFocus(true)}
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false);
			}}
		>
			<Tooltip
				content={
					<div className="space-y-1 text-xs">
						<strong>{page.name} · 设备用量</strong>
						{page.rows.map((r) => (
							<div key={r.key}>{r.description}</div>
						))}
						<div>填充为已用额度 · 白线为已过时间 · 菱形为预计期末已用</div>
					</div>
				}
			>
				<button
					type="button"
					data-verification-anchor="device-pace-indicator"
					className={cn(
						"flex items-center gap-1.5 rounded-md px-1 text-[10px] tabular-nums focus-visible:outline-2 focus-visible:outline-accent",
						isMobile ? "h-11" : "h-[38px]",
					)}
					aria-label={`查看${page.name}设备用量，${page.rows.map((r) => r.description).join("；")}`}
					aria-haspopup="dialog"
					onClick={() =>
						controller.openManagementDialog({ tab: "overview", focusTarget: { deviceUsageId: page.id } })
					}
				>
					<span className="flex w-12 flex-col text-left leading-3">
						<strong className="truncate font-medium">{page.name}</strong>
						{pages.length > 1 && (
							<span className="text-text-tertiary">
								{(index % pages.length) + 1} / {pages.length}
							</span>
						)}
					</span>
					<span className="flex flex-col gap-px">
						{page.rows.map(({ key, provider, reading, week, pool }) => (
							<span
								key={key}
								className={cn(
									"grid h-3 grid-cols-[44px_30px_36px_38px_38px] items-center gap-x-1 leading-3",
									reading.stale ? "text-text-tertiary" : "text-text-primary",
								)}
							>
								<span className="inline-flex min-w-0 items-center gap-0.5">
									<AgentBrandIcon agentId={provider} size={11} />
									{(week || pool) && (
										<span className="truncate">
											{pool?.slice(0, 2)}
											{week ? "周" : ""}
										</span>
									)}
								</span>
								<span className={cn("text-right font-semibold", reading.warning && "text-status-orange")}>
									{reading.remaining}
								</span>
								<PaceBar reading={reading} compact />
								<span className="inline-flex items-center justify-end text-text-secondary">
									<Clock3 size={9} />
									{reading.remainingTime}
								</span>
								<span className="text-right">{reading.countdown}</span>
							</span>
						))}
					</span>
				</button>
			</Tooltip>
			{pages.length > 1 && (
				<button
					type="button"
					aria-label="切换设备用量"
					onClick={next}
					className={cn(
						"grid place-items-center rounded text-text-secondary hover:text-text-primary",
						isMobile ? "size-11" : "h-9 w-5",
					)}
				>
					<ChevronRight size={13} />
				</button>
			)}
		</div>
	);
}
