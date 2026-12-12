import { useEffect, useRef, useState } from "react";
import {
	independentTaskCreationClient,
	saveIndependentTaskCreationDraft,
} from "@/runtime/independent-task-creation-query";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import type { IndependentTaskCreationDraft, IndependentTaskCreationDraftEdit } from "@/runtime/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

export type IndependentTaskCreationStep = "saving_draft" | "generating_prompt" | "verifying_source" | "creating_task";

type EditableDraftFields = Omit<IndependentTaskCreationDraftEdit, "requestId" | "expectedRevision">;
const editableFields = (draft: IndependentTaskCreationDraft): EditableDraftFields => ({
	userTaskDescription: draft.userTaskDescription,
	title: draft.title,
	initialPrompt: draft.initialPrompt,
	titleWasEditedByUser: draft.titleWasEditedByUser,
	initialPromptWasEditedByUser: draft.initialPromptWasEditedByUser,
	contextInheritance: draft.contextInheritance,
	worktreeSource: draft.worktreeSource,
	modelProviderId: draft.modelProviderId,
	generationSource: draft.generationSource,
	agentId: draft.agentId,
	terminalAgentModelOverrideSettings: draft.terminalAgentModelOverrideSettings,
	codexReasoningEffortOverride: draft.codexReasoningEffortOverride,
	startInPlanMode: draft.startInPlanMode,
	taskAgentPermissionMode: draft.taskAgentPermissionMode,
});

export function useIndependentTaskCreation(
	workspaceId: string,
	sourceTaskId: string,
	sourceTaskConversationSessionId: string,
	expectedTaskIncarnationCreatedAtEpochMs?: number,
) {
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<IndependentTaskCreationDraft | null>(null);
	const [busy, setBusy] = useState(false);
	const [creationStep, setCreationStep] = useState<IndependentTaskCreationStep | null>(null);
	const [error, setError] = useState<string | null>(null);
	const current = useRef(draft);
	const edits = useRef(0);
	const savedEdits = useRef(0);
	const descriptionEdit = useRef(0);
	const epoch = useRef(0);
	const saveChain = useRef(Promise.resolve());
	const autoGenerate = useRef(false);
	const client = independentTaskCreationClient(workspaceId);
	function replace(value: IndependentTaskCreationDraft) {
		current.current = value;
		setDraft(value);
	}
	function accept(value: IndependentTaskCreationDraft, startedAtEdit: number) {
		if (value.requestId !== current.current?.requestId || value.revision < current.current.revision) return;
		if (edits.current === startedAtEdit) {
			replace(value);
			return;
		}
		replace({
			...value,
			...editableFields(current.current),
			userTaskDescription:
				descriptionEdit.current > Math.max(startedAtEdit, savedEdits.current)
					? current.current.userTaskDescription
					: value.userTaskDescription,
		});
	}
	async function persistEdits() {
		const run = async () => {
			const value = current.current;
			if (!value || savedEdits.current === edits.current || value.status === "created") return;
			const version = edits.current;
			const userTaskDescriptionWasEditedByUser = descriptionEdit.current > savedEdits.current;
			let revision = value.revision;
			try {
				// 生成开始会推进服务端版本；冲突时只刷新版本，不丢本地编辑。
				const remote = await client.read.query({ requestId: value.requestId });
				revision = remote.revision;
				const updated = await saveIndependentTaskCreationDraft(workspaceId, {
					requestId: value.requestId,
					expectedRevision: revision,
					...editableFields(value),
					userTaskDescriptionWasEditedByUser,
					userTaskDescription: userTaskDescriptionWasEditedByUser
						? value.userTaskDescription
						: remote.userTaskDescription,
				});
				accept(updated, version);
				savedEdits.current = version;
			} catch (cause) {
				setError(`草稿尚未保存：${cause instanceof Error ? cause.message : String(cause)}`);
				throw cause;
			}
		};
		const result = saveChain.current.catch(() => {}).then(run);
		saveChain.current = result;
		return await result;
	}
	function edit(fields: Partial<EditableDraftFields>) {
		if (!current.current) return;
		edits.current++;
		if (fields.userTaskDescription !== undefined) descriptionEdit.current = edits.current;
		replace({ ...current.current, ...fields });
	}
	useEffect(() => {
		if (!open || !draft || edits.current === savedEdits.current) return;
		const timer = window.setTimeout(() => {
			void persistEdits().catch(() => {});
		}, 450);
		return () => window.clearTimeout(timer);
	}, [open, draft]);
	useEffect(
		() => () => {
			epoch.current++;
		},
		[workspaceId, sourceTaskId, sourceTaskConversationSessionId],
	);
	async function generate(allowIncompleteContext = false) {
		const requestEpoch = epoch.current;
		setBusy(true);
		setError(null);
		try {
			await persistEdits();
			if (!current.current) return;
			const version = edits.current;
			const result = await client.generate.mutate({ requestId: current.current.requestId, allowIncompleteContext });
			if (epoch.current === requestEpoch) accept(result, version);
		} catch (cause) {
			if (epoch.current === requestEpoch) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (epoch.current === requestEpoch) setBusy(false);
		}
	}
	async function begin(forceNew = false, preserveCurrentDraftEdits = false) {
		const requestEpoch = ++epoch.current;
		const previousDraft = preserveCurrentDraftEdits ? current.current : null;
		const previousDescriptionWasEdited = preserveCurrentDraftEdits && descriptionEdit.current > 0;
		setOpen(true);
		setBusy(true);
		setError(null);
		try {
			if (expectedTaskIncarnationCreatedAtEpochMs !== undefined) {
				const found = await readTaskCardWithBoardColumnInWorkspace(
					workspaceId,
					sourceTaskId,
					expectedTaskIncarnationCreatedAtEpochMs,
				);
				if (
					found.taskCardLookupOutcome !== "task_card_found_on_workspace_board" ||
					found.taskCardSnapshot.taskCard.createdAt !== expectedTaskIncarnationCreatedAtEpochMs
				)
					throw new Error("原任务身份已变化，填写内容已保留，未准备独立任务。");
			}
			const existing = forceNew
				? null
				: await client.latestDraft.query({ sourceTaskId, sourceTaskConversationSessionId });
			let result = existing
				? await client.read.query({ requestId: existing.requestId })
				: await client.prepare.mutate({
						sourceTaskId,
						sourceTaskConversationSessionId,
						requestId: createRandomUuidV4WithInsecureContextFallback(),
					});
			if (epoch.current !== requestEpoch) return;
			if (previousDraft && !existing) {
				const previousFields = editableFields(previousDraft);
				const shouldPreferFreshForkMode =
					!result.forkUnavailableReason && Boolean(previousDraft.forkUnavailableReason);
				const preservedContextInheritance = result.forkUnavailableReason
					? "fresh_conversation"
					: shouldPreferFreshForkMode
						? "fork_source_conversation"
						: previousFields.contextInheritance;
				const preservedAgentId =
					preservedContextInheritance === "fork_source_conversation" ? undefined : previousFields.agentId;
				const preservedModelOverride =
					preservedContextInheritance === "fork_source_conversation" && previousFields.agentId !== undefined
						? undefined
						: previousFields.terminalAgentModelOverrideSettings;
				const preservedReasoningEffort =
					preservedContextInheritance === "fork_source_conversation" && previousFields.agentId !== undefined
						? undefined
						: previousFields.codexReasoningEffortOverride;
				result = await saveIndependentTaskCreationDraft(workspaceId, {
					requestId: result.requestId,
					expectedRevision: result.revision,
					...previousFields,
					contextInheritance: preservedContextInheritance,
					agentId: preservedAgentId,
					terminalAgentModelOverrideSettings: preservedModelOverride,
					codexReasoningEffortOverride: preservedReasoningEffort,
					userTaskDescriptionWasEditedByUser:
						previousDescriptionWasEdited ||
						(previousFields.userTaskDescription.trim().length > 0 &&
							previousFields.userTaskDescription !== previousDraft.suggestedTaskDescription),
				});
				if (epoch.current !== requestEpoch) return;
			}
			edits.current = 0;
			savedEdits.current = 0;
			descriptionEdit.current = 0;
			replace(result);
			autoGenerate.current = !existing && !previousDraft;
		} catch (cause) {
			if (epoch.current === requestEpoch) setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (epoch.current === requestEpoch) setBusy(false);
		}
	}
	async function recapture() {
		await begin(true, true);
	}
	useEffect(() => {
		if (!open || !draft || busy) return;
		if (draft.status === "waiting_for_source_turn") {
			const requestEpoch = epoch.current;
			const timer = window.setTimeout(() => {
				const startedAtEdit = edits.current;
				void client.prepare
					.mutate({ requestId: draft.requestId, sourceTaskId, sourceTaskConversationSessionId })
					.then((value) => {
						if (epoch.current === requestEpoch) accept(value, startedAtEdit);
					})
					.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
			}, 2000);
			return () => window.clearTimeout(timer);
		}
		if (autoGenerate.current && draft.status === "ready") {
			autoGenerate.current = false;
			if (draft.contextInheritance === "fresh_conversation" && !draft.contextWarnings.length) void generate();
		}
	}, [open, draft, busy]);
	async function create(allowIncompleteContext: boolean) {
		setBusy(true);
		setCreationStep("saving_draft");
		setError(null);
		try {
			await persistEdits();
			let value = current.current;
			if (!value) return;
			const shouldRefreshGeneratedPromptBeforeCreate =
				(value.contextInheritance === "fresh_conversation" || value.initialPrompt.trim().length > 0) &&
				!value.initialPromptWasEditedByUser &&
				value.generatedFromDescription !== value.userTaskDescription;
			if (shouldRefreshGeneratedPromptBeforeCreate) {
				setCreationStep("generating_prompt");
				const version = edits.current;
				const generated = await client.generate.mutate({ requestId: value.requestId, allowIncompleteContext });
				accept(generated, version);
				if (edits.current !== version) throw new Error("生成期间你修改了草稿，请核对后再次创建。");
				value = current.current;
				if (!value || value.errorMessage) return;
			}
			if (expectedTaskIncarnationCreatedAtEpochMs !== undefined) {
				setCreationStep("verifying_source");
				const found = await readTaskCardWithBoardColumnInWorkspace(
					workspaceId,
					sourceTaskId,
					expectedTaskIncarnationCreatedAtEpochMs,
				);
				if (
					found.taskCardLookupOutcome !== "task_card_found_on_workspace_board" ||
					found.taskCardSnapshot.taskCard.createdAt !== expectedTaskIncarnationCreatedAtEpochMs
				)
					throw new Error("原任务身份已变化，填写内容已保留，未创建独立任务。");
			}
			setCreationStep("creating_task");
			// 10d58：只由用户点「创建」或提交快捷键触发——标为用户手势，创始来源据此记为「人工」。
			const result = await client.create.mutate({
				requestId: value.requestId,
				boardMutationInitiatorOfNewBacklogTaskCard: "web_ui_user_gesture",
			});
			replace(result);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setCreationStep(null);
			setBusy(false);
		}
	}
	async function close() {
		try {
			await persistEdits();
			setOpen(false);
		} catch {
			/* 保留窗口和未保存的输入。 */
		}
	}
	return { open, draft, busy, creationStep, error, begin, recapture, edit, generate, create, close };
}
