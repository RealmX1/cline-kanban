import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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

export function discoverPreferredNodeExecutablePaths(env: NodeJS.ProcessEnv = process.env): string[] {
	const home = resolve(env.HOME?.trim() || homedir());
	const candidates: string[] = [];

	const roots = [
		join(home, ".local", "share", "kanban-local-service", "toolchains"),
		join(home, ".local", "share", "pi-node"),
		join(home, ".nvm", "versions", "node"),
	];
	for (const directory of roots) {
		try {
			const entries = readdirSync(directory, { withFileTypes: true })
				.filter((entry) => entry.isDirectory() && /^(?:node-)?v(?:22|24|26)\./u.test(entry.name))
				.map((entry) => entry.name)
				.sort(compareNodeVersionDirNamesDescending);
			for (const entry of entries) {
				const path = join(directory, entry, "bin", "node");
				if (existsSync(path)) candidates.push(path);
			}
		} catch {
			// 未安装或目录不可读时继续探测其他安装。
		}
	}
	for (const version of ["26", "24", "22"]) {
		for (const prefix of ["/opt/homebrew/opt", "/usr/local/opt"]) {
			const path = join(prefix, `node@${version}`, "bin", "node");
			if (existsSync(path)) candidates.push(path);
		}
	}
	return candidates.sort((a, b) => candidateMajor(b) - candidateMajor(a));
}

function candidateMajor(path: string) {
	const folder = basename(dirname(dirname(path)));
	return Number(/^(?:node-v|v|node@)(\d+)/u.exec(folder)?.[1] ?? 0);
}

function differentExecutable(path: string, candidates: readonly string[]) {
	const canonical = (file: string) => {
		try {
			return realpathSync(file);
		} catch {
			return resolve(file);
		}
	};
	const current = canonical(path);
	return candidates.find((candidate) => canonical(candidate) !== current) ?? null;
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
	const suggest = () => differentExecutable(resolvedExecutable, discoverPreferredNodeExecutablePaths(env));
	if (!existsSync(resolvedExecutable)) {
		const fallback = suggest();
		return {
			compatible: false,
			nodeVersion: "unknown",
			nodeMajor: null,
			modulesAbi: "unknown",
			executablePath: resolvedExecutable,
			suggestedNodePath: fallback,
			suggestedNpmPath: resolveSiblingNpmPath(fallback),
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
		const fallback = suggest();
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
			const fallback = suggest();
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
		const fallback = suggest();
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
	const discover = options.discoverCandidateNodePaths ?? (() => discoverPreferredNodeExecutablePaths(env));

	const resolveSuggestions = (): { suggestedNodePath: string | null; suggestedNpmPath: string | null } => {
		const suggestedNodePath = differentExecutable(executablePath, discover());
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
		lines.push(`本机其他候选 Node 路径（须核实 ABI）：${result.suggestedNodePath}`);
		lines.push(
			`请先确认原生模块可用，再设置 PATH="${suggestedBinDir}:$PATH" 后重新执行（不要在共享 node_modules 的任务工作树中覆盖重编 better-sqlite3）。`,
		);
	} else {
		lines.push("请切换到与当前 node_modules 中 better-sqlite3 编译 ABI 一致的 Node >=22 环境后重试。");
	}
	return `${lines.join("\n")}\n`;
}
