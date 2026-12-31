import type { CanUseTool, PermissionMode, SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AcpConnectionRuntimeHandlers } from "../acp-client-session/acp-client-connection-runtime";
import type { NativeDecision } from "../acp-client-session/acp-pending-user-decision-broker";
import type { AcpSessionNotification } from "../acp-client-session/acp-protocol-boundary";

function object(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function textContent(content: unknown) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((value) => {
			const block = object(value);
			return block.type === "image"
				? "[图片]"
				: block.type === "text" && typeof block.text === "string"
					? block.text
					: "";
		})
		.filter(Boolean)
		.join("\n");
}

// SDK 同时返回流式 delta 和完整 assistant 内容。按原生消息去掉已经显示的前缀，工具只收完整块。
export function createClaudeChatProjection(sessionId: string, emit: (notification: AcpSessionNotification) => void) {
	let streamingId: string | undefined;
	let streamed = "";
	const seen = new Set<string>();
	const update = (value: AcpSessionNotification["update"]) => emit({ sessionId, update: value });
	const agentText = (text: string, messageId: string | undefined) => {
		if (text) update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
	};
	return (message: SDKMessage | SessionMessage, replay = false) => {
		if (message.session_id !== sessionId || ("parent_tool_use_id" in message && message.parent_tool_use_id)) return;
		if (message.type === "stream_event") {
			const event = message.event;
			if (event.type === "message_start") {
				streamingId = event.message.id;
				streamed = "";
			} else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
				streamed += event.delta.text;
				agentText(event.delta.text, streamingId);
			}
			return;
		}
		if (message.type !== "assistant" && message.type !== "user") return;
		if (message.uuid) {
			if (seen.has(message.uuid)) return;
			seen.add(message.uuid);
		}
		const { id, content } = object(message.message);
		if (message.type === "assistant") {
			const messageId = typeof id === "string" ? id : message.uuid;
			if (messageId !== streamingId || !streamed) agentText(textContent(content), messageId);
			else {
				// delta 不含展示用换行或图片占位符，逐块消耗前缀，避免把 A、B 再输出为 A\nB。
				const blocks = Array.isArray(content) ? content : [{ type: "text", text: content }];
				for (const value of blocks) {
					const block = object(value);
					if (block.type === "image") agentText("[图片]", messageId);
					if (block.type !== "text" || typeof block.text !== "string") continue;
					if (streamed.startsWith(block.text)) streamed = streamed.slice(block.text.length);
					else {
						agentText(
							block.text.startsWith(streamed) ? block.text.slice(streamed.length) : block.text,
							messageId,
						);
						streamed = "";
					}
				}
			}
		}
		const text = replay && message.type === "user" ? textContent(content) : "";
		if (replay && message.type === "user" && text)
			update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
		if (!Array.isArray(content)) return;
		for (const value of content) {
			const block = object(value);
			if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
				const input = object(block.input);
				const action = input.command ?? input.file_path;
				const oldText = block.name === "Edit" ? input.old_string : null;
				const newText = block.name === "Edit" ? input.new_string : block.name === "Write" ? input.content : null;
				const diff =
					typeof input.file_path === "string" &&
					typeof newText === "string" &&
					(oldText === null || typeof oldText === "string")
						? { type: "diff" as const, path: input.file_path, oldText, newText }
						: null;
				update({
					sessionUpdate: "tool_call",
					toolCallId: block.id,
					status: "in_progress",
					...(diff
						? {
								content: [diff],
								rawInput: { file_path: diff.path, old_string: diff.oldText, new_string: diff.newText },
							}
						: {}),
					title: typeof action === "string" ? `${block.name} · ${action}` : block.name,
					kind:
						block.name === "Bash"
							? "execute"
							: block.name === "Read"
								? "read"
								: ["Edit", "Write"].includes(block.name)
									? "edit"
									: "other",
				});
			}
			if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
				const output = textContent(block.content);
				update({
					sessionUpdate: "tool_call_update",
					toolCallId: block.tool_use_id,
					status: block.is_error ? "failed" : "completed",
					...(output ? { content: [{ type: "content", content: { type: "text", text: output } }] } : {}),
				});
			}
		}
	};
}

const questions = z
	.array(
		z.object({
			question: z.string().trim().min(1),
			multiSelect: z.boolean().optional(),
			options: z
				.array(z.object({ label: z.string().min(1), description: z.string().optional() }))
				.min(2)
				.max(4),
		}),
	)
	.min(1)
	.max(4);

// 只允许单次答复。SDK 的 control_response 落入子进程 stdin 后才允许待答中心结案。
export function createClaudeToolDecisions(
	taskId: string,
	handlers: AcpConnectionRuntimeHandlers,
	verify: () => Promise<void>,
	assertActive: () => void,
	executionMode: PermissionMode,
	planApproved: (id: string) => void,
) {
	const replies = new Map<string, (written: boolean) => void>();
	const deny = { behavior: "deny" as const, message: "此次请求未获授权。" };
	const canUseTool: CanUseTool = async (name, input, { signal, toolUseID }) => {
		if (!handlers.onNativeDecision || signal.aborted || !toolUseID || replies.has(toolUseID)) return deny;
		assertActive();
		const requestId = toolUseID;
		let claimed = false;
		let approvingPlan = false;
		const decision: NativeDecision = {
			requestId,
			kind: "tool_permission",
			promptMarkdown:
				"Claude 请求执行 " +
				name +
				"\n\n" +
				JSON.stringify(input, null, 2)
					.split("\n")
					.map((line) => `    ${line}`)
					.join("\n"),
			options: [
				{ optionId: "allow", kind: "allow_once", label: name === "ExitPlanMode" ? "批准计划并执行" : "允许本次" },
				{ optionId: "deny", kind: "reject_once", label: "拒绝" },
			],
			claim: async () => {
				if (claimed) throw new Error("Claude 请求已经答复。");
				if (signal.aborted || !replies.has(requestId)) throw new Error("Claude 请求已过期。");
				assertActive();
				await verify();
				assertActive();
				if (signal.aborted || !replies.has(requestId)) throw new Error("Claude 请求已过期。");
				claimed = true;
			},
		};
		if (name === "AskUserQuestion") {
			const parsed = questions.safeParse(input.questions);
			if (!parsed.success || new Set(parsed.data.map((q) => q.question)).size !== parsed.data.length) return deny;
			decision.kind = "elicitation_form";
			decision.promptMarkdown = "请回答 Claude 的问题";
			decision.options = [];
			decision.questions = parsed.data.map((q, index) => ({
				id: String(index),
				question: q.question,
				options: q.options,
				freeText: true,
				multiple: q.multiSelect === true,
			}));
		}
		const expire = () => replies.get(requestId)?.(false);
		decision.replyWritten = new Promise<boolean>((resolve) => {
			replies.set(requestId, (written) => {
				signal.removeEventListener("abort", expire);
				replies.delete(requestId);
				if (written && approvingPlan) planApproved(requestId);
				resolve(written);
				if (!written) handlers.onNativeRequestExpired?.(taskId, requestId);
			});
		});
		signal.addEventListener("abort", expire, { once: true });
		try {
			const answer = await handlers.onNativeDecision(taskId, decision);
			if (signal.aborted || !claimed || !replies.has(requestId) || answer.outcome !== "selected") return deny;
			assertActive();
			if (decision.questions) {
				const answers = Object.fromEntries(
					decision.questions.map((q) => [q.question, answer.answers?.[q.id]?.join(", ")]),
				);
				if (!Object.values(answers).every(Boolean)) return deny;
				return { behavior: "allow", updatedInput: { ...input, answers } };
			}
			if (answer.optionId !== "allow") return deny;
			if (name === "ExitPlanMode") {
				approvingPlan = true;
				return {
					behavior: "allow",
					updatedInput: input,
					updatedPermissions: [{ type: "setMode", mode: executionMode, destination: "session" }],
				};
			}
			return { behavior: "allow", updatedInput: input };
		} catch {
			expire();
			return deny;
		}
	};
	return {
		canUseTool,
		abort: () => {
			for (const reply of replies.values()) reply(false);
		},
		hasPending: () => replies.size > 0,
		// 仅提取请求 ID，不记录或存储答复正文。
		writer(chunk: Buffer) {
			if (!chunk.includes('"control_response"')) return;
			const frame = object(JSON.parse(chunk.toString("utf8")));
			if (frame.type !== "control_response") return;
			const response = object(object(frame.response).response);
			const id = response.toolUseID;
			if (response.behavior === "allow") {
				assertActive();
				if (typeof id !== "string" || !replies.has(id)) throw new Error("Claude 待答已撤销，未写入授权。");
			}
			if (typeof id === "string") return replies.get(id);
		},
	};
}
