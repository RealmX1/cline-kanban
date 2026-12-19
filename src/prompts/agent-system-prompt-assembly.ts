import { resolveAgentGuidanceDocumentPath } from "../core/agent-guidance-document-reference";
import {
	MAX_EXPANDED_KANBAN_GUIDANCE_BYTES,
	type SessionSystemPromptSnapshot,
	type SystemPromptEvidence,
	type SystemPromptHarness,
	type SystemPromptSettings,
	systemPromptHarnessSchema,
	systemPromptTemplateVariablePattern,
} from "../core/agent-system-prompt-contract";
import type {
	RuntimeAgentId,
	RuntimeTaskConversationSessionMetadata,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { isHomeAgentSessionId } from "../core/home-agent-session";
import { isInitialPromptHandover } from "../core/task-main-session-handover-contract";
import { readIndependentTaskCreationDraft } from "../independent-task-creation/persisted-creation-draft";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
import { readSystemPromptSettings } from "./agent-system-prompt-settings";
import {
	combineAppendSystemPrompts,
	renderAppendSystemPrompt,
	renderByTheWaySessionOptionalReportGuidance,
	renderExtractedContextBundleGuidance,
	renderTaskCollaborationSessionResponsibilityGuidance,
	renderTaskSessionWorktreeGuardPrompt,
	resolveAppendSystemPromptCommandPrefix,
} from "./append-system-prompt";

type GeneratedGuidance = SessionSystemPromptSnapshot["generatedGuidance"];

export interface SystemPromptContext {
	workspaceId?: string;
	taskId: string;
	cwd: string;
	agentId: RuntimeAgentId;
	taskConversationSessionMetadata?: RuntimeTaskConversationSessionMetadata;
	exploratoryModeAppendSystemPrompt?: string | null;
	interWorkUnitRelationNeighborhoodAppendSystemPrompt?: string | null;
	peerInstanceClaimedTaskAppendSystemPrompt?: string | null;
}

export const unrecordedSystemPrompt: SystemPromptEvidence = { status: "unrecorded", source: null, text: null };

export function systemPromptHandedToHarness(source: string, text: string | null): SystemPromptEvidence {
	return { status: "handed_to_harness", source, text };
}

export function getSystemPromptDefaultTemplates(harness: RuntimeAgentId) {
	return {
		taskGuidance: renderTaskSessionWorktreeGuardPrompt(
			"{{taskId}}",
			"{{workspacePath}}",
			"{{commandPrefix}}",
			"{{commandReferencePath}}",
		),
		sidebarGuidance: renderAppendSystemPrompt("{{commandPrefix}}", {
			agentId: harness,
			commandReferencePath: "{{commandReferencePath}}",
		}),
	};
}

export function renderSystemPromptTemplate(template: string, context: SystemPromptContext): string {
	const variables: Record<string, string> = {
		taskId: context.taskConversationSessionMetadata?.workspaceTaskId ?? context.taskId,
		workspacePath: context.cwd.trim(),
		agentId: context.agentId,
		commandPrefix: resolveAppendSystemPromptCommandPrefix(),
		commandReferencePath: resolveAgentGuidanceDocumentPath("kanban-command-reference.md"),
	};
	const result = template.replace(systemPromptTemplateVariablePattern, (_, key: string) => variables[key] ?? "");
	if (Buffer.byteLength(result) > MAX_EXPANDED_KANBAN_GUIDANCE_BYTES)
		throw new Error("展开后的 Kanban 指导过长，请缩短提示词模板。");
	return result;
}

export function renderSessionGeneratedSystemPromptGuidance(context: SystemPromptContext): GeneratedGuidance {
	const taskId = context.taskConversationSessionMetadata?.workspaceTaskId ?? context.taskId;
	const role = context.taskConversationSessionMetadata?.taskConversationSessionRole;
	const metadata = context.taskConversationSessionMetadata;
	const extractedBundleDir = metadata?.extractedContextBundleDirectoryPath?.trim();
	const sections: [string, string | null | undefined][] = [
		[
			"协作会话",
			role === "task_collaborator"
				? renderTaskCollaborationSessionResponsibilityGuidance(taskId, context.taskId)
				: null,
		],
		[
			"By the way",
			role === "by_the_way" ? renderByTheWaySessionOptionalReportGuidance(taskId, context.taskId) : null,
		],
		[
			"提取上下文",
			extractedBundleDir
				? renderExtractedContextBundleGuidance({
						bundleDirectoryPath: extractedBundleDir,
						asOfEpochMs: metadata?.extractedContextAsOf ?? null,
						sourceSessionId: metadata?.contextSourceTaskConversationSessionId ?? null,
						sourceAgentId: metadata?.contextSourceNativeSessionIdentity?.sourceAgentId ?? null,
						profile: metadata?.extractedContextProfile ?? null,
						isReadOnlySession: role === "by_the_way",
					})
				: null,
		],
		["探索模式", context.exploratoryModeAppendSystemPrompt],
		["关系邻域", context.interWorkUnitRelationNeighborhoodAppendSystemPrompt],
		["交接说明", context.peerInstanceClaimedTaskAppendSystemPrompt],
	];
	return sections.flatMap(([title, text]) => (text ? [{ title, text }] : []));
}

function selectKanbanGuidanceTemplate(context: SystemPromptContext, settings?: SystemPromptSettings) {
	const isSidebar = isHomeAgentSessionId(context.taskId);
	const layer = isSidebar ? "sidebarGuidance" : "taskGuidance";
	if (!isSidebar && !context.cwd.trim()) return null;
	return settings?.[layer] ?? getSystemPromptDefaultTemplates(context.agentId)[layer];
}

export function renderKanbanSystemPromptGuidance(context: SystemPromptContext, settings?: SystemPromptSettings) {
	const template = selectKanbanGuidanceTemplate(context, settings);
	return template === null ? null : renderSystemPromptTemplate(template, context);
}

export async function findInheritedSessionSystemPrompt(input: {
	harness: SystemPromptHarness;
	workspaceId?: string;
	workspaceTaskId?: string;
	sourceNativeSessionId?: string | null;
	ownSummary?: RuntimeTaskSessionSummary | null;
}): Promise<SessionSystemPromptSnapshot | null> {
	if (
		!input.sourceNativeSessionId ||
		input.sourceNativeSessionId === input.ownSummary?.agentNativeConversationSessionIdentity?.nativeSessionId
	) {
		const own = input.ownSummary?.sessionSystemPromptSnapshot;
		if (own?.harness === input.harness) return own;
	}
	if (!input.workspaceId || !input.sourceNativeSessionId) return null;
	const workspace = await loadPersistedWorkspaceStateById(input.workspaceId).catch(() => {
		process.stderr.write(`kanban: 无法读取工作区 ${input.workspaceId} 的系统提示词历史。\n`);
		return null;
	});
	if (!workspace) return null;
	const { board, sessions } = workspace;
	const task = input.workspaceTaskId
		? board.columns.flatMap(({ cards }) => cards).find((card) => card.id === input.workspaceTaskId)
		: undefined;
	const provenance = task?.independentTaskCreationProvenance;
	if (
		task?.taskAgentSessionInitialization?.sourceSessionId === input.sourceNativeSessionId &&
		provenance?.contextInheritance === "fork_source_conversation"
	) {
		const record = await readIndependentTaskCreationDraft(
			provenance.sourceWorkspaceId,
			provenance.creationRequestId,
		).catch(() => {
			process.stderr.write(`kanban: 无法读取独立任务 ${task.id} 的冻结系统提示词。\n`);
			return null;
		});
		const snapshot = record?.sourceSummary?.sessionSystemPromptSnapshot;
		if (
			record?.reservedTaskId === task.id &&
			record.nativeConversationSeed?.sourceSessionId === input.sourceNativeSessionId &&
			record.sourceSummary?.agentNativeConversationSessionIdentity?.nativeSessionId ===
				provenance.sourceNativeSessionId &&
			snapshot?.harness === input.harness
		)
			return snapshot;
	}
	const source = Object.values(sessions).find(
		(summary) =>
			summary.agentNativeConversationSessionIdentity?.sourceAgentId === input.harness &&
			summary.agentNativeConversationSessionIdentity.nativeSessionId === input.sourceNativeSessionId &&
			summary.sessionSystemPromptSnapshot?.harness === input.harness,
	);
	return source?.sessionSystemPromptSnapshot ?? null;
}

export async function prepareSessionSystemPrompt(
	context: SystemPromptContext,
	input: {
		inheritsHistory: boolean;
		inheritedSnapshot?: SessionSystemPromptSnapshot | null;
	},
) {
	const harness = systemPromptHarnessSchema.safeParse(context.agentId);
	const inherited = input.inheritedSnapshot?.harness === context.agentId ? input.inheritedSnapshot : null;
	const settings =
		harness.success && !input.inheritsHistory ? await readSystemPromptSettings(harness.data) : undefined;
	const generatedGuidance = renderSessionGeneratedSystemPromptGuidance(context);
	const guidanceTemplate = inherited ? inherited.guidanceTemplate : selectKanbanGuidanceTemplate(context, settings);
	const kanbanGuidance = guidanceTemplate === null ? null : renderSystemPromptTemplate(guidanceTemplate, context);
	const extraAppend = inherited ? inherited.extraAppend : (settings?.extraAppend ?? null);
	const configuredBase = inherited ? inherited.replayNativeBase : (settings?.nativeBase ?? null);
	const guidance = combineAppendSystemPrompts(
		kanbanGuidance,
		...generatedGuidance.map(({ text }) => text),
		extraAppend,
	);
	const currentLayer = isHomeAgentSessionId(context.taskId) ? "sidebarGuidance" : "taskGuidance";
	const usesCustomGuidance = Boolean(
		inherited?.usesCustomGuidance ?? (settings?.[currentLayer] != null || settings?.extraAppend != null),
	);
	const snapshot: SessionSystemPromptSnapshot | null = harness.success
		? {
				harness: harness.data,
				kanbanGuidance,
				guidanceTemplate,
				usesCustomGuidance,
				extraAppend,
				generatedGuidance,
				base:
					inherited?.harness === "kimi" && inherited.base.status === "handed_to_harness"
						? { ...inherited.base, source: "从 Kimi 原生会话恢复的启动配置" }
						: unrecordedSystemPrompt,
				append: unrecordedSystemPrompt,
				replayNativeBase: inherited?.replayNativeBase ?? null,
				replayCodexExplicitAppend: inherited?.replayCodexExplicitAppend,
				suppressesClaudeDefaultAppend: inherited?.suppressesClaudeDefaultAppend,
			}
		: null;

	// OMP 默认把工作区指导放在第一条用户消息。原题交接的首条输入须独立，改走原生系统参数。
	const metadata = context.taskConversationSessionMetadata;
	let requiresNativeAppend = false;
	if (
		context.agentId === "omp" &&
		!input.inheritsHistory &&
		metadata?.taskAutomationSuspendedForMainSessionHandover &&
		metadata.taskConversationSessionRole === "main" &&
		context.workspaceId
	) {
		const { board } = await loadPersistedWorkspaceStateById(context.workspaceId);
		const handover = board.columns
			.flatMap((column) => column.cards)
			.find((card) => card.id === metadata.workspaceTaskId)?.taskMainSessionHandover;
		requiresNativeAppend =
			handover?.targetTaskConversationSessionId === context.taskId && isInitialPromptHandover(handover.destination);
	}
	return {
		snapshot,
		guidance,
		configuredBase,
		usesCustomGuidance,
		inheritsHistory: input.inheritsHistory,
		...(requiresNativeAppend ? { requiresNativeAppend: true } : {}),
	};
}

export type PreparedSessionSystemPrompt = Awaited<ReturnType<typeof prepareSessionSystemPrompt>>;

export function recordSystemPromptBase(
	plan: PreparedSessionSystemPrompt | undefined,
	source: string,
	text: string | null,
	fromKanban = false,
) {
	if (!plan?.snapshot) return;
	plan.snapshot.base = systemPromptHandedToHarness(source, text);
	if (fromKanban) plan.snapshot.replayNativeBase = text;
}

export function recordSystemPromptAppend(
	plan: PreparedSessionSystemPrompt | undefined,
	source: string,
	text: string | null,
) {
	if (!plan?.snapshot) return;
	plan.snapshot.append = systemPromptHandedToHarness(source, text);
}
