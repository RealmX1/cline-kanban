// 每次调用外部模型 provider 留下的一条用量记录。
//
// 目的是**事后统计**，不是排障：哪个功能在烧钱、哪家 provider 在超时、某个用途的 token 量级是多少。
// 所以每条记录都必须带一个 `modelUsagePurpose`（用途角色）——它是把「一次 HTTP 调用」翻译成
// 「Kanban 的哪个功能在用它」的唯一钥匙，也正因如此它在请求参数里是**必填**的，没有默认值可退。
//
// 用途刻意不写进环境变量名（凭据按 provider 编址，见 model-provider-credentials-from-environment.ts）：
// 那样同一把 key 要在每个用途下重复配一遍，而且一次功能改名会变成一次环境变量迁移。
//
// 落盘复用既有的轮转 JSONL journal：自带大小上限、保留策略、永不抛错，以及测试隔离的根目录覆写。
// 别再造第二套文件格式。

import type { ModelProviderTransportErrorCode } from "../core/task-assistance-model-provider-routing-contract";
import { appendDiagnosticEventToRotatingJsonlJournal } from "../diagnostics/rotating-jsonl-diagnostic-event-journal";

/**
 * 「Kanban 的哪个功能在用这次调用」。
 *
 * 用字面量联合而不是任意字符串：用途集合要能被穷举、被 grep、被统计脚本安全地当维度用。
 * 新功能接入时在这里加一个成员——那一步正是「这次调用该记成什么」的强制表态点。
 */
export type ModelUsagePurpose =
	| "mainline_train_failure_assessment"
	| "backlog_task_start_readiness_assessment"
	| "task_name_suggestion"
	| "notification_assessment"
	| "task_indexing_support_relation_analysis"
	| "task_topic_classification"
	| "task_project_assignment_analysis"
	| "task_lookup_conversation"
	| "task_lookup_candidate_recall"
	| "task_lookup_candidate_explanation"
	| "independent_task_creation_draft_generation"
	/** 设置页「测试连接」：最小输出的单次探活，不参与主备路由与冷却。 */
	| "provider_connectivity_test";

/** 走用途路由（主备、冷却）的业务用途；探活不在其中。 */
export type RoutedModelUsagePurpose = Exclude<ModelUsagePurpose, "provider_connectivity_test">;

export type ModelProviderCallOutcome = "completed" | "unavailable";

export interface ModelProviderUsageRecord {
	operationId?: string;
	stage?: string;
	requestedModelId?: string;
	resolvedModelId?: string;
	fallbackReason?: string;
	modelUsagePurpose: ModelUsagePurpose;
	/** 没解析出 provider（一家都没配）时为 null——那种失败同样要记，否则「从没配过」看起来像「从没用过」。 */
	modelProviderId: string | null;
	modelId: string | null;
	outcome: ModelProviderCallOutcome;
	/** outcome=unavailable 时才有。 */
	unavailableReason?: string;
	/** 安全脱敏后的失败说明（封闭分类或状态码，不含上游原文/URL/凭据）。 */
	unavailableDetail?: string;
	/** 封闭枚举传输或响应解析错误分类，用于区分建连超时、静默断连、TLS、DNS 等无 HTTP 响应失败。 */
	transportErrorCode?: ModelProviderTransportErrorCode;
	/** 上游 HTTP 状态码，拿得到才有。 */
	httpStatusCode?: number;
	/** 从发起到拿到结果的墙钟耗时；没发出请求（没配 provider）时为 0。 */
	elapsedMs: number;
	/** 送进去的 prompt 字符数——上游不回 token 用量时的粗略替代量纲。 */
	promptCharacterCount: number;
	promptTokenCount?: number;
	completionTokenCount?: number;
	totalTokenCount?: number;
	cacheReadTokenCount?: number;
	cacheWriteTokenCount?: number;
	stablePromptPrefixSha256?: string;
}

/** fire-and-forget：写入排队、失败内部吞掉，绝不影响被记录的那次调用。 */
export function recordModelProviderUsage(usageRecord: ModelProviderUsageRecord): void {
	appendDiagnosticEventToRotatingJsonlJournal("model-provider-usage", { ...usageRecord });
}
