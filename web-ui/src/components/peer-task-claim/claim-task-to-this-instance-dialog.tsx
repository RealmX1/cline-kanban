import { AlertTriangle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import {
	isPeerTaskClaimRecordStillMoving,
	PEER_TASK_CLAIM_PHASE_LABEL,
	PeerTaskClaimProgressView,
} from "@/components/peer-task-claim/peer-task-claim-progress-view";
import {
	buildPeerTaskClaimTargetPreviewFields,
	buildPeerTaskClaimTargetStartFields,
	describePeerTaskClaimNotStartedEntry,
	describePeerTaskClaimStartAction,
	isPeerTaskClaimTargetSelectionComplete,
	PeerTaskClaimTargetProjectField,
	type PeerTaskClaimTargetSelection,
	peerTaskClaimTargetPreviewKey,
	refreshPeerTaskClaimTargetSelectionFromPreview,
	resolveAutomaticPeerTaskClaimTargetSelection,
} from "@/components/peer-task-claim/peer-task-claim-target-project-field";
import { AgentBrandIcon, resolveAgentDisplayName } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog as Dialog } from "@/components/ui/non-modal-form-dialog";
import { Spinner } from "@/components/ui/spinner";
import {
	type PeerTaskClaimPreviewResponse,
	type PeerTaskClaimRecord,
	previewPeerTaskClaim,
	startPeerTaskClaimFromExplicitUserGesture,
} from "@/runtime/peer-task-claim-query";
import { parseRemoteProjectId } from "@/utils/peer-task-claim-card-presentation";

// 「认领到本机」：在统一看板里另一台实例的卡上发起，把它连同工作树、会话与执行权迁到本机（docs/peer-kanban-instance-task-claim.md）。
// 预检 → 选目标项目与选项 → 发起。认领一旦受理，对话框就收尾为绑定这条认领的进度视图，不留可再次提交的表单；
// 同一张卡已有进行中的认领时，直接打开那一条。目标项目可以是已登记的项目、本机常用目录里找到的同一仓库
//（随认领显式登记），或从来源 origin 克隆再登记；要登记或克隆的路径完整列出、按钮文案说明，用户点认领即授权。

const PERMISSION_MODE_RANK: Record<string, number> = {
	ask_for_every_tool_use: 0,
	auto_approve_file_edits_only: 1,
	bypass_all_permission_prompts: 2,
};

const PERMISSION_MODE_LABEL: Record<string, string> = {
	ask_for_every_tool_use: "每次询问",
	auto_approve_file_edits_only: "自动批准文件编辑",
	bypass_all_permission_prompts: "全部放行",
};

const CONTINUATION_LABEL = {
	native_resume: "原生续接",
	native_fork: "原生 fork 到新路径",
	fresh_session: "fallback 成全新会话",
} as const;

const KEEP_PERMISSION_MODE_CONFIRMATION = "保留来源卡更宽的权限档位";

function formatBytes(bytes: number): string {
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function ClaimTaskToThisInstanceDialog({
	open,
	onOpenChange,
	remoteProjectId,
	taskId,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	remoteProjectId: string;
	taskId: string;
}): React.ReactElement {
	const remote = parseRemoteProjectId(remoteProjectId);
	const sourcePeerInstanceId = remote?.persistentKanbanInstanceId ?? null;
	const sourceWorkspaceId = remote?.workspaceId ?? null;
	const [targetSelection, setTargetSelection] = useState<PeerTaskClaimTargetSelection | null>(null);
	// 预检按哪个目标算：改克隆路径不重新预检。
	const targetPreviewKey = peerTaskClaimTargetPreviewKey(targetSelection);
	const targetSelectionRef = useRef(targetSelection);
	targetSelectionRef.current = targetSelection;
	const [preview, setPreview] = useState<PeerTaskClaimPreviewResponse | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [busyStrategy, setBusyStrategy] = useState<"wait_until_ready" | "interrupt">("wait_until_ready");
	const [keepSourceAgentPermissionMode, setKeepSourceAgentPermissionMode] = useState(false);
	const [claimId, setClaimId] = useState<string | null>(null);
	const [startMessage, setStartMessage] = useState<string | null>(null);
	const [isStarting, setIsStarting] = useState(false);
	const initiatedClaimInThisDialogRef = useRef(false);
	const onOpenChangeRef = useRef(onOpenChange);
	onOpenChangeRef.current = onOpenChange;
	const {
		progress: submissionProgress,
		begin: beginSubmissionProgress,
		advanceStage: advanceSubmissionStage,
		update: updateSubmissionProgress,
		complete: completeSubmissionProgress,
		fail: failSubmissionProgress,
		clear: clearSubmissionProgress,
	} = useFloatingFormSubmissionProgress();
	useEffect(() => {
		if (!open) {
			initiatedClaimInThisDialogRef.current = false;
			clearSubmissionProgress();
		}
	}, [open, clearSubmissionProgress]);
	// 只自动预选一次：用户清空选择后不再替他选回去。
	const hasAutoSelectedTargetRef = useRef(false);
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();

	useEffect(() => {
		if (!open || !sourcePeerInstanceId || !sourceWorkspaceId || claimId) return;
		let cancelled = false;
		setPreviewError(null);
		// 换了目标项目就作废上一份预检（体量、权限档位按目标项目算）：新结果回来之前不能发起。
		setPreview(null);
		void previewPeerTaskClaim({
			sourcePeerInstanceId,
			sourceWorkspaceId,
			taskIds: [taskId],
			...buildPeerTaskClaimTargetPreviewFields(targetSelectionRef.current),
		})
			.then((response) => {
				if (cancelled) return;
				const existing = response.existingOpenClaims.find((entry) => entry.taskId === taskId);
				if (existing) {
					setPreview(response);
					setClaimId(existing.claimId);
					return;
				}
				const current = targetSelectionRef.current;
				if (current === null && !hasAutoSelectedTargetRef.current) {
					hasAutoSelectedTargetRef.current = true;
					const automatic = resolveAutomaticPeerTaskClaimTargetSelection(response);
					setTargetSelection(automatic);
					// 预选了要按它预检的目标时会重新预检（体量、阻塞项与权限档位按目标算），这一份按「没有目标」算的不展示，
					// 免得先闪一帧、甚至在那一帧里就能点发起；克隆的目标按「没有目标」预检，这一份就是。
					if (peerTaskClaimTargetPreviewKey(automatic) !== peerTaskClaimTargetPreviewKey(null)) return;
				} else {
					const refreshed = refreshPeerTaskClaimTargetSelectionFromPreview(current, response);
					if (refreshed !== current) {
						setTargetSelection(refreshed);
						// 选择被清空（候选已不在）：会按「没有目标」重新预检，这一份不展示。
						if (refreshed === null) return;
					}
				}
				setPreview(response);
			})
			.catch((error: unknown) => {
				if (!cancelled) setPreviewError(error instanceof Error ? error.message : String(error));
			});
		return () => {
			cancelled = true;
		};
		// targetPreviewKey 代表预检要用的目标（effect 里经 ref 读完整的选择）。
	}, [open, sourcePeerInstanceId, sourceWorkspaceId, taskId, targetPreviewKey, claimId]);

	const task = preview?.source.tasks.find((entry) => entry.taskId === taskId) ?? null;
	const sourcePermissionMode = task?.taskAgentPermissionMode ?? null;
	const permissionWiderThanTarget =
		sourcePermissionMode !== null &&
		preview !== null &&
		(PERMISSION_MODE_RANK[sourcePermissionMode] ?? 0) >
			(PERMISSION_MODE_RANK[preview.targetDefaultTaskAgentPermissionMode] ?? 0);
	const canStart =
		!!remote &&
		!!task?.found &&
		task.taskIncarnationCreatedAtEpochMs !== null &&
		task.blockers.length === 0 &&
		isPeerTaskClaimTargetSelectionComplete(targetSelection) &&
		!isStarting;
	// 按仓库匹配不到的本机已登记项目（目录名不同、又没有可比的 origin）：允许显式选，但提示确认是同一个仓库。
	const candidateWorkspaceIds = new Set(preview?.targetProjectCandidates.map((candidate) => candidate.workspaceId));
	const otherLocalProjects = (host?.projects ?? []).filter(
		(project) => !project.owningPeerKanbanInstance && !candidateWorkspaceIds.has(project.id),
	);

	const handleClaimRecordChange = useCallback(
		(record: PeerTaskClaimRecord | null) => {
			if (!record || !initiatedClaimInThisDialogRef.current) {
				return;
			}
			const phaseLabel = PEER_TASK_CLAIM_PHASE_LABEL[record.phase];
			if (record.phase === "active") {
				const hasDivergence = Boolean(record.sessionImport?.nativeConversationDivergences?.length);
				if (hasDivergence || record.lastError) {
					failSubmissionProgress(
						record.lastError?.message ?? "认领已激活，但原生会话存在分叉或提醒，请展开查看详情。",
						{
							currentStageLabel: phaseLabel,
							diagnostics: { claimId: record.claimId, phase: record.phase, taskId },
						},
					);
					return;
				}
				completeSubmissionProgress({ currentStageLabel: phaseLabel });
				clearSubmissionProgress();
				onOpenChangeRef.current(false);
				return;
			}
			if (record.phase === "failed" || record.phase === "discarded") {
				failSubmissionProgress(record.lastError?.message ?? phaseLabel, {
					currentStageLabel: phaseLabel,
					diagnostics: { claimId: record.claimId, phase: record.phase, taskId },
				});
				return;
			}
			if (record.phase === "copied_as_independent_task") {
				if (isPeerTaskClaimRecordStillMoving(record)) {
					updateSubmissionProgress({
						currentStageLabel: phaseLabel,
						detailSummary: record.copyReconciliation?.message ?? null,
						mergeDiagnostics: {
							claimId: record.claimId,
							phase: record.phase,
							reconciliationState: record.copyReconciliation?.state ?? null,
						},
					});
					return;
				}
				const reconciliationState = record.copyReconciliation?.state ?? null;
				if (reconciliationState === "diverged" || reconciliationState === "stopped" || record.lastError) {
					failSubmissionProgress(
						record.lastError?.message ??
							record.copyReconciliation?.message ??
							(reconciliationState === "diverged" ? "与来源任务对账分叉，请展开查看详情。" : phaseLabel),
						{
							currentStageLabel: phaseLabel,
							diagnostics: {
								claimId: record.claimId,
								phase: record.phase,
								reconciliationState,
							},
						},
					);
					return;
				}
				completeSubmissionProgress({
					currentStageLabel: phaseLabel,
					detailSummary: record.copyReconciliation?.message ?? null,
					diagnostics: {
						claimId: record.claimId,
						phase: record.phase,
						reconciliationState,
					},
				});
				return;
			}
			advanceSubmissionStage(record.phase, {
				currentStageLabel: phaseLabel,
				detail: record.sourceWaitingFor ?? record.lastError?.message ?? null,
				addStageLabelIfMissing: phaseLabel,
				diagnostics: {
					claimId: record.claimId,
					phase: record.phase,
					reservedTargetTaskId: record.reservedTargetTaskId,
				},
			});
		},
		[
			advanceSubmissionStage,
			clearSubmissionProgress,
			completeSubmissionProgress,
			failSubmissionProgress,
			taskId,
			updateSubmissionProgress,
		],
	);

	const start = async () => {
		if (!remote || !targetSelection || !isPeerTaskClaimTargetSelectionComplete(targetSelection)) return;
		setIsStarting(true);
		setStartMessage(null);
		initiatedClaimInThisDialogRef.current = true;
		const isClone = targetSelection.kind === "clone_repository";
		beginSubmissionProgress({
			currentStageLabel: isClone ? "正在克隆目标仓库并发起认领…" : "正在向来源发起认领…",
			stages: [
				{ id: "preparing", label: isClone ? "克隆目标仓库并发起认领" : "向来源发起认领" },
				{ id: "awaiting_source_freeze", label: PEER_TASK_CLAIM_PHASE_LABEL.awaiting_source_freeze },
				{ id: "material_fetched", label: PEER_TASK_CLAIM_PHASE_LABEL.material_fetched },
				{ id: "materialized", label: PEER_TASK_CLAIM_PHASE_LABEL.materialized },
				{ id: "commit_sent", label: PEER_TASK_CLAIM_PHASE_LABEL.commit_sent },
			],
			activeStageId: "preparing",
			detailSummary: `来源：${remoteProjectId} · 任务 ${taskId}`,
			diagnostics: { remoteProjectId, taskId, targetKind: targetSelection.kind, busyStrategy },
		});
		try {
			const response = await startPeerTaskClaimFromExplicitUserGesture({
				sourcePeerInstanceId: remote.persistentKanbanInstanceId,
				sourceWorkspaceId: remote.workspaceId,
				taskIds: [taskId],
				...buildPeerTaskClaimTargetStartFields(targetSelection),
				busyStrategy,
				keepSourceAgentPermissionMode: keepSourceAgentPermissionMode && permissionWiderThanTarget,
				// 认领的是预检时看到的这一代卡：发起时来源上的卡已换代就不认领。
				...(task?.taskIncarnationCreatedAtEpochMs != null
					? {
							expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId: {
								[taskId]: task.taskIncarnationCreatedAtEpochMs,
							},
						}
					: {}),
				...(keepSourceAgentPermissionMode && permissionWiderThanTarget
					? {
							agentPermissionModeAuthorization: {
								userQuote: KEEP_PERMISSION_MODE_CONFIRMATION,
								sourceReference: "web-ui 认领对话框的勾选",
							},
						}
					: {}),
			});
			const claim = response.claims[0];
			const notStarted = response.notStarted[0];
			if (claim) {
				setClaimId(claim.claimId);
				updateSubmissionProgress({
					mergeDiagnostics: { claimId: claim.claimId },
				});
			} else {
				initiatedClaimInThisDialogRef.current = false;
				const message = notStarted
					? describePeerTaskClaimNotStartedEntry(notStarted)
					: "来源上的这张卡当前不能迁出。";
				setStartMessage(message);
				failSubmissionProgress(message, { diagnostics: { remoteProjectId, taskId } });
			}
		} catch (error) {
			initiatedClaimInThisDialogRef.current = false;
			const message = error instanceof Error ? error.message : String(error);
			setStartMessage(message);
			failSubmissionProgress(message, { diagnostics: { remoteProjectId, taskId } });
		} finally {
			setIsStarting(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (!nextOpen && isStarting) return;
				onOpenChange(nextOpen);
			}}
			collapseControlLabel="认领任务"
			ownershipLabel={`${remoteProjectId} / ${taskId}`}
			submissionProgress={submissionProgress}
			contentClassName="max-w-xl"
		>
			<DialogHeader title={claimId ? "认领进度" : "认领到本机"} />
			<DialogBody>
				{!remote ? (
					<p className="text-[13px] text-text-secondary">这不是另一台实例上的项目。</p>
				) : claimId ? (
					<PeerTaskClaimProgressView claimId={claimId} onRecordChange={handleClaimRecordChange} />
				) : previewError ? (
					<p className="text-[13px] text-status-orange">预检失败：{previewError}</p>
				) : !preview ? (
					<div className="flex items-center gap-2 text-[13px] text-text-secondary">
						<Spinner size={14} /> 正在向来源预检…
					</div>
				) : (
					<div className="space-y-4 text-[13px]">
						<p className="text-text-secondary">
							把这张卡连同工作树（含未提交改动）、会话与执行权迁到本机继续。来源上的卡会先停下会话、冻结，本机回读核对一致后来源才确认迁出；在那之前两边都不会执行。
						</p>
						{!task?.found ? (
							<p className="text-status-orange">来源上找不到这张卡。</p>
						) : task.blockers.length ? (
							<div className="space-y-1">
								<p className="text-status-orange">来源上的这张卡现在不能迁出：</p>
								<ul className="list-disc space-y-0.5 pl-5 text-text-secondary">
									{task.blockers.map((blocker) => (
										<li key={`${blocker.code}:${blocker.message}`}>{blocker.message}</li>
									))}
								</ul>
							</div>
						) : null}
						{task?.transferMode === "card_only" ? (
							<p className="text-[12px] text-text-secondary">
								这张卡还没有工作树（也没有会话）：只迁卡片与附属内容，到本机启动时再按它的 base ref 建工作树。
							</p>
						) : null}
						{task?.sessions.length ? (
							<div className="space-y-1">
								<p className="text-text-primary">会话怎么接上</p>
								<ul className="space-y-0.5 text-[12px] text-text-secondary">
									{task.sessions.map((session) => (
										<li key={session.taskConversationSessionId} className="flex items-start gap-1.5">
											<AgentBrandIcon agentId={session.agentId} size={13} className="mt-0.5" />
											<span>
												{session.role === "main" ? "主会话" : "侧会话"}（
												{session.agentId ? resolveAgentDisplayName(session.agentId) : "未知 agent"}）：
												{CONTINUATION_LABEL[session.expectedContinuation]}——{session.reason}
											</span>
										</li>
									))}
								</ul>
							</div>
						) : null}
						{task?.estimatedTransferBytes ? (
							<p className="text-[12px] text-text-secondary">
								预计传输 {formatBytes(task.estimatedTransferBytes)}。
							</p>
						) : null}
						{task?.largestSources.length ? (
							<details className="text-[12px] text-text-secondary">
								<summary className="cursor-pointer">体量最大的几项</summary>
								<ul className="mt-1 space-y-0.5 pl-4">
									{task.largestSources.map((entry) => (
										<li key={entry.path} className="font-mono">
											{entry.path}：{formatBytes(entry.bytes)}
										</li>
									))}
								</ul>
							</details>
						) : null}
						{task?.notices.length ? (
							<div className="space-y-1">
								<p className="text-text-primary">不会随迁移带走的</p>
								<ul className="list-disc space-y-0.5 pl-5 text-[12px] text-text-secondary">
									{task.notices.map((notice, index) => (
										<li key={`${notice.code}:${index}`}>{notice.message}</li>
									))}
								</ul>
							</div>
						) : null}
						<PeerTaskClaimTargetProjectField
							preview={preview}
							selection={targetSelection}
							onSelectionChange={setTargetSelection}
							otherLocalProjects={otherLocalProjects}
						/>
						<fieldset className="space-y-1">
							<legend className="text-text-primary">来源上的会话正在跑时</legend>
							<label className="flex items-center gap-2 text-text-secondary">
								<input
									type="radio"
									checked={busyStrategy === "wait_until_ready"}
									onChange={() => setBusyStrategy("wait_until_ready")}
								/>
								等它回到等待输入再迁
							</label>
							<label className="flex items-center gap-2 text-text-secondary">
								<input
									type="radio"
									checked={busyStrategy === "interrupt"}
									onChange={() => setBusyStrategy("interrupt")}
								/>
								直接打断
							</label>
						</fieldset>
						{permissionWiderThanTarget && sourcePermissionMode ? (
							<label className="flex items-start gap-2 text-text-secondary">
								<input
									type="checkbox"
									className="mt-0.5"
									checked={keepSourceAgentPermissionMode}
									onChange={(event) => setKeepSourceAgentPermissionMode(event.target.checked)}
								/>
								<span>
									{KEEP_PERMISSION_MODE_CONFIRMATION}（
									{PERMISSION_MODE_LABEL[sourcePermissionMode] ?? sourcePermissionMode}
									）。不勾选时收紧到本机默认档（
									{PERMISSION_MODE_LABEL[preview.targetDefaultTaskAgentPermissionMode] ??
										preview.targetDefaultTaskAgentPermissionMode}
									）。
								</span>
							</label>
						) : null}
						{preview.codexCliVersions.differ ? (
							<p className="flex items-start gap-1.5 text-[12px] text-status-orange">
								<AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
								<AgentBrandIcon agentId="codex" size={13} className="mt-0.5" />
								<span>
									两端 Codex 版本不同（来源 {preview.codexCliVersions.source}，本机{" "}
									{preview.codexCliVersions.target}
									），Codex 会话多半会 fallback 成全新会话。
								</span>
							</p>
						) : null}
						{startMessage ? <p className="text-status-orange">{startMessage}</p> : null}
					</div>
				)}
			</DialogBody>
			<DialogFooter>
				{claimId ? (
					<Button onClick={() => onOpenChange(false)}>关闭（认领在后台继续）</Button>
				) : (
					<>
						<Button disabled={isStarting} onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button variant="primary" disabled={!canStart} onClick={() => void start()}>
							{isStarting
								? targetSelection?.kind === "clone_repository"
									? "正在克隆并发起…"
									: "正在发起…"
								: describePeerTaskClaimStartAction(targetSelection, "认领到本机")}
						</Button>
					</>
				)}
			</DialogFooter>
		</Dialog>
	);
}
