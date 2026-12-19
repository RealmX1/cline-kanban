import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	splitAgentPromptImageAttachmentReferences,
	withAgentPromptImageAttachmentReferences,
} from "../core/agent-prompt-image-attachment-reference";
import {
	type RuntimeBoardCard,
	type RuntimeTaskAgentPermissionMode,
	runtimeTaskAgentPermissionModeSchema,
	runtimeTaskImageSchema,
	TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH,
} from "../core/api-contract";
import { resolveTaskAgentPermissionModeForAgent } from "../core/task-agent-permission-mode";
import {
	resolveTaskMainSessionHandoverTargetAgentId,
	type TaskMainSessionHandoverRecord,
} from "../core/task-main-session-handover-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	readPersistentAgentPromptImageAttachments,
	resolvePersistentAgentPromptImageAttachment,
	savePersistentAgentPromptImageAttachments,
} from "../state/persistent-agent-prompt-image-attachments";
import { getRuntimeHomePath } from "../state/runtime-home-path";

const snapshotSchema = z.object({
	profilePermissions: z.boolean(),
	prompt: z.string(),
	images: z.array(runtimeTaskImageSchema),
	startInPlanMode: z.boolean(),
	permission: runtimeTaskAgentPermissionModeSchema,
});
type Snapshot = z.infer<typeof snapshotSchema>;

export function initialPromptSnapshot(card: RuntimeBoardCard, permission: RuntimeTaskAgentPermissionMode): Snapshot {
	return {
		profilePermissions: card.codexConfigurationPermissionSelectionSource === "profile",
		prompt: card.prompt,
		images: (card.images ?? []).map((image) => runtimeTaskImageSchema.parse(image)),
		startInPlanMode: card.startInPlanMode ?? false,
		permission: card.taskAgentPermissionMode ?? permission,
	};
}

export function initialPromptPermission(
	snapshot: Snapshot,
	agentId: ReturnType<typeof resolveTaskMainSessionHandoverTargetAgentId>,
) {
	if (snapshot.profilePermissions) return "ask_for_every_tool_use";
	return resolveTaskAgentPermissionModeForAgent(agentId, snapshot.permission).effectivePermissionMode;
}

export function initialPromptVersion(snapshot: Snapshot) {
	return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

// 目录与摘要均由服务端产生。受理先持久化输入，再提交控制记录，卡片不重复携带图片。
function snapshotPath(version: string) {
	return join(getRuntimeHomePath(), "main-session-handover-inputs", `${version}.json`);
}

async function validateAttachments(snapshot: Snapshot, persist: boolean, prefix: string) {
	const { imageAttachmentReferences } = splitAgentPromptImageAttachmentReferences(snapshot.prompt);
	const embedded = await readPersistentAgentPromptImageAttachments(
		imageAttachmentReferences.map((ref) => ref.imageAttachmentId),
	);
	const refs = persist
		? await savePersistentAgentPromptImageAttachments([...embedded, ...snapshot.images])
		: [...embedded, ...snapshot.images].map(resolvePersistentAgentPromptImageAttachment);
	await Promise.all(
		refs.map(async (ref, index) => {
			const original = imageAttachmentReferences[index];
			if (
				original &&
				(original.imageAttachmentId !== ref.imageAttachmentId || original.imageFilePath !== ref.imageFilePath)
			)
				throw new Error("原题中的图片引用已失效，请检查附件后重新预览。");
			const bytes = await readFile(ref.imageFilePath);
			if (createHash("sha256").update(ref.imageMimeType).update(bytes).digest("hex") !== ref.imageAttachmentId)
				throw new Error("原题图片内容已变更，请检查附件后重新预览。");
		}),
	);
	const text = withAgentPromptImageAttachmentReferences(prefix + snapshot.prompt, refs.slice(embedded.length));
	if (text.length > TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH)
		throw new TRPCError({ code: "BAD_REQUEST", message: "原题与图片引用超过消息草稿长度上限。" });
	return text;
}

// 空启动时单独执行 /plan 可能在工作区信任等候期间超时。保留可见命令，随用户手动提交。
function planPrefix(agentId: string, enabled: boolean | undefined) {
	return agentId === "codex" && enabled ? "/plan " : "";
}

export async function freezeInitialPrompt(
	snapshot: Snapshot,
	expectedVersion: string | undefined,
	agentId: string,
	startInPlanMode: boolean | undefined,
) {
	const version = initialPromptVersion(snapshot);
	if (version !== expectedVersion)
		throw new TRPCError({ code: "CONFLICT", message: "原题、附件或启动设置已变化，请重新打开交接预览。" });
	if (!snapshot.prompt.trim() || /^\/clear$/iu.test(snapshot.prompt.trim()))
		throw new TRPCError({ code: "BAD_REQUEST", message: "原题为空或为清空命令，无法按原题交接。" });
	await validateAttachments(snapshot, true, planPrefix(agentId, startInPlanMode ?? snapshot.startInPlanMode));
	const path = snapshotPath(version);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await lockedFileSystem.writeJsonFileAtomic(path, snapshot, { durable: true });
	return version;
}

export async function loadInitialPrompt(record: TaskMainSessionHandoverRecord) {
	const version = record.initialPromptSnapshot?.version;
	if (!version) throw new Error("缺少本次交接的原题快照。");
	const snapshot = snapshotSchema.parse(JSON.parse(await readFile(snapshotPath(version), "utf8")));
	if (initialPromptVersion(snapshot) !== version) throw new Error("原题快照校验失败，已停止交接。");
	const agentId = resolveTaskMainSessionHandoverTargetAgentId(record.destination);
	return {
		text: await validateAttachments(snapshot, false, planPrefix(agentId, record.startNewTargetInPlanMode)),
		permission: initialPromptPermission(snapshot, agentId),
	};
}
