import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	fingerprintBacklogTaskStartReadinessInput,
	fingerprintBacklogTaskUnconditionedDirectStartInput,
	readRestrictedBacklogTaskReadinessEvidence,
} from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-evidence";
import type { RuntimeBoardCard, RuntimeBoardData } from "../../../src/core/api-contract";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

function card(overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id: "task-a",
		title: "Task",
		prompt: "Prompt",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("backlog readiness execution metadata", () => {
	it("置顶 revisit 与 Initiative 归属不会改变启动输入指纹", () => {
		const original = card();
		const decorated = card({
			pinnedToTaskPinboardAt: 1,
			taskPinboardPinReason: "watch",
			taskPinboardPinRevisitWithinMs: 259_200_000,
			taskInitiativeId: "11111111-1111-4111-8111-111111111111",
		});
		expect(fingerprintBacklogTaskStartReadinessInput(decorated)).toBe(
			fingerprintBacklogTaskStartReadinessInput(original),
		);
		expect(fingerprintBacklogTaskUnconditionedDirectStartInput(decorated)).toBe(
			fingerprintBacklogTaskUnconditionedDirectStartInput(original),
		);
	});

	it("按目标 commit 树读取文件与搜索与干净工作树逐字节一致（含缺失文件、仓内软链、CRLF），并继续拦截敏感路径和越界软链", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({
			repositoryDirectoryName: "commit-tree-evidence-repo",
			initialBranchName: "main",
		});
		writeFileSync(join(repository.repositoryPath, ".gitattributes"), "crlf.txt text eol=crlf\n");
		writeFileSync(join(repository.repositoryPath, "feature.ts"), "export const feature = 1;\n");
		writeFileSync(join(repository.repositoryPath, "crlf.txt"), "line1\nline2\n");
		mkdirSync(join(repository.repositoryPath, "real-dir"), { recursive: true });
		writeFileSync(join(repository.repositoryPath, "real-dir", "nested.ts"), "export const nested = true;\n");
		symlinkSync("real-dir", join(repository.repositoryPath, "linked-dir"));
		symlinkSync("feature.ts", join(repository.repositoryPath, "feature-link.ts"));
		symlinkSync("../outside.ts", join(repository.repositoryPath, "escape-link.ts"));
		writeFileSync(join(repository.repositoryPath, ".env.local"), "SECRET=1\n");
		const baseCommit = repository.commitAllRepositoryFilesAtDate({
			message: "基线提交",
			authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
		});
		const { worktreePath: cleanWorktreePath } = repository.createLinkedWorktree({
			worktreeDirectoryName: "clean-worktree",
			branchName: "clean-branch",
		});
		// 弄脏主仓库工作树，模拟生产环境主仓存在未提交与未跟踪文件。
		writeFileSync(join(repository.repositoryPath, "feature.ts"), "export const feature = 999;\n");
		writeFileSync(join(repository.repositoryPath, "untracked.sqlite3"), "sqlite-bytes");

		const emptyBoard: RuntimeBoardData = { columns: [] };
		for (const filePath of ["feature.ts", "feature-link.ts", "linked-dir/nested.ts", "crlf.txt", "missing-file.ts"]) {
			const fileFromCommit = await readRestrictedBacklogTaskReadinessEvidence({
				repositoryPath: repository.repositoryPath,
				repositoryTreeCommit: baseCommit,
				board: emptyBoard,
				kind: "read_repository_file",
				reference: filePath,
			});
			const fileFromCleanWorktree = await readRestrictedBacklogTaskReadinessEvidence({
				repositoryPath: cleanWorktreePath,
				board: emptyBoard,
				kind: "read_repository_file",
				reference: filePath,
			});
			expect(fileFromCommit).toEqual(fileFromCleanWorktree);
		}

		for (const query of ["feature", "line1"]) {
			const searchFromCommit = await readRestrictedBacklogTaskReadinessEvidence({
				repositoryPath: repository.repositoryPath,
				repositoryTreeCommit: baseCommit,
				board: emptyBoard,
				kind: "search_repository",
				reference: query,
			});
			const searchFromCleanWorktree = await readRestrictedBacklogTaskReadinessEvidence({
				repositoryPath: cleanWorktreePath,
				board: emptyBoard,
				kind: "search_repository",
				reference: query,
			});
			expect(searchFromCommit).toEqual(searchFromCleanWorktree);
		}

		for (const forbidden of [".env.local", "../outside.ts", ".git/config", "escape-link.ts"]) {
			const blocked = await readRestrictedBacklogTaskReadinessEvidence({
				repositoryPath: repository.repositoryPath,
				repositoryTreeCommit: baseCommit,
				board: emptyBoard,
				kind: "read_repository_file",
				reference: forbidden,
			});
			expect(blocked).toHaveProperty("unavailableReason");
		}
	});
});
