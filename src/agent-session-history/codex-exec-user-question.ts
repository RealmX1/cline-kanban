import { isDeepStrictEqual } from "node:util";
import { type Expression, parse } from "acorn";
import { extractCodexUserQuestionPayload } from "../commands/codex-user-question-payload-extraction";
import type { PersistedAgentRaisedPendingUserDecision } from "../state/agent-raised-pending-user-decision-store";
import { readTranscriptRecord } from "./bounded-agent-transcript-reader";
import type { CodexUserQuestionTranscriptExchange } from "./codex-user-question-transcript-recovery";

// exec 输入是程序。仅接受单个工具调用和静态数据，不执行表达式，也不猜测变量的值。
function literal(node: Expression): unknown {
	if (
		node.type === "Literal" &&
		(typeof node.value === "string" || typeof node.value === "boolean" || node.value === null)
	)
		return node.value;
	if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked;
	if (node.type === "ArrayExpression")
		return node.elements.map((item) => {
			if (!item || item.type === "SpreadElement") throw new Error("动态数组");
			return literal(item);
		});
	if (node.type !== "ObjectExpression") throw new Error("动态参数");
	const result: Record<string, unknown> = Object.create(null);
	for (const property of node.properties) {
		if (property.type !== "Property" || property.computed || property.method || property.kind !== "init")
			throw new Error("动态属性");
		const key =
			property.key.type === "Identifier"
				? property.key.name
				: property.key.type === "Literal"
					? property.key.value
					: null;
		if (typeof key !== "string" || key === "__proto__" || Object.hasOwn(result, key)) throw new Error("无效属性");
		result[key] = literal(property.value);
	}
	return result;
}

// 普通 exec 可能只在检索源码或输出文档时提到工具名。
export function mayCallCodexQuestion(input: string) {
	if (!input.includes("message_user__request_user_input")) return false;
	try {
		let found = false;
		let usesTools = false;
		parse(input, {
			ecmaVersion: "latest",
			sourceType: "module",
			allowReturnOutsideFunction: true,
			onToken(token) {
				const kind = token.type.label;
				const source = input.slice(token.start, token.end);
				if (kind === "name" && source === "tools") usesTools = true;
				if (
					((kind === "name" || kind === "template") && source === "message_user__request_user_input") ||
					(kind === "string" && source.slice(1, -1) === "message_user__request_user_input")
				)
					found = true;
			},
		});
		return found && usesTools;
	} catch {
		return true;
	}
}
export function readCodexExecQuestionInput(input: string) {
	try {
		const { body } = parse(input, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true });
		if (body.length !== 1) return null;
		const statement = body[0];
		let expression =
			statement?.type === "ExpressionStatement"
				? statement.expression
				: statement?.type === "ReturnStatement"
					? statement.argument
					: null;
		if (!expression) return null;
		if (
			expression.type === "CallExpression" &&
			expression.callee.type === "Identifier" &&
			expression.callee.name === "text" &&
			expression.arguments.length === 1 &&
			expression.arguments[0] &&
			expression.arguments[0].type !== "SpreadElement"
		)
			expression = expression.arguments[0];
		const call = expression.type === "AwaitExpression" ? expression.argument : expression;
		if (call.type !== "CallExpression") return null;
		const target = call.callee;
		if (
			target.type !== "MemberExpression" ||
			target.computed ||
			target.object.type !== "Identifier" ||
			target.object.name !== "tools" ||
			target.property.type !== "Identifier" ||
			target.property.name !== "message_user__request_user_input" ||
			call.arguments.length !== 1 ||
			call.arguments[0]?.type !== "ObjectExpression"
		)
			return null;
		return readTranscriptRecord(literal(call.arguments[0]));
	} catch {
		return null;
	}
}

export interface CodexQuestionHooks {
	taskId: string;
	records: readonly PersistedAgentRaisedPendingUserDecision[];
}

// 外层 call_id 和内层 exec-* 没有可推导的映射。仅为写前核验补充最新、未结束的外层调用，
// 不凭脚本内容新建问题。已结束或有答案但无法关联的调用一律不授权写入。
export function matchLatestCodexExecQuestion(
	records: Record<string, unknown>[],
	sessionId: string,
	hooks: CodexQuestionHooks,
): { exchange: CodexUserQuestionTranscriptExchange; requiresTerminalAnswer: boolean } | null | undefined {
	let latest = -1;
	for (const [index, record] of records.entries()) {
		const payload = readTranscriptRecord(record.payload);
		if (
			record.type === "response_item" &&
			(payload?.name === "request_user_input" || payload?.type === "custom_tool_call")
		)
			latest = index;
	}
	const record = records[latest];
	const outer = readTranscriptRecord(record?.payload);
	if (!record || outer?.type !== "custom_tool_call") return undefined;
	const askedAt = Date.parse(String(record.timestamp));
	if (!Number.isFinite(askedAt) || typeof outer.call_id !== "string" || typeof outer.input !== "string") return null;
	const prefix = `${hooks.taskId}:${sessionId}:`;
	const questions = hooks.records.filter(
		(d) =>
			d.taskId === hooks.taskId &&
			d.agentId === "codex" &&
			d.decisionKind === "ordinary_user_question" &&
			d.nativeConversationSessionId === sessionId,
	);
	const toolInput = readCodexExecQuestionInput(outer.input);
	if (!toolInput) return null;
	// 只允许紧随原生调用到达的真实 hook。跨进程延迟、重问和重复候选都保守拒绝。
	const matches = questions.filter((d) => Math.abs(d.askedAt - askedAt) <= 5000);
	if (matches.length !== 1 || !matches[0]) return null;
	const decision = matches[0];
	if (
		decision.askedAt < askedAt ||
		decision.sourceHarnessSignal !== "codex:request_user_input" ||
		!decision.decisionId.startsWith(`${prefix}exec-`) ||
		questions.some((d) => d.askedAt > decision.askedAt)
	)
		return null;
	const callId = decision.decisionId.slice(prefix.length);
	const payload = extractCodexUserQuestionPayload({ toolInput, callId, nativeConversationSessionId: sessionId });
	if (!payload || !isDeepStrictEqual(payload.orderedQuestions, decision.orderedQuestions)) return null;
	let requiresTerminalAnswer = false;
	for (const [index, entry] of records.entries()) {
		const p = readTranscriptRecord(entry.payload);
		if (p?.type === "verified_answer") {
			if (p.call_id === callId) requiresTerminalAnswer = true;
			else if (index > latest) return null;
		}
		if (
			p?.type === "custom_tool_call_output" &&
			p.call_id === outer.call_id &&
			!(typeof p.output === "string" && /^(aborted|cancelled|canceled|interrupted)$/iu.test(p.output.trim()))
		)
			requiresTerminalAnswer = true;
		if (index !== latest && p?.type === "custom_tool_call") {
			const time = Date.parse(String(entry.timestamp));
			if (!Number.isFinite(time)) return null;
			// 前一个调用即使已经结束，也可能才是该 hook 的来源。重复窗口内不认领。
			if (Math.abs(decision.askedAt - time) <= 5000) return null;
		}
	}
	return { exchange: { callId, payload, askedAt, resolution: null, resolvedAt: null }, requiresTerminalAnswer };
}
