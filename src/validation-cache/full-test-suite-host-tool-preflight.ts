import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export interface MissingFullTestSuiteHostTool {
	tool: "python3" | "tmux" | "chromium" | "node_modules" | "coordination";
	reason: string;
}

interface HostToolRequirement {
	tool: "python3" | "tmux";
	/** 目标源码包含该路径时才需要此工具，历史提交与精简夹具仓库不会被误拦。 */
	requiredWhenPathExists: readonly string[];
	argv: readonly string[];
	describeFailure: (detail: string) => string;
}

const HOST_TOOL_REQUIREMENTS: readonly HostToolRequirement[] = [
	{
		tool: "python3",
		requiredWhenPathExists: ["scripts", "agent-command-and-inline-script-usage-analysis"],
		argv: [
			"-B",
			"-c",
			"import sys; print(sys.executable, sys.version.split()[0]); sys.exit(sys.version_info < (3, 11))",
		],
		describeFailure: (detail) => `命令用量分析测试需要 PATH 中的 python3 为 3.11 及以上；${detail}`,
	},
	{
		tool: "tmux",
		requiredWhenPathExists: ["test", "utilities", "isolated-test-owned-tmux-server.ts"],
		argv: ["-V"],
		describeFailure: (detail) => `终端集成测试需要 PATH 中的 tmux；${detail}`,
	},
];

/**
 * 在耗时的全量测试前确认宿主工具齐备。缺工具是环境故障，不是提交的质量结论：
 * 调用方不得据此签发失败收据、归因或派修。
 * 探测使用隔离 HOME，与测试夹具一致，避免依赖用户目录的版本管理器 shim 在预检与实测中选中不同版本。
 */
export function findMissingFullTestSuiteHostTools(options: {
	repositoryPath: string;
	env?: NodeJS.ProcessEnv;
}): MissingFullTestSuiteHostTool[] {
	const env = { ...(options.env ?? process.env), HOME: tmpdir(), USERPROFILE: tmpdir() };
	const missing: MissingFullTestSuiteHostTool[] = [];
	for (const requirement of HOST_TOOL_REQUIREMENTS) {
		if (!existsSync(join(options.repositoryPath, ...requirement.requiredWhenPathExists))) continue;
		const probe = spawnSync(requirement.tool, [...requirement.argv], { encoding: "utf8", env, timeout: 15_000 });
		if (probe.status === 0) continue;
		const detail = probe.error
			? `无法执行：${probe.error.message}`
			: `当前为 ${(probe.stdout || probe.stderr).trim().slice(0, 200) || `退出码 ${probe.status}`}`;
		missing.push({ tool: requirement.tool, reason: requirement.describeFailure(detail) });
	}
	return missing;
}

/** 周期观察不能让外部工具的超时阻塞 runtime 事件循环。 */
export async function probeMissingHostTools(repositoryPath: string) {
	const env = { ...process.env, HOME: tmpdir(), USERPROFILE: tmpdir() };
	const missing = await Promise.all(
		HOST_TOOL_REQUIREMENTS.map(async (requirement) => {
			if (!existsSync(join(repositoryPath, ...requirement.requiredWhenPathExists))) return null;
			try {
				await promisify(execFile)(requirement.tool, requirement.argv, { env, timeout: 5000 });
				return null;
			} catch {
				return requirement.tool;
			}
		}),
	);
	return missing.filter((tool) => tool !== null);
}

export interface LockedPackage {
	os?: string[];
	cpu?: string[];
	hasInstallScript?: boolean;
	inBundle?: boolean;
	integrity?: string;
	name?: string;
	version?: string;
	resolved?: string;
	optional?: boolean;
	devOptional?: boolean;
	link?: boolean;
}

export function readLockedPackages(lockfilePath: string): Record<string, LockedPackage> | null {
	try {
		const { packages } = JSON.parse(readFileSync(lockfilePath, "utf8")) as { packages?: unknown };
		return packages && typeof packages === "object" ? (packages as Record<string, LockedPackage>) : null;
	} catch {
		return null;
	}
}

/**
 * 列车工作树软链主仓的 node_modules，而主仓依赖不随 main 快进更新。已装依赖与目标提交的锁文件不一致时，
 * 任何阶段的红绿都不是该提交的质量结论，须在开跑前按环境故障拦下。
 * 只比对 npm 的安装元数据与包目录是否存在，认不出「元数据已更新、包内容仍是旧版」的假安装。
 */
export function findInstalledDependencyLockfileMismatches(
	repositoryPath: string,
	onMismatch?: (directory: string, packagePath: string) => void,
): MissingFullTestSuiteHostTool[] {
	const found: MissingFullTestSuiteHostTool[] = [];
	for (const project of [
		{ directory: "", installCommand: "npm install" },
		{ directory: "web-ui", installCommand: "npm --prefix web-ui install" },
	]) {
		const projectPath = join(repositoryPath, project.directory);
		const locked = readLockedPackages(join(projectPath, "package-lock.json"));
		if (!locked) continue;
		// 安装元数据缺失或损坏说明没装完，按全部未安装处理。
		const installed = readLockedPackages(join(projectPath, "node_modules", ".package-lock.json")) ?? {};
		const mismatches: string[] = [];
		const directoriesToMoveAway: string[] = [];
		for (const [packagePath, expected] of Object.entries(locked)) {
			if (!packagePath.includes("node_modules/") || expected.link) continue;
			const directoryExists = existsSync(join(projectPath, packagePath));
			const recorded = installed[packagePath];
			// 其他平台的可选依赖本来就不会安装；已有安装记录却没有目录的仍算缺失。
			if (!recorded && !directoryExists && (expected.optional || expected.devOptional)) continue;
			const actual = directoryExists ? recorded : undefined;
			if (actual && actual.version === expected.version && actual.resolved === expected.resolved) continue;
			onMismatch?.(project.directory, packagePath);
			const sameVersion = actual !== undefined && actual.version === expected.version;
			// git 依赖换提交时版本号常常不变，改用来源地址里的提交说明差异。
			const describe = (entry: LockedPackage) =>
				(sameVersion ? (entry.resolved?.split("#")[1]?.slice(0, 8) ?? entry.resolved) : entry.version) ?? "未知";
			const displayPath = join(project.directory, packagePath);
			const actualState = actual ? `已装 ${describe(actual)}` : directoryExists ? "无安装记录" : "未安装";
			mismatches.push(`${displayPath}（${actualState}，需要 ${describe(expected)}）`);
			if (directoryExists && (sameVersion || expected.resolved?.startsWith("git"))) {
				directoriesToMoveAway.push(displayPath);
			}
		}
		// 锁文件已删除的包若仍留在主仓，漏删的引用会照样通过，残留的嵌套旧版也会被优先加载。
		for (const packagePath of Object.keys(installed)) {
			if (!locked[packagePath] && existsSync(join(projectPath, packagePath))) {
				onMismatch?.(project.directory, packagePath);
				mismatches.push(`${join(project.directory, packagePath)}（锁文件已无此包）`);
			}
		}
		if (mismatches.length === 0) continue;
		const listed = mismatches.slice(0, 5).join("、") + (mismatches.length > 5 ? ` 等 ${mismatches.length} 个` : "");
		// 须移走的目录必须列全：漏掉一个，安装后元数据会显示已更新，包内容却仍是旧版，预检再也拦不住。
		const moveAway =
			directoriesToMoveAway.length > 0
				? `先移走 ${directoriesToMoveAway.join("、")} 及对应的 .bin 入口（否则 npm 可能只更新安装元数据、不换包内容），再`
				: "";
		found.push({
			tool: "node_modules",
			reason: `主仓已安装的依赖与目标提交的锁文件不一致：${listed}。主仓检出的锁文件与目标提交相同时，在主仓${moveAway}运行 ${project.installCommand}；不同则须先让主仓检出跟上目标提交`,
		});
	}
	return found;
}
