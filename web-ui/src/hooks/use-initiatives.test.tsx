import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSharedInitiativesForTests, type UseInitiativesOptions, useInitiatives } from "@/hooks/use-initiatives";
import type { RuntimeInitiative, RuntimeProjectSummary } from "@/runtime/types";

const list = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/initiative-query", () => ({
	listInitiativesOnRuntime: list,
	createInitiativeOnRuntime: create,
	updateInitiativeOnRuntime: vi.fn(),
	setInitiativeArchivedOnRuntime: vi.fn(),
}));

function Harness({
	enabled,
	projects,
	initiativeSnapshot,
	initiativeSnapshotIsAuthoritative,
}: {
	enabled: boolean;
	projects: RuntimeProjectSummary[];
	initiativeSnapshot?: UseInitiativesOptions["initiativeSnapshot"];
	initiativeSnapshotIsAuthoritative?: UseInitiativesOptions["initiativeSnapshotIsAuthoritative"];
}) {
	latest = useInitiatives({ enabled, projects, initiativeSnapshot, initiativeSnapshotIsAuthoritative });
	return null;
}

let latest: ReturnType<typeof useInitiatives>;

describe("useInitiatives", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		resetSharedInitiativesForTests();
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		list.mockReset().mockResolvedValue({ initiatives: [] });
		create.mockReset();
	});
	afterEach(async () => {
		await act(async () => {
			await vi.runAllTimersAsync();
		});
		act(() => root.unmount());
		container.remove();
		resetSharedInitiativesForTests();
		vi.useRealTimers();
	});

	it("关闭时不请求，projects_updated 后节流刷新", async () => {
		act(() => root.render(<Harness enabled={false} projects={[]} />));
		expect(list).not.toHaveBeenCalled();
		act(() => root.render(<Harness enabled projects={[]} />));
		await act(async () => {
			await vi.runAllTimersAsync();
		});
		expect(list).toHaveBeenCalledTimes(1);
		act(() => root.render(<Harness enabled projects={[]} />));
		act(() => root.render(<Harness enabled projects={[]} />));
		await act(async () => {
			await vi.runAllTimersAsync();
		});
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("首次读取失败保留错误并结束 loading", async () => {
		list.mockRejectedValue(new Error("read failed"));
		act(() => root.render(<Harness enabled projects={[]} />));
		await act(async () => {
			await vi.runAllTimersAsync();
		});
		expect(latest.error).toBe("read failed");
		expect(latest.isLoading).toBe(false);
	});

	it("已保存的创建不因随后读取失败而回滚为失败", async () => {
		const initiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 1,
			archivedAt: null,
		};
		create.mockResolvedValue(initiative);
		list.mockRejectedValue(new Error("temporary read failure"));
		act(() => root.render(<Harness enabled projects={[]} />));
		await expect(latest.createInitiative({ title: "Alpha", description: null })).resolves.toEqual(initiative);
		expect(latest.initiatives).toEqual([initiative]);
	});

	it("快照直接成为权威来源，迟到旧回执不覆盖较新版本", async () => {
		const current = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 2,
			archivedAt: 2,
		};
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[current]} />));
		expect(latest.initiatives).toEqual([current]);
		expect(list).not.toHaveBeenCalled();
		create.mockResolvedValue({ ...current, updatedAt: 1, archivedAt: null });
		list.mockResolvedValue({ initiatives: [current] });
		await latest.createInitiative({ title: "Alpha", description: null });
		expect(latest.initiatives).toEqual([current]);
	});

	it("旧列表响应与缺字段快照都不覆盖已收到的新状态", async () => {
		const current = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 2,
			archivedAt: 2,
		};
		let resolveRead!: (value: { initiatives: (typeof current)[] }) => void;
		list.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveRead = resolve;
				}),
		);
		act(() => root.render(<Harness enabled projects={[]} />));
		let refreshPromise!: Promise<void>;
		await act(async () => {
			refreshPromise = latest.refresh();
			await Promise.resolve();
		});
		expect(list).toHaveBeenCalledTimes(1);
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[current]} />));
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={undefined} />));
		resolveRead({ initiatives: [] });
		await act(async () => {
			await refreshPromise;
			await vi.runAllTimersAsync();
		});
		expect(latest.initiatives).toEqual([current]);
	});

	it("旧推送不覆盖新写入，新列表响应仍能合入，过期失败不报错", async () => {
		const current = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 2,
			archivedAt: 2,
		};
		const updated: RuntimeInitiative = { ...current, updatedAt: 3, archivedAt: null };
		const incoming: RuntimeInitiative = {
			...current,
			initiativeId: "22222222-2222-4222-8222-222222222222",
			title: "Beta",
			updatedAt: 4,
		};
		create.mockResolvedValue(updated);
		let rejectRead!: (failure: Error) => void;
		list
			.mockImplementationOnce(
				() =>
					new Promise((_, reject) => {
						rejectRead = reject;
					}),
			)
			.mockResolvedValue({ initiatives: [current, incoming] });
		const snapshot = [current];
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={snapshot} />));
		let refreshPromise!: Promise<void>;
		let createPromise!: Promise<typeof updated>;
		act(() => {
			refreshPromise = latest.refresh();
			createPromise = latest.createInitiative({ title: "Alpha", description: null });
		});
		await act(async () => {
			await Promise.resolve();
			expect(list).toHaveBeenCalledTimes(1);
			rejectRead(new Error("stale failure"));
			await expect(refreshPromise).rejects.toThrow("stale failure");
			await expect(createPromise).resolves.toEqual(updated);
			await vi.runAllTimersAsync();
		});
		expect(latest.initiatives).toEqual([incoming, updated]);
		expect(latest.error).toBeNull();
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[current]} />));
		expect(latest.initiatives).toEqual([incoming, updated]);
	});

	it("缺字段快照显式非权威时仍会补读", async () => {
		const current = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 2,
			archivedAt: 2,
		};
		list.mockResolvedValue({ initiatives: [current] });
		act(() =>
			root.render(
				<Harness enabled projects={[]} initiativeSnapshot={[current]} initiativeSnapshotIsAuthoritative={false} />,
			),
		);
		await act(async () => {
			await Promise.resolve();
			await vi.runAllTimersAsync();
		});
		expect(list).toHaveBeenCalled();
	});

	it("写入前构建的空推送不清空已确认创建", async () => {
		const initiative: RuntimeInitiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 1,
			archivedAt: null,
		};
		create.mockResolvedValue(initiative);
		list.mockResolvedValue({ initiatives: [initiative] });
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[]} />));
		await act(async () => {
			await latest.createInitiative({ title: "Alpha", description: null });
		});
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[]} />));
		expect(latest.initiatives).toEqual([initiative]);
		await act(async () => {
			await latest.refresh();
		});
		expect(latest.initiatives).toEqual([initiative]);
	});

	it("有效快照取消已排队的补读，不展示后续读取错误", async () => {
		const initiative: RuntimeInitiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 1,
			archivedAt: null,
		};
		list.mockRejectedValue(new Error("obsolete scheduled read"));
		act(() =>
			root.render(
				<Harness enabled projects={[]} initiativeSnapshot={[]} initiativeSnapshotIsAuthoritative={false} />,
			),
		);
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[initiative]} />));
		await act(async () => {
			await vi.runAllTimersAsync();
		});
		expect(list).not.toHaveBeenCalled();
		expect(latest.error).toBeNull();
		expect(latest.initiatives).toEqual([initiative]);
	});

	it("reset 后迟到的旧请求不写入新测试状态", async () => {
		const oldInitiative: RuntimeInitiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Old",
			description: null,
			createdAt: 1,
			updatedAt: 1,
			archivedAt: null,
		};
		const newInitiative: RuntimeInitiative = {
			...oldInitiative,
			initiativeId: "22222222-2222-4222-8222-222222222222",
			title: "New",
			updatedAt: 2,
		};
		let resolveOldRead!: (value: { initiatives: RuntimeInitiative[] }) => void;
		list
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveOldRead = resolve;
					}),
			)
			.mockResolvedValueOnce({ initiatives: [newInitiative] });
		act(() => root.render(<Harness enabled={false} projects={[]} />));
		let oldRefresh!: Promise<void>;
		await act(async () => {
			oldRefresh = latest.refresh();
			await Promise.resolve();
		});
		resetSharedInitiativesForTests();
		await act(async () => {
			await latest.refresh();
		});
		expect(latest.initiatives).toEqual([newInitiative]);
		await act(async () => {
			resolveOldRead({ initiatives: [oldInitiative] });
			await oldRefresh;
		});
		expect(latest.initiatives).toEqual([newInitiative]);
	});

	it("在途旧列表成功返回时合入新实体并保留较新版本", async () => {
		const current: RuntimeInitiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 2,
			archivedAt: 2,
		};
		const updated: RuntimeInitiative = { ...current, updatedAt: 3, archivedAt: null };
		const incoming: RuntimeInitiative = {
			...current,
			initiativeId: "22222222-2222-4222-8222-222222222222",
			title: "Beta",
			updatedAt: 4,
		};
		let resolveRead!: (value: { initiatives: RuntimeInitiative[] }) => void;
		list.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRead = resolve;
				}),
		);
		act(() => root.render(<Harness enabled projects={[]} />));
		let refreshPromise!: Promise<void>;
		await act(async () => {
			refreshPromise = latest.refresh();
			await Promise.resolve();
		});
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[updated]} />));
		await act(async () => {
			resolveRead({ initiatives: [current, incoming] });
			await refreshPromise;
		});
		expect(latest.initiatives).toEqual([incoming, updated]);
	});

	it("有效快照撤销已进入队列的缺字段补读", async () => {
		const initiative: RuntimeInitiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 1,
			archivedAt: null,
		};
		let rejectRead!: (failure: Error) => void;
		list
			.mockImplementationOnce(
				() =>
					new Promise((_, reject) => {
						rejectRead = reject;
					}),
			)
			.mockRejectedValue(new Error("obsolete queued read"));
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshotIsAuthoritative={false} />));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		act(() => root.render(<Harness enabled projects={[...[]]} initiativeSnapshotIsAuthoritative={false} />));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[initiative]} />));
		await act(async () => {
			rejectRead(new Error("obsolete in-flight read"));
			await vi.runAllTimersAsync();
		});
		expect(list).toHaveBeenCalledTimes(1);
		expect(latest.error).toBeNull();
		expect(latest.initiatives).toEqual([initiative]);
	});

	it("有效快照只撤销缺字段补读，保留已排队写后刷新", async () => {
		const current: RuntimeInitiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Alpha",
			description: null,
			createdAt: 1,
			updatedAt: 2,
			archivedAt: 2,
		};
		const updated: RuntimeInitiative = { ...current, updatedAt: 3, archivedAt: null };
		const incoming: RuntimeInitiative = {
			...current,
			initiativeId: "22222222-2222-4222-8222-222222222222",
			title: "Beta",
			updatedAt: 4,
		};
		create.mockResolvedValue(updated);
		let resolveRead!: (value: { initiatives: RuntimeInitiative[] }) => void;
		list
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveRead = resolve;
					}),
			)
			.mockResolvedValue({ initiatives: [current, incoming] });
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshotIsAuthoritative={false} />));
		let refreshPromise!: Promise<void>;
		let createPromise!: Promise<RuntimeInitiative>;
		await act(async () => {
			refreshPromise = latest.refresh();
			createPromise = latest.createInitiative({ title: "Alpha", description: null });
			await Promise.resolve();
			await vi.advanceTimersByTimeAsync(0);
		});
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[updated]} />));
		await act(async () => {
			resolveRead({ initiatives: [] });
			await refreshPromise;
			await createPromise;
			await vi.runAllTimersAsync();
		});
		expect(list).toHaveBeenCalledTimes(2);
		expect(latest.initiatives).toEqual([incoming, updated]);
	});

	it("reset 后迟到的写入回执不合并也不刷新", async () => {
		const oldInitiative: RuntimeInitiative = {
			initiativeId: "11111111-1111-4111-8111-111111111111",
			title: "Old",
			description: null,
			createdAt: 1,
			updatedAt: 1,
			archivedAt: null,
		};
		const newInitiative: RuntimeInitiative = {
			...oldInitiative,
			initiativeId: "22222222-2222-4222-8222-222222222222",
			title: "New",
			updatedAt: 2,
		};
		let resolveCreate!: (value: RuntimeInitiative) => void;
		create.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveCreate = resolve;
				}),
		);
		act(() => root.render(<Harness enabled={false} projects={[]} />));
		let createPromise!: Promise<RuntimeInitiative>;
		act(() => {
			createPromise = latest.createInitiative({ title: "Old", description: null });
		});
		resetSharedInitiativesForTests();
		act(() => root.render(<Harness enabled projects={[]} initiativeSnapshot={[newInitiative]} />));
		await act(async () => {
			resolveCreate(oldInitiative);
			await createPromise;
		});
		expect(latest.initiatives).toEqual([newInitiative]);
		expect(list).not.toHaveBeenCalled();
	});
});
