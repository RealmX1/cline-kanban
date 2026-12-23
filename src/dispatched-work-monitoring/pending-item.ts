// 「一件待处理的事」的程序可读格式。监控的规则与巡查都按这个形状交出发现，读取方（CLI、以后的驾驶舱）
// 负责把它渲染成给人看的文字，这里不另存一份渲染结果。
//
// 约束：
// - 查不到的写 unknown，不写成正常。
// - 不带任何额度或用量数字。
// - 关闭必须带依据（问题消失 / 有人处理 / 判为误报），误报计入对应规则的成绩。
// - 归并键相同的是同一件事：再次发生时更新原条目并累计次数，不新开条目。

import { z } from "zod";

export const PENDING_ITEM_FORMAT_VERSION = 1;

/** inform：知道就行；decision：缺了某个人的回答就走不下去。 */
export const pendingItemCategorySchema = z.enum(["inform", "decision"]);
export type PendingItemCategory = z.infer<typeof pendingItemCategorySchema>;

export const pendingItemConfidenceSchema = z.enum(["certain", "likely", "unsure"]);
export type PendingItemConfidence = z.infer<typeof pendingItemConfidenceSchema>;

export const pendingItemStatusSchema = z.enum([
	"open",
	"temporarily_handled",
	"converted_to_task",
	"closed",
	"unknown",
]);
export type PendingItemStatus = z.infer<typeof pendingItemStatusSchema>;

export const pendingItemWaitingOnSchema = z.object({
	party: z.enum(["task_agent", "chief_of_staff", "user"]),
	/** party 为 task_agent 时，等的是哪张卡的 agent（例如消息的发送方）。 */
	workspaceId: z.string().nullable().default(null),
	taskId: z.string().nullable().default(null),
});
export type PendingItemWaitingOn = z.infer<typeof pendingItemWaitingOnSchema>;

export const pendingItemSubjectSchema = z.object({
	/** 持久实例 ID；读不到时为 null。 */
	instanceId: z.string().nullable(),
	workspaceId: z.string().nullable(),
	taskId: z.string().nullable(),
	/** 卡片创建时刻：同号卡被删除重建后不会串到新卡上。 */
	taskCreatedAt: z.number().nullable(),
	conversationSessionId: z.string().nullable(),
});
export type PendingItemSubject = z.infer<typeof pendingItemSubjectSchema>;

export const pendingItemSourceSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("rule"),
		ruleId: z.string(),
		/** 这条规则来自哪次事故的代号；真实卡号的对应表不进仓库。 */
		originIncidentCode: z.string(),
	}),
	z.object({ kind: z.literal("patrol"), patrolRunId: z.string() }),
]);
export type PendingItemSource = z.infer<typeof pendingItemSourceSchema>;

export const pendingItemEvidenceSchema = z.object({
	kind: z.enum(["command", "file", "session_message"]),
	/** 打开就是实物的位置：一条可照抄的命令、一个文件路径，或会话里某条消息的定位。 */
	locator: z.string(),
	note: z.string().nullable().default(null),
});
export type PendingItemEvidence = z.infer<typeof pendingItemEvidenceSchema>;

export const pendingItemTemporaryActionSchema = z.discriminatedUnion("state", [
	z.object({ state: z.literal("none") }),
	z.object({
		state: z.literal("taken"),
		description: z.string(),
		outcome: z.string(),
		takenAt: z.number(),
	}),
]);
export type PendingItemTemporaryAction = z.infer<typeof pendingItemTemporaryActionSchema>;

export const pendingItemDecisionSchema = z.object({
	question: z.string(),
	/** 监控没有依据替人判断时为 null，并在 rationale 里说明。 */
	recommendedAnswer: z.string().nullable(),
	rationale: z.string(),
	decisionReference: z.string().nullable(),
});
export type PendingItemDecision = z.infer<typeof pendingItemDecisionSchema>;

/**
 * condition_cleared：情况不再成立。handled：有人处理了。false_alarm：有人判为误报。
 * aged_out：事情没有解决的证据，只是超过了监控回看的时间窗，没法再确认——不是「情况消失」。
 */
export const pendingItemClosureBasisSchema = z.enum(["condition_cleared", "handled", "false_alarm", "aged_out"]);
export type PendingItemClosureBasis = z.infer<typeof pendingItemClosureBasisSchema>;

export const pendingItemClosureSchema = z.object({
	closedAt: z.number(),
	basis: pendingItemClosureBasisSchema,
	judgedBy: z.enum(["rule_engine", "patrol", "task_agent", "human"]),
	note: z.string().nullable().default(null),
});
export type PendingItemClosure = z.infer<typeof pendingItemClosureSchema>;

/**
 * 有人（或巡查）对「这一次发生」给出的判断：确有其事，还是误报。规则引擎自己不下这个判断——
 * 情况消失只说明它不再成立，不说明它当初是真的。再次发生时清空，新的一次重新判。
 */
export const pendingItemVerdictSchema = z.object({
	verdict: z.enum(["real", "false_alarm"]),
	judgedBy: z.enum(["patrol", "task_agent", "human"]),
	judgedAt: z.number(),
	note: z.string().nullable().default(null),
});
export type PendingItemVerdict = z.infer<typeof pendingItemVerdictSchema>;

const pendingItemFactValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const pendingItemSchema = z.object({
	formatVersion: z.literal(PENDING_ITEM_FORMAT_VERSION),
	/** 稳定、不重用。 */
	id: z.string(),
	headline: z.string(),
	category: pendingItemCategorySchema,
	subject: pendingItemSubjectSchema,
	source: pendingItemSourceSchema,
	evidence: z.array(pendingItemEvidenceSchema),
	confidence: pendingItemConfidenceSchema,
	/** 这件事第一次被发现的时刻。 */
	firstDetectedAt: z.number(),
	/** 最近一次发生被发现的时刻，与 earliestSignAt 的差就是「晚发现了多久」。 */
	detectedAt: z.number(),
	earliestSignAt: z.number(),
	lastObservedAt: z.number(),
	temporaryAction: pendingItemTemporaryActionSchema,
	suggestedNextStep: z.string(),
	/** 根治需要改代码时为 true：建议建卡，监控不自己改。 */
	suggestsNewTask: z.boolean(),
	status: pendingItemStatusSchema,
	mergeKey: z.string(),
	occurrenceCount: z.number().int().positive(),
	/** 区分「同一次发生仍在持续」与「又发生了一次」。 */
	lastOccurrenceKey: z.string(),
	// 监控内部归并键会跨关闭复用。重新打开时另发外部事项编号，不改原规则的身份或成绩。
	reopenedGeneration: z.string().optional(),
	waitingOn: pendingItemWaitingOnSchema.nullable().default(null),
	decision: pendingItemDecisionSchema.nullable().default(null),
	closure: pendingItemClosureSchema.nullable().default(null),
	verdict: pendingItemVerdictSchema.nullable().default(null),
	/**
	 * 这件事依据的记录什么时候超出监控的回看窗口。过了这个时刻条目不再出现，按 aged_out 关闭，
	 * 不写成「情况消失」。不受回看窗口限制的事为 null。
	 */
	agesOutAt: z.number().nullable().default(null),
	/** 规则给出的结构化事实，读取方据此生成文字；不含额度或用量数字。 */
	facts: z.record(z.string(), pendingItemFactValueSchema),
});
export type PendingItem = z.infer<typeof pendingItemSchema>;

export function isPendingItemUnresolved(item: PendingItem): boolean {
	return item.status !== "closed";
}
