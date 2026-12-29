import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentRaisedPendingUserDecisionPanel } from "@/components/detail-panels/agent-raised-pending-user-decision-panel";
import {
	type PendingUserDecisionQuestionAnswerDraft,
	useAgentRaisedPendingUserDecision,
} from "@/hooks/use-agent-raised-pending-user-decision";
import type { RuntimeAgentRaisedPendingUserDecision, RuntimeTaskHookActivity } from "@/runtime/types";

const listPendingUserDecisionsQueryMock = vi.hoisted(() => vi.fn());
const answerPendingUserDecisionMutateMock = vi.hoisted(() => vi.fn());
const dismissPendingUserDecisionMutateMock = vi.hoisted(() => vi.fn());
const savePendingUserDecisionDraftMutateMock = vi.hoisted(() => vi.fn());
const warningSpy = vi.hoisted(() => vi.fn());
const toastErrorSpy = vi.hoisted(() => vi.fn());

vi.mock("sonner", async () => {
	const actual = await vi.importActual<typeof import("sonner")>("sonner");
	return {
		...actual,
		toast: Object.assign(actual.toast, {
			warning: warningSpy,
			error: toastErrorSpy,
		}),
	};
});

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: {
			listAgentRaisedPendingUserDecisions: { query: listPendingUserDecisionsQueryMock },
			answerAgentRaisedPendingUserDecision: { mutate: answerPendingUserDecisionMutateMock },
			reconcileAgentRaisedPendingUserDecisionAnswerDelivery: {
				mutate: async () => ({
					ok: true,
					delivered: false,
					answerDeliveryState: "delivery_failed",
					lastAnswerDeliveryFailureReason: "Error: 原题未核实",
				}),
			},
			dismissAgentRaisedPendingUserDecision: { mutate: dismissPendingUserDecisionMutateMock },
			saveAgentRaisedPendingUserDecisionAnswerDraft: { mutate: savePendingUserDecisionDraftMutateMock },
		},
	}),
}));

const decision: RuntimeAgentRaisedPendingUserDecision = {
	decisionId: "task-1:question-1",
	taskId: "task-1",
	agentId: "claude",
	decisionKind: "ordinary_user_question",
	questionMarkdown: "选择恢复方式",
	options: [],
	allowsFreeformAnswer: true,
	orderedQuestions: [
		{
			decisionQuestionId: "question-0",
			headerMarkdown: "恢复方式",
			questionMarkdown: "恢复旧会话后怎么处理？",
			selectionMode: "single",
			options: [
				{ optionId: "option-a", label: "只恢复", description: "等待用户" },
				{ optionId: "option-b", label: "恢复并继续", description: "开始生成" },
			],
			allowsFreeformAnswer: true,
		},
		{
			decisionQuestionId: "question-1",
			headerMarkdown: "通知",
			questionMarkdown: "是否保留后台通知？",
			selectionMode: "multiple",
			options: [{ optionId: "option-c", label: "保留" }],
			allowsFreeformAnswer: false,
		},
	],
	askedAt: 1,
	reclaimedAt: null,
	answerDeliveryState: "not_answered",
	lastAnswerDeliveryFailureReason: null,
	originRuntimeSessionIncarnationId: "incarnation-1",
	recordedAnswerQuestionAnswers: null,
};

function createDecisionForTask(taskId: string): RuntimeAgentRaisedPendingUserDecision {
	return {
		...decision,
		decisionId: `${taskId}:question-1`,
		taskId,
	};
}

let latestPendingUserDecisionHookResult: ReturnType<typeof useAgentRaisedPendingUserDecision> | null = null;

function PendingUserDecisionHookHarness(props: Parameters<typeof useAgentRaisedPendingUserDecision>[0]) {
	const result = useAgentRaisedPendingUserDecision(props);
	latestPendingUserDecisionHookResult = result;
	return <div data-testid="pending-decision-id">{result.decision?.decisionId ?? "none"}</div>;
}

let root: Root | null = null;
let container: HTMLElement | null = null;

function renderPanel(props: {
	agentResponseGenerationTurnSequence: number;
	onAnswer?: (answers: PendingUserDecisionQuestionAnswerDraft[]) => Promise<boolean>;
	onDismiss?: () => Promise<boolean>;
	onReconcileDelivery?: () => Promise<boolean>;
	onConfirmHandled?: () => Promise<boolean>;
	onFillAnswer?: (text: string) => void;
	decision?: RuntimeAgentRaisedPendingUserDecision;
	isAgentStoppedOnThisQuestionSelectorInLiveTerminal?: boolean;
	isQuestionRaisedByEarlierAgentSessionIncarnation?: boolean;
}) {
	container ??= document.body.appendChild(document.createElement("div"));
	root ??= createRoot(container);
	act(() => {
		root?.render(
			<AgentRaisedPendingUserDecisionPanel
				workspaceId="workspace-test"
				decision={props.decision ?? decision}
				isSubmitting={false}
				onAnswer={props.onAnswer ?? vi.fn(async () => true)}
				onDismiss={props.onDismiss ?? vi.fn(async () => true)}
				onReconcileDelivery={props.onReconcileDelivery ?? vi.fn(async () => true)}
				onFillAnswer={props.onFillAnswer}
				onConfirmHandled={props.onConfirmHandled ?? vi.fn(async () => true)}
				agentResponseGenerationTurnSequence={props.agentResponseGenerationTurnSequence}
				isAgentStoppedOnThisQuestionSelectorInLiveTerminal={
					props.isAgentStoppedOnThisQuestionSelectorInLiveTerminal ?? false
				}
				isQuestionRaisedByEarlierAgentSessionIncarnation={
					props.isQuestionRaisedByEarlierAgentSessionIncarnation ?? false
				}
			/>,
		);
	});
	return container;
}

function findButtonByText(host: HTMLElement, text: string): HTMLButtonElement | undefined {
	return Array.from(host.querySelectorAll("button")).find((button) => button.textContent === text);
}

beforeEach(() => {
	localStorage.clear();
	savePendingUserDecisionDraftMutateMock.mockResolvedValue({
		ok: true,
		pendingAnswerDraft: null,
		decisionIsNoLongerPending: false,
	});
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	root = null;
	container = null;
	listPendingUserDecisionsQueryMock.mockReset();
	answerPendingUserDecisionMutateMock.mockReset();
	dismissPendingUserDecisionMutateMock.mockReset();
	savePendingUserDecisionDraftMutateMock.mockReset();
	toastErrorSpy.mockReset();
	vi.useRealTimers();
	localStorage.clear();
	latestPendingUserDecisionHookResult = null;
});

describe("AgentRaisedPendingUserDecisionPanel", () => {
	it("提交或取消失败时保留当前选项与未提交草稿", async () => {
		const host = renderPanel({
			agentResponseGenerationTurnSequence: 3,
			onAnswer: vi.fn(async () => false),
			onDismiss: vi.fn(async () => false),
		});
		await act(async () => host.querySelector<HTMLInputElement>('input[value="option-b"]')?.click());
		await act(async () => findButtonByText(host, "提交回答")?.click());
		await act(async () => findButtonByText(host, "取消问题")?.click());
		expect(host.querySelector<HTMLInputElement>('input[value="option-b"]')?.checked).toBe(true);
		expect(host.textContent).toContain("恢复旧会话后怎么处理？");
		expect(localStorage.getItem("kanban.agent-raised-pending-user-decision-answer-drafts.v1")).toContain("option-b");
	});
	it("完整渲染多问与所有选项", () => {
		const host = renderPanel({ agentResponseGenerationTurnSequence: 3 });
		expect(host.textContent).toContain("恢复旧会话后怎么处理？");
		expect(host.textContent).toContain("只恢复");
		expect(host.textContent).toContain("恢复并继续");
		expect(host.textContent).toContain("是否保留后台通知？");
		expect(host.textContent).toContain("保留");
	});

	it("提交结构化答案时保留每道问题的归属", async () => {
		const onAnswer = vi.fn(async () => true);
		const host = renderPanel({ agentResponseGenerationTurnSequence: 3, onAnswer });
		const radio = host.querySelector<HTMLInputElement>('input[value="option-b"]');
		const checkbox = host.querySelector<HTMLButtonElement>('[role="checkbox"]');
		await act(async () => {
			radio?.click();
			checkbox?.click();
		});
		const submit = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "提交回答");
		await act(async () => {
			submit?.click();
		});
		expect(onAnswer).toHaveBeenCalledWith([
			expect.objectContaining({ decisionQuestionId: "question-0", selectedOptionIds: ["option-b"] }),
			expect.objectContaining({ decisionQuestionId: "question-1", selectedOptionIds: ["option-c"] }),
		]);
	});

	it("直接终端 prompt 推进 turnSequence 后自动折叠但不取消问题", () => {
		const host = renderPanel({ agentResponseGenerationTurnSequence: 3 });
		expect(host.textContent).toContain("恢复旧会话后怎么处理？");
		renderPanel({ agentResponseGenerationTurnSequence: 4 });
		expect(host.textContent).toContain("Agent 有一个尚未回答的问题");
		expect(host.textContent).not.toContain("恢复旧会话后怎么处理？");
	});

	it("显式取消调用 durable dismiss，不触发回答或 agent 生成", async () => {
		const onAnswer = vi.fn(async () => true);
		const onDismiss = vi.fn(async () => true);
		const host = renderPanel({ agentResponseGenerationTurnSequence: 3, onAnswer, onDismiss });
		const dismiss = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "取消问题");
		await act(async () => {
			dismiss?.click();
		});
		expect(onDismiss).toHaveBeenCalledTimes(1);
		expect(onAnswer).not.toHaveBeenCalled();
	});

	it("题干与选项说明按 markdown 渲染：换行、列表、加粗不再被压成一行", () => {
		const markdownDecision: RuntimeAgentRaisedPendingUserDecision = {
			...decision,
			orderedQuestions: [
				{
					decisionQuestionId: "question-0",
					headerMarkdown: "修复边界",
					questionMarkdown: "RVF 的 **fix_allowlist** 划到哪一层？\n\n第二段背景说明",
					selectionMode: "single",
					options: [
						{
							optionId: "option-a",
							label: "含该 skill 测试",
							description: "主审范围不变：\n- fixer 可补回归测试\n- install.sh 只读\n⚖️ 维度立场：完整性=高",
						},
					],
					allowsFreeformAnswer: true,
				},
			],
		};
		const host = renderPanel({ agentResponseGenerationTurnSequence: 3, decision: markdownDecision });
		expect(host.querySelector("strong")?.textContent).toBe("fix_allowlist");
		expect(host.querySelectorAll("p").length).toBeGreaterThanOrEqual(2);
		const optionBulletItems = Array.from(host.querySelectorAll("li")).map((item) => item.textContent);
		expect(optionBulletItems).toEqual(["fixer 可补回归测试", "install.sh 只读\n⚖️ 维度立场：完整性=高"]);
	});

	it("选中带 preview 的选项后以等宽块原样显示 preview（保留对齐空白）", async () => {
		const previewText = "方案        深度  成本\n▸ 发起 RVF   高    中";
		const previewDecision: RuntimeAgentRaisedPendingUserDecision = {
			...decision,
			orderedQuestions: [
				{
					decisionQuestionId: "question-0",
					headerMarkdown: null,
					questionMarkdown: "要不要发起 RVF？",
					selectionMode: "single",
					options: [
						{ optionId: "option-a", label: "发起 RVF", previewText },
						{ optionId: "option-b", label: "不发起" },
					],
					allowsFreeformAnswer: true,
				},
			],
		};
		const host = renderPanel({ agentResponseGenerationTurnSequence: 3, decision: previewDecision });
		expect(host.querySelector('figure[aria-label="选项预览"] pre')).toBeNull();
		await act(async () => {
			host.querySelector<HTMLInputElement>('input[value="option-a"]')?.click();
		});
		expect(host.querySelector('figure[aria-label="选项预览"] pre')?.textContent).toBe(previewText);
	});

	it("agent 正停在终端选择器上：默认折叠并提示可在终端作答，手动展开仍可在此作答", async () => {
		const onAnswer = vi.fn(async () => true);
		const host = renderPanel({
			agentResponseGenerationTurnSequence: 3,
			onAnswer,
			isAgentStoppedOnThisQuestionSelectorInLiveTerminal: true,
		});
		expect(host.textContent).toContain("Agent 正在终端里等你回答一个问题");
		expect(host.textContent).toContain("可直接在终端作答，或展开在此作答");
		expect(host.textContent).not.toContain("恢复旧会话后怎么处理？");
		await act(async () => {
			host.querySelector<HTMLButtonElement>('button[aria-label="展开问题"]')?.click();
		});
		expect(host.textContent).toContain("恢复旧会话后怎么处理？");
		expect(host.textContent).toContain("提交后会先在终端里按 Esc 关闭提问选择器");
		await act(async () => {
			findButtonByText(host, "提交回答")?.click();
		});
		expect(onAnswer).toHaveBeenCalledTimes(1);
	});

	it("Kanban / 系统重启后会话被 resume（提问活体已不是当前活体）而问题仍未回答时自动弹出", () => {
		const host = renderPanel({
			agentResponseGenerationTurnSequence: 3,
			isAgentStoppedOnThisQuestionSelectorInLiveTerminal: true,
		});
		expect(host.textContent).not.toContain("恢复旧会话后怎么处理？");
		renderPanel({
			agentResponseGenerationTurnSequence: 3,
			isAgentStoppedOnThisQuestionSelectorInLiveTerminal: false,
			isQuestionRaisedByEarlierAgentSessionIncarnation: true,
		});
		expect(host.textContent).toContain("Agent 有一个尚未回答的问题");
		expect(host.textContent).toContain("恢复旧会话后怎么处理？");
	});

	// 实测：Claude 在终端里按 Esc 拒答不触发任何 hook。用户拒答后在同一会话里继续输入，人轴离开
	// question——这不是「回来处理问题」的时刻，绝不能弹出面板打断人。
	it("同一会话里选择器消失（终端拒答后继续工作）不弹出面板", () => {
		const host = renderPanel({
			agentResponseGenerationTurnSequence: 3,
			isAgentStoppedOnThisQuestionSelectorInLiveTerminal: true,
		});
		renderPanel({
			agentResponseGenerationTurnSequence: 4,
			isAgentStoppedOnThisQuestionSelectorInLiveTerminal: false,
			isQuestionRaisedByEarlierAgentSessionIncarnation: false,
		});
		expect(host.textContent).toContain("Agent 有一个尚未回答的问题");
		expect(host.textContent).not.toContain("恢复旧会话后怎么处理？");
	});

	it("答案已保存但未送达：只读回显答案与失败原因，重试投递沿用已记下的答案，不再提供取消", async () => {
		const onAnswer = vi.fn(async () => true);
		const onFillAnswer = vi.fn();
		const recordedAnswerQuestionAnswers = [
			{ decisionQuestionId: "question-0", selectedOptionIds: ["option-b"], freeformText: "先测再修" },
			{ decisionQuestionId: "question-1", selectedOptionIds: [], freeformText: null },
		];
		const host = renderPanel({
			agentResponseGenerationTurnSequence: 3,
			onFillAnswer,
			onAnswer,
			decision: {
				...decision,
				answerDeliveryState: "delivery_failed",
				lastAnswerDeliveryFailureReason: "无法恢复该任务的 agent 会话运行时",
				recordedAnswerQuestionAnswers,
			},
		});
		expect(host.textContent).toContain("答案已保存，尚未送达 agent");
		act(() => host.querySelector<HTMLButtonElement>('[aria-label="展开问题"]')?.click());
		expect(host.textContent).toContain("你的选择：恢复并继续");
		expect(host.textContent).toContain("未选只恢复等待用户");
		act(() => findButtonByText(host, "填入终端")?.click());
		expect(onFillAnswer).toHaveBeenCalledOnce();
		const message = onFillAnswer.mock.calls[0]?.[0];
		expect(message).toContain("[未选] 只恢复");
		expect(message).toContain("[已选] 恢复并继续");
		expect(message).toContain("先测再修");
		expect(message).not.toContain("答案投递标识");
		expect(onAnswer).not.toHaveBeenCalled();
		expect(host.textContent).toContain("补充说明：先测再修");
		expect(host.textContent).toContain("未送达原因：无法恢复该任务的 agent 会话运行时");
		expect(findButtonByText(host, "取消问题")).toBeUndefined();
		await act(async () => {
			findButtonByText(host, "重试投递")?.click();
		});
		expect(onAnswer).toHaveBeenCalledWith(recordedAnswerQuestionAnswers);
	});

	it("填入保留多选、未选评论与预览，在投递过程中禁用", () => {
		const fill = vi.fn();
		const saved: RuntimeAgentRaisedPendingUserDecision = {
			...decision,
			orderedQuestions: decision.orderedQuestions.map((q) => ({
				...q,
				selectionMode: "multiple",
				options: [...q.options, { optionId: "skip", label: "跳过", previewText: "示例\n  保留缩进" }],
			})),
			answerDeliveryState: "delivery_failed",
			recordedAnswerQuestionAnswers: [
				{
					decisionQuestionId: "question-0",
					selectedOptionIds: ["option-a", "option-b"],
					freeformText: null,
					optionComments: [{ optionId: "skip", text: "不采用" }],
				},
			],
		};
		const host = renderPanel({ decision: saved, agentResponseGenerationTurnSequence: 3, onFillAnswer: fill });
		act(() => host.querySelector<HTMLButtonElement>('[aria-label="展开问题"]')?.click());
		act(() => findButtonByText(host, "填入终端")?.click());
		const message = fill.mock.calls[0]?.[0];
		expect(message).toContain("[已选] 只恢复");
		expect(message).toContain("[已选] 恢复并继续");
		expect(message).toContain("[未选] 跳过\n示例\n  保留缩进\n选项评论：不采用");
		renderPanel({
			decision: { ...saved, answerDeliveryState: "delivery_in_progress" },
			agentResponseGenerationTurnSequence: 3,
			onFillAnswer: fill,
		});
		expect(findButtonByText(host, "填入终端")?.disabled).toBe(true);
		expect(findButtonByText(host, "复制完整问答")?.disabled).toBe(false);
	});
	it("旧单问的顶层选择与补充仍能复制，待确认提示清除 Error 前缀", () => {
		const fill = vi.fn();
		const host = renderPanel({
			agentResponseGenerationTurnSequence: 3,
			onFillAnswer: fill,
			decision: {
				...decision,
				answerDeliveryState: "delivery_unconfirmed",
				lastAnswerDeliveryFailureReason: "Error: 暂无回执",
				options: [{ optionId: "option-0", label: "只恢复" }],
				orderedQuestions: decision.orderedQuestions.slice(0, 1).map((q) => ({ ...q, decisionQuestionId: "old" })),
				recordedAnswerQuestionAnswers: [
					{ decisionQuestionId: "question-0", selectedOptionIds: ["option-0"], freeformText: "保留补充" },
				],
			},
		});
		act(() => host.querySelector<HTMLButtonElement>('[aria-label="展开问题"]')?.click());
		expect(host.textContent).toContain("确认进度：暂无回执");
		act(() => findButtonByText(host, "填入终端")?.click());
		expect(fill.mock.calls[0]?.[0]).toMatch(/^\n.*\[已选\] 只恢复.*保留补充\n$/su);
	});
	it("只保存尚未开始发送的答案仍提供首次投递入口", async () => {
		const onAnswer = vi.fn(async () => true);
		const recordedAnswerQuestionAnswers = [
			{ decisionQuestionId: "question-0", selectedOptionIds: [], freeformText: "采用现有实现" },
		];
		const host = renderPanel({
			agentResponseGenerationTurnSequence: 3,
			onAnswer,
			decision: { ...decision, answerDeliveryState: "answer_recorded", recordedAnswerQuestionAnswers },
		});
		act(() => host.querySelector<HTMLButtonElement>('[aria-label="展开问题"]')?.click());
		const send = findButtonByText(host, "投递已保存的回答");
		expect(send).toBeDefined();
		await act(async () => send?.click());
		expect(onAnswer).toHaveBeenCalledWith(recordedAnswerQuestionAnswers);
	});

	it("待确认答案默认折叠，核验和人工确认均不重投，换代后保持折叠", async () => {
		const onAnswer = vi.fn(async () => true);
		const onReconcileDelivery = vi.fn(async () => true);
		const onConfirmHandled = vi.fn(async () => true);
		const savedDecision: RuntimeAgentRaisedPendingUserDecision = {
			...decision,
			answerDeliveryState: "delivery_unconfirmed",
			recordedAnswerQuestionAnswers: [
				{ decisionQuestionId: "question-0", selectedOptionIds: [], freeformText: "已处理" },
			],
		};
		const host = renderPanel({
			decision: savedDecision,
			agentResponseGenerationTurnSequence: 3,
			onAnswer,
			onReconcileDelivery,
			onConfirmHandled,
		});
		expect(host.textContent).toContain("答案已保存，送达待确认");
		expect(host.textContent).not.toContain("补充说明：已处理");
		renderPanel({
			decision: savedDecision,
			agentResponseGenerationTurnSequence: 3,
			isQuestionRaisedByEarlierAgentSessionIncarnation: true,
		});
		expect(host.querySelector('[aria-label="展开问题"]')).not.toBeNull();
		renderPanel({
			decision: savedDecision,
			agentResponseGenerationTurnSequence: 3,
			onAnswer,
			onReconcileDelivery,
			onConfirmHandled,
		});
		act(() => host.querySelector<HTMLButtonElement>('[aria-label="展开问题"]')?.click());
		expect(findButtonByText(host, "重试投递")).toBeUndefined();
		await act(async () => findButtonByText(host, "重新核验送达")?.click());
		await act(async () => findButtonByText(host, "我已在终端确认处理")?.click());
		expect(onReconcileDelivery).toHaveBeenCalledOnce();
		expect(onConfirmHandled).toHaveBeenCalledOnce();
		expect(onAnswer).not.toHaveBeenCalled();
	});
});

describe("useAgentRaisedPendingUserDecision 实时会话绑定", () => {
	it("当前会话收到 AskUserQuestion hook activity 后立即重查 durable decision", async () => {
		listPendingUserDecisionsQueryMock
			.mockResolvedValueOnce({ decisions: [] })
			.mockResolvedValueOnce({ decisions: [createDecisionForTask("task-1")] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(container.textContent).toBe("none");

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={{
						activityText: "Waiting for your answer",
						toolName: "AskUserQuestion",
						toolInputSummary: null,
						finalMessage: null,
						hookEventName: "PreToolUse",
						notificationType: null,
						source: "claude",
					}}
				/>,
			);
		});

		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("task-1:question-1");
	});

	it("切到 By-the-way 子会话后只接纳子 taskId 的响应，迟到的主会话响应不能串台", async () => {
		let resolveMainQuery: ((value: { decisions: RuntimeAgentRaisedPendingUserDecision[] }) => void) | null = null;
		listPendingUserDecisionsQueryMock.mockImplementation(({ taskId }: { taskId: string }) => {
			if (taskId === "task-1") {
				return new Promise<{ decisions: RuntimeAgentRaisedPendingUserDecision[] }>((resolve) => {
					resolveMainQuery = resolve;
				});
			}
			return Promise.resolve({ decisions: [createDecisionForTask(taskId)] });
		});
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-conversation-session-child"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(container.textContent).toBe("task-conversation-session-child:question-1");

		await act(async () => {
			resolveMainQuery?.({ decisions: [createDecisionForTask("task-1")] });
		});
		expect(container.textContent).toBe("task-conversation-session-child:question-1");
	});

	it("取消失败（面板手里的记录已不是最新）后重新拉取账本，面板改为呈现最新状态而不是卡在旧记录上", async () => {
		const staleDecision = createDecisionForTask("task-1");
		const latestDecision = { ...createDecisionForTask("task-1"), decisionId: "task-1:ask-user-question:同一问题" };
		listPendingUserDecisionsQueryMock
			.mockResolvedValueOnce({ decisions: [staleDecision] })
			.mockResolvedValueOnce({ decisions: [latestDecision] });
		dismissPendingUserDecisionMutateMock.mockResolvedValueOnce({ ok: false, error: "cannot be dismissed" });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(container.textContent).toBe("task-1:question-1");
		await act(async () => {
			await latestPendingUserDecisionHookResult?.dismiss();
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("task-1:ask-user-question:同一问题");
	});

	it("重试和重新核验均如实说明确定未发的原因", async () => {
		listPendingUserDecisionsQueryMock.mockResolvedValue({ decisions: [decision] });
		answerPendingUserDecisionMutateMock.mockResolvedValueOnce({
			ok: true,
			delivered: false,
			answerDeliveryState: "delivery_failed",
			lastAnswerDeliveryFailureReason: "Error: 原题未核实",
		});
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		await act(async () => {
			await latestPendingUserDecisionHookResult?.answer([]);
		});
		expect(warningSpy).toHaveBeenLastCalledWith("答案已保存，尚未送达。原题未核实");
		await act(async () => {
			await latestPendingUserDecisionHookResult?.reconcileDelivery();
		});
		expect(warningSpy).toHaveBeenLastCalledWith("已确认未发送。原题未核实");
		expect(answerPendingUserDecisionMutateMock).toHaveBeenCalledOnce();
	});
	it("回答被拒（记录已在终端里了结）后重新拉取，已了结的问题从面板消失", async () => {
		listPendingUserDecisionsQueryMock
			.mockResolvedValueOnce({ decisions: [createDecisionForTask("task-1")] })
			.mockResolvedValueOnce({ decisions: [] });
		answerPendingUserDecisionMutateMock.mockResolvedValueOnce({ ok: false, delivered: false, error: "is answered" });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		let answered: boolean | undefined;
		await act(async () => {
			answered = await latestPendingUserDecisionHookResult?.answer([
				{ decisionQuestionId: "question-0", selectedOptionIds: ["option-a"], freeformText: null },
			]);
		});
		expect(answered).toBe(false);
		expect(container.textContent).toBe("none");
		expect(toastErrorSpy).toHaveBeenCalledWith("is answered", expect.objectContaining({ id: "error:is answered" }));
	});

	it("高频相同语义对象新引用与 verification.checkedAtMs 变化不触发重复请求，且带独立请求上下文与 signal", async () => {
		listPendingUserDecisionsQueryMock.mockResolvedValue({ decisions: [] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		const makeHookActivity = (): RuntimeTaskHookActivity => ({
			activityText: "Running tool",
			toolName: "Bash",
			toolInputSummary: "npm test",
			finalMessage: null,
			hookEventName: "PreToolUse",
			notificationType: null,
			source: "codex",
		});

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={makeHookActivity()}
					runtimeSessionPromptSubmissionAcceptance={{
						status: "pending",
						attemptedAtMs: 1000,
						runtimeSessionIncarnationId: "inc-1",
						verification: {
							checkedAtMs: 1001,
							nextCheckAtMs: 2000,
							consecutiveUnchangedCheckCount: 1,
							reason: "scanning_native_transcript",
						},
					}}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);
		expect(listPendingUserDecisionsQueryMock).toHaveBeenLastCalledWith(
			{ taskId: "task-1" },
			expect.objectContaining({
				signal: expect.any(AbortSignal),
				context: { sendAsIndependentHttpRequest: true },
			}),
		);

		// 多次 task_sessions_updated 重推新对象引用和 verification.checkedAtMs：不应再发新请求。
		for (let i = 0; i < 5; i++) {
			await act(async () => {
				root?.render(
					<PendingUserDecisionHookHarness
						workspaceId="workspace-1"
						taskId="task-1"
						runtimeSessionLatestHookActivity={makeHookActivity()}
						runtimeSessionPromptSubmissionAcceptance={{
							status: "pending",
							attemptedAtMs: 1000,
							runtimeSessionIncarnationId: "inc-1",
							verification: {
								checkedAtMs: 2000 + i * 150,
								nextCheckAtMs: 3000 + i * 150,
								consecutiveUnchangedCheckCount: 2 + i,
								reason: "scanning_native_transcript",
							},
						}}
					/>,
				);
			});
		}
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);
	});

	it("在途请求期间的多次真实 hook 变更合并为单飞 + 至多一次尾部同步", async () => {
		let resolveFirst!: (value: { decisions: RuntimeAgentRaisedPendingUserDecision[] }) => void;
		listPendingUserDecisionsQueryMock
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveFirst = resolve;
					}),
			)
			.mockResolvedValue({ decisions: [createDecisionForTask("task-1")] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);

		for (let step = 1; step <= 4; step++) {
			await act(async () => {
				root?.render(
					<PendingUserDecisionHookHarness
						workspaceId="workspace-1"
						taskId="task-1"
						runtimeSessionLatestHookActivity={{
							activityText: `step-${step}`,
							toolName: "Bash",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "PreToolUse",
							notificationType: null,
							source: "codex",
						}}
					/>,
				);
			});
		}
		// 单飞保护：首请求尚未结束时不并发发新请求。
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);

		await act(async () => {
			resolveFirst({ decisions: [] });
		});
		// 结束后最多补查一次尾部同步。
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("task-1:question-1");
	});

	it("组件卸载或切换任务时立即 abort 在途请求，且迟到的超时错误绝不弹 toast", async () => {
		let rejectFirst!: (error: Error) => void;
		let capturedSignal: AbortSignal | undefined;
		listPendingUserDecisionsQueryMock.mockImplementationOnce(
			(_input: { taskId: string }, options?: { signal?: AbortSignal }) => {
				capturedSignal = options?.signal;
				return new Promise((_resolve, reject) => {
					rejectFirst = reject;
				});
			},
		);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="kimqcvgglqm5~cline-kanban"
					taskId="4f207"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(capturedSignal?.aborted).toBe(false);

		await act(async () => {
			root?.unmount();
		});
		root = null;
		expect(capturedSignal?.aborted).toBe(true);

		await act(async () => {
			rejectFirst(new Error("所属实例「M4 MM」在 20 秒内没有应答。"));
		});
		expect(toastErrorSpy).not.toHaveBeenCalled();
	});

	it("被动后台刷新超时不弹全局 toast 并进入退避；提问类高优 hook 可穿透退避立即重查", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
		listPendingUserDecisionsQueryMock
			.mockRejectedValueOnce(new Error("所属实例「M4 MM」在 20 秒内没有应答。"))
			.mockResolvedValueOnce({ decisions: [createDecisionForTask("task-1")] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="kimqcvgglqm5~cline-kanban"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);
		expect(toastErrorSpy).not.toHaveBeenCalled();

		// 退避期内的普通 hook 变更不再立即重发。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="kimqcvgglqm5~cline-kanban"
					taskId="task-1"
					runtimeSessionLatestHookActivity={{
						activityText: "ordinary bash",
						toolName: "Bash",
						toolInputSummary: null,
						finalMessage: null,
						hookEventName: "PreToolUse",
						notificationType: null,
						source: "codex",
					}}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);

		// 提问类高优 hook 穿透退避立即拉取。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="kimqcvgglqm5~cline-kanban"
					taskId="task-1"
					runtimeSessionLatestHookActivity={{
						activityText: "Waiting for answer",
						toolName: "AskUserQuestion",
						toolInputSummary: null,
						finalMessage: null,
						hookEventName: "PreToolUse",
						notificationType: null,
						source: "claude",
					}}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("task-1:question-1");
	});

	it("被动刷新超时后按有界退避自动恢复拉取（最多 3 次），不会在 Agent 停等时永远空白", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
		listPendingUserDecisionsQueryMock
			.mockRejectedValueOnce(new Error("所属实例「M4 MM」在 20 秒内没有应答。"))
			.mockResolvedValueOnce({ decisions: [createDecisionForTask("task-1")] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="kimqcvgglqm5~cline-kanban"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);
		expect(container.textContent).toBe("none");

		// 即使没有新 hook，15 秒退避到期后自动恢复并渲染待答问题。
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("task-1:question-1");
		expect(toastErrorSpy).not.toHaveBeenCalled();

		// 持续失败时最多自动恢复 3 次（共 1 + 3 = 4 次），不无限轮询。
		listPendingUserDecisionsQueryMock.mockReset();
		listPendingUserDecisionsQueryMock.mockRejectedValue(new Error("持续超时"));
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="kimqcvgglqm5~cline-kanban"
					taskId="task-2"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(300_000);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(4);
		expect(toastErrorSpy).not.toHaveBeenCalled();
	});

	it("已保存答案的自动送达核验定时器穿透 15 秒被动退避，不被普通刷新失败吞掉", async () => {
		vi.useFakeTimers();
		const now = new Date("2026-12-08T00:00:00Z").getTime();
		vi.setSystemTime(now);
		const unconfirmedDecision: RuntimeAgentRaisedPendingUserDecision = {
			...createDecisionForTask("task-1"),
			answerDeliveryState: "delivery_unconfirmed",
			recordedAnswerQuestionAnswers: [
				{ decisionQuestionId: "question-0", selectedOptionIds: ["option-a"], freeformText: null },
			],
			answerDeliveryNextReconciliationAt: now + 5_000,
		};
		listPendingUserDecisionsQueryMock
			.mockResolvedValueOnce({ decisions: [unconfirmedDecision] })
			.mockRejectedValueOnce(new Error("普通 hook 刷新瞬时超时"))
			.mockResolvedValueOnce({ decisions: [] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(container.textContent).toBe("task-1:question-1");

		// 1 秒后普通 hook 触发一次被动失败并写入 15 秒退避。
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_000);
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={{
						activityText: "bash",
						toolName: "Bash",
						toolInputSummary: null,
						finalMessage: null,
						hookEventName: "PreToolUse",
						notificationType: null,
						source: "codex",
					}}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);

		// 第 5 秒时送达核验定时器必须穿透退避立即重查并清掉已送达问题。
		await act(async () => {
			await vi.advanceTimersByTimeAsync(4_000);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(3);
		expect(container.textContent).toBe("none");
	});

	it("dismiss 成功后中止并作废取消前在途查询，迟到回包不能把已取消问题重新显示", async () => {
		let resolveStaleQuery!: (value: { decisions: RuntimeAgentRaisedPendingUserDecision[] }) => void;
		let capturedStaleSignal: AbortSignal | undefined;
		listPendingUserDecisionsQueryMock
			.mockResolvedValueOnce({ decisions: [createDecisionForTask("task-1")] })
			.mockImplementationOnce((_input: { taskId: string }, options?: { signal?: AbortSignal }) => {
				capturedStaleSignal = options?.signal;
				return new Promise((resolve) => {
					resolveStaleQuery = resolve;
				});
			});
		dismissPendingUserDecisionMutateMock.mockResolvedValueOnce({ ok: true });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(container.textContent).toBe("task-1:question-1");

		// 触发一次仍在途的被动查询。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-1"
					runtimeSessionLatestHookActivity={{
						activityText: "tool",
						toolName: "Bash",
						toolInputSummary: null,
						finalMessage: null,
						hookEventName: "PreToolUse",
						notificationType: null,
						source: "codex",
					}}
				/>,
			);
		});
		expect(capturedStaleSignal?.aborted).toBe(false);

		// 用户点击取消并成功。
		await act(async () => {
			const dismissed = await latestPendingUserDecisionHookResult?.dismiss();
			expect(dismissed).toBe(true);
		});
		expect(capturedStaleSignal?.aborted).toBe(true);
		expect(container.textContent).toBe("none");

		// 取消前的查询此时迟到返回旧问题：绝不能重新把问题塞回面板。
		await act(async () => {
			resolveStaleQuery({ decisions: [createDecisionForTask("task-1")] });
		});
		expect(container.textContent).toBe("none");
	});

	it("任务 A 发起 dismiss 后立刻切到任务 B，任务 A 的迟到成功回执不会作废任务 B 的在途查询", async () => {
		let resolveDismissTaskA!: (value: { ok: boolean }) => void;
		let resolveTaskBQuery!: (value: { decisions: RuntimeAgentRaisedPendingUserDecision[] }) => void;
		listPendingUserDecisionsQueryMock.mockImplementation(({ taskId }: { taskId: string }) => {
			if (taskId === "task-a") {
				return Promise.resolve({ decisions: [createDecisionForTask("task-a")] });
			}
			return new Promise((resolve) => {
				resolveTaskBQuery = resolve;
			});
		});
		dismissPendingUserDecisionMutateMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveDismissTaskA = resolve;
				}),
		);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-a"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(container.textContent).toBe("task-a:question-1");

		let dismissPromise: Promise<boolean> | undefined;
		act(() => {
			dismissPromise = latestPendingUserDecisionHookResult?.dismiss();
		});

		// 在任务 A 的 dismiss 尚未返回前切到同项目的任务 B。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-b"
					runtimeSessionLatestHookActivity={null}
				/>,
			);
		});
		expect(container.textContent).toBe("none");

		// 任务 A 的 dismiss 此时成功返回：绝不能递增共用序号作废任务 B 的在途查询。
		await act(async () => {
			resolveDismissTaskA({ ok: true });
			await dismissPromise;
		});

		// 任务 B 的有效响应随后到达，必须正常渲染任务 B 的待答问题。
		await act(async () => {
			resolveTaskBQuery({ decisions: [createDecisionForTask("task-b")] });
		});
		expect(container.textContent).toBe("task-b:question-1");
	});

	it("无 Hook 的 Antigravity 会话切入/切出 user/live/question 时自动被动刷新并穿透失败退避", async () => {
		const agyDecision: RuntimeAgentRaisedPendingUserDecision = {
			...createDecisionForTask("task-agy"),
			agentId: "antigravity",
		};
		listPendingUserDecisionsQueryMock
			.mockRejectedValueOnce(new Error("transient timeout"))
			.mockResolvedValueOnce({ decisions: [agyDecision] })
			.mockResolvedValueOnce({ decisions: [] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="agent"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind={null}
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);

		// 相同语义字段重新渲染不应触发重复请求（防风暴）。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="agent"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind={null}
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(1);

		// Antigravity 翻入 user/live/question：虽无 Hook 且处于退避窗口，仍应立即穿透退避拉取。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="user"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind="question"
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("task-agy:question-1");

		// 用户在终端作答后离开 question 回到 agent/live/null：立即重查并收起。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="agent"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind={null}
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(3);
		expect(container.textContent).toBe("none");
	});

	it("Antigravity 活体停在提问选择器时默认折叠但展开后允许直接提交，并展示 Esc 提示", async () => {
		const onAnswer = vi.fn(async () => true);
		const agyDecision: RuntimeAgentRaisedPendingUserDecision = {
			...createDecisionForTask("task-agy-panel"),
			agentId: "antigravity",
		};
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<AgentRaisedPendingUserDecisionPanel
					workspaceId="workspace-1"
					decision={agyDecision}
					isSubmitting={false}
					onAnswer={onAnswer}
					onDismiss={async () => true}
					agentResponseGenerationTurnSequence={1}
					isAgentStoppedOnThisQuestionSelectorInLiveTerminal={true}
					isQuestionRaisedByEarlierAgentSessionIncarnation={false}
				/>,
			);
		});
		expect(container.textContent).toContain("可直接在终端作答，或展开在此作答");

		const expandButton = container.querySelector<HTMLButtonElement>("button[aria-label='展开问题']");
		expect(expandButton).not.toBeNull();
		await act(async () => {
			expandButton?.click();
		});
		expect(container.textContent).toContain("提交后会先在终端里按 Esc 关闭提问选择器");
		const submitButton = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("提交回答"),
		);
		expect(submitButton?.disabled).toBe(false);
	});

	it("同态（user/live/question）下账本修订号变化时立即刷新切换到新题，且旧投递失败记录不遮挡新待答问题", async () => {
		const failedOldDecision: RuntimeAgentRaisedPendingUserDecision = {
			...createDecisionForTask("task-agy-rev"),
			decisionId: "task-agy-rev:q1",
			agentId: "antigravity",
			answerDeliveryState: "delivery_failed",
			recordedAnswerQuestionAnswers: [
				{ decisionQuestionId: "question-0", selectedOptionIds: ["option-0"], freeformText: null },
			],
		};
		const freshPendingDecision: RuntimeAgentRaisedPendingUserDecision = {
			...createDecisionForTask("task-agy-rev"),
			decisionId: "task-agy-rev:q2",
			agentId: "antigravity",
		};
		listPendingUserDecisionsQueryMock
			.mockResolvedValueOnce({ decisions: [failedOldDecision] })
			.mockResolvedValueOnce({ decisions: [failedOldDecision, freshPendingDecision] });
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy-rev"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="user"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind="question"
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
					runtimeSessionUserQuestionLedgerRevision="task-agy-rev:q1:answered::delivery_failed"
				/>,
			);
		});
		expect(container.textContent).toBe("task-agy-rev:q1");

		// 会话 facet 仍为 user/live/question，仅账本修订号变化：立即刷新并优先展示最新未作答的 q2。
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy-rev"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="user"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind="question"
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
					runtimeSessionUserQuestionLedgerRevision="task-agy-rev:q2:pending::not_answered"
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toBe("task-agy-rev:q2");

		// 账本修订号从非空归零（最后待答记录在终端作答了结），即使前次拉取失败处于退避期也应穿透退避并收起。
		listPendingUserDecisionsQueryMock
			.mockRejectedValueOnce(new Error("transient network error"))
			.mockResolvedValueOnce({ decisions: [] });
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy-rev"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="user"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind="review"
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
					runtimeSessionUserQuestionLedgerRevision="task-agy-rev:q2:pending:interrupted_without_answer:not_answered"
				/>,
			);
		});
		await act(async () => {
			root?.render(
				<PendingUserDecisionHookHarness
					workspaceId="workspace-1"
					taskId="task-agy-rev"
					runtimeSessionLatestHookActivity={null}
					runtimeSessionTurnOwner="user"
					runtimeSessionLiveness="live"
					runtimeSessionUserTurnKind="review"
					runtimeSessionIncarnationId="inc-1"
					runtimeSessionNativeSessionId="native-agy-1"
					runtimeSessionUserQuestionLedgerRevision={null}
				/>,
			);
		});
		expect(listPendingUserDecisionsQueryMock).toHaveBeenCalledTimes(4);
		expect(container.textContent).toBe("none");
	});

	it("用户绕过面板在终端推进到新回合后，延迟到达的中断标记不会反向自动弹开已折叠的面板", async () => {
		const agyDecision: RuntimeAgentRaisedPendingUserDecision = {
			...createDecisionForTask("task-agy-no-reopen"),
			agentId: "antigravity",
		};
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);

		await act(async () => {
			root?.render(
				<AgentRaisedPendingUserDecisionPanel
					workspaceId="workspace-1"
					decision={agyDecision}
					isSubmitting={false}
					onAnswer={async () => true}
					onDismiss={async () => true}
					agentResponseGenerationTurnSequence={1}
					isAgentStoppedOnThisQuestionSelectorInLiveTerminal={true}
					isQuestionRaisedByEarlierAgentSessionIncarnation={false}
				/>,
			);
		});
		expect(container.querySelector("button[aria-label='展开问题']")).not.toBeNull();

		// 用户在终端按 Esc 并发出新消息，回合号递增至 2，随后延迟对账才补回 interrupted_without_answer。
		await act(async () => {
			root?.render(
				<AgentRaisedPendingUserDecisionPanel
					workspaceId="workspace-1"
					decision={{ ...agyDecision, nativeToolCallOutcome: "interrupted_without_answer" }}
					isSubmitting={false}
					onAnswer={async () => true}
					onDismiss={async () => true}
					agentResponseGenerationTurnSequence={2}
					isAgentStoppedOnThisQuestionSelectorInLiveTerminal={false}
					isQuestionRaisedByEarlierAgentSessionIncarnation={true}
				/>,
			);
		});
		// 面板必须保持折叠，绝不反向弹开挡住终端。
		expect(container.querySelector("button[aria-label='展开问题']")).not.toBeNull();
		expect(container.querySelector("button[aria-label='折叠问题']")).toBeNull();
	});
});
