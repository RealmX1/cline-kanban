import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";

export const MINIMUM_SUPPORTED_NODE_MAJOR = 22;

export interface NativeRuntimeAbiProbeResult {
	compatible: boolean;
	nodeVersion: string;
	nodeMajor: number | null;
	modulesAbi: string;
	executablePath: string;
	suggestedNodePath: string | null;
	suggestedNpmPath: string | null;
	failureReason: string | null;
}

export interface NativeRuntimeAbiProbeOptions {
	nodeVersion?: string;
	modulesAbi?: string;
	executablePath?: string;
	env?: NodeJS.ProcessEnv;
	probeBetterSqlite3?: () => void;
	discoverCandidateNodePaths?: () => readonly string[];
}

export function parseNodeMajorVersion(nodeVersion: string): number | null {
	const match = /^v?(\d+)(?:\.|$)/u.exec(nodeVersion.trim());
	if (!match?.[1]) return null;
	const parsed = Number.parseInt(match[1], 10);
	return Number.isFinite(parsed) ? parsed : null;
}

export function compareNodeVersionDirNamesDescending(left: string, right: string): number {
	const parseTuple = (name: string): [number, number, number] => {
		const match = /v?(\d+)\.(\d+)\.(\d+)/u.exec(name);
		if (!match) return [0, 0, 0];
		return [
			Number.parseInt(match[1] ?? "0", 10),
			Number.parseInt(match[2] ?? "0", 10),
			Number.parseInt(match[3] ?? "0", 10),
		];
	};
	const a = parseTuple(left);
	const b = parseTuple(right);
	for (let index = 0; index < 3; index++) {
		const diff = (b[index] ?? 0) - (a[index] ?? 0);
		if (diff !== 0) return diff;
	}
	return right.localeCompare(left);
}

export function probeBetterSqlite3InMemory(): void {
	let database: Database.Database | null = null;
	try {
		database = new Database(":memory:");
		database.exec("CREATE TABLE mainline_train_native_abi_probe (value INTEGER NOT NULL)");
		database.prepare("INSERT INTO mainline_train_native_abi_probe (value) VALUES (?)").run(1);
		const row = database.prepare("SELECT value FROM mainline_train_native_abi_probe").get() as
			| { value?: unknown }
			| undefined;
		if (row?.value !== 1) {
			throw new Error("better-sqlite3 内存实探读写校验失败");
		}
	} finally {
		try {
			database?.close();
		} catch {
			// 忽略关闭异常，保留原始探测异常
		}
	}
}

export function discoverPreferredNode22ExecutablePaths(env: NodeJS.ProcessEnv = process.env): string[] {
	const home = resolve(env.HOME?.trim() || homedir());
	const candidates: string[] = [];

	const piNodeDir = join(home, ".local", "share", "pi-node");
	if (existsSync(piNodeDir)) {
		try {
			const entries = readdirSync(piNodeDir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory() && /^node-v22\./u.test(entry.name))
				.map((entry) => entry.name)
				.sort(compareNodeVersionDirNamesDescending);
			for (const entryName of entries) {
				const nodePath = join(piNodeDir, entryName, "bin", "node");
				if (existsSync(nodePath)) candidates.push(nodePath);
			}
		} catch {
			// 忽略目录不可读
		}
	}

	const nvmVersionsDir = join(home, ".nvm", "versions", "node");
	if (existsSync(nvmVersionsDir)) {
		try {
			const entries = readdirSync(nvmVersionsDir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory() && /^v22\./u.test(entry.name))
				.map((entry) => entry.name)
				.sort(compareNodeVersionDirNamesDescending);
			for (const entryName of entries) {
				const nodePath = join(nvmVersionsDir, entryName, "bin", "node");
				if (existsSync(nodePath)) candidates.push(nodePath);
			}
		} catch {
			// 忽略目录不可读
		}
	}

	for (const wellKnownPath of ["/opt/homebrew/opt/node@22/bin/node", "/usr/local/opt/node@22/bin/node"]) {
		if (existsSync(wellKnownPath)) {
			candidates.push(wellKnownPath);
		}
	}

	return [...new Set(candidates)];
}

export function resolveSiblingNpmPath(nodeExecutablePath: string | null): string | null {
	if (!nodeExecutablePath) return null;
	const candidate = join(dirname(nodeExecutablePath), process.platform === "win32" ? "npm.cmd" : "npm");
	return existsSync(candidate) ? candidate : null;
}

/**
 * 实探外部指定的 Node 可执行文件（用于 --node-executable）：验证文件存在、版本 >=22 且可加载当前仓库 better-sqlite3。
 */
export function probeExternalNodeExecutableAbi(
	nodeExecutablePath: string,
	repositoryRootPath: string,
	env: NodeJS.ProcessEnv = process.env,
): NativeRuntimeAbiProbeResult {
	const resolvedExecutable = resolve(nodeExecutablePath);
	if (!existsSync(resolvedExecutable)) {
		return {
			compatible: false,
			nodeVersion: "unknown",
			nodeMajor: null,
			modulesAbi: "unknown",
			executablePath: resolvedExecutable,
			suggestedNodePath: discoverPreferredNode22ExecutablePaths(env)[0] ?? null,
			suggestedNpmPath: resolveSiblingNpmPath(discoverPreferredNode22ExecutablePaths(env)[0] ?? null),
			failureReason: `指定的 Node 可执行文件不存在：${resolvedExecutable}`,
		};
	}

	const probeScript = [
		'const Database = require("better-sqlite3");',
		'const db = new Database(":memory:");',
		'db.exec("CREATE TABLE p (v INTEGER NOT NULL)");',
		'db.prepare("INSERT INTO p (v) VALUES (?)").run(1);',
		'const row = db.prepare("SELECT v FROM p").get();',
		"db.close();",
		'if (row?.v !== 1) throw new Error("probe mismatch");',
		"process.stdout.write(JSON.stringify({ version: process.version, modules: process.versions.modules }));",
	].join(" ");

	const probe = spawnSync(resolvedExecutable, ["-e", probeScript], {
		cwd: resolve(repositoryRootPath),
		env,
		encoding: "utf8",
		timeout: 15_000,
	});
	if (probe.status !== 0) {
		const stderr = (probe.stderr || probe.stdout || probe.error?.message || "unknown error").trim();
		const fallback = discoverPreferredNode22ExecutablePaths(env)[0] ?? null;
		return {
			compatible: false,
			nodeVersion: "unknown",
			nodeMajor: null,
			modulesAbi: "unknown",
			executablePath: resolvedExecutable,
			suggestedNodePath: fallback,
			suggestedNpmPath: resolveSiblingNpmPath(fallback),
			failureReason: `指定解释器 ${resolvedExecutable} 原生 ABI 实探失败：${stderr}`,
		};
	}

	try {
		const parsed = JSON.parse(probe.stdout.trim()) as { version?: string; modules?: string };
		const version = parsed.version ?? "unknown";
		const major = parseNodeMajorVersion(version);
		const abi = parsed.modules ?? "unknown";
		if (major === null || major < MINIMUM_SUPPORTED_NODE_MAJOR) {
			const fallback = discoverPreferredNode22ExecutablePaths(env)[0] ?? null;
			return {
				compatible: false,
				nodeVersion: version,
				nodeMajor: major,
				modulesAbi: abi,
				executablePath: resolvedExecutable,
				suggestedNodePath: fallback,
				suggestedNpmPath: resolveSiblingNpmPath(fallback),
				failureReason: `指定解释器 ${resolvedExecutable} 版本 ${version} 低于下限 >=${MINIMUM_SUPPORTED_NODE_MAJOR}`,
			};
		}
		return {
			compatible: true,
			nodeVersion: version,
			nodeMajor: major,
			modulesAbi: abi,
			executablePath: resolvedExecutable,
			suggestedNodePath: null,
			suggestedNpmPath: resolveSiblingNpmPath(resolvedExecutable),
			failureReason: null,
		};
	} catch (error) {
		const fallback = discoverPreferredNode22ExecutablePaths(env)[0] ?? null;
		return {
			compatible: false,
			nodeVersion: "unknown",
			nodeMajor: null,
			modulesAbi: "unknown",
			executablePath: resolvedExecutable,
			suggestedNodePath: fallback,
			suggestedNpmPath: resolveSiblingNpmPath(fallback),
			failureReason: `无法解析指定解释器实探结果：${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * 实探当前 Node 版本下限（engines.node >= 22）与 better-sqlite3 原生扩展可用性。
 * 不硬编码 ABI 127，以 new Database(":memory:") 实探为准，避免 Node 24/22 错配写出分裂水位或错误验证计划。
 */
export function probeNativeRuntimeAbiCompatibility(
	options: NativeRuntimeAbiProbeOptions = {},
): NativeRuntimeAbiProbeResult {
	const env = options.env ?? process.env;
	const nodeVersion = options.nodeVersion ?? process.version;
	const nodeMajor = parseNodeMajorVersion(nodeVersion);
	const modulesAbi = options.modulesAbi ?? process.versions.modules ?? "unknown";
	const executablePath = options.executablePath ?? process.execPath;
	const discover = options.discoverCandidateNodePaths ?? (() => discoverPreferredNode22ExecutablePaths(env));

	const resolveSuggestions = (): { suggestedNodePath: string | null; suggestedNpmPath: string | null } => {
		const candidates = discover();
		const suggestedNodePath =
			candidates.find((candidate) => resolve(candidate) !== resolve(executablePath)) ?? candidates[0] ?? null;
		return {
			suggestedNodePath,
			suggestedNpmPath: resolveSiblingNpmPath(suggestedNodePath),
		};
	};

	if (nodeMajor === null || nodeMajor < MINIMUM_SUPPORTED_NODE_MAJOR) {
		const suggestions = resolveSuggestions();
		return {
			compatible: false,
			nodeVersion,
			nodeMajor,
			modulesAbi,
			executablePath,
			suggestedNodePath: suggestions.suggestedNodePath,
			suggestedNpmPath: suggestions.suggestedNpmPath,
			failureReason: `当前 Node 版本 ${nodeVersion} 低于仓库下限 >=${MINIMUM_SUPPORTED_NODE_MAJOR}（executable=${executablePath}）。`,
		};
	}

	const probe = options.probeBetterSqlite3 ?? probeBetterSqlite3InMemory;
	try {
		probe();
		return {
			compatible: true,
			nodeVersion,
			nodeMajor,
			modulesAbi,
			executablePath,
			suggestedNodePath: null,
			suggestedNpmPath: resolveSiblingNpmPath(executablePath),
			failureReason: null,
		};
	} catch (error) {
		const suggestions = resolveSuggestions();
		const detail = error instanceof Error ? error.message : String(error);
		return {
			compatible: false,
			nodeVersion,
			nodeMajor,
			modulesAbi,
			executablePath,
			suggestedNodePath: suggestions.suggestedNodePath,
			suggestedNpmPath: suggestions.suggestedNpmPath,
			failureReason: `better-sqlite3 原生运行时实探失败（${executablePath}, ${nodeVersion}, ABI ${modulesAbi}）：${detail}`,
		};
	}
}

export function formatNativeRuntimeAbiFailureMessage(
	commandLabel: string,
	result: NativeRuntimeAbiProbeResult,
): string {
	const lines = [
		`[${commandLabel}] 原生运行时 ABI 护栏拒绝继续执行：${result.failureReason ?? "unknown"}`,
		`当前解释器：${result.executablePath}（${result.nodeVersion}，NODE_MODULE_VERSION=${result.modulesAbi}）`,
	];
	if (result.suggestedNodePath) {
		const suggestedBinDir = dirname(result.suggestedNodePath);
		lines.push(`检测到可用候选 Node 22：${result.suggestedNodePath}`);
		lines.push(
			`请改用：PATH="${suggestedBinDir}:$PATH" 后重新执行（不要在共享 node_modules 的任务工作树中覆盖重编 better-sqlite3）。`,
		);
	} else {
		lines.push("请切换到与当前 node_modules 中 better-sqlite3 编译 ABI 一致的 Node >=22 环境后重试。");
	}
	return `${lines.join("\n")}\n`;
}
