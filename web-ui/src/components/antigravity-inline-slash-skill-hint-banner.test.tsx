import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AntigravityInlineSlashSkillHintBanner } from "@/components/antigravity-inline-slash-skill-hint-banner";
import { AgentConversationChatComposer } from "@/components/detail-panels/agent-conversation-chat-composer";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeAgentId } from "@/runtime/types";

vi.mock("@/components/detail-panels/agent-conversation-chat-model-selector", () => ({
	AgentConversationChatModelSelector: () => null,
}));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		listWorkspaceFiles: { query: vi.fn(async () => ({ files: [] })) },
		listSlashCommands: { query: vi.fn(async () => ({ commands: [] })) },
	}),
}));

describe("AntigravityInlineSlashSkillHintBanner", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		vi.stubGlobal(
			"matchMedia",
			vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
		);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.unstubAllGlobals();
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
			previousActEnvironment;
	});

	it("renders only for antigravity and prepends non-destructively on click until the banner disappears", () => {
		function Harness({ targetAgentId }: { targetAgentId?: RuntimeAgentId | null }) {
			const [text, setText] = useState("commit and /base-branch-sync");
			return (
				<div>
					<pre data-value="">{text}</pre>
					<AntigravityInlineSlashSkillHintBanner targetAgentId={targetAgentId} text={text} onApplyText={setText} />
				</div>
			);
		}

		for (const nonAntigravityAgentId of [undefined, null, "claude", "codex"] as const) {
			act(() => {
				root.render(<Harness targetAgentId={nonAntigravityAgentId} />);
			});
			expect(container.querySelector("[data-antigravity-inline-slash-skill-hint]")).toBeNull();
		}

		act(() => {
			root.render(<Harness targetAgentId="antigravity" />);
		});
		const banner = container.querySelector("[data-antigravity-inline-slash-skill-hint]");
		expect(banner).not.toBeNull();
		expect(banner?.textContent).toContain("/base-branch-sync");

		const prependButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "前置到句首",
		);
		expect(prependButton).toBeTruthy();

		act(() => {
			prependButton?.click();
		});

		expect(container.querySelector("[data-value]")?.textContent).toBe(
			"/base-branch-sync\ncommit and /base-branch-sync",
		);
		expect(container.querySelector("[data-antigravity-inline-slash-skill-hint]")).toBeNull();
	});

	it("wires into AgentConversationChatComposer when targetAgentId is antigravity", () => {
		function ChatComposerHarness() {
			const [draft, setDraft] = useState("都提交都同步主干/base-branch-sync; cc部署暂不立刻进行");
			return (
				<TooltipProvider>
					<AgentConversationChatComposer
						taskId="task-agy"
						draft={draft}
						onDraftChange={setDraft}
						placeholder="Message the agent"
						mode="act"
						onModeChange={() => {}}
						canSend
						canCancel={false}
						onSend={() => {}}
						onCancel={() => {}}
						targetAgentId="antigravity"
					/>
				</TooltipProvider>
			);
		}

		act(() => {
			root.render(<ChatComposerHarness />);
		});

		const banner = container.querySelector("[data-antigravity-inline-slash-skill-hint]");
		expect(banner).not.toBeNull();
		const prependButton = banner?.querySelector("button");
		expect(prependButton?.textContent?.trim()).toBe("前置到句首");

		act(() => {
			prependButton?.click();
		});

		const textarea = container.querySelector("textarea");
		expect(textarea?.value).toBe("/base-branch-sync\n都提交都同步主干/base-branch-sync; cc部署暂不立刻进行");
		expect(container.querySelector("[data-antigravity-inline-slash-skill-hint]")).toBeNull();
	});

	it("wires into TaskPromptComposer only when targetAgentId is antigravity", () => {
		function TaskPromptHarness({ targetAgentId }: { targetAgentId?: RuntimeAgentId | null }) {
			const [value, setValue] = useState("commit and /base-branch-sync");
			return (
				<TooltipProvider>
					<TaskPromptComposer
						value={value}
						onValueChange={setValue}
						targetAgentId={targetAgentId}
						showAttachImageButton={false}
						showPseudoHtmlBlockInsertButton={false}
					/>
				</TooltipProvider>
			);
		}

		act(() => {
			root.render(<TaskPromptHarness targetAgentId="codex" />);
		});
		expect(container.querySelector("[data-antigravity-inline-slash-skill-hint]")).toBeNull();

		act(() => {
			root.render(<TaskPromptHarness targetAgentId="antigravity" />);
		});
		const banner = container.querySelector("[data-antigravity-inline-slash-skill-hint]");
		expect(banner).not.toBeNull();

		act(() => {
			banner?.querySelector("button")?.click();
		});
		expect(container.querySelector("textarea")?.value).toBe("/base-branch-sync\ncommit and /base-branch-sync");
		expect(container.querySelector("[data-antigravity-inline-slash-skill-hint]")).toBeNull();
	});
});
