import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CrossProjectRecentlyActiveTaskSwitcherHostContextProvider,
	type CrossProjectRecentlyActiveTaskSwitcherHostContextValue,
} from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { ClaimProjectToThisInstanceDialog } from "@/components/peer-task-claim/claim-project-to-this-instance-dialog";
import { ClaimTaskToThisInstanceDialog } from "@/components/peer-task-claim/claim-task-to-this-instance-dialog";
import { PeerTaskClaimDialogHostProvider } from "@/components/peer-task-claim/peer-task-claim-dialog-host";
import {
	ClaimTaskToThisInstanceToolbarButton,
	TaskCardPeerInstanceOwnershipTransferNotice,
} from "@/components/peer-task-claim/task-card-peer-instance-ownership-transfer-notice";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeProjectSummary, RuntimeTaskPeerInstanceOwnershipTransfer } from "@/runtime/types";
import { describeWhyClaimingTaskFromPeerInstanceProjectIsUnavailable } from "@/utils/peer-task-claim-card-presentation";

const claimQuery = vi.hoisted(() => ({
	cancelPeerTaskReleaseAsOwningUserFromExplicitUserGesture: vi.fn(),
	readPeerTaskClaimSourceRelationNeighborhoodSnapshot: vi.fn(),
	stopPeerTaskClaimCopyReconciliationFromExplicitUserGesture: vi.fn(),
	readPeerTaskClaimRecord: vi.fn(),
	previewPeerTaskClaim: vi.fn(),
	startPeerTaskClaimFromExplicitUserGesture: vi.fn(),
	discardPeerTaskClaimFromExplicitUserGesture: vi.fn(),
	copyPeerTaskClaimAsIndependentTaskFromExplicitUserGesture: vi.fn(),
	readLocalPersistentKanbanInstanceId: vi.fn(async () => "cccccccccccc"),
	listClaimableSourceTasksOfPeerProject: vi.fn(),
	readPeerTaskClaimRecords: vi.fn(),
}));
vi.mock("@/runtime/peer-task-claim-query", () => claimQuery);

const SOURCE_INSTANCE_ID = "aaaaaaaaaaaa";
const CLAIMING_INSTANCE_ID = "bbbbbbbbbbbb";
const CLAIM_ID = "00000000-0000-4000-8000-000000000001";

function remoteProject(overrides: Partial<NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>> = {}) {
	return {
		id: `${SOURCE_INSTANCE_ID}~ws-a`,
		name: "kanban",
		path: "/a/kanban",
		taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: SOURCE_INSTANCE_ID,
			displayName: "ws-b",
			reachabilityStatus: "reachable",
			lastSuccessfulReadAtEpochMs: 1,
			grantedPermissionLevel: "operate",
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: true,
			peerProtocolVersionCompatible: true,
			...overrides,
		},
	} as unknown as RuntimeProjectSummary;
}

describe("卡片上的跨实例认领状态", () => {
	let container: HTMLDivElement;
	let root: Root;
	const onOpenTaskInProject = vi.fn();

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		onOpenTaskInProject.mockReset();
		claimQuery.readPeerTaskClaimSourceRelationNeighborhoodSnapshot.mockResolvedValue({
			state: "stored",
			snapshot: { renderedNeighborhoodSummaryText: "来源卡由 t9 派生" },
		});
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		document.body.innerHTML = "";
	});

	const render = (element: React.ReactElement, projects: RuntimeProjectSummary[] = []) => {
		const host = {
			projects,
			notificationLogByWorkspaceId: {},
			currentProjectId: null,
			isBoardScopeAllProjectsSelected: false,
			focusedTaskInProject: null,
			onOpenTaskInProject,
			onRequestPinCurrentProjectTaskToTaskPinboard: () => undefined,
			onUnpinCurrentProjectTaskFromTaskPinboard: () => undefined,
			onEditCurrentProjectTaskPinboardPinReason: () => undefined,
		} satisfies CrossProjectRecentlyActiveTaskSwitcherHostContextValue;
		act(() =>
			root.render(
				<TooltipProvider>
					<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={host}>
						<PeerTaskClaimDialogHostProvider>{element}</PeerTaskClaimDialogHostProvider>
					</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
				</TooltipProvider>,
			),
		);
	};
	const card = (transfer: RuntimeTaskPeerInstanceOwnershipTransfer) => ({
		id: "t1",
		createdAt: 1,
		taskPeerInstanceOwnershipTransfer: transfer,
	});
	const buttonWithText = (text: string) =>
		Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes(text));

	it("迁出进行中：显示正在迁到对方，本机项目里可以取消迁出（确认后才调用），远端视图里不给取消", async () => {
		claimQuery.cancelPeerTaskReleaseAsOwningUserFromExplicitUserGesture.mockResolvedValue({ outcome: "aborted" });
		const releasing = card({
			role: "releasing_to_peer_instance",
			claimId: CLAIM_ID,
			claimingPeerInstance: { persistentKanbanInstanceId: CLAIMING_INSTANCE_ID, displayName: "M2", grantId: "g" },
			phase: "frozen",
			busyStrategy: "wait_until_ready",
			requestedAtEpochMs: 1,
			lastChangedAtEpochMs: 1,
		});
		render(<TaskCardPeerInstanceOwnershipTransferNotice card={releasing} workspaceId="ws-a" readOnly={false} />);
		expect(container.textContent).toContain("正在迁到「M2」（等确认）");
		act(() => buttonWithText("取消迁出")?.click());
		expect(claimQuery.cancelPeerTaskReleaseAsOwningUserFromExplicitUserGesture).not.toHaveBeenCalled();
		await act(async () => {
			Array.from(document.querySelectorAll("button"))
				.filter((button) => button.textContent === "取消迁出")
				.at(-1)
				?.click();
		});
		expect(claimQuery.cancelPeerTaskReleaseAsOwningUserFromExplicitUserGesture).toHaveBeenCalledWith(
			"ws-a",
			CLAIM_ID,
		);
		render(
			<TaskCardPeerInstanceOwnershipTransferNotice
				card={releasing}
				workspaceId={`${SOURCE_INSTANCE_ID}~ws-a`}
				readOnly={false}
			/>,
		);
		expect(buttonWithText("取消迁出")).toBeUndefined();
	});

	it("已迁出：显示已迁到对方，点击打开迁移后的卡（本机与对方配对时）", () => {
		const claimedProject = { ...remoteProject(), id: `${CLAIMING_INSTANCE_ID}~ws-b` } as RuntimeProjectSummary;
		render(
			<TaskCardPeerInstanceOwnershipTransferNotice
				card={card({
					role: "releasing_to_peer_instance",
					claimId: CLAIM_ID,
					claimingPeerInstance: {
						persistentKanbanInstanceId: CLAIMING_INSTANCE_ID,
						displayName: "M2",
						grantId: "g",
					},
					phase: "released",
					busyStrategy: "wait_until_ready",
					requestedAtEpochMs: 1,
					lastChangedAtEpochMs: 1,
					claimedTaskOnPeerInstance: { workspaceId: "ws-b", taskId: "t1b", taskIncarnationCreatedAtEpochMs: 7 },
				})}
				workspaceId="ws-a"
				readOnly={false}
			/>,
			[claimedProject],
		);
		act(() => buttonWithText("已迁到「M2」")?.click());
		expect(onOpenTaskInProject).toHaveBeenCalledWith(`${CLAIMING_INSTANCE_ID}~ws-b`, "t1b", 7);
	});

	it("已迁出且同步了远端终态：done 显示「· 已完成」并仍可跳转；permanently_deleted 显示「· 已删除」并禁用跳转", () => {
		const claimedProject = { ...remoteProject(), id: `${CLAIMING_INSTANCE_ID}~ws-b` } as RuntimeProjectSummary;
		render(
			<TaskCardPeerInstanceOwnershipTransferNotice
				card={card({
					role: "releasing_to_peer_instance",
					claimId: CLAIM_ID,
					claimingPeerInstance: {
						persistentKanbanInstanceId: CLAIMING_INSTANCE_ID,
						displayName: "M2",
						grantId: "g",
					},
					phase: "released",
					busyStrategy: "wait_until_ready",
					requestedAtEpochMs: 1,
					lastChangedAtEpochMs: 2,
					claimedTaskOnPeerInstance: { workspaceId: "ws-b", taskId: "t1b", taskIncarnationCreatedAtEpochMs: 7 },
					claimedTaskTerminalState: {
						terminalKind: "done",
						observedAtEpochMs: 2,
						reportedByPeerInstanceId: CLAIMING_INSTANCE_ID,
						claimedTaskOnPeerInstance: { workspaceId: "ws-b", taskId: "t1b", taskIncarnationCreatedAtEpochMs: 7 },
						closureOutcome: "delivery_accepted",
						closureReason: "已合入",
						closedAtEpochMs: 2,
					},
				})}
				workspaceId="ws-a"
				readOnly={false}
			/>,
			[claimedProject],
		);
		expect(container.textContent).toContain("已迁到「M2」 · 已完成");
		act(() => buttonWithText("已迁到「M2」 · 已完成")?.click());
		expect(onOpenTaskInProject).toHaveBeenCalledWith(`${CLAIMING_INSTANCE_ID}~ws-b`, "t1b", 7);

		onOpenTaskInProject.mockReset();
		render(
			<TaskCardPeerInstanceOwnershipTransferNotice
				card={card({
					role: "releasing_to_peer_instance",
					claimId: CLAIM_ID,
					claimingPeerInstance: {
						persistentKanbanInstanceId: CLAIMING_INSTANCE_ID,
						displayName: "M2",
						grantId: "g",
					},
					phase: "released",
					busyStrategy: "wait_until_ready",
					requestedAtEpochMs: 1,
					lastChangedAtEpochMs: 3,
					claimedTaskOnPeerInstance: { workspaceId: "ws-b", taskId: "t1b", taskIncarnationCreatedAtEpochMs: 7 },
					claimedTaskTerminalState: {
						terminalKind: "permanently_deleted",
						observedAtEpochMs: 3,
						reportedByPeerInstanceId: CLAIMING_INSTANCE_ID,
						claimedTaskOnPeerInstance: { workspaceId: "ws-b", taskId: "t1b", taskIncarnationCreatedAtEpochMs: 7 },
					},
				})}
				workspaceId="ws-a"
				readOnly={false}
			/>,
			[claimedProject],
		);
		expect(container.textContent).toContain("已迁到「M2」 · 已删除");
		expect(buttonWithText("已迁到「M2」 · 已删除")).toBeUndefined();
	});

	it("从另一台设备的项目里看已迁到本机的原卡（回归样本 d7ca0）：「已迁到本机」打开本机的接续卡", async () => {
		const localProject = {
			...remoteProject(),
			id: "cline-kanban",
			owningPeerKanbanInstance: undefined,
		} as unknown as RuntimeProjectSummary;
		render(
			<TaskCardPeerInstanceOwnershipTransferNotice
				card={card({
					role: "releasing_to_peer_instance",
					claimId: CLAIM_ID,
					claimingPeerInstance: { persistentKanbanInstanceId: "cccccccccccc", displayName: "ws-b", grantId: "g" },
					phase: "released",
					busyStrategy: "wait_until_ready",
					requestedAtEpochMs: 1,
					lastChangedAtEpochMs: 1,
					claimedTaskOnPeerInstance: {
						workspaceId: "cline-kanban",
						taskId: "d7ca0",
						taskIncarnationCreatedAtEpochMs: 1796128746499,
					},
				})}
				workspaceId={`${SOURCE_INSTANCE_ID}~cline-kanban`}
				readOnly
			/>,
			[localProject, { ...remoteProject(), id: `${SOURCE_INSTANCE_ID}~cline-kanban` } as RuntimeProjectSummary],
		);
		await act(async () => {});
		act(() => buttonWithText("已迁到本机")?.click());
		expect(onOpenTaskInProject).toHaveBeenCalledWith("cline-kanban", "d7ca0", 1796128746499);
	});

	it("复制出来的卡：显示来源与对账状态；来源详情里有来源实例上的关系与停止对账，能打开来源上的卡", async () => {
		claimQuery.stopPeerTaskClaimCopyReconciliationFromExplicitUserGesture.mockResolvedValue({
			stopped: true,
			message: "已停止与来源的对账。",
		});
		render(
			<TaskCardPeerInstanceOwnershipTransferNotice
				card={card({
					role: "copied_from_peer_instance_without_release_evidence",
					claimId: CLAIM_ID,
					sourcePeerInstance: { persistentKanbanInstanceId: SOURCE_INSTANCE_ID, displayName: "ws-b" },
					sourceTask: { workspaceId: "ws-a", taskId: "t1", taskIncarnationCreatedAtEpochMs: 3 },
					claimInitiator: { initiatorKind: "web_ui_user" },
					copiedAtEpochMs: 1,
					lastChangedAtEpochMs: 1,
					sourceReconciliation: { state: "watching", changedAtEpochMs: 1, message: null, sourceAbortReason: null },
				})}
				workspaceId="ws-local"
				readOnly={false}
			/>,
			[remoteProject()],
		);
		expect(container.textContent).toContain("复制自「ws-b」");
		expect(container.textContent).toContain("正在与来源对账");
		await act(async () => buttonWithText("复制自「ws-b」")?.click());
		expect(document.body.textContent).toContain("来源卡由 t9 派生");
		act(() => buttonWithText("停止对账…")?.click());
		await act(async () => {
			Array.from(document.querySelectorAll("button"))
				.filter((button) => button.textContent === "停止对账")
				.at(-1)
				?.click();
		});
		expect(claimQuery.stopPeerTaskClaimCopyReconciliationFromExplicitUserGesture).toHaveBeenCalledWith(
			CLAIM_ID,
			"停止对账",
		);
		await act(async () => buttonWithText("复制自「ws-b」")?.click());
		act(() => buttonWithText("打开来源上的卡")?.click());
		expect(onOpenTaskInProject).toHaveBeenCalledWith(`${SOURCE_INSTANCE_ID}~ws-a`, "t1", 3);
	});

	it("「认领到本机」只出现在远端项目的卡上，按所属实例的开关与档位说明不可用的原因", () => {
		render(<ClaimTaskToThisInstanceToolbarButton card={{ id: "t1" }} workspaceId="ws-local" readOnly={false} />);
		expect(document.querySelector('[aria-label="认领到本机"]')).toBeNull();
		render(
			<ClaimTaskToThisInstanceToolbarButton
				card={{ id: "t1" }}
				workspaceId={`${SOURCE_INSTANCE_ID}~ws-a`}
				readOnly={false}
			/>,
			[remoteProject()],
		);
		expect(document.querySelector<HTMLButtonElement>('[aria-label="认领到本机"]')?.disabled).toBe(false);
		expect(
			describeWhyClaimingTaskFromPeerInstanceProjectIsUnavailable(
				remoteProject({ releasesTasksToPeerInstances: false }),
				{},
			),
		).toContain("没有开放认领");
		expect(
			describeWhyClaimingTaskFromPeerInstanceProjectIsUnavailable(
				remoteProject({ grantedPermissionLevel: "read" }),
				{},
			),
		).toContain("只读权限");
		expect(describeWhyClaimingTaskFromPeerInstanceProjectIsUnavailable(remoteProject(), {})).toBeNull();
	});

	const previewResponse = (existingOpenClaims: Array<{ taskId: string; claimId: string; phase: string }> = []) => ({
		source: {
			releasesTasksToPeerInstances: true,
			repository: {
				repositoryDirectoryName: "kanban",
				originUrlWithoutCredentials: null,
				objectFormat: "sha1",
				recognizedPrerequisiteHaveCommits: [],
			},
			tasks: [
				{
					taskId: "t1",
					found: true,
					taskIncarnationCreatedAtEpochMs: 3,
					title: "要认领的卡",
					boardColumnId: "in_progress",
					blockers: [],
					notices: [],
					estimatedTransferBytes: 4096,
					largestSources: [],
					sessions: [
						{
							taskConversationSessionId: "t1",
							role: "main",
							agentId: "claude",
							expectedContinuation: "native_resume",
							reason: "Claude 转录随材料迁移",
						},
					],
					headBranchName: null,
					taskAgentPermissionMode: "bypass_all_permission_prompts",
				},
			],
		},
		targetProjectCandidates: [{ workspaceId: "ws-local", workspacePath: "/b/kanban", matchedBy: "origin_url" }],
		selectedTargetWorkspaceId: "ws-local",
		unregisteredLocalRepositoryCandidates: [],
		selectedUnregisteredLocalRepositoryPath: null,
		cloneSuggestion: null,
		localRepositoryDiscovery: { searchedRootDirectoryPaths: [], truncated: false },
		targetDefaultTaskAgentPermissionMode: "ask_for_every_tool_use",
		existingOpenClaims,
		codexCliVersions: { source: null, target: null, differ: false },
	});
	const claimRecord = { phase: "awaiting_source_freeze", sourceWaitingFor: "等会话回到等待输入" };

	it("认领对话框：预检后选好目标发起，受理后转为进度视图；权限档位比本机宽时勾选才保留", async () => {
		claimQuery.previewPeerTaskClaim.mockResolvedValue(previewResponse());
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockResolvedValue({
			claims: [{ taskId: "t1", claimId: CLAIM_ID, reusedExistingOpenClaim: false }],
			notStarted: [],
		});
		claimQuery.readPeerTaskClaimRecord.mockResolvedValue({
			...claimRecord,
			claimId: CLAIM_ID,
			sourcePeerInstance: { persistentKanbanInstanceId: SOURCE_INSTANCE_ID, displayName: "ws-b" },
			sourceTask: { workspaceId: "ws-a", taskId: "t1", taskIncarnationCreatedAtEpochMs: 3 },
			sourceTaskTitle: "要认领的卡",
			reservedTargetTaskId: "t1",
			outcome: null,
			lastError: null,
			rejectionBlockers: [],
			notices: [],
			sessionImport: null,
			sideStoreImport: null,
			copyReconciliation: null,
		});
		await act(async () =>
			render(
				<ClaimTaskToThisInstanceDialog
					open
					onOpenChange={() => undefined}
					remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
					taskId="t1"
				/>,
			),
		);
		expect(claimQuery.previewPeerTaskClaim).toHaveBeenCalledWith(
			expect.objectContaining({
				sourcePeerInstanceId: SOURCE_INSTANCE_ID,
				sourceWorkspaceId: "ws-a",
				taskIds: ["t1"],
			}),
		);
		expect(document.body.textContent).toContain("原生续接");
		expect(document.body.textContent).toContain("保留来源卡更宽的权限档位");
		await act(async () => buttonWithText("认领到本机")?.click());
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture).toHaveBeenCalledWith(
			expect.objectContaining({
				targetWorkspaceId: "ws-local",
				busyStrategy: "wait_until_ready",
				keepSourceAgentPermissionMode: false,
			}),
		);
		expect(document.body.textContent).toContain("认领进度");
		expect(document.body.textContent).toContain("等来源停下会话、冻结材料");
		expect(buttonWithText("放弃认领")).toBeDefined();
	});

	it("认领对话框：同一张卡已有进行中的认领时直接打开那一条的进度，不再发起", async () => {
		claimQuery.previewPeerTaskClaim.mockResolvedValue(
			previewResponse([{ taskId: "t1", claimId: CLAIM_ID, phase: "commit_sent" }]),
		);
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockClear();
		await act(async () =>
			render(
				<ClaimTaskToThisInstanceDialog
					open
					onOpenChange={() => undefined}
					remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
					taskId="t1"
				/>,
			),
		);
		expect(document.body.textContent).toContain("认领进度");
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture).not.toHaveBeenCalled();
	});

	it("在别的实例的看板里看迁入卡：来源详情只给静态信息（不读本机没有的关系快照、不给停止对账）；来源就是本机时跳回本机项目", async () => {
		claimQuery.readPeerTaskClaimSourceRelationNeighborhoodSnapshot.mockClear();
		const localProject = {
			...remoteProject(),
			id: "ws-a",
			owningPeerKanbanInstance: undefined,
		} as RuntimeProjectSummary;
		const claimingProject = { ...remoteProject(), id: "dddddddddddd~ws-b" } as RuntimeProjectSummary;
		await act(async () =>
			render(
				<TaskCardPeerInstanceOwnershipTransferNotice
					card={card({
						role: "copied_from_peer_instance_without_release_evidence",
						claimId: CLAIM_ID,
						sourcePeerInstance: { persistentKanbanInstanceId: "cccccccccccc", displayName: "本机名" },
						sourceTask: { workspaceId: "ws-a", taskId: "t1", taskIncarnationCreatedAtEpochMs: 3 },
						claimInitiator: { initiatorKind: "web_ui_user" },
						copiedAtEpochMs: 1,
						lastChangedAtEpochMs: 1,
						sourceReconciliation: {
							state: "watching",
							changedAtEpochMs: 1,
							message: null,
							sourceAbortReason: null,
						},
					})}
					workspaceId="dddddddddddd~ws-b"
					readOnly={false}
				/>,
				[localProject, claimingProject],
			),
		);
		await act(async () => buttonWithText("复制自「本机名」")?.click());
		expect(claimQuery.readPeerTaskClaimSourceRelationNeighborhoodSnapshot).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("请在那台设备上查看");
		expect(buttonWithText("停止对账…")).toBeUndefined();
		act(() => buttonWithText("打开来源上的卡")?.click());
		expect(onOpenTaskInProject).toHaveBeenCalledWith("ws-a", "t1", 3);
	});

	it("远端的卡正在迁到本机：工具栏按钮与提示都能打开本机这条认领的进度", async () => {
		claimQuery.readPeerTaskClaimRecord.mockResolvedValue(null);
		const releasingToHere = {
			id: "t1",
			createdAt: 1,
			taskPeerInstanceOwnershipTransfer: {
				role: "releasing_to_peer_instance" as const,
				claimId: CLAIM_ID,
				claimingPeerInstance: { persistentKanbanInstanceId: "cccccccccccc", displayName: "本机名", grantId: "g" },
				phase: "requested" as const,
				busyStrategy: "wait_until_ready" as const,
				requestedAtEpochMs: 1,
				lastChangedAtEpochMs: 1,
			},
		};
		await act(async () =>
			render(
				<ClaimTaskToThisInstanceToolbarButton
					card={releasingToHere}
					workspaceId={`${SOURCE_INSTANCE_ID}~ws-a`}
					readOnly={false}
				/>,
				[remoteProject()],
			),
		);
		const button = document.querySelector<HTMLButtonElement>('[aria-label="查看认领进度"]');
		expect(button?.disabled).toBe(false);
		await act(async () => button?.click());
		expect(claimQuery.readPeerTaskClaimRecord).toHaveBeenCalledWith(CLAIM_ID);
		expect(document.body.textContent).toContain("本机没有这条认领的记录");
	});

	it("整项目认领：列出可认领的卡、一次预检，只发起没被挡下的卡并带上各自的代次，受理后按卡列出进度", async () => {
		claimQuery.listClaimableSourceTasksOfPeerProject.mockResolvedValue({
			tasks: [
				{ taskId: "t1", title: "一", boardColumnId: "in_progress" },
				{ taskId: "t2", title: "二", boardColumnId: "backlog" },
			],
			truncated: false,
		});
		const response = previewResponse();
		claimQuery.previewPeerTaskClaim.mockResolvedValue({
			...response,
			source: {
				...response.source,
				tasks: [
					response.source.tasks[0],
					{
						...response.source.tasks[0],
						taskId: "t2",
						taskIncarnationCreatedAtEpochMs: 5,
						blockers: [{ code: "task_shelved", message: "任务已搁置" }],
					},
				],
			},
		});
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockResolvedValue({
			claims: [{ taskId: "t1", claimId: CLAIM_ID, reusedExistingOpenClaim: false }],
			notStarted: [],
		});
		claimQuery.readPeerTaskClaimRecords.mockResolvedValue([
			{
				claimId: CLAIM_ID,
				phase: "awaiting_source_freeze",
				sourceTask: { workspaceId: "ws-a", taskId: "t1", taskIncarnationCreatedAtEpochMs: 3 },
				sourceTaskTitle: "一",
				lastError: null,
				copyReconciliation: null,
			},
		]);
		await act(async () =>
			render(
				<ClaimProjectToThisInstanceDialog
					remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
					onClose={() => undefined}
				/>,
			),
		);
		expect(document.body.textContent).toContain("1 张卡现在不能迁出");
		await act(async () => buttonWithText("认领 1 张卡到本机")?.click());
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture).toHaveBeenCalledWith(
			expect.objectContaining({
				taskIds: ["t1"],
				targetWorkspaceId: "ws-local",
				expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId: { t1: 3 },
			}),
		);
		expect(document.body.textContent).toContain("整项目认领进度");
		expect(document.body.textContent).toContain("等来源停下会话、冻结材料");
	});
});
