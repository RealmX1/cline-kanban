import { describe, expect, it } from "vitest";

import type { RuntimeTaskAgentSessionInitialization } from "../../../src/core/api-contract";
import { buildTaskAgentSessionInitialization } from "../../../src/core/task-card-field-patch-resolution";

const CLAUDE_SESSION_INITIALIZATION: RuntimeTaskAgentSessionInitialization = {
	sourceAgentId: "claude",
	sourceSessionId: "11111111-2222-4333-8444-555555555555",
	sourceSessionReuseMode: "resume_existing_session",
};

describe("buildTaskAgentSessionInitialization for task update", () => {
	it("keeps the existing initialization when neither the agent nor initialization arguments change", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: undefined,
				sourceSessionId: undefined,
				sourceSessionReuseMode: undefined,
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toBeUndefined();
	});

	it("keeps the existing initialization when the explicit agent still matches its source", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: "claude",
				sourceSessionId: undefined,
				sourceSessionReuseMode: undefined,
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toBeUndefined();
	});

	it("clears the existing initialization when an explicit agent no longer matches its source", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: "codex",
				sourceSessionId: undefined,
				sourceSessionReuseMode: undefined,
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toBeNull();
	});

	it("clears the existing initialization when the explicit agent is reset to the workspace default", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: null,
				sourceSessionId: undefined,
				sourceSessionReuseMode: undefined,
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toBeNull();
	});

	it("uses an explicitly supplied session ID when switching to another supported agent", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: "codex",
				sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				sourceSessionReuseMode: "fork_existing_session",
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toEqual({
			sourceAgentId: "codex",
			sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
			sourceSessionReuseMode: "fork_existing_session",
		});
	});

	it("uses the task agent for an explicit session ID when --agent-id is omitted", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: undefined,
				sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				sourceSessionReuseMode: "fork_existing_session",
				existingTaskAgentId: "codex",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toEqual({
			sourceAgentId: "codex",
			sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
			sourceSessionReuseMode: "fork_existing_session",
		});
	});

	it("updates the reuse mode while retaining a matching existing session ID", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: undefined,
				sourceSessionId: undefined,
				sourceSessionReuseMode: "fork_existing_session",
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toEqual({
			sourceAgentId: "claude",
			sourceSessionId: CLAUDE_SESSION_INITIALIZATION.sourceSessionId,
			sourceSessionReuseMode: "fork_existing_session",
		});
	});

	it("honors an explicit inherit request by clearing the initialization", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: "claude",
				sourceSessionId: null,
				sourceSessionReuseMode: undefined,
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toBeNull();
	});

	it("builds Antigravity fork_existing_session initialization for task create/update", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: "antigravity",
				sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				sourceSessionReuseMode: "fork_existing_session",
				existingTaskAgentId: "antigravity",
				existing: undefined,
			}),
		).toEqual({
			sourceAgentId: "antigravity",
			sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
			sourceSessionReuseMode: "fork_existing_session",
		});
	});

	it("rejects switching agents while only changing the old session reuse mode", () => {
		expect(() =>
			buildTaskAgentSessionInitialization({
				agentId: "codex",
				sourceSessionId: undefined,
				sourceSessionReuseMode: "fork_existing_session",
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toThrow(
			"Changing the session reuse mode while switching agents also requires --agent-session-initialization-id.",
		);
	});

	it("fails closed when creating with an explicit session ID but omitting the reuse mode", () => {
		expect(() =>
			buildTaskAgentSessionInitialization({
				agentId: "antigravity",
				sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				sourceSessionReuseMode: undefined,
			}),
		).toThrow(/--agent-session-initialization-mode/);
	});

	it("fails closed for Cursor with a Cursor-specific hint when session ID is given without reuse mode", () => {
		expect(() =>
			buildTaskAgentSessionInitialization({
				agentId: "cursor",
				sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				sourceSessionReuseMode: undefined,
			}),
		).toThrow(/Cursor only supports resume_existing_session/);
	});

	it("fails closed when updating with an explicit session ID but omitting the reuse mode even when existing config is present", () => {
		expect(() =>
			buildTaskAgentSessionInitialization({
				agentId: undefined,
				sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				sourceSessionReuseMode: undefined,
				existingTaskAgentId: "claude",
				existing: CLAUDE_SESSION_INITIALIZATION,
			}),
		).toThrow(/--agent-session-initialization-mode/);
	});

	it("does not carry old session working directory metadata when switching to a different session ID", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: "codex",
				sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				sourceSessionReuseMode: "fork_existing_session",
				existingTaskAgentId: "codex",
				existing: {
					sourceAgentId: "codex",
					sourceSessionId: "11111111-2222-4333-8444-555555555555",
					sourceSessionReuseMode: "resume_existing_session",
					sourceSessionWorkingDirectoryPath: "/tmp/old-worktree",
					codexConversationStorageHomeDirectoryPath: "/tmp/old-codex-home",
				},
			}),
		).toEqual({
			sourceAgentId: "codex",
			sourceSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
			sourceSessionReuseMode: "fork_existing_session",
		});
	});

	it("preserves working directory metadata when updating only the reuse mode of the same session", () => {
		expect(
			buildTaskAgentSessionInitialization({
				agentId: undefined,
				sourceSessionId: undefined,
				sourceSessionReuseMode: "fork_existing_session",
				existingTaskAgentId: "codex",
				existing: {
					sourceAgentId: "codex",
					sourceSessionId: "11111111-2222-4333-8444-555555555555",
					sourceSessionReuseMode: "resume_existing_session",
					sourceSessionWorkingDirectoryPath: "/tmp/kept-worktree",
					codexConversationStorageHomeDirectoryPath: "/tmp/kept-codex-home",
				},
			}),
		).toEqual({
			sourceAgentId: "codex",
			sourceSessionId: "11111111-2222-4333-8444-555555555555",
			sourceSessionReuseMode: "fork_existing_session",
			sourceSessionWorkingDirectoryPath: "/tmp/kept-worktree",
			codexConversationStorageHomeDirectoryPath: "/tmp/kept-codex-home",
		});
	});
});

// 「把卡片上持久化的会话初始化带进启动请求」的断言迁到了
// test/runtime/core/task-session-start-request-from-board-card.test.ts（CLI 与浏览器共用的构造函数）。
