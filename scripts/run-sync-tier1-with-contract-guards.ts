import { spawnSync } from "node:child_process";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSiblingNpmPath } from "../src/mainline-test-train/native-runtime-abi-guard";

export interface Tier1ContractGateArgs {
	help: boolean;
	baseRef: string;
	guardFiles: string[];
}

const USAGE_TEXT =
	"用法：node --import tsx scripts/run-sync-tier1-with-contract-guards.ts --base <refOrSha> --guard <testFile> [--guard <testFile> ...]\n";

function requireNextValue(argv: readonly string[], index: number, flagName: string): string {
	const next = argv[index + 1]?.trim();
	if (!next || next.startsWith("--")) {
		throw new Error(`参数 ${flagName} 缺少必填值`);
	}
	return next;
}

export function parseTier1ContractGateArgs(argv: readonly string[]): Tier1ContractGateArgs {
	let help = false;
	let baseRef = "";
	const guardFiles: string[] = [];

	for (let index = 0; index < argv.length; index++) {
		const token = argv[index];
		if (!token) continue;
		if (token === "--help" || token === "-h") {
			help = true;
		} else if (token === "--base") {
			baseRef = requireNextValue(argv, index, "--base");
			index += 1;
		} else if (token.startsWith("--base=")) {
			const val = token.slice("--base=".length).trim();
			if (!val) throw new Error("参数 --base 不能为空");
			baseRef = val;
		} else if (token === "--guard") {
			guardFiles.push(requireNextValue(argv, index, "--guard"));
			index += 1;
		} else if (token.startsWith("--guard=")) {
			const val = token.slice("--guard=".length).trim();
			if (!val) throw new Error("参数 --guard 不能为空");
			guardFiles.push(val);
		} else {
			throw new Error(`未知或不支持的参数：${token}（如需查看用法请传 --help）`);
		}
	}

	if (!help) {
		if (!baseRef) {
			throw new Error("缺少必填参数 --base <refOrSha>");
		}
		if (guardFiles.length === 0) {
			throw new Error("至少需要指定一个 --guard <testFile>");
		}
	}

	return {
		help,
		baseRef,
		guardFiles: [...new Set(guardFiles)],
	};
}

function buildEnvWithNodeBin(): NodeJS.ProcessEnv {
	const nodeBinDir = dirname(process.execPath);
	const currentPath = process.env.PATH;
	const nextPath = currentPath ? `${nodeBinDir}${delimiter}${currentPath}` : nodeBinDir;
	return {
		...process.env,
		PATH: nextPath,
	};
}

function main(): void {
	const args = parseTier1ContractGateArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(USAGE_TEXT);
		return;
	}

	const repoRoot = resolve(process.cwd());
	const npmExecutable = resolveSiblingNpmPath(process.execPath) || (process.platform === "win32" ? "npm.cmd" : "npm");
	const env = buildEnvWithNodeBin();

	const checkTaskResult = spawnSync(npmExecutable, ["run", "check:task", "--", "--base", args.baseRef], {
		cwd: repoRoot,
		env,
		stdio: "inherit",
	});
	if (checkTaskResult.error) {
		throw checkTaskResult.error;
	}
	if (checkTaskResult.status !== 0) {
		process.exit(checkTaskResult.status ?? 1);
	}

	const guardResult = spawnSync(
		npmExecutable,
		["run", "test:guarded", "--", "--project", "precommit-safe", ...args.guardFiles],
		{
			cwd: repoRoot,
			env,
			stdio: "inherit",
		},
	);
	if (guardResult.error) {
		throw guardResult.error;
	}
	process.exit(guardResult.status ?? 1);
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	try {
		main();
	} catch (error: unknown) {
		process.stderr.write(
			`[sync:tier1-contract-gate] 失败：${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exit(1);
	}
}
