import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const preparationScript = resolve(
	".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs",
);
const nodeBinarySha256 = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");

function digest(contents: string | Buffer): string {
	return createHash("sha256").update(contents).digest("hex");
}

function pythonJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${pythonJson(key)}: ${pythonJson((value as Record<string, unknown>)[key])}`)
			.join(", ")}}`;
	const serialized = JSON.stringify(value);
	if (serialized === undefined) throw new Error("Python 兼容 JSON 不支持 undefined");
	return serialized.replace(
		/[\u007f-\uffff]/g,
		(character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function writeJson(path: string, value: unknown) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

type ReuseReport = {
	status: string;
	availableSourceValidationChecks: Array<{ status: string; sourceFormat: string }>;
	sourceValidationCheckResults: Array<{ decision: string }>;
	evidenceDiscoveryIssues: Array<{ reason: string }>;
	evidenceVerificationStatistics: { hashedFiles: number; evidenceBytesHashed: number; uniqueEvidenceBytes: number };
	consumedEvidenceSnapshots: Array<{ snapshotPath: string; sha256: string }>;
	inputFingerprintSha256: string;
};

function createValidationFixture(repositoryDirectoryName = "candidate-source") {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(() => fixture.cleanup());
	const repository = fixture.createNonBareRepository({ repositoryDirectoryName });
	const sourceCheckoutPath = repository.repositoryPath;
	writeFileSync(join(sourceCheckoutPath, "candidate-source.txt"), "已固定候选\n");
	const commit = repository.commitAllRepositoryFilesAtDate({
		message: "固定隔离候选",
		authorAndCommitterIsoDate: "2026-11-04T00:00:00Z",
	});
	const [commonDir, tree] = repository
		.runGit(["rev-parse", "--git-common-dir", "HEAD^{tree}"])
		.stdout.trimEnd()
		.split("\n");
	if (!commonDir || !tree) throw new Error("缺少 Git 公共目录或候选树");
	const gitCommonDirectory = resolve(sourceCheckoutPath, commonDir);
	const runtimeHomeDirectoryPath = join(fixture.fixtureRootDirectoryPath, "isolated-runtime-home");
	const output = join(fixture.fixtureRootDirectoryPath, "deployment-source-validation");
	const planPath = join(fixture.fixtureRootDirectoryPath, "frozen-validation-plan.json");
	const sourceValidationEvidenceFilePaths = new Set<string>();
	const executedSourceValidationCounterPath = join(fixture.fixtureRootDirectoryPath, "executed-check-counter.txt");
	const command = {
		name: "仅缺失时执行的源码检查",
		argv: [
			process.execPath,
			"-e",
			"require('node:fs').appendFileSync(process.argv[1], '检查\\n')",
			executedSourceValidationCounterPath,
		],
		coverage: ["候选源码检查"],
	};
	writeJson(planPath, { schemaVersion: 1, commands: [command] });
	function childProcessEnvironment() {
		return fixture.createIsolatedChildProcessEnvironment(
			{ RVF_USER_LOCAL_DATA_ROOT: join(fixture.isolatedHomeDirectoryPath, ".rvf/user-local-data") },
			{ independentPtyHostLaunchIsExcluded: true },
		);
	}
	function pythonRuntimeIdentity(environment: NodeJS.ProcessEnv) {
		const result = spawnSync(
			"python3",
			[
				"-c",
				"import json,pathlib,platform,sys;print(json.dumps({'pythonExecutable':str(pathlib.Path(sys.executable).resolve()),'pythonVersion':sys.version,'platform':platform.platform()}))",
			],
			{ env: environment, encoding: "utf8" },
		);
		expect(result.status).toBe(0);
		return JSON.parse(result.stdout) as { pythonExecutable: string; pythonVersion: string; platform: string };
	}
	function currentEnvironmentIdentity({ excludeDeploymentSupervisionVariablesForExplicitBundle = false } = {}) {
		const environment = Object.fromEntries(
			Object.entries(childProcessEnvironment()).filter(
				([key]) =>
					!key.startsWith("GIT_") &&
					!key.startsWith("BASE_BRANCH_SYNC_") &&
					!key.startsWith("RVF_INDEPENDENT_") &&
					![
						"_",
						"SHLVL",
						"PWD",
						"OLDPWD",
						"__PYVENV_LAUNCHER__",
						"KANBAN_TEST_RESOURCE_PRIORITY",
						"KANBAN_SHARED_VALIDATION_RECEIPTS",
					].includes(key) &&
					(!excludeDeploymentSupervisionVariablesForExplicitBundle ||
						![
							"KANBAN_OWNED_COMMAND_EXECUTION_NONCE",
							"KANBAN_COMMAND_EXECUTION_ID",
							"KANBAN_COMMAND_EXECUTION_REVOCATION_FILE",
							"KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY",
							"KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY",
						].includes(key)),
			),
		);
		environment.PATH = `${dirname(process.execPath)}:${environment.PATH || ""}`;
		return {
			nodeExecutable: realpathSync(process.execPath),
			nodeVersion: process.versions.node,
			nodeModulesAbi: process.versions.modules,
			platform: process.platform,
			architecture: process.arch,
			lockfiles: {},
			installedDependencyMetadata: {},
			environment,
		};
	}
	function run(
		options: {
			script?: string;
			inspectOnly?: boolean;
			requireOriginal?: boolean;
			isolateTestPtyLifetime?: boolean;
			observeRecovery?: boolean;
			plan?: boolean;
			commit?: string;
			environment?: Record<string, string>;
			evidenceFilePaths?: readonly string[];
			checkoutPath?: string;
			outputDirectory?: string;
		} = {},
	) {
		const arguments_ = [
			options.script ?? preparationScript,
			"--source-checkout-path",
			options.checkoutPath ?? sourceCheckoutPath,
			"--candidate-source-commit",
			options.commit ?? commit,
			"--runtime-home-directory",
			runtimeHomeDirectoryPath,
			"--output-directory",
			options.outputDirectory ?? output,
			...(options.plan === false ? [] : ["--validation-plan", planPath]),
			...(options.inspectOnly ? ["--inspect-only"] : []),
			...(options.requireOriginal ? ["--require-original-evidence"] : []),
			...(options.isolateTestPtyLifetime ? ["--isolate-test-pty-lifetime"] : []),
			...(options.observeRecovery ? ["--observe-recovery-evidence"] : []),
			...[...(options.evidenceFilePaths ?? sourceValidationEvidenceFilePaths)].flatMap((path) => [
				"--source-validation-evidence-file-path",
				path,
			]),
		];
		const result = spawnSync(process.execPath, arguments_, {
			env: { ...childProcessEnvironment(), ...options.environment },
			encoding: "utf8",
			timeout: 15_000,
		});
		return {
			...result,
			summary: JSON.parse(result.stdout) as {
				ok: boolean;
				status: string;
				reason?: string;
				evidenceSha256?: string;
				sourceValidationDiscoveryCompleted?: boolean;
				reusedSourceValidationCheckCount: number;
				executedMissingSourceValidationCheckCount: number;
			},
			report: () =>
				JSON.parse(
					readFileSync(
						join(options.outputDirectory ?? output, "source-validation-evidence-reuse-report.json"),
						"utf8",
					),
				) as ReuseReport,
		};
	}
	function addStandardRecord(
		options: {
			failed?: boolean;
			unstableSourceDuringCommand?: boolean;
			interruptedExitCode?: 130 | -2;
			nodeVersion?: string;
			wrongRepository?: boolean;
			wrongContentManifest?: boolean;
			wrongEnvironment?: boolean;
			missingEnvironment?: boolean;
			operationName?: string;
			startedAt?: string;
			concludedAt?: string;
			command?: typeof command;
			extraEnvironment?: Record<string, string>;
		} = {},
	) {
		const validationCommand = options.command ?? command;
		const operationDirectory = join(
			gitCommonDirectory,
			"base-branch-sync/durable-operations",
			options.operationName ?? "isolated-handback",
		);
		const recordDirectory = join(
			operationDirectory,
			"commands",
			options.interruptedExitCode !== undefined
				? "interrupted-check"
				: options.failed
					? "failed-check"
					: "passed-check",
		);
		mkdirSync(recordDirectory, { recursive: true });
		const stdoutPath = join(recordDirectory, "stdout");
		const stderrPath = join(recordDirectory, "stderr");
		writeFileSync(stdoutPath, "隔离检查原件\n");
		writeFileSync(stderrPath, "");
		const recordPath = join(recordDirectory, "current-tree-validation.json");
		const scriptSha256 = Object.fromEntries(
			validationCommand.argv
				.slice(1)
				.filter((argument) => /\.(?:py|sh|bash|js|mjs|cjs)$/u.test(argument))
				.map((scriptPath) => [scriptPath, digest(readFileSync(scriptPath))]),
		);
		const commandFingerprint = digest(
			pythonJson({
				argv: validationCommand.argv,
				executable: process.execPath,
				executableSha256: nodeBinarySha256,
				scriptSha256,
			}),
		);
		const identity = {
			taskId: "isolated-producer-task",
			sessionId: "isolated-native-session",
			gitCommonDirectory: options.wrongRepository
				? join(gitCommonDirectory, "unrelated-repository")
				: gitCommonDirectory,
			worktree: sourceCheckoutPath,
		};
		const pathBytes = Buffer.from("candidate-source.txt");
		const contentBytes = readFileSync(join(sourceCheckoutPath, "candidate-source.txt"));
		const pathLength = Buffer.alloc(8);
		pathLength.writeBigUInt64BE(BigInt(pathBytes.length));
		const contentLength = Buffer.alloc(8);
		contentLength.writeBigUInt64BE(BigInt(contentBytes.length));
		const contentManifest = createHash("sha256")
			.update("P")
			.update(pathLength)
			.update(pathBytes)
			.update("F-")
			.update(contentLength)
			.update(contentBytes)
			.digest("hex");
		const currentEnvironment = currentEnvironmentIdentity();
		const currentPython = pythonRuntimeIdentity(currentEnvironment.environment);
		const validationEnvironment = {
			pythonExecutable: currentPython.pythonExecutable,
			pythonVersion: currentPython.pythonVersion,
			environment: options.wrongEnvironment
				? { ...currentEnvironment.environment, SOURCE_CHECK_MODE: "historical-pass" }
				: options.extraEnvironment
					? { ...currentEnvironment.environment, ...options.extraEnvironment }
					: currentEnvironment.environment,
		};
		const preflight = {
			status: "READY",
			runtime: {
				executable: process.execPath,
				version: options.nodeVersion ?? process.versions.node,
				modulesAbi: process.versions.modules,
			},
			runtimeRequirement: [">=22"],
			dependencies: { status: "NOT_DECLARED" },
			nativeModules: [],
		};
		const preflightFingerprint = digest(
			pythonJson({
				runtime: preflight.runtime,
				requirement: preflight.runtimeRequirement[0],
				dependencies: preflight.dependencies,
				nativeModules: preflight.nativeModules,
			}),
		);
		writeJson(recordPath, {
			schemaVersion: 1,
			kind: "base-branch-sync-current-tree-validation",
			...identity,
			treeOid: tree,
			contentManifestSha256: options.wrongContentManifest ? "a".repeat(64) : contentManifest,
			environmentFingerprintSha256: options.missingEnvironment
				? null
				: digest(
						pythonJson({
							node: preflightFingerprint,
							pythonExecutable: validationEnvironment.pythonExecutable,
							pythonVersion: validationEnvironment.pythonVersion,
							environment: validationEnvironment.environment,
						}),
					),
			commandEnvironmentFingerprintSha256: commandFingerprint,
			context: "task-tree",
			argv: validationCommand.argv,
			coverage: validationCommand.coverage,
			status: options.interruptedExitCode !== undefined ? "rejected" : options.failed ? "failed" : "passed",
			exitCode: options.interruptedExitCode ?? (options.failed ? 1 : 0),
			startedAtUtc: options.startedAt,
			finishedAtUtc: options.concludedAt,
			stdoutPath,
			stdoutSha256: digest(readFileSync(stdoutPath)),
			stderrPath,
			stderrSha256: digest(""),
		});
		writeJson(join(recordDirectory, "command.json"), {
			argv: validationCommand.argv,
			...(options.unstableSourceDuringCommand ? { completionObservation: { contentStable: false } } : {}),
			startedAtUtc: options.startedAt,
			finishedAtUtc: options.concludedAt,
		});
		const statePath = join(operationDirectory, "operation-state.json");
		const previous = existsSync(statePath)
			? (JSON.parse(readFileSync(statePath, "utf8")) as { validationRecords: unknown[] }).validationRecords
			: [];
		writeJson(statePath, {
			...identity,
			environmentPreflight: { ...preflight, environmentFingerprintSha256: preflightFingerprint },
			validationRecords: [...previous, { path: recordPath, sha256: digest(readFileSync(recordPath)) }],
		});
		sourceValidationEvidenceFilePaths.add(statePath);
		return { recordPath, stdoutPath, statePath };
	}
	function addLegacyBundle(
		options: {
			wrongContentManifest?: boolean;
			interruptedExitCode?: 130 | -2;
			precommitExitCode?: 0 | 130 | -2;
		} = {},
	) {
		const bundleDirectory = join(
			runtimeHomeDirectoryPath,
			"cross-task-handoff-artifacts/isolated-workspace/isolated-task/handback",
		);
		const originals = join(runtimeHomeDirectoryPath, "verifications/isolated-verification");
		mkdirSync(originals, { recursive: true });
		const runnerPath = join(originals, "frozen-verification-runner.py");
		const runner = `node_directory = pathlib.Path('${dirname(process.execPath)}')\nif mode == 'typecheck':\n    execute(npm+['run','typecheck'])\n    execute(npm+['run','web:typecheck'])\nelse:\n    raise ValueError('不支持的阶段')\n`;
		writeFileSync(runnerPath, runner);
		const stdoutPath = join(originals, "typecheck.stdout");
		const stderrPath = join(originals, "typecheck.stderr");
		writeFileSync(stdoutPath, "双端类型检查通过\n");
		writeFileSync(stderrPath, "");
		const recordPath = join(originals, "final-typecheck.json");
		const candidatePath = join(sourceCheckoutPath, "candidate-source.txt");
		const legacyContentManifest = digest(
			pythonJson([["candidate-source.txt", digest(readFileSync(candidatePath)), statSync(candidatePath).mode]]),
		);
		const snapshot = {
			tree,
			contentManifestSha256: options.wrongContentManifest ? "c".repeat(64) : legacyContentManifest,
		};
		writeJson(recordPath, {
			phase: "typecheck",
			argv: ["/isolated/python", runnerPath, "typecheck"],
			cwd: sourceCheckoutPath,
			runnerSha256: digest(runner),
			before: snapshot,
			after: snapshot,
			validationEnvironment: currentEnvironmentIdentity({
				excludeDeploymentSupervisionVariablesForExplicitBundle: true,
			}),
			status: options.interruptedExitCode === undefined ? "passed" : "interrupted",
			exitCode: options.interruptedExitCode ?? 0,
			stdoutPath,
			stdoutSha256: digest(readFileSync(stdoutPath)),
			stderrPath,
			stderrSha256: digest(""),
		});
		const precommitLogPath = join(originals, "precommit.stdout");
		if (options.precommitExitCode !== undefined)
			writeFileSync(precommitLogPath, "vitest run --project precommit-safe\n");
		writeJson(join(bundleDirectory, "final-complete-tree-verification-evidence.json"), {
			taskId: "isolated-task",
			taskCommit: commit,
			completeTree: tree,
			status: "passed",
			...(options.precommitExitCode !== undefined
				? {
						precommit: {
							taskId: "isolated-task",
							commit,
							completeTree: tree,
							status: options.precommitExitCode === 0 ? "passed" : "interrupted",
							exitCode: options.precommitExitCode,
							rawLog: precommitLogPath,
							rawLogSha256: digest(readFileSync(precommitLogPath)),
						},
					}
				: {}),
			proofs: {
				typecheck: {
					recordPath,
					recordSha256: digest(readFileSync(recordPath)),
					tree,
					contentManifestSha256: snapshot.contentManifestSha256,
				},
			},
		});
		const handbackReceiptPath = join(bundleDirectory, "commit-and-base-branch-sync-result.json");
		writeJson(handbackReceiptPath, {
			status: "LOCAL_COMMIT_AND_BASE_HANDBACK_COMPLETE",
			taskId: "isolated-task",
			taskHead: commit,
			completeTree: tree,
			baseWorktree: sourceCheckoutPath,
		});
		sourceValidationEvidenceFilePaths.add(handbackReceiptPath);
		const files = [runnerPath, stdoutPath, stderrPath, recordPath].map((sourcePath) => {
			const durableCopyPath = join(
				bundleDirectory,
				"validation-and-recovery-audit",
				sourcePath.split("/").at(-1) ?? "",
			);
			mkdirSync(dirname(durableCopyPath), { recursive: true });
			copyFileSync(sourcePath, durableCopyPath);
			return { sourcePath, durableCopyPath, sha256: digest(readFileSync(sourcePath)) };
		});
		writeJson(join(bundleDirectory, "validation-audit-copy-manifest.json"), { fileCount: files.length, files });
		writeJson(planPath, {
			schemaVersion: 1,
			commands: [
				{ name: "运行时类型检查", argv: ["npm", "run", "typecheck"] },
				{ name: "Web 类型检查", argv: ["npm", "run", "web:typecheck"] },
			],
		});
		return { originals, bundleDirectory };
	}
	return {
		fixture,
		repository,
		sourceCheckoutPath,
		commit,
		tree,
		gitCommonDirectory,
		runtimeHomeDirectoryPath,
		output,
		planPath,
		executedSourceValidationCounterPath,
		command,
		run,
		currentEnvironmentIdentity,
		childProcessEnvironment,
		pythonRuntimeIdentity,
		addStandardRecord,
		addLegacyBundle,
		sourceValidationEvidenceFilePaths,
	};
}

describe("local deploy 自动复用源码验证证据", () => {
	it.each([0, 1, 126, 127, 143])("下一部署只复用同环境的完整后台检查结论，退出 %d", (exitCode) => {
		const fixture = createValidationFixture();
		const prior = fixture.repository.createLinkedWorktree({
			worktreeDirectoryName: "candidate-source-checkout",
			branchName: "previous-background-validation",
		});
		const previousOutput = join(dirname(prior.worktreePath), "full-runtime-validation");
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				{
					name: "runtime-tests",
					argv: [
						process.execPath,
						"-e",
						"const path = process.env.CLINE_KANBAN_TEST_PTY_LIFETIME_RECORDS_DIRECTORY; if (!path?.endsWith('/isolated-pty-lifetime')) process.exit(3); process.exit(process.env.REDEPLOYMENT_VALIDATION_FIXTURE_DRIFT ? 0 : Number(process.argv[1]));",
						String(exitCode),
					],
				},
			],
		});
		const original = fixture.run({
			checkoutPath: prior.worktreePath,
			outputDirectory: previousOutput,
			isolateTestPtyLifetime: true,
		});
		expect(original.summary.status).toBe(
			exitCode === 0 ? "passed" : exitCode === 1 ? "quality_validation_failed" : "machine_evidence_pending",
		);
		const statePath = join(previousOutput, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		expect(state.attempts).toMatchObject([{ exitCode }]);
		if (exitCode === 127) {
			// 旧版曾把命令不可用写成 failed，保留真实退出原件重复检查。
			state.attempts[0].status = "failed";
			writeJson(statePath, state);
			const sameExecution = fixture.run({
				checkoutPath: prior.worktreePath,
				outputDirectory: previousOutput,
				inspectOnly: true,
			});
			expect(sameExecution.report().sourceValidationCheckResults[0].decision).toBe("missing_check");
		}
		const priorReport = join(previousOutput, "source-validation-evidence-reuse-report.json");
		const inspection = fixture.run({ inspectOnly: true, evidenceFilePaths: [priorReport] });
		expect(inspection.report().sourceValidationCheckResults[0].decision).toBe(
			exitCode === 0 ? "reused_source_evidence" : exitCode === 1 ? "quality_validation_failed" : "missing_check",
		);
		const changedEnvironment = fixture.run({
			inspectOnly: true,
			evidenceFilePaths: [priorReport],
			environment: { REDEPLOYMENT_VALIDATION_FIXTURE_DRIFT: "1" },
		});
		expect(changedEnvironment.report().sourceValidationCheckResults[0].decision).toBe("missing_check");
		if (exitCode === 127) {
			const fixed = fixture.run({
				isolateTestPtyLifetime: true,
				evidenceFilePaths: [priorReport],
				environment: { REDEPLOYMENT_VALIDATION_FIXTURE_DRIFT: "1" },
			});
			expect(fixed.summary).toMatchObject({ status: "passed", executedMissingSourceValidationCheckCount: 1 });
		}
	});
	it.each([
		"same",
		"inherited_check",
		"inherited_check_original_removed",
		"inherited_check_original_and_snapshot_damaged",
		"inherited_check_original_removed_and_wrapper_changed",
		"changed_command",
		"changed_environment",
		"changed_tree",
		"damaged_original",
	] as const)("标准前序执行只复用匹配且仍可核验的原生检查：%s", (scenario) => {
		const fixture = createValidationFixture();
		const prior = fixture.repository.createLinkedWorktree({
			worktreeDirectoryName: "candidate-source-checkout",
			branchName: "previous-execution",
		});
		const previousOutput = join(dirname(prior.worktreePath), "source-validation");
		const inheritsCheck = scenario.startsWith("inherited_check");
		const wrapperPath = join(fixture.fixture.fixtureRootDirectoryPath, "external-validation-wrapper.mjs");
		if (scenario === "inherited_check_original_removed_and_wrapper_changed") {
			writeFileSync(wrapperPath, "process.exitCode = 0;\n");
			const command = { ...fixture.command, argv: [process.execPath, wrapperPath] };
			writeJson(fixture.planPath, { schemaVersion: 1, commands: [command] });
			fixture.addStandardRecord({ command });
		} else if (inheritsCheck) fixture.addStandardRecord();
		const priorRun = fixture.run({ checkoutPath: prior.worktreePath, outputDirectory: previousOutput });
		expect(priorRun.summary.executedMissingSourceValidationCheckCount).toBe(inheritsCheck ? 0 : 1);
		let previousReport = join(previousOutput, "source-validation-evidence-reuse-report.json");
		if (scenario.startsWith("inherited_check_original_")) {
			for (const evidence of fixture.sourceValidationEvidenceFilePaths)
				rmSync(dirname(evidence), { recursive: true });
			if (scenario === "inherited_check_original_and_snapshot_damaged")
				for (const snapshot of priorRun.report().consumedEvidenceSnapshots)
					writeFileSync(snapshot.snapshotPath, "已损坏的持久副本");
			if (scenario === "inherited_check_original_removed_and_wrapper_changed")
				writeFileSync(wrapperPath, "// 外置验证脚本已改写\nprocess.exitCode = 0;\n");
		}
		if (scenario === "inherited_check_original_removed") {
			const intermediateOutput = join(dirname(prior.worktreePath), "intermediate-source-validation");
			const intermediate = fixture.run({
				checkoutPath: prior.worktreePath,
				outputDirectory: intermediateOutput,
				evidenceFilePaths: [previousReport],
			});
			expect(intermediate.summary.reusedSourceValidationCheckCount).toBe(1);
			rmSync(previousOutput, { recursive: true });
			previousReport = join(intermediateOutput, "source-validation-evidence-reuse-report.json");
		}
		if (scenario === "changed_command")
			writeJson(fixture.planPath, {
				schemaVersion: 1,
				commands: [
					{
						...fixture.command,
						argv: [...fixture.command.argv, "other-command"],
					},
				],
			});
		if (scenario === "damaged_original") {
			const priorState = JSON.parse(
				readFileSync(join(previousOutput, "source-validation-execution-state.json"), "utf8"),
			);
			writeFileSync(priorState.attempts[0].stdoutPath, "已篡改日志");
		}
		let commit = fixture.commit;
		if (scenario === "changed_tree") {
			writeFileSync(join(fixture.sourceCheckoutPath, "candidate-source.txt"), "新源码树");
			commit = fixture.repository.commitAllRepositoryFilesAtDate({
				message: "改变完整树",
				authorAndCommitterIsoDate: "2026-11-05T00:00:00Z",
			});
		}
		const resumed = fixture.run({
			commit,
			evidenceFilePaths: [previousReport],
			environment: scenario === "changed_environment" ? { REDEPLOYMENT_VALIDATION_FIXTURE_DRIFT: "1" } : {},
		});
		const canReuse = ["same", "inherited_check", "inherited_check_original_removed"].includes(scenario);
		expect(resumed.summary).toMatchObject({
			status: "passed",
			reusedSourceValidationCheckCount: canReuse ? 1 : 0,
			executedMissingSourceValidationCheckCount: canReuse ? 0 : 1,
		});
	});
	it("五项完整时全量复用，未随部署冻结的历史记录不会被扫描", () => {
		const fixture = createValidationFixture();
		const commands = ["typecheck", "web:typecheck", "test", "web:test", "lint"].map((name) => ({
			...fixture.command,
			name,
			argv: [...fixture.command.argv, name],
		}));
		writeJson(fixture.planPath, { schemaVersion: 1, commands });
		for (const command of commands) fixture.addStandardRecord({ command, operationName: command.name });
		expect(fixture.run().summary).toMatchObject({
			status: "passed",
			reusedSourceValidationCheckCount: 5,
			executedMissingSourceValidationCheckCount: 0,
		});
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);

		const unreadableEvidencePath = join(fixture.fixture.fixtureRootDirectoryPath, "operation-state.json");
		writeFileSync(unreadableEvidencePath, "{");
		const withoutReferences = fixture.run({ evidenceFilePaths: [unreadableEvidencePath] });
		expect(withoutReferences.summary).toMatchObject({
			status: "passed",
			reusedSourceValidationCheckCount: 0,
			executedMissingSourceValidationCheckCount: 5,
		});
		expect(withoutReferences.report().evidenceDiscoveryIssues).toHaveLength(1);
		expect(withoutReferences.report().evidenceVerificationStatistics).toMatchObject({ discoveryDirectoriesRead: 0 });
	});

	it("标准记录同候选、命令与环境时自动复用，日志不会输出给 Agent，也不会启动测试", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		const result = fixture.run();
		expect(result.status).toBe(0);
		expect(result.summary.reusedSourceValidationCheckCount).toBe(1);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
		expect(result.stdout.length).toBeLessThan(4096);
		expect(result.report().consumedEvidenceSnapshots).toHaveLength(3);
		expect(result.report().evidenceVerificationStatistics.hashedFiles).toBe(7);
	});

	it("原件与异路径快照逐份计算摘要，只对唯一内容计费，超出一个字节也拒绝", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		const initial = fixture.run({ inspectOnly: true });
		const { evidenceBytesHashed, uniqueEvidenceBytes } = initial.report().evidenceVerificationStatistics;
		const snapshotBytes = initial
			.report()
			.consumedEvidenceSnapshots.reduce((sum, item) => sum + statSync(item.snapshotPath).size, 0);
		expect(snapshotBytes).toBeGreaterThan(0);
		expect(evidenceBytesHashed - uniqueEvidenceBytes).toBe(snapshotBytes);

		// 缩小隔离脚本的上限，避免每次测试生成数百 MiB 日志。不给生产入口增加预算开关。
		const script = join(fixture.fixture.fixtureRootDirectoryPath, "limited.mjs");
		const run = (limit: number, readLimit = evidenceBytesHashed) => {
			writeFileSync(
				script,
				readFileSync(preparationScript, "utf8")
					.replace("const MAXIMUM_EVIDENCE_BYTES = 384 * 1024 * 1024;", `const MAXIMUM_EVIDENCE_BYTES = ${limit};`)
					.replace(
						"const MAXIMUM_EVIDENCE_READ_BYTES = 1024 * 1024 * 1024;",
						`const MAXIMUM_EVIDENCE_READ_BYTES = ${readLimit};`,
					),
			);
			return fixture.run({
				script,
				inspectOnly: true,
				outputDirectory: join(fixture.output, `${limit}-${readLimit}`),
			});
		};
		expect(run(uniqueEvidenceBytes).summary.reusedSourceValidationCheckCount).toBe(1);
		expect(run(uniqueEvidenceBytes, evidenceBytesHashed - 1).status).toBe(2);
		const over = run(uniqueEvidenceBytes - 1);
		expect(over.status).toBe(2);
		expect(over.summary).toMatchObject({
			status: "machine_evidence_pending",
			reason: "证据摘要预算已用完，保留待补证状态",
		});
	});

	it("可选来源超出总预算也保持待证，不能用后续较小的记录覆盖", () => {
		const fixture = createValidationFixture();
		const large = fixture.addStandardRecord({ operationName: "oversize" });
		truncateSync(large.stdoutPath, 256 * 1024 * 1024 + 1);
		fixture.addStandardRecord({ operationName: "small" });
		const result = fixture.run({ inspectOnly: true });
		expect(result.status).toBe(2);
		expect(result.summary.reason).toContain("证据摘要预算已用完");
	});

	it("发布恢复复查不复制证据，当前报告的快照损坏时不能回退原件冒充快照", () => {
		const fixture = createValidationFixture("candidate-source-checkout");
		fixture.addStandardRecord();
		const outputDirectory = join(dirname(fixture.sourceCheckoutPath), "source-validation");
		const first = fixture.run({ outputDirectory });
		const reportPath = join(outputDirectory, "source-validation-evidence-reuse-report.json");
		const inspect = (requireOriginal: boolean) =>
			fixture.run({
				inspectOnly: true,
				requireOriginal,
				evidenceFilePaths: [reportPath],
				outputDirectory: join(
					fixture.fixture.fixtureRootDirectoryPath,
					requireOriginal ? "recovery" : "publication",
				),
			});
		const before = inspect(true);
		expect(before.summary.reusedSourceValidationCheckCount).toBe(1);
		expect(before.report().consumedEvidenceSnapshots).toEqual([]);
		writeFileSync(first.report().consumedEvidenceSnapshots[0].snapshotPath, "损坏");
		expect(inspect(false).summary.reusedSourceValidationCheckCount).toBe(1);
		expect(inspect(true).summary.reusedSourceValidationCheckCount).toBe(0);
	});

	it("备用路径自动静态还原双端命令，原件清理后仍消费同摘要持久副本", () => {
		const fixture = createValidationFixture();
		const bundle = fixture.addLegacyBundle();
		rmSync(bundle.originals, { recursive: true });
		const result = fixture.run();
		expect(result.status, JSON.stringify(result.report().evidenceDiscoveryIssues)).toBe(0);
		expect(result.summary.reusedSourceValidationCheckCount).toBe(2);
		expect(result.report().evidenceDiscoveryIssues).toEqual([]);
	});

	it("绑定同一 npm 入口的显式 Node 调用复用上游同命令，通过 precommit 不覆盖全套测试", () => {
		const fixture = createValidationFixture();
		fixture.addLegacyBundle({ precommitExitCode: 0 });
		const npmEntrypoint = realpathSync(join(dirname(process.execPath), "npm"));
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				{ name: "Web 类型检查", argv: [process.execPath, npmEntrypoint, "run", "web:typecheck"] },
				{ name: "运行时完整测试", argv: [process.execPath, npmEntrypoint, "run", "test"] },
			],
		});
		const result = fixture.run({ inspectOnly: true });
		const report = result.report();
		expect(
			report.sourceValidationCheckResults.map((check) => check.decision),
			JSON.stringify(report.evidenceDiscoveryIssues),
		).toEqual(["reused_source_evidence", "missing_check"]);
	});

	it("只执行缺失项，独立调用接续复用完成结果，不重复执行", () => {
		const fixture = createValidationFixture();
		expect(fixture.run().status).toBe(0);
		expect(fixture.run().report().sourceValidationCheckResults[0].decision).toBe("reused_previous_execution");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
	});

	it("环境只持久化摘要，私密哨兵参与缓存身份但不进入报告或接续状态", () => {
		const fixture = createValidationFixture();
		const firstSecret = "harmless-private-sentinel-first-8f0c47";
		const secondSecret = "harmless-private-sentinel-second-51d92a";
		expect(fixture.run({ environment: { SOURCE_VALIDATION_PRIVATE_SENTINEL: firstSecret } }).status).toBe(0);
		expect(fixture.run({ environment: { SOURCE_VALIDATION_PRIVATE_SENTINEL: secondSecret } }).status).toBe(0);
		const persisted = ["source-validation-evidence-reuse-report.json", "source-validation-execution-state.json"]
			.map((name) => readFileSync(join(fixture.output, name), "utf8"))
			.join("\n");
		expect(persisted).not.toContain(firstSecret);
		expect(persisted).not.toContain(secondSecret);
		expect(persisted).toContain("processEnvironmentSha256");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n检查\n");
	});

	it("部分命中时仅补跑不同 argv，覆盖名称相同不造成误跳过", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		const second = {
			...fixture.command,
			name: "另一项检查",
			argv: [
				process.execPath,
				"-e",
				"require('node:fs').appendFileSync(process.argv[1], '仅补此项\\n')",
				fixture.executedSourceValidationCounterPath,
			],
		};
		writeJson(fixture.planPath, { schemaVersion: 1, commands: [fixture.command, second] });
		const result = fixture.run();
		expect(result.status).toBe(0);
		expect(result.report().sourceValidationCheckResults.map((check) => check.decision)).toEqual([
			"reused_source_evidence",
			"executed_missing_check",
		]);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("仅补此项\n");
	});

	it("同树真实失败不会在下次调用时被更早通过或自动重跑掩盖", () => {
		const fixture = createValidationFixture();
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [{ name: "红测", argv: [process.execPath, "-e", "process.exit(1)"] }],
		});
		expect(fixture.run().status).toBe(1);
		expect(fixture.run().status).toBe(1);
		expect(
			JSON.parse(readFileSync(join(fixture.output, "source-validation-execution-state.json"), "utf8")).attempts,
		).toHaveLength(1);
	});

	it("当前检查自行退出 130 时保留中止，并只允许有界接续补验", () => {
		const fixture = createValidationFixture();
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [{ name: "自行中止的检查", argv: [process.execPath, "-e", "process.exit(130)"] }],
		});
		for (let invocation = 0; invocation < 3; invocation++) {
			const result = fixture.run();
			expect(result.summary.status).toBe("machine_evidence_pending");
			expect(result.report().sourceValidationCheckResults[0].decision).toBe("machine_evidence_pending");
		}
		const state = JSON.parse(readFileSync(join(fixture.output, "source-validation-execution-state.json"), "utf8"));
		expect(state.attempts).toHaveLength(2);
		expect(state.attempts.map((attempt: { status: string }) => attempt.status)).toEqual([
			"interrupted",
			"interrupted",
		]);
	});

	it.each([130, -2] as const)("接回持久监督结果 %s 时保留中止，不能缓存为质量失败", (exitCode) => {
		const fixture = createValidationFixture();
		expect(fixture.run().status).toBe(0);
		const statePath = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		const attempt = state.attempts[0];
		attempt.status = "running";
		writeJson(statePath, state);
		const supervision = JSON.parse(readFileSync(attempt.nativeSupervisionPath, "utf8"));
		writeJson(attempt.nativeSupervisionPath, { ...supervision, status: "completed", exitCode, interrupted: false });
		expect(fixture.run().status).toBe(0);
		const recoveredState = JSON.parse(readFileSync(statePath, "utf8"));
		expect(recoveredState.attempts.map((entry: { status: string }) => entry.status)).toEqual([
			"interrupted",
			"passed",
		]);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n检查\n");
	});

	it.each([130, -2] as const)("备用包的退出码 %s 保留为中止，不阻塞当前候选补验", (interruptedExitCode) => {
		const fixture = createValidationFixture();
		fixture.addLegacyBundle({ interruptedExitCode });
		const result = fixture.run({ inspectOnly: true });
		expect(result.report().availableSourceValidationChecks[0].status).toBe("interrupted");
		expect(result.report().sourceValidationCheckResults.map((check) => check.decision)).toEqual([
			"missing_check",
			"missing_check",
		]);
	});

	it.each([130, -2] as const)("备用包的 precommit 退出码 %s 也不能作为质量失败", (precommitExitCode) => {
		const fixture = createValidationFixture();
		fixture.addLegacyBundle({ precommitExitCode });
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [{ name: "提交前检查", argv: ["npm", "run", "test:precommit"] }],
		});
		const result = fixture.run({ inspectOnly: true });
		expect(result.report().availableSourceValidationChecks.at(-1)?.status).toBe("interrupted");
		expect(result.report().sourceValidationCheckResults[0].decision).toBe("missing_check");
	});

	it("验证计划增加检查时保留已完成项，不因整份计划变化重跑它", () => {
		const fixture = createValidationFixture();
		expect(fixture.run().status).toBe(0);
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				fixture.command,
				{
					name: "新增检查",
					argv: [
						process.execPath,
						"-e",
						"require('node:fs').appendFileSync(process.argv[1], '新增\\n')",
						fixture.executedSourceValidationCounterPath,
					],
				},
			],
		});
		expect(
			fixture
				.run()
				.report()
				.sourceValidationCheckResults.map((check) => check.decision),
		).toEqual(["reused_previous_execution", "executed_missing_check"]);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n新增\n");
	});

	it("检查中改变源码即使退出零也不能缓存通过，恢复源码后必须补验", () => {
		const fixture = createValidationFixture();
		const candidateFile = join(fixture.sourceCheckoutPath, "candidate-source.txt");
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				{
					name: "源码稳定性检查",
					argv: [
						process.execPath,
						"-e",
						"const fs=require('node:fs');if(!fs.existsSync(process.argv[2])){fs.writeFileSync(process.argv[1],'检查中的未提交改动');fs.writeFileSync(process.argv[2],'首次\\n')}else{fs.appendFileSync(process.argv[2],'重验\\n')}",
						candidateFile,
						fixture.executedSourceValidationCounterPath,
					],
				},
			],
		});
		expect(fixture.run().summary.status).toBe("machine_evidence_pending");
		writeFileSync(candidateFile, "已固定候选\n");
		expect(fixture.run().status).toBe(0);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("首次\n重验\n");
	});

	it("原子进程仍活着时只等待机器证据，不启动第二份检查", () => {
		const fixture = createValidationFixture();
		fixture.run();
		const path = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(path, "utf8"));
		state.attempts[0].status = "running";
		state.attempts[0].childProcessId = process.pid;
		state.attempts[0].childProcessStartIdentity = null;
		rmSync(state.attempts[0].nativeSupervisionPath);
		writeJson(path, state);
		expect(fixture.run().summary.status).toBe("machine_evidence_pending");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
	});

	it("旧执行者确认退出后自动接回持久目录，残留准备文件不阻塞接续", () => {
		const fixture = createValidationFixture();
		mkdirSync(fixture.output, { recursive: true });
		writeJson(join(fixture.output, "source-validation-preparation-owner.json"), {
			processId: 999999999,
			processStartIdentity: "已退出的旧执行者",
			ownershipToken: "old-owner",
		});
		writeFileSync(
			join(fixture.output, "source-validation-preparation-owner.json.orphan.prepared"),
			"未发布的准备中记录",
		);
		expect(fixture.run().status).toBe(0);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
	});

	it("原生命令未启动可有界补试，不冒充质量失败或无限重试", () => {
		const fixture = createValidationFixture();
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				{
					name: "待恢复的测试解释器",
					argv: [join(fixture.fixture.fixtureRootDirectoryPath, "missing-test-executable")],
				},
			],
		});
		for (let invocation = 0; invocation < 3; invocation++)
			expect(fixture.run().summary.status).toBe("machine_evidence_pending");
		expect(
			JSON.parse(readFileSync(join(fixture.output, "source-validation-execution-state.json"), "utf8")).attempts,
		).toHaveLength(2);
	});

	it("已接受的标准记录随生产任务清理后，接续仍自动核对自己的持久证据副本", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		expect(fixture.run().summary.reusedSourceValidationCheckCount).toBe(1);
		rmSync(join(fixture.gitCommonDirectory, "base-branch-sync"), { recursive: true });
		expect(fixture.run().summary.reusedSourceValidationCheckCount).toBe(1);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it("本次持久副本损坏时从仍可信的原件自动恢复，继续复用而非重跑测试", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		const result = fixture.run();
		const snapshot = result.report().consumedEvidenceSnapshots[0];
		writeFileSync(snapshot.snapshotPath, "损坏的本次副本");
		expect(fixture.run().summary.reusedSourceValidationCheckCount).toBe(1);
		expect(digest(readFileSync(snapshot.snapshotPath))).toBe(snapshot.sha256);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it("输出目录软链回候选时在任何写入之前拒绝，候选仍逐字不变", () => {
		const fixture = createValidationFixture();
		symlinkSync(fixture.sourceCheckoutPath, fixture.output, "dir");
		expect(fixture.run().summary.reason).toContain("源码目录之外");
		expect(fixture.repository.runGit(["status", "--porcelain=v1"]).stdout).toBe("");
	});

	it.for([
		{ wrapper: "direct", reuse: true },
		{ wrapper: "bound-npm", reuse: true },
		{ wrapper: "different-path", reuse: false },
	])("采用同树 RVF 原生验证命令时核对绑定的 npm 与 PATH：$wrapper", ({ wrapper, reuse }) => {
		const fixture = createValidationFixture();
		const runDirectory = join(
			fixture.fixture.isolatedHomeDirectoryPath,
			".rvf/user-local-data/task-snapshot-reviews/isolated-rvf-run",
		);
		const attemptDirectory = join(runDirectory, "final-validation/attempt-001");
		const commandDirectory = join(attemptDirectory, "command-001");
		const executionPlanPath = join(runDirectory, "execution-plan.json");
		const nativeEnvironment = fixture.childProcessEnvironment();
		const nativePython = fixture.pythonRuntimeIdentity(nativeEnvironment);
		const npmCli = realpathSync(join(dirname(process.execPath), "npm"));
		const plannedArgv = wrapper === "direct" ? fixture.command.argv : [process.execPath, npmCli, "run", "typecheck"];
		const matchingPath = fixture.currentEnvironmentIdentity().environment.PATH;
		const historicalArgv =
			wrapper === "direct"
				? plannedArgv
				: [
						"/usr/bin/env",
						`PATH=${wrapper === "bound-npm" ? matchingPath : `/unbound-test-tools:${matchingPath}`}`,
						...plannedArgv,
					];
		writeJson(fixture.planPath, { schemaVersion: 1, commands: [{ ...fixture.command, argv: plannedArgv }] });
		writeJson(executionPlanPath, {
			validation_commands: [historicalArgv],
			machine_context: { task_id: "rvf-producer-task", native_node: process.execPath },
		});
		writeJson(join(runDirectory, "run.json"), {
			schema_version: 1,
			run_id: "isolated-rvf-run",
			git_common_directory: fixture.gitCommonDirectory,
			validated_candidate_commit: fixture.commit,
			execution_plan_sha256: digest(readFileSync(executionPlanPath)),
		});
		writeJson(join(runDirectory, "validation.json"), {
			status: "passed",
			returncode: 0,
			candidate_commit: fixture.commit,
			tested_tree: fixture.tree,
			commands: [historicalArgv],
			completed_commands: 1,
			attempt_directory: attemptDirectory,
			runtime_environment: {
				platform: nativePython.platform,
				python: nativePython.pythonVersion,
				python_executable: nativePython.pythonExecutable,
				environment_sha256: digest(pythonJson(nativeEnvironment)),
			},
		});
		writeJson(join(commandDirectory, "execution.json"), {
			argv: historicalArgv,
			cwd: fixture.sourceCheckoutPath,
			source_tree_before: fixture.tree,
			source_tree_after: fixture.tree,
			status: "passed",
			returncode: 0,
		});
		writeFileSync(join(commandDirectory, "stdout.txt"), "RVF 原始验证通过\n");
		writeFileSync(join(commandDirectory, "stderr.txt"), "");
		writeJson(join(commandDirectory, "command-supervision.json"), {
			argv: historicalArgv,
			status: "completed",
			owned_process_exit_status: "exited",
			command_execution_started: true,
			returncode: 0,
			stdout_sha256: digest(readFileSync(join(commandDirectory, "stdout.txt"))),
			stderr_sha256: digest(""),
		});
		fixture.sourceValidationEvidenceFilePaths.add(join(runDirectory, "run.json"));
		if (!reuse) {
			expect(fixture.run({ inspectOnly: true }).report().sourceValidationCheckResults[0].decision).toBe(
				"missing_check",
			);
			return;
		}
		const result = fixture.run();
		expect(result.status).toBe(0);
		expect(result.summary.reusedSourceValidationCheckCount).toBe(1);
		expect(result.report().availableSourceValidationChecks[0].sourceFormat).toBe(
			"rvf-task-snapshot-original-validation",
		);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
		writeFileSync(join(commandDirectory, "stdout.txt"), "原生记录被改写");
		expect(fixture.run({ inspectOnly: true }).report().sourceValidationCheckResults[0].decision).toBe(
			"missing_check",
		);
	});

	it("上游命令非零退出但源码在验证期间发生变化时补跑固定候选", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord({ failed: true, unstableSourceDuringCommand: true });
		const result = fixture.run();
		expect(result.status).toBe(0);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(true);
	});

	it("只读发现不执行历史 argv，没有验证计划也不会默认启动全量测试", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		expect(fixture.run({ inspectOnly: true, plan: false }).summary.status).toBe("inspection_complete");
		expect(fixture.run({ plan: false }).status).toBe(2);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it("恢复观察只返回语义指纹，重复采样与报告统计变化不写盘或唤醒", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		fixture.run();
		const reportPath = join(fixture.output, "source-validation-evidence-reuse-report.json");
		const reportBefore = readFileSync(reportPath, "utf8");
		const first = fixture.run({ observeRecovery: true });
		expect(first.summary.evidenceSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(first.summary.sourceValidationDiscoveryCompleted).toBe(true);
		expect(
			fixture.run({ observeRecovery: true, commit: "a".repeat(40) }).summary.sourceValidationDiscoveryCompleted,
		).toBe(false);
		expect(fixture.run({ observeRecovery: true }).summary).toEqual(first.summary);
		expect(readFileSync(reportPath, "utf8")).toBe(reportBefore);
		const report = JSON.parse(reportBefore);
		report.evidenceVerificationStatistics.metadataFilesRead += 100;
		writeJson(reportPath, report);
		expect(fixture.run({ observeRecovery: true }).summary).toEqual(first.summary);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it.each([
		"wrong-repository",
		"different-node",
		"corrupt-log",
		"different-content-with-same-head",
		"different-effective-environment",
		"missing-environment-proof",
	])("%s 不作为通过证据，检查模式只报告精确缺项", (scenario) => {
		const fixture = createValidationFixture();
		const record = fixture.addStandardRecord({
			wrongRepository: scenario === "wrong-repository",
			nodeVersion: scenario === "different-node" ? "0.0.0" : undefined,
			wrongContentManifest: scenario === "different-content-with-same-head",
			wrongEnvironment: scenario === "different-effective-environment",
			missingEnvironment: scenario === "missing-environment-proof",
		});
		if (scenario === "corrupt-log") writeFileSync(record.stdoutPath, "被改写的原件");
		const result = fixture.run({ inspectOnly: true });
		expect(result.report().sourceValidationCheckResults[0].decision).toBe("missing_check");
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it("保留同树最新失败，不能挑选更早成功放行", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		fixture.addStandardRecord({ failed: true });
		const result = fixture.run();
		expect(result.status).toBe(1);
		expect(result.report().sourceValidationCheckResults[0].decision).toBe("quality_validation_failed");
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it.each([130, -2] as const)("SIGINT 中止记录 %s 保留为未完成，当前计划仍须实际检查", (interruptedExitCode) => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord({ interruptedExitCode });
		const inspected = fixture.run({ inspectOnly: true });
		expect(inspected.report().availableSourceValidationChecks[0].status).toBe("interrupted");
		expect(inspected.report().sourceValidationCheckResults[0].decision).toBe("missing_check");
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
		const executed = fixture.run();
		expect(executed.status).toBe(0);
		expect(executed.report().sourceValidationCheckResults[0].decision).toBe("executed_missing_check");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
	});

	it("同一 operation 较晚中止不会覆盖此前真实失败", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord({ failed: true, concludedAt: "2026-11-04T00:01:00Z" });
		fixture.addStandardRecord({ interruptedExitCode: 130, concludedAt: "2026-11-04T01:01:00Z" });
		const result = fixture.run();
		expect(result.status).toBe(1);
		expect(result.report().availableSourceValidationChecks.map((check) => check.status)).toEqual([
			"failed",
			"interrupted",
		]);
		expect(result.report().sourceValidationCheckResults[0].decision).toBe("quality_validation_failed");
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it("备用包内容摘要与当前候选不匹配时补验，不凭相同 tree 复用", () => {
		const fixture = createValidationFixture();
		fixture.addLegacyBundle({ wrongContentManifest: true });
		const result = fixture.run({ inspectOnly: true });
		expect(result.report().sourceValidationCheckResults.map((check) => check.decision)).toEqual([
			"missing_check",
			"missing_check",
		]);
	});

	it("仓库外 wrapper 内容变化后不复用旧执行成功", () => {
		const fixture = createValidationFixture();
		const wrapper = join(fixture.fixture.fixtureRootDirectoryPath, "external-wrapper.mjs");
		writeFileSync(wrapper, "process.exit(0)\n");
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [{ name: "外部包装检查", argv: [process.execPath, wrapper] }],
		});
		expect(fixture.run().status).toBe(0);
		writeFileSync(wrapper, "process.exit(1)\n");
		expect(fixture.run().status).toBe(1);
		expect(fixture.run().report().sourceValidationCheckResults[0].decision).toBe("quality_validation_failed");
	});

	it("环境漂移不解除同项存活旧进程的互斥", () => {
		const fixture = createValidationFixture();
		fixture.run();
		const statePath = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		state.attempts[0].status = "running";
		state.attempts[0].childProcessId = process.pid;
		state.attempts[0].childProcessStartIdentity = null;
		rmSync(state.attempts[0].nativeSupervisionPath);
		writeJson(statePath, state);
		writeFileSync(join(fixture.gitCommonDirectory, "info/exclude"), "node_modules/\n");
		mkdirSync(join(fixture.sourceCheckoutPath, "node_modules"), { recursive: true });
		writeFileSync(join(fixture.sourceCheckoutPath, "node_modules/.package-lock.json"), "{}");
		expect(fixture.run().summary.status).toBe("machine_evidence_pending");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
	});

	it("缺 PID 但原生监督已记录退出时接续完成结果，不重复执行", () => {
		const fixture = createValidationFixture();
		fixture.run();
		const statePath = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		state.attempts[0].status = "running";
		delete state.attempts[0].childProcessId;
		delete state.attempts[0].childProcessStartIdentity;
		writeJson(statePath, state);
		expect(fixture.run().status).toBe(0);
		expect(fixture.run().report().sourceValidationCheckResults[0].decision).toBe("reused_previous_execution");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
		expect(JSON.parse(readFileSync(statePath, "utf8")).attempts).toHaveLength(1);
	});

	it("缺 PID 且监督记录未落盘时按唯一启动标识识别存活进程，不重复执行", () => {
		const fixture = createValidationFixture();
		fixture.run();
		const statePath = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		const attempt = state.attempts[0];
		const survivor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)", attempt.launchToken], {
			stdio: "ignore",
		});
		onTestFinished(() => {
			survivor.kill("SIGKILL");
		});
		attempt.status = "running";
		for (const field of [
			"childProcessId",
			"childProcessStartIdentity",
			"supervisorProcessId",
			"supervisorProcessStartIdentity",
		])
			delete attempt[field];
		rmSync(attempt.nativeSupervisionPath);
		writeJson(statePath, state);
		expect(fixture.run().summary.status).toBe("machine_evidence_pending");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
		expect(JSON.parse(readFileSync(statePath, "utf8")).attempts).toHaveLength(1);
	});

	it("缺 PID、无监督记录且启动标识无存活进程时有界接续", () => {
		const fixture = createValidationFixture();
		fixture.run();
		const statePath = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		const attempt = state.attempts[0];
		attempt.status = "running";
		for (const field of [
			"childProcessId",
			"childProcessStartIdentity",
			"supervisorProcessId",
			"supervisorProcessStartIdentity",
		])
			delete attempt[field];
		rmSync(attempt.nativeSupervisionPath);
		writeJson(statePath, state);
		expect(fixture.run().status).toBe(0);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n检查\n");
		expect(JSON.parse(readFileSync(statePath, "utf8")).attempts).toHaveLength(2);
	});

	it("监督已退出且子 PID 未落盘时按原生进程组等待，组内进程退出后无需重启即可接续", async () => {
		const fixture = createValidationFixture();
		fixture.run();
		const statePath = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		const attempt = state.attempts[0];
		const survivor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
			detached: true,
			stdio: "ignore",
		});
		const survivorProcessId = survivor.pid;
		if (!survivorProcessId) throw new Error("隔离进程组未能启动");
		onTestFinished(() => {
			try {
				process.kill(-survivorProcessId, "SIGKILL");
			} catch {}
		});
		attempt.status = "running";
		delete attempt.childProcessId;
		delete attempt.childProcessStartIdentity;
		const supervision = JSON.parse(readFileSync(attempt.nativeSupervisionPath, "utf8"));
		Object.assign(supervision, {
			status: "running",
			supervisorProcessId: survivorProcessId,
			supervisorProcessStartIdentity: "已退出的监督进程",
			processGroupId: survivorProcessId,
		});
		delete supervision.childProcessId;
		delete supervision.childProcessStartIdentity;
		writeJson(attempt.nativeSupervisionPath, supervision);
		writeJson(statePath, state);
		expect(fixture.run().summary.status).toBe("machine_evidence_pending");
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n");
		const runningObservation = fixture.run({ observeRecovery: true }).summary.evidenceSha256;
		const exited = new Promise<void>((resolveExit) => survivor.once("exit", () => resolveExit()));
		survivor.kill("SIGKILL");
		await exited;
		expect(fixture.run({ observeRecovery: true }).summary.evidenceSha256).not.toBe(runningObservation);
		expect(fixture.run().status).toBe(0);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n检查\n");
		expect(JSON.parse(readFileSync(statePath, "utf8")).attempts).toHaveLength(2);
	});

	it("监督已退出且子 PID 未落盘时，明确未启动的空进程组可直接接续", async () => {
		const fixture = createValidationFixture();
		fixture.run();
		const exitedSupervisor = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
		const exitedSupervisorProcessId = exitedSupervisor.pid;
		if (!exitedSupervisorProcessId) throw new Error("空进程组未能启动");
		const exitCode = await new Promise<number | null>((resolveExit, reject) => {
			exitedSupervisor.once("error", reject);
			exitedSupervisor.once("exit", resolveExit);
		});
		expect(exitCode).toBe(0);
		const statePath = join(fixture.output, "source-validation-execution-state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		const attempt = state.attempts[0];
		attempt.status = "running";
		delete attempt.childProcessId;
		delete attempt.childProcessStartIdentity;
		const supervision = JSON.parse(readFileSync(attempt.nativeSupervisionPath, "utf8"));
		Object.assign(supervision, {
			status: "running",
			supervisorProcessId: exitedSupervisorProcessId,
			supervisorProcessStartIdentity: "已退出的监督进程",
			processGroupId: exitedSupervisorProcessId,
		});
		delete supervision.childProcessId;
		delete supervision.childProcessStartIdentity;
		writeJson(attempt.nativeSupervisionPath, supervision);
		writeJson(statePath, state);
		expect(fixture.run().status).toBe(0);
		expect(readFileSync(fixture.executedSourceValidationCounterPath, "utf8")).toBe("检查\n检查\n");
		expect(JSON.parse(readFileSync(statePath, "utf8")).attempts).toHaveLength(2);
	});

	it("跨 operation 以明确较晚成功替代旧失败", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord({
			failed: true,
			operationName: "z-old-failure",
			concludedAt: "2026-11-04T00:01:00Z",
		});
		fixture.addStandardRecord({
			operationName: "a-new-pass",
			startedAt: "2026-11-04T01:00:00Z",
			concludedAt: "2026-11-04T01:01:00Z",
		});
		expect(fixture.run().status).toBe(0);
		expect(fixture.run().summary.reusedSourceValidationCheckCount).toBe(1);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it("历史失败原件清理后仍持久阻止自动重跑", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord({ failed: true, concludedAt: "2026-11-04T00:01:00Z" });
		expect(fixture.run().status).toBe(1);
		rmSync(join(fixture.gitCommonDirectory, "base-branch-sync"), { recursive: true });
		expect(fixture.run().status).toBe(1);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it.for([
		{ exitCode: 1, stderr: "失败\n", environmentUnavailable: false },
		{ exitCode: 127, stderr: "sh: tsc: command not found\n", environmentUnavailable: true },
		{ exitCode: 127, stderr: "检查实际执行后的失败\n", environmentUnavailable: false },
		{ exitCode: 127, stderr: "源码检查已失败\nsh: tsc: command not found\n", environmentUnavailable: false },
	])("RVF 首项失败区分缺工具与真实质量失败：%j", ({ exitCode, stderr, environmentUnavailable }) => {
		const fixture = createValidationFixture();
		if (!environmentUnavailable) fixture.addStandardRecord({ concludedAt: "2026-11-04T00:00:00Z" });
		const runDirectory = join(
			fixture.fixture.isolatedHomeDirectoryPath,
			".rvf/user-local-data/task-snapshot-reviews/failed-rvf-run",
		);
		const commandDirectory = join(runDirectory, "final-validation/attempt-001/command-001");
		const executionPlanPath = join(runDirectory, "execution-plan.json");
		writeJson(executionPlanPath, {
			validation_commands: [fixture.command.argv],
			machine_context: { task_id: "rvf-producer-task", native_node: process.execPath },
		});
		writeJson(join(runDirectory, "run.json"), {
			schema_version: 1,
			run_id: "failed-rvf-run",
			git_common_directory: fixture.gitCommonDirectory,
			validated_candidate_commit: fixture.commit,
			execution_plan_sha256: digest(readFileSync(executionPlanPath)),
		});
		writeJson(join(runDirectory, "validation.json"), {
			status: "failed",
			returncode: exitCode,
			candidate_commit: fixture.commit,
			tested_tree: fixture.tree,
			commands: [fixture.command.argv],
			completed_commands: 0,
			attempt_directory: join(runDirectory, "final-validation/attempt-001"),
		});
		writeJson(join(commandDirectory, "execution.json"), {
			argv: fixture.command.argv,
			cwd: fixture.sourceCheckoutPath,
			source_tree_before: fixture.tree,
			source_tree_after: fixture.tree,
			status: "failed",
			returncode: exitCode,
			finished_at: "2026-11-04T01:00:00Z",
		});
		writeFileSync(join(commandDirectory, "stdout.txt"), "");
		writeFileSync(join(commandDirectory, "stderr.txt"), stderr);
		writeJson(join(commandDirectory, "command-supervision.json"), {
			argv: fixture.command.argv,
			status: "completed",
			owned_process_exit_status: "exited",
			command_execution_started: true,
			returncode: exitCode,
			stdout_sha256: digest(""),
			stderr_sha256: digest(stderr),
		});
		fixture.sourceValidationEvidenceFilePaths.add(join(runDirectory, "validation.json"));
		const result = fixture.run();
		expect(result.status).toBe(environmentUnavailable ? 0 : 1);
		expect(result.report().sourceValidationCheckResults[0].decision).toBe(
			environmentUnavailable ? "executed_missing_check" : "quality_validation_failed",
		);
		expect(result.report().availableSourceValidationChecks.at(-1)?.status).toBe(
			environmentUnavailable ? "validation_environment_unavailable" : "failed",
		);
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(environmentUnavailable);
	});

	it("源码含 WIP 或候选不是完整固定 SHA 时不消费旧通过", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		writeFileSync(join(fixture.sourceCheckoutPath, "candidate-source.txt"), "未经验证的改动");
		expect(fixture.run().summary.reason).toContain("WIP");
		expect(fixture.run({ commit: "HEAD" }).summary.reason).toContain("完整 commit SHA");
		expect(existsSync(fixture.executedSourceValidationCounterPath)).toBe(false);
	});

	it("源码提交树前移不复用旧记录，同名覆盖也不能替代不同 argv", () => {
		const fixture = createValidationFixture();
		fixture.addStandardRecord();
		writeFileSync(join(fixture.sourceCheckoutPath, "candidate-source.txt"), "新的候选\n");
		const nextCommit = fixture.repository.commitAllRepositoryFilesAtDate({
			message: "候选前移",
			authorAndCommitterIsoDate: "2026-11-05T00:00:00Z",
		});
		expect(
			fixture.run({ commit: nextCommit, inspectOnly: true }).report().sourceValidationCheckResults[0].decision,
		).toBe("missing_check");
	});

	it("验证计划不得借源码验证入口执行构建或部署", () => {
		const fixture = createValidationFixture();
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [{ name: "越界操作", argv: ["npm", "run", "build"] }],
		});
		expect(fixture.run().summary.reason).toContain("不得构建");
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [{ name: "同样越界", argv: ["/usr/bin/env", "EXAMPLE=1", "npm", "run", "build"] }],
		});
		expect(fixture.run().summary.reason).toContain("不得构建");
	});

	it("复用 test:full / web:test:full 与 KANBAN_ALLOW_FULL_TEST_SUITE=1 上游验证证据，且监督执行自带放行标记", () => {
		const fixture = createValidationFixture();
		const selectedNpmCli = realpathSync(join(dirname(process.execPath), "npm"));
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				{ name: "runtime-tests", argv: [process.execPath, selectedNpmCli, "run", "test"] },
				{ name: "web-tests", argv: [process.execPath, selectedNpmCli, "run", "web:test"] },
			],
		});
		fixture.addStandardRecord({
			operationName: "handback-test-full",
			command: {
				name: "runtime-tests-full",
				argv: [process.execPath, selectedNpmCli, "run", "test:full"],
				coverage: ["完整根测试"],
			},
			// 模拟上游 base-branch-sync 进程本身已导出 KANBAN_ALLOW_FULL_TEST_SUITE=1
			extraEnvironment: { KANBAN_ALLOW_FULL_TEST_SUITE: "1" },
		});
		fixture.addStandardRecord({
			operationName: "handback-web-test-full",
			command: {
				name: "web-tests-full",
				argv: [process.execPath, selectedNpmCli, "run", "web:test:full"],
				coverage: ["完整前端测试"],
			},
			extraEnvironment: { KANBAN_ALLOW_FULL_TEST_SUITE: "1" },
		});
		const reused = fixture.run({
			inspectOnly: true,
			environment: { KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID: "deploy-exec-reuse-test" },
		});
		expect(reused.status).toBe(0);
		expect(reused.report().sourceValidationCheckResults.map((entry) => entry.decision)).toEqual([
			"reused_source_evidence",
			"reused_source_evidence",
		]);

		// 验证带 env KANBAN_ALLOW_FULL_TEST_SUITE=1 前缀的验证计划也可合法声明并归一化匹配
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				{
					name: "runtime-tests-env-optin",
					argv: ["/usr/bin/env", "KANBAN_ALLOW_FULL_TEST_SUITE=1", "npm", "run", "test"],
				},
				{ name: "web-tests-full-plan", argv: ["npm", "run", "web:test:full"] },
			],
		});
		const reusedWithOptIn = fixture.run({
			inspectOnly: true,
			environment: { KANBAN_ALLOW_FULL_TEST_SUITE: "1" },
		});
		expect(reusedWithOptIn.status).toBe(0);
		expect(reusedWithOptIn.report().sourceValidationCheckResults.map((entry) => entry.decision)).toEqual([
			"reused_source_evidence",
			"reused_source_evidence",
		]);

		// 验证监督器在 KANBAN_TASK_ID 存在的环境下自动向子检查注入 KANBAN_ALLOW_FULL_TEST_SUITE=1
		const observedFlagPath = join(fixture.fixture.fixtureRootDirectoryPath, "supervised-allow-flag.txt");
		writeJson(fixture.planPath, {
			schemaVersion: 1,
			commands: [
				{
					name: "check-supervised-allow-flag",
					argv: [
						process.execPath,
						"-e",
						"require('node:fs').writeFileSync(process.argv[1], process.env.KANBAN_ALLOW_FULL_TEST_SUITE ?? '')",
						observedFlagPath,
					],
				},
			],
		});
		const supervised = fixture.run({ environment: { KANBAN_TASK_ID: "6c6b5" } });
		expect(supervised.status).toBe(0);
		expect(readFileSync(observedFlagPath, "utf8")).toBe("1");
	});
});
