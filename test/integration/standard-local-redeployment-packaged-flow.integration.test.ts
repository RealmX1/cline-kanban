import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	copyFile,
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BuildOptions, build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../src/core/api-contract";
import { taskCommandExecutionRecordSchema } from "../../src/core/task-command-execution-contract";
import { followAuthorizationSource } from "../../src/cross-device-sync/deploy-follow-state";
import { enablePublicFirst, publicDestination } from "../../src/cross-device-sync/public-first";
import { readLocalDeploymentTargetStageRecoveryBudget } from "../../src/deployment/local-deployment-target-stage-recovery-budget";
import {
	LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME,
	localRedeploymentRequestSchema,
	localRedeploymentSha256,
} from "../../src/deployment/local-redeployment-preparation";
import {
	mainlineTrainStageNameSchema,
	writeMainlineTrainRunRecord,
} from "../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	cancelOwnedCommandProcesses,
	hasSameProcessGeneration,
	inspectOwnedCommandSupervisor,
	readProcessIdentity,
} from "../../src/task-command-execution/task-command-execution-supervisor";
import { createTaskConversationSessionOperationStore } from "../../src/task-conversation-sessions/task-conversation-session-operation-store";
import {
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	findActiveOptInRootTestEnvironmentVariables,
	recordSharedValidationReceipt,
} from "../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { createIsolatedTestOwnedTmuxServer } from "../utilities/isolated-test-owned-tmux-server";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

// false 分支（非 root）串联全部 vi.waitFor 合计 565s（含 3×10s 监督者重启与收尾轮询）及多次 CLI 调用，外层须闭合覆盖。
describe("标准重部署打包入口全程隔离验收", { timeout: 660_000 }, () => {
	const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
	// 两个分支只共享从同一份源码生成的字符串。每次仍独立写入、执行和清理自己的部署目录。
	let executorSource: string;
	let deploymentCliSource: string;
	beforeAll(async () => {
		const options = {
			write: false,
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node22",
			external: ["better-sqlite3", "node-pty", "@napi-rs/keyring", "sharp"],
			banner: {
				js: 'import { createRequire as bundledRequire } from "node:module"; const require = bundledRequire(import.meta.url);',
			},
			logLevel: "silent",
		} satisfies BuildOptions;
		const executor = await build({
			...options,
			entryPoints: [join(repositoryRoot, "src/deployment/local-deployment-execution-command-line.ts")],
			// 空依赖夹具只提供静态 HTML 和模拟 CLI。只在本次内存打包替换两项宿主探针，
			// 核验真实构建输出和调用顺序；生产逻辑不再因候选未声明 Playwright 就跳过门禁。
			plugins: [
				{
					name: "isolated-package-probes",
					setup(builder) {
						builder.onResolve({ filter: /^\.\/local-redeployment-validation$/ }, ({ importer }) =>
							importer.endsWith("/local-redeployment-standard-execution.ts")
								? { path: "probes", namespace: "fixture" }
								: null,
						);
						builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
							resolveDir: repositoryRoot,
							contents: `export * from "./src/deployment/local-redeployment-validation.ts";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fingerprintLocalDeploymentDistribution } from "./src/deployment/local-deployment-distribution-manifest.ts";
export async function verifyLocalRedeploymentLegacyRuntimeDependencies(directory,frozen) {
  const lock = await readFile(join(frozen.request.sourceCheckoutPath,"package-lock.json"));
  if (!lock.equals(await readFile(join(directory,"candidate-source-checkout/package-lock.json")))) throw new Error("夹具主仓锁不一致");
  await appendFile(join(directory,"fixture-probes"),"dependencies\\n");
}
export async function smokeLocalRedeploymentStagedCandidate(directory,frozen,sha,options) {
  const dist=join(directory,"candidate-source-checkout/dist");
  if (!options.includeBrowserAcceptance || (await fingerprintLocalDeploymentDistribution(dist)).candidateDistributionSha256!==sha ||
    !(await readFile(join(dist,"web-ui/index.html"),"utf8")).includes("隔离候选")) throw new Error("夹具生产包验收参数或内容不符");
  await appendFile(join(directory,"fixture-probes"),"browser\\n");
}`,
						}));
					},
				},
			],
		});
		const cli = await build({
			...options,
			stdin: {
				contents: `import { Command } from 'commander';
import { registerDeploymentCommand } from './src/commands/deployment';
import { loadWorkspaceContext } from './src/state/workspace-state';
if (process.argv[2] === 'register-isolated-project') {
process.stdout.write(JSON.stringify(await loadWorkspaceContext(process.argv[3])));
} else {
const program = new Command(); registerDeploymentCommand(program); await program.parseAsync(process.argv);
}`,
				resolveDir: repositoryRoot,
				loader: "ts",
			},
		});
		const [executorFile] = executor.outputFiles;
		const [cliFile] = cli.outputFiles;
		if (!executorFile || !cliFile) throw new Error("隔离部署入口编译未生成产物");
		executorSource = executorFile.text;
		deploymentCliSource = cliFile.text;
	});
	const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
	afterEach(() => children.sigkillEveryStillRunningChildProcessAndWaitForExit());
	it.for(["必需验证环境配置无效", "未配置私有协调仓", "自动跟进授权", "发布登记目录与目标不一致"] as const)(
		"列车冲突核不清时打包执行器在准备和验证前结束，不占两个阶段的预算：%s",
		async (reason, testContext) => {
			const parent = join(repositoryRoot, "test-results", "standard-redeployment");
			await mkdir(parent, { recursive: true });
			const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootParentDirectoryPath: parent });
			onTestFinished(fixture.cleanup);
			const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "source" });
			await writeFile(join(repo.repositoryPath, "input"), "fixture");
			const candidateSourceCommit = repo.commitAllRepositoryFilesAtDate({
				message: "fixture",
				authorAndCommitterIsoDate: "2025-01-01T00:00:00Z",
			});
			if (reason === "必需验证环境配置无效")
				repo.runGit(["config", "kanban.crossDeviceSync.deployReadyPlatforms", "invalid/platform"]);
			const directory = join(fixture.fixtureRootDirectoryPath, "execution");
			const processHome = join(fixture.isolatedHomeDirectoryPath, ".cline", "kanban");
			const runtimeHomeDirectoryPath =
				reason === "发布登记目录与目标不一致" ? join(fixture.fixtureRootDirectoryPath, "other") : processHome;
			await mkdir(directory);
			await mkdir(runtimeHomeDirectoryPath, { recursive: true });
			const entrypoint = join(directory, "frozen-local-redeployment-executor.mjs");
			await writeFile(entrypoint, executorSource);
			const automatic = reason === "未配置私有协调仓" || reason === "自动跟进授权";
			if (processHome !== runtimeHomeDirectoryPath) {
				await mkdir(processHome, { recursive: true });
				await writeFile(join(processHome, "last-deployed-source-commit.json"), "{");
			}
			const request = localRedeploymentRequestSchema.parse({
				schemaVersion: 1,
				executionId: randomUUID(),
				workspaceId: "isolated",
				taskId: "fixture",
				sourceCheckoutPath: repo.repositoryPath,
				originatingTaskWorktreePath: repo.repositoryPath,
				candidateSourceCommit,
				deploymentNodeBinaryPath: process.execPath,
				distributionDirectoryPath: join(repo.repositoryPath, "dist"),
				runtimeIdentity: { runtimeHomeDirectoryPath, runtimeHost: "127.0.0.1", runtimePort: 39984 },
				serviceLaunch: { command: [process.execPath] },
				authorization: {
					sourceReference: automatic ? followAuthorizationSource : "test",
					userRequestQuote: "仅限隔离验证",
				},
			});
			if (reason === "未配置私有协调仓") {
				const predecessor = "a".repeat(40);
				await writeFile(
					join(processHome, "last-deployed-source-commit.json"),
					JSON.stringify({
						deploymentId: randomUUID(),
						deployedSourceCommit: predecessor,
						sourceCheckoutPath: repo.repositoryPath,
						deployedAtIso: new Date().toISOString(),
						packageVersion: "1",
					}),
				);
				repo.runGit(["config", "kanban.crossDeviceSync.autoDeploy", "true"]);
				repo.runGit(["config", followAuthorizationSource, request.authorization.userRequestQuote]);
				await writeFile(
					join(repo.repositoryPath, ".git", "kanban-deploy-follow.json"),
					JSON.stringify({
						schemaVersion: 1,
						pendingOid: null,
						blockedReason: null,
						lastStartedAt: 1,
						cooldownUntil: null,
						lastRequest: {
							workspaceId: request.workspaceId,
							taskId: request.taskId,
							requestId: randomUUID(),
							target: candidateSourceCommit,
							predecessor,
							authorizationDigest: localRedeploymentSha256(request.authorization.userRequestQuote),
							requestedAt: 1,
							startedAt: 1,
							outcome: "started",
						},
					}),
				);
			}
			await writeFile(
				join(directory, "frozen-redeployment-request.json"),
				JSON.stringify({
					request,
					requestSha256: localRedeploymentSha256(JSON.stringify(request)),
					executorSha256: localRedeploymentSha256(executorSource),
					serviceExecutableSha256: "a".repeat(64),
					npmCliEntrypointPath: process.execPath,
					owner: null,
				}),
			);
			const child = children.register(
				spawn(process.execPath, [entrypoint, "run-redeployment", "--execution-directory", directory], {
					cwd: repo.repositoryPath,
					env: fixture.createIsolatedChildProcessEnvironment(),
					stdio: ["ignore", "pipe", "pipe"],
				}),
			);
			let output = "";
			child.stdout?.on("data", (chunk) => {
				output += chunk.toString();
			});
			child.stderr?.on("data", (chunk) => {
				output += chunk.toString();
			});
			await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(testContext, child, {
				waitedForDescription: "等待列车冲突早检",
				softDeadlineMsExpectedOnUncontendedHost: 15000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 60000,
			});
			expect(child.exitCode, output).toBe(2);
			expect(
				JSON.parse(await readFile(join(directory, "owned-command-business-result.json"), "utf8")),
			).toMatchObject({
				disposition: "agent_judgment_required",
				error: expect.stringContaining(reason),
				...(processHome === runtimeHomeDirectoryPath ? { nextAction: expect.stringContaining(reason) } : {}),
			});
			expect(existsSync(join(directory, "candidate-source-checkout"))).toBe(false);
			expect(existsSync(join(directory, "source-validation"))).toBe(false);
			expect(await readLocalDeploymentTargetStageRecoveryBudget(request, "candidate_bootstrap")).toBeNull();
			expect(await readLocalDeploymentTargetStageRecoveryBudget(request, "build_publication")).toBeNull();
		},
	);

	const cases = [false, true, "cancelled", "cancelled-web"] as const;
	it.for(cases)("隔离部署与分支修复接续=%s", async (repairAfterQualityFailure, testContext) => {
		const recoverWeb = repairAfterQualityFailure === "cancelled-web";
		let expectedEvidence: string[] = [];
		const outputRoot = join(repositoryRoot, "test-results", "standard-redeployment");
		await mkdir(outputRoot, { recursive: true });
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "rd-",
			fixtureRootParentDirectoryPath: outputRoot,
		});
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "source" });
		let executionDirectory = join(fixture.fixtureRootDirectoryPath, "persistent-redeployment-artifacts");
		let cleanupSupervisorReference: { workspaceId: string; executionId: string; launchNonce: string } | null = null;
		let cleanupSupervisorArtifactDirectory: string | null = null;
		await mkdir(executionDirectory);
		const socketDirectory = await mkdtemp("/tmp/kanban-redeployment-test-sockets-");
		const binaryDirectory = join(fixture.fixtureRootDirectoryPath, "bin");
		await mkdir(binaryDirectory);
		const node = join(binaryDirectory, "node");
		await copyFile(process.execPath, node);
		const npm = await realpath(join(dirname(process.execPath), "npm"));
		await symlink(npm, join(binaryDirectory, "npm"));
		const executable = join(executionDirectory, "compiled-deployment-executor.mjs");
		const deploymentCli = join(repository.repositoryPath, "deployment-cli-for-fixture.mjs");
		await writeFile(executable, executorSource);
		await writeFile(deploymentCli, deploymentCliSource);
		for (const dependency of ["better-sqlite3", "bindings", "file-uri-to-path"])
			await cp(
				await realpath(join(repositoryRoot, "node_modules", dependency)),
				join(repository.repositoryPath, "node_modules", dependency),
				{ recursive: true, dereference: true },
			);
		await mkdir(join(repository.repositoryPath, "scripts"));
		await mkdir(join(repository.repositoryPath, "web-ui"));
		await copyFile(
			join(
				repositoryRoot,
				".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs",
			),
			join(executionDirectory, LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME),
		);
		await copyFile(
			join(repositoryRoot, "scripts/promote-staged-kanban-build-output-into-distribution-directory.mjs"),
			join(repository.repositoryPath, "scripts/promote-staged-kanban-build-output-into-distribution-directory.mjs"),
		);
		await copyFile(executable, join(repository.repositoryPath, "executor-for-fixture.mjs"));
		await writeFile(
			join(repository.repositoryPath, ".gitignore"),
			"node_modules/\nweb-ui/node_modules/\ndist/\nweb-ui/dist/\n",
		);
		const packageJson = {
			name: "kanban",
			version: "0.0.0",
			type: "module",
			bin: { kanban: "dist/cli.js" },
			scripts: {
				typecheck: "node --check fixture-cli.mjs",
				"web:typecheck": "node --check fixture-cli.mjs",
				test:
					repairAfterQualityFailure && !recoverWeb
						? "node fixture-source-validation.mjs"
						: "node --check fixture-cli.mjs",
				"web:test": recoverWeb ? "node fixture-source-validation.mjs" : "node --check fixture-cli.mjs",
				lint: "node --check fixture-cli.mjs",
				build: "node fixture-build.mjs",
			},
		};
		await writeFile(join(repository.repositoryPath, "package.json"), JSON.stringify(packageJson));
		await writeFile(
			join(repository.repositoryPath, "package-lock.json"),
			JSON.stringify({ name: "kanban", version: "0.0.0", lockfileVersion: 3, packages: { "": packageJson } }),
		);
		await writeFile(
			join(repository.repositoryPath, "web-ui/package.json"),
			JSON.stringify({ name: "fixture-web", version: "0.0.0" }),
		);
		await writeFile(
			join(repository.repositoryPath, "web-ui/package-lock.json"),
			JSON.stringify({
				name: "fixture-web",
				version: "0.0.0",
				lockfileVersion: 3,
				packages: { "": { name: "fixture-web", version: "0.0.0" } },
			}),
		);
		await writeFile(
			join(repository.repositoryPath, "fixture-build.mjs"),
			`import {mkdir,copyFile,writeFile} from 'node:fs/promises'; const destination=process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY; if(!destination)throw new Error('缺少隔离构建输出'); await mkdir(destination,{recursive:true}); await copyFile('fixture-cli.mjs',destination+'/cli.js'); await copyFile('deployment-cli-for-fixture.mjs',destination+'/deployment-cli-for-fixture.mjs'); await copyFile('executor-for-fixture.mjs',destination+'/local-deployment-execution.js'); await mkdir(destination+'/web-ui',{recursive:true}); await writeFile(destination+'/web-ui/index.html','<html>隔离候选</html>');`,
		);
		await writeFile(
			join(repository.repositoryPath, "scripts/verify-notification-archive-native-runtime.mjs"),
			"process.stdout.write('隔离 ABI 夹具通过\\n');",
		);
		await writeFile(
			join(repository.repositoryPath, "scripts/verify-agent-session-pty-host-runtime-readiness.mjs"),
			`import {existsSync,writeFileSync} from 'node:fs'; import {dirname,join} from 'node:path'; import {setTimeout} from 'node:timers/promises';
const response=await fetch('http://127.0.0.1:'+process.env.KANBAN_RUNTIME_PORT+'/api/trpc/runtime.getAgentSessionPtyHostDiagnostics'); const data=(await response.json()).result.data;
const beforeRestart=process.argv.includes('--before-runtime-restart');
if(!beforeRestart&&process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY){const execution=dirname(dirname(process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY)); if(existsSync(join(execution,'fixture-interrupt-after-runtime-restart'))){writeFileSync(join(execution,'fixture-runtime-restart-effect-observed.json'),JSON.stringify(data)); await setTimeout(120000);}}
const blocked=beforeRestart&&data.fixtureContinuityBlocked; const blockingSession={workspaceId:'isolated-workspace',conversationSessionId:'active-fixture-session',processId:1,sessionTransport:'acp_stdio_subprocess'}; process.stdout.write(JSON.stringify({...data,ok:!blocked,validatedHostedSessions:[],blockingSessions:data.fixtureContinuityBlocked?[blockingSession]:[],failures:blocked?['等待隔离会话自然退出']:[]})); process.exitCode=blocked?2:0;`,
		);
		await writeFile(
			join(repository.repositoryPath, "fixture-cli.mjs"),
			`#!/usr/bin/env node
import {createServer} from 'node:http'; import {execFileSync} from 'node:child_process'; import {readFileSync,appendFileSync,existsSync,unlinkSync,writeFileSync} from 'node:fs'; import {createHash} from 'node:crypto'; import {join} from 'node:path'; import {homedir} from 'node:os'; import {setTimeout} from 'node:timers/promises';
const runtimeHome=join(homedir(),'.cline/kanban'); const args=process.argv.slice(2);
if(args[0]==='serve') { const loaded=createHash('sha256').update(readFileSync(process.argv[1])).digest('hex'); const start=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C'}}).trim();
const server=createServer((request,response)=>{response.setHeader('content-type','application/json'); const procedure=request.url.split('?')[0].split('/').pop(); let data;
if(procedure==='fixture-shutdown'&&request.method==='POST'){response.end(JSON.stringify({ok:true})); server.close(); server.closeAllConnections();return;}
if(procedure==='runtime.getAgentSessionPtyHostDiagnostics') data={runtimeIdentity:{runtimeHomeDirectoryPath:runtimeHome,runtimePort:Number(process.env.KANBAN_RUNTIME_PORT)},runtimeProcessId:process.pid,runtimeProcessStartTimeText:start,runtimeLoadedEntrypointSha256:loaded,enforcesAuthorizedUnretainableSessionHandoverBinding:true,acceptsPlannedHandoverRestartWithAuthorizedUnretainableSessions:true,fixtureContinuityBlocked:existsSync(join(runtimeHome,'fixture-blocking-session'))};
else if(procedure==='notificationIntelligence.listArchive') data={entries:[],totalCount:0,nextBeforeSequence:null}; else if(procedure==='runtime.getConfig')data={detectedCommands:['node']}; else {response.setHeader('content-type','text/html');response.end('<html>隔离服务</html>');return;}response.end(JSON.stringify({result:{data}}));}).listen(Number(process.env.KANBAN_RUNTIME_PORT),'127.0.0.1');
} else if(args[0]==='runtime'&&args[1]==='handover-restart') {
if(args.includes('--allow-interrupting-agent-sessions-not-preserved-by-agent-session-pty-host')) throw new Error('隔离标准部署禁止退回布尔中断授权');
if(existsSync(join(runtimeHome,'fixture-blocking-session'))) {
const index=args.indexOf('--authorized-unretainable-session-handover');
if(index<0||JSON.parse(args[index+1]).interruptedSessions[0]?.conversationSessionId!=='active-fixture-session') throw new Error('隔离交接缺少绑定会话中断授权');
}
const response=await fetch('http://127.0.0.1:'+process.env.KANBAN_RUNTIME_PORT+'/fixture-shutdown',{method:'POST'});
if(!(await response.json()).ok) throw new Error('隔离服务未接受交接');
} else if(args[0]==='deployment'&&args[1]==='record') {
const directory=args[args.indexOf('--execution-directory')+1];
appendFileSync(join(directory,'registration-invocations.txt'),'once\\n');
const receipt=execFileSync(process.execPath,[join(import.meta.dirname,'deployment-cli-for-fixture.mjs'),...args],{encoding:'utf8',env:process.env});
const interruptAfterRegistration=join(directory,'fixture-interrupt-after-registration');
if(existsSync(interruptAfterRegistration)){unlinkSync(join(directory,'deployment-record-receipt.json'));writeFileSync(join(directory,'fixture-registration-effect-observed.json'),receipt);await setTimeout(120000);}
process.stdout.write(receipt);
}
`,
			{ mode: 0o755 },
		);
		if (repairAfterQualityFailure)
			await writeFile(join(repository.repositoryPath, "fixture-source-validation.mjs"), "process.exitCode = 1;\n");
		let commit = repository.commitAllRepositoryFilesAtDate({
			message: "标准重部署隔离夹具",
			authorAndCommitterIsoDate: "2026-11-13T00:00:00Z",
		});
		await mkdir(join(repository.repositoryPath, "dist"));
		const publishedCli = join(repository.repositoryPath, "dist/cli.js");
		const globalCliLink = join(binaryDirectory, "kanban");
		await writeFile(publishedCli, "旧版隔离入口", { mode: 0o755 });
		if (!repairAfterQualityFailure) await symlink(publishedCli, globalCliLink);
		const runtimeHome = join(fixture.isolatedHomeDirectoryPath, ".cline/kanban");
		await mkdir(runtimeHome, { recursive: true });
		await writeFile(join(runtimeHome, "config.json"), JSON.stringify({ retained: true }));
		const retiredWriterDirectoryName = "codex-configuration-writer-bindings-and-sync";
		const retiredWriterDirectory = join(runtimeHome, retiredWriterDirectoryName);
		await mkdir(retiredWriterDirectory);
		await writeFile(join(retiredWriterDirectory, "historical-writer-record.json"), '{"retired":true}');
		const blockingSessionPath = join(runtimeHome, "fixture-blocking-session");
		const unavailableBackupEntry = join(runtimeHome, "a-temporarily-unreadable.json");
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("未取得隔离端口");
		const port = address.port;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const sessionName = `vrf-redeployment-${port}`;
		const runner = join(fixture.fixtureRootDirectoryPath, "service-runner.mjs");
		await writeFile(
			runner,
			`import {spawn} from 'node:child_process'; const child=spawn(process.env.KANBAN_3484_SERVICE_NODE_EXECUTABLE,[process.env.KANBAN_3484_SERVICE_CLI_ENTRYPOINT,'serve'],{stdio:'inherit',env:process.env});for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));child.on('exit',code=>{process.exitCode=code??1;});`,
		);
		const environment = fixture.createIsolatedChildProcessEnvironment({
			PATH: `${binaryDirectory}:${process.env.PATH}`,
			npm_config_prefix: fixture.fixtureRootDirectoryPath,
			CODEX_HOME: join(fixture.isolatedHomeDirectoryPath, ".codex"),
			CODEX_SQLITE_HOME: join(fixture.isolatedHomeDirectoryPath, ".codex"),
			TMUX_TMPDIR: socketDirectory,
			KANBAN_TASK_ID: "",
			KANBAN_TASK_CONVERSATION_SESSION_ID: "",
		});
		delete environment.TMUX;
		delete environment.TMUX_PANE;
		const isolatedTestOwnedTmuxServer = createIsolatedTestOwnedTmuxServer({
			...environment,
			KANBAN_3484_SERVICE_NODE_EXECUTABLE: node,
			KANBAN_3484_SERVICE_CLI_ENTRYPOINT: join(repository.repositoryPath, "dist/cli.js"),
			KANBAN_3484_SERVICE_REPOSITORY_DIRECTORY: repository.repositoryPath,
			KANBAN_3484_SERVICE_RUNTIME_PORT: String(port),
			KANBAN_RUNTIME_HOST: "127.0.0.1",
			KANBAN_RUNTIME_PORT: String(port),
		});
		onTestFinished(() => isolatedTestOwnedTmuxServer.cleanup());
		const defaultTmuxSocketDirectory = join(socketDirectory, `tmux-${process.getuid?.()}`);
		await mkdir(defaultTmuxSocketDirectory, { mode: 0o700 });
		// 生产入口的默认 socket 只指向 fixture 已核验归属的私有 server。
		await symlink(isolatedTestOwnedTmuxServer.socketPath, join(defaultTmuxSocketDirectory, "default"));
		async function invokePackagedCommand(entrypoint: string, commandArguments: string[]) {
			const child = children.register(
				spawn(node, [entrypoint, ...commandArguments], {
					cwd: repository.repositoryPath,
					env: environment,
					stdio: ["ignore", "pipe", "pipe"],
				}),
			);
			let stdout = "";
			let stderr = "";
			child.stdout?.on("data", (chunk) => {
				stdout += chunk.toString();
			});
			child.stderr?.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(testContext, child, {
				waitedForDescription: "等待标准重部署子进程退出",
				softDeadlineMsExpectedOnUncontendedHost: 45_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 90_000,
			});
			return { code: child.exitCode, stdout, stderr };
		}
		async function invoke(command: string, additionalArguments: string[] = []) {
			return invokePackagedCommand(executable, [
				command,
				"--execution-directory",
				executionDirectory,
				...additionalArguments,
			]);
		}
		try {
			const registered = await invokePackagedCommand(deploymentCli, [
				"register-isolated-project",
				repository.repositoryPath,
			]);
			expect(registered.code, registered.stdout + registered.stderr).toBe(0);
			const workspaceId = (JSON.parse(registered.stdout) as { workspaceId: string }).workspaceId;
			const registeredWorkspaceDirectory = join(runtimeHome, "workspaces", workspaceId);
			await mkdir(registeredWorkspaceDirectory, { recursive: true });
			if (!repairAfterQualityFailure) {
				const taskCreatedAt = Date.now();
				await writeFile(
					join(registeredWorkspaceDirectory, "board.json"),
					JSON.stringify({
						columns: [
							{
								id: "backlog",
								title: "Backlog",
								cards: [
									{
										id: "external-caller",
										createdAt: taskCreatedAt,
										updatedAt: taskCreatedAt,
										prompt: "核验同任务前序成果复用",
										baseRef: "main",
										startInPlanMode: false,
									},
								],
							},
						],
					}),
				);
				await writeFile(join(registeredWorkspaceDirectory, "sessions.json"), "{}");
				await writeFile(
					join(registeredWorkspaceDirectory, "meta.json"),
					JSON.stringify({ revision: 1, updatedAt: taskCreatedAt }),
				);
			}
			async function restartIsolatedSupervisor(interruptedEffectMarkerPath?: string) {
				const reference = JSON.parse(
					await readFile(join(executionDirectory, "independent-redeployment-supervisor-reference.json"), "utf8"),
				);
				const artifactDirectory = join(
					runtimeHome,
					"workspaces",
					workspaceId,
					"task-command-executions",
					reference.executionId,
				);
				const options = { artifactDirectory };
				const identity = JSON.parse(
					await readFile(join(artifactDirectory, `supervisor-identity-${reference.launchNonce}.json`), "utf8"),
				);
				expect(await inspectOwnedCommandSupervisor(reference, options)).toBe("running");
				expect(identity.launchNonce).toBe(reference.launchNonce);
				const observed = await readProcessIdentity(identity.pid);
				expect(hasSameProcessGeneration(observed, identity)).toBe(true);
				expect(observed?.startAndCommand).toContain(artifactDirectory);
				// 活跃派发时让监督者终止自有子进程并保存退出原件，接续才有可核验的依据。
				process.kill(identity.pid, interruptedEffectMarkerPath ? "SIGTERM" : "SIGKILL");
				await vi.waitFor(
					async () => expect(await inspectOwnedCommandSupervisor(reference, options)).toBe("exited"),
					{ timeout: 10_000 },
				);
				if (interruptedEffectMarkerPath) {
					const progress = JSON.parse(
						await readFile(join(artifactDirectory, `supervisor-progress-${reference.launchNonce}.json`), "utf8"),
					);
					expect(progress).toMatchObject({ status: "cancelled", launchNonce: reference.launchNonce });
					await expect(readFile(reference.revocationFile)).rejects.toMatchObject({ code: "ENOENT" });
					await expect(readFile(join(executionDirectory, "redeployment-revocation.json"))).rejects.toMatchObject({
						code: "ENOENT",
					});
					await rm(interruptedEffectMarkerPath);
				}
				const restarted = await invoke("start-redeployment");
				expect(restarted.code, restarted.stdout + restarted.stderr).toBe(0);
				expect(JSON.parse(restarted.stdout)).toMatchObject({
					executionId: reference.executionId,
					launchAttemptCount: reference.launchAttemptCount + 1,
				});
				const currentReference = JSON.parse(
					await readFile(join(executionDirectory, "independent-redeployment-supervisor-reference.json"), "utf8"),
				);
				expect(currentReference.launchNonce).not.toBe(reference.launchNonce);
			}
			const requestFile = join(executionDirectory, "request.json");
			const sourcePath = recoverWeb
				? repository.createLinkedWorktree({
						branchName: "retired-task",
						worktreeDirectoryName: "retired-task",
					}).worktreePath
				: repository.repositoryPath;
			await writeFile(
				requestFile,
				JSON.stringify({
					schemaVersion: 1,
					executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
					workspaceId,
					taskId: "external-caller",
					...(typeof repairAfterQualityFailure === "string"
						? {
								nonPreservableSessionInterruptionAuthorization: {
									sourceReference: "test:old-interruption",
									userRequestQuote: "仅允许旧隔离会话中断",
								},
							}
						: {}),
					originatingTaskWorktreePath: sourcePath,
					sourceCheckoutPath: sourcePath,
					candidateSourceCommit: commit,
					deploymentNodeBinaryPath: node,
					distributionDirectoryPath: join(repository.repositoryPath, "dist"),
					runtimeIdentity: {
						runtimeHomeDirectoryPath: runtimeHome,
						runtimeHost: "127.0.0.1",
						runtimePort: port,
					},
					serviceLaunch: { command: [node, runner], tmuxSessionName: sessionName },
					authorization: {
						sourceReference: "test:isolated-standard-flow",
						userRequestQuote: "只部署隔离夹具，不修改真实运行实例",
					},
				}),
			);
			const prepared = await invoke("prepare-redeployment", ["--request-file", requestFile]);
			expect(prepared.code, prepared.stdout + prepared.stderr).toBe(0);
			const preparedAnalysis = await invokePackagedCommand(deploymentCli, [
				"deployment",
				"analyze",
				"--execution-directory",
				executionDirectory,
			]);
			expect(JSON.parse(preparedAnalysis.stdout).executions[0].deploymentOutcome).toBe("prepared");
			expect(await readFile(join(repository.repositoryPath, "dist/cli.js"), "utf8")).toBe("旧版隔离入口");
			if (repairAfterQualityFailure) {
				const failedDirectory = executionDirectory;
				const startedFailure = await invoke("start-redeployment");
				expect(startedFailure.code, startedFailure.stdout + startedFailure.stderr).toBe(0);
				await vi.waitFor(
					async () =>
						expect(
							JSON.parse(await readFile(join(failedDirectory, "owned-command-business-result.json"), "utf8"))
								.disposition,
						).toBe("agent_review_ready"),
					{ timeout: 60_000 },
				);
				const failedResult = await readFile(join(failedDirectory, "owned-command-business-result.json"), "utf8");
				expect(JSON.parse(failedResult).error).toContain("源码验证真实失败");
				expect(await readFile(join(repository.repositoryPath, "dist/cli.js"), "utf8")).toBe("旧版隔离入口");
				const failedReference = JSON.parse(
					await readFile(join(failedDirectory, "independent-redeployment-supervisor-reference.json"), "utf8"),
				);
				await vi.waitFor(
					async () =>
						expect(
							await inspectOwnedCommandSupervisor(
								{
									workspaceId,
									executionId: failedReference.executionId,
									launchNonce: failedReference.launchNonce,
								},
								{
									artifactDirectory: join(
										runtimeHome,
										"workspaces",
										workspaceId,
										"task-command-executions",
										failedReference.executionId,
									),
								},
							),
						).toBe("exited"),
					{ timeout: 15_000 },
				);
				const repairBranch = "deployment-repair/external-caller-fixture";
				repository.runGit(["branch", repairBranch]);
				repository.runGit(["switch", repairBranch]);
				await writeFile(
					join(repository.repositoryPath, "fixture-source-validation.mjs"),
					"process.stdout.write('隔离源码修复验证通过\\n');\n",
				);
				if (repairAfterQualityFailure === "cancelled") {
					// 新候选修复原失败项，但后续 Web 验证失败，仍不得进入构建发布。
					packageJson.scripts["web:test"] = 'node -e "process.exitCode=1"';
					await writeFile(join(repository.repositoryPath, "package.json"), JSON.stringify(packageJson));
				}
				commit = repository.commitAllRepositoryFilesAtDate({
					message: "修复隔离部署验证",
					authorAndCommitterIsoDate: "2026-11-13T00:01:00Z",
				});
				const originalRequest = JSON.parse(
					await readFile(join(failedDirectory, "frozen-redeployment-request.json"), "utf8"),
				).request;
				if (typeof repairAfterQualityFailure === "string") {
					const cancelled = await invoke("cancel-redeployment");
					expect(cancelled.code, cancelled.stderr).toBe(0);
					const revoked = join(failedDirectory, "redeployment-revocation.json");
					const revocation = await readFile(revoked, "utf8");
					const previous = await readLocalDeploymentTargetStageRecoveryBudget(
						originalRequest,
						"candidate_bootstrap",
					);
					expect(previous?.attempts).toHaveLength(1);
					const repairedCommit = commit;
					if (recoverWeb) {
						// 模拟旧卡完成后已回收工作树，原命令目录及私有验证原件仍完整。
						await rename(sourcePath, join(fixture.fixtureRootDirectoryPath, "retired"));
						await writeFile(join(repository.repositoryPath, "release-note.md"), "更新说明");
						commit = repository.commitAllRepositoryFilesAtDate({
							message: "保留前端修复",
							authorAndCommitterIsoDate: "2026-11-13T00:02:00Z",
						});
					}
					const { worktreePath } = repository.createLinkedWorktree({
						branchName: "clean-proof",
						worktreeDirectoryName: "proof",
					});
					executionDirectory = join(fixture.fixtureRootDirectoryPath, "independent-recovery");
					await mkdir(executionDirectory);
					const taskId = "independent-recovery";
					for (const name of findActiveOptInRootTestEnvironmentVariables(environment)) delete environment[name];
					environment.KANBAN_SHARED_VALIDATION_RECEIPTS = "1";
					environment.KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR = join(runtimeHome, "fixture-receipts");
					environment.KANBAN_TASK_ID = taskId;
					environment.KANBAN_TASK_CONVERSATION_SESSION_ID = taskId;
					const timestamp = Date.now();
					const card = {
						createdAt: timestamp,
						updatedAt: timestamp,
						prompt: "隔离恢复",
						baseRef: "main",
						startInPlanMode: false,
					};
					const session = runtimeTaskSessionSummarySchema.parse({
						taskId,
						state: "running",
						agentId: "codex",
						pid: null,
						startedAt: timestamp,
						updatedAt: timestamp,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						workspacePath: worktreePath,
						runtimeSessionIncarnationId: randomUUID(),
						agentNativeConversationSessionIdentity: {
							nativeSessionId: randomUUID(),
							sourceAgentId: "codex",
							transcriptPath: null,
							observedAt: timestamp,
						},
					});
					await writeFile(
						join(registeredWorkspaceDirectory, "board.json"),
						JSON.stringify({
							columns: [
								{ id: "trash", title: "Done", cards: [{ ...card, id: originalRequest.taskId }] },
								{
									id: "in_progress",
									title: "Running",
									cards: [{ ...card, id: taskId, mainTaskConversationSessionId: taskId }],
								},
							],
						}),
					);
					await writeFile(
						join(registeredWorkspaceDirectory, "sessions.json"),
						JSON.stringify({ [taskId]: session }),
					);
					await writeFile(
						join(registeredWorkspaceDirectory, "meta.json"),
						JSON.stringify({ revision: 1, updatedAt: timestamp }),
					);
					const request = {
						...originalRequest,
						taskId,
						executionId: randomUUID(),
						candidateSourceCommit: commit,
						sourceCheckoutPath: repository.repositoryPath,
						originatingTaskWorktreePath: worktreePath,
						recoveryEvidenceCheckoutPath: worktreePath,
						sourceValidationProfile: "full_before_publication",
						nonPreservableSessionInterruptionAuthorization: undefined,
						authorization: { sourceReference: "test:independent", userRequestQuote: "仅授权新隔离执行" },
					};
					const file = join(executionDirectory, "request.json");
					await writeFile(file, JSON.stringify(request));
					const preparedNext = await invoke("prepare-redeployment", ["--request-file", file]);
					expect(preparedNext.code, preparedNext.stderr).toBe(0);
					const observe = async () => {
						const result = await invoke("observe-redeployment");
						expect(result.code, result.stderr).toBe(0);
						return JSON.parse(result.stdout);
					};
					expect((await observe()).recoveryEvidenceReady).toBe(false);
					if (recoverWeb) {
						const ancestor = repository.createLinkedWorktree({
							branchName: "web-proof",
							worktreeDirectoryName: "web-proof",
							startPoint: repairedCommit,
						});
						const webGreen = await writeRecoveryTrain(
							ancestor.worktreePath,
							environment,
							undefined,
							worktreePath,
						);
						expect((await observe()).recoveryEvidenceReady).toBe(true);
						await recordSharedValidationReceipt({
							env: environment,
							repositoryPath: worktreePath,
							subtreeScope: "full-tree",
							suiteScope: "web:test",
							argv: ["npm", "run", "web:test:full"],
							status: "failed",
							exitCode: 1,
							producerKind: "manual-check",
							startedAtIso: webGreen.startedAtIso,
							concludedAtIso: webGreen.concludedAtIso,
							stdoutContent: "同刻红灯",
							stderrContent: "",
						});
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						// 远端交回重写了 SHA，列车仍可按相同 Web 指纹明确采用同仓的修复收据。
						const rewritten = repository
							.runGit(["commit-tree", webGreen.treeOid, "-m", "同树重写"])
							.stdout.trim();
						const rebased = repository.createLinkedWorktree({
							branchName: "rewritten",
							worktreeDirectoryName: "rewritten",
							startPoint: rewritten,
						});
						await writeRecoveryTrain(rebased.worktreePath, environment, undefined, worktreePath);
						const proof = await observe();
						expect(proof.recoveryEvidenceReady).toBe(true);
						expectedEvidence = [
							...(previous?.consumedRecoveryEvidence ?? []),
							JSON.stringify(["unclassified_failure", "candidate_bootstrap", proof.evidenceSha256]),
						];
					} else {
						await writeRecoveryTrain(worktreePath, environment, new Date(1).toISOString());
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						const green = await writeRecoveryTrain(worktreePath, environment);
						environment.KANBAN_3484_SERVICE_RUNTIME_PORT = String(port);
						environment.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY = join(failedDirectory, "dist");
						environment.KANBAN_LOCAL_DEPLOYMENT_STAGE = "runtime_restart";
						environment.KANBAN_UNKNOWN_ROOT_TEST_OPTION = "1";
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						delete environment.KANBAN_UNKNOWN_ROOT_TEST_OPTION;
						const ready = await observe();
						expect(ready.recoveryEvidenceReady, JSON.stringify(ready)).toBe(true);
						delete environment.KANBAN_3484_SERVICE_RUNTIME_PORT;
						delete environment.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY;
						delete environment.KANBAN_LOCAL_DEPLOYMENT_STAGE;
						expect(existsSync(join(executionDirectory, "candidate-source-checkout"))).toBe(false);
						const scope = { workspaceId, workspacePath: repository.repositoryPath };
						const stops = createTaskConversationSessionOperationStore(
							join(runtimeHome, "task-conversation-session-operations"),
						);
						await stops.recordExplicitStopMarkers(scope, [taskId]);
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						expect(existsSync(join(executionDirectory, "redeployment-revocation.json"))).toBe(false);
						await stops.clearExplicitStopMarker(scope, taskId);
						const ownerPath = join(failedDirectory, "source-validation/source-validation-preparation-owner.json");
						await writeFile(ownerPath, JSON.stringify({ processId: process.pid }), { flag: "wx" });
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await rm(ownerPath);
						const referencePath = join(failedDirectory, "independent-redeployment-supervisor-reference.json");
						const referenceBytes = await readFile(referencePath);
						await writeFile(
							referencePath,
							JSON.stringify({
								...failedReference,
								launchAttemptCount: 2,
								previousLaunchNonces: [randomUUID()],
							}),
						);
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await writeFile(referencePath, referenceBytes);
						const records = join(registeredWorkspaceDirectory, "task-command-executions.json");
						const registration = taskCommandExecutionRecordSchema.parse({
							...failedReference,
							workspaceId,
							taskId: originalRequest.taskId,
							idempotencyKey: `local-redeployment:${originalRequest.executionId}`,
							taskIncarnationCreatedAtEpochMs: timestamp,
							originatingConversationSessionId: originalRequest.taskId,
							originatingNativeSessionId: randomUUID(),
							originatingRuntimeSessionIncarnationId: null,
							worktreeIdentity: { realPath: sourcePath, device: 1, inode: 1, createdAtEpochMs: timestamp },
							specification: JSON.parse(
								await readFile(join(failedDirectory, "owned-command-specification.json"), "utf8"),
							),
							materialSha256: "f".repeat(64),
							custodianRuntimeProcessInstanceId: randomUUID(),
							createdAtEpochMs: timestamp,
							updatedAtEpochMs: timestamp,
							launchState: "exited",
							revokedAtEpochMs: timestamp,
							revokedLaunchAttemptCount: 1,
							revokedResultWriteAttemptCount: null,
							businessDisposition: "agent_review_ready",
							progress: null,
							recovery: null,
							lastRecoveryEvidenceSha256: null,
							unchangedRecoveryAttemptCount: 0,
							nextRecoveryAtEpochMs: null,
							parkOwned: false,
							logicalResultCount: 1,
							resultDelivery: null,
							cancellationObservation: null,
						});
						await writeFile(records, JSON.stringify([{ ...registration, launchNonce: randomUUID() }]));
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await writeFile(records, JSON.stringify([registration]));
						expect(await observe()).toEqual(ready);
						const priorNonce = randomUUID();
						const artifactRoot = join(
							registeredWorkspaceDirectory,
							"task-command-executions",
							registration.executionId,
						);
						await writeFile(
							join(artifactRoot, `supervisor-launch-aborted-${priorNonce}.json`),
							JSON.stringify({
								launchNonce: priorNonce,
								phase: "supervisor_spawn_not_invoked",
							}),
						);
						await writeFile(referencePath, JSON.stringify({ ...failedReference, launchNonce: priorNonce }));
						await writeFile(
							records,
							JSON.stringify([{ ...registration, launchAttemptCount: 2, previousLaunchNonces: [priorNonce] }]),
						);
						expect(await observe()).toEqual(ready);
						await rm(referencePath);
						expect(await observe()).toEqual(ready);
						await writeFile(referencePath, referenceBytes);
						const externalLog = join(fixture.fixtureRootDirectoryPath, "copied-standard-result");
						const oldResult = join(failedDirectory, "owned-command-business-result.json");
						await rename(oldResult, externalLog);
						await symlink(externalLog, oldResult);
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await rm(oldResult);
						await rename(externalLog, oldResult);
						const sessionsPath = join(registeredWorkspaceDirectory, "sessions.json");
						const sessions = await readFile(sessionsPath);
						await writeFile(
							sessionsPath,
							JSON.stringify({ [taskId]: { ...session, runtimeSessionIncarnationId: randomUUID() } }),
						);
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await writeFile(sessionsPath, sessions);
						const empty = repository.createLinkedWorktree({
							branchName: "empty-proof",
							worktreeDirectoryName: "empty-proof",
							startPoint: originalRequest.candidateSourceCommit,
						});
						const workingDirectoryPath = empty.worktreePath;
						repository.runGit(["commit", "--allow-empty", "-m", "仅更新提交"], { workingDirectoryPath });
						const emptyCommit = repository.runGit(["rev-parse", "HEAD"], { workingDirectoryPath }).stdout.trim();
						await writeRecoveryTrain(workingDirectoryPath, environment);
						const other = fixture.createNonBareRepository({ repositoryDirectoryName: "unrelated" });
						const unrelated = repository.runGit(["commit-tree", green.treeOid, "-m", "无关根提交"]).stdout.trim();
						const unrelatedTree = repository.createLinkedWorktree({
							branchName: "disjoint",
							worktreeDirectoryName: "disjoint",
							startPoint: unrelated,
						});
						await writeRecoveryTrain(unrelatedTree.worktreePath, environment);
						const variants = [
							{ authorization: originalRequest.authorization },
							{ authorization: originalRequest.nonPreservableSessionInterruptionAuthorization },
							{
								nonPreservableSessionInterruptionAuthorization:
									originalRequest.nonPreservableSessionInterruptionAuthorization,
							},
							{ candidateSourceCommit: unrelated, recoveryEvidenceCheckoutPath: unrelatedTree.worktreePath },
							{ candidateSourceCommit: emptyCommit, recoveryEvidenceCheckoutPath: workingDirectoryPath },
							{ recoveryEvidenceCheckoutPath: other.repositoryPath },
							{ recoveryEvidenceCheckoutPath: repository.repositoryPath },
							{ sourceValidationProfile: "fast_then_background" },
							{ runtimeIdentity: { ...request.runtimeIdentity, runtimeHost: "localhost" } },
						];
						const nextDirectory = executionDirectory;
						for (const variant of variants) {
							executionDirectory = join(fixture.fixtureRootDirectoryPath, randomUUID());
							await writeFile(file, JSON.stringify({ ...request, ...variant, executionId: randomUUID() }));
							const result = await invoke("prepare-redeployment", ["--request-file", file]);
							if (variant.sourceValidationProfile === "fast_then_background") {
								expect(result.code).toBe(1);
								expect(result.stdout + result.stderr).toContain("普通发布必须完整前验");
								continue;
							}
							expect(result.code, result.stderr).toBe(0);
							expect((await observe()).recoveryEvidenceReady, JSON.stringify(variant)).toBe(false);
						}
						executionDirectory = nextDirectory;
						await writeFile(file, JSON.stringify(request));
						const latestGreen = await writeRecoveryTrain(worktreePath, environment);
						expect(await observe()).toEqual(ready);
						const origin = fixture.createBareRepository({ repositoryDirectoryName: "isolated-public.git" });
						repository.runGit(["remote", "add", "origin", origin.repositoryPath]);
						repository.runGit(["push", "origin", originalRequest.candidateSourceCommit + ":refs/heads/main"]);
						await enablePublicFirst(
							repository.repositoryPath,
							(await publicDestination(repository.repositoryPath)).fingerprint,
						);
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						repository.runGit(["push", "origin", "HEAD:refs/heads/main"]);
						const refreshed = await invoke("prepare-redeployment", ["--request-file", file]);
						expect(refreshed.code, refreshed.stderr).toBe(0);
						await writeFile(latestGreen.stdoutPath, "篡改");
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await writeFile(latestGreen.stdoutPath, "隔离列车");
						expect(await observe()).toEqual(ready);
						const reportPath = join(
							failedDirectory,
							"source-validation/source-validation-evidence-reuse-report.json",
						);
						const report = await readFile(reportPath, "utf8");
						const failed = JSON.parse(report).sourceValidationCheckResults.at(-1);
						expect(failed.name).toBe("runtime-tests");
						for (const [path, invalid] of [
							[failed.stderrPath, "篡改"],
							[failed.nativeSupervisionPath, "{}"],
							[reportPath, report.replace(failed.launchToken, randomUUID())],
							[revoked, revocation.replace("explicit_redeployment_cancel", "persistent_explicit_session_stop")],
						]) {
							const saved = await readFile(path);
							await writeFile(path, invalid);
							expect((await observe()).recoveryEvidenceReady, path).toBe(false);
							await writeFile(path, saved);
						}
						const publication = join(failedDirectory, "publication-runtime-baseline.json");
						await writeFile(publication, "{}");
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await rm(publication);
						const manual = (status: "passed" | "failed") =>
							recordSharedValidationReceipt({
								repositoryPath: worktreePath,
								env: environment,
								subtreeScope: "full-tree",
								suiteScope: "root-tests",
								argv: ["npm", "run", "test"],
								status,
								exitCode: status === "passed" ? 0 : 1,
								producerKind: "manual-check",
								startedAtIso: new Date().toISOString(),
								concludedAtIso: new Date().toISOString(),
								stdoutContent: "独立检查",
								stderrContent: "",
							});
						await manual("passed");
						expect(await observe()).toEqual(ready);
						await manual("failed");
						await manual("passed");
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						await writeRecoveryTrain(worktreePath, environment);
						expect(await observe()).toEqual(ready);
						expect(await readLocalDeploymentTargetStageRecoveryBudget(request, "candidate_bootstrap")).toEqual(
							previous,
						);
						const next = await invoke("run-redeployment");
						expect(next.code, next.stdout + next.stderr).toBe(2);
						expect(JSON.parse(next.stdout)).toMatchObject({
							disposition: "agent_review_ready",
							error: expect.stringContaining("源码验证真实失败"),
						});
						const budget = await readLocalDeploymentTargetStageRecoveryBudget(request, "candidate_bootstrap");
						expect(budget?.attempts).toHaveLength(2);
						expect(budget?.attempts.at(-1)?.recoveryEvidenceSha256).toBe(ready.evidenceSha256);
						expect(budget?.blockingFailure?.originalErrorReference).toContain(executionDirectory);
						const permitPath = join(executionDirectory, "interruption.json");
						await writeFile(
							permitPath,
							JSON.stringify(originalRequest.nonPreservableSessionInterruptionAuthorization),
						);
						const rejected = await invoke("authorize-redeployment-session-interruption", [
							"--authorization-file",
							permitPath,
						]);
						expect(rejected.code).not.toBe(0);
						expect(rejected.stderr + rejected.stdout).toContain("不能复用已撤销部署的授权来源");
						await writeFile(
							permitPath,
							JSON.stringify({ sourceReference: "test:new-permission", userRequestQuote: "仅授权新隔离会话" }),
						);
						expect(
							(await invoke("authorize-redeployment-session-interruption", ["--authorization-file", permitPath]))
								.code,
						).toBe(0);
						const newReport = JSON.parse(
							await readFile(
								join(executionDirectory, "source-validation/source-validation-evidence-reuse-report.json"),
								"utf8",
							),
						);
						expect(newReport.sourceValidationCheckResults.at(-1)).toMatchObject({
							name: "web-tests",
							decision: "quality_validation_failed",
						});
						expect((await observe()).recoveryEvidenceReady).toBe(false);
						expect(await readFile(revoked, "utf8")).toBe(revocation);
						expect(await readFile(join(failedDirectory, "owned-command-business-result.json"), "utf8")).toBe(
							failedResult,
						);
						expect(await readFile(publishedCli, "utf8")).toBe("旧版隔离入口");
						return;
					}
				} else {
					executionDirectory = join(fixture.fixtureRootDirectoryPath, "repaired-deployment-artifacts");
					await mkdir(executionDirectory);
					const repairedRequestFile = join(executionDirectory, "request.json");
					await writeFile(
						repairedRequestFile,
						JSON.stringify({ ...originalRequest, executionId: randomUUID(), candidateSourceCommit: commit }),
					);
					const repairedPreparation = await invoke("prepare-redeployment", [
						"--request-file",
						repairedRequestFile,
						"--repair-of-execution-directory",
						failedDirectory,
						"--deployment-branch",
						repairBranch,
					]);
					expect(repairedPreparation.code, repairedPreparation.stdout + repairedPreparation.stderr).toBe(0);
					expect(JSON.parse(repairedPreparation.stdout).repairContinuation.repairAttemptNumber).toBe(1);
					expect(await readFile(join(failedDirectory, "owned-command-business-result.json"), "utf8")).toBe(
						failedResult,
					);
				}
			}
			if (!repairAfterQualityFailure) {
				const previousCli = join(repository.repositoryPath, "dist/cli.js");
				await writeFile(
					previousCli,
					(await readFile(join(repository.repositoryPath, "fixture-cli.mjs"), "utf8")) + "\n// 原实例入口\n",
				);
				await writeFile(blockingSessionPath, "等待自然退出");
				await writeFile(join(executionDirectory, "fixture-interrupt-after-registration"), "模拟登记回执写入中断");
				if (process.getuid?.() !== 0) {
					await writeFile(unavailableBackupEntry, "{}");
					await chmod(unavailableBackupEntry, 0o000);
				}
				children.register(
					spawn(node, [previousCli, "serve"], {
						env: { ...environment, KANBAN_RUNTIME_PORT: String(port) },
						stdio: "ignore",
					}),
				);
				await vi.waitFor(
					async () => {
						expect(
							(await fetch("http://127.0.0.1:" + port + "/api/trpc/runtime.getAgentSessionPtyHostDiagnostics"))
								.ok,
						).toBe(true);
					},
					{ timeout: 10_000 },
				);
			}
			const executed = recoverWeb
				? await invoke("redeploy", ["--request-file", join(executionDirectory, "request.json")])
				: await invoke("start-redeployment");
			expect(executed.code, executed.stdout + executed.stderr).toBe(0);
			if (!repairAfterQualityFailure) {
				const continuityPath = join(executionDirectory, "session-continuity-preflight.json");
				await vi.waitFor(
					async () => {
						expect(JSON.parse(await readFile(continuityPath, "utf8"))).toMatchObject({
							status: "blocked",
							blockingSessions: [{ conversationSessionId: "active-fixture-session" }],
						});
						await readFile(join(executionDirectory, "candidate-build-receipt.json"));
					},
					{ timeout: 45_000 },
				);
				// 模拟文件已发布、CLI 权限未完整恢复，且全局链接指向正确路径。
				await cp(join(executionDirectory, "candidate-source-checkout", "dist"), dirname(publishedCli), {
					recursive: true,
				});
				await chmod(publishedCli, 0o644);
				const previousExecutionDirectory = executionDirectory;
				const nextExecutionDirectory = join(fixture.fixtureRootDirectoryPath, "same-candidate-redeployment");
				await mkdir(nextExecutionDirectory);
				const nextRequest = join(nextExecutionDirectory, "request.json");
				const previousRequest = JSON.parse(await readFile(requestFile, "utf8"));
				await writeFile(
					nextRequest,
					JSON.stringify({
						...previousRequest,
						executionId: "132609d8-7508-4bdc-b202-1d7bd7da8a14",
						previousDeploymentExecution: {
							executionId: previousRequest.executionId,
							executionDirectory: previousExecutionDirectory,
						},
					}),
				);
				const invokeNext = (operation: string, args: string[] = []) =>
					invokePackagedCommand(executable, [operation, "--execution-directory", nextExecutionDirectory, ...args]);
				const preparedNext = await invokeNext("prepare-redeployment", ["--request-file", nextRequest]);
				expect(preparedNext.code, preparedNext.stdout + preparedNext.stderr).toBe(0);
				const nextStarted = await invokeNext("start-redeployment");
				expect(nextStarted.code, nextStarted.stdout + nextStarted.stderr).toBe(0);
				try {
					await vi.waitFor(
						async () => {
							const reuse = JSON.parse(
								await readFile(join(nextExecutionDirectory, "candidate-build-reuse-observation.json"), "utf8"),
							);
							expect(reuse).toMatchObject({ status: "candidate_distribution_reused" });
							await readFile(join(nextExecutionDirectory, "candidate-build-receipt.json"));
						},
						{ timeout: 30_000 },
					);
					const nextValidation = JSON.parse(
						await readFile(
							join(nextExecutionDirectory, "source-validation", "source-validation-evidence-reuse-report.json"),
							"utf8",
						),
					);
					expect(
						nextValidation.sourceValidationCheckResults.map((result: { decision: string }) => result.decision),
					).toEqual(Array(5).fill("reused_source_evidence"));
					const nextOriginals = await readdir(join(nextExecutionDirectory, "standard-command-originals"));
					expect(nextOriginals.filter((name) => name.startsWith("production-build-"))).toHaveLength(0);
					expect(nextOriginals.filter((name) => name.startsWith("candidate-native-abi-"))).toHaveLength(1);
				} finally {
					const canceled = await invokeNext("cancel-redeployment");
					expect(canceled.code, canceled.stdout + canceled.stderr).toBe(0);
				}
				const blockedAnalysis = await invokePackagedCommand(deploymentCli, [
					"deployment",
					"analyze",
					"--execution-directory",
					executionDirectory,
				]);
				expect(JSON.parse(blockedAnalysis.stdout).executions[0]).toMatchObject({
					operationalProgress: {
						sessionContinuityPreflight: { status: "blocked", recoveryCondition: expect.any(String) },
						sourceValidation: {
							reusedSourceValidationCheckCount: 0,
							executedMissingSourceValidationCheckCount: 5,
						},
					},
				});
				await expect(
					readFile(join(executionDirectory, "runtime-state-backup-progress.json")),
				).rejects.toMatchObject({ code: "ENOENT" });
				const originalSupervisor = JSON.parse(
					await readFile(join(executionDirectory, "independent-redeployment-supervisor-reference.json"), "utf8"),
				);
				const supervisorDirectory = join(
					runtimeHome,
					"workspaces",
					workspaceId,
					"task-command-executions",
					originalSupervisor.executionId,
				);
				await vi.waitFor(
					async () => {
						const progress = JSON.parse(
							await readFile(
								join(supervisorDirectory, `supervisor-progress-${originalSupervisor.launchNonce}.json`),
								"utf8",
							),
						);
						expect(progress).toMatchObject({ status: "machine_evidence_pending", ownedProcesses: [] });
					},
					{ timeout: 20_000 },
				);
				await restartIsolatedSupervisor();
				const authorizationFile = join(executionDirectory, "session-interruption-approval.json");
				const restartInterruption = join(executionDirectory, "fixture-interrupt-after-runtime-restart");
				await writeFile(restartInterruption, "模拟监听换代后、重启验收回执落盘前中断");
				const interruptionAuthorization = {
					sourceReference: "test:isolated-session-interruption",
					userRequestQuote: "允许中断无法跨重启保留的隔离会话",
				};
				await writeFile(authorizationFile, JSON.stringify(interruptionAuthorization));
				const approved = await invoke("authorize-redeployment-session-interruption", [
					"--authorization-file",
					authorizationFile,
				]);
				expect(approved.code, approved.stdout + approved.stderr).toBe(0);
				expect(JSON.parse(approved.stdout).authorization).toEqual(interruptionAuthorization);
				if (process.getuid?.() !== 0) {
					await vi.waitFor(
						async () => {
							const progress = JSON.parse(
								await readFile(join(executionDirectory, "runtime-state-backup-progress.json"), "utf8"),
							);
							expect(progress.pendingEntries).toContainEqual(
								expect.objectContaining({ entryName: "a-temporarily-unreadable.json" }),
							);
							await readFile(join(executionDirectory, "preserved-runtime-state/config.json"));
						},
						{ timeout: 55_000 },
					);
					await chmod(unavailableBackupEntry, 0o600);
				}
				const restartEffectPath = join(executionDirectory, "fixture-runtime-restart-effect-observed.json");
				// 恢复备份后还要等待监督器复查、交接和进程冷启动。桩写入该事件后才开始 120 秒的中断窗口。
				await vi.waitFor(() => readFile(restartEffectPath, "utf8").then(JSON.parse), { timeout: 110_000 });
				const restartEffect = JSON.parse(await readFile(restartEffectPath, "utf8"));
				const restartBaseline = JSON.parse(
					await readFile(join(executionDirectory, "runtime-restart-target-baseline.json"), "utf8"),
				).runtimeBefore;
				expect([restartEffect.runtimeProcessId, restartEffect.runtimeProcessStartTimeText]).not.toEqual([
					restartBaseline.processId,
					restartBaseline.processStartTimeText,
				]);
				expect(restartEffect.runtimeLoadedEntrypointSha256).toBe(
					createHash("sha256")
						.update(await readFile(join(repository.repositoryPath, "dist/cli.js")))
						.digest("hex"),
				);
				await expect(readFile(join(executionDirectory, "runtime-restart-acceptance.json"))).rejects.toMatchObject({
					code: "ENOENT",
				});
				await restartIsolatedSupervisor(restartInterruption);
				const registrationEffectPath = join(executionDirectory, "fixture-registration-effect-observed.json");
				await vi.waitFor(() => readFile(registrationEffectPath, "utf8").then(JSON.parse), { timeout: 55_000 });
				expect(
					JSON.parse(await readFile(join(executionDirectory, "runtime-restart-acceptance.json"), "utf8")).runtime,
				).toMatchObject({
					runtimeProcessId: restartEffect.runtimeProcessId,
					runtimeProcessStartTimeText: restartEffect.runtimeProcessStartTimeText,
				});
				const registrationEffect = JSON.parse(await readFile(registrationEffectPath, "utf8"));
				const verificationState = await readFile(join(runtimeHome, "post-deploy-verification-state.json"), "utf8");
				const marker = await readFile(join(runtimeHome, "last-deployed-source-commit.json"), "utf8");
				await expect(readFile(join(executionDirectory, "deployment-record-receipt.json"))).rejects.toMatchObject({
					code: "ENOENT",
				});
				await restartIsolatedSupervisor(join(executionDirectory, "fixture-interrupt-after-registration"));
				await vi.waitFor(
					async () =>
						expect(
							JSON.parse(await readFile(join(executionDirectory, "deployment-record-receipt.json"), "utf8")),
						).toMatchObject({
							deploymentId: registrationEffect.deploymentId,
							registrationReceiptRecoveredFromPersistedGroup: true,
						}),
					{ timeout: 55_000 },
				);
				expect(await readFile(join(runtimeHome, "post-deploy-verification-state.json"), "utf8")).toBe(
					verificationState,
				);
				expect(await readFile(join(runtimeHome, "last-deployed-source-commit.json"), "utf8")).toBe(marker);
				expect(
					(await readdir(join(executionDirectory, "standard-command-originals"))).filter((name) =>
						name.startsWith("handover-restart-"),
					),
				).toHaveLength(1);
			}
			await vi.waitFor(
				async () =>
					expect(
						JSON.parse(await readFile(join(executionDirectory, "owned-command-business-result.json"), "utf8"))
							.analysis?.deploymentOutcome,
					).toBe("succeeded"),
				{ timeout: 100_000, interval: 200 },
			);
			if (recoverWeb) {
				const recovered = JSON.parse(await readFile(join(executionDirectory, "request.json"), "utf8"));
				const budget = await readLocalDeploymentTargetStageRecoveryBudget(recovered, "candidate_bootstrap");
				expect(budget?.attempts).toHaveLength(2);
				expect(budget?.blockingFailure).toBeNull();
				expect(budget?.consumedRecoveryEvidence).toEqual(expectedEvidence);
			}
			expect(await realpath(globalCliLink)).toBe(await realpath(publishedCli));
			expect(await readFile(join(executionDirectory, "fixture-probes"), "utf8")).toContain(
				"dependencies\nbrowser\ndependencies\nbrowser\n",
			);
			const publicationCommandOriginals = await readdir(join(executionDirectory, "standard-command-originals"));
			expect(publicationCommandOriginals.filter((name) => name.startsWith("promote-bound-candidate-"))).toHaveLength(
				1,
			);
			expect(
				publicationCommandOriginals.filter((name) => name.startsWith("preserve-global-cli-link-")),
			).toHaveLength(repairAfterQualityFailure ? 1 : 0);
			const sourceValidationPlan = JSON.parse(
				await readFile(join(executionDirectory, "frozen-source-validation-plan.json"), "utf8"),
			) as { commands: Array<{ name: string; argv: string[] }> };
			expect(sourceValidationPlan.commands.map((command) => command.argv.slice(-2))).toEqual([
				["run", "typecheck"],
				["run", "web:typecheck"],
				["run", "test"],
				["run", "web:test"],
				["run", "lint"],
			]);
			const reference = JSON.parse(
				await readFile(join(executionDirectory, "independent-redeployment-supervisor-reference.json"), "utf8"),
			);
			cleanupSupervisorReference = {
				workspaceId,
				executionId: reference.executionId,
				launchNonce: reference.launchNonce,
			};
			cleanupSupervisorArtifactDirectory = join(
				runtimeHome,
				`workspaces/${workspaceId}/task-command-executions`,
				reference.executionId,
				"post-process-exit-cleanup",
				reference.launchNonce,
				"dispatch-1",
			);
			await vi.waitFor(
				async () =>
					expect(
						JSON.parse(
							await readFile(
								join(
									runtimeHome,
									`workspaces/${workspaceId}/task-command-executions`,
									reference.executionId,
									`supervisor-progress-${reference.launchNonce}.json`,
								),
								"utf8",
							),
						).status,
					).toBe("exited"),
				{ timeout: 15_000 },
			);
			const repeated = await invoke("start-redeployment");
			expect(repeated.code, repeated.stdout + repeated.stderr).toBe(0);
			expect(await readFile(join(executionDirectory, "registration-invocations.txt"), "utf8")).toBe(
				"once\n".repeat(repairAfterQualityFailure ? 1 : 2),
			);
			const awaitedCleanupSupervisorReference = cleanupSupervisorReference;
			const awaitedCleanupSupervisorArtifactDirectory = cleanupSupervisorArtifactDirectory;
			await vi.waitFor(
				async () =>
					expect(
						await inspectOwnedCommandSupervisor(awaitedCleanupSupervisorReference, {
							artifactDirectory: awaitedCleanupSupervisorArtifactDirectory,
						}),
					).toBe("exited"),
				{ timeout: 15_000 },
			);
			const receiptPath = join(executionDirectory, "deployment-record-receipt.json");
			const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
			expect(receipt.workspaceId).toBe(workspaceId);
			expect(receipt.workspacePath).toBe(repository.repositoryPath);
			expect(receipt.sourceCheckoutPath).toBe(join(executionDirectory, "candidate-source-checkout"));
			const markerPath = join(runtimeHome, "last-deployed-source-commit.json");
			const marker = await readFile(markerPath, "utf8");
			const verificationStatePath = join(runtimeHome, "post-deploy-verification-state.json");
			const verificationState = await readFile(verificationStatePath, "utf8");
			const recovered = await invoke("recover-deployment-record");
			expect(recovered.code, recovered.stdout + recovered.stderr).toBe(0);
			expect(JSON.parse(await readFile(receiptPath, "utf8"))).toEqual(receipt);
			// 模拟正式建组已接受、回执原件尚未落盘的中断；恢复不能重算历史统计或另建组。
			await rm(receiptPath);
			const recoveredWithoutReceipt = await invoke("recover-deployment-record");
			expect(recoveredWithoutReceipt.code, recoveredWithoutReceipt.stdout + recoveredWithoutReceipt.stderr).toBe(0);
			expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
				deploymentId: receipt.deploymentId,
				workspaceId,
				deployedSourceCommit: commit,
				registrationReceiptRecoveredFromPersistedGroup: true,
				originalRegistrationStatistics: null,
			});
			expect(await readFile(markerPath, "utf8")).toBe(marker);
			expect(await readFile(verificationStatePath, "utf8")).toBe(verificationState);
			expect(JSON.parse(verificationState).deploymentGroups).toHaveLength(1);
			const standardCommandOriginals = await readdir(join(executionDirectory, "standard-command-originals"));
			expect(standardCommandOriginals.filter((name) => name.startsWith("production-build-"))).toHaveLength(1);
			expect(standardCommandOriginals.filter((name) => name.startsWith("promote-bound-candidate-"))).toHaveLength(1);
			expect(
				standardCommandOriginals.filter((name) => name.startsWith("start-bound-service-in-new-tmux-window-")),
			).toHaveLength(1);
			expect(
				JSON.parse(await readFile(join(executionDirectory, "owned-command-business-result.json"), "utf8"))
					.disposition,
			).toBe("agent_review_ready");
			expect(await readFile(join(executionDirectory, "preserved-runtime-state/config.json"), "utf8")).toContain(
				"retained",
			);
			const runtimeStateBackupReceipt = JSON.parse(
				await readFile(join(executionDirectory, "runtime-state-backup-receipt.json"), "utf8"),
			);
			const ownedCommandSpecification = JSON.parse(
				await readFile(join(executionDirectory, "owned-command-specification.json"), "utf8"),
			);
			expect(ownedCommandSpecification.ownerSessionInterruptPolicy).toBe("preserve_execution");
			if (!repairAfterQualityFailure)
				expect(
					JSON.parse(await readFile(join(executionDirectory, "before-runtime-restart.json"), "utf8")),
				).toMatchObject({
					blockingSessions: [{ conversationSessionId: "active-fixture-session" }],
					nonPreservableSessionInterruptionAuthorization: {
						sourceReference: "test:isolated-session-interruption",
					},
				});
			expect(runtimeStateBackupReceipt.preservedInPlaceOrTransientEndpoints).toContain(retiredWriterDirectory);
			expect(await readdir(join(executionDirectory, "preserved-runtime-state"))).not.toContain(
				retiredWriterDirectoryName,
			);
			expect(await readFile(join(retiredWriterDirectory, "historical-writer-record.json"), "utf8")).toBe(
				'{"retired":true}',
			);
		} catch (error) {
			const failureEvidenceDirectory = await mkdtemp(join(outputRoot, "retained-failure-evidence-"));
			try {
				await cp(executionDirectory, join(failureEvidenceDirectory, "redeployment-execution"), {
					recursive: true,
					filter: (source) => source !== join(executionDirectory, "candidate-source-checkout"),
				});
				await cp(join(runtimeHome, "workspaces"), join(failureEvidenceDirectory, "runtime-workspaces"), {
					recursive: true,
					filter: (source) => !source.endsWith(".pending"),
				});
			} catch (captureError) {
				await writeFile(join(failureEvidenceDirectory, "evidence-capture-error.txt"), String(captureError));
			}
			if (existsSync(node) && existsSync(executable)) {
				await invoke("cancel-redeployment").catch(() => undefined);
			}
			throw new Error(`标准重部署隔离验收失败，阶段与监督原件：${failureEvidenceDirectory}`, { cause: error });
		} finally {
			const runtimeUrl = `http://127.0.0.1:${port}`;
			const runtime = await fetch(`${runtimeUrl}/api/trpc/runtime.getAgentSessionPtyHostDiagnostics`, {
				signal: AbortSignal.timeout(1_000),
			})
				.then((response) => response.json())
				.catch(() => null);
			const fixtureRuntime = (
				runtime as {
					result?: {
						data?: {
							runtimeIdentity?: { runtimeHomeDirectoryPath?: string; runtimePort?: number };
							runtimeProcessId?: number;
						};
					};
				} | null
			)?.result?.data;
			const listeningProcess =
				fixtureRuntime?.runtimeIdentity?.runtimeHomeDirectoryPath === runtimeHome &&
				fixtureRuntime.runtimeIdentity.runtimePort === port &&
				typeof fixtureRuntime.runtimeProcessId === "number"
					? await readProcessIdentity(fixtureRuntime.runtimeProcessId)
					: null;
			if (listeningProcess?.startAndCommand.includes(fixture.fixtureRootDirectoryPath))
				await fetch(`${runtimeUrl}/fixture-shutdown`, {
					method: "POST",
					signal: AbortSignal.timeout(1_000),
				}).catch(() => undefined);
			isolatedTestOwnedTmuxServer.cleanup();
			await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
			if (listeningProcess)
				await vi.waitFor(
					async () => {
						expect(
							hasSameProcessGeneration(await readProcessIdentity(listeningProcess.pid), listeningProcess),
						).toBe(false);
						await expect(fetch(runtimeUrl, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
					},
					{ timeout: 10_000 },
				);
			if (cleanupSupervisorReference && cleanupSupervisorArtifactDirectory) {
				const reference = cleanupSupervisorReference;
				const artifactDirectory = cleanupSupervisorArtifactDirectory;
				await cancelOwnedCommandProcesses(
					{
						...reference,
						previousLaunchNonces: [],
						revocationFile: join(artifactDirectory, "cleanup-revocation.json"),
						specification: { workingDirectory: executionDirectory, cancelCommand: undefined },
					},
					{ artifactDirectory, skipProducerCancelCommand: true },
				);
				await vi.waitFor(
					async () =>
						expect(["exited", "not_started"]).toContain(
							await inspectOwnedCommandSupervisor(reference, { artifactDirectory }),
						),
					{ timeout: 15_000 },
				);
			}
			await rm(executionDirectory, { recursive: true, force: true });
			fixture.cleanup();
			await rm(socketDirectory, { recursive: true, force: true });
		}
	});
});

async function writeRecoveryTrain(
	repositoryPath: string,
	env: NodeJS.ProcessEnv,
	timestamp = new Date().toISOString(),
	reusedWebTarget?: string,
) {
	const suite = reusedWebTarget ? "web:test" : "root-tests";
	const runId = randomUUID();
	const { receipt, receiptPath } = await recordSharedValidationReceipt({
		env,
		repositoryPath,
		subtreeScope: reusedWebTarget ? "web-ui-subtree" : "full-tree",
		suiteScope: suite,
		argv: ["npm", "run", reusedWebTarget ? "web:test:full" : "test:full"],
		status: "passed",
		exitCode: 0,
		producerKind: "mainline-test-train",
		producerRunId: runId,
		startedAtIso: timestamp,
		concludedAtIso: timestamp,
		stdoutContent: "隔离列车",
		stderrContent: "",
	});
	const root = computeValidationRuntimeEnvironment(repositoryPath, { dependencyScope: "root" });
	const { gitCommonDirectory, startedAtIso, concludedAtIso } = receipt;
	const { commitSha, treeOid } = reusedWebTarget
		? captureCleanCandidateTreeSnapshot(reusedWebTarget, "HEAD", env)
		: receipt;
	await writeMainlineTrainRunRecord({
		gitCommonDirectory,
		env,
		record: {
			schemaVersion: 1,
			runId,
			gitCommonDirectory,
			baseRef: "main",
			platformKey: root.platformKey,
			environmentKeySha256: root.environmentKeySha256,
			status: "passed",
			startedAtIso,
			concludedAtIso,
			targetCommitSha: commitSha,
			targetTreeOid: treeOid,
			previousWatermarkCommitSha: null,
			batchedCommitShas: [commitSha],
			stages: mainlineTrainStageNameSchema.options.map((stage) => ({
				stage,
				status: stage === suite && reusedWebTarget ? "reused" : "passed",
				durationMs: 0,
				exitCode: 0,
				receiptPath: stage === suite ? receiptPath : null,
				failingTestFiles: [],
				errorSummary: null,
			})),
			receiptPaths: { [suite]: receiptPath },
			failingTestFiles: [],
			triageReportPath: null,
		},
	});
	return receipt;
}
