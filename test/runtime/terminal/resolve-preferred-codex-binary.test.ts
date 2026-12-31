import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getManagedCodexConversationStorageHomeDirectoryPath,
	prepareManagedCodexConversationStorageHome,
} from "../../../src/codex-conversation-storage/codex-conversation-storage-home";
import {
	compareSemVer,
	parseSemVer,
	resolvePreferredCodexBinary,
} from "../../../src/codex-conversation-storage/resolve-preferred-codex-binary";
import {
	type PreparedCodexNativeSessionControlHostLaunch,
	prepareCodexNativeSessionControlHostLaunch,
} from "../../../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import { withCodexAppServerRequestConnection } from "../../../src/codex-native-session-protocol/codex-app-server-request-connection";
import { LockedFileSystem, lockedFileSystem } from "../../../src/fs/locked-file-system";
import { readCodexCliVersionForPeerTaskClaimPreview } from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/native-agent-cli-version";
import * as reflectionStore from "../../../src/self-reflection/store";
import { clearCachedAgentCliCapabilityProbeOutcomes } from "../../../src/terminal/agent-cli-capability-probe-runner";
import { prepareAgentLaunch } from "../../../src/terminal/agent-session-adapters";
import { getTerminalAgentModelSelectionOptions } from "../../../src/terminal/terminal-agent-model-selection";
import { nodeScriptHeader } from "../../utilities/node-script-header";

const tempRoots: string[] = [];
const preparedControlHostLaunches: PreparedCodexNativeSessionControlHostLaunch[] = [];

async function createTempRoot(prefix = "kanban-codex-binary-resolver-"): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	tempRoots.push(root);
	return root;
}

async function isolateLockedFileSystemInsideRoot(root: string): Promise<void> {
	const isolated = await LockedFileSystem.forIsolatedTestDirectory(root);
	vi.spyOn(lockedFileSystem, "acquireLock").mockImplementation((request) => isolated.acquireLock(request));
}

async function writeExecutableFile(filePath: string, content: string): Promise<string> {
	await writeFile(filePath, content, { mode: 0o755 });
	await chmod(filePath, 0o755);
	return realpath(filePath);
}

async function createCodexPackageRelease(input: {
	packagesRoot: string;
	releaseDirName: string;
	version: string;
	binaryName?: string;
	scriptBody?: string;
	pointCurrentSymlink?: boolean;
}): Promise<{ releaseDir: string; binaryRealpath: string }> {
	const releaseDir = join(input.packagesRoot, "releases", input.releaseDirName);
	const binDir = join(releaseDir, "bin");
	const binaryName = input.binaryName ?? "codex";
	await mkdir(binDir, { recursive: true });
	await writeFile(
		join(releaseDir, "codex-package.json"),
		JSON.stringify({ layoutVersion: 1, version: input.version, entrypoint: `bin/${binaryName}` }),
	);
	const binaryPath = join(binDir, binaryName);
	const binaryRealpath = await writeExecutableFile(
		binaryPath,
		input.scriptBody ?? `#!/bin/sh\necho "codex-cli ${input.version}"\n`,
	);
	if (input.pointCurrentSymlink !== false) {
		const currentPath = join(input.packagesRoot, "current");
		await unlink(currentPath).catch(() => undefined);
		await symlink(releaseDir, currentPath, "dir");
	}
	return { releaseDir, binaryRealpath };
}

async function createIsolatedCodexVersionDriftFixture() {
	const root = await createTempRoot();
	const homeDir = join(root, "home");
	const userCodexHome = join(homeDir, ".codex");
	const pathBinDir = join(root, "path-bin");
	await mkdir(userCodexHome, { recursive: true });
	await mkdir(pathBinDir, { recursive: true });

	const standaloneRoot = join(userCodexHome, "packages", "standalone");
	const daemonRoot = join(userCodexHome, "packages", "app-server-daemon");
	return { root, homeDir, userCodexHome, pathBinDir, standaloneRoot, daemonRoot };
}

afterEach(async () => {
	for (const launch of preparedControlHostLaunches.splice(0)) {
		await launch.cleanup();
	}
	clearCachedAgentCliCapabilityProbeOutcomes();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of tempRoots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

describe("SemVer 解析与比较", () => {
	it("遵循标准 SemVer 优先级，正式版高于同号预发布版并忽略 build metadata", () => {
		const ordered = [
			"0.172.0",
			"0.177.3-alpha",
			"0.177.3-alpha.1",
			"0.177.3-alpha.beta",
			"0.177.3-beta",
			"0.177.3-beta.2",
			"0.177.3-beta.11",
			"0.177.3-rc.1",
			"0.177.3",
			"0.177.4-alpha.1",
		].map((version) => {
			const parsed = parseSemVer(version);
			if (!parsed) throw new Error(`Expected valid SemVer: ${version}`);
			return parsed;
		});

		for (let i = 0; i < ordered.length; i += 1) {
			expect(compareSemVer(ordered[i], ordered[i])).toBe(0);
			for (let j = i + 1; j < ordered.length; j += 1) {
				expect(compareSemVer(ordered[i], ordered[j])).toBe(-1);
				expect(compareSemVer(ordered[j], ordered[i])).toBe(1);
			}
		}

		const buildA = parseSemVer("0.177.3+build.1");
		const buildB = parseSemVer("0.177.3+build.2");
		expect(buildA).not.toBeNull();
		expect(buildB).not.toBeNull();
		if (buildA && buildB) {
			expect(compareSemVer(buildA, buildB)).toBe(0);
		}
		expect(parseSemVer("not-a-version")).toBeNull();
		expect(parseSemVer("01.2.3")).toBeNull();
	});
});

describe("resolvePreferredCodexBinary Windows PATH 语义", () => {
	it("大小写不敏感读取 Path/PathExt 并兼容大小写敏感文件系统，且不被无扩展名 codex 文本文件遮蔽", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		const daemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-win",
			version: "0.177.3",
			binaryName: "codex.exe",
		});

		// 在 PATH 靠前目录放一个无扩展名普通文件（如 npm/Git Bash 的 posix shim）。
		const shadowDir = join(fixture.root, "win-shadow");
		await mkdir(shadowDir, { recursive: true });
		await writeFile(join(shadowDir, "codex"), "#!/bin/sh\necho posix-only\n");

		// 1. 仅存在无扩展名 codex 且请求 binary: "codex" 时，应跳过无扩展名文件并选用 daemon codex.exe。
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: {
					HOME: fixture.homeDir,
					Path: shadowDir,
					PathExt: ".EXE;.CMD",
				},
				cwd: fixture.root,
				platform: "win32",
			}),
		).toBe(daemon.binaryRealpath);

		// 2. shadowDir 之后是旧版 0.172.0 codex.exe（小写文件名 + 大写 PathExt）：跳过 shadow 后命中 0.172.0 并切到 daemon。
		const olderExeRelease = await createCodexPackageRelease({
			packagesRoot: fixture.standaloneRoot,
			releaseDirName: "0.172.0-win",
			version: "0.172.0",
			binaryName: "codex.exe",
		});
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: {
					HOME: fixture.homeDir,
					Path: `${shadowDir};${join(olderExeRelease.releaseDir, "bin")}`,
					PathExt: ".EXE;.CMD",
				},
				cwd: fixture.root,
				platform: "win32",
			}),
		).toBe(daemon.binaryRealpath);

		// 3. shadowDir 之后是新版 0.179.0 codex.exe（小写文件名 + 大写 PathExt）：命中 0.179.0 并保留 "codex"。
		const newerExeRelease = await createCodexPackageRelease({
			packagesRoot: fixture.standaloneRoot,
			releaseDirName: "0.179.0-win",
			version: "0.179.0",
			binaryName: "codex.exe",
		});
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: {
					HOME: fixture.homeDir,
					Path: `${shadowDir};${join(newerExeRelease.releaseDir, "bin")}`,
					PathExt: ".EXE;.CMD",
				},
				cwd: fixture.root,
				platform: "win32",
			}),
		).toBe("codex");
	});
});

describe.skipIf(process.platform === "win32")("resolvePreferredCodexBinary", () => {
	it("daemon 新于 PATH standalone 时返回并固定 daemon 的 realpath", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		const standalone = await createCodexPackageRelease({
			packagesRoot: fixture.standaloneRoot,
			releaseDirName: "0.172.0-test",
			version: "0.172.0",
		});
		await symlink(standalone.binaryRealpath, join(fixture.pathBinDir, "codex"));
		const daemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-test",
			version: "0.177.3",
		});

		const resolved = await resolvePreferredCodexBinary({
			binary: "codex",
			environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
			cwd: fixture.root,
		});
		expect(resolved).toBe(daemon.binaryRealpath);

		// current 随后升级到 0.178.0 时，之前解析出的路径仍固定在 0.177.3，而新解析会拿到 0.178.0。
		const upgradedDaemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.178.0-test",
			version: "0.178.0",
		});
		expect(resolved).toBe(daemon.binaryRealpath);
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe(upgradedDaemon.binaryRealpath);
	});

	it("受管 CODEX_HOME 通过 canonical marker 解包用户目录，标记未就绪时回退 HOME/.codex", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		await isolateLockedFileSystemInsideRoot(fixture.root);
		vi.stubEnv("HOME", fixture.homeDir);

		const standalone = await createCodexPackageRelease({
			packagesRoot: fixture.standaloneRoot,
			releaseDirName: "0.172.0-test",
			version: "0.172.0",
		});
		await symlink(standalone.binaryRealpath, join(fixture.pathBinDir, "codex"));
		const fallbackHomeDaemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-home",
			version: "0.177.3",
		});

		// 1. 标记未就绪（受管目录尚无 canonical-user-codex-home.json）时回退到 HOME/.codex。
		const managedHomePath = getManagedCodexConversationStorageHomeDirectoryPath();
		await mkdir(managedHomePath, { recursive: true });
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, CODEX_HOME: managedHomePath, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe(fallbackHomeDaemon.binaryRealpath);

		// 2. 标记就绪并绑定到自定义规范用户目录时，应优先从解包出的规范用户目录解析。
		const customCanonicalCodexHome = join(fixture.root, "custom-canonical-codex-home");
		const customDaemon = await createCodexPackageRelease({
			packagesRoot: join(customCanonicalCodexHome, "packages", "app-server-daemon"),
			releaseDirName: "0.179.0-custom",
			version: "0.179.0",
		});
		await prepareManagedCodexConversationStorageHome(customCanonicalCodexHome);

		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, CODEX_HOME: managedHomePath, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe(customDaemon.binaryRealpath);
	});

	it("PATH 版本大于等于 daemon 时保持原请求，prerelease 低于同号正式版", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		const standalone = await createCodexPackageRelease({
			packagesRoot: fixture.standaloneRoot,
			releaseDirName: "0.177.3-standalone",
			version: "0.177.3",
		});
		await symlink(standalone.binaryRealpath, join(fixture.pathBinDir, "codex"));

		// 同版本：返回原始 "codex"
		await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-daemon",
			version: "0.177.3",
		});
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe("codex");

		// daemon 为同号预发布版（0.177.3-rc.1 < 0.177.3）：返回原始 "codex"
		await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-rc.1-daemon",
			version: "0.177.3-rc.1",
		});
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe("codex");

		// PATH 为预发布版（0.177.3-rc.1）而 daemon 为正式版（0.177.3）：选用 daemon
		await createCodexPackageRelease({
			packagesRoot: fixture.standaloneRoot,
			releaseDirName: "0.177.3-rc.1-standalone",
			version: "0.177.3-rc.1",
		});
		const stableDaemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-stable-daemon",
			version: "0.177.3",
		});
		await unlink(join(fixture.pathBinDir, "codex"));
		await symlink(join(fixture.standaloneRoot, "current", "bin", "codex"), join(fixture.pathBinDir, "codex"));
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe(stableDaemon.binaryRealpath);
	});

	it("PATH 找不到 codex 时选用有效 daemon 二进制", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		const daemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-daemon",
			version: "0.177.3",
		});

		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe(daemon.binaryRealpath);
	});

	it("显式自定义路径或测试桩路径一律原样返回", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-daemon",
			version: "0.177.3",
		});
		const env = { HOME: fixture.homeDir, PATH: fixture.pathBinDir };

		for (const explicitBinary of ["/custom/bin/codex", "./codex", "codex-stub", "isolated-codex"]) {
			expect(
				await resolvePreferredCodexBinary({
					binary: explicitBinary,
					environment: env,
					cwd: fixture.root,
				}),
			).toBe(explicitBinary);
		}
	});

	it("拒绝软链逃逸出 packages/app-server-daemon、不可执行文件与目录", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		const outsideRelease = join(fixture.root, "outside-release");
		await mkdir(join(outsideRelease, "bin"), { recursive: true });
		await writeFile(join(outsideRelease, "codex-package.json"), JSON.stringify({ version: "9.9.9" }));
		const outsideBinary = await writeExecutableFile(
			join(outsideRelease, "bin", "codex"),
			'#!/bin/sh\necho "codex-cli 9.9.9"\n',
		);

		// 1. current 软链直接指向 packages/app-server-daemon 之外
		await mkdir(fixture.daemonRoot, { recursive: true });
		await symlink(outsideRelease, join(fixture.daemonRoot, "current"), "dir");
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe("codex");

		// 2. current 在内部但 bin/codex 软链逃逸到外部
		await unlink(join(fixture.daemonRoot, "current"));
		const innerRelease = join(fixture.daemonRoot, "releases", "0.177.3-escape");
		await mkdir(join(innerRelease, "bin"), { recursive: true });
		await writeFile(join(innerRelease, "codex-package.json"), JSON.stringify({ version: "0.177.3" }));
		await symlink(outsideBinary, join(innerRelease, "bin", "codex"));
		await symlink(innerRelease, join(fixture.daemonRoot, "current"), "dir");
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe("codex");

		// 3. 普通文件但没有可执行权限
		await unlink(join(innerRelease, "bin", "codex"));
		await writeFile(join(innerRelease, "bin", "codex"), "#!/bin/sh\necho 0.177.3\n", { mode: 0o644 });
		await chmod(join(innerRelease, "bin", "codex"), 0o644);
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe("codex");

		// 4. bin/codex 是目录而非普通文件
		await unlink(join(innerRelease, "bin", "codex"));
		await mkdir(join(innerRelease, "bin", "codex"));
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: fixture.pathBinDir },
				cwd: fixture.root,
			}),
		).toBe("codex");
	});

	it("非官方 package 布局的 PATH 二进制回退执行 --version 并按文件身份缓存", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		const daemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-daemon",
			version: "0.177.3",
		});

		const invocationLogPath = join(fixture.root, "version-probe.log");
		const pathCodexPath = join(fixture.pathBinDir, "codex");
		await writeExecutableFile(
			pathCodexPath,
			`#!/bin/sh\necho invoked >> "${invocationLogPath}"\necho "codex-cli 0.172.0"\n`,
		);

		const env = { HOME: fixture.homeDir, PATH: fixture.pathBinDir };
		expect(await resolvePreferredCodexBinary({ binary: "codex", environment: env, cwd: fixture.root })).toBe(
			daemon.binaryRealpath,
		);
		expect(await resolvePreferredCodexBinary({ binary: "codex", environment: env, cwd: fixture.root })).toBe(
			daemon.binaryRealpath,
		);
		expect((await readFile(invocationLogPath, "utf8")).trim().split("\n")).toHaveLength(1);

		// 更新 PATH 二进制内容与体积（模拟用户升级了 standalone）后，缓存自动失效并重测。
		await writeExecutableFile(
			pathCodexPath,
			`#!/bin/sh\necho invoked-after-upgrade >> "${invocationLogPath}"\necho "codex-cli 0.179.0"\n`,
		);
		expect(await resolvePreferredCodexBinary({ binary: "codex", environment: env, cwd: fixture.root })).toBe("codex");
		expect((await readFile(invocationLogPath, "utf8")).trim().split("\n")).toHaveLength(2);
	});

	it("保留 PATH 入口路径以兼容依赖 $0 的多合一 shim，并按调用方 cwd 与 POSIX 空 PATH 段探测版本", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		const daemon = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-daemon",
			version: "0.177.3",
		});

		// 1. 多合一 shim（如 Volta）：只有通过 PATH 中的 codex 入口执行时 $0 末尾才是 codex；
		// 若错误执行 realpath（multicall-shim），则会输出高版本号误导比较。
		const shimTargetPath = join(fixture.root, "multicall-shim");
		await writeExecutableFile(
			shimTargetPath,
			`#!/bin/sh
case "\${0##*/}" in
  codex)
    if [ -f .codex-project-version ]; then
      IFS= read -r line < .codex-project-version
      printf '%s\n' "$line"
    else
      echo "codex-cli 0.172.0"
    fi
    ;;
  *)
    echo "shim-self 2.0.0"
    ;;
esac
`,
		);
		await symlink(shimTargetPath, join(fixture.pathBinDir, "codex"));

		const env = { HOME: fixture.homeDir, PATH: fixture.pathBinDir };
		const oldProjectDir = join(fixture.root, "project-old");
		const newProjectDir = join(fixture.root, "project-new");
		await mkdir(oldProjectDir, { recursive: true });
		await mkdir(newProjectDir, { recursive: true });
		await writeFile(join(newProjectDir, ".codex-project-version"), "codex-cli 0.180.0\n");

		expect(await resolvePreferredCodexBinary({ binary: "codex", environment: env, cwd: oldProjectDir })).toBe(
			daemon.binaryRealpath,
		);
		expect(await resolvePreferredCodexBinary({ binary: "codex", environment: env, cwd: newProjectDir })).toBe(
			"codex",
		);
		// shim 文件自身不变而目录配置变化时，缓存 TTL 到期后可重新探测到新版本。
		await writeFile(join(oldProjectDir, ".codex-project-version"), "codex-cli 0.180.0\n");
		const originalNow = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(originalNow + 61_000);
		expect(await resolvePreferredCodexBinary({ binary: "codex", environment: env, cwd: oldProjectDir })).toBe(
			"codex",
		);

		// 2. POSIX PATH 前导空段代表 cwd：cwd 中若有更高版本的 ./codex，应与 Node execvp 一致优先看到它。
		const cwdWithNewerBinary = join(fixture.root, "cwd-newer");
		await mkdir(cwdWithNewerBinary, { recursive: true });
		await writeExecutableFile(join(cwdWithNewerBinary, "codex"), '#!/bin/sh\necho "codex-cli 0.181.0"\n');
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: `:${fixture.pathBinDir}` },
				cwd: cwdWithNewerBinary,
			}),
		).toBe("codex");
		// 但 PATH 为空串时绝不扫描 cwd。
		expect(
			await resolvePreferredCodexBinary({
				binary: "codex",
				environment: { HOME: fixture.homeDir, PATH: "" },
				cwd: cwdWithNewerBinary,
			}),
		).toBe(daemon.binaryRealpath);
	});
});

describe.skipIf(process.platform === "win32")("受管 CODEX_HOME 与版本漂移下的全链路接入验证", () => {
	it("模型探测、控制宿主启动、一次性 RPC（含非受管 stagingHome 与禁切换迁移门禁）、预检与 adapter 均保持正确版本口径", async () => {
		const fixture = await createIsolatedCodexVersionDriftFixture();
		await isolateLockedFileSystemInsideRoot(fixture.root);
		vi.stubEnv("HOME", fixture.homeDir);

		const standaloneScript = `${nodeScriptHeader()}
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.172.0\\n");
  process.exit(0);
}
if (args[0] === "debug" && args[1] === "models") {
  process.stdout.write(JSON.stringify({
    models: [{ slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list", priority: 1 }],
  }));
  process.exit(0);
}
if (args.includes("app-server") && args.includes("--stdio")) {
  const readline = require("node:readline");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const message = JSON.parse(trimmed);
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: "fake-0.172.0" } }) + "\\n");
    } else if (message.method === "ping/version") {
      process.stdout.write(JSON.stringify({ id: message.id, result: { binaryPath: process.argv[1], version: "0.172.0" } }) + "\\n");
    }
  });
}
`;
		const schemaProbeLogPath = join(fixture.root, "daemon-schema-probe.log");
		const daemon0177Script = `${nodeScriptHeader()}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.177.3\\n");
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "generate-json-schema") {
  const path = require("node:path");
  if (process.env.CLICOLOR_FORCE || process.env.FORCE_COLOR || !process.env.NO_COLOR) process.exit(3);
  const out = args[args.indexOf("--out")+1];
  fs.appendFileSync(${JSON.stringify(schemaProbeLogPath)}, process.argv[1] + "\\n");
  fs.mkdirSync(path.join(out, "v2"), {recursive:true});
  for (const event of ["HookStartedNotification", "HookCompletedNotification"]) {
    fs.writeFileSync(path.join(out, "v2",event+".json"), JSON.stringify({
      definitions:{HookEventName:{enum:["preCompact","postCompact"]}},
      properties:{threadId:{type:"string"},turnId:{type:["string","null"]}}
    }));
  }
  process.exit(0);
}
if (args[0] === "debug" && args[1] === "models") {
  process.stdout.write(JSON.stringify({
    models: [
      { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list", priority: 1 },
      { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list", priority: 2 },
      { slug: "gpt-6.2-astra", display_name: "GPT-6.2-Astra", visibility: "list", priority: 3 },
      { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", priority: 10 },
    ],
  }));
  process.exit(0);
}
if (args[0] === "--help") {
  process.stdout.write("--remote unix://PATH\\n");
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--help") {
  process.stdout.write("\\u001b[32mgenerate-json-schema\\u001b[0m\\n--listen unix://PATH\\n");
  process.exit(0);
}
if (args.includes("app-server") && args.includes("--stdio")) {
  const readline = require("node:readline");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const message = JSON.parse(trimmed);
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: "fake-0.177.3" } }) + "\\n");
    } else if (message.method === "ping/version") {
      process.stdout.write(JSON.stringify({ id: message.id, result: { binaryPath: process.argv[1], version: "0.177.3" } }) + "\\n");
    }
  });
}
`;

		const standalone = await createCodexPackageRelease({
			packagesRoot: fixture.standaloneRoot,
			releaseDirName: "0.172.0-standalone",
			version: "0.172.0",
			scriptBody: standaloneScript,
		});
		await symlink(standalone.binaryRealpath, join(fixture.pathBinDir, "codex"));
		const daemon0177 = await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.177.3-daemon",
			version: "0.177.3",
			scriptBody: daemon0177Script,
		});

		const managedHome = await prepareManagedCodexConversationStorageHome(fixture.userCodexHome);
		const isolatedEnv: NodeJS.ProcessEnv = {
			HOME: fixture.homeDir,
			CODEX_HOME: managedHome,
			CLICOLOR_FORCE: "1",
			FORCE_COLOR: "1",
			PATH: fixture.pathBinDir,
		};
		vi.stubEnv("PATH", fixture.pathBinDir);
		vi.stubEnv("CODEX_HOME", managedHome);

		// 1. 新建任务模型目录探测：拿到 0.177.3 目录，产出 gpt-6.2-sol + gpt-6.3-astra
		const catalog0177 = await getTerminalAgentModelSelectionOptions("codex");
		expect(catalog0177.warning).toBeUndefined();
		expect(catalog0177.defaultModelId).toBe("gpt-6.2-sol");
		expect(catalog0177.options.map((option) => option.modelId)).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"]);

		// 2. 控制宿主启动：launch-specification.json 持久化 0.177.3 的 realpath
		const preparedControlHost = await prepareCodexNativeSessionControlHostLaunch({
			binary: "codex",
			arguments: [],
			workingDirectoryPath: fixture.root,
			environment: isolatedEnv,
			workspaceId: "isolated-workspace",
			conversationSessionId: "isolated-session",
			runtimeSessionIncarnationId: randomUUID(),
		});
		expect(preparedControlHost).not.toBeNull();
		if (!preparedControlHost) throw new Error("Expected prepared control host launch");
		preparedControlHostLaunches.push(preparedControlHost);
		const specificationPath = preparedControlHost.args.at(-1);
		if (!specificationPath) throw new Error("Expected launch specification path");
		const specification = JSON.parse(await readFile(specificationPath, "utf8")) as { codexBinary: string };
		expect(specification.codexBinary).toBe(daemon0177.binaryRealpath);

		// 3a. 一次性 RPC（受管 CODEX_HOME）：拉起 0.177.3 realpath
		const managedRpcResult = await withCodexAppServerRequestConnection(
			{
				workingDirectory: fixture.root,
				environment: isolatedEnv,
				codexConversationStorageHomeDirectoryPath: managedHome,
			},
			(connection) => connection.request("ping/version", {}),
		);
		expect(managedRpcResult).toEqual({ binaryPath: daemon0177.binaryRealpath, version: "0.177.3" });

		// 3b. 一次性 RPC（跨实例传输的临时非受管 stagingHome）：仍使用调用方规范环境解析到 0.177.3，不出现版本分裂
		const stagingHome = join(fixture.root, "staging-home");
		await mkdir(stagingHome, { recursive: true });
		const stagingRpcResult = await withCodexAppServerRequestConnection(
			{
				workingDirectory: stagingHome,
				environment: isolatedEnv,
				codexConversationStorageHomeDirectoryPath: stagingHome,
			},
			(connection) => connection.request("ping/version", {}),
		);
		expect(stagingRpcResult).toEqual({ binaryPath: daemon0177.binaryRealpath, version: "0.177.3" });

		// 3c. 一次性 RPC（迁移/回退版本门禁路径显式禁用切换）：保持调用方核验过的 PATH 二进制
		const pinnedMigrationRpcResult = (await withCodexAppServerRequestConnection(
			{
				workingDirectory: fixture.root,
				environment: isolatedEnv,
				codexConversationStorageHomeDirectoryPath: managedHome,
				resolvePreferredBinary: false,
			},
			(connection) => connection.request("ping/version", {}),
		)) as { binaryPath: string; version: string };
		expect(pinnedMigrationRpcResult.version).toBe("0.172.0");
		expect(await realpath(pinnedMigrationRpcResult.binaryPath)).toBe(standalone.binaryRealpath);

		// 4. Adapter 启动入口（带 workspaceId 覆盖 compaction hook 能力探测接线）：返回并探测 0.177.3 realpath
		vi.spyOn(reflectionStore, "isReflectionEnabled").mockReturnValue(true);
		const adapterLaunch = await prepareAgentLaunch({
			taskId: "task-codex-version-drift",
			workspaceId: "workspace-codex-version-drift",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: fixture.root,
			prompt: "hello",
			env: isolatedEnv,
			codexConversationStorageHomeDirectoryPath: managedHome,
		});
		expect(adapterLaunch.binary).toBe(daemon0177.binaryRealpath);
		expect(adapterLaunch.codexAutomaticCompactionPhaseHooksConfigured).toBe(true);
		expect(preparedControlHost.endpoint.compactionRecovery).toBeUndefined();
		expect((await readFile(schemaProbeLogPath, "utf8")).trim().split("\n")).toContain(daemon0177.binaryRealpath);

		// 5. 跨实例认领版本预检：与实际执行保持一致，报出 0.177.3 而非旧版 0.172.0
		expect(await readCodexCliVersionForPeerTaskClaimPreview()).toBe("codex-cli 0.177.3");

		// 6. 后台自动升级到 0.178.0 后，probeId 与预检缓存键变化使 60s 缓存自然失效
		await createCodexPackageRelease({
			packagesRoot: fixture.daemonRoot,
			releaseDirName: "0.178.0-daemon",
			version: "0.178.0",
			scriptBody: `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.178.0"
  exit 0
fi
if [ "$1" = "debug" ] && [ "$2" = "models" ]; then
  printf '%s\n' '{"models":[{"slug":"gpt-6.4-nova","display_name":"GPT-6.4-Nova","visibility":"list","priority":1}]}'
  exit 0
fi
exit 1
`,
		});
		const catalog0178 = await getTerminalAgentModelSelectionOptions("codex");
		expect(catalog0178.warning).toBeUndefined();
		expect(catalog0178.defaultModelId).toBe("gpt-6.4-nova");
		expect(catalog0178.options.map((option) => option.modelId)).toEqual(["gpt-6.4-nova"]);
		expect(await readCodexCliVersionForPeerTaskClaimPreview()).toBe("codex-cli 0.178.0");
	});
});
