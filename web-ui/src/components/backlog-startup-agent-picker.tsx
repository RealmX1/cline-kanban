import { incompatibleTaskStartupSettings } from "@runtime-task-state";
import { type ComponentProps, useEffect, useState } from "react";
import { buildTaskAgentOptions, TaskAgentModelPicker } from "@/components/task-agent-model-picker";
import { formatBacklogStartupAgent } from "@/components/task-agent-selection-summary-label";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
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
} from "@/components/ui/dialog";
import type { RuntimeAgentDefinition, RuntimeAgentId, RuntimeTaskAgentSessionInitialization } from "@/runtime/types";

type Props = Omit<ComponentProps<typeof TaskAgentModelPicker>, "renderControls" | "agentOptions"> & {
	agents?: RuntimeAgentDefinition[];
	codexReasoningEffortOverride?: string;
	onCodexReasoningEffortOverrideChange?: (value: string | undefined) => void;
	taskAgentSessionInitialization?: RuntimeTaskAgentSessionInitialization;
	onTaskAgentSessionInitializationChange?: (value: RuntimeTaskAgentSessionInitialization | undefined) => void;
};

export function BacklogStartupAgentPicker(props: Props) {
	const {
		agentId,
		defaultAgentId,
		terminalAgentModelOverrideSettings: model,
		codexReasoningEffortOverride: effort,
		taskAgentSessionInitialization: binding,
		peerInstanceDefaultAgentOwnerDisplayName: owner,
	} = props;
	const [pending, setPending] = useState<{ agentId?: RuntimeAgentId } | null>(null);

	// 直到用户确认才一起改草稿。即使会话设置或模型组已隐藏，此处仍能检查完整输入。
	function selection(next: RuntimeAgentId | undefined) {
		const effective = next ?? defaultAgentId;
		const { clearModel, clearEffort, clearSession } = incompatibleTaskStartupSettings(effective, props);
		const removals = [
			clearModel && model && `模型 ${model.modelId}`,
			clearEffort && `Codex 推理档位 ${effort}`,
			clearSession &&
				binding &&
				`${binding.sourceSessionReuseMode === "fork_existing_session" ? "Fork" : "Resume"} 会话 ${binding.sourceSessionId}`,
		].filter(Boolean);
		return {
			removals,
			apply() {
				if (clearModel)
					props.onTerminalAgentModelOverrideSettingsChange?.(undefined, {
						rememberSelectionForFutureCreateTasks: false,
					});
				if (clearEffort) props.onCodexReasoningEffortOverrideChange?.(undefined);
				if (clearSession) props.onTaskAgentSessionInitializationChange?.(undefined);
				props.onAgentIdChange(next);
				setPending(null);
			},
		};
	}

	const confirmation = pending && selection(pending.agentId);
	const hasRemovals = Boolean(confirmation?.removals.length);
	// 所属设备可能在确认期间更新或撤回默认值。冲突消失即取消待确认选择，不自动套用。
	useEffect(() => {
		if (pending && !hasRemovals) setPending(null);
	}, [pending, hasRemovals]);
	return (
		<section aria-label="启动 Agent 设置" className="min-w-0 space-y-1.5">
			<TaskAgentModelPicker
				showStartupAgentLabels
				agentId={agentId}
				defaultAgentId={defaultAgentId}
				peerInstanceDefaultAgentOwnerDisplayName={owner}
				peerInstanceInstalledAgentIds={props.peerInstanceInstalledAgentIds}
				agentOptions={buildTaskAgentOptions({ ...props, includeFixedDefault: true })}
				onAgentIdChange={(next) => {
					const change = selection(next);
					if (change.removals.length) setPending({ agentId: next });
					else change.apply();
				}}
				renderControls={({ agentSelection }) => agentSelection}
			/>
			{incompatibleTaskStartupSettings(agentId ?? defaultAgentId, props).hasConflict && (
				<div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-status-orange">
					当前启动 Agent 与已保存的设置不兼容，请改选 Agent 或确认清除。
					<Button size="sm" type="button" onClick={() => setPending({ agentId })}>
						核对不兼容设置
					</Button>
				</div>
			)}
			{owner && (
				<p className="text-xs text-text-secondary">
					默认 Agent 和安装状态以 {owner} 为准。{!defaultAgentId && "该设备尚未回报默认 Agent。"}
				</p>
			)}
			{pending && confirmation && hasRemovals && (
				<AlertDialog
					open
					onOpenChange={(open) => {
						if (!open) setPending(null);
					}}
				>
					<AlertDialogHeader>
						<AlertDialogTitle className="inline-flex items-center gap-1.5">
							{(pending.agentId ?? defaultAgentId) ? (
								<AgentBrandIcon agentId={pending.agentId ?? defaultAgentId} size={15} />
							) : null}
							<span>切换为「{formatBacklogStartupAgent(pending.agentId ?? null, defaultAgentId)}」？</span>
						</AlertDialogTitle>
					</AlertDialogHeader>
					<AlertDialogBody>
						<AlertDialogDescription className="break-words">
							切换会清除{confirmation.removals.join("、")}。保存后生效。
						</AlertDialogDescription>
					</AlertDialogBody>
					<AlertDialogFooter>
						<AlertDialogCancel asChild>
							<Button variant="default">取消</Button>
						</AlertDialogCancel>
						<AlertDialogAction asChild>
							<Button variant="danger" onClick={confirmation.apply}>
								{pending.agentId === agentId ? "确认清除" : "清除并切换"}
							</Button>
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialog>
			)}
		</section>
	);
}
