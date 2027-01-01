import type {
	ReflectionApproval,
	ReflectionConfig,
	ReflectionPage,
	ReflectionStatus,
	ReflectionTrigger,
} from "@runtime-contract";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { useInterval } from "@/utils/react-use";

const modes = { off: "关闭", observe: "仅观察", pilot: "有限试点" } as const;
const labels: Record<ReflectionTrigger, string> = { pre_compact: "压缩前", handback: "交回后", before_cold: "临冷前" };
const reasons: Record<string, string> = {
	observe_only: "仅观察",
	duplicate: "同一进展已在处理",
	not_admitted: "未进入试点执行",
	provider_unavailable: "未接入热分身",
	native_chat_unavailable: "Codex 原生对话尚未接入热反思",
	unverified_configuration: "配置尚未验证",
	capture_unavailable: "尚未取得可验证分身",
	no_native_boundary: "缺少原生截止点",
	cache_anchor_unavailable: "无缓存锚点",
	cache_already_cold: "缓存已冷",
	cache_expired: "缓存已过期",
	budget_or_path_unavailable: "预算不足或路径停用",
	missing_binding: "缺少会话身份",
	pair_unavailable: "缺同源证据",
	child_compacted: "分身发生压缩",
	source_changed: "会话来源不匹配或已变化",
	snapshot_expired: "获取快照超时",
	boundary_unavailable: "缺少历史边界",
	handback_boundary_missing: "已有交回记录，缺少完整会话边界",
	handback_not_visible: "已有交回记录，未核实父历史中的结果",
	path_paused: "路径已暂停",
	replayed: "延迟重放",
	ineligible: "当前不符合条件",
	unverified_cache: "缓存未达标",
	source_unavailable: "配置未校准或无法核实来源",
	native_result_unknown: "原生结果未确认",
	parent_not_ready: "父回合、转录或工具目录尚未就绪",
	version_not_measured: "当前原生版本未经校准",
	host_version_mismatch: "受管宿主握手与启动版本不一致或缺少证据",
	history_too_large: "历史超过核验范围",
	history_record_too_large: "父会话转录中有单条记录超过 8 MiB",
	capability_unavailable: "所需的分身能力尚未验证",
	tool_profile_timeout: "分身工具目录查询超时",
	guidance_not_measured: "系统指导不在校准范围",
	tools_not_measured: "工具或插件配置不在校准范围",
	route_not_measured: "模型服务或路由未核实",
	parent_usage_unavailable: "父轮自然用量未核实",
	parent_cache_unverified: "无法确认父历史净热读达到门槛",
	window_too_small: "上下文余量不足",
	boundary_not_measured: "此类边界尚未校准",
	not_submitted: "原生请求未提交",
	tool_profile_changed: "分身与父会话的工具不一致",
	native_observation_timeout: "原生观测超时",
	interrupt_unconfirmed: "子回合中断未确认",
	cleanup_unconfirmed: "子终端回收未确认",
	busy: "已有反思进行中",
	lease_expired: "作业已过期",
	missing_usage: "计量缺失",
	empty_response: "未收到报告",
	limit_exceeded: "工具续轮超出预留",
	fork_mismatch: "分身身份不符",
	config_changed: "设置已变更",
	cache_lost_across_process_restart: "进程已更换",
	already_compacted_without_follow_up_turn: "压缩后尚无新请求",
	cancelled: "已取消",
	complete: "已完成",
	active: "运行中",
	incomplete: "未完成",
	unknown: "结果未确认",
	fork_alias: "分身身份重复",
	reply_mismatch: "回复归属异常",
	unexpected_fork: "意外的分身",
	cache_ttl_unmeasured: "尚无缓存时长证据",
	antigravity_model_unmeasured: "当前模型缺少缓存证据",
};

function ChildApprovals({ workspaceId }: { workspaceId: string }) {
	const [pending, setPending] = useState<ReflectionApproval[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const revision = useRef(0);
	const reload = useCallback(async () => {
		const request = ++revision.current;
		try {
			const items = await getRuntimeTrpcClient(workspaceId).reflection.listApprovals.query();
			if (revision.current === request) setPending(items);
		} catch {
			if (revision.current === request) setPending([]);
		}
	}, [workspaceId]);
	useEffect(() => {
		void reload();
		return () => {
			revision.current++;
		};
	}, [reload]);
	useInterval(
		() => {
			if (!document.hidden) void reload();
		},
		busy ? null : 5000,
	);
	const decide = async (id: string, accepted: boolean) => {
		setBusy(true);
		setError("");
		try {
			const ok = await getRuntimeTrpcClient(workspaceId).reflection.decide.mutate({ id, accepted });
			if (!ok) setError("请求已结束，请核对最新状态。");
		} catch {
			setError("未确认送达，请核对最新状态。");
		} finally {
			await reload();
			setBusy(false);
		}
	};
	return (
		<div className="mt-2">
			<p className="text-text-secondary text-xs">分身的额外命令审批仅在此处处理，90 秒内未处理自动拒绝。</p>
			{pending.map((item) => (
				<div role="alert" key={item.id} className="my-2 rounded border border-border p-3">
					<strong>{item.taskId} · 分身申请执行命令</strong>
					<p className="break-all text-xs text-text-secondary">
						{item.childId} · {item.cwd} {item.environment}
					</p>
					{item.reason && <p className="break-words">{item.reason}</p>}
					<pre className="whitespace-pre-wrap break-all my-2" dir="ltr">
						{item.command}
					</pre>
					<div className="flex gap-2">
						<Button size="sm" disabled={busy} onClick={() => void decide(item.id, false)}>
							拒绝
						</Button>
						<Button size="sm" disabled={busy} onClick={() => void decide(item.id, true)}>
							仅允许这一次
						</Button>
					</div>
				</div>
			))}
			{error && <p role="status">{error}</p>}
		</div>
	);
}

function ReflectionPanel({ workspaceId }: { workspaceId: string }) {
	const [expanded, setExpanded] = useState(false);
	const modeId = useId();
	const [status, setStatus] = useState<ReflectionStatus>();
	const [draft, setDraft] = useState<ReflectionConfig>();
	const [page, setPage] = useState<ReflectionPage>();
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const action = async (
		kind: "load" | "apply" | "reports" | "next" | "resume",
		paused?: ReflectionStatus["paused"][number],
	) => {
		if (busy) return;
		setBusy(true);
		setMessage("");
		try {
			const api = getRuntimeTrpcClient(workspaceId).reflection;
			if (kind === "resume" && paused) {
				const changed = await api.resumeProfile.mutate({ profile: paused.profile, at: paused.at });
				if (changed)
					setStatus(
						(previous) =>
							previous && {
								...previous,
								paused: previous.paused.filter((p) => p.profile !== paused.profile || p.at !== paused.at),
							},
					);
				setMessage(changed ? "已解除暂停，后续新边界将重新核验。" : "该记录已变化，请先刷新。");
				return;
			}
			if (kind === "reports" || kind === "next") {
				setPage(
					await api.read.query({ after: kind === "next" ? (page?.cursor ?? undefined) : undefined, limit: 5 }),
				);
				return;
			}
			const updated =
				kind === "apply" && status && draft
					? await api.configure.mutate({
							revision: status.revision,
							config: draft.mode === "pilot" ? draft : { ...status.config, mode: draft.mode },
						})
					: await api.status.query();
			setStatus(updated);
			setDraft(updated.config);
			if (kind === "apply") setMessage("已保存本项目的反思设置。");
		} catch {
			setMessage("无法完成操作，请在本机项目中刷新设置后重试。");
		} finally {
			setBusy(false);
		}
	};
	const invalid =
		draft?.mode === "pilot" &&
		(!Number.isSafeInteger(draft.maxCalls) ||
			draft.maxCalls < 1 ||
			!Number.isSafeInteger(draft.maxColdInputTokens) ||
			draft.maxColdInputTokens < 1);
	return (
		<details
			data-verification-anchor="project-reflection"
			className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4 text-[13px]"
			onToggle={(event) => {
				setExpanded(event.currentTarget.open);
				if (event.currentTarget.open && !status) void action("load");
			}}
		>
			<summary className="cursor-pointer font-semibold">
				热分身自反思
				{status && <span className="ml-2 text-text-secondary font-normal">{modes[status.config.mode]}</span>}
			</summary>
			{expanded && status?.config.mode === "pilot" && <ChildApprovals workspaceId={workspaceId} />}
			{status && draft && (
				<>
					<p className="my-2 text-text-secondary">
						观察模式只记录触发与跳过原因。试点目前仅支持受管 Codex 终端的已完成回合。
						分身继承主会话权限，报告仅存本机。压缩前 Hook 在后续启动的会话生效，当前只记录观察。
						开放对照需先验证同源双分身的缓存复用，符合条件后额外抽取 10%。
					</p>
					<label htmlFor={modeId} className="flex items-center justify-between gap-2">
						运行方式
						<NativeSelect
							id={modeId}
							aria-label="反思运行方式"
							value={draft.mode}
							disabled={busy}
							onChange={(event) => setDraft({ ...draft, mode: event.target.value as ReflectionConfig["mode"] })}
						>
							{Object.entries(modes).map(([id, label]) => (
								<option key={id} value={id}>
									{label}
								</option>
							))}
						</NativeSelect>
					</label>
					{draft.mode === "pilot" && (
						<>
							<div className="my-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
								{(["maxCalls", "maxColdInputTokens"] as const).map((field) => (
									<label key={field} className="flex flex-col gap-1">
										{field === "maxCalls" ? "累计调用上限" : "累计冷读上限（tokens）"}
										<input
											type="number"
											min={1}
											step={1}
											value={draft[field] || ""}
											disabled={busy}
											onChange={(e) => setDraft({ ...draft, [field]: Number(e.target.value) })}
											className="w-full h-8 rounded border border-border bg-surface-1 px-2 text-text-primary"
										/>
									</label>
								))}
							</div>
							<label className="flex items-center gap-2">
								<input
									type="checkbox"
									checked={draft.allowSupplement}
									disabled={busy}
									onChange={(e) => setDraft({ ...draft, allowSupplement: e.target.checked })}
								/>
								允许解盲前随机追加一次中性补证
							</label>
							<p className="mt-2 text-text-secondary">
								分身须通过受管 Codex
								的来源、工具、权限与缓存检查。压缩开始记录只说明捕获到事件。长时间闲置后的临冷、压缩前和同源配对仍可能只有观察记录。每个分身回合预留
								4 次请求，每次按完整窗口计算。例如窗口为 258,400 时，单轮至少要留 1,033,600 个冷读
								token。工具续轮可能超出预留，发生后保留已返回的报告并暂停该配置。累计计入预算{" "}
								{status.chargedCalls} 次、{status.chargedColdInputTokens.toLocaleString()} 个输入
								token。已确认用量按实结算，未知保留预扣，关闭后不重置。已取得计量 {status.measuredCalls}{" "}
								次，实际冷读 {status.measuredColdInputTokens.toLocaleString()} 个 token。
							</p>
						</>
					)}
					<div className="my-2 flex items-center gap-2 flex-wrap">
						<Button
							size="sm"
							disabled={busy || invalid || JSON.stringify(status.config) === JSON.stringify(draft)}
							onClick={() => void action("apply")}
						>
							单独保存反思设置
						</Button>
						<Button size="sm" variant="ghost" disabled={busy} onClick={() => void action("load")}>
							刷新
						</Button>
					</div>
					<p>
						记录 {status.observations} 次观察及缺口 · 冻结 {status.reports} 份首报 · 可配对 {status.eligiblePairs}
						，抽中 {status.sampledPairs}，两组均有计量 {status.measuredPairs}，两份首报均冻结 {status.frozenPairs}
						，完成解盲 {status.completePairs}
					</p>
					{status.paused.map((item) => (
						<div key={item.profile} className="my-2 rounded border border-border p-2">
							<p>
								已暂停 {item.profile.slice(0, 8)} · {reasons[item.reason] ?? item.reason} ·{" "}
								{new Date(item.at).toLocaleString()}
							</p>
							<Button size="sm" disabled={busy} onClick={() => void action("resume", item)}>
								已核查，恢复此配置
							</Button>
						</div>
					))}
					<ul className="my-2 text-text-secondary">
						{status.recent.slice(0, 5).map((r) => (
							<li key={r.id} className="break-words">
								<time dateTime={new Date(r.at).toISOString()}>{new Date(r.at).toLocaleString()}</time> ·{" "}
								{r.taskId} · {r.triggers.map((t) => labels[t]).join(" / ")} ·{" "}
								{reasons[r.reason ?? r.status] ?? r.reason ?? r.status}
								{r.minimumCalls !== null && r.minimumColdInputTokens !== null && (
									<span>
										{" "}
										· 单轮需剩余 {r.minimumCalls} 次调用和 {r.minimumColdInputTokens.toLocaleString()} 个冷读
										token
									</span>
								)}
							</li>
						))}
					</ul>
					{status.reports > 0 && (
						<Button variant="ghost" size="sm" disabled={busy} onClick={() => void action("reports")}>
							查看本机首报
						</Button>
					)}
					{page?.items.map((item) => (
						<details key={item.reportId} className="mt-2">
							<summary className="cursor-pointer">
								{item.source.taskId} · {item.triggers.map((t) => labels[t]).join(" / ")} ·{" "}
								{new Date(item.frozenAt).toLocaleString()}
							</summary>
							<p className="text-xs text-text-secondary break-all">
								{item.model} · {item.source.coverage === "previous_complete" ? "截至上一完整轮" : "当前边界"} ·{" "}
								{item.source.turnId}
								{item.warnings.length > 0 && <> · {item.warnings.map((k) => reasons[k]).join(" / ")}</>}
							</p>
							<pre className="whitespace-pre-wrap break-words max-h-64 overflow-auto font-sans">{item.text}</pre>
						</details>
					))}
					{page?.more && (
						<Button variant="ghost" size="sm" disabled={busy} onClick={() => void action("next")}>
							下一页
						</Button>
					)}
				</>
			)}
			{!status && !busy && message && (
				<Button size="sm" variant="ghost" onClick={() => void action("load")}>
					重试
				</Button>
			)}
			{(message || busy) && (
				<p role="status" className="my-2 text-text-secondary">
					{busy ? "处理中…" : message}
				</p>
			)}
		</details>
	);
}

export function ProjectReflection({ workspaceId }: { workspaceId: string | null }) {
	return workspaceId && !looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId) ? (
		<ReflectionPanel key={workspaceId} workspaceId={workspaceId} />
	) : null;
}
