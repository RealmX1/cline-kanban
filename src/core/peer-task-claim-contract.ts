import { z } from "zod";
import {
	interWorkUnitRelationWorkUnitReferenceSchema,
	kanbanBoardCardWorkUnitQualifiedReferenceSchema,
	kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema,
} from "./inter-work-unit-relation-ledger-event-contract";
import { persistentKanbanInstanceIdSchema } from "./peer-kanban-instance-access-contract";
import { taskClosureOutcomeSchema } from "./task-closure-contract";

// 跨实例认领（peer task claim）：来访实例 B 把所属实例 A 上的任务连同卡片、工作树、会话与执行权迁到 B 继续。
// 调用只有 B→A 一个方向：B 的 runtime 作业驱动全程，A 只被动应答。全文见 docs/peer-kanban-instance-task-claim.md。
//
// 两侧各有一张卡带 `taskPeerInstanceOwnershipTransfer`：
// - A（迁出方）：role = releasing_to_peer_instance。从 requested 起卡就被围栏，released 之后是已迁出的墓碑卡，
//   永不再执行；commit 之前中止（所属用户取消、租约过期、撤销 grant）时字段被移除，围栏随之解除。
// - B（认领方）：role = claimed_from_peer_instance。观察到 A 的 released 之前处于 awaiting_source_release，
//   同样被围栏；激活后变为 active，此后与普通卡一样执行。
// 任一时刻至多一张卡有执行资格（I1）。字段只由专用卡片动作写入，整板保存不能改动（见整板保存保护）。

export const PEER_TASK_CLAIM_PROTOCOL_VERSION = 1;

export const peerTaskClaimIdSchema = z.string().uuid();

// 一张卡的一个代次：任务号可能被复用到新代次，所以引用必须带创建时间。
export const peerInstanceTaskIncarnationReferenceSchema = z
	.object({
		workspaceId: z.string().min(1),
		taskId: z.string().min(1),
		taskIncarnationCreatedAtEpochMs: z.number().int().nonnegative(),
	})
	.strict();
export type PeerInstanceTaskIncarnationReference = z.infer<typeof peerInstanceTaskIncarnationReferenceSchema>;

// 显示名取本机掌握的名字：A 侧是签发 grant 时绑定的名字，B 侧是配对时给对端起的名字。不用对方自报的名字。
export const peerInstanceDisplayReferenceSchema = z
	.object({
		persistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
		displayName: z.string().min(1).max(80),
	})
	.strict();
export type PeerInstanceDisplayReference = z.infer<typeof peerInstanceDisplayReferenceSchema>;

export const peerTaskReleasePhaseSchema = z.enum(["requested", "frozen", "released"]);
export type PeerTaskReleasePhase = z.infer<typeof peerTaskReleasePhaseSchema>;

export const peerTaskClaimArrivalPhaseSchema = z.enum(["awaiting_source_release", "active"]);
export type PeerTaskClaimArrivalPhase = z.infer<typeof peerTaskClaimArrivalPhaseSchema>;

// 来源上有会话正在跑时怎么办：等它自然回到等待用户输入，或直接打断。
export const peerTaskReleaseBusyStrategySchema = z.enum(["wait_until_ready", "interrupt"]);
export type PeerTaskReleaseBusyStrategy = z.infer<typeof peerTaskReleaseBusyStrategySchema>;

// 在 B 上发起认领的是谁：只作迁移来历，不顶替卡片的创始来源。
export const peerTaskClaimInitiatorSchema = z.discriminatedUnion("initiatorKind", [
	z.object({ initiatorKind: z.literal("kanban_work_unit"), workUnit: interWorkUnitRelationWorkUnitReferenceSchema }),
	z.object({ initiatorKind: z.literal("web_ui_user") }),
	z.object({ initiatorKind: z.literal("unidentified_local_client") }),
]);
export type PeerTaskClaimInitiator = z.infer<typeof peerTaskClaimInitiatorSchema>;

// B 上已认领的卡进入终态（Done 或永久删除）后同步回 A 的墓碑终态信息。
// 纯数据、宿主无关：既可供 B→A 直连 RPC 写入，也可供 d36c9（NATS JetStream KV）直接复制与消费。
export const taskPeerClaimedTaskTerminalKindSchema = z.enum(["done", "permanently_deleted"]);
export type TaskPeerClaimedTaskTerminalKind = z.infer<typeof taskPeerClaimedTaskTerminalKindSchema>;

export const taskReleasingToPeerInstanceClaimedTaskTerminalStateSchema = z
	.object({
		terminalKind: taskPeerClaimedTaskTerminalKindSchema,
		observedAtEpochMs: z.number().int().nonnegative(),
		reportedByPeerInstanceId: persistentKanbanInstanceIdSchema,
		claimedTaskOnPeerInstance: peerInstanceTaskIncarnationReferenceSchema,
		closureOutcome: taskClosureOutcomeSchema.nullable().optional(),
		closureReason: z.string().nullable().optional(),
		closedAtEpochMs: z.number().int().nonnegative().nullable().optional(),
	})
	.strip();
export type TaskReleasingToPeerInstanceClaimedTaskTerminalState = z.infer<
	typeof taskReleasingToPeerInstanceClaimedTaskTerminalStateSchema
>;

export const taskReleasingToPeerInstanceStateSchema = z
	.object({
		role: z.literal("releasing_to_peer_instance"),
		claimId: peerTaskClaimIdSchema,
		claimingPeerInstance: peerInstanceDisplayReferenceSchema.extend({ grantId: z.string().min(1) }).strict(),
		phase: peerTaskReleasePhaseSchema,
		busyStrategy: peerTaskReleaseBusyStrategySchema,
		requestedAtEpochMs: z.number().int().nonnegative(),
		lastChangedAtEpochMs: z.number().int().nonnegative(),
		// released 时由 B 的 commit 报来：迁移后的卡在 B 上的身份，供墓碑卡跳转。
		claimedTaskOnPeerInstance: peerInstanceTaskIncarnationReferenceSchema.optional(),
		// 迁移后的卡在认领方进入终态（Done 或永久删除）后回写的终态摘要；旧版运行时读取时忽略即可。
		claimedTaskTerminalState: taskReleasingToPeerInstanceClaimedTaskTerminalStateSchema.optional(),
	})
	// 卡片上的持久字段不用严格模式：较新版本加的可选字段，旧版本读到时丢掉即可，不能让整张看板解析失败。
	.strip();

// 认领激活后主会话怎么接上：按原生身份续接、fallback 成全新会话、或来源本来就没有会话。
// 保持 v1 三元枚举不变，确保旧版运行时回退或收到跨实例卡片快照时不会整板解析失败；
// 原生对话存在真实分叉时，通过下方可选的 `.strip()` 字段 `mainSessionNativeConversationDivergence` 表达。
export const peerTaskClaimMainSessionContinuationSchema = z.enum(["native_resume", "fresh_session", "no_session"]);
export type PeerTaskClaimMainSessionContinuation = z.infer<typeof peerTaskClaimMainSessionContinuationSchema>;

export const taskPeerClaimMainSessionNativeConversationDivergenceSchema = z
	.object({
		agentId: z.string().min(1),
		nativeSessionId: z.string().min(1),
		summaryMessage: z.string().min(1),
	})
	.strip();
export type TaskPeerClaimMainSessionNativeConversationDivergence = z.infer<
	typeof taskPeerClaimMainSessionNativeConversationDivergenceSchema
>;

export const taskClaimedFromPeerInstanceStateSchema = z
	.object({
		role: z.literal("claimed_from_peer_instance"),
		claimId: peerTaskClaimIdSchema,
		sourcePeerInstance: peerInstanceDisplayReferenceSchema,
		sourceTask: peerInstanceTaskIncarnationReferenceSchema,
		phase: peerTaskClaimArrivalPhaseSchema,
		claimInitiator: peerTaskClaimInitiatorSchema,
		lastChangedAtEpochMs: z.number().int().nonnegative(),
		mainSessionContinuation: peerTaskClaimMainSessionContinuationSchema.optional(),
		// 本机既有同 UUID 原生对话与传入版本存在真实分叉时写入；此时省略 mainSessionContinuation 并围栏启动/续接。
		mainSessionNativeConversationDivergence: taskPeerClaimMainSessionNativeConversationDivergenceSchema.optional(),
	})
	// 卡片上的持久字段不用严格模式：较新版本加的可选字段，旧版本读到时丢掉即可，不能让整张看板解析失败。
	.strip();

// 复制之后与来源的对账（本机作业在后台定期查来源）：
// - watching：还在等来源可达（来源仍冻结时会补发 commit，来源确认迁出后这张卡自动转为正常认领）；
// - diverged：来源已经中止迁出（或冻结之后改过），两边各自可能有新工作，已分叉；
// - stopped：无法再对账（来源找不到这次认领、拒绝访问、配对已删除，或本机这张卡已删除或再次迁走）。
// 转为正常认领时角色直接变成 claimed_from_peer_instance，不经过这里。
export const taskCopiedFromPeerInstanceSourceReconciliationSchema = z
	.object({
		state: z.enum(["watching", "diverged", "stopped"]),
		changedAtEpochMs: z.number().int().nonnegative(),
		message: z.string().nullable(),
		// diverged 时来源报的中止原因码（只用于显示；新版本的原因码旧版本也能原样显示）。
		sourceAbortReason: z.string().nullable(),
	})
	.strip();
export type TaskCopiedFromPeerInstanceSourceReconciliation = z.infer<
	typeof taskCopiedFromPeerInstanceSourceReconciliationSchema
>;

// 来源永久不可用、又没有迁出证据时，本机用户明确选择「复制为独立新任务」后的卡：可以执行，但来源上的那张卡
// 可能还在（甚至还在跑），两边各自独立。界面据此显示醒目的提示，不当作正常认领完成。
export const taskCopiedFromPeerInstanceWithoutReleaseEvidenceStateSchema = z
	.object({
		role: z.literal("copied_from_peer_instance_without_release_evidence"),
		claimId: peerTaskClaimIdSchema,
		sourcePeerInstance: peerInstanceDisplayReferenceSchema,
		sourceTask: peerInstanceTaskIncarnationReferenceSchema,
		claimInitiator: peerTaskClaimInitiatorSchema,
		copiedAtEpochMs: z.number().int().nonnegative(),
		lastChangedAtEpochMs: z.number().int().nonnegative(),
		// 复制时同样导入会话：主会话怎么接上（启动时追加的说明据此措辞）。
		mainSessionContinuation: peerTaskClaimMainSessionContinuationSchema.optional(),
		// 本机既有同 UUID 原生对话与传入版本存在真实分叉时写入；此时省略 mainSessionContinuation 并围栏启动/续接。
		mainSessionNativeConversationDivergence: taskPeerClaimMainSessionNativeConversationDivergenceSchema.optional(),
		// 与来源的对账状态（旧卡没有：复制早于对账功能，按「未对账」显示）。
		sourceReconciliation: taskCopiedFromPeerInstanceSourceReconciliationSchema.optional(),
	})
	// 卡片上的持久字段不用严格模式：较新版本加的可选字段，旧版本读到时丢掉即可，不能让整张看板解析失败。
	.strip();

export const runtimeTaskPeerInstanceOwnershipTransferSchema = z.discriminatedUnion("role", [
	taskReleasingToPeerInstanceStateSchema,
	taskClaimedFromPeerInstanceStateSchema,
	taskCopiedFromPeerInstanceWithoutReleaseEvidenceStateSchema,
]);
export type RuntimeTaskPeerInstanceOwnershipTransfer = z.infer<typeof runtimeTaskPeerInstanceOwnershipTransferSchema>;

export function isTaskCardMovedOutToPeerInstance(card: {
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
}): boolean {
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	return transfer?.role === "releasing_to_peer_instance" && transfer.phase === "released";
}

export function resolveTaskCardMovedOutTerminalState(card: {
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
}): TaskReleasingToPeerInstanceClaimedTaskTerminalState | null {
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	if (transfer?.role === "releasing_to_peer_instance" && transfer.phase === "released") {
		return transfer.claimedTaskTerminalState ?? null;
	}
	return null;
}

export function resolveTaskCardMainSessionNativeConversationDivergence(card: {
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
}): TaskPeerClaimMainSessionNativeConversationDivergence | null {
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	if (
		transfer?.role === "claimed_from_peer_instance" ||
		transfer?.role === "copied_from_peer_instance_without_release_evidence"
	) {
		return transfer.mainSessionNativeConversationDivergence ?? null;
	}
	return null;
}

// ---------------------------------------------------------------------------------------------
// 关系账本事件（M9 跨实例关系接续）
// ---------------------------------------------------------------------------------------------

// 迁出方（A）写 released 时追加：本机的来源卡（已迁出）在另一实例上由哪张卡接续。投影成记录型关系
// provenance_claimed_across_kanban_instances_from（主语是另一实例上的接续卡，锚点是本机来源卡），并在来源卡的身份投影上
// 记下接续去向，A 上其他卡的关系、邻域摘要据此显示「已迁到哪里」。行动者是迁出服务系统组件，不填 onBehalfOf：
// 认领的发起方在另一实例上，本机只有它的来访记录。
export const taskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventPayloadSchema = z.object({
	subjectKanbanBoardCard: kanbanBoardCardWorkUnitQualifiedReferenceSchema,
	continuedAsKanbanBoardCardOnOtherKanbanInstance: kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema.refine(
		(reference) => reference.workUnitInOwningKanbanInstanceNamespace.workUnitType === "kanban_board_card",
		{ message: "the continuing work unit must be a Kanban board card on the other instance" },
	),
	continuingKanbanInstanceDisplayNameAtRelease: z.string().nullable(),
	peerTaskClaimId: peerTaskClaimIdSchema,
	releasedAtEpochMs: z.number(),
});
export type TaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventPayload = z.infer<
	typeof taskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEventPayloadSchema
>;

// 幂等键按迁出记录键（grant + claimId）：claimId 由认领方生成，只按它做键时别的 grant 可以撞上。
export function buildIdempotencyKeyOfTaskContinuedOnOtherKanbanInstanceAfterPeerTaskReleaseEvent(input: {
	grantId: string;
	peerTaskClaimId: string;
}): string {
	return ["peer-task-release", input.grantId, input.peerTaskClaimId, "continued-on-other-kanban-instance"].join(":");
}
