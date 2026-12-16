import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface MissingFullTestSuiteHostTool {
	tool: "python3" | "tmux";
	reason: string;
}

interface HostToolRequirement {
	tool: MissingFullTestSuiteHostTool["tool"];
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
