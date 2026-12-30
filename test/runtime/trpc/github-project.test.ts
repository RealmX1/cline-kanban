import type * as childProcess from "node:child_process";
import { beforeEach, expect, it, vi } from "vitest";
import { createPrivateRepository, pushInitialCommit } from "../../../src/projects/github-project";

const { api, git } = vi.hoisted(() => ({ api: vi.fn(), git: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
	...(await original<typeof childProcess>()),
	execFile: (
		program: string,
		args: string[],
		_options: unknown,
		done: (error: null, result: { stdout: string }) => void,
	) => done(null, { stdout: JSON.stringify(api(program, args)) }),
}));

vi.mock("../../../src/workspace/git-utils", () => ({ runGit: git }));
const repo = { id: 42, full_name: "alice/demo", private: true, visibility: "private" };
beforeEach(() => {
	vi.clearAllMocks();
	api.mockReturnValue(repo);
});
it("明确请求个人私有空仓库", async () => {
	expect(await createPrivateRepository("alice/demo")).toBe(42);
	expect(api).toHaveBeenCalledWith("gh", [
		"api",
		"--hostname",
		"github.com",
		"user/repos",
		"--method",
		"POST",
		"-f",
		"name=demo",
		"-F",
		"private=true",
		"-F",
		"auto_init=false",
	]);
});
it.each([{ private: false }, { visibility: "public" }, { full_name: "other/demo" }, { id: 7 }])(
	"推送前检查远端归属和私有状态 %j",
	async (patch) => {
		api.mockReturnValueOnce({ ...repo, ...patch });
		await expect(pushInitialCommit("/demo", "alice/demo", 42, "hash")).rejects.toThrow("停止推送");
		expect(git).not.toHaveBeenCalled();
	},
);
it("首次推送响应丢失时核实已有提交，不重推", async () => {
	git.mockImplementation((_path: string, args: string[]) => ({
		ok: true,
		stdout: args.includes("ls-remote") ? "hash\trefs/heads/main" : "https://github.com/alice/demo.git",
	}));
	await pushInitialCommit("/demo", "alice/demo", 42, "hash");
	expect(git.mock.calls.some((call) => call[1].includes("push"))).toBe(false);
});
