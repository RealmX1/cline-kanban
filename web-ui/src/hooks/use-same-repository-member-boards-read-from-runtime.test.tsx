import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	type SameRepositoryMemberBoardSnapshot,
	type SameRepositorySiblingMemberToRead,
	useSameRepositoryMemberBoardsReadFromRuntime,
} from "@/hooks/use-same-repository-member-boards-read-from-runtime";
import type { RuntimeWorkspaceStateResponse } from "@/runtime/types";

const fetchWorkspaceState = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/workspace-state-query", () => ({ fetchWorkspaceState }));

const M2 = "m2m2m2m2m2m2~cline-kanban";
const LOCAL = "cline-kanban";

function response(cardTitles: string[], overrides: Partial<RuntimeWorkspaceStateResponse> = {}) {
	return {
		repoPath: "/m2/cline-kanban",
		statePath: "/m2/state",
		git: { currentBranch: "main", defaultBranch: "main", branches: [] },
		board: {
			columns: [
				{
					id: "review",
					title: "Review",
					cards: cardTitles.map((title, index) => ({
						id: `t${index}`,
						title,
						prompt: title,
						startInPlanMode: false,
						baseRef: "main",
						createdAt: 1,
						updatedAt: 1,
					})),
				},
			],
		},
		sessions: {},
		revision: 1,
		...overrides,
	} as unknown as RuntimeWorkspaceStateResponse;
}

type HookResult = ReturnType<typeof useSameRepositoryMemberBoardsReadFromRuntime>;

// normalizeBoardData 会补齐五列并按固定顺序排列：按列 id 取。
function reviewCards(snapshot: SameRepositoryMemberBoardSnapshot | undefined) {
	return snapshot?.board.columns.find((column) => column.id === "review")?.cards ?? [];
}

describe("useSameRepositoryMemberBoardsReadFromRuntime", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latest: HookResult | null = null;

	function Harness(props: {
		members: SameRepositorySiblingMemberToRead[];
		seeds?: SameRepositoryMemberBoardSnapshot[];
		enabled?: boolean;
	}) {
		latest = useSameRepositoryMemberBoardsReadFromRuntime({
			siblingMembers: props.members,
			seedSnapshots: props.seeds ?? [],
			enabled: props.enabled ?? true,
		});
		return null;
	}

	const remote = (overrides: Partial<SameRepositorySiblingMemberToRead> = {}): SameRepositorySiblingMemberToRead => ({
		workspaceId: M2,
		isOnAnotherKanbanInstance: true,
		isReadable: true,
		changeHint: "h0",
		...overrides,
	});

	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		fetchWorkspaceState.mockReset();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		latest = null;
	});

	async function flush() {
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
	}

	it("新成员立即读；远端按 15s 兜底轮询并单飞；内容不变时快照与卡对象引用都不变", async () => {
		fetchWorkspaceState.mockResolvedValue(response(["a"]));
		await act(async () => root.render(<Harness members={[remote()]} />));
		await flush();
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(1);
		const first = latest?.snapshotsByWorkspaceId.get(M2);
		expect(reviewCards(first).map((card) => card.title)).toEqual(["a"]);
		expect(latest?.readStatusByWorkspaceId.get(M2)).toBe("loaded");

		await act(async () => vi.advanceTimersByTime(5_000));
		await flush();
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(1);

		await act(async () => vi.advanceTimersByTime(10_500));
		await flush();
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(2);
		expect(latest?.snapshotsByWorkspaceId.get(M2)).toBe(first);

		// 第二张卡出现：快照更新，未变的卡沿用旧对象。
		fetchWorkspaceState.mockResolvedValue(response(["a", "b"]));
		await act(async () => vi.advanceTimersByTime(15_500));
		await flush();
		const second = latest?.snapshotsByWorkspaceId.get(M2);
		expect(second).not.toBe(first);
		expect(reviewCards(second)[0]).toBe(reviewCards(first)[0]);

		// 单飞：上一次没回来时不再发。
		let resolveSlow: (value: RuntimeWorkspaceStateResponse) => void = () => undefined;
		fetchWorkspaceState.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveSlow = resolve;
				}),
		);
		await act(async () => vi.advanceTimersByTime(15_500));
		const callsWithSlowInFlight = fetchWorkspaceState.mock.calls.length;
		await act(async () => vi.advanceTimersByTime(20_000));
		expect(fetchWorkspaceState.mock.calls.length).toBe(callsWithSlowInFlight);
		await act(async () => resolveSlow(response(["a", "b"])));
	});

	it("读失败保留上一份；所属设备不可读时停止轮询、保留快照、状态为 paused", async () => {
		fetchWorkspaceState.mockResolvedValue(response(["a"]));
		await act(async () => root.render(<Harness members={[remote()]} />));
		await flush();
		fetchWorkspaceState.mockRejectedValue(new Error("timeout"));
		await act(async () => vi.advanceTimersByTime(15_500));
		await flush();
		expect(latest?.readStatusByWorkspaceId.get(M2)).toBe("failed");
		expect(reviewCards(latest?.snapshotsByWorkspaceId.get(M2))).toHaveLength(1);

		await act(async () => root.render(<Harness members={[remote({ isReadable: false })]} />));
		const calls = fetchWorkspaceState.mock.calls.length;
		await act(async () => vi.advanceTimersByTime(20_000));
		expect(fetchWorkspaceState.mock.calls.length).toBe(calls);
		expect(latest?.readStatusByWorkspaceId.get(M2)).toBe("paused");
		expect(reviewCards(latest?.snapshotsByWorkspaceId.get(M2))).toHaveLength(1);
	});

	it("本机兄弟：变化提示变了就去抖重读，没变时只有 15s 兜底", async () => {
		fetchWorkspaceState.mockResolvedValue(response(["a"]));
		const local = (changeHint: string): SameRepositorySiblingMemberToRead => ({
			workspaceId: LOCAL,
			isOnAnotherKanbanInstance: false,
			isReadable: true,
			changeHint,
		});
		await act(async () => root.render(<Harness members={[local("h0")]} />));
		await flush();
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(1);
		await act(async () => vi.advanceTimersByTime(5_000));
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(1);
		await act(async () => root.render(<Harness members={[local("h1")]} />));
		await act(async () => vi.advanceTimersByTime(100));
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(1);
		await act(async () => vi.advanceTimersByTime(300));
		await flush();
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(2);
		await act(async () => vi.advanceTimersByTime(15_100));
		await flush();
		expect(fetchWorkspaceState).toHaveBeenCalledTimes(3);
	});

	it("种子立即可见；不启用时不读；手动重读", async () => {
		fetchWorkspaceState.mockResolvedValue(response(["fresh"]));
		const seed: SameRepositoryMemberBoardSnapshot = {
			workspaceId: M2,
			board: { columns: [{ id: "review", title: "Review", cards: [] }] },
			sessions: {},
			workspacePath: "/m2/cline-kanban",
		};
		await act(async () => root.render(<Harness members={[remote()]} seeds={[seed]} enabled={false} />));
		expect(latest?.snapshotsByWorkspaceId.get(M2)).toBe(seed);
		expect(fetchWorkspaceState).not.toHaveBeenCalled();
		await act(async () => root.render(<Harness members={[remote()]} seeds={[seed]} enabled />));
		await flush();
		act(() => latest?.requestMemberReread(M2));
		await flush();
		expect(fetchWorkspaceState).toHaveBeenCalled();
		expect(reviewCards(latest?.snapshotsByWorkspaceId.get(M2))[0]?.title).toBe("fresh");
	});

	it("成员离开兄弟集合（变成当前项目）后丢掉旧快照；再回来时用种子并立即重读，不回退到切走前的旧看板", async () => {
		fetchWorkspaceState.mockResolvedValue(response(["old"]));
		await act(async () => root.render(<Harness members={[remote()]} />));
		await flush();
		expect(reviewCards(latest?.snapshotsByWorkspaceId.get(M2))[0]?.title).toBe("old");

		// M2 成了当前项目（不再是兄弟成员）：它的快照被丢掉。
		await act(async () => root.render(<Harness members={[]} />));
		await flush();
		expect(latest?.snapshotsByWorkspaceId.size).toBe(0);

		// 切回去：M2 又成了兄弟成员，种子是它作为当前项目时最后一次水合好的看板；变化提示没变也立即重读。
		fetchWorkspaceState.mockClear();
		fetchWorkspaceState.mockReturnValue(new Promise(() => {}));
		const seed: SameRepositoryMemberBoardSnapshot = {
			workspaceId: M2,
			board: { columns: [{ id: "review", title: "Review", cards: [] }] },
			sessions: {},
			workspacePath: "/m2/cline-kanban",
		};
		await act(async () => root.render(<Harness members={[remote()]} seeds={[seed]} />));
		await flush();
		expect(latest?.snapshotsByWorkspaceId.get(M2)).toBe(seed);
		expect(fetchWorkspaceState).toHaveBeenCalledWith(M2);
	});
});
