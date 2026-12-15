#!/usr/bin/env node
import { resolve } from "node:path";
import {
	type PackagedBrowserAcceptanceProducerKind,
	type PackagedBrowserAcceptanceSourceIdentity,
	packagedBrowserAcceptanceProducerKindSchema,
	packagedBrowserAcceptanceSourceIdentitySchema,
} from "../src/core/packaged-browser-acceptance-receipt-contract";
import { runOrReusePackagedBrowserAcceptance } from "../src/deployment/packaged-browser-acceptance-runner";

interface CliOptions {
	distDir: string;
	repoRoot: string;
	candidateRuntimeRoot: string | null;
	producerKind: PackagedBrowserAcceptanceProducerKind;
	producerRunId: string | null;
	machineId: string | null;
	receiptOut: string | null;
	receiptStoreDir: string | null;
	trustedReceipts: string[];
	allowReuse: boolean;
	allowHeadlessFallback: boolean;
	sourceCommitSha: string | null;
	sourceTreeOid: string | null;
	sourceContentManifestSha256: string | null;
}

function readRequiredFlagValue(argv: readonly string[], index: number, flagName: string): string {
	const value = argv[index + 1];
	if (!value || value.startsWith("-")) {
		throw new Error(`参数 ${flagName} 缺少有效值（不得缺失或以 '-' 开头）`);
	}
	return value;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
	const options: CliOptions = {
		distDir: "dist",
		repoRoot: process.cwd(),
		candidateRuntimeRoot: null,
		producerKind: "manual-cli",
		producerRunId: null,
		machineId: null,
		receiptOut: null,
		receiptStoreDir: null,
		trustedReceipts: [],
		allowReuse: true,
		allowHeadlessFallback: false,
		sourceCommitSha: null,
		sourceTreeOid: null,
		sourceContentManifestSha256: null,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dist-dir") {
			options.distDir = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--repo-root") {
			options.repoRoot = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--candidate-runtime-root") {
			options.candidateRuntimeRoot = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--producer") {
			options.producerKind = packagedBrowserAcceptanceProducerKindSchema.parse(readRequiredFlagValue(argv, i, arg));
			i++;
		} else if (arg === "--producer-run-id") {
			options.producerRunId = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--machine-id") {
			options.machineId = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--receipt-out") {
			options.receiptOut = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--receipt-store-dir") {
			options.receiptStoreDir = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--trusted-receipt") {
			options.trustedReceipts.push(readRequiredFlagValue(argv, i, arg));
			i++;
		} else if (arg === "--source-commit-sha") {
			options.sourceCommitSha = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--source-tree-oid") {
			options.sourceTreeOid = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--source-content-manifest-sha256") {
			options.sourceContentManifestSha256 = readRequiredFlagValue(argv, i, arg);
			i++;
		} else if (arg === "--no-reuse") {
			options.allowReuse = false;
		} else if (arg === "--allow-headless-protocol-fallback-when-layer-a-reused") {
			options.allowHeadlessFallback = true;
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(
				`${[
					"Usage: npm run verify:packaged-browser -- [options]",
					"  --dist-dir <path>                                        生产包 dist 目录（默认 dist）",
					"  --repo-root <path>                                       浏览器验收套件所在仓库根目录（默认 cwd）",
					"  --candidate-runtime-root <path>                          被测候选依赖根目录（默认同 --repo-root）",
					"  --producer <kind>                                        github-actions | mainline-test-train | remote-test-train | local-redeployment | manual-cli",
					"  --producer-run-id <id>                                   来源执行 ID",
					"  --machine-id <id>                                        执行设备标识（可选）",
					"  --receipt-out <path>                                     额外输出回执 JSON 路径",
					"  --receipt-store-dir <path>                               覆盖本机共享验收回执池目录",
					"  --trusted-receipt <path>                                 外部可信回执文件（可多次传入）",
					"  --no-reuse                                               禁用复用，强制实跑双层浏览器验收",
					"  --allow-headless-protocol-fallback-when-layer-a-reused   显式开启无浏览器节点协议冒烟兜底（仅当 Layer A 精确复用且无同产物浏览器失败时生效）",
				].join("\n")}\n`,
			);
			process.exit(0);
		} else {
			throw new Error(`未知参数：${arg}`);
		}
	}
	return options;
}

async function main() {
	const cli = parseCliArgs(process.argv.slice(2));
	let sourceIdentityOverride: PackagedBrowserAcceptanceSourceIdentity | undefined;
	if (cli.sourceCommitSha || cli.sourceTreeOid || cli.sourceContentManifestSha256) {
		sourceIdentityOverride = packagedBrowserAcceptanceSourceIdentitySchema.parse({
			commitSha: cli.sourceCommitSha,
			treeOid: cli.sourceTreeOid,
			contentManifestSha256: cli.sourceContentManifestSha256,
		});
	}

	const result = await runOrReusePackagedBrowserAcceptance({
		distributionDirectoryPath: resolve(cli.distDir),
		repoRootPath: resolve(cli.repoRoot),
		candidateRuntimeRootPath: cli.candidateRuntimeRoot ? resolve(cli.candidateRuntimeRoot) : undefined,
		producerKind: cli.producerKind,
		producerRunId: cli.producerRunId,
		machineId: cli.machineId,
		sourceIdentityOverride,
		trustedReceiptFilePaths: cli.trustedReceipts,
		receiptStoreDirectory: cli.receiptStoreDir ? resolve(cli.receiptStoreDir) : undefined,
		explicitReceiptOutputPath: cli.receiptOut,
		allowReuse: cli.allowReuse,
		allowHeadlessProtocolFallbackWhenLayerAReused: cli.allowHeadlessFallback,
	});

	process.stdout.write(
		`${JSON.stringify(
			{
				overallStatus: result.receipt.overallStatus,
				receiptId: result.receipt.receiptId,
				storeReceiptPath: result.storeReceiptPath,
				explicitOutputPath: result.explicitOutputPath,
				reusedLayerA: result.reusedLayerA,
				reusedLayerB: result.reusedLayerB,
				artifactIdentity: result.receipt.artifactIdentity,
				checks: result.receipt.checks,
				failureSummary: result.receipt.failureSummary,
			},
			null,
			2,
		)}\n`,
	);

	if (result.receipt.overallStatus !== "passed") {
		process.exitCode = result.receipt.overallStatus === "environment_blocked" ? 2 : 1;
	}
}

void main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exitCode = 1;
});
