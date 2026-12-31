import { describe, expect, it } from "vitest";
import {
	resolveTaskEditorSessionInitialization,
	restoreStartupSettings,
	startupFieldsBeforeEdit,
	type TaskEditDraft,
} from "@/hooks/task-edit-drafts";

import {
	buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor,
	type TaskEditorSubmittedTaskCardFieldValues,
} from "@/hooks/task-editor-changed-task-card-field-value-patch";
import type { BoardCard } from "@/types";

// 编辑器保存只发改过的字段：没动的字段交给服务端保留最新现值（编辑期间别人改的不会被旧值顶掉）。

function seededTaskCard(overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id: "task-1",
		title: "Title",
		prompt: "Do the thing",
		startInPlanMode: false,
		taskAgentPermissionMode: "ask_for_every_tool_use",
		taskConversationMode: "operational",
		baseRef: "main",
		worktreeMode: "branch",
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	} as BoardCard;
}

function submittedValuesMatching(card: BoardCard): TaskEditorSubmittedTaskCardFieldValues {
	return {
		prompt: card.prompt.trim(),
		images: card.images ?? [],
		startInPlanMode: card.startInPlanMode,
		taskAgentPermissionMode: card.taskAgentPermissionMode ?? "ask_for_every_tool_use",
		taskConversationMode: card.taskConversationMode ?? "operational",
		baseRef: card.baseRef,
		worktreeMode: card.worktreeMode ?? "branch",
		agentId: card.agentId,
		terminalAgentModelOverrideSettings: card.terminalAgentModelOverrideSettings,
		taskAgentSessionInitialization: card.taskAgentSessionInitialization,
	};
}

describe("buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor", () => {
	it("草稿只恢复明确变更的启动设置，旧草稿不清除新增绑定或放宽权限", () => {
		const card = seededTaskCard({
			taskAgentPermissionMode: "bypass_all_permission_prompts",
			agentId: "codex",
			terminalAgentModelOverrideSettings: { agentId: "codex", modelId: "chosen" },
			parentSessionId: "11111111-2222-4333-8444-555555555555",
		});
		const draft: TaskEditDraft = {
			taskId: card.id,
			prompt: "草稿",
			images: [],
			startInPlanMode: false,
			branchRef: "main",
			savedAt: 1,
			taskAgentPermissionMode: "ask_for_every_tool_use",
		};
		const restored = restoreStartupSettings(card, draft, "bypass_all_permission_prompts");
		expect(restored.taskAgentSessionInitialization?.sourceSessionId).toBe(card.parentSessionId);
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submittedValuesMatching(card),
				...restored,
			}),
		).toEqual({ taskAgentPermissionMode: "ask_for_every_tool_use" });
		expect(
			restoreStartupSettings(
				seededTaskCard(),
				{ ...draft, taskAgentPermissionMode: "bypass_all_permission_prompts" },
				"ask_for_every_tool_use",
			).taskAgentPermissionMode,
		).toBe("ask_for_every_tool_use");
		const changes = startupFieldsBeforeEdit(card, {});
		expect(changes).toEqual({
			agentId: "codex",
			terminalAgentModelOverrideSettings: card.terminalAgentModelOverrideSettings,
			taskAgentSessionInitialization: restored.taskAgentSessionInitialization,
		});
		const newer = {
			...card,
			parentSessionId: "22222222-2222-4333-8444-555555555555",
			terminalAgentModelOverrideSettings: { agentId: "codex" as const, modelId: "new" },
		};
		const reloaded = restoreStartupSettings(
			newer,
			{ ...draft, startupFieldsBeforeEdit: changes },
			"ask_for_every_tool_use",
		);
		expect(reloaded.taskAgentSessionInitialization?.sourceSessionId).toBe(newer.parentSessionId);
		expect(reloaded.terminalAgentModelOverrideSettings?.modelId).toBe("new");
		expect(
			restoreStartupSettings(
				{ ...card, taskAgentPermissionMode: undefined },
				draft,
				"bypass_all_permission_prompts",
			),
		).toMatchObject({
			taskAgentPermissionMode: "ask_for_every_tool_use",
			taskAgentPermissionModeExplicitlySelected: true,
		});
		expect(
			restoreStartupSettings(card, { ...draft, startupFieldsBeforeEdit: changes }, "ask_for_every_tool_use")
				.taskAgentSessionInitialization,
		).toBeUndefined();
		expect(resolveTaskEditorSessionInitialization({ ...card, parentSessionId: "invalid" })).toBeUndefined();
	});
	it("副标题独立保存，未改动时不覆盖服务端并发更新，显式清空才删除", () => {
		const card = seededTaskCard({ taskSubtitle: "当前副标题" });
		const submitted = { ...submittedValuesMatching(card), taskSubtitle: "当前副标题" };
		expect(buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, submitted)).toEqual({});
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskSubtitle: "修正方案",
			}),
		).toEqual({ taskSubtitle: "修正方案" });
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskSubtitle: "",
			}),
		).toEqual({ taskSubtitle: null });
	});
	it("简介独立保存，未改动时不覆盖服务端并发更新，显式清空才删除", () => {
		const card = seededTaskCard({ taskDescription: "当前简介" });
		const submitted = { ...submittedValuesMatching(card), taskDescription: "当前简介" };
		expect(buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, submitted)).toEqual({});
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskDescription: "修正方案",
			}),
		).toEqual({ taskDescription: "修正方案" });
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskDescription: "",
			}),
		).toEqual({ taskDescription: null });
	});
	it("effort 单独改变进入补丁，恢复继承发送 null", () => {
		const card = seededTaskCard();
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submittedValuesMatching(card),
				codexReasoningEffortOverride: "ultra",
			}),
		).toEqual({ codexReasoningEffortOverride: "ultra" });
		const selected = seededTaskCard({ codexReasoningEffortOverride: "ultra" });
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(
				selected,
				submittedValuesMatching(selected),
			),
		).toEqual({ codexReasoningEffortOverride: null });
	});
	it("旧 profile 占位档位被再次点选时写成显式权限，只改其他字段则保留来源", () => {
		const card = seededTaskCard({
			codexConfigurationPermissionSelectionSource: "profile",
			taskAgentPermissionMode: "ask_for_every_tool_use",
		});
		const submitted = submittedValuesMatching(card);
		expect(buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, submitted)).toEqual({});
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskAgentPermissionModeExplicitlySelected: true,
			}),
		).toEqual({ taskAgentPermissionMode: "ask_for_every_tool_use" });
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskTitleOverride: "新名称",
			}),
		).toEqual({ title: "新名称" });
	});

	it("表单与铺表单时的卡片完全一致：patch 为空（标题也不发）", () => {
		const card = seededTaskCard({ prompt: "  Do the thing  " });
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, submittedValuesMatching(card)),
		).toEqual({});
	});

	it("名称未改保持并发名称，显式修改与清空才进入 patch", () => {
		const card = seededTaskCard();
		const submitted = submittedValuesMatching(card);
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskTitleOverride: card.title,
			}),
		).toEqual({});
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskTitleOverride: "新名称",
			}),
		).toEqual({ title: "新名称" });
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskTitleOverride: " ",
			}),
		).toEqual({ title: null });
	});

	it("只带改过的字段；清掉可选字段发 null，清空图片发 null", () => {
		const card = seededTaskCard({
			agentId: "codex",
			images: [{ id: "img-1", data: "AAAA", mimeType: "image/png" }],
		});
		const patch = buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
			...submittedValuesMatching(card),
			prompt: "Do the other thing",
			agentId: undefined,
			images: [],
		});
		expect(patch).toEqual({ prompt: "Do the other thing", agentId: null, images: null });
	});

	it("权限缺省时不把展示默认值写回，其他字段沿用原保存语义", () => {
		const card = seededTaskCard({
			taskAgentPermissionMode: undefined,
			taskConversationMode: undefined,
			worktreeMode: undefined,
		});
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, submittedValuesMatching(card)),
		).toEqual({
			taskConversationMode: "operational",
			worktreeMode: "branch",
		});
	});

	it("结构化字段按内容比较：内容相同但是新对象不算改动", () => {
		const card = seededTaskCard({
			taskAgentSessionInitialization: {
				sourceAgentId: "claude",
				sourceSessionId: "6f1c1f9e-2c3b-4d5e-8f70-1a2b3c4d5e6f",
				sourceSessionReuseMode: "fork_existing_session",
			},
		});
		const submitted = submittedValuesMatching(card);
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskAgentSessionInitialization: JSON.parse(JSON.stringify(card.taskAgentSessionInitialization)),
			}),
		).toEqual({});
		expect(
			buildTaskCardFieldValuePatchContainingOnlyFieldsChangedInTaskEditor(card, {
				...submitted,
				taskAgentSessionInitialization: undefined,
			}),
		).toEqual({ taskAgentSessionInitialization: null });
	});
});
