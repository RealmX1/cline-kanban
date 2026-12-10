import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	analyzeRuntimeRelativeImportsZeroDep,
	collectExternalSharedDependenciesForSubproject,
	computeValidationSubtreeFingerprint,
	discoverReusableSharedValidationReceiptPathsForCandidate,
	extractRuntimeRelativeImportSpecifiersZeroDep,
	lookupLatestConclusiveSharedValidationReceipt,
	lookupLatestPassedSharedValidationReceipt,
	recordSharedValidationReceipt,
	UnresolvableSubtreeDependencyError,
	WEB_UI_SHARED_CONFIG_TRIGGER_FILES,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("shared-validation-receipt-store", () => {
	const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];

	afterEach(() => {
		while (activeFixtures.length > 0) {
			activeFixtures.pop()?.cleanup();
		}
	});

	function createMiniRepoFixture() {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "shared-validation-receipt-store",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "core"), { recursive: true });
		mkdirSync(join(root, "src", "server"), { recursive: true });
		mkdirSync(join(root, "web-ui", "src"), { recursive: true });

		writeFileSync(join(root, ".gitignore"), "node_modules\n");
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "mini", version: "1.0.0" }, null, 2));
		writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2));
		writeFileSync(join(root, "src", "core", "shared-dep.ts"), 'export const SHARED_DEP = "v1";\n');
		writeFileSync(
			join(root, "src", "core", "api-contract.ts"),
			'import { SHARED_DEP } from "./shared-dep";\nexport const CONTRACT = SHARED_DEP;\n',
		);
		writeFileSync(join(root, "src", "server", "backend-only.ts"), "export const BACKEND = 1;\n");
		writeFileSync(
			join(root, "web-ui", "tsconfig.json"),
			JSON.stringify(
				{
					compilerOptions: {
						paths: {
							"@runtime-contract": ["../src/core/api-contract.ts"],
						},
					},
				},
				null,
				2,
			),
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

	it("纯后端改动可 0 秒复用 web-ui-subtree 收据，但修改共享 @runtime-* 传递依赖立即失活", async () => {
		const { repo, root, storeRoot } = createMiniRepoFixture();

		const initialWebReceipt = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "web tests passed\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T01:01:00.000Z",
			concludedAtIso: "2026-12-10T01:01:20.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "train-1",
		});
		expect(initialWebReceipt.receipt.subtreeFingerprint.sharedDependencyFilesCount).toBeGreaterThanOrEqual(4);

		// 1. 纯后端改动：full-tree treeOid 改变，但 web-ui-subtree 指纹完全一致 → 0 秒命中复用
		writeFileSync(join(root, "src", "server", "backend-only.ts"), "export const BACKEND = 2;\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "backend only change",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});
		const reused = await lookupLatestPassedSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
		});
		expect(reused?.receiptPath).toBe(initialWebReceipt.receiptPath);
		const discovered = await discoverReusableSharedValidationReceiptPathsForCandidate({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
		});
		expect(discovered).toContain(initialWebReceipt.receiptPath);

		// 2. 修改被 api-contract.ts 传递导入的 src/core/shared-dep.ts（不碰 web-ui/）→ 必须立即失活
		const beforeFp = computeValidationSubtreeFingerprint(root, "web-ui-subtree").fingerprint.targetFingerprintSha256;
		writeFileSync(join(root, "src", "core", "shared-dep.ts"), 'export const SHARED_DEP = "v2";\n');
		repo.commitAllRepositoryFilesAtDate({
			message: "shared transitive dependency change",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});
		const afterFp = computeValidationSubtreeFingerprint(root, "web-ui-subtree").fingerprint.targetFingerprintSha256;
		expect(afterFp).not.toBe(beforeFp);
		const afterDepChange = await lookupLatestPassedSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
		});
		expect(afterDepChange).toBeNull();
	});

	it("异构平台/Node 版本、lockfile 变化、日志篡改或同键较新失败记录均 fail-closed 拒绝复用", async () => {
		const { repo, root, storeRoot } = createMiniRepoFixture();

		const passed = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "root-tests",
			argv: ["npm", "run", "test"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "all root tests passed\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T01:01:00.000Z",
			concludedAtIso: "2026-12-10T01:02:00.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "train-2",
		});

		// 同环境命中
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
			}),
		).not.toBeNull();

		// 异构平台/不同 Node 版本拒绝复用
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

		// 同键追加更新的失败记录 → 拒绝回退复用旧 passed
		await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "root-tests",
			argv: ["npm", "run", "test"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "flaky failure\n",
			stderrContent: "AssertionError\n",
			startedAtIso: "2026-12-10T01:03:00.000Z",
			concludedAtIso: "2026-12-10T01:04:00.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "train-3",
		});
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
			}),
		).toBeNull();

		// 篡改日志内容 → 即使写入更新的 passed 收据也校验失败
		const fresh = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "lint ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T01:05:00.000Z",
			concludedAtIso: "2026-12-10T01:05:05.000Z",
			producerKind: "manual-check",
		});
		expect(fresh.receiptPath).not.toBe(passed.receiptPath);
		await writeFile(fresh.receipt.stdoutPath, "tampered output\n", "utf8");
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "lint",
			}),
		).toBeNull();

		// 脏工作目录拒绝签发收据
		writeFileSync(join(root, "src", "server", "untracked.ts"), "export const dirty = true;\n");
		await expect(
			recordSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "typecheck",
				argv: ["npm", "run", "typecheck"],
				status: "passed",
				exitCode: 0,
				startedAtIso: "2026-12-10T01:06:00.000Z",
				concludedAtIso: "2026-12-10T01:06:05.000Z",
				producerKind: "manual-check",
			}),
		).rejects.toThrow(/WIP/u);

		// 清理未跟踪文件并确认 lockfile 变更也失活
		repo.runGit(["clean", "-fd"]);
		writeFileSync(
			join(root, "package-lock.json"),
			JSON.stringify({ lockfileVersion: 3, packages: { a: {} } }, null, 2),
		);
		repo.commitAllRepositoryFilesAtDate({
			message: "bump lockfile",
			authorAndCommitterIsoDate: "2026-12-10T01:15:00Z",
		});
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
			}),
		).toBeNull();
	});

	it("依赖作用域隔离：packages/desktop 依赖差异不影响 root 与 web:test 复用，但阻断 desktop:test 复用", async () => {
		const { root, storeRoot } = createMiniRepoFixture();
		mkdirSync(join(root, "node_modules"), { recursive: true });
		mkdirSync(join(root, "web-ui", "node_modules"), { recursive: true });
		mkdirSync(join(root, "packages", "desktop", "node_modules"), { recursive: true });
		writeFileSync(join(root, "node_modules", ".package-lock.json"), '{"lockfileVersion":3,"root":1}');
		writeFileSync(join(root, "web-ui", "node_modules", ".package-lock.json"), '{"lockfileVersion":3,"web":1}');
		writeFileSync(
			join(root, "packages", "desktop", "node_modules", ".package-lock.json"),
			'{"lockfileVersion":3,"desktop":1}',
		);

		const rootReceipt = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "root-tests",
			argv: ["npm", "run", "test:full"],
			status: "passed",
			exitCode: 0,
			startedAtIso: "2026-12-10T02:00:00.000Z",
			concludedAtIso: "2026-12-10T02:00:10.000Z",
			producerKind: "mainline-test-train",
		});
		const webReceipt = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "passed",
			exitCode: 0,
			startedAtIso: "2026-12-10T02:00:11.000Z",
			concludedAtIso: "2026-12-10T02:00:15.000Z",
			producerKind: "mainline-test-train",
		});
		await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "desktop:test",
			argv: ["npm", "--prefix", "packages/desktop", "run", "test"],
			status: "passed",
			exitCode: 0,
			startedAtIso: "2026-12-10T02:00:16.000Z",
			concludedAtIso: "2026-12-10T02:00:20.000Z",
			producerKind: "mainline-test-train",
		});

		// 模拟 local-redeployment 验证检出：只装了 root 与 web-ui，没有装 packages/desktop/node_modules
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
		// desktop:test 必须 fail-closed 失活
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "desktop:test",
			}),
		).toBeNull();
	});

	it("web-ui-subtree 读取 vitest.config.ts 运行时别名与包装脚本、排除纯类型 @runtime-trpc，且零依赖词法解析准确", async () => {
		const { repo, root, storeRoot } = createMiniRepoFixture();
		mkdirSync(join(root, "src", "trpc"), { recursive: true });
		mkdirSync(join(root, "scripts"), { recursive: true });
		writeFileSync(join(root, "src", "trpc", "app-router.ts"), "export type AppRouter = { v: 1 };\n");
		writeFileSync(join(root, "scripts", "run-resource-gated-command.ts"), "export const GATE = 1;\n");
		writeFileSync(
			join(root, "web-ui", "tsconfig.json"),
			[
				"{",
				'  // JSONC 注释与 "@/*" 模式串不能被误剥离',
				'  "compilerOptions": {',
				'    "paths": {',
				'      "@/*": ["./src/*"],',
				'      "@runtime-contract": ["../src/core/api-contract.ts"],',
				'      "@runtime-trpc": ["../src/trpc/app-router.ts"],',
				"    },",
				"  },",
				"}",
			].join("\n"),
		);
		writeFileSync(
			join(root, "web-ui", "vitest.config.ts"),
			[
				'import { resolve } from "node:path";',
				"export default {",
				"  resolve: {",
				"    alias: {",
				'      "@runtime-contract": resolve(',
				"        __dirname,",
				'        "../src/core/api-contract.ts",',
				"      ),",
				"    },",
				"  },",
				"};",
			].join("\n"),
		);
		repo.commitAllRepositoryFilesAtDate({
			message: "add vitest config and wrapper script",
			authorAndCommitterIsoDate: "2026-12-10T02:05:00Z",
		});

		const initialWeb = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test"],
			status: "passed",
			exitCode: 0,
			startedAtIso: "2026-12-10T02:06:00.000Z",
			concludedAtIso: "2026-12-10T02:06:10.000Z",
			producerKind: "mainline-test-train",
		});

		// 修改仅类型引用的 src/trpc/app-router.ts → web:test 收据仍 0 秒复用
		writeFileSync(join(root, "src", "trpc", "app-router.ts"), "export type AppRouter = { v: 2 };\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "change type-only app-router",
			authorAndCommitterIsoDate: "2026-12-10T02:07:00Z",
		});
		expect(
			(
				await lookupLatestPassedSharedValidationReceipt({
					storeRootDirectory: storeRoot,
					repositoryPath: root,
					subtreeScope: "web-ui-subtree",
					suiteScope: "web:test",
				})
			)?.receiptPath,
		).toBe(initialWeb.receiptPath);

		// 修改共享包装脚本 scripts/run-resource-gated-command.ts → web:test 立即失活
		writeFileSync(join(root, "scripts", "run-resource-gated-command.ts"), "export const GATE = 2;\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "change gated runner script",
			authorAndCommitterIsoDate: "2026-12-10T02:08:00Z",
		});
		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "web-ui-subtree",
				suiteScope: "web:test",
			}),
		).toBeNull();

		// 零依赖相对导入扫描覆盖副作用导入、无分号 import type、具名混合导入、静态模板字面量动态导入与 vi.mock 工厂参数
		const parsedSpecifiers = extractRuntimeRelativeImportSpecifiersZeroDep(
			[
				'import type { Z } from "zod"',
				'import "./side-effect.css"',
				'import { type OnlyType } from "./type-only"',
				'import { type T, realVal } from "./mixed-val"',
				'export type * from "./reexport-type"',
				'export { keep } from "./reexport-val"',
				'// import { fake } from "./in-comment"',
				'vi.mock("../src/mocked-dep", () => ({ ok: true }))',
				"const mod = await import(`../../src/core/smoke.js`);",
			].join("\n"),
		);
		expect(parsedSpecifiers).toEqual([
			"../../src/core/smoke.js",
			"../src/mocked-dep",
			"./mixed-val",
			"./reexport-val",
			"./side-effect.css",
		]);

		// 无法静态解析的插值/变量动态导入、模板插值内部 import(specifier) 与 \x2e 转义均必须触发 fail-closed
		const interpolatedDynamicImportSource = ["const m = await import(`../../src/core/$", "{name}.js`);"].join("");
		expect(analyzeRuntimeRelativeImportsZeroDep(interpolatedDynamicImportSource).hasUnresolvableDynamicImport).toBe(
			true,
		);
		const nestedTemplateImportSource = ["const s = `prefix $", "{await import(specifier)} suffix`;"].join("");
		expect(analyzeRuntimeRelativeImportsZeroDep(nestedTemplateImportSource).hasUnresolvableDynamicImport).toBe(true);
		const commentedTemplateImportSource = [
			"const s = `prefix $",
			"{await/* gap */import /* lazy load */ (specifier)} suffix`;",
		].join("");
		expect(analyzeRuntimeRelativeImportsZeroDep(commentedTemplateImportSource).hasUnresolvableDynamicImport).toBe(
			true,
		);
		const regexBraceTemplateImportSource = [
			"const s = `prefix $",
			"{/[}]/u.test(x) ? await /* c */ import(specifier) : null} suffix`;",
		].join("");
		expect(analyzeRuntimeRelativeImportsZeroDep(regexBraceTemplateImportSource).hasUnresolvableDynamicImport).toBe(
			true,
		);
		// 对象字面量/函数表达式后的除法不得被误判为正则字面量而漏掉其中的相对导入；
		// 同时语句块闭合 `}`（如 if (x) {} /[}}]/u）、控制头部 `)`（if (x) /[}]/u）、比较运算 `x</[}]/u`、后缀 `++` 与 JSX `</Tag>` 均须精确区分
		expect(
			extractRuntimeRelativeImportSpecifiersZeroDep(
				'const n = { valueOf: () => 12 } / (await import("../src/shared.js")).value / 2;',
			),
		).toEqual(["../src/shared.js"]);
		expect(
			extractRuntimeRelativeImportSpecifiersZeroDep('const n = x++ / (await import("../src/shared.js")).value / 2;'),
		).toEqual(["../src/shared.js"]);
		expect(
			analyzeRuntimeRelativeImportsZeroDep("const n = async function () {} / (await import(specifier)).value / 2;")
				.hasUnresolvableDynamicImport,
		).toBe(true);
		const blockRegexInTemplateSource = [
			"const s = `prefix $",
			"{(async () => { if (x) {} /[}}]/u.test(x); return await import(specifier); })()} suffix`;",
		].join("");
		expect(analyzeRuntimeRelativeImportsZeroDep(blockRegexInTemplateSource).hasUnresolvableDynamicImport).toBe(true);
		const ifParenRegexInTemplateSource = [
			"const s = `prefix $",
			"{(async () => { if (x) /[}]/u.test(x); return await import(specifier); })()} suffix`;",
		].join("");
		expect(analyzeRuntimeRelativeImportsZeroDep(ifParenRegexInTemplateSource).hasUnresolvableDynamicImport).toBe(
			true,
		);
		const lessThanRegexInTemplateSource = [
			"const s = `prefix $",
			"{x</[}]/u.test(x) ? await import(specifier) : null} suffix`;",
		].join("");
		expect(analyzeRuntimeRelativeImportsZeroDep(lessThanRegexInTemplateSource).hasUnresolvableDynamicImport).toBe(
			true,
		);
		const jsxClosingTagDynamicImportSource =
			"const el = <div><span>a</span>{await import(specifier)}<span>b</span></div>;";
		expect(analyzeRuntimeRelativeImportsZeroDep(jsxClosingTagDynamicImportSource).hasUnresolvableDynamicImport).toBe(
			true,
		);
		const hexEscapedImportSource = 'const m = await import("\\x2e/foo.js");';
		expect(analyzeRuntimeRelativeImportsZeroDep(hexEscapedImportSource).hasUnresolvableDynamicImport).toBe(true);
		expect(
			analyzeRuntimeRelativeImportsZeroDep("const m = await import(dynPath);").hasUnresolvableDynamicImport,
		).toBe(true);
		// 字符串内的文本与 typeof import(...) 不误报
		expect(
			analyzeRuntimeRelativeImportsZeroDep(
				'const text = "import(dynPath)"; type X = typeof import("./foo"); const a = await vi.importActual<typeof import("sonner")>("sonner");',
			).hasUnresolvableDynamicImport,
		).toBe(false);

		// 真实主仓校验：能提取单行与带尾随逗号的多行运行时别名、包装脚本的传递依赖（含 runtime-integration-serial-files.ts），且排除纯类型 app-router.ts
		const realDeps = collectExternalSharedDependenciesForSubproject(
			process.cwd(),
			"web-ui",
			WEB_UI_SHARED_CONFIG_TRIGGER_FILES,
		);
		expect(realDeps).toContain("src/core/api-contract.ts");
		expect(realDeps).toContain("src/core/peer-kanban-instance-terminal-websocket-close-codes.ts");
		expect(realDeps).toContain("scripts/run-resource-gated-command.ts");
		expect(realDeps).toContain("test/utilities/host-test-resource-concurrency-gate.ts");
		expect(realDeps).toContain("test/runtime-integration-serial-files.ts");
		expect(realDeps).not.toContain("src/trpc/app-router.ts");

		// 当 web-ui 源码出现无法静态解析的动态导入时，子树指纹抛出 UnresolvableSubtreeDependencyError 且 lookup fail-closed 返回 null
		writeFileSync(join(root, "web-ui", "src", "app.ts"), "export const load = (p: string) => import(p);\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "introduce unresolvable dynamic import",
			authorAndCommitterIsoDate: "2026-12-10T02:09:00Z",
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

	it("失败收据日志被删仍阻断回退旧 passed，argv 与 suiteScope 错配 fail-closed 拒绝，空库快速返回", async () => {
		const { fixture, root, storeRoot } = createMiniRepoFixture();

		// 未建收据库目录时直接快速返回 []
		const nonExistentStore = join(fixture.fixtureRootDirectoryPath, "does-not-exist-store");
		expect(
			await discoverReusableSharedValidationReceiptPathsForCandidate({
				storeRootDirectory: nonExistentStore,
				repositoryPath: root,
			}),
		).toEqual([]);

		// argv 与 suiteScope 不匹配时拒绝签发
		await expect(
			recordSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
				argv: ["npm", "run", "lint"],
				status: "passed",
				exitCode: 0,
				startedAtIso: "2026-12-10T03:00:00.000Z",
				concludedAtIso: "2026-12-10T03:00:01.000Z",
				producerKind: "manual-check",
			}),
		).rejects.toThrow(/不一致/u);

		// web-ui-subtree 禁止绑定非 web:test 的 suiteScope（如 web:typecheck）
		await expect(
			recordSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "web-ui-subtree",
				suiteScope: "web:typecheck",
				argv: ["npm", "run", "web:typecheck"],
				status: "passed",
				exitCode: 0,
				startedAtIso: "2026-12-10T03:00:02.000Z",
				concludedAtIso: "2026-12-10T03:00:03.000Z",
				producerKind: "manual-check",
			}),
		).rejects.toThrow(/web:test/u);

		// 写入较早 passed + 较新 failed，随后删除 failed 的 stdout 日志 → 仍不得回退复用旧 passed！
		await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:01:00.000Z",
			concludedAtIso: "2026-12-10T03:01:05.000Z",
			producerKind: "mainline-test-train",
		});
		const newerFailed = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "failed\n",
			stderrContent: "err\n",
			startedAtIso: "2026-12-10T03:02:00.000Z",
			concludedAtIso: "2026-12-10T03:02:05.000Z",
			producerKind: "mainline-test-train",
		});
		unlinkSync(newerFailed.receipt.stdoutPath);

		expect(
			await lookupLatestPassedSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "lint",
			}),
		).toBeNull();

		// 自动发现必须回传最新的 failed 收据（即便日志已删），确保 local-deploy 不会被前序旧 passed 报告误导
		const latestConclusive = await lookupLatestConclusiveSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
		});
		expect(latestConclusive?.status).toBe("failed");
		expect(latestConclusive?.receiptPath).toBe(newerFailed.receiptPath);
		const discoveredWithFailure = await discoverReusableSharedValidationReceiptPathsForCandidate({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
		});
		expect(discoveredWithFailure).toContain(newerFailed.receiptPath);

		// 执行期间环境漂移（expectedEnvironmentKeySha256 不一致）时拒绝签发收据
		await expect(
			recordSharedValidationReceipt({
				storeRootDirectory: storeRoot,
				repositoryPath: root,
				subtreeScope: "full-tree",
				suiteScope: "lint",
				argv: ["npm", "run", "lint"],
				status: "passed",
				exitCode: 0,
				startedAtIso: "2026-12-10T03:03:00.000Z",
				concludedAtIso: "2026-12-10T03:03:05.000Z",
				producerKind: "mainline-test-train",
				expectedEnvironmentKeySha256: "f".repeat(64),
			}),
		).rejects.toThrow(/环境指纹漂移/u);

		// 即使后续写入一条日志被篡改/不可校验的 passed 收据，也不能隐藏更早的 failed 收据
		const newerTamperedPassed = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:02:30.000Z",
			concludedAtIso: "2026-12-10T03:02:35.000Z",
			producerKind: "mainline-test-train",
		});
		unlinkSync(newerTamperedPassed.receipt.stdoutPath);
		const conclusiveAfterTamperedPassed = await lookupLatestConclusiveSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
		});
		expect(conclusiveAfterTamperedPassed?.status).toBe("failed");
		expect(conclusiveAfterTamperedPassed?.receiptPath).toBe(newerFailed.receiptPath);

		// 即使按时间顺序为 failed -> valid passed -> 字段损坏的 passed（stdoutSha256 非法），也绝不可退回中间旧 passed！
		await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "middle passed\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:02:40.000Z",
			concludedAtIso: "2026-12-10T03:02:45.000Z",
			producerKind: "mainline-test-train",
		});
		const newestCorruptedFieldPassed = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "newest passed\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:02:50.000Z",
			concludedAtIso: "2026-12-10T03:02:55.000Z",
			producerKind: "mainline-test-train",
		});
		const corruptedObj = JSON.parse(
			await (await import("node:fs/promises")).readFile(newestCorruptedFieldPassed.receiptPath, "utf8"),
		) as Record<string, unknown>;
		corruptedObj.stdoutSha256 = "not-a-valid-sha256";
		await writeFile(newestCorruptedFieldPassed.receiptPath, JSON.stringify(corruptedObj, null, 2), "utf8");
		const conclusiveAfterCorruptedSchema = await lookupLatestConclusiveSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
		});
		expect(conclusiveAfterCorruptedSchema?.status).toBe("failed");
		expect(conclusiveAfterCorruptedSchema?.receiptPath).toBe(newerFailed.receiptPath);

		// 最新收据的 concludedAtIso 损坏为非空非法日期字符串时，也必须被判为损坏并阻断回退中间旧 passed！
		const corruptedDateObj = JSON.parse(
			await (await import("node:fs/promises")).readFile(newestCorruptedFieldPassed.receiptPath, "utf8"),
		) as Record<string, unknown>;
		corruptedDateObj.stdoutSha256 = newestCorruptedFieldPassed.receipt.stdoutSha256;
		corruptedDateObj.concludedAtIso = "not-a-valid-iso-date";
		await writeFile(newestCorruptedFieldPassed.receiptPath, JSON.stringify(corruptedDateObj, null, 2), "utf8");
		const conclusiveAfterCorruptedDate = await lookupLatestConclusiveSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "lint",
		});
		expect(conclusiveAfterCorruptedDate?.status).toBe("failed");
		expect(conclusiveAfterCorruptedDate?.receiptPath).toBe(newerFailed.receiptPath);

		// 存在但为空的收据目录（以及仅含空目标指纹桶子目录时）直接 0ms 返回 []，不触发整树快照/哈希（即使工作树含 WIP 也不报错）
		const emptyStore = join(fixture.fixtureRootDirectoryPath, "empty-existing-store");
		mkdirSync(join(emptyStore, newerFailed.receipt.environment.environmentKeySha256, "lint", "a".repeat(64)), {
			recursive: true,
		});
		writeFileSync(join(root, "src", "server", "wip-probe.ts"), "export const WIP = 1;\n");
		expect(
			await discoverReusableSharedValidationReceiptPathsForCandidate({
				storeRootDirectory: emptyStore,
				repositoryPath: root,
			}),
		).toEqual([]);
	});
});
