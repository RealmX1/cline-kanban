import type { z } from "zod";
import { readCodexTranscriptCompleteLines } from "../agent-session-history/codex-transcript-read-source";
import {
	formatCodexDeveloperInstructionsLaunchArgument,
	getNativeBaseSystemPromptUnsupportedReason,
	type SessionSystemPromptSnapshot,
	type SystemPromptEvidence,
	type SystemPromptHarness,
	type systemPromptEditorRequestSchema,
} from "../core/agent-system-prompt-contract";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
import { parseOpenCodeConfigObject, readOpenCodeExplicitSystemPromptSource } from "../terminal/opencode-system-prompt";
import { getTaskWorkspacePathInfo, getTaskWorktreePath } from "../workspace/task-worktree";
import {
	getSystemPromptDefaultTemplates,
	renderKanbanSystemPromptGuidance,
	renderSessionGeneratedSystemPromptGuidance,
	type SystemPromptContext,
	unrecordedSystemPrompt,
} from "./agent-system-prompt-assembly";
import {
	getGeminiNativeSystemPromptSource,
	getOmpPromptFiles,
	readCodexPromptSources,
} from "./agent-system-prompt-launch";
import { readSystemPromptSettings } from "./agent-system-prompt-settings";
import { combineAppendSystemPrompts } from "./append-system-prompt";
import { resolveSessionSystemPromptContext } from "./session-system-prompt-context";

export class SystemPromptEditorTargetUnavailableError extends Error {}

async function readCodexPromptEvidence(
	summary: RuntimeTaskSessionSummary | undefined,
): Promise<SystemPromptEvidence | null> {
	const identity = summary?.agentNativeConversationSessionIdentity;
	if (identity?.sourceAgentId !== "codex" || !identity.transcriptPath) return null;
	try {
		const { completeLines } = await readCodexTranscriptCompleteLines(
			identity.transcriptPath,
			0,
			2 * 1024 * 1024,
			identity.nativeSessionId,
		);
		if (!completeLines[0]) return null;
		const record = JSON.parse(completeLines[0]);
		if (
			record.type !== "session_meta" ||
			record.payload?.id !== identity.nativeSessionId ||
			typeof record.payload.base_instructions?.text !== "string"
		)
			return null;
		return {
			status: "native_record",
			source: "Codex session_meta.base_instructions",
			text: record.payload.base_instructions.text,
		};
	} catch {
		return null;
	}
}

async function readExplicitSourcesForNextLaunch(
	harness: SystemPromptHarness,
	cwd: string | undefined,
	startsInPlanMode: boolean,
) {
	const environment = process.env;
	if (harness === "gemini") return { base: getGeminiNativeSystemPromptSource(environment), append: null };
	if (harness === "codex") {
		const { base, append } = await readCodexPromptSources([], environment, cwd);
		return { base: base?.source ?? null, append: append?.source ?? null };
	}
	if (harness === "omp") return getOmpPromptFiles([], cwd, environment);
	if (harness === "opencode") {
		const rawInline = environment.OPENCODE_CONFIG_CONTENT;
		const inline = rawInline ? parseOpenCodeConfigObject(rawInline) : {};
		if (!inline) return { base: "显式 OPENCODE_CONFIG_CONTENT", append: null };
		const { agentId, source } = await readOpenCodeExplicitSystemPromptSource({
			args: startsInPlanMode ? ["--agent", "plan"] : [],
			cwd,
			environment,
			inline,
		});
		return { base: source ? `OpenCode ${agentId} · ${source}` : null, append: null };
	}
	return { base: null, append: null };
}

// 只看本次启动快照，原生文件与看板指导并存时另记在 nativeAppend，不代表覆盖。
function hasExplicitAppendOverride(snapshot: SessionSystemPromptSnapshot) {
	const { source, text } = snapshot.append;
	if (source?.startsWith("显式参数 ") || source?.startsWith("Oh My Pi 原生文件 ")) return true;
	if (snapshot.harness !== "codex") return false;
	if (snapshot.replayCodexExplicitAppend != null || source?.endsWith(" · developer_instructions")) return true;
	if (source !== "-c developer_instructions") return false;
	const assembled = combineAppendSystemPrompts(
		snapshot.kanbanGuidance,
		...snapshot.generatedGuidance.map((part) => part.text),
		snapshot.extraAppend,
	);
	return text !== assembled;
}

export async function readSystemPromptEditor(
	request: z.infer<typeof systemPromptEditorRequestSchema>,
	scope?: { workspaceId: string; workspacePath: string } | null,
) {
	const settings = await readSystemPromptSettings(request.harness);
	const templates = getSystemPromptDefaultTemplates();
	const previewSettings = request.draft ? { ...settings, [request.draft.layer]: request.draft.value } : settings;
	let summary: RuntimeTaskSessionSummary | undefined;
	let startsInPlanMode = false;
	let sourceLookupCwd: string | undefined;
	let context: SystemPromptContext = {
		taskId: "<任务 ID>",
		cwd: "<任务工作区>",
		agentId: request.harness,
	};
	if (request.task) {
		if (!scope) throw new SystemPromptEditorTargetUnavailableError("任务工作区不可用。");
		const { board, sessions } = await loadPersistedWorkspaceStateById(scope.workspaceId);
		const card = board.columns
			.flatMap(({ cards }) => cards)
			.find((candidate) => candidate.id === request.task?.taskId && candidate.createdAt === request.task.createdAt);
		if (!card || resolveMainTaskConversationSessionId(card) !== request.task.conversationSessionId)
			throw new SystemPromptEditorTargetUnavailableError("主会话已变更，请从任务工具栏重新打开。");
		summary = sessions[request.task.conversationSessionId];
		startsInPlanMode = card.startInPlanMode === true;
		const workspace =
			card.worktreeMode !== "inplace" && card.baseRef.trim()
				? await getTaskWorkspacePathInfo({
						cwd: scope.workspacePath,
						taskId: card.id,
						baseRef: card.baseRef,
						worktreeMode: card.worktreeMode,
					})
				: null;
		// 工作树尚未就绪时只读项目中的原生配置，变量仍展开为计划启动目录。
		sourceLookupCwd = workspace?.exists ? workspace.path : scope.workspacePath;
		const { context: taskContext } = await resolveSessionSystemPromptContext({
			taskId: request.task.conversationSessionId,
			cwd:
				workspace?.path ??
				(card.worktreeMode === "inplace" ? scope.workspacePath : getTaskWorktreePath(scope.workspacePath, card.id)),
			agentId: request.harness,
			taskConversationSessionMetadata: summary?.taskConversationSessionMetadata,
			workspaceId: scope.workspaceId,
			taskConversationMode: card.taskConversationMode,
			launchStartsFreshConversation: true,
			launchResumesRecordedNativeConversation: false,
			preview: true,
		});
		context = taskContext;
	}
	const snapshot =
		summary?.sessionSystemPromptSnapshot?.harness === request.harness ? summary.sessionSystemPromptSnapshot : null;
	const recordedLaunch = snapshot
		? {
				harness: snapshot.harness,
				kanbanGuidance: snapshot.kanbanGuidance,
				extraAppend: snapshot.extraAppend,
				generatedGuidance: snapshot.generatedGuidance,
				base: snapshot.base,
				append: snapshot.append,
				nativeAppend: snapshot.nativeAppend,
				// 只标明启动快照可证实的覆写，不用当前磁盘配置反推旧会话。
				...(hasExplicitAppendOverride(snapshot) ? { explicitAppendOverride: true } : {}),
			}
		: null;
	const nativeBaseEvidence =
		(request.harness === "codex" ? await readCodexPromptEvidence(summary) : null) ??
		recordedLaunch?.base ??
		unrecordedSystemPrompt;
	const explicitSources = await readExplicitSourcesForNextLaunch(request.harness, sourceLookupCwd, startsInPlanMode);
	const usesCustomGuidance = previewSettings.taskGuidance !== null || previewSettings.extraAppend !== null;
	const preservesKanbanAppend =
		!explicitSources.append || (request.harness !== "codex" && !(request.harness === "omp" && usesCustomGuidance));
	const extraAppend = preservesKanbanAppend ? previewSettings.extraAppend : null;
	const generatedGuidance = preservesKanbanAppend ? renderSessionGeneratedSystemPromptGuidance(context) : [];
	let kanbanGuidance: string | null = null;
	let configurationError: string | undefined;
	try {
		if (preservesKanbanAppend) kanbanGuidance = renderKanbanSystemPromptGuidance(context, previewSettings);
		if (request.harness === "codex" && preservesKanbanAppend) {
			const guidance = combineAppendSystemPrompts(
				kanbanGuidance,
				...generatedGuidance.map(({ text }) => text),
				extraAppend,
			);
			if (guidance) formatCodexDeveloperInstructionsLaunchArgument(guidance);
		}
	} catch (error) {
		if (request.draft || !(error instanceof Error)) throw error;
		configurationError = error.message;
	}
	return {
		settings,
		templates,
		nextLaunch: {
			kanbanGuidance,
			extraAppend,
			nativeBase:
				explicitSources.base || getNativeBaseSystemPromptUnsupportedReason(request.harness)
					? null
					: previewSettings.nativeBase,
			explicitBaseSource: explicitSources.base ?? null,
			explicitAppendSource: explicitSources.append ?? null,
			generatedGuidance,
			configurationError,
		},
		recordedLaunch,
		nativeBaseEvidence,
	};
}
