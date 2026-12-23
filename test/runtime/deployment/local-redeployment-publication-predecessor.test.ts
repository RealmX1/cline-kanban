import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as follow from "../../../src/cross-device-sync/deploy-follow-state";
import { fingerprintLocalDeploymentDistribution } from "../../../src/deployment/local-deployment-distribution-manifest";
import {
	executeLocalDeploymentStages,
	initializeLocalDeploymentExecution,
	type LocalDeploymentCommandRunner,
	readLocalDeploymentExecution,
} from "../../../src/deployment/local-deployment-execution";
import {
	LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES,
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
} from "../../../src/deployment/local-deployment-execution-contract";
import {
	readLocalDeploymentTargetStageRecoveryBudget,
	recordLocalDeploymentTargetStageFailure,
	reserveLocalDeploymentTargetStageAttempt,
} from "../../../src/deployment/local-deployment-target-stage-recovery-budget";
import { assertDeploymentDecisions } from "../../../src/deployment/local-redeployment-decision-gate";
import { classifyLocalRedeploymentStageFailure } from "../../../src/deployment/local-redeployment-failure-recovery-evidence";
import * as preparation from "../../../src/deployment/local-redeployment-preparation";
import {
	observePublicationPredecessorRecovery,
	provesPublicationPredecessorFailure,
	publicationPredecessorChanged,
} from "../../../src/deployment/local-redeployment-publication-predecessor";
import { observeStandardLocalRedeploymentStageRecoveryEvidence } from "../../../src/deployment/local-redeployment-standard-execution";
import * as instanceIdentity from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { collectBrowserRecord, readBrowserUtterances } from "../../../src/user-intent-records/browser-records";
import { recordsPaths } from "../../../src/user-intent-records/records-storage";
import { computeStablePatchId } from "../../../src/workspace/git-utils";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	afterAnswer,
	beforeAnswer,
	changedDecision,
	privateText,
	syntheticTask,
} from "../user-intent-records/decision-delivery-fixture";

const stage = "build_publication";
const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function fixture() {
	const parent = resolve("test-results/publication-predecessor");
	await mkdir(parent, { recursive: true });
	const root = await realpath(await mkdtemp(join(parent, "target-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	vi.stubEnv("HOME", root);
	const home = join(root, ".cline/kanban");
	const markerPath = join(home, "last-deployed-source-commit.json");
	const dist = join(root, "dist");
	await mkdir(home, { recursive: true });
	await mkdir(dist);
	await writeFile(join(dist, "cli.js"), "live", { mode: 0o755 });
	await symlink(join(dist, "cli.js"), join(root, "kanban"));
	await writeFile(join(root, "node"), "isolated");
	const owner = {
		taskIncarnationCreatedAtEpochMs: 1,
		conversationSessionId: "isolated",
		nativeSessionId: "isolated",
		runtimeSessionIncarnationId: null,
		worktreeIdentity: { realPath: root, device: 1, inode: 1, createdAtEpochMs: 1 },
	};
	const eligible = vi
		.spyOn(preparation, "resolveLocalRedeploymentCurrentOwner")
		.mockImplementation(async (directory) => {
			preparation.assertLocalRedeploymentNotRevoked(directory);
			return owner;
		});
	const authorization = vi.spyOn(follow, "assertDeployFollowAuthorization").mockResolvedValue(false);
	async function create(
		name: string,
		previous?: { deploymentId: string; deployedSourceCommit: string },
		source?: { path: string; tip: string },
	) {
		const directory = join(root, name);
		const candidate = join(directory, "candidate-source-checkout");
		const candidateDist = join(candidate, "dist");
		await mkdir(candidateDist, { recursive: true });
		await mkdir(join(directory, "standard-command-originals"));
		await writeFile(join(candidateDist, "cli.js"), name, { mode: 0o755 });
		const executor = join(directory, "frozen-local-redeployment-executor.mjs");
		await writeFile(executor, "isolated");
		const request = preparation.localRedeploymentRequestSchema.parse({
			schemaVersion: 1,
			executionId: randomUUID(),
			workspaceId: "isolated",
			taskId: name,
			originatingTaskWorktreePath: root,
			sourceCheckoutPath: source?.path ?? root,
			candidateSourceCommit: source?.tip ?? preparation.localRedeploymentSha256(name).slice(0, 40),
			sourceValidationProfile: "full_before_publication",
			deploymentNodeBinaryPath: join(root, "node"),
			distributionDirectoryPath: dist,
			runtimeIdentity: { runtimeHomeDirectoryPath: home, runtimeHost: "127.0.0.1", runtimePort: 39984 },
			serviceLaunch: { command: [process.execPath] },
			authorization: { sourceReference: "test:isolated", userRequestQuote: "仅隔离部署" },
		});
		const requestSha256 = preparation.localRedeploymentSha256(JSON.stringify(request));
		await json(join(directory, "frozen-redeployment-request.json"), {
			request,
			requestSha256,
			owner,
			executorSha256: preparation.localRedeploymentSha256("isolated"),
			serviceExecutableSha256: "b".repeat(64),
			npmCliEntrypointPath: process.execPath,
		});
		const { serviceLaunch: _service, sourceValidationProfile: _profile, ...fields } = request;
		const { manifest } = await initializeLocalDeploymentExecution(directory, {
			...fields,
			schemaVersion: 2,
			sourceCheckoutPath: candidate,
			redeploymentRequestSha256: requestSha256,
			previousDeploymentId: previous?.deploymentId ?? null,
			previousDeployedSourceCommit: previous?.deployedSourceCommit ?? null,
			runtimeBefore: null,
			runtimeStartingState: "verified_offline",
			runtimeStartingStateEvidenceFilePath: join(directory, "baseline"),
			candidateDistributionDirectoryPath: candidateDist,
			candidateDistributionSha256: (await fingerprintLocalDeploymentDistribution(candidateDist))
				.candidateDistributionSha256,
			stages: LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.map((s) => ({
				stage: s,
				command: [
					request.deploymentNodeBinaryPath,
					executor,
					"redeployment-stage",
					"--execution-directory",
					directory,
					"--stage",
					s,
				],
				...(LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(s) ? { effectVerificationCommand: ["verify", s] } : {}),
				...(s === stage
					? {
							recoveryEvidenceObservationMode: "semantic_observation_only" as const,
							readOnlyRecoveryEvidenceObservationCommand: ["observe"],
						}
					: {}),
			})),
		});
		const marker = {
			deploymentId: request.executionId,
			deployedSourceCommit: request.candidateSourceCommit,
			sourceCheckoutPath: candidate,
			deployedAtIso: new Date().toISOString(),
			packageVersion: "1",
		};
		const observe = () => observeStandardLocalRedeploymentStageRecoveryEvidence(directory, stage);
		const run = (runCommand: LocalDeploymentCommandRunner) => executeLocalDeploymentStages(directory, { runCommand });
		const success: LocalDeploymentCommandRunner = async (command, context) => {
			if (context.stage === "deployment_record" && command[0] !== "verify") {
				await json(join(directory, "deployment-record-receipt.json"), {
					...marker,
					ok: true,
					workspaceId: request.workspaceId,
				});
				await json(markerPath, marker);
			}
			return { processWasStarted: true, exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, ...manifest }) };
		};
		return { directory, request, manifest, marker, run, success, observe };
	}
	const old = await create("old");
	const live = await create("live");
	const budget = () => readLocalDeploymentTargetStageRecoveryBudget(old.manifest, stage);
	const registerLive = async () => {
		const result = await live.run(live.success);
		expect(result.deploymentOutcome).toBe("succeeded");
	};
	return { root, dist, old, live, budget, registerLive, create, eligible, authorization, markerPath };
}

async function failedPublication(
	directory: string,
	error: Error,
	command: Parameters<LocalDeploymentCommandRunner>[0],
	ctx: Parameters<LocalDeploymentCommandRunner>[1],
) {
	const blockingFailure = await classifyLocalRedeploymentStageFailure(directory, error, stage);
	const { commandOutputDirectory, attemptNumber, executionId } = ctx;
	const stdout = JSON.stringify({
		ok: false,
		status: "human_decision_required",
		error: String(error),
		blockingFailure,
	});
	await writeFile(join(commandOutputDirectory, "stdout.txt"), stdout);
	await json(join(commandOutputDirectory, "command-result.json"), {
		command,
		cwd: ctx.cwd,
		processWasStarted: true,
		processId: 123,
		exitCode: 2,
		signal: null,
		startedAtEpochMs: Date.now(),
		finishedAtEpochMs: Date.now(),
		attemptIdentity: { executionId, stage, attemptNumber, commandOutputDirectory },
	});
	return { processWasStarted: true, exitCode: 2, stdout, stderr: "" };
}
async function race(historical = false, priorFailure = false) {
	const context = await fixture();
	const { old, live, budget, markerPath } = context;
	const directory = old.directory;
	if (historical) {
		await context.registerLive();
		// 模拟旧版通过前置门禁、预留后才看见登记的时序。
		await rm(markerPath);
	}
	const prior = {
		classification: "verification_evidence_pending" as const,
		logicalResource: "session-readiness",
		originalErrorReference: live.directory,
		recoveryCondition: "等待会话连续性",
	};
	if (priorFailure) {
		const input = { binding: live.manifest, executionDirectory: live.directory, stage, attemptNumber: 1 } as const;
		expect(
			await reserveLocalDeploymentTargetStageAttempt({
				...input,
				recoveryEvidenceReady: false,
				recoveryEvidenceSha256: null,
			}),
		).toBe(true);
		await recordLocalDeploymentTargetStageFailure({ ...input, failure: prior });
	}
	const result = await old.run(async (command, ctx) => {
		if (priorFailure && command[0] === "observe")
			return {
				exitCode: 0,
				stdout: JSON.stringify({ evidenceSha256: "f".repeat(64), recoveryEvidenceReady: true }),
				stderr: "",
			};
		if (ctx.stage !== stage || command[0] === "observe") return old.success(command, ctx);
		expect((await budget())?.attempts.at(-1)?.executionId).toBe(old.request.executionId);
		await json(markerPath, live.marker);
		const error = new preparation.LocalRedeploymentIdentityMismatch(publicationPredecessorChanged);
		return failedPublication(directory, error, command, ctx);
	});
	expect(result.deploymentOutcome).toBe("human_decision_required");
	expect((await budget())?.blockingFailure).toEqual(priorFailure ? prior : null);
	const output = join(directory, "stage-command-originals", stage, "attempt-1");
	const { blockingFailure: failure } = JSON.parse(await readFile(join(output, "stdout.txt"), "utf8"));
	if (historical) {
		// 复原旧版在同一条尝试上登记的共享失败，原件仍由真实分类器、执行记录与预算 API 生成。
		await rm(join(directory, "local-deployment-execution-restriction.json"));
		await recordLocalDeploymentTargetStageFailure({
			binding: old.manifest,
			executionDirectory: directory,
			stage,
			attemptNumber: 1,
			failure,
		});
	}
	const next = await context.create("next", live.marker);
	return { ...context, next, output, failure };
}

describe("发布前驱变化", () => {
	it("准备期间另一条部署已登记，过期执行不写预算，重放不派发", async () => {
		const { old, registerLive, budget } = await fixture();
		await registerLive();
		const before = await budget();
		const run = vi.fn(old.success);
		const result = await old.run(run);
		expect(result.deploymentOutcome).toBe("human_decision_required");
		expect(result.recovery.condition).toContain("新执行 ID");
		expect(run.mock.calls.some(([command]) => command.at(-1) === stage)).toBe(false);
		run.mockClear();
		await old.run(run);
		expect(run).not.toHaveBeenCalled();
		expect(await budget()).toEqual(before);
	});
	it("登记损坏时不预留，仍清理、复盘，修复后允许同一 HOME 的规范路径别名", async () => {
		const { old, budget, markerPath, root } = await fixture();
		await writeFile(markerPath, "{");
		const run = vi.fn(old.success);
		const waiting = await old.run(run);
		expect(waiting.deploymentOutcome).toBe("machine_evidence_pending");
		expect(waiting.retrospective.status).toBe("pending");
		expect(run.mock.calls.some(([command]) => command.at(-1) === "staging_cleanup")).toBe(true);
		expect(await budget()).toBeNull();
		await rm(markerPath);
		const alias = join(root, "alias");
		await symlink(root, alias);
		vi.stubEnv("HOME", alias);
		expect((await old.run(run)).deploymentOutcome).toBe("succeeded");
	});
	it("实际运行目录与目标不同，交回明确的身份冲突", async () => {
		const { old, root, budget } = await fixture();
		const other = join(root, "different");
		await mkdir(join(other, ".cline/kanban"), { recursive: true });
		vi.stubEnv("HOME", other);
		const result = await old.run(old.success);
		expect(result.deploymentOutcome).toBe("human_decision_required");
		expect(result.recovery.condition).toContain("发布登记目录与目标不一致");
		expect(await budget()).toBeNull();
	});
	it("登记损坏时观察不就绪，恢复可读后指纹变化", async () => {
		const { next, live, markerPath } = await race(true);
		await writeFile(markerPath, "{");
		const unavailable = await next.observe();
		expect(unavailable.recoveryEvidenceReady).toBe(false);
		await json(markerPath, live.marker);
		const recovered = await next.observe();
		expect(recovered.recoveryEvidenceReady).toBe(true);
		expect(recovered.evidenceSha256).not.toBe(unavailable.evidenceSha256);
	});
	it("无关待证请求不能把身份冲突降级成可重试的机器缺证", async () => {
		const { old } = await fixture();
		const requests = join(old.directory, "machine-evidence-requests");
		await mkdir(requests);
		await json(join(requests, "prior.json"), {
			kind: "filesystem_path",
			stage: "candidate_bootstrap",
			path: old.directory,
		});
		for (const reason of [publicationPredecessorChanged, "其他 CLI 链接冲突"]) {
			const failure = await classifyLocalRedeploymentStageFailure(
				old.directory,
				new preparation.LocalRedeploymentIdentityMismatch(reason),
				stage,
			);
			expect(failure.classification).toBe("unclassified_failure");
			expect(failure.recoveryCondition).toContain("核对");
		}
	});
	it("旧版误标为待证的前驱冲突仍须复核原件，不能退回通用待证", async () => {
		const { old, next, output, failure } = await race(true);
		const legacy = {
			...failure,
			classification: "verification_evidence_pending",
			recoveryCondition: "原失败登记的核验条件或等价权威快照恢复",
		};
		const cause = JSON.parse(await readFile(failure.originalErrorReference, "utf8"));
		await json(failure.originalErrorReference, {
			...cause,
			classification: legacy.classification,
			recoveryCondition: legacy.recoveryCondition,
		});
		const report = JSON.parse(await readFile(join(output, "stdout.txt"), "utf8"));
		await json(join(output, "stdout.txt"), { ...report, blockingFailure: legacy });
		await recordLocalDeploymentTargetStageFailure({
			binding: old.manifest,
			stage,
			executionDirectory: old.directory,
			attemptNumber: 1,
			failure: legacy,
		});
		expect((await next.observe()).recoveryEvidenceReady).toBe(true);
		await rm(join(output, "command-result.json"));
		expect((await next.observe()).recoveryEvidenceReady).toBe(false);
	});
	it("预留时已有的其他门禁仍然阻塞，派发消费记录继续保留", async () => {
		const { budget, next } = await race(false, true);
		const before = await budget();
		expect(before?.consumedRecoveryEvidence).toHaveLength(1);
		expect((await next.run(next.success)).deploymentOutcome).toBe("machine_evidence_pending");
		expect(await budget()).toEqual(before);
	});
	it("版本化发布只有指针仍指向原代际时才确认本次未切换", async () => {
		const { root, old, failure } = await race();
		const record = await readLocalDeploymentExecution(old.directory);
		const expected = { schemaVersion: 1, releaseId: "a".repeat(64), revision: randomUUID(), previousReleaseId: null };
		const next = {
			...expected,
			releaseId: "b".repeat(64),
			revision: randomUUID(),
			previousReleaseId: expected.releaseId,
		};
		await json(join(old.directory, "release-publish-intent.json"), {
			operation: "publish",
			releaseRootDirectoryPath: root,
			expected,
			next,
			schemaVersion: 1,
		});
		const check = () => provesPublicationPredecessorFailure(old.directory, record, 1, failure, root);
		await json(join(root, "active-release.json"), expected);
		expect(await check()).toBe(true);
		await json(join(root, "active-release.json"), next);
		expect(await check()).toBe(false);
	});
	it("预留后才发现变化，保留失败原件，后继可发布", async () => {
		const { old, next, output } = await race();
		expect(await readFile(join(output, "stdout.txt"), "utf8")).toContain(publicationPredecessorChanged);
		expect((await old.run(old.success)).deploymentOutcome).toBe("human_decision_required");
		expect((await next.run(next.success)).deploymentOutcome).toBe("succeeded");
	});
	it("旧失败只读观察，两个后继同抢只消费一次，旧证据不可重放", async () => {
		const { next, live, create, budget } = await race(true);
		const other = await create("other", live.marker);
		const before = await budget();
		const observed = await next.observe();
		expect(observed.recoveryEvidenceReady).toBe(true);
		expect(await other.observe()).toEqual(observed);
		expect(await budget()).toEqual(before);
		const results = await Promise.all(
			[next, other].map((item) =>
				item.run(async (command, ctx) =>
					command[0] === "observe"
						? { exitCode: 0, stdout: JSON.stringify(observed), stderr: "" }
						: item.success(command, ctx),
				),
			),
		);
		expect(results.map((result) => result.deploymentOutcome).sort()).toEqual([
			"human_decision_required",
			"succeeded",
		]);
		const after = await budget();
		expect(after?.attempts).toHaveLength(3);
		expect(after?.consumedRecoveryEvidence).toHaveLength(1);
		expect(after?.blockingFailure).toBeNull();
		await next.run(next.success);
		await other.run(other.success);
		expect(await budget()).toEqual(after);
	});
	it("同一发布预算快照在锁内仅放行一次，换后继或用新快照重放也拒绝", async () => {
		const { next, live, create, budget } = await race(true);
		const other = await create("other", live.marker);
		const expectedBudget = await budget();
		if (!expectedBudget) throw new Error("未生成历史失败预算");
		const evidence = await next.observe();
		expect(evidence.recoveryEvidenceReady).toBe(true);
		const reserve = (item: typeof next) =>
			reserveLocalDeploymentTargetStageAttempt({
				binding: item.manifest,
				executionDirectory: item.directory,
				stage,
				attemptNumber: 1,
				expectedBudget,
				recoveryEvidenceReady: evidence.recoveryEvidenceReady,
				recoveryEvidenceSha256: evidence.evidenceSha256,
				revalidateEvidence: async () =>
					(await observePublicationPredecessorRecovery(item.directory, expectedBudget, item.manifest))
						?.evidenceSha256 === evidence.evidenceSha256,
			});
		const results = await Promise.all([reserve(next), reserve(other)]);
		expect(results.filter(Boolean)).toHaveLength(1);
		const loser = results[0] ? other : next;
		expect(await reserve(loser)).toBe(false);
		const current = await budget();
		expect(current?.consumedRecoveryEvidence).toHaveLength(1);
		expect(
			await reserveLocalDeploymentTargetStageAttempt({
				binding: loser.manifest,
				executionDirectory: loser.directory,
				stage,
				attemptNumber: 1,
				expectedBudget: current,
				recoveryEvidenceReady: true,
				recoveryEvidenceSha256: evidence.evidenceSha256,
			}),
		).toBe(false);
		expect(await budget()).toEqual(current);
	});
	it("拒绝冻结请求和清单自洽但端口不同的旧执行，失败后的只读核验不妨碍恢复", async () => {
		const { next, old } = await race(true);
		const record = await readLocalDeploymentExecution(old.directory);
		const terminal = record.observations.find((item) => item.stage === stage && item.kind === "command_failed");
		if (!terminal || record.manifest.schemaVersion !== 2) throw new Error("未生成发布失败");
		record.observations.push({
			...terminal,
			sequence: record.observations.length + 1,
			kind: "effect_verification_failed",
			commandFailureKind: undefined,
		});
		const path = join(old.directory, "local-deployment-execution.json");
		await json(path, record);
		expect((await next.observe()).recoveryEvidenceReady).toBe(true);
		const frozen = await preparation.readFrozenLocalRedeploymentRequest(old.directory);
		frozen.request.runtimeIdentity.runtimePort++;
		record.manifest.runtimeIdentity.runtimePort++;
		frozen.requestSha256 = preparation.localRedeploymentSha256(JSON.stringify(frozen.request));
		record.manifest.redeploymentRequestSha256 = frozen.requestSha256;
		await json(join(old.directory, "frozen-redeployment-request.json"), frozen);
		await json(path, record);
		expect(await preparation.readFrozenLocalRedeploymentRequest(old.directory)).toEqual(frozen);
		expect((await next.observe()).recoveryEvidenceReady).toBe(false);
	});
	it("旧执行首次未启动时按预算中的末次尝试复核", async () => {
		const { old, next, budget, output, failure } = await race(true);
		const expectedBudget = await budget();
		if (!expectedBudget) throw new Error("缺少旧预算");
		const record = await readLocalDeploymentExecution(old.directory);
		const intent = record.observations.find((event) => event.stage === stage);
		if (!intent) throw new Error("缺少旧派发记录");
		const second = join(old.directory, "stage-command-originals", stage, "attempt-2");
		const updated = record.observations.flatMap((entry) => {
			if (entry.stage !== stage) return [entry];
			const moved = { ...entry, commandOutputDirectory: second, attemptNumber: 2 };
			return entry === intent ? [entry, { ...entry, kind: "command_not_started" as const }, moved] : [moved];
		});
		record.observations = updated.map((entry, i) => ({ ...entry, sequence: i + 1 }));
		await json(join(old.directory, "local-deployment-execution.json"), record);
		await rename(output, second);
		const path = join(second, "command-result.json");
		const command = JSON.parse(await readFile(path, "utf8"));
		command.attemptIdentity = { ...command.attemptIdentity, commandOutputDirectory: second, attemptNumber: 2 };
		await json(path, command);
		expect((await next.observe()).recoveryEvidenceReady).toBe(false);
		const latest = expectedBudget.attempts.at(-1);
		if (!latest) throw new Error("缺少尝试");
		latest.attemptNumber = 2;
		const observe = async () =>
			(await observePublicationPredecessorRecovery(next.directory, expectedBudget))?.recoveryEvidenceReady;
		expect(await observe()).toBe(false);
		await mkdir(output);
		const prior = {
			...command,
			attemptIdentity: { ...command.attemptIdentity, attemptNumber: 1, commandOutputDirectory: output },
		};
		await json(join(output, "command-result.json"), prior);
		expect(await observe()).toBe(false);
		await json(join(output, "command-result.json"), {
			...prior,
			processWasStarted: false,
			processId: null,
			exitCode: null,
		});
		expect(await observe()).toBe(true);
		const unsettled = record.observations.filter((event) => event.kind !== "command_not_started");
		await json(join(old.directory, "local-deployment-execution.json"), { ...record, observations: unsettled });
		expect(await observe()).toBe(false);
		expect(expectedBudget.blockingFailure).toEqual(failure);
	});
	it("锁内复核拒绝观察后消失的原件，不消费预算", async () => {
		const { next, output, budget } = await race(true);
		const before = await budget();
		const evidence = await next.observe();
		expect(evidence.recoveryEvidenceReady).toBe(true);
		const result = await next.run(async (command, ctx) => {
			if (command[0] !== "observe") return next.success(command, ctx);
			await rename(join(output, "stdout.txt"), join(output, "missing"));
			return { exitCode: 0, stdout: JSON.stringify(evidence), stderr: "" };
		});
		expect(result.deploymentOutcome).toBe("machine_evidence_pending");
		expect(await budget()).toEqual(before);
	});
	it("错目标、授权失效、登记或线上不符、原件不完整及已派发提升均保持阻断", async () => {
		const { old, live, next, dist, output, budget, failure, authorization, eligible, markerPath } = await race(true);
		const before = await budget();
		const blocked = async () => expect((await next.observe()).recoveryEvidenceReady).toBe(false);
		expect((await next.observe()).recoveryEvidenceReady).toBe(true);
		eligible.mockResolvedValueOnce(null);
		await blocked();
		authorization.mockRejectedValueOnce(new Error("授权失效"));
		await blocked();
		for (const [path, edit] of [
			[join(old.directory, "local-deployment-execution.json"), (text: string) => text.replace("39984", "39985")],
			[
				join(old.directory, "local-deployment-execution.json"),
				(text: string) => text.replace("human_decision_required", "machine_evidence_pending"),
			],
			[
				join(live.directory, "local-deployment-execution.json"),
				(text: string) => text.replace("effect_verified", "effect_verification_failed"),
			],
			[
				join(next.directory, "local-deployment-execution.json"),
				(text: string) => text.replace(live.marker.deploymentId, randomUUID()),
			],
			[markerPath, (text: string) => text.replace(live.marker.deployedSourceCommit, "b".repeat(40))],
			[
				join(live.directory, "deployment-record-receipt.json"),
				(text: string) => text.replace(live.request.executionId, randomUUID()),
			],
			[join(dist, "cli.js"), () => "old"],
			[join(output, "command-result.json"), (text: string) => text.replace(old.request.executionId, randomUUID())],
			[
				join(output, "stdout.txt"),
				(text: string) => text.replace("human_decision_required", "machine_evidence_pending"),
			],
			[
				failure.originalErrorReference,
				(text: string) => text.replace(publicationPredecessorChanged, `${publicationPredecessorChanged}！`),
			],
		] as const) {
			const original = await readFile(path, "utf8");
			await rm(path);
			await blocked();
			const changed = edit(original);
			expect(changed).not.toEqual(original);
			await writeFile(path, changed, { mode: 0o755 });
			await blocked();
			await writeFile(path, original);
		}
		expect((await next.observe()).recoveryEvidenceReady).toBe(true);
		await rename(join(output, "stdout.txt"), join(output, "copied"));
		await symlink(join(output, "copied"), join(output, "stdout.txt"));
		await blocked();
		await rm(join(output, "stdout.txt"));
		await rename(join(output, "copied"), join(output, "stdout.txt"));
		for (const file of [
			"runtime-restart-acceptance.json",
			"deployment-registration-intent.json",
			"deployment-record-receipt.json",
			"release-publish-intent.json",
			"standard-command-originals/promote-bound-candidate-original",
		]) {
			const path = join(old.directory, file);
			await mkdir(path);
			await blocked();
			await rm(path, { recursive: true });
		}
		expect(await budget()).toEqual(before);
	});
});
async function decisionFixture() {
	const env = await fixture();
	const git = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(git.cleanup);
	const repo = git.createNonBareRepository({ repositoryDirectoryName: "source" });
	const commit = async (name: string, date: string) => {
		await writeFile(join(repo.repositoryPath, name), name);
		return repo.commitAllRepositoryFilesAtDate({ message: name, authorAndCommitterIsoDate: date });
	};
	const previous = await commit("base", beforeAnswer);
	const old = await commit("old", beforeAnswer);
	const unrelated = await commit("other", afterAnswer);
	const correction = await commit("correction", afterAnswer);
	const state = await changedDecision(env.root);
	const save = async (...shas: string[]) => {
		const observedTaskCommits = await Promise.all(
			shas.map(async (commitSha) => ({
				commitSha,
				stablePatchId: await computeStablePatchId(repo.repositoryPath, commitSha),
			})),
		);
		const entry = {
			taskId: syntheticTask.taskId,
			baseRef: "main",
			lastWorkspaceGitSnapshot: null,
			incarnations: [
				{
					incarnationId: "fixture",
					initialBaseCommit: previous,
					captureSource: "worktree_creation",
					startedAt: 100,
					observedTaskCommits,
				},
			],
		};
		await json(join(state.directory, "task-commit-integration-provenance.json"), {
			schemaVersion: 1,
			tasks: { [syntheticTask.taskId]: entry },
		});
	};
	await save(old, correction);
	const marker = { ...env.live.marker, deployedSourceCommit: previous };
	await json(env.markerPath, marker);
	const prepare = (name: string, tip: string) => env.create(name, marker, { path: repo.repositoryPath, tip });
	return { env, state, prepare, previous, old, unrelated, correction, save, repo };
}
it("部署卡与已结束的提交卡不同，未通知、已答旧产物均未触发发布；同目标换新候选后才切换", async () => {
	const { env, state, prepare, unrelated, correction } = await decisionFixture();
	const pointer = join(env.root, "published");
	await writeFile(pointer, "initial");
	const deploy = async (name: string, tip: string) => {
		const run = await prepare(name, tip);
		return run.run(async (command, context) => {
			if (command.at(-1) === stage && command[0] !== "verify")
				await assertDeploymentDecisions(run.request, run.manifest.previousDeployedSourceCommit, () =>
					writeFile(pointer, tip),
				);
			return run.success(command, context);
		});
	};
	const before = await env.budget();
	const pending = await deploy("pending", unrelated);
	expect(pending.recovery.condition).toContain("work1 D-test@1 → D-test@2 未答复");
	expect(pending.recovery.condition).toContain("卡 work1 已结案");
	expect(pending.recovery.condition).toContain("部署卡不代答");
	expect(pending.recovery.condition).not.toContain(privateText);
	expect(await readFile(pointer, "utf8")).toBe("initial");
	await state.answer("adapted");
	const stale = await deploy("stale", unrelated);
	expect(stale.recovery.condition).toContain("缺少答复后的本卡新提交");
	expect(await readFile(pointer, "utf8")).toBe("initial");
	expect(await env.budget()).toEqual(before);
	expect((await deploy("fresh", correction)).deploymentOutcome).toBe("succeeded");
	expect(await readFile(pointer, "utf8")).toBe(correction);
}, 30000);

it("只查本次区间。首发不跳过，不受影响答复留痕，后续答复不能抵消之前的受影响义务", async () => {
	const { state, prepare, previous, old, unrelated } = await decisionFixture();
	const { request } = await prepare("inspect", unrelated);
	await assertDeploymentDecisions(request, old, async () => {});
	await expect(assertDeploymentDecisions(request, null, async () => {})).rejects.toThrow("未答复");
	await state.answer("not_affected");
	await assertDeploymentDecisions(request, previous, async () => {});
	const audit = await readFile(join(state.root, "gate", "deployment-verdicts.jsonl"), "utf8");
	expect(audit).toContain("work1 D-test@1 → D-test@2");
	expect(audit).not.toContain(privateText);
	await state.issue(3);
	await state.answer("adapted", 3);
	await state.issue(4);
	await state.answer("not_affected", 4);
	await expect(assertDeploymentDecisions(request, previous, async () => {})).rejects.toThrow(/@2.*@3.*新提交/);
	expect(await readFile(join(state.root, "gate", "deployment-verdicts.jsonl"), "utf8")).toBe(audit);
	await writeFile(recordsPaths.taskDecisionDependencies(state.root), "");
	await expect(assertDeploymentDecisions(request, previous, async () => {})).rejects.toThrow(/work1.*缺登记/);
	await writeFile(join(state.directory, "task-commit-integration-provenance.json"), "{");
	await expect(assertDeploymentDecisions(request, previous, async () => {})).rejects.toThrow(/归属.*work1/);
}, 30000);

it("只接受本机浏览器本人对本次候选、前驱和具体阻塞项的放行，预检不消费，切版时只用一次", async () => {
	const { state, prepare, previous, old, unrelated, env } = await decisionFixture();
	const { request } = await prepare("override", unrelated);
	const instanceId = "abcdefghijkl";
	vi.spyOn(instanceIdentity, "readPersistentKanbanInstanceIdentityIfAlreadyCreated").mockResolvedValue({
		persistentKanbanInstanceId: instanceId,
		displayName: "fixture",
		createdAtEpochMs: 1,
	});
	const grant = {
		action: "authorize_deployment_decision_override",
		instanceId,
		taskId: request.taskId,
		workspaceId: request.workspaceId,
		executionId: request.executionId,
		previousDeployedSourceCommit: previous,
		candidateSourceCommit: unrelated,
		blockers: ["卡 work1 D-test@1 → D-test@2 未答复"],
		expiresAtEpochMs: Date.now() + 60000,
	};
	await collectBrowserRecord(
		state.storage,
		{
			v: 3,
			recordId: randomUUID(),
			instanceId,
			browserSessionId: "verified",
			recordedAt: Date.now(),
			channel: "conversation",
			kind: "message",
			entries: [{ text: JSON.stringify(grant), composed: true }],
		},
		{ actor: "verified_browser", sessionId: "verified", rejectText: () => false },
	);
	const reference = (await readBrowserUtterances(state.storage)).utterances.at(-1)?.utteranceId;
	const approved = { ...request, decisionOverrideUtteranceId: reference };
	await expect(
		assertDeploymentDecisions({ ...approved, candidateSourceCommit: old }, previous, async () => {}),
	).rejects.toThrow("未答复");
	await expect(assertDeploymentDecisions(approved, null, async () => {})).rejects.toThrow("未答复");
	await assertDeploymentDecisions(approved, previous);
	const publish = vi.fn(async () => {});
	await expect(
		assertDeploymentDecisions(approved, previous, publish, async () => {
			throw new Error("Stop");
		}),
	).rejects.toThrow("Stop");
	expect(publish).not.toHaveBeenCalled();
	await assertDeploymentDecisions(approved, previous, async () => {});
	await expect(assertDeploymentDecisions(approved, previous, async () => {})).rejects.toThrow("已消费");
	const receipt = await readFile(
		join(env.root, ".cline", "kanban", "deployment-decision-overrides", `${request.executionId}.json`),
		"utf8",
	);
	expect(JSON.parse(receipt)).toMatchObject({ reference, grant });
	expect(receipt).not.toContain(privateText);
}, 30000);

it("发布预检后改口，终检拒绝写入且凭失败原件释放本次预算，重新准备可发布", async () => {
	const { state, env, prepare, previous, unrelated } = await decisionFixture();
	await state.answer("not_affected");
	const candidate = await prepare("late", unrelated);
	const write = vi.fn(async () => {});
	const result = await candidate.run(async (command, ctx) => {
		if (ctx.stage !== stage || command[0] === "observe") return candidate.success(command, ctx);
		await state.issue(3);
		try {
			await assertDeploymentDecisions(candidate.request, previous, write);
		} catch (error) {
			if (!(error instanceof preparation.LocalRedeploymentIdentityMismatch)) throw error;
			return failedPublication(candidate.directory, error, command, ctx);
		}
		throw new Error("漏拦");
	});
	expect(write).not.toHaveBeenCalled();
	expect(result.recovery.condition).toContain("D-test@2 → D-test@3");
	expect((await env.budget())?.blockingFailure).toBeNull();
	await state.answer("not_affected", 3);
	const next = await prepare("again", unrelated);
	expect((await next.run(next.success)).deploymentOutcome).toBe("succeeded");
}, 30000);

it("无提交归属的未启动卡和同号新卡不受旧改口影响，核验期间再改口须重新匹配", async () => {
	const { state, prepare, previous, unrelated, save, old } = await decisionFixture();
	const { request } = await prepare("unused", unrelated);
	const write = vi.fn(async () => {});
	await rm(join(state.directory, "task-commit-integration-provenance.json"));
	await expect(assertDeploymentDecisions(request, previous, write)).rejects.toThrow(/work1.*归属/);
	await json(join(state.directory, "board.json"), {
		columns: [{ id: "backlog", cards: [{ id: syntheticTask.taskId, createdAt: syntheticTask.taskCreatedAt }] }],
	});
	await json(join(state.directory, "task-commit-integration-provenance.json"), { schemaVersion: 1, tasks: {} });
	await assertDeploymentDecisions(request, previous, write);
	expect(write).toHaveBeenCalledTimes(1);
	await save(old);
	const board = (createdAt: number) =>
		json(join(state.directory, "board.json"), {
			columns: [{ id: "done", cards: [{ id: syntheticTask.taskId, createdAt }] }],
		});
	await board(200);
	await assertDeploymentDecisions(request, previous, write);
	expect(write).toHaveBeenCalledTimes(2);
	await board(syntheticTask.taskCreatedAt);
	await state.answer("not_affected");
	let revision = false;
	await expect(
		assertDeploymentDecisions(
			request,
			async () => {
				if (!revision) {
					revision = true;
					await state.issue(3);
				}
				return previous;
			},
			write,
		),
	).rejects.toThrow(/@2.*@3/);
	expect(write).toHaveBeenCalledTimes(2);
}, 30000);

it("按补丁关联时，答复后重做的相同补丁不能给旧候选补上时间证据", async () => {
	const { state, prepare, previous, old, save, repo } = await decisionFixture();
	const { request } = await prepare("copied", old);
	await state.answer("adapted");
	const { worktreePath } = repo.createLinkedWorktree({
		worktreeDirectoryName: "repeat",
		branchName: "repeat",
		startPoint: previous,
	});
	await writeFile(join(worktreePath, "old"), "old");
	const newer = repo.commitAllRepositoryFilesAtDate({
		workingDirectoryPath: worktreePath,
		message: "repeat",
		authorAndCommitterIsoDate: afterAnswer,
	});
	await save(newer);
	const write = vi.fn(async () => {});
	await expect(assertDeploymentDecisions(request, previous, write)).rejects.toThrow("缺少答复后");
	await json(join(state.directory, "board.json"), {
		columns: [{ id: "done", cards: [{ id: syntheticTask.taskId, createdAt: Date.parse("2025-01-01T02:00:00Z") }] }],
	});
	await expect(assertDeploymentDecisions(request, previous, write)).rejects.toThrow("建卡身份");
	expect(write).not.toHaveBeenCalled();
}, 30000);

it("结案列里的原地卡未答复仍拦，答复后免查新提交并记录例外", async () => {
	const { state, prepare, previous, old } = await decisionFixture();
	const { request } = await prepare("inplace", old);
	const board = (id: string) =>
		json(join(state.directory, "board.json"), {
			columns: [
				{
					id,
					cards: [{ id: syntheticTask.taskId, createdAt: syntheticTask.taskCreatedAt, worktreeMode: "inplace" }],
				},
			],
		});
	const write = vi.fn(async () => {});
	await board("review");
	await expect(assertDeploymentDecisions(request, previous, write)).rejects.not.toThrow("已结案");
	await board("trash");
	await expect(assertDeploymentDecisions(request, previous, write)).rejects.toThrow(
		/卡 work1 已结案.*创建它的卡.*代答/,
	);
	expect(write).not.toHaveBeenCalled();
	await state.answer("adapted");
	await assertDeploymentDecisions(request, previous, write);
	expect(write).toHaveBeenCalledTimes(1);
	const audit = await readFile(join(state.root, "gate", "deployment-verdicts.jsonl"), "utf8");
	expect(JSON.parse(audit)).toMatchObject({ inplace: ["卡 work1 D-test@1 → D-test@2"], unaffected: [] });
}, 30000);
