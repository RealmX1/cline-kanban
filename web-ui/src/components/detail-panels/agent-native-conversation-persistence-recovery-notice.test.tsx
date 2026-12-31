import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentNativeConversationPersistenceRecoveryNotice } from "@/components/detail-panels/agent-native-conversation-persistence-recovery-notice";
import type { RuntimeTaskAgentSessionInitialization, RuntimeTaskSessionSummary } from "@/runtime/types";

const readRecovery = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-card-action-query", () => ({ readInitialPromptRecoveryInWorkspace: readRecovery }));

const conversationFromTaskAChosenForAdoption: RuntimeTaskAgentSessionInitialization = {
	sourceAgentId: "cursor",
	sourceSessionId: "11111111-1111-4111-8111-111111111111",
	sourceSessionReuseMode: "resume_existing_session",
	sourceSessionWorkingDirectoryPath: "/tmp/worktrees/task-a",
};

// 真实的会话选择器要走 tRPC 拉会话列表；这里只关心「恢复条把选中值存在哪、何时清空」，
// 所以换成一个受控桩：一个按钮把固定对话写进 onChange，一段文字回显当前受控值。
vi.mock("@/components/task-agent-session-initialization-control", () => ({
	TaskAgentSessionInitializationControl: ({
		value,
		onChange,
		onIncompleteSessionInitializationReasonChange,
	}: {
		value: RuntimeTaskAgentSessionInitialization | undefined;
		onChange: (value: RuntimeTaskAgentSessionInitialization | undefined) => void;
		onIncompleteSessionInitializationReasonChange?: (
			reason: "pending_reuse_mode" | "invalid_session_id" | null,
		) => void;
	}) => (
		<div>
			<span data-testid="adoption-candidate-currently-selected-in-picker">
				{value?.sourceSessionId ?? "未选择待迁入对话"}
			</span>
			<button type="button" onClick={() => onChange(conversationFromTaskAChosenForAdoption)}>
				在选择器里选中一段对话
			</button>
			<button type="button" onClick={() => onIncompleteSessionInitializationReasonChange?.("invalid_session_id")}>
				模拟输入框改成无效UUID
			</button>
			<button type="button" onClick={() => onIncompleteSessionInitializationReasonChange?.(null)}>
				模拟恢复有效UUID
			</button>
		</div>
	),
}));

function createSummaryWithConversationNeverEstablishedInAgentNativeStore(
	taskId: string,
	observedAt = 1,
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "awaiting_review",
		agentId: "cursor",
		workspacePath: `/tmp/worktrees/${taskId}`,
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: "exit",
		exitCode: 1,
		lastHookAt: null,
		latestHookActivity: null,
		agentNativeConversationPersistenceObservation: {
			persistenceStatus: "conversation_never_established_in_agent_native_store",
			nativeSessionId: null,
			workingDirectoryPath: `/tmp/worktrees/${taskId}`,
			suspectedBlockingCause: null,
			observedAt,
		},
	};
}

// AlertDialog 走 Radix Portal，挂在 document.body 上而不是测试容器里。
function findButtonInDocumentByLabel(label: string): HTMLButtonElement | null {
	return [...document.body.querySelectorAll("button")].find((button) => button.textContent?.trim() === label) ?? null;
}

function readAdoptionCandidateCurrentlySelectedInPicker(): string | null {
	return (
		document.body.querySelector('[data-testid="adoption-candidate-currently-selected-in-picker"]')?.textContent ??
		null
	);
}

describe("AgentNativeConversationPersistenceRecoveryNotice", () => {
	let container: HTMLDivElement;
	let root: Root;
	const adoptExistingAgentConversationAndResume = vi.fn(
		async (_initialization: RuntimeTaskAgentSessionInitialization) => {},
	);

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		adoptExistingAgentConversationAndResume.mockClear();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	function renderRecoveryNoticeForSummary(summary: RuntimeTaskSessionSummary): void {
		act(() => {
			root.render(
				<AgentNativeConversationPersistenceRecoveryNotice
					summary={summary}
					workspaceId="workspace-1"
					originalTaskPromptForFreshStart="/cline-kanban-local-deploy"
					isRestartingAgentSession={false}
					onAdoptExistingAgentConversationAndResume={adoptExistingAgentConversationAndResume}
				/>,
			);
		});
	}

	function chooseConversationInAdoptDialogThenCancel(): void {
		act(() => {
			findButtonInDocumentByLabel("从既有 Cursor 对话迁入…")?.click();
		});
		act(() => {
			findButtonInDocumentByLabel("在选择器里选中一段对话")?.click();
		});
		// 前置健全性：选中后「迁入并续跑」确实可点，否则下面「切会话后不可点」的断言就没有意义。
		expect(findButtonInDocumentByLabel("迁入并续跑")?.disabled).toBe(false);
		act(() => {
			findButtonInDocumentByLabel("取消")?.click();
		});
		expect(findButtonInDocumentByLabel("迁入并续跑")).toBeNull();
	}

	it("同一个实例切到另一条会话（summary.taskId 变化）后，上一条会话选中的待迁入对话被清空、迁入按钮不可用", () => {
		renderRecoveryNoticeForSummary(createSummaryWithConversationNeverEstablishedInAgentNativeStore("task-a"));
		chooseConversationInAdoptDialogThenCancel();

		// 宿主面板不卸载、只把 summary 换成另一张卡的（CardDetailView 切卡 / 切子会话就是这样）。
		renderRecoveryNoticeForSummary(createSummaryWithConversationNeverEstablishedInAgentNativeStore("task-b"));
		act(() => {
			findButtonInDocumentByLabel("从既有 Cursor 对话迁入…")?.click();
		});

		expect(readAdoptionCandidateCurrentlySelectedInPicker()).toBe("未选择待迁入对话");
		const adoptAndResumeButton = findButtonInDocumentByLabel("迁入并续跑");
		expect(adoptAndResumeButton?.disabled).toBe(true);
		act(() => {
			adoptAndResumeButton?.click();
		});
		expect(adoptExistingAgentConversationAndResume).not.toHaveBeenCalled();
	});

	it("同一条会话的 summary 更新（taskId 不变）不会清掉已选中的待迁入对话", () => {
		renderRecoveryNoticeForSummary(createSummaryWithConversationNeverEstablishedInAgentNativeStore("task-a", 1));
		chooseConversationInAdoptDialogThenCancel();

		renderRecoveryNoticeForSummary(createSummaryWithConversationNeverEstablishedInAgentNativeStore("task-a", 2));
		act(() => {
			findButtonInDocumentByLabel("从既有 Cursor 对话迁入…")?.click();
		});

		expect(readAdoptionCandidateCurrentlySelectedInPicker()).toBe(
			conversationFromTaskAChosenForAdoption.sourceSessionId,
		);
		act(() => {
			findButtonInDocumentByLabel("迁入并续跑")?.click();
		});
		expect(adoptExistingAgentConversationAndResume).toHaveBeenCalledWith(conversationFromTaskAChosenForAdoption);
	});

	it("选中既有对话后若输入框被改成无效 UUID，禁用「迁入并续跑」且不会误提交旧会话", () => {
		renderRecoveryNoticeForSummary(createSummaryWithConversationNeverEstablishedInAgentNativeStore("task-a"));
		act(() => {
			findButtonInDocumentByLabel("从既有 Cursor 对话迁入…")?.click();
		});
		act(() => {
			findButtonInDocumentByLabel("在选择器里选中一段对话")?.click();
		});
		expect(findButtonInDocumentByLabel("迁入并续跑")?.disabled).toBe(false);

		act(() => {
			findButtonInDocumentByLabel("模拟输入框改成无效UUID")?.click();
		});
		const adoptButton = findButtonInDocumentByLabel("迁入并续跑");
		expect(adoptButton?.disabled).toBe(true);
		act(() => {
			adoptButton?.click();
		});
		expect(adoptExistingAgentConversationAndResume).not.toHaveBeenCalled();

		act(() => {
			findButtonInDocumentByLabel("模拟恢复有效UUID")?.click();
		});
		expect(findButtonInDocumentByLabel("迁入并续跑")?.disabled).toBe(false);
	});

	it.each(["not_delivered", "unknown"])("Codex 首发 %s 只在预览确认后重开，换代关闭旧弹窗", async (delivery) => {
		const start = vi.fn(async () => {});
		const render = async (generation: string) => {
			readRecovery.mockResolvedValue({
				runtimeSessionIncarnationId: generation,
				delivery,
				startFingerprint: "a".repeat(64),
			});
			await act(async () =>
				root.render(
					<AgentNativeConversationPersistenceRecoveryNotice
						summary={{
							...createSummaryWithConversationNeverEstablishedInAgentNativeStore("task-codex"),
							agentId: "codex",
							runtimeSessionIncarnationId: generation,
							agentNativeConversationPersistenceObservation: null,
						}}
						workspaceId="ws-1"
						taskCreatedAt={12}
						taskColumnId="in_progress"
						originalTaskPromptForFreshStart="原始需求内容"
						isRestartingAgentSession={false}
						onStartFreshAgentSessionWithOriginalTaskPrompt={start}
						onAdoptExistingAgentConversationAndResume={adoptExistingAgentConversationAndResume}
					/>,
				),
			);
		};
		await render("one");
		expect(container.textContent).toContain(delivery === "unknown" ? "首条需求送达情况未知" : "首条需求未送达");
		await act(async () => findButtonInDocumentByLabel("用原 prompt 全新开局")?.click());
		expect(document.body.textContent).toContain("原始需求内容");
		await render("two");
		const updated = {
			runtimeSessionIncarnationId: "two",
			delivery: delivery === "unknown" ? "not_delivered" : "unknown",
			appendedReadinessNotice: "\n\n复核提示追加文本",
			startFingerprint: "b".repeat(64),
		};
		readRecovery.mockResolvedValue(updated);
		expect(findButtonInDocumentByLabel("全新开局")).toBeNull();
		expect(start).not.toHaveBeenCalled();
		await act(async () => findButtonInDocumentByLabel("用原 prompt 全新开局")?.click());
		expect(document.body.textContent).toContain("复核提示追加文本");
		await act(async () => findButtonInDocumentByLabel("全新开局")?.click());
		expect(start).toHaveBeenCalledExactlyOnceWith(updated);
	});

	it("Antigravity 对话未建立时不展示仅支持 Cursor 的迁入按钮，且按所在列与主会话交接状态决定是否展示全新开局", () => {
		const antigravitySummary: RuntimeTaskSessionSummary = {
			...createSummaryWithConversationNeverEstablishedInAgentNativeStore("task-4f84a"),
			agentId: "antigravity",
		};
		// 已交接主会话或侧会话（无 originalTaskPromptForFreshStart）：不渲染必会报错的迁入按钮，也不渲染全新开局按钮。
		renderRecoveryNoticeForSummary(antigravitySummary);
		expect(findButtonInDocumentByLabel("从既有 Cursor 对话迁入…")).toBeNull();
		expect(findButtonInDocumentByLabel("从既有 Antigravity 对话迁入…")).toBeNull();
		expect(findButtonInDocumentByLabel("用原 prompt 全新开局")).toBeNull();
		expect(container.textContent).toContain("在看板新建协作会话");

		// 非 In Progress 列（如 review 列里的 fda8f）：提示先移回 In Progress，不渲染会报错的全新开局按钮。
		act(() => {
			root.render(
				<AgentNativeConversationPersistenceRecoveryNotice
					summary={antigravitySummary}
					workspaceId="ws-1"
					taskColumnId="review"
					originalTaskPromptForFreshStart="original prompt"
					isRestartingAgentSession={false}
					onStartFreshAgentSessionWithOriginalTaskPrompt={vi.fn(async () => {})}
					onAdoptExistingAgentConversationAndResume={adoptExistingAgentConversationAndResume}
				/>,
			);
		});
		expect(findButtonInDocumentByLabel("用原 prompt 全新开局")).toBeNull();
		expect(container.textContent).toContain("请先将其移回 In Progress");

		// 已搁置的 In Progress 卡：提示先取消搁置，不渲染会触发搁置拦截的全新开局按钮。
		act(() => {
			root.render(
				<AgentNativeConversationPersistenceRecoveryNotice
					summary={antigravitySummary}
					workspaceId="ws-1"
					taskColumnId="in_progress"
					isTaskShelved={true}
					originalTaskPromptForFreshStart="original prompt"
					isRestartingAgentSession={false}
					onStartFreshAgentSessionWithOriginalTaskPrompt={vi.fn(async () => {})}
					onAdoptExistingAgentConversationAndResume={adoptExistingAgentConversationAndResume}
				/>,
			);
		});
		expect(findButtonInDocumentByLabel("用原 prompt 全新开局")).toBeNull();
		expect(container.textContent).toContain("请先取消搁置");

		// In Progress 列未搁置的主会话（如 4f84a）：展示「用原 prompt 全新开局」。
		act(() => {
			root.render(
				<AgentNativeConversationPersistenceRecoveryNotice
					summary={antigravitySummary}
					workspaceId="ws-1"
					taskColumnId="in_progress"
					isTaskShelved={false}
					originalTaskPromptForFreshStart="original prompt"
					isRestartingAgentSession={false}
					onStartFreshAgentSessionWithOriginalTaskPrompt={vi.fn(async () => {})}
					onAdoptExistingAgentConversationAndResume={adoptExistingAgentConversationAndResume}
				/>,
			);
		});
		expect(findButtonInDocumentByLabel("用原 prompt 全新开局")).not.toBeNull();
		expect(findButtonInDocumentByLabel("从既有 Cursor 对话迁入…")).toBeNull();
	});
});
