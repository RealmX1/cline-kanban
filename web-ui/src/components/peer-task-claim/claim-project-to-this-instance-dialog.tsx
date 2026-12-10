import { useEffect, useRef, useState } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import {
	isPeerTaskClaimRecordStillMoving,
	PEER_TASK_CLAIM_PHASE_LABEL,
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
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog as Dialog } from "@/components/ui/non-modal-form-dialog";
import { Spinner } from "@/components/ui/spinner";
import {
	listClaimableSourceTasksOfPeerProject,
	type PeerTaskClaimPreviewResponse,
	type PeerTaskClaimRecord,
	previewPeerTaskClaim,
	readPeerTaskClaimRecords,
	startPeerTaskClaimFromExplicitUserGesture,
} from "@/runtime/peer-task-claim-query";
import { parseRemoteProjectId } from "@/utils/peer-task-claim-card-presentation";

// 「认领整个项目到本机」：列出来源项目里可认领的卡（Backlog、In Progress、Review、Validation），一次预检、一次发起，
// 编成一批（来源为整批打一个共享 bundle，共享历史只传一次）。被挡下的卡列出原因、不发起。受理后转为按卡列出的进度。
// 权限档位一律按本机默认档收紧（批量时不逐卡授权保留更宽的档位；需要时逐张认领）。

const POLL_INTERVAL_MS = 2_000;

export function ClaimProjectToThisInstanceDialog({
	remoteProjectId,
	onClose,
}: {
	remoteProjectId: string;
	onClose: () => void;
}): React.ReactElement {
	const remote = parseRemoteProjectId(remoteProjectId);
	const sourcePeerInstanceId = remote?.persistentKanbanInstanceId ?? null;
	const sourceWorkspaceId = remote?.workspaceId ?? null;
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const [targetSelection, setTargetSelection] = useState<PeerTaskClaimTargetSelection | null>(null);
	// 预检按哪个目标算：改克隆路径不重新预检。
	const targetPreviewKey = peerTaskClaimTargetPreviewKey(targetSelection);
	const targetSelectionRef = useRef(targetSelection);
	targetSelectionRef.current = targetSelection;
	// 只自动预选一次（用 ref，不进 effect 依赖：预选本身不该让列出与预检再跑一遍）；列出的结果也只取一次。
	const hasAutoSelectedTargetRef = useRef(false);
	const listedTaskIdsRef = useRef<{ taskIds: string[]; truncated: boolean } | null>(null);
	const [preview, setPreview] = useState<PeerTaskClaimPreviewResponse | null>(null);
	const [truncated, setTruncated] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busyStrategy, setBusyStrategy] = useState<"wait_until_ready" | "interrupt">("wait_until_ready");
	const [isStarting, setIsStarting] = useState(false);
	const [claimIds, setClaimIds] = useState<string[] | null>(null);
	const [records, setRecords] = useState<PeerTaskClaimRecord[]>([]);
	const [notStartedMessages, setNotStartedMessages] = useState<string[]>([]);
	// 发起失败（例如登记或克隆目标项目失败）留在表单里说明，不像预检失败那样替换整个表单：用户要能改目标再试。
	const [startError, setStartError] = useState<string | null>(null);
	const {
		progress: submissionProgress,
		begin: beginSubmissionProgress,
		update: updateSubmissionProgress,
		complete: completeSubmissionProgress,
		fail: failSubmissionProgress,
		clear: clearSubmissionProgress,
	} = useFloatingFormSubmissionProgress();
	const notStartedCountRef = useRef(0);
	notStartedCountRef.current = notStartedMessages.length;
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		if (!sourcePeerInstanceId || !sourceWorkspaceId || claimIds) return;
		let cancelled = false;
		setPreview(null);
		setError(null);
		void (async () => {
			if (!listedTaskIdsRef.current) {
				const listed = await listClaimableSourceTasksOfPeerProject({ sourcePeerInstanceId, sourceWorkspaceId });
				if (cancelled) return;
				listedTaskIdsRef.current = {
					taskIds: listed.tasks.map((task) => task.taskId),
					truncated: listed.truncated,
				};
			}
			const listed = listedTaskIdsRef.current;
			setTruncated(listed.truncated);
			if (!listed.taskIds.length) {
				setError("来源项目里没有可认领的卡。");
				return;
			}
			const response = await previewPeerTaskClaim({
				sourcePeerInstanceId,
				sourceWorkspaceId,
				taskIds: listed.taskIds,
				...buildPeerTaskClaimTargetPreviewFields(targetSelectionRef.current),
			});
			if (cancelled) return;
			const current = targetSelectionRef.current;
			if (current === null && !hasAutoSelectedTargetRef.current) {
				hasAutoSelectedTargetRef.current = true;
				const automatic = resolveAutomaticPeerTaskClaimTargetSelection(response);
				setTargetSelection(automatic);
				// 预选了要按它预检的目标时会重新预检（体量按目标仓库算），这一份不展示；克隆的目标按「没有目标」预检，这一份就是。
				if (peerTaskClaimTargetPreviewKey(automatic) !== peerTaskClaimTargetPreviewKey(null)) return;
			} else {
				// 随认领登记的仓库带最新一份预检的指纹；候选已不在时清空选择，按「没有目标」重新预检。
				const refreshed = refreshPeerTaskClaimTargetSelectionFromPreview(current, response);
				if (refreshed !== current) {
					setTargetSelection(refreshed);
					if (refreshed === null) return;
				}
			}
			setPreview(response);
		})().catch((caught: unknown) => {
			if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
		});
		return () => {
			cancelled = true;
		};
		// targetPreviewKey 代表预检要用的目标（effect 里经 ref 读完整的选择）。
	}, [sourcePeerInstanceId, sourceWorkspaceId, targetPreviewKey, claimIds]);

	useEffect(() => {
		if (!claimIds?.length) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			const next = await readPeerTaskClaimRecords(claimIds).catch(() => null);
			if (cancelled) return;
			if (next) {
				setRecords(next);
				const total = claimIds.length;
				const stillMoving = next.filter(isPeerTaskClaimRecordStillMoving);
				const activeCount = next.filter((record) => record.phase === "active").length;
				const attentionRecords = next.filter(
					(record) =>
						record.phase === "failed" ||
						record.phase === "discarded" ||
						record.phase === "copied_as_independent_task" ||
						Boolean(record.lastError) ||
						Boolean(record.sessionImport?.nativeConversationDivergences?.length),
				);
				const firstMoving = stillMoving[0];
				if (firstMoving) {
					const doneCount = next.length - stillMoving.length;
					updateSubmissionProgress({
						currentStageLabel: `整项目认领中（${doneCount}/${total}）：${PEER_TASK_CLAIM_PHASE_LABEL[firstMoving.phase]}`,
						progressPercent: Math.min(95, Math.max(10, Math.round(((doneCount + 0.35) / total) * 100))),
						mergeDiagnostics: {
							total,
							doneCount,
							movingCount: stillMoving.length,
							currentPhase: firstMoving.phase,
						},
					});
				} else if (next.length < total) {
					const missingCount = total - next.length;
					failSubmissionProgress(
						`整项目认领状态不完整：有 ${missingCount} 项认领记录未能读回，请展开核对各卡状态。`,
						{
							currentStageLabel: "部分认领记录缺失",
							diagnostics: {
								total,
								returnedCount: next.length,
								missingCount,
								activeCount,
								attentionCount: attentionRecords.length,
								notStartedCount: notStartedCountRef.current,
							},
						},
					);
				} else {
					if (attentionRecords.length === 0 && notStartedCountRef.current === 0 && activeCount === total) {
						completeSubmissionProgress({ currentStageLabel: `整项目认领完成（${activeCount}/${total}）` });
						clearSubmissionProgress();
						onCloseRef.current();
						return;
					}
					failSubmissionProgress(
						`整项目认领已结束：${activeCount}/${total} 已激活，${attentionRecords.length + notStartedCountRef.current} 项需关注。`,
						{
							currentStageLabel: "整项目认领存在失败或提醒",
							diagnostics: {
								total,
								activeCount,
								attentionCount: attentionRecords.length,
								notStartedCount: notStartedCountRef.current,
							},
						},
					);
				}
			}
			if (!next || next.some(isPeerTaskClaimRecordStillMoving)) timer = setTimeout(poll, POLL_INTERVAL_MS);
		};
		void poll();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [
		claimIds,
		updateSubmissionProgress,
		completeSubmissionProgress,
		clearSubmissionProgress,
		failSubmissionProgress,
	]);

	const startable = (preview?.source.tasks ?? []).filter(
		(task) => task.found && task.taskIncarnationCreatedAtEpochMs !== null && task.blockers.length === 0,
	);
	const blocked = (preview?.source.tasks ?? []).filter((task) => !startable.includes(task));
	const alreadyOpen = new Set(preview?.existingOpenClaims.map((entry) => entry.taskId));
	const candidateWorkspaceIds = new Set(preview?.targetProjectCandidates.map((candidate) => candidate.workspaceId));
	const otherLocalProjects = (host?.projects ?? []).filter(
		(project) => !project.owningPeerKanbanInstance && !candidateWorkspaceIds.has(project.id),
	);

	const start = async () => {
		if (
			!sourcePeerInstanceId ||
			!sourceWorkspaceId ||
			!targetSelection ||
			!isPeerTaskClaimTargetSelectionComplete(targetSelection) ||
			!startable.length
		)
			return;
		setIsStarting(true);
		setStartError(null);
		setNotStartedMessages([]);
		const isClone = targetSelection.kind === "clone_repository";
		beginSubmissionProgress({
			currentStageLabel: isClone
				? `正在克隆目标仓库并发起 ${startable.length} 张卡的认领…`
				: `正在发起 ${startable.length} 张卡的认领…`,
			progressPercent: 8,
			detailSummary: `来源项目：${remoteProjectId} · ${startable.length} 张卡`,
			diagnostics: { remoteProjectId, taskCount: startable.length, targetKind: targetSelection.kind, busyStrategy },
		});
		try {
			const response = await startPeerTaskClaimFromExplicitUserGesture({
				sourcePeerInstanceId,
				sourceWorkspaceId,
				taskIds: startable.map((task) => task.taskId),
				...buildPeerTaskClaimTargetStartFields(targetSelection),
				busyStrategy,
				keepSourceAgentPermissionMode: false,
				expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId: Object.fromEntries(
					startable.map((task) => [task.taskId, task.taskIncarnationCreatedAtEpochMs as number]),
				),
			});
			const nextNotStartedMessages = response.notStarted.map(
				(entry) => `${entry.taskId}：${describePeerTaskClaimNotStartedEntry(entry)}`,
			);
			setNotStartedMessages(nextNotStartedMessages);
			notStartedCountRef.current = nextNotStartedMessages.length;
			// 一张都没受理时留在表单、说明原因：切进进度视图只会是一个空列表，也回不到表单。
			if (response.claims.length) {
				setClaimIds(response.claims.map((claim) => claim.claimId));
				updateSubmissionProgress({
					currentStageLabel: `已受理 ${response.claims.length} 张卡，等待迁移完成…`,
					progressPercent: 15,
					mergeDiagnostics: { claimCount: response.claims.length, notStartedCount: nextNotStartedMessages.length },
				});
			} else {
				failSubmissionProgress(nextNotStartedMessages[0] ?? "没有任务进入认领流程。", {
					diagnostics: { remoteProjectId, notStartedCount: nextNotStartedMessages.length },
				});
			}
		} catch (caught) {
			const message = caught instanceof Error ? caught.message : String(caught);
			setStartError(message);
			failSubmissionProgress(message, { diagnostics: { remoteProjectId } });
		} finally {
			setIsStarting(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !isStarting) onClose();
			}}
			collapseControlLabel="认领项目"
			ownershipLabel={remoteProjectId}
			submissionProgress={submissionProgress}
			contentClassName="max-w-2xl"
		>
			<DialogHeader title={claimIds ? "整项目认领进度" : "认领整个项目到本机"} />
			<DialogBody>
				{!remote ? (
					<p className="text-[13px] text-text-secondary">这不是另一台实例上的项目。</p>
				) : claimIds ? (
					<div className="space-y-2 text-[13px]">
						{notStartedMessages.length ? (
							<ul className="list-disc space-y-0.5 pl-5 text-[12px] text-status-orange">
								{notStartedMessages.map((message) => (
									<li key={message}>{message}</li>
								))}
							</ul>
						) : null}
						<ul className="space-y-1">
							{records.map((record) => (
								<li key={record.claimId} className="flex items-center gap-2">
									{isPeerTaskClaimRecordStillMoving(record) ? <Spinner size={12} /> : null}
									<span className="font-mono text-[12px] text-text-primary">{record.sourceTask.taskId}</span>
									<span className="truncate text-text-secondary">
										{record.sourceTaskTitle ? `${record.sourceTaskTitle}：` : ""}
										{PEER_TASK_CLAIM_PHASE_LABEL[record.phase]}
										{record.lastError ? `（${record.lastError.message}）` : ""}
									</span>
								</li>
							))}
						</ul>
					</div>
				) : error ? (
					<p className="text-[13px] text-status-orange">{error}</p>
				) : !preview ? (
					<div className="flex items-center gap-2 text-[13px] text-text-secondary">
						<Spinner size={14} /> 正在列出来源项目里可认领的卡并预检…
					</div>
				) : (
					<div className="space-y-4 text-[13px]">
						<p className="text-text-secondary">
							一次认领 {startable.length}{" "}
							张卡（编成一批，共享历史只传一次）。Done、搁置与正在迁移的卡不算；权限档位一律按本机默认档收紧，需要保留更宽档位时逐张认领。
							{truncated ? "来源项目的卡超过一次能认领的上限，只列出了前一部分。" : ""}
						</p>
						{blocked.length ? (
							<details className="text-[12px] text-text-secondary">
								<summary className="cursor-pointer text-status-orange">
									{blocked.length} 张卡现在不能迁出
								</summary>
								<ul className="mt-1 list-disc space-y-0.5 pl-5">
									{blocked.map((task) => (
										<li key={task.taskId}>
											{task.taskId}
											{task.title ? `（${task.title}）` : ""}：
											{alreadyOpen.has(task.taskId)
												? "已有进行中的认领"
												: task.blockers.map((blocker) => blocker.message).join("；") || "来源上找不到"}
										</li>
									))}
								</ul>
							</details>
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
						{startError ? <p className="text-status-orange">{startError}</p> : null}
						{notStartedMessages.length ? (
							<div className="space-y-1" data-peer-task-claim-project-not-started="">
								<p className="text-status-orange">没有发起认领：</p>
								<ul className="list-disc space-y-0.5 pl-5 text-[12px] text-status-orange">
									{notStartedMessages.map((message) => (
										<li key={message}>{message}</li>
									))}
								</ul>
							</div>
						) : null}
					</div>
				)}
			</DialogBody>
			<DialogFooter>
				{claimIds ? (
					<Button onClick={onClose}>关闭（认领在后台继续）</Button>
				) : (
					<>
						<Button disabled={isStarting} onClick={onClose}>
							取消
						</Button>
						<Button
							variant="primary"
							disabled={
								!preview ||
								!isPeerTaskClaimTargetSelectionComplete(targetSelection) ||
								startable.length === 0 ||
								isStarting
							}
							onClick={() => void start()}
						>
							{isStarting
								? targetSelection?.kind === "clone_repository"
									? "正在克隆并发起…"
									: "正在发起…"
								: describePeerTaskClaimStartAction(targetSelection, `认领 ${startable.length} 张卡到本机`)}
						</Button>
					</>
				)}
			</DialogFooter>
		</Dialog>
	);
}
