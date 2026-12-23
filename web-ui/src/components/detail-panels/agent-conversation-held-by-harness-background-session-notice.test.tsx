import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentConversationHeldByHarnessBackgroundSessionNotice } from "@/components/detail-panels/agent-conversation-held-by-harness-background-session-notice";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";

function createSummaryHeldByClaudeCodeBackgroundSession(
	overrides: Partial<
		NonNullable<RuntimeTaskSessionSummary["agentNativeConversationHeldByHarnessBackgroundSessionObservation"]>
	> = {},
): RuntimeTaskSessionSummary {
	return {
		taskId: "99b7e",
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: "/tmp/worktrees/99b7e",
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: "error",
		exitCode: 1,
		lastHookAt: null,
		latestHookActivity: null,
		agentNativeConversationHeldByHarnessBackgroundSessionObservation: {
			harnessBackgroundSessionShortId: "bdd73afb",
			nativeSessionId: "bdd73afb-38f0-4ec6-8c4e-9c488e8667f1",
			reclaimBlockedReason: "background_session_input_box_has_unsent_text_or_is_hidden",
			automaticReclaimWatchActive: true,
			observedAt: 1,
			...overrides,
		},
	};
}

// AlertDialog 走 Radix Portal，挂在 document.body 上而不是测试容器里。
function findButtonInDocumentByLabel(label: string): HTMLButtonElement | null {
	return [...document.body.querySelectorAll("button")].find((button) => button.textContent?.trim() === label) ?? null;
}

describe("AgentConversationHeldByHarnessBackgroundSessionNotice", () => {
	let container: HTMLDivElement;
	let root: Root;
	const forceStopHarnessBackgroundSessionAndResumeHere = vi.fn(async () => {});

	beforeEach(() => {
		window.sessionStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		forceStopHarnessBackgroundSessionAndResumeHere.mockClear();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
		window.sessionStorage.clear();
	});

	function renderNotice(summary: RuntimeTaskSessionSummary | null, workspaceId = "workspace-a"): void {
		act(() => {
			root.render(
				<AgentConversationHeldByHarnessBackgroundSessionNotice
					workspaceId={workspaceId}
					summary={summary}
					isRestartingAgentSession={false}
					onForceStopHarnessBackgroundSessionAndResumeHere={forceStopHarnessBackgroundSessionAndResumeHere}
				/>,
			);
		});
	}

	function toggleNotice(label: "收起" | "展开"): void {
		const button = findButtonInDocumentByLabel(label);
		expect(button?.getAttribute("aria-expanded")).toBe(String(label === "收起"));
		act(() => button?.click());
	}

	it("renders nothing when the conversation is not held by a background session", () => {
		renderNotice({
			...createSummaryHeldByClaudeCodeBackgroundSession(),
			agentNativeConversationHeldByHarnessBackgroundSessionObservation: null,
		});
		expect(container.textContent).toBe("");
	});

	it("explains why it was not reclaimed and whether Kanban is still watching", () => {
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession());
		expect(container.textContent).toContain("bdd73afb");
		expect(container.textContent).toContain("外部编辑器");
		expect(container.textContent).toContain("Kanban 正在盯着它");
		expect(container.textContent).toContain("claude attach bdd73afb");

		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession({ automaticReclaimWatchActive: false }));
		expect(container.textContent).toContain("Kanban 已停止自动等待");
	});

	it.each([
		{ automaticReclaimWatchActive: true, status: "正在自动等待" },
		{ automaticReclaimWatchActive: false, status: "已停止自动等待" },
	])("can collapse and expand without taking over while $status", ({ automaticReclaimWatchActive, status }) => {
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession({ automaticReclaimWatchActive }));
		toggleNotice("收起");
		expect(container.textContent).toContain("bdd73afb");
		expect(container.textContent).toContain(status);
		expect(container.textContent).not.toContain("外部编辑器");
		expect(container.textContent).not.toContain("claude attach");
		expect(findButtonInDocumentByLabel("停止后台会话并在这里续跑")).toBeNull();
		toggleNotice("展开");
		expect(container.textContent).toContain("外部编辑器");
		expect(container.textContent).toContain("claude attach bdd73afb");
		expect(findButtonInDocumentByLabel("停止后台会话并在这里续跑")).not.toBeNull();
		expect(forceStopHarnessBackgroundSessionAndResumeHere).not.toHaveBeenCalled();
	});

	it("keeps the same warning collapsed across updates and remounts only for its workspace and session", () => {
		const summary = createSummaryHeldByClaudeCodeBackgroundSession();
		renderNotice(summary);
		toggleNotice("收起");
		renderNotice({ ...createSummaryHeldByClaudeCodeBackgroundSession(), updatedAt: 12 });
		expect(findButtonInDocumentByLabel("展开")).not.toBeNull();
		renderNotice(summary, "workspace-b");
		expect(findButtonInDocumentByLabel("收起")).not.toBeNull();
		renderNotice({ ...summary, taskId: "another-session" });
		expect(findButtonInDocumentByLabel("收起")).not.toBeNull();
		renderNotice(null);
		expect(container.textContent).toBe("");
		renderNotice(summary);
		toggleNotice("展开");
		renderNotice(null);
		renderNotice(summary);
		expect(findButtonInDocumentByLabel("收起")).not.toBeNull();
	});

	it.each([
		{ observedAt: 2 },
		{ reclaimBlockedReason: "background_session_waiting_for_user_decision" },
		{ automaticReclaimWatchActive: false },
		{ nativeSessionId: "bdd73afb-38f0-4ec6-8c4e-9c488e8667f2" },
		{ harnessBackgroundSessionShortId: "4acd3a90" },
	] as const)("expands again when the warning changes: %o", (change) => {
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession());
		toggleNotice("收起");
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession(change));
		expect(findButtonInDocumentByLabel("收起")).not.toBeNull();
		expect(container.textContent).toContain("claude attach");
	});

	it("still toggles if browser storage is unavailable", () => {
		vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
			throw new DOMException("Storage blocked", "SecurityError");
		});
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession());
		toggleNotice("收起");
		toggleNotice("展开");
		expect(container.textContent).toContain("外部编辑器");
	});

	it("retains focus and an open confirmation across status updates only for the same background session", () => {
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession());
		const toggle = findButtonInDocumentByLabel("收起");
		toggle?.focus();
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession({ automaticReclaimWatchActive: false }));
		expect(document.activeElement).toBe(toggle);
		act(() => findButtonInDocumentByLabel("停止后台会话并在这里续跑")?.click());
		renderNotice(
			createSummaryHeldByClaudeCodeBackgroundSession({
				observedAt: 2,
				reclaimBlockedReason: "background_session_waiting_for_user_decision",
			}),
		);
		expect(findButtonInDocumentByLabel("停止并在这里续跑")).not.toBeNull();
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession({ harnessBackgroundSessionShortId: "4acd3a90" }));
		expect(findButtonInDocumentByLabel("停止并在这里续跑")).toBeNull();
		expect(forceStopHarnessBackgroundSessionAndResumeHere).not.toHaveBeenCalled();
	});

	it("takes over only after the user confirms what will be lost", () => {
		renderNotice(createSummaryHeldByClaudeCodeBackgroundSession());
		act(() => {
			findButtonInDocumentByLabel("停止后台会话并在这里续跑")?.click();
		});
		expect(forceStopHarnessBackgroundSessionAndResumeHere).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("没提交的输入（包括外部编辑器里的草稿）会丢失");

		act(() => {
			findButtonInDocumentByLabel("停止并在这里续跑")?.click();
		});
		expect(forceStopHarnessBackgroundSessionAndResumeHere).toHaveBeenCalledTimes(1);
	});
});
