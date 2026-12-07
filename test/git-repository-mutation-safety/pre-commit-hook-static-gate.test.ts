import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "./isolated-git-test-workspace-fixture";

const REPOSITORY_ROOT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PRE_COMMIT_HOOK_PATH = join(REPOSITORY_ROOT_PATH, ".husky", "pre-commit");
const BIOME_STAGED_INVOCATION = "npx biome check --staged --no-errors-on-unmatched --files-ignore-unknown=true";

interface PreCommitHookRunResult {
	status: number | null;
	stdout: string;
	stderr: string;
	invocations: string[];
}

function createStubExecutable(directoryPath: string, name: string, scriptBody: string): void {
	const executablePath = join(directoryPath, name);
	writeFileSync(executablePath, `#!/bin/sh\n${scriptBody}\n`, "utf8");
	chmodSync(executablePath, 0o755);
}

function runPreCommitHookWithStubs(options: {
	fixture: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>;
	cwd: string;
	failCommandPattern?: string;
}): PreCommitHookRunResult {
	const stubBinDirectoryPath = join(options.fixture.fixtureRootDirectoryPath, "stub-bin");
	mkdirSync(stubBinDirectoryPath, { recursive: true });
	const traceFilePath = join(options.fixture.fixtureRootDirectoryPath, "hook-invocations.log");
	writeFileSync(traceFilePath, "", "utf8");

	for (const toolName of ["npx", "npm"]) {
		createStubExecutable(
			stubBinDirectoryPath,
			toolName,
			[
				`CMD_LINE="${toolName} $*"`,
				`printf '%s\\n' "$CMD_LINE" >> "$PRE_COMMIT_STUB_TRACE_PATH"`,
				'if [ -n "$PRE_COMMIT_STUB_FAIL_PATTERN" ] && printf \'%s\\n\' "$CMD_LINE" | grep -Eq -- "$PRE_COMMIT_STUB_FAIL_PATTERN"; then exit 1; fi',
				"exit 0",
			].join("\n"),
		);
	}

	const baseEnvironment = options.fixture.createIsolatedChildProcessEnvironment(
		{
			PRE_COMMIT_STUB_TRACE_PATH: traceFilePath,
			PRE_COMMIT_STUB_FAIL_PATTERN: options.failCommandPattern ?? "",
		},
		{ independentPtyHostLaunchIsExcluded: true },
	);
	const mergedPath = baseEnvironment.PATH
		? `${stubBinDirectoryPath}${delimiter}${baseEnvironment.PATH}`
		: stubBinDirectoryPath;

	const result = spawnSync("sh", ["-e", PRE_COMMIT_HOOK_PATH], {
		cwd: options.cwd,
		env: {
			...baseEnvironment,
			PATH: mergedPath,
		},
		encoding: "utf8",
	});

	const traceContent = readFileSync(traceFilePath, "utf8").trim();
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		invocations: traceContent.length === 0 ? [] : traceContent.split("\n"),
	};
}

function writeRepositoryFile(repositoryPath: string, relativePath: string, content: string): void {
	const targetPath = join(repositoryPath, relativePath);
	mkdirSync(dirname(targetPath), { recursive: true });
	writeFileSync(targetPath, content, "utf8");
}

describe(".husky/pre-commit static gate", () => {
	it("纯文档、test/README.md 与 web-ui 源码改动只执行 staged biome，跳过 test:policy、根 typecheck 与 Vitest", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "docs-only-repo" });
		writeRepositoryFile(repository.repositoryPath, "docs/guide.md", "# guide\n");
		writeRepositoryFile(repository.repositoryPath, "test/README.md", "# test readme\n");
		writeRepositoryFile(repository.repositoryPath, "web-ui/src/App.tsx", "export const App = () => null;\n");
		repository.runGit(["add", "docs/guide.md", "test/README.md", "web-ui/src/App.tsx"]);

		const result = runPreCommitHookWithStubs({ fixture, cwd: repository.repositoryPath });
		expect(result.status).toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION]);
	});

	it("空暂存区（如 --allow-empty 或仅改提交信息）只执行 staged biome 并正常通过", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "empty-stage-repo" });
		writeRepositoryFile(repository.repositoryPath, "README.md", "# init\n");
		repository.runGit(["add", "README.md"]);
		repository.runGit(["commit", "-m", "initial"]);

		const result = runPreCommitHookWithStubs({ fixture, cwd: repository.repositoryPath });
		expect(result.status).toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION]);
	});

	it.each([
		"src/core/example.ts",
		"vitest.config.ts",
		"tsconfig.json",
		"tsconfig.base.json",
		"tsconfig.build.json",
		"package.json",
		"package-lock.json",
		"web-ui/package.json",
		"web-ui/package-lock.json",
		"scripts/codex-conversation-protocol-comparison.ts",
		"test/integration/shutdown-ipc-hook.cjs",
	])("暂存 %s 时执行 staged biome 与根 typecheck，跳过 test:policy 且不执行 test:precommit", (relativePath) => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "typecheck-trigger-repo" });
		writeRepositoryFile(repository.repositoryPath, relativePath, "{}\n");
		repository.runGit(["add", relativePath]);

		const result = runPreCommitHookWithStubs({ fixture, cwd: repository.repositoryPath });
		expect(result.status).toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION, "npm run typecheck"]);
	});

	it("暂存 test 下含空格、中文、双引号与换行符的 TS 文件时仍能命中 test:policy 与根 typecheck，绝不触发 test:precommit", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "test-special-path-repo" });
		const specialTestPath = 'test/runtime/带空格 中文 "quote"\nmultiline.test.ts';
		writeRepositoryFile(repository.repositoryPath, specialTestPath, "export {};\n");
		repository.runGit(["add", specialTestPath]);

		const result = runPreCommitHookWithStubs({ fixture, cwd: repository.repositoryPath });
		expect(result.status).toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION, "npm run test:policy", "npm run typecheck"]);
	});

	it("文档文件名含换行和 package.json 后缀时不会误触发根 typecheck", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "newline-doc-path-repo" });
		const misleadingDocPath = "docs/note\npackage.json";
		writeRepositoryFile(repository.repositoryPath, misleadingDocPath, "# doc\n");
		repository.runGit(["add", misleadingDocPath]);

		const result = runPreCommitHookWithStubs({ fixture, cwd: repository.repositoryPath });
		expect(result.status).toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION]);
	});

	it("将 src 文件重命名移出 src/ 时因 --no-renames 仍触发根 typecheck", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "rename-out-of-src-repo" });
		writeRepositoryFile(repository.repositoryPath, "src/core/legacy.ts", "export const legacy = 1;\n");
		repository.runGit(["add", "src/core/legacy.ts"]);
		repository.runGit(["commit", "-m", "initial"]);

		mkdirSync(join(repository.repositoryPath, "docs"), { recursive: true });
		repository.runGit(["mv", "src/core/legacy.ts", "docs/legacy.md"]);

		const result = runPreCommitHookWithStubs({ fixture, cwd: repository.repositoryPath });
		expect(result.status).toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION, "npm run typecheck"]);
	});

	it("无空格与含空格路径的部分暂存都不会把工作区未暂存修改自动加入暂存区", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "partial-stage-repo" });
		const plainFilePath = "src/core/partial.ts";
		const spacedFilePath = "docs/my note.md";
		writeRepositoryFile(repository.repositoryPath, plainFilePath, "export const staged = 1;\n");
		writeRepositoryFile(repository.repositoryPath, spacedFilePath, "staged content\n");
		repository.runGit(["add", plainFilePath, spacedFilePath]);

		writeRepositoryFile(
			repository.repositoryPath,
			plainFilePath,
			"export const staged = 1;\nexport const unstaged = 2;\n",
		);
		writeRepositoryFile(repository.repositoryPath, spacedFilePath, "staged content\nunstaged edit\n");

		const result = runPreCommitHookWithStubs({ fixture, cwd: repository.repositoryPath });
		expect(result.status).toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION, "npm run typecheck"]);
		expect(repository.runGit(["show", `:${plainFilePath}`]).stdout).toBe("export const staged = 1;\n");
		expect(repository.runGit(["diff", "--", plainFilePath]).stdout).toContain("+export const unstaged = 2;");
		expect(repository.runGit(["show", `:${spacedFilePath}`]).stdout).toBe("staged content\n");
		expect(repository.runGit(["diff", "--", spacedFilePath]).stdout).toContain("+unstaged edit");
	});

	it("在非 Git 目录下 git diff --cached 失败时 fail-closed 退出非零", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const nonGitDirectoryPath = join(fixture.fixtureRootDirectoryPath, "not-a-git-repo");
		mkdirSync(nonGitDirectoryPath, { recursive: true });

		const result = runPreCommitHookWithStubs({ fixture, cwd: nonGitDirectoryPath });
		expect(result.status).not.toBe(0);
		expect(result.invocations).toEqual([BIOME_STAGED_INVOCATION]);
	});

	it("任一静态检查失败时立即短路并退出非零", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "failure-short-circuit-repo" });
		writeRepositoryFile(repository.repositoryPath, "test/runtime/example.test.ts", "export {};\n");
		repository.runGit(["add", "test/runtime/example.test.ts"]);

		const biomeFailed = runPreCommitHookWithStubs({
			fixture,
			cwd: repository.repositoryPath,
			failCommandPattern: "^npx biome ",
		});
		expect(biomeFailed.status).toBe(1);
		expect(biomeFailed.invocations).toEqual([BIOME_STAGED_INVOCATION]);

		const policyFailed = runPreCommitHookWithStubs({
			fixture,
			cwd: repository.repositoryPath,
			failCommandPattern: "^npm run test:policy$",
		});
		expect(policyFailed.status).toBe(1);
		expect(policyFailed.invocations).toEqual([BIOME_STAGED_INVOCATION, "npm run test:policy"]);

		const typecheckFailed = runPreCommitHookWithStubs({
			fixture,
			cwd: repository.repositoryPath,
			failCommandPattern: "^npm run typecheck$",
		});
		expect(typecheckFailed.status).toBe(1);
		expect(typecheckFailed.invocations).toEqual([
			BIOME_STAGED_INVOCATION,
			"npm run test:policy",
			"npm run typecheck",
		]);
	});
});
