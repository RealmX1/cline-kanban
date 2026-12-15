// 终端 agent 输出反应框架的组装入口。
//
// session-manager 通过 `getDefaultOutputReactionEngine()` 拿到一个模块级单例引擎；
// 所有 per-session 状态由引擎的 createSessionState() 产出、session-manager 持有。

import { createOutputReactionEngine, type OutputReaction, type OutputReactionEngine } from "./output-reaction";

export function buildDefaultOutputReactions(): OutputReaction[] {
	// 停用基于 PTY 原始文本正则的断连自动续跑触发器（实测误报率极高、恢复率 0%，容易被代理正文/日志
	// 中的错误词句触发伪续跑或误取消原生重试）；原生 Codex 故障检测路径保留在 session-manager 中。
	return [];
}

let cachedEngine: OutputReactionEngine | null = null;

export function getDefaultOutputReactionEngine(): OutputReactionEngine {
	if (cachedEngine === null) {
		cachedEngine = createOutputReactionEngine(buildDefaultOutputReactions());
	}
	return cachedEngine;
}

export type {
	ConnectionRetryContinuationFirstSubmitCarriageReturnState,
	ConnectionRetryContinuationSubmissionResult,
	OutputReactionActions,
	OutputReactionContext,
	OutputReactionEngine,
	OutputReactionSessionState,
} from "./output-reaction";
