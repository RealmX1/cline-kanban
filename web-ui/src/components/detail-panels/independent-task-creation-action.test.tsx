import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { IndependentTaskCreationDraft, IndependentTaskCreationDraftEdit } from "@/runtime/types";
import { IndependentTaskCreationAction } from "./independent-task-creation-action";

const mocked = vi.hoisted(() => ({
	latest: vi.fn(),
	read: vi.fn(),
	save: vi.fn(),
	generate: vi.fn(),
	prepare: vi.fn(),
	create: vi.fn(),
	list: vi.fn(),
	loadProviders: vi.fn(),
	fetchConfig: vi.fn(),
	suggestTaskNames: vi.fn(),
}));

vi.mock("@/runtime/independent-task-creation-query", () => ({
	independentTaskCreationClient: () => ({
		latestDraft: { query: mocked.latest },
		read: { query: mocked.read },
		generate: { mutate: mocked.generate },
		prepare: { mutate: mocked.prepare },
		create: { mutate: mocked.create },
		list: { query: mocked.list },
	}),
	saveIndependentTaskCreationDraft: (_workspace: string, input: IndependentTaskCreationDraftEdit) =>
		mocked.save(input),
	loadIndependentTaskCreationProviders: () => mocked.loadProviders(),
}));

vi.mock("@/runtime/runtime-config-query", () => ({
	fetchRuntimeConfig: () => mocked.fetchConfig(),
	fetchTerminalAgentModelSelectionOptions: async () => ({
		agentId: "codex",
		defaultModelId: null,
		models: [],
		warning: null,
	}),
}));

vi.mock("@/runtime/task-name-suggestion-query", () => ({
	suggestTaskNamesFromTaskDescription: (...args: unknown[]) => mocked.suggestTaskNames(...args),
}));

vi.mock("@/components/task-prompt-composer", () => ({
	TaskPromptComposer: ({
		id,
		value,
		onValueChange,
		"aria-label": ariaLabel,
		placeholder,
	}: {
		id?: string;
		value: string;
		onValueChange: (value: string) => void;
		"aria-label"?: string;
		placeholder?: string;
	}) => (
		<textarea
			id={id}
			aria-label={ariaLabel}
			placeholder={placeholder}
			value={value}
			onChange={(event) => onValueChange(event.currentTarget.value)}
		/>
	),
}));

function makeDraft(overrides: Partial<IndependentTaskCreationDraft> = {}): IndependentTaskCreationDraft {
	return {
		requestId: "11111111-1111-4111-8111-111111111111",
		sourceTaskId: "c815a",
		sourceTaskConversationSessionId: "peer-1",
		revision: 1,
		status: "ready",
		userTaskDescription: "",
		suggestedTaskDescription: "",
		title: "",
		initialPrompt: "",
		titleWasEditedByUser: false,
		initialPromptWasEditedByUser: false,
		contextInheritance: "fork_source_conversation",
		worktreeSource: "local_main_immediately",
		generationSource: "kanban_model_provider",
		sourceAgentGenerationUnavailableReason: null,
		generatedFromDescription: null,
		contextCapturedAt: 100,
		contextWarnings: [],
		forkUnavailableReason: null,
		sourceGitStatus: "",
		sourceCommitsNotInLocalMain: 0,
		errorMessage: null,
		createdTaskId: null,
		...overrides,
	};
}

function setElementValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
	const prototype =
		element instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: element instanceof HTMLSelectElement
				? HTMLSelectElement.prototype
				: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
	setter?.call(element, value);
	element.dispatchEvent(new Event("input", { bubbles: true }));
	element.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("IndependentTaskCreationAction", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.clearAllMocks();
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		mocked.list.mockResolvedValue({ tasks: [] });
		mocked.loadProviders.mockResolvedValue([]);
		mocked.fetchConfig.mockResolvedValue({
			selectedAgentId: "antigravity",
			newTaskStartInPlanModeByDefault: true,
			agents: [{ id: "antigravity", label: "Google Antigravity", installed: true }],
		});
		mocked.save.mockImplementation(async (input: IndependentTaskCreationDraftEdit) =>
			makeDraft({ ...input, revision: input.expectedRevision + 1 }),
		);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("完整继承模式下空标题与空 Initial Prompt 可提交，并复用 AI Task Name Suggestion 以分出说明为 Context", async () => {
		const initialDraft = makeDraft();
		mocked.latest.mockResolvedValue(null);
		mocked.prepare.mockResolvedValue(initialDraft);
		mocked.read.mockResolvedValue(initialDraft);
		mocked.suggestTaskNames.mockResolvedValue({
			status: "suggested",
			suggestedTaskNames: ["[FEAT]独立验证 Peer 拆分"],
		});

		act(() => {
			root.render(
				<TooltipProvider>
					<IndependentTaskCreationAction
						workspaceId="ws-1"
						sourceTaskId="c815a"
						sourceSessionId="peer-1"
						sourceTaskTitle="原任务"
					/>
				</TooltipProvider>,
			);
		});

		const openButton = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("分出独立任务"),
		);
		expect(openButton).toBeTruthy();
		await act(async () => {
			openButton?.click();
		});

		const contextSelect = document.body.querySelector<HTMLSelectElement>('select[aria-label="任务上下文"]');
		expect(contextSelect?.value).toBe("fork_source_conversation");

		// 标题与 Initial Prompt 均为空时，完整继承模式下「创建并启动」按钮可用
		const submitButton = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("创建并启动"),
		);
		expect(submitButton).toBeTruthy();
		expect(submitButton?.disabled).toBe(false);

		// 在第一项「本次分出说明」输入原因，点击 AI 起名建议按钮应将该原因作为 Context 传出
		const descriptionTextarea = document.body.querySelector<HTMLTextAreaElement>(
			'textarea[aria-label="本次分出说明"]',
		);
		expect(descriptionTextarea).toBeTruthy();
		await act(async () => {
			if (descriptionTextarea) setElementValue(descriptionTextarea, "将 Peer 讨论分出独立任务并验证");
		});
		const suggestButton = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("Suggest names"),
		);
		expect(suggestButton).toBeTruthy();
		expect(suggestButton?.disabled).toBe(false);
		await act(async () => {
			suggestButton?.click();
		});
		expect(mocked.suggestTaskNames).toHaveBeenCalledWith(
			"将 Peer 讨论分出独立任务并验证",
			expect.any(AbortSignal),
			"task",
		);

		// 切换为全新上下文后，空 Initial Prompt 时禁用提交；填入 Initial Prompt（仍留空标题）后可提交
		await act(async () => {
			if (contextSelect) setElementValue(contextSelect, "fresh_conversation");
		});
		expect(submitButton?.disabled).toBe(true);
		const promptTextarea = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Initial Prompt"]');
		await act(async () => {
			if (promptTextarea) setElementValue(promptTextarea, "全新上下文首条需求");
		});
		expect(submitButton?.disabled).toBe(false);
	});

	it("旧草稿存在 forkUnavailableReason 时下拉框防御性回落全新上下文，不显示空白并提供重新固定来源按钮", async () => {
		const staleDraft = makeDraft({
			contextInheritance: "fork_source_conversation",
			forkUnavailableReason: "旧草稿未能分叉",
		});
		mocked.latest.mockResolvedValue(staleDraft);
		mocked.read.mockResolvedValue(staleDraft);

		act(() => {
			root.render(
				<TooltipProvider>
					<IndependentTaskCreationAction workspaceId="ws-1" sourceTaskId="c815a" sourceSessionId="peer-1" />
				</TooltipProvider>,
			);
		});

		const openButton = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("分出独立任务"),
		);
		await act(async () => {
			openButton?.click();
		});

		const contextSelect = document.body.querySelector<HTMLSelectElement>('select[aria-label="任务上下文"]');
		expect(contextSelect?.value).toBe("fresh_conversation");
		const recaptureButton = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("重新固定当前来源"),
		);
		expect(recaptureButton).toBeTruthy();

		// 先修改说明，再点「重新固定当前来源」，已填说明应保留在新草稿中且恢复完整继承
		const descriptionTextarea = document.body.querySelector<HTMLTextAreaElement>(
			'textarea[aria-label="本次分出说明"]',
		);
		await act(async () => {
			if (descriptionTextarea) setElementValue(descriptionTextarea, "不要丢掉这段说明");
		});
		const refreshedDraft = makeDraft({
			requestId: "22222222-2222-4222-8222-222222222222",
			contextInheritance: "fork_source_conversation",
			forkUnavailableReason: null,
		});
		mocked.prepare.mockResolvedValueOnce(refreshedDraft);
		await act(async () => {
			recaptureButton?.click();
		});
		expect(mocked.save).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: refreshedDraft.requestId,
				userTaskDescription: "不要丢掉这段说明",
				contextInheritance: "fork_source_conversation",
			}),
		);
	});

	it("切到全新上下文改选 Agent 再切回完整继承时自动清除 draft.agentId", async () => {
		const initialDraft = makeDraft();
		mocked.latest.mockResolvedValue(null);
		mocked.prepare.mockResolvedValue(initialDraft);
		mocked.read.mockResolvedValue(initialDraft);

		act(() => {
			root.render(
				<TooltipProvider>
					<IndependentTaskCreationAction
						workspaceId="ws-1"
						sourceTaskId="c815a"
						sourceSessionId="peer-1"
						agents={[
							{
								id: "antigravity",
								label: "Google Antigravity",
								binary: "agy",
								command: "agy",
								defaultArgs: [],
								installed: true,
								configured: true,
							},
							{
								id: "codex",
								label: "OpenAI Codex",
								binary: "codex",
								command: "codex",
								defaultArgs: [],
								installed: true,
								configured: true,
							},
						]}
						defaultAgentId="antigravity"
					/>
				</TooltipProvider>,
			);
		});

		const openButton = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("分出独立任务"),
		);
		await act(async () => {
			openButton?.click();
		});

		const contextSelect = document.body.querySelector<HTMLSelectElement>('select[aria-label="任务上下文"]');
		await act(async () => {
			if (contextSelect) setElementValue(contextSelect, "fresh_conversation");
		});
		// 展开 Agent 设置并切到 codex
		const agentChip = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.startsWith("Agent"),
		);
		if (agentChip) {
			await act(async () => {
				agentChip.click();
			});
		}
		const codexButton = document.body.querySelector<HTMLButtonElement>('button[aria-label*="Codex"]');
		expect(codexButton).toBeTruthy();
		await act(async () => {
			codexButton?.click();
		});

		// 切回完整继承后点击提交，saveDraft 应携带 agentId: undefined（而非残留的 "codex"）
		await act(async () => {
			if (contextSelect) setElementValue(contextSelect, "fork_source_conversation");
		});
		mocked.create.mockResolvedValueOnce(makeDraft({ status: "created", createdTaskId: "ok001", title: "ok" }));
		const submitButton = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("创建并启动"),
		);
		await act(async () => {
			submitButton?.click();
		});
		expect(mocked.save).toHaveBeenLastCalledWith(
			expect.objectContaining({
				contextInheritance: "fork_source_conversation",
				agentId: undefined,
			}),
		);
	});
});
