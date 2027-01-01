import { channel } from "node:diagnostics_channel";
import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { detectGitRepositoryInfo } from "../../../src/state/workspace-state";
import { workspaceMetadataGitSpawnConcurrencyLimiter } from "../../../src/workspace/git-concurrency";
import { runGit } from "../../../src/workspace/git-utils";

vi.mock("../../../src/workspace/git-utils", () => ({ runGit: vi.fn() }));

describe("工作区 Git 探测在等待子进程时让出运行时", () => {
	let currentBranch: string;
	beforeEach(() => {
		currentBranch = "main";
		vi.mocked(runGit)
			.mockReset()
			.mockImplementation(async (cwd, args) => {
				const stdout =
					args[0] === "rev-parse"
						? cwd
						: args[0] === "for-each-ref"
							? "main\t2026-01-01T00:00:00Z"
							: args.at(-1) === "HEAD"
								? currentBranch
								: "";
				return { ok: true, stdout, stderr: "", output: stdout, error: null, exitCode: 0 };
			});
	});
	it("慢 Git 尚未返回时事件循环仍可执行，后续分支变化不会被缓存", async () => {
		let release: () => void = () => undefined;
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = vi.mocked(runGit).getMockImplementation();
		if (!original) throw new Error("缺少 Git 探测夹具。");
		vi.mocked(runGit).mockImplementationOnce(async (...args) => {
			await waiting;
			return await original(...args);
		});
		let completed = false;
		const pending = detectGitRepositoryInfo("/isolated/project").then((result) => {
			completed = true;
			return result;
		});
		await setImmediate();
		expect(completed).toBe(false);
		release();
		expect(await pending).toMatchObject({
			currentBranch: "main",
			defaultBranch: "main",
			branches: [{ name: "main", lastCommitDate: "2026-01-01T00:00:00Z" }],
		});
		currentBranch = "feature/current";
		expect((await detectGitRepositoryInfo("/isolated/project")).currentBranch).toBe("feature/current");
	});
	it("编辑器探测限时，分支枚举错误不能当作空列表或只选当前分支，失败后可重试", async () => {
		const original = vi.mocked(runGit).getMockImplementation();
		if (!original) throw new Error("缺少 Git 探测夹具。");
		let fail = true;
		vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
			expect(options?.timeoutMs).toBe(4000);
			if (args[0] === "for-each-ref" && fail)
				return { ok: false, stdout: "", stderr: "", output: "", error: "timeout", exitCode: -1 };
			if (args[0] === "symbolic-ref")
				return { ok: false, stdout: "", stderr: "", output: "", error: null, exitCode: 1 };
			return original(cwd, args, options);
		});
		const read = () => detectGitRepositoryInfo("/isolated/editor", "task_editor");
		await expect(read()).rejects.toThrow("无法读取项目 Git 信息");
		fail = false;
		await expect(read()).resolves.toMatchObject({
			currentBranch: null,
			defaultBranch: "main",
			branches: [{ name: "main" }],
		});
	});

	it("同路径相同命令只读一次，失败或完成后重新采样", async () => {
		const sample = () => detectGitRepositoryInfo("/isolated/project");
		vi.mocked(runGit).mockRejectedValueOnce(new Error("probe failed"));
		const failures = await Promise.allSettled([sample(), sample()]);
		expect(failures.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(runGit).toHaveBeenCalledTimes(1);
		await Promise.all([sample(), sample(), sample()]);
		expect(runGit).toHaveBeenCalledTimes(5);
		currentBranch = "next";
		expect((await sample()).currentBranch).toBe("next");
		expect(runGit).toHaveBeenCalledTimes(9);
	});

	it("后台积压时为前台预留一个名额，所有探测总数仍不超过四个", async () => {
		const observation = channel("cline-kanban.workspace-metadata-git-probe-concurrency-wait");
		const observed = vi.fn();
		observation.subscribe(observed);
		let release: () => void = () => undefined;
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const background = vi.fn(() => waiting);
		const backlog = Array.from({ length: 15 }, () => workspaceMetadataGitSpawnConcurrencyLimiter(background));
		const original = vi.mocked(runGit).getMockImplementation();
		if (!original) throw new Error("缺少 Git 探测夹具。");
		vi.mocked(runGit).mockImplementation(async (...args) => {
			await waiting;
			return original(...args);
		});
		await setImmediate();
		const readers = [detectGitRepositoryInfo("/isolated/a"), detectGitRepositoryInfo("/isolated/b")];
		try {
			await setImmediate();
			expect(background).toHaveBeenCalledTimes(3);
			expect(runGit).toHaveBeenCalledTimes(1);
		} finally {
			release();
			observation.unsubscribe(observed);
			await Promise.all([...readers, ...backlog]);
		}
		expect(observed).toHaveBeenCalledWith({ waitDurationMs: expect.any(Number) }, observation.name);
		expect(background).toHaveBeenCalledTimes(15);
	});

	it("跨项目并发探测也遵守共享子进程预算", async () => {
		const observationChannel = channel("cline-kanban.workspace-context-git-probe-concurrency-wait");
		const waits: number[] = [];
		const observeWait = (message: unknown) => {
			if (
				message &&
				typeof message === "object" &&
				"waitDurationMs" in message &&
				typeof message.waitDurationMs === "number"
			)
				waits.push(message.waitDurationMs);
		};
		observationChannel.subscribe(observeWait);
		let active = 0;
		let peak = 0;
		let release: () => void = () => undefined;
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = vi.mocked(runGit).getMockImplementation();
		if (!original) throw new Error("缺少 Git 探测夹具。");
		vi.mocked(runGit).mockImplementation(async (...args) => {
			active += 1;
			peak = Math.max(active, peak);
			await waiting;
			try {
				return await original(...args);
			} finally {
				active -= 1;
			}
		});
		const pending = Promise.all(
			Array.from({ length: 12 }, (_, index) => detectGitRepositoryInfo(`/isolated/project-${index}`)),
		);
		try {
			await setImmediate();
			expect(peak).toBe(4);
		} finally {
			release();
			await pending;
			observationChannel.unsubscribe(observeWait);
		}
		expect(peak).toBe(4);
		expect(waits.length).toBeGreaterThan(0);
		expect(waits.every((wait) => wait >= 0)).toBe(true);
	});
});
