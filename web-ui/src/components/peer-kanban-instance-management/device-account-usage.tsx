import { Shield } from "lucide-react";
import { useEffect, useState } from "react";
import { ClaudeAccountUsageMonitorDialog } from "@/components/claude-account-usage-monitor-dialog";
import { AntigravityUsageDetails } from "@/components/peer-kanban-instance-management/antigravity-usage-details";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { AgentBrandIcon, resolveAgentShortName } from "@/components/ui/agent-brand-icon";

import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { useDocumentVisibility } from "@/hooks/use-document-visibility";
import { useIsMobile } from "@/hooks/use-is-mobile";
import type {
	PeerKanbanInstanceManagementPanelController,
	UsageSnapshot,
} from "@/hooks/use-peer-kanban-instance-management-panel";
import { readDeviceUsageOverview } from "@/runtime/device-account-usage-query";
import type { DeviceAccountUsage } from "@/runtime/types";
import { useClaudeAccountUsageMonitorSnapshot } from "@/stores/claude-account-usage-monitor-store";
import { useSubscriptionQuotaForecastInvalidationGeneration } from "@/stores/subscription-quota-forecast-store";
import { useInterval } from "@/utils/react-use";
import { codexUsagePresentation } from "./codex-device-usage";
import { UsageWindow } from "./usage-window";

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

function MonitorIcon({ count, deviceName, open }: { count: number; deviceName: string; open: () => void }) {
	const isMobile = useIsMobile();
	return (
		<Tooltip content={count > 0 ? `异常监测（未确认 ${count} 条）` : "Claude 异常监测"}>
			<button
				type="button"
				aria-label={`查看${deviceName} Claude 异常监测${count ? `，设备未确认 ${count} 条` : ""}`}
				className={cn(
					"inline-grid size-7 shrink-0 place-items-center rounded hover:bg-surface-3 focus-visible:outline-accent",
					isMobile && MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME,
				)}
				onClick={(event) => {
					event.currentTarget.focus({ preventScroll: true });
					open();
				}}
			>
				<AgentBrandIcon
					agentId="claude"
					size={18}
					badge={
						count > 0 ? (
							<span
								className="absolute -right-2.5 -top-1.5 min-w-3.5 rounded-full bg-status-red px-0.5 text-center text-[10px] font-semibold leading-3.5 text-white ring-1 ring-surface-2"
								data-testid="claude-account-usage-monitor-anomaly-badge"
							>
								{count > 99 ? "99+" : count}
							</span>
						) : (
							<Shield
								size={11}
								className="absolute -right-1.5 -bottom-1 rounded-full bg-surface-2 text-text-secondary"
							/>
						)
					}
				/>
			</button>
		</Tooltip>
	);
}
export function DeviceUsageLine({
	account,
	shared,
	open,
	deviceName,
	now = Date.now(),
}: {
	account: DeviceAccountUsage;
	shared: { name: string; account: DeviceAccountUsage }[];
	open: () => void;
	deviceName: string;
	now?: number;
}) {
	const presentation = presenters.find((item) => item.providerId === account.providerId)?.present(account, shared);
	const sample = presentation?.sample ?? account;
	const monitor = account.providerId === "claude" ? account.monitor : undefined;
	const paused = monitor?.status === "disabled" || monitor?.status === "auth_required";
	const count = monitor && monitor.status !== "auth_required" ? monitor.openAnomalyCount : 0;
	const name = resolveAgentShortName(account.providerId);
	const identity = paused ? "" : [account.maskedEmail, sample.planTier].filter(Boolean).join(" · ");
	const providerTitle = account.poolLabel ? `${name} · ${account.poolLabel}` : name;
	const display = paused ? { ...sample, fiveHour: null, sevenDay: null } : sample;
	const stale =
		sample.sampledAtEpochMs != null &&
		(now - sample.sampledAtEpochMs > 1800000 ||
			sample.codex?.previousSample ||
			(monitor && !paused && monitor.status !== "healthy"));
	return (
		<div data-provider={account.providerId} className="@container border-t border-border py-3 text-xs">
			<div className="grid min-w-0 grid-cols-1 gap-y-2">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<strong className="inline-flex min-w-0 items-center gap-2 font-medium text-text-primary">
						{monitor ? (
							<MonitorIcon count={count} deviceName={deviceName} open={open} />
						) : (
							<AgentBrandIcon agentId={account.providerId} size={16} aria-label={name} />
						)}
						<span className="min-w-0 [overflow-wrap:anywhere]">{providerTitle}</span>
					</strong>

					<span className="order-last ml-auto flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px] text-text-secondary">
						{stale && <span>上次读数</span>}
						{presentation?.details}
						{monitor && <span>{labels[monitor.status]}</span>}
					</span>
					{identity && <span className="break-all text-[11px] text-text-secondary">{identity}</span>}
					{shared.length > 0 && (
						<span className="max-w-full break-words text-[11px] text-accent">
							{shared.length + 1} 台共用 · 与{shared.map((d) => d.name).join("、")}共享账号用量
						</span>
					)}
				</div>
				<div className="grid min-w-0 gap-x-6 gap-y-3 @md:grid-cols-2">
					<UsageWindow
						label={presentation?.label ?? "5h"}
						sample={display}
						now={now}
						unknown={presentation ? "未知" : "—"}
					/>
					<UsageWindow label="周" sample={display} week now={now} unknown={presentation ? "未知" : "—"} />
				</div>
			</div>
		</div>
	);
}

function resetText(value: string | null | undefined) {
	if (!value || !Number.isFinite(Date.parse(value))) return null;
	return new Date(value).toLocaleString();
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
export function useDeviceUsage(
	enabled: boolean,
	peers: readonly Device[],
	refreshedAt: number | null,
	sampleOnDemand = true,
	controller?: PeerKanbanInstanceManagementPanelController,
) {
	const [target, setTarget] = useState<string | null>(null);
	const fallback = useState<UsageSnapshot | null>(null);
	const [snapshot, setSnapshot] = controller?.usageSnapshot ?? fallback;
	const streamKey = controller?.streamKey ?? "";
	const data = snapshot?.streamKey === streamKey ? snapshot.overview : null;
	const [settledRevision, setSettledRevision] = useState<string | null>(null);
	const updatedAt = useClaudeAccountUsageMonitorSnapshot()?.updatedAtEpochMs;
	const quotaRevision = useSubscriptionQuotaForecastInvalidationGeneration();
	const pageVisible = useDocumentVisibility();
	const visible = pageVisible && (enabled || (target !== null && target !== localId));
	const [now, setNow] = useState(Date.now);
	useInterval(() => setNow(Date.now()), visible ? 30000 : null);
	const revision = JSON.stringify([
		sampleOnDemand ? updatedAt : null,
		sampleOnDemand ? quotaRevision : null,
		refreshedAt,
		peers.map(({ peer, reachabilityStatus }) => [peer.persistentKanbanInstanceId, peer.grantId, reachabilityStatus]),
	]);
	useEffect(() => {
		if (!visible) {
			if (!pageVisible) setSnapshot(null);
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
				const overview = await readDeviceUsageOverview(sampleOnDemand);
				if (!cancelled) {
					const pending = (a: DeviceAccountUsage) =>
						a.providerId === "antigravity" && a.antigravityStatus === "sampling";
					sampling = overview.local.some(pending) || overview.peers.some((peer) => peer.accounts.some(pending));
					setSnapshot({ overview, streamKey, received: Date.now() });
					setNow(Date.now());
					setSettledRevision(revision);
				}
			} catch {
				if (!cancelled) {
					setSnapshot(null);
					setSettledRevision(revision);
				}
			} finally {
				// 仅在慢采样期间短暂追读，避免异常对端导致无限快速轮询。
				retries = sampleOnDemand && sampling && retries < 5 ? retries + 1 : 0;
				if (!cancelled) timer = window.setTimeout(load, retries ? 2_000 : 60_000);
			}
		}
		void load();
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [visible, revision, sampleOnDemand, pageVisible, streamKey, setSnapshot]);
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
	// 无共享项目的设备仍出现在已核验的用量总览中。推流发生变化时旧快照同步失效。
	if (!sampleOnDemand)
		for (const row of data?.peers ?? []) {
			if (!devices.has(row.instanceId) && row.status === "available" && row.displayName && row.grantId)
				devices.set(row.instanceId, { name: row.displayName, accounts: row.accounts });
		}
	function sharedAccounts(id: string, account: DeviceAccountUsage) {
		return [...devices].flatMap(([otherId, other]) => {
			if (otherId === id || !account.accountFingerprint) return [];
			const match = other.accounts.find(
				(a) => a.providerId === account.providerId && a.accountFingerprint === account.accountFingerprint,
			);
			return match ? [{ name: other.name, account: match }] : [];
		});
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
						{id === localId ? (
							<MonitorIcon count={0} deviceName="本机" open={open} />
						) : (
							<AgentBrandIcon agentId="claude" size={13} muted aria-label="Claude" />
						)}
						<span>{unavailable}</span>
					</span>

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

		const lines = device.accounts.map((account) => {
			const label = `${account.providerId}-${account.poolLabel ?? ""}`;
			const count = (occurrences.get(label) ?? 0) + 1;
			occurrences.set(label, count);
			const shared = sharedAccounts(id, account);
			return (
				<DeviceUsageLine
					key={`${label}-${count}`}
					account={account}
					open={open}
					deviceName={device.name}
					shared={shared}
					now={now}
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
	return {
		render,
		dialog,
		devices,
		now: Math.max(now, snapshot?.received ?? 0),
		sharedAccounts,
		ready: settledRevision === revision,
	};
}
