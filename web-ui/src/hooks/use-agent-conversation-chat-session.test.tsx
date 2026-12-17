import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	type AgentConversationChatMessage,
	useAgentConversationChatSession,
} from "@/hooks/use-agent-conversation-chat-session";
import type { RuntimeTaskImage, RuntimeTaskSessionMode } from "@/runtime/types";

interface HookSnapshot {
	messages: AgentConversationChatMessage[];
	messageIds: string[];
	lastMessageContent: string | null;
	lastMessageHookEvent: string | null;
	error: string | null;
	isSending: boolean;
	sendMessage: (
		text: string,
		options?: { mode?: RuntimeTaskSessionMode; images?: RuntimeTaskImage[] },
	) => Promise<boolean>;
	showAcceptedMessage: (message: AgentConversationChatMessage | null) => void;
}

function createDeferred<T>() {
	let resolve: (value: T) => void = () => {};
	let reject: (error: unknown) => void = () => {};
	const promise = new Promise<T>((nextResolve, nextReject) => {
		resolve = nextResolve;
		reject = nextReject;
	});
	return {
		promise,
		resolve,
		reject,
	};
}

function HookHarness({
	taskId,
	onSendMessage,
	onLoadMessages,
	incomingMessages,
	incomingMessage,
	onSnapshot,
}: {
	taskId: string;
	onSendMessage?: (
		taskId: string,
		text: string,
		options?: { mode?: RuntimeTaskSessionMode; images?: RuntimeTaskImage[] },
	) => Promise<{ ok: boolean; message?: string; chatMessage?: AgentConversationChatMessage | null }>;
	onLoadMessages?: (taskId: string) => Promise<AgentConversationChatMessage[] | null>;
	incomingMessages?: AgentConversationChatMessage[] | null;
	incomingMessage?: AgentConversationChatMessage | null;
	onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
	const state = useAgentConversationChatSession({
		taskId,
		onSendMessage,
		onLoadMessages,
		incomingMessages,
		incomingMessage,
	});

	useEffect(() => {
		const lastMessage = state.messages.at(-1);
		onSnapshot({
			messages: state.messages,
			messageIds: state.messages.map((message) => message.id),
			lastMessageContent: lastMessage?.content ?? null,
			lastMessageHookEvent: lastMessage?.meta?.hookEventName ?? null,
			error: state.error,
			isSending: state.isSending,
			sendMessage: state.sendMessage,
			showAcceptedMessage: state.showAcceptedMessage,
		});
	}, [onSnapshot, state.error, state.isSending, state.messages, state.sendMessage, state.showAcceptedMessage]);

	return null;
}

describe("useAgentConversationChatSession", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("受理后重读历史期间切到另一张卡，旧卡的消息不会混进来", async () => {
		const snapshots: HookSnapshot[] = [];
		const onSnapshot = (snapshot: HookSnapshot) => snapshots.push(snapshot);
		const reread = createDeferred<AgentConversationChatMessage[] | null>();
		let loadsOfFirstTask = 0;
		const onLoadMessages = async (taskId: string) =>
			taskId === "task-1" && ++loadsOfFirstTask > 1 ? await reread.promise : [];
		const render = async (taskId: string) =>
			await act(async () =>
				root.render(<HookHarness taskId={taskId} onLoadMessages={onLoadMessages} onSnapshot={onSnapshot} />),
			);
		await render("task-1");
		const showAcceptedOfFirstTask = snapshots.at(-1)?.showAcceptedMessage;
		await act(async () => showAcceptedOfFirstTask?.(null));
		expect(loadsOfFirstTask).toBe(2);
		await render("task-2");
		const message: AgentConversationChatMessage = {
			id: "old",
			role: "user",
			content: "旧卡的消息",
			createdAt: 1,
		};
		await act(async () => reread.resolve([message]));
		await act(async () => showAcceptedOfFirstTask?.(message));
		expect(snapshots.at(-1)?.messageIds).toEqual([]);
	});

	it("appends incoming stream messages and updates existing messages by id", async () => {
		const initialMessage: AgentConversationChatMessage = {
			id: "initial",
			role: "assistant",
			content: "Initial response",
			createdAt: 1,
		};
		const streamedMessage: AgentConversationChatMessage = {
			id: "streamed",
			role: "assistant",
			content: "Stream update",
			createdAt: 2,
		};
		const onLoadMessages = vi.fn(async () => [initialMessage]);
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["initial"]);

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessage={streamedMessage}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["initial", "streamed"]);
		expect(snapshots.at(-1)?.lastMessageContent).toBe("Stream update");

		const streamedMessageUpdate: AgentConversationChatMessage = {
			...streamedMessage,
			content: "Stream update (continued)",
		};

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessage={streamedMessageUpdate}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["initial", "streamed"]);
		expect(snapshots.at(-1)?.lastMessageContent).toBe("Stream update (continued)");
	});

	it("updates existing message when only meta changes", async () => {
		const toolStart: AgentConversationChatMessage = {
			id: "tool-1",
			role: "tool",
			content: "Tool: Read",
			createdAt: 2,
			meta: {
				hookEventName: "tool_call_start",
				toolName: "Read",
				toolCallId: "call-1",
				streamType: "tool",
			},
		};
		const onLoadMessages = vi.fn(async () => [toolStart]);
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.lastMessageHookEvent).toBe("tool_call_start");

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessage={{
						...toolStart,
						meta: {
							...toolStart.meta,
							hookEventName: "tool_call_end",
						},
					}}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["tool-1"]);
		expect(snapshots.at(-1)?.lastMessageHookEvent).toBe("tool_call_end");
	});

	it("returns the same messages array reference when the incoming message is reference-identical", async () => {
		const message: AgentConversationChatMessage = {
			id: "message-1",
			role: "assistant",
			content: "Hello",
			createdAt: 1,
			meta: {
				hookEventName: "tool_call_start",
				toolName: "Read",
			},
		};
		const onLoadMessages = vi.fn(async () => [message]);
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		const baselineMessages = snapshots.at(-1)?.messages;
		expect(snapshots.at(-1)?.messageIds).toEqual(["message-1"]);

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessage={message}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["message-1"]);
		expect(snapshots.at(-1)?.messages).toBe(baselineMessages);
	});

	it("appends the returned chat message after send without reloading history", async () => {
		const onLoadMessages = vi.fn(async () => []);
		const onSendMessage = vi.fn(async () => ({
			ok: true,
			chatMessage: {
				id: "sent-1",
				role: "user" as const,
				content: "Hello",
				createdAt: 3,
			},
		}));
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onSendMessage={onSendMessage}
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		await act(async () => {
			await snapshots.at(-1)?.sendMessage("Hello", { mode: "plan" });
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["sent-1"]);
		expect(snapshots.at(-1)?.lastMessageContent).toBe("Hello");
		expect(onSendMessage).toHaveBeenCalledWith("task-1", "Hello", { mode: "plan" });
		expect(onLoadMessages).toHaveBeenCalledTimes(1);
	});

	it("forwards attached images through the send callback", async () => {
		const onLoadMessages = vi.fn(async () => []);
		const onSendMessage = vi.fn(async () => ({ ok: true }));
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onSendMessage={onSendMessage}
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		await act(async () => {
			await snapshots.at(-1)?.sendMessage("Hello", {
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
			});
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "Hello", {
			images: [
				{
					id: "img-1",
					data: "abc123",
					mimeType: "image/png",
				},
			],
		});
	});

	it("allows image-only messages through the send callback", async () => {
		const onLoadMessages = vi.fn(async () => []);
		const onSendMessage = vi.fn(async () => ({ ok: true }));
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onSendMessage={onSendMessage}
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		await act(async () => {
			await snapshots.at(-1)?.sendMessage("   ", {
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
			});
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "", {
			images: [
				{
					id: "img-1",
					data: "abc123",
					mimeType: "image/png",
				},
			],
		});
	});

	it("merges late-loaded history with streamed messages that arrived first", async () => {
		const deferredLoad = createDeferred<AgentConversationChatMessage[] | null>();
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={() => deferredLoad.promise}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={() => deferredLoad.promise}
					incomingMessage={{
						id: "streamed-1",
						role: "assistant",
						content: "Streaming first",
						createdAt: 2,
					}}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["streamed-1"]);

		await act(async () => {
			deferredLoad.resolve([
				{
					id: "loaded-1",
					role: "assistant",
					content: "Loaded history",
					createdAt: 1,
				},
			]);
			await deferredLoad.promise;
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["loaded-1", "streamed-1"]);
		expect(snapshots.at(-1)?.lastMessageContent).toBe("Streaming first");
	});

	it("clears stale messages when switching to another task", async () => {
		const onLoadMessages = vi.fn(async (taskId: string) => {
			if (taskId === "task-1") {
				return [
					{
						id: "task-1-message",
						role: "assistant" as const,
						content: "Task one",
						createdAt: 1,
					},
				];
			}
			return [
				{
					id: "task-2-message",
					role: "assistant" as const,
					content: "Task two",
					createdAt: 2,
				},
			];
		});
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["task-1-message"]);

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-2"
					onLoadMessages={onLoadMessages}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["task-2-message"]);
		expect(snapshots.at(-1)?.lastMessageContent).toBe("Task two");
	});

	it("clears local messages when incomingMessages transitions to an explicit empty array", async () => {
		const loadedMessages: AgentConversationChatMessage[] = [
			{
				id: "loaded-1",
				role: "user",
				content: "Hello",
				createdAt: 1,
			},
			{
				id: "loaded-2",
				role: "assistant",
				content: "Hi there",
				createdAt: 2,
			},
		];
		const onLoadMessages = vi.fn(async () => loadedMessages);
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessages={null}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["loaded-1", "loaded-2"]);

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessages={[]}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual([]);
	});

	it("preserves loaded history across rerenders when incomingMessages stays null", async () => {
		const loadedMessages: AgentConversationChatMessage[] = [
			{
				id: "loaded-1",
				role: "user",
				content: "Hello",
				createdAt: 1,
			},
			{
				id: "loaded-2",
				role: "assistant",
				content: "Hi there",
				createdAt: 2,
			},
		];
		const onLoadMessages = vi.fn(async () => loadedMessages);
		const snapshots: HookSnapshot[] = [];

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessages={null}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["loaded-1", "loaded-2"]);

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-1"
					onLoadMessages={onLoadMessages}
					incomingMessages={null}
					onSnapshot={(snapshot) => snapshots.push(snapshot)}
				/>,
			);
			await Promise.resolve();
		});

		expect(snapshots.at(-1)?.messageIds).toEqual(["loaded-1", "loaded-2"]);
	});
});
