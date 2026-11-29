import { useEffect, useId, useRef, useState } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { PeerTaskClaimProgressView } from "@/components/peer-task-claim/peer-task-claim-progress-view";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import {
	type PeerTaskClaimPreviewResponse,
	previewPeerTaskClaim,
	startPeerTaskClaimFromExplicitUserGesture,
} from "@/runtime/peer-task-claim-query";
import { parseRemoteProjectId } from "@/utils/peer-task-claim-card-presentation";

// 「认领到本机」：在统一看板里另一台实例的卡上发起，把它连同工作树、会话与执行权迁到本机（docs/peer-kanban-instance-task-claim.md）。
// 预检 → 选目标项目与选项 → 发起。认领一旦受理，对话框就收尾为绑定这条认领的进度视图，不留可再次提交的表单；
// 同一张卡已有进行中的认领时，直接打开那一条。目标项目必须已在本机登记：这里不隐式登记、不克隆。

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
	const targetProjectSelectId = useId();
	const [targetWorkspaceId, setTargetWorkspaceId] = useState<string | null>(null);
	const [preview, setPreview] = useState<PeerTaskClaimPreviewResponse | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [busyStrategy, setBusyStrategy] = useState<"wait_until_ready" | "interrupt">("wait_until_ready");
	const [keepSourceAgentPermissionMode, setKeepSourceAgentPermissionMode] = useState(false);
	const [claimId, setClaimId] = useState<string | null>(null);
	const [startMessage, setStartMessage] = useState<string | null>(null);
	const [isStarting, setIsStarting] = useState(false);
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
			targetWorkspaceId,
		})
			.then((response) => {
				if (cancelled) return;
				setPreview(response);
				const existing = response.existingOpenClaims.find((entry) => entry.taskId === taskId);
				if (existing) setClaimId(existing.claimId);
				else if (
					targetWorkspaceId === null &&
					response.selectedTargetWorkspaceId &&
					!hasAutoSelectedTargetRef.current
				) {
					hasAutoSelectedTargetRef.current = true;
					setTargetWorkspaceId(response.selectedTargetWorkspaceId);
				}
			})
			.catch((error: unknown) => {
				if (!cancelled) setPreviewError(error instanceof Error ? error.message : String(error));
			});
		return () => {
			cancelled = true;
		};
	}, [open, sourcePeerInstanceId, sourceWorkspaceId, taskId, targetWorkspaceId, claimId]);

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
		targetWorkspaceId !== null &&
		!isStarting;
	// 按仓库匹配不到的本机已登记项目（目录名不同、又没有可比的 origin）：允许显式选，但提示确认是同一个仓库。
	const candidateWorkspaceIds = new Set(preview?.targetProjectCandidates.map((candidate) => candidate.workspaceId));
	const otherLocalProjects = (host?.projects ?? []).filter(
		(project) => !project.owningPeerKanbanInstance && !candidateWorkspaceIds.has(project.id),
	);

	const start = async () => {
		if (!remote || !targetWorkspaceId) return;
		setIsStarting(true);
		setStartMessage(null);
		try {
			const response = await startPeerTaskClaimFromExplicitUserGesture({
				sourcePeerInstanceId: remote.persistentKanbanInstanceId,
				sourceWorkspaceId: remote.workspaceId,
				taskIds: [taskId],
				targetWorkspaceId,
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
			if (claim) setClaimId(claim.claimId);
			else setStartMessage(response.notStarted[0]?.message ?? "来源上的这张卡当前不能迁出。");
		} catch (error) {
			setStartMessage(error instanceof Error ? error.message : String(error));
		} finally {
			setIsStarting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange} contentClassName="max-w-xl">
			<DialogHeader title={claimId ? "认领进度" : "认领到本机"} />
			<DialogBody>
				{!remote ? (
					<p className="text-[13px] text-text-secondary">这不是另一台实例上的项目。</p>
				) : claimId ? (
					<PeerTaskClaimProgressView claimId={claimId} />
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
										<li key={session.taskConversationSessionId}>
											{session.role === "main" ? "主会话" : "侧会话"}（{session.agentId ?? "未知 agent"}）：
											{CONTINUATION_LABEL[session.expectedContinuation]}——{session.reason}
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
						<div className="space-y-1">
							<label htmlFor={targetProjectSelectId} className="block text-text-primary">
								本机目标项目
							</label>
							{preview.targetProjectCandidates.length || otherLocalProjects.length ? (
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
							) : null}
							{preview.targetProjectCandidates.length === 0 ? (
								<p className="text-[12px] text-status-orange">
									本机已登记的项目里没有匹配这个仓库的（{preview.source.repository.repositoryDirectoryName}
									{preview.source.repository.originUrlWithoutCredentials
										? `，origin ${preview.source.repository.originUrlWithoutCredentials}`
										: ""}
									）。可以先在本机添加项目（选已有目录或克隆），再回来认领。
								</p>
							) : null}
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
							<p className="text-[12px] text-status-orange">
								两端 Codex 版本不同（来源 {preview.codexCliVersions.source}，本机{" "}
								{preview.codexCliVersions.target}
								），Codex 会话多半会 fallback 成全新会话。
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
						<Button onClick={() => onOpenChange(false)}>取消</Button>
						<Button variant="primary" disabled={!canStart} onClick={() => void start()}>
							{isStarting ? "正在发起…" : "认领到本机"}
						</Button>
					</>
				)}
			</DialogFooter>
		</Dialog>
	);
}
