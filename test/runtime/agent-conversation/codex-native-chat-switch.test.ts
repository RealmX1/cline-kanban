import { afterEach, describe, expect, it, vi } from "vitest";
import { readStoppedCodexSettings } from "../../../src/agent-conversation/codex-native-chat-switch";
import { disabledNativeChatReason } from "../../../src/agent-conversation/native-chat-availability";
import { nativeChatLoginWarning } from "../../../src/core/task-interruption";

const data = vi.hoisted(() => ({ completeLines: [] as string[], nextByteOffset: 10 }));
vi.mock("../../../src/agent-session-history/codex-transcript-read-source", () => ({
	readCodexTranscriptCompleteLines: async () => data,
	statCodexTranscriptReadSource: async () => ({ size: 10 }),
}));
afterEach(() => vi.unstubAllEnvs());
describe("通道接管的模式证据", () => {
	it("只认最后回合及后续已生效设置，未知模式拒绝接管", async () => {
		data.completeLines = [
			JSON.stringify({
				type: "turn_context",
				payload: {
					turn_id: "turn",
					model: "test",
					collaboration_mode: { mode: "plan", settings: { reasoning_effort: "high" } },
				},
			}),
		];
		expect(await readStoppedCodexSettings("/history", "id", "turn")).toEqual({
			mode: "plan",
			model: "test",
			effort: "high",
		});
		data.completeLines.push(
			JSON.stringify({
				type: "event_msg",
				payload: { type: "thread_settings_applied", thread_settings: { collaboration_mode: "default" } },
			}),
		);
		expect((await readStoppedCodexSettings("/history", "id", "turn")).mode).toBe("default");
		for (const reasoning_effort of ["low", null]) {
			data.completeLines.push(
				JSON.stringify({
					type: "event_msg",
					payload: { type: "thread_settings_applied", thread_settings: { reasoning_effort } },
				}),
			);
			expect((await readStoppedCodexSettings("/history", "id", "turn")).effort).toBe(reasoning_effort);
		}
		await expect(readStoppedCodexSettings("/history", "id", "other")).rejects.toThrow();
		data.completeLines.push(
			JSON.stringify({
				type: "event_msg",
				payload: { type: "thread_settings_applied", thread_settings: { collaboration_mode: "unknown" } },
			}),
		);
		await expect(readStoppedCodexSettings("/history", "id", "turn")).rejects.toThrow();
	});
	it("按 Agent 局部关闭新增能力，认证错误提示归属正确", () => {
		vi.stubEnv("KANBAN_DISABLED_NATIVE_CHAT_AGENTS", "codex, antigravity");
		expect(disabledNativeChatReason("codex")).toContain("停用");
		expect(disabledNativeChatReason("antigravity")).toContain("停用");
		expect(disabledNativeChatReason("claude")).toBeNull();
		expect(nativeChatLoginWarning("claude")).toContain("Claude Code");
		expect(nativeChatLoginWarning("antigravity")).toContain("Antigravity");
	});
});
