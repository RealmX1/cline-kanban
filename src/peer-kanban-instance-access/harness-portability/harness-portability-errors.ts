// Harness 跨设备原生对话迁移的统一异常层次。
//
// 所有 L3/L4 适配器（Codex、未来 Antigravity 等）在导入时检测到目标机已有同 ID 原生对话
// 且与传入版本存在真实内容分叉时，均抛出满足 `HarnessNativeConversationDivergedError` 的错误；
// 认领与冷导入服务统一捕获该基类并触发 `task_main_session_native_conversation_diverged` 执行围栏，
// 绝不静默降级为 fresh_session。

export const HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND = Symbol.for(
	"kanban.harnessPortability.nativeConversationDivergedError",
);

export interface HarnessNativeConversationDivergenceDetail {
	nativeSessionId: string;
	reason: string;
	detail: string;
}

export interface HarnessNativeConversationDivergedErrorLike extends Error {
	readonly [HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND]: true;
	readonly agentId: string;
	readonly nativeSessionId?: string;
	readonly divergences: readonly HarnessNativeConversationDivergenceDetail[];
}

export class HarnessNativeConversationDivergedError
	extends Error
	implements HarnessNativeConversationDivergedErrorLike
{
	readonly [HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND] = true as const;

	constructor(
		message: string,
		readonly agentId: string,
		readonly divergences: readonly HarnessNativeConversationDivergenceDetail[],
		readonly nativeSessionId?: string,
	) {
		super(message);
		this.name = "HarnessNativeConversationDivergedError";
	}

	static [Symbol.hasInstance](value: unknown): boolean {
		return isHarnessNativeConversationDivergedError(value);
	}
}

export function isHarnessNativeConversationDivergedError(
	value: unknown,
): value is HarnessNativeConversationDivergedErrorLike {
	if (!(value instanceof Error)) return false;
	return (
		Object.prototype.isPrototypeOf.call(HarnessNativeConversationDivergedError.prototype, value) ||
		(HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND in value &&
			(value as Partial<HarnessNativeConversationDivergedErrorLike>)[
				HARNESS_NATIVE_CONVERSATION_DIVERGED_ERROR_BRAND
			] === true)
	);
}
