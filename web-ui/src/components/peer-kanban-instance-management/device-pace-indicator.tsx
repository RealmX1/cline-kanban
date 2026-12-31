import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { AgentBrandIcon, resolveAgentShortName } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useDocumentVisibility } from "@/hooks/use-document-visibility";
import type { PeerKanbanInstanceManagementPanelController } from "@/hooks/use-peer-kanban-instance-management-panel";
import { useInterval, useMedia } from "@/utils/react-use";
import { resolveDeviceUsageAccounts } from "./antigravity-usage-details";
import { codexUsagePresentation } from "./codex-device-usage";
import { useDeviceUsage } from "./device-account-usage";
import { PaceBar, windowReading } from "./usage-window";

type Reading = ReturnType<typeof windowReading>;
function describe(label: string, reading: Reading, paused: boolean) {
	if (paused) return label + "，监测已暂停";
	if (!reading.metric) return label + "，暂无";
	if (reading.expired) return label + "，已重置 · 待采样";
	return (
		label +
		"，" +
		(reading.stale ? "上次读数，" : "") +
		"额度余 " +
		reading.remaining +
		"，时间余 " +
		reading.remainingTime +
		"，距重置 " +
		reading.countdown +
		" " +
		reading.forecast +
		" " +
		(reading.warning ?? "")
	);
}
function CompactWindow({
	label,
	reading,
	paused,
	isMobile,
}: {
	label: string;
	reading: Reading;
	paused: boolean;
	isMobile: boolean;
}) {
	const fallback = paused ? "已暂停" : !reading.metric ? "暂无" : reading.expired ? "已重置 · 待采样" : null;
	return (
		<span
			data-pace-window={label === "周" ? "week" : "short"}
			className={cn(
				"grid items-center gap-1 whitespace-nowrap",
				isMobile
					? "grid-cols-[16px_29px_48px_54px]"
					: label === "周"
						? "grid-cols-[16px_29px_56px_56px]"
						: "grid-cols-[34px_29px_56px_56px]",
				reading.stale ? "text-text-tertiary" : "text-text-primary",
			)}
		>
			<span className="text-right">{label}</span>
			{fallback ? (
				<span className="col-span-3 text-center text-text-tertiary">{fallback}</span>
			) : (
				<>
					<span className={cn("text-right font-semibold", reading.warning && "text-status-orange")}>
						{reading.remaining}
					</span>
					<PaceBar compact reading={reading} />
					<span className="text-right">
						{reading.stale ? "旧 " : ""}
						{reading.countdown}
					</span>
				</>
			)}
		</span>
	);
}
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
		const rows = resolveDeviceUsageAccounts(id, devices, now).map(({ account, sourceName }, index) => {
			const codex =
				account.providerId === "codex" ? codexUsagePresentation(account, sharedAccounts(id, account)) : null;
			const sample = codex?.sample ?? account;
			const borrowedFrom = codex?.sourceName ?? sourceName;
			const paused =
				account.monitor?.status === "auth_required" ||
				account.monitor?.status === "disabled" ||
				account.codex?.status === "disabled";
			const week = windowReading(sample, true, now),
				short = windowReading(sample, false, now);
			const label = codex?.label ?? "5h";
			const name = account.poolLabel ?? resolveAgentShortName(account.providerId);
			return {
				key: account.providerId + "-" + index,
				provider: account.providerId,
				name,
				week,
				short,
				label,
				paused,
				description: [
					name,
					describe("周", week, paused),
					describe(label, short, paused),
					borrowedFrom && "读数来自" + borrowedFrom,
				]
					.filter(Boolean)
					.join(" · "),
			};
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
						{page.rows.map(({ key, provider, name, week, short, paused, label }) => (
							<span key={key} className="relative flex h-3 items-center gap-1 leading-3">
								<span className={cn("inline-flex items-center gap-0.5", isMobile ? "w-12" : "w-16")}>
									<AgentBrandIcon agentId={provider} size={11} />
									<span className="truncate">{name}</span>
								</span>
								<CompactWindow label="周" reading={week} paused={paused} isMobile={isMobile} />
								<span
									data-short-column=""
									className="invisible absolute left-0 border-l border-border pl-1 group-data-dual/strip:visible group-data-dual/strip:static"
								>
									<CompactWindow
										label={label.replace(" 分钟", "m")}
										reading={short}
										paused={paused}
										isMobile={isMobile}
									/>
								</span>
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
