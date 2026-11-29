import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSystemPromptButton } from "@/components/agent-system-prompt-editor";
import { NonModalFloatingFormWindowHostProvider } from "@/components/non-modal-floating-form-window-host-provider";
import {
	readAgentSystemPromptEditor,
	type SystemPromptEditorData,
	type SystemPromptHarness,
	saveAgentSystemPromptLayer,
} from "@/runtime/agent-system-prompt-query";

vi.mock("@/runtime/agent-system-prompt-query", () => ({
	readAgentSystemPromptEditor: vi.fn(),
	saveAgentSystemPromptLayer: vi.fn(),
}));

const task = { taskId: "abc12", createdAt: 42, conversationSessionId: "abc12" };
let root: Root;
let container: HTMLDivElement;

function editorData(revision = 0, guidance = "下一次启动的指导"): SystemPromptEditorData {
	return {
		settings: { revision, taskGuidance: null, sidebarGuidance: null, extraAppend: null, nativeBase: null },
		templates: { taskGuidance: "默认任务指导", sidebarGuidance: "默认 Sidebar 指导" },
		nextLaunch: {
			kanbanGuidance: guidance,
			generatedGuidance: [],
			extraAppend: null,
			nativeBase: null,
			explicitBaseSource: null,
			explicitAppendSource: null,
		},
		recordedLaunch: null,
		nativeBaseEvidence: { status: "unrecorded", source: null, text: null },
	};
}

beforeEach(() => {
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
	vi.mocked(readAgentSystemPromptEditor).mockResolvedValue(editorData());
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.resetAllMocks();
});

async function renderEditor(agentId: SystemPromptHarness = "claude", taskScoped = false) {
	await act(async () =>
		root.render(
			<NonModalFloatingFormWindowHostProvider>
				<AgentSystemPromptButton
					workspaceId={taskScoped ? "preview" : null}
					agentId={agentId}
					task={taskScoped ? task : undefined}
				/>
			</NonModalFloatingFormWindowHostProvider>,
		),
	);
}

function getDialog() {
	const dialog = document.querySelector("[data-non-modal-floating-form-window]");
	if (!dialog) throw new Error("系统提示词窗口未打开");
	return dialog;
}

async function click(parent: ParentNode, text: string) {
	const button = [...parent.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === text);
	if (!button) throw new Error(`找不到按钮 ${text}`);
	await act(async () => button.click());
}

function getActiveEditor() {
	const editor = [...getDialog().querySelectorAll("textarea")].find((candidate) => !candidate.closest("[hidden]"));
	if (!editor) throw new Error("找不到当前编辑框");
	return editor;
}

async function typeText(editor: HTMLTextAreaElement, text: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(editor, text);
		editor.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("系统提示词编辑器", () => {
	it("reopens the same floating window with its draft and honors a different settings Harness on a later request", async () => {
		await renderEditor();
		await click(container, "系统提示词");
		const dialog = getDialog();
		const editor = getActiveEditor();
		await typeText(editor, "未保存的修改");
		await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.click());
		expect(dialog.getAttribute("data-collapsed")).toBe("true");

		await click(container, "系统提示词");
		expect(getDialog()).toBe(dialog);
		expect(dialog.getAttribute("data-collapsed")).toBe("false");
		expect(getActiveEditor()).toBe(editor);
		expect(editor.value).toBe("未保存的修改");

		await renderEditor("codex");
		expect(dialog.querySelector("select")?.value).toBe("claude");
		await click(container, "系统提示词");
		expect(getDialog()).toBe(dialog);
		expect(dialog.querySelector("select")?.value).toBe("codex");
		expect(readAgentSystemPromptEditor).toHaveBeenLastCalledWith(
			null,
			expect.objectContaining({ harness: "codex" }),
			expect.any(AbortSignal),
		);
	});

	it("invalidates other tabs' previews after saving without overwriting their drafts", async () => {
		await renderEditor("claude", true);
		await click(container, "系统提示词");
		const dialog = getDialog();
		const guidanceEditor = getActiveEditor();
		await typeText(guidanceEditor, "保留草稿");
		vi.mocked(readAgentSystemPromptEditor).mockResolvedValueOnce(editorData(0, "上一次展开结果"));
		await click(guidanceEditor.closest("[hidden], div.space-y-4") ?? dialog, "预览展开");
		expect(dialog.textContent).toContain("上一次展开结果");

		await click(dialog, "额外追加");
		const appendEditor = getActiveEditor();
		await typeText(appendEditor, "新的追加");
		const refreshed = editorData(1, "刷新后的下次预览");
		refreshed.settings.extraAppend = "新的追加";
		vi.mocked(saveAgentSystemPromptLayer).mockResolvedValueOnce(refreshed.settings);
		vi.mocked(readAgentSystemPromptEditor).mockResolvedValueOnce(refreshed);
		await click(appendEditor.closest("[hidden], div.space-y-4") ?? dialog, "保存此项");
		await click(dialog, "Kanban 内置指导");

		expect(getActiveEditor()).toBe(guidanceEditor);
		expect(guidanceEditor.value).toBe("保留草稿");
		expect(dialog.textContent).toContain("刷新后的下次预览");
		expect(dialog.textContent).not.toContain("上一次展开结果");
	});

	it("retries an initial read and refreshes after a successful save without repeating the write", async () => {
		vi.mocked(readAgentSystemPromptEditor).mockRejectedValueOnce(new Error("初次读取中断"));
		await renderEditor();
		await click(container, "系统提示词");
		const dialog = getDialog();
		expect(dialog.querySelector("[role=alert]")?.textContent).toBe("初次读取中断");
		await click(dialog, "重新读取");

		const editor = getActiveEditor();
		await typeText(editor, "保存的指导");
		const refreshed = editorData(1);
		refreshed.settings.taskGuidance = "保存的指导";
		vi.mocked(saveAgentSystemPromptLayer).mockResolvedValueOnce(refreshed.settings);
		vi.mocked(readAgentSystemPromptEditor).mockRejectedValueOnce(new Error("刷新中断"));
		await click(dialog, "保存此项");
		expect(dialog.querySelector("[role=status]")?.textContent).toBe("已保存，预览刷新失败。");
		expect(dialog.querySelector("[role=alert]")).toBeNull();

		vi.mocked(readAgentSystemPromptEditor).mockResolvedValueOnce(refreshed);
		await click(dialog, "重新读取");
		expect(dialog.querySelector("[role=status]")?.textContent).toBe("已保存");
		expect(saveAgentSystemPromptLayer).toHaveBeenCalledOnce();
		expect(getActiveEditor()).toBe(editor);
	});

	it("rejects imported native prompt text above the server's UTF-8 limit", async () => {
		await renderEditor();
		await click(container, "系统提示词");
		const dialog = getDialog();
		await click(dialog, "Harness 原生基础提示词");
		const input = dialog.querySelector<HTMLInputElement>('input[type="file"]');
		if (!input) throw new Error("原生提示词导入框未打开");
		const file = new File([], "SYSTEM.md", { type: "text/plain" });
		Object.defineProperty(file, "text", { value: async () => "指".repeat(33_334) });
		Object.defineProperty(input, "files", { value: [file] });
		await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));

		expect(getActiveEditor().value).toBe("");
		expect(dialog.querySelector("[role=alert]")?.textContent).toBe("提示词超出启动通道的文本大小限制。");
		expect(saveAgentSystemPromptLayer).not.toHaveBeenCalled();
	});
});
