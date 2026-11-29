import { useEffect, useId, useRef, useState } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import {
	isPeerTaskClaimRecordStillMoving,
	PEER_TASK_CLAIM_PHASE_LABEL,
} from "@/components/peer-task-claim/peer-task-claim-progress-view";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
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
	const targetProjectSelectId = useId();
	const [targetWorkspaceId, setTargetWorkspaceId] = useState<string | null>(null);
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
				targetWorkspaceId,
			});
			if (cancelled) return;
			if (targetWorkspaceId === null && response.selectedTargetWorkspaceId && !hasAutoSelectedTargetRef.current) {
				// 预选之后会按这个目标重新预检（体量按目标仓库算），这一份不展示。
				hasAutoSelectedTargetRef.current = true;
				setTargetWorkspaceId(response.selectedTargetWorkspaceId);
				return;
			}
			setPreview(response);
		})().catch((caught: unknown) => {
			if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
		});
		return () => {
			cancelled = true;
		};
	}, [sourcePeerInstanceId, sourceWorkspaceId, targetWorkspaceId, claimIds]);

	useEffect(() => {
		if (!claimIds?.length) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			const next = await readPeerTaskClaimRecords(claimIds).catch(() => null);
			if (cancelled) return;
			if (next) setRecords(next);
			if (!next || next.some(isPeerTaskClaimRecordStillMoving)) timer = setTimeout(poll, POLL_INTERVAL_MS);
		};
		void poll();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [claimIds]);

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
		if (!sourcePeerInstanceId || !sourceWorkspaceId || !targetWorkspaceId || !startable.length) return;
		setIsStarting(true);
		try {
			const response = await startPeerTaskClaimFromExplicitUserGesture({
				sourcePeerInstanceId,
				sourceWorkspaceId,
				taskIds: startable.map((task) => task.taskId),
				targetWorkspaceId,
				busyStrategy,
				keepSourceAgentPermissionMode: false,
				expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId: Object.fromEntries(
					startable.map((task) => [task.taskId, task.taskIncarnationCreatedAtEpochMs as number]),
				),
			});
			setNotStartedMessages(response.notStarted.map((entry) => `${entry.taskId}：${entry.message}`));
			setClaimIds(response.claims.map((claim) => claim.claimId));
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setIsStarting(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()} contentClassName="max-w-2xl">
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
						<div className="space-y-1">
							<label htmlFor={targetProjectSelectId} className="block text-text-primary">
								本机目标项目
							</label>
							<NativeSelect
								id={targetProjectSelectId}
								fill
								value={targetWorkspaceId ?? ""}
								onChange={(event) => setTargetWorkspaceId(event.target.value || null)}
							>
								<option value="">选择本机已登记的项目…</option>
								{preview.targetProjectCandidates.map((candidate) => (
									<option key={candidate.workspaceId} value={candidate.workspaceId}>
										{candidate.workspacePath}
										{candidate.matchedBy === "origin_url" ? "（origin 相同）" : "（目录名相同）"}
									</option>
								))}
								{otherLocalProjects.length ? (
									<optgroup label="其他已登记项目（与来源仓库不匹配，确认是同一个仓库再选）">
										{otherLocalProjects.map((project) => (
											<option key={project.id} value={project.id}>
												{project.path}
											</option>
										))}
									</optgroup>
								) : null}
							</NativeSelect>
						</div>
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
					</div>
				)}
			</DialogBody>
			<DialogFooter>
				{claimIds ? (
					<Button onClick={onClose}>关闭（认领在后台继续）</Button>
				) : (
					<>
						<Button onClick={onClose}>取消</Button>
						<Button
							variant="primary"
							disabled={!preview || !targetWorkspaceId || startable.length === 0 || isStarting}
							onClick={() => void start()}
						>
							{isStarting ? "正在发起…" : `认领 ${startable.length} 张卡到本机`}
						</Button>
					</>
				)}
			</DialogFooter>
		</Dialog>
	);
}
