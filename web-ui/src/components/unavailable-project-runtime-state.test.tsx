import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnavailableProjectRuntimeState } from "@/components/unavailable-project-runtime-state";
import type { RuntimeProjectSummary, RuntimeWorkspaceStateResponse } from "@/runtime/types";

const lastReadBoardQuery = vi.hoisted(() => ({
	fetchLastReadPeerKanbanInstanceWorkspaceBoard: vi.fn(),
}));
vi.mock("@/runtime/peer-kanban-instance-last-read-board-query", () => lastReadBoardQuery);

const UNAVAILABLE_PROJECT: RuntimeProjectSummary = {
	id: "project-1",
	name: "Cline Kanban",
	path: "/projects/cline-kanban",
	taskCounts: {
		backlog: 7,
		in_progress: 4,
		review: 19,
		validation: 29,
		trash: 55,
	},
	availability: { status: "unavailable", reason: "git_work_tree_unavailable" },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: [],
};

describe("UnavailableProjectRuntimeState", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("reports retained Kanban data, the availability reason, and every task count", () => {
		act(() => {
			root.render(<UnavailableProjectRuntimeState project={UNAVAILABLE_PROJECT} onRecheck={() => {}} />);
		});

		expect(container.textContent).toContain("Project unavailable");
		expect(container.textContent).toContain("/projects/cline-kanban");
		expect(container.textContent).toContain("Git work tree could not be verified");
		expect(container.textContent).toContain("Kanban data retained; no cleanup performed");
		for (const expectedCount of ["Backlog 7", "In Progress 4", "Review 19", "Validation 29", "已结案 55"]) {
			expect(container.textContent).toContain(expectedCount);
		}
	});

	it("rechecks only when the user activates the explicit Recheck action", () => {
		const onRecheck = vi.fn();
		act(() => {
			root.render(<UnavailableProjectRuntimeState project={UNAVAILABLE_PROJECT} onRecheck={onRecheck} />);
		});
		const recheckButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Recheck",
		);
		expect(recheckButton).toBeDefined();
		act(() => recheckButton?.click());
		expect(onRecheck).toHaveBeenCalledTimes(1);
	});

	describe("另一个实例上的项目", () => {
		const PEER_PROJECT: RuntimeProjectSummary = {
			...UNAVAILABLE_PROJECT,
			id: "bbbbbbbbbbbb~cline-kanban",
			availability: { status: "unavailable", reason: "owning_peer_kanban_instance_unreachable" },
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "bbbbbbbbbbbb",
				displayName: "ws-b",
				reachabilityStatus: "unreachable",
				lastSuccessfulReadAtEpochMs: 1_700_000_000_000,
			},
		};
		const LAST_READ_STATE: RuntimeWorkspaceStateResponse = {
			repoPath: "/owner/cline-kanban",
			statePath: "/owner/state",
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			revision: 3,
			board: {
				columns: [
					{
						id: "in_progress",
						title: "In Progress",
						cards: [
							{
								id: "abc12",
								title: "跨实例旧数据",
								prompt: "完整的任务说明",
								startInPlanMode: false,
								baseRef: "main",
								createdAt: 1,
								updatedAt: 2,
							},
						],
					},
					{ id: "trash", title: "Done", cards: [] },
				],
			},
			sessions: {},
		};

		async function flushQuery() {
			await act(async () => {
				await Promise.resolve();
			});
		}

		it("所属实例离线：只读展示本机上次读到的看板，展开卡片看到任务说明，没有操作入口", async () => {
			lastReadBoardQuery.fetchLastReadPeerKanbanInstanceWorkspaceBoard.mockResolvedValue({
				qualifiedWorkspaceId: PEER_PROJECT.id,
				capturedAtEpochMs: 1_700_000_000_000,
				workspaceState: LAST_READ_STATE,
			});
			act(() => {
				root.render(<UnavailableProjectRuntimeState project={PEER_PROJECT} onRecheck={() => {}} />);
			});
			await flushQuery();
			expect(lastReadBoardQuery.fetchLastReadPeerKanbanInstanceWorkspaceBoard).toHaveBeenCalledWith(PEER_PROJECT.id);
			expect(container.textContent).toContain("「ws-b」上的项目「Cline Kanban」暂时读不到");
			expect(container.textContent).toContain("只读旧数据");
			expect(container.textContent).toContain("跨实例旧数据");
			expect(container.querySelector('[data-verification-anchor="peer-offline-last-read-board"]')).not.toBeNull();
			expect(container.textContent).not.toContain("完整的任务说明");
			const card = Array.from(container.querySelectorAll("button")).find((button) =>
				button.textContent?.includes("跨实例旧数据"),
			);
			act(() => card?.click());
			expect(container.textContent).toContain("完整的任务说明");
			// 只有展开卡片与重新检查两个按钮：旧数据上没有任何发往所属实例的操作。
			expect(Array.from(container.querySelectorAll("button")).map((button) => button.textContent?.trim())).toEqual([
				"Recheck",
				expect.stringContaining("跨实例旧数据"),
			]);
		});

		it("没有缓存时如实说明", async () => {
			lastReadBoardQuery.fetchLastReadPeerKanbanInstanceWorkspaceBoard.mockResolvedValue(null);
			act(() => {
				root.render(<UnavailableProjectRuntimeState project={PEER_PROJECT} onRecheck={() => {}} />);
			});
			await flushQuery();
			expect(container.textContent).toContain("本机没有缓存过这个项目的看板");
		});

		it("撤权时不读也不展示旧数据", async () => {
			lastReadBoardQuery.fetchLastReadPeerKanbanInstanceWorkspaceBoard.mockClear();
			act(() => {
				root.render(
					<UnavailableProjectRuntimeState
						project={{
							...PEER_PROJECT,
							availability: { status: "unavailable", reason: "owning_peer_kanban_instance_access_denied" },
						}}
						onRecheck={() => {}}
					/>,
				);
			});
			await flushQuery();
			expect(lastReadBoardQuery.fetchLastReadPeerKanbanInstanceWorkspaceBoard).not.toHaveBeenCalled();
			expect(container.textContent).toContain("授权已被撤销");
		});

		it("本地隧道转发端口未监听时，明确区分于远端所属实例不可达并标明当前端点", async () => {
			lastReadBoardQuery.fetchLastReadPeerKanbanInstanceWorkspaceBoard.mockResolvedValue(null);
			act(() => {
				root.render(
					<UnavailableProjectRuntimeState
						project={{
							...PEER_PROJECT,
							owningPeerKanbanInstance: {
								...PEER_PROJECT.owningPeerKanbanInstance!,
								reachabilityFailureReasonCode: "local_tunnel_port_not_listening",
								activeIngressEndpointId: "zorocloud-tunnel",
								activeIngressEndpointLabel: "ZoroCloud 隧道",
								activeIngressEndpointBaseUrl: "https://127.0.0.1:13611",
							},
						}}
						onRecheck={() => {}}
					/>,
				);
			});
			await flushQuery();
			expect(container.textContent).toContain("本机转发端口未监听（本地中转隧道未启动或已退出）");
			expect(container.textContent).toContain("ZoroCloud 隧道 · https://127.0.0.1:13611");
		});
	});
});
