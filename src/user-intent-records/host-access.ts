// 这个模块向看板要的全部东西，都写在这一个接口里。收录、巡检和命令只经它读看板；
// 真实实现在 kanban-host-access.ts，测试里换成自造的实现。接口里不出现「会话一定属于某张卡」的假设。
import type { KanbanDeliveryMessageType, ParsedUserInput } from "./utterance-collection";

export interface HostWorkspace {
	workspaceId: string;
	repoPath: string;
}

export interface HostTaskCard {
	workspaceId: string;
	taskId: string;
	taskCreatedAt: number;
	inplace?: boolean;
	/** 用于核对同代卡的开场消息，不写入收录进度。 */
	initialPrompt?: string;
	/** 独立任务草稿可能由模型生成，卡片没有保留是否手改过题面的证据。 */
	fromIndependentTaskDraft?: boolean;
	/** 看板的列：backlog、in_progress、review、validation、trash（trash 就是 Done）。 */
	columnId: string;
	isShelved: boolean;
	/** 执行已交给别的设备：本机的 hook 拦不住它。 */
	executionOnOtherDevice: boolean;
	mainSessionId: string;
}

export interface HostSession {
	workspaceId: string | null;
	/** 看板自己的会话 ID；看板外的会话为 null。 */
	kanbanSessionId: string | null;
	/** 属于哪张卡；侧会话归到它的主卡名下。不属于任何卡时为 null。 */
	task: { taskId: string; taskCreatedAt: number } | null;
	agent: string;
	nativeSessionId: string;
	transcriptPath: string | null;
	/** 同一原生身份在多处登记过的其他分片。 */
	otherTranscriptPaths?: string[];
}

export type HostTranscriptRead =
	| {
			status: "read";
			jsonlText: string;
			sourcePath?: string;
			incompleteReason?: string;
			sizeBytes: number;
			modifiedAtMs: number;
	  }
	| { status: "unreadable"; reason: string };

export interface HostTranscriptStat {
	sizeBytes: number;
	modifiedAtMs: number;
}

export interface HostDeliveryRecord {
	contextOnly?: boolean;
	voice?: boolean;
	voiceComposed?: boolean;
	/** 投给了哪个看板会话。 */
	kanbanSessionId: string;
	messageType: KanbanDeliveryMessageType;
	/** 看板登记的来源标签（例如评审意见）；没有时为 null。 */
	sourceLabel: string | null;
	text: string;
	registeredAt: string | null;
}

export interface HostDeliveryRead {
	/** 使用和历史阅读相同的接受回执与原生事件。解析结束后仅保留分级所需的区间。 */
	bindSession?: (session: HostSession) => UserIntentHostAccess["parseTranscript"] | undefined;
	deliveries: HostDeliveryRecord[];
	/** 登记读不出来（文件在但坏了）。此时不能把「对不上登记」当成「不是程序发的」。 */
	unreadableReason: string | null;
}

export interface HostParsedTranscript {
	inputs: ParsedUserInput[];
	/** 转录自己写着的原生会话 ID；没写时为 null。 */
	nativeSessionId: string | null;
}

/** 解析器和凭据遮盖规则的版本。任何一个变了，已看过的会话都要重看。 */
export interface HostParsingVersions {
	parserVersion: string;
	redactionPolicyVersion: string;
}

export type TaskCreatorCategoryAnswer = "human_user" | "agent" | "kanban_system_on_behalf" | "undeterminable";

/**
 * 看板对一次程序消息发送的说法（发送当场的，或事后查到的）。`outcome` 是看板自己的判断，不在这里另立一套：
 * 只有「确定没写进对方输入框」才可以重发；还在排队或说不准的再发会重复。
 */
export interface HostMessageDeliveryReport {
	outcome: "still_queued" | "reported_delivered" | "possibly_delivered" | "definitely_failed" | "unknown";
	/** 看板的状态和失败原因原文，给人看。 */
	detail: string;
	/**
	 * 看板拿到的对方 agent 原生的接受证据（通道和原生事件编号）。有它就算对方会话里读到了，
	 * 不必再去转录里找；没有时不填。
	 */
	nativeAcceptance?: string | null;
}

export interface UserIntentHostAccess {
	/** 不依赖转录 mtime。历史补证、投递归档也会改变来源判定。 */
	deliveryRevision?(workspaceId: string, sessionId: string): Promise<string>;
	/** 本机的名字，写进每条原话的出处。不含空白。 */
	deviceLabel(): Promise<string>;
	listWorkspaces(): Promise<HostWorkspace[]>;
	listTaskCards(workspaceId: string): Promise<HostTaskCard[]>;
	/** 这个项目登记过的全部会话，含卡片换过主会话之后留下的旧会话和侧会话。 */
	listSessions(workspaceId: string): Promise<HostSession[]>;
	/** 主会话活进程的启动时间。刚启动时可能还没有原生会话身份或转录。 */
	liveSessionStartedAt(workspaceId: string, sessionId: string): Promise<number | null>;
	codexTranscripts?: {
		listFiles(root: string): Promise<string[]>;
		nativeStorageRoot(path: string): string | null;
		jsonlPath(path: string): string;
		matchesIdentity(id: string, record: Record<string, unknown>): boolean;
	};
	statTranscript(session: HostSession, exactPath?: boolean): Promise<HostTranscriptStat | null>;
	readTranscript(session: HostSession, exactPath?: boolean): Promise<HostTranscriptRead>;
	/** 对话被搬到另一份转录里接着进行时，返回接续的那一份；没有时为 null。 */
	followContinuation(session: HostSession): Promise<{ nativeSessionId: string; transcriptPath: string } | null>;
	parsingVersions(): HostParsingVersions;
	/** 收不收这种 agent 的会话。 */
	supportsAgent(agent: string): boolean;
	/** 解析一份转录里的用户输入。不支持的 agent 返回 null。 */
	parseTranscript(agent: string, jsonlText: string, transcriptPath: string): HostParsedTranscript | null;
	/**
	 * 用户这条消息回答的是 agent 的哪句话：同一份转录里紧挨在它之前的那一条 agent 文字。
	 * 中间隔着别的用户输入、或找不到这条消息时返回 null。
	 */
	findAssistantTextBeforeUserMessage(
		agent: string,
		jsonlText: string,
		transcriptPath: string,
		messageId: string,
	): { messageId: string; text: string } | null;
	/** 把看板登记的正文处理成与解析出的原话同一个样子（遮盖凭据、去首尾空白），供逐字比对。 */
	normalizeDeliveryBody(text: string): string;
	listDeliveries(workspaceId: string, kanbanSessionIds: readonly string[]): Promise<HostDeliveryRead>;
	/** 建卡的是谁；查不到时为 null。 */
	queryTaskCreatorCategory(
		card: Pick<HostTaskCard, "workspaceId" | "taskId" | "taskCreatedAt">,
	): Promise<TaskCreatorCategoryAnswer | null>;
	/** 正文里有没有额度或用量信息；有则返回原因，没有返回 null。 */
	rejectTextCarryingQuotaInformation(text: string): string | null;
	sendProgramMessage(input: {
		workspace: HostWorkspace;
		taskId: string;
		text: string;
		idempotencyKey: string;
	}): Promise<HostMessageDeliveryReport>;
	readProgramMessageDelivery(input: {
		workspace: HostWorkspace;
		taskId: string;
		idempotencyKey: string;
	}): Promise<HostMessageDeliveryReport | null>;
}

/** 驾驶舱私有读取端的消费字段。运行时传入 readCockpitEvidenceByRecordId，不接受页面回执代替。 */
export type ReadCockpitEvidence = (recordId: string) => {
	actor: { kind: "browser"; sessionId: string; instanceId: string | null; openedFromInstanceId?: string };
	question: string | null;
	receipt: {
		missingInstanceId?: true;
		recordId: string;
		requestId: string;
		itemId: string;
		occurrenceId: string;
		revision: string;
		channel: "cockpit" | "conversation";
		kind: string;
		recordedAt: number;
		result: string;
	};
	action: {
		requestId: string;
		itemId: string;
		occurrenceId: string;
		expectedRevision: string;
		channel: "cockpit" | "conversation";
	} & (
		| {
				kind: "comment";
				voiceInput?: { original: string; composed: boolean };
				text: string;
				partId?: string;
				parentId?: string;
				questionId?: string;
				point?: { x: number; y: number };
		  }
		| {
				kind: "answer";
				questionId: string;
				orderedQuestionAnswers: readonly {
					decisionQuestionId: string;
					selectedOptionIds: readonly string[];
					freeformText: string | null;
				}[];
		  }
		| { kind: "noOpinion" | "returnQuestion" | "hold" | "resume" | "reschedule" | "cancelUnreceived" | "acceptAsIs" }
	);
	answers: readonly {
		question: string;
		options: readonly { optionId: string; label: string }[];
		labels: readonly string[];
		text: string | null;
	}[];
} | null;
