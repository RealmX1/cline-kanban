import { useState } from "react";
import { TaskAgentUserDecisionBlock } from "@/components/detail-panels/task-agent-user-decision-block";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader } from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskChatMessage } from "@/runtime/types";
import { isLocalhostAccess } from "@/utils/localhost-detection";

// 只在用户展开待办时读正文。切换提案或代次会卸载整个对话框，旧窗口不能替新版作答。
export function NativePlanReviewButton({
	taskId,
	workspaceId,
	generation,
	decisionId,
	onEdit,
}: {
	taskId: string;
	workspaceId: string;
	generation: string;
	decisionId: string;
	onEdit: () => void;
}) {
	const mobile = useIsMobile();
	const [open, setOpen] = useState(false);
	const [message, setMessage] = useState<RuntimeTaskChatMessage>();
	const [error, setError] = useState<string>();
	if (mobile || !isLocalhostAccess()) return <span>等待审批计划</span>;
	const show = async () => {
		setOpen(true);
		setError(undefined);
		setMessage(undefined);
		try {
			const result = await getRuntimeTrpcClient(workspaceId).runtime.getTaskChatMessages.query({ taskId });
			const current = result.messages.find(
				(m) =>
					m.projection?.generation === generation &&
					m.meta?.userDecision?.decisionId === decisionId &&
					m.meta.userDecision.nativePlan &&
					!m.meta.userDecision.resolvedOutcome,
			);
			if (!result.ok || !current) throw new Error("计划已失效，请打开会话核对最新内容。");
			setMessage(current);
		} catch (e) {
			setError(e instanceof Error ? e.message : "读取计划失败。");
		}
	};
	return (
		<>
			<Button
				size="sm"
				onClick={(event) => {
					event.stopPropagation();
					void show();
				}}
			>
				查看待审批计划
			</Button>
			{open && (
				<Dialog open onOpenChange={setOpen} size="wide" expandable>
					<DialogHeader title="计划审批">
						<Button size="sm" onClick={() => setOpen(false)}>
							关闭
						</Button>
					</DialogHeader>
					<DialogDescription className="px-3 py-2 text-xs text-text-secondary">
						批准后将切到 Act，并在同一会话开始执行。工具权限保持不变。
					</DialogDescription>
					<div className="min-h-0 overflow-y-auto p-3">
						{message?.meta?.userDecision ? (
							<TaskAgentUserDecisionBlock
								taskId={taskId}
								decision={message.meta.userDecision}
								promptMarkdown={message.content}
								onResolveDecision={async (id, current, option) => {
									if (!option || current !== decisionId || id !== taskId)
										return { ok: false, message: "计划已失效。" };
									const result = await getRuntimeTrpcClient(
										workspaceId,
									).runtime.resolveTaskAgentUserDecision.mutate({
										taskId,
										decisionId,
										outcome: "selected",
										optionId: option,
									});
									if (result.ok) {
										setOpen(false);
										if (option === "plan") {
											onEdit();
											window.dispatchEvent(
												new CustomEvent("kanban:edit-native-plan", { detail: { workspaceId, taskId } }),
											);
										}
									} else {
										setMessage(undefined);
										setError(result.error ?? "请重新核对计划。");
									}
									return { ok: result.ok, message: result.error };
								}}
							/>
						) : (
							<span role="status">{error ?? "正在核对当前计划…"}</span>
						)}
					</div>
				</Dialog>
			)}
		</>
	);
}
