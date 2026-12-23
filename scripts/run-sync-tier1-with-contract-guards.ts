import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSiblingNpmPath } from "../src/mainline-test-train/native-runtime-abi-guard";
import { DEVELOPMENT_REPORT_ENV } from "../test/output-mode/development-validation-reporter";
import { runInheritedValidationCommand } from "./run-resource-gated-command";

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

async function main(): Promise<void> {
	const args = parseTier1ContractGateArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(USAGE_TEXT);
		return;
	}

	const repoRoot = resolve(process.cwd());
	const npmExecutable = resolveSiblingNpmPath(process.execPath) || (process.platform === "win32" ? "npm.cmd" : "npm");
	const env = buildEnvWithNodeBin();
	// result.json 只属于下面的独立护栏。check:task 每一项单独采集，向交回执行器交付 affected.json。
	const affectedEnv = { ...env };
	delete affectedEnv[DEVELOPMENT_REPORT_ENV];

	const checkTaskResult = await runInheritedValidationCommand({
		command: npmExecutable,
		args: ["run", "check:task", "--", "--base", args.baseRef],
		cwd: repoRoot,
		env: affectedEnv,
	});
	if (checkTaskResult !== 0) {
		process.exitCode = checkTaskResult;
		return;
	}

	// 契约护栏仍须传递观察目录，由 canary 记录原始 Vitest 退出及信号。
	process.exitCode = await runInheritedValidationCommand({
		command: npmExecutable,
		args: ["run", "test:guarded", "--", "--project", "precommit-safe", ...args.guardFiles],
		cwd: repoRoot,
		env,
	});
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	void main().catch((error: unknown) => {
		process.stderr.write(
			`[sync:tier1-contract-gate] 失败：${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	});
}
