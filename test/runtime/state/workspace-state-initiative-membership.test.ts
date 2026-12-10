import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

import type { RuntimeBoardCard, RuntimeBoardData } from "../../../src/core/api-contract";
import { initiativeStore } from "../../../src/state/initiative-store";
import { loadWorkspaceContext, saveWorkspaceState } from "../../../src/state/workspace-state";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../../utilities/task-mutation-intent-for-test-fixture";

function card(initiativeId?: string): RuntimeBoardCard {
	return {
		id: "task-a",
		title: "Task",
		prompt: "Prompt",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...(initiativeId ? { taskInitiativeId: initiativeId } : {}),
	};
}

function board(card: RuntimeBoardCard): RuntimeBoardData {
	return { columns: [{ id: "backlog", title: "Backlog", cards: [card] }] };
}

describe("workspace saveState Initiative membership", () => {
	let fixture: ReturnType<typeof createIsolatedGitTestWorkspaceFixture> | null = null;
	let previousHome: string | undefined;
	afterEach(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		fixture?.cleanup();
		fixture = null;
	});

	it("新卡只接受未归档 Initiative，已有 unavailable 归属仍保留供用户清除", async () => {
		fixture = createIsolatedGitTestWorkspaceFixture();
		previousHome = process.env.HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		const repositoryPath = join(fixture.ownedIntegrationProjectsDirectoryPath, "project");
		mkdirSync(repositoryPath, { recursive: true });
		fixture.createNonBareRepositoryAtOwnedPath({ repositoryPath, initialBranchName: "main" });
		await loadWorkspaceContext(repositoryPath);
		const unknownId = "11111111-1111-4111-8111-111111111111";
		await expect(
			saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: board(card(unknownId)),
				sessions: {},
			}),
		).rejects.toThrow("不存在");
		const initiative = await initiativeStore.create({ title: "Alpha", description: null });
		await saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
			board: board(card(initiative.initiativeId)),
			sessions: {},
		});
		await initiativeStore.setArchived({ initiativeId: initiative.initiativeId, isArchived: true });
		await saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
			board: board(card(initiative.initiativeId)),
			sessions: {},
		});
		await expect(
			saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: {
					columns: [
						{
							id: "backlog",
							title: "Backlog",
							cards: [card(initiative.initiativeId), { ...card(unknownId), id: "task-b" }],
						},
					],
				},
				sessions: {},
			}),
		).rejects.toThrow("不存在");
	});
});
