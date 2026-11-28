import { z } from "zod";

// 跨实例发消息：来访实例经对端入口请求所属实例向它的某个任务会话投递一条程序化消息。
// 与同机 `kanban task message` 的差别只有两处：
// - 投递记录由所属实例的 runtime 建并落定（同机立即投递由 CLI 进程建，它读写的是本机项目状态文件）；
// - 正文前由所属实例加一行来源，接收方 agent 能自行分辨消息来自哪台设备的哪个任务。
// 其余（队列、会话门禁、回执状态机、作者归因）全部沿用同机语义。

export const peerKanbanInstanceOriginatedTaskMessageDeliveryRequestSchema = z.object({
	taskId: z.string().min(1),
	// 给了就核对：同号任务被删除重建后，旧引用不能投给新卡。
	expectedTaskIncarnationCreatedAtEpochMs: z.number().optional(),
	// 省略则投给任务当前的主会话。
	targetTaskConversationSessionId: z.string().min(1).optional(),
	text: z.string().min(1),
	source: z.string().min(1),
	// 来访方的原始幂等键。所属实例按「来源实例 + 这个键」去重，不同来源实例用了相同的键互不影响。
	idempotencyKey: z.string().min(1),
	// 原始正文的 SHA-256，用来确认正文在传输中没有变。
	promptSha256: z.string().regex(/^[0-9a-f]{64}$/u),
	// 给了就等 agent 空闲再投（对应 --deliver-when-agent-idle）；省略为立即投递。
	agentIdleGate: z.object({ maxWaitForAgentIdleMs: z.number().int().positive() }).optional(),
});
export type PeerKanbanInstanceOriginatedTaskMessageDeliveryRequest = z.infer<
	typeof peerKanbanInstanceOriginatedTaskMessageDeliveryRequestSchema
>;

// record 是所属实例投递账本里的原始记录（字段见 task-message-injection-ledger），含真实的投递状态。
export const peerKanbanInstanceOriginatedTaskMessageDeliveryResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	idempotencyConflict: z.boolean().optional(),
	// 所属实例账本里实际使用的键（带来源实例前缀），供在所属实例上排查时对照。
	owningInstanceLedgerIdempotencyKey: z.string(),
	// 所属实例加在正文前的那一行；正文是单行斜杠命令时原样送达，这里为 null。
	deliveredMessageOriginLine: z.string().nullable(),
	record: z.record(z.string(), z.unknown()).nullable(),
});
export type PeerKanbanInstanceOriginatedTaskMessageDeliveryResponse = z.infer<
	typeof peerKanbanInstanceOriginatedTaskMessageDeliveryResponseSchema
>;

// 断线后先按原请求身份查结果，再决定是否重发：查到记录就说明所属实例已经受理过。
export const peerKanbanInstanceOriginatedTaskMessageStatusRequestSchema = z.object({
	taskId: z.string().min(1),
	idempotencyKey: z.string().min(1),
});
export const peerKanbanInstanceOriginatedTaskMessageStatusResponseSchema = z.object({
	found: z.boolean(),
	owningInstanceLedgerIdempotencyKey: z.string(),
	record: z.record(z.string(), z.unknown()).nullable(),
});
export type PeerKanbanInstanceOriginatedTaskMessageStatusResponse = z.infer<
	typeof peerKanbanInstanceOriginatedTaskMessageStatusResponseSchema
>;
