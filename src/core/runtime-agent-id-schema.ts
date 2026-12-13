import { z } from "zod";

export const runtimeAgentIdSchema = z.enum([
	"claude",
	"codex",
	"gemini",
	"opencode",
	"droid",
	"kiro",
	"cline",
	"cursor",
	"kimi",
	// oh-my-pi（CLI 名 omp）。它不是 PTY 终端 agent：Kanban 通过 ACP（Agent Client Protocol,
	// JSON-RPC over stdio）与 `omp acp` 通话，会话状态由结构化 SessionUpdate 驱动而非刮 TUI。
	// 见 src/acp-client-session/。
	"omp",
	"antigravity",
]);
export type RuntimeAgentId = z.infer<typeof runtimeAgentIdSchema>;
