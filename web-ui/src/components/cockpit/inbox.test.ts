import type { CockpitList, CockpitRow } from "@runtime-contract";
import { expect, it, vi } from "vitest";
import { conversationHost, mergeInbox, sourceWaiter } from "./inbox";
import { requestKey } from "./request";

function source(id: string, parity: number, length: number) {
	const rows = Array.from(
		{ length },
		(_, index): CockpitRow => ({
			itemId: String(index),
			occurrenceId: "first",
			revision: "original",
			handlingVersion: "one",
			section: "pending",
			source: "native",
			workspaceId: "books",
			taskId: "cover",
			taskCreatedAt: 1,
			conversationSessionId: "main",
			headline: "选择纸张",
			waitingOn: null,
			deliveryOutcome: "not_applicable",
			askedAt: 2 * index + parity,
			detectedAt: null,
			revisitAt: null,
			href: "?view=cockpit",
		}),
	);
	const page: CockpitList = {
		projects: ["books"],
		sources: [],
		complete: true,
		counts: { pending: length, notice: 0, review: 0, decisions: 0, handled: 0, materials: 0, held: 0, conflicts: 0 },
		section: "pending",
		generation: "one",
		version: "one",
		protocol: 1,
		offset: 0,
		nextOffset: null,
		rows,
	};
	return { id, label: id || "本机", page };
}

it("同名项目与同号事项按所属分开，跨页按提问时间排列", () => {
	const sources = [source("", 1, 51), source("other", 0, 23)];
	const first = mergeInbox(sources, {}, null);
	const second = mergeInbox(sources, { offset: 50 }, null);
	expect(first?.counts.pending).toBe(74);
	expect(first?.nextOffset).toBe(50);
	expect(second?.nextOffset).toBeNull();
	const rows = [...(first?.rows ?? []), ...(second?.rows ?? [])];
	expect(rows.map((r) => r.askedAt)).toEqual([...rows.map((r) => r.askedAt)].sort((a, b) => Number(a) - Number(b)));
	expect(new Set(rows.map(requestKey)).size).toBe(74);
	expect(mergeInbox(sources, { workspaceId: "other~books" }, null)?.counts.pending).toBe(23);
	expect(mergeInbox(sources, { workspaceId: "books" }, null)?.counts.pending).toBe(51);
	expect(mergeInbox(sources, {}, { owner: undefined, itemId: "42" })?.offset).toBe(50);
});

it("对端缺失时保留本机数据与不完整标记", () => {
	const page = mergeInbox([source("", 0, 1), { id: "other", label: "画室", error: "连接中断" }], {}, null);
	expect(page).toMatchObject({
		complete: false,
		counts: { pending: 1 },
		sources: [{ source: "项目目录", status: "unavailable" }],
	});
});

const { wait, readDevices } = vi.hoisted(() => ({ wait: vi.fn(), readDevices: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ cockpit: { waitForSources: { mutate: wait }, devices: { mutate: readDevices } } }),
}));
vi.mock("@/runtime/kanban-web-ui-page-load-request-origin-nonce-store", () => ({
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests: () => "test",
}));

it("一条连接合并两端等待，同代续订，单端失败和目录变更分别处理", async () => {
	vi.useFakeTimers();
	const controller = new AbortController();
	const directory = { revision: 1, local: "画室", peers: [{ id: "illustration", label: "展厅", disabled: false }] };
	const changed = vi.fn(),
		connection = vi.fn();
	const subscribe = sourceWaiter(directory, controller.signal, changed, connection);
	try {
		wait.mockResolvedValueOnce({ kind: "source", owner: "", generation: "same" });
		const both = [subscribe("", "same"), subscribe("illustration", "peer")];
		await vi.advanceTimersByTimeAsync(60);
		expect(await Promise.all(both)).toEqual(["same", "peer"]);
		expect(wait).toHaveBeenCalledOnce();
		expect(wait.mock.calls[0]?.[0].sources).toHaveLength(2);
		wait.mockResolvedValueOnce({ kind: "error", owner: "illustration", reason: "offline" });
		const local = subscribe("", "local");
		const peer = subscribe("illustration", "peer").catch((e) => e.reason);
		await vi.advanceTimersByTimeAsync(60);
		expect(await peer).toBe("offline");
		wait.mockRejectedValueOnce(new Error("链路中断"));
		await vi.advanceTimersByTimeAsync(60);
		expect(connection).toHaveBeenLastCalledWith(true);
		readDevices.mockResolvedValueOnce(directory);
		let signalChange!: () => void;
		wait.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					signalChange = () => resolve({ kind: "source", owner: "", generation: "new" });
				}),
		);
		await vi.advanceTimersByTimeAsync(1000);
		expect(connection).toHaveBeenLastCalledWith(false);
		signalChange();
		expect(await local).toBe("new");
		expect(connection).toHaveBeenLastCalledWith(false);
		const next = { ...directory, revision: 2, peers: [{ ...directory.peers[0], disabled: true }] };
		wait.mockResolvedValueOnce({ kind: "devices", directory: next });
		void subscribe("", "new");
		await vi.advanceTimersByTimeAsync(60);
		expect(changed).toHaveBeenCalledWith(next);
		const calls = wait.mock.calls.length;
		await vi.advanceTimersByTimeAsync(3000);
		expect(wait).toHaveBeenCalledTimes(calls);
	} finally {
		controller.abort();
		vi.useRealTimers();
	}
});

it("多个主持端不按清单顺序选取，无法确认时分设备提示", () => {
	const peers = [
		{ id: "a", label: "展厅", disabled: false },
		{ id: "b", label: "画室", disabled: false },
	];
	const source = { host: { configured: true, supportsConversation: true } };
	expect(conversationHost(peers, { a: source, b: source })).toMatchObject({
		hostProblem: { label: "请核对", message: expect.stringContaining("多台") },
	});
	expect(conversationHost(peers, { b: source }).host).toMatchObject({ id: "b", label: "画室" });
	expect(
		conversationHost(peers, { a: { error: "权限不足或配对已失效" }, b: { error: "连接中断" } }).hostProblem?.message,
	).toMatch(/展厅 权限不足.*连不上 画室/);
	expect(conversationHost([], {}, false).hostProblem?.label).toBe("连接中");
	expect(conversationHost([], {}, true, true).hostProblem?.label).toBe("连接异常");
	expect(conversationHost(peers, { b: { ...source, error: "连接中断" } }).host?.id).toBe("b");
	expect(conversationHost(peers, { a: { error: "连接中断" } }).hostProblem?.label).toBe("连接中");
	expect(
		conversationHost(
			peers.map((p) => ({ ...p, disabled: true })),
			{},
		).hostProblem?.label,
	).toBe("请核对");
});

it("同刻按事项和设备排序，归队不改变队列位置，旧端缺时间排最后", () => {
	const a = source("", 0, 3);
	const b = source("device", 0, 2);
	const first = a.page.rows[0]!;
	first.pendingReturn = { at: 600, reason: "resume" };
	a.page.rows[1]!.askedAt = 0;
	delete a.page.rows[2]!.askedAt;
	expect(mergeInbox([b, a], {}, null)?.rows.map((row) => [row.itemId, row.owner])).toEqual([
		["0", undefined],
		["0", "device"],
		["1", undefined],
		["1", "device"],
		["2", undefined],
	]);
});
