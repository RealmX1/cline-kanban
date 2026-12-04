import type { RuntimeTaskConversationMode } from "../core/api-contract";
import { getExploratoryModeInstructionsPath } from "../state/exploratory-mode-instructions";
import type { SystemPromptContext } from "./agent-system-prompt-assembly";
import { renderExploratoryModeAppendSystemPrompt } from "./append-system-prompt";
import { resolveExploratoryModeAppendSystemPrompt } from "./exploratory-mode-append-system-prompt";
import { resolveInterWorkUnitRelationNeighborhoodSessionStartInjection } from "./inter-work-unit-relation-neighborhood-append-system-prompt";
import { resolvePeerInstanceClaimedTaskAppendSystemPrompt } from "./peer-instance-claimed-task-append-system-prompt";

export async function resolveSessionSystemPromptContext<Context extends SystemPromptContext>(
	context: Context & {
		workspaceId?: string;
		taskConversationMode?: RuntimeTaskConversationMode;
		launchResumesRecordedNativeConversation: boolean;
		launchStartsFreshConversation: boolean;
		preview?: boolean;
	},
) {
	const [exploratoryModeAppendSystemPrompt, relations, peerInstanceClaimedTaskAppendSystemPrompt] = await Promise.all([
		context.preview
			? context.taskConversationMode === "exploratory"
				? renderExploratoryModeAppendSystemPrompt(getExploratoryModeInstructionsPath())
				: null
			: resolveExploratoryModeAppendSystemPrompt(context.taskConversationMode),
		resolveInterWorkUnitRelationNeighborhoodSessionStartInjection({
			workspaceId: context.workspaceId,
			taskId: context.taskId,
		}),
		resolvePeerInstanceClaimedTaskAppendSystemPrompt({
			workspaceId: context.workspaceId,
			workspaceTaskId: context.taskConversationSessionMetadata?.workspaceTaskId ?? context.taskId,
			taskConversationSessionId: context.taskId,
			workingDirectoryPath: context.cwd,
			launchResumesRecordedNativeConversation: context.launchResumesRecordedNativeConversation,
			launchStartsFreshConversation: context.launchStartsFreshConversation,
		}),
	]);
	return {
		context: {
			...context,
			exploratoryModeAppendSystemPrompt,
			interWorkUnitRelationNeighborhoodAppendSystemPrompt:
				relations?.interWorkUnitRelationNeighborhoodAppendSystemPromptText,
			peerInstanceClaimedTaskAppendSystemPrompt,
		},
		commitRelations: context.preview
			? null
			: relations?.commitAssertedRelationInjectionReceiptAfterSessionLaunchSucceeded,
	};
}
