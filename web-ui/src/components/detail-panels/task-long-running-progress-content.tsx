import {
	AlertTriangle,
	Archive,
	Bot,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Circle,
	CircleDot,
	Clock,
	Copy,
	Cpu,
	ExternalLink,
	FileCheck2,
	FolderGit2,
	HelpCircle,
	Layers,
	ListTodo,
	Monitor,
	OctagonAlert,
	Plus,
	RefreshCw,
	RotateCcw,
	ShieldAlert,
	Sparkles,
	User,
	X,
	XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { TaskLongRunningProgressQueryErrorKind } from "@/runtime/task-long-running-progress-query";
import type {
	RuntimeMutateTaskDeliveryObjectivesRequest,
	RuntimeProjectedTaskCommandExecution,
	RuntimeTaskDeliveryObjective,
	RuntimeTaskDeliveryObjectivePhase,
	RuntimeTaskLongRunningProgressSnapshotResponse,
	RuntimeTaskParallelDeviceProgressEntry,
} from "@/runtime/types";

function formatRelativeAge(epochMs: number | null, nowMs: number): string {
	if (epochMs === null) return "未知";
	const diffSec = Math.max(0, Math.floor((nowMs - epochMs) / 1000));
	if (diffSec < 60) return `${diffSec}s 前`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m 前`;
	const diffHour = Math.floor(diffMin / 60);
	if (diffHour < 24) return `${diffHour}h ${diffMin % 60}m 前`;
	return `${Math.floor(diffHour / 24)}d 前`;
}

function formatClock(epochMs: number | null): string {
	if (epochMs === null) return "未知";
	return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function copyTextWithToast(value: string, label: string) {
	if (!navigator.clipboard) {
		showAppToast({ intent: "warning", message: `无法访问剪贴板：${value}` });
		return;
	}
	void navigator.clipboard.writeText(value).then(
		() => showAppToast({ intent: "success", message: `已复制${label}` }),
		() => showAppToast({ intent: "warning", message: `复制${label}失败` }),
	);
}

const OBJECTIVE_STATUS_META: Record<
	RuntimeTaskDeliveryObjective["status"],
	{ label: string; badgeClass: string; Icon: typeof Circle }
> = {
	open: { label: "待完成", badgeClass: "bg-surface-3 text-text-secondary", Icon: Circle },
	blocked: { label: "阻塞", badgeClass: "bg-status-red/15 text-status-red", Icon: OctagonAlert },
	achieved: { label: "已声明达成", badgeClass: "bg-status-green/15 text-status-green", Icon: CheckCircle2 },
	dropped: { label: "已放弃", badgeClass: "bg-surface-3 text-text-tertiary line-through", Icon: XCircle },
	unknown: { label: "未知", badgeClass: "bg-status-orange/15 text-status-orange", Icon: HelpCircle },
};

const DEVICE_STATUS_META: Record<
	RuntimeTaskParallelDeviceProgressEntry["status"],
	{ label: string; dotClass: string; textClass: string }
> = {
	running: { label: "执行中", dotClass: "bg-status-blue", textClass: "text-status-blue" },
	waiting: { label: "等待中", dotClass: "bg-status-purple", textClass: "text-status-purple" },
	blocked: { label: "受阻", dotClass: "bg-status-red", textClass: "text-status-red" },
	completed: { label: "已就绪", dotClass: "bg-status-green", textClass: "text-status-green" },
	offline: { label: "离线/未知", dotClass: "bg-status-orange", textClass: "text-status-orange" },
	unknown: { label: "未知", dotClass: "bg-text-tertiary", textClass: "text-text-tertiary" },
};

const WRITER_ROLE_META: Record<RuntimeTaskDeliveryObjective["writerRole"], { label: string; Icon: typeof Bot }> = {
	worker: { label: "Worker", Icon: Bot },
	orchestrator: { label: "Orchestrator", Icon: Cpu },
	user: { label: "人工", Icon: User },
};

function renderProgressOutcomeIcon(outcome: string) {
	if (outcome === "completed") {
		return (
			<span role="img" aria-label="已完成" className="mt-0.5 inline-flex shrink-0 text-status-green">
				<CheckCircle2 size={11} aria-hidden="true" />
			</span>
		);
	}
	if (outcome === "abandoned") {
		return (
			<span role="img" aria-label="已放弃" className="mt-0.5 inline-flex shrink-0 text-status-red">
				<XCircle size={11} aria-hidden="true" />
			</span>
		);
	}
	if (outcome === "outcome_unknown") {
		return (
			<span role="img" aria-label="结果未记录" className="mt-0.5 inline-flex shrink-0 text-text-tertiary">
				<HelpCircle size={11} aria-hidden="true" />
			</span>
		);
	}
	return (
		<span role="img" aria-label="正在进行" className="mt-0.5 inline-flex shrink-0 text-status-blue">
			<CircleDot size={11} aria-hidden="true" />
		</span>
	);
}

function ObjectiveRow({
	phaseId,
	objective,
	canMutate,
	onChangeStatus,
	onRemove,
	onKeepOpen,
}: {
	phaseId: string;
	objective: RuntimeTaskDeliveryObjective;
	canMutate: boolean;
	onChangeStatus: (
		phaseId: string,
		objective: RuntimeTaskDeliveryObjective,
		nextStatus: RuntimeTaskDeliveryObjective["status"],
	) => void;
	onRemove: (phaseId: string, objectiveId: string) => void;
	onKeepOpen?: () => void;
}) {
	const meta = OBJECTIVE_STATUS_META[objective.status];
	const StatusIcon = meta.Icon;
	const writerMeta = WRITER_ROLE_META[objective.writerRole];
	const WriterIcon = writerMeta.Icon;
	return (
		<div
			className="flex items-start gap-2 rounded border border-border/60 bg-surface-1/70 px-2 py-1.5 text-xs"
			data-delivery-objective-id={objective.objectiveId}
		>
			<span
				aria-hidden="true"
				className={cn("mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded", meta.badgeClass)}
			>
				<StatusIcon size={11} aria-hidden="true" />
			</span>
			<div className="min-w-0 flex-1">
				<div className="flex flex-wrap items-center gap-1.5">
					<span
						className={cn(
							"break-words font-medium text-text-primary",
							objective.status === "dropped" && "line-through text-text-tertiary",
						)}
					>
						{objective.title}
					</span>
					{canMutate ? (
						<select
							aria-label={`修改目标「${objective.title}」状态`}
							value={objective.status}
							onPointerDown={() => onKeepOpen?.()}
							onFocus={() => onKeepOpen?.()}
							onChange={(event) => {
								onKeepOpen?.();
								onChangeStatus(
									phaseId,
									objective,
									event.target.value as RuntimeTaskDeliveryObjective["status"],
								);
							}}
							className={cn(
								"cursor-pointer rounded border border-border/70 px-1 py-0.5 text-[10px] focus:border-accent focus:outline-none",
								meta.badgeClass,
							)}
						>
							<option value="open">待完成</option>
							<option value="blocked">阻塞</option>
							<option value="achieved">已声明达成</option>
							<option value="dropped">已放弃</option>
							<option value="unknown">未知</option>
						</select>
					) : (
						<span className={cn("rounded px-1 py-0.5 text-[10px]", meta.badgeClass)}>{meta.label}</span>
					)}
					{objective.targetDeviceLabel ? (
						<span className="inline-flex items-center gap-0.5 rounded bg-surface-3 px-1 py-0.5 text-[10px] text-text-secondary">
							<Monitor size={10} />
							{objective.targetDeviceLabel}
						</span>
					) : null}
					<span
						className="inline-flex items-center text-text-tertiary"
						role="img"
						aria-label={writerMeta.label}
						title={`写入者：${writerMeta.label}`}
					>
						<WriterIcon size={11} aria-hidden="true" />
					</span>
					{canMutate ? (
						<button
							type="button"
							aria-label={`移除目标「${objective.title}」`}
							title="移除此目标"
							onClick={() => onRemove(phaseId, objective.objectiveId)}
							className="ml-auto inline-flex items-center justify-center rounded p-0.5 text-text-tertiary hover:bg-surface-3 hover:text-status-red"
						>
							<X size={11} aria-hidden="true" />
						</button>
					) : null}
				</div>
				{objective.statusExplanation ? (
					<p className="mt-0.5 break-words text-[11px] text-text-secondary">{objective.statusExplanation}</p>
				) : null}
			</div>
		</div>
	);
}

function PhaseGroupBlock({
	phase,
	flattenSinglePhase,
	canMutate,
	onChangeObjectiveStatus,
	onRemoveObjective,
	onArchivePhase,
	onReopenPhase,
	onKeepOpen,
}: {
	phase: RuntimeTaskDeliveryObjectivePhase;
	flattenSinglePhase: boolean;
	canMutate: boolean;
	onChangeObjectiveStatus: (
		phaseId: string,
		objective: RuntimeTaskDeliveryObjective,
		nextStatus: RuntimeTaskDeliveryObjective["status"],
	) => void;
	onRemoveObjective: (phaseId: string, objectiveId: string) => void;
	onArchivePhase: (phaseId: string) => void;
	onReopenPhase: (phaseId: string) => void;
	onKeepOpen?: () => void;
}) {
	const [expanded, setExpanded] = useState(phase.status === "active");
	// 归档/重开后自动同步展开态，避免归档仍撑开或重开仍折叠。
	useEffect(() => {
		setExpanded(phase.status === "active");
	}, [phase.status]);
	const achievedCount = phase.objectives.filter((item) => item.status === "achieved").length;
	const blockedCount = phase.objectives.filter((item) => item.status === "blocked").length;

	// 活跃区把阻塞和待完成置顶，便于一眼看清剩余工作。
	const sortedObjectives = [...phase.objectives].sort((left, right) => {
		const rank = (status: RuntimeTaskDeliveryObjective["status"]) =>
			status === "blocked" ? 0 : status === "open" ? 1 : status === "unknown" ? 2 : status === "achieved" ? 3 : 4;
		return rank(left.status) - rank(right.status);
	});

	if (flattenSinglePhase && phase.status === "active") {
		return (
			<div className="space-y-1.5">
				{sortedObjectives.map((objective) => (
					<ObjectiveRow
						key={objective.objectiveId}
						phaseId={phase.phaseId}
						objective={objective}
						canMutate={canMutate}
						onChangeStatus={onChangeObjectiveStatus}
						onRemove={onRemoveObjective}
						onKeepOpen={onKeepOpen}
					/>
				))}
			</div>
		);
	}

	return (
		<div
			className={cn(
				"rounded-md border px-2 py-1.5",
				phase.status === "archived" ? "border-border/50 bg-surface-1/40" : "border-border bg-surface-2/60",
			)}
			data-delivery-objective-phase={phase.phaseId}
			data-delivery-objective-phase-status={phase.status}
		>
			<div className="flex items-center justify-between gap-2">
				<button
					type="button"
					onClick={() => setExpanded((prev) => !prev)}
					className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-text-primary"
				>
					{expanded ? (
						<ChevronDown size={13} className="shrink-0" />
					) : (
						<ChevronRight size={13} className="shrink-0" />
					)}
					<span className={cn("truncate", phase.status === "archived" && "text-text-secondary")}>
						{phase.title}
					</span>
					<span className="shrink-0 rounded bg-surface-3 px-1 py-0.5 text-[10px] text-text-secondary">
						{achievedCount}/{phase.objectives.length}
					</span>
					{blockedCount > 0 ? (
						<span className="shrink-0 rounded bg-status-red/15 px-1 py-0.5 text-[10px] text-status-red">
							阻塞 {blockedCount}
						</span>
					) : null}
					{phase.status === "archived" ? (
						<span className="shrink-0 rounded bg-surface-3 px-1 py-0.5 text-[10px] text-text-tertiary">
							已折叠归档
						</span>
					) : null}
				</button>
				{canMutate ? (
					phase.status === "active" ? (
						<button
							type="button"
							title="折叠归档此阶段（保留历史，释放活跃视口）"
							onClick={() => onArchivePhase(phase.phaseId)}
							className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-text-tertiary hover:bg-surface-3 hover:text-text-primary"
						>
							<Archive size={11} />
							<span>归档</span>
						</button>
					) : (
						<button
							type="button"
							title="重新展开为活跃阶段"
							onClick={() => onReopenPhase(phase.phaseId)}
							className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-text-tertiary hover:bg-surface-3 hover:text-text-primary"
						>
							<RotateCcw size={11} />
							<span>重开</span>
						</button>
					)
				) : null}
			</div>
			{phase.summary ? <p className="mt-1 pl-4 text-[11px] text-text-secondary">{phase.summary}</p> : null}
			{expanded ? (
				<div className="mt-1.5 space-y-1.5 pl-1">
					{sortedObjectives.length > 0 ? (
						sortedObjectives.map((objective) => (
							<ObjectiveRow
								key={objective.objectiveId}
								phaseId={phase.phaseId}
								objective={objective}
								canMutate={canMutate && phase.status === "active"}
								onChangeStatus={onChangeObjectiveStatus}
								onRemove={onRemoveObjective}
								onKeepOpen={onKeepOpen}
							/>
						))
					) : (
						<div className="text-[11px] text-text-tertiary">本阶段暂无登记目标（未知）</div>
					)}
				</div>
			) : null}
		</div>
	);
}

function BackgroundExecutionCard({
	execution,
	nowMs,
}: {
	execution: RuntimeProjectedTaskCommandExecution;
	nowMs: number;
}) {
	const cancelled = execution.revokedAtEpochMs !== null || execution.businessDisposition === "cancelled";
	const delivery = execution.resultDelivery;
	const receiptLabel = !delivery
		? null
		: delivery.state === "native_accepted"
			? "已确认接收"
			: delivery.awaitingTransportReceipt
				? "等待接收回执"
				: delivery.state === "submission_unknown"
					? "接收未确认"
					: "尚未提交";
	const launchLabel = {
		registered: "已登记",
		launching: "正在启动",
		running: "执行中",
		exited: "进程已退出",
		unknown: "启动状态未知",
	}[execution.launchState];
	const statusLabel = cancelled
		? "已取消"
		: execution.businessDisposition === "agent_review_ready"
			? "结果已就绪"
			: execution.businessDisposition === "machine_evidence_pending"
				? "等待机器证据"
				: execution.businessDisposition === "agent_judgment_required"
					? "等待 Agent 决策"
					: launchLabel;
	const hasRetryInfo =
		execution.retry.attemptsUsed > 0 ||
		execution.retry.maxAttempts !== null ||
		execution.retry.nextRetryAtEpochMs !== null ||
		execution.retry.observationStatus === "unknown";

	return (
		<div
			className="rounded-md border border-border bg-surface-1/80 p-2 text-xs"
			data-background-execution-id={execution.executionId}
		>
			<div className="flex flex-wrap items-center justify-between gap-1.5">
				<div className="flex min-w-0 items-center gap-1.5">
					<span className="truncate font-medium text-text-primary">{execution.label}</span>
					{execution.targetDeviceLabel ? (
						<span className="rounded bg-surface-3 px-1 py-0.5 text-[10px] text-text-secondary">
							{execution.targetDeviceLabel}
						</span>
					) : null}
				</div>
				<span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-secondary">{statusLabel}</span>
			</div>

			<dl className="mt-1.5 grid grid-cols-1 gap-x-3 gap-y-1 text-[11px] sm:grid-cols-2">
				{!cancelled && execution.stage !== statusLabel ? (
					<div className="flex gap-1">
						<dt className="shrink-0 text-text-tertiary">阶段：</dt>
						<dd className="min-w-0 break-words text-text-primary">{execution.stage ?? "未知"}</dd>
					</div>
				) : null}
				{!cancelled && execution.waitingOn ? (
					<div className="flex gap-1">
						<dt className="shrink-0 text-text-tertiary">等待对象：</dt>
						<dd className="min-w-0 break-words text-text-secondary">{execution.waitingOn}</dd>
					</div>
				) : null}
				<div className="flex gap-1">
					<dt className="shrink-0 text-text-tertiary">开始 / 真实进展：</dt>
					<dd className="min-w-0 text-text-secondary">
						{formatClock(execution.startedAtEpochMs)} /{" "}
						{execution.lastProgressAtEpochMs !== null
							? `${formatClock(execution.lastProgressAtEpochMs)} (${formatRelativeAge(execution.lastProgressAtEpochMs, nowMs)})`
							: `未知（心跳 ${formatRelativeAge(execution.updatedAtEpochMs, nowMs)}）`}
					</dd>
				</div>
				<div className="flex gap-1">
					<dt className="shrink-0 text-text-tertiary">失败重试：</dt>
					<dd className="min-w-0 text-text-secondary">
						{hasRetryInfo
							? `${execution.retry.attemptsUsed}${execution.retry.maxAttempts !== null ? `/${execution.retry.maxAttempts}` : ""}${execution.retry.nextRetryAtEpochMs ? ` · 下次 ${formatClock(execution.retry.nextRetryAtEpochMs)}` : ""}${execution.retry.observationStatus === "unknown" ? " · 观察未知" : ""}`
							: "无重试记录"}
					</dd>
				</div>
			</dl>

			{!cancelled && execution.blockingReason ? (
				<div className="mt-1.5 flex items-start gap-1 rounded bg-status-red/10 px-2 py-1 text-[11px] text-status-red">
					<ShieldAlert size={12} className="mt-0.5 shrink-0" />
					<span className="break-words">阻塞原因：{execution.blockingReason}</span>
				</div>
			) : null}

			{execution.unprovenSupervisorRecovery ? (
				<div className="mt-1.5 flex items-start gap-1 rounded bg-status-orange/10 px-2 py-1 text-[11px] text-status-orange">
					<AlertTriangle size={12} className="mt-0.5 shrink-0" />
					<span className="break-words">
						监督进程缺证（{execution.unprovenSupervisorRecovery.missingEvidence}），单飞恢复{" "}
						{execution.unprovenSupervisorRecovery.attemptsUsed}/{execution.unprovenSupervisorRecovery.maxAttempts}
					</span>
				</div>
			) : null}

			<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
				{execution.nextStep && execution.activity !== "history" ? (
					<span className="text-text-secondary">
						<span className="text-text-tertiary">下一步：</span>
						{execution.nextStep}
					</span>
				) : null}
				{delivery && !cancelled ? (
					<span
						className={execution.activity === "waiting_for_result" ? "text-status-orange" : "text-text-tertiary"}
					>
						结果通知：{receiptLabel}（尝试 {delivery.attemptCount} 次）
					</span>
				) : null}
			</div>

			{execution.evidenceLinks.length > 0 ? (
				<div className="mt-1.5 flex flex-wrap gap-1">
					{execution.evidenceLinks.map((link) => (
						<button
							key={`${link.kind}:${link.target}`}
							type="button"
							onClick={() => copyTextWithToast(link.target, `证据路径「${link.label}」`)}
							title={`${link.target}（状态：${link.readability}，点击复制路径）`}
							className={cn(
								"inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] hover:bg-surface-3",
								link.readability === "missing"
									? "border-status-orange/40 text-status-orange"
									: "border-border text-text-secondary",
							)}
						>
							<Copy size={10} className="shrink-0" />
							<span className="truncate">{link.label}</span>
							{link.readability === "missing" ? <span className="shrink-0">(缺失)</span> : null}
						</button>
					))}
				</div>
			) : null}
		</div>
	);
}

export function TaskLongRunningProgressContent({
	snapshot,
	loading,
	refreshing,
	errorKind,
	errorMessage,
	staleAfterRefreshError,
	surface,
	canMutateObjectives = false,
	mutatingObjectives = false,
	taskCardUpdatedAt,
	onRefresh,
	onMutateObjectives,
	onOpenRelatedTask,
	onCreateRelatedTask,
	onOpenInWorkbench,
	onKeepOpen,
}: {
	snapshot: RuntimeTaskLongRunningProgressSnapshotResponse | null;
	loading: boolean;
	refreshing: boolean;
	errorKind: TaskLongRunningProgressQueryErrorKind | null;
	errorMessage: string | null;
	staleAfterRefreshError: boolean;
	surface: "card_popover" | "workbench" | "mobile_tab";
	canMutateObjectives?: boolean;
	mutatingObjectives?: boolean;
	taskCardUpdatedAt?: number | null;
	onRefresh: () => void;
	onMutateObjectives?: (
		mutations: RuntimeMutateTaskDeliveryObjectivesRequest["mutations"],
		expectedTaskCardUpdatedAt: number,
	) => Promise<boolean>;
	onOpenRelatedTask?: (workspaceId: string, taskId: string, taskIncarnationCreatedAtEpochMs?: number) => void;
	onCreateRelatedTask?: () => void;
	onOpenInWorkbench?: () => void;
	onKeepOpen?: () => void;
}) {
	const [showAddObjective, setShowAddObjective] = useState(false);
	const [newObjectiveTitle, setNewObjectiveTitle] = useState("");
	const [newObjectivePhaseTitle, setNewObjectivePhaseTitle] = useState("");
	const [newObjectiveDevice, setNewObjectiveDevice] = useState("");
	const [showEarlierProgress, setShowEarlierProgress] = useState(false);
	const [showDescriptionFallback, setShowDescriptionFallback] = useState(false);
	const nowMs = snapshot?.observedAtEpochMs ?? Date.now();

	if (loading && !snapshot) {
		return (
			<div className="flex items-center justify-center gap-2 p-6 text-xs text-text-secondary">
				<Spinner size={14} />
				<span>正在聚合长程进度与证据…</span>
			</div>
		);
	}

	if (!snapshot) {
		return (
			<div className="space-y-2 p-3 text-xs" data-long-running-progress-empty-error={errorKind ?? "none"}>
				<div className="flex items-start gap-2 rounded-md border border-status-orange/40 bg-status-orange/10 p-2.5 text-status-orange">
					<AlertTriangle size={14} className="mt-0.5 shrink-0" />
					<div className="min-w-0 flex-1">
						<div className="font-medium">
							{errorKind === "peer_protocol_incompatible"
								? "对端协议不支持完整进度快照"
								: errorKind === "offline_or_unreachable"
									? "实例离线或不可达（进度未知）"
									: "暂无法读取长程进度（未知）"}
						</div>
						{errorMessage ? <p className="mt-0.5 break-words text-[11px] opacity-90">{errorMessage}</p> : null}
					</div>
				</div>
				<button
					type="button"
					onClick={onRefresh}
					className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-text-secondary hover:bg-surface-3 hover:text-text-primary"
				>
					<RefreshCw size={12} />
					<span>重试读取</span>
				</button>
			</div>
		);
	}

	const phases = snapshot.deliveryObjectivePhases;
	const activePhases = phases.filter((phase) => phase.status === "active");
	const archivedPhases = phases.filter((phase) => phase.status === "archived");
	const flattenSinglePhase = activePhases.length === 1 && archivedPhases.length === 0;
	const allActiveObjectivesSettled =
		activePhases.length > 0 &&
		activePhases.every((phase) =>
			phase.objectives.every((obj) => obj.status === "achieved" || obj.status === "dropped"),
		);

	// 始终以当前已渲染快照的 taskCardUpdatedAt 提交乐观锁，杜绝拿着最新卡片版本号覆盖掉后台刚更新的内容。
	const effectiveExpectedUpdatedAt = snapshot.taskCardUpdatedAt ?? taskCardUpdatedAt ?? snapshot.observedAtEpochMs;
	const canEditObjectives = Boolean(canMutateObjectives && onMutateObjectives && effectiveExpectedUpdatedAt != null);

	const handleChangeObjectiveStatus = (
		phaseId: string,
		objective: RuntimeTaskDeliveryObjective,
		nextStatus: RuntimeTaskDeliveryObjective["status"],
	) => {
		if (!canEditObjectives || !onMutateObjectives) return;
		void onMutateObjectives(
			[
				{
					action: "upsert_objective",
					phaseId,
					objectiveId: objective.objectiveId,
					title: objective.title,
					status: nextStatus,
					statusExplanation: objective.statusExplanation,
					targetDeviceLabel: objective.targetDeviceLabel ?? null,
				},
			],
			effectiveExpectedUpdatedAt,
		);
	};

	const handleRemoveObjective = (phaseId: string, objectiveId: string) => {
		if (!canEditObjectives || !onMutateObjectives) return;
		void onMutateObjectives([{ action: "remove_objective", phaseId, objectiveId }], effectiveExpectedUpdatedAt);
	};

	const handleArchivePhase = (phaseId: string) => {
		if (!canEditObjectives || !onMutateObjectives) return;
		void onMutateObjectives([{ action: "archive_phase", phaseId }], effectiveExpectedUpdatedAt);
	};

	const handleReopenPhase = (phaseId: string) => {
		if (!canEditObjectives || !onMutateObjectives) return;
		void onMutateObjectives([{ action: "reopen_phase", phaseId }], effectiveExpectedUpdatedAt);
	};

	const handleSubmitNewObjective = async () => {
		const trimmedTitle = newObjectiveTitle.trim();
		if (!trimmedTitle || !canEditObjectives || !onMutateObjectives) return;
		const targetPhase = activePhases.at(-1);
		const phaseTitle = newObjectivePhaseTitle.trim();
		const phaseId = phaseTitle
			? `phase-${Date.now()}`
			: (targetPhase?.phaseId ?? `phase-${activePhases.length + archivedPhases.length + 1}`);
		const ok = await onMutateObjectives(
			[
				{
					action: "upsert_objective",
					phaseId,
					...(phaseTitle ? { phaseTitle } : {}),
					objectiveId: `obj-${Date.now()}`,
					title: trimmedTitle,
					status: "open",
					...(newObjectiveDevice.trim() ? { targetDeviceLabel: newObjectiveDevice.trim() } : {}),
				},
			],
			effectiveExpectedUpdatedAt,
		);
		if (ok) {
			setNewObjectiveTitle("");
			setNewObjectivePhaseTitle("");
			setNewObjectiveDevice("");
			setShowAddObjective(false);
		}
	};

	const nativePlan = snapshot.nativePlan;
	const nativeCompletedCount = nativePlan.entries.filter((entry) => entry.status === "completed").length;
	const evidence = snapshot.verifiedEvidence;
	const currentExecutions = snapshot.backgroundExecutions.filter((exec) => exec.activity !== "history");
	const history = snapshot.backgroundExecutions.filter((exec) => exec.activity === "history");
	const waitingCount = currentExecutions.filter((exec) => exec.activity === "waiting_for_result").length;
	const hasAnyEvidence =
		evidence.pdvItems.length > 0 ||
		evidence.externalWorkflow !== null ||
		evidence.visualizations.length > 0 ||
		evidence.findingsSummary.totalCount > 0 ||
		evidence.executionEvidenceLinks.length > 0;

	return (
		<div
			className={cn(
				"flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto text-xs text-text-primary",
				surface === "card_popover" ? "p-3" : "p-2.5",
			)}
			data-task-long-running-progress-content=""
			data-progress-surface={surface}
		>
			{/* 顶部刷新与快捷动作条 */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<span
						className={cn(
							"inline-block h-2 w-2 shrink-0 rounded-full",
							snapshot.liveStatus.blockingSeverity === "blocked"
								? "bg-status-red"
								: snapshot.liveStatus.blockingSeverity === "warning"
									? "bg-status-orange"
									: snapshot.liveStatus.blockingSeverity === "waiting"
										? "bg-status-purple"
										: snapshot.liveStatus.turnOwner === "agent"
											? "bg-status-blue"
											: "bg-status-green",
						)}
					/>
					<span className="font-medium">
						{snapshot.liveStatus.turnOwner === "agent"
							? "Agent 回合"
							: snapshot.liveStatus.turnOwner === "user"
								? "等待用户"
								: "空闲 / 无活会话"}
					</span>
					<span className="text-[11px] text-text-tertiary">
						· 观察于 {formatClock(snapshot.freshness.snapshotObservedAtEpochMs)}
					</span>
				</div>
				<div className="flex items-center gap-1">
					{onOpenInWorkbench && surface === "card_popover" ? (
						<button
							type="button"
							onClick={onOpenInWorkbench}
							className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-accent hover:bg-surface-3"
						>
							<ExternalLink size={11} />
							<span>在工作台固定</span>
						</button>
					) : null}
					<button
						type="button"
						onClick={onRefresh}
						disabled={refreshing}
						aria-label="刷新任务进度"
						className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-text-secondary hover:bg-surface-3 hover:text-text-primary disabled:opacity-50"
					>
						<RefreshCw size={11} className={cn(refreshing && "animate-spin")} />
						<span>刷新</span>
					</button>
				</div>
			</div>

			{/* 陈旧/刷新失败/离线/交接恢复横幅 */}
			{staleAfterRefreshError || snapshot.freshness.status !== "live" ? (
				<div className="flex items-start gap-1.5 rounded-md border border-status-orange/40 bg-status-orange/10 px-2.5 py-1.5 text-[11px] text-status-orange">
					<AlertTriangle size={13} className="mt-0.5 shrink-0" />
					<span className="break-words">
						{staleAfterRefreshError
							? `刷新失败，以下内容可能已陈旧（${errorMessage ?? "原因未知"}）`
							: (snapshot.freshness.reason ?? `当前快照状态：${snapshot.freshness.status}`)}
					</span>
				</div>
			) : null}

			{snapshot.handoverAndRecovery.handoverNote ||
			snapshot.handoverAndRecovery.persistenceRecoveryNote ||
			snapshot.handoverAndRecovery.peerOwnershipTransferNote ||
			snapshot.handoverAndRecovery.hasUnprovenSupervisorRecovery ? (
				<div
					className="space-y-1 rounded-md border border-status-blue/30 bg-status-blue/10 px-2.5 py-1.5 text-[11px] text-text-primary"
					data-handover-recovery-banner=""
				>
					{snapshot.handoverAndRecovery.handoverNote ? (
						<div>交接：{snapshot.handoverAndRecovery.handoverNote}</div>
					) : null}
					{snapshot.handoverAndRecovery.persistenceRecoveryNote ? (
						<div>恢复：{snapshot.handoverAndRecovery.persistenceRecoveryNote}</div>
					) : null}
					{snapshot.handoverAndRecovery.peerOwnershipTransferNote ? (
						<div>跨机认领：{snapshot.handoverAndRecovery.peerOwnershipTransferNote}</div>
					) : null}
					{snapshot.handoverAndRecovery.hasUnprovenSupervisorRecovery ? (
						<div>后台监督：存在监督进程缺证项，正在按有界规则等待进程或原生证据。</div>
					) : null}
				</div>
			) : null}

			{/* 区 1：实时态势、等待对象、阻塞与双时间 */}
			<section
				className="rounded-md border border-border bg-surface-1/70 p-2.5"
				aria-label="实时态势与阻塞"
				data-progress-section="live-status"
			>
				<div className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-[11px] sm:grid-cols-2">
					<div className="flex items-center gap-1">
						<Clock size={11} className="shrink-0 text-text-tertiary" />
						<span className="text-text-tertiary">开始：</span>
						<span>{formatClock(snapshot.liveStatus.startedAtEpochMs)}</span>
					</div>
					<div className="flex items-center gap-1">
						<Sparkles size={11} className="shrink-0 text-text-tertiary" />
						<span className="text-text-tertiary">最后真实进展：</span>
						<span className="font-medium text-text-primary">
							{snapshot.liveStatus.lastRealProgressAtEpochMs !== null
								? `${formatClock(snapshot.liveStatus.lastRealProgressAtEpochMs)} (${formatRelativeAge(snapshot.liveStatus.lastRealProgressAtEpochMs, nowMs)})`
								: "未知"}
						</span>
						{snapshot.liveStatus.lastHeartbeatAtEpochMs !== null ? (
							<span className="text-text-tertiary">
								（心跳 {formatRelativeAge(snapshot.liveStatus.lastHeartbeatAtEpochMs, nowMs)}）
							</span>
						) : null}
					</div>
					<div className="flex gap-1">
						<span className="shrink-0 text-text-tertiary">等待对象：</span>
						<span className="min-w-0 break-words text-text-primary">{snapshot.liveStatus.waitingOn ?? "无"}</span>
					</div>
					<div className="flex gap-1">
						<span className="shrink-0 text-text-tertiary">下一步：</span>
						<span className="min-w-0 break-words text-text-secondary">
							{snapshot.liveStatus.nextStep ?? "未知"}
						</span>
					</div>
				</div>
				{snapshot.liveStatus.blockingReason || snapshot.liveStatus.retrySummary ? (
					<div
						className={cn(
							"mt-2 rounded px-2 py-1 text-[11px]",
							snapshot.liveStatus.blockingSeverity === "blocked"
								? "bg-status-red/12 text-status-red"
								: "bg-status-orange/12 text-status-orange",
						)}
					>
						{snapshot.liveStatus.blockingReason ? (
							<div className="break-words">阻塞/等待原因：{snapshot.liveStatus.blockingReason}</div>
						) : null}
						{snapshot.liveStatus.retrySummary ? <div>重试状态：{snapshot.liveStatus.retrySummary}</div> : null}
					</div>
				) : null}
			</section>

			{/* 区 2：并行设备与后台执行 */}
			{snapshot.parallelDevices.length > 0 || snapshot.backgroundExecutions.length > 0 ? (
				<section
					className="space-y-2"
					aria-label="并行设备与后台执行"
					data-progress-section="background-and-devices"
				>
					{snapshot.parallelDevices.length > 0 ? (
						<div className="space-y-1.5">
							<div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
								<Monitor size={12} />
								<span>并行设备与跨机状态（{snapshot.parallelDevices.length}）</span>
							</div>
							<div
								className={cn(
									"grid gap-1.5",
									surface === "mobile_tab" ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2",
								)}
								data-parallel-devices-matrix=""
							>
								{snapshot.parallelDevices.map((device) => {
									const meta = DEVICE_STATUS_META[device.status];
									return (
										<div
											key={device.deviceKey}
											className="rounded-md border border-border bg-surface-1/70 p-2 text-[11px]"
										>
											<div className="flex items-center justify-between gap-1.5">
												<span className="truncate font-medium text-text-primary">{device.deviceLabel}</span>
												<span
													className={cn(
														"inline-flex shrink-0 items-center gap-1 text-[10px]",
														meta.textClass,
													)}
												>
													<span className={cn("h-1.5 w-1.5 rounded-full", meta.dotClass)} />
													{meta.label}
												</span>
											</div>
											<div className="mt-1 break-words text-text-secondary">
												阶段：{device.stage ?? "未知"}
											</div>
											{device.versionOrSummary ? (
												<div className="mt-0.5 truncate text-text-tertiary">{device.versionOrSummary}</div>
											) : null}
											<div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10px] text-text-tertiary">
												<span>最后进展：{formatRelativeAge(device.lastProgressAtEpochMs, nowMs)}</span>
												{device.retrySummary ? <span>· {device.retrySummary}</span> : null}
											</div>
											{device.waitingOrBlockingReason ? (
												<div className="mt-1 break-words text-[10px] text-status-orange">
													{device.waitingOrBlockingReason}
												</div>
											) : null}
											{device.relatedTaskRef && onOpenRelatedTask ? (
												<button
													type="button"
													onClick={() =>
														onOpenRelatedTask(
															device.relatedTaskRef!.workspaceId,
															device.relatedTaskRef!.taskId,
															device.relatedTaskRef!.taskIncarnationCreatedAtEpochMs,
														)
													}
													className="mt-1 inline-flex items-center gap-1 text-[10px] text-accent hover:underline"
												>
													<ExternalLink size={10} />
													<span>打开关联任务 {device.relatedTaskRef.taskId}</span>
												</button>
											) : null}
										</div>
									);
								})}
							</div>
						</div>
					) : null}

					{snapshot.backgroundExecutions.length > 0 ? (
						<div className="space-y-1.5">
							<div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
								<FolderGit2 size={12} />
								<span>所属后台命令执行（{snapshot.backgroundExecutions.length}）</span>
								{waitingCount > 0 ? (
									<span className="text-status-orange">{waitingCount} 项等待结果接续</span>
								) : null}
							</div>
							{currentExecutions.map((exec) => (
								<BackgroundExecutionCard key={exec.executionId} execution={exec} nowMs={nowMs} />
							))}
							{history.length > 0 ? (
								<details className="space-y-1.5">
									<summary className="cursor-pointer text-[11px] text-text-secondary">
										历史执行（{history.length}）
									</summary>
									{history.map((exec) => (
										<BackgroundExecutionCard key={exec.executionId} execution={exec} nowMs={nowMs} />
									))}
								</details>
							) : null}
						</div>
					) : null}
				</section>
			) : null}

			{/* 区 3A：跨轮剩余交付目标（两级 Phase → Objective） */}
			<section className="space-y-1.5" aria-label="跨轮剩余交付目标" data-progress-section="delivery-objectives">
				<div className="flex flex-wrap items-center justify-between gap-1.5">
					<div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
						<Layers size={12} />
						<span>跨轮交付目标</span>
						<span className="rounded bg-surface-3 px-1 py-0.5 text-[10px] font-normal text-text-tertiary">
							声明态 · 不代表已验收
						</span>
					</div>
					<div className="flex items-center gap-1">
						{allActiveObjectivesSettled && onCreateRelatedTask ? (
							<button
								type="button"
								onClick={onCreateRelatedTask}
								className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] text-accent hover:bg-surface-3"
							>
								<Plus size={10} />
								<span>新建关联后续任务</span>
							</button>
						) : null}
						{canEditObjectives ? (
							<button
								type="button"
								onClick={() => {
									onKeepOpen?.();
									setShowAddObjective((prev) => !prev);
								}}
								className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 text-[10px] text-text-secondary hover:bg-surface-3 hover:text-text-primary"
							>
								<Plus size={10} />
								<span>新增目标</span>
							</button>
						) : null}
					</div>
				</div>

				{showAddObjective && canEditObjectives ? (
					<div className="space-y-1.5 rounded-md border border-border bg-surface-2 p-2 text-xs">
						<input
							type="text"
							value={newObjectiveTitle}
							onChange={(event) => setNewObjectiveTitle(event.target.value)}
							placeholder="交付目标简述（粗粒度里程碑，≤160字）"
							className="w-full rounded border border-border bg-surface-1 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
						/>
						<div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
							<input
								type="text"
								value={newObjectivePhaseTitle}
								onChange={(event) => setNewObjectivePhaseTitle(event.target.value)}
								placeholder="新 Phase 名称（可选，留空放当前活跃阶段）"
								className="rounded border border-border bg-surface-1 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
							/>
							<input
								type="text"
								value={newObjectiveDevice}
								onChange={(event) => setNewObjectiveDevice(event.target.value)}
								placeholder="目标设备标签（可选，如 M4 / WSA）"
								className="rounded border border-border bg-surface-1 px-2 py-1 text-[11px] text-text-primary focus:border-accent focus:outline-none"
							/>
						</div>
						<div className="flex justify-end gap-1.5">
							<button
								type="button"
								onClick={() => setShowAddObjective(false)}
								className="rounded px-2 py-0.5 text-[11px] text-text-tertiary hover:bg-surface-3"
							>
								取消
							</button>
							<button
								type="button"
								disabled={mutatingObjectives || !newObjectiveTitle.trim()}
								onClick={() => void handleSubmitNewObjective()}
								className="rounded bg-accent px-2 py-0.5 text-[11px] font-medium text-surface-0 disabled:opacity-50"
							>
								{mutatingObjectives ? "保存中…" : "保存目标"}
							</button>
						</div>
					</div>
				) : null}

				{phases.length > 0 ? (
					<div className="space-y-1.5">
						{activePhases.map((phase) => (
							<PhaseGroupBlock
								key={phase.phaseId}
								phase={phase}
								flattenSinglePhase={flattenSinglePhase}
								canMutate={canEditObjectives}
								onChangeObjectiveStatus={handleChangeObjectiveStatus}
								onRemoveObjective={handleRemoveObjective}
								onArchivePhase={handleArchivePhase}
								onReopenPhase={handleReopenPhase}
								onKeepOpen={onKeepOpen}
							/>
						))}
						{archivedPhases.map((phase) => (
							<PhaseGroupBlock
								key={phase.phaseId}
								phase={phase}
								flattenSinglePhase={false}
								canMutate={canEditObjectives}
								onChangeObjectiveStatus={handleChangeObjectiveStatus}
								onRemoveObjective={handleRemoveObjective}
								onArchivePhase={handleArchivePhase}
								onReopenPhase={handleReopenPhase}
								onKeepOpen={onKeepOpen}
							/>
						))}
					</div>
				) : (
					<div className="rounded-md border border-dashed border-border px-2.5 py-2 text-[11px] text-text-tertiary">
						<div>未登记结构化跨轮交付目标（未知）。</div>
						{snapshot.taskDescription ? (
							<div className="mt-1">
								<button
									type="button"
									onClick={() => setShowDescriptionFallback((prev) => !prev)}
									className="text-accent hover:underline"
								>
									{showDescriptionFallback ? "收起任务简介参照" : "查看任务简介参照"}
								</button>
								{showDescriptionFallback ? (
									<p className="mt-1 whitespace-pre-wrap break-words text-text-secondary">
										{snapshot.taskDescription}
									</p>
								) : null}
							</div>
						) : null}
					</div>
				)}
			</section>

			{/* 区 3B：本轮已做事项 vs 早先轮次 Progress */}
			<section className="space-y-1.5" aria-label="本轮已做事项与历史进展" data-progress-section="turn-progress">
				<div className="flex items-center justify-between gap-1.5 text-[11px] font-semibold text-text-secondary">
					<span>本轮已做与阶段进展</span>
					<span className="font-normal text-text-tertiary">
						本轮 {snapshot.turnProgress.currentTurnEntries.length} · 早先{" "}
						{snapshot.turnProgress.earlierEntries.length}
					</span>
				</div>
				{snapshot.turnProgress.currentTurnEntries.length > 0 ? (
					<div className="space-y-1 rounded-md border border-border bg-surface-1/70 p-2">
						{snapshot.turnProgress.currentTurnEntries.map((entry) => (
							<div key={entry.progressEntryId} className="flex items-start gap-1.5 text-[11px]">
								{renderProgressOutcomeIcon(entry.outcome)}
								<div className="min-w-0 flex-1">
									<span
										className={cn(
											"break-words",
											entry.outcome === "abandoned" && "line-through text-text-tertiary",
										)}
									>
										{entry.progressText}
									</span>
									{entry.outcomeExplanation ? (
										<span className="ml-1 text-text-tertiary">（{entry.outcomeExplanation}）</span>
									) : null}
								</div>
								<span className="shrink-0 text-[10px] text-text-tertiary">{formatClock(entry.updatedAt)}</span>
							</div>
						))}
					</div>
				) : snapshot.turnProgress.legacyFallbackGoal ? (
					<div className="rounded-md border border-border bg-surface-1/70 px-2 py-1.5 text-[11px] text-text-secondary">
						{snapshot.turnProgress.legacyFallbackGoal.isHistorical ? "上次进展" : "当前进展"}（结果未记录）：
						{snapshot.turnProgress.legacyFallbackGoal.goalText}
					</div>
				) : (
					<div className="text-[11px] text-text-tertiary">本轮暂无登记进展</div>
				)}

				{snapshot.turnProgress.earlierEntries.length > 0 ? (
					<div>
						<button
							type="button"
							onClick={() => setShowEarlierProgress((prev) => !prev)}
							className="inline-flex items-center gap-1 text-[11px] text-text-tertiary hover:text-text-primary"
						>
							{showEarlierProgress ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
							<span>早先轮次历史进展（{snapshot.turnProgress.earlierEntries.length}）</span>
						</button>
						{showEarlierProgress ? (
							<div className="mt-1 space-y-1 rounded-md border border-border/60 bg-surface-1/40 p-2">
								{snapshot.turnProgress.earlierEntries
									.slice()
									.reverse()
									.map((entry) => (
										<div
											key={entry.progressEntryId}
											className="flex items-start gap-1.5 text-[11px] text-text-secondary"
										>
											{renderProgressOutcomeIcon(entry.outcome)}
											<span className="min-w-0 flex-1 break-words">{entry.progressText}</span>
											<span className="shrink-0 text-[10px] text-text-tertiary">
												{formatClock(entry.updatedAt)}
											</span>
										</div>
									))}
							</div>
						) : null}
					</div>
				) : null}
			</section>

			{/* 区 3C：可变原生计划（只读，含协议不支持与过期事件提示） */}
			<section className="space-y-1.5" aria-label="可变原生计划" data-progress-section="native-plan">
				<div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
					<div className="flex items-center gap-1.5 font-semibold text-text-secondary">
						<ListTodo size={12} />
						<span>可变原生计划</span>
						<span className="rounded bg-surface-3 px-1 py-0.5 text-[10px] font-normal text-text-tertiary">
							{nativePlan.protocolLabel}
						</span>
						<span className="rounded bg-surface-3 px-1 py-0.5 text-[10px] font-normal text-text-tertiary">
							可重写 · 非验收
						</span>
					</div>
					{nativePlan.entries.length > 0 ? (
						<span className="text-[10px] text-text-tertiary">
							{nativeCompletedCount}/{nativePlan.entries.length}
						</span>
					) : null}
				</div>

				{nativePlan.isHistorical ? (
					<div
						className="rounded border border-status-orange/30 bg-status-orange/10 px-2 py-1 text-[11px] text-status-orange"
						data-native-plan-stale-banner=""
					>
						历史快照（已失效）：{nativePlan.staleReason ?? "早于本轮最新用户输入"}
					</div>
				) : null}

				{nativePlan.protocolSupport === "protocol_unsupported" ||
				nativePlan.protocolSupport === "peer_protocol_incompatible" ? (
					<div
						className="flex items-start gap-1.5 rounded-md border border-border/70 bg-surface-1/50 px-2.5 py-1.5 text-[11px] text-text-tertiary"
						data-native-plan-unsupported=""
					>
						<HelpCircle size={13} className="mt-0.5 shrink-0" />
						<span>{nativePlan.unsupportedReason ?? "当前 Agent / 协议不支持结构化原生计划。"}</span>
					</div>
				) : nativePlan.entries.length === 0 ? (
					<div className="rounded-md border border-dashed border-border/70 px-2.5 py-1.5 text-[11px] text-text-tertiary">
						{nativePlan.unsupportedReason ?? "协议支持，但本轮尚未产生原生计划条目。"}
					</div>
				) : (
					<div
						className={cn(
							"space-y-1 rounded-md border border-border bg-surface-1/70 p-2",
							nativePlan.isHistorical && "opacity-65",
						)}
					>
						{nativePlan.entries.map((entry, idx) => (
							<div
								key={entry.id ?? `${idx}-${entry.content.slice(0, 20)}`}
								className="flex items-start gap-1.5 text-[11px]"
							>
								{entry.status === "completed" ? (
									<span
										role="img"
										aria-label="已完成"
										className="mt-0.5 inline-flex shrink-0 text-status-green"
									>
										<CheckCircle2 size={11} aria-hidden="true" />
									</span>
								) : entry.status === "in_progress" ? (
									<span
										role="img"
										aria-label="正在进行"
										className="mt-0.5 inline-flex shrink-0 text-status-blue"
									>
										<CircleDot size={11} aria-hidden="true" />
									</span>
								) : entry.status === "cancelled" ? (
									<span role="img" aria-label="已取消" className="mt-0.5 inline-flex shrink-0 text-status-red">
										<XCircle size={11} aria-hidden="true" />
									</span>
								) : (
									<span
										role="img"
										aria-label="待完成"
										className="mt-0.5 inline-flex shrink-0 text-text-tertiary"
									>
										<Circle size={11} aria-hidden="true" />
									</span>
								)}
								<span
									className={cn(
										"min-w-0 flex-1 break-words",
										entry.status === "completed" || entry.status === "cancelled"
											? "text-text-tertiary line-through"
											: "text-text-primary",
									)}
								>
									{entry.content}
								</span>
							</div>
						))}
					</div>
				)}
			</section>

			{/* 区 4：实测结果与验收证据 */}
			<section className="space-y-1.5" aria-label="实测结果与验收证据" data-progress-section="verified-evidence">
				<div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
					<FileCheck2 size={12} />
					<span>实测结果与验收证据</span>
				</div>

				{!hasAnyEvidence ? (
					<div className="rounded-md border border-dashed border-border px-2.5 py-2 text-[11px] text-text-tertiary">
						暂无实测结果或验收证据（未知）。计划勾选与自报进展不等于实测通过。
					</div>
				) : (
					<div className="space-y-2">
						{evidence.pdvItems.length > 0 ? (
							<div className="space-y-1 rounded-md border border-border bg-surface-1/70 p-2">
								<div className="text-[10px] font-medium text-text-tertiary">部署后验证（PDV）</div>
								{evidence.pdvItems.map((item) => (
									<div key={item.definitionId} className="flex items-start justify-between gap-2 text-[11px]">
										<div className="flex min-w-0 items-start gap-1.5">
											{item.verified ? (
												<CheckCircle2 size={12} className="mt-0.5 shrink-0 text-status-green" />
											) : item.runStatus === "failed" ? (
												<XCircle size={12} className="mt-0.5 shrink-0 text-status-red" />
											) : (
												<Clock size={12} className="mt-0.5 shrink-0 text-text-tertiary" />
											)}
											<div className="min-w-0">
												<div className="break-words text-text-primary">{item.title}</div>
												{item.outputExcerpt ? (
													<div className="mt-0.5 line-clamp-2 font-mono text-[10px] text-text-tertiary">
														{item.outputExcerpt}
													</div>
												) : null}
											</div>
										</div>
										<span className="shrink-0 rounded bg-surface-3 px-1 py-0.5 text-[10px] text-text-secondary">
											{item.kind === "automated_script"
												? item.exitCode !== null
													? `exit ${item.exitCode}`
													: (item.runStatus ?? "未运行")
												: item.verified
													? "人工已核"
													: "待人工核"}
										</span>
									</div>
								))}
							</div>
						) : null}

						{evidence.externalWorkflow ? (
							<div className="rounded-md border border-border bg-surface-1/70 p-2 text-[11px]">
								<div className="font-medium text-text-secondary">
									外部工作流：{evidence.externalWorkflow.pluginId} / {evidence.externalWorkflow.runId}
								</div>
								<div className="mt-0.5 text-text-tertiary">
									阶段：{evidence.externalWorkflow.businessStage ?? "未知"} · 资格：
									{evidence.externalWorkflow.executionQualification ?? "未知"}
								</div>
							</div>
						) : null}

						{evidence.visualizations.length > 0 ? (
							<div className="rounded-md border border-border bg-surface-1/70 p-2 text-[11px]">
								<div className="text-[10px] font-medium text-text-tertiary">已发布可视化报告</div>
								<div className="mt-1 space-y-1">
									{evidence.visualizations.map((viz) => (
										<div key={viz.artifactId} className="flex items-center justify-between gap-2">
											<span className="truncate text-text-primary">{viz.title}</span>
											<span className="shrink-0 text-[10px] text-text-tertiary">v{viz.version}</span>
										</div>
									))}
								</div>
							</div>
						) : null}

						{evidence.findingsSummary.totalCount > 0 ? (
							<div className="rounded-md border border-border bg-surface-1/70 p-2 text-[11px]">
								<div className="text-[10px] font-medium text-text-tertiary">
									探索发现（共 {evidence.findingsSummary.totalCount} · 已确认{" "}
									{evidence.findingsSummary.acceptedCount} · 待确认 {evidence.findingsSummary.pendingCount}）
								</div>
								<div className="mt-1 space-y-0.5">
									{evidence.findingsSummary.recentItems.map((finding) => (
										<div key={finding.findingId} className="flex items-center justify-between gap-2">
											<span className="truncate text-text-secondary">{finding.title}</span>
											<span className="shrink-0 text-[10px] text-text-tertiary">
												{finding.provenanceCount} 溯源
											</span>
										</div>
									))}
								</div>
							</div>
						) : null}

						{evidence.executionEvidenceLinks.length > 0 ? (
							<div className="rounded-md border border-border bg-surface-1/70 p-2 text-[11px]">
								<div className="text-[10px] font-medium text-text-tertiary">后台执行证据文件</div>
								<div className="mt-1 flex flex-wrap gap-1">
									{evidence.executionEvidenceLinks.map((link) => (
										<button
											key={`${link.kind}:${link.target}`}
											type="button"
											onClick={() => copyTextWithToast(link.target, `证据路径「${link.label}」`)}
											title={`${link.target}（${link.readability}，点击复制）`}
											className={cn(
												"inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] hover:bg-surface-3",
												link.readability === "missing"
													? "border-status-orange/40 text-status-orange"
													: "border-border text-text-secondary",
											)}
										>
											<Copy size={10} className="shrink-0" />
											<span className="truncate">{link.label}</span>
											{link.readability === "missing" ? <span>(不可读/缺失)</span> : null}
										</button>
									))}
								</div>
							</div>
						) : null}
					</div>
				)}
			</section>
		</div>
	);
}
