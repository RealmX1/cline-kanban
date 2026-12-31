import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { extractClaudeTodoWriteEntriesFromHookPayload } from "../../src/commands/hooks";
import type {
	QueuedTaskPromptDeliveryEntry,
	RuntimeBoardData,
	RuntimeTaskSessionSummary,
	TaskCommandExecutionRecord,
} from "../../src/core/api-contract";
import { projectTaskSessionSummaryForBrowser } from "../../src/core/browser-task-session-summary-projection";
import { PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS } from "../../src/core/peer-kanban-instance-ingress-procedure-classification";
import {
	buildTaskLongRunningProgressDigest,
	MAX_TASK_LONG_RUNNING_PROGRESS_DIGEST_UTF8_BYTES,
	mutateTaskDeliveryObjectivePhases,
	partitionAgentWorkProgressEntriesByTurn,
	preservePersistedAgentNativePlanSnapshotAgainstStaleSnapshot,
	projectTaskCommandExecutionProgress,
	resolveNativePlanSnapshotForDisplay,
} from "../../src/core/task-long-running-progress-projection";
import { buildTaskLongRunningProgressSnapshot } from "../../src/server/task-long-running-progress-aggregator";
import * as promptQueueStore from "../../src/state/queued-task-prompt-delivery-store";
import * as executionStore from "../../src/task-command-execution/task-command-execution-store";
import {
	readCodexRolloutLatestNativePlanResult,
	readCodexRolloutLatestNativePlanSnapshot,
} from "../../src/terminal/codex-native-plan-rollout-snapshot-reader";

function makeBaseCommandExecution(overrides: Partial<TaskCommandExecutionRecord> = {}): TaskCommandExecutionRecord {
	return {
		executionId: "11111111-1111-4111-8111-111111111111",
		workspaceId: "cline-kanban",
		taskId: "ca6d3",
		taskIncarnationCreatedAtEpochMs: 1000,
		originatingConversationSessionId: "ca6d3",
		originatingNativeSessionId: "native-1",
		originatingRuntimeSessionIncarnationId: "inc-1",
		worktreeIdentity: { realPath: "/tmp/wt", device: 1, inode: 2, createdAtEpochMs: 1000 },
		idempotencyKey: "deploy-key",
		materialSha256: "a".repeat(64),
		specification: {
			command: ["node", "deploy.js"],
			resumeCommand: ["node", "deploy.js", "--resume"],
			resumeCommandPreservesBusinessSingleFlight: false,
			ownerSessionInterruptPolicy: "cancel_execution",
			workingDirectory: "/tmp/wt",
			resultFile: "/tmp/deploy-result.json",
			materialSha256: "a".repeat(64),
			label: "本地重部署自动执行与终审交回",
			recoveryEvidencePaths: ["/tmp/evidence.json"],
		},
		custodianRuntimeProcessInstanceId: "proc-1",
		createdAtEpochMs: 10_000,
		updatedAtEpochMs: 25_000,
		launchState: "running",
		launchAttemptCount: 1,
		launchNonce: "22222222-2222-4222-8222-222222222222",
		previousLaunchNonces: [],
		unprovenSupervisorRecoveryObservation: null,
		revocationFile: "/tmp/revoke.json",
		revokedAtEpochMs: null,
		revokedLaunchAttemptCount: null,
		revokedResultWriteAttemptCount: null,
		businessDisposition: null,
		progress: null,
		recovery: null,
		lastRecoveryEvidenceSha256: null,
		unchangedRecoveryAttemptCount: 0,
		nextRecoveryAtEpochMs: null,
		parkOwned: true,
		logicalResultCount: 0,
		resultDelivery: null,
		resultDeliveryHistory: [],
		cancellationObservation: null,
		...overrides,
	};
}

function makeBaseSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "ca6d3",
		state: "running",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		agentId: "claude",
		sessionTransport: "pty_terminal",
		workspacePath: "/tmp/wt",
		pid: 1234,
		startedAt: 1000,
		updatedAt: 5000,
		lastOutputAt: 4900,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		runtimeSessionIncarnationId: "inc-1",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "claude",
			nativeSessionId: "native-1",
			observedAt: 1000,
		},
		...overrides,
	} as RuntimeTaskSessionSummary;
}

describe("task-long-running-progress-projection", () => {
	it("Codex 对话没有计划时不误报 PTY，实时计划也按原生通道标示", () => {
		const summary = makeBaseSummary({ agentId: "codex", sessionTransport: "codex_app_server_subprocess" });
		expect(resolveNativePlanSnapshotForDisplay(summary)).toMatchObject({
			protocolLabel: "Codex 原生计划",
			unsupportedReason: null,
		});
		expect(
			resolveNativePlanSnapshotForDisplay(summary, {
				overrideSnapshot: {
					source: "acp_structured_plan",
					entries: [{ content: "检查现状", status: "in_progress" }],
					observedAt: 5000,
					owningKanbanTaskConversationSessionId: summary.taskId,
					owningNativeConversationSessionId: "native-1",
					owningRuntimeSessionIncarnationId: "inc-1",
				},
			}).protocolLabel,
		).toBe("Codex 原生计划");
	});

	it("adapts real local-deployment-execution operationalProgress fields and marks missing fields as unknown", () => {
		const deploymentRecord = makeBaseCommandExecution({
			businessDisposition: "machine_evidence_pending",
			unchangedRecoveryAttemptCount: 1,
			recoveryEvidenceObservationStatus: "unknown",
			nextRecoveryAtEpochMs: 40_000,
			progress: {
				nextAction: "等待 M4 主线列车绿灯后继续发布",
				retrospectiveAnalysisRequestFilePath: "/tmp/retro.json",
				analysis: {
					executionDirectory: "/tmp/exec-dir",
					candidateSourceCommit: "6237dbfe4e3936ecdd0422b47137ca99cd3db6c0",
					recovery: {
						unfinishedStage: "build_publication",
						nextCheckAtEpochMs: 45_000,
						condition: "等待 M4 发布锁释放",
					},
					operationalProgress: {
						activeAction: {
							kind: "stage_execution",
							stage: "build_publication",
							resource: "runtime-port-3484",
							observedAtEpochMs: 22_000,
						},
						targetStageBudget: {
							stage: "build_publication",
							attemptsUsed: 2,
							recoveryEvidenceConsumed: 1,
							blockingFailure: null,
						},
						blockingResources: [{ resource: "port:3484", reason: "旧构建锁尚未释放", source: "lock" }],
						acceptedEffects: {
							candidate_preparation: { observedAtEpochMs: 18_000, evidenceReference: "/tmp/prep-ok.json" },
						},
						verifiedCheckpointFilePaths: ["/tmp/cp-1.json"],
						sourceValidation: {
							evidenceReferenceCount: 1,
							status: "passed",
							reusedSourceValidationCheckCount: 3,
							executedMissingSourceValidationCheckCount: 0,
							reusedPreviousExecutionCheckCount: 0,
							blockingReason: null,
							reportPath: "/tmp/source-validation.json",
						},
					},
				},
			},
			recovery: {
				action: "resume_same_run",
				trigger: "M4 发布锁释放",
				maximum_unchanged_retries: 3,
				evidence_paths: ["/tmp/lock-state.json"],
			},
		});

		const projected = projectTaskCommandExecutionProgress(deploymentRecord);
		expect(projected.stage).toBe("build_publication");
		expect(projected.lastProgressAtEpochMs).toBe(22_000);
		expect(projected.blockingReason).toContain("port:3484: 旧构建锁尚未释放");
		expect(projected.waitingOn).toBe("runtime-port-3484");
		expect(projected.versionOrSummary).toContain("6237dbfe4e");
		expect(projected.versionOrSummary).toContain("已证阶段:1");
		expect(projected.nextStep).toBe("等待 M4 主线列车绿灯后继续发布");
		expect(projected.retry).toMatchObject({
			attemptsUsed: 2,
			maxAttempts: 3,
			nextRetryAtEpochMs: 40_000,
			observationStatus: "unknown",
		});
		expect(projected.evidenceLinks.map((link) => link.target)).toEqual(
			expect.arrayContaining([
				"/tmp/deploy-result.json",
				"/tmp/retro.json",
				"/tmp/exec-dir",
				"/tmp/source-validation.json",
				"/tmp/cp-1.json",
				"/tmp/prep-ok.json",
				"/tmp/lock-state.json",
			]),
		);

		const bareProjected = projectTaskCommandExecutionProgress(makeBaseCommandExecution());
		expect(bareProjected.stage).toBeNull();
		expect(bareProjected.lastProgressAtEpochMs).toBeNull();
		expect(bareProjected.nextStep).toBeNull();
		expect(bareProjected.targetDeviceLabel).toBeNull();
		expect(bareProjected.unknownFields).toEqual(
			expect.arrayContaining(["stage", "lastProgressAt", "waitingOn", "nextStep", "targetDevice"]),
		);
	});

	it("supports multi-phase objectives beyond 12 items, enforces <=200B UTF-8 digest, and never counts unknown/dropped as achieved", () => {
		let phases = mutateTaskDeliveryObjectivePhases(
			undefined,
			Array.from({ length: 14 }, (_, idx) => ({
				action: "upsert_objective" as const,
				phaseId: "phase-1",
				phaseTitle: "阶段一：三机部署准备",
				objectiveId: `p1-obj-${idx + 1}`,
				title: `阶段一目标 ${idx + 1}`,
				status: "achieved" as const,
				targetDeviceLabel: idx % 2 === 0 ? "M2-Max MBP" : "M4 Mac Mini",
			})),
			"orchestrator",
			10_000,
		);
		expect(phases[0]?.objectives).toHaveLength(14);

		phases = mutateTaskDeliveryObjectivePhases(
			phases,
			[
				{ action: "archive_phase", phaseId: "phase-1", summary: "14 项已全部收口" },
				{
					action: "upsert_objective",
					phaseId: "phase-2",
					phaseTitle: "阶段二：WSA 统一部署与验证",
					objectiveId: "p2-obj-1",
					title: "部署 WSA 0.1.68",
					status: "unknown",
					targetDeviceLabel: "WSA",
				},
				{
					action: "upsert_objective",
					phaseId: "phase-2",
					objectiveId: "p2-obj-2",
					title: "废弃旧方案",
					status: "dropped",
				},
			],
			"orchestrator",
			20_000,
		);

		expect(() =>
			mutateTaskDeliveryObjectivePhases(
				phases,
				[
					{
						action: "upsert_objective",
						phaseId: "phase-1",
						objectiveId: "p1-extra",
						title: "偷插旧阶段",
						status: "open",
					},
				],
				"worker",
				25_000,
			),
		).toThrow(/已归档/);

		const digest = buildTaskLongRunningProgressDigest({
			deliveryObjectivePhases: phases,
			parallelDeviceCount: 3,
			blockingSeverity: "blocked",
			blockingHeadline: "这是一条超长的中文阻塞原因用来验证最终序列化后的轻摘要字节数严格不超过两百字节的硬预算限制",
			lastProgressAtEpochMs: 1797421663989,
		});
		// unknown 与 dropped 绝不被误算为 achieved
		expect(digest.t).toBe(2);
		expect(digest.a).toBe(0);
		expect(digest.ar).toBe(1);
		expect(digest.u).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(digest), "utf8")).toBeLessThanOrEqual(
			MAX_TASK_LONG_RUNNING_PROGRESS_DIGEST_UTF8_BYTES,
		);
	});

	it("partitions progress by recordedAt, honors explicit null native plan clear, and reports protocol_unsupported after handover", () => {
		const summary = makeBaseSummary({
			agentResponseGenerationTurnStarted: { startedAt: 5000, turnSequence: 3 },
			agentCurrentWorkPhaseGoalInvalidatedAt: 4900,
			agentWorkProgressEntries: [
				{
					progressEntryId: "old-closed-in-new-turn",
					progressText: "上一轮建立、本轮才自动收口",
					outcome: "outcome_unknown",
					recordedAt: 2000,
					updatedAt: 5100,
					owningKanbanTaskConversationSessionId: "ca6d3",
					owningNativeConversationSessionId: "native-1",
					owningRuntimeSessionIncarnationId: "inc-1",
					progressMutationFingerprint: "fp-1",
				},
				{
					progressEntryId: "cur-1",
					progressText: "本轮新建进展",
					outcome: "in_progress",
					recordedAt: 5100,
					updatedAt: 5200,
					owningKanbanTaskConversationSessionId: "ca6d3",
					owningNativeConversationSessionId: "native-1",
					owningRuntimeSessionIncarnationId: "inc-1",
					progressMutationFingerprint: "fp-2",
				},
			],
			agentNativePlanSnapshot: {
				source: "claude_todo_write_tool",
				entries: [{ content: "旧回合步骤", status: "in_progress" }],
				observedAt: 4000,
				owningKanbanTaskConversationSessionId: "ca6d3",
				owningNativeConversationSessionId: "native-1",
				owningRuntimeSessionIncarnationId: "inc-1",
			},
		});

		// 上一轮建立、本轮被修改 updatedAt 的条目归入早先轮次，不混入本轮
		const partitioned = partitionAgentWorkProgressEntriesByTurn(summary);
		expect(partitioned.currentTurnEntries.map((item) => item.progressEntryId)).toEqual(["cur-1"]);
		expect(partitioned.earlierEntries.map((item) => item.progressEntryId)).toEqual(["old-closed-in-new-turn"]);

		// 显式 null 清空不复活旧盘快照；undefined（缺字段）才保留
		expect(
			preservePersistedAgentNativePlanSnapshotAgainstStaleSnapshot(summary.agentNativePlanSnapshot, null),
		).toBeNull();
		expect(
			preservePersistedAgentNativePlanSnapshotAgainstStaleSnapshot(summary.agentNativePlanSnapshot, undefined),
		).toEqual(summary.agentNativePlanSnapshot);

		// 浏览器摘要投影必须剥离 agentNativePlanSnapshot 防广播膨胀
		const browserProjected = projectTaskSessionSummaryForBrowser(summary);
		expect(browserProjected.agentNativePlanSnapshot).toBeUndefined();

		// 交接给无协议 Agent（如 antigravity / cursor）后，即使残留旧快照也必须报 protocol_unsupported
		const afterHandover = resolveNativePlanSnapshotForDisplay(
			makeBaseSummary({ agentId: "antigravity", agentNativePlanSnapshot: summary.agentNativePlanSnapshot }),
		);
		expect(afterHandover.protocolSupport).toBe("protocol_unsupported");
		expect(afterHandover.isHistorical).toBe(true);
		expect(afterHandover.entries).toEqual([]);
	});

	it("extracts Claude TodoWrite entries and handles Codex rollout empty plan & unreadable path honestly", async () => {
		const todos = extractClaudeTodoWriteEntriesFromHookPayload({
			tool_input: {
				todos: [
					{ id: "1", content: "写后端契约", status: "completed" },
					{ id: "2", content: "写前端面板", activeForm: "正在实现前端面板", status: "in_progress" },
				],
			},
		});
		expect(todos).toEqual([
			{ id: "1", content: "写后端契约", status: "completed" },
			{ id: "2", content: "正在实现前端面板", status: "in_progress" },
		]);

		const dir = await mkdtemp(join(tmpdir(), "kanban-codex-plan-"));
		try {
			const rolloutPath = join(dir, "rollout.jsonl");
			await writeFile(
				rolloutPath,
				`${[
					JSON.stringify({
						timestamp: "2026-12-16T10:00:00Z",
						type: "response_item",
						payload: {
							type: "function_call",
							name: "update_plan",
							arguments: JSON.stringify({ plan: [{ step: "旧步骤", status: "in_progress" }] }),
						},
					}),
					JSON.stringify({
						timestamp: "2026-12-16T10:05:00Z",
						type: "response_item",
						payload: {
							type: "function_call",
							name: "update_plan",
							arguments: JSON.stringify({ plan: [] }),
						},
					}),
				].join("\n")}\n`,
				"utf8",
			);
			const codexSummary = makeBaseSummary({
				agentId: "codex",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId: "codex-sid-1",
					transcriptPath: rolloutPath,
					observedAt: 1000,
				},
			});
			// 最新一次 update_plan 为空数组时，返回空数组清空旧计划而非回退旧的非空计划
			const cleared = await readCodexRolloutLatestNativePlanSnapshot(codexSummary);
			expect(cleared?.entries).toEqual([]);

			// 路径不可读时明确返回 unavailableReason（未知），而非谎称尚未调用
			const missing = await readCodexRolloutLatestNativePlanResult(
				makeBaseSummary({
					agentId: "codex",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: "codex-sid-2",
						transcriptPath: join(dir, "missing.jsonl"),
						observedAt: 1000,
					},
				}),
			);
			expect(missing.snapshot).toBeNull();
			expect(missing.unavailableReason).toContain("未知");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("只统计停轮后还在等待的三份结果，保留全部记录且不把退出码和本机名解释为候选与设备", async () => {
		const board: RuntimeBoardData = {
			columns: [
				{
					id: "in_progress",
					title: "In Progress",
					cards: [
						{
							id: "ca6d3",
							title: "单机验证",
							prompt: "test",
							startInPlanMode: false,
							baseRef: "main",
							createdAt: 1000,
							updatedAt: 2000,
						},
					],
				},
			],
		};
		const records = Array.from({ length: 8 }, (_, index) =>
			makeBaseCommandExecution({
				executionId: `11111111-1111-4111-8111-11111111111${index}`,
				businessDisposition: index === 7 ? "cancelled" : "agent_review_ready",
				progress: index === 6 ? { build: "0" } : null,
				revokedAtEpochMs: index === 7 ? 20000 : null,
				resultDelivery:
					index === 7
						? null
						: {
								stage: "final_agent_review",
								producerNoticeId: null,
								resultId: String(index),
								text: "通知",
								textSha256: "hash",
								state:
									index === 6 ? "native_accepted" : index === 0 ? "known_not_submitted" : "submission_unknown",
								attemptCount: 1,
								attemptId: null,
								awaitingTransportReceipt: false,
								lastPreflightFailureEvidenceSha256: null,
								unchangedPreflightRetryCount: 0,
								retryPreflightNotBeforeEpochMs: null,
								reconciliationAttemptCount: 2,
								lastReconciliationEvidenceSha256: null,
								nextReconciliationAtEpochMs: null,
								nativeReceipt: index === 1 ? { reason: "submit_confirmation_budget_exhausted" } : null,
							},
			}),
		);
		const summary = makeBaseSummary({
			agentResponseGenerationTurnSequence: 5,
			awaitingDispatchedBackgroundWork: {
				sinceMs: 10000,
				owningCommandExecutionIds: records.slice(0, 3).map((r) => r.executionId),
			},
			parkedMainAgentTurnCompletion: { runtimeSessionIncarnationId: "inc-1", turnSequence: 5, observedAtMs: 25000 },
		});
		const read = vi.spyOn(executionStore, "readTaskCommandExecutionsForObservation").mockResolvedValue(records);
		try {
			const snapshot = await buildTaskLongRunningProgressSnapshot({
				workspaceId: "non-existent-test-ws-id",
				board,
				summary,
				taskId: "ca6d3",
			});
			expect(snapshot?.parallelDevices).toEqual([]);
			expect(snapshot?.digest).toMatchObject({ bg: 3, dv: 0 });
			expect(snapshot?.liveStatus.waitingOn).toBe("结果通知接收确认超时");
			expect(snapshot?.backgroundExecutions.map((exec) => exec.activity)).toEqual([
				"waiting_for_result",
				"waiting_for_result",
				"waiting_for_result",
				"history",
				"history",
				"history",
				"history",
				"history",
			]);
			expect(snapshot?.backgroundExecutions[6]?.versionOrSummary).toBeNull();
			expect(snapshot?.backgroundExecutions[7]).toMatchObject({ stage: "已取消", blockingReason: null });
			expect(projectTaskCommandExecutionProgress(makeBaseCommandExecution({ ...records[0] })).activity).toBe(
				"active",
			);
			expect(
				projectTaskCommandExecutionProgress(
					makeBaseCommandExecution({ ...records[6], businessDisposition: "agent_judgment_required" }),
				).activity,
			).toBe("history");
			const legacy = projectTaskCommandExecutionProgress(makeBaseCommandExecution());
			expect(
				buildTaskLongRunningProgressDigest({ backgroundExecutions: [{ ...legacy, activity: undefined }] }).bg,
			).toBe(1);
			read.mockResolvedValue([
				makeBaseCommandExecution({
					...records[0],
					businessDisposition: null,
					launchState: "exited",
					resultDelivery: null,
					progress: { targetDeviceLabel: "out" },
				}),
				makeBaseCommandExecution({
					...records[1],
					businessDisposition: "agent_judgment_required",
					progress: { structuredProgressSnapshot: { targetDeviceLabel: "wait", blockingReason: "需核对" } },
				}),
			]);
			const pending = await buildTaskLongRunningProgressSnapshot({
				workspaceId: "non-existent-test-ws-id",
				board,
				summary,
				taskId: "ca6d3",
			});
			expect(pending?.parallelDevices).toMatchObject([{ status: "unknown" }, { status: "blocked" }]);
			expect(pending?.backgroundExecutions.map((item) => item.activity)).toEqual([
				"waiting_for_evidence",
				"waiting_for_result",
			]);
			expect(pending?.digest).toMatchObject({ bg: 2, s: "blocked", u: true });
			expect(pending?.liveStatus.blockingReason).toBe("需核对");
			const request = { workspaceId: "non-existent-test-ws-id", board, summary, taskId: "ca6d3" };
			const unsent = makeBaseCommandExecution({
				...records[0],
				executionId: "other",
				progress: { targetDeviceLabel: "peer" },
			});
			read.mockResolvedValue([
				unsent,
				makeBaseCommandExecution({ ...records[2] }),
				makeBaseCommandExecution({ ...records[1] }),
			]);
			const mixed = await buildTaskLongRunningProgressSnapshot(request);
			expect(mixed?.liveStatus.waitingOn).toBe("结果通知接收确认超时");
			expect(mixed?.digest).toMatchObject({ bg: 3, h: "结果通知接收确认超时" });
			read.mockResolvedValue([unsent]);
			const replaced = await buildTaskLongRunningProgressSnapshot({
				...request,
				summary: makeBaseSummary({ agentNativeConversationSessionIdentity: null }),
			});
			expect(replaced?.digest.bg).toBe(0);
			expect(replaced?.parallelDevices).toEqual([]);
			const done = await buildTaskLongRunningProgressSnapshot({
				...request,
				board: { columns: board.columns.map((column) => ({ ...column, id: "trash" as const })) },
			});
			expect(done?.digest.bg).toBe(0);
			expect(done?.liveStatus.waitingOn).toBeNull();
			read.mockResolvedValue([
				makeBaseCommandExecution({
					progress: { targetDeviceLabel: "ws-a", candidateSourceCommit: "a".repeat(40) },
				}),
				makeBaseCommandExecution({ ...records[7], progress: { targetDeviceLabel: "ws-b" } }),
			]);
			const explicit = await buildTaskLongRunningProgressSnapshot({
				workspaceId: "non-existent-test-ws-id",
				board,
				summary,
				taskId: "ca6d3",
			});
			expect(explicit?.parallelDevices).toMatchObject([
				{ deviceLabel: "ws-a", versionOrSummary: "候选:aaaaaaaaaa", status: "running" },
			]);
		} finally {
			read.mockRestore();
		}
	});

	it("reports plan_review modal turn as waiting and exposes taskCardUpdatedAt in aggregator snapshot", async () => {
		const board: RuntimeBoardData = {
			columns: [
				{
					id: "in_progress",
					title: "In Progress",
					cards: [
						{
							id: "ca6d3",
							title: "长程进度",
							prompt: "test",
							startInPlanMode: true,
							baseRef: "main",
							createdAt: 1000,
							updatedAt: 98765,
						},
					],
				},
			],
		};
		const planReviewSummary = makeBaseSummary({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "plan_review",
			state: "awaiting_review",
		});
		const snapshot = await buildTaskLongRunningProgressSnapshot({
			workspaceId: "non-existent-test-ws-id",
			board,
			summary: planReviewSummary,
			taskId: "ca6d3",
		});
		expect(snapshot).not.toBeNull();
		expect(snapshot?.taskCardUpdatedAt).toBe(98765);
		expect(snapshot?.liveStatus.blockingSeverity).toBe("warning");
		expect(snapshot?.liveStatus.waitingOn).toContain("plan_review");
	});

	it("触限期间排队的消息说明是在等恢复，但不提订阅限额；用户放行后回到通用说法", async () => {
		const observedAtMs = Date.now() - 60_000;
		const board: RuntimeBoardData = {
			columns: [
				{
					id: "in_progress",
					title: "In Progress",
					cards: [
						{
							id: "ca6d3",
							title: "触限的任务",
							prompt: "test",
							startInPlanMode: false,
							baseRef: "main",
							createdAt: 1000,
							updatedAt: 2000,
						},
					],
				},
			],
		};
		const summary = makeBaseSummary({
			turnOwner: "user",
			userTurnKind: "error",
			agentTurnFailureReportedByHarness: {
				failureType: "rate_limit",
				observedAtMs,
				runtimeSessionIncarnationId: "inc-1",
				turnSequence: 1,
			},
		});
		const entry: QueuedTaskPromptDeliveryEntry = {
			queueEntryId: "queued-1",
			taskId: "ca6d3",
			text: "恢复后再处理这一条",
			deliverTogetherWithNextQueuedEntry: false,
			sourcePromptLibraryEntryId: null,
			sourcePromptLibraryEntryTextSha256: null,
			deliveryState: "queued",
			deliveryAttemptCount: 0,
			lastAttemptedAt: null,
			settledAt: null,
			dispatchIdempotencyKey: null,
			claimedForSessionIncarnationId: null,
			claimedAtTurnSequence: null,
			enqueuedAt: observedAtMs + 1_000,
			expiresAt: observedAtMs + 86_400_000,
			lastDeliveryFailureNote: null,
			survivedRuntimeRestartAtEpochMs: null,
			humanReconfirmedAfterRuntimeRestartAtEpochMs: null,
		};
		const readQueue = vi.spyOn(promptQueueStore, "readWorkspaceQueuedTaskPromptDeliverySnapshot");
		try {
			const read = async (queued: QueuedTaskPromptDeliveryEntry) => {
				readQueue.mockResolvedValue({ entriesByTaskId: { ca6d3: [queued] } });
				return (
					await buildTaskLongRunningProgressSnapshot({
						workspaceId: "non-existent-test-ws-id",
						board,
						summary,
						taskId: "ca6d3",
					})
				)?.liveStatus;
			};
			const held = await read(entry);
			expect(held?.blockingReason).toBe("上一轮因错误停下，消息等它恢复后再投递");
			const released = await read({ ...entry, agentTurnFailureHoldReleasedByUserAtEpochMs: observedAtMs + 5_000 });
			expect(released?.blockingReason).toBe("等待当前回合或前置条件满足后投递");
		} finally {
			readQueue.mockRestore();
		}
	});

	it("registers getTaskLongRunningProgressSnapshot in peer instance read-only whitelist", () => {
		expect(
			PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS["runtime.getTaskLongRunningProgressSnapshot"],
		).toEqual({
			minimumPermissionLevel: "read",
			scope: "workspace",
		});
	});
});
