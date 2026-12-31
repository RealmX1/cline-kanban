import { recordLatency } from "../diagnostics/performance-window";
import { readNativeProtocolRecord } from "./codex-native-conversation-event-projection";

// 只在一次 turn/start 的通知路径使用。回执可能晚于首条消息甚至完成事件。
export function measureCodexTurn() {
	const start = performance.now();
	let first: number | undefined;
	let completed: number | undefined;
	let confirmedId: string | undefined;
	const tools = new Set<string>();
	const pending = new Map<string, { first?: number; completed?: number; tools: Map<string, unknown> }>();
	function tool(id: string, ms: unknown) {
		if (tools.size >= 1024 || tools.has(id)) return;
		tools.add(id);
		recordLatency("codexTool", ms);
	}
	return {
		observe(method: string, p: Record<string, unknown>) {
			const end = method === "turn/completed";
			const id = end ? readNativeProtocolRecord(p.turn).id : p.turnId;
			if (typeof id !== "string" || (confirmedId !== undefined && confirmedId !== id)) return;
			if (!end && method !== "item/completed" && method !== "item/agentMessage/delta") return;
			if (method === "item/agentMessage/delta" && first !== undefined) return;
			const elapsed = performance.now() - start;
			let early = pending.get(id);
			if (confirmedId === undefined && !early) {
				if (pending.size >= 4) {
					const oldest = pending.keys().next();
					if (!oldest.done) pending.delete(oldest.value);
				}
				early = { tools: new Map() };
				pending.set(id, early);
			}
			if (end) {
				if (early) early.completed ??= elapsed;
				else completed ??= elapsed;
				return;
			}
			const item = readNativeProtocolRecord(p.item);
			if (
				method === "item/completed" &&
				["commandExecution", "mcpToolCall", "dynamicToolCall"].includes(String(item.type)) &&
				typeof item.id === "string"
			) {
				if (early) {
					if (early.tools.size < 1024 && !early.tools.has(item.id)) early.tools.set(item.id, item.durationMs);
				} else tool(item.id, item.durationMs);
				return;
			}
			const text =
				method === "item/agentMessage/delta"
					? p.delta
					: item.type === "agentMessage" || item.type === "plan"
						? item.text
						: null;
			if (typeof text === "string" && text.trim()) {
				if (early) early.first ??= elapsed;
				else first ??= elapsed;
			}
		},
		accepted(id: string) {
			confirmedId = id;
			recordLatency("codexAccept", performance.now() - start);
			const early = pending.get(id);
			if (early) {
				first = early.first;
				completed = early.completed;
				for (const [key, ms] of early.tools) tool(key, ms);
			}
			pending.clear();
		},
		finish(status: unknown) {
			if (status === "completed" && first !== undefined) recordLatency("codexFirstMessage", first);
			recordLatency(
				status === "completed" ? "codexTurn" : status === "interrupted" ? "codexInterrupted" : "codexFailed",
				completed,
			);
		},
	};
}
