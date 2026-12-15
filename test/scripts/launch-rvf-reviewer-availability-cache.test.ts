import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { nodeScriptHeader } from "../utilities/node-script-header";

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

const FAKE_CODEX_STUB_SOURCE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const controlDirectory = process.env.RVF_CACHE_TEST_CONTROL_DIR;
const valueAfter = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : null; };
const model = valueAfter("-m") ?? "default";
const outPath = valueAfter("-o");
appendFileSync(join(controlDirectory, "codex.calls.jsonl"), JSON.stringify({ model, args }) + "\\n");
const scenarioPath = join(controlDirectory, "codex." + model + ".scenario");
const scenario = existsSync(scenarioPath) ? readFileSync(scenarioPath, "utf8").trim() : "ok";
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-thread-" + model }) + "\\n");
if (scenario === "quota") {
	process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "usage limit exceeded for " + model } }) + "\\n");
	if (outPath) writeFileSync(outPath, "", "utf8");
	process.exitCode = 1;
} else {
	process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex 报告 " + model } }) + "\\n");
	process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 } }) + "\\n");
	if (outPath) writeFileSync(outPath, "Codex 报告 " + model, "utf8");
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
		writeFileSync(claudeStubPath, `${nodeScriptHeader()}\n${FAKE_CLAUDE_STUB_SOURCE}`, "utf8");
		chmodSync(claudeStubPath, 0o755);
		const codexStubPath = join(binDir, "codex");
		writeFileSync(codexStubPath, `${nodeScriptHeader()}\n${FAKE_CODEX_STUB_SOURCE}`, "utf8");
		chmodSync(codexStubPath, 0o755);
		const agyStubPath = join(binDir, "agy");
		writeFileSync(agyStubPath, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(agyStubPath, 0o755);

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
				KANBAN_RVF_REVIEWER_PREFERENCES_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-preferences.json"),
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
	}, 60_000);

	it("本机禁用席偏好直接短路 launch 且不污染 TTL 缓存，seats 正确展示，--force-recheck-seat 可临时复探", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());

		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "rvf-pref-repo",
			initialBranchName: "main",
		});
		writeFileSync(join(repo.repositoryPath, "README.md"), "seed\n", "utf8");
		repo.runGit(["add", "README.md"]);
		repo.runGit(["commit", "--quiet", "-m", "seed"]);

		const binDir = join(fixture.fixtureRootDirectoryPath, "fake-bin");
		const controlDir = join(fixture.fixtureRootDirectoryPath, "control");
		const cachePath = join(fixture.fixtureRootDirectoryPath, "isolated-rvf-cache.json");
		const preferencesPath = join(fixture.fixtureRootDirectoryPath, "rvf-reviewer-preferences.json");
		const promptFilePath = join(fixture.fixtureRootDirectoryPath, "prompt.md");
		mkdirSync(binDir, { recursive: true });
		mkdirSync(controlDir, { recursive: true });
		writeFileSync(promptFilePath, "请审核。\n", "utf8");
		writeFileSync(
			preferencesPath,
			JSON.stringify({ disabledSeats: { claude: "本机不登录 Claude Code" } }, null, "\t"),
			"utf8",
		);

		const claudeStubPath = join(binDir, "claude");
		writeFileSync(claudeStubPath, `${nodeScriptHeader()}\n${FAKE_CLAUDE_STUB_SOURCE}`, "utf8");
		chmodSync(claudeStubPath, 0o755);
		const codexStubPath = join(binDir, "codex");
		writeFileSync(codexStubPath, `${nodeScriptHeader()}\n${FAKE_CODEX_STUB_SOURCE}`, "utf8");
		chmodSync(codexStubPath, 0o755);
		const agyStubPath = join(binDir, "agy");
		writeFileSync(agyStubPath, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(agyStubPath, 0o755);

		const codexHomePath = join(fixture.fixtureRootDirectoryPath, "codex-home");
		mkdirSync(codexHomePath, { recursive: true });
		const baseEnv = fixture.createIsolatedChildProcessEnvironment({
			PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
			CODEX_HOME: codexHomePath,
			RVF_CACHE_TEST_CONTROL_DIR: controlDir,
			KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: cachePath,
			KANBAN_RVF_SEAT_UNAVAILABLE_TTL_MS: "600000",
			KANBAN_RVF_REVIEWER_PREFERENCES_PATH: preferencesPath,
			KANBAN_RVF_MODEL_DISCOVERY_CACHE_PATH: join(fixture.fixtureRootDirectoryPath, "isolated-rvf-model-cache.json"),
		});

		const readCallCount = (): number => {
			const callsPath = join(controlDir, "claude.calls.jsonl");
			if (!existsSync(callsPath)) return 0;
			return readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).length;
		};

		// 1. seats --json 与 markdown 准确标出本机禁用席
		const seatsJson = spawnSync(process.execPath, [launcherScriptPath, "seats", "--json"], {
			env: baseEnv,
			encoding: "utf8",
		});
		expect(seatsJson.status).toBe(0);
		const parsedSeats = JSON.parse(seatsJson.stdout) as {
			seats: { seat: string; availability: string; reason: string | null }[];
		};
		expect(parsedSeats.seats.find((entry) => entry.seat === "claude")).toMatchObject({
			availability: "disabled",
			reason: "本机不登录 Claude Code",
		});
		expect(parsedSeats.seats.find((entry) => entry.seat === "codex")?.availability).toBe("available");
		expect(parsedSeats.seats.find((entry) => entry.seat === "agy")?.availability).toBe("available");

		const seatsMd = spawnSync(process.execPath, [launcherScriptPath, "seats"], {
			env: baseEnv,
			encoding: "utf8",
		});
		expect(seatsMd.status).toBe(0);
		expect(seatsMd.stdout).toContain("本机已禁用");
		expect(seatsMd.stdout).toContain("当前可用提供方：codex、agy（2 家）。");

		// 2. launch 已禁用席：不拉起子进程、nativeSessionId 为 null、不写 30 分钟临时缓存
		const round1 = join(fixture.fixtureRootDirectoryPath, "round-disabled");
		const disabledRun = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"claude",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				round1,
				"--prompt-file",
				promptFilePath,
				"--claude-permission-mode",
				"bypassPermissions",
			],
			{ env: baseEnv, encoding: "utf8" },
		);
		expect(disabledRun.status).toBe(1);
		const disabledMeta = JSON.parse(readFileSync(join(round1, "seats", "claude", "meta.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(disabledMeta.status).toBe("unavailable");
		expect(disabledMeta.nativeSessionId).toBeNull();
		expect(String(disabledMeta.statusReason)).toContain("本机配置已禁用 claude 席：本机不登录 Claude Code");
		expect(readCallCount()).toBe(0);
		expect(existsSync(cachePath)).toBe(false);

		// 3. --force-recheck-seat 可绕过本机禁用临时复探并成功交付
		writeFileSync(join(controlDir, "claude.scenario"), "ok", "utf8");
		const round2 = join(fixture.fixtureRootDirectoryPath, "round-recheck");
		const recheckRun = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"claude",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				round2,
				"--prompt-file",
				promptFilePath,
				"--claude-permission-mode",
				"bypassPermissions",
				"--force-recheck-seat",
			],
			{ env: baseEnv, encoding: "utf8" },
		);
		expect(recheckRun.status).toBe(0);
		const recheckMeta = JSON.parse(readFileSync(join(round2, "seats", "claude", "meta.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(recheckMeta.status).toBe("delivered");
		expect(readCallCount()).toBe(1);

		// 4. 数组形式的 disabledSeats 与临时不可用缓存并存时，seats --json 分别标识 disabled 与 cached_unavailable
		writeFileSync(preferencesPath, JSON.stringify({ disabledSeats: ["agy"] }), "utf8");
		writeFileSync(join(controlDir, "claude.scenario"), "quota", "utf8");
		const round3 = join(fixture.fixtureRootDirectoryPath, "round-cache");
		const cachedFailRun = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"claude",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				round3,
				"--prompt-file",
				promptFilePath,
				"--claude-permission-mode",
				"bypassPermissions",
			],
			{ env: baseEnv, encoding: "utf8" },
		);
		expect(cachedFailRun.status).toBe(1);

		const mixedSeats = JSON.parse(
			spawnSync(process.execPath, [launcherScriptPath, "seats", "--json"], {
				env: baseEnv,
				encoding: "utf8",
			}).stdout,
		) as { seats: { seat: string; availability: string; cacheExpiresAtIso: string | null }[] };
		expect(mixedSeats.seats.find((entry) => entry.seat === "agy")?.availability).toBe("disabled");
		expect(mixedSeats.seats.find((entry) => entry.seat === "claude")).toMatchObject({
			availability: "cached_unavailable",
		});
		expect(mixedSeats.seats.find((entry) => entry.seat === "claude")?.cacheExpiresAtIso).toBeTruthy();

		// 5. 数组形式禁用席不产生重复短语
		const roundArrayDisabled = join(fixture.fixtureRootDirectoryPath, "round-array-disabled");
		const arrayDisabledRun = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"agy",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				roundArrayDisabled,
				"--prompt-file",
				promptFilePath,
			],
			{ env: baseEnv, encoding: "utf8" },
		);
		expect(arrayDisabledRun.status).toBe(1);
		const arrayDisabledMeta = JSON.parse(
			readFileSync(join(roundArrayDisabled, "seats", "agy", "meta.json"), "utf8"),
		) as Record<string, unknown>;
		expect(arrayDisabledMeta.statusReason).toBe("本机配置已禁用 agy 席（可用 --force-recheck-seat 复探）");

		// 6. Codex 默认模型（不显式传 -m）限额缓存不挡住同代异家族 --profile backup（gpt-6.3-sol），且补位交付不清除默认档缓存
		writeFileSync(join(codexHomePath, "config.toml"), 'model = "gpt-6.3-astra"\n', "utf8");
		writeFileSync(
			join(codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{
						slug: "gpt-6.3-sol",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{
						slug: "gpt-6.2-astra",
						visibility: "list",
						priority: 3,
						supported_reasoning_levels: [{ effort: "high" }],
					},
				],
			}),
			"utf8",
		);
		writeFileSync(join(controlDir, "codex.default.scenario"), "quota", "utf8");
		writeFileSync(join(controlDir, "codex.gpt-6.3-sol.scenario"), "ok", "utf8");
		const roundSolFail = join(fixture.fixtureRootDirectoryPath, "round-sol-fail");
		const solFail = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"codex",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				roundSolFail,
				"--prompt-file",
				promptFilePath,
			],
			{ env: baseEnv, encoding: "utf8" },
		);
		expect(solFail.status).toBe(1);

		const roundSolBackup = join(fixture.fixtureRootDirectoryPath, "round-sol-backup");
		const solBackup = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"codex",
				"--profile",
				"backup",
				"--seat-name",
				"codex-sol",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				roundSolBackup,
				"--prompt-file",
				promptFilePath,
			],
			{ env: baseEnv, encoding: "utf8" },
		);
		expect(solBackup.status).toBe(0);

		const seatsAfterBackup = JSON.parse(
			spawnSync(process.execPath, [launcherScriptPath, "seats", "--json"], {
				env: baseEnv,
				encoding: "utf8",
			}).stdout,
		) as {
			seats: {
				seat: string;
				availability: string;
				backupAvailability: string | null;
				backupReason: string | null;
				backupCacheExpiresAtIso: string | null;
			}[];
		};
		expect(seatsAfterBackup.seats.find((entry) => entry.seat === "codex")).toMatchObject({
			availability: "cached_unavailable",
			backupAvailability: "available",
			backupReason: null,
			backupCacheExpiresAtIso: null,
		});

		const seatsMdAfterBackup = spawnSync(process.execPath, [launcherScriptPath, "seats"], {
			env: baseEnv,
			encoding: "utf8",
		});
		expect(seatsMdAfterBackup.status).toBe(0);
		expect(seatsMdAfterBackup.stdout).toContain("gpt-6.3-sol · high（可用）");
		expect(seatsMdAfterBackup.stdout).toContain("当前可用提供方：codex（仅补位）（1 家）。");

		const roundSolRetry = join(fixture.fixtureRootDirectoryPath, "round-sol-retry");
		const solRetry = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"codex",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				roundSolRetry,
				"--prompt-file",
				promptFilePath,
			],
			{ env: baseEnv, encoding: "utf8" },
		);
		expect(solRetry.status).toBe(1);
		const solRetryMeta = JSON.parse(
			readFileSync(join(roundSolRetry, "seats", "codex", "meta.json"), "utf8"),
		) as Record<string, unknown>;
		expect(String(solRetryMeta.statusReason)).toContain("命中不可用缓存");

		// 7. PATH 缺失 CLI 时 launch 直接短路为 unavailable 且清空预生成 nativeSessionId
		const missingCliRound = join(fixture.fixtureRootDirectoryPath, "round-missing-cli");
		const missingCliRun = spawnSync(
			process.execPath,
			[
				launcherScriptPath,
				"launch",
				"--seat",
				"claude",
				"--worktree",
				repo.repositoryPath,
				"--round-dir",
				missingCliRound,
				"--prompt-file",
				promptFilePath,
				"--claude-permission-mode",
				"bypassPermissions",
				"--force-recheck-seat",
			],
			{ env: { ...baseEnv, PATH: "" }, encoding: "utf8" },
		);
		expect(missingCliRun.status).toBe(1);
		const missingCliMeta = JSON.parse(
			readFileSync(join(missingCliRound, "seats", "claude", "meta.json"), "utf8"),
		) as Record<string, unknown>;
		expect(missingCliMeta.status).toBe("unavailable");
		expect(missingCliMeta.nativeSessionId).toBeNull();
		expect(missingCliMeta.statusReason).toBe("PATH 中未找到 claude 命令");
	}, 60_000);
});
