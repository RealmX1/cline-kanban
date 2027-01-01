import { act, createRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AgentConversationChatPanel,
	type AgentConversationChatPanelHandle,
} from "@/components/detail-panels/agent-conversation-chat-panel";
import { nativeChatSessionStatus } from "@/components/native-chat-session-status";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AgentConversationChatMessage } from "@/hooks/use-agent-conversation-chat-session";
import type { RuntimeTaskHookActivity, RuntimeTaskSessionSummary } from "@/runtime/types";
import { taskMessageDraftDelivery } from "@/state/task-message-draft-delivery";
import { taskMessageDraftSession } from "@/state/task-message-draft-session";
import { resetWorkspaceMetadataStore, setTaskWorkspaceSnapshot } from "@/stores/workspace-metadata-store";

function createSummary(
	state: RuntimeTaskSessionSummary["state"],
	latestHookActivity: RuntimeTaskHookActivity | null = null,
	overrides: Partial<RuntimeTaskSessionSummary> = {},
): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state,
		agentId: "omp",
		sessionTransport: "acp_stdio_subprocess",
		workspacePath: "/tmp/worktree",
		pid: null,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

function renderPanel(root: Root, panel: ReactElement): void {
	root.render(<TooltipProvider>{panel}</TooltipProvider>);
}

async function openTaskActionsMenu(container: HTMLElement): Promise<HTMLElement> {
	const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="任务操作"]');
	expect(trigger).not.toBeNull();
	await act(async () => trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
	const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="任务操作"]');
	expect(menu).not.toBeNull();
	return menu!;
}

function getMessageList(container: HTMLElement): HTMLDivElement {
	const messageList = container.querySelector("div.overflow-y-auto");
	expect(messageList).toBeInstanceOf(HTMLDivElement);
	if (!(messageList instanceof HTMLDivElement)) {
		throw new Error("Expected chat message list.");
	}
	return messageList;
}

function mockScrollMetrics(
	element: HTMLDivElement,
	initialValues: { scrollHeight: number; clientHeight: number; scrollTop: number },
): {
	getScrollTop: () => number;
	setScrollHeight: (value: number) => void;
	setScrollTop: (value: number) => void;
} {
	let currentScrollHeight = initialValues.scrollHeight;
	const currentClientHeight = initialValues.clientHeight;
	let currentScrollTop = initialValues.scrollTop;

	Object.defineProperty(element, "scrollHeight", {
		configurable: true,
		get: () => currentScrollHeight,
	});
	Object.defineProperty(element, "clientHeight", {
		configurable: true,
		get: () => currentClientHeight,
	});
	Object.defineProperty(element, "scrollTop", {
		configurable: true,
		get: () => currentScrollTop,
		set: (value: number) => {
			currentScrollTop = value;
		},
	});

	return {
		getScrollTop: () => currentScrollTop,
		setScrollHeight: (value: number) => {
			currentScrollHeight = value;
		},
		setScrollTop: (value: number) => {
			currentScrollTop = value;
		},
	};
}

describe("AgentConversationChatPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		resetWorkspaceMetadataStore();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		act(() => {
			root.unmount();
		});
		resetWorkspaceMetadataStore();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	const reclaimed = () =>
		createSummary("awaiting_review", null, {
			agentId: "codex",
			sessionTransport: "codex_app_server_subprocess",
			runtimeSessionIncarnationId: "g1",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "thread",
				transcriptPath: null,
				observedAt: 1,
			},
			mode: "plan",
			turnOwner: "user",
			userTurnKind: "review",
			liveness: "exited",
			agentSessionRuntimeReclamationOutcome: {
				runtimeSessionIncarnationId: "g1",
				sessionTransport: "codex_app_server_subprocess",
				reclamationTrigger: "response_generation_grace_period_expired",
				attemptedAt: 3,
				completedAt: 4,
				rootProcessExitConfirmed: true,
				descendantProcessesExitConfirmed: true,
				survivingDescendantPids: [],
				usedForcefulEscalation: false,
				releasedResources: [],
				failureReason: null,
				nextRetryAt: null,
			},
		});
	it("仅同代同通道且退出证据完整的会话标为已回收，停止和断线不能唤醒", () => {
		const summary = reclaimed();
		const view = (s: RuntimeTaskSessionSummary) => nativeChatSessionStatus(s, 99999);
		expect(view(summary)).toMatchObject({ label: "等待你回复 · 已回收", canCheckWake: true });
		expect(view({ ...summary, runtimeSessionIncarnationId: "g2" })?.label).toBe("等待你回复 · 已退出");
		expect(view({ ...summary, sessionTransport: "pty_terminal" })).toBeNull();
		expect(view({ ...summary, userTurnKind: "plan_review" })?.canCheckWake).toBe(false);
		expect(
			view({
				...summary,
				liveness: "live",
				agentConversationPromptSubmissionAcceptance: {
					status: "unconfirmed",
					eventId: "test",
					attemptedAtMs: 123,
					runtimeSessionIncarnationId: "g1",
					nativeSessionId: "thread",
				},
			})?.block,
		).toContain("核对");
		expect(view({ ...summary, liveness: "interrupted" })?.canCheckWake).toBe(false);
		expect(nativeChatSessionStatus(summary, 99999, true)).toMatchObject({ label: "连接中断", canResume: false });
		const outcome = summary.agentSessionRuntimeReclamationOutcome;
		if (!outcome) throw new Error("缺少回收记录");
		expect(
			view({ ...summary, agentSessionRuntimeReclamationOutcome: { ...outcome, survivingDescendantPids: [42] } }),
		).toMatchObject({ label: "正在核验退出", canResume: false });
	});
	it("原生会话回收后保留编辑，显式恢复不发送，待审批时锁定手动模式切换", async () => {
		const run = vi.fn().mockResolvedValue({ ok: true });
		const send = vi.fn();
		const render = async (summary: RuntimeTaskSessionSummary) =>
			act(async () =>
				renderPanel(
					root,
					<AgentConversationChatPanel
						taskId="task-1"
						agentId="codex"
						summary={summary}
						onNativeSummary={vi.fn()}
						onLoadMessages={async () => []}
						onSendMessage={send}
						sessionControl={{ action: "restart", run }}
					/>,
				),
			);
		await render(reclaimed());
		expect(container.textContent).toContain("已回收");
		const resume = Array.from(container.querySelectorAll("button")).find((el) => el.textContent === "恢复原会话");
		expect(resume?.disabled).toBe(false);
		expect(container.querySelector("textarea")?.disabled).toBe(false);
		await act(async () => resume?.click());
		expect(run).toHaveBeenCalledTimes(1);
		expect(send).not.toHaveBeenCalled();
		await render({ ...reclaimed(), liveness: "live", userTurnKind: "plan_review", nativePlanDecisionId: "current" });
		expect(container.textContent).toContain("等待审批计划");
		expect(container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.disabled).toBe(true);
	});
	it.each([
		["codex", "codex_app_server_subprocess"],
		["claude", "claude_agent_sdk_subprocess"],
		["antigravity", "acp_stdio_subprocess"],
	] as const)("%s 原生表单保留自由文本和多选题的独立答案，忽略旧代题目", async (agentId, sessionTransport) => {
		const answer = vi.fn().mockResolvedValue({ ok: true });
		const question: AgentConversationChatMessage = {
			id: "request",
			createdAt: 1,
			role: "status",
			content: "请答复",
			projection: { generation: "new", sequence: 1, conversationSessionId: "task-1", workspaceTaskId: "task-1" },
			meta: {
				source: "codex_app_server",
				userDecision: {
					decisionId: "q1",
					kind: "elicitation_form",
					options: [],
					resolvedOutcome: null,
					resolvedOptionId: null,
					questions: [
						{ id: "target", question: "目标", options: [], freeText: true, multiple: false },
						{
							id: "actions",
							question: "操作",
							header: "构建选项",
							options: [{ label: "编译", description: "只生成构建产物" }, { label: "测试" }],
							freeText: false,
							multiple: true,
						},
					],
				},
			},
		};
		await act(async () =>
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("awaiting_review", null, {
						agentId,
						sessionTransport,
						runtimeSessionIncarnationId: "new",
					})}
					incomingMessages={[question]}
					onResolveUserDecision={answer}
					onLoadMessages={async () => [
						{
							...question,
							id: "old",
							content: "旧代问题",
							projection: { ...question.projection!, generation: "old" },
						},
					]}
				/>,
			),
		);
		expect(container.textContent).not.toContain("旧代问题");
		expect(container.textContent).toContain("构建选项");
		expect(container.textContent).toContain("只生成构建产物");
		expect(container.querySelectorAll('button[type="submit"]')).toHaveLength(1);
		const text = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="目标"]');
		if (!text) throw new Error("未显示文本问题");
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(text, "测试项目");
			text.dispatchEvent(new Event("input", { bubbles: true }));
		});
		for (const checkbox of container.querySelectorAll<HTMLInputElement>('form input[type="checkbox"]'))
			await act(async () => checkbox.click());
		await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
		expect(answer).toHaveBeenCalledWith("task-1", "q1", null, { target: ["测试项目"], actions: ["编译", "测试"] });
	});
	it.each(["selected", "cancelled", null] as const)(
		"只读和已结算问卷逐题回显，不提供答复按钮 · %s",
		async (resolvedOutcome) => {
			const question: AgentConversationChatMessage = {
				id: "q",
				createdAt: 1,
				role: "status",
				content: "请回答 Codex 的问题",
				projection: { generation: "cold", sequence: 1, conversationSessionId: "task-1", workspaceTaskId: "task-1" },
				meta: {
					source: "codex_app_server",
					userDecision: {
						decisionId: "old",
						kind: "elicitation_form",
						options: [],
						resolvedOutcome,
						resolvedOptionId: null,
						resolvedAnswers: resolvedOutcome === "selected" ? { name: ["样例项目"], place: ["本地"] } : undefined,
						questions: [
							{
								id: "place",
								header: "位置",
								question: "在哪里运行？",
								options: [{ label: "本地" }, { label: "远端", description: "使用另一台设备" }],
								freeText: false,
								multiple: false,
							},
							{ id: "name", question: "项目叫什么？", options: [], freeText: true, multiple: false },
						],
					},
				},
			};
			await act(async () =>
				renderPanel(
					root,
					<AgentConversationChatPanel
						taskId="task-1"
						summary={createSummary("idle", null, {
							agentId: "codex",
							sessionTransport: "codex_app_server_subprocess",
							runtimeSessionIncarnationId: null,
						})}
						incomingMessages={[question]}
						onResolveUserDecision={resolvedOutcome === "cancelled" ? vi.fn() : undefined}
					/>,
				),
			);
			const text = container.textContent ?? "";
			for (const label of ["位置", "在哪里运行？", "本地", "远端", "使用另一台设备", "项目叫什么？"])
				expect(text).toContain(label);
			expect(text).not.toMatch(/Cancelled|本人取消|用户取消|提交回答/u);
			if (resolvedOutcome === "selected")
				expect(text).toMatch(/在哪里运行？.*回答\s*本地.*项目叫什么？.*回答\s*样例项目/u);
			else expect(text).toContain(resolvedOutcome === "cancelled" ? "未记录到确认的回答" : "待作答（只读）");
			expect(container.querySelector('form input, button[type="submit"]')).toBeNull();
		},
	);
	it("首次启动结果不明时先预览原题，明确确认才重发", async () => {
		const run = vi.fn().mockResolvedValue({ ok: true });
		await act(async () =>
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					agentId="codex"
					summary={null}
					sessionControl={{ action: "start", originalPromptToResend: "核对这条原题", run }}
				/>,
			),
		);
		const button = (label: string) =>
			Array.from(document.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === label);
		await act(async () => button("用原 prompt 全新开局")?.click());
		expect(document.body.textContent).toContain("核对这条原题");
		expect(run).not.toHaveBeenCalled();
		await act(async () => button("全新开局")?.click());
		expect(run).toHaveBeenCalledTimes(1);
	});
	it("断网时保留选项和输入，重连验证前不可答复，清空或同名自由输入不会产生空项和重复项", async () => {
		const question: AgentConversationChatMessage = {
			id: "request",
			createdAt: 1,
			role: "status",
			content: "请答复",
			projection: { generation: "gen", sequence: 31, conversationSessionId: "task-1", workspaceTaskId: "task-1" },
			meta: {
				source: "codex_app_server",
				userDecision: {
					decisionId: "q1",
					kind: "elicitation_form",
					options: [],
					resolvedOutcome: null,
					resolvedOptionId: null,
					questions: [
						{ id: "actions", question: "操作", options: [{ label: "编译" }], freeText: true, multiple: true },
					],
				},
			},
		};
		const summary = createSummary("awaiting_review", null, {
			agentId: "codex",
			sessionTransport: "codex_app_server_subprocess",
			runtimeSessionIncarnationId: "gen",
		});
		const answer = vi.fn().mockResolvedValue({ ok: true });
		const load = vi.fn(async (): Promise<AgentConversationChatMessage[] | null> => [question]);
		const control = vi.fn().mockResolvedValue({ ok: true });
		const render = async (offline: boolean, key: number) =>
			act(async () =>
				renderPanel(
					root,
					<AgentConversationChatPanel
						taskId="task-1"
						summary={summary}
						isRuntimeDisconnected={offline}
						refreshKey={key}
						onResolveUserDecision={answer}
						onLoadMessages={load}
						sessionControl={{ action: "stop", run: control }}
					/>,
				),
			);
		await render(false, 1);
		const text = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="操作"]')!;
		const checkbox = container.querySelector<HTMLInputElement>('form input[type="checkbox"]')!;
		const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		const stop = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("停止任务"),
		)!;
		const type = (value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(text, value);
				text.dispatchEvent(new Event("input", { bubbles: true }));
			});
		await type("编译");
		expect(text.value).toBe("编译");
		expect(checkbox.checked).toBe(false);
		await type("编译器");
		await act(async () => checkbox.click());
		await render(true, 1);
		expect(container.textContent).toContain("连接恢复后重新核验");
		expect(stop.disabled).toBe(true);
		expect(submit.disabled).toBe(true);
		await render(false, 1);
		expect(submit.disabled).toBe(true);
		const retryButton = () =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "重新核验");
		load.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("原生对话历史尚未核验，请稍后重新核验。"));
		await render(false, 2);
		expect(container.textContent).toContain("核验失败");
		expect(container.textContent).not.toContain("正在重新核验待答请求");
		expect(submit.disabled).toBe(true);
		await act(async () => retryButton()!.click());
		expect(container.textContent).toContain("原生对话历史尚未核验，请稍后重新核验。");
		expect(checkbox.checked).toBe(true);
		expect(text.value).toBe("编译器");
		expect(submit.disabled).toBe(true);
		let resolveSnapshot!: (messages: AgentConversationChatMessage[]) => void;
		load.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveSnapshot = resolve;
			}),
		);
		await act(async () => retryButton()!.click());
		expect(retryButton()).toBeUndefined();
		expect(submit.disabled).toBe(true);
		await act(async () => resolveSnapshot([{ ...question }]));
		expect(checkbox.checked).toBe(true);
		expect(text.value).toBe("编译器");
		expect(submit.disabled).toBe(false);
		expect(load).toHaveBeenCalledTimes(4);
		for (const input of ["编译", "", "   "]) {
			await type(input);
			await act(async () => submit.click());
			expect(answer).toHaveBeenLastCalledWith("task-1", "q1", null, { actions: ["编译"] });
		}
		expect(answer).toHaveBeenCalledTimes(3);
		await act(async () => checkbox.click());
		expect(submit.disabled).toBe(true);
		await act(async () => stop.click());
		expect(control).toHaveBeenCalledTimes(1);
	});

	it("只按真实断档重查，已合并的流式分片和切卡留下的高序号不触发重查", async () => {
		const summary = createSummary("running", null, {
			agentId: "codex",
			sessionTransport: "codex_app_server_subprocess",
			runtimeSessionIncarnationId: "gen",
		});
		const load = vi.fn(async () => []);
		const render = async (sequence: number, refreshKey: string) => {
			const message: AgentConversationChatMessage = {
				id: "answer",
				role: "assistant",
				content: `回答 ${sequence}`,
				createdAt: 1,
				projection: { generation: "gen", sequence, conversationSessionId: "task-1", workspaceTaskId: "task-1" },
			};
			await act(async () =>
				renderPanel(
					root,
					<AgentConversationChatPanel
						taskId="task-1"
						summary={summary}
						incomingMessages={[message]}
						incomingMessage={message}
						refreshKey={refreshKey}
						onLoadMessages={load}
					/>,
				),
			);
		};
		await render(31, "1:0");
		await render(34, "1:0");
		expect(container.textContent).toContain("回答 34");
		expect(load).toHaveBeenCalledTimes(1);
		await render(36, "1:1");
		expect(load).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("回答 36");
	});
	it("切到另一张任务卡时，没发出的文字不会带过去，切回来仍在", async () => {
		const renderTask = async (taskId: string) => {
			await act(async () => {
				renderPanel(
					root,
					<AgentConversationChatPanel
						taskId={taskId}
						summary={null}
						onSendMessage={async () => ({ ok: true })}
						onLoadMessages={async () => []}
					/>,
				);
			});
		};
		const readComposerText = () => container.querySelector("textarea")?.value;
		await renderTask("task-a");
		const textarea = container.querySelector("textarea");
		expect(textarea).not.toBeNull();
		await act(async () => {
			const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			setValue?.call(textarea, "只写给任务 A 的话");
			textarea?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(readComposerText()).toBe("只写给任务 A 的话");

		await renderTask("task-b");
		expect(readComposerText()).toBe("");

		await renderTask("task-a");
		expect(readComposerText()).toBe("只写给任务 A 的话");
	});

	it("绑定任务卡后，文字存进共享草稿，发送走共享投递", async () => {
		const target = {
			workspaceId: "ws",
			taskId: "acp-shared-draft",
			taskCreatedAtEpochMs: 1,
			conversationSessionId: "acp-shared-draft",
			taskTitle: "ACP 任务",
		};
		const sendSharedDraft = vi.spyOn(taskMessageDraftDelivery, "send").mockReturnValue(true);
		const onSendMessage = vi.fn(async () => ({ ok: true }));
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId={target.taskId}
					messageDraftTarget={target}
					summary={null}
					onSendMessage={onSendMessage}
					onLoadMessages={async () => []}
				/>,
			);
		});
		const textarea = container.querySelector("textarea");
		await act(async () => {
			const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			setValue?.call(textarea, "存进共享草稿");
			textarea?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(taskMessageDraftSession.getView(target).text).toBe("存进共享草稿");
		await act(async () => {
			container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.click();
		});
		expect(sendSharedDraft).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ taskId: target.taskId }),
			"immediate",
		);
		expect(onSendMessage).not.toHaveBeenCalled();
	});

	it("renders reasoning and tool messages with specialized UI", async () => {
		const messages: AgentConversationChatMessage[] = [
			{
				id: "reasoning-1",
				role: "reasoning",
				content: "Thinking through the next edit",
				createdAt: 1,
			},
			{
				id: "tool-1",
				role: "tool",
				content: [
					"Tool: Read",
					"Input:",
					'{"file":"src/index.ts"}',
					"Output:",
					'{"ok":true}',
					"Duration: 21ms",
				].join("\n"),
				createdAt: 2,
				meta: {
					hookEventName: "tool_call_start",
					toolName: "Read",
					streamType: "tool",
				},
			},
		];

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel taskId="task-1" summary={null} onLoadMessages={async () => messages} />,
			);
			await Promise.resolve();
		});

		// tool-1 has hookEventName: "tool_call_start" (actively running), so the activity group auto-opens
		expect(container.textContent).toContain("2 步过程");
		expect(container.textContent).toContain("Reasoning");
		expect(container.textContent).not.toContain("Thinking through the next edit");

		const reasoningToggle = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Reasoning"),
		);
		expect(reasoningToggle).toBeInstanceOf(HTMLButtonElement);
		if (!(reasoningToggle instanceof HTMLButtonElement)) {
			throw new Error("Expected reasoning toggle button");
		}
		await act(async () => {
			reasoningToggle.click();
		});

		expect(container.textContent).toContain("Thinking through the next edit");
		expect(container.textContent).toContain("Read");
		expect(container.textContent).toContain("src/index.ts");
		expect(container.textContent).not.toContain("Input");
		expect(container.textContent).not.toContain("Output");
		expect(container.textContent).not.toContain("21ms");

		const toolToggle = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Read"),
		);
		expect(toolToggle).toBeInstanceOf(HTMLButtonElement);
		if (!(toolToggle instanceof HTMLButtonElement)) {
			throw new Error("Expected tool toggle button");
		}

		await act(async () => {
			toolToggle.click();
		});

		expect(container.textContent).toContain("Output");
		expect(container.textContent).toContain('{"ok":true}');
	});

	it("folds completed secondary reasoning and tool steps into a level-1 activity group", async () => {
		const messages: AgentConversationChatMessage[] = [
			{ id: "u1", role: "user", content: "Inspect code", createdAt: 1 },
			{
				id: "reasoning-1",
				role: "reasoning",
				content: "Checking index.ts first",
				createdAt: 2,
				meta: { hookEventName: "reasoning_end" },
			},
			{
				id: "tool-1",
				role: "tool",
				content: ["Tool: Read", "Input:", '{"file":"src/index.ts"}', "Output:", "ok"].join("\n"),
				createdAt: 3,
				meta: { hookEventName: "tool_call_end", toolName: "Read", toolCallStatus: "completed" },
			},
			{ id: "a1", role: "assistant", content: "Done inspecting", createdAt: 4 },
		];

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel taskId="task-1" summary={null} onLoadMessages={async () => messages} />,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("Inspect code");
		expect(container.textContent).toContain("Done inspecting");
		expect(container.textContent).toContain("2 步过程");
		expect(container.textContent).not.toContain("Reasoning");

		const groupToggle = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("2 步过程"),
		);
		expect(groupToggle).toBeInstanceOf(HTMLButtonElement);
		if (!(groupToggle instanceof HTMLButtonElement)) {
			throw new Error("Expected activity group toggle button");
		}
		await act(async () => {
			groupToggle.click();
		});
		expect(container.textContent).toContain("Reasoning");
		expect(container.textContent).toContain("Read");
	});

	it("keeps completed reasoning collapsed after the stream finishes", async () => {
		const onLoadMessages = vi.fn(async () => []);
		const streamingReasoningMessage: AgentConversationChatMessage = {
			id: "reasoning-1",
			role: "reasoning",
			content: "Thinking through the next edit",
			createdAt: 1,
			meta: {
				hookEventName: "reasoning_delta",
				streamType: "reasoning",
			},
		};
		const completedReasoningMessage: AgentConversationChatMessage = {
			...streamingReasoningMessage,
			meta: {
				hookEventName: "reasoning_end",
				streamType: "reasoning",
			},
		};

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("running")}
					onLoadMessages={onLoadMessages}
					incomingMessage={streamingReasoningMessage}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("Thinking through the next edit");

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("running")}
					onLoadMessages={onLoadMessages}
					incomingMessage={completedReasoningMessage}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).not.toContain("Thinking through the next edit");

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("awaiting_review")}
					onLoadMessages={onLoadMessages}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).not.toContain("Thinking through the next edit");
	});

	it("shows running progress indicator while session is running", async () => {
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("running")}
					onLoadMessages={async () => []}
				/>,
			);
			await Promise.resolve();
		});

		const thinkingSpinner = container.querySelector('[data-testid="agent-conversation-thinking-spinner"]');
		expect(thinkingSpinner?.textContent).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
		expect(container.textContent).toContain("Thinking...");
		expect(container.textContent).not.toContain("Cline chat");
	});

	it("shows a compact warning below the composer when the session has a warning", async () => {
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={{
						...createSummary("running"),
						warningMessage:
							'Failed to load MCP server "linear": MCP server "linear" requires OAuth authorization.',
					}}
					onLoadMessages={async () => []}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain('Failed to load MCP server "linear"');
	});

	it("renders user message images inline without a task header", async () => {
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("running")}
					onLoadMessages={async () => [
						{
							id: "msg-1",
							role: "user",
							content: "Please inspect this screenshot",
							images: [
								{
									id: "img-1",
									data: "abc123",
									mimeType: "image/png",
									name: "error.png",
								},
							],
							createdAt: 1,
						},
					]}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("Please inspect this screenshot");
		expect(container.textContent).toContain("error.png");
		expect(container.textContent).not.toContain("Task images");
		const image = container.querySelector('img[alt="error.png"]');
		expect(image).toBeInstanceOf(HTMLImageElement);
	});

	it("keeps the message list pinned to the bottom while new content streams in", async () => {
		const initialMessages: AgentConversationChatMessage[] = [
			{
				id: "assistant-1",
				role: "assistant",
				content: "First reply",
				createdAt: 1,
			},
		];
		const incomingMessage: AgentConversationChatMessage = {
			id: "assistant-2",
			role: "assistant",
			content: "Second reply",
			createdAt: 2,
		};

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel taskId="task-1" summary={null} onLoadMessages={async () => initialMessages} />,
			);
			await Promise.resolve();
		});

		const messageList = getMessageList(container);
		const scroll = mockScrollMetrics(messageList, {
			scrollHeight: 200,
			clientHeight: 100,
			scrollTop: 100,
		});
		scroll.setScrollHeight(260);

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={null}
					onLoadMessages={async () => initialMessages}
					incomingMessage={incomingMessage}
				/>,
			);
			await Promise.resolve();
		});

		expect(scroll.getScrollTop()).toBe(260);
	});

	it("stops auto-scroll while the user is reading older messages and re-enables it at the bottom", async () => {
		const initialMessages: AgentConversationChatMessage[] = [
			{
				id: "assistant-1",
				role: "assistant",
				content: "First reply",
				createdAt: 1,
			},
		];
		const secondMessage: AgentConversationChatMessage = {
			id: "assistant-2",
			role: "assistant",
			content: "Second reply",
			createdAt: 2,
		};
		const thirdMessage: AgentConversationChatMessage = {
			id: "assistant-3",
			role: "assistant",
			content: "Third reply",
			createdAt: 3,
		};

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel taskId="task-1" summary={null} onLoadMessages={async () => initialMessages} />,
			);
			await Promise.resolve();
		});

		const messageList = getMessageList(container);
		const scroll = mockScrollMetrics(messageList, {
			scrollHeight: 200,
			clientHeight: 100,
			scrollTop: 100,
		});

		scroll.setScrollTop(20);
		await act(async () => {
			messageList.dispatchEvent(new Event("scroll", { bubbles: true }));
			await Promise.resolve();
		});

		scroll.setScrollHeight(260);
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={null}
					onLoadMessages={async () => initialMessages}
					incomingMessage={secondMessage}
				/>,
			);
			await Promise.resolve();
		});

		expect(scroll.getScrollTop()).toBe(20);

		scroll.setScrollTop(160);
		await act(async () => {
			messageList.dispatchEvent(new Event("scroll", { bubbles: true }));
			await Promise.resolve();
		});

		scroll.setScrollHeight(320);
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={null}
					onLoadMessages={async () => initialMessages}
					incomingMessage={thirdMessage}
				/>,
			);
			await Promise.resolve();
		});

		expect(scroll.getScrollTop()).toBe(320);
	});

	it("shows the thinking indicator while assistant text is streaming", async () => {
		const messages: AgentConversationChatMessage[] = [
			{
				id: "assistant-1",
				role: "assistant",
				content: "Streaming reply",
				createdAt: 1,
			},
		];

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("running", {
						activityText: "Agent active",
						toolName: null,
						toolInputSummary: null,
						finalMessage: null,
						hookEventName: "assistant_delta",
						notificationType: null,
						source: "acp",
					})}
					onLoadMessages={async () => messages}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("Streaming reply");
		expect(container.textContent).toContain("Thinking...");
	});

	it("shows the thinking indicator while a tool call is streaming", async () => {
		const messages: AgentConversationChatMessage[] = [
			{
				id: "tool-1",
				role: "tool",
				content: ["Tool: Read", "Input:", '{"file":"src/index.ts"}'].join("\n"),
				createdAt: 1,
				meta: {
					hookEventName: "tool_call_start",
					toolName: "Read",
					streamType: "tool",
				},
			},
		];

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("running", {
						activityText: "Using Read",
						toolName: "Read",
						toolInputSummary: null,
						finalMessage: null,
						hookEventName: "tool_call",
						notificationType: null,
						source: "acp",
					})}
					onLoadMessages={async () => messages}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("Read");
		expect(container.textContent).toContain("Thinking...");
	});

	it("renders assistant markdown including fenced code blocks", async () => {
		const messages: AgentConversationChatMessage[] = [
			{
				id: "assistant-1",
				role: "assistant",
				content: "Here is code:\n```ts\nconst value = 1;\n```",
				createdAt: 1,
			},
		];

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel taskId="task-1" summary={null} onLoadMessages={async () => messages} />,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("Here is code:");
		expect(container.textContent).toContain("const value = 1;");
		expect(container.querySelector("pre code")).toBeTruthy();
	});

	it("applies wrapping styles to inline code in assistant markdown", async () => {
		const messages: AgentConversationChatMessage[] = [
			{
				id: "assistant-1",
				role: "assistant",
				content: "Use `averylongidentifierwithnobreakpointswhatsoever1234567890` here.",
				createdAt: 1,
			},
		];

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel taskId="task-1" summary={null} onLoadMessages={async () => messages} />,
			);
			await Promise.resolve();
		});

		const inlineCode = container.querySelector("p code");
		expect(inlineCode).toBeInstanceOf(HTMLElement);
		expect(inlineCode?.className).toContain("whitespace-pre-wrap");
		expect(inlineCode?.className).toContain("break-all");
	});

	it("autofocuses the composer, grows it, sends on enter, and cancels on escape", async () => {
		const onSendMessage = vi.fn(async () => ({
			ok: true,
			chatMessage: {
				id: "sent-1",
				role: "user" as const,
				content: "Ship it",
				createdAt: 2,
			},
		}));
		const onCancelTurn = vi.fn(async () => ({ ok: true }));

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("running")}
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
					onCancelTurn={onCancelTurn}
				/>,
			);
			await Promise.resolve();
		});

		const textarea = container.querySelector("textarea");
		expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
		if (!(textarea instanceof HTMLTextAreaElement)) {
			throw new Error("Expected composer textarea");
		}

		expect(document.activeElement).toBe(textarea);
		expect(textarea.getAttribute("rows")).toBe("1");
		expect(container.textContent).not.toContain("Select model");
		const sendButton = container.querySelector('button[aria-label="Cancel request"]');
		expect(sendButton).toBeInstanceOf(HTMLButtonElement);
		if (!(sendButton instanceof HTMLButtonElement)) {
			throw new Error("Expected composer action button");
		}
		expect(sendButton.disabled).toBe(false);

		Object.defineProperty(textarea, "scrollHeight", {
			configurable: true,
			value: 96,
		});

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (!valueSetter) {
				throw new Error("Expected textarea value setter");
			}
			valueSetter.call(textarea, "Ship it");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			await Promise.resolve();
		});

		expect(textarea.style.height).toBe("96px");
		expect(sendButton.disabled).toBe(false);

		await act(async () => {
			textarea.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}),
			);
			await Promise.resolve();
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "Ship it", { mode: "act" });

		await act(async () => {
			textarea.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
			await Promise.resolve();
		});

		expect(onCancelTurn).toHaveBeenCalledWith("task-1");
	});

	it("defaults the composer mode from the task and sends using the selected mode", async () => {
		const onSendMessage = vi.fn(async () => ({
			ok: true,
			chatMessage: {
				id: "sent-2",
				role: "user" as const,
				content: "Investigate",
				createdAt: 2,
			},
		}));

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("idle")}
					defaultMode="plan"
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
				/>,
			);
			await Promise.resolve();
		});

		const textarea = container.querySelector("textarea");
		expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
		if (!(textarea instanceof HTMLTextAreaElement)) {
			throw new Error("Expected composer textarea");
		}

		const planToggle = Array.from(container.querySelectorAll('button[role="tab"]')).find((button) =>
			button.textContent?.includes("Plan"),
		);
		expect(planToggle?.getAttribute("aria-selected")).toBe("true");

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (!valueSetter) {
				throw new Error("Expected textarea value setter");
			}
			valueSetter.call(textarea, "Investigate");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			await Promise.resolve();
		});

		const sendButton = container.querySelector('button[aria-label="Send message"]');
		expect(sendButton).toBeInstanceOf(HTMLButtonElement);
		if (!(sendButton instanceof HTMLButtonElement)) {
			throw new Error("Expected composer send button");
		}

		await act(async () => {
			sendButton.click();
			await Promise.resolve();
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "Investigate", { mode: "plan" });
	});

	it("restores the previously selected mode when switching back to a task", async () => {
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("idle")}
					defaultMode="act"
					onLoadMessages={async () => []}
				/>,
			);
			await Promise.resolve();
		});

		const planButton = Array.from(container.querySelectorAll('button[role="tab"]')).find((button) =>
			button.textContent?.includes("Plan"),
		);
		expect(planButton).toBeInstanceOf(HTMLButtonElement);
		if (!(planButton instanceof HTMLButtonElement)) {
			throw new Error("Expected plan mode toggle");
		}

		await act(async () => {
			planButton.click();
			await Promise.resolve();
		});
		expect(planButton.getAttribute("aria-selected")).toBe("true");

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-2"
					summary={createSummary("idle", null, { taskId: "task-2" })}
					defaultMode="act"
					onLoadMessages={async () => []}
				/>,
			);
			await Promise.resolve();
		});

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("idle")}
					defaultMode="act"
					onLoadMessages={async () => []}
				/>,
			);
			await Promise.resolve();
		});

		const restoredPlanButton = Array.from(container.querySelectorAll('button[role="tab"]')).find((button) =>
			button.textContent?.includes("Plan"),
		);
		expect(restoredPlanButton?.getAttribute("aria-selected")).toBe("true");
	});

	it.each([false, true])("ACP 快捷输入可显式聚焦并将光标移到草稿末尾，手机视口=%s", async (isMobile) => {
		vi.spyOn(window, "matchMedia").mockReturnValue({
			matches: isMobile,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		} as unknown as MediaQueryList);
		const panelRef = createRef<AgentConversationChatPanelHandle>();
		const onSendMessage = vi.fn();
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					ref={panelRef}
					taskId="task-1"
					agentId="omp"
					summary={createSummary("idle", null, { agentId: "omp", sessionTransport: "acp_stdio_subprocess" })}
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
				/>,
			);
		});
		await act(async () => {
			panelRef.current?.appendToDraft("已有草稿\n快捷输入\n", { preserveInsertedTextBoundaryWhitespace: true });
		});
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
		const shortcutButton = document.createElement("button");
		container.appendChild(shortcutButton);
		shortcutButton.focus();
		await act(async () => {
			expect(panelRef.current?.focusAgentInputAfterShortcutInsertion()).toBe(true);
		});
		expect(document.activeElement).toBe(textarea);
		expect(textarea?.selectionStart).toBe(textarea?.value.length);
		expect(textarea?.selectionEnd).toBe(textarea?.value.length);
		expect(onSendMessage).not.toHaveBeenCalled();
	});

	it("ACP 输入不可用时跳过快捷输入聚焦，恢复后不延迟抢焦", async () => {
		const panelRef = createRef<AgentConversationChatPanelHandle>();
		const renderConversationPanel = (canSend: boolean) =>
			renderPanel(
				root,
				<AgentConversationChatPanel
					ref={panelRef}
					taskId="task-1"
					agentId="omp"
					summary={null}
					onSendMessage={canSend ? vi.fn() : undefined}
				/>,
			);
		await act(async () => renderConversationPanel(false));
		const otherInput = document.createElement("input");
		container.appendChild(otherInput);
		otherInput.focus();
		expect(panelRef.current?.focusAgentInputAfterShortcutInsertion()).toBe(false);
		await act(async () => renderConversationPanel(true));
		expect(document.activeElement).toBe(otherInput);
	});

	it.each(["", "已有草稿  \n"])("ACP 草稿逐字保留填入提示词的边界换行：%j", async (initialDraft) => {
		const panelRef = createRef<AgentConversationChatPanelHandle>();
		const onSendMessage = vi.fn();
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					ref={panelRef}
					taskId="task-1"
					agentId="omp"
					summary={createSummary("idle", null, { agentId: "omp", sessionTransport: "acp_stdio_subprocess" })}
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
				/>,
			);
		});
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
		if (!textarea) {
			throw new Error("Expected composer textarea");
		}
		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (!valueSetter) {
				throw new Error("Expected textarea value setter");
			}
			valueSetter.call(textarea, initialDraft);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			panelRef.current?.appendToDraft("\n提示词\n", { preserveInsertedTextBoundaryWhitespace: true });
		});
		expect(textarea.value).toBe(`${initialDraft}\n提示词\n`);
		await act(async () => {
			panelRef.current?.appendToDraft("\n提示词\n", { preserveInsertedTextBoundaryWhitespace: true });
		});
		expect(textarea.value).toBe(`${initialDraft}\n提示词\n\n提示词\n`);
		expect(onSendMessage).not.toHaveBeenCalled();
	});

	it("appends review comments into the composer draft through the panel handle", async () => {
		const panelRef = createRef<AgentConversationChatPanelHandle>();

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					ref={panelRef}
					taskId="task-1"
					summary={createSummary("idle")}
					onLoadMessages={async () => []}
				/>,
			);
			await Promise.resolve();
		});

		const textarea = container.querySelector("textarea");
		expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
		if (!(textarea instanceof HTMLTextAreaElement)) {
			throw new Error("Expected composer textarea");
		}

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (!valueSetter) {
				throw new Error("Expected textarea value setter");
			}
			valueSetter.call(textarea, "Keep this");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			await Promise.resolve();
		});

		await act(async () => {
			panelRef.current?.appendToDraft("src/example.ts:4 | value\n> Add tests");
			await Promise.resolve();
		});

		expect(textarea.value).toBe("Keep this\n\nsrc/example.ts:4 | value\n> Add tests");
	});

	it("sends review comments through the panel handle without overwriting the draft", async () => {
		const panelRef = createRef<AgentConversationChatPanelHandle>();
		const onSendMessage = vi.fn(async () => ({
			ok: true,
			chatMessage: {
				id: "sent-review-comments",
				role: "user" as const,
				content: "src/example.ts:8 | done\n> Ship this",
				createdAt: 2,
			},
		}));

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					ref={panelRef}
					taskId="task-1"
					summary={createSummary("idle")}
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
				/>,
			);
			await Promise.resolve();
		});

		const textarea = container.querySelector("textarea");
		expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
		if (!(textarea instanceof HTMLTextAreaElement)) {
			throw new Error("Expected composer textarea");
		}

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (!valueSetter) {
				throw new Error("Expected textarea value setter");
			}
			valueSetter.call(textarea, "Keep acting");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			await Promise.resolve();
		});

		await act(async () => {
			await panelRef.current?.sendText("src/example.ts:8 | done\n> Ship this");
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "src/example.ts:8 | done\n> Ship this", { mode: "act" });
		expect(textarea.value).toBe("Keep acting");
	});

	it("toggles the composer mode with command shift a", async () => {
		const onSendMessage = vi.fn(async () => ({
			ok: true,
			chatMessage: {
				id: "sent-3",
				role: "user" as const,
				content: "Switch it",
				createdAt: 2,
			},
		}));

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("idle")}
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
				/>,
			);
			await Promise.resolve();
		});

		const textarea = container.querySelector("textarea");
		expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
		if (!(textarea instanceof HTMLTextAreaElement)) {
			throw new Error("Expected composer textarea");
		}

		await act(async () => {
			textarea.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "A",
					metaKey: true,
					shiftKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
			await Promise.resolve();
		});

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (!valueSetter) {
				throw new Error("Expected textarea value setter");
			}
			valueSetter.call(textarea, "Switch it");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			await Promise.resolve();
		});

		const sendButton = container.querySelector('button[aria-label="Send message"]');
		expect(sendButton).toBeInstanceOf(HTMLButtonElement);
		if (!(sendButton instanceof HTMLButtonElement)) {
			throw new Error("Expected composer send button");
		}

		await act(async () => {
			sendButton.click();
			await Promise.resolve();
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "Switch it", { mode: "plan" });
	});

	it("hides the composer mode toggle when requested", async () => {
		const onSendMessage = vi.fn(async () => ({
			ok: true,
			chatMessage: {
				id: "sent-4",
				role: "user" as const,
				content: "Keep acting",
				createdAt: 2,
			},
		}));

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("idle")}
					showComposerModeToggle={false}
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.querySelector('[aria-label="Cline mode"]')).toBeNull();

		const textarea = container.querySelector("textarea");
		expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
		if (!(textarea instanceof HTMLTextAreaElement)) {
			throw new Error("Expected composer textarea");
		}

		await act(async () => {
			textarea.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "A",
					metaKey: true,
					shiftKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
			await Promise.resolve();
		});

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (!valueSetter) {
				throw new Error("Expected textarea value setter");
			}
			valueSetter.call(textarea, "Keep acting");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			await Promise.resolve();
		});

		const sendButton = container.querySelector('button[aria-label="Send message"]');
		expect(sendButton).toBeInstanceOf(HTMLButtonElement);
		if (!(sendButton instanceof HTMLButtonElement)) {
			throw new Error("Expected composer send button");
		}

		await act(async () => {
			sendButton.click();
			await Promise.resolve();
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "Keep acting", { mode: "act" });
	});

	it("keeps chat pinned to bottom when action footer appears", async () => {
		const messages: AgentConversationChatMessage[] = [
			{
				id: "assistant-1",
				role: "assistant",
				content: "Done and ready for review.",
				createdAt: 1,
			},
		];
		setTaskWorkspaceSnapshot({
			taskId: "task-1",
			path: "/tmp/worktree",
			branch: "task-1",
			isDetached: false,
			headCommit: "abc1234",
			baseCommit: null,
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			changedFiles: 2,
			additions: 3,
			deletions: 1,
		});

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("awaiting_review")}
					onLoadMessages={async () => messages}
					showMoveToTrash={false}
				/>,
			);
			await Promise.resolve();
		});

		const messageList = getMessageList(container);
		const scroll = mockScrollMetrics(messageList, {
			scrollHeight: 200,
			clientHeight: 100,
			scrollTop: 100,
		});
		scroll.setScrollHeight(240);

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("awaiting_review")}
					onLoadMessages={async () => messages}
					taskColumnId="review"
					onCommit={() => {}}
					onOpenPr={() => {}}
					onMoveToTrash={() => {}}
					showMoveToTrash
				/>,
			);
			await Promise.resolve();
		});

		expect(scroll.getScrollTop()).toBe(240);
	});

	it("does not show commit actions when the review workspace is clean", async () => {
		setTaskWorkspaceSnapshot({
			taskId: "task-1",
			path: "/tmp/worktree",
			branch: "task-1",
			isDetached: false,
			headCommit: "def5678",
			baseCommit: null,
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
		});

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("awaiting_review")}
					onLoadMessages={async () => []}
					taskColumnId="review"
					onCommit={() => {}}
					onOpenPr={() => {}}
					onMoveToTrash={() => {}}
					showMoveToTrash
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).not.toContain("Commit");
		expect(container.textContent).not.toContain("Open PR");
		expect(container.textContent).not.toContain("结案任务");
		const menu = await openTaskActionsMenu(container);
		expect(menu.textContent).not.toContain("Commit");
		expect(menu.textContent).not.toContain("打开 PR");
		expect(menu.textContent).toContain("结案任务");
	});

	it("ACP 的 Validation 与结案动作进入菜单，保留顺序及回调", async () => {
		const onMoveToValidation = vi.fn();
		const onMoveToTrash = vi.fn();

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					agentId="omp"
					summary={createSummary("awaiting_review", null, {
						agentId: "omp",
						sessionTransport: "acp_stdio_subprocess",
					})}
					onLoadMessages={async () => []}
					taskColumnId="review"
					onMoveToTrash={onMoveToTrash}
					showMoveToTrash
					onMoveToValidation={onMoveToValidation}
					showMoveToValidation
				/>,
			);
			await Promise.resolve();
		});

		expect(container.querySelector('[role="menuitem"]')).toBeNull();
		const menu = await openTaskActionsMenu(container);
		const menuItems = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
		const validationButton = menuItems.find((item) => item.textContent === "移至 Validation")!;
		const doneButton = menuItems.find((item) => item.textContent === "结案任务")!;
		expect(validationButton).toBeInstanceOf(HTMLElement);
		expect(doneButton).toBeInstanceOf(HTMLElement);
		// Validation 动作继续排在结案之前。
		expect(validationButton.compareDocumentPosition(doneButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		await act(async () => {
			validationButton.click();
		});
		expect(onMoveToValidation).toHaveBeenCalledTimes(1);
		expect(onMoveToTrash).not.toHaveBeenCalled();
	});

	it("ACP 菜单保留合格 Git 操作，不重建输入框", async () => {
		const onCommit = vi.fn();
		const onOpenPr = vi.fn();
		setTaskWorkspaceSnapshot({
			taskId: "task-1",
			path: "/tmp/worktree",
			branch: "task-1",
			isDetached: false,
			headCommit: "abc1234",
			baseCommit: null,
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			changedFiles: 1,
			additions: 1,
			deletions: 0,
		});
		await act(async () =>
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					agentId="omp"
					summary={createSummary("awaiting_review", null, {
						agentId: "omp",
						sessionTransport: "acp_stdio_subprocess",
					})}
					onLoadMessages={async () => []}
					taskColumnId="review"
					onCommit={onCommit}
					onOpenPr={onOpenPr}
					onMoveToTrash={() => {}}
					showMoveToTrash
				/>,
			),
		);
		const composer = container.querySelector("textarea");
		expect(container.querySelector("textarea")).toBe(composer);
		for (const [label, callback] of [
			["Commit", onCommit],
			["打开 PR", onOpenPr],
		] as const) {
			const menu = await openTaskActionsMenu(container);
			const menuItem = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
				(item) => item.textContent === label,
			);
			expect(menuItem).not.toBeNull();
			await act(async () => menuItem!.click());
			expect(callback).toHaveBeenCalledTimes(1);
			expect(container.querySelector("textarea")).toBe(composer);
		}
	});

	it("shows only 结案任务 (no Validation) for validation-column cards", async () => {
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("awaiting_review")}
					onLoadMessages={async () => []}
					taskColumnId="validation"
					onMoveToTrash={() => {}}
					showMoveToTrash
					onMoveToValidation={() => {}}
					showMoveToValidation={false}
				/>,
			);
			await Promise.resolve();
		});

		const menu = await openTaskActionsMenu(container);
		expect(menu.textContent).toContain("结案任务");
		expect(menu.textContent).not.toContain("移至 Validation");
	});

	it("ACP 会话不显示已退役的 provider 控件", async () => {
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					agentId="omp"
					summary={createSummary("idle", null, { agentId: "omp" })}
					workspaceId="workspace-1"
					onLoadMessages={async () => []}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.querySelector("#agent-conversation-chat-model-picker")).toBeNull();
		expect(container.querySelector("textarea")?.getAttribute("placeholder")).toContain("Oh My Pi");
	});

	it("ACP 会话可直接发送消息", async () => {
		const onSendMessage = vi.fn(async () => ({
			ok: true,
			chatMessage: {
				id: "sent-acp",
				role: "user" as const,
				content: "Ship it",
				createdAt: 2,
			},
		}));
		const panelRef = createRef<AgentConversationChatPanelHandle>();

		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					ref={panelRef}
					taskId="task-1"
					agentId="omp"
					summary={createSummary("idle", null, { agentId: "omp" })}
					workspaceId="workspace-1"
					onLoadMessages={async () => []}
					onSendMessage={onSendMessage}
				/>,
			);
			await Promise.resolve();
		});

		await act(async () => {
			await panelRef.current?.sendText("Ship it");
		});

		expect(onSendMessage).toHaveBeenCalledWith("task-1", "Ship it", { mode: "act" });
		expect(container.textContent).not.toContain("Choose a Cline provider");
	});

	it("任务不能发送时说明原因并禁用发送，草稿仍可改", async () => {
		await act(async () => {
			renderPanel(
				root,
				<AgentConversationChatPanel
					taskId="task-1"
					summary={createSummary("idle", null, { agentId: "omp" })}
					workspaceId="workspace-1"
					sendBlockedReason="任务还没开始，启动后才能发送"
					onLoadMessages={async () => []}
					onSendMessage={vi.fn()}
				/>,
			);
			await Promise.resolve();
		});
		expect(container.textContent).toContain("任务还没开始");
		const textarea = container.querySelector("textarea");
		expect(textarea?.disabled).toBe(false);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, "先写着");
			textarea?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(textarea?.value).toBe("先写着");
		expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled).toBe(true);
	});
});
