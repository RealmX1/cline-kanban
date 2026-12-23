import { appendFileSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	prepareWorkReceipts,
	verifyHistoricalWorkReceipts,
} from "../../../src/mainline-test-train/task-validation-receipts";
import * as store from "../../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv(store.SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR, join(fixture.fixtureRootDirectoryPath, "evidence"));
	vi.stubEnv(store.SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR, "on");
	for (const key of store.findActiveOptInRootTestEnvironmentVariables(store.rootTestExecutionEnvironment()))
		vi.stubEnv(key, undefined);
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo", initialBranchName: "main" });
	const root = realpathSync(repo.repositoryPath);
	const write = (path: string, data: string, dir = root) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), data);
	};
	const install = (dir: string) => {
		for (const p of ["", "web-ui"]) write(join(p, "node_modules/.package-lock.json"), '{"packages":{}}', dir);
	};
	const commit = (message: string) =>
		repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-19T00:00:00Z" });
	write(".gitignore", "node_modules/\ndist/\n");
	write("biome.json", "{}");
	for (const prefix of ["", "web-ui"]) {
		write(join(prefix, "package.json"), '{"name":"fixture"}');
		write(join(prefix, "package-lock.json"), '{"packages":{}}');
	}
	install(root);
	write("src/core/api.ts", "export const api = 1;");
	write("web-ui/src/card.ts", "export const card = 1;");
	const base = commit("base");
	write("task.ts", "export const task = 1;");
	commit("task");
	const candidate = () => {
		const { commitSha, treeOid, contentManifestSha256 } = store.captureCleanCandidateTreeSnapshot(root);
		return {
			current: { base, candidate: commitSha, tree: treeOid },
			past: { commit: commitSha, tree: treeOid, manifest: contentManifestSha256 },
		};
	};
	const other = () => {
		const worktree = repo.createLinkedWorktree({
			worktreeDirectoryName: "snapshot",
			branchName: "original",
		}).worktreePath;
		install(worktree);
		return worktree;
	};
	const issue = (
		scope: "typecheck" | "web:typecheck" | "root-tests" | "lint" | "web:test" | "check:full",
		time: number,
		options: { failed?: boolean; web?: boolean; directory?: string; otherEnvironment?: boolean } = {},
	) => {
		const date = (delta: number) => new Date(Date.UTC(2026, 11, 19, 1, 0, time + delta)).toISOString();
		return store.recordSharedValidationReceipt({
			repositoryPath: options.directory ?? root,
			startedAtIso: date(-1),
			concludedAtIso: date(0),
			producerKind: "mainline-test-train",
			producerRunId: "original",
			subtreeScope: options.web ? "web-ui-subtree" : "full-tree",
			suiteScope: scope,
			argv: ["npm", "run", scope === "root-tests" ? "test:full" : scope === "web:test" ? "web:test:full" : scope],
			status: options.failed ? "failed" : "passed",
			exitCode: options.failed ? 1 : 0,
			stdoutContent: "test output\n",
			stderrContent: options.failed ? "failed\n" : "",
			environmentOverrides: options.otherEnvironment ? { nodeVersion: "v99.0.0" } : undefined,
		});
	};
	return { root, write, commit, candidate, other, issue, repo };
}

describe("主验证的严格收据发现及发布前复读", () => {
	it("无桶时不散列整树，首次出现的不相关树和其他环境不阻断，首次同目标失败会阻断", async () => {
		const { root, issue, candidate, other, write, commit } = setup();
		const previous = other();
		write("src/core/api.ts", "export const api = 2;");
		commit("next");
		const { current } = candidate();
		unlinkSync((await issue("lint", 0)).receiptPath);
		const spy = vi.spyOn(store, "captureCleanCandidateTreeSnapshot");
		const empty = await prepareWorkReceipts(root, current);
		expect(spy).not.toHaveBeenCalled();
		expect(empty.coverage).toEqual([]);
		await issue("root-tests", 1, { directory: previous, failed: true });
		await issue("web:test", 1, { web: true, directory: previous, failed: true });
		await issue("lint", 2, { otherEnvironment: true, failed: true });
		empty.verify();
		await issue("typecheck", 3, { failed: true });
		expect(empty.verify).toThrow(/新增/u);
		await expect(prepareWorkReceipts(root, current)).rejects.toThrow(/后发严格失败/u);
	});
	it("不同提交可共享同树完整阶段，后端变化仅沿用相同 Web 子树", async () => {
		const { root, repo, issue, candidate, write, commit, other } = setup();
		const original = other();
		await issue("root-tests", 1);
		await issue("web:test", 2, { web: true });
		await issue("web:typecheck", 3);
		repo.runGit(["commit", "--allow-empty", "-m", "same tree"]);
		expect((await prepareWorkReceipts(root, candidate().current)).coverage).toEqual([
			"root-full-tests",
			"web:test:full",
			"web:typecheck",
		]);
		write("task.ts", "// backend change");
		commit("backend");
		const { current } = candidate();
		const changed = await prepareWorkReceipts(root, current);
		expect(changed.coverage).toEqual(["web:test:full"]);
		await issue("root-tests", 4, { directory: original, failed: true });
		changed.verify();
		vi.stubEnv(store.SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR, "off");
		expect(changed.verify).toThrow();
		expect((await prepareWorkReceipts(root, current)).coverage).toEqual([]);
	});
	it("较新损坏记录不能退回旧通过，另一独立阶段仍可用", async () => {
		const { root, issue, candidate } = setup();
		const { current } = candidate();
		await issue("web:test", 1);
		const newest = await issue("web:test", 2, { web: true });
		await issue("lint", 3);
		appendFileSync(newest.receiptPath, "broken");
		const found = await prepareWorkReceipts(root, current);
		expect(found.coverage).toEqual(["lint"]);
		await issue("typecheck", 4, { failed: true });
		expect(found.verify).toThrow(/已变化/u);
	});
	it("同树静态、Web、默认根各自发现，有 dist 时保留打包补测，等待时轻量核对日志", async () => {
		const { root, issue, candidate, write } = setup();
		const { current, past } = candidate();
		await issue("lint", 1);
		await issue("typecheck", 2);
		await issue("web:typecheck", 3);
		const origin = await issue("root-tests", 4);
		await issue("web:test", 5, { web: true });
		write("dist/cli.js", "// built");
		const result = await prepareWorkReceipts(root, current);
		expect(result).toMatchObject({
			packagedRequired: true,
			manifest: past.manifest,
			coverage: ["lint", "root-full-tests", "typecheck", "web:test:full", "web:typecheck"],
		});
		expect(result.receipts).toContainEqual({
			suite: "root-tests",
			path: origin.receiptPath,
			sha256: origin.receiptSha256,
			subtreeScope: "full-tree",
		});
		const anchor = result.receipts.filter((item) => item.subtreeScope === "full-tree");
		const verify = await verifyHistoricalWorkReceipts(root, current, past.manifest, anchor);
		result.verify();
		verify();
		await expect(verifyHistoricalWorkReceipts(root, current, past.manifest, result.receipts)).rejects.toThrow();
		appendFileSync(origin.receipt.stdoutPath, "changed");
		expect(result.verify).toThrow(/已变化/u);
		expect(verify).toThrow(/已变化/u);
		expect((await prepareWorkReceipts(root, current)).coverage).not.toContain("root-full-tests");
		await expect(verifyHistoricalWorkReceipts(root, current, past.manifest, anchor)).rejects.toThrow();
	});
	it.each([true, false])("Web 两个目标统一裁决，较新通过可用、同刻失败优先，原通过子树=%s", async (web) => {
		const { root, issue, candidate } = setup();
		const { current } = candidate();
		await issue("web:test", 1, { web });
		const first = await prepareWorkReceipts(root, current);
		expect(first.coverage).toEqual(["web:test:full"]);
		await issue("web:test", 1, { web: !web, failed: true });
		expect(first.verify).toThrow(/已变化/u);
		await expect(prepareWorkReceipts(root, current)).rejects.toThrow(/后发严格失败/u);
		await issue("web:test", 2, { web });
		expect((await prepareWorkReceipts(root, current)).coverage).toEqual(["web:test:full"]);
		const late = await issue("web:test", 3, { web: !web, failed: true });
		unlinkSync(late.receipt.stderrPath);
		await expect(prepareWorkReceipts(root, current)).rejects.toThrow(/后发严格失败/u);
	});
	it("旧树完整根证明仅可作历史锚，旧跨包配置的 Web 子树后发失败不能漏检", async () => {
		const { root, issue, candidate, other, write, commit } = setup();
		const previous = other();
		const { current: prior, past } = candidate();
		await issue("check:full", 1);
		const original = await prepareWorkReceipts(root, prior);
		expect(original.coverage).toEqual(["lint", "root-full-tests", "typecheck"]);
		write("biome.json", '{"version":2}');
		commit("new config");
		const { current } = candidate();
		const now = await prepareWorkReceipts(root, current, [past]);
		expect(now.coverage).toEqual([]);
		const verify = await verifyHistoricalWorkReceipts(root, prior, past.manifest, original.receipts);
		await issue("web:test", 3, { directory: previous, web: true, failed: true });
		expect(now.verify).toThrow(/已变化/u);
		expect(verify).toThrow(/已变化/u);
		await expect(prepareWorkReceipts(root, current, [past])).rejects.toThrow(/后发严格失败/u);
		await expect(verifyHistoricalWorkReceipts(root, prior, past.manifest, original.receipts)).rejects.toThrow(
			/后发严格失败/u,
		);
		expect((await prepareWorkReceipts(root, current)).coverage).toEqual([]);
	});
	it("旧树后发失败优先于旧根证明，当前无关的严格通过不吞掉它", async () => {
		const { root, issue, candidate, other, write, commit } = setup();
		const previous = other();
		const { current: prior, past } = candidate();
		await issue("check:full", 1);
		const original = await prepareWorkReceipts(root, prior);
		write("src/core/api.ts", "// different");
		commit("now");
		const { current } = candidate();
		await issue("root-tests", 3);
		const now = await prepareWorkReceipts(root, current, [past]);
		expect(now.coverage).toEqual(["root-full-tests"]);
		await issue("root-tests", 2, { directory: previous, failed: true });
		expect(now.verify).toThrow();
		await expect(verifyHistoricalWorkReceipts(root, prior, past.manifest, original.receipts)).rejects.toThrow(
			/后发严格失败/u,
		);
		await expect(prepareWorkReceipts(root, current, [past])).rejects.toThrow(/后发严格失败/u);
	});
	it("不把部分阶段、错误摘要、特殊环境或等待期间换入的依赖当作主锚", async () => {
		const { root, issue, candidate, write } = setup();
		const { current, past } = candidate();
		await issue("root-tests", 1);
		const first = await prepareWorkReceipts(root, current);
		await expect(verifyHistoricalWorkReceipts(root, current, past.manifest, first.receipts)).rejects.toThrow(
			/根验证证明/u,
		);
		await issue("typecheck", 2);
		await issue("lint", 3);
		const all = await prepareWorkReceipts(root, current);
		const forged = all.receipts.map((item) => ({ ...item, sha256: "0".repeat(64) }));
		await expect(verifyHistoricalWorkReceipts(root, current, past.manifest, forged)).rejects.toThrow(/原件不符/u);
		vi.stubEnv("RUN_PACKAGED_TESTS", "1");
		expect((await prepareWorkReceipts(root, current)).coverage).not.toContain("root-full-tests");
		expect(all.verify).toThrow();
		vi.stubEnv("RUN_PACKAGED_TESTS", undefined);
		write("node_modules/.package-lock.json", '{"packages":{},"new":true}');
		expect(all.verify).toThrow(/环境已变化/u);
	});
});
