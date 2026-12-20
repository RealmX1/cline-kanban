import { collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries } from "@runtime-cross-project-task-switcher-entry-projection";
import { TRPCClientError } from "@trpc/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	type TaskSpotlightSearchController,
	type UseTaskSpotlightSearchControllerInput,
	useTaskSpotlightSearchController,
} from "@/hooks/use-task-spotlight-search-controller";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import type { RuntimeProjectSummary, RuntimeTaskSessionSummary } from "@/runtime/types";
import { buildTaskBoardSearchDocuments, type TaskBoardSearchDocument } from "@/search/task-board-search";
import { createTaskBoardSemanticSearchIndex } from "@/search/task-board-semantic-search";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import { collectPeerClaimEvidenceInProjectCatalog } from "@/utils/peer-task-claim-card-presentation";

vi.mock("@/runtime/task-card-action-query", () => ({ readTaskCardWithBoardColumnInWorkspace: vi.fn() }));
const readCard = vi.mocked(readTaskCardWithBoardColumnInWorkspace);
// direct 模式不触碰语义索引，mock 掉以避免加载 TensorFlow vendor。
vi.mock("@/search/task-board-semantic-search", () => ({
	createTaskBoardSemanticSearchIndex: vi.fn(async () => ({ findResults: async () => [] })),
}));

// mock 跨项目按需拉取 hook：enabled（弹层开 && 开关开）时返回预置文档，避免触碰 tRPC 客户端。
const crossProjectIndexMock = vi.hoisted(() => ({ documents: [] as TaskBoardSearchDocument[] }));
vi.mock("@/search/use-all-projects-task-search-index", () => ({
	useAllProjectsTaskSearchIndex: ({ enabled }: { enabled: boolean }) => ({
		documents: enabled ? crossProjectIndexMock.documents : [],
		status: enabled ? "ready" : "idle",
		refetch: () => {},
	}),
}));

function card(id: string, title: string, prompt: string): BoardCard {
	return { id, title, prompt, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt: 1 };
}

function createBoard(): BoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: [card("task-alpha", "Alpha task", "shared alpha work"), card("task-beta", "Beta shared", "cleanup")],
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [card("task-review", "Review task", "inspect shared")] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [card("task-done", "Done task", "shared archive")] },
		],
	};
}

function createOtherProjectBoard(): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [card("task-remote", "Remote shared", "other repo")] },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

/** 一条「agent 正在跑」的会话摘要；`activityText` 是推流每 tick 都在变的那一段。 */
function runningSessionSummary(taskId: string, activityText: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "cline",
		workspacePath: "/tmp/worktree",
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: 1,
		latestHookActivity: {
			activityText,
			toolName: null,
			toolInputSummary: null,
			finalMessage: null,
			hookEventName: null,
			notificationType: null,
			source: "cline-sdk",
		},
	} as unknown as RuntimeTaskSessionSummary;
}

/** 一条带「对话上次推进」时刻的会话摘要。 */
function sessionSummaryWithAgentConversationProgress(taskId: string, observedAtMs: number): RuntimeTaskSessionSummary {
	return {
		...runningSessionSummary(taskId, "Agent: working"),
		lastConversationProgressObservation: { observedAtMs, evidenceKind: "agent_lifecycle_hook_event" },
	} as unknown as RuntimeTaskSessionSummary;
}

/** 一条已 park 的会话摘要：facet 上就是个普通 running 三元组，只有 sidecar 能把 park 认出来。 */
function parkedSessionSummary(taskId: string, label: string | null): RuntimeTaskSessionSummary {
	return {
		...runningSessionSummary(taskId, "Agent: still working"),
		awaitingDispatchedBackgroundWork: label ? { label } : {},
	} as unknown as RuntimeTaskSessionSummary;
}

const localId = "localmachine";
const peerId = "wsainstance0";
const remoteId = `${peerId}~proj-a`;
const origin = "https://github.com/example/repo.git";

function deviceProps(
	options: {
		access?: "reachable" | "access_denied" | "unreachable";
		targetId?: string;
		sourcePhase?: "released" | "frozen" | "stale";
		arrival?: "active" | "awaiting_source_release" | "independent";
		unrelatedRepo?: boolean;
		count?: number;
	} = {},
): Partial<UseTaskSpotlightSearchControllerInput> {
	const {
		access = "reachable",
		targetId = "cbdba",
		sourcePhase = "released",
		arrival = "active",
		count = 1,
	} = options;
	const claimId = "33333333-3333-4333-8333-333333333333";
	const board = createBoard();
	const source = card("cbdba", "原始任务标题", "旧提示词");
	if (sourcePhase !== "stale")
		source.taskPeerInstanceOwnershipTransfer = {
			role: "releasing_to_peer_instance",
			phase: sourcePhase,
			claimId,
			claimingPeerInstance: { displayName: "ws-a", persistentKanbanInstanceId: peerId, grantId: "g" },
			claimedTaskOnPeerInstance: { workspaceId: "proj-a", taskId: targetId, taskIncarnationCreatedAtEpochMs: 9 },
			busyStrategy: "wait_until_ready",
			requestedAtEpochMs: 1,
			lastChangedAtEpochMs: 2,
		};
	board.columns[0]!.cards.push(source);
	const transfer: BoardCard["taskPeerInstanceOwnershipTransfer"] =
		arrival === "independent"
			? undefined
			: {
					role: "claimed_from_peer_instance",
					phase: arrival,
					claimId,
					lastChangedAtEpochMs: 3,
					sourcePeerInstance: { displayName: "M2", persistentKanbanInstanceId: localId },
					sourceTask: { workspaceId: "proj-a", taskId: "cbdba", taskIncarnationCreatedAtEpochMs: 1 },
					claimInitiator: { initiatorKind: "web_ui_user" },
				};
	const cards = Array.from({ length: count }, (_, i) => ({
		...card(i ? i.toString(16).padStart(5, "0") : targetId, i ? "Other task" : "接续卡标题", "远端提示词"),
		createdAt: 9 + i,
		taskPeerInstanceOwnershipTransfer: i === 0 ? transfer : undefined,
	}));
	const entriesInProjects = collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries({
		board: { columns: [{ id: "review", title: "Review", cards }] },
		sessionSummariesByTaskId: {},
		directoryEntriesOfSameProject: [],
		nowMs: 100,
	}).map((entry) => ({ workspaceId: remoteId, projectName: "Project A", entry }));
	const projects = [
		{
			id: "proj-a",
			name: "Project A",
			gitRemoteOriginUrl: origin,
			availability: { status: "available" },
			crossProjectTaskSwitcherEntries: [],
		},
		{
			id: remoteId,
			name: "Project A",
			gitRemoteOriginUrl: options.unrelatedRepo ? null : origin,
			availability: { status: "available" },
			crossProjectTaskSwitcherEntries: entriesInProjects.map(({ entry }) => entry),
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: peerId,
				displayName: "ws-a",
				reachabilityStatus: access,
				grantedPermissionLevel: "read",
				peerProtocolVersionCompatible: true,
			},
		},
	] as RuntimeProjectSummary[];
	return {
		projects,
		entriesInProjects,
		board,
		localPersistentKanbanInstanceId: localId,
		peerClaimEvidence: collectPeerClaimEvidenceInProjectCatalog({
			projects,
			currentProjectId: "proj-a",
			currentProjectBoard: board,
			localPersistentKanbanInstanceId: localId,
			additionalEntriesInProjects: entriesInProjects,
		}),
	};
}

describe("useTaskSpotlightSearchController", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		// 排序档与字段开关都持久化在 localStorage；同文件的用例会互相串味，必须逐例清干净。
		window.localStorage.clear();
		crossProjectIndexMock.documents = [];
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.useRealTimers();
		readCard.mockReset();
		vi.restoreAllMocks();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
			return;
		}
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
			previousActEnvironment;
	});

	function renderController(initialProps: UseTaskSpotlightSearchControllerInput): {
		get: () => TaskSpotlightSearchController;
		rerender: (nextProps: UseTaskSpotlightSearchControllerInput) => void;
	} {
		let controller: TaskSpotlightSearchController | null = null;

		function Harness(props: UseTaskSpotlightSearchControllerInput): null {
			controller = useTaskSpotlightSearchController(props);
			return null;
		}

		act(() => {
			root.render(<Harness {...initialProps} />);
		});

		return {
			get: () => {
				if (!controller) {
					throw new Error("controller not available");
				}
				return controller;
			},
			rerender: (nextProps) => {
				act(() => {
					root.render(<Harness {...nextProps} />);
				});
			},
		};
	}

	function baseProps(
		overrides: Partial<UseTaskSpotlightSearchControllerInput> = {},
	): UseTaskSpotlightSearchControllerInput {
		return {
			board: createBoard(),
			projects: [],
			entriesInProjects: [],
			localPersistentKanbanInstanceId: null,
			peerClaimEvidence: { sourceKeys: new Set(), successors: new Map() },
			currentProjectId: "proj-a",
			currentProjectName: "Project A",
			currentProjectDefaultAgentId: null,
			taskSessionSummariesByTaskId: {},
			canOpen: true,
			isBoardScopeAllProjectsSelected: false,
			crossProjectWorkspaceId: "proj-a",
			crossProjectExcludeProjectIds: new Set<string>(),
			onOpenTaskInProject: vi.fn(),
			...overrides,
		};
	}

	function found(taskCard: BoardCard, workspaceId = "proj-a") {
		return {
			taskCardLookupOutcome: "task_card_found_on_workspace_board" as const,
			taskCardSnapshot: {
				workspaceId,
				taskCard,
				boardColumnIdContainingTaskCard: "validation" as const,
				taskSessionSummaryLiveInRuntimeProcessMemory: null,
				taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
			},
		};
	}
	async function advance(ms = 300) {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});
	}

	it("All Projects 补查摘要外旧卡，完整 ID 优先于本机正文引用，保留项目和代次", async () => {
		vi.useFakeTimers();
		const props = baseProps({
			...deviceProps({ count: 0, unrelatedRepo: true }),
			isBoardScopeAllProjectsSelected: true,
		});
		props.board.columns[0]!.cards.push(card("c2c61", "引用", "涉及 049a5"));
		readCard.mockResolvedValue(found(card("049a5", "远端旧卡", "私有正文")));
		const { get, rerender } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery(" 049A5 "));
		expect(get().results.map((row) => row.document.taskId)).toEqual(["c2c61"]);
		await advance();
		rerender({ ...props, projects: [...props.projects] });
		await advance();
		expect(readCard).toHaveBeenCalledTimes(1);
		expect(readCard).toHaveBeenCalledWith(remoteId, "049a5", undefined, expect.anything());
		expect(get().results.map((row) => row.document.taskId)).toEqual(["049a5", "c2c61"]);
		expect(get().results[0]!.document).toMatchObject({ projectId: remoteId, prompt: "", columnId: "validation" });
		expect(get().activeIndex).toBe(0);
		act(() => get().openActiveResult());
		expect(props.onOpenTaskInProject).toHaveBeenCalledWith(remoteId, "049a5", 1);
	});

	it("本机及不同设备同号独立保留，部分拒绝不吞掉成功设备，不泄露错误正文", async () => {
		vi.useFakeTimers();
		const props = baseProps({
			...deviceProps({ count: 0, sourcePhase: "stale" }),
			isBoardScopeAllProjectsSelected: true,
		});
		const peer = props.projects[1]!;
		const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		props.projects = [
			...props.projects,
			{
				...peer,
				id: `${other}~proj-a`,
				owningPeerKanbanInstance: {
					...peer.owningPeerKanbanInstance!,
					persistentKanbanInstanceId: other,
					displayName: "不可读",
				},
			},
		];
		readCard.mockImplementation(async (id) => {
			if (id !== remoteId) throw new Error("敏感内容");
			return found(card("cbdba", "独立同号", ""));
		});
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		await advance();
		expect(get().results.map((r) => r.document.projectId)).toEqual(["proj-a", remoteId]);
		expect(get().unavailableDeviceNames).toEqual(["不可读"]);
	});

	it("仅补查范围内未加载的完整 ID，快速改写、关闭设备与撤权立即隔离迟到响应", async () => {
		vi.useFakeTimers();
		const props = baseProps(deviceProps({ unrelatedRepo: true, count: 0 }));
		let finishFirst!: (response: ReturnType<typeof found>) => void;
		const first = new Promise<ReturnType<typeof found>>((resolve) => {
			finishFirst = resolve;
		});
		readCard.mockReturnValueOnce(first).mockResolvedValue(found(card("50b0b", "第二张", "")));
		const { get, rerender } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		await advance();
		act(() => get().setIncludeOtherProjects(true));
		act(() => get().setQuery("049a"));
		await advance();
		expect(readCard).not.toHaveBeenCalled();
		act(() => get().setQuery("049a5"));
		await advance();
		act(() => get().setQuery("50b0b"));
		expect(readCard.mock.calls[0]?.[3]?.aborted).toBe(true);
		await advance();
		finishFirst(found(card("049a5", "第一张", "")));
		await advance();
		expect(get().results.map((row) => row.document.taskId)).toEqual(["50b0b"]);
		act(() => get().setIncludeOtherDevices(false));
		expect(get().results).toHaveLength(0);
		await advance();
		expect(readCard).toHaveBeenCalledTimes(2);
		act(() => get().setIncludeOtherDevices(true));
		await advance();
		expect(get().results).toHaveLength(1);
		rerender(baseProps(deviceProps({ access: "access_denied", count: 0 })));
		expect(get().results).toHaveLength(0);
		expect(get().unavailableDeviceNames).toEqual(["ws-a"]);
	});

	it("已加载和项目过滤排除的对端均不读，按单项目与全项目切换丢弃结果", async () => {
		vi.useFakeTimers();
		const { get } = renderController(
			baseProps({ ...deviceProps({ unrelatedRepo: true }), isBoardScopeAllProjectsSelected: true }),
		);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		await advance();
		act(() => get().setFilterSelection({ ...get().filterSelection, selectedProjectIds: new Set(["proj-a"]) }));
		act(() => get().setQuery("a0401"));
		await advance();
		expect(readCard).not.toHaveBeenCalled();
		readCard.mockResolvedValue(found(card("a0401", "对端旧卡", "")));
		act(() => get().setFilterSelection({ ...get().filterSelection, selectedProjectIds: new Set() }));
		await advance();
		expect(get().results).toHaveLength(1);
		act(() => get().setIncludeOtherProjects(false));
		expect(get().results).toHaveLength(0);
	});

	it.each([true, false])("按原号补换号接续卡，限定目标筛选 %s", async (filterTarget) => {
		vi.useFakeTimers();
		const props = baseProps({
			...deviceProps({ count: 0, targetId: "ab123", unrelatedRepo: true }),
			isBoardScopeAllProjectsSelected: filterTarget,
		});
		const task = {
			...card("ab123", "接续卡", ""),
			createdAt: 9,
			taskPeerInstanceOwnershipTransfer: deviceProps({ targetId: "ab123" }).entriesInProjects![0]!.entry
				.taskPeerInstanceOwnershipTransfer,
		};
		readCard.mockImplementation(async (_, id) =>
			id === "cbdba"
				? { taskCardLookupOutcome: "task_card_not_found_on_workspace_board", lookedUpTaskId: id }
				: found(task),
		);
		const { get } = renderController(props);
		act(() => get().open());
		if (filterTarget)
			act(() => get().setFilterSelection({ ...get().filterSelection, selectedProjectIds: new Set([remoteId]) }));
		act(() => get().setQuery("cbdba"));
		await advance();
		expect(readCard).toHaveBeenCalledWith(remoteId, "ab123", 9, expect.anything());
		expect(get().results.map((row) => row.document.taskId)).toEqual(["ab123"]);
		act(() => get().openActiveResult());
		expect(props.onOpenTaskInProject).toHaveBeenCalledWith(remoteId, "ab123", 9);
	});

	it("仅拒绝本次读取的 403 不隐藏整台设备，换查询仍可重试", async () => {
		vi.useFakeTimers();
		const props = baseProps(deviceProps({ count: 0 }));
		readCard
			.mockRejectedValueOnce(new TRPCClientError("forbidden", { meta: { response: { status: 403 } } }))
			.mockResolvedValue(found(card("50b0b", "第二张", "")));
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		await advance();
		expect(get().unavailableDeviceNames).toEqual(["ws-a"]);
		act(() => get().setQuery("50b0b"));
		await advance();
		expect(get().results.map((r) => r.document.taskId)).toEqual(["50b0b"]);
	});
	it("目录确认重配对后可恢复原查询，撤权提示不跨范围", async () => {
		vi.useFakeTimers();
		const props = baseProps({
			...deviceProps({ count: 0, unrelatedRepo: true }),
			isBoardScopeAllProjectsSelected: true,
		});
		readCard
			.mockRejectedValueOnce(new TRPCClientError("revoked", { meta: { response: { status: 401 } } }))
			.mockResolvedValue(found(card("049a5", "恢复", "")));
		const { get, rerender } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		await advance();
		expect(get().unavailableDeviceNames).toEqual(["ws-a"]);
		act(() => get().setIncludeOtherProjects(false));
		expect(get().unavailableDeviceNames).toEqual([]);
		act(() => get().setIncludeOtherProjects(true));
		await advance();
		expect(readCard).toHaveBeenCalledTimes(1);
		const peer = props.projects[1]!;
		rerender({
			...props,
			projects: [
				props.projects[0]!,
				{
					...peer,
					owningPeerKanbanInstance: { ...peer.owningPeerKanbanInstance!, lastSuccessfulReadAtEpochMs: 1001 },
				},
			],
		});
		await advance();
		expect(get().results.map((r) => r.document.taskId)).toEqual(["049a5"]);
		expect(get().unavailableDeviceNames).toEqual([]);
	});
	it("整板先到取消在途读取并提升精确命中，之后不误报超时", async () => {
		vi.useFakeTimers();
		const props = baseProps(deviceProps({ count: 0 }));
		props.board.columns[0]!.cards.push(card("c2c61", "引用", "049a5"));
		readCard.mockReturnValue(new Promise(() => {}));
		const { get, rerender } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		await advance();
		expect(get().results[0]?.document.taskId).toBe("c2c61");
		rerender({
			...props,
			entriesInProjects: deviceProps({ arrival: "independent", targetId: "049a5" }).entriesInProjects!,
		});
		expect(readCard.mock.calls[0]?.[3]?.aborted).toBe(true);
		await advance(13000);
		expect(get().unavailableDeviceNames).toEqual([]);
		expect(get().results[get().activeIndex]?.document.taskId).toBe("049a5");
	});
	it("本机失效的重复登记不掩盖离线同仓设备", () => {
		const props = baseProps(deviceProps({ access: "unreachable", count: 0 }));
		props.projects = [
			...props.projects,
			{
				...props.projects[0]!,
				id: "broken",
				availability: { status: "unavailable", reason: "project_path_missing" },
			},
		];
		const { get } = renderController(props);
		act(() => get().open());
		expect(get().unavailableDeviceNames).toEqual(["ws-a"]);
	});

	it("四个慢项目不阻塞另一台设备，同一张卡进入摘要后保留其余请求", async () => {
		vi.useFakeTimers();
		const props = baseProps({ ...deviceProps({ count: 0 }), isBoardScopeAllProjectsSelected: true });
		const slow = "slowdevice01";
		const peer = props.projects[1]!;
		props.projects = [
			props.projects[0]!,
			...Array.from({ length: 4 }, (_, n) => ({
				...peer,
				id: `${slow}~slow${n}`,
				owningPeerKanbanInstance: {
					...peer.owningPeerKanbanInstance!,
					displayName: "慢设备",
					persistentKanbanInstanceId: slow,
				},
			})),
			...Array.from({ length: 4 }, (_, n) => ({ ...peer, id: `${peerId}~fast${n}` })),
			peer,
		];
		readCard.mockImplementation((workspace) =>
			workspace === remoteId
				? Promise.resolve(found(card("049a5", "可读卡", "")))
				: workspace.startsWith(peerId)
					? Promise.resolve({
							taskCardLookupOutcome: "task_card_not_found_on_workspace_board",
							lookedUpTaskId: "049a5",
						})
					: new Promise(() => {}),
		);
		const { get, rerender } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		await advance();
		expect(get().results.map((r) => r.document.projectId)).toEqual([remoteId]);
		const entry = deviceProps({ arrival: "independent", targetId: "049a5" }).entriesInProjects![0]!;
		rerender({ ...props, entriesInProjects: [{ ...entry, workspaceId: `${slow}~slow0` }] });
		await advance(13000);
		expect(get().results.map((r) => r.document.projectId)).toContain(remoteId);
		expect(get().unavailableDeviceNames).toEqual(["慢设备"]);
		expect(readCard.mock.calls.filter(([id]) => id === remoteId)).toHaveLength(1);
	});
	it("其它设备撤权同时隐藏该设备不同项目已加载的结果，改写查询不能恢复旧标题", async () => {
		vi.useFakeTimers();
		const props = baseProps({
			...deviceProps({ sourcePhase: "stale", arrival: "independent", targetId: "049a5" }),
			isBoardScopeAllProjectsSelected: true,
		});
		props.projects = [
			...props.projects,
			{ ...props.projects[1]!, id: `${peerId}~another`, crossProjectTaskSwitcherEntries: [] },
		];
		readCard.mockRejectedValue(new TRPCClientError("private", { meta: { response: { status: 401 } } }));
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		expect(get().results).toHaveLength(1);
		await advance();
		expect(get().results).toHaveLength(0);
		expect(get().unavailableDeviceNames).toEqual(["ws-a"]);
		act(() => get().setQuery("接续卡标题"));
		expect(get().results).toHaveLength(0);
	});

	it("换号接续已换代时保留目标项目的独立同号命中", async () => {
		vi.useFakeTimers();
		const props = baseProps(deviceProps({ count: 0, targetId: "ab123" }));
		readCard.mockImplementation(async (_, id) => {
			if (id === "ab123")
				throw new TRPCClientError("conflict", {
					result: { error: { message: "conflict", code: -32009, data: { code: "CONFLICT" } } },
				});
			return found(card(id, "独立同号", ""));
		});
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		await advance();
		expect(get().results.map((row) => row.document.projectId)).toContain(remoteId);
		expect(get().unavailableDeviceNames).toEqual([]);
	});
	it("远端项目单仓可补本机旧卡，忽略失效重复登记，关闭其它设备后只看当前项目", async () => {
		vi.useFakeTimers();
		const props = baseProps({ ...deviceProps({ count: 0 }), currentProjectId: remoteId, board: createBoard() });
		props.projects = [
			...props.projects,
			{
				...props.projects[0]!,
				id: "broken",
				availability: { status: "unavailable", reason: "project_path_missing" },
			},
		];
		readCard.mockResolvedValue(found(card("049a5", "本机旧卡", "")));
		const { get, rerender } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		await advance();
		expect(readCard).toHaveBeenCalledWith("proj-a", "049a5", undefined, expect.anything());
		expect(get().results.map((row) => row.document.projectId)).toEqual(["proj-a"]);
		const entry = deviceProps({ arrival: "independent", targetId: "049a5" }).entriesInProjects![0]!;
		rerender({ ...props, entriesInProjects: [{ ...entry, workspaceId: "proj-a" }] });
		act(() => get().setIncludeOtherDevices(false));
		expect(get().results).toHaveLength(0);
	});
	it("补查继承会话 Agent 与活动时间，保留主动选择的本机引用", async () => {
		vi.useFakeTimers();
		const props = baseProps(deviceProps({ count: 0 }));
		props.board.columns[0]!.cards.push(card("c2c61", "引用", "049a5"));
		const response = found(card("049a5", "旧卡", ""));
		readCard.mockResolvedValue({
			...response,
			taskCardSnapshot: {
				...response.taskCardSnapshot,
				taskSessionSummaryPersistedInWorkspaceSessionsFile: {
					...sessionSummaryWithAgentConversationProgress("049a5", 1000),
					agentId: "codex",
				},
			},
		});
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("049a5"));
		act(() => get().setActiveIndex(0));
		await advance();
		expect(get().results[get().activeIndex]?.document.taskId).toBe("c2c61");
		expect(get().resolveResultRowDisplayContext(get().results[0]!.document)).toMatchObject({
			effectiveAgentId: "codex",
			agentConversationProgressAtEpochMs: 1000,
		});
	});

	it("超时停止等待，错项目快照不展示，明确未命中不报故障", async () => {
		vi.useFakeTimers();
		readCard
			.mockReturnValueOnce(new Promise(() => {}))
			.mockResolvedValueOnce(found(card("a0401", "越界", ""), "other"))
			.mockResolvedValueOnce({
				taskCardLookupOutcome: "task_card_not_found_on_workspace_board",
				lookedUpTaskId: "50b0b",
			});
		const { get } = renderController(baseProps(deviceProps({ count: 0 })));
		act(() => get().open());
		for (const id of ["049a5", "a0401", "50b0b"]) {
			act(() => get().setQuery(id));
			await advance();
			await advance(13000);
			expect(get().isLookingUpTaskId).toBe(false);
			expect(get().results).toHaveLength(0);
			expect(get().unavailableDeviceNames).toEqual(id === "50b0b" ? [] : ["ws-a"]);
		}
		expect(readCard.mock.calls[0]?.[3]?.aborted).toBe(true);
	});

	/** 把 stage 维度设成「只要这几个 stage」。空集 = 不按 stage 收窄（见 task-filter-selection 的统一约定）。 */
	function selectOnlyStages(get: () => TaskSpotlightSearchController, columnIds: readonly BoardColumnId[]): void {
		act(() =>
			get().setFilterSelection({
				...get().filterSelection,
				selectedStageColumnIds: new Set<BoardColumnId>(columnIds),
			}),
		);
	}

	it("同仓默认覆盖设备，原号和旧标题指向换号接续卡，按目标阶段筛选及代次跳转", () => {
		const onOpenTaskInProject = vi.fn();
		const { get } = renderController(
			baseProps({ ...deviceProps({ targetId: "ab123", unrelatedRepo: true }), onOpenTaskInProject }),
		);
		act(() => get().open());
		expect(get().includeOtherProjects).toBe(false);
		expect(get().includeOtherDevices).toBe(true);
		for (const query of ["cbdba", "原始任务", "接续卡", "ab123"]) {
			act(() => get().setQuery(query));
			expect(get().results).toHaveLength(1);
			const doc = get().results[0]!.document;
			expect(doc).toMatchObject({
				taskId: "ab123",
				projectId: remoteId,
				taskCreatedAtEpochMs: 9,
				prompt: "",
				taskLastModifiedAtEpochMs: null,
			});
			expect(get().resolveResultRowDisplayContext(doc).deviceName).toBe("ws-a");
		}
		act(() => get().setQuery("cbdba"));
		selectOnlyStages(get, ["backlog"]);
		expect(get().results).toHaveLength(0);
		expect(get().taskIdMatchedResultCountHiddenByFilters).toBe(1);
		selectOnlyStages(get, ["review"]);
		act(() => get().openResultAt(0));
		expect(onOpenTaskInProject).toHaveBeenCalledWith(remoteId, "ab123", 9);
	});

	it.each(["unreachable", "access_denied"] as const)(
		"设备变为 %s 时，即使旧摘要仍在也只留下本机迁出记录",
		(access) => {
			const onOpenTaskInProject = vi.fn();
			const { get, rerender } = renderController(baseProps({ ...deviceProps(), onOpenTaskInProject }));
			act(() => get().open());
			act(() => get().setQuery("cbdba"));
			expect(get().results.map((r) => r.document.projectId)).toEqual([remoteId]);
			rerender(baseProps({ ...deviceProps({ access }), onOpenTaskInProject }));
			expect(get().unavailableDeviceNames).toEqual(["ws-a"]);
			expect(get().results.map((r) => r.document.projectId)).toEqual(["proj-a"]);
			expect(get().resolveResultRowDisplayContext(get().results[0]!.document).notice?.text).toContain("已迁至 ws-a");
			act(() => get().openActiveResult());
			expect(onOpenTaskInProject).not.toHaveBeenCalled();
			act(() => get().openResultAt(0));
			expect(onOpenTaskInProject).toHaveBeenCalledWith("proj-a", "cbdba", 1, "read_only_task_detail");
		},
	);

	it("接续卡未到时支持按原名查迁出记录，设备关闭后不恢复来源执行入口", () => {
		const { get, rerender } = renderController(baseProps(deviceProps({ count: 0 })));
		act(() => get().open());
		act(() => get().setQuery("原始任务"));
		expect(get().results[0]?.document.projectId).toBe("proj-a");
		rerender(baseProps(deviceProps()));
		expect(get().results[0]?.document.projectId).toBe(remoteId);
		act(() => get().setIncludeOtherDevices(false));
		expect(get().results[0]?.document.projectId).toBe("proj-a");
		expect(get().resolveResultRowDisplayContext(get().results[0]!.document).notice?.action).toBe(
			"read_only_task_detail",
		);
	});

	it("独立同号和等待确认的卡均不按裸 ID 去重，只有 active 取代旧快照", () => {
		const { get, rerender } = renderController(
			baseProps(deviceProps({ sourcePhase: "stale", arrival: "independent" })),
		);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		expect(get().results.map((r) => r.document.projectId)).toEqual(["proj-a", remoteId]);
		rerender(baseProps(deviceProps({ sourcePhase: "frozen", arrival: "awaiting_source_release" })));
		expect(get().results).toHaveLength(2);
		rerender(baseProps(deviceProps({ sourcePhase: "stale" })));
		expect(get().results.map((r) => r.document.projectId)).toEqual([remoteId]);
	});

	it("单项目按仓库身份限制，All Projects 扩大范围，摘要不参与 Prompt 或修改时间筛选", () => {
		const props = baseProps(deviceProps({ sourcePhase: "stale", arrival: "independent", unrelatedRepo: true }));
		const { get, rerender } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("接续卡"));
		expect(get().results).toHaveLength(0);
		act(() => get().close());
		rerender({ ...props, isBoardScopeAllProjectsSelected: true });
		act(() => get().toggle());
		act(() => get().setQuery("接续卡"));
		expect(get().includeOtherProjects).toBe(true);
		expect(get().results).toHaveLength(1);
		act(() => get().setMatchedTextFieldScope("prompt_only"));
		expect(get().results).toHaveLength(0);
		act(() => get().setQuery("cbdba"));
		expect(get().results).toHaveLength(2);
		act(() =>
			get().setFilterSelection({
				...get().filterSelection,
				lastModifiedWindow: "past_24_hours",
				selectedProjectIds: new Set([remoteId]),
			}),
		);
		expect(get().results).toHaveLength(0);
		expect(get().isTaskLookupUnavailable).toBe(true);
	});

	it("原卡已不在取景内时仍能通过接续记录按原号找到换号目标", () => {
		const props = baseProps({ ...deviceProps({ targetId: "3bb22", unrelatedRepo: true }), board: createBoard() });
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		expect(get().results.map((r) => r.document.taskId)).toEqual(["3bb22"]);
	});
	it("明确永久删除的目标即使仍在目录中也不允许打开", () => {
		const props = baseProps(deviceProps());
		const transfer = props.board.columns[0]!.cards.at(-1)!.taskPeerInstanceOwnershipTransfer;
		if (transfer?.role !== "releasing_to_peer_instance") throw new Error("缺少测试迁出记录");
		transfer.claimedTaskTerminalState = {
			terminalKind: "permanently_deleted",
			observedAtEpochMs: 10,
			reportedByPeerInstanceId: peerId,
			claimedTaskOnPeerInstance: transfer.claimedTaskOnPeerInstance!,
		};
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		expect(get().results.map((r) => r.document.projectId)).toEqual(["proj-a"]);
		expect(get().resolveResultRowDisplayContext(get().results[0]!.document).notice?.text).toContain("已永久删除");
	});
	it("对端从空结果迟到时可回车，用户切换过滤范围也重新选中首行", () => {
		const onOpenTaskInProject = vi.fn();
		const { get, rerender } = renderController(baseProps({ ...deviceProps({ count: 0 }), onOpenTaskInProject }));
		act(() => get().open());
		act(() => get().setQuery("接续卡"));
		expect(get().activeIndex).toBe(-1);
		rerender(baseProps({ ...deviceProps(), onOpenTaskInProject }));
		expect(get().activeIndex).toBe(0);
		selectOnlyStages(get, ["backlog"]);
		expect(get().activeIndex).toBe(-1);
		selectOnlyStages(get, ["review"]);
		act(() => get().openActiveResult());
		expect(onOpenTaskInProject).toHaveBeenCalledWith(remoteId, "cbdba", 9);
	});

	it("撤权的旧接续摘要不再把本机普通卡变成迁出提示", () => {
		const { get } = renderController(baseProps(deviceProps({ sourcePhase: "stale", access: "access_denied" })));
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		expect(get().results).toHaveLength(1);
		const d = get().results[0]!.document;
		expect(d.prompt).toBe("旧提示词");
		expect(get().resolveResultRowDisplayContext(d).notice).toBeUndefined();
	});

	it("目录还没有本机实例身份时按 released 引用去重，别名排序和高亮取目标", () => {
		const props = baseProps(deviceProps({ targetId: "ab123" }));
		props.localPersistentKanbanInstanceId = null;
		props.peerClaimEvidence = collectPeerClaimEvidenceInProjectCatalog({
			currentProjectId: "proj-a",
			currentProjectBoard: props.board,
			projects: props.projects,
			localPersistentKanbanInstanceId: null,
			additionalEntriesInProjects: props.entriesInProjects,
		});
		props.entriesInProjects[0]!.entry
			.taskConversationSessionActivityObservations![0]!.lastEffectiveAgentConversationActivityObservation = {
			activityKind: "agent_output",
			observedAtMs: 100,
			evidenceKind: "agent_lifecycle_hook_event",
		};
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("标题"));
		expect(get().results).toHaveLength(1);
		const row = get().results[0]!;
		expect(row.document.taskId).toBe("ab123");
		expect([...row.titleMatchCharacterPositions]).toEqual([3, 4]);
		expect(get().resolveResultRowDisplayContext(row.document).agentConversationProgressAtEpochMs).toBe(100);
	});

	it("跨项目旧全文来源仅提供别名，关闭设备后显示不可执行的迁出提示", () => {
		const props = baseProps({
			...deviceProps({ sourcePhase: "stale" }),
			currentProjectId: "proj-b",
			board: createBoard(),
			isBoardScopeAllProjectsSelected: true,
		});
		crossProjectIndexMock.documents = buildTaskBoardSearchDocuments(
			{
				columns: [
					{ id: "review", title: "Review", cards: [card("cbdba", "迁出前的旧标题", "绝不显示的旧提示词")] },
				],
			},
			{ projectId: "proj-a", projectName: "Project A" },
		);
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("迁出前"));
		expect(get().results.map((row) => row.document.projectId)).toEqual([remoteId]);
		act(() => get().setIncludeOtherDevices(false));
		expect(get().resolveResultRowDisplayContext(get().results[0]!.document).notice?.action).toBe("unavailable");
		act(() => get().setQuery("绝不显示"));
		expect(get().results).toHaveLength(0);
	});

	it("可读对端项目的已迁出卡显示去向，不能误开可操作详情", () => {
		const props = baseProps({ ...deviceProps({ count: 0 }), currentProjectId: remoteId });
		const transfer = props.board.columns[0]!.cards.at(-1)!.taskPeerInstanceOwnershipTransfer;
		if (transfer?.role !== "releasing_to_peer_instance") throw new Error("缺少迁出记录");
		transfer.claimingPeerInstance = {
			...transfer.claimingPeerInstance,
			displayName: "M4 MM",
			persistentKanbanInstanceId: "m4mminstance",
		};
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		const notice = get().resolveResultRowDisplayContext(get().results[0]!.document).notice;
		expect(notice?.action).toBe("unavailable");
		expect(notice?.text).toContain("M4 MM");
	});

	it("A→B→C 遇到 B 的旧 active 快照时，只定位到末端 C", () => {
		const props = baseProps(deviceProps({ targetId: "ab123" }));
		const mid = props.entriesInProjects[0]!;
		const transfer = mid.entry.taskPeerInstanceOwnershipTransfer;
		if (transfer?.role !== "claimed_from_peer_instance") throw new Error("缺少接续记录");
		const id = "m4mminstance";
		const workspaceId = `${id}~other`;
		const entry = {
			...mid.entry,
			taskId: "bb123",
			createdAt: 18,
			title: "末端卡",
			taskPeerInstanceOwnershipTransfer: {
				...transfer,
				claimId: "44444444-4444-4444-8444-444444444444",
				sourcePeerInstance: { displayName: "ws-a", persistentKanbanInstanceId: peerId },
				sourceTask: { workspaceId: "proj-a", taskId: "ab123", taskIncarnationCreatedAtEpochMs: 9 },
			},
		};
		props.entriesInProjects = [mid, { workspaceId, projectName: "Other", entry }];
		props.projects = [
			...props.projects,
			{
				...props.projects[1]!,
				id: workspaceId,
				gitRemoteOriginUrl: null,
				crossProjectTaskSwitcherEntries: [entry],
				owningPeerKanbanInstance: {
					...props.projects[1]!.owningPeerKanbanInstance!,
					persistentKanbanInstanceId: id,
					displayName: "M4 MM",
				},
			},
		];
		props.peerClaimEvidence = collectPeerClaimEvidenceInProjectCatalog({
			currentProjectId: "proj-a",
			currentProjectBoard: props.board,
			projects: props.projects,
			localPersistentKanbanInstanceId: localId,
			additionalEntriesInProjects: props.entriesInProjects,
		});
		const { get } = renderController(props);
		act(() => get().open());
		for (const q of ["cbdba", "ab123", "bb123", "原始任务", "接续卡标题"]) {
			act(() => get().setQuery(q));
			expect(get().results.map((row) => row.document.taskId)).toEqual(["bb123"]);
		}
	});

	it("当前对端项目关闭其它设备时按已入选目标去重，来源在范围外仍能提供检索别名", () => {
		const props = baseProps({
			...deviceProps({ targetId: "ab123", unrelatedRepo: true }),
			currentProjectId: remoteId,
			currentProjectName: "Project A",
		});
		const old = props.board;
		const target = props.entriesInProjects[0]!.entry;
		props.board = {
			columns: [
				{
					id: "review",
					title: "Review",
					cards: [
						{
							...card("ab123", "cbdba 新卡标题", ""),
							createdAt: 9,
							taskPeerInstanceOwnershipTransfer: target.taskPeerInstanceOwnershipTransfer,
						},
					],
				},
			],
		};
		const sourceEntries = collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries({
			board: old,
			sessionSummariesByTaskId: {},
			directoryEntriesOfSameProject: [],
			nowMs: 100,
		});
		props.entriesInProjects = [
			...props.entriesInProjects,
			...sourceEntries.map((entry) => ({ workspaceId: "proj-a", projectName: "Project A", entry })),
		];
		props.peerClaimEvidence = collectPeerClaimEvidenceInProjectCatalog({
			currentProjectId: remoteId,
			currentProjectBoard: props.board,
			projects: props.projects,
			localPersistentKanbanInstanceId: localId,
			additionalEntriesInProjects: props.entriesInProjects,
		});
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setIncludeOtherDevices(false));
		for (const all of [false, true]) {
			act(() => get().setIncludeOtherProjects(all));
			act(() => get().setQuery("原始任务"));
			expect(get().results.map((row) => row.document.taskId)).toEqual(["ab123"]);
			act(() => get().setQuery("cbdba"));
			expect(get().results.map((row) => row.document.taskId)).toEqual(["ab123"]);
			expect(get().results[0]?.matchSources).toEqual(["taskId", "title"]);
		}
		act(() => get().setQuery(""));
		expect(get().results.map((row) => row.document.taskId)).toEqual(["ab123"]);
	});

	it("原选中代次消失后再次实时刷新仍不自动选中同号替代项", () => {
		const onOpenTaskInProject = vi.fn();
		const { get, rerender } = renderController(baseProps({ ...deviceProps(), onOpenTaskInProject }));
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		expect(get().activeIndex).toBe(0);
		rerender(baseProps({ ...deviceProps({ access: "unreachable" }), onOpenTaskInProject }));
		expect(get().activeIndex).toBe(-1);
		rerender(baseProps({ ...deviceProps({ targetId: "ab123" }), onOpenTaskInProject }));
		expect(get().activeIndex).toBe(-1);
		act(() => get().openActiveResult());
		expect(onOpenTaskInProject).not.toHaveBeenCalled();
	});
	it("历史迁出记录不将已解除配对的设备列为故障", () => {
		const props = baseProps(deviceProps({ count: 0 }));
		props.projects = props.projects.slice(0, 1);
		const { get } = renderController(props);
		act(() => get().open());
		act(() => get().setQuery("cbdba"));
		expect(get().unavailableDeviceNames).toEqual([]);
		expect(get().resolveResultRowDisplayContext(get().results[0]!.document).notice?.text).toContain("ws-a");
	});

	it("千张卡摘要可搜，目录更新复用搜索文档，既有语义索引不接收对端摘要或别名", async () => {
		vi.useFakeTimers();
		try {
			const createIndex = vi.mocked(createTaskBoardSemanticSearchIndex);
			createIndex.mockClear();
			const { get, rerender } = renderController(baseProps(deviceProps({ count: 1000 })));
			act(() => get().open());
			act(() => get().setQuery("003e7"));
			const first = get().results[0]!.document;
			expect(first.taskId).toBe("003e7");
			act(() => get().setMode("hybrid"));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(createIndex).toHaveBeenCalledTimes(1);
			expect(
				createIndex.mock.calls[0]![0].every((doc) => doc.projectId === "proj-a" && doc.taskId !== "cbdba"),
			).toBe(true);
			rerender(baseProps(deviceProps({ count: 1001 })));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(createIndex).toHaveBeenCalledTimes(1);
			expect(get().results[0]!.document).toBe(first);
		} finally {
			vi.useRealTimers();
		}
	});

	it("defaults to direct mode and starts closed", () => {
		const { get } = renderController(baseProps());
		expect(get().mode).toBe("direct");
		expect(get().isOpen).toBe(false);
	});

	it("does not open when canOpen is false", () => {
		const { get } = renderController(baseProps({ canOpen: false }));
		act(() => get().open());
		expect(get().isOpen).toBe(false);
	});

	it("includes every stage by default and narrows once the stage dimension is used", () => {
		const { get } = renderController(baseProps());
		act(() => get().open());
		act(() => get().setQuery("task"));

		// stage 维度默认是空集 = 不设约束，首屏即包含 Done/trash 里的任务。
		const defaultIds = get().results.map((result) => result.document.taskId);
		expect(defaultIds).toContain("task-alpha");
		expect(defaultIds).toContain("task-review");
		expect(defaultIds).toContain("task-done");

		selectOnlyStages(get, ["backlog", "review"]);
		expect(get().results.map((result) => result.document.taskId)).not.toContain("task-done");
	});

	it("opens the selected result via onOpenTaskInProject, then closes and clears the query", () => {
		const onOpenTaskInProject = vi.fn();
		const { get } = renderController(baseProps({ onOpenTaskInProject }));
		act(() => get().open());
		act(() => get().setQuery("alpha"));
		expect(get().results).toHaveLength(1);

		act(() => get().openResultAt(0));

		expect(onOpenTaskInProject).toHaveBeenCalledWith("proj-a", "task-alpha", 1);
		expect(get().isOpen).toBe(false);
		expect(get().query).toBe("");
	});

	it("cycles the active index with wraparound", () => {
		const { get } = renderController(baseProps());
		act(() => get().open());
		// 排除 Done/trash，把 "shared" 结果固定为确定的 3 条，独立于默认 stage 选择来验证索引环绕。
		selectOnlyStages(get, ["backlog", "in_progress", "review", "validation"]);
		act(() => get().setQuery("shared"));
		expect(get().results.length).toBe(3);
		expect(get().activeIndex).toBe(0);

		act(() => get().moveActive(1));
		expect(get().activeIndex).toBe(1);

		act(() => get().moveActive(-2));
		expect(get().activeIndex).toBe(2);

		act(() => get().moveActive(1));
		expect(get().activeIndex).toBe(0);
	});

	it("only includes other-project results when the switch is on", () => {
		crossProjectIndexMock.documents = buildTaskBoardSearchDocuments(createOtherProjectBoard(), {
			projectId: "proj-b",
			projectName: "Project B",
		});
		const { get } = renderController(baseProps());
		act(() => get().open());
		act(() => get().setQuery("shared"));

		expect(get().results.every((result) => result.document.projectId === "proj-a")).toBe(true);

		act(() => get().setIncludeOtherProjects(true));
		expect(get().results.some((result) => result.document.taskId === "task-remote")).toBe(true);
	});

	function createTaskIdShapedBoard(): BoardData {
		return {
			columns: [
				// title / prompt 都不含 "a3f21"：这条只能靠 task id 通道被捞出来。
				{ id: "backlog", title: "Backlog", cards: [card("a3f21", "Alpha rollout", "prepare deployment")] },
				{ id: "in_progress", title: "In Progress", cards: [card("94c87", "Beta cleanup", "refine rendering")] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "validation", title: "Validation", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
		};
	}

	function createOtherProjectTaskIdShapedBoard(): BoardData {
		return {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [card("a3f21", "Remote same id", "other repo")] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "validation", title: "Validation", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
		};
	}

	it("puts the current project first when two projects share the matched task id", () => {
		// 这条契约的真正来源是 controller 的 documents 拼接顺序（当前项目在前），纯函数测试证明不了。
		crossProjectIndexMock.documents = buildTaskBoardSearchDocuments(createOtherProjectTaskIdShapedBoard(), {
			projectId: "proj-b",
			projectName: "Project B",
		});
		const { get } = renderController(baseProps({ board: createTaskIdShapedBoard() }));
		act(() => get().open());
		act(() => get().setIncludeOtherProjects(true));
		act(() => get().setQuery("a3f21"));

		expect(get().results.map((result) => result.document.projectId)).toEqual(["proj-a", "proj-b"]);
	});

	it("still applies the stage filter to a task-id match and reports how many it hid", () => {
		const { get } = renderController(baseProps({ board: createTaskIdShapedBoard() }));
		act(() => get().open());
		act(() => get().setQuery("a3f21"));
		expect(get().results.map((result) => result.document.taskId)).toEqual(["a3f21"]);
		expect(get().taskIdMatchedResultCountHiddenByFilters).toBe(0);

		// 过滤是用户显式设定的 scope，ID 命中不豁免——但要能说出「被挡住了」而非「不存在」。
		selectOnlyStages(get, ["in_progress", "review", "validation", "trash"]);

		expect(get().results).toHaveLength(0);
		expect(get().taskIdMatchedResultCountHiddenByFilters).toBe(1);
	});

	it("selects the task-id match by default and still allows moving off it", () => {
		const onOpenTaskInProject = vi.fn();
		const { get } = renderController(baseProps({ board: createTaskIdShapedBoard(), onOpenTaskInProject }));
		act(() => get().open());
		act(() => get().setQuery("a3f21"));
		expect(get().activeIndex).toBe(0);

		act(() => get().openActiveResult());
		expect(onOpenTaskInProject).toHaveBeenCalledWith("proj-a", "a3f21", 1);
	});

	it("keeps arrow navigation working past a hoisted task-id match", () => {
		// 引用抖动会让 useEffect([results]) 每次 render 都把 activeIndex 钉回 0，这条用来抓住那种回归。
		const board = createTaskIdShapedBoard();
		board.columns[1]?.cards.push(card("c1234", "Alpha follow-up", "mentions a3f21 in the prompt"));
		const { get } = renderController(baseProps({ board }));
		act(() => get().open());
		act(() => get().setQuery("a3f21"));
		expect(get().results.map((result) => result.document.taskId)).toEqual(["a3f21", "c1234"]);

		act(() => get().moveActive(1));
		expect(get().activeIndex).toBe(1);
	});

	it("browses every task with an empty query, without preselecting a row", () => {
		// ⌘K 之后直接回车是既有的肌肉记忆；浏览态若预选第 0 行，那个手势会变成「随手打开某个任务」。
		const { get } = renderController(baseProps());
		act(() => get().open());

		expect(get().isBrowsingAllTasksWithoutQuery).toBe(true);
		expect(get().isSearchActive).toBe(false);
		expect(
			get()
				.results.map((result) => result.document.taskId)
				.sort(),
		).toEqual(["task-alpha", "task-beta", "task-done", "task-review"]);
		expect(get().activeIndex).toBe(-1);

		// 无选中态下按 ↓ 必须落到第 0 行；取模环绕会把它算成第 1 行、整个跳过首行。
		act(() => get().moveActive(1));
		expect(get().activeIndex).toBe(0);
	});

	it("falls back off relevance while browsing, and honours an explicit order on both sides", () => {
		const board = createBoard();
		// 只在 updatedAt 上拉开差距，createdAt 保持相同：这样两档排序的差异必然来自档位本身。
		const backlogCards = board.columns[0]?.cards ?? [];
		if (backlogCards[0]) {
			backlogCards[0].updatedAt = 100;
		}
		if (backlogCards[1]) {
			backlogCards[1].updatedAt = 900;
		}
		const { get } = renderController(baseProps({ board }));
		act(() => get().open());

		expect(get().sortOrder).toBe("relevance");
		expect(get().effectiveSortOrder).toBe("task_last_modified_at_desc");
		const browsedIds = get().results.map((result) => result.document.taskId);
		expect(browsedIds.indexOf("task-beta")).toBeLessThan(browsedIds.indexOf("task-alpha"));

		// 有查询串时同一档同样生效——排序层叠在各模式排序之后。
		act(() => get().setSortOrder("task_last_modified_at_desc"));
		act(() => get().setQuery("a"));
		const searchedIds = get().results.map((result) => result.document.taskId);
		expect(searchedIds.indexOf("task-beta")).toBeLessThan(searchedIds.indexOf("task-alpha"));
	});

	it("keeps a task-id match on top no matter which sort order is selected", () => {
		// 「粘贴一个完整 task id → 回车直达」不该因为换了排序档而失效：排序层刻意叠在 ID 置顶层之下。
		const board = createTaskIdShapedBoard();
		board.columns[1]?.cards.push(card("c1234", "Alpha follow-up", "mentions a3f21 in the prompt"));
		const [newerCard] = board.columns[1]?.cards.slice(-1) ?? [];
		if (newerCard) {
			newerCard.updatedAt = 9_000;
		}
		const { get } = renderController(baseProps({ board }));
		act(() => get().open());
		act(() => get().setSortOrder("task_last_modified_at_desc"));
		act(() => get().setQuery("a3f21"));

		expect(get().results[0]?.document.taskId).toBe("a3f21");
	});

	it("exposes the agents actually present as filter values and narrows by them", () => {
		const board = createBoard();
		const backlogCards = board.columns[0]?.cards ?? [];
		if (backlogCards[0]) {
			backlogCards[0].agentId = "claude";
		}
		if (backlogCards[1]) {
			backlogCards[1].agentId = "codex";
		}
		const { get } = renderController(baseProps({ board }));
		act(() => get().open());

		expect(
			get()
				.availableFilterValues.agents.map((agent) => agent.value)
				.sort(),
		).toEqual(["claude", "codex"]);

		act(() => get().setFilterSelection({ ...get().filterSelection, selectedAgentIds: new Set(["claude" as const]) }));
		expect(get().results.map((result) => result.document.taskId)).toEqual(["task-alpha"]);
	});

	it("excludes other-project rows when filtering by session state, and says how many", () => {
		// 会话状态只经当前 workspace 的推流可得，跨项目行结构性判不了——不能谎称「没有匹配」。
		crossProjectIndexMock.documents = buildTaskBoardSearchDocuments(createOtherProjectBoard(), {
			projectId: "proj-b",
			projectName: "Project B",
		});
		const { get } = renderController(baseProps());
		act(() => get().open());
		act(() => get().setIncludeOtherProjects(true));
		act(() =>
			get().setFilterSelection({
				...get().filterSelection,
				selectedSessionActivityCategories: new Set(["no_live_session" as const]),
			}),
		);

		expect(get().results.every((result) => result.document.projectId === "proj-a")).toBe(true);
		expect(get().resultCountExcludedBecauseSessionActivityIsNotObservable).toBe(1);
	});

	it("keeps the user's selected row while session activity text churns", () => {
		// 结果集的成员与顺序分毫未动、只有会话文案在刷新时，绝不能动用户用 ↑↓ 选中的行——
		// 否则当前项目只要有 agent 在产出，搜索态回车打开的就是错误的任务。
		const { get, rerender } = renderController(
			baseProps({
				taskSessionSummariesByTaskId: { "task-alpha": runningSessionSummary("task-alpha", "Reading A") },
			}),
		);
		act(() => get().open());
		act(() => get().setQuery("shared"));
		const orderBefore = get().results.map((result) => result.document.taskId);
		expect(orderBefore.length).toBeGreaterThanOrEqual(2);

		act(() => get().moveActive(1));
		expect(get().activeIndex).toBe(1);

		rerender(
			baseProps({
				taskSessionSummariesByTaskId: { "task-alpha": runningSessionSummary("task-alpha", "Reading B") },
			}),
		);
		expect(get().results.map((result) => result.document.taskId)).toEqual(orderBefore);
		expect(get().activeIndex).toBe(1);
	});

	it("keeps the browsed selection while session activity text churns, and still collapses on a real change", () => {
		const { get, rerender } = renderController(
			baseProps({
				taskSessionSummariesByTaskId: { "task-alpha": runningSessionSummary("task-alpha", "Reading A") },
			}),
		);
		act(() => get().open());
		act(() => get().moveActive(1));
		expect(get().activeIndex).toBe(0);

		rerender(
			baseProps({
				taskSessionSummariesByTaskId: { "task-alpha": runningSessionSummary("task-alpha", "Reading B") },
			}),
		);
		expect(get().activeIndex).toBe(0);

		// 反向护栏：结果集**真的**变了（board 多了一张卡）时，浏览态仍必须收敛回「无选中」。
		const boardWithNewCard = createBoard();
		boardWithNewCard.columns[1]?.cards.push(card("task-new", "New task", "brand new"));
		rerender(
			baseProps({
				board: boardWithNewCard,
				taskSessionSummariesByTaskId: { "task-alpha": runningSessionSummary("task-alpha", "Reading B") },
			}),
		);
		expect(get().activeIndex).toBe(-1);
	});

	it("says Parked on the same row that the Parked filter category selects", () => {
		// 两个值来自同一条 summary：按 Parked 筛出来的行绝不能写着「Thinking...」，反之亦然。
		const { get } = renderController(
			baseProps({
				taskSessionSummariesByTaskId: { "task-alpha": parkedSessionSummary("task-alpha", "reviewer run") },
			}),
		);
		act(() => get().open());

		const parkedDocument = get().results.find((result) => result.document.taskId === "task-alpha")?.document;
		expect(parkedDocument).toBeTruthy();
		if (!parkedDocument) {
			return;
		}
		expect(get().resolveResultRowDisplayContext(parkedDocument).sessionActivity?.text).toContain("Parked");

		act(() =>
			get().setFilterSelection({
				...get().filterSelection,
				selectedSessionActivityCategories: new Set(["parked_awaiting_dispatched_background_work" as const]),
			}),
		);
		expect(get().results.map((result) => result.document.taskId)).toEqual(["task-alpha"]);
	});

	it("主会话交接后，Direct 排序和显示综合归属该卡的新主与前主活动，但仍拒绝未声明归属的会话", () => {
		const board = createBoard();
		board.columns[0]!.cards[0]!.mainTaskConversationSessionId = "new-main";
		const { get } = renderController(
			baseProps({
				board,
				taskSessionSummariesByTaskId: {
					"task-alpha": sessionSummaryWithAgentConversationProgress("task-alpha", 900),
					"new-main": {
						...sessionSummaryWithAgentConversationProgress("new-main", 200),
						taskConversationSessionMetadata: {
							workspaceTaskId: "task-alpha",
							taskConversationSessionRole: "main",
							taskConversationSessionContextSource: "started_from_scratch",
							parentTaskConversationSessionId: null,
							mainSessionOriginTurnNumber: null,
							mainSessionOriginUserMessagePreview: null,
							latestUserMessagePreview: null,
						},
					},
					peer: sessionSummaryWithAgentConversationProgress("peer", 1000),
				},
			}),
		);
		act(() => get().open());
		act(() => get().setQuery("Alpha"));
		const alpha = get().results.find((result) => result.document.taskId === "task-alpha")!;
		expect(get().resolveResultRowDisplayContext(alpha.document).agentConversationProgressAtEpochMs).toBe(900);
	});

	it("ranks other-project rows by their projected agent activity and shows it on the row", () => {
		// 跨项目行的推进时刻来自索引快照（文档字段），当前项目的来自会话推流——两路比较的是同一个量，
		// 跨项目行不再在 Agent activity 档与 direct 的 relevance 档里一律垫底。
		const [remoteDocument] = buildTaskBoardSearchDocuments(createOtherProjectBoard(), {
			projectId: "proj-b",
			projectName: "Project B",
		});
		if (!remoteDocument) {
			throw new Error("missing remote document");
		}
		crossProjectIndexMock.documents = [{ ...remoteDocument, crossProjectAgentConversationProgressAtEpochMs: 900 }];
		const { get } = renderController(
			baseProps({
				taskSessionSummariesByTaskId: {
					"task-alpha": sessionSummaryWithAgentConversationProgress("task-alpha", 100),
				},
			}),
		);
		act(() => get().open());
		act(() => get().setIncludeOtherProjects(true));
		act(() => get().setQuery("shared"));

		expect(
			get()
				.results.slice(0, 2)
				.map((result) => result.document.taskId),
		).toEqual(["task-remote", "task-alpha"]);
		const remoteResult = get().results[0];
		expect(
			remoteResult && get().resolveResultRowDisplayContext(remoteResult.document).agentConversationProgressAtEpochMs,
		).toBe(900);

		act(() => get().setSortOrder("agent_conversation_progress_desc"));
		expect(
			get()
				.results.slice(0, 2)
				.map((result) => result.document.taskId),
		).toEqual(["task-remote", "task-alpha"]);
	});

	it("keeps the selected task selected when live agent activity reorders the same results", () => {
		// direct 的 relevance 档按推进时刻排：某个 agent 一推进，它那行就挪位。成员没变、用户也没改任何排序输入时，
		// 选中行必须跟着同一个任务走——钉回第 0 行会让回车打开别的任务。
		const { get, rerender } = renderController(
			baseProps({
				taskSessionSummariesByTaskId: {
					"task-alpha": sessionSummaryWithAgentConversationProgress("task-alpha", 300),
					"task-beta": sessionSummaryWithAgentConversationProgress("task-beta", 200),
					"task-review": sessionSummaryWithAgentConversationProgress("task-review", 100),
				},
			}),
		);
		act(() => get().open());
		act(() => get().setQuery("shared"));
		expect(
			get()
				.results.slice(0, 3)
				.map((result) => result.document.taskId),
		).toEqual(["task-alpha", "task-beta", "task-review"]);

		act(() => get().moveActive(1));
		expect(get().results[get().activeIndex]?.document.taskId).toBe("task-beta");

		// task-review 推进到最前：beta 被挤到第 2 行。钉回第 0 行会选中 review，这里必须仍是 beta。
		rerender(
			baseProps({
				taskSessionSummariesByTaskId: {
					"task-alpha": sessionSummaryWithAgentConversationProgress("task-alpha", 300),
					"task-beta": sessionSummaryWithAgentConversationProgress("task-beta", 200),
					"task-review": sessionSummaryWithAgentConversationProgress("task-review", 400),
				},
			}),
		);
		expect(
			get()
				.results.slice(0, 3)
				.map((result) => result.document.taskId),
		).toEqual(["task-review", "task-alpha", "task-beta"]);
		expect(get().activeIndex).toBe(2);
		expect(get().results[get().activeIndex]?.document.taskId).toBe("task-beta");

		// 反向护栏：用户自己改了查询串时，仍回到第 0 行（最佳命中）。
		act(() => get().moveActive(1));
		act(() => get().setQuery("shared a"));
		expect(get().activeIndex).toBe(0);
	});

	it("narrows matching to the selected text field scope", () => {
		const { get } = renderController(baseProps());
		act(() => get().open());
		expect(get().matchedTextFieldScope).toBe("title_and_prompt");
		act(() => get().setQuery("shared"));
		expect(
			get()
				.results.map((result) => result.document.taskId)
				.sort(),
		).toEqual(["task-alpha", "task-beta", "task-done", "task-review"].sort());

		act(() => get().setMatchedTextFieldScope("title_only"));
		expect(get().results.map((result) => result.document.taskId)).toEqual(["task-beta"]);

		act(() => get().setMatchedTextFieldScope("prompt_only"));
		expect(
			get()
				.results.map((result) => result.document.taskId)
				.sort(),
		).toEqual(["task-alpha", "task-done", "task-review"].sort());
	});

	it("closes automatically when the current project changes", () => {
		const { get, rerender } = renderController(baseProps());
		act(() => get().open());
		expect(get().isOpen).toBe(true);

		rerender(baseProps({ currentProjectId: "proj-c" }));
		expect(get().isOpen).toBe(false);
	});

	it("aggregates peer and by_the_way session progress into current-project Spotlight ordering and display context", () => {
		const { get } = renderController(
			baseProps({
				taskSessionSummariesByTaskId: {
					"task-alpha": sessionSummaryWithAgentConversationProgress("task-alpha", 300),
					"task-beta": sessionSummaryWithAgentConversationProgress("task-beta", 100),
					"peer-for-beta": {
						...sessionSummaryWithAgentConversationProgress("peer-for-beta", 500),
						taskConversationSessionMetadata: {
							workspaceTaskId: "task-beta",
							taskConversationSessionRole: "task_collaborator",
							taskConversationSessionContextSource: "started_from_scratch",
							parentTaskConversationSessionId: null,
							mainSessionOriginTurnNumber: null,
							mainSessionOriginUserMessagePreview: null,
							latestUserMessagePreview: "Peer progress",
						},
					},
					"btw-for-review": {
						...sessionSummaryWithAgentConversationProgress("btw-for-review", 700),
						taskConversationSessionMetadata: {
							workspaceTaskId: "task-review",
							taskConversationSessionRole: "by_the_way",
							taskConversationSessionContextSource: "started_from_scratch",
							parentTaskConversationSessionId: null,
							mainSessionOriginTurnNumber: null,
							mainSessionOriginUserMessagePreview: null,
							latestUserMessagePreview: "Side question",
						},
					},
				},
			}),
		);
		act(() => get().open());
		act(() => get().setQuery("shared"));
		expect(
			get()
				.results.slice(0, 3)
				.map((result) => result.document.taskId),
		).toEqual(["task-review", "task-beta", "task-alpha"]);
		const reviewResult = get().results.find((result) => result.document.taskId === "task-review");
		const betaResult = get().results.find((result) => result.document.taskId === "task-beta");
		expect(
			reviewResult && get().resolveResultRowDisplayContext(reviewResult.document).agentConversationProgressAtEpochMs,
		).toBe(700);
		expect(
			betaResult && get().resolveResultRowDisplayContext(betaResult.document).agentConversationProgressAtEpochMs,
		).toBe(500);
	});

	it("未水合时不将旧项目的 board 冠名为新当前项目，开启跨项目搜索也不出现重复幻影卡片", () => {
		const staleLocalBoard = baseProps().board;
		const realLocalDocuments = buildTaskBoardSearchDocuments(staleLocalBoard, {
			projectId: "cline-kanban",
			projectName: "cline-kanban",
		});
		crossProjectIndexMock.documents = realLocalDocuments;

		const { get } = renderController(
			baseProps({
				// board 仍是旧项目 cline-kanban 的卡片，但 currentProjectId/Name 已切到未水合的对端项目 lease-your-mac。
				board: staleLocalBoard,
				currentProjectId: "kimqcvgglqm5~lease-your-mac",
				currentProjectName: "lease-your-mac",
				isCurrentProjectBoardHydrated: false,
				taskSessionSummariesByTaskId: {
					"task-alpha": sessionSummaryWithAgentConversationProgress("task-alpha", 999),
				},
				crossProjectExcludeProjectIds: new Set(["kimqcvgglqm5~lease-your-mac"]),
			}),
		);

		act(() => get().open());
		// 仅搜当前项目时：未水合的旧 board 不得被冠名为 lease-your-mac。
		expect(get().results).toEqual([]);

		// 开启跨项目搜索：每个既有任务只以真实所属项目 cline-kanban 出现一次，绝不出现 lease-your-mac 幻影卡。
		act(() => get().setIncludeOtherProjects(true));
		expect(get().results.every((result) => result.document.projectId === "cline-kanban")).toBe(true);
		expect(get().results.some((result) => result.document.projectId === "kimqcvgglqm5~lease-your-mac")).toBe(false);
		expect(get().results).toHaveLength(realLocalDocuments.length);
		// 未水合时不叠加旧项目的会话覆盖层。
		const alphaResult = get().results.find((result) => result.document.taskId === "task-alpha");
		expect(alphaResult).toBeDefined();
		expect(
			alphaResult && get().resolveResultRowDisplayContext(alphaResult.document).agentConversationProgressAtEpochMs,
		).toBeNull();
	});

	it("F7：未水合且跨项目索引返回当前项目文档时，会话状态筛选将其归为不可观测而非 no_live_session", () => {
		const crossProjectCurrentDocs = buildTaskBoardSearchDocuments(
			{
				columns: [
					{ id: "backlog", title: "Backlog", cards: [card("task-running", "Running task", "active work")] },
					{ id: "in_progress", title: "In Progress", cards: [] },
					{ id: "review", title: "Review", cards: [] },
					{ id: "validation", title: "Validation", cards: [] },
					{ id: "trash", title: "Done", cards: [] },
				],
			},
			{ projectId: "proj-b", projectName: "Project B" },
		);
		crossProjectIndexMock.documents = crossProjectCurrentDocs;

		const { get } = renderController(
			baseProps({
				board: baseProps().board,
				currentProjectId: "proj-b",
				currentProjectName: "Project B",
				isCurrentProjectBoardHydrated: false,
				crossProjectExcludeProjectIds: new Set(),
			}),
		);

		act(() => get().open());
		act(() => get().setIncludeOtherProjects(true));
		act(() =>
			get().setFilterSelection({
				...get().filterSelection,
				selectedSessionActivityCategories: new Set(["no_live_session"]),
			}),
		);

		expect(get().results).toEqual([]);
		expect(get().resultCountExcludedBecauseSessionActivityIsNotObservable).toBe(1);
	});
});
