import type { ReferenceRelationModelingEditorDraft } from "@runtime-work-unit-relation-modeling-api-contract";
import type { ComponentProps } from "react";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NonModalFloatingFormWindowHostProvider } from "@/components/non-modal-floating-form-window-host-provider";
import { buildRelatedTaskCreationDraftSeed } from "@/components/task-creation-draft-seed";
import { TaskCreationTargetLiveAvailabilityProvider } from "@/components/task-creation-target-live-availability";
import { TaskEditorDialog } from "@/components/task-editor-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as mobileViewport from "@/hooks/use-is-mobile";
import * as relationModelingHooks from "@/hooks/use-reference-relation-modeling-editor";
import {
	EMPTY_ADD_REFERENCE_RELATION_DIALOG_DRAFT,
	type SelectedCounterpartKanbanBoardCardForAddReferenceRelation,
} from "@/hooks/work-unit-relation-add-reference-relation-dialog-draft-validation";
import { agentPromptFileAttachmentQueries } from "@/runtime/agent-prompt-file-attachment-query";
import * as directlyRelatedPreviewQueries from "@/runtime/directly-related-task-preview-query";
import * as peerCreationQueries from "@/runtime/peer-kanban-instance-backlog-task-creation-query";
import * as taskIdPrefetch from "@/runtime/runtime-allocated-task-id-prefetch-pool-for-new-web-ui-task-cards";
import * as runtimeConfigQueries from "@/runtime/runtime-config-query";
import * as taskCardActionQueries from "@/runtime/task-card-action-query";
import * as creationQueries from "@/runtime/task-editor-creation-submission-query";
import type {
	RuntimeAgentId,
	RuntimeProjectSummary,
	TaskEditorCreationSubmissionRequest,
	TaskEditorCreationSubmissionStatus,
} from "@/runtime/types";
import {
	resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests,
	saveUserInterfacePreferencesSharedAcrossBrowserOrigins,
} from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";
import * as relationModelingQueries from "@/runtime/work-unit-relation-modeling-query";
import * as workspaceStateQueries from "@/runtime/workspace-state-query";
import * as taskCardActionCommands from "@/state/task-card-action-commands-for-any-workspace";
import * as creationBrowserRecovery from "@/state/task-editor-creation-submission-browser-recovery";
import { releasePeerCreationKeys } from "@/state/task-editor-peer-kanban-instance-creation-idempotency-key";
import * as taskProjectAssignmentPreflight from "@/state/task-project-assignment-preflight";
import {
	type NewTaskFieldsForOwningPeerKanbanInstanceCreation,
	TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE,
} from "@/types";

type Props = ComponentProps<typeof TaskEditorDialog>;

vi.mock("@/state/task-project-assignment-preflight", () => ({
	runTaskProjectAssignmentPreflight: vi.fn(async (input: { workspaceId: string; baseRef: string }) => ({
		workspaceId: input.workspaceId,
		baseRef: input.baseRef,
	})),
	rememberTaskProjectAssignmentAnalysisAccepted: vi.fn(),
	hasAcceptedTaskProjectAssignmentAnalysis: vi.fn(() => true),
}));
vi.mock("@/runtime/runtime-allocated-task-id-prefetch-pool-for-new-web-ui-task-cards", () => ({
	ensureRuntimeAllocatedTaskIdPrefetchPoolFilled: vi.fn(),
	takeRuntimeAllocatedTaskIdsForNewWebUiTaskCards: vi.fn((_workspaceId: string, count: number) => ({
		status: "taken",
		runtimeAllocatedTaskIds: Array.from({ length: count }, (_, index) => `new${String(index + 1).padStart(2, "0")}`),
	})),
	ensureOneRuntimeAllocatedTaskIdReadyForTaskEditorSubmission: vi.fn(async () => undefined),
}));
vi.mock("@/components/detail-panels/work-unit-relation-counterpart-kanban-board-card-picker", () => ({
	WorkUnitRelationCounterpartKanbanBoardCardPicker: ({
		onSelectedCounterpartKanbanBoardCardChange,
	}: {
		onSelectedCounterpartKanbanBoardCardChange: (
			value: SelectedCounterpartKanbanBoardCardForAddReferenceRelation,
		) => void;
	}) => (
		<button
			type="button"
			onClick={() =>
				onSelectedCounterpartKanbanBoardCardChange({
					counterpartKanbanBoardCardWorkspaceId: "counterpart-project",
					counterpartKanbanBoardCardTaskId: "ee150",
					counterpartKanbanBoardCardTitle: "明确选择的关联任务",
					counterpartKanbanProjectDisplayName: "关联项目",
				})
			}
		>
			选择关联任务
		</button>
	),
}));
function creationStatus(
	request: TaskEditorCreationSubmissionRequest,
	workspaceId = "project-1",
): TaskEditorCreationSubmissionStatus {
	return {
		submissionId: request.submissionId,
		workspaceId,
		taskId: request.newTaskCard.id,
		taskIncarnationCreatedAtEpochMs: request.newTaskCard.createdAt,
		cardPersisted: true,
		relationsCompleted: true,
		startRequested: request.startAgentAfterCreation,
		startCompleted: false,
		phase: "waiting_for_dependency",
		lastError: "模拟后续步骤暂不可用",
		recoveryCondition: "等待依赖恢复",
		attemptsInCurrentRecoveryRound: 3,
		acceptedAtEpochMs: 1,
		updatedAtEpochMs: 1,
	};
}
beforeEach(() => {
	vi.spyOn(creationQueries, "readTaskEditorCreationSubmissionStatus").mockResolvedValue(null);
	vi.spyOn(creationQueries, "submitTaskEditorCreation").mockImplementation(async (workspaceId, request) =>
		creationStatus(request, workspaceId),
	);
	vi.spyOn(creationQueries, "recoverLegacyTaskEditorCreationDraft").mockImplementation(
		async (_workspaceId, draft) => ({
			...draft,
			createdTaskId: null,
			createdTaskCardSnapshot: null,
			createdTaskWorkspaceId: undefined,
			referenceRelationDrafts: [],
			relationRevocations: [],
			creationPrompt: "",
			creationTitle: "",
		}),
	);
	resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
	vi.mocked(taskProjectAssignmentPreflight.rememberTaskProjectAssignmentAnalysisAccepted).mockClear();
	vi.mocked(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight)
		.mockReset()
		.mockImplementation(async ({ workspaceId, baseRef }) => ({ workspaceId, baseRef }));
	vi.spyOn(taskCardActionQueries, "updateTaskCardFieldValuesInWorkspace").mockImplementation(
		async (_workspaceId, request) => ({
			taskCardSnapshotAfterAction: {
				taskCard: {
					id: request.taskId,
					title: "已恢复任务",
					prompt: "恢复内容",
					baseRef: "main",
					startInPlanMode: false,
					createdAt: 1,
					updatedAt: 1,
				},
				boardColumnIdContainingTaskCard: "backlog",
				taskSessionSummaryLiveInRuntimeProcessMemory: null,
				taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
			},
		}),
	);
	vi.spyOn(taskCardActionQueries, "readTaskCardWithBoardColumnInWorkspace").mockImplementation(
		async (_workspaceId, taskId) => ({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: {
				taskCard: {
					id: taskId,
					title: "已恢复任务",
					prompt: "恢复内容",
					baseRef: "main",
					startInPlanMode: false,
					createdAt: 1,
					updatedAt: 1,
				},
				boardColumnIdContainingTaskCard: "backlog",
				taskSessionSummaryLiveInRuntimeProcessMemory: null,
				taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
			},
		}),
	);
	localStorage.clear();
	sessionStorage.clear();
});

function makeProps(overrides: Partial<Props> = {}): Props {
	const props: Props = {
		open: true,
		onOpenChange: vi.fn(),
		taskEditorMode: "create",
		prompt: "",
		onPromptChange: vi.fn(),
		images: [],
		onImagesChange: vi.fn(),
		onCreate: vi.fn(() => null),
		onCreateMultiple: vi.fn(() => []),
		startInPlanMode: false,
		onStartInPlanModeChange: vi.fn(),
		taskAgentPermissionMode: "bypass_all_permission_prompts",
		onTaskAgentPermissionModeChange: vi.fn(),
		taskConversationMode: "operational",
		onTaskConversationModeChange: vi.fn(),
		workspaceId: "project-1",
		branchRef: "main",
		branchOptions: [{ value: "main", label: "main" }],
		onBranchRefChange: vi.fn(),
		worktreeMode: "branch",
		onWorktreeModeChange: vi.fn(),
		agents: [],
		defaultAgentId: "claude",
		...overrides,
	};
	const create = props.onCreate;
	props.onCreate = vi.fn((options) => {
		let suppliedSnapshot = false;
		const taskId = create({
			...options,
			onNewTaskCardPreparedForRuntimeCreationSubmission: (card) => {
				suppliedSnapshot = true;
				options?.onNewTaskCardPreparedForRuntimeCreationSubmission?.(card);
			},
		});
		if (taskId && options?.delegateNewTaskCardPersistenceToRuntimeCreationSubmission && !suppliedSnapshot)
			options.onNewTaskCardPreparedForRuntimeCreationSubmission?.({
				id: taskId,
				title: options.taskNameOverride || "独立新任务",
				prompt: options.promptOverride ?? props.prompt,
				baseRef: options.baseRefOverride ?? props.branchRef,
				images: props.images,
				startInPlanMode: props.startInPlanMode,
				...(options.usesNativeChat
					? { agentId: "codex" as const, initialSessionTransport: "codex_app_server_subprocess" as const }
					: {}),
				createdAt: 41,
				updatedAt: 41,
			});
		return taskId;
	});
	return props;
}

function findButtonByText(label: string): HTMLButtonElement | undefined {
	return Array.from(document.body.querySelectorAll("button")).find((button) => button.textContent?.trim() === label) as
		| HTMLButtonElement
		| undefined;
}

function findCloseButton(): HTMLButtonElement | null {
	return document.body.querySelector<HTMLButtonElement>('[aria-label="关闭任务编辑器"]');
}

function hasPlanModeOverridesPermissionTierNotice(): boolean {
	return document.body.textContent?.includes('"Start in plan mode" overrides this tier') ?? false;
}

function getPromptTextarea(): HTMLTextAreaElement {
	const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="任务正文"]');
	if (!textarea) throw new Error("找不到任务 Prompt 输入框");
	return textarea;
}
async function typeIntoPrompt(value: string): Promise<void> {
	await act(async () => {
		const textarea = getPromptTextarea();
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, value);
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
function ControlledFollowUpTaskEditor({ input }: { input: Props }) {
	const [prompt, setPrompt] = useState(input.prompt);
	return <TaskEditorDialog {...input} prompt={prompt} onPromptChange={setPrompt} />;
}

function ControlledCreationRecoveryEditor({ input }: { input: Props }) {
	const [prompt, setPrompt] = useState(input.prompt);
	const [title, setTitle] = useState(input.creatingTaskName ?? "");
	const [subtitle, setSubtitle] = useState(input.taskSubtitle ?? "");
	const [images, setImages] = useState(input.images);
	const [branchRef, setBranchRef] = useState(input.branchRef);
	const [agentId, setAgentId] = useState(input.agentId);
	const [usesNativeChat, setUsesNativeChat] = useState(input.usesNativeChat);
	return (
		<TaskEditorDialog
			{...input}
			prompt={prompt}
			creatingTaskName={title}
			taskSubtitle={subtitle}
			onTaskSubtitleChange={setSubtitle}
			images={images}
			branchRef={branchRef}
			agentId={agentId}
			onAgentIdChange={setAgentId}
			usesNativeChat={usesNativeChat}
			onUsesNativeChatChange={setUsesNativeChat}
			onPromptChange={(value) => {
				setPrompt(value);
				input.onPromptChange(value);
			}}
			onCreatingTaskNameChange={(value) => {
				setTitle(value);
				input.onCreatingTaskNameChange?.(value);
			}}
			onImagesChange={(value) => {
				setImages(value);
				input.onImagesChange(value);
			}}
			onBranchRefChange={(value) => {
				setBranchRef(value);
				input.onBranchRefChange(value);
			}}
		/>
	);
}

describe("TaskEditorDialog interactions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

		// Radix + rich inputs touch a few DOM APIs jsdom does not implement.
		if (typeof globalThis.ResizeObserver === "undefined") {
			globalThis.ResizeObserver = class {
				observe(): void {}
				unobserve(): void {}
				disconnect(): void {}
			} as unknown as typeof ResizeObserver;
		}
		Element.prototype.scrollIntoView ??= () => {};
		Element.prototype.hasPointerCapture ??= () => false;
		Element.prototype.setPointerCapture ??= () => {};
		Element.prototype.releasePointerCapture ??= () => {};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				status: 200,
				json: async () => ({}),
				text: async () => "{}",
			})),
		);

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function render(props: Props): Promise<void> {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskEditorDialog {...props} />
				</TooltipProvider>,
			);
		});
	}

	it.each([true, false])("本机新建 Codex 由探测决定默认通道，支持跟随项目默认（可用 %s）", async (available) => {
		vi.stubGlobal("location", new URL("http://localhost:3484/"));
		const probe = vi
			.spyOn(runtimeConfigQueries, "fetchCodexChatAvailability")
			.mockResolvedValue(available ? null : "未安装所需的 Codex CLI");
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const props = makeProps({
			defaultAgentId: "codex",
			onUsesNativeChatChange: vi.fn(),
			prompt: "测试默认通道",
			onCreate: vi.fn(() => "local"),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		expect(probe).toHaveBeenCalledWith("project-1");
		const radios = document.querySelectorAll<HTMLInputElement>('input[name^="codex-transport-"]');
		expect(radios[1]?.checked).toBe(available);
		expect(radios[0]?.checked).toBe(!available);
		expect(props.onUsesNativeChatChange).not.toHaveBeenCalled();
		await act(async () => findButtonByText("创建任务")?.click());
		expect(props.onCreate).toHaveBeenCalledWith(expect.objectContaining({ usesNativeChat: available }));
	});

	it.each(["claude", "antigravity"] as const)(
		"本机 %s 能力独立探测，按已验收范围预选并允许手动更换",
		async (agentId) => {
			vi.stubGlobal("location", new URL("http://localhost:3484/"));
			const probe = vi.spyOn(runtimeConfigQueries, "fetchNativeChatAvailability").mockResolvedValue(null);
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const onChange = vi.fn();
			await render(makeProps({ defaultAgentId: agentId, onUsesNativeChatChange: onChange, prompt: "检查手选模式" }));
			await act(async () => resolveDraftRead(null));
			expect(probe).toHaveBeenCalledWith("project-1", agentId);
			const radios = document.querySelectorAll<HTMLInputElement>(`input[name^="${agentId}-transport-"]`);
			const auto = agentId === "antigravity";
			expect(radios[0]?.checked).toBe(!auto);
			expect(radios[1]?.checked).toBe(auto);
			expect(radios[1]?.disabled).toBe(false);
			await act(async () => radios[auto ? 0 : 1]?.click());
			expect(onChange).toHaveBeenCalledWith(!auto);
		},
	);
	it.each(["底栏", "会话模式"])("本机探测中可以从%s改用终端，迟到的成功结果不会覆盖手选", async (entry) => {
		vi.stubGlobal("location", new URL("http://localhost:3484/"));
		let finish!: () => void;
		vi.spyOn(runtimeConfigQueries, "fetchCodexChatAvailability").mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(null);
				}),
		);
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const props = makeProps({ agentId: "codex", prompt: "选择终端", onCreate: vi.fn(() => "local") });
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ControlledCreationRecoveryEditor input={props} />
				</TooltipProvider>,
			),
		);
		await act(async () => resolveDraftRead(null));
		const radios = document.querySelectorAll<HTMLInputElement>('input[name^="codex-transport-"]');
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
		const switchButton = findButtonByText("改用终端");
		expect(switchButton?.parentElement?.textContent).toContain("正在检查本机 Codex");
		await act(async () => (entry === "底栏" ? switchButton : radios[0])?.click());
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		expect(findButtonByText("改用终端")).toBeUndefined();
		await act(async () => finish());
		expect(radios[0]?.checked).toBe(true);
		await act(async () => findButtonByText("创建任务")?.click());
		expect(props.onCreate).toHaveBeenCalledWith(expect.objectContaining({ usesNativeChat: false }));
	});

	it("本机窄窗只读时默认终端，手选过对话则提示加宽窗口", async () => {
		vi.stubGlobal("location", new URL("http://localhost:3484/"));
		vi.spyOn(mobileViewport, "useIsMobile").mockReturnValue(true);
		const probe = vi.spyOn(runtimeConfigQueries, "fetchCodexChatAvailability").mockResolvedValue(null);
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const props = makeProps({ defaultAgentId: "codex", prompt: "窄窗建卡", onUsesNativeChatChange: vi.fn() });
		await render(props);
		await act(async () => resolveDraftRead(null));
		const options = document.querySelectorAll<HTMLInputElement>('input[name^="codex-transport-"]');
		expect(options[0]?.checked).toBe(true);
		expect(options[1]?.disabled).toBe(true);
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		await render({ ...props, usesNativeChat: true });
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
		expect(findButtonByText("改用终端")?.parentElement?.textContent).toContain("加宽窗口");
		expect(probe).not.toHaveBeenCalled();
	});

	it.each([undefined, true, false])("归属分析换项目后按目标目录和手选通道提交（%s）", async (choice) => {
		vi.stubGlobal("location", new URL("http://localhost:3484/"));
		vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockRejectedValue(new Error("分支暂不可读"));
		const probe = vi
			.spyOn(runtimeConfigQueries, "fetchCodexChatAvailability")
			.mockImplementation(async (id) => (id === "project-1" ? null : "该项目的 Codex 不可用"));
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		vi.mocked(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).mockResolvedValueOnce({
			workspaceId: "project-2",
			baseRef: "main",
		});
		const props = makeProps({
			defaultAgentId: "codex",
			usesNativeChat: choice,
			onUsesNativeChatChange: vi.fn(),
			prompt: "改投其他项目",
			onCreate: vi.fn(() => "new01"),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () =>
			document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动分析项目归属"]')?.click(),
		);
		await act(async () => findButtonByText("创建任务")?.click());
		if (choice !== false) expect(probe).toHaveBeenCalledWith("project-2");
		if (choice) {
			expect(props.onCreate).not.toHaveBeenCalled();
			expect(findButtonByText("改用终端")?.parentElement?.textContent).toContain("该项目的 Codex 不可用");
		} else {
			expect(props.onCreate).toHaveBeenCalledWith(
				expect.objectContaining({ targetWorkspaceIdOverride: "project-2", usesNativeChat: false }),
			);
		}
	});

	it.each(["claude", "codex"])("剩余批量任务仅为原 Codex 草稿恢复终端选择（%s）", async (agentId) => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		sessionStorage.setItem("reference-relation-modeling-browser-tab-identity", "batch-tab");
		vi.spyOn(runtimeConfigQueries, "fetchCodexChatAvailability").mockResolvedValue(null);
		const key = `${creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1")}:remaining-batch-prompts`;
		localStorage.setItem(key, JSON.stringify({ agentId, prompts: ["待建立的任务"] }));
		const props = makeProps({ defaultAgentId: "codex", onAgentIdChange: vi.fn(), onUsesNativeChatChange: vi.fn() });
		await render(props);
		await act(async () => resolveDraftRead(null));
		expect(props.onAgentIdChange).toHaveBeenCalledWith(agentId);
		if (agentId === "codex") expect(props.onUsesNativeChatChange).toHaveBeenCalledWith(false);
		else expect(props.onUsesNativeChatChange).not.toHaveBeenCalled();
	});

	it.each([undefined, false, true])("批量首项改投后刷新，剩余项沿用原项目和通道偏好（%s）", async (choice) => {
		vi.stubGlobal("location", new URL("http://localhost:3484/"));
		vi.spyOn(runtimeConfigQueries, "fetchCodexChatAvailability").mockImplementation(async (id) =>
			id === "project-1" || choice ? null : "目标目录的 Codex 不可用",
		);
		const { resolveDraftRead, readDraft } = prepareDeferredRelationDraftRead();
		vi.mocked(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).mockResolvedValueOnce({
			workspaceId: "project-2",
			baseRef: "other",
		});
		vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
			new Error("第一项待确认"),
		);
		const props = makeProps({
			defaultAgentId: "codex",
			usesNativeChat: choice,
			onUsesNativeChatChange: vi.fn(),
			prompt: "- 第一项\n- 第二项",
			onCreate: vi.fn(() => "new01"),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("Split into 2 tasks")?.click());
		await act(async () =>
			document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动分析项目归属"]')?.click(),
		);
		await act(async () => findButtonByText("Create 2 tasks")?.click());
		const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		const pending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key);
		if (!pending) throw new Error("缺少首项请求");
		expect(pending.workspaceId).toBe("project-2");
		expect(pending.request.newTaskCard.initialSessionTransport).toBe(
			choice ? "codex_app_server_subprocess" : undefined,
		);
		const batch = { workspaceId: "project-1", baseRef: "main", nativeChatPreference: choice ?? null };
		expect(pending.codexBatchSettings).toEqual(batch);
		const readRemaining = () => JSON.parse(localStorage.getItem(`${key}:remaining-batch-prompts`) ?? "null");
		expect(readRemaining()).toMatchObject({ codexBatchSettings: batch });
		readDraft.mockResolvedValue(null);
		vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockResolvedValue(
			creationStatus(pending.request, pending.workspaceId),
		);
		// 第一次刷新确认改投请求，第二次刷新只从剩余批量缓存恢复。
		for (let reload = 0; reload < 2; reload++) {
			await act(async () => root.unmount());
			root = createRoot(container);
			const reloaded = makeProps({ defaultAgentId: "codex" });
			await act(async () =>
				root.render(
					<TooltipProvider>
						<ControlledCreationRecoveryEditor input={reloaded} />
					</TooltipProvider>,
				),
			);
			expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key)).toBeNull();
			expect(readRemaining()).toMatchObject({ prompts: ["第二项"], codexBatchSettings: batch });
			const options = document.querySelectorAll<HTMLInputElement>('input[name^="codex-transport-"]');
			expect(options[1]?.checked).toBe(choice !== false);
		}
	});

	it("远程浏览器禁用本机 Codex 对话并说明原因，终端仍可选择", async () => {
		vi.stubGlobal("location", new URL("https://agent.tailnet.ts.net/"));
		const onUsesNativeChatChange = vi.fn();
		await render(makeProps({ agentId: "codex", usesNativeChat: true, onUsesNativeChatChange }));
		const options = document.querySelectorAll<HTMLInputElement>('input[name^="codex-transport-"]');
		expect(options[1]?.disabled).toBe(true);
		expect(document.body.textContent).toContain("对话仅限运行 Codex 的本机桌面");
		expect(options[0]?.disabled).toBe(false);
		await act(async () => options[0]?.click());
		expect(onUsesNativeChatChange).toHaveBeenCalledWith(false);
	});

	it.each(["fork_existing_session", "resume_existing_session"] as const)(
		"编辑时切换 Agent 先确认模型、推理档和 %s，取消不改草稿",
		async (mode) => {
			const sourceSessionId = "11111111-2222-4333-8444-555555555555";
			const onAgentIdChange = vi.fn();
			const onTerminalAgentModelOverrideSettingsChange = vi.fn();
			const onCodexReasoningEffortOverrideChange = vi.fn();
			const onTaskAgentSessionInitializationChange = vi.fn();
			const props = makeProps({
				taskEditorMode: "edit",
				editingTaskId: "abcde",
				agentId: "codex",
				defaultAgentId: "codex",
				onAgentIdChange,
				terminalAgentModelOverrideSettings: { agentId: "codex", modelId: "chosen-model" },
				onTerminalAgentModelOverrideSettingsChange,
				codexReasoningEffortOverride: "high",
				onCodexReasoningEffortOverrideChange,
				taskAgentSessionInitialization: { sourceAgentId: "codex", sourceSessionId, sourceSessionReuseMode: mode },
				onTaskAgentSessionInitializationChange,
			});
			await render(props);
			const click = async (label: string) => act(async () => findButtonByText(label)!.click());
			await render({ ...props, agentId: undefined, defaultAgentId: "claude", onCreateAndStart: vi.fn(() => null) });
			expect(findButtonByText("保存并启动")?.disabled).toBe(true);
			await click("核对不兼容设置");
			await click("取消");
			expect(onTaskAgentSessionInitializationChange).not.toHaveBeenCalled();
			await render(props);
			await click("跟随默认 · Codex");
			expect(onAgentIdChange).toHaveBeenCalledWith(undefined);
			onAgentIdChange.mockClear();
			await click("固定 · Claude");
			const confirmation = document.querySelector('[role="alertdialog"]');
			for (const value of [
				"chosen-model",
				"high",
				sourceSessionId,
				mode === "fork_existing_session" ? "Fork" : "Resume",
			])
				expect(confirmation?.textContent).toContain(value);
			await click("取消");
			for (const change of [
				onAgentIdChange,
				onTerminalAgentModelOverrideSettingsChange,
				onCodexReasoningEffortOverrideChange,
				onTaskAgentSessionInitializationChange,
			])
				expect(change).not.toHaveBeenCalled();
			await click("固定 · Claude");
			await click("清除并切换");
			expect(onAgentIdChange).toHaveBeenCalledWith("claude");
			expect(onTerminalAgentModelOverrideSettingsChange).toHaveBeenCalledWith(undefined, {
				rememberSelectionForFutureCreateTasks: false,
			});
			expect(onCodexReasoningEffortOverrideChange).toHaveBeenCalledWith(undefined);
			expect(onTaskAgentSessionInitializationChange).toHaveBeenCalledWith(undefined);
			await render({
				...props,
				agentId: "claude",
				editingTaskSnapshot: {
					id: "abcde",
					title: "独立卡",
					prompt: "",
					baseRef: "main",
					createdAt: 1,
					updatedAt: 1,
					startInPlanMode: false,
					taskAgentSessionInitialization: props.taskAgentSessionInitialization,
					independentTaskCreationProvenance: {
						creationRequestId: sourceSessionId,
						sourceWorkspaceId: "workspace",
						sourceTaskId: "source",
						sourceTaskConversationSessionId: "source",
						sourceNativeSessionId: sourceSessionId,
						sourceContextCapturedAt: 1,
						contextInheritance: "fork_source_conversation",
						worktreeSource: "local_main_after_source_task_landed",
						contextArtifactDirectory: "/isolated",
					},
				},
				terminalAgentModelOverrideSettings: undefined,
				codexReasoningEffortOverride: undefined,
				taskAgentSessionInitialization: undefined,
			});
			expect(document.body.textContent).toContain("请填写任务正文");
			expect(findButtonByText("保存更改")?.disabled).toBe(true);
		},
	);

	it("远端默认未知不清配置，已证实冲突才提示，撤权和断连禁止保存与启动", async () => {
		const workspaceId = "bbbbbbbbbbbb~proj";
		const props = makeProps({
			workspaceId,
			taskEditorMode: "edit",
			editingTaskId: "abcde",
			prompt: "试验",
			defaultAgentId: "codex",
			terminalAgentModelOverrideSettings: { agentId: "codex", modelId: "chosen-model" },
			codexReasoningEffortOverride: "high",
			taskAgentSessionInitialization: {
				sourceAgentId: "codex",
				sourceSessionId: "11111111-2222-4333-8444-555555555555",
				sourceSessionReuseMode: "fork_existing_session",
			},
			onTerminalAgentModelOverrideSettingsChange: vi.fn(),
			onCodexReasoningEffortOverrideChange: vi.fn(),
			onTaskAgentSessionInitializationChange: vi.fn(),
			onAgentIdChange: vi.fn(),
			onCreateAndStart: vi.fn(() => null),
		});
		const show = async (status: "unknown" | "online" | "read" | "offline", agentId?: RuntimeAgentId) => {
			const project: RuntimeProjectSummary = {
				id: workspaceId,
				name: "project",
				path: "/some/project",
				taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
				inProgressTaskDetails: [],
				crossProjectTaskSwitcherEntries: [],
				availability: { status: "available" },
				owningPeerKanbanInstance: {
					persistentKanbanInstanceId: "bbbbbbbbbbbb",
					displayName: "WSA",
					reachabilityStatus: status === "offline" ? "unreachable" : "reachable",
					lastSuccessfulReadAtEpochMs: 1,
					grantedPermissionLevel: status === "read" ? "read" : "operate",
					acceptsNewTasksFromPeerInstances: false,
					peerProtocolVersionCompatible: true,
					defaultAgentId: status === "unknown" ? null : "claude",
					installedAgentIds: ["claude"],
				},
			};
			await act(async () =>
				root.render(
					<TooltipProvider>
						<TaskCreationTargetLiveAvailabilityProvider projects={[project]}>
							<TaskEditorDialog {...props} agentId={agentId} />
						</TaskCreationTargetLiveAvailabilityProvider>
					</TooltipProvider>,
				),
			);
		};
		const summary = () => document.querySelector('[data-testid="task-agent-picker-selected-summary"]')?.textContent;
		await show("unknown", "codex");
		await act(async () => findButtonByText("跟随默认 · 未知")!.click());
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(props.onAgentIdChange).toHaveBeenCalledWith(undefined);
		await show("unknown");
		expect(summary()).toBe("跟随默认 · 未知");
		expect(findButtonByText("核对不兼容设置")).toBeUndefined();
		await show("online");
		expect(summary()).toBe("跟随默认 · Claude");
		expect(findButtonByText("核对不兼容设置")).toBeDefined();
		await show("online", "codex");
		await act(async () => findButtonByText("跟随默认 · Claude")!.click());
		expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("chosen-model");
		// 确认过程中所属设备撤回默认值，不能继续使用上一次的清除确认。
		await show("unknown", "codex");
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		await show("online", "codex");
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(props.onAgentIdChange).toHaveBeenCalledTimes(1);
		expect(props.onTerminalAgentModelOverrideSettingsChange).not.toHaveBeenCalled();
		expect(props.onCodexReasoningEffortOverrideChange).not.toHaveBeenCalled();
		expect(props.onTaskAgentSessionInitializationChange).not.toHaveBeenCalled();
		expect(summary()).toBe("固定 · Codex");
		expect(document.body.textContent).toContain("未检测到");
		for (const blocked of ["read", "offline"] as const) {
			await show(blocked);
			expect(summary()).toBeUndefined();
			expect(findButtonByText("保存更改")?.disabled).toBe(true);
			expect(findButtonByText("保存并启动")).toBeUndefined();
		}
	});

	it.each(["create", "edit"] as const)(
		"%s 从读取附件起禁用所有提交入口，完成后提交最新正文",
		async (taskEditorMode) => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			let finishUpload!: (value: { fileName: string; filePath: string }) => void;
			const upload = vi.spyOn(agentPromptFileAttachmentQueries, "save").mockReturnValue(
				new Promise((resolve) => {
					finishUpload = resolve;
				}),
			);
			const props = makeProps({
				taskEditorMode,
				editingTaskId: taskEditorMode === "edit" ? "abcde" : undefined,
				prompt: "原始正文",
				onCreateAndStart: vi.fn(() => null),
				onCreateStartAndOpen: vi.fn(() => null),
			});
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => {
				const input = document.body.querySelector<HTMLInputElement>('input[type="file"]')!;
				Object.defineProperty(input, "files", { configurable: true, value: [new File(["材料"], "notes.txt")] });
				input.dispatchEvent(new Event("change", { bubbles: true }));
			});
			const saveButton = findButtonByText(taskEditorMode === "edit" ? "保存更改" : "创建任务")!;
			expect(saveButton.disabled).toBe(true);
			for (const button of Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))) {
				if (button.textContent?.includes("并启动") || button.getAttribute("aria-label") === "More start options")
					expect(button.disabled).toBe(true);
			}
			await typeIntoPrompt("上传期间最新正文");
			await act(async () => {
				saveButton.click();
				for (const modifiers of [
					{ ctrlKey: true },
					{ metaKey: true, shiftKey: true },
					{ altKey: true, shiftKey: true },
				]) {
					getPromptTextarea().dispatchEvent(
						new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifiers }),
					);
				}
			});
			expect(props.onCreate).not.toHaveBeenCalled();
			expect(props.onCreateAndStart).not.toHaveBeenCalled();
			expect(props.onCreateStartAndOpen).not.toHaveBeenCalled();
			await act(async () => vi.waitFor(() => expect(upload).toHaveBeenCalledOnce()));
			await act(async () => finishUpload({ fileName: "notes.txt", filePath: "/persistent/notes.txt" }));
			expect(saveButton.disabled).toBe(false);
			await act(async () => saveButton.click());
			expect(props.onCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					promptOverride: '上传期间最新正文\n\n附件："notes.txt"\n持久路径："/persistent/notes.txt"',
				}),
			);
		},
	);

	it.each([
		["create", "项目分析", "读取", "选择"],
		["edit", "项目分析", "上传", "拖放"],
		["create", "任务 ID 预取", "上传", "拖放"],
	] as const)(
		"%s 在%s期间新增附件，%s未完成时停止原提交并保留草稿（%s）",
		async (taskEditorMode, waitingStage, attachmentStage, attachmentInputMethod) => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			let finishSubmissionPreparation!: () => void;
			const preparation = new Promise<void>((resolve) => {
				finishSubmissionPreparation = resolve;
			});
			if (waitingStage === "项目分析") {
				vi.mocked(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).mockImplementationOnce(
					async ({ workspaceId, baseRef }) => {
						await preparation;
						return { workspaceId, baseRef };
					},
				);
			} else {
				vi.spyOn(taskIdPrefetch, "ensureOneRuntimeAllocatedTaskIdReadyForTaskEditorSubmission").mockReturnValueOnce(
					preparation,
				);
			}
			let attachmentReader!: FileReader;
			vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
				attachmentReader = this;
			});
			const finishAttachmentRead = () => {
				Object.defineProperty(attachmentReader, "result", { value: "data:text/plain;base64,eA==" });
				attachmentReader.dispatchEvent(new Event("load"));
			};
			let finishUpload!: (value: { fileName: string; filePath: string }) => void;
			const upload = vi.spyOn(agentPromptFileAttachmentQueries, "save").mockReturnValue(
				new Promise((resolve) => {
					finishUpload = resolve;
				}),
			);
			const props = makeProps({
				taskEditorMode,
				editingTaskId: taskEditorMode === "edit" ? "abcde" : undefined,
				prompt: "原始正文",
				onCreate: vi.fn(() => "abcde"),
			});
			await render(props);
			await act(async () => resolveDraftRead(null));
			if (waitingStage === "项目分析")
				await act(async () =>
					document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动分析项目归属"]')?.click(),
				);
			const actionLabel = taskEditorMode === "edit" ? "保存更改" : "创建任务";
			await act(async () => findButtonByText(actionLabel)?.click());
			await act(async () => {
				const files = [new File(["x"], "notes.txt")];
				if (attachmentInputMethod === "拖放") {
					const event = new Event("drop", { bubbles: true, cancelable: true });
					Object.defineProperty(event, "dataTransfer", { value: { files } });
					getPromptTextarea().dispatchEvent(event);
				} else {
					const input = document.body.querySelector<HTMLInputElement>('input[type="file"]')!;
					Object.defineProperty(input, "files", { configurable: true, value: files });
					input.dispatchEvent(new Event("change", { bubbles: true }));
				}
			});
			if (attachmentStage === "上传") await act(async () => finishAttachmentRead());
			await act(async () => finishSubmissionPreparation());
			expect(props.onCreate).not.toHaveBeenCalled();
			expect(creationQueries.submitTaskEditorCreation).not.toHaveBeenCalled();
			expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
			expect(getPromptTextarea().value).toBe("原始正文");
			expect(findButtonByText(actionLabel)?.disabled).toBe(true);
			await typeIntoPrompt("上传期间最新正文");
			if (attachmentStage === "读取") await act(async () => finishAttachmentRead());
			expect(upload).toHaveBeenCalledOnce();
			await act(async () => finishUpload({ fileName: "notes.txt", filePath: "/persistent/notes.txt" }));
			expect(findButtonByText(actionLabel)?.disabled).toBe(false);
			await act(async () => findButtonByText(actionLabel)?.click());
			expect(props.onCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					promptOverride: '上传期间最新正文\n\n附件："notes.txt"\n持久路径："/persistent/notes.txt"',
				}),
			);
		},
	);

	it.each(["create", "edit"] as const)("%s 已进入保存时不接受拖放附件", async (taskEditorMode) => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		let finishPersistence!: () => void;
		const persistence = new Promise<void>((resolve) => {
			finishPersistence = resolve;
		});
		vi.mocked(creationQueries.submitTaskEditorCreation).mockImplementation(async (workspaceId, request) => {
			await persistence;
			return creationStatus(request, workspaceId);
		});
		const attachmentRead = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(() => {});
		const upload = vi.spyOn(agentPromptFileAttachmentQueries, "save");
		const props = makeProps({
			taskEditorMode,
			editingTaskId: taskEditorMode === "edit" ? "abcde" : undefined,
			prompt: "已冻结的正文",
			onCreate: vi.fn((options) => {
				options?.onTaskPersistenceRequested?.(persistence.then(() => true));
				return "abcde";
			}),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText(taskEditorMode === "edit" ? "保存更改" : "创建任务")?.click());
		expect(props.onCreate).toHaveBeenCalledOnce();
		expect(getPromptTextarea().closest("fieldset")?.disabled).toBe(true);
		await act(async () => {
			const event = new Event("drop", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["x"], "late-notes.txt")] } });
			getPromptTextarea().dispatchEvent(event);
		});
		await act(async () => finishPersistence());
		expect(attachmentRead).not.toHaveBeenCalled();
		expect(upload).not.toHaveBeenCalled();
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
	});

	it.each(["关闭后重开", "切换编辑任务"])("%s 不接受上一张草稿的迟到附件", async (transition) => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		let finishUpload!: (value: { fileName: string; filePath: string }) => void;
		const upload = vi.spyOn(agentPromptFileAttachmentQueries, "save").mockReturnValue(
			new Promise((resolve) => {
				finishUpload = resolve;
			}),
		);
		const props = makeProps({ taskEditorMode: "edit", editingTaskId: "abcde", prompt: "旧正文" });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => {
			const input = document.body.querySelector<HTMLInputElement>('input[type="file"]')!;
			Object.defineProperty(input, "files", { configurable: true, value: [new File(["材料"], "late.txt")] });
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => vi.waitFor(() => expect(upload).toHaveBeenCalledOnce()));
		if (transition === "关闭后重开") await render({ ...props, open: false });
		await render({ ...props, editingTaskId: transition === "关闭后重开" ? "abcde" : "bcdef", prompt: "新草稿正文" });
		await act(async () => finishUpload({ fileName: "late.txt", filePath: "/persistent/late.txt" }));
		expect(getPromptTextarea().value).toBe("新草稿正文");
		expect(findButtonByText("保存更改")?.disabled).toBe(false);
		expect(document.body.textContent).not.toContain("附件正在保存");
	});

	it.each([
		["create", "创建任务"],
		["create", "创建并启动"],
		["edit", "保存更改"],
		["edit", "保存并启动"],
	] as const)("默认关闭时 %s 的 %s 沿用项目与分支且不接受分析缓存", async (taskEditorMode, actionLabel) => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		mockSuccessfulTaskStart();
		const props = makeProps({
			taskEditorMode,
			editingTaskId: taskEditorMode === "edit" ? "abcde" : undefined,
			prompt: "关闭自动分析后提交任务",
			onCreate: vi.fn((options) => {
				options?.onTaskPersistenceRequested?.(Promise.resolve(true));
				return "abcde";
			}),
			onCreateAndStart: vi.fn(() => null),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		expect(
			document.querySelector('[role="switch"][aria-label="自动分析项目归属"]')?.getAttribute("aria-checked"),
		).toBe("false");
		await act(async () => findButtonByText(actionLabel)?.click());
		expect(props.onCreate).toHaveBeenCalledWith(
			expect.objectContaining({ targetWorkspaceIdOverride: "project-1", baseRefOverride: "main" }),
		);
		expect(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).not.toHaveBeenCalled();
		expect(taskProjectAssignmentPreflight.rememberTaskProjectAssignmentAnalysisAccepted).not.toHaveBeenCalled();
	});

	it("默认关闭仍能手动分析，开关跨项目与编辑模式共享", async () => {
		vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
		vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
		const props = makeProps({ prompt: "手动分析" });
		await render(props);
		await act(async () => findButtonByText("分析项目归属")?.click());
		expect(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).toHaveBeenCalledTimes(1);
		expect(props.onCreate).not.toHaveBeenCalled();
		await act(async () =>
			document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动分析项目归属"]')?.click(),
		);
		await render(makeProps({ taskEditorMode: "edit", editingTaskId: "bcdef", workspaceId: "project-2" }));
		expect(
			document.querySelector('[role="switch"][aria-label="自动分析项目归属"]')?.getAttribute("aria-checked"),
		).toBe("true");
	});

	it("开启后提交分析，分析开始后关闭开关仍完成本轮提交", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		let completeAnalysis!: (result: { workspaceId: string; baseRef: string }) => void;
		vi.mocked(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).mockReturnValueOnce(
			new Promise((resolve) => {
				completeAnalysis = resolve;
			}),
		);
		const props = makeProps({ prompt: "需要分析的任务", onCreate: vi.fn(() => "abcde") });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () =>
			document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动分析项目归属"]')?.click(),
		);
		await act(async () => findButtonByText("创建任务")?.click());
		expect(Array.from(document.querySelectorAll('[role="status"]')).map((status) => status.textContent)).toContain(
			"正在分析项目归属…",
		);
		await act(async () =>
			document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动分析项目归属"]')?.click(),
		);
		await act(async () => completeAnalysis({ workspaceId: "project-1", baseRef: "main" }));
		expect(props.onCreate).toHaveBeenCalledTimes(1);
		expect(taskProjectAssignmentPreflight.rememberTaskProjectAssignmentAnalysisAccepted).toHaveBeenCalledTimes(1);
		expect(
			document.querySelector('[role="switch"][aria-label="自动分析项目归属"]')?.getAttribute("aria-checked"),
		).toBe("false");
	});

	it("项目摘要位于单条和批量任务正文之前，初始焦点仍在原输入框", async () => {
		vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
		vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
		await render(
			makeProps({
				prompt: "- 第一项任务\n- 第二项任务",
				taskCreationTargetProjectField: {
					taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
					selectedTargetWorkspaceId: "project-1",
					selectableProjects: [{ workspaceId: "project-1", projectName: "cline-kanban" }],
					onSelectTargetWorkspaceId: vi.fn(),
				},
			}),
		);
		const projectField = document.querySelector('[data-testid="task-creation-target-project-field"]');
		const taskInput = document.querySelector('textarea[aria-label="任务正文"]');
		expect(projectField).not.toBeNull();
		expect(taskInput).not.toBeNull();
		expect(
			Boolean((projectField?.compareDocumentPosition(taskInput as Node) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING),
		).toBe(true);
		expect(projectField?.contains(document.activeElement)).toBe(false);
		const splitButton = Array.from(document.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Split into 2 tasks"),
		);
		expect(splitButton).toBeDefined();
		await act(async () => {
			splitButton?.click();
		});
		const batchInput = document.querySelector('input[placeholder="Describe the task..."]');
		expect(batchInput).not.toBeNull();
		expect(
			(projectField?.compareDocumentPosition(batchInput as Node) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("closes immediately via the X button when the form has no edits", async () => {
		const onOpenChange = vi.fn();
		await render(makeProps({ onOpenChange, prompt: "" }));

		await act(async () => {
			findCloseButton()?.click();
		});

		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(findButtonByText("放弃更改")).toBeUndefined();
	});

	it("asks for confirmation via the X button when the form has edits, and does not close until confirmed", async () => {
		const onOpenChange = vi.fn();
		// 打开时基线为空 prompt；随后受控地填入内容，模拟用户输入。
		await render(makeProps({ onOpenChange, prompt: "" }));
		await render(makeProps({ onOpenChange, prompt: "Fix the bug" }));

		await act(async () => {
			findCloseButton()?.click();
		});

		// 有编辑 → 弹确认，不直接关闭
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(findButtonByText("放弃更改")).toBeDefined();
		expect(findButtonByText("继续编辑")).toBeDefined();

		await act(async () => {
			findButtonByText("放弃更改")?.click();
		});

		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("keeps the dialog open when the user chooses to keep editing", async () => {
		const onOpenChange = vi.fn();
		await render(makeProps({ onOpenChange, prompt: "" }));
		await render(makeProps({ onOpenChange, prompt: "Fix the bug" }));

		await act(async () => {
			findCloseButton()?.click();
		});
		expect(findButtonByText("放弃更改")).toBeDefined();

		await act(async () => {
			findButtonByText("继续编辑")?.click();
		});

		expect(onOpenChange).not.toHaveBeenCalled();
		expect(findButtonByText("放弃更改")).toBeUndefined();
	});

	it("编辑模式在显式关闭时也检查未保存更改", async () => {
		const onOpenChange = vi.fn();
		await render(makeProps({ onOpenChange, taskEditorMode: "edit", editingTaskId: "task-1", prompt: "旧内容" }));
		await render(makeProps({ onOpenChange, taskEditorMode: "edit", editingTaskId: "task-1", prompt: "新内容" }));
		await act(async () => {
			findCloseButton()?.click();
		});
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(findButtonByText("放弃更改")).toBeDefined();
	});

	it("warns that plan-mode start swallows the permission tier on single-axis harnesses", async () => {
		await render(makeProps({ defaultAgentId: "droid", startInPlanMode: true }));
		expect(hasPlanModeOverridesPermissionTierNotice()).toBe(true);
	});

	// 这两条钉住「组字期间整体让开」在 document 级热键上也成立。输入框各自的局部守卫拦不住它们：
	// 守卫早退时不再 preventDefault，而这两条热键只看 defaultPrevented，于是组字中的组合键会穿透过来
	// 把任务真的建出来 / 启动掉——用户当时只是在敲拼音。
	async function dispatchDocumentKeyDown(init: KeyboardEventInit): Promise<void> {
		await act(async () => {
			getPromptTextarea().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
		});
	}

	function prepareDeferredRelationDraftRead() {
		let resolveDraftRead!: (draft: ReferenceRelationModelingEditorDraft | null) => void;
		const pendingDraftRead = new Promise<ReferenceRelationModelingEditorDraft | null>((resolve) => {
			resolveDraftRead = resolve;
		});
		const readDraft = vi
			.spyOn(relationModelingQueries, "readRelationModelingEditorDraft")
			.mockReturnValue(pendingDraftRead);
		vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
		vi.spyOn(relationModelingQueries, "readRelationModelingPreview").mockResolvedValue({
			rootWorkUnitKey: "pending-task-creation",
			workUnits: [],
			relations: [],
			truncated: false,
			projectedThroughGlobalCommittedEventSequence: 0,
		});
		const applyChanges = vi
			.spyOn(relationModelingQueries, "applyReferenceRelationModelingChangesFromExplicitUserGesture")
			.mockResolvedValue({ modelingSubmissionId: "restored-submission", alreadyApplied: false });
		return { readDraft, resolveDraftRead, applyChanges };
	}

	it.each(["未返回", "失败"])("模型探测%s时，本机只需等待关系草稿就绪即可创建", async (state) => {
		const models = vi.spyOn(runtimeConfigQueries, "fetchTerminalAgentModelSelectionOptions");
		if (state === "失败") models.mockRejectedValue(new Error("offline"));
		else models.mockReturnValue(new Promise(() => {}));
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		await render(makeProps({ prompt: "本机建卡", onCreate: vi.fn(() => "new01") }));
		expect(models).toHaveBeenCalled();
		expect(document.body.textContent).toContain("正在恢复任务关系草稿");
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
		await act(async () => resolveDraftRead(null));
		expect(document.body.textContent).not.toContain("正在恢复任务关系草稿");
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		await act(async () => findButtonByText("创建任务")?.click());
		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledTimes(1);
	});

	function restoredCreationDraft(workspaceId: string): ReferenceRelationModelingEditorDraft {
		return {
			createdTaskId: `already-created-${workspaceId}`,
			createdTaskCardSnapshot: null,
			modelingSubmissionId: `restored-submission-${workspaceId}`,
			creationPrompt: `恢复 ${workspaceId} 的创建需求`,
			creationTitle: `恢复 ${workspaceId} 的任务名称`,
			relationRevocations: [],
			referenceRelationDrafts: [
				{
					draftId: `restored-relation-${workspaceId}`,
					replacesRelationId: null,
					expectedAssertedRelationStateVersion: null,
					counterpartWorkUnit: {
						workUnitType: "kanban_board_card",
						workspaceId,
						taskId: "counterpart",
						taskIncarnationCreatedAtEpochMs: 1,
					},
					relationKind: "reference_is_generally_related_with",
					currentTaskIsStatementSubject: true,
					relationAssertionRationaleOneSentence: "恢复尚未提交的关系",
					relationAssertionEvidencePointers: [],
					assertedRelationKindSpecificAttributes: {},
				},
			],
		};
	}

	it("旧创建草稿的身份不能把后来填写的任务 B 写回任务 A", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const props = makeProps({ prompt: "任务 B 的新正文", onCreate: vi.fn(() => "new02") });
		await render(props);
		await act(async () => resolveDraftRead(restoredCreationDraft("project-1")));
		await typeIntoPrompt("任务 B 的新正文");
		await act(async () => findButtonByText("创建任务")?.click());
		expect(taskCardActionQueries.updateTaskCardFieldValuesInWorkspace).not.toHaveBeenCalled();
		expect(props.onCreate).toHaveBeenCalled();
	});

	function followUpSeed(workspaceId = "project-1") {
		return {
			initializationId: "pdv-follow-up-1",
			workspaceId,
			title: "[FIX]核查部署后问题",
			prompt: "核查选中的核对项",
			referenceRelationDrafts: restoredCreationDraft(workspaceId).referenceRelationDrafts,
		};
	}

	function mockSuccessfulTaskStart() {
		return vi
			.spyOn(taskCardActionCommands, "startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime")
			.mockImplementation(async ({ taskId }) => ({
				taskCardActionCommandExecutionOutcome: "command_completed_by_runtime",
				response: {
					boardColumnIdOfTaskCardBeforeAction: "backlog",
					taskCardWasMovedIntoInProgressColumnByThisAction: true,
					agentSessionStartOutcome: "agent_session_started",
					agentSessionStartFailureMessage: null,
					ensuredTaskWorktreeWarningMessage: null,
					startedAgentSessionSummary: null,
					taskCardSnapshotAfterAction: {
						taskCard: {
							id: taskId,
							title: "创建任务",
							prompt: "创建内容",
							baseRef: "main",
							startInPlanMode: false,
							createdAt: 41,
							updatedAt: 41,
						},
						boardColumnIdContainingTaskCard: "in_progress",
						taskSessionSummaryLiveInRuntimeProcessMemory: null,
						taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
					},
				},
			}));
	}

	it("已选关系身份解析失败时，创建并启动不会建卡、保存关系或启动会话", async () => {
		const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		const startTask = mockSuccessfulTaskStart();
		vi.spyOn(relationModelingQueries, "resolveRelationModelingCounterpart").mockRejectedValueOnce(
			new Error("身份查询暂不可用"),
		);
		const props = makeProps({
			prompt: "必须关联已选任务",
			onCreate: vi.fn(() => "new03"),
			onCreateAndStart: vi.fn(() => null),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("添加关系")?.click());
		await act(async () => findButtonByText("选择关联任务")?.click());
		expect(document.body.textContent).toContain("身份查询暂不可用");
		await act(async () => findButtonByText("创建并启动")?.click());
		expect(props.onCreate).not.toHaveBeenCalled();
		expect(applyChanges).not.toHaveBeenCalled();
		expect(startTask).not.toHaveBeenCalled();
		expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
	});
	it.each(["没有后续修改", "后来修改正文", "后来新增关系"] as const)(
		"Backlog 关系保存清空草稿后：%s",
		async (laterChange) => {
			const actualHook = relationModelingHooks.useReferenceRelationModelingEditor;
			let controller!: ReturnType<typeof actualHook>;
			vi.spyOn(relationModelingHooks, "useReferenceRelationModelingEditor").mockImplementation((input) => {
				controller = actualHook(input);
				return controller;
			});
			const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
			let completeApply!: () => void;
			applyChanges.mockImplementation(
				() =>
					new Promise((resolve) => {
						completeApply = () => resolve({ modelingSubmissionId: "restored-submission", alreadyApplied: false });
					}),
			);
			let completeClearedDraftPersistence!: () => void;
			vi.mocked(relationModelingQueries.persistRelationModelingEditorDraft).mockImplementation(
				async (_workspace, _scope, draft) => {
					if (draft === null)
						await new Promise<void>((resolve) => {
							completeClearedDraftPersistence = resolve;
						});
					return { saved: true };
				},
			);
			const props = makeProps({
				taskEditorMode: "edit",
				editingTaskId: "bcdef",
				prompt: "原始正文",
				onCreate: vi.fn(() => "bcdef"),
			});
			await render(props);
			const restored = { ...restoredCreationDraft("project-1"), createdTaskId: null };
			await act(async () => resolveDraftRead(restored));
			await act(async () => findButtonByText("保存更改")?.click());
			expect(applyChanges).toHaveBeenCalledOnce();
			await act(async () => completeApply());
			expect(controller.readLatestDraft().referenceRelationDrafts).toEqual([]);
			if (laterChange === "后来修改正文") await typeIntoPrompt("之后输入的正文");
			if (laterChange === "后来新增关系")
				await act(async () => controller.addDraft(restored.referenceRelationDrafts[0]!));
			await act(async () => completeClearedDraftPersistence());
			if (laterChange === "没有后续修改") expect(props.onOpenChange).toHaveBeenCalledWith(false);
			else expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
		},
	);
	it.each(["create", "edit"] as const)("%s 恢复的无效关系详情阻止提交和启动", async (taskEditorMode) => {
		const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		const startTask = mockSuccessfulTaskStart();
		const props = makeProps({
			taskEditorMode,
			editingTaskId: taskEditorMode === "edit" ? "ed150" : null,
			prompt: "保留尚未修正的证据",
			onCreate: vi.fn(() => "new03"),
			onCreateAndStart: vi.fn(() => null),
		});
		await render(props);
		const draft = restoredCreationDraft("project-1");
		const { selectedCounterpartKanbanBoardCard: _counterpart, ...details } =
			EMPTY_ADD_REFERENCE_RELATION_DIALOG_DRAFT;
		await act(async () =>
			resolveDraftRead({
				...draft,
				createdTaskId: null,
				invalidReferenceRelationDetailsFormsByDraftId: {
					"restored-relation-project-1": {
						...details,
						currentTaskIsStatementSubject: true,
						relationAssertionEvidencePointersOnePerLineText: "x".repeat(1001),
					},
				},
			}),
		);
		expect(document.body.textContent).toContain("1000");
		await act(async () => findButtonByText(taskEditorMode === "create" ? "创建并启动" : "保存并启动")?.click());
		expect(props.onCreate).not.toHaveBeenCalled();
		expect(taskCardActionQueries.updateTaskCardFieldValuesInWorkspace).not.toHaveBeenCalled();
		expect(applyChanges).not.toHaveBeenCalled();
		expect(startTask).not.toHaveBeenCalled();
	});

	it.each(["create", "start"] as const)("批量 %s 在真实关系 hook inactive 且未就绪时仍逐项提交", async (action) => {
		const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		const actualRelationHook = relationModelingHooks.useReferenceRelationModelingEditor;
		let observedInactiveRelationHookWithoutReady = false;
		vi.spyOn(relationModelingHooks, "useReferenceRelationModelingEditor").mockImplementation(
			function useObservedRealRelationModelingEditor(input) {
				const controller = actualRelationHook(input);
				if (input.active === false && !controller.ready) observedInactiveRelationHookWithoutReady = true;
				return controller;
			},
		);
		const startTask = mockSuccessfulTaskStart();
		let nextTaskNumber = 0;
		const onCreate: Props["onCreate"] = vi.fn(() => `b${String(++nextTaskNumber).padStart(4, "0")}`);
		const props = makeProps({
			prompt: "- 第一项任务\n- 第二项任务",
			onCreate,
			onCreateAndStartMultiple: vi.fn(() => []),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("Split into 2 tasks")?.click());
		expect(observedInactiveRelationHookWithoutReady).toBe(true);
		const submitButton = findButtonByText(action === "create" ? "Create 2 tasks" : "Start 2 tasks");
		expect(submitButton).toBeDefined();
		expect(submitButton?.disabled).toBe(false);
		const elapsedGestureClock = vi.spyOn(performance, "now").mockReturnValue(100);
		vi.mocked(creationQueries.submitTaskEditorCreation).mockImplementation(async (workspaceId, request) => {
			elapsedGestureClock.mockReturnValue(2_500);
			return creationStatus(request, workspaceId);
		});
		await act(async () => submitButton?.click());
		expect(onCreate).toHaveBeenCalledTimes(2);
		expect(vi.mocked(onCreate).mock.calls.map(([options]) => options?.promptOverride)).toEqual([
			"第一项任务",
			"第二项任务",
		]);
		expect(applyChanges).not.toHaveBeenCalled();
		expect(startTask).not.toHaveBeenCalled();
		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledTimes(2);
		expect(
			vi
				.mocked(creationQueries.submitTaskEditorCreation)
				.mock.calls.map(([, request]) => request.startAgentAfterCreation),
		).toEqual([action === "start", action === "start"]);
		expect(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).not.toHaveBeenCalled();
		expect(taskProjectAssignmentPreflight.rememberTaskProjectAssignmentAnalysisAccepted).not.toHaveBeenCalled();
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
	});

	it("旧草稿身份变化时保留新正文，不向原卡发字段或迁移请求", async () => {
		const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		vi.mocked(creationQueries.recoverLegacyTaskEditorCreationDraft).mockRejectedValue(
			new Error("任务身份已变化，保留原草稿等待核验"),
		);
		const props = makeProps({ prompt: "后来的新正文", onCreate: vi.fn(() => "new05") });
		await render(props);
		await act(async () => resolveDraftRead(restoredCreationDraft("project-1")));
		await act(async () => findButtonByText("创建任务")?.click());
		expect(getPromptTextarea().value).toBe("后来的新正文");
		expect(taskCardActionQueries.updateTaskCardFieldValuesInWorkspace).not.toHaveBeenCalled();
		expect(applyChanges).not.toHaveBeenCalled();
		expect(props.onCreate).not.toHaveBeenCalled();
	});

	it("跨项目保存成功后即关闭，后续关系与启动由冻结提交承接", async () => {
		saveUserInterfacePreferencesSharedAcrossBrowserOrigins({ taskProjectAssignmentAutomaticAnalysisEnabled: true });
		const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		vi.mocked(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).mockResolvedValue({
			workspaceId: "target-project",
			baseRef: "main",
		});
		const props = makeProps({
			prompt: "创建需求",
			workspaceId: "source-project",
			onCreate: vi.fn(() => "new06"),
			onCreateAndStart: vi.fn(() => null),
		});
		await render(props);
		await act(async () =>
			resolveDraftRead({
				...restoredCreationDraft("source-project"),
				createdTaskId: null,
				creationPrompt: "",
				creationTitle: "",
			}),
		);
		await act(async () => findButtonByText("创建并启动")?.click());
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
			"target-project",
			expect.objectContaining({
				newTaskCard: expect.objectContaining({ id: "new06", prompt: "创建需求" }),
				startAgentAfterCreation: true,
				referenceRelationDrafts: restoredCreationDraft("source-project").referenceRelationDrafts,
			}),
		);
		expect(applyChanges).not.toHaveBeenCalled();
		expect(taskCardActionQueries.updateTaskCardFieldValuesInWorkspace).not.toHaveBeenCalled();
	});

	describe("在另一台设备的项目里建卡", () => {
		const REMOTE_PROJECT = "bbbbbbbbbbbb~proj";
		function remoteFields(
			overrides: Partial<NewTaskFieldsForOwningPeerKanbanInstanceCreation> = {},
		): NewTaskFieldsForOwningPeerKanbanInstanceCreation {
			return {
				title: "远端任务",
				taskDescription: "",
				backlogTaskStartReadinessConditionsText: "",
				prompt: "在所属设备上建这张卡",
				baseRef: "main",
				startInPlanMode: true,
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				worktreeMode: "branch",
				fieldsNotTransferableToOwningInstance: [],
				...overrides,
			};
		}
		function remoteProps(fields = remoteFields()) {
			return makeProps({
				prompt: "在所属设备上建这张卡",
				workspaceId: REMOTE_PROJECT,
				onCreate: vi.fn((options) => {
					if (!options?.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation) return null;
					options.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation(fields);
					return TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE;
				}),
				onCreateAndStart: vi.fn(() => null),
				onCreateStartAndOpen: vi.fn(() => null),
			});
		}
		beforeEach(() => {
			localStorage.clear();
		});

		type WorkspaceState = Awaited<ReturnType<typeof workspaceStateQueries.fetchTaskEditorBranchSource>>;
		function workspaceWithBranch(name: string): WorkspaceState {
			return {
				git: { currentBranch: name, defaultBranch: name, branches: [{ name }] },
			};
		}

		async function openHostedCreation(source: string, overrides: Partial<Props> = {}) {
			const props = makeProps({
				workspaceId: source,
				editorSessionWorkspaceId: source,
				prompt: "跨设备新任务",
				agentId: "claude",
				...(source === REMOTE_PROJECT ? { branchRef: "", branchOptions: [] } : {}),
				taskCreationTargetProjectField: {
					taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
					selectedTargetWorkspaceId: source,
					onSelectTargetWorkspaceId: vi.fn(),
					selectableProjects: [
						{
							workspaceId: "local",
							projectName: "项目 · 本机",
							sameRepositoryGroupKey: "repo",
							owningKanbanInstanceDevice: { kind: "local" },
						},
						{
							workspaceId: REMOTE_PROJECT,
							projectName: "项目 · WSA",
							sameRepositoryGroupKey: "repo",
							owningKanbanInstanceDevice: {
								kind: "peer",
								persistentKanbanInstanceId: "bbbbbbbbbbbb",
								displayName: "WSA",
								reachabilityStatus: "reachable",
								lastSuccessfulReadAtEpochMs: 1,
							},
						},
					],
				},
				...overrides,
			});
			await act(async () =>
				root.render(
					<TooltipProvider>
						<NonModalFloatingFormWindowHostProvider>
							<TaskEditorDialog {...props} />
						</NonModalFloatingFormWindowHostProvider>
					</TooltipProvider>,
				),
			);
		}

		it("远端来源浮窗补查空分支，失败可重试，模型仍加载时可按远端分支提交", async () => {
			const models = vi
				.spyOn(runtimeConfigQueries, "fetchTerminalAgentModelSelectionOptions")
				.mockReturnValue(new Promise(() => {}));
			const git = vi
				.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource")
				.mockRejectedValueOnce(new Error("timeout"))
				.mockResolvedValueOnce(workspaceWithBranch("release"));
			const create = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValue({ ok: true, taskId: "rem01", taskIncarnationCreatedAtEpochMs: 77 });
			await openHostedCreation(REMOTE_PROJECT);
			expect(models).toHaveBeenCalledWith(REMOTE_PROJECT, "claude", undefined);
			expect(git).toHaveBeenCalledWith(REMOTE_PROJECT, expect.any(AbortSignal), false);
			expect(document.body.textContent).toContain("基础分支失败");
			expect(findButtonByText("创建任务")?.disabled).toBe(true);
			await dispatchDocumentKeyDown({ key: "Enter", metaKey: true });
			expect(create).not.toHaveBeenCalled();
			await act(async () => findButtonByText("重试")?.click());
			expect(git).toHaveBeenCalledTimes(2);
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
			await act(async () => findButtonByText("创建任务")?.click());
			expect(create).toHaveBeenCalledWith(
				REMOTE_PROJECT,
				expect.objectContaining({
					requested: expect.objectContaining({ baseRef: "release", prompt: "跨设备新任务" }),
				}),
			);
		});

		it.each(["", "stale"])("读取失败可委托所属设备选择分支，重试沿用原键，原分支 %s", async (branchRef) => {
			vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockRejectedValue(new Error("timeout"));
			const create = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockRejectedValueOnce(new Error("连接中断"))
				.mockResolvedValueOnce({ ok: true, taskId: "rem05" });
			await openHostedCreation(REMOTE_PROJECT, { branchRef });
			const toggle = document.querySelector<HTMLInputElement>('[role="alert"] input[type="checkbox"]');
			expect(toggle?.checked).toBe(false);
			expect(findButtonByText("创建任务")?.disabled).toBe(!branchRef);
			await act(async () => toggle?.click());
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
			await act(async () => findButtonByText("创建任务")?.click());
			expect(create).toHaveBeenCalledTimes(1);
			expect(create.mock.calls[0]?.[1].requested).not.toHaveProperty("baseRef");
			await act(async () => findButtonByText("创建任务")?.click());
			expect(create).toHaveBeenCalledTimes(2);
			expect(create.mock.calls[1]?.[1].idempotencyKey).toBe(create.mock.calls[0]?.[1].idempotencyKey);
		});

		it("旧设备未报告默认分支时不自动采用临时分支", async () => {
			const source = workspaceWithBranch("feature");
			source.git.defaultBranch = null;
			source.git.branches.push({ name: "main" });
			vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockResolvedValue({
				...source,
				defaultUnknown: true,
			});
			await openHostedCreation(REMOTE_PROJECT);
			expect(document.body.textContent).toContain("所属设备未报告默认分支");
			expect(findButtonByText("创建任务")?.disabled).toBe(true);
			expect(document.querySelector('[data-task-editor-setting="base_ref"]')?.hasAttribute("hidden")).toBe(false);
		});

		it("已拒绝读取分支时保留重试，不能委托所属设备或沿用旧分支提交", async () => {
			await render({
				...remoteProps(),
				branchLoad: { status: "denied", failureReason: "没有读取权限。", retry: vi.fn() },
			});
			expect(document.body.textContent).toContain("没有读取权限");
			expect(document.body.textContent).not.toContain("请确认分支仍可用");
			expect(document.body.textContent).not.toContain("按所属设备的建卡设置选择分支");
			expect(findButtonByText("重试")).toBeDefined();
			expect(findButtonByText("创建任务")?.disabled).toBe(true);
		});

		it("来源快照未返回时重新核对记忆分支，撤掉过期的删除提示", async () => {
			const state = workspaceWithBranch("main");
			state.git.branches.push({ name: "kept" });
			vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockResolvedValue(state);
			const create = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValue({ ok: true, taskId: "rem04" });
			await openHostedCreation(REMOTE_PROJECT, {
				taskCreateBaseRefRememberedForCurrentProject: "kept",
				rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists: "kept",
			});
			expect(document.body.textContent).not.toContain("that branch no longer exists");
			await act(async () => findButtonByText("创建任务")?.click());
			expect(create).toHaveBeenCalledWith(
				REMOTE_PROJECT,
				expect.objectContaining({
					requested: expect.objectContaining({ baseRef: "kept" }),
				}),
			);
		});

		it("有记忆分支也提示读取失败，可原地重试并回落到实际分支", async () => {
			let finishRetry!: (state: WorkspaceState) => void;
			vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource")
				.mockRejectedValueOnce(new Error("timeout"))
				.mockReturnValueOnce(
					new Promise((resolve) => {
						finishRetry = resolve;
					}),
				);
			const create = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValue({ ok: true, taskId: "rem03" });
			await openHostedCreation(REMOTE_PROJECT, { branchRef: "old" });
			expect(document.body.textContent).toContain("已保留 old");
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
			await act(async () => findButtonByText("重试")?.click());
			expect(findButtonByText("重试")).toBeUndefined();
			expect(document.body.textContent).toContain("当前保留 old，尚未核实");
			await act(async () => finishRetry(workspaceWithBranch("release")));
			expect(document.body.textContent).not.toContain("尚未核实");
			await act(async () => findButtonByText("创建任务")?.click());
			expect(create).toHaveBeenCalledWith(
				REMOTE_PROJECT,
				expect.objectContaining({
					requested: expect.objectContaining({ baseRef: "release" }),
				}),
			);
		});

		it("已有来源分支选项不清空，不把待选择误报为查询失败", async () => {
			const git = vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource");
			saveUserInterfacePreferencesSharedAcrossBrowserOrigins({
				taskEditorSettingPresentationBySettingKey: { base_ref: "hidden" },
			});
			await openHostedCreation(REMOTE_PROJECT, { branchOptions: [{ value: "release", label: "release" }] });
			expect(git).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain("请选择基础分支");
			expect(findButtonByText("重试")).toBeUndefined();
			expect(document.querySelector<HTMLElement>('[data-task-editor-setting="base_ref"]')?.hidden).toBe(false);
		});

		async function selectDevice(index: number) {
			await act(async () =>
				document.querySelectorAll<HTMLButtonElement>('[aria-label="建在哪台设备"] button')[index]!.click(),
			);
		}

		it.each([false, true])("远端浮窗改选本机，等本机关系草稿和分支就绪后可提交，带远端种子 %s", async (withSeed) => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource")
				.mockRejectedValueOnce(new Error("timeout"))
				.mockResolvedValueOnce(workspaceWithBranch("local-branch"));
			await openHostedCreation(REMOTE_PROJECT, {
				taskCreationDraftSeed: withSeed ? followUpSeed(REMOTE_PROJECT) : null,
			});
			await selectDevice(0);
			expect(document.body.textContent).toContain("正在恢复任务关系草稿");
			await act(async () => resolveDraftRead(null));
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
			await act(async () => findButtonByText("创建任务")?.click());
			expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
				"local",
				expect.objectContaining({
					newTaskCard: expect.objectContaining({ baseRef: "local-branch", prompt: "跨设备新任务" }),
					referenceRelationDrafts: [],
				}),
			);
		});

		it("从远端转投本机后刷新，按原 ID 恢复本机请求，另开空白远端窗", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const git = vi
				.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource")
				.mockResolvedValue(workspaceWithBranch("main"));
			const submit = vi.mocked(creationQueries.submitTaskEditorCreation).mockReturnValueOnce(new Promise(() => {}));
			const peer = vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance");
			await openHostedCreation(REMOTE_PROJECT);
			await selectDevice(0);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建任务")?.click());
			const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey(REMOTE_PROJECT);
			const pending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key);
			if (!pending) throw new Error("没有冻结请求");
			expect(pending.workspaceId).toBe("local");
			await act(async () => root.unmount());
			root = createRoot(container);
			submit.mockClear();
			vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockResolvedValue(
				creationStatus(pending.request, "local"),
			);
			git.mockClear();
			await openHostedCreation(REMOTE_PROJECT, { prompt: "" });
			expect(git.mock.calls.filter(([id]) => id === REMOTE_PROJECT)).toHaveLength(1);
			expect(creationQueries.readTaskEditorCreationSubmissionStatus).toHaveBeenCalledWith(
				"local",
				pending.request.submissionId,
			);
			expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key)).toBeNull();
			expect(submit).not.toHaveBeenCalled();
			expect(peer).not.toHaveBeenCalled();
			expect(getPromptTextarea().value).toBe("");
		});

		it("借本机开窗时回到来源项目按本机记忆选择分支", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			saveUserInterfacePreferencesSharedAcrossBrowserOrigins({
				mostRecentlyUsedTaskCreateBaseRefByProjectId: { local: "keep" },
			});
			const local = workspaceWithBranch("local-default");
			local.git.branches.push({ name: "keep" });
			vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockImplementation(async (id) =>
				id === "local" ? local : workspaceWithBranch("peer"),
			);
			await openHostedCreation(REMOTE_PROJECT, {
				editorSessionWorkspaceId: "local",
				branchRef: "peer",
				branchOptions: [{ value: "peer", label: "peer" }],
				repositoryDefaultBranchRef: "peer",
			});
			await selectDevice(0);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建任务")?.click());
			expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
				"local",
				expect.objectContaining({ newTaskCard: expect.objectContaining({ baseRef: "keep" }) }),
			);
		});

		it("切换设备后重试使用当前目标，旧请求迟到不能覆盖新分支", async () => {
			const models = vi
				.spyOn(runtimeConfigQueries, "fetchTerminalAgentModelSelectionOptions")
				.mockReturnValue(new Promise(() => {}));
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			let finishOld!: (state: WorkspaceState) => void;
			const git = vi
				.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource")
				.mockReturnValueOnce(
					new Promise((resolve) => {
						finishOld = resolve;
					}),
				)
				.mockRejectedValueOnce(new Error("timeout"))
				.mockResolvedValueOnce(workspaceWithBranch("remote"));
			const create = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValue({ ok: true, taskId: "rem02", taskIncarnationCreatedAtEpochMs: 78 });
			await openHostedCreation("local");
			await act(async () => resolveDraftRead(null));
			await selectDevice(1);
			expect(document.body.textContent).toContain("正在获取");
			expect(findButtonByText("创建任务")?.disabled).toBe(true);
			await selectDevice(0);
			expect(git.mock.calls[0]?.[1]?.aborted).toBe(true);
			expect(models).toHaveBeenCalledWith(REMOTE_PROJECT, "claude", undefined);
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
			await selectDevice(1);
			expect(document.body.textContent).toContain("基础分支失败");
			await act(async () => findButtonByText("重试")?.click());
			await act(async () => finishOld(workspaceWithBranch("obsolete")));
			expect(git.mock.calls.map(([id]) => id)).toEqual([REMOTE_PROJECT, REMOTE_PROJECT, REMOTE_PROJECT]);
			await act(async () => findButtonByText("创建任务")?.click());
			expect(create).toHaveBeenCalledWith(
				REMOTE_PROJECT,
				expect.objectContaining({
					requested: expect.objectContaining({ baseRef: "remote" }),
				}),
			);
		});

		it("交给所属实例受理：带幂等键与字段，不走本机的建卡提交、项目分析与任务号分配", async () => {
			vi.mocked(taskIdPrefetch.ensureOneRuntimeAllocatedTaskIdReadyForTaskEditorSubmission).mockClear();
			saveUserInterfacePreferencesSharedAcrossBrowserOrigins({
				taskProjectAssignmentAutomaticAnalysisEnabled: true,
			});
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValue({ ok: true, taskId: "rem01", taskIncarnationCreatedAtEpochMs: 77 });
			const props = remoteProps();
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建任务")?.click());
			expect(createOnOwner).toHaveBeenCalledWith(
				REMOTE_PROJECT,
				expect.objectContaining({
					idempotencyKey: expect.stringMatching(/^web-ui-/u),
					requested: expect.objectContaining({
						title: "远端任务",
						prompt: "在所属设备上建这张卡",
						baseRef: "main",
						startInPlanMode: true,
					}),
				}),
			);
			expect(creationQueries.submitTaskEditorCreation).not.toHaveBeenCalled();
			expect(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).not.toHaveBeenCalled();
			expect(taskIdPrefetch.ensureOneRuntimeAllocatedTaskIdReadyForTaskEditorSubmission).not.toHaveBeenCalled();
			expect(props.onOpenChange).toHaveBeenCalledWith(false);
		});

		it("创建并启动：建好后经同一个卡片动作启动所属实例上的那张卡", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance").mockResolvedValue({
				ok: true,
				taskId: "rem02",
				taskIncarnationCreatedAtEpochMs: 78,
			});
			const start = vi
				.spyOn(taskCardActionCommands, "startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime")
				.mockResolvedValue({
					taskCardActionCommandExecutionOutcome: "command_completed_by_runtime",
					response: {
						agentSessionStartOutcome: "agent_session_started",
						taskCardSnapshotAfterAction: { taskCard: { createdAt: 78 } },
					},
				} as unknown as Awaited<
					ReturnType<typeof taskCardActionCommands.startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime>
				>);
			const props = remoteProps();
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建并启动")?.click());
			expect(start).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: REMOTE_PROJECT, taskId: "rem02" }));
			expect(props.onOpenChange).toHaveBeenCalledWith(false);
		});

		it("结果未确认时保留草稿；内容不变再提交沿用同一个幂等键，所属实例只会建一张卡", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockRejectedValueOnce(new Error("这次写操作的结果未确认"))
				.mockResolvedValueOnce({ ok: true, taskId: "rem03", taskIncarnationCreatedAtEpochMs: 79 });
			const props = remoteProps();
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建任务")?.click());
			expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
			expect(document.body.textContent).toContain("结果未确认");
			await act(async () => findButtonByText("创建任务")?.click());
			expect(createOnOwner).toHaveBeenCalledTimes(2);
			const [firstKey, secondKey] = createOnOwner.mock.calls.map(([, request]) => request.idempotencyKey);
			expect(secondKey).toBe(firstKey);
			expect(props.onOpenChange).toHaveBeenCalledWith(false);
		});

		it("并存创建窗口提交相同远端内容，各自重试仅复用本窗口的幂等键", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			resolveDraftRead(null);
			const create = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockRejectedValue(new Error("结果未确认"));
			for (const id of ["", "second", "", "second"]) {
				const props = remoteProps();
				await render({ ...props, taskCreationSession: { id } });
				await act(async () => findButtonByText("创建任务")?.click());
				await render({ ...props, open: false });
			}
			const keys = create.mock.calls.map(([, request]) => request.idempotencyKey);
			expect(keys).toHaveLength(4);
			expect(keys[0]).not.toEqual(keys[1]);
			expect(keys.slice(2)).toEqual(keys.slice(0, 2));
			releasePeerCreationKeys(JSON.stringify([null, "second"]));
			const props = remoteProps();
			await render({
				...props,
				taskCreationSession: { id: "different", workspaceId: "another-source" },
			});
			await act(async () => findButtonByText("创建任务")?.click());
			expect(create.mock.calls[4]?.[1].idempotencyKey).toBe(keys[1]);
		});

		it("所属实例收不下的设置明确拒绝，不发请求", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance");
			const props = remoteProps(remoteFields({ fieldsNotTransferableToOwningInstance: ["图片"] }));
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建任务")?.click());
			expect(createOnOwner).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain("这些设置所属设备收不下");
			expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
		});

		function startResult(agentSessionStartOutcome: string, extra: Record<string, unknown> = {}) {
			return {
				taskCardActionCommandExecutionOutcome: "command_completed_by_runtime",
				response: {
					agentSessionStartOutcome,
					taskCardSnapshotAfterAction: { taskCard: { createdAt: 80 } },
					...extra,
				},
			} as unknown as Awaited<
				ReturnType<typeof taskCardActionCommands.startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime>
			>;
		}
		function remotePropsWithPerCardPrompts() {
			const props = remoteProps();
			props.onCreate = vi.fn((options) => {
				if (!options?.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation) return null;
				options.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation(
					remoteFields({ prompt: options.promptOverride ?? "?" }),
				);
				return TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE;
			});
			return props;
		}

		it("创建并启动：卡建好但启动失败时编辑器照常收尾，不留可再次提交的表单；启动带上刚建好的卡的创建时间", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValue({ ok: true, taskId: "rem04", taskIncarnationCreatedAtEpochMs: 80 });
			const start = vi
				.spyOn(taskCardActionCommands, "startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime")
				.mockResolvedValue(
					startResult("agent_session_start_failed", {
						agentSessionStartFailureMessage: "claude: command not found",
					}),
				);
			const props = remoteProps();
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建并启动")?.click());
			expect(createOnOwner).toHaveBeenCalledTimes(1);
			expect(start).toHaveBeenCalledWith(
				expect.objectContaining({ taskId: "rem04", expectedTaskIncarnationCreatedAtEpochMs: 80 }),
			);
			expect(props.onOpenChange).toHaveBeenCalledWith(false);
		});

		it("批量：前一张建好、后一张结果未确认，重试时后一张沿用原来的幂等键", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValueOnce({ ok: true, taskId: "remA", taskIncarnationCreatedAtEpochMs: 1 })
				.mockRejectedValueOnce(new Error("这次写操作的结果未确认"))
				.mockResolvedValue({ ok: true, taskId: "remB", taskIncarnationCreatedAtEpochMs: 2 });
			const props = remotePropsWithPerCardPrompts();
			props.prompt = "- 第一张\n- 第二张\n- 第三张";
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("Split into 3 tasks")?.click());
			await act(async () => findButtonByText("Create 3 tasks")?.click());
			await act(async () => findButtonByText("Create 2 tasks")?.click());
			const keysOfSecondCard = createOnOwner.mock.calls
				.filter(([, request]) => request.requested.prompt === "第二张")
				.map(([, request]) => request.idempotencyKey);
			expect(keysOfSecondCard).toHaveLength(2);
			expect(keysOfSecondCard[1]).toBe(keysOfSecondCard[0]);
		});

		it("批量启动：某张卡建好但启动失败，它不再留在待提交列表里，不会被再建一次", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			let sequence = 0;
			const createOnOwner = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockImplementation(async () => {
					sequence += 1;
					return { ok: true, taskId: `rem${sequence}`, taskIncarnationCreatedAtEpochMs: sequence };
				});
			vi.spyOn(taskCardActionCommands, "startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime")
				.mockResolvedValueOnce(startResult("agent_session_started"))
				.mockResolvedValueOnce(
					startResult("agent_session_start_failed", {
						agentSessionStartFailureMessage: "claude: command not found",
					}),
				)
				.mockResolvedValue(startResult("agent_session_started"));
			const props = remotePropsWithPerCardPrompts();
			props.prompt = "- 第一张\n- 第二张";
			props.onCreateAndStartMultiple = vi.fn(() => []);
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("Split into 2 tasks")?.click());
			await act(async () => findButtonByText("Start 2 tasks")?.click());
			// 失败的那张不再留在剩余列表里：界面上没有「再提交 1 张」的入口。
			expect(
				Array.from(document.body.querySelectorAll("button")).some((button) =>
					/^(Start|Create) 1 /u.test(button.textContent?.trim() ?? ""),
				),
			).toBe(false);
			expect(createOnOwner.mock.calls.filter(([, request]) => request.requested.prompt === "第二张")).toHaveLength(
				1,
			);
		});

		it("批量启动：第一张卡在所属设备建好后、启动 RPC 返回前即刻推进持久化剩余批次，防止刷新重复建卡", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			let resolveFirstStart!: (
				value: Awaited<
					ReturnType<typeof taskCardActionCommands.startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime>
				>,
			) => void;
			vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValueOnce({ ok: true, taskId: "rem-early-1", taskIncarnationCreatedAtEpochMs: 11 })
				.mockResolvedValueOnce({ ok: true, taskId: "rem-early-2", taskIncarnationCreatedAtEpochMs: 12 });
			vi.spyOn(taskCardActionCommands, "startTaskCardAgentSessionMovingItIntoInProgressThroughRuntime")
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveFirstStart = resolve;
					}),
				)
				.mockResolvedValueOnce(startResult("agent_session_started"));

			const props = remotePropsWithPerCardPrompts();
			props.prompt = "- 第一张\n- 第二张";
			props.onCreateAndStartMultiple = vi.fn(() => []);
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("Split into 2 tasks")?.click());
			await act(async () => {
				findButtonByText("Start 2 tasks")?.click();
				await Promise.resolve();
			});

			// 此时第一张卡已建成但启动 RPC 仍在途：localStorage 剩余批次必须只剩「第二张」。
			const batchKey = `${creationBrowserRecovery.taskEditorPendingCreationStorageKey(REMOTE_PROJECT)}:remaining-batch-prompts`;
			const persistedDuringStart = JSON.parse(localStorage.getItem(batchKey) ?? "null") as {
				prompts: string[];
			} | null;
			expect(persistedDuringStart?.prompts).toEqual(["第二张"]);

			await act(async () => {
				resolveFirstStart(startResult("agent_session_started"));
				await Promise.resolve();
			});
			expect(localStorage.getItem(batchKey)).toBeNull();
		});

		it("所选远端目标不能受理时只拦它：说明原因、禁止提交；一键改到本机同仓库项目后照常建卡", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance");
			const reason =
				"「M2」当前不接收其他设备的新任务；需要在那台设备上运行 kanban instance settings --accepts-new-tasks true。";
			const props = makeProps({ prompt: "本机也要能建卡", onCreate: vi.fn(() => "loc01") });
			function TargetSelectableEditor() {
				const [selected, setSelected] = useState(REMOTE_PROJECT);
				return (
					<TooltipProvider>
						<TaskEditorDialog
							{...props}
							taskCreationTargetProjectField={{
								taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
								selectableProjects: [
									{ workspaceId: "project-1", projectName: "cline-kanban" },
									{
										workspaceId: REMOTE_PROJECT,
										projectName: "cline-kanban · M2",
										taskCreationUnavailableReason: reason,
										sameRepositoryLocalWorkspaceId: "project-1",
									},
								],
								selectedTargetWorkspaceId: selected,
								onSelectTargetWorkspaceId: setSelected,
							}}
						/>
					</TooltipProvider>
				);
			}
			await act(async () => root.render(<TargetSelectableEditor />));
			await act(async () => resolveDraftRead(null));
			const notice = document.querySelector('[data-testid="task-creation-target-unavailable-notice"]');
			expect(notice?.textContent).toContain(reason);
			expect(findButtonByText("创建任务")?.disabled).toBe(true);
			await act(async () => findButtonByText("创建任务")?.click());
			expect(createOnOwner).not.toHaveBeenCalled();
			expect(props.onCreate).not.toHaveBeenCalled();

			await act(async () => findButtonByText("改在本机的「cline-kanban」建卡")?.click());
			expect(document.querySelector('[data-testid="task-creation-target-unavailable-notice"]')).toBeNull();
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
			await act(async () => findButtonByText("创建任务")?.click());
			expect(createOnOwner).not.toHaveBeenCalled();
			expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith("project-1", expect.anything());
		});

		function projectSummariesWithM2(owner: {
			acceptsNewTasksFromPeerInstances: boolean;
			reachabilityStatus?: "reachable" | "unreachable";
		}): RuntimeProjectSummary[] {
			const base = {
				taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
				availability: { status: "available" as const },
				inProgressTaskDetails: [],
				crossProjectTaskSwitcherEntries: [],
			};
			return [
				{
					...base,
					id: "project-1",
					name: "cline-kanban",
					path: "/repos/cline-kanban",
					gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
				},
				{
					...base,
					id: REMOTE_PROJECT,
					name: "cline-kanban",
					path: "/m2/cline-kanban",
					gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
					owningPeerKanbanInstance: {
						persistentKanbanInstanceId: "bbbbbbbbbbbb",
						displayName: "M2",
						reachabilityStatus: owner.reachabilityStatus ?? "reachable",
						lastSuccessfulReadAtEpochMs: 1,
						grantedPermissionLevel: "operate",
						acceptsNewTasksFromPeerInstances: owner.acceptsNewTasksFromPeerInstances,
						peerProtocolVersionCompatible: true,
					},
				},
			];
		}

		it("已打开的编辑器按此刻的项目目录判定：远端打开后才关掉接收就拦下，并临时展开已收起的「所属项目」、页脚写明原因", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const props = makeProps({ prompt: "打开时 M2 还在接收", onCreate: vi.fn(() => "loc01") });
			function LiveEditor({ projects }: { projects: RuntimeProjectSummary[] }) {
				const [selected, setSelected] = useState(REMOTE_PROJECT);
				return (
					<TooltipProvider>
						<TaskCreationTargetLiveAvailabilityProvider projects={projects}>
							<TaskEditorDialog
								{...props}
								taskCreationTargetProjectField={{
									taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
									// 浮窗打开时捕获的选项：那时 M2 还在接收，选项里没有原因。
									selectableProjects: [
										{
											workspaceId: "project-1",
											projectName: "cline-kanban · 本机 ws-b",
											bareProjectName: "cline-kanban",
										},
										{ workspaceId: REMOTE_PROJECT, projectName: "cline-kanban · M2" },
									],
									selectedTargetWorkspaceId: selected,
									onSelectTargetWorkspaceId: setSelected,
								}}
							/>
						</TaskCreationTargetLiveAvailabilityProvider>
					</TooltipProvider>
				);
			}
			await act(async () =>
				root.render(<LiveEditor projects={projectSummariesWithM2({ acceptsNewTasksFromPeerInstances: true })} />),
			);
			await act(async () => resolveDraftRead(null));
			expect(document.querySelector('[data-testid="task-creation-target-unavailable-notice"]')).toBeNull();
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
			// 用户把「所属项目」收起了。
			await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="收起所属项目"]')?.click());
			expect(document.querySelector<HTMLElement>('[data-task-editor-setting="project"]')?.hidden).toBe(true);

			await act(async () =>
				root.render(<LiveEditor projects={projectSummariesWithM2({ acceptsNewTasksFromPeerInstances: false })} />),
			);
			expect(document.querySelector<HTMLElement>('[data-task-editor-setting="project"]')?.hidden).toBe(false);
			expect(
				document.querySelector('[data-testid="task-creation-target-unavailable-notice"]')?.textContent,
			).toContain("--accepts-new-tasks true");
			expect(
				document.querySelector('[data-testid="task-creation-target-unavailable-footer-reason"]')?.textContent,
			).toContain("--accepts-new-tasks true");
			expect(findButtonByText("创建任务")?.disabled).toBe(true);

			// 按钮用不带设备后缀的项目名。
			await act(async () => findButtonByText("改在本机的「cline-kanban」建卡")?.click());
			expect(document.querySelector('[data-testid="task-creation-target-unavailable-footer-reason"]')).toBeNull();
			expect(findButtonByText("创建任务")?.disabled).toBe(false);

			// 远端又恢复接收：改回 M2 也能提交。
			await act(async () =>
				root.render(<LiveEditor projects={projectSummariesWithM2({ acceptsNewTasksFromPeerInstances: true })} />),
			);
			expect(findButtonByText("创建任务")?.disabled).toBe(false);
		});

		it("本机默认 Antigravity 建远端（WSA 默认 Claude Code）任务时画出 WSA 默认，显式选 Antigravity 正确发出 agentId", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi
				.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance")
				.mockResolvedValue({ ok: true, taskId: "wsa01", taskIncarnationCreatedAtEpochMs: 1234 });
			const projects: RuntimeProjectSummary[] = [
				{
					id: REMOTE_PROJECT,
					name: "cline-kanban",
					path: "/wsa/cline-kanban",
					taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
					inProgressTaskDetails: [],
					crossProjectTaskSwitcherEntries: [],
					availability: { status: "available" },
					owningPeerKanbanInstance: {
						persistentKanbanInstanceId: "bbbbbbbbbbbb",
						displayName: "ws-a",
						reachabilityStatus: "reachable",
						lastSuccessfulReadAtEpochMs: 1,
						grantedPermissionLevel: "operate",
						acceptsNewTasksFromPeerInstances: true,
						peerProtocolVersionCompatible: true,
						defaultAgentId: "claude",
						installedAgentIds: ["claude", "antigravity"],
					},
				},
			];
			const onCreate = vi.fn((options) => {
				if (!options?.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation) return null;
				options.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation(
					remoteFields({
						prompt: "在 WSA 上用 Antigravity 建卡",
						agentId: latestSelectedAgentId,
					}),
				);
				return TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE;
			});
			let latestSelectedAgentId: RuntimeAgentId | undefined;
			function PeerAgentEditor() {
				const [selectedAgentId, setSelectedAgentId] = useState<RuntimeAgentId | undefined>(undefined);
				latestSelectedAgentId = selectedAgentId;
				return (
					<TooltipProvider>
						<TaskCreationTargetLiveAvailabilityProvider projects={projects}>
							<TaskEditorDialog
								{...makeProps({
									prompt: "在 WSA 上用 Antigravity 建卡",
									workspaceId: REMOTE_PROJECT,
									defaultAgentId: "antigravity",
									agentId: selectedAgentId,
									onAgentIdChange: setSelectedAgentId,
									onCreate,
								})}
							/>
						</TaskCreationTargetLiveAvailabilityProvider>
					</TooltipProvider>
				);
			}
			await act(async () => root.render(<PeerAgentEditor />));
			await act(async () => resolveDraftRead(null));

			// 初始应画出 WSA 默认的 Claude Code，而不是本机默认的 Antigravity。
			expect(document.querySelector('[data-testid="task-agent-picker-selected-summary"]')?.textContent).toBe(
				"Claude Code（ws-a 默认）",
			);
			// 远端默认 Agent 本身仍可在右侧显式钉选，且可再切回跟随 WSA 默认。
			const explicitClaudeButton = document.querySelector<HTMLButtonElement>('button[aria-label="Claude Code"]');
			expect(explicitClaudeButton).not.toBeNull();
			await act(async () => {
				explicitClaudeButton?.click();
			});
			expect(document.querySelector('[data-testid="task-agent-picker-selected-summary"]')?.textContent).toBe(
				"Claude Code",
			);
			const peerDefaultButton = document.querySelector<HTMLButtonElement>(
				'button[aria-label="Claude Code (ws-a default agent)"]',
			);
			await act(async () => {
				peerDefaultButton?.click();
			});
			expect(document.querySelector('[data-testid="task-agent-picker-selected-summary"]')?.textContent).toBe(
				"Claude Code（ws-a 默认）",
			);

			const antigravityButton = document.querySelector<HTMLButtonElement>('button[aria-label="Google Antigravity"]');
			expect(antigravityButton).not.toBeNull();
			await act(async () => {
				antigravityButton?.click();
			});
			expect(document.querySelector('[data-testid="task-agent-picker-selected-summary"]')?.textContent).toBe(
				"Google Antigravity",
			);

			await act(async () => findButtonByText("创建任务")?.click());
			expect(onCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					targetWorkspaceIdOverride: REMOTE_PROJECT,
					peerOwningInstanceDefaultAgentId: "claude",
				}),
			);
			expect(createOnOwner).toHaveBeenCalledWith(
				REMOTE_PROJECT,
				expect.objectContaining({
					requested: expect.objectContaining({
						agentId: "antigravity",
					}),
				}),
			);
		});

		it("远端通告非可启动默认 Agent（gemini）时建卡界面按未知默认展示，并向 onCreate 传入 peerOwningInstanceDefaultAgentId: null", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance").mockResolvedValue({
				ok: true,
				taskId: "wsa02",
				taskIncarnationCreatedAtEpochMs: 1235,
			});
			const onCreate = vi.fn((options) => {
				if (!options?.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation) return null;
				options.onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation(
					remoteFields({
						prompt: "在 WSA 上建卡",
						agentId: undefined,
					}),
				);
				return TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE;
			});
			const projects: RuntimeProjectSummary[] = [
				{
					id: REMOTE_PROJECT,
					name: "cline-kanban",
					path: "/wsa/cline-kanban",
					taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
					inProgressTaskDetails: [],
					crossProjectTaskSwitcherEntries: [],
					availability: { status: "available" },
					owningPeerKanbanInstance: {
						persistentKanbanInstanceId: "bbbbbbbbbbbb",
						displayName: "ws-a",
						reachabilityStatus: "reachable",
						lastSuccessfulReadAtEpochMs: 1,
						grantedPermissionLevel: "operate",
						acceptsNewTasksFromPeerInstances: true,
						peerProtocolVersionCompatible: true,
						defaultAgentId: "gemini",
						installedAgentIds: [],
					},
				},
			];
			await act(async () =>
				root.render(
					<TooltipProvider>
						<TaskCreationTargetLiveAvailabilityProvider projects={projects}>
							<TaskEditorDialog
								{...makeProps({
									prompt: "在 WSA 上建卡",
									workspaceId: REMOTE_PROJECT,
									defaultAgentId: "antigravity",
									agentId: undefined,
									onAgentIdChange: vi.fn(),
									onCreate,
								})}
							/>
						</TaskCreationTargetLiveAvailabilityProvider>
					</TooltipProvider>,
				),
			);
			await act(async () => resolveDraftRead(null));

			expect(document.querySelector('[data-testid="task-agent-picker-selected-summary"]')?.textContent).toBe(
				"ws-a 默认（未知具体 Agent）",
			);
			const unknownDefaultPill = document.querySelector<HTMLButtonElement>(
				'button[aria-label="ws-a default agent (unknown)"]',
			);
			expect(unknownDefaultPill?.textContent).toBe("ws-a 默认（未知）");

			await act(async () => findButtonByText("创建任务")?.click());
			expect(onCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					targetWorkspaceIdOverride: REMOTE_PROJECT,
					peerOwningInstanceDefaultAgentId: null,
				}),
			);
		});

		it("批量模式下所选远端目标不能受理时，Create N 与 Start N 都不可用，点了也不提交", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			const createOnOwner = vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance");
			const props = remotePropsWithPerCardPrompts();
			props.prompt = "- 第一张\n- 第二张";
			props.onCreateAndStartMultiple = vi.fn(() => []);
			props.taskCreationTargetProjectField = {
				taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
				selectableProjects: [
					{ workspaceId: "project-1", projectName: "cline-kanban" },
					{
						workspaceId: REMOTE_PROJECT,
						projectName: "cline-kanban · M2",
						taskCreationUnavailableReason: "「M2」当前读不到，暂时不能在它的项目里建卡。",
					},
				],
				selectedTargetWorkspaceId: REMOTE_PROJECT,
				onSelectTargetWorkspaceId: vi.fn(),
			};
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("Split into 2 tasks")?.click());
			expect(findButtonByText("Create 2 tasks")?.disabled).toBe(true);
			expect(findButtonByText("Start 2 tasks")?.disabled).toBe(true);
			await act(async () => findButtonByText("Start 2 tasks")?.click());
			await act(async () => findButtonByText("Create 2 tasks")?.click());
			expect(createOnOwner).not.toHaveBeenCalled();
			expect(props.onCreateAndStartMultiple).not.toHaveBeenCalled();
			expect(props.onCreateMultiple).not.toHaveBeenCalled();
		});

		it("所属实例关着「接收新任务」时说明去哪里打开", async () => {
			const { resolveDraftRead } = prepareDeferredRelationDraftRead();
			vi.spyOn(peerCreationQueries, "createBacklogTaskCardOnOwningPeerKanbanInstance").mockResolvedValue({
				ok: false,
				owningInstanceDoesNotAcceptNewTasks: true,
			});
			const props = remoteProps();
			await render(props);
			await act(async () => resolveDraftRead(null));
			await act(async () => findButtonByText("创建任务")?.click());
			expect(document.body.textContent).toContain("--accepts-new-tasks true");
			expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
		});
	});

	it("同一次请求在入口重挂或来源恢复时不会重复创建，显式新建独立开窗", async () => {
		const deferred = prepareDeferredRelationDraftRead();
		const request = Symbol();
		const mount = (openingRequestIdentity: symbol, open: boolean, key: string) =>
			act(async () => {
				root.render(
					<TooltipProvider>
						<NonModalFloatingFormWindowHostProvider>
							<TaskEditorDialog
								key={key}
								{...makeProps({ openingRequestIdentity, open, workspaceId: "project-1", prompt: key })}
							/>
						</NonModalFloatingFormWindowHostProvider>
					</TooltipProvider>,
				);
			});
		await mount(request, true, "原稿");
		await act(async () => deferred.resolveDraftRead(null));
		await mount(request, false, "原稿");
		await mount(request, true, "原稿");
		await mount(request, true, "重连");
		const second = Symbol();
		await mount(second, true, "新稿");
		expect(
			Array.from(
				document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="任务正文"]'),
				(node) => node.value,
			),
		).toEqual(["原稿", "新稿"]);
		await mount(second, true, "再次重挂");
		await act(async () => document.querySelectorAll<HTMLButtonElement>('[aria-label="关闭任务编辑器"]')[1]?.click());
		await mount(second, true, "关窗后重连");
		expect(
			Array.from(
				document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="任务正文"]'),
				(node) => node.value,
			),
		).toEqual(["原稿"]);
	});

	it.each(["并行恢复", "已放弃", "远端目标"] as const)("预留本机提交与再次开窗隔离：%s", async (scenario) => {
		sessionStorage.setItem("reference-relation-modeling-browser-tab-identity", "two-projects");
		const deferred = prepareDeferredRelationDraftRead();
		const open = async (workspaceId: string) => {
			const input = makeProps({
				openingRequestIdentity: Symbol(),
				workspaceId: scenario === "远端目标" ? "bbbbbbbbbbbb~proj" : workspaceId,
				taskCreationDraftSeed: scenario === "已放弃" ? followUpSeed() : null,
				editorSessionWorkspaceId: workspaceId,
			});
			await act(async () =>
				root.render(
					<TooltipProvider>
						<NonModalFloatingFormWindowHostProvider>
							<TaskEditorDialog {...input} />
						</NonModalFloatingFormWindowHostProvider>
					</TooltipProvider>,
				),
			);
		};
		for (const workspaceId of scenario === "并行恢复" ? ["project-1", "project-2"] : ["project-1"]) {
			const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey(workspaceId);
			creationBrowserRecovery.savePendingTaskEditorCreationSubmission(key, {
				workspaceId,
				editorDraftWasExplicitlyDiscarded: scenario === "已放弃",
				editorInputSnapshot: "",
				openTaskAfterPersistence: false,
				keepEditorOpenAfterPersistence: false,
				batchPromptsAfterCurrentCard: null,
				keepEditorOpenAfterBatchCompletion: false,
				request: {
					submissionId:
						workspaceId === "project-1"
							? "11111111-1111-4111-8111-111111111111"
							: "22222222-2222-4222-8222-222222222222",
					newTaskCard: {
						id: workspaceId === "project-1" ? "new11" : "new22",
						title: workspaceId,
						prompt: workspaceId,
						baseRef: "main",
						createdAt: 99,
						updatedAt: 99,
						startInPlanMode: false,
					},
					referenceRelationDrafts: [],
					relationRevocations: [],
					startAgentAfterCreation: false,
					webUiUserDecisionClientCharacteristics: {
						triggeringDomEventIsTrusted: true,
						navigatorWebdriver: false,
						navigatorUserAgent: "vitest",
					},
				},
			});
			if (scenario === "已放弃")
				vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockReturnValue(new Promise(() => {}));
			await open(workspaceId);
		}
		if (scenario !== "并行恢复") {
			await act(async () => deferred.resolveDraftRead(null));
			await open("project-1");
			const windows = document.querySelectorAll('[data-verification-anchor="task-editor-floating-window"]');
			expect(windows).toHaveLength(2);
			expect(
				Array.from(
					windows,
					(editor) => editor.querySelector<HTMLTextAreaElement>('textarea[aria-label="任务正文"]')?.value,
				),
			).toEqual(scenario === "已放弃" ? [followUpSeed().prompt, followUpSeed().prompt] : ["", ""]);
			expect(
				creationBrowserRecovery.readPendingTaskEditorCreationSubmission(
					creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1"),
				)?.request.newTaskCard.prompt,
			).toBe("project-1");
			return;
		}
		vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockReturnValue(new Promise(() => {}));
		await act(async () => deferred.resolveDraftRead(null));
		expect(
			Array.from(
				document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="任务正文"]'),
				(node) => node.value,
			),
		).toEqual(["project-1", "project-2"]);
		await open("project-2");
		expect(document.querySelectorAll('[data-verification-anchor="task-editor-floating-window"]')).toHaveLength(3);
	});
	it("托管浮窗恢复原批量队列时单独开启续接预填，不覆盖旧队列", async () => {
		const deferred = prepareDeferredRelationDraftRead();
		const seed = followUpSeed();
		sessionStorage.setItem("reference-relation-modeling-browser-tab-identity", "batch-tab");
		const key = `${creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1")}:remaining-batch-prompts`;
		localStorage.setItem(key, JSON.stringify(["尚未提交的一项"]));
		const props = makeProps({ editorSessionWorkspaceId: "project-1", taskCreationDraftSeed: seed });
		await act(async () =>
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<TaskEditorDialog {...props} />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			),
		);
		await act(async () => deferred.resolveDraftRead(null));
		expect(document.querySelectorAll('[data-verification-anchor="task-editor-floating-window"]')).toHaveLength(2);
		expect(getPromptTextarea().value).toBe(seed.prompt);
		expect(localStorage.getItem(key)).toContain("尚未提交的一项");
		expect(document.body.textContent).not.toContain("放弃未保存的更改");
	});
	it("PDV 预填等待关系草稿恢复，且只初始化一次", async () => {
		const deferred = prepareDeferredRelationDraftRead();
		const seed = followUpSeed();
		const input = makeProps({ taskCreationDraftSeed: seed });
		await act(async () => root.render(<ControlledFollowUpTaskEditor input={input} />));
		expect(getPromptTextarea().value).toBe("");
		await act(async () => deferred.resolveDraftRead(null));
		expect(getPromptTextarea().value).toBe(seed.prompt);
		await typeIntoPrompt("用户补充的实际现象");
		await act(async () => root.render(<ControlledFollowUpTaskEditor input={input} />));
		expect(getPromptTextarea().value).toBe("用户补充的实际现象");
		expect(
			JSON.parse(
				localStorage.getItem(
					`reference-relation-modeling:project-1:task-being-created:${sessionStorage.getItem("reference-relation-modeling-browser-tab-identity")}`,
				) ?? "null",
			).referenceRelationDrafts,
		).toEqual(seed.referenceRelationDrafts);
	});

	it("PDV 预填不覆盖恢复的草稿，确认放弃后才使用新上下文", async () => {
		const deferred = prepareDeferredRelationDraftRead();
		const seed = followUpSeed();
		await act(async () =>
			root.render(<ControlledFollowUpTaskEditor input={makeProps({ taskCreationDraftSeed: seed })} />),
		);
		await act(async () => deferred.resolveDraftRead({ ...restoredCreationDraft("project-1"), createdTaskId: null }));
		expect(getPromptTextarea().value).toBe("恢复 project-1 的创建需求");
		expect(findButtonByText("放弃更改")).toBeDefined();
		await act(async () => findButtonByText("放弃更改")?.click());
		expect(getPromptTextarea().value).toBe(seed.prompt);
	});

	it("PDV 来源项目未就绪时不初始化到当前项目", async () => {
		const deferred = prepareDeferredRelationDraftRead();
		const seed = followUpSeed("source-project");
		await render(makeProps({ taskCreationDraftSeed: seed }));
		await act(async () => deferred.resolveDraftRead(null));
		expect(getPromptTextarea().value).toBe("");
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
	});

	it("关联任务快捷种子预挂泛相关草稿且留空输入，建卡写完关系后失效来源与新任务预览缓存", async () => {
		const invalidateCacheSpy = vi.spyOn(
			directlyRelatedPreviewQueries,
			"invalidateDirectlyRelatedTaskPreviewCacheForTask",
		);
		const deferred = prepareDeferredRelationDraftRead();
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-1",
			taskId: "src09",
			taskIncarnationCreatedAtEpochMs: 9001,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		await act(async () =>
			root.render(
				<ControlledFollowUpTaskEditor
					input={makeProps({ taskCreationDraftSeed: seed, onCreate: vi.fn(() => "new09") })}
				/>,
			),
		);
		await act(async () => deferred.resolveDraftRead(null));
		expect(getPromptTextarea().value).toBe("");
		expect(
			JSON.parse(
				localStorage.getItem(
					`reference-relation-modeling:project-1:task-being-created:${sessionStorage.getItem("reference-relation-modeling-browser-tab-identity")}`,
				) ?? "null",
			).referenceRelationDrafts,
		).toEqual(seed.referenceRelationDrafts);

		await typeIntoPrompt("跟进来源任务的补充改动");
		await act(async () => findButtonByText("创建任务")?.click());

		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledTimes(1);
		expect(invalidateCacheSpy).toHaveBeenCalledWith(sourceTask);
		expect(invalidateCacheSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				workUnitType: "kanban_board_card",
				workspaceId: "project-1",
			}),
		);
	});

	it("关联任务空文本种子在异步水合前允许先输入标题和正文，水合后保留输入且不误弹弃稿确认", async () => {
		const deferred = prepareDeferredRelationDraftRead();
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-1",
			taskId: "src10",
			taskIncarnationCreatedAtEpochMs: 9010,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		const onCreate = vi.fn(() => "new10");
		await act(async () =>
			root.render(<ControlledCreationRecoveryEditor input={makeProps({ taskCreationDraftSeed: seed, onCreate })} />),
		);

		const titleInput = Array.from(document.querySelectorAll("label")).find(
			(label) => label.textContent === "任务名称（可选）",
		)?.control as HTMLInputElement | null;
		expect(titleInput).not.toBeNull();
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			setter?.call(titleInput, "先写的任务标题");
			titleInput?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await typeIntoPrompt("水合前先输入的正文");

		await act(async () => deferred.resolveDraftRead(null));

		expect(findButtonByText("放弃更改")).toBeUndefined();
		expect(titleInput?.value).toBe("先写的任务标题");
		expect(getPromptTextarea().value).toBe("水合前先输入的正文");
		expect(
			JSON.parse(
				localStorage.getItem(
					`reference-relation-modeling:project-1:task-being-created:${sessionStorage.getItem("reference-relation-modeling-browser-tab-identity")}`,
				) ?? "null",
			).referenceRelationDrafts,
		).toEqual(seed.referenceRelationDrafts);

		await act(async () => findButtonByText("创建任务")?.click());
		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
			"project-1",
			expect.objectContaining({
				referenceRelationDrafts: seed.referenceRelationDrafts,
			}),
		);
	});

	it("存在未完成的旧批量队列时，关联任务种子触发弃稿确认并在确认放弃后切回单任务挂入来源关系", async () => {
		sessionStorage.setItem("reference-relation-modeling-browser-tab-identity", "batch-recovery-tab");
		const deferred = prepareDeferredRelationDraftRead();
		const storageKey = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		localStorage.setItem(`${storageKey}:remaining-batch-prompts`, JSON.stringify(["旧批量任务 A", "旧批量任务 B"]));
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-1",
			taskId: "src11",
			taskIncarnationCreatedAtEpochMs: 9011,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		await act(async () =>
			root.render(<ControlledCreationRecoveryEditor input={makeProps({ taskCreationDraftSeed: seed })} />),
		);
		await act(async () => deferred.resolveDraftRead(null));

		expect(findButtonByText("放弃更改")).toBeDefined();
		await act(async () => findButtonByText("放弃更改")?.click());

		expect(localStorage.getItem(`${storageKey}:remaining-batch-prompts`)).toBeNull();
		expect(getPromptTextarea().value).toBe("");
		expect(
			JSON.parse(
				localStorage.getItem(
					`reference-relation-modeling:project-1:task-being-created:${sessionStorage.getItem("reference-relation-modeling-browser-tab-identity")}`,
				) ?? "null",
			).referenceRelationDrafts,
		).toEqual(seed.referenceRelationDrafts);
	});

	it("托管浮窗：从其他项目空分支打开自动补查基础分支，可直接提交到来源项目", async () => {
		vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockResolvedValue({
			repoPath: "/repo-b",
			statePath: "/repo-b/state.json",
			git: {
				currentBranch: "main",
				defaultBranch: "main",
				branches: [
					{ name: "main", isCurrent: true, isRemote: false },
					{ name: "develop", isCurrent: false, isRemote: false },
				],
			},
			board: { columns: [] },
			sessions: {},
			revision: 1,
		} as unknown as Awaited<ReturnType<typeof workspaceStateQueries.fetchTaskEditorBranchSource>>);
		const deferred = prepareDeferredRelationDraftRead();
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-b",
			taskId: "src12a",
			taskIncarnationCreatedAtEpochMs: 90120,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		const props = makeProps({
			workspaceId: "project-b",
			editorSessionWorkspaceId: "project-b",
			branchRef: "",
			branchOptions: [],
			taskCreationDraftSeed: seed,
			onCreate: vi.fn(() => "new12a"),
		});
		await act(async () =>
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<TaskEditorDialog {...props} />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			),
		);
		await act(async () => deferred.resolveDraftRead(null));
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		await typeIntoPrompt("跨项目来源卡的关联新任务");
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		await act(async () => findButtonByText("创建任务")?.click());

		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
			"project-b",
			expect.objectContaining({
				newTaskCard: expect.objectContaining({ baseRef: "main" }),
				referenceRelationDrafts: seed.referenceRelationDrafts,
			}),
		);
	});

	it("托管浮窗：来源项目记住过已删除旧分支且初始分支列表为空时，自动回落仓库真实默认分支", async () => {
		vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockResolvedValue({
			repoPath: "/repo-b",
			statePath: "/repo-b/state.json",
			git: {
				currentBranch: "main",
				defaultBranch: "main",
				branches: [
					{ name: "main", isCurrent: true, isRemote: false },
					{ name: "develop", isCurrent: false, isRemote: false },
				],
			},
			board: { columns: [] },
			sessions: {},
			revision: 1,
		} as unknown as Awaited<ReturnType<typeof workspaceStateQueries.fetchTaskEditorBranchSource>>);
		const deferred = prepareDeferredRelationDraftRead();
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-b",
			taskId: "src12b",
			taskIncarnationCreatedAtEpochMs: 90121,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		const props = makeProps({
			workspaceId: "project-b",
			editorSessionWorkspaceId: "project-b",
			branchRef: "deleted-old-feature-branch",
			branchOptions: [],
			taskCreationDraftSeed: seed,
			onCreate: vi.fn(() => "new12b"),
		});
		await act(async () =>
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<TaskEditorDialog {...props} />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			),
		);
		await act(async () => deferred.resolveDraftRead(null));
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		await typeIntoPrompt("已删旧分支回落默认分支的关联任务");
		await act(async () => findButtonByText("创建任务")?.click());

		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
			"project-b",
			expect.objectContaining({
				newTaskCard: expect.objectContaining({ baseRef: "main" }),
				referenceRelationDrafts: seed.referenceRelationDrafts,
			}),
		);
	});

	it("托管浮窗：水合前先改选远端设备项目再切回本机，不在远端提前消费种子，切回本机后仍完整挂入来源关系", async () => {
		vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockResolvedValue({
			repoPath: "/repo-b",
			statePath: "/repo-b/state.json",
			git: {
				currentBranch: "main",
				defaultBranch: "main",
				branches: [{ name: "main", isCurrent: true, isRemote: false }],
			},
			board: { columns: [] },
			sessions: {},
			revision: 1,
		} as unknown as Awaited<ReturnType<typeof workspaceStateQueries.fetchTaskEditorBranchSource>>);
		const deferred = prepareDeferredRelationDraftRead();
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-b",
			taskId: "src12c",
			taskIncarnationCreatedAtEpochMs: 90122,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		const selectableProjects = [
			{
				workspaceId: "project-b",
				projectName: "项目 B",
				repositoryPath: "/repo-b",
			},
			{
				workspaceId: "peer-remote~project-r",
				projectName: "远端项目 R",
				repositoryPath: "/repo-r",
			},
		];
		const props = makeProps({
			workspaceId: "project-b",
			editorSessionWorkspaceId: "project-b",
			branchRef: "main",
			branchOptions: [{ value: "main", label: "main" }],
			taskCreationDraftSeed: seed,
			taskCreationTargetProjectField: {
				taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
				selectableProjects,
				selectedTargetWorkspaceId: "project-b",
				onSelectTargetWorkspaceId: vi.fn(),
			},
			onCreate: vi.fn(() => "new12c"),
		});
		await act(async () =>
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<TaskEditorDialog {...props} />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			),
		);

		// 水合尚未完成前切到远端项目
		const switchToRemote = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("项目 B"),
		);
		await act(async () => switchToRemote?.click());
		const remoteOption = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("远端项目 R"),
		);
		await act(async () => remoteOption?.click());

		// 切回本机项目 B 后再完成水合
		const switchBackToLocal = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("远端项目 R"),
		);
		await act(async () => switchBackToLocal?.click());
		const localOption = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("项目 B"),
		);
		await act(async () => localOption?.click());

		await act(async () => deferred.resolveDraftRead(null));
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		await typeIntoPrompt("远端往返后仍保留来源关系");
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		await act(async () => findButtonByText("创建任务")?.click());

		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
			"project-b",
			expect.objectContaining({
				referenceRelationDrafts: seed.referenceRelationDrafts,
			}),
		);
	});

	it("托管浮窗：水合完成前在浮窗内改选其他本机项目不死锁，并保留对来源任务的关联草稿", async () => {
		vi.spyOn(workspaceStateQueries, "fetchTaskEditorBranchSource").mockImplementation(
			async (workspaceId) =>
				({
					repoPath: `/repo-${workspaceId}`,
					statePath: `/repo-${workspaceId}/state.json`,
					git: {
						currentBranch: "main",
						defaultBranch: "main",
						branches: ["main", "develop"],
					},
					board: { columns: [] },
					sessions: {},
					revision: 1,
				}) as unknown as Awaited<ReturnType<typeof workspaceStateQueries.fetchTaskEditorBranchSource>>,
		);
		const deferred = prepareDeferredRelationDraftRead();
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-b",
			taskId: "src12",
			taskIncarnationCreatedAtEpochMs: 9012,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		const selectableProjects = [
			{
				workspaceId: "project-a",
				projectName: "项目 A",
				repositoryPath: "/repo-a",
			},
			{
				workspaceId: "project-b",
				projectName: "项目 B",
				repositoryPath: "/repo-b",
			},
		];
		const props = makeProps({
			workspaceId: "project-b",
			editorSessionWorkspaceId: "project-b",
			branchRef: "",
			branchOptions: [],
			taskCreationDraftSeed: seed,
			taskCreationTargetProjectField: {
				taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
				selectableProjects,
				selectedTargetWorkspaceId: "project-b",
				onSelectTargetWorkspaceId: vi.fn(),
			},
			onCreate: vi.fn(() => "new12"),
		});
		await act(async () =>
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<TaskEditorDialog {...props} />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			),
		);

		// 先让正文框完成首帧自动聚焦，避免它在项目下拉框打开后抢走焦点。此时草稿仍未水合。
		await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
		const projectTrigger = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("项目 B"),
		);
		expect(projectTrigger?.textContent).toContain("项目 B");
		await act(async () => projectTrigger?.click());
		const projectAOption = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("项目 A"),
		);
		expect(projectAOption).toBeDefined();
		await act(async () => projectAOption?.click());

		await act(async () => deferred.resolveDraftRead(null));
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		await typeIntoPrompt("跨项目关联新任务");
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		await act(async () => findButtonByText("创建任务")?.click());

		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
			"project-a",
			expect.objectContaining({
				referenceRelationDrafts: seed.referenceRelationDrafts,
			}),
		);
	});

	it("断网恢复轮询确认关系完成后，同样失效来源任务与新任务的关联预览缓存", async () => {
		sessionStorage.setItem("reference-relation-modeling-browser-tab-identity", "reconcile-recovery-tab");
		const invalidateCacheSpy = vi.spyOn(
			directlyRelatedPreviewQueries,
			"invalidateDirectlyRelatedTaskPreviewCacheForTask",
		);
		const deferred = prepareDeferredRelationDraftRead();
		const sourceTask = {
			workUnitType: "kanban_board_card" as const,
			workspaceId: "project-1",
			taskId: "src13",
			taskIncarnationCreatedAtEpochMs: 9013,
		};
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		const storageKey = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		const pendingRequest: TaskEditorCreationSubmissionRequest = {
			submissionId: "11111111-1111-4111-8111-111111111111",
			newTaskCard: {
				id: "new13",
				title: "恢复后的关联任务",
				prompt: "恢复后的关联任务正文",
				baseRef: "main",
				createdAt: 99_001,
				updatedAt: 99_001,
				startInPlanMode: true,
			},
			referenceRelationDrafts: seed.referenceRelationDrafts,
			relationRevocations: [],
			startAgentAfterCreation: false,
			suggestNameAfterCreation: false,
			webUiUserDecisionClientCharacteristics: {
				triggeringDomEventIsTrusted: true,
				navigatorWebdriver: false,
				navigatorUserAgent: "vitest",
			},
		};
		creationBrowserRecovery.savePendingTaskEditorCreationSubmission(storageKey, {
			workspaceId: "project-1",
			request: pendingRequest,
			editorInputSnapshot: "",
			keepEditorOpenAfterPersistence: false,
			openTaskAfterPersistence: false,
			editorDraftWasExplicitlyDiscarded: false,
			batchPromptsAfterCurrentCard: null,
			keepEditorOpenAfterBatchCompletion: false,
		});
		vi.spyOn(creationQueries, "readTaskEditorCreationSubmissionStatus").mockResolvedValue(
			creationStatus(pendingRequest, "project-1"),
		);

		await render(makeProps({ prompt: "" }));
		await act(async () => deferred.resolveDraftRead(null));
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(invalidateCacheSpy).toHaveBeenCalledWith(sourceTask);
		expect(invalidateCacheSpy).toHaveBeenCalledWith({
			workUnitType: "kanban_board_card",
			workspaceId: "project-1",
			taskId: "new13",
			taskIncarnationCreatedAtEpochMs: 99_001,
		});
	});

	it("草稿尚未水合时按钮和全部创建快捷键均等待，空草稿水合后照常创建", async () => {
		const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		const props = makeProps({
			prompt: "普通创建需求",
			onCreate: vi.fn(() => "new03"),
			onCreateAndStart: vi.fn(() => "new-started-task"),
			onCreateStartAndOpen: vi.fn(() => "new-opened-task"),
		});
		await render(props);
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
		expect(findButtonByText("创建并启动")?.disabled).toBe(true);
		expect(document.querySelector<HTMLButtonElement>('[aria-label="More start options"]')?.disabled).toBe(true);
		await act(async () => {
			findButtonByText("创建任务")?.click();
			findButtonByText("创建并启动")?.click();
		});
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", metaKey: true });
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", metaKey: true, shiftKey: true });
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", altKey: true, shiftKey: true });
		expect(props.onCreate).not.toHaveBeenCalled();
		expect(props.onCreateAndStart).not.toHaveBeenCalled();
		expect(props.onCreateStartAndOpen).not.toHaveBeenCalled();
		expect(applyChanges).not.toHaveBeenCalled();
		await act(async () => resolveDraftRead(null));
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		await act(async () => findButtonByText("创建任务")?.click());
		expect(props.onCreate).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ promptOverride: "普通创建需求" }),
		);
		expect(applyChanges).not.toHaveBeenCalled();
	});

	it("慢保存和重复点击只提交一次，确认落盘后即关闭而不等待后续步骤", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		let confirm!: (status: TaskEditorCreationSubmissionStatus) => void;
		let acceptedRequest!: TaskEditorCreationSubmissionRequest;
		vi.mocked(creationQueries.submitTaskEditorCreation).mockImplementation(async (_workspaceId, request) => {
			acceptedRequest = request;
			return new Promise((resolve) => {
				confirm = resolve;
			});
		});
		const props = makeProps({
			prompt: "慢保存的任务",
			onCreate: vi.fn(() => "slow1"),
			onCreateAndStart: vi.fn(() => null),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => {
			findButtonByText("创建并启动")?.click();
			findButtonByText("创建并启动")?.click();
		});
		expect(props.onCreate).toHaveBeenCalledTimes(1);
		expect(props.onOpenChange).not.toHaveBeenCalled();
		expect(getPromptTextarea().value).toBe("慢保存的任务");
		await act(async () => confirm(creationStatus(acceptedRequest)));
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
		expect(acceptedRequest.startAgentAfterCreation).toBe(true);
	});

	it("迟到的保存回调不能关闭或清空下一张草稿", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		let confirm!: (status: TaskEditorCreationSubmissionStatus) => void;
		let request!: TaskEditorCreationSubmissionRequest;
		vi.mocked(creationQueries.submitTaskEditorCreation).mockImplementation(async (_workspaceId, input) => {
			request = input;
			return new Promise((resolve) => {
				confirm = resolve;
			});
		});
		const props = makeProps({ prompt: "任务 A", onCreate: vi.fn(() => "late1") });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("创建任务")?.click());
		await render({ ...props, open: false });
		await render({ ...props, prompt: "任务 B 的草稿" });
		await act(async () => confirm(creationStatus(request)));
		expect(getPromptTextarea().value).toBe("任务 B 的草稿");
		expect(props.onOpenChange).not.toHaveBeenCalled();
	});

	it("批量受理期间宿主回调变化不会重铺剩余列表或阻止关闭", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		let finishSecond!: (status: TaskEditorCreationSubmissionStatus) => void;
		let secondRequest!: TaskEditorCreationSubmissionRequest;
		vi.mocked(creationQueries.submitTaskEditorCreation).mockImplementation(async (workspaceId, request) => {
			if (request.newTaskCard.id === "bat02") {
				secondRequest = request;
				return new Promise((resolve) => {
					finishSecond = resolve;
				});
			}
			return creationStatus(request, workspaceId);
		});
		let count = 0;
		const props = makeProps({ prompt: "- 批量 A\n- 批量 B", onCreate: vi.fn(() => `bat0${++count}`) });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("Split into 2 tasks")?.click());
		await act(async () => findButtonByText("Create 2 tasks")?.click());
		await render({ ...props, onTaskCreationCardPersisted: vi.fn() });
		await act(async () => finishSecond(creationStatus(secondRequest)));
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
	});

	it("创建、启动并打开在卡片保存后立即进入详情，不等待启动成功", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const openDetail = vi.fn();
		const props = makeProps({
			prompt: "保存后立即打开",
			onCreate: vi.fn(() => "open1"),
			onCreateStartAndOpen: vi.fn(() => null),
			onOpenCreatedTaskWithRelations: openDetail,
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", altKey: true, shiftKey: true });
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
		expect(openDetail).toHaveBeenCalledWith("project-1", "open1", expect.any(Number));
	});

	it("保存已确认但身份冲突时关闭原表单，不自动打开同 ID 的新一世任务", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		vi.mocked(creationQueries.submitTaskEditorCreation).mockImplementation(async (workspaceId, request) => ({
			...creationStatus(request, workspaceId),
			phase: "identity_conflict",
			lastError: "同 ID 任务身份已变化，未执行旧提交。",
		}));
		const props = makeProps({
			prompt: "已保存的原任务",
			onCreate: vi.fn(() => "open1"),
			onCreateStartAndOpen: vi.fn(() => null),
			onOpenCreatedTaskWithRelations: vi.fn(),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", altKey: true, shiftKey: true });
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
		expect(props.onOpenCreatedTaskWithRelations).not.toHaveBeenCalled();
		expect(
			creationBrowserRecovery.readPendingTaskEditorCreationSubmission(
				creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1"),
			),
		).toBeNull();
	});

	it.each([false, true])("迟到确认身份冲突时保护新稿且不自动打开任务，已有新稿=%s", async (hasLaterDraft) => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
			new Error("确认超时"),
		);
		const props = makeProps({
			prompt: "迟到确认的原任务",
			onCreate: vi.fn(() => "open1"),
			onCreateStartAndOpen: vi.fn(() => null),
			onOpenCreatedTaskWithRelations: vi.fn(),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", altKey: true, shiftKey: true });
		const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		const pending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key);
		if (!pending) throw new Error("缺少冻结请求镜像");
		if (hasLaterDraft) await typeIntoPrompt("后来填写的新任务");
		vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockResolvedValue({
			...creationStatus(pending.request, pending.workspaceId),
			phase: "identity_conflict",
			lastError: "同 ID 任务身份已变化，未执行旧提交。",
		});
		await act(async () => window.dispatchEvent(new Event("online")));
		expect(props.onOpenCreatedTaskWithRelations).not.toHaveBeenCalled();
		if (hasLaterDraft) {
			expect(props.onOpenChange).not.toHaveBeenCalled();
			expect(getPromptTextarea().value).toBe("后来填写的新任务");
		} else expect(props.onOpenChange).toHaveBeenCalledWith(false);
		expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key)).toBeNull();
	});

	it("连续创建清空正文、名称、简介和附件，保留设置", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const props = makeProps({
			prompt: "连续创建 A",
			creatingTaskName: "A 的名称",
			onCreatingTaskNameChange: vi.fn(),
			taskSubtitle: "A 的发现",
			onTaskSubtitleChange: vi.fn(),
			taskDescription: "A 的独立简介",
			onTaskDescriptionChange: vi.fn(),
			backlogTaskStartReadinessConditionsText: "依赖完成后开启 A",
			onBacklogTaskStartReadinessConditionsTextChange: vi.fn(),
			images: [{ id: "image1", name: "附件.png", data: "aW1hZ2U=", mimeType: "image/png" }],
			startInPlanMode: true,
			onCreate: vi.fn(() => "more1"),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		const label = Array.from(document.querySelectorAll("label")).find((entry) =>
			entry.textContent?.includes("连续创建"),
		);
		await act(async () => document.getElementById(label?.getAttribute("for") ?? "")?.click());
		await act(async () => findButtonByText("创建任务")?.click());
		expect(props.onOpenChange).not.toHaveBeenCalled();
		expect(props.onCreatingTaskNameChange).toHaveBeenCalledWith("");
		expect(props.onTaskSubtitleChange).toHaveBeenCalledWith("");
		expect(props.onTaskDescriptionChange).toHaveBeenCalledWith("");
		expect(props.onBacklogTaskStartReadinessConditionsTextChange).toHaveBeenCalledWith("");
		expect(props.onImagesChange).toHaveBeenCalledWith([]);
		expect(props.onStartInPlanModeChange).not.toHaveBeenCalled();
		expect(props.onWorktreeModeChange).not.toHaveBeenCalled();
	});

	it("恢复未完成的批量创建时同时恢复本批开启条件", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const props = makeProps({ onBacklogTaskStartReadinessConditionsTextChange: vi.fn() });
		await render(props);
		const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		localStorage.setItem(
			`${key}:remaining-batch-prompts`,
			JSON.stringify({
				prompts: ["剩余创建项"],
				backlogTaskStartReadinessConditionsText: "共同依赖完成后开启",
			}),
		);
		await act(async () => resolveDraftRead(null));
		expect(props.onBacklogTaskStartReadinessConditionsTextChange).toHaveBeenCalledWith("共同依赖完成后开启");
		expect(document.querySelector('input[value="剩余创建项"]')).not.toBeNull();
	});

	it("旧建卡草稿先迁入详情，后来的正文仍创建独立任务", async () => {
		const { resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		const props = makeProps({ prompt: "新输入的需求", onCreate: vi.fn(() => "new04") });
		await render(props);
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", metaKey: true });
		expect(props.onCreate).not.toHaveBeenCalled();
		const recoveredDraft = restoredCreationDraft("project-1");
		await act(async () => resolveDraftRead(recoveredDraft));
		expect(getPromptTextarea().value).toBe("新输入的需求");
		await act(async () => findButtonByText("创建任务")?.click());
		expect(creationQueries.recoverLegacyTaskEditorCreationDraft).toHaveBeenCalledWith("project-1", recoveredDraft);
		expect(props.onCreate).toHaveBeenCalledTimes(1);
		expect(applyChanges).not.toHaveBeenCalled();
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
	});

	it("切换项目后等待当前草稿水合，不把旧卡或关系带入新创建", async () => {
		const { readDraft, resolveDraftRead, applyChanges } = prepareDeferredRelationDraftRead();
		readDraft.mockResolvedValueOnce(restoredCreationDraft("project-1"));
		const props = makeProps({ prompt: "创建需求", onCreate: vi.fn(() => "new04") });
		await render(props);
		await render({ ...props, workspaceId: "project-2" });
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
		await act(async () => resolveDraftRead(restoredCreationDraft("project-2")));
		await act(async () => findButtonByText("创建任务")?.click());
		expect(props.onCreate).toHaveBeenCalledTimes(1);
		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledWith(
			"project-2",
			expect.objectContaining({ referenceRelationDrafts: [] }),
		);
		expect(applyChanges).not.toHaveBeenCalled();
	});

	it("输入法组字的提交组合键不穿透到 document 上的 Diff 快捷键", async () => {
		await render(makeProps());
		const documentShortcut = vi.fn();
		document.addEventListener("keydown", documentShortcut);
		try {
			for (const modifiers of [
				{ metaKey: true },
				{ ctrlKey: true, shiftKey: true },
				{ altKey: true, shiftKey: true },
			]) {
				await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", isComposing: true, ...modifiers });
			}
			expect(documentShortcut).not.toHaveBeenCalled();
		} finally {
			document.removeEventListener("keydown", documentShortcut);
		}
	});

	it("does not create the task on a Mod+Enter emitted while the IME is still composing", async () => {
		const onCreate: Props["onCreate"] = vi.fn(() => "task-1");
		await render(makeProps({ onCreate, prompt: "测试任务" }));

		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", metaKey: true, isComposing: true });
		expect(onCreate).not.toHaveBeenCalled();

		// 组字结束后的真 Mod+Enter 必须照常建卡——守卫不能把正常路径也堵死。
		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", metaKey: true });
		expect(onCreate).toHaveBeenCalledTimes(1);
	});

	it("does not start-and-open on an Alt+Shift+Enter emitted while the IME is still composing", async () => {
		const onCreate: Props["onCreate"] = vi.fn(() => null);
		const onCreateStartAndOpen: Props["onCreateStartAndOpen"] = vi.fn(() => "task-1");
		await render(makeProps({ onCreateStartAndOpen, onCreate, prompt: "测试任务" }));

		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", altKey: true, shiftKey: true, isComposing: true });
		expect(onCreateStartAndOpen).not.toHaveBeenCalled();

		await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", altKey: true, shiftKey: true });
		expect(onCreate).toHaveBeenCalledTimes(1);
		expect(onCreateStartAndOpen).not.toHaveBeenCalled();
	});

	it("does not warn about a plan-mode conflict when the harness keeps the two axes independent", async () => {
		await render(makeProps({ defaultAgentId: "droid", startInPlanMode: false }));
		expect(hasPlanModeOverridesPermissionTierNotice()).toBe(false);

		await render(makeProps({ defaultAgentId: "claude", startInPlanMode: true }));
		expect(hasPlanModeOverridesPermissionTierNotice()).toBe(false);
	});
	// （编辑既有卡片显示的是卡自己的 baseRef、用户手动改过显示的是他自己的选择），它们就是在撒谎。
	describe("base ref 来源提示的显示条件", () => {
		const rememberedBaseRefProps: Partial<Props> = {
			branchOptions: [
				{ value: "main", label: "main" },
				{ value: "feature/remembered", label: "feature/remembered" },
			],
			taskCreateBaseRefRememberedForCurrentProject: "feature/remembered",
			repositoryDefaultBranchRef: "main",
		};
		const discardedRememberedBaseRefProps: Partial<Props> = {
			rememberedTaskCreateBaseRefDiscardedBecauseBranchNoLongerExists: "feature/deleted",
			repositoryDefaultBranchRef: "main",
			resolvedDefaultTaskCreateBaseRef: "main",
		};

		function hasRememberedHint(): boolean {
			return document.body.textContent?.includes("Remembered from the last task you created") ?? false;
		}
		function hasDiscardedRememberedHint(): boolean {
			return document.body.textContent?.includes("no longer exists") ?? false;
		}

		it("建卡模式下显示「记住的」提示，用户手动改回默认分支后不再显示", async () => {
			await render(makeProps({ ...rememberedBaseRefProps, branchRef: "feature/remembered" }));
			expect(hasRememberedHint()).toBe(true);

			await render(makeProps({ ...rememberedBaseRefProps, branchRef: "main" }));
			expect(hasRememberedHint()).toBe(false);
		});

		it("编辑既有卡片时不显示「记住的」提示——那显示的是卡自己的 baseRef", async () => {
			await render(
				makeProps({ ...rememberedBaseRefProps, taskEditorMode: "edit", branchRef: "feature/remembered" }),
			);
			expect(hasRememberedHint()).toBe(false);
		});

		it("建卡模式下显示「记忆分支已消失」提示", async () => {
			await render(makeProps({ ...discardedRememberedBaseRefProps, branchRef: "main" }));
			expect(hasDiscardedRememberedHint()).toBe(true);
		});

		it("编辑既有卡片时不显示「记忆分支已消失」提示", async () => {
			await render(makeProps({ ...discardedRememberedBaseRefProps, taskEditorMode: "edit", branchRef: "main" }));
			expect(hasDiscardedRememberedHint()).toBe(false);
		});

		it("用户手动挑了别的分支后不再把它说成自动回落的结果", async () => {
			await render(
				makeProps({
					...discardedRememberedBaseRefProps,
					branchOptions: [
						{ value: "main", label: "main" },
						{ value: "release/1", label: "release/1" },
					],
					branchRef: "release/1",
				}),
			);
			expect(hasDiscardedRememberedHint()).toBe(false);
		});
	});
	it("自动采纳另一项目与分支的迟到确认关闭未改动的草稿", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		saveUserInterfacePreferencesSharedAcrossBrowserOrigins({ taskProjectAssignmentAutomaticAnalysisEnabled: true });
		vi.mocked(taskProjectAssignmentPreflight.runTaskProjectAssignmentPreflight).mockResolvedValue({
			workspaceId: "target-project",
			baseRef: "main",
		});
		vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
			new Error("确认超时"),
		);
		const props = makeProps({ prompt: "自动采纳后的原正文", onCreate: vi.fn(() => "auto1") });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("创建任务")?.click());
		const pending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(
			creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1"),
		);
		if (!pending) throw new Error("缺少冻结请求镜像");
		vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockResolvedValue(
			creationStatus(pending.request, pending.workspaceId),
		);
		await act(async () => window.dispatchEvent(new Event("online")));
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
		expect(props.onCreate).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).not.toContain("后来填写");
	});

	it.each([false, true])("刷新后回填未受理的冻结正文、名称、附件与对话选择（%s）并自动补送原请求", async (native) => {
		const { resolveDraftRead, readDraft } = prepareDeferredRelationDraftRead();
		vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
			new Error("发送前断网"),
		);
		const attachment = { id: "saved-image", name: "原附件.png", data: "aW1hZ2U=", mimeType: "image/png" };
		const props = makeProps({
			prompt: "刷新前的冻结正文",
			...(native ? { agentId: "codex" as const, usesNativeChat: true } : {}),
			creatingTaskName: "冻结名称",
			images: [attachment],
			onCreate: vi.fn(() => "fresh"),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("创建任务")?.click());
		const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		const pending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key);
		if (!pending) throw new Error("缺少待确认镜像");
		pending.request.newTaskCard.taskSubtitle = "冻结发现";
		creationBrowserRecovery.savePendingTaskEditorCreationSubmission(key, pending);
		await act(async () => root.unmount());
		root = createRoot(container);
		readDraft.mockResolvedValue(null);
		let confirm!: (status: TaskEditorCreationSubmissionStatus) => void;
		vi.mocked(creationQueries.submitTaskEditorCreation).mockImplementation(
			async () =>
				new Promise((resolve) => {
					confirm = resolve;
				}),
		);
		const reloadedProps = makeProps({ onImagesChange: vi.fn(), onCreatingTaskNameChange: vi.fn() });
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ControlledCreationRecoveryEditor input={reloadedProps} />
				</TooltipProvider>,
			),
		);
		await act(async () => window.dispatchEvent(new Event("online")));
		expect(getPromptTextarea().value).toBe("刷新前的冻结正文");
		expect(document.querySelector<HTMLInputElement>('input[aria-label="任务副标题"]')?.value).toBe("冻结发现");
		if (native) {
			expect(document.querySelectorAll<HTMLInputElement>('input[name^="codex-transport-"]')[1]?.checked).toBe(true);
			expect(pending.request.newTaskCard.initialSessionTransport).toBe("codex_app_server_subprocess");
		}
		expect(reloadedProps.onCreatingTaskNameChange).toHaveBeenCalledWith("冻结名称");
		expect(reloadedProps.onImagesChange).toHaveBeenCalledWith([attachment]);
		expect(creationQueries.submitTaskEditorCreation).toHaveBeenCalledExactlyOnceWith(
			pending.workspaceId,
			pending.request,
		);
		await act(async () => confirm(creationStatus(pending.request)));
		expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key)).toBeNull();
		expect(reloadedProps.onOpenChange).toHaveBeenCalledWith(false);
	});

	it("补送一轮失败后普通轮询不反复重投，online 才开启下一轮", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const confirm = vi
			.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence")
			.mockRejectedValue(new Error("仍未送达"));
		const props = makeProps({ prompt: "等待连接恢复", onCreate: vi.fn(() => "bound") });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("创建任务")?.click());
		expect(confirm).toHaveBeenCalledTimes(1);
		vi.useFakeTimers();
		try {
			await act(async () => {
				await vi.advanceTimersByTimeAsync(15000);
			});
			expect(confirm).toHaveBeenCalledTimes(1);
			await act(async () => window.dispatchEvent(new Event("online")));
			expect(confirm).toHaveBeenCalledTimes(2);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(15000);
			});
			expect(confirm).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["新增关系", "撤销关系", "无效详情"] as const)("迟到保存确认保留提交后的%s草稿", async (kind) => {
		const actualHook = relationModelingHooks.useReferenceRelationModelingEditor;
		let controller!: ReturnType<typeof actualHook>;
		vi.spyOn(relationModelingHooks, "useReferenceRelationModelingEditor").mockImplementation((input) => {
			controller = actualHook(input);
			return controller;
		});
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
			new Error("确认超时"),
		);
		const props = makeProps({ prompt: "已经发送的正文", onCreate: vi.fn(() => "rels1") });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("创建任务")?.click());
		const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		const pending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key);
		if (!pending) throw new Error("缺少待确认镜像");
		const relation = restoredCreationDraft("project-1").referenceRelationDrafts[0];
		if (!relation) throw new Error("缺少隔离关系草稿");
		await act(async () => {
			if (kind === "新增关系") controller.addDraft(relation);
			else if (kind === "撤销关系")
				controller.updateDraft({
					relationRevocations: [
						{
							relationId: "later-revocation",
							expectedAssertedRelationStateVersion: 1,
							relationAssertionRevocationReason: "relation_was_incorrect",
						},
					],
				});
			else
				controller.updateDraft({
					invalidReferenceRelationDetailsFormsByDraftId: {
						"later-details": {
							...EMPTY_ADD_REFERENCE_RELATION_DIALOG_DRAFT,
							currentTaskIsStatementSubject: true,
							relationAssertionEvidencePointersOnePerLineText: "后来填写但尚无效的详情",
						},
					},
				});
		});
		const laterRelationDraft = controller.readLatestDraft();
		vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockResolvedValue(
			creationStatus(pending.request),
		);
		await act(async () => window.dispatchEvent(new Event("online")));
		expect(controller.readLatestDraft()).toEqual(laterRelationDraft);
		expect(props.onOpenChange).not.toHaveBeenCalled();
		expect(getPromptTextarea().value).toBe("已经发送的正文");
	});

	it("明确放弃批量剩余项后重新打开不会恢复旧列表", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		const props = makeProps({
			prompt: "- 第一张已保存\n- 第二张待创建",
			onCreate: vi.fn().mockReturnValueOnce("bat01").mockReturnValue(null),
		});
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("Split into 2 tasks")?.click());
		await act(async () => findButtonByText("Create 2 tasks")?.click());
		await act(async () => findCloseButton()?.click());
		await act(async () => findButtonByText("放弃更改")?.click());
		await render({ ...props, open: false, prompt: "" });
		await render({ ...props, prompt: "" });
		expect(
			localStorage.getItem(
				`${creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1")}:remaining-batch-prompts`,
			),
		).toBeNull();
		expect(document.querySelector<HTMLInputElement>('input[value="第二张待创建"]')).toBeNull();
	});
	it("放弃批量草稿仍保留已发送身份，迟到确认不能恢复列表或关闭新草稿", async () => {
		const { resolveDraftRead } = prepareDeferredRelationDraftRead();
		vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
			new Error("保存确认超时"),
		);
		const props = makeProps({ prompt: "- 第一张尚未确认\n- 第二张尚未发送", onCreate: vi.fn(() => "sent1") });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("Split into 2 tasks")?.click());
		await act(async () => findButtonByText("Create 2 tasks")?.click());
		const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		const originalPending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key);
		if (!originalPending) throw new Error("缺少已发送的原请求");
		await act(async () => findCloseButton()?.click());
		await act(async () => findButtonByText("放弃更改")?.click());
		expect(localStorage.getItem(`${key}:remaining-batch-prompts`)).toBeNull();
		expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key)).toMatchObject({
			request: originalPending.request,
			editorDraftWasExplicitlyDiscarded: true,
			batchPromptsAfterCurrentCard: null,
		});
		await render({ ...props, open: false, prompt: "" });
		vi.mocked(props.onOpenChange).mockClear();
		vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockResolvedValue(
			creationStatus(originalPending.request),
		);
		await render({ ...props, prompt: "明确放弃后新填的正文" });
		expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key)).toBeNull();
		expect(getPromptTextarea().value).toBe("明确放弃后新填的正文");
		expect(props.onOpenChange).not.toHaveBeenCalled();
		expect(props.onCreate).toHaveBeenCalledTimes(1);
	});

	it("刷新后的原请求补证不覆盖已有的新正文和名称", async () => {
		const { resolveDraftRead, readDraft } = prepareDeferredRelationDraftRead();
		vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
			new Error("确认超时"),
		);
		const props = makeProps({ prompt: "冻结的原正文", onCreate: vi.fn(() => "later") });
		await render(props);
		await act(async () => resolveDraftRead(null));
		await act(async () => findButtonByText("创建任务")?.click());
		const key = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
		const pending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key);
		if (!pending) throw new Error("缺少待确认镜像");
		await act(async () => root.unmount());
		root = createRoot(container);
		readDraft.mockResolvedValue(null);
		vi.mocked(creationQueries.readTaskEditorCreationSubmissionStatus).mockResolvedValue(
			creationStatus(pending.request),
		);
		const reloadedProps = makeProps({ prompt: "后来填写的新正文", creatingTaskName: "后来填写的新名称" });
		await render(reloadedProps);
		expect(getPromptTextarea().value).toBe("后来填写的新正文");
		expect(reloadedProps.onOpenChange).not.toHaveBeenCalled();
		expect(reloadedProps.onImagesChange).not.toHaveBeenCalled();
		expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(key)).toBeNull();
	});

	it("标题首行右侧同行实时显示当前所选所属项目的可读名称，并在切换项目后立即更新", async () => {
		localStorage.clear();
		vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
		vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });

		function SelectableProjectHarness() {
			const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>("ws-alpha");
			return (
				<TaskEditorDialog
					{...makeProps({
						workspaceId: selectedWorkspaceId,
						editorSessionWorkspaceId: "ws-alpha",
						taskCreationTargetProjectField: {
							taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
							selectableProjects: [
								{ workspaceId: "ws-alpha", projectName: "Alpha 项目" },
								{ workspaceId: "ws-beta", projectName: "Beta 项目" },
							],
							selectedTargetWorkspaceId: selectedWorkspaceId,
							onSelectTargetWorkspaceId: setSelectedWorkspaceId,
						},
					})}
				/>
			);
		}

		await act(async () => {
			root.render(
				<TooltipProvider>
					<SelectableProjectHarness />
				</TooltipProvider>,
			);
		});
		// 等 TaskPromptComposer 首帧 rAF 自动聚焦完成，避免聚焦正文框时触发 Radix Popover 的 onFocusOutside。
		await act(async () => {
			await new Promise<void>((resolve) => {
				window.requestAnimationFrame(() => resolve());
			});
		});

		const titleEl = document.body.querySelector("h2");
		const ownershipEl = document.body.querySelector('[data-floating-form-ownership-label=""]');
		expect(titleEl?.textContent).toBe("创建任务");
		expect(titleEl?.parentElement).toBe(ownershipEl?.parentElement);
		expect(ownershipEl?.textContent).toBe("Alpha 项目");

		// 打开所属项目下拉并切到 Beta 项目
		const projectField = document.body.querySelector<HTMLElement>(
			'[data-testid="task-creation-target-project-field"]',
		);
		const projectTrigger = projectField?.querySelector<HTMLButtonElement>("button");
		expect(projectTrigger).not.toBeNull();
		await act(async () => {
			projectTrigger?.click();
		});
		const betaOption = Array.from(document.body.querySelectorAll('[role="option"], button')).find((element) =>
			element.textContent?.includes("Beta 项目"),
		) as HTMLElement | undefined;
		expect(betaOption).toBeDefined();
		await act(async () => {
			betaOption?.click();
		});

		expect(document.body.querySelector('[data-floating-form-ownership-label=""]')?.textContent).toBe("Beta 项目");
	});

	it("方案 A：提交时自动收起，含关系时等待 cardPersisted 与 relationsCompleted 达成后关闭（不阻塞于 Agent 启动）", async () => {
		vi.useFakeTimers();
		try {
			vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
			vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
			const statusQueue: TaskEditorCreationSubmissionStatus[] = [];
			let submittedRequest: TaskEditorCreationSubmissionRequest | null = null;
			vi.spyOn(creationQueries, "submitTaskEditorCreation").mockImplementationOnce(async (workspaceId, request) => {
				submittedRequest = request;
				const initial: TaskEditorCreationSubmissionStatus = {
					...creationStatus(request, workspaceId),
					cardPersisted: true,
					relationsCompleted: false,
					phase: "saving_relations",
					lastError: null,
					recoveryCondition: null,
				};
				statusQueue.push({
					...initial,
					cardPersisted: true,
					relationsCompleted: true,
					startRequested: true,
					startCompleted: false,
					phase: "starting_agent",
				});
				return initial;
			});
			let readCallsForThisSubmission = 0;
			vi.spyOn(creationQueries, "readTaskEditorCreationSubmissionStatus").mockImplementation(
				async (_workspaceId, submissionId) => {
					if (!submittedRequest || submissionId !== submittedRequest.submissionId) return null;
					readCallsForThisSubmission += 1;
					return statusQueue.shift() ?? null;
				},
			);

			const onOpenChange = vi.fn();
			const onTaskCreationCardPersisted = vi.fn();
			const onOpenCreatedTaskWithRelations = vi.fn();
			const props = makeProps({
				prompt: "带关联关系的启动任务",
				onCreate: vi.fn(() => "abcde"),
				onOpenChange,
				onTaskCreationCardPersisted,
				onOpenCreatedTaskWithRelations,
				onCreateStartAndOpen: vi.fn(),
			});
			await render(props);

			await dispatchDocumentKeyDown({ key: "Enter", code: "Enter", altKey: true, shiftKey: true });

			const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
			// 提交期间自动收起，卡片已落盘即刻回调并清理 pending 键，但关系未落盘前不关闭窗口。
			expect(dialog?.getAttribute("data-collapsed")).toBe("true");
			expect(onTaskCreationCardPersisted).toHaveBeenCalledTimes(1);
			expect(
				creationBrowserRecovery.readPendingTaskEditorCreationSubmission(
					creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1"),
				),
			).toBeNull();
			expect(onOpenChange).not.toHaveBeenCalledWith(false);
			expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
				"正在保存任务关系",
			);

			// 轮询到 relationsCompleted === true（即使后端仍在 starting_agent）立即关闭窗口并打开详情。
			await act(async () => {
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(readCallsForThisSubmission).toBe(1);
			expect(document.body.querySelector('[role="alert"]')?.textContent ?? null).toBeNull();
			expect(onOpenChange).toHaveBeenCalledWith(false);
			expect(onOpenCreatedTaskWithRelations).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("卡片已保存但关联关系进入阻滞态时：自动展开报错、不关闭，且清空原草稿防止重复建卡", async () => {
		vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
		vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
		vi.spyOn(creationQueries, "submitTaskEditorCreation").mockImplementationOnce(async (workspaceId, request) => ({
			...creationStatus(request, workspaceId),
			cardPersisted: true,
			relationsCompleted: false,
			phase: "waiting_for_dependency",
			lastError: "关系账本暂时不可写",
			recoveryCondition: "等待账本恢复",
		}));

		const onOpenChange = vi.fn();
		const onTaskCreationCardPersisted = vi.fn();
		function ControlledPromptHarness() {
			const [prompt, setPrompt] = useState("关系受阻任务");
			return (
				<TaskEditorDialog
					{...makeProps({
						prompt,
						onPromptChange: setPrompt,
						onCreate: vi.fn(() => "abcde"),
						onOpenChange,
						onTaskCreationCardPersisted,
					})}
				/>
			);
		}
		await act(async () => {
			root.render(
				<TooltipProvider>
					<ControlledPromptHarness />
				</TooltipProvider>,
			);
		});

		await act(async () => {
			findButtonByText("创建任务")?.click();
		});

		const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
		expect(onTaskCreationCardPersisted).toHaveBeenCalledTimes(1);
		expect(onOpenChange).not.toHaveBeenCalledWith(false);
		expect(dialog?.getAttribute("data-collapsed")).toBe("false");
		expect(
			document.body.querySelector('[data-floating-form-submission-bar=""]')?.getAttribute("data-submission-status"),
		).toBe("failed");
		expect(document.body.textContent).toContain("关联关系尚未完成");
		expect(document.body.textContent).toContain("请勿重复提交");
		// 原草稿已清空，无法再次点击提交创建第二张卡。
		expect(getPromptTextarea().value).toBe("");
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
	});

	it("断线恢复期间在 cardPersisted 且 phase=saving_card/saving_relations 等待关系完成时锁住提交并正常完成", async () => {
		localStorage.clear();
		vi.useFakeTimers();
		try {
			vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
			vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
			// 先走一次真实提交并让首次确认失败，以在 localStorage 留下完全符合 schema 与 inputSnapshot 的待恢复提交。
			vi.spyOn(creationBrowserRecovery, "confirmTaskEditorCreationCardPersistence").mockRejectedValueOnce(
				new Error("首轮断线"),
			);
			const initialProps = makeProps({
				prompt: "恢复中任务正文",
				onCreate: vi.fn(() => "rec01"),
			});
			await render(initialProps);
			await act(async () => {
				findButtonByText("创建任务")?.click();
			});
			const pendingKey = creationBrowserRecovery.taskEditorPendingCreationStorageKey("project-1");
			const savedPending = creationBrowserRecovery.readPendingTaskEditorCreationSubmission(pendingKey);
			expect(savedPending).not.toBeNull();
			if (!savedPending) throw new Error("缺少待恢复提交");

			// 卸载后模拟页面刷新重挂载：前 2 次查状态（reconcile 首次 + confirm 首次）返回 cardPersisted=true、relationsCompleted=false、phase="saving_card" 瞬态窗口，第 3 次返回 relationsCompleted=true。
			await act(async () => {
				root.unmount();
			});
			root = createRoot(container);

			let pollCount = 0;
			vi.spyOn(creationQueries, "readTaskEditorCreationSubmissionStatus").mockImplementation(
				async (workspaceId, submissionId) => {
					if (submissionId !== savedPending.request.submissionId) return null;
					pollCount += 1;
					if (pollCount <= 2) {
						return {
							...creationStatus(savedPending.request, workspaceId),
							cardPersisted: true,
							relationsCompleted: false,
							phase: "saving_card",
						};
					}
					return {
						...creationStatus(savedPending.request, workspaceId),
						cardPersisted: true,
						relationsCompleted: true,
						phase: "completed",
					};
				},
			);

			const onCreate = vi.fn(() => "dup-should-not-happen");
			const onOpenChange = vi.fn();
			const onTaskCreationCardPersisted = vi.fn();
			await render(
				makeProps({
					prompt: "恢复中任务正文",
					onCreate,
					onOpenChange,
					onTaskCreationCardPersisted,
				}),
			);

			// 恢复等待关系完成期间：已通知卡落盘并清理 pending 键，但提交按钮锁定、不能重复建卡。
			expect(onTaskCreationCardPersisted).toHaveBeenCalledTimes(1);
			expect(creationBrowserRecovery.readPendingTaskEditorCreationSubmission(pendingKey)).toBeNull();
			expect(findButtonByText("创建任务")?.disabled).toBe(true);
			await act(async () => {
				findButtonByText("创建任务")?.click();
			});
			expect(onCreate).not.toHaveBeenCalled();

			// 下一拍轮询返回 relationsCompleted=true 后正常关闭。
			await act(async () => {
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(pollCount).toBe(3);
			expect(onOpenChange).toHaveBeenCalledWith(false);
		} finally {
			localStorage.clear();
			vi.useRealTimers();
		}
	});

	it("批量创建（Multi 模式）命中前置关系草稿守卫时自动清理 running 进度并保持表单展开", async () => {
		localStorage.clear();
		try {
			vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
			vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
			await render(
				makeProps({
					prompt: "- 批量第一条\n- 批量第二条",
					onCreateMultiple: vi.fn(() => []),
				}),
			);

			// 在单任务模式打开关系表单并留下未提交草稿，再切到 Multi 模式提交。
			const relationToggle = Array.from(document.body.querySelectorAll("button")).find((button) =>
				button.textContent?.includes("任务关系"),
			);
			if (relationToggle) {
				await act(async () => {
					relationToggle.click();
				});
			}
			const addRelationButton = Array.from(document.body.querySelectorAll("button")).find((button) =>
				button.textContent?.includes("添加引用关系"),
			);
			if (addRelationButton) {
				await act(async () => {
					addRelationButton.click();
				});
			}

			await act(async () => {
				findButtonByText("Split into 2 tasks")?.click();
			});
			await act(async () => {
				findButtonByText("Create 2 tasks")?.click();
			});

			const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
			expect(dialog?.getAttribute("data-collapsed")).toBe("false");
			expect(document.body.querySelector('[data-floating-form-submission-bar=""]')).toBeNull();
		} finally {
			localStorage.clear();
		}
	});
});

/**
 * 逐字输入已下沉为对话框本地 state（A-P0-1）：不再每次按键都经 `onPromptChange` 打到
 * `App` 根节点连同整棵卡片树重渲。下面几例钉住这次下沉的三条不变量——不逐键上抛、
 * 失焦上抛、以及提交时必须把最新草稿交出去（否则用户刚敲完就点提交会丢掉最后一段）。
 */
describe("TaskEditorDialog prompt draft ownership", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		if (typeof globalThis.ResizeObserver === "undefined") {
			globalThis.ResizeObserver = class {
				observe(): void {}
				unobserve(): void {}
				disconnect(): void {}
			} as unknown as typeof ResizeObserver;
		}
		Element.prototype.scrollIntoView ??= () => {};
		Element.prototype.hasPointerCapture ??= () => false;
		Element.prototype.setPointerCapture ??= () => {};
		Element.prototype.releasePointerCapture ??= () => {};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				status: 200,
				json: async () => ({}),
				text: async () => "{}",
			})),
		);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.unstubAllGlobals();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function getPromptTextarea(): HTMLTextAreaElement {
		const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="任务正文"]');
		if (!textarea) {
			throw new Error("Expected the prompt textarea to be rendered.");
		}
		return textarea;
	}

	// React 受控 textarea：直接赋值不触发 onChange，需走原生 setter + input 事件。
	async function typeIntoPrompt(value: string): Promise<void> {
		const textarea = getPromptTextarea();
		const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		await act(async () => {
			setter?.call(textarea, value);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	it("does not push every keystroke up to the parent", async () => {
		const onPromptChange = vi.fn();
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ onPromptChange })} />);
		});

		for (const value of ["F", "Fi", "Fix", "Fix ", "Fix t", "Fix th", "Fix the"]) {
			await typeIntoPrompt(value);
		}

		expect(onPromptChange).not.toHaveBeenCalled();
		expect(getPromptTextarea().value).toBe("Fix the");
	});

	it("pushes the draft up on blur", async () => {
		const onPromptChange = vi.fn();
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ onPromptChange })} />);
		});

		await typeIntoPrompt("Fix the bug");
		expect(onPromptChange).not.toHaveBeenCalled();

		// React 的 onBlur 由委托在 root 上的 focusout 合成，派发不冒泡的 blur 事件到不了它。
		await act(async () => {
			getPromptTextarea().focus();
			getPromptTextarea().blur();
		});

		expect(onPromptChange).toHaveBeenCalledWith("Fix the bug");
	});

	it("hands the newest draft to onCreate even when the textarea never lost focus", async () => {
		// 回归保护：提交那一刻父层 state 必然落后一拍，若不经 promptOverride 显式交接，
		// 「敲完直接点 Create」会用上一次上抛的旧文本建卡。
		const onCreate: Props["onCreate"] = vi.fn(() => "task-1");
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ onCreate, prompt: "" })} />);
		});

		await typeIntoPrompt("Ship the fix");

		await act(async () => {
			findButtonByText("创建任务")?.click();
		});

		expect(onCreate).toHaveBeenCalledTimes(1);
		expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ promptOverride: "Ship the fix" }));
	});

	it("adopts a prompt value changed by the parent (reopening on a different task)", async () => {
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ prompt: "First task body" })} />);
		});
		expect(getPromptTextarea().value).toBe("First task body");

		await typeIntoPrompt("Locally edited body");
		expect(getPromptTextarea().value).toBe("Locally edited body");

		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ prompt: "Second task body" })} />);
		});

		expect(getPromptTextarea().value).toBe("Second task body");
	});

	// 对话框关闭后组件仍保持挂载（App 无条件渲染 <TaskEditorDialog open={...}/>），
	// 所以「关闭」必须同时做两件事：把本地草稿拉回父层当前值、并让挂起的停顿上抛失效。
	// 下面三例分别钉住这两条以及它们不能误伤的既有行为。
	async function waitPastIdlePropagation(): Promise<void> {
		await act(async () => {
			await new Promise((resolve) => {
				// 需真实超过 PROMPT_DRAFT_IDLE_PROPAGATION_DELAY_MS（1500ms）。
				setTimeout(resolve, 1800);
			});
		});
	}

	it("does not write the submitted prompt back to the parent after the dialog closed", async () => {
		// 回归保护：提交后父层 newTaskPrompt 本就是空串，setNewTaskPrompt("") 被 React bail out、
		// prop 不变，渲染期 prop 同步无从触发。若挂起的停顿上抛不受 open 约束，它会在关闭之后
		// 才 fire，把已提交的文本写回父层——下次打开 New task 就是幽灵内容，再点一次 Create 即重复建卡。
		const onPromptChange = vi.fn();
		const onCreate: Props["onCreate"] = vi.fn(() => "task-1");
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ onPromptChange, onCreate, prompt: "" })} />);
		});

		await typeIntoPrompt("Ship the fix");
		await act(async () => {
			findButtonByText("创建任务")?.click();
		});

		// create 路径关闭：open 翻 false，而父层 prompt 依旧是空串。
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ onPromptChange, onCreate, prompt: "", open: false })} />);
		});

		await waitPastIdlePropagation();

		expect(onPromptChange).not.toHaveBeenCalled();
	});

	it("still propagates the draft after an idle pause while the dialog is open", async () => {
		// 守住崩溃兜底：给去抖回调加 open 守卫不能顺手把「停顿即上抛」杀掉，
		// 否则编辑模式的草稿写盘会永远等不到内容。
		const onPromptChange = vi.fn();
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ onPromptChange, prompt: "" })} />);
		});

		await typeIntoPrompt("Typed but never blurred");
		expect(onPromptChange).not.toHaveBeenCalled();

		await waitPastIdlePropagation();

		expect(onPromptChange).toHaveBeenCalledWith("Typed but never blurred");
	});

	it("restores the parent prompt into the local draft when an edit dialog is reopened", async () => {
		// 守住关闭同步不能吃掉编辑模式的正文：重新打开同一张卡时应看到父层正文，
		// 而不是上次未提交的本地草稿。
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ taskEditorMode: "edit", prompt: "Original body" })} />);
		});
		expect(getPromptTextarea().value).toBe("Original body");

		await typeIntoPrompt("Abandoned local edit");
		expect(getPromptTextarea().value).toBe("Abandoned local edit");

		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ taskEditorMode: "edit", prompt: "", open: false })} />);
		});
		await act(async () => {
			root.render(<TaskEditorDialog {...makeProps({ taskEditorMode: "edit", prompt: "Original body" })} />);
		});

		expect(getPromptTextarea().value).toBe("Original body");
	});

	it("blocks submission until Reuse behavior is chosen after entering a Session ID and unlocks once confirmed", async () => {
		const sessionUuid = "11111111-2222-4333-8444-555555555555";
		const onCreate: Props["onCreate"] = vi.fn(() => "task-1");
		function ControlledEditor() {
			const [agentId, setAgentId] = useState<RuntimeAgentId | undefined>("antigravity");
			const [sessionInit, setSessionInit] = useState<Props["taskAgentSessionInitialization"]>(undefined);
			return (
				<TaskEditorDialog
					{...makeProps({
						prompt: "Continue existing work",
						agentId,
						defaultAgentId: "antigravity",
						onAgentIdChange: setAgentId,
						taskAgentSessionInitialization: sessionInit,
						onTaskAgentSessionInitializationChange: setSessionInit,
						onCreate,
					})}
				/>
			);
		}
		await act(async () => {
			root.render(
				<TooltipProvider>
					<ControlledEditor />
				</TooltipProvider>,
			);
		});

		// 展开「会话上下文」设置项（摘要行默认显示「全新会话」）
		const sessionInitSection = document.body.querySelector<HTMLElement>(
			'[data-task-editor-setting="session_initialization"]',
		);
		expect(sessionInitSection).not.toBeNull();
		const expandTrigger = sessionInitSection?.querySelector<HTMLButtonElement>("button");
		if (
			expandTrigger &&
			!sessionInitSection?.querySelector('input[placeholder="Leave blank to start a new session"]')
		) {
			await act(async () => {
				expandTrigger.click();
			});
		}

		// Session ID 为空时不显示 Reuse behavior 高亮选择框
		const sessionIdInput = document.body.querySelector<HTMLInputElement>(
			'input[placeholder="Leave blank to start a new session"]',
		);
		expect(sessionIdInput).not.toBeNull();
		expect(document.body.querySelector('[data-testid="task-session-reuse-behavior-box"]')).toBeNull();

		// 填入有效 UUID 后自动弹出确认弹窗
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			if (sessionIdInput) {
				setter?.call(sessionIdInput, sessionUuid);
				sessionIdInput.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		const dialogCloseButton = document.body.querySelector<HTMLButtonElement>(
			'[role="dialog"] button[aria-label="Close"]',
		);
		expect(dialogCloseButton).not.toBeNull();

		// 关闭弹窗不做选择：主提交按钮被禁用且底部出现明确橙色提示
		await act(async () => {
			dialogCloseButton?.click();
		});
		expect(findButtonByText("创建任务")?.disabled).toBe(true);
		expect(
			document.body.querySelector('[data-testid="task-session-initialization-reuse-mode-pending-footer-reason"]')
				?.textContent,
		).toContain("选择 Resume 或 Fork");

		// 在内联橙色高亮框中点选 Fork 后立即解除阻塞并切换为已确认高亮态
		const forkRadio = [
			...document.body.querySelectorAll<HTMLButtonElement>(
				'[data-testid="task-session-reuse-behavior-box"] [role="radio"]',
			),
		][1];
		expect(forkRadio).not.toBeNull();

		// 阻塞期间即使点击「隐藏会话上下文」，该栏目依然保持展开可见，防止提交被禁用却找不到修复入口
		const hideSessionInitButton = document.body.querySelector<HTMLButtonElement>(
			'button[aria-label="隐藏会话上下文"]',
		);
		if (hideSessionInitButton) {
			await act(async () => {
				hideSessionInitButton.click();
			});
			expect(
				document.body.querySelector<HTMLElement>('[data-task-editor-setting="session_initialization"]')?.hidden,
			).toBe(false);
		}

		await act(async () => {
			forkRadio?.click();
		});
		expect(findButtonByText("创建任务")?.disabled).toBe(false);
		expect(
			document.body.querySelector('[data-testid="task-session-initialization-reuse-mode-pending-footer-reason"]'),
		).toBeNull();
		expect(
			document.body
				.querySelector('[data-testid="task-session-reuse-behavior-box"]')
				?.getAttribute("data-reuse-behavior-state"),
		).toBe("confirmed");
	});

	it("preserves existing session initialization and blocks saving when an edited Session ID is truncated to 35 chars", async () => {
		const sessionUuid = "11111111-2222-4333-8444-555555555555";
		const onSessionInitChange = vi.fn();
		function ControlledEditDialog() {
			const [agentId, setAgentId] = useState<RuntimeAgentId | undefined>("claude");
			const [sessionInit, setSessionInit] = useState<Props["taskAgentSessionInitialization"]>({
				sourceAgentId: "claude",
				sourceSessionId: sessionUuid,
				sourceSessionReuseMode: "resume_existing_session",
			});
			return (
				<TaskEditorDialog
					{...makeProps({
						taskEditorMode: "edit",
						prompt: "Existing backlog prompt",
						agentId,
						defaultAgentId: "claude",
						onAgentIdChange: setAgentId,
						taskAgentSessionInitialization: sessionInit,
						onTaskAgentSessionInitializationChange: (next) => {
							onSessionInitChange(next);
							setSessionInit(next);
						},
					})}
				/>
			);
		}
		await act(async () => {
			root.render(
				<TooltipProvider>
					<ControlledEditDialog />
				</TooltipProvider>,
			);
		});

		const sessionInitSection = document.body.querySelector<HTMLElement>(
			'[data-task-editor-setting="session_initialization"]',
		);
		const expandTrigger = sessionInitSection?.querySelector<HTMLButtonElement>("button");
		if (
			expandTrigger &&
			!sessionInitSection?.querySelector('input[placeholder="Leave blank to start a new session"]')
		) {
			await act(async () => {
				expandTrigger.click();
			});
		}

		const sessionIdInput = document.body.querySelector<HTMLInputElement>(
			'input[placeholder="Leave blank to start a new session"]',
		);
		expect(sessionIdInput?.value).toBe(sessionUuid);
		expect(findButtonByText("保存更改")?.disabled).toBe(false);

		// 误删最后 1 个字符变成 35 位：绝不清空父层已有绑定，且禁用「保存更改」
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			if (sessionIdInput) {
				setter?.call(sessionIdInput, sessionUuid.slice(0, -1));
				sessionIdInput.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		expect(onSessionInitChange).not.toHaveBeenCalled();
		expect(findButtonByText("保存更改")?.disabled).toBe(true);
		expect(
			document.body.querySelector('[data-testid="task-session-initialization-reuse-mode-pending-footer-reason"]')
				?.textContent,
		).toContain("不是完整 UUID");

		// 点击页脚「定位到会话上下文」时应聚焦到 Session ID 输入框，而不是栏目顶部的「收起会话上下文」按钮
		const locateButton = findButtonByText("定位到会话上下文");
		expect(locateButton).not.toBeUndefined();
		await act(async () => {
			locateButton?.click();
			await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
		});
		expect(document.activeElement).toBe(sessionIdInput);

		// 补回最后 1 个字符：直接解除阻塞并恢复可保存
		await act(async () => {
			if (sessionIdInput) {
				setter?.call(sessionIdInput, sessionUuid);
				sessionIdInput.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		expect(onSessionInitChange).not.toHaveBeenCalled();
		expect(findButtonByText("保存更改")?.disabled).toBe(false);
	});

	it("aborts in-flight async creation when a pending Session ID is entered before persistence starts", async () => {
		const sessionUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		vi.spyOn(relationModelingQueries, "readRelationModelingEditorDraft").mockResolvedValue(null);
		vi.spyOn(relationModelingQueries, "persistRelationModelingEditorDraft").mockResolvedValue({ saved: true });
		vi.spyOn(relationModelingQueries, "readRelationModelingPreview").mockResolvedValue({
			rootWorkUnitKey: "pending-task-creation",
			workUnits: [],
			relations: [],
			truncated: false,
			projectedThroughGlobalCommittedEventSequence: 0,
		});
		let resolvePrefetch: (() => void) | null = null;
		vi.mocked(taskIdPrefetch.ensureOneRuntimeAllocatedTaskIdReadyForTaskEditorSubmission).mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolvePrefetch = resolve;
				}),
		);
		const onCreate: Props["onCreate"] = vi.fn(() => "task-1");
		function ControlledCreateDialog() {
			const [agentId, setAgentId] = useState<RuntimeAgentId | undefined>("antigravity");
			const [sessionInit, setSessionInit] = useState<Props["taskAgentSessionInitialization"]>(undefined);
			return (
				<TaskEditorDialog
					{...makeProps({
						prompt: "Async creation task",
						agentId,
						defaultAgentId: "antigravity",
						onAgentIdChange: setAgentId,
						taskAgentSessionInitialization: sessionInit,
						onTaskAgentSessionInitializationChange: setSessionInit,
						onCreate,
					})}
				/>
			);
		}
		await act(async () => {
			root.render(
				<TooltipProvider>
					<ControlledCreateDialog />
				</TooltipProvider>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		const sessionInitSection = document.body.querySelector<HTMLElement>(
			'[data-task-editor-setting="session_initialization"]',
		);
		const expandTrigger = sessionInitSection?.querySelector<HTMLButtonElement>("button");
		if (
			expandTrigger &&
			!sessionInitSection?.querySelector('input[placeholder="Leave blank to start a new session"]')
		) {
			await act(async () => {
				expandTrigger.click();
			});
		}

		// 强前置断言：点击前「创建任务」确实可点，点击后异步 ID 预取确实已启动（防假阳性）
		const createButton = findButtonByText("创建任务");
		expect(createButton?.disabled).toBe(false);
		await act(async () => {
			createButton?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(resolvePrefetch).not.toBeNull();

		const sessionIdInput = document.body.querySelector<HTMLInputElement>(
			'input[placeholder="Leave blank to start a new session"]',
		);
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			if (sessionIdInput) {
				setter?.call(sessionIdInput, sessionUuid);
				sessionIdInput.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

		// 释放挂起的异步预取：输入快照因待选阻塞键出现而变更，原建卡被中止，不调用 onCreate
		await act(async () => {
			resolvePrefetch?.();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(onCreate).not.toHaveBeenCalled();
	});

	// 这两条提示都在解释「下拉框里这个值是怎么来的」。只要下拉框显示的不是那个自动解析出来的值
});
