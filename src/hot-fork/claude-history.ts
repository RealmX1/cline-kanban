import { createHash } from "node:crypto";
import { z } from "zod";
import { readTranscriptRecord } from "../agent-session-history/bounded-agent-transcript-reader";
import { isClaudeCodeUserInterruptionMarkerRecord } from "../agent-session-history/native-agent-conversation-transcript-activity";
import { type RequestUsage, requestUsage } from "./cache";
import { HotForkRejection } from "./rejection";

type Message = {
	type: string;
	session_id: string;
	uuid: string;
	message: unknown;
	localNotice?: boolean;
	metadata?: boolean;
	interrupted?: boolean;
};

const nativeUsage = z
	.object({
		input_tokens: z.int().nonnegative(),
		cache_creation_input_tokens: z.int().nonnegative(),
		cache_read_input_tokens: z.int().nonnegative(),
		output_tokens: z.int().nonnegative(),
	})
	.transform((v) => ({
		inputTokens: v.input_tokens + v.cache_creation_input_tokens + v.cache_read_input_tokens,
		cachedInputTokens: v.cache_read_input_tokens,
		outputTokens: v.output_tokens,
	}))
	.pipe(requestUsage);

function invalid(detail: string): never {
	throw new HotForkRejection("parent_usage_unavailable", detail);
}

export interface ClaudeBoundary {
	parentId: string;
	turnId: string;
	messageCount: number;
	transcriptDigest: string;
	requestIds: readonly string[];
	model: string;
	lastRequest: RequestUsage;
}

// SDK 会给复制的消息另配 UUID。比对完整角色和 message（包括模型、原请求 ID、用量和工具结果），
// 只跳过源会话附带的外层会话和消息编号。续接同样须排除先前全部请求。
export function readClaudeBoundary(sessionId: string, messages: readonly Message[], prefix?: ClaudeBoundary) {
	const digest = createHash("sha256");
	const ids = new Set<string>();
	const inherited = new Set(prefix?.requestIds);
	const seen = new Set<string>();
	const pending = new Set<string>();
	const requests: RequestUsage[] = [];
	const calls = new Set<string>();
	let previousId: string | undefined;
	let previousUsage: RequestUsage | undefined;
	let needsInput = true;
	let receivedOperationInput = false;
	let resultFor: string | undefined;
	let model = "",
		terminal = false;
	const cutoff = prefix?.messageCount ?? 0;
	if (!sessionId || messages.length <= cutoff || messages[0]?.type !== "user") invalid("未发现独立新增消息");
	for (const [index, row] of messages.entries()) {
		if (!row.uuid || seen.has(row.uuid) || row.session_id !== sessionId) throw new HotForkRejection("source_changed");
		seen.add(row.uuid);
		const content = readTranscriptRecord(row.message);
		if (!content || content.role !== row.type || (row.type !== "user" && row.type !== "assistant"))
			invalid("原生消息角色缺证");
		digest.update(JSON.stringify([row.type, content])).update("\n");
		if (prefix && index === cutoff && (row.type !== "user" || requests.length || !terminal || pending.size))
			invalid("新增消息不在父轮闭合边界后");
		if (prefix && index + 1 === cutoff && digest.copy().digest("hex") !== prefix.transcriptDigest)
			throw new HotForkRejection("source_changed", "分身复制的历史与固定消息不一致");
		const interrupted = row.interrupted ?? (!row.metadata && isClaudeCodeUserInterruptionMarkerRecord(row));
		if (row.localNotice || content.model === "<synthetic>" || interrupted) {
			if (prefix && index >= cutoff) invalid("新增请求包含未计量的本地消息");
			previousId = undefined;
			if (interrupted || terminal) needsInput = true;
			terminal = false;
			continue;
		}
		const parts = Array.isArray(content.content) ? content.content : [];
		if (row.type === "user") {
			const resultParts = parts.filter((part) => part?.type === "tool_result");
			if (!parts.length && (typeof content.content !== "string" || !content.content.trim()))
				invalid("用户消息缺少正文");
			if (row.metadata && !resultParts.length) {
				if (terminal) {
					needsInput = true;
					previousId = undefined;
				}
				continue;
			}
			if (pending.size && !resultParts.length) invalid("未核实工具返回前混入了新消息");
			if (prefix && index >= cutoff && !resultParts.length) {
				if (receivedOperationInput) invalid("同一操作中混入额外输入");
				receivedOperationInput = true;
			}
			if (!resultParts.length) {
				previousId = undefined;
				needsInput = false;
			}
			terminal = false;
			for (const part of resultParts) {
				resultFor = previousId;
				if (!pending.delete(part.tool_use_id)) invalid("工具结果无法归属原调用");
			}
			continue;
		}
		if (parts.some((part) => typeof part?.type !== "string" || part.type === "tool_result"))
			invalid("助手消息内容不完整");
		if (needsInput) invalid("本地中断或错误后缺少新用户输入");
		const id = content.id;
		if (typeof id !== "string" || !id || typeof content.model !== "string" || !content.model || !parts.length)
			invalid("Claude 请求没有可核验的模型或响应 ID");
		if (index >= cutoff && prefix && (inherited.has(id) || prefix.model !== content.model))
			invalid("新增请求复用了历史计量或切换了模型");
		if (resultFor === id && (content.stop_reason === "end_turn" || content.stop_reason === "stop_sequence"))
			invalid("工具返回后必须由新的模型请求闭合回合");
		const usage = nativeUsage.safeParse(content.usage);
		if (!usage.success) invalid("Claude 缺少完整的单请求缓存读写用量");
		if (id !== previousId) {
			if (terminal || ids.has(id)) invalid("同一轮混入多份完成计量或重复请求编号");
			if (pending.size) invalid("上一轮工具尚未闭合");
			ids.add(id);
			if (index >= cutoff) requests.push(usage.data);
		} else {
			// 工具结果可穿插在同一响应的多个内容块之间。输入必须完全一致，输出仅接纳结束前的累计增长。
			if (
				!previousUsage ||
				content.model !== model ||
				previousUsage.inputTokens !== usage.data.inputTokens ||
				previousUsage.cachedInputTokens !== usage.data.cachedInputTokens ||
				usage.data.outputTokens < previousUsage.outputTokens ||
				(terminal && usage.data.outputTokens !== previousUsage.outputTokens)
			)
				invalid("同一请求的多条消息计量不一致");
			if (index >= cutoff) requests[requests.length - 1] = usage.data;
		}
		previousUsage = usage.data;
		previousId = id;
		model = content.model;
		for (const part of parts) {
			if (part?.type !== "tool_use") continue;
			if (typeof part.id !== "string" || !part.id || calls.has(part.id)) invalid("工具调用 ID 缺失或重复");
			calls.add(part.id);
			pending.add(part.id);
		}
		terminal = content.stop_reason === "end_turn" || content.stop_reason === "stop_sequence";
	}
	const last = messages.at(-1);
	const lastRequest = requests.at(-1);
	if (last?.type !== "assistant" || !lastRequest || pending.size || !terminal || (prefix && !receivedOperationInput))
		invalid("未找到闭合的 Claude 回合");
	const boundary: ClaudeBoundary = {
		parentId: sessionId,
		turnId: last.uuid,
		messageCount: messages.length,
		transcriptDigest: digest.digest("hex"),
		requestIds: [...ids],
		model,
		lastRequest,
	};
	return { boundary, requests };
}
