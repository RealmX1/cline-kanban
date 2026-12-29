// 程序规则：每条规则只看 MonitoringObservation，返回它此刻认为成立的发现。规则不保存状态、不做任何动作；
// 归并、关闭与计数由 reconcile-findings.ts 负责。
//
// 每条规则都写明来自哪次事故（代号；真实卡号的对应表留在本机，不进仓库）。阈值是初值，按成绩单调。
// 标题里不写会随时间变化的数字（持续了多久等），否则条目每一拍都在变；时刻放在 facts 里由读取方现算。

import {
	EXPLICIT_USER_WAIT_TURN_KINDS,
	MONITORING_NOTIFICATION_SOURCE,
	type MonitoringObservation,
	type ObservationScope,
	type ObservedCommandExecution,
	type ObservedDelivery,
	type ObservedSession,
	type ObservedTask,
} from "./observation";
import type {
	PendingItemCategory,
	PendingItemConfidence,
	PendingItemDecision,
	PendingItemEvidence,
	PendingItemWaitingOn,
} from "./pending-item";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const MONITORING_RULE_THRESHOLDS = {
	promptAcceptanceGraceMs: 3 * MINUTE_MS,
	/** 带着初始输入启动、轮到 agent，却连输入登记都没有、也没有任何活动：多半停在启动弹窗上。 */
	startupWithoutAnyActivityMs: 5 * MINUTE_MS,
	deliveryQueuedWhileTargetIdleMs: 15 * MINUTE_MS,
	/** 排队这么久、对方这段时间又没有任何有效活动：不依赖「系统认为它忙不忙」的另一份证据。 */
	deliveryQueuedWhileTargetSilentMs: 30 * MINUTE_MS,
	deliveryFailureLookbackMs: 24 * HOUR_MS,
	executionResultUndeliveredMs: 15 * MINUTE_MS,
	stoppedWithoutStatusMs: 10 * MINUTE_MS,
	sessionGoneWhileInProgressMs: 10 * MINUTE_MS,
	silentAgentTurnMs: 60 * MINUTE_MS,
	silentParkedAgentTurnMs: 120 * MINUTE_MS,
	/** 确认请求已经弹在网页上、没人点。 */
	publicationAwaitingWebConfirmationMs: 2 * MINUTE_MS,
	/** 候选已经准备好、一直没发布也没有确认请求（验证本来就要花时间，所以放宽）。 */
	publicationPreparedNotPublishedMs: 30 * MINUTE_MS,
} as const;

export type MonitoringRuleId =
	| "first_input_not_accepted"
	| "model_or_effort_mismatch"
	| "message_not_delivered"
	| "delivery_failure_later_confirmed"
	| "stopped_without_status"
	| "session_gone_while_in_progress"
	| "shown_running_but_idle"
	| "publication_pending"
	| "deploy_follow_blocked"
	| "main_dependency_blocked";

export interface RuleFinding {
	/** 报出这条发现的规则；监控对自己的检查也用同一个形状。 */
	ruleId: string;
	/** 同一件事的身份：相同就更新原条目。 */
	mergeKey: string;
	/** 同一次发生的身份：变了就是又发生了一次，累计次数。 */
	occurrenceKey: string;
	/** 为 true 时这件事只报一次：关闭之后不再因为同样的情况重开。 */
	reportOnlyOncePerMergeKey: boolean;
	headline: string;
	category: PendingItemCategory;
	confidence: PendingItemConfidence;
	/** 这件事关于哪张卡；关于监控自己时为 null。 */
	workspaceId: string | null;
	taskId: string | null;
	taskCreatedAt: number | null;
	conversationSessionId: string | null;
	earliestSignAt: number;
	/** 这一次发生的迹象时刻；省略时与 earliestSignAt 相同。再次发生时「晚发现多久」从它算起。 */
	occurrenceSignAt?: number;
	/** 依据的记录什么时候超出回看窗口（见 PendingItem.agesOutAt）；不受窗口限制的省略。 */
	agesOutAt?: number | null;
	evidence: PendingItemEvidence[];
	suggestedNextStep: string;
	suggestsNewTask: boolean;
	waitingOn: PendingItemWaitingOn | null;
	decision: PendingItemDecision | null;
	facts: Record<string, string | number | boolean | null>;
}

export interface MonitoringRule {
	id: MonitoringRuleId;
	/** 来自哪次事故的代号。 */
	originIncidentCode: string;
	/** 一句话说明这条规则盯的是什么。 */
	summary: string;
	/**
	 * items（默认）：发现的事出条目。
	 * count_only：只在成绩单上记「它会报多少」，不出条目——判据还没被证明够准的规则先这样跑。
	 */
	reporting?: "items" | "count_only";
	/** 这条规则依赖的观察范围：其中任何一个这一拍没读到，它名下的条目就不会被当作「问题消失」。 */
	requiredScopes: readonly ObservationScope[];
	coversMergeKey?: (observation: MonitoringObservation, mergeKey: string) => boolean;
	evaluate(observation: MonitoringObservation): RuleFinding[];
}

/** 证据命令要能照抄执行：带空格或特殊字符的值加引号。 */
function shellQuote(value: string): string {
	return /^[A-Za-z0-9_\-./:@=+,~]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** 条目可能在别的目录里被读到，所以证据命令都带上项目路径；读不到路径时省略（只能在项目目录里执行）。 */
function projectPathOption(observation: MonitoringObservation, workspaceId: string): string {
	const projectPath = observation.projectPathByWorkspaceId[workspaceId];
	return projectPath ? ` --project-path ${shellQuote(projectPath)}` : "";
}

function taskGetEvidence(observation: MonitoringObservation, task: ObservedTask): PendingItemEvidence {
	return {
		kind: "command",
		locator: `kanban task get --task-id ${shellQuote(task.taskId)}${projectPathOption(observation, task.workspaceId)}`,
		note: "看会话的 turnOwner、liveness、userTurnKind、exitCode",
	};
}

function commandExecutionEvidence(
	observation: MonitoringObservation,
	task: ObservedTask,
	executionId: string,
	note: string,
): PendingItemEvidence {
	return {
		kind: "command",
		locator: `kanban task command-execution inspect --task-id ${shellQuote(task.taskId)} --execution-id ${shellQuote(executionId)}${projectPathOption(observation, task.workspaceId)}`,
		note,
	};
}

/** 归并键里一张卡的身份：带创建时刻，同号卡删除重建后不会接着用旧卡的条目。 */
function taskMergeKey(task: ObservedTask): string {
	return `${task.workspaceId}:${task.taskId}@${task.taskCreatedAt}`;
}

function incidentHistoryEvidence(observation: MonitoringObservation, task: ObservedTask): PendingItemEvidence | null {
	const projectPath = observation.projectPathByWorkspaceId[task.workspaceId];
	if (!projectPath) {
		return null;
	}
	return {
		kind: "command",
		locator: `kanban task incident-history --task-id ${shellQuote(task.taskId)} --project-path ${shellQuote(projectPath)}`,
		note: "这张卡的异常退出与告警时间线",
	};
}

function compact<T>(values: readonly (T | null)[]): T[] {
	return values.filter((value): value is T => value !== null);
}

function baseFinding(
	task: ObservedTask,
): Pick<RuleFinding, "workspaceId" | "taskId" | "taskCreatedAt" | "conversationSessionId"> {
	return {
		workspaceId: task.workspaceId,
		taskId: task.taskId,
		taskCreatedAt: task.taskCreatedAt,
		conversationSessionId: task.session?.conversationSessionId ?? null,
	};
}

function isSessionProcessPresent(session: ObservedSession): boolean {
	return session.liveness === "starting" || session.liveness === "live" || session.liveness === "retrying";
}

function isSessionProcessGone(session: ObservedSession): boolean {
	return session.liveness === "exited" || session.liveness === "failed";
}

// ---------------------------------------------------------------------------------------------------------------------
// R1 首轮输入没被接受
// ---------------------------------------------------------------------------------------------------------------------

const firstInputNotAcceptedRule: MonitoringRule = {
	id: "first_input_not_accepted",
	originIncidentCode: "launch-blocked-while-shown-running",
	summary: "会话起来了，但第一条输入一直没被 agent 接受（被弹窗、错误参数或别的东西挡住）。",
	requiredScopes: ["tasks", "deliveries"],
	evaluate(observation) {
		const findings: RuleFinding[] = [];
		const now = observation.observedAt;
		for (const task of observation.tasks) {
			const session = task.session;
			if (!session || !isSessionProcessPresent(session) || session.startedAt === null) {
				continue;
			}
			// 只管「从来没有过任何被接受的输入或活动」的会话。续接起来等用户的会话本来就没有新输入；
			// 接受标记只记最近一次提交，对已经干过活的会话，它说的不是首轮。
			if (session.lastEffectiveActivityAt !== null || session.lastHandoffAt !== null) {
				continue;
			}
			const acceptance = session.acceptance;
			if (acceptance?.state === "accepted" || session.startupPrompt?.state === "accepted") {
				continue;
			}
			// 证据一：这次启动登记过首轮输入，到现在没有接受回执（或已经记为失败）。
			const startupPrompt = session.startupPrompt;
			const startupPromptStuck =
				startupPrompt !== null &&
				(startupPrompt.state === "failed" ||
					now - startupPrompt.registeredAt >= MONITORING_RULE_THRESHOLDS.promptAcceptanceGraceMs);
			// 证据二：没有启动登记，但这一代里有一次提交一直没被确认，而会话从没有过任何活动。
			const submissionPendingSinceAt =
				acceptance?.belongsToCurrentIncarnation && acceptance.pendingSinceAt !== null
					? acceptance.pendingSinceAt
					: null;
			const submissionStuck =
				submissionPendingSinceAt !== null &&
				now - submissionPendingSinceAt >= MONITORING_RULE_THRESHOLDS.promptAcceptanceGraceMs;
			// 证据三：前两样都没有，但这次启动一起来就轮到 agent——带着初始输入的启动才会这样，
			// 续接起来的会话一起来是等用户。有些启动路径要等终端就绪才登记首轮输入（并在那之后才粘贴），
			// 被信任确认或启动弹窗挡住时登记永远不会出现，只能靠「轮到它、却什么都没发生」认出来。
			const startedOnAgentTurnWithoutAnyTrace =
				startupPrompt === null &&
				submissionPendingSinceAt === null &&
				session.turnOwner === "agent" &&
				now - session.startedAt >= MONITORING_RULE_THRESHOLDS.startupWithoutAnyActivityMs;
			// 三样都没有：这是一次没有输入的启动（续接，或没有初始提示词），它在等人，不是卡住。
			if (!startupPromptStuck && !submissionStuck && !startedOnAgentTurnWithoutAnyTrace) {
				continue;
			}
			const sinceAt =
				startupPromptStuck && startupPrompt
					? startupPrompt.registeredAt
					: (submissionPendingSinceAt ?? session.startedAt);
			findings.push({
				...baseFinding(task),
				ruleId: "first_input_not_accepted",
				mergeKey: `first_input_not_accepted:${taskMergeKey(task)}`,
				occurrenceKey: session.incarnationId ?? `started:${session.startedAt}`,
				reportOnlyOncePerMergeKey: false,
				headline: "这张卡的会话已经起来，但第一条输入一直没有被 agent 接受",
				category: "inform",
				// 只凭「轮到它却没动静」时没有直接证据（也可能是它在很长的第一步里），把握低一档。
				confidence: startupPromptStuck || submissionStuck ? "likely" : "unsure",
				earliestSignAt: sinceAt,
				evidence: compact([taskGetEvidence(observation, task)]),
				suggestedNextStep: "打开这张卡的终端，看是不是停在启动弹窗、信任确认或报错上。",
				suggestsNewTask: false,
				waitingOn: null,
				decision: null,
				facts: {
					variant: startupPromptStuck
						? "startup_prompt_not_accepted"
						: submissionStuck
							? "submission_not_accepted"
							: "started_on_agent_turn_without_any_activity",
					sessionStartedAt: session.startedAt,
					startupPromptState: startupPrompt?.state ?? null,
					submissionPendingSinceAt,
					acceptanceState: acceptance?.state ?? null,
				},
			});
		}
		return findings;
	},
};

// ---------------------------------------------------------------------------------------------------------------------
// R2 模型或力度与请求的不一致
// ---------------------------------------------------------------------------------------------------------------------

function normalizeModelIdentifier(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/\[[^\]]*\]$/u, "");
}

/** 去掉不影响「是不是同一个模型」的部分：厂商前缀和末尾的发布日期。 */
function canonicalModelIdentifier(value: string): string {
	return normalizeModelIdentifier(value)
		.replace(/^claude-/u, "")
		.replace(/-\d{8}$/u, "");
}

/** 按阶段在几个模型之间切换的复合别名：实际跑的是其中任何一个家族都算一致。 */
const COMPOSITE_MODEL_ALIAS_FAMILIES: ReadonlyMap<string, readonly string[]> = new Map([
	["opusplan", ["opus", "sonnet"]],
]);

/**
 * 实际模型是否符合请求的模型。请求值可能是完整标识，也可能是只写了家族名的别名：
 * - 完整标识（带版本号）必须对得上，只允许差一个厂商前缀或末尾的发布日期。
 *   版本号多出一段是另一个模型（5 与 5-5），不能按前缀放过。
 * - 只写了家族名的别名：实际标识里有这个家族就算一致。
 */
export function doesObservedModelSatisfyRequestedModel(requested: string, observed: string): boolean {
	const canonicalRequested = canonicalModelIdentifier(requested);
	const canonicalObserved = canonicalModelIdentifier(observed);
	if (canonicalRequested === canonicalObserved) {
		return true;
	}
	const observedSegments = canonicalObserved.split("-");
	const compositeFamilies = COMPOSITE_MODEL_ALIAS_FAMILIES.get(canonicalRequested);
	if (compositeFamilies) {
		return compositeFamilies.some((family) => observedSegments.includes(family));
	}
	if (/\d/u.test(canonicalRequested)) {
		return false;
	}
	return observedSegments.includes(canonicalRequested);
}

function looksLikeFullModelIdentifier(value: string): boolean {
	return /\d/u.test(value);
}

const modelOrEffortMismatchRule: MonitoringRule = {
	id: "model_or_effort_mismatch",
	originIncidentCode: "dispatched-card-ran-on-unexpected-model",
	summary: "实际跑的模型、力度或 agent，和建卡时请求的（或创建方登记的约定）不一样。",
	requiredScopes: ["tasks", "expected_models", "creation_origins"],
	evaluate(observation) {
		const findings: RuleFinding[] = [];
		/** 没登记约定的创建方：每个创建方只出一条，指向它名下卡号最小的那张，其余的记个数。 */
		const unregisteredCreators = new Map<
			string,
			{ task: ObservedTask; observedModelId: string; sessionStartedAt: number; cardCount: number }
		>();
		// 约定登记这一拍没读到的项目：既不能说「不符」，也不能说「没登记」。
		const isExpectedModelRegistrationReadable = (workspaceId: string): boolean =>
			workspaceId in observation.projectPathByWorkspaceId &&
			!observation.gaps.some((gap) => gap.scope === "expected_models" && gap.workspaceId === workspaceId);
		const findRegistration = (creator: Extract<ObservedTask["creator"], { kind: "task" }>) =>
			observation.expectedModels.find(
				(candidate) =>
					candidate.creatorWorkspaceId === creator.workspaceId &&
					candidate.creatorTaskId === creator.taskId &&
					(creator.taskCreatedAt === null || candidate.creatorTaskCreatedAt === creator.taskCreatedAt),
			);
		for (const task of observation.tasks) {
			const session = task.session;
			if (!session || session.startedAt === null) {
				continue;
			}
			const occurrenceKey = session.incarnationId ?? `started:${session.startedAt}`;
			// 约定的 agent：只比建卡时明确没指定 agent 的卡（指定过的是创建方自己的选择；没有建卡记录的不知道）。
			if (
				task.creator.kind === "task" &&
				task.agentId !== null &&
				!task.handover &&
				task.agentExplicitlyRequested === false &&
				isExpectedModelRegistrationReadable(task.creator.workspaceId)
			) {
				const creator = task.creator;
				const expectedAgentIds = findRegistration(creator)?.expectedAgentIds ?? [];
				if (expectedAgentIds.length > 0 && !expectedAgentIds.includes(task.agentId)) {
					findings.push({
						...baseFinding(task),
						ruleId: "model_or_effort_mismatch",
						mergeKey: `model_or_effort_mismatch:agent:${taskMergeKey(task)}`,
						occurrenceKey: `${occurrenceKey}:${task.agentId}`,
						reportOnlyOncePerMergeKey: false,
						headline: `这张卡建卡时没指定 agent，实际用的是 ${task.agentId}，创建方约定的是 ${expectedAgentIds.join(" 或 ")}`,
						category: "inform",
						confidence: "certain",
						earliestSignAt: session.startedAt,
						evidence: compact([taskGetEvidence(observation, task)]),
						suggestedNextStep: "由创建方决定是否换成约定的 agent 重起；以后建卡时显式指定 agent。",
						suggestsNewTask: false,
						waitingOn: { party: "task_agent", workspaceId: creator.workspaceId, taskId: creator.taskId },
						decision: null,
						facts: {
							variant: "creator_expected_agent_mismatch",
							expectedAgents: expectedAgentIds.join(","),
							observedAgent: task.agentId,
							creatorWorkspaceId: creator.workspaceId,
							creatorTaskId: creator.taskId,
						},
					});
				}
			}
			if (session.observedModel.state === "observed") {
				const observedModelId = session.observedModel.modelId;
				const model = task.handover ? task.handover.modelId : task.requestedModel;
				if (model !== null) {
					if (!doesObservedModelSatisfyRequestedModel(model, observedModelId)) {
						findings.push({
							...baseFinding(task),
							ruleId: "model_or_effort_mismatch",
							mergeKey: `model_or_effort_mismatch:model:${taskMergeKey(task)}`,
							occurrenceKey: `${occurrenceKey}:${observedModelId}`,
							reportOnlyOncePerMergeKey: false,
							headline: `这张卡${task.handover ? "交接" : "建卡"}时指定的模型是 ${model}，实际跑的是 ${observedModelId}`,
							category: "inform",
							// 建卡记录没标明是显式请求，或者只能读卡片现在的值（可能被改过）：把握降一档。
							confidence:
								(task.handover || task.requestedModelSource === "creation_record") &&
								looksLikeFullModelIdentifier(model)
									? "certain"
									: "likely",
							earliestSignAt: session.startedAt,
							evidence: compact([taskGetEvidence(observation, task)]),
							suggestedNextStep: "由创建方决定是否换回指定的模型重起；已经做的工作是否保留也由创建方判断。",
							suggestsNewTask: false,
							waitingOn: null,
							decision: null,
							facts: {
								variant: "explicit_request_mismatch",
								requestedModel: model,
								requestedModelSource: task.handover ? "handover" : task.requestedModelSource,
								observedModel: observedModelId,
							},
						});
					}
				} else if (
					!task.handover &&
					task.creator.kind === "task" &&
					task.agentId !== null &&
					isExpectedModelRegistrationReadable(task.creator.workspaceId)
				) {
					const creator = task.creator;
					const expectedModel = findRegistration(creator)?.expectedModelByAgentId[task.agentId] ?? null;
					if (expectedModel !== null) {
						if (!doesObservedModelSatisfyRequestedModel(expectedModel, observedModelId)) {
							findings.push({
								...baseFinding(task),
								ruleId: "model_or_effort_mismatch",
								mergeKey: `model_or_effort_mismatch:model:${taskMergeKey(task)}`,
								occurrenceKey: `${occurrenceKey}:${observedModelId}`,
								reportOnlyOncePerMergeKey: false,
								headline: `这张卡建卡时没指定模型，实际跑的是 ${observedModelId}，创建方约定的是 ${expectedModel}`,
								category: "inform",
								confidence: "certain",
								earliestSignAt: session.startedAt,
								evidence: compact([taskGetEvidence(observation, task)]),
								suggestedNextStep: "由创建方决定是否换成约定的模型重起；以后建卡时显式指定模型。",
								suggestsNewTask: false,
								waitingOn: {
									party: "task_agent",
									workspaceId: creator.workspaceId,
									taskId: creator.taskId,
								},
								decision: null,
								facts: {
									variant: "creator_expectation_mismatch",
									expectedModel,
									observedModel: observedModelId,
									creatorWorkspaceId: creator.workspaceId,
									creatorTaskId: creator.taskId,
								},
							});
						}
					} else {
						// 创建方没登记约定：同一创建方只报一次，把握低。先收集，循环之后每个创建方出一条。
						const creatorKey = `${creator.workspaceId}:${creator.taskId}@${creator.taskCreatedAt ?? "unknown"}`;
						const collected = unregisteredCreators.get(creatorKey);
						if (!collected) {
							unregisteredCreators.set(creatorKey, {
								task,
								observedModelId,
								sessionStartedAt: session.startedAt,
								cardCount: 1,
							});
						} else {
							collected.cardCount += 1;
							if (task.taskId < collected.task.taskId) {
								collected.task = task;
								collected.observedModelId = observedModelId;
								collected.sessionStartedAt = session.startedAt;
							}
						}
					}
				}
			}
			if (
				task.requestedReasoningEffort !== null &&
				session.observedReasoningEffort.state === "observed" &&
				session.observedReasoningEffort.effort.trim().toLowerCase() !==
					task.requestedReasoningEffort.trim().toLowerCase()
			) {
				findings.push({
					...baseFinding(task),
					ruleId: "model_or_effort_mismatch",
					mergeKey: `model_or_effort_mismatch:effort:${taskMergeKey(task)}`,
					occurrenceKey: `${occurrenceKey}:${session.observedReasoningEffort.effort}`,
					reportOnlyOncePerMergeKey: false,
					headline: `这张卡建卡时指定的力度是 ${task.requestedReasoningEffort}，实际是 ${session.observedReasoningEffort.effort}`,
					category: "inform",
					confidence: "certain",
					earliestSignAt: session.startedAt,
					evidence: compact([taskGetEvidence(observation, task)]),
					suggestedNextStep: "由创建方决定是否按指定的力度重起。",
					suggestsNewTask: false,
					waitingOn: null,
					decision: null,
					facts: {
						variant: "explicit_effort_mismatch",
						requestedReasoningEffort: task.requestedReasoningEffort,
						observedReasoningEffort: session.observedReasoningEffort.effort,
					},
				});
			}
		}
		for (const [creatorKey, { task, observedModelId, sessionStartedAt, cardCount }] of unregisteredCreators) {
			if (task.creator.kind !== "task") {
				continue;
			}
			const creator = task.creator;
			findings.push({
				...baseFinding(task),
				ruleId: "model_or_effort_mismatch",
				mergeKey: `model_or_effort_mismatch:unregistered_creator:${creatorKey}`,
				occurrenceKey: "once",
				reportOnlyOncePerMergeKey: true,
				headline: `这张卡由另一个任务创建、建卡时没指定模型，实际跑的是 ${observedModelId}；创建方没有登记约定的模型，无法判断是否符合预期`,
				category: "inform",
				confidence: "unsure",
				earliestSignAt: sessionStartedAt,
				evidence: compact([taskGetEvidence(observation, task)]),
				suggestedNextStep: "创建方建卡时显式指定模型，或登记它名下的卡约定用什么模型。",
				suggestsNewTask: false,
				waitingOn: { party: "task_agent", workspaceId: creator.workspaceId, taskId: creator.taskId },
				decision: null,
				facts: {
					variant: "creator_expectation_unregistered",
					observedModel: observedModelId,
					creatorWorkspaceId: creator.workspaceId,
					creatorTaskId: creator.taskId,
					// 同一个创建方名下此刻有多少张这样的卡；条目只指向其中卡号最小的一张。
					cardsWithoutExpectationCount: cardCount,
				},
			});
		}
		return findings;
	},
};

// ---------------------------------------------------------------------------------------------------------------------
// R3 发给它的消息没进会话
// ---------------------------------------------------------------------------------------------------------------------

/** 后台执行的结果由执行记录那一路核对，不在消息账本这一路重复报。 */
export const OWNED_COMMAND_EXECUTION_RESULT_DELIVERY_SOURCE = "owned_command_execution_result";

/**
 * 发送方自己取消的，不算没送到。
 * 「被后来的投递取代」不在此列：终端的投递槽是所有来源共用的，取代它的可能是别人的消息，发送方并不知情。
 */
const DELIVERY_FAILURE_REASONS_BY_SENDER_CHOICE: ReadonlySet<string> = new Set(["cancelled_before_delivery"]);

/**
 * 这次失败能不能说「确定没到」。只问看板自己的判断，规则不按失败原因重判一遍：
 * 失败原因里有保留下来的旧代码（字面意思已经不成立），哪些失败可能其实已经写出也只有看板的投递层知道。
 */
function isDeliveryProvenNotWritten(delivery: ObservedDelivery): boolean {
	return !delivery.possiblyDelivered;
}

/** 这条消息算不算已经送达：终态是送达，或者终态仍写着失败、但账本里有对方原生接受的证据。 */
function isEffectivelyDelivered(delivery: ObservedDelivery): boolean {
	return (
		delivery.status === "delivered_and_submit_confirmed" ||
		delivery.status === "delivered_queued_behind_active_agent_turn" ||
		delivery.nativelyAccepted
	);
}

function messageStatusEvidence(
	observation: MonitoringObservation,
	delivery: ObservedDelivery,
): PendingItemEvidence | null {
	const projectPath = observation.projectPathByWorkspaceId[delivery.workspaceId];
	if (!projectPath) {
		return null;
	}
	return {
		kind: "command",
		locator: `kanban task message-status --task-id ${shellQuote(delivery.targetTaskId)} --idempotency-key ${shellQuote(delivery.idempotencyKey)} --project-path ${shellQuote(projectPath)}`,
		note: "这条消息的送达终态与失败原因",
	};
}

function isTargetIdleForProgrammaticDelivery(session: ObservedSession): boolean {
	return (
		session.liveness === "live" &&
		session.turnOwner === "user" &&
		!EXPLICIT_USER_WAIT_TURN_KINDS.has(session.userTurnKind)
	);
}

/** 同一来源发给同一张卡同一个会话的消息：一组算一件事。 */
interface DeliveryGroup {
	groupKey: string;
	task: ObservedTask;
	source: string;
	targetConversationSessionId: string;
	/** 没有解决的失败，最早的在前。 */
	unresolvedFailures: ObservedDelivery[];
	/** 还在排队等对方空闲的，最早的在前。 */
	waiting: ObservedDelivery[];
	/** 第一条未解决的失败之后，这一组里送达了多少条别的消息。 */
	otherMessagesDeliveredSinceFirstFailureCount: number;
}

/**
 * 把程序化消息按「来源 × 目标卡 × 目标会话」分组，找出每组里没有解决的失败和还在排队的。
 *
 * 一条失败的消息只有在「同一条消息」后来送进了同一个会话时才算解决：同一个 key，或正文摘要相同
 * （发送方换 key 重发）。同一来源后来送达了别的消息不算——先发的那条仍然没到；
 * 送进了同一张卡的另一个会话也不算。
 */
function collectDeliveryGroups(observation: MonitoringObservation): DeliveryGroup[] {
	const now = observation.observedAt;
	const taskByKey = new Map(observation.tasks.map((task) => [`${task.workspaceId}:${task.taskId}`, task]));
	const deliveriesByGroupKey = new Map<string, ObservedDelivery[]>();
	const deliveredByTargetKey = new Map<string, ObservedDelivery[]>();
	const targetKeyOf = (delivery: ObservedDelivery): string =>
		`${delivery.workspaceId}:${delivery.targetTaskId}:${delivery.targetConversationSessionId}`;
	for (const delivery of observation.deliveries) {
		if (delivery.source === OWNED_COMMAND_EXECUTION_RESULT_DELIVERY_SOURCE) {
			continue;
		}
		const groupKey = `${targetKeyOf(delivery)}:${delivery.source}`;
		const group = deliveriesByGroupKey.get(groupKey);
		if (group) {
			group.push(delivery);
		} else {
			deliveriesByGroupKey.set(groupKey, [delivery]);
		}
		if (isEffectivelyDelivered(delivery)) {
			const delivered = deliveredByTargetKey.get(targetKeyOf(delivery));
			if (delivered) {
				delivered.push(delivery);
			} else {
				deliveredByTargetKey.set(targetKeyOf(delivery), [delivery]);
			}
		}
	}

	const groups: DeliveryGroup[] = [];
	for (const group of deliveriesByGroupKey.values()) {
		const first = group[0];
		if (!first) {
			continue;
		}
		const task = taskByKey.get(`${first.workspaceId}:${first.targetTaskId}`);
		if (!task) {
			// 对方已经不在途（结案、删除或在别的列）：没送到也不再有人在等。
			continue;
		}
		const ordered = [...group].sort((left, right) => left.createdAt - right.createdAt);
		const deliveredToSameTarget = deliveredByTargetKey.get(targetKeyOf(first)) ?? [];
		const unresolvedFailures = ordered.filter(
			(delivery) =>
				delivery.status === "delivery_failed" &&
				!delivery.nativelyAccepted &&
				// 创建方离线，摘要按约定退回监控等待。结果不明和其他投递故障仍须记账。
				!(
					delivery.source === MONITORING_NOTIFICATION_SOURCE &&
					delivery.failureReason === "session_ended_before_delivery" &&
					isDeliveryProvenNotWritten(delivery) &&
					!delivery.possiblyHeldInRecipientInbox
				) &&
				!(
					delivery.failureReason !== null && DELIVERY_FAILURE_REASONS_BY_SENDER_CHOICE.has(delivery.failureReason)
				) &&
				now - delivery.statusUpdatedAt <= MONITORING_RULE_THRESHOLDS.deliveryFailureLookbackMs &&
				!deliveredToSameTarget.some(
					(later) =>
						later.createdAt >= delivery.createdAt &&
						(later.idempotencyKey === delivery.idempotencyKey ||
							(delivery.contentDigest !== null && later.contentDigest === delivery.contentDigest)),
				),
		);
		const firstFailure = unresolvedFailures[0];
		groups.push({
			groupKey: `${first.workspaceId}:${first.targetTaskId}@${task.taskCreatedAt}:${first.targetConversationSessionId}:${first.source}`,
			task,
			source: first.source,
			targetConversationSessionId: first.targetConversationSessionId,
			unresolvedFailures,
			waiting: ordered.filter((delivery) => delivery.status === "waiting_for_agent_idle"),
			otherMessagesDeliveredSinceFirstFailureCount: firstFailure
				? ordered.filter((later) => isEffectivelyDelivered(later) && later.createdAt > firstFailure.createdAt)
						.length
				: 0,
		});
	}
	return groups;
}

// 发端留账已经按对端回执判过一次，unknown 不能推断未写入。不要联网补查投递队列。
function outboundFailures(o: MonitoringObservation): RuleFinding[] {
	const groups = new Map<string, NonNullable<MonitoringObservation["outbound"]>[number][]>();
	for (const row of o.outbound ?? []) {
		if (row.failure === "cancelled_before_delivery") continue;
		const key = JSON.stringify([
			row.sender?.workspaceId,
			row.sender?.taskId,
			row.sender?.createdAt,
			row.sender ? null : (row.actorHash ?? row.id),
			row.instanceId,
			row.workspaceId,
			row.taskId,
			row.expectedCreatedAt,
			row.attemptId,
			row.promptSha256,
		]);
		const entries = groups.get(key) ?? [];
		entries.push(row);
		groups.set(key, entries);
	}
	const result: RuleFinding[] = [];
	for (const [key, entries] of groups) {
		const sorted = entries.sort((a, b) => a.preparedAt - b.preparedAt);
		const lastDelivered = sorted.reduce(
			(i, e, n) => (["delivered", "queued", "native_accepted"].includes(e.status) ? n : i),
			-1,
		);
		const failures = sorted
			.slice(lastDelivered + 1)
			.filter(
				(e) =>
					(e.status === "failed" || e.status === "unknown") &&
					o.observedAt - e.updatedAt <= MONITORING_RULE_THRESHOLDS.deliveryFailureLookbackMs,
			);
		const last = failures.at(-1);
		if (!last) continue;
		const task = o.tasks.find(
			(t) =>
				t.workspaceId === last.sender?.workspaceId &&
				t.taskId === last.sender.taskId &&
				t.taskCreatedAt === last.sender.createdAt,
		);
		const certain = failures.every((e) => e.status === "failed");
		result.push({
			...(task
				? baseFinding(task)
				: {
						workspaceId: last.sender?.workspaceId ?? null,
						taskId: last.sender?.taskId ?? null,
						taskCreatedAt: last.sender?.createdAt ?? null,
						conversationSessionId: null,
					}),
			ruleId: "message_not_delivered",
			mergeKey: `message_not_delivered:outbound:${key}`,
			occurrenceKey: last.id,
			reportOnlyOncePerMergeKey: false,
			headline: `发往 ${last.instanceId} 的 ${last.taskId} 的跨设备消息${certain ? "没有送达" : "结果未知，请勿重发"}`,
			category: "inform",
			confidence: certain ? "certain" : "unsure",
			earliestSignAt: failures[0]?.updatedAt ?? last.updatedAt,
			occurrenceSignAt: last.updatedAt,
			agesOutAt: last.updatedAt + MONITORING_RULE_THRESHOLDS.deliveryFailureLookbackMs,
			evidence: task
				? compact([taskGetEvidence(o, task)])
				: [
						{
							kind: "command",
							locator: "kanban monitoring items list --rule message_not_delivered --verbose",
							note: "核对发件记录编号和目标设备",
						},
					],
			suggestedNextStep: certain
				? (last.failureDetail ?? "请核实对端状态，由发送方决定如何处理。")
				: "先核实对端会话，不要直接重发。",
			suggestsNewTask: false,
			waitingOn: null,
			decision: null,
			facts: {
				variant: "outbound",
				deliveryOutcome: certain ? "not_delivered" : "unknown",
				unresolvedFailureCount: failures.length,
				record: last.id,
			},
		});
	}
	return result;
}

const messageNotDeliveredRule: MonitoringRule = {
	id: "message_not_delivered",
	originIncidentCode: "programmatic-messages-silently-undelivered",
	summary: "程序化消息或后台执行的结果没有进对方会话，而发送方和人都没被告知。",
	requiredScopes: ["tasks", "deliveries", "executions"],
	evaluate(observation) {
		const findings: RuleFinding[] = [];
		const now = observation.observedAt;
		const taskByKey = new Map(observation.tasks.map((task) => [`${task.workspaceId}:${task.taskId}`, task]));

		findings.push(...outboundFailures(observation));
		for (const group of collectDeliveryGroups(observation)) {
			const { task, source } = group;
			const subject = {
				...baseFinding(task),
				conversationSessionId: group.targetConversationSessionId,
			};
			const targetIsObservedSession = task.session?.conversationSessionId === group.targetConversationSessionId;

			const firstFailure = group.unresolvedFailures[0];
			const lastFailure = group.unresolvedFailures[group.unresolvedFailures.length - 1];
			if (firstFailure && lastFailure) {
				// 一组里可以混着几种失败。整条结论按「最需要小心的那一种」定，不只看最新一条：
				// 只要有一条可能已经写出，就不能建议重发；只要有一条可能被对方收件箱暂扣，就写明请勿重发。
				const possiblyDeliveredFailures = group.unresolvedFailures.filter(
					(delivery) => !isDeliveryProvenNotWritten(delivery),
				);
				const possiblyHeldFailures = possiblyDeliveredFailures.filter(
					(delivery) => delivery.possiblyHeldInRecipientInbox,
				);
				const allProvenNotWritten = possiblyDeliveredFailures.length === 0;
				const possiblyHeld = possiblyHeldFailures.length > 0;
				const inputBoxBlocked = lastFailure.inputBoxBlocker !== undefined;
				const blockedByDraft = lastFailure.inputBoxBlocker === "draft";
				const inputBoxNote = lastFailure.failureDetail ?? "当时无法安全写入终端输入框。";
				// 证据带上最新的一条；结论是按另一条定的时，把那一条也带上，免得结论和证据对不上。
				const decisiveFailure = possiblyHeldFailures.at(-1) ?? possiblyDeliveredFailures.at(-1) ?? lastFailure;
				const uncertainInputNote =
					inputBoxBlocked && !blockedByDraft ? "另请核对终端界面和输入框，不要覆盖输入。" : "";
				const draftNote = "它的输入框里有没发出的字，系统不会覆盖，需要有人打开这张卡把字发出去或清掉。";
				findings.push({
					...subject,
					ruleId: "message_not_delivered",
					mergeKey: `message_not_delivered:message:${group.groupKey}`,
					// 以最新的那条失败为准：又有一条没送到就是又发生了一次。
					// 用最早那条的话，它被判成误报之后，同一来源后面的失败都会被当成同一次而不再报。
					occurrenceKey: lastFailure.idempotencyKey,
					reportOnlyOncePerMergeKey: false,
					headline: possiblyHeld
						? `「${source}」发给这张卡的消息结果未知：可能被对方的收件箱暂扣着，请勿重发`
						: !allProvenNotWritten
							? `「${source}」发给这张卡的消息没有得到送达确认，可能已经到了，也可能没到`
							: blockedByDraft
								? `「${source}」发给这张卡的消息进不去：它的输入框里有没发出的字，系统不会覆盖`
								: `「${source}」发给这张卡的消息没有进会话${inputBoxBlocked ? `。${inputBoxNote}` : ""}`,
					// 历史争用码本身不能证明框里有人留下的草稿。
					category: "inform",
					confidence: allProvenNotWritten ? "certain" : "unsure",
					earliestSignAt: firstFailure.statusUpdatedAt,
					occurrenceSignAt: lastFailure.statusUpdatedAt,
					// 失败记录超出回看窗口之后监控就看不到它了：那时按「过期」关闭，不写成情况消失。
					agesOutAt: lastFailure.statusUpdatedAt + MONITORING_RULE_THRESHOLDS.deliveryFailureLookbackMs,
					evidence: compact([
						messageStatusEvidence(observation, lastFailure),
						decisiveFailure === lastFailure ? null : messageStatusEvidence(observation, decisiveFailure),
						taskGetEvidence(observation, task),
					]),
					suggestedNextStep: possiblyHeld
						? `不要重发。等对方放行，或读对方会话确认到没到。${blockedByDraft ? `另外，${draftNote}` : uncertainInputNote}`
						: !allProvenNotWritten
							? `先读对方会话确认到没到，不要直接重发，以免重复。${blockedByDraft ? `另外，${draftNote}` : uncertainInputNote}`
							: blockedByDraft
								? "需要有人打开这张卡，把输入框里的字发出去或清掉（监控不会覆盖它）；之后由发送方决定是否重发。"
								: inputBoxBlocked
									? "先检查终端界面和输入框，无法确认有没有草稿。不要清空或覆盖输入，再由发送方决定是否重发。"
									: "告诉发送方这条没到；发送方仍需要的话换一个 key 再发一次。",
					suggestsNewTask: false,
					waitingOn: blockedByDraft ? { party: "user", workspaceId: null, taskId: null } : null,
					decision: null,
					facts: {
						variant: possiblyHeld
							? "possibly_held_in_recipient_inbox"
							: !allProvenNotWritten
								? "delivery_unconfirmed"
								: blockedByDraft
									? "blocked_by_unsent_draft"
									: "proven_not_written",
						source,
						targetIsMainSession: targetIsObservedSession,
						unresolvedFailureCount: group.unresolvedFailures.length,
						possiblyDeliveredFailureCount: possiblyDeliveredFailures.length,
						possiblyHeldFailureCount: possiblyHeldFailures.length,
						latestFailureBlockedByUnsentDraft: blockedByDraft,
						// 同一来源在这之后送达了别的消息：发送方可能已经换了说法重发，由它判断这条还要不要。
						otherMessagesDeliveredSinceCount: group.otherMessagesDeliveredSinceFirstFailureCount,
						firstFailureAt: firstFailure.statusUpdatedAt,
						lastFailureAt: lastFailure.statusUpdatedAt,
						// 给人看的原因以看板写下的说明为准；机器码里有保留的旧代码，字面意思不一定还成立。
						lastFailureDetail: lastFailure.failureDetail,
						lastFailureReason: lastFailure.failureReason,
						lastFailureIdempotencyKey: lastFailure.idempotencyKey,
						decisiveFailureIdempotencyKey: decisiveFailure.idempotencyKey,
						decisiveFailureDetail: decisiveFailure.failureDetail,
					},
				});
			}

			// 还在排队等对方空闲，而对方的会话状态显示它早就空着，或者已经不在了：两份证据互相矛盾。
			// 与上面的失败分开出条目：同一来源先前有一条失败，不应该遮住后面一条卡在排队的。
			// 只对监控读得到状态的那个会话（主会话）判断；发给侧会话的排队消息要等它到期失败才报。
			const session = task.session;
			if (!session || !targetIsObservedSession) {
				continue;
			}
			const oldestWaiting = group.waiting.find(
				(delivery) => now - delivery.createdAt >= MONITORING_RULE_THRESHOLDS.deliveryQueuedWhileTargetIdleMs,
			);
			if (!oldestWaiting) {
				continue;
			}
			const targetGone = isSessionProcessGone(session);
			const targetIdleSinceAt = session.lastHandoffAt ?? session.summaryUpdatedAt;
			const targetIdleLongEnough =
				!session.holdsQueuedMessagesAfterFailure &&
				isTargetIdleForProgrammaticDelivery(session) &&
				now - targetIdleSinceAt >= MONITORING_RULE_THRESHOLDS.deliveryQueuedWhileTargetIdleMs;
			// 另一份证据，不依赖「系统认为它忙不忙」（队列用的就是那个判断，它错了规则不能跟着错）：
			// 消息排了很久，而对方从入队起一直没有任何有效活动，也没有在等自己派出的后台执行或等人回答。
			const targetSilentWhileQueued =
				!targetGone &&
				!targetIdleLongEnough &&
				!session.holdsQueuedMessagesAfterFailure &&
				session.parkedOnExecutionIds === null &&
				!EXPLICIT_USER_WAIT_TURN_KINDS.has(session.userTurnKind) &&
				now - oldestWaiting.createdAt >= MONITORING_RULE_THRESHOLDS.deliveryQueuedWhileTargetSilentMs &&
				(session.lastEffectiveActivityAt ?? Number.NEGATIVE_INFINITY) < oldestWaiting.createdAt;
			if (!targetGone && !targetIdleLongEnough && !targetSilentWhileQueued) {
				continue;
			}
			findings.push({
				...subject,
				ruleId: "message_not_delivered",
				mergeKey: `message_not_delivered:queued:${group.groupKey}`,
				occurrenceKey: oldestWaiting.idempotencyKey,
				reportOnlyOncePerMergeKey: false,
				headline: targetGone
					? `「${source}」发给这张卡的消息还在排队，但它的会话已经不在了`
					: targetSilentWhileQueued
						? `「${source}」发给这张卡的消息排了很久，这期间它没有任何活动`
						: `「${source}」发给这张卡的消息一直在排队等它空闲，但它看起来早就空着`,
				category: "inform",
				// 看起来空着却没投，可能有正当原因（交接中、恢复守卫、单飞槽被占），所以只到「不确定」。
				confidence: targetGone ? "likely" : "unsure",
				earliestSignAt: Math.max(
					oldestWaiting.createdAt,
					targetGone ? (session.endedSinceAt ?? session.summaryUpdatedAt) : targetIdleSinceAt,
				),
				evidence: compact([messageStatusEvidence(observation, oldestWaiting), taskGetEvidence(observation, task)]),
				suggestedNextStep: targetGone
					? "告诉发送方对方会话已退出；需要的话先续接对方会话。"
					: "告诉发送方这条消息卡在排队；系统没把对方认成空闲的原因需要另行排查。",
				suggestsNewTask: !targetGone,
				waitingOn: null,
				decision: null,
				facts: {
					variant: targetGone
						? "queued_but_target_session_gone"
						: targetSilentWhileQueued
							? "queued_while_target_silent"
							: "queued_while_target_looks_idle",
					source,
					queuedSinceAt: oldestWaiting.createdAt,
					targetIdleSinceAt: targetGone ? null : targetIdleSinceAt,
					waitingIdempotencyKey: oldestWaiting.idempotencyKey,
				},
			});
		}

		// 后台执行的结果已经产生，却没有确认交回原会话。每个执行的结果各自交回，所以各看各的。
		const executionsByTask = new Map<string, ObservedCommandExecution[]>();
		for (const execution of observation.executions) {
			const key = `${execution.workspaceId}:${execution.taskId}`;
			const list = executionsByTask.get(key);
			if (list) {
				list.push(execution);
			} else {
				executionsByTask.set(key, [execution]);
			}
		}
		for (const [taskKey, executions] of executionsByTask) {
			const task = taskByKey.get(taskKey);
			if (!task) {
				continue;
			}
			// 会话声称在等的执行「全都」已有结果时，归「显示在跑其实没动」那条规则，这里不重复报。
			// 只要还有一个没结束，已经结束的那些照样要各自交回，不能因为会话还在等别的就不看。
			const parkedOnExecutionIds = task.session?.parkedOnExecutionIds ?? [];
			// 那条规则只看「还活着、轮到 agent」的会话；别的状态下它不报，这里就不能让给它。
			const allParkedOnExecutionsFinished =
				task.session?.liveness === "live" &&
				task.session.turnOwner === "agent" &&
				parkedOnExecutionIds.length > 0 &&
				parkedOnExecutionIds.every(
					(executionId) =>
						executions.find((execution) => execution.executionId === executionId)?.finished === true,
				);
			const coveredByShownRunningRule = new Set(allParkedOnExecutionsFinished ? parkedOnExecutionIds : []);
			const undelivered = executions
				.filter(
					(execution) =>
						execution.finished &&
						!execution.cancelled &&
						execution.finishedAt !== null &&
						(execution.resultDelivery === "submission_unknown" ||
							execution.resultDelivery === "known_not_submitted") &&
						!coveredByShownRunningRule.has(execution.executionId) &&
						now - execution.finishedAt >= MONITORING_RULE_THRESHOLDS.executionResultUndeliveredMs &&
						now - execution.finishedAt <= MONITORING_RULE_THRESHOLDS.deliveryFailureLookbackMs,
				)
				.sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0));
			const oldest = undelivered[0];
			const newest = undelivered[undelivered.length - 1];
			if (!oldest || !newest || oldest.finishedAt === null || newest.finishedAt === null) {
				continue;
			}
			const allKnownNotSubmitted = undelivered.every(
				(execution) => execution.resultDelivery === "known_not_submitted",
			);
			findings.push({
				...baseFinding(task),
				ruleId: "message_not_delivered",
				mergeKey: `message_not_delivered:execution_result:${taskMergeKey(task)}`,
				occurrenceKey: newest.executionId,
				reportOnlyOncePerMergeKey: false,
				headline: allKnownNotSubmitted
					? "这张卡名下的后台执行已经有结果，但结果没有交回它的会话"
					: "这张卡名下的后台执行已经有结果，但结果有没有交回它的会话没有得到确认",
				category: "inform",
				confidence: allKnownNotSubmitted ? "certain" : "unsure",
				earliestSignAt: oldest.finishedAt,
				occurrenceSignAt: newest.finishedAt,
				agesOutAt: newest.finishedAt + MONITORING_RULE_THRESHOLDS.deliveryFailureLookbackMs,
				evidence: compact([
					commandExecutionEvidence(observation, task, newest.executionId, "这次执行的结果与交回状态"),
					taskGetEvidence(observation, task),
				]),
				suggestedNextStep: "读这张卡的会话确认它有没有看到结果；没看到的话把执行结果的位置告诉它。",
				suggestsNewTask: false,
				waitingOn: null,
				decision: null,
				facts: {
					variant: allKnownNotSubmitted ? "execution_result_not_submitted" : "execution_result_delivery_unknown",
					undeliveredExecutionCount: undelivered.length,
					oldestResultAt: oldest.finishedAt,
					newestResultAt: newest.finishedAt,
					newestExecutionId: newest.executionId,
				},
			});
		}
		return findings;
	},
};

/**
 * 只计数：账本里终态写着失败、后来却补到了对方原生接受证据的消息（含被迟到确认改判成送达的）。
 * 这类消息其实到了，不出条目；数出来是为了看程序消息投递修得怎么样——修好之后这个数应该不再涨。
 */
const deliveryFailureLaterConfirmedRule: MonitoringRule = {
	id: "delivery_failure_later_confirmed",
	reporting: "count_only",
	originIncidentCode: "programmatic-messages-silently-undelivered",
	summary: "程序化消息的终态写着失败，后来补到了对方原生接受的证据：消息其实到了，只计数不出条目。",
	requiredScopes: ["deliveries"],
	evaluate(observation) {
		return observation.deliveries
			.filter(
				(delivery) =>
					delivery.lateConfirmed || (delivery.status === "delivery_failed" && delivery.nativelyAccepted),
			)
			.map((delivery) => ({
				ruleId: "delivery_failure_later_confirmed",
				mergeKey: `delivery_failure_later_confirmed:${delivery.workspaceId}:${delivery.targetTaskId}:${delivery.targetConversationSessionId}`,
				occurrenceKey: delivery.idempotencyKey,
				reportOnlyOncePerMergeKey: false,
				headline: `「${delivery.source}」的一条消息终态写着失败，后来补到了对方接受的证据`,
				category: "inform" as const,
				confidence: "certain" as const,
				workspaceId: delivery.workspaceId,
				taskId: delivery.targetTaskId,
				taskCreatedAt: null,
				conversationSessionId: delivery.targetConversationSessionId,
				earliestSignAt: delivery.statusUpdatedAt,
				evidence: compact([messageStatusEvidence(observation, delivery)]),
				suggestedNextStep: "不需要处理。",
				suggestsNewTask: false,
				waitingOn: null,
				decision: null,
				facts: {
					variant: delivery.lateConfirmed ? "late_confirmed" : "failed_terminal_state_with_native_acceptance",
					createdByTask: false,
				},
			}));
	},
};

// ---------------------------------------------------------------------------------------------------------------------
// R4 停下来没说明状态
// ---------------------------------------------------------------------------------------------------------------------

const stoppedWithoutStatusRule: MonitoringRule = {
	id: "stopped_without_status",
	// 只计数：agent 用普通文字说明状态或提问的回合，程序从 Progress 记录上看不出来，这条判据会命中大多数
	// 正在和人来回讨论的卡。先在成绩单上记它会报多少，再决定要不要让它出条目。
	reporting: "count_only",
	originIncidentCode: "turn-ended-without-stated-status",
	summary: "agent 把回合交还了，却没有说明做到哪一步：最后一条进展还停在「进行中」，或者根本没有进展记录。",
	requiredScopes: ["tasks", "creation_origins"],
	evaluate(observation) {
		const findings: RuleFinding[] = [];
		const now = observation.observedAt;
		for (const task of observation.tasks) {
			const session = task.session;
			// 会话已经不在的、以报错或中断结束的，归「会话断了」那条规则，两条不重复报。
			if (
				!session ||
				session.liveness !== "live" ||
				session.turnOwner !== "user" ||
				isSessionInterruptedMidWork(session)
			) {
				continue;
			}
			// 以提问、计划审阅、权限请求或要输入结束的回合，已经说明了它在等什么。
			if (EXPLICIT_USER_WAIT_TURN_KINDS.has(session.userTurnKind)) {
				continue;
			}
			const handoffAt = session.lastHandoffAt ?? session.summaryUpdatedAt;
			if (now - handoffAt < MONITORING_RULE_THRESHOLDS.stoppedWithoutStatusMs) {
				continue;
			}
			let latestEntry: (typeof session.progressEntries)[number] | null = null;
			for (const entry of session.progressEntries) {
				if (latestEntry === null || entry.recordedAt > latestEntry.recordedAt) {
					latestEntry = entry;
				}
			}
			const variant =
				latestEntry === null
					? "no_progress_recorded"
					: latestEntry.outcome === "in_progress" || latestEntry.outcome === "outcome_unknown"
						? "latest_progress_still_in_progress"
						: null;
			if (variant === null) {
				continue;
			}
			findings.push({
				...baseFinding(task),
				ruleId: "stopped_without_status",
				mergeKey: `stopped_without_status:${taskMergeKey(task)}`,
				occurrenceKey: `handoff:${handoffAt}`,
				reportOnlyOncePerMergeKey: false,
				headline:
					variant === "no_progress_recorded"
						? "这张卡的 agent 已经停下，但从没记录过进展，看不出做到哪一步"
						: "这张卡的 agent 已经停下，但最后一条进展还写着「进行中」，没有说明是做完了、卡住了还是在等谁",
				category: "inform",
				confidence: "unsure",
				earliestSignAt: handoffAt,
				evidence: compact([taskGetEvidence(observation, task)]),
				suggestedNextStep: "请这张卡的 agent 用一句话说明现在的状态：做完了、卡住了，还是在等谁。",
				suggestsNewTask: false,
				waitingOn: { party: "task_agent", workspaceId: task.workspaceId, taskId: task.taskId },
				decision: null,
				facts: {
					variant,
					handoffAt,
					userTurnKind: session.userTurnKind,
					column: task.column,
					createdByTask: task.creator.kind === "task",
					latestProgressRecordedAt: latestEntry?.recordedAt ?? null,
				},
			});
		}
		return findings;
	},
};

// ---------------------------------------------------------------------------------------------------------------------
// R5 会话不在了，卡还在进行中
// ---------------------------------------------------------------------------------------------------------------------

/**
 * 会话是不是「干到一半断的」：被中断、报错、崩溃退出或启动失败。
 * 进程一退出，回合就归用户——退出之后读不到「当时轮到谁」，只能看它是怎么结束的。
 * 与看板自己的同名判据（isSessionInterruptedMidWork）保持一致。
 */
function isSessionInterruptedMidWork(session: ObservedSession): boolean {
	return (
		session.liveness === "failed" ||
		session.liveness === "interrupted" ||
		session.userTurnKind === "error" ||
		session.userTurnKind === "interrupted"
	);
}

const sessionGoneWhileInProgressRule: MonitoringRule = {
	id: "session_gone_while_in_progress",
	originIncidentCode: "session-ended-while-card-shown-in-progress",
	summary: "会话干到一半断了，或退出后卡还显示进行中且仍有人等它。正常空闲回收只核对未达消息。",
	requiredScopes: ["tasks", "deliveries", "creation_origins"],
	evaluate(observation) {
		const findings: RuleFinding[] = [];
		const now = observation.observedAt;
		const deliveryGroups = collectDeliveryGroups(observation);
		for (const task of observation.tasks) {
			const session = task.session;
			if (!session) {
				continue;
			}
			// 系统已经排定了自动恢复：等它的结果，恢复不成自然会再落到这里。
			if (session.automaticRecoveryPending) {
				continue;
			}
			const processGone = isSessionProcessGone(session) || session.liveness === "interrupted";
			const interruptedMidWork = isSessionInterruptedMidWork(session);
			if (!interruptedMidWork && !(processGone && task.column === "in_progress")) {
				// 正常交棒后退出、卡也已经不在进行中列：没有东西需要报。
				continue;
			}
			// 用户显式停掉的会话是用户的决定，不是问题。
			if (session.explicitlyStopped === true) {
				continue;
			}
			// 不用上一次交棒的时刻：崩溃和中断不更新它，会话干了几小时才断的话，它还停在几小时前。
			const sinceAt = session.reclaimedAt ?? session.endedSinceAt ?? session.summaryUpdatedAt;
			if (now - sinceAt < MONITORING_RULE_THRESHOLDS.sessionGoneWhileInProgressMs) {
				continue;
			}
			const createdByTask = task.creator.kind === "task";
			let variant:
				| "ended_in_error"
				| "interrupted"
				| "reclaimed_while_waiting_for_user"
				| "exited_while_waiting_for_user";
			if (interruptedMidWork) {
				const endedInError = session.liveness === "failed" || session.userTurnKind === "error";
				variant = endedInError ? "ended_in_error" : "interrupted";
				// 被中断可能是用户自己按的：只对派出来的活报。报错、崩溃、启动失败对所有在途卡都报。
				if (variant === "interrupted" && !createdByTask) {
					continue;
				}
			} else {
				// 确认正常空闲回收后，建卡关系不能证明仍有人在等。监控自己的摘要也不能成为报警依据。
				// 「没送进去」与消息规则用同一个口径：发送方取消的、后来重发成功的、发给别的会话的都不算。
				const hasUndeliveredMessage = deliveryGroups.some(
					(group) =>
						group.task === task &&
						group.source !== MONITORING_NOTIFICATION_SOURCE &&
						group.targetConversationSessionId === session.conversationSessionId &&
						(group.waiting.length > 0 ||
							group.unresolvedFailures.some((delivery) => delivery.statusUpdatedAt >= sinceAt)),
				);
				if (!hasUndeliveredMessage && (!createdByTask || session.reclaimedAfterIdle)) {
					continue;
				}
				variant =
					session.reclaimedAt !== null ? "reclaimed_while_waiting_for_user" : "exited_while_waiting_for_user";
			}
			const headline =
				variant === "ended_in_error"
					? processGone
						? "这张卡的会话出错退出了，活停在半路"
						: "这张卡的会话还在，但上一回合以报错结束，活停在半路"
					: variant === "interrupted"
						? "这张卡的会话被中断了，活停在半路"
						: variant === "reclaimed_while_waiting_for_user"
							? "这张卡的会话空闲后被回收了，卡还显示进行中；它停在等用户的一步"
							: "这张卡的会话已经退出，卡还显示进行中；它停在等用户的一步";
			findings.push({
				...baseFinding(task),
				ruleId: "session_gone_while_in_progress",
				mergeKey: `session_gone_while_in_progress:${taskMergeKey(task)}`,
				occurrenceKey: session.incarnationId ?? `since:${sinceAt}`,
				reportOnlyOncePerMergeKey: false,
				headline,
				category: "inform",
				confidence: session.explicitlyStopped === "unknown" ? "unsure" : interruptedMidWork ? "certain" : "likely",
				earliestSignAt: sinceAt,
				evidence: compact([taskGetEvidence(observation, task), incidentHistoryEvidence(observation, task)]),
				suggestedNextStep: interruptedMidWork
					? "先看它为什么断（终端最后的输出、告警记录），再续接会话并让它接着做；续接本身不会让它自己继续。"
					: "会话可以随时续接；先看它上一轮停在什么上，再决定要不要叫醒它。",
				suggestsNewTask: false,
				waitingOn: interruptedMidWork ? null : { party: "user", workspaceId: null, taskId: null },
				decision: null,
				facts: {
					variant,
					processGone,
					sinceAt,
					column: task.column,
					exitCode: session.exitCode,
					liveness: session.liveness,
					userTurnKind: session.userTurnKind,
					explicitStopKnown: session.explicitlyStopped !== "unknown",
					ownershipTransfer: task.ownershipTransfer,
					createdByTask,
				},
			});
		}
		return findings;
	},
};

// ---------------------------------------------------------------------------------------------------------------------
// R6 显示在跑，其实没在动
// ---------------------------------------------------------------------------------------------------------------------

const shownRunningButIdleRule: MonitoringRule = {
	id: "shown_running_but_idle",
	originIncidentCode: "finished-work-shown-running-for-hours",
	summary: "卡显示 agent 在跑或在等后台执行，但它等的执行早就有结果了，或者它很久没有任何活动。",
	requiredScopes: ["tasks", "executions"],
	evaluate(observation) {
		const findings: RuleFinding[] = [];
		const now = observation.observedAt;
		const executionById = new Map(
			observation.executions.map((execution) => [`${execution.workspaceId}:${execution.executionId}`, execution]),
		);
		for (const task of observation.tasks) {
			const session = task.session;
			if (!session || session.liveness !== "live" || session.turnOwner !== "agent") {
				continue;
			}
			const mergeKey = `shown_running_but_idle:${taskMergeKey(task)}`;
			const parkedOnExecutionIds = session.parkedOnExecutionIds;
			if (parkedOnExecutionIds !== null && parkedOnExecutionIds.length > 0) {
				const executions = parkedOnExecutionIds.map(
					(executionId) => executionById.get(`${task.workspaceId}:${executionId}`) ?? null,
				);
				if (executions.some((execution) => execution === null)) {
					// 它等的执行里有读不到的：不猜。
					continue;
				}
				const known = compact(executions);
				if (!known.every((execution) => execution.finished && execution.finishedAt !== null)) {
					continue;
				}
				const newestResultAt = Math.max(...known.map((execution) => execution.finishedAt ?? 0));
				if (now - newestResultAt < MONITORING_RULE_THRESHOLDS.executionResultUndeliveredMs) {
					continue;
				}
				const firstExecution = known[0];
				findings.push({
					...baseFinding(task),
					ruleId: "shown_running_but_idle",
					mergeKey,
					occurrenceKey: `parked:${[...parkedOnExecutionIds].sort().join(",")}`,
					reportOnlyOncePerMergeKey: false,
					headline: "这张卡显示在等后台执行，但它等的执行都已经有结果了，它没有接着往下走",
					category: "inform",
					confidence: "certain",
					earliestSignAt: newestResultAt,
					evidence: compact([
						firstExecution
							? commandExecutionEvidence(
									observation,
									task,
									firstExecution.executionId,
									"它在等的执行之一：结果与交回状态",
								)
							: null,
						taskGetEvidence(observation, task),
					]),
					suggestedNextStep:
						"读这张卡的会话，确认它是否已经做完并汇报过；做完了就请它说明状态，没做完就把执行结果的位置告诉它。",
					suggestsNewTask: true,
					waitingOn: null,
					decision: null,
					facts: {
						variant: "parked_on_finished_executions",
						parkedExecutionCount: parkedOnExecutionIds.length,
						newestResultAt,
						allResultsNativelyAccepted: known.every(
							(execution) => execution.resultDelivery === "native_accepted",
						),
					},
				});
				continue;
			}
			const parkedWithoutOwnedExecutions = parkedOnExecutionIds !== null;
			const lastActivityAt = session.lastEffectiveActivityAt ?? session.startedAt;
			if (lastActivityAt === null) {
				continue;
			}
			const threshold = parkedWithoutOwnedExecutions
				? MONITORING_RULE_THRESHOLDS.silentParkedAgentTurnMs
				: MONITORING_RULE_THRESHOLDS.silentAgentTurnMs;
			if (now - lastActivityAt < threshold) {
				continue;
			}
			findings.push({
				...baseFinding(task),
				ruleId: "shown_running_but_idle",
				mergeKey,
				occurrenceKey: `silent:${lastActivityAt}`,
				reportOnlyOncePerMergeKey: false,
				headline: parkedWithoutOwnedExecutions
					? "这张卡显示在等后台工作，但已经很久没有任何活动"
					: "这张卡显示 agent 在跑，但已经很久没有任何活动",
				category: "inform",
				confidence: "unsure",
				earliestSignAt: lastActivityAt,
				evidence: compact([taskGetEvidence(observation, task)]),
				suggestedNextStep: "打开这张卡的终端看它是在跑一个很长的命令，还是已经卡住。",
				suggestsNewTask: false,
				waitingOn: null,
				decision: null,
				facts: {
					variant: parkedWithoutOwnedExecutions ? "parked_and_silent" : "agent_turn_silent",
					lastActivityAt,
				},
			});
		}
		return findings;
	},
};

// ---------------------------------------------------------------------------------------------------------------------
// R7 在等网页确认发布
// ---------------------------------------------------------------------------------------------------------------------

const publicationPendingRule: MonitoringRule = {
	id: "publication_pending",
	originIncidentCode: "publication-wait-indistinguishable-from-stall",
	summary: "一张卡的发布停在半路：在等用户到网页上确认，或候选已经备好却一直没发出去；从外面看和卡住没有区别。",
	requiredScopes: ["tasks", "publications"],
	evaluate(observation) {
		const findings: RuleFinding[] = [];
		const now = observation.observedAt;
		const taskByKey = new Map(observation.tasks.map((task) => [`${task.workspaceId}:${task.taskId}`, task]));
		for (const publication of observation.pendingPublications) {
			if (publication.taskId === null) {
				continue;
			}
			const awaitingClick = publication.waitingFor === "web_confirmation";
			const threshold = awaitingClick
				? MONITORING_RULE_THRESHOLDS.publicationAwaitingWebConfirmationMs
				: MONITORING_RULE_THRESHOLDS.publicationPreparedNotPublishedMs;
			if (now - publication.pendingSinceAt < threshold) {
				continue;
			}
			const task = taskByKey.get(`${publication.workspaceId}:${publication.taskId}`);
			if (!task) {
				continue;
			}
			findings.push({
				...baseFinding(task),
				ruleId: "publication_pending",
				mergeKey: `publication_pending:${taskMergeKey(task)}`,
				occurrenceKey: `${publication.candidateCommit}:${publication.waitingFor}`,
				reportOnlyOncePerMergeKey: false,
				headline: awaitingClick
					? "这张卡的发布在等用户到看板网页上确认"
					: "这张卡备好了一个发布候选，但一直没发布；网页上此刻没有等着点的确认",
				category: "inform",
				confidence: awaitingClick ? "certain" : "likely",
				earliestSignAt: publication.pendingSinceAt,
				evidence: compact([taskGetEvidence(observation, task)]),
				suggestedNextStep: awaitingClick
					? "由用户在看板网页上确认或取消这次发布；监控不代点。"
					: "看这张卡停在哪一步：还在验证、在等发布授权，还是发布命令没有再发起。监控不代为发布。",
				suggestsNewTask: false,
				// 只有确认请求在场时才知道在等用户；否则在等谁是未知，不写成等用户。
				waitingOn: awaitingClick ? { party: "user", workspaceId: null, taskId: null } : null,
				decision: null,
				facts: {
					variant: awaitingClick ? "waiting_for_web_confirmation" : "prepared_not_published",
					candidateCommit: publication.candidateCommit,
					pendingSinceAt: publication.pendingSinceAt,
				},
			});
		}
		return findings;
	},
};

const deployFollowRule: MonitoringRule = {
	id: "deploy_follow_blocked",
	originIncidentCode: "missing-peer-compatibility-evidence",
	summary: "自动部署候选缺少旧端兼容或隔离证据。",
	requiredScopes: [],
	coversMergeKey({ deployFollow }, mergeKey) {
		const record = deployFollow?.records.find((r) => `deploy_follow_blocked:${r.repositoryKey}` === mergeKey);
		return record ? record.missing !== null : deployFollow?.complete === true;
	},
	evaluate(observation) {
		const records = observation.deployFollow?.records ?? [];
		const findings: RuleFinding[] = [];
		for (const { repositoryKey, workspaceId, candidate, missing, checkedAtEpochMs } of records) {
			if (!candidate || !missing?.length) continue;
			const repo = observation.projectPathByWorkspaceId[workspaceId];
			const commits = missing.map((oid) => oid.slice(0, 12)).join("、");
			findings.push({
				ruleId: "deploy_follow_blocked",
				mergeKey: `deploy_follow_blocked:${repositoryKey}`,
				occurrenceKey: JSON.stringify([candidate, ...missing]),
				reportOnlyOncePerMergeKey: false,
				workspaceId,
				taskId: null,
				taskCreatedAt: null,
				conversationSessionId: null,
				category: "inform",
				confidence: "certain",
				earliestSignAt: checkedAtEpochMs,
				headline: `自动部署暂停，候选 ${candidate.slice(0, 12)} 缺少 ${missing.length} 处旧端兼容或隔离证据（${commits}）`,
				evidence: [
					{
						kind: "command",
						locator: `kanban cross-device-sync coordination-status --offline${repo ? ` --repo ${shellQuote(repo)}` : ""}`,
						note: "在该项目主仓查看候选与跟进暂停原因",
					},
				],
				suggestedNextStep: "逐项核对兼容实现和测试，在候选提交上补齐复核声明。证据同步后自动重新评估。",
				suggestsNewTask: false,
				waitingOn: null,
				decision: null,
				facts: { candidate, missingLandings: missing.join(",") },
			});
		}
		return findings;
	},
};
const dependencyRule: MonitoringRule = {
	id: "main_dependency_blocked",
	originIncidentCode: "main-dependency-drift",
	summary: "主仓依赖需人工处理，或测试列车因环境阻塞。",
	requiredScopes: [],
	coversMergeKey({ deployFollow }, key) {
		const [, repositoryKey, subject] = key.split(":");
		const record = deployFollow?.records.find((r) => r.repositoryKey === repositoryKey);
		if (!record) return deployFollow?.complete === true;
		return (
			(subject === "root" || subject === "web-ui" || subject === "train") &&
			record.maintenance?.[subject] !== undefined
		);
	},
	evaluate({ deployFollow }) {
		const findings: RuleFinding[] = [];
		for (const { repositoryKey, workspaceId, checkedAtEpochMs, maintenance } of deployFollow?.records ?? []) {
			for (const [subject, issue] of Object.entries(maintenance ?? {})) {
				if (!issue) continue;
				findings.push({
					ruleId: "main_dependency_blocked",
					mergeKey: `main_dependency_blocked:${repositoryKey}:${subject}`,
					occurrenceKey: issue.state,
					reportOnlyOncePerMergeKey: false,
					workspaceId,
					taskId: null,
					taskCreatedAt: null,
					conversationSessionId: null,
					category: "inform",
					confidence: "certain",
					earliestSignAt: checkedAtEpochMs,
					headline: issue.headline,
					evidence: [
						{
							kind: "command",
							locator: issue.command,
							note: "先确认主仓分支、锁文件、软链归属与占用情况，Git 换提交需先移走旧包及对应入口",
						},
					],
					suggestedNextStep: `确认可安全操作后在主仓执行 ${issue.command}`,
					suggestsNewTask: false,
					waitingOn: null,
					decision: null,
					facts: { repositoryKey, subject, state: issue.state },
				});
			}
		}
		return findings;
	},
};

export const MONITORING_RULES: readonly MonitoringRule[] = [
	firstInputNotAcceptedRule,
	modelOrEffortMismatchRule,
	messageNotDeliveredRule,
	deliveryFailureLaterConfirmedRule,
	stoppedWithoutStatusRule,
	sessionGoneWhileInProgressRule,
	shownRunningButIdleRule,
	publicationPendingRule,
	deployFollowRule,
	dependencyRule,
];
