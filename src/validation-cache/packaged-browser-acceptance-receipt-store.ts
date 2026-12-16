import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	evaluatePackagedBrowserAcceptanceReceiptReuse,
	evaluatePreBuildTrainReuseBySourceTree,
	type PackagedBrowserAcceptanceArtifactIdentity,
	type PackagedBrowserAcceptanceReceipt,
	type PackagedBrowserAcceptanceReceiptCandidate,
	type PackagedBrowserAcceptanceReuseEvaluation,
	type PackagedBrowserAcceptanceSourceIdentity,
	verifyPackagedBrowserAcceptanceReceiptIntegrity,
} from "../core/packaged-browser-acceptance-receipt-contract";
import { fingerprintLocalDeploymentDistribution } from "../deployment/local-deployment-distribution-manifest";
import { captureCleanCandidateTreeSnapshot } from "./shared-validation-receipt-store";
import { writeJsonAtomically } from "./validation-cache-io";

export const PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_STORE_DIR_ENV_VAR =
	"KANBAN_PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_STORE_DIR";

const SPEC_FINGERPRINT_RELATIVE_PATHS = [
	"web-ui/tests/initial-board-snapshot-recovery.spec.ts",
	"web-ui/tests/packaged-runtime-live-smoke.spec.ts",
	"web-ui/playwright.packaged.config.ts",
	"web-ui/scripts/serve-packaged-web-ui.mjs",
] as const;

export function resolvePackagedBrowserAcceptanceReceiptStoreDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env[PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_STORE_DIR_ENV_VAR]?.trim();
	if (override) return resolve(override);
	const home = env.HOME?.trim() || homedir();
	return join(home, ".cline", "kanban-test-ephemeral", "packaged-browser-acceptance-receipts");
}

export async function fingerprintPackagedDistributionForBrowserAcceptance(
	distributionDirectoryPath: string,
	appVersionFallback = "0.0.0-unknown",
): Promise<PackagedBrowserAcceptanceArtifactIdentity & { distributionDirectoryPath: string }> {
	const measured = await fingerprintLocalDeploymentDistribution(distributionDirectoryPath);
	const cliEntry = measured.files.find((file) => file.relativeFilePath === "cli.js");
	if (!cliEntry) {
		throw new Error(`候选生产包缺少入口文件 cli.js：${measured.distributionDirectoryPath}`);
	}
	const runtimeDistFiles = measured.files.filter((file) => !file.relativeFilePath.endsWith(".map"));
	const webUiRuntimeFiles = runtimeDistFiles.filter((file) => file.relativeFilePath.startsWith("web-ui/"));
	if (!webUiRuntimeFiles.some((file) => file.relativeFilePath === "web-ui/index.html")) {
		throw new Error(`候选生产包缺少前端首页 web-ui/index.html：${measured.distributionDirectoryPath}`);
	}
	const runtimeDistributionSha256 = createHash("sha256").update(JSON.stringify(runtimeDistFiles)).digest("hex");
	const webUiRuntimeAssetsSha256 = createHash("sha256").update(JSON.stringify(webUiRuntimeFiles)).digest("hex");

	return {
		distributionDirectoryPath: measured.distributionDirectoryPath,
		distributionSha256: measured.candidateDistributionSha256,
		runtimeDistributionSha256,
		webUiRuntimeAssetsSha256,
		cliEntrypointSha256: cliEntry.sha256,
		appVersion: appVersionFallback,
	};
}

export async function computePackagedBrowserSpecFingerprintSha256(repoRootPath: string): Promise<string> {
	const entries: Array<{ relativePath: string; sha256: string }> = [];
	for (const relativePath of SPEC_FINGERPRINT_RELATIVE_PATHS) {
		const absolutePath = join(repoRootPath, relativePath);
		const content = await readFile(absolutePath);
		entries.push({
			relativePath,
			sha256: createHash("sha256").update(content).digest("hex"),
		});
	}
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function resolveCleanGitSourceIdentity(
	repoRootPath: string,
	env: NodeJS.ProcessEnv = process.env,
): PackagedBrowserAcceptanceSourceIdentity | null {
	try {
		return captureCleanCandidateTreeSnapshot(repoRootPath, "HEAD", env);
	} catch {
		return null;
	}
}

export async function readAppVersionFromRepoOrDistribution(repoRootPath: string | null): Promise<string> {
	if (repoRootPath) {
		const pkgPath = join(repoRootPath, "package.json");
		if (existsSync(pkgPath)) {
			try {
				const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as { version?: unknown };
				if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
					return parsed.version.trim();
				}
			} catch {
				// fall through
			}
		}
	}
	return "0.0.0-unknown";
}

export async function writePackagedBrowserAcceptanceReceipt(input: {
	receipt: PackagedBrowserAcceptanceReceipt;
	storeDirectory?: string;
	explicitOutputPath?: string | null;
	env?: NodeJS.ProcessEnv;
}): Promise<{ storeReceiptPath: string; explicitOutputPath: string | null }> {
	const check = verifyPackagedBrowserAcceptanceReceiptIntegrity(input.receipt);
	if (!check.ok) {
		throw new Error(`拒绝写入不合法的生产包浏览器验收回执：${check.reason}`);
	}
	const storeDir = input.storeDirectory ?? resolvePackagedBrowserAcceptanceReceiptStoreDir(input.env);
	const bucketDir = join(storeDir, input.receipt.artifactIdentity.webUiRuntimeAssetsSha256);
	const storeReceiptPath = join(bucketDir, `${input.receipt.receiptId}.json`);
	await writeJsonAtomically(storeReceiptPath, input.receipt);

	let writtenExplicitPath: string | null = null;
	if (input.explicitOutputPath) {
		writtenExplicitPath = resolve(input.explicitOutputPath);
		await writeJsonAtomically(writtenExplicitPath, input.receipt);
	}
	return { storeReceiptPath, explicitOutputPath: writtenExplicitPath };
}

async function readReceiptCandidatesFromPaths(
	paths: Iterable<string>,
): Promise<Array<{ raw: unknown; receiptPath: string }>> {
	const rawCandidates: Array<{ raw: unknown; receiptPath: string }> = [];
	for (const receiptPath of paths) {
		try {
			const rawText = await readFile(receiptPath, "utf8");
			rawCandidates.push({ raw: JSON.parse(rawText) as unknown, receiptPath });
		} catch {
			rawCandidates.push({ raw: null, receiptPath });
		}
	}
	return rawCandidates;
}

export async function discoverAndEvaluatePackagedBrowserAcceptanceReuse(input: {
	artifactIdentity: PackagedBrowserAcceptanceArtifactIdentity;
	sourceIdentity: PackagedBrowserAcceptanceSourceIdentity | null;
	expectedSpecFingerprintSha256: string;
	targetRuntimePlatform?: {
		osPlatform: string;
		cpuArch: string;
		nodeModulesAbi: string;
	};
	additionalReceiptFilePaths?: readonly string[];
	storeDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<PackagedBrowserAcceptanceReuseEvaluation> {
	const storeDir = input.storeDirectory ?? resolvePackagedBrowserAcceptanceReceiptStoreDir(input.env);
	const bucketDir = join(storeDir, input.artifactIdentity.webUiRuntimeAssetsSha256);
	const candidatePaths = new Set<string>();

	if (existsSync(bucketDir)) {
		const entries = await readdir(bucketDir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith(".json")) {
				candidatePaths.add(join(bucketDir, entry.name));
			}
		}
	}

	for (const extraPath of input.additionalReceiptFilePaths ?? []) {
		candidatePaths.add(resolve(extraPath));
	}

	const rawCandidates = await readReceiptCandidatesFromPaths(candidatePaths);

	return evaluatePackagedBrowserAcceptanceReceiptReuse({
		rawCandidates,
		target: {
			sourceIdentity: input.sourceIdentity,
			artifactIdentity: input.artifactIdentity,
			targetRuntimePlatform: input.targetRuntimePlatform ?? {
				osPlatform: process.platform,
				cpuArch: process.arch,
				nodeModulesAbi: process.versions.modules,
			},
			expectedSpecFingerprintSha256: input.expectedSpecFingerprintSha256,
		},
	});
}

export async function discoverPreBuildReusableTrainReceiptBySourceTree(input: {
	sourceIdentity: PackagedBrowserAcceptanceSourceIdentity;
	expectedSpecFingerprintSha256: string;
	targetRuntimePlatform?: {
		osPlatform: string;
		cpuArch: string;
		nodeModulesAbi: string;
	};
	storeDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<PackagedBrowserAcceptanceReceiptCandidate | null> {
	const storeDir = input.storeDirectory ?? resolvePackagedBrowserAcceptanceReceiptStoreDir(input.env);
	if (!existsSync(storeDir)) return null;

	const candidatePaths: string[] = [];
	const buckets = await readdir(storeDir, { withFileTypes: true });
	for (const bucket of buckets) {
		if (!bucket.isDirectory()) continue;
		const bucketDir = join(storeDir, bucket.name);
		const entries = await readdir(bucketDir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith(".json")) {
				candidatePaths.push(join(bucketDir, entry.name));
			}
		}
	}
	if (candidatePaths.length === 0) return null;

	const rawCandidates = await readReceiptCandidatesFromPaths(candidatePaths);
	return evaluatePreBuildTrainReuseBySourceTree({
		rawCandidates,
		sourceIdentity: input.sourceIdentity,
		expectedSpecFingerprintSha256: input.expectedSpecFingerprintSha256,
		targetRuntimePlatform: input.targetRuntimePlatform ?? {
			osPlatform: process.platform,
			cpuArch: process.arch,
			nodeModulesAbi: process.versions.modules,
		},
	});
}
