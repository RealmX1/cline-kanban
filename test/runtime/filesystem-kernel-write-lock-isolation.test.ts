import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { getFilesystemKernelWriteLockDirectoryPath, lockedFileSystem } from "../../src/fs/locked-file-system";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const moduleUrl = new URL("../../src/fs/locked-file-system.ts", import.meta.url).href;

function runChild(env: NodeJS.ProcessEnv, source: string): string {
	return execFileSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"--eval",
			`import { getFilesystemKernelWriteLockDirectoryPath, lockedFileSystem } from ${JSON.stringify(moduleUrl)};
${source}`,
		],
		{ env, encoding: "utf8", timeout: 10_000 },
	);
}

it("无测试预加载时，改 HOME、测试标志和目录环境变量均不能改变生产锁位置", () => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const home = fixture.isolatedHomeDirectoryPath;
	const actual = runChild(
		{
			...fixture.createIsolatedChildProcessEnvironment(),
			NODE_OPTIONS: undefined,
			NODE_ENV: "test",
			VITEST: "true",
			KANBAN_FILESYSTEM_KERNEL_WRITE_LOCK_DIRECTORY: home,
		},
		"process.stdout.write(getFilesystemKernelWriteLockDirectoryPath());",
	);
	expect(actual).toBe(join(userInfo().homedir, ".cline", "kanban", "filesystem-kernel-write-locks"));
});

it("默认单例与不同 HOME 的子进程共享测试锁，子进程取锁时能观测到父进程持锁", async () => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const root = getFilesystemKernelWriteLockDirectoryPath();
	expect(basename(root)).toMatch(/^kanban-test-kernel-locks-/u);
	const request = { path: join(fixture.isolatedHomeDirectoryPath, "state.json"), retries: 0 };
	await lockedFileSystem.withLock(request, async () => {
		expect(readdirSync(root).some((name) => name.endsWith(".sqlite"))).toBe(true);
		const result = runChild(
			fixture.createIsolatedChildProcessEnvironment(),
			`if (getFilesystemKernelWriteLockDirectoryPath() !== ${JSON.stringify(root)}) throw new Error("子进程锁隔离失效");
try {
	await lockedFileSystem.withLock(${JSON.stringify(request)}, async () => {});
} catch (error) {
	process.stdout.write(error.code);
}`,
		);
		expect(result).toBe("ELOCKED");
	});
});
