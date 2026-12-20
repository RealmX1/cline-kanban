import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type KanbanCliCommandExecutionInput,
	type KanbanCliCommandExecutionOutput,
	resolveKanbanCliInvocation,
	sanitizeKanbanCliChildEnvironment,
} from "../../../src/mainline-test-train/kanban-cli-invocation";
import type { MonitorAiTriageAndAttributionReport } from "../../../src/mainline-test-train/mainline-failure-triage-and-attribution";
import {
	buildMonitorFixTaskPrompt,
	buildMonitorFixTaskTitle,
	computeMonitorFixFailureFingerprint,
	DEFERRED_CLAIM_STATE_UNKNOWN_DELIVERY_STATUS,
	DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS,
	dispatchMainlineTrainAlertRemediation,
	formatMonitorFixFingerprintMarker,
	isAlertRemediationDispatchTerminal,
	isListedTaskNeverSuccessfullyLaunched,
	type MainlineTrainAlertDispatchSource,
	type MainlineTrainAlertRemediationDispatch,
	shouldAttemptAlertRemediationDispatch,
	shouldRetryFailedAlertRemediationDispatch,
} from "../../../src/mainline-test-train/mainline-train-alert-remediation-dispatcher";
import type { DeployImpactEvidence } from "../../../src/mainline-test-train/triage-deploy-impact-evidence";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const COMMIT_TARGET = "1111111111111111111111111111111111111111";
const COMMIT_FIRST_BAD = "2222222222222222222222222222222222222222";
const FAKE_REPO_ROOT = "/isolated/fake-main-repo";
const FAKE_CLI_PATH = "/isolated/fake-bin/kanban";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "mainline-alert-dispatcher-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeReport(overrides: Partial<MonitorAiTriageAndAttributionReport> = {}): MonitorAiTriageAndAttributionReport {
	return {
		schemaVersion: 1,
		runId: "train-run-20261214-01",
		targetCommitSha: COMMIT_TARGET,
		previousWatermarkCommitSha: "0000000000000000000000000000000000000000",
		batchedCommitShas: [COMMIT_FIRST_BAD, COMMIT_TARGET],
		isolationTriages: [
			{
				testFile: "test/runtime/example-regression.test.ts",
				wasParallelIntegrationTest: false,
				isolatedRunCount: 2,
				isolatedFailureCount: 2,
				verdict: "deterministic_regression",
				suggestMoveToSerialList: false,
				hadInfraOrSignalFailure: false,
				sampleErrorExcerpt: "AssertionError: expected 200 to equal 201",
			},
		],
		firstBadCommitSha: COMMIT_FIRST_BAD,
		bisectSteps: [{ commitSha: COMMIT_FIRST_BAD, passed: false }],
		attribution: {
			commitSha: COMMIT_FIRST_BAD,
			subject: "feat(core): adjust contract payload",
			authorName: "Dev",
			authorEmail: "dev@example.com",
			source: "local_task_provenance",
			attributedTaskId: "task-abc12",
			attributedInstanceId: "inst-local-1",
			attributedWorkspaceId: "ws-1",
			matchedBy: "exact_commit_sha",
		},
		failureCategory: "deep_behavioral_regression",
		remediationAction: "dispatch_back_to_active_task",
		remediationReason: "责任任务 task-abc12 为本机活跃非 Stop 任务，回派修复",
		taskMessageDispatchPlan: {
			taskId: "task-abc12",
			idempotencyKey: "mainline-train-regression-train-run-20261214-01-task-abc12",
			prompt: "【来自 Mainline Test Train Monitor AI 的深层回归回派】请修复 example-regression.test.ts",
		},
		createdAtIso: "2026-12-14T05:00:00.000Z",
		...overrides,
	};
}

function makeAlert(overrides: Partial<MainlineTrainAlertDispatchSource> = {}): MainlineTrainAlertDispatchSource {
	return {
		status: "open",
		baseRef: "main",
		platformKey: "darwin-arm64-node22",
		runId: "train-run-20261214-01",
		targetCommitSha: COMMIT_TARGET,
		targetTreeOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		failingTestFiles: ["test/runtime/example-regression.test.ts"],
		triageReportPath: "/isolated/state/triage/train-run-20261214-01.triage.json",
		remediationAction: "dispatch_back_to_active_task",
		remediationReason: "责任任务 task-abc12 为本机活跃非 Stop 任务，回派修复",
		...overrides,
	};
}

function okJsonOutput(payload: unknown): KanbanCliCommandExecutionOutput {
	return {
		exitCode: 0,
		signal: null,
		stdout: JSON.stringify(payload),
		stderr: "",
		timedOut: false,
		spawnError: null,
	};
}

describe("mainline-train-alert-remediation-dispatcher", () => {
	it("修复任务正文列出首坏提交带入的部署影响声明，没有声明时不出现该段", () => {
		const build = (evidence: Partial<DeployImpactEvidence> | null) =>
			buildMonitorFixTaskPrompt({
				alert: makeAlert(),
				report: makeReport(),
				fingerprint: "fp",
				deployImpactEvidence: evidence && {
					schemaVersion: 1,
					declarations: [],
					undeclaredCommitCount: 0,
					incompleteReason: null,
					...evidence,
				},
			});
		const declaration = {
			commitSha: COMMIT_FIRST_BAD,
			categories: ["session-continuity" as const, "other" as const],
			otherDescription: "首次启动要重建索引",
			reason: "改了会话协议",
			declaredByInstanceId: "inst-other-device",
			declaredByWorkspaceId: "ws-1",
			declaredByTaskId: "77abc",
		};
		const single = build({ declarations: [declaration] });
		expect(single).toContain(
			`\`${COMMIT_FIRST_BAD.slice(0, 12)}\`：session-continuity、other（任务 77abc，实例 inst-other-device） — 首次启动要重建索引；改了会话协议`,
		);
		expect(single).not.toContain("只列前");
		const truncated = build({
			declarations: Array.from({ length: 12 }, () => declaration),
			incompleteReason: "未能取回其他设备的最新声明",
		});
		expect(truncated).toContain("共 12 条，以上只列前 10 条");
		expect(truncated).toContain("可能不全：未能取回其他设备的最新声明");
		expect(build(null)).not.toContain("部署影响声明");
	});

	it("CLI 路径解析按 runtime-bound env > 主仓 dist/cli.js + 已验证 Node 22 > PATH kanban 顺序，透传 env 且不可用时 fail-closed", () => {
		const repoDistCli = join(FAKE_REPO_ROOT, "dist", "cli.js");

		// 1) 优先 KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH
		const fromEnv = resolveKanbanCliInvocation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			env: {
				KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: "/isolated/runtime-bound-kanban",
				PATH: "/isolated/path-bin",
			},
			deps: {
				isExecutableFile: (p) => p === "/isolated/runtime-bound-kanban" || p === "/isolated/path-bin/kanban",
				fileExists: (p) => p === repoDistCli,
			},
		});
		expect(fromEnv).toEqual({
			ok: true,
			spec: {
				command: "/isolated/runtime-bound-kanban",
				prefixArgs: [],
				source: "runtime_bound_env",
			},
		});

		// 2) 次选主仓库 dist/cli.js + 跳过不兼容当前 Node、选中已验证的 Node 22 并透传 env
		const probedEnvs: NodeJS.ProcessEnv[] = [];
		const customEnv: NodeJS.ProcessEnv = { PATH: "/isolated/path-bin", CUSTOM_PROBE_MARKER: "yes" };
		const fromDist = resolveKanbanCliInvocation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			env: customEnv,
			deps: {
				fileExists: (p) => p === repoDistCli,
				isExecutableFile: (p) =>
					p === "/isolated/node24/bin/node" ||
					p === "/isolated/node22/bin/node" ||
					p === "/isolated/path-bin/kanban",
				currentExecPath: "/isolated/node24/bin/node",
				currentNodeVersion: "24.19.0",
				probeCurrentNodeCompatibility: () => ({
					compatible: false,
					failureReason: "better-sqlite3 ABI mismatch on node 24",
				}),
				discoverNode22Paths: () => ["/isolated/node22/bin/node"],
				probeExternalNode: (nodePath, _repoRoot, env) => {
					probedEnvs.push(env);
					return {
						compatible: nodePath === "/isolated/node22/bin/node",
						failureReason: nodePath === "/isolated/node22/bin/node" ? null : "incompatible",
					};
				},
			},
		});
		expect(fromDist).toEqual({
			ok: true,
			spec: {
				command: "/isolated/node22/bin/node",
				prefixArgs: [repoDistCli],
				source: "canonical_repo_dist_cli",
			},
		});
		expect(probedEnvs[0]?.CUSTOM_PROBE_MARKER).toBe("yes");

		// 3) 再退回 PATH 中的 kanban
		const fromPath = resolveKanbanCliInvocation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			env: { PATH: "/isolated/empty:/isolated/path-bin" },
			deps: {
				fileExists: () => false,
				isExecutableFile: (p) => p === "/isolated/path-bin/kanban",
			},
		});
		expect(fromPath).toEqual({
			ok: true,
			spec: {
				command: "/isolated/path-bin/kanban",
				prefixArgs: [],
				source: "path_kanban",
			},
		});

		// 4) 全部不可用 -> fail-closed 返回 ok:false 且不抛异常
		const unavailable = resolveKanbanCliInvocation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			env: { PATH: "/isolated/empty" },
			deps: {
				fileExists: () => false,
				isExecutableFile: () => false,
			},
		});
		expect(unavailable.ok).toBe(false);
		if (!unavailable.ok) {
			expect(unavailable.reason).toContain("无法解析可用的 Kanban CLI");
		}
	});

	it("dispatch_back_to_active_task：区分已确认送达与待确认排队，执行派单前 Stop/围栏/Done 预检并剥离行动者环境变量", async () => {
		const { repositoryPath } = createIsolatedGitTestWorkspaceFixture().createNonBareRepository({
			repositoryDirectoryName: "single-device",
			initialBranchName: "main",
		});
		const report = makeReport();
		const alert = makeAlert();
		const capturedCalls: KanbanCliCommandExecutionInput[] = [];

		// 1) 已确认送达终态 + 验证子进程 env 已剥离 KANBAN_TASK_ID / Harness 会话变量（防污染只追加关系账本）
		const confirmedResult = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {
				PATH: "/isolated/bin",
				KANBAN_RUNTIME_HOST: "127.0.0.1",
				KANBAN_RUNTIME_PORT: "3484",
				KANBAN_TASK_ID: "unrelated-caller-task",
				KANBAN_HOOK_WORKSPACE_ID: "ws-caller",
				KANBAN_TASK_CONVERSATION_SESSION_ID: "sess-caller",
				KANBAN_PROJECT_PATH: "/unrelated/repo",
				CLAUDE_CODE_SESSION_ID: "claude-sess-1",
				CODEX_THREAD_ID: "codex-thread-1",
				ANTIGRAVITY_CONVERSATION_ID: "agy-conv-1",
			},
			deps: {
				now: () => Date.parse("2026-12-14T05:10:00.000Z"),
				resolveLocalTaskContext: async () => ({
					taskId: "task-abc12",
					columnId: "in_progress",
					hasExplicitUserStop: false,
				}),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					capturedCalls.push(input);
					return okJsonOutput({
						ok: true,
						task_id: "task-abc12",
						idempotency_key: report.taskMessageDispatchPlan?.idempotencyKey,
						terminal_delivery_status: "delivered_and_submit_confirmed",
						status: "started",
					});
				},
			},
		});
		expect(confirmedResult.status).toBe("dispatched");
		expect(confirmedResult.deliveryStatus).toBe("delivered_and_submit_confirmed");
		expect(confirmedResult.dispatchedAtIso).toBe("2026-12-14T05:10:00.000Z");
		expect(isAlertRemediationDispatchTerminal(confirmedResult)).toBe(true);
		expect(capturedCalls).toHaveLength(1);
		expect(capturedCalls[0]?.args).toEqual([
			"task",
			"message",
			"--project-path",
			repositoryPath,
			"--task-id",
			"task-abc12",
			"--source",
			"cli",
			"--deliver-when-agent-idle",
			"--max-wait-for-agent-idle-ms",
			"3600000",
			"--idempotency-key",
			report.taskMessageDispatchPlan?.idempotencyKey,
			"--prompt",
			report.taskMessageDispatchPlan?.prompt,
		]);
		expect(capturedCalls[0]?.args).not.toContain("--json");
		const childEnv = capturedCalls[0]?.env ?? {};
		expect(childEnv.KANBAN_RUNTIME_HOST).toBe("127.0.0.1");
		expect(childEnv.KANBAN_RUNTIME_PORT).toBe("3484");
		expect(childEnv.KANBAN_TASK_ID).toBeUndefined();
		expect(childEnv.KANBAN_HOOK_WORKSPACE_ID).toBeUndefined();
		expect(childEnv.KANBAN_TASK_CONVERSATION_SESSION_ID).toBeUndefined();
		expect(childEnv.KANBAN_PROJECT_PATH).toBeUndefined();
		expect(childEnv.CLAUDE_CODE_SESSION_ID).toBeUndefined();
		expect(childEnv.CODEX_THREAD_ID).toBeUndefined();
		expect(childEnv.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();

		// 2) 空闲排队受理（accepted_pending_submit_confirmation）诚实保留为非终态（dispatchedAtIso=null），后续可冷却对账
		const pendingResult = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:10:30.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () =>
					okJsonOutput({
						ok: true,
						task_id: "task-abc12",
						terminal_delivery_status: "accepted_pending_submit_confirmation",
						status: "queued",
					}),
			},
		});
		expect(pendingResult.status).toBe("dispatched");
		expect(pendingResult.deliveryStatus).toBe("accepted_pending_submit_confirmation");
		expect(pendingResult.dispatchedAtIso).toBeNull();
		expect(isAlertRemediationDispatchTerminal(pendingResult)).toBe(false);

		// 3) 缺失 terminal_delivery_status -> fail-closed，绝不盲目当成成功
		const missingStatusResult = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:10:40.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () => okJsonOutput({ ok: true, task_id: "task-abc12" }),
			},
		});
		expect(missingStatusResult.status).toBe("failed");
		expect(missingStatusResult.errorSummary).toContain("terminal_delivery_status");

		// 4) 派单前实时只读预检拦截 Stop / Done / 跨机围栏 -> 0 次调用 task message，防止塞入 1 小时幽灵排队消息
		let blockedCliCalls = 0;
		const preflightStopBlocked = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:10:50.000Z"),
				resolveLocalTaskContext: async () => ({
					taskId: "task-abc12",
					columnId: "in_progress",
					hasExplicitUserStop: true,
				}),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () => {
					blockedCliCalls += 1;
					return okJsonOutput({ ok: true, terminal_delivery_status: "accepted_pending_submit_confirmation" });
				},
			},
		});
		expect(preflightStopBlocked.status).toBe("failed");
		expect(preflightStopBlocked.deliveryStatus).toBe("blocked_by_task_guard");
		expect(preflightStopBlocked.errorSummary).toContain("Stop");
		expect(blockedCliCalls).toBe(0);

		const preflightDoneBlocked = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:10:55.000Z"),
				resolveLocalTaskContext: async () => ({
					taskId: "task-abc12",
					columnId: "trash",
					hasExplicitUserStop: false,
				}),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () => {
					blockedCliCalls += 1;
					return okJsonOutput({ ok: true, terminal_delivery_status: "accepted_pending_submit_confirmation" });
				},
			},
		});
		expect(preflightDoneBlocked.status).toBe("failed");
		expect(preflightDoneBlocked.errorSummary).toContain("已结案");
		expect(blockedCliCalls).toBe(0);

		// 5) CLI 响应侧同样严格尊重 Stop / 跨机围栏 / Done 返回的 delivery_failed
		const stopRejected = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:11:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () =>
					okJsonOutput({
						ok: true,
						task_id: "task-abc12",
						terminal_delivery_status: "delivery_failed",
						terminal_delivery_failure_reason: "no_active_terminal_session",
						terminal_delivery_failure_detail: "目标会话不在运行，未唤醒：用户显式 Stop",
						session_wake_outcome: { outcome: "skipped", reason: "explicitly_stopped" },
					}),
			},
		});
		expect(stopRejected.status).toBe("failed");
		expect(stopRejected.deliveryStatus).toBe("delivery_failed");
		expect(stopRejected.dispatchedAtIso).toBeNull();
		expect(stopRejected.errorSummary).toContain("explicitly_stopped");

		const fencedRejected = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:12:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () =>
					okJsonOutput({
						ok: true,
						task_id: "task-abc12",
						terminal_delivery_status: "delivery_failed",
						terminal_delivery_failure_reason: "cancelled_before_delivery",
						terminal_delivery_failure_detail: "任务已迁到「Mac-Studio」执行，本机禁止投递",
					}),
			},
		});
		expect(fencedRejected.status).toBe("failed");
		expect(fencedRejected.errorSummary).toContain("cancelled_before_delivery");
	});

	it("auto_fix_in_isolated_worktree：--include-moved-out 去重、preview 指纹建卡、in_progress/丢ID半途启动恢复与跨机迁出复用", async () => {
		const { repositoryPath } = createIsolatedGitTestWorkspaceFixture().createNonBareRepository({
			repositoryDirectoryName: "single-device",
			initialBranchName: "main",
		});
		const tempDir = createTempDir();
		const reportPath = join(tempDir, "triage-autofix.json");
		const report = makeReport({
			failureCategory: "typecheck_error",
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "命中选项 A 浅层确定性故障，由 Monitor AI 独立自修",
			taskMessageDispatchPlan: null,
		});
		writeFileSync(reportPath, JSON.stringify(report), "utf8");
		const alert = makeAlert({
			triageReportPath: reportPath,
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: report.remediationReason,
		});

		const expectedFingerprint = computeMonitorFixFailureFingerprint({
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			targetCommitSha: COMMIT_TARGET,
			firstBadCommitSha: COMMIT_FIRST_BAD,
			failingTestFiles: alert.failingTestFiles,
			failureCategory: report.failureCategory,
		});
		const expectedMarker = formatMonitorFixFingerprintMarker(expectedFingerprint);

		// 1) 无已有未结案卡 -> list(--include-moved-out) -> preview -> create -> start
		const calls: KanbanCliCommandExecutionInput[] = [];
		const created = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:20:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					calls.push(input);
					if (input.args[0] === "task" && input.args[1] === "list") {
						return okJsonOutput({
							ok: true,
							tasks: [
								{
									id: "old-done-card",
									title: buildMonitorFixTaskTitle(COMMIT_FIRST_BAD),
									taskDescription: `已结案旧卡 ${expectedMarker}`,
									prompt: expectedMarker,
									column: "trash",
									session: null,
								},
							],
						});
					}
					if (input.args[0] === "task" && input.args[1] === "create" && input.args.includes("--preview")) {
						return okJsonOutput({
							ok: true,
							preview: true,
							taskCreated: false,
							resolvedSettingsFingerprint: "fp-resolved-1234567890",
						});
					}
					if (input.args[0] === "task" && input.args[1] === "create") {
						return okJsonOutput({
							ok: true,
							taskCreated: true,
							resolvedSettingsFingerprint: "fp-resolved-1234567890",
							task: { id: "mon-fix-99", column: "backlog" },
						});
					}
					if (input.args[0] === "task" && input.args[1] === "start") {
						return okJsonOutput({ ok: true, task: { id: "mon-fix-99", column: "in_progress" } });
					}
					throw new Error(`unexpected cli call: ${input.args.join(" ")}`);
				},
			},
		});

		expect(created.status).toBe("dispatched");
		expect(created.targetTaskId).toBe("mon-fix-99");
		expect(calls[0]?.args).toEqual(["task", "list", "--project-path", repositoryPath, "--include-moved-out"]);
		const createArgs = calls[2]?.args ?? [];
		expect(createArgs[createArgs.indexOf("--base-ref") + 1]).toBe("main");
		expect(createArgs[createArgs.indexOf("--start-in-plan-mode") + 1]).toBe("false");
		expect(createArgs[createArgs.indexOf("--expect-resolved-settings-fingerprint") + 1]).toBe(
			"fp-resolved-1234567890",
		);
		const promptArg = createArgs[createArgs.indexOf("--prompt") + 1] ?? "";
		expect(promptArg).toContain(reportPath);
		expect(promptArg).toContain(".codex/skills/cline-kanban-mainline-test-monitor/SKILL.md");
		expect(promptArg).toContain("git push");
		expect(promptArg).toContain("local-deploy");

		// 2) 已迁出至对端实例（真实 role/phase 契约 & 经只读 resolveLocalTaskContext 识别无字段墓碑卡）-> 直接复用不补启
		const movedOutCalls: string[][] = [];
		const movedOutReused = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:24:00.000Z"),
				resolveLocalTaskContext: async () => ({
					taskId: "mon-moved-1",
					columnId: "in_progress",
					isShelved: false,
					hasExplicitUserStop: false,
					taskPeerInstanceOwnershipTransfer: {
						role: "releasing_to_peer_instance",
						claimId: "claim-1",
						claimingPeerInstance: {
							persistentKanbanInstanceId: "peer-inst-2",
							displayName: "Mac-Studio",
							grantId: "grant-1",
						},
						phase: "released",
						busyStrategy: "wait_until_ready",
						requestedAtEpochMs: 1_700_000_000_000,
						lastChangedAtEpochMs: 1_700_000_001_000,
					},
				}),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					movedOutCalls.push(input.args);
					// 模拟真实 kanban task list --include-moved-out 输出（不含 taskPeerInstanceOwnershipTransfer 字段）
					return okJsonOutput({
						ok: true,
						tasks: [
							{
								id: "mon-moved-1",
								title: buildMonitorFixTaskTitle(COMMIT_FIRST_BAD),
								taskDescription: `迁出对端卡 ${expectedMarker}`,
								prompt: expectedMarker,
								column: "in_progress",
								taskShelvingState: null,
								session: null,
							},
						],
					});
				},
			},
		});
		expect(movedOutReused.status).toBe("reused_existing");
		expect(movedOutReused.targetTaskId).toBe("mon-moved-1");
		expect(movedOutCalls).toHaveLength(1);

		// 2b) 用户已搁置（Shelved）的同指纹 backlog 卡（哪怕上次失败且 targetTaskId=null）-> 绝不调 task start 擅自解除搁置
		const shelvedCalls: string[][] = [];
		const shelvedReused = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert: {
				...alert,
				remediationDispatch: {
					status: "failed",
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey: `mainline-train-monitor-fix-${expectedFingerprint}`,
					attemptCount: 1,
					lastAttemptAtIso: "2026-12-14T05:20:00.000Z",
					dispatchedAtIso: null,
					targetTaskId: null,
					errorSummary: "cli offline",
					reason: null,
					deliveryStatus: null,
				},
			},
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:40:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					shelvedCalls.push(input.args);
					return okJsonOutput({
						ok: true,
						tasks: [
							{
								id: "mon-shelved-1",
								title: buildMonitorFixTaskTitle(COMMIT_FIRST_BAD),
								taskDescription: `用户搁置卡 ${expectedMarker}`,
								prompt: expectedMarker,
								column: "backlog",
								taskShelvingState: { isShelved: true, lastChangedAt: 1_700_000_000_000 },
								session: null,
							},
						],
					});
				},
			},
		});
		expect(shelvedReused.status).toBe("reused_existing");
		expect(shelvedReused.targetTaskId).toBe("mon-shelved-1");
		expect(shelvedReused.reason).toContain("搁置");
		expect(shelvedCalls).toHaveLength(1);

		// 2c) 权威未启动判据：放行 liveness=failed 首次 spawn 失败摘要与 liveness=none 占位摘要，拒绝有 nativeIdentity/startedAt/pid 的摘要
		expect(
			isListedTaskNeverSuccessfullyLaunched({
				session: {
					liveness: "failed",
					turnOwner: "user",
					startedAt: null,
					pid: null,
					agentNativeConversationSessionIdentity: null,
				},
			}),
		).toBe(true);
		expect(
			isListedTaskNeverSuccessfullyLaunched({
				session: {
					liveness: "none",
					turnOwner: "user",
					startedAt: null,
					pid: null,
					agentNativeConversationSessionIdentity: null,
				},
			}),
		).toBe(true);
		expect(
			isListedTaskNeverSuccessfullyLaunched({
				session: {
					liveness: "exited",
					turnOwner: "user",
					startedAt: null,
					pid: null,
					agentNativeConversationSessionIdentity: { sourceAgentId: "codex", nativeSessionId: "s1" },
				},
			}),
		).toBe(false);

		// 2d) 补启前 resolveLocalTaskContext 返回 null -> 按 fail-closed 暂缓补启，绝不绕过 Stop/搁置/围栏直接调 task start
		const nullCtxCalls: string[][] = [];
		const nullCtxResult = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert,
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:42:00.000Z"),
				resolveLocalTaskContext: async () => null,
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					nullCtxCalls.push(input.args);
					return okJsonOutput({
						ok: true,
						tasks: [
							{
								id: "mon-missing-local",
								title: buildMonitorFixTaskTitle(COMMIT_FIRST_BAD),
								taskDescription: `未落地本地卡 ${expectedMarker}`,
								prompt: expectedMarker,
								column: "in_progress",
								taskShelvingState: null,
								session: null,
							},
						],
					});
				},
			},
		});
		expect(nullCtxResult.status).toBe("failed");
		expect(nullCtxResult.errorSummary).toContain("fail-closed");
		expect(nullCtxCalls).toHaveLength(1);

		// 3) 真实半途失败场景 A：task start 先把卡移入 in_progress 后首次 spawn 失败（落盘 liveness=failed, startedAt=null, pid=null）
		const inProgressRetryCalls: string[][] = [];
		const recoveredInProgress = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert: {
				...alert,
				remediationDispatch: {
					status: "failed",
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey: `mainline-train-monitor-fix-${expectedFingerprint}`,
					attemptCount: 1,
					lastAttemptAtIso: "2026-12-14T05:25:00.000Z",
					dispatchedAtIso: null,
					targetTaskId: "mon-stuck-in-progress",
					errorSummary: "task start spawn failed",
					reason: null,
					deliveryStatus: null,
				},
			},
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:45:00.000Z"),
				resolveLocalTaskContext: async () => ({
					taskId: "mon-stuck-in-progress",
					columnId: "in_progress",
					isShelved: false,
					hasExplicitUserStop: false,
				}),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					inProgressRetryCalls.push(input.args);
					if (input.args[1] === "list") {
						return okJsonOutput({
							ok: true,
							tasks: [
								{
									id: "mon-stuck-in-progress",
									title: buildMonitorFixTaskTitle(COMMIT_FIRST_BAD),
									taskDescription: `半途 spawn 失败卡 ${expectedMarker}`,
									prompt: expectedMarker,
									column: "in_progress",
									taskShelvingState: { isShelved: false, lastChangedAt: 1_700_000_000_000 },
									session: {
										liveness: "failed",
										turnOwner: "user",
										startedAt: null,
										pid: null,
										agentNativeConversationSessionIdentity: null,
										runtimeSessionIncarnationId: null,
									},
								},
							],
						});
					}
					return okJsonOutput({ ok: true, task: { id: "mon-stuck-in-progress", column: "in_progress" } });
				},
			},
		});
		expect(recoveredInProgress.status).toBe("dispatched");
		expect(recoveredInProgress.targetTaskId).toBe("mon-stuck-in-progress");
		expect(inProgressRetryCalls.map((a) => a.slice(0, 2))).toEqual([
			["task", "list"],
			["task", "start"],
		]);

		// 4) 真实半途失败场景 B：task create 超时落盘但返回 targetTaskId=null，下次补派命中 backlog 无会话卡自动补调 task start
		const createTimeoutRetryCalls: string[][] = [];
		const recoveredCreateTimeout = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert: {
				...alert,
				remediationDispatch: {
					status: "failed",
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey: `mainline-train-monitor-fix-${expectedFingerprint}`,
					attemptCount: 1,
					lastAttemptAtIso: "2026-12-14T05:25:00.000Z",
					dispatchedAtIso: null,
					targetTaskId: null,
					errorSummary: "task create timed out",
					reason: null,
					deliveryStatus: null,
				},
			},
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:50:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					createTimeoutRetryCalls.push(input.args);
					if (input.args[1] === "list") {
						return okJsonOutput({
							ok: true,
							tasks: [
								{
									id: "mon-timeout-created",
									title: buildMonitorFixTaskTitle(COMMIT_FIRST_BAD),
									taskDescription: `超时建卡 ${expectedMarker}`,
									prompt: expectedMarker,
									column: "backlog",
									session: null,
								},
							],
						});
					}
					return okJsonOutput({ ok: true, task: { id: "mon-timeout-created", column: "in_progress" } });
				},
			},
		});
		expect(recoveredCreateTimeout.status).toBe("dispatched");
		expect(recoveredCreateTimeout.targetTaskId).toBe("mon-timeout-created");
		expect(createTimeoutRetryCalls.map((a) => a.slice(0, 2))).toEqual([
			["task", "list"],
			["task", "start"],
		]);

		// 5) 补启若收到 agent_session_has_prior_conversation -> 优雅识别为 reused_existing，不报错死循环
		const priorConvResult = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: repositoryPath,
			alert: {
				...alert,
				remediationDispatch: {
					status: "failed",
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey: `mainline-train-monitor-fix-${expectedFingerprint}`,
					attemptCount: 1,
					lastAttemptAtIso: "2026-12-14T05:25:00.000Z",
					dispatchedAtIso: null,
					targetTaskId: "mon-already-ran",
					errorSummary: "transient",
					reason: null,
					deliveryStatus: null,
				},
			},
			triageReport: report,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T05:55:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					if (input.args[1] === "list") {
						return okJsonOutput({
							ok: true,
							tasks: [
								{
									id: "mon-already-ran",
									title: buildMonitorFixTaskTitle(COMMIT_FIRST_BAD),
									taskDescription: `已有对话 ${expectedMarker}`,
									prompt: expectedMarker,
									column: "in_progress",
									session: null,
								},
							],
						});
					}
					return {
						exitCode: 1,
						signal: null,
						stdout: JSON.stringify({ ok: false, started: false, reason: "agent_session_has_prior_conversation" }),
						stderr: "",
						timedOut: false,
						spawnError: null,
					};
				},
			},
		});
		expect(priorConvResult.status).toBe("reused_existing");
		expect(priorConvResult.targetTaskId).toBe("mon-already-ran");
	});

	it("报告一致性校检、非法策略 fail-closed、escalate_to_user、CLI 不可达与冷却重试上限防风暴", async () => {
		let cliCalled = 0;

		// 1) 归因报告 runId / remediationAction 与告警不一致 -> fail-closed 绝不调 CLI
		const mismatchedReport = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({
				runId: "run-expected-1",
				remediationAction: "escalate_to_user",
			}),
			triageReport: makeReport({
				runId: "run-other-2",
				remediationAction: "dispatch_back_to_active_task",
			}),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T06:00:00.000Z"),
				cliCommandRunner: async () => {
					cliCalled += 1;
					return okJsonOutput({ ok: true });
				},
			},
		});
		expect(mismatchedReport.status).toBe("failed");
		expect(mismatchedReport.errorSummary).toContain("runId");
		expect(cliCalled).toBe(0);

		const mismatchedAction = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({ remediationAction: "escalate_to_user" }),
			triageReport: makeReport({ remediationAction: "dispatch_back_to_active_task" }),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T06:00:05.000Z"),
				cliCommandRunner: async () => {
					cliCalled += 1;
					return okJsonOutput({ ok: true });
				},
			},
		});
		expect(mismatchedAction.status).toBe("failed");
		expect(mismatchedAction.errorSummary).toContain("remediationAction");
		expect(cliCalled).toBe(0);

		// 2) 非法策略对象（例如 maxRetryAttempts=-1）按 fail-closed 跳过，绝不反向开启自动派单
		const invalidPolicyResult = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert(),
			triageReport: makeReport(),
			policy: { enabled: false, maxRetryAttempts: -1 },
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T06:00:10.000Z"),
				cliCommandRunner: async () => {
					cliCalled += 1;
					return okJsonOutput({ ok: true });
				},
			},
		});
		expect(invalidPolicyResult.status).toBe("skipped_disabled");
		expect(cliCalled).toBe(0);

		// 3) escalate_to_user 不调 CLI，记录清晰升级回执
		const escalateReport = makeReport({
			failureCategory: "flake_or_cross_file_pollution",
			remediationAction: "escalate_to_user",
			remediationReason: "隔离复跑 0/2 失败，疑似并行跨文件污染，上报人工裁决",
			taskMessageDispatchPlan: null,
		});
		const escalated = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({
				remediationAction: "escalate_to_user",
				remediationReason: escalateReport.remediationReason,
			}),
			triageReport: escalateReport,
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T06:00:20.000Z"),
				cliCommandRunner: async () => {
					cliCalled += 1;
					return okJsonOutput({ ok: true });
				},
			},
		});
		expect(escalated.status).toBe("escalated");
		expect(escalated.dispatchedAtIso).toBeNull();
		expect(escalated.errorSummary).toBeNull();
		expect(cliCalled).toBe(0);

		// 4) CLI 不可达 -> fail-closed 返回 status: "failed"
		const cliMissing = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert(),
			triageReport: makeReport(),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T06:02:00.000Z"),
				resolveKanbanCli: () => ({ ok: false, reason: "测试模拟：未找到 Kanban CLI" }),
			},
		});
		expect(cliMissing.status).toBe("failed");
		expect(cliMissing.errorSummary).toContain("未找到 Kanban CLI");

		// 5) sanitizeKanbanCliChildEnvironment 保留运行端口、剥离全部行动者/工作单元变量
		const sanitized = sanitizeKanbanCliChildEnvironment({
			PATH: "/usr/bin",
			KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: "/bin/kanban-wrapper",
			KANBAN_TASK_ID: "t1",
			CLINE_KANBAN_TASK_ID: "t1",
			CODEX_THREAD_ID: "c1",
			CURSOR_CONVERSATION_ID: "cu1",
		});
		expect(sanitized.KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH).toBe("/bin/kanban-wrapper");
		expect(sanitized.KANBAN_TASK_ID).toBeUndefined();
		expect(sanitized.CLINE_KANBAN_TASK_ID).toBeUndefined();
		expect(sanitized.CODEX_THREAD_ID).toBeUndefined();
		expect(sanitized.CURSOR_CONVERSATION_ID).toBeUndefined();

		// 6) 冷却期与重试上限防风暴判定（含 pending 对账与终态 delivery_failed 短路）
		const policy = {
			enabled: true,
			autoStartMonitorFixTask: true,
			monitorFixTaskStartInPlanMode: false,
			maxRetryAttempts: 3,
			retryCooldownMinutes: 15,
		};
		const failedAttempt1: MainlineTrainAlertRemediationDispatch = {
			status: "failed",
			action: "dispatch_back_to_active_task",
			idempotencyKey: "k1",
			attemptCount: 1,
			lastAttemptAtIso: "2026-12-14T06:00:00.000Z",
			dispatchedAtIso: null,
			targetTaskId: "task-abc12",
			errorSummary: "ECONNREFUSED",
			reason: null,
			deliveryStatus: null,
		};
		expect(
			shouldRetryFailedAlertRemediationDispatch(failedAttempt1, policy, Date.parse("2026-12-14T06:10:00.000Z")),
		).toBe(false);
		expect(
			shouldRetryFailedAlertRemediationDispatch(failedAttempt1, policy, Date.parse("2026-12-14T06:15:00.000Z")),
		).toBe(true);
		expect(
			shouldRetryFailedAlertRemediationDispatch(
				{ ...failedAttempt1, attemptCount: 3 },
				policy,
				Date.parse("2026-12-14T10:00:00.000Z"),
			),
		).toBe(false);
		expect(
			shouldAttemptAlertRemediationDispatch(
				{ ...failedAttempt1, deliveryStatus: "delivery_failed" },
				policy,
				Date.parse("2026-12-14T10:00:00.000Z"),
			),
		).toEqual({ shouldDispatch: false, reason: "terminal_delivery_failed" });
		expect(
			shouldAttemptAlertRemediationDispatch(
				{
					status: "dispatched",
					action: "dispatch_back_to_active_task",
					idempotencyKey: "k1",
					attemptCount: 1,
					lastAttemptAtIso: "2026-12-14T06:00:00.000Z",
					dispatchedAtIso: null,
					targetTaskId: "task-abc12",
					errorSummary: null,
					reason: "queued",
					deliveryStatus: "accepted_pending_submit_confirmation",
				},
				policy,
				Date.parse("2026-12-14T06:20:00.000Z"),
			),
		).toEqual({ shouldDispatch: true, reason: "pending_delivery_recheck_due" });

		// 7) 瞬态 stopCheckUnavailable 预检失败允许后续冷却重查（deliveryStatus=null，不标为永久终态 blocked_by_task_guard）
		const transientStopUnavailable = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert(),
			triageReport: makeReport(),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T06:05:00.000Z"),
				resolveLocalTaskContext: async () => ({
					taskId: "task-abc12",
					columnId: "in_progress",
					hasExplicitUserStop: false,
					stopCheckUnavailable: true,
				}),
			},
		});
		expect(transientStopUnavailable.status).toBe("failed");
		expect(transientStopUnavailable.deliveryStatus).toBeNull();
		expect(isAlertRemediationDispatchTerminal(transientStopUnavailable)).toBe(false);
		expect(
			shouldRetryFailedAlertRemediationDispatch(
				transientStopUnavailable,
				policy,
				Date.parse("2026-12-14T06:25:00.000Z"),
			),
		).toBe(true);

		// 8) pending 对账走只读 task message-status，遇瞬态失败保留 pending 态且不增加失败 attemptCount；超时后显式落定终态
		const recheckCommands: string[][] = [];
		const pendingRecord: MainlineTrainAlertRemediationDispatch = {
			status: "dispatched",
			action: "dispatch_back_to_active_task",
			idempotencyKey: makeReport().taskMessageDispatchPlan?.idempotencyKey ?? "k1",
			attemptCount: 1,
			lastAttemptAtIso: "2026-12-14T06:00:00.000Z",
			dispatchedAtIso: null,
			targetTaskId: "task-abc12",
			errorSummary: null,
			reason: "queued",
			deliveryStatus: "accepted_pending_submit_confirmation",
			pendingRecheckCount: 2,
			pendingDeliveryDeadlineAtIso: "2026-12-14T07:02:00.000Z",
		};
		const transientPendingRecheck = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({ remediationDispatch: pendingRecord }),
			triageReport: makeReport(),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T06:30:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async (input) => {
					recheckCommands.push(input.args);
					return {
						exitCode: 1,
						signal: null,
						stdout: "",
						stderr: "temporary lock timeout",
						timedOut: false,
						spawnError: null,
					};
				},
			},
		});
		expect(recheckCommands[0]?.slice(0, 2)).toEqual(["task", "message-status"]);
		expect(transientPendingRecheck.status).toBe("dispatched");
		expect(transientPendingRecheck.deliveryStatus).toBe("accepted_pending_submit_confirmation");
		expect(transientPendingRecheck.attemptCount).toBe(1);
		expect(transientPendingRecheck.pendingRecheckCount).toBe(3);

		// 超过等待窗口截止时间（含 300s 终端投递宽限）仍未收敛 -> 显式落定终态 pending_recheck_timeout；
		// 但在冷却期内（即便已过截止时间）仍遵守冷却防风暴；且续等分支保留账本权威 agent_idle_wait_deadline_at + 300s
		expect(
			shouldAttemptAlertRemediationDispatch(
				{
					...transientPendingRecheck,
					lastAttemptAtIso: "2026-12-14T07:03:00.000Z",
				},
				policy,
				Date.parse("2026-12-14T07:05:00.000Z"),
			),
		).toEqual({ shouldDispatch: false, reason: "pending_delivery_recheck_cooldown_active" });

		const authoritativeDeadlineUpdated = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({
				remediationDispatch: {
					...transientPendingRecheck,
					pendingDeliveryDeadlineAtIso: "2026-12-14T07:02:00.000Z",
				},
			}),
			triageReport: makeReport(),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T07:03:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () =>
					okJsonOutput({
						ok: true,
						task_id: "task-abc12",
						terminal_delivery_status: "accepted_pending_submit_confirmation",
						agent_idle_wait_deadline_at: "2026-12-14T07:00:00.000Z",
					}),
			},
		});
		// 账本截止 07:00:00 + 300s 宽限 = 07:05:00 > 07:03:00 -> 不应抢先超时，并保留更新后的权威截止时间
		expect(authoritativeDeadlineUpdated.status).toBe("dispatched");
		expect(authoritativeDeadlineUpdated.deliveryStatus).toBe("accepted_pending_submit_confirmation");
		expect(authoritativeDeadlineUpdated.pendingDeliveryDeadlineAtIso).toBe("2026-12-14T07:05:00.000Z");

		const expiredPendingRecheck = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({ remediationDispatch: authoritativeDeadlineUpdated }),
			triageReport: makeReport(),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-14T07:06:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" },
				}),
				cliCommandRunner: async () =>
					okJsonOutput({
						ok: true,
						task_id: "task-abc12",
						terminal_delivery_status: "accepted_pending_submit_confirmation",
					}),
			},
		});
		expect(expiredPendingRecheck.status).toBe("failed");
		expect(expiredPendingRecheck.deliveryStatus).toBe("pending_recheck_timeout");
		expect(isAlertRemediationDispatchTerminal(expiredPendingRecheck)).toBe(true);
	});

	it("dispatch_back_to_active_task 同样经过跨设备认领门：他人持有时不向原任务投递", async () => {
		const tempDir = createTempDir();
		const reportPath = join(tempDir, "triage-claim-gate-message.json");
		const report = makeReport();
		writeFileSync(reportPath, JSON.stringify(report), "utf8");
		const cliCalls: string[][] = [];
		const gateInputs: Array<{ platformKey: string; redCommitSha: string }> = [];
		const deferred = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({ triageReportPath: reportPath }),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-16T05:00:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true as const,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" as const },
				}),
				cliCommandRunner: async (input: KanbanCliCommandExecutionInput) => {
					cliCalls.push([...input.args]);
					throw new Error(`unexpected cli call: ${input.args.join(" ")}`);
				},
				evaluateRemediationClaimGate: async (input) => {
					gateInputs.push({ platformKey: input.platformKey, redCommitSha: input.redCommitSha });
					return {
						decision: "defer",
						claim: {
							outcome: "held_by_other",
							claim: {
								schemaVersion: 1,
								redCommitSha: COMMIT_FIRST_BAD,
								baseRef: "main",
								platformKey: "darwin-arm64-node22",
								holderInstanceId: "inst-other",
								holderDisplayName: "M4 MM",
								status: "claimed",
								claimedAtEpochMs: 1,
								leaseExpiresAtEpochMs: 2,
								issueUrl: null,
								resolvedByCommitSha: null,
							},
						},
						note: "已由 M4 MM 认领",
					};
				},
			},
		});
		expect(gateInputs).toEqual([{ platformKey: "darwin-arm64-node22", redCommitSha: COMMIT_FIRST_BAD }]);
		expect(deferred.status).toBe("failed");
		expect(deferred.action).toBe("dispatch_back_to_active_task");
		expect(deferred.deliveryStatus).toBe(DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS);
		expect(deferred.attemptCount).toBe(0);
		expect(cliCalls).toEqual([]);
	});

	it("dispatch_back_to_active_task：CLI 不可用时不占认领；本机持有且无 issue 时为回派开失败记录 issue", async () => {
		const tempDir = createTempDir();
		const reportPath = join(tempDir, "triage-claim-gate-message-issue.json");
		writeFileSync(reportPath, JSON.stringify(makeReport()), "utf8");
		let gateCalls = 0;
		const unresolved = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({ triageReportPath: reportPath }),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-16T05:00:00.000Z"),
				resolveKanbanCli: () => ({ ok: false as const, reason: "没有可用的 Kanban CLI" }),
				evaluateRemediationClaimGate: async () => {
					gateCalls += 1;
					return { decision: "proceed", claim: null, note: "" };
				},
			},
		});
		expect(unresolved.status).toBe("failed");
		expect(gateCalls).toBe(0);

		const issueRequests: Array<{ redCommitSha: string; body: string; holderInstanceId: string }> = [];
		const dispatched = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: makeAlert({ triageReportPath: reportPath }),
			env: {},
			deps: {
				now: () => Date.parse("2026-12-16T05:00:00.000Z"),
				resolveKanbanCli: () => ({
					ok: true as const,
					spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" as const },
				}),
				cliCommandRunner: async (input: KanbanCliCommandExecutionInput) => {
					if (input.args[1] === "message") {
						return okJsonOutput({ ok: true, terminal_delivery_status: "delivered_and_submit_confirmed" });
					}
					throw new Error(`unexpected cli call: ${input.args.join(" ")}`);
				},
				evaluateRemediationClaimGate: async () => ({
					decision: "proceed",
					claim: {
						outcome: "already_held_by_self",
						claim: {
							schemaVersion: 1,
							redCommitSha: COMMIT_FIRST_BAD,
							baseRef: "main",
							platformKey: "darwin-arm64-node22",
							holderInstanceId: "inst-local",
							holderDisplayName: "ws-a",
							status: "claimed",
							claimedAtEpochMs: 1,
							leaseExpiresAtEpochMs: 2,
							issueUrl: null,
							resolvedByCommitSha: null,
						},
					},
					note: "本机已持有",
				}),
				openFailureIssueForClaimedRedCommit: async (issueInput) => {
					issueRequests.push({
						redCommitSha: issueInput.redCommitSha,
						body: issueInput.body,
						holderInstanceId: issueInput.holderInstanceId,
					});
					return "https://github.com/example/private/issues/2";
				},
			},
		});
		expect(issueRequests).toHaveLength(1);
		expect(issueRequests[0]).toMatchObject({ redCommitSha: COMMIT_FIRST_BAD, holderInstanceId: "inst-local" });
		expect(issueRequests[0]?.body).toContain("task-abc12");
		expect(dispatched.action).toBe("dispatch_back_to_active_task");
		expect(dispatched.status).toBe("dispatched");
	});

	it("auto_fix 跨设备认领门：他人持有时延后且不耗重试次数；状态未知先延后、超过上限放行；本机认领后开失败记录 issue", async () => {
		const tempDir = createTempDir();
		const reportPath = join(tempDir, "triage-claim-gate.json");
		const report = makeReport({
			failureCategory: "typecheck_error",
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: "浅层确定性故障",
			taskMessageDispatchPlan: null,
		});
		writeFileSync(reportPath, JSON.stringify(report), "utf8");
		const alert = makeAlert({
			triageReportPath: reportPath,
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: report.remediationReason,
		});
		const heldClaim = {
			schemaVersion: 1 as const,
			redCommitSha: COMMIT_FIRST_BAD,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			holderInstanceId: "inst-other",
			holderDisplayName: "M4 MM",
			status: "claimed" as const,
			claimedAtEpochMs: 1,
			leaseExpiresAtEpochMs: 2,
			issueUrl: null,
			resolvedByCommitSha: null,
		};
		const cliCalls: string[][] = [];
		const baseDeps = {
			now: () => Date.parse("2026-12-16T05:00:00.000Z"),
			resolveKanbanCli: () => ({
				ok: true as const,
				spec: { command: FAKE_CLI_PATH, prefixArgs: [], source: "runtime_bound_env" as const },
			}),
			cliCommandRunner: async (input: KanbanCliCommandExecutionInput) => {
				cliCalls.push([...input.args]);
				if (input.args[1] === "list") return okJsonOutput({ ok: true, tasks: [] });
				if (input.args[1] === "create" && input.args.includes("--preview")) {
					return okJsonOutput({
						ok: true,
						preview: true,
						taskCreated: false,
						resolvedSettingsFingerprint: "fp-1",
					});
				}
				if (input.args[1] === "create") {
					return okJsonOutput({ ok: true, taskCreated: true, task: { id: "mon-fix-claimed", column: "backlog" } });
				}
				if (input.args[1] === "start") return okJsonOutput({ ok: true, task: { id: "mon-fix-claimed" } });
				throw new Error(`unexpected cli call: ${input.args.join(" ")}`);
			},
		};

		const deferred = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: { ...alert, remediationDispatch: undefined },
			env: {},
			deps: {
				...baseDeps,
				evaluateRemediationClaimGate: async (input) => {
					expect(input.redCommitSha).toBe(COMMIT_FIRST_BAD);
					return {
						decision: "defer",
						claim: { outcome: "held_by_other", claim: heldClaim },
						note: "已由 M4 MM 认领",
					};
				},
			},
		});
		expect(deferred.status).toBe("failed");
		expect(deferred.deliveryStatus).toBe(DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS);
		expect(deferred.attemptCount).toBe(0);
		expect(isAlertRemediationDispatchTerminal(deferred)).toBe(false);
		expect(cliCalls.some((args) => args[1] === "create")).toBe(false);

		const unknownDeferrals: number[] = [];
		const unknownFirst = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: { ...alert, remediationDispatch: deferred },
			env: {},
			deps: {
				...baseDeps,
				evaluateRemediationClaimGate: async (input) => {
					unknownDeferrals.push(input.previousUnknownDeferrals);
					return { decision: "defer", claim: { outcome: "unknown", reason: "unreachable" }, note: "认领状态未知" };
				},
			},
		});
		expect(unknownFirst.deliveryStatus).toBe(DEFERRED_CLAIM_STATE_UNKNOWN_DELIVERY_STATUS);
		expect(unknownFirst.pendingRecheckCount).toBe(1);
		const unknownSecond = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: { ...alert, remediationDispatch: unknownFirst },
			env: {},
			deps: {
				...baseDeps,
				evaluateRemediationClaimGate: async (input) => {
					unknownDeferrals.push(input.previousUnknownDeferrals);
					return { decision: "defer", claim: { outcome: "unknown", reason: "unreachable" }, note: "认领状态未知" };
				},
			},
		});
		expect(unknownSecond.pendingRecheckCount).toBe(2);
		expect(unknownDeferrals).toEqual([0, 1]);

		const issueRequests: Array<{ redCommitSha: string; body: string }> = [];
		const dispatched = await dispatchMainlineTrainAlertRemediation({
			canonicalRepositoryPath: FAKE_REPO_ROOT,
			alert: { ...alert, remediationDispatch: unknownSecond },
			env: {},
			deps: {
				...baseDeps,
				evaluateRemediationClaimGate: async () => ({
					decision: "proceed",
					claim: {
						outcome: "claimed",
						claim: { ...heldClaim, holderInstanceId: "inst-local", holderDisplayName: "ws-a" },
						tookOverFrom: null,
					},
					note: "本机已认领",
				}),
				openFailureIssueForClaimedRedCommit: async (input) => {
					issueRequests.push({ redCommitSha: input.redCommitSha, body: input.body });
					return "https://github.com/example/private/issues/1";
				},
			},
		});
		expect(dispatched.status).toBe("dispatched");
		expect(dispatched.targetTaskId).toBe("mon-fix-claimed");
		expect(issueRequests).toHaveLength(1);
		expect(issueRequests[0]?.redCommitSha).toBe(COMMIT_FIRST_BAD);
		expect(issueRequests[0]?.body).toContain("mon-fix-claimed");
	});
});
