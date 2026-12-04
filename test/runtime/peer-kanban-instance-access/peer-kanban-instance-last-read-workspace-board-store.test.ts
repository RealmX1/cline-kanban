import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeWorkspaceStateResponseSchema } from "../../../src/core/api-contract";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import {
	createPeerKanbanInstanceLastReadWorkspaceBoardStore,
	PeerKanbanInstanceLastReadWorkspaceBoardUnreadableError,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import { createTempDir } from "../../utilities/temp-dir";

// 聚合方「上次读到的远端看板」缓存：落盘、节流、跨重启读回、撤权删除、坏文件按没有处理。

const PEER = "bbbbbbbbbbbb";
const OTHER_PEER = "cccccccccccc";

function boardWithPrompt(qualifiedWorkspaceId: string, prompt: string) {
	return {
		repoPath: `/owner/${qualifiedWorkspaceId}`,
		statePath: "/owner/state",
		git: { currentBranch: "main", defaultBranch: "main", branches: [] },
		revision: 3,
		board: {
			columns: [
				{
					id: "backlog",
					title: "Backlog",
					cards: [{ id: "abc12", prompt, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt: 2 }],
				},
			],
		},
		sessions: {},
	};
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function storageRoot() {
	const temp = createTempDir("kanban-peer-last-read-board-");
	cleanups.push(temp.cleanup);
	return temp.path;
}

describe("上次读到的远端看板缓存", () => {
	it("夹具本身是合法的看板", () => {
		expect(runtimeWorkspaceStateResponseSchema.safeParse(boardWithPrompt(`${PEER}~proj`, "x")).success).toBe(true);
	});

	it("记下后立即落盘（0600），换一个实例（模拟 runtime 重启）也读得回", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		store.record(qualified, boardWithPrompt(qualified, "第一版"), 0);
		await store.flush();
		const files = await readdir(join(root, "peer-workspace-board-snapshots", PEER));
		expect(files).toHaveLength(1);
		const filePath = join(root, "peer-workspace-board-snapshots", PEER, files[0] ?? "");
		expect((await stat(filePath)).mode & 0o777).toBe(0o600);
		// 文件名不含对端给的 workspaceId 原文。
		expect(files[0]).not.toContain("proj");

		const afterRestart = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		const read = await afterRestart.read(qualified);
		expect(read?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("第一版");
		expect(read?.capturedAtEpochMs).toBeGreaterThan(0);
	});

	it("节流窗口内再次读到：内存里是最新的那份，窗口到了才写盘", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({
			storageDirectoryPath: () => root,
			persistIntervalMs: 60_000,
		});
		store.record(qualified, boardWithPrompt(qualified, "第一版"), 0);
		await new Promise((resolve) => setTimeout(resolve, 50));
		store.record(qualified, boardWithPrompt(qualified, "第二版"), 0);
		expect((await store.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("第二版");
		const onDisk = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		expect((await onDisk.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("第一版");
		await store.flush();
		expect((await onDisk.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("第二版");
	});

	it("删除一个实例的缓存：盘上与尚未写盘的都清掉，其他实例不受影响", async () => {
		const root = storageRoot();
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({
			storageDirectoryPath: () => root,
			persistIntervalMs: 60_000,
		});
		const mine = `${PEER}~proj`;
		const other = `${OTHER_PEER}~proj`;
		store.record(mine, boardWithPrompt(mine, "已落盘"), 0);
		store.record(other, boardWithPrompt(other, "别的实例"), 0);
		await store.flush();
		store.record(mine, boardWithPrompt(mine, "还在节流"), 0);
		await store.removeAllOfPeer(PEER);
		expect(await store.read(mine)).toBeNull();
		await store.flush();
		expect(await store.read(mine)).toBeNull();
		expect((await store.read(other))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("别的实例");
	});

	it("读不了的缓存文件按没有处理；不合法的项目 ID 不记录", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		store.record(qualified, boardWithPrompt(qualified, "x"), 0);
		await store.flush();
		const directory = join(root, "peer-workspace-board-snapshots", PEER);
		const [fileName] = await readdir(directory);
		const filePath = join(directory, fileName ?? "");
		const persisted = JSON.parse(await readFile(filePath, "utf8")) as { workspaceState: { board: unknown } };
		persisted.workspaceState.board = "不是看板";
		await writeFile(filePath, JSON.stringify(persisted));
		const afterRestart = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		expect(await afterRestart.read(qualified)).toBeNull();

		store.record("proj-without-instance", boardWithPrompt("x", "x"), 0);
		await store.flush();
		expect(await store.read("proj-without-instance")).toBeNull();
	});

	it("清理之前发出、清理之后才返回的读取不写回；清理之后发出的照常记录", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		const generationBeforeRevocation = store.currentPurgeGenerationOfPeer(PEER);
		await store.removeAllOfPeer(PEER);
		store.record(qualified, boardWithPrompt(qualified, "撤权前就在路上"), generationBeforeRevocation);
		await store.flush();
		expect(await store.read(qualified)).toBeNull();
		await expect(readdir(join(root, "peer-workspace-board-snapshots", PEER))).rejects.toThrow();

		store.record(qualified, boardWithPrompt(qualified, "恢复之后"), store.currentPurgeGenerationOfPeer(PEER));
		await store.flush();
		expect((await store.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("恢复之后");
	});

	it("写盘失败时这一份留在内存里，读取仍然拿得到", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		// 让快照目录无法创建：同名位置放一个普通文件。
		await writeFile(join(root, "peer-workspace-board-snapshots"), "挡路");
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		store.record(qualified, boardWithPrompt(qualified, "只在内存"), 0);
		await store.flush();
		expect((await store.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("只在内存");
	});

	it("缓存文件在却读不出来：报读取失败，不说成没有缓存", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		store.record(qualified, boardWithPrompt(qualified, "x"), 0);
		await store.flush();
		const directory = join(root, "peer-workspace-board-snapshots", PEER);
		const [fileName] = await readdir(directory);
		const filePath = join(directory, fileName ?? "");
		await rm(filePath);
		await mkdir(filePath);
		const afterRestart = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		await expect(afterRestart.read(qualified)).rejects.toBeInstanceOf(
			PeerKanbanInstanceLastReadWorkspaceBoardUnreadableError,
		);
	});

	it("并发删目录尚未收尾时新代次写盘会等删完再落盘，不被尾随的旧删除抹掉", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		store.record(qualified, boardWithPrompt(qualified, "旧版"), store.currentPurgeGenerationOfPeer(PEER));
		await store.flush();

		const originalRemovePath = lockedFileSystem.removePath.bind(lockedFileSystem);
		let removeCallCount = 0;
		let releaseSecondRemove!: () => void;
		const secondRemoveStarted = new Promise<void>((resolve) => {
			vi.spyOn(lockedFileSystem, "removePath").mockImplementation(async (targetPath, options) => {
				removeCallCount += 1;
				if (removeCallCount === 2) {
					resolve();
					await new Promise<void>((release) => {
						releaseSecondRemove = release;
					});
				}
				return await originalRemovePath(targetPath, options);
			});
		});

		// 模拟目录读取与握手并发观察到 401，连续触发两次 removeAllOfPeer。
		const firstPurge = store.removeAllOfPeer(PEER);
		const secondPurge = store.removeAllOfPeer(PEER);
		await firstPurge;
		await secondRemoveStarted;

		// 第一次删目录已经完成、第二次删目录仍在收尾时，盘上旧缓存不可见，新代次写盘必须排在第二次删目录之后。
		expect(await store.read(qualified)).toBeNull();
		store.record(qualified, boardWithPrompt(qualified, "新版"), store.currentPurgeGenerationOfPeer(PEER));
		let flushResolved = false;
		const flushPromise = store.flush().then(() => {
			flushResolved = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(flushResolved).toBe(false);
		expect((await store.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("新版");

		releaseSecondRemove();
		await Promise.all([secondPurge, flushPromise]);

		expect((await store.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("新版");
		const afterRestart = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		expect((await afterRestart.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("新版");
	});

	it("删目录还在收尾时不会读回盘上旧快照；等待写盘期间再来一次清理会放弃该次写入，重复 flush 复用同一写盘", async () => {
		const root = storageRoot();
		const qualified = `${PEER}~proj`;
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore({ storageDirectoryPath: () => root });
		store.record(qualified, boardWithPrompt(qualified, "旧版"), store.currentPurgeGenerationOfPeer(PEER));
		await store.flush();

		const originalRemovePath = lockedFileSystem.removePath.bind(lockedFileSystem);
		let releaseFirstRemove!: () => void;
		let removeCalls = 0;
		const firstRemoveStarted = new Promise<void>((resolve) => {
			vi.spyOn(lockedFileSystem, "removePath").mockImplementation(async (targetPath, options) => {
				removeCalls += 1;
				if (removeCalls === 1) {
					resolve();
					await new Promise<void>((release) => {
						releaseFirstRemove = release;
					});
				}
				return await originalRemovePath(targetPath, options);
			});
		});

		const writeSpy = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic");

		const firstPurge = store.removeAllOfPeer(PEER);
		await firstRemoveStarted;
		// 删目录尚未真正移除磁盘文件，read 也必须立即返回 null。
		expect(await store.read(qualified)).toBeNull();

		// 等待删目录期间记录一份新快照并连续调用两次 flush，随后再来一次清理应作废该份写入。
		store.record(qualified, boardWithPrompt(qualified, "中间版"), store.currentPurgeGenerationOfPeer(PEER));
		const flushA = store.flush();
		const flushB = store.flush();
		const secondPurge = store.removeAllOfPeer(PEER);

		releaseFirstRemove();
		await Promise.all([firstPurge, secondPurge, flushA, flushB]);
		expect(writeSpy).not.toHaveBeenCalled();
		expect(await store.read(qualified)).toBeNull();

		// 清理全部结束后，对同一份待写记录并发调用两次 flush 只触发一次落盘。
		store.record(qualified, boardWithPrompt(qualified, "最终版"), store.currentPurgeGenerationOfPeer(PEER));
		await Promise.all([store.flush(), store.flush()]);
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect((await store.read(qualified))?.workspaceState.board.columns[0]?.cards[0]?.prompt).toBe("最终版");
	});
});
