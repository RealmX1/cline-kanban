import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	computeValidationSubtreeFingerprint,
	discoverReusableSharedValidationReceiptPathsForCandidate,
	lookupLatestConclusiveSharedValidationReceipt,
	lookupLatestPassedSharedValidationReceipt,
	recordSharedValidationReceipt,
	UnresolvableSubtreeDependencyError,
	type ValidationSubtreeScope,
	type ValidationSuiteScope,
	WEB_UI_SHARED_CONFIG_TRIGGER_FILES,
	WEB_UI_SHARED_TREE_DIRS,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("shared-validation-receipt-store", () => {
	const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];

	afterEach(() => {
		while (activeFixtures.length > 0) activeFixtures.pop()?.cleanup();
	});

	function createMiniRepoFixture(name = "repo") {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "shared-validation-receipt-store",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: name });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "core"), { recursive: true });
		mkdirSync(join(root, "src", "server"), { recursive: true });
		mkdirSync(join(root, "src", "trpc"), { recursive: true });
		mkdirSync(join(root, "scripts"), { recursive: true });
		mkdirSync(join(root, "web-ui", "src"), { recursive: true });

		writeFileSync(join(root, ".gitignore"), "node_modules\n");
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "mini", version: "1.0.0" }));
		writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
		writeFileSync(join(root, "src", "core", "shared-dep.ts"), 'export const SHARED_DEP = "v1";\n');
		writeFileSync(
			join(root, "src", "core", "api-contract.ts"),
			'import { SHARED_DEP } from "./shared-dep";\nexport const CONTRACT = SHARED_DEP;\n',
		);
		writeFileSync(join(root, "src", "server", "backend-only.ts"), "export const BACKEND = 1;\n");
		writeFileSync(join(root, "src", "trpc", "app-router.ts"), "export type AppRouter = { v: 1 };\n");
		writeFileSync(join(root, "scripts", "run-resource-gated-command.ts"), "export const GATE = 1;\n");
		writeFileSync(
			join(root, "web-ui", "vitest.config.ts"),
			'import { resolve } from "node:path";\nexport default { resolve: { alias: { "@runtime-contract": resolve(__dirname, "../src/core/api-contract.ts") } } };\n',
		);
		writeFileSync(
			join(root, "web-ui", "src", "app.ts"),
			'import { CONTRACT } from "@runtime-contract";\nexport const uiValue = CONTRACT;\n',
		);
		repo.commitAllRepositoryFilesAtDate({
			message: "initial commit",
			authorAndCommitterIsoDate: "2026-12-10T01:00:00Z",
		});
		const storeRoot = join(fixture.fixtureRootDirectoryPath, "receipt-store");
		return { fixture, repo, root, storeRoot };
	}

	function recordReceipt(
		storeRoot: string,
		root: string,
		opts: {
			subtreeScope: ValidationSubtreeScope;
			suiteScope: ValidationSuiteScope;
			argv: string[];
			status?: "passed" | "failed";
			exitCode?: number;
			startedAtIso?: string;
			concludedAtIso?: string;
			expectedEnvironmentKeySha256?: string;
		},
	) {
		return recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: opts.subtreeScope,
			suiteScope: opts.suiteScope,
			argv: opts.argv,
			status: opts.status ?? "passed",
			exitCode: opts.exitCode ?? (opts.status === "failed" ? 1 : 0),
			stdoutContent: `${opts.suiteScope} ${opts.status ?? "passed"}\n`,
			stderrContent: opts.status === "failed" ? "err\n" : "",
			startedAtIso: opts.startedAtIso ?? "2026-12-10T01:01:00.000Z",
			concludedAtIso: opts.concludedAtIso ?? "2026-12-10T01:01:10.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "train-test",
			expectedEnvironmentKeySha256: opts.expectedEnvironmentKeySha256,
		});
	}

	it("web-ui-subtree：纯后端与纯类型改动 0 秒复用；共享依赖/包装脚本改动立即失活；清单外跨包引用 fail-closed", async () => {
		const { repo, root, storeRoot } = createMiniRepoFixture();
		expect(WEB_UI_SHARED_TREE_DIRS).toContain("src/core");
		expect(WEB_UI_SHARED_CONFIG_TRIGGER_FILES).toContain("scripts/run-resource-gated-command.ts");
		expect(WEB_UI_SHARED_CONFIG_TRIGGER_FILES).toContain("test/runtime-integration-serial-files.ts");

		const initialWeb = await recordReceipt(storeRoot, root, {
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test"],
		});

		// 1. 纯后端与纯类型 app-router 改动 → 0 秒复用
		writeFileSync(join(root, "src", "server", "backend-only.ts"), "export const BACKEND = 2;\n");
		writeFileSync(join(root, "src", "trpc", "app-router.ts"), "export type AppRouter = { v: 2 };\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "backend + type-only change",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});
		const reused = await lookupLatestPassedSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
		});
		expect(reused?.receiptPath).toBe(initialWeb.receiptPath);
		expect(
			await discoverReusableSharedValidationReceiptPathsForCandidate({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
			}),
		).toContain(initialWeb.receiptPath);

		// 2. 修改 src/core/shared-dep.ts（不碰 web-ui/）→ 立即失活
		const fpBeforeCore = computeValidationSubtreeFingerprint(root, "web-ui-subtree").fingerprint
			.targetFingerprintSha256;
		writeFileSync(join(root, "src", "core", "shared-dep.ts"), 'export const SHARED_DEP = "v2";\n');
		repo.commitAllRepositoryFilesAtDate({
			message: "core dep change",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});
		expect(computeValidationSubtreeFingerprint(root, "web-ui-subtree").fingerprint.targetFingerprintSha256).not.toBe(
			fpBeforeCore,
		);
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "web-ui-subtree",
				suiteScope: "web:test",
			}),
		).toBeNull();

		// 3. 重新签发后改 scripts/run-resource-gated-command.ts → 立即失活
		await recordReceipt(storeRoot, root, {
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test"],
		});
		writeFileSync(join(root, "scripts", "run-resource-gated-command.ts"), "export const GATE = 2;\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "gated script change",
			authorAndCommitterIsoDate: "2026-12-10T01:12:00Z",
		});
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "web-ui-subtree",
				suiteScope: "web:test",
			}),
		).toBeNull();

		// 4. 引入覆盖清单外的跨包引用（../../src/server/backend-only）→ 抛 UnresolvableSubtreeDependencyError 且 lookup fail-closed 返回 null
		writeFileSync(
			join(root, "web-ui", "src", "app.ts"),
			'import { BACKEND } from "../../src/server/backend-only";\nexport const x = BACKEND;\n',
		);
		repo.commitAllRepositoryFilesAtDate({
			message: "uncovered cross-pkg import",
			authorAndCommitterIsoDate: "2026-12-10T01:15:00Z",
		});
		expect(() => computeValidationSubtreeFingerprint(root, "web-ui-subtree")).toThrow(
			UnresolvableSubtreeDependencyError,
		);
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "web-ui-subtree",
				suiteScope: "web:test",
			}),
		).toBeNull();
	});

	it("平台/Node/lockfile/作用域隔离、日志篡改、WIP 拒签与跨仓库物理桶隔离", async () => {
		const { fixture, repo, root, storeRoot } = createMiniRepoFixture("repo-a");
		mkdirSync(join(root, "node_modules"), { recursive: true });
		mkdirSync(join(root, "web-ui", "node_modules"), { recursive: true });
		mkdirSync(join(root, "packages", "desktop", "node_modules"), { recursive: true });
		writeFileSync(join(root, "node_modules", ".package-lock.json"), '{"root":1}');
		writeFileSync(join(root, "web-ui", "node_modules", ".package-lock.json"), '{"web":1}');
		writeFileSync(join(root, "packages", "desktop", "node_modules", ".package-lock.json"), '{"desktop":1}');

		const rootReceipt = await recordReceipt(storeRoot, root, {
			subtreeScope: "full-tree",
			suiteScope: "root-tests",
			argv: ["npm", "run", "test:full"],
		});
		const webReceipt = await recordReceipt(storeRoot, root, {
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
		});
		await recordReceipt(storeRoot, root, {
			subtreeScope: "full-tree",
			suiteScope: "desktop:test",
			argv: ["npm", "--prefix", "packages/desktop", "run", "test"],
		});

		// 异构平台与不同 Node ABI 拒绝复用
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
				environmentOverrides: { osPlatform: "linux", cpuArch: "x64" },
			}),
		).toBeNull();
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
				environmentOverrides: { nodeVersion: "v24.0.0", nodeModulesAbi: "137" },
			}),
		).toBeNull();

		// 依赖作用域隔离：移除 desktop 已安装元数据不影响 root 与 web:test，仅使 desktop:test 失活
		unlinkSync(join(root, "packages", "desktop", "node_modules", ".package-lock.json"));
		expect(
			(
				await lookupLatestPassedSharedValidationReceipt({
					storeRootDirectory: storeRoot,
					repositoryPath: root,
					subtreeScope: "full-tree",
					suiteScope: "root-tests",
				})
			)?.receiptPath,
		).toBe(rootReceipt.receiptPath);
		expect(
			(
				await lookupLatestPassedSharedValidationReceipt({
					storeRootDirectory: storeRoot,
					repositoryPath: root,
					subtreeScope: "web-ui-subtree",
					suiteScope: "web:test",
				})
			)?.receiptPath,
		).toBe(webReceipt.receiptPath);
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "desktop:test",
			}),
		).toBeNull();

		// 跨仓库物理桶隔离：同 storeRoot 下另一仓库写入 failed 不影响 repo-a 的 passed
		const repoB = fixture.createNonBareRepository({ repositoryDirectoryName: "repo-b" });
		writeFileSync(join(repoB.repositoryPath, "package.json"), JSON.stringify({ name: "b" }));
		repoB.commitAllRepositoryFilesAtDate({ message: "init b", authorAndCommitterIsoDate: "2026-12-10T01:00:00Z" });
		await recordReceipt(storeRoot, repoB.repositoryPath, {
			subtreeScope: "full-tree",
			suiteScope: "root-tests",
			argv: ["npm", "run", "test:full"],
			status: "failed",
			startedAtIso: "2026-12-10T02:00:00.000Z",
			concludedAtIso: "2026-12-10T02:00:05.000Z",
		});
		expect(
			(
				await lookupLatestPassedSharedValidationReceipt({
					storeRootDirectory: storeRoot,
					repositoryPath: root,
					subtreeScope: "full-tree",
					suiteScope: "root-tests",
				})
			)?.receiptPath,
		).toBe(rootReceipt.receiptPath);

		// 日志篡改、WIP 脏树、lockfile 变更均 fail-closed
		await writeFile(rootReceipt.receipt.stdoutPath, "tampered\n", "utf8");
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
			}),
		).toBeNull();

		writeFileSync(join(root, "src", "server", "wip.ts"), "export const wip = 1;\n");
		await expect(
			recordReceipt(storeRoot, root, {
				subtreeScope: "full-tree",
				suiteScope: "typecheck",
				argv: ["npm", "run", "typecheck"],
			}),
		).rejects.toThrow(/WIP/u);

		// 空库 0ms 返回（即使有 WIP 也不触发整树哈希）
		expect(
			await discoverReusableSharedValidationReceiptPathsForCandidate({
				storeRootDirectory: join(fixture.fixtureRootDirectoryPath, "empty"),
				repositoryPath: root,
			}),
		).toEqual([]);
		repo.runGit(["clean", "-fd"]);
		writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { bumped: {} } }));
		repo.commitAllRepositoryFilesAtDate({
			message: "bump lockfile",
			authorAndCommitterIsoDate: "2026-12-10T01:20:00Z",
		});
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "web-ui-subtree",
				suiteScope: "web:test",
			}),
		).toBeNull();
	});

	it("argv/作用域/环境漂移强校验，且无日志失败或字段损坏收据严禁回退复用旧 passed", async () => {
		const { root, storeRoot } = createMiniRepoFixture();

		await expect(
			recordReceipt(storeRoot, root, {
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
				argv: ["npm", "run", "lint"],
			}),
		).rejects.toThrow(/不一致/u);
		await expect(
			recordReceipt(storeRoot, root, {
				subtreeScope: "web-ui-subtree",
				suiteScope: "web:typecheck",
				argv: ["npm", "run", "web:typecheck"],
			}),
		).rejects.toThrow(/web:test/u);
		await expect(
			recordReceipt(storeRoot, root, {
				subtreeScope: "full-tree",
				suiteScope: "lint",
				argv: ["npm", "run", "lint"],
				expectedEnvironmentKeySha256: "f".repeat(64),
			}),
		).rejects.toThrow(/环境指纹漂移/u);

		// 序列：较早 passed -> 较新 failed（删除 stdout 日志）→ 仍回传 failed，不回退旧 passed
		await recordReceipt(storeRoot, root, {
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			startedAtIso: "2026-12-10T03:01:00.000Z",
			concludedAtIso: "2026-12-10T03:01:05.000Z",
		});
		const newerFailed = await recordReceipt(storeRoot, root, {
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "failed",
			startedAtIso: "2026-12-10T03:02:00.000Z",
			concludedAtIso: "2026-12-10T03:02:05.000Z",
		});
		unlinkSync(newerFailed.receipt.stdoutPath);

		const conclusiveAfterFail = await lookupLatestConclusiveSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
		});
		expect(conclusiveAfterFail?.status).toBe("failed");
		expect(conclusiveAfterFail?.receiptPath).toBe(newerFailed.receiptPath);
		expect(
			await discoverReusableSharedValidationReceiptPathsForCandidate({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
			}),
		).toContain(newerFailed.receiptPath);

		// 表驱动验证：在 failed -> middle passed -> newest 损坏/缺日志收据序列下，绝不回退中间 passed
		await recordReceipt(storeRoot, root, {
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			startedAtIso: "2026-12-10T03:02:20.000Z",
			concludedAtIso: "2026-12-10T03:02:25.000Z",
		});
		const newest = await recordReceipt(storeRoot, root, {
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			startedAtIso: "2026-12-10T03:02:40.000Z",
			concludedAtIso: "2026-12-10T03:02:45.000Z",
		});
		const baselineJson = readFileSync(newest.receiptPath, "utf8");
		const mutations: Array<(obj: Record<string, unknown>) => void> = [
			(obj) => {
				obj.stdoutSha256 = "not-a-valid-sha256";
			},
			(obj) => {
				obj.concludedAtIso = "not-a-valid-iso-date";
			},
			(obj) => {
				delete obj.kind;
			},
		];
		for (const mutate of mutations) {
			const obj = JSON.parse(baselineJson) as Record<string, unknown>;
			mutate(obj);
			await writeFile(newest.receiptPath, JSON.stringify(obj, null, 2), "utf8");
			const conclusive = await lookupLatestConclusiveSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "lint",
			});
			expect(conclusive?.status).toBe("failed");
			expect(conclusive?.receiptPath).toBe(newerFailed.receiptPath);
		}
	});
});
