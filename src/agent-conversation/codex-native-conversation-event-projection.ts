import type { AcpSessionNotification, AcpToolCallStatus } from "../acp-client-session/acp-protocol-boundary";

export function readNativeProtocolRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

// 文件审批通常只有 itemId。时间线和审批共用同一份变更，缺少任一目标或内容时不得授权。
export function describeCodexFileChanges(value: unknown) {
	if (!Array.isArray(value) || !value.length) return null;
	const paths: string[] = [];
	const changes: string[] = [];
	for (const entry of value) {
		const { path, kind, diff } = readNativeProtocolRecord(entry);
		if (typeof path !== "string" || !path.trim() || typeof diff !== "string") return null;
		paths.push(path);
		changes.push(`${JSON.stringify(path)} ${JSON.stringify(kind ?? "")}\n${diff}`);
	}
	return { title: `文件修改 · ${paths.join("、")}`, text: changes.join("\n\n") };
}

export function projectCodexNativeNotification(
	sessionId: string,
	method: string,
	parameters: Record<string, unknown>,
): AcpSessionNotification[] {
	if (parameters.threadId !== sessionId) return [];
	if (
		(method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta") &&
		typeof parameters.delta === "string"
	) {
		return [
			{
				sessionId,
				update: {
					sessionUpdate: method === "item/agentMessage/delta" ? "agent_message_chunk" : "agent_thought_chunk",
					messageId: typeof parameters.itemId === "string" ? parameters.itemId : undefined,
					content: { type: "text", text: parameters.delta },
				},
			},
		];
	}
	if (method === "turn/plan/updated" && Array.isArray(parameters.plan)) {
		return [
			{
				sessionId,
				update: {
					sessionUpdate: "plan",
					entries: parameters.plan.map((value) => {
						const step = readNativeProtocolRecord(value);
						return {
							content: String(step.step ?? ""),
							priority: "medium",
							status:
								step.status === "completed"
									? "completed"
									: step.status === "inProgress"
										? "in_progress"
										: "pending",
						};
					}),
				},
			},
		];
	}
	if (method !== "item/started" && method !== "item/completed") return [];
	const item = readNativeProtocolRecord(parameters.item);
	if (typeof item.id !== "string") return [];
	if (item.type === "userMessage" && Array.isArray(item.content)) {
		const text = item.content
			.map((value) => {
				const block = readNativeProtocolRecord(value);
				if (block.type === "text" || block.type === "input_text")
					return typeof block.text === "string" ? block.text : "";
				return ["image", "localImage", "input_image"].includes(String(block.type)) ? "[图片]" : "";
			})
			.filter(Boolean)
			.join("\n");
		return text
			? [{ sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } } }]
			: [];
	}
	if (item.type === "reasoning" && Array.isArray(item.summary) && method === "item/completed") {
		const text = item.summary.filter((s) => typeof s === "string").join("\n");
		return text
			? [
					{
						sessionId,
						update: { sessionUpdate: "agent_thought_chunk", messageId: item.id, content: { type: "text", text } },
					},
				]
			: [];
	}
	if (
		![
			"commandExecution",
			"fileChange",
			"mcpToolCall",
			"dynamicToolCall",
			"webSearch",
			"collabAgentToolCall",
		].includes(String(item.type))
	)
		return [];
	const status: AcpToolCallStatus =
		item.status === "failed" || item.status === "declined"
			? "failed"
			: method === "item/completed"
				? "completed"
				: "in_progress";
	const files = item.type === "fileChange" ? describeCodexFileChanges(item.changes) : null;
	const output = files?.text ?? item.aggregatedOutput;
	return [
		{
			sessionId,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: item.id,
				title: files?.title ?? String(item.command ?? item.tool ?? item.type),
				kind: item.type === "commandExecution" ? "execute" : item.type === "fileChange" ? "edit" : "other",
				status,
				rawInput: { command: item.command, cwd: item.cwd },
				...(typeof output === "string"
					? {
							content: [{ type: "content" as const, content: { type: "text" as const, text: output } }],
						}
					: {}),
				rawOutput: {
					...(files && Array.isArray(item.changes)
						? {
								changes: item.changes.map((c) => {
									const { path, kind, diff } = readNativeProtocolRecord(c);
									return { path, kind, diff };
								}),
							}
						: {}),
					...Object.fromEntries(
						Object.entries(item).filter(([key]) =>
							[
								"id",
								"type",
								"command",
								"cwd",
								"status",
								"aggregatedOutput",
								"exitCode",
								"durationMs",
								"tool",
								"server",
							].includes(key),
						),
					),
				},
			},
		},
	];
}
