import {
	isMeasuredAntigravityModel,
	type RuntimeAgentId,
	type RuntimeConversationContextUsage,
	type RuntimeIdleContextCompactionConfig,
	resolveEffectiveIdleContextCompactionSettingsForAgent,
} from "@runtime-contract";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { createContext, useContext } from "react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";

export const IdleCompactionConfigContext = createContext<RuntimeIdleContextCompactionConfig | undefined>(undefined);

const recoveryLabels = {
	same_session: "实测可通过原生接口在原会话无损回退",
	fork_only: "仅分支可无损恢复",
	lossy: "实测回退有损",
	unknown: "无损回退尚未证实",
};

export function TaskCardContextUsagePill({
	agentId,
	usage,
	live,
	modelId,
	workspaceId,
}: {
	agentId?: RuntimeAgentId | null;
	live: boolean;
	modelId?: string | null;
	usage?: RuntimeConversationContextUsage;
	workspaceId?: string | null;
}) {
	const localConfig = useContext(IdleCompactionConfigContext);
	if (!usage) return null;
	const { usedTokens, windowTokens, source, observedAtMs } = usage;
	const peer = workspaceId && looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
	const unmeasured = !peer && agentId === "antigravity" && !isMeasuredAntigravityModel(modelId);
	const recovery = unmeasured ? "unknown" : usage.recovery;
	const lines = [
		`${source === "acp_usage" ? "当前用量" : "最近一次主会话模型输入"} ${usedTokens.toLocaleString()} tokens`,
		...(windowTokens ? [`上下文窗口 ${windowTokens.toLocaleString()} tokens`] : []),
		`观测于 ${new Date(observedAtMs).toLocaleString()}`,
		recoveryLabels[recovery],
	];
	let reached = false;
	if (!live) lines.push("会话已停止，显示末次观测");
	else if (unmeasured) lines.push("该模型的缓存时长未经验证，跳过空闲压缩");
	else if (localConfig && agentId && !peer) {
		const settings = resolveEffectiveIdleContextCompactionSettingsForAgent(localConfig, agentId, recovery);
		if (settings.capability.supported) {
			const mode = settings.enabled ? (localConfig.mode === "dry_run" ? "试运行" : "已启用") : "已关闭";
			reached = usedTokens >= settings.minContextTokens;
			lines.push(
				`空闲压缩${mode} · ${settings.requiresStrictReadiness ? "保守" : "普通"}阈值 ${settings.minContextTokens.toLocaleString()} tokens`,
			);
			if (
				settings.enabled &&
				settings.requiresStrictReadiness &&
				localConfig.awaitingUserReplyGuardMode === "deterministic_only"
			)
				lines.push("保守档需要 AI 确认，当前跳过");
		} else
			lines.push(
				settings.capability.nativeIdleCompactionManagedByHarness
					? "空闲压缩由 Agent 管理"
					: "看板未接入此 Agent 的空闲压缩",
			);
	}
	const label = lines.join("\n");
	const amount = usedTokens >= 1000 ? `${Math.floor(usedTokens / 1000)}k` : String(usedTokens);
	return (
		<Tooltip content={label} contentClassName="whitespace-pre-line">
			<span
				data-task-context-usage=""
				role="img"
				tabIndex={0}
				aria-label={label}
				className={cn(
					"inline-flex shrink-0 items-center gap-1 text-[10px] tabular-nums whitespace-nowrap",
					reached ? "text-status-orange" : "text-text-secondary",
				)}
			>
				Context {source === "last_input" ? "≈" : ""}
				{amount}
			</span>
		</Tooltip>
	);
}
