import { promisify } from "node:util";

import { beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMocks = vi.hoisted(() => ({
	execFile: vi.fn(),
	execFilePromise: vi.fn(),
}));

vi.mock("node:child_process", () => ({
	execFile: Object.assign(childProcessMocks.execFile, {
		[promisify.custom]: childProcessMocks.execFilePromise,
	}),
}));

import { getGitLog, getGitRefs } from "../../src/workspace/git-history";
import { runGit } from "../../src/workspace/git-utils";

function createExecError(options: {
	code: string | number;
	stdout?: string;
	stderr?: string;
	message?: string;
}): Error & { code: string | number; stdout: string; stderr: string } {
	const error = new Error(options.message ?? "git failed") as Error & {
		code: string | number;
		stdout: string;
		stderr: string;
	};
	error.code = options.code;
	error.stdout = options.stdout ?? "";
	error.stderr = options.stderr ?? "";
	return error;
}

describe("runGit", () => {
	beforeEach(() => {
		childProcessMocks.execFile.mockReset();
		childProcessMocks.execFilePromise.mockReset();
	});

	it("preserves raw stdout on exit code 1 when trimStdout is false", async () => {
		const diffOutput = "diff --git a/file b/file\n";
		childProcessMocks.execFilePromise.mockRejectedValueOnce(
			createExecError({
				code: 1,
				stdout: diffOutput,
				stderr: "",
			}),
		);

		const result = await runGit("/repo", ["diff", "--binary", "HEAD", "--"], { trimStdout: false });

		expect(result.ok).toBe(false);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe(diffOutput);
	});

	it("does not classify non-process failures as git exit code 1", async () => {
		childProcessMocks.execFilePromise.mockRejectedValueOnce(
			createExecError({
				code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
				stdout: "partial-output",
				stderr: "",
				message: "stdout maxBuffer length exceeded",
			}),
		);

		const result = await runGit("/repo", ["diff", "--binary", "HEAD", "--"], { trimStdout: false });

		expect(result.ok).toBe(false);
		expect(result.exitCode).toBe(-1);
		expect(result.stdout).toBe("partial-output");
	});

	it("forwards an explicit timeout to the git child process", async () => {
		childProcessMocks.execFilePromise.mockResolvedValueOnce({ stdout: "ok\n", stderr: "" });

		await runGit("/repo", ["status", "--short"], { timeoutMs: 30_000 });

		expect(childProcessMocks.execFilePromise).toHaveBeenCalledWith(
			"git",
			["-c", "core.quotepath=false", "status", "--short"],
			expect.objectContaining({ timeout: 30_000 }),
		);
	});

	it("reports a readable timeout error when the child process is killed by timeoutMs", async () => {
		const timeoutError = new Error("Command failed: git log") as Error & {
			code: null;
			killed: boolean;
			signal: string;
			stdout: string;
			stderr: string;
		};
		timeoutError.code = null;
		timeoutError.killed = true;
		timeoutError.signal = "SIGTERM";
		timeoutError.stdout = "";
		timeoutError.stderr = "";
		childProcessMocks.execFilePromise.mockRejectedValueOnce(timeoutError);

		const result = await runGit("/repo", ["log", "--topo-order"], { timeoutMs: 50 });

		expect(result.ok).toBe(false);
		expect(result.error).toBe("Git command timed out after 50ms: git log");
	});

	it("keeps the generic failure message for maxBuffer kills even when timeoutMs is set", async () => {
		const maxBufferError = new Error("stdout maxBuffer length exceeded") as Error & {
			code: string;
			killed: boolean;
			stdout: string;
			stderr: string;
		};
		maxBufferError.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
		maxBufferError.killed = true;
		maxBufferError.stdout = "";
		maxBufferError.stderr = "";
		childProcessMocks.execFilePromise.mockRejectedValueOnce(maxBufferError);

		const result = await runGit("/repo", ["show", "HEAD"], { timeoutMs: 30_000 });

		expect(result.ok).toBe(false);
		expect(result.error).toContain("Failed to run Git Command");
		expect(result.error).toContain("maxBuffer");
	});
});

// 真实仓库夹具模拟不了超时击杀，git-history 的超时分支放在本文件，借用这里的 child_process mock。
describe("git-history behavior when git commands time out", () => {
	beforeEach(() => {
		childProcessMocks.execFile.mockReset();
		childProcessMocks.execFilePromise.mockReset();
	});

	it("surfaces the readable timeout error instead of 'No git repository detected.' when repo-root resolution times out", async () => {
		const timeoutError = new Error("Command failed: git rev-parse --show-toplevel") as Error & {
			code: null;
			killed: boolean;
			signal: string;
			stdout: string;
			stderr: string;
		};
		timeoutError.code = null;
		timeoutError.killed = true;
		timeoutError.signal = "SIGTERM";
		timeoutError.stdout = "";
		timeoutError.stderr = "";
		childProcessMocks.execFilePromise.mockRejectedValueOnce(timeoutError);

		const response = await getGitLog({ cwd: "/repo" });

		expect(response.ok).toBe(false);
		expect(response.error).toBe("Git command timed out after 30000ms: git rev-parse");
	});

	it("keeps the friendly 'No git repository detected.' message when git itself rejects the directory", async () => {
		childProcessMocks.execFilePromise.mockRejectedValueOnce(
			createExecError({
				code: 128,
				stderr: "fatal: not a git repository (or any of the parent directories): .git",
			}),
		);

		const response = await getGitLog({ cwd: "/not-a-repo" });

		expect(response.ok).toBe(false);
		expect(response.error).toBe("No git repository detected.");
	});

	function answerGitCommands(answer: (args: string[]) => string | Error) {
		childProcessMocks.execFilePromise.mockImplementation(async (_file: string, args: string[]) => {
			const result = answer(args.slice(2));
			if (result instanceof Error) {
				throw result;
			}
			return { stdout: result, stderr: "" };
		});
	}

	function createTimeoutKillError(): Error {
		return Object.assign(new Error("Command failed: git"), {
			code: null,
			killed: true,
			signal: "SIGTERM",
			stdout: "",
			stderr: "",
		});
	}

	it("reports an error instead of a detached HEAD when reading the current branch times out", async () => {
		answerGitCommands((args) => {
			if (args[0] === "symbolic-ref") {
				return createTimeoutKillError();
			}
			return args[0] === "for-each-ref"
				? ["refs/heads/main", "main", "a".repeat(40), "", ""].join("\x1f")
				: args[1] === "HEAD"
					? "a".repeat(40)
					: "/repo";
		});

		const response = await getGitRefs("/repo");

		expect(response).toEqual({ ok: false, refs: [], error: "Git command timed out after 30000ms: git symbolic-ref" });
	});

	it("keeps older commits reachable when counting the history times out", async () => {
		const record = (index: number) =>
			`\x1e${[`${index}`.repeat(40), `${index}`, "A", "a@example.com", "2026-01-01T00:00:00Z", "subject", ""].join("\x1f")}`;
		answerGitCommands((args) => {
			if (args[0] === "rev-list") {
				return createTimeoutKillError();
			}
			return args[0] === "log" ? record(1) + record(2) : "/repo";
		});

		const fullPage = await getGitLog({ cwd: "/repo", maxCount: 2, skip: 4 });
		const lastPage = await getGitLog({ cwd: "/repo", maxCount: 3, skip: 4 });

		expect([fullPage.ok, fullPage.commits.length, fullPage.totalCount]).toEqual([true, 2, 7]);
		expect(lastPage.totalCount).toBe(6);
	});
});
