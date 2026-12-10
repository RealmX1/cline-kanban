import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const launcherScriptPath = fileURLToPath(
	new URL(
		"../../.codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/launch-rvf-reviewer.mjs",
		import.meta.url,
	),
);

const FAKE_CLAUDE_STUB_SOURCE = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const controlDirectory = process.env.RVF_CACHE_TEST_CONTROL_DIR;
const scenarioPath = join(controlDirectory, "claude.scenario");
const scenario = existsSync(scenarioPath) ? readFileSync(scenarioPath, "utf8").trim() : "ok";
appendFileSync(join(controlDirectory, "claude.calls.jsonl"), JSON.stringify({ args }) + "\\n");
const sessionIdIndex = args.indexOf("--session-id");
const sessionId = sessionIdIndex >= 0 ? args[sessionIdIndex + 1] : "session-1";
if (scenario === "quota") {
	process.stdout.write(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: true,
		result: "Not logged in · Please run /login",
		session_id: sessionId,
		total_cost_usd: 0,
		usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
		modelUsage: {},
	}) + "\\n");
	process.exitCode = 1;
} else {
	process.stdout.write(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "Claude 审核交付报告",
		session_id: sessionId,
		total_cost_usd: 0.5,
		usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 50, output_tokens: 20 },
		modelUsage: { "claude-opus-5-5": { costUSD: 0.5 } },
	}) + "\\n");
}
`;

describe("launch-rvf-reviewer seat availability cache", () => {
	it("unavailable 按配置摘要隔离缓存、命中时 nativeSessionId 为 null、更换凭据或过期/强制复探后重新探测并在 delivered 时清缓存", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());

		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "rvf-cache-repo",
			initialBranchName: "main",
		});
		writeFileSync(join(repo.repositoryPath, "README.md"), "seed\n", "utf8");
		repo.runGit(["add", "README.md"]);
		repo.runGit(["commit", "--quiet", "-m", "seed"]);

		const binDir = join(fixture.fixtureRootDirectoryPath, "fake-bin");
		const controlDir = join(fixture.fixtureRootDirectoryPath, "control");
		const cachePath = join(fixture.fixtureRootDirectoryPath, "isolated-rvf-cache.json");
		const promptFilePath = join(fixture.fixtureRootDirectoryPath, "prompt.md");
		mkdirSync(binDir, { recursive: true });
		mkdirSync(controlDir, { recursive: true });
		writeFileSync(promptFilePath, "请审核。\n", "utf8");

		const claudeStubPath = join(binDir, "claude");
		writeFileSync(claudeStubPath, `#!${process.execPath}\n${FAKE_CLAUDE_STUB_SOURCE}`, "utf8");
		chmodSync(claudeStubPath, 0o755);

		const readCallCount = (): number => {
			const callsPath = join(controlDir, "claude.calls.jsonl");
			if (!existsSync(callsPath)) return 0;
			return readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).length;
		};

		const runLaunch = (roundName: string, extraArgs: string[] = [], extraEnv: Record<string, string> = {}) => {
			const roundDir = join(fixture.fixtureRootDirectoryPath, roundName);
			const env = fixture.createIsolatedChildProcessEnvironment({
				PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
				RVF_CACHE_TEST_CONTROL_DIR: controlDir,
				KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: cachePath,
				KANBAN_RVF_SEAT_UNAVAILABLE_TTL_MS: "600000",
				...extraEnv,
			});
			const completed = spawnSync(
				process.execPath,
				[
					launcherScriptPath,
					"launch",
					"--seat",
					"claude",
					"--worktree",
					repo.repositoryPath,
					"--round-dir",
					roundDir,
					"--prompt-file",
					promptFilePath,
					"--claude-permission-mode",
					"bypassPermissions",
					...extraArgs,
				],
				{ env, encoding: "utf8" },
			);
			const metaPath = join(roundDir, "seats", "claude", "meta.json");
			const meta = existsSync(metaPath)
				? (JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>)
				: null;
			return { completed, meta };
		};

		// 1. 首次登录失败：实际调用 stub 1 次并写入按配置摘要键入的缓存
		writeFileSync(join(controlDir, "claude.scenario"), "quota", "utf8");
		const first = runLaunch("round-1", [], { CLAUDE_CONFIG_DIR: join(fixture.fixtureRootDirectoryPath, "cfg-a") });
		expect(first.completed.status).toBe(1);
		expect(first.meta?.status).toBe("unavailable");
		expect(readCallCount()).toBe(1);
		expect(existsSync(cachePath)).toBe(true);
		const cachedDocAfterFirst = JSON.parse(readFileSync(cachePath, "utf8")) as {
			entries: Record<string, { seat: string; cacheKey: string; reason: string; expiresAtIso: string }>;
		};
		const firstCacheKeys = Object.keys(cachedDocAfterFirst.entries);
		expect(firstCacheKeys.length).toBe(1);
		expect(firstCacheKeys[0]?.startsWith("claude:")).toBe(true);

		// 2. 相同配置 TTL 内二次调用：直接命中缓存短路，不再拉起 stub，且 nativeSessionId 为 null
		const second = runLaunch("round-2", [], { CLAUDE_CONFIG_DIR: join(fixture.fixtureRootDirectoryPath, "cfg-a") });
		expect(second.completed.status).toBe(1);
		expect(second.meta?.status).toBe("unavailable");
		expect(second.meta?.nativeSessionId).toBeNull();
		expect(String(second.meta?.statusReason)).toContain("命中不可用缓存");
		expect(readCallCount()).toBe(1);

		// 3. 切换另一套 CLAUDE_CONFIG_DIR：不误命中旧配置的不可用缓存，立即正常探测并交付
		writeFileSync(join(controlDir, "claude.scenario"), "ok", "utf8");
		const alternateProfile = runLaunch("round-2b", [], {
			CLAUDE_CONFIG_DIR: join(fixture.fixtureRootDirectoryPath, "cfg-b"),
		});
		expect(alternateProfile.completed.status).toBe(0);
		expect(alternateProfile.meta?.status).toBe("delivered");
		expect(readCallCount()).toBe(2);

		// 4. 原配置传 --force-recheck-seat：绕过缓存复探；此时成功交付并自动清除原配置缓存条目
		const third = runLaunch("round-3", ["--force-recheck-seat"], {
			CLAUDE_CONFIG_DIR: join(fixture.fixtureRootDirectoryPath, "cfg-a"),
		});
		expect(third.completed.status).toBe(0);
		expect(third.meta?.status).toBe("delivered");
		expect(readCallCount()).toBe(3);
		const cachedDocAfterDelivery = JSON.parse(readFileSync(cachePath, "utf8")) as {
			entries: Record<string, unknown>;
		};
		expect(Object.keys(cachedDocAfterDelivery.entries)).toEqual([]);

		// 5. 构造过期缓存条目：无需 --force-recheck-seat 也会自动复探
		writeFileSync(
			cachePath,
			JSON.stringify({
				schemaVersion: 1,
				entries: {
					[firstCacheKeys[0] ?? "claude:expired"]: {
						seat: "claude",
						reason: "expired error",
						recordedAtIso: "2020-01-01T00:00:00.000Z",
						expiresAtIso: "2020-01-01T00:30:00.000Z",
					},
				},
			}),
			"utf8",
		);
		const fourth = runLaunch("round-4", [], { CLAUDE_CONFIG_DIR: join(fixture.fixtureRootDirectoryPath, "cfg-a") });
		expect(fourth.completed.status).toBe(0);
		expect(fourth.meta?.status).toBe("delivered");
		expect(readCallCount()).toBe(4);

		// 6. 缓存路径不可写（父路径是普通文件而非目录）时，席位终态仍正确写入 unavailable，不留在 running
		writeFileSync(join(controlDir, "claude.scenario"), "quota", "utf8");
		const blockedParentFile = join(fixture.fixtureRootDirectoryPath, "not-a-directory");
		writeFileSync(blockedParentFile, "blocking file", "utf8");
		const fifth = runLaunch("round-5", [], {
			CLAUDE_CONFIG_DIR: join(fixture.fixtureRootDirectoryPath, "cfg-c"),
			KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: join(blockedParentFile, "nested", "cache.json"),
		});
		expect(fifth.completed.status).toBe(1);
		expect(fifth.meta?.status).toBe("unavailable");
	});
});
