import { useCallback, useEffect, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { PeerTaskClaimConfirmDialog } from "@/components/peer-task-claim/peer-task-claim-confirm-dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
	copyPeerTaskClaimAsIndependentTaskFromExplicitUserGesture,
	discardPeerTaskClaimFromExplicitUserGesture,
	type PeerTaskClaimRecord,
	readPeerTaskClaimRecord,
} from "@/runtime/peer-task-claim-query";

// 认领一旦受理（本机已持久化认领记录），界面只显示绑定这条记录的进度：不留可再次提交的表单。
// 进度由本机 runtime 的作业推进，这里只轮询记录；关掉对话框不影响作业。

export const PEER_TASK_CLAIM_PHASE_LABEL: Record<PeerTaskClaimRecord["phase"], string> = {
	preparing: "正在向来源发起认领",
	awaiting_source_freeze: "等来源停下会话、冻结材料",
	material_fetched: "材料已下载，正在本机物化",
	materialized: "本机已物化并核对，准备向来源提交",
	commit_sent: "已向来源提交，等待来源确认迁出",
	active: "已在本机激活",
	discarded: "已丢弃",
	failed: "来源没有受理这次认领",
	copied_as_independent_task: "已复制为本机的独立任务",
};

const POLL_INTERVAL_MS = 2_000;

export function isPeerTaskClaimRecordStillMoving(record: PeerTaskClaimRecord): boolean {
	if (record.phase === "copied_as_independent_task") return record.copyReconciliation?.state === "watching";
	return record.phase !== "active" && record.phase !== "discarded" && record.phase !== "failed";
}

// loaded 之后 record 仍为 null：本机没有这条认领（例如在别的实例的看板上点了它的卡），不再轮询。
export function usePeerTaskClaimRecord(claimId: string | null): {
	record: PeerTaskClaimRecord | null;
	loaded: boolean;
	refresh: () => Promise<void>;
} {
	const [record, setRecord] = useState<PeerTaskClaimRecord | null>(null);
	const [loaded, setLoaded] = useState(false);
	const refresh = useCallback(async () => {
		if (!claimId) return;
		setRecord(await readPeerTaskClaimRecord(claimId).catch(() => null));
	}, [claimId]);
	useEffect(() => {
		if (!claimId) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			let next: PeerTaskClaimRecord | null;
			try {
				next = await readPeerTaskClaimRecord(claimId);
			} catch {
				// 本机 runtime 暂时读不到：稍后再读。
				if (!cancelled) timer = setTimeout(poll, POLL_INTERVAL_MS);
				return;
			}
			if (cancelled) return;
			setRecord(next);
			setLoaded(true);
			if (next && isPeerTaskClaimRecordStillMoving(next)) timer = setTimeout(poll, POLL_INTERVAL_MS);
		};
		void poll();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [claimId]);
	return { record, loaded, refresh };
}

const COPY_CONFIRM_LABEL = "复制为本机的独立任务";

export function PeerTaskClaimProgressView({
	claimId,
	onRecordChange,
}: {
	claimId: string;
	onRecordChange?: (record: PeerTaskClaimRecord | null) => void;
}): React.ReactElement {
	const { record, loaded, refresh } = usePeerTaskClaimRecord(claimId);
	useEffect(() => {
		onRecordChange?.(record);
	}, [record, onRecordChange]);
	const [isDiscardConfirmOpen, setIsDiscardConfirmOpen] = useState(false);
	const [isCopyConfirmOpen, setIsCopyConfirmOpen] = useState(false);
	if (!record && loaded)
		return <p className="text-[13px] text-text-secondary">本机没有这条认领的记录（它可能是另一台实例发起的）。</p>;
	if (!record)
		return (
			<div className="flex items-center gap-2 text-[13px] text-text-secondary">
				<Spinner size={14} /> 正在读取认领进度…
			</div>
		);
	const canDiscard =
		record.phase === "preparing" ||
		record.phase === "awaiting_source_freeze" ||
		record.phase === "material_fetched" ||
		record.phase === "materialized";
	const canCopy = record.phase === "materialized" || record.phase === "commit_sent";
	const moving = isPeerTaskClaimRecordStillMoving(record);
	return (
		<div className="space-y-3 text-[13px]">
			<div className="flex items-center gap-2 text-text-primary">
				{moving ? <Spinner size={14} /> : null}
				<span>{PEER_TASK_CLAIM_PHASE_LABEL[record.phase]}</span>
			</div>
			<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px] text-text-secondary">
				<dt>来源</dt>
				<dd className="text-text-primary">
					「{record.sourcePeerInstance.displayName}」上的 {record.sourceTask.taskId}
					{record.sourceTaskTitle ? `（${record.sourceTaskTitle}）` : ""}
				</dd>
				<dt>本机任务号</dt>
				<dd className="font-mono text-text-primary">{record.reservedTargetTaskId}</dd>
				{record.sourceWaitingFor ? (
					<>
						<dt>来源在等</dt>
						<dd>{record.sourceWaitingFor}</dd>
					</>
				) : null}
				{record.sessionImport ? (
					<>
						<dt>主会话</dt>
						<dd>
							{record.sessionImport.nativeConversationDivergences?.some((item) => item.isMainSession)
								? "原生对话存在分叉，保留现场等待人工或 Agent 处置"
								: record.sessionImport.mainSessionContinuation === "native_resume"
									? "按原生对话续接"
									: record.sessionImport.mainSessionContinuation === "fresh_session"
										? "全新会话（原生对话没能迁过来）"
										: "来源没有会话"}
						</dd>
					</>
				) : null}
			</dl>
			{record.outcome ? <p className="text-text-primary">{record.outcome.message}</p> : null}
			{record.sessionImport?.nativeConversationDivergences?.length ? (
				<div className="rounded border border-status-orange/30 bg-status-orange/10 px-2.5 py-2 text-[12px] text-status-orange">
					<div className="font-medium">原生对话分叉摘要（保留现场，未静默降级为全新空白会话）</div>
					<ul className="mt-1 list-disc space-y-0.5 pl-4">
						{record.sessionImport.nativeConversationDivergences.map((item) => (
							<li key={`${item.taskConversationSessionId}:${item.nativeSessionId}`}>
								<span className="font-mono">{item.nativeSessionId}</span>：{item.summaryMessage}
							</li>
						))}
					</ul>
				</div>
			) : null}
			{record.copyReconciliation ? (
				<p className="text-text-secondary">
					与来源的对账：
					{record.copyReconciliation.state === "watching"
						? "进行中"
						: record.copyReconciliation.state === "upgraded_to_claim"
							? "已确认来源迁出，转为正常认领"
							: record.copyReconciliation.state === "diverged"
								? "与来源分叉"
								: "已停止"}
					{record.copyReconciliation.message ? `——${record.copyReconciliation.message}` : ""}
				</p>
			) : null}
			{record.lastError ? (
				<p className="rounded border border-status-orange/30 bg-status-orange/10 px-2 py-1 text-status-orange">
					{record.lastError.message}
					{record.lastError.retrying ? "（会自动重试）" : ""}
				</p>
			) : null}
			{record.rejectionBlockers.length ? (
				<ul className="list-disc space-y-0.5 pl-5 text-text-secondary">
					{record.rejectionBlockers.map((blocker) => (
						<li key={`${blocker.code}:${blocker.message}`}>{blocker.message}</li>
					))}
				</ul>
			) : null}
			{record.notices.length || record.sessionImport?.notices.length || record.sideStoreImport?.notices.length ? (
				<details className="text-[12px] text-text-secondary">
					<summary className="cursor-pointer">提示与没迁过来的内容</summary>
					<ul className="mt-1 list-disc space-y-0.5 pl-5">
						{[
							...record.notices,
							...(record.sessionImport?.notices ?? []),
							...(record.sideStoreImport?.notices ?? []),
						].map((notice, index) => (
							<li key={`${notice.code}:${index}`}>{notice.message}</li>
						))}
					</ul>
				</details>
			) : null}
			{canDiscard || canCopy ? (
				<div className="flex flex-wrap gap-2">
					{canDiscard ? (
						<Button size="sm" onClick={() => setIsDiscardConfirmOpen(true)}>
							放弃认领
						</Button>
					) : null}
					{canCopy ? (
						<Button size="sm" variant="status-gold" onClick={() => setIsCopyConfirmOpen(true)}>
							{COPY_CONFIRM_LABEL}…
						</Button>
					) : null}
				</div>
			) : null}
			<PeerTaskClaimConfirmDialog
				open={isDiscardConfirmOpen}
				onOpenChange={setIsDiscardConfirmOpen}
				title="放弃这次认领？"
				description={
					<p>
						本机已建的卡与工作树会清理掉，并请来源中止迁出、解除围栏，来源上的卡照常继续。已经向来源提交过的认领不能放弃。
					</p>
				}
				confirmLabel="放弃认领"
				destructive
				onConfirm={async () => {
					const result = await discardPeerTaskClaimFromExplicitUserGesture(claimId).catch((error: unknown) => ({
						discarded: false,
						message: error instanceof Error ? error.message : String(error),
					}));
					showAppToast({ intent: result.discarded ? "success" : "warning", message: result.message });
					await refresh();
				}}
			/>
			<PeerTaskClaimConfirmDialog
				open={isCopyConfirmOpen}
				onOpenChange={setIsCopyConfirmOpen}
				title="复制为本机的独立任务？"
				description={
					<>
						<p>
							来源长时间联系不上时的出路：本机这张卡转为可执行的独立任务，会话与附属内容照样带上。没有来源的迁出证据，来源上的那张卡可能还在。
						</p>
						<p>
							之后本机会在后台继续与来源对账：来源重连、仍冻结且冻结之后没被改过时，这张卡自动转为正常认领（来源卡变为已迁出）；来源已中止迁出时，标记为与来源分叉。
						</p>
					</>
				}
				confirmLabel={COPY_CONFIRM_LABEL}
				onConfirm={async (confirmLabel) => {
					const result = await copyPeerTaskClaimAsIndependentTaskFromExplicitUserGesture(
						claimId,
						confirmLabel,
					).catch((error: unknown) => ({
						copied: false,
						message: error instanceof Error ? error.message : String(error),
					}));
					showAppToast({ intent: result.copied ? "success" : "warning", message: result.message, timeout: 9000 });
					await refresh();
				}}
			/>
		</div>
	);
}
