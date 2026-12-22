import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { fingerprintLocalDeploymentDistribution } from "../../../src/deployment/local-deployment-distribution-manifest";
import type * as LocalDeploymentProcessIdentityModule from "../../../src/deployment/local-deployment-process-identity";
import type * as MainlineTrainValidationModule from "../../../src/deployment/local-redeployment-mainline-train-validation";
import type * as LocalRedeploymentPreparationModule from "../../../src/deployment/local-redeployment-preparation";
import {
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentOwnerInactive,
	localRedeploymentSha256,
} from "../../../src/deployment/local-redeployment-preparation";
import {
	assertLocalRedeploymentBackgroundNotificationCurrent,
	assertLocalRedeploymentFullValidationAllowsPublication,
	dispatchLocalRedeploymentBackgroundValidation,
	runLocalRedeploymentBackgroundValidation,
	runMainlineTrainBeforePublication,
	smokeLocalRedeploymentPackagedRelease,
	verifySourceValidationForPublication,
	writeLocalRedeploymentBackgroundValidationIntent,
	writeLocalRedeploymentValidationPlans,
} from "../../../src/deployment/local-redeployment-validation";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const doubles = vi.hoisted(() => ({
	currentOwner: vi.fn<() => Promise<FrozenLocalRedeploymentRequest["owner"]>>(),
	execute: vi.fn(async () => ({ stdout: "", stderr: "" })),
	readFrozen: vi.fn<() => Promise<FrozenLocalRedeploymentRequest>>(),
	exitProof: vi.fn(async () => true),
	readRecords: vi.fn<() => Promise<unknown[]>>(),
	runtimeFetch: vi.fn<typeof fetch>(),
	runTrain: vi.fn<typeof MainlineTrainValidationModule.runMainlineTrainForDeploymentCandidate>(),
	resolveTrainFailure: vi.fn<typeof MainlineTrainValidationModule.resolveRecordedMainlineTrainFailure>(),
}));

vi.mock("../../../src/deployment/local-redeployment-mainline-train-validation", async (importOriginal) => ({
	...(await importOriginal<typeof MainlineTrainValidationModule>()),
	runMainlineTrainForDeploymentCandidate: doubles.runTrain,
	resolveRecordedMainlineTrainFailure: doubles.resolveTrainFailure,
}));

vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const guardedTestDirectory = process.env.TMPDIR;
	if (!guardedTestDirectory) throw new Error("必须经守卫测试提供临时目录");
	return { ...actual, lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(guardedTestDirectory) };
});

vi.mock("../../../src/deployment/local-redeployment-preparation", async (importOriginal) => {
	const actual = await importOriginal<typeof LocalRedeploymentPreparationModule>();
	return {
		...actual,
		executeLocalRedeploymentFile: doubles.execute,
		readFrozenLocalRedeploymentRequest: doubles.readFrozen,
		assertLocalRedeploymentOwnerStillEligible: vi.fn(async () => undefined),
		resolveLocalRedeploymentCurrentOwner: doubles.currentOwner,
	};
});

vi.mock("../../../src/deployment/local-redeployment-failed-attempt-artifact-cleanup", () => ({
	hasConfirmedLocalRedeploymentProcessExit: doubles.exitProof,
}));

vi.mock("../../../src/task-command-execution/task-command-execution-store", () => ({
	readTaskCommandExecutions: doubles.readRecords,
}));

vi.mock("../../../src/core/runtime-endpoint", () => ({ getRuntimeFetch: async () => doubles.runtimeFetch }));

vi.mock("../../../src/deployment/local-deployment-process-identity", async (importOriginal) => ({
	...(await importOriginal<typeof LocalDeploymentProcessIdentityModule>()),
	readLocalDeploymentNativeProcessIdentity: vi.fn(async () => ({
		systemBootIdentity: "isolated-boot",
		nativeProcessGenerationIdentity: "darwin_unique_process_id:42",
	})),
}));

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllEnvs();
});

function fixture() {
	const isolation = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(isolation.cleanup);
	const directory = isolation.fixtureRootDirectoryPath;
	const runtimeHomeDirectoryPath = join(directory, "runtime-home");
	const frozen: FrozenLocalRedeploymentRequest = {
		request: {
			schemaVersion: 1,
			executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
			workspaceId: "test-workspace",
			taskId: "test-task",
			originatingTaskWorktreePath: directory,
			sourceCheckoutPath: directory,
			candidateSourceCommit: "a".repeat(40),
			deploymentNodeBinaryPath: process.execPath,
			distributionDirectoryPath: join(directory, "dist"),
			runtimeIdentity: { runtimeHomeDirectoryPath, runtimeHost: "127.0.0.1", runtimePort: 39884 },
			serviceLaunch: { command: [process.execPath] },
			authorization: { sourceReference: "test", userRequestQuote: "隔离部署" },
		},
		requestSha256: "b".repeat(64),
		executorSha256: "c".repeat(64),
		npmCliEntrypointPath: join(directory, "npm"),
		serviceExecutableSha256: "d".repeat(64),
		owner: {
			taskIncarnationCreatedAtEpochMs: 1,
			conversationSessionId: "test-session",
			nativeSessionId: "test-native-session",
			runtimeSessionIncarnationId: "test-launch",
			worktreeIdentity: { realPath: directory, device: 1, inode: 2, createdAtEpochMs: 1 },
		},
	};
	doubles.readFrozen.mockResolvedValue(frozen);
	doubles.currentOwner.mockResolvedValue(frozen.owner);
	doubles.readRecords.mockResolvedValue([
		{
			taskId: frozen.request.taskId,
			idempotencyKey: `local-redeployment:${frozen.request.executionId}`,
			specification: { materialSha256: localRedeploymentSha256(JSON.stringify(frozen)) },
			revokedAtEpochMs: null,
			revocationFile: join(directory, "parent-revocation.json"),
		},
	]);
	return { directory, frozen, runtimeHomeDirectoryPath };
}

it("将受守卫快验与完整运行时验证分别冻结，拒绝恢复时换计划", async () => {
	const { directory, frozen } = fixture();
	const plans = await writeLocalRedeploymentValidationPlans(directory, frozen, { fast: true, extended: true });
	const fast = JSON.parse(await readFile(plans.sourceValidationPlanPath, "utf8"));
	const full = JSON.parse(await readFile(plans.fullRuntimeValidationPlanPath ?? "", "utf8"));
	expect(fast.commands.map((entry: { name: string }) => entry.name)).toEqual([
		"runtime-typecheck",
		"web-typecheck",
		"release-critical-runtime-tests",
		"release-protocol-integration-tests",
		"web-tests",
		"source-lint",
	]);
	expect(fast.commands[2].argv.slice(2, 7)).toEqual(["run", "test:guarded", "--", "--project", "precommit-safe"]);
	expect(fast.commands[2].argv).toHaveLength(21);
	expect(fast.commands[2].argv).toContain("test/runtime/deployment/local-redeployment-incremental-backup.test.ts");
	expect(fast.commands[2].argv).toContain("test/runtime/deployment/local-redeployment-storage-governance.test.ts");
	expect(fast.commands[3].argv).toContain("runtime-integration");
	expect(fast.commands[3].timeoutMs).toBe(3_600_000);
	expect(full.commands).toEqual([
		{
			name: "runtime-tests",
			argv: [frozen.request.deploymentNodeBinaryPath, frozen.npmCliEntrypointPath, "run", "test"],
			timeoutMs: 3_600_000,
		},
	]);
	await expect(writeLocalRedeploymentValidationPlans(directory, frozen, { fast: false })).rejects.toThrow("已冻结");
});

it.each([
	["quality_validation_failed", "quality_validation_failed"],
	["reused_source_evidence", "verified"],
	["missing_check", "pending"],
] as const)("完整验证的 %s 只读门禁返回 %s", async (decision, status) => {
	const { directory, frozen } = fixture();
	await writeLocalRedeploymentValidationPlans(directory, frozen, { fast: true });
	const output = join(directory, "full-runtime-validation");
	await mkdir(output);
	await writeFile(
		join(output, "source-validation-evidence-reuse-report.json"),
		JSON.stringify({
			candidateSourceCommit: frozen.request.candidateSourceCommit,
			status: "inspection_complete",
			sourceValidationCheckResults: [{ name: "runtime-tests", decision }],
		}),
	);
	expect(await assertLocalRedeploymentFullValidationAllowsPublication(directory, frozen)).toMatchObject({ status });
	expect(doubles.execute).toHaveBeenCalledOnce();
});

async function backgroundFixture() {
	const { directory, frozen, runtimeHomeDirectoryPath } = fixture();
	await writeLocalRedeploymentValidationPlans(directory, frozen, { fast: true });
	const candidate = join(directory, "candidate-source-checkout", "dist");
	await mkdir(candidate, { recursive: true });
	const entrypoint = "isolated validated candidate";
	await writeFile(join(candidate, "cli.js"), entrypoint);
	const { candidateDistributionSha256 } = await fingerprintLocalDeploymentDistribution(candidate);
	await writeLocalRedeploymentBackgroundValidationIntent(directory, frozen, candidateDistributionSha256);
	const receipt = JSON.stringify({
		deploymentId: frozen.request.executionId,
		deployedSourceCommit: frozen.request.candidateSourceCommit,
	});
	await mkdir(runtimeHomeDirectoryPath);
	await writeFile(join(runtimeHomeDirectoryPath, "last-deployed-source-commit.json"), receipt);
	await writeFile(join(directory, "deployment-record-receipt.json"), receipt);
	vi.stubEnv("KANBAN_COMMAND_EXECUTION_EXIT_CONFIRMATION_FILE", join(directory, "parent-exit"));
	const diagnostic = {
		runtimeIdentity: { runtimeHomeDirectoryPath, runtimePort: frozen.request.runtimeIdentity.runtimePort },
		runtimeProcessId: 123,
		runtimeLoadedEntrypointSha256: localRedeploymentSha256(entrypoint),
		supportsBackgroundTaskCommandPresentation: true,
	};
	const archivedStatus = async () =>
		JSON.parse(await readFile(join(directory, "background-validation-status.json"), "utf8"));
	const requests = () => doubles.runtimeFetch.mock.calls.filter(([, init]) => init?.method === "POST");
	return { directory, frozen, diagnostic, archivedStatus, requests, candidateDistributionSha256 };
}

it("父进程未确认退出时保留待派发意图", async () => {
	const { directory, archivedStatus } = await backgroundFixture();
	doubles.exitProof.mockResolvedValueOnce(false);
	await expect(dispatchLocalRedeploymentBackgroundValidation(directory)).rejects.toThrow("尚未确认退出");
	expect(doubles.runtimeFetch).not.toHaveBeenCalled();
	expect(await archivedStatus()).toMatchObject({ status: "pending" });
});

it("线上未知保持稳定子键和旧规格，父 Stop 终止后续派发", async () => {
	const { directory, frozen, diagnostic, archivedStatus, requests } = await backgroundFixture();
	doubles.runtimeFetch.mockImplementation(async (_url, init) =>
		init?.method === "POST" ? new Response(null, { status: 503 }) : Response.json({ result: { data: diagnostic } }),
	);
	const owner = { ...frozen.owner, runtimeSessionIncarnationId: "authorized-new-generation" };
	doubles.currentOwner.mockResolvedValue(owner as NonNullable<FrozenLocalRedeploymentRequest["owner"]>);
	await expect(dispatchLocalRedeploymentBackgroundValidation(directory)).rejects.toThrow("尚未确认");
	await expect(dispatchLocalRedeploymentBackgroundValidation(directory)).rejects.toThrow("尚未确认");
	let capturedKey: string | undefined;
	for (const [, init] of requests()) {
		const data = JSON.parse(String(init?.body));
		capturedKey ??= data.idempotencyKey;
		expect(data.idempotencyKey).toBe(capturedKey);
		expect(data.expectedOwner).toEqual(owner);
		expect(data.specification).not.toHaveProperty("background");
		expect(JSON.parse(await readFile(data.specification.continuationNoticesFile, "utf8"))).toMatchObject({
			notices: [],
			backgroundPresentation: { materialSha256: data.specification.materialSha256 },
		});
	}
	const parentRevocationPath = join(directory, "parent-revocation.json");
	await writeFile(parentRevocationPath, "{}");
	await dispatchLocalRedeploymentBackgroundValidation(directory);
	expect(requests()).toHaveLength(2);
	expect(await archivedStatus()).toMatchObject({ status: "cancelled" });
}, 15_000);

it("marker 相同但线上实际加载另一候选时归档为已取代，跳过派发", async () => {
	const { directory, diagnostic, archivedStatus, requests } = await backgroundFixture();
	doubles.runtimeFetch.mockResolvedValue(
		new Response(
			JSON.stringify({
				result: { data: { ...diagnostic, runtimeLoadedEntrypointSha256: "e".repeat(64) } },
			}),
		),
	);
	await dispatchLocalRedeploymentBackgroundValidation(directory);
	expect(requests()).toHaveLength(0);
	expect(await archivedStatus()).toMatchObject({ status: "superseded" });
});

it("遇到不支持旧兼容扩展的运行实例时保留有限重试事实", async () => {
	const { directory, diagnostic, archivedStatus, requests } = await backgroundFixture();
	const { supportsBackgroundTaskCommandPresentation, ...legacyDiagnostic } = diagnostic;
	expect(supportsBackgroundTaskCommandPresentation).toBe(true);
	doubles.runtimeFetch.mockResolvedValue(Response.json({ result: { data: legacyDiagnostic } }));
	await expect(dispatchLocalRedeploymentBackgroundValidation(directory)).rejects.toThrow("等待支持");
	expect(requests()).toHaveLength(0);
	expect(await archivedStatus()).toMatchObject({ status: "pending" });
	expect(JSON.parse(await readFile(join(directory, "background-validation-dispatch-attempts.json"), "utf8"))).toEqual({
		attempts: 1,
	});
});

it("登记前 Done 取消后台测试且不向线上实例发起请求", async () => {
	const { directory, archivedStatus, requests } = await backgroundFixture();
	doubles.currentOwner.mockRejectedValueOnce(new LocalRedeploymentOwnerInactive("任务已关闭"));
	await dispatchLocalRedeploymentBackgroundValidation(directory);
	expect(requests()).toHaveLength(0);
	expect(await archivedStatus()).toMatchObject({ status: "cancelled", error: "任务已关闭" });
});

it("同一本地发布重启换代后拒绝旧代挂起通知", async () => {
	const { directory, diagnostic } = await backgroundFixture();
	const intent = JSON.parse(await readFile(join(directory, "background-validation-intent.json"), "utf8"));
	const nativeIdentity = {
		systemBootIdentity: "isolated-boot",
		nativeProcessGenerationIdentity: "darwin_unique_process_id:42",
	};
	const evidenceSha256 = localRedeploymentSha256(
		JSON.stringify({
			intent,
			observation: { state: "current", nativeIdentity, processId: diagnostic.runtimeProcessId },
		}),
	);
	await writeFile(
		join(directory, "background-validation-result.json"),
		JSON.stringify({
			disposition: "agent_judgment_required",
			releaseGenerationSha256: evidenceSha256,
		}),
	);
	doubles.runtimeFetch.mockImplementation(async () => Response.json({ result: { data: diagnostic } }));
	await expect(assertLocalRedeploymentBackgroundNotificationCurrent(directory)).resolves.toEqual({ evidenceSha256 });
	diagnostic.runtimeProcessId = 124;
	await expect(assertLocalRedeploymentBackgroundNotificationCurrent(directory)).rejects.toThrow("结果代际已经退出");
});

it.each([true, false, undefined, "true"] as const)(
	"后台能力必须来自绑定产物实际启动后的诊断，报告值 %s",
	async (capability) => {
		const { directory, frozen } = fixture();
		const distributionDirectoryPath = join(directory, "isolated-candidate-distribution");
		await mkdir(distributionDirectoryPath);
		const entrypoint = [
			"const { createServer } = require('node:http');",
			"const { createHash } = require('node:crypto');",
			"const { readFileSync } = require('node:fs');",
			"const { join } = require('node:path');",
			"const entrypointSha256 = createHash('sha256').update(readFileSync(__filename)).digest('hex');",
			"const runtimeHomeDirectoryPath = join(process.env.HOME, '.cline', 'kanban');",
			"const server = createServer((request, response) => {",
			"  if (request.url === '/') return response.end('<html>isolated candidate</html>');",
			"  const data = request.url.endsWith('getConfig') ? { detectedCommands: [] } : {",
			"    runtimeProcessId: process.pid, runtimeLoadedEntrypointSha256: entrypointSha256,",
			"    runtimeIdentity: { runtimeHomeDirectoryPath, runtimePort: server.address().port },",
			JSON.stringify({ supportsBackgroundTaskCommandPresentation: capability }).slice(1, -1),
			"  };",
			"  response.setHeader('content-type', 'application/json');",
			"  response.end(JSON.stringify({ result: { data } }));",
			"});",
			"server.listen(0, '127.0.0.1', () => process.stdout.write('Cline Kanban running at http://127.0.0.1:' + server.address().port + '\\n'));",
		].join("\n");
		await writeFile(join(distributionDirectoryPath, "cli.js"), entrypoint);
		const target = {
			sourceCommit: frozen.request.candidateSourceCommit,
			distributionSha256: "b".repeat(64),
			entrypointSha256: localRedeploymentSha256(entrypoint),
			nodeBinarySha256: "c".repeat(64),
			nodeBinaryPath: process.execPath,
			distributionDirectoryPath,
			installedDependencyMetadataSha256: "d".repeat(64),
		};
		const receiptPath = join(directory, "packaged-release-smoke-receipt.json");
		const requireCapability = () =>
			smokeLocalRedeploymentPackagedRelease(directory, target, { requireBackgroundValidationSupport: true });
		if (capability === true) {
			await requireCapability();
			expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
				supportsBackgroundTaskCommandPresentation: true,
			});
			await requireCapability();
			expect(doubles.execute).toHaveBeenCalledTimes(2);
			return;
		}
		await smokeLocalRedeploymentPackagedRelease(directory, target);
		expect(JSON.parse(await readFile(receiptPath, "utf8"))).not.toHaveProperty(
			"supportsBackgroundTaskCommandPresentation",
		);
		await expect(requireCapability()).rejects.toThrow(/未声明支持后台完整验证.*full_before_publication/u);
		expect(doubles.execute).toHaveBeenCalledTimes(4);
	},
);

it("后台完整验证仅在 passed 终态（含结果已存在时的重入恢复）自动清理候选 node_modules，superseded 不清理", async () => {
	const { directory, frozen, diagnostic } = await backgroundFixture();
	const candidateNodeModules = join(directory, "candidate-source-checkout", "node_modules", "pkg");
	await mkdir(candidateNodeModules, { recursive: true });
	await writeFile(join(candidateNodeModules, "index.js"), "console.log('pkg');\n");
	await writeFile(
		join(directory, "deployment-record-receipt.json"),
		JSON.stringify({
			ok: true,
			deploymentId: frozen.request.executionId,
			deployedSourceCommit: frozen.request.candidateSourceCommit,
		}),
	);
	await writeFile(
		join(directory, "owned-command-business-result.json"),
		JSON.stringify({
			disposition: "agent_review_ready",
			deploymentExecutionId: frozen.request.executionId,
			analysis: { deploymentOutcome: "succeeded" },
		}),
	);

	// 1. Capture the real child specification + idempotencyKey from dispatch's POST payload
	const childExecutionId = "bg-child-exec-1";
	let capturedSpecification: Record<string, unknown> | null = null;
	let capturedIdempotencyKey = "";
	doubles.runtimeFetch.mockImplementation(async (_url, init) => {
		if (init?.method === "POST") {
			const payload = JSON.parse(String(init.body)) as {
				idempotencyKey: string;
				specification: Record<string, unknown>;
			};
			capturedIdempotencyKey = payload.idempotencyKey;
			capturedSpecification = payload.specification;
			return new Response(null, { status: 503 });
		}
		return Response.json({ result: { data: diagnostic } });
	});
	await expect(dispatchLocalRedeploymentBackgroundValidation(directory)).rejects.toThrow("尚未确认");
	expect(capturedSpecification).toBeTruthy();

	const childRevocationFile = join(directory, "child-revocation.json");
	const parentRecords = await doubles.readRecords();
	doubles.readRecords.mockResolvedValue([
		...parentRecords,
		{
			executionId: childExecutionId,
			taskId: frozen.request.taskId,
			idempotencyKey: capturedIdempotencyKey,
			specification: capturedSpecification,
			revocationFile: childRevocationFile,
			revokedAtEpochMs: null,
		},
	]);
	vi.stubEnv("KANBAN_COMMAND_EXECUTION_ID", childExecutionId);
	vi.stubEnv("KANBAN_COMMAND_EXECUTION_REVOCATION_FILE", childRevocationFile);

	// 2. Superseded path MUST NOT delete candidate node_modules
	await writeFile(
		join(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath, "last-deployed-source-commit.json"),
		JSON.stringify({ deploymentId: "newer-deploy-id", deployedSourceCommit: "f".repeat(40) }),
	);
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(JSON.parse(await readFile(join(directory, "background-validation-result.json"), "utf8"))).toMatchObject({
		status: "superseded",
	});
	expect(existsSync(join(directory, "candidate-source-checkout", "node_modules"))).toBe(true);

	// 3. Re-entry recovery: if resultFile already exists with status="passed", re-running cleans candidate node_modules
	await writeFile(
		join(directory, "background-validation-result.json"),
		JSON.stringify({
			disposition: "agent_review_ready",
			status: "passed",
			deploymentExecutionId: frozen.request.executionId,
			candidateSourceCommit: frozen.request.candidateSourceCommit,
		}),
	);
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(existsSync(join(directory, "candidate-source-checkout", "node_modules"))).toBe(false);
	expect(existsSync(join(directory, "post-success-candidate-node-modules-cleanup.json"))).toBe(true);
});

/** 让后台 worker 通过归属校验，并按脚本给出每次只读检查与实际执行的结论。 */
async function backgroundWorkerFixture(
	conclusions: Array<"missing_check" | "reused_source_evidence" | "quality_validation_failed">,
) {
	const context = await backgroundFixture();
	const { directory, frozen, diagnostic, candidateDistributionSha256 } = context;
	await writeFile(
		join(directory, "candidate-build-receipt.json"),
		JSON.stringify({
			requestSha256: frozen.requestSha256,
			candidateDistributionSha256,
			distributionDirectoryPath: join(directory, "candidate-source-checkout", "dist"),
		}),
	);
	let specification: Record<string, unknown> = {};
	let idempotencyKey = "";
	doubles.runtimeFetch.mockImplementation(async (_url, init) => {
		if (init?.method !== "POST") return Response.json({ result: { data: diagnostic } });
		({ specification, idempotencyKey } = JSON.parse(String(init.body)));
		return new Response(null, { status: 503 });
	});
	await expect(dispatchLocalRedeploymentBackgroundValidation(directory)).rejects.toThrow("尚未确认");
	const revocationFile = join(directory, "child-revocation.json");
	doubles.readRecords.mockResolvedValue([
		...(await doubles.readRecords()),
		{
			executionId: "bg-child",
			taskId: frozen.request.taskId,
			idempotencyKey,
			specification,
			revocationFile,
			revokedAtEpochMs: null,
		},
	]);
	vi.stubEnv("KANBAN_COMMAND_EXECUTION_ID", "bg-child");
	vi.stubEnv("KANBAN_COMMAND_EXECUTION_REVOCATION_FILE", revocationFile);
	const executedPreparers: string[] = [];
	doubles.execute.mockImplementation(async (...received: unknown[]) => {
		const arguments_ = received[1] as string[];
		const inspectOnly = arguments_.includes("--inspect-only");
		executedPreparers.push(inspectOnly ? "inspect" : "run");
		const output = arguments_[arguments_.indexOf("--output-directory") + 1] ?? "";
		await mkdir(output, { recursive: true });
		const decision = inspectOnly ? (conclusions.shift() ?? "missing_check") : "executed_missing_check";
		await writeFile(
			join(output, "source-validation-evidence-reuse-report.json"),
			JSON.stringify({
				candidateSourceCommit: frozen.request.candidateSourceCommit,
				status: inspectOnly ? "inspection_complete" : "passed",
				sourceValidationCheckResults: [{ name: "runtime-tests", decision, evidencePath: "/receipts/one.json" }],
			}),
		);
		return { stdout: "", stderr: "" };
	});
	const readResult = async () =>
		JSON.parse(await readFile(join(directory, "background-validation-result.json"), "utf8"));
	return { ...context, executedPreparers, readResult, revocationFile };
}

it("列车给出通过收据后直接完成，不再执行私有全量", async () => {
	const { directory, executedPreparers, readResult } = await backgroundWorkerFixture([
		"missing_check",
		"reused_source_evidence",
	]);
	doubles.runTrain.mockResolvedValue({
		status: "concluded",
		trainRunId: "train-1",
		trainOutcome: "passed",
		remediation: null,
	});
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(await readResult()).toMatchObject({ status: "passed", evidencePath: "/receipts/one.json" });
	expect(executedPreparers).toEqual(["inspect", "inspect"]);
	expect(doubles.runTrain.mock.calls[0]?.[0].phase).toBe("after_publication");
});

it("列车失败并已派修时，原会话只收到一条注明处理方的通知", async () => {
	const { directory, executedPreparers, readResult } = await backgroundWorkerFixture([
		"missing_check",
		"quality_validation_failed",
	]);
	doubles.runTrain.mockResolvedValue({
		status: "concluded",
		trainRunId: "train-9",
		trainOutcome: "failed",
		remediation: { status: "dispatched", targetTaskId: "fix01" },
	});
	await runLocalRedeploymentBackgroundValidation(directory);
	const result = await readResult();
	expect(result.status).toBe("failed");
	expect(result.agentContinuationNotice.text).toMatch(/train-9.*fix01.*不要重复修复/u);
	expect(executedPreparers).not.toContain("run");
});

it.each([
	["列车未能使用", { status: "private_validation", reason: "提交早于水位" }],
	[
		"列车跑完但没有根测试收据",
		{ status: "concluded", trainRunId: "train-1", trainOutcome: "failed", remediation: null },
	],
] as const)("%s时由部署执行私有全量兜底", async (_name, trainResult) => {
	const { directory, executedPreparers, readResult } = await backgroundWorkerFixture([
		"missing_check",
		"missing_check",
	]);
	doubles.runTrain.mockResolvedValue(trainResult);
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(await readResult()).toMatchObject({ status: "passed" });
	expect(executedPreparers).toEqual(["inspect", "inspect", "run"]);
});

it("缺宿主工具记为环境失败，不执行私有全量", async () => {
	const { directory, executedPreparers, readResult } = await backgroundWorkerFixture(["missing_check"]);
	doubles.runTrain.mockResolvedValue({ status: "environment_blocked", reason: "python3 当前为 3.9.6" });
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(await readResult()).toMatchObject({ status: "environment_failed", error: "python3 当前为 3.9.6" });
	expect(executedPreparers).toEqual(["inspect"]);
});

const failedTrain = {
	status: "concluded",
	trainRunId: "train-9",
	trainOutcome: "failed",
	remediation: { status: "dispatched", targetTaskId: "fix01" },
} as const;

/** 候选含命用量分析器、而 PATH 首位是 Python 3.9：部署自行执行全量必然因环境失败。 */
async function installOutdatedPython(directory: string) {
	const analyzer = "scripts/agent-command-and-inline-script-usage-analysis";
	await mkdir(join(directory, "candidate-source-checkout", analyzer), { recursive: true });
	const binary = join(directory, "old-python-bin");
	await mkdir(binary);
	await writeFile(join(binary, "python3"), "#!/bin/sh\necho /usr/bin/python3 3.9.6\nexit 1\n", { mode: 0o755 });
	vi.stubEnv("PATH", `${binary}${delimiter}${process.env.PATH ?? ""}`);
}

it("恢复执行时已有失败收据：不重跑列车，补查派修并注明处理方", async () => {
	const { directory, executedPreparers, readResult } = await backgroundWorkerFixture(["quality_validation_failed"]);
	doubles.resolveTrainFailure.mockResolvedValueOnce(failedTrain);
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(doubles.runTrain).not.toHaveBeenCalled();
	expect(doubles.resolveTrainFailure.mock.calls[0]?.[0].conclusion).toEqual({
		status: "quality_validation_failed",
		evidencePath: "/receipts/one.json",
	});
	expect((await readResult()).agentContinuationNotice.text).toMatch(/train-9.*fix01.*不要重复修复/u);
	expect(executedPreparers).toEqual(["inspect"]);
});

it("已有失败但从未归因时重跑列车补归因；重跑通过则以新结论为准", async () => {
	for (const [secondDecision, trainResult, status] of [
		["quality_validation_failed", failedTrain, "failed"],
		["reused_source_evidence", { ...failedTrain, trainOutcome: "passed", remediation: null }, "passed"],
	] as const) {
		const { directory, readResult } = await backgroundWorkerFixture(["quality_validation_failed", secondDecision]);
		doubles.resolveTrainFailure.mockResolvedValueOnce({ status: "awaits_first_triage" });
		doubles.runTrain.mockClear();
		doubles.runTrain.mockResolvedValueOnce(trainResult);
		await runLocalRedeploymentBackgroundValidation(directory);
		expect(doubles.runTrain).toHaveBeenCalledTimes(1);
		const result = await readResult();
		expect(result.status).toBe(status);
		if (status === "failed") expect(result.agentContinuationNotice.text).toMatch(/fix01.*不要重复修复/u);
		else expect(result.agentContinuationNotice).toBeUndefined();
	}
});

it.each([
	["等到别的列车给出失败结论", { status: "existing_conclusion" }],
	["列车留下失败收据后异常退出", { status: "private_validation", reason: "列车未返回可读结果" }],
] as const)("%s时，查明处理方后再通知，不再启动列车", async (_name, trainResult) => {
	const { directory, readResult } = await backgroundWorkerFixture(["missing_check", "quality_validation_failed"]);
	doubles.runTrain.mockClear();
	doubles.runTrain.mockResolvedValueOnce(trainResult);
	doubles.resolveTrainFailure.mockResolvedValueOnce(failedTrain);
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(doubles.runTrain).toHaveBeenCalledTimes(1);
	expect((await readResult()).agentContinuationNotice.text).toMatch(/fix01.*不要重复修复/u);
});

it("查询派修期间被停止时按取消收尾，不清理候选", async () => {
	const { directory, readResult, revocationFile } = await backgroundWorkerFixture(["reused_source_evidence"]);
	await mkdir(join(directory, "candidate-source-checkout", "node_modules"), { recursive: true });
	doubles.resolveTrainFailure.mockImplementationOnce(async () => {
		await writeFile(revocationFile, "{}");
		return { status: "stopped" };
	});
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(await readResult()).toMatchObject({ status: "cancelled" });
	expect(existsSync(join(directory, "candidate-source-checkout", "node_modules"))).toBe(true);
});

it("根测试通过但列车其他阶段失败：结果仍为通过，同时通知原会话由谁在修", async () => {
	const { directory, readResult } = await backgroundWorkerFixture(["missing_check", "reused_source_evidence"]);
	doubles.runTrain.mockResolvedValue(failedTrain);
	await runLocalRedeploymentBackgroundValidation(directory);
	const result = await readResult();
	expect(result.status).toBe("passed");
	expect(result.agentContinuationNotice.text).toMatch(/根测试已通过.*其他阶段失败.*fix01/u);
});

it("列车用不上而改由部署自行执行时，缺工具同样记为环境失败", async () => {
	const { directory, executedPreparers, readResult } = await backgroundWorkerFixture([
		"missing_check",
		"missing_check",
	]);
	await installOutdatedPython(directory);
	doubles.runTrain.mockResolvedValue({ status: "private_validation", reason: "提交早于水位" });
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(await readResult()).toMatchObject({ status: "environment_failed", error: expect.stringContaining("3.9.6") });
	expect(executedPreparers).not.toContain("run");
});

it.each(["cancelled", "superseded"] as const)("列车执行期间 %s 时按该终态收尾且不清理候选", async (terminal) => {
	const { directory, frozen, readResult, revocationFile } = await backgroundWorkerFixture(["missing_check"]);
	await mkdir(join(directory, "candidate-source-checkout", "node_modules"), { recursive: true });
	doubles.runTrain.mockImplementation(async ({ shouldStop }) => {
		expect(await shouldStop()).toBe(false);
		if (terminal === "cancelled") await writeFile(revocationFile, "{}");
		else
			await writeFile(
				join(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath, "last-deployed-source-commit.json"),
				JSON.stringify({ deploymentId: "newer", deployedSourceCommit: "f".repeat(40) }),
			);
		expect(await shouldStop()).toBe(true);
		return { status: "stopped" };
	});
	await runLocalRedeploymentBackgroundValidation(directory);
	expect(await readResult()).toMatchObject({ status: terminal });
	expect(existsSync(join(directory, "candidate-source-checkout", "node_modules"))).toBe(true);
});

it("上线前仅在缺根测试结论时启动列车，缺工具时停下而不记为质量失败", async () => {
	const { directory, frozen } = fixture();
	const { sourceValidationPlanPath } = await writeLocalRedeploymentValidationPlans(directory, frozen, { fast: false });
	const decide = (decision: string) =>
		doubles.execute.mockImplementation(async (...received: unknown[]) => {
			const arguments_ = received[1] as string[];
			const output = arguments_[arguments_.indexOf("--output-directory") + 1] ?? "";
			await mkdir(output, { recursive: true });
			await writeFile(
				join(output, "source-validation-evidence-reuse-report.json"),
				JSON.stringify({
					candidateSourceCommit: frozen.request.candidateSourceCommit,
					status: "inspection_complete",
					sourceValidationCheckResults: [{ name: "runtime-tests", decision }],
				}),
			);
			return { stdout: "", stderr: "" };
		});
	for (const decision of ["reused_source_evidence", "quality_validation_failed"]) {
		decide(decision);
		await runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath);
	}
	expect(doubles.runTrain).not.toHaveBeenCalled();

	decide("missing_check");
	doubles.runTrain.mockResolvedValueOnce({
		status: "concluded",
		trainRunId: "failed-123",
		trainOutcome: "failed",
		remediation: null,
	});
	await expect(runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath)).rejects.toThrow(
		"failed-123",
	);
	doubles.runTrain.mockClear();
	doubles.runTrain.mockResolvedValueOnce({ status: "private_validation", reason: "列车正被其他运行占用" });
	await runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath);
	expect(doubles.runTrain.mock.calls[0]?.[0].phase).toBe("before_publication");

	doubles.runTrain.mockResolvedValueOnce({ status: "environment_blocked", reason: "缺少 tmux" });
	await expect(runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath)).rejects.toThrow(
		"缺少 tmux",
	);
	expect(doubles.runTrain).toHaveBeenCalledTimes(2);
	doubles.runTrain.mockResolvedValueOnce({ status: "stopped" });
	await expect(runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath)).rejects.toThrow(
		"已被停止",
	);

	// 停止条件与部署其余步骤一致：撤销与执行限制都算
	const shouldStop = doubles.runTrain.mock.calls[0]?.[0].shouldStop;
	expect(await shouldStop?.()).toBe(false);
	await writeFile(join(directory, "local-deployment-execution-restriction.json"), "{}");
	expect(await shouldStop?.()).toBe(true);
	await rm(join(directory, "local-deployment-execution-restriction.json"));

	// 已改由部署自行验证的，恢复后不再跑列车；但自行验证前仍要检查工具
	await writeFile(
		join(directory, "mainline-train-validation.json"),
		JSON.stringify({
			schemaVersion: 1,
			requestSha256: frozen.requestSha256,
			candidateSourceCommit: frozen.request.candidateSourceCommit,
			status: "private_validation",
			reason: "列车正被其他运行占用",
			trainRunId: null,
			trainOutcome: null,
			remediation: null,
			updatedAtEpochMs: 1,
		}),
	);
	await runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath);
	expect(doubles.runTrain).toHaveBeenCalledTimes(3);
	const revocationFile = join(directory, "command-revocation.json");
	vi.stubEnv("KANBAN_COMMAND_EXECUTION_REVOCATION_FILE", revocationFile);
	await writeFile(revocationFile, "{}");
	for (const decision of ["missing_check", "reused_source_evidence"]) {
		decide(decision);
		await expect(runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath)).rejects.toThrow(
			"已被停止",
		);
	}
	await rm(revocationFile);
	decide("missing_check");
	await installOutdatedPython(directory);
	await expect(runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath)).rejects.toThrow(
		"3.9.6",
	);
});

it("发布前重查冻结命令的每一项，未知、缺项、适用失败和损坏计划均阻断", async () => {
	const { directory, frozen } = fixture();
	const options = { fast: false };
	const { sourceValidationPlanPath } = await writeLocalRedeploymentValidationPlans(directory, frozen, options);
	const plan = JSON.parse(await readFile(sourceValidationPlanPath, "utf8"));
	const checks = plan.commands.map(({ name }: { name: string }) => ({
		name,
		decision: "reused_source_evidence",
		evidencePath: "/original",
	}));
	const report = {
		candidateSourceCommit: frozen.request.candidateSourceCommit,
		status: "passed",
		sourceValidationCheckResults: checks,
	};
	const original = join(directory, "source-validation");
	await mkdir(original);
	const file = "source-validation-evidence-reuse-report.json";
	await writeFile(join(original, file), JSON.stringify(report));
	const check = (decision: string) =>
		verifySourceValidationForPublication(directory, frozen, options, async (args) => {
			expect(args).toContain("--inspect-only");
			expect(args).toContain(join(original, file));
			await writeFile(
				join(args[args.indexOf("--output-directory") + 1], file),
				JSON.stringify({
					...report,
					status: "inspection_complete",
					sourceValidationCheckResults: checks.map((row: { name: string }) =>
						row.name === "runtime-tests" ? { ...row, decision } : row,
					),
				}),
			);
		});
	await expect(check("reused_source_evidence")).resolves.toBeUndefined();
	for (const decision of ["machine_evidence_pending", "missing_check", "quality_validation_failed"])
		await expect(check(decision)).rejects.toThrow();
	await writeFile(sourceValidationPlanPath, "{}");
	await expect(check("reused_source_evidence")).rejects.toThrow("计划");
});
