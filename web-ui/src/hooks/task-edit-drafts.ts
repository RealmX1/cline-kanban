import { runtimeTaskAgentSessionInitializationSchema } from "@runtime-contract";
import isDeepEqual from "fast-deep-equal";
import {
	clearTaskEditDraftInStore,
	readSavedTaskEditDraftFromStore,
	saveTaskEditDraftToStore,
} from "@/runtime/task-edit-draft-store";
import type {
	RuntimeAgentId,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskClineSettings,
	RuntimeTaskConversationMode,
	RuntimeTaskEditDraft,
	RuntimeTaskTerminalAgentModelOverrideSettings,
	RuntimeTaskWorktreeMode,
} from "@/runtime/types";
import type { BoardCard, TaskAutoReviewMode, TaskImage } from "@/types";
import { resolveTaskAutoReviewMode } from "@/types";

// 与契约的 runtimeTaskEditDraftSchema 一一对应（store 就用那个 schema 校验磁盘/镜像数据）。
// 这里保留一个本地 interface 只是为了让 web-ui 侧引用 TaskImage / TaskAutoReviewMode 这两个前端别名。
export interface TaskEditDraft {
	codexReasoningEffortOverride?: string;
	taskTitleOverride?: string;
	taskDescription?: string;
	backlogTaskStartReadinessConditionsText?: string;
	taskId: string;
	prompt: string;
	images: TaskImage[];
	startInPlanMode: boolean;
	taskConversationMode?: RuntimeTaskConversationMode;
	taskAgentPermissionMode?: RuntimeTaskAgentPermissionMode;
	taskAgentPermissionModeExplicitlySelected?: boolean;
	startupFieldsBeforeEdit?: RuntimeTaskEditDraft["startupFieldsBeforeEdit"];
	autoReviewEnabled: boolean;
	autoReviewMode: TaskAutoReviewMode;
	branchRef: string;
	agentId?: RuntimeAgentId;
	clineSettings?: RuntimeTaskClineSettings;
	terminalAgentModelOverrideSettings?: RuntimeTaskTerminalAgentModelOverrideSettings;
	taskAgentSessionInitialization?: RuntimeTaskAgentSessionInitialization;
	worktreeMode?: RuntimeTaskWorktreeMode;
	savedAt: number;
}

/**
 * 一份草稿里「表单里那些值」的那部分——去掉身份（taskId）与时间戳（savedAt）。
 *
 * 由 `TaskEditDraft` 派生而不是另抄一份字段表：给任务加字段时，漏改这里会直接编译不过，
 * 而不是变成一处「新字段不参与比较」的静默错位。
 */
export type TaskEditDraftFormValues = Omit<TaskEditDraft, "taskId" | "savedAt">;

/**
 * 两份图片数组是不是同一份内容。
 *
 * 粘贴进来的图是 MB 级 base64，裸 `JSON.stringify` 比较每次都要为两边各分配一整份序列化字符串，
 * 而这条比较挂在草稿去抖（400ms）与通知栏渲染的热路径上。这里改成逐字段早退：
 * 引用相等 → 数组长度 → 逐图 `id`/`mimeType`/`name`/`data.length`（判不等，几乎不碰 data 本体）→
 * 全部通过才 `data ===`。相等的情形零分配。
 *
 * `name` 必须参与比较：它是 schema 里的可选字段，跳过它会把「只改了文件名」误判成没动过，
 * 静默丢掉那次改动（判不等永远是安全方向，判等不是）。字段级比较与原 `JSON.stringify` 写法
 * 逐字段等价——stringify 会丢掉值为 `undefined` 的可选键，属性访问读到的同样是 `undefined`。
 */
export function areTaskImagesEqual(left: TaskImage[], right: TaskImage[]): boolean {
	if (left === right) {
		return true;
	}
	if (left.length !== right.length) {
		return false;
	}
	for (let index = 0; index < left.length; index += 1) {
		const leftImage = left[index];
		const rightImage = right[index];
		// 长度已比对过，这里取不到元素不可能发生；真发生了按不等处理（判不等永远是安全方向）。
		if (!leftImage || !rightImage) {
			return false;
		}
		if (leftImage === rightImage) {
			continue;
		}
		if (
			leftImage.id !== rightImage.id ||
			leftImage.mimeType !== rightImage.mimeType ||
			leftImage.name !== rightImage.name ||
			leftImage.data.length !== rightImage.data.length ||
			leftImage.data !== rightImage.data
		) {
			return false;
		}
	}
	return true;
}

/**
 * 两份表单值是不是同一份内容。
 *
 * 用途是回答「用户动过表单没有」：编辑对话框的表单是同步铺上去的，服务端草稿快照可能迟到，
 * 迟到的快照只有在用户还没动过表单时才可以拿来重铺（见 use-task-editor.ts）。
 */
export function areTaskEditDraftFormValuesEqual(
	left: TaskEditDraftFormValues,
	right: TaskEditDraftFormValues,
): boolean {
	return (
		left.taskTitleOverride === right.taskTitleOverride &&
		(left.taskDescription ?? "") === (right.taskDescription ?? "") &&
		(left.backlogTaskStartReadinessConditionsText ?? "") === (right.backlogTaskStartReadinessConditionsText ?? "") &&
		left.prompt === right.prompt &&
		areTaskImagesEqual(left.images, right.images) &&
		left.startInPlanMode === right.startInPlanMode &&
		(left.taskConversationMode ?? "operational") === (right.taskConversationMode ?? "operational") &&
		left.taskAgentPermissionMode === right.taskAgentPermissionMode &&
		Boolean(left.taskAgentPermissionModeExplicitlySelected) ===
			Boolean(right.taskAgentPermissionModeExplicitlySelected) &&
		left.codexReasoningEffortOverride === right.codexReasoningEffortOverride &&
		left.autoReviewEnabled === right.autoReviewEnabled &&
		left.autoReviewMode === right.autoReviewMode &&
		left.branchRef === right.branchRef &&
		(left.worktreeMode ?? "branch") === (right.worktreeMode ?? "branch") &&
		left.agentId === right.agentId &&
		JSON.stringify(left.clineSettings ?? null) === JSON.stringify(right.clineSettings ?? null) &&
		JSON.stringify(left.terminalAgentModelOverrideSettings ?? null) ===
			JSON.stringify(right.terminalAgentModelOverrideSettings ?? null) &&
		JSON.stringify(left.taskAgentSessionInitialization ?? null) ===
			JSON.stringify(right.taskAgentSessionInitialization ?? null)
	);
}

// 下面三个函数的真相源已搬到服务端，这里只保留同步签名并委派给 task-edit-draft-store。
// 签名不变是刻意的：`readSavedTaskEditDraft` 要给编辑表单铺初值，慢一帧就会先渲染出空表单再跳成
// 草稿内容。store 用「内存快照 + localStorage 镜像」保证同步可读，服务端同步在后台异步进行。

export function readSavedTaskEditDraft(projectId: string | null, taskId: string): TaskEditDraft | null {
	if (!projectId) {
		return null;
	}
	return readSavedTaskEditDraftFromStore(projectId, taskId);
}

export function saveTaskEditDraft(projectId: string | null, draft: TaskEditDraft, seed?: BoardCard | null): void {
	if (!projectId) {
		return;
	}
	saveTaskEditDraftToStore(
		projectId,
		seed ? { ...draft, startupFieldsBeforeEdit: startupFieldsBeforeEdit(seed, draft) } : draft,
	);
}

export function clearTaskEditDraft(projectId: string | null, taskId: string): void {
	if (!projectId) {
		return;
	}
	clearTaskEditDraftInStore(projectId, taskId);
}

// 跨项目只读接口可能只带旧版 parentSessionId，与本机整板反序列化时的 Codex Fork 语义一致。
export function resolveTaskEditorSessionInitialization(
	task: BoardCard,
): RuntimeTaskAgentSessionInitialization | undefined {
	if (task.taskAgentSessionInitialization || !task.parentSessionId) return task.taskAgentSessionInitialization;
	return runtimeTaskAgentSessionInitializationSchema.safeParse({
		sourceAgentId: "codex",
		sourceSessionId: task.parentSessionId,
		sourceSessionReuseMode: "fork_existing_session",
	}).data;
}

const startupFields = [
	"agentId",
	"codexReasoningEffortOverride",
	"terminalAgentModelOverrideSettings",
	"taskAgentSessionInitialization",
] as const;
export function startupFieldsBeforeEdit(
	seed: BoardCard,
	values: Pick<TaskEditDraft, (typeof startupFields)[number]>,
): NonNullable<TaskEditDraft["startupFieldsBeforeEdit"]> {
	const entries = startupFields.flatMap((key) => {
		const original =
			key === "taskAgentSessionInitialization" ? resolveTaskEditorSessionInitialization(seed) : seed[key];
		return isDeepEqual(original, values[key]) ? [] : [[key, original ?? null]];
	});
	return Object.fromEntries(entries);
}

export function restoreStartupSettings(
	task: BoardCard,
	draft: TaskEditDraft | null,
	defaultPermission: RuntimeTaskAgentPermissionMode,
) {
	const useDraft = (key: (typeof startupFields)[number]) => {
		if (!draft) return false;
		// 旧草稿的推理档一直是完整快照，其他字段缺失时沿用原卡。
		if (!draft.startupFieldsBeforeEdit) return key === "codexReasoningEffortOverride" || draft[key] !== undefined;
		const original = draft.startupFieldsBeforeEdit[key];
		const current =
			key === "taskAgentSessionInitialization" ? resolveTaskEditorSessionInitialization(task) : task[key];
		// 原值已变时，旧的清空确认不能套给新绑定；恢复原卡现值，让使用者重新核对。
		return original !== undefined && isDeepEqual(original, current ?? null);
	};
	const permission = task.taskAgentPermissionMode ?? defaultPermission;
	const draftPermission = draft?.taskAgentPermissionMode;
	// 旧草稿没有选择来源。只恢复可明确判断为收紧的差异，绝不把缺省权限变成显式放宽。
	const explicit =
		draft?.taskAgentPermissionModeExplicitlySelected ??
		(draftPermission !== undefined &&
			draftPermission !== permission &&
			(draftPermission === "ask_for_every_tool_use" ||
				(draftPermission === "auto_approve_file_edits_only" &&
					task.taskAgentPermissionMode === "bypass_all_permission_prompts")));
	return {
		taskAgentPermissionMode: explicit ? (draftPermission ?? permission) : permission,
		taskAgentPermissionModeExplicitlySelected: explicit,
		agentId: useDraft("agentId") ? draft?.agentId : task.agentId,
		codexReasoningEffortOverride: useDraft("codexReasoningEffortOverride")
			? draft?.codexReasoningEffortOverride
			: task.codexReasoningEffortOverride,
		terminalAgentModelOverrideSettings: useDraft("terminalAgentModelOverrideSettings")
			? draft?.terminalAgentModelOverrideSettings
			: task.terminalAgentModelOverrideSettings,
		taskAgentSessionInitialization: useDraft("taskAgentSessionInitialization")
			? draft?.taskAgentSessionInitialization
			: resolveTaskEditorSessionInitialization(task),
	};
}

export function isTaskEditDraftEqualToTask(draft: Omit<TaskEditDraft, "savedAt">, task: BoardCard): boolean {
	return (
		(draft.taskTitleOverride === undefined || draft.taskTitleOverride.trim() === task.title) &&
		(draft.taskDescription ?? "") === (task.taskDescription ?? "") &&
		(draft.backlogTaskStartReadinessConditionsText ?? "") === (task.backlogTaskStartReadinessConditionsText ?? "") &&
		draft.prompt === task.prompt.trim() &&
		areTaskImagesEqual(draft.images, task.images ?? []) &&
		draft.startInPlanMode === task.startInPlanMode &&
		(draft.taskConversationMode ?? "operational") === (task.taskConversationMode ?? "operational") &&
		(draft.taskAgentPermissionMode === task.taskAgentPermissionMode ||
			(task.taskAgentPermissionMode === undefined && !draft.taskAgentPermissionModeExplicitlySelected)) &&
		!(
			draft.taskAgentPermissionModeExplicitlySelected &&
			task.codexConfigurationPermissionSelectionSource === "profile"
		) &&
		draft.codexReasoningEffortOverride === task.codexReasoningEffortOverride &&
		draft.autoReviewEnabled === (task.autoReviewEnabled === true) &&
		draft.autoReviewMode === resolveTaskAutoReviewMode(task.autoReviewMode) &&
		draft.branchRef === task.baseRef &&
		draft.worktreeMode === (task.worktreeMode ?? "branch") &&
		draft.agentId === task.agentId &&
		JSON.stringify(draft.clineSettings ?? null) === JSON.stringify(task.clineSettings ?? null) &&
		JSON.stringify(draft.terminalAgentModelOverrideSettings ?? null) ===
			JSON.stringify(task.terminalAgentModelOverrideSettings ?? null) &&
		JSON.stringify(draft.taskAgentSessionInitialization ?? null) ===
			JSON.stringify(resolveTaskEditorSessionInitialization(task) ?? null)
	);
}
