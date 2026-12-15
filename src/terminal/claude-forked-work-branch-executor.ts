import {
	ClaudeCodeForkedSessionWorkBranchExecutor,
	type ClaudeCodeForkedSessionWorkBranchExecutorOptions,
} from "agent-conversation-exploration-thread-graph/harness-claude-code";
import {
	type ClaudeAutoCompactWindowPolicy,
	resolveClaudeAutoCompactWindowEnv,
} from "./claude-auto-compact-window-env";

export interface KanbanClaudeCodeForkedSessionWorkBranchExecutorOptions
	extends ClaudeCodeForkedSessionWorkBranchExecutorOptions {
	claudeAutoCompactWindowPolicy: ClaudeAutoCompactWindowPolicy;
	modelId?: string | null;
}

/**
 * 为探索模式维护分身与独立任务草稿分身注入与主会话一致的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 策略
 * （含显式数值覆盖与显式 `null` 清除宿主继承环境变量），不改写外部核心包或追加额外 argv。
 */
export class KanbanClaudeCodeForkedSessionWorkBranchExecutor extends ClaudeCodeForkedSessionWorkBranchExecutor {
	private readonly claudeAutoCompactWindowPolicy: ClaudeAutoCompactWindowPolicy;
	private readonly modelId: string | null;

	constructor(options: KanbanClaudeCodeForkedSessionWorkBranchExecutorOptions) {
		super({
			claudeExecutablePath: options.claudeExecutablePath,
			overrideModel: options.overrideModel,
		});
		this.claudeAutoCompactWindowPolicy = options.claudeAutoCompactWindowPolicy;
		this.modelId = options.overrideModel ?? options.modelId ?? null;
	}

	override buildChildProcessEnvironment(parentEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
		const childEnvironment = super.buildChildProcessEnvironment(parentEnvironment);
		const envPatch = resolveClaudeAutoCompactWindowEnv({
			processEnv: parentEnvironment,
			policy: this.claudeAutoCompactWindowPolicy,
			modelId: this.modelId,
		});
		for (const [key, value] of Object.entries(envPatch)) {
			if (value === undefined) {
				delete childEnvironment[key];
			} else {
				childEnvironment[key] = value;
			}
		}
		return childEnvironment;
	}
}
