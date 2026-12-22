import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerCrossDeviceSyncCommand } from "../../../src/commands/cross-device-sync";
import { publicMainRef } from "../../../src/cross-device-sync/public-first";
import { resolveEffectiveTaskBaseRef } from "../../../src/workspace/effective-task-base-ref-resolution";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const key = "kanban.crossDeviceSync.publicFirst";
const unsupported = "kanban.crossDeviceSync.remoteFirst";

afterEach(() => vi.unstubAllEnvs());

function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(fixture.fixtureRootDirectoryPath, "ledger"));
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "project", initialBranchName: "main" });
	const origin = fixture.createBareRepository({ repositoryDirectoryName: "origin.git" }).repositoryPath;
	const other = fixture.createBareRepository({ repositoryDirectoryName: "other.git" }).repositoryPath;
	const fingerprint = createHash("sha256").update(origin).digest("hex");
	const ref = `refs/kanban-public-first/${fingerprint}/origin/main`;
	repo.runGit(["remote", "add", "origin", origin]);
	return { repo, other, fingerprint, ref };
}

async function cli(path: string, command: string, ...args: string[]) {
	const program = new Command().exitOverride();
	registerCrossDeviceSyncCommand(program);
	const previous = process.exitCode;
	let output = "";
	const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		output += String(chunk);
		return true;
	});
	try {
		process.exitCode = undefined;
		await program.parseAsync(["cross-device-sync", command, "--repo", path, ...args], { from: "user" });
		const payload: Record<string, unknown> = JSON.parse(output);
		expect(process.exitCode).toBe(payload.ok ? undefined : 1);
		return payload;
	} finally {
		write.mockRestore();
		process.exitCode = previous;
	}
}

describe("Remote-first CLI 与 v1 兼容", () => {
	it.each(["remote-first", "public-first"])("%s 仅在核对后启用，旧技能和新旧 CLI 读取同一个协议", async (command) => {
		const { repo, other, fingerprint, ref } = setup();
		const path = repo.repositoryPath;
		repo.runGit(["config", "--global", key, "invalid"]);
		expect(await cli(path, command)).toEqual({ ok: true, protocol: "v1", fingerprint, publicRef: null });
		expect((await resolveEffectiveTaskBaseRef(path, "main")).effectiveBaseRef).toBe("main");
		expect(await cli(path, command, "--enable-v1", fingerprint)).toMatchObject({ ok: false });
		const enable = ["--enable-v1", fingerprint, "--legacy-writers-stopped"];
		expect(await cli(path, command, ...enable)).toEqual({ ok: true, protocol: "v1", fingerprint, publicRef: ref });
		expect(await cli(path, "public-first")).toEqual(await cli(path, "remote-first"));
		expect(await cli(path, command, ...enable)).toMatchObject({ ok: false });
		// 旧 base-branch-sync 只接受 --get-all 输出的一行原始 v1 值。
		expect(repo.runGit(["config", "--local", "--get-all", key]).stdout).toBe(`v1:${fingerprint}\n`);
		repo.runGit(["config", "--local", "--get-all", unsupported], { expectedExitCodes: [1] });
		expect(await resolveEffectiveTaskBaseRef(path, "refs/heads/main")).toMatchObject({
			effectiveBaseRef: ref,
			effectiveBaseRefTipCommit: null,
		});
		expect(await publicMainRef(path, "other")).toBeNull();
		repo.runGit(["remote", "set-url", "origin", other]);
		expect(await cli(path, command)).toMatchObject({ ok: false, error: expect.stringContaining("地址已变化") });
	});

	it("setup 新旧参数同值只写一次，冲突、换目标和旧技能自动发布均在写入前拒绝", async () => {
		const { repo, other, fingerprint } = setup();
		const path = repo.repositoryPath;
		repo.runGit(["remote", "add", "other", other]);
		expect(await cli(path, "setup", "--main-remote", "other")).toMatchObject({
			ok: true,
			updatedKeys: ["publicRemote"],
			config: { publicRemote: "other" },
		});
		expect(await publicMainRef(path)).toBeNull();
		expect(await cli(path, "remote-first", "--enable-v1", fingerprint, "--legacy-writers-stopped")).toMatchObject({
			ok: false,
		});
		expect(await cli(path, "setup", "--public-remote", "origin")).toMatchObject({
			ok: true,
			config: { publicRemote: "origin" },
		});
		repo.runGit(["config", "--local", key, `v1:${fingerprint}`]);
		const setupArgs = ["--main-remote", "origin", "--public-remote", "origin"];
		expect(await cli(path, "setup", ...setupArgs)).toMatchObject({ ok: true, updatedKeys: ["publicRemote"] });
		const config = () => repo.runGit(["config", "--local", "--list"]).stdout;
		const before = config();
		for (const args of [
			["--main-remote", "other"],
			["--public-remote", "other"],
			["--publish-base-on-landing", "true"],
			["--main-remote", "other", "--main-remote", "origin"],
			["--main-remote", "other", "--public-remote", "origin"],
			["--public-remote", "other", ...setupArgs],
		]) {
			expect(await cli(path, "setup", "--auto-refresh", "false", ...args)).toMatchObject({ ok: false });
			expect(config()).toBe(before);
		}
	});

	it("协议键无值时仍可关停自动行为，不能换远端或改用旧技能发布", async () => {
		const { repo, other } = setup();
		const path = repo.repositoryPath;
		repo.runGit(["remote", "add", "other", other]);
		appendFileSync(join(path, ".git", "config"), '\n[kanban "crossDeviceSync"]\nremoteFirst\n');
		await expect(publicMainRef(path)).rejects.toThrow(/remoteFirst/);
		expect(
			await cli(
				path,
				"setup",
				"--auto-refresh",
				"false",
				"--auto-deploy",
				"false",
				"--publish-base-on-landing",
				"false",
			),
		).toMatchObject({ ok: true, config: { autoRefresh: false, autoDeploy: false, publishBaseOnLanding: false } });
		expect(await cli(path, "setup", "--main-remote", "other")).toMatchObject({ ok: false });
		expect(await cli(path, "setup", "--main-remote", "origin")).toMatchObject({ ok: false });
		expect(await cli(path, "setup", "--publish-base-on-landing", "true")).toMatchObject({ ok: false });
		await expect(publicMainRef(path)).rejects.toThrow(/remoteFirst/);
	});

	it("手写新键、重复空值和异常 v1 均不回落本地主线，也不自动改写", async () => {
		const { repo, fingerprint } = setup();
		const path = repo.repositoryPath;
		const good = `v1:${fingerprint}`;
		for (const [name, values] of [
			[unsupported, [good]],
			["kanban.crossDeviceSync.remote-first", [good]],
			["kanban.crossDeviceSync.mainRemote", ["upstream"]],
			["kanban.crossDeviceSync.main-remote", ["origin"]],
			[key, [good, ""]],
			[key, [good, good]],
			[key, [`${good} `]],
			[key, ["v2:unknown"]],
		] as const) {
			for (const value of values) repo.runGit(["config", "--local", "--add", name, value]);
			await expect(resolveEffectiveTaskBaseRef(path, "main")).rejects.toThrow(/Remote-first/);
			expect(await cli(path, "remote-first", "--enable-v1", fingerprint, "--legacy-writers-stopped")).toMatchObject({
				ok: false,
			});
			expect(repo.runGit(["config", "--local", "--get-all", name]).stdout).toBe(`${values.join("\n")}\n`);
			repo.runGit(["config", "--local", "--unset-all", name]);
		}
		repo.runGit(["config", "--local", key, good]);
		repo.runGit(["config", "--local", unsupported, good]);
		await expect(publicMainRef(path)).rejects.toThrow(/remoteFirst/);
	});
});
