import { AlertTriangle, Network, RefreshCw } from "lucide-react";

import { PeerKanbanInstanceLastReadBoardView } from "@/components/peer-kanban-instance-last-read-board-view";
import { Button } from "@/components/ui/button";
import type { RuntimeProjectSummary, RuntimeProjectUnavailableReason } from "@/runtime/types";

const UNAVAILABLE_PROJECT_REASON_LABELS: Record<RuntimeProjectUnavailableReason, string> = {
	project_path_missing: "Project path does not exist",
	project_path_not_directory: "Project path is not a directory",
	project_path_access_could_not_be_verified: "Project path access could not be verified",
	git_work_tree_unavailable: "Git work tree could not be verified",
	owning_peer_kanban_instance_unreachable: "所属实例当前不可达（离线、休眠或网络不通）",
	owning_peer_kanban_instance_access_denied:
		"所属实例拒绝了本实例的访问：授权可能已被撤销，需要在所属实例重新签发并重新配对",
	owning_peer_kanban_instance_reported_error: "所属实例返回了错误，暂时读不到这个项目",
};

function formatLastSuccessfulReadTime(epochMs: number | null): string {
	return epochMs === null ? "尚未成功读取过" : `上次成功读取：${new Date(epochMs).toLocaleString()}`;
}

interface UnavailableProjectRuntimeStateProps {
	project: RuntimeProjectSummary;
	initialTaskId?: string | null;
	onRecheck: () => void;
	onOpenPeerKanbanInstanceManagement?: (
		peerId: string,
		options?: {
			expandEndpoints?: boolean;
			highlightReason?: "permission_upgrade" | "disconnected" | "access_denied" | null;
		},
	) => void;
}

const PEER_FAILURE_REASON_CODE_LABELS: Record<string, string> = {
	local_tunnel_port_not_listening: "本机转发端口未监听（本地中转隧道未启动或已退出），请启动隧道或切换至备用端点",
	tunnel_upstream_unreachable: "本机转发端口已监听，但经中转隧道访问远端所属实例不可达或超时",
	tls_certificate_mismatch: "所属实例的端到端 TLS 证书指纹与已配对记录不匹配，已阻断连接（请核对证书或重新配对）",
	tls_handshake_failed: "与所属实例的端到端 TLS 握手失败（请核对协议与证书配置）",
	remote_port_refused: "远端主机可达，但对端入口端口未监听（所属实例可能未运行或未开启入口）",
	connection_timeout: "连接所属实例超时（离线、休眠或跨洋链路拥塞）",
	network_or_dns_unreachable: "网络不可达或地址无法解析（请检查本机网络或 Tailscale 状态）",
};

function describeUnavailablePeerReason(
	reason: RuntimeProjectUnavailableReason,
	owningPeerKanbanInstance: NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>,
): string {
	const reasonCode = owningPeerKanbanInstance.reachabilityFailureReasonCode;
	if (reasonCode && reasonCode in PEER_FAILURE_REASON_CODE_LABELS) {
		const endpointHint = owningPeerKanbanInstance.activeIngressEndpointBaseUrl
			? `（当前端点：${owningPeerKanbanInstance.activeIngressEndpointLabel ? `${owningPeerKanbanInstance.activeIngressEndpointLabel} · ` : ""}${owningPeerKanbanInstance.activeIngressEndpointBaseUrl}）`
			: "";
		return `${PEER_FAILURE_REASON_CODE_LABELS[reasonCode]}${endpointHint}`;
	}
	return UNAVAILABLE_PROJECT_REASON_LABELS[reason];
}

// 另一个实例上的项目读不到：上方说明原因，下方只读展示本机上次读到的看板。撤权时不展示旧数据（本机已删除缓存）。
function UnavailablePeerKanbanInstanceProject({
	project,
	owningPeerKanbanInstance,
	reason,
	initialTaskId,
	onRecheck,
	onOpenPeerKanbanInstanceManagement,
}: {
	project: RuntimeProjectSummary;
	owningPeerKanbanInstance: NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>;
	reason: RuntimeProjectUnavailableReason;
	initialTaskId?: string | null;
	onRecheck: () => void;
	onOpenPeerKanbanInstanceManagement?: UnavailableProjectRuntimeStateProps["onOpenPeerKanbanInstanceManagement"];
}): React.ReactElement {
	const accessWasRevoked = reason === "owning_peer_kanban_instance_access_denied";
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4 bg-surface-0 p-4">
			<section className="flex flex-wrap items-start gap-3 rounded-xl border border-status-orange/50 bg-surface-1 p-4">
				<AlertTriangle size={20} className="mt-0.5 shrink-0 text-status-orange" />
				<div className="min-w-0 flex-1">
					<h2 className="text-sm font-semibold text-text-primary">
						{`「${owningPeerKanbanInstance.displayName}」上的项目「${project.name}」暂时读不到`}
					</h2>
					<p className="mt-1 text-sm text-text-secondary">
						{describeUnavailablePeerReason(reason, owningPeerKanbanInstance)}
					</p>
					<p className="mt-1 text-xs text-status-green">
						{`任务和会话都在所属实例上，不受影响。${formatLastSuccessfulReadTime(owningPeerKanbanInstance.lastSuccessfulReadAtEpochMs)}`}
					</p>
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-2">
					{onOpenPeerKanbanInstanceManagement ? (
						<Button
							variant="default"
							icon={<Network size={15} />}
							data-testid="unavailable-peer-project-open-management-button"
							onClick={(event) => {
								event.currentTarget.focus({ preventScroll: true });
								onOpenPeerKanbanInstanceManagement(owningPeerKanbanInstance.persistentKanbanInstanceId, {
									expandEndpoints: !accessWasRevoked,
									highlightReason: accessWasRevoked ? "access_denied" : "disconnected",
								});
							}}
						>
							{accessWasRevoked ? "重新配对 / 管理连接" : "管理连接与端点"}
						</Button>
					) : null}
					<Button variant="primary" icon={<RefreshCw size={16} />} onClick={onRecheck}>
						Recheck
					</Button>
				</div>
			</section>
			{accessWasRevoked ? (
				<p className="text-sm text-text-secondary">授权已被撤销，本机不再展示这台设备的旧数据。</p>
			) : (
				<PeerKanbanInstanceLastReadBoardView
					qualifiedWorkspaceId={project.id}
					initialTaskId={initialTaskId}
					onRecheck={onRecheck}
				/>
			)}
		</div>
	);
}

export function UnavailableProjectRuntimeState({
	project,
	initialTaskId = null,
	onRecheck,
	onOpenPeerKanbanInstanceManagement,
}: UnavailableProjectRuntimeStateProps): React.ReactElement {
	if (project.availability.status !== "unavailable") {
		return <></>;
	}
	const owningPeerKanbanInstance = project.owningPeerKanbanInstance ?? null;
	if (owningPeerKanbanInstance) {
		return (
			<UnavailablePeerKanbanInstanceProject
				project={project}
				owningPeerKanbanInstance={owningPeerKanbanInstance}
				reason={project.availability.reason}
				initialTaskId={initialTaskId}
				onRecheck={onRecheck}
				onOpenPeerKanbanInstanceManagement={onOpenPeerKanbanInstanceManagement}
			/>
		);
	}
	const taskCountItems = [
		["Backlog", project.taskCounts.backlog],
		["In Progress", project.taskCounts.in_progress],
		["Review", project.taskCounts.review],
		["Validation", project.taskCounts.validation],
		["已结案", project.taskCounts.trash],
	] as const;

	return (
		<div className="flex flex-1 items-center justify-center bg-surface-0 p-6">
			<section className="flex w-full max-w-2xl flex-col gap-5 rounded-xl border border-status-orange/50 bg-surface-1 p-6 shadow-lg">
				<div className="flex items-start gap-3">
					<AlertTriangle size={22} className="mt-0.5 shrink-0 text-status-orange" />
					<div className="min-w-0">
						<h2 className="text-base font-semibold text-text-primary">Project unavailable</h2>
						<p className="mt-1 font-mono text-xs text-text-secondary break-all">{project.path}</p>
					</div>
				</div>

				<div className="rounded-lg border border-border bg-surface-2 p-4">
					<p className="text-sm text-text-primary">
						{UNAVAILABLE_PROJECT_REASON_LABELS[project.availability.reason]}
					</p>
					<p className="mt-2 text-sm font-medium text-status-green">Kanban data retained; no cleanup performed</p>
				</div>

				<div>
					<h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-secondary">
						Retained tasks
					</h3>
					<div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
						{taskCountItems.map(([label, count]) => (
							<div key={label} className="rounded-md border border-border bg-surface-2 px-3 py-2 text-center">
								<div className="text-sm font-semibold text-text-primary">{count}</div>
								<div className="text-[11px] text-text-secondary">{label}</div>
								<span className="sr-only">{`${label} ${count}`}</span>
							</div>
						))}
					</div>
				</div>

				<div className="flex items-center justify-between gap-4 border-t border-border pt-4">
					<p className="text-xs text-text-secondary">
						Repair the path or Git work tree, then recheck. Kanban will not modify the project automatically.
					</p>
					<Button variant="primary" icon={<RefreshCw size={16} />} onClick={onRecheck}>
						Recheck
					</Button>
				</div>
			</section>
		</div>
	);
}
