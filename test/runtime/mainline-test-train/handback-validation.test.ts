import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as coordination from "../../../src/cross-device-sync/coordination";
import { digest, enablePublicFirst, publicDestination } from "../../../src/cross-device-sync/public-first";
import { syncTask } from "../../../src/cross-device-sync/task-sync";
import * as train from "../../../src/cross-device-sync/train-integration";
import { FAILURE_CAPABILITIES } from "../../../src/mainline-test-train/handback-assessment";
import { evidenceDigest } from "../../../src/mainline-test-train/handback-evidence";
import {
	handbackSubject,
	revokeHandback,
	saveObservations,
	saveSupplement,
} from "../../../src/mainline-test-train/handback-history";
import * as planner from "../../../src/mainline-test-train/handback-plan";
import * as tracking from "../../../src/mainline-test-train/handback-tracking";
import { assessHandback, prepareHandbackRecheck } from "../../../src/mainline-test-train/handback-validation";
import {
	assessTaskValidation,
	prepareTaskValidationRecheck,
	WORK_VALIDATION_CAPABILITY,
} from "../../../src/mainline-test-train/task-validation-reuse";
import * as supervision from "../../../src/mainline-test-train/train-supervision";
import { capturePackagedCliSnapshot } from "../../../src/validation-cache/shared-validation-receipt-store";
import { DIST_TRIGGERED_RUNTIME_TEST } from "../../runtime-integration-serial-files";
import { createHandbackWorkspace, fixture, withTrain } from "./handback-fixture";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return digest(text);
}
const taskId = "task";
const operationId = "operation";
const commandId = "a".repeat(32);

// 真实隔离的 Remote-first 与操作文件。规划结果、测试分段、在线列车和卡片状态为可控样本。
async function setup(
	kind:
		| "train"
		| "candidate"
		| "both"
		| "preview"
		| "pass"
		| "supplement"
		| "protected"
		| "local"
		| "local-train"
		| "dependency"
		| "reporter"
		| "alternate-node" = "candidate",
	packaged = false,
) {
	const local = kind.startsWith("local");
	const { ws } = createHandbackWorkspace();
	const repo = ws.createNonBareRepository({ repositoryDirectoryName: "repo", initialBranchName: "main" });
	const origin = ws.createBareRepository({ repositoryDirectoryName: "origin.git" });
	const privateRepo =
		kind === "local-train" ? ws.createBareRepository({ repositoryDirectoryName: "coord.git" }) : null;
	const root = realpathSync(repo.repositoryPath);
	const git = (...args: string[]) => repo.runGit(args).stdout.trim();
	const commit = (message: string) =>
		repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-18T00:00:00Z" });
	const policySha256 = write(
		join(root, "test/mainline-test-train-policy.json"),
		JSON.stringify({ schemaVersion: 1, enabled: true, highBlastRadiusPathGlobs: ["scripts/**"] }),
	);
	if (kind === "reporter") {
		write(join(root, "web-ui/vitest.config.ts"), 'import "../src/example.js";');
	}
	if (kind === "dependency") {
		write(join(root, "scripts/plan-base-branch-sync-validation.ts"), 'import "../src/policy";');
		write(join(root, "src/policy.ts"), 'export {a} from "./example";');
		write(join(root, "src/example.ts"), "export const a=2;");
	}
	if (packaged) write(join(root, ".gitignore"), "dist\n");
	const base = commit("base");
	git("remote", "add", "origin", origin.repositoryPath);
	git("push", "origin", "main");
	git("config", "kanban.crossDeviceSync.publicationApproval", "prompt");
	git("checkout", "--detach");
	const destination = await publicDestination(root);
	if (!local) await enablePublicFirst(root, destination.fingerprint);
	const path = kind === "protected" ? "scripts/plan-base-branch-sync-validation.ts" : "src/example.ts";
	write(join(root, path), "export const a=0;");
	commit("change");
	const prepared = local
		? { candidate: git("rev-parse", "HEAD"), approval: "local" }
		: await syncTask(root, { mode: "prepare" });
	if (!("approval" in prepared)) throw new Error("missing candidate");
	const candidate = prepared.candidate;
	const tree = git("rev-parse", "HEAD^{tree}");
	const { plan: initial, evidence, pass } = fixture();
	const source = kind === "train" ? "train" : "candidate";
	const plan: planner.OperationPlan = {
		...initial,
		...planner.environments(root),
		source,
		operationId,
		taskId,
		baseTree: git("rev-parse", `${base}^{tree}`),
		binding: {
			...initial.binding,
			fixedBaseCommitSha: base,
			candidateHeadSha: candidate,
			candidateTreeOid: tree,
			policySha256,
		},
	};
	evidence.startedAtMs = Date.now() - 1000;
	if (privateRepo) {
		git("remote", "add", "fixture", privateRepo.repositoryPath);
		git("config", "kanban.crossDeviceSync.coordinationRemote", "fixture");
		vi.spyOn(coordination, "resolveVerifiedCoordinationRemote").mockResolvedValue(privateRepo.repositoryPath);
		git("push", "fixture", `main:${coordination.coordinationRemoteRef("main", "conditional", plan.platformKey)}`);
	}
	if (kind === "both" || kind === "train" || kind === "local-train") {
		withTrain(plan);
		const gate = plan.train?.preLandMainlineHealthGate;
		if (!gate) throw new Error("missing train");
		Object.assign(gate.decision, {
			targetCommitSha: base,
			targetTreeOid: plan.baseTree,
			issuedAtMs: evidence.startedAtMs - 500,
			expiresAtMs: Date.now() + 60_000,
		});
		vi.spyOn(train, "readVerifiedConditionalTrainDecision").mockResolvedValue(gate.decision);
	}
	if (kind === "train" || kind === "pass") {
		evidence.segments.splice(4, 1, ...(kind === "pass" ? [pass()] : []));
		if (kind === "train") plan.webFiles = [];
		evidence.exitCode = 0;
		evidence.probes = [];
		evidence.advice = null;
	}
	if (kind === "supplement") {
		evidence.exitCode = 143;
		evidence.segments.push({ name: "collection_interrupted", signal: "SIGTERM", files: null, exitCode: 143 });
		evidence.advice = null;
	}
	const packageProof = (content: string) => {
		write(join(root, "dist/cli.js"), content);
		return {
			name: "packaged",
			exitCode: 0,
			signal: null,
			files: [{ file: DIST_TRIGGERED_RUNTIME_TEST, passed: 1, total: 1, failures: [] }],
			packagedCliSha256: capturePackagedCliSnapshot(root)?.sha256,
		};
	};
	if (packaged) {
		plan.packaged = true;
		evidence.segments.push(packageProof("original"));
	}
	const gitDir = git("rev-parse", "--absolute-git-dir");
	const dir = join(gitDir, "base-branch-sync", "durable-operations", operationId);
	const records = join(gitDir, "handback-assessments");
	mkdirSync(records);
	const selectedNode = kind === "alternate-node" ? join(ws.fixtureRootDirectoryPath, "node") : process.execPath;
	if (kind === "alternate-node") symlinkSync(process.execPath, selectedNode);
	const frozen = planner.collectionPlan(plan, selectedNode);
	const original = kind === "preview" ? initial : plan;
	evidence.planDigest = evidenceDigest(original);
	const id = saveObservations(records, source, [], original, evidence);
	const planSha256 = evidenceDigest(frozen);
	write(join(dir, "handback", `${planSha256}.plan.json`), JSON.stringify(frozen));
	write(
		join(dir, "operation-state.json"),
		JSON.stringify({
			sessionId: "session",
			operationId,
			taskId,
			worktree: root,
			handbackMode: "failure",
			fixedBaseTip: base,
			baseRef: "main",
			publicIntent: local ? undefined : "AUTO_ROUTE_FROM_TOPOLOGY",
			publicProtocol: local ? undefined : `v1:${destination.fingerprint}`,
		}),
	);
	const commandDir = join(dir, "commands", commandId);
	const stdoutPath = join(commandDir, "stdout"),
		stderrPath = join(commandDir, "stderr");
	const stdoutSha256 = write(
		stdoutPath,
		`output\n${JSON.stringify({ digest: id, originalExitCode: evidence.exitCode, retryCollection: false, disposition: "needs_evidence", reason: "tracking_unconfirmed" })}\n`,
	);
	const stderrSha256 = write(stderrPath, "");
	const commandPath = join(commandDir, "command.json");
	const binding = {
		attempt: commandId,
		operationId,
		planSha256,
		base,
		candidate,
		tree,
		contentManifestSha256: plan.manifest,
	};
	const commandSha256 = write(
		commandPath,
		JSON.stringify({
			stage: "handback-assessment",
			completionObservation: { contentStable: true },
			assessmentBinding: binding,
			status: "COMPLETED",
			returncode: evidence.exitCode,
			cwd: root,
			argv: frozen.commands[0].argv,
			stdoutPath,
			stderrPath,
			stdoutSha256,
			stderrSha256,
		}),
	);
	const data = {
		schemaVersion: 1,
		operationId,
		taskId,
		base,
		candidate,
		tree,
		commandId,
		commandSha256,
		planSha256,
		digest: id,
	};
	const statePath = join(dir, "operation-state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8"));
	const attempt = {
		...data,
		manifest: plan.manifest,
		subject: handbackSubject(original),
		originalExitCode: evidence.exitCode,
		collection: { commandId, id: commandId, exitCode: evidence.exitCode, sha256: commandSha256 },
	};
	function register(fields: Record<string, unknown> = {}) {
		write(statePath, JSON.stringify({ ...state, failureAssessments: [{ ...attempt, ...fields }] }));
	}
	register();
	function registerSupplement(supersededPackageDecisionSha256?: string) {
		const id2 = "b".repeat(32);
		const sub = join(dir, "commands", id2);
		const sha256 = write(
			join(sub, "command.json"),
			JSON.stringify({
				...JSON.parse(readFileSync(commandPath, "utf8")),
				stage: "handback-supplement",
				assessmentBinding: { ...binding, attempt: id2 },
				argv: [...frozen.commands[0].argv.slice(0, 4), "complete", id],
				stdoutPath: join(sub, "stdout"),
				stderrPath: join(sub, "stderr"),
				stdoutSha256: write(join(sub, "stdout"), "ok"),
				stderrSha256: write(join(sub, "stderr"), ""),
			}),
		);
		register({
			supersededPackageDecisionSha256,
			supplement: { id: id2, commandId: id2, sha256, exitCode: evidence.exitCode },
			supplementSha256: digest(readFileSync(join(records, `${id}.supplement`), "utf8")),
		});
	}
	const activate = (changes: Record<string, unknown> = {}) => {
		const body = JSON.stringify({ ...data, ...changes });
		const key = digest(body);
		write(join(dir, "handback", `${key}.json`), body);
		write(join(dir, "handback/current.json"), JSON.stringify(key));
		return `${operationId}/${key}`;
	};
	const context = activate();
	const replan = vi.spyOn(planner, "freezeOperationPlan");
	if (kind !== "protected" && kind !== "dependency" && kind !== "reporter") replan.mockResolvedValue(plan);
	const tracker = vi.spyOn(tracking, "findTracker").mockResolvedValue(kind === "pass" ? null : "fix");
	const assess = () => assessHandback(root, taskId, context);
	const issue = async () => {
		const { assessmentSha256, handbackAssessment } = await assess();
		write(join(dir, "handback", `${assessmentSha256}.decision.json`), JSON.stringify(handbackAssessment));
		register({ decisionSha256: assessmentSha256 });
		return assessmentSha256;
	};
	const recheck = async () => prepareHandbackRecheck(root, taskId, `${context}/${await issue()}`);
	const publish = async (confirm: () => Promise<boolean>, refuse?: () => Promise<string | null>) =>
		syncTask(root, { mode: "publish", validated: candidate, handbackRecheck: await recheck() }, confirm, refuse);
	return {
		root,
		context,
		registerSupplement,
		packageProof,
		git,
		issue,
		statePath,
		assess,
		recheck,
		publish,
		tracker,
		privateRepo,
		origin,
		base,
		candidate,
		id,
		records,
		dir,
		commandPath,
		stdoutPath,
		replan,
		plan,
		activate,
		frozen,
	};
}

async function pairedPublication() {
	const f = await setup("both");
	const { dir, statePath, root, candidate, base } = f;
	const state = () => JSON.parse(readFileSync(statePath, "utf8"));
	const failureReference = `${f.context}/${await f.issue()}`;
	write(statePath, JSON.stringify({ ...state(), handbackMode: WORK_VALIDATION_CAPABILITY }));
	const tree = f.plan.binding.candidateTreeOid;
	const context = JSON.stringify({
		schemaVersion: 2,
		capability: WORK_VALIDATION_CAPABILITY,
		taskId,
		operationId,
		base,
		candidate,
		tree,
		history: "clear",
		failureReference,
	});
	const key = digest(context);
	write(join(dir, "handback", `${key}.json`), context);
	write(join(dir, "handback/current-task.json"), JSON.stringify(key));
	const taskValidation = await assessTaskValidation(root, taskId, `${operationId}/${key}`);
	const assessmentSha256 = digest(JSON.stringify(taskValidation));
	const taskReference = `${operationId}/${key}/${assessmentSha256}`;
	const argv = ["/node/npm", "run", "check:task", "--", "--base", base];
	const coverage = ["lint", "typecheck", "affected-tests"];
	const plan = JSON.stringify({
		schemaVersion: 2,
		requiredExecutorCapabilities: [WORK_VALIDATION_CAPABILITY],
		validationScope: "affected",
		taskValidation,
		candidateBinding: f.plan.binding,
		commands: [{ name: "tier1-affected-check", argv, coverage }],
		obligations: {
			role: "primary",
			carried: [],
			required: coverage,
			inputs: {},
			selection: { rootTests: [], guards: [], overflow: [], webMode: "skip" },
		},
	});
	const planSha256 = digest(plan);
	write(join(dir, "handback", `${planSha256}.plan.json`), plan);
	const commandId = "b".repeat(32);
	const exec = join(dir, "commands", commandId);
	const stdoutPath = join(exec, "stdout"),
		stderrPath = join(exec, "stderr");
	const logs = {
		stdoutPath,
		stderrPath,
		stdoutSha256: write(stdoutPath, "passed"),
		stderrSha256: write(stderrPath, ""),
	};
	const sourceCommandRecordPath = join(exec, "command.json");
	const record = {
		kind: "base-branch-sync-current-tree-validation",
		schemaVersion: 1,
		operationId,
		taskId,
		worktree: root,
		sessionId: "session",
		context: "task-tree",
		fixedBaseTip: base,
		candidateHeadSha: candidate,
		treeOid: tree,
		contentManifestSha256: f.plan.manifest,
		planSha256,
		argv,
		coverage,
	};
	const sourceCommandRecordSha256 = write(
		sourceCommandRecordPath,
		JSON.stringify({
			stage: "validation",
			status: "COMPLETED",
			returncode: 0,
			argv,
			validationBinding: record,
			completionObservation: { contentStable: true, tests: [] },
			...logs,
		}),
	);
	const path = join(exec, "current-tree-validation.json");
	const sha256 = write(
		path,
		JSON.stringify({
			...record,
			sourceCommandRecordPath,
			sourceCommandRecordSha256,
			status: "passed",
			exitCode: 0,
			...logs,
		}),
	);
	write(
		statePath,
		JSON.stringify({
			...state(),
			validationRecords: [{ path, sha256 }],
			taskValidationResult: {
				assessmentSha256,
				validationScope: "affected",
				planSha256,
				execution: { operationId, planSha256, records: [{ commandId, sha256 }] },
			},
		}),
	);
	const publish = async (confirm: () => Promise<boolean>) =>
		syncTask(
			root,
			{
				mode: "publish",
				validated: candidate,
				handbackRecheck: await prepareHandbackRecheck(root, taskId, failureReference, taskReference),
				recheckTaskValidation: await prepareTaskValidationRecheck(root, taskId, taskReference, failureReference),
			},
			confirm,
		);
	return { ...f, failureReference, taskReference, publish, stdoutPath, key, planSha256 };
}

describe("失败处置与任务资格共同交回", () => {
	it("两份原件不能拆用；保留真实非零，核实后仅向隔离仓库交回", async () => {
		const f = await pairedPublication();
		await expect(prepareHandbackRecheck(f.root, taskId, f.failureReference)).rejects.toThrow(/任务验证资格/u);
		await expect(prepareTaskValidationRecheck(f.root, taskId, f.taskReference)).rejects.toThrow(/失败处置/u);
		await expect(f.publish(async () => true)).resolves.toMatchObject({ outcome: "integrated" });
		expect(f.origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(f.candidate);
		expect(JSON.parse(readFileSync(f.statePath, "utf8")).failureAssessments[0].originalExitCode).toBe(1);
	}, 30000);
	it.each(["task", "failure", "plan", "log", "stop"] as const)(
		"确认期间 %s 失效，停止本次写入",
		async (which) => {
			const f = await pairedPublication();
			await expect(
				f.publish(async () => {
					if (which === "task") write(join(f.dir, "handback", `${f.key}.revoked`), "");
					if (which === "plan") write(join(f.dir, "handback", `${f.planSha256}.plan.revoked`), "");
					if (which === "failure")
						write(join(f.dir, "handback", `${f.failureReference.split("/")[2]}.decision.revoked`), "");
					if (which === "log") write(f.stdoutPath, "changed");
					if (which === "stop") f.tracker.mockRejectedValue(new Error("任务已停止"));
					return true;
				}),
			).rejects.toThrow(/撤销|变化|停止/u);
			expect(f.origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(f.base);
		},
		30000,
	);
});

describe("正式交回原件复核", () => {
	it("已审查的展示断言失败可以带原始非零交回，不写绿水位或部署证明", async () => {
		const f = await setup();
		const { handbackAssessment: result } = await f.assess();
		expect(result).toMatchObject({
			disposition: "conditional_acceptance",
			originalExitCode: 1,
			trackingTaskId: "fix",
			requiredExecutorCapabilities: [FAILURE_CAPABILITIES[1]],
		});
		expect(result).not.toHaveProperty("previewOnly");
		await expect(f.publish(async () => true)).resolves.toMatchObject({ outcome: "integrated" });
		expect(f.origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(f.candidate);
		expect(f.origin.runGit(["for-each-ref", "--format=%(refname)"]).stdout.trim()).toBe("refs/heads/main");
		expect(JSON.parse(readFileSync(f.commandPath, "utf8")).returncode).toBe(1);
	}, 30000);
	it("列车已有问题需单独复核，候选补验本身通过", async () => {
		const f = await setup("train");
		expect((await f.assess()).handbackAssessment).toMatchObject({
			originalExitCode: 0,
			disposition: "conditional_acceptance",
			requiredExecutorCapabilities: [FAILURE_CAPABILITIES[0]],
		});
		vi.spyOn(train, "readVerifiedRemoteTrainGreen").mockResolvedValue({
			platformKey: f.plan.platformKey,
			osPlatform: process.platform,
			cpuArch: process.arch,
			nodeVersion: process.version,
			environmentKeySha256: f.plan.rootEnvironment,
			lastGreenCommitSha: f.base,
			lastGreenTreeOid: f.plan.baseTree,
			lastGreenContentManifestSha256: f.plan.manifest,
			verifiedAtIso: new Date().toISOString(),
			trainRunId: "green",
			receiptPaths: {},
		});
		await expect(f.publish(async () => true)).rejects.toThrow(/建议已失效/);
		vi.mocked(train.readVerifiedRemoteTrainGreen).mockResolvedValue(null);
		vi.mocked(train.readVerifiedConditionalTrainDecision).mockResolvedValue(null);
		await expect(f.publish(async () => true)).rejects.toThrow(/列车决定/);
	}, 30000);
	it("并存时不能删掉一项能力，也不能重用已撤销的列车决定", async () => {
		const f = await setup("both");
		const result = (await f.assess()).handbackAssessment;
		expect(result.requiredExecutorCapabilities).toEqual(FAILURE_CAPABILITIES);
		expect(result.expiresAtMs).toBe(f.plan.train?.preLandMainlineHealthGate.decision.expiresAtMs);
		const partial = { ...f.frozen, requiredExecutorCapabilities: [FAILURE_CAPABILITIES[1]] };
		const key = evidenceDigest(partial);
		write(join(f.dir, "handback", `${key}.plan.json`), JSON.stringify(partial));
		await expect(assessHandback(f.root, taskId, f.activate({ planSha256: key }))).rejects.toThrow();
	}, 30000);
	it("全量成功与条件接受分开，仍核对本卡 Stop", async () => {
		const f = await setup("pass");
		expect((await f.assess()).handbackAssessment).toMatchObject({
			disposition: "passed",
			trackingTaskId: null,
			originalExitCode: 0,
		});
		f.tracker.mockRejectedValue(new Error("交回任务已停止"));
		await expect(f.assess()).rejects.toThrow(/停止/);
	}, 30000);
	it("已有质量失败后中断，只能一次补证，保留原始信号码", async () => {
		const f = await setup("supplement");
		await expect(f.assess()).rejects.toThrow(/interrupted/);
		saveSupplement(f.records, f.id, {
			segments: [],
			probes: [],
			advice: { severity: "warning", recommendation: "accept_disjoint" },
		});
		await expect(f.assess()).rejects.toThrow(/未由执行器登记/);
		f.registerSupplement();
		expect((await f.assess()).handbackAssessment).toMatchObject({
			disposition: "conditional_acceptance",
			originalExitCode: 143,
		});
	}, 30000);
	it("确认期间更换或撤销跟踪均阻断推送", async () => {
		const f = await setup();
		await expect(
			f.publish(async () => {
				f.tracker.mockResolvedValue("replacement");
				return true;
			}),
		).rejects.toThrow(/交回条件|已变化/);
		f.tracker.mockResolvedValue("fix");
		await expect(
			f.publish(async () => {
				f.tracker.mockResolvedValue(null);
				return true;
			}),
		).rejects.toThrow(/tracking_unconfirmed/);
		expect(f.origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(f.base);
	}, 60000);
	it("确认后改口或撤销原件均保持远端不变", async () => {
		const f = await setup();
		await expect(
			f.publish(
				async () => true,
				async () => "授权改变",
			),
		).rejects.toThrow(/授权改变/);
		await expect(
			f.publish(async () => {
				revokeHandback(f.records, f.id);
				return true;
			}),
		).rejects.toThrow(/撤销/);
		expect(f.origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(f.base);
	}, 60000);
	it("没有登记的决定不能发布，改口检查期间决定撤销也不得推送", async () => {
		const f = await setup();
		const { assessmentSha256 } = await f.assess();
		await expect(prepareHandbackRecheck(f.root, taskId, `${f.context}/${assessmentSha256}`)).rejects.toThrow(/判定/);
		await expect(
			f.publish(
				async () => true,
				async () => {
					write(join(f.dir, "handback", `${assessmentSha256}.decision.revoked`), "");
					return null;
				},
			),
		).rejects.toThrow(/决定已撤销/);
		expect(f.origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(f.base);
	}, 30000);
	it("等锁期间已撤销的决定不触发确认", async () => {
		const f = await setup();
		const guard = await f.recheck();
		const confirm = vi.fn(async () => true);
		revokeHandback(f.records, f.id);
		await expect(
			syncTask(f.root, { mode: "publish", validated: f.candidate, handbackRecheck: guard }, confirm),
		).rejects.toThrow(/撤销/);
		expect(confirm).not.toHaveBeenCalled();
	}, 30000);
	it("原件、命令、任务、上下文或日志不匹配即拒绝", async () => {
		const f = await setup();
		await expect(assessHandback(f.root, "other", f.context)).rejects.toThrow();
		await expect(assessHandback(f.root, taskId, f.activate({ previewOnly: false }))).rejects.toThrow();
		f.activate();
		const guard = await f.recheck();
		write(f.stdoutPath, "replacement");
		await expect(guard.readCurrent()).rejects.toThrow(/变化/);
		await expect(f.assess()).rejects.toThrow(/日志/);
		write(f.commandPath, "{}");
		await expect(f.assess()).rejects.toThrow(/摘要/);
	}, 30000);
	it("本地换包补证不能改变原决定的协调仓地址，即使列车引用相同", async () => {
		const f = await setup("local-train", true);
		const original = await f.issue();
		saveSupplement(f.records, f.id, { segments: [f.packageProof("updated")], probes: [], advice: null });
		f.registerSupplement(original);
		expect((await f.assess()).assessmentSha256).not.toBe(original);
		const replacement = `file://${f.privateRepo?.repositoryPath}`;
		f.git("remote", "set-url", "fixture", replacement);
		vi.mocked(coordination.resolveVerifiedCoordinationRemote).mockResolvedValue(replacement);
		await expect(f.assess()).rejects.toThrow(/协调仓地址已变化/);
	}, 30000);
	it.each(["local", "local-train"] as const)(
		"本地锁只重读已登记决定并精确核对落地意图和列车引用 %s",
		async (kind) => {
			const f = await setup(kind);
			const locked = () => assessHandback(f.root, taskId, f.context, true);
			await expect(locked()).rejects.toThrow(/落地锁/);
			const issued = await f.issue();
			f.replan.mockClear();
			const state = JSON.parse(readFileSync(f.statePath, "utf8"));
			state.ownedBaseLock = { ownerToken: "fixture" };
			state.landingIntent = { taskTip: f.candidate, baseTip: f.base, treeOid: f.plan.binding.candidateTreeOid };
			write(f.statePath, JSON.stringify(state));
			expect((await locked()).assessmentSha256).toBe(issued);
			expect(f.replan).not.toHaveBeenCalled();
			if (f.privateRepo) {
				f.privateRepo.runGit([
					"update-ref",
					coordination.coordinationRemoteRef("main", "green", f.plan.platformKey),
					f.base,
				]);
				await expect(locked()).rejects.toThrow(/变化/);
			}
			state.landingIntent.taskTip = f.base;
			write(f.statePath, JSON.stringify(state));
			await expect(locked()).rejects.toThrow();
		},
		30000,
	);
	it("同一个 Node 的不同入口、无新红灯的列车恢复均不使回执失效，完整性异常仍阻断", async () => {
		const f = await setup("alternate-node");
		const outage = vi.spyOn(supervision, "readTrainOutage").mockResolvedValue("stalled");
		const check = await f.recheck();
		outage.mockResolvedValue(null);
		expect((await check.readCurrent()).decision.originalExitCode).toBe(1);
		outage.mockResolvedValue("integrity");
		await expect(check.readCurrent()).rejects.toThrow(/列车状态/);
	}, 30000);
	it("悬空撤销标记仍生效", async () => {
		const f = await setup();
		const key = (await f.assess()).assessmentSha256;
		await f.issue();
		symlinkSync("missing", join(f.dir, "handback", `${key}.decision.revoked`));
		await expect(f.assess()).rejects.toThrow(/撤销/);
	}, 30000);
	it.each(["preview", "protected", "dependency", "reporter"] as const)(
		"不允许运行旧预览或自改门禁（%s）",
		async (kind) => {
			const f = await setup(kind);
			await expect(f.assess()).rejects.toThrow(/旧预览|受保护|运行时依赖/);
			if (kind === "preview") expect(f.replan).not.toHaveBeenCalled();
		},
		30000,
	);
});
