// 续跑字段合并后的策略表：机制（字段是否存在）与成因（resumptionCause）分开。
// 钉死两件事：① 每个成因的附带效果与合并前的两个旧布尔逐字等价；② 新增成因必须显式归类，不能漏进表外。
import { describe, expect, it } from "vitest";

import {
	type RuntimePriorAgentConversationResumptionCause,
	runtimePriorAgentConversationResumptionCauseSchema,
} from "../../../src/core/api-contract";
import {
	isPriorAgentConversationResumptionRequested,
	resolvePriorAgentConversationResumptionPolicy,
} from "../../../src/core/prior-agent-conversation-resumption";

// 合并前走 resumeFromTrash 的路径（及新增的、随答案投递唤醒归类的程序化投递唤醒）。
const CAUSES_WITH_RESTORATION_EFFECTS: readonly RuntimePriorAgentConversationResumptionCause[] = [
	"reopen_task_from_done",
	"user_requested_agent_session_restart",
	// CLI task resume：与界面 Restart 同义（731ea）。
	"explicit_task_main_agent_session_resume",
	"stale_reclaimed_session_auto_resume_on_user_visit",
	"pending_user_decision_answer_delivery_wake",
	"programmatic_task_message_delivery_wake",
	"legacy_resume_from_trash",
];

describe("resolvePriorAgentConversationResumptionPolicy", () => {
	it.each(runtimePriorAgentConversationResumptionCauseSchema.options)("成因 %s 的附带效果整体一致", (cause) => {
		const policy = resolvePriorAgentConversationResumptionPolicy({ resumptionCause: cause });
		const expected = CAUSES_WITH_RESTORATION_EFFECTS.includes(cause);
		expect(policy).toEqual({
			armsRestorationContinuationGuard: expected,
			clearsTaskChatHistoryMirror: expected,
			resolvesTerminalAgentModelFromResumedConversation: expected,
			prefersPreviouslyLaunchedTerminalAgent: expected,
		});
	});

	it("全新开局（字段缺省）没有任何续跑效果", () => {
		expect(resolvePriorAgentConversationResumptionPolicy(undefined)).toEqual({
			armsRestorationContinuationGuard: false,
			clearsTaskChatHistoryMirror: false,
			resolvesTerminalAgentModelFromResumedConversation: false,
			prefersPreviouslyLaunchedTerminalAgent: false,
		});
	});

	it("机制只看字段是否存在，与成因无关", () => {
		expect(isPriorAgentConversationResumptionRequested({})).toBe(false);
		expect(
			isPriorAgentConversationResumptionRequested({
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" },
			}),
		).toBe(true);
	});
});
