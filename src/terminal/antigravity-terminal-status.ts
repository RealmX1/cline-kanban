import type { SessionTransitionEvent } from "./session-state-machine";

const UUID_PATTERN = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const TITLE_PREFIX = "kanban-agy";

export function isAntigravityConversationId(value: string): boolean {
	return UUID_PATTERN.test(value);
}

// agy runs this command with the documented title payload on stdin. Keep account, path and
// conversation content out of the title stream. The incarnation ties it to this task's PTY.
export const ANTIGRAVITY_TITLE_CALLBACK_SCRIPT = `
const { readFileSync } = require("node:fs");
try {
   const payload = JSON.parse(readFileSync(0, "utf8"));
   const state = payload.tool_confirmation_pending === true ? "permission" : payload.agent_state;
   const conversationId = payload.conversation_id;
   if (payload.product === "antigravity" && typeof state === "string" && /^[a-z_]+$/.test(state) &&
       (conversationId === "" || (typeof conversationId === "string" && ${UUID_PATTERN}.test(conversationId)))) {
      process.stdout.write(["${TITLE_PREFIX}", process.argv[2], state, conversationId || "-"].join(" "));
   }
} catch {
   // A malformed or absent state has no status to report.
}
`;

export interface AntigravityTerminalStatus {
	// A ready composer with no conversation clears the binding. Other ID-less states
	// can occur while a conversation is loading and carry no identity information.
	nativeSessionId: string | null | undefined;
	terminalState: string;
	event: SessionTransitionEvent | null;
}

export function readAntigravityTerminalStatus(
	title: string,
	runtimeSessionIncarnationId: string,
): AntigravityTerminalStatus | null {
	const [prefix, incarnation, state, id, ...extra] = title.split(" ");
	if (
		prefix !== TITLE_PREFIX ||
		incarnation !== runtimeSessionIncarnationId ||
		!id ||
		extra.length > 0 ||
		(id !== "-" && !isAntigravityConversationId(id))
	)
		return null;
	const nativeSessionId = id === "-" ? (state === "idle" ? null : undefined) : id;
	switch (state) {
		case "initializing":
			return { nativeSessionId, terminalState: state, event: null };
		case "working":
		case "tool_use":
			return { nativeSessionId, terminalState: state, event: { type: "hook.to_in_progress" } };
		case "authenticating":
		case "reviewing":
			return {
				nativeSessionId,
				terminalState: state,
				event: { type: "agent.terminal-status-user-turn", reviewReason: "attention" },
			};
		case "permission":
			return {
				nativeSessionId,
				terminalState: state,
				event: {
					type: "agent.terminal-status-user-turn",
					reviewReason: "attention",
					userTurnKindOverride: "permission",
				},
			};
		case "error":
			return {
				nativeSessionId,
				terminalState: state,
				event: { type: "agent.terminal-status-user-turn", reviewReason: "error" },
			};
		case "idle":
			return {
				nativeSessionId,
				terminalState: state,
				event: { type: "agent.terminal-status-user-turn", reviewReason: "hook" },
			};
		default:
			return null;
	}
}
