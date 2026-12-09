import type { RuntimeAgentId, RuntimeTaskSessionSummary } from "../../core/api-contract";
import type {
	HarnessPortabilityCapabilities,
	HarnessSessionContinuationForecast,
} from "../../core/harness-portability-contract";
import type { PeerTaskReleaseBlocker } from "../../core/peer-task-claim-protocol-contract";
import type {
	HarnessPortabilityAdapter,
	HarnessReleaseBlockerContext,
	HarnessSourceTranscriptLookupContext,
} from "./harness-portability-adapter";

// L1 交接摘要回落适配器：用于尚未注册 L2/L3/L4 专用适配器的 agent（如 Wave 2b 接入前的
// antigravity / kimi，以及 cursor / omp / droid / kiro）。诚实声明 tier=L1 与降级摘要，
// 供 Wave 3 异常收件箱与用户直观识别。
export function createFallbackHandoverHarnessPortabilityAdapter(agentId: RuntimeAgentId): HarnessPortabilityAdapter {
	const degradationSummary = `${agentId} 当前为 L1 仅交接摘要模式：不迁移原生会话存储，目标机将以全新会话并附带阶段目标、最近进展、计划与最后回复交接。`;
	const capabilities: HarnessPortabilityCapabilities = {
		tier: "L1",
		isolationScope: "handover_summary_only",
		supportsNativeResume: false,
		supportsReadOnlyTranscriptImport: false,
		supportsFileHistoryTransfer: false,
		supportsCanonicalPlanDualWrite: true,
		supportsWorktreeAbsentReadOnlyImport: false,
		supportsPrefixFastForwardMerge: false,
		supportsOnlineConsistentSnapshot: false,
		supportsStandaloneLocalSessionEnumeration: false,
		degradationSummaryForLowerTier: degradationSummary,
	};
	return {
		agentId,
		capabilities,
		validateNativeSessionId(nativeSessionId: string): boolean {
			return nativeSessionId.trim().length > 0 && !nativeSessionId.includes("\0");
		},
		forecastSessionContinuation(
			summary: RuntimeTaskSessionSummary,
			role: "main" | "side" = "main",
		): HarnessSessionContinuationForecast {
			const identity = summary.agentNativeConversationSessionIdentity;
			if (!summary.agentId || !identity) {
				return {
					taskConversationSessionId: summary.taskId,
					role,
					agentId: summary.agentId,
					portabilityTier: "L1",
					expectedContinuation: "fresh_session",
					readOnlyHistoryPreserved: false,
					reason: "这个会话还没有可续接的原生对话。",
					degradationSummary: null,
				};
			}
			return {
				taskConversationSessionId: summary.taskId,
				role,
				agentId: summary.agentId,
				portabilityTier: "L1",
				expectedContinuation: "fresh_session",
				readOnlyHistoryPreserved: false,
				reason: `${summary.agentId} 的原生对话暂不支持跨实例迁移，到本机后以全新会话开始（进展与阶段目标保留）。`,
				degradationSummary,
			};
		},
		async listSourceTranscriptFilePaths(ctx: HarnessSourceTranscriptLookupContext): Promise<string[]> {
			return ctx.transcriptPath ? [ctx.transcriptPath] : [];
		},
	};
}

// L0 已退役代理适配器（cline）：历史数据只读兼容，所有迁出与续接入口均显式阻断。
export function createRetiredClineHarnessPortabilityAdapter(): HarnessPortabilityAdapter {
	const degradationSummary = "Cline 代理已彻底退役（L0），不支持跨设备迁移或恢复执行。";
	const capabilities: HarnessPortabilityCapabilities = {
		tier: "L0",
		isolationScope: "none",
		supportsNativeResume: false,
		supportsReadOnlyTranscriptImport: false,
		supportsFileHistoryTransfer: false,
		supportsCanonicalPlanDualWrite: false,
		supportsWorktreeAbsentReadOnlyImport: false,
		supportsPrefixFastForwardMerge: false,
		supportsOnlineConsistentSnapshot: false,
		supportsStandaloneLocalSessionEnumeration: false,
		degradationSummaryForLowerTier: degradationSummary,
	};
	return {
		agentId: "cline",
		capabilities,
		validateNativeSessionId(): boolean {
			return false;
		},
		forecastSessionContinuation(
			summary: RuntimeTaskSessionSummary,
			role: "main" | "side" = "main",
		): HarnessSessionContinuationForecast {
			return {
				taskConversationSessionId: summary.taskId,
				role,
				agentId: summary.agentId,
				portabilityTier: "L0",
				expectedContinuation: "fresh_session",
				readOnlyHistoryPreserved: false,
				reason: "任务带着已退役的 Cline 会话，无法续接。",
				degradationSummary,
			};
		},
		async inspectReleaseBlockers(ctx: HarnessReleaseBlockerContext): Promise<PeerTaskReleaseBlocker[]> {
			return [
				{
					code: "retired_agent_session",
					message: "任务带着已退役的 Cline 会话，无法续接。",
					taskConversationSessionId: ctx.summary.taskId,
				},
			];
		},
		async listSourceTranscriptFilePaths(): Promise<string[]> {
			return [];
		},
	};
}
