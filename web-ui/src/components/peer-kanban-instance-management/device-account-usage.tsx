import { Shield, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { ClaudeAccountUsageMonitorDialog } from "@/components/claude-account-usage-monitor-dialog";
import { AntigravityUsageDetails } from "@/components/peer-kanban-instance-management/antigravity-usage-details";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { AgentBrandIcon, resolveAgentShortName } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { readDeviceUsageOverview } from "@/runtime/device-account-usage-query";
import type { DeviceAccountUsage, DeviceUsageOverview } from "@/runtime/types";
import { useClaudeAccountUsageMonitorSnapshot } from "@/stores/claude-account-usage-monitor-store";
import { useSubscriptionQuotaForecastInvalidationGeneration } from "@/stores/subscription-quota-forecast-store";
import { codexUsagePresentation } from "./codex-device-usage";

const labels = {
	disabled: "监测已暂停",
	auth_required: "未登录 · 已暂停",
	healthy: "监测正常",
	probe_error: "采集异常",
	starting_probe: "等待采样",
	rate_limited: "采集限流",
	claude_unavailable: "未找到 Claude CLI",
};
const failures = {
	unsupported: "对端版本暂不支持",
	access_denied: "无权访问",
	unreachable: "设备离线",
	peer_reported_error: "读取失败",
};
const presenters = [
	{ providerId: "codex", present: codexUsagePresentation },
	{
		providerId: "antigravity",
		present: (account: DeviceAccountUsage) => ({
			label: "5h",
			sample: account,
			details: <AntigravityUsageDetails account={account} />,
		}),
	},
] as const;
const localId = "local";
interface Device {
	peer: { persistentKanbanInstanceId: string; displayName: string; grantId: string };
	reachabilityStatus: string;
}

function resetText(value: string | null | undefined) {
	if (!value || !Number.isFinite(Date.parse(value))) return null;
	return new Date(value).toLocaleString();
}
function UsageWindow({
	label,
	metric,
	unknown = "—",
}: {
	label: string;
	metric: DeviceAccountUsage["fiveHour"];
	unknown?: string;
}) {
	const percent = metric ? Math.min(100, Math.max(0, metric.utilizationPercent)) : null;
	const reset = resetText(metric?.resetsAtIso);
	return (
		<span className="min-w-16 flex-1 whitespace-nowrap tabular-nums" title={reset ? `重置于 ${reset}` : undefined}>
			{label} {percent == null ? unknown : `${metric?.isPrecise ? percent.toFixed(1) : Math.round(percent)}%`}
			<span className="mt-1 block h-1 overflow-hidden rounded-full bg-surface-3">
				<span
					className={cn(
						"block h-full rounded-full",
						percent != null && percent >= 90 ? "bg-status-orange" : "bg-accent",
					)}
					style={{ width: `${percent ?? 0}%` }}
				/>
			</span>
		</span>
	);
}

export function DeviceUsageLine({
	account,
	shared,
	open,
	deviceName,
	alignPoolColumn = false,
}: {
	account: DeviceAccountUsage;
	shared: { name: string; account: DeviceAccountUsage }[];
	open: () => void;
	deviceName: string;
	alignPoolColumn?: boolean;
}) {
	const presentation = presenters.find((item) => item.providerId === account.providerId)?.present(account, shared);
	const sample = presentation?.sample ?? account;
	const monitor = account.providerId === "claude" ? account.monitor : undefined;
	const paused = monitor?.status === "disabled" || monitor?.status === "auth_required";
	const isMobile = useIsMobile();
	const count = monitor && monitor.status !== "auth_required" ? monitor.openAnomalyCount : 0;
	const name = resolveAgentShortName(account.providerId);
	const identity = paused ? "" : [account.maskedEmail, sample.planTier].filter(Boolean).join(" · ");
	const providerTitle = account.poolLabel ? `${name} · ${account.poolLabel}` : name;
	return (
		<div className="mt-2 min-w-0 space-y-1 border-t border-border pt-1.5 text-xs">
			<div className="flex flex-wrap items-center gap-2">
				<span
					className={cn(
						"inline-flex min-w-0 max-w-full shrink-0 items-center",
						alignPoolColumn ? "sm:w-36" : "w-5",
					)}
				>
					<Tooltip content={providerTitle}>
						<strong className="inline-flex min-w-0 max-w-full items-center gap-1.5 font-medium">
							<AgentBrandIcon agentId={account.providerId} size={14} aria-label={name} />
							{account.poolLabel ? (
								<span className="min-w-0 break-words leading-tight">{account.poolLabel}</span>
							) : null}
						</strong>
					</Tooltip>
				</span>
				<UsageWindow
					label={presentation?.label ?? "5h"}
					metric={paused ? null : sample.fiveHour}
					unknown={presentation ? "未知" : "—"}
				/>
				<UsageWindow label="周" metric={paused ? null : sample.sevenDay} unknown={presentation ? "未知" : "—"} />
				{monitor && (
					<Tooltip content={count > 0 ? `异常监测（未确认 ${count} 条）` : "异常监测"}>
						<Button
							size="xs"
							variant="ghost"
							aria-label={`查看${deviceName} ${name} 异常监测${count ? `，设备未确认 ${count} 条` : ""}`}
							className={cn(
								"gap-1",
								isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME,
								count > 0 && "text-status-red",
							)}
							icon={count ? <ShieldAlert size={13} /> : <Shield size={13} />}
							onClick={(event) => {
								event.currentTarget.focus({ preventScroll: true });
								open();
							}}
						>
							{count > 0 ? (
								<span
									className="rounded-full bg-status-red px-1.5 text-white"
									data-testid="claude-account-usage-monitor-anomaly-badge"
								>
									{count}
								</span>
							) : null}
						</Button>
					</Tooltip>
				)}
			</div>
			<div className="flex flex-wrap gap-x-2 text-[11px] text-text-secondary">
				{identity && <span className="break-all">{identity}</span>}
				{presentation?.details}
				{monitor && monitor.status !== "healthy" && (
					<span>
						{labels[monitor.status]}
						{!paused && account.sampledAtEpochMs != null ? " · 上次读数" : ""}
					</span>
				)}
				{shared.length > 0 && (
					<span className="break-words text-accent">
						{shared.length + 1} 台共用 · 与{shared.map(({ name }) => name).join("、")}共享账号用量
					</span>
				)}
			</div>
		</div>
	);
}

function RemoteMonitor({
	account,
	name,
	onClose,
}: {
	account: DeviceAccountUsage | undefined;
	name: string;
	onClose: () => void;
}) {
	const monitor = account?.monitor;
	const recent = monitor?.latestAnomaly;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			size="reading"
			expandable
		>
			<DialogHeader
				title={`${name} · Claude 异常监测（只读）`}
				icon={
					<span className="inline-flex items-center gap-1">
						<AgentBrandIcon agentId="claude" size={15} />
						<Shield size={15} />
					</span>
				}
			/>
			<DialogBody className="space-y-3 text-sm">
				{monitor && account ? (
					<>
						<p>
							{labels[monitor.status]} · 该设备未确认 {monitor.openAnomalyCount} 条
						</p>
						{account.sampledAtEpochMs != null && (
							<p>采样于 {new Date(account.sampledAtEpochMs).toLocaleString()}</p>
						)}
						{[account.fiveHour, account.sevenDay].map((metric, i) =>
							resetText(metric?.resetsAtIso) ? (
								<p key={i === 0 ? "short" : "week"}>
									{i === 0 ? "5 小时" : "周"}用量重置于 {resetText(metric?.resetsAtIso)}
								</p>
							) : null,
						)}
						{recent ? (
							<section>
								<p>最近异常 · {new Date(recent.detectedAtEpochMs).toLocaleString()}</p>
								{!recent.isCurrentAccount && (
									<p className="text-text-secondary">
										{recent.isCurrentAccount === null ? "无法确认账号归属" : "该记录来自之前登录的账号"}
									</p>
								)}
								<p>
									{recent.deltas
										.map((d) =>
											d.kind === "extra_spend"
												? `额外费用 +${d.deltaValue / 10 ** (d.exponent ?? 2)} ${d.currency ?? ""}`
												: `${{ five_hour: "5 小时", seven_day: "周", scoped_week: "分项周" }[d.kind]} +${d.deltaValue} 个百分点`,
										)
										.join(" · ")}
								</p>
							</section>
						) : (
							<p>暂无异常记录</p>
						)}
						<p className="text-xs text-text-secondary">
							未确认数包含该设备的历史账号。请在来源设备处理告警或修改设置。
						</p>
					</>
				) : (
					<p>设备用量暂不可用</p>
				)}
			</DialogBody>
		</Dialog>
	);
}

// 总览与设备管理共用详情宿主，仅已配对的本地清单决定可显示的设备。
export function useDeviceUsage(enabled: boolean, peers: readonly Device[], refreshedAt: number | null) {
	const [target, setTarget] = useState<string | null>(null);
	const [data, setData] = useState<DeviceUsageOverview | null>(null);
	const [settledRevision, setSettledRevision] = useState<string | null>(null);
	const updatedAt = useClaudeAccountUsageMonitorSnapshot()?.updatedAtEpochMs;
	const quotaRevision = useSubscriptionQuotaForecastInvalidationGeneration();
	const isMobile = useIsMobile();
	const visible = enabled || (target !== null && target !== localId);
	const revision = JSON.stringify([
		updatedAt,
		quotaRevision,
		refreshedAt,
		peers.map(({ peer, reachabilityStatus }) => [peer.persistentKanbanInstanceId, peer.grantId, reachabilityStatus]),
	]);
	useEffect(() => {
		if (!visible) {
			setData(null);
			setSettledRevision(null);
			return;
		}
		let cancelled = false;
		let timer: number | undefined;
		let retries = 0;
		async function load() {
			setSettledRevision(null);
			let sampling = false;
			try {
				const overview = await readDeviceUsageOverview();
				if (!cancelled) {
					const pending = (a: DeviceAccountUsage) =>
						a.providerId === "antigravity" && a.antigravityStatus === "sampling";
					sampling = overview.local.some(pending) || overview.peers.some((peer) => peer.accounts.some(pending));
					setData(overview);
					setSettledRevision(revision);
				}
			} catch {
				if (!cancelled) {
					setData(null);
					setSettledRevision(revision);
				}
			} finally {
				// 仅在慢采样期间短暂追读，避免异常对端导致无限快速轮询。
				retries = sampling && retries < 5 ? retries + 1 : 0;
				if (!cancelled) timer = window.setTimeout(load, retries ? 2_000 : 60_000);
			}
		}
		void load();
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [visible, revision]);
	const devices = new Map<string, { name: string; accounts: DeviceAccountUsage[]; error?: string }>();
	devices.set(localId, { name: "本机", accounts: data?.local ?? [] });
	for (const { peer, reachabilityStatus } of peers) {
		const id = peer.persistentKanbanInstanceId;
		const row = data?.peers.find((p) => p.instanceId === id && (!peer.grantId || p.grantId === peer.grantId));
		const error =
			reachabilityStatus === "access_denied"
				? failures.access_denied
				: !row && reachabilityStatus === "unreachable"
					? failures.unreachable
					: row && row.status !== "available"
						? failures[row.status]
						: undefined;
		devices.set(id, { name: peer.displayName, accounts: error ? [] : (row?.accounts ?? []), error });
	}
	const render = (id = localId) => {
		const device = devices.get(id);
		const open = () => {
			setTarget(id);
		};
		const unavailable = device?.error ?? (settledRevision === revision ? "暂时无法读取" : "读取中…");
		if (!device?.accounts.length)
			return (
				<div className="mt-2 flex flex-wrap items-center gap-2.5 text-xs text-text-secondary">
					<span className="inline-flex items-center gap-1" title={`Claude · ${unavailable}`}>
						<AgentBrandIcon agentId="claude" size={13} muted aria-label="Claude" />
						<span>{unavailable}</span>
					</span>
					{id === localId && (
						<Tooltip content="Claude 异常监测">
							<Button
								size="xs"
								variant="ghost"
								icon={<Shield size={13} />}
								aria-label="查看本机 Claude 异常监测"
								onClick={(event) => {
									event.currentTarget.focus({ preventScroll: true });
									open();
								}}
								className={cn(isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME)}
							/>
						</Tooltip>
					)}
					{presenters.map(({ providerId }) => {
						const providerLabel = resolveAgentShortName(providerId);
						return (
							<span
								key={providerId}
								className="inline-flex items-center gap-1"
								title={`${providerLabel} · ${unavailable}`}
							>
								<AgentBrandIcon agentId={providerId} size={13} muted aria-label={providerLabel} />
								<span>{unavailable}</span>
							</span>
						);
					})}
				</div>
			);
		const occurrences = new Map<string, number>();
		const hasAnyPoolLabel = device.accounts.some((account) => Boolean(account.poolLabel));
		const lines = device.accounts.map((account) => {
			const label = `${account.providerId}-${account.poolLabel ?? ""}`;
			const count = (occurrences.get(label) ?? 0) + 1;
			occurrences.set(label, count);
			const shared = [...devices].flatMap(([otherId, other]) => {
				if (otherId === id || !account.accountFingerprint) return [];
				const match = other.accounts.find(
					(a) => a.providerId === account.providerId && a.accountFingerprint === account.accountFingerprint,
				);
				return match ? [{ name: other.name, account: match }] : [];
			});
			return (
				<DeviceUsageLine
					key={`${label}-${count}`}
					account={account}
					open={open}
					deviceName={device.name}
					shared={shared}
					alignPoolColumn={hasAnyPoolLabel}
				/>
			);
		});
		for (const { providerId } of presenters) {
			if (device.accounts.some((account) => account.providerId === providerId)) continue;
			const providerLabel = resolveAgentShortName(providerId);
			lines.push(
				<div
					key={providerId}
					className="mt-2 flex items-center gap-1.5 border-t border-border pt-1.5 text-xs text-text-secondary"
					title={`${providerLabel} · 用量未知`}
				>
					<AgentBrandIcon agentId={providerId} size={13} muted aria-label={providerLabel} />
					<span>用量未知</span>
				</div>,
			);
		}
		return lines;
	};
	const selected = target ? devices.get(target) : undefined;
	const dialog =
		target === localId ? (
			<ClaudeAccountUsageMonitorDialog
				open
				onOpenChange={(open) => {
					if (!open) setTarget(null);
				}}
			/>
		) : target ? (
			<RemoteMonitor
				account={selected?.accounts.find((a) => a.providerId === "claude")}
				name={selected?.name ?? "设备已移除"}
				onClose={() => setTarget(null)}
			/>
		) : null;
	return { render, dialog };
}
