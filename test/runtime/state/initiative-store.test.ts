import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";

vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须通过 guarded runner 提供独占测试目录。");
	return {
		...actual,
		lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(`${guardedTestDirectory}/..`),
	};
});

import { createInitiativeStore, initiativeStore } from "../../../src/state/initiative-store";

let directory = "";
let now = 100;
const initiativeId = "11111111-1111-4111-8111-111111111111";

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "initiative-store-test-"));
	now = 100;
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

describe("initiative store", () => {
	it("创建、幂等重试、编辑、归档与重启读取保持完整记录", async () => {
		const store = createInitiativeStore(join(directory, "initiatives.json"), () => now);
		const created = await store.create({ initiativeId, title: " Attention ", description: " Keep context " });
		expect(created).toMatchObject({ title: "Attention", description: "Keep context", archivedAt: null });
		expect((await store.create({ initiativeId, title: "Attention", description: "Keep context" })).updatedAt).toBe(
			100,
		);
		await expect(store.create({ initiativeId, title: "Different" })).rejects.toThrow("已存在");
		now = 101;
		const updated = await store.update({ initiativeId, title: "Attention v2", description: null });
		expect(updated).toMatchObject({ createdAt: 100, updatedAt: 101, description: null });
		now = 102;
		expect((await store.setArchived({ initiativeId, isArchived: true })).archivedAt).toBe(102);
		expect((await store.setArchived({ initiativeId, isArchived: true })).updatedAt).toBe(102);
		const restarted = createInitiativeStore(join(directory, "initiatives.json"), () => now);
		expect(await restarted.readById(initiativeId)).toMatchObject({ title: "Attention v2", archivedAt: 102 });
	});

	it("并发创建不会丢失记录", async () => {
		const store = createInitiativeStore(join(directory, "initiatives.json"), () => now);
		await Promise.all(
			Array.from({ length: 8 }, (_, index) => store.create({ title: `Initiative ${index}`, description: null })),
		);
		expect(await store.list()).toHaveLength(8);
	});
	it("单例在每次读写时解析当前 HOME，不冻结导入时的状态目录", async () => {
		const previousHome = process.env.HOME;
		process.env.HOME = directory;
		try {
			await initiativeStore.create({ title: "Isolated", description: null });
			await access(join(directory, ".cline", "kanban", "initiatives.json"));
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});
});
