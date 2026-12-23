import { createRequire } from "node:module";
import { runInheritedValidationCommand } from "../../scripts/run-resource-gated-command";
import {
	DEVELOPMENT_REPORT_ENV,
	recordValidationInterruption,
	unavailableValidationTool,
} from "./development-validation-reporter.js";
import { resolveTestOutputMode } from "./test-output-mode.js";

// Biome 的 JS 包装器把被信号终止的子进程 status=null 当作成功。直接启动包内本机程序，保留原始信号。
function resolveInstalledBiome() {
	const local = createRequire(import.meta.url);
	if (process.env.BIOME_BINARY) return local.resolve(process.env.BIOME_BINARY);
	const biomes = createRequire(local.resolve("@biomejs/biome/bin/biome"));
	const musl =
		process.platform === "linux" &&
		!(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
	const binary = process.platform === "win32" ? "biome.exe" : "biome";
	return biomes.resolve(`@biomejs/cli-${process.platform}-${process.arch}${musl ? "-musl" : ""}/${binary}`);
}

async function main() {
	const rawTargets = process.argv.slice(2);
	const lint = rawTargets[0] === "--lint";
	const explicitTargets = rawTargets[0] === "--" ? rawTargets.slice(1) : rawTargets;
	const compactArgs =
		resolveTestOutputMode(process.env) === "compact" ? ["--diagnostic-level=error", "--max-diagnostics=none"] : [];
	const args = lint
		? ["lint", ...rawTargets.slice(1)]
		: explicitTargets.length > 0
			? ["check", "--no-errors-on-unmatched", ...compactArgs, "--", ...explicitTargets]
			: ["check", ".", ...compactArgs];
	const env: NodeJS.ProcessEnv = {
		...process.env,
		JS_RUNTIME_NAME: process.release.name,
		JS_RUNTIME_VERSION: process.version,
	};
	const packageManager = env.npm_config_user_agent?.split(" ")[0];
	if (packageManager) env.NODE_PACKAGE_MANAGER = packageManager;
	let command: string;
	try {
		command = resolveInstalledBiome();
	} catch (error) {
		const unavailable =
			unavailableValidationTool(error) ||
			(error instanceof Error && "code" in error && error.code === "MODULE_NOT_FOUND");
		recordValidationInterruption(env[DEVELOPMENT_REPORT_ENV] ?? env.CLINE_HANDBACK_OBSERVATION, {
			exitCode: 1,
			toolUnavailable: unavailable,
		});
		throw error;
	}
	return runInheritedValidationCommand({ command, args, cwd: process.cwd(), env });
}

void main().then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		process.stderr.write(`Biome 启动失败：${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	},
);
