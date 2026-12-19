import { ChevronDown, TriangleAlert } from "lucide-react";
import type { RuntimeProjectSummary } from "@/runtime/types";

type Warning = NonNullable<RuntimeProjectSummary["mainlineTestTrainWarnings"]>[number];

const guidance: Record<Warning["reason"], { title: string; action: string }> = {
	fallback: {
		title: "交回前全量测试",
		action: "此平台的任务交回前需逐项跑全量。检查最近的列车记录，修复阻塞并复验主线。",
	},
	persistent_failure: {
		title: "主线测试持续失败",
		action: "受影响的变更无法复用列车结果。查看失败用例与派修任务，修复后复验。",
	},
	environment_blocked: {
		title: "运行环境异常",
		action: "此设备无法完成验证。检查 Node 版本、依赖和浏览器工具，再重试列车。",
	},
	stalled: {
		title: "列车进度停滞",
		action: "新提交可能尚未验证。检查发车服务、资源队列与在途进程，确认状态后再重试。",
	},
	integrity: { title: "验证完整性异常", action: "本次证据不可复用。检查工作树和金丝雀报告，在干净环境中复验。" },
};
const severityLabels = { info: "提示", warning: "警告", error: "错误", critical: "严重" };

function collectWarnings(projects: readonly RuntimeProjectSummary[], currentProjectId: string | null) {
	const unique = new Map<string, { project: RuntimeProjectSummary; warning: Warning; stale: boolean }>();
	for (const project of projects) {
		const peer = project.owningPeerKanbanInstance;
		if (
			peer?.reachabilityStatus === "access_denied" ||
			(project.availability?.status === "unavailable" &&
				project.availability.reason === "owning_peer_kanban_instance_access_denied")
		)
			continue;
		const stale = peer !== undefined && peer.reachabilityStatus !== "reachable";
		for (const warning of project.mainlineTestTrainWarnings ?? []) {
			unique.set(JSON.stringify([project.id, warning.baseRef, warning.platformKey]), { project, warning, stale });
		}
	}
	return [...unique.entries()].sort(
		([, a], [, b]) =>
			Number(a.stale) - Number(b.stale) ||
			Number(b.project.id === currentProjectId) - Number(a.project.id === currentProjectId) ||
			b.warning.sinceMs - a.warning.sinceMs,
	);
}

// 当前项目、跨项目看板和移动 Focus 共用，放在可折叠导航以外。只读观察结果，不提供越权重试入口。
export function MainlineTestTrainWarningBanner({
	projects,
	currentProjectId,
}: {
	projects: readonly RuntimeProjectSummary[];
	currentProjectId: string | null;
}) {
	const entries = collectWarnings(projects, currentProjectId);
	if (!entries[0]) return null;
	const [, first] = entries[0];
	return (
		<details className="group min-w-0 shrink-0 border-b border-status-amber/40 bg-status-amber/10 text-xs text-text-primary">
			<summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 px-3 py-1.5 sm:min-h-8 [&::-webkit-details-marker]:hidden">
				<TriangleAlert aria-hidden className="size-4 shrink-0 text-status-amber" />
				<span role="status" className="shrink-0 font-semibold text-status-amber">
					{first.stale ? "列车离线记录" : "主线列车告警"}
					{entries.length > 1 ? ` · ${entries.length}` : ""}
				</span>
				<span className="min-w-0 flex-1 truncate">
					{guidance[first.warning.reason].title} · {first.project.name} ·{" "}
					{first.project.owningPeerKanbanInstance?.displayName ?? "本机"}
				</span>
				<ChevronDown aria-hidden className="size-4 shrink-0 group-open:rotate-180" />
			</summary>
			<ul className="max-h-[min(34dvh,20rem)] divide-y divide-status-amber/20 overflow-y-auto overscroll-contain px-3">
				{entries.map(([key, { project, warning, stale }]) => {
					const peer = project.owningPeerKanbanInstance;
					const { title, action } = guidance[warning.reason];
					return (
						<li key={key} className="space-y-1 py-2 leading-relaxed [overflow-wrap:anywhere]">
							<p className="font-semibold">
								{stale ? "离线记录 · " : ""}
								{project.name} · {peer?.displayName ?? "本机"} · {title}
								{warning.severity ? `（${severityLabels[warning.severity]}）` : ""}
							</p>
							<p>
								{warning.baseRef} · {warning.platformKey}
								{warning.targetCommit ? ` · ${warning.targetCommit.slice(0, 10)}` : ""}
							</p>
							<p>{stale ? "当前状态未知，重新连接后再确认。" : action}</p>
							<p className="text-text-secondary">
								自 {new Date(warning.sinceMs).toLocaleString()}
								{stale && peer?.lastSuccessfulReadAtEpochMs
									? ` · 上次同步 ${new Date(peer.lastSuccessfulReadAtEpochMs).toLocaleString()}`
									: ""}
								{!stale && warning.inFlight !== undefined ? ` · 在途 ${warning.inFlight} 趟` : ""}
								{!stale && warning.nextRetryAtMs
									? ` · 计划重试 ${new Date(warning.nextRetryAtMs).toLocaleString()}`
									: ""}
							</p>
						</li>
					);
				})}
			</ul>
		</details>
	);
}
