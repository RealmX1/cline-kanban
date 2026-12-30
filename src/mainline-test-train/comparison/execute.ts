import { execFileSync, spawn, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { preflightPackagedBrowserEnvironment } from "../../deployment/packaged-browser-acceptance-runner";
import { computeValidationRuntimeEnvironment } from "../../validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../../validation-cache/validation-cache-io";
import { isolatedRunnerForTrain, triageFailingTestFilesTwoOfTwo } from "../mainline-failure-triage-and-attribution";
import { defaultStageExecutor, runMainlineTestTrain } from "../mainline-test-train-runner";
import { terminateOwnDescendantProcessesSync } from "../terminate-own-descendant-processes";
import { materialize, verifySnapshot } from "./candidate";
import { type Assignment, type Observation, type Outcome, observation, sha256, toolsSchema } from "./protocol";

export function environment(root: string, browsers: string): NodeJS.ProcessEnv {
	return {
		HOME: root,
		TMPDIR: root,
		LANG: "en_US.UTF-8",
		PATH: [
			dirname(process.execPath),
			"/opt/homebrew/bin",
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
			"/usr/sbin",
			"/sbin",
		].join(":"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		HUSKY: "0",
		PLAYWRIGHT_BROWSERS_PATH: browsers,
		KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS: "1",
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(root, "ledger"),
	};
}

async function toolchain(repo: string) {
	const tool = (command: string, ...args: string[]) =>
		execFileSync(command, args, { encoding: "utf8", cwd: repo, timeout: 15000 }).trim();
	const lsof = spawnSync("lsof", ["-v"], { encoding: "utf8", timeout: 15000 });
	const root = computeValidationRuntimeEnvironment(repo);
	const web = computeValidationRuntimeEnvironment(repo, { dependencyScope: "web" });
	if (!root.installedRootDependencyMetadataSha256 || !web.installedWebDependencyMetadataSha256)
		throw new Error("缺少依赖元数据");
	const browser = await preflightPackagedBrowserEnvironment({ repoRootPath: repo, nodeBinaryPath: process.execPath });
	if (!browser.ok || !browser.browserVersion || browser.playwrightVersion === "unknown")
		throw new Error("浏览器不可用");
	return toolsSchema.parse({
		node: process.version,
		abi: process.versions.modules,
		npm: tool("npm", "--version"),
		git: tool("git", "--version"),
		python: tool("python3", "--version"),
		tmux: tool("tmux", "-V"),
		lsof: lsof.status === 0 ? /revision:\s*(\S+)/i.exec(lsof.stderr + lsof.stdout)?.[1] : undefined,
		playwright: browser.playwrightVersion,
		chromium: browser.browserVersion,
		root: root.environmentKeySha256,
		web: web.environmentKeySha256,
		executor: sha256(
			Buffer.concat(
				[
					"../mainline-test-train-runner.ts",
					"../packaged-targets.ts",
					"../packaged-integration.ts",
					"../integration-results.ts",
					"../../../test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts",
					"../../../test/utilities/host-test-resource-concurrency-gate.ts",
					"../../validation-cache/core-commit-validation-suite-catalog.ts",
					"../../deployment/packaged-browser-acceptance-runner.ts",
					"../../../scripts/compare-mainline-test-train.ts",
					"../mainline-failure-triage-and-attribution.ts",
					"protocol.ts",
					"candidate.ts",
					"execute.ts",
					"dispatch.ts",
				].map((path) => readFileSync(join(import.meta.dirname, path))),
			),
		),
	});
}

// 仅在独占的子进程运行，连失败复跑继承的 process.env 也来自白名单。
export async function execute(input: Assignment, seed: string, root: string): Promise<Outcome> {
	const started = Date.now();
	const { ticket } = input;
	const { candidate } = ticket;
	const evidence = join(dirname(root), "evidence", ticket.attempt);
	let repo: string;
	try {
		repo = materialize(seed, root, input);
	} catch {
		return "invalid";
	}
	for (const cwd of [repo, join(repo, "web-ui")]) {
		if (
			!lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory() ||
			lstatSync(join(cwd, "node_modules"), { throwIfNoEntry: false }) ||
			!["package.json", "package-lock.json"].every((path) =>
				lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isFile(),
			)
		)
			return "invalid";
		// 锁文件的 GitHub SSH 定位仍绑定原提交。仅安装期间改用匿名 HTTPS。
		const installed = await new Promise<boolean>((resolve) => {
			const install = spawn("npm", ["ci", "--no-audit", "--no-fund"], {
				cwd,
				stdio: "ignore",
				env: {
					...process.env,
					GIT_CONFIG_COUNT: "2",
					GIT_CONFIG_KEY_0: "url.https://github.com/.insteadOf",
					GIT_CONFIG_VALUE_0: "ssh://git@github.com/",
					GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf",
					GIT_CONFIG_VALUE_1: "git@github.com:",
					GIT_ALLOW_PROTOCOL: "https",
				},
			});
			let expired = false;
			const timer = setTimeout(() => {
				expired = true;
				terminateOwnDescendantProcessesSync();
			}, 10 * 60_000);
			install.once("error", () => {
				clearTimeout(timer);
				resolve(false);
			});
			install.once("close", (code) => {
				clearTimeout(timer);
				resolve(!expired && code === 0);
			});
		});
		if (!installed) return "environment_blocked";
	}
	try {
		verifySnapshot(repo, candidate);
	} catch {
		return "invalid";
	}
	const tools = await toolchain(repo).catch(() => null);
	if (!tools) return "environment_blocked";
	let rootProjects: readonly string[] = [];
	let policyViolation = false;
	let reruns: Observation["reruns"] = [];
	const result = await runMainlineTestTrain({
		repositoryPath: repo,
		targetCommitRef: candidate.commitSha,
		isolatedComparison: true,
		stageExecutor: async (input) => {
			const outcome = await defaultStageExecutor(input);
			if (input.stage === "root-tests") {
				rootProjects = outcome.completedRootProjects ?? [];
				policyViolation = outcome.policyViolation === true;
			}
			return outcome;
		},
		stateRootDirectory: join(root, "state"),
		receiptStoreRootDirectory: join(evidence, "receipts"),
		packagedBrowserAcceptanceReceiptStoreDir: join(evidence, "browser"),
		onLockAcquiredTargetResolved: (lock) => ({
			proceed:
				lock.targetCommitSha === candidate.commitSha &&
				lock.targetTreeOid === candidate.treeOid &&
				lock.rootEnvironmentKeySha256 === tools.root &&
				lock.webEnvironmentKeySha256 === tools.web,
		}),
		onFailureInsideLock: async ({ runRecord, isolatedWorktreePath }) => {
			const results = await triageFailingTestFilesTwoOfTwo({
				worktreePath: isolatedWorktreePath,
				failingTestFiles: runRecord.failingTestFiles,
				isolatedRunner: isolatedRunnerForTrain(runRecord),
			});
			reruns = results.map(({ testFile, isolatedFailureCount, hadInfraOrSignalFailure }) => ({
				testFile,
				isolatedFailureCount,
				hadInfraOrSignalFailure,
			}));
			return null;
		},
	});
	if (result.outcome === "environment_blocked") return result.outcome;
	if (
		(result.outcome !== "passed" && result.outcome !== "failed") ||
		!result.completeCoverage ||
		result.superseded ||
		result.interrupted ||
		result.runRecord.platformKey !== candidate.platform ||
		!result.isolatedWorktreePath
	)
		return "aborted";
	try {
		verifySnapshot(result.isolatedWorktreePath, candidate);
	} catch {
		return "invalid";
	}
	if (!isDeepStrictEqual(tools, await toolchain(repo))) return "invalid";
	const record = observation.safeParse({
		ticket,
		tools,
		runId: result.runRecord.runId,
		rootProjects,
		policyViolation,
		status: result.outcome,
		elapsedMs: Date.now() - started,
		stages: result.runRecord.stages.map(({ stage, status, exitCode, durationMs, failingTestFiles }) => ({
			stage,
			status,
			exitCode,
			durationMs,
			failingTestFiles,
		})),
		reruns,
	});
	if (!record.success) return "invalid";
	await writeJsonAtomically(join(evidence, "comparison.json"), record.data);
	return record.data;
}
