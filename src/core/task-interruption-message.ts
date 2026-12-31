import type { RuntimeTaskInterruptionKind } from "./api-contract";

/** 仅用于归属已核对的原生错误或明确的退出错误行，不返回原文。 */
export function classifyTaskInterruptionError(message: string): RuntimeTaskInterruptionKind | null {
	if (/原生实时查询超时[：:]\s*thread\/resume\b|\bthread\/resume\s+(?:request\s+)?timed out\b/iu.test(message))
		return "resume_timeout";
	// 只认完整的原生错误行。报错可能是用户引用的正文，不能按子串判断。
	const routing =
		/^(?:Kanban 原生控制宿主失败[：:][ \t]*)?(?:Error:[ \t]*)?(?:account\/read failed:[ \t]*)*workspace routing discovery (timed out|failed)(?: \(code -?\d+\))?$/iu.exec(
			message.trim(),
		);
	if (routing) return routing[1]?.toLowerCase() === "failed" ? "routing_failed" : "routing_timeout";
	if (
		/\b(?:no conversation found|no rollout found for thread|(?:conversation|thread|session) (?:not found|does not exist))\b/iu.test(
			message,
		)
	)
		return "session_missing";
	if (/\b(?:ETIMEDOUT|connection timed out|connect timeout|connection timeout)\b/iu.test(message))
		return "connection_timeout";
	if (/\b(?:ECONNRESET|connection reset|connection lost|stream disconnected)\b/iu.test(message))
		return "connection_lost";
	return null;
}
