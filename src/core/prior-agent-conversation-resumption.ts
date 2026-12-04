import type {
	RuntimePriorAgentConversationResumption,
	RuntimePriorAgentConversationResumptionCause,
} from "./api-contract";

// 续跑既有 agent 对话（不重投 prompt）的**机制**与**成因**分开表达：
//   - 机制：启动请求上是否带 priorAgentConversationResumption。凡带的都按续跑处理——adapter 拼续跑参数、
//     不重投 prompt / 图片 / plan 起步、开局回合交还用户（review）、抑制重播转录推进时间戳、跳过回合检查点。
//   - 成因：resumptionCause，只决定下表里那几项「部分续跑才有」的附带效果。
//
// 历史背景：此前机制和成因混在两个布尔里。`resumeFromTrash` 名义上是「从垃圾桶（Done 列 id 为 trash）拖回」，
// 实际已被刷新终端、陈旧会话自动续跑、回收后答案投递唤醒等路径共用；另一个
// `resumePriorAgentConversationWithoutResendingPrompt` 是同一机制，只是不带那几项附带效果。
// 合并后下表逐项列出每个成因的附带效果：旧 resumeFromTrash 路径的成因全部为 true，
// 旧 resumePriorAgentConversationWithoutResendingPrompt 路径的成因全部为 false。
//
// 合并时有意改动的行为（2026-12-01，其余与旧布尔等价）：
//   - 开局人轴：不带新 prompt 的续跑一律开局 review（旧 resumeFromTrash 开局 needs_input，会被排队投递当成模态
//     待答而永久让位）；question / plan_review / permission 的 carry-forward 不变。Codex 停在 question 时，
//     带恢复效果的成因（armsRestorationContinuationGuard）仍降为 needs_input，其余成因开局 review，与旧行为逐成因一致。
//   - 回合检查点：两种续跑都跳过（旧 prior 路径仍会捕获）。
//   - gemini / opencode / droid / kiro 的 adapter 认统一字段：旧实现只认 resumeFromTrash，收到 prior 会全新开局；
//     续跑时也不再重放 Plan 起步（与 Claude / Codex / Kimi / OMP 一致）。
//   - 服务端未声明启动来源时，两种回收唤醒成因按各自的回收唤醒来源归因（程序化唤醒不清自动重启熔断计数）。
//   - Done 重开授权只认 reopen_task_from_done 成因，不再借任何带 resumeFromTrash 的请求。
//   - 身份补证的持久请求保留原成因（旧实现读回时一律写成 prior）。
export interface PriorAgentConversationResumptionPolicy {
	// 武装恢复守卫（restoring → restored_waiting_for_explicit_user_input），Claude 另开孤儿后台通知拦截。
	// 恢复过程中 harness 可能自行跑出一轮；守卫让排队投递等到对话真正继续之后再出队。
	armsRestorationContinuationGuard: boolean;
	// 广播清空前端聊天镜像，由续跑后的转录重新填充。
	clearsTaskChatHistoryMirror: boolean;
	// 模型从被续跑的对话自身解析，而不是卡片上的覆盖值。
	resolvesTerminalAgentModelFromResumedConversation: boolean;
	// agent 身份以上一次实际运行的 agent 为准（并断言其未退役），卡片 agent 只作兜底。
	prefersPreviouslyLaunchedTerminalAgent: boolean;
}

const RESUMPTION_WITH_RESTORATION_EFFECTS: PriorAgentConversationResumptionPolicy = {
	armsRestorationContinuationGuard: true,
	clearsTaskChatHistoryMirror: true,
	resolvesTerminalAgentModelFromResumedConversation: true,
	prefersPreviouslyLaunchedTerminalAgent: true,
};

const RESUMPTION_WITHOUT_RESTORATION_EFFECTS: PriorAgentConversationResumptionPolicy = {
	armsRestorationContinuationGuard: false,
	clearsTaskChatHistoryMirror: false,
	resolvesTerminalAgentModelFromResumedConversation: false,
	prefersPreviouslyLaunchedTerminalAgent: false,
};

const POLICY_BY_RESUMPTION_CAUSE: Record<
	RuntimePriorAgentConversationResumptionCause,
	PriorAgentConversationResumptionPolicy
> = {
	// 以下成因来自旧 resumeFromTrash 路径：会话在用户或看板显式要求下从「已不在跑」恢复。
	reopen_task_from_done: RESUMPTION_WITH_RESTORATION_EFFECTS,
	user_requested_agent_session_restart: RESUMPTION_WITH_RESTORATION_EFFECTS,
	// CLI `task resume`：与界面 Restart 同义，只是由命令行（多为编排 agent）发起。
	explicit_task_main_agent_session_resume: RESUMPTION_WITH_RESTORATION_EFFECTS,
	stale_reclaimed_session_auto_resume_on_user_visit: RESUMPTION_WITH_RESTORATION_EFFECTS,
	pending_user_decision_answer_delivery_wake: RESUMPTION_WITH_RESTORATION_EFFECTS,
	// 与答案投递唤醒同属「被回收后为投递而唤醒」：武装守卫，排队投递对程序化队首的放行另见
	// queued-task-prompt-delivery-dispatch-eligibility 的门控 5。
	programmatic_task_message_delivery_wake: RESUMPTION_WITH_RESTORATION_EFFECTS,
	legacy_resume_from_trash: RESUMPTION_WITH_RESTORATION_EFFECTS,
	// 以下成因来自旧 resumePriorAgentConversationWithoutResendingPrompt 路径：调用方自带完整启动配置，
	// 或续跑发生在对话中途（通道切换、自动续跑），不需要那几项恢复效果。
	agent_session_transport_channel_switch: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	durable_task_conversation_session_resume: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	main_session_handover_existing_target_resume: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	task_owned_command_result_delivery_wake: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	automatic_agent_failure_continuation: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	automatic_restart_after_agent_process_exit: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	deferred_native_conversation_identity_recovery_resume: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	codex_conversation_protocol_comparison_resume: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
	legacy_resume_without_resending_prompt: RESUMPTION_WITHOUT_RESTORATION_EFFECTS,
};

// 「会话已被回收，为了投递某样东西而把它唤醒」的两种成因。共用同一条唤醒链路，只是归因与成因不同。
export type ReclaimedTaskSessionDeliveryWakeCause = Extract<
	RuntimePriorAgentConversationResumptionCause,
	"pending_user_decision_answer_delivery_wake" | "programmatic_task_message_delivery_wake"
>;

export function isPriorAgentConversationResumptionRequested(request: {
	priorAgentConversationResumption?: RuntimePriorAgentConversationResumption;
}): boolean {
	return request.priorAgentConversationResumption !== undefined;
}

// 全新开局（字段缺省）没有任何续跑效果，返回全 false 的策略，调用方无需另判 undefined。
export function resolvePriorAgentConversationResumptionPolicy(
	resumption: RuntimePriorAgentConversationResumption | undefined,
): PriorAgentConversationResumptionPolicy {
	if (!resumption) return RESUMPTION_WITHOUT_RESTORATION_EFFECTS;
	return POLICY_BY_RESUMPTION_CAUSE[resumption.resumptionCause];
}

export function createPriorAgentConversationResumption(
	resumptionCause: RuntimePriorAgentConversationResumptionCause,
): RuntimePriorAgentConversationResumption {
	return { resumptionCause };
}
