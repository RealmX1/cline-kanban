import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveClaudeNativeCli } from "../../../src/agent-conversation/claude-native-chat-cli";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({ ...(await original<object>()), execFile: execute }));

let root: string;
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "kanban-claude-cli-")));
	vi.stubEnv("HOME", root);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "ledger"));
	execute.mockReset();
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});
describe("Claude GUI 原版程序发现", () => {
	it("按 PATH 探测 Homebrew 安装，跳过相对目录、无效签名与重复路径", async () => {
		const wrapper = join(root, "wrapper");
		const brew = join(root, "homebrew", "bin");
		for (const dir of [wrapper, brew]) {
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "claude"), "fixture");
		}
		const binary = join(brew, "claude");
		execute.mockImplementation(
			(
				command: string,
				args: string[],
				_options: unknown,
				done: (error: Error | null, value?: { stdout: string }) => void,
			) => {
				if (command === "/usr/bin/codesign") {
					done(args.at(-1) === binary ? null : new Error("未签名"));
				} else done(null, { stdout: "2.1.331 (Claude Code)\n" });
			},
		);
		await expect(
			resolveClaudeNativeCli({ PATH: [".", "local", wrapper, wrapper, brew].join(delimiter) }),
		).resolves.toEqual({ binary, version: "2.1.331" });
		expect(execute.mock.calls.map(([command]) => command)).toEqual([
			"/usr/bin/codesign",
			"/usr/bin/codesign",
			binary,
		]);
	});
});
