import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSystemPromptButton } from "@/components/agent-system-prompt-editor";
import { NonModalFloatingFormWindowHostProvider } from "@/components/non-modal-floating-form-window-host-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
	readAgentSystemPromptEditor,
	type SystemPromptEditorData,
	saveAgentSystemPromptLayer,
} from "@/runtime/agent-system-prompt-query";
import type { RuntimeAgentId } from "@/runtime/types";

vi.mock("@/runtime/agent-system-prompt-query", () => ({
	readAgentSystemPromptEditor: vi.fn(),
	saveAgentSystemPromptLayer: vi.fn(),
}));

const task = { taskId: "abc12", createdAt: 42, conversationSessionId: "abc12" };
let root: Root;
let container: HTMLDivElement;
let previousActEnvironment: boolean | undefined;

function editorData(revision = 0, guidance = "下一次启动的指导"): SystemPromptEditorData {
	return {
		settings: { revision, taskGuidance: null, sidebarGuidance: null, extraAppend: null, nativeBase: null },
		templates: { taskGuidance: "默认任务指导" },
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
	previousActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
	vi.mocked(readAgentSystemPromptEditor).mockResolvedValue(editorData());
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	vi.resetAllMocks();
});

async function renderEditor(
	agentId: RuntimeAgentId | null = "claude",
	taskScoped = false,
	options?: { compact?: boolean; disabledReason?: string | null },
) {
	await act(async () =>
		root.render(
			<TooltipProvider>
				<NonModalFloatingFormWindowHostProvider>
					<AgentSystemPromptButton
						workspaceId={taskScoped ? "preview" : null}
						agentId={agentId}
						task={taskScoped ? task : undefined}
						compact={options?.compact}
						disabledReason={options?.disabledReason}
					/>
				</NonModalFloatingFormWindowHostProvider>
			</TooltipProvider>,
		),
	);
}

function getDialog() {
	const dialog = document.querySelector("[data-non-modal-floating-form-window]");
	if (!dialog) throw new Error("系统提示词窗口未打开");
	return dialog;
}

async function click(parent: ParentNode, text: string) {
	const button = [...parent.querySelectorAll("button")].find(
		(candidate) => candidate.textContent?.trim() === text || candidate.getAttribute("aria-label") === text,
	);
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
		expect(dialog.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("data-harness")).toBe("claude");
		await click(container, "系统提示词");
		expect(getDialog()).toBe(dialog);
		expect(dialog.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("data-harness")).toBe("codex");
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

	it("区分原生基础、显式追加与预备指导，未记录正文时保留来源", async () => {
		const data = editorData();
		data.nativeBaseEvidence = { status: "native_record", source: "session_meta.base_instructions", text: "原生底稿" };
		data.recordedLaunch = {
			harness: "codex",
			kanbanGuidance: "已组装的指导",
			explicitAppendOverride: true,
			extraAppend: "额外说明",
			generatedGuidance: [{ title: "会话说明", text: "会话内容" }],
			base: data.nativeBaseEvidence,
			append: { status: "handed_to_harness", source: "显式配置", text: "实际覆盖" },
			nativeAppend: { status: "unrecorded", source: "待核对来源", text: null },
		};
		vi.mocked(readAgentSystemPromptEditor).mockResolvedValue(data);
		await renderEditor("codex", true);
		await click(container, "系统提示词");
		const record = getDialog().querySelector('section[aria-label="本次启动记录"]');
		expect([...record!.querySelectorAll("pre")].map((item) => item.textContent)).toEqual([
			"原生底稿",
			"实际覆盖",
			"已组装的指导",
			"会话内容",
			"额外说明",
		]);
		expect(record?.textContent).toContain("显式配置覆盖");
		expect(record?.textContent).toContain("未记录");
		expect(record?.textContent).toContain("待核对来源");
	});
	it("supports Antigravity in task and settings editors with structured sections and nativeBase notice", async () => {
		const customized = editorData(2);
		customized.settings.extraAppend = "额外追加规则";
		customized.recordedLaunch = {
			harness: "antigravity",
			kanbanGuidance: "记录的指导",
			extraAppend: "额外追加规则",
			generatedGuidance: [],
			base: { status: "unrecorded", source: null, text: null },
			append: { status: "handed_to_harness", source: "启动用户消息", text: "记录的指导" },
		};
		vi.mocked(readAgentSystemPromptEditor).mockResolvedValue(customized);

		await renderEditor("antigravity", true, { compact: true });
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="系统提示词"]');
		expect(trigger).not.toBeNull();
		expect(trigger?.disabled).toBe(false);
		expect(trigger?.textContent).toBe("");

		await act(async () => trigger?.click());
		const dialog = getDialog();
		expect(dialog.querySelector('[data-verification-anchor="task-system-prompt:abc12"] h2')?.textContent).toBe(
			"Antigravity",
		);
		expect(dialog.querySelector('section[aria-label="本次启动记录"]')?.textContent).toContain("只读");
		expect(
			[...dialog.querySelectorAll('section[aria-label="本次启动记录"] pre')].filter(
				(item) => item.textContent === "记录的指导",
			),
		).toHaveLength(1);
		expect(dialog.querySelector('section[aria-label="本次启动记录"]')?.textContent).toContain("已交给 Harness");
		expect(dialog.querySelector('section[aria-label="提示词配置"]')?.textContent).toContain("已自定义");
		expect(dialog.querySelector('section[aria-label="下次新会话预览"]')?.textContent).toContain("预览");
		expect(dialog.querySelector('section[aria-label="提示词配置"] [role="note"]')?.textContent).toContain(
			"非空初始 Prompt",
		);

		await click(dialog, "Harness 原生基础提示词");
		const visibleNativeBaseNotes = [...dialog.querySelectorAll('[role="note"]')].filter(
			(element) => !element.closest("[hidden]"),
		);
		expect(visibleNativeBaseNotes.map((element) => element.textContent).join(" ")).toContain(
			"Antigravity CLI 未提供基础系统提示词替换入口。",
		);
		expect([...dialog.querySelectorAll("label[for]")].filter((label) => !label.closest("[hidden]"))).toHaveLength(0);
		expect(dialog.querySelector('button[aria-label="Harness 原生基础提示词"]')?.textContent).toContain("不支持");
	});

	it("renders a disabled icon-only trigger instead of hiding when agent is unsupported or disabledReason is given", async () => {
		await renderEditor("droid", true, { compact: true });
		const unsupportedTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="系统提示词"]');
		expect(unsupportedTrigger).not.toBeNull();
		expect(unsupportedTrigger?.disabled).toBe(true);
		expect(unsupportedTrigger?.textContent).toBe("");
		await act(async () => unsupportedTrigger?.click());
		expect(document.querySelector("[data-non-modal-floating-form-window]")).toBeNull();

		await renderEditor("claude", true, { compact: true, disabledReason: "仅主会话支持查看与配置系统提示词" });
		const sideSessionTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="系统提示词"]');
		expect(sideSessionTrigger).not.toBeNull();
		expect(sideSessionTrigger?.disabled).toBe(true);
		await act(async () => sideSessionTrigger?.click());
		expect(document.querySelector("[data-non-modal-floating-form-window]")).toBeNull();
	});

	it("supports roving tabindex and arrow-key navigation in the harness radiogroup", async () => {
		await renderEditor("claude", false);
		await click(container, "系统提示词");
		const dialog = getDialog();
		const radios = [...dialog.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(radios.length).toBeGreaterThanOrEqual(3);
		expect(radios[0]?.getAttribute("tabindex")).toBe("0");
		expect(radios[1]?.getAttribute("tabindex")).toBe("-1");

		await act(async () => {
			radios[0]?.focus();
			radios[0]?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
		});
		expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
		expect(radios[1]?.getAttribute("tabindex")).toBe("0");
		expect(radios[0]?.getAttribute("tabindex")).toBe("-1");
		expect(document.activeElement).toBe(radios[1]);

		await act(async () => {
			radios[1]?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End" }));
		});
		const lastRadio = radios[radios.length - 1];
		expect(lastRadio?.getAttribute("aria-checked")).toBe("true");
		expect(document.activeElement).toBe(lastRadio);

		await act(async () => {
			lastRadio?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
		});
		expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
		expect(document.activeElement).toBe(radios[0]);
	});
});
