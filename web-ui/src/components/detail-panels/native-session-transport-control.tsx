import { getNativeChatTransport } from "@runtime-agent-session-transport-selection";
import { isAgentAwaitingModalUserDecision, resolveSessionFacets } from "@runtime-session-activity";
import { ArrowRightLeft, BookOpen, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { TaskConversationTranscriptDocumentReaderPanel } from "@/components/detail-panels/task-conversation-transcript-document-reader-panel";
import { Button } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Dialog,
	DialogDescription,
	DialogHeader,
} from "@/components/ui/dialog";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeAgentId, RuntimeBoardCard, RuntimeTaskSessionSummary } from "@/runtime/types";

interface NativeSessionTransportControlProps {
	workspaceId: string;
	taskId: string;
	createdAt: number;
	agentId: RuntimeAgentId;
	summary: RuntimeTaskSessionSummary | null;
	activeChat: boolean;
	pending: RuntimeBoardCard["sessionTransportSwitch"];
	disconnected: boolean;
	hasPendingDecision: boolean;
}

/** 切换只向所属实例提交一次。旧进程退出、新通道接管、排队和取消都由运行时确认。 */
export function NativeSessionTransportControl({
	workspaceId,
	taskId,
	createdAt,
	agentId,
	summary,
	activeChat,
	pending,
	disconnected,
	hasPendingDecision,
}: NativeSessionTransportControlProps) {
	const [preview, setPreview] = useState(false);
	const [confirmation, setConfirmation] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [stopping, setStopping] = useState(false);
	const stopRevision = useRef(0);
	const requiresStop = pending?.requiresStop === true;
	const showStop = requiresStop || pending?.phase === "switching" || pending?.phase === "failed";
	const [failure, setFailure] = useState<string>();
	const [availability, setAvailability] = useState<{ key: string; reason: string | null }>();
	const [retry, setRetry] = useState(0);
	const identity = summary?.agentNativeConversationSessionIdentity;
	const facets = summary && resolveSessionFacets(summary);
	const awaitingAnswer = hasPendingDecision || !!(facets && isAgentAwaitingModalUserDecision(facets));
	const running = facets?.turnOwner === "agent";
	const stopped =
		!facets || facets.liveness === "interrupted" || facets.liveness === "failed" || facets.liveness === "exited";
	const targetSessionTransport =
		pending?.targetSessionTransport ?? (activeChat ? "pty_terminal" : getNativeChatTransport(agentId));
	const target = targetSessionTransport === "pty_terminal" ? "终端" : "对话";
	const sessionKey = JSON.stringify([
		workspaceId,
		taskId,
		createdAt,
		agentId,
		identity?.nativeSessionId,
		summary?.runtimeSessionIncarnationId,
		activeChat,
		stopped,
		pending?.id,
		pending?.phase,
		requiresStop,
		disconnected,
	]);
	const checkKey = JSON.stringify([sessionKey, retry, awaitingAnswer]);
	useEffect(() => {
		if (disconnected || pending) return;
		let stale = false;
		const check = async () => {
			try {
				const reason = await getRuntimeTrpcClient(
					workspaceId,
				).runtime.getAgentSessionTransportSwitchAvailability.query(
					{ taskId, agentId },
					{ context: { sendAsIndependentHttpRequest: true } },
				);
				if (!stale) setAvailability({ key: checkKey, reason });
			} catch {
				// 旧端没有这项能力。保持原界面，不推测能否续接。
				if (!stale) setAvailability(undefined);
			}
		};
		void check();
		return () => {
			stale = true;
		};
	}, [workspaceId, taskId, agentId, checkKey, disconnected, pending]);
	useEffect(() => {
		setFailure(undefined);
		setConfirmation(undefined);
		if (activeChat || requiresStop) setPreview(false);
	}, [sessionKey, activeChat, requiresStop]);
	// 切换请求可能仍在等待目标进程。显式停止不等待它返回，也不能让迟到的切换回执覆盖停止结果。
	const stop = async () => {
		if (!showStop || disconnected || stopping) return;
		stopRevision.current++;
		setConfirmation(undefined);
		setFailure(undefined);
		setBusy(false);
		setStopping(true);
		try {
			const result = await getRuntimeTrpcClient(workspaceId).runtime.stopTaskSession.mutate(
				{ taskId, confirmProcessExit: true },
				{ context: { sendAsIndependentHttpRequest: true } },
			);
			if (!result.ok || result.processExitConfirmed !== true || result.explicitStopRecorded !== true)
				setFailure(result.error || "尚未确认任务已停止且进程已退出，请再次停止任务。");
		} catch {
			setFailure("停止结果未确认，请检查连接后再试。");
		} finally {
			setStopping(false);
		}
	};
	const run = async (action: "switch" | "cancel") => {
		if (requiresStop || stopping) return;
		const revision = stopRevision.current;
		if (!targetSessionTransport || busy || disconnected || (action === "cancel" && !pending)) return;
		setConfirmation(undefined);
		setBusy(true);
		setFailure(undefined);
		try {
			const response = await getRuntimeTrpcClient(workspaceId).runtime.switchAgentSessionTransport.mutate({
				taskId,
				targetSessionTransport,
				action,
				...(pending ? { switchId: pending.id } : {}),
			});
			if (!response.ok && stopRevision.current === revision)
				setFailure(
					(response.priorAgentSessionStopped ? "原会话已停止。" : "") +
						(response.error ?? "操作失败，请核对当前会话。"),
				);
		} catch (error) {
			if (stopRevision.current === revision)
				setFailure(`操作结果未确认，请核对当前会话。${error instanceof Error ? error.message : ""}`);
		} finally {
			if (stopRevision.current === revision) setBusy(false);
		}
	};
	if (!targetSessionTransport || (!pending && availability?.key !== checkKey && !preview)) return null;
	const reason = requiresStop
		? disconnected
			? "目标进程尚未确认退出，请在重新连接后先停止任务。"
			: "目标进程尚未确认退出，请先停止任务。"
		: disconnected
			? "等待重新连接"
			: awaitingAnswer
				? "请先在当前界面完成待答"
				: !pending
					? availability?.reason
					: null;
	const canRequest = !busy && !stopping && !reason && (!pending || pending.phase === "failed");
	const actionText =
		pending?.phase === "failed" ? "重试切换" : stopped ? "切换并恢复" : running ? "预约切换" : "确认切换";
	const status = requiresStop
		? pending?.error
		: pending?.phase === "waiting"
			? `已预约切换到${target}，当前回合结束后生效`
			: pending?.phase === "switching"
				? "正在切换，执行中无法撤销。若恢复中断，可检查后回到原界面，不会重发消息。"
				: pending?.phase === "failed"
					? (pending.error ?? "切换失败")
					: null;
	return (
		<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface-1 px-3 py-1 text-xs text-text-secondary">
			<span className="font-medium">{activeChat ? "对话 GUI" : "终端 TUI"}</span>
			<span role="status" className="min-w-0 flex-1 break-words">
				{[status, reason].filter(Boolean).join(" · ")}
			</span>
			{!activeChat && !requiresStop && (
				<Button
					size="sm"
					variant="ghost"
					icon={<BookOpen size={13} />}
					disabled={disconnected}
					onClick={() => setPreview(true)}
				>
					只读预览
				</Button>
			)}
			{showStop && (
				<Button
					size="sm"
					variant="danger"
					icon={<Square size={12} />}
					disabled={stopping || disconnected}
					onClick={() => void stop()}
				>
					{stopping ? "正在停止任务…" : "停止任务（含侧会话）"}
				</Button>
			)}
			{pending && !requiresStop ? (
				<Button size="sm" disabled={busy || disconnected || stopping} onClick={() => void run("cancel")}>
					{pending.phase === "switching" ? "恢复检查" : pending.phase === "failed" ? "返回原界面" : "撤销预约"}
				</Button>
			) : null}
			{reason && !pending && !disconnected && !awaitingAnswer ? (
				<Button size="sm" variant="ghost" onClick={() => setRetry((value) => value + 1)}>
					重新检查
				</Button>
			) : (
				!requiresStop &&
				(!pending || pending.phase === "failed") && (
					<Button
						size="sm"
						disabled={!canRequest}
						icon={<ArrowRightLeft size={13} />}
						onClick={() => setConfirmation(sessionKey)}
					>
						{pending ? actionText : (running && !stopped ? "本轮后切到" : "切换到") + target}
					</Button>
				)
			)}
			{failure && (
				<p role="alert" className="w-full break-words text-status-red">
					{failure}
				</p>
			)}
			<AlertDialog
				open={!requiresStop && confirmation === sessionKey}
				onOpenChange={(open) => {
					if (!open) setConfirmation(undefined);
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>切换到{target}并续接原会话？</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						{stopped
							? "会从已停止的原会话恢复。"
							: running
								? "当前工作会继续，可在本轮结束前撤销。需要答复时请留在当前界面处理。"
								: "将关闭当前主会话进程，再用新界面恢复同一段对话。"}
						不会重发原题。看板文字草稿会保留，终端未提交的输入和未发送的图片不会转移。切换失败后若原进程已停，需手动恢复。
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button>取消</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button variant="primary" disabled={!canRequest} onClick={() => void run("switch")}>
							{actionText}
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
			{!activeChat && !requiresStop && preview && (
				<Dialog open onOpenChange={setPreview} size="wide" expandable contentClassName="h-[80vh]">
					<DialogHeader title="只读预览">
						<Button size="sm" onClick={() => setPreview(false)}>
							回到终端
						</Button>
					</DialogHeader>
					<DialogDescription className="px-3 py-2 text-xs text-text-secondary">
						{awaitingAnswer
							? "有待答请求，请回到终端处理。"
							: "显示已记录的会话历史，最新输出可能稍有延迟。发送与审批仍在终端进行。"}
					</DialogDescription>
					<TaskConversationTranscriptDocumentReaderPanel
						workspaceId={workspaceId}
						workspaceTaskId={taskId}
						taskConversationSessionId={taskId}
						taskIncarnationCreatedAtEpochMs={createdAt}
						nativeTranscriptBindingKey={JSON.stringify([
							agentId,
							summary?.workspacePath,
							identity?.sourceAgentId,
							identity?.nativeSessionId,
							identity?.transcriptPath,
						])}
						answerStreaming={running}
						manualSpeechOnly
					/>
				</Dialog>
			)}
		</div>
	);
}
