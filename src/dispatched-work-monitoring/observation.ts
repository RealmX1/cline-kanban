// 规则求值所需的全部事实，以监控自己的类型表达。规则、归并与成绩单只认识这里的类型；
// 把看板内部状态翻译成这些类型的工作全部集中在 kanban-observation-adapter.ts 一个文件里。
// 这样规则可以用自造的数据做确定性测试，将来换底座时只需重写适配文件。
//
// 读不到的事实一律显式写成 unknown，由规则决定不报还是降低把握，不默认当成正常。

/** 监控摘要只投活会话。投递队列和规则都按账本来源识别，不能从正文推断。 */
export const MONITORING_NOTIFICATION_SOURCE = "dispatched_work_monitor";

/** 队列写入前因监督订阅失效/取消而拦截监控摘要时镜像进账本的固定说明，用于与人工取消严格区分。 */
export const MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE = "工作监控监督订阅已取消或资格失效，未投递该摘要。";

/** 投递前复核监控摘要资格的四态结果：deferred 表示订阅有效但收件方暂停（搁置/Stop），indeterminate 表示暂时读不到状态。 */
export type MonitoringDeliveryAuthorizationVerdict = "authorized" | "unauthorized" | "deferred" | "indeterminate";

export type ObservedTurnOwner = "agent" | "user" | null;
export type ObservedLiveness = "none" | "starting" | "live" | "retrying" | "exited" | "failed" | "interrupted";
export type ObservedUserTurnKind =
	| "review"
	| "question"
	| "plan_review"
	| "permission"
	| "error"
	| "interrupted"
	| "needs_input"
	| null;

/** 以明确的等待结束的回合：agent 已经说明它在等什么。 */
export const EXPLICIT_USER_WAIT_TURN_KINDS: ReadonlySet<ObservedUserTurnKind> = new Set([
	"question",
	"plan_review",
	"permission",
	"needs_input",
]);

export type ObservedTaskCreator =
	| {
			kind: "task";
			workspaceId: string;
			taskId: string;
			taskCreatedAt: number | null;
			conversationSessionId?: string;
			conversationSessionRole?: "main" | "side" | "unknown";
			/** 建卡来源并非本机关系账本核实记录（如跨实例未核实声明）时为 true。 */
			originUnverified?: boolean;
	  }
	| { kind: "user" }
	| { kind: "unknown" };

export type ObservedModel = { state: "observed"; modelId: string } | { state: "unknown"; reason: string };

export type ObservedReasoningEffort = { state: "observed"; effort: string } | { state: "unknown"; reason: string };

export interface ObservedProgressEntry {
	text?: string;
	outcome: "in_progress" | "completed" | "abandoned" | "outcome_unknown";
	recordedAt: number;
}

export interface ObservedPromptAcceptance {
	state: "pending" | "unconfirmed" | "accepted";
	/** 这次提交开始等待确认的时刻。 */
	pendingSinceAt: number | null;
	/** 这次提交属于当前会话代际时为 true。 */
	belongsToCurrentIncarnation: boolean;
}

/**
 * 这次启动登记的首轮输入（任务的初始提示词）。只有带着初始提示词的首次启动才有；
 * 续接已有对话、或没有初始提示词的启动没有这条记录。
 */
export interface ObservedStartupPrompt {
	state: "awaiting_acceptance" | "accepted" | "failed";
	registeredAt: number;
}

export interface ObservedSession {
	conversationSessionId: string;
	incarnationId: string | null;
	turnOwner: ObservedTurnOwner;
	liveness: ObservedLiveness;
	userTurnKind: ObservedUserTurnKind;
	exitCode: number | null;
	startedAt: number | null;
	/** 会话快照最后一次变化的时刻。 */
	summaryUpdatedAt: number;
	/** 最后一次有会话归属与原生语义证据的活动；从未有过为 null。 */
	lastEffectiveActivityAt: number | null;
	/** 最后一次把回合交还给用户；从未有过为 null。 */
	lastHandoffAt: number | null;
	acceptance: ObservedPromptAcceptance | null;
	/** 当前这次启动登记的首轮输入；没有登记为 null（读不到时也是 null，并在 gaps 里记一条）。 */
	startupPrompt: ObservedStartupPrompt | null;
	/** 被运行时回收（空闲或兜底到期）的记录；不是回收则为 null。 */
	reclaimedAt: number | null;
	/** 确认本代正常空闲回收。后台等待兜底到期或回收失败不算。 */
	reclaimedAfterIdle: boolean;
	/**
	 * 会话「不在了，或上一回合以报错、中断收场」大约从什么时候开始；会话正常时为 null。
	 * 看板没有记录退出时刻：取会话快照最后一次变化的时刻，并以监控第一次看到它已结束的时刻封顶
	 * （快照之后还可能被别的更新刷新）。上一次交棒的时刻不能用——崩溃和中断不更新它。
	 */
	endedSinceAt: number | null;
	/** 已经排定了自动恢复（看板的自动续跑、连接重试，或 Claude 触限后自己等限制解除）：这时不需要人知道。 */
	automaticRecoveryPending: boolean;
	/** 上一轮因触限、登录或账单错误停下，排队消息正按规则暂扣：消息没发出去不算卡住。 */
	holdsQueuedMessagesAfterFailure: boolean;
	/** 用户显式 Stop；读不到为 unknown。 */
	explicitlyStopped: boolean | "unknown";
	/** 会话声称在等的后台执行；没有在等则为 null。 */
	parkedOnExecutionIds: readonly string[] | null;
	progressEntries: readonly ObservedProgressEntry[];
	observedModel: ObservedModel;
	observedReasoningEffort: ObservedReasoningEffort;
}

export interface ObservedTask {
	stoppedSessionIds?: readonly string[] | null;
	/** 只用于核对创建侧会话的投递资格，缺证时不投。 */
	liveSideSessionIds?: readonly string[];
	handover?: { modelId: string | null };
	workspaceId: string;
	taskId: string;
	taskCreatedAt: number;
	column: "in_progress" | "review" | "validation";
	agentId: string | null;
	creator: ObservedTaskCreator;
	/** 建卡时显式指定的模型；没指定（跟随 CLI 默认）为 null。 */
	requestedModel: string | null;
	/**
	 * requestedModel 的出处。creation_record：建卡记录里标明是显式请求，可信。
	 * creation_record_inferred：建卡记录里有具体的模型，但来源没标成显式请求（网页建卡、从创建方会话继承）。
	 * card_current_value：没有建卡记录，只能读卡片现在的值——它可能在续接时被实际模型回写过。
	 * 后两种把握都要降一档。
	 */
	requestedModelSource: "creation_record" | "creation_record_inferred" | "card_current_value";
	/**
	 * 建卡时是否显式指定了用哪种 agent。没有建卡记录为 unknown。
	 * 只有明确没指定（false）的卡才拿去和创建方约定的 agent 比。
	 */
	agentExplicitlyRequested: boolean | "unknown";
	/** 建卡时显式指定的力度；没有这个字段或没指定为 null。 */
	requestedReasoningEffort: string | null;
	/** 正在跨设备认领中或已迁出；读不到为 unknown。 */
	ownershipTransfer: "none" | "in_transfer" | "unknown";
	/** 从未启动过主会话为 null。 */
	session: ObservedSession | null;
}

export type ObservedDeliveryStatus =
	| "delivered_and_submit_confirmed"
	| "delivered_queued_behind_active_agent_turn"
	| "accepted_pending_submit_confirmation"
	| "delivery_failed"
	| "waiting_for_agent_idle";

export interface ObservedDelivery {
	workspaceId: string;
	targetTaskId: string;
	/** 目标会话：主会话或某个侧会话。同一张卡的不同会话各算各的。 */
	targetConversationSessionId: string;
	/** 程序化消息的来源标记。 */
	source: string;
	idempotencyKey: string;
	/** 正文的摘要（不是正文）：用来认出「同一条消息换了个 key 又发了一次」。读不到为 null。 */
	contentDigest: string | null;
	status: ObservedDeliveryStatus;
	/** 失败原因的机器码。有的只是保留下来的旧代码，字面意思不一定还成立；给人看的原因用 failureDetail。 */
	failureReason: string | null;
	/** 看板写下的失败说明（给人看的一句话）；没有为 null。 */
	failureDetail: string | null;
	/** 有输入侧证据的草稿与其余无法安全写入的情况分开，历史机器码不能证明存在草稿。 */
	inputBoxBlocker?: "draft" | "unverified";
	/**
	 * 看板自己的判断：这条失败的消息有没有可能其实已经写进了对方会话。规则不重判：
	 * 为 true 按「不知道到没到」报，为 false 按「确定没到」报。
	 */
	possiblyDelivered: boolean;
	/**
	 * 账本里有对方原生会话接受这条消息的证据（通道加原生事件编号）。终态可能仍写着失败——
	 * 旧终态是有意保留的——但这条消息算已送达。
	 */
	nativelyAccepted: boolean;
	/** 终态原来是失败，后来被迟到的原生接受证据改判成了送达。 */
	lateConfirmed: boolean;
	/** 已交给对方的收件箱、没有拿到接受证据：可能被暂扣着等对方放行。这时不能重发。 */
	possiblyHeldInRecipientInbox: boolean;
	createdAt: number;
	statusUpdatedAt: number;
}

export interface ObservedCommandExecution {
	workspaceId: string;
	taskId: string;
	executionId: string;
	cancelled?: boolean;
	/** 已有最终结果（含已取消）。还在等机器证据的中间态不算。 */
	finished: boolean;
	/** 结果产生的时刻；未结束或读不到为 null。 */
	finishedAt: number | null;
	resultDelivery: "native_accepted" | "submission_unknown" | "known_not_submitted" | "not_attempted";
	parkOwned: boolean;
}

export interface ObservedPendingPublication {
	workspaceId: string;
	/** 能对应到卡时给出；对不上为 null。 */
	taskId: string | null;
	candidateCommit: string;
	/**
	 * 等待大约从什么时候开始：确认请求发起的时刻；只有候选时，是监控第一次看到这个候选的时刻
	 * （看板不记录候选备好的时刻，提交时刻可能早得多）。
	 */
	pendingSinceAt: number;
	/**
	 * 在等什么。web_confirmation：运行时里此刻有一条等用户在网页上点的确认请求。
	 * unknown：只看到准备好的候选，没有确认请求——可能还在验证、在等授权，或发布命令没有再发起。
	 */
	waitingFor: "web_confirmation" | "unknown";
}

/** 创建方任务登记的约定：「我建的卡，没指定模型或 agent 时应该是什么」。 */
export interface ObservedExpectedModelRegistration {
	creatorWorkspaceId: string;
	creatorTaskId: string;
	/** 创建方任务的创建时刻：同号任务被删除重建后，旧登记不会套到新任务上。 */
	creatorTaskCreatedAt: number;
	/** agentId → 约定的模型标识。 */
	expectedModelByAgentId: Readonly<Record<string, string>>;
	/** 约定用哪些 agent（任一即可）；没登记为空。 */
	expectedAgentIds: readonly string[];
}

export type ObservationScope =
	| "tasks"
	| "deliveries"
	| "executions"
	| "publications"
	| "expected_models"
	/** 卡是谁建的、建卡时请求了什么模型。 */
	| "creation_origins";

export interface ObservationGap {
	scope: ObservationScope;
	workspaceId: string;
	reason: string;
}

export interface ObservedOutbound {
	actorHash?: string;
	id: string;
	instanceId: string;
	workspaceId: string;
	taskId: string;
	expectedCreatedAt?: number;
	attemptId?: string;
	sender?: { workspaceId: string; taskId: string; createdAt: number };
	promptSha256: string;
	preparedAt: number;
	updatedAt: number;
	status: string;
	failureDetail?: string;
	failure?: string;
}

export interface MonitoringObservation {
	deployFollow?: {
		complete: boolean;
		records: readonly {
			repositoryKey: string;
			workspaceId: string;
			checkedAtEpochMs: number;
			maintenance?: Partial<
				Record<"root" | "web-ui" | "train", { state: string; headline: string; command: string } | null>
			>;
			candidate: string | null;
			missing: readonly string[] | null;
		}[];
	};
	outbound?: readonly ObservedOutbound[];
	observedAt: number;
	/** 本机持久实例 ID；读不到为 null。 */
	instanceId: string | null;
	/** workspaceId → 项目主仓路径，只用于生成可照抄的证据命令。 */
	projectPathByWorkspaceId: Readonly<Record<string, string>>;
	tasks: readonly ObservedTask[];
	deliveries: readonly ObservedDelivery[];
	executions: readonly ObservedCommandExecution[];
	pendingPublications: readonly ObservedPendingPublication[];
	expectedModels: readonly ObservedExpectedModelRegistration[];
	/** 这一拍没读到的范围：相关条目不会因为「没再看到」而被关闭。 */
	gaps: readonly ObservationGap[];
}

// 巡查只消费投影，不向进程交出访问看板的能力。
export interface PatrolCard {
	redacted?: boolean;
	assistantAt?: number;
	stopped?: boolean;
	workspaceId: string;
	taskId: string;
	createdAt: number;
	sessionId: string;
	turnOwner: ObservedTurnOwner;
	liveness: ObservedLiveness;
	column: string;
	background: number | null;
	progress?: string;
	assistant?: string;
	gitAhead: number | null;
	claims?: { sha: string; status: string }[];
}
